'use strict';
const http = require('http');
const crypto = require('crypto');
const { load } = require('./lib/config');
const { Ledger } = require('./lib/ledger');
const { status } = require('./lib/status');

// Read-only local dashboard. Binds 127.0.0.1 and requires the token printed on start.
function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const [k, v] = argv[i].slice(2).split('=');
    out[k] = v !== undefined ? v : (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true);
  }
  return out;
}

const a = args(process.argv.slice(2));
const cfg = load(process.argv.slice(2));
const port = Number(a.port || 8787);
const token = String(a.token || crypto.randomBytes(12).toString('hex'));

function page(st) {
  const rows = Object.entries(st.counts.best || {}).map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`).join('');
  return `<!doctype html><meta charset="utf-8"><title>pipeline</title>
<style>body{font:14px/1.5 system-ui;margin:2rem;max-width:52rem}td,th{padding:.25rem .6rem;text-align:left}code{background:#eee;padding:.1rem .3rem}</style>
<h1>Yelp pipeline</h1>
<p>config <code>${st.configHash}</code> · events ${st.ledger.events} · ledger ${(st.ledger.bytes / 1e6).toFixed(1)} MB</p>
<p>creds ${st.counts.creds} · terminal ${st.counts.terminal} · attempts ${st.counts.attempts} · tainted ${st.counts.tainted}</p>
<p>link ${(st.rates.link * 100).toFixed(1)}% · unable ${(st.rates.unable * 100).toFixed(1)}% · tokfail ${(st.rates.tokfail * 100).toFixed(1)}% · ${st.rates.bytesPerRow} B/row</p>
${st.slo.length ? `<p><b>SLO breach:</b> ${JSON.stringify(st.slo)}</p>` : '<p>SLO ok</p>'}
<table><tr><th>verdict</th><th>creds</th></tr>${rows}</table>
<p><a href="/status?token=${token}">/status</a> · refreshed on load</p>`;
}

http.createServer((req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${port}`);
  if (u.searchParams.get('token') !== token) { res.writeHead(401); res.end('token required\n'); return; }
  const ledger = new Ledger({ dir: cfg.paths.data });
  const st = status({ ledger, cfg });
  if (u.pathname === '/status') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(st, null, 2)); return; }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(page(st));
}).listen(port, '127.0.0.1', () => {
  process.stdout.write(`dashboard http://127.0.0.1:${port}/?token=${token}\n`);
});
