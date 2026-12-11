'use strict';
// SQLite WAL state bridge. The single source of truth across agent sessions.
// All transitions are single UPDATEs guarded by the expected previous state, so
// two workers (or a restarted agent) can never double-fire an action.

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { now, monoNow, sha256, truncate, pidAlive, atomicWrite } = require('../core/util');
const { redactDeep } = require('../core/redact');
const { AppError, CODES } = require('../core/errors');

let DatabaseSync = null;
try { DatabaseSync = require('node:sqlite').DatabaseSync; } catch (e) { DatabaseSync = null; }

const RECON_STATES = ['NEW', 'RECON_FAILED'];
const ACTION_STATES = ['RECON_PASSED', 'ACTION_RETRY'];
const ALL_STATES = ['NEW', 'RECON_LOCKED', 'RECON_PASSED', 'RECON_FAILED', 'ACTION_LOCKED', 'ACTION_DONE', 'ACTION_RETRY', 'QUARANTINE'];

function jsonOr(raw, fallback) {
  try { return raw ? JSON.parse(raw) : fallback; } catch (e) { return fallback; }
}

const TRANSITIONS = {
  NEW: ['RECON_LOCKED'],
  RECON_LOCKED: ['RECON_PASSED', 'RECON_FAILED', 'QUARANTINE', 'NEW'],
  RECON_FAILED: ['RECON_LOCKED', 'QUARANTINE'],
  RECON_PASSED: ['ACTION_LOCKED', 'NEW', 'QUARANTINE'],
  ACTION_LOCKED: ['ACTION_DONE', 'ACTION_RETRY', 'QUARANTINE', 'NEW', 'RECON_PASSED'],
  ACTION_RETRY: ['ACTION_LOCKED', 'NEW', 'QUARANTINE'],
  ACTION_DONE: ['RECON_PASSED'],
  QUARANTINE: ['NEW'],
};

const JSON_COLS = ['payload_json', 'session_json', 'recon_json', 'result_json', 'drift_json'];
const PATCH_COLS = new Set([
  'payload_json', 'session_json', 'recon_json', 'result_json', 'drift_json',
  'error_code', 'error_msg', 'next_run_at', 'lease_owner', 'lease_until',
  'lease_until_mono', 'lease_boot_id',
  'attempts_recon', 'attempts_action', 'priority',
  'defer_count', 'last_defer_reason',
]);

function idOf(account, target) {
  return crypto.createHash('sha1').update(`${account}\u0000${target}`).digest('hex').slice(0, 20);
}

function idemOf(account, target, biz, queueId, text) {
  return sha256(`${account}|${target}|${biz || ''}|${queueId || ''}|${sha1Text(text)}`).slice(0, 32);
}

function sha1Text(text) {
  return crypto.createHash('sha1').update(String(text || '')).digest('hex');
}

const bool = v => (v ? 1 : 0);
const num = v => (Number.isFinite(Number(v)) ? Number(v) : 0);
const nul = v => (v === undefined ? null : v);

class Bridge {
  constructor(file, opts = {}) {
    if (!DatabaseSync) {
      throw new AppError(CODES.CONFIG_ERROR, 'node:sqlite is required (Node >= 22.5, Node 24 recommended)', {
        hint: 'Install Node 24 LTS and run: node --version',
      });
    }
    this.file = file;
    this.leaseReconMs = Number(opts.leaseReconMs || 120000);
    this.leaseActionMs = Number(opts.leaseActionMs || 180000);
    this.outboxMax = Math.max(10, Number(opts.outboxMax || 1000));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode=WAL');
    this.db.exec('PRAGMA synchronous=NORMAL');
    this.db.exec('PRAGMA wal_autocheckpoint=1000');
    this.db.exec('PRAGMA journal_size_limit=67108864');
    this.db.exec(`PRAGMA busy_timeout=${Math.max(1000, Number(opts.busyTimeoutMs || 5000))}`);
    this.db.exec('PRAGMA foreign_keys=ON');
    this.init();
    this.bootId = this._bootId();
  }

