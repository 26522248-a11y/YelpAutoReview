'use strict';
// Logger JSON có rotate + mask bí mật. Không log cookie/token/password dạng thô.
const fs = require('fs'), path = require('path');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };
const SECRET_KEY = /pass(word)?|cookie|token|authorization|secret|api[-_]?key|credential|private/i;
const state = { level: 20, dir: '', file: '', size: 0, max: 5 * 1024 * 1024, console: true };

function maskStr(s) {
  const t = String(s);
  if (t.length <= 16) return '***';
  return t.slice(0, 2) + '***' + t.slice(-2);
}

function maskValue(k, v, depth) {
  if (v == null) return v;
  if (SECRET_KEY.test(String(k))) return typeof v === 'string' ? maskStr(v) : '***';
  if (typeof v === 'string') {
    // Bearer / cookie header / email:pass
    if (/^Bearer\s+/i.test(v)) return 'Bearer ***';
    if (/^[^@\s]+@[^@\s]+:[^@\s]+$/.test(v)) return v.split(':')[0].replace(/^(.{2}).*(@.*)$/, '$1***$2') + ':***';
    return v;
  }
  if (Array.isArray(v)) return depth > 2 ? `[${v.length}]` : v.map(x => maskValue(k, x, depth + 1));
  if (typeof v === 'object') {
    if (depth > 3) return '{...}';
    const o = {};
    for (const [kk, vv] of Object.entries(v)) o[kk] = maskValue(kk, vv, depth + 1);
    return o;
  }
  return v;
}

function mask(obj) { return maskValue('', obj, 0); }

function stamp() {
  const d = new Date(), p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

function open() {
  if (state.stream) return;
  fs.mkdirSync(state.dir, { recursive: true });
  const day = new Date().toISOString().slice(0, 10);
  state.file = path.join(state.dir, `pipe-${day}.log`);
  state.stream = fs.createWriteStream(state.file, { flags: 'a' });
  try { state.size = fs.statSync(state.file).size; } catch (e) { state.size = 0; }
}

function rotate() {
  if (state.size <= state.max) return;
  try { state.stream.end(); } catch (e) {}
  try { fs.renameSync(state.file, state.file.replace(/\.log$/, `-${Date.now()}.log`)); } catch (e) {}
  state.stream = null; state.size = 0; open();
}

function init(o = {}) {
  state.level = LEVELS[String(o.level || process.env.LOG_LEVEL || 'info').toLowerCase()] || 20;
  state.dir = path.resolve(o.dir || process.env.LOG_DIR || path.join(process.cwd(), 'logs'));
  state.max = Number(o.maxBytes || process.env.LOG_MAX_BYTES || 5 * 1024 * 1024);
  state.console = o.console !== false && process.env.LOG_CONSOLE !== '0';
  open();
  return api;
}

function write(level, kind, data) {
  if ((LEVELS[level] || 20) < state.level) return;
  const rec = { ts: new Date().toISOString(), level, kind, ...(data === undefined ? {} : mask(data)) };
  const line = JSON.stringify(rec);
  try { open(); state.stream.write(line + '\n'); state.size += Buffer.byteLength(line) + 1; rotate(); } catch (e) {}
  if (state.console) {
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);
  }
}

function prune(days = 14) {
  try {
    const cut = Date.now() - days * 864e5;
    for (const f of fs.readdirSync(state.dir)) {
      if (!/^pipe-.*\.log$/.test(f)) continue;
      const p = path.join(state.dir, f);
      try { if (fs.statSync(p).mtimeMs < cut) fs.unlinkSync(p); } catch (e) {}
    }
  } catch (e) {}
}

const api = {
  init, prune, mask, file: () => state.file,
  debug: (k, d) => write('debug', k, d),
  info: (k, d) => write('info', k, d),
  warn: (k, d) => write('warn', k, d),
  error: (k, d) => write('error', k, d),
  close: () => { try { state.stream && state.stream.end(); } catch (e) {} state.stream = null; },
};
module.exports = api;
