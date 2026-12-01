'use strict';
// JSONL store, ghi append + upsert theo khóa. Không DB, không dependency.
const fs = require('fs'), path = require('path');

const DIR = path.join(__dirname, '..', 'data');
fs.mkdirSync(DIR, { recursive: true });
const f = n => path.join(DIR, n + '.jsonl');
const ts = () => new Date().toISOString();

function read(name) {
  try {
    return fs.readFileSync(f(name), 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean).map(l => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
  } catch (e) { return []; }
}
function append(name, obj) { fs.appendFileSync(f(name), JSON.stringify({ ts: ts(), ...obj }) + '\n'); }
function write(name, rows) { fs.writeFileSync(f(name), rows.map(r => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '')); }
function upsert(name, keyFn, obj) {
  const rows = read(name), k = keyFn(obj), i = rows.findIndex(r => keyFn(r) === k);
  if (i >= 0) rows[i] = { ...rows[i], ...obj, ts: ts() }; else rows.push({ ts: ts(), ...obj });
  write(name, rows); return obj;
}
function find(name, pred) { return read(name).find(pred); }
function filter(name, pred) { return read(name).filter(pred); }
const uid = p => p + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

module.exports = { read, append, write, upsert, find, filter, uid, DIR };
