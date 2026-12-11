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
  if (!Number.isFinite(rc) || rc <= 0) return jitterHours(s.targetDefaultH || [24, 48], `${seed}:default`, 24);
  if (rc < Number(s.targetSmallMax || 30)) return jitterHours(s.targetSmallH || [24, 48], `${seed}:small`, 24);
  if (rc <= Number(s.targetMediumMax || 150)) return jitterHours(s.targetMediumH || [12, 24], `${seed}:medium`, 12);
  return jitterHours(s.targetLargeH || [6, 12], `${seed}:large`, 6);
}

function accountGapHours(seedCfg, email) {
  const s = seedCfg || {};
  return jitterHours([s.accountCooldownMinH || 18, s.accountCooldownMaxH || 36], `acct:${email}`, 18);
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

function sameState(aCity, tCity) {
  if (!aCity || !tCity) return false;
  const a = findMetro(aCity);
  const t = findMetro(tCity);
  return !!(a && t && a.state === t.state);
}

function metroState(city) {
  const m = findMetro(city);
  return m ? m.state : null;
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

// Rolling 7-day cap: the Nth most recent ACTION_DONE must age out before the
// account may post again. This is the only place the cap is computed, so seed
// and action agree even when a submission fails after the slot was reserved.
function accountWeeklyWait({ bridge, email, nowMs, cap, windowMs }) {
  const limit = Math.max(1, Number(cap == null ? 3 : cap));
  const span = Math.max(86400e3, Number(windowMs || 7 * 86400e3));
  if (!bridge || !bridge.db || !email) return 0;
  const t = Number(nowMs || Date.now());
  try {
    const rows = bridge.db.prepare(
      "SELECT updated_at FROM items WHERE account=? AND state='ACTION_DONE' AND updated_at>=? ORDER BY updated_at ASC",
    ).all(String(email), t - span);
    if (rows.length < limit) return 0;
    const boundary = Number(rows[rows.length - limit].updated_at) || 0;
    return Math.max(0, boundary + span - t);
  } catch (e) { return 0; }
}

// Both engines read the same clock sources: last_action_at is written when a
// slot is consumed, last_review_at when a review lands. Taking the maximum keeps
// a failed submit from granting an early second attempt.
function accountCooldownWait({ cfg, account, nowMs, bridge }) {
  const email = account && account.email;
  const t = Number(nowMs || Date.now());
  const last = Math.max(Number(account && account.last_action_at || 0), Number(account && account.last_review_at || 0));
  const interval = cooldownWait(last, accountCooldownMs(cfg, email), t);
  const seedCfg = (cfg && cfg.seed) || {};
  const weekly = accountWeeklyWait({
    bridge, email, nowMs: t,
    cap: seedCfg.accountWeeklyCap == null ? 3 : seedCfg.accountWeeklyCap,
  });
  return Math.max(interval, weekly);
}

function targetCooldownWait({ cfg, target, alias, nowMs }) {
  const last = Number(target && target.last_action_at || 0);
  return cooldownWait(last, targetCooldownMs(cfg, target && target.review_count, alias), nowMs);
}

// The single preflight. Returns blockers in priority order; `waitMs > 0` means
// the item may retry later, `waitMs === 0` means a human must fix it.
// Geo is a soft signal: a cross-metro item is allowed (warning), never blocked
// here — the seed decides the pairing, and the account keeps its own IP/tz.
function preflight({ cfg, account, target, alias, text, nowMs, bridge }) {
  const t = Number(nowMs || Date.now());
  const blockers = [];
  const warnings = [];
  const acc = account || {};
  if (!acc.email) blockers.push({ code: 'NO_ACCOUNT', waitMs: 0, message: 'account is missing' });
  else if (BLOCKED_STATE.test(String(acc.state || ''))) {
    blockers.push({ code: 'ACCOUNT_BLOCKED', waitMs: 0, message: `account state is ${acc.state}` });
  } else {
    if (!acc.city || !acc.tz || !acc.sticky_proxy_id) {
      blockers.push({ code: 'ACCOUNT_GEO_UNPINNED', waitMs: 0, message: 'account is missing city/tz/pinned proxy' });
    }
    const accWait = accountCooldownWait({ cfg, account: acc, nowMs: t, bridge });
    if (accWait > 0) blockers.push({ code: 'ACCOUNT_COOLDOWN', waitMs: accWait, message: 'account cooldown' });
  }

  const tg = target || {};
  if (!tg.biz) {
    blockers.push({ code: 'TARGET_NOT_ENRICHED', waitMs: 0, message: 'target has no biz encid' });
  } else {
    if (!tg.city) warnings.push('missing_city');
    if (!parseHours(tg.hours_json)) warnings.push('missing_hours');
    if (tg.city && acc.city && !sameArea(acc.city, tg.city)) warnings.push('cross_metro');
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
    warnings,
    retryAt: blockers.reduce((max, b) => Math.max(max, Number(b.waitMs) || 0), 0),
  };
}

module.exports = {
  MIN_TEXT,
  BLOCKED_STATE,
  hashUnit, jitterHours, accountGapHours, targetGapHours,
  accountCooldownMs, targetCooldownMs, accountCooldownWait, accountWeeklyWait, targetCooldownWait,
  sameArea, sameState, metroState, parseHours, checkText, preflight,
};

