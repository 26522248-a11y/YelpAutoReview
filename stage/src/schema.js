'use strict';
// Strict contract validation: recon facts & action response phải khớp schema
// trước khi ghi bridge / ghi kết quả. Sai -> SCHEMA_DRIFT, không cho rác đi tiếp.
const { PipelineError, CODES } = require('./errors');

const isStr = v => typeof v === 'string' && v.length > 0;
const isNum = v => typeof v === 'number' && Number.isFinite(v);
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);

function check(cond, field, errors) { if (!cond) errors.push(field); }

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

function validateRecon(r) {
  const e = [];
  check(isObj(r), 'recon', e);
  if (isObj(r)) {
    check(isStr(r.alias), 'recon.alias', e);
    check(isStr(r.biz), 'recon.biz', e);
    check(isNum(r.rating) && r.rating >= 1 && r.rating <= 5, 'recon.rating', e);
    check(isStr(r.text) && r.text.length >= 10, 'recon.text', e);
    const s = validateSession(r.session);
    if (!s.ok) e.push(...s.errors);
  }
  return { ok: e.length === 0, errors: e };
}

// Phản hồi create: luôn phải có status + shape; encid/code có thể null nhưng phải đúng kiểu.
function validateCreate(res) {
  const e = [];
  check(isObj(res), 'response', e);
  if (isObj(res)) {
    check(isNum(res.status), 'response.status', e);
    check(res.code === null || typeof res.code === 'string', 'response.code', e);
    check(res.encid === null || typeof res.encid === 'string', 'response.encid', e);
    check(['created', 'already', 'needs_email', 'create_error', 'blocked'].includes(res.verdict) || res.blocked === true, 'response.verdict', e);
    check(isObj(res.shape), 'response.shape', e);
  }
  return { ok: e.length === 0, errors: e, code: e.length ? CODES.SCHEMA_DRIFT : null };
}

function validateVerify(list) {
  const e = [];
  check(Array.isArray(list), 'verify.list', e);
  if (Array.isArray(list)) {
    for (const x of list) {
      if (!isObj(x) || !isStr(x.encid) || !['recommended', 'filtered', 'removed', 'unknown'].includes(x.state)) { e.push('verify.item'); break; }
    }
  }
  return { ok: e.length === 0, errors: e };
}

function assertValid(res, what) {
  if (!res.ok) throw new PipelineError(CODES.SCHEMA_DRIFT, `${what} schema: ${res.errors.join(', ')}`, { errors: res.errors });
  return res;
}

module.exports = { validateSession, validateRecon, validateCreate, validateVerify, assertValid };
