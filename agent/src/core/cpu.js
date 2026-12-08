'use strict';
// CPU offloading for large payloads. One reusable worker thread, serialized
// jobs, hard timeout, and a synchronous fallback so a broken worker can never
// take the pipeline down.

const path = require('path');
const { Worker } = require('worker_threads');
const { now } = require('./util');
const { sanitizeHtml, shapeOf } = require('./redact');

const HEAVY_THRESHOLD = 96 * 1024;

class HeavyPool {
  constructor(opts = {}) {
    this.timeoutMs = Math.max(1000, Number(opts.timeoutMs || 8000));
    this.worker = null;
    this.seq = 0;
    this.pending = new Map();
    this.chain = Promise.resolve();
    this.closed = false;
    this.stats = { jobs: 0, offloaded: 0, fallbacks: 0, timeouts: 0 };
  }

  _ensure() {
    if (this.worker) return this.worker;
    const worker = new Worker(path.join(__dirname, 'cpu-worker.js'));
    worker.on('message', msg => {
      const job = this.pending.get(msg && msg.id);
      if (!job) return;
      this.pending.delete(msg.id);
      clearTimeout(job.timer);
      if (msg.ok) job.resolve(msg.result);
      else job.reject(new Error(msg.error || 'worker task failed'));
    });
    const fail = err => {
      for (const [id, job] of this.pending) {
        this.pending.delete(id);
        clearTimeout(job.timer);
        job.reject(err instanceof Error ? err : new Error(String(err)));
      }
      if (this.worker === worker) this.worker = null;
      try { worker.terminate(); } catch (e) { /* already gone */ }
    };
    worker.on('error', fail);
    worker.on('exit', code => {
      if (code !== 0) fail(new Error(`cpu worker exited with ${code}`));
    });
    this.worker = worker;
    return worker;
  }

  // Serialize jobs: snapshots are rare and this avoids memory spikes.
  run(task, payload) {
    const exec = () => this._run(task, payload);
    const next = this.chain.then(exec, exec);
    this.chain = next.catch(() => {});
    return next;
  }

  _run(task, payload) {
    if (this.closed) return Promise.reject(new Error('heavy pool closed'));
    return new Promise((resolve, reject) => {
      const worker = this._ensure();
      const id = ++this.seq;
      this.stats.jobs++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.stats.timeouts++;
        try { worker.terminate(); } catch (e) {}
        this.worker = null;
        reject(new Error(`cpu worker timeout after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { worker.postMessage({ id, task, payload }); }
      catch (e) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(e);
      }
    });
  }

  // Async sanitize with a sync fallback. Never throws.
  async sanitize(html, opts) {
    if (String(html || '').length < HEAVY_THRESHOLD) return sanitizeHtml(html, opts);
    try {
      const out = await this.run('sanitize', { html, opts });
      this.stats.offloaded++;
      return out;
    } catch (e) {
      this.stats.fallbacks++;
      return sanitizeHtml(html, opts);
    }
  }

  async shape(text) {
    if (String(text || '').length < HEAVY_THRESHOLD) return shapeOf(text);
    try {
      const out = await this.run('shape', { text });
      this.stats.offloaded++;
      return out;
    } catch (e) {
      this.stats.fallbacks++;
      return shapeOf(text);
    }
  }

  close() {
    this.closed = true;
    for (const [id, job] of this.pending) {
      this.pending.delete(id);
      clearTimeout(job.timer);
      job.reject(new Error('heavy pool closed'));
    }
    if (this.worker) {
      try { this.worker.terminate(); } catch (e) {}
      this.worker = null;
    }
  }
}

module.exports = { HeavyPool, HEAVY_THRESHOLD };
