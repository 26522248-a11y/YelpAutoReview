'use strict';
// Post-care calendar. The single most common way a perfectly written review
// dies three weeks later is that the account goes silent the moment the job is
// done. A real account keeps reading, checking in, voting and bookmarking.
//
// This module materialises that behaviour as rows in `activity_plan`, with the
// properties that make it look human:
//   * 2-5 sessions per week depending on tier, and one blank week every eight;
//   * actions drawn from a skewed distribution (reading dominates);
//   * reviews are never more than ~30% of sessions;
//   * hours are spread from morning to late evening so hour entropy > 3 bits.

const { Sampler, entropyBits, cv } = require('../core/sample');
const { now } = require('../core/util');

const DAY = 86400000;

const ACTIONS = [
  ['read', 55],
  ['checkin', 15],
  ['vote', 16],
  ['photo', 8],
  ['bookmark', 4],
  ['review', 2],
];

const SESSIONS = { 0: 0, 1: 2, 2: 3, 3: 4 };

class PostCare {
  constructor(opts = {}) {
    this.bridge = opts.bridge;
    this.cfg = opts.cfg || {};
    const p = (this.cfg && this.cfg.postcare) || {};
    this.weeks = Number(p.weeks || 13);
    this.blankEvery = Number(p.blankEvery || 8);
    this.maxReviewShare = Number(p.maxReviewShare || 0.3);
    this.minHourEntropy = Number(p.minHourEntropy || 3);
  }

  generate(email, opts = {}) {
    const tier = Number(opts.tier == null ? 1 : opts.tier);
    const startAt = Number(opts.startAt || now());
    const weeks = Math.max(1, Number(opts.weeks || this.weeks));
    const s = new Sampler(opts.seed || `postcare:${email}:${tier}:${weeks}`);
    const perWeek = SESSIONS[tier] == null ? 2 : SESSIONS[tier];
    const rows = [];
    for (let w = 0; w < weeks; w++) {
      if (perWeek === 0) break;
      if (this.blankEvery > 0 && w > 0 && w % this.blankEvery === 0) continue; // deliberate silence
      const sessions = Math.max(1, perWeek + s.int(-1, 1));
      const usedDays = new Set();
      for (let i = 0; i < sessions; i++) {
        let dayOffset = s.int(0, 6);
        for (let k = 0; k < 5 && usedDays.has(dayOffset); k++) dayOffset = s.int(0, 6);
        usedDays.add(dayOffset);
        const day = startAt + w * 7 * DAY + dayOffset * DAY;
        const hour = s.weighted([[9, 1], [10, 1], [11, 2], [12, 3], [13, 3], [14, 2], [15, 2], [16, 3], [17, 3], [18, 4], [19, 4], [20, 3], [21, 2]]);
        const action = s.weighted(ACTIONS);
        rows.push({
          email: String(email),
          day: Math.floor(day / DAY) * DAY,
          hour,
          action,
          target: null,
          note: `w${w}`,
        });
      }
    }
    if (opts.dryRun) return { email, tier, weeks, sessions: rows.length, rows: rows.slice(0, 12) };

    this.bridge.db.prepare("DELETE FROM activity_plan WHERE email=? AND status='pending'").run(String(email));
    const ins = this.bridge.db.prepare('INSERT INTO activity_plan(email,day,hour,action,target,status,note) VALUES (?,?,?,?,?,?,?)');
    this.bridge.db.exec('BEGIN IMMEDIATE');
    try {
      for (const r of rows) ins.run(r.email, r.day, r.hour, r.action, r.target, 'pending', r.note);
      this.bridge.db.exec('COMMIT');
    } catch (e) {
      try { this.bridge.db.exec('ROLLBACK'); } catch (x) { /* ignore */ }
      throw e;
    }
    return { email, tier, weeks, sessions: rows.length };
  }

  due(dayMs) {
    const d = Number(dayMs || now());
    const from = Math.floor(d / DAY) * DAY;
    const to = from + DAY;
    return this.bridge.db.prepare("SELECT * FROM activity_plan WHERE day>=? AND day<? AND status='pending' ORDER BY day, hour").all(from, to);
  }

  complete(id) {
    this.bridge.db.prepare("UPDATE activity_plan SET status='done' WHERE id=?").run(Number(id));
    return true;
  }

  // Entropy report: hours must be spread, session counts must vary, and review
  // share must stay low. These three numbers are the whole point of post-care.
  metrics(email, opts = {}) {
    const weeks = Math.max(1, Number(opts.weeks || this.weeks));
    const since = now() - weeks * 7 * DAY;
    const rows = this.bridge.db.prepare('SELECT day,hour,action,status FROM activity_plan WHERE email=? AND day>=? ORDER BY day')
      .all(String(email), since);
    const byWeek = new Map();
    for (const r of rows) {
      const wk = Math.floor((Number(r.day) - since) / (7 * DAY));
      byWeek.set(wk, (byWeek.get(wk) || 0) + 1);
    }
    const perWeek = [...byWeek.values()];
    const hours = rows.map(r => Number(r.hour));
    const actions = new Map();
    for (const r of rows) actions.set(r.action, (actions.get(r.action) || 0) + 1);
    const reviewShare = rows.length ? (actions.get('review') || 0) / rows.length : 0;
    const h = entropyBits(hours);
    const blockers = [];
    if (rows.length && h < this.minHourEntropy) blockers.push(`hour_entropy:${h}<${this.minHourEntropy}`);
    if (rows.length && cv(perWeek) < 0.2 && perWeek.length > 2) blockers.push('weekly_cadence_flat');
    if (reviewShare > this.maxReviewShare) blockers.push(`review_share:${Math.round(reviewShare * 100)}%`);
    return {
      email: String(email), sessions: rows.length, weeks: perWeek.length,
      perWeek, hourEntropy: h, cadenceCv: cv(perWeek),
      reviewShare: Math.round(reviewShare * 1000) / 10,
      actions: Object.fromEntries(actions),
      ok: blockers.length === 0, blockers,
    };
  }

  summary(limit = 10) {
    const rows = this.bridge.db.prepare("SELECT email, COUNT(*) n, MIN(day) first, MAX(day) last FROM activity_plan WHERE status='pending' GROUP BY email ORDER BY n DESC LIMIT ?")
      .all(Math.max(1, Number(limit) || 10));
    const total = this.bridge.db.prepare("SELECT COUNT(*) n FROM activity_plan WHERE status='pending'").get();
    return {
      accounts: rows.length,
      pendingSessions: Number(total.n || 0),
      top: rows.map(r => ({ email: r.email, sessions: Number(r.n), weeks: Math.round((Number(r.last) - Number(r.first)) / (7 * DAY)) })),
    };
  }
}

module.exports = { PostCare, ACTIONS, SESSIONS };
