'use strict';
// Observer: the only component allowed to read a review bucket or a business
// page. It never touches the posting session: anonymous HTTP client, separate
// proxy pool, no cookies. That separation is the whole point of M1-03 — the
// author checking its own review is the classic bot signature.
//
// The proxy pool is a configuration contract: if observer.proxyPoolPath equals
// the posting pool, the process refuses to start the observer. A missing file
// only fails the `observe` command, never unrelated CLI/test runs.

const path = require('path');
const fs = require('fs');
const { AppError, CODES } = require('../core/errors');
const { ProxyPool } = require('../state/proxies');
const { proxyToUrl } = require('../state/session');
const { createYelpAdapter } = require('../adapters/yelp');
const { hoursFromText } = require('../content/timing');
const { now } = require('../core/util');

// Public review feed (discovered from the business page network trace). This is
// the only positive source for "recommended": absence from the filtered/removed
// buckets means nothing on its own.
const DOC_REVIEW_FEED = 'dc826b1825d439ff8c6e55d1362cb1dd1222b829cc07e1cf866797fda9324723';
const FEED_GUV = '2186CBB87E5EBC9F';
const FEED_PAGE = 10;
const FEED_MAX_PAGES = 8;

function samePath(a, b) {
  if (!a || !b) return false;
  const norm = p => path.resolve(String(p)).toLowerCase();
  return norm(a) === norm(b);
}

class Observer {
  constructor(opts = {}) {
    this.cfg = opts.cfg;
    this.bridge = opts.bridge;
    this.log = opts.log || { info() {}, warn() {}, debug() {}, error() {} };
    this.adapterOverride = opts.adapter || null;
    this.proxiesOverride = opts.proxies || null;
    this.adapter = null;
    this.proxies = null;
    this.poolPath = (this.cfg.observer && this.cfg.observer.proxyPoolPath) || null;
    // Config-level contradiction: fail as soon as the observer is constructed,
    // which only happens inside `observe`.
    if (this.poolPath && samePath(this.poolPath, this.cfg.proxiesFile)) {
      throw new AppError(CODES.CONFIG_ERROR, 'observer.proxyPoolPath must differ from the posting proxy pool', {
        hint: 'Point observer.proxyPoolPath at a separate pool file; the observer must never share an exit with an author.',
      });
    }
  }

  init() {
    if (this.adapter) return this;
    if (!this.poolPath) {
      throw new AppError(CODES.CONFIG_ERROR, 'observer.proxyPoolPath is not configured', {
        hint: 'Set agent.observer.proxyPoolPath in config.yaml to a dedicated proxy file.',
      });
    }
    if (!fs.existsSync(this.poolPath)) {
      throw new AppError(CODES.CONFIG_ERROR, `observer proxy pool not found: ${this.poolPath}`, {
        hint: 'Create the observer pool file (one proxy per line) or fix observer.proxyPoolPath.',
      });
    }
    this.proxies = this.proxiesOverride || ProxyPool.fromFile(this.poolPath);
    this.adapter = this.adapterOverride || createYelpAdapter({ cfg: this.cfg, log: this.log });

    // The observer must not exit through an IP that a posting account has pinned:
    // a "read" and a "write" from the same residential exit is exactly the link
    // the co-review graph is built to find.
    try {
      if (this.proxies && typeof this.proxies.all === 'function') {
        const pinned = this.bridge.db.prepare('SELECT sticky_proxy_id FROM accounts WHERE sticky_proxy_id IS NOT NULL').all()
          .map(r => String(r.sticky_proxy_id));
        const overlap = this.proxies.all().filter(px => pinned.some(id => id === `${px.host}:${px.port}` || id === px.key));
        if (overlap.length) {
          throw new AppError(CODES.CONFIG_ERROR, `observer pool shares ${overlap.length} exit(s) with posting accounts`, {
            hint: 'Use a dedicated observer pool; never read a bucket through an author IP.',
          });
        }
      }
    } catch (e) {
      if (e && e.code === CODES.CONFIG_ERROR) throw e;
      this.log.warn('observer_pool_check_failed', { error: String((e && e.message) || e).slice(0, 160) });
    }
    return this;
  }