  init() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY,
        account TEXT NOT NULL,
        target TEXT NOT NULL,
        state TEXT NOT NULL,
        idem_key TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 0,
        attempts_recon INTEGER NOT NULL DEFAULT 0,
        attempts_action INTEGER NOT NULL DEFAULT 0,
        lease_owner TEXT,
        lease_until INTEGER,
        lease_until_mono INTEGER,
        lease_boot_id TEXT,
        next_run_at INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT,
        session_json TEXT,
        recon_json TEXT,
        result_json TEXT,
        drift_json TEXT,
        error_code TEXT,
        error_msg TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(account, target),
        UNIQUE(idem_key)
      );
      DROP INDEX IF EXISTS idx_items_claim;
      DROP INDEX IF EXISTS idx_items_claim2;
      CREATE INDEX IF NOT EXISTS idx_items_account ON items(account, state);
      CREATE INDEX IF NOT EXISTS idx_items_account_lock ON items(account, state, lease_until);
      CREATE INDEX IF NOT EXISTS idx_items_updated ON items(updated_at);
      CREATE INDEX IF NOT EXISTS idx_items_lease ON items(lease_until);
      CREATE INDEX IF NOT EXISTS idx_items_lease_mono ON items(lease_boot_id, lease_until_mono);
      CREATE INDEX IF NOT EXISTS idx_items_claim4 ON items(state, priority DESC, next_run_at, updated_at);
      CREATE TABLE IF NOT EXISTS accounts (
        email TEXT PRIMARY KEY,
        pass TEXT,
        state TEXT,
        class TEXT,
        session_json TEXT,
        cookie_at INTEGER,
        last_login_at INTEGER,
        last_ip TEXT,
        review_count INTEGER NOT NULL DEFAULT 0,
        last_review_at INTEGER,
        last_action_at INTEGER,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS targets (
        alias TEXT PRIMARY KEY,
        biz TEXT,
        name TEXT,
        city TEXT,
        tz TEXT,
        last_action_at INTEGER,
        updated_at INTEGER NOT NULL
      );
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
      CREATE INDEX IF NOT EXISTS idx_events_item ON events(item_id, id);
      CREATE TABLE IF NOT EXISTS runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        cmd TEXT,
        mode TEXT,
        processed INTEGER NOT NULL DEFAULT 0,
        exit_code INTEGER,
        counters_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_runs_started ON runs(started_at);
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        type TEXT NOT NULL,
        payload TEXT,
        state TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL DEFAULT 0,
        last_error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_outbox_due ON outbox(state, next_at);
    `);
    try { this.db.exec('ALTER TABLE targets ADD COLUMN last_action_at INTEGER'); } catch (e) { /* already migrated */ }
    try { this.db.exec('ALTER TABLE accounts ADD COLUMN last_action_at INTEGER'); } catch (e) { /* already migrated */ }
    try { this.db.exec('ALTER TABLE items ADD COLUMN lease_until_mono INTEGER'); } catch (e) { /* already migrated */ }
    try { this.db.exec('ALTER TABLE items ADD COLUMN lease_boot_id TEXT'); } catch (e) { /* already migrated */ }
    this.migrateV5();
    const v = Number((this.db.prepare('PRAGMA user_version').get() || {}).user_version || 0);
    if (v < 6) this.db.exec('PRAGMA user_version=6');
  }

  // Idempotent column add: SQLite has no "ADD COLUMN IF NOT EXISTS", and a
  // rollout must survive a bridge that is already at the new shape.
  _hasColumn(table, col) {
    try {
      return this.db.prepare(`PRAGMA table_info(${table})`).all().some(r => r.name === col);
    } catch (e) {
      return false;
    }
  }

  _addColumn(table, col, ddl) {
    if (this._hasColumn(table, col)) return false;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
    return true;
  }

  // v5: anti-detection ledgers. Everything the plan calls M1/M2 lives here:
  // identity, session history, business pacing baseline, post-care calendar,
  // content audits, tier-scoped effort and gate state. Additive only, so an
  // existing bridge upgrades in place without touching item rows.
  migrateV5() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS account_identity (
        email TEXT PRIMARY KEY,
        tier INTEGER NOT NULL DEFAULT 0,
        age_days INTEGER,
        home_city TEXT,
        home_tz TEXT,
        home_locale TEXT,
        home_lat REAL,
        home_lon REAL,
        home_ip TEXT,
        home_asn TEXT,
        device_id TEXT,
        verified_email INTEGER NOT NULL DEFAULT 0,
        verified_phone INTEGER NOT NULL DEFAULT 0,
        hidden_rate REAL,
        reviews_total INTEGER NOT NULL DEFAULT 0,
        rating_entropy REAL,
        social_edges INTEGER NOT NULL DEFAULT 0,
        strikes INTEGER NOT NULL DEFAULT 0,
        asn_history TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS session_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        email TEXT,
        item_id TEXT,
        ip TEXT,
        asn TEXT,
        tz TEXT,
        locale TEXT,
        transport TEXT,
        ja3 TEXT,
        city TEXT,
        note TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_session_ledger_email ON session_ledger(email, ts);
      CREATE TABLE IF NOT EXISTS business_baseline (
        alias TEXT PRIMARY KEY,
        mu_90d REAL NOT NULL DEFAULT 0,
        reviews_90d INTEGER NOT NULL DEFAULT 0,
        reviews_total INTEGER NOT NULL DEFAULT 0,
        last_review_at INTEGER,
        risk_flag INTEGER NOT NULL DEFAULT 0,
        funnel_proxy REAL,
        cold INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS activity_plan (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT NOT NULL,
        day INTEGER NOT NULL,
        hour INTEGER NOT NULL,
        action TEXT NOT NULL,
        target TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        note TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_activity_plan_email ON activity_plan(email, day);
      CREATE INDEX IF NOT EXISTS idx_activity_plan_day ON activity_plan(day, status);
      CREATE TABLE IF NOT EXISTS content_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        item_id TEXT,
        account TEXT,
        target TEXT,
        verdict TEXT,
        score REAL,
        cosine REAL,
        reasons TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_content_audit_item ON content_audit(item_id);
      CREATE TABLE IF NOT EXISTS effort_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        day TEXT NOT NULL,
        package_id TEXT NOT NULL,
        tier INTEGER NOT NULL,
        pd REAL NOT NULL,
        owner TEXT,
        note TEXT
      );
      CREATE TABLE IF NOT EXISTS gates (
        name TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        at INTEGER,
        note TEXT
      );
      CREATE TABLE IF NOT EXISTS guard_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        item_id TEXT,
        account TEXT,
        target TEXT,
        stage TEXT,
        mode TEXT,
        ok INTEGER NOT NULL,
        blockers TEXT,
        warnings TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_guard_log_item ON guard_log(item_id);
    `);

    // v6: defer budget + account geo/profile columns + observer queue.
    this._addColumn('items', 'defer_count', 'INTEGER NOT NULL DEFAULT 0');
    this._addColumn('items', 'last_defer_reason', 'TEXT');
    this._addColumn('accounts', 'city', 'TEXT');
    this._addColumn('accounts', 'tz', 'TEXT');
    this._addColumn('accounts', 'locale', "TEXT DEFAULT 'en-US'");
    this._addColumn('accounts', 'sticky_proxy_id', 'TEXT');
    this._addColumn('accounts', 'profile_dir', 'TEXT');
    this._addColumn('accounts', 'age_days', 'INTEGER DEFAULT 0');
    this._addColumn('accounts', 'hidden_rate', 'REAL DEFAULT 0.0');
    // v7: sticky geo identity. metro is the permanent anchor (never re-derived
    // from a new city) and proxy_session is the exact exit string it was pinned on.
    this._addColumn('accounts', 'metro', 'TEXT');
    this._addColumn('accounts', 'proxy_session', 'TEXT');
    // v8: per-account magic-link counter (dirty-exit chasing). Item attempts are
    // a scheduling budget; this one is the account-level ATO guard.
    this._addColumn('accounts', 'link_attempts', 'INTEGER NOT NULL DEFAULT 0');
    this._addColumn('targets', 'hours_json', 'TEXT');
    this._addColumn('targets', 'review_count', 'INTEGER DEFAULT 0');
    this._addColumn('targets', 'enriched_at', 'INTEGER');

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS observer_checks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        item_id TEXT NOT NULL,
        business_alias TEXT NOT NULL,
        review_encid TEXT NOT NULL,
        cohort_day INTEGER NOT NULL,
        due_at INTEGER NOT NULL,
        checked_at INTEGER,
        bucket TEXT,
        raw_status TEXT,
        config_tag TEXT,
        UNIQUE(review_encid, cohort_day)
      );
      CREATE INDEX IF NOT EXISTS idx_observer_due ON observer_checks(checked_at, due_at);
    `);
  }

  _bootId() {
    const file = path.join(path.dirname(this.file), 'boot.json');
    const uptime = Math.round(os.uptime() * 1000);
    let cur = null;
    try { cur = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { cur = null; }
    // Uptime going backwards by >60s means the host rebooted; old monotonic
    // deadlines are then meaningless and the boot id must rotate.
    if (cur && cur.id && Number(cur.uptime) > 0 && uptime + 60000 >= Number(cur.uptime)) return cur.id;
    const id = crypto.randomBytes(8).toString('hex');
    try { atomicWrite(file, JSON.stringify({ id, uptime }, null, 1) + '\n'); } catch (e) { /* best effort */ }
    return id;
  }

  close() {
    try { this.db.close(); } catch (e) { /* already closed */ }
  }

  _tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch (x) { /* ignore */ }
      throw e;
    }
  }

  _row(row) {
    if (!row) return null;
    const o = { ...row };
    for (const col of JSON_COLS) {
      if (o[col] == null) {
        o[col.replace(/_json$/, '')] = null;
        continue;
      }
      try { o[col.replace(/_json$/, '')] = JSON.parse(o[col]); } catch (e) { o[col.replace(/_json$/, '')] = null; }
    }
    o.attempts_recon = Number(o.attempts_recon || 0);
    o.attempts_action = Number(o.attempts_action || 0);
    o.priority = Number(o.priority || 0);
    return o;
  }

  event(itemId, stage, type, code, data) {
    try {
      const payload = data == null ? null : JSON.stringify(redactDeep(data, { maxString: 400, maxArray: 8, maxDepth: 3 }));
      this.db.prepare('INSERT INTO events(ts,item_id,stage,type,code,data) VALUES (?,?,?,?,?,?)')
        .run(now(), nul(itemId), nul(stage), String(type).slice(0, 60), nul(code ? String(code).slice(0, 60) : null), payload && payload.length > 2000 ? payload.slice(0, 2000) : payload);
    } catch (e) { /* audit trail is best effort; never fail the item for it */ }
  }

  // ---------- accounts / targets ----------

  upsertAccount(acc) {
    const t = now();
    const cur = this.getAccount(acc.email) || {};
    const row = {
      email: acc.email,
      pass: acc.pass !== undefined ? acc.pass : cur.pass,
      state: acc.state || cur.state || 'new',
      class: acc.class !== undefined ? acc.class : cur.class,
      session_json: acc.session !== undefined ? (acc.session ? JSON.stringify(acc.session) : null) : (cur.session_json || null),
      cookie_at: acc.cookieAt !== undefined ? acc.cookieAt : (cur.cookie_at || null),
      last_login_at: acc.lastLoginAt !== undefined ? acc.lastLoginAt : (cur.last_login_at || null),
      last_ip: acc.lastIp !== undefined ? acc.lastIp : (cur.last_ip || null),
      review_count: num(acc.reviewCount !== undefined ? acc.reviewCount : cur.review_count),
      last_review_at: acc.lastReviewAt !== undefined ? acc.lastReviewAt : (cur.last_review_at || null),
      city: acc.city !== undefined ? acc.city : (cur.city || null),
      tz: acc.tz !== undefined ? acc.tz : (cur.tz || null),
      locale: acc.locale !== undefined ? acc.locale : (cur.locale || 'en-US'),
      sticky_proxy_id: acc.stickyProxyId !== undefined ? acc.stickyProxyId : (cur.sticky_proxy_id || null),
      metro: acc.metro !== undefined ? acc.metro : (cur.metro || null),
      proxy_session: acc.proxySession !== undefined ? acc.proxySession : (cur.proxy_session || null),
      link_attempts: acc.linkAttempts !== undefined ? num(acc.linkAttempts) : num(cur.link_attempts),
      profile_dir: acc.profileDir !== undefined ? acc.profileDir : (cur.profile_dir || null),
      age_days: acc.ageDays !== undefined ? num(acc.ageDays) : num(cur.age_days),
      hidden_rate: acc.hiddenRate !== undefined ? Number(acc.hiddenRate) : num(cur.hidden_rate),
      updated_at: t,
    };
    this.db.prepare(`INSERT INTO accounts(email,pass,state,class,session_json,cookie_at,last_login_at,last_ip,review_count,last_review_at,city,tz,locale,sticky_proxy_id,profile_dir,age_days,hidden_rate,metro,proxy_session,link_attempts,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(email) DO UPDATE SET pass=excluded.pass,state=excluded.state,class=excluded.class,session_json=excluded.session_json,
        cookie_at=excluded.cookie_at,last_login_at=excluded.last_login_at,last_ip=excluded.last_ip,review_count=excluded.review_count,
        last_review_at=excluded.last_review_at,city=excluded.city,tz=excluded.tz,locale=excluded.locale,
        sticky_proxy_id=excluded.sticky_proxy_id,profile_dir=excluded.profile_dir,age_days=excluded.age_days,
        hidden_rate=excluded.hidden_rate,metro=excluded.metro,proxy_session=excluded.proxy_session,
        link_attempts=excluded.link_attempts,updated_at=excluded.updated_at`)
      .run(row.email, nul(row.pass), nul(row.state), nul(row.class), nul(row.session_json), nul(row.cookie_at), nul(row.last_login_at), nul(row.last_ip), row.review_count, nul(row.last_review_at), nul(row.city), nul(row.tz), nul(row.locale), nul(row.sticky_proxy_id), nul(row.profile_dir), row.age_days, row.hidden_rate, nul(row.metro), nul(row.proxy_session), row.link_attempts, row.updated_at);
    return this.getAccount(row.email);
  }

  // Magic-link budget lives on the account, not the item: a fresh item must not
  // reset the ATO guard, and an item exhausting reconMax must not wedge the
  // account in `valid`. Returns the new count.
  recordLinkAttempt(email) {
    this.db.prepare('UPDATE accounts SET link_attempts=link_attempts+1, updated_at=? WHERE email=?').run(now(), String(email));
    const row = this.db.prepare('SELECT link_attempts FROM accounts WHERE email=?').get(String(email));
    return Number((row && row.link_attempts) || 0);
  }

  clearLinkAttempts(email) {
    try { this.db.prepare('UPDATE accounts SET link_attempts=0, updated_at=? WHERE email=?').run(now(), String(email)); }
    catch (e) { /* best effort */ }
  }

  getAccount(email) {
    const row = this.db.prepare('SELECT * FROM accounts WHERE email=?').get(String(email));
    if (!row) return null;
    let session = null;
    try { session = row.session_json ? JSON.parse(row.session_json) : null; } catch (e) { session = null; }
    return { ...row, session, review_count: Number(row.review_count || 0) };
  }

  accountCounts() {
    const out = { total: 0, valid: 0, withSession: 0, dead: 0, new: 0 };
    for (const r of this.db.prepare("SELECT state, COUNT(*) n, SUM(CASE WHEN session_json IS NOT NULL AND session_json <> 'null' THEN 1 ELSE 0 END) s FROM accounts GROUP BY state").all()) {
      out.total += Number(r.n);
      if (['valid', 'new', 'unconfirmed', ''].includes(String(r.state || ''))) out.valid += Number(r.n);
      if (['dead', 'banned', 'closed', 'removed'].includes(String(r.state || ''))) out.dead += Number(r.n);
      if (String(r.state || '') === 'new') out.new += Number(r.n);
      out.withSession += Number(r.s || 0);
    }
    return out;
  }

  upsertTarget(target) {
    const cur = this.getTarget(target.alias) || {};
    this.db.prepare(`INSERT INTO targets(alias,biz,name,city,tz,hours_json,review_count,enriched_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(alias) DO UPDATE SET biz=excluded.biz,name=excluded.name,city=excluded.city,tz=excluded.tz,
        hours_json=excluded.hours_json,review_count=excluded.review_count,enriched_at=excluded.enriched_at,updated_at=excluded.updated_at`)
      .run(
        String(target.alias),
        nul(target.biz !== undefined ? target.biz : cur.biz),
        nul(target.name !== undefined ? target.name : cur.name),
        nul(target.city !== undefined ? target.city : cur.city),
        nul(target.tz !== undefined ? target.tz : cur.tz),
        nul(target.hoursJson !== undefined ? target.hoursJson : cur.hours_json),
        num(target.reviewCount !== undefined ? target.reviewCount : cur.review_count),
        nul(target.enrichedAt !== undefined ? target.enrichedAt : cur.enriched_at),
        now(),
      );
    return this.getTarget(target.alias);
  }

  getTarget(alias) {
    return this.db.prepare('SELECT * FROM targets WHERE alias=?').get(String(alias)) || null;
  }

  // Per-account pacing: read-only wait check before create; successful actions
  // call touchAccountAction so failures do not impose a 24h penalty.
  accountCooldownWait(email, cooldownMs = 0, jitterMs = 0) {
    const a = this.db.prepare('SELECT last_action_at FROM accounts WHERE email=?').get(String(email));
    if (!a) return 0;
    const wait = Math.max(0, Number(a.last_action_at || 0) + Math.max(0, Number(cooldownMs) || 0) - now());
    return wait > 0 ? wait + Math.floor(Math.random() * (Math.max(0, Number(jitterMs) || 0) + 1)) : 0;
  }

  touchAccountAction(email) {
    try { this.db.prepare('UPDATE accounts SET last_action_at=? WHERE email=?').run(now(), String(email)); } catch (e) { /* ignore */ }
  }

  // Per-target pacing: read-only wait check used before a mutation. The slot is
  // reserved atomically only at the submit boundary (reserveTarget), so a
  // failure during navigation/proxy setup must not burn the target cooldown.
  targetCooldownWait(alias, cooldownMs = 0) {
    const t = this.db.prepare('SELECT last_action_at FROM targets WHERE alias=?').get(String(alias));
    if (!t) return 0;
    const wait = Math.max(0, Number(t.last_action_at || 0) + Math.max(0, Number(cooldownMs) || 0) - now());
    return wait;
  }

  // Per-target pacing: reserve the next action slot atomically. Returns the
  // wait time when another worker has acted within the cooldown window.
  reserveTarget(alias, cooldownMs = 0, jitterMs = 0) {
    const key = String(alias);
    return this._tx(() => {
      const t = this.db.prepare('SELECT last_action_at FROM targets WHERE alias=?').get(key);
      const tNow = now();
      if (!t) return { waitMs: 0, reserved: false, reason: 'missing_target' };
      const last = Number(t.last_action_at || 0);
      const wait = Math.max(0, last + Math.max(0, Number(cooldownMs) || 0) - tNow);
      if (wait > 0) {
        const extra = Math.max(0, Number(jitterMs) || 0);
        return { waitMs: wait + Math.floor(Math.random() * (extra + 1)), reserved: false };
      }
      this.db.prepare('UPDATE targets SET last_action_at=? WHERE alias=?').run(tNow, key);
      return { waitMs: 0, reserved: true };
    });
  }

  // Per-proxy pacing: short spacing + jitter between actions on one exit.
  reserveProxy(proxyKey, cooldownMs = 0, jitterMs = 0) {
    const key = `pace:proxy:${String(proxyKey || 'direct')}`;
    return this._tx(() => {
      const row = this.db.prepare('SELECT v FROM kv WHERE k=?').get(key);
      const tNow = now();
      const last = Number(row && row.v || 0);
      const wait = Math.max(0, last + Math.max(0, Number(cooldownMs) || 0) - tNow);
      if (wait > 0) {
        const extra = Math.max(0, Number(jitterMs) || 0);
        return { waitMs: wait + Math.floor(Math.random() * (extra + 1)), reserved: false };
      }
      const value = String(tNow);
      if (row) this.db.prepare('UPDATE kv SET v=? WHERE k=?').run(value, key);
      else this.db.prepare('INSERT INTO kv(k,v) VALUES(?,?)').run(key, value);
      return { waitMs: 0, reserved: true };
    });
  }

  targetCount() {
    return Number(this.db.prepare('SELECT COUNT(*) n FROM targets').get().n || 0);
  }

  // ---------- items ----------

  seedItems(items) {
    const t = now();
    let added = 0;
    let skipped = 0;
    this._tx(() => {
      const ins = this.db.prepare(`INSERT OR IGNORE INTO items
        (id,account,target,state,idem_key,priority,next_run_at,payload_json,created_at,updated_at)
        VALUES (?,?,?,'NEW',?,?,0,?,?,?)`);
      for (const it of items) {
        const id = it.id || idOf(it.account, it.target);
        const idem = it.idemKey || idemOf(it.account, it.target, it.payload && it.payload.biz, it.payload && it.payload.queueId, it.payload && it.payload.text);
        const r = ins.run(id, it.account, it.target, idem, num(it.priority), JSON.stringify(it.payload || {}), t, t);
        if (r.changes) added++;
        else skipped++;
      }
    });
    this.event(null, 'seed', 'SEED', null, { added, skipped });
    return { added, skipped };
  }

  existingKeys() {
    const pairs = new Set();
    const idems = new Set();
    for (const r of this.db.prepare('SELECT account, target, idem_key FROM items').all()) {
      pairs.add(`${r.account}\u0000${r.target}`);
      idems.add(r.idem_key);
    }
    return { pairs, idems };
  }

  // Import terminal history (e.g. stage v4) directly as ACTION_DONE. The state
  // is terminal, so the action loop can never re-fire these pairs.
  seedDone(items) {
    const t = now();
    let added = 0;
    let skipped = 0;
    this._tx(() => {
      const ins = this.db.prepare(`INSERT OR IGNORE INTO items
        (id,account,target,state,idem_key,priority,attempts_recon,attempts_action,next_run_at,
         payload_json,recon_json,result_json,created_at,updated_at)
        VALUES (?,?,?,'ACTION_DONE',?,?,1,1,0,?,?,?,?,?)`);
      for (const it of items) {
        const id = it.id || idOf(it.account, it.target);
        const idem = it.idemKey || idemOf(it.account, it.target, it.payload && it.payload.biz, it.payload && it.payload.queueId, it.payload && it.payload.text);
        const r = ins.run(
          id, it.account, it.target, idem, num(it.priority),
          JSON.stringify(it.payload || {}),
          it.recon ? JSON.stringify(it.recon) : null,
          JSON.stringify(it.result || {}),
          Number(it.createdAt) || t,
          Number(it.updatedAt) || t,
        );
        if (r.changes) added++;
        else skipped++;
      }
    });
    this.event(null, 'import', 'IMPORT_DONE', null, { added, skipped });
    return { added, skipped };
  }

  // Upgrade an existing non-terminal row from stage history. Used by
  // import-done: if stage already completed (account,target), the agent row
  // must become terminal instead of staying NEW and re-firing later.
  upgradeToDone(id, opts = {}) {
    return this._tx(() => {
      const cur = this.get(id);
      if (!cur) return { changed: false, reason: 'missing' };
      if (cur.state === 'ACTION_DONE') return { changed: false, reason: 'terminal' };
      const r = this.db.prepare(`UPDATE items SET state='ACTION_DONE', result_json=?, payload_json=COALESCE(?,payload_json),
        idem_key=?, session_json=NULL, lease_owner=NULL, lease_until=NULL, next_run_at=0, error_code=NULL, error_msg=NULL,
        attempts_action=MAX(attempts_action,1), updated_at=?
        WHERE id=? AND state<>'ACTION_DONE'`)
        .run(JSON.stringify(opts.result || {}), opts.payload ? JSON.stringify(opts.payload) : null,
          opts.idemKey || cur.idem_key, now(), String(id));
      if (!r.changes) return { changed: false, reason: 'raced' };
      this.event(id, 'import', 'IMPORT_UPGRADE', null, { from: cur.state, encid: opts.result && opts.result.encid });
      return { changed: true };
    });
  }

  get(id) { return this._row(this.db.prepare('SELECT * FROM items WHERE id=?').get(String(id))); }
  byAccountTarget(account, target) { return this._row(this.db.prepare('SELECT * FROM items WHERE account=? AND target=?').get(String(account), String(target))); }

  claim(stage, owner, filter = {}) {
    const states = stage === 'recon' ? RECON_STATES : ACTION_STATES;
    const lock = stage === 'recon' ? 'RECON_LOCKED' : 'ACTION_LOCKED';
    const attemptCol = stage === 'recon' ? 'attempts_recon' : 'attempts_action';
    const leaseMs = stage === 'recon' ? this.leaseReconMs : this.leaseActionMs;
    const t = now();
    const accountClause = filter.accountId ? ' AND account=?' : '';
    const accountArgs = filter.accountId ? [String(filter.accountId)] : [];
    for (let tries = 0; tries < 4; tries++) {
      const claimed = this._tx(() => {
        for (const state of states) {
          const row = this.db.prepare(`SELECT * FROM items
            WHERE state=? AND next_run_at<=?
            AND (
              lease_until IS NULL
              OR (lease_boot_id = ? AND lease_until_mono IS NOT NULL AND lease_until_mono < ?)
              OR ((lease_boot_id IS NULL OR lease_boot_id <> ?) AND lease_until < ?)
            )
            AND NOT EXISTS (
              SELECT 1 FROM items x
              WHERE x.account = items.account AND x.id <> items.id
                AND x.state IN ('RECON_LOCKED','ACTION_LOCKED')
                AND (x.lease_until > ? OR (x.lease_boot_id = ? AND x.lease_until_mono > ?))
            )${accountClause}
            ORDER BY priority DESC, next_run_at ASC, updated_at ASC LIMIT 1`)
            .get(state, t, this.bootId, monoNow(), this.bootId, t, t, this.bootId, monoNow(), ...accountArgs);
          if (!row) continue;
          const r = this.db.prepare(`UPDATE items SET state=?, lease_owner=?, lease_until=?, lease_until_mono=?, lease_boot_id=?, ${attemptCol}=${attemptCol}+1, updated_at=?
            WHERE id=? AND state=?`).run(lock, owner, t + leaseMs, monoNow() + leaseMs, this.bootId, t, row.id, row.state);
          if (r.changes) return row.id;
        }
        return null;
      });
      if (claimed) {
        this.event(claimed, stage, lock, null, { owner });
        return this.get(claimed);
      }
    }
    return null;
  }

  canGo(from, to) {
    return (TRANSITIONS[from] || []).includes(to);
  }

  _transition(id, fromStates, to, patch = {}) {
    if (Object.prototype.hasOwnProperty.call(patch, 'lease_until') && patch.lease_until === null) {
      patch = { ...patch, lease_until_mono: null, lease_boot_id: null };
    }
    const cols = ['state = ?', 'updated_at = ?'];
    const vals = [to, now()];
    for (const [k, v] of Object.entries(patch)) {
      if (!PATCH_COLS.has(k)) throw new Error(`invalid patch column ${k}`);
      cols.push(`${k} = ?`);
      vals.push(typeof v === 'boolean' ? bool(v) : nul(v));
    }
    const where = fromStates && fromStates.length ? ` AND state IN (${fromStates.map(() => '?').join(',')})` : '';
    const r = this.db.prepare(`UPDATE items SET ${cols.join(', ')} WHERE id=?${where}`)
      .run(...vals, String(id), ...(fromStates || []));
    if (!r.changes) {
      const cur = this.get(id);
      throw new AppError(CODES.LEASE_EXPIRED, `transition ${to} rejected for ${id} (current=${cur ? cur.state : 'missing'})`);
    }
    return this.get(id);
  }

  passRecon(id, { session, facts }) {
    return this._tx(() => {
      const r = this._transition(id, ['RECON_LOCKED'], 'RECON_PASSED', {
        session_json: JSON.stringify(session),
        recon_json: JSON.stringify(facts),
        lease_owner: null, lease_until: null, next_run_at: 0,
        error_code: null, error_msg: null,
      });
      this.event(id, 'recon', 'RECON_PASSED', null, { target: r.target, account: r.account, biz: facts && facts.biz });
      return r;
    });
  }

  failRecon(id, { code, message, nextRunAt, quarantine }) {
    return this._tx(() => {
      const to = quarantine ? 'QUARANTINE' : 'RECON_FAILED';
      const r = this._transition(id, ['RECON_LOCKED'], to, {
        lease_owner: null, lease_until: null,
        next_run_at: to === 'QUARANTINE' ? Number.MAX_SAFE_INTEGER : (nextRunAt || now()),
        error_code: code || 'UNKNOWN_ERROR', error_msg: truncate(message, 500),
      });
      this.event(id, 'recon', to, code, { message: truncate(message, 300) });
      return r;
    });
  }

  // A pinned exit in cooldown is a scheduling condition, not a failed attempt:
  // release the item until health.until without spending attempts_recon.
  deferRecon(id, { code, message, nextRunAt }) {
    return this._tx(() => {
      const cur = this.get(id);
      if (!cur) throw new AppError(CODES.UNKNOWN_ERROR, `missing item ${id}`);
      if (cur.state !== 'RECON_LOCKED') {
        throw new AppError(CODES.LEASE_EXPIRED, `recon defer rejected for ${id} (state=${cur.state})`);
      }
      const r = this._transition(id, ['RECON_LOCKED'], 'RECON_FAILED', {
        lease_owner: null, lease_until: null,
        next_run_at: Number(nextRunAt || now()),
        error_code: code || CODES.PINNED_PROXY_COOLDOWN,
        error_msg: truncate(message, 500),
        attempts_recon: Math.max(0, Number(cur.attempts_recon || 1) - 1),
      });
      this.event(id, 'recon', 'RECON_DEFERRED', code || CODES.PINNED_PROXY_COOLDOWN, {
        message: truncate(message, 300),
        nextRunAt: Number(nextRunAt || now()),
      });
      return r;
    });
  }

  markDrift(id, meta) {
    this.db.prepare('UPDATE items SET drift_json=?, updated_at=? WHERE id=?')
      .run(JSON.stringify(meta || {}), now(), String(id));
    this.event(id, 'forensics', 'DRIFT', (meta && meta.code) || CODES.SCHEMA_DRIFT, {
      missing: (meta && meta.missing) || [], file: meta && meta.file,
      url: (meta && meta.url) || null,
      journey: (meta && meta.journey) || null,
      submitAttempt: (meta && meta.submitAttempt) || null,
    });
  }

  expireSession(id, message, code = 'SESSION_EXPIRED') {
    return this._tx(() => {
      const r = this._transition(id, ['RECON_PASSED', 'ACTION_LOCKED', 'ACTION_RETRY'], 'NEW', {
        session_json: null, lease_owner: null, lease_until: null, next_run_at: now(),
        attempts_action: 0, error_code: code, error_msg: truncate(message, 400),
      });
      this.event(id, 'action', 'SESSION_EXPIRED', code, { message: truncate(message, 200) });
      return r;
    });
  }

  touchSession(id, session) {
    try {
      this.db.prepare('UPDATE items SET session_json=?, updated_at=? WHERE id=? AND state=?')
        .run(JSON.stringify(session), now(), String(id), 'ACTION_LOCKED');
    } catch (e) { /* rotation is best effort */ }
  }

  // Dry-run must not consume the item: keep it actionable (RECON_PASSED) so the
  // immediate real run after `--dry-run` actually hits the adapter.
  simulateAction(id, result) {
    return this._tx(() => {
      const cur = this.get(id);
      if (!cur) throw new AppError(CODES.UNKNOWN_ERROR, `missing item ${id}`);
      const r = this._transition(id, ['ACTION_LOCKED'], 'RECON_PASSED', {
        result_json: JSON.stringify(result || {}),
        lease_owner: null, lease_until: null, next_run_at: 0,
        attempts_action: Math.max(0, Number(cur.attempts_action || 0) - 1),
        error_code: null, error_msg: null,
      });
      this.event(id, 'action', 'ACTION_SIMULATED', null, { planned: result && result.planned });
      return r;
    });
  }

  completeAction(id, result, opts = {}) {
    const wantOutbox = opts.outbox !== false;
    return this._tx(() => {
      const r = this._transition(id, ['ACTION_LOCKED'], 'ACTION_DONE', {
        result_json: JSON.stringify(result || {}),
        lease_owner: null, lease_until: null, next_run_at: 0,
        error_code: null, error_msg: null,
      });
      this.event(id, 'action', 'ACTION_DONE', null, {
        encid: result && result.encid, verdict: result && result.verdict, simulated: !!(result && result.simulated),
      });
      try {
        if (!wantOutbox) return r;
        const payload = jsonOr(r.payload_json, {});
        const recon = jsonOr(r.recon_json, {});
        const session = jsonOr(r.session_json, {});
        this._outboxInsert('review_done', {
          itemId: id, account: r.account, target: r.target, result: result || {},
          rating: payload.rating || recon.rating || 5,
          text: payload.text || recon.text || '',
          ip: session.ip || null,
        }, Number(this.outboxMax || 1000));
      } catch (e) { /* outbox must not break action transaction */ }
      return r;
    });
  }

  retryAction(id, { code, message, nextRunAt }) {
    return this._tx(() => {
      const r = this._transition(id, ['ACTION_LOCKED'], 'ACTION_RETRY', {
        lease_owner: null, lease_until: null, next_run_at: nextRunAt || now(),
        error_code: code || 'UNKNOWN_ERROR', error_msg: truncate(message, 500),
      });
      this.event(id, 'action', 'ACTION_RETRY', code, { message: truncate(message, 300), nextRunAt });
      return r;
    });
  }

  // Guard refusal with a per-item budget. Time-dependent constraints get a new
  // release date instead of a retry, but never indefinitely: the Nth defer
  // quarantines the item as MAX_DEFERS_EXCEEDED. Static failures never reach
  // this method (action.js quarantines them immediately).
  deferAction(id, owner, { delayMs, reason, maxDefers } = {}) {
    const cap = Math.max(1, Number(maxDefers == null ? 6 : maxDefers));
    const delay = Math.max(0, Number(delayMs || 0));
    return this._tx(() => {
      const cur = this.get(id);
      if (!cur) throw new AppError(CODES.UNKNOWN_ERROR, `missing item ${id}`);
      if (cur.state !== 'ACTION_LOCKED') {
        throw new AppError(CODES.LEASE_EXPIRED, `defer rejected for ${id} (state=${cur.state})`);
      }
      if (owner && cur.lease_owner && cur.lease_owner !== owner) {
        throw new AppError(CODES.LEASE_EXPIRED, `defer rejected for ${id} (lease owner ${cur.lease_owner})`);
      }
      const count = Number(cur.defer_count || 0) + 1;
      const note = truncate(String(reason || 'guard'), 400);
      if (count >= cap) {
        const r = this._transition(id, ['ACTION_LOCKED'], 'QUARANTINE', {
          defer_count: count,
          last_defer_reason: note,
          lease_owner: null,
          lease_until: null,
          next_run_at: Number.MAX_SAFE_INTEGER,
          error_code: 'MAX_DEFERS_EXCEEDED',
          error_msg: `defer budget ${count}/${cap}: ${note}`,
        });
        this.event(id, 'action', 'QUARANTINE', 'MAX_DEFERS_EXCEEDED', { deferCount: count, maxDefers: cap, reason: note });
        return { ...r, deferred: false, quarantined: true, deferCount: count, maxDefers: cap };
      }
      const r = this._transition(id, ['ACTION_LOCKED'], 'RECON_PASSED', {
        defer_count: count,
        last_defer_reason: note,
        lease_owner: null,
        lease_until: null,
        next_run_at: now() + delay,
        error_code: CODES.GUARD_BLOCKED,
        error_msg: `deferred ${count}/${cap}: ${note}`,
      });
      this.event(id, 'action', 'ACTION_DEFERRED', CODES.GUARD_BLOCKED, { deferCount: count, maxDefers: cap, delayMs: delay, reason: note });
      return { ...r, deferred: true, quarantined: false, deferCount: count, maxDefers: cap };
    });
  }

  quarantine(id, { code, message, stage }) {
    return this._tx(() => {
      const cur = this.get(id);
      if (!cur) throw new AppError(CODES.UNKNOWN_ERROR, `missing item ${id}`);
      if (!this.canGo(cur.state, 'QUARANTINE')) throw new AppError(CODES.UNKNOWN_ERROR, `cannot quarantine from ${cur.state}`);
      const r = this._transition(id, [cur.state], 'QUARANTINE', {
        lease_owner: null, lease_until: null, next_run_at: Number.MAX_SAFE_INTEGER,
        error_code: code || 'UNKNOWN_ERROR', error_msg: truncate(message, 500),
      });
      this.event(id, stage || 'bridge', 'QUARANTINE', code, { from: cur.state, message: truncate(message, 300) });
      return r;
    });
  }

  reset(id) {
    return this._tx(() => {
      const cur = this.get(id);
      if (!cur) throw new AppError(CODES.UNKNOWN_ERROR, `missing item ${id}`);
      const r = this._transition(id, [cur.state], 'NEW', {
        lease_owner: null, lease_until: null, next_run_at: now(), session_json: null,
        attempts_recon: 0, attempts_action: 0, error_code: null, error_msg: null,
        result_json: null, drift_json: null,
      });
      this.event(id, 'manual', 'RESET', null, { from: cur.state });
      // An explicit retry-dead is the operator saying "this account is cleared".
      // It resets the magic-link budget and lifts the needs_email block; seeding
      // alone never does either.
      try {
        this.clearLinkAttempts(cur.account);
        const acc = this.getAccount(cur.account);
        if (acc && /needs_email/i.test(String(acc.state || ''))) {
          this.upsertAccount({ email: cur.account, state: 'new', session: null });
        }
      } catch (e) { /* best effort */ }
      return r;
    });
  }

  _ownerAlive(owner) {
    const parts = String(owner || '').split(':');
    if (parts.length < 3) return false;
    const host = parts.slice(0, parts.length - 2).join(':');
    const pid = Number(parts[parts.length - 2]);
    if (host !== os.hostname()) return false;
    return pidAlive(pid);
  }

  sweep(force = false) {
    const t = now();
    let rows;
    if (force) {
      rows = this.db.prepare('SELECT id,state,lease_owner FROM items WHERE lease_until IS NOT NULL').all();
    } else {
      const mono = this.db.prepare('SELECT id,state,lease_owner FROM items WHERE lease_boot_id = ? AND lease_until_mono IS NOT NULL AND lease_until_mono < ?').all(this.bootId, monoNow());
      const wall = this.db.prepare('SELECT id,state,lease_owner FROM items WHERE (lease_boot_id IS NULL OR lease_boot_id <> ?) AND lease_until < ?').all(this.bootId, t);
      const seen = new Set();
      rows = [];
      for (const r of mono.concat(wall)) { if (!seen.has(r.id)) { seen.add(r.id); rows.push(r); } }
    }
    let recovered = 0;
    for (const row of rows) {
      // A wall-clock jump (NTP) must not steal a lease from a live worker on
      // this host. A genuinely hung worker is still reaped by `clean`/watchdog.
      if (!force && this._ownerAlive(row.lease_owner)) continue;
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
          this.event(row.id, row.state === 'RECON_LOCKED' ? 'recon' : 'action', 'LEASE_RECLAIMED', 'LEASE_EXPIRED', { owner: row.lease_owner });
        });
        recovered++;
      } catch (e) { /* raced with the owner releasing the lease */ }
    }
    return recovered;
  }

  // ---------- outbox ----------

  _outboxInsert(type, payload, max = this.outboxMax) {
    const t = now();
    const n = Number(this.db.prepare("SELECT COUNT(*) n FROM outbox WHERE state='pending'").get().n || 0);
    if (n >= max) {
      const drop = n - max + 1;
      this.db.prepare(`DELETE FROM outbox WHERE id IN (SELECT id FROM outbox WHERE state='pending' ORDER BY id ASC LIMIT ?)`).run(drop);
    }
    this.db.prepare("INSERT INTO outbox(ts,type,payload,state,attempts,next_at) VALUES(?,?,?,'pending',0,?)")
      .run(t, String(type), JSON.stringify(payload || {}), t);
  }

  enqueueOutbox(type, payload) {
    return this._tx(() => { this._outboxInsert(type, payload); return true; });
  }

  claimOutbox(limit = 20) {
    return this._tx(() => {
      const t = now();
      const rows = this.db.prepare("SELECT * FROM outbox WHERE state='pending' AND next_at<=? ORDER BY id ASC LIMIT ?").all(t, Math.max(1, Number(limit) || 20));
      const out = [];
      for (const r of rows) {
        const upd = this.db.prepare("UPDATE outbox SET state='processing', attempts=attempts+1 WHERE id=? AND state='pending'").run(r.id);
        if (upd.changes) out.push({ ...r, payload: (() => { try { return JSON.parse(r.payload || '{}'); } catch (e) { return {}; } })() });
      }
      return out;
    });
  }

  completeOutbox(id) {
    try { this.db.prepare("UPDATE outbox SET state='done', last_error=NULL WHERE id=?").run(String(id)); } catch (e) { /* ignore */ }
  }

  failOutbox(id, error, nextAt) {
    try {
      this.db.prepare("UPDATE outbox SET state='pending', last_error=?, next_at=? WHERE id=?")
        .run(String(error || '').slice(0, 300), Number(nextAt || now() + 10000), String(id));
    } catch (e) { /* ignore */ }
  }

  resetOutboxProcessing() {
    try { this.db.prepare("UPDATE outbox SET state='pending', next_at=? WHERE state='processing'").run(now()); } catch (e) { /* ignore */ }
  }

  outboxBacklog() {
    try { return Number(this.db.prepare("SELECT COUNT(*) n FROM outbox WHERE state IN ('pending','processing')").get().n || 0); } catch (e) { return 0; }
  }

  // ---------- reporting ----------

  actionBacklog() {
    try {
      return Number(this.db.prepare("SELECT COUNT(*) n FROM items WHERE state IN ('RECON_PASSED','ACTION_RETRY')").get().n || 0);
    } catch (e) {
      return 0;
    }
  }

  noteLinkAttempt(email, proxyKey) {
    const key = `link:${String(email)}`;
    let list = [];
    try { list = JSON.parse(this.kvGet(key) || '[]'); } catch (e) { list = []; }
    const cutoff = now() - 24 * 3600e3;
    list = (Array.isArray(list) ? list : []).filter(x => x && Number(x.at) > cutoff);
    list.push({ at: now(), proxy: String(proxyKey || '') });
    this.kvSet(key, JSON.stringify(list.slice(-20)));
    return list.length;
  }

  resetLinkAttempts(email) {
    try { this.db.prepare('DELETE FROM kv WHERE k=?').run(`link:${String(email)}`); } catch (e) { /* ignore */ }
  }

  stats() {
    const t = now();
    const byState = {};
    for (const s of ALL_STATES) byState[s] = 0;
    for (const r of this.db.prepare('SELECT state, COUNT(*) n FROM items GROUP BY state').all()) byState[r.state] = Number(r.n);
    const total = Number(this.db.prepare('SELECT COUNT(*) n FROM items').get().n || 0);
    const leased = Number(this.db.prepare('SELECT COUNT(*) n FROM items WHERE lease_until IS NOT NULL AND lease_until > ?').get(t).n || 0);
    const expiredLeases = Number(this.db.prepare('SELECT COUNT(*) n FROM items WHERE lease_until IS NOT NULL AND lease_until <= ?').get(t).n || 0);
    const readyRecon = Number(this.db.prepare(`SELECT COUNT(*) n FROM items WHERE state IN ('NEW','RECON_FAILED') AND next_run_at<=? AND (lease_until IS NULL OR lease_until<=?)`).get(t, t).n || 0);
    const readyAction = Number(this.db.prepare(`SELECT COUNT(*) n FROM items WHERE state IN ('RECON_PASSED','ACTION_RETRY') AND next_run_at<=? AND (lease_until IS NULL OR lease_until<=?)`).get(t, t).n || 0);
    const errs = {};
    for (const r of this.db.prepare("SELECT error_code, COUNT(*) n FROM items WHERE error_code IS NOT NULL AND error_code<>'' GROUP BY error_code ORDER BY n DESC LIMIT 8").all()) {
      errs[r.error_code] = Number(r.n);
    }
    const driftOpen = Number(this.db.prepare("SELECT COUNT(*) n FROM items WHERE drift_json IS NOT NULL AND state<>'ACTION_DONE'").get().n || 0);
    const done = byState.ACTION_DONE || 0;
    return {
      total,
      byState,
      ready: { recon: readyRecon, action: readyAction },
      leased,
      expiredLeases,
      driftOpen,
      errors: errs,
      accounts: this.accountCounts(),
      targets: this.targetCount(),
      progress: { done, total, pct: total ? Math.round((done / total) * 1000) / 10 : 0 },
      dbBytes: this.dbBytes(),
      checkedAt: new Date(t).toISOString(),
    };
  }

  summarize(row) {
    if (!row) return null;
    const session = row.session;
    const recon = row.recon || null;
    const payload = row.payload || {};
    const result = row.result || null;
    const drift = row.drift || null;
    const text = String(payload.text || (recon && recon.text) || '');
    return {
      id: row.id,
      account: row.account,
      target: row.target,
      state: row.state,
      attempts: { recon: row.attempts_recon, action: row.attempts_action },
      lease: row.lease_until ? { owner: row.lease_owner, until: new Date(row.lease_until).toISOString() } : null,
      nextRunAt: row.next_run_at && row.next_run_at < Number.MAX_SAFE_INTEGER ? new Date(row.next_run_at).toISOString() : null,
      error: row.error_code ? { code: row.error_code, message: truncate(row.error_msg || '', 240) } : null,
      drift: drift ? { file: drift.file, missing: drift.missing || [], at: drift.at || null } : null,
      result: result ? {
        verdict: result.verdict || null,
        encid: result.encid || null,
        simulated: !!result.simulated,
        status: result.status == null ? null : result.status,
      } : null,
      payload: {
        alias: payload.alias || row.target,
        biz: payload.biz || (recon && recon.biz) || null,
        rating: payload.rating || (recon && recon.rating) || null,
        queueId: payload.queueId || null,
        textChars: text.length,
        textPreview: truncate(text, 160),
      },
      session: session ? {
        proxy: (() => {
          try {
            return session.proxy_url ? new URL(String(session.proxy_url).replace(/^socks5h?/, 'http')).hostname : null;
          } catch (e) { return null; }
        })(),
        cookies: Array.isArray(session.cookies) ? session.cookies.length : 0,
        hasAuth: Array.isArray(session.cookies) && session.cookies.some(c => c && (c.name === 'zss' || c.name === 'ys') && c.value),
        expiresAt: session.expires_at ? new Date(session.expires_at).toISOString() : null,
        source: session.source || null,
      } : null,
      timestamps: {
        created: new Date(row.created_at).toISOString(),
        updated: new Date(row.updated_at).toISOString(),
      },
    };
  }

  listItems(opts = {}) {
    const limit = Math.max(1, Math.min(200, Number(opts.limit) || 20));
    const where = [];
    const args = [];
    if (opts.state) { where.push('state=?'); args.push(String(opts.state)); }
    if (opts.accountId) { where.push('account=?'); args.push(String(opts.accountId)); }
    if (opts.code) { where.push('error_code=?'); args.push(String(opts.code)); }
    const sql = `SELECT * FROM items${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY updated_at DESC LIMIT ?`;
    return this.db.prepare(sql).all(...args, limit).map(r => this.summarize(this._row(r)));
  }

  detail(id, opts = {}) {
    const row = this.get(id);
    if (!row) return null;
    const events = this.db.prepare('SELECT ts,stage,type,code,data FROM events WHERE item_id=? ORDER BY id DESC LIMIT ?')
      .all(String(id), Math.max(0, Math.min(50, Number(opts.events) || 10)))
      .map(e => {
        let data = e.data;
        if (data) { try { data = JSON.parse(data); } catch (x) { data = truncate(e.data, 200); } }
        return { at: new Date(e.ts).toISOString(), stage: e.stage, type: e.type, code: e.code, data: redactDeep(data, { maxString: 240, maxDepth: 3 }) };
      });
    return { ...this.summarize(row), events };
  }

  recentRuns(limit = 5) {
    return this.db.prepare('SELECT * FROM runs ORDER BY id DESC LIMIT ?').all(Math.max(1, Math.min(50, Number(limit) || 5))).map(r => {
      let counters = null;
      try { counters = r.counters_json ? JSON.parse(r.counters_json) : null; } catch (e) { counters = null; }
      return {
        id: r.id,
        cmd: r.cmd,
        mode: r.mode,
        startedAt: new Date(r.started_at).toISOString(),
        endedAt: r.ended_at ? new Date(r.ended_at).toISOString() : null,
        processed: Number(r.processed || 0),
        exitCode: r.exit_code == null ? null : Number(r.exit_code),
        counters: counters ? {
          ok: counters.ok || 0,
          quarantine: counters.quarantined || 0,
          drift: (counters.drift || []).length,
          ms: counters.ms || 0,
        } : null,
      };
    });
  }

  recordRun(o) {
    try {
      const r = this.db.prepare('INSERT INTO runs(started_at,ended_at,cmd,mode,processed,exit_code,counters_json) VALUES (?,?,?,?,?,?,?)')
        .run(o.startedAt || now(), o.endedAt || now(), String(o.cmd || ''), String(o.mode || ''), num(o.processed), num(o.exitCode), JSON.stringify(redactDeep(o.counters || {}, { maxDepth: 4 })));
      return Number(r.lastInsertRowid || 0);
    } catch (e) {
      return 0;
    }
  }

  events(limit = 50) {
    return this.db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT ?').all(Math.max(1, Math.min(500, Number(limit) || 50))).map(e => {
      let data = e.data;
      if (data) { try { data = JSON.parse(data); } catch (x) { data = truncate(e.data, 200); } }
      return { at: new Date(e.ts).toISOString(), itemId: e.item_id, stage: e.stage, type: e.type, code: e.code, data: redactDeep(data, { maxString: 200, maxDepth: 3 }) };
    });
  }

  prune(opts = {}) {
    const eventsDays = Number(opts.eventsDays || 30);
    const runsDays = Number(opts.runsDays || 90);
    const t = now();
    const events = this.db.prepare('DELETE FROM events WHERE ts < ?').run(t - eventsDays * 86400000).changes;
    const runs = this.db.prepare('DELETE FROM runs WHERE started_at < ?').run(t - runsDays * 86400000).changes;
    return { events: Number(events || 0), runs: Number(runs || 0) };
  }

  // Cold storage for terminal rows. Keeps the hot bridge small on multi-week
  // runs; the CSV is append-only and contains no secrets.
  archiveItems(opts = {}) {
    const state = String(opts.state || '');
    if (!['ACTION_DONE', 'QUARANTINE'].includes(state)) throw new AppError(CODES.CONFIG_ERROR, 'archiveItems only supports ACTION_DONE / QUARANTINE');
    const olderThan = Number(opts.olderThan || now() - 30 * 86400000);
    const file = opts.file;
    if (!file) throw new AppError(CODES.CONFIG_ERROR, 'archiveItems requires a file');
    const rows = this.db.prepare('SELECT * FROM items WHERE state=? AND updated_at < ? ORDER BY updated_at ASC LIMIT ?')
      .all(state, olderThan, Math.max(1, Number(opts.limit || 5000)));
    if (!rows.length) return { archived: 0, file };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const esc = v => {
      const s = v == null ? '' : String(v);
      return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    if (!fs.existsSync(file)) {
      fs.appendFileSync(file, 'id,account,target,state,error_code,error_msg,verdict,encid,created_at,updated_at\n');
    }
    let csv = '';
    const ids = [];
    for (const r of rows) {
      let result = {};
      try { result = r.result_json ? JSON.parse(r.result_json) : {}; } catch (e) { result = {}; }
      csv += [
        esc(r.id), esc(r.account), esc(r.target), esc(r.state), esc(r.error_code),
        esc(truncate(r.error_msg || '', 300)), esc(result.verdict), esc(result.encid),
        esc(new Date(Number(r.created_at)).toISOString()), esc(new Date(Number(r.updated_at)).toISOString()),
      ].join(',') + '\n';
      ids.push(r.id);
    }
    fs.appendFileSync(file, csv);
    let deleted = 0;
    this._tx(() => {
      const del = this.db.prepare('DELETE FROM items WHERE id=? AND state=?');
      for (const id of ids) deleted += Number(del.run(id, state).changes || 0);
    });
    this.event(null, 'clean', 'ARCHIVE', null, { state, archived: deleted, file });
    return { archived: deleted, file, rows: rows.length };
  }

  kvGet(k) {
    const r = this.db.prepare('SELECT v FROM kv WHERE k=?').get(String(k));
    return r ? r.v : null;
  }

  kvSet(k, v) {
    this.db.prepare('INSERT INTO kv(k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(String(k), String(v));
  }

  checkpoint() {
    try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); return true; } catch (e) { return false; }
  }

  vacuum() {
    try { this.db.exec('VACUUM'); return true; } catch (e) { return false; }
  }

  schemaVersion() {
    try { return Number((this.db.prepare('PRAGMA user_version').get() || {}).user_version || 0); } catch (e) { return 0; }
  }

  optimize() {
    try { this.db.exec('PRAGMA analysis_limit=400'); this.db.exec('PRAGMA optimize'); return true; } catch (e) { return false; }
  }

  queryPlan(sql, args = []) {
    try { return this.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args); } catch (e) { return []; }
  }

  // Consistent hot backup while WAL is live. Never copy .db/.db-wal manually.
  backup(file) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (fs.existsSync(file)) return { ok: false, error: 'backup file exists' };
      const p = String(file).replace(/'/g, "''");
      this.db.exec(`VACUUM INTO '${p}'`);
      return { ok: true, file };
    } catch (e) {
      return { ok: false, error: String(e.message || e).slice(0, 300) };
    }
  }

  integrity() {
    try {
      const rows = this.db.prepare('PRAGMA quick_check').all();
      return { ok: rows.every(r => Object.values(r)[0] === 'ok'), result: rows.map(r => Object.values(r)[0]).slice(0, 5) };
    } catch (e) {
      return { ok: false, error: String(e.message || e) };
    }
  }

  dbBytes() {
    let n = 0;
    for (const f of [this.file, `${this.file}-wal`, `${this.file}-shm`]) {
      try { n += fs.statSync(f).size; } catch (e) { /* file may not exist */ }
    }
    return n;
  }

  dbSizes() {
    const size = f => { try { return fs.statSync(f).size; } catch (e) { return 0; } };
    return {
      db: size(this.file),
      wal: size(`${this.file}-wal`),
      shm: size(`${this.file}-shm`),
      bytes: size(this.file) + size(`${this.file}-wal`) + size(`${this.file}-shm`),
    };
  }

  // Observer queue: one row per cohort (1/3/7/30 days) per review. The author
  // session never checks its own bucket; only the anonymous observer does.
  scheduleObserverChecks(itemId, alias, encid, cohortsDays, configTag, opts = {}) {
    const t = Number(opts.at) || now();
    const days = (Array.isArray(cohortsDays) ? cohortsDays : [1, 3, 7, 30]).map(Number).filter(d => d > 0);
    const ins = this.db.prepare('INSERT OR IGNORE INTO observer_checks(item_id,business_alias,review_encid,cohort_day,due_at,config_tag) VALUES (?,?,?,?,?,?)');
    return this._tx(() => {
      let added = 0;
      for (const d of days) {
        const r = ins.run(String(itemId), String(alias), String(encid), d, t + d * 86400000, configTag || null);
        added += Number(r.changes || 0);
      }
      return added;
    });
  }

  dueObserverChecks(limit = 50, at = now()) {
    return this.db.prepare('SELECT * FROM observer_checks WHERE checked_at IS NULL AND due_at<=? ORDER BY due_at ASC LIMIT ?')
      .all(Number(at), Math.max(1, Number(limit) || 50));
  }

  completeObserverCheck(id, { bucket, rawStatus }) {
    this.db.prepare('UPDATE observer_checks SET checked_at=?, bucket=?, raw_status=? WHERE id=?')
      .run(now(), String(bucket || 'unknown'), rawStatus == null ? null : String(rawStatus).slice(0, 200), Number(id));
    return this.db.prepare('SELECT * FROM observer_checks WHERE id=?').get(Number(id));
  }

  observerStats() {
    const rows = this.db.prepare('SELECT bucket, COUNT(*) n FROM observer_checks WHERE checked_at IS NOT NULL GROUP BY bucket').all();
    const byBucket = {};
    for (const r of rows) byBucket[r.bucket] = Number(r.n);
    const pending = this.db.prepare('SELECT COUNT(*) n FROM observer_checks WHERE checked_at IS NULL').get();
    const due = this.db.prepare('SELECT COUNT(*) n FROM observer_checks WHERE checked_at IS NULL AND due_at<=?').get(now());
    return { total: Object.values(byBucket).reduce((a, b) => a + b, 0), byBucket, pending: Number(pending.n || 0), due: Number(due.n || 0) };
  }

  // Survival report over the observer queue. Read-only: it never verifies a
  // bucket and never touches the posting account. `unknown` is shown but
  // excluded from survival because it is a failed read, not a lost review.
  observerReport(opts = {}) {
    const at = Number(opts.at) || now();
    const limit = Math.max(1, Math.min(500, Number(opts.limit) || 20));
    const rows = this.db.prepare('SELECT * FROM observer_checks ORDER BY due_at ASC').all();
    const known = new Set(['recommended', 'notRecommended', 'removed', 'not_found']);
    // Legacy rows used the account email inside config_tag. The report must
    // never echo it; new schedules already use `browser|v1-anti-filter`.
    const safeTag = value => String(value || 'untagged')
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<redacted>');
    const blank = day => ({
      cohortDay: day == null ? null : Number(day), total: 0, checked: 0, pending: 0, due: 0,
      unknown: 0, buckets: {}, survivalPct: null,
    });
    const byCohort = new Map();
    const byTag = new Map();
    const reviews = new Map();
    let checked = 0;
    let pending = 0;
    let due = 0;
    let unknown = 0;
    let overdue = 0;

    for (const row of rows) {
      const day = Number(row.cohort_day);
      const bucket = row.checked_at == null ? null : String(row.bucket || 'unknown');
      const isChecked = row.checked_at != null;
      const isDue = !isChecked && Number(row.due_at) <= at;
      const tag = safeTag(row.config_tag);
      if (!byCohort.has(day)) byCohort.set(day, blank(day));
      if (!byTag.has(tag)) byTag.set(tag, { ...blank(null), configTag: tag });
      for (const group of [byCohort.get(day), byTag.get(tag)]) {
        group.total++;
        if (isChecked) {
          group.checked++;
          group.buckets[bucket] = (group.buckets[bucket] || 0) + 1;
          if (!known.has(bucket)) group.unknown++;
        } else if (isDue) {
          group.due++;
        } else {
          group.pending++;
        }
      }
      if (isChecked) checked++;
      else if (isDue) due++;
      else pending++;
      if (isChecked && !known.has(bucket)) unknown++;
      if (!isChecked && isDue && Number(row.due_at) < at - 24 * 3600e3) overdue++;

      const key = String(row.review_encid || `${row.item_id}:${day}`);
      if (!reviews.has(key)) {
        reviews.set(key, {
          encid: row.review_encid || null,
          itemId: row.item_id || null,
          alias: row.business_alias || null,
          configTag: tag,
          cohorts: [],
          latestBucket: null,
          latestCohort: null,
        });
      }
      const review = reviews.get(key);
      review.cohorts.push({
        cohortDay: day,
        state: isChecked ? bucket : (isDue ? 'due' : 'pending'),
        bucket,
        dueAt: Number(row.due_at) || null,
        checkedAt: Number(row.checked_at) || null,
      });
      if (isChecked && (review.latestCohort == null || day > review.latestCohort)) {
        review.latestCohort = day;
        review.latestBucket = bucket;
      }
    }

    const pct = (group) => {
      const resolved = Object.entries(group.buckets)
        .filter(([b]) => known.has(b))
        .reduce((sum, [, n]) => sum + Number(n), 0);
      const survived = Number(group.buckets.recommended || 0);
      return resolved ? Math.round((survived / resolved) * 1000) / 10 : null;
    };
    const cohorts = [...byCohort.values()].sort((a, b) => a.cohortDay - b.cohortDay);
    const tags = [...byTag.values()].sort((a, b) => b.total - a.total);
    for (const group of cohorts.concat(tags)) group.survivalPct = pct(group);

    const list = [...reviews.values()].map(r => {
      const knownCohorts = r.cohorts.filter(c => c.checkedAt);
      const latest = knownCohorts.sort((a, b) => b.cohortDay - a.cohortDay)[0] || null;
      const status = latest ? latest.bucket : (r.cohorts.some(c => c.state === 'due') ? 'due' : 'pending');
      return {
        encid: r.encid,
        itemId: r.itemId,
        alias: r.alias,
        configTag: r.configTag,
        status,
        latestCohort: latest ? latest.cohortDay : null,
        cohorts: r.cohorts.sort((a, b) => a.cohortDay - b.cohortDay),
      };
    }).sort((a, b) => {
      const atA = Math.max(...a.cohorts.map(c => c.checkedAt || c.dueAt || 0));
      const atB = Math.max(...b.cohorts.map(c => c.checkedAt || c.dueAt || 0));
      return atB - atA;
    });

    const resolvedReviews = list.filter(r => known.has(String(r.status)));
    const survivedReviews = resolvedReviews.filter(r => r.status === 'recommended').length;
    const overallSurvivalPct = resolvedReviews.length
      ? Math.round((survivedReviews / resolvedReviews.length) * 1000) / 10
      : null;
    const alerts = [];
    if (due > 0) alerts.push(`due_checks:${due}`);
    if (unknown > 0) alerts.push(`unknown_buckets:${unknown}`);
    if (overdue > 0) alerts.push(`overdue_checks:${overdue}`);
    if (checked > 0 && overallSurvivalPct == null) alerts.push('no_resolved_buckets');
    return {
      at: new Date(at).toISOString(),
      total: rows.length,
      checked,
      pending,
      due,
      unknown,
      overdue,
      overallSurvivalPct,
      resolvedReviews: resolvedReviews.length,
      byCohort: cohorts,
      byConfigTag: tags,
      reviews: list.slice(0, limit),
      alerts,
    };
  }

  // Pause is a row in kv, not a file: one writer, one source of truth, and a
  // worker that reads it before every claim cannot miss a toggle.
  setPaused(on, reason) {
    this.kvSet('PAUSED', on ? '1' : '0');
    if (on) this.kvSet('PAUSED_REASON', String(reason || 'operator pause').slice(0, 200));
    return this.isPaused();
  }

  isPaused() {
    return this.kvGet('PAUSED') === '1';
  }

  queueCounts() {
    const s = this.stats();
    return { ...s.byState, readyRecon: s.ready.recon, readyAction: s.ready.action, leased: s.leased };
  }
}

module.exports = { Bridge, TRANSITIONS, ALL_STATES, RECON_STATES, ACTION_STATES, idOf, idemOf };
