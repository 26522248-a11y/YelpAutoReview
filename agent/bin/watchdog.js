#!/usr/bin/env node
'use strict';
// Out-of-process watchdog entry point. Pass --once for cron/Task Scheduler.

const { main } = require('../src/ops/watchdog');

main(process.argv.slice(2)).catch(err => {
  try {
    const { loadOps } = require('../src/core/config');
    const path = require('path');
    const U = require('../src/ops/util');
    U.log(path.join(loadOps().dataDir, 'logs', 'watchdog.log'), 'fatal_bootstrap', { error: String((err && err.message) || err).slice(0, 400) });
  } catch (e) { /* nothing else to do */ }
  process.exit(1);
});
