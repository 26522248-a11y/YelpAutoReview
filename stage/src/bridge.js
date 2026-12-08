'use strict';
// STATE BRIDGE — SQLite WAL. Tầng 1 chỉ ghi, Tầng 2 chỉ đọc/ghi kết quả.
// Mọi chuyển trạng thái là 1 transaction; lease có TTL và được sweeper thu hồi.
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { now } = require('./util');

let DatabaseSync = null;
try { DatabaseSync = require('node:sqlite').DatabaseSync; } catch (e) { DatabaseSync = null; }

const RECON_STATES = ['NEW', 'RECON_FAILED'];
const ACTION_STATES = ['RECON_PASSED', 'ACTION_RETRY'];

const TRANSITIONS = {
  NEW: ['RECON_LOCKED'],
  RECON_LOCKED: ['RECON_PASSED', 'RECON_FAILED', 'QUARANTINE', 'NEW'],
  RECON_FAILED: ['RECON_LOCKED', 'QUARANTINE'],
  RECON_PASSED: ['ACTION_LOCKED', 'NEW', 'QUARANTINE'],
  ACTION_LOCKED: ['ACTION_DONE', 'ACTION_RETRY', 'QUARANTINE', 'NEW'],
  ACTION_RETRY: ['ACTION_LOCKED', 'NEW', 'QUARANTINE'],
  ACTION_DONE: ['RECON_PASSED'],       // re-audit thủ công
  QUARANTINE: ['NEW'],                 // release thủ công
};

const JSON_COLS = ['session_json', 'recon_json', 'result_json', 'payload_json'];

function idOf(account, target) {
  return crypto.createHash('sha1').update(String(account) + '\u0000' + String(target)).digest('hex').slice(0, 20);
}

class Bridge {
  constructor(file, opts = {}) {
    if (!DatabaseSync) throw new Error('Node >= 22.5 với node:sqlite là bắt buộc');
    this.file = file;
    this.leaseReconMs = Number(opts.leaseReconMs ?? 120000);
    this.leaseActionMs = Number(opts.leaseActionMs ?? 180000);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode=WAL');
    this.db.exec('PRAGMA synchronous=NORMAL');
    this.db.exec('PRAGMA busy_timeout=' + Number(opts.busyTimeoutMs ?? 5000));
    this.db.exec('PRAGMA foreign_keys=ON');
    this.init();
  }

