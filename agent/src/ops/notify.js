'use strict';
// Optional remote alerts (webhook/Telegram) with a dedupe window. Tokens are
// read from env first, then from `agent/data/notify.json` (gitignored).

const fs = require('fs');
const path = require('path');
const { atomicWrite, now, truncate } = require('../core/util');

function readEnv(name) { return name ? process.env[name] || '' : ''; }

function credsFile(cfg) { return path.join(cfg.dataDir, 'notify.json'); }

function readCreds(cfg) {
  try { return JSON.parse(fs.readFileSync(credsFile(cfg), 'utf8')) || {}; } catch (e) { return {}; }
}

function saveCreds(cfg, patch) {
  try {
    const next = { ...readCreds(cfg), ...patch };
    atomicWrite(credsFile(cfg), JSON.stringify(next));
    try { fs.chmodSync(credsFile(cfg), 0o600); } catch (e) { /* NTFS best effort */ }
    return next;
  } catch (e) { return null; }
}

async function discoverChat(token, cfg) {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/getUpdates?limit=10&timeout=0`, {
      signal: AbortSignal.timeout(8000),
    });
    const body = await res.json();
    const updates = Array.isArray(body.result) ? body.result : [];
    for (let i = updates.length - 1; i >= 0; i--) {
      const msg = updates[i].message || updates[i].channel_post || updates[i].edited_message;
      const chat = msg && msg.chat;
      if (chat && chat.id) {
        saveCreds(cfg, { chatId: String(chat.id) });
        return String(chat.id);
      }
    }
  } catch (e) { /* no update available yet */ }
  return '';
}

function dedupeFile(cfg) { return path.join(cfg.dataDir, 'alert-dedupe.json'); }

function deduped(cfg, key) {
  const file = dedupeFile(cfg);
  let state = {};
  try { state = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { state = {}; }
  const t = now();
  for (const k of Object.keys(state)) if (t - Number(state[k] || 0) > 24 * 3600e3) delete state[k];
  const windowMs = Math.max(30, Number(cfg.alerting.dedupeSec || 900)) * 1000;
  if (t - Number(state[key] || 0) < windowMs) return true;
  state[key] = t;
  try { atomicWrite(file, JSON.stringify(state)); } catch (e) { /* best effort */ }
  return false;
}

async function post(url, body, headers = {}, timeoutMs = 10000) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return res.ok;
}

async function send(cfg, event, payload = {}) {
  if (!cfg || !cfg.alerting || !cfg.alerting.enabled) return { skipped: 'disabled' };
  const key = `${event}:${payload.key || payload.code || payload.reason || ''}`;
  if (deduped(cfg, key)) return { skipped: 'dedupe' };
  const text = `[agent] ${event}${payload.code ? ` code=${payload.code}` : ''}: ${truncate(JSON.stringify(payload), 1200)}`;
  const file = readCreds(cfg);
  const out = { webhook: false, telegram: false };
  const webhook = readEnv(cfg.alerting.webhookEnv) || file.webhook || '';
  if (webhook) {
    try { out.webhook = await post(webhook, { event, text, payload }); } catch (e) { out.webhookError = String(e.message || e).slice(0, 160); }
  }
  const token = readEnv(cfg.alerting.telegramTokenEnv) || file.token || '';
  let chat = readEnv(cfg.alerting.telegramChatEnv) || file.chatId || '';
  if (token && !chat) chat = await discoverChat(token, cfg);
  if (token && chat) {
    try {
      out.telegram = await post(`https://api.telegram.org/bot${token}/sendMessage`, { chat_id: chat, text }, {}, 10000);
    } catch (e) { out.telegramError = String(e.message || e).slice(0, 160); }
  }
  if (!webhook && !(token && chat)) {
    out.skipped = 'no_channel';
    try {
      atomicWrite(path.join(cfg.dataDir, 'ALERT-local.json'), JSON.stringify({
        at: new Date().toISOString(), event, text, payload,
      }, null, 1) + '\n');
      out.local = true;
    } catch (e) { /* local alert is best effort */ }
  }
  return out;
}

module.exports = { send };
