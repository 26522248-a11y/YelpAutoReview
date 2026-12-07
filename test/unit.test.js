'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { classify, CODE, isTerminal } = require('../runner/lib/verdict');
const retry = require('../runner/lib/retry');
const { ingest } = require('../runner/lib/source');
const { plan, chunkId } = require('../runner/lib/planner');
const { Ledger } = require('../runner/lib/ledger');
const { build } = require('../runner/lib/report');
const { canonical, sha256 } = require('../runner/lib/fsx');
const lock = require('../runner/lib/lock');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'yelp-test-'));
const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.example.json'), 'utf8'));

test('verdict: every body shape maps to one code', () => {
  assert.equal(classify({ success: true, zssLen: 30 }), CODE.SUCCESS);
  assert.equal(classify({ success: true }), CODE.NOSESSION);
  assert.equal(classify({ status: 403 }), CODE.R403);
  assert.equal(classify({ status: 429 }), CODE.R429);
  assert.equal(classify({ status: 407 }), CODE.R407);
  assert.equal(classify({ tokLen: 0, body: "We're unable to log you in right now." }), CODE.TOKFAIL);
  assert.equal(classify({ body: 'This account has been closed.' }), CODE.CLOSED);
  assert.equal(classify({ body: 'The email address or password you entered is incorrect.', validated: true, error_fields: ['password'] }), CODE.INVALID);
  assert.equal(classify({ body: "We need to confirm it's really you", require_link: true }), CODE.LINK);
  assert.equal(classify({ body: 'We had some trouble sending a login link' }), CODE.ROUTE);
  assert.equal(classify({ body: "We're unable to log you in right now." }), CODE.UNABLE);
  assert.equal(classify({ status: -1, body: 'fetch:reset' }), CODE.TIMEOUT);
});

test('verdict: new codes and tolerant parsing', () => {
  assert.equal(classify({ status: 204, zssLen: 30 }), CODE.SUCCESS);
  assert.equal(classify({ body: "We&#39;re unable to log you in right now." }), CODE.UNABLE);
  assert.equal(classify({ body: 'Specify a valid email address.', error: 'rate_limited' }), CODE.RATE_LIMITED);
  assert.equal(classify({ body: 'Too many failed attempts. Try again later.' }), CODE.LOCKED);
  assert.equal(classify({ body: 'Please verify you are human' }), CODE.CAPTCHA);
  assert.equal(classify({ status: 503, body: 'maintenance' }), CODE.MAINTENANCE);
  assert.equal(classify({ body: '{"errors":"The email address or password you entered is incorrect."}', validated: true }), CODE.INVALID);
});

test('verdict: normalizeErrors tolerates array/string/object', () => {
  const { normalizeErrors } = require('../runner/lib/verdict');
  assert.equal(normalizeErrors({ errors: ['a', 'b'] }), 'a b');
  assert.equal(normalizeErrors({ errors: 'x' }), 'x');
  assert.equal(normalizeErrors({ errors: { code: 1 } }), '{"code":1}');
  assert.equal(normalizeErrors(null), '');
});

test('ledger: a torn tail is repaired and the next append stays parseable', () => {
  const dir = tmp();
  const file = require('path').join(dir, 'ledger.jsonl');
  require('fs').writeFileSync(file, '{"v":1,"seq":1,"type":"note"}\n{"v":1,"seq":2,"typ');
  const ledger = new Ledger({ dir });
  assert.equal(ledger.repairInfo.repaired, true);
  ledger.recordAttempt({ runId: 'r', chunkId: 'k', credId: 'c', email: 'a@x.com', pass: 'p', verdict: CODE.INVALID });
  const v = ledger.verify();
  assert.equal(v.torn, 0);
  assert.equal(v.ok, true);
});

