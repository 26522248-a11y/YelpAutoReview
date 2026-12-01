'use strict';
// HTTP qua proxy Oxylabs (CONNECT + TLS) và đi thẳng. Không dependency.
const http = require('http'), tls = require('tls');

function dechunk(buf) {
  const out = []; let p = 0;
  while (p < buf.length) {
    const e = buf.indexOf('\r\n', p); if (e < 0) break;
    const n = parseInt(buf.slice(p, e).toString(), 16); if (!n) break;
    out.push(buf.slice(e + 2, e + 2 + n)); p = e + 2 + n + 2;
  }
  return Buffer.concat(out);
}
function parseResp(buf) {
  const i = buf.indexOf('\r\n\r\n'); if (i < 0) throw new Error('bad response');
  const head = buf.slice(0, i).toString('latin1').split('\r\n');
  const status = parseInt(head[0].split(' ')[1], 10) || 0;
  const h = {};
  for (const l of head.slice(1)) { const k = l.indexOf(':'); if (k > 0) h[l.slice(0, k).toLowerCase()] = l.slice(k + 1).trim(); }
  let body = buf.slice(i + 4);
  if (/chunked/i.test(h['transfer-encoding'] || '')) body = dechunk(body);
  return { status, headers: h, body: body.toString('utf8') };
}

function viaProxy(px, opt) {
  const { host = 'www.yelp.com', path: p = '/', method = 'GET', headers = {}, body = null, timeout = 45000 } = opt || {};
  return new Promise((resolve, reject) => {
    const auth = 'Basic ' + Buffer.from(px.u + ':' + px.p).toString('base64');
    let done = false;
    const fin = (fn, v) => { if (done) return; done = true; clearTimeout(timer); fn(v); };
    const preq = http.request({ host: 'pr.oxylabs.io', port: 7777, method: 'CONNECT', path: host + ':443', agent: false, headers: { host: host + ':443', 'proxy-authorization': auth } });
    const timer = setTimeout(() => { preq.destroy(); fin(reject, new Error('proxy timeout')); }, timeout);
    preq.on('error', e => fin(reject, e));
    preq.end();
    preq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); return fin(reject, new Error('proxy ' + res.statusCode)); }
      const t = tls.connect({ socket, servername: host, ALPNProtocols: ['http/1.1'] });
      t.on('error', e => fin(reject, e));
      t.on('secureConnect', () => {
        const h = Object.assign({ host, connection: 'close', 'accept-encoding': 'identity' }, headers);
        if (body != null) h['content-length'] = Buffer.byteLength(body);
        t.write(`${method} ${p} HTTP/1.1\r\n` + Object.keys(h).map(k => `${k}: ${h[k]}`).join('\r\n') + '\r\n\r\n');
        if (body != null) t.write(body);
      });
      const chunks = [];
      t.on('data', d => chunks.push(d));
      t.on('end', () => { try { fin(resolve, parseResp(Buffer.concat(chunks))); } catch (e) { fin(reject, e); } });
    });
  });
}

async function request(px, opt) {
  if (px) return viaProxy(px, opt);
  const { host = 'www.yelp.com', path: p = '/', method = 'GET', headers = {}, body = null } = opt || {};
  const r = await fetch('https://' + host + p, { method, headers, body: body == null ? undefined : body });
  return { status: r.status, body: await r.text() };
}

async function ipOf(px) {
  const r = await request(px, { host: 'ip.oxylabs.io', path: '/location' });
  try { return JSON.parse(r.body).ip; } catch (e) { return null; }
}

async function gate(px) {
  try {
    const r = await request(px, { path: '/login/' });
    const code = r ? String(r.status) : '000', len = r && r.body ? r.body.length : 0;
    return { code, len, ok: code === '200' && len > 100000 };
  } catch (e) { return { code: '000', len: 0, ok: false, err: e.message }; }
}

const sessionProxy = (base, secs = 1800) => ({ u: base.u + '-sessid-' + Math.random().toString(16).slice(2, 10) + '-sesstime-' + secs, p: base.p });

module.exports = { request, ipOf, gate, sessionProxy };
