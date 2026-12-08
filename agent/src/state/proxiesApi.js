'use strict';
// SocksNode API client. Fetches proxy credentials only when the pool needs
// them. The API key is read from SOCKSNODE_API_KEY or <dataDir>/socksnode.json
// and is never logged or returned in command output.

const fs = require('fs');
const path = require('path');
const { atomicWrite, now, truncate } = require('../core/util');
const { AppError, CODES } = require('../core/errors');
const { ProxyPool, parseProxies, keyOf } = require('./proxies');
const { ROOT } = require('../core/config');

const BASE = 'https://socksnode.com/api/v1';

function keyFile(cfg) {
  return path.join(cfg.dataDir, 'socksnode.json');
}

function readKey(cfg) {
  if (process.env.SOCKSNODE_API_KEY) return process.env.SOCKSNODE_API_KEY.trim();
  try {
    const raw = JSON.parse(fs.readFileSync(keyFile(cfg), 'utf8').replace(/^\uFEFF/, ''));
    return raw && raw.apiKey ? String(raw.apiKey).trim() : null;
  } catch (e) {
    return null;
  }
}

function saveKey(cfg, apiKey) {
  atomicWrite(keyFile(cfg), JSON.stringify({ apiKey: String(apiKey).trim(), savedAt: new Date().toISOString() }, null, 1) + '\n');
}

function keyHint(key) {
  if (!key) return null;
  return key.length <= 8 ? '***' : `${key.slice(0, 3)}***${key.slice(-4)}`;
}

function baseUrl(opts = {}) {
  return String(opts.baseUrl || process.env.SOCKSNODE_API_BASE || BASE).replace(/\/$/, '');
}

