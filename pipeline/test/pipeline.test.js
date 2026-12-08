'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { EventEmitter } = require('events');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pipe-test-'));
process.env.YAR_DATA = path.join(TMP, 'data');

const C = require('../../autoreview/lib/core');
const GEO = require('../../autoreview/lib/geo');
const { parseSetCookie, applySetCookie, cookieHeader, fromCdp } = require('../lib/cookies');
const { Reader, dechunk, mapPool } = require('../lib/http');
const { StateStore, DLQ } = require('../lib/state');
const { Planner } = require('../lib/planner');
const { Engine, isAuthFail, parseRetryAfter } = require('../lib/engine');
const { ProxyPool, parseList } = require('../lib/proxies');
const Y = require('../lib/yelp');
const maskLog = require('../lib/log');
const { doctor } = require('../lib/doctor');

test('cookies: parse, merge, domain/path filter, expiry', () => {
  const jar = [];
  applySetCookie(jar, 'a=1; Domain=.yelp.com; Path=/; HttpOnly', 'www.yelp.com');
  applySetCookie(jar, 'b=2; Path=/biz; Max-Age=60', 'www.yelp.com');
  assert.equal(jar.length, 2);
  assert.equal(jar[0].httpOnly, true);
  assert.match(cookieHeader(jar, 'www.yelp.com', '/'), /a=1/);
  assert.match(cookieHeader(jar, 'www.yelp.com', '/biz/x'), /b=2/);
  assert.doesNotMatch(cookieHeader(jar, 'www.yelp.com', '/'), /b=2/);
  assert.equal(cookieHeader(jar, 'example.com', '/'), '');
  // Cookie hết hạn bị loại
  jar.push(parseSetCookie('old=1; Expires=Thu, 01 Jan 1970 00:00:00 GMT', Date.now()));
  assert.doesNotMatch(cookieHeader(jar, 'www.yelp.com', '/'), /old=/);
  // Set-Cookie mới cùng key thì ghi đè
  applySetCookie(jar, 'a=9; Domain=.yelp.com; Path=/', 'www.yelp.com');
  assert.match(cookieHeader(jar, 'www.yelp.com', '/'), /a=9/);
  // CDP seconds -> ms, không nhân đôi
  const c1 = fromCdp([{ name: 'zss', value: 'x', domain: '.yelp.com', path: '/', expires: 1999999999 }])[0];
  assert.ok(c1.expires > 1e12);
});

test('http reader: chunked + content-length', () => {
  const sock = new EventEmitter();
  const r = new Reader(sock);
  const p = r.read();
  sock.emit('data', Buffer.from('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n'));
  return p.then(res => { assert.equal(res.status, 200); assert.equal(res.body.toString(), 'hello'); });
});

test('http reader: content-length split across packets', async () => {
  const sock = new EventEmitter();
  const r = new Reader(sock);
  const p = r.read();
  sock.emit('data', Buffer.from('HTTP/1.1 201 Created\r\nContent-Length: 4\r\n\r\nab'));
  setTimeout(() => sock.emit('data', Buffer.from('cd')), 5);
  const res = await p;
  assert.equal(res.status, 201);
  assert.equal(res.body.toString(), 'abcd');
});

test('dechunk handles multiple chunks', () => {
  const buf = Buffer.from('4\r\nwiki\r\n5\r\npedia\r\n0\r\n\r\n');
  const out = dechunk(buf, 0);
  assert.equal(out.body.toString(), 'wikipedia');
});

test('state: journal replay, checkpoint, idempotency, DLQ', () => {
  const dir = path.join(TMP, 'state-test');
  const s = new StateStore(dir);
  s.setJob('j1', { state: 'PENDING', email: 'a@b.c', alias: 'x' });
  s.setJob('j1', { state: 'ACTION_DONE', ev: 'created' });
  assert.equal(s.done('a@b.c', 'x'), true);
  s.save(); s.checkpoint();
  const s2 = new StateStore(dir);
  assert.equal(s2.job('j1').state, 'ACTION_DONE');
  assert.equal(s2.done('a@b.c', 'x'), true);
  const d = new DLQ(path.join(dir, 'dlq.jsonl'));
  d.push({ email: 'a@b.c', reason: 'badpass' });
  assert.equal(d.size(), 1);
  assert.equal(d.list()[0].reason, 'badpass');
});

