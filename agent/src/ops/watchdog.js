'use strict';
// Out-of-process watchdog. The runner must never be trusted to detect its own
// hang: this process checks the heartbeat, kills the full process tree (Chrome
// included), releases a stale agent lock and restarts the runner.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { loadOps, ROOT } = require('../core/config');
const { RunLock, readLock, isStale } = require('../core/lock');
const { now, pidAlive, parseJson } = require('../core/util');
const U = require('./util');

class Watchdog {
  constructor(opts = {}) {
    this.ops = opts.ops;
    this.once = !!opts.once;
    this.stopping = false;
    this.lock = null;
    this.stateFile = path.join(this.ops.dataDir, 'watchdog-state.json');
    this.restarts = [];
    this.flapCount = 0;
    this.lastSpawnAt = 0;
    this.suppressUntil = 0;
    this._loadState();
  }

  _loadState() {
    const s = U.readJson(this.stateFile, {}) || {};
    this.restarts = Array.isArray(s.restarts) ? s.restarts : [];
    this.flapCount = Number(s.flapCount || 0);
    this.lastSpawnAt = Number(s.lastSpawnAt || 0);
    this.suppressUntil = Number(s.suppressUntil || 0);
  }

  _saveState() {
    U.writeJson(this.stateFile, {
      restarts: this.restarts.slice(-100),
      flapCount: this.flapCount,
      lastSpawnAt: this.lastSpawnAt,
      suppressUntil: this.suppressUntil,
    });
  }

  _log(event, data) {
    U.log(path.join(this.ops.dataDir, 'logs', 'watchdog.log'), event, data);
  }

  _heartbeat() {
    U.writeJson(path.join(this.ops.dataDir, 'watchdog.json'), {
      ts: now(),
      at: new Date().toISOString(),
      pid: process.pid,
      restartsLastHour: this.restarts.filter(t => now() - t < 3600e3).length,
    });
  }

  _age() {
    try {
      const hb = parseJson(fs.readFileSync(this.ops.runner.heartbeatFile, 'utf8'), null);
      if (hb && Number(hb.ts)) return Math.max(0, now() - Number(hb.ts));
    } catch (e) { /* no heartbeat yet */ }
    try {
      return Math.max(0, now() - fs.statSync(this.ops.runner.pidFile).mtimeMs);
    } catch (e) {
      return Number.MAX_SAFE_INTEGER;
    }
  }

  _releaseStaleAgentLock() {
    const lock = readLock(this.ops.runner.lockFile);
    if (!lock) return false;
    if (isStale(lock)) {
      try { fs.unlinkSync(this.ops.runner.lockFile); this._log('stale_lock_removed', { lock }); return true; }
      catch (e) { return false; }
    }
    return false;
  }

  _canRestart() {
    this.restarts = this.restarts.filter(t => now() - t < 3600e3);
    if (now() < this.suppressUntil) return false;
    if (this.restarts.length < Math.max(1, Number(this.ops.watchdog.maxRestartsPerHour || 5))) return true;
    this.suppressUntil = now() + 30 * 60e3;
    this._saveState();
    return false;
  }

  _restartDelayMs() {
    const base = Math.max(1, Number(this.ops.watchdog.restartBaseSec || 5));
    const max = Math.max(base, Number(this.ops.watchdog.restartMaxSec || 600));
    // Flapping = previous child died before it could stay healthy.
    const stableMs = Math.max(10, Number(this.ops.watchdog.stableAfterSec || 300)) * 1000;
    if (this.lastSpawnAt && now() - this.lastSpawnAt < stableMs) this.flapCount++;
    else this.flapCount = 0;
    const delay = Math.min(max, base * Math.pow(2, Math.min(10, this.flapCount)));
    this._saveState();
    return Math.round((delay * (0.85 + Math.random() * 0.3)) * 1000);
  }

