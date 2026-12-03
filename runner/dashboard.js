'use strict';
const http = require('http'), fs = require('fs'), path = require('path');
const C = require('../lib/core');

function snapshot() {
  const acc = C.read('accounts'), q = C.read('queue'), r = C.read('reviews'), j = C.read('jobs'), e = C.read('events');
  const today = new Date().toISOString().slice(0, 10), g = {};
  for (const a of acc) g[a.state] = (g[a.state] || 0) + 1;
  let disk = null; try { const s = fs.statfsSync('C:'); disk = +(s.bavail * s.bsize / 1e9).toFixed(2); } catch (err) {}
  let hb = null; try { hb = Math.round((Date.now() - new Date(fs.readFileSync(path.join(C.DIR, 'heartbeat'), 'utf8')).getTime()) / 60000); } catch (err) {}
  return {
    now: new Date().toISOString(), accounts: g, ready: acc.filter(a => a.state === 'valid' && !(a.reviewCount || 0)).length,
    orders: q.map(x => ({ alias: x.alias, name: x.name, done: x.done, need: x.need, status: x.status, note: x.note })),
    reviews: { total: r.length, alive: r.filter(x => x.state === 'recommended').length },
    jobs: { done: j.filter(x => x.status === 'done').length, failed: j.filter(x => x.status === 'failed').length, queued: j.filter(x => x.status === 'queued').length },
    today_events: e.filter(x => String(x.ts).slice(0, 10) === today).length,
    diskGB: disk, heartbeatMin: hb, proxyHealth: C.read('proxyHealth').length, events: e.slice(-10),
  };
}
function page(d) {
  const s = JSON.stringify(d, null, 1).replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));
  return '<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="15"><title>YelpAutoReview</title>' +
    '<style>body{font:14px system-ui;margin:24px;background:#0f1720;color:#d8e1ea}pre{background:#16212c;padding:16px;border-radius:8px;overflow:auto}h1{font-size:18px}</style>' +
    '<h1>YelpAutoReview — ' + d.now + '</h1><pre>' + s + '</pre>';
}
function start(c, a) {
  const port = Number(a.port || 8787);
  const token = String(a.token || c.dashboard?.token || Math.random().toString(36).slice(2, 10));
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.searchParams.get('token') !== token && req.headers['x-token'] !== token) { res.writeHead(401); return res.end('token'); }
    const d = snapshot();
    if (u.pathname === '/api') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(d)); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(page(d));
  });
  return new Promise(r => srv.listen(port, '127.0.0.1', () => {
    console.log('dashboard http://127.0.0.1:' + port + '/?token=' + token);
    r(srv);
  }));
}
module.exports = { start, snapshot };
