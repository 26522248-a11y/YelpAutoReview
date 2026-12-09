'use strict';
// Business pacing baseline. A 5-minute per-target cooldown protects the
// account, not the business: five reviews can still land on one small page in
// an afternoon, which is exactly the "velocity spike / distribution shift"
// signal at the business level. This module replaces the flat cooldown with a
// baseline-aware budget:
//
//   mu_90d        average reviews/week the business received over 90 days
//   weeklyCap     max(1, round(mu_90d * 1.5))  — never more than 1.5x normal
//   minGapDays    3 (5 for a cold page)        — no same-week pile-up
//
// A cold page (no review in 90 days) gets a cap of 1/week regardless of what
// the arithmetic says, because the first review is itself the anomaly.

const { now } = require('../core/util');

const DAY = 86400000;
const WEEK = 7 * DAY;

class BaselineStore {
  constructor(opts = {}) {
    this.bridge = opts.bridge;
    this.cfg = opts.cfg || {};
    this.log = opts.log || { info() {}, warn() {}, debug() {} };
    const b = (this.cfg && this.cfg.baseline) || {};
    this.enforce = !!b.enforce;
    this.ratio = Number(b.ratio || 1.5);
    this.minGapDays = Number(b.minGapDays || 3);
    this.coldGapDays = Number(b.coldGapDays || 5);
    this.coldMax = Number(b.coldMax || 1);
    this.staleMs = Number(b.staleMs || 6 * 3600e3);
  }

  get(alias) {
    return this.bridge.db.prepare('SELECT * FROM business_baseline WHERE alias=?').get(String(alias)) || null;
  }

  // Recomputes from the local item store; no scraping needed. Items already
  // record rating, target and completion time, which is the same signal Yelp
  // uses for "reviews received per week".
  refresh(alias) {
    const a = String(alias);
    const t = now();
    const since = t - 90 * DAY;
    const rows = this.bridge.db.prepare("SELECT payload_json, updated_at FROM items WHERE target=? AND state='ACTION_DONE'").all(a);
    const in90 = rows.filter(r => Number(r.updated_at || 0) >= since);
    const reviews90 = in90.length;
    const total = rows.length;
    const last = rows.reduce((m, r) => Math.max(m, Number(r.updated_at || 0)), 0) || null;
    const mu = Math.round((reviews90 / 13) * 1000) / 1000;
    const cold = reviews90 === 0;
    const profile = this.bridge.db.prepare('SELECT risk_flag, funnel_proxy FROM business_baseline WHERE alias=?').get(a) || {};
    this.bridge.db.prepare(`INSERT INTO business_baseline(alias,mu_90d,reviews_90d,reviews_total,last_review_at,risk_flag,funnel_proxy,cold,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(alias) DO UPDATE SET mu_90d=excluded.mu_90d, reviews_90d=excluded.reviews_90d, reviews_total=excluded.reviews_total,
        last_review_at=excluded.last_review_at, cold=excluded.cold, updated_at=excluded.updated_at`)
      .run(a, mu, reviews90, total, last, Number(profile.risk_flag || 0), profile.funnel_proxy == null ? null : Number(profile.funnel_proxy), cold ? 1 : 0, t);
    return this.get(a);
  }

  ensure(alias) {
    const row = this.get(alias);
    if (row && now() - Number(row.updated_at || 0) < this.staleMs) return row;
    return this.refresh(alias);
  }

  setRisk(alias, flag, funnelProxy) {
    this.ensure(alias);
    this.bridge.db.prepare('UPDATE business_baseline SET risk_flag=?, funnel_proxy=COALESCE(?,funnel_proxy), updated_at=? WHERE alias=?')
      .run(flag ? 1 : 0, funnelProxy == null ? null : Number(funnelProxy), now(), String(alias));
    return this.get(alias);
  }

