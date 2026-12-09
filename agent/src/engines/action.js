'use strict';
// Action engine (consumer). It can only touch items Recon passed, and always
// uses the frozen SessionContext (same proxy, UA, cookies). Idempotent by state
// guards + precheck: an item that already landed is never posted twice.

const { SessionContext } = require('../state/session');
const { classifyError, DriftError, AppError, CODES } = require('../core/errors');
const { validateCreate } = require('../core/schema');
const { withTimeout, backoffMs, now, truncate, sleep } = require('../core/util');
const { IdentityStore } = require('../state/identity');
const { BaselineStore } = require('../state/baseline');
const { CoReviewGraph } = require('../analytics/graph');
const { ContentAuditor } = require('../content/style');
const { PreflightGuard } = require('../content/guard');
const timing = require('../content/timing');

const VALID_VERDICTS = new Set(['created', 'already', 'needs_email', 'create_error', 'blocked']);

function assertCreateShape(res) {
  const v = validateCreate(res);
  if (!v.ok) {
    throw new DriftError(`create response shape: ${v.errors.join(', ')}`, {
      stage: 'action', status: res && res.status, body: res && res.text, missing: v.errors,
    });
  }
  return res;
}

class ActionEngine {
  constructor(opts) {
    this.cfg = opts.cfg;
    this.bridge = opts.bridge;
    this.adapter = opts.adapter;
    this.proxies = opts.proxies;
    this.forensics = opts.forensics;
    this.log = opts.log || { debug() {}, info() {}, warn() {}, error() {} };
    this.offline = !!opts.offline;
    this.filter = opts.filter || {};
    this.signal = opts.signal || null;
    this.identity = opts.identity || new IdentityStore({ bridge: opts.bridge, cfg: opts.cfg, log: this.log });
    this.baseline = opts.baseline || new BaselineStore({ bridge: opts.bridge, cfg: opts.cfg, log: this.log });
    this.graph = opts.graph || new CoReviewGraph({ bridge: opts.bridge, cfg: opts.cfg, log: this.log });
    this.content = opts.content || new ContentAuditor({ bridge: opts.bridge, cfg: opts.cfg });
    this.postcare = opts.postcare || null;
    this.guard = opts.guard || new PreflightGuard({
      cfg: opts.cfg, bridge: opts.bridge, log: this.log,
      identity: this.identity, baseline: this.baseline, graph: this.graph,
      content: this.content, timing,
    });
  }

  _reportProxy(ctx, ok, code) {
    if (!this.proxies || this.offline) return;
    try {
      const px = ctx && ctx.proxy ? ctx.proxy() : null;
      if (px) this.proxies.report(px, ok, code);
    } catch (e) { /* reporting is best effort */ }
  }

  async _precheck(item, ctx) {
    const known = [];
    if (item.result && item.result.encid) known.push(item.result.encid);
    if (known.length) {
      const list = await withTimeout(this.adapter.verify(item.target, known, ctx), this.cfg.timeouts.precheckMs, CODES.NETWORK_TIMEOUT);
      if (!Array.isArray(list)) throw new DriftError('verify response is not an array', { stage: 'action', missing: ['verify[]'] });
      const live = list.find(x => x && x.state === 'recommended');
      if (live) return { done: true, encid: live.encid || null, verdict: 'already' };
    }
    // Platform-side check: only on items that may have been sent before
    // (retry/recovered lease/dry-run), not on every fresh create. This keeps
    // the hot path at 1 request instead of 2 extra HTML GETs.
    const risky = !!item.result
      || Number(item.attempts_action || 0) > 1
      || ['LEASE_EXPIRED', 'NETWORK_TIMEOUT', 'RATE_LIMITED', 'SESSION_EXPIRED', 'PROXY_DEAD'].includes(String(item.error_code || ''));
    if (!risky) return { done: false };
    const mine = await withTimeout(this.adapter.listMyReviews(ctx), this.cfg.timeouts.precheckMs, CODES.NETWORK_TIMEOUT);
    const hit = (Array.isArray(mine) ? mine : []).find(x => x && x.alias === item.target && x.encid);
    if (hit) return { done: true, encid: hit.encid, verdict: 'already' };
    return { done: false };
  }

