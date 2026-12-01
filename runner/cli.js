#!/usr/bin/env node
'use strict';
// YelpAutoReview CLI. Lệnh: doctor | sheet-init | sheet-pull | sheet-push | account-import |
// check | queue-add | cycle | monitor | delete | report.
const fs = require('fs'), path = require('path'), os = require('os'), { spawn } = require('child_process');
const C = require('../lib/core');
const B = require('../lib/browser');
const G = require('../lib/gen');
const GEO = require('../lib/geo');

const ROOT = path.join(__dirname, '..');
const CACHE = path.join(ROOT, 'targets.json');
const LOCK = path.join(C.DIR, 'lock');

const HEAD = {
  dashboard: ['metric', 'value'],
  accounts: ['STT', 'Tài khoản', 'Tên profile', 'Mật khẩu', 'Nhóm', 'Elite', 'Ngày hit', 'Trạng thái', 'Review', 'Ảnh', 'Avatar', 'Bạn bè', 'Số lần login', 'Số review', 'Map gần nhất', 'IP gần nhất', 'Login cuối', 'Review cuối', 'Ghi chú', 'Cập nhật lúc'],
  maps: ['STT', 'Link map', 'Alias', 'Tên quán', 'Cần đăng', 'Đã đăng', 'Còn lại', 'Ưu tiên', 'Rating', 'Nội dung (JSON)', 'Trạng thái', 'Ghi chú', 'Cập nhật lúc'],
  plan: ['Ngày', 'Map', 'Tài khoản', 'Trạng thái', 'Encid', 'Ghi chú'],
  reviews: ['Encid', 'Map', 'Tài khoản', 'Ngày đăng', 'Trạng thái', 'Link kiểm tra', 'Verify cuối', 'Ghi chú'],
  log: ['Thời gian', 'Bước', 'Trạng thái', 'Chi tiết'],
};

function cfg() {
  const c = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8').replace(/^\uFEFF/, ''));
  try { Object.assign(c, JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, ''))); } catch (e) {}
  return c;
}
function args(v) {
  const o = { _: [] };
  for (let i = 0; i < v.length; i++) {
    const a = v[i];
    if (a.startsWith('--')) { const k = a.slice(2), n = v[i + 1]; if (n && !n.startsWith('--')) { o[k] = n; i++; } else o[k] = '1'; }
    else o._.push(a);
  }
  return o;
}
const say = (...a) => console.log(...a);
const log = (stage, status, detail) => { C.append('events', { stage, status, detail }); if (process.env.VERBOSE) say(status, stage, detail || ''); };
const hitOf = a => a.hitAt || (a.state === 'valid' ? a.checkedAt : '');
const needOf = q => Number(q.need || 1);
const statusText = a => a.state === 'dead' ? 'CHẾT – sai mật khẩu' : a.state === 'unconfirmed' ? 'CẦN XÁC NHẬN EMAIL' : a.state === 'closed' ? 'TÀI KHOẢN ĐÓNG'
  : a.lastReviewAt ? 'đã review ' + C.VN(a.lastReviewAt) + ' · ' + (a.lastMapName || a.lastMap || '')
  : a.lastLoginAt ? 'đã log ' + C.VN(a.lastLoginAt) + ' · ' + (a.loginCount || 1) + ' lần'
  : hitOf(a) ? 'HIT – chưa dùng' : 'CHƯA DÙNG';

function lock() {
  try { const p = parseInt(fs.readFileSync(LOCK, 'utf8'), 10); process.kill(p, 0); throw new Error('đang chạy pid ' + p); }
  catch (e) { if (/đang chạy/.test(e.message)) throw e; }
  fs.writeFileSync(LOCK, String(process.pid));
  process.on('exit', () => { try { fs.unlinkSync(LOCK); } catch (e) {} });
}
const proxies = () => { try { return C.pairs(path.join(ROOT, 'proxies.txt')); } catch (e) { return []; } };
function cache() { try { return JSON.parse(fs.readFileSync(CACHE, 'utf8')); } catch (e) { return {}; } }
async function resolve(px, alias) {
  const c = cache()[alias];
  if (c?.encid) return c;
  const t = await C.resolve(null, alias).catch(() => C.resolve(px, alias));
  const n = cache(); n[alias] = t; n[t.encid] = t; fs.writeFileSync(CACHE, JSON.stringify(n, null, 1));
  return t;
}

