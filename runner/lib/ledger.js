'use strict';
const fs = require('fs');
const path = require('path');
const { appendJsonl, readJsonlEx, atomicWrite, ensureDir, ensureTrailingNewline } = require('./fsx');
const { isTerminal, isTainted, priority } = require('./verdict');

// Append-only event log + rebuildable in-memory index.
// JSONL is the source of truth; the snapshot is derived and can be deleted at any time.
class Ledger {
  constructor(opts) {
    this.dir = opts.dir;
    this.log = opts.log;
    this.file = path.join(this.dir, 'ledger.jsonl');
    this.badFile = path.join(this.dir, 'ledger.bad.jsonl');
    this.snapFile = path.join(this.dir, 'ledger.snapshot.json');
    ensureDir(this.dir);
    this.events = 0;
    this.seq = 0;
    this.repairInfo = this.repair();
    this.rebuild();
  }

  // A kill mid-write leaves a torn tail. Append after it used to merge two events into
  // one unparseable line; repair trims to the last newline and quarantines bad lines.
  repair() {
    if (!fs.existsSync(this.file)) return { repaired: false };
    ensureTrailingNewline(this.file);
    const { records, bad, torn } = readJsonlEx(this.file);
    if (!torn && !bad.length) return { repaired: false };
    for (const line of bad) {
      try { appendJsonl(this.badFile, { ts: new Date().toISOString(), line }); } catch (e) {}
    }
    atomicWrite(this.file, records.map(r => JSON.stringify(r)).join('\n') + (records.length ? '\n' : ''));
    return { repaired: true, torn, kept: records.length, quarantined: bad.length };
  }

  rebuild() {
    this.attempts = new Map();
    this.chunkCred = new Map();
    this.byCred = new Map();
    this.byCredKeys = new Map();
    this.byChunk = new Map();
    this.chunks = new Map();
    this.runs = new Map();
    this.sources = new Map();
    const { records } = readJsonlEx(this.file);
    for (const ev of records) this.apply(ev);
    this.events = records.length;
    this.seq = records.reduce((m, r) => Math.max(m, Number(r.seq) || 0), 0);
    return records.length;
  }

  append(ev) {
    const rec = { v: 1, seq: ++this.seq, ts: new Date().toISOString(), ...ev };
    appendJsonl(this.file, rec);
    this.events++;
    const applied = this.apply(rec);
    if (this.events % 250 === 0) this.snapshot();
    return applied;
  }

  apply(ev) {
    switch (ev.type) {
      case 'source.ingest':
        this.sources.set(ev.sha, { sha: ev.sha, path: ev.path, rows: ev.rows, stats: ev.stats, at: ev.ts });
        return true;
      case 'run.start':
        this.runs.set(ev.runId, { runId: ev.runId, started: ev.ts, configHash: ev.configHash, seed: ev.seed, status: 'running' });
        return true;
      case 'run.end': {
        const r = this.runs.get(ev.runId) || { runId: ev.runId };
        Object.assign(r, { ended: ev.ts, status: ev.status, exit: ev.exit, counts: ev.counts });
        this.runs.set(ev.runId, r);
        return true;
      }
      case 'run.reap': {
        for (const r of this.runs.values()) {
          if (r.status === 'running' && ev.runIds.includes(r.runId)) Object.assign(r, { status: 'interrupted', ended: ev.ts });
        }
        return true;
      }
      case 'chunk.start':
        this.chunks.set(ev.chunkId, { chunkId: ev.chunkId, runId: ev.runId, sourceSha: ev.sourceSha, start: ev.start, count: ev.count, session: ev.session, started: ev.ts, status: 'running' });
        return true;
      case 'chunk.end': {
        const c = this.chunks.get(ev.chunkId) || { chunkId: ev.chunkId };
        Object.assign(c, { ended: ev.ts, status: ev.status, rows: ev.rows, bytes: ev.bytes, sessionBad: !!ev.sessionBad });
        this.chunks.set(ev.chunkId, c);
        return true;
      }
      case 'attempt': {
        const key = `${ev.chunkId}|${ev.credId}|${ev.attemptNo}`;
        if (this.attempts.has(key)) return false;
        if (this.chunkCred.has(`${ev.chunkId}|${ev.credId}`)) return false;
        this.attempts.set(key, ev);
        this.chunkCred.set(`${ev.chunkId}|${ev.credId}`, key);
        if (!this.byChunk.has(ev.chunkId)) this.byChunk.set(ev.chunkId, new Set());
        this.byChunk.get(ev.chunkId).add(key);
        if (!this.byCredKeys.has(ev.credId)) this.byCredKeys.set(ev.credId, new Set());
        this.byCredKeys.get(ev.credId).add(key);
        const c = this.byCred.get(ev.credId) || { attempts: 0, realAttempts: 0, taintedAttempts: 0, best: null, bestPriority: -1, terminal: false, tainted: false };
        c.attempts++;
        if (ev.tainted) { c.taintedAttempts++; c.tainted = true; } else c.realAttempts++;
        if (!ev.tainted) {
          const p = priority(ev.verdict);
          if (p > c.bestPriority) { c.best = ev.verdict; c.bestPriority = p; }
          if (isTerminal(ev.verdict)) c.terminal = true;
        }
        this.byCred.set(ev.credId, c);
        return true;
      }
      case 'chunk.taint': {
        const keys = this.byChunk.get(ev.chunkId) || new Set();
        for (const key of keys) {
          const a = this.attempts.get(key);
          if (!a || a.tainted || !isTainted(a.verdict)) continue;
          a.tainted = true;
          this.recompute(a.credId);
        }
        return true;
      }
      default:
        return true;
    }
  }

