'use strict';
// Long-lived slot pool. One daemon process keeps N independent slots per stage;
// a slow login/action only occupies its own slot and never blocks the others.
// Slots can be scaled down/up at runtime (adaptive concurrency) without restart.

const { ReconEngine } = require('./recon');
const { ActionEngine } = require('./action');
const { CircuitBreaker } = require('../core/breaker');
const { Latency } = require('../core/metrics');
const { RateLimiter, Semaphore, sleep, jitter, now, ownerId } = require('../core/util');

class DaemonEngine {
  constructor(opts) {
    this.cfg = opts.cfg;
    this.bridge = opts.bridge;
    this.adapterFactory = opts.adapterFactory;
    this.proxies = opts.proxies;
    this.forensics = opts.forensics;
    this.log = opts.log || { debug() {}, info() {}, warn() {}, error() {} };
    this.offline = !!opts.offline;
    this.signal = opts.signal || null;
    this.alert = opts.alert || null;
    this.owner = ownerId();
    this.maxRecon = Math.max(1, Number(this.cfg.daemon.maxReconSlots || 8));
    this.maxAction = Math.max(1, Number(this.cfg.daemon.maxActionSlots || 4));
    this.slots = {
      recon: Math.max(1, Math.min(this.maxRecon, Number(this.cfg.recon.concurrency || 1))),
      action: Math.max(1, Math.min(this.maxAction, Number(this.cfg.action.concurrency || 1))),
    };
    this.paused = false;
    this.stopped = false;
    this.inflight = 0;
    this.startedAt = now();
    this.counters = {
      recon: { passed: 0, fail: 0, quarantined: 0 },
      action: { done: 0, already: 0, retry: 0, quarantined: 0, mutated: 0, simulated: 0 },
      errors: {},
    };
    this.breakers = { recon: new CircuitBreaker('recon', this.cfg.breaker), action: new CircuitBreaker('action', this.cfg.breaker) };
    for (const name of ['recon', 'action']) {
      try {
        const raw = this.bridge.kvGet(`breaker:${name}`);
        if (raw) this.breakers[name].restore(JSON.parse(raw));
      } catch (e) { /* ignore corrupt state */ }
    }
    this.limiter = new RateLimiter(this.cfg.action.ratePerSec, 1);
    this.loginSem = new Semaphore(this.cfg.recon.loginConcurrency);
    this.latency = { recon: new Latency(500), action: new Latency(500) };
    this._timers = [];
  }

  setSlots(kind, n) {
    if (!this.slots[kind]) return;
    const max = kind === 'recon' ? this.maxRecon : this.maxAction;
    const next = Math.max(0, Math.min(max, Number(n)));
    if (next !== this.slots[kind]) this.log.info('slots_changed', { stage: kind, from: this.slots[kind], to: next });
    this.slots[kind] = next;
  }

  pause() { this.paused = true; this.log.info('engine_paused', {}); }
  resume() { this.paused = false; this.log.info('engine_resumed', {}); }

  stop(reason = 'signal') {
    if (this.stopped) return;
    this.stopped = true;
    this.log.info('engine_stop', { reason });
  }

  _persistBreakers() {
    try {
      for (const name of ['recon', 'action']) this.bridge.kvSet(`breaker:${name}`, JSON.stringify(this.breakers[name].toJSON()));
    } catch (e) { /* best effort */ }
  }

