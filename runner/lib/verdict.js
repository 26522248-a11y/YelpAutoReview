'use strict';

// Single source of truth for "what happened to this credential".
// Every consumer (worker, orchestrator, report, status) classifies through here.
const CODE = Object.freeze({
  SUCCESS: 'success',
  NOSESSION: 'nosession',
  INVALID: 'invalid',
  CLOSED: 'closed',
  LOCKED: 'locked',
  LINK: 'link',
  ROUTE: 'route',
  UNABLE: 'unable',
  TOKFAIL: 'tokfail',
  NOPOST: 'nopost',
  R403: 'r403',
  R429: 'r429',
  R407: 'r407',
  RATE_LIMITED: 'rate_limited',
  MAINTENANCE: 'maintenance',
  CAPTCHA: 'captcha',
  TIMEOUT: 'timeout',
  CRASH: 'crash',
  CRASH_ROW: 'crash_row',
  CDP_TIMEOUT: 'cdp_timeout',
  HYDRATE: 'hydrate',
  DOM_DRIFT: 'dom_drift',
  TZ_MISMATCH: 'tz_mismatch',
  SESSION_MISMATCH: 'session_mismatch',
  SESSION_TTL: 'session_ttl',
  DDOK: 'ddok',
  PORT: 'port',
  DISK: 'disk',
  BUDGET: 'budget',
  TIMECAP: 'timecap',
  BAD_ROW: 'bad_row',
  EXHAUSTED: 'exhausted'
});

const TERMINAL = new Set([CODE.SUCCESS, CODE.INVALID, CODE.CLOSED]);

// A verdict produced while the session/gate said "Yelp is not comparing credentials"
// is not evidence about the credential; it is re-queued instead of trusted.
const TAINTED_BY_SESSION = new Set([CODE.LINK, CODE.UNABLE, CODE.ROUTE, CODE.RATE_LIMITED]);

const PRIORITY = {
  [CODE.SUCCESS]: 10,
  [CODE.NOSESSION]: 9,
  [CODE.INVALID]: 8,
  [CODE.CLOSED]: 7.5,
  [CODE.LOCKED]: 7,
  [CODE.LINK]: 6,
  [CODE.UNABLE]: 5,
  [CODE.NOPOST]: 4,
  [CODE.ROUTE]: 3.5,
  [CODE.CAPTCHA]: 3.4,
  [CODE.TOKFAIL]: 3,
  [CODE.RATE_LIMITED]: 2.8,
  [CODE.MAINTENANCE]: 2.6,
  [CODE.BAD_ROW]: 2.4,
  [CODE.R429]: 1.6,
  [CODE.R407]: 1.4,
  [CODE.R403]: 1.2,
  [CODE.TIMEOUT]: 1,
  [CODE.CRASH]: 0.8,
  [CODE.CRASH_ROW]: 0.75,
  [CODE.CDP_TIMEOUT]: 0.7,
  [CODE.HYDRATE]: 0.6,
  [CODE.DOM_DRIFT]: 0.55,
  [CODE.TZ_MISMATCH]: 0.5,
  [CODE.SESSION_MISMATCH]: 0.45,
  [CODE.SESSION_TTL]: 0.4,
  [CODE.DDOK]: 0.4,
  [CODE.PORT]: 0.3,
  [CODE.DISK]: 0.2
};

const RETRYABLE = new Set([
  CODE.NOSESSION, CODE.LINK, CODE.ROUTE, CODE.UNABLE, CODE.TOKFAIL, CODE.NOPOST, CODE.CAPTCHA,
  CODE.R403, CODE.R429, CODE.R407, CODE.RATE_LIMITED, CODE.MAINTENANCE, CODE.TIMEOUT,
  CODE.CRASH, CODE.CRASH_ROW, CODE.CDP_TIMEOUT, CODE.HYDRATE, CODE.DOM_DRIFT,
  CODE.TZ_MISMATCH, CODE.SESSION_MISMATCH, CODE.SESSION_TTL, CODE.DDOK, CODE.PORT,
  CODE.BAD_ROW, CODE.LOCKED, CODE.EXHAUSTED
]);

const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&#x27;': "'", '&apos;': "'", '&nbsp;': ' ' };

