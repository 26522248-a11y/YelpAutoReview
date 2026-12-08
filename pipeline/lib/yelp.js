'use strict';
// Lớp Yelp thuần HTTP: resolve/verify/create/delete/profile/myReviews qua cookie jar.
// Không CDP, không render — đây là đường nóng của pipeline (1 request/review).
const { Client } = require('./http');
const { cookieHeader, applySetCookie, fromCdp, yelpOnly, hasSessionCookie } = require('./cookies');

const HOST = 'www.yelp.com';
const DOC_VERIFY = 'b63898b6758757ed72037460fdc3aa902b09c4b2099947245537c2dd0c7cf34e';
const DOC_CREATE = 'e99ac0db780e2a147705ff77cd3e4ab975e4aaf7440148d3884a230577a51c63';
const DOC_DELETE = '2e5451411c087b495d337aee60c4e78896e01ad7f6eb113baf0b7e4baa7875e9';

class Session {
  constructor(o = {}) {
    this.cookies = Array.isArray(o.cookies) ? o.cookies.slice() : [];
    this.ua = o.ua || '';
    this.tz = o.tz || '';
    this.ip = o.ip || '';
    this.savedAt = o.savedAt || new Date().toISOString();
    this.updatedAt = this.savedAt;
  }
  header(path = '/') { return cookieHeader(this.cookies, HOST, path); }
  absorb(res) { if (res && res.raw && res.raw['set-cookie']) { applySetCookie(this.cookies, res.raw['set-cookie'], HOST); this.updatedAt = new Date().toISOString(); } }
  valid() { return hasSessionCookie(this.cookies); }
  toJSON() { return { cookies: this.cookies, ua: this.ua, tz: this.tz, ip: this.ip, savedAt: this.savedAt, updatedAt: this.updatedAt }; }
  static fromAccount(a) {
    if (!a || !a.session || !Array.isArray(a.session.cookies)) return null;
    const s = new Session({ ...a.session, cookies: fromCdp(a.session.cookies) });
    return s.valid() ? s : null;
  }
}

function headers(session, extra = {}) {
  const h = {
    'user-agent': (session && session.ua) || undefined,
    accept: 'application/json, text/plain, */*',
    'accept-language': 'en-US,en;q=0.9',
    origin: 'https://' + HOST,
    referer: 'https://' + HOST + '/',
  };
  const ck = session ? session.header('/') : '';
  if (ck) h.cookie = ck;
  for (const [k, v] of Object.entries(extra)) h[k] = v;
  return h;
}

function firstError(arr) {
  const e = arr && arr[0] && arr[0].errors;
  if (!e || !e.length) return null;
  return { message: e[0].message || '', code: (e[0].extensions && e[0].extensions.code) || '' };
}

function parseJson(text) {
  try { return JSON.parse(text); } catch (e) { return null; }
}

async function gql(client, session, op, docId, variables, operationType = 'query') {
  const body = JSON.stringify([{ operationName: op, variables, extensions: { operationType, documentId: docId } }]);
  const res = await client.request({
    method: 'POST',
    path: '/gql/batch',
    headers: headers(session, { 'content-type': 'application/json', 'x-apollo-operation-name': op }),
    body,
  });
  if (session) session.absorb(res);
  const arr = parseJson(res.text);
  return { res, arr, err: firstError(arr), html: /^\s*</.test(res.text), text: res.text };
}

async function resolve(alias, proxy) {
  const client = new Client({ proxy, host: HOST });
  try {
    const r = await gql(client, null, 'NotRecommendedReviewsPageData', DOC_VERIFY, {
      businessEncidOrAlias: alias, nrrFirst: 1, nrrAfter: null, removedFirst: 1, removedAfter: null,
    });
    const b = r.arr && r.arr[0] && r.arr[0].data && r.arr[0].data.businessByEncidOrAlias;
    if (!b || !b.encid) throw new Error('resolve fail ' + alias + ' ' + (r.err ? r.err.message : r.res.status));
    return { encid: b.encid, alias: b.alias || alias, name: b.name || '' };
  } finally { client.close(); }
}

// Verify trả state cho từng encid: recommended | filtered | removed.
async function verify(alias, encids, opts = {}) {
  const client = opts.client || new Client({ proxy: opts.proxy, host: HOST, timeout: opts.timeout || 20000 });
  try {
    const r = await gql(client, null, 'NotRecommendedReviewsPageData', DOC_VERIFY, {
      businessEncidOrAlias: alias, nrrFirst: 100, nrrAfter: null, removedFirst: 100, removedAfter: null,
    });
    const b = r.arr && r.arr[0] && r.arr[0].data && r.arr[0].data.businessByEncidOrAlias;
    if (!b) throw new Error('verify fail ' + alias + ': ' + (r.err ? r.err.message : r.res.status));
    const info = new Map();
    for (const [state, edges] of [['filtered', (b.notRecommendedReviews && b.notRecommendedReviews.edges) || []], ['removed', (b.adminRemovedReviews && b.adminRemovedReviews.edges) || []]]) {
      for (const e of edges) {
        const n = e.node || {}, a = n.author || {};
        info.set(n.encid, {
          state,
          author: {
            name: a.displayName || '',
            reviews: a.reviewCount || 0,
            photos: a.businessPhotoCount || 0,
            friends: a.friendCount || 0,
            avatar: !!(a.profilePhoto && a.profilePhoto.photoUrl),
          },
        });
      }
    }
    return (encids || []).map(e => info.get(e) || { encid: e, state: 'recommended', author: null });
  } finally { if (!opts.client) client.close(); }
}

