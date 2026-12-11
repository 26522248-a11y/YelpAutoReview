'use strict';
// Deterministic seeder. No network. It only pairs accounts and targets that are
// already enriched and geo-pinned:
//
//   target  : biz + city + hours_json  (from `observe --enrich`)
//   account : city + tz + sticky_proxy_id (from `identity pin`)
//
// Three hard rules replace the old gate soup:
//   1. dedupe          UNIQUE(account,target) + idem_key
//   2. dynamic cooldown shared policy (core/policy): account 48-96h, target
//                      48-72h / 24-36h / 12-24h by review_count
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
const policy = require('../core/policy');
const { CoReviewGraph } = require('../analytics/graph');

const { MIN_TEXT, sameArea, parseHours, jitterHours, targetGapHours, accountGapHours } = policy;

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

// One-line job: `--alias A --text B` builds the same queue row a targets file
// would, so a single review no longer needs a temporary file.
function inlineTarget(alias, text, rating) {
  const r = Math.max(1, Math.min(5, Number(rating) || 5));
  return {
    id: `q_${alias}`,
    alias,
    url: `https://www.yelp.com/biz/${alias}`,
    name: '',
    need: 1,
    done: 0,
    rating: r,
    texts: text ? [{ text: String(text), rating: r, owner: true }] : [],
    priority: '',
    status: 'pending',
  };
}

class Seeder {
  constructor(opts) {
    this.cfg = opts.cfg;
    this.bridge = opts.bridge;
    this.log = opts.log || { info() {}, warn() {}, debug() {} };
    this.identity = opts.identity || new IdentityStore({ bridge: opts.bridge, cfg: opts.cfg, log: this.log });
    this.graph = new CoReviewGraph({ bridge: opts.bridge, cfg: opts.cfg, log: this.log });
    this.seedCfg = (opts.cfg && opts.cfg.seed) || {};
    this.observer = opts.observer || null;
  }

  // Lazy enrich: a seed run may fetch a target that is missing or incomplete so
  // the operator does not have to remember a separate `observe --enrich` step.
  // Network failures never throw here; they are returned so the CLI can print a
  // precise reason. `--no-auto-enrich` and `--offline` disable this entirely.
  async autoEnrich(opts = {}) {
    const result = { checked: 0, enriched: 0, rows: [] };
    if (!this.observer || opts.autoEnrich === false || opts.offline) return result;
    const aliases = new Set(opts.aliases || []);
    for (const q of (opts.targets || [])) if (q && q.alias) aliases.add(q.alias);
    for (const alias of aliases) {
      const row = this.bridge.getTarget(alias);
      if (row && row.biz && row.city && row.hours_json) continue;
      result.checked++;
      try {
        const out = await this.observer.enrichTarget(alias);
        result.rows.push({ alias, complete: !!(out && out.complete), error: (out && out.error) || null, source: (out && out.source) || null });
        if (out && out.complete) result.enriched++;
      } catch (e) {
        result.rows.push({ alias, complete: false, error: String((e && e.message) || e).slice(0, 160) });
      }
    }
    return result;
  }

