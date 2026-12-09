'use strict';
// Recon engine (producer). Read-only against the platform: validate/login a
// session, resolve the target, freeze a SessionContext. It never posts reviews.

const { SessionContext } = require('../state/session');
const { classifyError, DriftError, AppError, CODES } = require('../core/errors');
const { assertRecon } = require('../core/schema');
const { withTimeout, backoffMs, now, truncate } = require('../core/util');
const { proxyToUrl } = require('../state/session');

function accountClass(profile) {
  if (!profile) return null;
  const reviews = Number(profile.reviews || 0);
  if (profile.elite || reviews >= 50) return 'VIP';
  if (reviews <= 1 && !profile.avatar) return 'RISK';
  return 'NORMAL';
}

class ReconEngine {
  constructor(opts) {
    this.cfg = opts.cfg;
    this.bridge = opts.bridge;
    this.adapter = opts.adapter;
    this.proxies = opts.proxies;
    this.forensics = opts.forensics;
    this.log = opts.log || { debug() {}, info() {}, warn() {}, error() {} };
    this.loginSem = opts.loginSemaphore;
    this.offline = !!opts.offline;
    this.filter = opts.filter || {};
    this.signal = opts.signal || null;
  }

  _proxyFor() {
    if (this.offline) return null;
    return this.proxies.pick({ ttl: this.cfg.recon.proxyTtlSec, city: this.cfg.recon.city || '' });
  }

  async _loadAccount(item) {
    const acc = this.bridge.getAccount(item.account);
    if (!acc) throw new AppError(CODES.ACCOUNT_BANNED, 'account is not in the agent store');
    if (/dead|banned|closed|removed/i.test(String(acc.state || ''))) {
      throw new AppError(CODES.ACCOUNT_BANNED, `account state is ${acc.state}`);
    }
    if (/needs_email/i.test(String(acc.state || ''))) {
      throw new AppError(CODES.NEEDS_EMAIL, 'account requires email confirmation');
    }
    if (!acc.pass) throw new AppError(CODES.CONFIG_ERROR, 'account has no password');
    return acc;
  }

  async _session(acc) {
    const proxy = this._proxyFor();
    if (!this.offline && !proxy) throw new AppError(CODES.PROXY_EXHAUSTED, 'proxy pool is empty');

    // 1) Reuse a stored session, but only on the proxy it was minted on.
    const stored = SessionContext.fromStored(acc.session, null);
    if (stored && !stored.expired()) {
      try {
        const chk = await withTimeout(this.adapter.validateSession(stored), this.cfg.timeouts.profileMs, CODES.NETWORK_TIMEOUT);
        if (chk && chk.ok) return { ctx: stored, profile: chk.profile, proxy, reused: true };
        this.log.info('session_rejected', { account: acc.email });
      } catch (e) {
        const info = classifyError(e);
        if (info.code === CODES.SESSION_EXPIRED || info.code === CODES.AUTH_INVALID) {
          this.log.info('session_invalid', { account: acc.email, code: info.code });
        } else if (info.code === CODES.PROXY_DEAD) {
          // Stored session was minted on a dead IP. Discard it; login fresh below.
          this.bridge.upsertAccount({ email: acc.email, session: null, state: 'new' });
          this.proxies && proxy && this.proxies.report(proxy, false, '407');
          this.log.warn('session_proxy_dead', { account: acc.email });
        } else {
          throw e;
        }
      }
    }

    // 2) Cold login through the login farm (headful Chrome, one lane).
    const fresh = this._proxyFor();
    if (!this.offline && !fresh) throw new AppError(CODES.PROXY_EXHAUSTED, 'proxy pool is empty');
    const run = () => withTimeout(
      this.adapter.login({ email: acc.email, pass: acc.pass, proxy: fresh, tz: this.cfg.recon.defaultTz }),
      this.cfg.timeouts.loginMs,
      CODES.NETWORK_TIMEOUT,
    );
    const out = this.loginSem ? await this.loginSem.use(run) : await run();
    const row = out && out.row;
    if (!row || row.state !== 'ok' || !row.session) {
      const st = row && row.state;
      if (st === 'badpass' || st === 'closed' || st === 'notfound') {
        this.bridge.upsertAccount({ email: acc.email, state: 'dead' });
        throw new AppError(CODES.ACCOUNT_BANNED, `login rejected: ${st}`);
      }
      if (st === 'link') {
        const attempts = this.bridge.noteLinkAttempt(acc.email, fresh && fresh.key);
        const max = Math.max(1, Number(this.cfg.recon.linkMaxAttempts || 2));
        if (attempts >= max) {
          this.bridge.upsertAccount({ email: acc.email, state: 'needs_email', session: null });
          throw new AppError(CODES.NEEDS_EMAIL, `magic link ${attempts}/${max} on clean exits: require email confirmation`);
        }
        throw new AppError(CODES.PROXY_DEAD, `magic link ${attempts}/${max}: retry on another proxy`, { status: 200, noProxyPenalty: true });
      }
      if (st === 'tokfail' || st === 'noise' || st === 'block') {
        throw new AppError(CODES.NETWORK_TIMEOUT, `login could not mint a token: ${st}`);
      }
      throw new AppError(CODES.AUTH_INVALID, `login failed: ${st || 'no row'}`);
    }
    const ctx = SessionContext.fromLogin(row, fresh, this.cfg.recon.sessionTtlMs);
    this.bridge.upsertAccount({
      email: acc.email,
      state: 'valid',
      session: ctx.toJSON(),
      cookieAt: now(),
      lastLoginAt: now(),
      lastIp: row.session.ip || acc.last_ip || null,
      reviewCount: acc.review_count || (row.stats && row.stats.reviews) || 0,
    });
    this.bridge.resetLinkAttempts(acc.email);
    if (fresh) this.proxies.report(fresh, true, '200');
    return { ctx, profile: row.stats || null, proxy: fresh, reused: false };
  }

