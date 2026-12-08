#!/usr/bin/env node
'use strict';
// CLI 2 tầng.
const _ARGV = process.argv.slice(2);
{ const i = _ARGV.indexOf('--yar-data'); if (i >= 0 && _ARGV[i + 1]) process.env.YAR_DATA = require('path').resolve(_ARGV[i + 1]); }
// Mọi lệnh đều có timeout; --dry-run chỉ Recon thật + Action mô phỏng.
const fs = require('fs'), path = require('path'), os = require('os');
const { load } = require('../src/config');
const { Bridge } = require('../src/bridge');
const { StageProxies } = require('../src/proxies');
const { Forensics } = require('../src/forensics');
const { Seeder } = require('../src/seed');
const { Orchestrator } = require('../src/orchestrator');
const log = require('../src/log');
const { now } = require('../src/util');
const { CODES } = require('../src/errors');

const BOOL = new Set(['dry-run', 'simulate', 'forever', 'json', 'no-seed', 'no-gen', 'verbose', 'help', 'offline']);
const KNOWN = new Set(['config', 'data', 'proxies', 'limit', 'concurrency', 'action-concurrency', 'rate', 'lanes', 'idle-ms', 'accounts', 'targets', 'state', 'id', 'events', 'log-level', 'yar-data']);

function parseArgs(argv) {
  const o = { _: [] }, unknown = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      if (BOOL.has(k)) { o[k] = true; continue; }
      const v = argv[i + 1];
      if (v && !v.startsWith('--')) { o[k] = v; i++; } else o[k] = '1';
      if (!KNOWN.has(k)) unknown.push(k);
    } else o._.push(a);
  }
  o.__unknown = unknown;
  return o;
}

const A = parseArgs(process.argv.slice(2));
if (A['yar-data']) process.env.YAR_DATA = path.resolve(A['yar-data']);
const cfg = load({ configPath: A.config, dataDir: A.data, proxiesFile: A.proxies });
if (A['log-level']) cfg.log.level = A['log-level'];
if (A.concurrency) { cfg.recon.concurrency = Number(A.concurrency); }
if (A['action-concurrency']) cfg.action.concurrency = Number(A['action-concurrency']);
if (A.rate) cfg.action.ratePerSec = Number(A.rate);
if (A.lanes) cfg.recon.lanes = Number(A.lanes);
if (A['idle-ms']) cfg.worker.idleExitMs = Number(A['idle-ms']);
if (A.forever) cfg.worker.idleExitMs = 365 * 86400 * 1000;

log.init(cfg, { console: !A.json && !A.quiet });

async function withBridge(fn) {
  const bridge = new Bridge(cfg.bridge.file, cfg.bridge);
  try { return await fn(bridge); } finally { bridge.close(); }
}

function proxies() { return new StageProxies(cfg.proxiesFile, path.join(cfg.dataDir, 'proxies.json')); }

function seeder(bridge) { return new Seeder({ cfg, bridge, proxies: proxies(), offline: !!A.offline, log: (k, d) => log.info(k, d) }); }

function ensureSeed(bridge, limit) {
  if (A['no-seed']) return { added: 0, skipped: 0 };
  const s = seeder(bridge);
  if (A.accounts) { const r = s.importAccounts(A.accounts); log.info('seed_accounts', r); }
  if (A.targets) { const r = s.importTargets(A.targets); log.info('seed_targets', r); }
  if (A['no-gen']) s.yar.options = { ...(s.yar.options || {}), autoGen: false };
  return s.fromDb(Number(A.limit || 0));
}