  recompute(credId) {
    const c = { attempts: 0, realAttempts: 0, taintedAttempts: 0, best: null, bestPriority: -1, terminal: false, tainted: false };
    for (const key of this.byCredKeys.get(credId) || []) {
      const a = this.attempts.get(key);
      if (!a) continue;
      c.attempts++;
      if (a.tainted) { c.taintedAttempts++; c.tainted = true; continue; }
      c.realAttempts++;
      const p = priority(a.verdict);
      if (p > c.bestPriority) { c.best = a.verdict; c.bestPriority = p; }
      if (isTerminal(a.verdict)) c.terminal = true;
    }
    this.byCred.set(credId, c);
  }

  snapshot() {
    const counts = this.counts();
    atomicWrite(this.snapFile, JSON.stringify({ v: 1, at: new Date().toISOString(), events: this.events, seq: this.seq, counts }, null, 2));
    return counts;
  }

  counts() {
    let terminal = 0, tainted = 0, best = {};
    for (const c of this.byCred.values()) {
      if (c.terminal) terminal++;
      if (c.tainted) tainted++;
      if (c.best) best[c.best] = (best[c.best] || 0) + 1;
    }
    return { creds: this.byCred.size, terminal, tainted, attempts: this.attempts.size, chunks: this.chunks.size, runs: this.runs.size, best };
  }

  hasTerminal(credId) { const c = this.byCred.get(credId); return !!(c && c.terminal); }
  best(credId) { const c = this.byCred.get(credId); return c ? c.best : null; }
  // Only real (non-tainted) attempts burn the retry budget: a burned exit must not
  // mark a credential as exhausted without ever comparing it.
  attemptCount(credId) { const c = this.byCred.get(credId); return c ? c.realAttempts : 0; }
  attemptTotal(credId) { const c = this.byCred.get(credId); return c ? c.attempts : 0; }

  recordAttempt(ev) {
    const attemptNo = this.attemptTotal(ev.credId) + 1;
    return this.append({ type: 'attempt', attemptNo, ...ev });
  }

  chunkAttempts(chunkId) {
    const keys = this.byChunk.get(chunkId) || new Set();
    return Array.from(keys).map(k => this.attempts.get(k)).filter(Boolean);
  }

  lastRun() {
    let out = null;
    for (const r of this.runs.values()) if (!out || String(r.started) > String(out.started)) out = r;
    return out;
  }

  // Integrity check used by `db --verify`: monotonic seq, unique attempt keys, no torn line.
  verify() {
    const { records, torn } = readJsonlEx(this.file);
    let lastSeq = 0, seqGaps = 0, seqBack = 0;
    const keys = new Set();
    let dupKeys = 0;
    for (const r of records) {
      const s = Number(r.seq) || 0;
      if (s && s < lastSeq) seqBack++;
      else if (s && lastSeq && s !== lastSeq + 1) seqGaps++;
      if (s) lastSeq = s;
      if (r.type === 'attempt') {
        const k = `${r.chunkId}|${r.credId}|${r.attemptNo}`;
        if (keys.has(k)) dupKeys++; else keys.add(k);
      }
    }
    return { records: records.length, torn, seqGaps, seqBack, dupKeys, ok: !torn && !seqBack && !dupKeys };
  }

  sizeBytes() {
    try { return fs.statSync(this.file).size; } catch (e) { return 0; }
  }
}

module.exports = { Ledger };
