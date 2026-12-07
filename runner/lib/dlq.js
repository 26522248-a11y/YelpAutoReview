'use strict';
const path = require('path');
const { appendJsonl, readJsonl } = require('./fsx');

// Dead letter queue: rows that can never produce a verdict (bad input, exhausted retries)
// go here with a reason, so the rest of the list keeps running and nothing is silent.
function push(dir, items) {
  if (!items || !items.length) return 0;
  const file = path.join(dir, 'failed_items.jsonl');
  const seen = new Set(readJsonl(file).map(r => r.key).filter(Boolean));
  let added = 0;
  for (const it of items) {
    const key = `${it.credId || it.line || ''}|${it.reason}`;
    if (seen.has(key)) continue;
    seen.add(key);
    appendJsonl(file, { v: 1, ts: new Date().toISOString(), key, ...it });
    added++;
  }
  return added;
}

module.exports = { push };
