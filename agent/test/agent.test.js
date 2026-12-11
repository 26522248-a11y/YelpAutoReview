'use strict';
// Offline test suite. No network, no Chrome, no real accounts: every test uses
// the mock adapter and a throwaway SQLite bridge under the OS temp dir.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const CLI = path.join(ROOT, 'agent', 'bin', 'cli.js');

const { parse, usageText } = require('../src/cli/args');
const { redactText, redactDeep, sanitizeHtml, shapeOf } = require('../src/core/redact');
const { Bridge } = require('../src/state/bridge');
const { SessionContext } = require('../src/state/session');
const { monoNow, sleep } = require('../src/core/util');
const { CircuitBreaker } = require('../src/core/breaker');
const { load: loadConfig } = require('../src/core/config');
const { Logger } = require('../src/core/log');
const { DaemonEngine } = require('../src/engines/daemonEngine');
const { OutboxWorker } = require('../src/ops/outbox');
const { BoundedBuffer } = require('../src/core/buffer');
const { AgentDaemon } = require('../src/ops/daemon');
const { RunLock } = require('../src/core/lock');
const { syncReview } = require('../src/state/legacySync');
const { isAgentChrome, pruneProfiles, launchStagger, removeProfileDir, isCdpDisconnectError } = require('../src/ops/chrome');
const { tlsOptions, orderHeaders } = require('../src/net/fingerprint');
const { YelpAdapter, classifyPageLoad } = require('../src/adapters/yelp');
const tls = require('tls');

let seq = 0;
function tmpDir(label) {
  const dir = path.join(os.tmpdir(), `agent-test-${process.pid}-${Date.now()}-${seq++}-${label}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function runCli(args, opts = {}) {
  const env = { ...process.env, AGENT_JSON: '1', ...(opts.env || {}) };
  for (const k of ['AGENT_MOCK_DRIFT', 'AGENT_MOCK_RATE', 'AGENT_MOCK_PROXY_DEAD', 'AGENT_MOCK_SESSION_EXPIRED', 'AGENT_MOCK_NEEDS_EMAIL', 'AGENT_MOCK_DELAY_MS']) {
    if (!(opts.env && k in opts.env)) delete env[k];
  }
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: opts.timeoutMs || 90000,
    windowsHide: true,
  });
  let json = null;
  try { json = JSON.parse(String(res.stdout || '').trim()); } catch (e) { json = null; }
  return { ...res, json, stdout: String(res.stdout || ''), stderr: String(res.stderr || '') };
}

function fixture(dir, n = 3) {
  const accounts = [];
  const targets = [];
  for (let i = 1; i <= n; i++) {
    accounts.push(`user${i}@example.com:pass${i}`);
    targets.push(`biz-${i}|1|5|This is a unique review number ${i} with enough words to pass the minimum length check easily.`);
  }
  fs.writeFileSync(path.join(dir, 'accounts.txt'), accounts.join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'targets.txt'), targets.join('\n') + '\n');
  return { accounts: path.join(dir, 'accounts.txt'), targets: path.join(dir, 'targets.txt') };
}

function pinDir(dir, n = 3) {
  const bridge = new Bridge(path.join(dir, 'bridge.db'), { leaseReconMs: 60000, leaseActionMs: 60000 });
  try {
    for (let i = 1; i <= n; i++) {
      bridge.upsertAccount({
        email: `user${i}@example.com`, pass: `pass${i}`, state: 'valid',
        city: 'San Francisco', tz: 'America/Los_Angeles', locale: 'en-US',
        stickyProxyId: '127.0.0.1:9000', profileDir: path.join(dir, 'profiles', `u${i}`),
        ageDays: 400 - i, hiddenRate: 0.01 * i,
      });
      bridge.upsertTarget({
        alias: `biz-${i}`, biz: `BIZ${i}`, name: `Biz ${i}`,
        city: 'San Francisco', tz: 'America/Los_Angeles',
        hoursJson: JSON.stringify({ open: 11, close: 21, days: [0, 1, 2, 3, 4, 5, 6] }),
        reviewCount: 200,
      });
    }
  } finally { bridge.close(); }
}

function seed(dir, n = 3) {
  const files = fixture(dir, n);
  pinDir(dir, n);
  const res = runCli(['seed', '--accounts', files.accounts, '--targets', files.targets, '--no-legacy', '--no-auto-enrich', '--all', '--data', dir, '--json']);
  assert.equal(res.status, 0, `seed failed: ${res.stdout} ${res.stderr}`);
  return res.json;
}

// ---------- unit: CLI parsing ----------

test('args: strict flags, no prompts, safe defaults', () => {
  const p = parse(['status']);
  assert.equal(p.cmd, 'status');
  assert.equal(parse([]).cmd, 'status');
  assert.throws(() => parse(['run', '--wat']), e => e.code === 'USAGE_ERROR');
  assert.throws(() => parse(['run', '--limit', 'abc']), e => e.code === 'USAGE_ERROR');
  assert.throws(() => parse(['run', '--limit']), e => e.code === 'USAGE_ERROR');
  assert.throws(() => parse(['run', '--all', '--limit', '3']), e => e.code === 'USAGE_ERROR');
  assert.throws(() => parse(['inspect', 'a', 'b']), e => e.code === 'USAGE_ERROR');
  const q = parse(['act', '--limit=3', '--account-id', 'a@b.c', '--dry-run']);
  assert.equal(q.flags.limit, 3);
  assert.equal(q.flags.accountId, 'a@b.c');
  assert.equal(q.flags.dryRun, true);
  assert.match(usageText(), /Exit codes: 0 ok \| 1 config\/usage \| 2 rate-limit\/timeout \| 3 schema drift \| 4 proxies\/sessions/);
});

// ---------- unit: redaction + sanitizer ----------

test('redaction masks cookies, bearer tokens, proxy credentials', () => {
  const text = 'cookie: zss=SECRET123; ys=abc\nAuthorization: Bearer abcdefghijklmnop\nhttp://user:pass@1.2.3.4:8000\nhost:9000:user:pass';
  const out = redactText(text);
  assert.ok(!out.includes('SECRET123'));
  assert.ok(!out.includes('abcdefghijklmnop'));
  assert.ok(!out.includes('user:pass@'));
  assert.ok(out.includes('1.2.3.4'));
  const deep = redactDeep({ password: 'hunter2', session: { cookies: [{ name: 'zss', value: 'x' }] }, nested: { token: 'abc' } });
  assert.equal(deep.password, '***');
  assert.equal(deep.session, '[masked]');
  assert.equal(deep.nested.token, '***');
});

test('HTML sanitizer removes scripts/styles/base64 and keeps structure', () => {
  const html = `<html><head><script>window.x="secret"</script><style>.a{background:url(data:image/png;base64,${'A'.repeat(400)})}</style></head>
    <body><main><form action="/writeareview" method="post"><input name="csrf" value="do-not-leak" type="hidden">
    <label for="rating">Rating</label><button type="submit" data-testid="submit-review">Post Review</button></form></main>
    <svg><path d="M0 0"/></svg></body></html>`;
  const out = sanitizeHtml(html, { maxNodes: 100 });
  assert.ok(!out.outline.includes('secret'));
  assert.ok(!out.outline.includes('AAAA'));
  assert.ok(!out.outline.includes('do-not-leak'));
  assert.ok(out.outline.includes('<form'));
  assert.ok(out.outline.includes('data-testid="submit-review"'));
  assert.ok(out.outline.includes('Rating'));
  const shape = shapeOf('<html><body>Log In</body></html>');
  assert.equal(shape.kind, 'html');
  assert.ok(shape.markers.includes('Log In'));
});

// ---------- unit: bridge idempotency + leases ----------

test('bridge: idempotent seed, exclusive claim, lease sweep, atomic completion', () => {
  const dir = tmpDir('bridge');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), { leaseReconMs: 1000, leaseActionMs: 1000 });
  try {
    const items = [{ account: 'a@b.c', target: 'biz-1', payload: { alias: 'biz-1', rating: 5, text: 'hello world this is text' } }];
    assert.equal(bridge.schemaVersion(), 6);
    assert.deepEqual(bridge.seedItems(items), { added: 1, skipped: 0 });
    assert.deepEqual(bridge.seedItems(items), { added: 0, skipped: 1 });

    const first = bridge.claim('recon', 'w1');
    const second = bridge.claim('recon', 'w2');
    assert.ok(first);
    assert.equal(second, null, 'second worker must not get a leased item');

    bridge.passRecon(first.id, {
      session: { proxy_url: 'direct://', user_agent: 'ua', cookies: [{ name: 'zss', value: 'x' }], created_at: Date.now(), expires_at: Date.now() + 60000 },
      facts: { alias: 'biz-1', biz: 'BIZ', rating: 5, text: 'hello world this is text' },
    });
    const action = bridge.claim('action', 'w1');
    assert.ok(action);
    bridge.completeAction(action.id, { verdict: 'created', encid: 'REV1', status: 200 });

    const stats = bridge.stats();
    assert.equal(stats.byState.ACTION_DONE, 1);
    assert.equal(stats.ready.action, 0);

    // Simulate a crashed worker: lease expires and the sweeper recovers the row.
    bridge.seedItems([{ account: 'c@d.e', target: 'biz-2', payload: { text: 'another suitable review body text' } }]);
    const leased = bridge.claim('recon', 'w3');
    // NTP wall-clock jump alone must not steal a live lease.
    bridge.db.prepare('UPDATE items SET lease_until=? WHERE id=?').run(Date.now() - 5000, leased.id);
    assert.equal(bridge.sweep(), 0);
    // The monotonic deadline is what actually expires the lease.
    bridge.db.prepare('UPDATE items SET lease_until_mono=? WHERE id=?').run(monoNow() - 5000, leased.id);
    assert.equal(bridge.sweep(), 1);
    assert.equal(bridge.get(leased.id).state, 'NEW');
  } finally {
    bridge.close();
  }
});

test('session TTL marks stale contexts expired without leaking values', () => {
  const ctx = new SessionContext({
    proxy_url: 'http://user:pass@1.2.3.4:8000',
    user_agent: 'ua',
    cookies: [{ name: 'zss', value: 'secret-cookie' }],
    created_at: Date.now() - 7200000,
    expires_at: Date.now() - 3600000,
  });
  assert.equal(ctx.expired(), true);
  const summary = ctx.summary();
  assert.equal(summary.cookies, 1);
  assert.ok(!JSON.stringify(summary).includes('secret-cookie'));
  assert.ok(!JSON.stringify(summary).includes('user:pass'));
});

// ---------- CLI end-to-end (mock adapter) ----------

test('run --offline: seed -> recon -> action, one JSON object, idempotent rerun', () => {
  const dir = tmpDir('e2e');
  seed(dir, 3);
  const res = runCli(['run', '--offline', '--limit', '3', '--rate', '20', '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.stdout.trim().split('\n').length, 1, 'stdout must be exactly one JSON line');
  assert.equal(res.json.exit, 0);
  assert.equal(res.json.data.action.done, 3);
  assert.equal(res.json.data.recon.passed, 3);

  const again = runCli(['run', '--offline', '--limit', '3', '--rate', '20', '--data', dir, '--json']);
  assert.equal(again.status, 0);
  assert.equal(again.json.data.action.mutated, 0, 'rerun must not mutate anything');

  const status = runCli(['status', '--data', dir, '--json']);
  assert.equal(status.json.data.counts.ACTION_DONE, 3);
});

test('run --dry-run plans from the DB and never touches the adapter', () => {
  const dir = tmpDir('dryreal');
  seed(dir, 1);
  const dry = runCli(['run', '--offline', '--limit', '1', '--rate', '20', '--dry-run', '--data', dir, '--json']);
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  assert.equal(dry.json.data.planOnly, true);
  assert.equal(dry.json.data.action.mutated, 0);
  assert.equal(dry.json.data.action.simulated, 0, 'a plan run must not run the action engine');
  assert.equal(dry.json.data.plan.length, 1, 'the NEW item is planned for recon');
  assert.deepEqual(Object.keys(dry.json.data.plan[0]).sort(),
    ['account', 'alias', 'blockReason', 'itemId', 'metro', 'pinnedProxy', 'policyPass', 'rating', 'softWarnings', 'stage', 'textLen'].sort());
  assert.equal(dry.json.data.plan[0].policyPass, true);
  const mid = runCli(['status', '--data', dir, '--json']);
  assert.equal(mid.json.data.counts.NEW, 1, 'a plan run must not claim or mutate the item');
  assert.equal(mid.json.data.counts.ACTION_DONE, 0);
  const real = runCli(['run', '--offline', '--limit', '1', '--rate', '20', '--data', dir, '--json']);
  assert.equal(real.status, 0, real.stdout + real.stderr);
  assert.equal(real.json.data.action.mutated, 1);
  assert.equal(real.json.data.action.done, 1);
});

test('guardrail: act without --limit stops at the default 10', () => {
  const dir = tmpDir('guard');
  seed(dir, 12);
  const recon = runCli(['recon', '--offline', '--all', '--data', dir, '--json']);
  assert.equal(recon.status, 0, recon.stdout + recon.stderr);
  const act = runCli(['act', '--offline', '--rate', '20', '--data', dir, '--json']);
  assert.equal(act.status, 0, act.stdout + act.stderr);
  assert.equal(act.json.data.action.mutated, 10);
  const status = runCli(['status', '--data', dir, '--json']);
  assert.equal(status.json.data.counts.ACTION_DONE, 10);
  // The remaining two are still ready; one may be sitting out a short proxy
  // pacing wait, so assert state rather than the exact ready counter.
  assert.equal(status.json.data.counts.RECON_PASSED + status.json.data.counts.ACTION_RETRY, 2);
});

test('SCHEMA_DRIFT -> exit 3, sanitized latest_drift.html, missing selectors', () => {
  const dir = tmpDir('drift');
  seed(dir, 2);
  const res = runCli(['run', '--offline', '--limit', '1', '--rate', '20', '--data', dir, '--json'], { env: { AGENT_MOCK_DRIFT: '1' } });
  assert.equal(res.status, 3, res.stdout + res.stderr);
  assert.equal(res.json.code, 'SCHEMA_DRIFT');
  const htmlFile = path.join(dir, 'debug_snapshots', 'latest_drift.html');
  const metaFile = path.join(dir, 'debug_snapshots', 'latest_drift.json');
  assert.ok(fs.existsSync(htmlFile));
  const html = fs.readFileSync(htmlFile, 'utf8');
  assert.ok(!/<script/i.test(html));
  assert.ok(!html.includes('do-not-leak'));
  assert.ok(!html.includes('AAAA'));
  assert.ok(html.includes('&lt;form'));
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  assert.ok(meta.missing.some(m => m.includes('createReview')));

  const inspect = runCli(['inspect', '--snapshot', '--lines', '20', '--data', dir, '--json']);
  assert.equal(inspect.status, 0);
  assert.equal(inspect.json.data.present, true);
  assert.ok(inspect.json.data.head.includes('form'));
});

test('RATE_LIMITED -> exit 2', () => {
  const dir = tmpDir('rate');
  seed(dir, 1);
  const res = runCli(['run', '--offline', '--limit', '1', '--rate', '20', '--data', dir, '--json'], { env: { AGENT_MOCK_RATE: '1' } });
  assert.equal(res.status, 2, res.stdout + res.stderr);
  assert.equal(res.json.code, 'RATE_LIMITED');
});

test('PROXY_DEAD -> exit 4', () => {
  const dir = tmpDir('proxy');
  seed(dir, 1);
  const res = runCli(['run', '--offline', '--limit', '1', '--rate', '20', '--data', dir, '--json'], { env: { AGENT_MOCK_PROXY_DEAD: '1' } });
  assert.equal(res.status, 4, res.stdout + res.stderr);
  assert.equal(res.json.exit, 4);
});

test('hard timeout: command exits 2 quickly and leaves a recoverable lease', () => {
  const dir = tmpDir('timeout');
  seed(dir, 1);
  const start = Date.now();
  const res = runCli(['run', '--offline', '--limit', '1', '--data', dir, '--json', '--timeout-ms', '700'], {
    env: { AGENT_MOCK_DELAY_MS: '5000' }, timeoutMs: 20000,
  });
  const elapsed = Date.now() - start;
  assert.equal(res.status, 2, res.stdout + res.stderr);
  assert.equal(res.json.timedOut, true);
  assert.ok(elapsed < 10000, `hard timeout took ${elapsed}ms`);
  const status = runCli(['status', '--data', dir, '--json']);
  assert.ok(status.json.data.leased + status.json.data.counts.RECON_LOCKED >= 1, 'crashed item must still be visible');
  const clean = runCli(['clean', '--data', dir, '--json']);
  assert.equal(clean.status, 0);
  const after = runCli(['status', '--data', dir, '--json']);
  assert.equal(after.json.data.counts.RECON_FAILED + after.json.data.counts.NEW, 1, 'sweep must release the lease');
});

test('pause blocks batches; resume clears both pause files', () => {
  const dir = tmpDir('pause');
  seed(dir, 1);
  assert.equal(runCli(['pause', '--reason', 'test', '--data', dir, '--json']).status, 0);
  const paused = runCli(['status', '--data', dir, '--json']);
  assert.equal(paused.json.data.paused.active, true);
  const blocked = runCli(['run', '--offline', '--limit', '1', '--data', dir, '--json']);
  assert.equal(blocked.status, 0);
  assert.equal(blocked.json.summary.paused, 'paused');
  assert.equal(runCli(['resume', '--data', dir, '--json']).status, 0);
  assert.equal(runCli(['status', '--data', dir, '--json']).json.data.paused.active, false);
});

test('clean --auto archives terminal rows and keeps the hot bridge small', () => {
  const dir = tmpDir('clean');
  seed(dir, 1);
  runCli(['run', '--offline', '--limit', '1', '--rate', '20', '--data', dir, '--json']);
  const dbFile = path.join(dir, 'bridge.db');
  const bridge = new Bridge(dbFile, {});
  try {
    bridge.db.prepare("UPDATE items SET updated_at=? WHERE state='ACTION_DONE'").run(Date.now() - 90 * 86400000);
  } finally {
    bridge.close();
  }
  const clean = runCli(['clean', '--auto', '--data', dir, '--json'], { timeoutMs: 120000 });
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  assert.ok(clean.json.summary.archived >= 1);
  assert.equal(clean.json.summary.integrity, 'ok');
  assert.equal(clean.json.summary.backup, 'ok');
  assert.ok(fs.existsSync(path.join(dir, 'backups')));
  const archiveDir = path.join(dir, 'archive');
  const files = fs.readdirSync(archiveDir);
  assert.ok(files.some(f => f.endsWith('.csv')));
  const status = runCli(['status', '--data', dir, '--json']);
  assert.equal(status.json.data.items.total, 0);
});

test('cli never waits on stdin', async () => {
  const dir = tmpDir('stdin');
  const child = spawn(process.execPath, [CLI, 'status', '--data', dir, '--json'], {
    cwd: ROOT, env: { ...process.env, AGENT_JSON: '1' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const exited = await new Promise(resolve => {
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) {} resolve(false); }, 8000);
    child.on('close', code => { clearTimeout(timer); resolve(code === 0); });
    // Deliberately leave stdin open: no command may block on it.
  });
  assert.equal(exited, true);
});

test('clean --auto never VACUUMs while active; explicit --vacuum does', () => {
  const dir = tmpDir('vacuum');
  seed(dir, 1);
  const auto = runCli(['clean', '--auto', '--data', dir, '--json'], { timeoutMs: 120000 });
  assert.equal(auto.status, 0, auto.stdout + auto.stderr);
  assert.equal(auto.json.summary.vacuum, 'skipped_active');
  const forced = runCli(['clean', '--vacuum', '--data', dir, '--json'], { timeoutMs: 120000 });
  assert.equal(forced.status, 0, forced.stdout + forced.stderr);
  assert.equal(forced.json.summary.vacuum, 'yes');
});

test('import-done locks stage v4 completed pairs as ACTION_DONE and never refires', () => {
  const stage = tmpDir('stage-src');
  const src = new Bridge(path.join(stage, 'bridge.db'), { leaseReconMs: 60000, leaseActionMs: 60000 });
  const completed = [
    { account: 'old@example.com', target: 'old-biz', encid: 'OLD-1' },
    { account: 'old2@example.com', target: 'old-biz-2', encid: 'OLD-2' },
  ];
  try {
    for (const c of completed) {
      const facts = { alias: c.target, biz: `BIZ-${c.encid}`, rating: 5, text: `completed history text for ${c.target} and long enough` };
      src.seedItems([{ account: c.account, target: c.target, payload: { ...facts, alias: c.target } }]);
      const recon = src.claim('recon', 'w');
      src.passRecon(recon.id, {
        session: { proxy_url: 'direct://', user_agent: 'ua', cookies: [{ name: 'zss', value: 'x' }], created_at: Date.now(), expires_at: Date.now() + 60000 },
        facts,
      });
      const act = src.claim('action', 'w');
      src.completeAction(act.id, { verdict: 'created', encid: c.encid, status: 200 });
    }
  } finally {
    src.close();
  }

  const dir = tmpDir('import-dst');
  // Simulate an already-seeded agent row for one pair: import must UPGRADE it,
  // not skip it (skipping would leave a NEW row that fires again).
  const dst = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    dst.seedItems([{ account: 'old@example.com', target: 'old-biz', payload: { alias: 'old-biz', text: 'pending duplicate text that must not fire' } }]);
  } finally {
    dst.close();
  }

  const first = runCli(['import-done', '--from-stage', stage, '--all', '--data', dir, '--json']);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(first.json.data.added, 1);
  assert.equal(first.json.data.upgraded, 1);
  const second = runCli(['import-done', '--from-stage', stage, '--all', '--data', dir, '--json']);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.equal(second.json.data.added, 0);
  assert.equal(second.json.data.upgraded, 0);
  assert.equal(second.json.data.skippedExisting, 2);

  const status = runCli(['status', '--data', dir, '--json']);
  assert.equal(status.json.data.counts.ACTION_DONE, 2);
  assert.equal(status.json.data.counts.NEW, 0);
  const run = runCli(['run', '--offline', '--limit', '2', '--data', dir, '--json']);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.equal(run.json.data.action.mutated, 0, 'imported history must never be re-fired');
});

test('chrome reaper only matches agent-owned login-farm profiles', () => {
  const own = path.join(ROOT, 'agent', 'data', 'tmp');
  const valid = `chrome.exe --user-data-dir=${path.join(own, 'yfarm-1-2-ab')} --proxy-server=http://127.0.0.1:25000 --remote-debugging-port=25001`;
  const personal = 'chrome.exe --user-data-dir=C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\User Data';
  const foreign = 'chrome.exe --user-data-dir=C:\\Windows\\Temp\\yfarm-1 --proxy-server=http://127.0.0.1:25000 --remote-debugging-port=25001';
  assert.equal(isAgentChrome({ pid: 1, cmd: valid }, { own: [own], legacy: [] }), true);
  assert.equal(isAgentChrome({ pid: 2, cmd: personal }, { own: [own], legacy: [] }), false);
  assert.equal(isAgentChrome({ pid: 3, cmd: foreign }, { own: [own], legacy: [] }), false);
});

test('profile pruner only removes stale agent profile dirs', () => {
  const root = tmpDir('profiles');
  const old = new Date(Date.now() - 3 * 3600e3);
  for (const name of ['yfarm-old-1', 'agent-chrome-old-1', 'Personal Chrome Data']) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.utimesSync(dir, old, old);
  }
  const removed = pruneProfiles({ ownRoot: root, maxAgeHours: 1 });
  assert.equal(removed.length, 2);
  assert.ok(!fs.existsSync(path.join(root, 'yfarm-old-1')));
  assert.ok(!fs.existsSync(path.join(root, 'agent-chrome-old-1')));
  assert.ok(fs.existsSync(path.join(root, 'Personal Chrome Data')));
});

test('chrome TLS fingerprint options are valid and headers ordered', () => {
  const opts = tlsOptions('chrome', 'www.yelp.com');
  assert.doesNotThrow(() => tls.createSecureContext(opts));
  assert.equal(opts.minVersion, 'TLSv1.2');
  assert.ok(String(opts.ciphers).includes('TLS_AES_128_GCM_SHA256'));
  const ordered = orderHeaders('chrome', { cookie: 'a=b', accept: '*/*', 'sec-ch-ua': '"x"', 'user-agent': 'ua' });
  assert.deepEqual(Object.keys(ordered).slice(0, 2), ['sec-ch-ua', 'user-agent']);
});

test('HTTP 200 without review_id never becomes ACTION_DONE', () => {
  const dir = tmpDir('noreviewid');
  seed(dir, 1);
  const res = runCli(['run', '--offline', '--limit', '1', '--rate', '20', '--data', dir, '--json'], {
    env: { AGENT_MOCK_MISSING_REVIEW: '1' },
  });
  assert.equal(res.status, 3, res.stdout + res.stderr);
  assert.equal(res.json.code, 'SCHEMA_DRIFT');
  const status = runCli(['status', '--data', dir, '--json']);
  assert.equal(status.json.data.counts.ACTION_DONE, 0);
  assert.equal(status.json.data.counts.QUARANTINE, 1);
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'debug_snapshots', 'latest_drift.json'), 'utf8'));
  assert.ok(meta.missing.some(m => m.includes('encid') || m.includes('review_id')));
});

test('adapter rejects a 200 success payload without review_id', () => {
  const a = Object.create(YelpAdapter.prototype);
  const body = JSON.stringify([{ data: { createReview: { code: 'OK' } } }]);
  assert.throws(
    () => a._classify(200, body, false, JSON.parse(body)),
    e => e.code === 'SCHEMA_DRIFT' && e.missing.some(x => x.includes('review')),
  );
  const good = JSON.stringify([{ data: { createReview: { code: 'OK', review: { encid: 'RID-1' } } } }]);
  const out = a._classify(200, good, false, JSON.parse(good));
  assert.equal(out.verdict, 'created');
  assert.equal(out.encid, 'RID-1');
});

test('action never prechecks with the author session', () => {
  const dir = tmpDir('precheck');
  const seeded = seed(dir, 1);
  const itemId = seeded.data.sample[0].id;
  const recon = runCli(['recon', '--offline', '--all', '--data', dir, '--json']);
  assert.equal(recon.status, 0, recon.stdout + recon.stderr);
  // The mock reports an existing review for this alias; a real precheck would
  // mark the item 'already' without mutating. The action must ignore it.
  const res = runCli(['act', '--offline', '--rate', '20', '--data', dir, '--json'], {
    env: { AGENT_MOCK_EXISTING: 'biz-1:EXIST-REVIEW-1' },
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.data.action.done, 1);
  assert.equal(res.json.data.action.already, 0);
  assert.equal(res.json.data.action.mutated, 1);
  const item = runCli(['inspect', '--id', itemId, '--data', dir, '--json']);
  assert.ok(item.json.data.result.encid, 'the created review carries its own encid');
});

test('chrome launch stagger delays overlapping launches', async () => {
  const dir = tmpDir('stagger');
  const cfg = {
    dataDir: dir,
    chrome: { launchMinMs: 40, launchMaxMs: 80, launchWindowMs: 60000, launchLockTtlMs: 5000 },
  };
  const a = await launchStagger({ cfg });
  const b = await launchStagger({ cfg });
  assert.equal(a.delayMs, 0);
  assert.ok(b.delayMs >= 40 && b.delayMs <= 80, `delay=${b.delayMs}`);
});

test('CDP disconnect errors and profile deletion are handled immediately', async () => {
  assert.equal(isCdpDisconnectError(new Error('Target closed')), true);
  assert.equal(isCdpDisconnectError(new Error('Execution context was destroyed.')), true);
  assert.equal(isCdpDisconnectError(new Error('Session closed')), true);
  assert.equal(isCdpDisconnectError(new Error('timeout')), false);
  const root = tmpDir('profiledel');
  const profile = path.join(root, 'yfarm-test-1');
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, 'lock'), 'x');
  assert.equal(await removeProfileDir(profile, { retries: 2, delayMs: 50 }), true);
  assert.equal(fs.existsSync(profile), false);
  const personal = path.join(root, 'Personal Chrome Data');
  fs.mkdirSync(personal, { recursive: true });
  assert.equal(await removeProfileDir(personal), false);
  assert.equal(fs.existsSync(personal), true);
});

