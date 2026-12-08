#!/usr/bin/env node
'use strict';
// CLI hợp nhất: login farm + HTTP review + verify + Sheet, một tiến trình.
// Nguyên tắc: 1 account = 1 lần login; mọi lần sau dùng cookie (đường nóng 1 request/review).
const fs = require('fs'), path = require('path'), os = require('os');

const BOOL = new Set(['dry', 'dry-run', 'mock', 'all', 'no-sheet', 'no-gen', 'anytime', 'burst', 'force', 'profile', 'cold', 'json', 'no-pull', 'reset']);
function parseArgs(argv) {
  const o = { _: [] }; const unknown = [];
  const known = new Set(['config', 'env', 'proxies', 'data', 'limit', 'concurrency', 'lanes', 'budget', 'log-level', 'log-dir', 'file', 'email', 'alias', 'workers', 'take', 'chrome-major', 'lanes-per-proxy']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      if (BOOL.has(k)) { o[k] = true; continue; }
      const v = argv[i + 1];
      if (v && !v.startsWith('--')) { o[k] = v; i++; } else o[k] = '1';
      if (!known.has(k)) unknown.push(k);
    } else o._.push(a);
  }
  o.__unknown = unknown;
  return o;
}
const A = parseArgs(process.argv.slice(2));

if (A.data) process.env.YAR_DATA = path.resolve(A.data);

const C = require('../autoreview/lib/core');
const GEO = require('../autoreview/lib/geo');
const M = require('../autoreview/lib/model');
const CONFIG = require('../autoreview/lib/config');
const log = require('./lib/log');
const { Planner } = require('./lib/planner');
const { Engine } = require('./lib/engine');
const { ProxyPool, parseList } = require('./lib/proxies');
const { StateStore, DLQ } = require('./lib/state');
const { doctor } = require('./lib/doctor');
const { loginFarm } = require('./lib/loginfarm');
const Y = require('./lib/yelp');
const { mapPool, sleep } = require('./lib/http');

const ROOT = path.join(__dirname, '..');
const PIPE = path.join(ROOT, 'pipeline');
const DATA = path.resolve(A.data || process.env.PIPE_DATA || C.DIR);
const LOCK = path.join(DATA, 'run.lock');
const METRICS = path.join(DATA, 'metrics.jsonl');
const DLQ_FILE = path.join(DATA, 'dlq.jsonl');
const CACHE = path.join(DATA, 'targets.json');
const PROXY_STATE = path.join(DATA, 'proxies.json');

let releaseLock = () => {};

