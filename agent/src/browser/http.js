'use strict';
// HTTP/1.1 client tối giản, keep-alive, đi qua proxy (HTTP CONNECT hoặc SOCKS5).
// Mục tiêu: 1 tunnel TLS tái sử dụng cho nhiều request (login → profile → create → verify)
// để đường nóng chỉ còn 1 request Yelp thay vì mở lại tunnel mỗi lần.
const net = require('net'), tls = require('tls'), zlib = require('zlib');
const { openTunnel } = require('../net/pool');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
const sleep = ms => new Promise(r => setTimeout(r, ms));

function dechunk(buf, start) {
  let p = start;
  const parts = [];
  for (;;) {
    const e = buf.indexOf('\r\n', p);
    if (e < 0) return null;
    const n = parseInt(buf.slice(p, e).toString('latin1').split(';')[0], 16);
    if (Number.isNaN(n)) return null;
    if (n === 0) {
      // kết thúc: CRLF sau chunk 0, bỏ qua trailer đơn giản
      const end = buf.indexOf('\r\n', e + 2);
      if (end < 0) return null;
      return { body: Buffer.concat(parts), end: end + 2 };
    }
    if (buf.length < e + 2 + n + 2) return null;
    parts.push(buf.slice(e + 2, e + 2 + n));
    p = e + 2 + n + 2;
  }
}

class Reader {
  constructor(sock) {
    this.sock = sock;
    this.buf = Buffer.alloc(0);
    this.waiter = null;
    this.err = null;
    this.ended = false;
    sock.on('data', d => { this.buf = Buffer.concat([this.buf, d]); this.pump(); });
    sock.on('end', () => { this.ended = true; this.pump(); });
    sock.on('close', () => { this.ended = true; this.pump(); });
    sock.on('error', e => { this.err = e; this.pump(); });
  }

  read() { return new Promise((res, rej) => { this.waiter = { res, rej }; this.pump(); }); }

  pump() {
    if (!this.waiter) return;
    let r = null, fatal = null;
    try { r = this.parse(); } catch (e) { fatal = e; }
    if (fatal) { const w = this.waiter; this.waiter = null; w.rej(fatal); return; }
    if (r) { const w = this.waiter; this.waiter = null; w.res(r); return; }
    if (this.err) { const w = this.waiter; this.waiter = null; w.rej(this.err); return; }
    if (this.ended) { const w = this.waiter; this.waiter = null; w.rej(new Error('socket closed mid-response')); }
  }

  parse() {
    const he = this.buf.indexOf('\r\n\r\n');
    if (he < 0) return null;
    const lines = this.buf.slice(0, he).toString('latin1').split('\r\n');
    const m = /^HTTP\/\d\.\d\s+(\d{3})/.exec(lines[0] || '');
    if (!m) throw new Error('bad status line: ' + String(lines[0]).slice(0, 60));
    const status = Number(m[1]);
    const headers = {}, raw = {};
    for (const line of lines.slice(1)) {
      const i = line.indexOf(':');
      if (i <= 0) continue;
      const k = line.slice(0, i).trim().toLowerCase(), v = line.slice(i + 1).trim();
      headers[k] = v;
      (raw[k] = raw[k] || []).push(v);
    }
    const bodyStart = he + 4;
    let body = null, end = -1;
    const te = String(headers['transfer-encoding'] || '').toLowerCase();
    if (te.includes('chunked')) {
      const r = dechunk(this.buf, bodyStart);
      if (!r) return null;
      body = r.body; end = r.end;
    } else if (headers['content-length'] != null) {
      const len = Number(headers['content-length']);
      if (!Number.isFinite(len)) throw new Error('bad content-length');
      end = bodyStart + len;
      if (this.buf.length < end) return null;
      body = this.buf.slice(bodyStart, end);
    } else {
      if (!this.ended) return null;
      end = this.buf.length;
      body = this.buf.slice(bodyStart, end);
    }
    this.buf = this.buf.slice(end);
    return { status, headers, raw, body };
  }
}

