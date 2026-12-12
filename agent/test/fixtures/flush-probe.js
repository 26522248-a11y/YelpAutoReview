'use strict';
// Emit a >128KB JSON envelope through the real stdout path, flush, then exit.
// The parent test reads stdout through a pipe and must receive the whole object.
// emit() is used directly so the fixture measures the pipe, not redactDeep's
// per-field maxString cap.
const { emit, flushStdout } = require('../../src/cli/output');

const big = 'x'.repeat(160 * 1024);
const env = {
  ok: true, cmd: 'flush-probe', code: 'OK', exit: 0,
  at: new Date().toISOString(), ms: 1,
  summary: { bytes: big.length }, data: { blob: big }, next: [],
};
emit(env, true);
flushStdout(2000).then(() => process.exit(0));
