'use strict';
// Cấu hình duy nhất cho 2 tầng. Ưu tiên: CLI --config > stage/config.json > defaults.
// Không có secret trong config: proxy/account đọc từ file/DB hiện có.
const fs = require('fs'), path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');

const DEFAULTS = {
  dataDir: path.join(ROOT, 'stage', 'data'),
  proxiesFile: null,                    // null -> tự tìm root/proxies.txt hoặc autoreview/proxies.txt
  bridge: {
    leaseReconMs: 120000,               // 2 phút: recon phải xong/nhả lease
    leaseActionMs: 180000,              // 3 phút: action (tạo review) có thể chậm hơn
    sweepMs: 5000,
    busyTimeoutMs: 5000,
  },
  recon: {
    concurrency: 12,
    maxAttempts: 3,
    profileTimeoutMs: 8000,
    loginTimeoutMs: 180000,
    loginConcurrency: 1,
    lanes: 2,
    proxyTtlSec: 1800,
    sessionTtlMs: 1800000,              // session context sống 30 phút
  },
  action: {
    concurrency: 3,
    ratePerSec: 0.8,
    maxAttempts: 4,
    createTimeoutMs: 15000,
    precheckTimeoutMs: 8000,
    retryBaseMs: 1500,
    retryMaxMs: 120000,
  },
  breaker: {
    window: 20,
    minSamples: 8,
    errorRate: 0.25,
    baseMs: 2000,
    maxMs: 120000,
    halfOpenProbes: 1,
  },
  worker: {
    recycleAfter: 40,                   // tái tạo worker sau N tác vụ (chống leak RAM)
    idlePollMs: 400,
    idleExitMs: 45000,                  // run: thoát khi 2 tầng rảnh đủ lâu
  },
  legacy: {
    syncReview: true,                   // ghi review/queue vào DB YelpAutoReview để Sheet vẫn thấy
  },
  log: { level: 'info', maxBytes: 5 * 1024 * 1024, keepDays: 14 },
  snapshot: { maxBytes: 200000, dir: null }, // null -> <dataDir>/debug_snapshots
};

function merge(a, b) {
  if (Array.isArray(b) || b === null || typeof b !== 'object') return b === undefined ? a : b;
  const out = { ...(a || {}) };
  for (const [k, v] of Object.entries(b)) out[k] = merge(out[k], v);
  return out;
}

function findProxies(explicit) {
  const cands = [explicit, process.env.PROXIES_FILE,
    path.join(ROOT, 'proxies.txt'), path.join(ROOT, 'autoreview', 'proxies.txt'),
    path.join(ROOT, 'examples', 'proxies.sample.txt')].filter(Boolean);
  for (const p of cands) { try { if (fs.existsSync(p) && fs.readFileSync(p, 'utf8').trim()) return p; } catch (e) {} }
  return null;
}

function load(opts = {}) {
  let cfg = JSON.parse(JSON.stringify(DEFAULTS));
  const cfgFile = opts.configPath || process.env.STAGE_CONFIG || path.join(ROOT, 'stage', 'config.json');
  if (fs.existsSync(cfgFile)) {
    try { cfg = merge(cfg, JSON.parse(fs.readFileSync(cfgFile, 'utf8'))); }
    catch (e) { throw new Error('config không đọc được: ' + cfgFile + ' — ' + e.message); }
  }
  if (opts.dataDir || process.env.STAGE_DATA) cfg.dataDir = path.resolve(opts.dataDir || process.env.STAGE_DATA);
  else cfg.dataDir = path.resolve(cfg.dataDir);
  cfg.proxiesFile = findProxies(opts.proxiesFile || cfg.proxiesFile);
  cfg.snapshot.dir = cfg.snapshot.dir ? path.resolve(cfg.snapshot.dir) : path.join(cfg.dataDir, 'debug_snapshots');
  cfg.bridge.file = path.join(cfg.dataDir, 'bridge.db');
  cfg.log.dir = path.join(cfg.dataDir, 'logs');

  const errors = [];
  for (const [k, v] of Object.entries({
    'recon.concurrency': cfg.recon.concurrency,
    'action.concurrency': cfg.action.concurrency,
    'bridge.leaseReconMs': cfg.bridge.leaseReconMs,
    'bridge.leaseActionMs': cfg.bridge.leaseActionMs,
    'action.ratePerSec': cfg.action.ratePerSec,
  })) { if (!(Number(v) > 0)) errors.push(k + ' phải > 0'); }
  if (Number(cfg.recon.concurrency) > 64) errors.push('recon.concurrency quá cao (>64)');
  if (!cfg.proxiesFile) errors.push('không tìm thấy proxies.txt (đặt root/proxies.txt hoặc --proxies)');
  cfg.errors = errors;
  return cfg;
}

module.exports = { load, DEFAULTS, ROOT };
