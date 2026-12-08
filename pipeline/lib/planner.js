'use strict';
// Planner: biến queue + accounts + proxy thành danh sách job có thể chạy.
// Chỉ đọc/ghi store của YelpAutoReview (SQLite) để giữ tương thích Sheet + dashboard cũ.
const fs = require('fs'), path = require('path');
const C = require('../../autoreview/lib/core');
const M = require('../../autoreview/lib/model');
const GEO = require('../../autoreview/lib/geo');
const G = require('../../autoreview/lib/gen');

const VALID = new Set(['pending', 'running', 'no_account', 'waiting', 'need_texts', 'off_peak']);

function textOk(t, minChars) {
  const s = String(t || '').trim();
  return s.length >= minChars;
}

function freeAccounts(alias, c, coolHours) {
  const used = new Set([
    ...C.read('reviews').filter(r => r.alias === alias && r.state !== 'deleted').map(r => r.email),
    ...C.read('jobs').filter(j => j.alias === alias && ['done', 'already', 'queued'].includes(j.status)).map(j => j.email),
    ...C.read('jobs').filter(j => j.alias === alias && (j.status === 'needs_email' || j.code === 'NEEDS_EMAIL') &&
      Date.now() - new Date(j.finishedAt || j.createdAt || 0).getTime() < Number(c.options?.needsEmailCooldownHours ?? 6) * 3600e3).map(j => j.email),
  ]);
  const now = Date.now();
  const coolCut = now - coolHours * 3600e3;
  const badCut = now - 30 * 864e5;
  const recent = new Set(C.read('accounts').filter(a => a.lastReviewAt && new Date(a.lastReviewAt).getTime() > coolCut).map(a => a.email));
  const badN = {};
  for (const r of C.read('reviews')) {
    if (['filtered', 'removed', 'deleted'].includes(r.state) && r.postedAt && new Date(r.postedAt).getTime() > badCut) badN[r.email] = (badN[r.email] || 0) + 1;
  }
  return C.read('accounts').filter(a =>
    a.pass && !used.has(a.email) && !recent.has(a.email) && (badN[a.email] || 0) < 2 && M.canPost(a, c).ok
  );
}

function rankAccounts(pool, wantVip) {
  const trust = a => {
    const r = Number(a.stats?.reviews || 0);
    const known = r > 0 || !!(a.checkedAt || a.lastLoginAt);
    if (!known) return 3;
    return r >= 5 ? 0 : r >= 1 ? 1 : 2;
  };
  return pool.filter(a => (wantVip ? a.class === 'vip' : a.class !== 'vip') || a.state === 'new')
    .sort((a, b) => (trust(a) - trust(b)) ||
      ((a.state === 'valid' ? 0 : 1) - (b.state === 'valid' ? 0 : 1)) ||
      ((b.stats?.reviews || 0) - (a.stats?.reviews || 0)) ||
      ((a.reviewCount || 0) - (b.reviewCount || 0)) ||
      String(a.email).localeCompare(String(b.email)));
}

