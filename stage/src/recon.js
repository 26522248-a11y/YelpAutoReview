'use strict';
// TẦNG 1 — RECON ENGINE (Producer). Chỉ đọc/kiểm tra/làm tươi session.
// Tuyệt đối không thực hiện hành động thay đổi trạng thái trên Yelp.
const C = require('../../autoreview/lib/core');
const Y = require('../../pipeline/lib/yelp');
const { Client } = require('../../pipeline/lib/http');
const { loginFarm } = require('../../pipeline/lib/loginfarm');
const { SessionContext } = require('./session');
const { PipelineError, CODES, classify } = require('./errors');
const { validateRecon } = require('./schema');
const { withTimeout, backoffMs, now } = require('./util');

class ReconWorker {
  constructor(o) {
    this.bridge = o.bridge;
    this.cfg = o.cfg;
    this.proxies = o.proxies;
    this.forensics = o.forensics;
    this.log = o.log || (() => {});
    this.sem = o.loginSemaphore;
    this.deps = Object.assign({
      loadAccount: email => C.find('accounts', a => a.email === email),
      saveAccount: acc => C.upsert('accounts', a => a.email, acc),
      resolveTarget: (alias, px) => Y.resolve(alias, px),
      cachedTarget: alias => {
        try {
          const f = require('path').join(this.cfg.dataDir, 'targets.json');
          const j = JSON.parse(require('fs').readFileSync(f, 'utf8'));
          return j[alias] || null;
        } catch (e) { return null; }
      },
      validateSession: async (ctx) => {
        const client = new Client({ proxy: ctx.proxy(), host: Y.HOST, ua: ctx.user_agent, timeout: this.cfg.recon.profileTimeoutMs });
        try {
          const p = await Y.profile(client, ctx.yelpSession());
          if (p.s === 407) throw new PipelineError(CODES.PROXY_DEAD, 'proxy 407 khi validate session');
          if (p.s === 403) throw new PipelineError(CODES.PROXY_DEAD, 'proxy 403 khi validate session');
          return { ok: p.s === 200 && !p.loggedOut, profile: p };
        } finally { client.close(); }
      },
      login: async ({ email, pass, proxy }) => {
        const rows = [];
        const res = await loginFarm({
          accounts: [{ email, pass }], proxy, lanes: 1,
          tz: this.cfg.recon.timezone || 'America/Chicago',
          budget: 1, cacheDir: require('path').join(this.cfg.dataDir, 'cache', 'farm'),
          ip: proxy && proxy.key,
          profile: true,
          onRow: row => { rows.push(row); },
        });
        const row = rows[0] || { state: 'tokfail', body: 'no row' };
        return { row, stats: res.stats };
      },
    }, o.deps || {});
  }

  _proxyFor(item) {
    const city = this.cfg.recon.city || '';
    return this.proxies.pick({ city, ttl: this.cfg.recon.proxyTtlSec });
  }

  async _session(item, owner) {
    const acc = await this.deps.loadAccount(item.account);
    if (!acc) throw new PipelineError(CODES.ACCOUNT_BANNED, 'account không còn trong DB');
    if (acc.state === 'dead') throw new PipelineError(CODES.ACCOUNT_BANNED, 'account đã chết (sai pass)');
    if (!acc.pass) throw new PipelineError(CODES.CONFIG_ERROR, 'account thiếu password');

    const px = this._proxyFor(item);
    if (!px) throw new PipelineError(CODES.PROXY_DEAD, 'proxy pool rỗng/chết');

    // 1) Cookie còn hạn: chỉ cần 1 request đọc để xác nhận, không login lại.
    if (acc.session && Array.isArray(acc.session.cookies) && acc.session.cookies.length) {
      const ctx = SessionContext.fromAccount(acc, px, this.cfg.recon.sessionTtlMs);
      if (ctx && !ctx.expired()) {
        const chk = await withTimeout(this.deps.validateSession(ctx), this.cfg.recon.profileTimeoutMs, 'NETWORK_TIMEOUT');
        if (chk && chk.ok) return { ctx, profile: chk.profile, proxy: px, reused: true };
      }
    }

    // 2) Login farm (có semaphore để không mở quá nhiều Chrome).
    const login = async () => this.deps.login({ email: acc.email, pass: acc.pass, proxy: px });
    const out = this.sem ? await this.sem.use(() => withTimeout(login(), this.cfg.recon.loginTimeoutMs, 'NETWORK_TIMEOUT'))
      : await withTimeout(login(), this.cfg.recon.loginTimeoutMs, 'NETWORK_TIMEOUT');
    const row = out && out.row;
    if (!row || row.state !== 'ok' || !row.session) {
      const st = row && row.state;
      if (st === 'badpass' || st === 'closed') throw new PipelineError(CODES.ACCOUNT_BANNED, 'login: ' + st);
      if (st === 'link') throw new PipelineError(CODES.PROXY_DEAD, 'magic link (IP bẩn)', { status: 200 });
      if (st === 'tokfail') throw new PipelineError(CODES.NETWORK_TIMEOUT, 'captcha token rỗng');
      throw new PipelineError(CODES.AUTH_INVALID, 'login: ' + (st || 'unknown') + ' ' + String(row && row.body || '').slice(0, 120));
    }
    const ctx = SessionContext.fromLogin(row, px, this.cfg.recon.sessionTtlMs, { fingerprint: { ua: row.session.ua, tz: row.session.tz } });
    this.deps.saveAccount({
      ...acc, state: 'valid', session: row.session, cookieAt: row.session.savedAt,
      lastLoginAt: new Date().toISOString(), lastIp: row.session.ip || acc.lastIp,
      loginCount: (acc.loginCount || 0) + 1,
    });
    this.proxies.report(px, true, '200');
    return { ctx, profile: row.stats || null, proxy: px, reused: false };
  }

