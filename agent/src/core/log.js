'use strict';
// Rotating JSONL logger. Writes to disk and optionally stderr. NEVER stdout:
// stdout belongs to the single JSON envelope (--json) or the compact human view.
// Every record is redacted and size-capped before it is serialized.

const fs = require('fs');
const path = require('path');
const util = require('./util');
const { redactDeep, redactText } = require('./redact');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };

function dayKey(ts) {
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

class Logger {
  constructor(opts = {}) {
    this.dir = opts.dir || null;
    this.level = LEVELS[String(opts.level || 'info').toLowerCase()] || LEVELS.info;
    this.maxBytes = Number(opts.maxBytes || 5 * 1024 * 1024);
    this.keep = Number(opts.keep || 4);
    this.errorSink = opts.errorSink || null;
    this.bindings = opts.bindings || {};
    this.file = null;
    this._size = 0;
    this._day = '';
    if (this.dir) {
      try { fs.mkdirSync(this.dir, { recursive: true }); } catch (e) { this.dir = null; }
    }
    this._open();
  }

  _open() {
    if (!this.dir) return;
    const day = dayKey(util.now());
    this.file = path.join(this.dir, `agent-${day}.log`);
    this._day = day;
    try { this._size = fs.statSync(this.file).size; } catch (e) { this._size = 0; }
  }

  _rotateIfNeeded(nextLen) {
    if (!this.dir || !this.file) return;
    const day = dayKey(util.now());
    if (day !== this._day) { this._open(); return; }
    if (this._size + nextLen <= this.maxBytes) return;
    // Cross-process rotation lock: supervisor/CLI/status may write the same
    // daily file. If another process is rotating, append to the current file
    // instead of racing renames.
    const lock = `${this.file}.rotate.lock`;
    let locked = false;
    try {
      fs.closeSync(fs.openSync(lock, 'wx'));
      locked = true;
    } catch (e) {
      try {
        const st = fs.statSync(lock);
        if (util.now() - st.mtimeMs > 15000) { fs.unlinkSync(lock); fs.closeSync(fs.openSync(lock, 'wx')); locked = true; }
      } catch (x) { /* lock vanished or still active */ }
    }
    if (!locked) return;
    try {
      for (let i = this.keep - 1; i >= 1; i--) {
        const from = `${this.file}.${i}`;
        const to = `${this.file}.${i + 1}`;
        if (fs.existsSync(from)) {
          if (i + 1 > this.keep) { try { fs.unlinkSync(from); } catch (e) {} }
          else { try { fs.renameSync(from, to); } catch (e) {} }
        }
      }
      try { fs.renameSync(this.file, `${this.file}.1`); } catch (e) {}
    } catch (e) { /* never fail a command because rotation failed */ }
    finally { try { fs.unlinkSync(lock); } catch (e) {} }
    this._size = 0;
  }

  child(bindings) {
    return new Logger({
      dir: this.dir, level: Object.keys(LEVELS).find(k => LEVELS[k] === this.level) || 'info',
      maxBytes: this.maxBytes, keep: this.keep, errorSink: this.errorSink,
      bindings: { ...this.bindings, ...(bindings || {}) },
    });
  }

  _write(level, event, data) {
    if (LEVELS[level] < this.level) return;
    const rec = {
      ts: new Date().toISOString(),
      level,
      pid: process.pid,
      ...this.bindings,
      event: String(event || 'event').slice(0, 80),
      data: redactDeep(data === undefined ? {} : data, { maxString: 500, maxArray: 10, maxDepth: 4 }),
    };
    let line;
    try { line = JSON.stringify(rec); } catch (e) { line = JSON.stringify({ ts: rec.ts, level, event, data: '[unserializable]' }); }
    if (line.length > 8000) line = line.slice(0, 7990) + '…"}';
    if (this.errorSink && (level === 'warn' || level === 'error')) {
      try { this.errorSink(`[${level}] ${rec.event} ${redactText(JSON.stringify(rec.data), 500)}`); } catch (e) {}
    }
    if (!this.file) return;
    try {
      this._rotateIfNeeded(Buffer.byteLength(line) + 1);
      fs.appendFileSync(this.file, line + '\n');
      this._size += Buffer.byteLength(line) + 1;
    } catch (e) { /* disk full must not crash the pipeline */ }
  }

  debug(event, data) { this._write('debug', event, data); }
  info(event, data) { this._write('info', event, data); }
  warn(event, data) { this._write('warn', event, data); }
  error(event, data) { this._write('error', event, data); }

  progress(event, data) {
    if (this.level <= LEVELS.debug) this._write('debug', event, data);
  }
}

function createLogger(cfg, opts = {}) {
  return new Logger({
    dir: cfg.log.dir,
    level: opts.level || cfg.log.level,
    maxBytes: cfg.log.maxBytes,
    keep: cfg.log.keepFiles,
    errorSink: opts.verbose ? (s => { try { process.stderr.write(s + '\n'); } catch (e) {} }) : null,
    bindings: { cmd: opts.cmd || null },
  });
}

module.exports = { Logger, createLogger, LEVELS };
