'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); }

// Atomic write: temp file + fsync + backup of the previous version + rename.
// A power cut must never leave a half-written state file or an empty report.
function atomicWrite(file, data) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmp, 'w');
    fs.writeFileSync(fd, data);
    try { fs.fsyncSync(fd); } catch (e) { /* fs may not support fsync on all volumes */ }
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch (e) {}
  }
  if (fs.existsSync(file)) { try { fs.copyFileSync(file, `${file}.bak`); } catch (e) {} }
  fs.renameSync(tmp, file);
}

function sha256(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input));
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// Stable stringify so hashes do not depend on key insertion order.
function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}

// Retry only on transient Windows lock/AV errors.
function withRetry(fn, attempts) {
  const n = attempts || 3;
  let last;
  for (let i = 0; i < n; i++) {
    try { return fn(); } catch (e) {
      last = e;
      if (!['EACCES', 'EPERM', 'EBUSY', 'EMFILE'].includes(e.code) || i === n - 1) throw e;
      const until = Date.now() + 10 * (i + 1);
      while (Date.now() < until) { /* short spin: no async here by design */ }
    }
  }
  throw last;
}

// Guarantee a newline boundary before appending, so a torn tail cannot swallow
// the next record (a kill mid-write used to corrupt two events at once).
function ensureTrailingNewline(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r+');
    const size = fs.fstatSync(fd).size;
    if (!size) return;
    const buf = Buffer.alloc(1);
    fs.readSync(fd, buf, 0, 1, size - 1);
    if (buf[0] !== 0x0a) withRetry(() => fs.appendFileSync(file, '\n'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch (e) {}
  }
}

function readJsonlEx(file) {
  const out = { records: [], torn: 0, bad: [] };
  if (!fs.existsSync(file)) return out;
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim()) continue;
    try { out.records.push(JSON.parse(line)); } catch (e) {
      out.torn++;
      if (out.bad.length < 100) out.bad.push(line.slice(0, 300));
    }
  }
  return out;
}

function readJsonl(file) {
  return readJsonlEx(file).records;
}

function appendJsonl(file, obj) {
  ensureDir(path.dirname(file));
  const line = `${JSON.stringify(obj)}\n`;
  withRetry(() => {
    ensureTrailingNewline(file);
    fs.appendFileSync(file, line);
  });
}

function freeGB(p) {
  try { const s = fs.statfsSync(p); return (s.bavail * s.bsize) / 1e9; } catch (e) { return NaN; }
}

function isAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// PID reuse guard: a live pid with a different start time is not our process.
function pidAlive(pid, startedAt) {
  if (!pid || !isAlive(pid)) return false;
  if (!startedAt) return true;
  try {
    const s = fs.statSync(`/proc/${pid}`).birthtimeMs; // linux only
    if (s) return Math.abs(s - new Date(startedAt).getTime()) < 120000;
  } catch (e) { /* windows: no cheap start time */ }
  return true;
}

function dirSize(dir) {
  let total = 0;
  if (!fs.existsSync(dir)) return 0;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    try {
      if (ent.isDirectory()) total += dirSize(p);
      else total += fs.statSync(p).size;
    } catch (e) { /* raced with cleanup */ }
  }
  return total;
}

module.exports = { ensureDir, atomicWrite, sha256, canonical, readJsonl, readJsonlEx, appendJsonl, ensureTrailingNewline, freeGB, isAlive, pidAlive, dirSize, withRetry };
