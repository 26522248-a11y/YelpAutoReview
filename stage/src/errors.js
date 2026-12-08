'use strict';
// Failure taxonomy: mọi lỗi phải quy về một mã xác định để retry/quarantine đúng.
// Không có nhánh "unknown" im lặng: UNKNOWN_ERROR luôn kèm snapshot.

const CODES = Object.freeze({
  PROXY_DEAD: 'PROXY_DEAD',
  NETWORK_TIMEOUT: 'NETWORK_TIMEOUT',
  AUTH_INVALID: 'AUTH_INVALID',
  RATE_LIMITED: 'RATE_LIMITED',
  TARGET_CONDITION_NOT_MET: 'TARGET_CONDITION_NOT_MET',
  SCHEMA_DRIFT: 'SCHEMA_DRIFT',
  ACCOUNT_BANNED: 'ACCOUNT_BANNED',
  SESSION_EXPIRED: 'SESSION_EXPIRED',
  LEASE_EXPIRED: 'LEASE_EXPIRED',
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  CONFIG_ERROR: 'CONFIG_ERROR',
  UNKNOWN_ERROR: 'UNKNOWN_ERROR',
});

const RETRYABLE = new Set([
  CODES.NETWORK_TIMEOUT, CODES.RATE_LIMITED, CODES.LEASE_EXPIRED,
  CODES.TARGET_CONDITION_NOT_MET, CODES.SESSION_EXPIRED,
]);

const PERMANENT = new Set([
  CODES.SCHEMA_DRIFT, CODES.ACCOUNT_BANNED, CODES.AUTH_INVALID,
  CODES.VALIDATION_FAILED, CODES.CONFIG_ERROR,
]);

class PipelineError extends Error {
  constructor(code, message, meta = {}) {
    super(message || code);
    this.name = 'PipelineError';
    this.code = CODES[code] ? code : CODES.UNKNOWN_ERROR;
    this.meta = meta;
    this.retryable = RETRYABLE.has(this.code);
    this.permanent = PERMANENT.has(this.code);
  }
}

function codeOf(e) {
  if (!e) return CODES.UNKNOWN_ERROR;
  if (e.code && CODES[e.code]) return e.code;
  const s = String(e.message || e).toLowerCase();
  const status = e.status || (e.meta && e.meta.status);
  if (/407|proxy auth|proxy 40[0-9]|no proxy/.test(s)) return CODES.PROXY_DEAD;
  if (status === 407 || status === 403) return CODES.PROXY_DEAD;
  if (/timeout|etimedout|econnreset|eai_again|enotfound|socket hang|network/.test(s)) return CODES.NETWORK_TIMEOUT;
  if (status === 429 || /rate.?limit|too many requests/.test(s)) return CODES.RATE_LIMITED;
  if (status === 401 || /unauthor|log ?in|sign ?in|invalid session|no zss/.test(s)) return CODES.AUTH_INVALID;
  if (/incorrect|bad password|closed|sai pass/.test(s)) return CODES.ACCOUNT_BANNED;
  if (/schema|unexpected shape|missing field|invalid response/.test(s)) return CODES.SCHEMA_DRIFT;
  if (/cannot create|not eligible|condition|closed business|already/.test(s)) return CODES.TARGET_CONDITION_NOT_MET;
  return CODES.UNKNOWN_ERROR;
}

function classify(e) {
  const code = codeOf(e);
  return {
    code,
    message: String((e && e.message) || e || '').slice(0, 400),
    retryable: RETRYABLE.has(code) || !PERMANENT.has(code),
    permanent: PERMANENT.has(code),
    status: (e && (e.status || (e.meta && e.meta.status))) || null,
  };
}

module.exports = { CODES, RETRYABLE, PERMANENT, PipelineError, classify, codeOf };
