'use strict';
// Offline test suite for the v2 single-engine architecture. No network, no real
// Chrome, no real accounts: every CLI test uses a throwaway data dir and the
// mock adapter.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const CLI = path.join(ROOT, 'agent', 'bin', 'cli.js');

const { parse, usageText } = require('../src/cli/args');
const { redactText, redactDeep, sanitizeHtml, maskScalar } = require('../src/core/redact');
const { Bridge } = require('../src/state/bridge');
const { sleep } = require('../src/core/util');
const { load: loadConfig } = require('../src/core/config');
const { Logger } = require('../src/core/log');
const { DaemonEngine } = require('../src/engines/daemonEngine');
const { ExecuteEngine } = require('../src/engines/execute');
const { Runner } = require('../src/engines/runner');
const { AgentDaemon } = require('../src/ops/daemon');
const { RunLock } = require('../src/core/lock');
const { isAgentChrome, pruneProfiles, launchStagger, removeProfileDir, isCdpDisconnectError } = require('../src/ops/chrome');
const { tlsOptions, orderHeaders } = require('../src/net/fingerprint');
const { YelpAdapter, classifyPageLoad, pickReviewCta, ctaKindOf, editorLengthVerdict, journeyProbeJs, createReviewEntry, findCreateReviewPayload, encidFromReviewShare } = require('../src/adapters/yelp');
const { AppError, CODES } = require('../src/core/errors');
const tls = require('tls');

let seq = 0;
function tmpDir(label) {
  const dir = path.join(os.tmpdir(), `agent-v2-${process.pid}-${Date.now()}-${seq++}-${label}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function runCli(args, opts = {}) {
  const env = { ...process.env, AGENT_JSON: '1', ...(opts.env || {}) };
  for (const k of ['AGENT_MOCK_DRIFT', 'AGENT_MOCK_RATE', 'AGENT_MOCK_PROXY_DEAD', 'AGENT_MOCK_SESSION_EXPIRED', 'AGENT_MOCK_NEEDS_EMAIL', 'AGENT_MOCK_DELAY_MS', 'AGENT_MOCK_LINK', 'AGENT_MOCK_MISSING_REVIEW', 'AGENT_MOCK_EXISTING']) {
    if (!(opts.env && k in opts.env)) delete env[k];
  }
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT, env, encoding: 'utf8', timeout: opts.timeoutMs || 90000, windowsHide: true,
  });
  let json = null;
  try { json = JSON.parse(String(res.stdout || '').trim()); } catch (e) { json = null; }
  return { ...res, json, stdout: String(res.stdout || ''), stderr: String(res.stderr || '') };
}

const HOURS = JSON.stringify({ open: 11, close: 21, days: [0, 1, 2, 3, 4, 5, 6] });
const TEXT = 'This review is long enough to pass the minimum length requirement and describe a real visit.';

function pinAccount(dir, email = 'user1@example.com', over = {}) {
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    return b.upsertAccount({
      email, pass: 'pass1', state: 'valid', city: 'San Francisco', tz: 'America/Los_Angeles',
      locale: 'en-US', stickyProxyId: '127.0.0.1:9000', profileDir: path.join(dir, 'profiles', 'p1'),
      ageDays: 300, hiddenRate: 0.01, ...over,
    });
  } finally { b.close(); }
}

function pinTarget(dir, alias = 'biz-1', over = {}) {
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    return b.upsertTarget({
      alias, biz: `BIZ-${alias}`, name: `Biz ${alias}`, city: 'San Francisco',
      tz: 'America/Los_Angeles', hoursJson: HOURS, reviewCount: 200, ...over,
    });
  } finally { b.close(); }
}

function seedItem(dir, account = 'user1@example.com', target = 'biz-1', payload = {}) {
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    b.seedItems([{ account, target, payload: { alias: target, rating: 5, text: TEXT, ...payload } }]);
    return b.db.prepare('SELECT id FROM items WHERE account=? AND target=?').get(account, target).id;
  } finally { b.close(); }
}

function fixture(dir) {
  pinAccount(dir);
  pinTarget(dir);
  const accounts = path.join(dir, 'accounts.txt');
  const targets = path.join(dir, 'targets.txt');
  fs.writeFileSync(accounts, 'user1@example.com:pass1\n');
  fs.writeFileSync(targets, `biz-1|1|5|${TEXT}\n`);
  return { accounts, targets };
}

function readItem(dir, id) {
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try { return b.get(id); } finally { b.close(); }
}

function fakeBrowser() {
  const b = { closed: false, close() { b.closed = true; } };
  return b;
}

function profileAdapter(over = {}) {
  const browser = over.browser || fakeBrowser();
  const state = { opened: 0, logins: 0, creates: 0, browsers: new Set(), handles: [] };
  const adapter = {
    openProfile: async () => {
      state.opened++;
      return {
        loggedIn: true, loginRequired: false, browser,
        session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua', tz: 'America/Los_Angeles', ip: '1.2.3.4' },
        url: 'https://www.yelp.com/user_details?userid=x',
      };
    },
    login: async () => { state.logins++; throw new Error('must not login'); },
    create: async (ctx, job) => {
      state.creates++;
      state.handles.push(job.handle);
      if (job.handle) state.browsers.add(job.handle);
      if (typeof job.onPhase === 'function') await job.onPhase('submit');
      return { status: 200, verdict: 'created', encid: `REV-${state.creates}`, shape: {} };
    },
    close() {},
    ...over,
    state,
  };
  return adapter;
}

// ---------- CLI parsing / redaction ----------

test('args: strict flags, no prompts, safe defaults', () => {
  const p = parse(['status']);
  assert.equal(p.cmd, 'status');
  assert.equal(parse([]).cmd, 'status');
  assert.throws(() => parse(['run', '--wat']), e => e.code === 'USAGE_ERROR');
  assert.throws(() => parse(['run', '--limit', 'abc']), e => e.code === 'USAGE_ERROR');
  assert.throws(() => parse(['run', '--all', '--limit', '3']), e => e.code === 'USAGE_ERROR');
  assert.throws(() => parse(['inspect', 'a', 'b']), e => e.code === 'USAGE_ERROR');
  const q = parse(['run', '--limit=3', '--account-id', 'a@b.c', '--dry-run']);
  assert.equal(q.flags.limit, 3);
  assert.equal(q.flags.accountId, 'a@b.c');
  assert.equal(q.flags.dryRun, true);
  assert.match(usageText(), /Exit codes: 0 ok \| 1 config\/usage \| 2 rate-limit\/timeout \| 3 schema drift \| 4 proxies\/sessions/);
  assert.throws(() => parse(['recon', '--limit', '1']), /unknown command/);
  assert.throws(() => parse(['act', '--limit', '1']), /unknown command/);
});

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
});

// ---------- Bridge: 4 states, recovery, migration, backup ----------

test('bridge: idempotent seed, exclusive claim, completion, reset', () => {
  const dir = tmpDir('bridge');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    assert.equal(bridge.schemaVersion(), 8);
    const cols = bridge.db.prepare('PRAGMA table_info(items)').all().map(r => r.name);
    for (const gone of ['lease_owner', 'lease_until', 'lease_until_mono', 'lease_boot_id']) {
      assert.ok(!cols.includes(gone), `${gone} must be gone`);
    }
    const items = [{ account: 'a@b.c', target: 'biz-1', payload: { text: TEXT } }];
    assert.deepEqual(bridge.seedItems(items), { added: 1, skipped: 0 });
    assert.deepEqual(bridge.seedItems(items), { added: 0, skipped: 1 });
    const first = bridge.claim();
    assert.ok(first);
    assert.equal(first.state, 'RUNNING');
    assert.equal(first.attempts, 1);
    assert.equal(bridge.claim(), null, 'a RUNNING item cannot be claimed twice');
    bridge.retry(first.id, { code: 'NETWORK_TIMEOUT', message: 'x', nextRunAt: 0 });
    const again = bridge.claim();
    assert.equal(again.id, first.id);
    assert.equal(again.attempts, 2);
    bridge.complete(again.id, { verdict: 'created', encid: 'REV1', status: 200 });
    assert.equal(bridge.get(first.id).state, 'DONE');
    assert.equal(bridge.stats().byState.DONE, 1);
    bridge.reset(first.id);
    assert.equal(bridge.get(first.id).state, 'PENDING');
    assert.equal(bridge.get(first.id).attempts, 0);
    assert.equal(bridge.get(first.id).mutated, 0);
  } finally { bridge.close(); }
});

test('bridge: same account is never claimed twice concurrently', () => {
  const dir = tmpDir('account-lock');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.seedItems([
      { account: 'same@example.com', target: 'biz-a', payload: { text: TEXT } },
      { account: 'same@example.com', target: 'biz-b', payload: { text: TEXT + ' two' } },
    ]);
    assert.ok(bridge.claim());
    assert.equal(bridge.claim(), null);
  } finally { bridge.close(); }
});

test('bridge: 8 legacy states migrate to 4 with a VACUUM INTO backup', () => {
  const dir = tmpDir('migrate-state');
  const file = path.join(dir, 'bridge.db');
  const { DatabaseSync } = require('node:sqlite');
  const raw = new DatabaseSync(file);
  raw.exec(`
    CREATE TABLE items (
      id TEXT PRIMARY KEY, account TEXT NOT NULL, target TEXT NOT NULL, state TEXT NOT NULL,
      idem_key TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0,
      attempts_recon INTEGER NOT NULL DEFAULT 0, attempts_action INTEGER NOT NULL DEFAULT 0,
      lease_owner TEXT, lease_until INTEGER, lease_until_mono INTEGER, lease_boot_id TEXT,
      next_run_at INTEGER NOT NULL DEFAULT 0, payload_json TEXT, session_json TEXT, recon_json TEXT,
      result_json TEXT, drift_json TEXT, error_code TEXT, error_msg TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(account,target), UNIQUE(idem_key)
    );
    CREATE TABLE accounts (email TEXT PRIMARY KEY, pass TEXT, state TEXT, class TEXT, session_json TEXT,
      cookie_at INTEGER, last_login_at INTEGER, last_ip TEXT, review_count INTEGER NOT NULL DEFAULT 0,
      last_review_at INTEGER, last_action_at INTEGER, updated_at INTEGER NOT NULL);
    CREATE TABLE targets (alias TEXT PRIMARY KEY, biz TEXT, name TEXT, city TEXT, tz TEXT,
      last_action_at INTEGER, updated_at INTEGER NOT NULL);
    CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT);
    PRAGMA user_version=6;
  `);
  const add = (id, state) => raw.prepare('INSERT INTO items(id,account,target,state,idem_key,created_at,updated_at) VALUES(?,?,?,?,?,?,?)')
    .run(id, `a-${id}@x.com`, `biz-${id}`, state, `idem-${id}`, Date.now(), Date.now());
  for (const [i, s] of ['NEW', 'RECON_FAILED', 'RECON_PASSED', 'ACTION_RETRY', 'RECON_LOCKED', 'ACTION_LOCKED', 'ACTION_DONE', 'QUARANTINE'].entries()) add(`i${i}`, s);
  raw.close();

  const bridge = new Bridge(file, {});
  try {
    const states = bridge.db.prepare('SELECT state, COUNT(*) n FROM items GROUP BY state ORDER BY state').all();
    const map = Object.fromEntries(states.map(r => [r.state, Number(r.n)]));
    assert.deepEqual(map, { DEAD: 1, DONE: 1, PENDING: 4, RUNNING: 2 });
    assert.equal(bridge.schemaVersion(), 8);
    const backups = fs.readdirSync(dir).filter(f => /^bridge\.db\.v1-backup-.*\.db$/.test(f));
    assert.equal(backups.length, 1, 'pre-migration snapshot must exist');
    const old = new DatabaseSync(path.join(dir, backups[0]), { readOnly: true });
    try {
      assert.equal(old.prepare("SELECT state FROM items WHERE id='i0'").get().state, 'NEW', 'backup is pre-migration');
    } finally { old.close(); }
  } finally { bridge.close(); }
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
    assert.equal(bridge.upsertTargetsBatch(rows).written, 25);
    bridge.db.exec = rawExec;
    assert.equal(begins, 1, 'one transaction for the whole batch');
    const backup = path.join(dir, 'atomic-backup.db');
    const b = bridge.backupDatabase(backup);
    assert.equal(b.ok, true, b.error);
    const restored = new Bridge(backup, {});
    try {
      assert.equal(restored.getTarget('batch-0').biz, 'B0');
      assert.equal(restored.integrity().ok, true);
    } finally { restored.close(); }
  } finally { bridge.close(); }
});

test('v3 migration merges account_identity into accounts and leaves only 4 core tables + kv', () => {
  const dir = tmpDir('migrate-v3');
  const file = path.join(dir, 'bridge.db');
  const { DatabaseSync } = require('node:sqlite');
  const raw = new DatabaseSync(file);
  raw.exec(`
    CREATE TABLE items (id TEXT PRIMARY KEY, account TEXT NOT NULL, target TEXT NOT NULL, state TEXT NOT NULL,
      idem_key TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0, next_run_at INTEGER NOT NULL DEFAULT 0,
      payload_json TEXT, session_json TEXT, recon_json TEXT, result_json TEXT, drift_json TEXT,
      error_code TEXT, error_msg TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE(account,target), UNIQUE(idem_key));
    CREATE TABLE accounts (email TEXT PRIMARY KEY, pass TEXT, state TEXT, class TEXT, session_json TEXT,
      cookie_at INTEGER, last_login_at INTEGER, last_ip TEXT, review_count INTEGER NOT NULL DEFAULT 0,
      last_review_at INTEGER, last_action_at INTEGER, city TEXT, tz TEXT, locale TEXT, sticky_proxy_id TEXT,
      profile_dir TEXT, age_days INTEGER, hidden_rate REAL, metro TEXT, proxy_session TEXT,
      link_attempts INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);
    CREATE TABLE targets (alias TEXT PRIMARY KEY, biz TEXT, name TEXT, city TEXT, tz TEXT, hours_json TEXT,
      review_count INTEGER, enriched_at INTEGER, last_action_at INTEGER, updated_at INTEGER NOT NULL);
    CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT);
    CREATE TABLE observer_checks (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id TEXT NOT NULL,
      business_alias TEXT NOT NULL, review_encid TEXT NOT NULL, cohort_day INTEGER NOT NULL,
      due_at INTEGER NOT NULL, checked_at INTEGER, bucket TEXT, raw_status TEXT, config_tag TEXT,
      UNIQUE(review_encid, cohort_day));
    CREATE TABLE account_identity (email TEXT PRIMARY KEY, tier INTEGER NOT NULL DEFAULT 0, age_days INTEGER,
      home_city TEXT, home_tz TEXT, home_locale TEXT, home_lat REAL, home_lon REAL, home_ip TEXT, home_asn TEXT,
      device_id TEXT, verified_email INTEGER NOT NULL DEFAULT 0, verified_phone INTEGER NOT NULL DEFAULT 0,
      hidden_rate REAL, reviews_total INTEGER NOT NULL DEFAULT 0, rating_entropy REAL,
      social_edges INTEGER NOT NULL DEFAULT 0, strikes INTEGER NOT NULL DEFAULT 0, asn_history TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE session_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, email TEXT);
    CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, type TEXT NOT NULL);
    CREATE TABLE runs (id INTEGER PRIMARY KEY AUTOINCREMENT, started_at INTEGER NOT NULL);
    CREATE TABLE outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, type TEXT NOT NULL);
    PRAGMA user_version=6;
  `);
  raw.prepare('INSERT INTO accounts(email,pass,state,review_count,city,link_attempts,updated_at) VALUES(?,?,?,?,?,?,?)')
    .run('locked@example.com', 'p', 'needs_email', 0, null, 2, Date.now());
  raw.prepare(`INSERT INTO account_identity(email,tier,age_days,home_city,home_tz,home_locale,hidden_rate,reviews_total,strikes,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run('locked@example.com', 2, 420, 'Norfolk', 'America/New_York', 'en-US', 0.25, 9, 2, Date.now(), Date.now());
  raw.close();

  const bridge = new Bridge(file, {});
  try {
    const acc = bridge.getAccount('locked@example.com');
    assert.equal(acc.state, 'needs_email', 'bad state is never overwritten');
    assert.equal(acc.link_attempts, 2, 'magic-link budget is preserved');
    assert.equal(acc.city, 'Norfolk');
    assert.equal(acc.tz, 'America/New_York');
    assert.equal(acc.age_days, 420);
    assert.equal(acc.review_count, 9);
    assert.equal(acc.hidden_rate, 0.25);
    assert.equal(acc.strikes, 2);
    const tables = bridge.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);
    assert.deepEqual(tables, ['accounts', 'items', 'kv', 'observer_checks', 'targets']);
  } finally { bridge.close(); }
});