test('per-target and per-proxy pacing reserve only one slot', () => {
  const dir = tmpDir('pacing');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.upsertTarget({ alias: 'biz-pace', biz: 'BIZ', name: 'Pace' });
    const t1 = bridge.reserveTarget('biz-pace', 60000);
    const t2 = bridge.reserveTarget('biz-pace', 60000);
    assert.equal(t1.reserved, true);
    assert.ok(t2.waitMs > 0);
    const p1 = bridge.reserveProxy('proxy-a', 60000);
    const p2 = bridge.reserveProxy('proxy-a', 60000);
    assert.equal(p1.reserved, true);
    assert.ok(p2.waitMs > 0);
    bridge.upsertAccount({ email: 'pace@example.com', pass: 'x', state: 'valid' });
    bridge.touchAccountAction('pace@example.com');
    assert.ok(bridge.accountCooldownWait('pace@example.com', 60000) > 0);
  } finally {
    bridge.close();
  }
});

test('same account cannot be claimed by two workers at once', () => {
  const dir = tmpDir('account-lock');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.seedItems([
      { account: 'same@example.com', target: 'biz-a', payload: { text: 'first valid review text here' } },
      { account: 'same@example.com', target: 'biz-b', payload: { text: 'second valid review text here' } },
    ]);
    const first = bridge.claim('recon', 'w1');
    const second = bridge.claim('recon', 'w2');
    assert.ok(first);
    assert.equal(second, null, 'same account must not be leased twice');
    assert.equal(bridge.actionBacklog(), 0);
    bridge.passRecon(first.id, {
      session: { proxy_url: 'direct://', user_agent: 'ua', cookies: [{ name: 'zss', value: 'x' }], created_at: Date.now(), expires_at: Date.now() + 60000 },
      facts: { alias: first.target, biz: 'BIZ', rating: 5, text: 'first valid review text here' },
    });
    assert.equal(bridge.actionBacklog(), 1);
    assert.ok(bridge.claim('recon', 'w2'), 'after release, the second item is claimable');
  } finally {
    bridge.close();
  }
});

test('a magic link rotates within the metro, renews its budget, never stops the account', async () => {
  const { ReconEngine } = require('../src/engines/recon');
  const { ProxyPool, parseProxies, parseProxyGeo } = require('../src/state/proxies');
  const dir = tmpDir('link-rotate');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = false;
  cfg.recon.linkMaxAttempts = 2;
  cfg.recon.linkRotateMs = 900000;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const profileDir = path.join(dir, 'profiles', 'rotate');
  const text = 'A review long enough to satisfy the recon contract and describe a real visit.';
  const seen = [];
  // Live pool format: geo + rotating session baked into a static credential.
  const proxies = new ProxyPool({
    items: parseProxies([
      'gw.example:7777:user-country-us-state-new_york-asn-1-session-aaa-lifetime-10:p',
      'gw.example:7777:user-country-us-state-new_york-asn-1-session-bbb-lifetime-10:p',
      'gw.example:7777:user-country-us-state-texas-asn-2-session-ccc-lifetime-10:p',
    ].join('\n')),
  });
  const pinned0 = proxies.items[0].key;
  const adapter = {
    login: async (opts) => {
      seen.push(opts.proxy && opts.proxy.key);
      return { row: { state: 'link' }, browser: null };
    },
    close() {},
  };
  try {
    bridge.upsertAccount({
      email: 'rotate@example.com', pass: 'p', state: 'valid',
      city: 'New York', tz: 'America/New_York', locale: 'en-US',
      stickyProxyId: pinned0, profileDir,
    });
    bridge.upsertTarget({ alias: 'biz-rot', biz: 'BIZ-ROT', name: 'A', city: 'New York', hoursJson: JSON.stringify({ open: 11, close: 21, days: [0, 1, 2, 3, 4, 5, 6] }), reviewCount: 10 });
    bridge.seedItems([{ account: 'rotate@example.com', target: 'biz-rot', payload: { alias: 'biz-rot', rating: 5, text } }]);
    const engine = new ReconEngine({
      cfg, bridge, adapter, proxies, forensics: null,
      log: { debug() {}, info() {}, warn() {}, error() {} },
      offline: false, keepBrowser: false, browserSessions: new Map(),
    });
    const itemId = bridge.db.prepare('SELECT id FROM items').get().id;
    const runTick = async () => {
      const res = await engine.tick('w');
      const row = bridge.get(itemId);
      bridge.db.prepare('UPDATE items SET next_run_at=0 WHERE id=?').run(itemId);
      return { res, row };
    };

    const first = await runTick();
    assert.equal(first.res.state, 'RECON_FAILED', 'a dirty exit must not quarantine the item');
    assert.equal(first.res.code, 'LINK_ROTATE_RETRY');
    assert.ok(Number(first.row.next_run_at) - Date.now() >= 900000 - 2000, 'link retry must park on the long backoff');
    const acc1 = bridge.getAccount('rotate@example.com');
    assert.equal(acc1.state, 'valid', 'account must stay usable while chasing exits');
    assert.equal(acc1.link_attempts, 1, 'the budget is counted on the account');
    assert.equal(acc1.sticky_proxy_id, proxies.items[1].key, 'retry must leave through another in-state exit');
    assert.equal(parseProxyGeo(proxies.byId(acc1.sticky_proxy_id)).state, 'new york', 'the new exit keeps the two-word metro state');
    assert.equal(parseProxyGeo(proxies.byId(acc1.sticky_proxy_id)).session, 'bbb');

    const second = await runTick();
    assert.equal(second.res.code, 'LINK_ROTATE_RETRY', 'budget renews instead of becoming a state');
    assert.equal(second.res.state, 'RECON_FAILED');
    const acc2 = bridge.getAccount('rotate@example.com');
    assert.equal(acc2.state, 'valid', 'magic link never writes needs_email');
    assert.equal(acc2.link_attempts, 0, 'the budget renews after linkMaxAttempts');
    assert.ok(Number(second.row.next_run_at) - Date.now() >= 900000 * 3 - 2000, 'renewal parks for 3x the backoff');
    assert.deepEqual(seen, [pinned0, proxies.items[1].key], 'each retry logs in on the exit it was pinned to');
  } finally { bridge.close(); }
});

test('a new item cannot reset the account magic-link budget', async () => {
  const { ReconEngine } = require('../src/engines/recon');
  const dir = tmpDir('link-budget');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = false;
  cfg.recon.linkMaxAttempts = 2;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const text = 'A review long enough to satisfy the recon contract and describe a real visit.';
  let minted = 0;
  const proxies = {
    byId: id => ({ key: String(id), host: '10.0.0.1', port: 9000, u: `u-${id}`, kind: 'http', explicit: false }),
    healthFor: () => ({ alive: true, dead: false, missing: false, until: 0 }),
    report: () => {},
    pick: ({ city }) => ({ key: `px-${++minted}`, host: '10.0.0.1', port: 9000, kind: 'http', u: `s-${minted}-city-${String(city).toLowerCase()}` }),
  };
  const adapter = { login: async () => ({ row: { state: 'link' }, browser: null }), close() {} };
  try {
    bridge.upsertAccount({
      email: 'budget@example.com', pass: 'p', state: 'valid',
      city: 'Norfolk', tz: 'America/New_York', locale: 'en-US',
      stickyProxyId: 'px-0', profileDir: path.join(dir, 'profiles', 'budget'),
    });
    const hours = JSON.stringify({ open: 11, close: 21, days: [0, 1, 2, 3, 4, 5, 6] });
    bridge.upsertTarget({ alias: 'biz-a', biz: 'BIZ-A', name: 'A', city: 'Norfolk', hoursJson: hours, reviewCount: 10 });
    bridge.upsertTarget({ alias: 'biz-b', biz: 'BIZ-B', name: 'B', city: 'Norfolk', hoursJson: hours, reviewCount: 10 });
    const engine = new ReconEngine({
      cfg, bridge, adapter, proxies, forensics: null,
      log: { debug() {}, info() {}, warn() {}, error() {} },
      offline: false, keepBrowser: false, browserSessions: new Map(),
    });

    bridge.seedItems([{ account: 'budget@example.com', target: 'biz-a', payload: { alias: 'biz-a', rating: 5, text } }]);
    const first = await engine.tick('w');
    assert.equal(first.code, 'LINK_ROTATE_RETRY');
    assert.equal(bridge.getAccount('budget@example.com').link_attempts, 1);

    bridge.seedItems([{ account: 'budget@example.com', target: 'biz-b', payload: { alias: 'biz-b', rating: 5, text } }]);
    const second = await engine.tick('w');
    assert.equal(second.code, 'LINK_ROTATE_RETRY', 'a fresh item must not grant a fresh budget');
    assert.equal(bridge.get(second.id).state, 'RECON_FAILED');
    assert.equal(bridge.get(first.id).state, 'RECON_FAILED', 'the first item is not sacrificed either');
    assert.equal(bridge.getAccount('budget@example.com').state, 'valid', 'magic link never becomes account state');
    assert.equal(bridge.getAccount('budget@example.com').link_attempts, 0, 'the counter renews');
  } finally { bridge.close(); }
});

test('a magic link parks as retryable when no same-metro exit can be proven', async () => {
  const { ReconEngine } = require('../src/engines/recon');
  const cases = [
    { label: 'explicit-static', byId: id => ({ key: String(id), host: '10.0.0.1', port: 9000, kind: 'http', u: 'u', explicit: true }), pick: () => ({ key: 'px-1', host: '10.0.0.1', port: 9000, kind: 'http', u: 's-1-city-norfolk' }) },
    { label: 'no-city-suffix', byId: id => ({ key: String(id), host: '10.0.0.1', port: 9000, kind: 'http', u: 'u', explicit: false }), pick: () => ({ key: 'px-1', host: '10.0.0.1', port: 9000, kind: 'http', u: 's-1' }) },
  ];
  for (const c of cases) {
    const dir = tmpDir(`link-nometro-${c.label}`);
    const cfg = loadConfig({ dataDir: dir });
    cfg.offline = false;
    cfg.recon.linkMaxAttempts = 2;
    const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
    const text = 'A review long enough to satisfy the recon contract and describe a real visit.';
    const proxies = {
      byId: c.byId, pick: c.pick, report: () => {},
      healthFor: () => ({ alive: true, dead: false, missing: false, until: 0 }),
    };
    const adapter = { login: async () => ({ row: { state: 'link' }, browser: null }), close() {} };
    try {
      bridge.upsertAccount({
        email: 'nometro@example.com', pass: 'p', state: 'valid',
        city: 'Norfolk', tz: 'America/New_York', locale: 'en-US',
        stickyProxyId: 'px-0', profileDir: path.join(dir, 'profiles', 'nometro'),
      });
      bridge.upsertTarget({ alias: 'biz-nm', biz: 'BIZ-NM', name: 'N', city: 'Norfolk', hoursJson: JSON.stringify({ open: 11, close: 21, days: [0, 1] }), reviewCount: 10 });
      bridge.seedItems([{ account: 'nometro@example.com', target: 'biz-nm', payload: { alias: 'biz-nm', rating: 5, text } }]);
      const engine = new ReconEngine({
        cfg, bridge, adapter, proxies, forensics: null,
        log: { debug() {}, info() {}, warn() {}, error() {} },
        offline: false, keepBrowser: false, browserSessions: new Map(),
      });
      const res = await engine.tick('w');
      assert.equal(res.code, 'LINK_ROTATE_RETRY', `${c.label}: never rotate without a metro guarantee`);
      assert.equal(res.state, 'RECON_FAILED', `${c.label}: the item stays retryable`);
      const acc = bridge.getAccount('nometro@example.com');
      assert.equal(acc.state, 'valid', `${c.label}: magic link is never an account state`);
      assert.equal(acc.sticky_proxy_id, 'px-0', `${c.label}: no unverifiable re-pin`);
    } finally { bridge.close(); }
  }
});

test('LINK_ROTATE_RETRY never feeds the recon breaker', () => {
  const { Orchestrator } = require('../src/engines/orchestrator');
  const cfg = loadConfig({ dataDir: tmpDir('link-breaker') });
  const orchestrator = new Orchestrator({
    cfg,
    bridge: { kvGet: () => null, kvSet: () => {} },
    runtime: {},
    log: { debug() {}, info() {}, warn() {}, error() {} },
  });
  for (let i = 0; i < 30; i++) {
    orchestrator._record('recon', { state: 'RECON_FAILED', code: 'LINK_ROTATE_RETRY' });
  }
  const snap = orchestrator.breakers.recon.snapshot();
  assert.equal(snap.state, 'CLOSED', 'link chasing must not open the shared recon breaker');
  assert.equal(snap.samples, 0, 'link chasing must not count as an infrastructure sample');
  assert.equal(snap.trips, 0);
});

test('"sending a login link" is classified as a magic link, not noise', () => {
  const { classifyLoginResponse } = require('../src/browser/loginfarm');
  assert.equal(classifyLoginResponse({ status: 200, text: 'Sending a login link to your email', js: null }), 'link');
  assert.equal(classifyLoginResponse({ status: 200, text: 'Sending a magic link', js: null }), 'link');
  assert.equal(classifyLoginResponse({ status: 200, text: '', js: { require_link: true } }), 'link');
  assert.equal(classifyLoginResponse({ status: 200, text: 'Unable to log you in', js: null }), 'unable');
});

test('the magic-link counter lives on the account and survives upserts', () => {
  const dir = tmpDir('link-counter');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.upsertAccount({ email: 'count@example.com', pass: 'p', state: 'valid', city: 'Norfolk' });
    assert.equal(bridge.recordLinkAttempt('count@example.com'), 1);
    assert.equal(bridge.recordLinkAttempt('count@example.com'), 2);
    bridge.upsertAccount({ email: 'count@example.com', stickyProxyId: 'px-9' });
    assert.equal(bridge.getAccount('count@example.com').link_attempts, 2, 'routine upserts keep the budget');
    bridge.clearLinkAttempts('count@example.com');
    assert.equal(bridge.getAccount('count@example.com').link_attempts, 0);
  } finally { bridge.close(); }
});

test('the gateway city slug is shared by pick and the rotation verifier', () => {
  const { ProxyPool, citySlug, citySuffix, parseProxies, parseProxyGeo } = require('../src/state/proxies');
  assert.equal(citySlug('New York'), 'new_york');
  assert.equal(citySuffix('New York'), '-city-new_york');
  assert.equal(citySuffix('Virginia Beach'), '-city-virginia_beach');
  assert.equal(citySuffix('Norfolk'), '-city-norfolk');
  assert.equal(citySuffix(''), '');
  const pool = new ProxyPool({
    items: [{ host: 'gw.example', port: 7777, u: 'user', p: 'p', kind: 'http', explicit: false, key: 'gw|http|abc' }],
  });
  const px = pool.pick({ city: 'New York', ttl: 60 });
  assert.ok(px.u.includes('-city-new_york'), 'pick must embed the same slug the verifier checks');

  // Live pool format: geo/session are baked into the static credential.
  const live = new ProxyPool({
    items: parseProxies([
      'gw.example:7777:user-country-us-state-new_york-asn-1-session-aaa-lifetime-10:p',
      'gw.example:7777:user-country-us-state-new_york-asn-1-session-bbb-lifetime-10:p',
      'gw.example:7777:user-country-us-state-virginia-asn-1-session-ccc-lifetime-10:p',
    ].join('\n')),
  });
  assert.deepEqual(parseProxyGeo(live.items[0]), { country: 'us', state: 'new york', session: 'aaa' });
  const next = live.pickSameGeo({ state: 'new york', country: 'us', excludeKey: live.items[0].key });
  assert.equal(next.key, live.items[1].key, 'same-state rotation must skip the pinned exit and other states');
  assert.equal(live.pickSameGeo({ state: 'new york', country: 'us', excludeKey: live.items[1].key }).key, live.items[0].key);
  assert.equal(live.pickSameGeo({ state: 'virginia', country: 'us', excludeKey: live.items[2].key }), null);
  assert.equal(live.pickSameGeo({ state: null }), null);
});

test('a normal seed never unlocks a needs_email account', () => {
  const dir = tmpDir('seed-lock');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.upsertAccount({ email: 'locked@example.com', pass: 'p', state: 'needs_email', city: 'Norfolk', linkAttempts: 2 });
  } finally { bridge.close(); }
  const accFile = path.join(dir, 'accounts.txt');
  fs.writeFileSync(accFile, 'locked@example.com:p\n');
  const run = runCli(['seed', '--accounts', accFile, '--accounts-only', '--no-legacy', '--limit', '1', '--data', dir, '--json']);
  assert.equal(run.status, 0, JSON.stringify(run.json && run.json.error));
  const check = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const acc = check.getAccount('locked@example.com');
    assert.equal(acc.state, 'needs_email', 'job loading must not bypass the block');
    assert.equal(acc.link_attempts, 2, 'the magic-link budget survives a normal seed');
  } finally { check.close(); }
});

test('retry-dead is the explicit unlock for a needs_email account', () => {
  const dir = tmpDir('unlock');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.upsertAccount({ email: 'unlock@example.com', pass: 'p', state: 'needs_email', linkAttempts: 2 });
    bridge.upsertTarget({ alias: 'biz-u', biz: 'BIZ-U', name: 'U', city: 'Norfolk', hoursJson: JSON.stringify({ open: 11, close: 21, days: [0, 1] }), reviewCount: 1 });
    bridge.seedItems([{ account: 'unlock@example.com', target: 'biz-u', payload: { alias: 'biz-u', rating: 5, text: 'A review long enough to satisfy the recon contract.' } }]);
    const item = bridge.db.prepare('SELECT id FROM items').get();
    bridge.claim('recon', 'w');
    bridge.failRecon(item.id, { code: 'NEEDS_EMAIL', message: 'link', quarantine: true });
    bridge.reset(item.id);
    const acc = bridge.getAccount('unlock@example.com');
    assert.equal(acc.state, 'new', 'explicit retry-dead lifts the block');
    assert.equal(acc.link_attempts, 0, 'and starts a fresh magic-link budget');
    assert.equal(bridge.get(item.id).state, 'NEW');
  } finally { bridge.close(); }
});

test('magic links never become an account state or quarantine the item', () => {
  const dir = tmpDir('linkcap');
  seed(dir, 1);
  for (let i = 1; i <= 2; i++) {
    const run = runCli(['recon', '--offline', '--limit', '1', '--data', dir, '--json'], { env: { AGENT_MOCK_LINK: '1' } });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const status = runCli(['status', '--data', dir, '--json']);
    assert.equal(status.json.data.counts.RECON_FAILED, 1, 'the item stays retryable');
    assert.equal(status.json.data.counts.QUARANTINE, 0, 'magic link must never quarantine');
    const b = new Bridge(path.join(dir, 'bridge.db'), {});
    try {
      b.db.prepare('UPDATE items SET next_run_at=0').run();
      assert.equal(b.getAccount('user1@example.com').state, 'valid', 'magic link is not an account state');
      assert.equal(b.getAccount('user1@example.com').link_attempts, i === 1 ? 1 : 0);
    } finally { b.close(); }
  }
});

test('config forces leases above login/create timeouts', () => {
  const cfg = loadConfig({ dataDir: tmpDir('cfg-lease') });
  assert.ok(cfg.bridge.leaseReconMs >= cfg.timeouts.loginMs + 60000);
  assert.ok(cfg.bridge.leaseActionMs >= Math.max(cfg.timeouts.createMs, cfg.timeouts.browserCreateMs) + 60000);
  assert.equal(cfg.adapters.actionTransport, 'browser');
});

test('logger rotation lock prevents a multi-process rename race', () => {
  const dir = tmpDir('loglock');
  const logger = new Logger({ dir, maxBytes: 120, keep: 2, level: 'info' });
  assert.ok(logger.file);
  const lock = `${logger.file}.rotate.lock`;
  fs.writeFileSync(lock, 'held');
  assert.doesNotThrow(() => logger.info('big_event', { value: 'x'.repeat(400) }));
  assert.equal(fs.existsSync(lock), true, 'foreign lock must not be deleted');
  fs.unlinkSync(lock);
  assert.doesNotThrow(() => logger.info('rotate_now', { value: 'y'.repeat(400) }));
});

test('circuit breaker state survives a process restart', () => {
  const first = new CircuitBreaker('action', { window: 3, minSamples: 3, errorRate: 0.5, baseMs: 1000 });
  first.record(false, 'NETWORK_TIMEOUT');
  first.record(false, 'NETWORK_TIMEOUT');
  first.record(false, 'NETWORK_TIMEOUT');
  assert.equal(first.state, 'OPEN');
  const second = new CircuitBreaker('action', { window: 3, minSamples: 3, errorRate: 0.5 });
  second.restore(JSON.parse(JSON.stringify(first.toJSON())));
  assert.equal(second.state, 'OPEN');
  assert.equal(second.snapshot().samples, 3);
});

test('a stale persisted breaker does not leak CIRCUIT_OPEN into a new one-shot run', () => {
  const persisted = {
    state: 'OPEN', trips: 2, openedAt: Date.now() - 600000, openUntil: Date.now() + 60000,
    probes: 0, lastCode: 'CHALLENGE_BLOCKED',
    buf: [{ ok: false, code: 'TIMEOUT', t: Date.now() - 600000 }],
  };
  const stale = new CircuitBreaker('action', { window: 3, minSamples: 3, errorRate: 0.5, staleAfterMs: 300000 });
  stale.restore(JSON.parse(JSON.stringify(persisted)));
  assert.equal(stale.state, 'CLOSED');
  assert.equal(stale.trips, 0);
  assert.equal(stale.snapshot().samples, 0);
  // An open window that already elapsed is equally meaningless.
  const elapsed = new CircuitBreaker('action', { window: 3, minSamples: 3, errorRate: 0.5 });
  elapsed.restore({ ...persisted, openedAt: Date.now() - 9000, openUntil: Date.now() - 1000 });
  assert.equal(elapsed.state, 'CLOSED');
  // A window that is still running is still honoured.
  const live = new CircuitBreaker('action', { window: 3, minSamples: 3, errorRate: 0.5, staleAfterMs: 300000 });
  live.restore({ ...persisted, openedAt: Date.now() - 1000, openUntil: Date.now() + 60000 });
  assert.equal(live.state, 'OPEN');
  assert.equal(live.allow(), false);
});

test('--reset-breaker is a real flag on the mutating commands', () => {
  const a = parse(['run', '--limit', '1', '--reset-breaker', '--json']);
  assert.equal(a.flags.resetBreaker, true);
  assert.equal(parse(['act', '--reset-breaker']).flags.resetBreaker, true);
  assert.throws(() => parse(['status', '--reset-breaker']), /unknown flag/i);
});

test('a 200 OK Yelp page with the DataDome sensor is not a challenge', () => {
  const body = 'x'.repeat(60000);
  const html = `<!doctype html><html data-cookbook-theme="light"><head>
    <title>Ling Ling's Dim Sum & Bakery - Norfolk, VA - Yelp</title>
    <script src="https://js.datadome.co/tags.js"></script>
    <script>window.__DATADOME__ = {"ddjskey":"abc","datadome":"sensor"};</script>
    </head><body><div id="yelp-main">${body}</div></body></html>`;
  assert.equal(classifyPageLoad({ status: 200, html, url: 'https://www.yelp.com/writeareview/biz/x' }).code, null);
  // Real Yelp writeareview shell (the 256 KB page from the failed run).
  const war = `<!doctype html><html data-cookbook-theme="light"><head><title>· Write a Review - Yelp</title>
    <script src="https://js.datadome.co/tags.js"></script></head>
    <body><div id="header">Write a review</div><div id="main">${body}</div></body></html>`;
  assert.equal(classifyPageLoad({ status: 200, html: war, url: 'https://www.yelp.com/writeareview' }).code, null);
});

test('a real DataDome interstitial is still a challenge', () => {
  const captcha = `<html><head><title>Access to this page has been denied</title></head><body>
    <iframe src="https://geo.captcha-delivery.com/captcha/?initialCid=abc"></iframe>
    <p>Please verify you are a human.</p></body></html>`;
  assert.equal(classifyPageLoad({ status: 200, html: captcha }).code, 'CHALLENGE_BLOCKED');
  // Large page with the interstitial host but no Yelp structure.
  const bigCaptcha = `<html><body><iframe src="https://geo.captcha-delivery.com/captcha/"></iframe>${'x'.repeat(50000)}</body></html>`;
  assert.equal(classifyPageLoad({ status: 200, html: bigCaptcha }).code, 'CHALLENGE_BLOCKED');
  // Hard 403 stays a challenge regardless of size.
  assert.equal(classifyPageLoad({ status: 403, html: 'x'.repeat(60000) }).code, 'CHALLENGE_BLOCKED');
});

test('_waitStable accepts an interactive document with a rendered body', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  const state = JSON.stringify({
    url: 'https://www.yelp.com/biz/x', title: 'X - Yelp', status: 200,
    readyState: 'interactive', bytes: 250000, hasBody: true, bodyLen: 4200,
  });
  const B = { ev: async (lane, expr) => (/querySelector/.test(expr) ? true : state) };
  const t0 = Date.now();
  const last = await adapter._waitStable(B, {}, { timeoutMs: 5000, marker: 'h1' });
  assert.equal(last.readyState, 'interactive');
  assert.ok(Date.now() - t0 < 3000, 'must not sit out the full timeout on interactive');
});

test('journey records the URL it was navigating to before a timeout', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  adapter.log = { debug() {}, info() {}, warn() {}, error() {} };
  adapter.cfg = { chrome: { cdpNavMs: 1500, dwellMinMs: 0, dwellMaxMs: 1, stepWaitMs: 1000 } };
  const B = {
    send: async () => { throw new Error('hard timeout after 20000ms'); },
    ev: async () => null,
  };
  const out = await adapter._browseJourney(B, { sid: 's' }, 's', { id: 'x', alias: 'biz-x', city: 'Norfolk' }, 1500);
  assert.equal(out.journey.ok, false);
  assert.equal(out.journey.steps.length, 1);
  assert.match(out.journey.steps[0].url, /\/search\?find_desc=biz%20x/);
  assert.equal(out.journey.steps[0].readyState, 'navigate_failed');
});

test('single worker processes queued actions sequentially', async () => {
  const dir = tmpDir('slots');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  cfg.action.proxyCooldownMs = 0;
  cfg.action.targetCooldownMs = 0;
  cfg.action.accountCooldownMs = 0;
  cfg.action.ratePerSec = 100;
  cfg.recon.concurrency = 1;
  cfg.timeouts.idlePollMs = 50;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), { leaseReconMs: 60000, leaseActionMs: 60000 });
  const active = { n: 0, max: 0 };
  const adapter = {
    listMyReviews: async () => [],
    verify: async () => [],
    create: async () => {
      active.n++;
      active.max = Math.max(active.max, active.n);
      await sleep(300);
      active.n--;
      return { status: 200, verdict: 'created', encid: 'R-' + Math.random().toString(36).slice(2), shape: {} };
    },
    close() {},
  };
  const engine = new DaemonEngine({
    cfg, bridge, adapterFactory: () => adapter, proxies: null,
    forensics: null, log: { debug() {}, info() {}, warn() {}, error() {} }, offline: true,
  });
  try {
    for (let i = 0; i < 2; i++) {
      bridge.upsertTarget({ alias: `biz-slot-${i}`, biz: `BIZ${i}`, name: 'Slot', city: 'San Francisco', hoursJson: JSON.stringify({ open: 11, close: 21, days: [0, 1, 2, 3, 4, 5, 6] }) });
      bridge.upsertAccount({ email: `slot${i}@example.com`, pass: 'x', state: 'valid', city: 'San Francisco', tz: 'America/Los_Angeles', stickyProxyId: '127.0.0.1:9000' });
      bridge.seedItems([{ account: `slot${i}@example.com`, target: `biz-slot-${i}`, payload: { text: `valid review text number ${i}` } }]);
      const it = bridge.claim('recon', 'setup');
      bridge.passRecon(it.id, {
        session: { proxy_url: 'direct://', user_agent: 'ua', cookies: [{ name: 'zss', value: 'x' }], created_at: Date.now(), expires_at: Date.now() + 600000 },
        facts: { alias: it.target, biz: `BIZ${i}`, rating: 5, text: `valid review text number ${i}` },
      });
    }
    const run = engine.run();
    const until = Date.now() + 6000;
    while (bridge.stats().byState.ACTION_DONE < 2 && Date.now() < until) await sleep(50);
    engine.stop();
    await run;
    assert.equal(bridge.stats().byState.ACTION_DONE, 2);
    assert.equal(active.max, 1, 'the worker must never overlap two actions');
  } finally {
    engine.stop();
    bridge.close();
  }
});