async function api(pathname, opts = {}) {
  const key = opts.apiKey;
  if (!key) {
    throw new AppError(CODES.CONFIG_ERROR, 'SocksNode API key is missing', {
      hint: 'Set SOCKSNODE_API_KEY or save {"apiKey":"sk_..."} to agent/data/socksnode.json',
    });
  }
  const url = `${baseUrl(opts)}${pathname}`;
  const timeoutMs = Math.max(1000, Number(opts.timeoutMs || 20000));
  let res;
  try {
    res = await fetch(url, {
      method: opts.method || 'GET',
      headers: {
        authorization: `Bearer ${key}`,
        accept: 'application/json',
        ...(opts.body ? { 'content-type': 'application/json' } : {}),
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new AppError(CODES.NETWORK_TIMEOUT, `SocksNode API request failed: ${truncate(e.message, 160)}`);
  }
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { json = null; }
  if (!res.ok) {
    const msg = (json && json.error && json.error.message) || truncate(text, 200) || `HTTP ${res.status}`;
    const code = res.status === 401 || res.status === 403 ? CODES.CONFIG_ERROR
      : res.status === 402 ? CODES.PROXY_EXHAUSTED
        : res.status === 429 ? CODES.RATE_LIMITED : CODES.NETWORK_TIMEOUT;
    throw new AppError(code, `SocksNode API ${res.status}: ${msg}`, {
      status: res.status,
      hint: res.status === 402 ? 'Buy bandwidth or use another SocksNode product.' : undefined,
    });
  }
  return json;
}

async function account(opts = {}) {
  const json = await api('/account', opts);
  const b = (json && json.balance) || {};
  return {
    purchasedGb: Number(b.purchasedGb || 0),
    usedGb: Number(b.usedGb || 0),
    remainingGb: Number(b.remainingGb || 0),
    creditUsd: Number((json && json.creditUsd) || 0),
  };
}

async function generate(opts = {}) {
  const count = Math.max(1, Math.min(20, Number(opts.count || 3)));
  const body = {
    protocol: opts.protocol === 'socks5' ? 'socks5' : 'http',
    country: String(opts.country || 'us').toLowerCase(),
    sessionMode: opts.session === 'sticky' ? 'sticky' : 'rotating',
    count,
    label: truncate(opts.label || 'agent-auto', 80),
  };
  if (body.sessionMode === 'sticky') body.stickyDurationMinutes = Math.max(1, Math.min(1440, Number(opts.minutes || 30)));
  if (opts.state) body.state = String(opts.state).toLowerCase().replace(/\s+/g, '');
  if (opts.city) body.city = String(opts.city).toLowerCase().replace(/[\s_]+/g, '');
  if (opts.asn) body.asn = Number(opts.asn);
  if (opts.pool) body.pool = String(opts.pool);
  if (opts.gateway) body.gateway = String(opts.gateway);
  if (opts.os) body.os = String(opts.os);
  if (opts.strict != null) body.strict = !!opts.strict;
  const json = await api('/proxies', { ...opts, method: 'POST', body });
  return Array.isArray(json && json.data) ? json.data : [];
}

function lineOf(item) {
  const host = String(item.host || 'global.socksnode.com');
  const port = Number(item.port || (item.protocol === 'socks5' ? 11000 : 9000));
  const user = String(item.username || '');
  const pass = String(item.password || '');
  if (item.protocol === 'socks5') {
    return `socks5://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`;
  }
  return `${host}:${port}:${user}:${pass}`;
}

function appendProxies(file, items) {
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const existing = new Set(parseProxies(text).map(p => keyOf(p)));
  const lines = [];
  for (const item of items) {
    const px = {
      host: String(item.host || 'global.socksnode.com'),
      port: Number(item.port || (item.protocol === 'socks5' ? 11000 : 9000)),
      u: String(item.username || ''),
      p: String(item.password || ''),
      kind: item.protocol === 'socks5' ? 'socks5' : 'http',
    };
    const key = keyOf(px);
    if (existing.has(key)) continue;
    existing.add(key);
    lines.push(lineOf(item));
  }
  if (!lines.length) return { added: 0, file };
  const prefix = text && !text.endsWith('\n') ? text + '\n' : text;
  atomicWrite(file, prefix + lines.join('\n') + '\n');
  try { fs.chmodSync(file, 0o600); } catch (e) { /* Windows may ignore */ }
  return { added: lines.length, file };
}

function cooldownFile(cfg) {
  return path.join(cfg.dataDir, 'proxy-api-state.json');
}

function inCooldown(cfg, seconds) {
  try {
    const st = JSON.parse(fs.readFileSync(cooldownFile(cfg), 'utf8'));
    return Number(st.lastAttemptAt || 0) + Number(seconds || 0) * 1000 > now();
  } catch (e) {
    return false;
  }
}

function markAttempt(cfg, info) {
  atomicWrite(cooldownFile(cfg), JSON.stringify({ lastAttemptAt: now(), ...info }, null, 1) + '\n');
}

async function ensure(opts = {}) {
  const cfg = opts.cfg;
  const file = opts.file || cfg.proxiesFile || path.join(ROOT, 'proxies.txt');
  const min = Math.max(0, Number(opts.min == null ? 3 : opts.min));
  const count = Math.max(1, Math.min(20, Number(opts.count || 3)));
  const key = opts.apiKey || readKey(cfg);
  const before = ProxyPool.fromFile(file).summary();
  if (!opts.force && before.alive >= min) {
    return { skipped: true, reason: 'enough_alive', file, aliveBefore: before.alive, aliveAfter: before.alive, added: 0, keyConfigured: !!key };
  }
  if (!key) {
    throw new AppError(CODES.CONFIG_ERROR, 'SocksNode API key is missing', {
      hint: 'Set SOCKSNODE_API_KEY or save {"apiKey":"sk_..."} to agent/data/socksnode.json',
    });
  }
  if (!opts.force && !opts.dryRun && inCooldown(cfg, opts.cooldownSec == null ? 600 : opts.cooldownSec)) {
    return { skipped: true, reason: 'cooldown', file, aliveBefore: before.alive, aliveAfter: before.alive, added: 0, keyConfigured: true, keyHint: keyHint(key) };
  }

  let bal = null;
  try {
    bal = await account({ ...opts, apiKey: key });
  } catch (e) {
    markAttempt(cfg, { ok: false, code: e.code || CODES.NETWORK_TIMEOUT });
    throw e;
  }
  if (bal.remainingGb <= 0) {
    markAttempt(cfg, { ok: false, code: 'NO_BANDWIDTH' });
    return { skipped: true, reason: 'no_bandwidth', file, aliveBefore: before.alive, aliveAfter: before.alive, added: 0, keyConfigured: true, keyHint: keyHint(key), balance: bal };
  }
  if (opts.dryRun) {
    return { dryRun: true, wouldGenerate: count, file, aliveBefore: before.alive, aliveAfter: before.alive, added: 0, keyConfigured: true, keyHint: keyHint(key), balance: bal };
  }

  let items;
  try {
    items = await generate({ ...opts, count, apiKey: key });
  } catch (e) {
    markAttempt(cfg, { ok: false, code: e.code || CODES.NETWORK_TIMEOUT });
    throw e;
  }
  const appended = appendProxies(file, items);
  const after = ProxyPool.fromFile(file).summary();
  markAttempt(cfg, { ok: true, added: appended.added });
  return {
    file,
    added: appended.added,
    aliveBefore: before.alive,
    aliveAfter: after.alive,
    keyConfigured: true,
    keyHint: keyHint(key),
    balance: bal,
    hosts: items.map(x => `${x.host}:${x.port}`).slice(0, 20),
  };
}

module.exports = { account, generate, ensure, readKey, saveKey, keyHint, appendProxies, lineOf, BASE };
