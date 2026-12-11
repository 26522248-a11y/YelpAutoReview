'use strict';
// Yelp GraphQL wire format: payload builders, batch parsing and profile parsing.
// Pure functions only: no network, no DOM, no adapter state.

const { now } = require('../../core/util');

function cookieHeader(cookies, host, path = '/') {
  const t = now();
  return (cookies || []).filter(c => {
    if (!c || !c.name) return false;
    if (Number(c.expires) > 0 && Number(c.expires) < t) return false;
    const domain = String(c.domain || '.yelp.com').replace(/^\./, '');
    if (domain && host !== domain && !host.endsWith('.' + domain)) return false;
    if (c.path && !String(path).startsWith(c.path)) return false;
    return true;
  }).map(c => `${c.name}=${c.value}`).join('; ');
}

function batchEntries(json) {
  if (Array.isArray(json)) return json;
  return json && typeof json === 'object' ? [json] : [];
}

function operationNamesOf(postData) {
  try {
    const j = JSON.parse(String(postData || 'null'));
    const arr = Array.isArray(j) ? j : [j];
    return arr.map(x => (x && typeof x === 'object' ? x.operationName : null)).filter(Boolean).map(String);
  } catch (e) {
    return [];
  }
}

function isCreateReviewOp(names) {
  return (names || []).some(n => /create\s*review|post\s*review|submit\s*review|createReview/i.test(String(n)));
}

function firstError(arr) {
  for (const e of batchEntries(arr)) {
    const errs = e && e.errors;
    if (Array.isArray(errs) && errs.length) {
      return { message: String(errs[0].message || ''), code: String((errs[0].extensions && errs[0].extensions.code) || '') };
    }
  }
  return null;
}

// A GQL batch can hold several operations; the create result is not necessarily
// at index 0. Scan every entry.
function createReviewEntry(json) {
  const entries = batchEntries(json);
  for (const e of entries) {
    const data = e && e.data;
    if (data && typeof data === 'object' && data.createReview) return { entry: e, node: data.createReview };
  }
  for (const e of entries) {
    const data = e && e.data;
    if (data && /CANNOT_CREATE_REVIEW_UPDATE/.test(JSON.stringify(data))) {
      return { entry: e, node: null, cannotUpdate: true };
    }
  }
  for (const e of entries) {
    const errs = e && e.errors;
    if (Array.isArray(errs) && errs.length) {
      return {
        entry: e,
        node: null,
        error: { message: String(errs[0].message || ''), code: String((errs[0].extensions && errs[0].extensions.code) || '') },
      };
    }
  }
  return null;
}

// Tap-side matcher: shape first, then the request's own operationName.
function findCreateReviewPayload(json, opNames) {
  const entries = batchEntries(json);
  for (const e of entries) {
    const data = e && e.data;
    if (data && typeof data === 'object' && data.createReview) {
      return { entry: e, kind: 'createReview', createReview: data.createReview };
    }
  }
  for (const e of entries) {
    const data = e && e.data;
    if (data && /CANNOT_CREATE_REVIEW_UPDATE/.test(JSON.stringify(data))) {
      return { entry: e, kind: 'cannotUpdate', data };
    }
  }
  if (isCreateReviewOp(opNames)) {
    for (const e of entries) {
      if (e && Array.isArray(e.errors) && e.errors.length) return { entry: e, kind: 'errors', errors: e.errors };
    }
  }
  return null;
}

function dataKeysOf(json) {
  return batchEntries(json).slice(0, 4).map(e => (e && e.data && typeof e.data === 'object' ? Object.keys(e.data) : []));
}

function jsonOf(text) {
  try { return JSON.parse(text); } catch (e) { return null; }
}
// timeVisited is display metadata ("visited on"). The playbook (module 03) says
// it must land 2-9 days back and inside local 10:00-19:00 to look human, so clamp
// whatever the seeder produced instead of trusting payload.ts blindly.
function parseProfile(html) {
  const t = String(html || '');
  const num = re => { const m = t.match(re); return m ? Number(m[1]) : 0; };
  const avatar = (t.match(/"avatarUrl":"(https?:[^"]+)"/) || t.match(/class="photo-box-img"[^>]*src="([^"]+)"/) || [])[1] || '';
  const title = (t.match(/<title[^>]*>([^<]+)/i) || [])[1] || '';
  return {
    status: 200,
    reviews: num(/"reviewCount":(\d+)/),
    photos: num(/"photoCount":(\d+)/) || num(/"businessPhotoCount":(\d+)/),
    friends: num(/"friendCount":(\d+)/),
    name: (t.match(/"displayName":"([^"]+)"/) || [])[1] || '',
    avatar: !!avatar && !/default|placeholder|anonymous/i.test(avatar),
    elite: /Elite \d{4}/i.test(t),
    loggedOut: /Log In/i.test(title) && !/"userId"/.test(t),
    markers: {
      reviewCount: /"reviewCount":\d+/.test(t),
      userId: /"userId"/.test(t),
      login: /Log In/i.test(t),
      captcha: /hcaptcha/i.test(t),
    },
  };
}

module.exports = {
  cookieHeader, batchEntries, operationNamesOf, isCreateReviewOp, firstError,
  createReviewEntry, findCreateReviewPayload, dataKeysOf, jsonOf, parseProfile,
};