  _spawnRunner() {
    this.restarts.push(now());
    this.lastSpawnAt = now();
    this._saveState();
    this._releaseStaleAgentLock();
    try { fs.unlinkSync(this.ops.runner.pidFile); } catch (e) { /* not present */ }
    const child = spawn(process.execPath, [this.ops.watchdog.entry || path.join(__dirname, '..', '..', 'bin', 'daemon.js')], {
      cwd: ROOT,
      env: { ...process.env, AGENT_SUPERVISED: '1' },
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    this._log('runner_spawned', { pid: child.pid, restartsPerHour: this.restarts.length, flapCount: this.flapCount });
    return child.pid;
  }

  _heartbeatState() {
    try {
      const hb = parseJson(fs.readFileSync(this.ops.runner.heartbeatFile, 'utf8'), null);
      return hb || null;
    } catch (e) {
      return null;
    }
  }

  async checkOnce() {
    const info = U.readPid(this.ops.runner.pidFile);
    const hb = this._heartbeatState();
    const alive = info.pid && pidAlive(info.pid);
    const age = this._age();
    const staleMs = Math.max(30, Number(this.ops.watchdog.staleAfterSec || 180)) * 1000;

    if (alive && age <= staleMs) {
      this._log('healthy', { pid: info.pid, ageSec: Math.round(age / 1000) });
      const startedAt = Date.parse((info.raw && info.raw.startedAt) || '') || 0;
      if (startedAt && now() - startedAt > Math.max(60, Number(this.ops.watchdog.stableAfterSec || 300)) * 1000 && this.flapCount > 0) {
        this.flapCount = 0;
        this._saveState();
      }
      return { action: 'none', pid: info.pid, ageSec: Math.round(age / 1000) };
    }

    // A graceful stop removes the pid file and leaves state=stopped. Never
    // fight the operator: restart only after a crash/hang, a failed preflight,
    // or an explicit start.
    if (!alive) {
      if (hb && hb.state === 'stopped') return { action: 'idle' };
      if (!info.pid && !hb) return { action: 'idle' };
    }

    if (alive && age > staleMs) {
      this._log('hung', { pid: info.pid, ageSec: Math.round(age / 1000) });
      await U.killTreeAsync(info.pid, Number(this.ops.watchdog.killGraceSec || 10) * 1000);
      this._releaseStaleAgentLock();
    } else if (info.pid && !alive) {
      this._log('dead', { pid: info.pid, ageSec: Math.round(age / 1000) });
      this._releaseStaleAgentLock();
    }

    if (!this._canRestart()) {
      this._log('restart_suppressed', { restarts: this.restarts.length });
      return { action: 'suppressed', restarts: this.restarts.length };
    }

    const delay = this._restartDelayMs();
    if (delay > 0) {
      this._log('restart_backoff', { delayMs: delay, flapCount: this.flapCount });
      await U.sleep(delay);
      if (this.stopping) return { action: 'stopped' };
    }
    const pid = this._spawnRunner();
    await U.sleep(Math.max(1000, Number(this.ops.watchdog.restartDelaySec || 5) * 1000));
    return { action: 'restarted', pid };
  }

  async start() {
    U.ensureDir(this.ops.dataDir);
    U.ensureDir(path.join(this.ops.dataDir, 'logs'));
    try {
      this.lock = new RunLock(this.ops.runner.watchdogLock, {
        cmd: 'watchdog', owner: `pid:${process.pid}`,
        ttlMs: Math.max(60000, Number(this.ops.watchdog.checkIntervalSec || 30) * 3000),
        force: false,
      }).acquire();
    } catch (e) {
      this._log('already_running', { error: String(e.message || e).slice(0, 200) });
      process.exit(0);
    }
    this._log('start', { pid: process.pid, config: this.ops.configPath });
    const stop = () => {
      if (this.stopping) return;
      this.stopping = true;
      this._log('stop', {});
      try { if (this.lock) this.lock.release(); } catch (e) {}
      process.exit(0);
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);

    for (;;) {
      if (this.stopping) break;
      try {
        this.lock.refresh();
        await this.checkOnce();
        this._heartbeat();
      } catch (e) {
        this._log('check_failed', { error: String(e.message || e).slice(0, 300) });
      }
      if (this.once) break;
      await U.sleep(Math.max(5, Number(this.ops.watchdog.checkIntervalSec || 30)) * 1000);
    }
    try { if (this.lock) this.lock.release(); } catch (e) {}
  }
}

async function main(argv = process.argv.slice(2)) {
  const ops = loadOps();
  const wd = new Watchdog({ ops, once: argv.includes('--once') });
  await wd.start();
}

if (require.main === module) {
  main().catch(e => {
    try { U.log(path.join(loadOps().dataDir, 'logs', 'watchdog.log'), 'fatal', { error: String(e.message || e).slice(0, 400) }); } catch (x) {}
    process.exit(1);
  });
}

module.exports = { Watchdog, main };
