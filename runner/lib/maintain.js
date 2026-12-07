'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

function ageDays(p) {
  try { return (Date.now() - fs.statSync(p).mtimeMs) / 86400000; } catch (e) { return 0; }
}

function purge(dir, days, log, actions, label) {
  if (!fs.existsSync(dir) || days <= 0) return;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ageDays(p) <= days) continue;
    try {
      fs.rmSync(p, { recursive: true, force: true });
      actions.push({ action: 'purge', label, path: p });
      if (log) log.info('purge', { label, path: p });
    } catch (e) {
      if (log) log.warn('purge-failed', { path: p, err: e.message });
    }
  }
}

function maintain(opts) {
  const cfg = opts.cfg;
  const log = opts.log;
  const actions = [];
  purge(cfg.paths.runs, cfg.retention.runsDays, log, actions, 'runs');
  purge(cfg.paths.logs, cfg.retention.logsDays, log, actions, 'logs');

  // Never purge cache while a worker is alive: it is actively writing there.
  let liveWorkers = false;
  try {
    const ports = JSON.parse(fs.readFileSync(path.join(cfg.paths.data, 'ports.json'), 'utf8'));
    liveWorkers = Object.values(ports.used || {}).some(v => v && v.pid && require('./fsx').isAlive(v.pid));
  } catch (e) { /* no registry */ }

  // Orphaned Chrome profiles: the failure mode that looked like DataDome for hours.
  const tmp = os.tmpdir();
  for (const ent of fs.existsSync(tmp) ? fs.readdirSync(tmp, { withFileTypes: true }) : []) {
    if (!ent.isDirectory() || !/^cdp-/.test(ent.name)) continue;
    const p = path.join(tmp, ent.name);
    if (ageDays(p) < 1) continue;
    try { fs.rmSync(p, { recursive: true, force: true }); actions.push({ action: 'rmdir', label: 'profile', path: p }); } catch (e) { /* in use */ }
  }

  // Cap the persistent cache instead of letting chunks grow it without bound.
  const cache = cfg.paths.cache;
  if (!liveWorkers && fs.existsSync(cache)) {
    const limit = cfg.retention.cacheMB * 1024 * 1024;
    const dirs = fs.readdirSync(cache, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => ({ p: path.join(cache, e.name), t: fs.statSync(path.join(cache, e.name)).mtimeMs }));
    dirs.sort((a, b) => a.t - b.t);
    let total = 0;
    const { dirSize } = require('./fsx');
    total = dirs.reduce((s, d) => s + dirSize(d.p), 0);
    for (const d of dirs) {
      if (total <= limit) break;
      const sz = dirSize(d.p);
      try { fs.rmSync(d.p, { recursive: true, force: true }); total -= sz; actions.push({ action: 'rmdir', label: 'cache', path: d.p }); } catch (e) { /* in use */ }
    }
  }

  if (opts.ledger) opts.ledger.snapshot();
  return { actions, ranAt: new Date().toISOString() };
}

module.exports = { maintain };
