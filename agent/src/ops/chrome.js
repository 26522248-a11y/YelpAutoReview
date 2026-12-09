'use strict';
// Orphan Chrome reaper. Personal Chrome must never be touched, so a candidate
// must satisfy ALL of:
//   1. chrome.exe / chrome process
//   2. --user-data-dir=<agent-data>/tmp/yfarm-* (or legacy %TEMP%/yfarm-*)
//   3. --proxy-server=http://127.0.0.1:<port>  (login-farm relay)
//   4. --remote-debugging-port=<port>
// Only then is the process tree killed.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { now, sleep, atomicWrite } = require('../core/util');
const { killTree } = require('./util');

const PROFILE_RE = /^(yfarm-|agent-chrome-)/;

function listProcesses() {
  if (process.platform === 'win32') {
    const ps = [
      '-NoProfile', '-NonInteractive', '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress",
    ];
    const r = spawnSync('powershell.exe', ps, { encoding: 'utf8', windowsHide: true, timeout: 20000, maxBuffer: 16 * 1024 * 1024 });
    if (r.status !== 0 || !r.stdout) return [];
    const text = String(r.stdout).replace(/^\uFEFF/, '').trim();
    if (!text) return [];
    let rows;
    try { rows = JSON.parse(text); } catch (e) { return []; }
    if (!Array.isArray(rows)) rows = [rows];
    return rows.map(x => ({ pid: Number(x.ProcessId), cmd: String(x.CommandLine || '') })).filter(x => x.pid > 0);
  }
  const r = spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8', timeout: 15000, maxBuffer: 16 * 1024 * 1024 });
  if (r.status !== 0 || !r.stdout) return [];
  return String(r.stdout).split(/\r?\n/).map(line => {
    const m = line.trim().match(/^(\d+)\s+(.*)$/);
    return m ? { pid: Number(m[1]), cmd: m[2] } : null;
  }).filter(x => x && /(chrome|chromium)/i.test(x.cmd));
}

function userDataDirOf(cmd) {
  const m = String(cmd).match(/--user-data-dir=(?:"([^"]+)"|(\S+))/);
  return m ? (m[1] || m[2]) : null;
}

function isInside(root, target) {
  try {
    const rel = path.relative(path.resolve(root), path.resolve(target));
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch (e) {
    return false;
  }
}

function isAgentChrome(proc, roots) {
  const udd = userDataDirOf(proc.cmd);
  if (!udd) return false;
  const base = path.basename(udd);
  if (!PROFILE_RE.test(base)) return false;
  const owned = (roots.own || []).some(root => isInside(root, udd));
  const legacy = (roots.legacy || []).some(root => isInside(root, udd));
  if (!owned && !legacy) return false;
  if (!/--proxy-server=http:\/\/127\.0\.0\.1:\d+/i.test(proc.cmd)) return false;
  if (!/--remote-debugging-port=\d+/.test(proc.cmd)) return false;
  return true;
}

function killOrphanChromes(opts = {}) {
  const roots = {
    own: (opts.ownRoots || [opts.ownRoot]).filter(Boolean),
    legacy: (opts.legacyRoots || [os.tmpdir()]).filter(Boolean),
  };
  const killed = [];
  const seen = new Set();
  for (const proc of listProcesses()) {
    if (seen.has(proc.pid)) continue;
    if (!isAgentChrome(proc, roots)) continue;
    seen.add(proc.pid);
    const ok = killTree(proc.pid, { graceMs: 0 });
    killed.push({ pid: proc.pid, killed: ok, profile: userDataDirOf(proc.cmd) });
  }
  if (opts.log && killed.length) opts.log.warn('chrome_orphans_killed', { count: killed.length, pids: killed.map(x => x.pid).slice(0, 20) });
  return killed;
}

function pruneProfiles(opts = {}) {
  const maxAgeHours = Math.max(1, Number(opts.maxAgeHours || 24));
  const cutoff = now() - maxAgeHours * 3600e3;
  const roots = [opts.ownRoot, opts.legacyRoot].filter(Boolean);
  const removed = [];
  for (const root of roots) {
    let names = [];
    try { names = fs.readdirSync(root); } catch (e) { continue; }
    for (const name of names) {
      if (!PROFILE_RE.test(name)) continue;
      const dir = path.join(root, name);
      try {
        const st = fs.statSync(dir);
        if (!st.isDirectory() || st.mtimeMs > cutoff) continue;
        fs.rmSync(dir, { recursive: true, force: true });
        removed.push(dir);
      } catch (e) { /* locked by a live Chrome; next run */ }
    }
  }
  if (opts.log && removed.length) opts.log.info('chrome_profiles_pruned', { count: removed.length });
  return removed;
}

let launchChain = Promise.resolve();

async function acquireFileLock(file, ttlMs) {
  const start = now();
  for (;;) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.openSync(file, 'wx');
      return () => { try { fs.unlinkSync(file); } catch (e) {} };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const st = fs.statSync(file);
        if (now() - st.mtimeMs > Math.max(5000, Number(ttlMs) || 60000)) {
          fs.unlinkSync(file);
          continue;
        }
      } catch (x) { /* lock vanished; retry */ }
      if (now() - start > 15000) return () => {};
      await sleep(75);
    }
  }
}

