'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');

const { Bridge, TRANSITIONS } = require('../src/bridge');
const { CircuitBreaker } = require('../src/breaker');
const { validateCreate, validateRecon, validateSession } = require('../src/schema');
const { SessionContext, proxyToUrl, parseProxyUrl } = require('../src/session');
const { ActionWorker } = require('../src/action');
const { ReconWorker } = require('../src/recon');
const { Orchestrator } = require('../src/orchestrator');
const { Forensics, redactText } = require('../src/forensics');
const { CODES, PipelineError } = require('../src/errors');
const { now } = require('../src/util');

function tmpdir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'stage-test-')); }
function bridgeAt(dir) { return new Bridge(path.join(dir, 'bridge.db'), { leaseReconMs: 60000, leaseActionMs: 60000 }); }

function seedOne(b, acc = 'a@x.com', target = 'biz-x') {
  b.seed([{ account: acc, target, payload: { alias: target, biz: 'BIZ', rating: 5, text: 'A solid neighborhood place with quick service.' } }]);
  return b.byAccountTarget(acc, target);
}

function passingSession(ttl = 600000) {
  return new SessionContext({
    proxy_url: 'http://u:p@127.0.0.1:7777', user_agent: 'UA',
    cookies: [{ name: 'zss', value: 'abc', domain: '.yelp.com', path: '/' }],
    created_at: now(), expires_at: now() + ttl, ip: '1.2.3.4',
  }).toJSON();
}

function fakeCfg(over = {}) {
  return {
    bridge: { leaseReconMs: 60000, leaseActionMs: 60000, sweepMs: 100, busyTimeoutMs: 1000 },
    recon: { concurrency: 2, maxAttempts: 3, profileTimeoutMs: 1000, loginTimeoutMs: 1000, loginConcurrency: 1, lanes: 1, proxyTtlSec: 60, sessionTtlMs: 600000 },
    action: { concurrency: 1, ratePerSec: 10, maxAttempts: 4, createTimeoutMs: 1000, precheckTimeoutMs: 1000, retryBaseMs: 10, retryMaxMs: 100 },
    breaker: { window: 10, minSamples: 4, errorRate: 0.5, baseMs: 50, maxMs: 200 },
    worker: { recycleAfter: 5, idlePollMs: 50, idleExitMs: 300 },
    legacy: { syncReview: false },
    snapshot: { dir: path.join(tmpdir(), 'snap'), maxBytes: 10000 },
    ...over,
  };
}

test('bridge: exclusive claim, transition, lease sweep', () => {
  const dir = tmpdir(); const b = bridgeAt(dir);
  const it = seedOne(b);
  assert.equal(it.state, 'NEW');
  const c1 = b.claim('recon', 'w1');
  assert.equal(c1.state, 'RECON_LOCKED');
  assert.equal(c1.lease_owner, 'w1');
  assert.equal(b.claim('recon', 'w2'), null); // đã bị lease
  b.passRecon(c1.id, { session: passingSession(), facts: { ok: true } });
  const c2 = b.claim('action', 'w1');
  assert.equal(c2.state, 'ACTION_LOCKED');
  b.completeAction(c2.id, { verdict: 'created', encid: 'E1' });
  const done = b.get(c1.id);
  assert.equal(done.state, 'ACTION_DONE');
  assert.equal(done.result.encid, 'E1');
  // Lease expiry -> sweeper trả về đúng hàng đợi
  const it2 = seedOne(b, 'b@x.com', 'biz-y');
  b.claim('recon', 'dead-worker');
  b.db.prepare('UPDATE items SET lease_until=? WHERE id=?').run(now() - 10, it2.id);
  const n = b.sweep();
  assert.ok(n >= 1);
  assert.equal(b.get(it2.id).state, 'NEW');
  assert.equal(b.get(it2.id).error_code, 'LEASE_EXPIRED');
  b.close();
});

test('bridge: invalid transition throws and does not corrupt state', () => {
  const dir = tmpdir(); const b = bridgeAt(dir);
  const it = seedOne(b);
  assert.throws(() => b.completeAction(it.id, { verdict: 'created' }), /transition/);
  assert.equal(b.get(it.id).state, 'NEW');
  b.close();
});

test('state machine table is acyclic for normal flow', () => {
  assert.deepEqual(TRANSITIONS.NEW, ['RECON_LOCKED']);
  assert.ok(TRANSITIONS.RECON_LOCKED.includes('RECON_PASSED'));
  assert.ok(TRANSITIONS.RECON_PASSED.includes('ACTION_LOCKED'));
  assert.ok(TRANSITIONS.ACTION_LOCKED.includes('ACTION_DONE'));
});

test('circuit breaker opens on error window and half-opens', () => {
  const br = new CircuitBreaker('t', { window: 5, minSamples: 4, errorRate: 0.25, baseMs: 20, maxMs: 50 });
  for (let i = 0; i < 4; i++) br.record(false, 'NETWORK_TIMEOUT');
  assert.equal(br.state, 'OPEN');
  assert.equal(br.allow(), false);
  br.openUntil = now() - 1;
  assert.equal(br.allow(), true);
  assert.equal(br.state, 'HALF_OPEN');
  br.record(true, 'OK');
  assert.equal(br.state, 'CLOSED');
});

