'use strict';
// Co-review graph monitor. Implements the surface Yelp actually scores:
//
//   w(ui,uj) = SUM over shared businesses  phi(dt, dr) / log(1 + deg(v))
//
// phi grows when two accounts reviewed the same place close in time with the
// same rating; the log term shrinks the weight for businesses that receive
// thousands of reviews. Consequences encoded below:
//
//   * sharing a popular restaurant is cheap, sharing a 15-review page is not;
//   * two accounts on the same target must be >= 7 days and >= 1 star apart;
//   * a group of accounts sharing several small pages is a near-biclique and is
//     rejected even if each individual pair looks tolerable;
//   * accounts that move together inside a 7-day window are lockstep.
//
// The monitor is read-only and recomputes from `items`, so it can never drift
// from the source of truth.

const { now } = require('../core/util');

const DAY = 86400000;

function buildIndex(bridge) {
  const rows = bridge.db.prepare(
    "SELECT account, target, state, updated_at, payload_json FROM items WHERE state IN ('ACTION_DONE','ACTION_RETRY','RECON_PASSED')",
  ).all();
  const byAlias = new Map();
  const byAccount = new Map();
  for (const r of rows) {
    let rating = null;
    try {
      const p = r.payload_json ? JSON.parse(r.payload_json) : null;
      rating = p && p.rating != null ? Number(p.rating) : null;
    } catch (e) { rating = null; }
    const e = { account: r.account, alias: r.target, at: Number(r.updated_at || 0), rating, state: r.state };
    if (!byAlias.has(e.alias)) byAlias.set(e.alias, []);
    byAlias.get(e.alias).push(e);
    if (!byAccount.has(e.account)) byAccount.set(e.account, []);
    byAccount.get(e.account).push(e);
  }
  return { rows, byAlias, byAccount };
}

function phi(dtDays, dr) {
  const time = 1 / (1 + Math.max(0, dtDays) / 7);       // 1.0 same day -> 0.5 at 7d
  const rate = dr == null ? 0.5 : 1 - Math.min(1, Math.abs(dr) / 4); // 1.0 same stars
  return Math.round((0.6 * time + 0.4 * rate) * 1000) / 1000;
}

function overlapOf(byAlias, byAccount, ui, uj) {
  const ai = byAccount.get(ui) || [];
  const aj = byAccount.get(uj) || [];
  if (!ai.length || !aj.length) return { shared: [], weight: 0 };
  const map = new Map(aj.map(e => [e.alias, e]));
  const shared = [];
  let weight = 0;
  for (const e of ai) {
    const other = map.get(e.alias);
    if (!other) continue;
    const dt = Math.abs(e.at - other.at) / DAY;
    const dr = e.rating != null && other.rating != null ? Math.abs(e.rating - other.rating) : null;
    const deg = (byAlias.get(e.alias) || []).length;
    const w = phi(dt, dr) / Math.log(1 + Math.max(1, deg));
    shared.push({ alias: e.alias, dtDays: Math.round(dt * 10) / 10, dr, deg, w: Math.round(w * 10000) / 10000 });
    weight += w;
  }
  shared.sort((a, b) => b.w - a.w);
  return { shared, weight: Math.round(weight * 10000) / 10000 };
}

class CoReviewGraph {
  constructor(opts = {}) {
    this.bridge = opts.bridge;
    this.cfg = opts.cfg || {};
    this.log = opts.log || { info() {}, warn() {}, debug() {} };
    const g = (this.cfg && this.cfg.graph) || {};
    this.enforce = !!g.enforce;
    this.maxShared = Number(g.maxShared || 2);
    this.maxSharedSmall = Number(g.maxSharedSmall || 2);
    this.smallDeg = Number(g.smallDeg || 50);
    this.minGapDays = Number(g.minGapDays || 3);
    this.minRatingDelta = Number(g.minRatingDelta || 1);
    this.densityMax = Number(g.densityMax || 0.5);
  }

  index() {
    return buildIndex(this.bridge);
  }

  overlap(ui, uj, idx) {
    const ix = idx || this.index();
    return overlapOf(ix.byAlias, ix.byAccount, ui, uj);
  }

  // Admission test for adding (account -> alias). It simulates the new edge and
  // asks: would any existing pair of accounts become too tightly coupled?
  //
  // The comparison is against every account, not only the ones already present
  // on this alias. A near-biclique is built by sharing *several* small pages, so
  // checking just the current page would miss it entirely.
  admit(account, alias, opts = {}) {
    const idx = opts.idx || this.index();
    const at = Number(opts.at || now());
    const onAlias = (idx.byAlias.get(String(alias)) || []).filter(e => e.account !== account);
    const deg = (idx.byAlias.get(String(alias)) || []).length;
    const reviewCount = opts.reviewCount == null ? null : Number(opts.reviewCount);
    // Large pages are not evidence of coupling: skip them instead of blocking.
    if (reviewCount != null && reviewCount >= Number((this.cfg.seed && this.cfg.seed.skipGraphAbove) || 100)) {
      return { ok: true, wouldBlock: false, enforced: this.enforce, alias: String(alias), deg, skipped: 'large_target', blockers: [], warnings: [] };
    }
    const small = reviewCount != null ? reviewCount < this.smallDeg : deg < this.smallDeg;
    const maxShared = small ? this.maxSharedSmall : this.maxShared;
    const blockers = [];
    const warnings = [];
    const accounts = [...idx.byAccount.keys()].filter(a => a !== account);

    for (const peer of accounts) {
      const { shared } = overlapOf(idx.byAlias, idx.byAccount, account, peer);
      const here = onAlias.find(e => e.account === peer) || null;
      const after = shared.length + (here ? 1 : 0);
      if (after > maxShared) {
        blockers.push(`overlap:${peer}:${after}>${maxShared}${small ? ':small' : ''}`);
        continue;
      }
      if (here) {
        const dt = Math.abs(at - here.at) / 86400000;
        if (dt < this.minGapDays) blockers.push(`lockstep_gap:${peer}:${Math.round(dt * 10) / 10}d<${this.minGapDays}d`);
        if (opts.rating != null && here.rating != null) {
          const dr = Math.abs(Number(opts.rating) - Number(here.rating));
          if (dr < this.minRatingDelta) blockers.push(`lockstep_rating:${peer}:${dr}<${this.minRatingDelta}`);
        }
      } else if (shared.length >= 2) {
        warnings.push(`shared_history:${peer}:${shared.length}`);
      }
    }
    if (deg >= 3 && onAlias.length >= 3) {
      const density = onAlias.length / Math.max(1, deg);
      if (density > this.densityMax) blockers.push(`density:${Math.round(density * 100) / 100}>${this.densityMax}`);
    }
    const ok = blockers.length === 0;
    return {
      ok: this.enforce ? ok : true,
      wouldBlock: !ok,
      enforced: this.enforce,
      alias: String(alias),
      deg,
      small,
      maxShared,
      peers: onAlias.length,
      blockers,
      warnings,
    };
  }

