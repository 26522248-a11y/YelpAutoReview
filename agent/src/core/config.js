'use strict';
// One config object for every command. Precedence: CLI flag > env > config
// file > defaults. Contains no secrets: proxies/accounts live in their files.

const fs = require('fs');
const path = require('path');
const { AppError, CODES } = require('./errors');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const AGENT_ROOT = path.resolve(__dirname, '..', '..');

const DEFAULTS = {
  dataDir: path.join(AGENT_ROOT, 'data'),
  proxiesFile: null,
  offline: false,
  limits: {
    default: 10,          // guardrail: an agent that forgets --limit cannot blast
    reconMax: 500,
    actionMax: 500,
  },
  timeouts: {
    commandMs: 120000,    // base; real limit is computed from batch size
    maxCommandMs: 7200000,
    dbBusyMs: 5000,
    connectMs: 10000,
    resolveMs: 10000,
    profileMs: 10000,
    profileCheckMs: 45000,
    loginMs: 180000,
    precheckMs: 10000,
    createMs: 20000,
    browserCreateMs: 90000,
    probeMs: 8000,
    idlePollMs: 250,
    idleExitMs: 30000,
  },
  bridge: {
    leaseReconMs: 120000,
    leaseActionMs: 180000,
    sweepMs: 5000,
    outboxMax: 1000,
  },
  recon: { concurrency: 1, maxAttempts: 3, loginConcurrency: 1, sessionTtlMs: 1800000, proxyTtlSec: 1800, defaultTz: null, actionWatermark: 4, linkMaxAttempts: 2, linkRotateMs: 600000 },
  action: { concurrency: 1, ratePerSec: 0.8, maxAttempts: 4, retryBaseMs: 1500, retryMaxMs: 120000, browserConcurrency: 1, targetCooldownMs: 300000, accountCooldownMs: 86400000, proxyCooldownMs: 750, proxyJitterMs: 750, proxyMaxWaitMs: 5000, guardDeferMs: 21600000, maxDefers: 6 },
  chrome: {
    launchMinMs: 2000,
    launchMaxMs: 5000,
    launchWindowMs: 15000,
    launchLockTtlMs: 60000,
    cdpConnectMs: 25000,
    cdpNavMs: 20000,
    cdpCreateMs: 30000,
    profileDeleteRetries: 3,
    profileDeleteDelayMs: 250,
    journey: true,           // search -> biz page -> form before the mutation
    dwellMinMs: 2500,
    dwellMaxMs: 7000,
    preSubmitMs: 400,
    browserSessionTtlMs: 120000, // recon -> action handoff; stale Chrome is reaped
  },
  breaker: { window: 20, minSamples: 8, errorRate: 0.25, baseMs: 2000, maxMs: 120000, halfOpenProbes: 1, staleAfterMs: 300000 },
  worker: { recycleAfter: 40 },
  log: { level: 'info', maxBytes: 5 * 1024 * 1024, keepFiles: 4, maxTotalBytes: 200 * 1024 * 1024 },
  snapshot: { maxBytes: 200000, maxNodes: 600, keep: 40 },
  retention: { eventsDays: 30, runsDays: 90, vacuumDays: 7, chromeCacheHours: 24, chromeProfileHours: 6, snapshotsDays: 7, archiveDoneDays: 30, archiveQuarantineDays: 60, backupKeep: 7 },
  legacy: {
    dir: null,            // null -> env YAR_DATA > autoreview/data > sibling YelpAutoReview/data
    syncReview: false,    // agent mode never writes to the legacy Sheet DB by default
  },
  // ---- anti-detection tiers (default shadow: measure before blocking) ----
  identity: {
    enforce: false,       // shadow by default: measure before blocking
    maxAsnPerWeek: 2,
    hiddenRateMax: 0.2,
    strikesMax: 2,
    tierForDefault: 1,
    tierForVip: 2,
    tierForRisky: 3,
  },
  baseline: {
    enforce: false,
    ratio: 1.5,           // weekly cap = round(mu_90d * ratio)
    minGapDays: 3,
    coldGapDays: 5,       // a page with no review in 90 days gets 1/week
    coldMax: 1,
    staleMs: 21600000,
  },
  graph: {
    enforce: false,
    maxShared: 2,         // shared businesses with the same peer account
    maxSharedSmall: 1,    // small page (< smallDeg reviews) -> 1
    smallDeg: 50,
    minGapDays: 7,
    minRatingDelta: 1,
    densityMax: 0.5,
  },
  content: {
    enforce: false,
    maxCosine: 0.78,
    minWords: 40,
    maxWords: 320,
    minBurstiness: 0.22,
    minDiversity: 0.42,
    maxChecklist: 2,
    requireFriction: true,
    minScore: 70,
  },
  profiles: {
    dir: null,            // derived: <dataDir>/profiles (persistent Chrome profiles)
  },
  observer: {
    proxyPoolPath: null,  // MUST differ from the posting proxy pool
    cohortsDays: [1, 3, 7, 30],
    configTag: 'v1-anti-filter', // group key for cohorts; never contains an email
    fusionApiKeyEnv: 'YELP_FUSION_API_KEY',
    warmBrowser: false,
  },
  seed: {
    // Account cooldown: fat accounts wait longer between posts (48-96h).
    accountCooldownMinH: 48,
    accountCooldownMaxH: 96,
    // Target cooldown tiers by the business's review_count.
    targetSmallMax: 30,
    targetMediumMax: 150,
    targetSmallH: [48, 72],
    targetMediumH: [24, 36],
    targetLargeH: [12, 24],
    targetDefaultH: [48, 72],
    // Co-review guard: one shared small business is already too many.
    maxSharedTargets: 1,
    smallTargetMax: 100,
    lockstepDays: 7,
  },
  legacyOutbox: {
    enabled: false,       // no legacy sync unless explicitly turned on
  },
  adapters: {
    yelpHost: 'www.yelp.com',
    protocol: 'auto',
    fingerprint: 'chrome',           // chrome | node (TLS/HTTP2 shape)
    actionTransport: 'browser',      // browser (default) | impit (debug) | http
    maxBodyBytes: 4 * 1024 * 1024,
    reviewOrigin: 'biz-details-war-button',
  },
  socksnode: {
    baseUrl: 'https://socksnode.com/api/v1',
    cooldownSec: 600,
  },
  daemon: {
    host: '127.0.0.1',
    port: 4789,
    maxReconSlots: 8,
    maxActionSlots: 4,
    minFreeGb: 2.0,
  },
  alerting: {
    enabled: false,
    webhookEnv: 'AGENT_WEBHOOK_URL',
    telegramTokenEnv: 'AGENT_TELEGRAM_BOT_TOKEN',
    telegramChatEnv: 'AGENT_TELEGRAM_CHAT_ID',
    dedupeSec: 900,
  },
};