test('outbox failure never rolls back an ACTION_DONE and retries later', async () => {
  const dir = tmpDir('outbox');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), { leaseReconMs: 60000, leaseActionMs: 60000 });
  try {
    bridge.upsertTarget({ alias: 'biz-out', biz: 'BIZ', name: 'Out' });
    bridge.seedItems([{ account: 'out@example.com', target: 'biz-out', payload: { text: 'valid outbox review text' } }]);
    const recon = bridge.claim('recon', 'w');
    bridge.passRecon(recon.id, {
      session: { proxy_url: 'direct://', user_agent: 'ua', cookies: [{ name: 'zss', value: 'x' }], created_at: Date.now(), expires_at: Date.now() + 60000 },
      facts: { alias: 'biz-out', biz: 'BIZ', rating: 5, text: 'valid outbox review text' },
    });
    const action = bridge.claim('action', 'w');
    bridge.completeAction(action.id, { verdict: 'created', encid: 'OUT-1', status: 200 });
    assert.equal(bridge.get(action.id).state, 'ACTION_DONE');
    assert.equal(bridge.outboxBacklog(), 1);

    let fail = true;
    const worker = new OutboxWorker({
      bridge,
      handler: async () => { if (fail) throw new Error('network down'); },
      log: { info() {}, warn() {}, error() {} },
    });
    await worker.drainOnce();
    assert.equal(bridge.get(action.id).state, 'ACTION_DONE');
    assert.equal(bridge.outboxBacklog(), 1);
    bridge.db.prepare('UPDATE outbox SET next_at=0').run();
    fail = false;
    await worker.drainOnce();
    assert.equal(bridge.outboxBacklog(), 0);
  } finally {
    bridge.close();
  }
});

test('daemon lock guard reacquires a deleted single-writer lock', () => {
  const dir = tmpDir('lockguard');
  const cfg = loadConfig({ dataDir: dir });
  const d = new AgentDaemon({ cfg, ops: { runner: {}, telemetry: {}, watchdog: {} } });
  d.log = { info() {}, warn() {}, error() {} };
  d.engine = { paused: false, pause() { this.paused = true; } };
  d.lock = new RunLock(cfg.lockFile, { cmd: 'daemon', owner: 'pid:guard', ttlMs: 60000 }).acquire();
  try {
    fs.unlinkSync(cfg.lockFile);
    assert.equal(d._lockGuardOnce(), true);
    assert.ok(fs.existsSync(cfg.lockFile));
  } finally {
    d.lock.release();
  }
});

test('legacy outbox sync is idempotent and updates queue/account once', () => {
  const { DatabaseSync } = require('node:sqlite');
  const dir = tmpDir('legacy-sync');
  const legacyDir = path.join(dir, 'legacy');
  fs.mkdirSync(legacyDir, { recursive: true });
  const db = new DatabaseSync(path.join(legacyDir, 'state.db'));
  try {
    db.exec('CREATE TABLE records (id INTEGER PRIMARY KEY AUTOINCREMENT, store TEXT NOT NULL, key TEXT, json TEXT NOT NULL)');
    const put = (store, key, obj) => db.prepare('INSERT INTO records(store,key,json) VALUES(?,?,?)').run(store, key, JSON.stringify(obj));
    put('queue', 'q_biz', { id: 'q_biz', alias: 'biz', done: 1 });
    put('accounts', 'a@example.com', { email: 'a@example.com', reviewCount: 2 });
  } finally { db.close(); }
  const cfg = loadConfig({ dataDir: dir, legacy: { dir: legacyDir, syncReview: true } });
  cfg.legacy.dir = legacyDir;
  const entry = {
    account: 'a@example.com', target: 'biz', rating: 5, text: 'hello',
    result: { verdict: 'created', encid: 'REV-1' },
  };
  syncReview(cfg, entry, { info() {} });
  syncReview(cfg, entry, { info() {} });
  const check = new DatabaseSync(path.join(legacyDir, 'state.db'));
  try {
    const reviews = check.prepare("SELECT json FROM records WHERE store='reviews'").all().map(r => JSON.parse(r.json));
    const queue = JSON.parse(check.prepare("SELECT json FROM records WHERE store='queue' AND key='q_biz'").get().json);
    const acc = JSON.parse(check.prepare("SELECT json FROM records WHERE store='accounts' AND key='a@example.com'").get().json);
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0].encid, 'REV-1');
    assert.equal(queue.done, 2);
    assert.equal(acc.reviewCount, 3);
  } finally { check.close(); }
});

test('bounded buffer caps memory and keeps newest data', () => {
  const b = new BoundedBuffer(3);
  for (let i = 0; i < 6; i++) b.push(i);
  assert.equal(b.length, 3);
  assert.deepEqual(b.drain(), [3, 4, 5]);
  assert.equal(b.snapshot().dropped, 3);
});

test('schema migration version and claim index are present', () => {
  const dir = tmpDir('schema');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    assert.equal(bridge.schemaVersion(), 6);
    const plan = bridge.queryPlan(
      "SELECT id FROM items WHERE state IN ('NEW','RECON_FAILED') AND next_run_at<=? AND (lease_until IS NULL OR lease_until<?) ORDER BY priority DESC, next_run_at ASC LIMIT 1",
      [Date.now(), Date.now()],
    );
    const text = JSON.stringify(plan);
    assert.ok(/idx_items_claim/.test(text), text);
  } finally {
    bridge.close();
  }
});

test('sqlite perf: composite indexes, batch upsert in one transaction, VACUUM INTO backup', () => {
  const dir = tmpDir('sqlite-perf');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const names = new Set(bridge.db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map(r => r.name));
    for (const idx of ['idx_items_claim', 'idx_items_account_state', 'idx_items_target_state', 'idx_observer_due']) {
      assert.ok(names.has(idx), `missing index ${idx}`);
    }
    let begins = 0;
    const rawExec = bridge.db.exec.bind(bridge.db);
    bridge.db.exec = sql => {
      if (/BEGIN\s+IMMEDIATE/i.test(String(sql))) begins++;
      return rawExec(sql);
    };
    const rows = Array.from({ length: 25 }, (_, i) => ({ alias: `batch-${i}`, biz: `B${i}`, name: `Biz ${i}`, city: 'Norfolk', reviewCount: 10 }));
    const out = bridge.upsertTargetsBatch(rows);
    bridge.db.exec = rawExec;
    assert.equal(out.written, 25);
    assert.equal(begins, 1, 'the whole batch must run in one BEGIN IMMEDIATE transaction');
    assert.equal(bridge.targetCount(), 25);

    const backup = path.join(dir, 'atomic-backup.db');
    const b = bridge.backupDatabase(backup);
    assert.equal(b.ok, true, b.error);
    assert.ok(fs.statSync(backup).size > 0);
    const restored = new Bridge(backup, {});
    try {
      assert.equal(restored.getTarget('batch-0').biz, 'B0');
      assert.equal(restored.integrity().ok, true);
    } finally { restored.close(); }
  } finally { bridge.close(); }
});

test('observer refuses a shared gateway host and allows it only with the explicit flag', () => {
  const { Observer } = require('../src/engines/observer');
  const dir = tmpDir('observer-gateway');
  const posting = path.join(dir, 'posting.txt');
  const observing = path.join(dir, 'observer.txt');
  fs.writeFileSync(posting, 'global.socksnode.com:8000:user-country-us-session-a:pass\n');
  fs.writeFileSync(observing, 'global.socksnode.com:9000:user-country-us-session-b:pass\n');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const base = {
      proxiesFile: posting,
      observer: { proxyPoolPath: observing },
      recon: { proxyTtlSec: 60 },
      timeouts: { resolveMs: 1000 },
    };
    const o = new Observer({ cfg: base, bridge, adapter: { close() {} } });
    assert.throws(() => o.init(), e => e.code === 'CONFIG_ERROR' && /gateway hostname/.test(e.message));
    const ok = new Observer({ cfg: { ...base, observer: { ...base.observer, allowSharedGateway: true } }, bridge, adapter: { close() {} } });
    ok.init();
    assert.deepEqual(ok.warnings, ['shared_gateway']);
  } finally { bridge.close(); }
});

test('observer enrichMany batches 12 aliases into two resolve + two feed requests, cookies empty', async () => {
  const { Observer } = require('../src/engines/observer');
  const dir = tmpDir('observer-batch');
  const posting = path.join(dir, 'posting.txt');
  const observing = path.join(dir, 'observer.txt');
  fs.writeFileSync(posting, '127.0.0.1:9000\n');
  fs.writeFileSync(observing, '127.0.0.1:9100\n127.0.0.1:9101\n');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const batches = [];
  let cookieSeen = false;
  const adapter = {
    _gqlBatch: async (ctx, ops) => {
      cookieSeen = cookieSeen || (Array.isArray(ctx.cookies) && ctx.cookies.length > 0);
      batches.push(ops.map(o => o.operationName));
      return {
        json: ops.map(op => {
          if (op.operationName === 'NotRecommendedReviewsPageData') {
            return { data: { businessByEncidOrAlias: { encid: 'BIZ-' + op.variables.businessEncidOrAlias, name: op.variables.businessEncidOrAlias } } };
          }
          return { data: { business: { city: 'Norfolk', reviewCount: 42 } } };
        }),
      };
    },
    close() {},
  };
  const proxies = {
    all: () => [{ host: '127.0.0.1', port: 9100 }, { host: '127.0.0.1', port: 9101 }],
    pick: () => ({ host: '127.0.0.1', port: 9100, kind: 'http', u: '', p: '', key: 'k' }),
  };
  const cfg = {
    proxiesFile: posting,
    observer: { proxyPoolPath: observing, cohortsDays: [1, 3] },
    recon: { proxyTtlSec: 60 }, timeouts: { resolveMs: 1000 },
  };
  const oldKey = process.env.YELP_FUSION_API_KEY;
  delete process.env.YELP_FUSION_API_KEY;
  try {
    const o = new Observer({ cfg, bridge, adapter, proxies });
    const aliases = Array.from({ length: 12 }, (_, i) => `biz-batch-${i}`);
    const rows = await o.enrichMany(aliases);
    assert.equal(rows.length, 12);
    assert.ok(rows.every(r => r.complete && r.city === 'Norfolk' && r.reviewCount === 42));
    assert.equal(batches.filter(x => x[0] === 'NotRecommendedReviewsPageData').length, 2);
    assert.equal(batches.filter(x => x[0] === 'GetBusinessReviewFeed').length, 2);
    assert.equal(cookieSeen, false, 'observer must stay cookie-free');
    assert.ok(batches.every(x => x.length >= 5 && x.length <= 8), JSON.stringify(batches));

    const before = batches.length;
    const again = await o.enrichMany(aliases);
    assert.equal(again.length, 12);
    assert.equal(batches.length, before, 'cache hit must cost 0 network calls');
  } finally {
    if (oldKey === undefined) delete process.env.YELP_FUSION_API_KEY; else process.env.YELP_FUSION_API_KEY = oldKey;
    bridge.close();
  }
});

test('observer enrichMany falls back to chunk=1 on 429 and still completes', async () => {
  const { Observer } = require('../src/engines/observer');
  const { AppError, CODES } = require('../src/core/errors');
  const dir = tmpDir('observer-fallback');
  const posting = path.join(dir, 'posting.txt');
  const observing = path.join(dir, 'observer.txt');
  fs.writeFileSync(posting, '127.0.0.1:9000\n');
  fs.writeFileSync(observing, '127.0.0.1:9100\n127.0.0.1:9101\n');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  let batchCalls = 0;
  let singles = 0;
  const adapter = {
    _gqlBatch: async () => { batchCalls++; throw new AppError(CODES.RATE_LIMITED, '429', { status: 429 }); },
    resolve: async alias => { singles++; return { biz: 'BIZ-' + alias, name: alias }; },
    _gql: async () => ({ json: [{ data: { business: { city: 'Norfolk', reviewCount: 7 } } }] }),
    close() {},
  };
  const proxies = {
    all: () => [{ host: '127.0.0.1', port: 9100 }, { host: '127.0.0.1', port: 9101 }],
    pick: () => ({ host: '127.0.0.1', port: 9100, kind: 'http', u: '', p: '', key: 'k' }),
  };
  const cfg = { proxiesFile: posting, observer: { proxyPoolPath: observing }, recon: { proxyTtlSec: 60 }, timeouts: { resolveMs: 1000 } };
  const oldKey = process.env.YELP_FUSION_API_KEY;
  delete process.env.YELP_FUSION_API_KEY;
  try {
    const o = new Observer({ cfg, bridge, adapter, proxies });
    const rows = await o.enrichMany(['fb-1', 'fb-2', 'fb-3', 'fb-4', 'fb-5', 'fb-6']);
    assert.equal(batchCalls, 1, 'one batch attempt before degrading');
    assert.equal(singles, 6, 'every alias is retried individually');
    assert.ok(rows.every(r => r.biz && r.city === 'Norfolk' && r.complete));
  } finally {
    if (oldKey === undefined) delete process.env.YELP_FUSION_API_KEY; else process.env.YELP_FUSION_API_KEY = oldKey;
    bridge.close();
  }
});

test('observer runDueChecks runs bounded parallel workers and keeps unknown retryable', async () => {
  const { Observer } = require('../src/engines/observer');
  const dir = tmpDir('observer-parallel');
  const posting = path.join(dir, 'posting.txt');
  const observing = path.join(dir, 'observer.txt');
  fs.writeFileSync(posting, '127.0.0.1:9000\n');
  fs.writeFileSync(observing, '127.0.0.1:9100\n127.0.0.1:9101\n127.0.0.1:9102\n');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  let active = 0;
  let maxActive = 0;
  const adapter = {
    resolve: async alias => ({ biz: 'BIZ-' + alias }),
    verify: async () => [],
    _gql: async () => { throw new Error('feed down'); },
    close() {},
  };
  const proxies = {
    all: () => [{ host: '127.0.0.1', port: 9100 }, { host: '127.0.0.1', port: 9101 }, { host: '127.0.0.1', port: 9102 }],
    pick: () => ({ host: '127.0.0.1', port: 9100, kind: 'http', u: '', p: '', key: 'k' }),
  };
  const cfg = { proxiesFile: posting, observer: { proxyPoolPath: observing }, recon: { proxyTtlSec: 60 }, timeouts: { resolveMs: 1000 } };
  try {
    const o = new Observer({ cfg, bridge, adapter, proxies });
    o.verifyEncids = async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await sleep(120);
      active--;
      return [{ encid: 'E', state: 'unknown' }];
    };
    for (let i = 0; i < 6; i++) bridge.scheduleObserverChecks(`it-${i}`, 'biz-x', `E${i}`, [1], 'test');
    bridge.db.prepare('UPDATE observer_checks SET due_at=0').run();
    const out = await o.runDueChecks(10);
    assert.equal(out.checked, 0);
    assert.equal(out.deferred, 6);
    assert.ok(maxActive >= 2 && maxActive <= 4, `workers=${maxActive}`);
    assert.equal(bridge.db.prepare('SELECT COUNT(*) n FROM observer_checks WHERE checked_at IS NULL').get().n, 6);
  } finally { bridge.close(); }
});

test('linkMaxAttempts is locked to 2 in the config schema', () => {
  const cfg = loadConfig({ dataDir: tmpDir('link-max') });
  assert.equal(cfg.recon.linkMaxAttempts, 2);
});

test('atomic config reload rejects an invalid file and keeps old config', () => {
  const dir = tmpDir('reload');
  const file = path.join(dir, 'config.yaml');
  fs.writeFileSync(file, 'agent:\n  offline: false\nrunner:\n  intervalSec: 60\n');
  const before = loadConfig({ dataDir: dir, configPath: file });
  const d = new AgentDaemon({
    cfg: before,
    ops: { configPath: file, runner: { intervalSec: 60 }, telemetry: { intervalSec: 60 }, dataDir: dir },
  });
  d.lastConfigMtime = 0;
  fs.writeFileSync(file, 'runner: [broken yaml');
  assert.equal(d._reloadConfig(), false);
  assert.equal(d.ops.runner.intervalSec, 60);
  assert.equal(d.cfg.offline, false);
});

test('disk guard pauses before ENOSPC', async () => {
  const dir = tmpDir('diskg');
  const d = new AgentDaemon({
    cfg: loadConfig({ dataDir: dir }),
    ops: { runner: { shutdownGraceSec: 90, intervalSec: 60 }, telemetry: { intervalSec: 60 }, watchdog: {}, dataDir: dir },
  });
  d.engine = { pause() { this.paused = true; }, resume() { this.paused = false; }, paused: false };
  d.log = { info() {}, warn() {}, error() {} };
  d._diskFreeGb = () => 1.0;
  assert.equal(await d._diskGuardOnce(), false);
  assert.equal(d.engine.paused, true);
  assert.ok(fs.existsSync(d.cfg.pausedHumanFile));
});

test('SocksNode ensure fetches once, dedupes, and never leaks the key', async () => {
  const http = require('http');
  const dir = tmpDir('socks-api');
  const file = path.join(dir, 'proxies.txt');
  let calls = 0;
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer test-key') { res.writeHead(401); return res.end('{"error":{"message":"bad key"}}'); }
    if (req.url === '/api/v1/account') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ balance: { purchasedGb: 5, usedGb: 3, remainingGb: 2 }, creditUsd: 0 }));
    }
    if (req.url === '/api/v1/proxies' && req.method === 'POST') {
      calls++;
      res.writeHead(201, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'p1', host: 'global.socksnode.com', port: 9000, username: 'user-country-us', password: 'pass', protocol: 'http', country: 'us' }] }));
    }
    res.writeHead(404); res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  try {
    const { ensure, account } = require('../src/state/proxiesApi');
    const bal = await account({ apiKey: 'test-key', baseUrl: base });
    assert.equal(bal.remainingGb, 2);
    const cfg = { dataDir: dir, proxiesFile: file };
    const first = await ensure({ cfg, apiKey: 'test-key', baseUrl: base, min: 1, count: 1, force: true });
    assert.equal(first.added, 1);
    assert.equal(first.aliveAfter, 1);
    assert.ok(first.keyHint.includes('***'));
    assert.ok(!JSON.stringify(first).includes('test-key'));
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.includes('global.socksnode.com:9000:user-country-us:pass'));
    const second = await ensure({ cfg, apiKey: 'test-key', baseUrl: base, min: 3, count: 1, force: true });
    assert.equal(second.added, 0, 'same credential must not be appended twice');
    assert.equal(calls, 2);
    const skipped = await ensure({ cfg, apiKey: 'test-key', baseUrl: base, min: 1, count: 1, force: false });
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.reason, 'enough_alive');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('alert hook writes a redacted ALERT.json', () => {
  const dir = tmpDir('alert');
  const res = spawnSync(process.execPath, [path.join(ROOT, 'agent', 'bin', 'alert.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      AGENT_ALERT_SILENT: '1',
      AGENT_DATA_DIR: dir,
      AGENT_EVENT: 'paused_needs_human',
      AGENT_EXIT: '3',
      AGENT_CODE: 'SCHEMA_DRIFT',
      AGENT_SUMMARY: JSON.stringify({ reason: 'drift', cookie: 'zss=SECRET', password: 'hunter2' }),
    },
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  assert.equal(res.status, 0, res.stderr);
  const alert = JSON.parse(fs.readFileSync(path.join(dir, 'ALERT.json'), 'utf8'));
  assert.equal(alert.event, 'paused_needs_human');
  assert.equal(alert.code, 'SCHEMA_DRIFT');
  assert.equal(alert.exit, 3);
  assert.equal(alert.summary.password, '***');
  assert.ok(!JSON.stringify(alert).includes('SECRET'));
  assert.ok(fs.existsSync(path.join(dir, 'ALERT.jsonl')));
});

// ---------- anti-detection workstream (plan M1/M2/M3) ----------

test('sampler is deterministic and produces human-shaped variance', () => {
  const { Sampler, entropyBits, cv } = require('../src/core/sample');
  const a = new Sampler('acct:1');
  const b = new Sampler('acct:1');
  const xs = Array.from({ length: 50 }, () => a.int(1, 100));
  const ys = Array.from({ length: 50 }, () => b.int(1, 100));
  assert.deepEqual(xs, ys, 'same seed must replay the same draws');
  assert.ok(new Set(xs).size > 20, 'draws must not collapse to a constant');
  assert.equal(entropyBits(['a', 'a', 'a']), 0);
  assert.ok(entropyBits(['a', 'b', 'c', 'd']) > 1.9);
  assert.equal(cv([5, 5, 5, 5]), 0);
  assert.ok(cv([1, 9, 2, 12]) > 0.5);
});

test('geo derives timezone from metro and rejects impossible travel', () => {
  const { deriveProfile, consistency, travelCheck, findMetro } = require('../src/core/geo');
  const sf = deriveProfile({ city: 'San Francisco' });
  assert.equal(sf.tz, 'America/Los_Angeles');
  assert.equal(sf.confident, true);
  const ny = deriveProfile({ city: 'New York' });
  assert.equal(ny.tz, 'America/New_York');
  assert.equal(deriveProfile({ city: 'Nowhereville' }).confident, false);

  assert.deepEqual(consistency(sf, { tz: sf.tz, locale: 'en-US' }).blockers, []);
  assert.ok(consistency(sf, { tz: ny.tz }).blockers.some(x => x.startsWith('tz_mismatch')));

  const impossible = travelCheck(
    { lat: 40.71, lon: -74.0, at: 0, city: 'New York' },
    { lat: 34.05, lon: -118.24, at: 3600e3, city: 'Los Angeles' },
  );
  assert.equal(impossible.ok, false);
  assert.equal(impossible.reason, 'impossible_travel');
  const local = travelCheck({ lat: 40.71, lon: -74.0, at: 0 }, { lat: 40.73, lon: -73.99, at: 86400e3 });
  assert.equal(local.ok, true);
  assert.ok(findMetro('brooklyn'));
});

test('identity tiers, monthly caps and ATO churn gate the account', () => {
  const { Bridge } = require('../src/state/bridge');
  const { IdentityStore } = require('../src/state/identity');
  const dir = tmpDir('identity');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const cfg = { identity: { enforce: false, maxAsnPerWeek: 2, tierForDefault: 1 }, recon: { tz: 'America/Chicago' } };
    const s = new IdentityStore({ bridge, cfg });
    s.ensure('fresh@example.com', { ageDays: 10, reviewsTotal: 0 });
    s.ensure('aged@example.com', { ageDays: 400, reviewsTotal: 18, socialEdges: 3, hiddenRate: 0.05, verifiedEmail: true });
    assert.equal(s.assess('fresh@example.com').tier, 0);
    const aged = s.assess('aged@example.com');
    assert.equal(aged.tier, 3);
    assert.equal(aged.rateOk, true);

    // shadow: verdict computed but not enforced
    const shadow = s.admit('fresh@example.com', {});
    assert.equal(shadow.wouldBlock, true);
    assert.equal(shadow.ok, true);
    assert.ok(shadow.blockers.some(x => x.startsWith('tier:')));

    // enforce: same account is refused
    const hard = new IdentityStore({ bridge, cfg: { identity: { ...cfg.identity, enforce: true } } });
    assert.equal(hard.admit('fresh@example.com', {}).ok, false);

    // ATO: same account on three networks inside a week
    for (const asn of ['AS1', 'AS2', 'AS3']) s.recordSession({ email: 'aged@example.com', asn, ip: `10.0.0.${asn.slice(-1)}` });
    assert.ok(s.sessionAnomalies('aged@example.com').blockers.some(x => x.startsWith('asn_churn')));
    assert.equal(s.assess('aged@example.com').blockers.length > 0, true);

    // transport switch between login and submit is its own blocker
    const s2 = new IdentityStore({ bridge, cfg });
    s2.ensure('split@example.com', { ageDays: 200, reviewsTotal: 10 });
    s2.recordSession({ email: 'split@example.com', asn: 'AS9', transport: 'chrome' });
    s2.recordSession({ email: 'split@example.com', asn: 'AS9', transport: 'impit' });
    assert.ok(s2.sessionAnomalies('split@example.com').blockers.some(x => x.startsWith('transport_switch')));
  } finally { bridge.close(); }
});

test('baseline caps a cold page to one review per week', () => {
  const { Bridge } = require('../src/state/bridge');
  const { BaselineStore } = require('../src/state/baseline');
  const dir = tmpDir('baseline');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const cfg = { baseline: { enforce: false, ratio: 1.5, minGapDays: 3, coldGapDays: 5 } };
    const s = new BaselineStore({ bridge, cfg });
    const cold = s.admit('cold-biz');
    assert.equal(cold.cold, true);
    assert.equal(cold.weeklyCap, 1);
    assert.equal(cold.minGapDays, 5);
    assert.equal(cold.ok, true);

    // record one completed review today -> weekly cap is consumed
    bridge.seedItems([{ account: 'a@b.c', target: 'cold-biz', payload: { alias: 'cold-biz', rating: 5, text: 'x'.repeat(40) } }]);
    const item = bridge.claim('recon', 'w1');
    bridge.passRecon(item.id, { session: { proxy_url: 'direct://', user_agent: 'UA', cookies: [{ name: 'zss', value: 'v' }], created_at: Date.now(), expires_at: Date.now() + 3600e3 }, facts: { alias: 'cold-biz', biz: 'enc-1', rating: 5, text: 'x'.repeat(40) } });
    const act = bridge.claim('action', 'w1');
    bridge.completeAction(act.id, { verdict: 'created', encid: 'enc-1', status: 200, shape: {} });

    const after = s.admit('cold-biz');
    assert.equal(after.weekCount, 1);
    assert.equal(after.wouldBlock, true);
    assert.ok(after.blockers.some(x => x.startsWith('weekly_cap')));

    // mu_90d is derived from completed rows, not campaign intent
    const row = s.refresh('cold-biz');
    assert.equal(Number(row.reviews_90d), 1);
    assert.equal(row.cold, 0);

    // risk flag lowers the budget to one per week even on a warm page
    s.setRisk('cold-biz', true);
    assert.ok(s.admit('cold-biz').blockers.some(x => x.startsWith('risk_flag')));
  } finally { bridge.close(); }
});

test('co-review graph rejects a near-biclique and detects lockstep', () => {
  const { Bridge } = require('../src/state/bridge');
  const { CoReviewGraph } = require('../src/analytics/graph');
  const dir = tmpDir('graph');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const add = (account, alias, rating, dayOffset) => {
    bridge.seedItems([{ account, target: alias, payload: { alias, rating, text: 't'.repeat(40) } }]);
    const item = bridge.db.prepare('SELECT id FROM items WHERE account=? AND target=?').get(account, alias);
    bridge.db.prepare("UPDATE items SET state='ACTION_DONE', updated_at=? WHERE id=?").run(Date.now() - dayOffset * 86400e3, item.id);
  };
  try {
    for (const alias of ['small-a', 'small-b', 'small-c']) {
      add('u1@x.com', alias, 5, 0);
      add('u2@x.com', alias, 5, 1);
      add('u3@x.com', alias, 5, 1);
    }
    add('u1@x.com', 'big-page', 4, 30);
    add('u2@x.com', 'big-page', 4, 90);
    add('u3@x.com', 'big-page', 4, 60);
    const g = new CoReviewGraph({ bridge, cfg: { graph: { enforce: false, maxSharedSmall: 1, smallDeg: 50 } } });
    const verdict = g.admit('u1@x.com', 'small-d');
    assert.equal(verdict.wouldBlock, true);
    assert.ok(verdict.blockers.some(x => x.startsWith('overlap:')));
    assert.equal(verdict.ok, true, 'shadow mode must not block');

    const hard = new CoReviewGraph({ bridge, cfg: { graph: { enforce: true, maxSharedSmall: 1, smallDeg: 50 } } });
    assert.equal(hard.admit('u1@x.com', 'small-d').ok, false);

    const clusters = g.clusters();
    assert.ok(clusters.length >= 1);
    assert.ok(clusters[0].density >= 0.5);
    assert.ok(g.lockstep(7).length >= 1);

    const overlap = g.overlap('u1@x.com', 'u2@x.com');
    assert.equal(overlap.shared.length, 4);
    assert.ok(overlap.weight > 0);
  } finally { bridge.close(); }
});