test('events/runs go to append-only JSONL and secrets are masked', () => {
  const dir = tmpDir('jsonl-log');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.event('item-1', 'execute', 'TEST', 'OK', {
      password: 'hunter2',
      proxy: 'http://user:pass@1.2.3.4:8000',
      session: { cookies: [{ name: 'zss', value: 'SECRET' }] },
      note: 'cookie: zss=SECRET; ys=abc',
    });
    bridge.recordRun({ cmd: 'run', mode: 'execute', processed: 1, exitCode: 0, counters: { done: 1 } });
    const file = path.join(dir, 'logs', fs.readdirSync(path.join(dir, 'logs')).find(f => /^events-.*\.jsonl$/.test(f)));
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(lines.filter(l => l.kind === 'event').length, 1);
    assert.equal(lines.filter(l => l.kind === 'run').length, 1);
    const text = JSON.stringify(lines);
    assert.ok(!text.includes('hunter2'));
    assert.ok(!text.includes('SECRET'));
    assert.ok(!text.includes('user:pass@'));
    assert.ok(text.includes('item-1'));
    assert.ok(text.includes('"kind":"run"'));
    assert.ok(lines[1].ts.includes('T'), 'timestamp must not be eaten by redaction');
  } finally { bridge.close(); }
});

test('identity import --auto-pin assigns the least-used same-state exit and respects --repin', () => {
  const dir = tmpDir('auto-pin');
  const proxies = path.join(dir, 'proxies.txt');
  fs.writeFileSync(proxies, [
    '10.0.0.1:8080:user-country-us-state-virginia-asn-1-session-aaa:p',
    '10.0.0.2:8080:user-country-us-state-virginia-asn-2-session-bbb:p',
  ].join('\n') + '\n');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    b.upsertAccount({ email: 'used@example.com', pass: 'p', state: 'valid', city: 'Norfolk', tz: 'America/New_York', stickyProxyId: '10.0.0.1:8080|http|' + require('../src/core/util').sha1('user-country-us-state-virginia-asn-1-session-aaa') });
    b.upsertAccount({ email: 'new@example.com', pass: 'p', state: 'valid', city: '', tz: '', stickyProxyId: null });
  } finally { b.close(); }
  const csv = path.join(dir, 'accounts.csv');
  fs.writeFileSync(csv, 'email,city,proxy,ageDays,reviews,hiddenRate,social\nnew@example.com,Norfolk,,300,6,0.05,2\n');
  const res = runCli(['identity', '--action', 'import', '--email', csv, '--auto-pin', '--data', dir, '--proxies', proxies, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.data.autoPinned, 1);
  const check = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const row = check.getAccount('new@example.com');
    assert.equal(row.city, 'Norfolk');
    assert.equal(row.tz, 'America/New_York');
    assert.ok(String(row.sticky_proxy_id).startsWith('10.0.0.2:8080'), `picked ${row.sticky_proxy_id}`);
    assert.equal(check.getAccount('used@example.com').sticky_proxy_id.startsWith('10.0.0.1:8080'), true);
  } finally { check.close(); }
});

test('status --json is read-only: items/accounts/observer/storage, no migration, DB unchanged', () => {
  const crypto = require('crypto');
  const dir = tmpDir('status-ro');
  const file = path.join(dir, 'bridge.db');
  const b = new Bridge(file, {});
  try {
    b.seedItems([{ account: 's@example.com', target: 'biz-s', payload: { text: TEXT } }]);
    const it = b.claim();
    b.complete(it.id, { verdict: 'created', encid: 'R-S', status: 200 });
    b.upsertAccount({ email: 's@example.com', pass: 'p', state: 'valid', city: 'Norfolk', tz: 'America/New_York', stickyProxyId: '127.0.0.1:9000' });
    b.scheduleObserverChecks(it.id, 'biz-s', 'R-S', [1, 3], 'test');
    b.db.prepare('PRAGMA user_version=6').run();
  } finally { b.close(); }
  const hash = () => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const before = hash();
  const res = runCli(['status', '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.data.readOnly, true);
  for (const key of ['items', 'accounts', 'observer', 'storage']) assert.ok(res.json.data[key], key);
  assert.equal(res.json.data.items.total, 1);
  assert.equal(res.json.data.counts.DONE, 1);
  assert.equal(res.json.data.accounts.total, 1);
  assert.equal(res.json.data.observer.total, 2);
  assert.equal(res.json.data.storage.readOnly, true);
  assert.equal(hash(), before, 'status must not write the DB');
  const raw = new (require('node:sqlite').DatabaseSync)(file, { readOnly: true });
  try { assert.equal(raw.prepare('PRAGMA user_version').get().user_version, 6); } finally { raw.close(); }
  assert.equal(fs.readdirSync(dir).filter(f => /v1-backup/.test(f)).length, 0, 'status must not migrate');
});

test('startup recovery turns RUNNING back into PENDING', () => {  const dir = tmpDir('startup-recovery');
  const file = path.join(dir, 'bridge.db');
  const a = new Bridge(file, {});
  a.seedItems([{ account: 'r@example.com', target: 'biz-r', payload: { text: TEXT } }]);
  assert.ok(a.claim());
  assert.equal(a.stats().byState.RUNNING, 1);
  a.close();
  const b = new Bridge(file, {});
  try {
    assert.equal(b.recoverRunning(), 1);
    assert.equal(b.stats().byState.RUNNING, 0);
    assert.equal(b.stats().byState.PENDING, 1);
  } finally { b.close(); }
});

// ---------- Observer: gateway guard + batch enrichment ----------

test('observer refuses a shared gateway host and allows it only with the explicit flag', () => {
  const { Observer } = require('../src/engines/observer');
  const dir = tmpDir('observer-gateway');
  const posting = path.join(dir, 'posting.txt');
  const observing = path.join(dir, 'observer.txt');
  fs.writeFileSync(posting, 'global.socksnode.com:8000:user-country-us-session-a:pass\n');
  fs.writeFileSync(observing, 'global.socksnode.com:9000:user-country-us-session-b:pass\n');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const base = { proxiesFile: posting, observer: { proxyPoolPath: observing }, recon: { proxyTtlSec: 60 }, timeouts: { resolveMs: 1000 } };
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
        json: ops.map(op => op.operationName === 'NotRecommendedReviewsPageData'
          ? { data: { businessByEncidOrAlias: { encid: 'BIZ-' + op.variables.businessEncidOrAlias, name: op.variables.businessEncidOrAlias } } }
          : { data: { business: { city: 'Norfolk', reviewCount: 42 } } }),
      };
    },
    close() {},
  };
  const proxies = { all: () => [{ host: '127.0.0.1', port: 9100 }, { host: '127.0.0.1', port: 9101 }], pick: () => ({ host: '127.0.0.1', port: 9100, kind: 'http', u: '', p: '', key: 'k' }) };
  const cfg = { proxiesFile: posting, observer: { proxyPoolPath: observing, cohortsDays: [1, 3] }, recon: { proxyTtlSec: 60 }, timeouts: { resolveMs: 1000 } };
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
    assert.equal(cookieSeen, false);
    assert.ok(batches.every(x => x.length >= 5 && x.length <= 8));
    const before = batches.length;
    await o.enrichMany(aliases);
    assert.equal(batches.length, before, 'cache hit costs 0 requests');
  } finally {
    if (oldKey === undefined) delete process.env.YELP_FUSION_API_KEY; else process.env.YELP_FUSION_API_KEY = oldKey;
    bridge.close();
  }
});

test('observer enrichMany falls back to chunk=1 on 429', async () => {
  const { Observer } = require('../src/engines/observer');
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
  const proxies = { all: () => [{ host: '127.0.0.1', port: 9100 }, { host: '127.0.0.1', port: 9101 }], pick: () => ({ host: '127.0.0.1', port: 9100, kind: 'http', u: '', p: '', key: 'k' }) };
  const cfg = { proxiesFile: posting, observer: { proxyPoolPath: observing }, recon: { proxyTtlSec: 60 }, timeouts: { resolveMs: 1000 } };
  const oldKey = process.env.YELP_FUSION_API_KEY;
  delete process.env.YELP_FUSION_API_KEY;
  try {
    const o = new Observer({ cfg, bridge, adapter, proxies });
    const rows = await o.enrichMany(['fb-1', 'fb-2', 'fb-3', 'fb-4', 'fb-5', 'fb-6']);
    assert.equal(batchCalls, 1);
    assert.equal(singles, 6);
    assert.ok(rows.every(r => r.biz && r.city === 'Norfolk' && r.complete));
  } finally {
    if (oldKey === undefined) delete process.env.YELP_FUSION_API_KEY; else process.env.YELP_FUSION_API_KEY = oldKey;
    bridge.close();
  }
});