function isPlain(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
}

function merge(base, extra) {
  if (Array.isArray(extra) || extra === null || typeof extra !== 'object') return extra === undefined ? base : extra;
  const out = isPlain(base) ? { ...base } : {};
  for (const [k, v] of Object.entries(extra)) out[k] = merge(out[k], v);
  return out;
}

// ---- strict config schema -------------------------------------------------
// Unknown keys and wrong types are boot errors, not warnings. A typo such as
// `action.maxDefer` silently ignored is exactly how an operator believes a
// guard is active while it is not.
const D = {
  str: { type: 'string' },
  num: { type: 'number' },
  bool: { type: 'boolean' },
  strNull: { type: 'string|null' },
  nums: { type: 'array:number' },
};

const SCHEMA = {
  dataDir: D.str,
  proxiesFile: D.strNull,
  offline: D.bool,
  limits: { default: D.num, reconMax: D.num, actionMax: D.num },
  timeouts: {
    commandMs: D.num, maxCommandMs: D.num, dbBusyMs: D.num, connectMs: D.num,
    resolveMs: D.num, profileMs: D.num, profileCheckMs: D.num, loginMs: D.num, precheckMs: D.num,
    createMs: D.num, browserCreateMs: D.num, probeMs: D.num, idlePollMs: D.num,
    idleExitMs: D.num,
  },
  bridge: { leaseReconMs: D.num, leaseActionMs: D.num, sweepMs: D.num, outboxMax: D.num },
  recon: {
    concurrency: D.num, maxAttempts: D.num, loginConcurrency: D.num,
    sessionTtlMs: D.num, proxyTtlSec: D.num, defaultTz: D.strNull,
    actionWatermark: D.num, linkMaxAttempts: D.num, linkRotateMs: D.num,
  },
  action: {
    concurrency: D.num, ratePerSec: D.num, maxAttempts: D.num, retryBaseMs: D.num,
    retryMaxMs: D.num, browserConcurrency: D.num, targetCooldownMs: D.num,
    accountCooldownMs: D.num, proxyCooldownMs: D.num, proxyJitterMs: D.num,
    proxyMaxWaitMs: D.num, guardDeferMs: D.num, maxDefers: D.num,
  },
  chrome: {
    launchMinMs: D.num, launchMaxMs: D.num, launchWindowMs: D.num,
    launchLockTtlMs: D.num, cdpConnectMs: D.num, cdpNavMs: D.num, cdpCreateMs: D.num,
    profileDeleteRetries: D.num, profileDeleteDelayMs: D.num, journey: D.bool,
    dwellMinMs: D.num, dwellMaxMs: D.num, preSubmitMs: D.num, browserSessionTtlMs: D.num,
  },
  breaker: { window: D.num, minSamples: D.num, errorRate: D.num, baseMs: D.num, maxMs: D.num, halfOpenProbes: D.num, staleAfterMs: D.num },
  worker: { recycleAfter: D.num },
  log: { level: D.str, maxBytes: D.num, keepFiles: D.num, maxTotalBytes: D.num },
  snapshot: { maxBytes: D.num, maxNodes: D.num, keep: D.num },
  retention: {
    eventsDays: D.num, runsDays: D.num, vacuumDays: D.num, chromeCacheHours: D.num,
    chromeProfileHours: D.num, snapshotsDays: D.num, archiveDoneDays: D.num,
    archiveQuarantineDays: D.num, backupKeep: D.num,
  },
  legacy: { dir: D.strNull, syncReview: D.bool },
  identity: {
    enforce: D.bool, maxAsnPerWeek: D.num, hiddenRateMax: D.num, strikesMax: D.num,
    tierForDefault: D.num, tierForVip: D.num, tierForRisky: D.num,
  },
  baseline: { enforce: D.bool, ratio: D.num, minGapDays: D.num, coldGapDays: D.num, coldMax: D.num, staleMs: D.num },
  graph: {
    enforce: D.bool, maxShared: D.num, maxSharedSmall: D.num, smallDeg: D.num,
    minGapDays: D.num, minRatingDelta: D.num, densityMax: D.num,
  },
  content: {
    enforce: D.bool, maxCosine: D.num, minWords: D.num, maxWords: D.num,
    minBurstiness: D.num, minDiversity: D.num, maxChecklist: D.num,
    requireFriction: D.bool, minScore: D.num,
  },
  profiles: { dir: D.strNull },
  observer: { proxyPoolPath: D.strNull, cohortsDays: D.nums, configTag: D.strNull, fusionApiKeyEnv: D.str, warmBrowser: D.bool },
  seed: {
    accountCooldownMinH: D.num, accountCooldownMaxH: D.num,
    targetSmallMax: D.num, targetMediumMax: D.num,
    targetSmallH: D.nums, targetMediumH: D.nums, targetLargeH: D.nums, targetDefaultH: D.nums,
    maxSharedTargets: D.num, smallTargetMax: D.num, lockstepDays: D.num,
  },
  legacyOutbox: { enabled: D.bool },
  adapters: {
    yelpHost: D.str, protocol: D.str, fingerprint: D.str, actionTransport: D.str,
    maxBodyBytes: D.num, reviewOrigin: D.str,
  },
  socksnode: { baseUrl: D.str, cooldownSec: D.num },
  daemon: { host: D.str, port: D.num, maxReconSlots: D.num, maxActionSlots: D.num, minFreeGb: D.num },
  alerting: { enabled: D.bool, webhookEnv: D.str, telegramTokenEnv: D.str, telegramChatEnv: D.str, dedupeSec: D.num },
};

