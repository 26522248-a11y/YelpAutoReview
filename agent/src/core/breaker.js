'use strict';
// Circuit breaker per stage. CLOSED -> OPEN when the error ratio crosses the
// threshold; OPEN sleeps with exponential backoff; HALF_OPEN allows one probe.

const { SlidingWindow, backoffMs, sleep, jitter, now } = require('./util');

class CircuitBreaker {
  constructor(name, opts = {}) {
    this.name = name;
    this.windowSize = Number(opts.window ?? 20);
    this.minSamples = Number(opts.minSamples ?? 8);
    this.errorRate = Number(opts.errorRate ?? 0.25);
    this.baseMs = Number(opts.baseMs ?? 2000);
    this.maxMs = Number(opts.maxMs ?? 120000);
    this.halfOpenProbes = Number(opts.halfOpenProbes ?? 1);
    // A breaker restored from a previous process is only trusted while its
    // open window is still running. Old trips from a different day must not
    // keep a fresh one-shot CLI exiting CIRCUIT_OPEN with no work attempted.
    this.staleAfterMs = Number(opts.staleAfterMs ?? 300000);
    this.window = new SlidingWindow(this.windowSize);
    this.state = 'CLOSED';
    this.openedAt = 0;
    this.openUntil = 0;
    this.trips = 0;
    this.probes = 0;
    this.halfOpenAt = 0;
    this.lastCode = null;
  }

  _errorish(code) {
    return !!code && code !== 'OK';
  }

  record(ok, code) {
    this.lastCode = code || (ok ? 'OK' : 'UNKNOWN_ERROR');
    if (this.state === 'HALF_OPEN') {
      if (ok) {
        this.state = 'CLOSED';
        this.window.clear();
        this.probes = 0;
      } else {
        this._open();
      }
      return;
    }
    this.window.push({ ok, code: this.lastCode, t: now() });
    if (this.state === 'CLOSED' && this.window.length >= this.minSamples) {
      const bad = this.window.rate(x => this._errorish(x.code));
      if (bad > this.errorRate) this._open();
    }
  }

  _open() {
    this.state = 'OPEN';
    this.trips++;
    this.openedAt = now();
    const ms = backoffMs(this.trips, this.baseMs, this.maxMs, 0.35);
    this.openUntil = now() + ms;
  }

  allow() {
    if (this.state === 'CLOSED') return true;
    if (this.state === 'OPEN') {
      if (now() >= this.openUntil) {
        this.state = 'HALF_OPEN';
        this.probes = 0;
        this.halfOpenAt = now();
        return true;
      }
      return false;
    }
    if (this.state === 'HALF_OPEN') {
      // A probe that never produced a record (crash, killed CLI, branch that
      // never claimed) must not block the stage forever.
      if (this.probes >= this.halfOpenProbes) {
        if (now() - this.halfOpenAt < 30000) return false;
        this.probes = 0;
        this.halfOpenAt = now();
      }
      this.probes++;
      return true;
    }
    return true;
  }

  async wait(signal) {
    if (this.allow()) return;
    const ms = Math.max(50, this.openUntil - now());
    await sleep(jitter(ms, 0.2), signal);
  }

  snapshot() {
    return {
      name: this.name,
      state: this.state,
      trips: this.trips,
      samples: this.window.length,
      errorRate: Number(this.window.rate(x => this._errorish(x.code)).toFixed(3)),
      openForMs: this.state === 'OPEN' ? Math.max(0, this.openUntil - now()) : 0,
    };
  }

  toJSON() {
    return {
      state: this.state,
      trips: this.trips,
      openedAt: this.openedAt,
      openUntil: this.openUntil,
      probes: this.probes,
      lastCode: this.lastCode,
      buf: this.window.buf.slice(-this.windowSize),
    };
  }

  reset() {
    this.state = 'CLOSED';
    this.openedAt = 0;
    this.openUntil = 0;
    this.trips = 0;
    this.probes = 0;
    this.halfOpenAt = 0;
    this.lastCode = null;
    this.window.clear();
    return this;
  }

  restore(o) {
    if (!o || typeof o !== 'object') return this;
    this.state = ['CLOSED', 'OPEN', 'HALF_OPEN'].includes(o.state) ? o.state : 'CLOSED';
    this.trips = Number(o.trips) || 0;
    this.openedAt = Number(o.openedAt) || 0;
    this.openUntil = Number(o.openUntil) || 0;
    this.probes = Number(o.probes) || 0;
    this.halfOpenAt = now();
    // A persisted HALF_OPEN cannot be trusted to still own its probe.
    if (this.state === 'HALF_OPEN') { this.state = 'OPEN'; this.openUntil = 0; this.probes = 0; }
    this.lastCode = o.lastCode || null;
    this.window.buf = Array.isArray(o.buf) ? o.buf.slice(-this.windowSize) : [];
    // A stale OPEN (window already elapsed, or opened long before this process
    // started) is not evidence of anything current: start the new run clean.
    if (this.state === 'OPEN'
      && (now() >= this.openUntil || (this.openedAt && now() - this.openedAt > this.staleAfterMs))) {
      this.reset();
    }
    return this;
  }
}

module.exports = { CircuitBreaker };
