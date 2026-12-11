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

  async _html(ctx, urlPath, opts = {}) {
    const pool = this.adapter._pool(ctx);
    const jar = new Map();
    const absorb = (res) => {
      const raw = res && res.headers && res.headers['set-cookie'];
      const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
      for (const sc of list) {
        const pair = String(sc).split(';')[0];
        const i = pair.indexOf('=');
        if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1));
      }
    };
    const cookieHeader = () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    const base = {
      accept: 'text/html,application/xhtml+xml',
      'accept-language': 'en-US,en;q=0.9',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-dest': 'document',
      'upgrade-insecure-requests': '1',
    };
    // Anonymous warm-up: GET / first so envoy hands out a DataDome session, then
    // reuse that exact cookie jar on the business page with a same-origin referer.
    let warm = null;
    try {
      warm = await pool.request({
        method: 'GET', path: opts.warmPath || '/',
        headers: { ...base, 'sec-fetch-site': 'none', 'sec-fetch-user': '?1' },
        timeoutMs: this.cfg.timeouts.resolveMs,
      });
      absorb(warm);
    } catch (e) {
      this.log.warn('observer_warm_failed', { error: String(e.message || e).slice(0, 160) });
    }
    const referer = opts.referer || 'https://www.yelp.com/';
    const res = await pool.request({
      method: 'GET',
      path: urlPath,
      headers: { ...base, referer, 'sec-fetch-site': 'same-origin', cookie: cookieHeader() || null },
      timeoutMs: this.cfg.timeouts.resolveMs,
    });
    absorb(res);
    return Object.assign(res, { warmStatus: warm ? warm.status : null });
  }

  // Yelp Fusion (official API) is the clean fallback when the anonymous HTML
  // read is challenged. It needs only a business id or alias in the key's scope.
  async _fusionBusiness(alias, biz) {
    const envName = (this.cfg.observer && this.cfg.observer.fusionApiKeyEnv) || 'YELP_FUSION_API_KEY';
    const key = process.env[envName];
    if (!key) return null;
    const id = biz || null;
    if (!id) return null;
    try {
      const res = await fetch(`https://api.yelp.com/v3/businesses/${encodeURIComponent(id)}`, {
        headers: { Authorization: `Bearer ${key}`, accept: 'application/json' },
      });
      if (!res.ok) return null;
      const j = await res.json();
      if (!j || !j.id) return null;
      return {
        city: j.location && j.location.city ? j.location.city : null,
        reviewCount: Number(j.review_count || 0),
        hours: null,
      };
    } catch (e) {
      return null;
    }
  }

  // Optional warm browser fallback: a throwaway anonymous profile, never the
  // posting account's Chrome.
  async _warmBrowser(alias) {
    this.log.debug('observer_warm_browser_probe', { alias, enabled: !!(this.cfg.observer && this.cfg.observer.warmBrowser) });
    if (!(this.cfg.observer && this.cfg.observer.warmBrowser)) return null;
    let loginFarmMod;
    try { loginFarmMod = require('../browser/loginfarm'); }
    catch (e) {
      this.log.warn('observer_warm_browser_failed', { alias, error: 'require:' + String((e && e.message) || e).slice(0, 160) });
      return null;
    }
    let B = null;
    try {
      B = await loginFarmMod.openBrowser({
        proxy: this._ctx().proxy(), cacheDir: path.join(this.cfg.cacheDir, 'farm'), assets: false,
        locale: 'en-US',
      });
      const a = await B.send('Target.attachToTarget', { targetId: B.first, flatten: true });
      const sid = a && a.result && a.result.sessionId;
      const lane = { sid };
      await loginFarmMod.setupTab(B, lane, { tz: 'America/New_York', locale: 'en-US', assets: false });
      await B.sendS(lane, 'Page.navigate', { url: `https://www.yelp.com/biz/${encodeURIComponent(alias)}` });
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 300));
        const ok = await B.ev(lane, "document.readyState==='complete' && !!document.body").catch(() => false);
        if (ok) break;
      }
      const html = await B.ev(lane, 'document.documentElement.outerHTML').catch(() => '');
      this.log.warn('observer_warm_browser_page', {
        alias, bytes: String(html || '').length,
        title: await B.ev(lane, 'document.title').catch(() => ''),
      });
      return html || null;
    } catch (e) {
      this.log.warn('observer_warm_browser_failed', { alias, error: String((e && e.message) || e).slice(0, 200) });
      return null;
    } finally {
      try { if (B) B.close(); } catch (e) { /* ignore */ }
    }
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
  // Last-resort public read: the same cookie-free GQL the site uses. It gives
  // biz/city/review_count but never hours, which are now soft at seed time.
  async _gqlBusiness(alias) {
    const ctx = this._ctx();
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
    };
  }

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
    let pageStatus = null;
    let failure = null;
    try {
      const res = await this._html(ctx, `/biz/${encodeURIComponent(alias)}`);
      pageStatus = res.status;
      const blocked = res.status === 403 || (/captcha-delivery|geo\.captcha/i.test(res.text || '') && String(res.text || '').length < 25000);
      if (blocked) failure = `blocked:${res.status}`;
      else parsed = this.parseBusiness(res.text, alias);
    } catch (e) {
      failure = String(e.message || e).slice(0, 160);
      this.log.warn('observer_page_failed', { alias, error: failure });
    }
    // Fallbacks only when the anonymous HTTP read did not produce a city.
    if (!parsed.city) {
      const fusion = await this._fusionBusiness(alias, biz).catch(() => null);
      if (fusion && fusion.city) {
        parsed = { ...parsed, ...fusion, source: 'fusion' };
        failure = null;
      } else {
        const gql = await this._gqlBusiness(alias).catch(() => null);
        if (gql && gql.city) {
          parsed = { ...parsed, ...gql, source: 'gql' };
          failure = null;
        }
      }
      if (!parsed.city) {
        const html = await this._warmBrowser(alias).catch(() => null);
        if (html) {
          const fromBrowser = this.parseBusiness(html, alias);
          if (fromBrowser.city) {
            parsed = { ...fromBrowser, source: 'warm-browser' };
            failure = null;
          }
        }
      }
    }
    if (!biz && parsed.biz) biz = parsed.biz;
    if (!name && parsed.name) name = parsed.name;
    if (!parsed.city) {
      this.log.warn('observer_enrich_blocked', {
        alias, status: pageStatus, reason: failure || 'city_not_parsed',
        hint: 'HTTP cookie jar failed; set YELP_FUSION_API_KEY or observer.warmBrowser=true',
      });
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
      complete: !!(row.biz && row.city),
      source: parsed.source || 'http',
      pageStatus,
      error: row.city ? null : (failure || 'city_not_parsed'),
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

module.exports = { Observer, samePath };
