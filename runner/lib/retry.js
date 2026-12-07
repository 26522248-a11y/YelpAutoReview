'use strict';
const { CODE, isTerminal, isRetryable } = require('./verdict');

// One policy table. Before this, "should we retry?" was `att < 2` in one place,
// `att < 5` in another, and a bare `continue` in a third.
const SCOPE = Object.freeze({ NONE: 'none', LANE: 'lane', CHUNK: 'chunk', ROW: 'row' });

function backoff(attemptNo, baseMs, jitter) {
  const n = Math.max(1, attemptNo);
  const raw = Math.min(30000, baseMs * Math.pow(2, n - 1));
  const j = jitter === undefined ? 0.2 : jitter;
  // Jitter stops N workers retrying in lockstep after a shared upstream blip.
  const delta = raw * j * Math.random();
  return Math.round(raw - raw * j / 2 + delta);
}

function decide(code, attemptNo, cfg) {
  const r = (cfg && cfg.retry) || { maxAttempts: 5, unableAttempts: 2, routeAttempts: 2, backoffMs: 800 };
  const n = Math.max(1, attemptNo | 0);
  const base = { retry: false, scope: SCOPE.NONE, delayMs: 0, billable: true, reason: code };

  if (isTerminal(code)) return { ...base, reason: 'terminal' };
  if (!isRetryable(code)) return base;
  if (n >= r.maxAttempts) return { ...base, reason: 'attempts-exhausted' };

  switch (code) {
    case CODE.TOKFAIL:
      // No POST was spent, so this retry is not billable and should not consume the row budget.
      return { ...base, retry: true, scope: SCOPE.LANE, billable: false, delayMs: 300, reason: 'mint' };
    case CODE.ROUTE:
      return n < r.routeAttempts
        ? { ...base, retry: true, scope: SCOPE.LANE, delayMs: 300, reason: 'route-noise' }
        : { ...base, retry: true, scope: SCOPE.CHUNK, delayMs: backoff(n, r.backoffMs), reason: 'route-exhausted' };
    case CODE.UNABLE:
      return n < r.unableAttempts
        ? { ...base, retry: true, scope: SCOPE.LANE, delayMs: backoff(n, r.backoffMs), reason: 'unable' }
        : { ...base, retry: true, scope: SCOPE.CHUNK, delayMs: backoff(n, r.backoffMs), reason: 'unable-exhausted' };
    case CODE.LINK:
      // link/unable are IP-level answers: same lane is usually still burned.
      return { ...base, retry: true, scope: SCOPE.CHUNK, delayMs: backoff(n, r.backoffMs), reason: 'burned-exit' };
    case CODE.R429:
      return { ...base, retry: true, scope: SCOPE.LANE, delayMs: 5000, reason: 'rate-window' };
    case CODE.R403:
    case CODE.R407:
      return { ...base, retry: true, scope: SCOPE.CHUNK, delayMs: backoff(n, r.backoffMs), billable: code === CODE.R403, reason: code };
    case CODE.NOSESSION:
      return { ...base, retry: true, scope: SCOPE.CHUNK, delayMs: backoff(n, r.backoffMs), reason: 'session-check' };
    default:
      return { ...base, retry: true, scope: SCOPE.CHUNK, delayMs: backoff(n, r.backoffMs), reason: 'transient' };
  }
}

module.exports = { SCOPE, decide, backoff };
