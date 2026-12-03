'use strict';
// Lõi: store JSONL, HTTP proxy/direct, GraphQL Yelp, Google Sheets, util.
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http'), tls = require('tls'), crypto = require('crypto');

// ---------- store (SQLite là nguồn chính, JSONL là mirror) ----------
const DB = require('./db');
const DIR = path.join(__dirname, '..', 'data');
fs.mkdirSync(DIR, { recursive: true });
const file = n => path.join(DIR, n + '.jsonl');
const nowIso = () => new Date().toISOString();
const uid = p => p + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
function readJsonl(n) {
  try { return fs.readFileSync(file(n), 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean).map(l => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean); }
  catch (e) { return []; }
}
const dbOk = () => DB.available();
function read(n) { const rows = DB.readAll(n); return rows == null ? readJsonl(n) : rows; }
function write(n, rows) {
  const ok = DB.replaceAll(n, rows);
  if (!ok) { const f = file(n), tmp = f + '.tmp'; fs.writeFileSync(tmp, rows.map(r => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '')); try { fs.renameSync(tmp, f); } catch (e) { fs.writeFileSync(f, fs.readFileSync(tmp)); try { fs.unlinkSync(tmp); } catch (e2) {} } }
  return rows;
}
function append(n, o) {
  const rec = { ts: nowIso(), ...o };
  if (!DB.put(n, rec)) fs.appendFileSync(file(n), JSON.stringify(rec) + '\n');
  return rec;
}
function upsert(n, key, o) {
  const ts = nowIso();
  if (dbOk()) {
    const k = String(key(o));
    const cur = DB.readAll(n).find(r => String(key(r)) === k);
    DB.put(n, cur ? { ...cur, ...o, ts } : { ts, ...o });
    return o;
  }
  const rows = readJsonl(n), k = key(o), i = rows.findIndex(r => key(r) === k);
  if (i >= 0) rows[i] = { ...rows[i], ...o, ts }; else rows.push({ ts, ...o });
  write(n, rows); return o;
}
const find = (n, p) => read(n).find(p);
const filter = (n, p) => read(n).filter(p);
const metaGet = k => DB.metaGet(k);
const metaSet = (k, v) => DB.metaSet(k, v);

