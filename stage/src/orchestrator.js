'use strict';
// Orchestrator: chạy 2 tầng như 2 nhóm worker độc lập trên cùng State Bridge.
// - Recon và Action KHÔNG gọi nhau trực tiếp; chỉ gặp nhau qua SQLite.
// - Mỗi tầng có circuit breaker + concurrency + rate riêng.
// - Worker tự tái tạo sau N tác vụ; sweeper thu hồi lease quá hạn.
const { ReconWorker } = require('./recon');
const { ActionWorker } = require('./action');
const { CircuitBreaker } = require('./breaker');
const { RateLimiter, Semaphore, sleep, jitter, now, ownerId } = require('./util');

class Orchestrator {
  constructor(deps) {
    this.cfg = deps.cfg;
    this.bridge = deps.bridge;
    this.proxies = deps.proxies;
    this.forensics = deps.forensics;
    this.log = deps.log || (() => {});
    this.owner = ownerId();
    this.factory = deps.factory || null;
    this.loginSem = new Semaphore(this.cfg.recon.loginConcurrency);
    this.reconBreaker = new CircuitBreaker('recon', this.cfg.breaker);
    this.actionBreaker = new CircuitBreaker('action', this.cfg.breaker);
    this.actionLimiter = new RateLimiter(this.cfg.action.ratePerSec, 1);
    this.counters = {
      recon: { pass: 0, fail: 0, quarantined: 0 },
      action: { done: 0, retry: 0, quarantined: 0, simulated: 0, expired: 0 },
      total: 0,
    };
    this.states = {};
    this.inflight = 0;
    this.stop = false;
    this.startedAt = now();
    this._lastProgress = 0;
    this._sweepTimer = null;
    this._idleTimer = null;
  }

  _make(kind) {
    if (this.factory) return this.factory(kind);
    if (kind === 'recon') return new ReconWorker({ bridge: this.bridge, cfg: this.cfg, proxies: this.proxies, forensics: this.forensics, log: this.log, loginSemaphore: this.loginSem });
    return new ActionWorker({ bridge: this.bridge, cfg: this.cfg, forensics: this.forensics, log: this.log });
  }

  _progress() {
    const t = now();
    if (t - this._lastProgress < 5000) return;
    this._lastProgress = t;
    this.log('progress', {
      recon: this.counters.recon, action: this.counters.action,
      total: this.counters.total, qps: +(this.counters.total / ((t - this.startedAt) / 1000)).toFixed(2),
      breakers: [this.reconBreaker.snapshot(), this.actionBreaker.snapshot()],
    });
  }

  // Chờ tới khi hết việc thật sự hoặc hết idleExitMs.
  _isIdle() {
    const s = this.bridge.stats();
    const by = s.byState || {};
    const pending = (by.NEW || 0) + (by.RECON_FAILED || 0) + (by.RECON_PASSED || 0) + (by.ACTION_RETRY || 0);
    return pending === 0 && s.leased === 0;
  }

  async run(o = {}) {
    const mode = o.mode || 'both';
    const limit = Number(o.limit || 0);
    const idleExitMs = Number(o.idleExitMs || this.cfg.worker.idleExitMs);
    const simulate = !!o.simulate;
    const doRecon = mode === 'both' || mode === 'recon';
    const doAction = mode === 'both' || mode === 'action';
    this.startedAt = now();
    this._lastProgress = 0;

    // Sweeper chạy nền: không bao giờ để item kẹt lease.
    this._sweepTimer = setInterval(() => {
      try { const n = this.bridge.sweep(); if (n) this.log('lease_reclaimed', { n }); } catch (e) { this.log('sweep_error', { err: String(e.message) }); }
    }, this.cfg.bridge.sweepMs);
    if (this._sweepTimer.unref) this._sweepTimer.unref();

    let lastWorkAt = now();
    const idleWatch = setInterval(() => {
      if (this.stop) return;
      if (this._isIdle()) {
        if (now() - lastWorkAt >= idleExitMs) this.stop = true;
      } else lastWorkAt = now();
    }, 1000);
    if (idleWatch.unref) idleWatch.unref();

    const loops = [];
    const launch = (kind, n) => {
      for (let i = 0; i < n; i++) loops.push(this._workerLoop(kind, i, { limit, simulate }));
    };
    if (doRecon) launch('recon', Number(this.cfg.recon.concurrency));
    if (doAction) launch('action', Number(this.cfg.action.concurrency));

    const onSig = () => { if (this.stop) return; this.stop = true; this.log('shutdown_signal', {}); };
    process.once('SIGINT', onSig);
    process.once('SIGTERM', onSig);
    try { await Promise.all(loops); }
    finally {
      clearInterval(this._sweepTimer); clearInterval(idleWatch);
      process.removeListener('SIGINT', onSig); process.removeListener('SIGTERM', onSig);
    }

    return {
      mode, simulate, ms: now() - this.startedAt, total: this.counters.total,
      counters: this.counters, states: this.states,
      breakers: [this.reconBreaker.snapshot(), this.actionBreaker.snapshot()],
      stats: this.bridge.stats(),
    };
  }

  async _workerLoop(kind, idx, o) {
    const breaker = kind === 'recon' ? this.reconBreaker : this.actionBreaker;
    let worker = this._make(kind);
    let tasks = 0;
    while (!this.stop) {
      if (o.limit > 0 && this.counters.total + this.inflight >= o.limit) break;
      if (!breaker.allow()) { await breaker.wait(); continue; }
      if (kind === 'action') await this.actionLimiter.take();
      if (o.limit > 0 && this.counters.total + this.inflight >= o.limit) break;
      let res = null;
      this.inflight++;
      try {
        res = await worker.tick(this.owner, { simulate: o.simulate });
      } catch (e) {
        breaker.record(false, 'UNKNOWN_ERROR');
        this.log('worker_crash', { kind, idx, err: String(e && e.message || e).slice(0, 300) });
        worker = this._make(kind);
        this.inflight--;
        await sleep(jitter(500, 0.4));
        continue;
      }
      this.inflight--;
      if (!res) {
        this._progress();
        await sleep(jitter(this.cfg.worker.idlePollMs, 0.5));
        continue;
      }
      tasks++;
      this.counters.total++;
      this.states[res.state] = (this.states[res.state] || 0) + 1;
      const ok = !res.code || res.code === 'OK';
      breaker.record(ok, ok ? 'OK' : res.code);
      if (kind === 'recon') {
        if (res.state === 'RECON_PASSED') this.counters.recon.pass++;
        else if (res.state === 'QUARANTINE') this.counters.recon.quarantined++;
        else this.counters.recon.fail++;
      } else {
        if (res.state === 'ACTION_DONE') { this.counters.action.done++; if (res.simulated) this.counters.action.simulated++; }
        else if (res.state === 'QUARANTINE') this.counters.action.quarantined++;
        else if (res.code === 'SESSION_EXPIRED') this.counters.action.expired++;
        else this.counters.action.retry++;
      }
      this._progress();
      if (this.cfg.worker.recycleAfter > 0 && tasks % this.cfg.worker.recycleAfter === 0) {
        worker = this._make(kind);
        this.log('worker_recycled', { kind, idx, tasks });
      }
    }
  }
}

module.exports = { Orchestrator };
