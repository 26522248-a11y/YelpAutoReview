'use strict';
// Đọc file input: JSON / YAML / CSV / TXT → { orders, accounts, proxies, options }.
const fs = require('fs');
const path = require('path');
const YAML = require('yaml');

function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (c !== '\r') cell += c;
  }
  if (cell.length || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(x => String(x).trim()));
}

function normalizeOrder(o) {
  const url = String(o.url || o.link || '').trim();
  if (!/\/biz\/[A-Za-z0-9_-]+/.test(url)) throw new Error('Link map không hợp lệ: ' + (url || '(trống)'));
  const alias = url.match(/\/biz\/([A-Za-z0-9_-]+)/)?.[1];
  const count = Math.max(1, Number(o.count || o.need || o.total || 1));
  const rating = Math.min(5, Math.max(1, Math.round(Number(o.rating || 5))));
  let texts = o.texts || o.text || [];
  if (typeof texts === 'string') texts = texts.trim() ? [{ text: texts.trim(), rating }] : [];
  if (!Array.isArray(texts)) texts = [];
  texts = texts.map(x => typeof x === 'string' ? { text: x, rating } : { text: String(x.text || ''), rating: Number(x.rating || rating) }).filter(x => x.text.trim().length >= 20);
  return {
    url, alias, count, rating,
    perDay: Math.max(0, Number(o.perDay || o.perday || 0)),
    priority: String(o.priority || o.vip || '').trim(),
    texts,
  };
}

function fromArray(arr) {
  if (!Array.isArray(arr)) throw new Error('Input phải là object hoặc array');
  // Mảng toàn email:pass → accounts; còn lại coi là orders.
  if (arr.length && arr.every(x => typeof x === 'string' && /^[^@\s]+@[^@\s]+:.+/.test(x))) return { accounts: arr };
  return { orders: arr.map(normalizeOrder) };
}

function parseTxt(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith('#'));
  if (!lines.length) return { orders: [] };
  if (lines.every(l => /^[^@\s]+@[^@\s]+:.+/.test(l))) return { accounts: lines };
  const orders = lines.map(l => {
    const [url, count, perDay, priority, rating] = l.split(/[|,;]/).map(s => s.trim());
    return normalizeOrder({ url, count, perDay, priority, rating });
  });
  return { orders };
}

function parseCsvInput(text) {
  text = text.split(/\r?\n/).filter(l => !l.trim().startsWith('#')).join('\n');
  const rows = parseCsv(text);
  if (!rows.length) return { orders: [] };
  const head = rows[0].map(h => h.trim().toLowerCase());
  const accountsHead = head.includes('email') && head.includes('password');
  if (accountsHead) {
    const ei = head.indexOf('email'), pi = head.indexOf('password');
    return { accounts: rows.slice(1).map(r => `${r[ei]}:${r[pi]}`).filter(x => /^[^@\s]+@[^@\s]+:.+/.test(x)) };
  }
  const idx = k => head.indexOf(k);
  const orders = rows.slice(1).map(r => {
    const get = k => (idx(k) >= 0 ? r[idx(k)] : '');
    return normalizeOrder({ url: get('url') || get('link') || r[0], count: get('count') || get('total') || get('need') || 1, perDay: get('perday') || get('per_day'), priority: get('priority') || get('vip'), rating: get('rating'), text: get('text') });
  });
  return { orders };
}

function loadInput(file) {
  const p = path.resolve(file);
  if (!fs.existsSync(p)) throw new Error('Không thấy file input: ' + p);
  const text = fs.readFileSync(p, 'utf8');
  const ext = path.extname(p).toLowerCase();
  let data;
  if (ext === '.json') data = JSON.parse(text);
  else if (ext === '.yaml' || ext === '.yml') data = YAML.parse(text);
  else if (ext === '.csv') data = parseCsvInput(text);
  else if (ext === '.txt') data = parseTxt(text);
  else throw new Error('Định dạng input không hỗ trợ: ' + ext + ' (dùng .json/.yaml/.csv/.txt)');

  if (Array.isArray(data)) data = fromArray(data);
  else if (data && Array.isArray(data.orders)) data = { ...data, orders: data.orders.map(normalizeOrder) };
  else if (data && !data.orders && !data.accounts) throw new Error('Input phải có "orders" hoặc "accounts"');

  const out = {
    orders: (data.orders || []).map(normalizeOrder),
    accounts: (data.accounts || []).map(String).filter(x => /^[^@\s]+@[^@\s]+:.+/.test(x)),
    proxies: (data.proxies || []).map(String).filter(Boolean),
    options: data.options || {},
    source: p,
  };
  if (!out.orders.length && !out.accounts.length && !out.proxies.length) throw new Error('File input rỗng: cần orders/accounts/proxies');
  return out;
}

module.exports = { loadInput, normalizeOrder };