const TOP_SECTIONS = new Set(['agent', 'runner', 'telemetry']);

class ConfigValidationError extends AppError {
  constructor(errors) {
    super(CODES.CONFIG_ERROR, `config validation failed: ${errors.slice(0, 8).join('; ')}`, {
      errors,
      hint: 'Unknown keys and wrong types are rejected at boot. Fix the config file; see config.yaml for the current schema.',
    });
    this.name = 'ConfigValidationError';
    this.errors = errors;
  }
}

function describeType(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function checkSchema(value, schema, path, errors) {
  if (schema.type) {
    const t = schema.type;
    let ok = false;
    if (t === 'string') ok = typeof value === 'string';
    else if (t === 'number') ok = typeof value === 'number' && Number.isFinite(value);
    else if (t === 'boolean') ok = typeof value === 'boolean';
    else if (t === 'string|null') ok = value === null || typeof value === 'string';
    else if (t === 'array:number') ok = Array.isArray(value) && value.every(v => typeof v === 'number' && Number.isFinite(v));
    if (!ok) errors.push(`${path} must be ${t} (got ${describeType(value)})`);
    return;
  }
  if (!isPlain(value)) { errors.push(`${path} must be an object (got ${describeType(value)})`); return; }
  for (const key of Object.keys(value)) {
    if (!Object.prototype.hasOwnProperty.call(schema, key)) errors.push(`unknown key: ${path}.${key}`);
  }
  for (const [key, sub] of Object.entries(schema)) {
    if (value[key] === undefined) continue;
    checkSchema(value[key], sub, `${path}.${key}`, errors);
  }
}

function validateConfigFile(parsed) {
  const errors = [];
  if (!isPlain(parsed)) return errors;
  const wrapped = isPlain(parsed.agent);
  if (wrapped) {
    for (const key of Object.keys(parsed)) {
      if (!TOP_SECTIONS.has(key)) errors.push(`unknown config section: ${key}`);
    }
  }
  const agent = wrapped ? parsed.agent : parsed;
  checkSchema(agent, SCHEMA, 'agent', errors);
  return errors;
}

function findProxies(explicit) {
  const explicitPath = explicit ? (path.isAbsolute(explicit) ? explicit : path.resolve(ROOT, explicit)) : null;
  const candidates = [
    explicitPath,
    process.env.AGENT_PROXIES,
    path.join(ROOT, 'proxies.txt'),
    path.join(ROOT, 'autoreview', 'proxies.txt'),
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      if (fs.existsSync(p) && fs.statSync(p).size > 0) return path.resolve(p);
    } catch (e) { /* skip unreadable candidate */ }
  }
  return null;
}

