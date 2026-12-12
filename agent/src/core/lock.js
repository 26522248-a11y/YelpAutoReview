'use strict';
// Single-writer lock with stale detection. A crashed agent must not leave a
// permanent lock; a live one must never be stolen silently.

const fs = require('fs');
const path = require('path');
const { atomicWrite, now, pidAlive, sleep } = require('./util');
const { AppError, CODES } = require('./errors');

function readLock(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    return raw;
  } catch (e) {
    return null;
  }
}

function isStale(lock) {
  if (!lock) return true;
  if (!Number(lock.expiresAt) || Number(lock.expiresAt) < now()) return true;
  if (lock.pid && !pidAlive(lock.pid)) return true;
  return false;
}

class WorkerLock {
  constructor(file, opts = {}) {
    this.file = file;
    this.owner = opts.owner || `pid:${process.pid}`;
    this.cmd = opts.cmd || 'unknown';
    // Heartbeat TTL: short enough that a recycled PID cannot keep a stale lock
    // alive for hours, long enough to survive a slow Chrome launch.
    this.ttlMs = Math.max(30000, Number(opts.ttlMs) || 5 * 60 * 1000);
    this.instanceToken = require('crypto').randomBytes(12).toString('hex');
    this.force = !!opts.force;
    this.allowConcurrent = !!opts.allowConcurrent;
    this.held = false;
    this._timer = null;
    this._acquiredAt = 0;
  }

  acquire() {
    if (this.allowConcurrent) return this;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const payload = {
      owner: this.owner,
      cmd: this.cmd,
      pid: process.pid,
      instanceToken: this.instanceToken,
      startedAt: now(),
      expiresAt: now() + this.ttlMs,
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const cur = readLock(this.file);
      if (cur && !isStale(cur) && !this.force) {
        throw new AppError(CODES.LOCKED, `another agent command holds the lock (${cur.cmd || '?'}, pid ${cur.pid}, expires in ${Math.max(0, Math.ceil((cur.expiresAt - now()) / 1000))}s)`, { lock: cur });
      }
      try {
        // 'wx' gives us atomic create; fall back to atomic rename when the file exists.
        const fd = fs.openSync(this.file, 'wx');
        try { fs.writeFileSync(fd, JSON.stringify(payload)); } finally { fs.closeSync(fd); }
        this.held = true;
      } catch (e) {
        if (e && e.code === 'EEXIST') {
          if (!isStale(readLock(this.file)) && !this.force) {
            throw new AppError(CODES.LOCKED, 'another agent command holds the lock', { lock: readLock(this.file) });
          }
          atomicWrite(this.file, JSON.stringify(payload));
          this.held = true;
        } else {
          throw new AppError(CODES.CONFIG_ERROR, `cannot create lock file: ${e.message}`, { file: this.file });
        }
      }
      if (this.held) break;
    }
    if (!this.held) throw new AppError(CODES.LOCKED, 'could not acquire agent lock', { file: this.file });
    this._acquiredAt = now();
    // Refresh every 60s (or TTL/5 for very short TTLs) while the worker lives.
    this._timer = setInterval(() => this.refresh(), Math.max(1000, Math.min(60000, Math.floor(this.ttlMs / 5))));
    if (this._timer.unref) this._timer.unref();
    return this;
  }

  refresh() {
    if (!this.held) return;
    try {
      atomicWrite(this.file, JSON.stringify({
        owner: this.owner,
        cmd: this.cmd,
        pid: process.pid,
        instanceToken: this.instanceToken,
        startedAt: this._acquiredAt,
        expiresAt: now() + this.ttlMs,
      }));
    } catch (e) { /* the next refresh retries */ }
  }

  release() {
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
    if (!this.held) return;
    this.held = false;
    if (this.allowConcurrent) return;
    const cur = readLock(this.file);
    if (cur && (cur.instanceToken ? cur.instanceToken === this.instanceToken : cur.owner === this.owner)) {
      try { fs.unlinkSync(this.file); } catch (e) { /* already gone */ }
    }
  }
}

async function waitForLock(file, timeoutMs = 5000) {
  const limit = now() + Math.max(0, Number(timeoutMs) || 0);
  while (now() < limit) {
    const cur = readLock(file);
    if (!cur || isStale(cur)) return true;
    await sleep(200);
  }
  return false;
}

// Backwards-compatible alias: older imports still say RunLock.
const RunLock = WorkerLock;

module.exports = { WorkerLock, RunLock, readLock, isStale, waitForLock };
