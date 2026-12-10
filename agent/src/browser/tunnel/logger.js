'use strict';
// Logger ghi ra file + console, có level và rotate theo ngày/kích thước.
const fs = require('fs');
const path = require('path');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };
let state = { level: 'info', dir: path.join(process.cwd(), 'logs'), file: '', stream: null, size: 0, maxBytes: 5 * 1024 * 1024, console: true };

function stamp() {
  const d = new Date(), p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}
function open() {
  if (state.stream) return;
  fs.mkdirSync(state.dir, { recursive: true });
  const day = new Date().toISOString().slice(0, 10);
  state.file = state.file || path.join(state.dir, `app-${day}.log`);
  state.stream = fs.createWriteStream(state.file, { flags: 'a' });
  try { state.size = fs.statSync(state.file).size; } catch (e) { state.size = 0; }
}
function rotate() {
  if (state.size < state.maxBytes) return;
  try { state.stream.end(); } catch (e) {}
  const base = state.file.replace(/\.log$/, '');
  const bak = `${base}-${Date.now()}.log`;
  try { fs.renameSync(state.file, bak); } catch (e) {}
  state.stream = null; state.size = 0; open();
}
function init(opts = {}) {
  state.level = String(opts.level || process.env.LOG_LEVEL || 'info').toLowerCase();
  state.dir = path.resolve(opts.dir || process.env.LOG_DIR || path.join(process.cwd(), 'logs'));
  state.file = opts.file ? path.resolve(opts.file) : '';
  state.console = opts.console !== false && process.env.LOG_CONSOLE !== '0';
  state.maxBytes = Number(opts.maxBytes || process.env.LOG_MAX_BYTES || 5 * 1024 * 1024);
  open();
  return api;
}
function fmt(meta) {
  if (meta == null) return '';
  if (typeof meta === 'string') return ' ' + meta;
  try { return ' ' + JSON.stringify(meta); } catch (e) { return ' ' + String(meta); }
}
function write(level, msg, meta) {
  if ((LEVELS[level] || 0) < (LEVELS[state.level] || 20)) return;
  const line = `${stamp()} ${level.toUpperCase().padEnd(5)} ${msg}${fmt(meta)}\n`;
  try { open(); state.stream.write(line); state.size += Buffer.byteLength(line); rotate(); } catch (e) {}
  if (state.console) {
    if (level === 'error') console.error(line.trimEnd());
    else if (level === 'warn') console.warn(line.trimEnd());
    else console.log(line.trimEnd());
  }
}
// Chỉ ghi file (không in console) — dùng cho event nội bộ để CLI gọn.
function fileLog(level, msg, meta) {
  const line = `${stamp()} ${String(level || 'info').toUpperCase().padEnd(5)} ${msg}${fmt(meta)}\n`;
  try { open(); state.stream.write(line); state.size += Buffer.byteLength(line); rotate(); } catch (e) {}
}
const api = {
  init,
  debug: (m, x) => write('debug', m, x),
  info: (m, x) => write('info', m, x),
  warn: (m, x) => write('warn', m, x),
  error: (m, x) => write('error', m, x),
  fileLog,
  file: () => state.file,
  close: () => { try { state.stream && state.stream.end(); } catch (e) {} state.stream = null; },
};
module.exports = api;
