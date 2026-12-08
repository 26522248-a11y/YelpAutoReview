'use strict';
// TẦNG 2 — ACTION ENGINE (Consumer). Chỉ xử lý item đã RECON_PASSED.
// Bắt buộc dùng đúng SessionContext (proxy + UA + cookie) do Recon tạo.
const C = require('../../autoreview/lib/core');
const Y = require('../../pipeline/lib/yelp');
const { Client } = require('../../pipeline/lib/http');
const { SessionContext } = require('./session');
const { PipelineError, CODES, classify } = require('./errors');
const { validateCreate, validateVerify } = require('./schema');
const { withTimeout, backoffMs, now } = require('./util');

function shapeOf(text) {
  let keys = [];
  try {
    const j = JSON.parse(text);
    const node = Array.isArray(j) ? j[0] : j;
    keys = Object.keys(node || {}).sort().slice(0, 12);
  } catch (e) {
    keys = /^\s*</.test(String(text || '')) ? ['<html>'] : ['<unparsed>'];
  }
  return { keys, len: String(text || '').length };
}

class ActionWorker {
  constructor(o) {
    this.bridge = o.bridge;
    this.cfg = o.cfg;
    this.forensics = o.forensics;
    this.log = o.log || (() => {});
    this.deps = Object.assign({
      // Kiểm tra nhanh trước khi action: nếu review đã sống thì không gửi lại.
      precheck: async (item, ctx) => {
        const alias = item.target;
        const known = [];
        if (item.result && item.result.encid) known.push(item.result.encid);
        try {
          const rv = C.read('reviews').find(r => r.alias === alias && r.email === item.account && r.encid && r.state !== 'deleted');
          if (rv && !known.includes(rv.encid)) known.push(rv.encid);
        } catch (e) {}
        if (!known.length) return { done: false };
        const client = new Client({ proxy: ctx.proxy(), host: Y.HOST, ua: ctx.user_agent, timeout: this.cfg.action.precheckTimeoutMs });
        try {
          const list = await withTimeout(Y.verify(alias, known, { client }), this.cfg.action.precheckTimeoutMs, 'NETWORK_TIMEOUT');
          const v = validateVerify(list);
          if (!v.ok) throw new PipelineError(CODES.SCHEMA_DRIFT, 'verify schema: ' + v.errors.join(','));
          const live = list.find(x => x.state === 'recommended');
          return live ? { done: true, encid: live.encid, verdict: 'already' } : { done: false, known: list };
        } finally { client.close(); }
      },
      create: async (item, ctx) => {
        const client = new Client({ proxy: ctx.proxy(), host: Y.HOST, ua: ctx.user_agent, timeout: this.cfg.action.createTimeoutMs });
        try {
          const job = {
            biz: item.payload.biz || item.recon.biz,
            rating: item.payload.rating || item.recon.rating || 5,
            text: item.payload.text || item.recon.text,
            ts: item.payload.ts || undefined,
          };
          const res = await Y.create(client, ctx.yelpSession(), job);
          res.shape = shapeOf(res.text);
          if (res.status === 403 || res.status === 429) res.verdict = 'blocked', res.blocked = true;
          return res;
        } finally { client.close(); }
      },
      syncLegacy: (item, result) => {
        if (!this.cfg.legacy.syncReview) return;
        try {
          if (result.encid) {
            C.upsert('reviews', x => x.encid, {
              encid: result.encid, alias: item.target, email: item.account,
              rating: item.payload.rating || item.recon.rating || 5,
              text: item.payload.text || item.recon.text || '',
              state: 'pending', ip: item.recon.session.ip || null, postedAt: new Date().toISOString(),
            });
          }
          const q = C.read('queue').find(x => x.alias === item.target);
          if (q && result.verdict === 'created') C.upsert('queue', x => x.id, { ...q, done: (q.done || 0) + 1, updatedAt: new Date().toISOString() });
          const acc = C.find('accounts', x => x.email === item.account);
          if (acc) C.upsert('accounts', x => x.email, { ...acc, lastReviewAt: result.verdict === 'created' ? new Date().toISOString() : acc.lastReviewAt, reviewCount: (acc.reviewCount || 0) + (result.verdict === 'created' ? 1 : 0) });
        } catch (e) { this.log('legacy_sync_fail', { err: String(e.message).slice(0, 160) }); }
      },
    }, o.deps || {});
  }

