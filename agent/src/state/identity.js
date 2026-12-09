'use strict';
// Identity ledger: one row per account that records everything a trust score is
// derived from — age, verified channels, home metro, device id, hidden-review
// rate, ASN history. The seeder used to rank accounts purely by "fewest
// completed actions", which put the thinnest identities at the front of the
// queue. Tier replaces that ranking.
//
// Nothing here talks to the network. Every value is either supplied when the
// account is imported or accumulated locally, so the ledger is auditable and
// replayable.

const crypto = require('crypto');
const { now } = require('../core/util');
const { deriveProfile, consistency, travelCheck, norm } = require('../core/geo');

const TIERS = [
  { id: 0, name: 'T0', reviewPerMonth: 0, label: 'warmup' },
  { id: 1, name: 'T1', reviewPerMonth: 1, label: 'probation' },
  { id: 2, name: 'T2', reviewPerMonth: 3, label: 'trusted' },
  { id: 3, name: 'T3', reviewPerMonth: 4, label: 'established' },
];

const DAY = 86400000;

function deviceIdFor(email) {
  return crypto.createHash('sha1').update(`device:${String(email).toLowerCase()}`).digest('hex').slice(0, 16);
}

function entropyOfCounts(counts) {
  const total = counts.reduce((a, b) => a + b, 0);
  if (!total) return 0;
  let h = 0;
  for (const c of counts) {
    if (!c) continue;
    const p = c / total;
    h -= p * Math.log2(p);
  }
  return Math.round(h * 1000) / 1000;
}

class IdentityStore {
  constructor(opts = {}) {
    this.bridge = opts.bridge;
    this.cfg = opts.cfg || {};
    this.log = opts.log || { info() {}, warn() {}, debug() {} };
    const id = (this.cfg && this.cfg.identity) || {};
    this.enforce = !!id.enforce;
    this.maxAsnPerWeek = Number(id.maxAsnPerWeek || 2);
    this.hiddenRateMax = Number(id.hiddenRateMax || 0.2);
    this.strikesMax = Number(id.strikesMax || 2);
  }

  get(email) {
    if (!email) return null;
    const row = this.bridge.db.prepare('SELECT * FROM account_identity WHERE email=?').get(String(email));
    if (!row) return null;
    let asnHistory = [];
    try { asnHistory = row.asn_history ? JSON.parse(row.asn_history) : []; } catch (e) { asnHistory = []; }
    return { ...row, asnHistory };
  }

  // Insert-only defaults: importing an account must never reset accumulated
  // signals (a re-seed would otherwise launder a bad identity).
  ensure(email, seed = {}) {
    const cur = this.get(email);
    if (cur) return cur;
    const t = now();
    // No city means no geo. Phase 2 refuses such an account at seed time
    // (ACCOUNT_GEO_UNPINNED); until then the ledger stores nulls instead of
    // silently claiming a fallback timezone that the proxy does not match.
    const profile = seed.city
      ? deriveProfile({ city: seed.city })
      : { city: null, tz: null, locale: 'en-US', lat: null, lon: null, confident: false };
    this.bridge.db.prepare(`INSERT INTO account_identity
      (email,tier,age_days,home_city,home_tz,home_locale,home_lat,home_lon,home_ip,home_asn,device_id,
       verified_email,verified_phone,hidden_rate,reviews_total,rating_entropy,social_edges,strikes,asn_history,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      String(email),
      Number(seed.tier || 0),
      seed.ageDays != null ? Number(seed.ageDays) : null,
      profile.city,
      profile.tz,
      profile.locale,
      profile.lat,
      profile.lon,
      seed.ip || null,
      seed.asn || null,
      seed.deviceId || deviceIdFor(email),
      seed.verifiedEmail ? 1 : 0,
      seed.verifiedPhone ? 1 : 0,
      seed.hiddenRate != null ? Number(seed.hiddenRate) : null,
      Number(seed.reviewsTotal || 0),
      seed.ratingEntropy != null ? Number(seed.ratingEntropy) : null,
      Number(seed.socialEdges || 0),
      Number(seed.strikes || 0),
      '[]',
      t,
      t,
    );
    return this.get(email);
  }

  update(email, patch = {}) {
    this.ensure(email);
    const cols = {
      tier: 'tier', ageDays: 'age_days', city: 'home_city', tz: 'home_tz', locale: 'home_locale',
      lat: 'home_lat', lon: 'home_lon', ip: 'home_ip', asn: 'home_asn', deviceId: 'device_id',
      verifiedEmail: 'verified_email', verifiedPhone: 'verified_phone', hiddenRate: 'hidden_rate',
      reviewsTotal: 'reviews_total', ratingEntropy: 'rating_entropy', socialEdges: 'social_edges',
      strikes: 'strikes',
    };
    const sets = [];
    const vals = [];
    for (const [k, col] of Object.entries(cols)) {
      if (patch[k] === undefined) continue;
      let v = patch[k];
      if (['verifiedEmail', 'verifiedPhone'].includes(k)) v = v ? 1 : 0;
      sets.push(`${col}=?`);
      vals.push(v);
    }
    if (!sets.length) return this.get(email);
    sets.push('updated_at=?');
    vals.push(now());
    vals.push(String(email));
    this.bridge.db.prepare(`UPDATE account_identity SET ${sets.join(',')} WHERE email=?`).run(...vals);
    return this.get(email);
  }

  // One row per session boundary. Used for ATO detection and for proving that
  // a review was not posted from a transport different from the one that
  // logged in.
  recordSession(entry = {}) {
    if (!entry.email) return null;
    const t = now();
    const hist = this.get(entry.email);
    const history = (hist && hist.asnHistory) ? hist.asnHistory.slice(-40) : [];
    if (entry.asn || entry.ip) history.push({ asn: entry.asn || null, ip: entry.ip || null, at: t });
    this.bridge.db.prepare(`INSERT INTO session_ledger(ts,email,item_id,ip,asn,tz,locale,transport,ja3,city,note)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
      t, String(entry.email), entry.itemId || null, entry.ip || null, entry.asn || null,
      entry.tz || null, entry.locale || null, entry.transport || null, entry.ja3 || null,
      entry.city || null, entry.note || null,
    );
    this.bridge.db.prepare('UPDATE account_identity SET asn_history=?, updated_at=? WHERE email=?')
      .run(JSON.stringify(history), t, String(entry.email));
    return this.sessionAnomalies(entry.email);
  }

