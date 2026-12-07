'use strict';
const fs = require('fs');
const path = require('path');
const { atomicWrite, ensureDir } = require('./fsx');

// Persistent proxy reputation. In-memory quarantine died with the process, so the same
// dead account was picked first on the next run; this survives restarts and decays.
const DEFAULTS = { fails: 0, ok: 0, bytes: 0, posts: 0, lastOk: null, lastFail: null, quarantineUntil: 0, retiredUntil: 0, state: 'new', ips: [] };

class ProxyState {
  constructor(dir) {
    this.file = path.join(dir, 'proxies.json');
    ensureDir(dir);
    this.data = { v: 1, accounts: {} };
    try { this.data = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (e) { /* first run */ }
    if (!this.data.accounts) this.data.accounts = {};
  }

  get(id) { return { ...DEFAULTS, ...(this.data.accounts[id] || {}) }; }

  save() { atomicWrite(this.file, JSON.stringify(this.data, null, 2)); }

  update(id, patch) {
    const cur = this.get(id);
    this.data.accounts[id] = { ...cur, ...patch, updatedAt: new Date().toISOString() };
    this.save();
    return this.data.accounts[id];
  }

  gate(id, res, cfg) {
    const now = Date.now();
    const cur = this.get(id);
    if (res.state === 'CLEAN') {
      this.update(id, { state: 'clean', fails: 0, ok: cur.ok + 1, lastOk: new Date(now).toISOString(), ips: this.pushIp(cur.ips, res.ip) });
      return;
    }
    const fails = cur.fails + 1;
    const mins = Math.min(240, (cfg.proxy.quarantineMinutes || 30) * fails);
    const patch = { state: res.state === 'QUOTA' ? 'quota' : 'quarantine', fails, lastFail: new Date(now).toISOString() };
    if (res.state === 'QUOTA') patch.retiredUntil = now + 24 * 3600000;
    else patch.quarantineUntil = now + mins * 60000;
    this.update(id, patch);
  }

  // A chunk that ends on 403/407 or an all-link exit tells us the exit is burned even
  // though the gate passed; retire/quarantine it without touching the credential.
  chunkOutcome(id, outcome, cfg) {
    const now = Date.now();
    if (!id) return;
    if (outcome === 'r403') this.update(id, { state: 'quarantine', quarantineUntil: now + (cfg.proxy.quarantineMinutes || 30) * 60000, lastFail: new Date(now).toISOString() });
    else if (outcome === 'r407') this.update(id, { state: 'quota', retiredUntil: now + 24 * 3600000, lastFail: new Date(now).toISOString() });
    else if (outcome === 'link') this.update(id, { state: 'suspect', quarantineUntil: now + 30 * 60000 });
  }

  addUsage(id, bytes, posts) {
    const cur = this.get(id);
    this.update(id, { bytes: cur.bytes + (bytes || 0), posts: cur.posts + (posts || 0) });
  }

  pushIp(ips, ip) {
    if (!ip) return ips;
    const next = ips.slice(-9);
    if (next[next.length - 1] !== ip) next.push(ip);
    return next;
  }

  available(id, now) {
    const c = this.get(id);
    if (c.state === 'retired') return c.retiredUntil <= now;
    return c.quarantineUntil <= now && c.retiredUntil <= now;
  }

  // Lowest fails, then least recent use; deterministic tie-break on id.
  choose(pool, now) {
    const ok = pool.filter(a => this.available(a.id, now));
    if (!ok.length) return null;
    ok.sort((a, b) => {
      const ca = this.get(a.id), cb = this.get(b.id);
      return ca.fails - cb.fails || String(ca.lastOk || '') .localeCompare(String(cb.lastOk || '')) || (a.id < b.id ? -1 : 1);
    });
    return ok[0];
  }

  table(pool) {
    return pool.map(a => {
      const c = this.get(a.id);
      return { account: a.id, state: c.state, fails: c.fails, ok: c.ok, bytes: c.bytes, posts: c.posts, lastOk: c.lastOk, quarantined: !this.available(a.id, Date.now()) };
    });
  }
}

module.exports = { ProxyState };