function classifyCreate(r) {
  const node = r.arr && r.arr[0] && r.arr[0].data && r.arr[0].data.createReview;
  const err = r.err || firstError(r.arr);
  const code = (node && node.code) || (err && (err.code || err.message)) || null;
  const msg = (err && err.message) || '';
  const encid = node && node.review && node.review.encid;
  return {
    status: r.res.status,
    code,
    msg,
    encid: encid || null,
    html: r.html,
    text: (r.text || '').slice(0, 600),
  };
}

function verdictOf(c) {
  if (c.encid) return 'created';
  if (/CANNOT_CREATE_REVIEW_UPDATE/.test(String(c.code || ''))) return 'already';
  if (/UNCONFIRMED|FORBIDDEN|NEEDS_EMAIL|EMAIL_NOT_CONFIRMED/.test(String(c.code || ''))) return 'needs_email';
  if (/UPDATE/.test(String(c.code || ''))) return 'already';
  return 'create_error';
}

async function create(client, session, job) {
  const input = {
    businessEncid: job.biz,
    rating: Number(job.rating) || 5,
    comment: job.text,
    reviewOrigin: 'biz-details-war-button',
  };
  if (job.timeVisited !== false) {
    input.timeVisited = job.ts || (Math.floor(Date.now() / 1000) - (2 + Math.floor(Math.random() * 8)) * 86400);
  }
  const r = await gql(client, session, 'CreateReview', DOC_CREATE, { input }, 'mutation');
  const c = classifyCreate(r);
  c.verdict = verdictOf(c);
  // Cookie xoay sau mutation: giữ lại để lần sau khỏi login.
  if (session) session.absorb(r.res);
  return c;
}

async function remove(client, session, encid) {
  const r = await gql(client, session, 'DeleteReview', DOC_DELETE, { input: { reviewEncid: encid, reason: 'OTHER' } }, 'mutation');
  return { status: r.res.status, raw: (r.text || '').slice(0, 300) };
}

async function profile(client, session) {
  const res = await client.request({
    method: 'GET',
    path: '/profile',
    headers: headers(session, { accept: 'text/html,application/xhtml+xml' }),
  });
  if (session) session.absorb(res);
  const t = res.text || '';
  const num = re => { const m = t.match(re); return m ? +m[1] : 0; };
  const av = t.match(/"avatarUrl":"(https?:[^"]+)"/) || t.match(/class="photo-box-img"[^>]*src="([^"]+)"/);
  return {
    s: res.status,
    reviews: num(/"reviewCount":(\d+)/),
    photos: num(/"photoCount":(\d+)/) || num(/"businessPhotoCount":(\d+)/),
    friends: num(/"friendCount":(\d+)/),
    name: (t.match(/"displayName":"([^"]+)"/) || [])[1] || '',
    avatar: (() => { const u = av ? (av[1] || '') : ''; return !!u && !/default|placeholder|anonymous/i.test(u); })(),
    elite: /Elite \d{4}/i.test(t),
    loggedOut: /Log In/i.test((t.match(/<title[^>]*>([^<]+)/i) || [])[1] || '') && !/"userId"/.test(t),
  };
}

async function myReviews(client, session) {
  const p = await client.request({ method: 'GET', path: '/profile', headers: headers(session, { accept: 'text/html' }) });
  if (session) session.absorb(p);
  const m = (p.text || '').match(/user_details\?userid=([A-Za-z0-9_-]+)/);
  if (!m) return [];
  const h = await client.request({ method: 'GET', path: '/user_details?userid=' + m[1], headers: headers(session, { accept: 'text/html' }) });
  const out = [];
  const re = /href="[^"]*\/biz\/([A-Za-z0-9_-]+)\?[^"]*hrid=([A-Za-z0-9_-]{15,})/g;
  let x;
  while ((x = re.exec(h.text || ''))) out.push({ alias: x[1], encid: x[2] });
  return out;
}

module.exports = {
  HOST, DOC_VERIFY, DOC_CREATE, DOC_DELETE, Session, gql, resolve, verify, create, remove, profile, myReviews,
  classifyCreate, verdictOf, headers,
};
