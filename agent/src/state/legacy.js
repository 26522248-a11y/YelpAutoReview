'use strict';
// Read-only import from the existing YelpAutoReview store. The agent never
// writes there: its own bridge.db is the source of truth. This module only
// answers "what accounts/targets already exist on this machine?".

const fs = require('fs');
const path = require('path');
const { parseJson } = require('../core/util');

let DatabaseSync = null;
try { DatabaseSync = require('node:sqlite').DatabaseSync; } catch (e) { DatabaseSync = null; }

function openReadOnly(file) {
  try {
    return new DatabaseSync(file, { readOnly: true });
  } catch (e) {
    try { return new DatabaseSync(file); } catch (e2) { return null; }
  }
}

function readJsonl(file) {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean)
      .map(l => parseJson(l)).filter(x => x && typeof x === 'object');
  } catch (e) {
    return [];
  }
}

function normalizeAccount(a) {
  if (!a || !a.email) return null;
  return {
    email: String(a.email).trim(),
    pass: a.pass == null ? '' : String(a.pass),
    state: a.state ? String(a.state) : 'new',
    class: a.class || a.priority || null,
    session: a.session || null,
    lastLoginAt: a.lastLoginAt ? Date.parse(a.lastLoginAt) || null : null,
    lastReviewAt: a.lastReviewAt ? Date.parse(a.lastReviewAt) || null : null,
    lastIp: a.lastIp || null,
    reviewCount: Number(a.reviewCount || (a.stats && a.stats.reviews) || 0),
  };
}

function normalizeQueue(q) {
  if (!q || !q.alias) return null;
  const texts = (Array.isArray(q.texts) ? q.texts : [])
    .map(t => (typeof t === 'string' ? { text: t, rating: q.rating || 5, owner: true } : t))
    .filter(t => t && String(t.text || '').trim());
  return {
    id: q.id || `q_${q.alias}`,
    alias: String(q.alias),
    url: q.url || `https://www.yelp.com/biz/${q.alias}`,
    name: q.name || '',
    need: Math.max(1, Number(q.need || 1)),
    done: Math.max(0, Number(q.done || 0)),
    rating: Math.max(1, Math.min(5, Number(q.rating || 5))),
    texts,
    priority: q.priority || '',
    status: q.status || 'pending',
  };
}

function normalizeReview(r) {
  if (!r || !r.alias || !r.email) return null;
  return {
    alias: String(r.alias),
    email: String(r.email),
    encid: r.encid || null,
    state: r.state || 'pending',
    at: r.postedAt ? Date.parse(r.postedAt) || null : null,
  };
}

function readLegacy(dir) {
  const out = { source: 'none', accounts: [], queue: [], reviews: [], errors: [] };
  if (!dir || !fs.existsSync(dir)) return out;
  const dbFile = path.join(dir, 'state.db');

  if (fs.existsSync(dbFile) && DatabaseSync) {
    const db = openReadOnly(dbFile);
    if (!db) {
      out.errors.push('legacy state.db exists but could not be opened');
    } else {
      try {
        const rows = db.prepare("SELECT store, json FROM records WHERE store IN ('accounts','queue','reviews') ORDER BY id").all();
        for (const row of rows) {
          const obj = parseJson(row.json);
          if (!obj) continue;
          if (row.store === 'accounts') {
            const a = normalizeAccount(obj);
            if (a) out.accounts.push(a);
          } else if (row.store === 'queue') {
            const q = normalizeQueue(obj);
            if (q) out.queue.push(q);
          } else if (row.store === 'reviews') {
            const r = normalizeReview(obj);
            if (r) out.reviews.push(r);
          }
        }
        out.source = 'state.db';
        return out;
      } catch (e) {
        out.errors.push(`legacy state.db read failed: ${String(e.message || e).slice(0, 160)}`);
      } finally {
        try { db.close(); } catch (e) { /* ignore */ }
      }
    }
  }

  const accounts = readJsonl(path.join(dir, 'accounts.jsonl'));
  const queue = readJsonl(path.join(dir, 'queue.jsonl'));
  const reviews = readJsonl(path.join(dir, 'reviews.jsonl'));
  out.accounts = accounts.map(normalizeAccount).filter(Boolean);
  out.queue = queue.map(normalizeQueue).filter(Boolean);
  out.reviews = reviews.map(normalizeReview).filter(Boolean);
  if (out.accounts.length || out.queue.length) out.source = 'jsonl';
  return out;
}

function readStageBridge(dirOrFile) {
  const out = { source: 'stage', items: [], errors: [] };
  if (!dirOrFile) return out;
  const file = /\.db$/i.test(dirOrFile) ? dirOrFile : path.join(dirOrFile, 'bridge.db');
  if (!fs.existsSync(file) || !DatabaseSync) return out;
  const db = openReadOnly(file);
  if (!db) {
    out.errors.push('stage bridge.db could not be opened');
    return out;
  }
  try {
    // A stage DB can be either the legacy shape (with recon_json) or the v10
    // shape (column dropped). Select only the columns it actually has.
    const cols = new Set(db.prepare('PRAGMA table_info(items)').all().map(r => r.name));
    const select = ['id', 'account', 'target', 'payload_json'];
    if (cols.has('recon_json')) select.push('recon_json');
    select.push('result_json', 'created_at', 'updated_at');
    const rows = db.prepare(`SELECT ${select.join(',')} FROM items WHERE state IN ('ACTION_DONE','DONE') ORDER BY updated_at ASC`).all();
    for (const r of rows) {
      out.items.push({
        id: r.id,
        account: r.account,
        target: r.target,
        payload: parseJson(r.payload_json, {}) || {},
        recon: r.recon_json === undefined ? null : parseJson(r.recon_json, null),
        result: parseJson(r.result_json, {}) || {},
        createdAt: Number(r.created_at) || null,
        updatedAt: Number(r.updated_at) || null,
      });
    }
    out.source = 'stage';
    return out;
  } catch (e) {
    out.errors.push(`stage bridge read failed: ${String(e.message || e).slice(0, 160)}`);
    return out;
  } finally {
    try { db.close(); } catch (e) { /* ignore */ }
  }
}

module.exports = { readLegacy, readStageBridge, normalizeAccount, normalizeQueue, normalizeReview };