test('observer runDueChecks runs bounded workers and keeps unknown retryable', async () => {
  const { Observer } = require('../src/engines/observer');
  const dir = tmpDir('observer-parallel');
  const posting = path.join(dir, 'posting.txt');
  const observing = path.join(dir, 'observer.txt');
  fs.writeFileSync(posting, '127.0.0.1:9000\n');
  fs.writeFileSync(observing, '127.0.0.1:9100\n127.0.0.1:9101\n127.0.0.1:9102\n');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  let active = 0;
  let maxActive = 0;
  const adapter = { resolve: async alias => ({ biz: 'BIZ-' + alias }), verify: async () => [], _gql: async () => { throw new Error('feed down'); }, close() {} };
  const proxies = { all: () => [{ host: '127.0.0.1', port: 9100 }, { host: '127.0.0.1', port: 9101 }, { host: '127.0.0.1', port: 9102 }], pick: () => ({ host: '127.0.0.1', port: 9100, kind: 'http', u: '', p: '', key: 'k' }) };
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

test('observer verify classifies recommended/filtered/removed/not_found and unknown on feed failure', async () => {
  const { Observer } = require('../src/engines/observer');
  const dir = tmpDir('observer-4state');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const pool = path.join(dir, 'observer.txt');
  fs.writeFileSync(pool, '127.0.0.1:9100\n');
  try {
    bridge.upsertTarget({ alias: 'biz-x', biz: 'BIZ-X', name: 'X', city: 'Norfolk' });
    const adapter = {
      resolve: async () => ({ biz: 'BIZ-X' }),
      _gql: async () => ({ json: [{ data: { business: { reviews: { totalCount: 2, edges: [{ node: { encid: 'REAL-1' } }, { node: { encid: 'REAL-2' } }], pageInfo: { hasNextPage: false } } } } }] }),
      verify: async () => [{ encid: 'FILT-1', state: 'filtered' }, { encid: 'REM-1', state: 'removed' }],
      close() {},
    };
    const o = new Observer({ cfg: { proxiesFile: path.join(dir, 'posting.txt'), observer: { proxyPoolPath: pool }, recon: {}, timeouts: { resolveMs: 1000 } }, bridge, adapter, proxies: { pick: () => null, all: () => [] } });
    const out = await o.verifyEncids('biz-x', ['REAL-1', 'FILT-1', 'REM-1', 'DOES-NOT-EXIST-000000']);
    const byId = Object.fromEntries(out.map(x => [x.encid, x.state]));
    assert.equal(byId['REAL-1'], 'recommended');
    assert.equal(byId['FILT-1'], 'filtered');
    assert.equal(byId['REM-1'], 'removed');
    assert.equal(byId['DOES-NOT-EXIST-000000'], 'not_found');

    const bad = new Observer({ cfg: { proxiesFile: path.join(dir, 'posting.txt'), observer: { proxyPoolPath: pool }, recon: {}, timeouts: { resolveMs: 1000 } }, bridge, adapter: { ...adapter, _gql: async () => { throw new Error('feed down'); } }, proxies: { pick: () => null, all: () => [] } });
    const r = await bad.verifyEncids('biz-x', ['E-NET']);
    assert.equal(r[0].state, 'unknown');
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
    assert.equal(report.overallSurvivalPct, 0);
    assert.equal(report.resolvedReviews, 2);
    assert.equal(report.byCohort.find(c => c.cohortDay === 1).survivalPct, 50);
    assert.ok(report.alerts.includes('unknown_buckets:1'));
    bridge.scheduleObserverChecks('item-4', 'biz-d', 'E4', [1], 'browser|leak@example.com');
    bridge.db.prepare("UPDATE observer_checks SET due_at=0 WHERE review_encid='E4'").run();
    bridge.completeObserverCheck(bridge.db.prepare("SELECT id FROM observer_checks WHERE review_encid='E4'").get().id, { bucket: 'recommended' });
    assert.ok(!JSON.stringify(bridge.observerReport({ limit: 10 }).byConfigTag).includes('@'));
  } finally { bridge.close(); }
});

test('Fusion hours map Mon/Sun to JS days and handle overnight spans', () => {
  const { fusionHours } = require('../src/engines/observer');
  const mapped = fusionHours([{ open: [{ start: '1100', end: '2100', day: 0 }] }, { open: [{ start: '1100', end: '2100', day: 6 }] }]);
  assert.deepEqual(mapped, { open: 11, close: 21, days: [0, 1] });
  const overnight = fusionHours([{ open: [{ start: '1700', end: '0200', day: 5 }] }]);
  assert.equal(overnight.close, 24);
  assert.deepEqual(overnight.days, [6]);
});

// ---------- Config / single engine wiring ----------

test('config locks linkMaxAttempts=2, strict unknown keys, no lease fields', () => {
  const cfg = loadConfig({ dataDir: tmpDir('cfg-v2') });
  assert.equal(cfg.recon.linkMaxAttempts, 2);
  assert.equal(cfg.adapters.actionTransport, 'browser');
  assert.equal(cfg.bridge.leaseReconMs, undefined, 'lease fields are gone');
  const dir = tmpDir('strict-config');
  const write = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
  const unknown = write('unknown.yaml', 'agent:\n  action:\n    maxDefer: 3\n');
  assert.throws(() => loadConfig({ configPath: unknown }), /unknown key: agent\.action\.maxDefer/);
  const wrong = write('wrong.yaml', 'agent:\n  action:\n    retryBaseMs: "six"\n');
  assert.throws(() => loadConfig({ configPath: wrong }), /action\.retryBaseMs must be number/);
});

test('deleted engine files stay deleted and the new engine has no session handoff', () => {
  for (const rel of [
    'agent/src/engines/recon.js', 'agent/src/engines/action.js', 'agent/src/engines/orchestrator.js',
    'agent/src/engines/runtimeFactory.js', 'agent/src/state/session.js', 'agent/src/core/breaker.js',
    'agent/src/core/browserSessions.js',
  ]) assert.equal(fs.existsSync(path.join(ROOT, rel)), false, rel);
  const exec = fs.readFileSync(path.join(ROOT, 'agent', 'src', 'engines', 'execute.js'), 'utf8');
  assert.ok(!/SessionContext/.test(exec));
  assert.ok(/_closeBrowser\(browser \|\| this\.active, profileDir\)/.test(exec));
  assert.ok(/markMutated/.test(exec));
  const yelp = fs.readFileSync(path.join(ROOT, 'agent', 'src', 'adapters', 'yelp.js'), 'utf8');
  assert.ok(!/Math\.random\(/.test(yelp));
  assert.ok(/createSeededRng/.test(yelp));
});

test('logger rotation lock prevents a multi-process rename race', () => {
  const dir = tmpDir('loglock');
  const logger = new Logger({ dir, maxBytes: 120, keep: 2, level: 'info' });
  assert.ok(logger.file);
  const lock = `${logger.file}.rotate.lock`;
  fs.writeFileSync(lock, 'held');
  assert.doesNotThrow(() => logger.info('big_event', { value: 'x'.repeat(400) }));
  assert.equal(fs.existsSync(lock), true);
  fs.unlinkSync(lock);
  assert.doesNotThrow(() => logger.info('rotate_now', { value: 'y'.repeat(400) }));
});

// ---------- End-to-end CLI (mock adapter) ----------

test('run --offline: seed -> execute -> DONE, one JSON object, idempotent rerun', () => {
  const dir = tmpDir('e2e');
  const files = fixture(dir);
  const seeded = runCli(['seed', '--accounts', files.accounts, '--targets', files.targets, '--no-legacy', '--no-auto-enrich', '--all', '--data', dir, '--json']);
  assert.equal(seeded.status, 0, seeded.stdout + seeded.stderr);
  assert.equal(seeded.json.data.items, 1);
  const res = runCli(['run', '--offline', '--limit', '3', '--rate', '20', '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.stdout.trim().split('\n').length, 1);
  assert.equal(res.json.data.done, 1);
  assert.equal(res.json.data.mutated, 1);
  const again = runCli(['run', '--offline', '--limit', '3', '--rate', '20', '--data', dir, '--json']);
  assert.equal(again.status, 0);
  assert.equal(again.json.data.mutated, 0);
  const status = runCli(['status', '--data', dir, '--json']);
  assert.equal(status.json.data.counts.DONE, 1);
});

test('run --dry-run is plan-only: 0 Chrome, 0 network, 0 DB writes, 0 lock', async () => {
  const dir = tmpDir('dry-plan');
  pinAccount(dir); pinTarget(dir);
  seedItem(dir);
  let adapterCalls = 0;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const cfg = loadConfig({ dataDir: dir });
  const runner = new Runner({
    cfg, bridge, proxies: null, forensics: null, offline: true,
    log: { debug() {}, info() {}, warn() {}, error() {} },
    adapterFactory: () => { adapterCalls++; return { close() {} }; },
  });
  try {
    const before = bridge.get(bridge.db.prepare('SELECT id FROM items').get().id);
    const res = await runner.run({ dryRun: true, limit: 1 });
    assert.equal(res.planOnly, true);
    assert.equal(res.plan.length, 1);
    assert.equal(res.plan[0].stage, 'execute');
    assert.equal(adapterCalls, 0);
    assert.equal(fs.existsSync(cfg.lockFile), false);
    const after = bridge.get(before.id);
    assert.equal(after.state, 'PENDING');
    assert.equal(after.attempts, before.attempts);
    assert.equal(after.updated_at, before.updated_at);
  } finally { bridge.close(); }
});

test('guardrail: run without --limit stops at the default 10', () => {
  const dir = tmpDir('guard');
  for (let i = 1; i <= 12; i++) {
    pinAccount(dir, `user${i}@example.com`);
    pinTarget(dir, `biz-${i}`);
    seedItem(dir, `user${i}@example.com`, `biz-${i}`, { text: TEXT + ` ${i}` });
  }
  const act = runCli(['run', '--offline', '--rate', '20', '--data', dir, '--json']);
  assert.equal(act.status, 0, act.stdout + act.stderr);
  assert.equal(act.json.data.processed, 10);
  assert.equal(runCli(['status', '--data', dir, '--json']).json.data.counts.DONE, 10);
  assert.equal(runCli(['status', '--data', dir, '--json']).json.data.counts.PENDING, 2);
});

test('SCHEMA_DRIFT -> exit 3, sanitized latest_drift.html, missing selectors', () => {
  const dir = tmpDir('drift');
  const files = fixture(dir);
  runCli(['seed', '--accounts', files.accounts, '--targets', files.targets, '--no-legacy', '--no-auto-enrich', '--all', '--data', dir, '--json']);
  const res = runCli(['run', '--offline', '--limit', '1', '--rate', '20', '--data', dir, '--json'], { env: { AGENT_MOCK_DRIFT: '1' } });
  assert.equal(res.status, 3, res.stdout + res.stderr);
  assert.equal(res.json.code, 'SCHEMA_DRIFT');
  const htmlFile = path.join(dir, 'debug_snapshots', 'latest_drift.html');
  const metaFile = path.join(dir, 'debug_snapshots', 'latest_drift.json');
  assert.ok(fs.existsSync(htmlFile));
  const html = fs.readFileSync(htmlFile, 'utf8');
  assert.ok(!/<script/i.test(html));
  assert.ok(!html.includes('do-not-leak'));
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  assert.ok(meta.missing.some(m => m.includes('createReview')));
  const inspect = runCli(['inspect', '--snapshot', '--lines', '20', '--data', dir, '--json']);
  assert.equal(inspect.status, 0);
  assert.equal(inspect.json.data.present, true);
});

test('RATE_LIMITED -> exit 2; PROXY_DEAD -> exit 4', () => {
  const dir = tmpDir('rate');
  const files = fixture(dir);
  runCli(['seed', '--accounts', files.accounts, '--targets', files.targets, '--no-legacy', '--no-auto-enrich', '--all', '--data', dir, '--json']);
  const rate = runCli(['run', '--offline', '--limit', '1', '--rate', '20', '--data', dir, '--json'], { env: { AGENT_MOCK_RATE: '1' } });
  assert.equal(rate.status, 2, rate.stdout + rate.stderr);
  assert.equal(rate.json.code, 'RATE_LIMITED');

  const dir2 = tmpDir('proxy');
  const files2 = fixture(dir2);
  runCli(['seed', '--accounts', files2.accounts, '--targets', files2.targets, '--no-legacy', '--no-auto-enrich', '--all', '--data', dir2, '--json']);
  const dead = runCli(['run', '--offline', '--limit', '1', '--rate', '20', '--data', dir2, '--json'], { env: { AGENT_MOCK_PROXY_DEAD: '1' } });
  assert.equal(dead.status, 4, dead.stdout + dead.stderr);
});

test('hard timeout leaves RUNNING and the next run recovers it', () => {
  const dir = tmpDir('timeout');
  const files = fixture(dir);
  runCli(['seed', '--accounts', files.accounts, '--targets', files.targets, '--no-legacy', '--no-auto-enrich', '--all', '--data', dir, '--json']);
  const start = Date.now();
  const res = runCli(['run', '--offline', '--limit', '1', '--data', dir, '--json', '--timeout-ms', '700'], {
    env: { AGENT_MOCK_DELAY_MS: '5000' }, timeoutMs: 20000,
  });
  assert.equal(res.status, 2, res.stdout + res.stderr);
  assert.equal(res.json.timedOut, true);
  assert.ok(Date.now() - start < 10000);
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try { assert.equal(b.stats().byState.RUNNING, 1); } finally { b.close(); }
  const recovered = runCli(['run', '--offline', '--limit', '1', '--rate', '20', '--data', dir, '--json']);
  assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr);
  assert.equal(recovered.json.data.done, 1);
});

test('pause blocks batches; resume clears both pause files', () => {
  const dir = tmpDir('pause');
  pinAccount(dir); pinTarget(dir); seedItem(dir);
  assert.equal(runCli(['pause', '--reason', 'test', '--data', dir, '--json']).status, 0);
  const paused = runCli(['status', '--data', dir, '--json']);
  assert.equal(paused.json.data.paused.active, true);
  const blocked = runCli(['run', '--offline', '--limit', '1', '--data', dir, '--json']);
  assert.equal(blocked.status, 0);
  assert.equal(blocked.json.summary.paused, 'paused');
  assert.equal(runCli(['resume', '--data', dir, '--json']).status, 0);
  assert.equal(runCli(['status', '--data', dir, '--json']).json.data.paused.active, false);
});

test('clean --auto archives DONE/DEAD, runs recovery, and writes an atomic backup', () => {
  const dir = tmpDir('clean');
  pinAccount(dir); pinTarget(dir); seedItem(dir);
  runCli(['run', '--offline', '--limit', '1', '--rate', '20', '--data', dir, '--json']);
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try { b.db.prepare("UPDATE items SET updated_at=? WHERE state='DONE'").run(Date.now() - 90 * 86400000); } finally { b.close(); }
  const clean = runCli(['clean', '--auto', '--data', dir, '--json'], { timeoutMs: 120000 });
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  assert.equal(clean.json.summary.integrity, 'ok');
  assert.equal(clean.json.summary.backup, 'ok');
  assert.ok(clean.json.summary.archived >= 1);
  assert.ok(fs.existsSync(path.join(dir, 'archive')));
  assert.equal(runCli(['status', '--data', dir, '--json']).json.data.items.total, 0);
});

test('backup CLI creates a readable snapshot via VACUUM INTO', () => {
  const dir = tmpDir('backup-cli');
  pinAccount(dir); pinTarget(dir);
  const out = path.join(dir, 'snapshot.db');
  const res = runCli(['backup', '--out', out, '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.summary.backup, 'ok');
  assert.ok(fs.existsSync(out));
  const b = new Bridge(out, {});
  try { assert.equal(b.getAccount('user1@example.com').email, 'user1@example.com'); } finally { b.close(); }
});

test('import-done locks stage completed pairs as DONE and never refires', () => {
  const stage = tmpDir('stage-src');
  const src = new Bridge(path.join(stage, 'bridge.db'), {});
  try {
    for (const c of [{ account: 'old@example.com', target: 'old-biz', encid: 'OLD-1' }, { account: 'old2@example.com', target: 'old-biz-2', encid: 'OLD-2' }]) {
      const facts = { alias: c.target, biz: `BIZ-${c.encid}`, rating: 5, text: `completed history text for ${c.target} and long enough` };
      src.seedDone([{ account: c.account, target: c.target, payload: facts, result: { verdict: 'created', encid: c.encid, status: 200 } }]);
    }
  } finally { src.close(); }
  const dir = tmpDir('import-dst');
  const dst = new Bridge(path.join(dir, 'bridge.db'), {});
  try { dst.seedItems([{ account: 'old@example.com', target: 'old-biz', payload: { alias: 'old-biz', text: TEXT } }]); } finally { dst.close(); }
  const first = runCli(['import-done', '--from-stage', stage, '--all', '--data', dir, '--json']);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(first.json.data.added, 1);
  assert.equal(first.json.data.upgraded, 1);
  const second = runCli(['import-done', '--from-stage', stage, '--all', '--data', dir, '--json']);
  assert.equal(second.json.data.added, 0);
  assert.equal(second.json.data.upgraded, 0);
  assert.equal(runCli(['status', '--data', dir, '--json']).json.data.counts.DONE, 2);
});

// ---------- ExecuteEngine guards ----------

async function runJobWith(dir, adapter, over = {}) {
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  if (over.cfg) over.cfg(cfg);
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const engine = new ExecuteEngine({
      cfg, bridge, adapter, proxies: null, forensics: null,
      log: { debug() {}, info() {}, warn() {}, error() {} }, offline: true,
    });
    const id = bridge.db.prepare('SELECT id FROM items ORDER BY created_at LIMIT 1').get().id;
    const item = bridge.claim({ id });
    const res = await engine.runJob(item);
    return { res, row: bridge.get(id), bridge, cfg };
  } finally { bridge.close(); }
}

test('execute opens exactly one browser for logged-in and login-required profiles', async () => {
  const cases = [
    { label: 'logged-in', open: { loggedIn: true, loginRequired: false, session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua' } }, logins: 0 },
    { label: 'login-required', open: { loggedIn: false, loginRequired: true, reason: 'login_redirect', browser: null }, logins: 1 },
  ];
  for (const c of cases) {
    const dir = tmpDir(`one-browser-${c.label}`);
    pinAccount(dir); pinTarget(dir); seedItem(dir);
    const browser = fakeBrowser();
    let opened = 0;
    let logins = 0;
    let createHandle = null;
    const adapter = {
      openProfile: async () => { opened++; return { ...c.open, browser }; },
      login: async ({ browser: b }) => {
        logins++;
        assert.equal(b, browser, 'login must run in the same Chrome');
        return { row: { state: 'ok', session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua' } }, browser };
      },
      create: async (ctx, job) => {
        createHandle = job.handle;
        if (job.onPhase) await job.onPhase('submit');
        return { status: 200, verdict: 'created', encid: 'R1', shape: {} };
      },
      close() {},
    };
    const { res } = await runJobWith(dir, adapter);
    assert.equal(res.state, 'DONE', c.label);
    assert.equal(opened, 1, `${c.label}: one Chrome launch`);
    assert.equal(logins, c.logins, `${c.label}: login count`);
    assert.equal(createHandle, browser, `${c.label}: create uses the opened browser`);
    assert.equal(browser.closed, true, `${c.label}: finally closes the browser`);
  }
});

test('execute closes the browser in finally on every error branch', async () => {
  for (const [label, code] of [['drift', 'SCHEMA_DRIFT'], ['proxy', 'PROXY_DEAD']]) {
    const dir = tmpDir(`close-${label}`);
    pinAccount(dir); pinTarget(dir); seedItem(dir);
    const browser = fakeBrowser();
    const adapter = {
      openProfile: async () => ({ loggedIn: true, loginRequired: false, browser, session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua' } }),
      create: async () => { throw new AppError(code, label); },
      close() {},
    };
    const { res } = await runJobWith(dir, adapter);
    assert.equal(browser.closed, true, label);
    assert.ok(['PENDING', 'DEAD'].includes(res.state), label);
  }
});

test('target with biz only passes; a 15-char text is refused', async () => {
  const dir = tmpDir('biz-only');
  pinAccount(dir); pinTarget(dir, 'biz-1', { city: null, hoursJson: null });
  seedItem(dir);
  const adapter = profileAdapter();
  const { res } = await runJobWith(dir, adapter);
  assert.equal(res.state, 'DONE');
  assert.equal(adapter.state.creates, 1);

  const dir2 = tmpDir('short-text');
  pinAccount(dir2); pinTarget(dir2);
  seedItem(dir2, 'user1@example.com', 'biz-1', { text: 'too short text' });
  const { res: bad } = await runJobWith(dir2, profileAdapter());
  assert.equal(bad.state, 'DEAD');
  assert.equal(bad.code, 'NO_TEXT');
});

test('mutated/retried item reconciles via listMyReviews and never submits twice', async () => {
  const dir = tmpDir('reconcile-mutated');
  pinAccount(dir); pinTarget(dir); const id = seedItem(dir);
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const first = bridge.claim({ id });
  bridge.markMutated(first.id);
  bridge.retry(first.id, { code: 'NETWORK_TIMEOUT', message: 'lost', nextRunAt: 0 });
  bridge.close();

  let submissions = 0;
  let reconciles = 0;
  const adapter = {
    openProfile: async () => ({ loggedIn: true, loginRequired: false, browser: fakeBrowser(), session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua' } }),
    listMyReviews: async () => { reconciles++; return [{ alias: 'biz-1', encid: 'REV-ALREADY' }]; },
    create: async () => { submissions++; return { status: 200, verdict: 'created', encid: 'NEW', shape: {} }; },
    close() {},
  };
  const { res, row } = await runJobWith(dir, adapter);
  assert.equal(reconciles, 1);
  assert.equal(submissions, 0);
  assert.equal(res.state, 'DONE');
  assert.equal(row.result.verdict, 'already');
  assert.ok(row.mutated === 1);
});

test('timed-out submit reconciles an already-landed review before retrying', async () => {
  const dir = tmpDir('timeout-reconcile');
  pinAccount(dir); pinTarget(dir); seedItem(dir);
  let submits = 0;
  const adapter = {
    openProfile: async () => ({ loggedIn: true, loginRequired: false, browser: fakeBrowser(), session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua' } }),
    listMyReviews: async () => [{ alias: 'biz-1', encid: 'REV-TIMEOUT' }],
    create: async (ctx, job) => {
      submits++;
      if (job.onPhase) await job.onPhase('submit');
      throw new AppError(CODES.NETWORK_TIMEOUT, 'response lost after submit');
    },
    close() {},
  };
  const { res, row } = await runJobWith(dir, adapter);
  assert.equal(submits, 1);
  assert.equal(res.state, 'DONE');
  assert.equal(res.verdict, 'already');
  assert.equal(row.result.encid, 'REV-TIMEOUT');
  assert.equal(row.drift_json, null);
});

test('a pre-submit proxy failure does not burn the target cooldown', async () => {
  const dir = tmpDir('target-pace');
  pinAccount(dir); pinTarget(dir); seedItem(dir);
  const adapter = {
    openProfile: async () => ({ loggedIn: true, loginRequired: false, browser: fakeBrowser(), session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua' } }),
    create: async () => { throw new AppError(CODES.PROXY_DEAD, 'proxy died before submit', { status: 407 }); },
    close() {},
  };
  const { res, row } = await runJobWith(dir, adapter);
  assert.equal(res.state, 'PENDING');
  assert.equal(row.error_code, CODES.PROXY_DEAD);
  assert.equal(row.mutated, 0, 'a pre-submit failure is not a mutation');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try { assert.equal(b.getTarget('biz-1').last_action_at, null); } finally { b.close(); }
});

test('a dead pinned proxy fails fast and a cooling pin defers without an attempt', () => {
  const { parseProxies, ProxyPool } = require('../src/state/proxies');
  const dir = tmpDir('pinned-health');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = false;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const mkPool = () => new ProxyPool({ items: parseProxies('10.9.9.9:8080\n') });
  try {
    const deadPool = mkPool();
    const deadPx = deadPool.all()[0];
    deadPool.health[deadPx.key] = { dead: true, until: 0 };
    const dead = new ExecuteEngine({ cfg, bridge, adapter: { close() {} }, proxies: deadPool, forensics: null, log: { debug() {}, info() {}, warn() {}, error() {} }, offline: false });
    assert.throws(() => dead._proxyFor({ email: 'd@x.com', sticky_proxy_id: deadPx.key }), e => e.code === 'PINNED_PROXY_DEAD');

    const coolPool = mkPool();
    const coolPx = coolPool.all()[0];
    coolPool.report(coolPx, false, '429');
    const cool = new ExecuteEngine({ cfg, bridge, adapter: { close() {} }, proxies: coolPool, forensics: null, log: { debug() {}, info() {}, warn() {}, error() {} }, offline: false });
    assert.throws(() => cool._proxyFor({ email: 'c@x.com', sticky_proxy_id: coolPx.key }), e => e.code === 'PINNED_PROXY_COOLDOWN' && e.meta.retryAfterMs > 0);
  } finally { bridge.close(); }
});

test('hours are backfilled from the journey and timeVisited stays inside them', async () => {
  const dir = tmpDir('hours');
  pinAccount(dir); pinTarget(dir, 'biz-1', { hoursJson: null }); seedItem(dir);
  const adapter = {
    openProfile: async () => ({ loggedIn: true, loginRequired: false, browser: fakeBrowser(), session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua' } }),
    create: async (ctx, job) => {
      if (job.resolveVisit) job.resolveVisit('10 AM - 2 PM');
      if (job.onPhase) await job.onPhase('submit');
      return { status: 200, verdict: 'created', encid: 'REV-H', shape: {}, journey: { hours: '10 AM - 2 PM' } };
    },
    close() {},
  };
  const { res, row } = await runJobWith(dir, adapter);
  assert.equal(res.state, 'DONE');
  const hour = new Date(Number(row.result.timeVisited) * 1000).getUTCHours();
  assert.ok(hour >= 10 && hour <= 13, `hour=${hour}`);
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const h = JSON.parse(b.getTarget('biz-1').hours_json);
    assert.equal(h.open, 10);
    assert.equal(h.close, 14);
  } finally { b.close(); }
});

test('timeVisited falls back to 11:00-20:00 and schedules four observer cohorts', async () => {
  const dir = tmpDir('hours-default');
  pinAccount(dir); pinTarget(dir, 'biz-1', { hoursJson: null }); seedItem(dir);
  const { res, row } = await runJobWith(dir, profileAdapter());
  assert.equal(res.state, 'DONE');
  const hour = new Date(Number(row.result.timeVisited) * 1000).getUTCHours();
  assert.ok(hour >= 11 && hour <= 19);
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const checks = b.db.prepare('SELECT cohort_day, config_tag FROM observer_checks ORDER BY cohort_day').all();
    assert.deepEqual(checks.map(c => Number(c.cohort_day)), [1, 3, 7, 30]);
    assert.ok(checks.every(c => c.config_tag === 'browser|v2-single-engine'));
  } finally { b.close(); }
});

test('magic link reaches the cap of 2: link_attempts stays 2, account needs_email, item DEAD', async () => {
  const dir = tmpDir('link-cap');
  pinAccount(dir, 'link@example.com', { city: 'Norfolk', tz: 'America/New_York', stickyProxyId: 'px0' });
  pinTarget(dir, 'biz-link', { city: 'Norfolk', tz: 'America/New_York' });
  const id = seedItem(dir, 'link@example.com', 'biz-link');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = false;
  cfg.recon.linkMaxAttempts = 2;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const proxies = {
    byId: id => ({ key: String(id), host: '10.0.0.1', port: 9000, kind: 'http', u: 'u', explicit: true }),
    healthFor: () => ({ alive: true, dead: false, missing: false, until: 0 }),
    report: () => {},
    pickSameGeo: () => ({ key: 'px1', host: '10.0.0.2', port: 9000, kind: 'http', u: 'u2', explicit: true }),
    pickByCountry: () => null,
    pick: () => null,
  };
  const adapter = {
    openProfile: async () => ({ loggedIn: false, loginRequired: true, reason: 'login_redirect', browser: fakeBrowser() }),
    login: async () => ({ row: { state: 'link' }, browser: null }),
    close() {},
  };
  try {
    const engine = new ExecuteEngine({
      cfg, bridge, adapter, proxies,
      forensics: null, log: { debug() {}, info() {}, warn() {}, error() {} },
      offline: false, exitGeo: { verify: async () => true },
    });
    const first = await engine.runJob(bridge.claim({ id }));
    assert.equal(first.code, 'LINK_ROTATE_RETRY');
    assert.equal(bridge.getAccount('link@example.com').link_attempts, 1);
    assert.equal(bridge.getAccount('link@example.com').state, 'valid');
    bridge.db.prepare('UPDATE items SET next_run_at=0 WHERE id=?').run(id);
    const second = await engine.runJob(bridge.claim({ id }));
    assert.equal(second.state, 'DEAD');
    assert.equal(second.code, 'NEEDS_EMAIL');
    const acc = bridge.getAccount('link@example.com');
    assert.equal(acc.link_attempts, 2, 'the cap never resets itself');
    assert.equal(acc.state, 'needs_email');
  } finally { bridge.close(); }
});

test('a magic link with no verifiable exit parks as needs_email + DEAD immediately', async () => {
  const dir = tmpDir('link-no-exit');
  pinAccount(dir, 'noexit@example.com', { city: 'Norfolk', tz: 'America/New_York', stickyProxyId: 'px0' });
  pinTarget(dir, 'biz-noexit', { city: 'Norfolk', tz: 'America/New_York' });
  const id = seedItem(dir, 'noexit@example.com', 'biz-noexit');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = false;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const proxies = {
    byId: id => ({ key: String(id), host: '10.0.0.1', port: 9000, kind: 'http', u: 'u', explicit: true }),
    healthFor: () => ({ alive: true, dead: false, missing: false, until: 0 }),
    report: () => {}, pickSameGeo: () => null, pickByCountry: () => null, pick: () => null,
  };
  const adapter = { openProfile: async () => ({ loggedIn: false, loginRequired: true, browser: fakeBrowser() }), login: async () => ({ row: { state: 'link' }, browser: null }), close() {} };
  try {
    const engine = new ExecuteEngine({ cfg, bridge, adapter, proxies, forensics: null, log: { debug() {}, info() {}, warn() {}, error() {} }, offline: false, exitGeo: { verify: async () => false } });
    const res = await engine.runJob(bridge.claim({ id }));
    assert.equal(res.state, 'DEAD');
    assert.equal(res.code, 'NEEDS_EMAIL');
    assert.equal(bridge.getAccount('noexit@example.com').state, 'needs_email');
    assert.equal(bridge.getAccount('noexit@example.com').link_attempts, 1);
  } finally { bridge.close(); }
});

test('infra failure streak stops at 5 and a success resets it', async () => {
  const dir = tmpDir('infra');
  pinAccount(dir); pinTarget(dir); seedItem(dir);
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  cfg.action.maxAttempts = 100;
  cfg.action.retryBaseMs = 1;
  cfg.action.retryMaxMs = 1;
  let mode = 'fail';
  const adapter = {
    openProfile: async () => ({ loggedIn: true, loginRequired: false, browser: fakeBrowser(), session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua' } }),
    create: async (ctx, job) => {
      await sleep(5);
      if (mode === 'fail') throw new AppError(CODES.NETWORK_TIMEOUT, 'down');
      if (job.onPhase) await job.onPhase('submit');
      return { status: 200, verdict: 'created', encid: 'OK-1', shape: {} };
    },
    close() {},
  };
  const runner = new Runner({ cfg, bridge, proxies: null, forensics: null, offline: true, log: { debug() {}, info() {}, warn() {}, error() {} }, adapterFactory: () => adapter });
  try {
    const four = await runner.run({ limit: 4, lock: false });
    assert.equal(four.processed, 4);
    assert.equal(runner.infraStreak, 4);
    mode = 'ok';
    await sleep(10);
    const success = await runner.run({ limit: 1, lock: false });
    assert.equal(success.done, 1);
    assert.equal(runner.infraStreak, 0, 'success resets the in-RAM streak');
    mode = 'fail';
    bridge.db.prepare('UPDATE accounts SET last_action_at=0, last_review_at=0').run();
    bridge.db.prepare('UPDATE targets SET last_action_at=0').run();
    bridge.reset(bridge.db.prepare('SELECT id FROM items').get().id);
    const five = await runner.run({ limit: 20, lock: false });
    assert.equal(five.stopped, 'infra_failures');
    assert.equal(five.processed, 5);
    assert.equal(runner._infraFailure({ state: 'DONE' }), false);
    assert.equal(runner._infraFailure({ state: 'PENDING', code: 'ACCOUNT_COOLDOWN' }), false);
    assert.equal(runner._infraFailure({ state: 'PENDING', code: 'LINK_ROTATE_RETRY' }), false);
    assert.equal(runner._infraFailure({ state: 'PENDING', code: 'NETWORK_TIMEOUT' }), true);
  } finally { bridge.close(); }
});

test('an inconclusive profile check is retryable and closes the browser', async () => {
  const dir = tmpDir('inconclusive');
  pinAccount(dir); pinTarget(dir); seedItem(dir);
  let closed = 0;
  const browser = { close() { closed++; } };
  const adapter = {
    openProfile: async () => ({ loggedIn: false, loginRequired: false, browser, reason: 'profile_check_inconclusive' }),
    login: async () => { throw new Error('must not log in'); },
    close() {},
  };
  const { res, row } = await runJobWith(dir, adapter);
  assert.equal(res.code, 'NETWORK_TIMEOUT');
  assert.equal(res.state, 'PENDING');
  assert.equal(closed, 1);
  assert.equal(row.error_code, 'NETWORK_TIMEOUT');
});

test('review_share navigation result counts as a mutation and schedules cohorts', async () => {
  const dir = tmpDir('nav-encid');
  pinAccount(dir); pinTarget(dir, 'biz-n', { biz: '70CmRSDl5Tj6iVOdEIgn1A', city: 'Norfolk' }); seedItem(dir, 'user1@example.com', 'biz-n');
  const url = 'https://www.yelp.com/review_share/70CmRSDl5Tj6iVOdEIgn1A/review/njsMsMqMDgR4-eylE-hTYA';
  const adapter = {
    openProfile: async () => ({ loggedIn: true, loginRequired: false, browser: fakeBrowser(), session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua' } }),
    create: async (ctx, job) => {
      if (job.onPhase) await job.onPhase('submit');
      return { status: 200, code: 'OK', encid: 'njsMsMqMDgR4-eylE-hTYA', verdict: 'created', via: 'navigation', shape: { kind: 'navigation', url } };
    },
    close() {},
  };
  const { res, row } = await runJobWith(dir, adapter);
  assert.equal(res.state, 'DONE');
  assert.equal(row.mutated, 1);
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try { assert.equal(b.db.prepare('SELECT COUNT(*) n FROM observer_checks').get().n, 4); } finally { b.close(); }
});

// ---------- CLI one-shot ----------

test('post runs one alias in one command and dry-run writes nothing', () => {
  const dir = tmpDir('post');
  const files = fixture(dir);
  const dry = runCli(['post', '--alias', 'biz-1', '--rating', '5', '--text', TEXT, '--accounts', files.accounts, '--no-auto-enrich', '--no-legacy', '--dry-run', '--data', dir, '--json']);
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  assert.equal(dry.json.summary.mode, 'dry-run');
  assert.equal(runCli(['status', '--data', dir, '--json']).json.data.items.total, 0, 'dry-run must not write');
  const real = runCli(['post', '--alias', 'biz-1', '--rating', '5', '--text', TEXT, '--accounts', files.accounts, '--no-auto-enrich', '--no-legacy', '--limit', '1', '--offline', '--rate', '20', '--data', dir, '--json']);
  assert.equal(real.status, 0, real.stdout + real.stderr);
  assert.equal(real.json.data.done, 1);
  assert.equal(real.json.summary.alias, 'biz-1');
});

test('post claims the requested itemId even when a higher-priority PENDING item exists', () => {
  const dir = tmpDir('post-exact');
  pinAccount(dir, 'wanted@example.com');
  pinTarget(dir, 'biz-wanted');
  pinAccount(dir, 'decoy@example.com');
  pinTarget(dir, 'biz-decoy');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    b.seedItems([
      { account: 'wanted@example.com', target: 'biz-wanted', priority: 0, payload: { alias: 'biz-wanted', rating: 5, text: TEXT + ' wanted' } },
      { account: 'decoy@example.com', target: 'biz-decoy', priority: 100, payload: { alias: 'biz-decoy', rating: 5, text: TEXT + ' decoy' } },
    ]);
  } finally { b.close(); }
  const accounts = path.join(dir, 'accounts.txt');
  fs.writeFileSync(accounts, 'wanted@example.com:pass1\ndecoy@example.com:pass1\n');
  const res = runCli(['post', '--alias', 'biz-wanted', '--rating', '5', '--text', TEXT + ' wanted', '--accounts', accounts, '--no-auto-enrich', '--no-legacy', '--offline', '--rate', '20', '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.data.done, 1);
  assert.equal(res.json.summary.alias, 'biz-wanted');
  const check = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    assert.equal(check.byAccountTarget('wanted@example.com', 'biz-wanted').state, 'DONE');
    assert.equal(check.byAccountTarget('decoy@example.com', 'biz-decoy').state, 'PENDING', 'higher-priority decoy must not be claimed');
  } finally { check.close(); }
});

test('batch seeds and executes in one command', () => {
  const dir = tmpDir('batch');
  const files = fixture(dir);
  const res = runCli(['batch', '--accounts', files.accounts, '--targets', files.targets, '--no-auto-enrich', '--no-legacy', '--limit', '1', '--offline', '--rate', '20', '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.data.done, 1);
  assert.equal(res.json.summary.seeded, 1);
});

// ---------- Seed / policy ----------

test('seed refuses un-enriched targets and unpinned accounts', () => {
  const dir = tmpDir('seed-strict');
  const accounts = path.join(dir, 'accounts.txt');
  const targets = path.join(dir, 'targets.txt');
  fs.writeFileSync(accounts, 'user1@example.com:pass1\n');
  fs.writeFileSync(targets, `biz-1|1|5|${TEXT}\n`);
  const res = runCli(['seed', '--accounts', accounts, '--targets', targets, '--no-legacy', '--no-auto-enrich', '--all', '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.data.items, 0);
  assert.ok(res.json.data.skipped.notEnriched >= 1);
  assert.ok(res.json.data.skipped.geoUnpinned >= 1);
});

test('seed accepts a biz-only target and flags missing hours', () => {
  const { Seeder, inlineTarget } = require('../src/state/seed');
  const dir = tmpDir('seed-biz-only');
  const cfg = loadConfig({ dataDir: dir });
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.upsertAccount({ email: 'h@example.com', pass: 'x', state: 'valid', city: 'Norfolk', tz: 'America/New_York', stickyProxyId: '1.2.3.4:1' });
    bridge.upsertTarget({ alias: 'biz-h', biz: 'BIZ-H', name: 'H', city: 'Norfolk', reviewCount: 10 });
    const plan = new Seeder({ cfg, bridge, log: { info() {}, warn() {}, debug() {} } }).plan({ fromLegacy: false, onlyTargets: true, inlineTargets: [inlineTarget('biz-h', TEXT)], limit: 1 });
    assert.equal(plan.items, 1);
    const payload = JSON.parse(bridge.db.prepare('SELECT payload_json FROM items').get().payload_json);
    assert.ok(payload.softWarnings.includes('missing_hours'));
  } finally { bridge.close(); }
});

test('seed and execute read one cooldown policy (no 24h/5min drift)', () => {
  const { Seeder, inlineTarget } = require('../src/state/seed');
  const policy = require('../src/core/policy');
  const dir = tmpDir('policy-parity');
  const cfg = loadConfig({ dataDir: dir });
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.upsertAccount({ email: 'p@example.com', pass: 'x', state: 'valid', city: 'San Francisco', tz: 'America/Los_Angeles', stickyProxyId: '127.0.0.1:9000', lastReviewAt: Date.now() - 10 * 3600e3 });
    bridge.upsertTarget({ alias: 'biz-p', biz: 'BIZ', name: 'P', city: 'San Francisco', hoursJson: HOURS, reviewCount: 80 });
    bridge.db.prepare('UPDATE targets SET last_action_at=? WHERE alias=?').run(Date.now() - 8 * 3600e3, 'biz-p');
    assert.ok(policy.accountCooldownWait({ cfg, account: bridge.getAccount('p@example.com') }) > 0);
    assert.ok(policy.targetCooldownWait({ cfg, target: bridge.getTarget('biz-p'), alias: 'biz-p' }) > 0);
    const seeded = new Seeder({ cfg, bridge, log: { info() {}, warn() {}, debug() {} } }).plan({ fromLegacy: false, onlyTargets: true, inlineTargets: [inlineTarget('biz-p', TEXT)], limit: 1 });
    assert.equal(seeded.items, 0);
    assert.ok(seeded.skipped.cooldown >= 1 || seeded.skipped.targetCooldown >= 1);
    const v = policy.preflight({ cfg, account: bridge.getAccount('p@example.com'), target: bridge.getTarget('biz-p'), alias: 'biz-p', text: 'short', nowMs: Date.now(), bridge });
    assert.equal(v.ok, false);
    assert.ok(v.blockers.some(b => b.code === 'NO_TEXT'));
  } finally { bridge.close(); }
});

test('seed prefers same metro, allows one cross-metro pair, and keeps the account geo', () => {
  const dir = tmpDir('seed-pair');
  for (let i = 1; i <= 4; i++) pinAccount(dir, `user${i}@example.com`);
  for (let i = 1; i <= 3; i++) pinTarget(dir, `biz-${i}`);
  pinTarget(dir, 'biz-ny', { city: 'New York', tz: 'America/New_York', reviewCount: 20 });
  const accounts = path.join(dir, 'accounts.txt');
  const targets = path.join(dir, 'targets.txt');
  fs.writeFileSync(accounts, Array.from({ length: 4 }, (_, i) => `user${i + 1}@example.com:pass${i + 1}`).join('\n') + '\n');
  fs.writeFileSync(targets, [1, 2, 3].map(i => `biz-${i}|1|5|${TEXT} ${i}`).join('\n') + `\nbiz-ny|1|5|${TEXT} NY\n`);
  const res = runCli(['seed', '--accounts', accounts, '--targets', targets, '--no-legacy', '--no-auto-enrich', '--all', '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.data.items, 4);
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const rows = b.db.prepare("SELECT target, account, payload_json FROM items WHERE state='PENDING'").all();
    const cross = rows.filter(r => r.target === 'biz-ny');
    assert.equal(cross.length, 1);
    const p = JSON.parse(cross[0].payload_json);
    assert.ok(p.softWarnings.includes('cross_metro'));
    assert.equal(p.city, 'San Francisco');
    assert.equal(p.tz, 'America/Los_Angeles');
    assert.equal(b.getAccount(cross[0].account).sticky_proxy_id, '127.0.0.1:9000');
  } finally { b.close(); }
});

test('normal seed never unlocks needs_email/link_attempts/strikes/hidden_rate', () => {
  const dir = tmpDir('seed-lock');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    b.upsertAccount({ email: 'locked@example.com', pass: 'p', state: 'needs_email', city: 'Norfolk', tz: 'America/New_York', stickyProxyId: '127.0.0.1:9000', linkAttempts: 2, hiddenRate: 0.25, strikes: 2 });
  } finally { b.close(); }
  const accounts = path.join(dir, 'accounts.txt');
  fs.writeFileSync(accounts, 'locked@example.com:p\n');
  const run = runCli(['seed', '--accounts', accounts, '--accounts-only', '--no-legacy', '--limit', '1', '--data', dir, '--json']);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const check = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const acc = check.getAccount('locked@example.com');
    assert.equal(acc.state, 'needs_email');
    assert.equal(acc.link_attempts, 2);
    assert.equal(acc.strikes, 2);
    assert.equal(acc.hidden_rate, 0.25);
  } finally { check.close(); }
});

test('retry-dead is the explicit unlock for a needs_email account', () => {
  const dir = tmpDir('unlock');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  let id = null;
  try {
    b.upsertAccount({ email: 'unlock@example.com', pass: 'p', state: 'needs_email', linkAttempts: 2, city: 'Norfolk', tz: 'America/New_York', stickyProxyId: '127.0.0.1:9000' });
    b.upsertTarget({ alias: 'biz-u', biz: 'BIZ-U', name: 'U', city: 'Norfolk', hoursJson: HOURS, reviewCount: 1 });
    b.seedItems([{ account: 'unlock@example.com', target: 'biz-u', payload: { alias: 'biz-u', rating: 5, text: TEXT } }]);
    id = b.db.prepare('SELECT id FROM items').get().id;
    b.claim({ id });
    b.dead(id, { code: 'NEEDS_EMAIL', message: 'magic link cap' });
  } finally { b.close(); }
  const res = runCli(['retry-dead', '--id', id, '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const check = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const acc = check.getAccount('unlock@example.com');
    assert.equal(acc.state, 'new');
    assert.equal(acc.link_attempts, 0);
    assert.equal(check.get(id).state, 'PENDING');
  } finally { check.close(); }
});

test('account ranking prefers real history and cooldowns are 18-36h with jitter', () => {
  const { jitterHours, accountGapHours, targetGapHours } = require('../src/state/seed');
  const cfg = { accountCooldownMinH: 18, accountCooldownMaxH: 36 };
  for (const email of ['a@x.com', 'b@x.com', 'c@x.com']) {
    const h = accountGapHours(cfg, email);
    assert.ok(h >= 18 && h <= 36);
  }
  assert.equal(jitterHours([24, 48], 'same'), jitterHours([24, 48], 'same'));
  assert.notEqual(jitterHours([24, 48], 'a'), jitterHours([24, 48], 'b'));
  const seedCfg = { targetSmallMax: 30, targetMediumMax: 150, targetSmallH: [24, 48], targetMediumH: [12, 24], targetLargeH: [6, 12], targetDefaultH: [24, 48] };
  assert.ok(targetGapHours(seedCfg, 12, 't1') >= 24 && targetGapHours(seedCfg, 12, 't1') <= 48);
  assert.ok(targetGapHours(seedCfg, 80, 't2') >= 12 && targetGapHours(seedCfg, 80, 't2') <= 24);
  assert.ok(targetGapHours(seedCfg, 400, 't3') >= 6 && targetGapHours(seedCfg, 400, 't3') <= 12);
});

test('policy thresholds: weekly cap and tiered target gap', () => {
  const policy = require('../src/core/policy');
  const dir = tmpDir('policy-thresholds');
  const cfg = loadConfig({ dataDir: dir });
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.upsertAccount({ email: 'w@example.com', pass: 'x', state: 'valid' });
    for (let i = 0; i < 3; i++) bridge.seedItems([{ account: 'w@example.com', target: `biz-w${i}`, payload: { text: TEXT } }]);
    for (const r of bridge.db.prepare('SELECT id FROM items').all()) bridge.db.prepare("UPDATE items SET state='DONE', updated_at=? WHERE id=?").run(Date.now() - 3600e3, r.id);
    assert.ok(policy.accountWeeklyWait({ bridge, email: 'w@example.com', cap: 3 }) > 6 * 86400e3);
    assert.equal(policy.accountWeeklyWait({ bridge, email: 'w@example.com', cap: 4 }), 0);
    const seedCfg = cfg.seed;
    assert.ok(policy.targetGapHours(seedCfg, 12, 't') >= 24 && policy.targetGapHours(seedCfg, 12, 't') <= 48);
    assert.ok(policy.targetGapHours(seedCfg, 80, 't') >= 12 && policy.targetGapHours(seedCfg, 80, 't') <= 24);
    assert.ok(policy.targetGapHours(seedCfg, 400, 't') >= 6 && policy.targetGapHours(seedCfg, 400, 't') <= 12);
  } finally { bridge.close(); }
});

test('policy.checkGraph blocks small-page overlap, 72h lockstep and near-biclique, skips large pages', () => {
  const policy = require('../src/core/policy');
  const dir = tmpDir('policy-graph');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const add = (account, alias, state, at = Date.now()) => {
    bridge.seedItems([{ account, target: alias, payload: { text: TEXT } }]);
    bridge.db.prepare('UPDATE items SET state=?, updated_at=? WHERE account=? AND target=?').run(state, at, account, alias);
  };
  try {
    bridge.upsertTarget({ alias: 'shared-1', biz: 'B1', reviewCount: 20 });
    bridge.upsertTarget({ alias: 'shared-2', biz: 'B2', reviewCount: 20 });
    bridge.upsertTarget({ alias: 'small-target', biz: 'B3', reviewCount: 20 });
    bridge.upsertTarget({ alias: 'big-target', biz: 'B4', reviewCount: 120 });
    add('a@x.com', 'shared-1', 'DONE');
    add('a@x.com', 'shared-2', 'DONE');
    add('b@x.com', 'shared-1', 'DONE');
    add('b@x.com', 'shared-2', 'DONE');
    add('b@x.com', 'small-target', 'DONE');
    const overlap = policy.checkGraph(bridge.db, 'a@x.com', 'small-target');
    assert.equal(overlap.wouldBlock, true, JSON.stringify(overlap));
    assert.ok(overlap.blockers.some(x => x.startsWith('overlap:')));
    assert.equal(policy.checkGraph(bridge.db, 'a@x.com', 'big-target').skipped, 'large_target');

    // Lockstep: a and b both posted shared-1 inside 72h, b posted lockstep-target.
    bridge.upsertTarget({ alias: 'lockstep-target', biz: 'B5', reviewCount: 60 });
    add('b@x.com', 'lockstep-target', 'DONE');
    add('a@x.com', 'shared-1', 'DONE', Date.now() - 48 * 3600e3);
    bridge.db.prepare("UPDATE items SET updated_at=? WHERE account='b@x.com' AND target='shared-1'").run(Date.now() - 47 * 3600e3);
    bridge.db.prepare("UPDATE items SET updated_at=? WHERE account='b@x.com' AND target='lockstep-target'").run(Date.now() - 3600e3);
    const lock48 = policy.checkGraph(bridge.db, 'a@x.com', 'lockstep-target');
    assert.ok(lock48.blockers.includes('lockstep:72h'), JSON.stringify(lock48));
    bridge.db.prepare("UPDATE items SET updated_at=? WHERE account='b@x.com' AND target='shared-1'").run(Date.now() - 96 * 3600e3);
    bridge.db.prepare("UPDATE items SET updated_at=? WHERE target='shared-2'").run(Date.now() - 96 * 3600e3);
    bridge.db.prepare("UPDATE items SET updated_at=? WHERE account='a@x.com' AND target='shared-1'").run(Date.now() - 96 * 3600e3);
    const lock96 = policy.checkGraph(bridge.db, 'a@x.com', 'lockstep-target');
    assert.ok(!lock96.blockers.includes('lockstep:72h'), '96h outside the 72h window');

    // Near-biclique: three INDEPENDENT accounts on one target have no shared
    // small page, so density is 0 and the pair is allowed.
    bridge.upsertTarget({ alias: 'dense-target', biz: 'B6', reviewCount: 60 });
    add('c1@x.com', 'dense-target', 'DONE');
    add('c2@x.com', 'dense-target', 'DONE');
    add('c3@x.com', 'dense-target', 'DONE');
    const dense = policy.checkGraph(bridge.db, 'new@x.com', 'dense-target');
    assert.ok(!dense.blockers.some(x => x.startsWith('density:')), JSON.stringify(dense));
    assert.equal(dense.density, 0);

    // ...but three accounts that also share small pages are a real biclique.
    for (const acc of ['c1@x.com', 'c2@x.com', 'c3@x.com']) {
      add(acc, 'shared-1', 'DONE');
      add(acc, 'shared-2', 'DONE');
    }
    const biclique = policy.checkGraph(bridge.db, 'new@x.com', 'dense-target');
    assert.ok(biclique.blockers.some(x => x.startsWith('density:')), JSON.stringify(biclique));
    assert.ok(biclique.density > 0.5);
  } finally { bridge.close(); }
});

// ---------- Chrome / adapters (preserved behaviour) ----------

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
  assert.ok(fs.existsSync(path.join(root, 'Personal Chrome Data')));
});

test('chrome TLS fingerprint options are valid and headers ordered', () => {
  const opts = tlsOptions('chrome', 'www.yelp.com');
  assert.doesNotThrow(() => tls.createSecureContext(opts));
  assert.equal(opts.minVersion, 'TLSv1.2');
  const ordered = orderHeaders('chrome', { cookie: 'a=b', accept: '*/*', 'sec-ch-ua': '"x"', 'user-agent': 'ua' });
  assert.deepEqual(Object.keys(ordered).slice(0, 2), ['sec-ch-ua', 'user-agent']);
});

test('chrome launch stagger delays overlapping launches', async () => {
  const dir = tmpDir('stagger');
  const cfg = { dataDir: dir, chrome: { launchMinMs: 40, launchMaxMs: 80, launchWindowMs: 60000, launchLockTtlMs: 5000 } };
  const a = await launchStagger({ cfg });
  const b = await launchStagger({ cfg });
  assert.equal(a.delayMs, 0);
  assert.ok(b.delayMs >= 40 && b.delayMs <= 80);
});

test('CDP disconnect errors and profile deletion are handled immediately', async () => {
  assert.equal(isCdpDisconnectError(new Error('Target closed')), true);
  assert.equal(isCdpDisconnectError(new Error('timeout')), false);
  const root = tmpDir('profiledel');
  const profile = path.join(root, 'yfarm-test-1');
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, 'lock'), 'x');
  assert.equal(await removeProfileDir(profile, { retries: 2, delayMs: 50 }), true);
  const personal = path.join(root, 'Personal Chrome Data');
  fs.mkdirSync(personal, { recursive: true });
  assert.equal(await removeProfileDir(personal), false);
});

test('HTTP 200 without review_id never becomes DONE', () => {
  const dir = tmpDir('noreviewid');
  const files = fixture(dir);
  runCli(['seed', '--accounts', files.accounts, '--targets', files.targets, '--no-legacy', '--no-auto-enrich', '--all', '--data', dir, '--json']);
  const res = runCli(['run', '--offline', '--limit', '1', '--rate', '20', '--data', dir, '--json'], { env: { AGENT_MOCK_MISSING_REVIEW: '1' } });
  assert.equal(res.status, 3, res.stdout + res.stderr);
  assert.equal(res.json.code, 'SCHEMA_DRIFT');
  const status = runCli(['status', '--data', dir, '--json']);
  assert.equal(status.json.data.counts.DONE, 0);
  assert.equal(status.json.data.counts.DEAD, 1);
});

test('adapter rejects a 200 success payload without review_id', () => {
  const a = Object.create(YelpAdapter.prototype);
  const body = JSON.stringify([{ data: { createReview: { code: 'OK' } } }]);
  assert.throws(() => a._classify(200, body, false, JSON.parse(body)), e => e.code === 'SCHEMA_DRIFT');
  const good = JSON.stringify([{ data: { createReview: { code: 'OK', review: { encid: 'RID-1' } } } }]);
  assert.equal(a._classify(200, good, false, JSON.parse(good)).verdict, 'created');
});

test('author engine never prechecks on the first attempt', () => {
  const dir = tmpDir('no-precheck');
  const files = fixture(dir);
  runCli(['seed', '--accounts', files.accounts, '--targets', files.targets, '--no-legacy', '--no-auto-enrich', '--all', '--data', dir, '--json']);
  const res = runCli(['run', '--offline', '--limit', '1', '--rate', '20', '--data', dir, '--json'], { env: { AGENT_MOCK_EXISTING: 'biz-1:EXIST-REVIEW-1' } });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.data.done, 1);
  assert.equal(res.json.data.already, 0);
  assert.equal(res.json.data.mutated, 1);
});

test('per-target and per-proxy pacing reserve only one slot', () => {
  const dir = tmpDir('pacing');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.upsertTarget({ alias: 'biz-pace', biz: 'BIZ', name: 'Pace' });
    assert.equal(bridge.reserveTarget('biz-pace', 60000).reserved, true);
    assert.ok(bridge.reserveTarget('biz-pace', 60000).waitMs > 0);
    assert.equal(bridge.reserveProxy('proxy-a', 60000).reserved, true);
    assert.ok(bridge.reserveProxy('proxy-a', 60000).waitMs > 0);
  } finally { bridge.close(); }
});

test('a 200 OK Yelp page with the DataDome sensor is not a challenge', () => {
  const body = 'x'.repeat(60000);
  const html = `<!doctype html><html data-cookbook-theme="light"><head><title>Ling Ling's Dim Sum & Bakery - Norfolk, VA - Yelp</title><script src="https://js.datadome.co/tags.js"></script></head><body><div id="yelp-main">${body}</div></body></html>`;
  assert.equal(classifyPageLoad({ status: 200, html, url: 'https://www.yelp.com/writeareview/biz/x' }).code, null);
  const captcha = `<html><head><title>Access to this page has been denied</title></head><body><iframe src="https://geo.captcha-delivery.com/captcha/"></iframe></body></html>`;
  assert.equal(classifyPageLoad({ status: 200, html: captcha }).code, 'CHALLENGE_BLOCKED');
});

test('journey probe JS runs without a double-IIFE and returns ctaCandidate', () => {
  const vm = require('node:vm');
  const el = (tagName, text, href) => ({ tagName, innerText: text, textContent: text, getAttribute: k => (k === 'href' ? href : (k === 'aria-label' ? '' : null)) });
  const sandbox = {
    window: {},
    document: {
      title: 'Ling Ling - Yelp', body: { innerText: '11:00 AM - 9:00 PM' },
      querySelectorAll: () => [el('A', 'Write a review', '/writeareview'), el('A', 'Finish your draft', '/writeareview/biz/70CmRSDl5Tj6iVOdEIgn1A')],
      querySelector: sel => (/review/.test(sel) ? el('A', 'Finish your draft', '/writeareview/biz/70CmRSDl5Tj6iVOdEIgn1A') : null),
    },
  };
  const out = JSON.parse(vm.runInNewContext(journeyProbeJs(), sandbox));
  assert.equal(out.origin, 'biz-details-war-button');
  assert.equal(out.form.ctaKind, 'draft');
  assert.match(out.form.ctaCandidate.href, /\/writeareview\/biz\//);
});

test('biz CTA is picked by href and draft/edit states are classified', () => {
  const draft = pickReviewCta([
    { text: 'Write a review', ariaLabel: '', href: '/writeareview' },
    { text: 'Finish your draft', ariaLabel: '', href: '/writeareview/biz/70CmRSDl5Tj6iVOdEIgn1A' },
  ]);
  assert.equal(draft.kind, 'draft');
  assert.equal(ctaKindOf('Edit review', ''), 'edit');
  assert.equal(ctaKindOf('Add a photo', ''), '');
  assert.equal(pickReviewCta([{ text: 'Write a review', ariaLabel: '', href: '/writeareview' }]), null);
});

test('editor length is bounded at 95%-105% and drafts are cleared first', () => {
  assert.equal(editorLengthVerdict(100, 100), 'ok');
  assert.equal(editorLengthVerdict(94, 100), 'short');
  assert.equal(editorLengthVerdict(106, 100), 'overlong');
  const src = fs.readFileSync(path.join(ROOT, 'agent', 'src', 'adapters', 'yelp.js'), 'utf8');
  assert.ok(/modifiers: 2, key: 'a'/.test(src));
  assert.ok(/editor_not_cleared/.test(src));
});

test('createReview is found across batch entries and before-click traffic is ignored', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  const handlers = new Map();
  const bodies = {
    B1: JSON.stringify([{ data: { business: { encid: 'biz-1' } } }, { data: { other: {} } }]),
    B2: JSON.stringify([{ data: { business: { encid: 'biz-1' } } }, { data: { createReview: { code: 'OK', review: { encid: 'rev-42' } } } }]),
  };
  const B = { on: (m, fn) => { handlers.set(m, fn); return () => handlers.delete(m); }, send: async (m, p) => ({ result: { body: bodies[p.requestId] } }) };
  const emit = (m, p) => { const f = handlers.get(m); if (f) f(p); };
  const tap = adapter._networkTap(B, 'S1');
  emit('Network.requestWillBeSent', { requestId: 'OLD', request: { method: 'POST', url: 'https://www.yelp.com/gql/batch', postData: '{"operationName":"SaveDraft"}' } });
  tap.reset();
  emit('Network.requestWillBeSent', { requestId: 'B1', request: { method: 'POST', url: 'https://www.yelp.com/gql/batch', postData: '[{"operationName":"GetBusinessReviewFeed"}]' } });
  emit('Network.responseReceived', { requestId: 'B1', response: { url: 'https://www.yelp.com/gql/batch', status: 200, mimeType: 'application/json' } });
  emit('Network.loadingFinished', { requestId: 'B1' });
  assert.equal(await adapter._tapResult(B, 'S1', tap), null);
  emit('Network.requestWillBeSent', { requestId: 'B2', request: { method: 'POST', url: 'https://www.yelp.com/gql/batch', postData: '[{"operationName":"GetBusinessReviewFeed"},{"operationName":"CreateReview"}]' } });
  emit('Network.responseReceived', { requestId: 'B2', response: { url: 'https://www.yelp.com/gql/batch', status: 200, mimeType: 'application/json' } });
  emit('Network.loadingFinished', { requestId: 'B2' });
  const res = await adapter._tapResult(B, 'S1', tap);
  assert.equal(res.ok, true);
  assert.equal(adapter._classify(200, res.body, false, res.json).encid, 'rev-42');
});

test('star rating is clicked with CDP mouse and verified against React state', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  const sent = [];
  const B = {
    ev: async (lane, expr) => {
      const s = String(expr);
      if (s.includes('candidates')) return JSON.stringify({ matched: true, count: 5, ratingText: 'Select your rating', candidates: [{ tag: 'label', x: 100, y: 50, w: 20, h: 20, hitSummary: 'path.star' }] });
      if (s.includes('aria-checked')) return JSON.stringify({ checked: true, ariaChecked: 'true', ratingTextAfter: 'Great' });
      return null;
    },
    send: async (m, p) => { if (m === 'Input.dispatchMouseEvent') sent.push(p); return { result: {} }; },
  };
  const out = await adapter._selectStar(B, { sid: 'S1' }, 5);
  assert.equal(out.selected, true);
  assert.deepEqual(sent.map(e => e.type), ['mouseMoved', 'mousePressed', 'mouseReleased']);
});

test('review_share redirect yields the created encid and rejects a foreign biz', () => {
  const url = 'https://www.yelp.com/review_share/70CmRSDl5Tj6iVOdEIgn1A/review/njsMsMqMDgR4-eylE-hTYA';
  assert.equal(encidFromReviewShare(url, '70CmRSDl5Tj6iVOdEIgn1A'), 'njsMsMqMDgR4-eylE-hTYA');
  assert.equal(encidFromReviewShare(url, 'OTHERBIZ'), null);
});

test('exit geo refuses a different region even when the timezone matches', async () => {
  const { createExitGeo } = require('../src/net/exitGeo');
  const cfg = loadConfig({ dataDir: tmpDir('exitgeo-unit') });
  const noop = { debug() {}, info() {}, warn() {}, error() {} };
  const florida = createExitGeo({ cfg, offline: false, log: noop, lookup: async () => ({ country: 'US', region: 'Florida', timezone: 'America/New_York' }) });
  try { assert.equal(await florida.verify({ key: 'px-fl' }, { state: 'VA', tz: 'America/New_York' }), false); } finally { florida.close(); }
  const noRegion = createExitGeo({ cfg, offline: false, log: noop, lookup: async () => ({ country: 'US', region: null, timezone: 'America/New_York' }) });
  try { assert.equal(await noRegion.verify({ key: 'px-nr' }, { state: 'VA', tz: 'America/New_York' }), true); } finally { noRegion.close(); }
});

test('page shells and challenges are not classified as SCHEMA_DRIFT', () => {
  assert.equal(classifyPageLoad({ status: 200, html: '<html data-cookbook-theme="light"><head></head></html>' }).code, 'PAGE_LOAD_INCOMPLETE');
  assert.equal(classifyPageLoad({ status: 403, html: '<html><body>datadome captcha-delivery</body></html>' }).code, 'CHALLENGE_BLOCKED');
  const big = '<html><body>' + 'x'.repeat(5000) + '<a>Write a review</a></body></html>';
  assert.equal(classifyPageLoad({ status: 200, html: big }).code, null);
});

test('listMyReviews parses the author profile and returns alias/encid pairs', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  adapter.cfg = { timeouts: { profileMs: 1000 } };
  adapter.log = { debug() {}, info() {}, warn() {}, error() {} };
  const paths = [];
  adapter._pool = () => ({
    request: async (o) => {
      paths.push(o.path);
      if (o.path === '/profile') return { status: 200, headers: {}, text: '<a href="/user_details?userid=USER-1">Reviews</a>' };
      return { status: 200, headers: {}, text: '<a href="/biz/biz-x?hrid=ENCID123456789012">review</a><a href="/biz/biz-y?hrid=ENCID098765432109">review2</a>' };
    },
  });
  const rows = await adapter.listMyReviews({ cookies: [], user_agent: 'ua' });
  assert.deepEqual(paths, ['/profile', '/user_details?userid=USER-1']);
  assert.deepEqual(rows, [
    { alias: 'biz-x', encid: 'ENCID123456789012' },
    { alias: 'biz-y', encid: 'ENCID098765432109' },
  ]);
});

test('_waitStable accepts an interactive document with a rendered body', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  const state = JSON.stringify({ url: 'https://www.yelp.com/biz/x', title: 'X - Yelp', status: 200, readyState: 'interactive', bytes: 250000, hasBody: true, bodyLen: 4200 });
  const B = { ev: async (lane, expr) => (/querySelector/.test(expr) ? true : state) };
  const t0 = Date.now();
  const last = await adapter._waitStable(B, {}, { timeoutMs: 5000, marker: 'h1' });
  assert.equal(last.readyState, 'interactive');
  assert.ok(Date.now() - t0 < 3000);
});

test('journey records the URL it was navigating to before a timeout', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  adapter.log = { debug() {}, info() {}, warn() {}, error() {} };
  adapter.cfg = { chrome: { cdpNavMs: 1500, dwellMinMs: 0, dwellMaxMs: 1, stepWaitMs: 1000 } };
  const B = { send: async () => { throw new Error('hard timeout after 20000ms'); }, ev: async () => null };
  const out = await adapter._browseJourney(B, { sid: 's' }, 's', { id: 'x', alias: 'biz-x', city: 'Norfolk' }, 1500);
  assert.equal(out.journey.ok, false);
  assert.match(out.journey.steps[0].url, /\/search\?find_desc=biz%20x/);
  assert.equal(out.journey.steps[0].readyState, 'navigate_failed');
});

test('a real DataDome interstitial is still a challenge', () => {
  const captcha = `<html><head><title>Access to this page has been denied</title></head><body><iframe src="https://geo.captcha-delivery.com/captcha/?initialCid=abc"></iframe></body></html>`;
  assert.equal(classifyPageLoad({ status: 200, html: captcha }).code, 'CHALLENGE_BLOCKED');
  assert.equal(classifyPageLoad({ status: 403, html: 'x'.repeat(60000) }).code, 'CHALLENGE_BLOCKED');
});

test('a visible dialog is captured for the submit attempt', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  const modal = { htmlClass: 'modal-visible__09f24__ZTVkY', dialogClass: 'modal__09f24__abc', text: 'Verify you are a human', buttons: ['Close'], iframes: ['https://geo.captcha-delivery.com/captcha/'], count: 1 };
  const out = await adapter._modalState({ ev: async () => JSON.stringify(modal) }, {});
  assert.equal(out.iframes.length, 1);
  assert.ok(/human/i.test(out.text));
  assert.equal(await adapter._modalState({ ev: async () => null }, {}), null);
});

test('_submitViaDom refuses to submit when the CTA is edit-only', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  const B = {
    ev: async (lane, expr) => (String(expr).includes('ctaKindOf') ? JSON.stringify({ found: true, kind: 'edit', text: 'Edit review', href: '/writeareview/biz/X' }) : null),
    send: async () => { throw new Error('must not click/submit'); },
  };
  const res = await adapter._submitViaDom(B, { sid: 's1' }, { id: 'x', alias: 'biz-x', rating: 5, comment: 'A real review body long enough to pass the guard.' }, 1000);
  assert.equal(res.ok, false);
  assert.equal(res.error, 'cta_edit_existing_review');
  assert.equal(res.ctaCandidate.kind, 'edit');
});

test('CANNOT_CREATE_REVIEW_UPDATE classifies as already without encid', () => {
  const a = Object.create(YelpAdapter.prototype);
  const body = JSON.stringify([{ data: { createReview: { code: 'CANNOT_CREATE_REVIEW_UPDATE' } } }]);
  const r = a._classify(200, body, false, JSON.parse(body));
  assert.equal(r.verdict, 'already');
  assert.equal(r.encid, null);
});

test('a widget without a rating label accepts the checked radio state', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  const sent = [];
  const B = {
    ev: async (lane, expr) => {
      const s = String(expr);
      if (s.includes('candidates')) return JSON.stringify({ matched: true, count: 5, ratingText: '', candidates: [{ tag: 'input', x: 364, y: 265, w: 32, h: 32, hitOk: true, hitSummary: 'INPUT.y-css' }] });
      if (s.includes('aria-checked')) return JSON.stringify({ checked: true, ariaChecked: '', ratingTextAfter: '' });
      return null;
    },
    send: async (m, p) => { if (m === 'Input.dispatchMouseEvent') sent.push(p); return { result: {} }; },
  };
  const out = await adapter._selectStar(B, { sid: 'S1' }, 4);
  assert.equal(out.selected, true);
  assert.equal(out.attempt.acceptedBy, 'checked');
  assert.equal(sent.length, 3);
});

test('a rolled-back star rating fails loud instead of clicking Post', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  const sent = [];
  const B = {
    ev: async (lane, expr) => {
      const s = String(expr);
      if (s.includes('candidates')) return JSON.stringify({ matched: true, count: 5, ratingText: 'Select your rating', candidates: [{ tag: 'label', x: 10, y: 10, w: 20, h: 20, hitSummary: 'x' }] });
      if (s.includes('aria-checked')) return JSON.stringify({ checked: false, ariaChecked: 'false', ratingTextAfter: 'Select your rating' });
      return null;
    },
    send: async (m, p) => { if (m === 'Input.dispatchMouseEvent') sent.push(p); return { result: {} }; },
  };
  const out = await adapter._selectStar(B, { sid: 'S1' }, 5);
  assert.equal(out.selected, false);
  assert.equal(out.attempt.retries, 1);
  assert.equal(sent.length, 6);
});

test('resource exit preserves the original error code', () => {
  const { decideExit } = require('../src/core/errors');
  const { selectResourceCode } = require('../src/cli/commands');
  const outcome = { errors: { SESSION_EXPIRED: 2 }, mutated: 1 };
  assert.equal(decideExit(outcome), 4);
  assert.equal(selectResourceCode(outcome.errors), 'SESSION_EXPIRED');
  assert.equal(selectResourceCode({ PINNED_PROXY_DEAD: 1, PROXY_EXHAUSTED: 2 }), 'PINNED_PROXY_DEAD');
  assert.equal(selectResourceCode({ AUTH_INVALID: 1 }), 'AUTH_INVALID');
  assert.equal(decideExit({ errors: { NEEDS_EMAIL: 1 } }), 4);
});

test('identity pin writes exactly the accounts row used by seed and execute', () => {
  const dir = tmpDir('pin-geo');
  const res = runCli(['identity', '--action', 'pin', '--email', 'pin@example.com', '--city', 'Seattle', '--proxy', '10.0.0.5:8080', '--age', '200', '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.data.account.city, 'Seattle');
  assert.equal(res.json.data.account.tz, 'America/Los_Angeles');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const row = b.getAccount('pin@example.com');
    assert.equal(row.city, 'Seattle');
    assert.equal(row.tz, 'America/Los_Angeles');
    assert.equal(row.sticky_proxy_id, '10.0.0.5:8080');
    assert.ok(row.profile_dir.includes('profiles'));
  } finally { b.close(); }
});

test('a metro change is refused as geo-jumping before any browser opens', () => {
  const dir = tmpDir('geo-jump');
  const cfg = loadConfig({ dataDir: dir });
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.upsertAccount({ email: 'geo@example.com', pass: 'p', state: 'valid', city: 'Chicago', tz: 'America/Chicago', stickyProxyId: '127.0.0.1:9001', metro: 'New York' });
    const engine = new ExecuteEngine({ cfg, bridge, adapter: { close() {} }, proxies: null, forensics: null, log: { debug() {}, info() {}, warn() {}, error() {} }, offline: true });
    assert.throws(() => engine._loadAccount({ account: 'geo@example.com' }), e => e.code === 'ACCOUNT_GEO_UNPINNED');
  } finally { bridge.close(); }
});

test('observer refuses the posting pool path and a missing observer pool', () => {
  const { Observer } = require('../src/engines/observer');
  const dir = tmpDir('observer-pool-guards');
  const pool = path.join(dir, 'posting.txt');
  fs.writeFileSync(pool, '127.0.0.1:9000\n');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    assert.throws(() => new Observer({ cfg: { proxiesFile: pool, observer: { proxyPoolPath: pool }, recon: {}, timeouts: {} }, bridge }), /must differ/);
    const o = new Observer({ cfg: { proxiesFile: pool, observer: { proxyPoolPath: path.join(dir, 'missing.txt') }, recon: {}, timeouts: {} }, bridge, adapter: { close() {} } });
    assert.throws(() => o.init(), /not found/);
  } finally { bridge.close(); }
});

test('a target with biz+city but no hours is not re-enriched', async () => {
  const { Observer } = require('../src/engines/observer');
  const dir = tmpDir('enrich-skip-hours');
  const cfg = loadConfig({ dataDir: dir });
  cfg.observer.proxyPoolPath = path.join(dir, 'observers.txt');
  fs.writeFileSync(cfg.observer.proxyPoolPath, '127.0.0.1:9000\n');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const noop = { debug() {}, info() {}, warn() {}, error() {} };
  try {
    bridge.upsertTarget({ alias: 'biz-hours', biz: 'BIZ', name: 'B', city: 'Norfolk', hoursJson: null });
    const obs = new Observer({ cfg, bridge, log: noop, adapter: {}, proxies: { all: () => [], pick: () => null } });
    let calls = 0;
    obs.enrichTarget = async alias => { calls++; return { alias }; };
    assert.deepEqual(await obs.enrichPending(10), []);
    assert.equal(calls, 0);
  } finally { bridge.close(); }
});

test('gateway proxies keep distinct full user identities for sticky pins', () => {
  const { parseProxies, ProxyPool, keyOf } = require('../src/state/proxies');
  const items = parseProxies('gateway-user-a:pass-a\ngateway-user-b:pass-b\n');
  assert.notEqual(items[0].key, items[1].key);
  assert.equal(new ProxyPool({ items }).byId(items[0].key).u, 'gateway-user-a');
  const parts = keyOf(items[0]).split('|');
  const legacy = `${parts[0]}|${parts[1]}|${parts[2].slice(0, 8)}`;
  assert.equal(new ProxyPool({ items }).byId(legacy).u, 'gateway-user-a');
});

// ---------- Windows/Chrome hygiene + graceful shutdown ----------

test('pruneProfileCache removes caches but never session state', () => {
  const { pruneProfileCache } = require('../src/ops/hygiene');
  const dir = tmpDir('profile-cache');
  for (const rel of ['Default/Cache', 'Default/Code Cache', 'Default/GPUCache', 'GrShaderCache', 'ShaderCache', 'Crashpad', 'Default/Network', 'Default/Local Storage', 'Default/IndexedDB', 'Default/Session Storage']) {
    fs.mkdirSync(path.join(dir, rel), { recursive: true });
  }
  for (const rel of ['Default/Cookies', 'Default/Preferences', 'Local State']) fs.writeFileSync(path.join(dir, rel), 'x');
  const removed = pruneProfileCache(dir);
  assert.ok(removed.includes('Default/Cache'));
  assert.ok(removed.includes('Default/GPUCache'));
  assert.equal(fs.existsSync(path.join(dir, 'Default/Cookies')), true);
  assert.equal(fs.existsSync(path.join(dir, 'Default/Network')), true);
  assert.equal(fs.existsSync(path.join(dir, 'Default/Local Storage')), true);
  assert.equal(fs.existsSync(path.join(dir, 'Default/IndexedDB')), true);
  assert.equal(fs.existsSync(path.join(dir, 'Default/Preferences')), true);
  assert.equal(fs.existsSync(path.join(dir, 'Local State')), true);
});

test('stale Singleton locks are removed before a launch; retention prunes old files only', () => {
  const { cleanStaleProfileLocks, pruneOldFiles } = require('../src/ops/hygiene');
  const dir = tmpDir('singleton');
  for (const f of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) fs.writeFileSync(path.join(dir, f), 'x');
  assert.deepEqual(cleanStaleProfileLocks(dir).sort(), ['SingletonCookie', 'SingletonLock', 'SingletonSocket']);
  assert.equal(fs.existsSync(path.join(dir, 'SingletonLock')), false);

  const logs = tmpDir('retention');
  const old = new Date(Date.now() - 20 * 86400e3);
  fs.writeFileSync(path.join(logs, 'events-2020-01-01.jsonl'), '{}');
  fs.writeFileSync(path.join(logs, 'events-2099-01-01.jsonl'), '{}');
  fs.utimesSync(path.join(logs, 'events-2020-01-01.jsonl'), old, old);
  const removed = pruneOldFiles(logs, { retainDays: 14, pattern: /^events-.*\.jsonl$/ });
  assert.deepEqual(removed, ['events-2020-01-01.jsonl']);
  assert.equal(fs.existsSync(path.join(logs, 'events-2099-01-01.jsonl')), true);
});

test('killProcessTree kills a live child process tree', async () => {
  const { killProcessTree } = require('../src/ops/hygiene');
  const { spawn } = require('child_process');
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { stdio: 'ignore', windowsHide: true });
  await sleep(250);
  assert.equal(killProcessTree(child.pid), true);
  await sleep(400);
  let alive = true;
  try { process.kill(child.pid, 0); } catch (e) { alive = false; }
  assert.equal(alive, false);
});

test('Runner SIGINT releases agent.lock, closes the browser, and leaves the item PENDING with mutated preserved', async () => {
  const dir = tmpDir('graceful-stop');
  pinAccount(dir); pinTarget(dir); const id = seedItem(dir);
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  cfg.action.maxAttempts = 100;
  cfg.action.retryBaseMs = 1;
  cfg.action.retryMaxMs = 1;
  let browserClosed = 0;
  let seenMutated = false;
  const browser = { chrome: { pid: 999999 }, close() { browserClosed++; } };
  const adapter = {
    openProfile: async () => ({ loggedIn: true, loginRequired: false, browser, session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua' } }),
    create: async (ctx, job) => {
      if (job.onPhase) await job.onPhase('submit');
      seenMutated = true;
      await sleep(150);
      throw new AppError(CODES.NETWORK_TIMEOUT, 'aborted');
    },
    close() {},
  };
  const runner = new Runner({ cfg, bridge, proxies: null, forensics: null, offline: true, log: { debug() {}, info() {}, warn() {}, error() {} }, adapterFactory: () => adapter });
  const p = runner.run({ limit: 1 });
  const until = Date.now() + 3000;
  while (!seenMutated && Date.now() < until) await sleep(20);
  assert.ok(fs.existsSync(cfg.lockFile), 'runner must hold agent.lock while running');
  runner._signalHandler();
  await p;
  const row = bridge.get(id);
  assert.equal(row.state, 'PENDING');
  assert.equal(row.mutated, 1);
  assert.ok(browserClosed >= 1);
  assert.equal(fs.existsSync(cfg.lockFile), false, 'SIGINT must release agent.lock');
  bridge.close();
});

// ---------- daemon / ops ----------

test('DaemonEngine claims and completes sequentially; kv pause stops before claim', async () => {
  const dir = tmpDir('daemon-engine');
  pinAccount(dir); pinTarget(dir);
  pinAccount(dir, 'user2@example.com');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  cfg.action.proxyCooldownMs = 0;
  cfg.timeouts.idlePollMs = 50;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.seedItems([
      { account: 'user1@example.com', target: 'biz-1', payload: { alias: 'biz-1', rating: 5, text: TEXT } },
      { account: 'user2@example.com', target: 'biz-2', payload: { alias: 'biz-2', rating: 5, text: TEXT + ' 2' } },
    ]);
    bridge.upsertTarget({ alias: 'biz-2', biz: 'BIZ-2', name: 'B2', city: 'San Francisco', hoursJson: HOURS, reviewCount: 200 });
    const engine = new DaemonEngine({ cfg, bridge, proxies: null, forensics: null, log: { debug() {}, info() {}, warn() {}, error() {} }, offline: true, adapterFactory: () => ({ close() {} }) });
    // Override the engine's adapter with the mock so the job can complete.
    engine._ensureEngine = () => {
      if (!engine.engine) {
        const { MockAdapter } = require('../src/adapters/mock');
        engine.adapter = new MockAdapter({ cfg, log: engine.log });
        engine.engine = new ExecuteEngine({ cfg, bridge, adapter: engine.adapter, proxies: null, forensics: null, log: engine.log, offline: true });
      }
      return engine.engine;
    };
    bridge.setPaused(true, 'test');
    assert.equal(await engine.step(), null);
    assert.equal(bridge.stats().byState.PENDING, 2);
    bridge.setPaused(false);
    const first = await engine.step();
    assert.equal(first.res.state, 'DONE');
    const second = await engine.step();
    assert.equal(second.res.state, 'DONE', `code=${second.res.code}`);
    assert.equal(bridge.stats().byState.DONE, 2);
  } finally { bridge.close(); }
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
  } finally { d.lock.release(); }
});

test('atomic config reload rejects an invalid file and keeps old config', () => {
  const dir = tmpDir('reload');
  const file = path.join(dir, 'config.yaml');
  fs.writeFileSync(file, 'agent:\n  offline: false\nrunner:\n  intervalSec: 60\n');
  const before = loadConfig({ dataDir: dir, configPath: file });
  const d = new AgentDaemon({ cfg: before, ops: { configPath: file, runner: { intervalSec: 60 }, telemetry: { intervalSec: 60 }, dataDir: dir } });
  d.lastConfigMtime = 0;
  fs.writeFileSync(file, 'runner: [broken yaml');
  assert.equal(d._reloadConfig(), false);
  assert.equal(d.ops.runner.intervalSec, 60);
});

test('control plane exposes only GET /health', async () => {
  const { startControl } = require('../src/ops/control');
  const dir = tmpDir('control');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  let control = null;
  try {
    control = await startControl({ cfg: { daemon: { port: 0 } }, engine: { paused: false }, bridge, log: { info() {}, warn() {}, error() {}, debug() {} }, token: '', port: 0 });
    const base = 'http://127.0.0.1:' + control.port;
    const health = await fetch(base + '/health');
    assert.equal(health.status, 200);
    const body = await health.json();
    assert.equal(body.ok, true);
    assert.equal(body.paused, false);
    assert.ok(body.queueCounts && typeof body.queueCounts === 'object');
    for (const p of ['/status', '/metrics', '/pause', '/resume']) assert.equal((await fetch(base + p)).status, 404);
    assert.equal((await fetch(base + '/health', { method: 'POST' })).status, 405);
  } finally {
    if (control) await control.close();
    bridge.close();
  }
});

test('a stale runner.pid is removed, a live one is kept', () => {
  const { cleanStalePidFile, pidAlive } = require('../src/ops/daemon');
  const dir = tmpDir('pid-clean');
  const file = path.join(dir, 'runner.pid');
  fs.writeFileSync(file, JSON.stringify({ pid: 999999, role: 'daemon' }));
  assert.equal(cleanStalePidFile({ pidFile: file }).removed, true);
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, role: 'daemon' }));
  assert.equal(cleanStalePidFile({ pidFile: file }).removed, false);
  assert.equal(pidAlive(999999), false);
});

// ---------- P0 regression: seed account preservation ----------

test('seed never blanks real account history (P0)', () => {
  const dir = tmpDir('seed-preserve');
  pinAccount(dir, 'keep@example.com', { reviewCount: 7, ageDays: 400, hiddenRate: 0.12 });
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    b.db.prepare('UPDATE accounts SET last_review_at=?, last_login_at=?, last_ip=?, session_json=? WHERE email=?')
      .run(1111, 2222, '9.9.9.9', JSON.stringify({ cookies: [{ name: 'zss', value: 'x' }], ua: 'ua' }), 'keep@example.com');
    b.upsertTarget({ alias: 'biz-1', biz: 'BIZ-1', name: 'Biz', city: 'San Francisco', hoursJson: HOURS, reviewCount: 200 });
  } finally { b.close(); }
  const accounts = path.join(dir, 'accounts.txt');
  const targets = path.join(dir, 'targets.txt');
  fs.writeFileSync(accounts, 'keep@example.com:pass1\n');
  fs.writeFileSync(targets, `biz-1|1|5|${TEXT}\n`);
  const res = runCli(['seed', '--accounts', accounts, '--targets', targets, '--no-legacy', '--no-auto-enrich', '--limit', '1', '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const chk = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const acc = chk.getAccount('keep@example.com');
    assert.equal(acc.review_count, 7);
    assert.equal(acc.last_review_at, 1111);
    assert.equal(acc.last_login_at, 2222);
    assert.equal(acc.last_ip, '9.9.9.9');
    assert.equal(acc.session.cookies[0].name, 'zss');
    assert.equal(acc.age_days, 400);
    assert.equal(acc.hidden_rate, 0.12);
  } finally { chk.close(); }
});

// ---------- P0 regression: observer lifecycle ----------

test('cmdObserve closes the pool only after awaited work settles (P0)', async () => {
  const { cmdObserve } = require('../src/cli/planCommands');
  const { Observer } = require('../src/engines/observer');
  const dir = tmpDir('observe-order');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const order = [];
  const origEnrich = Observer.prototype.enrichPending;
  const origClose = Observer.prototype.close;
  try {
    Observer.prototype.enrichPending = async () => { await sleep(80); order.push('enrich'); return []; };
    Observer.prototype.close = function () { order.push('close'); };
    const ctx = {
      cfg: loadConfig({ dataDir: dir }),
      bridge,
      log: { info() {}, warn() {}, error() {}, debug() {} },
      args: { flags: { enrich: true, limit: 2 } },
    };
    const out = await cmdObserve(ctx);
    assert.equal(out.ok, true);
    assert.deepEqual(order, ['enrich', 'close']);
  } finally {
    Observer.prototype.enrichPending = origEnrich;
    Observer.prototype.close = origClose;
    bridge.close();
  }
});

// ---------- P0 regression: second review for an alias that already has DONE ----------

test('post schedules a second account when the alias already has a DONE review (P0)', () => {
  const dir = tmpDir('post-second');
  pinAccount(dir, 'first@example.com');
  pinAccount(dir, 'second@example.com');
  pinTarget(dir, 'biz-1');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    b.seedItems([{ account: 'first@example.com', target: 'biz-1', payload: { alias: 'biz-1', rating: 5, text: TEXT + ' first visit' } }]);
    const id = b.db.prepare('SELECT id FROM items WHERE account=? AND target=?').get('first@example.com', 'biz-1').id;
    b.claim({ id });
    b.complete(id, { verdict: 'created', encid: 'ENCID1' });
  } finally { b.close(); }
  const accounts = path.join(dir, 'accounts.txt');
  fs.writeFileSync(accounts, 'first@example.com:pass1\nsecond@example.com:pass1\n');
  const res = runCli(['post', '--alias', 'biz-1', '--rating', '5', '--text', TEXT + ' second visit', '--accounts', accounts, '--no-auto-enrich', '--no-legacy', '--offline', '--rate', '20', '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.data.done, 1, res.stdout);
  const chk = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const rows = chk.db.prepare("SELECT account, state FROM items WHERE target='biz-1' ORDER BY account").all();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].account, 'first@example.com');
    assert.equal(rows[0].state, 'DONE');
    assert.equal(rows[1].account, 'second@example.com');
    assert.equal(rows[1].state, 'DONE');
  } finally { chk.close(); }
});

test('post never reports a stale DONE row for another account as success (P0)', () => {
  const dir = tmpDir('post-stale');
  pinAccount(dir, 'first@example.com');
  pinTarget(dir, 'biz-1');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    b.seedItems([{ account: 'first@example.com', target: 'biz-1', payload: { alias: 'biz-1', rating: 5, text: TEXT } }]);
    const id = b.db.prepare("SELECT id FROM items WHERE target='biz-1'").get().id;
    b.claim({ id });
    b.complete(id, { verdict: 'created', encid: 'ENCID1' });
  } finally { b.close(); }
  const accounts = path.join(dir, 'accounts.txt');
  // Only a brand-new account with no pinned geo: seeding cannot pair it.
  fs.writeFileSync(accounts, 'fresh@example.com:pass1\n');
  const res = runCli(['post', '--alias', 'biz-1', '--rating', '5', '--text', TEXT + ' new', '--accounts', accounts, '--no-auto-enrich', '--no-legacy', '--offline', '--rate', '20', '--data', dir, '--json']);
  assert.notEqual(res.json && res.json.summary && res.json.summary.state, 'DONE', res.stdout);
  assert.equal(res.json.ok, false, res.stdout);
});

