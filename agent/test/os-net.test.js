'use strict';
// Commit 1: Windows OS / process lifecycle / network relay hygiene.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { PassThrough } = require('stream');

const { tmpDir, runCli, ROOT } = require('./helpers');
const { signalNames } = require('../src/cli/context');
const { pipeRelay, windowSizeFor } = require('../src/browser/loginfarm');
const { prepareProfileLaunch } = require('../src/ops/hygiene');
const { Forensics } = require('../src/core/forensics');

test('stdout flush delivers a >128KB JSON envelope intact through a pipe', () => {
  const probe = path.join(ROOT, 'agent', 'test', 'fixtures', 'flush-probe.js');
  const res = spawnSync(process.execPath, [probe], { encoding: 'utf8', timeout: 20000, windowsHide: true });
  assert.equal(res.status, 0, res.stderr);
  assert.ok(res.stdout.length > 128 * 1024, `stdout length ${res.stdout.length}`);
  const env = JSON.parse(res.stdout.trim());
  assert.equal(env.cmd, 'flush-probe');
  assert.equal(env.data.blob.length, 160 * 1024, 'no truncation at the pipe boundary');
});

test('SIGBREAK is a graceful stop signal only on Windows', () => {
  assert.deepEqual(signalNames('win32'), ['SIGINT', 'SIGTERM', 'SIGBREAK']);
  assert.deepEqual(signalNames('linux'), ['SIGINT', 'SIGTERM']);
  assert.deepEqual(signalNames('darwin'), ['SIGINT', 'SIGTERM']);
});

test('window size is deterministic per seed and not a single hardcoded size', () => {
  const a = windowSizeFor('user1@example.com');
  const b = windowSizeFor('user1@example.com');
  assert.deepEqual(a, b, 'same seed -> same size');
  const seen = new Set();
  for (const seed of ['a@x.com', 'b@x.com', 'c@x.com', 'd@x.com', 'e@x.com', 'f@x.com', 'g@x.com', 'h@x.com']) {
    seen.add(windowSizeFor(seed).join('x'));
  }
  assert.ok(seen.size > 1, 'multiple profiles must not share one window size');
  for (const [w, h] of [a, b]) {
    assert.ok(w >= 1366 && h >= 768, `${w}x${h} must be a desktop resolution`);
  }
});

test('prepareProfileLaunch removes a stale DevToolsActivePort and Singleton locks', () => {
  const dir = tmpDir('devtools-port');
  fs.writeFileSync(path.join(dir, 'DevToolsActivePort'), '51234\n/devtools/browser/abc\n');
  fs.writeFileSync(path.join(dir, 'SingletonLock'), 'old');
  const removed = prepareProfileLaunch(dir);
  assert.ok(removed.includes('DevToolsActivePort'));
  assert.ok(removed.includes('SingletonLock'));
  assert.equal(fs.existsSync(path.join(dir, 'DevToolsActivePort')), false);
});

test('relay destroys both ends on error, on close, and after the idle timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const live = new Set();
  const a = new PassThrough();
  const b = new PassThrough();
  let aDestroyed = 0;
  let bDestroyed = 0;
  a.on('close', () => { aDestroyed++; });
  b.on('close', () => { bDestroyed++; });
  pipeRelay(a, b, live);
  // idle: no traffic inside RELAY_IDLE_MS
  t.mock.timers.tick(76 * 1000);
  await new Promise(r => setImmediate(r));
  assert.equal(a.destroyed, true, 'client side destroyed on idle');
  assert.equal(b.destroyed, true, 'upstream side destroyed on idle');
  assert.equal(live.size, 0, 'live set released');

  // error on one side destroys the other
  const c = new PassThrough();
  const d = new PassThrough();
  pipeRelay(c, d, new Set());
  c.emit('error', new Error('boom'));
  await new Promise(r => setImmediate(r));
  assert.equal(d.destroyed, true, 'peer destroyed on error');
  t.mock.timers.reset();
});

test('forensics caps the raw body before sanitizing', async () => {
  const dir = tmpDir('forensics-cap');
  const f = new Forensics({ dir, maxBytes: 5000, maxNodes: 50, keep: 2 });
  try {
    const huge = '<html><body>' + '<div class="x">row</div>'.repeat(120000) + '</body></html>';
    assert.ok(huge.length > 2 * 1024 * 1024);
    const t0 = Date.now();
    const r = await f.saveDrift({ stage: 'cap', missing: ['x'], body: huge, account: 'a@b.c', target: 'biz-x' });
    const ms = Date.now() - t0;
    assert.ok(ms < 5000, `sanitize took ${ms}ms`);
    const html = fs.readFileSync(r.file, 'utf8');
    assert.ok(Buffer.byteLength(html) <= 200000 + 5000, 'snapshot stays bounded');
  } finally { f.close(); }
});

test('doctor warns about running as Administrator without leaking anything', () => {
  const res = runCli(['doctor', '--json', '--data', tmpDir('doctor-admin')]);
  const check = res.json.data.checks.find(c => c.name === 'windows_user');
  assert.ok(check, 'windows_user check present on win32');
  assert.equal(check.fatal, false);
  assert.equal(check.ok, true);
});
