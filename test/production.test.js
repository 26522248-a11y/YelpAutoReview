'use strict';
const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { loadInput } = require('../lib/input');
const { retry } = require('../lib/retry');
const CONFIG = require('../lib/config');

const tmp = (name, body) => { const p = path.join(os.tmpdir(), `yar-${Date.now()}-${name}`); fs.writeFileSync(p, body); return p; };

test('input: json orders + accounts + proxies', () => {
  const f = tmp('in.json', JSON.stringify({ orders: [{ url: 'https://www.yelp.com/biz/x-y', count: 3 }], accounts: ['a@b.com:pw'], proxies: ['1.2.3.4:8080:u:p'] }));
  const d = loadInput(f); fs.unlinkSync(f);
  assert.equal(d.orders.length, 1);
  assert.equal(d.orders[0].alias, 'x-y');
  assert.equal(d.orders[0].count, 3);
  assert.deepEqual(d.accounts, ['a@b.com:pw']);
  assert.equal(d.proxies.length, 1);
});

test('input: csv with comments + quoted text', () => {
  const f = tmp('in.csv', '# comment\nurl,count,perDay,rating,text\nhttps://www.yelp.com/biz/a-b,2,1,5,"Great, clean and quick"\n');
  const d = loadInput(f); fs.unlinkSync(f);
  assert.equal(d.orders[0].alias, 'a-b');
  assert.equal(d.orders[0].count, 2);
  assert.equal(d.orders[0].texts[0].text, 'Great, clean and quick');
});

test('input: txt account list vs order list', () => {
  const acc = tmp('acc.txt', 'a@b.com:pw1\nc@d.com:pw2\n');
  const ord = tmp('ord.txt', 'https://www.yelp.com/biz/a-b|2|1\n');
  const d1 = loadInput(acc), d2 = loadInput(ord);
  fs.unlinkSync(acc); fs.unlinkSync(ord);
  assert.equal(d1.accounts.length, 2);
  assert.equal(d2.orders[0].count, 2);
});

test('retry: succeeds after transient failures', async () => {
  let n = 0;
  const out = await retry(async () => { n++; if (n < 3) throw new Error('ECONNRESET'); return 'ok'; }, { retries: 3, baseMs: 1, maxMs: 5 });
  assert.equal(out, 'ok'); assert.equal(n, 3);
});

test('retry: throws after exhausting', async () => {
  await assert.rejects(() => retry(async () => { throw new Error('ETIMEDOUT'); }, { retries: 1, baseMs: 1, maxMs: 2 }), /ETIMEDOUT/);
});

test('config: yaml + .env overrides', () => {
  const y = tmp('cfg.yaml', 'spreadsheetId: from-yaml\nllm:\n  model: yaml-model\noptions:\n  peakOnly: true\n');
  const e = tmp('.env', 'LLM_API_KEY=secret\nLLM_MODEL=env-model\nSPREADSHEET_ID=from-env\n');
  process.env.LLM_API_KEY = ''; // ensure file wins via dotenv override
  const c = CONFIG.load({ configPath: y, envPath: e });
  fs.unlinkSync(y); fs.unlinkSync(e);
  assert.equal(c.spreadsheetId, 'from-env');
  assert.equal(c.llm.apiKey, 'secret');
  assert.equal(c.llm.model, 'env-model');
  assert.ok(c._meta.configPath.endsWith('cfg.yaml'));
});
