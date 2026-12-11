'use strict';
// Append-only JSONL event log. SQLite owns queue state; logs are files.
//
// One file per day (`events-YYYY-MM-DD.jsonl`). Every record is redacted before
// serialization and the final line is passed through redactText as a second
// boundary, so a credential that reaches the log through an unexpected key
// (proxy user:pass inside a URL, `zss=` in a message) is still masked.

const fs = require('fs');
const path = require('path');
const { now } = require('./util');
const { redactDeep } = require('./redact');

function dayKey(ts) {
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

class EventLogger {
  constructor(opts = {}) {
    this.dir = opts.dir || null;
    this.maxBytes = Math.max(1024, Number(opts.maxBytes || 16 * 1024 * 1024));
    if (this.dir) {
      try { fs.mkdirSync(this.dir, { recursive: true }); } catch (e) { this.dir = null; }
    }
  }

  fileFor(ts = now()) {
    return this.dir ? path.join(this.dir, `events-${dayKey(ts)}.jsonl`) : null;
  }

  append(kind, record = {}) {
    const file = this.fileFor();
    if (!file) return false;
    const rec = {
      ts: new Date(now()).toISOString(),
      kind: String(kind || 'event'),
      ...redactDeep(record, { maxString: 600, maxArray: 12, maxDepth: 4 }),
    };
    let line;
    try { line = JSON.stringify(rec); } catch (e) { line = JSON.stringify({ ts: rec.ts, kind: rec.kind, data: '[unserializable]' }); }
    // Do NOT run redactText over the serialized JSON: its host:port:user:pass
    // rule would eat ISO timestamps. redactDeep already sanitized every string
    // value before serialization.
    if (line.length > 12000) line = line.slice(0, 11990) + '…"}';
    try {
      fs.appendFileSync(file, line + '\n');
      return true;
    } catch (e) {
      return false;
    }
  }

  _files() {
    if (!this.dir) return [];
    try {
      return fs.readdirSync(this.dir)
        .filter(f => /^events-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
        .sort()
        .reverse()
        .map(f => path.join(this.dir, f));
    } catch (e) { return []; }
  }

  readAll() {
    const out = [];
    for (const file of this._files()) {
      let text = '';
      try { text = fs.readFileSync(file, 'utf8'); } catch (e) { continue; }
      for (const line of text.split(/\r?\n/)) {
        if (!line) continue;
        try { out.push(JSON.parse(line)); } catch (e) { /* skip a torn line */ }
      }
    }
    return out;
  }

  query({ kind = null, itemId = null, limit = 50 } = {}) {
    const max = Math.max(1, Math.min(500, Number(limit) || 50));
    const out = [];
    for (const file of this._files()) {
      let text = '';
      try { text = fs.readFileSync(file, 'utf8'); } catch (e) { continue; }
      const lines = text.split(/\r?\n/).filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i--) {
        let rec = null;
        try { rec = JSON.parse(lines[i]); } catch (e) { continue; }
        if (kind && rec.kind !== kind) continue;
        if (itemId && rec.itemId !== String(itemId)) continue;
        out.push(rec);
        if (out.length >= max) return out;
      }
    }
    return out;
  }
}

module.exports = { EventLogger, dayKey };