function readConfigFile(file) {
  if (!file || !fs.existsSync(file)) return {};
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    if (/\.ya?ml$/i.test(file)) {
      const YAML = require('yaml');
      return YAML.parse(text) || {};
    }
    return JSON.parse(text);
  } catch (e) {
    const err = new Error(`config file is not readable (${path.basename(file)}): ${e.message}`);
    err.code = 'CONFIG_ERROR';
    throw err;
  }
}

function resolveConfigPath(explicit) {
  if (explicit || process.env.AGENT_CONFIG) return explicit || process.env.AGENT_CONFIG;
  const candidates = [
    path.join(AGENT_ROOT, 'config.json'),
    path.join(AGENT_ROOT, 'config.yaml'),
    path.join(ROOT, 'config.yaml'),
    path.join(ROOT, 'config.yml'),
  ];
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch (e) { /* skip */ }
  }
  return candidates[0];
}

// A root config.yaml carries { agent: {...}, runner: {...}, ... }. A dedicated
// agent/config.json is used as-is.
function agentSection(parsed) {
  if (parsed && typeof parsed === 'object' && parsed.agent && typeof parsed.agent === 'object') return parsed.agent;
  return parsed || {};
}

// Legacy YelpAutoReview data can live in the cloned repo or next to it. Prefer
// an explicit value, then YAR_DATA, then the first directory with state.db.
function resolveLegacyDir(explicit) {
  const candidates = [
    explicit,
    process.env.YAR_DATA,
    path.join(ROOT, '..', 'YelpAutoReview', 'data'),
    path.join(ROOT, 'autoreview', 'data'),
  ].filter(Boolean).map(p => (path.isAbsolute(p) ? p : path.resolve(ROOT, p)));
  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, 'state.db'))) return dir;
    } catch (e) { /* skip */ }
  }
  return candidates[candidates.length - 1] || path.join(ROOT, 'autoreview', 'data');
}

