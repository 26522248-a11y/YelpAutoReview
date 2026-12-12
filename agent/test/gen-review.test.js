'use strict';
// Offline tests for review generation: no network, injected fetch, throwaway DB.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');

const { tmpDir, TEXT, runCli } = require('./helpers');
const { Bridge } = require('../src/state/bridge');
const { load: loadConfig, validateConfigFile } = require('../src/core/config');
const { parse, usageText } = require('../src/cli/args');
const { AppError, CODES } = require('../src/core/errors');
const {
  pickStyle, pickBand, validate, generateOne, generateMany, settings, wordCount,
  parseReviews, clean, toTargetsLine, STYLE_NAMES,
} = require('../src/core/genReview');
const { genContext } = require('../src/cli/commands');
const { parseTargetsFile } = require('../src/state/seed');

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

// Deterministic body of roughly `n` words. `v` selects a different vocabulary so
// two bodies are genuinely dissimilar; `sentences` pads to the wanted count.
function makeReview(n, v = 0, opts = {}) {
  const vocab = FILLER[v % FILLER.length];
  const openers = [
    ['She', 'started', 'on', 'my', 'left', 'hand', 'and', 'did', 'not', 'rush', 'it.'],
    ['They', 'got', 'me', 'in', 'a', 'few', 'minutes', 'past', 'eleven', 'that', 'morning.'],
    ['We', 'rolled', 'up', 'without', 'a', 'booking', 'and', 'still', 'got', 'seen', 'quickly.'],
  ];
  const out = openers[v % openers.length].slice();
  let i = 0;
  const padEvery = Math.max(6, Math.floor(n / 4));
  while (out.length < n - 14) {
    if (i && i % padEvery === 0) out.push('I', 'noticed', 'the', 'station', 'was', 'wiped', 'down.');
    out.push(vocab[i % vocab.length]);
    i++;
  }
  if (opts.detail !== false) {
    out.push('Total', 'was', '$65', 'before', 'tip', 'on', 'a', 'Saturday', 'with', 'about', 'forty', 'minutes', 'wait', 'overall.');
  } else {
    out.push('Everything', 'felt', 'clean', 'and', 'nobody', 'rushed', 'me', 'out', 'the', 'door', 'afterwards', 'either', 'at', 'all.');
  }
  const t = out.join(' ').replace(/\s+([.,])/g, '$1').replace(/^./, c => c.toUpperCase());
  return opts.exclaim ? t.replace(/\.$/, '!') : t;
}

function llmResponse(texts, status = 200) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => ({ choices: [{ message: { content: JSON.stringify({ reviews: texts }) } }] }),
  };
}

// Deterministic rng (mid-bucket) so a weighted split can be asserted exactly.
function rampRng(n = 1000) {
  let i = 0;
  return () => ((i++ % n) + 0.5) / n;
}

let savedKey;
test.before(() => { savedKey = process.env.LLM_API_KEY; process.env.LLM_API_KEY = 'sk-test-offline'; });
test.after(() => {
  if (savedKey === undefined) delete process.env.LLM_API_KEY; else process.env.LLM_API_KEY = savedKey;
});

test('gen style mix matches the configured weights (25/45/20/10)', () => {
  const rng = rampRng(1000);
  const draws = Array.from({ length: 1000 }, () => pickStyle({}, rng));
  const counts = draws.reduce((m, d) => { m[d.name] = (m[d.name] || 0) + 1; return m; }, {});
  assert.deepEqual(Object.keys(counts).sort(), [...STYLE_NAMES].sort());
  assert.equal(counts.quick, 250);
  assert.equal(counts.standard, 450);
  assert.equal(counts.detailed, 200);
  assert.equal(counts.enthusiastic, 100);
  const s = settings({});
  assert.equal(s.minWords, 25);
  assert.equal(s.maxWords, 400);
  assert.deepEqual([s.styles.quick.minWords, s.styles.quick.maxWords], [25, 75]);
  assert.deepEqual([s.styles.detailed.minWords, s.styles.detailed.maxWords], [160, 320]);
  assert.deepEqual([s.styles.enthusiastic.minWords, s.styles.enthusiastic.maxWords], [40, 130]);
  assert.equal(s.styles.enthusiastic.maxExclaim, 2);
  assert.equal(s.styles.detailed.requireDetail, true);
});