test('proxy pool: session naming + quarantine + score', () => {
  const ps = parseList('user:pass\nhost.example:8080:u:p\n');
  assert.equal(ps.length, 2);
  const pool = new ProxyPool({ proxies: ps, file: path.join(TMP, 'proxies.json') });
  const s1 = pool.pick({ city: 'San Francisco' });
  assert.ok(s1);
  assert.match(s1.u, /-city-san_francisco-sessid-[a-f0-9]+-sesstime-1800/);
  const s2 = pool.pick({});
  assert.ok(s2);
  pool.report(s1, false, '407');
  pool.report(s1, false, '407');
  const keys = pool.stats().map(x => x.key);
  assert.equal(keys.length, 2);
  assert.ok(pool.stats().some(x => x.dead || x.quota > 0));
});

test('yelp classify: created/already/needs_email/auth', () => {
  const mk = (node, err, text) => ({ arr: [{ data: { createReview: node }, errors: err ? [{ message: err.message, extensions: { code: err.code } }] : undefined }], res: { status: 200 }, text: text || '' });
  assert.equal(Y.verdictOf(Y.classifyCreate(mk({ code: 'OK', review: { encid: 'E' } }))), 'created');
  assert.equal(Y.verdictOf(Y.classifyCreate(mk({ code: 'CANNOT_CREATE_REVIEW_UPDATE' }))), 'already');
  assert.equal(Y.verdictOf(Y.classifyCreate(mk(null, { code: 'UNCONFIRMED', message: 'x' }))), 'needs_email');
  assert.equal(isAuthFail({ html: true }), true);
  assert.equal(isAuthFail({ status: 200, msg: 'Please log in' }), true);
  assert.equal(isAuthFail({ status: 200, msg: 'nope' }), false);
  assert.equal(parseRetryAfter({ 'retry-after': '2' }), 2000);
});

test('planner: idempotent, perDay, texts, resolve cache', async () => {
  C.upsert('accounts', x => x.email, { email: 'p1@x.com', pass: 'p', state: 'valid', checkedAt: new Date().toISOString(), stats: { reviews: 5 } });
  C.upsert('accounts', x => x.email, { email: 'p2@x.com', pass: 'p', state: 'new' });
  C.upsert('queue', q => q.id, { id: 'm_pl1', source: 'cli', url: 'https://www.yelp.com/biz/pl1', alias: 'pl1', name: 'PL1', need: 2, done: 0, perDay: 0, rating: 5, texts: [{ text: 'A decent little place with fair prices and quick service.', rating: 5, owner: true }, { text: 'Second text about a filling meal and friendly staff members.', rating: 4, owner: true }], status: 'pending' });
  GEO.put('pl1', { city: 'Norfolk', state: 'VA', tz: 'America/New_York', lat: 36.85, lng: -76.28 });
  const cache = path.join(TMP, 'targets.json');
  fs.writeFileSync(cache, JSON.stringify({ pl1: { encid: 'ENC1', alias: 'pl1', name: 'PL1' } }));
  const c = { options: { accountCooldownHours: 0, minTextChars: 5, autoGen: false, maxJobsPerOrder: 0, peakOnly: false, minProfileReviews: 0 }, llm: {} };
  const p = new Planner({ c, cacheFile: cache });
  const r1 = await p.plan({});
  assert.equal(r1.jobs.length, 2);
  const jobs = C.read('jobs').filter(j => j.alias === 'pl1');
  assert.equal(jobs.length, 2);
  const r2 = await p.plan({});
  // job queued được tái sử dụng, không sinh thêm
  assert.equal(C.read('jobs').filter(j => j.alias === 'pl1').length, 2);
  assert.equal(r2.jobs.length, 2);
});

