'use strict';
// Proxy inventory + health. Accepts every format the old pipelines accept:
//   http://user:pass@host:port
//   socks5://user:pass@host:port
//   host:port:user:pass
//   host:port
//   user:pass                      (Oxylabs-style, sticky session suffix)
// Credentials never leave this module in logs; stats() exposes host:port only.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { now, atomicWrite, sha1 } = require('../core/util');
const { AppError, CODES } = require('../core/errors');

function parseProxyLine(line) {
  const s = String(line || '').trim();
  if (!s || s.startsWith('#')) return null;
  if (/^(https?|socks5h?):\/\//i.test(s)) {
    try {
      const u = new URL(s);
      const socks = /^socks/i.test(u.protocol);
      return {
        host: u.hostname,
        port: Number(u.port) || (socks ? 1080 : 7777),
        u: decodeURIComponent(u.username || ''),
        p: decodeURIComponent(u.password || ''),
        kind: socks ? 'socks5' : 'http',
        explicit: true,
      };
    } catch (e) {
      return null;
    }
  }
  const parts = s.split(':');
  if (parts.length >= 4 && /^\d+$/.test(parts[1])) {
    const kind = /^socks/i.test(parts[0]) ? 'socks5' : 'http';
    return { host: parts[0], port: Number(parts[1]), u: parts[2], p: parts.slice(3).join(':'), kind, explicit: true };
  }
  if (parts.length === 2 && /^\d+$/.test(parts[1])) {
    return { host: parts[0], port: Number(parts[1]), u: '', p: '', kind: /^socks/i.test(parts[0]) ? 'socks5' : 'http', explicit: true };
  }
  if (parts.length === 2) {
    return { host: 'pr.oxylabs.io', port: 7777, u: parts[0], p: parts[1], kind: 'http', explicit: false };
  }
  if (parts.length === 3 && /@/.test(parts[0])) {
    const [user, pass] = parts[0].split('@');
    return { host: parts[1], port: Number(parts[2]), u: user, p: pass, kind: 'http', explicit: true };
  }
  return null;
}

function keyOf(px) {
  // Full user identity, not host:port. Gateway pools (Oxylabs/SocksNode) share
  // one host:port across every session; truncating this hash or falling back to
  // host:port makes byId() return the first entry and loses the pinned exit.
  return `${px.host}:${px.port}|${px.kind}|${sha1(px.u || 'none')}`;
}

function parseProxies(text) {
  const out = [];
  const seen = new Set();
  for (const line of String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const px = parseProxyLine(line);
    if (!px || !px.host) continue;
    px.key = keyOf(px);
    if (seen.has(px.key)) continue;
    seen.add(px.key);
    out.push(px);
  }
  return out;
}

// One canonical city slug: pick() writes it into the gateway credential and
// recon verifies the rotated exit against it. Never duplicate this regex.
function citySlug(city) {
  return String(city || '').replace(/[^a-z0-9_]/gi, '_').toLowerCase();
}

function citySuffix(city) {
  const slug = citySlug(city);
  return slug ? `-city-${slug}` : '';
}

// Gateway usernames encode geo and the rotating session, e.g.
// `user-country-us-state-virginia-asn-123-session-abcd-lifetime-10`. Reading it
// is the only way to prove a static `host:port:user:pass` exit is in-metro.
function parseProxyGeo(px) {
  const u = String((px && px.u) || '');
  if (!u) return null;
  const country = (u.match(/(?:^|-)country-([a-z]{2})(?=-|$)/i) || [])[1];
  // state may be followed by -asn-, -city-, -session- or -lifetime-.
  const state = (u.match(/(?:^|-)state-([a-z][a-z_]*?)(?=-asn-|-city-|-session-|-lifetime-|$)/i) || [])[1];
  const city = (u.match(/(?:^|-)city-([a-z][a-z_-]*?)(?=-asn-|-session-|-lifetime-|$)/i) || [])[1];
  const session = (u.match(/(?:^|-)session-([A-Za-z0-9]+)/i) || [])[1];
  if (!country && !state) return null;
  return {
    country: country ? country.toLowerCase() : null,
    state: state ? state.toLowerCase().replace(/_/g, ' ') : null,
    city: city ? city.toLowerCase().replace(/[-_]/g, ' ') : null,
    session: session || null,
  };
}

class ProxyPool {
  constructor(opts = {}) {
    this.file = opts.file || null;
    this.items = opts.items || [];
    this.health = {};
    this.used = 0;
    this.loadHealth();
  }