test('gen style weights are configurable and validated', () => {
  const s = settings({ gen: { styles: { quick: { weight: 100 }, standard: { weight: 0 } } } });
  assert.equal(s.styles.quick.weight, 100);
  assert.equal(s.styles.standard.weight, 0);
  assert.equal(s.styles.detailed.weight, 20, 'untouched styles keep their default weight');
  assert.deepEqual(validateConfigFile({ agent: { gen: { styles: { quick: { weight: 5 } } } } }), []);
  assert.ok(validateConfigFile({ agent: { gen: { styles: { quick: { bogus: 1 } } } } }).some(e => /gen\.styles\.quick\.bogus/.test(e)));
});

test('gen quick style passes without a downside, price or time detail', () => {
  const text = 'Got a gel set on my lunch break today. They were fast, the shape held up for two weeks, and I was back at my desk with time to spare.';
  const v = validate(text, { styleName: 'quick' });
  assert.equal(v.ok, true, JSON.stringify(v));
  assert.equal(wordCount(text) < 75, true);
  // detailed requires the concrete detail
  const noDetail = validate(makeReview(200, 0, { detail: false }), { styleName: 'detailed' });
  assert.equal(noDetail.ok, false);
  assert.equal(noDetail.reason, 'no_detail');
  // standard does not require it
  assert.equal(validate(makeReview(120, 0, { detail: false }), { styleName: 'standard' }).ok, true);
});

test('gen enthusiastic allows one exclamation but rejects spam', () => {
  const ok = validate(makeReview(90, 0, { exclaim: true }), { styleName: 'enthusiastic' });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  const spam = validate(makeReview(90, 0) + ' Loved it!!!', { styleName: 'enthusiastic' });
  assert.equal(spam.ok, false);
  assert.equal(spam.reason, 'exclaim_spam');
  const tooMany = validate('Great! Really good! The staff were kind, the shape held up for two weeks, the price was fair and I am glad I went back again this month!', { styleName: 'enthusiastic' });
  assert.equal(tooMany.ok, false);
  assert.match(tooMany.reason, /^exclaim:/);
  // quick/standard do not allow exclamation at all
  assert.equal(validate(makeReview(50, 0, { exclaim: true }), { styleName: 'quick' }).ok, false);
  // emoji stays banned in every style
  assert.equal(validate(makeReview(50, 0) + ' 🙂', { styleName: 'quick' }).reason, 'emoji');
});

test('gen validate rejects short, cliche-stacked and repeated text in every style', () => {
  assert.equal(validate('Fine. It was fine. Nothing else to say.').ok, false);
  const stacked = validate(makeReview(120) + ' Amazing service, perfect staff, highly recommend.', { styleName: 'standard' });
  assert.equal(stacked.ok, false);
  const base = makeReview(120, 0);
  const again = validate(base, { styleName: 'standard', avoid: [base] });
  assert.equal(again.ok, false);
  assert.ok(['same_opening', 'similar_text'].includes(again.reason), again.reason);
});

test('gen generateOne uses the drawn style and accepts the first in-range review', async () => {
  const text = makeReview(50);
  const calls = [];
  const out = await generateOne({
    cfg: {}, alias: 'biz-x', rating: 5,
    style: { name: 'quick', minWords: 25, maxWords: 75, minSentences: 2, maxSentences: 3 },
    fetch: async (url, init) => { calls.push({ url, init }); return llmResponse([text]); },
  });
  assert.equal(out.style, 'quick');
  assert.equal(out.attempts, 1);
  assert.ok(out.words >= 25 && out.words <= 75, `words=${out.words}`);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /chat\/completions$/);
  assert.match(calls[0].init.headers.authorization, /^Bearer /);
  const sys = JSON.parse(calls[0].init.body).messages[0].content;
  assert.match(sys, /quick/i, 'per-style system prompt is sent');
});

