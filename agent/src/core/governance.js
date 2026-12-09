'use strict';
// Effort governance. The plan commits to M1:M2:M3 = 5:2:1 (62.5 / 25 / 12.5 %).
// Without a ledger that ratio silently drifts: polish work is more pleasant than
// hard-trigger work, so M3 grows and M1 shrinks exactly when it must not.
//
// Two mechanisms:
//   1. effort_log   — every work package logs person-days against its tier.
//   2. gates        — G0..G5 state, so rollout cannot proceed past a failed gate.
//
// `assertRatio` returns alerts the daemon and the weekly steering read; it never
// blocks code, because the ledger is an observation, not a lock.

const { now } = require('../core/util');
const { AppError, CODES } = require('./errors');

const WEIGHTS = { 1: 5, 2: 2, 3: 1 };
const TOTAL_WEIGHT = 8;
const TARGET = { m1: 0.625, tolerance: 0.05 };

// The 20 work packages from the plan, with tier and effort. Kept here so
// `effort summary` can report planned vs logged without parsing Markdown.
const PACKAGES = [
  { id: 'M1-01', tier: 1, pd: 12, owner: 'E1+E2', name: 'Journey engine + browser transport' },
  { id: 'M1-02', tier: 1, pd: 5, owner: 'E2', name: 'Asset whitelist + telemetry' },
  { id: 'M1-03', tier: 1, pd: 5, owner: 'E1+OPS', name: 'Observer role split' },
  { id: 'M1-04', tier: 1, pd: 8, owner: 'E1+E2', name: 'Identity/session ledger + sticky proxy' },
  { id: 'M1-05', tier: 1, pd: 6, owner: 'E2+OPS', name: 'Geo/time/timeVisited engine' },
  { id: 'M1-06', tier: 1, pd: 7, owner: 'E1+OPS', name: 'Trust-tier seeder + baseline pacing' },
  { id: 'M1-07', tier: 1, pd: 7, owner: 'E1+DATA', name: 'Graph monitor + overlap scheduler' },
  { id: 'M1-08', tier: 1, pd: 4, owner: 'OPS+E2', name: 'Photo/EXIF evidence pipeline' },
  { id: 'M1-09', tier: 1, pd: 6, owner: 'E1+OPS', name: 'Integration + 50-review pilot' },
  { id: 'M2-01', tier: 2, pd: 7, owner: 'CONTENT+E1', name: 'Content style engine + human edit SOP' },
  { id: 'M2-02', tier: 2, pd: 4, owner: 'CONTENT', name: 'Rating mix + distribution shift' },
  { id: 'M2-03', tier: 2, pd: 4, owner: 'OPS+DATA', name: 'Post-care calendar + entropy' },
  { id: 'M2-04', tier: 2, pd: 3, owner: 'DATA+OPS', name: 'Business baseline + risk flag' },
  { id: 'M2-05', tier: 2, pd: 3, owner: 'OPS', name: 'Travel model + social warm-up' },
  { id: 'M2-06', tier: 2, pd: 3, owner: 'OPS', name: 'Appeal + evidence pack' },
  { id: 'M3-01', tier: 3, pd: 2, owner: 'OPS', name: 'Profile completeness checklist' },
  { id: 'M3-02', tier: 3, pd: 2, owner: 'E2', name: 'Ad-block rate tuning' },
  { id: 'M3-03', tier: 3, pd: 2, owner: 'CONTENT', name: 'Edit/typo/format diversity QA' },
  { id: 'M3-04', tier: 3, pd: 3, owner: 'OPS', name: 'Community vote/compliment routine' },
  { id: 'M3-05', tier: 3, pd: 3, owner: 'E1+DATA', name: 'Dashboard/docs/training' },
];

const GATE_NAMES = ['G0', 'G1', 'G2', 'G3', 'G4', 'G5'];

const GATE_CRITERIA = {
  G0: 'baseline measured, dashboard live, rollback tag',
  G1: 'one real action with DOM journey, 0 transport switch, 0 pre-check',
  G2: '10 actions, geo consistency 100%, NR down >=30% relative',
  G3: '30 reviews, cosine <0.78, human edit >=30%, NR <=10%',
  G4: '50 reviews, overlap <0.15, velocity <=1.5x, 0 near-biclique',
  G5: '100+ reviews, NR <10%, 60-day survival >85%, account survival >90%',
};

function dayKey(ts) {
  return new Date(Number(ts || now())).toISOString().slice(0, 10);
}

class EffortLedger {
  constructor(opts = {}) {
    this.bridge = opts.bridge;
    this.cfg = opts.cfg || {};
  }