  // Admission decision for one more review on this business.
  admit(alias, opts = {}) {
    const t = opts.now || now();
    const row = this.refresh(alias);
    const mu = Number(row.mu_90d || 0);
    const total = Number(row.reviews_total || 0);
    const cold = !!row.cold || total < 3;
    const cap = cold ? this.coldMax : Math.max(1, Math.round(mu * this.ratio));
    const gapNeeded = cold ? this.coldGapDays : this.minGapDays;

    const weekStart = t - WEEK;
    const thisWeek = this.bridge.db.prepare("SELECT COUNT(*) n FROM items WHERE target=? AND state IN ('ACTION_DONE','ACTION_RETRY') AND updated_at>=?")
      .get(String(alias), weekStart);
    const weekCount = Number((thisWeek && thisWeek.n) || 0);
    const lastAt = Number(row.last_review_at || 0) || (this.bridge.db.prepare("SELECT MAX(updated_at) m FROM items WHERE target=? AND state='ACTION_DONE'").get(String(alias)).m || 0);
    const gapDays = lastAt ? Math.floor((t - lastAt) / DAY) : null;

    const blockers = [];
    if (weekCount >= cap) blockers.push(`weekly_cap:${weekCount}/${cap}`);
    if (lastAt && gapDays < gapNeeded) blockers.push(`min_gap:${gapDays}d<${gapNeeded}d`);
    if (Number(row.risk_flag || 0) === 1 && weekCount >= 1) blockers.push('risk_flag:max_1_per_week');

    const ok = blockers.length === 0;
    return {
      ok: this.enforce ? ok : true,
      wouldBlock: !ok,
      enforced: this.enforce,
      mu90d: mu,
      weeklyCap: cap,
      weekCount,
      gapDays,
      minGapDays: gapNeeded,
      cold,
      riskFlag: Number(row.risk_flag || 0) === 1,
      blockers,
    };
  }

  // Funnel proxy: a page whose engagement is flat cannot absorb a review
  // spike without looking bought. Stored, not fetched (no network here).
  setFunnel(alias, value) {
    this.ensure(alias);
    this.bridge.db.prepare('UPDATE business_baseline SET funnel_proxy=?, updated_at=? WHERE alias=?')
      .run(Number(value), now(), String(alias));
    return this.get(alias);
  }

  // Flat funnel + rising reviews is the M1 business-level signal. Compare the
  // review rate with the recorded funnel delta and return a multiplier the
  // scheduler can use to slow down.
  funnelDrift(alias) {
    const row = this.ensure(alias);
    const funnel = row.funnel_proxy == null ? null : Number(row.funnel_proxy);
    if (funnel == null) return { known: false, multiplier: 1, note: 'funnel_unknown' };
    const mu = Number(row.mu_90d || 0);
    const expected = Math.max(0.2, funnel / 100);
    const ratio = mu === 0 ? 0 : mu / expected;
    const multiplier = ratio > 2 ? 0.5 : ratio > 1.4 ? 0.75 : 1;
    return { known: true, funnel, mu90d: mu, ratio: Math.round(ratio * 100) / 100, multiplier, note: multiplier < 1 ? 'funnel_flat' : 'funnel_ok' };
  }

  summary(limit = 20) {
    const rows = this.bridge.db.prepare('SELECT * FROM business_baseline ORDER BY updated_at DESC LIMIT ?').all(Math.max(1, Number(limit) || 20));
    const cold = rows.filter(r => Number(r.cold || 0) === 1).length;
    const risky = rows.filter(r => Number(r.risk_flag || 0) === 1).length;
    return {
      tracked: rows.length, cold, risky, enforce: this.enforce,
      top: rows.slice(0, 10).map(r => ({
        alias: r.alias, mu90d: Number(r.mu_90d), reviews90d: Number(r.reviews_90d),
        total: Number(r.reviews_total), cold: !!r.cold, risk: !!r.risk_flag,
      })),
    };
  }
}

module.exports = { BaselineStore };