class Planner {
  constructor(o = {}) {
    this.c = o.c;
    this.cacheFile = o.cacheFile;
    this.coolHours = Math.max(0, Number(o.coolHours ?? c0(o.c, 24)));
    this.minChars = Number(o.c.options?.minTextChars || 20);
    this.cache = this._load();
  }
  _load() { try { return JSON.parse(fs.readFileSync(this.cacheFile, 'utf8')); } catch (e) { return {}; } }
  _save() { try { fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true }); fs.writeFileSync(this.cacheFile, JSON.stringify(this.cache, null, 1)); } catch (e) {} }

  async resolveTarget(alias, proxy) {
    if (this.cache[alias] && this.cache[alias].encid) return this.cache[alias];
    let t = null;
    try { t = await C.resolve(null, alias); } catch (e) { t = await C.resolve(proxy, alias); }
    this.cache[alias] = t; this.cache[t.encid] = t; this._save();
    return t;
  }

  async ensureGeo(alias, proxy) {
    if (GEO.get(alias)) return GEO.get(alias);
    try { return await GEO.ensure(alias, proxy); } catch (e) { return null; }
  }

  // Sinh text theo lô, song song có giới hạn; không chặn các queue đã đủ text.
  async ensureTexts(queue, left, proxy) {
    const c = this.c;
    const used = new Set(C.read('jobs').filter(j => j.alias === queue.alias && ['done', 'already'].includes(j.status)).map(j => j.text));
    const recent = C.read('reviews').filter(r => r.text && Date.now() - new Date(r.postedAt || 0).getTime() < 14 * 864e5).map(r => r.text).slice(-40);
    const raw = (queue.texts || []).map(x => typeof x === 'string' ? { text: x, rating: queue.rating || 5 } : x);
    let avail = raw.filter(x => x && textOk(x.text, this.minChars) && !used.has(x.text) && (x.owner === true || G.accept(x.text, [...used, ...recent])));
    if (avail.length >= left) return avail.slice(0, left);
    if (c.noGen || c.options?.autoGen === false) return avail.slice(0, left);
    let name = queue.name || '';
    if (!name) { try { name = (await this.resolveTarget(queue.alias, proxy)).name; } catch (e) {} }
    for (let tries = 0; tries < 4 && avail.length < left; tries++) {
      try {
        const got = await G.generate(c, {
          name, alias: queue.alias, rating: queue.rating || 5,
          need: Math.min(6, left - avail.length),
          avoid: [...used, ...recent, ...avail.map(x => x.text)],
        });
        const add = got.map(t => ({ text: t, rating: queue.rating || 5 }));
        queue.texts = [...(queue.texts || []), ...add];
        C.upsert('queue', q => q.id, { ...queue, texts: queue.texts, autoText: true, updatedAt: new Date().toISOString() });
        avail = avail.concat(add);
      } catch (e) { break; }
    }
    return avail.slice(0, left);
  }

  async plan(o = {}) {
    const c = this.c;
    const proxy = o.proxy || null;
    const now = Date.now();
    // 1) Mở băng tự động đã hết hạn.
    for (const q of C.read('queue')) {
      const m = /AUTO_FREEZE until (\S+)/.exec(q.note || '');
      if (q.status === 'paused' && m && now > new Date(m[1]).getTime()) {
        C.upsert('queue', x => x.id, { ...q, status: 'pending', note: 'hết thời gian đóng băng' });
      }
    }
    const pend = C.read('queue').filter(q => VALID.has(q.status));
    if (!pend.length) return { jobs: [], skipped: [] };
    const aliases = new Set(pend.map(q => q.alias));
    const runUsed = new Set();

    const jobs = [];
    // 2) Job đã queued từ lượt trước: tái sử dụng (idempotent).
    for (const j of C.read('jobs')) {
      if (j.status !== 'queued' || !aliases.has(j.alias)) continue;
      if (j.email) runUsed.add(j.email);
      jobs.push({ jobId: j.jobId, queueId: j.queueId, alias: j.alias, biz: j.biz, email: j.email, pass: j.pass, rating: j.rating, text: j.text });
    }

    // 3) Resolve target + geo song song cho tất cả map (1 request/map, cache).
    const meta = new Map();
    await Promise.all(pend.map(async q => {
      try {
        const t = await this.resolveTarget(q.alias, proxy);
        const g = await this.ensureGeo(q.alias, proxy);
        meta.set(q.alias, { t, g });
      } catch (e) { meta.set(q.alias, { err: e.message }); }
    }));

    const skipped = [];
    for (const q of pend) {
      if (o.limit && jobs.length >= Number(o.limit)) break;
      const health = M.businessHealth(q.alias, c);
      if (health.frozen) { C.upsert('queue', x => x.id, { ...q, status: 'paused', note: `AUTO_FREEZE until ${health.until} — ${health.bad}/${health.recent} bị lọc` }); skipped.push({ alias: q.alias, why: 'frozen' }); continue; }
      const perDay = M.perDayOf(q);
      if (perDay > 0 && M.todayCount(q.alias) >= perDay) { C.upsert('queue', x => x.id, { ...q, status: 'waiting', note: `đủ ${perDay} bài hôm nay` }); skipped.push({ alias: q.alias, why: 'daily' }); continue; }
      if (!M.inPeak(c, q.alias)) { C.upsert('queue', x => x.id, { ...q, status: 'off_peak', note: 'ngoài giờ vàng' }); skipped.push({ alias: q.alias, why: 'off_peak' }); continue; }
      const queued = jobs.filter(j => j.alias === q.alias).length;
      const remaining = Math.max(0, M.needOf(q) - (q.done || 0) - queued);
      if (!remaining) { C.upsert('queue', x => x.id, { ...q, status: (q.done || 0) >= M.needOf(q) ? 'done' : 'running' }); continue; }
      const md = meta.get(q.alias) || {};
      if (!md.t || !md.t.encid) { C.upsert('queue', x => x.id, { ...q, status: 'failed', note: 'resolve: ' + (md.err || 'unknown').slice(0, 160) }); skipped.push({ alias: q.alias, why: 'resolve' }); continue; }
      const wantVip = /^vip$/i.test(String(q.priority || '').trim());
      const poolAll = rankAccounts(freeAccounts(q.alias, c, this.coolHours), wantVip).filter(a => !runUsed.has(a.email));
      if (!poolAll.length) { C.upsert('queue', x => x.id, { ...q, status: 'no_account', note: `cần ${remaining} account ${wantVip ? 'VIP' : 'thường'}` }); skipped.push({ alias: q.alias, why: 'no_account' }); continue; }
      const perDayLeft = perDay > 0 ? Math.max(0, perDay - M.todayCount(q.alias)) : remaining;
      const left = Math.min(remaining, perDayLeft, o.maxJobsPerOrder ? Math.max(0, Number(o.maxJobsPerOrder) - queued) : Infinity);
      if (!left) continue;
      const texts = await this.ensureTexts(q, left, proxy);
      if (!texts.length) { C.upsert('queue', x => x.id, { ...q, status: 'need_texts', note: 'thiếu nội dung (LLM tắt/lỗi)' }); skipped.push({ alias: q.alias, why: 'text' }); continue; }
      const n = Math.min(left, poolAll.length, texts.length);
      for (let i = 0; i < n; i++) {
        const a = poolAll[i], tx = texts[i];
        const jobId = C.uid('j');
        runUsed.add(a.email);
        const job = { jobId, queueId: q.id, alias: q.alias, biz: md.t.encid, email: a.email, pass: a.pass, rating: tx.rating || q.rating || 5, text: tx.text };
        C.upsert('jobs', x => x.jobId, { ...job, status: 'queued', attempts: 0, createdAt: new Date().toISOString() });
        jobs.push(job);
      }
      C.upsert('queue', x => x.id, { ...q, status: 'running', name: q.name || md.t.name, encid: md.t.encid, updatedAt: new Date().toISOString(), note: n < left ? `còn ${left - n} bài lượt sau` : (q.note || '') });
    }
    return { jobs, skipped };
  }
}

function c0(c, d) { return c.options?.accountCooldownHours ?? d; }

module.exports = { Planner, freeAccounts, rankAccounts, VALID };
