'use strict';
// Long-lived daemon: one SQLite connection, one set of connection pools,
// in-memory breaker/pacing state, a local control port and an async outbox.
// `cli.js` stays thin: it either talks to /control or opens SQLite READONLY.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { monitorEventLoopDelay } = require('perf_hooks');
const { load, loadOps, ensureDirs, ROOT } = require('../core/config');
const { Bridge } = require('../state/bridge');
const { Forensics } = require('../core/forensics');
const { ProxyPool } = require('../state/proxies');
const { RunLock, readLock } = require('../core/lock');
const { DaemonEngine } = require('../engines/daemonEngine');
const { createYelpAdapter } = require('../adapters/yelp');
const { MockAdapter, faultsFromEnv } = require('../adapters/mock');
const { startControl } = require('./control');
const { OutboxWorker } = require('./outbox');
const { syncReview } = require('../state/legacySync');
const { compressLogs } = require('./maintenance');
const { cmdClean } = require('../cli/commands');
const { now, sleep, atomicWrite } = require('../core/util');
const { BoundedBuffer } = require('../core/buffer');
const { send: notify } = require('./notify');

class AgentDaemon {
  constructor(opts = {}) {
    this.cfg = opts.cfg || load();
    this.ops = opts.ops || loadOps();
    this.log = opts.log || null;
    this.stopping = false;
    this.lock = null;
    this.bridge = null;
    this.forensics = null;
    this.proxies = null;
    this.engine = null;
    this.control = null;
    this.outbox = null;
    this.controller = new AbortController();
    this.timers = [];
    this.startedAt = now();
    this.lastTelemetry = null;
    this.telemetryHistory = new BoundedBuffer(Number(this.cfg.daemon.history || 120));
    this.lastMaintenanceDay = null;
    this.lastHealthyAt = now();
    this.loopMonitor = monitorEventLoopDelay({ resolution: 20 });
    try { this.loopMonitor.enable(); } catch (e) { /* unavailable */ }
  }

  _adapterFactory(kind) {
    if (this.cfg.offline) return new MockAdapter({ cfg: this.cfg, log: this.log, faults: faultsFromEnv() });
    return createYelpAdapter({ cfg: this.cfg, log: this.log });
  }

  _ensureAbsolute() {
    // Session 0/NSSM: make cwd-independent paths explicit.
    process.chdir(ROOT);
    process.env.TMP = this.cfg.tmpDir;
    process.env.TEMP = this.cfg.tmpDir;
    process.env.TMPDIR = this.cfg.tmpDir;
  }

  _snapshot() {
    const stats = this.bridge ? this.bridge.stats() : null;
    return {
      pid: process.pid,
      startedAt: new Date(this.startedAt).toISOString(),
      uptimeSec: Math.round(process.uptime()),
      stopping: this.stopping,
      control: this.control ? { host: this.cfg.daemon.host, port: this.control.port } : null,
      engine: this.engine ? this.engine.snapshot() : null,
      stats,
      proxies: this.proxies ? this.proxies.summary() : null,
      telemetry: this.lastTelemetry,
      outbox: this.bridge ? this.bridge.outboxBacklog() : 0,
      plan: this.bridge ? require('./posture').planPosture({ bridge: this.bridge, cfg: this.cfg }) : null,
      config: { dataDir: this.cfg.dataDir, proxiesFile: this.cfg.proxiesFile, transport: this.cfg.adapters.actionTransport },
    };
  }

  _metrics() {
    return {
      telemetry: this.lastTelemetry,
      engine: this.engine ? this.engine.snapshot() : null,
      memory: process.memoryUsage(),
      diskFreeGb: this._diskFreeGb(),
    };
  }

  _diskFreeGb() {
    try {
      const s = fs.statfsSync(this.cfg.dataDir);
      return (Number(s.bavail) * Number(s.bsize)) / 1e9;
    } catch (e) { return null; }
  }

  async _telemetryLoop() {
    while (!this.stopping) {
      this._telemetryOnce();
      await sleep(Math.max(10, Number(this.cfg.daemon.telemetrySec || this.ops.telemetry.intervalSec || 300)) * 1000, this.controller.signal).catch(() => {});
    }
  }