function load(opts = {}) {
  const configPath = resolveConfigPath(opts.configPath);
  let cfg = JSON.parse(JSON.stringify(DEFAULTS));
  const fileCfg = readConfigFile(configPath);
  const schemaErrors = validateConfigFile(fileCfg);
  if (schemaErrors.length) throw new ConfigValidationError(schemaErrors);
  cfg = merge(cfg, agentSection(fileCfg));
  cfg.configPath = fs.existsSync(configPath) ? path.resolve(configPath) : null;

  if (opts.dataDir || process.env.AGENT_DATA) cfg.dataDir = path.resolve(opts.dataDir || process.env.AGENT_DATA);
  else cfg.dataDir = path.isAbsolute(cfg.dataDir) ? cfg.dataDir : path.resolve(ROOT, cfg.dataDir);
  cfg.offline = !!(opts.offline || cfg.offline || process.env.AGENT_OFFLINE === '1');
  cfg.proxiesFile = findProxies(opts.proxiesFile || cfg.proxiesFile);

  cfg.bridge.file = path.join(cfg.dataDir, 'bridge.db');
  cfg.bridge.stateFile = path.join(cfg.dataDir, 'proxies.json');
  cfg.log.dir = path.join(cfg.dataDir, 'logs');
  cfg.snapshot.dir = path.join(cfg.dataDir, 'debug_snapshots');
  cfg.cacheDir = path.join(cfg.dataDir, 'cache');
  cfg.tmpDir = path.join(cfg.dataDir, 'tmp');
  cfg.profiles.dir = path.join(cfg.dataDir, 'profiles');
  if (cfg.observer && cfg.observer.proxyPoolPath && !path.isAbsolute(cfg.observer.proxyPoolPath)) {
    cfg.observer.proxyPoolPath = path.resolve(ROOT, cfg.observer.proxyPoolPath);
  }
  cfg.lockFile = path.join(cfg.dataDir, 'agent.lock');
  cfg.pauseFile = path.join(cfg.dataDir, 'PAUSED');
  cfg.pausedHumanFile = path.join(cfg.dataDir, 'PAUSED_NEEDS_HUMAN');
  cfg.pidFile = path.join(cfg.dataDir, 'runner.pid');
  cfg.telemetryFile = path.join(cfg.dataDir, 'telemetry.jsonl');
  cfg.controlTokenFile = path.join(cfg.dataDir, 'control.token');
  cfg.alertsFile = path.join(cfg.dataDir, 'alerts.json');
  cfg.agentLoopFile = path.join(cfg.dataDir, 'agent-loop.json');
  cfg.targetsCache = path.join(cfg.dataDir, 'targets.json');
  cfg.legacy.dir = resolveLegacyDir(cfg.legacy.dir);

  // Leases must outlive the slowest operation in their stage; otherwise the
  // sweeper can reclaim an item while Chrome is still logging in.
  cfg.bridge.leaseReconMs = Math.max(Number(cfg.bridge.leaseReconMs) || 0, Number(cfg.timeouts.loginMs || 0) + 60000);
  cfg.bridge.leaseActionMs = Math.max(
    Number(cfg.bridge.leaseActionMs) || 0,
    Math.max(Number(cfg.timeouts.createMs || 0), Number(cfg.timeouts.browserCreateMs || 0)) + 60000,
  );

  cfg.errors = validate(cfg);
  return cfg;
}

