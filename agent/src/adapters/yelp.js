'use strict';
// Yelp adapter â€” the ONLY file that knows Yelp's wire format.
// Every parse asserts its expected path; a miss raises DriftError with the exact
// missing selectors so the agent can patch this file from a sanitized snapshot.

const { DriftError, AppError, CODES } = require('../core/errors');
const { now, truncate, sleep, withTimeout, Semaphore } = require('../core/util');
const { PoolRegistry } = require('../net/pool');
const { proxyToUrl } = require('../net/proxyUrl');
const hygiene = require('../ops/hygiene');
const { launchStagger, closeBrowserAndProfile, isCdpDisconnectError, killBrowserTree, profileDirOfChild } = require('../ops/chrome');
const { createSeededRng } = require('../core/sample');

const HOST = 'www.yelp.com';
const DOC_VERIFY = 'b63898b6758757ed72037460fdc3aa902b09c4b2099947245537c2dd0c7cf34e';
const DOC_CREATE = 'e99ac0db780e2a147705ff77cd3e4ab975e4aaf7440148d3884a230577a51c63';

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
function tzOffsetMs(ms, tz) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(new Date(ms));
    const p = {};
    for (const x of parts) p[x.type] = x.value;
    const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day),
      Number(p.hour) % 24, Number(p.minute), Number(p.second));
    return asUtc - ms;
  } catch (e) {
    return 0;
  }
}

const PAGE_MIN_BYTES = 4096;
const PAGE_MIN_NODES = 10;
const CHALLENGE_MIN_BYTES = 25000;

// Every real Yelp page embeds the DataDome sensor (<script src="https://js.datadome.co/tags.js">)
// and the React payload repeatedly mentions "datadome". Its presence is NOT a
// challenge: a 200 OK page of normal size is a normal Yelp page.
function hasYelpStructure(text) {
  return /data-cookbook-theme/i.test(text)
    || /<title[^>]*>[^<]*yelp/i.test(text)
    || /"businessId"\s*:|"business_id"\s*:/i.test(text)
    || /\/biz\/[A-Za-z0-9_-]{8,}/.test(text)
    || /application\/ld\+json/i.test(text) && /yelp/i.test(text);
}

// The only challenge markers that matter are the interstitial host/iframe and
// the wall text of the challenge page itself.
function challengeMarkers(text) {
  const host = /geo\.captcha-delivery\.com|captcha-delivery\.com\/captcha/i.test(text);
  const wall = /unusual traffic from (your )?(computer|network)|are you a robot\?|verify you are human|press (?:&|and) hold|captcha challenge/i.test(text);
  return { host, wall };
}

// A 280-byte Cookbook shell or a real DataDome interstitial is not "selector
// drift". Classify the page before blaming the parser.
function classifyPageLoad({ status, html, url } = {}) {
  const text = String(html || '');
  const bytes = text.length;
  const code = Number(status) || 0;
  const hasBody = /<body[\s>]/i.test(text);
  const yelp = hasYelpStructure(text);
  const marks = challengeMarkers(text);
  // Hard block: an actual 403, or the challenge interstitial host on a page
  // that is too small / has no real Yelp structure. A wall of text only counts
  // as a challenge when the page is not a normal Yelp document.
  const interstitial = marks.host && (bytes < CHALLENGE_MIN_BYTES || !yelp);
  const wallText = marks.wall && !yelp;
  const challenge = code === 403 || interstitial || wallText;
  if (challenge) return { code: 'CHALLENGE_BLOCKED', bytes, status: code || null, url: url || null };
  if (bytes < PAGE_MIN_BYTES || !hasBody) return { code: 'PAGE_LOAD_INCOMPLETE', bytes, status: code || null, url: url || null };
  return { code: null, bytes, status: code || null, url: url || null };
}

// Button classification shared by the page picker and the unit tests.
function ctaKindOf(text, ariaLabel) {
  const blob = `${text || ''} ${ariaLabel || ''}`;
  if (/edit (your )?review|update your review|edit review/i.test(blob)) return 'edit';
  // A saved draft re-labels the CTA: "Finish/Continue/Resume your draft|review".
  if (/(finish|continue|resume) your (draft|review)/i.test(blob)) return 'draft';
  if (/(write|start) (a|your) review/i.test(blob)) return 'write';
  return '';
}

// Pick the business review CTA. The generic header link (/writeareview) is
// discarded; an edit-only page yields kind 'edit' so the caller can refuse.
function pickReviewCta(candidates) {
  const list = (candidates || []).map(c => ({ ...c, kind: c.kind || ctaKindOf(c.text, c.ariaLabel) }));
  const bizHref = c => /\/writeareview\/biz\//i.test(String(c.href || ''));
  const generic = c => /^\/writeareview\/?(?:[?#]|$)/i.test(String(c.href || ''));
  const usable = list.filter(c => !((c.kind === 'write' || c.kind === 'draft') && generic(c)));
  const biz = usable.filter(bizHref);
  // A draft CTA means the form was already started for this business: resume it
  // instead of starting a second review.
  return biz.find(c => c.kind === 'draft')
    || biz.find(c => c.kind === 'write')
    || biz[0]
    || usable.find(c => c.kind === 'write' || c.kind === 'draft')
    || usable.find(c => c.kind === 'edit')
    || null;
}

// Never post a truncated or duplicated body: 95%..105% of the wanted length.
function editorLengthVerdict(haveLen, wantLen) {
  if (!wantLen) return 'ok';
  const r = Number(haveLen) / Number(wantLen);
  if (r < 0.95) return 'short';
  if (r > 1.05) return 'overlong';
  return 'ok';
}

// Yelp ships a generic header link whose text is also "Write a review" and whose
// href is "/writeareview" (the pick-a-business landing page). Clicking the first
// text match lands the browser there with no /biz/<alias>, which is not the
// review form. Select by href first, then aria-label/text, and classify the
// button: `edit` means a review already exists and must never be overwritten.
const REVIEW_CTA_PICK_FN = `(function () {
  const ctaKindOf = ${ctaKindOf.toString()};
  const pickReviewCta = ${pickReviewCta.toString()};
  const all = [...document.querySelectorAll('a,button,[role="button"]')];
  const list = all.map(e => ({
    el: e,
    text: (e.innerText || e.textContent || '').trim().slice(0, 80),
    ariaLabel: String(e.getAttribute('aria-label') || '').slice(0, 80),
    href: e.tagName === 'A' ? String(e.getAttribute('href') || '') : '',
    tag: e.tagName,
  }));
  const hit = pickReviewCta(list);
  if (!hit) { window.__agentCta = null; return JSON.stringify({ found: false }); }
  window.__agentCta = hit.el;
  return JSON.stringify({ found: true, text: hit.text, ariaLabel: hit.ariaLabel, href: hit.href, kind: hit.kind, tag: hit.tag });
})()`;

const REVIEW_CTA_CLICK_JS = `(() => {
  const el = window.__agentCta;
  if (!el) return 'missing';
  el.scrollIntoView({ block: 'center' });
  el.click();
  return 'clicked';
})()`;

// DOM probe run on the business page. Kept as a function so a test can execute
// the exact string against a stub DOM (the picker is already self-invoking).
function journeyProbeJs() {
  return `(() => {
        const tz = (Intl.DateTimeFormat().resolvedOptions() || {}).timeZone || '';
        const txt = document.body ? document.body.innerText : '';
        const open = (txt.match(/(\\d{1,2}(?::\\d{2})?\\s*(?:AM|PM)?\\s*[-â€“]\\s*\\d{1,2}(?::\\d{2})?\\s*(?:AM|PM)?)/i) || [])[1] || '';
        const btn = document.querySelector('[data-testid*="review" i], a[href*="writeareview"], button[aria-label*="review" i]');
        const pick = ${REVIEW_CTA_PICK_FN};
        let cand = null;
        try { cand = JSON.parse(pick || 'null'); } catch (e) { cand = null; }
        const clickable = !!(cand && cand.found && (cand.kind === 'write' || cand.kind === 'draft'));
        const ta = document.querySelector('textarea');
        const ce = document.querySelector('[contenteditable="true"]');
        return JSON.stringify({
          tz, open, origin: (btn || (cand && cand.found)) ? 'biz-details-war-button' : '', title: document.title || '',
          form: { cta: clickable, ctaKind: (cand && cand.kind) || null, ctaCandidate: cand, textarea: !!ta, editable: !!ce },
        });
      })()`;
}

// A successful post redirects to /review_share/<biz>/review/<encid>. Yelp often
// unloads the page before the CreateReview body can be read, so this URL is the
// authoritative proof of the created review.
function encidFromReviewShare(url, biz) {
  const m = String(url || '').match(/\/review_share\/([^/]+)\/review\/([A-Za-z0-9_-]+)/);
  if (!m) return null;
  if (biz && String(m[1]) !== String(biz)) return null;
  return m[2];
}

function timeVisitedFor(ts, tz, seedKey) {
  const dayMs = 86400e3;
  const nowMs = Date.now();
  const wanted = Number(ts) ? Number(ts) * 1000 : nowMs - 3 * dayMs;
  const days = Math.min(9, Math.max(2, Math.round((nowMs - wanted) / dayMs)));
  const baseMs = nowMs - days * dayMs;
  const offset = tzOffsetMs(baseMs, tz);
  const local = new Date(baseMs + offset);
  let h = 10;
  if (seedKey) {
    let acc = 0;
    for (const ch of String(seedKey)) acc = (acc * 31 + ch.charCodeAt(0)) % 1000;
    h = 10 + (acc % 8); // 10..17 local, inside the 10-19 window with margin
  }
  const minute = (Number(local.getUTCMinutes()) + 7) % 60;
  const asUtc = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), h, minute, 0);
  return Math.floor((asUtc - offset) / 1000);
}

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