// ---------- P0 regression: adapter forwards biz + resolveVisit ----------

test('YelpAdapter.create forwards biz and resolveVisit into _createInBrowser (P0)', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  adapter.cfg = {
    adapters: { actionTransport: 'browser', reviewOrigin: 'biz-details-war-button' },
    recon: { defaultTz: 'America/Los_Angeles' },
    timeouts: { browserCreateMs: 5000 },
  };
  adapter.log = { debug() {}, info() {}, warn() {}, error() {} };
  adapter.browserSem = { use: fn => fn() };
  let captured = null;
  adapter._createInBrowser = async (ctx, input) => {
    captured = input;
    return { status: 200, verdict: 'created', encid: 'ENCID1', shape: {} };
  };
  const resolveVisit = () => 1234567890;
  const out = await adapter.create({}, {
    biz: 'BIZ-XYZ', text: TEXT, rating: 5, alias: 'biz-1', id: 'item-1',
    ts: 111, timeVisited: 222, resolveVisit,
  });
  assert.equal(out.verdict, 'created');
  assert.equal(captured.biz, 'BIZ-XYZ');
  assert.equal(captured.resolveVisit, resolveVisit);
  assert.equal(captured.timeVisited, 222, 'sampled timeVisited must not be clamped');
});

// ---------- P0 regression: every Input.insertText carries the session id ----------