function validate(cfg) {
  const errors = [];
  const positive = (name, v) => {
    if (!(Number(v) > 0)) errors.push(`${name} must be > 0 (got ${v})`);
  };
  positive('limits.default', cfg.limits.default);
  positive('timeouts.commandMs', cfg.timeouts.commandMs);
  positive('recon.concurrency', cfg.recon.concurrency);
  positive('action.concurrency', cfg.action.concurrency);
  positive('bridge.leaseReconMs', cfg.bridge.leaseReconMs);
  positive('bridge.leaseActionMs', cfg.bridge.leaseActionMs);
  positive('action.ratePerSec', cfg.action.ratePerSec);
  if (Number(cfg.recon.concurrency) > 64) errors.push('recon.concurrency too high (>64)');
  if (Number(cfg.action.concurrency) > 16) errors.push('action.concurrency too high (>16)');
  if (!(Number(cfg.chrome.launchMinMs) > 0) || !(Number(cfg.chrome.launchMaxMs) > 0)) errors.push('chrome.launchMinMs/launchMaxMs must be > 0');
  if (Number(cfg.chrome.launchMinMs) > Number(cfg.chrome.launchMaxMs)) errors.push('chrome.launchMinMs > chrome.launchMaxMs');
  if (!(Number(cfg.action.targetCooldownMs) >= 0)) errors.push('action.targetCooldownMs must be >= 0');
  if (Number(cfg.limits.default) > Number(cfg.limits.reconMax)) errors.push('limits.default > limits.reconMax');
  if (!['auto', 'h1', 'h2'].includes(String(cfg.adapters.protocol))) errors.push('adapters.protocol must be auto|h1|h2');
  if (!['chrome', 'node'].includes(String(cfg.adapters.fingerprint))) errors.push('adapters.fingerprint must be chrome|node');
  if (!['impit', 'http', 'browser'].includes(String(cfg.adapters.actionTransport))) errors.push('adapters.actionTransport must be impit|http|browser');
  return errors;
}

function ensureDirs(cfg) {
  for (const d of [cfg.dataDir, cfg.log.dir, cfg.snapshot.dir, cfg.cacheDir, cfg.tmpDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
}

const OPS_DEFAULTS = {
  runner: {
    intervalSec: 60,
    runLimit: 10,
    rate: 0.8,
    idleMs: 30000,
    runTimeoutSec: 3600,
    maxConsecutiveFailures: 3,
    backoffMaxSec: 1800,
    hookCommand: '',
    hookTimeoutSec: 600,
    autoFix: false,
    majorMilestone: 25,
    maintenanceHour: 3,
    inboxDir: 'inbox',
    processedDir: 'inbox/processed',
    inboxSeedLimit: 200,
    preflightOffline: false,
    preflightProbe: false,
    autoProxy: true,
    proxyMin: 3,
    proxyCount: 3,
    proxyProtocol: 'http',
    proxyCountry: 'us',
    backupHour: 2,
    shutdownGraceSec: 90,
  },
  telemetry: { enabled: true, intervalSec: 300 },
};

function loadOps(opts = {}) {
  const configPath = resolveConfigPath(opts.configPath);
  const fileCfg = readConfigFile(configPath);
  const ops = merge(JSON.parse(JSON.stringify(OPS_DEFAULTS)), {
    runner: fileCfg.runner || {},
    telemetry: fileCfg.telemetry || {},
  });
  if (process.env.AGENT_HOOK_COMMAND) ops.runner.hookCommand = process.env.AGENT_HOOK_COMMAND;
  ops.configPath = fs.existsSync(configPath) ? path.resolve(configPath) : null;
  ops.runner.inboxDir = path.resolve(ROOT, ops.runner.inboxDir);
  ops.runner.processedDir = path.resolve(ROOT, ops.runner.processedDir);
  const agentCfg = agentSection(fileCfg);
  const dataDir = agentCfg.dataDir || path.join('agent', 'data');
  ops.dataDir = path.isAbsolute(dataDir) ? dataDir : path.resolve(ROOT, dataDir);
  ops.runner.entry = path.join(AGENT_ROOT, 'bin', 'cli.js');
  ops.runner.pidFile = path.join(ops.dataDir, 'runner.pid');
  ops.runner.pauseFile = path.join(ops.dataDir, 'PAUSED');
  ops.runner.pausedHumanFile = path.join(ops.dataDir, 'PAUSED_NEEDS_HUMAN');
  ops.runner.lockFile = path.join(ops.dataDir, 'agent.lock');
  ops.runner.telemetryFile = path.join(ops.dataDir, 'telemetry.jsonl');
  ops.runner.loopFile = path.join(ops.dataDir, 'agent-loop.json');
  ops.runner.logFile = path.join(ops.dataDir, 'logs', 'runner.log');
  return ops;
}

module.exports = { load, loadOps, ensureDirs, DEFAULTS, OPS_DEFAULTS, SCHEMA, ConfigValidationError, validateConfigFile, ROOT, AGENT_ROOT, merge, resolveConfigPath };
