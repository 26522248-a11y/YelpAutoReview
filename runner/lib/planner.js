'use strict';
const { sha256 } = require('./fsx');

// Chunk boundaries are fixed by (source sha, start, count), never by "what is left".
// That is what makes a re-run append instead of silently shifting every row.
function chunkId(sourceSha, start, count, gen, tag) {
  return sha256(`chunk\u0000${sourceSha}\u0000${start}\u0000${count}\u0000${gen || 0}\u0000${tag || ''}`).slice(0, 12);
}

// A completed chunk is never replayed under the same id: that is what lets link/unable
// rows be retried without duplicating evidence for the rows that already got a verdict.
function generations(ledger, sourceSha) {
  const g = new Map();
  for (const c of ledger.chunks.values()) {
    if (c.sourceSha !== sourceSha) continue;
    if (c.status === 'ok' || c.status === 'session_bad') g.set(c.start, (g.get(c.start) || 0) + 1);
  }
  return g;
}

function plan(opts) {
  const { source, size } = opts;
  const ledger = opts.ledger;
  const skipTerminal = opts.skipTerminal !== false;
  const maxAttempts = opts.maxAttempts || 5;
  const fromIdx = opts.fromIdx || 0;
  const retryTainted = opts.retryTainted !== false;

  const skipped = { terminal: 0, exhausted: 0, before: 0 };
  const chunks = [];
  let eligible = 0;
  const gens = generations(ledger, source.sha);

  for (let start = 0; start < source.rows.length; start += size) {
    const boundary = Math.min(size, source.rows.length - start);
    const rows = [];
    for (let i = start; i < start + boundary; i++) {
      const row = source.rows[i];
      if (row.idx < fromIdx) { skipped.before++; continue; }
      const c = ledger.byCred.get(row.credId);
      if (skipTerminal && c && c.terminal) { skipped.terminal++; continue; }
      if (ledger.attemptCount(row.credId) >= maxAttempts) { skipped.exhausted++; continue; }
      // A tainted verdict carries no information about the credential: keep it eligible.
      if (!retryTainted && c && c.tainted) { skipped.terminal++; continue; }
      rows.push(row);
    }
    if (!rows.length) continue;
    eligible += rows.length;
    chunks.push({ chunkId: chunkId(source.sha, start, boundary, gens.get(start) || 0, opts.recheck ? 'recheck' : ''), sourceSha: source.sha, start, count: boundary, rows });
  }

  return { chunks, eligible, skipped, total: source.rows.length };
}

module.exports = { plan, chunkId };