  _telemetryOnce() {
    if (this.stopping) return;
    const mem = process.memoryUsage();
    const db = this.bridge ? this.bridge.dbSizes() : { db: 0, wal: 0, bytes: 0 };
    const lag = this.loopMonitor ? Math.round((this.loopMonitor.mean / 1e6) * 10) / 10 : null;
    try { if (this.loopMonitor) this.loopMonitor.reset(); } catch (e) {}
    this.lastTelemetry = {
      at: new Date().toISOString(),
      pid: process.pid,
      state: this.engine && this.engine.paused ? 'paused' : 'running',
      rss_mb: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
      heap_used_mb: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
      event_loop_lag_ms: lag,
      db_bytes: db.db,
      wal_bytes: db.wal,
      disk_free_gb: (() => { const g = this._diskFreeGb(); return g == null ? null : Math.round(g * 100) / 100; })(),
      counters: this.engine ? this.engine.counters : null,
      latency: this.engine ? { recon: this.engine.latency.recon.percentiles(), action: this.engine.latency.action.percentiles() } : null,
    };
    this.telemetryHistory.push(this.lastTelemetry);
    try {
      this.bridge.db.prepare("INSERT INTO kv(k,v) VALUES('daemon:telemetry',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
        .run(JSON.stringify(this.lastTelemetry));
    } catch (e) { /* ignore */ }
    if (this.log) this.log.info('telemetry', this.lastTelemetry);
  }

  _adaptiveLoop() {
    const tick = () => {
      if (this.stopping || !this.engine) return;
      const mem = process.memoryUsage();
      const lag = this.loopMonitor ? this.loopMonitor.mean / 1e6 : 0;
      const lagMax = Number(this.cfg.daemon.lagMaxMs || 250);
      const heapMax = Number(this.cfg.daemon.heapMaxMb || 600) * 1024 * 1024;
      if (this.cfg.daemon.adaptive !== false && (lag > lagMax || mem.heapUsed > heapMax)) {
        this.engine.setSlots('recon', Math.max(1, this.engine.slots.recon - 1));
        this.engine.setSlots('action', Math.max(1, this.engine.slots.action - 1));
        this.lastHealthyAt = 0;
        if (this.log) this.log.warn('adaptive_down', { lagMs: Math.round(lag), heapMb: Math.round(mem.heapUsed / 1024 / 1024) });
      } else if (this.cfg.daemon.adaptive !== false) {
        if (!this.lastHealthyAt) this.lastHealthyAt = now();
        if (now() - this.lastHealthyAt > 60000) {
          if (this.engine.slots.recon < this.engine.maxRecon) this.engine.setSlots('recon', this.engine.slots.recon + 1);
          if (this.engine.slots.action < this.engine.maxAction) this.engine.setSlots('action', this.engine.slots.action + 1);
          this.lastHealthyAt = now();
        }
      }
    };
    const id = setInterval(tick, 10000);
    if (id.unref) id.unref();
    this.timers.push(id);
  }

  async _diskGuardOnce() {
    if (this.stopping || !this.engine) return true;
    const free = this._diskFreeGb();
    const min = Math.max(0.5, Number(this.cfg.daemon.minFreeGb || 2));
    if (free != null && free < min) {
      if (!this.diskPaused) {
        this.diskPaused = true;
        this.engine.pause();
        atomicWrite(this.cfg.pausedHumanFile, JSON.stringify({
          at: new Date().toISOString(),
          reason: `disk free ${free.toFixed(2)}GB < ${min}GB`,
          code: 'ENOSPC_GUARD',
        }) + '\n');
        this.log.warn('disk_guard_pause', { freeGb: free, minFreeGb: min });
        await notify(this.cfg, 'disk_low', { code: 'ENOSPC_GUARD', summary: { freeGb: free, minFreeGb: min } });
      }
      return false;
    }
    if (this.diskPaused && free != null && free > min + 0.5) {
      this.diskPaused = false;
      this.engine.resume();
      try { fs.unlinkSync(this.cfg.pausedHumanFile); } catch (e) { /* already gone */ }
      this.log.info('disk_guard_resume', { freeGb: free });
    }
    return true;
  }

  _diskGuardLoop() {
    const id = setInterval(() => {
      this._diskGuardOnce().catch(() => {});
    }, 60000);
    if (id.unref) id.unref();
    this.timers.push(id);
  }

  _recycleLoop() {
    const id = setInterval(async () => {
      if (this.stopping) return;
      const day = Number(this.ops.runner.recycleDay);
      const hour = Number(this.ops.runner.recycleHour);
      if (!Number.isInteger(day) || day < 0 || !Number.isInteger(hour) || hour < 0) return;
      const d = new Date();
      if (d.getDay() !== day || d.getHours() !== hour) return;
      const file = path.join(this.ops.dataDir, 'last-recycle.json');
      const last = Number((require('../ops/util').readJson(file, {}) || {}).at || 0);
      if (now() - last < 6 * 86400e3) return;
      require('../ops/util').writeJson(file, { at: now() });
      this.log.info('scheduled_recycle', { day, hour });
      this.recycling = true;
      await this.stop('weekly-recycle');
      process.exit(0);
    }, 60000);
    if (id.unref) id.unref();
    this.timers.push(id);
  }

  _writeHeartbeat(state) {
    try {
      atomicWrite(this.cfg.heartbeatFile, JSON.stringify({
        ts: now(),
        at: new Date().toISOString(),
        pid: process.pid,
        state: state || (this.engine && this.engine.paused ? 'paused' : 'running'),
        childPid: null,
      }, null, 1) + '\n');
    } catch (e) { /* ignore */ }
  }

  _startTimers() {
    this._writeHeartbeat();
    const hb = setInterval(() => { if (!this.stopping) this._writeHeartbeat(); }, 30000);
    if (hb.unref) hb.unref();
    this.timers.push(hb);
    this._lockGuardLoop();
  }

  _lockGuardOnce() {
    if (this.stopping || !this.lock) return true;
    try {
      const cur = readLock(this.cfg.lockFile);
      if (!cur || cur.owner !== this.lock.owner) {
        this.lock = new RunLock(this.cfg.lockFile, {
          cmd: 'daemon', owner: this.lock.owner, ttlMs: 86400000, force: false,
        }).acquire();
        this.log.warn('daemon_lock_reacquired', { owner: this.lock.owner });
      } else {
        this.lock.refresh();
      }
      return true;
    } catch (e) {
      this.log.error('daemon_lock_lost', { error: String(e.message || e).slice(0, 200) });
      if (this.engine) this.engine.pause();
      return false;
    }
  }

  _lockGuardLoop() {
    const id = setInterval(() => { this._lockGuardOnce(); }, 15000);
    if (id.unref) id.unref();
    this.timers.push(id);
  }

  _maintenanceLoop() {
    const id = setInterval(async () => {
      if (this.stopping) return;
      const day = new Date().toISOString().slice(0, 10);
      const hour = new Date().getHours();
      if (this.lastMaintenanceDay === day || hour < Number(this.ops.runner.maintenanceHour || 3)) return;
      this.lastMaintenanceDay = day;
      let wasPaused = false;
      let keepPaused = false;
      try {
        wasPaused = this.engine.paused;
        if (!wasPaused) this.engine.pause();
        const waitUntil = now() + 60000;
        while (this.engine.inflight > 0 && now() < waitUntil && !this.stopping) await sleep(250, this.controller.signal).catch(() => {});
        const ctx = {
          root: ROOT,
          cfg: this.cfg,
          bridge: this.bridge,
          forensics: this.forensics,
          proxies: this.proxies,
          log: this.log,
          lock: this.lock,
          args: { flags: { auto: true } },
        };
        const res = cmdClean(ctx);
        const logs = compressLogs({
          dir: this.cfg.log.dir,
          keepDays: 14,
          maxBytes: Number(this.cfg.log.maxTotalBytes || 200 * 1024 * 1024),
        });
        this.log.info('daemon_maintenance', { summary: res.summary, logs });
        if (res.data && res.data.integrity && res.data.integrity.ok === false) {
          await notify(this.cfg, 'quick_check_failed', { code: 'SQLITE_CORRUPT', summary: res.summary });
          this.engine.pause();
          keepPaused = true;
        }
      } catch (e) {
        this.log.warn('daemon_maintenance_failed', { error: String(e.message || e).slice(0, 200) });
      } finally {
        if (!wasPaused && !keepPaused) this.engine.resume();
      }
    }, 60000);
    if (id.unref) id.unref();
    this.timers.push(id);
  }

  _alert(event, payload) {
    try {
      return notify(this.cfg, event, payload).catch(() => {});
    } catch (e) { return Promise.resolve(); }
  }

  _outboxHandler() {
    return async row => {
      this.log.info('outbox_sync', { id: row.id, type: row.type });
      if (row.type === 'review_done') {
        const p = row.payload || {};
        let sync = { skipped: 'sync_disabled' };
        if (this.cfg.legacy && this.cfg.legacy.syncReview) sync = syncReview(this.cfg, p, this.log);
        const encid = p.result && p.result.encid;
        await notify(this.cfg, 'review_done', {
          key: encid, code: 'OK',
          summary: { target: p.target, account: p.account, encid, legacy: sync },
        });
      }
    };
  }

  _reloadConfig() {
    try {
      const next = load({ configPath: this.ops.configPath });
      if (next.errors && next.errors.length) throw new Error(next.errors.join('; '));
      this.cfg = next;
      if (this.engine) this.engine.cfg = next;
      if (this.log) this.log.info('config_reloaded', { config: next.configPath });
      return true;
    } catch (e) {
      if (this.log) this.log.warn('config_reload_failed', { error: String(e.message || e).slice(0, 200) });
      return false;
    }
  }

  async start() {
    ensureDirs(this.cfg);
    this._ensureAbsolute();
    this.log = this.log || require('../core/log').createLogger(this.cfg, { cmd: 'daemon' });
    this.lock = new RunLock(this.cfg.lockFile, {
      cmd: 'daemon', owner: `pid:${process.pid}`, ttlMs: 86400000, force: false,
    }).acquire();
    this.bridge = new Bridge(this.cfg.bridge.file, {
      leaseReconMs: this.cfg.bridge.leaseReconMs,
      leaseActionMs: this.cfg.bridge.leaseActionMs,
      busyTimeoutMs: this.cfg.timeouts.dbBusyMs,
      outboxMax: this.cfg.bridge.outboxMax,
    });
    this.forensics = new Forensics({
      dir: this.cfg.snapshot.dir, maxBytes: this.cfg.snapshot.maxBytes,
      maxNodes: this.cfg.snapshot.maxNodes, keep: this.cfg.snapshot.keep, log: this.log,
    });
    this.proxies = ProxyPool.fromFile(this.cfg.proxiesFile);
    this.engine = new DaemonEngine({
      cfg: this.cfg, bridge: this.bridge, adapterFactory: kind => this._adapterFactory(kind),
      proxies: this.proxies, forensics: this.forensics, log: this.log,
      offline: this.cfg.offline, signal: this.controller.signal,
      alert: (event, payload) => this._alert(event, payload),
    });
    atomicWrite(this.cfg.pidFile, JSON.stringify({ pid: process.pid, role: 'daemon', startedAt: new Date().toISOString() }, null, 1) + '\n');
    this._startTimers();
    this.controlToken = process.env.AGENT_DAEMON_TOKEN || crypto.randomBytes(16).toString('hex');
    try { atomicWrite(this.cfg.controlTokenFile, this.controlToken + '\n'); fs.chmodSync(this.cfg.controlTokenFile, 0o600); } catch (e) {}
    this.control = await startControl({
      cfg: this.cfg, engine: this.engine, bridge: this.bridge, log: this.log,
      token: this.controlToken,
      snapshot: () => this._snapshot(), metrics: () => this._metrics(),
      stop: () => this.stop('control'), reload: () => {
        try { return this._reloadConfig(); } catch (e) { this.log.warn('config_reload_failed', { error: String(e.message || e).slice(0, 200) }); return false; }
      },
    });
    this.outbox = new OutboxWorker({
      bridge: this.bridge, handler: this._outboxHandler(), log: this.log, intervalMs: 5000,
      onFailed: (row, e, attempts) => {
        if (attempts >= 5) {
          return this._alert('outbox_failed', {
            key: `${row.type}:${row.id}`, code: 'OUTBOX_FAILED',
            summary: { id: row.id, type: row.type, attempts, error: String(e.message || e).slice(0, 200) },
          });
        }
        return null;
      },
    });
    notify(this.cfg, 'daemon_started', { code: 'OK', summary: { pid: process.pid, port: this.cfg.daemon.port, dataDir: this.cfg.dataDir } }).catch(() => {});
    const runPromise = this.engine.run();
    const outboxPromise = this.outbox.run(this.controller.signal);
    this._adaptiveLoop();
    this._diskGuardLoop();
    this._telemetryLoop();
    this._maintenanceLoop();
    this._recycleLoop();
    this.runPromise = runPromise;
    this.outboxPromise = outboxPromise;
    this.log.info('daemon_started', { pid: process.pid, port: this.control.port, dataDir: this.cfg.dataDir });
    return this;
  }

  async stop(reason = 'signal') {
    if (this.stopping) return;
    this.stopping = true;
    this.log.info('daemon_stopping', { reason });
    this._writeHeartbeat(this.recycling ? 'recycling' : 'stopping');
    try { this.controller.abort(); } catch (e) {}
    try { if (this.engine) this.engine.stop(reason); } catch (e) {}
    for (const t of this.timers) clearInterval(t);
    try { if (this.outbox) this.outbox.stop(); } catch (e) {}
    const grace = Math.max(1000, Number(this.ops.runner.shutdownGraceSec || 90) * 1000);
    try {
      await Promise.race([
        Promise.all([this.runPromise, this.outboxPromise].filter(Boolean)),
        sleep(grace),
      ]);
    } catch (e) { /* timeout */ }
    try { if (this.control) await this.control.close(); } catch (e) {}
    try { if (this.bridge) this.bridge.checkpoint(); } catch (e) {}
    try { if (this.forensics) this.forensics.close(); } catch (e) {}
    try { if (this.bridge) this.bridge.close(); } catch (e) {}
    try { if (this.lock) this.lock.release(); } catch (e) {}
    try { fs.unlinkSync(this.cfg.pidFile); } catch (e) {}
    this._writeHeartbeat(this.recycling ? 'recycling' : 'stopped');
    this.log.info('daemon_stopped', { reason });
  }
}

module.exports = { AgentDaemon };
