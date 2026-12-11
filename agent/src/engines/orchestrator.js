'use strict';
// Orchestrator: bounded worker loops over the bridge. It owns timing,
// concurrency, circuit breaking and the outcome counters that map to exit codes.

const { CircuitBreaker } = require('../core/breaker');
const { RateLimiter, Semaphore, sleep, jitter, now, ownerId } = require('../core/util');
const { createRuntime, effectiveActionWatermark } = require('./runtimeFactory');
const { buildPlan } = require('../ops/preview');

class Orchestrator {
  constructor(opts) {
    this.cfg = opts.cfg;
    this.bridge = opts.bridge;
    this.adapterFactory = opts.adapterFactory;
    this.proxies = opts.proxies;
    this.forensics = opts.forensics;
    this.log = opts.log || { debug() {}, info() {}, warn() {}, error() {} };
    this.cleanup = opts.cleanup || null;
    this.signal = opts.signal || null;
    this.offline = !!opts.offline;
    this.owner = ownerId();
    this.runtime = opts.runtime || createRuntime(this.cfg, {
      bridge: this.bridge,
      proxies: this.proxies,
      forensics: this.forensics,
      log: this.log,
      adapterFactory: opts.adapterFactory,
    });
    this.stop = false;
    this.stopReason = null;
    this.timedOut = false;
    this.inflight = 0;
    this.lastWorkAt = now();
    this.reconTicks = 0;
    this.actionCount = 0;
    this.reconReserved = 0;
    this.actionReserved = 0;
    this.counters = {
      recon: { passed: 0, fail: 0, quarantined: 0, drift: 0 },
      action: { done: 0, already: 0, retry: 0, quarantined: 0, simulated: 0, mutated: 0, sessionExpired: 0, proxyDead: 0, rateLimited: 0, drift: 0 },
      errors: {},
      drift: [],
    };
    this.breakers = {
      recon: new CircuitBreaker('recon', this.cfg.breaker),
      action: new CircuitBreaker('action', this.cfg.breaker),
    };
    for (const name of ['recon', 'action']) {
      try {
        const raw = this.bridge.kvGet(`breaker:${name}`);
        if (raw) this.breakers[name].restore(JSON.parse(raw));
      } catch (e) { /* corrupt state: start clean */ }
    }
    this.limiter = new RateLimiter(this.cfg.action.ratePerSec, 1);
    this.loginSem = new Semaphore(this.cfg.recon.loginConcurrency);
  }

  _persistBreakers() {
    try {
      for (const name of ['recon', 'action']) this.bridge.kvSet(`breaker:${name}`, JSON.stringify(this.breakers[name].toJSON()));
    } catch (e) { /* breaker persistence is best effort */ }
  }

  _recordError(code) {
    if (!code || code === 'OK') return;
    this.counters.errors[code] = (this.counters.errors[code] || 0) + 1;
  }

  _record(kind, res, simulate) {
    this.lastWorkAt = now();
    const ok = (kind === 'recon' && res.state === 'RECON_PASSED' && !res.code)
      || (kind === 'action' && ((res.state === 'ACTION_DONE' && (!res.code || res.code === 'OK')) || (res.simulated && !res.code)));
    // Session/auth lifecycle events are not infrastructure failures; they must
    // not accumulate toward an OPEN breaker.
    if (!['SESSION_EXPIRED', 'AUTH_INVALID', 'NEEDS_EMAIL', 'CHALLENGE_BLOCKED', 'PAGE_LOAD_INCOMPLETE', 'LINK_ROTATE_RETRY'].includes(String(res.code || ''))) {
      this.breakers[kind].record(ok, res.code || (ok ? 'OK' : 'UNKNOWN_ERROR'));
      this._persistBreakers();
    }
    if (res.drift) {
      this.counters.drift.push({ file: res.drift.file, missing: res.drift.missing, at: res.drift.at });
      if (this.counters.drift.length > 5) this.counters.drift.shift();
    }
    if (kind === 'recon') {
      if (res.state === 'RECON_PASSED') this.counters.recon.passed++;
      else if (res.state === 'QUARANTINE') this.counters.recon.quarantined++;
      else this.counters.recon.fail++;
      if (res.code === 'SCHEMA_DRIFT') this.counters.recon.drift++;
    } else {
      if (res.simulated || (simulate && res.state === 'RECON_PASSED')) {
        this.counters.action.simulated++;
      } else if (res.state === 'ACTION_DONE') {
        this.counters.action.done++;
        if (res.verdict === 'already') this.counters.action.already++;
      } else if (res.state === 'QUARANTINE') this.counters.action.quarantined++;
      else if (res.code === 'SESSION_EXPIRED' || res.code === 'AUTH_INVALID') this.counters.action.sessionExpired++;
      else this.counters.action.retry++;
      if (res.mutated) this.counters.action.mutated++;
      if (res.code === 'PROXY_DEAD') this.counters.action.proxyDead++;
      if (res.code === 'RATE_LIMITED') this.counters.action.rateLimited++;
      if (res.code === 'SCHEMA_DRIFT') this.counters.action.drift++;
    }
    this._recordError(res.code);
  }

