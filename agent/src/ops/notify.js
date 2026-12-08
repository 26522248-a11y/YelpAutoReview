'use strict';
// Optional remote alerts (webhook/Telegram) with a dedupe window. Tokens are
// read from environment variables only; nothing is stored in git/config.

const fs = require('fs');
const path = require('path');
const { atomicWrite, now, truncate } = require('../core/util');

function readEnv(name) { return name ? process.env[name] || '' : ''; }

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
  const out = { webhook: false, telegram: false };
  const webhook = readEnv(cfg.alerting.webhookEnv);
  if (webhook) {
    try { out.webhook = await post(webhook, { event, text, payload }); } catch (e) { out.webhookError = String(e.message || e).slice(0, 160); }
  }
  const token = readEnv(cfg.alerting.telegramTokenEnv);
  const chat = readEnv(cfg.alerting.telegramChatEnv);
  if (token && chat) {
    try {
      out.telegram = await post(`https://api.telegram.org/bot${token}/sendMessage`, { chat_id: chat, text }, {}, 10000);
    } catch (e) { out.telegramError = String(e.message || e).slice(0, 160); }
  }
  return out;
}

module.exports = { send };
