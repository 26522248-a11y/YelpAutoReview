'use strict';
// Review generation over the OpenCode inference gateway (OpenAI-compatible).
//
// The LLM is a dependency of the *content* only: it runs before seeding, so a
// failed generation aborts with a config error and never touches Chrome, the
// proxy pool or Yelp. Prompt/validation live here so every entry point (`gen`,
// `post --text auto`, `batch --text auto`) enforces the same rules.
//
// Length policy is deliberately bimodal: 30% long (200-400 words) and 70%
// short (80-170 words). A flat uniform draw would produce a wall of similar
// sizes, which is itself a fingerprint.

const crypto = require('crypto');
const { AppError, CODES } = require('./errors');

const SESSION = crypto.randomUUID();

const DEFAULTS = {
  enabled: true,
  baseUrl: 'https://opencode.ai/inference/go/openai/v1/chat/completions',
  model: 'deepseek-v4.1-flash',
  apiKeyEnv: 'LLM_API_KEY',
  temperature: 1.05,
  maxTokens: 2400,
  timeoutMs: 60000,
  minWords: 80,
  maxWords: 400,
  longRatio: 0.3,          // 3:7 long:short (30% long, 70% short)
  longRange: [200, 400],
  shortRange: [80, 170],
  maxAttempts: 3,
};

const KEY_ENVS = ['LLM_API_KEY', 'OPENCODE_API_KEY', 'VENICE_API_KEY'];

const SYS = `You write Yelp reviews that read like a real customer, never like a marketer or an AI.
Rules:
- First person, past tense, casual American English.
- Use contractions. Vary sentence length; some very short sentences are good.
- At least three concrete details: day/time, wait, staff action, tool/product, price, parking, or after-effect.
- Include one small neutral note or minor downside. Never fake enthusiasm.
- Never start with "I recently", "I had the pleasure", "Amazing", "Stopped in", "Stopped by", "Highly recommend", or the business name.
- No emoji, no exclamation marks, no bullet lists, no headings, no markdown.
- Do not mention that you are writing a review.
- Stay inside the requested word range. Count the words before answering.
Return strict JSON: {"reviews":["...","..."]} and nothing else.`;

// ---- text helpers ----------------------------------------------------------

const words = t => String(t || '').trim().split(/\s+/).filter(Boolean);
const wordCount = t => words(t).length;
const sentences = t => (String(t || '').match(/[.!?](\s|$)/g) || []).length;
const firstWords = (t, n = 6) => words(t).slice(0, n).join(' ').toLowerCase();