test('every Input.insertText in _submitViaDom is sent with the lane session id (P0)', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  adapter._recoverReviewUrl = async () => false;
  adapter._selectStar = async () => ({ matched: true, selected: true, attempt: null });
  const inserts = [];
  let typed = false;
  const want = 'A review body that is long enough to pass every length guard.';
  const B = {
    ev: async (lane, expr) => {
      const s = String(expr);
      if (s.includes('ctaKindOf')) return JSON.stringify({ found: true, kind: 'write', text: 'Write a review', href: '/writeareview/biz/x' });
      if (s.includes('__agentCta')) return 'clicked';
      if (s.includes('document.readyState')) return 'complete';
      if (s.includes('el.value !== undefined')) { if (typed) return want; return ''; }
      if (s.includes('contenteditable') && s.includes('textarea')) return JSON.stringify({ t: true, c: true });
      if (s.includes('el.focus();') && s.includes('return true')) return true;
      if (s.includes('data-testid="post-button"')) return JSON.stringify({ found: false });
      return null;
    },
    send: async (method, params, sid) => {
      if (method === 'Input.insertText') { inserts.push({ params, sid }); typed = true; }
      return { result: {} };
    },
  };
  const res = await adapter._submitViaDom(B, { sid: 'S-LANE' }, { id: 'x', alias: 'biz-x', rating: 5, comment: want }, 1000);
  assert.equal(res.ok, false);
  assert.equal(res.error, 'submit_missing_or_disabled');
  assert.ok(inserts.length >= 2, 'chunked typing must have happened');
  assert.ok(inserts.every(i => i.sid === 'S-LANE'), 'every insert must carry the session id');
});

