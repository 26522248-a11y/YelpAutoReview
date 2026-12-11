'use strict';
// Recon engine (producer). Read-only against the platform: validate/login a
// session, resolve the target from the enriched `targets` row, freeze a
// SessionContext. It never posts reviews and never queries review buckets — the
// observer owns those reads.
//
// Geo is a precondition, not a guess: an account without city/tz/sticky proxy is
// refused (ACCOUNT_GEO_UNPINNED) and a target without biz/city/hours is refused
// (TARGET_NOT_ENRICHED). Both are permanent, so the item quarantines instead of
// spinning.

const { SessionContext } = require('../state/session');
const { classifyError, DriftError, AppError, CODES } = require('../core/errors');
const { assertRecon } = require('../core/schema');
const { withTimeout, backoffMs, now, truncate, sha1 } = require('../core/util');
const path = require('path');
const fs = require('fs');
const { deriveProfile, findMetro, stateName } = require('../core/geo');
const { citySuffix } = require('../state/proxies');
const { createExitGeo } = require('../net/exitGeo');

function accountClass(profile) {
  if (!profile) return null;
  const reviews = Number(profile.reviews || 0);
  if (profile.elite || reviews >= 50) return 'VIP';
  if (reviews <= 1 && !profile.avatar) return 'RISK';
  return 'NORMAL';
}

class ReconEngine {
  constructor(opts = {}) {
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
    this.keepBrowser = !!opts.keepBrowser;
    this.browserSessions = opts.browserSessions || null;
    this.exitGeo = opts.exitGeo || createExitGeo({ cfg: this.cfg, log: this.log, offline: !!opts.offline });
  }

  _profileDir(acc) {
    if (acc.profile_dir) return acc.profile_dir;
    const dir = path.join(this.cfg.profiles.dir, sha1(acc.email));
    this.bridge.upsertAccount({ email: acc.email, profileDir: dir });
    return dir;
  }

  _proxyFor(acc) {
    if (this.offline) return null;
    if (acc && acc.sticky_proxy_id) {
      const pinned = this.proxies.byId(acc.sticky_proxy_id);
      if (!pinned) {
        throw new AppError(CODES.PINNED_PROXY_DEAD, `pinned proxy missing: ${acc.sticky_proxy_id}`, {
          hint: 'Re-pin the account to a live exit: identity pin --proxy <host:port>.',
          account: acc.email, proxyId: acc.sticky_proxy_id,
        });
      }
      const health = typeof this.proxies.healthFor === 'function'
        ? this.proxies.healthFor(pinned)
        : { alive: true, dead: false, until: 0 };
      if (health.missing || health.dead) {
        throw new AppError(CODES.PINNED_PROXY_DEAD, `pinned proxy is dead: ${acc.sticky_proxy_id}`, {
          hint: 'Re-pin the account deliberately; do not let it rotate to a new metro.',
          account: acc.email, proxyId: acc.sticky_proxy_id,
        });
      }
      if (Number(health.until) > now()) {
        throw new AppError(CODES.PINNED_PROXY_COOLDOWN, `pinned proxy cooling down: ${acc.sticky_proxy_id}`, {
          retryAfterMs: Math.max(1000, Number(health.until) - now()),
          account: acc.email, proxyId: acc.sticky_proxy_id,
        });
      }
      // Gateway picks carry a per-account session suffix in `u`; proxy_session
      // preserves it because host:port alone cannot identify the exit. Legacy
      // rows stored the old key (or host:port) in this column, which is not a
      // username; never feed that back into proxy auth.
      const rawSession = String(acc.proxy_session || '');
      const sessionUser = rawSession
        && !rawSession.includes('|')
        && !/^[^:]+:\d+$/.test(rawSession)
        ? rawSession
        : null;
      return { ...pinned, u: sessionUser || pinned.u, key: pinned.key };
    }
    const px = this.proxies.pick({ ttl: this.cfg.recon.proxyTtlSec });
    if (!px) throw new AppError(CODES.PROXY_EXHAUSTED, 'proxy pool is empty');
    // First successful pick becomes the account's home exit — permanently.
    // The full key (host:port|kind|sha1(user)) and the exact session user are
    // both persisted so a gateway pin cannot collapse to the first entry.
    const stickyId = px.key || `${px.host}:${px.port}`;
    this.bridge.upsertAccount({
      email: acc.email, stickyProxyId: stickyId, proxySession: px.u || null,
    });
    acc.sticky_proxy_id = stickyId;
    acc.proxy_session = px.u || null;
    return px;
  }