test('engine: warm path created then idempotent skip', async () => {
  C.upsert('accounts', x => x.email, {
    email: 'w1@x.com', pass: 'p', state: 'valid',
    session: { cookies: [{ name: 'zss', value: 'abc', domain: '.yelp.com', path: '/', expires: 0 }], ua: 'UA', tz: '', savedAt: new Date().toISOString() },
  });
  const jobs = [{ jobId: 'wj1', alias: 'wmap', biz: 'ENC', email: 'w1@x.com', pass: 'p', rating: 5, text: 'good place to eat with friends on a friday' }];
  const orig = Y.create;
  Y.create = async () => ({ verdict: 'created', encid: 'REV1', code: 'OK', status: 200 });
  try {
    const st = new StateStore(path.join(TMP, 'engine1'));
    const dlq = new DLQ(path.join(TMP, 'engine1', 'dlq.jsonl'));
    const e = new Engine({ c: { options: {} }, pool: null, state: st, dlq, log: () => {}, opts: { concurrency: 2, maxAttempts: 1 } });
    const r1 = await e.run(jobs, { noRetry: true });
    assert.equal(r1.done, 1);
    assert.equal(st.job('wj1').state, 'ACTION_DONE');
    const e2 = new Engine({ c: { options: {} }, pool: null, state: st, dlq, log: () => {}, opts: { concurrency: 2 } });
    const r2 = await e2.run(jobs, { noRetry: true });
    assert.equal(r2.done, 0);
    assert.ok(r2.already >= 1 || r2.stats.already >= 1);
  } finally { Y.create = orig; }
});

test('engine: permanent failure -> DLQ after attempts', async () => {
  C.upsert('accounts', x => x.email, {
    email: 'w2@x.com', pass: 'p', state: 'valid',
    session: { cookies: [{ name: 'zss', value: 'abc', domain: '.yelp.com', path: '/', expires: 0 }], ua: 'UA', tz: '', savedAt: new Date().toISOString() },
  });
  const jobs = [{ jobId: 'wj2', alias: 'wmap2', biz: 'ENC', email: 'w2@x.com', pass: 'p', rating: 5, text: 'another decent place for a quick lunch' }];
  const orig = Y.create;
  Y.create = async () => ({ verdict: 'create_error', code: 'SOMETHING', status: 200, msg: 'boom' });
  try {
    const dir = path.join(TMP, 'engine2');
    const st = new StateStore(dir);
    const dlq = new DLQ(path.join(dir, 'dlq.jsonl'));
    const e = new Engine({ c: { options: {} }, pool: null, state: st, dlq, log: () => {}, opts: { concurrency: 1, maxAttempts: 3 } });
    await e.run(jobs, { noRetry: true });
    assert.equal(st.job('wj2').state, 'DEAD_LETTER');
    assert.ok(dlq.size() >= 1);
  } finally { Y.create = orig; }
});

test('engine: mock run is cheap and complete', async () => {
  const jobs = Array.from({ length: 300 }, (_, i) => ({ jobId: 'mk' + i, alias: 'mk' + (i % 10), biz: 'B', email: 'm' + i + '@x.com', pass: 'p', rating: 5, text: 'text ' + i }));
  const dir = path.join(TMP, 'engine3');
  const st = new StateStore(dir);
  const e = new Engine({ c: { options: {} }, pool: null, state: st, dlq: new DLQ(path.join(dir, 'd.jsonl')), log: () => {}, opts: {} });
  const t0 = Date.now();
  const r = await e.run(jobs, { mock: true, noRetry: true });
  const ms = Date.now() - t0;
  assert.equal(r.results, 300);
  assert.ok(ms < 5000, 'mock 300 jobs < 5s, got ' + ms);
  assert.equal(st.job('mk0').state, 'ACTION_DONE');
});

test('log masking hides secrets', () => {
  const m = maskLog.mask({ pass: 'secret123', cookie: 'zss=abcdef', nested: { authorization: 'Bearer xyz', email: 'a@b.c' }, arr: [{ token: 'tok' }] });
  assert.equal(m.pass, '***');
  assert.equal(m.cookie, '***');
  assert.equal(m.nested.authorization, '***');
  assert.equal(m.arr[0].token, '***');
  assert.equal(m.nested.email, 'a@b.c');
});

test('doctor returns structured checks', () => {
  const r = doctor({ c: { llm: { apiKey: 'x', model: 'm' } }, proxies: [{ key: 'a' }], dataDir: path.join(TMP, 'doc') });
  assert.equal(typeof r.ok, 'boolean');
  assert.ok(r.items.some(x => x.name === 'node' && x.ok));
  assert.ok(r.items.some(x => x.name === 'disk_free_gb'));
});

test('mapPool keeps order and limit', async () => {
  let active = 0, peak = 0;
  const out = await mapPool([1, 2, 3, 4, 5, 6], 2, async x => { active++; peak = Math.max(peak, active); await new Promise(r => setTimeout(r, 5)); active--; return x * 2; });
  assert.deepEqual(out, [2, 4, 6, 8, 10, 12]);
  assert.ok(peak <= 2);
});
