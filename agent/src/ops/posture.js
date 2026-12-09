'use strict';
// Read-only posture summary shared by the CLI status command and the daemon
// snapshot. One implementation so the dashboard and the daemon can never report
// different numbers for the same counters.

const GATE_ORDER = ['G0', 'G1', 'G2', 'G3', 'G4', 'G5'];

function planPosture(ctx) {
  try {
    const db = ctx.bridge.db;
    const one = sql => Number((db.prepare(sql).get() || {}).n || 0);
    const identity = db.prepare('SELECT tier, COUNT(*) n FROM account_identity GROUP BY tier').all();
    const byTier = { T0: 0, T1: 0, T2: 0, T3: 0 };
    for (const r of identity) byTier[`T${Number(r.tier)}`] = Number(r.n);

    const gates = db.prepare('SELECT name,status FROM gates').all();
    const map = new Map(gates.map(g => [g.name, g.status]));
    const ordered = GATE_ORDER.map(n => ({ name: n, status: map.get(n) || 'pending' }));
    const next = (ordered.find(g => g.status !== 'pass') || {}).name || null;

    const mode = {};
    for (const k of ['identity', 'baseline', 'graph', 'content']) {
      mode[k] = (ctx.cfg[k] && ctx.cfg[k].enforce) ? 'enforce' : 'shadow';
    }

    return {
      identity: {
        pinned: one('SELECT COUNT(*) n FROM account_identity WHERE home_ip IS NOT NULL'),
        byTier,
      },
      guard: {
        checks: one('SELECT COUNT(*) n FROM guard_log'),
        shadow: one("SELECT COUNT(*) n FROM guard_log WHERE mode='shadow'"),
        blocked: one('SELECT COUNT(*) n FROM guard_log WHERE ok=0'),
      },
      content: {
        audits: one('SELECT COUNT(*) n FROM content_audit'),
        blocked: one("SELECT COUNT(*) n FROM content_audit WHERE verdict='block'"),
      },
      pacing: { tracked: one('SELECT COUNT(*) n FROM business_baseline') },
      postcare: { sessions: one("SELECT COUNT(*) n FROM activity_plan WHERE status='pending'") },
      mode,
      gates: { next, passed: ordered.filter(g => g.status === 'pass').length, total: ordered.length },
    };
  } catch (e) {
    return { error: 'plan_posture_unavailable' };
  }
}

module.exports = { planPosture, GATE_ORDER };
