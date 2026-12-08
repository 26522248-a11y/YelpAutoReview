'use strict';
// Proxy pool bền: health score, quarantine theo mã lỗi, session naming, chọn theo score.
// Phân biệt rõ: lỗi mạng tạm thời (retry ngay), 429/403 (cooldown), 407 (hết quota -> retire).
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const C = require('../../autoreview/lib/core');
const { atomicWrite } = require('./state');

function keyOf(p) {
  return (p.host ? p.host + ':' + p.port : 'u:' + p.u) + '|' + (p.kind || 'http');
}

function parseList(text) {
  return C.pairsText(String(text || '')).map(p => {
    const q = { ...p };
    // Host:port không kèm scheme: nhận diện SOCKS5 theo tên host/cổng phổ biến.
    if ((!q.kind || q.kind === 'http') && (/socks/i.test(String(q.host || '')) || [1080, 1081, 9050, 10000, 10001].includes(Number(q.port)))) q.kind = 'socks5';
    q.key = keyOf(q);
    return q;
  });
}

function loadFile(file) {
  try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); return j && typeof j === 'object' ? j : {}; } catch (e) { return {}; }
}

class ProxyPool {
  constructor(opts = {}) {
    this.file = opts.file;
    this.items = opts.proxies || [];
    this.health = this.file ? loadFile(this.file) : {};
    this.dead = new Set();
    this.used = 0;
  }

  save() {
    if (!this.file) return;
    try { atomicWrite(this.file, JSON.stringify(this.health, null, 1)); } catch (e) {}
  }

  all() { return this.items.slice(); }
  alive() {
    const now = Date.now();
    return this.items.filter(p => {
      if (this.dead.has(p.key)) return false;
      const h = this.health[p.key];
      return !(h && h.until && h.until > now);
    });
  }

  score(p) {
    const h = this.health[p.key] || {};
    return (h.ok || 0) * 2 - (h.fail || 0) * 3 - (h.quota || 0) * 5 - (h.lastAt ? Math.min(5, (Date.now() - h.lastAt) / 600000) : 0);
  }

  // Chọn proxy ít dùng + score cao; trả session object (sticky id, city nếu cần).
  pick(o = {}) {
    const pool = this.alive();
    if (!pool.length) return null;
    const scored = pool.slice().sort((a, b) => this.score(b) - this.score(a));
    // Ưu tiên nửa đầu (chất lượng), nhưng xoay vòng để không đốt 1 account.
    const slice = scored.slice(0, Math.max(1, Math.ceil(scored.length * 0.6)));
    const p = slice[this.used++ % slice.length];
    return { ...this.session(p, o), key: p.key, base: p };
  }

  session(p, o = {}) {
    const secs = Number(o.ttl || 1800);
    // Proxy có host:port là endpoint cố định (provider tự xoay session) -> không chèn suffix.
    if (p.host && p.port) return { ...p };
    const rnd = crypto.randomBytes(4).toString('hex');
    const city = o.city ? '-city-' + String(o.city).replace(/[^a-z0-9_]/gi, '_').toLowerCase() : '';
    return { ...p, u: String(p.u || '') + city + '-sessid-' + rnd + '-sesstime-' + secs };
  }

  report(px, ok, code) {
    if (!px || !px.key) return;
    const h = this.health[px.key] || { ok: 0, fail: 0, quota: 0 };
    h.lastAt = Date.now();
    h.lastCode = String(code || '');
    if (ok) { h.ok++; h.fail = 0; }
    else {
      h.fail++;
      if (/^40[37]$/.test(String(code))) h.until = Date.now() + 3600e3;
      else if (/^429$/.test(String(code))) h.until = Date.now() + 180e3;
      else if (h.fail >= 3) h.until = Date.now() + 600e3;
    }
    if (/^407$/.test(String(code))) h.quota++;
    if ((h.quota || 0) >= 2) this.dead.add(px.key);
    this.health[px.key] = h;
    this.save();
  }

  stats() {
    return this.items.map(p => ({ key: p.key, ...(this.health[p.key] || { ok: 0, fail: 0, quota: 0 }), dead: this.dead.has(p.key) }));
  }
}

module.exports = { ProxyPool, parseList, keyOf };
