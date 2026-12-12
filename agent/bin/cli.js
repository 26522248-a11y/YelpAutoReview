#!/usr/bin/env node
'use strict';
// Entry point. stdout is reserved for exactly one JSON envelope (or the compact
// human view). This file only wires the process lifecycle to semantic exits.

const { runCli } = require('../src/cli/context');

const start = Date.now();

const { flushStdout } = require('../src/cli/output');

runCli(process.argv.slice(2))
  .then(async result => {
    const code = result && Number.isFinite(result.exit) ? result.exit : 0;
    process.exitCode = code;
    // Flush the whole envelope before exiting: a 25ms timer truncated JSON
    // larger than the pipe buffer on Windows.
    await flushStdout(2000);
    process.exit(code);
  })
  .catch(async err => {
    // Last-resort guard: never leak a stack trace into an agent's context.
    const json = process.argv.includes('--json') || process.env.AGENT_JSON === '1' || !process.stdout.isTTY;
    const env = {
      ok: false,
      cmd: 'unknown',
      code: (err && err.code) || 'UNKNOWN_ERROR',
      exit: 1,
      at: new Date().toISOString(),
      ms: Date.now() - start,
      summary: { error: 'bootstrap_failure' },
      error: { code: (err && err.code) || 'UNKNOWN_ERROR', message: String((err && err.message) || err).slice(0, 300) },
      next: ['node agent/bin/cli.js status --json'],
    };
    try {
      if (json) process.stdout.write(JSON.stringify(env) + '\n');
      else process.stderr.write(`FAIL bootstrap: ${env.error.message}\n`);
    } catch (e) { /* nothing left */ }
    await flushStdout(2000);
    process.exit(1);
  });