test('content guard blocks a checklist review and style reuse', () => {
  const { ContentAuditor } = require('../src/content/style');
  const a = new ContentAuditor({ cfg: { content: { enforce: false, minWords: 40 } } });
  const human = 'We came in on a Tuesday around 7 and waited maybe 15 minutes for a table. The banh mi was crisp and the pork had a good char, though the pickles were sweeter than I like. It got loud once the dinner rush hit, so we skipped dessert and walked out to the park.';
  const checklist = 'Amazing food and great service! The staff was so friendly and the place was spotless. Prices are very reasonable and the atmosphere was perfect. Everything was great from start to finish. Highly recommend!';
  const pass = a.audit({ text: human, rating: 4 });
  assert.equal(pass.verdict, 'pass');
  assert.ok(pass.metrics.friction >= 1);
  assert.ok(pass.metrics.checklist <= 2);

  const block = a.audit({ text: checklist, rating: 5 });
  assert.equal(block.verdict, 'block');
  assert.ok(block.blockers.some(x => x.startsWith('checklist')));
  assert.ok(block.blockers.includes('no_friction'));
  assert.equal(block.wouldBlock, true);
  assert.equal(block.ok, true, 'shadow mode never throws on a bad draft');

  // Same text repeated is style reuse even when the words are reordered.
  const reuse = a.audit({ text: human, rating: 4, history: [human] });
  assert.equal(reuse.verdict, 'block');
  assert.ok(reuse.blockers.some(x => x.startsWith('style_reuse')));

  // Enforcement flips the verdict, not the score.
  const hard = new ContentAuditor({ cfg: { content: { enforce: true, minWords: 40 } } });
  assert.equal(hard.audit({ text: checklist, rating: 5 }).ok, false);
});

test('timeVisited samples opening hours, weekends and a plausible age', () => {
  const { sampleTimeVisited, plausible, hoursFromText } = require('../src/content/timing');
  const nowMs = Date.parse('2026-12-08T18:00:00Z');
  const draws = Array.from({ length: 80 }, (_, i) => sampleTimeVisited({ now: nowMs, seed: `s:${i}`, hours: { open: 11, close: 22 } }));
  assert.ok(draws.every(d => d.hour >= 11 && d.hour <= 21));
  assert.ok(draws.every(d => d.daysAgo >= 1 && d.daysAgo <= 120));
  assert.ok(new Set(draws.map(d => d.hour)).size >= 5, 'hours must not collapse to one slot');
  assert.ok(draws.some(d => d.weekend), 'weekend visits must appear');
  assert.ok(draws.some(d => d.daysAgo <= 14) && draws.some(d => d.daysAgo >= 46), 'mixture needs a long tail');

  const ts = Math.floor(nowMs / 1000) - 5 * 86400;
  assert.equal(plausible(ts, nowMs).ok, true);
  assert.equal(plausible(Math.floor(nowMs / 1000) + 3600, nowMs).reason, 'too_recent');
  assert.equal(plausible(Math.floor(nowMs / 1000) - 400 * 86400, nowMs).reason, 'too_old');
  assert.deepEqual(hoursFromText('Mon-Sun 11:00 am - 10:00 pm'), { open: 11, close: 22, days: [0, 1, 2, 3, 4, 5, 6] });
});

test('post-care calendar keeps hour entropy above target', () => {
  const { Bridge } = require('../src/state/bridge');
  const { PostCare } = require('../src/state/postcare');
  const dir = tmpDir('postcare');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const p = new PostCare({ bridge, cfg: { postcare: { weeks: 13, blankEvery: 8, minHourEntropy: 3, maxReviewShare: 0.3 } } });
    const dry = p.generate('t3@example.com', { tier: 3, dryRun: true, weeks: 13 });
    assert.ok(dry.sessions >= 26, 'four sessions a week must yield ~40 rows');
    const made = p.generate('t3@example.com', { tier: 3, weeks: 13 });
    assert.ok(made.sessions >= 26);
    assert.ok(Math.abs(made.sessions - dry.sessions) <= 6, 'same distribution, independent jitter');
    const m = p.metrics('t3@example.com', { weeks: 13 });
    assert.ok(m.hourEntropy >= 3, `hour entropy ${m.hourEntropy}`);
    assert.ok(m.reviewShare <= 30);
    assert.equal(m.ok, true);
    assert.ok(m.cadenceCv > 0.1 || m.perWeek.length < 3);

    // regenerating replaces pending rows instead of stacking a second calendar
    p.generate('t3@example.com', { tier: 3, weeks: 13 });
    const count = bridge.db.prepare("SELECT COUNT(*) n FROM activity_plan WHERE email=? AND status='pending'").get('t3@example.com');
    assert.equal(Number(count.n), made.sessions);
  } finally { bridge.close(); }
});

test('effort ledger keeps the M1:M2:M3 ratio honest and gates rollout', () => {
  const { Bridge } = require('../src/state/bridge');
  const { EffortLedger } = require('../src/core/governance');
  const dir = tmpDir('effort');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const e = new EffortLedger({ bridge, cfg: {} });
    const planned = e.summary();
    assert.equal(planned.planned.m1, 60);
    assert.equal(planned.planned.m2, 24);
    assert.equal(planned.planned.m3, 12);
    assert.equal(planned.planned.total, 96);
    assert.equal(planned.planned.ratio, 62.5);

    e.log({ packageId: 'M1-01', tier: 1, pd: 6 });
    e.log({ packageId: 'M1-04', tier: 1, pd: 2 });
    let sum = e.summary();
    assert.equal(sum.logged.ratio, 100);
    assert.ok(sum.alerts.includes('m1_overweight:100%>75%'));

    // A tier is mandatory: an unlabelled package cannot silently count as M1.
    assert.throws(() => e.log({ packageId: 'adhoc', pd: 1 }), /tier must be/);
    assert.throws(() => e.log({ packageId: 'M1-01', tier: 1, pd: 0 }), /pd must be/);

    // M1 underweight freezes M3 — measured on its own ledger so the ratio is
    // not diluted by the packages logged above.
    const dir2 = tmpDir('effort2');
    const bridge2 = new Bridge(path.join(dir2, 'bridge.db'), {});
    try {
      const e2 = new EffortLedger({ bridge: bridge2, cfg: {} });
      e2.log({ packageId: 'M3-05', tier: 3, pd: 4 });
      assert.ok(e2.summary().alerts.includes('freeze_m3'));
    } finally { bridge2.close(); }

    // gates must pass in order; rollout follows the first open one
    let r = e.rollout();
    assert.equal(r.next, 'G0');
    assert.equal(r.canScale, false);
    assert.equal(r.canaryPct, 0);
    e.gate('G1', 'pass');
    assert.equal(e.rollout().next, 'G0');
    e.gate('G0', 'pass');
    e.gate('G1', 'pass');
    r = e.rollout();
    assert.equal(r.next, 'G2');
    assert.equal(r.canaryPct, 25);
    assert.throws(() => e.gate('G9', 'pass'), /unknown gate/);
  } finally { bridge.close(); }
});

test('seed refuses un-enriched targets and unpinned accounts', () => {
  const dir = tmpDir('seed-strict');
  const files = fixture(dir, 2);
  const res = runCli(['seed', '--accounts', files.accounts, '--targets', files.targets, '--no-legacy', '--no-auto-enrich', '--all', '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.data.items, 0);
  assert.ok(res.json.data.skipped.notEnriched >= 1, 'target without biz/city/hours must be skipped');
  assert.ok(res.json.data.skipped.geoUnpinned >= 1, 'account without city/tz/sticky proxy must be skipped');
});

test('seed prefers same metro, allows one cross-metro pair, and keeps the account geo', () => {
  const dir = tmpDir('seed-pair');
  const files = fixture(dir, 4);
  pinDir(dir, 4);
  // Three same-metro jobs plus one New York job; the 4th account is free for it.
  fs.writeFileSync(files.targets, [1, 2, 3].map(i => `biz-${i}|1|5|This is a unique review number ${i} with enough words to pass the minimum length check easily.`).join('\n') + '\n');
  // One target in a different metro: allowed as a soft cross-metro pairing.
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.upsertTarget({
      alias: 'biz-ny', biz: 'BIZNY', name: 'NY Biz', city: 'New York', tz: 'America/New_York',
      hoursJson: JSON.stringify({ open: 17, close: 22, days: [0, 1, 2, 3, 4, 5, 6] }), reviewCount: 20,
    });
  } finally { bridge.close(); }
  fs.appendFileSync(files.targets, 'biz-ny|1|5|This is a New York review text with enough words to pass the minimum length check easily.\n');

  const res = runCli(['seed', '--accounts', files.accounts, '--targets', files.targets, '--no-legacy', '--no-auto-enrich', '--all', '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.data.items, 4, 'three same-metro pairs plus one cross-metro pair');

  const b2 = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const rows = b2.db.prepare("SELECT target, account, payload_json FROM items WHERE state='NEW'").all();
    assert.equal(rows.length, 4);
    const cross = rows.filter(r => r.target === 'biz-ny');
    assert.equal(cross.length, 1, 'a cross-metro target is allowed once');
    const p = JSON.parse(cross[0].payload_json);
    assert.ok(p.softWarnings.includes('cross_metro'));
    assert.equal(p.city, 'San Francisco', 'the account keeps its home city');
    assert.equal(p.tz, 'America/Los_Angeles', 'the account keeps its home timezone');
    assert.equal(b2.getAccount(cross[0].account).sticky_proxy_id, '127.0.0.1:9000', 'the pinned exit never follows the business city');
    const same = rows.filter(r => r.target !== 'biz-ny');
    assert.ok(same.every(r => JSON.parse(r.payload_json).city === 'San Francisco'));
    assert.ok(same.every(r => !JSON.parse(r.payload_json).softWarnings.includes('cross_metro')));
  } finally { b2.close(); }
});

test('seed blocks an account that overlaps a reviewer of the target', () => {
  const dir = tmpDir('seed-overlap');
  const files = fixture(dir, 2);
  pinDir(dir, 2);
  // T2 needs a second review, so the seeder must attempt a pairing for it.
  fs.writeFileSync(files.targets, 'biz-1|1|5|This is a unique review number 1 with enough words to pass the minimum length check easily.\nbiz-2|2|5|This is a unique review number 2 with enough words to pass the minimum length check easily.\n');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    // A and B completed T1 together; B also completed T2. A must not be paired
    // with T2.
    const done = (account, target) => {
      bridge.seedItems([{ account, target, payload: { alias: target, rating: 5, text: 'x'.repeat(40) } }]);
      const it = bridge.db.prepare('SELECT id FROM items WHERE account=? AND target=?').get(account, target);
      bridge.db.prepare("UPDATE items SET state='ACTION_DONE', updated_at=? WHERE id=?").run(Date.now() - 72 * 3600e3, it.id);
    };
    done('user1@example.com', 'biz-1');
    done('user2@example.com', 'biz-1');
    done('user2@example.com', 'biz-2');

    const res = runCli(['seed', '--accounts', files.accounts, '--targets', files.targets, '--no-legacy', '--no-auto-enrich', '--all', '--data', dir, '--json']);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.ok(res.json.data.skipped.overlap >= 1, 'overlap guard must fire');
    const pair = bridge.db.prepare("SELECT 1 FROM items WHERE account='user1@example.com' AND target='biz-2'").get();
    assert.equal(pair, undefined, 'user1 must not be paired with biz-2');
  } finally { bridge.close(); }
});
test('identity, content, effort and gate CLI commands answer in one JSON object', () => {
  const dir = tmpDir('plan-cli');
  const pin = runCli(['identity', '--action', 'pin', '--email', 'one@example.com', '--city', 'Seattle', '--age', '400', '--reviews', '20', '--social', '3', '--hidden', '0.05', '--verified', '--data', dir, '--json']);
  assert.equal(pin.status, 0, pin.stdout + pin.stderr);
  assert.equal(pin.json.data.identity.home_tz, 'America/Los_Angeles');

  const show = runCli(['identity', '--action', 'show', '--email', 'one@example.com', '--data', dir, '--json']);
  assert.equal(show.status, 0, show.stderr);
  assert.equal(show.json.data.assess.tier, 3);

  const audit = runCli(['content', '--action', 'audit', '--rating', '4', '--text', 'Stopped by after the gym and the pho broth was deeper than the last place I tried, though the basil came out slightly wilted. The table was wobbly and the room stayed loud the whole time, which made it hard to talk. Still finished the whole bowl and would come back on a quieter night, maybe around 2pm.', '--data', dir, '--json']);
  assert.equal(audit.status, 0, audit.stdout + audit.stderr);
  assert.equal(audit.json.data.verdict, 'pass');

  const log = runCli(['effort', '--action', 'log', '--package', 'M1-07', '--data', dir, '--json']);
  assert.equal(log.status, 0, log.stdout + log.stderr);
  assert.equal(log.json.data.log.packageId, 'M1-07');
  assert.equal(log.json.data.summary.logged.m1, 7);

  const gate = runCli(['gate', '--action', 'set', '--name', 'G0', '--status', 'pass', '--data', dir, '--json']);
  assert.equal(gate.status, 0, gate.stderr);
  assert.equal(gate.json.data.gate.status, 'pass');

  const bad = runCli(['gate', '--action', 'set', '--name', 'G7', '--status', 'pass', '--data', dir, '--json']);
  assert.equal(bad.status, 1);
  assert.equal(bad.json.code, 'USAGE_ERROR');
});

test('identity import with proxy syncs accounts, protects pins/state, and supports legacy CSV', () => {
  const dir = tmpDir('identity-batch');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.upsertAccount({ email: 'batch@example.com', pass: 'x', state: 'valid', review_count: 5 });
    bridge.upsertAccount({
      email: 'locked@example.com', pass: 'x', state: 'needs_email', review_count: 2, linkAttempts: 2,
      city: 'Norfolk', tz: 'America/New_York', metro: 'Norfolk', stickyProxyId: '127.0.0.1:9001',
      hiddenRate: 0.25,
    });
    const { IdentityStore } = require('../src/state/identity');
    const ids = new IdentityStore({ bridge, cfg: loadConfig({ dataDir: dir }), log: { info() {}, warn() {}, debug() {} } });
    ids.ensure('locked@example.com', { city: 'Norfolk', hiddenRate: 0.3, socialEdges: 1 });
    ids.update('locked@example.com', { strikes: 2 });
    bridge.upsertTarget({ alias: 'biz-batch', biz: 'BIZ-BATCH', name: 'B', city: 'Norfolk', hoursJson: JSON.stringify({ open: 11, close: 21, days: [0, 1, 2, 3, 4, 5, 6] }), reviewCount: 10 });
  } finally { bridge.close(); }

  const header = path.join(dir, 'accounts-proxy.csv');
  fs.writeFileSync(header, [
    'email,city,proxy,ageDays,reviews,hiddenRate,social',
    'batch@example.com,Norfolk,127.0.0.1:9100,300,6,0.05,2',
    'locked@example.com,New York,127.0.0.1:9101,200,3,0.1,1',
  ].join('\n') + '\n');
  const first = runCli(['identity', '--action', 'import', '--email', header, '--data', dir, '--json']);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(first.json.data.imported, 2);
  assert.equal(first.json.data.synced, 1, 'only the unpinned account is synced');
  assert.equal(first.json.data.keptPin, 1);

  const b1 = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const a = b1.getAccount('batch@example.com');
    assert.equal(a.city, 'Norfolk');
    assert.equal(a.metro, 'Norfolk');
    assert.equal(a.sticky_proxy_id, '127.0.0.1:9100');
    assert.equal(a.review_count, 6);
    const locked = b1.getAccount('locked@example.com');
    assert.equal(locked.state, 'needs_email', 'bad state is never overwritten');
    assert.equal(locked.link_attempts, 2, 'magic-link budget is never reset');
    assert.equal(locked.city, 'Norfolk', 'existing metro is kept without --repin');
    assert.equal(locked.sticky_proxy_id, '127.0.0.1:9001', 'existing pin is kept without --repin');
    assert.equal(locked.hidden_rate, 0.25, 're-import never overwrites hidden_rate');
    const { IdentityStore } = require('../src/state/identity');
    const ids1 = new IdentityStore({ bridge: b1, cfg: loadConfig({ dataDir: dir }), log: { info() {}, warn() {}, debug() {} } });
    const lid = ids1.get('locked@example.com');
    assert.equal(Number(lid.strikes), 2, 'strikes survive re-import');
    assert.equal(Number(lid.hidden_rate), 0.3, 'identity hidden_rate survives re-import');
    assert.equal(lid.home_city, 'Norfolk');

    // proxy_session=null is fine: recon falls back to the pinned key.
    const { ReconEngine } = require('../src/engines/recon');
    assert.equal(a.proxy_session, null);
    const engine = new ReconEngine({
      cfg: loadConfig({ dataDir: dir }), bridge: b1,
      adapter: { close() {} },
      proxies: {
        byId: id => ({ key: String(id), host: '127.0.0.1', port: 9100, u: 'u', kind: 'http' }),
        healthFor: () => ({ alive: true, dead: false, missing: false, until: 0 }),
      },
      forensics: null, log: { debug() {}, info() {}, warn() {}, error() {} },
      offline: false, keepBrowser: false, browserSessions: new Map(),
    });
    const px = engine._proxyFor(a);
    assert.equal(px.key, '127.0.0.1:9100');
    assert.equal(px.host, '127.0.0.1');
  } finally { b1.close(); }

  // The synced account is immediately seedable.
  const text = 'This review is long enough to pass the minimum length requirement and describe a real visit.';
  const seeded = runCli(['seed', '--alias', 'biz-batch', '--text', text, '--no-auto-enrich', '--no-legacy', '--limit', '1', '--data', dir, '--json']);
  assert.equal(seeded.status, 0, seeded.stdout + seeded.stderr);
  assert.equal(seeded.json.data.items, 1);

  // Explicit --repin updates geo/proxy but never the bad state or the budget.
  const repin = runCli(['identity', '--action', 'import', '--email', header, '--repin', '--data', dir, '--json']);
  assert.equal(repin.status, 0, repin.stdout + repin.stderr);
  assert.ok(repin.json.data.repinned >= 1);
  const b2 = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const a = b2.getAccount('batch@example.com');
    assert.equal(a.sticky_proxy_id, '127.0.0.1:9100', 'same CSV value after repin');
    const locked = b2.getAccount('locked@example.com');
    assert.equal(locked.state, 'needs_email');
    assert.equal(locked.link_attempts, 2);
    assert.equal(locked.sticky_proxy_id, '127.0.0.1:9101', '--repin updates the pin');
    assert.equal(locked.city, 'New York', '--repin updates accounts geo');
    assert.equal(locked.hidden_rate, 0.25, '--repin still keeps hidden_rate');
    const { IdentityStore } = require('../src/state/identity');
    const ids2 = new IdentityStore({ bridge: b2, cfg: loadConfig({ dataDir: dir }), log: { info() {}, warn() {}, debug() {} } });
    const lid = ids2.get('locked@example.com');
    assert.equal(lid.home_city, 'New York', '--repin syncs identity geo');
    assert.equal(lid.home_tz, 'America/New_York');
    assert.equal(Number(lid.strikes), 2, '--repin keeps strikes');
    assert.equal(Number(lid.hidden_rate), 0.3, '--repin keeps identity hidden_rate');
  } finally { b2.close(); }

  // Backward compatible: legacy positional CSV without proxy only fills identity.
  const legacy = path.join(dir, 'accounts-legacy.csv');
  fs.writeFileSync(legacy, 'legacy@example.com,Norfolk,150,4,0.02,1\n');
  const old = runCli(['identity', '--action', 'import', '--email', legacy, '--data', dir, '--json']);
  assert.equal(old.status, 0, old.stdout + old.stderr);
  assert.equal(old.json.data.imported, 1);
  assert.equal(old.json.data.synced, 0);
  const b3 = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    assert.equal(b3.getAccount('legacy@example.com'), null, 'legacy CSV does not create accounts geo');
  } finally { b3.close(); }
});

test('adapter honours per-item reviewOrigin and timezone', () => {
  const a = Object.create(YelpAdapter.prototype);
  a.cfg = { recon: { tz: 'America/New_York' }, adapters: {} };
  const base = { biz: 'enc-1', rating: 5, text: 'x'.repeat(40), ts: 1700000000, id: 'it-1' };
  const withOrigin = a._createInput({ ...base, reviewOrigin: 'search-result-card' });
  assert.equal(withOrigin.reviewOrigin, 'search-result-card');
  assert.ok(withOrigin.timeVisited);
  const fallback = a._createInput(base);
  assert.equal(fallback.reviewOrigin, 'biz-details-war-button');
  // Per-item tz overrides the global config, so a Pacific account is not stamped
  // with an Eastern visit window.
  const pacific = a._createInput({ ...base, tz: 'America/Los_Angeles' });
  const eastern = a._createInput({ ...base });
  assert.notEqual(pacific.timeVisited, eastern.timeVisited);
});

test('seed and action read one cooldown policy (no 24h/5min drift)', async () => {
  const { ActionEngine } = require('../src/engines/action');
  const { Seeder, inlineTarget } = require('../src/state/seed');
  const policy = require('../src/core/policy');
  const dir = tmpDir('policy-parity');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), { leaseReconMs: 60000, leaseActionMs: 60000 });
  const noop = { debug() {}, info() {}, warn() {}, error() {} };
  const text = 'This review is long enough to pass the minimum length requirement and describe a real visit.';
  try {
    bridge.upsertAccount({
      email: 'p@example.com', pass: 'x', state: 'valid', city: 'San Francisco',
      tz: 'America/Los_Angeles', stickyProxyId: '127.0.0.1:9000',
      lastReviewAt: Date.now() - 10 * 3600e3,
    });
    bridge.upsertTarget({
      alias: 'biz-p', biz: 'BIZ', name: 'P', city: 'San Francisco',
      hoursJson: JSON.stringify({ open: 11, close: 21, days: [0, 1, 2, 3, 4, 5, 6] }), reviewCount: 80,
    });
    bridge.db.prepare('UPDATE targets SET last_action_at=? WHERE alias=?').run(Date.now() - 8 * 3600e3, 'biz-p');

    const accWait = policy.accountCooldownWait({ cfg, account: bridge.getAccount('p@example.com') });
    assert.ok(accWait > 0, 'a 10h-old account is still inside the 18-36h policy window');
    const tWait = policy.targetCooldownWait({ cfg, target: bridge.getTarget('biz-p'), alias: 'biz-p' });
    assert.ok(tWait > 0, 'an 8h-old medium target is still inside the 12-24h tier');

    const seeded = new Seeder({ cfg, bridge, log: noop }).plan({
      fromLegacy: false, onlyTargets: true, inlineTargets: [inlineTarget('biz-p', text)], limit: 1,
    });
    assert.equal(seeded.items, 0);
    assert.ok(seeded.skipped.cooldown >= 1 || seeded.skipped.targetCooldown >= 1, 'seed must refuse the same window');

    bridge.seedItems([{ account: 'p@example.com', target: 'biz-p', payload: { alias: 'biz-p', rating: 5, text } }]);
    const item = bridge.db.prepare('SELECT * FROM items LIMIT 1').get();
    const engine = new ActionEngine({ cfg, bridge, adapter: { close() {} }, proxies: null, forensics: null, log: noop, offline: true });
    const pace = await engine._pace(item, { proxy: () => null });
    assert.equal(pace.skip, true, 'action must refuse the same window seed refused');
    assert.ok(['ACCOUNT_COOLDOWN', 'TARGET_COOLDOWN'].includes(pace.reason), 'unexpected reason ' + pace.reason);
  } finally { bridge.close(); }
});

test('policy thresholds: weekly cap, tiered target gap, graph caps, 72h lockstep', () => {
  const policy = require('../src/core/policy');
  const { CoReviewGraph } = require('../src/analytics/graph');
  const dir = tmpDir('policy-thresholds');
  const cfg = loadConfig({ dataDir: dir });
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const noop = { debug() {}, info() {}, warn() {}, error() {} };
  try {
    // 3 ACTION_DONE in the last 7 days block the account until the oldest ages out.
    bridge.upsertAccount({ email: 'w@example.com', pass: 'x', state: 'valid' });
    for (let i = 0; i < 3; i++) {
      bridge.seedItems([{ account: 'w@example.com', target: `biz-w${i}`, payload: { text: 'x'.repeat(40) } }]);
    }
    for (const r of bridge.db.prepare('SELECT id FROM items').all()) {
      bridge.db.prepare("UPDATE items SET state='ACTION_DONE', updated_at=? WHERE id=?").run(Date.now() - 3600e3, r.id);
    }
    assert.ok(policy.accountWeeklyWait({ bridge, email: 'w@example.com', cap: 3 }) > 6 * 86400e3);
    assert.equal(policy.accountWeeklyWait({ bridge, email: 'w@example.com', cap: 4 }), 0);

    const seedCfg = cfg.seed;
    const range = (rc) => [policy.targetGapHours(seedCfg, rc, `t:${rc}`)];
    assert.ok(range(12)[0] >= 24 && range(12)[0] <= 48);
    assert.ok(range(80)[0] >= 12 && range(80)[0] <= 24);
    assert.ok(range(400)[0] >= 6 && range(400)[0] <= 12);

    assert.equal(cfg.seed.lockstepDays, 3, 'lockstep window is 72h');
    assert.equal(cfg.graph.maxSharedSmall, 2);
    const graph = new CoReviewGraph({ bridge, cfg, log: noop });
    assert.equal(graph.admit('x@y.z', 'biz-big', { reviewCount: 150 }).skipped, 'large_target');
    assert.equal(graph.admit('x@y.z', 'biz-small', { reviewCount: 20 }).wouldBlock, false);

    // Same account pair moving together inside 72h is blocked; outside is allowed.
    bridge.upsertTarget({ alias: 'lt-1', biz: 'B1', name: '1' });
    bridge.upsertTarget({ alias: 'lt-2', biz: 'B2', name: '2' });
    bridge.seedItems([
      { account: 'a@x.com', target: 'lt-1', payload: { text: 'x'.repeat(40) } },
      { account: 'b@x.com', target: 'lt-1', payload: { text: 'y'.repeat(40) } },
      { account: 'b@x.com', target: 'lt-2', payload: { text: 'z'.repeat(40) } },
    ]);
    bridge.db.prepare("UPDATE items SET state='ACTION_DONE', updated_at=? WHERE target='lt-2'").run(Date.now() - 48 * 3600e3);
    bridge.db.prepare("UPDATE items SET state='ACTION_DONE', updated_at=? WHERE account='a@x.com' AND target='lt-1'").run(Date.now() - 3600e3);
    bridge.db.prepare("UPDATE items SET state='ACTION_DONE', updated_at=? WHERE account='b@x.com' AND target='lt-1'").run(Date.now() - 1800e3);
    const { Seeder } = require('../src/state/seed');
    const seeder = new Seeder({ cfg, bridge, log: noop });
    assert.equal(seeder._lockstepBlocked('a@x.com', 'lt-2', cfg.seed.lockstepDays), true);
    assert.equal(seeder._lockstepBlocked('a@x.com', 'lt-2', 1), false, '96h apart is outside a 72h window');
  } finally { bridge.close(); }
});

test('cross-metro is a warning, not an action blocker', () => {
  const policy = require('../src/core/policy');
  const cfg = loadConfig({ dataDir: tmpDir('cross-preflight') });
  const v = policy.preflight({
    cfg,
    account: { email: 'c@x.com', state: 'valid', city: 'San Francisco', tz: 'America/Los_Angeles', sticky_proxy_id: 'p:1' },
    target: { biz: 'B', city: 'New York', hours_json: null },
    alias: 'biz-ny', text: 'x'.repeat(40), nowMs: Date.now(),
  });
  assert.equal(v.ok, true, 'action must not re-block an item the seeder allowed');
  assert.ok(v.warnings.includes('cross_metro'));
  assert.ok(v.warnings.includes('missing_hours'));
});