function buildOrchestrator(bridge) {
  const factory = A.offline ? (kind => ({
    tick: async () => {
      if (kind === 'recon') {
        const it = bridge.claim('recon', 'offline'); if (!it) return null;
        const { SessionContext } = require('../src/session');
        const sess = new SessionContext({ proxy_url: 'direct://', user_agent: 'offline', cookies: [{ name: 'zss', value: 'x', domain: '.yelp.com', path: '/' }] });
        bridge.passRecon(it.id, { session: sess.toJSON(), facts: { alias: it.target, biz: (it.payload && it.payload.biz) || ('BIZ-' + it.target), rating: 5, text: (it.payload && it.payload.text) || 'offline sample review text' } });
        return { id: it.id, state: 'RECON_PASSED', code: null };
      }
      const it = bridge.claim('action', 'offline'); if (!it) return null;
      bridge.completeAction(it.id, { verdict: 'created', encid: 'OFF-' + it.id, status: 200, simulated: true });
      return { id: it.id, state: 'ACTION_DONE', code: 'OK', verdict: 'created', simulated: true };
    },
  })) : null;
  return new Orchestrator({
    cfg, bridge, proxies: proxies(), factory,
    forensics: new Forensics(cfg.snapshot.dir, cfg.snapshot.maxBytes),
    log: (k, d) => log.info(k, d),
  });
}

function print(obj) { process.stdout.write(JSON.stringify(obj, null, 2) + '\n'); }

