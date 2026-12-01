'use strict';
// Google Sheets client bằng service account, không cần npm package.
const fs = require('fs'), crypto = require('crypto');

const SCOPE = 'https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive';
let tok = { v: '', exp: 0 };

function b64(x) { return Buffer.from(typeof x === 'string' ? x : JSON.stringify(x)).toString('base64url'); }

async function token(cfg) {
  if (tok.v && Date.now() < tok.exp) return tok.v;
  const cred = JSON.parse(fs.readFileSync(cfg.credentialsPath, 'utf8'));
  const now = Math.floor(Date.now() / 1000);
  const unsigned = b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64({ iss: cred.client_email, scope: SCOPE, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3500 });
  const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(cred.private_key, 'base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: unsigned + '.' + sig }),
  });
  const j = await r.json();
  if (!j.access_token) throw new Error('sheets auth: ' + (j.error_description || j.error || r.status));
  tok = { v: j.access_token, exp: Date.now() + (j.expires_in - 60) * 1000 };
  return tok.v;
}

async function api(cfg, path, opt = {}) {
  const t = await token(cfg);
  const r = await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + cfg.spreadsheetId + path, {
    method: opt.method || 'GET',
    headers: { authorization: 'Bearer ' + t, 'content-type': 'application/json' },
    body: opt.body ? JSON.stringify(opt.body) : undefined,
  });
  const text = await r.text();
  if (!r.ok) throw new Error('sheets ' + r.status + ': ' + text.slice(0, 300));
  return text ? JSON.parse(text) : {};
}

const q = s => encodeURIComponent("'" + String(s).replace(/'/g, "''") + "'");
const rng = (s, a) => q(s) + '!' + a;

async function meta(cfg) {
  const t = await token(cfg);
  const r = await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + cfg.spreadsheetId + '?fields=sheets.properties.title', { headers: { authorization: 'Bearer ' + t } });
  const j = await r.json();
  if (!r.ok) throw new Error('sheets meta ' + r.status + ': ' + JSON.stringify(j).slice(0, 200));
  return (j.sheets || []).map(x => x.properties.title);
}

async function tabs(cfg) {
  const t = await token(cfg);
  const r = await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + cfg.spreadsheetId + '?fields=sheets.properties(sheetId,title)', { headers: { authorization: 'Bearer ' + t } });
  const j = await r.json();
  if (!r.ok) throw new Error('sheets tabs ' + r.status);
  return (j.sheets || []).map(x => ({ id: x.properties.sheetId, title: x.properties.title }));
}

async function batch(cfg, requests) { return api(cfg, ':batchUpdate', { method: 'POST', body: { requests } }); }

async function addSheet(cfg, title) {
  return api(cfg, ':batchUpdate', { method: 'POST', body: { requests: [{ addSheet: { properties: { title } } }] } });
}

async function ensureSheet(cfg, title, headers) {
  const names = await meta(cfg);
  if (!names.includes(title)) await addSheet(cfg, title);
  const rows = await get(cfg, title, 'A1:ZZ1');
  if (!rows.length || !rows[0] || !rows[0].length) await set(cfg, title, 'A1', [headers]);
}

async function get(cfg, sheet, a1) {
  const t = await token(cfg);
  const r = await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + cfg.spreadsheetId + '/values/' + rng(sheet, a1) + '?valueRenderOption=UNFORMATTED_VALUE', { headers: { authorization: 'Bearer ' + t } });
  if (r.status === 404) return [];
  const j = await r.json();
  if (!r.ok) throw new Error('sheets get ' + r.status + ': ' + JSON.stringify(j).slice(0, 200));
  return j.values || [];
}

async function set(cfg, sheet, a1, values) {
  return api(cfg, '/values/' + rng(sheet, a1) + '?valueInputOption=RAW', { method: 'PUT', body: { values } });
}

async function clear(cfg, sheet, a1) {
  return api(cfg, '/values/' + rng(sheet, a1) + ':clear', { method: 'POST', body: {} });
}

async function append(cfg, sheet, values) {
  return api(cfg, '/values/' + q(sheet) + ':append?valueInputOption=RAW&insertDataOption=INSERT_ROWS', { method: 'POST', body: { values } });
}

async function share(cfg, email, role = 'writer') {
  const t = await token(cfg);
  const r = await fetch('https://www.googleapis.com/drive/v3/files/' + cfg.spreadsheetId + '/permissions?sendNotificationEmail=true', {
    method: 'POST', headers: { authorization: 'Bearer ' + t, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'user', role, emailAddress: email }),
  });
  if (!r.ok) throw new Error('share ' + r.status + ': ' + (await r.text()).slice(0, 200));
}

async function makePublic(cfg) {
  const t = await token(cfg);
  const r = await fetch('https://www.googleapis.com/drive/v3/files/' + cfg.spreadsheetId + '/permissions', {
    method: 'POST', headers: { authorization: 'Bearer ' + t, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'anyone', role: 'reader' }),
  });
  if (!r.ok) throw new Error('public ' + r.status + ': ' + (await r.text()).slice(0, 200));
}

module.exports = { ensureSheet, get, set, clear, append, share, makePublic, meta, tabs, batch };
