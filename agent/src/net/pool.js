'use strict';
// Per-worker HTTP connection pool. One TLS connection is reused for every
// request in a worker's lifetime (HTTP/2 multiplexing when the origin supports
// it, keep-alive HTTP/1.1 otherwise). Every phase has a hard timeout and every
// body is byte-capped, so an agent command can never hang on a socket.

const net = require('net');
const tls = require('tls');
const zlib = require('zlib');
const http2 = require('http2');
const https = require('https');
const dns = require('dns');
try { dns.setDefaultResultOrder('ipv4first'); } catch (e) { /* older Node */ }
const { now, withTimeout, abortError } = require('../core/util');
const { AppError, CODES } = require('../core/errors');
const { tlsOptions, h2Settings, baseHeaders, orderHeaders } = require('./fingerprint');

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';

function taggedError(message, code, status) {
  const e = /** @type {any} */ (new Error(message));
  e.code = code;
  if (status) e.status = status;
  return e;
}

function readChunk(sock, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    let timer = null;
    const onData = d => { cleanup(); resolve(d); };
    const onErr = e => { cleanup(); reject(e); };
    const onEnd = () => { cleanup(); reject(taggedError('socket closed mid-handshake', CODES.NETWORK_TIMEOUT)); };
    const onAbort = () => { cleanup(); reject(abortError()); };
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      sock.removeListener('data', onData);
      sock.removeListener('error', onErr);
      sock.removeListener('close', onEnd);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    timer = setTimeout(() => { cleanup(); reject(taggedError(`handshake read timeout after ${timeoutMs}ms`, CODES.NETWORK_TIMEOUT)); }, Math.max(1, timeoutMs));
    sock.once('data', onData);
    sock.once('error', onErr);
    sock.once('close', onEnd);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function readExact(sock, n, timeoutMs, signal) {
  let buf = Buffer.alloc(0);
  const end = now() + timeoutMs;
  while (buf.length < n) {
    const left = Math.max(1, end - now());
    const chunk = await readChunk(sock, left, signal);
    buf = Buffer.concat([buf, chunk]);
  }
  const out = buf.slice(0, n);
  const rest = buf.slice(n);
  if (rest.length) sock.unshift(rest);
  return out;
}

async function readUntil(sock, token, opts = {}) {
  const max = Number(opts.max || 16384);
  const end = now() + Number(opts.timeoutMs || 10000);
  let buf = Buffer.alloc(0);
  for (;;) {
    const idx = buf.indexOf(token);
    if (idx >= 0) {
      const out = buf.slice(0, idx + token.length);
      const rest = buf.slice(idx + token.length);
      if (rest.length) sock.unshift(rest);
      return out;
    }
    if (buf.length > max) throw taggedError('proxy handshake response too large', CODES.PROXY_DEAD);
    const left = Math.max(1, end - now());
    buf = Buffer.concat([buf, await readChunk(sock, left, opts.signal)]);
  }
}

function connectTcp(host, port, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port });
    sock.setNoDelay(true);
    let timer = null;
    const done = (err) => {
      if (timer) clearTimeout(timer);
      sock.removeListener('connect', onConnect);
      sock.removeListener('error', onError);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (err) { sock.destroy(); reject(err); rescue(); } else resolve(sock);
    };
    const rescue = () => {};
    const onConnect = () => {
      try { sock.setKeepAlive(true, 30000); } catch (e) { /* best effort */ }
      done(null);
    };
    const onError = e => done(taggedError(`tcp connect ${host}:${port} failed: ${e.message}`, CODES.NETWORK_TIMEOUT));
    const onAbort = () => done(abortError());
    timer = setTimeout(() => done(taggedError(`tcp connect timeout ${host}:${port} after ${timeoutMs}ms`, CODES.NETWORK_TIMEOUT)), Math.max(1, timeoutMs));
    sock.once('connect', onConnect);
    sock.once('error', onError);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function httpConnect(proxy, host, port, timeoutMs, signal) {
  const sock = await connectTcp(proxy.host, proxy.port, timeoutMs, signal);
  try {
    const auth = proxy.u || proxy.p
      ? `Proxy-Authorization: Basic ${Buffer.from(`${proxy.u || ''}:${proxy.p || ''}`).toString('base64')}\r\n`
      : '';
    sock.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n${auth}Proxy-Connection: keep-alive\r\n\r\n`);
    const head = await readUntil(sock, Buffer.from('\r\n\r\n'), { timeoutMs, signal, max: 16384 });
    const text = head.toString('latin1');
    const m = /^HTTP\/\d\.\d\s+(\d{3})/.exec(text);
    if (!m) throw taggedError('bad proxy CONNECT response', CODES.PROXY_DEAD);
    const status = Number(m[1]);
    if (status !== 200) {
      const e = taggedError(`proxy CONNECT rejected with ${status}`, status === 407 ? CODES.PROXY_DEAD : CODES.NETWORK_TIMEOUT, status);
      throw e;
    }
    return sock;
  } catch (e) {
    // Never leak a TCP socket when the proxy refuses (407) or times out.
    try { sock.destroy(); } catch (x) { /* ignore */ }
    throw e;
  }
}

async function socks5Connect(proxy, host, port, timeoutMs, signal) {
  const sock = await connectTcp(proxy.host, proxy.port, timeoutMs, signal);
  try {
    const end = now() + timeoutMs;
    const left = () => Math.max(1, end - now());
    const needAuth = !!(proxy.u || proxy.p);
    sock.write(Buffer.from(needAuth ? [0x05, 0x02, 0x00, 0x02] : [0x05, 0x01, 0x00]));
    const greeting = await readExact(sock, 2, left(), signal);
    if (greeting[0] !== 0x05) throw taggedError('not a socks5 proxy', CODES.PROXY_DEAD);
    if (greeting[1] === 0x02) {
      const u = Buffer.from(proxy.u || '');
      const p = Buffer.from(proxy.p || '');
      sock.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]));
      const authRes = await readExact(sock, 2, left(), signal);
      if (authRes[1] !== 0x00) throw taggedError('socks5 auth rejected', CODES.PROXY_DEAD, 407);
    } else if (greeting[1] !== 0x00) {
      throw taggedError('socks5: no acceptable auth method', CODES.PROXY_DEAD);
    }
    const hostBuf = Buffer.from(host);
    const portBuf = Buffer.from([(port >> 8) & 0xff, port & 0xff]);
    sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, portBuf]));
    const head = await readExact(sock, 4, left(), signal);
    if (head[0] !== 0x05 || head[1] !== 0x00) {
      throw taggedError(`socks5 CONNECT failed (code ${head[1]})`, head[1] === 0x02 ? CODES.PROXY_DEAD : CODES.NETWORK_TIMEOUT);
    }
    if (head[3] === 0x01) await readExact(sock, 4 + 2, left(), signal);
    else if (head[3] === 0x03) {
      const len = await readExact(sock, 1, left(), signal);
      await readExact(sock, len[0] + 2, left(), signal);
    } else if (head[3] === 0x04) await readExact(sock, 16 + 2, left(), signal);
    return sock;
  } catch (e) {
    try { sock.destroy(); } catch (x) { /* ignore */ }
    throw e;
  }
}

async function openTunnel(proxy, host, port, timeoutMs, signal) {
  if (!proxy) return connectTcp(host, port, timeoutMs, signal);
  if (proxy.kind === 'socks5') return socks5Connect(proxy, host, port, timeoutMs, signal);
  return httpConnect(proxy, host, port, timeoutMs, signal);
}

function connectTls(socket, host, alpn, timeoutMs, signal, extraTls = {}) {
  return new Promise((resolve, reject) => {
    const t = tls.connect({ ...extraTls, socket, servername: host, ALPNProtocols: alpn, rejectUnauthorized: true });
    let timer = null;
    const done = err => {
      if (timer) clearTimeout(timer);
      t.removeListener('secureConnect', onSecure);
      t.removeListener('error', onError);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (err) { t.destroy(); reject(err); } else resolve(t);
    };
    const onSecure = () => done(null);
    const onError = e => done(taggedError(`tls handshake failed: ${e.message}`, CODES.NETWORK_TIMEOUT, e.code === 'ERR_TLS_CERT_ALTNAME_INVALID' ? null : null));
    const onAbort = () => done(abortError());
    timer = setTimeout(() => done(taggedError(`tls handshake timeout after ${timeoutMs}ms`, CODES.NETWORK_TIMEOUT)), Math.max(1, timeoutMs));
    t.once('secureConnect', onSecure);
    t.once('error', onError);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function decompress(buf, encoding) {
  if (!buf.length) return buf;
  const enc = String(encoding || '').toLowerCase();
  try {
    if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buf);
    if (enc === 'deflate') { try { return zlib.inflateSync(buf); } catch (e) { return zlib.inflateRawSync(buf); } }
    if (enc === 'br') return zlib.brotliDecompressSync(buf);
  } catch (e) {
    return buf;
  }
  return buf;
}

class HttpPool {
  constructor(opts = {}) {
    this.host = opts.host || 'www.yelp.com';
    this.port = Number(opts.port || 443);
    this.proxy = opts.proxy || null;
    this.ua = opts.ua || DEFAULT_UA;
    this.protocol = String(opts.protocol || 'auto');
    this.fingerprint = String(opts.fingerprint || 'chrome');
    this.timeoutMs = Number(opts.timeoutMs || 10000);
    this.maxBodyBytes = Number(opts.maxBodyBytes || 4 * 1024 * 1024);
    this.session = null;
    this.agent = null;
    this.socket = null;
    this.protocolUsed = null;
    this.broken = false;
    this.requests = 0;
    this.bytes = 0;
    this._connecting = null;
  }

  _asyncConnect(alpn) {
    const scope = optsSignal(this._signal ? this._signal.signal : null, this.timeoutMs);
    return (async () => {
      const raw = await openTunnel(this.proxy, this.host, this.port, this.timeoutMs, scope.signal);
      const secure = await connectTls(raw, this.host, alpn, this.timeoutMs, scope.signal, tlsOptions(this.fingerprint, this.host));
      return secure;
    })().finally(() => scope.cancel());
  }

  async _ensure() {
    if (this.protocolUsed === 'h2' && this.session && !this.session.destroyed && !this.broken) return;
    if (this.protocolUsed === 'h1' && this.agent && !this.broken) return;
    if (this._connecting) return this._connecting;
    this._connecting = this._doConnect().finally(() => { this._connecting = null; });
    return this._connecting;
  }

  async _doConnect() {
    this.close();
    this.broken = false;
    this._signal = new AbortController();
    const want = this.protocol;
    if (want === 'h1') {
      this._setupH1(null);
      this.protocolUsed = 'h1';
      return;
    }
    let secure = null;
    try {
      secure = await this._asyncConnect(want === 'h2' ? ['h2'] : ['h2', 'http/1.1']);
      if (secure.alpnProtocol === 'h2') {
        await this._setupH2(secure);
        this.protocolUsed = 'h2';
        return;
      }
      if (want === 'h2') throw taggedError('origin did not negotiate h2', CODES.NETWORK_TIMEOUT);
      this._setupH1(secure);
      this.protocolUsed = 'h1';
    } catch (e) {
      if (secure) { try { secure.destroy(); } catch (x) {} }
      if (want === 'auto') {
        this._setupH1(null);
        this.protocolUsed = 'h1';
        return;
      }
      this.broken = true;
      throw e;
    }
  }

  _setupH1(firstSocket) {
    let first = firstSocket || null;
    this.agent = new https.Agent(/** @type {any} */ ({
      keepAlive: true,
      maxSockets: 1,
      maxFreeSockets: 1,
      keepAliveMsecs: 15000,
      createConnection: (options, cb) => {
        if (first) {
          const s = first;
          first = null;
          cb(null, s);
          return;
        }
        this._asyncConnect(['http/1.1']).then(s => cb(null, s)).catch(e => cb(e));
      },
    }));
    this.socket = first;
  }

  async _setupH2(socket) {
    this.socket = socket;
    const origin = `https://${this.host}:${this.port}`;
    const session = http2.connect(origin, {
      createConnection: () => socket,
      settings: { enablePush: false, ...h2Settings(this.fingerprint) },
    });
    await new Promise((/** @type {(v?: any) => void} */ resolve, /** @type {(e?: any) => void} */ reject) => {
      let timer = null;
      const done = err => {
        if (timer) clearTimeout(timer);
        session.removeListener('connect', onConnect);
        session.removeListener('error', onError);
        if (err) reject(err); else resolve();
      };
      const onConnect = () => done(null);
      const onError = e => done(taggedError(`http2 session error: ${e.message}`, CODES.NETWORK_TIMEOUT));
      timer = setTimeout(() => done(taggedError('http2 session timeout', CODES.NETWORK_TIMEOUT)), this.timeoutMs);
      session.once('connect', onConnect);
      session.once('error', onError);
    });
    session.on('error', () => { this.broken = true; });
    session.on('goaway', () => { this.broken = true; });
    session.on('close', () => { this.broken = true; });
    this.session = session;
  }

  async request(req = {}) {
    const method = String(req.method || 'GET').toUpperCase();
    const path = req.path || '/';
    const timeoutMs = Number(req.timeoutMs || this.timeoutMs);
    const signal = req.signal;
    const body = req.body == null ? null : Buffer.from(String(req.body));
    const headers = this._headers(req.headers || {}, body, method);

    if (signal && signal.aborted) throw abortError();
    await this._ensure();
    this.requests++;
    const t0 = now();
    const out = this.protocolUsed === 'h2'
      ? await this._requestH2(method, path, headers, body, timeoutMs, signal)
      : await this._requestH1(method, path, headers, body, timeoutMs, signal);
    const buf = decompress(out.body, out.headers['content-encoding']);
    this.bytes += buf.length;
    return {
      status: out.status,
      headers: out.headers,
      rawHeaders: out.rawHeaders,
      text: buf.toString('utf8'),
      buf,
      bytes: buf.length,
      ms: now() - t0,
      protocol: this.protocolUsed,
    };
  }

  _headers(extra, body, method) {
    const h = {
      ...baseHeaders(this.fingerprint, this.ua),
      'user-agent': this.ua,
      accept: 'application/json, text/plain, */*',
      'accept-language': 'en-US,en;q=0.9',
      'accept-encoding': 'gzip, deflate, br',
    };
    for (const [k, v] of Object.entries(extra || {})) {
      if (v == null) continue;
      h[String(k).toLowerCase()] = String(v);
    }
    if (body != null) h['content-length'] = String(body.length);
    else if (method !== 'GET' && method !== 'HEAD') h['content-length'] = '0';
    return orderHeaders(this.fingerprint, h);
  }

  _requestH1(method, path, headers, body, timeoutMs, signal) {
    return new Promise((resolve, reject) => {
      let req = null;
      let timer = null;
      let done = false;
      const finish = (err, value) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        if (err) reject(err); else resolve(value);
      };
      const onAbort = () => { if (req) req.destroy(abortError()); finish(abortError()); };
      try {
        req = https.request({
          host: this.host,
          port: this.port,
          method,
          path,
          headers: { ...headers, host: this.host },
          agent: this.agent,
          servername: this.host,
        }, res => {
          const chunks = [];
          let size = 0;
          res.on('data', chunk => {
            size += chunk.length;
            if (size > this.maxBodyBytes) {
              res.destroy();
              this.broken = true;
              finish(taggedError(`response body exceeds ${this.maxBodyBytes} bytes`, CODES.RESPONSE_TOO_LARGE));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => finish(null, {
            status: res.statusCode,
            headers: res.headers,
            rawHeaders: res.rawHeaders,
            body: Buffer.concat(chunks),
          }));
          res.on('error', e => finish(taggedError(`response stream error: ${e.message}`, CODES.NETWORK_TIMEOUT)));
        });
        req.on('error', e => {
          this.broken = true;
          finish(taggedError(`http request failed: ${e.message}`, e.code === 'ETIMEDOUT' ? CODES.NETWORK_TIMEOUT : CODES.NETWORK_TIMEOUT));
        });
        timer = setTimeout(() => {
          if (req) req.destroy(taggedError(`request timeout after ${timeoutMs}ms`, CODES.NETWORK_TIMEOUT));
          this.broken = true;
          finish(taggedError(`request timeout after ${timeoutMs}ms`, CODES.NETWORK_TIMEOUT));
        }, Math.max(1, timeoutMs));
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        if (body != null) req.write(body);
        req.end();
      } catch (e) {
        finish(taggedError(`http request setup failed: ${e.message}`, CODES.NETWORK_TIMEOUT));
      }
    });
  }

  _requestH2(method, path, headers, body, timeoutMs, signal) {
    return new Promise((resolve, reject) => {
      const stream = this.session.request({
        ':method': method,
        ':path': path,
        ':authority': this.host,
        ':scheme': 'https',
        ...headers,
      });
      let status = 0;
      let resHeaders = {};
      let rawHeaders = [];
      const chunks = [];
      let size = 0;
      let done = false;
      let timer = null;
      const finish = (err, value) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        if (err) {
          try { stream.destroy(); } catch (e) {}
          reject(err);
        } else resolve(value);
      };
      const onAbort = () => finish(abortError());
      stream.on('response', h => {
        status = Number(h[':status'] || 0);
        resHeaders = {};
        rawHeaders = [];
        for (const [k, v] of Object.entries(h)) {
          if (k.startsWith(':')) continue;
          rawHeaders.push(k, v);
          resHeaders[k] = Array.isArray(v) ? v.join(', ') : String(v);
        }
      });
      stream.on('data', chunk => {
        size += chunk.length;
        if (size > this.maxBodyBytes) {
          this.broken = true;
          finish(taggedError(`response body exceeds ${this.maxBodyBytes} bytes`, CODES.RESPONSE_TOO_LARGE));
          return;
        }
        chunks.push(chunk);
      });
      stream.on('end', () => finish(null, { status, headers: resHeaders, rawHeaders, body: Buffer.concat(chunks) }));
      stream.on('error', e => {
        this.broken = true;
        finish(taggedError(`http2 stream error: ${e.message}`, CODES.NETWORK_TIMEOUT));
      });
      timer = setTimeout(() => {
        this.broken = true;
        finish(taggedError(`request timeout after ${timeoutMs}ms`, CODES.NETWORK_TIMEOUT));
      }, Math.max(1, timeoutMs));
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      if (body != null) stream.end(body);
      else stream.end();
    });
  }

  close() {
    try { if (this.session) this.session.destroy(); } catch (e) {}
    try { if (this.agent) this.agent.destroy(); } catch (e) {}
    try { if (this.socket) this.socket.destroy(); } catch (e) {}
    this.session = null;
    this.agent = null;
    this.socket = null;
    this.protocolUsed = null;
    this.broken = false;
  }
}

