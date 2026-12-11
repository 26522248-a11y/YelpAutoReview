'use strict';
// Read-only execution plan. `run --dry-run` never claims an item, never opens a
// browser and never touches the network: it reads the bridge, applies the shared
// policy and prints what would happen, so a dirty exit or a cooldown is visible
// without leaving a half-filled review form on a real account.

const policy = require('../core/policy');

const RECON_READY = ['NEW', 'RECON_QUEUED'];
const ACTION_READY = ['RECON_PASSED'];

function planItem(bridge, cfg, item, stage, nowMs) {
  const payload = item.payload || {};
  const acc = bridge.getAccount(item.account) || { email: item.account };
  const target = bridge.getTarget(item.target) || {};
  const verdict = policy.preflight({
    cfg, account: acc, target, alias: item.target,
    text: payload.text != null ? payload.text : null,
    nowMs, bridge,
  });
  return {
    itemId: item.id,
    stage,
    account: item.account,
    metro: acc.metro || acc.city || null,
    pinnedProxy: acc.sticky_proxy_id ? String(acc.sticky_proxy_id).split('|')[0] : null,
    alias: item.target,
    rating: Number(payload.rating || 5),
    textLen: String(payload.text || '').length,
    policyPass: verdict.ok,
    softWarnings: [...new Set([...(Array.isArray(payload.softWarnings) ? payload.softWarnings : []), ...(verdict.warnings || [])])],
    blockReason: verdict.ok ? null : verdict.blockers.map(b => b.code).join(','),
  };
}

function stageRows(bridge, stage, limit, accountId) {
  const states = stage === 'recon' ? RECON_READY : ACTION_READY;
  const args = [...states];
  let sql = `SELECT * FROM items WHERE state IN (${states.map(() => '?').join(',')})`;
  if (accountId) { sql += ' AND account=?'; args.push(String(accountId)); }
  sql += ' ORDER BY priority DESC, next_run_at ASC, updated_at ASC LIMIT ?';
  args.push(Math.max(1, Number(limit) || 1));
  return bridge.db.prepare(sql).all(...args);
}

function buildPlan({ cfg, bridge, mode = 'both', limit = 10, accountId = null }) {
  const nowMs = Date.now();
  const plan = [];
  const doRecon = mode === 'both' || mode === 'recon';
  const doAction = mode === 'both' || mode === 'action';
  if (doRecon) {
    for (const item of stageRows(bridge, 'recon', limit, accountId)) plan.push(planItem(bridge, cfg, item, 'recon', nowMs));
  }
  if (doAction) {
    for (const item of stageRows(bridge, 'action', limit, accountId)) plan.push(planItem(bridge, cfg, item, 'action', nowMs));
  }
  return plan;
}

module.exports = { buildPlan, planItem };