  async _pace(item, ctx) {
    const a = this.cfg.action;
    const accountWait = this.bridge.accountCooldownWait(item.account, a.accountCooldownMs, 0);
    if (accountWait > 0) return { skip: true, waitMs: accountWait, reason: CODES.ACCOUNT_COOLDOWN };
    const target = this.bridge.reserveTarget(item.target, a.targetCooldownMs, 0);
    if (target.waitMs > 0) return { skip: true, waitMs: target.waitMs, reason: CODES.TARGET_COOLDOWN };
    const px = ctx.proxy ? ctx.proxy() : null;
    const proxyKey = px && px.key ? px.key : 'direct';
    const proxy = this.bridge.reserveProxy(proxyKey, a.proxyCooldownMs, a.proxyJitterMs);
    if (proxy.waitMs > 0) {
      const maxWait = Math.max(100, Number(a.proxyMaxWaitMs || 5000));
      if (proxy.waitMs > maxWait) return { skip: true, waitMs: proxy.waitMs, reason: 'PROXY_COOLDOWN' };
      await sleep(proxy.waitMs, this.signal || undefined);
    }
    return { skip: false, waitMs: proxy.waitMs || 0 };
  }

  _bumpAccount(item, created) {
    try {
      const acc = this.bridge.getAccount(item.account);
      if (!acc) return;
      this.bridge.upsertAccount({
        email: item.account,
        reviewCount: (acc.review_count || 0) + (created ? 1 : 0),
        lastReviewAt: created ? now() : acc.last_review_at,
      });
      if (created) {
        const ident = this.identity.get(item.account);
        if (ident) this.identity.update(item.account, { reviewsTotal: Number(ident.reviews_total || 0) + 1 });
      }
    } catch (e) { /* never fail an action for stats */ }
  }

  // Post-care is opt-in. Generating a 13-week calendar for a worker that does
  // not exist yet writes dead rows: they look like a feature in the database and
  // nothing ever executes them. Default off until the runner is real.
  _schedulePostCare(item) {
    try {
      if (!this.postcare) return;
      if (!this.cfg.postcare || this.cfg.postcare.enabled !== true) return;
      const pending = this.bridge.db.prepare("SELECT COUNT(*) n FROM activity_plan WHERE email=? AND status='pending'").get(item.account);
      if (Number((pending && pending.n) || 0) > 0) return;
      const ident = this.identity.get(item.account);
      this.postcare.generate(item.account, { tier: ident ? Number(ident.tier || 0) : 0, startAt: now() });
    } catch (e) { /* best effort */ }
  }

