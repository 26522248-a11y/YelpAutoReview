'use strict';
// Offline tests for review generation: no network, injected fetch, throwaway DB.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const { tmpDir, TEXT } = require('./helpers');
const { Bridge } = require('../src/state/bridge');
const { load: loadConfig, validateConfigFile } = require('../src/core/config');
const { parse, usageText } = require('../src/cli/args');
const { AppError, CODES } = require('../src/core/errors');
const {
  pickBand, validate, generateOne, generateMany, settings, wordCount, parseReviews, clean,
} = require('../src/core/genReview');

const FILLER = [
  [
    'the tech', 'worked', 'through', 'each', 'cuticle', 'slowly', 'while', 'we', 'talked',
    'about', 'the', 'shape', 'she', 'had', 'in', 'mind', 'and', 'she', 'checked', 'in',
    'with', 'me', 'before', 'moving', 'on', 'to', 'the', 'next', 'hand', 'which',
  ],
  [
    'the colorist', 'mixed', 'a', 'warmer', 'tone', 'because', 'my', 'ends', 'kept',
    'pulling', 'brassy', 'under', 'the', 'lights', 'and', 'she', 'showed', 'me', 'two',
    'swatches', 'against', 'my', 'jaw', 'before', 'committing', 'to', 'anything', 'concrete',
  ],
  [
    'the detailer', 'rinsed', 'the', 'wheels', 'first', 'then', 'foamed', 'the', 'whole',
    'body', 'and', 'let', 'it', 'dwell', 'before', 'touching', 'the', 'paint', 'with',
    'a', 'mitt', 'that', 'looked', 'clean', 'and', 'was', 'not', 'reused',
  ],
];

// Deterministic body of roughly `n` words with a concrete detail and >= 4
// sentences, so validation (not luck) is what the assertions measure. `v`
// selects a different vocabulary so two bodies are genuinely dissimilar.
function makeReview(n, v = 0) {
  const vocab = FILLER[v % FILLER.length];
  const openers = [
    ['She', 'started', 'on', 'my', 'left', 'hand', 'and', 'did', 'not', 'rush', 'it.'],
    ['They', 'got', 'me', 'in', 'a', 'few', 'minutes', 'past', 'eleven', 'that', 'morning.'],
    ['We', 'rolled', 'up', 'without', 'a', 'booking', 'and', 'still', 'got', 'seen', 'quickly.'],
  ];
  const out = openers[v % openers.length].slice();
  let i = 0;
  while (out.length < n - 14) {
    if (i && i % 17 === 0) out.push('I', 'noticed', 'the', 'station', 'was', 'wiped', 'down.');
    out.push(vocab[i % vocab.length]);
    i++;
  }
  out.push('Total', 'was', '$65', 'before', 'tip', 'on', 'a', 'Saturday', 'with', 'about', 'forty', 'minutes', 'wait', 'overall.');
  const t = out.join(' ').replace(/\s+([.,])/g, '$1').replace(/^./, c => c.toUpperCase());
  return t;
}

function llmResponse(texts, status = 200) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => ({ choices: [{ message: { content: JSON.stringify({ reviews: texts }) } }] }),
  };
}

// Simple deterministic rng so a 7:3 (here 3:7) split can be asserted exactly.
function rampRng(n = 1000) {
  let i = 0;
  return () => (i++ % n) / n;
}

let savedKey;
test.before(() => { savedKey = process.env.LLM_API_KEY; process.env.LLM_API_KEY = 'sk-test-offline'; });
test.after(() => {
  if (savedKey === undefined) delete process.env.LLM_API_KEY; else process.env.LLM_API_KEY = savedKey;
});

test('gen band split is 30% long / 70% short inside 80-400 words', () => {
  const rng = rampRng(1000);
  const bands = Array.from({ length: 1000 }, () => pickBand({}, rng));
  const long = bands.filter(b => b.band === 'long');
  assert.equal(long.length, 300, '30% of draws must be long');
  assert.equal(bands.length - long.length, 700);
  for (const b of bands) {
    if (b.band === 'long') assert.deepEqual([b.min, b.max], [200, 400]);
    else assert.deepEqual([b.min, b.max], [80, 170]);
  }
  const s = settings({});
  assert.equal(s.minWords, 80);
  assert.equal(s.maxWords, 400);
});

test('gen settings let config override the ranges but keep them inside the schema', () => {
  const s = settings({ gen: { longRatio: 0.5, longRange: [250, 390], shortRange: [90, 150], maxWords: 390 } });
  assert.equal(s.longRatio, 0.5);
  assert.deepEqual(s.longRange, [250, 390]);
  assert.deepEqual(s.shortRange, [90, 150]);
  const errors = validateConfigFile({ agent: { gen: { longRatio: 0.3 } } });
  assert.deepEqual(errors, []);
  assert.ok(validateConfigFile({ agent: { gen: { bogus: 1 } } }).some(e => /gen\.bogus/.test(e)));
});

test('gen validate rejects short, cliche-stacked and detail-free text', () => {
  assert.equal(validate(makeReview(120)).ok, true, 'well-formed 120-word review must pass');
  const short = validate('Fine. It was fine. Nothing else to say.');
  assert.equal(short.ok, false);
  const noDetail = validate(makeReview(120).replace(/\$65|Saturday|forty minutes/g, 'it'));
  assert.equal(noDetail.ok, false);
  assert.equal(noDetail.reason, 'no_detail');
  const stacked = validate(makeReview(120) + ' Amazing service, perfect staff, highly recommend.');
  assert.equal(stacked.ok, false);
});

