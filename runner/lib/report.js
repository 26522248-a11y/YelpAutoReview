'use strict';
const fs = require('fs');
const path = require('path');
const { atomicWrite, sha256, canonical, ensureDir } = require('./fsx');
const { CODE, isTerminal, priority } = require('./verdict');

// Deterministic materialised view. Same ledger in -> byte-identical view out.
function build(opts) {
  const ledger = opts.ledger;
  const source = opts.source;
  const creds = new Map(); // credId -> {email, pass, emailNorm}

  if (source) {
    for (const r of source.rows) creds.set(r.credId, { email: r.email, emailNorm: r.emailNorm, pass: r.pass });
  }
  for (const a of ledger.attempts.values()) {
    if (!creds.has(a.credId)) creds.set(a.credId, { email: a.email, emailNorm: String(a.email || '').trim().toLowerCase(), pass: a.pass });
  }

  const rows = [];
  const counts = {};
  let unresolved = 0;
  let verdicts = 0;

  for (const [credId, meta] of creds) {
    const c = ledger.byCred.get(credId);
    const verdict = c && c.best ? c.best : 'pending';
    counts[verdict] = (counts[verdict] || 0) + 1;
    const terminal = isTerminal(verdict);
    if (terminal) verdicts++; else unresolved++;
    rows.push({
      credId,
      email: meta.email,
      emailNorm: meta.emailNorm,
      pass: meta.pass,
      verdict,
      terminal,
      attempts: c ? c.attempts : 0,
      tainted: c ? !!c.tainted : false
    });
  }

  rows.sort((a, b) => (a.emailNorm < b.emailNorm ? -1 : a.emailNorm > b.emailNorm ? 1 : a.pass < b.pass ? -1 : a.pass > b.pass ? 1 : a.credId < b.credId ? -1 : 1));

  const hitsMap = new Map();
  const evidence = new Map();
  for (const a of ledger.attempts.values()) if (a.verdict === CODE.SUCCESS && !a.tainted) evidence.set(a.credId, a);
  for (const r of rows) {
    if (r.verdict !== CODE.SUCCESS) continue;
    const key = `${r.emailNorm}\u0000${r.pass}`;
    const ev = evidence.get(r.credId);
    if (!hitsMap.has(key)) hitsMap.set(key, { email: r.email, pass: r.pass, credId: r.credId, emailNorm: r.emailNorm, evidence: ev ? { runId: ev.runId, chunkId: ev.chunkId, attemptNo: ev.attemptNo, status: ev.status, tokLen: ev.tokLen } : null });
  }
  const hits = Array.from(hitsMap.values()).sort((a, b) => (a.emailNorm + a.pass < b.emailNorm + b.pass ? -1 : 1));

  // Account-level view: one row per email, best evidence first.
  const accounts = new Map();
  const rank = { success: 4, nosession: 3, closed: 3, invalid: 2, link: 1, unable: 1 };
  for (const r of rows) {
    if (r.verdict === 'pending') continue;
    const cur = accounts.get(r.emailNorm);
    if (!cur || (rank[r.verdict] || 0) > (rank[cur.verdict] || 0)) accounts.set(r.emailNorm, { emailNorm: r.emailNorm, email: r.email, verdict: r.verdict, passes: (cur ? cur.passes : 0) + 1 });
  }

  const out = {
    v: 1,
    counts,
    total: rows.length,
    verdicts,
    unresolved,
    unresolvedRate: rows.length ? Number((unresolved / rows.length).toFixed(4)) : 0,
    tainted: rows.filter(r => r.tainted).length,
    hits,
    accounts: Array.from(accounts.values()).sort((a, b) => (a.emailNorm < b.emailNorm ? -1 : 1)),
    creds: rows
  };
  out.hash = sha256(canonical({ counts: out.counts, hits: out.hits, creds: out.creds.map(r => [r.credId, r.verdict, r.attempts, r.tainted]) }));
  return out;
}

function write(dir, view) {
  ensureDir(dir);
  atomicWrite(path.join(dir, 'report.json'), JSON.stringify(view, null, 2));
  atomicWrite(path.join(dir, 'classified.csv'), 'email,password,verdict,attempts\n' + view.creds.map(r => `${csv(r.email)},${csv(r.pass)},${r.verdict},${r.attempts}`).join('\n') + '\n');
  atomicWrite(path.join(dir, 'hits.txt'), view.hits.map(h => `${h.email}:${h.pass}`).join('\n') + (view.hits.length ? '\n' : ''));
  return { report: path.join(dir, 'report.json'), csv: path.join(dir, 'classified.csv'), hits: path.join(dir, 'hits.txt') };
}

function csv(v) {
  const s = String(v == null ? '' : v);
  // Excel executes cells that start with = + - @; prefix a quote so a password is never
  // interpreted as a formula when an operator opens classified.csv.
  const escaped = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\r\n]/.test(escaped) ? `"${escaped.replace(/"/g, '""')}"` : escaped;
}

function diff(prev, next) {
  const p = new Map((prev && prev.creds ? prev.creds : []).map(c => [c.credId, c.verdict]));
  const added = [], changed = [], removed = [];
  for (const c of next.creds) {
    if (!p.has(c.credId)) added.push(c.credId);
    else if (p.get(c.credId) !== c.verdict) changed.push({ credId: c.credId, from: p.get(c.credId), to: c.verdict });
  }
  const n = new Set(next.creds.map(c => c.credId));
  for (const id of p.keys()) if (!n.has(id)) removed.push(id);
  return { added: added.length, changed, removed: removed.length, hits: next.hits.length, hash: next.hash };
}

module.exports = { build, write, diff, priority, csv };