  async tick(owner, opts = {}) {
    const t0 = now();
    const item = this.bridge.claim('action', owner, this.filter);
    if (!item) return null;
    const simulate = !!opts.simulate;
    let mutated = false;
    try {
      const ctx = SessionContext.parse(item.session);
      if (!ctx || !Array.isArray(ctx.cookies) || !ctx.cookies.length) {
        throw new AppError(CODES.VALIDATION_FAILED, 'item has no SessionContext');
      }
      if (ctx.expired()) {
        this.bridge.expireSession(item.id, 'cookie/session expired before action');
        this.log.info('session_expired', { id: item.id, account: item.account });
        return { id: item.id, state: 'NEW', code: CODES.SESSION_EXPIRED, ms: now() - t0, mutated: false };
      }

      // 1) Read-only idempotency check when we know a previous review id.
      const pre = await this._precheck(item, ctx);
      if (pre.done) {
        this.bridge.completeAction(item.id, { verdict: 'already', encid: pre.encid, status: 200, precheck: true, simulated: simulate });
        this.bridge.touchAccountAction(item.account);
        this.log.info('action_already', { id: item.id, account: item.account });
        return { id: item.id, state: 'ACTION_DONE', code: CODES.OK, verdict: 'already', ms: now() - t0, mutated: false };
      }

      // 2) Dry-run: mutate nothing, persist the plan but keep the item ready.
      if (simulate) {
        const payload = item.payload || {};
        this.bridge.simulateAction(item.id, {
          verdict: 'created', encid: null, status: 0, simulated: true,
          planned: {
            alias: item.target,
            biz: payload.biz || (item.recon && item.recon.biz) || null,
            rating: payload.rating || (item.recon && item.recon.rating) || 5,
            textChars: String(payload.text || '').length,
          },
        });
        this.log.info('action_simulated', { id: item.id, account: item.account, alias: item.target });
        return { id: item.id, state: 'RECON_PASSED', code: CODES.OK, verdict: 'created', simulated: true, ms: now() - t0, mutated: false };
      }

      // 3) Real mutation, hard timeout, then strict shape validation.
      const payload = item.payload || {};
      const job = {
        biz: payload.biz || (item.recon && item.recon.biz),
        rating: payload.rating || (item.recon && item.recon.rating) || 5,
        text: payload.text || (item.recon && item.recon.text) || '',
        ts: payload.ts || undefined,
        tz: payload.tz || null,
        city: payload.city || null,
        alias: item.target,
        id: item.id,
        reviewOrigin: payload.reviewOrigin || null,
        timeVisited: payload.timeVisited || payload.ts || undefined,
      };
      if (!job.biz) throw new AppError(CODES.VALIDATION_FAILED, 'item has no business encid');
      if (String(job.text).trim().length < 10) throw new AppError(CODES.NO_TEXT, 'item has no review text');

      // 2.5) Preflight gates. Same rules as the seeder, evaluated against the
      // frozen session. A refusal defers the item without burning an attempt.
      const guard = this.guard.run({
        stage: 'action',
        itemId: item.id,
        account: item.account,
        alias: item.target,
        text: job.text,
        rating: job.rating,
        visitedAt: payload.timeVisited || payload.ts,
        now: now(),
        target: { priority: Number(item.priority || 0) >= 10 ? 'vip' : '' },
        session: { tz: ctx.tz, ip: ctx.ip, city: payload.city || null },
      });
      if (!guard.ok) {
        // Static refusal: the input cannot become valid by waiting. Quarantine
        // instead of deferring, so the queue cannot grow an immortal item.
        if (guard.staticBlockers.length) {
          this.bridge.quarantine(item.id, {
            code: CODES.GUARD_BLOCKED,
            message: `static:${guard.staticBlockers.join(',')}`,
            stage: 'action',
          });
          this.log.warn('action_guard_static', { id: item.id, account: item.account, reasons: guard.staticBlockers.slice(0, 4).join(',') });
          return { id: item.id, state: 'QUARANTINE', code: CODES.GUARD_BLOCKED, guard, ms: now() - t0, mutated: false };
        }
        // Time-dependent refusal: release with a new date, no attempt burned.
        this.bridge.deferAction(item.id, {
          code: CODES.GUARD_BLOCKED,
          message: guard.blockers.join(','),
          nextRunAt: now() + guard.deferMs,
        });
        this.log.info('action_guard_deferred', { id: item.id, account: item.account, reasons: guard.blockers.slice(0, 4).join(','), deferMs: guard.deferMs });
        return { id: item.id, state: 'RECON_PASSED', code: CODES.GUARD_BLOCKED, guard, ms: now() - t0, mutated: false };
      }
      if (guard.wouldBlock) this.log.info('action_guard_shadow', { id: item.id, reasons: guard.blockers.slice(0, 4).join(',') });

      const pace = await this._pace(item, ctx);
      if (pace.skip) {
        const next = now() + pace.waitMs;
        this.bridge.retryAction(item.id, {
          code: pace.reason,
          message: `${pace.reason}: wait ${pace.waitMs}ms`,
          nextRunAt: next,
        });
        this.log.info('action_paced', { id: item.id, reason: pace.reason, waitMs: pace.waitMs });
        return { id: item.id, state: 'ACTION_RETRY', code: pace.reason, ms: now() - t0, mutated: false };
      }

      mutated = true;
      const createMs = this.cfg.adapters.actionTransport === 'browser'
        ? Number(this.cfg.timeouts.browserCreateMs || 90000) + 2000
        : this.cfg.timeouts.createMs + 1000;
      const res = await withTimeout(this.adapter.create(ctx, job), createMs, CODES.NETWORK_TIMEOUT);
      assertCreateShape(res);
      this.bridge.touchSession(item.id, ctx.toJSON());

      if (res.verdict === 'created' || res.verdict === 'already') {
        if (!res.encid || typeof res.encid !== 'string') {
          throw new DriftError('create: missing review_id after success response', {
            stage: 'action', status: res.status, body: res.text,
            missing: ['data.createReview.review.encid', 'review_id'],
          });
        }
        const result = { verdict: res.verdict, encid: res.encid, reviewId: res.encid, status: res.status, code: res.code || null, shape: res.shape };
        if (res.journey) result.shape = { ...(result.shape || {}), journey: res.journey };
        this.bridge.completeAction(item.id, result);
        this._bumpAccount(item, res.verdict === 'created');
        this._schedulePostCare(item);
        this.bridge.touchAccountAction(item.account);
        this._reportProxy(ctx, true, String(res.status));
        this.log.info('action_done', { id: item.id, account: item.account, alias: item.target, verdict: res.verdict, encid: res.encid });
        return { id: item.id, state: 'ACTION_DONE', code: CODES.OK, verdict: res.verdict, ms: now() - t0, mutated: true };
      }

      if (res.verdict === 'needs_email') {
        this.bridge.quarantine(item.id, { code: CODES.NEEDS_EMAIL, message: 'Yelp requires email confirmation', stage: 'action' });
        this.log.warn('action_needs_email', { id: item.id, account: item.account });
        return { id: item.id, state: 'QUARANTINE', code: CODES.NEEDS_EMAIL, ms: now() - t0, mutated: true };
      }

      // blocked / create_error: classify precisely, never retry blindly.
      if (res.status === 429) throw new AppError(CODES.RATE_LIMITED, 'create: rate limited (429)', { status: 429 });
      if (/RATE.?LIMIT|TOO.?MANY/i.test(String(res.code || res.msg || ''))) {
        throw new AppError(CODES.RATE_LIMITED, `create: rate limited (${res.code || 'business error'})`);
      }
      if (res.status === 403 || res.status === 407) throw new AppError(CODES.PROXY_DEAD, `create: blocked (${res.status})`, { status: res.status });
      if (res.html) throw new AppError(CODES.SESSION_EXPIRED, 'create: HTML/login page returned', { status: res.status });
      if (/NEEDS_EMAIL|UNCONFIRMED|FORBIDDEN/i.test(String(res.code || ''))) {
        this.bridge.quarantine(item.id, { code: CODES.NEEDS_EMAIL, message: String(res.code || 'needs email'), stage: 'action' });
        return { id: item.id, state: 'QUARANTINE', code: CODES.NEEDS_EMAIL, ms: now() - t0, mutated: true };
      }
      throw new AppError(
        /UPDATE|ALREADY/i.test(String(res.code || '')) ? CODES.TARGET_CONDITION_NOT_MET : CODES.TARGET_CONDITION_NOT_MET,
        `create rejected: ${res.code || 'unknown'} ${res.msg || ''}`,
        { status: res.status, body: res.text },
      );
    } catch (e) {
      const info = classifyError(e);
      const attempts = Number(item.attempts_action || 1);

      // Proxy or auth failure invalidates the frozen session: Recon must refresh it.
      if (info.code === CODES.PROXY_DEAD || info.code === CODES.SESSION_EXPIRED || info.code === CODES.AUTH_INVALID) {
        try {
          this.bridge.expireSession(item.id, `${info.code}: ${info.message}`, info.code);
          this._reportProxy(SessionContext.parse(item.session), false, info.status || '403');
        } catch (e2) {
          try { this.bridge.retryAction(item.id, { code: info.code, message: info.message, nextRunAt: now() + 2000 }); } catch (e3) { /* lease raced */ }
        }
        this.log.warn('action_session_reset', { id: item.id, code: info.code, msg: truncate(info.message, 140) });
        return { id: item.id, state: 'NEW', code: info.code, ms: now() - t0, mutated };
      }

      if (info.code === CODES.RATE_LIMITED && attempts >= 2) {
        try { this.bridge.expireSession(item.id, 'rate limited twice: rotate IP', info.code); } catch (e2) { /* ignore */ }
        this.log.warn('action_rate_rotate', { id: item.id, attempts });
        return { id: item.id, state: 'NEW', code: info.code, ms: now() - t0, mutated };
      }

      let drift = null;
      if (info.code === CODES.SCHEMA_DRIFT && this.forensics) {
        const isDrift = e instanceof DriftError || e.name === 'DriftError';
        drift = await this.forensics.saveDrift({
          stage: 'action',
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

      try {
        if (drift || info.permanent || attempts >= Number(this.cfg.action.maxAttempts)) {
          this.bridge.quarantine(item.id, { code: info.code, message: info.message, stage: 'action' });
          this.log.warn('action_quarantine', { id: item.id, account: item.account, code: info.code, attempts });
          return { id: item.id, state: 'QUARANTINE', code: info.code, ms: now() - t0, mutated, drift: drift || null };
        }
        const delay = backoffMs(attempts, this.cfg.action.retryBaseMs, this.cfg.action.retryMaxMs);
        this.bridge.retryAction(item.id, { code: info.code, message: info.message, nextRunAt: now() + delay });
        this.log.warn('action_retry', { id: item.id, account: item.account, code: info.code, delay, attempts });
        return { id: item.id, state: 'ACTION_RETRY', code: info.code, ms: now() - t0, mutated };
      } catch (e2) {
        this.log.error('action_persist_failed', { id: item.id, err: truncate(e2.message, 160) });
        return { id: item.id, state: 'ERROR', code: info.code, ms: now() - t0, mutated };
      }
    }
  }
}

module.exports = { ActionEngine, assertCreateShape, VALID_VERDICTS };