// ---------- Phu luc P0: one-shot post ignores the legacy queue ----------

test('post only seeds the requested alias and never mixes in the legacy queue (P0)', () => {
  const dir = tmpDir('post-legacy');
  const files = fixture(dir);
  pinTarget(dir, 'biz-legacy');
  const legacy = path.join(dir, 'legacy');
  fs.mkdirSync(legacy, { recursive: true });
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(legacy, 'state.db'));
  try {
    db.exec('CREATE TABLE records (id INTEGER PRIMARY KEY AUTOINCREMENT, store TEXT, json TEXT)');
    db.prepare('INSERT INTO records(store,json) VALUES(?,?)').run('queue', JSON.stringify({
      alias: 'biz-legacy', need: 1, rating: 5, texts: [{ text: TEXT + ' legacy text', rating: 5 }],
    }));
  } finally { db.close(); }
  const res = runCli(
    ['post', '--alias', 'biz-1', '--rating', '5', '--text', TEXT, '--accounts', files.accounts, '--no-auto-enrich', '--offline', '--rate', '20', '--data', dir, '--json'],
    { env: { YAR_DATA: legacy } },
  );
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const chk = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    assert.equal(chk.db.prepare("SELECT COUNT(*) n FROM items WHERE target='biz-legacy'").get().n, 0, 'legacy target must not be seeded');
    assert.equal(chk.db.prepare("SELECT COUNT(*) n FROM items WHERE target='biz-1'").get().n, 1);
  } finally { chk.close(); }
});

