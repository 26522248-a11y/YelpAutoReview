'use strict';
// Circuit breaker theo cửa sổ trượt + adaptive backoff. Mỗi tầng có breaker riêng.
// CLOSED -> OPEN khi tỷ lệ lỗi > ngưỡng; OPEN ngủ exponential; HALF_OPEN cho đúng 1 probe.
const { SlidingWindow, backoffMs, sleep, jitter, now } = require('./util');

class CircuitBreaker {
  constructor(name, o = {}) {
    this.name = name;
    this.windowSize = Number(o.window ?? 20);
    this.minSamples = Number(o.minSamples ?? 8);
    this.errorRate = Number(o.errorRate ?? 0.25);
    this.baseMs = Number(o.baseMs ?? 2000);
    this.maxMs = Number(o.maxMs ?? 120000);
    this.halfOpenProbes = Number(o.halfOpenProbes ?? 1);
    this.window = new SlidingWindow(this.windowSize);
    this.state = 'CLOSED';
    this.openedAt = 0;
    this.openUntil = 0;
    this.trips = 0;
    this.probes = 0;
    this.lastCode = null;
  }

  _errorish(code) {
    return !!code && code !== 'OK';
  }

  record(ok, code) {
    this.lastCode = code || (ok ? 'OK' : 'UNKNOWN_ERROR');
    if (this.state === 'HALF_OPEN') {
      if (ok) { this.state = 'CLOSED'; this.window.clear(); this.probes = 0; }
      else { this._open(); }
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

  // Cho phép nhận việc? OPEN -> false cho tới khi hết giờ; sau đó HALF_OPEN.
  allow() {
    if (this.state === 'CLOSED') return true;
    if (this.state === 'OPEN') {
      if (now() >= this.openUntil) { this.state = 'HALF_OPEN'; this.probes = 0; return true; }
      return false;
    }
    if (this.state === 'HALF_OPEN') {
      if (this.probes < this.halfOpenProbes) { this.probes++; return true; }
      return false;
    }
    return true;
  }

  async wait() {
    if (this.allow()) return;
    const ms = Math.max(50, this.openUntil - now());
    await sleep(jitter(ms, 0.2));
  }

  snapshot() {
    return {
      name: this.name, state: this.state, trips: this.trips,
      samples: this.window.length, errorRate: +this.window.rate(x => this._errorish(x.code)).toFixed(3),
      openForMs: this.state === 'OPEN' ? Math.max(0, this.openUntil - now()) : 0,
    };
  }
}

module.exports = { CircuitBreaker };