  init() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY,
        account TEXT NOT NULL,
        target TEXT NOT NULL,
        state TEXT NOT NULL,
        attempts_recon INTEGER NOT NULL DEFAULT 0,
        attempts_action INTEGER NOT NULL DEFAULT 0,
        lease_owner TEXT,
        lease_until INTEGER,
        next_run_at INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT,
        session_json TEXT,
        recon_json TEXT,
        result_json TEXT,
        error_code TEXT,
        error_msg TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(account, target)
      );
      CREATE INDEX IF NOT EXISTS idx_items_claim ON items(state, next_run_at, lease_until);
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        item_id TEXT,
        stage TEXT,
        type TEXT NOT NULL,
        code TEXT,
        data TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
    `);
  }

  close() { try { this.db.close(); } catch (e) {} }

  _tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const out = fn(); this.db.exec('COMMIT'); return out; }
    catch (e) { try { this.db.exec('ROLLBACK'); } catch (x) {} throw e; }
  }

  _row(r) {
    if (!r) return null;
    const o = { ...r };
    for (const c of JSON_COLS) { if (o[c] != null) { try { o[c.replace(/_json$/, '')] = JSON.parse(o[c]); } catch (e) { o[c.replace(/_json$/, '')] = null; } } }
    o.attempts_recon = Number(o.attempts_recon || 0);
    o.attempts_action = Number(o.attempts_action || 0);
    return o;
  }

  _event(itemId, stage, type, code, data) {
    try {
      this.db.prepare('INSERT INTO events(ts,item_id,stage,type,code,data) VALUES (?,?,?,?,?,?)')
        .run(now(), itemId || null, stage || null, type, code || null, data ? JSON.stringify(data).slice(0, 2000) : null);
    } catch (e) {}
  }

  seed(items) {
    const t = now();
    let added = 0, skipped = 0;
    this._tx(() => {
      const ins = this.db.prepare(`INSERT OR IGNORE INTO items
        (id,account,target,state,next_run_at,payload_json,created_at,updated_at)
        VALUES (?,?,?, 'NEW', 0, ?, ?, ?)`);
      for (const it of items) {
        const r = ins.run(idOf(it.account, it.target), it.account, it.target, JSON.stringify(it.payload || {}), t, t);
        if (r.changes) added++; else skipped++;
      }
    });
    this._event(null, 'seed', 'SEED', null, { added, skipped });
    return { added, skipped };
  }

  get(id) { return this._row(this.db.prepare('SELECT * FROM items WHERE id=?').get(String(id))); }
  byAccountTarget(account, target) { return this._row(this.db.prepare('SELECT * FROM items WHERE account=? AND target=?').get(account, target)); }

  // Claim nguyên tử: SELECT + UPDATE trong BEGIN IMMEDIATE, kiểm tra state cũ để chống race.
  claim(stage, owner) {
    const states = stage === 'recon' ? RECON_STATES : ACTION_STATES;
    const lock = stage === 'recon' ? 'RECON_LOCKED' : 'ACTION_LOCKED';
    const attemptCol = stage === 'recon' ? 'attempts_recon' : 'attempts_action';
    const leaseMs = stage === 'recon' ? this.leaseReconMs : this.leaseActionMs;
    const t = now();
    for (let tries = 0; tries < 4; tries++) {
      const out = this._tx(() => {
        const row = this.db.prepare(`SELECT * FROM items
          WHERE state IN (?,?) AND next_run_at<=? AND (lease_until IS NULL OR lease_until<?)
          ORDER BY next_run_at ASC, updated_at ASC LIMIT 1`).get(states[0], states[1], t, t);
        if (!row) return null;
        const r = this.db.prepare(`UPDATE items SET state=?, lease_owner=?, lease_until=?, ${attemptCol}=${attemptCol}+1, updated_at=?
          WHERE id=? AND state=?`).run(lock, owner, t + leaseMs, t, row.id, row.state);
        if (!r.changes) return null;
        return row.id;
      });
      if (out) {
        const item = this.get(out);
        this._event(out, stage, lock, null, { owner });
        return item;
      }
    }
    return null;
  }

  canGo(from, to) { return (TRANSITIONS[from] || []).includes(to); }

  _transition(id, fromStates, to, patch = {}) {
    const cols = ['state = ?', 'updated_at = ?'];
    const vals = [to, now()];
    for (const [k, v] of Object.entries(patch)) {
      cols.push(k + ' = ?');
      vals.push(v);
    }
    const where = fromStates && fromStates.length ? ` AND state IN (${fromStates.map(() => '?').join(',')})` : '';
    const r = this.db.prepare(`UPDATE items SET ${cols.join(', ')} WHERE id=?${where}`)
      .run(...vals, String(id), ...(fromStates || []));
    if (!r.changes) {
      const cur = this.get(id);
      throw new Error(`transition ${to} rejected for ${id} (current=${cur ? cur.state : 'missing'})`);
    }
    return args_get(this, id);
  }

  passRecon(id, { session, facts }) {
    return this._tx(() => {
      const r = this._transition(id, ['RECON_LOCKED'], 'RECON_PASSED', {
        session_json: JSON.stringify(session),
        recon_json: JSON.stringify(facts),
        lease_owner: null, lease_until: null, next_run_at: 0,
        error_code: null, error_msg: null,
      });
      this._event(id, 'recon', 'RECON_PASSED', null, { target: r.target, account: r.account });
      return r;
    });
  }

  failRecon(id, { code, message, nextRunAt, quarantine }) {
    return this._tx(() => {
      const to = quarantine ? 'QUARANTINE' : 'RECON_FAILED';
      const r = this._transition(id, ['RECON_LOCKED'], to, {
        lease_owner: null, lease_until: null,
        next_run_at: to === 'QUARANTINE' ? Number.MAX_SAFE_INTEGER : (nextRunAt || now()),
        error_code: code || 'UNKNOWN_ERROR', error_msg: String(message || '').slice(0, 500),
      });
      this._event(id, 'recon', to, code, { message: String(message || '').slice(0, 300) });
      return r;
    });
  }

  // Session hết hạn: trả item về NEW để Recon làm mới cookie (không phá kết quả cũ).
  expireSession(id, message, code = 'SESSION_EXPIRED') {
    return this._tx(() => {
      const r = this._transition(id, ['RECON_PASSED', 'ACTION_LOCKED', 'ACTION_RETRY'], 'NEW', {
        session_json: finalizeNull(), lease_owner: null, lease_until: null, next_run_at: now(),
        attempts_action: 0, error_code: code, error_msg: String(message || '').slice(0, 400),
      });
      this._event(id, 'action', 'SESSION_EXPIRED', code, { message: String(message || '').slice(0, 200) });
      return r;
    });
  }

  completeAction(id, result) {
    return this._tx(() => {
      const r = this._transition(id, ['ACTION_LOCKED'], 'ACTION_DONE', {
        result_json: JSON.stringify(result || {}),
        lease_owner: null, lease_until: null, next_run_at: 0,
        error_code: null, error_msg: null,
      });
      this._event(id, 'action', 'ACTION_DONE', null, { encid: result && result.encid, verdict: result && result.verdict, simulated: !!(result && result.simulated) });
      return r;
    });
  }

  retryAction(id, { code, message, nextRunAt }) {
    return this._tx(() => {
      const r = this._transition(id, ['ACTION_LOCKED'], 'ACTION_RETRY', {
        lease_owner: null, lease_until: null, next_run_at: nextRunAt || now(),
        error_code: code || 'UNKNOWN_ERROR', error_msg: String(message || '').slice(0, 500),
      });
      this._event(id, 'action', 'ACTION_RETRY', code, { message: String(message || '').slice(0, 300), nextRunAt });
      return r;
    });
  }

  quarantine(id, { code, message, stage }) {
    return this._tx(() => {
      const cur = this.get(id);
      if (!cur) throw new Error('missing ' + id);
      const to = 'QUARANTINE';
      if (!this.canGo(cur.state, to)) throw new Error(`cannot quarantine from ${cur.state}`);
      const r = this._transition(id, [cur.state], to, {
        lease_owner: null, lease_until: null, next_run_at: Number.MAX_SAFE_INTEGER,
        error_code: code || 'UNKNOWN_ERROR', error_msg: String(message || '').slice(0, 500),
      });
      this._event(id, stage || 'bridge', 'QUARANTINE', code, { from: cur.state, message: String(message || '').slice(0, 300) });
      return r;
    });
  }

  reset(id) {
    return this._tx(() => {
      const cur = this.get(id);
      if (!cur) throw new Error('missing ' + id);
      const r = this._transition(id, [cur.state], 'NEW', {
        lease_owner: null, lease_until: null, next_run_at: now(), session_json: finalizeNull(),
        attempts_recon: 0, attempts_action: 0, error_code: null, error_msg: null, result_json: finalizeNull(),
      });
      this._event(id, 'manual', 'RESET', null, { from: cur.state });
      return r;
    });
  }

  // Thu hồi lease quá hạn. RECON_LOCKED -> NEW; ACTION_LOCKED -> ACTION_RETRY.
  sweep() {
    const t = now();
    const rows = this.db.prepare('SELECT id,state,lease_owner,lease_until FROM items WHERE lease_until IS NOT NULL AND lease_until < ?').all(t);
    let recovered = 0;
    for (const row of rows) {
      try {
        this._tx(() => {
          if (row.state === 'RECON_LOCKED') {
            this._transition(row.id, ['RECON_LOCKED'], 'NEW', {
              lease_owner: null, lease_until: null, next_run_at: t,
              error_code: 'LEASE_EXPIRED', error_msg: `recon lease expired (${row.lease_owner})`,
            });
          } else if (row.state === 'ACTION_LOCKED') {
            this._transition(row.id, ['ACTION_LOCKED'], 'ACTION_RETRY', {
              lease_owner: null, lease_until: null, next_run_at: t + 1500,
              error_code: 'LEASE_EXPIRED', error_msg: `action lease expired (${row.lease_owner})`,
            });
          }
          this._event(row.id, row.state === 'RECON_LOCKED' ? 'recon' : 'action', 'LEASE_RECLAIMED', 'LEASE_EXPIRED', { owner: row.lease_owner });
        });
        recovered++;
      } catch (e) {}
    }
    return recovered;
  }

  stats() {
    const byState = {};
    for (const r of this.db.prepare('SELECT state, COUNT(*) n FROM items GROUP BY state').all()) byState[r.state] = r.n;
    const leased = this.db.prepare('SELECT COUNT(*) n FROM items WHERE lease_until IS NOT NULL AND lease_until > ?').get(now()).n;
    const expiredLeases = this.db.prepare('SELECT COUNT(*) n FROM items WHERE lease_until IS NOT NULL AND lease_until <= ?').get(now()).n;
    const errs = {};
    for (const r of this.db.prepare("SELECT error_code, COUNT(*) n FROM items WHERE error_code IS NOT NULL GROUP BY error_code ORDER BY n DESC LIMIT 10").all()) errs[r.error_code] = r.n;
    return { total: this.db.prepare('SELECT COUNT(*) n FROM items').get().n, byState, leased, expiredLeases, errors: errs };
  }

  recentEvents(limit = 50) {
    return this.db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT ?').all(Number(limit) || 50).map(r => {
      if (r.data) { try { r.data = JSON.parse(r.data); } catch (e) {} }
      return r;
    });
  }
}

// SQLite không nhận undefined; dùng null.
function finalizeNull() { return null; }
function args_get(bridge, id) { return bridge.get(id); }

module.exports = { Bridge, TRANSITIONS, idOf, RECON_STATES, ACTION_STATES };
