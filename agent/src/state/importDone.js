'use strict';
// Import terminal history from the old stage v4 bridge into the agent bridge.
// Rows are written as ACTION_DONE. If the agent already has a non-terminal row
// for the same (account,target), it is upgraded to ACTION_DONE instead of being
// skipped: skipping would leave a NEW row that could re-post history.

const path = require('path');
const { readStageBridge } = require('./legacy');
const { idOf, idemOf } = require('./bridge');
const { now } = require('../core/util');
const { AppError, CODES } = require('../core/errors');

function planImport(opts = {}) {
  const bridge = opts.bridge;
  const stageDir = opts.stageDir || path.join(process.cwd(), 'stage', 'data');
  const limit = opts.all ? Number.MAX_SAFE_INTEGER : Math.max(1, Number(opts.limit || 10));
  const dryRun = !!opts.dryRun;

  const stage = readStageBridge(stageDir);
  if (stage.errors.length && !stage.items.length) {
    throw new AppError(CODES.CONFIG_ERROR, stage.errors.join('; '), {
      hint: 'Pass --from-stage <dir containing bridge.db>',
    });
  }
  const existing = bridge.existingKeys();
  const inserts = [];
  const upgrades = [];
  const sample = [];
  let skippedExisting = 0;
  let skippedInvalid = 0;
  let skippedIdem = 0;
  let limitHit = false;

  for (const it of stage.items) {
    if (inserts.length + upgrades.length >= limit) { limitHit = true; break; }
    if (!it.account || !it.target) { skippedInvalid++; continue; }

    const payload = it.payload || {};
    const text = String(payload.text || (it.recon && it.recon.text) || '');
    const key = `${it.account}\u0000${it.target}`;
    const idem = idemOf(it.account, it.target, payload.biz, payload.queueId, text);
    const result = {
      ...(it.result || {}),
      verdict: (it.result && it.result.verdict) || 'created',
      importedFrom: path.basename(String(stageDir)),
    };
    const rowPayload = {
      alias: payload.alias || it.target,
      biz: payload.biz || (it.recon && it.recon.biz) || null,
      rating: payload.rating || (it.recon && it.recon.rating) || 5,
      text,
      queueId: payload.queueId || null,
    };

    const cur = bridge.byAccountTarget(it.account, it.target);
    if (cur) {
      if (cur.state === 'ACTION_DONE') { skippedExisting++; continue; }
      if (existing.idems.has(idem) && cur.idem_key !== idem) { skippedIdem++; continue; }
      // A NEW/RECON_PASSED/ACTION_RETRY row for a pair stage already finished
      // must become terminal, otherwise the next run would fire it again.
      upgrades.push({ id: cur.id, result, payload: rowPayload, idemKey: idem, from: cur.state });
      existing.pairs.add(key);
      existing.idems.add(idem);
      if (sample.length < 12) sample.push({ id: cur.id, account: it.account, target: it.target, action: 'upgrade', from: cur.state, encid: result.encid || null });
      continue;
    }

    if (existing.pairs.has(key) || existing.idems.has(idem)) {
      // Same content hash already belongs to another pair: never duplicate it.
      if (existing.idems.has(idem)) skippedIdem++;
      else skippedExisting++;
      continue;
    }
    existing.pairs.add(key);
    existing.idems.add(idem);

    const row = {
      id: it.id || idOf(it.account, it.target),
      account: it.account,
      target: it.target,
      payload: rowPayload,
      recon: it.recon ? { ...it.recon, session: null } : null,
      result,
      idemKey: idem,
      createdAt: it.createdAt || now(),
      updatedAt: it.updatedAt || now(),
    };
    inserts.push(row);
    if (sample.length < 12) sample.push({ id: row.id, account: row.account, target: row.target, action: 'insert', verdict: result.verdict, encid: result.encid || null });
  }

  let added = 0;
  let upgraded = 0;
  if (!dryRun) {
    const seeded = bridge.seedDone(inserts);
    added = seeded.added;
    for (const up of upgrades) {
      const r = bridge.upgradeToDone(up.id, { result: up.result, payload: up.payload, idemKey: up.idemKey });
      if (r.changed) upgraded++;
    }
    bridge.event(null, 'import', 'IMPORT_DONE', null, {
      scanned: stage.items.length, added, upgraded, skippedExisting, skippedIdem, skippedInvalid,
    });
  }

  return {
    dryRun,
    source: stage.source,
    stageDir,
    scanned: stage.items.length,
    wouldAdd: inserts.length,
    wouldUpgrade: upgrades.length,
    added,
    upgraded,
    skippedExisting,
    skippedIdem,
    skippedInvalid,
    limitHit,
    sample,
    errors: stage.errors,
  };
}

module.exports = { planImport };