test('the shadow guard and the defer loop are gone', () => {
  assert.equal(fs.existsSync(path.join(ROOT, 'agent', 'src', 'content', 'guard.js')), false, 'shadow guard module must be deleted');
  const bridgeSrc = fs.readFileSync(path.join(ROOT, 'agent', 'src', 'state', 'bridge.js'), 'utf8');
  const actionSrc = fs.readFileSync(path.join(ROOT, 'agent', 'src', 'engines', 'action.js'), 'utf8');
  assert.ok(!/deferAction/.test(bridgeSrc), 'no defer budget path may remain');
  assert.ok(!/MAX_DEFERS_EXCEEDED/.test(bridgeSrc + actionSrc), 'no defer quarantine code may remain');
  assert.ok(!/PreflightGuard/.test(actionSrc), 'action must use the single policy preflight');
  const policy = require('../src/core/policy');
  const v = policy.preflight({
    cfg: loadConfig({ dataDir: tmpDir('policy-text') }),
    account: { email: 'a@b.c', state: 'valid', city: 'Norfolk', tz: 'America/New_York', sticky_proxy_id: 'p:1' },
    target: { biz: 'B', city: 'Norfolk', hours_json: JSON.stringify({ open: 11, close: 21, days: [0] }) },
    alias: 'biz-x', text: 'short', nowMs: Date.now(),
  });
  assert.equal(v.ok, false);
  assert.deepEqual(v.blockers.map(b => b.code), ['NO_TEXT']);
  assert.equal(v.blockers[0].waitMs, 0, 'content is static: quarantine, never defer');
});

test('config rejects unknown keys and wrong types at boot', () => {
  const { load, ConfigValidationError } = require('../src/core/config');
  const dir = tmpDir('strict-config');
  const write = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };

  const unknown = write('unknown.yaml', 'agent:\n  recon:\n    defaultTz: null\n  action:\n    maxDefer: 3\n');
  assert.throws(() => load({ configPath: unknown }), (e) => e instanceof ConfigValidationError && /unknown key: agent\.action\.maxDefer/.test(e.message));

  const wrong = write('wrong.yaml', 'agent:\n  action:\n    retryBaseMs: "six"\n');
  assert.throws(() => load({ configPath: wrong }), (e) => e instanceof ConfigValidationError && /action\.retryBaseMs must be number/.test(e.message));

  const legacyKey = write('legacy.yaml', 'agent:\n  postcare:\n    enabled: true\n');
  assert.throws(() => load({ configPath: legacyKey }), /unknown key: agent\.postcare/);

  const watchdogSection = write('watchdog.yaml', 'agent:\n  offline: false\nwatchdog:\n  staleAfterSec: 180\n');
  assert.throws(() => load({ configPath: watchdogSection }), /unknown config section: watchdog/);

  const good = write('good.yaml', 'agent:\n  action:\n    retryBaseMs: 3600000\n    retryMaxMs: 7200000\n  observer:\n    cohortsDays: [1, 3]\n');
  const cfg = load({ configPath: good });
  assert.equal(cfg.action.retryBaseMs, 3600000);
  assert.equal(cfg.action.retryMaxMs, 7200000);
  assert.deepEqual(cfg.observer.cohortsDays, [1, 3]);
  assert.ok(cfg.profiles.dir.endsWith('profiles'));
});

test('orchestrator and daemonEngine share one runtime factory', () => {
  const fsx = require('fs');
  const o = fsx.readFileSync(path.join(ROOT, 'agent', 'src', 'engines', 'orchestrator.js'), 'utf8');
  const d = fsx.readFileSync(path.join(ROOT, 'agent', 'src', 'engines', 'daemonEngine.js'), 'utf8');
  assert.ok(/require\('\.\/runtimeFactory'\)/.test(o), 'orchestrator must use runtimeFactory');
  assert.ok(/require\('\.\/runtimeFactory'\)/.test(d), 'daemonEngine must use runtimeFactory');
  assert.ok(!/new ActionEngine/.test(o), 'orchestrator must not build engines directly');
  assert.ok(!/new ActionEngine/.test(d), 'daemonEngine must not build engines directly');

  const { createRuntime } = require('../src/engines/runtimeFactory');
  const dir = tmpDir('runtime');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  const rt = createRuntime(cfg, { log: { debug() {}, info() {}, warn() {}, error() {} } });
  try {
    assert.ok(rt.bridge && rt.identity && !rt.guard, 'runtime wires bridge/identity and no shadow guard');
    const action = rt.actionEngine({ close() {} });
    const recon = rt.reconEngine({ close() {} });
    assert.equal(action.bridge, rt.bridge, 'action engine must use the shared bridge');
    assert.equal(recon.bridge, rt.bridge, 'recon engine must use the shared bridge');
  } finally { rt.bridge.close(); }
});

test('kv PAUSED stops the worker before any claim', async () => {
  const dir = tmpDir('kv-pause');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), { leaseReconMs: 60000, leaseActionMs: 60000 });
  try {
    bridge.upsertTarget({ alias: 'biz-p', biz: 'BIZ', name: 'P' });
    bridge.seedItems([{ account: 'p@example.com', target: 'biz-p', payload: { text: 'x'.repeat(40) } }]);
    const engine = new DaemonEngine({
      cfg, bridge, adapterFactory: () => ({ close() {} }), proxies: null,
      forensics: null, log: { debug() {}, info() {}, warn() {}, error() {} }, offline: true,
    });
    bridge.setPaused(true, 'test');
    assert.equal(await engine.step(), null);
    assert.equal(bridge.stats().byState.NEW, 1, 'paused worker must not claim');
    assert.equal(bridge.stats().byState.RECON_LOCKED, 0);
    bridge.setPaused(false);
    assert.ok(bridge.stats().ready.recon >= 1);
  } finally { bridge.close(); }
});

test('control plane exposes only GET /health', async () => {
  const { startControl } = require('../src/ops/control');
  const dir = tmpDir('control');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const engine = { paused: false };
  const log = { info() {}, warn() {}, error() {}, debug() {} };
  let control = null;
  try {
    control = await startControl({ cfg: { daemon: { port: 0 } }, engine, bridge, log, token: '', port: 0 });
    const base = 'http://127.0.0.1:' + control.port;
    const health = await fetch(base + '/health');
    assert.equal(health.status, 200);
    const body = await health.json();
    assert.equal(body.ok, true);
    assert.equal(typeof body.pid, 'number');
    assert.equal(body.paused, false);
    assert.ok(body.queueCounts && typeof body.queueCounts === 'object');

    for (const p of ['/status', '/metrics', '/pause', '/resume', '/reload', '/stop']) {
      const res = await fetch(base + p);
      assert.equal(res.status, 404, p + ' must be gone');
    }
    const post = await fetch(base + '/health', { method: 'POST' });
    assert.equal(post.status, 405);
  } finally {
    if (control) await control.close();
    bridge.close();
  }
});

test('watchdog code is gone from the repository', () => {
  assert.equal(fs.existsSync(path.join(ROOT, 'agent', 'bin', 'watchdog.js')), false);
  assert.equal(fs.existsSync(path.join(ROOT, 'agent', 'src', 'ops', 'watchdog.js')), false);
});
test('observer refuses the posting proxy pool and never carries cookies', async () => {
  const { Observer } = require('../src/engines/observer');
  const dir = tmpDir('observer');
  const pool = path.join(dir, 'posting.txt');
  fs.writeFileSync(pool, '127.0.0.1:9000\n');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const obsPool = path.join(dir, 'observer.txt');
  fs.writeFileSync(obsPool, '127.0.0.1:9100\n');
  try {
    assert.throws(() => new Observer({
      cfg: { proxiesFile: pool, observer: { proxyPoolPath: pool }, recon: {}, timeouts: {} },
      bridge,
    }), /must differ/);

    let sawCookie = false;
    const adapter = {
      resolve: async () => ({ biz: 'B1', name: 'Biz One' }),
      verify: async (alias, encids, ctx) => {
        sawCookie = Array.isArray(ctx.cookies) && ctx.cookies.length > 0;
        return [];
      },
      _gql: async () => ({
        json: [{ data: { business: { name: 'Biz One', city: 'Seattle', reviewCount: 123, reviews: { totalCount: 1, edges: [{ node: { encid: 'ENCID-1' } }], pageInfo: { hasNextPage: false } } } } }],
      }),
      close() {},
    };
    const cfg = { proxiesFile: pool, observer: { proxyPoolPath: obsPool, cohortsDays: [1, 3] }, recon: { proxyTtlSec: 60 }, timeouts: { resolveMs: 1000 } };
    const o = new Observer({ cfg, bridge, adapter, proxies: { pick: () => null } });
    const row = await o.enrichTarget('biz-x');
    assert.equal(row.biz, 'B1');
    assert.equal(row.city, 'Seattle');
    assert.equal(row.reviewCount, 123);
    assert.equal(row.hours, null, 'GQL has no hours; DOM backfills at action time');
    assert.equal(row.complete, true);

    bridge.scheduleObserverChecks('it-1', 'biz-x', 'ENCID-1', [1, 3], 'test');
    assert.equal(bridge.dueObserverChecks(10).length, 0, 'future cohorts are not due');
    bridge.db.prepare('UPDATE observer_checks SET due_at=0 WHERE review_encid=?').run('ENCID-1');
    const out = await o.runDueChecks(10);
    assert.equal(out.checked, 2);
    assert.equal(out.buckets.recommended, 2);
    assert.equal(sawCookie, false, 'observer must never send author cookies');
    const stats = bridge.observerStats();
    assert.equal(stats.checked === undefined ? stats.total : stats.total, 2);
    assert.equal(stats.due, 0);
  } finally { bridge.close(); }
});

test('observer missing pool fails only the observe command', () => {
  const { Observer } = require('../src/engines/observer');
  const dir = tmpDir('observer-missing');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const o = new Observer({
      cfg: { proxiesFile: path.join(dir, 'posting.txt'), observer: { proxyPoolPath: path.join(dir, 'nope.txt') }, recon: {}, timeouts: {} },
      bridge,
    });
    assert.throws(() => o.init(), /not found/);
    // other commands still work against the same bridge
    assert.ok(bridge.queueCounts());
  } finally { bridge.close(); }
});

test('identity pin writes account geo columns used by seed and recon', () => {
  const dir = tmpDir('pin-geo');
  const res = runCli(['identity', '--action', 'pin', '--email', 'pin@example.com', '--city', 'Seattle', '--proxy', '10.0.0.5:8080', '--age', '200', '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.data.account.city, 'Seattle');
  assert.equal(res.json.data.account.tz, 'America/Los_Angeles');
  assert.ok(String(res.json.data.account.stickyProxyId).includes('10.0.0.5'));
  assert.ok(res.json.data.account.profileDir.endsWith('pin@example.com') === false);
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const row = bridge.getAccount('pin@example.com');
    assert.equal(row.city, 'Seattle');
    assert.equal(row.tz, 'America/Los_Angeles');
    assert.equal(row.sticky_proxy_id, '10.0.0.5:8080');
    assert.ok(row.profile_dir.includes('profiles'));
  } finally { bridge.close(); }
});

test('offline action schedules four observer cohorts and no outbox when disabled', () => {
  const dir = tmpDir('cohorts');
  seed(dir, 1);
  const res = runCli(['run', '--offline', '--limit', '1', '--rate', '20', '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.data.action.done, 1);
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const rows = bridge.db.prepare('SELECT cohort_day, due_at, checked_at FROM observer_checks').all();
    assert.equal(rows.length, 4);
    assert.deepEqual(rows.map(r => Number(r.cohort_day)).sort((a, b) => a - b), [1, 3, 7, 30]);
    assert.ok(rows.every(r => r.checked_at === null && Number(r.due_at) > Date.now()));
    const outbox = bridge.db.prepare('SELECT COUNT(*) n FROM outbox').get();
    assert.equal(Number(outbox.n), 0, 'legacyOutbox.enabled=false must not write outbox rows');
  } finally { bridge.close(); }
});

test('author engines contain no NotRecommended read and no Math.random journey', () => {
  const recon = fs.readFileSync(path.join(ROOT, 'agent', 'src', 'engines', 'recon.js'), 'utf8');
  const action = fs.readFileSync(path.join(ROOT, 'agent', 'src', 'engines', 'action.js'), 'utf8');
  assert.ok(!/NotRecommendedReviewsPageData/.test(recon), 'recon must not read review buckets');
  assert.ok(!/NotRecommendedReviewsPageData/.test(action), 'action must not read review buckets');
  const yelp = fs.readFileSync(path.join(ROOT, 'agent', 'src', 'adapters', 'yelp.js'), 'utf8');
  assert.ok(!/Math\.random\(/.test(yelp), 'browser journey/timing must use createSeededRng');
  assert.ok(/createSeededRng/.test(yelp), 'seeded RNG must be used');
});
test('browser session handle is closed when the action is paced or blocked', async () => {
  const { ActionEngine } = require('../src/engines/action');
  const dir = tmpDir('session-leak');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), { leaseReconMs: 60000, leaseActionMs: 60000 });
  const noop = { debug() {}, info() {}, warn() {}, error() {} };
  const text = 'This review is long enough to pass the minimum length requirement and describe a real visit.';
  const mk = suffix => {
    const account = `leak-${suffix}@example.com`;
    const target = `biz-leak-${suffix}`;
    bridge.upsertTarget({ alias: target, biz: 'BIZ', name: 'B', city: 'San Francisco' });
    bridge.seedItems([{ account, target, payload: { alias: target, rating: 5, text } }]);
    const it = bridge.claim('recon', 'setup');
    bridge.passRecon(it.id, {
      session: { proxy_url: 'direct://', user_agent: 'ua', cookies: [{ name: 'zss', value: 'x' }], created_at: Date.now(), expires_at: Date.now() + 600000, tz: 'America/Los_Angeles' },
      facts: { alias: target, biz: 'BIZ', rating: 5, text },
    });
    return { account, target };
  };
  const sessions = new Map();
  let closed = 0;
  const engine = new ActionEngine({
    cfg, bridge, browserSessions: sessions,
    adapter: { create: async () => { throw new Error('must not mutate'); }, close() {} },
    proxies: null, forensics: null, log: noop, offline: true,
  });
  const realPace = engine._pace.bind(engine);
  engine._pace = async () => ({ skip: true, waitMs: 1000, reason: 'ACCOUNT_COOLDOWN' });
  try {
    const paced = mk('pace');
    sessions.set(paced.account, { close() { closed++; } });
    const r1 = await engine.tick('w');
    assert.equal(r1.state, 'ACTION_RETRY');
    assert.equal(closed, 1, 'pace skip must close the pre-opened browser');
    assert.equal(sessions.size, 0, 'registry must not retain a closed handle');

    engine._pace = async () => ({ skip: false, blocked: { code: 'NO_ACCOUNT', message: 'static block' } });
    const blocked = mk('blocked');
    sessions.set(blocked.account, { close() { closed++; } });
    const r2 = await engine.tick('w');
    assert.equal(r2.state, 'QUARANTINE', 'a static policy blocker quarantines instead of deferring');
    assert.equal(closed, 2, 'a blocked action must close the pre-opened browser');
    assert.equal(sessions.size, 0);
  } finally { bridge.close(); }
});

test('seed --alias/--text runs a one-line job without a targets file', () => {
  const dir = tmpDir('seed-one-line');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const text = 'This review is long enough to pass the minimum length requirement and describe a real visit.';
  try {
    bridge.upsertAccount({ email: 'one@example.com', pass: 'x', state: 'valid', city: 'Norfolk', tz: 'America/New_York', stickyProxyId: '1.2.3.4:1' });
    bridge.upsertTarget({ alias: 'biz-one', biz: 'BIZ-ONE', name: 'One', city: 'Norfolk', hoursJson: JSON.stringify({ open: 11, close: 21, days: [0, 1, 2, 3, 4, 5, 6] }), reviewCount: 5 });
  } finally { bridge.close(); }
  const res = runCli(['seed', '--alias', 'biz-one', '--text', text, '--rating', '4', '--no-auto-enrich', '--no-legacy', '--limit', '1', '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.data.items, 1);
  assert.equal(res.json.data.sample[0].rating, 4);
  assert.equal(res.json.data.sample[0].textChars, text.length);
  const check = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const row = check.db.prepare('SELECT account, target, state FROM items').get();
    assert.equal(row.account, 'one@example.com');
    assert.equal(row.target, 'biz-one');
    assert.equal(row.state, 'NEW');
  } finally { check.close(); }
});

test('seed accepts a biz-only target and flags the missing hours', () => {
  const { Seeder, inlineTarget } = require('../src/state/seed');
  const dir = tmpDir('seed-soft-hours');
  const cfg = loadConfig({ dataDir: dir });
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const noop = { debug() {}, info() {}, warn() {}, error() {} };
  const text = 'This review is long enough to pass the minimum length requirement and describe a real visit.';
  try {
    bridge.upsertAccount({ email: 'h@example.com', pass: 'x', state: 'valid', city: 'Norfolk', tz: 'America/New_York', stickyProxyId: '1.2.3.4:1' });
    bridge.upsertTarget({ alias: 'biz-h', biz: 'BIZ-H', name: 'H', city: 'Norfolk', reviewCount: 10 });
    const plan = new Seeder({ cfg, bridge, log: noop }).plan({ fromLegacy: false, onlyTargets: true, inlineTargets: [inlineTarget('biz-h', text)], limit: 1 });
    assert.equal(plan.items, 1, 'hours_json is no longer a hard requirement');
    const payload = JSON.parse(bridge.db.prepare('SELECT payload_json FROM items').get().payload_json);
    assert.ok(payload.softWarnings.includes('missing_hours'));
  } finally { bridge.close(); }
});

test('enrich uses GQL once (no HTML, no Fusion key) and completes with biz+city', async () => {
  const { Observer } = require('../src/engines/observer');
  const dir = tmpDir('enrich-gql');
  const cfg = loadConfig({ dataDir: dir });
  cfg.observer.proxyPoolPath = path.join(dir, 'observers.txt');
  fs.writeFileSync(cfg.observer.proxyPoolPath, '127.0.0.1:9000\n');
  delete process.env.YELP_FUSION_API_KEY;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const noop = { debug() {}, info() {}, warn() {}, error() {} };
  let resolves = 0;
  let gqls = 0;
  let seenCtx = null;
  const adapter = {
    resolve: async () => { resolves++; return { biz: 'BIZ-GQL', name: 'G' }; },
    _gql: async (ctx) => {
      gqls++;
      seenCtx = ctx;
      return { json: [{ data: { business: { name: 'G', city: 'Norfolk', reviewCount: 42 } } }] };
    },
  };
  const proxies = {
    all: () => [{ host: '127.0.0.1', port: 9000 }],
    pick: () => ({ host: '127.0.0.1', port: 9000, kind: 'http', u: '', p: '', key: 'k' }),
  };
  try {
    const obs = new Observer({ cfg, bridge, log: noop, adapter, proxies });
    const row = await obs.enrichTarget('biz-gql');
    assert.equal(resolves, 1, 'resolve must run exactly once');
    assert.equal(gqls, 1);
    assert.equal(seenCtx.cookies.length, 0, 'observer context must be cookie-free');
    assert.equal(row.city, 'Norfolk');
    assert.equal(row.biz, 'BIZ-GQL');
    assert.equal(row.reviewCount, 42);
    assert.equal(row.complete, true, 'hours are optional at enrich time');
    assert.equal(row.source, 'gql');
    assert.equal(row.hours, null);
    assert.equal(typeof obs._html, 'undefined', 'HTML scrape must be removed');
    assert.equal(typeof obs._warmBrowser, 'undefined', 'warm browser must be removed');
    assert.equal(typeof obs.parseBusiness, 'undefined');
  } finally { bridge.close(); }
});

test('action backfills hours from the business page and keeps the visit inside them', async () => {
  const { ActionEngine } = require('../src/engines/action');
  const dir = tmpDir('visit-dom-hours');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), { leaseReconMs: 60000, leaseActionMs: 60000 });
  const noop = { debug() {}, info() {}, warn() {}, error() {} };
  const text = 'This review is long enough to pass the minimum length requirement and describe a real visit.';
  try {
    bridge.upsertAccount({ email: 'dom@example.com', pass: 'x', state: 'valid', city: 'Norfolk', tz: 'America/New_York', stickyProxyId: '1.2.3.4:1' });
    bridge.upsertTarget({ alias: 'biz-dom', biz: 'BIZ-DOM', name: 'D', city: 'Norfolk', reviewCount: 5 });
    bridge.seedItems([{ account: 'dom@example.com', target: 'biz-dom', payload: { alias: 'biz-dom', rating: 5, text } }]);
    const it = bridge.claim('recon', 'setup');
    bridge.passRecon(it.id, {
      session: { proxy_url: 'direct://', user_agent: 'ua', cookies: [{ name: 'zss', value: 'x' }], created_at: Date.now(), expires_at: Date.now() + 600000, tz: 'America/New_York' },
      facts: { alias: 'biz-dom', biz: 'BIZ-DOM', rating: 5, text },
    });
    const engine = new ActionEngine({
      cfg, bridge, proxies: null, forensics: null, log: noop, offline: true,
      adapter: {
        create: async (ctx, job) => {
          if (job.resolveVisit) job.resolveVisit('10 AM - 2 PM');
          return { status: 200, verdict: 'created', encid: 'ENC-DOM', shape: {}, journey: { hours: '10 AM - 2 PM' } };
        },
        close() {},
      },
    });
    const res = await engine.tick('w');
    assert.equal(res.state, 'ACTION_DONE');
    const saved = JSON.parse(bridge.get(it.id).result_json);
    const hour = new Date(Number(saved.timeVisited) * 1000).getUTCHours();
    assert.ok(hour >= 10 && hour <= 13, `visit hour ${hour} outside the DOM window 10-14`);
    const backfilled = JSON.parse(bridge.getTarget('biz-dom').hours_json);
    assert.equal(backfilled.open, 10);
    assert.equal(backfilled.close, 14);
    const actionSrc = fs.readFileSync(path.join(ROOT, 'agent', 'src', 'engines', 'action.js'), 'utf8');
    assert.ok(!/\.readHours\s*\(/.test(actionSrc), 'no separate browser/hours probe may exist');
  } finally { bridge.close(); }
});

test('action falls back to 11:00-20:00 when hours are unknown everywhere', async () => {
  const { ActionEngine } = require('../src/engines/action');
  const dir = tmpDir('visit-default-hours');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), { leaseReconMs: 60000, leaseActionMs: 60000 });
  const noop = { debug() {}, info() {}, warn() {}, error() {} };
  const text = 'This review is long enough to pass the minimum length requirement and describe a real visit.';
  try {
    bridge.upsertAccount({ email: 'def@example.com', pass: 'x', state: 'valid', city: 'Norfolk', tz: 'America/New_York', stickyProxyId: '1.2.3.4:1' });
    bridge.upsertTarget({ alias: 'biz-def', biz: 'BIZ-DEF', name: 'D', city: 'Norfolk', reviewCount: 5 });
    bridge.seedItems([{ account: 'def@example.com', target: 'biz-def', payload: { alias: 'biz-def', rating: 5, text } }]);
    const it = bridge.claim('recon', 'setup');
    bridge.passRecon(it.id, {
      session: { proxy_url: 'direct://', user_agent: 'ua', cookies: [{ name: 'zss', value: 'x' }], created_at: Date.now(), expires_at: Date.now() + 600000, tz: 'America/New_York' },
      facts: { alias: 'biz-def', biz: 'BIZ-DEF', rating: 5, text },
    });
    const engine = new ActionEngine({
      cfg, bridge, proxies: null, forensics: null, log: noop, offline: true,
      adapter: { create: async () => ({ status: 200, verdict: 'created', encid: 'ENC-DEF', shape: {} }), close() {} },
    });
    const res = await engine.tick('w');
    assert.equal(res.state, 'ACTION_DONE');
    const hour = new Date(Number(JSON.parse(bridge.get(it.id).result_json).timeVisited) * 1000).getUTCHours();
    assert.ok(hour >= 11 && hour <= 19, `visit hour ${hour} outside the 11-20 fallback`);
  } finally { bridge.close(); }
});

test('exit geo refuses a different region even when the timezone matches', async () => {
  const { createExitGeo } = require('../src/net/exitGeo');
  const cfg = loadConfig({ dataDir: tmpDir('exitgeo-unit') });
  const noop = { debug() {}, info() {}, warn() {}, error() {} };
  const florida = createExitGeo({
    cfg, offline: false, log: noop,
    lookup: async () => ({ country: 'US', region: 'Florida', timezone: 'America/New_York' }),
  });
  try {
    assert.equal(await florida.verify({ key: 'px-fl' }, { state: 'VA', tz: 'America/New_York' }), false,
      'Matching tz must not let a Florida exit pass as Virginia');
  } finally { florida.close(); }
  const noRegion = createExitGeo({
    cfg, offline: false, log: noop,
    lookup: async () => ({ country: 'US', region: null, timezone: 'America/New_York' }),
  });
  try {
    assert.equal(await noRegion.verify({ key: 'px-nr' }, { state: 'VA', tz: 'America/New_York' }), true,
      'tz is the fallback only when region is missing');
  } finally { noRegion.close(); }
});

test('magic-link rotation verifies exit geo for a country-only pool', async () => {
  const { ReconEngine } = require('../src/engines/recon');
  const text = 'A review long enough to satisfy the recon contract and describe a real visit.';
  const run = async (geoOk) => {
    const dir = tmpDir(`link-geo-${geoOk ? 'ok' : 'bad'}`);
    const cfg = loadConfig({ dataDir: dir });
    cfg.offline = false;
    cfg.recon.linkMaxAttempts = 2;
    const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
    const current = { key: 'px0', host: '10.0.0.1', port: 9000, kind: 'http', u: 'user-country-us-session-a', explicit: true };
    const candidate = { key: 'px1', host: '10.0.0.1', port: 9000, kind: 'http', u: 'user-country-us-session-b', explicit: true };
    let verified = 0;
    const proxies = {
      byId: id => (String(id) === 'px0' ? current : candidate),
      healthFor: () => ({ alive: true, dead: false, missing: false, until: 0 }),
      report: () => {},
      pickByCountry: () => candidate,
      pickSameGeo: () => null,
      pick: () => null,
    };
    const exitGeo = { verify: async (px, want) => { verified++; assert.equal(want.state, 'VA'); return geoOk; } };
    const adapter = { login: async () => ({ row: { state: 'link' }, browser: null }), close() {} };
    try {
      bridge.upsertAccount({ email: 'geo@example.com', pass: 'p', state: 'valid', city: 'Norfolk', tz: 'America/New_York', locale: 'en-US', stickyProxyId: 'px0' });
      bridge.upsertTarget({ alias: 'biz-geo', biz: 'BIZ-GEO', name: 'G', city: 'Norfolk', hoursJson: JSON.stringify({ open: 11, close: 21, days: [0, 1, 2, 3, 4, 5, 6] }), reviewCount: 10 });
      bridge.seedItems([{ account: 'geo@example.com', target: 'biz-geo', payload: { alias: 'biz-geo', rating: 5, text } }]);
      const engine = new ReconEngine({
        cfg, bridge, adapter, proxies, forensics: null, exitGeo,
        log: { debug() {}, info() {}, warn() {}, error() {} },
        offline: false, keepBrowser: false, browserSessions: new Map(),
      });
      const res = await engine.tick('w');
      const acc = bridge.getAccount('geo@example.com');
      if (geoOk) {
        assert.equal(res.code, 'LINK_ROTATE_RETRY');
        assert.equal(verified, 1);
        assert.equal(acc.sticky_proxy_id, 'px1', 'verified exit is pinned');
        assert.equal(acc.state, 'valid');
      } else {
        assert.equal(res.code, 'LINK_ROTATE_RETRY');
        assert.equal(res.state, 'RECON_FAILED');
        assert.equal(verified, 1);
        assert.equal(acc.state, 'valid', 'an unverified exit never becomes needs_email');
        assert.equal(acc.sticky_proxy_id, 'px0', 'unverified exit is never pinned');
      }
    } finally { bridge.close(); }
  };
  await run(true);
  await run(false);
});