// ---------- sheet ----------
async function sheetInit(c) {
  if (!c.spreadsheetId) throw new Error('thiếu spreadsheetId');
  for (const [k, t] of Object.entries(c.sheetTabs)) await C.ensure(c, t, HEAD[k]);
  for (const [k, t] of Object.entries(c.sheetTabs)) await C.put(c, t, 'A1', [HEAD[k]]).catch(() => {});
  const ids = await C.tabs(c), req = [];
  for (const [k, t] of Object.entries(c.sheetTabs)) {
    const id = ids.find(x => x.title === t)?.sheetId; if (id == null) continue;
    req.push({ repeatCell: { range: { sheetId: id, startRowIndex: 0, endRowIndex: 1 }, cell: { userEnteredFormat: { textFormat: { bold: true }, backgroundColor: { red: 0.93, green: 0.93, blue: 0.93 } } }, fields: 'userEnteredFormat(textFormat,backgroundColor)' } });
    req.push({ updateSheetProperties: { properties: { sheetId: id, gridProperties: { frozenRowCount: 1 } }, fields: 'gridProperties.frozenRowCount' } });
    req.push({ autoResizeDimensions: { dimensions: { sheetId: id, dimension: 'COLUMNS', startIndex: 0, endIndex: HEAD[k].length } } });
  }
  if (req.length) await C.batch(c, req).catch(() => {});
  if (c.shareEmail) { const t = await C.auth(c).catch(() => ''); if (t) await fetch('https://www.googleapis.com/drive/v3/files/' + c.spreadsheetId + '/permissions?sendNotificationEmail=true', { method: 'POST', headers: { authorization: 'Bearer ' + t, 'content-type': 'application/json' }, body: JSON.stringify({ type: 'user', role: 'writer', emailAddress: c.shareEmail }) }).catch(() => {}); }
  say('sheet ok: https://docs.google.com/spreadsheets/d/' + c.spreadsheetId + '/edit');
}
async function sheetPush(c) {
  if (!c.spreadsheetId) return;
  const t = c.sheetTabs, acc = C.read('accounts'), maps = C.read('queue'), jobs = C.read('jobs'), revs = C.read('reviews'), qs = C.read('queue');
  // Tab Tài khoản chỉ chứa account HIT; account đã review lên đầu, sau đó VIP, rồi theo tên.
  const hits = acc.filter(hitOf).sort((x, y) =>
    (!!y.lastReviewAt - !!x.lastReviewAt) ||
    ((y.class === 'vip') - (x.class === 'vip')) ||
    ((y.reviewCount || 0) - (x.reviewCount || 0)) ||
    String(x.profileName || x.email).localeCompare(String(y.profileName || y.email)));
  const rows = {
    accounts: hits.map((a, i) => [i + 1, a.email, a.profileName || a.stats?.name || '', a.pass || '', a.class === 'vip' ? 'VIP' : 'Thường', a.stats?.elite ? 'Có' : '', hitOf(a) ? C.FULL(hitOf(a)) : '', statusText(a), a.stats?.reviews ?? '', a.stats?.photos ?? '', a.stats?.avatar ? 'Có' : 'Không', a.stats?.friends ?? '', a.loginCount || 0, a.reviewCount || 0, a.lastMapName || a.lastMap || '', a.lastIp || '', a.lastLoginAt ? C.FULL(a.lastLoginAt) : '', a.lastReviewAt ? C.FULL(a.lastReviewAt) : '', a.note || '', C.FULL()]),
    maps: maps.map((q, i) => [i + 1, q.url || '', q.alias || '', q.name || '', needOf(q), q.done || 0, Math.max(0, needOf(q) - (q.done || 0)), q.priority || '', q.rating || 5, JSON.stringify(q.texts || []), q.status || '', q.note || '', q.updatedAt ? C.FULL(q.updatedAt) : '']),
    plan: jobs.map(j => [j.createdAt ? C.FULL(j.createdAt) : '', j.alias || '', j.email || '', j.status || '', j.encid || '', (j.note || '').slice(0, 200)]),
    reviews: revs.map(r => [r.encid || '', r.alias || '', r.email || '', r.postedAt ? C.FULL(r.postedAt) : '', r.state || '', r.link || '', r.verifiedAt ? C.FULL(r.verifiedAt) : '', r.note || '']),
  };
  for (const k of ['accounts', 'maps', 'plan', 'reviews']) await C.clear(c, t[k], 'A2:Z5000');
  const data = Object.entries(rows).filter(([, v]) => v.length).map(([k, v]) => ({ range: "'" + t[k] + "'!A2", values: v }));
  if (data.length) await C.putMany(c, data);
  const dash = [
    ['accounts_total', hits.length], ['accounts_hit', acc.filter(hitOf).length], ['accounts_hit_unused', acc.filter(a => hitOf(a) && !a.lastReviewAt && a.state === 'valid').length],
    ['accounts_valid', acc.filter(a => a.state === 'valid').length], ['accounts_dead', acc.filter(a => a.state === 'dead').length], ['accounts_unconfirmed', acc.filter(a => a.state === 'unconfirmed').length],
    ['accounts_vip', acc.filter(a => a.class === 'vip').length], ['accounts_normal', acc.filter(a => a.class !== 'vip').length],
    ['maps_total', qs.length], ['maps_running', qs.filter(q => q.status === 'running').length],
    ['slots_need', qs.reduce((s, q) => s + needOf(q), 0)], ['slots_done', qs.reduce((s, q) => s + (q.done || 0), 0)],
    ['slots_left', qs.reduce((s, q) => s + Math.max(0, needOf(q) - (q.done || 0)), 0)],
    ['reviews_total', revs.length], ['reviews_recommended', revs.filter(r => r.state === 'recommended').length], ['reviews_filtered', revs.filter(r => r.state === 'filtered').length],
    ['reviews_removed', revs.filter(r => r.state === 'removed').length], ['reviews_deleted', revs.filter(r => r.state === 'deleted').length],
    ['jobs_total', jobs.length], ['jobs_done', jobs.filter(j => j.status === 'done').length], ['updated_at', C.FULL()],
  ];
  await C.clear(c, t.dashboard, 'A2:B300'); await C.put(c, t.dashboard, 'A2', dash);
  const cur = path.join(C.DIR, 'sheet-cursor');
  let from = 0; try { from = parseInt(fs.readFileSync(cur, 'utf8'), 10) || 0; } catch (e) {}
  const ev = C.read('events');
  if (ev.length > from) { await C.appendRows(c, t.log, ev.slice(from).map(e => [C.FULL(e.ts), e.stage || '', e.status || '', String(e.detail || '').slice(0, 300)])); fs.writeFileSync(cur, String(ev.length)); }
}
async function sheetPull(c) {
  if (!c.spreadsheetId) return 0;
  const rows = await C.values(c, c.sheetTabs.maps, 'A2:M2000'), by = new Map();
  for (const r of rows) {
    const [, url, alias, name, need, done, , priority, rating, texts, status, note] = r;
    const a = alias || (String(url || '').match(/\/biz\/([A-Za-z0-9_-]+)/) || [])[1];
    if (!url || !a) continue;
    let t = []; try { t = texts ? JSON.parse(texts) : []; } catch (e) { t = []; }
    t = (Array.isArray(t) ? t : []).map(x => typeof x === 'string' ? { text: x, rating: Number(rating) || 5 } : x).filter(Boolean);
    by.set(a, { url, alias: a, name: name || '', need: Number(need) || 1, done: Number(done) || 0, priority: String(priority || '').trim(), rating: Number(rating) || 5, texts: t, status: String(status || '').toLowerCase(), note: note || '' });
  }
  const keep = new Set(by.keys()), seen = new Set();
  C.write('queue', C.read('queue').filter(q => (keep.has(q.alias) || q.source !== 'sheet') && !seen.has(q.alias) && seen.add(q.alias)));
  for (const [a, r] of by) {
    const cur = C.find('queue', q => q.alias === a);
    C.upsert('queue', q => q.id, {
      id: cur ? cur.id : 'm_' + a, source: 'sheet', url: r.url, alias: a, name: r.name || cur?.name || '', need: r.need, priority: r.priority,
      done: Math.max(r.done, cur?.done || 0), rating: r.rating, texts: r.texts.length ? r.texts : cur?.texts || [], note: r.note,
      status: r.status === 'paused' ? 'paused' : cur?.status === 'done' && r.done >= r.need ? 'done' : 'pending',
    });
  }
  return by.size;
}

