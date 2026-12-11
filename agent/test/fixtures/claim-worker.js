'use strict';
// Test fixture: claim items from a shared SQLite WAL bridge as fast as possible.
// Usage: node claim-worker.js <bridge.db> <maxItems>
const { Bridge } = require('../../src/state/bridge');

async function main() {
  const file = process.argv[2];
  const max = Math.max(1, Number(process.argv[3] || 10));
  const bridge = new Bridge(file, { busyTimeoutMs: 15000 });
  const ids = [];
  const deadline = Date.now() + 30000;
  let idleSince = Date.now();
  try {
    while (ids.length < max && Date.now() < deadline) {
      let item = null;
      try { item = bridge.claim(); } catch (e) {
        process.stderr.write(`${e && e.message ? e.message : e}\n`);
        break;
      }
      if (!item) {
        if (Date.now() - idleSince > 1000) break; // queue exhausted
        await new Promise(r => setTimeout(r, 25));
        continue;
      }
      idleSince = Date.now();
      ids.push(item.id);
    }
  } finally {
    bridge.close();
  }
  process.stdout.write(JSON.stringify(ids));
}

main().catch(e => { process.stderr.write(String(e && e.stack || e)); process.exit(1); });
