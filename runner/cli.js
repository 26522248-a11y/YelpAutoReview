#!/usr/bin/env node
'use strict';
// YelpAutoReview CLI: check -> map -> phân phối -> post -> verify -> monitor -> sheet.
const fs = require('fs'), path = require('path'), os = require('os'), { spawn } = require('child_process');
const S = require('../lib/store');
const SH = require('../lib/sheets');
const http = require('../lib/http');
const yelp = require('../lib/yelp');
const worker = require('../lib/worker');

const ROOT = path.join(__dirname, '..');
const CACHE = path.join(ROOT, 'targets.json');
const LOCK = path.join(S.DIR, 'lock');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const VN = ts => { const d = new Date(ts || Date.now()); const p = n => String(n).padStart(2, '0'); return `${p(d.getDate())}/${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}`; };
const FULL = ts => { const d = new Date(ts || Date.now()); const p = n => String(n).padStart(2, '0'); return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`; };

function cfg() {
  const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8').replace(/^\uFEFF/, ''));
  try { Object.assign(base, JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, ''))); } catch (e) {}
  base.credentialsPath = base.credentialsPath.replace(/^~/, os.homedir());
  return base;
}
function args(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) { const k = a.slice(2), n = argv[i + 1]; if (n && !n.startsWith('--')) { o[k] = n; i++; } else o[k] = '1'; }
    else o._.push(a);
  }
  return o;
}
const log = (stage, status, detail) => { S.append('events', { stage, status, detail }); if (process.env.VERBOSE) console.log(status, stage, detail || ''); };
const say = (...a) => console.log(...a);

function pairs(file) {
  return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).map(s => s.trim()).filter(Boolean).map(l => { const i = l.indexOf(':'); return { u: l.slice(0, i), p: l.slice(i + 1) }; }).filter(x => x.u && x.p);
}
function accountPairs(file) {
  return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).map(s => s.trim()).filter(Boolean).map(l => { const i = l.indexOf(':'); return { email: l.slice(0, i), pass: l.slice(i + 1) }; }).filter(x => x.email && x.pass);
}
function cache() { try { return JSON.parse(fs.readFileSync(CACHE, 'utf8')); } catch (e) { return {}; } }
function cachePut(alias, t) { try { const c = cache(); c[alias] = t; if (t.encid) c[t.encid] = t; fs.writeFileSync(CACHE, JSON.stringify(c, null, 1)); } catch (e) {} }
async function resolve(px, alias) {
  const c = cache()[alias];
  if (c && c.encid) return c;
  const t = await yelp.resolveAlias(null, alias).catch(() => yelp.resolveAlias(px, alias));
  cachePut(alias, t); return t;
}
async function verify(px, alias, encids) {
  return yelp.verifyAlias(null, alias, encids).catch(() => yelp.verifyAlias(px, alias, encids));
}

function lock() {
  try {
    const p = parseInt(fs.readFileSync(LOCK, 'utf8'), 10);
    process.kill(p, 0);
    throw new Error('đang có process khác chạy (pid ' + p + ')');
  } catch (e) { if (/đang có/.test(e.message)) throw e; }
  fs.writeFileSync(LOCK, String(process.pid));
  process.on('exit', () => { try { fs.unlinkSync(LOCK); } catch (e) {} });
}

const needOf = q => Number(q.need || q.count || 1);
const hitOf = a => a.hitAt || (a.state === 'valid' ? a.checkedAt : '');

function statusText(a) {
  if (a.state === 'dead') return 'CHẾT – sai mật khẩu';
  if (a.state === 'unconfirmed') return 'CẦN XÁC NHẬN EMAIL';
  if (a.state === 'closed') return 'TÀI KHOẢN ĐÓNG';
  if (a.lastReviewAt) return 'đã review ' + VN(a.lastReviewAt) + ' · ' + (a.lastMapName || a.lastMap || '');
  if (a.lastLoginAt) return 'đã log ' + VN(a.lastLoginAt) + ' · ' + (a.loginCount || 1) + ' lần';
  if (hitOf(a)) return 'HIT – chưa dùng';
  return 'CHƯA DÙNG';
}

// ---------- sheet ----------
const HEAD = {
  dashboard: ['metric', 'value'],
  accounts: ['STT', 'Tài khoản', 'Mật khẩu', 'Ngày hit', 'Trạng thái', 'Số lần login', 'Số review', 'Map gần nhất', 'IP gần nhất', 'Login cuối', 'Review cuối', 'Ghi chú', 'Cập nhật lúc'],
  maps: ['STT', 'Link map', 'Alias', 'Tên quán', 'Cần đăng', 'Đã đăng', 'Còn lại', 'Rating', 'Nội dung (JSON)', 'Trạng thái', 'Ghi chú', 'Cập nhật lúc'],
  plan: ['Ngày', 'Map', 'Tài khoản', 'Trạng thái', 'Encid', 'Ghi chú'],
  reviews: ['Encid', 'Map', 'Tài khoản', 'Ngày đăng', 'Trạng thái', 'Link kiểm tra', 'Verify cuối', 'Ghi chú'],
  plan: ['Ngày', 'Map', 'Tài khoản', 'Trạng thái', 'Encid', 'Ghi chú'],
  log: ['Thời gian', 'Bước', 'Trạng thái', 'Chi tiết'],
};
async function sheetInit(c) {
  if (!c.spreadsheetId) throw new Error('config.json thiếu spreadsheetId');
  for (const [k, t] of Object.entries(c.sheetTabs)) await SH.ensureSheet(c, t, HEAD[k]);
  const ids = await SH.tabs(c);
  const req = [];
  for (const [k, t] of Object.entries(c.sheetTabs)) {
    const id = (ids.find(x => x.title === t) || {}).id; if (id == null) continue;
    req.push({ repeatCell: { range: { sheetId: id, startRowIndex: 0, endRowIndex: 1 }, cell: { userEnteredFormat: { textFormat: { bold: true }, backgroundColor: { red: 0.93, green: 0.93, blue: 0.93 } } }, fields: 'userEnteredFormat(textFormat,backgroundColor)' } });
    req.push({ updateSheetProperties: { properties: { sheetId: id, gridProperties: { frozenRowCount: 1 } }, fields: 'gridProperties.frozenRowCount' } });
    req.push({ autoResizeDimensions: { dimensions: { sheetId: id, dimension: 'COLUMNS', startIndex: 0, endIndex: HEAD[k].length } } });
  }
  if (req.length) await SH.batch(c, req).catch(() => {});
  if (c.shareEmail) await SH.share(c, c.shareEmail).catch(e => say('share lỗi:', e.message));
  if (c.publicRead) await SH.makePublic(c).catch(() => {});
  say('sheet ok: https://docs.google.com/spreadsheets/d/' + c.spreadsheetId + '/edit');
}
async function sheetPush(c) {
  if (!c.spreadsheetId) return;
  const t = c.sheetTabs;
  const accs = S.read('accounts').map((a, i) => [i + 1, a.email, a.pass || '', hitOf(a) ? FULL(hitOf(a)) : '', statusText(a), a.loginCount || 0, a.reviewCount || 0, a.lastMapName || a.lastMap || '', a.lastIp || '', a.lastLoginAt ? FULL(a.lastLoginAt) : '', a.lastReviewAt ? FULL(a.lastReviewAt) : '', a.note || '', FULL()]);
  const maps = S.read('queue').map((q, i) => [i + 1, q.url || '', q.alias || '', q.name || '', needOf(q), q.done || 0, Math.max(0, needOf(q) - (q.done || 0)), q.rating || 5, JSON.stringify(q.texts || []), q.status || '', q.note || '', q.updatedAt ? FULL(q.updatedAt) : '']);
  const plan = S.read('jobs').map(j => [j.createdAt ? FULL(j.createdAt) : '', j.alias || '', j.email || '', j.status || '', j.encid || '', (j.note || '').slice(0, 200)]);
  const rev = S.read('reviews').map(r => [r.encid || '', r.alias || '', r.email || '', r.postedAt ? FULL(r.postedAt) : '', r.state || '', r.link || '', r.verifiedAt ? FULL(r.verifiedAt) : '', r.note || '']);
  for (const [tab, rows] of [[t.accounts, accs], [t.maps, maps], [t.plan, plan], [t.reviews, rev]]) {
    await SH.clear(c, tab, 'A2:Z5000');
    if (rows.length) await SH.set(c, tab, 'A2', rows);
  }
  const acc = S.read('accounts'), jobs = S.read('jobs'), revs = S.read('reviews'), qs = S.read('queue');
  const dash = [
    ['accounts_total', acc.length], ['accounts_hit', acc.filter(a => hitOf(a)).length], ['accounts_hit_unused', acc.filter(a => hitOf(a) && !a.lastReviewAt && a.state === 'valid').length],
    ['accounts_valid', acc.filter(a => a.state === 'valid').length], ['accounts_dead', acc.filter(a => a.state === 'dead').length],
    ['accounts_unconfirmed', acc.filter(a => a.state === 'unconfirmed').length],
    ['maps_total', qs.length], ['maps_running', qs.filter(q => q.status === 'running').length],
    ['slots_need', qs.reduce((s, q) => s + needOf(q), 0)], ['slots_done', qs.reduce((s, q) => s + (q.done || 0), 0)],
    ['slots_left', qs.reduce((s, q) => s + Math.max(0, needOf(q) - (q.done || 0)), 0)],
    ['reviews_total', revs.length], ['reviews_recommended', revs.filter(r => r.state === 'recommended').length],
    ['reviews_filtered', revs.filter(r => r.state === 'filtered').length], ['reviews_removed', revs.filter(r => r.state === 'removed').length],
    ['reviews_deleted', revs.filter(r => r.state === 'deleted').length],
    ['jobs_total', jobs.length], ['jobs_done', jobs.filter(j => j.status === 'done').length],
    ['updated_at', FULL()],
  ];
  await SH.clear(c, t.dashboard, 'A2:B300'); await SH.set(c, t.dashboard, 'A2', dash);
  const cursor = path.join(S.DIR, 'sheet-cursor');
  let from = 0; try { from = parseInt(fs.readFileSync(cursor, 'utf8'), 10) || 0; } catch (e) {}
  const evs = S.read('events');
  if (evs.length > from) { await SH.append(c, t.log, evs.slice(from).map(e => [FULL(e.ts), e.stage || '', e.status || '', String(e.detail || '').slice(0, 300)])); fs.writeFileSync(cursor, String(evs.length)); }
}
async function sheetPull(c) {
  if (!c.spreadsheetId) return 0;
  const rows = await SH.get(c, c.sheetTabs.maps, 'A2:L2000');
  const byAlias = new Map();
  for (const r of rows) {
    const [stt, url, alias, name, need, done, left, rating, texts, status, note] = r;
    if (!url) continue;
    const a = alias || (String(url).match(/\/biz\/([A-Za-z0-9_-]+)/) || [])[1] || '';
    if (!a) continue;
    byAlias.set(a, { url, a, name: name || '', need: Number(need) || 1, done: Number(done) || 0, rating: Number(rating) || 5, texts: texts ? JSON.parse(texts) : [], status: String(status || '').toLowerCase(), note: note || '' });
  }
  const keep = new Set(byAlias.keys());
  const seen = new Set();
  S.write('queue', S.read('queue').filter(q => keep.has(q.alias) && !seen.has(q.alias) && seen.add(q.alias)));
  let n = 0;
  for (const [a, r] of byAlias) {
    const cur = S.find('queue', q => q.alias === a);
    const id = cur ? cur.id : 'm_' + a;
    const texts = r.texts.length ? r.texts : (cur && cur.texts) || [];
    S.upsert('queue', q => q.id, {
      id, url: r.url, alias: a, name: (cur && cur.name) || r.name, need: r.need,
      done: Math.max(r.done, (cur && cur.done) || 0), rating: r.rating, texts, note: r.note,
      status: r.status === 'paused' ? 'paused' : (cur && cur.status === 'done' && r.done >= r.need) ? 'done' : 'pending',
    });
    n++;
  }
  return n;
}

// ---------- doctor ----------
async function doctor(c) {
  const out = [];
  const add = (k, ok, v) => out.push([k, ok ? 'OK' : 'FAIL', v]);
  add('node', parseInt(process.versions.node) >= 22, process.versions.node);
  add('chrome', fs.existsSync(process.env.CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'), process.env.CHROME || 'mặc định');
  try { const st = fs.statfsSync(os.tmpdir()); add('disk_gb', st.bavail * st.bsize / 1e9 >= 2, (st.bavail * st.bsize / 1e9).toFixed(1)); } catch (e) { add('disk_gb', true, '?'); }
  add('config', !!fs.existsSync(path.join(ROOT, 'config.json')), 'config.json');
  add('credentials', fs.existsSync(c.credentialsPath), c.credentialsPath);
  add('proxies', fs.existsSync(path.join(ROOT, 'proxies.txt')), 'proxies.txt');
  add('accounts', S.read('accounts').filter(a => a.state === 'valid').length > 0, 'valid=' + S.read('accounts').filter(a => a.state === 'valid').length);
  if (c.spreadsheetId) { try { await SH.meta(c); add('sheet', true, c.spreadsheetId); } catch (e) { add('sheet', false, e.message); } }
  for (const r of out) say(r[1].padEnd(5), r[0].padEnd(14), r[2]);
  if (out.some(r => r[1] === 'FAIL' && ['node', 'chrome', 'credentials', 'sheet'].includes(r[0]))) process.exitCode = 1;
}

// ---------- accounts ----------
function importAccounts(file) {
  const rows = accountPairs(file); let n = 0;
  for (const r of rows) {
    if (S.find('accounts', a => a.email === r.email)) continue;
    S.upsert('accounts', a => a.email, { email: r.email, pass: r.pass, state: 'new', hits: 0, loginCount: 0, reviewCount: 0 });
    n++;
  }
  return n;
}
async function runCheck(c, file, take, workers) {
  const run = path.join(ROOT, 'runs', 'check-' + new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14));
  fs.mkdirSync(run, { recursive: true });
  const src = path.join(run, 'in.txt');
  const rows = accountPairs(file);
  fs.writeFileSync(src, rows.slice(0, take).map(r => r.email + ':' + r.pass).join('\n') + '\n');
  log('check', 'start', { n: Math.min(rows.length, take), run });
  const ps = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'runner', 'run-all.ps1'), '-Source', src, '-PoolFile', path.join(ROOT, 'proxies.txt'), '-Take', String(take), '-Chunk', '250', '-Workers', String(workers), '-Root', run], { stdio: 'inherit' });
  const code = await new Promise(r => ps.on('exit', r));
  log('check', 'exit', { code, run });
  const hits = path.join(run, 'hits.txt'), csv = path.join(run, 'classified.csv');
  const rp = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'runner', 'report.ps1'), '-RunDir', run, '-HitsFile', hits, '-OutCsv', csv], { stdio: 'inherit' });
  await new Promise(r => rp.on('exit', r));
  let valid = 0, bad = 0;
  try {
    fs.writeFileSync(path.join(ROOT, 'hits.txt'), fs.readFileSync(hits));
    for (const line of fs.readFileSync(hits, 'utf8').split(/\r?\n/).filter(Boolean)) {
      const [e, ...p] = line.split(':'); valid++;
      const a = S.find('accounts', x => x.email === e);
      if (a) S.upsert('accounts', x => x.email, { ...a, pass: p.join(':') || a.pass, state: 'valid', hitAt: new Date().toISOString(), hits: (a.hits || 0) + 1 });
    }
  } catch (e) {}
  try {
    for (const line of fs.readFileSync(csv, 'utf8').split(/\r?\n/).slice(1).filter(Boolean)) {
      const m = line.match(/^"?([^",]+)"?,(.+)$/); if (!m) continue;
      const a = S.find('accounts', x => x.email === m[1]); if (!a) continue;
      const st = m[2].trim() === 'validated' ? 'dead' : m[2].trim() === 'link' ? 'unconfirmed' : m[2].trim() === 'closed' ? 'closed' : null;
      if (st) { bad++; S.upsert('accounts', x => x.email, { ...a, state: st, checkedAt: new Date().toISOString() }); }
    }
  } catch (e) {}
  S.append('checkruns', { run, valid, bad, exit: code });
  await sheetPush(c).catch(() => {});
  return { valid, bad, run };
}

// ---------- maps ----------
function addMap(url, alias, texts, rating, need) {
  const id = 'm_' + (alias || Date.now().toString(36));
  const cur = S.find('queue', q => q.id === id);
  S.upsert('queue', q => q.id, { id, url, alias, name: (cur && cur.name) || '', need, done: (cur && cur.done) || 0, rating, texts, status: 'pending', createdAt: new Date().toISOString() });
  return id;
}
async function pullOrCreate(c) {
  if (c.spreadsheetId) { const n = await sheetPull(c); if (n) say('pull', n, 'map rows'); }
  return S.read('queue').filter(q => q.status === 'pending');
}

// ---------- post ----------
function validAccounts(alias) {
  const used = new Set([
    ...S.read('reviews').filter(r => r.alias === alias).map(r => r.email),
    ...S.read('jobs').filter(j => j.alias === alias && j.status !== 'failed').map(j => j.email),
  ]);
  return S.read('accounts').filter(x => x.state === 'valid' && x.pass && !used.has(x.email) && !(x.lastMap === alias && x.lastReviewAt));
}
async function runJobs(c, jobs) {
  const proxies = pairs(path.join(ROOT, 'proxies.txt'));
  if (!proxies.length) throw new Error('proxies.txt rỗng');
  const chunks = []; for (let i = 0; i < jobs.length; i += c.perIp) chunks.push(jobs.slice(i, i + c.perIp));
  let pi = 0, next = 0;
  const rec = (ev, d) => { if (!['gate', 'browser', 'ip', 'ready'].includes(ev)) log('post', ev, d); };
  const ctx = { proxies, rec };
  const workerFn = async () => {
    while (true) {
      const ci = next++; if (ci >= chunks.length) return;
      let pending = chunks[ci].slice(), got = [];
      for (let at = 0; at < 3 && pending.length; at++) {
        const base = proxies[pi++ % proxies.length];
        const r = await worker.postChunk(ctx, pending, base, ci * 10 + at).catch(e => ({ ok: false, out: [], why: e.message }));
        got.push(...r.out);
        const done = new Set(got.map(x => x.jobId));
        pending = pending.filter(j => !done.has(j.jobId));
        if (!r.ok) log('post', 'chunk_fail', r.why);
      }
      for (const r of got) applyResult(r);
    }
  };
  await Promise.all(Array.from({ length: Math.min(c.workers, chunks.length || 1) }, workerFn));
}
function applyResult(r) {
  const j = S.find('jobs', x => x.jobId === r.jobId); if (!j) return;
  const status = r.ev === 'created' ? 'done' : r.ev === 'needs_email' ? 'needs_email' : r.ev === 'already' ? 'already' : 'failed';
  S.upsert('jobs', x => x.jobId, { ...j, status, encid: r.encid || null, code: r.code || null, note: (r.note || '').slice(0, 300), finishedAt: new Date().toISOString() });
  const acc = S.find('accounts', a => a.email === r.email);
  if (acc) {
    const st = r.ev === 'needs_email' ? 'unconfirmed' : (r.ev === 'login_fail' && /incorrect|badpass/i.test(r.note || r.state || '')) ? 'dead' : acc.state;
    S.upsert('accounts', a => a.email, {
      ...acc, state: st, lastUsedAt: new Date().toISOString(),
      loginCount: (acc.loginCount || 0) + 1, lastLoginAt: new Date().toISOString(), lastIp: r.ip || acc.lastIp,
      lastMap: r.alias, lastMapName: (S.find('queue', q => q.alias === r.alias) || {}).name || acc.lastMapName,
      lastReviewAt: r.ev === 'created' ? new Date().toISOString() : acc.lastReviewAt,
      reviewCount: (acc.reviewCount || 0) + (r.ev === 'created' ? 1 : 0),
    });
  }
  if (r.encid) S.upsert('reviews', x => x.encid, { encid: r.encid, alias: r.alias, email: r.email, rating: r.rating, text: r.text, state: 'pending', postedAt: new Date().toISOString() });
  const q = S.find('queue', x => x.alias === r.alias);
  if (q) {
    const done = (q.done || 0) + (r.ev === 'created' ? 1 : 0);
    S.upsert('queue', x => x.id, { ...q, done, status: done >= needOf(q) ? 'done' : 'running', updatedAt: new Date().toISOString() });
  }
  log('post', r.ev, { email: r.email, alias: r.alias, encid: r.encid, code: r.code });
}
async function planMaps(c) {
  const pend = S.read('queue').filter(q => q.status === 'pending' || q.status === 'running');
  const jobs = [];
  const px = pairs(path.join(ROOT, 'proxies.txt'))[0];
  for (const q of pend) {
    const queued = S.read('jobs').filter(j => j.alias === q.alias && j.status === 'queued').length;
    const left = Math.max(0, needOf(q) - (q.done || 0) - queued);
    if (!left) { S.upsert('queue', x => x.id, { ...q, status: (q.done || 0) >= needOf(q) ? 'done' : 'running' }); continue; }
    if (!q.alias && q.url) q.alias = (q.url.match(/\/biz\/([A-Za-z0-9_-]+)/) || [])[1];
    if (!q.alias) { S.upsert('queue', x => x.id, { ...q, status: 'failed', note: 'URL không có /biz/<alias>' }); continue; }
    let t; try { t = await resolve(px, q.alias); } catch (e) { S.upsert('queue', x => x.id, { ...q, status: 'failed', note: e.message.slice(0, 200) }); continue; }
    if (!q.name && t.name) S.upsert('queue', x => x.id, { ...q, name: t.name });
    let texts = (q.texts || []).slice(0, left);
    if (texts.length && texts.length < left) { const b = texts.slice(); while (texts.length < left) texts.push({ ...b[texts.length % b.length] }); }
    if (!texts.length) { S.upsert('queue', x => x.id, { ...q, status: 'failed', note: 'thiếu nội dung' }); continue; }
    const pool = validAccounts(q.alias);
    if (!pool.length) { S.upsert('queue', x => x.id, { ...q, status: 'no_account', note: 'cần ' + left + ' account' }); continue; }
    const n = Math.min(left, pool.length, texts.length);
    for (let i = 0; i < n; i++) {
      const a = pool[i], tx = texts[i], jobId = S.uid('j');
      S.upsert('jobs', x => x.jobId, { jobId, queueId: q.id, alias: q.alias, biz: t.encid, email: a.email, pass: a.pass, rating: tx.rating || q.rating || 5, text: tx.text, status: 'queued', createdAt: new Date().toISOString() });
      jobs.push({ jobId, alias: q.alias, biz: t.encid, email: a.email, pass: a.pass, rating: tx.rating || q.rating || 5, text: tx.text });
    }
    S.upsert('queue', x => x.id, { ...q, status: n < left ? 'no_account' : 'running', encid: t.encid, updatedAt: new Date().toISOString() });
  }
  return jobs;
}
async function verifyReviews(c, list) {
  const proxies = pairs(path.join(ROOT, 'proxies.txt'));
  for (const [alias, encids] of Object.entries(list.reduce((m, r) => ((m[r.alias] = m[r.alias] || []).push(r.encid), m), {}))) {
    try {
      const v = await verify(proxies[0], alias, encids);
      for (const x of v) {
        const r = S.find('reviews', y => y.encid === x.encid); if (!r) continue;
        S.upsert('reviews', y => y.encid, { ...r, state: x.state, verifiedAt: new Date().toISOString(), link: 'https://www.yelp.com/biz/' + alias + '?hrid=' + x.encid });
        log('verify', x.state, { encid: x.encid, alias });
      }
    } catch (e) { log('verify', 'error', e.message); }
  }
}
async function cycle(c, a) {
  lock();
  const dry = !!a.dry;
  const planned = S.read('queue').filter(q => q.status === 'planned');
  if (planned.length) {
    const ids = new Set(planned.map(q => q.id));
    S.write('jobs', S.read('jobs').filter(j => !(ids.has(j.queueId) && j.status === 'queued')));
    for (const q of planned) S.upsert('queue', x => x.id, { ...q, status: 'pending' });
  }
  const pend = await pullOrCreate(c);
  {
    const qmap = new Map(S.read('queue').map(q => [q.alias, q]));
    const qids = new Set(S.read('queue').map(q => q.id));
    const kept = new Map();
    S.write('jobs', S.read('jobs').filter(j => {
      if (j.status !== 'queued') return true;
      if (!qids.has(j.queueId)) return false;
      const q = qmap.get(j.alias);
      if (!q) return false;
      const cap = Math.max(0, needOf(q) - (q.done || 0));
      const n = kept.get(j.alias) || 0;
      if (n >= cap) return false;
      kept.set(j.alias, n + 1); return true;
    }));
  }
  let jobs = await planMaps(c);
  if (!dry && !jobs.length && a.check) {
    const inbox = path.join(ROOT, 'inbox.txt');
    if (fs.existsSync(inbox)) { await runCheck(c, inbox, Number(a.take || 250), c.workers); jobs = await planMaps(c); }
  }
  say('jobs', jobs.length, 'dry', dry);
  if (!dry && jobs.length) {
    await runJobs(c, jobs);
    const done = S.read('jobs').filter(j => jobs.some(x => x.jobId === j.jobId) && j.status === 'done');
    await verifyReviews(c, done);
  }
  await sheetPush(c).catch(e => say('sheet push lỗi:', e.message));
  say(JSON.stringify({ pending: pend.length, jobs: jobs.length, done: S.read('jobs').filter(j => j.status === 'done').length }));
}

// ---------- monitor ----------
async function monitor(c, a) {
  lock();
  const hours = Number(a['since-hours'] || 72);
  const cut = Date.now() - hours * 3600e3;
  const list = S.read('reviews').filter(r => r.encid && ['pending', 'recommended', 'filtered'].includes(r.state) && (!r.verifiedAt || new Date(r.verifiedAt).getTime() < cut));
  say('monitor', list.length, 'reviews');
  const proxies = pairs(path.join(ROOT, 'proxies.txt'));
  if (!proxies.length && list.length) throw new Error('thiếu proxies.txt');
  for (const [alias, encids] of Object.entries(list.reduce((m, r) => ((m[r.alias] = m[r.alias] || []).push(r.encid), m), {}))) {
    const v = await verify(proxies[0], alias, encids);
    for (const x of v) {
      const r = S.find('reviews', y => y.encid === x.encid);
      S.upsert('reviews', y => y.encid, { ...r, state: x.state, verifiedAt: new Date().toISOString() });
      log('monitor', x.state, { encid: x.encid, alias });
    }
  }
  await sheetPush(c);
  const revs = S.read('reviews');
  say(JSON.stringify({ recommended: revs.filter(r => r.state === 'recommended').length, filtered: revs.filter(r => r.state === 'filtered').length, removed: revs.filter(r => r.state === 'removed').length }));
}

// ---------- delete ----------
async function del(c, a) {
  const encid = a.encid || a._[1];
  const r = S.find('reviews', x => x.encid === encid);
  if (!r) throw new Error('không thấy encid ' + encid);
  const proxies = pairs(path.join(ROOT, 'proxies.txt'));
  const res = await worker.deleteOne({ proxies }, r);
  say(JSON.stringify(res));
  if (res.ok) { S.upsert('reviews', x => x.encid, { ...r, state: 'deleted', verifiedAt: new Date().toISOString() }); log('delete', 'ok', { encid }); }
  else log('delete', 'fail', { encid, why: res.why });
  await sheetPush(c).catch(() => {});
}

async function report(c) {
  const acc = S.read('accounts'), jobs = S.read('jobs'), revs = S.read('reviews'), qs = S.read('queue');
  const by = (arr, k) => arr.reduce((m, x) => (m[x[k]] = (m[x[k]] || 0) + 1, m), {});
  say(JSON.stringify({
    accounts: by(acc, 'state'), hit_unused: acc.filter(a => a.hitAt && !a.lastReviewAt).length,
    maps: by(qs, 'status'), jobs: by(jobs, 'status'), reviews: by(revs, 'state'),
    slots_left: qs.reduce((s, q) => s + Math.max(0, needOf(q) - (q.done || 0)), 0),
    last_check: (S.read('checkruns').slice(-1)[0] || {}).ts || null,
  }, null, 2));
}

// ---------- main ----------
(async () => {
  const a = args(process.argv.slice(2));
  const cmd = a._[0] || 'help';
  const c = cfg();
  process.on('uncaughtException', e => { console.error('FATAL', e.message); process.exit(1); });
  switch (cmd) {
    case 'doctor': return doctor(c);
    case 'sheet-init': return sheetInit(c);
    case 'sheet-push': return sheetPush(c).then(() => say('pushed'));
    case 'sheet-pull': return sheetPull(c).then(n => say('pulled', n));
    case 'account-import': { const f = a.file || a._[1]; if (!f) throw new Error('cần --file'); const n = importAccounts(f); say('imported', n); return sheetPush(c).catch(() => {}); }
    case 'check': {
      const file = a.file ? path.resolve(a.file) : path.join(ROOT, 'inbox.txt');
      importAccounts(file);
      return say(JSON.stringify(await runCheck(c, file, a.take ? Number(a.take) : 250, Number(a.workers || c.workers))));
    }
    case 'queue-add': {
      const url = a.url || a._[1];
      const alias = a.alias || (url || '').match(/\/biz\/([A-Za-z0-9_-]+)/)?.[1] || '';
      let texts = [];
      if (a.texts) texts = fs.readFileSync(a.texts, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l)).map(x => ({ text: x.text, rating: x.rating || 5 }));
      if (a.text) texts.push({ text: a.text, rating: Number(a.rating || c.rating) });
      const need = Number(a.count || texts.length || 1);
      say('queued', addMap(url, alias, texts, Number(a.rating || c.rating), need)); return sheetPush(c).catch(() => {});
    }
    case 'cycle': return cycle(c, a);
    case 'monitor': return monitor(c, a);
    case 'delete': return del(c, a);
    case 'report': return report(c);
    default:
      say('lệnh: doctor | sheet-init | sheet-pull | sheet-push | account-import --file | check --file --take | queue-add --url --text | cycle [--dry] | monitor | delete --encid | report');
  }
})();
