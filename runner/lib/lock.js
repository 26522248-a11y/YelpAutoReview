'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ensureDir, atomicWrite, isAlive } = require('./fsx');

function lockFile(dir) { return path.join(dir, 'lock.json'); }

function read(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
}

function status(dir, ttlMs) {
  const file = lockFile(dir);
  const cur = read(file);
  if (!cur) return { locked: false };
  const age = Date.now() - new Date(cur.heartbeat || cur.started || 0).getTime();
  const stale = age > ttlMs || !isAlive(cur.pid);
  return { locked: !stale, stale, holder: cur, ageMs: age };
}

function acquire(dir, opts) {
  opts = opts || {};
  const ttlMs = opts.ttlMs || 120000;
  const heartbeatMs = opts.heartbeatMs || 30000;
  ensureDir(dir);
  const file = lockFile(dir);
  const cur = read(file);
  if (cur) {
    const age = Date.now() - new Date(cur.heartbeat || cur.started || 0).getTime();
    const stale = age > ttlMs || !isAlive(cur.pid);
    if (!stale) {
      const err = new Error(`another run holds the lock (pid=${cur.pid} host=${cur.host} age=${Math.round(age / 1000)}s)`);
      err.code = 'ELOCK';
      err.holder = cur;
      throw err;
    }
  }
  const info = {
    pid: process.pid,
    host: os.hostname(),
    started: new Date().toISOString(),
    heartbeat: new Date().toISOString(),
    cmd: process.argv.slice(2).join(' ')
  };
  atomicWrite(file, JSON.stringify(info));
  const timer = setInterval(() => {
    try {
      const t = read(file);
      if (t && t.pid === process.pid) atomicWrite(file, JSON.stringify({ ...t, heartbeat: new Date().toISOString() }));
    } catch (e) { /* next beat retries */ }
  }, heartbeatMs);
  if (timer.unref) timer.unref();

  let released = false;
  return {
    info,
    release() {
      if (released) return;
      released = true;
      clearInterval(timer);
      try {
        const t = read(file);
        if (!t || t.pid === process.pid) fs.unlinkSync(file);
      } catch (e) { /* already gone */ }
    }
  };
}

function forceUnlock(dir) {
  try { fs.unlinkSync(lockFile(dir)); return true; } catch (e) { return false; }
}

module.exports = { acquire, status, forceUnlock, lockFile };
