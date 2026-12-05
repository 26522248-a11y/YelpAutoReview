'use strict';
// Retry với exponential backoff + jitter cho lỗi mạng/5xx.
const logger = require('./logger');

const sleep = ms => new Promise(r => setTimeout(r, ms));

function isTransient(err, res) {
  if (res && [408, 425, 429, 500, 502, 503, 504].includes(Number(res.status))) return true;
  const s = String((err && (err.code || err.message)) || '');
  return /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket hang up|proxy timeout|tls timeout|network|fetch failed|timeout/i.test(s);
}

async function retry(fn, opts = {}) {
  const retries = Math.max(0, Number(opts.retries ?? 3));
  const base = Number(opts.baseMs ?? 500);
  const factor = Number(opts.factor ?? 2);
  const max = Number(opts.maxMs ?? 8000);
  const label = opts.label || 'op';
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const out = await fn(attempt);
      if (out && out.__retry) { lastErr = out.err || new Error('retry requested'); }
      else return out;
    } catch (e) {
      lastErr = e;
      if (opts.fatal && opts.fatal(e)) throw e;
    }
    if (attempt === retries) break;
    const wait = Math.min(max, base * Math.pow(factor, attempt)) + Math.floor(Math.random() * 250);
    logger.warn(`retry ${label} ${attempt + 1}/${retries} sau ${wait}ms`, { err: lastErr && lastErr.message });
    if (opts.onRetry) { try { opts.onRetry(attempt, lastErr); } catch (e) {} }
    await sleep(wait);
  }
  throw lastErr || new Error(`${label} failed`);
}

module.exports = { retry, isTransient, sleep };