  async _resolve(alias, proxyUrl) {
    const cached = this.bridge.getTarget(alias);
    if (cached && cached.biz) return { biz: cached.biz, alias, name: cached.name || '' };
    const t = await withTimeout(this.adapter.resolve(alias, proxyUrl), this.cfg.timeouts.resolveMs, CODES.NETWORK_TIMEOUT);
    if (!t || !t.biz) throw new AppError(CODES.TARGET_CONDITION_NOT_MET, `cannot resolve business ${alias}`);
    this.bridge.upsertTarget({ alias, biz: t.biz, name: t.name || null });
    return t;
  }

  async tick(owner) {
    const t0 = now();
    const item = this.bridge.claim('recon', owner, this.filter);
    if (!item) return null;
    try {
      const payload = item.payload || {};
      const alias = payload.alias || item.target;
      if (!alias) throw new AppError(CODES.CONFIG_ERROR, 'item has no alias');
      const text = String(payload.text || '');
      if (text.trim().length < 10) throw new AppError(CODES.NO_TEXT, 'item has no review text (seed it first)');

      const acc = await this._loadAccount(item);
      const { ctx, profile, proxy, reused } = await this._session(acc);
      const target = payload.biz
        ? { biz: payload.biz, alias, name: payload.name || '' }
        : await this._resolve(alias, ctx.proxy_url);

      const rating = Math.max(1, Math.min(5, Number(payload.rating) || 5));
      const facts = {
        alias,
        biz: target.biz,
        name: target.name || '',
        rating,
        text,
        queueId: payload.queueId || null,
        session: ctx.toJSON(),
        profile: profile ? {
          reviews: Number(profile.reviews || 0),
          photos: Number(profile.photos || 0),
          friends: Number(profile.friends || 0),
          avatar: !!profile.avatar,
          elite: !!profile.elite,
        } : null,
        accountClass: accountClass(profile) || payload.accountClass || null,
        proxyKey: proxy ? proxy.key : 'direct',
        reconAt: new Date().toISOString(),
        reused,
      };

      if (!facts.biz || typeof facts.biz !== 'string') throw new AppError(CODES.VALIDATION_FAILED, 'recon.biz missing');
      if (ctx.expired()) throw new AppError(CODES.SESSION_EXPIRED, 'session expired during recon');
      assertRecon(facts);

      this.bridge.passRecon(item.id, { session: ctx.toJSON(), facts });
      if (proxy) this.proxies.report(proxy, true, '200');
      this.log.info('recon_pass', { id: item.id, account: item.account, alias, reused, ms: now() - t0 });
      return { id: item.id, state: 'RECON_PASSED', code: null, ms: now() - t0, mutated: false };
    } catch (e) {
      const info = classifyError(e);
      const attempts = Number(item.attempts_recon || 1);
      const permanent = info.permanent || attempts >= Number(this.cfg.recon.maxAttempts) + 2;
      let drift = null;

      if (info.code === CODES.SCHEMA_DRIFT && this.forensics) {
        const isDrift = e instanceof DriftError || e.name === 'DriftError';
        drift = await this.forensics.saveDrift({
          stage: 'recon',
          code: info.code,
          itemId: item.id,
          account: item.account,
          target: item.target,
          missing: isDrift ? e.missing : info.missing,
          status: e.status || (e.meta && e.meta.status),
          url: e.url || '',
          body: (isDrift ? e.body : (e.meta && e.meta.body)) || '',
        });
        this.bridge.markDrift(item.id, drift);
      }

      // Proxy dead: discard the session so the next attempt logs in elsewhere.
      if (info.code === CODES.PROXY_DEAD) {
        this.bridge.upsertAccount({ email: item.account, session: null, state: 'new' });
      }

      try {
        if (drift || permanent) {
          this.bridge.failRecon(item.id, { code: info.code, message: info.message, quarantine: true });
        } else {
          const next = now() + backoffMs(attempts, 800, 30000);
          this.bridge.failRecon(item.id, { code: info.code, message: info.message, nextRunAt: next });
        }
      } catch (e2) {
        this.log.warn('recon_persist_failed', { id: item.id, err: truncate(e2.message, 160) });
      }
      this.log.warn('recon_fail', {
        id: item.id, account: item.account, code: info.code,
        msg: truncate(info.message, 160), attempts, ms: now() - t0,
      });
      return {
        id: item.id, state: drift || permanent ? 'QUARANTINE' : 'RECON_FAILED',
        code: info.code, ms: now() - t0, mutated: false, drift: drift || null,
      };
    }
  }
}

module.exports = { ReconEngine, accountClass };