const NCAA = new Set(['connection', 'content-length', 'transfer-encoding']);

class Client {
  constructor(o = {}) {
    this.proxy = o.proxy || null;
    this.host = o.host || 'www.yelp.com';
    this.timeout = Number(o.timeout || 20000);
    this.ua = o.ua || UA;
    this.sock = null;
    this.reader = null;
    this.dead = true;
    this.requests = 0;
    this.bytes = 0;
    this.ms = 0;
  }

  async connect() {
    let raw;
    if (this.proxy) raw = await openTunnel(this.proxy, this.host, 443, this.timeout);
    else {
      raw = net.connect(443, this.host);
      raw.setTimeout(this.timeout, () => raw.destroy(new Error('connect timeout')));
    }
    const t = tls.connect({ socket: raw, servername: this.host, ALPNProtocols: ['http/1.1'] });
    await new Promise((/** @type {(v?: any) => void} */ res, /** @type {(e?: any) => void} */ rej) => {
      const tm = setTimeout(() => { t.destroy(); rej(new Error('tls timeout')); }, this.timeout);
      t.once('secureConnect', () => { clearTimeout(tm); res(); });
      t.once('error', e => { clearTimeout(tm); rej(e); });
    });
    this.sock = t;
    this.reader = new Reader(t);
    this.dead = false;
  }

  async ensure() {
    if (this.sock && !this.dead) return;
    this.close();
    await this.connect();
  }

  async request(o = {}) {
    const method = String(o.method || 'GET').toUpperCase();
    const path = o.path || '/';
    const body = o.body == null ? null : Buffer.from(o.body);
    await this.ensure();
    const headers = Object.assign({
      host: this.host,
      'user-agent': this.ua,
      accept: '*/*',
      'accept-language': 'en-US,en;q=0.9',
      'accept-encoding': 'gzip',
      connection: 'keep-alive',
    }, o.headers || {});
    let head = method + ' ' + path + ' HTTP/1.1\r\n';
    for (const [k, v] of Object.entries(headers)) {
      if (v == null || NCAA.has(k.toLowerCase())) continue;
      head += k + ': ' + v + '\r\n';
    }
    if (body != null) head += 'content-length: ' + body.length + '\r\n';
    else if (method !== 'GET' && method !== 'HEAD') head += 'content-length: 0\r\n';
    head += 'connection: keep-alive\r\n\r\n';
    const t0 = Date.now();
    this.requests++;
    try {
      this.sock.write(head);
      if (body != null) this.sock.write(body);
      const res = await Promise.race([
        this.reader.read(),
        new Promise((_, rej) => setTimeout(() => rej(new Error('read timeout')), Number(o.timeout || this.timeout))),
      ]);
      this.ms += Date.now() - t0;
      this.bytes += body ? body.length : 0;
      let buf = res.body;
      const enc = String(res.headers['content-encoding'] || '').toLowerCase();
      if (buf.length && (enc === 'gzip' || enc === 'x-gzip')) buf = zlib.gunzipSync(buf);
      else if (buf.length && enc === 'deflate') { try { buf = zlib.inflateSync(buf); } catch (e) { buf = zlib.inflateRawSync(buf); } }
      else if (buf.length && enc === 'br') buf = zlib.brotliDecompressSync(buf);
      this.bytes += buf.length;
      if (/close/i.test(String(res.headers.connection || ''))) this.close();
      return { status: res.status, headers: res.headers, raw: res.raw, text: buf.toString('utf8'), buf, bytes: buf.length, ms: Date.now() - t0 };
    } catch (e) {
      this.close();
      throw e;
    }
  }

  close() {
    this.dead = true;
    try { this.sock && this.sock.destroy(); } catch (e) {}
    this.sock = null; this.reader = null;
  }
}

// Chạy song song có giới hạn, giữ thứ tự kết quả.
async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const n = Math.max(1, Math.min(Number(limit) || 1, items.length || 1));
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: n }, worker));
  return out;
}

module.exports = { Client, Reader, UA, mapPool, sleep, dechunk };
