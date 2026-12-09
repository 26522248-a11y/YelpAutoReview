'use strict';
// Deterministic sampling primitives for human-like pacing. Every stochastic
// decision in the pipeline (timeVisited, session length, review spacing) goes
// through here so a run can be reproduced from its seed and so tests never
// depend on Math.random.
//
// Why a seeded PRNG instead of Math.random: a review that cannot be replayed
// cannot be debugged. When a batch is quarantined we replay the exact draw and
// see whether the sampled value was plausible.

const crypto = require('crypto');

// mulberry32: 32-bit state, uniform enough for pacing decisions, ~1e-9 bias.
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seedOf(...parts) {
  const h = crypto.createHash('sha1').update(parts.filter(x => x != null).join('\u0000')).digest();
  return h.readUInt32BE(0) ^ h.readUInt32BE(4);
}

class Sampler {
  constructor(seed) {
    this.seed = String(seed == null ? 'default' : seed);
    this.next = mulberry32(seedOf(this.seed));
    this.draws = 0;
  }

  float(min = 0, max = 1) {
    this.draws++;
    return min + this.next() * (max - min);
  }

  int(min, max) {
    const lo = Math.ceil(min);
    const hi = Math.floor(max);
    if (hi <= lo) return lo;
    return lo + Math.floor(this.next() * (hi - lo + 1));
  }

  chance(p) {
    return this.float() < p;
  }

  pick(list) {
    if (!Array.isArray(list) || !list.length) return null;
    return list[this.int(0, list.length - 1)];
  }

  weighted(entries) {
    // entries: [[value, weight], ...]
    const total = entries.reduce((s, e) => s + Math.max(0, Number(e[1]) || 0), 0);
    if (total <= 0) return entries.length ? entries[0][0] : null;
    let r = this.float(0, total);
    for (const [value, w] of entries) {
      r -= Math.max(0, Number(w) || 0);
      if (r <= 0) return value;
    }
    return entries[entries.length - 1][0];
  }

  // Box-Muller, clamped to +/- 3 sigma so one draw cannot produce an absurd
  // value that looks synthetic (e.g. a 40-day review delay from a 1-day mean).
  normal(mu = 0, sigma = 1) {
    const u1 = Math.max(1e-9, this.float());
    const u2 = this.float();
    const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    return mu + Math.max(-3, Math.min(3, z)) * sigma;
  }

  lognormal(mu, sigma) {
    return Math.exp(this.normal(mu, sigma));
  }
}

// Convenience for one-off draws where a stable object is not needed.
function sample(seed) {
  return new Sampler(seed);
}

// Named alias used by the seed/adapter contracts: every stochastic browser or
// metadata decision is reproducible from a single string.
function createSeededRng(seed) {
  return new Sampler(seed);
}

// Shannon entropy in bits over a list of discrete labels. Used to prove that a
// post-care calendar is not a fixed weekly cadence (target >= 3 bits for hours).
function entropyBits(values) {
  const list = (values || []).filter(v => v != null);
  if (!list.length) return 0;
  const counts = new Map();
  for (const v of list) counts.set(v, (counts.get(v) || 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / list.length;
    h -= p * Math.log2(p);
  }
  return Math.round(h * 1000) / 1000;
}

// Coefficient of variation: how far a series is from a machine-regular cadence.
function cv(values) {
  const list = (values || []).map(Number).filter(Number.isFinite);
  if (list.length < 2) return 0;
  const mean = list.reduce((a, b) => a + b, 0) / list.length;
  if (mean === 0) return 0;
  const variance = list.reduce((a, b) => a + (b - mean) ** 2, 0) / list.length;
  return Math.round((Math.sqrt(variance) / mean) * 1000) / 1000;
}

module.exports = { Sampler, sample, createSeededRng, mulberry32, seedOf, entropyBits, cv };