test('timeVisited is sampled at action time and saved in result_json', async () => {
  const { ActionEngine } = require('../src/engines/action');
  const dir = tmpDir('visit-action');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), { leaseReconMs: 60000, leaseActionMs: 60000 });
  const noop = { debug() {}, info() {}, warn() {}, error() {} };
  const text = 'This review is long enough to pass the minimum length requirement and describe a real visit.';
  const session = () => ({ proxy_url: 'direct://', user_agent: 'ua', cookies: [{ name: 'zss', value: 'x' }], created_at: Date.now(), expires_at: Date.now() + 600000, tz: 'America/New_York' });
  const add = (email, alias, payload) => {
    bridge.upsertAccount({ email, pass: 'x', state: 'valid', city: 'Norfolk', tz: 'America/New_York', stickyProxyId: '1.2.3.4:1' });
    bridge.upsertTarget({ alias, biz: 'BIZ-' + alias, name: alias, city: 'Norfolk', hoursJson: JSON.stringify({ open: 20, close: 23, days: [0, 1, 2, 3, 4, 5, 6] }), reviewCount: 5 });
    bridge.seedItems([{ account: email, target: alias, payload }]);
    const it = bridge.claim('recon', 'setup');
    bridge.passRecon(it.id, { session: session(), facts: { alias, biz: 'BIZ-' + alias, rating: 5, text } });
    return it.id;
  };
  try {
    const fresh = add('v1@example.com', 'biz-v1', { alias: 'biz-v1', rating: 5, text });
    const legacy = add('v2@example.com', 'biz-v2', { alias: 'biz-v2', rating: 5, text, timeVisited: 1700000000 });
    const engine = new ActionEngine({
      cfg, bridge, proxies: null, forensics: null, log: noop, offline: true,
      adapter: { create: async () => ({ status: 200, verdict: 'created', encid: 'ENC', shape: {} }), close() {} },
    });
    const before = Math.floor(Date.now() / 1000);
    const r1 = await engine.tick('w');
    assert.equal(r1.state, 'ACTION_DONE');
    const saved1 = JSON.parse(bridge.get(fresh).result_json);
    assert.ok(Number(saved1.timeVisited) >= before - 22 * 86400, 'visit must be sampled around the action clock');
    const hour = new Date(Number(saved1.timeVisited) * 1000).getUTCHours();
    assert.ok(hour >= 20 && hour <= 22, `visit hour ${hour} outside the target window 20-23`);

    const r2 = await engine.tick('w');
    assert.equal(r2.state, 'ACTION_DONE');
    const saved2 = JSON.parse(bridge.get(legacy).result_json);
    assert.equal(Number(saved2.timeVisited), 1700000000, 'legacy frozen timeVisited is preserved');
  } finally { bridge.close(); }
});

test('seed --alias/--text creates one clean item and auto-enriches a missing target', async () => {
  const { Seeder, inlineTarget } = require('../src/state/seed');
  const dir = tmpDir('seed-inline');
  const cfg = loadConfig({ dataDir: dir });
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const noop = { debug() {}, info() {}, warn() {}, error() {} };
  const text = 'This review is long enough to pass the minimum length requirement and describe a real visit.';
  const calls = [];
  try {
    bridge.upsertAccount({ email: 'i@example.com', pass: 'x', state: 'valid', city: 'Norfolk', tz: 'America/New_York', stickyProxyId: '1.2.3.4:1' });
    const observer = {
      enrichTarget: async alias => {
        calls.push(alias);
        bridge.upsertTarget({ alias, biz: 'BIZ-NEW', name: 'New', city: 'Norfolk', hoursJson: JSON.stringify({ open: 11, close: 21, days: [0, 1, 2, 3, 4, 5, 6] }), reviewCount: 5 });
        return { alias, complete: true, source: 'mock' };
      },
    };
    const seeder = new Seeder({ cfg, bridge, log: noop, observer });
    const enrich = await seeder.autoEnrich({ aliases: ['biz-new'], offline: false });
    assert.equal(enrich.enriched, 1);
    assert.deepEqual(calls, ['biz-new']);
    const plan = seeder.plan({ fromLegacy: false, onlyTargets: true, inlineTargets: [inlineTarget('biz-new', text, 4)], limit: 1 });
    assert.equal(plan.items, 1);
    assert.equal(plan.sample[0].target, 'biz-new');
    assert.equal(plan.sample[0].rating, 4);
    const row = bridge.db.prepare('SELECT payload_json FROM items').get();
    const payload = JSON.parse(row.payload_json);
    assert.equal(payload.text, text);
    assert.equal(payload.timeVisited, undefined);
    assert.equal(bridge.getAccount('i@example.com').link_attempts, 0);
  } finally { bridge.close(); }
});

test('run --dry-run builds a plan without any adapter or browser call', async () => {
  const { Orchestrator } = require('../src/engines/orchestrator');
  const dir = tmpDir('dry-plan');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const noop = { debug() {}, info() {}, warn() {}, error() {} };
  const text = 'This review is long enough to pass the minimum length requirement and describe a real visit.';
  let adapterCalls = 0;
  try {
    bridge.upsertAccount({ email: 'd@example.com', pass: 'x', state: 'valid', city: 'Norfolk', tz: 'America/New_York', stickyProxyId: '1.2.3.4:1' });
    bridge.upsertTarget({ alias: 'biz-d', biz: 'BIZ', name: 'D', city: 'Norfolk', hoursJson: JSON.stringify({ open: 11, close: 21, days: [0, 1, 2, 3, 4, 5, 6] }), reviewCount: 5 });
    bridge.seedItems([{ account: 'd@example.com', target: 'biz-d', payload: { alias: 'biz-d', rating: 5, text } }]);
    const orchestrator = new Orchestrator({
      cfg, bridge, log: noop, runtime: {},
      adapterFactory: () => { adapterCalls++; return { close() {} }; },
    });
    const res = await orchestrator.run({ mode: 'both', simulate: true, limit: 2 });
    assert.equal(res.planOnly, true);
    assert.equal(res.plan.length, 1);
    assert.equal(res.plan[0].stage, 'recon');
    assert.equal(res.plan[0].alias, 'biz-d');
    assert.equal(adapterCalls, 0, 'a plan run must never build an adapter');
    assert.equal(bridge.db.prepare('SELECT state FROM items').get().state, 'NEW', 'a plan run must not claim');
  } finally { bridge.close(); }
});

test('edit-CTA reconciliation is already, not drift', async () => {
  const { ActionEngine } = require('../src/engines/action');
  const dir = tmpDir('edit-cta');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), { leaseReconMs: 60000, leaseActionMs: 60000 });
  const text = 'This review is long enough to pass the minimum length requirement and describe a real visit.';
  const adapter = Object.create(YelpAdapter.prototype);
  adapter.log = { warn() {}, info() {}, debug() {}, error() {} };
  adapter.listMyReviews = async () => [{ alias: 'biz-edit', encid: 'REV-EDIT' }];
  const found = await adapter._reconcileEdit({}, 'biz-edit');
  assert.deepEqual(found, { found: true, encid: 'REV-EDIT' });
  adapter.listMyReviews = async () => [];
  const absent = await adapter._reconcileEdit({}, 'biz-edit');
  assert.deepEqual(absent, { found: false, encid: null });

  const make = (suffix) => {
    const target = `biz-edit-${suffix}`;
    bridge.upsertTarget({ alias: target, biz: `BIZ-${suffix}`, name: 'E', city: 'Norfolk' });
    bridge.seedItems([{ account: `edit-${suffix}@example.com`, target, payload: { alias: target, rating: 5, text } }]);
    const it = bridge.claim('recon', 'setup');
    bridge.passRecon(it.id, {
      session: { proxy_url: 'direct://', user_agent: 'ua', cookies: [{ name: 'zss', value: 'x' }], created_at: Date.now(), expires_at: Date.now() + 600000 },
      facts: { alias: target, biz: `BIZ-${suffix}`, rating: 5, text },
    });
    return it;
  };
  try {
    const withId = make('with');
    const engine = new ActionEngine({
      cfg, bridge,
      adapter: {
        listMyReviews: async () => [],
        create: async () => ({ status: 200, verdict: 'already', encid: 'REV-EDIT', via: 'edit-cta-reconcile', shape: {} }),
        close() {},
      },
      proxies: null, forensics: null,
      log: { debug() {}, info() {}, warn() {}, error() {} }, offline: true,
    });
    engine._pace = async () => ({ skip: false, waitMs: 0 });
    const r1 = await engine.tick('w');
    assert.equal(r1.state, 'ACTION_DONE');
    assert.equal(r1.verdict, 'already');
    const saved = bridge.get(withId.id);
    assert.equal(saved.result.verdict, 'already');
    assert.equal(saved.result.encid, 'REV-EDIT');
    assert.equal(saved.drift_json, null);
    assert.equal(bridge.db.prepare('SELECT COUNT(*) n FROM observer_checks WHERE review_encid=?').get('REV-EDIT').n, 4);

    const withoutId = make('without');
    const engine2 = new ActionEngine({
      cfg, bridge,
      adapter: {
        listMyReviews: async () => [],
        create: async () => ({ status: 200, verdict: 'already', encid: null, via: 'edit-cta-reconcile', shape: {} }),
        close() {},
      },
      proxies: null, forensics: null,
      log: { debug() {}, info() {}, warn() {}, error() {} }, offline: true,
    });
    engine2._pace = async () => ({ skip: false, waitMs: 0 });
    const r2 = await engine2.tick('w');
    assert.equal(r2.state, 'ACTION_DONE');
    assert.equal(bridge.get(withoutId.id).state, 'ACTION_DONE');
    assert.equal(bridge.get(withoutId.id).error_code, null);
    assert.equal(bridge.db.prepare('SELECT COUNT(*) n FROM observer_checks WHERE item_id=?').get(withoutId.id).n, 0);
  } finally { bridge.close(); }
});

test('timed-out submit reconciles an already-landed review before retrying', async () => {
  const { ActionEngine } = require('../src/engines/action');
  const { AppError, CODES } = require('../src/core/errors');
  const dir = tmpDir('timeout-reconcile');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), { leaseReconMs: 60000, leaseActionMs: 60000 });
  const text = 'This review is long enough to pass the minimum length requirement and describe a real visit.';
  try {
    bridge.upsertTarget({ alias: 'biz-timeout', biz: 'BIZ-T', name: 'T', city: 'Norfolk' });
    bridge.seedItems([{ account: 'timeout@example.com', target: 'biz-timeout', payload: { alias: 'biz-timeout', rating: 5, text } }]);
    const it = bridge.claim('recon', 'setup');
    bridge.passRecon(it.id, {
      session: { proxy_url: 'direct://', user_agent: 'ua', cookies: [{ name: 'zss', value: 'x' }], created_at: Date.now(), expires_at: Date.now() + 600000 },
      facts: { alias: 'biz-timeout', biz: 'BIZ-T', rating: 5, text },
    });
    let submits = 0;
    const engine = new ActionEngine({
      cfg, bridge,
      adapter: {
        listMyReviews: async () => [{ alias: 'biz-timeout', encid: 'REV-TIMEOUT' }],
        create: async (ctx, job) => {
          submits++;
          if (job.onPhase) await job.onPhase('submit');
          throw new AppError(CODES.NETWORK_TIMEOUT, 'response lost after submit');
        },
        close() {},
      },
      proxies: null, forensics: null,
      log: { debug() {}, info() {}, warn() {}, error() {} }, offline: true,
    });
    engine._pace = async () => ({ skip: false, waitMs: 0 });
    const res = await engine.tick('w');
    assert.equal(submits, 1, 'must not submit twice');
    assert.equal(res.state, 'ACTION_DONE');
    assert.equal(res.verdict, 'already');
    const row = bridge.get(it.id);
    assert.equal(row.state, 'ACTION_DONE');
    assert.equal(row.drift_json, null);
    assert.equal(row.result.encid, 'REV-TIMEOUT');
    assert.equal(bridge.db.prepare('SELECT COUNT(*) n FROM observer_checks WHERE review_encid=?').get('REV-TIMEOUT').n, 4);
  } finally { bridge.close(); }
});

test('resource exit preserves the original error code', () => {
  const { decideExit } = require('../src/core/errors');
  const { selectResourceCode } = require('../src/cli/commands');
  const outcome = { action: { sessionExpired: 2, mutated: 1 }, errors: { SESSION_EXPIRED: 2 } };
  assert.equal(decideExit(outcome), 4);
  assert.equal(selectResourceCode(outcome.errors), 'SESSION_EXPIRED');
  assert.equal(selectResourceCode({ PINNED_PROXY_DEAD: 1, PROXY_EXHAUSTED: 2 }), 'PINNED_PROXY_DEAD');
  assert.equal(selectResourceCode({ AUTH_INVALID: 1 }), 'AUTH_INVALID');
});

test('a pre-submit failure does not burn the target cooldown', async () => {
  const { ActionEngine } = require('../src/engines/action');
  const { AppError, CODES } = require('../src/core/errors');
  const dir = tmpDir('target-pace');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), { leaseReconMs: 60000, leaseActionMs: 60000 });
  const text = 'This review is long enough to pass the minimum length requirement and describe a real visit.';
  try {
    bridge.upsertTarget({ alias: 'biz-pace', biz: 'BIZ-P', name: 'P', city: 'Norfolk' });
    bridge.seedItems([{ account: 'pace@example.com', target: 'biz-pace', payload: { alias: 'biz-pace', rating: 5, text } }]);
    const it = bridge.claim('recon', 'setup');
    bridge.passRecon(it.id, {
      session: { proxy_url: 'direct://', user_agent: 'ua', cookies: [{ name: 'zss', value: 'x' }], created_at: Date.now(), expires_at: Date.now() + 600000 },
      facts: { alias: 'biz-pace', biz: 'BIZ-P', rating: 5, text },
    });
    const engine = new ActionEngine({
      cfg, bridge,
      adapter: {
        create: async () => { throw new AppError(CODES.PROXY_DEAD, 'proxy died before submit', { status: 407 }); },
        close() {},
      },
      proxies: null, forensics: null,
      log: { debug() {}, info() {}, warn() {}, error() {} }, offline: true,
    });
    engine._pace = async () => ({ skip: false, waitMs: 0 });
    const res = await engine.tick('w');
    assert.equal(res.state, 'NEW');
    assert.equal(bridge.get(it.id).error_code, CODES.PROXY_DEAD);
    const target = bridge.getTarget('biz-pace');
    assert.equal(target.last_action_at, null, 'navigation/proxy failure must not reserve the target');
  } finally { bridge.close(); }
});

test('browser sessions cap at one handoff and expire stale handles', async () => {
  const { BrowserSessions } = require('../src/core/browserSessions');
  const { effectiveActionWatermark } = require('../src/engines/runtimeFactory');
  assert.equal(effectiveActionWatermark({ recon: { actionWatermark: 4 }, adapters: { actionTransport: 'browser' } }), 1);
  assert.equal(effectiveActionWatermark({ recon: { actionWatermark: 4 }, adapters: { actionTransport: 'impit' } }), 4);
  assert.equal(effectiveActionWatermark({ recon: { actionWatermark: 0 }, adapters: { actionTransport: 'browser' } }), 0);

  let closed = 0;
  const sessions = new BrowserSessions(1000);
  sessions.set('a@example.com', { close() { closed++; } });
  assert.equal(sessions.size, 1);
  await sleep(1050);
  assert.equal(sessions.sweep(), 1);
  assert.equal(closed, 1);
  assert.equal(sessions.size, 0);

  const live = new BrowserSessions(120000);
  live.set('b@example.com', { close() { closed++; } });
  assert.equal(typeof live.take('b@example.com'), 'object');
  assert.equal(live.size, 0);

  const dir = tmpDir('daemon-browser-pause');
  const cfg = loadConfig({ dataDir: dir });
  cfg.adapters.actionTransport = 'browser';
  cfg.recon.actionWatermark = 4;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const handles = new BrowserSessions(120000);
  handles.set('c@example.com', { close() { closed++; } });
  try {
    const engine = new DaemonEngine({
      cfg, bridge, proxies: null, forensics: null,
      log: { debug() {}, info() {}, warn() {}, error() {} },
      runtime: {
        closeBrowsers: () => handles.closeAll(),
        sweepBrowsers: () => handles.sweep(),
        adapterFactory: () => ({ close() {} }),
        reconEngine: () => ({ tick: async () => null }),
        actionEngine: () => ({ tick: async () => null }),
      },
    });
    assert.equal(engine.effectiveWatermark(), 1);
    engine.pause();
    assert.equal(handles.size, 0);
  } finally { bridge.close(); }
});

test('gateway proxies keep distinct full user identities for sticky pins', () => {
  const { parseProxies, ProxyPool, keyOf } = require('../src/state/proxies');
  const items = parseProxies('gateway-user-a:pass-a\ngateway-user-b:pass-b\n');
  assert.equal(items.length, 2);
  assert.notEqual(items[0].key, items[1].key);
  const pool = new ProxyPool({ items });
  assert.equal(pool.byId(items[0].key).u, 'gateway-user-a');
  assert.equal(pool.byId(items[1].key).u, 'gateway-user-b');
  assert.ok(!items[0].key.includes(':pass-a'), 'key must not expose the password');

  // Existing accounts were pinned with the old 8-char hash. They must still
  // resolve, and the old key stored in proxy_session must never become a user.
  const parts = keyOf(items[0]).split('|');
  const legacyKey = `${parts[0]}|${parts[1]}|${parts[2].slice(0, 8)}`;
  assert.equal(pool.byId(legacyKey).u, 'gateway-user-a');
  const { ReconEngine } = require('../src/engines/recon');
  const engine = new ReconEngine({
    cfg: { recon: { proxyTtlSec: 60 } }, bridge: null, adapter: null, proxies: pool,
    log: { debug() {}, info() {}, warn() {}, error() {} },
  });
  const out = engine._proxyFor({
    email: 'legacy@example.com', sticky_proxy_id: legacyKey, proxy_session: legacyKey,
  });
  assert.equal(out.u, 'gateway-user-a', 'legacy proxy_session must not be used as a username');
  const healthPool = new ProxyPool({ items });
  healthPool.health[legacyKey] = { dead: true, until: 0 };
  assert.equal(healthPool.healthFor(items[0]).dead, true, 'legacy health keys must still gate the pin');
});

test('a dead pinned proxy fails fast and a cooling pin defers without an attempt', async () => {
  const { ReconEngine } = require('../src/engines/recon');
  const { parseProxies, ProxyPool } = require('../src/state/proxies');
  const dir = tmpDir('pinned-health');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = false;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const text = 'A review long enough to satisfy the recon contract and describe a real visit.';
  const mkPool = () => new ProxyPool({ items: parseProxies('10.9.9.9:8080\n') });
  const mkItem = (suffix, pool) => {
    const email = `pin-${suffix}@example.com`;
    bridge.upsertAccount({
      email, pass: 'p', state: 'valid', city: 'San Francisco', tz: 'America/Los_Angeles',
      locale: 'en-US', stickyProxyId: pool.all()[0].key, proxySession: pool.all()[0].u,
    });
    bridge.seedItems([{ account: email, target: `biz-pin-${suffix}`, payload: { alias: `biz-pin-${suffix}`, rating: 5, text } }]);
    return email;
  };
  try {
    const deadPool = mkPool();
    deadPool.report(deadPool.all()[0], false, '407');
    deadPool.report(deadPool.all()[0], false, '407');
    mkItem('dead', deadPool);
    const deadEngine = new ReconEngine({
      cfg, bridge, adapter: { close() {} }, proxies: deadPool, forensics: null,
      log: { debug() {}, info() {}, warn() {}, error() {} },
    });
    const dead = await deadEngine.tick('w');
    assert.equal(dead.state, 'QUARANTINE');
    assert.equal(dead.code, 'PINNED_PROXY_DEAD');
    const deadRow = bridge.db.prepare("SELECT error_code FROM items WHERE target='biz-pin-dead'").get();
    assert.equal(deadRow.error_code, 'PINNED_PROXY_DEAD');

    const coolPool = mkPool();
    const px = coolPool.all()[0];
    coolPool.report(px, false, '429');
    const wait = Number(coolPool.healthFor(px).until) - Date.now();
    assert.ok(wait > 60000);
    mkItem('cool', coolPool);
    const coolEngine = new ReconEngine({
      cfg, bridge, adapter: { close() {} }, proxies: coolPool, forensics: null,
      log: { debug() {}, info() {}, warn() {}, error() {} },
    });
    const cool = await coolEngine.tick('w');
    assert.equal(cool.state, 'RECON_FAILED');
    assert.equal(cool.code, 'PINNED_PROXY_COOLDOWN');
    const coolRow = bridge.db.prepare("SELECT attempts_recon,next_run_at,error_code FROM items WHERE target='biz-pin-cool'").get();
    assert.equal(coolRow.error_code, 'PINNED_PROXY_COOLDOWN');
    assert.equal(coolRow.attempts_recon, 0, 'a cooldown defer must not burn a recon attempt');
    assert.ok(Number(coolRow.next_run_at) > Date.now() + 60000);
  } finally { bridge.close(); }
});

test('CANNOT_CREATE_REVIEW_UPDATE classifies as already without encid', () => {
  const a = Object.create(YelpAdapter.prototype);
  const body = JSON.stringify([{ data: { createReview: { code: 'CANNOT_CREATE_REVIEW_UPDATE' } } }]);
  const r = a._classify(200, body, false, JSON.parse(body));
  assert.equal(r.verdict, 'already');
  assert.equal(r.encid, null);
});

test('browser journey is DOM-only and fails loud on selector drift', () => {
  const src = fs.readFileSync(path.join(ROOT, 'agent', 'src', 'adapters', 'yelp.js'), 'utf8');
  const start = src.indexOf('async _createInBrowser(');
  const end = src.indexOf('async login(', start);
  assert.ok(start > 0 && end > start);
  const body = src.slice(start, end);
  assert.ok(/DOM submit failed/.test(body), 'missing DOM selector must throw');
  assert.ok(!/credentials:\s*'include'/.test(body), 'no bare in-page mutation fallback');
  assert.ok(!/browser create failed/.test(body), 'old fetch fallback must be gone');
});

test('observer refuses a proxy exit pinned by a posting account', () => {
  const { Observer } = require('../src/engines/observer');
  const dir = tmpDir('observer-sticky');
  const posting = path.join(dir, 'posting.txt');
  const observerPool = path.join(dir, 'observer.txt');
  fs.writeFileSync(posting, '10.0.0.9:8080\n');
  fs.writeFileSync(observerPool, '10.0.0.5:8080\n');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.upsertAccount({ email: 'pinned@example.com', pass: 'x', state: 'valid', stickyProxyId: '10.0.0.5:8080' });
    const o = new Observer({
      cfg: { proxiesFile: posting, observer: { proxyPoolPath: observerPool }, recon: {}, timeouts: {} },
      bridge,
      adapter: { close() {} },
    });
    assert.throws(() => o.init(), /shares 1 exit/);
  } finally { bridge.close(); }
});

test('observer verify classifies recommended/filtered/removed/not_found', async () => {
  const { Observer } = require('../src/engines/observer');
  const dir = tmpDir('observer-4state');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const pool = path.join(dir, 'observer.txt');
  fs.writeFileSync(pool, '127.0.0.1:9100\n');
  try {
    bridge.upsertTarget({ alias: 'biz-x', biz: 'BIZ-X', name: 'X', city: 'Norfolk' });
    const adapter = {
      resolve: async () => ({ biz: 'BIZ-X' }),
      _gql: async (ctx, op, doc, vars) => {
        assert.equal(op, 'GetBusinessReviewFeed');
        assert.equal(vars.encBizId, 'BIZ-X');
        return {
          json: [{
            data: {
              business: {
                reviews: {
                  totalCount: 2,
                  edges: [{ node: { encid: 'REAL-1' } }, { node: { encid: 'REAL-2' } }],
                  pageInfo: { hasNextPage: false },
                },
              },
            },
          }],
        };
      },
      verify: async () => [
        { encid: 'FILT-1', state: 'filtered' },
        { encid: 'REM-1', state: 'removed' },
      ],
      close() {},
    };
    const o = new Observer({
      cfg: { proxiesFile: path.join(dir, 'posting.txt'), observer: { proxyPoolPath: pool }, recon: {}, timeouts: { resolveMs: 1000 } },
      bridge, adapter, proxies: { pick: () => null, all: () => [] },
    });
    const out = await o.verifyEncids('biz-x', ['REAL-1', 'FILT-1', 'REM-1', 'DOES-NOT-EXIST-000000']);
    const byId = Object.fromEntries(out.map(x => [x.encid, x.state]));
    assert.equal(byId['REAL-1'], 'recommended');
    assert.equal(byId['FILT-1'], 'filtered');
    assert.equal(byId['REM-1'], 'removed');
    assert.equal(byId['DOES-NOT-EXIST-000000'], 'not_found', 'absence must never default to recommended');
  } finally { bridge.close(); }
});

test('observer feed failure is unknown, never a silent not_found', async () => {
  const { Observer } = require('../src/engines/observer');
  const dir = tmpDir('observer-feed-error');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const pool = path.join(dir, 'observer.txt');
  fs.writeFileSync(pool, '127.0.0.1:9100\n');
  const cfg = { proxiesFile: path.join(dir, 'posting.txt'), observer: { proxyPoolPath: pool }, recon: { proxyTtlSec: 60 }, timeouts: { resolveMs: 1000 } };
  const make = gql => {
    const logs = [];
    const o = new Observer({
      cfg, bridge,
      log: { debug() {}, info() {}, warn: (event, data) => logs.push({ event, data }), error() {} },
      adapter: { resolve: async () => ({ biz: 'BIZ-X' }), verify: async () => [], _gql: gql, close() {} },
      proxies: { pick: () => null, all: () => [] },
    });
    return { o, logs };
  };
  try {
    bridge.upsertTarget({ alias: 'biz-x', biz: 'BIZ-X', name: 'X', city: 'Norfolk' });

    const netErr = make(async () => { const e = new Error('feed down'); e.code = 'NETWORK_TIMEOUT'; e.status = 500; throw e; });
    const r1 = await netErr.o.verifyEncids('biz-x', ['E-NET']);
    assert.equal(r1[0].state, 'unknown', 'network failure must not become not_found');
    assert.ok(netErr.logs.some(x => x.event === 'observer_feed_drift'), 'feed error must be logged');

    const graphErr = make(async () => ({ res: { status: 200 }, json: [{ errors: [{ message: 'doc retired' }] }], err: { message: 'doc retired' } }));
    const r2 = await graphErr.o.verifyEncids('biz-x', ['E-GQL']);
    assert.equal(r2[0].state, 'unknown', 'GQL errors must not become not_found');

    const schemaErr = make(async () => ({ res: { status: 200 }, json: [{ data: { business: { reviews: null } } }] }));
    const r3 = await schemaErr.o.verifyEncids('biz-x', ['E-SHAPE']);
    assert.equal(r3[0].state, 'unknown', 'missing feed structure must not become not_found');

    const empty = make(async () => ({ res: { status: 200 }, json: [{ data: { business: { reviews: { edges: [], pageInfo: { hasNextPage: false } } } } }] }));
    const r4 = await empty.o.verifyEncids('biz-x', ['E-ABSENT']);
    assert.equal(r4[0].state, 'not_found', 'a complete empty feed is the only not_found path');
  } finally { bridge.close(); }
});

