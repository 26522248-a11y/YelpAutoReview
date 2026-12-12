'use strict';
// Redaction + sanitization. This is the only boundary secrets are allowed to
// cross before touching stdout, log files, snapshots or LLM context.
//
// Policy:
//   secret keys    -> masked completely
//   cookie/bearer  -> masked in free text
//   proxy creds    -> masked, host:port kept (needed for debugging)
//   HTML           -> structural outline only (no script/style/svg/base64/text blobs)
//   JSON           -> shape (keys + types + counts), never the payload

const SECRET_KEY = /(^|[_-])(pass(word|wd)?|pwd|cookie|cookies|token|authorization|auth|secret|api[_-]?key|apikey|credential|private[_-]?key|zss|csrf|session)([_-]|$)/i;

const COOKIE_NAMES = 'zss|ys|csrftok|hcaptcha_response|session|sessionid|_csrf|xsrf';

function maskScalar(v) {
  // A secret is never partially revealed: no prefix/suffix of the value leaves
  // this boundary.
  return '***';
}

function redactText(input, max = 4000) {
  let t = String(input == null ? '' : input);
  // Never run the regex battery over an unbounded string: this function is on
  // the path for every log line and every JSON field. A 160KB value used to
  // spend ~50s inside the email:password rule (quadratic backtracking).
  const CAP = Math.max(4000, Number(max || 0) * 4);
  if (t.length > CAP) t = t.slice(0, CAP);
  // header style: "cookie: a=b; c=d"
  t = t.replace(/\b(cookie|set-cookie)\s*:\s*[^\r\n]*/gi, '$1: ***');
  // name=value for auth-ish cookies
  t = t.replace(new RegExp(`\\b(${COOKIE_NAMES})\\s*=\\s*[^;\\s"'&]+`, 'gi'), '$1=***');
  // bearer / basic
  t = t.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, '$1 ***');
  // jwt
  t = t.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, 'eyJ***');
  // scheme://user:pass@host  (keep host, drop userinfo)
  t = t.replace(/\b((?:https?|socks5h?):\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1***@');
  // proxy file format host:port:user:pass
  t = t.replace(/\b([a-z0-9.-]+:\d{2,5}):[^\s:]+:[^\s:]+/gi, '$1:***:***');
  // credential context: "proxy user:pass", "auth=user:pass", "account ...:..."
  t = t.replace(
    /\b(proxy|auth|cred|credential|account|login)\b(\s*[:=]?\s*)("?)[^\s,;"']{2,}:[^\s,;"']+(\3)/gi,
    '$1$2***:***',
  );
  // bare email:password (never an ISO timestamp: the left side must be an email).
  // Quantifiers are bounded so the rule stays linear on a long non-matching run.
  t = t.replace(/[A-Za-z0-9._%+\-]{1,64}@[A-Za-z0-9.\-]{1,255}\.[A-Za-z]{2,24}:[^\s,;"']{1,256}/g,
    m => m.slice(0, m.lastIndexOf(':')) + ':***');
  // key=value / "key": "value"
  t = t.replace(/\b(password|passwd|pwd|token|authorization|api[_-]?key|secret|zss|csrf)\b\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;}]+)/gi, '$1=***');
  return t.length > max ? t.slice(0, max) + '…' : t;
}

function isSecretKey(key) {
  return SECRET_KEY.test(String(key || ''));
}

// Deep redaction used by the logger and inspect output.
function redactDeep(value, opts = {}) {
  const maxDepth = Number(opts.maxDepth ?? 5);
  const maxArray = Number(opts.maxArray ?? 20);
  const maxKeys = Number(opts.maxKeys ?? 60);
  const maxString = Number(opts.maxString ?? 800);

  function walk(key, v, depth) {
    if (v === null || v === undefined) return v;
    if (isSecretKey(key)) {
      if (v && typeof v === 'object') return '[masked]';
      return maskScalar(typeof v === 'string' ? v : String(v));
    }
    if (typeof v === 'string') {
      const s = redactText(v, maxString + 200);
      return s.length > maxString ? s.slice(0, maxString) + '…' : s;
    }
    if (typeof v === 'number' || typeof v === 'boolean') return v;
    if (typeof v === 'bigint') return String(v);
    if (typeof v === 'function') return '[function]';
    if (depth >= maxDepth) return Array.isArray(v) ? `[${v.length}]` : '{…}';
    if (Array.isArray(v)) {
      const out = v.slice(0, maxArray).map(x => walk('', x, depth + 1));
      if (v.length > maxArray) out.push(`…+${v.length - maxArray}`);
      return out;
    }
    if (typeof v === 'object') {
      const keys = Object.keys(v);
      const out = {};
      for (const k of keys.slice(0, maxKeys)) out[k] = walk(k, v[k], depth + 1);
      if (keys.length > maxKeys) out['…'] = `+${keys.length - maxKeys} keys`;
      return out;
    }
    return String(v);
  }

  return walk('', value, 0);
}