test('schema: rejects junk before it reaches action', () => {
  assert.equal(validateSession({}).ok, false);
  assert.equal(validateRecon({ alias: 'x', biz: 'B', rating: 5, text: 'short', session: {} }).ok, false);
  assert.equal(validateCreate({ status: 200, code: null, encid: null, verdict: 'created', shape: {} }).ok, true);
  assert.equal(validateCreate({ status: '200', verdict: 'weird', shape: null }).ok, false);
});

test('session context: proxy affinity round-trip + expiry', () => {
  const px = { host: 'h.example', port: 8080, u: 'us er', p: 'p@ss', kind: 'http' };
  const url = proxyToUrl(px);
  const back = parseProxyUrl(url);
  assert.equal(back.host, 'h.example');
  assert.equal(back.port, 8080);
  assert.equal(back.u, 'us er');
  assert.equal(back.p, 'p@ss');
  const s = new SessionContext({ proxy_url: url, user_agent: 'UA', cookies: [{ name: 'zss', value: 'x', domain: '.yelp.com', path: '/' }], expires_at: now() - 1 });
  assert.equal(s.expired(), true);
});

test('action: created -> ACTION_DONE + result persisted atomically', async () => {
  const dir = tmpdir(); const b = bridgeAt(dir);
  const it = seedOne(b);
  b.claim('recon', 'r'); b.passRecon(it.id, { session: passingSession(), facts: { alias: 'biz-x', biz: 'BIZ', rating: 5, text: 'A solid neighborhood place with quick service.' } });
  const w = new ActionWorker({
    bridge: b, cfg: fakeCfg(), forensics: new Forensics(path.join(dir, 'snap')),
    log: () => {},
    deps: {
      precheck: async () => ({ done: false }),
      create: async () => ({ status: 200, code: 'OK', encid: 'REV1', verdict: 'created', shape: { keys: ['data'] }, msg: '' }),
      syncLegacy: () => {},
    },
  });
  const r = await w.tick('a1');
  assert.equal(r.state, 'ACTION_DONE');
  assert.equal(b.get(it.id).state, 'ACTION_DONE');
  assert.equal(b.get(it.id).result.encid, 'REV1');
  b.close();
});

test('action: precheck already -> no mutation, idempotent', async () => {
  const dir = tmpdir(); const b = bridgeAt(dir);
  const it = seedOne(b);
  b.claim('recon', 'r'); b.passRecon(it.id, { session: passingSession(), facts: { alias: 'biz-x', biz: 'BIZ', rating: 5, text: 'A solid neighborhood place with quick service.' } });
  let called = 0;
  const w = new ActionWorker({
    bridge: b, cfg: fakeCfg(), forensics: new Forensics(path.join(dir, 'snap')), log: () => {},
    deps: {
      precheck: async () => ({ done: true, encid: 'OLD' }),
      create: async () => { called++; return {}; },
      syncLegacy: () => {},
    },
  });
  const r = await w.tick('a1');
  assert.equal(r.state, 'ACTION_DONE');
  assert.equal(called, 0);
  assert.equal(b.get(it.id).result.verdict, 'already');
  b.close();
});

test('action: needs_email -> QUARANTINE, network -> ACTION_RETRY', async () => {
  const dir = tmpdir(); const b = bridgeAt(dir);
  const mk = async (verdict, err) => {
    const it = seedOne(b, `${verdict}@x.com`, 'biz-' + verdict);
    b.claim('recon', 'r');
    b.passRecon(it.id, { session: passingSession(), facts: { alias: 'biz-' + verdict, biz: 'B', rating: 5, text: 'A solid neighborhood place with quick service.' } });
    const w = new ActionWorker({
      bridge: b, cfg: fakeCfg(), forensics: new Forensics(path.join(dir, 'snap')), log: () => {},
      deps: {
        precheck: async () => ({ done: false }),
        create: async () => { if (err) throw err; return { status: 200, code: 'UNCONFIRMED', encid: null, verdict, shape: {}, msg: '' }; },
        syncLegacy: () => {},
      },
    });
    return { it, r: await w.tick('a1') };
  };
  const a = await mk('needs_email');
  assert.equal(a.r.state, 'QUARANTINE');
  assert.equal(b.get(a.it.id).error_code, CODES.AUTH_INVALID);
  const e = new Error('socket timeout'); e.code = 'NETWORK_TIMEOUT';
  const c = await mk('created', e);
  assert.equal(c.r.state, 'ACTION_RETRY');
  assert.equal(b.get(c.it.id).error_code, CODES.NETWORK_TIMEOUT);
  b.close();
});

test('action: expired session returns item to NEW for recon refresh', async () => {
  const dir = tmpdir(); const b = bridgeAt(dir);
  const it = seedOne(b);
  b.claim('recon', 'r');
  b.passRecon(it.id, { session: passingSession(-1000), facts: { alias: 'biz-x', biz: 'B', rating: 5, text: 'A solid neighborhood place with quick service.' } });
  const w = new ActionWorker({ bridge: b, cfg: fakeCfg(), forensics: new Forensics(path.join(dir, 'snap')), log: () => {}, deps: {} });
  const r = await w.tick('a1');
  assert.equal(r.state, 'NEW');
  assert.equal(b.get(it.id).state, 'NEW');
  assert.equal(b.get(it.id).error_code, 'SESSION_EXPIRED');
  b.close();
});