  _linkRetryDelay() {
    const base = Math.max(60000, Number(this.cfg.recon.linkRotateMs) || 600000);
    const spread = Math.min(300000, Math.floor(base * 0.2));
    return base + Math.floor(Math.random() * spread);
  }

  // Magic link = dirty exit. Move the account to a different exit and retry,
  // but only when the new exit is provably in the account's metro/region: a
  // login that jumps geo is an ATO signature. Two provable forms exist:
  //   1) pool entries whose username carries `country/state/session` (the
  //      production gateway format) -> pick another entry in the same state;
  //   2) a gateway entry that accepts a `-city-<slug>` session suffix.
  // Anything else (static IP without geo metadata) is refused, never guessed.
  async _rotateLoginExit(acc, current) {
    if (this.offline || !this.proxies) return null;
    const city = acc.metro || (acc.city ? (findMetro(acc.city) || {}).city : null);
    if (!city) return null;
    if (current && typeof this.proxies.report === 'function') {
      try { this.proxies.report(current, false, 'LINK'); } catch (e) { /* health is best effort */ }
    }

    // 1) Geo-tagged static exits (the live pool format).
    const metro = findMetro(acc.city) || {};
    const state = stateName(metro.state);
    if (state && typeof this.proxies.pickSameGeo === 'function') {
      const px = this.proxies.pickSameGeo({ state, country: 'us', excludeKey: current && current.key });
      if (px) return this._pinLoginExit(acc, px);
    }

    // 2) Country-only pool: the credential cannot prove the state, so verify the
    // candidate exit's geo-IP (cached) before pinning. Unverifiable -> stop.
    if (metro.state && this.cfg.recon.verifyExitGeoOnRotate !== false
      && typeof this.proxies.pickByCountry === 'function') {
      const px = this.proxies.pickByCountry({ country: 'us', excludeKey: current && current.key });
      if (px) {
        const ok = this.exitGeo ? await this.exitGeo.verify(px, { state: metro.state, tz: acc.tz }) : false;
        this.log.info('login_link_exit_geo', { account: acc.email, exit: px.key, ok });
        return ok ? this._pinLoginExit(acc, px) : null;
      }
    }

    // 3) Session-suffix gateways (Oxylabs-style `user:pass`).
    if (typeof this.proxies.pick !== 'function') return null;
    const cityToken = citySuffix(city);
    if (!cityToken) return null;
    if (current && typeof this.proxies.byId === 'function') {
      const base = this.proxies.byId(current.key);
      // A static/explicit entry cannot change geo through a suffix.
      if (!base || base.explicit) return null;
    }
    let px = null;
    try { px = this.proxies.pick({ ttl: this.cfg.recon.proxyTtlSec, city }); } catch (e) { return null; }
    if (!px) return null;
    if (!String(px.u || '').includes(cityToken)) return null;
    return this._pinLoginExit(acc, px);
  }

  _pinLoginExit(acc, px) {
    const sameKey = String(px.key || '') === String(acc.sticky_proxy_id || '');
    const sameSession = String(px.u || '') === String(acc.proxy_session || '');
    if (sameKey && sameSession) return null;
    this.bridge.upsertAccount({
      email: acc.email, stickyProxyId: px.key, proxySession: px.u || null, session: null,
    });
    acc.sticky_proxy_id = px.key;
    acc.proxy_session = px.u || null;
    return px;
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
    // Sticky geo identity: metro is a permanent anchor. A city that drifts to a
    // different metro is a geo-jump signal, not a harmless update.
    const metro = acc.city ? findMetro(acc.city) : null;
    if (acc.metro && metro && metro.city !== acc.metro) {
      throw new AppError(CODES.ACCOUNT_GEO_UNPINNED, `account ${acc.email} metro moved ${acc.metro} -> ${metro.city}`, {
        hint: 'Geo-jumping is a hard signal. Re-pin the account deliberately, never let it drift.',
      });
    }
    if (!acc.city || !acc.tz || !acc.sticky_proxy_id) {
      throw new AppError(CODES.ACCOUNT_GEO_UNPINNED, `account ${acc.email} is missing city/tz/sticky_proxy_id`, {
        hint: 'Run: node agent/bin/cli.js identity --action pin --email <e> --city "<city>" --proxy <host:port>',
      });
    }
    // Derive the timezone/locale from the account's own metro instead of a
    // hardcoded fallback; persist so every later stage agrees.
    const derived = deriveProfile({ city: acc.city, fallbackTz: acc.tz, fallbackLocale: acc.locale });
    if (derived.confident && (acc.tz !== derived.tz || acc.metro !== derived.city || acc.locale !== derived.locale)) {
      this.bridge.upsertAccount({
        email: acc.email, tz: derived.tz, locale: derived.locale, metro: derived.city,
        proxySession: acc.sticky_proxy_id,
      });
      acc.tz = derived.tz;
      acc.locale = derived.locale;
      acc.metro = derived.city;
    }
    return acc;
  }