// HTML -> structural outline. Keeps tags/ids/classes/roles/data-* and a little
// visible text from headings/buttons. Never keeps scripts, styles, svg, urls
// with query strings, input values, data: URIs or base64 blobs.
const KEEP_TAGS = new Set([
  'html', 'head', 'body', 'main', 'header', 'footer', 'nav', 'section', 'article',
  'aside', 'div', 'span', 'form', 'fieldset', 'label', 'input', 'textarea', 'select',
  'option', 'button', 'a', 'p', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr',
  'td', 'th', 'h1', 'h2', 'h3', 'h4', 'title', 'dialog', 'svg', 'svg:path', 'img',
]);
const TEXT_TAGS = new Set(['title', 'h1', 'h2', 'h3', 'label', 'button', 'option', 'a', 'legend']);
const KEEP_ATTRS = new Set([
  'id', 'class', 'name', 'type', 'role', 'for', 'action', 'method', 'placeholder',
  'aria-label', 'aria-labelledby', 'aria-describedby', 'aria-expanded', 'aria-hidden',
  'data-testid', 'data-test', 'data-qa', 'data-component', 'data-page', 'data-reactroot',
]);

function stripHeavy(html) {
  let s = String(html == null ? '' : html);
  s = s.replace(/<!--[\s\S]*?-->/g, '');
  s = s.replace(/<(script|style|noscript|template|iframe|object|embed|canvas)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
  s = s.replace(/<(script|style|noscript|template|iframe|object|embed|canvas|link)\b[^>]*\/?>/gi, '');
  s = s.replace(/\b(?:src|srcset|href)\s*=\s*(["'])((?:data:|blob:)[^"']*)\1/gi, '$1$2#redacted$1');
  s = s.replace(/data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{40,}/gi, 'data:#base64');
  s = s.replace(/[A-Za-z0-9+/=]{240,}/g, '#blob');
  return s;
}

function parseAttrs(raw) {
  const out = [];
  const re = /([A-Za-z_:][-A-Za-z0-9_:.]*)(?:\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let m;
  while ((m = re.exec(raw))) {
    const name = m[1].toLowerCase();
    if (!KEEP_ATTRS.has(name) && !name.startsWith('data-')) continue;
    if (name === 'svg' || name === 'path') continue;
    let value = m[3] != null ? m[3] : m[4] != null ? m[4] : m[5] != null ? m[5] : '';
    value = redactText(value, 80).replace(/\s+/g, ' ').trim();
    if (name === 'class') {
      const classes = value.split(/\s+/).filter(Boolean).slice(0, 5).join(' ');
      value = classes;
    }
    if (name === 'action' || name === 'href') {
      value = String(value).split('?')[0].slice(0, 120);
    }
    if (!value && name !== 'class') { out.push(name); continue; }
    if (value) out.push(`${name}="${value.replace(/"/g, "'")}"`);
  }
  return out.slice(0, 10);
}

function sanitizeHtml(html, opts = {}) {
  const maxNodes = Number(opts.maxNodes ?? 600);
  const maxDepth = Number(opts.maxDepth ?? 40);
  const maxText = Number(opts.maxText ?? 80);
  const src = stripHeavy(html);
  const lines = [];
  const stack = [];
  let nodes = 0;
  let truncated = false;

  const re = /<(\/)?([A-Za-z][A-Za-z0-9:-]*)([^>]*)>/g;
  let last = 0;
  let m;

  const pushText = (text, parentTag) => {
    if (!TEXT_TAGS.has(String(parentTag || '').toLowerCase())) return;
    const t = redactText(text, maxText * 2).replace(/\s+/g, ' ').trim();
    if (!t) return;
    lines.push(`${'  '.repeat(Math.min(stack.length, maxDepth))}· ${t.slice(0, maxText)}`);
  };

  while ((m = re.exec(src))) {
    if (m.index > last) pushText(src.slice(last, m.index), stack[stack.length - 1]);
    last = re.lastIndex;
    if (nodes >= maxNodes) { truncated = true; break; }
    const closing = m[1] === '/';
    const tag = m[2].toLowerCase();
    if (closing) {
      const idx = stack.lastIndexOf(tag);
      if (idx >= 0) stack.length = idx;
      continue;
    }
    if (!KEEP_TAGS.has(tag)) continue;
    const selfClosing = /\/\s*$/.test(m[3] || '') || ['input', 'img', 'br', 'hr', 'meta', 'link'].includes(tag);
    const attrs = parseAttrs(m[3] || '');
    const depth = Math.min(stack.length, maxDepth);
    const line = `${'  '.repeat(depth)}<${tag}${attrs.length ? ' ' + attrs.join(' ') : ''}>`;
    lines.push(line.length > 240 ? line.slice(0, 240) + '…' : line);
    nodes++;
    if (!selfClosing) stack.push(tag);
    else if (stack.length > depth + 1) stack.length = depth + 1;
  }

  if (!lines.length) {
    const text = redactText(src, 2000).replace(/\s+/g, ' ').trim();
    return { outline: text ? `[text] ${text.slice(0, 600)}` : '[empty]', nodes: 0, truncated: false };
  }
  if (!truncated && last < src.length) pushText(src.slice(last), stack[stack.length - 1]);
  const outline = lines.join('\n');
  const capped = outline.length > 120000 ? outline.slice(0, 120000) + '\n…[outline truncated]' : outline;
  return { outline: capped, nodes, truncated };
}

// Shape of an unknown response body: safe to put in JSON envelopes.
function shapeOf(input, maxBytes = 200000) {
  const text = typeof input === 'string' ? input : JSON.stringify(input);
  const bytes = Buffer.byteLength(String(text || ''));
  const capped = String(text || '').slice(0, maxBytes);
  if (/^\s*[{[]/.test(capped)) {
    const json = require('./util').parseJson(capped);
    if (json !== null) {
      const paths = [];
      const walk = (v, p, d) => {
        if (paths.length >= 40 || d > 4) return;
        if (v === null) return paths.push(`${p}:null`);
        if (Array.isArray(v)) {
          paths.push(`${p}[${v.length}]`);
          if (v.length) walk(v[0], `${p}[0]`, d + 1);
          return;
        }
        if (typeof v === 'object') {
          const keys = Object.keys(v);
          if (!keys.length) paths.push(`${p}:{}`);
          for (const k of keys.slice(0, 20)) walk(v[k], p ? `${p}.${k}` : k, d + 1);
          return;
        }
        paths.push(`${p}:${typeof v}`);
      };
      walk(json, '', 0);
      const top = Array.isArray(json) ? `array[${json.length}]` : `object{${Object.keys(json).slice(0, 12).join(',')}}`;
      return { kind: 'json', bytes, top, paths };
    }
  }
  if (/^\s*</.test(capped)) {
    const tags = {};
    let m;
    const re = /<([A-Za-z][A-Za-z0-9:-]*)/g;
    while ((m = re.exec(capped))) tags[m[1].toLowerCase()] = (tags[m[1].toLowerCase()] || 0) + 1;
    const markers = ['createReview', 'businessByEncidOrAlias', 'notRecommendedReviews', 'reviewCount', 'userId', 'Log In', 'hcaptcha', 'contenteditable']
      .filter(k => capped.includes(k));
    return {
      kind: 'html', bytes,
      tags: Object.entries(tags).sort((a, b) => b[1] - a[1]).slice(0, 15),
      markers,
    };
  }
  return { kind: 'text', bytes, head: redactText(capped.slice(0, 300), 300) };
}

function proxyLabel(proxyUrl) {
  if (!proxyUrl || proxyUrl === 'direct://') return 'direct';
  try {
    const u = new URL(proxyUrl);
    return `${u.protocol.replace(':', '')}://${u.hostname}:${u.port || '0'}`;
  } catch (e) {
    return 'proxy:?';
  }
}

module.exports = {
  SECRET_KEY, isSecretKey, maskScalar, redactText, redactDeep,
  sanitizeHtml, stripHeavy, shapeOf, proxyLabel,
};