function grams(t, n = 3) {
  const s = ' ' + String(t || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim() + ' ';
  const g = new Set();
  for (let i = 0; i + n <= s.length; i++) g.add(s.slice(i, i + n));
  return g;
}

function jaccard(a, b, n = 3) {
  const A = grams(a, n), B = grams(b, n);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

const similarity = (a, b) => Math.max(jaccard(a, b, 3) * 0.6, jaccard(a, b, 5));

const BANNED_OPEN = [
  /^stopped (in|by)\b/i, /^i (recently|had the pleasure)\b/i, /^amazing\b/i,
  /^so+ (happy|glad)\b/i, /^highly recommend\b/i, /^came in for\b/i,
  /^woke up\b/i, /^walked in\b/i, /^booked\b/i, /^dragged myself\b/i, /^headed (over|to)\b/i,
  /^snuck\b/i, /^drove (over|in)\b/i, /^took a chance\b/i, /^wandered in\b/i,
];

const CLICHE = [
  /friendly staff/i, /highly recommend/i, /amazing/i, /great service/i,
  /best i'?ve (ever )?had/i, /so+ happy/i, /10\/10/i, /perfect/i,
  /parking lot/i, /circled (once|twice)/i, /dusty rose/i, /picked over/i,
  /no wait at all/i, /held up (great|well|through)/i,
];

const DETAIL = /\b(mon|tues|wednes|thurs|fri|satur|sun)day\b|\b\d{1,2}(:\d{2})?\s*(am|pm|a\.m\.|p\.m\.)\b|\b\d+\s*(min|minutes|hour|hours|days|weeks)\b|\$\d+/i;

const ANGLES = [
  'first visit after seeing the place from the street',
  'returning after a bad experience elsewhere',
  'prepping for a trip or an event',
  'walk-in on a busy evening',
  'squeezing it into a lunch break',
  'bringing a family member along',
  'needing a quick repair before work',
  'comparing it with the place you used for years',
  'going on a slow weekday morning',
  'coming back after a long gap',
];

const DETAILS = [
  'the exact wait time', 'the price before tip', 'how the technician shaped or prepped',
  'clean tools or a fresh liner', 'parking and getting inside', 'how the booking or phone call went',
  'drying time and aftercare', 'color matching or shade selection',
];

function clean(s) {
  let t = String(s || '').replace(/\s+/g, ' ').trim();
  t = t.replace(/^["'`]+|["'`]+$/g, '').trim();
  t = t.replace(/^Review:\s*/i, '');
  t = t.replace(/!+/g, '.');
  t = t.replace(/\s+([.,;:])/g, '$1');
  if (t && !/[.!?]$/.test(t)) t += '.';
  return t;
}

const pick = (arr, rng) => arr[Math.floor(rng() * arr.length) % arr.length];

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

// ---- policy ---------------------------------------------------------------

function settings(cfg) {
  const g = (cfg && cfg.gen && typeof cfg.gen === 'object') ? cfg.gen : {};
  const out = { ...DEFAULTS };
  for (const [k, v] of Object.entries(g)) if (v !== undefined && v !== null) out[k] = v;
  const pair = (v, fallback) => (Array.isArray(v) && v.length === 2 && Number.isFinite(Number(v[0])) && Number.isFinite(Number(v[1]))
    ? [Math.min(Number(v[0]), Number(v[1])), Math.max(Number(v[0]), Number(v[1]))]
    : fallback);
  out.longRange = pair(g.longRange, DEFAULTS.longRange);
  out.shortRange = pair(g.shortRange, DEFAULTS.shortRange);
  out.minWords = num(g.minWords, DEFAULTS.minWords);
  out.maxWords = num(g.maxWords, DEFAULTS.maxWords);
  out.longRatio = Math.max(0, Math.min(1, num(g.longRatio, DEFAULTS.longRatio)));
  out.maxAttempts = Math.max(1, num(g.maxAttempts, DEFAULTS.maxAttempts));
  return out;
}

// 7:3 by default: most reviews long, the rest short. Exposed so tests (and the
// dry-run summary) can reason about the mix without calling the LLM.
function pickBand(cfg, rng = Math.random) {
  const s = settings(cfg);
  const long = rng() < s.longRatio;
  const [min, max] = long ? s.longRange : s.shortRange;
  return { band: long ? 'long' : 'short', min, max };
}

function validate(text, opts = {}) {
  const t = String(text || '').trim();
  if (!t) return { ok: false, reason: 'empty', words: 0 };
  const wc = wordCount(t);
  const s = settings(opts.cfg);
  const min = num(opts.minWords, s.minWords);
  const max = num(opts.maxWords, s.maxWords);
  if (wc < min) return { ok: false, reason: `words:${wc}<${min}`, words: wc };
  if (wc > max) return { ok: false, reason: `words:${wc}>${max}`, words: wc };
  if (t.length < 120) return { ok: false, reason: `chars:${t.length}<120`, words: wc };
  if (sentences(t) < 4) return { ok: false, reason: `sentences:${sentences(t)}<4`, words: wc };
  const banned = BANNED_OPEN.find(re => re.test(t));
  if (banned) return { ok: false, reason: `opening:${banned}`, words: wc };
  if (!DETAIL.test(t)) return { ok: false, reason: 'no_detail', words: wc };
  const cliches = CLICHE.filter(re => re.test(t)).length;
  if (cliches >= 2) return { ok: false, reason: `cliche:${cliches}`, words: wc };
  const avoid = Array.isArray(opts.avoid) ? opts.avoid : [];
  if (avoid.some(x => firstWords(x, 6) === firstWords(t, 6))) return { ok: false, reason: 'same_opening', words: wc };
  if (avoid.some(x => similarity(x, t) >= 0.40)) return { ok: false, reason: 'similar_text', words: wc };
  return { ok: true, words: wc };
}

// ---- transport ------------------------------------------------------------

function resolveKey(s) {
  const names = [s.apiKeyEnv, ...KEY_ENVS].filter(Boolean);
  for (const name of names) {
    const v = process.env[name];
    if (v && String(v).trim()) return { key: String(v).trim(), env: name };
  }
  return { key: null, env: null };
}

function buildPrompt({ band, count, name, alias, rating, hint, avoid, rng = Math.random }) {
  const angle = pick(ANGLES, rng);
  const detail = pick(DETAILS, rng);
  return [
    `Business: ${name || alias}${alias && name ? ` (${String(alias).replace(/-/g, ' ')})` : ''}.`,
    `Rating: ${rating || 5}/5. Write ${count} different reviews.`,
    `Length: each review must be between ${band.min} and ${band.max} words (${band.band} review).`,
    `Angle: ${angle}. Each review must include a concrete detail about ${detail}.`,
    hint ? `Notes: ${hint}.` : '',
    avoid && avoid.length
      ? 'Do not reuse these existing reviews, their opening words, or their sequence of details:\n- ' + avoid.slice(-8).map(x => String(x).slice(0, 200)).join('\n- ')
      : '',
  ].filter(Boolean).join('\n');
}

function parseReviews(txt) {
  const body = String(txt || '').replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
  const tryObj = s => { try { return JSON.parse(s); } catch (e) { return null; } };
  let obj = tryObj(body);
  if (!obj) {
    const a = body.indexOf('{'), b = body.lastIndexOf('}');
    if (a >= 0 && b > a) obj = tryObj(body.slice(a, b + 1));
  }
  if (obj && Array.isArray(obj.reviews)) return obj.reviews;
  const m = body.match(/"reviews"\s*:\s*\[([\s\S]*)\]/);
  if (m) {
    const parts = m[1].match(/"((?:[^"\\]|\\.)*)"/g) || [];
    return parts.map(p => { try { return JSON.parse(p); } catch (e) { return p.slice(1, -1); } });
  }
  return body ? [body] : [];
}

// One round-trip. Retries on 408/429/5xx and on transport errors.
async function call({ s, key, prompt, count, fetchImpl, log }) {
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') throw new AppError(CODES.CONFIG_ERROR, 'fetch is unavailable (Node 18+)');
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await doFetch(s.baseUrl, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + key,
          'content-type': 'application/json',
          'x-opencode-session': SESSION,
        },
        body: JSON.stringify({
          model: s.model,
          temperature: Number(s.temperature),
          top_p: 0.95,
          max_tokens: Math.min(8000, Number(s.maxTokens) + Number(count || 1) * 600),
          messages: [{ role: 'system', content: SYS }, { role: 'user', content: prompt }],
        }),
        signal: AbortSignal.timeout(Number(s.timeoutMs) || DEFAULTS.timeoutMs),
      });
      if ([408, 429, 500, 502, 503, 504].includes(res.status)) {
        const e = new Error('llm ' + res.status);
        e.status = res.status;
        throw e;
      }
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new AppError(CODES.CONFIG_ERROR, `llm ${res.status}: ${JSON.stringify(json).slice(0, 200)}`, {
        hint: 'Check gen.model / gen.baseUrl / the API key env (LLM_API_KEY).',
      });
      const content = (json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content) || '';
      return parseReviews(content).map(clean).filter(Boolean);
    } catch (e) {
      if (e instanceof AppError) throw e;
      lastErr = e;
      if (log && log.warn) log.warn('gen_retry', { attempt, error: String(e && e.message || e).slice(0, 160) });
      if (attempt < 3) await new Promise(r => setTimeout(r, 700 * attempt));
    }
  }
  throw new AppError(CODES.CONFIG_ERROR, `llm unreachable: ${String(lastErr && lastErr.message || lastErr).slice(0, 200)}`, {
    hint: 'Network/SSL problem reaching gen.baseUrl; generation runs before Chrome so nothing was posted.',
  });
}

