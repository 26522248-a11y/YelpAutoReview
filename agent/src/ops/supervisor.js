'use strict';
// 24/7 supervisor. It owns no business logic: it schedules bounded CLI batches,
// keeps a heartbeat, hot-reloads config, ingests inbox files, runs maintenance,
// and invokes a LOCAL agent hook only on exit 2/3/4 or major milestones.
// (Remote alerting is intentionally out of scope.)

const fs = require('fs');
const path = require('path');
const { loadOps, ROOT } = require('../core/config');
const { RunLock } = require('../core/lock');
const { now, pidAlive, parseJson, truncate } = require('../core/util');
const U = require('./util');
const { killOrphanChromes } = require('./chrome');

function localDay(ts = now()) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

class Supervisor {
  constructor(opts = {}) {
    this.ops = opts.ops;
    this.stopping = false;
    this.child = null;
    this.consecutiveFailures = 0;
    this.lastStatus = null;
    this.lastSample = null;
    this.lastDone = 0;
    this.lastCleanDay = null;
    this.lastConfigMtime = 0;
    this.heartbeatState = 'starting';
    this.telemetryPrev = { cpu: process.cpuUsage(), at: now() };
    this.lock = null;
    this.timers = [];
  }

  _log(event, data) {
    U.log(this.ops.runner.logFile, event, data);
  }

  _heartbeat(state, extra = {}) {
    this.heartbeatState = state || this.heartbeatState;
    U.writeJson(this.ops.runner.heartbeatFile, {
      ts: now(),
      at: new Date().toISOString(),
      pid: process.pid,
      state: this.heartbeatState,
      childPid: this.child && this.child.pid ? this.child.pid : null,
      ...extra,
    });
  }

  _paused() {
    for (const [file, kind] of [[this.ops.runner.pausedHumanFile, 'needs_human'], [this.ops.runner.pauseFile, 'paused']]) {
      try {
        if (fs.existsSync(file)) {
          const raw = parseJson(fs.readFileSync(file, 'utf8'), {}) || {};
          return { active: true, kind, reason: raw.reason || kind, at: raw.at || null };
        }
      } catch (e) { /* unreadable pause file is ignored */ }
    }
    return { active: false };
  }

  _reloadConfig() {
    try {
      const st = fs.statSync(this.ops.configPath || '');
      if (st.mtimeMs === this.lastConfigMtime) return false;
      this.lastConfigMtime = st.mtimeMs;
      const next = loadOps({ configPath: this.ops.configPath });
      // Keep runtime identity stable; swap tunables only.
      this.ops = next;
      this._log('config_reloaded', { path: this.ops.configPath });
      return true;
    } catch (e) {
      return false;
    }
  }

  _allowHook(key, cooldownSec = 900) {
    const file = path.join(this.ops.dataDir, 'hook-state.json');
    const state = U.readJson(file, {}) || {};
    const t = now();
    for (const k of Object.keys(state)) if (t - Number(state[k] || 0) > 24 * 3600e3) delete state[k];
    if (t - Number(state[key] || 0) < cooldownSec * 1000) return false;
    state[key] = t;
    U.writeJson(file, state);
    return true;
  }