class YelpAdapter {
  constructor(opts = {}) {
    this.cfg = opts.cfg;
    this.log = opts.log || { debug() {}, info() {}, warn() {}, error() {} };
    this.pools = new PoolRegistry({
      host: HOST,
      port: 443,
      protocol: this.cfg.adapters.protocol,
      fingerprint: this.cfg.adapters.fingerprint,
      connectMs: this.cfg.timeouts.connectMs,
      maxBodyBytes: this.cfg.adapters.maxBodyBytes,
    });
    this.browserSem = new Semaphore(Math.max(1, Number(this.cfg.action.browserConcurrency || 1)));
    this.impitPools = new Map();
    this.closed = false;
  }

  _pool(ctx) {
    return this.pools.get({
      proxyUrl: ctx ? ctx.proxy_url : 'direct://',
      ua: ctx ? ctx.user_agent : null,
      protocol: this.cfg.adapters.protocol,
    });
  }

  _headers(ctx, extra = {}) {
    const h = {
      accept: 'application/json, text/plain, */*',
      'accept-language': 'en-US,en;q=0.9',
      origin: `https://${HOST}`,
      referer: `https://${HOST}/`,
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'cors',
      'sec-fetch-dest': 'empty',
      'upgrade-insecure-requests': '1',
      ...extra,
    };
    if (ctx) {
      h['user-agent'] = ctx.user_agent || undefined;
      const ck = cookieHeader(ctx.cookies, HOST, '/');
      if (ck) h.cookie = ck;
    }
    return h;
  }

  async _gql(ctx, op, docId, variables, operationType, timeoutMs) {
    const body = JSON.stringify([{ operationName: op, variables, extensions: { operationType, documentId: docId } }]);
    const res = await this._pool(ctx).request({
      method: 'POST',
      path: '/gql/batch',
      headers: this._headers(ctx, { 'content-type': 'application/json', 'x-apollo-operation-name': op }),
      body,
      timeoutMs: timeoutMs || this.cfg.timeouts.profileMs,
    });
    if (ctx && res.headers['set-cookie']) ctx.absorb(res.headers['set-cookie']);
    this._guardStatus(res, op);
    const json = jsonOf(res.text);
    const html = /^\s*</.test(res.text);
    if (json === null) {
      if (html && /Log In|hcaptcha|We need to confirm/i.test(res.text)) {
        throw new AppError(CODES.SESSION_EXPIRED, `${op}: response was a login/captcha page`, { status: res.status });
      }
      throw new DriftError(`${op}: response is not JSON`, {
        stage: 'action', status: res.status, body: res.text,
        missing: ['json body', '0.data.<operation>', '0.errors'],
      });
    }
    return { res, json, html, err: firstError(json) };
  }

  // True GraphQL batching: several operations in one HTTP request on the same
  // keep-alive socket. Used by observer enrichment; the response array is in
  // operation order, so callers can map aliases by index.
  async _gqlBatch(ctx, operations, timeoutMs) {
    const ops = (Array.isArray(operations) ? operations : []).filter(Boolean);
    if (!ops.length) return { res: { status: 0, headers: {} }, json: [], err: null };
    const body = JSON.stringify(ops);
    const res = await this._pool(ctx).request({
      method: 'POST',
      path: '/gql/batch',
      headers: this._headers(ctx, {
        'content-type': 'application/json',
        'x-apollo-operation-name': ops.map(o => o.operationName).filter(Boolean).slice(0, 4).join(','),
      }),
      body,
      timeoutMs: timeoutMs || this.cfg.timeouts.profileMs,
    });
    if (ctx && res.headers['set-cookie']) ctx.absorb(res.headers['set-cookie']);
    this._guardStatus(res, 'gqlBatch');
    const json = jsonOf(res.text);
    if (json === null) {
      throw new DriftError('gqlBatch: response is not JSON', {
        stage: 'action', status: res.status, body: res.text,
        missing: ['json body', '0.data', '0.errors'],
      });
    }
    return { res, json: Array.isArray(json) ? json : [json], err: firstError(Array.isArray(json) ? json : [json]) };
  }

  _guardStatus(res, op) {
    if (res.status === 407 || res.status === 403) throw new AppError(CODES.PROXY_DEAD, `${op}: proxy rejected (${res.status})`, { status: res.status });
    if (res.status === 429) throw new AppError(CODES.RATE_LIMITED, `${op}: rate limited (429)`, { status: 429 });
    if (res.status === 401) throw new AppError(CODES.SESSION_EXPIRED, `${op}: unauthorized (401)`, { status: 401 });
    if (res.status >= 500) throw new AppError(CODES.NETWORK_TIMEOUT, `${op}: upstream ${res.status}`, { status: res.status });
  }

  async validateSession(ctx) {
    const res = await this._pool(ctx).request({
      method: 'GET',
      path: '/profile',
      headers: this._headers(ctx, {
        accept: 'text/html,application/xhtml+xml',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
      }),
      timeoutMs: this.cfg.timeouts.profileMs,
    });
    if (ctx && res.headers['set-cookie']) ctx.absorb(res.headers['set-cookie']);
    this._guardStatus(res, 'profile');
    const p = parseProfile(res.text);
    p.status = res.status;
    return { ok: res.status === 200 && !p.loggedOut, profile: p };
  }

  async profile(ctx) {
    const chk = await this.validateSession(ctx);
    const p = chk.profile;
    if (chk.ok && !p.markers.reviewCount && !p.markers.userId && !p.markers.login) {
      throw new DriftError('profile: expected markers not found', {
        stage: 'recon', status: p.status,
        body: '', // profile HTML is large; the shape is enough
        missing: ['"reviewCount"', '"userId"', 'Log In title'],
      });
    }
    return p;
  }

  async resolve(alias, proxyUrl) {
    const ctx = proxyUrl ? { proxy_url: proxyUrl, user_agent: '', cookies: [], absorb() {} } : null;
    const timeoutMs = this.cfg.timeouts.resolveMs;
    const r = await this._gql(ctx, 'NotRecommendedReviewsPageData', DOC_VERIFY, {
      businessEncidOrAlias: alias, nrrFirst: 1, nrrAfter: null, removedFirst: 1, removedAfter: null,
    }, 'query', timeoutMs);
    const node = r.json && r.json[0] && r.json[0].data && r.json[0].data.businessByEncidOrAlias;
    if (!node || !node.encid) {
      throw new DriftError(`resolve: no business for ${alias}`, {
        stage: 'recon', status: r.res.status, body: r.res.text,
        missing: ['0.data.businessByEncidOrAlias', '0.data.businessByEncidOrAlias.encid'],
      });
    }
    return { biz: node.encid, alias: node.alias || alias, name: node.name || '' };
  }

  async verify(alias, encids, ctx) {
    const r = await this._gql(ctx, 'NotRecommendedReviewsPageData', DOC_VERIFY, {
      businessEncidOrAlias: alias, nrrFirst: 100, nrrAfter: null, removedFirst: 100, removedAfter: null,
    }, 'query', this.cfg.timeouts.precheckMs);
    const node = r.json && r.json[0] && r.json[0].data && r.json[0].data.businessByEncidOrAlias;
    if (!node) {
      throw new DriftError(`verify: no business node for ${alias}`, {
        stage: 'action', status: r.res.status, body: r.res.text,
        missing: ['0.data.businessByEncidOrAlias', 'notRecommendedReviews.edges', 'adminRemovedReviews.edges'],
      });
    }
    if (!node.notRecommendedReviews && !node.adminRemovedReviews) {
      throw new DriftError(`verify: review buckets missing for ${alias}`, {
        stage: 'action', status: r.res.status, body: r.res.text,
        missing: ['notRecommendedReviews', 'adminRemovedReviews', 'recommendedReviews'],
      });
    }
    const info = new Map();
    for (const [state, edges] of [
      ['filtered', (node.notRecommendedReviews && node.notRecommendedReviews.edges) || []],
      ['removed', (node.adminRemovedReviews && node.adminRemovedReviews.edges) || []],
    ]) {
      for (const e of edges) {
        const n = (e && e.node) || {};
        if (n.encid) info.set(n.encid, { encid: n.encid, state });
      }
    }
    return (encids || []).map(encid => info.get(encid) || { encid, state: 'recommended' });
  }

  _createInput(job) {
    const input = {
      businessEncid: job.biz,
      rating: Number(job.rating) || 5,
      comment: String(job.text || ''),
      // The origin must describe how the user reached the form. Hardcoding the
      // button name while never opening /biz/<alias> is a top-tier signal, so
      // callers pass the origin they actually observed; the config value is
      // only the last-resort default.
      reviewOrigin: job.reviewOrigin
        || (this.cfg && this.cfg.adapters && this.cfg.adapters.reviewOrigin)
        || 'biz-details-war-button',
    };
    if (job.timeVisited !== false) {
      const tz = job.tz || (this.cfg && this.cfg.recon && this.cfg.recon.defaultTz) || null;
      // ExecuteEngine samples timeVisited from the target's hours_json. Respect
      // it verbatim; timeVisitedFor() is only the no-hours fallback.
      const direct = Number(job.timeVisited);
      input.timeVisited = Number.isFinite(direct) && direct > 0 ? direct : timeVisitedFor(job.ts, tz, job.id);
    }
    return input;
  }

  // Wrap the response parser so a drift still carries where we navigated and
  // exactly what the submit attempt did.
  _classifyWithMeta(dom, journey) {
    try {
      return this._classify(dom.status, dom.body, false, dom.json);
    } catch (e) {
      if (e && (e.name === 'DriftError' || e.code === CODES.SCHEMA_DRIFT)) {
        e.meta = {
          ...(e.meta || {}),
          url: (dom && dom.url) || null,
          journey: journey || null,
          submitAttempt: (dom && dom.submitAttempt) || null,
        };
      }
      throw e;
    }
  }

