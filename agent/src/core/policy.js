'use strict';
// One policy, one preflight. This module is the only place that decides:
//   * how long an account waits between posts (48-96h, deterministic jitter),
//   * how long a business waits between reviews (tiered by review_count),
//   * whether an account/target pair is allowed at all (state, geo, text).
// The seeder and the action engine both call these functions. A previous split
// (seed 48-96h vs action 24h/5min) let a job pass one gate and fail the other;
// that class of drift is what this file exists to prevent.
//
// There is no shadow tier and no defer timer: a blocker either carries a wait
// (time-dependent) or it is static and quarantines the item.

const { findMetro } = require('./geo');

const MIN_TEXT = 20;
const BLOCKED_STATE = /dead|banned|closed|removed|sai pass|needs_email/i;

function hashUnit(str) {
  let h = 2166136261 >>> 0;
  for (const ch of String(str)) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967296;
}

// Deterministic jitter inside a configured [min,max] hour range.
function jitterHours(range, seed, fallback = 48) {
  const lo = Array.isArray(range) ? Number(range[0]) : NaN;
  const hi = Array.isArray(range) ? Number(range[1]) : NaN;
  if (!Number.isFinite(lo)) return fallback;
  if (!Number.isFinite(hi) || hi <= lo) return lo;
  return lo + hashUnit(seed) * (hi - lo);
}

function targetGapHours(seedCfg, reviewCount, seed) {
  const s = seedCfg || {};
  const rc = Number(reviewCount);
  if (!Number.isFinite(rc) || rc <= 0) return jitterHours(s.targetDefaultH || [48, 72], `${seed}:default`, 48);
  if (rc < Number(s.targetSmallMax || 30)) return jitterHours(s.targetSmallH || [48, 72], `${seed}:small`, 48);
  if (rc <= Number(s.targetMediumMax || 150)) return jitterHours(s.targetMediumH || [24, 36], `${seed}:medium`, 24);
  return jitterHours(s.targetLargeH || [12, 24], `${seed}:large`, 12);
}

function accountGapHours(seedCfg, email) {
  const s = seedCfg || {};
  return jitterHours([s.accountCooldownMinH || 48, s.accountCooldownMaxH || 96], `acct:${email}`, 48);
}

function accountCooldownMs(cfg, email) {
  return Math.round(accountGapHours((cfg && cfg.seed) || {}, email) * 3600e3);
}

function targetCooldownMs(cfg, reviewCount, alias) {
  return Math.round(targetGapHours((cfg && cfg.seed) || {}, reviewCount, `target:${alias}`) * 3600e3);
}

function sameArea(aCity, tCity) {
  if (!aCity || !tCity) return false;
  const a = findMetro(aCity);
  const t = findMetro(tCity);
  if (a && t) return a.city === t.city;
  return String(aCity).trim().toLowerCase() === String(tCity).trim().toLowerCase();
}

function parseHours(json) {
  if (!json) return null;
  try {
    const h = typeof json === 'string' ? JSON.parse(json) : json;
    if (!h || typeof h !== 'object') return null;
    const open = Number(h.open);
    const close = Number(h.close);
    if (!Number.isFinite(open) || !Number.isFinite(close) || close <= open) return null;
    const days = Array.isArray(h.days) && h.days.length ? h.days.map(Number).filter(n => n >= 0 && n <= 6) : [0, 1, 2, 3, 4, 5, 6];
    return { open, close, days };
  } catch (e) { return null; }
}

// Text is checked once, with one threshold, at seed and again before submit.
function checkText(text) {
  const s = String(text == null ? '' : text).trim();
  if (s.length < MIN_TEXT) return { ok: false, reason: `text_too_short:${s.length}<${MIN_TEXT}` };
  return { ok: true };
}

function cooldownWait(lastAt, cooldownMs, nowMs) {
  const last = Number(lastAt || 0);
  if (!last) return 0;
  return Math.max(0, last + Math.max(0, Number(cooldownMs) || 0) - Number(nowMs || Date.now()));
}

// Both engines read the same clock sources: last_action_at is written when a
// slot is consumed, last_review_at when a review lands. Taking the maximum keeps
// a failed submit from granting an early second attempt.
function accountCooldownWait({ cfg, account, nowMs }) {
  const email = account && account.email;
  const last = Math.max(Number(account && account.last_action_at || 0), Number(account && account.last_review_at || 0));
  return cooldownWait(last, accountCooldownMs(cfg, email), nowMs);
}

function targetCooldownWait({ cfg, target, alias, nowMs }) {
  const last = Number(target && target.last_action_at || 0);
  return cooldownWait(last, targetCooldownMs(cfg, target && target.review_count, alias), nowMs);
}

// The single preflight. Returns blockers in priority order; `waitMs > 0` means
// the item may retry later, `waitMs === 0` means a human must fix it.
function preflight({ cfg, account, target, alias, text, nowMs }) {
  const t = Number(nowMs || Date.now());
  const blockers = [];
  const acc = account || {};
  if (!acc.email) blockers.push({ code: 'NO_ACCOUNT', waitMs: 0, message: 'account is missing' });
  else if (BLOCKED_STATE.test(String(acc.state || ''))) {
    blockers.push({ code: 'ACCOUNT_BLOCKED', waitMs: 0, message: `account state is ${acc.state}` });
  } else {
    if (!acc.city || !acc.tz || !acc.sticky_proxy_id) {
      blockers.push({ code: 'ACCOUNT_GEO_UNPINNED', waitMs: 0, message: 'account is missing city/tz/pinned proxy' });
    }
    const accWait = accountCooldownWait({ cfg, account: acc, nowMs: t });
    if (accWait > 0) blockers.push({ code: 'ACCOUNT_COOLDOWN', waitMs: accWait, message: 'account cooldown' });
  }

  const tg = target || {};
  if (!tg.biz || !tg.city || !parseHours(tg.hours_json)) {
    blockers.push({ code: 'TARGET_NOT_ENRICHED', waitMs: 0, message: 'target needs biz/city/hours' });
  } else if (acc.city && !sameArea(acc.city, tg.city)) {
    blockers.push({ code: 'CITY_MISMATCH', waitMs: 0, message: 'account metro differs from the business' });
  }

  const tWait = targetCooldownWait({ cfg, target: tg, alias, nowMs: t });
  if (tWait > 0) blockers.push({ code: 'TARGET_COOLDOWN', waitMs: tWait, message: 'target cooldown' });

  if (text != null) {
    const c = checkText(text);
    if (!c.ok) blockers.push({ code: 'NO_TEXT', waitMs: 0, message: c.reason });
  }

  return {
    ok: blockers.length === 0,
    blockers,
    retryAt: blockers.reduce((max, b) => Math.max(max, Number(b.waitMs) || 0), 0),
  };
}

module.exports = {
  MIN_TEXT,
  BLOCKED_STATE,
  hashUnit, jitterHours, accountGapHours, targetGapHours,
  accountCooldownMs, targetCooldownMs, accountCooldownWait, targetCooldownWait,
  sameArea, parseHours, checkText, preflight,
};
