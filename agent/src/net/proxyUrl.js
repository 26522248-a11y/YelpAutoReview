'use strict';
// Proxy URL helpers shared by the adapter, observer, exit-geo probe and doctor.
// Credentials stay inside the URL; callers must never log the result unredacted.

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

function hasAuthCookie(cookies) {
  return Array.isArray(cookies) && cookies.some(c => c && (c.name === 'zss' || c.name === 'ys') && c.value);
}

function authContext({ proxy, tz, locale, userAgent, cookies }) {
  return {
    proxy_url: proxyToUrl(proxy),
    user_agent: userAgent || '',
    cookies: Array.isArray(cookies) ? cookies : [],
    tz: tz || '',
    locale: locale || 'en-US',
    ip: '',
    absorb() {},
    proxy() { return proxy || null; },
  };
}

module.exports = { proxyToUrl, parseProxyUrl, hasAuthCookie, authContext };
