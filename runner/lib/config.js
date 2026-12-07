'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { canonical, sha256 } = require('./fsx');

const ROOT = path.resolve(__dirname, '..', '..');
const DEFAULTS = require(path.join(ROOT, 'config.example.json'));

function expand(p) {
  if (typeof p !== 'string') return p;
  return p
    .replace(/^~(?=$|[\\/])/, os.homedir())
    .replace(/%TEMP%/gi, os.tmpdir())
    .replace(/\$TMP(?=$|[\\/])/gi, os.tmpdir());
}

function isPlain(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }

// Strict merge: unknown keys and type drift are errors, not silent defaults.
function merge(defaults, user, prefix) {
  const out = {};
  for (const key of Object.keys(defaults)) {
    const d = defaults[key];
    const u = isPlain(user) ? user[key] : undefined;
    const at = prefix ? `${prefix}.${key}` : key;
    if (u === undefined) { out[key] = isPlain(d) ? merge(d, {}, at) : d; continue; }
    if (isPlain(d)) {
      if (!isPlain(u)) throw new Error(`config: ${at} must be an object`);
      out[key] = merge(d, u, at);
    } else if (Array.isArray(d)) {
      if (!Array.isArray(u)) throw new Error(`config: ${at} must be an array`);
      out[key] = u.slice();
    } else {
      if (typeof u !== typeof d) throw new Error(`config: ${at} must be ${typeof d}, got ${typeof u}`);
      out[key] = u;
    }
  }
  if (isPlain(user)) {
    for (const key of Object.keys(user)) {
      if (!(key in defaults)) throw new Error(`config: unknown key ${prefix ? `${prefix}.${key}` : key}`);
    }
  }
  return out;
}

function range(cfg, at, min, max) {
  const v = at.split('.').reduce((o, k) => o[k], cfg);
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
    throw new Error(`config: ${at} must be a number in [${min}, ${max}], got ${v}`);
  }
}

function validate(cfg, opts) {
  if (cfg.schema !== 1) throw new Error(`config: schema must be 1, got ${cfg.schema}`);
  range(cfg, 'worker.workers', 1, 8);
  range(cfg, 'worker.chunk', 1, 5000);
  range(cfg, 'worker.budget', 1, 10000);
  range(cfg, 'worker.reloadEvery', 0, 10000);
  range(cfg, 'worker.maxChunkMinutes', 1, 240);
  range(cfg, 'proxy.port', 1, 65535);
  range(cfg, 'proxy.gateAttempts', 1, 100);
  range(cfg, 'retry.maxAttempts', 1, 20);
  range(cfg, 'retry.unableAttempts', 1, 10);
  range(cfg, 'retry.routeAttempts', 0, 10);
  range(cfg, 'gates.link', 1, 100);
  range(cfg, 'gates.window', 1, 200);
  range(cfg, 'slo.maxDeadChunks', 0, 100);
  range(cfg, 'retention.runsDays', 0, 3650);
  if (!opts || opts.requireProxy !== false) {
    const pf = path.resolve(ROOT, expand(cfg.paths.proxies));
    cfg.paths.proxies = pf;
  }
  cfg.paths.runs = path.resolve(ROOT, expand(cfg.paths.runs));
  cfg.paths.data = path.resolve(ROOT, expand(cfg.paths.data));
  cfg.paths.logs = path.resolve(ROOT, expand(cfg.paths.logs));
  cfg.paths.sources = path.resolve(ROOT, expand(cfg.paths.sources));
  cfg.paths.cache = path.resolve(ROOT, expand(cfg.paths.cache));
  return cfg;
}

function deepFreeze(o) {
  for (const k of Object.keys(o)) if (isPlain(o[k])) deepFreeze(o[k]);
  return Object.freeze(o);
}

function load(argv = []) {
  const fileArg = argv.find((a, i) => argv[i - 1] === '--config');
  const file = path.resolve(ROOT, fileArg || process.env.YELP_CONFIG || 'config.json');
  let user = {};
  if (fs.existsSync(file)) user = JSON.parse(fs.readFileSync(file, 'utf8'));

  // Secrets and machine-specific values may come from the environment only.
  if (process.env.CHROME) user.chrome = Object.assign({}, user.chrome, { path: process.env.CHROME });
  if (process.env.PROXIES_FILE) user.paths = Object.assign({}, user.paths, { proxies: process.env.PROXIES_FILE });
  if (process.env.PU_BASE && !fs.existsSync(path.resolve(ROOT, expand((user.paths || {}).proxies || DEFAULTS.paths.proxies)))) {
    user.paths = Object.assign({}, user.paths, { proxies: process.env.PU_FILE || DEFAULTS.paths.proxies });
  }

  const merged = merge(DEFAULTS, user, '');
  // Hash the declared config (pre path-resolution) so two machines can compare.
  const hash = sha256(canonical(merged)).slice(0, 16);
  const cfg = validate(merged);
  cfg._file = file;
  cfg._hash = hash;
  return deepFreeze(cfg);
}

function get(cfg, dotted, fallback) {
  const v = dotted.split('.').reduce((o, k) => (o == null ? o : o[k]), cfg);
  return v === undefined ? fallback : v;
}

module.exports = { ROOT, DEFAULTS, load, get };
