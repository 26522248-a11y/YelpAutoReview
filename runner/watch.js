'use strict';
const path = require('path');
const { spawn } = require('child_process');
const { ROOT, load } = require('./lib/config');
const { create: createLog } = require('./lib/log');
const { atomicWrite } = require('./lib/fsx');

// A supervisor, not a second scheduler: it re-runs the resumable command and backs off
// when the pool is dead. Task Scheduler / cron only has to start this once.
function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const [k, v] = argv[i].slice(2).split('=');
    out[k] = v !== undefined ? v : (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true);
  }
  return out;
}

const a = args(process.argv.slice(2));
const cfg = load(process.argv.slice(2));
const log = createLog('watch', { dir: cfg.paths.logs });
const intervalMs = Math.max(30, Number(a.interval || 600)) * 1000;
const maxHours = Number(a['max-hours'] || 24);
const source = a.source || path.join(ROOT, 'combo.txt');
const heartbeat = path.join(cfg.paths.data, 'watchdog.json');

let cycles = 0, fails = 0, dead = 0;
const started = Date.now();

function beat(extra) {
  atomicWrite(heartbeat, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), cycles, fails, dead, ...extra }));
}

function oneCycle() {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(__dirname, 'run.js'), 'run', '--source', source, '--resume'], { stdio: 'ignore', cwd: ROOT });
    child.on('exit', code => resolve(code == null ? 1 : code));
    child.on('error', () => resolve(1));
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  while (Date.now() - started < maxHours * 3600000) {
    cycles++;
    const code = await oneCycle();
    // 0 complete, 4 partial (retryable rows), 6 lock (another runner is active)
    if (code === 0) { fails = 0; dead = 0; } else if (code === 6) { /* wait for the other runner */ }
    else { fails++; if (code === 3) dead++; }
    beat({ code });
    log.info('cycle', { cycles, code, fails, dead });
    const wait = dead >= 2 ? Math.max(intervalMs, 30 * 60000) : intervalMs;
    await sleep(wait);
  }
  log.info('watch-done', { cycles });
  process.exit(0);
})();
