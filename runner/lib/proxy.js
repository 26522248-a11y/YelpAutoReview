'use strict';
const fs = require('fs');
const net = require('net');
const tls = require('tls');
const { URL } = require('url');

// --- pool parsing -----------------------------------------------------------
// user:pass                      -> Oxylabs sticky account (sessid generated)
// host:port:user:pass            -> exact-username proxy (verbatim, session baked in)
function parsePool(text) {
  const out = [];
  for (const raw of String(text).split(/\r?\n/)) {
    // Only strip the CR: a trailing space is a legal password character.
    const line = raw.replace(/\r$/, '');
    if (!line.trim() || !line.includes(':')) continue;
    // host:port:user:pass, with optional [ipv6]:port form
    let m = /^(\[[^\]]+\]|[^:]+):(\d+):([^:]+):(.+)$/.exec(line);
    if (m) {
      const acct = { id: m[3], exact: true, host: m[1].replace(/^\[|\]$/g, ''), port: Number(m[2]), user: m[3], pass: m[4] };
      out.push(acct);
      continue;
    }
    const i = line.indexOf(':');
    out.push({ id: line.slice(0, i), exact: false, host: null, port: null, user: line.slice(0, i), pass: line.slice(i + 1) });
  }
  return out;
}

function readPool(file) {
  if (!fs.existsSync(file)) return [];
  return parsePool(fs.readFileSync(file, 'utf8'));
}

function sessionFor(acct, cfg, sessid) {
  if (acct.exact) return { host: acct.host, port: acct.port, user: acct.user, pass: acct.pass, sessid: 'exact', base: acct.user, exact: true };
  return {
    host: cfg.proxy.host,
    port: cfg.proxy.port,
    user: `${acct.user}-sessid-${sessid}-sesstime-${cfg.proxy.sessionTime}`,
    pass: acct.pass,
    sessid,
    base: acct.user,
    exact: false
  };
}