function startTimeOf(pid) {
  try {
    const out = require('child_process').execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue).StartTime.ToFileTime()`], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    return out.trim();
  } catch (e) { return ''; }
}

function acquireLock() {
  fs.mkdirSync(DATA, { recursive: true });
  const me = { pid: process.pid, start: startTimeOf(process.pid), at: new Date().toISOString(), heartbeat: Date.now() };
  try {
    const cur = JSON.parse(fs.readFileSync(LOCK, 'utf8'));
    let alive = false;
    try { process.kill(Number(cur.pid), 0); alive = true; } catch (e) {}
    if (alive && cur.pid !== process.pid) {
      // PID reuse: StartTime khác -> coi là stale.
      const nowStart = startTimeOf(cur.pid);
      if (!cur.start || !nowStart || nowStart === cur.start) throw new Error('run khác đang chạy pid ' + cur.pid + ' (xoá ' + LOCK + ' nếu chắc pid đã chết)');
    }
  } catch (e) {
    if (/đang chạy/.test(e.message)) throw e;
  }
  fs.writeFileSync(LOCK, JSON.stringify(me));
  const hb = setInterval(() => { try { me.heartbeat = Date.now(); fs.writeFileSync(LOCK, JSON.stringify(me)); } catch (e) {} }, 15000);
  hb.unref && hb.unref();
  releaseLock = () => { clearInterval(hb); try { const cur = JSON.parse(fs.readFileSync(LOCK, 'utf8')); if (cur.pid === process.pid) fs.unlinkSync(LOCK); } catch (e) {} };
  process.on('exit', releaseLock);
  process.on('SIGINT', () => { releaseLock(); process.exit(130); });
  process.on('SIGTERM', () => { releaseLock(); process.exit(143); });
}

function proxiesText() {
  const cands = [A.proxies, process.env.PROXIES_FILE, path.join(ROOT, 'proxies.txt'), path.join(ROOT, 'autoreview', 'proxies.txt')].filter(Boolean);
  for (const p of cands) { try { if (fs.existsSync(p)) { const t = fs.readFileSync(p, 'utf8'); if (t.trim()) return t; } } catch (e) {} }
  return '';
}

// Dọn profile Chrome/relay còn sót từ lần crash trước (chỉ thư mục của pipeline).
function cleanTemp() {
  try {
    const tmp = os.tmpdir();
    for (const name of fs.readdirSync(tmp)) {
      if (!/^(yfarm-|cdp-f|yar\d|cy\d)/.test(name)) continue;
      const p = path.join(tmp, name);
      try { if (Date.now() - fs.statSync(p).mtimeMs > 3600e3) fs.rmSync(p, { recursive: true, force: true }); } catch (e) {}
    }
  } catch (e) {}
}

function loadConfig() {
  try { return CONFIG.load({ configPath: A.config, envPath: A.env }); }
  catch (e) {
    log.warn('config_missing', { err: e.message });
    return { options: {}, llm: {}, workers: 2, perIp: 2, sheetTabs: {}, _errors: [e.message], _meta: {} };
  }
}

function poolOf() {
  const proxies = parseList(proxiesText());
  return new ProxyPool({ proxies, file: PROXY_STATE });
}

function importFile(file) {
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  let n = 0, bad = 0;
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const i = s.indexOf(':');
    if (i <= 0) { bad++; continue; }
    const email = s.slice(0, i).trim(), pass = s.slice(i + 1);
    if (!email || !pass) { bad++; continue; }
    const cur = C.find('accounts', x => x.email === email);
    if (cur) { if (cur.pass !== pass) C.upsert('accounts', x => x.email, { ...cur, pass, state: 'new', session: null }); continue; }
    C.upsert('accounts', x => x.email, { email, pass, state: 'new', hits: 0, loginCount: 0, reviewCount: 0 });
    n++;
  }
  return { added: n, bad };
}

async function cmdDoctor() {
  const c = loadConfig();
  const pool = poolOf();
  const r = doctor({ c, proxies: pool.all(), dataDir: DATA, lockFile: LOCK, chromeMajor: A['chrome-major'] ? Number(A['chrome-major']) : 0 });
  for (const x of r.items) log.info('doctor', { check: x.name, ok: x.ok, value: x.value, hint: x.hint });
  log.info('doctor_result', { ok: r.ok });
  if (A.json) console.log(JSON.stringify(r, null, 2));
  if (!r.ok) process.exitCode = 2;
  return r;
}

async function cmdImport() {
  const f = A.file || A._[1];
  if (!f) throw new Error('Thiếu --file <inbox.txt>');
  const r = importFile(f);
  log.info('import', r);
  return r;
}

// Login-only: biến account chưa có session thành account có session, không đăng review.
async function cmdLogin() {
  acquireLock();
  const pool = poolOf();
  if (!pool.all().length) throw new Error('Không có proxy. Tạo proxies.txt hoặc dùng --proxies.');
  const all = A.all;
  const acc = C.read('accounts').filter(a => a.pass && (all || !(a.session && a.session.cookies && a.session.cookies.length)));
  const limit = Number(A.limit || acc.length);
  const list = acc.slice(0, limit);
  if (!list.length) { log.info('login_skip', { why: 'tất cả account đã có session' }); return { ok: 0, n: 0 }; }
  const budget = Number(A.budget || 250);
  const groups = [];
  for (let i = 0; i < list.length; i += budget) groups.push(list.slice(i, i + budget));
  let ok = 0, fail = 0;
  const worker = async (g) => {
    const proxy = pool.pick({});
    if (!proxy) throw new Error('pool proxy chết toàn bộ');
    const res = await loginFarm({
      accounts: g.map(a => ({ email: a.email, pass: a.pass })),
      proxy, lanes: Number(A.lanes || 2), budget: Math.min(budget, g.length),
      cacheDir: path.join(DATA, 'cache', 'farm'),
      profile: !!A.profile,
      log: (k, d) => log.info('farm_' + k, d),
      onRow: async row => {
        const a = C.find('accounts', x => x.email === row.email);
        if (!a) return;
        if (row.state === 'ok') {
          ok++;
          C.upsert('accounts', x => x.email, { ...a, state: 'valid', session: row.session, cookieAt: row.session.savedAt, lastLoginAt: new Date().toISOString(), loginCount: (a.loginCount || 0) + 1, lastIp: row.session.ip || a.lastIp, stats: row.stats && row.stats.s === 200 ? { reviews: row.stats.reviews || 0, photos: row.stats.photos || 0, friends: row.stats.friends || 0, avatar: !!row.stats.avatar, name: row.stats.name || '', elite: !!row.stats.elite } : a.stats });
        } else { fail++; }
      },
    });
    log.info('login_group', { proxy: proxy.key, ...res.stats });
    pool.report(proxy, res.stats.success > 0, res.stats.aborted || 'login');
  };
  await mapPool(groups, Math.max(1, Math.min(Number(A['lanes-per-proxy'] || 1), groups.length)), worker);
  log.info('login_summary', { ok, fail, total: list.length });
  return { ok, fail, total: list.length };
}

async function buildJobs(opts = {}) {
  const c = loadConfig();
  const pool = poolOf();
  const planner = new Planner({ c, cacheFile: CACHE, coolHours: Number(c.options?.accountCooldownHours ?? 24) });
  const planned = await planner.plan({ limit: Number(A.limit || opts.limit || 0), proxy: pool.all()[0] || null, maxJobsPerOrder: A.burst ? 0 : (c.options?.maxJobsPerOrder ?? 1) });
  return { c, pool, jobs: planned.jobs, skipped: planned.skipped };
}

async function cmdCycle(mode) {
  acquireLock();
  cleanTemp();
  const c = loadConfig();
  if (A['no-gen']) c.noGen = true;
  if (A.anytime) c.anytime = true;
  const pool = poolOf();
  if (!pool.all().length) log.warn('no_proxy', { hint: 'Không có proxy — post sẽ đi trực tiếp (dễ bị chặn).' });

  // Pull Sheet (tuỳ chọn) để nhận đơn/account mới trước khi plan.
  if (c.spreadsheetId && !A['no-pull']) {
    try {
      const AR = require('../autoreview/runner/cli');
      await AR.sheetPull(c); await require('../autoreview/lib/sheet').sheetPullAccounts(c);
      log.info('sheet_pull', { ok: true });
    } catch (e) { log.warn('sheet_pull', { err: e.message }); }
  }

  const planner = new Planner({ c, cacheFile: CACHE, coolHours: Number(c.options?.accountCooldownHours ?? 24) });
  const planned = await planner.plan({ limit: Number(A.limit || 0), proxy: pool.all()[0] || null, maxJobsPerOrder: A.burst ? 0 : (c.options?.maxJobsPerOrder ?? 1) });
  log.info('plan', { jobs: planned.jobs.length, skipped: planned.skipped.length, sample: planned.skipped.slice(0, 5) });
  if (!planned.jobs.length) { log.info('done', { why: 'không có job mới' }); releaseLock(); return { jobs: 0 }; }

  const state = new StateStore(DATA);
  const dlq = new DLQ(DLQ_FILE);
  const engine = new Engine({
    c, pool, state, dlq, log: (k, d) => log.info(k, d),
    opts: {
      concurrency: Number(A.concurrency || 8),
      lanes: Number(A.lanes || 2),
      loginConcurrency: Number(A['lanes-per-proxy'] || 1),
      budgetPerIp: Number(A.budget || 250),
      profile: !!A.profile,
      cacheDir: path.join(DATA, 'cache', 'farm'),
    },
  });
  const run = await engine.run(planned.jobs, { dry: !!(A.dry || A['dry-run']), mock: !!A.mock });
  const rec = { at: new Date().toISOString(), mode, ...run, skipped: planned.skipped };
  fs.mkdirSync(DATA, { recursive: true });
  fs.appendFileSync(METRICS, JSON.stringify(log.mask(rec)) + '\n');

  if (!A.dry && !A['dry-run'] && !A['no-sheet']) {
    try { const S = require('../autoreview/lib/sheet'); await S.sheetPush(c); log.info('sheet_push', { ok: true }); }
    catch (e) { log.warn('sheet_push', { err: e.message }); }
  }
  releaseLock();
  return run;
}

async function cmdVerify() {
  const alias = A.alias || A._[1];
  const reviews = C.read('reviews').filter(r => r.encid && (!alias || r.alias === alias));
  const by = new Map();
  for (const r of reviews) { if (!by.has(r.alias)) by.set(r.alias, []); by.get(r.alias).push(r.encid); }
  let n = 0;
  await mapPool([...by.entries()], 4, async ([al, enc]) => {
    try { const v = await Y.verify(al, enc); for (const x of v) { const r = C.find('reviews', y => y.encid === x.encid); if (r) { C.upsert('reviews', y => y.encid, { ...r, state: x.state, verifiedAt: new Date().toISOString(), link: 'https://www.yelp.com/biz/' + al + '?hrid=' + x.encid }); n++; } } } catch (e) { log.warn('verify_fail', { alias: al, err: e.message }); }
  });
  log.info('verify', { maps: by.size, updated: n });
  return { maps: by.size, updated: n };
}

function cmdReport() {
  const by = (arr, k) => arr.reduce((m, x) => (m[x[k]] = (m[x[k]] || 0) + 1, m), {});
  const acc = C.read('accounts'), qs = C.read('queue'), js = C.read('jobs'), rv = C.read('reviews');
  const sess = acc.filter(a => a.session && a.session.cookies && a.session.cookies.length).length;
  const metrics = fs.existsSync(METRICS) ? fs.readFileSync(METRICS, 'utf8').trim().split(/\r?\n/).slice(-20).map(l => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean) : [];
  const out = {
    accounts: by(acc, 'state'),
    sessions: sess,
    maps: by(qs, 'status'),
    jobs: by(js, 'status'),
    reviews: by(rv.filter(r => !r.hidden), 'state'),
    dlq: new DLQ(DLQ_FILE).size(),
    slots_left: qs.reduce((s, q) => s + Math.max(0, M.needOf(q) - (q.done || 0)), 0),
    last_runs: metrics.slice(-5).map(m => ({ at: m.at, mode: m.mode, total: m.total, done: m.done, failed: m.failed, ms: m.ms, rowsPerMin: m.ms ? +(((m.done || 0) + (m.already || 0)) / (m.ms / 60000)).toFixed(1) : null })),
  };
  console.log(JSON.stringify(out, null, 2));
  return out;
}

async function cmdBench() {
  const n = Number(A.limit || 2000);
  const jobs = Array.from({ length: n }, (_, i) => ({ jobId: 'b' + i, alias: 'bench-' + (i % 50), biz: 'BIZ', email: 'u' + i + '@example.com', pass: 'x', rating: 5, text: 'bench text ' + i }));
  const c = loadConfig();
  const state = new StateStore(path.join(DATA, 'bench'));
  const engine = new Engine({ c, pool: null, state, dlq: new DLQ(path.join(DATA, 'bench', 'dlq.jsonl')), log: () => {}, opts: { concurrency: 8 } });
  const t0 = Date.now();
  const r = await engine.run(jobs, { mock: true, noRetry: true });
  const ms = Date.now() - t0;
  const out = { n, ms, jobsPerSec: +(n / (ms / 1000)).toFixed(1), r };
  log.info('bench', { n, ms, jobsPerSec: out.jobsPerSec });
  console.log(JSON.stringify({ n, ms, jobsPerSec: out.jobsPerSec }, null, 2));
  return out;
}

async function main() {
  log.init({ level: A['log-level'], dir: A['log-dir'] || path.join(DATA, 'logs'), console: !A.json });
  log.prune(14);
  const cmd = A._[0] || 'help';
  if (A.__unknown && A.__unknown.length) log.warn('unknown_flag', { flags: A.__unknown });

  switch (cmd) {
    case 'doctor': return cmdDoctor();
    case 'import': return cmdImport();
    case 'login': return cmdLogin();
    case 'post': return cmdCycle('post');
    case 'cycle': return cmdCycle('cycle');
    case 'verify': return cmdVerify();
    case 'report': return cmdReport();
    case 'bench': return cmdBench();
    case 'proxies': { const p = poolOf(); console.log(JSON.stringify(p.stats(), null, 2)); return p.stats(); }
    case 'dlq': {
      const d = new DLQ(DLQ_FILE);
      if (A.reset) { try { fs.writeFileSync(DLQ_FILE, ''); } catch (e) {} return { reset: true }; }
      const rows = d.list(Number(A.limit || 50));
      console.log(JSON.stringify(rows, null, 2));
      return rows;
    }
    case 'resolve': {
      const alias = A.alias || (A._[1] || '').match(/\/biz\/([A-Za-z0-9_-]+)/)?.[1];
      if (!alias) throw new Error('Cần --alias <alias> hoặc URL');
      const t = await Y.resolve(alias, poolOf().pick({}) || null);
      console.log(JSON.stringify(t, null, 2));
      return t;
    }
    default:
      console.log(`pipeline/cli.js — Yelp unified pipeline

  doctor                     kiểm tra môi trường (fail-fast, gợi ý tiếng Việt)
  import --file inbox.txt    nạp account email:pass
  login [--limit N]          login farm lấy cookie session (không đăng review)
  cycle [--dry-run|--mock]   plan -> login/post -> verify -> Sheet
  post                       chỉ post các job đã có session (đường nóng)
  verify [--alias a]         đồng bộ trạng thái review từ Yelp
  report                     thống kê + DLQ + throughput
  bench [--limit N]          đo overhead engine bằng mock
  proxies                    bảng health proxy
  dlq [--reset]              xem/xoá dead-letter
  resolve --alias <a>        lấy business encid

Cờ chung: --config <yaml> --env <.env> --proxies <file> --data <dir>
          --limit N --concurrency N --lanes N --budget N --profile --no-sheet`);
      return;
  }
}

if (require.main === module) {
  main().then(() => { try { C.DB.flush && C.DB.flush(); } catch (e) {} setTimeout(() => process.exit(process.exitCode || 0), 50); })
    .catch(e => { log.error('fatal', { err: e.message, stack: String(e.stack || '').slice(0, 1200) }); process.exitCode = 1; setTimeout(() => process.exit(1), 50); });
}

module.exports = { main, importFile, buildJobs, cmdCycle, cmdLogin, cmdReport, parseArgs };
