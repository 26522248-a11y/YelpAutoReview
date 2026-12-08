'use strict';
// SessionContext: gói bất biến gồm proxy + UA + cookie + fingerprint.
// Recon tạo ra nó, Action PHẢI dùng lại y nguyên (proxy affinity).
const Y = require('../../pipeline/lib/yelp');
const { now } = require('./util');

function proxyToUrl(px) {
  if (!px) return 'direct://';
  const host = px.host || 'pr.oxylabs.io';
  const port = Number(px.port) || (px.kind === 'socks5' ? 1080 : 7777);
  const kind = px.kind === 'socks5' ? 'socks5' : 'http';
  const u = encodeURIComponent(px.u || '');
  const p = encodeURIComponent(px.p || '');
  const auth = u || p ? `${u}:${p}@` : '';
  return `${kind}://${auth}${host}:${port}`;
}

function parseProxyUrl(url) {
  if (!url || url === 'direct://') return null;
  try {
    const u = new URL(url);
    const kind = /^socks/i.test(u.protocol) ? 'socks5' : 'http';
    return {
      host: u.hostname,
      port: Number(u.port) || (kind === 'socks5' ? 1080 : 7777),
      u: decodeURIComponent(u.username || ''),
      p: decodeURIComponent(u.password || ''),
      kind,
      key: `${u.hostname}:${u.port || (kind === 'socks5' ? 1080 : 7777)}`,
    };
  } catch (e) { return null; }
}

function normCookie(c) {
  return {
    name: c.name, value: String(c.value == null ? '' : c.value),
    domain: c.domain || '.yelp.com', path: c.path || '/',
    expires: Number(c.expires || 0), httpOnly: !!c.httpOnly, secure: c.secure !== false,
  };
}

class SessionContext {
  constructor(o = {}) {
    this.proxy_url = o.proxy_url || 'direct://';
    this.user_agent = o.user_agent || '';
    this.cookies = (o.cookies || []).map(normCookie);
    this.tz = o.tz || '';
    this.ip = o.ip || '';
    this.fingerprint = o.fingerprint || null;
    this.created_at = Number(o.created_at || now());
    this.expires_at = Number(o.expires_at || now() + 1800000);
    this.source = o.source || 'recon';
  }

  static fromLogin(loginRow, proxy, ttlMs, meta = {}) {
    const s = loginRow && loginRow.session ? loginRow.session : loginRow;
    if (!s || !Array.isArray(s.cookies) || !s.cookies.length) throw new Error('login không trả cookie');
    return new SessionContext({
      proxy_url: proxyToUrl(proxy),
      user_agent: s.ua || meta.ua || '',
      cookies: s.cookies,
      tz: s.tz || meta.tz || '',
      ip: s.ip || meta.ip || '',
      fingerprint: meta.fingerprint || null,
      created_at: now(),
      expires_at: now() + Number(ttlMs || 1800000),
      source: 'login',
    });
  }

  static fromAccount(account, proxy, ttlMs) {
    const s = account && account.session;
    if (!s || !Array.isArray(s.cookies) || !s.cookies.length) return null;
    const created = Date.parse(s.savedAt || '') || now();
    return new SessionContext({
      proxy_url: proxyToUrl(proxy || parseProxyUrl(account.lastProxyUrl) || null),
      user_agent: s.ua || '',
      cookies: s.cookies,
      tz: s.tz || '',
      ip: s.ip || account.lastIp || '',
      fingerprint: null,
      created_at: created,
      expires_at: Math.min(created + Number(ttlMs || 1800000), now() + Number(ttlMs || 1800000)),
      source: 'cookie-reuse',
    });
  }

  expired(at = now()) { return !this.expires_at || at >= this.expires_at || !this.cookies.some(c => (c.name === 'zss' || c.name === 'ys') && c.value); }

  proxy() { return parseProxyUrl(this.proxy_url); }

  yelpSession() { return new Y.Session({ cookies: this.cookies, ua: this.user_agent, tz: this.tz, ip: this.ip, savedAt: new Date(this.created_at).toISOString() }); }

  header() { return new Y.Session({ cookies: this.cookies }).header('/'); }

  toJSON() {
    return {
      proxy_url: this.proxy_url, user_agent: this.user_agent, cookies: this.cookies,
      tz: this.tz, ip: this.ip, fingerprint: this.fingerprint,
      created_at: this.created_at, expires_at: this.expires_at, source: this.source,
    };
  }

  static parse(o) { return o ? new SessionContext(o) : null; }
}

module.exports = { SessionContext, proxyToUrl, parseProxyUrl };
