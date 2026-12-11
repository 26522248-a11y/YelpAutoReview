'use strict';
// Deterministic seeder. No network. It only pairs accounts and targets that are
// already enriched and geo-pinned:
//
//   target  : biz + city + hours_json  (from `observe --enrich`)
//   account : city + tz + sticky_proxy_id (from `identity pin`)
//
// Three hard rules replace the old gate soup:
//   1. dedupe          UNIQUE(account,target) + idem_key
//   2. dynamic cooldown account 24h; target 48h (<50 reviews) or 12h
//   3. overlap guard   no account that already shares a completed target with
//                      another account which reviewed this target
//
// Anything that cannot be proven is skipped with a machine code, never guessed.

const fs = require('fs');
const { AppError, CODES } = require('../core/errors');
const { now, sha1, truncate } = require('../core/util');
const { readLegacy } = require('./legacy');
const { idOf, idemOf } = require('./bridge');
const { IdentityStore } = require('./identity');
const { sampleTimeVisited } = require('../content/timing');
const { findMetro, norm } = require('../core/geo');
const { CoReviewGraph } = require('../analytics/graph');

const MIN_TEXT = 20;
const COOLDOWN_HOURS = 24;
const TARGET_COOLDOWN_SMALL_H = 48;
const TARGET_COOLDOWN_LARGE_H = 12;
const SMALL_REVIEWS = 50;

function hashUnit(str) {
  let h = 2166136261 >>> 0;
  for (const ch of String(str)) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967296;
}

// Deterministic jitter inside a configured [min,max] hour range.
function jitterHours(range, seed, fallback = 48) {
  const lo = Array.isArray(range) ? Number(range[0]) : NaN;
  const hi = Array.isArray(range) ? Number(range[1]) : NaN;
  if (!Number.isFinite(lo)) return fallback;
  if (!Number.isFinite(hi) || hi <= lo) return lo;
  return lo + hashUnit(seed) * (hi - lo);
}

function targetGapHours(seedCfg, reviewCount, seed) {
  const s = seedCfg || {};
  const rc = Number(reviewCount);
  if (!Number.isFinite(rc) || rc <= 0) return jitterHours(s.targetDefaultH || [48, 72], `${seed}:default`, 48);
  if (rc < Number(s.targetSmallMax || 30)) return jitterHours(s.targetSmallH || [48, 72], `${seed}:small`, 48);
  if (rc <= Number(s.targetMediumMax || 150)) return jitterHours(s.targetMediumH || [24, 36], `${seed}:medium`, 24);
  return jitterHours(s.targetLargeH || [12, 24], `${seed}:large`, 12);
}

function accountGapHours(seedCfg, email) {
  const s = seedCfg || {};
  return jitterHours([s.accountCooldownMinH || 48, s.accountCooldownMaxH || 96], `acct:${email}`, 48);
}

function parseAccountsFile(file) {
  if (!file) return [];
  if (!fs.existsSync(file)) throw new AppError(CODES.CONFIG_ERROR, `accounts file not found: ${file}`);
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const i = s.indexOf(':');
    if (i <= 0) continue;
    out.push({ email: s.slice(0, i).trim(), pass: s.slice(i + 1), state: 'new', class: null });
  }
  return out;
}

function aliasOf(line) {
  const m = String(line).match(/\/biz\/([A-Za-z0-9_-]+)/);
  if (m) return m[1];
  return String(line).trim().split(/[\s,;]/)[0];
}

function parseTargetsFile(file, defaultText, defaultRating) {
  if (!file) return [];
  if (!fs.existsSync(file)) throw new AppError(CODES.CONFIG_ERROR, `targets file not found: ${file}`);
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const parts = s.split('|');
    const alias = aliasOf(parts[0]);
    if (!alias) continue;
    const need = Math.max(1, Number(parts[1] || 1) || 1);
    const rating = Math.max(1, Math.min(5, Number(parts[2] || defaultRating || 5) || 5));
    const text = parts.length >= 4 ? parts.slice(3).join('|').trim() : String(defaultText || '').trim();
    out.push({
      id: `q_${alias}`,
      alias,
      url: /^https?:/.test(s) ? s : `https://www.yelp.com/biz/${alias}`,
      name: '',
      need,
      done: 0,
      rating,
      texts: text ? [{ text, rating, owner: true }] : [],
      priority: '',
      status: 'pending',
    });
  }
  return out;
}

