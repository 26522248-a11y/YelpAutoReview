#!/usr/bin/env node
'use strict';
// Long-running supervisor entry point. See agent/src/ops/supervisor.js.

const { main } = require('../src/ops/supervisor');

main().catch(err => {
  try {
    const { loadOps } = require('../src/core/config');
    const U = require('../src/ops/util');
    U.log(loadOps().runner.logFile, 'fatal_bootstrap', { error: String((err && err.message) || err).slice(0, 400) });
  } catch (e) { /* nothing else to do */ }
  process.exit(1);
});