  async _hook(event, payload, opts = {}) {
    const cmd = this.ops.runner.hookCommand;
    if (!cmd) {
      this._log('hook_skipped', { event, reason: 'hookCommand empty' });
      return;
    }
    if (opts.cooldownSec && !this._allowHook(event, opts.cooldownSec)) {
      this._log('hook_deduped', { event });
      return;
    }
    const env = {
      AGENT_EVENT: event,
      AGENT_EXIT: String(payload && payload.exit != null ? payload.exit : ''),
      AGENT_CODE: String((payload && (payload.code || (payload.env && payload.env.code))) || ''),
      AGENT_SUMMARY: truncate(JSON.stringify(payload && payload.summary ? payload.summary : payload || {}), 3000),
      AGENT_DATA_DIR: this.ops.dataDir,
    };
    this._log('hook_start', { event, cmd: cmd.slice(0, 200) });
    const { spawn } = require('child_process');
    await new Promise(resolve => {
      let out = '';
      const child = spawn(cmd, {
        shell: true,
        cwd: ROOT,
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const cap = chunk => { if (out.length < 8192) out += chunk.toString('utf8'); };
      child.stdout.on('data', cap);
      child.stderr.on('data', cap);
      const timer = setTimeout(() => U.killTree(child.pid), Math.max(5000, Number(this.ops.runner.hookTimeoutSec || 600) * 1000));
      child.on('error', e => {
        clearTimeout(timer);
        this._log('hook_failed', { event, error: String(e.message || e).slice(0, 200) });
        resolve();
      });
      child.on('close', code => {
        clearTimeout(timer);
        this._log('hook_finished', { event, code, output: truncate(out, 500) });
        resolve();
      });
    });
  }

  _agentLoopBreaker(code) {
    const file = this.ops.runner.loopFile;
    const state = U.readJson(file, {}) || {};
    const t = now();
    const list = (Array.isArray(state[code]) ? state[code] : []).filter(x => t - Number(x) < 3600e3);
    list.push(t);
    state[code] = list;
    U.writeJson(file, state);
    return list.length;
  }

  async _pauseForHuman(reason, extra = {}) {
    U.writeJson(this.ops.runner.pausedHumanFile, {
      at: new Date().toISOString(),
      reason,
      ...extra,
    });
    this._log('paused_needs_human', { reason, ...extra });
    // Never pause silently: the local alert hook still runs even when autoFix
    // is disabled (alert-only mode).
    await this._hook('paused_needs_human', {
      exit: extra.exit,
      code: extra.code || 'PAUSED_NEEDS_HUMAN',
      summary: { reason, ...extra },
    });
  }

  async _preflight() {
    const args = ['doctor', '--json', '--timeout-ms', '60000'];
    if (this.ops.runner.preflightOffline) args.push('--offline');
    if (this.ops.runner.preflightProbe) args.push('--probe');
    this._heartbeat('preflight');
    const res = await U.runNode(this.ops.runner.entry, args, { timeoutMs: 90000, stdoutCap: 1024 * 1024 });
    const env = U.lastJson(res.stdout);
    this._log('preflight', { exit: res.code, ok: env && env.ok, summary: env && env.summary, ms: res.ms });
    if (!env || res.code !== 0) {
      this._heartbeat('preflight_failed', { error: truncate(res.stderr || (env && env.error && env.error.message) || 'doctor failed', 300) });
      await this._hook('preflight_failed', { exit: res.code, env: env || null }, { cooldownSec: 300 });
      return false;
    }
    return true;
  }

  async _status() {
    const res = await U.runNode(this.ops.runner.entry, ['status', '--json', '--timeout-ms', '30000'], { timeoutMs: 45000, stdoutCap: 512 * 1024 });
    const env = U.lastJson(res.stdout);
    if (!env || res.code !== 0) {
      this._log('status_failed', { exit: res.code, err: truncate(res.stderr, 300) });
      return null;
    }
    this.lastStatus = env.data || null;
    return this.lastStatus;
  }

  async _ensureProxy(status) {
    if (!this.ops.runner.autoProxy) return null;
    const alive = Number(status && status.proxies && status.proxies.alive || 0);
    const min = Math.max(0, Number(this.ops.runner.proxyMin || 3));
    if (alive >= min) return null;
    const keyFile = path.join(this.ops.dataDir, 'socksnode.json');
    if (!process.env.SOCKSNODE_API_KEY && !fs.existsSync(keyFile)) {
      this._log('proxy_key_missing', { file: keyFile });
      return null;
    }
    const args = [
      'proxies', '--action', 'ensure',
      '--min', String(min),
      '--count', String(Math.max(1, Number(this.ops.runner.proxyCount || 3))),
      '--protocol', String(this.ops.runner.proxyProtocol || 'http'),
      '--country', String(this.ops.runner.proxyCountry || 'us'),
      '--json', '--timeout-ms', '80000',
    ];
    this._log('proxy_ensure_start', { alive, min });
    const res = await U.runNode(this.ops.runner.entry, args, { timeoutMs: 90000, stdoutCap: 512 * 1024, stderrCap: 64 * 1024 });
    const env = U.lastJson(res.stdout);
    this._log('proxy_ensure_finished', { exit: res.code, summary: env && env.summary, code: env && env.code });
    if (res.code !== 0) {
      await this._hook('proxy_api_failed', { exit: res.code, code: env && env.code, summary: env && env.summary }, { cooldownSec: 1800 });
    }
    return env;
  }

  async _runBatch(status) {
    const ready = status && status.ready ? status.ready : { recon: 0, action: 0 };
    const runLimit = Math.max(1, Number(this.ops.runner.runLimit || 10));
    const perItem = Number(this.cfg?.timeouts?.loginMs || 180000)
      + Number(this.cfg?.timeouts?.createMs || 20000)
      + Number(this.cfg?.timeouts?.precheckMs || 10000) * 2 + 25000;
    const computedRunMs = Math.min(
      Number(this.cfg?.timeouts?.maxCommandMs || 7200000),
      120000 + runLimit * perItem,
    );
    const runTimeoutMs = Math.max(Number(this.ops.runner.runTimeoutSec || 3600) * 1000, computedRunMs);
    const args = [
      'run',
      '--limit', String(runLimit),
      '--rate', String(this.ops.runner.rate),
      '--idle-ms', String(this.ops.runner.idleMs),
      '--timeout-ms', String(Math.max(60000, runTimeoutMs - 5000)),
      '--json',
    ];
    this._heartbeat('running', { ready });
    this._log('batch_start', { args, ready });
    const res = await U.runNode(this.ops.runner.entry, args, {
      timeoutMs: Number(this.ops.runner.runTimeoutSec || 900) * 1000,
      stdoutCap: 2 * 1024 * 1024,
      stderrCap: 128 * 1024,
      onSpawn: child => { this.child = child; },
    });
    this.child = null;
    const env = U.lastJson(res.stdout);
    if (!env) {
      this._log('batch_no_json', { exit: res.code, timedOut: res.timedOut, stdout: truncate(res.stdout, 500), stderr: truncate(res.stderr, 500) });
    }
    this._log('batch_finished', {
      exit: res.code, timedOut: res.timedOut, ms: res.ms,
      summary: env && env.summary, code: env && env.code,
    });
    return { exit: res.code, timedOut: res.timedOut, env, ms: res.ms, stderr: res.stderr };
  }

  _milestone(status) {
    const done = Number(status && status.counts && status.counts.ACTION_DONE || 0);
    const file = path.join(this.ops.dataDir, 'milestone.json');
    const state = U.readJson(file, { done: 0 }) || { done: 0 };
    const step = Math.max(1, Number(this.ops.runner.majorMilestone || 25));
    if (done - Number(state.done || 0) >= step) {
      state.done = done;
      state.at = new Date().toISOString();
      U.writeJson(file, state);
      this._log('milestone', { done });
      this._hook('milestone', { summary: { done }, exit: 0 }, { cooldownSec: 60 });
    }
  }

  async _handleExit(result, status) {
    const exit = result.exit;
    const env = result.env;
    const code = env && env.code;
    const summary = env && env.summary;

    if (exit === 0) {
      this.consecutiveFailures = 0;
      if (status) this._milestone(status);
      return { sleepMs: 1500 };
    }

    if (exit === 3 || code === 'SCHEMA_DRIFT') {
      // First real run: never auto-patch. Pause + alert, human/agent decides.
      if (!this.ops.runner.autoFix) {
        await this._pauseForHuman('SCHEMA_DRIFT detected with autoFix disabled', { exit, code: 'SCHEMA_DRIFT', summary });
        return { sleepMs: 60000 };
      }
      const attempts = this._agentLoopBreaker('SCHEMA_DRIFT');
      if (attempts >= 2) {
        await this._pauseForHuman('agent loop breaker: SCHEMA_DRIFT not fixed after 2 attempts in 1h', { code: 'SCHEMA_DRIFT', attempts, exit });
        return { sleepMs: 60000 };
      }
      await this._hook('schema_drift', { exit, code, summary });
      return { sleepMs: 5000 };
    }

    if (exit === 4 || code === 'PROXY_EXHAUSTED') {
      this.consecutiveFailures++;
      await this._hook('resource_exhausted', { exit, code, summary }, { cooldownSec: 900 });
      return { sleepMs: this._backoff() };
    }

    if (exit === 2) {
      this.consecutiveFailures++;
      await this._hook('transient_block', { exit, code, summary }, { cooldownSec: 900 });
      return { sleepMs: this._backoff() };
    }

    if (code === 'LOCKED') {
      // A human/agent is running a manual batch. Never escalate this to
      // PAUSED_NEEDS_HUMAN; just let the lock expire and retry.
      return { sleepMs: 30000 };
    }

    if (exit === 1 || code === 'CONFIG_ERROR' || code === 'USAGE_ERROR') {
      await this._pauseForHuman('configuration/usage error from CLI', { exit, code, summary });
      return { sleepMs: 300000 };
    }

    this.consecutiveFailures++;
    await this._hook('unknown_failure', { exit, code, summary }, { cooldownSec: 900 });
    return { sleepMs: this._backoff() };
  }

  _backoff() {
    const base = Math.max(5, Number(this.ops.runner.intervalSec || 60));
    const max = Math.max(base, Number(this.ops.runner.backoffMaxSec || 1800));
    const ms = Math.min(max, base * Math.pow(2, Math.max(0, this.consecutiveFailures - 1)));
    const jittered = Math.round(ms * (0.85 + Math.random() * 0.3));
    this._log('backoff', { consecutiveFailures: this.consecutiveFailures, sleepMs: jittered });
    return jittered * 1000;
  }

  async _scanInbox() {
    const dir = this.ops.runner.inboxDir;
    let files = [];
    try {
      U.ensureDir(dir);
      files = fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith('.txt'));
    } catch (e) {
      return;
    }
    for (const name of files) {
      if (this.stopping) return;
      const file = path.join(dir, name);
      const args = ['seed', '--accounts', file, '--limit', String(this.ops.runner.inboxSeedLimit || 200), '--json'];
      const res = await U.runNode(this.ops.runner.entry, args, { timeoutMs: 120000, stdoutCap: 512 * 1024 });
      const env = U.lastJson(res.stdout);
      const ok = res.code === 0 && env && env.ok;
      const destDir = ok ? this.ops.runner.processedDir : path.join(dir, 'failed');
      U.ensureDir(destDir);
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const dest = path.join(destDir, `${path.basename(name, '.txt')}.${stamp}.txt`);
      try { fs.renameSync(file, dest); } catch (e) {
        try { fs.copyFileSync(file, dest); fs.unlinkSync(file); } catch (e2) { /* leave for next loop */ }
      }
      this._log('inbox_processed', { file: name, ok, added: env && env.summary && env.summary.added, exit: res.code, dest });
    }
  }

  async _maybeMaintenance(status) {
    const day = localDay();
    const hour = new Date().getHours();
    const due = this.lastCleanDay !== day && hour >= Number(this.ops.runner.maintenanceHour || 3);
    const huge = status && status.db && Number(status.db.bytes) > 500 * 1024 * 1024;
    if (!due && !huge) return;
    this._log('maintenance_start', { due, huge });
    const res = await U.runNode(this.ops.runner.entry, ['clean', '--auto', '--json', '--timeout-ms', '600000'], { timeoutMs: 620000, stdoutCap: 512 * 1024 });
    this._log('maintenance_finished', { exit: res.code, summary: (U.lastJson(res.stdout) || {}).summary });
    if (res.code === 0) this.lastCleanDay = day;
  }

  _startTimers() {
    const hb = setInterval(() => {
      if (this.stopping) return;
      this._heartbeat(this.heartbeatState);
    }, 30000);
    if (hb.unref) hb.unref();
    this.timers.push(hb);

    if (this.ops.telemetry.enabled) {
      const every = Math.max(10, Number(this.ops.telemetry.intervalSec || 60)) * 1000;
      const t = setInterval(() => this._telemetry(), every);
      if (t.unref) t.unref();
      this.timers.push(t);
    }
  }

  _telemetry() {
    try {
      const t = now();
      const prev = this.telemetryPrev;
      const cpu = process.cpuUsage(prev.cpu);
      const elapsedMs = Math.max(1, t - prev.at);
      const cpuPct = Math.round(((cpu.user + cpu.system) / 1000 / elapsedMs) * 1000) / 10;
      this.telemetryPrev = { cpu: process.cpuUsage(), at: t };
      const mem = process.memoryUsage();
      const done = Number(this.lastStatus && this.lastStatus.counts && this.lastStatus.counts.ACTION_DONE || 0);
      const perMin = this.lastSample ? Math.max(0, done - this.lastSample.done) / Math.max(1, (t - this.lastSample.ts) / 60000) : 0;
      const handles = typeof process._getActiveHandles === 'function' ? process._getActiveHandles().length : null;
      const sample = {
        ts: t,
        at: new Date(t).toISOString(),
        state: this.heartbeatState,
        rss_mb: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
        heap_mb: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
        cpu_pct: cpuPct,
        handles,
        done_total: done,
        throughput_per_min: Math.round(perMin * 10) / 10,
        ready: this.lastStatus ? this.lastStatus.ready : null,
      };
      U.appendJsonl(this.ops.runner.telemetryFile, sample);
      this.lastSample = { ts: t, done };
    } catch (e) {
      this._log('telemetry_failed', { error: String(e.message || e).slice(0, 160) });
    }
  }

  _installSignals() {
    const stop = async sig => {
      if (this.stopping) return;
      this.stopping = true;
      this._log('shutdown', { signal: sig });
      this._heartbeat('stopping');
      for (const t of this.timers) clearInterval(t);
      if (this.child && this.child.pid) {
        await U.killTreeAsync(this.child.pid, Number(this.ops.watchdog.killGraceSec || 10) * 1000);
      }
      // Flush WAL (clean --dry-run performs checkpoint + sweep only).
      await U.runNode(this.ops.runner.entry, ['clean', '--dry-run', '--json', '--timeout-ms', '20000'], { timeoutMs: 25000, stdoutCap: 256 * 1024 }).catch(() => null);
      try { if (this.lock) this.lock.release(); } catch (e) {}
      try { fs.unlinkSync(this.ops.runner.pidFile); } catch (e) {}
      this._heartbeat('stopped');
      this._log('stopped', { signal: sig });
      process.exit(0);
    };
    process.once('SIGINT', () => stop('SIGINT'));
    process.once('SIGTERM', () => stop('SIGTERM'));
  }

  async start() {
    U.ensureDir(this.ops.dataDir);
    U.ensureDir(path.dirname(this.ops.runner.logFile));
    U.ensureDir(this.ops.runner.processedDir);

    const prior = U.readPid(this.ops.runner.pidFile);
    if (prior.pid && prior.pid !== process.pid && pidAlive(prior.pid)) {
      this._log('already_running', { pid: prior.pid });
      process.exit(0);
    }

    try {
      this.lock = new RunLock(path.join(this.ops.dataDir, 'runner.lock'), {
        cmd: 'runner', owner: `pid:${process.pid}`, ttlMs: 600000, force: true,
      }).acquire();
    } catch (e) {
      this._log('lock_failed', { error: String(e.message || e).slice(0, 200) });
      process.exit(1);
    }
    U.writePid(this.ops.runner.pidFile, { role: 'runner' });
    this._installSignals();
    this._startTimers();
    try { this.lastConfigMtime = fs.statSync(this.ops.configPath).mtimeMs; } catch (e) { this.lastConfigMtime = 0; }
    this._heartbeat('preflight');
    this._log('start', { config: this.ops.configPath, pid: process.pid });

    // Kill leftovers from a previous crash before starting a new browser farm.
    const reaped = killOrphanChromes({
      ownRoots: [path.join(this.ops.dataDir, 'tmp')],
      legacyRoots: [],
      log: { warn: (e, d) => this._log(e, d), info: () => {} },
    });
    if (reaped.length) this._heartbeat('orphans_reaped', { count: reaped.length });

    const initialPause = this._paused();
    if (initialPause.active) {
      this._heartbeat(initialPause.kind, { reason: initialPause.reason });
    } else if (!await this._preflight()) {
      await this._pauseForHuman('preflight failed: environment/config is not runnable', { stage: 'preflight' });
      await this._hook('preflight_failed', { exit: 1 }, { cooldownSec: 300 });
      this._heartbeat('preflight_failed');
      try { if (this.lock) this.lock.release(); } catch (e) {}
      try { fs.unlinkSync(this.ops.runner.pidFile); } catch (e) {}
      process.exit(1);
    }

    while (!this.stopping) {
      this._reloadConfig();
      const paused = this._paused();
      if (paused.active) {
        this._heartbeat(paused.kind, { reason: paused.reason });
        await U.sleep(Math.max(5, Number(this.ops.runner.intervalSec || 60)) * 1000);
        continue;
      }
      await this._scanInbox();
      if (this.stopping) break;
      const status = await this._status();
      if (!status) {
        this.consecutiveFailures++;
        await U.sleep(this._backoff());
        continue;
      }
      this._heartbeat('idle', { ready: status.ready });
      await this._ensureProxy(status);
      await this._maybeMaintenance(status);
      const ready = status.ready || { recon: 0, action: 0 };
      if (ready.recon + ready.action === 0) {
        await U.sleep(Math.max(5, Number(this.ops.runner.intervalSec || 60)) * 1000);
        continue;
      }
      const result = await this._runBatch(status);
      const after = await this._status();
      const action = await this._handleExit(result, after || status);
      if (this.stopping) break;
      await U.sleep(action.sleepMs);
    }
  }
}

async function main() {
  const ops = loadOps();
  const sup = new Supervisor({ ops });
  await sup.start();
}

if (require.main === module) {
  main().catch(e => {
    try {
      const ops = loadOps();
      U.log(ops.runner.logFile, 'fatal', { error: String(e && e.message || e).slice(0, 400) });
    } catch (x) { /* ignore */ }
    process.exit(1);
  });
}

module.exports = { Supervisor, main };
