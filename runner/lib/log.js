'use strict';
const fs = require('fs');
const path = require('path');
const { ensureDir } = require('./fsx');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const MAX_BYTES = 5 * 1024 * 1024;
const SECRET_KEYS = /^(pass|password|cookies|cookie|authorization|hcaptcha_response|zss)$/i;

function redact(value, seen) {
  if (value == null || typeof value !== 'object') return value;
  seen = seen || new WeakSet();
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map(v => redact(v, seen));
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEYS.test(k) ? '[redacted]' : redact(v, seen);
  return out;
}

function create(scope, opts) {
  opts = opts || {};
  const dir = opts.dir;
  const level = LEVELS[process.env.LOG_LEVEL] || LEVELS[opts.level] || LEVELS.info;
  let bytes = 0;
  let day = '';

  function fileFor(d) { return path.join(dir, `app-${d}.log`); }

  function write(levelName, msg, extra) {
    if (LEVELS[levelName] < level) return;
    const now = new Date();
    const d = now.toISOString().slice(0, 10);
    const rec = {
      t: now.toISOString(), level: levelName, scope,
      msg: typeof msg === 'string' ? msg : undefined,
      ...(typeof msg === 'object' && msg !== null ? (opts.redact === false ? msg : redact(msg)) : (extra ? (opts.redact === false ? extra : redact(extra)) : {}))
    };
    if (dir) {
      try {
        ensureDir(dir);
        if (d !== day) { day = d; bytes = fs.existsSync(fileFor(d)) ? fs.statSync(fileFor(d)).size : 0; }
        if (bytes > MAX_BYTES) {
          const f = fileFor(d);
          try { fs.renameSync(f, `${f}.1`); } catch (e) { /* keep appending */ }
          bytes = 0;
        }
        const line = `${JSON.stringify(rec)}\n`;
        fs.appendFileSync(fileFor(d), line);
        bytes += Buffer.byteLength(line);
      } catch (e) { /* logging must never kill a run */ }
    }
    if (opts.console !== false) {
      const tail = typeof msg === 'string' && extra ? ` ${JSON.stringify(opts.redact === false ? extra : redact(extra))}` : '';
      process.stderr.write(`[${now.toISOString().slice(11, 19)}] ${levelName.toUpperCase().padEnd(5)} ${scope} ${typeof msg === 'string' ? msg : JSON.stringify(opts.redact === false ? msg : redact(msg))}${tail}\n`);
    }
  }

  return {
    debug: (m, e) => write('debug', m, e),
    info: (m, e) => write('info', m, e),
    warn: (m, e) => write('warn', m, e),
    error: (m, e) => write('error', m, e),
    child: (s) => create(`${scope}:${s}`, opts)
  };
}

module.exports = { create, redact };
