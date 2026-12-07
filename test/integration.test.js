'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const RUN = path.join(ROOT, 'runner', 'run.js');

function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yelp-int-'));
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({
    paths: {
      proxies: path.join(dir, 'proxies.txt'),
      runs: path.join(dir, 'runs'),
      data: path.join(dir, 'data'),
      logs: path.join(dir, 'logs'),
      sources: path.join(dir, 'sources'),
      cache: path.join(dir, 'cache')
    }
  }));
  return { dir, config };
}

function list(dir, n) {
  const file = path.join(dir, 'list.txt');
  const rows = Array.from({ length: n }, (_, i) => `u${i}@example.com:pw${i}`);
  fs.writeFileSync(file, rows.join('\n') + '\n');
  return file;
}

function run(args, cwd) {
  const r = spawnSync(process.execPath, [RUN, ...args], { cwd: cwd || ROOT, encoding: 'utf8', timeout: 120000 });
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}

function lastJson(s) {
  const i = s.lastIndexOf('{');
  try { return JSON.parse(s.slice(s.indexOf('{', s.lastIndexOf('done') >= 0 ? s.lastIndexOf('done') : 0))); } catch (e) {
    try { return JSON.parse(s.slice(i)); } catch (e2) { return null; }
  }
}

function report(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'runs', 'report.json'), 'utf8'));
}

test('mixed mock run: every credential gets a verdict, exit 0', () => {
  const { dir, config } = workspace();
  const src = list(dir, 40);
  const r = run(['run', '--mock', '--config', config, '--source', src]);
  assert.equal(r.code, 0, r.err);
  const v = report(dir);
  assert.equal(v.total, 40);
  assert.equal(v.creds.filter(c => c.verdict === 'pending').length, 0);
  assert.equal(v.verdicts + v.unresolved, 40);
  assert.ok(v.hits.length >= 1);
});

test('idempotency: re-running a terminal list adds zero attempts', () => {
  const { dir, config } = workspace();
  const src = list(dir, 30);
  const first = run(['run', '--mock', '--mock-mode', 'all-invalid', '--config', config, '--source', src]);
  assert.equal(first.code, 0, first.err);
  const v1 = report(dir);
  const attempts1 = v1.creds.reduce((s, c) => s + c.attempts, 0);
  assert.equal(attempts1, 30);
  const second = run(['run', '--mock', '--mock-mode', 'all-invalid', '--config', config, '--source', src]);
  assert.equal(second.code, 0, second.err);
  const v2 = report(dir);
  const attempts2 = v2.creds.reduce((s, c) => s + c.attempts, 0);
  assert.equal(attempts2, 30, 'terminal rows must not be re-tested');
  assert.equal(v2.counts.invalid, 30);
});

test('crash/resume: no duplicate attempts, no lost rows', () => {
  const { dir, config } = workspace();
  const src = list(dir, 30);
  const crashed = run(['run', '--mock', '--mock-mode', 'all-invalid', '--crash-at', '9', '--config', config, '--source', src]);
  assert.notEqual(crashed.code, 0);
  const resumed = run(['run', '--mock', '--mock-mode', 'all-invalid', '--config', config, '--source', src]);
  assert.equal(resumed.code, 0, resumed.err);
  const v = report(dir);
  assert.equal(v.total, 30);
  assert.equal(v.counts.invalid, 30);
  assert.equal(v.creds.reduce((s, c) => s + c.attempts, 0), 30);
});

test('tainted session: link verdicts are retried, not trusted', () => {
  const { dir, config } = workspace();
  const src = list(dir, 12);
  const first = run(['run', '--mock', '--mock-mode', 'all-link', '--config', config, '--source', src]);
  assert.equal(first.code, 0, first.err);
  const v1 = report(dir);
  assert.equal(v1.tainted, 12);
  const second = run(['run', '--mock', '--mock-mode', 'all-link', '--config', config, '--source', src]);
  assert.equal(second.code, 0, second.err);
  const v2 = report(dir);
  assert.equal(v2.creds.reduce((s, c) => s + c.attempts, 0), 24, 'a tainted verdict must be re-queued');
});

test('cli: unknown flag fails closed instead of silently using defaults', () => {
  const { dir, config } = workspace();
  const src = list(dir, 2);
  const r = run(['run', '--mock', '--wokers', '3', '--config', config, '--source', src]);
  assert.equal(r.code, 5);
  assert.match(r.err, /unknown flag --wokers/);
});

test('take: a 10-row ask runs exactly 10 rows even with a 25-row chunk', () => {
  const { dir, config } = workspace();
  const src = list(dir, 30);
  const r = run(['run', '--mock', '--mock-mode', 'all-invalid', '--take', '10', '--chunk', '25', '--config', config, '--source', src]);
  assert.equal(r.code, 0, r.err);
  const v = report(dir);
  assert.equal(v.verdicts, 10);
  assert.equal(v.creds.filter(c => c.verdict === 'pending').length, 20);
});

test('dom drift and tz mismatch abort the chunk without a verdict', () => {
  for (const mode of ['dom-drift', 'tz-mismatch', 'session-mismatch']) {
    const { dir, config } = workspace();
    const src = list(dir, 8);
    const r = run(['run', '--mock', '--mock-mode', mode, '--config', config, '--source', src]);
    assert.equal(r.code, 4, `${mode}: ${r.err}`);
    const v = report(dir);
    assert.equal(v.total, 8);
    assert.equal(v.verdicts, 0, `${mode} must not record a verdict`);
  }
});

test('mid-chunk 407 stops the chunk and keeps earlier rows', () => {
  const { dir, config } = workspace();
  const src = list(dir, 10);
  const r = run(['run', '--mock', '--mock-mode', 'mid-407', '--config', config, '--source', src]);
  assert.notEqual(r.code, 0);
  const v = report(dir);
  assert.ok(v.total >= 5);
  assert.equal(v.counts.r407, 1);
});

test('two concurrent runs: second exits with the lock code', () => {
  const { dir, config } = workspace();
  const src = list(dir, 1);
  const lockFile = path.join(dir, 'data', 'lock.json');
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, host: os.hostname(), started: new Date().toISOString(), heartbeat: new Date().toISOString() }));
  const r = run(['run', '--mock', '--config', config, '--source', src]);
  assert.equal(r.code, 6, `${r.out}\n${r.err}`);
});
