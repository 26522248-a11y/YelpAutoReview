'use strict';
// Action engine (consumer). It can only touch items Recon passed, and always
// uses the frozen SessionContext (same proxy, UA, cookies). Idempotent by state
// guards + precheck: an item that already landed is never posted twice.

const { SessionContext } = require('../state/session');
const { classifyError, DriftError, AppError, CODES } = require('../core/errors');
const { validateCreate } = require('../core/schema');
const { withTimeout, backoffMs, now, truncate, sleep } = require('../core/util');
const { IdentityStore } = require('../state/identity');
const policy = require('../core/policy');
const { sampleTimeVisited, hoursFromText } = require('../content/timing');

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
    this.browserSessions = opts.browserSessions || null;
    this.identity = opts.identity || new IdentityStore({ bridge: opts.bridge, cfg: opts.cfg, log: this.log });
  }

  _reportProxy(ctx, ok, code) {
    if (!this.proxies || this.offline) return;
    try {
      const px = ctx && ctx.proxy ? ctx.proxy() : null;
      if (px) this.proxies.report(px, ok, code);
    } catch (e) { /* reporting is best effort */ }
  }

  // Pacing comes from core/policy — the same functions the seeder uses, so a
  // job cannot pass seed and then be refused by a different number here.
  async _pace(item, ctx) {
    const a = this.cfg.action;
    const account = this.bridge.getAccount(item.account) || { email: item.account };
    const target = this.bridge.getTarget(item.target) || {};
    const verdict = policy.preflight({
      cfg: this.cfg, account, target, alias: item.target,
      text: (item.payload && item.payload.text) != null ? item.payload.text : null,
      nowMs: now(), bridge: this.bridge,
    });
    const wait = verdict.blockers.find(b => Number(b.waitMs) > 0);
    if (wait) return { skip: true, waitMs: Number(wait.waitMs), reason: wait.code };
    const staticBlock = verdict.blockers.find(b => !(Number(b.waitMs) > 0));
    if (staticBlock) return { skip: false, blocked: staticBlock };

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

  // Take ownership of a live browser handle (recon may have left one). Removing
  // it from the registry before use means every early return is safe: the tick's
  // finally block always closes it. Supports both BrowserSessions (TTL-aware)
  // and a plain Map used by tests/callers.
  _takeHandle(email) {
    if (!this.browserSessions) return null;
    let h = null;
    if (typeof this.browserSessions.take === 'function') {
      h = this.browserSessions.take(email);
    } else {
      if (!this.browserSessions.has(email)) return null;
      h = this.browserSessions.get(email);
      this.browserSessions.delete(email);
    }
    return h && h.handle ? h.handle : h;
  }

  _closeHandle(h) {
    if (!h) return;
    try { if (typeof h.close === 'function') h.close(); } catch (e) { /* already gone */ }
    try { if (h.chrome && h.chrome.pid) process.kill(h.chrome.pid); } catch (e) { /* ignore */ }
  }

  // The author's own review list is the only positive proof that a mutation
  // landed when the submit response was lost. It never reads another user's
  // bucket and it is only called for a retry, a timeout, or an edit CTA.
  async _existingReview(ctx, item) {
    if (!this.adapter || typeof this.adapter.listMyReviews !== 'function') return null;
    try {
      const list = await this.adapter.listMyReviews(ctx);
      const alias = String(item.target || (item.payload && item.payload.alias) || '');
      const hit = (Array.isArray(list) ? list : []).find(r => r && String(r.alias || '') === alias);
      return hit || null;
    } catch (e) {
      this.log.warn('action_reconcile_failed', { id: item.id, err: truncate(e.message, 160) });
      return null;
    }
  }

  _completeAlready(item, hit, via, mutated, timeVisited) {
    const encid = hit && hit.encid ? String(hit.encid) : null;
    const result = {
      verdict: 'already',
      encid,
      reviewId: encid,
      status: 200,
      code: encid ? null : 'CANNOT_CREATE_REVIEW_UPDATE',
      via,
      timeVisited: Number(timeVisited) || null,
      shape: { kind: 'reconcile' },
    };
    this.bridge.completeAction(item.id, result, {
      outbox: !!(this.cfg.legacyOutbox && this.cfg.legacyOutbox.enabled === true),
    });
    this.bridge.touchAccountAction(item.account);
    if (encid) this._scheduleObserver(item, encid);
    this.log.info('action_already_reconciled', {
      id: item.id, account: item.account, alias: item.target, encid, via,
    });
    return {
      id: item.id, state: 'ACTION_DONE', code: CODES.OK, verdict: 'already',
      mutated: !!mutated, via,
    };
  }

  // Four cohort checks per review, executed later by the anonymous observer.
  _scheduleObserver(item, encid) {
    try {
      if (!encid) return;
      const counts = this.cfg.observer && this.cfg.observer.cohortsDays ? this.cfg.observer.cohortsDays : [1, 3, 7, 30];
      // Cohorts are grouped by experiment config, never by account identity:
      // an email in config_tag both splits every GROUP BY and leaks the author
      // into the "anonymous" observer table.
      const version = (this.cfg.observer && this.cfg.observer.configTag) || 'v1-anti-filter';
      const tag = `${this.cfg.adapters.actionTransport || 'impit'}|${version}`;
      this.bridge.scheduleObserverChecks(item.id, item.target, encid, counts, tag);
    } catch (e) { /* scheduling must never fail an action */ }
  }

  async tick(owner, opts = {}) {
    const t0 = now();
    const item = this.bridge.claim('action', owner, this.filter);
    if (!item) return null;
    const handle = this._takeHandle(item.account);
    let mutated = false;
    let visitTs = null;
    let ctx = null;
    let submitStarted = false;
    try {
      ctx = SessionContext.parse(item.session);
      if (!ctx || !Array.isArray(ctx.cookies) || !ctx.cookies.length) {
        throw new AppError(CODES.VALIDATION_FAILED, 'item has no SessionContext');
      }
      if (ctx.expired()) {
        this.bridge.expireSession(item.id, 'cookie/session expired before action');
        this.log.info('session_expired', { id: item.id, account: item.account });
        return { id: item.id, state: 'NEW', code: CODES.SESSION_EXPIRED, ms: now() - t0, mutated: false };
      }

      // 3) Real mutation, hard timeout, then strict shape validation.
      // A retry may be the last survivor of a submit whose response was lost.
      // Reconcile the author's own review list BEFORE submitting again.
      const payload = item.payload || {};
      const acc = this.bridge.getAccount(item.account) || {};
      const target = this.bridge.getTarget(item.target) || {};
      // timeVisited is sampled here, at execution time. Hours come from the DB,
      // then from the /biz page already opened by the journey, then 11:00-20:00.
      // There is deliberately no separate browser/readHours probe: the action
      // must keep one Chrome (distinctPids=1) and the natural search->biz->CTA path.
      const hours = policy.parseHours(target.hours_json);
      const defaultHours = { open: 11, close: 20, days: [0, 1, 2, 3, 4, 5, 6] };
      let visitTsValue = Number(payload.timeVisited || payload.ts || 0)
        || sampleTimeVisited({
          now: Date.now(),
          seed: `action:${item.id}:${item.attempts_action || 1}`,
          hours: hours || defaultHours,
          minDays: 1,
          maxDays: 21,
        }).ts;
      visitTs = visitTsValue;
      // The browser reports the hours it read on /biz; recompute the visit before
      // submit and repair the target row for the next item.
      const resolveVisit = hoursText => {
        const parsed = policy.parseHours(hoursText) || hoursFromText(String(hoursText || ''));
        if (!parsed) return null;
        this.bridge.upsertTarget({ alias: item.target, hoursJson: JSON.stringify(parsed) });
        this.log.info('target_hours_backfill', { id: item.id, alias: item.target, source: 'journey' });
        const ts = sampleTimeVisited({
          now: Date.now(), seed: `action:${item.id}:${item.attempts_action || 1}`,
          hours: parsed, minDays: 1, maxDays: 21,
        }).ts;
        visitTs = ts;
        visitTsValue = ts;
        return ts;
      };
      if (Number(item.attempts_action || 1) > 1) {
        const existing = await this._existingReview(ctx, item);
        if (existing) return this._completeAlready(item, existing, 'pre-retry-reconcile', false, visitTs);
      }
      const job = {
        biz: payload.biz || (item.recon && item.recon.biz),
        rating: payload.rating || (item.recon && item.recon.rating) || 5,
        text: payload.text || (item.recon && item.recon.text) || '',
        ts: visitTsValue,
        tz: acc.tz || payload.tz || null,
        locale: acc.locale || 'en-US',
        city: acc.city || target.city || payload.city || null,
        profileDir: acc.profile_dir || null,
        alias: item.target,
        id: item.id,
        reviewOrigin: payload.reviewOrigin || null,
        timeVisited: visitTsValue,
        resolveVisit: hours ? undefined : resolveVisit,
        handle,
      };
      if (!job.biz) throw new AppError(CODES.VALIDATION_FAILED, 'item has no business encid');
      if (String(job.text).trim().length < 10) throw new AppError(CODES.NO_TEXT, 'item has no review text');

      // The target slot is reserved at the submit boundary, never before it.
      // A browser create calls onPhase('submit') immediately before the click;
      // non-browser transports reserve just before their request.
      const targetCooldown = policy.targetCooldownMs(this.cfg, target.review_count, item.target);
      const reserveTargetSlot = () => {
        const slot = this.bridge.reserveTarget(item.target, targetCooldown, 0);
        if (slot.waitMs > 0) {
          throw new AppError(CODES.TARGET_COOLDOWN, `target cooldown ${slot.waitMs}ms`, {
            retryAfterMs: slot.waitMs,
          });
        }
        submitStarted = true;
      };
      job.onPhase = phase => { if (phase === 'submit') reserveTargetSlot(); };

      const pace = await this._pace(item, ctx);
      if (pace.blocked) {
        // Static refusal: no timer can fix it, so quarantine instead of spinning.
        this.bridge.quarantine(item.id, {
          code: pace.blocked.code,
          message: pace.blocked.message,
          stage: 'action',
        });
        this.log.warn('action_policy_blocked', { id: item.id, account: item.account, code: pace.blocked.code });
        return { id: item.id, state: 'QUARANTINE', code: pace.blocked.code, ms: now() - t0, mutated: false };
      }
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

      const createMs = this.cfg.adapters.actionTransport === 'browser'
        ? Number(this.cfg.timeouts.browserCreateMs || 90000) + 2000
        : this.cfg.timeouts.createMs + 1000;
      if (this.cfg.adapters.actionTransport !== 'browser') reserveTargetSlot();
      const ac = new AbortController();
      const abortTimer = setTimeout(() => ac.abort(), createMs);
      let res;
      try {
        res = await withTimeout(
          this.adapter.create(ctx, { ...job, signal: ac.signal }),
          createMs + 250,
          CODES.NETWORK_TIMEOUT,
        );
      } finally {
        clearTimeout(abortTimer);
      }
      mutated = true;
      assertCreateShape(res);
      if (!hours && res && res.journey && res.journey.hours) {
        const parsed = hoursFromText(res.journey.hours);
        if (parsed) {
          this.bridge.upsertTarget({ alias: item.target, hoursJson: JSON.stringify(parsed) });
          this.log.info('target_hours_backfill', { id: item.id, alias: item.target, source: 'journey' });
        }
      }
      this.bridge.touchSession(item.id, ctx.toJSON());

      if (res.verdict === 'created' || res.verdict === 'already') {
        if (res.verdict === 'already' && (!res.encid || typeof res.encid !== 'string')) {
          // CANNOT_CREATE_REVIEW_UPDATE: the review already exists but the platform
          // does not return its encid here. Trust the explicit code, not a 200.
          this.bridge.completeAction(item.id, { verdict: 'already', encid: null, status: res.status, code: res.code || 'CANNOT_CREATE_REVIEW_UPDATE', via: res.via || null, shape: res.shape }, { outbox: !!(this.cfg.legacyOutbox && this.cfg.legacyOutbox.enabled === true) });
          this.bridge.touchAccountAction(item.account);
          this.log.info('action_already_update', { id: item.id, account: item.account, code: res.code || null });
          return { id: item.id, state: 'ACTION_DONE', code: CODES.OK, verdict: 'already', ms: now() - t0, mutated: false };
        }
        if (!res.encid || typeof res.encid !== 'string') {
          throw new DriftError('create: missing review_id after success response', {
            stage: 'action', status: res.status, body: res.text,
            missing: ['data.createReview.review.encid', 'review_id'],
          });
        }
        const result = { verdict: res.verdict, encid: res.encid, reviewId: res.encid, status: res.status, code: res.code || null, via: res.via || null, timeVisited: Number(visitTs) || null, shape: res.shape };
        if (res.journey) result.shape = { ...(result.shape || {}), journey: res.journey };
        this.bridge.completeAction(item.id, result, { outbox: !!(this.cfg.legacyOutbox && this.cfg.legacyOutbox.enabled === true) });
        this._bumpAccount(item, res.verdict === 'created');
        this.bridge.touchAccountAction(item.account);
        this._scheduleObserver(item, res.encid);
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

      // The target slot was unavailable at the submit boundary. Release the
      // item for exactly that window; this is not a drift and does not reserve
      // the target itself (reserveTarget only writes when the slot is free).
      if (info.code === CODES.TARGET_COOLDOWN) {
        const waitMs = Math.max(1000, Number(e.meta && e.meta.retryAfterMs) || 5000);
        try {
          this.bridge.retryAction(item.id, {
            code: info.code,
            message: info.message,
            nextRunAt: now() + waitMs,
          });
        } catch (e2) { /* lease raced */ }
        this.log.info('action_target_paced', { id: item.id, waitMs });
        return { id: item.id, state: 'ACTION_RETRY', code: info.code, ms: now() - t0, mutated };
      }

      // A timeout may happen after the submit click. Reconcile before any
      // retry so a landed review becomes ACTION_DONE/already instead of a
      // second submission that later reads as an edit-CTA drift.
      if ([CODES.NETWORK_TIMEOUT, CODES.TIMEOUT].includes(info.code) && ctx && (submitStarted || attempts > 1)) {
        const existing = await this._existingReview(ctx, item);
        if (existing) return this._completeAlready(item, existing, 'timeout-reconcile', submitStarted, visitTs);
      }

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
      if ([CODES.CHALLENGE_BLOCKED, CODES.PAGE_LOAD_INCOMPLETE].includes(info.code) && this.forensics) {
        try {
          const snap = await this.forensics.saveDrift({
            stage: 'action', code: info.code, itemId: item.id, account: item.account, target: item.target,
            missing: [info.code], url: e.url || (e.meta && e.meta.url), status: e.status || (e.meta && e.meta.status),
            body: (e.body || (e.meta && e.meta.body)) || '', journey: (e.meta && e.meta.journey) || null,
          });
          this.log.warn('action_page_blocked', { id: item.id, code: info.code, url: e.url || (e.meta && e.meta.url), journey: (e.meta && e.meta.journey) || null, snapshot: snap && snap.file });
        } catch (e3) { /* snapshot is best effort */ }
      }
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
          // Journey + submit diagnostics belong with the drift: the next agent
          // must see where it navigated and what the submit attempt did.
          journey: (e.meta && e.meta.journey) || null,
          submitAttempt: (e.meta && e.meta.submitAttempt) || null,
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
    } finally {
      this._closeHandle(handle);
    }
  }
}

module.exports = { ActionEngine, assertCreateShape, VALID_VERDICTS };
