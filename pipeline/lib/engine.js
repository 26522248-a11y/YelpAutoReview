'use strict';
// Engine hợp nhất: 1 account = 1 lần login (khi cần) → nhiều lần post qua HTTP session.
// Đường nóng: cookie còn hạn → 1 POST create + 1 verify theo map. Không mở browser.
// Đường lạnh: login farm (1 Chrome, nhiều lane) → capture cookie → post ngay trên cùng proxy.
const fs = require('fs'), path = require('path');
const C = require('../../autoreview/lib/core');
const M = require('../../autoreview/lib/model');
const GEO = require('../../autoreview/lib/geo');
const Y = require('./yelp');
const { Client, mapPool, sleep } = require('./http');
const { loginFarm, createInPage } = require('./loginfarm');

const ESC = s => String(s == null ? '' : s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function parseRetryAfter(h) {
  const v = h && (h['retry-after'] || h['Retry-After']);
  if (!v) return 0;
  const n = Number(v);
  if (Number.isFinite(n)) return Math.max(0, n * 1000);
  const t = Date.parse(v);
  return Number.isNaN(t) ? 0 : Math.max(0, t - Date.now());
}

function isAuthFail(c) {
  if (!c) return false;
  if (c.html) return true;
  if (c.status === 401) return true;
  if (/log ?in|sign ?in|unauthor|not logged|session/i.test(String(c.msg || c.code || ''))) return true;
  return false;
}

function backoff(attempt) {
  return Math.min(15000, 400 * Math.pow(2, attempt)) + Math.floor(Math.random() * 300);
}

class Engine {
  constructor(o = {}) {
    this.c = o.c;
    this.pool = o.pool;
    this.state = o.state;
    this.dlq = o.dlq;
    this.log = typeof o.log === 'function' ? o.log : () => {};
    this.opts = Object.assign({
      concurrency: 8,
      loginConcurrency: 1,
      lanes: 2,
      maxAttempts: 3,
      budgetPerIp: 250,
      postGapMs: Number(o.c?.options?.postGapMinutes ?? 5) * 60000,
      geoMaxTzDiff: Number(o.c?.options?.geoMaxTzDiff ?? 1),
      profile: false,
      sheet: true,
    }, o.opts || {});
    this.progress = { planned: 0, done: 0, already: 0, needsEmail: 0, failed: 0, retry: 0, dlq: 0, posts: 0, loginOk: 0, loginFail: 0, startedAt: Date.now() };
    this._lastLog = 0;
    this.maps = { accounts: new Map(), jobs: new Map(), queue: new Map() };
    this.mapKeys = { accounts: 'email', jobs: 'jobId', queue: 'id' };
  }

  getRow(store, id) {
    const m = this.maps[store];
    if (!m.size && id != null) {
      const kn = this.mapKeys[store];
      for (const r of C.read(store)) m.set(r[kn], r);
    }
    return m.get(id) || null;
  }

  putRow(store, rec) {
    const kn = this.mapKeys[store];
    C.upsert(store, r => r[kn], rec);
    this.maps[store].set(rec[kn], rec);
  }

  emit(kind, data) { try { this.log(kind, data); } catch (e) {} }

  tick(extra = {}) {
    Object.assign(this.progress, extra);
    const now = Date.now();
    if (now - this._lastLog > 4000) {
      this._lastLog = now;
      const p = this.progress;
      const mins = (now - p.startedAt) / 60000;
      this.emit('progress', {
        done: p.done, already: p.already, needs_email: p.needsEmail, failed: p.failed,
        retry: p.retry, dlq: p.dlq, login: `${p.loginOk}/${p.loginOk + p.loginFail}`,
        rowsPerMin: mins > 0 ? +( (p.done + p.already) / mins).toFixed(1) : 0,
      });
    }
  }

  sessionOf(account) { return Y.Session.fromAccount(account); }

  // Chọn proxy + session cho 1 job (dùng city nếu có để giữ geo).
  proxyFor(job) {
    const g = GEO.get(job.alias);
    const city = g && !g.cityFail ? GEO.slug(g.city) : '';
    return this.pool ? this.pool.pick({ city }) : null;
  }

  // Đường nóng: 1 POST create. Trả {state, ...} — không ném lỗi ra ngoài.
  async postOne(job, account, opts = {}) {
    const session = opts.session || this.sessionOf(account);
    if (!session) return { state: 'COLD', why: 'no_session' };
    const px = opts.proxy || this.proxyFor(job);
    const client = new Client({ proxy: px, host: Y.HOST, ua: session.ua, timeout: Number(this.opts.timeout || 20000) });
    const t0 = Date.now();
    try {
      const res = await Y.create(client, session, job);
      const ms = Date.now() - t0;
      if (res.verdict === 'created') {
        this.pool && px && this.pool.report(px, true, 200);
        return { state: 'ACTION_DONE', ev: 'created', encid: res.encid, code: res.code, ip: session.ip || (px && px.key), session, ms };
      }
      if (res.verdict === 'already') {
        return { state: 'ACTION_DONE', ev: 'already', encid: res.encid, code: res.code, ip: session.ip || (px && px.key), session, ms };
      }
      if (res.verdict === 'needs_email') {
        return { state: 'DEAD_LETTER', ev: 'needs_email', code: res.code, note: 'Yelp đòi xác nhận email', session, ms };
      }
      if (isAuthFail(res)) return { state: 'RETRY_SESSION', ev: 'auth', code: res.code || res.status, note: (res.msg || '').slice(0, 160), session, ms };
      if (res.status === 429 || res.status === 403) {
        this.pool && px && this.pool.report(px, false, res.status);
        return { state: 'RETRY_IP', ev: 'block', code: res.status, note: (res.msg || '').slice(0, 120), session, ms, retryAfter: 0 };
      }
      return { state: 'RETRYABLE', ev: 'create_error', code: res.code || res.status, note: (res.msg || res.text || '').slice(0, 160), session, ms };
    } catch (e) {
      this.pool && px && this.pool.report(px, false, String(e && e.message || '').slice(0, 20));
      return { state: 'RETRYABLE', ev: 'network', note: String(e && e.message || e).slice(0, 160), session, ms: Date.now() - t0 };
    } finally { client.close(); }
  }

  // Post với page đang login (fallback chắc chắn khi TLS fingerprint bị chặn).
  async postInPage(page, job) {
    const payload = JSON.stringify([{ operationName: 'CreateReview', variables: { input: {
      businessEncid: job.biz, rating: Number(job.rating) || 5, comment: job.text,
      reviewOrigin: 'biz-details-war-button',
      timeVisited: Math.floor(Date.now() / 1000) - (2 + Math.floor(Math.random() * 8)) * 86400,
    } }, extensions: { operationType: 'mutation', documentId: Y.DOC_CREATE } }]);
    const r = await createInPage(page.B, page.lane, payload);
    let arr = null; try { arr = JSON.parse(r.text); } catch (e) {}
    const node = arr && arr[0] && arr[0].data && arr[0].data.createReview;
    const gerr = arr && arr[0] && arr[0].errors && arr[0].errors[0];
    const code = (node && node.code) || (gerr && (gerr.extensions?.code || gerr.message)) || null;
    const encid = node && node.review && node.review.encid;
    const verdict = encid ? 'created' : /CANNOT_CREATE_REVIEW_UPDATE/.test(String(code)) ? 'already' : /UNCONFIRMED|FORBIDDEN/.test(String(code)) ? 'needs_email' : 'create_error';
    return { state: verdict === 'created' || verdict === 'already' ? 'ACTION_DONE' : verdict === 'needs_email' ? 'DEAD_LETTER' : 'RETRYABLE',
      ev: verdict, encid: encid || null, code, note: (gerr && gerr.message || '').slice(0, 160), status: r.status };
  }

  // Ghi kết quả vào store YelpAutoReview + state machine + DLQ.
  persist(job, account, r, opts = {}) {
    const now = new Date().toISOString();
    const j = this.getRow('jobs', job.jobId) || { jobId: job.jobId, email: job.email, alias: job.alias, rating: job.rating, text: job.text };
    const retryable = /^RETRY/.test(String(r.state || ''));
    const attempts = (j.attempts || 0) + (r.postAttempts || 1);
    let status = 'failed';
    if (r.state === 'ACTION_DONE') status = r.ev === 'already' ? 'already' : 'done';
    else if (r.state === 'DEAD_LETTER') status = r.ev === 'needs_email' ? 'needs_email' : 'failed';
    else if (retryable) status = attempts < 3 ? 'queued' : 'failed';
    if (retryable && attempts >= 3) r.state = 'DEAD_LETTER';
    const jobRec = { ...j, status, attempts, encid: r.encid || j.encid || null, code: r.code || null, note: (r.note || '').slice(0, 240), finishedAt: retryable ? null : now };
    this.putRow('jobs', jobRec);
    if (account) {
      const a = this.getRow('accounts', account.email) || account;
      const patch = {
        ...a, lastLoginAt: now, lastIp: (r.session && r.session.ip) || a.lastIp, lastMap: job.alias,
        lastMapName: (this.getRow('queue', job.queueId) || {}).name || a.lastMapName,
        loginCount: (a.loginCount || 0) + (opts.loggedIn ? 1 : 0),
        reviewCount: (a.reviewCount || 0) + (r.ev === 'created' ? 1 : 0),
        lastReviewAt: r.ev === 'created' ? now : a.lastReviewAt,
      };
      if (r.session && r.session.cookies && r.session.cookies.length) { patch.session = r.session.toJSON ? r.session.toJSON() : r.session; patch.cookieAt = now; }
      if (r.stats && r.stats.s === 200) {
        const stats = { reviews: r.stats.reviews || 0, photos: r.stats.photos || 0, friends: r.stats.friends || 0, avatar: !!r.stats.avatar, name: r.stats.name || '', elite: !!r.stats.elite };
        Object.assign(patch, { stats, class: C.classOf(stats), profileName: stats.name || a.profileName || '' });
      }
      if (r.ev === 'needs_email') patch.state = a.state === 'valid' ? 'valid' : 'unconfirmed';
      if (r.ev === 'badpass') patch.state = 'dead';
      if (patch.state === 'valid') patch.hitAt = a.hitAt || now;
      this.putRow('accounts', patch);
    }
    if (r.encid) {
      C.upsert('reviews', x => x.encid, {
        encid: r.encid, alias: job.alias, email: job.email, rating: job.rating, text: job.text,
        state: 'pending', ip: (r.session && r.session.ip) || r.ip || null, postedAt: now,
      });
    }
    const q = this.getRow('queue', job.queueId) || this.findQueue(job.alias);
    if (q && r.ev === 'created') {
      const done = (q.done || 0) + 1;
      this.putRow('queue', { ...q, done, status: done >= M.needOf(q) ? 'done' : 'running', updatedAt: now });
    }
    const st = this.state ? this.state.setJob(job.jobId, {
      state: r.state === 'ACTION_DONE' ? 'ACTION_DONE' : r.state === 'DEAD_LETTER' ? 'DEAD_LETTER' : 'RETRYABLE_ERROR',
      ev: r.ev, code: r.code || null, attempts, email: job.email, alias: job.alias,
    }) : null;
    if (this.progress.posts > 0 && this.progress.posts % 200 === 0) { try { this.state && this.state.save(); } catch (e) {} }
    if (this.state && account) {
      const accState = r.ev === 'badpass' ? 'DEAD_LETTER' : r.state === 'ACTION_DONE' ? 'ACTION_DONE' : /^RETRY/.test(String(r.state)) ? 'RETRYABLE_ERROR' : 'RECON_OK';
      this.state.setAccount(account.email, { state: accState, lastJob: job.jobId, alias: job.alias, hasSession: !!(r.session && r.session.cookies && r.session.cookies.length) });
    }
    if (r.state === 'DEAD_LETTER') this.dlq && this.dlq.push({ email: job.email, alias: job.alias, jobId: job.jobId, reason: r.ev + (r.code ? '/' + r.code : ''), note: r.note || '' });
    this.tick({
      done: this.progress.done + (r.ev === 'created' ? 1 : 0),
      already: this.progress.already + (r.ev === 'already' ? 1 : 0),
      needsEmail: this.progress.needsEmail + (r.ev === 'needs_email' ? 1 : 0),
      failed: this.progress.failed + (r.state === 'DEAD_LETTER' && r.ev !== 'needs_email' ? 1 : 0),
      retry: this.progress.retry + (r.state.startsWith && r.state.startsWith('RETRY') ? 1 : 0),
      dlq: this.progress.dlq + (r.state === 'DEAD_LETTER' ? 1 : 0),
      posts: this.progress.posts + (opts.posted ? 1 : 0),
    });
    return st;
  }

  accountOf(job) { return this.getRow('accounts', job.email); }

  findQueue(alias) {
    if (!this.maps.queue.size) { for (const r of C.read('queue')) this.maps.queue.set(r.id, r); }
    for (const r of this.maps.queue.values()) if (r.alias === alias) return r;
    return null;
  }

  // Warm path: post song song, retry có phân loại.
  async warm(jobs, o = {}) {
    const out = [];
    await mapPool(jobs, o.concurrency || this.opts.concurrency, async job => {
      if (this.state && this.state.done(job.email, job.alias)) { out.push({ job, r: { state: 'ACTION_DONE', ev: 'skipped' } }); return; }
      const account = this.accountOf(job);
      if (!account) { out.push({ job, r: { state: 'DEAD_LETTER', ev: 'no_account' } }); return; }
      let last = null;
      for (let at = 0; at < (o.maxAttempts || this.opts.maxAttempts); at++) {
        const r = await this.postOne(job, account, { proxy: this.proxyFor(job) });
        r.postAttempts = at + 1;
        last = r;
        if (r.state === 'ACTION_DONE' || r.state === 'DEAD_LETTER') break;
        if (r.state === 'RETRY_SESSION') break;
        if (r.state === 'RETRY_IP') { await sleep(backoff(at)); continue; }
        await sleep(backoff(at));
      }
      out.push({ job, r: last });
    });
    return out;
  }

  // Cold path: login farm theo proxy; login xong post ngay cùng session/IP.
  async cold(jobs, o = {}) {
    if (!jobs.length) return [];
    const byEmail = new Map();
    for (const j of jobs) { if (!byEmail.has(j.email)) byEmail.set(j.email, []); byEmail.get(j.email).push(j); }
    const accounts = [...byEmail.keys()].map(email => {
      const a = C.find('accounts', x => x.email === email) || {};
      const j = byEmail.get(email)[0];
      return { email, pass: a.pass || j.pass, jobs: byEmail.get(email) };
    });
    const groups = [];
    const budget = Number(o.budgetPerIp || this.opts.budgetPerIp);
    for (let i = 0; i < accounts.length; i += budget) groups.push(accounts.slice(i, i + budget));
    const results = [];
    const proxies = this.pool ? this.pool.alive() : [];
    const parallel = Math.max(1, Math.min(Number(o.loginConcurrency || this.opts.loginConcurrency), groups.length));
    let gi = 0;

    const runGroup = async () => {
      for (;;) {
        const idx = gi++;
        if (idx >= groups.length) return;
        const group = groups[idx];
        const proxy = this.pool ? this.pool.pick({ city: o.city || '' }) : null;
        if (!proxy) { for (const a of group) for (const j of a.jobs) results.push({ job: j, r: { state: 'DEAD_LETTER', ev: 'no_proxy' } }); continue; }
        const alias = group[0].jobs[0] && group[0].jobs[0].alias;
        const g = alias ? GEO.get(alias) : null;
        const tz = (g && g.tz) || o.tz || 'America/Chicago';
        this.emit('login_start', { n: group.length, proxy: proxy.key, tz });
        let res;
        try {
        res = await loginFarm({
          accounts: group.map(a => ({ email: a.email, pass: a.pass })),
          proxy,
          lanes: Number(o.lanes || this.opts.lanes),
          tz, profile: !!this.opts.profile,
          budget: Math.min(Number(o.budgetPerIp || this.opts.budgetPerIp), group.length),
          cacheDir: this.opts.cacheDir,
          ip: o.ip,
          log: (k, d) => this.emit('farm_' + k, d),
          onRow: async (row, api) => {
            const a = group.find(x => x.email === row.email);
            if (!a) return;
            if (row.state !== 'ok') {
              for (const j of a.jobs) results.push({ job: j, r: { state: row.state === 'link' ? 'RETRYABLE' : row.state === 'badpass' ? 'DEAD_LETTER' : 'RETRYABLE', ev: row.state, note: row.body || row.state, stats: row.stats, session: null, accountPatch: { state: row.state === 'badpass' ? 'dead' : undefined } } });
              return;
            }
            this.progress.loginOk++;
            const session = new Y.Session(row.session);
            for (const j of a.jobs) {
              const r = await this.postOne(j, { ...(this.getRow('accounts', row.email) || { email: row.email }), session }, { session, proxy });
              if (r.state === 'RETRY_SESSION' || r.state === 'RETRYABLE') {
                const pr = await this.postInPage({ B: api && api.B, lane: api && api.lane }, j).catch(() => null);
                if (pr) Object.assign(r, pr);
              }
              results.push({ job: j, r: { ...r, session }, loggedIn: true, stats: row.stats });
            }
          },
        });
        } catch (e) {
          this.emit('login_error', { err: String(e && e.message || e) });
          for (const a of group) for (const j of a.jobs) if (!results.some(x => x.job.jobId === j.jobId)) results.push({ job: j, r: { state: 'RETRYABLE', ev: 'login_error', note: String(e && e.message || e).slice(0, 160) } });
          continue;
        }
        this.progress.loginFail += Math.max(0, res.stats.n - res.stats.success);
        this.pool && this.pool.report(proxy, res.stats.success > 0, res.stats.aborted || 'login');
        this.emit('login_done', res.stats);
        if (res.stats.success === 0 && res.stats.aborted) {
          // Toàn bộ group fail vì IP: đẩy sang proxy khác nếu còn
          const retry = group.filter(a => !results.some(x => a.jobs.some(j => j.jobId === x.job.jobId)));
          if (retry.length && this.pool && this.pool.alive().length) groups.push(retry);
          else for (const a of retry) for (const j of a.jobs) results.push({ job: j, r: { state: 'DEAD_LETTER', ev: 'login_aborted' } });
        }
      }
    };
    await Promise.all(Array.from({ length: parallel }, runGroup));
    return results;
  }

  async verifyCreated(results, o = {}) {
    const created = results.filter(x => x.r && x.r.encid && (x.r.ev === 'created'));
    if (!created.length) return { aliases: 0, updated: 0 };
    if (o.mock) return { aliases: new Set(created.map(x => x.job.alias)).size, updated: created.length, mock: true };
    const byAlias = new Map();
    for (const x of created) {
      if (!byAlias.has(x.job.alias)) byAlias.set(x.job.alias, []);
      byAlias.get(x.job.alias).push(x.r.encid);
    }
    let updated = 0;
    await mapPool([...byAlias.entries()], 4, async ([alias, encids]) => {
      for (let at = 0; at < 2; at++) {
        try {
          const v = await Y.verify(alias, encids);
          for (const x of v) {
            const r = C.find('reviews', y => y.encid === x.encid);
            if (r) C.upsert('reviews', y => y.encid, { ...r, state: x.state, verifiedAt: new Date().toISOString(), link: 'https://www.yelp.com/biz/' + alias + '?hrid=' + x.encid });
            updated++;
          }
          break;
        } catch (e) { await sleep(backoff(at)); }
      }
    });
    return { aliases: byAlias.size, updated };
  }

  async run(jobs, o = {}) {
    const t0 = Date.now();
    this.progress.planned = jobs.length;
    const dry = !!o.dry, mock = !!o.mock;
    if (dry) {
      const plan = jobs.map(j => ({ job: j.jobId, alias: j.alias, email: j.email, biz: j.biz, text: (j.text || '').slice(0, 60) }));
      this.emit('dry_run', { n: plan.length, sample: plan.slice(0, 10) });
      return { dry: true, planned: jobs.length, ms: Date.now() - t0, jobs: plan };
    }
    if (mock) {
      const results = [];
      for (const j of jobs) {
        const r = { state: 'ACTION_DONE', ev: 'created', encid: 'MOCK' + Buffer.from(j.jobId).toString('base64url').slice(0, 18) };
        this.persist(j, this.accountOf(j), r, { posted: true });
        results.push({ job: j, r });
      }
      await this.verifyCreated(results, { mock: true }).catch(() => null);
      return { mock: true, planned: jobs.length, results: results.length, ms: Date.now() - t0, stats: this.progress };
    }

    // Phân luồng warm/cold.
    const warmJobs = [], coldJobs = [];
    for (const j of jobs) {
      const a = this.accountOf(j);
      if (this.state && this.state.done(j.email, j.alias)) { this.progress.already++; continue; }
      if (a && a.session && Array.isArray(a.session.cookies) && a.session.cookies.length) warmJobs.push(j);
      else coldJobs.push(j);
    }
    this.emit('lanes', { warm: warmJobs.length, cold: coldJobs.length, concurrency: this.opts.concurrency });

    let results = [];
    // Cold trước: vừa login vừa post (tận dụng IP/session), warm chạy song song sau.
    const coldP = coldJobs.length ? this.cold(coldJobs, o).catch(e => {
      this.emit('cold_error', { err: String(e && e.message || e) });
      return coldJobs.map(j => ({ job: j, r: { state: 'RETRYABLE', ev: 'cold_error', note: String(e && e.message || e).slice(0, 160) } }));
    }) : Promise.resolve([]);
    const warmP = warmJobs.length ? this.warm(warmJobs, o).catch(e => {
      this.emit('warm_error', { err: String(e && e.message || e) });
      return warmJobs.map(j => ({ job: j, r: { state: 'RETRYABLE', ev: 'warm_error', note: String(e && e.message || e).slice(0, 160) } }));
    }) : Promise.resolve([]);
    const [coldRes, warmRes] = await Promise.all([coldP, warmP]);
    results = [...coldRes, ...warmRes];
    for (const x of results) {
      // Kết quả session lỗi (cookie chết) -> thử cold ngay 1 lần nếu còn proxy.
      if (x.r && x.r.state === 'RETRY_SESSION' && !x.loggedIn && !o.noRelogin) {
        const re = await this.cold([x.job], { ...o, lanes: 1 }).catch(() => []);
        if (re.length) results.push(...re);
      }
    }
    // Retry tổng 1 vòng cho các job còn retry được (IP mới).
    const retryJobs = results.filter(x => x.r && /^RETRY/.test(String(x.r.state)) && x.job).map(x => x.job);
    if (retryJobs.length && !o.noRetry) {
      const byId = new Map(results.map(x => [x.job.jobId, x]));
      const forceCold = new Set(retryJobs.filter(j => { const x = byId.get(j.jobId); return x && (x.r.ev === 'block' || x.r.ev === 'network' || x.r.ev === 'cold_error'); }).map(j => j.jobId));
      const accountWarm = retryJobs.filter(j => { const a = this.accountOf(j); return a && a.session && !forceCold.has(j.jobId); });
      const accountCold = retryJobs.filter(j => !accountWarm.some(w => w.jobId === j.jobId));
      const again = [...(await this.warm(accountWarm, { ...o, maxAttempts: 1 })), ...(await this.cold(accountCold, { ...o, lanes: 1 }))];
      const idx = new Map(results.map((x, i) => [x.job.jobId, i]));
      for (const x of again) { if (idx.has(x.job.jobId)) results[idx.get(x.job.jobId)] = x; else { idx.set(x.job.jobId, results.length); results.push(x); } }
    }

    // Chốt mọi job: chỉ còn đúng 5 trạng thái.
    for (const x of results) {
      if (!x.r) x.r = { state: 'RETRYABLE', ev: 'unknown' };
      if (x.r.state === 'RETRY_SESSION') x.r.state = 'RETRYABLE';
      this.persist(x.job, this.accountOf(x.job), x.r, { posted: true, loggedIn: x.loggedIn });
    }
    const verify = await this.verifyCreated(results, { mock: !!o.mock }).catch(e => ({ error: e.message }));

    // Kết quả cuối + state checkpoint.
    const final = { total: results.length, done: results.filter(x => x.r.ev === 'created').length, already: results.filter(x => x.r.ev === 'already').length, needsEmail: results.filter(x => x.r.ev === 'needs_email').length, failed: results.filter(x => x.r.state !== 'ACTION_DONE' && x.r.ev !== 'needs_email').length, verify, stats: this.progress, ms: Date.now() - t0 };
    this.state && this.state.checkpoint();
    this.emit('summary', final);
    return final;
  }
}

module.exports = { Engine, isAuthFail, parseRetryAfter, backoff };