test('source: utf-16le and hostile rows are handled, not silently dropped', () => {
  const dir = tmp();
  const f = path.join(dir, 'u16.txt');
  const text = 'a@x.com:pw1\r\nb@x.com:pw2\r\n';
  require('fs').writeFileSync(f, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]));
  const s = ingest(f);
  assert.equal(s.encoding, 'utf-16le-bom');
  assert.equal(s.rows.length, 2);
  assert.equal(s.rows[0].pass, 'pw1');

  const g = path.join(dir, 'bad.txt');
  require('fs').writeFileSync(g, 'noColon\nx@y.com:\na@b.com:ok\nbad mail@x:p\n');
  const t = ingest(g);
  assert.equal(t.rows.length, 1);
  assert.ok(t.stats.bad >= 2);
});

test('report: csv never emits an executable formula', () => {
  const { csv } = require('../runner/lib/report');
  assert.equal(csv('=cmd|x'), "'=cmd|x");
  assert.equal(csv('+1+1'), "'+1+1");
  assert.equal(csv('plain'), 'plain');
});

test('planner: recheck uses a new chunk generation', () => {
  const s = { sha: 'abc', rows: [{ idx: 0, email: 'a@x.com', emailNorm: 'a@x.com', pass: 'p', credId: 'c0' }] };
  const dir = tmp();
  const ledger = new Ledger({ dir });
  ledger.recordAttempt({ runId: 'r', chunkId: chunkId('abc', 0, 1), credId: 'c0', email: 'a@x.com', pass: 'p', verdict: CODE.INVALID });
  assert.equal(plan({ source: s, size: 10, ledger }).chunks.length, 0);
  assert.equal(plan({ source: s, size: 10, ledger, skipTerminal: false, recheck: true }).chunks.length, 1);
});


test('verdict: regression fixtures from real failure shapes', () => {
  const fixtures = require('./fixtures/bodies.json');
  for (const f of fixtures.cases) {
    assert.equal(classify(f.rec), f.expect, f.name);
  }
});

test('verdict: link is not a terminal verdict and never masks validated', () => {
  assert.equal(isTerminal(CODE.LINK), false);
  assert.equal(isTerminal(CODE.SUCCESS), true);
  assert.equal(isTerminal(CODE.INVALID), true);
  const both = classify({ validated: true, error_fields: ['password'], body: 'incorrect', require_link: true });
  assert.equal(both, CODE.INVALID);
});

test('retry: tokfail is free, 403 rotates the chunk, terminal stops', () => {
  assert.equal(retry.decide(CODE.INVALID, 1, cfg).retry, false);
  assert.deepEqual(retry.decide(CODE.TOKFAIL, 1, cfg).scope, retry.SCOPE.LANE);
  assert.equal(retry.decide(CODE.TOKFAIL, 1, cfg).billable, false);
  assert.equal(retry.decide(CODE.R403, 1, cfg).scope, retry.SCOPE.CHUNK);
  assert.equal(retry.decide(CODE.LINK, 1, cfg).scope, retry.SCOPE.CHUNK);
  assert.equal(retry.decide(CODE.INVALID, 99, cfg).retry, false);
});

test('source: dedupes, keeps password whitespace, content-addressed', () => {
  const dir = tmp();
  const f = path.join(dir, 'list.txt');
  fs.writeFileSync(f, 'A@x.com:pass word \r\nb@x.com:p#1\r\nA@x.com:pass word \r\nbroken\r\nc@x.com:\r\n');
  const s = ingest(f);
  assert.equal(s.rows.length, 2);
  assert.equal(s.stats.dup, 1);
  assert.equal(s.stats.bad, 2);
  assert.equal(s.rows[0].emailNorm, 'a@x.com');
  assert.equal(s.rows[0].pass, 'pass word ');
  assert.equal(ingest(f).sha, s.sha);
  assert.equal(ingest(f).rows[0].credId, s.rows[0].credId);
});

