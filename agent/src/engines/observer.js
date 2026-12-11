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
const { now } = require('../core/util');

// Public review feed (discovered from the business page network trace). This is
// the only positive source for "recommended": absence from the filtered/removed
// buckets means nothing on its own.
const DOC_REVIEW_FEED = 'dc826b1825d439ff8c6e55d1362cb1dd1222b829cc07e1cf866797fda9324723';
const FEED_GUV = '2186CBB87E5EBC9F';
const FEED_PAGE = 10;
const FEED_MAX_PAGES = 8;

// Fusion returns [{ open: [{ start:'1100', end:'2100', day:0 }, ...] }].
// Collapse it to the target hours shape { open, close, days } used by policy.
function fusionHours(hours) {
  if (!Array.isArray(hours) || !hours.length) return null;
  const spans = [];
  const days = new Set();
  for (const block of hours) {
    for (const e of (block && block.open) || []) {
      const start = String(e.start || '').padStart(4, '0');
      const end = String(e.end || '').padStart(4, '0');
      if (!/^\d{4}$/.test(start) || !/^\d{4}$/.test(end)) continue;
      const so = Number(start.slice(0, 2)) + Number(start.slice(2)) / 60;
      let to = Number(end.slice(0, 2)) + Number(end.slice(2)) / 60;
      if (to <= so) to = 24;
      spans.push([so, to]);
      // Yelp Fusion uses 0=Monday..6=Sunday; sampleTimeVisited uses JS
      // getUTCDay() (0=Sunday..6=Saturday), so shift by one.
      const d = Number(e.day);
      if (Number.isFinite(d)) days.add((d + 1) % 7);
    }
  }
  if (!spans.length) return null;
  const open = Math.max(0, Math.floor(Math.min(...spans.map(s => s[0]))));
  const close = Math.min(24, Math.ceil(Math.max(...spans.map(s => s[1]))));
  if (!(close > open)) return null;
  return { open, close, days: [...days].filter(d => d >= 0 && d <= 6).sort((a, b) => a - b) };
}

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

  // Yelp Fusion (official API) is the first tier. It returns the business id,
  // name, city, review_count and the real opening-hours table in one call.
  async _fusionBusiness(alias) {
    const envName = (this.cfg.observer && this.cfg.observer.fusionApiKeyEnv) || 'YELP_FUSION_API_KEY';
    const key = process.env[envName];
    if (!key) return null;
    try {
      const res = await fetch(`https://api.yelp.com/v3/businesses/${encodeURIComponent(alias)}`, {
        headers: { Authorization: `Bearer ${key}`, accept: 'application/json' },
      });
      if (!res.ok) return null;
      const j = await res.json();
      if (!j || !j.id) return null;
      return {
        biz: j.id,
        name: j.name || null,
        city: j.location && j.location.city ? String(j.location.city) : null,
        reviewCount: Number(j.review_count || 0) || 0,
        hours: fusionHours(j.hours),
        source: 'fusion',
      };
    } catch (e) {
      this.log.warn('observer_fusion_failed', { alias, error: String((e && e.message) || e).slice(0, 160) });
      return null;
    }
  }

  // Anonymous public GQL: resolve exactly once, then read the business node from
  // the public review feed (cookies=0). Gives biz/city/review_count; hours are
  // optional and will be backfilled from the /biz DOM at action time.
  async _gqlBusiness(alias, ctx) {
    const basic = await this.adapter.resolve(alias, ctx.proxy_url);
    const biz = basic && basic.biz;
    if (!biz) return null;
    const r = await this.adapter._gql(
      ctx, 'GetBusinessReviewFeed', DOC_REVIEW_FEED,
      this._feedVariables(biz, null, 'DATE_DESC'), 'query', this.cfg.timeouts.resolveMs,
    );
    const node = r.json && r.json[0] && r.json[0].data && r.json[0].data.business;
    if (!node) return null;
    const city = node.city
      || (node.location && (node.location.city || node.location.name))
      || null;
    return {
      biz,
      name: node.name || (basic && basic.name) || null,
      city: city ? String(city) : null,
      reviewCount: Number(node.reviewCount || node.review_count || 0) || 0,
      hours: null,
      source: 'gql',
    };
  }

  async enrichTarget(alias) {
    this.init();
    const ctx = this._ctx();
    let parsed = await this._fusionBusiness(alias).catch(() => null);
    if (!parsed || !parsed.biz || !parsed.city) {
      const gql = await this._gqlBusiness(alias, ctx).catch(e => {
        this.log.warn('observer_gql_failed', { alias, error: String((e && e.message) || e).slice(0, 160) });
        return null;
      });
      if (gql) parsed = { ...(parsed || {}), ...gql, source: 'gql' };
    }
    if (!parsed) parsed = { biz: null, name: null, city: null, reviewCount: 0, hours: null, source: 'none' };
    if (!parsed.city) {
      this.log.warn('observer_enrich_blocked', {
        alias, reason: 'city_not_parsed',
        hint: 'Set YELP_FUSION_API_KEY for the official read, or check the public GQL for this alias.',
      });
    }
    const row = this.bridge.upsertTarget({
      alias,
      biz: parsed.biz || null,
      name: parsed.name || null,
      city: parsed.city || null,
      tz: null,
      hoursJson: parsed.hours ? JSON.stringify(parsed.hours) : null,
      reviewCount: parsed.reviewCount || 0,
      enrichedAt: now(),
    });
    return {
      alias,
      biz: row.biz,
      name: row.name,
      city: row.city,
      reviewCount: Number(row.review_count || 0),
      hours: row.hours_json ? JSON.parse(row.hours_json) : null,
      complete: !!(row.biz && row.city),
      source: parsed.source,
      error: row.city ? null : 'city_not_parsed',
    };
  }

  async enrichPending(limit = 10) {
    this.init();
    // `complete` is biz+city. A target missing only hours_json is NOT re-enriched:
    // the action journey backfills hours from the live business page.
    const rows = this.bridge.db.prepare('SELECT alias FROM targets WHERE biz IS NULL OR city IS NULL ORDER BY updated_at ASC LIMIT ?')
      .all(Math.max(1, Number(limit) || 10));
    const out = [];
    for (const r of rows) {
      try { out.push(await this.enrichTarget(r.alias)); }
      catch (e) { out.push({ alias: r.alias, error: String(e.message || e).slice(0, 160) }); }
    }
    return out;
  }

  async enrichPending(limit = 10) {
    this.init();
    // `complete` is biz+city. A target missing only hours_json is NOT re-enriched:
    // the action journey backfills hours from the live business page.
    const rows = this.bridge.db.prepare('SELECT alias FROM targets WHERE biz IS NULL OR city IS NULL ORDER BY updated_at ASC LIMIT ?')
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
  // A failed feed is NOT an empty feed: returning a Set here used to turn every
  // unseen encid into not_found, which is indistinguishable from a removed
  // review. Callers must branch on `ok` and keep the cohort retryable.
  async _recommendedSet(ctx, biz, want) {
    const result = {
      ok: false,
      reason: 'not_started',
      found: new Set(),
      pages: 0,
      docId: DOC_REVIEW_FEED,
      status: null,
    };
    const fail = (reason, extra = {}) => {
      result.ok = false;
      result.reason = reason;
      Object.assign(result, extra);
      this.log.warn('observer_feed_drift', {
        biz,
        docId: DOC_REVIEW_FEED,
        status: result.status,
        reason,
        error: extra.error || null,
      });
      return result;
    };
    if (!biz || !want || !want.length) return fail('missing_input');
    let after = null;
    for (let page = 0; page < FEED_MAX_PAGES; page++) {
      let res;
      try {
        res = await this.adapter._gql(ctx, 'GetBusinessReviewFeed', DOC_REVIEW_FEED, this._feedVariables(biz, after, 'DATE_DESC'), 'query', this.cfg.timeouts.resolveMs);
      } catch (e) {
        result.status = e && (e.status || (e.meta && e.meta.status)) || null;
        return fail(e && e.code ? `gql_${e.code}` : 'request_failed', {
          error: String((e && e.message) || e).slice(0, 180),
        });
      }
      result.pages = page + 1;
      const status = Number(res && res.res && res.res.status);
      result.status = Number.isFinite(status) ? status : null;
      if (result.status && result.status !== 200) return fail(`http_${result.status}`);
      if (res && res.err) {
        return fail('graphql_error', { error: String(res.err.message || res.err).slice(0, 180) });
      }
      const batch = Array.isArray(res && res.json) ? res.json : null;
      const node = batch && batch[0] && batch[0].data && batch[0].data.business;
      const conn = node && node.reviews;
      if (!batch || !conn || !Array.isArray(conn.edges)) return fail('schema_missing');
      for (const edge of conn.edges) {
        const encid = edge && edge.node && edge.node.encid;
        if (encid && want.includes(encid)) result.found.add(encid);
      }
      if (result.found.size >= want.length) {
        result.ok = true;
        result.reason = 'complete';
        return result;
      }
      const pi = conn.pageInfo;
      if (!pi) return fail('schema_missing_page_info');
      if (!pi.hasNextPage) {
        result.ok = true;
        result.reason = 'complete';
        return result;
      }
      if (!pi.endCursor) return fail('schema_missing_cursor');
      after = pi.endCursor;
    }
    result.ok = true;
    result.reason = 'page_limit';
    return result;
  }

  // Positive verification. filtered/removed come from the not-recommended GQL;
  // recommended must be *seen* in the public feed; everything else is not_found
  // only when both reads completed. A failed read leaves the encid unknown so
  // the cohort is retried instead of being closed as a missing review.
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
    let filteredOk = true;
    try {
      filtered = await this.adapter.verify(alias, list, ctx);
    } catch (e) {
      filteredOk = false;
      this.log.warn('observer_verify_failed', { alias, error: String(e.message || e).slice(0, 160) });
    }
    for (const item of (Array.isArray(filtered) ? filtered : [])) {
      if (item && item.state === 'filtered') out.set(item.encid, 'filtered');
      else if (item && item.state === 'removed') out.set(item.encid, 'removed');
    }

    const remaining = list.filter(e => !out.has(e));
    let feed = { ok: false, reason: 'no_biz_or_remaining', found: new Set() };
    if (remaining.length && biz) {
      feed = await this._recommendedSet(ctx, biz, remaining);
      if (feed.ok) {
        for (const e of remaining) if (feed.found.has(e)) out.set(e, 'recommended');
      }
    }
    const canConcludeAbsent = filteredOk && feed.ok;
    return list.map(encid => {
      if (out.has(encid)) return { encid, state: out.get(encid) };
      return { encid, state: canConcludeAbsent ? 'not_found' : 'unknown' };
    });
  }

  // Cohort verification. One anonymous read per due row; failures are recorded
  // as bucket=unknown instead of aborting the batch.
  async runDueChecks(limit = 50) {
    this.init();
    const due = this.bridge.dueObserverChecks(limit);
    const out = { checked: 0, buckets: {}, errors: 0, deferred: 0, feedErrors: 0 };
    for (const row of due) {
      let bucket = null;
      let raw = null;
      let retryable = false;
      try {
        const list = await this.verifyEncids(row.business_alias, [row.review_encid]);
        const hit = (Array.isArray(list) ? list : []).find(x => x && x.encid === row.review_encid);
        if (hit) {
          raw = hit.state;
          if (hit.state === 'unknown') {
            retryable = true;
          } else {
            bucket = hit.state === 'recommended' ? 'recommended'
              : hit.state === 'filtered' ? 'notRecommended'
                : hit.state === 'removed' ? 'removed'
                  : 'not_found';
          }
        } else {
          retryable = true;
        }
      } catch (e) {
        out.errors++;
        retryable = true;
        raw = String(e.message || e).slice(0, 160);
      }
      if (retryable) {
        // Do not set checked_at: the next observe --verify must retry this
        // cohort. A feed/network failure is not evidence the review is gone.
        out.deferred++;
        out.feedErrors++;
        this.log.warn('observer_cohort_deferred', {
          row: row.id, alias: row.business_alias, cohort: row.cohort_day, reason: raw || 'unknown',
        });
        continue;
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

module.exports = { Observer, samePath, fusionHours };