// ---------- util ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));
const VN = t => { const d = new Date(t || Date.now()), p = n => String(n).padStart(2, '0'); return `${p(d.getDate())}/${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}`; };
const FULL = t => { const d = new Date(t || Date.now()), p = n => String(n).padStart(2, '0'); return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`; };
function pairs(f) { return fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).map(s => s.trim()).filter(Boolean).map(l => { const i = l.indexOf(':'); return { u: l.slice(0, i), p: l.slice(i + 1) }; }).filter(x => x.u && x.p); }
function accounts(f) { return pairs(f).map(x => ({ email: x.u, pass: x.p })); }
const session = (base, secs = 1800, city = '') => ({ u: base.u + (city ? '-city-' + city : '') + '-sessid-' + crypto.randomBytes(4).toString('hex') + '-sesstime-' + secs, p: base.p });

// ---------- HTTP ----------
function dechunk(b) { const o = []; let p = 0; while (p < b.length) { const e = b.indexOf('\r\n', p); if (e < 0) break; const n = parseInt(b.slice(p, e).toString(), 16); if (!n) break; o.push(b.slice(e + 2, e + 2 + n)); p = e + 2 + n + 2; } return Buffer.concat(o); }
function parse(b) {
  const i = b.indexOf('\r\n\r\n'); if (i < 0) throw new Error('bad response');
  const h = b.slice(0, i).toString('latin1').split('\r\n'), st = parseInt(h[0].split(' ')[1], 10) || 0, hd = {};
  for (const l of h.slice(1)) { const k = l.indexOf(':'); if (k > 0) hd[l.slice(0, k).toLowerCase()] = l.slice(k + 1).trim(); }
  let body = b.slice(i + 4);
  if (/chunked/i.test(hd['transfer-encoding'] || '')) body = dechunk(body);
  return { status: st, headers: hd, body: body.toString('utf8') };
}
function viaProxy(px, o = {}) {
  const { host = 'www.yelp.com', path: p = '/', method = 'GET', headers = {}, body = null, timeout = 30000 } = o;
  return new Promise((res, rej) => {
    let done = false; const fin = (f, v) => { if (done) return; done = true; clearTimeout(tm); f(v); };
    const preq = http.request({ host: 'pr.oxylabs.io', port: 7777, method: 'CONNECT', path: host + ':443', agent: false, headers: { host: host + ':443', 'proxy-authorization': 'Basic ' + Buffer.from(px.u + ':' + px.p).toString('base64') } });
    const tm = setTimeout(() => { preq.destroy(); fin(rej, new Error('proxy timeout')); }, timeout);
    preq.on('error', e => fin(rej, e));
    preq.end();
    preq.on('connect', (r, sock) => {
      if (r.statusCode !== 200) { sock.destroy(); return fin(rej, new Error('proxy ' + r.statusCode)); }
      const t = tls.connect({ socket: sock, servername: host, ALPNProtocols: ['http/1.1'] });
      t.on('error', e => fin(rej, e));
      t.on('secureConnect', () => {
        const h = Object.assign({ host, connection: 'close', 'accept-encoding': 'identity' }, headers);
        if (body != null) h['content-length'] = Buffer.byteLength(body);
        t.write(`${method} ${p} HTTP/1.1\r\n` + Object.keys(h).map(k => k + ': ' + h[k]).join('\r\n') + '\r\n\r\n');
        if (body != null) t.write(body);
      });
      const c = []; t.on('data', d => c.push(d));
      t.on('end', () => { try { fin(res, parse(Buffer.concat(c))); } catch (e) { fin(rej, e); } });
      t.on('close', () => { if (!done && c.length) { try { fin(res, parse(Buffer.concat(c))); } catch (e) { fin(rej, e); } } });
    });
  });
}
async function req(px, o) {
  if (px) return viaProxy(px, o);
  const { host = 'www.yelp.com', path: p = '/', method = 'GET', headers = {}, body = null } = o || {};
  const r = await fetch('https://' + host + p, { method, headers, body: body == null ? undefined : body });
  return { status: r.status, body: await r.text() };
}
async function geo(px) {
  try {
    const j = JSON.parse((await req(px, { host: 'ip.oxylabs.io', path: '/location' })).body);
    return { ip: j.ip || null, tz: j.timezone || j.time_zone || (j.providers && j.providers.maxmind && j.providers.maxmind.time_zone_identifier) || null };
  } catch (e) { return { ip: null, tz: null }; }
}
async function ipOf(px) { return (await geo(px)).ip; }
async function gate(px, timeout = 20000) {
  try { const r = await req(px, { path: '/login/', timeout }); const code = String(r.status), len = r.body.length; return { code, len, ok: code === '200' && len > 100000 }; }
  catch (e) { return { code: '000', ok: false, err: e.message }; }
}

// Phân nhóm: Elite, >=25 review, >=10 review + 3 ảnh + avatar, >=5 review + 5 ảnh,
// hoặc >3 review + >=5 bạn bè.
function classOf(s) {
  s = s || {};
  const r = +s.reviews || 0, ph = +s.photos || 0, fr = +s.friends || 0;
  return (s.elite || r >= 25 || (r >= 10 && ph >= 3 && s.avatar) || (r >= 5 && ph >= 5) || (r > 3 && fr >= 5)) ? 'vip' : 'normal';
}

// ---------- Yelp GraphQL ----------
const QDOC = 'b63898b6758757ed72037460fdc3aa902b09c4b2099947245537c2dd0c7cf34e';
const GH = n => ({ 'content-type': 'application/json', 'x-apollo-operation-name': n, origin: 'https://www.yelp.com', referer: 'https://www.yelp.com/' });
async function resolve(px, alias) {
  const body = JSON.stringify([{ operationName: 'NotRecommendedReviewsPageData', variables: { businessEncidOrAlias: alias, nrrFirst: 1, nrrAfter: null, removedFirst: 1, removedAfter: null }, extensions: { operationType: 'query', documentId: QDOC } }]);
  const r = await req(px, { method: 'POST', path: '/gql/batch', body, headers: GH('NotRecommendedReviewsPageData') });
  const b = (JSON.parse(r.body)[0] || {}).data?.businessByEncidOrAlias;
  if (!b?.encid) throw new Error('resolve fail ' + alias);
  return { encid: b.encid, alias: b.alias || alias, name: b.name || '' };
}
async function verify(px, alias, encids) {
  const body = JSON.stringify([{ operationName: 'NotRecommendedReviewsPageData', variables: { businessEncidOrAlias: alias, nrrFirst: 100, nrrAfter: null, removedFirst: 100, removedAfter: null }, extensions: { operationType: 'query', documentId: QDOC } }]);
  const r = await req(px, { method: 'POST', path: '/gql/batch', body, headers: GH('NotRecommendedReviewsPageData') });
  const b = (JSON.parse(r.body)[0] || {}).data?.businessByEncidOrAlias;
  if (!b) throw new Error('verify fail ' + alias);
  const info = new Map();
  for (const [state, edges] of [['filtered', (b.notRecommendedReviews.edges || [])], ['removed', (b.adminRemovedReviews.edges || [])]]) {
    for (const e of edges) {
      const n = e.node || {}, a = n.author || {};
      info.set(n.encid, { state, author: { name: a.displayName || '', reviews: a.reviewCount || 0, photos: a.businessPhotoCount || 0, friends: a.friendCount || 0, avatar: !!(a.profilePhoto && a.profilePhoto.photoUrl) } });
    }
  }
  return encids.map(e => info.get(e) || { encid: e, state: 'recommended', author: null });
}

// ---------- Sheets ----------
const SCOPE = 'https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive';
let token = { v: '', exp: 0 };
async function auth(cfg) {
  if (token.v && Date.now() < token.exp) return token.v;
  const cred = JSON.parse(fs.readFileSync(cfg.credentialsPath, 'utf8')), t = Math.floor(Date.now() / 1000);
  const b64 = x => Buffer.from(typeof x === 'string' ? x : JSON.stringify(x)).toString('base64url');
  const head = b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64({ iss: cred.client_email, scope: SCOPE, aud: 'https://oauth2.googleapis.com/token', iat: t, exp: t + 3500 });
  const jwt = head + '.' + crypto.createSign('RSA-SHA256').update(head).sign(cred.private_key, 'base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }) });
  const j = await r.json();
  if (!j.access_token) throw new Error('auth: ' + (j.error_description || r.status));
  token = { v: j.access_token, exp: Date.now() + (j.expires_in - 60) * 1000 };
  return token.v;
}
async function api(cfg, p, o = {}) {
  const go = async () => fetch('https://sheets.googleapis.com/v4/spreadsheets/' + cfg.spreadsheetId + p, { method: o.method || 'GET', headers: { authorization: 'Bearer ' + await auth(cfg), 'content-type': 'application/json' }, body: o.body ? JSON.stringify(o.body) : undefined });
  let r = await go();
  if (r.status === 401) { token = { v: '', exp: 0 }; r = await go(); }
  if (!r.ok) throw new Error('sheets ' + r.status + ': ' + (await r.text()).slice(0, 200));
  const t = await r.text(); return t ? JSON.parse(t) : {};
}
const A1 = (s, a) => encodeURIComponent("'" + s.replace(/'/g, "''") + "'!") + a;
async function tabs(cfg) {
  const r = await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + cfg.spreadsheetId + '?fields=sheets.properties(sheetId,title)', { headers: { authorization: 'Bearer ' + await auth(cfg) } });
  const j = await r.json(); if (!r.ok) throw new Error('tabs ' + r.status);
  return (j.sheets || []).map(x => x.properties);
}
async function values(cfg, s, a) {
  const r = await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + cfg.spreadsheetId + '/values/' + A1(s, a) + '?valueRenderOption=UNFORMATTED_VALUE', { headers: { authorization: 'Bearer ' + await auth(cfg) } });
  if (r.status === 404) return [];
  const j = await r.json(); if (!r.ok) throw new Error('get ' + r.status);
  return j.values || [];
}
async function put(cfg, s, a, v) { return api(cfg, '/values/' + A1(s, a) + '?valueInputOption=RAW', { method: 'PUT', body: { values: v } }); }
async function clear(cfg, s, a) { return api(cfg, '/values/' + A1(s, a) + ':clear', { method: 'POST', body: {} }); }
async function appendRows(cfg, s, v) { const r = "'" + s.replace(/'/g, "''") + "'"; return api(cfg, '/values/' + encodeURIComponent(r) + ':append?valueInputOption=RAW&insertDataOption=INSERT_ROWS', { method: 'POST', body: { values: v } }); }
async function batch(cfg, requests) { return api(cfg, ':batchUpdate', { method: 'POST', body: { requests } }); }
// ghi nhiều range trong 1 request
async function putMany(cfg, data) { return api(cfg, '/values:batchUpdate', { method: 'POST', body: { valueInputOption: 'RAW', data } }); }
async function ensure(cfg, title, headers) {
  if (!(await tabs(cfg)).some(t => t.title === title)) await batch(cfg, [{ addSheet: { properties: { title } } }]);
  if (!(await values(cfg, title, 'A1:A1')).length) await put(cfg, title, 'A1', [headers]);
}

module.exports = { DIR, DB, read, write, append, upsert, find, filter, uid, sleep, VN, FULL, pairs, accounts, session, classOf, req, ipOf, geo, gate, resolve, verify, auth, tabs, values, put, clear, appendRows, batch, putMany, ensure, metaGet, metaSet, backup: DB.backup };
