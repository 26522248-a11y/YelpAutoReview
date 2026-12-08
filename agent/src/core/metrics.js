'use strict';
// Tiny bounded latency reservoir (no dependency, no OOM: fixed max samples).

class Latency {
  constructor(max = 500) {
    this.max = Math.max(20, Number(max) || 500);
    this.samples = [];
  }

  push(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n < 0) return;
    this.samples.push(n);
    if (this.samples.length > this.max) this.samples.shift();
  }

  percentiles() {
    if (!this.samples.length) return { count: 0, p50: null, p95: null, p99: null, max: null };
    const a = this.samples.slice().sort((x, y) => x - y);
    const at = p => a[Math.min(a.length - 1, Math.max(0, Math.ceil((p / 100) * a.length) - 1))];
    return {
      count: a.length,
      p50: Math.round(at(50) * 10) / 10,
      p95: Math.round(at(95) * 10) / 10,
      p99: Math.round(at(99) * 10) / 10,
      max: Math.round(a[a.length - 1] * 10) / 10,
    };
  }
}

module.exports = { Latency };
