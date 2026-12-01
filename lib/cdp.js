'use strict';
// Chrome headed + CDP. Chỉ dùng cho login/create; verify đi HTTP thuần.
const fs = require('fs'), os = require('os'), path = require('path'), net = require('net'), http = require('http'), { spawn } = require('child_process');

const CHROME = process.env.CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const SITEKEY = '6660d4df-1884-4ac6-a933-e5f3bd460946';
const sleep = ms => new Promise(r => setTimeout(r, ms));

function relay(px) {
  const auth = 'Basic ' + Buffer.from(px.u + ':' + px.p).toString('base64');
  const s = http.createServer((q, rs) => {
    rs.on('error', () => {}); q.on('error', () => {});
    try {
      const u = new URL(q.url);
      const pr = http.request({ host: u.hostname, port: u.port || 80, method: q.method, path: u.pathname + u.search, headers: Object.assign({}, q.headers, { host: u.host }) }, r => { rs.writeHead(r.statusCode, r.headers); r.pipe(rs); });
      pr.on('error', () => rs.destroy()); q.pipe(pr);
    } catch (e) { rs.destroy(); }
  });
  s.on('connect', (req, cs) => {
    const sock = net.connect(7777, 'pr.oxylabs.io', () => sock.write('CONNECT ' + req.url + ' HTTP/1.1\r\nHost: ' + req.url + '\r\nProxy-Authorization: ' + auth + '\r\n\r\n'));
    let buf = Buffer.alloc(0);
    const on = d => {
      buf = Buffer.concat([buf, d]); const i = buf.indexOf('\r\n\r\n'); if (i < 0) return;
      sock.removeListener('data', on); const rest = buf.slice(i + 4);
      const m = buf.slice(0, i).toString().match(/^HTTP\/1\.[01]\s+(\d+)/);
      if (!m || parseInt(m[1], 10) !== 200) { try { cs.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); } catch (e) {} sock.destroy(); return; }
      cs.write('HTTP/1.1 200 Connection Established\r\n\r\n'); if (rest.length) cs.write(rest);
      sock.pipe(cs); cs.pipe(sock);
    };
    sock.on('data', on); sock.on('error', () => cs.destroy()); cs.on('error', () => sock.destroy());
  });
  return s;
}
const listen = (s, port) => new Promise(r => { const on = e => { s.removeListener('error', on); r(false); }; s.once('error', on); s.listen(port, '127.0.0.1', () => { s.removeListener('error', on); r(true); }); });

const WIDGET = `(function(){if(!window.hcaptcha)return 0;var c=document.querySelector('[data-hcaptcha-widget-id]');if(c){window.__wid=c.getAttribute('data-hcaptcha-widget-id');return 1;}var n=document.getElementById('__f');if(n)n.remove();var d=document.createElement('div');d.id='__f';document.body.appendChild(d);window.__tok='';window.__wid=hcaptcha.render(d,{sitekey:'${SITEKEY}',size:'invisible',callback:function(t){window.__tok=t;}});return 1;})()`;
const RESET = `(function(){try{if(window.__wid)hcaptcha.reset(window.__wid);}catch(e){}var n=document.getElementById('__f');if(n)n.remove();var d=document.createElement('div');d.id='__f';document.body.appendChild(d);window.__tok='';window.__wid=hcaptcha.render(d,{sitekey:'${SITEKEY}',size:'invisible',callback:function(t){window.__tok=t;}});return 1;})()`;
const EXEC = `new Promise(function(res){window.__tok='';try{hcaptcha.execute(window.__wid);}catch(e){res('');return;}var n=0;var iv=setInterval(function(){n++;if(window.__tok){clearInterval(iv);res(window.__tok);}else if(n>120){clearInterval(iv);res('');}},100);})`

