'use strict';
// Deterministic seeder. No LLM, no network: it materializes work items from
// local accounts/targets and the legacy store. Idempotent by (account,target)
// and by content hash, so re-running never duplicates an action.

const fs = require('fs');
const path = require('path');
const { AppError, CODES } = require('../core/errors');
const { now, sha1, truncate } = require('../core/util');
const { readLegacy } = require('./legacy');
const { idOf, idemOf } = require('./bridge');

const MIN_TEXT = 20;
const COOLDOWN_HOURS = 24;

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

class Seeder {
  constructor(opts) {
    this.cfg = opts.cfg;
    this.bridge = opts.bridge;
    this.log = opts.log || { info() {}, warn() {}, debug() {} };
  }

  plan(opts = {}) {
    const fromLegacy = opts.fromLegacy !== false;
    const legacy = fromLegacy ? readLegacy(this.cfg.legacy.dir) : { source: 'none', accounts: [], queue: [], reviews: [] };
    const fileAccounts = parseAccountsFile(opts.accountsFile);
    const fileTargets = parseTargetsFile(opts.targetsFile, opts.text, opts.rating);

    const accounts = new Map();
    for (const a of legacy.accounts) accounts.set(a.email, a);
    for (const a of fileAccounts) {
      const cur = accounts.get(a.email) || {};
      accounts.set(a.email, { ...cur, email: a.email, pass: a.pass, state: cur.state || 'new', class: cur.class || null });
    }

    const queue = mergeQueue(legacy.queue, fileTargets);
    const live = queue.filter(q => !/paus|done|xong|tạm dừng/i.test(String(q.status || '')));

    const limit = opts.all ? Number.MAX_SAFE_INTEGER : Math.max(1, Math.min(Number(opts.limit || this.cfg.limits.default), this.cfg.limits.reconMax));
    const existing = this.bridge.existingKeys();

    // usage + history
    const bridgeDone = new Map();
    const usedAccounts = new Map();
    const usedTexts = new Set();
    for (const row of this.bridge.db.prepare('SELECT target, account, state, payload_json FROM items').all()) {
      if (row.state === 'ACTION_DONE') bridgeDone.set(row.target, (bridgeDone.get(row.target) || 0) + 1);
      usedAccounts.set(`${row.target}\u0000${row.account}`, true);
      let p = null;
      try { p = row.payload_json ? JSON.parse(row.payload_json) : null; } catch (e) { p = null; }
      if (p && p.text) usedTexts.add(`${row.target}\u0000${hashText(p.text)}`);
    }
    const reviewed = new Set();
    for (const r of legacy.reviews || []) if (!/deleted|removed/i.test(String(r.state))) reviewed.add(`${r.alias}\u0000${r.email}`);
    const usage = new Map();
    for (const row of this.bridge.db.prepare("SELECT account, COUNT(*) n FROM items WHERE state='ACTION_DONE' GROUP BY account").all()) {
      usage.set(row.account, Number(row.n));
    }

    const cutoff = now() - COOLDOWN_HOURS * 3600e3;
    const bridgeAccounts = new Map();
    for (const r of this.bridge.db.prepare('SELECT email,state,last_review_at FROM accounts').all()) {
      bridgeAccounts.set(r.email, { state: r.state, lastReviewAt: Number(r.last_review_at || 0) });
    }
    const pool = [...accounts.values()].filter(a => {
      if (!a.email || !a.pass) return false;
      if (/dead|banned|closed|removed|sai pass/i.test(String(a.state || ''))) return false;
      if (/needs_email/i.test(String(a.state || ''))) return false;
      if (Number(a.lastReviewAt || 0) > cutoff) return false;
      const live = bridgeAccounts.get(a.email);
      if (live) {
        if (/needs_email|dead|banned|closed|removed/i.test(String(live.state || ''))) return false;
        if (live.lastReviewAt > cutoff) return false;
      }
      return true;
    });
    pool.sort((a, b) => {
      const ua = usage.get(a.email) || 0;
      const ub = usage.get(b.email) || 0;
      if (ua !== ub) return ua - ub;
      const ra = /valid/i.test(String(a.state)) ? 0 : 1;
      const rb = /valid/i.test(String(b.state)) ? 0 : 1;
      if (ra !== rb) return ra - rb;
      return String(a.email).localeCompare(String(b.email));
    });

    const items = [];
    const sample = [];
    const skipped = { exists: 0, noText: 0, noAccount: 0, cooldown: 0 };
    const touchedTargets = new Set();
    const assignedAccounts = new Set();
    const assignedTexts = new Set();
    let textPool = 0;

    for (const q of live) {
      const done = Math.max(Number(q.done) || 0, bridgeDone.get(q.alias) || 0);
      let left = Math.max(0, Number(q.need || 1) - done);
      if (!left) continue;
      const texts = (q.texts || [])
        .map(t => (typeof t === 'string' ? { text: t, rating: q.rating } : t))
        .filter(t => t && String(t.text || '').trim().length >= MIN_TEXT)
        .filter(t => !usedTexts.has(`${q.alias}\u0000${hashText(t.text)}`) && !assignedTexts.has(hashText(t.text)));
      textPool += texts.length;
      if (!texts.length) { skipped.noText += left; continue; }
      if (q.alias) touchedTargets.add(q.alias);

      const candidates = pool.filter(a => !assignedAccounts.has(a.email) && !usedAccounts.has(`${q.alias}\u0000${a.email}`) && !reviewed.has(`${q.alias}\u0000${a.email}`));
      if (!candidates.length) { skipped.noAccount += left; continue; }

      const take = Math.min(left, texts.length, candidates.length);
      for (let i = 0; i < take; i++) {
        if (items.length >= limit) break;
        const a = candidates[i];
        const t = texts[i];
        const payload = {
          alias: q.alias,
          name: q.name || '',
          rating: Number(t.rating || q.rating || 5),
          text: String(t.text),
          queueId: q.id,
          accountClass: a.class || null,
          ts: Math.floor(Date.now() / 1000) - (2 + (i % 8)) * 86400,
        };
        const id = idOf(a.email, q.alias);
        const idem = idemOf(a.email, q.alias, null, q.id, payload.text);
        if (existing.pairs.has(`${a.email}\u0000${q.alias}`) || existing.idems.has(idem)) { skipped.exists++; continue; }
        existing.pairs.add(`${a.email}\u0000${q.alias}`);
        existing.idems.add(idem);
        usedAccounts.set(`${q.alias}\u0000${a.email}`, true);
        usedTexts.add(`${q.alias}\u0000${hashText(payload.text)}`);
        assignedAccounts.add(a.email);
        assignedTexts.add(hashText(payload.text));
        usage.set(a.email, (usage.get(a.email) || 0) + 1);
        const priority = /^vip$/i.test(String(q.priority || '')) ? 10 : 0;
        items.push({ id, account: a.email, target: q.alias, payload, priority, idemKey: idem });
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

    if (opts.dryRun) return result;

    // Persist only what was planned.
    for (const q of live) {
      if (!touchedTargets.has(q.alias)) continue;
      this.bridge.upsertTarget({ alias: q.alias, biz: null, name: q.name || null, city: null, tz: null });
    }
    for (const a of accounts.values()) {
      if (!a.pass) continue;
      this.bridge.upsertAccount({
        email: a.email,
        pass: a.pass,
        state: /dead|banned|closed|removed/i.test(String(a.state || '')) ? a.state : (a.state === 'new' ? 'new' : 'valid'),
        class: a.class || null,
        session: a.session || null,
        lastLoginAt: a.lastLoginAt || null,
        lastIp: a.lastIp || null,
        reviewCount: a.reviewCount || 0,
        lastReviewAt: a.lastReviewAt || null,
      });
    }
    const seeded = this.bridge.seedItems(items);
    result.seeded = seeded;
    result.items = seeded.added;
    result.skipped.exists += seeded.skipped;
    this.log.info('seed_plan', {
      added: seeded.added, skipped: seeded.skipped, targetCount: touchedTargets.size,
      accounts: accounts.size, legacy: legacy.source,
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

module.exports = { Seeder, parseAccountsFile, parseTargetsFile, mergeQueue, MIN_TEXT, COOLDOWN_HOURS, truncate };