function decodeEntities(s) {
  return String(s || '').replace(/&(amp|lt|gt|quot|#39|#x27|apos|nbsp);/gi, m => ENTITIES[m.toLowerCase()] || m);
}

// `errors` used to be an array; a string or object crashed the worker on `.join`.
function normalizeErrors(js) {
  if (!js || typeof js !== 'object') return '';
  const e = js.errors;
  if (Array.isArray(e)) return e.map(x => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
  if (typeof e === 'string') return e;
  if (e && typeof e === 'object') return JSON.stringify(e);
  if (typeof js.error === 'string') return js.error;
  if (typeof js.message === 'string') return js.message;
  return '';
}

function fieldList(js) {
  if (!js || typeof js !== 'object') return [];
  const f = js.error_fields;
  if (Array.isArray(f)) return f.map(x => String(x).toLowerCase());
  if (typeof f === 'string') return [f.toLowerCase()];
  return [];
}

function textOf(rec) {
  return decodeEntities(String((rec && (rec.body || rec.text)) || ''));
}

function hasSession(rec) {
  return (rec.success === true || rec.status === 204)
    && ((typeof rec.zssLen === 'number' && rec.zssLen >= 20) || rec.profileStatus === 200);
}

function classify(rec) {
  rec = rec || {};
  const text = textOf(rec);
  const status = rec.status === undefined || rec.status === null ? null : Number(rec.status);
  const tokMissing = rec.tokLen !== undefined && rec.tokLen !== null && Number(rec.tokLen) === 0;

  if (hasSession(rec)) return CODE.SUCCESS;
  if (rec.success === true) return CODE.NOSESSION;
  if (status === 403) return CODE.R403;
  if (status === 407) return CODE.R407;
  if (status === 429) return CODE.R429;
  if (status === 503 || /maintenance|temporarily unavailable/i.test(text)) return CODE.MAINTENANCE;
  if (tokMissing) return CODE.TOKFAIL;
  if (status === -1 || /^fetch:|aborted|timeout/i.test(text)) return CODE.TIMEOUT;
  if (/has been closed/i.test(text) || rec.closed === true) return CODE.CLOSED;

  const invalid = (rec.validated === true || fieldList(rec.js).includes('password'))
    && /incorrect/i.test(text);
  if (invalid) return CODE.INVALID;

  if (/too many (failed )?attempts|account (is )?(temporarily )?locked|unusual activity|try again later/i.test(text)) return CODE.LOCKED;
  if (/rate.?limit|too many requests|slow down/i.test(text) || /rate.?limit/i.test(String(rec.error || ''))) return CODE.RATE_LIMITED;
  if (/captcha|verify you are human|unusual traffic/i.test(text) && !/hcaptcha_response/i.test(text)) return CODE.CAPTCHA;
  if (/sending a (login|magic) link/i.test(text)) return CODE.ROUTE;

  const link = /confirm it.s really you|login link|magic link|require_link/i.test(text)
    || rec.require_link === true
    || rec.link === true;
  if (link && !invalid) return CODE.LINK;

  if (/unable to log you in/i.test(text) || rec.unable === true) return CODE.UNABLE;
  if (status === null) return CODE.NOPOST;
  return CODE.UNABLE;
}

// Body fingerprint for drift detection: same verdict, different shape.
const KNOWN_KEYS = new Set(['success', 'errors', 'error_fields', 'require_link', 'magic_link', 'error', 'error_code', 'message', 'msg', 'captcha']);

function bodyShape(body) {
  const s = String(body || '');
  if (!s) return 'empty';
  if (s[0] === '{' || s[0] === '[') {
    try {
      const j = JSON.parse(s);
      if (Array.isArray(j)) return 'json:array';
      return `json:${Object.keys(j).sort().join(',')}`;
    } catch (e) { return 'json:torn'; }
  }
  if (/^\s*</.test(s)) return 'html';
  return 'text';
}

// A shape we have never seen before is the signal; a known shape is not "drift"
// just because it is the only shape in the chunk.
function isKnownShape(shape) {
  if (!shape) return true;
  if (!shape.startsWith('json:')) return true;
  const keys = shape.slice(5).split(',').filter(Boolean);
  if (!keys.length) return true;
  return keys.every(k => KNOWN_KEYS.has(k));
}

function isTerminal(code) { return TERMINAL.has(code); }
function isRetryable(code) { return RETRYABLE.has(code); }
function isTainted(code) { return TAINTED_BY_SESSION.has(code); }
function priority(code) { return PRIORITY[code] || 0; }

module.exports = {
  CODE, TERMINAL, RETRYABLE, TAINTED_BY_SESSION, PRIORITY,
  classify, hasSession, isTerminal, isRetryable, isTainted, priority,
  normalizeErrors, decodeEntities, bodyShape, isKnownShape, textOf
};