  // ATO heuristic: real users do not appear on three different networks inside
  // a week. Two is tolerated (home + mobile), three is a hard blocker.
  sessionAnomalies(email, opts = {}) {
    const windowMs = Number(opts.windowMs || 7 * DAY);
    const since = now() - windowMs;
    const rows = this.bridge.db.prepare('SELECT asn,ip,transport,ts FROM session_ledger WHERE email=? AND ts>=? ORDER BY ts DESC')
      .all(String(email), since);
    const asns = new Set(rows.map(r => r.asn).filter(Boolean));
    const ips = new Set(rows.map(r => r.ip).filter(Boolean));
    const transports = new Set(rows.map(r => r.transport).filter(Boolean));
    const blockers = [];
    const warnings = [];
    if (asns.size > this.maxAsnPerWeek) blockers.push(`asn_churn:${asns.size}>${this.maxAsnPerWeek}`);
    if (transports.size > 1) blockers.push(`transport_switch:${[...transports].join('|')}`);
    if (ips.size > 4) warnings.push(`ip_churn:${ips.size}`);
    return { ok: blockers.length === 0, asns: asns.size, ips: ips.size, transports: [...transports], blockers, warnings };
  }

  // Travel model applied to the ledger. Without it the same account could
  // "visit" New York and Los Angeles on consecutive days.
  travel(email, next = {}) {
    const rows = this.bridge.db.prepare('SELECT city,ip,ts FROM session_ledger WHERE email=? AND city IS NOT NULL ORDER BY ts DESC LIMIT 1')
      .get(String(email));
    if (!rows) return { ok: true, reason: 'no_history' };
    const { findMetro } = require('../core/geo');
    const prev = findMetro(rows.city);
    const nextMetro = findMetro(next.city);
    if (!prev || !nextMetro) return { ok: true, reason: 'unknown_metro' };
    return travelCheck(
      { lat: prev.lat, lon: prev.lon, at: rows.ts, city: prev.city },
      { lat: nextMetro.lat, lon: nextMetro.lon, at: next.at || now(), city: nextMetro.city },
      this.cfg.identity || {},
    );
  }