test('gen generateOne accepts the first review that lands inside the drawn band', async () => {
  const text = makeReview(120);
  const calls = [];
  const out = await generateOne({
    cfg: {}, alias: 'biz-x', rating: 5,
    band: { band: 'short', min: 80, max: 170 },
    fetch: async (url, init) => { calls.push({ url, init }); return llmResponse([text]); },
  });
  assert.equal(out.band, 'short');
  assert.equal(out.attempts, 1);
  assert.equal(out.model, 'deepseek-v4.1-flash');
  assert.ok(out.words >= 80 && out.words <= 170, `words=${out.words}`);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /chat\/completions$/);
  assert.match(calls[0].init.headers.authorization, /^Bearer /);
});

test('gen generateOne retries a too-long candidate and keeps the band', async () => {
  let n = 0;
  const out = await generateOne({
    cfg: {}, alias: 'biz-x',
    band: { band: 'short', min: 80, max: 170 },
    fetch: async () => llmResponse(n++ === 0 ? [makeReview(320)] : [makeReview(110)]),
  });
  assert.equal(out.attempts, 2);
  assert.equal(out.band, 'short');
  assert.ok(wordCount(out.text) <= 170);
});

test('gen generateOne falls back to the global range instead of failing when the band keeps missing', async () => {
  const out = await generateOne({
    cfg: {}, alias: 'biz-x',
    band: { band: 'short', min: 80, max: 170 },
    fetch: async () => llmResponse([makeReview(300)]),
  });
  assert.equal(out.band, 'off');
  assert.ok(out.words > 170 && out.words <= 400);
});

test('gen generateOne hard-fails when the LLM never returns an acceptable review', async () => {
  await assert.rejects(
    generateOne({
      cfg: {}, alias: 'biz-x',
      band: { band: 'short', min: 80, max: 170 },
      fetch: async () => llmResponse(['Way too short.']),
    }),
    (e) => e instanceof AppError && e.code === CODES.NO_TEXT,
  );
});

test('gen generateOne reports a missing key as a config error, not a network one', async () => {
  const saved = {};
  for (const k of ['LLM_API_KEY', 'OPENCODE_API_KEY', 'VENICE_API_KEY']) { saved[k] = process.env[k]; delete process.env[k]; }
  try {
    await assert.rejects(
      generateOne({ cfg: {}, alias: 'biz-x', fetch: async () => llmResponse([makeReview(120)]) }),
      (e) => e instanceof AppError && e.code === CODES.CONFIG_ERROR && /LLM_API_KEY/.test(e.message),
    );
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v;
  }
});

test('gen generateMany batches distinct reviews and feeds them back as avoid', async () => {
  const bodies = [makeReview(120, 0), makeReview(140, 1), makeReview(160, 2)];
  let i = 0;
  const out = await generateMany({
    cfg: {}, alias: 'biz-x', count: 2,
    fetch: async () => llmResponse([bodies[Math.min(i++, bodies.length - 1)]]),
  });
  assert.equal(out.length, 2);
  assert.notEqual(out[0].text, out[1].text);
});

test('gen parses fenced/prose JSON and cleans punctuation', () => {
  assert.deepEqual(parseReviews('```json\n{"reviews":["a!","b"]}\n```'), ['a!', 'b']);
  assert.deepEqual(parseReviews('sure: {"reviews":["x?","y!"]}'), ['x?', 'y!']);
  assert.equal(clean('  "Great!"  '), 'Great.');
});

test('gen command is registered and dry-run draws bands without calling the LLM', () => {
  const parsed = parse(['gen', '--alias', 'biz-x', '--count', '2', '--dry-run', '--json']);
  assert.equal(parsed.cmd, 'gen');
  assert.equal(parsed.flags.count, 2);
  assert.match(usageText(), /gen\s+generate review text/);
});

test('seed plan applies generated per-alias text from textsByAlias', () => {
  const { Seeder, inlineTarget } = require('../src/state/seed');
  const dir = tmpDir('gen-seed-text');
  const cfg = loadConfig({ dataDir: dir });
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.upsertAccount({ email: 'gen@example.com', pass: 'x', state: 'valid', city: 'Norfolk', tz: 'America/New_York', stickyProxyId: '1.2.3.4:1' });
    bridge.upsertTarget({ alias: 'biz-gen', biz: 'BIZGEN', name: 'Gen', city: 'Norfolk', reviewCount: 10 });
    const plan = new Seeder({ cfg, bridge, log: { info() {}, warn() {}, debug() {} } }).plan({
      fromLegacy: false, onlyTargets: true,
      inlineTargets: [inlineTarget('biz-gen', null)],
      textsByAlias: new Map([['biz-gen', { text: TEXT }]]),
      limit: 1,
    });
    assert.equal(plan.items, 1, JSON.stringify(plan.skipped));
    const payload = JSON.parse(bridge.db.prepare('SELECT payload_json FROM items').get().payload_json);
    assert.equal(payload.text, TEXT);
  } finally { bridge.close(); }
});
