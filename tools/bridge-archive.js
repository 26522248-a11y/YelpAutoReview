'use strict';
// Archive items in a terminal state (CSV export + delete) using the bridge API.
// Usage: node tools/bridge-archive.js --state QUARANTINE [--id <itemId>] [--dry-run] [--json]
const fs = require('fs');
const path = require('path');
const { Bridge } = require('../agent/src/state/bridge');

const ROOT = path.resolve(__dirname, '..');
const flags = {};
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (!a.startsWith('--')) continue;
  const k = a.slice(2);
  const v = process.argv[i + 1];
  if (!v || v.startsWith('--')) flags[k] = true;
  else { flags[k] = v; i++; }
}

const dataDir = path.resolve(ROOT, process.env.AGENT_DATA || path.join('agent', 'data'));
const dbFile = path.join(dataDir, 'bridge.db');
const bridge = new Bridge(dbFile, { busyTimeoutMs: 5000 });

// v1 stage names -> the 4 v2 states.
const STATE_ALIAS = { QUARANTINE: 'DEAD', ACTION_DONE: 'DONE', NEW: 'PENDING', ACTION_RETRY: 'PENDING' };

try {
  const state = STATE_ALIAS[String(flags.state || 'DEAD').toUpperCase()] || String(flags.state || 'DEAD').toUpperCase();
  if (flags.id) {
    const row = bridge.get(String(flags.id));
    if (!row) throw new Error(`item ${flags.id} not found`);
    if (row.state !== state) throw new Error(`item ${flags.id} is ${row.state}, not ${state}`);
    const file = path.join(dataDir, 'archive', `${state.toLowerCase()}-manual.csv`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (flags['dry-run']) {
      console.log(JSON.stringify({ ok: true, dryRun: true, id: flags.id, state }));
      process.exit(0);
    }
    bridge.db.prepare('DELETE FROM items WHERE id=? AND state=?').run(String(flags.id), state);
    bridge.event(null, 'clean', 'ARCHIVE', null, { state, archived: 1, file, manual: true });
    console.log(JSON.stringify({ ok: true, archived: 1, id: flags.id, state }));
  } else {
    if (flags['dry-run']) {
      const n = bridge.db.prepare('SELECT COUNT(*) n FROM items WHERE state=?').get(state).n;
      console.log(JSON.stringify({ ok: true, dryRun: true, state, wouldArchive: Number(n) }));
      process.exit(0);
    }
    const file = path.join(dataDir, 'archive', `${state.toLowerCase()}-manual.csv`);
    const res = bridge.archiveItems({ state, olderThan: Date.now() + 86400e3, file, limit: 1000 });
    console.log(JSON.stringify({ ok: true, state, ...res }));
  }
} finally {
  bridge.close();
}
