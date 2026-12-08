'use strict';
// Seed bridge từ dữ liệu hiện có (YelpAutoReview SQLite) hoặc từ file.
// Chỉ tạo item NEW; idempotent theo (account,target) nên chạy lại không nhân đôi.
const fs = require('fs'), path = require('path');
const C = require('../../autoreview/lib/core');
const GEO = require('../../autoreview/lib/geo');
const G = require('../../autoreview/lib/gen');
const CONFIG = require('../../autoreview/lib/config');
const Y = require('../../pipeline/lib/yelp');
const { freeAccounts, rankAccounts } = require('../../pipeline/lib/planner');
const { now, withTimeout } = require('./util');

class Seeder {
  constructor(o) {
    this.cfg = o.cfg;
    this.bridge = o.bridge;
    this.offline = !!o.offline;
    this.proxies = o.proxies;
    this.log = o.log || (() => {});
    this.cacheFile = path.join(this.cfg.dataDir, 'targets.json');
    this.cache = this._loadCache();
    this.yar = null;
    try { this.yar = CONFIG.load({}); } catch (e) { this.yar = { options: {}, llm: {}, _errors: [e.message] }; }
  }

  _loadCache() {
    const out = {};
    for (const f of [path.join(this.cfg.dataDir, 'targets.json'), path.join(require('./config').ROOT, 'autoreview', 'targets.json')]) {
      try { Object.assign(out, JSON.parse(fs.readFileSync(f, 'utf8'))); } catch (e) {}
    }
    return out;
  }
  _saveCache() { try { fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true }); fs.writeFileSync(this.cacheFile, JSON.stringify(this.cache, null, 1)); } catch (e) {} }

  async resolve(alias, proxy) {
    if (this.cache[alias] && this.cache[alias].encid) return this.cache[alias];
    const t = await withTimeout(Y.resolve(alias, proxy || null), 15000, 'NETWORK_TIMEOUT');
    if (!t || !t.encid) throw new Error('resolve fail ' + alias);
    this.cache[alias] = t; this.cache[t.encid] = t; this._saveCache();
    return t;
  }

  importAccounts(file) {
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    let n = 0, bad = 0;
    for (const line of text.split(/\r?\n/)) {
      const s = line.trim();
      if (!s || s.startsWith('#')) continue;
      const i = s.indexOf(':');
      if (i <= 0) { bad++; continue; }
      const email = s.slice(0, i).trim(), pass = s.slice(i + 1);
      if (!email || !pass) { bad++; continue; }
      const cur = C.find('accounts', a => a.email === email);
      if (cur) { if (cur.pass !== pass) C.upsert('accounts', a => a.email, { ...cur, pass, state: 'new', session: null }); continue; }
      C.upsert('accounts', a => a.email, { email, pass, state: 'new', hits: 0, loginCount: 0, reviewCount: 0 });
      n++;
    }
    return { added: n, bad };
  }

  importTargets(file) {
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    let n = 0;
    for (const line of text.split(/\r?\n/)) {
      const s = line.trim();
      if (!s || s.startsWith('#')) continue;
      const m = s.match(/\/biz\/([A-Za-z0-9_-]+)/);
      const alias = m ? m[1] : s.split(/[|,;\s]/)[0];
      if (!alias) continue;
      const parts = s.split(/[|,;\s]+/);
      const need = Math.max(1, Number(parts[1] || 1) || 1);
      const url = /^https?:/.test(s) ? s : 'https://www.yelp.com/biz/' + alias;
      C.upsert('queue', q => q.id, { id: 'm_' + alias, source: 'stage', url, alias, name: '', need, done: 0, perDay: 0, rating: 5, texts: [], autoText: true, status: 'pending', createdAt: new Date().toISOString() });
      n++;
    }
    return { added: n };
  }

  async texts(queue, need, proxy) {
    const used = new Set(C.read('jobs').filter(j => j.alias === queue.alias && ['done', 'already'].includes(j.status)).map(j => j.text));
    const recent = C.read('reviews').filter(r => r.text).slice(-40).map(r => r.text);
    const min = Number(this.yar.options?.minTextChars || 20);
    let avail = (queue.texts || []).map(x => typeof x === 'string' ? { text: x, rating: queue.rating || 5 } : x)
      .filter(x => x && String(x.text || '').trim().length >= min && !used.has(x.text) && (x.owner === true || G.accept(x.text, [...used, ...recent])));
    if (avail.length < need && this.yar.options?.autoGen !== false) {
      try {
        const got = await withTimeout(G.generate(this.yar, {
          name: queue.name || queue.alias, alias: queue.alias,
          rating: queue.rating || 5, need: Math.min(6, need - avail.length),
          avoid: [...used, ...recent, ...avail.map(x => x.text)],
        }), 60000, 'NETWORK_TIMEOUT');
        avail = avail.concat(got.map(t => ({ text: t, rating: queue.rating || 5 })));
        C.upsert('queue', q => q.id, { ...queue, texts: [...(queue.texts || []), ...avail.slice(-got.length)], autoText: true });
      } catch (e) { this.log('seed_gen_fail', { alias: queue.alias, err: String(e.message).slice(0, 160) }); }
    }
    return avail.slice(0, need);
  }

  async fromDb(limit = 0) {
    const queue = C.read('queue').filter(q => ['pending', 'running', 'no_account', 'waiting', 'off_peak', 'need_texts'].includes(q.status));
    if (!queue.length) return { added: 0, skipped: 0, targets: 0 };
    const items = [];
    let used = 0;
    const px0 = this.proxies.pick({});
    for (const q of queue) {
      if (limit > 0 && used >= limit) break;
      const left = Math.max(0, Number(q.need || 1) - (q.done || 0));
      if (!left) continue;
      let t;
      try { t = await this.resolve(q.alias, px0); } catch (e) { this.log('seed_resolve_fail', { alias: q.alias, err: String(e.message).slice(0, 160) }); continue; }
      if (!this.offline && !GEO.get(q.alias)) { try { await GEO.ensure(q.alias, px0); } catch (e) {} }
      const wantVip = /^vip$/i.test(String(q.priority || '').trim());
      const pool = rankAccounts(freeAccounts(q.alias, this.yar, Number(this.yar.options?.accountCooldownHours ?? 24)), wantVip);
      const take = Math.min(left, pool.length, limit > 0 ? limit - used : left);
      if (!take) continue;
      const texts = await this.texts(q, take, px0);
      for (let i = 0; i < take && i < texts.length; i++) {
        const a = pool[i];
        items.push({
          account: a.email,
          target: q.alias,
          payload: {
            alias: q.alias, biz: t.encid, name: t.name || q.name || '', rating: texts[i].rating || q.rating || 5,
            text: texts[i].text, queueId: q.id, accountClass: a.class || null,
            ts: Math.floor(Date.now() / 1000) - (2 + Math.floor(Math.random() * 8)) * 86400,
          },
        });
        used++;
      }
    }
    const r = this.bridge.seed(items);
    return { ...r, targets: new Set(items.map(x => x.target)).size, queued: items.length };
  }
}

module.exports = { Seeder };
