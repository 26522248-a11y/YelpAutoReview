'use strict';
// Long-lived worker. One process, one loop, concurrency = 1: claim a recon item,
// then an action item, then sleep. The database is the queue; there is no slot
// pool to tune. Pause is a row in kv, checked before every claim.

const { CircuitBreaker } = require('../core/breaker');
const { Latency } = require('../core/metrics');
const { RateLimiter, Semaphore, sleep, jitter, now, ownerId } = require('../core/util');
const { createRuntime, effectiveActionWatermark } = require('./runtimeFactory');

class DaemonEngine {
  constructor(opts = {}) {
    this.cfg = opts.cfg;
    this.bridge = opts.bridge;
    this.proxies = opts.proxies;
    this.forensics = opts.forensics;
    this.log = opts.log || { debug() {}, info() {}, warn() {}, error() {} };
    this.offline = !!opts.offline;
    this.signal = opts.signal || null;
    this.alert = opts.alert || null;
    this.owner = ownerId();
    this.paused = false;
    this.stopped = false;
    this.inflight = 0;
    this.startedAt = now();
    this.slots = { recon: 1, action: 1 };
    this.maxSlots = { recon: 1, action: 1 };
    this.counters = {
      recon: { passed: 0, fail: 0, quarantined: 0 },
      action: { done: 0, already: 0, retry: 0, quarantined: 0, mutated: 0, simulated: 0 },
      errors: {},
    };
    this.runtime = opts.runtime || createRuntime(this.cfg, {
      bridge: this.bridge,
      proxies: this.proxies,
      forensics: this.forensics,
      log: this.log,
      adapterFactory: opts.adapterFactory,
    });
    this.breakers = {
      recon: new CircuitBreaker('recon', this.cfg.breaker),
      action: new CircuitBreaker('action', this.cfg.breaker),
    };
    for (const name of ['recon', 'action']) {
      try {
        const raw = this.bridge.kvGet(`breaker:${name}`);
        if (raw) this.breakers[name].restore(JSON.parse(raw));
      } catch (e) { /* ignore corrupt state */ }
    }
    this.limiter = new RateLimiter(this.cfg.action.ratePerSec, 1);
    this.loginSem = new Semaphore(this.cfg.recon.loginConcurrency);
    this.latency = { recon: new Latency(500), action: new Latency(500) };
    this.adapter = null;
    this.ticks = 0;
  }

  setSlots(kind, n) {
    // Kept for status compatibility: the worker is single-threaded by design.
    this.slots[kind] = Math.max(0, Math.min(1, Number(n)));
  }

  pause() {
    this.paused = true;
    try { this.runtime.closeBrowsers(); } catch (e) { /* ignore */ }
    this.log.info('engine_paused', {});
  }
  resume() { this.paused = false; this.log.info('engine_resumed', {}); }
  stop(reason = 'signal') {
    if (this.stopped) return;
    this.stopped = true;
    try { this.runtime.closeBrowsers(); } catch (e) { /* ignore */ }
    this.log.info('engine_stop', { reason });
  }

  // Browser handoff is one item deep. The configured watermark still applies
  // to impit/http transports, where no Chrome handle is parked.
  effectiveWatermark() {
    return effectiveActionWatermark(this.cfg);
  }

  _persistBreakers() {
    try {
      for (const name of ['recon', 'action']) this.bridge.kvSet(`breaker:${name}`, JSON.stringify(this.breakers[name].toJSON()));
    } catch (e) { /* best effort */ }
  }

  _record(kind, res) {
    const ok = (kind === 'recon' && res.state === 'RECON_PASSED') || (kind === 'action' && res.state === 'ACTION_DONE');
    const prevTrips = this.breakers[kind].trips;
    if (!['SESSION_EXPIRED', 'AUTH_INVALID', 'NEEDS_EMAIL', 'CHALLENGE_BLOCKED', 'PAGE_LOAD_INCOMPLETE', 'LINK_ROTATE_RETRY'].includes(String(res.code || ''))) {
      this.breakers[kind].record(ok, res.code || (ok ? 'OK' : 'UNKNOWN_ERROR'));
    }
    if (this.breakers[kind].trips > prevTrips && this.alert) {
      try {
        this.alert('breaker_open', {
          key: `${kind}:${this.breakers[kind].trips}`, code: res.code || 'CIRCUIT_OPEN',
          summary: { stage: kind, trips: this.breakers[kind].trips, errorRate: this.breakers[kind].snapshot().errorRate },
        });
      } catch (e) { /* ignore */ }
    }
    this._persistBreakers();
    if (res.code) this.counters.errors[res.code] = (this.counters.errors[res.code] || 0) + 1;
    if (kind === 'recon') {
      if (res.state === 'RECON_PASSED') this.counters.recon.passed++;
      else if (res.state === 'QUARANTINE') this.counters.recon.quarantined++;
      else this.counters.recon.fail++;
    } else {
      if (res.state === 'ACTION_DONE') {
        this.counters.action.done++;
        if (res.verdict === 'already') this.counters.action.already++;
      } else if (res.state === 'QUARANTINE') this.counters.action.quarantined++;
      else this.counters.action.retry++;
      if (res.mutated) this.counters.action.mutated++;
    }
  }

