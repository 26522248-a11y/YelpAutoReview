'use strict';
// Kho trạng thái dạng DB (SQLite, node:sqlite built-in). Nguồn sự thật duy nhất của máy.
// Mỗi bản ghi lưu JSON + khoá nghiệp vụ; JSONL chỉ là bản mirror để backup/export.
const fs = require('fs'), path = require('path');
const DIR = process.env.YAR_DATA || path.join(__dirname, '..', 'data');
const FILE = path.join(DIR, 'state.db');
const KEYS = { accounts: 'email', queue: 'id', jobs: 'jobId', reviews: 'encid', events: null, proxyHealth: 'key', checkruns: null };

let DatabaseSync = null;
try { DatabaseSync = require('node:sqlite').DatabaseSync; } catch (e) { DatabaseSync = null; }

let db = null, unavailable = false;
const dirty = new Set();

function open() {
  if (db || unavailable) return db;
  if (!DatabaseSync) { unavailable = true; return null; }
  try {
    fs.mkdirSync(DIR, { recursive: true });
    db = new DatabaseSync(FILE);
    db.exec('PRAGMA journal_mode=WAL');
    db.exec('PRAGMA synchronous=NORMAL');
    db.exec('PRAGMA busy_timeout=5000');
    db.exec('PRAGMA wal_autocheckpoint=1000');
    db.exec('PRAGMA temp_store=MEMORY');
    db.exec('PRAGMA cache_size=-16000');
    db.exec('CREATE TABLE IF NOT EXISTS records (id INTEGER PRIMARY KEY AUTOINCREMENT, store TEXT NOT NULL, key TEXT, json TEXT NOT NULL)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_records_store ON records(store, key)');
    db.exec('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)');
    migrate();
    return db;
  } catch (e) { unavailable = true; db = null; return null; }
}

// Nạp JSONL cũ vào DB lần đầu (chỉ khi store còn rỗng).
function migrate() {
  for (const store of Object.keys(KEYS)) {
    const n = db.prepare('SELECT COUNT(*) AS n FROM records WHERE store = ?').get(store).n;
    if (n) continue;
    const f = path.join(DIR, store + '.jsonl');
    if (!fs.existsSync(f)) continue;
    const rows = fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
    insertMany(store, rows);
  }
}

function insertMany(store, rows) {
  const ins = db.prepare('INSERT INTO records (store, key, json) VALUES (?, ?, ?)');
  const kf = KEYS[store];
  db.exec('BEGIN');
  try {
    for (const r of rows) ins.run(store, kf ? String(r[kf] ?? '') : null, JSON.stringify(r));
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

function readAll(store) {
  if (!open()) return null;
  return db.prepare('SELECT json FROM records WHERE store = ? ORDER BY id').all(store).map(r => { try { return JSON.parse(r.json); } catch (e) { return null; } }).filter(Boolean);
}

// Đọc 1 bản ghi theo khoá nghiệp vụ (dùng cho upsert O(1) thay vì readAll mỗi lần).
function getKey(store, key) {
  if (!open()) return null;
  const row = db.prepare('SELECT json FROM records WHERE store = ? AND key = ?').get(store, String(key));
  if (!row) return null;
  try { return JSON.parse(row.json); } catch (e) { return null; }
}

function replaceAll(store, rows) {
  if (!open()) return false;
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM records WHERE store = ?').run(store);
    const ins = db.prepare('INSERT INTO records (store, key, json) VALUES (?, ?, ?)');
    const kf = KEYS[store];
    for (const r of rows) ins.run(store, kf ? String(r[kf] ?? '') : null, JSON.stringify(r));
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  dirty.add(store);
  return true;
}

function put(store, obj) {
  if (!open()) return false;
  const kf = KEYS[store];
  const key = kf ? String(obj[kf] ?? '') : null;
  const json = JSON.stringify(obj);
  if (kf) {
    const row = db.prepare('SELECT id FROM records WHERE store = ? AND key = ?').get(store, key);
    if (row) db.prepare('UPDATE records SET json = ? WHERE id = ?').run(json, row.id);
    else db.prepare('INSERT INTO records (store, key, json) VALUES (?, ?, ?)').run(store, key, json);
  } else {
    db.prepare('INSERT INTO records (store, key, json) VALUES (?, ?, ?)').run(store, null, json);
  }
  dirty.add(store);
  return true;
}

function remove(store, key) {
  if (!open()) return false;
  db.prepare('DELETE FROM records WHERE store = ? AND key = ?').run(store, String(key));
  dirty.add(store);
  return true;
}

function counts() {
  if (!open()) return null;
  const out = {};
  for (const r of db.prepare('SELECT store, COUNT(*) AS n FROM records GROUP BY store').all()) out[r.store] = r.n;
  return out;
}

function metaGet(k) { if (!open()) return null; const r = db.prepare('SELECT v FROM meta WHERE k = ?').get(k); return r ? r.v : null; }
function metaSet(k, v) { if (!open()) return false; db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, String(v)); return true; }
function metaAll() { if (!open()) return null; const o = {}; for (const r of db.prepare('SELECT k, v FROM meta').all()) o[r.k] = r.v; return o; }

// Ghi mirror JSONL cho các store đã thay đổi (backup/export/con người đọc).
function flush() {
  if (!open()) return;
  for (const store of dirty) {
    let rows = readAll(store);
    // Mirror chỉ để đọc tay: cap store append-only để file không phình.
    if (store === 'events' && rows.length > 5000) rows = rows.slice(-5000);
    if (store === 'checkruns' && rows.length > 2000) rows = rows.slice(-2000);
    const f = path.join(DIR, store + '.jsonl'), tmp = f + '.tmp';
    fs.writeFileSync(tmp, rows.map(r => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
    try { fs.renameSync(tmp, f); } catch (e) { fs.writeFileSync(f, fs.readFileSync(tmp)); try { fs.unlinkSync(tmp); } catch (e2) {} }
  }
  dirty.clear();
}

function integrity() {
  if (!open()) return null;
  try { return db.exec('PRAGMA integrity_check'); } catch (e) { return e.message; }
}
function integrityOk() {
  if (!open()) return null;
  try { return db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok'; } catch (e) { return false; }
}
function close() { try { if (db) db.close(); } catch (e) {} db = null; dirty.clear(); }

// Xoá bản ghi theo predicate (dùng cho retention events/jobs/checkruns).
function prune(store, keepFn) {
  const rows = readAll(store);
  if (rows == null) return 0;
  const kept = rows.filter(keepFn);
  if (kept.length === rows.length) return 0;
  replaceAll(store, kept);
  return rows.length - kept.length;
}
// Nén DB định kỳ: checkpoint WAL + VACUUM + tối ưu query plan.
function vacuum() {
  if (!open()) return false;
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.exec('VACUUM'); db.exec('PRAGMA optimize'); return true; } catch (e) { return false; }
}
function size() {
  let n = 0;
  for (const f of [FILE, FILE + '-wal', FILE + '-shm']) { try { n += fs.statSync(f).size; } catch (e) {} }
  return n;
}

// Snapshot nhất quán (kể cả khi WAL đang mở) để backup hằng ngày.
function backup(dest) {
  if (!open()) return false;
  try {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    db.exec(`VACUUM INTO '${String(dest).replace(/'/g, "''")}'`);
    return true;
  } catch (e) { return false; }
}

module.exports = { DIRECTORY: DIR, FILE, KEYS, readAll, getKey, replaceAll, put, remove, counts, metaGet, metaSet, metaAll, flush, integrity, integrityOk, close, backup, prune, vacuum, size, available: () => !!(open()) };