  _reserve(kind, opts) {
    // Reservations make the --limit guardrail strict even with N workers: the
    // sum of counted + in-flight slots can never exceed the budget.
    if (kind === 'recon') {
      if (this.reconTicks + this.reconReserved >= opts.reconBudget) return false;
      this.reconReserved++;
      return true;
    }
    if (this.actionCount + this.actionReserved >= opts.actionBudget) return false;
    this.actionReserved++;
    return true;
  }

  _finishReservation(kind, counted) {
    if (kind === 'recon') {
      this.reconReserved = Math.max(0, this.reconReserved - 1);
      if (counted) this.reconTicks++;
      return;
    }
    this.actionReserved = Math.max(0, this.actionReserved - 1);
    if (counted) this.actionCount++;
  }

  async _loop(kind, opts) {
    const breaker = this.breakers[kind];
    let adapter = null;
    let ticks = 0;
    const makeAdapter = () => {
      adapter = this.adapterFactory(kind);
      return adapter;
    };
    makeAdapter();
    try {
      for (;;) {
        if (this.stop || (this.signal && this.signal.aborted)) break;
        if (now() >= opts.endAt) { this._stop('timeout'); break; }
        if (kind === 'recon' && this.reconTicks >= opts.reconBudget) break;
        if (kind === 'action' && this.actionCount >= opts.actionBudget) { this._stop('budget'); break; }
        if (kind === 'recon' && this.activeStages.action && effectiveActionWatermark(this.cfg) > 0) {
          if (this.bridge.actionBacklog() >= effectiveActionWatermark(this.cfg)) {
            await sleep(jitter(this.cfg.timeouts.idlePollMs, 0.4), this.signal || undefined).catch(() => {});
            continue;
          }
        }
        if (!this._reserve(kind, opts)) break;
        if (!breaker.allow()) {
          // Release the slot: a leaked reservation makes the next reserve fail and
          // silently ends the loop (the HALF_OPEN action breaker did exactly that).
          this._finishReservation(kind, false);
          const remain = Math.max(50, Math.min(1000, (breaker.snapshot().openForMs || 1000)));
          await sleep(jitter(remain, 0.2), this.signal || undefined).catch(() => {});
          continue;
        }
        if (kind === 'action') {
          try { await this.limiter.take(this.signal || undefined); } catch (e) { this._finishReservation(kind, false); this._stop('signal'); break; }
        }

        let res = null;
        this.inflight++;
        try {
          const engine = kind === 'recon'
            ? this.runtime.reconEngine(adapter, {
              loginSemaphore: this.loginSem, filter: opts.filter, signal: this.signal,
              keepBrowser: this.cfg.adapters.actionTransport === 'browser' && !!opts.keepBrowser,
            })
            : this.runtime.actionEngine(adapter, {
              filter: opts.filter, signal: this.signal,
            });
          res = await engine.tick(this.owner, { simulate: opts.simulate });
        } catch (e) {
          this._finishReservation(kind, false);
          breaker.record(false, e.code || 'UNKNOWN_ERROR');
          this._recordError(e.code || 'UNKNOWN_ERROR');
          this.log.error('engine_crash', { kind, err: String(e && e.message || e).slice(0, 300) });
          try { adapter.close(); } catch (x) {}
          await sleep(jitter(500, 0.4), this.signal || undefined).catch(() => {});
          makeAdapter();
          continue;
        } finally {
          this.inflight--;
        }

        if (!res) {
          this._finishReservation(kind, false);
          await sleep(jitter(this.cfg.timeouts.idlePollMs, 0.4), this.signal || undefined).catch(() => {});
          if (this.inflight === 0 && this._nothingReady()) { this._stop('no_work'); break; }
          if (this.inflight === 0 && now() - this.lastWorkAt >= opts.idleMs && this._nothingReady()) this._stop('no_work');
          continue;
        }

        ticks++;
        this.lastWorkAt = now();
        const counted = kind === 'recon' || opts.simulate || !!res.mutated;
        this._finishReservation(kind, counted);

        this._record(kind, res, opts.simulate);
        if (kind === 'action' && counted && this.actionCount >= opts.actionBudget) {
          this._stop('budget');
          break;
        }
        this.log.debug('tick', {
          kind, id: res.id, state: res.state, code: res.code, mutated: !!res.mutated,
          recon: this.counters.recon, action: this.counters.action,
        });

        if (this.cfg.worker.recycleAfter > 0 && ticks % this.cfg.worker.recycleAfter === 0) {
          try { adapter.close(); } catch (e) {}
          try { this.runtime.closeBrowsers(); } catch (e) {}
          makeAdapter();
          this.log.debug('adapter_recycled', { kind, ticks });
        }
      }
    } finally {
      try { if (adapter) adapter.close(); } catch (e) {}
      // A stage that has exited can no longer serve its remaining queue; the
      // other stage must not wait on it (otherwise quarantine + leftover recon
      // items spin forever).
      if (this.activeStages) this.activeStages[kind] = false;
    }
  }