test('observer cohort stays pending when the feed cannot be read', async () => {
  const { Observer } = require('../src/engines/observer');
  const dir = tmpDir('observer-cohort-feed');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const pool = path.join(dir, 'observer.txt');
  fs.writeFileSync(pool, '127.0.0.1:9100\n');
  const cfg = { proxiesFile: path.join(dir, 'posting.txt'), observer: { proxyPoolPath: pool }, recon: { proxyTtlSec: 60 }, timeouts: { resolveMs: 1000 } };
  const o = new Observer({
    cfg, bridge,
    log: { debug() {}, info() {}, warn() {}, error() {} },
    adapter: {
      resolve: async () => ({ biz: 'BIZ-X' }),
      verify: async () => [],
      _gql: async () => ({ res: { status: 200 }, json: [{ errors: [{ message: 'feed unavailable' }] }], err: { message: 'feed unavailable' } }),
      close() {},
    },
    proxies: { pick: () => null, all: () => [] },
  });
  try {
    bridge.upsertTarget({ alias: 'biz-x', biz: 'BIZ-X', name: 'X', city: 'Norfolk' });
    bridge.scheduleObserverChecks('item-1', 'biz-x', 'ENC-1', [1], 'test');
    bridge.db.prepare('UPDATE observer_checks SET due_at=0').run();
    const out = await o.runDueChecks(10);
    assert.equal(out.checked, 0);
    assert.equal(out.deferred, 1);
    assert.equal(out.feedErrors, 1);
    const row = bridge.db.prepare('SELECT checked_at, bucket FROM observer_checks').get();
    assert.equal(row.checked_at, null, 'a deferred cohort must remain retryable');
    assert.equal(row.bucket, null);
  } finally { bridge.close(); }
});

test('observer report computes survival by cohort and excludes unknown', () => {
  const dir = tmpDir('observer-report');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.scheduleObserverChecks('item-1', 'biz-a', 'E1', [1, 3], 'tagA');
    bridge.scheduleObserverChecks('item-2', 'biz-b', 'E2', [1], 'tagA');
    bridge.scheduleObserverChecks('item-3', 'biz-c', 'E3', [1], 'tagB');
    bridge.db.prepare('UPDATE observer_checks SET due_at=0').run();
    const rows = bridge.db.prepare('SELECT id, review_encid, cohort_day FROM observer_checks ORDER BY id').all();
    const row = (encid, day) => rows.find(r => r.review_encid === encid && Number(r.cohort_day) === day);
    bridge.completeObserverCheck(row('E1', 1).id, { bucket: 'recommended' });
    bridge.completeObserverCheck(row('E1', 3).id, { bucket: 'removed' });
    bridge.completeObserverCheck(row('E2', 1).id, { bucket: 'notRecommended' });
    bridge.completeObserverCheck(row('E3', 1).id, { bucket: 'unknown' });

    const report = bridge.observerReport({ limit: 10 });
    assert.equal(report.total, 4);
    assert.equal(report.checked, 4);
    assert.equal(report.unknown, 1);
    assert.equal(report.overallSurvivalPct, 0, 'latest E1 is removed, E2 is notRecommended; unknown excluded');
    assert.equal(report.resolvedReviews, 2);
    const day1 = report.byCohort.find(c => c.cohortDay === 1);
    assert.equal(day1.total, 3);
    assert.equal(day1.buckets.recommended, 1);
    assert.equal(day1.buckets.notRecommended, 1);
    assert.equal(day1.buckets.unknown, 1);
    assert.equal(day1.survivalPct, 50);
    const day3 = report.byCohort.find(c => c.cohortDay === 3);
    assert.equal(day3.survivalPct, 0);
    assert.ok(report.alerts.includes('unknown_buckets:1'));
    assert.equal(report.reviews.find(r => r.encid === 'E1').status, 'removed');
    assert.equal(report.reviews.find(r => r.encid === 'E2').status, 'notRecommended');

    const cli = runCli(['observe', '--report', '--data', dir, '--json']);
    assert.equal(cli.status, 0, cli.stdout + cli.stderr);
    assert.equal(cli.json.data.overallSurvivalPct, 0);
    assert.equal(cli.json.summary.cohorts, 2);

    bridge.scheduleObserverChecks('item-4', 'biz-d', 'E4', [1], 'browser|leak@example.com');
    bridge.db.prepare("UPDATE observer_checks SET due_at=0 WHERE review_encid='E4'").run();
    const leakRow = bridge.db.prepare("SELECT id FROM observer_checks WHERE review_encid='E4'").get();
    bridge.completeObserverCheck(leakRow.id, { bucket: 'recommended' });
    const leak = bridge.observerReport({ limit: 10 });
    assert.ok(!JSON.stringify(leak.byConfigTag).includes('@'), 'config_tag must not echo an email');
    assert.ok(JSON.stringify(leak.byConfigTag).includes('<redacted>'));
  } finally { bridge.close(); }
});

test('review form selectors are explicit (radio rating, post-button, editor check)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'agent', 'src', 'adapters', 'yelp.js'), 'utf8');
  assert.ok(/radio/.test(src), 'rating must use the radio group');
  assert.ok(/rating-/.test(src), 'radio name prefix must be addressed');
  assert.ok(/_selectStar/.test(src));
  assert.ok(/star_not_accepted/.test(src), 'submit path must refuse an unaccepted star');
  assert.ok(/post-button/.test(src), 'submit must target the post-button');
  assert.ok(/text_short/.test(src) && /text_overlong/.test(src), 'typing must be verified against the editor state on both sides');
  assert.ok(/execCommand\('insertText'/.test(src), 'contenteditable fallback must be insertText');
});
test('recon reuses an authenticated persistent profile without posting credentials', async () => {
  const { ReconEngine } = require('../src/engines/recon');
  const dir = tmpDir('recon-profile');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const profileDir = path.join(dir, 'profiles', 'p1');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, 'Cookies'), 'x');
  const text = 'A review long enough to satisfy the recon contract and describe a real visit.';
  let loginCalls = 0;
  const browser = { closed: false, close() { this.closed = true; } };
  const adapter = {
    openProfile: async () => ({
      loggedIn: true,
      loginRequired: false,
      session: { cookies: [{ name: 'zss', value: 'cookie-value' }], ua: 'ua', tz: 'America/New_York', ip: '1.2.3.4' },
      browser,
      url: 'https://www.yelp.com/user_details?userid=abc',
    }),
    login: async () => { loginCalls++; throw new Error('must not log in'); },
    close() {},
  };
  try {
    bridge.upsertAccount({
      email: 'reuse@example.com', pass: 'p', state: 'valid',
      city: 'Norfolk', tz: 'America/New_York', locale: 'en-US',
      stickyProxyId: '127.0.0.1:9000', profileDir,
    });
    bridge.upsertTarget({ alias: 'biz-r', biz: 'BIZ-R', name: 'R', city: 'Norfolk', hoursJson: JSON.stringify({ open: 11, close: 21, days: [0, 1, 2, 3, 4, 5, 6] }), reviewCount: 10 });
    bridge.seedItems([{ account: 'reuse@example.com', target: 'biz-r', payload: { alias: 'biz-r', rating: 5, text } }]);
    const sessions = new Map();
    const engine = new ReconEngine({
      cfg, bridge, adapter, proxies: null, forensics: null,
      log: { debug() {}, info() {}, warn() {}, error() {} },
      offline: true, keepBrowser: true, browserSessions: sessions,
    });
    const res = await engine.tick('w');
    assert.equal(res.state, 'RECON_PASSED');
    assert.equal(res.liveBrowserHandle, true);
    assert.equal(loginCalls, 0, 'logged-in profile must never post credentials');
    assert.equal(sessions.get('reuse@example.com'), browser);
    assert.equal(browser.closed, false, 'handle must stay open for action');
  } finally { bridge.close(); }
});

test('recon logs in on the same browser when the profile says login required', async () => {
  const { ReconEngine } = require('../src/engines/recon');
  const dir = tmpDir('recon-login-same');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const profileDir = path.join(dir, 'profiles', 'p2');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, 'Cookies'), 'x');
  const text = 'A review long enough to satisfy the recon contract and describe a real visit.';
  let loginBrowser = null;
  const browser = { id: 'B1', closed: false, close() { this.closed = true; } };
  const adapter = {
    openProfile: async () => ({
      loggedIn: false, loginRequired: true, reason: 'login_redirect', browser,
      url: 'https://www.yelp.com/login/',
      state: { url: 'https://www.yelp.com/login/', title: 'Log In - Yelp', status: 200, readyState: 'interactive', hasZss: false, elapsedMs: 1200 },
    }),
    login: async (opts) => {
      loginBrowser = opts.browser;
      return { row: { state: 'ok', session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua', tz: 'America/New_York' } }, browser };
    },
    close() {},
  };
  try {
    bridge.upsertAccount({
      email: 'login-same@example.com', pass: 'p', state: 'valid',
      city: 'Norfolk', tz: 'America/New_York', locale: 'en-US',
      stickyProxyId: '127.0.0.1:9000', profileDir,
    });
    bridge.upsertTarget({ alias: 'biz-l', biz: 'BIZ-L', name: 'L', city: 'Norfolk', hoursJson: JSON.stringify({ open: 11, close: 21, days: [0, 1, 2, 3, 4, 5, 6] }), reviewCount: 10 });
    bridge.seedItems([{ account: 'login-same@example.com', target: 'biz-l', payload: { alias: 'biz-l', rating: 5, text } }]);
    const sessions = new Map();
    const engine = new ReconEngine({
      cfg, bridge, adapter, proxies: null, forensics: null,
      log: { debug() {}, info() {}, warn() {}, error() {} },
      offline: true, keepBrowser: true, browserSessions: sessions,
    });
    const res = await engine.tick('w');
    assert.equal(res.state, 'RECON_PASSED');
    assert.equal(loginBrowser, browser, 'login must run inside the browser opened for the profile check');
    assert.equal(sessions.get('login-same@example.com'), browser);
  } finally { bridge.close(); }
});

test('an inconclusive profile check is retryable, never quarantine or account damage', async () => {
  const { ReconEngine } = require('../src/engines/recon');
  const dir = tmpDir('recon-challenge');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const profileDir = path.join(dir, 'profiles', 'p3');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, 'Cookies'), 'x');
  const text = 'A review long enough to satisfy the recon contract and describe a real visit.';
  let closed = 0;
  const browser = { close() { closed++; } };
  const adapter = {
    openProfile: async () => ({
      loggedIn: false, loginRequired: false, browser, url: 'https://www.yelp.com/profile',
      reason: 'profile_check_inconclusive',
      state: { url: 'https://www.yelp.com/profile', title: 'Profile', status: 200, readyState: 'loading', hasZss: false, elapsedMs: 45000 },
    }),
    login: async () => { throw new Error('must not log in on an inconclusive probe'); },
    close() {},
  };
  try {
    bridge.upsertAccount({
      email: 'challenge@example.com', pass: 'p', state: 'valid',
      city: 'Norfolk', tz: 'America/New_York', locale: 'en-US',
      stickyProxyId: '127.0.0.1:9000', profileDir,
    });
    bridge.upsertTarget({ alias: 'biz-c', biz: 'BIZ-C', name: 'C', city: 'Norfolk', hoursJson: JSON.stringify({ open: 11, close: 21, days: [0, 1, 2, 3, 4, 5, 6] }), reviewCount: 10 });
    bridge.seedItems([{ account: 'challenge@example.com', target: 'biz-c', payload: { alias: 'biz-c', rating: 5, text } }]);
    const engine = new ReconEngine({
      cfg, bridge, adapter, proxies: null, forensics: null,
      log: { debug() {}, info() {}, warn() {}, error() {} },
      offline: true, keepBrowser: true, browserSessions: new Map(),
    });
    const res = await engine.tick('w');
    assert.equal(res.code, 'NETWORK_TIMEOUT', 'inconclusive probe must be retryable');
    assert.equal(res.state, 'RECON_FAILED', 'inconclusive probe must not quarantine the item');
    assert.equal(closed, 1, 'inconclusive profile check must close the browser');
    const acc = bridge.getAccount('challenge@example.com');
    assert.equal(acc.state, 'valid', 'account must not be marked dead/invalid');
  } finally { bridge.close(); }
});

test('a /login redirect is detected in seconds and falls through to login on the same browser', async () => {
  const { checkProfileSession } = require('../src/browser/loginfarm');
  const calls = [];
  const B = {
    first: 'T1',
    send: async (m) => { calls.push(m); return { result: { sessionId: 'S1' } }; },
    sendS: async (lane, m, p) => { calls.push(`${m} ${p && p.url ? p.url : ''}`); return { result: {} }; },
    ev: async () => JSON.stringify({
      url: 'https://www.yelp.com/login/?cnt=1', title: 'Log In - Yelp', status: 200,
      readyState: 'interactive', login: true, userDetails: false, challenge: false,
    }),
  };
  const t0 = Date.now();
  const out = await checkProfileSession(B, { timeoutMs: 20000, ip: '1.2.3.4' });
  const ms = Date.now() - t0;
  assert.equal(out.loggedIn, false);
  assert.equal(out.loginRequired, true);
  assert.equal(out.reason, 'login_redirect');
  assert.ok(ms < 3000, `login redirect must be detected fast, took ${ms}ms`);
  assert.deepEqual(
    Object.keys(out.state).sort(),
    ['elapsedMs', 'hasZss', 'readyState', 'status', 'title', 'url'],
  );
});

test('a stalled profile probe ends on its own budget with a retryable reason', async () => {
  const { checkProfileSession } = require('../src/browser/loginfarm');
  const B = {
    first: 'T1',
    send: async () => ({ result: { sessionId: 'S1' } }),
    sendS: async () => ({ result: {} }),
    ev: async () => null, // renderer stalled, no state ever
  };
  const t0 = Date.now();
  const out = await checkProfileSession(B, { timeoutMs: 2000 });
  const ms = Date.now() - t0;
  assert.equal(out.loggedIn, false);
  assert.equal(out.loginRequired, false);
  assert.match(out.reason, /profile_check_(timeout|inconclusive)/);
  assert.ok(ms < 12000, `probe must respect its budget, took ${ms}ms`);
  assert.ok(out.state.elapsedMs >= 1000 && out.state.elapsedMs < 12000);
});
test('submit capture uses a CDP Network tap, not a page fetch patch', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  const handlers = new Map();
  let bodyCalls = 0;
  const B = {
    on: (method, fn) => { handlers.set(method, fn); return () => handlers.delete(method); },
    send: async (method, params) => {
      if (method === 'Network.getResponseBody' && params.requestId === 'R1') {
        bodyCalls++;
        return { result: { body: JSON.stringify({ data: { createReview: { reviewId: 'rv-1', encid: 'rv-1' } }, __typename: 'CreateReviewSuccess' }) } };
      }
      return { result: {} };
    },
  };
  const tap = adapter._networkTap(B, 'S1');
  const emit = (m, p) => { const f = handlers.get(m); if (f) f(p); };
  emit('Network.requestWillBeSent', { requestId: 'R1', request: { method: 'POST', url: 'https://www.yelp.com/gql/batch', postData: '{"operationName":"CreateReview"}' } });
  emit('Network.responseReceived', { requestId: 'R1', response: { url: 'https://www.yelp.com/gql/batch', status: 200, mimeType: 'application/json' } });
  assert.equal(tap.posts.length, 1, 'POST to yelp must be recorded');
  // Body must wait for the stream to finish.
  assert.equal(await adapter._tapResult(B, 'S1', tap), null, 'no body read before loadingFinished');
  assert.equal(bodyCalls, 0);
  emit('Network.loadingFinished', { requestId: 'R1' });
  const res = await adapter._tapResult(B, 'S1', tap);
  assert.equal(res.ok, true);
  assert.match(res.body, /CreateReviewSuccess/);
  assert.equal(await adapter._tapResult(B, 'S1', tap), null, 'a body must be read once');
  assert.equal(bodyCalls, 1);

  // Non-/gql endpoint and a business error are still captured for the
  // CreateReview operation only.
  emit('Network.requestWillBeSent', { requestId: 'R2', request: { method: 'POST', url: 'https://www.yelp.com/graphql', postData: '{"operationName":"CreateReview","variables":{}}' } });
  emit('Network.responseReceived', { requestId: 'R2', response: { url: 'https://www.yelp.com/graphql', status: 400, mimeType: 'application/json' } });
  emit('Network.loadingFinished', { requestId: 'R2' });
  const B2 = { ...B, send: async () => ({ result: { body: '{"errors":[{"message":"CANNOT_CREATE_REVIEW_UPDATE"}]}' } }) };
  const res2 = await adapter._tapResult(B2, 'S1', tap);
  assert.equal(res2.ok, true);
  assert.equal(res2.status, 400);

  tap.stop();
  emit('Network.requestWillBeSent', { requestId: 'R3', request: { method: 'POST', url: 'https://www.yelp.com/gql/batch' } });
  assert.equal(tap.posts.length, 2, 'stop() must detach the listeners');
});

test('the submit path has no window.fetch patch and clicks through CDP', () => {
  const src = fs.readFileSync(path.join(ROOT, 'agent', 'src', 'adapters', 'yelp.js'), 'utf8');
  assert.ok(!/window\.__reviewHooked/.test(src), 'page fetch hook must be gone');
  assert.ok(!/window\.fetch\s*=/.test(src), 'monkey-patching window.fetch must be gone');
  assert.ok(/_networkTap/.test(src), 'CDP Network tap must be installed');
  assert.ok(/Network\.getResponseBody/.test(src), 'response bodies must come from CDP');
  assert.ok(/Input\.dispatchMouseEvent/.test(src), 'submit must use a trusted mouse event');
});

test('SCHEMA_DRIFT meta carries journey and submit_attempt', async () => {
  const { Forensics } = require('../src/core/forensics');
  const dir = tmpDir('forensics-journey');
  const f = new Forensics({ dir });
  try {
    const meta = await f.saveDrift({
      stage: 'action', code: 'SCHEMA_DRIFT', itemId: 'i1', account: 'a@b.c', target: 'biz-x',
      missing: ['dom:no_response'], status: 200, url: 'https://www.yelp.com/writeareview/biz/X',
      body: '<html><body><div id="main">' + 'x'.repeat(300) + '</div></body></html>',
      journey: { ok: false, steps: [{ url: 'https://www.yelp.com/biz/biz-x', readyState: 'interactive' }] },
      submitAttempt: { selector: 'post-button', disabled: false, posts: [{ url: 'https://www.yelp.com/gql/batch' }], domErrors: [] },
    });
    const disk = JSON.parse(fs.readFileSync(path.join(dir, 'latest_drift.json'), 'utf8'));
    assert.deepEqual(disk.journey, meta.journey);
    assert.equal(disk.journey.steps.length, 1);
    assert.equal(disk.submitAttempt.selector, 'post-button');
    assert.equal(disk.submitAttempt.posts.length, 1);
  } finally { f.close(); }
});

test('a visible dialog is captured for the submit attempt', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  const modal = {
    htmlClass: 'modal-visible__09f24__ZTVkY', dialogClass: 'modal__09f24__abc',
    text: 'Verify you are a human', buttons: ['Close'], iframes: ['https://geo.captcha-delivery.com/captcha/'], count: 1,
  };
  const B = { ev: async () => JSON.stringify(modal) };
  const out = await adapter._modalState(B, {});
  assert.equal(out.htmlClass, 'modal-visible__09f24__ZTVkY');
  assert.equal(out.iframes.length, 1);
  assert.ok(/human/i.test(out.text));
  const none = await adapter._modalState({ ev: async () => null }, {});
  assert.equal(none, null);
});

test('biz CTA is picked by href and draft/edit states are classified', () => {
  const { pickReviewCta, ctaKindOf } = require('../src/adapters/yelp');
  // Draft CTA for this business wins over the generic header link and the text.
  const draft = pickReviewCta([
    { text: 'Write a review', ariaLabel: '', href: '/writeareview' },
    { text: 'Write a review', ariaLabel: '', href: '/writeareview/biz/70CmRSDl5Tj6iVOdEIgn1A' },
    { text: 'Finish your review', ariaLabel: '', href: '/writeareview/biz/70CmRSDl5Tj6iVOdEIgn1A' },
  ]);
  assert.equal(draft.kind, 'draft');
  assert.match(draft.href, /\/writeareview\/biz\//);
  assert.equal(ctaKindOf('Continue your review', ''), 'draft');
  assert.equal(ctaKindOf('Finish your draft', ''), 'draft');
  assert.equal(ctaKindOf('Continue your draft', ''), 'draft');
  assert.equal(ctaKindOf('Resume your draft', ''), 'draft');
  assert.equal(ctaKindOf('Write a review', ''), 'write');
  assert.equal(ctaKindOf('Start your review', ''), 'write');
  // Unknown wording stays empty and is blocked, never defaulted to draft.
  assert.equal(ctaKindOf('Add a photo', ''), '');

  // An existing review is edit-only: classify as edit and never as writable.
  const edit = pickReviewCta([{ text: 'Edit review', ariaLabel: '', href: '/writeareview/biz/X' }]);
  assert.equal(edit.kind, 'edit');
  assert.equal(ctaKindOf('Update your review', ''), 'edit');
  assert.equal(ctaKindOf('', 'Edit your review'), 'edit');

  // The generic header link alone is not a valid business CTA.
  assert.equal(pickReviewCta([{ text: 'Write a review', ariaLabel: '', href: '/writeareview' }]), null);
});

test('_submitViaDom refuses to submit when the CTA is edit-only', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  const B = {
    ev: async (lane, expr) => (String(expr).includes('ctaKindOf')
      ? JSON.stringify({ found: true, kind: 'edit', text: 'Edit review', href: '/writeareview/biz/X' })
      : null),
    send: async () => { throw new Error('must not click/submit'); },
  };
  const res = await adapter._submitViaDom(B, { sid: 's1' }, { id: 'x', alias: 'biz-x', rating: 5, comment: 'A real review body long enough to pass the guard.' }, 1000);
  assert.equal(res.ok, false);
  assert.equal(res.error, 'cta_edit_existing_review');
  assert.equal(res.ctaCandidate.kind, 'edit');
});

test('editor length is bounded at 95%-105% and drafts are cleared first', () => {
  const { editorLengthVerdict } = require('../src/adapters/yelp');
  assert.equal(editorLengthVerdict(100, 100), 'ok');
  assert.equal(editorLengthVerdict(95, 100), 'ok');
  assert.equal(editorLengthVerdict(105, 100), 'ok');
  assert.equal(editorLengthVerdict(94, 100), 'short');
  assert.equal(editorLengthVerdict(106, 100), 'overlong');
  assert.equal(editorLengthVerdict(200, 100), 'overlong', 'a doubled draft must never post');
  const src = fs.readFileSync(path.join(ROOT, 'agent', 'src', 'adapters', 'yelp.js'), 'utf8');
  assert.ok(/modifiers: 2, key: 'a'/.test(src), 'Ctrl+A must be sent as a real key');
  assert.ok(/key: 'Backspace'/.test(src), 'Backspace must be sent as a real key');
  assert.ok(/editorInitialLen/.test(src), 'initial editor length must be recorded');
  assert.ok(/editor_not_cleared/.test(src), 'an editor that cannot be cleared must abort');
});

test('journey probe JS runs without a double-IIFE and returns ctaCandidate', () => {
  const { journeyProbeJs } = require('../src/adapters/yelp');
  const vm = require('node:vm');
  const el = (tagName, text, href) => ({
    tagName, innerText: text, textContent: text,
    getAttribute: k => (k === 'href' ? href : (k === 'aria-label' ? '' : null)),
  });
  const anchors = [
    el('A', 'Write a review', '/writeareview'),
    el('A', 'Finish your draft', '/writeareview/biz/70CmRSDl5Tj6iVOdEIgn1A'),
  ];
  const sandbox = {
    window: {},
    document: {
      title: 'Ling Ling - Yelp',
      body: { innerText: '11:00 AM - 9:00 PM' },
      querySelectorAll: () => anchors,
      querySelector: sel => (/review/.test(sel) ? anchors[1] : null),
    },
  };
  const raw = vm.runInNewContext(journeyProbeJs(), sandbox);
  const out = JSON.parse(raw);
  assert.equal(out.origin, 'biz-details-war-button');
  assert.equal(out.form.cta, true);
  assert.equal(out.form.ctaKind, 'draft');
  assert.equal(out.form.ctaCandidate.text, 'Finish your draft');
  assert.match(out.form.ctaCandidate.href, /\/writeareview\/biz\//);
});

test('createReview is found across batch entries and before-click traffic is ignored', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  const handlers = new Map();
  const bodies = {
    B1: JSON.stringify([{ data: { business: { encid: 'biz-1', __typename: 'Business' } } }, { data: { other: {} } }]),
    B2: JSON.stringify([
      { data: { business: { encid: 'biz-1', __typename: 'Business' } } },
      { data: { createReview: { code: 'OK', review: { encid: 'rev-42' } } }, __typename: 'CreateReviewSuccess' },
    ]),
  };
  const B = {
    on: (m, fn) => { handlers.set(m, fn); return () => handlers.delete(m); },
    send: async (m, p) => ({ result: { body: bodies[p.requestId] } }),
  };
  const emit = (m, p) => { const f = handlers.get(m); if (f) f(p); };
  const tap = adapter._networkTap(B, 'S1');

  // Auto-save/business traffic from the typing phase happens before click.
  emit('Network.requestWillBeSent', { requestId: 'OLD', request: { method: 'POST', url: 'https://www.yelp.com/gql/batch', postData: '{"operationName":"SaveDraft"}' } });
  emit('Network.responseReceived', { requestId: 'OLD', response: { url: 'https://www.yelp.com/gql/batch', status: 200, mimeType: 'application/json' } });
  emit('Network.loadingFinished', { requestId: 'OLD' });
  tap.reset();
  assert.equal(tap.posts.length, 0, 'pre-click requests must be dropped');

  // First real response is a business query with an encid: not the submission.
  emit('Network.requestWillBeSent', { requestId: 'B1', request: { method: 'POST', url: 'https://www.yelp.com/gql/batch', postData: '[{"operationName":"GetBusinessReviewFeed"}]' } });
  emit('Network.responseReceived', { requestId: 'B1', response: { url: 'https://www.yelp.com/gql/batch', status: 200, mimeType: 'application/json' } });
  emit('Network.loadingFinished', { requestId: 'B1' });
  assert.equal(await adapter._tapResult(B, 'S1', tap), null, 'business/encid payload must not count as the submission');
  assert.equal(tap.posts[0].skipped, 'no_create_review');
  assert.deepEqual(tap.posts[0].dataKeys, [['business'], ['other']]);

  // The create operation lands later in the same batch.
  emit('Network.requestWillBeSent', { requestId: 'B2', request: { method: 'POST', url: 'https://www.yelp.com/gql/batch', postData: '[{"operationName":"GetBusinessReviewFeed"},{"operationName":"CreateReview"}]' } });
  emit('Network.responseReceived', { requestId: 'B2', response: { url: 'https://www.yelp.com/gql/batch', status: 200, mimeType: 'application/json' } });
  emit('Network.loadingFinished', { requestId: 'B2' });
  const res = await adapter._tapResult(B, 'S1', tap);
  assert.equal(res.ok, true);
  assert.equal(res.entry.data.createReview.review.encid, 'rev-42');
  assert.deepEqual(tap.posts[1].operationNames, ['GetBusinessReviewFeed', 'CreateReview']);

  // _classify reads the same entry, not arr[0].
  const out = adapter._classify(200, res.body, false, res.json);
  assert.equal(out.encid, 'rev-42');
  assert.equal(out.verdict, 'created');
});

test('a drift from _classify keeps journey and submit_attempt in meta', () => {
  const adapter = Object.create(YelpAdapter.prototype);
  const journey = { ok: true, steps: [{ url: 'https://www.yelp.com/biz/x' }], form: { ctaCandidate: { kind: 'draft', text: 'Finish your draft' } } };
  const submitAttempt = { editorInitialLen: 120, editorBeforeLen: 0, editorAfterLen: 421, hitMatchesButton: true, posts: [], modal: null, navigatedTo: null };
  let err = null;
  try {
    adapter._classifyWithMeta({ status: 200, body: '[]', json: [{ data: { business: {} } }], url: 'https://www.yelp.com/gql/batch', submitAttempt }, journey);
  } catch (e) { err = e; }
  assert.ok(err, 'must throw on a payload without createReview');
  assert.equal(err.name, 'DriftError');
  assert.deepEqual(err.meta.journey, journey);
  assert.equal(err.meta.submitAttempt.editorInitialLen, 120);
  assert.equal(err.meta.submitAttempt.hitMatchesButton, true);
  assert.equal(err.meta.url, 'https://www.yelp.com/gql/batch');
});