  async tick(owner, opts = {}) {
    const t0 = now();
    const item = this.bridge.claim('action', owner);
    if (!item) return null;
    const simulate = !!opts.simulate;
    try {
      const ctx = SessionContext.parse(item.session);
      if (!ctx) throw new PipelineError(CODES.SCHEMA_DRIFT, 'thiếu SessionContext');
      if (ctx.expired()) {
        this.bridge.expireSession(item.id, 'cookie/session hết hạn');
        this.log('session_expired', { id: item.id, email: item.account });
        return { id: item.id, state: 'NEW', code: 'SESSION_EXPIRED', ms: now() - t0 };
      }

      // 1) Idempotency precheck (read-only).
      const pre = await withTimeout(this.deps.precheck(item, ctx), this.cfg.action.precheckTimeoutMs, 'NETWORK_TIMEOUT');
      if (pre && pre.done) {
        this.bridge.completeAction(item.id, { verdict: 'already', encid: pre.encid || null, status: 200, precheck: true, simulated: simulate });
        this.deps.syncLegacy(item, { verdict: 'already', encid: pre.encid || null });
        this.log('action_already', { id: item.id, email: item.account });
        return { id: item.id, state: 'ACTION_DONE', code: 'OK', verdict: 'already', ms: now() - t0 };
      }

      // 2) Dry-run: mô phỏng, không gửi mutation.
      if (simulate) {
        this.bridge.completeAction(item.id, { verdict: 'created', encid: null, status: 0, simulated: true, planned: { alias: item.target, biz: item.payload.biz || item.recon.biz, rating: item.payload.rating || 5 } });
        this.log('action_simulated', { id: item.id, email: item.account, alias: item.target });
        return { id: item.id, state: 'ACTION_DONE', code: 'OK', verdict: 'created', simulated: true, ms: now() - t0 };
      }

      // 3) Action thật, timeout cứng.
      const res = await withTimeout(this.deps.create(item, ctx), this.cfg.action.createTimeoutMs + 2000, 'NETWORK_TIMEOUT');
      const v = validateCreate(res);
      if (!v.ok) {
        this.forensics.save({ itemId: item.id, stage: 'action', code: CODES.SCHEMA_DRIFT, message: v.errors.join(','), meta: { item, status: res && res.status }, body: res && res.text });
        throw new PipelineError(CODES.SCHEMA_DRIFT, 'create schema: ' + v.errors.join(','));
      }

      if (res.verdict === 'created' || res.verdict === 'already') {
        const result = { verdict: res.verdict, encid: res.encid || null, status: res.status, code: res.code || null, shape: res.shape };
        this.bridge.completeAction(item.id, result);
        this.deps.syncLegacy(item, result);
        this.log('action_done', { id: item.id, email: item.account, alias: item.target, verdict: res.verdict, encid: res.encid });
        return { id: item.id, state: 'ACTION_DONE', code: 'OK', verdict: res.verdict, ms: now() - t0 };
      }

      if (res.verdict === 'needs_email') {
        this.bridge.quarantine(item.id, { code: CODES.AUTH_INVALID, message: 'Yelp yêu cầu xác nhận email', stage: 'action' });
        this.log('action_quarantine', { id: item.id, email: item.account, code: CODES.AUTH_INVALID });
        return { id: item.id, state: 'QUARANTINE', code: CODES.AUTH_INVALID, ms: now() - t0 };
      }

      // 403/429/HTML/login: phân loại rõ, không retry mù.
      let code = res.status === 429 ? CODES.RATE_LIMITED : res.status === 403 ? CODES.PROXY_DEAD : null;
      if (res.html || res.code === 'UNAUTHORIZED') code = CODES.AUTH_INVALID;
      if (!code && /SCHEMA|unexpected/i.test(String(res.code || ''))) code = CODES.SCHEMA_DRIFT;
      if (!code) code = CODES.TARGET_CONDITION_NOT_MET;
      if (code === CODES.AUTH_INVALID) {
        this.bridge.expireSession(item.id, 'create trả login/HTML: ' + String(res.text || '').slice(0, 120));
        return { id: item.id, state: 'NEW', code, ms: now() - t0 };
      }
      if (code === CODES.SCHEMA_DRIFT) {
        this.forensics.save({ itemId: item.id, stage: 'action', code, message: String(res.code || res.msg || ''), meta: { item, status: res.status }, body: res.text });
        this.bridge.quarantine(item.id, { code, message: String(res.msg || res.text || '').slice(0, 300), stage: 'action' });
        return { id: item.id, state: 'QUARANTINE', code, ms: now() - t0 };
      }
      throw new PipelineError(code, String(res.msg || res.text || res.code || '').slice(0, 300), { status: res.status, body: res.text });
    } catch (e) {
      const info = classify(e);
      const attempts = item.attempts_action || 1;
      // Proxy/IP chết: không retry trên cùng ctx — trả về NEW để Recon đổi proxy + làm mới session.
      if (info.code === CODES.PROXY_DEAD) {
        try { this.bridge.expireSession(item.id, 'proxy dead: ' + info.message, CODES.PROXY_DEAD); } catch (e2) { try { this.bridge.retryAction(item.id, { code: info.code, message: info.message, nextRunAt: now() + 2000 }); } catch (e3) {} }
        return { id: item.id, state: 'NEW', code: info.code, ms: now() - t0 };
      }
      if (info.code === CODES.RATE_LIMITED && attempts >= 2) {
        try { this.bridge.expireSession(item.id, 'rate limited 2 lần: đổi IP', CODES.RATE_LIMITED); } catch (e2) {}
        return { id: item.id, state: 'NEW', code: info.code, ms: now() - t0 };
      }
      if ((info.code === CODES.SCHEMA_DRIFT || info.code === CODES.UNKNOWN_ERROR) && !(e && e.__snapshotted)) {
        this.forensics.save({ itemId: item.id, stage: 'action', code: info.code, message: info.message, meta: { item }, body: e && e.meta ? e.meta.body : '' });
      }
      try {
        if (info.permanent || attempts >= Number(this.cfg.action.maxAttempts)) {
          this.bridge.quarantine(item.id, { code: info.code, message: info.message, stage: 'action' });
          this.log('action_quarantine', { id: item.id, email: item.account, code: info.code, attempts });
          return { id: item.id, state: 'QUARANTINE', code: info.code, ms: now() - t0 };
        }
        const delay = backoffMs(attempts, this.cfg.action.retryBaseMs, this.cfg.action.retryMaxMs);
        this.bridge.retryAction(item.id, { code: info.code, message: info.message, nextRunAt: now() + delay });
        this.log('action_retry', { id: item.id, email: item.account, code: info.code, delay, attempts });
        return { id: item.id, state: 'ACTION_RETRY', code: info.code, ms: now() - t0 };
      } catch (e2) {
        this.log('action_persist_fail', { id: item.id, err: String(e2.message) });
        return { id: item.id, state: 'ERROR', code: info.code, ms: now() - t0 };
      }
    }
  }
}

module.exports = { ActionWorker, shapeOf };