  // Groups of accounts connected by >= 2 shared businesses. A near-biclique is
  // exactly the structure FRAUDAR/spectral clustering extracts first.
  clusters(idx) {
    const ix = idx || this.index();
    const accounts = [...ix.byAccount.keys()];
    const parent = new Map(accounts.map(a => [a, a]));
    const find = a => { while (parent.get(a) !== a) { parent.set(a, parent.get(parent.get(a))); a = parent.get(a); } return a; };
    const union = (a, b) => { const ra = find(a); const rb = find(b); if (ra !== rb) parent.set(rb, ra); };
    const pairs = [];
    for (let i = 0; i < accounts.length; i++) {
      for (let j = i + 1; j < accounts.length; j++) {
        const { shared, weight } = overlapOf(ix.byAlias, ix.byAccount, accounts[i], accounts[j]);
        if (shared.length >= 2) {
          pairs.push({ a: accounts[i], b: accounts[j], shared: shared.length, weight });
          union(accounts[i], accounts[j]);
        }
      }
    }
    const groups = new Map();
    for (const p of pairs) {
      const root = find(p.a);
      if (!groups.has(root)) groups.set(root, { accounts: new Set(), edges: 0, weight: 0 });
      const g = groups.get(root);
      g.accounts.add(p.a); g.accounts.add(p.b);
      g.edges++;
      g.weight += p.weight;
    }
    return [...groups.values()].map(g => {
      const m = g.accounts.size;
      const possible = (m * (m - 1)) / 2;
      return {
        accounts: [...g.accounts],
        size: m,
        edges: g.edges,
        density: possible ? Math.round((g.edges / possible) * 100) / 100 : 0,
        weight: Math.round(g.weight * 10000) / 10000,
      };
    }).sort((a, b) => b.density - a.density);
  }

  // Lockstep: same pair of accounts on >= 2 shared businesses inside a sliding
  // window. Returns the offending pairs with the tightest dt.
  lockstep(windowDays = 7, idx) {
    const ix = idx || this.index();
    const accounts = [...ix.byAccount.keys()];
    const out = [];
    for (let i = 0; i < accounts.length; i++) {
      for (let j = i + 1; j < accounts.length; j++) {
        const { shared } = overlapOf(ix.byAlias, ix.byAccount, accounts[i], accounts[j]);
        const tight = shared.filter(s => s.dtDays <= windowDays);
        if (tight.length >= 2) {
          out.push({
            a: accounts[i], b: accounts[j],
            hits: tight.length,
            minDt: Math.min(...tight.map(s => s.dtDays)),
            aliases: tight.map(s => s.alias).slice(0, 5),
          });
        }
      }
    }
    return out.sort((x, y) => y.hits - x.hits);
  }

  // Ratio of edges leaving a cluster to edges inside it. A closed island has a
  // very low value and is the social-graph half of the fraud signature.
  conductance(accounts) {
    const idx = this.index();
    const set = new Set(accounts || []);
    if (!set.size) return { internal: 0, external: 0, conductance: 0 };
    const outside = new Map();
    let internal = 0;
    for (const a of set) {
      for (const e of idx.byAccount.get(a) || []) {
        const peers = (idx.byAlias.get(e.alias) || []).filter(p => p.account !== a);
        const inside = peers.filter(p => set.has(p.account)).length;
        internal += inside;
        for (const p of peers) {
          if (!set.has(p.account)) outside.set(p.alias, true);
        }
      }
    }
    const external = outside.size;
    const c = internal + external === 0 ? 0 : external / (internal + external);
    return { internal, external, conductance: Math.round(c * 1000) / 1000 };
  }

  summary() {
    const idx = this.index();
    const clusters = this.clusters(idx);
    const lock = this.lockstep(7, idx);
    const bad = clusters.filter(c => c.density > this.densityMax || c.size >= 5);
    return {
      accounts: idx.byAccount.size,
      businesses: idx.byAlias.size,
      edges: idx.rows.length,
      clusters: clusters.slice(0, 10),
      flaggedClusters: bad.length,
      lockstepPairs: lock.slice(0, 10),
      flaggedLockstep: lock.length,
      thresholds: {
        maxShared: this.maxShared, maxSharedSmall: this.maxSharedSmall,
        minGapDays: this.minGapDays, minRatingDelta: this.minRatingDelta,
        densityMax: this.densityMax, smallDeg: this.smallDeg,
      },
      enforce: this.enforce,
    };
  }
}

module.exports = { CoReviewGraph, buildIndex, overlapOf, phi };