  _adapter() {
    if (!this.adapter) this.adapter = this.runtime.adapterFactory('daemon');
    return this.adapter;
  }

  // One unit of work: recon first (while the action backlog is below the
  // watermark), otherwise one action. Exposed so tests can drive it without a
  // running loop.
  async step() {
    if (this.stopped || this.paused) return null;
    if (this.signal && this.signal.aborted) return null;
    if (this.bridge.isPaused()) return null;
    const adapter = this._adapter();
    const watermark = this.effectiveWatermark();
    const plan = watermark > 0
      && this.bridge.actionBacklog() >= watermark
      ? 'action' : 'recon';

    const run = async kind => {
      if (!this.breakers[kind].allow()) return null;
      if (kind === 'action') {
        try { await this.limiter.take(this.signal || undefined); } catch (e) { return null; }
      }
      const engine = kind === 'recon'
        ? this.runtime.reconEngine(adapter, {
          loginSemaphore: this.loginSem, signal: this.signal,
          keepBrowser: this.cfg.adapters.actionTransport === 'browser',
        })
        : this.runtime.actionEngine(adapter, { signal: this.signal });
      this.inflight++;
      const t0 = now();
      try {
        const res = await engine.tick(this.owner, { simulate: false });
        this.latency[kind].push(now() - t0);
        if (!res) return null;
        this.ticks++;
        this._record(kind, res);
        if (this.cfg.worker.recycleAfter > 0 && this.ticks % this.cfg.worker.recycleAfter === 0) {
          try { this.adapter.close(); } catch (e) { /* ignore */ }
          this.adapter = null;
          try { this.runtime.closeBrowsers(); } catch (e) { /* ignore */ }
        }
        return { kind, res };
      } catch (e) {
        this.latency[kind].push(now() - t0);
        this.breakers[kind].record(false, e.code || 'UNKNOWN_ERROR');
        this._persistBreakers();
        this.log.error('daemon_engine_crash', { kind, err: String(e.message || e).slice(0, 240) });
        if (this.alert) {
          try { this.alert('engine_crash', { key: `${kind}:${e.code || ''}`, code: e.code || 'ENGINE_CRASH', summary: { kind, error: String(e.message || e).slice(0, 200) } }); } catch (x) { /* ignore */ }
        }
        try { this.adapter.close(); } catch (x) { /* ignore */ }
        this.adapter = null;
        return null;
      } finally { this.inflight--; }
    };

    const first = await run(plan);
    if (first) return first;
    if (plan === 'recon' && (this.signal && this.signal.aborted)) return null;
    return run(plan === 'recon' ? 'action' : 'recon');
  }

  async run() {
    this.bridge.resetOutboxProcessing();
    try {
      while (!this.stopped && !(this.signal && this.signal.aborted)) {
        if (this.paused || this.bridge.isPaused()) {
          await sleep(jitter(Math.max(200, Number(this.cfg.timeouts.idlePollMs) * 4), 0.3), this.signal || undefined).catch(() => {});
          continue;
        }
        const did = await this.step();
        if (!did) {
          await sleep(jitter(Math.max(200, Number(this.cfg.timeouts.idlePollMs)), 0.4), this.signal || undefined).catch(() => {});
        }
      }
    } finally {
      try { this.runtime.closeBrowsers(); } catch (e) { /* ignore */ }
      try { if (this.adapter) this.adapter.close(); } catch (e) { /* ignore */ }
    }
    return this.snapshot();
  }

  snapshot() {
    return {
      pid: process.pid,
      startedAt: new Date(this.startedAt).toISOString(),
      uptimeSec: Math.round((now() - this.startedAt) / 1000),
      paused: this.paused || this.bridge.isPaused(),
      slots: { ...this.slots },
      maxSlots: { ...this.maxSlots },
      inflight: this.inflight,
      counters: this.counters,
      breakers: [this.breakers.recon.snapshot(), this.breakers.action.snapshot()],
      latency: { recon: this.latency.recon.percentiles(), action: this.latency.action.percentiles() },
      outbox: this.bridge.outboxBacklog(),
      backlog: { action: this.bridge.actionBacklog() },
    };
  }
}

module.exports = { DaemonEngine };