async function open(px, bid, rec) {
  let rl = null, LP = 0;
  for (let k = 0; k < 15 && !rl; k++) { LP = 20000 + Math.floor(Math.random() * 18000); const s = relay(px); if (await listen(s, LP)) rl = s; else try { s.close(); } catch (e) {} }
  if (!rl) return null;
  const CP = LP + 1, udd = path.join(os.tmpdir(), 'yar' + bid + '-' + Date.now());
  const chrome = spawn(CHROME, [
    '--no-first-run', '--no-default-browser-check', '--disable-blink-features=AutomationControlled',
    '--window-size=900,700', '--lang=en-US', '--user-data-dir=' + udd,
    '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
    '--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling',
    '--blink-settings=imagesEnabled=false', '--disable-remote-fonts',
    '--proxy-server=http://127.0.0.1:' + LP, '--remote-debugging-port=' + CP, 'about:blank',
  ], { stdio: 'ignore' });
  let ws = null;
  for (let k = 0; k < 100 && !ws; k++) {
    await sleep(100);
    try { const v = await (await fetch('http://127.0.0.1:' + CP + '/json/version')).json(); ws = new WebSocket(v.webSocketDebuggerUrl); } catch (e) {}
  }
  if (!ws) { chrome.kill(); rl.close(); return null; }
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  let id = 0; const pend = new Map();
  ws.addEventListener('message', e => { let m; try { m = JSON.parse(e.data); } catch (x) { return; } if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
  const raw = (mth, p, sid) => new Promise(r => { const mid = ++id; pend.set(mid, r); ws.send(JSON.stringify({ id: mid, method: mth, params: p || {}, ...(sid ? { sessionId: sid } : {}) })); });
  let sid = null;
  for (let k = 0; k < 100 && !sid; k++) {
    await sleep(100);
    const t = await raw('Target.getTargets');
    const pg = t && t.result && t.result.targetInfos.find(x => x.type === 'page');
    if (pg) { const a = await raw('Target.attachToTarget', { targetId: pg.targetId, flatten: true }); sid = a && a.result && a.result.sessionId; }
  }
  if (!sid) { chrome.kill(); rl.close(); return null; }
  const S = (mth, p) => raw(mth, p, sid);
  const timers = new Set();
  const ev = exp => new Promise(res => {
    const mid = Math.floor(Math.random() * 1e9);
    const tm = setTimeout(() => { timers.delete(tm); ws.removeEventListener('message', h); res(null); }, 30000);
    timers.add(tm);
    const h = x => { try { const m = JSON.parse(x.data); if (m.id === mid) { clearTimeout(tm); timers.delete(tm); ws.removeEventListener('message', h); res(m.result && m.result.result ? m.result.result.value : null); } } catch (e) {} };
    ws.addEventListener('message', h);
    ws.send(JSON.stringify({ id: mid, method: 'Runtime.evaluate', params: { expression: exp, returnByValue: true, awaitPromise: true }, sessionId: sid }));
  });
  const wait = async (expr, pred, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const s = await ev(expr); if (s) { let o; try { o = JSON.parse(s); } catch (e) {} if (o && pred(o)) return o; } await sleep(120); } return null; };
  const close = () => {
    for (const t of timers) clearTimeout(t); timers.clear();
    try { ws.close(); } catch (e) {}
    try { spawn('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (e) { try { chrome.kill(); } catch (e2) {} }
    try { rl.close(); } catch (e) {}
    setTimeout(() => { try { fs.rmSync(udd, { recursive: true, force: true }); } catch (e) {} }, 300);
  };
  await S('Page.enable'); await S('Network.enable'); await S('Emulation.setFocusEmulationEnabled', { enabled: true });
  return { ev, S, wait, close };
}

async function mint(sess) {
  for (let a = 0; a < 2; a++) {
    if (a) { await sess.ev(RESET); await sleep(600); }
    const t = await sess.ev(EXEC);
    if (t) return t;
  }
  return '';
}

async function login(sess, email, pass) {
  const csrf = await sess.ev(`(function(){var x=document.querySelector('#ajax-login input[name=csrftok]');return x?x.value:'';})()`);
  const tok = await mint(sess);
  if (!tok) return { ok: false, code: 'MINT_EMPTY' };
  const raw = await sess.ev(`(async function(){var b=new URLSearchParams();b.set('csrftok',${JSON.stringify(csrf)});b.set('email',${JSON.stringify(email)});b.set('password',${JSON.stringify(pass)});b.set('hcaptcha_response',${JSON.stringify(tok)});var r=await fetch('/login/%6E%65%77%61%6A%61%78',{method:'POST',credentials:'include',headers:{'content-type':'application/x-www-form-urlencoded','x-requested-with':'XMLHttpRequest'},body:b.toString()});return JSON.stringify({s:r.status,b:(await r.text()).slice(0,400)});})()`);
  let o = {}, j = null;
  try { o = JSON.parse(raw || '{}'); j = JSON.parse(o.b); } catch (e) {}
  const text = (j && (j.errors || []).join(' ')) || o.b || '';
  const ok = !!(j && j.success === true);
  let hasZss = false;
  if (ok) {
    const ck = await sess.S('Network.getCookies', { urls: ['https://www.yelp.com/'] });
    hasZss = ((ck && ck.result && ck.result.cookies) || []).some(c => c.name === 'zss' && c.value);
  }
  let state = 'ok';
  if (!ok) state = /confirm it's really you|login link|magic link/i.test(text) ? 'link' : /incorrect/i.test(text) ? 'badpass' : 'fail';
  return { ok: ok && hasZss, state, status: o.s || 0, body: (o.b || '').slice(0, 200) };
}

async function create(sess, biz, rating, text) {
  const raw = await sess.ev(`(async function(){var body=[{operationName:'CreateReview',variables:{input:{businessEncid:${JSON.stringify(biz)},rating:${Number(rating) || 5},comment:${JSON.stringify(text)},reviewOrigin:'biz-details-war-button'}},extensions:{operationType:'mutation',documentId:'e99ac0db780e2a147705ff77cd3e4ab975e4aaf7440148d3884a230577a51c63'}}];var r=await fetch('/gql/batch',{method:'POST',credentials:'include',headers:{'content-type':'application/json','x-apollo-operation-name':'CreateReview'},body:JSON.stringify(body)});return JSON.stringify({s:r.status,b:(await r.text()).slice(0,700)});})()`);
  let o = {}, node = null;
  try { o = JSON.parse(raw); node = JSON.parse(o.b)[0].data.createReview; } catch (e) {}
  return { status: o.s || 0, code: node && node.code, encid: node && node.review && node.review.encid, raw: (raw || '').slice(0, 260) };
}

async function del(sess, encid) {
  const raw = await sess.ev(`(async function(){var body=[{operationName:'DeleteReview',variables:{input:{reviewEncid:${JSON.stringify(encid)},reason:'OTHER'}},extensions:{operationType:'mutation',documentId:'2e5451411c087b495d337aee60c4e78896e01ad7f6eb113baf0b7e4baa7875e9'}}];var r=await fetch('/gql/batch',{method:'POST',credentials:'include',headers:{'content-type':'application/json','x-apollo-operation-name':'DeleteReview'},body:JSON.stringify(body)});return JSON.stringify({s:r.status,b:(await r.text()).slice(0,400)});})()`);
  let o = {}; try { o = JSON.parse(raw); } catch (e) {}
  return { status: o.s || 0, raw: (raw || '').slice(0, 240) };
}

module.exports = { open, mint, login, create, del, sleep };
