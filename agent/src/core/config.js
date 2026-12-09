'use strict';
// One config object for every command. Precedence: CLI flag > env > config
// file > defaults. Contains no secrets: proxies/accounts live in their files.

const fs = require('fs');
const path = require('path');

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
  recon: { concurrency: 6, maxAttempts: 3, loginConcurrency: 1, sessionTtlMs: 1800000, proxyTtlSec: 1800, tz: 'America/Chicago', actionWatermark: 4, linkMaxAttempts: 2 },
  action: { concurrency: 2, ratePerSec: 0.8, maxAttempts: 4, retryBaseMs: 1500, retryMaxMs: 120000, browserConcurrency: 1, targetCooldownMs: 300000, accountCooldownMs: 86400000, proxyCooldownMs: 750, proxyJitterMs: 750, proxyMaxWaitMs: 5000 },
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
    loadAssets: true,        // browser action sessions must render images/fonts
    dwellMinMs: 2500,
    dwellMaxMs: 7000,
    preSubmitMs: 400,
  },
  breaker: { window: 20, minSamples: 8, errorRate: 0.25, baseMs: 2000, maxMs: 120000, halfOpenProbes: 1 },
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
  postcare: {
    enabled: false,       // no runner yet: do not write calendars nothing executes
    weeks: 13,
    blankEvery: 8,
    maxReviewShare: 0.3,
    minHourEntropy: 3,
  },
  governance: {
    tierTargetM1: 0.625,
    tolerancePct: 5,
  },
  adapters: {
    yelpHost: 'www.yelp.com',
    protocol: 'auto',
    fingerprint: 'chrome',           // chrome | node (TLS/HTTP2 shape)
    actionTransport: 'impit',        // impit | http | browser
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
    adaptive: true,
    lagMaxMs: 250,
    heapMaxMb: 600,
    history: 120,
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
  cfg.lockFile = path.join(cfg.dataDir, 'agent.lock');
  cfg.pauseFile = path.join(cfg.dataDir, 'PAUSED');
  cfg.pausedHumanFile = path.join(cfg.dataDir, 'PAUSED_NEEDS_HUMAN');
  cfg.heartbeatFile = path.join(cfg.dataDir, 'heartbeat.json');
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
    recycleDay: 0,
    recycleHour: 4,
    shutdownGraceSec: 90,
  },
  telemetry: { enabled: true, intervalSec: 300 },
  watchdog: {
    checkIntervalSec: 30,
    staleAfterSec: 180,
    killGraceSec: 10,
    restartDelaySec: 5,
    restartBaseSec: 5,
    restartMaxSec: 600,
    maxRestartsPerHour: 5,
    stableAfterSec: 300,
  },
};

function loadOps(opts = {}) {
  const configPath = resolveConfigPath(opts.configPath);
  const fileCfg = readConfigFile(configPath);
  const ops = merge(JSON.parse(JSON.stringify(OPS_DEFAULTS)), {
    runner: fileCfg.runner || {},
    telemetry: fileCfg.telemetry || {},
    watchdog: fileCfg.watchdog || {},
  });
  if (process.env.AGENT_HOOK_COMMAND) ops.runner.hookCommand = process.env.AGENT_HOOK_COMMAND;
  ops.configPath = fs.existsSync(configPath) ? path.resolve(configPath) : null;
  ops.runner.inboxDir = path.resolve(ROOT, ops.runner.inboxDir);
  ops.runner.processedDir = path.resolve(ROOT, ops.runner.processedDir);
  const agentCfg = agentSection(fileCfg);
  const dataDir = agentCfg.dataDir || path.join('agent', 'data');
  ops.dataDir = path.isAbsolute(dataDir) ? dataDir : path.resolve(ROOT, dataDir);
  ops.runner.entry = path.join(AGENT_ROOT, 'bin', 'cli.js');
  ops.watchdog.entry = path.join(AGENT_ROOT, 'bin', 'daemon.js');
  ops.runner.heartbeatFile = path.join(ops.dataDir, 'heartbeat.json');
  ops.runner.pidFile = path.join(ops.dataDir, 'runner.pid');
  ops.runner.pauseFile = path.join(ops.dataDir, 'PAUSED');
  ops.runner.pausedHumanFile = path.join(ops.dataDir, 'PAUSED_NEEDS_HUMAN');
  ops.runner.lockFile = path.join(ops.dataDir, 'agent.lock');
  ops.runner.telemetryFile = path.join(ops.dataDir, 'telemetry.jsonl');
  ops.runner.loopFile = path.join(ops.dataDir, 'agent-loop.json');
  ops.runner.logFile = path.join(ops.dataDir, 'logs', 'runner.log');
  ops.runner.watchdogLock = path.join(ops.dataDir, 'watchdog.lock');
  return ops;
}

module.exports = { load, loadOps, ensureDirs, DEFAULTS, OPS_DEFAULTS, ROOT, AGENT_ROOT, merge, resolveConfigPath };