// Internal helper: a timeout-scoped AbortSignal for one connect attempt.
function optsSignal(parent, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, ms));
  const onParent = () => controller.abort();
  if (parent) parent.addEventListener('abort', onParent, { once: true });
  return {
    signal: controller.signal,
    cancel: () => {
      clearTimeout(timer);
      if (parent) parent.removeEventListener('abort', onParent);
    },
  };
}

// One pool per proxy/UA pair. Workers call this and own the returned pool.
class PoolRegistry {
  constructor(opts = {}) {
    this.opts = opts;
    this.pools = new Map();
  }

  get({ proxyUrl, ua, protocol }) {
    const key = `${proxyUrl || 'direct://'}|${protocol || this.opts.protocol || 'auto'}|${String(ua || '').slice(0, 80)}`;
    if (this.pools.has(key)) return this.pools.get(key);
    const proxy = proxyUrl ? require('../net/proxyUrl').parseProxyUrl(proxyUrl) : null;
    const pool = new HttpPool({
      host: this.opts.host, port: this.opts.port,
      proxy, ua: ua || DEFAULT_UA,
      protocol: protocol || this.opts.protocol || 'auto',
      fingerprint: this.opts.fingerprint || 'chrome',
      timeoutMs: this.opts.connectMs || 10000,
      maxBodyBytes: this.opts.maxBodyBytes,
    });
    this.pools.set(key, pool);
    return pool;
  }

  close() {
    for (const p of this.pools.values()) {
      try { p.close(); } catch (e) {}
    }
    this.pools.clear();
  }
}

module.exports = { HttpPool, PoolRegistry, openTunnel, readUntil, readExact, DEFAULT_UA };