  async tick(owner) {
    const t0 = now();
    const item = this.bridge.claim('recon', owner);
    if (!item) return null;
    try {
      const payload = item.payload || {};
      const alias = payload.alias || item.target;
      if (!alias) throw new PipelineError(CODES.CONFIG_ERROR, 'item thiếu alias');

      const { ctx, profile, reused, proxy } = await this._session(item, owner);
      const target = payload.biz ? { biz: payload.biz, alias, name: payload.name || '' } : await this._resolve(alias, ctx.proxy());

      const facts = {
        alias, biz: target.biz, name: target.name || '',
        rating: Number(payload.rating) || 5,
        text: payload.text || '',
        queueId: payload.queueId || null,
        session: ctx.toJSON(),
        profile: profile || null,
        accountClass: profile ? C.classOf({ reviews: profile.reviews || 0, photos: profile.photos || 0, friends: profile.friends || 0, avatar: !!profile.avatar, elite: !!profile.elite }) : (payload.accountClass || null),
        proxyKey: ctx.proxy_url,
        reconAt: new Date().toISOString(),
        reused,
      };
      const v = validateRecon(facts);
      if (!v.ok) {
        this.forensics.save({ itemId: item.id, stage: 'recon', code: CODES.SCHEMA_DRIFT, message: v.errors.join(', '), meta: { item }, body: facts });
        throw new PipelineError(CODES.SCHEMA_DRIFT, 'recon schema: ' + v.errors.join(', '));
      }
      this.bridge.passRecon(item.id, { session: facts.session, facts });
      this.proxies.report(proxy, true, '200');
      this.log('recon_pass', { id: item.id, email: item.account, alias, reused, ms: now() - t0 });
      return { id: item.id, state: 'RECON_PASSED', code: null, ms: now() - t0 };
    } catch (e) {
      const info = classify(e);
      const attempts = item.attempts_recon || 1;
      const permanent = info.permanent || attempts >= Number(this.cfg.recon.maxAttempts) + 2;
      if (info.code === CODES.SCHEMA_DRIFT || info.code === CODES.UNKNOWN_ERROR) {
        this.forensics.save({ itemId: item.id, stage: 'recon', code: info.code, message: info.message, meta: { item, error: info }, body: e && e.meta ? e.meta.body : '' });
      }
      try {
        if (permanent) this.bridge.failRecon(item.id, { code: info.code, message: info.message, quarantine: true });
        else this.bridge.failRecon(item.id, { code: info.code, message: info.message, nextRunAt: now() + backoffMs(attempts, 800, 30000) });
      } catch (e2) { this.log('recon_persist_fail', { id: item.id, err: String(e2.message) }); }
      this.log('recon_fail', { id: item.id, email: item.account, code: info.code, msg: info.message.slice(0, 160), ms: now() - t0 });
      return { id: item.id, state: permanent ? 'QUARANTINE' : 'RECON_FAILED', code: info.code, ms: now() - t0 };
    }
  }

  async _resolve(alias, proxy) {
    const cached = this.deps.cachedTarget(alias);
    if (cached && cached.encid) return { biz: cached.encid, alias: cached.alias || alias, name: cached.name || '' };
    const t = await withTimeout(this.deps.resolveTarget(alias, proxy), this.cfg.recon.profileTimeoutMs, 'NETWORK_TIMEOUT');
    if (!t || !t.encid) throw new PipelineError(CODES.TARGET_CONDITION_NOT_MET, 'không resolve được business: ' + alias);
    return t;
  }
}

module.exports = { ReconWorker };
