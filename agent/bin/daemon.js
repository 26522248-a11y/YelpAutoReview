#!/usr/bin/env node
'use strict';
// Long-lived daemon entry point. Keep this process alive; use cli.js for control.

const { AgentDaemon } = require('../src/ops/daemon');

const daemon = new AgentDaemon();
let stopping = false;

async function shutdown(sig) {
  if (stopping) return;
  stopping = true;
  try { await daemon.stop(sig); } catch (e) { /* fall through */ }
  process.exit(0);
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));

daemon.start().catch(err => {
  try {
    require('../src/ops/util').log(
      require('path').join(daemon.cfg.dataDir, 'logs', 'daemon.log'),
      'fatal_bootstrap',
      { error: String((err && err.message) || err).slice(0, 400) },
    );
  } catch (e) { /* ignore */ }
  process.exit(1);
});