  async _session(acc, item) {
    const proxy = this._proxyFor(acc);
    const profileDir = this._profileDir(acc);
    let preBrowser = null;

    // 0) Persistent profile is the source of truth. Positive check only:
    //    /profile must land on /user_details with an auth cookie. If it lands on
    //    /login we keep the SAME browser and log in inside it.
    const hasProfile = fs.existsSync(profileDir) && fs.readdirSync(profileDir).length > 0;
    if (hasProfile && typeof this.adapter.openProfile === 'function') {
      const checkMs = Math.max(10000, Number(this.cfg.timeouts.profileCheckMs || 45000));
      let pre;
      const opening = this.adapter.openProfile({
        proxy, tz: acc.tz, locale: acc.locale, profileDir, ip: proxy && proxy.key,
        timeoutMs: Math.max(5000, checkMs - 20000),
      });
      try {
        pre = await withTimeout(opening, checkMs, CODES.NETWORK_TIMEOUT);
      } catch (e) {
        // Reap a browser that arrives after the deadline; it must not become an
        // orphan process holding the profile lock.
        opening.then(late => { try { late && late.browser && late.browser.close(); } catch (x) { /* ignore */ } }).catch(() => {});
        // A stalled probe is a transport/status problem, never proof that the
        // account is broken: retryable, and the browser is reaped if it lands late.
        const info = classifyError(e);
        this.log.warn('profile_check_unresolved', {
          account: acc.email, reason: 'timeout', code: info.code, ms: checkMs,
        });
        throw new AppError(CODES.NETWORK_TIMEOUT, `profile check did not resolve in ${checkMs}ms`, {
          hint: 'Re-run later with a different proxy; do not delete cookies or re-auth by hand.',
          profileCheck: { reason: 'timeout', elapsedMs: checkMs },
        });
      }
      if (pre && pre.loggedIn && pre.session && Array.isArray(pre.session.cookies) && pre.session.cookies.length) {
        const ctx = SessionContext.fromLogin({ session: pre.session }, proxy, this.cfg.recon.sessionTtlMs, { locale: acc.locale, tz: acc.tz });
        this.bridge.upsertAccount({
          email: acc.email, state: 'valid', session: ctx.toJSON(), cookieAt: now(),
          lastLoginAt: now(), lastIp: pre.session.ip || acc.last_ip || null, profileDir,
        });
        if (!this.keepBrowser) { try { pre.browser.close(); } catch (e) { /* ignore */ } }
        if (proxy) this.proxies.report(proxy, true, '200');
        if (typeof this.bridge.clearLinkAttempts === 'function') this.bridge.clearLinkAttempts(acc.email);
        this.log.info('profile_session_reused', { account: acc.email, url: pre.url });
        return { ctx, profile: null, proxy, reused: true, browser: this.keepBrowser ? pre.browser : null };
      }
      if (pre && pre.loginRequired) {
        preBrowser = pre.browser;
        this.log.info('profile_login_required', { account: acc.email, url: pre.url, reason: pre.reason || 'login' });
      } else {
        const st = (pre && pre.state) || {};
        try { pre.browser.close(); } catch (e) { /* ignore */ }
        this.log.warn('profile_check_unresolved', {
          account: acc.email,
          reason: (pre && (pre.reason || pre.error)) || 'unknown',
          url: st.url || (pre && pre.url) || '', title: st.title || '', status: st.status || 0,
          readyState: st.readyState || 'unknown', hasZss: !!st.hasZss, elapsedMs: st.elapsedMs || 0,
        });
        // Inconclusive is not evidence of a dead account. Retryable, no quarantine,
        // and accounts.state is left untouched.
        throw new AppError(CODES.NETWORK_TIMEOUT, `profile check inconclusive: ${(pre && (pre.reason || pre.error || pre.url)) || 'unknown'}`, {
          hint: 'Re-run later with a different proxy; do not delete cookies or re-auth by hand.',
          profileCheck: {
            reason: (pre && pre.reason) || 'unknown',
            url: st.url || '', title: st.title || '', status: st.status || 0,
            readyState: st.readyState || 'unknown', hasZss: !!st.hasZss, elapsedMs: st.elapsedMs || 0,
          },
        });
      }
    }

    // 1) Reuse a stored session, but only on the proxy it was minted on and only
    //    when the profile did not explicitly ask for a login.
    const stored = preBrowser ? null : SessionContext.fromStored(acc.session, null);
    if (stored && !stored.expired()) {
      const sameExit = !stored.proxy_url || stored.proxy_url === 'direct://'
        || !proxy || String(stored.proxy_url).includes(`${proxy.host}:${proxy.port}`);
      if (sameExit) {
        try {
          const chk = await withTimeout(this.adapter.validateSession(stored), this.cfg.timeouts.profileMs, CODES.NETWORK_TIMEOUT);
          if (chk && chk.ok) {
            if (typeof this.bridge.clearLinkAttempts === 'function') this.bridge.clearLinkAttempts(acc.email);
            return { ctx: stored, profile: chk.profile, proxy, reused: true, browser: null };
          }
          this.log.info('session_rejected', { account: acc.email });
        } catch (e) {
          const info = classifyError(e);
          if (info.code === CODES.PROXY_DEAD) {
            this.bridge.upsertAccount({ email: acc.email, session: null, state: 'new' });
            this.proxies && proxy && this.proxies.report(proxy, false, '407');
            this.log.warn('session_proxy_dead', { account: acc.email });
          } else if (![CODES.SESSION_EXPIRED, CODES.AUTH_INVALID].includes(info.code)) {
            throw e;
          }
        }
      }
    }

    // 2) Cold login through the login farm (headful Chrome, one lane).
    const run = () => withTimeout(
      this.adapter.login({
        email: acc.email, pass: acc.pass, proxy,
        tz: acc.tz, locale: acc.locale, profileDir,
        keepBrowser: this.keepBrowser, browser: preBrowser,
      }),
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
        // A magic link is an exit-reputation signal, not an account state. We
        // never write `needs_email` here: the item simply stays retryable and
        // chases another exit after the backoff. The counter is per account so a
        // new item cannot reset it; after `linkMaxAttempts` the budget renews
        // with a longer park instead of turning into a terminal verdict.
        const maxLink = Math.max(1, Number(this.cfg.recon.linkMaxAttempts) || 1);
        let seen = typeof this.bridge.recordLinkAttempt === 'function'
          ? this.bridge.recordLinkAttempt(acc.email)
          : 1;
        if (seen >= maxLink) {
          try { this.bridge.clearLinkAttempts(acc.email); } catch (e) { /* best effort */ }
          this.log.warn('login_link_budget_renew', { account: acc.email, seen, maxLink });
          seen = 0;
          throw new AppError(CODES.LINK_ROTATE_RETRY, `magic link persists after ${maxLink} exits; budget renewed and item parked`, {
            hint: 'No account state is written; the item retries on the next scheduled pass.',
            retryAfterMs: this._linkRetryDelay() * 3,
          });
        }
        const next = await this._rotateLoginExit(acc, proxy);
        if (next) {
          this.log.warn('login_link_rotate', {
            account: acc.email, seen, maxLink,
            from: proxy && proxy.key, to: next.key,
          });
          throw new AppError(CODES.LINK_ROTATE_RETRY, `magic link on a dirty exit; rotated within metro and will retry (${seen}/${maxLink})`, {
            hint: 'The item parks on the link retry backoff; no action needed.',
            rotated: true, retryAfterMs: this._linkRetryDelay(),
          });
        }
        this.log.warn('login_link_no_exit', { account: acc.email, seen, maxLink, metro: acc.metro || acc.city || null });
        throw new AppError(CODES.LINK_ROTATE_RETRY, 'magic link; no verifiable same-metro exit is available right now', {
          hint: 'The item parks and retries later; the account stays valid.',
          retryAfterMs: this._linkRetryDelay(),
        });
      }
      if (st === 'tokfail' || st === 'noise' || st === 'block') {
        // Verification challenge: stay on the pinned IP and cool down instead of
        // cycling proxies, which would look like credential stuffing.
        try { this.bridge.touchAccountAction(acc.email); } catch (e) { /* best effort */ }
        this.log.warn('ato_guard_stop', {
          account: acc.email, reason: st, proxy: proxy && proxy.key, noProxyRotation: true,
        });
        throw new AppError(CODES.NETWORK_TIMEOUT, `login could not mint a token: ${st} (no proxy rotation)`, {
          noProxyRotation: true,
        });
      }
      throw new AppError(CODES.AUTH_INVALID, `login failed: ${st || 'no row'}`);
    }
    const ctx = SessionContext.fromLogin(row, proxy, this.cfg.recon.sessionTtlMs, { locale: acc.locale, tz: acc.tz });
    this.bridge.upsertAccount({
      email: acc.email,
      state: 'valid',
      session: ctx.toJSON(),
      cookieAt: now(),
      lastLoginAt: now(),
      lastIp: row.session.ip || acc.last_ip || null,
      reviewCount: acc.review_count || (row.stats && row.stats.reviews) || 0,
      profileDir,
    });
    if (proxy) this.proxies.report(proxy, true, '200');
    if (typeof this.bridge.clearLinkAttempts === 'function') this.bridge.clearLinkAttempts(acc.email);
    return { ctx, profile: row.stats || null, proxy, reused: false, browser: out && out.browser ? out.browser : null };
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
      const { ctx, profile, proxy, reused, browser } = await this._session(acc, item);

