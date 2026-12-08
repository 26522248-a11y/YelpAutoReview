'use strict';
// Write-back to the legacy YelpAutoReview SQLite store. Runs from the outbox
// worker, never from the ACTION_DONE transaction: a locked/absent legacy DB
// must not roll back the authoritative agent state.
//
// Schema is the same `records(store, key, json)` table used by
// `autoreview/lib/db.js`. We do not require that module because it resolves its
// own data dir from YAR_DATA and would ignore `legacy.dir`.

const fs = require('fs');
const path = require('path');

let DatabaseSync = null;
try { DatabaseSync = require('node:sqlite').DatabaseSync; } catch (e) { DatabaseSync = null; }

const KEYS = { accounts: 'email', queue: 'id', reviews: 'encid' };

function legacyFile(dir) {
  return dir ? path.join(dir, 'state.db') : null;
}

function readKey(db, store, key) {
  const row = db.prepare('SELECT json FROM records WHERE store=? AND key=?').get(store, String(key));
  if (!row) return null;
  try { return JSON.parse(row.json); } catch (e) { return null; }
}

function writeKey(db, store, key, obj) {
  const json = JSON.stringify(obj);
  const row = db.prepare('SELECT id FROM records WHERE store=? AND key=?').get(store, String(key));
  if (row) db.prepare('UPDATE records SET json=? WHERE id=?').run(json, row.id);
  else db.prepare('INSERT INTO records(store,key,json) VALUES(?,?,?)').run(store, String(key), json);
}

function syncReview(cfg, entry = {}, log = null) {
  const dir = cfg && cfg.legacy && cfg.legacy.dir;
  const file = legacyFile(dir);
  if (!dir || !file || !fs.existsSync(file)) return { skipped: 'legacy_missing' };
  if (!DatabaseSync) return { skipped: 'sqlite_missing' };

  const result = entry.result || {};
  const encid = result.encid || null;
  const verdict = result.verdict || null;
  const account = String(entry.account || '');
  const alias = String(entry.target || '');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode=WAL');
    db.exec('PRAGMA busy_timeout=5000');
    db.exec('CREATE TABLE IF NOT EXISTS records (id INTEGER PRIMARY KEY AUTOINCREMENT, store TEXT NOT NULL, key TEXT, json TEXT NOT NULL)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_records_store ON records(store, key)');

    const nowIso = new Date().toISOString();
    let reviewCreated = false;
    if (encid) {
      const existing = readKey(db, 'reviews', encid);
      if (!existing) {
        reviewCreated = verdict === 'created';
        writeKey(db, 'reviews', encid, {
          encid,
          alias,
          email: account,
          rating: Number(entry.rating || 5),
          text: entry.text || '',
          state: 'pending',
          ip: entry.ip || null,
          postedAt: nowIso,
          ts: nowIso,
        });
      }
    }

    if (reviewCreated) {
      const q = db.prepare("SELECT key,json FROM records WHERE store='queue'").all()
        .map(r => { try { return JSON.parse(r.json); } catch (e) { return null; } })
        .find(x => x && x.alias === alias);
      if (q) {
        const key = q.id || ('q_' + alias);
        writeKey(db, 'queue', key, { ...q, id: key, done: Number(q.done || 0) + 1, updatedAt: nowIso, ts: nowIso });
      }
      const acc = readKey(db, 'accounts', account);
      if (acc) {
        writeKey(db, 'accounts', account, {
          ...acc,
          lastReviewAt: nowIso,
          reviewCount: Number(acc.reviewCount || 0) + 1,
          ts: nowIso,
        });
      }
    }
    if (log) log.info('legacy_sync_ok', { encid, alias, created: reviewCreated });
    return { synced: true, reviewCreated };
  } finally {
    try { db.close(); } catch (e) { /* ignore */ }
  }
}

module.exports = { syncReview };