test('action: proxy dead -> NEW for recon to rotate proxy', async () => {
  const dir = tmpdir(); const b = bridgeAt(dir);
  const it = seedOne(b, 'pd@x.com', 'biz-pd');
  b.claim('recon', 'r');
  b.passRecon(it.id, { session: passingSession(), facts: { alias: 'biz-pd', biz: 'B', rating: 5, text: 'A solid neighborhood place with quick service.' } });
  const w = new ActionWorker({
    bridge: b, cfg: fakeCfg(), forensics: new Forensics(path.join(dir, 'snap')), log: () => {},
    deps: { precheck: async () => ({ done: false }), create: async () => { throw new PipelineError(CODES.PROXY_DEAD, 'proxy 407'); }, syncLegacy: () => {} },
  });
  const r = await w.tick('a1');
  assert.equal(r.state, 'NEW');
  assert.equal(b.get(it.id).state, 'NEW');
  assert.equal(b.get(it.id).error_code, 'PROXY_DEAD');
  b.close();
});

test('recon: valid cookie -> RECON_PASSED with SessionContext', async () => {
  const dir = tmpdir(); const b = bridgeAt(dir);
  const it = seedOne(b);
  const px = { host: 'h', port: 1, u: 'u', p: 'p', kind: 'http', key: 'h:1' };
  const w = new ReconWorker({
    bridge: b, cfg: fakeCfg(), log: () => {}, proxies: { pick: () => px, report: () => {} },
    deps: {
      loadAccount: () => ({ email: 'a@x.com', pass: 'p', state: 'valid', session: { cookies: [{ name: 'zss', value: 'x' }], ua: 'UA', savedAt: new Date().toISOString() } }),
      saveAccount: () => {},
      validateSession: async () => ({ ok: true, profile: { s: 200, reviews: 5, photos: 0, friends: 0, avatar: false, name: 'A' } }),
      cachedTarget: () => ({ encid: 'BIZ', alias: 'biz-x', name: 'X' }),
    },
  });
  const r = await w.tick('r1');
  assert.equal(r.state, 'RECON_PASSED');
  const row = b.get(it.id);
  assert.equal(row.state, 'RECON_PASSED');
  assert.ok(row.session.proxy_url);
  assert.equal(row.session.cookies[0].name, 'zss');
  assert.equal(row.recon.biz, 'BIZ');
  b.close();
});

test('recon: dead account -> QUARANTINE', async () => {
  const dir = tmpdir(); const b = bridgeAt(dir);
  const it = seedOne(b);
  const w = new ReconWorker({
    bridge: b, cfg: fakeCfg(), log: () => {}, proxies: { pick: () => ({ host: 'h', port: 1, key: 'h:1' }), report: () => {} },
    deps: { loadAccount: () => ({ email: 'a@x.com', pass: 'p', state: 'dead' }) },
  });
  const r = await w.tick('r1');
  assert.equal(r.state, 'QUARANTINE');
  assert.equal(b.get(it.id).error_code, CODES.ACCOUNT_BANNED);
  b.close();
});

test('orchestrator: independent loops, recycle, idle exit', async () => {
  const dir = tmpdir(); const b = bridgeAt(dir);
  b.seed(Array.from({ length: 6 }, (_, i) => ({ account: `o${i}@x.com`, target: 'z' + i, payload: { alias: 'z' + i, biz: 'B' } })));
  let reconTicks = 0, actionTicks = 0;
  const o = new Orchestrator({
    cfg: fakeCfg({ recon: { concurrency: 3, maxAttempts: 3 }, action: { concurrency: 2, ratePerSec: 100, maxAttempts: 4, retryBaseMs: 1, retryMaxMs: 5 } }),
    bridge: b, proxies: { pick: () => null }, forensics: new Forensics(path.join(dir, 'snap')), log: () => {},
    factory: kind => ({ tick: async () => { if (kind === 'recon') reconTicks++; else actionTicks++; return { id: kind, state: kind === 'recon' ? 'RECON_PASSED' : 'ACTION_DONE', code: 'OK' }; } }),
  });
  o.cfg.worker.idleExitMs = 200;
  const r = await o.run({ mode: 'both', limit: 6 });
  assert.equal(r.total, 6);
  assert.equal(reconTicks + actionTicks, 6);
  assert.ok(r.breakers[0].state === 'CLOSED' || r.breakers[0].state === 'OPEN');
  b.close();
});

test('forensics: redacts cookies/emails', () => {
  const txt = redactText('Set-Cookie: zss=SECRET123; Path=/ user a.b@mail.com password="hunter2"');
  assert.doesNotMatch(txt, /SECRET123/);
  assert.doesNotMatch(txt, /hunter2/);
  assert.doesNotMatch(txt, /a\.b@mail\.com/);
});
