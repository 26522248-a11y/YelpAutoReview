'use strict';
// SessionContext is the immutable contract between Recon and Action:
// proxy + UA + cookies + timezone + IP. Action must reuse it exactly.
// Stored in bridge.items.session_json; never logged in raw form.

const { now } = require('../core/util');
const { proxyLabel } = require('../core/redact');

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
    const port = Number(u.port) || (kind === 'socks5' ? 1080 : 7777);
    return {
      host: u.hostname,
      port,
      u: decodeURIComponent(u.username || ''),
      p: decodeURIComponent(u.password || ''),
      kind,
      key: `${u.hostname}:${port}`,
    };
  } catch (e) {
    return null;
  }
}

function normCookie(c) {
  return {
    name: String(c.name || ''),
    value: String(c.value == null ? '' : c.value),
    domain: c.domain || '.yelp.com',
    path: c.path || '/',
    expires: Number(c.expires || 0),
    httpOnly: !!c.httpOnly,
    secure: c.secure !== false,
  };
}

function hasAuthCookie(cookies) {
  return Array.isArray(cookies) && cookies.some(c => (c && (c.name === 'zss' || c.name === 'ys')) && c.value);
}

class SessionContext {
  constructor(o = {}) {
    this.proxy_url = o.proxy_url || 'direct://';
    this.user_agent = o.user_agent || '';
    this.cookies = (Array.isArray(o.cookies) ? o.cookies : []).filter(c => c && c.name).map(normCookie);
    this.tz = o.tz || '';
    this.locale = o.locale || 'en-US';
    this.ip = o.ip || '';
    this.fingerprint = o.fingerprint || null;
    this.created_at = Number(o.created_at || now());
    this.expires_at = Number(o.expires_at || now() + 1800000);
    this.source = o.source || 'recon';
  }

  static fromLogin(row, proxy, ttlMs, meta = {}) {
    const s = row && row.session ? row.session : row;
    if (!s || !Array.isArray(s.cookies) || !s.cookies.length) throw new Error('login returned no cookies');
    return new SessionContext({
      proxy_url: proxyToUrl(proxy),
      user_agent: s.ua || meta.ua || '',
      cookies: s.cookies,
      tz: s.tz || meta.tz || '',
      locale: s.locale || meta.locale || 'en-US',
      ip: s.ip || meta.ip || '',
      fingerprint: meta.fingerprint || null,
      created_at: now(),
      expires_at: now() + Number(ttlMs || 1800000),
      source: 'login',
    });
  }

  static fromStored(session, proxy) {
    if (!session || !Array.isArray(session.cookies) || !session.cookies.length) return null;
    const created = Number(session.created_at) || Date.parse(session.savedAt || '') || now();
    const ttl = Number(session.expires_at) - created;
    const proxied = proxy ? proxyToUrl(proxy) : session.proxy_url;
    return new SessionContext({
      ...session,
      proxy_url: proxied || 'direct://',
      created_at: created,
      expires_at: Number(session.expires_at) || created + Math.max(60000, ttl || 1800000),
      source: session.source || 'cookie-reuse',
    });
  }

  expired(at = now()) {
    if (!this.expires_at || at >= this.expires_at) return true;
    return !hasAuthCookie(this.cookies);
  }

  proxy() {
    return parseProxyUrl(this.proxy_url);
  }

  yelpSession() {
    return {
      cookies: this.cookies,
      ua: this.user_agent,
      tz: this.tz,
      locale: this.locale,
      ip: this.ip,
      savedAt: new Date(this.created_at).toISOString(),
    };
  }

  absorb(setCookieHeaders) {
    if (!setCookieHeaders) return;
    const list = Array.isArray(setCookieHeaders) ? setCookieHeaders : [setCookieHeaders];
    for (const raw of list) {
      const parts = String(raw).split(';').map(x => x.trim()).filter(Boolean);
      if (!parts.length) continue;
      const eq = parts[0].indexOf('=');
      if (eq <= 0) continue;
      const name = parts[0].slice(0, eq);
      const value = parts[0].slice(eq + 1);
      let cookie = this.cookies.find(c => c.name === name);
      if (!cookie) {
        cookie = normCookie({ name, value });
        this.cookies.push(cookie);
      } else {
        cookie.value = value;
      }
      for (const attr of parts.slice(1)) {
        const i = attr.indexOf('=');
        const k = (i < 0 ? attr : attr.slice(0, i)).toLowerCase();
        const v = i < 0 ? '' : attr.slice(i + 1);
        if (k === 'domain') cookie.domain = v;
        else if (k === 'path') cookie.path = v;
        else if (k === 'expires') {
          const t = Date.parse(v);
          if (Number.isFinite(t)) cookie.expires = t;
        } else if (k === 'httponly') cookie.httpOnly = true;
        else if (k === 'secure') cookie.secure = true;
      }
    }
  }

  summary() {
    return {
      proxy: proxyLabel(this.proxy_url),
      ip: this.ip ? String(this.ip).replace(/^(\d+\.\d+)\..*$/, '$1.*.*') : null,
      cookies: this.cookies.length,
      hasAuth: hasAuthCookie(this.cookies),
      tz: this.tz || null,
      locale: this.locale || null,
      ua: this.user_agent ? String(this.user_agent).slice(0, 40) : null,
      createdAt: new Date(this.created_at).toISOString(),
      expiresAt: new Date(this.expires_at).toISOString(),
      expired: this.expired(),
      source: this.source,
    };
  }

  toJSON() {
    return {
      proxy_url: this.proxy_url,
      user_agent: this.user_agent,
      cookies: this.cookies,
      tz: this.tz,
      locale: this.locale,
      ip: this.ip,
      fingerprint: this.fingerprint,
      created_at: this.created_at,
      expires_at: this.expires_at,
      source: this.source,
    };
  }

  static parse(o) {
    if (!o) return null;
    if (o instanceof SessionContext) return o;
    return new SessionContext(o);
  }
}

module.exports = { SessionContext, proxyToUrl, parseProxyUrl, hasAuthCookie };