// ---------- doctor ----------
async function doctor(c) {
  const out = [], add = (k, ok, v) => out.push([k, ok, v]);
  add('node', +process.versions.node.split('.')[0] >= 22, process.versions.node);
  add('chrome', fs.existsSync(process.env.CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'), 'chrome');
  try { const s = fs.statfsSync(os.tmpdir()); add('disk_gb', s.bavail * s.bsize / 1e9 >= 2, (s.bavail * s.bsize / 1e9).toFixed(1)); } catch (e) {}
  add('config', fs.existsSync(path.join(ROOT, 'config.json')) || fs.existsSync(path.join(ROOT, 'config.example.json')), fs.existsSync(path.join(ROOT, 'config.json')) ? 'config.json' : 'config.example.json');
  add('credentials', fs.existsSync(c.credentialsPath), c.credentialsPath);
  add('proxies', fs.existsSync(path.join(ROOT, 'proxies.txt')), 'proxies.txt');
  add('accounts_valid', C.read('accounts').filter(a => a.state === 'valid').length > 0, String(C.read('accounts').filter(a => a.state === 'valid').length));
  add('llm', !!(c.llm && c.llm.apiKey && c.llm.model), c.llm ? c.llm.model : 'thiếu llm');
  try { add('geo_cache', true, Object.keys(JSON.parse(fs.readFileSync(path.join(C.DIR, 'geo.json'), 'utf8'))).length + ' map'); } catch (e) { add('geo_cache', true, '0 map'); }
  if (c.spreadsheetId) { try { const names = (await C.tabs(c)).map(x => x.title); const miss = Object.values(c.sheetTabs).filter(t => !names.includes(t)); add('sheet', !miss.length, miss.length ? 'thiếu tab: ' + miss.join(',') : c.spreadsheetId); } catch (e) { add('sheet', false, e.message); } }
  out.forEach(r => say((r[1] ? 'OK' : 'FAIL').padEnd(5), r[0].padEnd(15), r[2]));
  if (out.some(r => !r[1] && ['node', 'chrome', 'credentials', 'sheet'].includes(r[0]))) process.exitCode = 1;
}

// ---------- accounts ----------
function cleanTemp() {
  // Chrome để lại profile 30-80 MB mỗi chunk; đầy đĩa làm hydrate stall, trông y như bị block.
  try { for (const d of fs.readdirSync(os.tmpdir())) if (/^(yar\d|cdp-|cy\d)/.test(d)) fs.rmSync(path.join(os.tmpdir(), d), { recursive: true, force: true }); } catch (e) {}
  try { const st = fs.statfsSync('C:'); say('disk', (st.bavail * st.bsize / 1e9).toFixed(2), 'GB'); } catch (e) {}
}
function importAccounts(f) {
  let n = 0;
  for (const a of C.accounts(f)) { const cur = C.find('accounts', x => x.email === a.email); if (cur) { if (cur.pass !== a.pass) C.upsert('accounts', x => x.email, { ...cur, pass: a.pass, state: 'new' }); continue; } C.upsert('accounts', x => x.email, { email: a.email, pass: a.pass, state: 'new', hits: 0, loginCount: 0, reviewCount: 0 }); n++; }
  return n;
}
async function runCheck(c, f, take, workers, recheck) {
  const dir = path.join(ROOT, 'runs', 'check-' + Date.now()), src = path.join(dir, 'in.txt');
  fs.mkdirSync(dir, { recursive: true });
  const rows = C.accounts(f).filter(x => { const a = C.find('accounts', z => z.email === x.email); return !a || a.state !== 'valid' || recheck; }).slice(0, take);
  fs.writeFileSync(src, rows.map(a => a.email + ':' + a.pass).join('\n') + '\n');
  log('check', 'start', { n: rows.length, take });
  const px = proxies();
  if (!px.length) throw new Error('proxies.txt rỗng hoặc không đọc được');
  const lines = fs.readFileSync(src, 'utf8').split(/\r?\n/).filter(Boolean);
  // Chia list theo số worker (tối đa 250/row-chunk) để 2 lane chạy song song thay vì 1 chunk to.
  const size = Math.max(25, Math.min(250, Math.ceil(lines.length / Math.max(1, workers))));
  const chunks = []; for (let i = 0; i < lines.length; i += size) chunks.push(lines.slice(i, i + size));
  let pi = 0, valid = 0, bad = 0;
  const dead = new Set();
  const pickPx = () => { for (let k = 0; k < px.length * 3; k++) { const i = pi++ % px.length; if (!dead.has(i)) return { p: px[i], i }; } return null; };
  const seenEmails = new Set();
  const handle = out => {
    const links = [];
    if (!fs.existsSync(out)) return links;
    for (const l of fs.readFileSync(out, 'utf8').split(/\r?\n/).filter(Boolean)) {
      let o; try { o = JSON.parse(l); } catch (e) { continue; }
      if (!o.email) continue;
      seenEmails.add(o.email);
      const a = C.find('accounts', x => x.email === o.email); if (!a) continue;
      if (o.success && (o.zssLen >= 20 || o.profileStatus === 200)) {
        valid++;
        const stats = { reviews: o.reviews || 0, photos: o.photos || 0, friends: o.friends || 0, avatar: !!o.avatar, name: o.name || '', elite: !!o.elite };
        const cls = C.classOf(stats);
        C.upsert('accounts', x => x.email, { ...a, pass: o.pass, state: 'valid', class: cls, profileName: stats.name || a.profileName || '', stats, hitAt: new Date().toISOString(), hits: (a.hits || 0) + 1 });
      }
      else if (o.closed) { bad++; C.upsert('accounts', x => x.email, { ...a, state: 'closed' }); }
      else if (/or password you ent/.test(o.body || '')) { bad++; C.upsert('accounts', x => x.email, { ...a, state: 'dead' }); }
      else if (o.link || o.validated) { C.upsert('accounts', x => x.email, { ...a, state: 'unconfirmed' }); links.push(o.email + ':' + o.pass); }
    }
    return links;
  };
  const batch = async (ch, at) => {
    const slot = pickPx(); if (!slot) throw new Error('pool chết: toàn bộ proxy 407/403');
    const p = slot.p;
    const sess = C.session(p), list = path.join(dir, 'c' + Math.random().toString(36).slice(2, 6) + '.txt'), out = list + '.jsonl';
    fs.writeFileSync(list, ch.join('\n') + '\n');
    const g = await C.gate(sess); if (!g.ok) { log('check', 'gate_fail', g.code); if (/40[37]|429/.test(String(g.err || '') + String(g.code))) dead.add(slot.i); return null; }
    const env = { ...process.env, LIST: list, OUT: out, PU_BASE: p.u, PW: p.p, BID: String(at), BUDGET: '250' };
    await new Promise(r => spawn(process.execPath, [path.join(__dirname, 'batch-fast.js')], { env, stdio: 'inherit' }).on('exit', r));
    if (!fs.existsSync(out)) { log('check', 'no_out', { list }); return null; }
    return handle(out);
  };
  const one = async ch => {
    for (let at = 0; at < 3; at++) { const r = await batch(ch, at); if (r) return r; }
    log('check', 'gate_drop', ch.length);
    return [];
  };
  const res = await Promise.all(Array.from({ length: Math.min(workers, chunks.length) }, async () => { const out = []; while (chunks.length) out.push(...await one(chunks.shift())); return out; }));
  // magic link -> đổi IP login lại 1 lần
  const retry = res.flat();
  if (retry.length) {
    log('check', 'link_retry', { n: retry.length });
    for (let i = 0; i < retry.length; i += 250) {
      const ch = retry.slice(i, i + 250);
      for (let at = 0; at < 2; at++) { const r = await batch(ch, 3 + at); if (r) break; }
    }
  }
  // Vòng bù: row không có record nào (route noise / chunk chết / gate fail) không được bỏ.
  // Chạy lại tối đa 2 lượt trên IP mới; còn lại ghi nhận là unresolved, không giả vờ có verdict.
  const inputEmails = lines.map(x => x.split(':')[0]);
  let missing = inputEmails.filter(e => !seenEmails.has(e));
  for (let pass = 1; pass <= 2 && missing.length; pass++) {
    log('check', 'missed_retry', { n: missing.length, pass });
    const ch = missing.map(e => { const a = C.find('accounts', z => z.email === e); return a ? e + ':' + a.pass : ''; }).filter(Boolean);
    if (!ch.length) break;
    for (let i = 0; i < ch.length; i += 250) {
      const part = ch.slice(i, i + 250);
      for (let at = 0; at < 2; at++) { const r = await batch(part, 5 + at); if (r) break; }
    }
    missing = missing.filter(e => !seenEmails.has(e));
  }
  if (missing.length) {
    log('check', 'unresolved', { n: missing.length, emails: missing.slice(0, 20) });
    for (const e of missing) { const a = C.find('accounts', x => x.email === e); if (a) C.upsert('accounts', x => x.email, { ...a, note: 'chưa có verdict (route noise/chunk chết) — chạy check lại' }); }
  }
  C.append('checkruns', { dir, valid, bad });
  try { fs.writeFileSync(path.join(ROOT, 'hits.txt'), C.read('accounts').filter(a => a.state === 'valid').map(a => a.email + ':' + a.pass).join('\n') + '\n'); } catch (e) {}
  await sheetPush(c).catch(() => {});
  return { valid, bad, dir };
}

// ---------- map / plan ----------
function addMap(url, alias, texts, rating, need) {
  const id = 'm_' + (alias || Date.now().toString(36)), cur = C.find('queue', q => q.id === id);
  C.upsert('queue', q => q.id, { id, source: cur?.source || 'cli', url, alias, name: cur?.name || '', need: Math.max(need, cur?.need || 0), done: cur?.done || 0, rating, texts, status: 'pending', createdAt: new Date().toISOString() });
  return id;
}
function freeAccounts(alias) {
  const used = new Set([
    ...C.read('reviews').filter(r => r.alias === alias && r.state !== 'deleted').map(r => r.email),
    ...C.read('jobs').filter(j => j.alias === alias && ['done', 'already', 'queued'].includes(j.status)).map(j => j.email),
  ]);
  const pool = C.read('accounts').filter(a => a.pass && !used.has(a.email));
  // valid trước; hết thì lấy 'new' (chưa từng login) — login + chấm profile + review trong cùng 1 session.
  const valid = pool.filter(a => a.state === 'valid');
  const fresh = pool.filter(a => a.state === 'new');
  return [...valid, ...fresh];
}
async function prefetchTexts(c) {
  const px = proxies()[0];
  const pend = C.read('queue').filter(q => ['pending', 'running', 'no_account', 'need_texts'].includes(q.status));
  await Promise.allSettled(pend.map(async q => {
    const left = Math.max(0, needOf(q) - (q.done || 0));
    if (!left) return;
    if (!freeAccounts(q.alias).length) return;
    const used = new Set(C.read('jobs').filter(j => j.alias === q.alias && j.status !== 'failed').map(j => j.text));
    const avail = (q.texts || []).map(x => typeof x === 'string' ? { text: x, rating: q.rating || 5 } : x).filter(x => x && String(x.text || '').trim().length >= 20 && !used.has(x.text));
    if (avail.length >= left) return;
    let name = q.name;
    if (!name) { try { name = (await resolve(px, q.alias)).name; } catch (e) {} }
    try {
      const got = await G.generate(c, { name, alias: q.alias, rating: q.rating || 5, need: Math.min(5, left - avail.length), avoid: [...used, ...avail.map(x => x.text)] });
      const add = got.map(x => ({ text: x, rating: q.rating || 5 }));
      C.upsert('queue', x => x.id, { ...q, texts: [...(q.texts || []), ...add], updatedAt: new Date().toISOString() });
    } catch (e) { log('gen', 'error', { alias: q.alias, err: e.message.slice(0, 120) }); }
  }));
}

async function plan(c) {
  const jobs = [], px = proxies()[0];
  const pend = C.read('queue').filter(q => ['pending', 'running', 'no_account'].includes(q.status));
  const aliases = new Set(pend.map(q => q.alias));
  for (const j of C.read('jobs')) if (j.status === 'queued' && aliases.has(j.alias)) jobs.push({ jobId: j.jobId, alias: j.alias, biz: j.biz, email: j.email, pass: j.pass, rating: j.rating, text: j.text });
  for (const q of pend) {
    const queued = jobs.filter(j => j.alias === q.alias).length;
    const left = Math.max(0, needOf(q) - (q.done || 0) - queued);
    if (!left) { C.upsert('queue', q => q.id, { ...q, status: (q.done || 0) >= needOf(q) ? 'done' : 'running' }); continue; }
    let t; try { t = await resolve(px, q.alias); } catch (e) { C.upsert('queue', q => q.id, { ...q, status: 'failed', note: e.message.slice(0, 180) }); continue; }
    if (!GEO.get(q.alias)) await GEO.ensure(q.alias, px).catch(() => null);
    const pr = String(q.priority || '').trim();
    let pool = freeAccounts(q.alias);
    // Ưu tiên theo nhóm khi đã biết hạng; chưa có account đúng hạng thì vẫn dùng (login xong chấm lại hạng).
    if (/^vip$/i.test(pr)) { const v = pool.filter(a => a.class === 'vip'); if (v.length) pool = v; }
    else if (/^th/i.test(pr)) { const n2 = pool.filter(a => a.class !== 'vip'); if (n2.length) pool = n2; }
    pool.sort((a, b) => jobs.filter(j => j.email === a.email).length - jobs.filter(j => j.email === b.email).length || (b.class === 'vip') - (a.class === 'vip'));
    if (!pool.length) { C.upsert('queue', q => q.id, { ...q, status: 'no_account', note: 'cần ' + left + ' account chưa review map này' }); continue; }
    const usedTexts = new Set(C.read('jobs').filter(j => j.alias === q.alias && j.status !== 'failed').map(j => j.text));
    const rawTexts = (q.texts || []).map(x => typeof x === 'string' ? { text: x, rating: q.rating || 5 } : x);
    let avail = rawTexts.filter(x => x && String(x.text || '').trim().length >= 20 && !usedTexts.has(x.text));
    let genErr = '';
    if (avail.length < left && !c.noGen) {
      for (let tries = 0; tries < 4 && avail.length < left; tries++) {
        try {
          const got = await G.generate(c, { name: q.name || t.name, alias: q.alias, rating: q.rating || 5, need: Math.min(5, left - avail.length), avoid: [...usedTexts, ...avail.map(x => x.text)] });
          const add = got.map(x => ({ text: x, rating: q.rating || 5 }));
          q.texts = [...(q.texts || []), ...add];
          C.upsert('queue', x => x.id, { ...q, texts: q.texts, updatedAt: new Date().toISOString() });
          avail = avail.concat(add);
        } catch (e) {
          genErr = 'gen lỗi: ' + e.message.slice(0, 120);
          break;
        }
      }
    }
    const texts = avail.slice(0, left);
    if (!texts.length) { C.upsert('queue', q => q.id, { ...q, status: 'need_texts', note: genErr || 'thiếu nội dung (LLM tắt)' }); continue; }
    const n = Math.min(left, pool.length, texts.length);
    const short = texts.length < left ? 'thiếu ' + (left - texts.length) + ' nội dung' : '';
    for (let i = 0; i < n; i++) {
      const a = pool[i], tx = texts[i], jobId = C.uid('j');
      C.upsert('jobs', x => x.jobId, { jobId, queueId: q.id, alias: q.alias, biz: t.encid, email: a.email, pass: a.pass, rating: tx.rating || q.rating || 5, text: tx.text, status: 'queued', attempts: 0, createdAt: new Date().toISOString() });
      jobs.push({ jobId, alias: q.alias, biz: t.encid, email: a.email, pass: a.pass, rating: tx.rating || q.rating || 5, text: tx.text });
    }
    C.upsert('queue', q => q.id, { ...q, status: 'running', note: short || q.note || '', name: q.name || t.name, encid: t.encid, updatedAt: new Date().toISOString() });
  }
  return jobs;
}
function apply(r) {
  const j = C.find('jobs', x => x.jobId === r.jobId); if (!j) return;
  const retryable = ['retry', 'login_fail', 'block'].includes(r.ev);
  const attempts = (j.attempts || 0) + (retryable ? 1 : 0);
  let status;
  if (r.ev === 'created') status = 'done';
  else if (r.ev === 'needs_email') status = 'needs_email';
  else if (r.ev === 'already') status = 'already';
  else if (r.ev === 'create_error') status = 'failed';
  else status = attempts >= 3 ? 'failed' : 'queued';
  if (r.ev === 'login_fail' && r.state === 'badpass') status = 'failed';
  const note = (attempts > 1 ? '#' + attempts + ' ' : '') + (r.note || '');
  C.upsert('jobs', x => x.jobId, { ...j, status, attempts, encid: r.encid || null, code: r.code || null, note: note.slice(0, 260), finishedAt: new Date().toISOString() });
  say('job', (r.alias || '').slice(0, 30), r.email, '->', status, r.encid || r.code || (r.note || '').slice(0, 20));
  const a = C.find('accounts', x => x.email === r.email);
  if (a) {
    const st0 = r.ev === 'needs_email' ? 'unconfirmed' : r.ev === 'login_fail' && r.state === 'badpass' ? 'dead' : null;
    const st = st0 || (r.prof && r.prof.s === 200 ? 'valid' : a.state);
    const patch = { ...a, state: st, loginCount: (a.loginCount || 0) + 1, lastLoginAt: new Date().toISOString(), lastIp: r.ip || a.lastIp, lastMap: r.alias || a.lastMap, lastMapName: C.find('queue', q => q.alias === r.alias)?.name || a.lastMapName, lastReviewAt: r.ev === 'created' ? new Date().toISOString() : a.lastReviewAt, reviewCount: (a.reviewCount || 0) + (r.ev === 'created' ? 1 : 0) };
    if (r.prof && r.prof.s === 200) {
      const stats = { reviews: r.prof.reviews || 0, photos: r.prof.photos || 0, friends: r.prof.friends || 0, avatar: !!r.prof.avatar, name: r.prof.name || '', elite: !!r.prof.elite };
      const cls = C.classOf(stats);
      Object.assign(patch, { stats, class: cls, profileName: stats.name || a.profileName || '', hits: (a.hits || 0) + 1, hitAt: new Date().toISOString() });
    }
    C.upsert('accounts', x => x.email, patch);
  }
  if (r.encid) C.upsert('reviews', x => x.encid, { encid: r.encid, alias: r.alias, email: r.email, rating: r.rating, text: r.text, state: 'pending', postedAt: new Date().toISOString() });
  const q = C.find('queue', x => x.alias === r.alias);
  if (q && r.ev === 'created') {
    const done = (q.done || 0) + 1;
    C.upsert('queue', x => x.id, { ...q, done, status: done >= needOf(q) ? 'done' : 'running', updatedAt: new Date().toISOString() });
  }
  log('post', r.ev, { email: r.email, alias: r.alias, encid: r.encid, code: r.code });
}
async function runJobs(c, jobs, mock) {
  if (mock) { for (const j of jobs) { await C.sleep(80); apply({ ...j, ev: 'created', encid: Buffer.from(j.jobId + Date.now()).toString('base64url').slice(0, 22), ip: 'mock' }); } return; }
  const px = proxies(); if (!px.length) throw new Error('proxies.txt rỗng');
  const chunks = [], last = new Map();
  for (const j of jobs) {
    let cur = last.get(j.alias);
    if (!cur || cur.length >= c.perIp) { cur = []; chunks.push(cur); last.set(j.alias, cur); }
    cur.push(j);
  }
  const n = Math.max(1, Math.min(autoWorkers(c), chunks.length));
  // Pool health-gate (pool.ps1): mỗi chunk lấy session mới, gate trước khi mở Chrome.
  // 407 = hết quota account, 403/429 = IP cháy -> bỏ account đó cho cả lần chạy.
  const dead = new Set();
  let pi = 0, fails = 0, bid = 0;
  const pick = () => { for (let k = 0; k < px.length * 3; k++) { const i = pi++ % px.length; if (!dead.has(i)) return { p: px[i], i }; } return null; };
  const ctx = { durability: c.durability, rec: (e, d) => { if (!['gate', 'ip'].includes(e)) log('post', e, d); } };
  const one = async () => {
    while (chunks.length && fails < 9) {
      let pend = chunks.shift(), got = [];
      let lastWhy = '';
      for (let at = 0; at < 3 && pend.length; at++) {
        const slot = pick(); if (!slot) { log('post', 'pool_dead', {}); break; }
        // Gate đúng session sẽ dùng (kèm city), rồi chunk khỏi gate lại.
        const geo = GEO.get(pend[0].alias);
        const city = geo && !geo.cityFail ? GEO.slug(geo.city) : '';
        const pxS = C.session(slot.p, 1800, city);
        const g = await C.gate(pxS, city ? 10000 : 20000);
        if (!g.ok) {
          log('post', 'pool_skip', { code: g.code, err: g.err });
          if (/40[37]|429/.test(String(g.err || '') + String(g.code))) dead.add(slot.i);
          fails++; continue;
        }
        // Đổi IP = relaunch Chrome, không xoay upstream trong browser đang sống (pitfall #20).
        const sess = await B.open(null, ++bid, { cacheDir: path.join(C.DIR, 'cache', 'w' + (bid % 2)) });
        if (!sess) { log('post', 'chrome_fail', bid); fails++; continue; }
        try {
          const r = await B.chunk({ ...ctx, sess }, pend, slot.p, Date.now() % 100000, { px: pxS, skipGate: true }).catch(e => ({ ok: false, out: [], why: e.message }));
          got.push(...r.out);
          pend = pend.filter(j => !got.some(x => x.jobId === j.jobId));
          if (!r.ok) { fails++; lastWhy = r.why; log('post', 'chunk_fail', r.why); if (r.why === 'block') dead.add(slot.i); } else { fails = 0; lastWhy = ''; }
        } finally { sess.close(); }
        await C.sleep(1200);
      }
      got.forEach(apply);
    }
  };
  await Promise.all(Array.from({ length: n }, one));
}
async function verifyList(list, mock) {
  const px = proxies();
  for (const [alias, enc] of Object.entries(list.reduce((m, r) => ((m[r.alias] = m[r.alias] || []).push(r.encid), m), {}))) {
    try {
      const v = mock ? enc.map(e => ({ encid: e, state: 'recommended' })) : await C.verify(null, alias, enc).catch(() => C.verify(px[0], alias, enc));
      for (const x of v) { const r = C.find('reviews', y => y.encid === x.encid); if (r) C.upsert('reviews', y => y.encid, { ...r, state: x.state, verifiedAt: new Date().toISOString(), link: 'https://www.yelp.com/biz/' + alias + '?hrid=' + x.encid }); }
    } catch (e) { log('verify', 'error', e.message); }
  }
}
function autoWorkers(c) {
  if (process.env.WORKERS) return +process.env.WORKERS;
  const free = os.freemem() / 1e6;
  return Math.max(1, Math.min(c.workers || 4, Math.floor(free / 1200)));
}

// ---------- cycle ----------
async function cycle(c, a) {
  lock();
  cleanTemp();
  const dry = !!a.dry;
  c.noGen = !!a['no-gen'];
  try { for (const d of fs.readdirSync(os.tmpdir())) { if (/^(yar\\d|cdp-|cy\\d)/.test(d)) { const p = path.join(os.tmpdir(), d); if (Date.now() - fs.statSync(p).mtimeMs > 1800000) fs.rmSync(p, { recursive: true, force: true }); } } } catch (e) {}
  for (const q of C.read('queue').filter(q => q.status === 'planned')) C.upsert('queue', x => x.id, { ...q, status: 'pending' });
  if (c.spreadsheetId) { try { const n = await sheetPull(c); if (n) say('pull', n); } catch (e) { say('sheet pull lỗi:', e.message); } }
  if (!c.noGen) await prefetchTexts(c).catch(e => say('gen lỗi:', e.message));
  const qmap = new Map(C.read('queue').map(q => [q.alias, q])), seen = new Map(), seenKey = new Set();
  C.write('jobs', C.read('jobs').filter(j => {
    if (j.status !== 'queued') return true;
    const q = qmap.get(j.alias); if (!q || q.status === 'paused') return false;
    if (seenKey.has(j.alias + '|' + j.email)) return false;
    seenKey.add(j.alias + '|' + j.email);
    const cap = Math.max(0, needOf(q) - (q.done || 0)), n = seen.get(j.alias) || 0;
    if (n >= cap) return false; seen.set(j.alias, n + 1); return true;
  }));
  let jobs = await plan(c);
  if (!jobs.length && a.check && fs.existsSync(path.join(ROOT, 'inbox.txt'))) { await runCheck(c, path.join(ROOT, 'inbox.txt'), Number(a.take || 250), 2); jobs = await plan(c); }
  say('jobs', jobs.length, 'workers', autoWorkers(c), 'dry', dry, 'mock', !!a.mock);
  if (!jobs.length && !C.read('accounts').some(x => x.state === 'valid')) say('chưa có account valid — chạy account-import rồi check');
  if (jobs.length && !dry) {
    try {
      await runJobs(c, jobs, !!a.mock);
      // retry magic-link 1 lần
      const retry = C.read('jobs').filter(j => jobs.some(x => x.jobId === j.jobId) && j.status === 'needs_email' && (j.attempts || 0) < 1);
      if (retry.length) {
        for (const j of retry) C.upsert('jobs', x => x.jobId, { ...j, status: 'queued', attempts: (j.attempts || 0) + 1 });
        await runJobs(c, retry.map(j => ({ jobId: j.jobId, alias: j.alias, biz: j.biz, email: j.email, pass: j.pass, rating: j.rating, text: j.text })), !!a.mock);
      }
      // mint rỗng / route noise: job còn 'queued' phải có thêm lượt trên IP mới, không để treo
      for (let round = 1; round <= 2; round++) {
        const left = C.read('jobs').filter(j => jobs.some(x => x.jobId === j.jobId) && j.status === 'queued' && (j.attempts || 0) < 3);
        if (!left.length) break;
        say('retry queued', left.length, 'round', round);
        await runJobs(c, left.map(j => ({ jobId: j.jobId, alias: j.alias, biz: j.biz, email: j.email, pass: j.pass, rating: j.rating, text: j.text })), !!a.mock);
      }
      const done = C.read('jobs').filter(j => jobs.some(x => x.jobId === j.jobId) && j.status === 'done');
      await verifyList(done, !!a.mock);
    } catch (e) { say('post lỗi:', e.message); }
  }
  // Chốt verdict cho mọi job của lần chạy này: không job nào được để 'queued' (treo).
  if (jobs.length && !dry) {
    for (const j of C.read('jobs').filter(j => jobs.some(x => x.jobId === j.jobId) && j.status === 'queued')) {
      C.upsert('jobs', x => x.jobId, { ...j, status: 'failed', code: j.code || 'RETRY_EXHAUSTED', note: (j.note || '') + ' | hết lượt thử', finishedAt: new Date().toISOString() });
    }
  }
  await sheetPush(c).catch(e => say('sheet push lỗi:', e.message));
  const js = C.read('jobs');
  say(JSON.stringify({ jobs: jobs.length, done: js.filter(j => j.status === 'done').length, failed: js.filter(j => j.status === 'failed').length }));
}

async function monitor(c, a) {
  lock();
  const cut = Date.now() - Number(a['since-hours'] || 72) * 3600e3;
  const list = C.read('reviews').filter(r => ['pending', 'recommended', 'filtered'].includes(r.state) && (!r.verifiedAt || new Date(r.verifiedAt) < cut));
  say('monitor', list.length);
  const px = proxies();
  for (const [alias, enc] of Object.entries(list.reduce((m, r) => ((m[r.alias] = m[r.alias] || []).push(r.encid), m), {}))) {
    let v; try { v = await C.verify(px[0], alias, enc); } catch (e) { log('monitor', 'error', e.message); continue; }
    for (const x of v) { const r = C.find('reviews', y => y.encid === x.encid); if (r) C.upsert('reviews', y => y.encid, { ...r, state: x.state, verifiedAt: new Date().toISOString(), link: 'https://www.yelp.com/biz/' + alias + '?hrid=' + x.encid }); }
  }
  await sheetPush(c); say('ok');
}
async function del(c, a) {
  lock();
  const enc = a.encid || a._[1], r = C.find('reviews', x => x.encid === enc);
  if (!a.force) throw new Error('xoá review cần --force (thao tác không hoàn tác được)');
  if (!r) throw new Error('không thấy encid');
  if (!proxies().length) throw new Error('thiếu proxies.txt');
  const res = await B.removeOne(proxies(), r);
  say(JSON.stringify(res));
  if (res.ok) C.upsert('reviews', x => x.encid, { ...r, state: 'deleted', verifiedAt: new Date().toISOString() });
  await sheetPush(c).catch(() => {});
}
async function report() {
  const by = (arr, k) => arr.reduce((m, x) => (m[x[k]] = (m[x[k]] || 0) + 1, m), {});
  const acc = C.read('accounts'), qs = C.read('queue'), js = C.read('jobs'), rv = C.read('reviews');
  const st = by(js, 'status');
  const verdicts = (st.done || 0) + (st.already || 0) + (st.needs_email || 0) + (st.failed || 0) + (st.cancelled || 0);
  const hung = js.filter(j => j.status === 'queued').length;
  say(JSON.stringify({
    accounts: by(acc, 'state'),
    maps: by(qs, 'status'),
    jobs: st,
    reviews: by(rv, 'state'),
    slots_left: qs.reduce((s, q) => s + Math.max(0, needOf(q) - (q.done || 0)), 0),
    verdict: { jobs_total: js.length, with_verdict: verdicts, hung, ok: verdicts === js.length },
    reviews_missing_encid: js.filter(j => j.status === 'done' && !/^[A-Za-z0-9_-]{22}$/.test(j.encid || '')).length,
    reviews_missing_state: rv.filter(r => !['recommended', 'filtered', 'removed', 'deleted'].includes(r.state)).length,
  }, null, 2));
}

(async () => {
  const a = args(process.argv.slice(2)), cmd = a._[0] || 'help', c = cfg();
  process.on('uncaughtException', e => { console.error('FATAL', e.message); process.exit(1); });
  process.on('unhandledRejection', e => { console.error('WARN unhandled:', e && e.message || e); });
  try {
    switch (cmd) {
      case 'doctor': return await doctor(c);
      case 'sheet-init': return await sheetInit(c);
      case 'sheet-push': await sheetPush(c); return say('pushed');
      case 'sheet-pull': return say('pulled', await sheetPull(c));
      case 'export': {
        const out = path.resolve(a.out || 'handoff');
        fs.mkdirSync(out, { recursive: true });
        for (const f of ['config.json', 'proxies.txt', 'inbox.txt', 'hits.txt', 'targets.json']) { const src = path.join(ROOT, f); if (fs.existsSync(src)) fs.copyFileSync(src, path.join(out, f)); }
        fs.cpSync(C.DIR, path.join(out, 'data'), { recursive: true });
        say('exported', out);
        say('CẢNH BÁO: thư mục này chứa config.json, proxies.txt và data/accounts.jsonl (mật khẩu). Không đưa lên git.');
        return;
      }
      case 'import': {
        const from = path.resolve(a.from || 'handoff');
        if (!fs.existsSync(from)) throw new Error('không thấy ' + from);
        for (const f of ['config.json', 'proxies.txt', 'inbox.txt', 'hits.txt', 'targets.json']) { const src = path.join(from, f); if (fs.existsSync(src)) fs.copyFileSync(src, path.join(ROOT, f)); }
        const dsrc = path.join(from, 'data'); if (fs.existsSync(dsrc)) fs.cpSync(dsrc, C.DIR, { recursive: true });
        say('imported', from);
        return;
      }
      case 'resolve': { const al = a.alias || (a.url || a._[1] || '').match(/\/biz\/([A-Za-z0-9_-]+)/)?.[1]; if (!al) throw new Error('cần --alias'); return say(JSON.stringify(await resolve(proxies()[0], al))); }
      case 'account-import': { const f = a.file || a._[1]; if (!f || !fs.existsSync(f)) throw new Error('không thấy file account'); say('imported', importAccounts(f)); return await sheetPush(c).catch(() => {}); }
      case 'account-valid': { lock(); const e = a.email || a._[1]; const x = C.find('accounts', z => z.email === e); if (!x) throw new Error('không thấy account'); C.upsert('accounts', z => z.email, { ...x, state: 'valid', hitAt: x.hitAt || new Date().toISOString() }); say('ok', e); return await sheetPush(c).catch(() => {}); }
      case 'check': { const f = a.file ? path.resolve(a.file) : path.join(ROOT, 'inbox.txt'); if (!fs.existsSync(f)) throw new Error('không thấy ' + f); lock(); cleanTemp(); importAccounts(f); return say(JSON.stringify(await runCheck(c, f, Number(a.take || 250), Number(a.workers || 2), !!a.recheck))); }
      case 'queue-add': {
        lock();
        const url = a.url || a._[1];
        if (!url) throw new Error('cần --url');
        const alias = a.alias || url.match(/\/biz\/([A-Za-z0-9_-]+)/)?.[1] || '';
        if (!alias) throw new Error('URL không có /biz/<alias>');
        const text = String(a.text || '').trim();
        if (text && text.length < 20) throw new Error('nội dung quá ngắn (<20 ký tự)');
        const rating = Math.min(5, Math.max(1, Math.round(Number(a.rating || c.rating))));
        const texts = text ? [{ text, rating }] : [];
        say('queued', addMap(url, alias, texts, rating, Number(a.count || texts.length || 1))); return await sheetPush(c).catch(() => {});
      }
      case 'cycle': return await cycle(c, a);
      case 'monitor': return await monitor(c, a);
      case 'delete': return await del(c, a);
      case 'report': return await report();
      default: say('doctor | sheet-init | sheet-pull | sheet-push | account-import | account-valid --email | check [--recheck] | queue-add | cycle [--dry|--mock|--no-gen] | monitor | delete --force | export/import | report');
    }
  } catch (e) { console.error('FATAL', e.stack || e.message); process.exit(1); }
})();
