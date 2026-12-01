#!/usr/bin/env node
'use strict';
// YelpAutoReview CLI: check -> queue -> post -> verify -> monitor -> sheet.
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

function cfg() {
  const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8'));
  try { Object.assign(base, JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'))); } catch (e) {}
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
  try { const p = parseInt(fs.readFileSync(LOCK, 'utf8'), 10); process.kill(p, 0); throw new Error('đang có process khác chạy (pid ' + p + ')'); } catch (e) { if (!/đang có/.test(e.message)) {} else throw e; }
  fs.writeFileSync(LOCK, String(process.pid));
  process.on('exit', () => { try { fs.unlinkSync(LOCK); } catch (e) {} });
}

// ---------- sheet ----------
async function sheetInit(c) {
  if (!c.spreadsheetId) throw new Error('config.json thiếu spreadsheetId');
  const t = c.sheetTabs;
  await SH.ensureSheet(c, t.dashboard, ['metric', 'value']);
  await SH.ensureSheet(c, t.queue, ['id', 'created_at', 'url', 'alias', 'count', 'rating', 'texts', 'status', 'note', 'updated_at']);
  await SH.ensureSheet(c, t.accounts, ['email', 'state', 'hits', 'checked_at', 'last_used_at', 'note']);
  await SH.ensureSheet(c, t.reviews, ['encid', 'alias', 'email', 'rating', 'state', 'posted_at', 'verified_at', 'link', 'note']);
  await SH.ensureSheet(c, t.log, ['ts', 'stage', 'status', 'detail']);
  if (c.shareEmail) await SH.share(c, c.shareEmail).catch(e => say('share lỗi:', e.message));
  if (c.publicRead) await SH.makePublic(c).catch(e => say('public lỗi:', e.message));
  say('sheet ok: https://docs.google.com/spreadsheets/d/' + c.spreadsheetId + '/edit');
}
async function sheetPush(c) {
  if (!c.spreadsheetId) return;
  const t = c.sheetTabs;
  const acc = S.read('accounts').map(a => [a.email, a.state || 'new', a.hits || 0, a.checkedAt || '', a.lastUsedAt || '', a.note || '']);
  const rev = S.read('reviews').map(r => [r.encid || '', r.alias || '', r.email || '', r.rating || '', r.state || '', r.postedAt || '', r.verifiedAt || '', r.link || '', r.note || '']);
  const que = S.read('queue').map(q => [q.id, q.createdAt || '', q.url || '', q.alias || '', q.count || 1, q.rating || 5, JSON.stringify(q.texts || []), q.status || '', q.note || '', q.updatedAt || '']);
  await SH.clear(c, t.accounts, 'A2:Z5000'); await SH.set(c, t.accounts, 'A2', acc);
  await SH.clear(c, t.reviews, 'A2:Z5000'); await SH.set(c, t.reviews, 'A2', rev);
  await SH.clear(c, t.queue, 'A2:Z5000'); await SH.set(c, t.queue, 'A2', que);
  const jobs = S.read('jobs'), revs = S.read('reviews');
  const dash = [
    ['accounts_total', S.read('accounts').length], ['accounts_valid', S.read('accounts').filter(a => a.state === 'valid').length],
    ['accounts_dead', S.read('accounts').filter(a => a.state === 'dead').length], ['jobs_total', jobs.length],
    ['jobs_done', jobs.filter(j => j.status === 'done').length], ['reviews_total', revs.length],
    ['reviews_recommended', revs.filter(r => r.state === 'recommended').length],
    ['reviews_filtered', revs.filter(r => r.state === 'filtered').length],
    ['reviews_removed', revs.filter(r => r.state === 'removed').length],
    ['updated_at', new Date().toISOString()],
  ];
  await SH.clear(c, t.dashboard, 'A2:B200'); await SH.set(c, t.dashboard, 'A2', dash);
  const cursor = path.join(S.DIR, 'sheet-cursor');
  let from = 0; try { from = parseInt(fs.readFileSync(cursor, 'utf8'), 10) || 0; } catch (e) {}
  const evs = S.read('events');
  if (evs.length > from) {
    await SH.append(c, t.log, evs.slice(from).map(e => [e.ts || '', e.stage || '', e.status || '', String(e.detail || '').slice(0, 300)]));
    fs.writeFileSync(cursor, String(evs.length));
  }
}
async function sheetPull(c) {
  if (!c.spreadsheetId) return 0;
  const rows = await SH.get(c, c.sheetTabs.queue, 'A2:J2000');
  let n = 0;
  for (const r of rows) {
    const [id, createdAt, url, alias, count, rating, texts, status] = r;
    if (!url || (status && status !== 'pending')) continue;
    if (!id) continue;
    if (S.find('queue', q => q.id === id)) continue;
    S.upsert('queue', q => q.id, { id, createdAt: createdAt || new Date().toISOString(), url, alias: alias || '', count: Number(count) || 1, rating: Number(rating) || 5, texts: texts ? JSON.parse(texts) : [], status: 'pending', source: 'sheet' });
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
  add('accounts', S.read('accounts').length > 0, String(S.read('accounts').length));
  if (c.spreadsheetId) { try { await SH.meta(c); add('sheet', true, c.spreadsheetId); } catch (e) { add('sheet', false, e.message); } }
  for (const r of out) say(r[1].padEnd(5), r[0].padEnd(14), r[2]);
  const fail = out.filter(r => r[1] === 'FAIL' && !['config', 'proxies', 'accounts'].includes(r[0]));
  if (fail.length) process.exitCode = 1;
}

// ---------- accounts ----------
function importAccounts(file) {
  const rows = accountPairs(file);
  let n = 0;
  for (const r of rows) {
    if (S.find('accounts', a => a.email === r.email)) continue;
    S.upsert('accounts', a => a.email, { email: r.email, pass: r.pass, state: 'new', hits: 0 });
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
  const hits = path.join(run, 'hits.txt');
  const csv = path.join(run, 'classified.csv');
  const rp = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'runner', 'report.ps1'), '-RunDir', run, '-HitsFile', hits, '-OutCsv', csv], { stdio: 'inherit' });
  await new Promise(r => rp.on('exit', r));
  let valid = 0, bad = 0;
  try {
    fs.writeFileSync(path.join(ROOT, 'hits.txt'), fs.readFileSync(hits));
    for (const line of fs.readFileSync(hits, 'utf8').split(/\r?\n/).filter(Boolean)) {
      const [e, ...p] = line.split(':'); valid++;
      const a = S.find('accounts', x => x.email === e);
      if (a) S.upsert('accounts', x => x.email, { ...a, pass: p.join(':') || a.pass, state: 'valid', checkedAt: new Date().toISOString(), hits: (a.hits || 0) + 1 });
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

// ---------- queue ----------
function addQueue(url, alias, texts, rating, count, status = 'pending') {
  const id = S.uid('q');
  S.upsert('queue', q => q.id, { id, createdAt: new Date().toISOString(), url, alias, count, rating, texts, status });
  return id;
}
async function pullOrCreate(c, a) {
  if (c.spreadsheetId) { const n = await sheetPull(c); if (n) say('pull', n, 'queue rows'); }
  return S.read('queue').filter(q => q.status === 'pending');
}

// ---------- post ----------
function validAccounts(alias) {
  const used = new Set([
    ...S.read('reviews').filter(r => r.alias === alias).map(r => r.email),
    ...S.read('jobs').filter(j => j.alias === alias && !['failed'].includes(j.status)).map(j => j.email),
  ]);
  return S.read('accounts').filter(x => x.state === 'valid' && x.pass && !used.has(x.email));
}
async function runJobs(c, jobs) {
  const proxies = pairs(path.join(ROOT, 'proxies.txt'));
  if (!proxies.length) throw new Error('proxies.txt rỗng');
  const chunks = []; for (let i = 0; i < jobs.length; i += c.perIp) chunks.push(jobs.slice(i, i + c.perIp));
  let pi = 0, next = 0;
  const rec = (ev, d) => { if (ev !== 'gate' && ev !== 'browser' && ev !== 'ip') log('post', ev, d); };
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
    const st = r.ev === 'needs_email' ? 'unconfirmed' : (r.ev === 'login_fail' && /incorrect/i.test(r.note || '')) ? 'dead' : acc.state;
    S.upsert('accounts', a => a.email, { ...acc, state: st, lastUsedAt: new Date().toISOString() });
  }
  if (r.encid) {
    S.upsert('reviews', x => x.encid, { encid: r.encid, alias: r.alias, email: r.email, rating: r.rating, text: r.text, state: 'pending', postedAt: new Date().toISOString() });
  }
  log('post', r.ev, { email: r.email, alias: r.alias, encid: r.encid, code: r.code });
}
async function planQueue(c) {
  const pend = S.read('queue').filter(q => q.status === 'pending');
  const jobs = [];
  for (const q of pend) {
    if (!q.alias && q.url) q.alias = (q.url.match(/\/biz\/([A-Za-z0-9_-]+)/) || [])[1];
    if (!q.alias) { S.upsert('queue', x => x.id, { ...q, status: 'failed', note: 'URL không có /biz/<alias>' }); continue; }
    const px = pairs(path.join(ROOT, 'proxies.txt'))[0];
    let t; try { t = await resolve(px, q.alias); } catch (e) { S.upsert('queue', x => x.id, { ...q, status: 'failed', note: e.message.slice(0, 200) }); continue; }
    let texts = (q.texts && q.texts.length ? q.texts : []).slice(0, q.count || 1);
    if (texts.length && texts.length < (q.count || 1)) {
      const base = texts.slice();
      while (texts.length < q.count) texts.push({ ...base[texts.length % base.length] });
    }
    if (!texts.length) { S.upsert('queue', x => x.id, { ...q, status: 'failed', note: 'thiếu nội dung' }); continue; }
    const pool = validAccounts(q.alias);
    if (pool.length < texts.length) { S.upsert('queue', x => x.id, { ...q, status: 'no_account', note: 'cần ' + texts.length + ' account, có ' + pool.length }); continue; }
    S.upsert('queue', x => x.id, { ...q, status: 'planned', encid: t.encid, updatedAt: new Date().toISOString() });
    texts.forEach((tx, i) => {
      const a = pool[i];
      const jobId = S.uid('j');
      S.upsert('jobs', x => x.jobId, { jobId, queueId: q.id, alias: q.alias, biz: t.encid, email: a.email, pass: a.pass, rating: tx.rating || q.rating || 5, text: tx.text, status: 'queued', createdAt: new Date().toISOString() });
      jobs.push({ jobId, alias: q.alias, biz: t.encid, email: a.email, pass: a.pass, rating: tx.rating || q.rating || 5, text: tx.text });
    });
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
  const pend = await pullOrCreate(c, a);
  let jobs = await planQueue(c);
  if (!dry && !jobs.length && a.check) {
    const inbox = path.join(ROOT, 'inbox.txt');
    if (fs.existsSync(inbox)) { await runCheck(c, inbox, Number(a.take || 250), c.workers); jobs = await planQueue(c); }
  }
  say('jobs', jobs.length, 'dry', dry);
  if (!dry && jobs.length) {
    await runJobs(c, jobs);
    const done = S.read('jobs').filter(j => jobs.some(x => x.jobId === j.jobId) && j.status === 'done');
    await verifyReviews(c, done);
    for (const q of S.read('queue').filter(q => q.status === 'planned')) {
      const js = S.read('jobs').filter(j => j.queueId === q.id);
      const finished = js.filter(j => ['done', 'already', 'needs_email', 'failed'].includes(j.status));
      const open = js.filter(j => !finished.includes(j));
      const st = !finished.length ? 'pending' : open.length ? 'posting' : js.some(j => j.status === 'done') ? 'done' : 'failed';
      S.upsert('queue', x => x.id, { ...q, status: st, note: st === 'pending' ? 'chưa chạy được, thử lại' : q.note, updatedAt: new Date().toISOString() });
    }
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

// ---------- report ----------
async function report(c) {
  const acc = S.read('accounts'), jobs = S.read('jobs'), revs = S.read('reviews');
  const by = (arr, k) => arr.reduce((m, x) => (m[x[k]] = (m[x[k]] || 0) + 1, m), {});
  say(JSON.stringify({
    accounts: by(acc, 'state'), jobs: by(jobs, 'status'), reviews: by(revs, 'state'),
    q: S.read('queue').length, last_check: (S.read('checkruns').slice(-1)[0] || {}).ts || null,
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
      const n = a.take ? Number(a.take) : 250;
      const r = await runCheck(c, file, n, Number(a.workers || c.workers));
      return say(JSON.stringify(r));
    }
    case 'queue-add': {
      const url = a.url || a._[1];
      const alias = a.alias || (url || '').match(/\/biz\/([A-Za-z0-9_-]+)/)?.[1] || '';
      let texts = [];
      if (a.texts) texts = fs.readFileSync(a.texts, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l)).map(x => ({ text: x.text, rating: x.rating || 5 }));
      if (a.text) texts.push({ text: a.text, rating: Number(a.rating || c.rating) });
      const id = addQueue(url, alias, texts, Number(a.rating || c.rating), Number(a.count || texts.length || 1));
      say('queued', id); return sheetPush(c).catch(() => {});
    }
    case 'cycle': return cycle(c, a);
    case 'monitor': return monitor(c, a);
    case 'delete': return del(c, a);
    case 'report': return report(c);
    default:
      say('lệnh: doctor | sheet-init | sheet-pull | sheet-push | account-import --file | check --file --take | queue-add --url --text | cycle [--dry] | monitor | delete --encid | report');
  }
})();