test('_gql returns the batch error through the shared helper', () => {
  const { createReviewEntry, findCreateReviewPayload } = require('../src/adapters/yelp');
  const batch = [{ data: { business: {} } }, { errors: [{ message: 'boom', extensions: { code: 'BAD' } }] }];
  assert.equal(createReviewEntry(batch).error.code, 'BAD');
  assert.ok(findCreateReviewPayload(batch, ['CreateReview']), 'errors count for a create op');
  assert.equal(findCreateReviewPayload(batch, ['GetBusiness']), null, 'foreign op errors do not count');
});

test('star rating is clicked with CDP mouse and verified against React state', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  const sent = [];
  const B = {
    ev: async (lane, expr) => {
      const s = String(expr);
      if (s.includes('candidates')) {
        return JSON.stringify({
          matched: true, count: 5, ratingText: 'Select your rating',
          candidates: [
            { tag: 'label', x: 100, y: 50, w: 20, h: 20, hitSummary: 'path.star' },
            { tag: 'li', x: 100, y: 50, w: 24, h: 24, hitSummary: 'li.star' },
          ],
        });
      }
      if (s.includes('aria-checked')) return JSON.stringify({ checked: true, ariaChecked: 'true', ratingTextAfter: 'Great' });
      return null;
    },
    send: async (m, p) => { if (m === 'Input.dispatchMouseEvent') sent.push(p); return { result: {} }; },
  };
  const out = await adapter._selectStar(B, { sid: 'S1' }, 5);
  assert.equal(out.selected, true);
  assert.equal(out.attempt.accepted, true);
  assert.equal(out.attempt.targetTag, 'label');
  assert.equal(out.attempt.ratingTextBefore, 'Select your rating');
  assert.equal(out.attempt.ratingTextAfter, 'Great');
  assert.equal(out.attempt.acceptedBy, 'checked+label');
  assert.equal(out.attempt.retries, 0);
  assert.deepEqual(sent.map(e => e.type), ['mouseMoved', 'mousePressed', 'mouseReleased']);
  assert.equal(sent[1].x, 100);
});

test('a widget without a rating label accepts the checked radio state', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  const sent = [];
  const B = {
    ev: async (lane, expr) => {
      const s = String(expr);
      if (s.includes('candidates')) {
        return JSON.stringify({
          matched: true, count: 5, ratingText: '',
          candidates: [
            { tag: 'input', x: 364, y: 265, w: 32, h: 32, hitOk: true, hitSummary: 'INPUT.y-css' },
            { tag: 'li', x: 364, y: 265, w: 32, h: 32, hitOk: true, hitSummary: 'li' },
          ],
        });
      }
      if (s.includes('aria-checked')) return JSON.stringify({ checked: true, ariaChecked: '', ratingTextAfter: '' });
      return null;
    },
    send: async (m, p) => { if (m === 'Input.dispatchMouseEvent') sent.push(p); return { result: {} }; },
  };
  const out = await adapter._selectStar(B, { sid: 'S1' }, 4);
  assert.equal(out.selected, true);
  assert.equal(out.attempt.acceptedBy, 'checked');
  assert.equal(out.attempt.targetTag, 'input', 'a visible on-top input is clicked first');
  assert.equal(out.attempt.retries, 0);
  assert.equal(sent.length, 3);
});

test('a rolled-back star rating fails loud instead of clicking Post', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  const sent = [];
  const B = {
    ev: async (lane, expr) => {
      const s = String(expr);
      if (s.includes('candidates')) {
        return JSON.stringify({
          matched: true, count: 5, ratingText: 'Select your rating',
          candidates: [{ tag: 'label', x: 10, y: 10, w: 20, h: 20, hitSummary: 'x' }],
        });
      }
      if (s.includes('aria-checked')) return JSON.stringify({ checked: false, ariaChecked: 'false', ratingTextAfter: 'Select your rating' });
      return null;
    },
    send: async (m, p) => { if (m === 'Input.dispatchMouseEvent') sent.push(p); return { result: {} }; },
  };
  const out = await adapter._selectStar(B, { sid: 'S1' }, 5);
  assert.equal(out.selected, false);
  assert.equal(out.attempt.accepted, false);
  assert.equal(out.attempt.retries, 1, 'one retry with the next candidate');
  assert.equal(sent.length, 6);

  // _submitViaDom must stop before the Post click.
  const clicks = [];
  const B2 = {
    ev: async (lane, expr) => {
      const s = String(expr);
      if (s.includes('ctaKindOf')) return JSON.stringify({ found: true, kind: 'draft', text: 'Finish your draft', href: '/writeareview/biz/X' });
      if (s.includes('location.pathname + location.search')) return '/writeareview/biz/X';
      if (s.includes('__agentCta')) return 'clicked';
      if (s.includes('candidates')) return JSON.stringify({ matched: true, count: 5, ratingText: 'Select your rating', candidates: [{ tag: 'label', x: 10, y: 10, w: 20, h: 20, hitSummary: 'x' }] });
      if (s.includes('aria-checked')) return JSON.stringify({ checked: false, ariaChecked: 'false', ratingTextAfter: 'Select your rating' });
      if (s.includes('t:!!document.querySelector')) return JSON.stringify({ t: true, c: true });
      if (s.includes('return String(v);')) return 'some draft text';
      if (s.includes('el.focus()')) return true;
      return null;
    },
    send: async (m, p) => { if (m === 'Input.dispatchMouseEvent') clicks.push(p); return { result: {} }; },
  };
  const res = await adapter._submitViaDom(B2, { sid: 'S2' }, { id: 'x', alias: 'biz-x', rating: 5, comment: 'A real review body long enough to pass the guard.' }, 1000);
  assert.equal(res.ok, false);
  assert.match(res.error, /^star_not_accepted/);
  assert.ok(!clicks.some(c => c.type === 'mousePressed' && c.y > 100), 'no Post click after an unaccepted star');
});

test('review_share redirect yields the created encid and counts as a mutation', async () => {
  const { encidFromReviewShare } = require('../src/adapters/yelp');
  const url = 'https://www.yelp.com/review_share/70CmRSDl5Tj6iVOdEIgn1A/review/njsMsMqMDgR4-eylE-hTYA';
  assert.equal(encidFromReviewShare(url, '70CmRSDl5Tj6iVOdEIgn1A'), 'njsMsMqMDgR4-eylE-hTYA');
  assert.equal(encidFromReviewShare(url, 'OTHERBIZ'), null, 'wrong biz must not be trusted');
  assert.equal(encidFromReviewShare('https://www.yelp.com/review_share/70Cm/review/', null), null);
  assert.equal(encidFromReviewShare('https://www.yelp.com/biz/x', null), null);

  const { ActionEngine } = require('../src/engines/action');
  const dir = tmpDir('nav-encid');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  cfg.observer.cohortsDays = [1, 3, 7, 30];
  const bridge = new Bridge(path.join(dir, 'bridge.db'), { leaseReconMs: 60000, leaseActionMs: 60000 });
  const text = 'This review is long enough to pass the minimum length requirement and describe a real visit.';
  try {
    bridge.upsertTarget({ alias: 'biz-n', biz: '70CmRSDl5Tj6iVOdEIgn1A', name: 'N', city: 'Norfolk' });
    bridge.seedItems([{ account: 'nav@example.com', target: 'biz-n', payload: { alias: 'biz-n', rating: 5, text } }]);
    const it = bridge.claim('recon', 'setup');
    bridge.passRecon(it.id, {
      session: { proxy_url: 'direct://', user_agent: 'ua', cookies: [{ name: 'zss', value: 'x' }], created_at: Date.now(), expires_at: Date.now() + 600000, tz: 'America/New_York' },
      facts: { alias: 'biz-n', biz: '70CmRSDl5Tj6iVOdEIgn1A', rating: 5, text },
    });
    const engine = new ActionEngine({
      cfg, bridge,
      adapter: {
        create: async () => ({
          status: 200, code: 'OK', encid: 'njsMsMqMDgR4-eylE-hTYA', verdict: 'created', via: 'navigation',
          shape: { kind: 'navigation', url },
        }),
        close() {},
      },
      proxies: null, forensics: null,
      log: { debug() {}, info() {}, warn() {}, error() {} },
      offline: true,
    });
    engine._pace = async () => ({ skip: false, waitMs: 0 });
    const res = await engine.tick('w');
    assert.equal(res.state, 'ACTION_DONE');
    assert.equal(res.verdict, 'created');
    assert.equal(res.mutated, true, 'navigation-verified post must count as a mutation');
    const row = bridge.db.prepare('select result_json from items where id=?').get(it.id);
    const saved = JSON.parse(row.result_json || '{}');
    assert.equal(saved.encid, 'njsMsMqMDgR4-eylE-hTYA');
    assert.equal(saved.verdict, 'created');
    const checks = bridge.db.prepare('select cohort_day, review_encid from observer_checks order by cohort_day').all();
    assert.deepEqual(checks.map(c => c.cohort_day), [1, 3, 7, 30]);
    assert.ok(checks.every(c => c.review_encid === 'njsMsMqMDgR4-eylE-hTYA'));
  } finally { bridge.close(); }
});

test('a review_share redirect with a foreign biz still fails loud', () => {
  const adapter = Object.create(YelpAdapter.prototype);
  const journey = { ok: true, steps: [] };
  const submitAttempt = { navigatedTo: 'https://www.yelp.com/review_share/OTHERBIZ/review/abc123' };
  let err = null;
  try {
    adapter._classifyWithMeta({ status: 200, body: '', json: null, url: null, submitAttempt }, journey);
  } catch (e) { err = e; }
  assert.ok(err, 'json null with no matching review_share must not be treated as success');
  assert.equal(err.name, 'DriftError');
  assert.equal(err.meta.submitAttempt.navigatedTo, submitAttempt.navigatedTo);
});

test('magic-link parks on the pinned exit without changing account state', async () => {
  const { ReconEngine } = require('../src/engines/recon');
  const dir = tmpDir('ato-guard');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const profileDir = path.join(dir, 'profiles', 'ato');
  const text = 'A review long enough to satisfy the recon contract and describe a real visit.';
  let calls = 0;
  const seen = [];
  const adapter = {
    login: async (opts) => {
      calls++;
      seen.push({ proxy: opts.proxy, tz: opts.tz });
      return { row: { state: 'link' }, browser: null };
    },
    close() {},
  };
  try {
    bridge.upsertAccount({
      email: 'ato@example.com', pass: 'p', state: 'valid',
      city: 'Norfolk', tz: 'America/New_York', locale: 'en-US',
      stickyProxyId: '127.0.0.1:9000', profileDir,
    });
    bridge.upsertTarget({ alias: 'biz-ato', biz: 'BIZ-ATO', name: 'A', city: 'Norfolk', hoursJson: JSON.stringify({ open: 11, close: 21, days: [0, 1, 2, 3, 4, 5, 6] }), reviewCount: 10 });
    bridge.seedItems([{ account: 'ato@example.com', target: 'biz-ato', payload: { alias: 'biz-ato', rating: 5, text } }]);
    const engine = new ReconEngine({
      cfg, bridge, adapter, proxies: null, forensics: null,
      log: { debug() {}, info() {}, warn() {}, error() {} },
      offline: true, keepBrowser: false, browserSessions: new Map(),
    });
    const res = await engine.tick('w');
    assert.equal(res.code, 'LINK_ROTATE_RETRY');
    assert.equal(res.state, 'RECON_FAILED');
    assert.equal(calls, 1, 'must not retry the login on another exit');
    const acc = bridge.getAccount('ato@example.com');
    assert.equal(acc.state, 'valid', 'magic link is not an account state');
    assert.equal(Number(acc.link_attempts), 1);
  } finally { bridge.close(); }
});

test('metro drives timezone/locale and a metro change is refused as geo-jumping', async () => {
  const { deriveProfile } = require('../src/core/geo');
  const { ReconEngine } = require('../src/engines/recon');
  assert.equal(deriveProfile({ city: 'Chicago' }).tz, 'America/Chicago');
  assert.equal(deriveProfile({ city: 'Denver' }).tz, 'America/Denver');
  assert.equal(deriveProfile({ city: 'Los Angeles' }).tz, 'America/Los_Angeles');
  assert.equal(deriveProfile({ city: 'New York' }).tz, 'America/New_York');

  const dir = tmpDir('geo-pin');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const text = 'A review long enough to satisfy the recon contract and describe a real visit.';
  const adapter = { login: async () => ({ row: { state: 'ok', session: { cookies: [{ name: 'zss', value: 'v' }], tz: 'America/Chicago' } } }), close() {} };
  try {
    bridge.upsertAccount({
      email: 'geo@example.com', pass: 'p', state: 'valid',
      city: 'Chicago', tz: 'America/Chicago', locale: 'en-US',
      stickyProxyId: '127.0.0.1:9001',
    });
    // Metro anchor was pinned in the past; the city has since drifted.
    bridge.db.prepare('update accounts set metro=? where email=?').run('New York', 'geo@example.com');
    bridge.upsertTarget({ alias: 'biz-geo', biz: 'BIZ-GEO', name: 'G', city: 'Chicago', hoursJson: JSON.stringify({ open: 11, close: 21, days: [0, 1, 2, 3, 4, 5, 6] }), reviewCount: 10 });
    bridge.seedItems([{ account: 'geo@example.com', target: 'biz-geo', payload: { alias: 'biz-geo', rating: 5, text } }]);
    const engine = new ReconEngine({
      cfg, bridge, adapter, proxies: null, forensics: null,
      log: { debug() {}, info() {}, warn() {}, error() {} },
      offline: true, keepBrowser: false, browserSessions: new Map(),
    });
    const res = await engine.tick('w');
    assert.equal(res.code, 'ACCOUNT_GEO_UNPINNED');
    assert.equal(res.state, 'QUARANTINE');
  } finally { bridge.close(); }
});

test('account ranking prefers real history and cooldowns are 18-36h with jitter', () => {
  const { jitterHours, accountGapHours, targetGapHours } = require('../src/state/seed');
  const cfg = { accountCooldownMinH: 18, accountCooldownMaxH: 36 };
  for (const email of ['a@x.com', 'b@x.com', 'c@x.com']) {
    const h = accountGapHours(cfg, email);
    assert.ok(h >= 18 && h <= 36, `cooldown ${h} outside 18-36h`);
  }
  assert.equal(jitterHours([24, 48], 'same'), jitterHours([24, 48], 'same'));
  assert.notEqual(jitterHours([24, 48], 'a'), jitterHours([24, 48], 'b'));

  const seedCfg = {
    targetSmallMax: 30, targetMediumMax: 150,
    targetSmallH: [24, 48], targetMediumH: [12, 24], targetLargeH: [6, 12], targetDefaultH: [24, 48],
  };
  assert.ok(targetGapHours(seedCfg, 12, 't1') >= 24 && targetGapHours(seedCfg, 12, 't1') <= 48);
  assert.ok(targetGapHours(seedCfg, 80, 't2') >= 12 && targetGapHours(seedCfg, 80, 't2') <= 24);
  assert.ok(targetGapHours(seedCfg, 400, 't3') >= 6 && targetGapHours(seedCfg, 400, 't3') <= 12);
  assert.ok(targetGapHours(seedCfg, null, 't4') >= 24, 'unknown size falls back to the 24h+ tier');
});

test('seed blocks a co-review near-biclique and a lockstep pair', async () => {
  const { Seeder } = require('../src/state/seed');
  const dir = tmpDir('seed-graph');
  const cfg = loadConfig({ dataDir: dir });
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const text = 'A review long enough to satisfy the recon contract and describe a real visit.';
  const mkAcc = (email, n) => bridge.upsertAccount({
    email, pass: 'p', state: 'valid', city: 'Norfolk', tz: 'America/New_York', locale: 'en-US',
    stickyProxyId: `127.0.0.1:${n}`, reviewCount: 5, lastReviewAt: 1,
  });
  try {
    for (const [i, e] of ['u1@x.com', 'u2@x.com', 'u3@x.com'].entries()) mkAcc(e, 9100 + i);
    const biz = 'BIZ-SMALL';
    bridge.upsertTarget({ alias: 'biz-small', biz, name: 'S', city: 'Norfolk', hoursJson: JSON.stringify({ open: 11, close: 21, days: [0, 1, 2, 3, 4, 5, 6] }), reviewCount: 12 });
    bridge.upsertTarget({ alias: 'biz-other', biz: 'BIZ-OTHER', name: 'O', city: 'Norfolk', hoursJson: JSON.stringify({ open: 11, close: 21, days: [0, 1, 2, 3, 4, 5, 6] }), reviewCount: 12 });
    // u1 and u2 already share a small business -> u3 must not join u2 here.
    bridge.seedItems([
      { account: 'u1@x.com', target: 'biz-other', payload: { alias: 'biz-other', rating: 5, text } },
      { account: 'u2@x.com', target: 'biz-other', payload: { alias: 'biz-other', rating: 3, text: text + ' two' } },
      { account: 'u1@x.com', target: 'biz-small', payload: { alias: 'biz-small', rating: 5, text: text + ' three' } },
    ]);
    bridge.db.prepare("update items set state='ACTION_DONE', updated_at=? where account in ('u1@x.com','u2@x.com')").run(Date.now());
    const seeder = new Seeder({ cfg, bridge, log: { info() {}, warn() {}, debug() {} } });
    const plan = seeder.plan({
      fromLegacy: false, onlyTargets: true, all: true, dryRun: true,
      targetsFile: null,
      text,
    });
    // biz-small already has u1; u2 would be the second small-page account.
    assert.ok(plan.skipped.graph + plan.skipped.lockstep + plan.skipped.overlap > 0 || plan.items === 0,
      'the graph/lockstep guard must refuse the edge');
  } finally { bridge.close(); }
});

test('chrome is launched with WebRTC IP isolation and a per-account locale', () => {
  const src = fs.readFileSync(path.join(ROOT, 'agent', 'src', 'browser', 'loginfarm.js'), 'utf8');
  assert.ok(/force-webrtc-ip-handling-policy=disable_non_proxied_udp/.test(src));
  assert.ok(/disable-blink-features=AutomationControlled/.test(src));
  assert.ok(/--lang=' \+ \(o\.locale/.test(src));
});

test('Fusion hours map Mon/Sun to JS days and handle overnight spans', () => {
  const { fusionHours } = require('../src/engines/observer');
  const mapped = fusionHours([
    { open: [{ start: '1100', end: '2100', day: 0 }] },   // Yelp Monday
    { open: [{ start: '1100', end: '2100', day: 6 }] },   // Yelp Sunday
  ]);
  assert.deepEqual(mapped, { open: 11, close: 21, days: [0, 1] }, 'Mon->1, Sun->0 for getUTCDay');

  const overnight = fusionHours([{ open: [{ start: '1700', end: '0200', day: 5 }] }]);
  assert.ok(overnight.close > overnight.open, 'overnight span must not produce close < open');
  assert.equal(overnight.open, 17);
  assert.equal(overnight.close, 24);
  assert.deepEqual(overnight.days, [6], 'Yelp Saturday -> JS Saturday 6');
});

test('a target with biz+city but no hours is not re-enriched', async () => {
  const { Observer } = require('../src/engines/observer');
  const { Seeder } = require('../src/state/seed');
  const dir = tmpDir('enrich-skip-hours');
  const cfg = loadConfig({ dataDir: dir });
  cfg.observer.proxyPoolPath = path.join(dir, 'observers.txt');
  fs.writeFileSync(cfg.observer.proxyPoolPath, '127.0.0.1:9000\n');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const noop = { debug() {}, info() {}, warn() {}, error() {} };
  const calls = [];
  try {
    bridge.upsertTarget({ alias: 'biz-hours', biz: 'BIZ', name: 'B', city: 'Norfolk', hoursJson: null });
    const proxies = { all: () => [], pick: () => null };
    const obs = new Observer({ cfg, bridge, log: noop, adapter: {}, proxies });
    obs.enrichTarget = async alias => { calls.push(alias); return { alias }; };
    const rows = await obs.enrichPending(10);
    assert.equal(rows.length, 0, 'enrichPending must not select a biz+city target');
    assert.deepEqual(calls, []);

    const seeder = new Seeder({ cfg, bridge, log: noop, observer: obs });
    const enrich = await seeder.autoEnrich({ aliases: ['biz-hours'], offline: false });
    assert.equal(enrich.checked, 0, 'seed auto-enrich must skip biz+city');
    assert.deepEqual(calls, []);
  } finally { bridge.close(); }
});

test('Fusion is tier 1: one call, parsed hours, no GQL and no HTML', async () => {
  const { Observer } = require('../src/engines/observer');
  const dir = tmpDir('observer-fusion');
  const cfg = loadConfig({ dataDir: dir });
  cfg.observer.proxyPoolPath = path.join(dir, 'observers.txt');
  fs.writeFileSync(cfg.observer.proxyPoolPath, '127.0.0.1:9000\n');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const noop = { debug() {}, info() {}, warn() {}, error() {} };
  const oldFetch = global.fetch;
  const oldKey = process.env.YELP_FUSION_API_KEY;
  const fetched = [];
  let resolves = 0;
  let gqls = 0;
  process.env.YELP_FUSION_API_KEY = 'test-key';
  global.fetch = async (url, opts) => {
    fetched.push({ url, opts });
    return {
      ok: true,
      async json() {
        return {
          id: 'BIZ-FUSION', name: 'Fusion Biz', location: { city: 'Norfolk' }, review_count: 30,
          hours: [{ open: [{ start: '1100', end: '2100', day: 0 }, { start: '1100', end: '2100', day: 1 }] }],
        };
      },
    };
  };
  const adapter = {
    resolve: async () => { resolves++; return { biz: 'SHOULD-NOT-RUN' }; },
    _gql: async () => { gqls++; return { json: [] }; },
  };
  const proxies = {
    all: () => [{ host: '127.0.0.1', port: 9000 }],
    pick: () => ({ host: '127.0.0.1', port: 9000, kind: 'http', u: '', p: '', key: 'k' }),
  };
  try {
    const obs = new Observer({ cfg, bridge, log: noop, adapter, proxies });
    const row = await obs.enrichTarget('biz-fusion');
    assert.equal(fetched.length, 1, 'Fusion must be called exactly once');
    assert.match(fetched[0].url, /api\.yelp\.com\/v3\/businesses\/biz-fusion/);
    assert.match(String(fetched[0].opts.headers.Authorization), /^Bearer /);
    assert.equal(resolves, 0, 'no GQL resolve when Fusion succeeds');
    assert.equal(gqls, 0);
    assert.equal(row.biz, 'BIZ-FUSION');
    assert.equal(row.city, 'Norfolk');
    assert.equal(row.reviewCount, 30);
    assert.equal(row.source, 'fusion');
    assert.deepEqual(row.hours, { open: 11, close: 21, days: [1, 2] });
    assert.equal(JSON.parse(bridge.getTarget('biz-fusion').hours_json).open, 11);
  } finally {
    global.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.YELP_FUSION_API_KEY; else process.env.YELP_FUSION_API_KEY = oldKey;
    bridge.close();
  }
});

test('cohort config_tag never contains an account email', async () => {
  const { ActionEngine } = require('../src/engines/action');
  const dir = tmpDir('cohort-tag');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  cfg.observer.configTag = 'v1-anti-filter';
  const bridge = new Bridge(path.join(dir, 'bridge.db'), { leaseReconMs: 60000, leaseActionMs: 60000 });
  const text = 'This review is long enough to pass the minimum length requirement and describe a real visit.';
  try {
    bridge.upsertTarget({ alias: 'biz-tag', biz: 'BIZ-TAG', name: 'T', city: 'Norfolk' });
    bridge.seedItems([{ account: 'tag@example.com', target: 'biz-tag', payload: { alias: 'biz-tag', rating: 5, text } }]);
    const it = bridge.claim('recon', 'setup');
    bridge.passRecon(it.id, {
      session: { proxy_url: 'direct://', user_agent: 'ua', cookies: [{ name: 'zss', value: 'x' }], created_at: Date.now(), expires_at: Date.now() + 600000, tz: 'America/New_York' },
      facts: { alias: 'biz-tag', biz: 'BIZ-TAG', rating: 5, text },
    });
    const engine = new ActionEngine({
      cfg, bridge,
      adapter: { create: async () => ({ status: 200, code: 'OK', encid: 'R-TAG', verdict: 'created', shape: { kind: 'json' } }), close() {} },
      proxies: null, forensics: null,
      log: { debug() {}, info() {}, warn() {}, error() {} },
      offline: true,
    });
    engine._pace = async () => ({ skip: false, waitMs: 0 });
    await engine.tick('w');
    const rows = bridge.db.prepare('select config_tag from observer_checks').all();
    assert.equal(rows.length, 4);
    for (const r of rows) {
      assert.equal(r.config_tag, 'browser|v1-anti-filter');
      assert.ok(!String(r.config_tag).includes('@'), 'no email in the cohort tag');
    }
  } finally { bridge.close(); }
});

test('a stale runner.pid is removed, a live one is kept', () => {
  const { cleanStalePidFile, pidAlive } = require('../src/ops/daemon');
  const dir = tmpDir('pid-clean');
  const file = path.join(dir, 'runner.pid');
  fs.writeFileSync(file, JSON.stringify({ pid: 999999, role: 'daemon' }));
  const dead = cleanStalePidFile({ pidFile: file });
  assert.equal(dead.removed, true);
  assert.equal(fs.existsSync(file), false);

  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, role: 'daemon' }));
  const live = cleanStalePidFile({ pidFile: file });
  assert.equal(live.removed, false);
  assert.equal(live.reason, 'alive');
  assert.equal(fs.existsSync(file), true);
  assert.equal(pidAlive(999999), false);
});

test('page shells and challenges are not classified as SCHEMA_DRIFT', () => {
  const { classifyPageLoad } = require('../src/adapters/yelp');
  const short = classifyPageLoad({ status: 200, html: '<html data-cookbook-theme="light"><head></head></html>' });
  assert.equal(short.code, 'PAGE_LOAD_INCOMPLETE');
  const blocked = classifyPageLoad({ status: 403, html: '<html><body>datadome captcha-delivery</body></html>' });
  assert.equal(blocked.code, 'CHALLENGE_BLOCKED');
  const big = '<html><body>' + 'x'.repeat(5000) + '<a>Write a review</a></body></html>';
  assert.equal(classifyPageLoad({ status: 200, html: big }).code, null, 'loaded page with no CTA is drift, not page-load');
});

test('mutated stays false when the browser fails before the submit click', async () => {
  const { ActionEngine } = require('../src/engines/action');
  const { AppError, CODES } = require('../src/core/errors');
  const dir = tmpDir('mutated-flag');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), { leaseReconMs: 60000, leaseActionMs: 60000 });
  const text = 'This review is long enough to pass the minimum length requirement and describe a real visit.';
  try {
    bridge.upsertTarget({ alias: 'biz-m', biz: 'BIZ-M', name: 'M', city: 'Norfolk' });
    bridge.seedItems([{ account: 'm@example.com', target: 'biz-m', payload: { alias: 'biz-m', rating: 5, text } }]);
    const it = bridge.claim('recon', 'setup');
    bridge.passRecon(it.id, {
      session: { proxy_url: 'direct://', user_agent: 'ua', cookies: [{ name: 'zss', value: 'x' }], created_at: Date.now(), expires_at: Date.now() + 600000, tz: 'America/New_York' },
      facts: { alias: 'biz-m', biz: 'BIZ-M', rating: 5, text },
    });
    const engine = new ActionEngine({
      cfg, bridge,
      adapter: {
        create: async () => { throw new AppError(CODES.PAGE_LOAD_INCOMPLETE, 'page shell', { url: 'https://www.yelp.com/biz/biz-m', status: 200, body: '<html></html>' }); },
        close() {},
      },
      proxies: null, forensics: null,
      log: { debug() {}, info() {}, warn() {}, error() {} },
      offline: true,
    });
    engine._pace = async () => ({ skip: false, waitMs: 0 });
    const res = await engine.tick('w');
    assert.equal(res.mutated, false, 'navigation/page failure must not count as a mutation');
    assert.equal(res.code, 'PAGE_LOAD_INCOMPLETE');
  } finally { bridge.close(); }
});