// ---------- Phu luc P0: identity import keeps hiddenRate for new accounts ----------
test('identity import applies hiddenRate/reviews for a brand-new account (P0)', () => {
  const { cmdIdentity } = require('../src/cli/planCommands');
  const dir = tmpDir('identity-new');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const cfg = loadConfig({ dataDir: dir });
    const csv = path.join(dir, 'ids.csv');
    fs.writeFileSync(csv, 'email,city,proxy,ageDays,reviews,hiddenRate,social\nnew@example.com,San Francisco,127.0.0.1:9000,400,12,0.25,\n');
    const ctx = { cfg, bridge, log: { info() {}, warn() {}, debug() {} }, args: { flags: { action: 'import', email: csv } } };
    const out = cmdIdentity(ctx);
    assert.equal(out.ok, true);
    const acc = bridge.getAccount('new@example.com');
    assert.equal(acc.hidden_rate, 0.25);
    assert.equal(acc.review_count, 12);
    assert.equal(acc.age_days, 400);
  } finally { bridge.close(); }
});

// ---------- P1 regression: redaction never leaks secret fragments ----------

test('redactDeep masks a long secret completely and keeps ISO timestamps (P1)', () => {
  assert.equal(maskScalar('abcdefghijklmnopqrstuvwx'), '***');
  assert.equal(redactDeep({ password: 'abcdefghijklmnopqrstuvwx' }).password, '***');
  const stamp = '2026-12-11T13:29:40.123Z';
  const out = redactText(`at ${stamp} login for user@example.com:s3cretPass`);
  assert.ok(out.includes(stamp), out);
  assert.ok(!out.includes('s3cretPass'), out);
  assert.ok(!out.includes('user@example.com:s3cretPass'), out);
  const proxied = redactText('proxy alice:hunter2 applied');
  assert.ok(!proxied.includes('hunter2'), proxied);
});