  // Cross-metro budget: one completed out-of-metro review per account. Unknown
  // account state counts as used so an unprovable geo can never go cross.
  _crossMetroDone(email) {
    const acc = this.bridge.getAccount(email);
    const home = policy.metroState(acc && acc.city);
    if (!home) return 1;
    try {
      const rows = this.bridge.db.prepare(
        "SELECT t.city AS city FROM items i JOIN targets t ON t.alias=i.target WHERE i.account=? AND i.state='ACTION_DONE'",
      ).all(String(email));
      return rows.filter(r => { const st = policy.metroState(r.city); return st && st !== home; }).length;
    } catch (e) { return 1; }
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
    const inline = Array.isArray(opts.inlineTargets) ? opts.inlineTargets : [];
    const fileTargets = inline.length
      ? [...parseTargetsFile(opts.targetsFile, opts.text, opts.rating), ...inline]
      : parseTargetsFile(opts.targetsFile, opts.text, opts.rating);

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

    const skipped = {
      exists: 0, noText: 0, noAccount: 0, cooldown: 0,
      targetCooldown: 0, overlap: 0, graph: 0, lockstep: 0, notEnriched: 0, geoUnpinned: 0, cityMismatch: 0,
    };

    const pool = [];
    for (const a of accounts.values()) {
      if (!a.email || !a.pass) continue;
      if (policy.BLOCKED_STATE.test(String(a.state || ''))) continue;
      // Same cooldown function the action engine calls; no second threshold.
      if (policy.accountCooldownWait({ cfg: this.cfg, account: a, nowMs: now(), bridge: this.bridge }) > 0) { skipped.cooldown++; continue; }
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
    let textPool = 0;

    const allowCross = this.seedCfg.allowCrossMetro !== false;
    const crossDone = new Map();
    for (const a of pool) crossDone.set(a.email, this._crossMetroDone(a.email));

    for (const q of live) {
      const meta = targets.get(q.alias) || null;
      if (!meta || !meta.biz) { skipped.notEnriched += Math.max(1, Number(q.need || 1)); continue; }

      const done = Math.max(Number(q.done) || 0, bridgeDone.get(q.alias) || 0);
      const left = Math.max(0, Number(q.need || 1) - done);
      if (!left) continue;

      // Same target cooldown function the action engine calls.
      if (policy.targetCooldownWait({ cfg: this.cfg, target: meta, alias: q.alias, nowMs: now() }) > 0) { skipped.targetCooldown += left; continue; }

      const texts = (q.texts || [])
        .map(t => (typeof t === 'string' ? { text: t, rating: q.rating } : t))
        .filter(t => t && policy.checkText(t.text).ok)
        .filter(t => !usedTexts.has(`${q.alias}\u0000${hashText(t.text)}`) && !assignedTexts.has(hashText(t.text)));
      textPool += texts.length;
      if (!texts.length) { skipped.noText += left; continue; }

      // Geo is a preference, not a wall: metro first, then same state, then
      // cross-metro. Cross-metro is allowed once per account when enabled; the
      // account keeps its own pinned IP/timezone, never the business city.
      const rankedCandidates = pool
        .filter(a => (
          !assignedAccounts.has(a.email)
          && !usedAccounts.has(`${q.alias}\u0000${a.email}`)
          && !reviewed.has(`${q.alias}\u0000${a.email}`)
        ))
        .map(a => {
          const rank = !meta.city ? 2 : (sameArea(a.city, meta.city) ? 0 : (policy.sameState(a.city, meta.city) ? 1 : 2));
          return { a, rank };
        })
        .filter(({ a, rank }) => rank < 2 || (allowCross && !assignedAccounts.has(a.email) && (crossDone.get(a.email) || 0) < 1))
        .sort((x, y) => x.rank - y.rank);
      if (!rankedCandidates.length) {
        if (!allowCross && pool.length) skipped.cityMismatch += 1;
        skipped.noAccount += left;
        continue;
      }
      touchedTargets.add(q.alias);

      const take = Math.min(left, texts.length, rankedCandidates.length);
      for (let i = 0; i < take; i++) {
        if (items.length >= limit) break;
        const { a, rank } = rankedCandidates[i];
        const t = texts[i];
        if (this._overlapBlocked(a.email, q.alias)) { skipped.overlap++; continue; }
        // Co-review graph: never build a near-biclique. Blocked regardless of
        // graph.enforce; large pages are skipped by the graph itself.
        const admit = this.graph.admit(a.email, q.alias, {
          rating: Number(t.rating || q.rating || 5), at: now(), reviewCount: Number(meta.review_count || 0),
        });
        if (admit && (admit.ok === false || admit.wouldBlock)) { skipped.graph++; continue; }
        if (this._lockstepBlocked(a.email, q.alias, Number(this.seedCfg.lockstepDays || 3))) { skipped.lockstep++; continue; }

        // timeVisited is sampled at action time, not here: an item may wait days
        // in cooldown/magic-link backoff and a frozen visit date ages badly.
        const softWarnings = [];
        if (rank === 2) softWarnings.push('cross_metro');
        if (!meta.city) softWarnings.push('missing_city');
        if (!parseHours(meta.hours_json)) softWarnings.push('missing_hours');
        const payload = {
          alias: q.alias,
          name: meta.name || q.name || '',
          rating: Number(t.rating || q.rating || 5),
          text: String(t.text),
          queueId: q.id,
          accountClass: a.class || null,
          tz: a.tz,
          city: a.city,
          softWarnings,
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
  Seeder, parseAccountsFile, parseTargetsFile, mergeQueue, inlineTarget, sameArea, parseHours,
  targetGapHours, accountGapHours, jitterHours,
  MIN_TEXT, truncate,
};