test('gen generateOne retries an out-of-style candidate and keeps the style', async () => {
  let n = 0;
  const out = await generateOne({
    cfg: {}, alias: 'biz-x',
    style: { name: 'quick', minWords: 25, maxWords: 75, minSentences: 2, maxSentences: 3 },
    fetch: async () => llmResponse(n++ === 0 ? [makeReview(200)] : [makeReview(50)]),
  });
  assert.equal(out.attempts, 2);
  assert.equal(out.style, 'quick');
  assert.ok(wordCount(out.text) <= 75);
});

test('gen generateOne rejects an out-of-style review instead of silently downgrading', async () => {
  await assert.rejects(
    generateOne({
      cfg: {}, alias: 'biz-x',
      style: { name: 'quick', minWords: 25, maxWords: 75, minSentences: 2, maxSentences: 3 },
      fetch: async () => llmResponse([makeReview(140)]),
    }),
    (e) => e instanceof AppError && e.code === CODES.NO_TEXT && !/style:'off'/.test(String(e.message)),
  );
});

test('gen generateOne hard-fails with NO_TEXT when nothing is usable', async () => {
  await assert.rejects(
    generateOne({
      cfg: {}, alias: 'biz-x',
      style: { name: 'quick', minWords: 25, maxWords: 75, minSentences: 2, maxSentences: 3 },
      fetch: async () => llmResponse(['Way too short.']),
    }),
    (e) => e instanceof AppError && e.code === CODES.NO_TEXT,
  );
});

test('gen missing key is a config error, unreachable provider is LLM_ERROR', async () => {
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
  await assert.rejects(
    generateOne({
      cfg: {}, alias: 'biz-x',
      fetch: async () => { throw new Error('ECONNREFUSED'); },
    }),
    (e) => e instanceof AppError && e.code === CODES.LLM_ERROR,
  );
});

test('gen generateMany batches distinct reviews and feeds them back as avoid', async () => {
  const bodies = [makeReview(50, 0), makeReview(60, 1), makeReview(55, 2)];
  let i = 0;
  const out = await generateMany({
    cfg: {}, alias: 'biz-x', count: 2,
    style: { name: 'quick', minWords: 25, maxWords: 75, minSentences: 2, maxSentences: 3 },
    fetch: async () => llmResponse([bodies[Math.min(i++, bodies.length - 1)]]),
  });
  assert.equal(out.length, 2);
  assert.notEqual(out[0].text, out[1].text);
});

test('gen parses fenced/prose JSON and keeps a single exclamation mark', () => {
  assert.deepEqual(parseReviews('```json\n{"reviews":["a!","b"]}\n```'), ['a!', 'b']);
  assert.deepEqual(parseReviews('sure: {"reviews":["x?","y!"]}'), ['x?', 'y!']);
  assert.equal(clean('  "Great!"  '), 'Great!');
  assert.equal(clean('Great!!!'), 'Great!');
  assert.equal(clean('no period'), 'no period.');
});

test('gen --out line format round-trips through parseTargetsFile', () => {
  const line = toTargetsLine({ alias: 'biz-x', rating: 4, text: 'Short and sweet. It worked out fine.' });
  assert.equal(line, 'biz-x|1|4|Short and sweet. It worked out fine.');
  const dir = tmpDir('gen-out');
  const file = path.join(dir, 'targets.txt');
  fs.writeFileSync(file, line + '\n' + toTargetsLine({ alias: 'biz-y', rating: 5, text: TEXT }) + '\n');
  const parsed = parseTargetsFile(file, null, null);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].alias, 'biz-x');
  assert.equal(parsed[0].rating, 4);
  assert.equal(parsed[0].texts[0].text, 'Short and sweet. It worked out fine.');
  assert.equal(parsed[1].alias, 'biz-y');
  assert.equal(parsed[1].texts[0].text, TEXT);
});

test('gen command exposes --out/--targets-out and dry-run draws styles without the LLM', () => {
  const parsed = parse(['gen', '--alias', 'biz-x', '--count', '2', '--out', 'targets.txt', '--json']);
  assert.equal(parsed.cmd, 'gen');
  assert.equal(parsed.flags.out, 'targets.txt');
  const alias = parse(['gen', '--alias', 'biz-x', '--targets-out', 't.txt', '--json']);
  assert.equal(alias.flags.targetsOut, 't.txt');
  assert.match(usageText(), /gen\s+generate review text/);
  const res = runCli(['gen', '--alias', 'biz-x', '--count', '2', '--dry-run', '--json', '--data', tmpDir('gen-dry')]);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.deepEqual(res.json.data.styles.map(s => s.name).length, 2);
  assert.equal(res.json.summary.mode, 'dry-run');
});