  log(entry = {}) {
    const tier = Number(entry.tier);
    if (!WEIGHTS[tier]) throw new AppError(CODES.USAGE_ERROR, `tier must be 1, 2 or 3 (got ${entry.tier})`);
    const pd = Number(entry.pd);
    if (!Number.isFinite(pd) || pd <= 0) throw new AppError(CODES.USAGE_ERROR, 'pd must be a positive number');
    const t = now();
    this.bridge.db.prepare('INSERT INTO effort_log(ts,day,package_id,tier,pd,owner,note) VALUES (?,?,?,?,?,?,?)')
      .run(t, dayKey(entry.day ? Date.parse(entry.day) : t), String(entry.packageId || 'adhoc'), tier, pd, entry.owner || null, entry.note || null);
    return { logged: { packageId: entry.packageId || 'adhoc', tier, pd } };
  }

  // Planned from the package list; logged from the ledger. Comparing both keeps
  // "we did 60 pd of M1" honest instead of aspirational.
  summary() {
    const planned = { 1: 0, 2: 0, 3: 0 };
    for (const p of PACKAGES) planned[p.tier] += p.pd;
    const plannedTotal = planned[1] + planned[2] + planned[3];
    const rows = this.bridge.db.prepare('SELECT tier, SUM(pd) pd, COUNT(*) n FROM effort_log GROUP BY tier').all();
    const logged = { 1: 0, 2: 0, 3: 0 };
    const entries = { 1: 0, 2: 0, 3: 0 };
    for (const r of rows) {
      logged[Number(r.tier)] = Math.round(Number(r.pd || 0) * 100) / 100;
      entries[Number(r.tier)] = Number(r.n || 0);
    }
    const loggedTotal = logged[1] + logged[2] + logged[3];
    const ratio = loggedTotal ? logged[1] / loggedTotal : (plannedTotal ? planned[1] / plannedTotal : 0);
    const alerts = [];
    if (loggedTotal > 0) {
      if (ratio < TARGET.m1 - TARGET.tolerance) alerts.push(`m1_underweight:${Math.round(ratio * 1000) / 10}%<62.5%`);
      if (ratio > 0.75) alerts.push(`m1_overweight:${Math.round(ratio * 1000) / 10}%>75%`);
      if (logged[3] > 0 && ratio < 0.6) alerts.push('freeze_m3');
    }
    return {
      planned: {
        m1: planned[1], m2: planned[2], m3: planned[3], total: plannedTotal,
        ratio: plannedTotal ? Math.round((planned[1] / plannedTotal) * 1000) / 10 : 0,
      },
      logged: {
        m1: logged[1], m2: logged[2], m3: logged[3], total: Math.round(loggedTotal * 100) / 100,
        ratio: loggedTotal ? Math.round(ratio * 1000) / 10 : 0,
        entries,
      },
      target: { m1Pct: TARGET.m1 * 100, tolerancePct: TARGET.tolerance * 100 },
      alerts,
      ok: alerts.length === 0,
    };
  }

  packages() {
    return PACKAGES.map(p => ({ ...p, weight: WEIGHTS[p.tier] }));
  }

  gate(name, status, note) {
    const key = String(name || '').toUpperCase();
    if (!GATE_NAMES.includes(key)) throw new AppError(CODES.USAGE_ERROR, `unknown gate ${name}; expected ${GATE_NAMES.join(',')}`);
    const st = String(status || 'pending').toLowerCase();
    if (!['pending', 'pass', 'fail', 'blocked'].includes(st)) throw new AppError(CODES.USAGE_ERROR, 'gate status must be pending|pass|fail|blocked');
    this.bridge.db.prepare('INSERT INTO gates(name,status,at,note) VALUES (?,?,?,?) ON CONFLICT(name) DO UPDATE SET status=excluded.status, at=excluded.at, note=excluded.note')
      .run(key, st, now(), note || null);
    return this.gates().find(g => g.name === key);
  }

  gates() {
    const rows = this.bridge.db.prepare('SELECT * FROM gates').all();
    const byName = new Map(rows.map(r => [r.name, r]));
    return GATE_NAMES.map(name => {
      const r = byName.get(name);
      return {
        name,
        status: r ? r.status : 'pending',
        at: r ? r.at : null,
        note: r ? r.note : null,
        criteria: GATE_CRITERIA[name],
      };
    });
  }

  // Rollout guard: a gate may only be "pass" if all earlier gates passed.
  rollout() {
    const gates = this.gates();
    const firstOpen = gates.findIndex(g => g.status !== 'pass');
    const next = firstOpen === -1 ? null : gates[firstOpen].name;
    return {
      gates,
      next,
      canScale: next === null,
      canaryPct: next === null ? 100 : (next === 'G0' ? 0 : next === 'G1' ? 10 : next === 'G2' ? 25 : next === 'G3' ? 50 : 100),
    };
  }
}

module.exports = { EffortLedger, PACKAGES, WEIGHTS, GATE_NAMES, GATE_CRITERIA, TOTAL_WEIGHT };