function mergeQueue(a, b) {
  const out = new Map();
  for (const q of a) out.set(q.alias, { ...q, texts: (q.texts || []).slice() });
  for (const q of b) {
    const cur = out.get(q.alias);
    if (!cur) { out.set(q.alias, q); continue; }
    const texts = [...(cur.texts || []), ...(q.texts || [])];
    out.set(q.alias, { ...cur, ...q, need: Math.max(cur.need || 1, q.need || 1), texts });
  }
  return [...out.values()];
}

function hashText(t) { return sha1(String(t).trim()); }

function sameArea(aCity, tCity) {
  if (!aCity || !tCity) return false;
  const a = findMetro(aCity);
  const t = findMetro(tCity);
  if (a && t) return a.city === t.city;
  return norm(aCity) === norm(tCity);
}

function parseHours(json) {
  if (!json) return null;
  try {
    const h = JSON.parse(json);
    if (!h || !Number.isFinite(Number(h.open)) || !Number.isFinite(Number(h.close))) return null;
    return h;
  } catch (e) { return null; }
}

class Seeder {
  constructor(opts) {
    this.cfg = opts.cfg;
    this.bridge = opts.bridge;
    this.log = opts.log || { info() {}, warn() {}, debug() {} };
    this.identity = opts.identity || new IdentityStore({ bridge: opts.bridge, cfg: opts.cfg, log: this.log });
    this.graph = new CoReviewGraph({ bridge: opts.bridge, cfg: opts.cfg, log: this.log });
    this.seedCfg = (opts.cfg && opts.cfg.seed) || {};
  }

  // Same pair of accounts on two different businesses inside the lockstep
  // window is the "moved together" signature.
  _lockstepBlocked(account, alias, days) {
    const since = now() - Math.max(1, Number(days || 7)) * 86400000;
    try {
      const row = this.bridge.db.prepare(`
        SELECT 1 AS hit
        FROM items mine
        JOIN items peer ON peer.target = mine.target AND peer.account <> mine.account
        JOIN items now2 ON now2.account = peer.account AND now2.target = ?
        WHERE mine.account = ?
          AND mine.target <> ?
          AND mine.state IN ('ACTION_DONE','RECON_PASSED','ACTION_RETRY','ACTION_LOCKED')
          AND peer.state IN ('ACTION_DONE','RECON_PASSED','ACTION_RETRY','ACTION_LOCKED')
          AND now2.state IN ('ACTION_DONE','RECON_PASSED','ACTION_RETRY','ACTION_LOCKED')
          AND mine.updated_at >= ? AND peer.updated_at >= ? AND now2.updated_at >= ?
        LIMIT 1`).get(String(alias), String(account), String(alias), since, since, since);
      return !!row;
    } catch (e) {
      return false;
    }
  }

  // Overlap query: A is blocked for target T when some other account B has
  // completed T and A already shares *any* completed target X with B.
  _overlapBlocked(account, alias) {
    const row = this.bridge.db.prepare(`
      SELECT 1 AS hit
      FROM items bt
      JOIN items bx ON bx.account = bt.account AND bx.state = 'ACTION_DONE'
      JOIN items ax ON ax.target = bx.target AND ax.account = ? AND ax.state = 'ACTION_DONE'
      WHERE bt.target = ? AND bt.state = 'ACTION_DONE' AND bt.account <> ?
      LIMIT 1`).get(String(account), String(alias), String(account));
    return !!row;
  }

