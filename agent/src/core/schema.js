'use strict';
// Strict contracts between stages. Validation happens BEFORE data is written to
// the bridge, so malformed facts can never leak into the action stage.

const { DriftError, AppError, CODES } = require('./errors');

const isStr = v => typeof v === 'string' && v.length > 0;
const isNum = v => typeof v === 'number' && Number.isFinite(v);
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const check = (cond, field, errors) => { if (!cond) errors.push(field); };

function validateSession(s) {
  const e = [];
  check(isObj(s), 'session', e);
  if (isObj(s)) {
    check(isStr(s.proxy_url), 'session.proxy_url', e);
    check(isStr(s.user_agent), 'session.user_agent', e);
    check(Array.isArray(s.cookies) && s.cookies.length > 0, 'session.cookies', e);
    check(isNum(s.created_at), 'session.created_at', e);
    check(isNum(s.expires_at) && s.expires_at > s.created_at, 'session.expires_at', e);
    if (Array.isArray(s.cookies)) {
      for (const c of s.cookies) {
        if (!isObj(c) || !isStr(c.name) || typeof c.value !== 'string') { e.push('session.cookies[]'); break; }
      }
      check(s.cookies.some(c => (c.name === 'zss' || c.name === 'ys') && c.value), 'session.cookies.auth', e);
    }
  }
  return { ok: e.length === 0, errors: e };
}

function validateRecon(facts) {
  const e = [];
  check(isObj(facts), 'recon', e);
  if (isObj(facts)) {
    check(isStr(facts.alias), 'recon.alias', e);
    check(isStr(facts.biz), 'recon.biz', e);
    check(isNum(facts.rating) && facts.rating >= 1 && facts.rating <= 5, 'recon.rating', e);
    check(isStr(facts.text) && facts.text.length >= 10, 'recon.text', e);
    const s = validateSession(facts.session);
    if (!s.ok) e.push(...s.errors);
  }
  return { ok: e.length === 0, errors: e };
}

const VERDICTS = new Set(['created', 'already', 'needs_email', 'create_error', 'blocked']);

function validateCreate(res) {
  const e = [];
  if (!isObj(res)) {
    e.push('response');
  } else {
    check(isNum(Number(res.status)), 'response.status', e);
    check(VERDICTS.has(String(res.verdict)), 'response.verdict', e);
    check(res.encid === null || typeof res.encid === 'string', 'response.encid', e);
    check(isObj(res.shape), 'response.shape', e);
  }
  return { ok: e.length === 0, errors: e };
}

function validateVerify(list) {
  const e = [];
  check(Array.isArray(list), 'verify.list', e);
  if (Array.isArray(list)) {
    for (const x of list) {
      if (!isObj(x) || !isStr(x.encid) || !['recommended', 'filtered', 'removed', 'unknown'].includes(String(x.state))) {
        e.push('verify.item');
        break;
      }
    }
  }
  return { ok: e.length === 0, errors: e };
}

function assertRecon(facts) {
  const r = validateRecon(facts);
  if (!r.ok) {
    throw new AppError(CODES.VALIDATION_FAILED, `recon contract: ${r.errors.join(', ')}`, {
      missing: r.errors,
      hint: 'Item payload is incomplete. Re-seed with text/rating, then retry-dead.',
    });
  }
  return facts;
}

function assertVerify(list) {
  const r = validateVerify(list);
  if (!r.ok) throw new DriftError(`verify contract: ${r.errors.join(', ')}`, { stage: 'action', missing: r.errors });
  return list;
}

module.exports = { validateSession, validateRecon, validateCreate, validateVerify, assertRecon, assertVerify, VERDICTS };
