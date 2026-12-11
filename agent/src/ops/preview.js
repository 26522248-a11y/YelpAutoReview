'use strict';
// Read-only execution plan. `run --dry-run` never claims an item, never opens a
// browser and never touches the network: it reads the bridge, applies the shared
// policy and prints what would happen.

const policy = require('../core/policy');

const READY = ['PENDING'];

function planItem(bridge, cfg, item, nowMs) {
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
    stage: 'execute',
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

function stageRows(bridge, limit, accountId, id) {
  const args = [];
  let sql = `SELECT * FROM items WHERE state IN (${READY.map(() => '?').join(',')})`;
  args.push(...READY);
  if (id) { sql += ' AND id=?'; args.push(String(id)); }
  if (accountId) { sql += ' AND account=?'; args.push(String(accountId)); }
  sql += ' ORDER BY priority DESC, next_run_at ASC, updated_at ASC LIMIT ?';
  args.push(Math.max(1, Number(limit) || 1));
  return bridge.db.prepare(sql).all(...args);
}

function buildPlan({ cfg, bridge, limit = 10, accountId = null, id = null }) {
  const nowMs = Date.now();
  return stageRows(bridge, limit, accountId, id).map(item => planItem(bridge, cfg, item, nowMs));
}

module.exports = { buildPlan, planItem };
