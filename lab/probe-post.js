// Probe: same page, same IP, compare POST outcomes with/without a self-rendered hCaptcha token.
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http'), net = require('net'), { spawn } = require('child_process');
const PH = 'pr.oxylabs.io', PP = 7777;
const PU = process.env.PU, PW = process.env.PW;
const AUTH = 'Basic ' + Buffer.from(PU + ':' + PW).toString('base64');
const SITEKEY = '6660d4df-1884-4ac6-a933-e5f3bd460946';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let LP = 23311, CP = 23312;
const relay = http.createServer((q, s) => { s.on('error', () => {}); q.on('error', () => {}); try { const u = new URL(q.url); const pr = http.request({ host: u.hostname, port: u.port || 80, method: q.method, path: u.pathname + u.search, headers: Object.assign({}, q.headers, { host: u.host }) }, r => { s.writeHead(r.statusCode, r.headers); r.pipe(s); }); pr.on('error', () => s.destroy()); q.pipe(pr); } catch (e) { s.destroy(); } });
relay.on('connect', (req, cs, head) => {
  const sock = net.connect(PP, PH, () => sock.write('CONNECT ' + req.url + ' HTTP/1.1\r\nHost: ' + req.url + '\r\nProxy-Authorization: ' + AUTH + '\r\n\r\n'));
  let buf = Buffer.alloc(0);
  const onData = d => { buf = Buffer.concat([buf, d]); const i = buf.indexOf('\r\n\r\n'); if (i < 0) return; sock.removeListener('data', onData); const rest = buf.slice(i + 4); const m = buf.slice(0, i).toString().match(/^HTTP\/1\.[01]\s+(\d+)/); if (!m || parseInt(m[1], 10) !== 200) { cs.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); sock.destroy(); return; } cs.write('HTTP/1.1 200 Connection Established\r\n\r\n'); if (rest.length) cs.write(rest); sock.pipe(cs); cs.pipe(sock); if (head && head.length) sock.write(head); sock.on('error', () => cs.destroy()); cs.on('error', () => sock.destroy()); };
  sock.on('data', onData); sock.on('error', () => { cs.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); });
});
const sendS = (ws, method, params, sid) => new Promise((res) => {
  sendS.n = (sendS.n || 0) + 1; const id = sendS.n;
  const h = e => { try { const o = JSON.parse(e.data); if (o.id === id) { ws.removeEventListener('message', h); res(o); } } catch (err) {} };
  ws.addEventListener('message', h); ws.send(JSON.stringify({ id, method, params, sessionId: sid }));
  setTimeout(() => { ws.removeEventListener('message', h); res({}); }, 40000);
});
(async () => {
  await new Promise(r => relay.listen(LP, '127.0.0.1', r));
  const udd = path.join(os.tmpdir(), 'probe-p-' + Date.now());
  const chrome = spawn('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', [
    '--no-first-run', '--no-default-browser-check', '--disable-blink-features=AutomationControlled', '--window-size=900,700', '--lang=en-US',
    '--user-data-dir=' + udd, '--proxy-server=http://127.0.0.1:' + LP, '--remote-debugging-port=' + CP,
    '--blink-settings=imagesEnabled=false', '--disable-remote-fonts', '--flag-switches-begin', '--disable-features=CalculateNativeWinOcclusion', '--flag-switches-end', 'about:blank'
  ], { stdio: 'ignore' });
  let ws;
  for (let k = 0; k < 40; k++) { try { const j = await (await fetch('http://127.0.0.1:' + CP + '/json/version')).json(); ws = new WebSocket(j.webSocketDebuggerUrl); await new Promise(r => ws.onopen = r); break; } catch (e) { await sleep(500); } }
  if (!ws) { console.log('no cdp'); process.exit(1); }
  const t = await sendS(ws, 'Target.createTarget', { url: 'about:blank' });
  const at = await sendS(ws, 'Target.attachToTarget', { targetId: t.result.targetId, flatten: true });
  const sid = at.result.sessionId;
  await sendS(ws, 'Page.enable', {}, sid); await sendS(ws, 'Network.enable', {}, sid);
  await sendS(ws, 'Page.navigate', { url: 'https://www.yelp.com/login/' }, sid);
  const ev = async expr => { const r = await sendS(ws, 'Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sid); return r && r.result && r.result.result ? r.result.result.value : null; };
  for (let k = 0; k < 30; k++) { await sleep(1000); if (await ev(`!!document.querySelector('#ajax-login input[name=csrftok]')`)) break; }
  let csrf = await ev(`document.querySelector('#ajax-login input[name=csrftok]').value`);
  console.log('csrf len', (csrf || '').length);

  const post = (email, pass, tok) => ev(`(async function(){
    var b=new URLSearchParams();
    b.set('csrftok', ${JSON.stringify(csrf)});
    b.set('email', ${JSON.stringify(email)});
    b.set('password', ${JSON.stringify(pass)});
    b.set('hcaptcha_response', ${JSON.stringify(tok || '')});
    var r=await fetch('/login/%6E%65%77%61%6A%61%78',{method:'POST',credentials:'include',headers:{'Content-Type':'application/x-www-form-urlencoded','X-Requested-With':'XMLHttpRequest'},body:b.toString()});
    var t=await r.text(); return JSON.stringify({s:r.status,b:t.slice(0,300)});
  })()`);

  const tests = JSON.parse(process.env.TESTS);
  for (const tc of tests) {
    if (tc.reload !== false) {
      await sendS(ws, 'Page.navigate', { url: 'https://www.yelp.com/login/' }, sid);
      for (let k = 0; k < 30; k++) { await sleep(1000); if (await ev(`!!document.querySelector('#ajax-login input[name=csrftok]')`)) break; }
    }
    let csrfNow = await ev(`(function(){var i=document.querySelector('#ajax-login input[name=csrftok]');return i?i.value:''})()`);
    if (csrfNow) csrf = csrfNow;
    let tok = '';
    if (tc.token) {
      await ev(`(function(){var d=document.createElement('div');d.id='__pcap';d.style.display='none';document.body.appendChild(d);window.__pw=window.hcaptcha.render(d,{sitekey:'${SITEKEY}',size:'invisible'});return 1})()`);
      tok = await ev(`new Promise(function(res){window.hcaptcha.execute(window.__pw);var n=0;var iv=setInterval(function(){n++;var t=window.hcaptcha.getResponse(window.__pw)||'';if(t){clearInterval(iv);res(t);}else if(n>60){clearInterval(iv);res('');}},200);})`);
    }
    const out = await post(tc.email, tc.pass, tok);
    console.log(JSON.stringify({ case: tc.name, tokLen: (tok || '').length, out }));
    await sleep(1500);
  }
  chrome.kill(); relay.close(); process.exit(0);
})();