test('batch refuses --text auto above 3 jobs and points at gen --out', () => {
  const dir = tmpDir('batch-auto-guard');
  const res = runCli(['batch', '--text', 'auto', '--limit', '10', '--offline', '--json', '--data', dir]);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.equal(res.json.code, 'USAGE_ERROR');
  assert.match(res.json.error.message, /capped at --limit 3/);
  assert.match(res.json.error.hint, /gen --alias .* --out/);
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

test('legacy pickBand still maps onto a style name', () => {
  const band = pickBand({}, () => 0);
  assert.equal(band.band, 'quick');
  assert.deepEqual([band.min, band.max], [25, 75]);
});


// ---------- Commit 5: prompt context / rating empathy / no style downgrade ----------

test('a 2-star review gets disappointment instructions, not praise', async () => {
  const calls = [];
  await generateOne({
    cfg: {}, alias: 'biz-x', rating: 2,
    style: { name: 'standard', minWords: 75, maxWords: 160, minSentences: 4, maxSentences: 7 },
    fetch: async (url, init) => { calls.push(init); return llmResponse([makeReview(120)]); },
  });
  const sys = JSON.parse(calls[0].body).messages[0].content;
  assert.match(sys, /1-2 stars/i);
  assert.match(sys, /disappointed/i);
  assert.doesNotMatch(sys, /4-5 stars\. Positive/);
});

test('the prompt carries business/category/city/visit moment/persona/cross-metro/avoid', async () => {
  const calls = [];
  const avoid = ['an older review body that must not be repeated verbatim'];
  await generateOne({
    cfg: {}, alias: 'biz-x', rating: 5, name: 'Paradise Nails', category: 'Nail Salons',
    city: 'Beaverton', timeContext: 'Sunday evening', persona: { tone: 'blunt', age: 41 },
    isCrossMetro: true, avoid,
    style: { name: 'standard', minWords: 75, maxWords: 160, minSentences: 4, maxSentences: 7 },
    fetch: async (url, init) => { calls.push(init); return llmResponse([makeReview(120)]); },
  });
  const user = JSON.parse(calls[0].body).messages[1].content;
  assert.match(user, /Paradise Nails/);
  assert.match(user, /Nail Salons/);
  assert.match(user, /Beaverton/);
  assert.match(user, /Sunday evening/);
  assert.match(user, /persona/i);
  assert.match(user, /out of town/i);
  assert.match(user, /older review body/);
});

test('genContext samples a visit from real hours and pulls account persona/history', () => {
  const dir = tmpDir('gen-context');
  const { Bridge } = require('../src/state/bridge');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.upsertAccount({
      email: 'ctx@example.com', pass: 'p', state: 'valid', city: 'Houston', tz: 'America/Chicago',
      stickyProxyId: 'p1', reviewCount: 9, ageDays: 400, personaJson: { tone: 'dry' },
    });
    bridge.upsertTarget({ alias: 'biz-ctx', biz: 'CTX', name: 'Ctx Nails', city: 'Beaverton', category: 'Nail Salons', reviewCount: 20, hoursJson: JSON.stringify({ open: 18, close: 23, days: [0, 1, 2, 3, 4, 5, 6] }) });
    bridge.seedItems([{ account: 'ctx@example.com', target: 'biz-old', payload: { alias: 'biz-old', text: TEXT } }]);
    const ctx = { bridge };
    const g = genContext(ctx, 'biz-ctx', 5);
    assert.equal(g.name, 'Ctx Nails');
    assert.equal(g.category, 'Nail Salons');
    assert.equal(g.city, 'Beaverton');
    assert.deepEqual(g.persona, { tone: 'dry' });
    assert.equal(g.isCrossMetro, true, 'Houston account reviewing Beaverton is cross-metro');
    assert.ok(g.timeVisited > 0);
    assert.match(String(g.timeContext), /evening|night|afternoon|lunchtime|morning/);
  } finally { bridge.close(); }
});