async function cmdDoctor() {
  const checks = [];
  const add = (name, ok, value, hint = '') => checks.push({ name, ok, value, hint });
  const major = Number(process.versions.node.split('.')[0]);
  add('node', major >= 22 && major < 26, process.version, 'Cần Node 22 LTS hoặc 24');
  let sqlite = false; try { sqlite = !!require('node:sqlite').DatabaseSync; } catch (e) {}
  add('sqlite', sqlite, sqlite ? 'node:sqlite OK' : 'thiếu', 'Nâng Node >= 22.5');
  add('config', cfg.errors.length === 0, cfg.errors.join('; ') || 'OK', 'Sửa stage/config.json hoặc proxies.txt');
  const px = proxies();
  add('proxies', px.all().length > 0, `${px.all().length} proxy (${px.alive().length} alive)`, 'Tạo proxies.txt');
  add('chrome', fs.existsSync(process.env.CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'), process.env.CHROME || 'default', 'Cài Chrome hoặc đặt CHROME=');
  try { fs.mkdirSync(cfg.dataDir, { recursive: true }); const f = path.join(cfg.dataDir, '.w'); fs.writeFileSync(f, '1'); fs.unlinkSync(f); add('data_dir', true, cfg.dataDir); } catch (e) { add('data_dir', false, cfg.dataDir, 'Không ghi được'); }
  try { const s = fs.statfsSync(cfg.dataDir); const gb = s.bavail * s.bsize / 1e9; add('disk_gb', gb > 1.0, gb.toFixed(2), 'Cần > 1 GB trống'); } catch (e) {}
  const C = require('../../autoreview/lib/core');
  let acc = [], q = [];
  try { acc = C.read('accounts'); q = C.read('queue'); } catch (e) {}
  add('accounts', acc.length > 0, `${acc.length} account / ${acc.filter(a => a.session).length} có session`, 'node stage/bin/cli.js seed --accounts inbox.txt', false);
  add('targets', q.length > 0, `${q.length} map`, 'Thêm map vào DB hoặc --targets', false);
  const r = { ok: checks.every(x => x.ok || x.name === 'accounts' || x.name === 'targets'), checks };
  if (A.json) print(r);
  else for (const c of checks) console.log(`${c.ok ? 'OK  ' : 'FAIL'} ${c.name.padEnd(12)} ${c.value}${c.ok ? '' : '  -> ' + c.hint}`);
  return r;
}

async function cmdSeed() {
  return withBridge(bridge => {
    const r = ensureSeed(bridge, Number(A.limit || 0));
    print({ ...r, bridge: bridge.stats() });
    return r;
  });
}

async function cmdRecon() {
  return withBridge(async bridge => {
    ensureSeed(bridge, Number(A.limit || 0));
    const o = buildOrchestrator(bridge);
    const r = await o.run({ mode: 'recon', limit: Number(A.limit || 0) });
    print({ mode: 'recon', ...r });
    return r;
  });
}

async function cmdAction() {
  return withBridge(async bridge => {
    const o = buildOrchestrator(bridge);
    const r = await o.run({ mode: 'action', limit: Number(A.limit || 0), simulate: !!A.simulate });
    print({ mode: 'action', ...r });
    return r;
  });
}

async function cmdRun(o = {}) {
  return withBridge(async bridge => {
    ensureSeed(bridge, Number(A.limit || 0));
    const orch = buildOrchestrator(bridge);
    const r = await orch.run({ mode: o.mode || 'both', limit: Number(A.limit || 0), simulate: !!o.simulate });
    print({ mode: o.mode || 'both', simulate: !!o.simulate, ...r });
    return r;
  });
}

// --dry-run: Recon thật (ghi RECON_PASSED) rồi Action mô phỏng (không gửi mutation).
async function cmdDryRun() {
  return withBridge(async bridge => {
    const seed = ensureSeed(bridge, Number(A.limit || 0));
    log.info('dry_seed', seed);
    const recon = await buildOrchestrator(bridge).run({ mode: 'recon', limit: Number(A.limit || 0) });
    const action = await buildOrchestrator(bridge).run({ mode: 'action', limit: Number(A.limit || 0), simulate: true });
    const planned = bridge.db.prepare("SELECT id,account,target,result_json FROM items WHERE state='ACTION_DONE' AND result_json LIKE '%simulated%' ORDER BY updated_at DESC LIMIT 50").all()
      .map(r => { let res = {}; try { res = JSON.parse(r.result_json); } catch (e) {} return { id: r.id, account: r.account, target: r.target, verdict: res.verdict, planned: res.planned || null }; });
    const out = { dryRun: true, seed, recon: { total: recon.total, counters: recon.counters }, action: { total: action.total, counters: action.counters }, planned };
    print(out);
    return out;
  });
}

async function cmdSweep() {
  return withBridge(bridge => { const n = bridge.sweep(); print({ reclaimed: n, stats: bridge.stats() }); return n; });
}

async function cmdStats() {
  return withBridge(bridge => { const s = bridge.stats(); print({ stats: s, recent: bridge.recentEvents(20) }); return s; });
}

async function cmdEvents() {
  return withBridge(bridge => { const e = bridge.recentEvents(Number(A.events || 50)); print(e); return e; });
}

async function cmdReset() {
  return withBridge(bridge => {
    let ids = [];
    if (A.id) ids = [A.id];
    else if (A.state) ids = bridge.db.prepare('SELECT id FROM items WHERE state=? LIMIT ?').all(A.state, Number(A.limit || 100)).map(r => r.id);
    else ids = bridge.db.prepare("SELECT id FROM items WHERE state='QUARANTINE' LIMIT ?").all(Number(A.limit || 100)).map(r => r.id);
    let n = 0;
    for (const id of ids) { try { bridge.reset(id); n++; } catch (e) {} }
    print({ reset: n, ids });
    return n;
  });
}

async function main() {
  if (A.__unknown.length) log.warn('unknown_flag', { flags: A.__unknown });
  const cmd = A._[0] || 'run';
  switch (cmd) {
    case 'doctor': return cmdDoctor();
    case 'seed': return cmdSeed();
    case 'recon': return cmdRecon();
    case 'action': return cmdAction();
    case 'run': return A.dryrun || A['dry-run'] ? cmdDryRun() : cmdRun({});
    case 'dry-run': return cmdDryRun();
    case 'sweep': return cmdSweep();
    case 'stats': return cmdStats();
    case 'events': return cmdEvents();
    case 'reset': return cmdReset();
    case 'help':
    default:
      console.log(`stage CLI — 2-stage pipeline

  doctor                     kiểm tra môi trường
  seed [--accounts f] [--targets f] [--limit N]
  recon                      chỉ chạy Tầng 1 (producer)
  action [--simulate]        chỉ chạy Tầng 2 (consumer)
  run [--limit N]            chạy cả 2 tầng (mặc định)
  dry-run                    Recon thật + Action mô phỏng, in kế hoạch
  sweep                      thu hồi lease quá hạn
  stats | events [--events N]| reset [--id X | --state S]
  help

Flags: --config --data --proxies --limit --concurrency --action-concurrency
       --rate --lanes --idle-ms --forever --json --no-seed --no-gen`);
      return;
  }
}

if (require.main === module) {
  main().then(() => setTimeout(() => process.exit(process.exitCode || 0), 30))
    .catch(e => { log.error('fatal', { err: String(e && e.message || e), stack: String(e && e.stack || '').slice(0, 1200) }); setTimeout(() => process.exit(1), 30); });
}

module.exports = { main };