// --- raw HTTP over an authenticated CONNECT tunnel --------------------------
// Keeps the gate dependency-free (no curl.exe) and works on any platform.
function tunnel(px, host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(px.port, px.host);
    let buf = '';
    const fail = e => { try { sock.destroy(); } catch (_) {} reject(e); };
    const timer = setTimeout(() => fail(new Error('CONNECT timeout')), timeoutMs);
    sock.setTimeout(timeoutMs, () => fail(new Error('CONNECT idle')));
    sock.once('error', fail);
    sock.once('connect', () => {
      const auth = Buffer.from(`${px.user}:${px.pass}`, 'utf8').toString('base64');
      sock.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`);
    });
    const onData = d => {
      buf += d.toString('latin1');
      const i = buf.indexOf('\r\n\r\n');
      if (i < 0) return;
      sock.removeListener('data', onData);
      const head = buf.slice(0, i);
      const rest = buf.slice(i + 4);
      const m = /^HTTP\/1\.[01]\s+(\d+)/i.exec(head);
      clearTimeout(timer);
      sock.setTimeout(0);
      if (!m || Number(m[1]) !== 200) { sock.destroy(); return reject(Object.assign(new Error(`CONNECT ${m ? m[1] : '??'}`), { status: Number(m ? m[1] : 0) })); }
      resolve({ sock, rest });
    };
    sock.on('data', onData);
  });
}

async function httpGet(px, url, timeoutMs) {
  const u = new URL(url);
  const port = Number(u.port || 443);
  const { sock, rest } = await tunnel(px, u.hostname, port, timeoutMs);
  return new Promise((resolve, reject) => {
    const secure = tls.connect({ socket: sock, servername: u.hostname });
    let buf = rest;
    const timer = setTimeout(() => { try { secure.destroy(); } catch (_) {} reject(new Error('GET timeout')); }, timeoutMs);
    secure.setTimeout(timeoutMs, () => { try { secure.destroy(); } catch (_) {} reject(new Error('GET idle')); });
    secure.once('error', e => { clearTimeout(timer); reject(e); });
    secure.once('secureConnect', () => {
      secure.write(
        `GET ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\nUser-Agent: Mozilla/5.0\r\nAccept: */*\r\nConnection: close\r\n\r\n`
      );
    });
    secure.on('data', d => { buf += d; });
    secure.on('end', () => {
      clearTimeout(timer);
      const s = buf.toString('utf8');
      const i = s.indexOf('\r\n\r\n');
      const head = i < 0 ? s : s.slice(0, i);
      const body = i < 0 ? '' : s.slice(i + 4);
      const m = /^HTTP\/1\.[01]\s+(\d+)/i.exec(head);
      resolve({ status: Number(m ? m[1] : 0), body, head });
    });
  });
}

// --- geo -> browser clock ---------------------------------------------------
const US_REGION_TZ = {
  CA: 'America/Los_Angeles', WA: 'America/Los_Angeles', OR: 'America/Los_Angeles', NV: 'America/Los_Angeles',
  AZ: 'America/Phoenix', CO: 'America/Denver', UT: 'America/Denver', NM: 'America/Denver', MT: 'America/Denver',
  TX: 'America/Chicago', IL: 'America/Chicago', MN: 'America/Chicago', MO: 'America/Chicago', WI: 'America/Chicago',
  LA: 'America/Chicago', OK: 'America/Chicago', KS: 'America/Chicago', NE: 'America/Chicago', IA: 'America/Chicago',
  NY: 'America/New_York', FL: 'America/New_York', GA: 'America/New_York', MA: 'America/New_York', PA: 'America/New_York',
  OH: 'America/New_York', MI: 'America/New_York', NC: 'America/New_York', VA: 'America/New_York', NJ: 'America/New_York',
  MD: 'America/New_York', DC: 'America/New_York', CT: 'America/New_York', TN: 'America/New_York', IN: 'America/New_York'
};

const COUNTRY_TZ = {
  US: 'America/Chicago', CA: 'America/Toronto', GB: 'Europe/London', UK: 'Europe/London', DE: 'Europe/Berlin',
  FR: 'Europe/Paris', NL: 'Europe/Amsterdam', ES: 'Europe/Madrid', IT: 'Europe/Rome', PL: 'Europe/Warsaw',
  SE: 'Europe/Stockholm', CH: 'Europe/Zurich', IE: 'Europe/Dublin', PT: 'Europe/Lisbon', AU: 'Australia/Sydney',
  NZ: 'Pacific/Auckland', JP: 'Asia/Tokyo', KR: 'Asia/Seoul', SG: 'Asia/Singapore', IN: 'Asia/Kolkata',
  BR: 'America/Sao_Paulo', MX: 'America/Mexico_City', AR: 'America/Argentina/Buenos_Aires', ZA: 'Africa/Johannesburg'
};

function timezoneFor(country, region) {
  const c = String(country || '').toUpperCase();
  const r = String(region || '').toUpperCase();
  if (c === 'US') return US_REGION_TZ[r] || COUNTRY_TZ.US;
  return COUNTRY_TZ[c] || '';
}

function parseGeo(body) {
  let j = {};
  try { j = JSON.parse(body); } catch (e) { /* provider returned text */ }
  const country = j.country || j.country_code || j.cc || '';
  const region = j.region || j.region_code || '';
  return {
    ip: j.ip || '',
    country,
    region,
    city: j.city || '',
    tz: j.timezone || j.time_zone || timezoneFor(country, region)
  };
}

// A fresh session is usable only if /login/ answers 200. One request, labelled QUOTA on 407.
async function gate(acct, cfg, sessid, log) {
  const px = sessionFor(acct, cfg, sessid);
  const t0 = Date.now();
  try {
    const r = await httpGet(px, cfg.target.loginUrl, cfg.proxy.gateTimeoutMs);
    const state = r.status === 200 ? 'CLEAN' : r.status === 403 ? 'DIRTY' : r.status === 407 ? 'QUOTA' : r.status === 429 ? 'BUSY' : 'DEAD';
    const out = { account: acct.id, sessid, ip: '', country: '', tz: '', login: r.status, state, ms: Date.now() - t0 };
    if (r.status === 200) {
      try {
        const g = await httpGet(px, 'https://ip.oxylabs.io/location', Math.min(20000, cfg.proxy.gateTimeoutMs));
        Object.assign(out, parseGeo(g.body));
      } catch (e) { /* geo is best-effort; TZ falls back to config */ }
    }
    if (log) log.info('gate', out);
    return out;
  } catch (e) {
    const status = e.status || 0;
    const state = status === 407 ? 'QUOTA' : status === 429 ? 'BUSY' : 'DEAD';
    if (log) log.warn('gate', { account: acct.id, sessid, login: status, state, err: e.message, ms: Date.now() - t0 });
    return { account: acct.id, sessid, ip: '', country: '', tz: '', login: status, state, ms: Date.now() - t0, err: e.message };
  }
}

module.exports = { parsePool, readPool, sessionFor, httpGet, tunnel, timezoneFor, parseGeo, gate };