      // Target must already be enriched by the observer.
      const cached = this.bridge.getTarget(alias);
      const biz = payload.biz || (cached && cached.biz);
      if (!biz || !cached || !cached.city || !cached.hours_json) {
        throw new AppError(CODES.TARGET_NOT_ENRICHED, `target ${alias} is not enriched`, {
          hint: 'Run: node agent/bin/cli.js observe --enrich --alias ' + alias,
        });
      }

      const rating = Math.max(1, Math.min(5, Number(payload.rating) || 5));
      const facts = {
        alias,
        biz,
        name: cached.name || payload.name || '',
        city: cached.city,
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

      if (browser && this.browserSessions) this.browserSessions.set(acc.email, browser);

      this.bridge.passRecon(item.id, { session: ctx.toJSON(), facts });
      if (proxy) this.proxies.report(proxy, true, '200');
      this.log.info('recon_pass', { id: item.id, account: item.account, alias, reused, ms: now() - t0 });
      return {
        id: item.id, state: 'RECON_PASSED', code: null, ms: now() - t0, mutated: false,
        liveBrowserHandle: !!(browser && this.browserSessions),
      };
    } catch (e) {
      const info = classifyError(e);
      const attempts = Number(item.attempts_recon || 1);
      // A magic-link rotation is a deliberate wait, not a failing item: it must
      // never quarantine for attempt count (the account counter owns that) and
      // must not feed the recon breaker.
      const linkRetry = info.code === CODES.LINK_ROTATE_RETRY;
      const permanent = linkRetry ? false : (info.permanent || attempts >= Number(this.cfg.recon.maxAttempts) + 2);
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

      if (info.code === CODES.PINNED_PROXY_COOLDOWN) {
        const waitMs = Math.max(1000, Number(e.meta && e.meta.retryAfterMs) || 60000);
        const next = now() + waitMs;
        try {
          this.bridge.deferRecon(item.id, { code: info.code, message: info.message, nextRunAt: next });
        } catch (e2) { /* lease raced */ }
        this.log.warn('recon_pinned_proxy_cooldown', {
          id: item.id, account: item.account, proxy: e.meta && e.meta.proxyId, retryAfterMs: waitMs,
        });
        return { id: item.id, state: 'RECON_FAILED', code: info.code, retryAfterMs: waitMs, ms: now() - t0, mutated: false };
      }

      if (info.code === CODES.PROXY_DEAD) {
        this.bridge.upsertAccount({ email: item.account, session: null, state: 'new' });
      }

      try {
        if (drift || permanent) {
          this.bridge.failRecon(item.id, { code: info.code, message: info.message, quarantine: true });
        } else {
          const requested = Number(e.meta && e.meta.retryAfterMs) || 0;
          const wait = linkRetry ? Math.max(requested, this._linkRetryDelay()) : backoffMs(attempts, 800, 30000);
          const next = now() + wait;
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