  // Anonymous context: no cookies, ever. Kept as a method so a future refactor
  // cannot silently pass an author session here.
  _ctx() {
    const px = this.proxies ? this.proxies.pick({ ttl: this.cfg.recon.proxyTtlSec }) : null;
    const ctx = {
      proxy_url: px ? proxyToUrl(px) : 'direct://',
      user_agent: '',
      cookies: [],
      tz: '',
      ip: '',
      absorb() {},
      proxy() { return px || null; },
    };
    if (ctx.cookies.length) throw new AppError(CODES.CONFIG_ERROR, 'observer context must be cookie-free');
    return ctx;
  }

  async _html(ctx, urlPath) {
    const pool = this.adapter._pool(ctx);
    const res = await pool.request({
      method: 'GET',
      path: urlPath,
      headers: {
        accept: 'text/html,application/xhtml+xml',
        'accept-language': 'en-US,en;q=0.9',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
      },
      timeoutMs: this.cfg.timeouts.resolveMs,
    });
    return res;
  }

  parseBusiness(html, alias) {
    const text = String(html || '');
    const city = (text.match(/"addressLocality"\s*:\s*"([^"]{2,60})"/) || [])[1] || null;
    const reviewCount = Number((text.match(/"reviewCount"\s*:\s*"?(\d+)/) || [])[1] || (text.match(/(\d{1,6})\s+reviews?/i) || [])[1] || 0);
    const hours = hoursFromText(text);
    return { alias, city, reviewCount, hours };
  }

  // Resolve + enrich one target. The business page fetch is anonymous; the
  // resolve call is the same GQL query the old recon used, moved here so the
  // author path never touches NotRecommendedReviewsPageData.
  async enrichTarget(alias) {
    this.init();
    const ctx = this._ctx();
    let biz = null;
    let name = null;
    try {
      const t = await this.adapter.resolve(alias, ctx.proxy_url);
      biz = t.biz;
      name = t.name || null;
    } catch (e) {
      this.log.warn('observer_resolve_failed', { alias, error: String(e.message || e).slice(0, 160) });
    }
    let parsed = { alias, city: null, reviewCount: 0, hours: null };
    try {
      const res = await this._html(ctx, `/biz/${encodeURIComponent(alias)}`);
      parsed = this.parseBusiness(res.text, alias);
    } catch (e) {
      this.log.warn('observer_page_failed', { alias, error: String(e.message || e).slice(0, 160) });
    }
    const row = this.bridge.upsertTarget({
      alias,
      biz,
      name,
      city: parsed.city,
      tz: null,
      hoursJson: parsed.hours ? JSON.stringify(parsed.hours) : null,
      reviewCount: parsed.reviewCount,
      enrichedAt: now(),
    });
    return {
      alias,
      biz: row.biz,
      name: row.name,
      city: row.city,
      reviewCount: Number(row.review_count || 0),
      hours: row.hours_json ? JSON.parse(row.hours_json) : null,
      complete: !!(row.biz && row.city && row.hours_json),
    };
  }

  async enrichPending(limit = 10) {
    this.init();
    const rows = this.bridge.db.prepare('SELECT alias FROM targets WHERE biz IS NULL OR city IS NULL OR hours_json IS NULL ORDER BY updated_at ASC LIMIT ?')
      .all(Math.max(1, Number(limit) || 10));
    const out = [];
    for (const r of rows) {
      try { out.push(await this.enrichTarget(r.alias)); }
      catch (e) { out.push({ alias: r.alias, error: String(e.message || e).slice(0, 160) }); }
    }
    return out;
  }

  _feedVariables(biz, after, sortBy) {
    return {
      eliteAllStarSourceFlow: 'biz_page_review_feed',
      fetchMediaReviewContent: false,
      photoSize: 'SQUARE_348',
      encBizId: biz,
      reviewsPerPage: FEED_PAGE,
      selectedReviewEncId: '',
      hasSelectedReview: false,
      sortBy: sortBy || 'DATE_DESC',
      ratings: [5, 4, 3, 2, 1],
      queryText: '',
      isSearching: false,
      after: after || null,
      isTranslating: false,
      translateLanguageCode: 'en',
      reactionsSourceFlow: 'businessPageReviewSection',
      guv: FEED_GUV,
      minConfidenceLevel: 'HIGH_CONFIDENCE',
      highlightType: '',
      highlightIdentifier: '',
      isHighlighting: false,
    };
  }

  // Walk the public feed until every wanted encid is found or pages run out.
  async _recommendedSet(ctx, biz, want) {
    const found = new Set();
    if (!biz || !want || !want.length) return found;
    let after = null;
    for (let page = 0; page < FEED_MAX_PAGES; page++) {
      let res;
      try {
        res = await this.adapter._gql(ctx, 'GetBusinessReviewFeed', DOC_REVIEW_FEED, this._feedVariables(biz, after, page === 0 ? 'DATE_DESC' : 'DATE_DESC'), 'query', this.cfg.timeouts.resolveMs);
      } catch (e) {
        this.log.warn('observer_feed_failed', { biz, error: String(e.message || e).slice(0, 160) });
        break;
      }
      const node = res && res.json && res.json[0] && res.json[0].data && res.json[0].data.business;
      const conn = node && node.reviews;
      for (const edge of (conn && conn.edges) || []) {
        const encid = edge && edge.node && edge.node.encid;
        if (encid && want.includes(encid)) found.add(encid);
      }
      if (found.size >= want.length) break;
      const pi = conn && conn.pageInfo;
      if (!pi || !pi.hasNextPage || !pi.endCursor) break;
      after = pi.endCursor;
    }
    return found;
  }

  // Positive verification. filtered/removed come from the not-recommended GQL;
  // recommended must be *seen* in the public feed; everything else is not_found.
  async verifyEncids(alias, encids) {
    this.init();
    const list = (Array.isArray(encids) ? encids : []).filter(Boolean);
    if (!list.length) return [];
    const ctx = this._ctx();
    const out = new Map();
    const row = this.bridge.getTarget(alias);
    let biz = row && row.biz;
    if (!biz) {
      try { biz = (await this.adapter.resolve(alias, ctx.proxy_url)).biz; } catch (e) { biz = null; }
    }

    let filtered = [];
    try {
      filtered = await this.adapter.verify(alias, list, ctx);
    } catch (e) {
      this.log.warn('observer_verify_failed', { alias, error: String(e.message || e).slice(0, 160) });
    }
    for (const item of (Array.isArray(filtered) ? filtered : [])) {
      if (item && item.state === 'filtered') out.set(item.encid, 'filtered');
      else if (item && item.state === 'removed') out.set(item.encid, 'removed');
    }

    const remaining = list.filter(e => !out.has(e));
    if (remaining.length && biz) {
      const found = await this._recommendedSet(ctx, biz, remaining);
      for (const e of remaining) if (found.has(e)) out.set(e, 'recommended');
    }
    return list.map(encid => ({ encid, state: out.get(encid) || 'not_found' }));
  }

  // Cohort verification. One anonymous read per due row; failures are recorded
  // as bucket=unknown instead of aborting the batch.
  async runDueChecks(limit = 50) {
    this.init();
    const due = this.bridge.dueObserverChecks(limit);
    const out = { checked: 0, buckets: {}, errors: 0 };
    for (const row of due) {
      let bucket = 'unknown';
      let raw = null;
      try {
        const list = await this.verifyEncids(row.business_alias, [row.review_encid]);
        const hit = (Array.isArray(list) ? list : []).find(x => x && x.encid === row.review_encid);
        if (hit) {
          bucket = hit.state === 'recommended' ? 'recommended'
            : hit.state === 'filtered' ? 'notRecommended'
              : hit.state === 'removed' ? 'removed'
                : 'not_found';
          raw = hit.state;
        }
      } catch (e) {
        out.errors++;
        raw = String(e.message || e).slice(0, 160);
      }
      this.bridge.completeObserverCheck(row.id, { bucket, rawStatus: raw });
      out.checked++;
      out.buckets[bucket] = (out.buckets[bucket] || 0) + 1;
    }
    return out;
  }

  close() {
    try { if (this.adapter) this.adapter.close(); } catch (e) { /* ignore */ }
  }
}

module.exports = { Observer, samePath };