// ---------- P1 regression: zero-write read-only commands ----------

test('status/health on a pristine v1 dir create no files and keep the DB byte-identical (P1)', () => {
  const crypto = require('crypto');
  const dir = tmpDir('zero-write');
  const file = path.join(dir, 'bridge.db');
  const b = new Bridge(file, {});
  try {
    b.seedItems([{ account: 'z@example.com', target: 'biz-z', payload: { text: TEXT } }]);
    // Simulate a v1 row that v2 would call PENDING.
    b.db.prepare("UPDATE items SET state='NEW', next_run_at=0").run();
    b.db.prepare('PRAGMA user_version=6').run();
  } finally { b.close(); }
  const hash = () => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const listing = () => {
    const out = [];
    const walk = d => {
      for (const name of fs.readdirSync(d)) {
        const p = path.join(d, name);
        out.push(path.relative(dir, p));
        if (fs.statSync(p).isDirectory()) walk(p);
      }
    };
    walk(dir);
    return out.sort();
  };
  const beforeHash = hash();
  const beforeFiles = listing();
  const st = runCli(['status', '--data', dir, '--json']);
  const he = runCli(['health', '--data', dir, '--json']);
  assert.equal(st.status, 0, st.stdout + st.stderr);
  assert.equal(he.status, 0, he.stdout + he.stderr);
  assert.equal(st.json.data.ready.pending, 1, 'v1 NEW rows count as ready');
  assert.deepEqual(listing(), beforeFiles, 'no new files/dirs');
  assert.equal(hash(), beforeHash, 'DB must not change');
});

// ---------- P1 regression: claim(id) keeps the per-account RUNNING guard ----------

test('claim by explicit id still refuses a second RUNNING item for the same account (P1)', () => {
  const dir = tmpDir('claim-id-guard');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    b.seedItems([
      { account: 'same@example.com', target: 'biz-1', payload: { text: TEXT } },
      { account: 'same@example.com', target: 'biz-2', payload: { text: TEXT + ' two' } },
      { account: 'other@example.com', target: 'biz-3', payload: { text: TEXT + ' three' } },
    ]);
    const id1 = b.db.prepare("SELECT id FROM items WHERE target='biz-1'").get().id;
    const id2 = b.db.prepare("SELECT id FROM items WHERE target='biz-2'").get().id;
    const id3 = b.db.prepare("SELECT id FROM items WHERE target='biz-3'").get().id;
    assert.ok(b.claim({ id: id1 }));
    assert.equal(b.claim({ id: id2 }), null, 'same account already runs');
    assert.ok(b.claim({ id: id3 }), 'another account may still be claimed');
  } finally { b.close(); }
});

// ---------- P1 regression: autoEnrich issues one batched call ----------

test('Seeder.autoEnrich batches every missing alias into one enrichMany call (P1)', async () => {
  const { Seeder } = require('../src/state/seed');
  const dir = tmpDir('autoenrich-batch');
  const cfg = loadConfig({ dataDir: dir });
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  let calls = 0;
  let seen = null;
  const observer = {
    enrichMany: async (aliases) => {
      calls++;
      seen = aliases.slice();
      return aliases.map(a => ({ alias: a, complete: true, city: 'Norfolk', source: 'stub' }));
    },
  };
  try {
    const seeder = new Seeder({ cfg, bridge, observer, log: { info() {}, warn() {}, debug() {} } });
    const out = await seeder.autoEnrich({ aliases: ['biz-a', 'biz-b', 'biz-c'] });
    assert.equal(calls, 1);
    assert.deepEqual(seen.sort(), ['biz-a', 'biz-b', 'biz-c']);
    assert.equal(out.checked, 3);
    assert.equal(out.enriched, 3);
  } finally { bridge.close(); }
});

// ---------- P1 regression: Runner honours action.ratePerSec by default ----------

test('Runner uses action.ratePerSec when --rate is not passed (P1)', async () => {
  const dir = tmpDir('runner-rate');
  pinAccount(dir); pinTarget(dir); seedItem(dir);
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  cfg.action.ratePerSec = 10; // 100ms between jobs
  const adapter = profileAdapter();
  const runner = new Runner({ cfg, bridge, proxies: null, forensics: null, offline: true, log: { debug() {}, info() {}, warn() {}, error() {} }, adapterFactory: () => adapter });
  try {
    const t0 = Date.now();
    const out = await runner.run({ limit: 1, lock: false });
    const ms = Date.now() - t0;
    assert.equal(out.done, 1);
    assert.ok(ms >= 80, `expected the configured pacing delay, got ${ms}ms`);
  } finally { bridge.close(); }
});

// ---------- P1 regression: execute closes a Chrome opened before login failed ----------

test('a failed login still closes the Chrome opened by openProfile (P1)', async () => {
  const dir = tmpDir('login-close');
  pinAccount(dir); pinTarget(dir); seedItem(dir);
  const browser = fakeBrowser();
  const adapter = {
    openProfile: async () => ({ loggedIn: false, loginRequired: true, browser, session: null }),
    login: async () => { throw new AppError(CODES.NETWORK_TIMEOUT, 'login timeout'); },
    create: async () => { throw new Error('must not create'); },
    close() {},
  };
  const { res } = await runJobWith(dir, adapter);
  assert.equal(res.state, 'PENDING');
  assert.equal(browser.closed, true, 'the opened browser must be closed in finally');
});

// ---------- P1 regression: enrichment never downgrades a real review_count ----------

test('observer enrichMany keeps the existing review_count when the feed omits it (P1)', async () => {
  const { Observer } = require('../src/engines/observer');
  const dir = tmpDir('observer-count');
  const posting = path.join(dir, 'posting.txt');
  const observing = path.join(dir, 'observer.txt');
  fs.writeFileSync(posting, '127.0.0.1:9000\n');
  fs.writeFileSync(observing, '127.0.0.1:9100\n');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const adapter = {
    _gqlBatch: async (ctx, ops) => ({
      json: ops.map(op => op.operationName === 'NotRecommendedReviewsPageData'
        ? { data: { businessByEncidOrAlias: { encid: 'BIZ-K', name: 'K' } } }
        : { data: { business: { city: 'Norfolk', reviewCount: undefined } } }),
    }),
    close() {},
  };
  const proxies = { all: () => [{ host: '127.0.0.1', port: 9100 }], pick: () => ({ host: '127.0.0.1', port: 9100, kind: 'http', key: 'k' }) };
  const cfg = { proxiesFile: posting, observer: { proxyPoolPath: observing, cohortsDays: [1] }, recon: { proxyTtlSec: 60 }, timeouts: { resolveMs: 1000 } };
  const oldKey = process.env.YELP_FUSION_API_KEY;
  delete process.env.YELP_FUSION_API_KEY;
  try {
    bridge.upsertTarget({ alias: 'biz-keep', biz: null, city: null, reviewCount: 55 });
    const o = new Observer({ cfg, bridge, adapter, proxies });
    await o.enrichMany(['biz-keep']);
    assert.equal(bridge.getTarget('biz-keep').review_count, 55, 'COALESCE must keep the old count');
    assert.equal(bridge.getTarget('biz-keep').city, 'Norfolk');
  } finally {
    if (oldKey === undefined) delete process.env.YELP_FUSION_API_KEY; else process.env.YELP_FUSION_API_KEY = oldKey;
    bridge.close();
  }
});

// ---------- P1 regression: relay never sends plaintext HTTP from the VPS IP ----------

test('relay returns 502 for plain http when a proxy is pinned (P1)', async () => {
  const { relay } = require('../src/browser/loginfarm');
  const live = new Set();
  const server = relay({ px: { host: '127.0.0.1', port: 9999 } }, live);
  await new Promise((res, rej) => { server.once('error', rej); server.listen(0, '127.0.0.1', res); });
  const port = server.address().port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/anything`);
    assert.equal(res.status, 502);
    await res.text();
  } finally {
    await new Promise(r => server.close(r));
  }
});




// ---------- P2 cleanup: one kill path, one profile policy, no legacy tunnel ----------

test('the legacy browser tunnel is deleted and only hygiene owns the process kill (P2)', () => {
  assert.equal(fs.existsSync(path.join(ROOT, 'agent', 'src', 'browser', 'tunnel')), false);
  const files = [];
  const walk = d => {
    for (const name of fs.readdirSync(d)) {
      const p = path.join(d, name);
      if (fs.statSync(p).isDirectory()) walk(p);
      else if (/\.js$/.test(name)) files.push(p);
    }
  };
  walk(path.join(ROOT, 'agent', 'src'));
  const hits = files.filter(f => /taskkill/.test(fs.readFileSync(f, 'utf8')) && !/comment|kill process tree|process-kill/i.test(f));
  assert.deepEqual(hits.map(f => path.relative(ROOT, f)), [path.join('agent', 'src', 'ops', 'hygiene.js')]);
});

test('requiring browser/loginfarm has no filesystem side effect (P2)', () => {
  const target = path.join(ROOT, 'agent', 'src', 'browser', 'data');
  if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
  delete require.cache[require.resolve('../src/browser/loginfarm')];
  require('../src/browser/loginfarm');
  assert.equal(fs.existsSync(target), false, 'require must not create browser/data');
});

test('ProfilePolicy keeps persistent session state and deletes only throwaway dirs (P2)', async () => {
  const hygiene = require('../src/ops/hygiene');
  assert.equal(hygiene.isThrowawayProfile('/x/yfarm-1'), true);
  assert.equal(hygiene.isThrowawayProfile('/x/agent-chrome-1'), true);
  assert.equal(hygiene.isThrowawayProfile('/x/profiles/abc123'), false);

  const root = tmpDir('profile-policy');
  const persistent = path.join(root, 'abc123');
  fs.mkdirSync(path.join(persistent, 'Default', 'Cache'), { recursive: true });
  fs.mkdirSync(path.join(persistent, 'Default', 'Local Storage'), { recursive: true });
  fs.writeFileSync(path.join(persistent, 'Default', 'Cookies'), 'x');
  const kept = await hygiene.cleanupProfileAfterClose(persistent, { persistent: true });
  assert.equal(kept.deleted, false);
  assert.equal(fs.existsSync(path.join(persistent, 'Default', 'Cache')), false);
  assert.equal(fs.existsSync(path.join(persistent, 'Default', 'Cookies')), true);
  assert.equal(fs.existsSync(path.join(persistent, 'Default', 'Local Storage')), true);

  const farm = path.join(root, 'yfarm-test-2');
  fs.mkdirSync(farm, { recursive: true });
  fs.writeFileSync(path.join(farm, 'SingletonLock'), 'x');
  assert.deepEqual(hygiene.prepareProfileLaunch(farm), ['SingletonLock']);
  const gone = await hygiene.cleanupProfileAfterClose(farm, { persistent: false, retries: 2, delayMs: 20 });
  assert.equal(gone.deleted, true);
  assert.equal(fs.existsSync(farm), false);
});

test('yelp wire format and DOM helpers live in their own modules (P2)', () => {
  const gql = require('../src/adapters/yelp/gql');
  const dom = require('../src/adapters/yelp/dom');
  const yelp = require('../src/adapters/yelp');
  assert.equal(typeof gql.createReviewEntry, 'function');
  assert.equal(typeof gql.parseProfile, 'function');
  assert.equal(typeof dom.classifyPageLoad, 'function');
  assert.equal(typeof dom.timeVisitedFor, 'function');
  assert.equal(yelp.parseProfile, gql.parseProfile);
  assert.equal(yelp.classifyPageLoad, dom.classifyPageLoad);
  assert.equal(yelp.createReviewEntry, gql.createReviewEntry);
});
