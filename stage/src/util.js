'use strict';
// Tiện ích nền: timeout cứng, polling theo điều kiện, jitter, semaphore, rate limiter,
// atomic write, mask secret. Không dùng sleep cố định để CHỜ dữ liệu — chỉ backoff.
const fs = require('fs'), path = require('path'), crypto = require('crypto'), os = require('os');

const now = () => Date.now();
const sleep = ms => new Promise(r => setTimeout(r, Math.max(0, ms)));
const jitter = (ms, pct = 0.25) => Math.round(ms * (1 - pct + Math.random() * pct * 2));

function withTimeout(promise, ms, code = 'NETWORK_TIMEOUT') {
  let timer;
  const t = new Promise((_, rej) => {
    timer = setTimeout(() => {
      const e = new Error(`timeout after ${ms}ms`);
      e.code = code; e.status = null;
      rej(e);
    }, ms);
    if (timer.unref) timer.unref();
  });
  return Promise.race([promise, t]).finally(() => clearTimeout(timer));
}

// Poll theo điều kiện thật. fn trả truthy/false hoặc throw.
async function waitFor(fn, o = {}) {
  const timeout = Number(o.timeout ?? 10000);
  const min = Number(o.minMs ?? 80);
  const max = Number(o.maxMs ?? 600);
  const start = now();
  let lastErr = null;
  while (now() - start < timeout) {
    try {
      const v = await fn();
      if (v) return v;
      lastErr = null;
    } catch (e) { lastErr = e; }
    const delay = Math.min(max, min * (1 + (now() - start) / Math.max(1, timeout)));
    await sleep(jitter(delay, 0.35));
  }
  if (lastErr) throw lastErr;
  return null;
}

class Semaphore {
  constructor(n) { this.n = Math.max(1, Number(n) || 1); this.active = 0; this.queue = []; }
  async acquire() {
    if (this.active < this.n) { this.active++; return () => this.release(); }
    return new Promise(res => this.queue.push(() => { this.active++; res(() => this.release()); }));
  }
  release() {
    this.active--;
    const next = this.queue.shift();
    if (next) next();
  }
  async use(fn) { const rel = await this.acquire(); try { return await fn(); } finally { rel(); } }
}

// Token bucket: rate việc/giây, burst nhỏ. Dùng cho tầng Action (nhịp chậm).
class RateLimiter {
  constructor(perSec, burst = 1) {
    this.rate = Math.max(0.001, Number(perSec) || 1);
    this.capacity = Math.max(1, Number(burst) || 1);
    this.tokens = this.capacity;
    this.last = now();
  }
  async take() {
    for (;;) {
      const t = now();
      this.tokens = Math.min(this.capacity, this.tokens + (t - this.last) / 1000 * this.rate);
      this.last = t;
      if (this.tokens >= 1) { this.tokens -= 1; return; }
      const wait = Math.ceil((1 - this.tokens) / this.rate * 1000);
      await sleep(jitter(Math.max(20, wait), 0.15));
    }
  }
}

class SlidingWindow {
  constructor(size = 20) { this.size = Math.max(2, Number(size) || 20); this.buf = []; }
  push(v) { this.buf.push(v); if (this.buf.length > this.size) this.buf.shift(); }
  get length() { return this.buf.length; }
  rate(pred) {
    if (!this.buf.length) return 0;
    return this.buf.filter(pred).length / this.buf.length;
  }
  clear() { this.buf = []; }
}

// Exponential backoff có jitter, trần maxMs.
function backoffMs(attempt, base = 800, max = 120000, pct = 0.3) {
  const raw = Math.min(max, base * Math.pow(2, Math.max(0, attempt - 1)));
  return jitter(raw, pct);
}

function atomicWrite(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + crypto.randomBytes(4).toString('hex');
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, data);
    try { fs.fsyncSync(fd); } catch (e) {}
  } finally { fs.closeSync(fd); }
  try { fs.renameSync(tmp, file); } catch (e) { fs.writeFileSync(file, data); try { fs.unlinkSync(tmp); } catch (x) {} }
}

function appendJsonl(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    const st = fs.statSync(file);
    if (st.size > 0) {
      const fd = fs.openSync(file, 'r'); const b = Buffer.alloc(1);
      fs.readSync(fd, b, 0, 1, st.size - 1); fs.closeSync(fd);
      if (b[0] !== 10) fs.appendFileSync(file, '\n');
    }
  } catch (e) {}
  fs.appendFileSync(file, JSON.stringify(obj) + '\n');
}

const SECRET = /pass(word)?|cookie|token|authorization|secret|api[-_]?key|credential|private|zss/i;
function maskValue(k, v, depth = 0) {
  if (v == null) return v;
  if (SECRET.test(String(k))) return typeof v === 'string' ? (v.length <= 16 ? '***' : v.slice(0, 2) + '***' + v.slice(-2)) : '***';
  if (typeof v === 'string') {
    if (/^Bearer\s+/i.test(v)) return 'Bearer ***';
    if (/^[^@\s]+@[^@\s]+:[^@\s]+$/.test(v)) return v.replace(/^(.{2}).*(@.*)$/, '$1***$2') + ':***';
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
const mask = obj => maskValue('', obj, 0);

function ownerId() {
  return `${os.hostname()}:${process.pid}:${crypto.randomBytes(3).toString('hex')}`;
}

module.exports = { now, sleep, jitter, withTimeout, waitFor, Semaphore, RateLimiter, SlidingWindow, backoffMs, atomicWrite, appendJsonl, mask, ownerId };