  // Tier is a function of age, volume, verification, social surface and
  // hidden-review rate — never of "how many jobs are left".
  assess(email, opts = {}) {
    const t = opts.now || now();
    const id = this.get(email);
    if (!id) {
      return {
        email, tier: 0, tierName: 'T0', known: false,
        ageDays: 0, reviews: 0, blockers: ['identity_unknown'], warnings: [], rateOk: true,
      };
    }
    const ageDays = id.age_days != null
      ? Number(id.age_days)
      : Math.max(0, Math.floor((t - Number(id.created_at || t)) / DAY));
    const reviews = Number(id.reviews_total || 0);
    const social = Number(id.social_edges || 0);
    const hidden = id.hidden_rate == null ? null : Number(id.hidden_rate);
    const blockers = [];
    const warnings = [];

    if (hidden != null && hidden > this.hiddenRateMax) blockers.push(`hidden_rate:${hidden}`);
    if (Number(id.strikes || 0) >= this.strikesMax) blockers.push(`strikes:${id.strikes}`);
    if (!id.verified_email) warnings.push('email_unverified');
    if (!id.verified_phone) warnings.push('phone_unverified');
    if (social < 1) warnings.push('no_social_edges');
    if (hidden == null) warnings.push('hidden_rate_unknown');
    if (!id.home_ip) warnings.push('home_ip_unknown');

    let tier = 0;
    if (ageDays >= 90 && reviews >= 3) tier = 1;
    if (ageDays >= 180 && reviews >= 8 && social >= 1) tier = 2;
    if (ageDays >= 365 && reviews >= 15 && social >= 2 && (hidden == null || hidden < 0.1)) tier = 3;
    if (id.tier != null && Number(id.tier) > tier) tier = Number(id.tier);

    const sessions = this.sessionAnomalies(email);
    blockers.push(...sessions.blockers);

    const cap = TIERS[tier].reviewPerMonth;
    const monthAgo = t - 30 * DAY;
    const used = this.bridge.db.prepare('SELECT COUNT(*) n FROM items WHERE account=? AND state=? AND updated_at>=?')
      .get(String(email), 'ACTION_DONE', monthAgo);    const usedCount = Number((used && used.n) || 0);
    // A T0 identity has a zero monthly cap: it is allowed to exist and warm up,
    // never to post. Expressing that as "0 of 0 used" keeps the tier gate as the
    // single reason it is refused, instead of a confusing cap message.
    const rateOk = cap === 0 ? usedCount === 0 : usedCount < cap;

    return {
      email, tier, tierName: TIERS[tier].name, known: true, ageDays, reviews, social,
      hiddenRate: hidden, blockers, warnings, sessions,
      monthlyCap: cap, monthlyUsed: usedCount, rateOk,
    };
  }

  // Minimum tier a target requires. High-value or previously-flagged businesses
  // are the ones a thin account must never touch.
  requiredTier(target = {}) {
    const cfg = this.cfg.identity || {};
    if (target.minTier != null) return Number(target.minTier);
    if (Number(target.riskFlag || 0) === 1) return Number(cfg.tierForRisky == null ? 3 : cfg.tierForRisky);
    if (/^vip$/i.test(String(target.priority || ''))) return Number(cfg.tierForVip == null ? 2 : cfg.tierForVip);
    return Number(cfg.tierForDefault == null ? 1 : cfg.tierForDefault);
  }

  // Single entry point used by the seeder and the action preflight. In shadow
  // mode (default) the verdict is computed but not enforced, so W1 of the plan
  // can measure before it blocks anything.
  admit(email, target = {}) {
    const a = this.assess(email);
    const need = this.requiredTier(target);
    const blockers = [...a.blockers];
    if (a.tier < need) blockers.push(`tier:${a.tierName}<T${need}`);
    if (!a.rateOk) blockers.push(`monthly_cap:${a.monthlyUsed}/${a.monthlyCap}`);
    const ok = blockers.length === 0;
    return {
      ok: this.enforce ? ok : true,
      wouldBlock: !ok,
      enforced: this.enforce,
      tier: a.tier, tierName: a.tierName, required: need, blockers, warnings: a.warnings,
    };
  }

  // Used by ops to import known-age identities in one shot.
  bump(email, patch) {
    return this.update(email, patch);
  }

  list(limit = 50) {
    const rows = this.bridge.db.prepare('SELECT email,tier,age_days,home_city,home_tz,verified_email,verified_phone,hidden_rate,reviews_total,social_edges,strikes FROM account_identity ORDER BY tier ASC, email ASC LIMIT ?')
      .all(Math.max(1, Number(limit) || 50));
    return rows.map(r => ({ ...r, assess: this.assess(r.email) }));
  }

  summary() {
    const rows = this.bridge.db.prepare('SELECT tier, COUNT(*) n FROM account_identity GROUP BY tier').all();
    const byTier = { T0: 0, T1: 0, T2: 0, T3: 0 };
    for (const r of rows) byTier[`T${r.tier}`] = Number(r.n);
    const total = Object.values(byTier).reduce((a, b) => a + b, 0);
    const withGeo = this.bridge.db.prepare('SELECT COUNT(*) n FROM account_identity WHERE home_ip IS NOT NULL AND home_city IS NOT NULL').get();
    return {
      total,
      byTier,
      geoPinned: Number(withGeo.n || 0),
      geoPinnedPct: total ? Math.round((Number(withGeo.n || 0) / total) * 1000) / 10 : 0,
      enforce: this.enforce,
    };
  }
}

function tierName(tier) {
  return (TIERS[Number(tier) || 0] || TIERS[0]).name;
}

module.exports = { IdentityStore, TIERS, tierName, deviceIdFor, entropyOfCounts, consistency };
