#!/usr/bin/env node
'use strict';
// Long-lived daemon entry point. Keep this process alive; use cli.js for control.

const path = require('path');
const { AgentDaemon } = require('../src/ops/daemon');
const { send: notify } = require('../src/ops/notify');

const daemon = new AgentDaemon();
let stopping = false;

function logFatal(event, err) {
  try {
    require('../src/ops/util').log(
      path.join(daemon.cfg.dataDir, 'logs', 'daemon.log'),
      event,
      { error: String((err && err.message) || err).slice(0, 400) },
    );
  } catch (e) { /* ignore */ }
}

async function alertFatal(event, err) {
  logFatal(event, err);
  try {
    await notify(daemon.cfg, event, {
      key: `${event}:${String((err && err.message) || err).slice(0, 120)}`,
      code: 'DAEMON_CRASH',
      summary: { error: String((err && err.message) || err).slice(0, 300), pid: process.pid },
    });
  } catch (e) { /* alerting must not mask the crash */ }
}

async function shutdown(sig) {
  if (stopping) return;
  stopping = true;
  try { await daemon.stop(sig); } catch (e) { /* fall through */ }
  process.exit(0);
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
// NSSM stop/restart on Windows arrives as CTRL_BREAK (SIGBREAK). shutdown() is
// idempotent, so a second signal is a no-op.
if (process.platform === 'win32') {
  try { process.once('SIGBREAK', () => shutdown('SIGBREAK')); } catch (e) { /* unsupported */ }
}

process.once('uncaughtException', (err) => {
  alertFatal('daemon_uncaught_exception', err).finally(() => process.exit(1));
});
process.once('unhandledRejection', (err) => {
  alertFatal('daemon_unhandled_rejection', err);
});

daemon.start().catch(err => {
  alertFatal('fatal_bootstrap', err).finally(() => process.exit(1));
});