  static fromFile(file) {
    if (!file || !fs.existsSync(file)) return new ProxyPool({ file, items: [] });
    const text = fs.readFileSync(file, 'utf8');
    const stateFile = file.replace(/\.txt$/i, '') + '.health.json';
    return new ProxyPool({ file: stateFile, items: parseProxies(text) });
  }

  loadHealth() {
    if (!this.file) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.health = raw && typeof raw === 'object' ? raw : {};
    } catch (e) {
      this.health = {};
    }
  }

  saveHealth() {
    if (!this.file) return;
    try { atomicWrite(this.file, JSON.stringify(this.health, null, 1)); } catch (e) { /* ignore */ }
  }

  all() { return this.items.slice(); }

  // Sticky lookup: an account pins host:port (or full key) and must always exit
  // through that proxy. Returns null when the pinned proxy is gone.
  byId(id) {
    if (!id) return null;
    const raw = String(id).trim();
    // 1) exact key (host:port|kind|sha1(user)) — the only unambiguous form
    //    on gateways where many sessions share one host:port.
    const byKey = this.items.find(px => px.key === raw);
    if (byKey) return byKey;
    // 1b) legacy key from older builds: host:port|kind|8-char hash. Match the
    //     hash prefix so an existing pin survives the full-hash migration.
    const legacy = raw.match(/^([^|]+)\|([^|]+)\|([0-9a-f]{8,40})$/i);
    if (legacy) {
      const [host, port] = legacy[1].split(':');
      const hit = this.items.find(px => (
        px.host === host
        && Number(px.port) === Number(port)
        && px.kind === legacy[2]
        && sha1(px.u || 'none').slice(0, legacy[3].length) === legacy[3].toLowerCase()
      ));
      if (hit) return hit;
    }
    // 2) full line host:port:user:pass
    const full = this.items.find(px => `${px.host}:${px.port}:${px.u}:${px.p}` === raw);
    if (full) return full;
    // 3) host:port:user (session identity without the secret)
    const m = raw.match(/^([^:]+):(\d+):(.+)$/);
    if (m) {
      const hit = this.items.find(px => px.host === m[1] && Number(px.port) === Number(m[2]) && px.u === m[3]);
      if (hit) return hit;
    }
    // 4) legacy host:port (ambiguous on shared gateways; first match wins)
    const [host, port] = raw.split(':');
    if (!host) return null;
    return this.items.find(px => px.host === host && (!port || Number(px.port) === Number(port))) || null;
  }

  alive() {
    const t = now();
    return this.items.filter(px => {
      const h = this.health[px.key] || {};
      if (h.dead) return false;
      return !(Number(h.until) > t);
    });
  }

  // Health lookup for a pinned proxy. `byId` deliberately resolves legacy
  // host:port pins, so this must use the resolved entry's key.
  healthFor(idOrProxy) {
    const px = typeof idOrProxy === 'string' ? this.byId(idOrProxy) : idOrProxy;
    if (!px) return { missing: true, dead: true, until: 0, alive: false };
    // Existing health files use the pre-migration 8-char key. Read both so a
    // dead/cooldown exit cannot be skipped just because the key format changed.
    const legacyKey = `${px.host}:${px.port}|${px.kind}|${sha1(px.u || 'none').slice(0, 8)}`;
    const h = this.health[px.key] || this.health[legacyKey] || {};
    const until = Number(h.until) || 0;
    return {
      key: px.key,
      missing: false,
      dead: !!h.dead,
      until,
      alive: !h.dead && !(until > now()),
    };
  }

  score(px) {
    const h = this.health[px.key] || {};
    return (Number(h.ok) || 0) * 2 - (Number(h.fail) || 0) * 3 - (Number(h.quota) || 0) * 5;
  }

  pick(opts = {}) {
    const pool = this.alive();
    if (!pool.length) return null;
    const ranked = pool.slice().sort((a, b) => this.score(b) - this.score(a));
    const top = ranked.slice(0, Math.max(1, Math.ceil(ranked.length * 0.6)));
    const base = top[this.used++ % top.length];
    const ttl = Number(opts.ttl || 1800);
    const city = citySuffix(opts.city);
    const suffix = base.explicit ? '' : `${city}-sessid-${crypto.randomBytes(4).toString('hex')}-sesstime-${ttl}`;
    return { ...base, u: base.u ? base.u + suffix : base.u, key: base.key };
  }

  // Rotate across static exits that provably share the account's state. The
  // username itself carries `country/state/session`; no suffix is appended
  // because `host:port:user:pass` entries are explicit.
  /**
   * @param {{ state?: string, country?: string, excludeKey?: string|null }} [opts]
   */
  /**
   * @param {{ state?: string, country?: string, excludeKey?: string|null }} [opts]
   */
  pickSameGeo({ state, country = 'us', excludeKey = null } = {}) {
    if (!state) return null;
    const want = String(state).toLowerCase().replace(/_/g, ' ');
    const pool = this.alive().filter(px => {
      if (excludeKey && String(px.key) === String(excludeKey)) return false;
      const geo = parseProxyGeo(px);
      if (!geo || geo.state !== want) return false;
      return !country || !geo.country || geo.country === String(country).toLowerCase();
    });
    if (!pool.length) return null;
    const ranked = pool.slice().sort((a, b) => this.score(b) - this.score(a));
    return { ...ranked[this.used++ % ranked.length] };
  }

  // Country-only entries (no `-state-` token): the caller must geo-verify the
  // exit before pinning. Keeps the health score order and skips the current pin.
  /**
   * @param {{ country?: string, excludeKey?: string|null }} [opts]
   */
  /**
   * @param {{ country?: string, excludeKey?: string|null }} [opts]
   */
  pickByCountry({ country = 'us', excludeKey = null } = {}) {
    const want = String(country || 'us').toLowerCase();
    const pool = this.alive().filter(px => {
      if (excludeKey && String(px.key) === String(excludeKey)) return false;
      const geo = parseProxyGeo(px);
      return !!geo && geo.country === want && !geo.state;
    });
    if (!pool.length) return null;
    const ranked = pool.slice().sort((a, b) => this.score(b) - this.score(a));
    return { ...ranked[this.used++ % ranked.length] };
  }

  report(px, ok, code) {
    if (!px || !px.key) return;
    const h = this.health[px.key] || { ok: 0, fail: 0, quota: 0 };
    h.lastAt = now();
    h.lastCode = String(code || '');
    if (ok) {
      h.ok = (Number(h.ok) || 0) + 1;
      h.fail = 0;
    } else {
      h.fail = (Number(h.fail) || 0) + 1;
      if (/^40[37]$/.test(String(code))) h.until = now() + 3600e3;          // auth/quota: 1h
      else if (/^429$/.test(String(code))) h.until = now() + 180e3;          // rate: 3m
      else if (h.fail >= 5) h.until = now() + 1800e3;                        // 5 strikes: 30m
      else if (h.fail >= 3) h.until = now() + 300e3;                         // 3 strikes: 5m
    }
    if (/^407$/.test(String(code))) h.quota = (Number(h.quota) || 0) + 1;
    if ((Number(h.quota) || 0) >= 2) h.dead = true;
    // A successful probe revives a cooled-down proxy, never a quota-dead one.
    if (ok && !h.dead) h.until = 0;
    this.health[px.key] = h;
    this.saveHealth();
  }

  stats() {
    return this.items.map(px => {
      const h = this.health[px.key] || {};
      return {
        key: px.key,
        host: px.host,
        port: px.port,
        kind: px.kind,
        ok: Number(h.ok) || 0,
        fail: Number(h.fail) || 0,
        quota: Number(h.quota) || 0,
        until: Number(h.until) || 0,
        dead: !!h.dead,
        alive: !h.dead && !(Number(h.until) > now()),
      };
    });
  }

  summary() {
    return {
      total: this.items.length,
      alive: this.alive().length,
      dead: this.stats().filter(x => !x.alive).length,
    };
  }
}

function requireProxies(pool) {
  if (!pool || !pool.all().length) {
    throw new AppError(CODES.PROXY_EXHAUSTED, 'no proxies configured (proxies.txt missing or empty)', {
      hint: 'Add proxies to proxies.txt or pass --proxies FILE, then run doctor --probe --json',
    });
  }
  if (!pool.alive().length) {
    throw new AppError(CODES.PROXY_EXHAUSTED, 'all proxies are quarantined/dead', {
      hint: 'Replace proxies or run clean --json, then doctor --probe --json',
    });
  }
  return pool;
}

module.exports = { ProxyPool, parseProxies, parseProxyLine, requireProxies, keyOf, citySlug, citySuffix, parseProxyGeo };
