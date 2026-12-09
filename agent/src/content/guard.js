'use strict';
// Single preflight used by both the seeder (before a job exists) and the action
// engine (before a mutation). It aggregates the M1 gates — identity tier, geo
// consistency, business pacing, co-review overlap — and the M2 gates — content
// stylometry, timeVisited plausibility.
//
// Each component has its own enforce flag, so rollout follows the plan: shadow
// mode by default, flip one component at a time after its gate passes. A shadow
// verdict is still written to `guard_log`, which is what makes the gate
// measurable instead of anecdotal.

const { now } = require('../core/util');

function uniq(list) {
  return [...new Set(list.filter(Boolean))];
}

// A blocker is either fixable by waiting or not. Deferring a static failure is
// how an item spins forever: "review is 39 words" does not become true after
// six hours, and "hidden_rate 0.31" does not heal overnight. Static failures go
// to QUARANTINE so a human (or a rewritten payload) can act; only time-dependent
// constraints get a defer.
const TRANSIENT = [
  /^pacing:weekly_cap/,
  /^pacing:min_gap/,
  /^pacing:risk_flag/,
  /^timing:too_recent$/,
  /^graph:lockstep_gap/,
  /^identity:asn_churn/,
  /^identity:transport_switch/,
  /^identity:monthly_cap/,
];

function isTransient(blocker) {
  return TRANSIENT.some(re => re.test(String(blocker)));
}

// Tier and monthly cap move on the scale of weeks, not hours. Spinning every
// six hours for a month is noise; a 72h retry is enough to catch the change.
function deferMsFor(blocker, cfg) {
  const base = Number((cfg && cfg.action && cfg.action.guardDeferMs) || 6 * 3600e3);
  if (/^identity:monthly_cap/.test(String(blocker))) return Math.max(base, 72 * 3600e3);
  return base;
}

class PreflightGuard {
  constructor(opts = {}) {
    this.cfg = opts.cfg || {};
    this.bridge = opts.bridge;
    this.log = opts.log || { info() {}, warn() {}, debug() {} };
    this.identity = opts.identity || null;
    this.baseline = opts.baseline || null;
    this.graph = opts.graph || null;
    this.content = opts.content || null;
    this.timing = opts.timing || null;
  }

  // `stage` is 'seed' or 'action'; it only changes what is persisted, never the
  // rules, so a job cannot pass the seeder and then fail for a different reason.
  //
  // Enforcement is per component. A non-enforced component still reports its
  // reasons, but they land in `shadowBlockers` and never stop the action. That
  // is what makes the G1/G2 rollout safe: turn one flag on, watch the numbers,
  // then the next.
  run(input = {}) {
    const account = input.account;
    const alias = input.alias;
    const text = input.text;
    const rating = Number(input.rating || 5);
    const hard = [];
    const shadow = [];
    const warnings = [];
    const details = {};

    const collect = (name, verdict, prefix = '') => {
      if (!verdict) return;
      details[name] = verdict;
      const list = (verdict.blockers || []).map(x => (prefix ? `${prefix}:${x}` : x));
      if (verdict.wouldBlock) (verdict.enforced === false ? shadow : hard).push(...list);
      else if (verdict.enforced !== false && list.length) hard.push(...list);
      if (Array.isArray(verdict.warnings)) warnings.push(...verdict.warnings);
    };

    if (this.identity) {
      collect('identity', this.identity.admit(account, input.target || {}), 'identity');
    }

    if (this.baseline) {
      collect('baseline', this.baseline.admit(alias, { now: input.now }), 'pacing');
    }

    if (this.graph) {
      collect('graph', this.graph.admit(account, alias, { idx: input.graphIdx }), 'graph');
    }

    if (this.content && text) {
      const c = this.content.audit({
        text,
        rating,
        history: input.history || this.content.history(account, 25, { excludeId: input.itemId }),
      });
      collect('content', c, 'content');
      if (Array.isArray(c.reasons)) warnings.push(...c.reasons);
      if (input.itemId) this.content.record({ id: input.itemId, account, target: alias }, c);
    }

    if (this.timing && input.visitedAt) {
      const p = this.timing.plausible(input.visitedAt, input.now || now());
      details.timing = p;
      if (!p.ok) hard.push(`timing:${p.reason}`);
    }

    if (this.identity && input.session) {
      const row = this.identity.get(account);
      if (row) {
        const { consistency } = require('../core/geo');
        const chk = consistency(
          { city: row.home_city, tz: row.home_tz, locale: row.home_locale, confident: !!row.home_ip },
          { tz: input.session.tz, locale: input.session.locale, city: input.session.city },
        );
        details.geo = chk;
        if (!chk.ok) hard.push(...chk.blockers.map(x => `geo:${x}`));
        warnings.push(...chk.warnings);
      }
    }

    const uniqueBlockers = uniq(hard);
    const uniqueShadow = uniq(shadow.filter(x => !uniqueBlockers.includes(x)));
    const uniqueWarnings = uniq(warnings);
    const staticBlockers = uniqueBlockers.filter(b => !isTransient(b));
    const transientBlockers = uniqueBlockers.filter(b => isTransient(b));
    const deferMs = transientBlockers.length
      ? Math.max(...transientBlockers.map(b => deferMsFor(b, this.cfg)))
      : deferMsFor('default', this.cfg);

    const verdict = {
      ok: uniqueBlockers.length === 0,
      wouldBlock: uniqueBlockers.length > 0 || uniqueShadow.length > 0,
      shadow: uniqueShadow.length > 0,
      shadowBlockers: uniqueShadow,
      blockers: uniqueBlockers,
      staticBlockers,
      transientBlockers,
      deferMs,
      warnings: uniqueWarnings,
      details,
    };

    if (this.bridge) {
      try {
        this.bridge.db.prepare('INSERT INTO guard_log(ts,item_id,account,target,stage,mode,ok,blockers,warnings) VALUES (?,?,?,?,?,?,?,?,?)')
          .run(
            now(), input.itemId || null, account || null, alias || null, input.stage || 'seed',
            verdict.shadow ? 'shadow' : 'enforce', verdict.ok ? 1 : 0,
            JSON.stringify(uniqueBlockers.concat(uniqueShadow.map(x => `~${x}`))).slice(0, 1000),
            JSON.stringify(uniqueWarnings).slice(0, 1000),
          );
      } catch (e) { /* logging must never fail a job */ }
    }
    return verdict;
  }

  summary(limit = 20) {
    if (!this.bridge) return { total: 0 };
    const total = this.bridge.db.prepare('SELECT COUNT(*) n FROM guard_log').get();
    const byStage = this.bridge.db.prepare('SELECT stage, mode, COUNT(*) n FROM guard_log GROUP BY stage, mode').all();
    const recent = this.bridge.db.prepare('SELECT ts,item_id,account,target,stage,mode,ok,blockers FROM guard_log ORDER BY id DESC LIMIT ?')
      .all(Math.max(1, Number(limit) || 20));
    const blocked = this.bridge.db.prepare('SELECT COUNT(*) n FROM guard_log WHERE ok=0').get();
    return {
      total: Number(total.n || 0),
      blocked: Number(blocked.n || 0),
      byStage: byStage.map(r => ({ stage: r.stage, mode: r.mode, n: Number(r.n) })),
      recent,
    };
  }
}

module.exports = { PreflightGuard };