  _classify(status, text, html, json) {
    const hit = createReviewEntry(json);
    const first = batchEntries(json)[0];
    const node = hit && hit.node;
    const err = (hit && hit.error) || null;
    if (!hit) {
      throw new DriftError('create: neither createReview nor errors present', {
        stage: 'action', status, body: text,
        missing: ['data.createReview', 'data.createReview.code', 'data.createReview.review.encid', 'errors'],
      });
    }
    const code = (node && node.code) || (err && (err.code || err.message)) || null;
    const encid = node && node.review && node.review.encid ? node.review.encid : null;
    if (!encid && !err && (!code || /^(OK|SUCCESS|CREATED)$/i.test(String(code)))) {
      throw new DriftError('create: success response without review id', {
        stage: 'action', status, body: text,
        missing: ['data.createReview.review.encid', 'review_id'],
      });
    }
    const out = {
      status,
      code: code == null ? null : String(code),
      msg: truncate((err && err.message) || '', 300),
      encid,
      html: !!html,
      text: truncate(text, 600),
      shape: { kind: 'json', keys: Object.keys((node || first || {})).slice(0, 12) },
      blocked: status === 403 || status === 429,
    };
    if (encid) out.verdict = 'created';
    else if (/CANNOT_CREATE_REVIEW_UPDATE|UPDATE/.test(String(code || ''))) out.verdict = 'already';
    else if (/UNCONFIRMED|FORBIDDEN|NEEDS_EMAIL|EMAIL_NOT_CONFIRMED|require_link/i.test(String(code || '')) || /confirm it's really you/i.test(text)) out.verdict = 'needs_email';
    else if (out.blocked) out.verdict = 'blocked';
    else out.verdict = 'create_error';
    return out;
  }

  async listMyReviews(ctx) {
    const pool = this._pool(ctx);
    const p = await pool.request({
      method: 'GET',
      path: '/profile',
      headers: this._headers(ctx, {
        accept: 'text/html,application/xhtml+xml',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
      }),
      timeoutMs: this.cfg.timeouts.profileMs,
    });
    if (ctx && p.headers['set-cookie']) ctx.absorb(p.headers['set-cookie']);
    this._guardStatus(p, 'myReviews');
    const m = (p.text || '').match(/user_details\?userid=([A-Za-z0-9_-]+)/);
    if (!m) {
      if (/Log In|hcaptcha|We need to confirm/i.test(p.text || '')) {
        throw new AppError(CODES.SESSION_EXPIRED, 'myReviews: profile requires login/challenge', { status: p.status });
      }
      throw new DriftError('myReviews: profile layout has no user_details link', {
        stage: 'action', status: p.status, body: p.text,
        missing: ['user_details?userid', 'profile review list'],
      });
    }
    const h = await pool.request({
      method: 'GET',
      path: '/user_details?userid=' + m[1],
      headers: this._headers(ctx, {
        accept: 'text/html,application/xhtml+xml',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
      }),
      timeoutMs: this.cfg.timeouts.profileMs,
    });
    if (ctx && h.headers['set-cookie']) ctx.absorb(h.headers['set-cookie']);
    this._guardStatus(h, 'myReviews');
    const out = [];
    const re = /href="[^"]*\/biz\/([A-Za-z0-9_-]+)\?[^"]*hrid=([A-Za-z0-9_-]{15,})/g;
    let x;
    while ((x = re.exec(h.text || ''))) out.push({ alias: x[1], encid: x[2] });
    return out;
  }

  // Resolve an edit-only CTA into a terminal `already` result. A failure to
  // read the author's own profile is not drift: the review may still exist and
  // a retry must not submit a second one.
  async _reconcileEdit(ctx, alias) {
    try {
      const rows = await this.listMyReviews(ctx);
      const hit = (Array.isArray(rows) ? rows : []).find(r => r && String(r.alias || '') === String(alias || ''));
      return { found: !!hit, encid: hit && hit.encid ? hit.encid : null };
    } catch (e) {
      this.log.warn('edit_cta_reconcile_failed', {
        alias, error: String((e && e.message) || e).slice(0, 160),
      });
      return { found: false, encid: null };
    }
  }

  async create(ctx, job) {
    const input = this._createInput(job);
    if (this.cfg.adapters.actionTransport === 'impit') {
      return this._createWithImpit(ctx, input);
    }
    if (this.cfg.adapters.actionTransport === 'browser') {
      // Exact Chrome TLS/HTTP2 + cookies: execute the mutation inside the page.
      // The AbortSignal is the timeout contract: when the engine's hard budget
      // expires, the adapter closes the tab/browser instead of leaking Chrome.
      return this.browserSem.use(async () => {
        const ac = new AbortController();
        const outer = job.signal;
        const onOuterAbort = () => ac.abort();
        if (outer) {
          if (outer.aborted) ac.abort();
          else outer.addEventListener('abort', onOuterAbort, { once: true });
        }
        try {
          const work = this._createInBrowser(ctx, {
            ...input,
            alias: job.alias || null,
            biz: job.biz || input.businessEncid || null,
            city: job.city || null,
            ts: job.ts,
            id: job.id,
            handle: job.handle || null,
            profileDir: job.profileDir || null,
            locale: job.locale || 'en-US',
            tz: job.tz || null,
            onPhase: job.onPhase || null,
            resolveVisit: job.resolveVisit || null,
            signal: ac.signal,
          });
          work.catch(() => {});
          return await withTimeout(work, this.cfg.timeouts.browserCreateMs, CODES.TIMEOUT);
        } finally {
          ac.abort();
          if (outer) {
            try { outer.removeEventListener('abort', onOuterAbort); } catch (e) { /* ignore */ }
          }
        }
      });
    }
    const r = await this._gql(ctx, 'CreateReview', DOC_CREATE, { input }, 'mutation', this.cfg.timeouts.createMs);
    return this._classify(r.res.status, r.res.text, r.html, r.json);
  }

  // Human journey before the mutation: internal search, then the business page,
  // then reading/scroll. Returns the review origin observed on the page (so the
  // mutation claims what actually happened) and the page timezone.
  async _pageState(B, lane) {
    const raw = await B.ev(lane, `(() => {
      const nav = (performance.getEntriesByType('navigation')[0]) || {};
      const html = document.documentElement ? document.documentElement.outerHTML : '';
      return JSON.stringify({
        url: location.href,
        title: document.title,
        status: Number(nav.responseStatus) || 0,
        readyState: document.readyState,
        bytes: html.length,
        hasBody: !!document.body,
        bodyLen: document.body ? (document.body.innerText || '').length : 0,
      });
    })()`).catch(() => null);
    try { return JSON.parse(raw || 'null') || { url: '', title: '', status: 0, readyState: 'unknown', bytes: 0, hasBody: false, bodyLen: 0 }; }
    catch (e) { return { url: '', title: '', status: 0, readyState: 'unknown', bytes: 0, hasBody: false, bodyLen: 0 }; }
  }

  // Wait until the DOM has real rendered content. A bare readyState=complete
  // with a 280-byte shell is exactly what broke the run; but demanding
  // readyState=complete with assets:true through a proxy hangs forever on a
  // third-party tracker, so an interactive document with a rendered body counts
  // once the step's own DOM marker is present.
  async _waitStable(B, lane, opts = {}) {
    const timeout = Math.max(1000, Number(opts.timeoutMs || 20000));
    const minBytes = Math.max(512, Number(opts.minBytes || PAGE_MIN_BYTES));
    const acceptInteractive = opts.acceptInteractive !== false;
    const marker = opts.marker ? String(opts.marker) : '';
    const end = now() + timeout;
    let last = null;
    while (now() < end) {
      // eslint-disable-next-line no-await-in-loop
      last = await this._pageState(B, lane);
      if (last.status === 403) return last;
      const loaded = last.readyState === 'complete'
        || (acceptInteractive && last.readyState === 'interactive');
      if (loaded && last.hasBody && last.bytes >= minBytes) {
        if (!marker) return last;
        // eslint-disable-next-line no-await-in-loop
        const found = await withTimeout(
          B.ev(lane, `!!document.querySelector(${JSON.stringify(marker)})`),
          2000, CODES.TIMEOUT,
        ).catch(() => false);
        if (found) return last;
      }
      // eslint-disable-next-line no-await-in-loop
      await sleep(250);
    }
    return last;
  }

  async _browseJourney(B, lane, sid, input, navMs) {
    const C = this.cfg.chrome || {};
    const steps = [];
    const rng = createSeededRng(`journey:${input.id || input.alias || 'unknown'}`);
    const minDwell = Math.max(0, Number(C.dwellMinMs || 2500));
    const maxDwell = Math.max(minDwell + 1, Number(C.dwellMaxMs || 7000));
    const dwell = () => sleep(rng.int(minDwell, maxDwell));
    // Per-step wait: navigation is one timeout, the DOM settle is another. A
    // single 20s budget for both is what left the journey with no steps when a
    // tracker stalled the load.
    const stepMs = Math.max(3000, Math.min(navMs, Number(C.stepWaitMs || 12000)));
    const go = async (url, marker) => {
      // Log the step BEFORE waiting: a timeout must still show the URL chain.
      const step = { url, title: '', status: 0, readyState: 'navigate', bytes: 0, marker: marker || null, at: now() };
      steps.push(step);
      try {
        await withTimeout(B.send('Page.navigate', { url }, sid), navMs, CODES.TIMEOUT);
      } catch (e) {
        step.readyState = 'navigate_failed';
        step.error = String((e && e.message) || e).slice(0, 80);
        throw e;
      }
      const state = await this._waitStable(B, lane, { timeoutMs: stepMs, marker });
      Object.assign(step, {
        url: state.url || url, title: state.title, status: state.status,
        readyState: state.readyState, bytes: state.bytes,
      });
      return state;
    };
    try {
      const q = encodeURIComponent(String(input.alias).replace(/-/g, ' '));
      const loc = encodeURIComponent(String(input.city || '').trim());
      await go(`https://${HOST}/search?find_desc=${q}${loc ? `&find_loc=${loc}` : ''}`);
      await dwell();
      await withTimeout(B.ev(lane, 'window.scrollBy(0, Math.round(window.innerHeight*0.6))'), 3000, CODES.TIMEOUT).catch(() => {});
      const bizState = await go(`https://${HOST}/biz/${encodeURIComponent(input.alias)}`, 'h1');
      await withTimeout(B.ev(lane, 'window.scrollBy(0, Math.round(window.innerHeight*0.45))'), 3000, CODES.TIMEOUT).catch(() => {});
      await dwell();
      const probe = await withTimeout(B.ev(lane, journeyProbeJs()), 6000, CODES.TIMEOUT).catch(() => null);
      let info = {};
      try { info = probe ? JSON.parse(probe) : {}; } catch (e) { info = {}; }
      const html = await B.ev(lane, 'document.documentElement ? document.documentElement.outerHTML : ""').catch(() => '');
      const page = classifyPageLoad({ status: bizState.status, html, url: bizState.url });
      const journey = {
        ok: !page.code,
        steps,
        tz: info.tz || null,
        origin: info.origin || null,
        hours: info.open || null,
        title: info.title || null,
        form: info.form || null,
        page: { url: bizState.url, status: bizState.status, bytes: page.bytes, readyState: bizState.readyState },
        blocked: page.code,
      };
      return { journey, html };
    } catch (e) {
      const lastStep = steps.length ? steps[steps.length - 1] : null;
      return {
        journey: {
          ok: false, steps,
          error: String((e && e.message) || e).slice(0, 120),
          page: lastStep ? { url: lastStep.url, status: lastStep.status, bytes: lastStep.bytes, readyState: lastStep.readyState } : null,
        },
        html: '',
      };
    }
  }

  // The generic header link lands on /writeareview with no business attached.
  // Recover by opening the business review URL we already resolved in Recon.
  async _recoverReviewUrl(B, lane, input) {
    if (!input || !input.biz) return false;
    const cur = await B.ev(lane, 'location.pathname + location.search').catch(() => '');
    const pathOnly = String(cur || '');
    if (!/^\/writeareview\/?(?:[?#]|$)/i.test(pathOnly)) return false;
    const url = `https://${HOST}/writeareview/biz/${encodeURIComponent(input.biz)}`;
    await withTimeout(B.send('Page.navigate', { url }, lane.sid), 20000, CODES.TIMEOUT).catch(() => null);
    await this._waitStable(B, lane, { timeoutMs: 12000, marker: 'textarea, [contenteditable="true"]' });
    this.log.warn('review_url_recovered', { alias: input.alias, biz: input.biz, from: pathOnly });
    return true;
  }

  // Exact star selection: Yelp renders a radio group (name="rating-...",
  // value 1..5). Click the matching input or its label, then confirm checked.
  // Star rating is a radio group in UL[aria-label="Rating"]. A JS .click() does
  // not reliably reach React's handler (the Post button then opens the "you
  // forgot to rate" modal and no mutation is sent), so click with a trusted CDP
  // mouse event and verify both the input state and the rating label text.
  async _selectStar(B, lane, rating) {
    const want = Math.max(1, Math.min(5, Number(rating) || 5));
    const sid = lane && lane.sid;
    // Rating label text lives outside the UL, usually 1-2 containers up.
    const LABEL_TEXT_FN = `(function (ul) {
      if (!ul) return '';
      let scope = ul;
      for (let i = 0; i < 2 && scope.parentElement; i++) scope = scope.parentElement;
      const parts = [];
      const walk = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT, null);
      let t = walk.nextNode();
      while (t) {
        const parent = t.parentElement;
        if (parent && !ul.contains(parent)) {
          const v = String(t.nodeValue || '').trim();
          if (v) parts.push(v);
        }
        t = walk.nextNode();
      }
      return parts.join(' ').replace(/\\s+/g, ' ').trim().slice(0, 160);
    })`;
    const probeJs = `(() => {
      const labelText = ${LABEL_TEXT_FN};
      const inputs = [...document.querySelectorAll('input[type="radio"]')].filter(i => /^rating-/.test(i.name || ''));
      const el = inputs.find(i => Number(i.value) === ${want});
      const ul = document.querySelector('ul[aria-label="Rating"], [aria-label="Rating"]');
      const ratingText = labelText(ul);
      if (!el) return JSON.stringify({ matched: false, count: inputs.length, ratingText, candidates: [] });
      const id = el.id || '';
      const label = id ? document.querySelector('label[for="' + id + '"]') : null;
      const boxOf = (n) => {
        const r = n.getBoundingClientRect();
        if (r.width < 8 || r.height < 8) return null;
        const cx = Math.round(r.x + r.width / 2);
        const cy = Math.round(r.y + r.height / 2);
        const hit = document.elementFromPoint(cx, cy);
        return {
          tag: n.tagName.toLowerCase(), x: cx, y: cy, w: Math.round(r.width), h: Math.round(r.height),
          hitOk: !!(hit && (hit === n || n.contains(hit))),
          hitSummary: hit ? ((hit.tagName || '') + (hit.className && typeof hit.className === 'string' ? '.' + String(hit.className).split(/\\s+/).slice(0, 2).join('.') : '')).slice(0, 100) : 'none',
        };
      };
      const inputBox = boxOf(el);
      const candidates = [];
      // Prefer the input itself only when it is really visible and on top.
      if (inputBox && inputBox.hitOk) candidates.push(inputBox);
      for (const n of [label, el.closest('li')]) {
        if (!n) continue;
        const c = boxOf(n);
        if (c) candidates.push(c);
      }
      if (inputBox && !inputBox.hitOk) candidates.push(inputBox);
      return JSON.stringify({ matched: true, count: inputs.length, ratingText, candidates, value: el.value });
    })()`;
    const verifyJs = `(() => {
      const labelText = ${LABEL_TEXT_FN};
      const inputs = [...document.querySelectorAll('input[type="radio"]')].filter(i => /^rating-/.test(i.name || ''));
      const el = inputs.find(i => Number(i.value) === ${want});
      const ul = document.querySelector('ul[aria-label="Rating"], [aria-label="Rating"]');
      return JSON.stringify({
        checked: !!(el && el.checked),
        ariaChecked: el ? String(el.getAttribute('aria-checked') || '') : '',
        ratingTextAfter: labelText(ul),
      });
    })()`;

    const readJson = async (js) => {
      const raw = await B.ev(lane, js).catch(() => null);
      try { return JSON.parse(raw || 'null'); } catch (e) { return null; }
    };

    const before = await readJson(probeJs);
    const attempt = {
      matched: !!(before && before.matched),
      targetTag: null, box: null, hitSummary: null,
      checkedAfter: false, ariaChecked: '', ratingTextBefore: (before && before.ratingText) || '',
      ratingTextAfter: (before && before.ratingText) || '', clickedVia: 'cdp-mouse',
      retries: 0, accepted: false, acceptedBy: null, count: before ? before.count : 0,
    };
    if (!before || !before.matched || !before.candidates || !before.candidates.length) {
      return { matched: attempt.matched, count: attempt.count, value: want, selected: false, attempt };
    }

    const candidates = before.candidates;
    for (let i = 0; i < 2; i++) {
      // Retry once with the next element (label <-> input) or the same box.
      const c = candidates[i % candidates.length];
      attempt.targetTag = c.tag;
      attempt.box = { x: c.x, y: c.y, w: c.w, h: c.h };
      attempt.hitSummary = c.hitSummary;
      attempt.retries = i;
      try {
        await B.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: c.x, y: c.y }, sid).catch(() => null);
        await sleep(60);
        await B.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: c.x, y: c.y, button: 'left', clickCount: 1 }, sid).catch(() => null);
        await sleep(40);
        await B.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: c.x, y: c.y, button: 'left', clickCount: 1 }, sid).catch(() => null);
      } catch (e) { /* try the next candidate */ }
      // eslint-disable-next-line no-await-in-loop
      await sleep(250);
      // eslint-disable-next-line no-await-in-loop
      const after = await readJson(verifyJs);
      attempt.checkedAfter = !!(after && after.checked);
      attempt.ariaChecked = (after && after.ariaChecked) || '';
      attempt.ratingTextAfter = (after && after.ratingTextAfter) || '';
      const selected = attempt.checkedAfter || attempt.ariaChecked === 'true';
      if (attempt.ratingTextBefore) {
        // A label exists: it must change and stop saying "Select your rating".
        const labelChanged = !!attempt.ratingTextAfter
          && attempt.ratingTextAfter !== attempt.ratingTextBefore
          && !/select your rating/i.test(attempt.ratingTextAfter);
        attempt.accepted = selected && labelChanged;
        if (attempt.accepted) attempt.acceptedBy = 'checked+label';
      } else {
        // No label on this widget: trust the radio state and let the modal gates
        // (before submit / 3s after submit) catch a React state that did not take.
        attempt.accepted = selected;
        if (attempt.accepted) attempt.acceptedBy = 'checked';
      }
      if (attempt.accepted) break;
    }
    return { matched: true, count: before.count, value: want, selected: attempt.accepted, attempt };
  }

  // G1 helper: click the CTA, wait for the editor, report the selectors the
  // submit path will use. Never types, never submits.
  async _openReviewForm(B, lane, input) {
    const rng = createSeededRng(`open:${input.id || input.alias || 'unknown'}`);
    const pickRaw = await B.ev(lane, REVIEW_CTA_PICK_FN).catch(() => null);
    let cand = null;
    try { cand = JSON.parse(pickRaw || 'null'); } catch (e) { cand = null; }
    if (!cand || !cand.found) return { ctaClicked: 'missing', opened: false, error: 'cta_missing', ctaCandidate: cand };
    if (cand.kind === 'edit') {
      // A review already exists: never open the editor for a second submission.
      // The caller reconciles the author's review list and marks it already.
      return { ctaClicked: 'blocked', editExisting: true, opened: false, error: 'cta_edit_existing_review', ctaCandidate: cand };
    }
    if (cand.kind !== 'write' && cand.kind !== 'draft') {
      return { ctaClicked: 'unknown', opened: false, error: 'cta_unknown_kind', ctaCandidate: cand };
    }
    const clicked = await B.ev(lane, REVIEW_CTA_CLICK_JS).catch(() => 'error');
    if (clicked !== 'clicked') return { ctaClicked: clicked, opened: false, error: 'cta_' + clicked };
    await this._recoverReviewUrl(B, lane, input).catch(() => false);

    let probe = null;
    for (let i = 0; i < 18; i++) {
      await sleep(300 + rng.int(0, 250));
      const raw = await B.ev(lane, `(() => {
        const stars = [...document.querySelectorAll('input[type="radio"]')].filter(i => /^rating-/.test(i.name || '')).length;
        const ta = !!document.querySelector('textarea');
        const ce = !!document.querySelector('[contenteditable="true"][role="textbox"], [contenteditable="true"]');
        const btn = document.querySelector('button[data-testid="post-button"]');
        const submit = btn ? !btn.disabled : [...document.querySelectorAll('button,[role="button"]')]
          .some(e => /(post review|submit review)/i.test((e.textContent || '').trim()) && !e.disabled);
        return JSON.stringify({ stars, textarea: ta, editable: ce, submit, url: location.href, title: document.title });
      })()`).catch(() => null);
      try { probe = JSON.parse(raw || 'null'); } catch (e) { probe = null; }
      if (probe && (probe.textarea || probe.editable)) break;
    }
    if (!probe) return { ctaClicked: clicked, opened: false, error: 'probe_failed' };
    const star = (probe.textarea || probe.editable) ? await this._selectStar(B, lane, input.rating) : null;
    return {
      ctaClicked: clicked,
      ctaCandidate: cand,
      opened: !!(probe.textarea || probe.editable),
      stars: Number(probe.stars || 0),
      starCount: star ? star.count : 0,
      starValue: star ? star.value : null,
      starSelected: star ? !!star.selected : false,
      textarea: !!probe.textarea,
      editable: !!probe.editable,
      submit: !!probe.submit,
      url: probe.url || null,
      title: String(probe.title || '').slice(0, 120),
    };
  }

  // CDP Network tap: every POST to yelp.com in the submit window plus the JSON
  // responses, including bodies. Nothing touches the page's own JS objects.
  _networkTap(B, sid) {
    const tap = { posts: [], responses: [], finished: new Set(), bodies: new Map(), navigatedTo: null, stop: null, reset: null };
    if (typeof B.on !== 'function') return tap;
    const subs = [];
    subs.push(B.on('Network.requestWillBeSent', (p) => {
      try {
        const req = (p && p.request) || {};
        if (String(req.method || '').toUpperCase() !== 'POST') return;
        const url = String(req.url || '');
        if (!/yelp\.com/.test(url)) return;
        tap.posts.push({
          requestId: p.requestId, url, at: now(),
          bodyHead: String(req.postData || '').slice(0, 400),
          operationNames: operationNamesOf(req.postData),
          status: null, dataKeys: [], skipped: null,
        });
      } catch (e) { /* ignore */ }
    }));
    subs.push(B.on('Network.responseReceived', (p) => {
      try {
        const r = (p && p.response) || {};
        const url = String(r.url || '');
        if (!/yelp\.com/.test(url)) return;
        // Only responses to a POST that started inside this tap window count.
        const posted = tap.posts.find(x => x.requestId === p.requestId);
        if (!posted) return;
        tap.responses.push({
          requestId: p.requestId, url, status: Number(r.status) || 0,
          mimeType: String(r.mimeType || ''), at: now(), operationNames: posted.operationNames,
        });
      } catch (e) { /* ignore */ }
    }));
    // A body can only be read after the stream is complete; reading on
    // responseReceived can fail (or return a partial body) for chunked XHR.
    subs.push(B.on('Network.loadingFinished', (p) => {
      try { if (p && p.requestId) tap.finished.add(p.requestId); } catch (e) { /* ignore */ }
    }));
    subs.push(B.on('Page.frameNavigated', (p) => {
      try {
        const f = (p && p.frame) || {};
        if (!f.parentId && /yelp\.com/.test(String(f.url || ''))) tap.navigatedTo = String(f.url);
      } catch (e) { /* ignore */ }
    }));
    // Drop everything seen before the Post click: draft auto-saves and page
    // loads from the typing phase must never be mistaken for the submission.
    tap.reset = () => {
      tap.posts.length = 0;
      tap.responses.length = 0;
      tap.finished.clear();
      tap.bodies.clear();
      tap.navigatedTo = null;
    };
    tap.stop = () => { for (const un of subs) { try { if (typeof un === 'function') un(); } catch (e) { /* ignore */ } } };
    return tap;
  }

  // Read the body of each finished response and return only a real create-review
  // payload. Anything else is summarised on the post and the wait continues.
  async _tapResult(B, sid, tap) {
    if (!tap || !tap.responses || !tap.responses.length) return null;
    for (const r of tap.responses.slice()) {
      if (tap.bodies.has(r.requestId)) continue;
      // Wait for Network.loadingFinished: getResponseBody on an unfinished
      // stream is exactly how a CreateReview response gets missed.
      if (!tap.finished.has(r.requestId)) continue;
      if (!/json/i.test(r.mimeType) && !/gql|graphql|review|batch/i.test(r.url)) continue;
      let body = null;
      try {
        const b = await withTimeout(B.send('Network.getResponseBody', { requestId: r.requestId }, sid), 3000, CODES.TIMEOUT);
        body = (b && b.result && b.result.body) || null;
      } catch (e) { body = null; }
      if (!body) continue;
      tap.bodies.set(r.requestId, true);
      let json = null;
      try { json = JSON.parse(body); } catch (e) { json = null; }
      const post = tap.posts.find(x => x.requestId === r.requestId);
      if (post) { post.status = r.status; post.dataKeys = dataKeysOf(json); }
      const hit = findCreateReviewPayload(json, r.operationNames);
      if (hit) return { ok: true, status: r.status, body, json, entry: hit.entry, url: r.url };
      if (post) post.skipped = 'no_create_review';
    }
    return null;
  }

  // Visible dialog/modal state. Yelp shows hCaptcha / verify / error over the
  // form as a real dialog; capturing its text is the difference between "no
  // response" and knowing which wall blocked the submit.
  async _modalState(B, lane) {
    const raw = await B.ev(lane, `(() => {
      const vis = el => {
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity || 1) > 0.1;
      };
      const dialogs = [...document.querySelectorAll('[role="dialog"],[aria-modal="true"]')].filter(vis);
      if (!dialogs.length) return null;
      const d = dialogs[0];
      return JSON.stringify({
        htmlClass: String(document.documentElement.className || '').slice(0, 200),
        dialogClass: String(d.className || '').slice(0, 200),
        text: String(d.innerText || d.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 500),
        buttons: [...d.querySelectorAll('button,[role="button"],a')].map(b => (b.innerText || b.textContent || '').trim().slice(0, 60)).filter(Boolean).slice(0, 10),
        iframes: [...d.querySelectorAll('iframe')].map(f => String(f.src || '')).filter(Boolean).slice(0, 5),
        count: dialogs.length,
      });
    })()`).catch(() => null);
    try { return JSON.parse(raw || 'null'); } catch (e) { return null; }
  }

  // Drive the real form: click the CTA, pick stars, type into the editor, click
  // submit, and read the CreateReview response from the CDP Network layer.
  // No page monkey-patching: overriding window.fetch both misses XHR/bound
  // fetch/other endpoints and is an anti-bot tell.
  async _submitViaDom(B, lane, input, timeoutMs) {
    const rng = createSeededRng(`dom:${input.id || input.alias || 'unknown'}`);
    const rating = Math.max(1, Math.min(5, Number(input.rating) || 5));
    const sid = lane.sid;

    const pickRaw = await B.ev(lane, REVIEW_CTA_PICK_FN).catch(() => null);
    let cand = null;
    try { cand = JSON.parse(pickRaw || 'null'); } catch (e) { cand = null; }
    if (!cand || !cand.found) return { ok: false, error: 'cta_missing', ctaCandidate: cand };
    if (cand.kind === 'edit') {
      return { ok: false, error: 'cta_edit_existing_review', editExisting: true, ctaCandidate: cand };
    }
    if (cand.kind !== 'write' && cand.kind !== 'draft') {
      return { ok: false, error: 'cta_unknown_kind', ctaCandidate: cand };
    }
    const cta = await B.ev(lane, REVIEW_CTA_CLICK_JS).catch(() => 'error');
    if (cta !== 'clicked') return { ok: false, error: 'cta_' + cta, ctaCandidate: cand };
    await this._recoverReviewUrl(B, lane, input).catch(() => false);

    let ready = false;
    for (let i = 0; i < 12 && !ready; i++) {
      await sleep(300 + rng.int(0, 300));
      const probe = await B.ev(lane, `JSON.stringify({t:!!document.querySelector('textarea'), c:!!document.querySelector('[contenteditable="true"]')})`).catch(() => null);
      try { const p = JSON.parse(probe || '{}'); ready = !!(p.t || p.c); } catch (e) { ready = false; }
    }
    if (!ready) return { ok: false, error: 'editor_missing' };

    const star = await this._selectStar(B, lane, rating);
    if (!star.matched || !star.selected) {
      // Never click Post without a confirmed rating: Yelp only opens a modal
      // ("Select your rating") and sends no mutation at all.
      return {
        ok: false, error: 'star_not_accepted:' + (star.matched ? 'not_checked' : 'missing'),
        submitAttempt: { starAttempt: star.attempt, ctaCandidate: cand },
      };
    }
    await sleep(200 + rng.int(0, 400));

    const focused = await B.ev(lane, `(() => {
      const el = document.querySelector('[contenteditable="true"][role="textbox"]') || document.querySelector('textarea') || document.querySelector('[contenteditable="true"]');
      if (!el) return false;
      el.focus();
      return true;
    })()`).catch(() => false);
    if (!focused) return { ok: false, error: 'editor_focus_failed' };

    const text = String(input.comment || '');
    const normalize = v => String(v || '').trim().replace(/\s+/g, ' ');
    const want = normalize(text);
    const editorValueJs = `(() => {
      const el = document.querySelector('[contenteditable="true"][role="textbox"]') || document.querySelector('textarea') || document.querySelector('[contenteditable="true"]');
      if (!el) return '';
      const v = el.value !== undefined && el.value !== null ? el.value : (el.innerText || el.textContent || '');
      return String(v);
    })()`;
    const editorText = async () => normalize(await B.ev(lane, editorValueJs).catch(() => ''));

    // Yelp auto-saves a draft from the previous attempt. Read it first, and
    // only type after the editor is verifiably empty (or skip typing when the
    // draft already equals the exact text we want).
    const editorInitial = await editorText();
    const editorInitialLen = editorInitial.length;
    let editorCleared = false;
    let editorSkippedTyping = false;
    if (editorInitial === want) {
      editorSkippedTyping = true;
    } else {
      if (editorInitialLen > 0) {
        await B.send('Input.dispatchKeyEvent', { type: 'keyDown', modifiers: 2, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 }, sid).catch(() => null);
        await B.send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers: 2, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 }, sid).catch(() => null);
        await sleep(80);
        await B.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 }, sid).catch(() => null);
        await B.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 }, sid).catch(() => null);
        await sleep(180);
        let afterClear = await editorText();
        if (afterClear.length) {
          await B.ev(lane, `(() => {
            const el = document.querySelector('[contenteditable="true"][role="textbox"]') || document.querySelector('textarea') || document.querySelector('[contenteditable="true"]');
            if (!el) return false;
            el.focus();
            document.execCommand('selectAll');
            document.execCommand('delete');
            return true;
          })()`).catch(() => false);
          await sleep(150);
          afterClear = await editorText();
        }
        if (afterClear.length) {
          return {
            ok: false, error: 'editor_not_cleared:' + afterClear.length,
            submitAttempt: { editorInitialLen, editorBeforeLen: afterClear.length, editorCleared, editorSkippedTyping, ctaCandidate: cand },
          };
        }
        editorCleared = true;
      }
      // Small chunks + seeded pauses: large inserts are the usual cause of a
      // truncated contenteditable state.
      for (let i = 0; i < text.length;) {
        const size = rng.int(10, 20);
        const chunk = text.slice(i, i + size);
        i += chunk.length;
        // eslint-disable-next-line no-await-in-loop
        await B.send('Input.insertText', { text: chunk }, sid).catch(() => {});
        // eslint-disable-next-line no-await-in-loop
        await sleep(60 + rng.int(0, 140));
      }
    }

    let have = editorSkippedTyping ? want : await editorText();
    const editorBeforeLen = have.length;
    const ratio = t => (want.length ? t.length / want.length : 0);
    if (ratio(have) < 0.95) {
      // Append only what is missing, then re-measure. execCommand triggers the
      // input events React uses; setting .value directly would not.
      const remaining = want.slice(Math.min(have.length, want.length));
      await B.ev(lane, `(() => {
        const el = document.querySelector('[contenteditable="true"][role="textbox"]') || document.querySelector('textarea') || document.querySelector('[contenteditable="true"]');
        if (!el) return false;
        el.focus();
        return document.execCommand('insertText', false, ${JSON.stringify(remaining)});
      })()`).catch(() => false);
      await sleep(300);
      have = await editorText();
    }
    const editorLen = have.length;
    const verdict = editorLengthVerdict(editorLen, want.length);
    // Hard bound on both sides: never post a truncated or duplicated body.
    if (verdict === 'short') {
      return {
        ok: false, error: 'text_short:' + editorLen + '/' + want.length,
        submitAttempt: { editorInitialLen, editorBeforeLen, editorAfterLen: editorLen, editorCleared, editorSkippedTyping, ctaCandidate: cand },
      };
    }
    if (verdict === 'overlong') {
      return {
        ok: false, error: 'text_overlong:' + editorLen + '/' + want.length,
        submitAttempt: { editorInitialLen, editorBeforeLen, editorAfterLen: editorLen, editorCleared, editorSkippedTyping, ctaCandidate: cand },
      };
    }

    // Real mouse click on the button box: React/Lexical only react reliably to
    // trusted pointer events. `.click()` stays as a last-resort fallback.
    const boxRaw = await B.ev(lane, `(() => {
      const btn = document.querySelector('button[data-testid="post-button"]');
      const el = btn || [...document.querySelectorAll('button,[role="button"]')].find(e => /(post review|submit review)/i.test((e.textContent || '').trim()));
      if (!el) return JSON.stringify({ found: false });
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      const cx = Math.round(r.x + r.width / 2);
      const cy = Math.round(r.y + r.height / 2);
      const hit = document.elementFromPoint(cx, cy);
      const hij = hit ? (hit.closest('button,[role="button"],a') || hit) : null;
      const inViewport = r.top >= 0 && r.left >= 0 && r.bottom <= (window.innerHeight || 0) && r.right <= (window.innerWidth || 0);
      return JSON.stringify({
        found: true, disabled: !!el.disabled, selector: btn ? 'post-button' : 'text-match',
        x: cx, y: cy, w: Math.round(r.width), h: Math.round(r.height),
        inViewport,
        hitMatchesButton: !!(hij && (hij === el || el.contains(hij) || hij.contains(el))),
        hitSummary: hit ? ((hit.tagName || '') + (hit.getAttribute && hit.getAttribute('data-testid') ? '[' + hit.getAttribute('data-testid') + ']' : '') + (hit.className && typeof hit.className === 'string' ? '.' + String(hit.className).split(/\\s+/).slice(0, 3).join('.') : '')).slice(0, 120) : 'none',
        text: (el.textContent || '').trim().slice(0, 40),
      });
    })()`).catch(() => null);
    let box = null;
    try { box = JSON.parse(boxRaw || 'null'); } catch (e) { box = null; }
    const submitAttempt = {
      selector: (box && box.selector) || 'missing',
      disabled: !!(box && box.disabled),
      found: !!(box && box.found),
      box: box ? { x: box.x, y: box.y, w: box.w, h: box.h } : null,
      inViewport: !!(box && box.inViewport),
      hitMatchesButton: !!(box && box.hitMatchesButton),
      hitSummary: (box && box.hitSummary) || null,
      text: (box && box.text) || '',
      ctaCandidate: cand,
      starAttempt: star.attempt || null,
      editorInitialLen,
      editorBeforeLen,
      editorAfterLen: null,
      editorCleared,
      editorSkippedTyping,
      posts: [],
      domErrors: [],
      modal: null,
      navigatedTo: null,
      at: new Date().toISOString(),
    };
    if (!box || !box.found) { submitAttempt.editorAfterLen = have.length; return { ok: false, error: 'submit_missing_or_disabled', submitAttempt }; }
    if (box.disabled) { submitAttempt.disabled = true; submitAttempt.editorAfterLen = have.length; return { ok: false, error: 'submit_missing_or_disabled', submitAttempt }; }

    const urlBefore = await B.ev(lane, 'location.href').catch(() => null);
    // A dialog already open means the form is not ready to submit.
    const preModal = await this._modalState(B, lane).catch(() => null);
    if (preModal) {
      submitAttempt.modal = preModal;
      submitAttempt.editorAfterLen = have.length;
      return { ok: false, error: 'modal_before_submit', submitAttempt };
    }
    // Last safe point to claim the target slot. A refusal here aborts before
    // any submit traffic; the action engine maps it to ACTION_RETRY.
    if (typeof input.onPhase === 'function') await input.onPhase('submit');
    let tap = null;
    try {
      await B.send('Network.enable', {}, sid);
      tap = this._networkTap(B, sid);
      // Window starts here: only requests triggered by the Post click count.
      if (tap && typeof tap.reset === 'function') tap.reset();
      await B.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y }, sid);
      await sleep(80 + rng.int(0, 120));
      await B.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 }, sid).catch(() => null);
      await B.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 }, sid).catch(() => null);
    } catch (e) {
      // Fall back to a DOM click; capture still runs because Network.enable was
      // attempted before the click.
      tap = tap || this._networkTap(B, sid);
      await B.ev(lane, `(() => {
        const btn = document.querySelector('button[data-testid="post-button"]');
        const el = btn || [...document.querySelectorAll('button,[role="button"]')].find(e => /(post review|submit review)/i.test((e.textContent || '').trim()));
        if (el) el.click();
        return !!el;
      })()`).catch(() => {});
    }

    const deadline = now() + Math.max(5000, Number(timeoutMs || 30000));
    const startUrl = urlBefore || null;
    const loopStart = now();
    let failFastModal = null;
    let result = null;
    while (now() < deadline) {
      // eslint-disable-next-line no-await-in-loop
      result = await this._tapResult(B, sid, tap).catch(() => null);
      if (result) break;
      // A new dialog plus no GQL POST means the click was rejected client-side;
      // spending the full 30s adds nothing.
      if (now() - loopStart > 3000) {
        const hasGqlPost = !!(tap && tap.posts && tap.posts.some(p => /\/gql|graphql/i.test(p.url)));
        if (!hasGqlPost) {
          // eslint-disable-next-line no-await-in-loop
          const m = await this._modalState(B, lane).catch(() => null);
          if (m) { failFastModal = m; break; }
        }
      }
      if (tap && tap.navigatedTo && (!startUrl || tap.navigatedTo !== startUrl)) {
        result = { ok: true, status: 200, body: '', json: null, navigatedTo: tap.navigatedTo };
        break;
      }
      // eslint-disable-next-line no-await-in-loop
      await sleep(250);
    }

    submitAttempt.posts = (tap && tap.posts ? tap.posts : []).map(p => ({
      url: p.url, at: p.at, operationNames: p.operationNames || [],
      status: p.status, dataKeys: p.dataKeys || [], skipped: p.skipped || null,
      bodyHead: p.bodyHead,
    }));
    submitAttempt.navigatedTo = (tap && tap.navigatedTo) || null;
    const editorAfter = await editorText().catch(() => '');
    submitAttempt.editorAfterLen = editorAfter.length;
    submitAttempt.domErrors = await B.ev(lane, `(() => {
      const nodes = [...document.querySelectorAll('[role="alert"],[data-testid*="error" i],[class*="alert" i],[class*="error" i]')];
      return JSON.stringify(nodes.slice(0, 5).map(n => (n.innerText || n.textContent || '').trim().slice(0, 160)).filter(Boolean));
    })()`).catch(() => '[]');
    try { submitAttempt.domErrors = JSON.parse(submitAttempt.domErrors || '[]'); } catch (e) { submitAttempt.domErrors = []; }
    if (tap && typeof tap.stop === 'function') tap.stop();

    if (result) return { ...result, submitAttempt };
    if (failFastModal) {
      submitAttempt.modal = failFastModal;
      return { ok: false, error: 'modal_after_submit', submitAttempt };
    }
    submitAttempt.modal = await this._modalState(B, lane).catch(() => null);
    return { ok: false, error: 'no_response', submitAttempt };
  }

  // G1 entry point: run the whole journey on a real Chrome profile and stop
  // before the submit click. Used by `act --dry-run` with browser transport.
  async previewJourney(ctx, job) {
    const input = {
      ...this._createInput(job),
      alias: job.alias || null,
      biz: job.biz || null,
      city: job.city || null,
      ts: job.ts,
      id: job.id,
      profileDir: job.profileDir || null,
      locale: job.locale || 'en-US',
      tz: job.tz || null,
      dryRun: true,
      handle: job.handle || null,
      resolveVisit: job.resolveVisit || null,
    };
    return this.browserSem.use(() => withTimeout(
      this._createInBrowser(ctx, input),
      Number(this.cfg.timeouts.browserCreateMs || 90000),
      CODES.TIMEOUT,
    ));
  }

  _impit(ctx) {
    const key = `${ctx.proxy_url || 'direct://'}|${ctx.user_agent || ''}`;
    if (this.impitPools.has(key)) return this.impitPools.get(key);
    let Impit;
    try { ({ Impit } = require('impit')); }
    catch (e) {
      throw new AppError(CODES.CONFIG_ERROR, `impit transport unavailable: ${e.message}`, {
        hint: 'Run npm install impit',
      });
    }
    const opts = {
      browser: 'chrome',
      timeout: Number(this.cfg.timeouts.createMs || 20000),
      followRedirects: false,
    };
    if (ctx.proxy_url && ctx.proxy_url !== 'direct://') opts.proxyUrl = ctx.proxy_url;
    const inst = new Impit(opts);
    this.impitPools.set(key, inst);
    return inst;
  }

  async _createWithImpit(ctx, input) {
    const body = JSON.stringify([{
      operationName: 'CreateReview',
      variables: { input },
      extensions: { operationType: 'mutation', documentId: DOC_CREATE },
    }]);
    let res;
    let text;
    try {
      res = await this._impit(ctx).fetch(`https://${HOST}/gql/batch`, {
        method: 'POST',
        headers: this._headers(ctx, {
          'content-type': 'application/json',
          'x-apollo-operation-name': 'CreateReview',
        }),
        body,
        timeout: Number(this.cfg.timeouts.createMs || 20000),
      });
      text = await res.text();
    } catch (e) {
      const msg = String((e && e.message) || e);
      if (/proxy|tunnel|407/i.test(msg)) throw new AppError(CODES.PROXY_DEAD, `impit proxy failed: ${truncate(msg, 180)}`);
      if (/timeout|timed out|EOF|ECONNRESET|connection/i.test(msg)) throw new AppError(CODES.NETWORK_TIMEOUT, `impit request failed: ${truncate(msg, 180)}`);
      throw new AppError(CODES.NETWORK_TIMEOUT, `impit error: ${truncate(msg, 180)}`);
    }
    if (Buffer.byteLength(text || '') > this.cfg.adapters.maxBodyBytes) {
      throw new AppError(CODES.RESPONSE_TOO_LARGE, 'impit response exceeded maxBodyBytes');
    }
    this._guardStatus({ status: res.status, headers: res.headers }, 'impitCreate');
    const setc = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : res.headers.get('set-cookie');
    if (setc) ctx.absorb(setc);
    let json = null;
    try { json = JSON.parse(text); } catch (e) { json = null; }
    if (json === null) {
      throw new DriftError('impit create: response is not JSON', {
        stage: 'action', status: res.status, body: text,
        missing: ['json body', '0.data.createReview', '0.errors'],
      });
    }
    return this._classify(res.status, text, false, json);
  }

  async _createInBrowser(ctx, input) {
    let openBrowser;
    let setupTab;
    try {
      ({ openBrowser, setupTab } = require('../browser/loginfarm'));
    } catch (e) {
      throw new AppError(CODES.CONFIG_ERROR, `browser transport unavailable: ${e.message}`, {
        hint: 'Chrome + pipeline/lib dependencies are required for actionTransport=browser',
      });
    }
    const C = this.cfg.chrome || {};
    const cdpConnectMs = Math.max(5000, Number(C.cdpConnectMs || 25000));
    const cdpNavMs = Math.max(3000, Number(C.cdpNavMs || 20000));
    const cdpCreateMs = Math.max(5000, Number(C.cdpCreateMs || 30000));
    let B = input.handle || null;
    let owned = !B;
    let udd = null;
    let aborted = false;
    let submitStarted = false;
    let abortHandler = null;
    const externalPhase = input.onPhase;
    input = {
      ...input,
      onPhase: async phase => {
        if (externalPhase) await externalPhase(phase);
        if (phase === 'submit') submitStarted = true;
      },
    };
    try {
      if (owned) await launchStagger({ cfg: this.cfg, log: this.log });
      const opening = owned ? openBrowser({
        proxy: ctx.proxy(),
        cacheDir: require('path').join(this.cfg.cacheDir, 'farm'),
        // Persistent profile: the same user-data-dir across recon and action.
        profileDir: input.profileDir || undefined,
        // Real visitor profile: images/fonts/media load for every session.
        assets: true,
      }) : Promise.resolve(B);
      try {
        B = await withTimeout(opening, cdpConnectMs, CODES.TIMEOUT);
      } catch (e) {
        // openBrowser cannot be cancelled; reap the browser if it arrives late.
        opening.then(late => closeBrowserAndProfile(late, {
          retries: C.profileDeleteRetries,
          delayMs: C.profileDeleteDelayMs,
          log: this.log,
        })).catch(() => {});
        throw e;
      }
      udd = profileDirOfChild(B.chrome);
      if (input.signal) {
        if (input.signal.aborted) {
          aborted = true;
          throw new AppError(CODES.NETWORK_TIMEOUT, 'create aborted before navigation', { phase: 'pre-submit', aborted: true });
        }
        abortHandler = () => {
          aborted = true;
          try { B.close(); } catch (e) { /* already gone */ }
        };
        input.signal.addEventListener('abort', abortHandler, { once: true });
      }
      const attached = await withTimeout(B.send('Target.attachToTarget', { targetId: B.first, flatten: true }), cdpNavMs, CODES.TIMEOUT);
      const sid = attached && attached.result && attached.result.sessionId;
      if (!sid) throw new AppError(CODES.NETWORK_TIMEOUT, 'browser: cannot attach to page');
      const lane = { sid };
      await withTimeout(setupTab(B, lane, { tz: input.tz || ctx.tz || null, locale: input.locale || 'en-US', assets: true }), cdpNavMs, CODES.TIMEOUT);
      for (const c of ctx.cookies || []) {
        try {
          await withTimeout(B.send('Network.setCookie', {
            name: c.name,
            value: c.value,
            domain: c.domain || '.yelp.com',
            path: c.path || '/',
            secure: c.secure !== false,
            httpOnly: !!c.httpOnly,
            url: `https://${HOST}/`,
          }, sid), 5000, CODES.TIMEOUT);
        } catch (e) { /* a cookie may be scoped differently; page fetch still uses the jar */ }
      }
      await withTimeout(B.send('Page.navigate', { url: `https://${HOST}/` }, sid), cdpNavMs, CODES.TIMEOUT);
      const navEnd = now() + cdpNavMs;
      while (now() < navEnd) {
        let state = null;
        try { state = await withTimeout(B.ev(lane, 'document.readyState'), 2500, CODES.TIMEOUT); } catch (e) { state = null; }
        if (state === 'complete' || state === 'interactive') break;
        await sleep(250);
      }

      // Journey before mutation. A review submitted from a cold home page with
      // no /biz/<alias> visit has no navigation chain behind it; Yelp scores the
      // gap as "API call without page load" and it is a hard trigger. The
      // sequence here is search -> business page -> scroll/dwell -> mutate, with
      // the origin and timezone read from the page that was actually opened.
      let origin = input.reviewOrigin;
      let journey = { ok: false, steps: [] };
      let lastHtml = '';
      if (input.alias && (C.journey !== false)) {
        const bj = await this._browseJourney(B, lane, sid, input, cdpNavMs).catch(e => ({
          journey: { ok: false, steps: [], error: String((e && e.message) || e).slice(0, 120) }, html: '',
        }));
        journey = bj.journey || journey;
        lastHtml = bj.html || '';
        if (journey.origin) origin = journey.origin;
        // The /biz page already carries the hours text. Recompute timeVisited
        // from it before the form is filled, so a missing hours_json does not
        // force an extra browser or a second navigation.
        if (typeof input.resolveVisit === 'function' && journey.hours) {
          try {
            const ts = input.resolveVisit(journey.hours);
            if (Number(ts)) {
              input.ts = Number(ts);
              input.timeVisited = Number(ts);
            }
          } catch (e) { /* hours are soft: keep the sampled fallback */ }
        }
        if (journey.tz && !input.timeVisited) input.timeVisited = timeVisitedFor(input.ts, journey.tz, input.id);
      }

      const pageError = () => {
        const code = journey.blocked === 'CHALLENGE_BLOCKED' ? CODES.CHALLENGE_BLOCKED : CODES.PAGE_LOAD_INCOMPLETE;
        const err = new AppError(code, `page ${journey.blocked}: ${(journey.page && journey.page.url) || journalUrl(journey)}`, {
          body: String(lastHtml || '').slice(0, 200000),
          url: (journey.page && journey.page.url) || null,
          status: (journey.page && journey.page.status) || null,
          journey,
        });
        err.url = (journey.page && journey.page.url) || null;
        return err;
      };
      const journalUrl = j => (j && j.steps && j.steps.length ? j.steps[j.steps.length - 1].url : '');

      if (input.dryRun) {
        if (journey.blocked) throw pageError();
        if (!journey.ok || !journey.form || !journey.form.cta) {
          const err = new DriftError('browser preview: review CTA not found on business page', {
            stage: 'action', status: (journey.page && journey.page.status) || 0,
            body: String(lastHtml || '').slice(0, 200000),
            missing: ['write-review-cta', 'journey.form.cta'],
            journey, url: (journey.page && journey.page.url) || null,
          });
          err.url = (journey.page && journey.page.url) || null;
          throw err;
        }
        const opened = await this._openReviewForm(B, lane, input).catch(() => ({ opened: false, error: 'exception' }));
        journey.form = { ...(journey.form || {}), ...opened };
        if (!opened.opened) {
          if (opened.editExisting) {
            const rec = await this._reconcileEdit(ctx, input.alias);
            return {
              status: 200, code: 'CANNOT_CREATE_REVIEW_UPDATE', encid: rec.encid,
              verdict: 'already', via: 'edit-cta-reconcile', shape: { kind: 'reconcile' }, journey,
            };
          }
          const err = new DriftError('browser preview: review form did not open after CTA click', {
            stage: 'action', status: (journey.page && journey.page.status) || 0,
            body: String(lastHtml || '').slice(0, 200000),
            missing: ['review-form', 'textarea or contenteditable', `probe:${opened.error || 'no-editor'}`],
            journey, url: (journey.page && journey.page.url) || null,
          });
          err.url = (journey.page && journey.page.url) || null;
          throw err;
        }
        return {
          status: 0, verdict: 'preview', encid: null, shape: { preview: true }, journey,
          preview: { origin, tz: journey.tz || null, form: journey.form || null },
        };
      }

      if (journey.blocked) throw pageError();

      // DOM only. If the page is a challenge/blank shell the error is a load
      // failure; only a fully loaded biz page with a missing form is drift.
      const payloadInput = { ...input, reviewOrigin: origin };
      const dom = await this._submitViaDom(B, lane, payloadInput, cdpCreateMs)
        .catch(e => {
          // Action-engine refusals (target slot, abort) must reach the engine;
          // they are not selector drift.
          if (e && e.name === 'AppError') throw e;
          return { ok: false, error: 'exception:' + String((e && e.message) || e).slice(0, 80) };
        });
      if (aborted) {
        throw new AppError(CODES.NETWORK_TIMEOUT, 'create aborted after submit timeout', {
          phase: submitStarted ? 'submit' : 'pre-submit', aborted: true,
        });
      }
      if (dom && dom.editExisting) {
        const rec = await this._reconcileEdit(ctx, input.alias);
        return {
          status: 200, code: 'CANNOT_CREATE_REVIEW_UPDATE', encid: rec.encid,
          verdict: 'already', via: 'edit-cta-reconcile', shape: { kind: 'reconcile' },
          journey, submitAttempt: (dom && dom.submitAttempt) || null,
        };
      }
      if (!dom || !dom.ok) {
        const state = await this._pageState(B, lane);
        const html = await B.ev(lane, 'document.documentElement.outerHTML').catch(() => '');
        const page = classifyPageLoad({ status: state.status, html, url: state.url });
        const ctxNow = {
          ...journey,
          page: { url: state.url, status: state.status, bytes: page.bytes, readyState: state.readyState },
          blocked: page.code || journey.blocked || null,
        };
        if (page.code) {
          const code = page.code === 'CHALLENGE_BLOCKED' ? CODES.CHALLENGE_BLOCKED : CODES.PAGE_LOAD_INCOMPLETE;
          const err = new AppError(code, `dom page ${page.code}: ${state.url}`, {
            body: String(html || '').slice(0, 200000), url: state.url, status: state.status, journey: ctxNow,
          });
          err.url = state.url;
          throw err;
        }
        const err = new DriftError(`DOM submit failed: ${dom && dom.error ? dom.error : 'unknown'}`, {
          stage: 'action', status: state.status || 0, body: String(html || '').slice(0, 200000),
          missing: [`dom:${dom && dom.error ? dom.error : 'unknown'}`, 'browser review form', 'submit control'],
          journey: ctxNow, submitAttempt: (dom && dom.submitAttempt) || (dom && dom.ctaCandidate ? { ctaCandidate: dom.ctaCandidate } : null), url: state.url,
        });
        err.url = state.url;
        throw err;
      }
      // Page unloaded before the CreateReview body arrived: the review_share
      // redirect carries the created review's own encid.
      const navEncid = encidFromReviewShare(dom && dom.navigatedTo, input.biz);
      if (navEncid && (!dom.json || !createReviewEntry(dom.json))) {
        return {
          status: 200, code: 'OK', encid: navEncid, verdict: 'created', via: 'navigation',
          shape: { kind: 'navigation', url: dom.navigatedTo },
          journey, submitAttempt: (dom && dom.submitAttempt) || null, mode: 'dom',
        };
      }

      let classified;
      try {
        classified = this._classifyWithMeta(dom, journey);
      } catch (e) {
        throw e;
      }
      return { ...classified, journey, submitAttempt: (dom && dom.submitAttempt) || null, mode: 'dom' };
    } catch (e) {
      if (aborted) {
        throw new AppError(CODES.NETWORK_TIMEOUT, 'create aborted after submit timeout', {
          phase: submitStarted ? 'submit' : 'pre-submit', aborted: true,
        });
      }
      if (isCdpDisconnectError(e)) {
        if (B && B.chrome && B.chrome.pid) killBrowserTree(B.chrome.pid);
        throw new AppError(CODES.NETWORK_TIMEOUT, `CDP disconnected: ${truncate(e.message, 160)}`, { fastFail: true });
      }
      throw e;
    } finally {
      if (input.signal && abortHandler) {
        try { input.signal.removeEventListener('abort', abortHandler); } catch (e) { /* ignore */ }
      }
      if (B && owned) {
        await closeBrowserAndProfile(B, {
          dir: udd,
          keep: !!input.profileDir,
          retries: C.profileDeleteRetries,
          delayMs: C.profileDeleteDelayMs,
          log: this.log,
        });
      }
    }
  }

  // Open the account's persistent profile and decide logged-in vs login-required
  // from /profile. The browser is returned to the caller so a login can happen in
  // the SAME window (no second Chrome).
  async openProfile({ proxy, tz, locale, profileDir, ip, timeoutMs }) {
    let loginFarmMod;
    try { loginFarmMod = require('../browser/loginfarm'); }
    catch (e) {
      throw new AppError(CODES.CONFIG_ERROR, `browser profile unavailable: ${e.message}`);
    }
    if (profileDir) hygiene.cleanStaleProfileLocks(profileDir, { log: this.log });
    const B = await loginFarmMod.openBrowser({
      proxy, cacheDir: require('path').join(this.cfg.cacheDir, 'farm'), profileDir, assets: true, log: this.log,
    });
    // Hard budget for the status probe itself: never let a slow proxy turn this
    // into a multi-minute hang. The caller wraps browser launch separately.
    const budget = Math.max(5000, Number(timeoutMs || this.cfg.timeouts.profileCheckMs || 20000));
    const check = await loginFarmMod.checkProfileSession(B, { tz, locale, ip, timeoutMs: budget });
    return { browser: B, ...check };
  }

  async login({ email, pass, proxy, tz, locale, profileDir, keepBrowser, browser }) {
    let loginFarm;
    try {
      ({ loginFarm } = require('../browser/loginfarm'));
    } catch (e) {
      throw new AppError(CODES.CONFIG_ERROR, `login farm unavailable: ${e.message}`, {
        hint: 'Chrome + pipeline/lib dependencies are required for a cold login',
      });
    }
    const rows = [];
    const started = now();
    await launchStagger({ cfg: this.cfg, log: this.log });
    const res = await loginFarm({
      accounts: [{ email, pass }],
      browser: browser || null,
      proxy,
      lanes: 1,
      tz: tz || this.cfg.recon.defaultTz,
      budget: 1,
      cacheDir: require('path').join(this.cfg.cacheDir, 'farm'),
      ip: proxy && proxy.key,
      profile: true,
      locale: locale || 'en-US',
      profileDir: profileDir || undefined,
      assets: true,
      keepBrowser: !!keepBrowser,
      onRow: row => rows.push(row),
    });
    const row = rows[0] || { state: 'unknowable', body: 'login farm produced no row' };
    return { row, stats: res && res.stats, browser: res && res.browser ? res.browser : null, ms: now() - started };
  }

  async probe(proxyUrl) {
    const ctx = { proxy_url: proxyUrl || 'direct://', user_agent: '', cookies: [], absorb() {} };
    const t0 = now();
    try {
      const res = await this._pool(ctx).request({
        method: 'GET',
        path: '/robots.txt',
        headers: { accept: '*/*' },
        timeoutMs: this.cfg.timeouts.probeMs,
      });
      return { ok: res.status > 0 && res.status < 500, status: res.status, ms: now() - t0, protocol: res.protocol };
    } catch (e) {
      return { ok: false, status: e.status || 0, code: e.code || CODES.NETWORK_TIMEOUT, ms: now() - t0 };
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.pools.close();
    this.impitPools.clear();
  }
}

function createYelpAdapter(opts) {
  return new YelpAdapter(opts);
}

module.exports = { createYelpAdapter, YelpAdapter, parseProfile, cookieHeader, classifyPageLoad, ctaKindOf, pickReviewCta, editorLengthVerdict, journeyProbeJs, createReviewEntry, findCreateReviewPayload, operationNamesOf, encidFromReviewShare, HOST, sleep };
