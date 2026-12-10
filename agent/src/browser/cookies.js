'use strict';
// Cookie jar thuần: parse Set-Cookie, chọn cookie theo host/path, xuất header.
// Không phụ thuộc thư viện ngoài — chạy được cả với jar chụp từ CDP.

function parseSetCookie(line, now = Date.now()) {
  if (!line) return null;
  const i = line.indexOf(';');
  const nv = i < 0 ? line : line.slice(0, i);
  const eq = nv.indexOf('=');
  if (eq < 0) return null;
  const name = nv.slice(0, eq).trim();
  if (!name) return null;
  const c = { name, value: nv.slice(eq + 1), domain: '', path: '/', secure: false, httpOnly: false, sameSite: null, expires: 0 };
  if (i >= 0) {
    for (const part of line.slice(i + 1).split(';')) {
      const p = part.trim();
      if (!p) continue;
      const j = p.indexOf('=');
      const k = (j < 0 ? p : p.slice(0, j)).trim().toLowerCase();
      const v = j < 0 ? '' : p.slice(j + 1).trim();
      if (k === 'domain') c.domain = v.toLowerCase();
      else if (k === 'path') c.path = v || '/';
      else if (k === 'secure') c.secure = true;
      else if (k === 'httponly') c.httpOnly = true;
      else if (k === 'samesite') c.sameSite = v;
      else if (k === 'expires') { const t = Date.parse(v); if (!Number.isNaN(t)) { c.expires = t || 1; c.expired = t <= now; } }
      else if (k === 'max-age') { const s = Number(v); if (!Number.isNaN(s)) { c.expires = now + s * 1000; c.expired = s <= 0; } }
    }
  }
  return c;
}

function domainMatch(cookieDomain, host) {
  if (!cookieDomain) return true;
  const d = String(cookieDomain).replace(/^\./, '').toLowerCase();
  const h = String(host || '').toLowerCase();
  return h === d || h.endsWith('.' + d);
}

function pathMatch(cookiePath, reqPath) {
  const cp = cookiePath || '/';
  const rp = reqPath || '/';
  if (cp === '/') return true;
  return rp === cp || rp.startsWith(cp.endsWith('/') ? cp : cp + '/');
}

function alive(c, now = Date.now()) { return !c.expired && (!c.expires || Number(c.expires) > now); }

function merge(jar, c, host) {
  if (!c || !c.name) return jar;
  const key = x => x.name + '|' + (x.domain || host || '') + '|' + (x.path || '/');
  const k = key(c);
  const i = jar.findIndex(x => key(x) === k);
  if (i >= 0) jar[i] = { ...jar[i], ...c };
  else jar.push(c);
  return jar;
}

// raw: mảng set-cookie hoặc 1 chuỗi
function applySetCookie(jar, raw, host, now = Date.now()) {
  if (!raw) return jar;
  const lines = Array.isArray(raw) ? raw : [raw];
  for (const line of lines) merge(jar, parseSetCookie(line, now), host);
  return jar;
}

function cookieHeader(jar, host, reqPath = '/', now = Date.now()) {
  const out = [];
  for (const c of jar || []) {
    if (!c || !c.name || !alive(c, now)) continue;
    if (!domainMatch(c.domain, host)) continue;
    if (!pathMatch(c.path, reqPath)) continue;
    out.push(c.name + '=' + (c.value == null ? '' : c.value));
  }
  return out.join('; ');
}

// Chuẩn hoá cookie chụp từ CDP (Network.getAllCookies) về cùng schema.
function fromCdp(list) {
  return (list || []).filter(c => c && c.name).map(c => ({
    name: c.name,
    value: String(c.value == null ? '' : c.value),
    domain: c.domain || '',
    path: c.path || '/',
    secure: c.secure !== false,
    httpOnly: !!c.httpOnly,
    sameSite: c.sameSite || null,
    expires: c.expires && Number(c.expires) > 0 ? (Number(c.expires) < 1e12 ? Math.round(Number(c.expires) * 1000) : Math.round(Number(c.expires))) : 0,
  }));
}

function yelpOnly(list) { return (list || []).filter(c => /(^|\.)yelp\.com$/i.test(String(c.domain || '').replace(/^\./, ''))); }

function hasSessionCookie(jar) {
  return (jar || []).some(c => (c.name === 'zss' || c.name === 'ys') && c.value && alive(c));
}

module.exports = { parseSetCookie, applySetCookie, cookieHeader, fromCdp, yelpOnly, hasSessionCookie, domainMatch, alive };
