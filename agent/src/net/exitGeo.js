'use strict';
// Exit geo verification. A pool entry that only records `country-us` cannot prove
// the rotated exit still sits in the account's state. Before pinning it, ask a
// geo-IP endpoint *through that exit* and require the state (or timezone) to
// match; otherwise the rotation is refused and the caller stops.
//
// Results are cached per exit key. Failures are cached briefly so a broken exit
// cannot stall every rotation.

const { PoolRegistry, DEFAULT_UA } = require('./pool');
const { proxyToUrl } = require('../net/proxyUrl');
const { stateName } = require('../core/geo');
const { now, sha1 } = require('../core/util');

const GEO_TTL_MS = 6 * 3600e3;
const ERROR_TTL_MS = 10 * 60e3;

function normState(s) {
  return String(s || '').trim().toLowerCase().replace(/_/g, ' ');
}

function createExitGeo(opts = {}) {
  const cfg = opts.cfg || {};
  const log = opts.log || { warn() {}, debug() {}, info() {} };
  const offline = !!opts.offline;
  const ttl = Number(opts.ttlMs || GEO_TTL_MS);
  const cache = new Map();
  const registry = new PoolRegistry({
    host: opts.host || 'ipinfo.io', port: 443,
    protocol: 'auto', fingerprint: cfg.adapters && cfg.adapters.fingerprint || 'chrome',
    connectMs: Number(cfg.timeouts && cfg.timeouts.connectMs || 8000),
  });

  const defaultLookup = async px => {
    const pool = registry.get({
      proxyUrl: px ? proxyToUrl(px) : 'direct://',
      ua: DEFAULT_UA, protocol: 'auto',
    });
    const res = await pool.request({
      method: 'GET', path: '/json?fields=ip,region,country,timezone',
      headers: { host: 'ipinfo.io' }, timeoutMs: 8000,
    });
    if (res.status !== 200) throw new Error(`geo status ${res.status}`);
    const j = JSON.parse(res.text || '{}');
    return { country: j.country || null, region: j.region || null, timezone: j.timezone || null };
  };
  const lookup = opts.lookup || defaultLookup;

  async function geoFor(px) {
    const key = String((px && (px.key || `${px.host}:${px.port}`)) || 'direct');
    const hit = cache.get(key);
    if (hit && hit.until > now()) return hit.geo;
    let geo = null;
    try { geo = await lookup(px); } catch (e) {
      log.warn('exit_geo_lookup_failed', { exit: key.slice(0, 40), err: String((e && e.message) || e).slice(0, 120) });
    }
    cache.set(key, { geo, until: now() + (geo ? ttl : ERROR_TTL_MS) });
    return geo;
  }

  // When the geo endpoint reports a region, the state MUST match. A matching
  // timezone alone is not proof: Virginia and Florida share America/New_York.
  // The timezone fallback only applies when region is missing.
  /**
   * @param {any} px
   * @param {{ state?: string, tz?: string }} [want]
   */
  async function verify(px, { state, tz } = {}) {
    if (offline) return false;
    const geo = /** @type {any} */ (await geoFor(px));
    if (!geo) return false;
    const wantState = normState(state);
    const wantStateName = normState(stateName(String(state || '').toUpperCase()));
    const gotState = normState(geo.region);
    const regionKnown = !!gotState;
    const stateOk = regionKnown && (gotState === wantState || gotState === wantStateName);
    const tzOk = !regionKnown && !!tz && !!geo.timezone && String(geo.timezone) === String(tz);
    const ok = regionKnown ? stateOk : tzOk;
    log.info('exit_geo_verify', {
      exit: String(px && px.key || '').slice(0, 40),
      zone: sha1(`${geo.region || ''}|${geo.timezone || ''}`).slice(0, 8),
      basis: regionKnown ? 'state' : 'tz', ok,
    });
    return ok;
  }

  return { verify, geoFor, close: () => registry.close() };
}

module.exports = { createExitGeo };