// ---- public API -----------------------------------------------------------

// Generate one review. Band is drawn once (7:3 long:short); attempts stay in
// that band, and only after they all fail fall back to the global 80-400 range.
async function generateOne(opts = {}) {
  const s = settings(opts.cfg);
  if (s.enabled === false) throw new AppError(CODES.CONFIG_ERROR, 'gen.enabled is false; disable --text auto or enable it');
  const keyInfo = resolveKey(s);
  if (!keyInfo.key) {
    throw new AppError(CODES.CONFIG_ERROR, `missing LLM key: set ${s.apiKeyEnv || 'LLM_API_KEY'} in the environment`, {
      hint: `export ${s.apiKeyEnv || 'LLM_API_KEY'}=... (never commit it)`,
    });
  }
  const rng = typeof opts.rng === 'function' ? opts.rng : Math.random;
  const band = opts.band || pickBand(opts.cfg, rng);
  const avoid = (opts.avoid || []).slice();
  const started = Date.now();
  let relaxed = null;
  let attempts = 0;

  for (let i = 0; i < s.maxAttempts; i++) {
    attempts++;
    const prompt = buildPrompt({
      band, count: 2, name: opts.name, alias: opts.alias, rating: opts.rating,
      hint: opts.hint || opts.notes || '', avoid, rng,
    });
    const got = await call({ s, key: keyInfo.key, prompt, count: 2, fetchImpl: opts.fetch, log: opts.log });
    for (const t of got) {
      const v = validate(t, { cfg: opts.cfg, minWords: s.minWords, maxWords: s.maxWords, avoid });
      if (!v.ok) continue;
      if (v.words >= band.min && v.words <= band.max) {
        return { text: t, words: v.words, band: band.band, model: s.model, keyEnv: keyInfo.env, attempts, ms: Date.now() - started };
      }
      if (!relaxed) relaxed = { text: t, words: v.words };
    }
  }
  if (relaxed) {
    return { text: relaxed.text, words: relaxed.words, band: 'off', model: s.model, keyEnv: keyInfo.env, attempts, ms: Date.now() - started };
  }
  throw new AppError(CODES.NO_TEXT, `llm produced no acceptable review in ${attempts} attempt(s)`, {
    hint: `Widen gen.${band.band}Range (${band.min}-${band.max} words) or raise gen.maxAttempts.`,
  });
}

async function generateMany(opts = {}) {
  const n = Math.max(1, Number(opts.count || 1));
  const out = [];
  const rng = typeof opts.rng === 'function' ? opts.rng : Math.random;
  for (let i = 0; i < n; i++) {
    const r = await generateOne({ ...opts, rng, avoid: [...(opts.avoid || []), ...out.map(x => x.text)] });
    out.push(r);
  }
  return out;
}

module.exports = {
  DEFAULTS, SYS, generateOne, generateMany, pickBand, validate, buildPrompt,
  settings, resolveKey, clean, wordCount, similarity, parseReviews,
};