test('planner: fixed chunk ids, terminal creds skipped, tainted retried', () => {
  const s = { sha: 'abc', rows: Array.from({ length: 5 }, (_, i) => ({ idx: i, email: `u${i}@x.com`, emailNorm: `u${i}@x.com`, pass: 'p', credId: `c${i}` })) };
  const dir = tmp();
  const ledger = new Ledger({ dir });
  ledger.recordAttempt({ runId: 'r', chunkId: chunkId('abc', 0, 5), credId: 'c0', email: 'u0@x.com', pass: 'p', verdict: CODE.INVALID });
  const p = plan({ source: s, size: 3, ledger });
  assert.equal(p.chunks.length, 2);
  assert.equal(p.chunks[0].chunkId, chunkId('abc', 0, 3));
  assert.equal(p.eligible, 4);
  assert.equal(p.skipped.terminal, 1);
});

test('ledger: a chunk/cred pair is recorded once; taint re-opens the verdict', () => {
  const dir = tmp();
  const ledger = new Ledger({ dir });
  const ev = { runId: 'r', chunkId: 'k1', credId: 'c1', email: 'a@x.com', pass: 'p', verdict: CODE.SUCCESS };
  assert.equal(ledger.recordAttempt(ev), true);
  assert.equal(ledger.recordAttempt({ ...ev, verdict: CODE.INVALID }), false);
  assert.equal(ledger.attempts.size, 1);
  assert.equal(ledger.best('c1'), CODE.SUCCESS);

  const l2 = new Ledger({ dir: tmp() });
  l2.recordAttempt({ runId: 'r', chunkId: 'k2', credId: 'c2', email: 'b@x.com', pass: 'p', verdict: CODE.LINK });
  assert.equal(l2.best('c2'), CODE.LINK);
  l2.append({ type: 'chunk.start', chunkId: 'k2', runId: 'r' });
  l2.append({ type: 'chunk.taint', chunkId: 'k2', runId: 'r' });
  assert.equal(l2.best('c2'), null);
  assert.equal(l2.byCred.get('c2').tainted, true);
});

test('report: deterministic hash and pair-level hits', () => {
  const dir = tmp();
  const ledger = new Ledger({ dir });
  ledger.recordAttempt({ runId: 'r', chunkId: 'k', credId: 'c1', email: 'A@x.com', pass: 'p1', verdict: CODE.SUCCESS });
  ledger.recordAttempt({ runId: 'r', chunkId: 'k', credId: 'c2', email: 'A@x.com', pass: 'p2', verdict: CODE.INVALID });
  const source = { rows: [{ idx: 0, email: 'A@x.com', emailNorm: 'a@x.com', pass: 'p1', credId: 'c1' }, { idx: 1, email: 'A@x.com', emailNorm: 'a@x.com', pass: 'p2', credId: 'c2' }] };
  const a = build({ ledger, source });
  const b = build({ ledger, source });
  assert.equal(a.hash, b.hash);
  assert.equal(a.hits.length, 1);
  assert.equal(a.hits[0].pass, 'p1');
  assert.equal(a.total, 2);
  assert.equal(a.verdicts, 2);
});

test('config: unknown keys rejected, hash stable across key order', () => {
  const { load, DEFAULTS } = require('../runner/lib/config');
  const a = load([]);
  assert.equal(a._hash, load([])._hash);
  assert.equal(sha256(canonical({ b: 1, a: 2 })), sha256(canonical({ a: 2, b: 1 })));
  assert.ok(DEFAULTS.worker.workers >= 1);
  const bad = path.join(tmp(), 'config.json');
  fs.writeFileSync(bad, JSON.stringify({ worker: { workerz: 9 } }));
  assert.throws(() => load(['--config', bad]), /unknown key/);
});

test('lock: second holder is rejected, stale lock is taken over', () => {
  const dir = tmp();
  const a = lock.acquire(dir, { ttlMs: 60000 });
  assert.throws(() => lock.acquire(dir, { ttlMs: 60000 }), /holds the lock/);
  a.release();
  const b = lock.acquire(dir, { ttlMs: 60000 });
  b.release();
  fs.writeFileSync(path.join(dir, 'lock.json'), JSON.stringify({ pid: 999999, host: 'x', started: new Date(Date.now() - 1e7).toISOString(), heartbeat: new Date(Date.now() - 1e7).toISOString() }));
  const c = lock.acquire(dir, { ttlMs: 1000 });
  c.release();
});
