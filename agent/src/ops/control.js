'use strict';
// Local-only control plane for the daemon. Thin CLI queries this instead of
// spawning a worker. If the daemon is down, CLI falls back to READONLY SQLite.

const http = require('http');
const fs = require('fs');
const { atomicWrite, now } = require('../core/util');

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function startControl(opts) {
  const { cfg, engine, bridge, log } = opts;
  const host = cfg.daemon.host || '127.0.0.1';
  const port = Number(cfg.daemon.port || 4789);
  const token = opts.token || process.env.AGENT_DAEMON_TOKEN || '';
  let closing = false;

  const server = http.createServer((req, res) => {
    try {
      const provided = String(req.headers['x-control-token'] || req.headers['x-agent-token'] || '');
      if (token && provided !== token) return send(res, 401, { ok: false, error: 'unauthorized' });
      const u = new URL(req.url || '/', `http://${host}`);
      if (u.pathname === '/health') {
        return send(res, 200, {
          ok: true,
          pid: process.pid,
          uptimeSec: Math.round(process.uptime()),
          paused: engine.paused,
          slots: engine.slots,
          inflight: engine.inflight,
          outbox: bridge.outboxBacklog(),
          at: new Date().toISOString(),
        });
      }
      if (u.pathname === '/status') {
        return send(res, 200, {
          ok: true,
          daemon: opts.snapshot(),
          engine: engine.snapshot(),
          stats: bridge.stats(),
          at: new Date().toISOString(),
        });
      }
      if (u.pathname === '/metrics') {
        return send(res, 200, { ok: true, ...opts.metrics() });
      }
      if (u.pathname === '/pause') {
        engine.pause();
        atomicWrite(cfg.pauseFile, JSON.stringify({ at: new Date().toISOString(), reason: 'daemon pause', by: 'control' }) + '\n');
        return send(res, 200, { ok: true, paused: true });
      }
      if (u.pathname === '/resume') {
        engine.resume();
        for (const f of [cfg.pauseFile, cfg.pausedHumanFile]) {
          try { fs.unlinkSync(f); } catch (e) { /* not present */ }
        }
        return send(res, 200, { ok: true, paused: false });
      }
      if (u.pathname === '/stop') {
        send(res, 200, { ok: true, stopping: true });
        setImmediate(() => opts.stop());
        return;
      }
      if (u.pathname === '/reload') {
        const ok = !!opts.reload();
        return send(res, ok ? 200 : 400, { ok, reloaded: ok });
      }
      send(res, 404, { ok: false, error: 'not_found' });
    } catch (e) {
      send(res, 500, { ok: false, error: String(e.message || e).slice(0, 200) });
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      log.info('control_listen', { host, port, at: now() });
      resolve({
        server,
        port,
        close: () => new Promise(done => {
          if (closing) return done();
          closing = true;
          server.close(() => done());
        }),
      });
    });
  });
}

module.exports = { startControl };