// Serialize launches across workers/processes and add a random stagger when a
// previous Chrome started recently. Keeps Windows from spawning N browsers at
// the same instant.
async function launchStagger(opts = {}) {
  const cfg = opts.cfg || {};
  const c = cfg.chrome || {};
  const prev = launchChain;
  let releaseChain;
  launchChain = new Promise(resolve => { releaseChain = resolve; });
  await prev;
  let releaseLock = () => {};
  try {
    const stateFile = path.join(cfg.dataDir, 'chrome-launch.json');
    releaseLock = await acquireFileLock(`${stateFile}.lock`, c.launchLockTtlMs);
    let last = 0;
    try { last = Number(JSON.parse(fs.readFileSync(stateFile, 'utf8')).lastLaunchAt || 0); } catch (e) { last = 0; }
    const windowMs = Math.max(0, Number(c.launchWindowMs || 15000));
    const min = Math.max(0, Number(c.launchMinMs || 2000));
    const max = Math.max(min, Number(c.launchMaxMs || 5000));
    let delay = 0;
    if (last && now() - last < windowMs) delay = min + Math.floor(Math.random() * (max - min + 1));
    if (delay > 0) {
      if (opts.log) opts.log.info('chrome_launch_stagger', { delayMs: delay });
      await sleep(delay);
    }
    atomicWrite(stateFile, JSON.stringify({ lastLaunchAt: now() }, null, 1) + '\n');
    return { delayMs: delay };
  } finally {
    releaseLock();
    releaseChain();
  }
}

function profileDirOfChild(child) {
  const args = (child && (child.spawnargs || child.spawnArgs)) || [];
  for (const a of args) {
    if (typeof a === 'string' && a.startsWith('--user-data-dir=')) {
      return a.slice('--user-data-dir='.length).replace(/^"|"$/g, '');
    }
  }
  return null;
}

async function removeProfileDir(dir, opts = {}) {
  if (!dir) return false;
  if (!PROFILE_RE.test(path.basename(dir))) return false;
  const retries = Math.max(1, Number(opts.retries || 3));
  const delay = Math.max(50, Number(opts.delayMs || 250));
  for (let i = 1; i <= retries; i++) {
    try {
      if (!fs.existsSync(dir)) return true;
      fs.rmSync(dir, { recursive: true, force: true });
      if (!fs.existsSync(dir)) return true;
    } catch (e) { /* Windows may still hold a file */ }
    if (i < retries) await sleep(delay);
  }
  if (opts.log) opts.log.warn('profile_delete_failed', { dir, retries });
  return !fs.existsSync(dir);
}

function killBrowserTree(pid) {
  if (!pid) return false;
  return killTree(pid, { graceMs: 0 });
}

function isCdpDisconnectError(e) {
  return /Target closed|Execution context was destroyed|Session closed|Protocol error|WebSocket is not open|Browser closed|Inspected target navigated/i
    .test(String((e && e.message) || e || ''));
}

async function closeBrowserAndProfile(browser, opts = {}) {
  const pid = browser && browser.chrome && browser.chrome.pid;
  if (pid) killBrowserTree(pid);
  try { if (browser && typeof browser.close === 'function') browser.close(); } catch (e) { /* already closed */ }
  const dir = opts.dir || profileDirOfChild(browser && browser.chrome);
  // Persistent profiles survive the session on purpose; only throwaway farm
  // profiles are deleted.
  if (dir && !opts.keep) await removeProfileDir(dir, opts);
  return dir;
}

module.exports = {
  killOrphanChromes, pruneProfiles, listProcesses, isAgentChrome, userDataDirOf,
  launchStagger, profileDirOfChild, removeProfileDir, closeBrowserAndProfile,
  killBrowserTree, isCdpDisconnectError,
};