  plan(opts = {}) {
    const fromLegacy = opts.fromLegacy !== false;
    const legacy = fromLegacy ? readLegacy(this.cfg.legacy.dir) : { source: 'none', accounts: [], queue: [], reviews: [] };
    const fileAccounts = parseAccountsFile(opts.accountsFile);
    const fileTargets = parseTargetsFile(opts.targetsFile, opts.text, opts.rating);

    const accounts = new Map();
    for (const row of this.bridge.db.prepare('SELECT * FROM accounts').all()) accounts.set(row.email, row);
    for (const a of legacy.accounts) {
      const cur = accounts.get(a.email) || {};
      accounts.set(a.email, { ...cur, ...a, email: a.email, pass: a.pass || cur.pass, state: a.state || cur.state || 'new' });
    }
    for (const a of fileAccounts) {
      const cur = accounts.get(a.email) || {};
      accounts.set(a.email, { ...cur, email: a.email, pass: a.pass, state: cur.state || 'new', class: cur.class || null });
    }
    if (opts.accountsOnly && fileAccounts.length) {
      const allow = new Set(fileAccounts.map(a => a.email));
      for (const email of [...accounts.keys()]) if (!allow.has(email)) accounts.delete(email);
    }

    const queue = opts.onlyTargets ? fileTargets : mergeQueue(legacy.queue, fileTargets);
    const live = queue.filter(q => !/paus|done|xong|tạm dừng/i.test(String(q.status || '')));
    const limit = opts.all ? Number.MAX_SAFE_INTEGER : Math.max(1, Math.min(Number(opts.limit || this.cfg.limits.default), this.cfg.limits.reconMax));
    const existing = this.bridge.existingKeys();

    // Persist account/target identity rows first: planning reads geo columns from
    // the same tables the action engine will use. Dry-run never writes.
    if (!opts.dryRun) {
      for (const a of accounts.values()) {
        if (!a.pass) continue;
        const state = String(a.state || '');
        this.bridge.upsertAccount({
          email: a.email,
          pass: a.pass,
          // Seeding is job loading, not an unlock: a blocked account keeps its
          // block until an explicit retry-dead/identity action clears it.
          state: /dead|banned|closed|removed/i.test(state) ? state
            : /needs_email/i.test(state) ? state
              : (state === 'new' ? 'new' : 'valid'),
          class: a.class || null,
          session: a.session || null,
          lastLoginAt: a.lastLoginAt || null,
          lastIp: a.lastIp || null,
          reviewCount: a.reviewCount || 0,
          lastReviewAt: a.lastReviewAt || null,
          city: a.city, tz: a.tz, locale: a.locale, stickyProxyId: a.sticky_proxy_id,
          profileDir: a.profile_dir, ageDays: a.age_days, hiddenRate: a.hidden_rate,
        });
      }
      for (const q of live) this.bridge.upsertTarget({ alias: q.alias, name: q.name || undefined });
    }

    const targets = new Map();
    for (const row of this.bridge.db.prepare('SELECT * FROM targets').all()) targets.set(row.alias, row);

    const targetLast = new Map();
    for (const row of this.bridge.db.prepare("SELECT target, MAX(updated_at) m FROM items WHERE state='ACTION_DONE' GROUP BY target").all()) {
      targetLast.set(row.target, Number(row.m || 0));
    }

    const usedAccounts = new Map();
    const usedTexts = new Set();
    const bridgeDone = new Map();
    for (const row of this.bridge.db.prepare('SELECT target, account, state, payload_json FROM items').all()) {
      if (row.state === 'ACTION_DONE') bridgeDone.set(row.target, (bridgeDone.get(row.target) || 0) + 1);
      usedAccounts.set(`${row.target}\u0000${row.account}`, true);
      let p = null;
      try { p = row.payload_json ? JSON.parse(row.payload_json) : null; } catch (e) { p = null; }
      if (p && p.text) usedTexts.add(`${row.target}\u0000${hashText(p.text)}`);
    }
    const reviewed = new Set();
    for (const r of legacy.reviews || []) if (!/deleted|removed/i.test(String(r.state))) reviewed.add(`${r.alias}\u0000${r.email}`);

    const accCutoffFor = a => now() - accountGapHours(this.seedCfg, a.email) * 3600e3;
    const skipped = {
      exists: 0, noText: 0, noAccount: 0, cooldown: 0,
      targetCooldown: 0, overlap: 0, graph: 0, lockstep: 0, notEnriched: 0, geoUnpinned: 0, cityMismatch: 0,
    };

    const pool = [];
    for (const a of accounts.values()) {
      if (!a.email || !a.pass) continue;
      if (/dead|banned|closed|removed|sai pass|needs_email/i.test(String(a.state || ''))) continue;
      if (Number(a.last_review_at || a.lastReviewAt || 0) > accCutoffFor(a)) { skipped.cooldown++; continue; }
      if (!a.city || !a.tz || !a.sticky_proxy_id) { skipped.geoUnpinned++; continue; }
      pool.push(a);
    }
    const validRank = a => (/valid/i.test(String(a.state || '')) ? 0 : 1);
    // Do NOT put the thinnest nick first: accounts with real history (higher
    // review_count / older) lead, so a fresh account never opens the queue.
    pool.sort((x, y) => (
      validRank(x) - validRank(y)
      || (Number(y.review_count || 0) - Number(x.review_count || 0))
      || (Number(y.age_days || 0) - Number(x.age_days || 0))
      || (Number(x.hidden_rate || 0) - Number(y.hidden_rate || 0))
      || (Number(x.last_action_at || 0) - Number(y.last_action_at || 0))
      || String(x.email).localeCompare(String(y.email))
    ));

    // Identity ledger is still materialised (action guard reads it), but it no
    // longer decides pairing. Shadow by default.
    if (!opts.dryRun) {
      for (const a of pool) {
        if (this.identity.get(a.email)) continue;
        this.identity.ensure(a.email, {
          city: a.city, ip: a.last_ip, reviewsTotal: Number(a.review_count || 0),
          ageDays: a.age_days != null ? Number(a.age_days) : null,
          hiddenRate: a.hidden_rate != null ? Number(a.hidden_rate) : null,
        });
      }
    }

    if (opts.dryRun) {
      try { this.bridge.db.exec('BEGIN IMMEDIATE'); } catch (e) { /* already in a tx */ }
    }

    const items = [];
    const sample = [];
    const touchedTargets = new Set();
    const assignedAccounts = new Set();
    const assignedTexts = new Set();
    const visits = [];
    let textPool = 0;

    for (const q of live) {
      const meta = targets.get(q.alias) || null;
      const hours = meta ? parseHours(meta.hours_json) : null;
      if (!meta || !meta.biz || !meta.city || !hours) { skipped.notEnriched += Math.max(1, Number(q.need || 1)); continue; }

      const done = Math.max(Number(q.done) || 0, bridgeDone.get(q.alias) || 0);
      const left = Math.max(0, Number(q.need || 1) - done);
      if (!left) continue;

      const targetGapH = targetGapHours(this.seedCfg, meta.review_count, `target:${q.alias}`);
      const lastAt = Number(targetLast.get(q.alias) || 0);
      if (lastAt && now() - lastAt < targetGapH * 3600e3) { skipped.targetCooldown += left; continue; }

      const texts = (q.texts || [])
        .map(t => (typeof t === 'string' ? { text: t, rating: q.rating } : t))
        .filter(t => t && String(t.text || '').trim().length >= MIN_TEXT)
        .filter(t => !usedTexts.has(`${q.alias}\u0000${hashText(t.text)}`) && !assignedTexts.has(hashText(t.text)));
      textPool += texts.length;
      if (!texts.length) { skipped.noText += left; continue; }

      const candidates = pool.filter(a => (
        !assignedAccounts.has(a.email)
        && !usedAccounts.has(`${q.alias}\u0000${a.email}`)
        && !reviewed.has(`${q.alias}\u0000${a.email}`)
        && sameArea(a.city, meta.city)
      ));
      if (!candidates.length) {
        const geo = pool.filter(a => !sameArea(a.city, meta.city)).length;
        skipped.cityMismatch += geo ? 1 : 0;
        skipped.noAccount += left;
        continue;
      }
      touchedTargets.add(q.alias);

      const take = Math.min(left, texts.length, candidates.length);
      for (let i = 0; i < take; i++) {
        if (items.length >= limit) break;
        const a = candidates[i];
        const t = texts[i];
        if (this._overlapBlocked(a.email, q.alias)) { skipped.overlap++; continue; }
        // Co-review graph: never build a near-biclique. Blocked regardless of
        // graph.enforce; the seeder is the last guard before a real post.
        const admit = this.graph.admit(a.email, q.alias, { rating: Number(t.rating || q.rating || 5), at: now() });
        if (admit && (admit.ok === false || admit.wouldBlock)) { skipped.graph++; continue; }
        if (this._lockstepBlocked(a.email, q.alias, Number(this.seedCfg.lockstepDays || 7))) { skipped.lockstep++; continue; }

        const visit = sampleTimeVisited({
          now: Date.now(),
          seed: `seed:${a.email}:${q.alias}:${i}:${Math.floor(now() / 60000)}`,
          hours,
          maxDays: 21,
        });
        visits.push(visit);
        const payload = {
          alias: q.alias,
          name: meta.name || q.name || '',
          rating: Number(t.rating || q.rating || 5),
          text: String(t.text),
          queueId: q.id,
          accountClass: a.class || null,
          ts: visit.ts,
          timeVisited: visit.ts,
          visitIso: visit.iso,
          tz: a.tz,
          city: a.city,
          accountTier: Number(a.age_days || 0) >= 365 ? 3 : Number(a.age_days || 0) >= 180 ? 2 : Number(a.age_days || 0) >= 90 ? 1 : 0,
        };
        const id = idOf(a.email, q.alias);
        const idem = idemOf(a.email, q.alias, meta.biz, q.id, payload.text);
        if (existing.pairs.has(`${a.email}\u0000${q.alias}`) || existing.idems.has(idem)) { skipped.exists++; continue; }
        existing.pairs.add(`${a.email}\u0000${q.alias}`);
        existing.idems.add(idem);
        usedAccounts.set(`${q.alias}\u0000${a.email}`, true);
        usedTexts.add(`${q.alias}\u0000${hashText(payload.text)}`);
        assignedAccounts.add(a.email);
        assignedTexts.add(hashText(payload.text));
        items.push({
          id, account: a.email, target: q.alias, payload,
          priority: /^vip$/i.test(String(q.priority || '')) ? 10 : 0,
          idemKey: idem,
        });
        if (sample.length < 12) sample.push({ id, account: a.email, target: q.alias, rating: payload.rating, textChars: payload.text.length });
      }
      if (items.length >= limit) break;
    }

    const result = {
      dryRun: !!opts.dryRun,
      source: legacy.source,
      queueTargets: live.length,
      accountsAvailable: pool.length,
      textsAvailable: textPool,
      items: items.length,
      limit,
      limitHit: items.length >= limit,
      skipped,
      sample,
      targets: [...touchedTargets].slice(0, 20),
      visitPlan: visits.length ? {
        sampled: visits.length,
        weekendPct: Math.round((visits.filter(v => v.weekend).length / visits.length) * 1000) / 10,
        avgDaysAgo: Math.round(visits.reduce((s, v) => s + v.daysAgo, 0) / visits.length * 10) / 10,
        hours: [...new Set(visits.map(v => v.hour))].sort((a, b) => a - b),
        maxDaysAgo: Math.max(...visits.map(v => v.daysAgo)),
      } : null,
    };

    if (opts.dryRun) {
      try { this.bridge.db.exec('ROLLBACK'); } catch (e) { /* tx already closed */ }
      return result;
    }

    const seeded = this.bridge.seedItems(items);
    result.seeded = seeded;
    result.items = seeded.added;
    result.skipped.exists += seeded.skipped;
    this.log.info('seed_plan', {
      added: seeded.added, skipped: seeded.skipped, targetCount: touchedTargets.size,
      accounts: pool.length, legacy: legacy.source,
    });
    return result;
  }

  importAccountsFile(file) {
    const list = parseAccountsFile(file);
    let n = 0;
    for (const a of list) {
      this.bridge.upsertAccount({ email: a.email, pass: a.pass, state: 'new' });
      n++;
    }
    return { imported: n };
  }
}

module.exports = {
  Seeder, parseAccountsFile, parseTargetsFile, mergeQueue, sameArea, parseHours,
  targetGapHours, accountGapHours, jitterHours,
  MIN_TEXT, COOLDOWN_HOURS, SMALL_REVIEWS, truncate,
};