  _record(kind, res) {
    const ok = (kind === 'recon' && res.state === 'RECON_PASSED') || (kind === 'action' && res.state === 'ACTION_DONE');
    const prevTrips = this.breakers[kind].trips;
    this.breakers[kind].record(ok, res.code || (ok ? 'OK' : 'UNKNOWN_ERROR'));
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

  async _loop(kind, index) {
    let adapter = this.adapterFactory(kind);
    let ticks = 0;
    try {
      while (!this.stopped && !(this.signal && this.signal.aborted)) {
        if (this.paused || index >= this.slots[kind]) {
          await sleep(jitter(Math.max(200, this.cfg.timeouts.idlePollMs * 2), 0.3), this.signal || undefined).catch(() => {});
          continue;
        }
        if (kind === 'recon' && Number(this.cfg.recon.actionWatermark) > 0 && this.bridge.actionBacklog() >= Number(this.cfg.recon.actionWatermark)) {
          await sleep(jitter(this.cfg.timeouts.idlePollMs, 0.4), this.signal || undefined).catch(() => {});
          continue;
        }
        if (!this.breakers[kind].allow()) {
          const ms = Math.max(50, Math.min(1000, this.breakers[kind].snapshot().openForMs || 1000));
          await sleep(jitter(ms, 0.2), this.signal || undefined).catch(() => {});
          continue;
        }
        if (kind === 'action') {
          try { await this.limiter.take(this.signal || undefined); } catch (e) { break; }
        }
        const engine = kind === 'recon'
          ? new ReconEngine({
            cfg: this.cfg, bridge: this.bridge, adapter, proxies: this.proxies,
            forensics: this.forensics, log: this.log, loginSemaphore: this.loginSem,
            offline: this.offline, signal: this.signal,
          })
          : new ActionEngine({
            cfg: this.cfg, bridge: this.bridge, adapter, proxies: this.proxies,
            forensics: this.forensics, log: this.log, offline: this.offline, signal: this.signal,
          });
        let res = null;
        this.inflight++;
        const tickStart = now();
        try { res = await engine.tick(this.owner, { simulate: false }); }
        catch (e) {
          this.latency[kind].push(now() - tickStart);
          this.breakers[kind].record(false, e.code || 'UNKNOWN_ERROR');
          this._persistBreakers();
          this.log.error('daemon_engine_crash', { kind, err: String(e.message || e).slice(0, 240) });
          if (this.alert) {
            try { this.alert('engine_crash', { key: `${kind}:${e.code || ''}`, code: e.code || 'ENGINE_CRASH', summary: { kind, error: String(e.message || e).slice(0, 200) } }); } catch (x) { /* ignore */ }
          }
          try { adapter.close(); } catch (x) {}
          await sleep(jitter(500, 0.4), this.signal || undefined).catch(() => {});
          adapter = this.adapterFactory(kind);
          continue;
        } finally { this.inflight--; }
        this.latency[kind].push(now() - tickStart);
        if (!res) {
          await sleep(jitter(this.cfg.timeouts.idlePollMs, 0.4), this.signal || undefined).catch(() => {});
          continue;
        }
        ticks++;
        this._record(kind, res);
        if (this.cfg.worker.recycleAfter > 0 && ticks % this.cfg.worker.recycleAfter === 0) {
          try { adapter.close(); } catch (e) {}
          adapter = this.adapterFactory(kind);
        }
      }
    } finally {
      try { adapter.close(); } catch (e) {}
    }
  }

  async run() {
    this.bridge.resetOutboxProcessing();
    const sweep = setInterval(() => { try { this.bridge.sweep(); } catch (e) {} }, this.cfg.bridge.sweepMs);
    if (sweep.unref) sweep.unref();
    this._timers.push(sweep);
    const loops = [];
    for (let i = 0; i < this.maxRecon; i++) loops.push(this._loop('recon', i));
    for (let i = 0; i < this.maxAction; i++) loops.push(this._loop('action', i));
    try { await Promise.all(loops); }
    finally { for (const t of this._timers) clearInterval(t); }
    return this.snapshot();
  }

  snapshot() {
    return {
      pid: process.pid,
      startedAt: new Date(this.startedAt).toISOString(),
      uptimeSec: Math.round((now() - this.startedAt) / 1000),
      paused: this.paused,
      slots: { ...this.slots },
      maxSlots: { recon: this.maxRecon, action: this.maxAction },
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