  _nothingReady() {
    try {
      const s = this.bridge.stats();
      const active = this.activeStages || { recon: true, action: true };
      // A stage whose budget is spent must count as idle, otherwise the action
      // loop waits forever on recon items nobody is allowed to claim.
      const reconIdle = !active.recon || s.ready.recon === 0;
      const actionIdle = !active.action || s.ready.action === 0;
      return reconIdle && actionIdle && s.leased === 0;
    } catch (e) {
      return true;
    }
  }

  _stageIdle(kind) {
    try {
      const s = this.bridge.stats();
      const ready = kind === 'recon' ? s.ready.recon : s.ready.action;
      return ready === 0 && s.leased === 0;
    } catch (e) {
      return true;
    }
  }

  _stop(reason) {
    if (this.stop) return;
    this.stop = true;
    this.stopReason = reason;
    if (reason === 'timeout') this.timedOut = true;
    this.log.warn('orchestrator_stop', { reason });
  }

  async run(opts = {}) {
    const mode = opts.mode || 'both';
    const simulate = !!opts.simulate;
    const budgetMs = Math.max(1000, Number(opts.budgetMs || this.cfg.timeouts.commandMs));
    const idleMs = Math.max(1000, Number(opts.idleMs || this.cfg.timeouts.idleExitMs));
    const unlimited = opts.all === true;
    const limit = unlimited ? Number.MAX_SAFE_INTEGER : Math.max(1, Number(opts.limit || this.cfg.limits.default));
    const reconConcurrency = Math.max(1, Math.min(64, Number(opts.concurrency || this.cfg.recon.concurrency)));
    const actionConcurrency = Math.max(1, Math.min(16, Number(opts.actionConcurrency || this.cfg.action.concurrency)));
    const filter = opts.accountId ? { accountId: String(opts.accountId) } : {};
    const endAt = now() + budgetMs;
    const startedAt = now();
    const doRecon = mode === 'both' || mode === 'recon';
    const doAction = mode === 'both' || mode === 'action';
    this.activeStages = { recon: doRecon, action: doAction };
    this.stop = false;
    this.stopReason = null;
    this.timedOut = false;
    this.limiter = new RateLimiter(Math.max(0.01, Number(opts.rate || this.cfg.action.ratePerSec)), 1);

    if (simulate) {
      // Plan-only: no claim, no adapter, no browser, no network.
      const plan = buildPlan({ cfg: this.cfg, bridge: this.bridge, mode, limit, accountId: opts.accountId });
      return {
        mode, simulate: true, planOnly: true, plan, ms: 0, processed: 0,
        recon: { passed: 0, fail: 0, quarantined: 0, drift: 0 },
        action: { done: 0, already: 0, retry: 0, quarantined: 0, simulated: 0, mutated: 0, sessionExpired: 0, proxyDead: 0, rateLimited: 0, drift: 0 },
        errors: {}, drift: [], proxyDead: 0, rateLimited: 0,
        breakers: [this.breakers.recon.snapshot(), this.breakers.action.snapshot()],
        stopped: 'plan_only', timedOut: false,
        limits: { limit: unlimited ? null : limit, all: unlimited, concurrency: reconConcurrency, actionConcurrency },
      };
    }

    const sweep = setInterval(() => {
      try {
        const n = this.bridge.sweep();
        if (n) this.log.warn('lease_reclaimed', { n });
      } catch (e) {
        this.log.warn('sweep_failed', { err: String(e.message).slice(0, 160) });
      }
    }, this.cfg.bridge.sweepMs);
    if (sweep.unref) sweep.unref();
    const unregisterSweep = this.cleanup ? this.cleanup.interval(sweep) : null;

    const progress = setInterval(() => {
      this.log.progress('progress', {
        recon: this.counters.recon, action: this.counters.action,
        inflight: this.inflight, elapsedMs: now() - startedAt,
        breakers: [this.breakers.recon.snapshot(), this.breakers.action.snapshot()],
      });
    }, 5000);
    if (progress.unref) progress.unref();
    const unregisterProgress = this.cleanup ? this.cleanup.interval(progress) : null;

    const watch = setInterval(() => {
      if (this.signal && this.signal.aborted) { this._stop('signal'); return; }
      if (now() >= endAt) { this._stop('timeout'); return; }
      if (this.inflight === 0 && now() - this.lastWorkAt >= idleMs && this._nothingReady()) this._stop('no_work');
    }, 1000);
    if (watch.unref) watch.unref();
    const unregisterWatch = this.cleanup ? this.cleanup.interval(watch) : null;

    const loops = [];
    const loopOpts = {
      endAt, idleMs, simulate, filter,
      keepBrowser: !!opts.keepBrowser,
      reconBudget: unlimited ? Number.MAX_SAFE_INTEGER : limit,
      actionBudget: unlimited ? Number.MAX_SAFE_INTEGER : limit,
    };
    this.reconBudget = loopOpts.reconBudget;
    this.actionBudget = loopOpts.actionBudget;
    this.reconDone = false;
    this.actionDone = false;
    if (doRecon) for (let i = 0; i < reconConcurrency; i++) loops.push(this._loop('recon', loopOpts));
    if (doAction) for (let i = 0; i < actionConcurrency; i++) loops.push(this._loop('action', loopOpts));

    try {
      await Promise.all(loops);
    } finally {
      clearInterval(sweep); clearInterval(progress); clearInterval(watch);
      try { this.runtime.closeBrowsers(); } catch (e) { /* ignore */ }
      if (unregisterSweep) unregisterSweep();
      if (unregisterProgress) unregisterProgress();
      if (unregisterWatch) unregisterWatch();
    }

    const ms = now() - startedAt;
    const outcome = {
      mode,
      simulate,
      ms,
      processed: this.reconTicks + (this.counters.action.done + this.counters.action.retry + this.counters.action.quarantined + this.counters.action.simulated),
      recon: this.counters.recon,
      action: this.counters.action,
      errors: this.counters.errors,
      drift: this.counters.drift,
      proxyDead: this.counters.action.proxyDead,
      rateLimited: this.counters.action.rateLimited,
      breakers: [this.breakers.recon.snapshot(), this.breakers.action.snapshot()],
      stopped: this.stopReason || 'no_work',
      timedOut: this.timedOut,
      limits: { limit: unlimited ? null : limit, all: unlimited, concurrency: reconConcurrency, actionConcurrency },
      state: (() => {
        try {
          const s = this.bridge.stats();
          return { total: s.total, ready: s.ready, byState: s.byState, progress: s.progress, driftOpen: s.driftOpen };
        } catch (e) {
          return null;
        }
      })(),
    };
    this.log.info('run_finished', {
      mode, ms, processed: outcome.processed, stopped: outcome.stopped,
      recon: outcome.recon, action: outcome.action, errors: outcome.errors,
    });
    return outcome;
  }
}

module.exports = { Orchestrator };
