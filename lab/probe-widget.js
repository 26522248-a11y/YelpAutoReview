// Diagnostic: why does [data-hcaptcha-widget-id] never appear?
// Hydrates /login/ through the same relay+CDP path as batch-fast.js and dumps widget state.
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http'), net = require('net'), { spawn } = require('child_process');

const PH = 'pr.oxylabs.io', PP = 7777;
const PU = process.env.PU, PW = process.env.PW;
const AUTH = 'Basic ' + Buffer.from(PU + ':' + PW).toString('base64');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let LP = 23111, CP = 23112;

const relay = http.createServer((q, s) => {
  s.on('error', () => {}); q.on('error', () => {});
  try {
    const u = new URL(q.url);
    const pr = http.request({ host: u.hostname, port: u.port || 80, method: q.method, path: u.pathname + u.search, headers: Object.assign({}, q.headers, { host: u.host }) }, r => { s.writeHead(r.statusCode, r.headers); r.pipe(s); });
    pr.on('error', () => s.destroy()); q.pipe(pr);
  } catch (e) { s.destroy(); }
});
relay.on('connect', (req, cs, head) => {
  const sock = net.connect(PP, PH, () => sock.write('CONNECT ' + req.url + ' HTTP/1.1\r\nHost: ' + req.url + '\r\nProxy-Authorization: ' + AUTH + '\r\n\r\n'));
  let buf = Buffer.alloc(0);
  const onData = d => {
    buf = Buffer.concat([buf, d]);
    const i = buf.indexOf('\r\n\r\n'); if (i < 0) return;
    sock.removeListener('data', onData);
    const rest = buf.slice(i + 4);
    const m = buf.slice(0, i).toString().match(/^HTTP\/1\.[01]\s+(\d+)/);
    if (!m || parseInt(m[1], 10) !== 200) { cs.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); sock.destroy(); return; }
    cs.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (rest.length) cs.write(rest);
    sock.pipe(cs); cs.pipe(sock); if (head && head.length) sock.write(head);
    sock.on('error', () => cs.destroy()); cs.on('error', () => sock.destroy());
  };
  sock.on('data', onData);
  sock.on('error', () => { cs.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); });
});

const sendS = (ws, method, params, sid) => new Promise((res, rej) => {
  sendS.n = (sendS.n || 0) + 1; const id = sendS.n;
  const h = e => { try { const o = JSON.parse(e.data); if (o.id === id) { ws.removeEventListener('message', h); res(o); } } catch (err) {} };
  ws.addEventListener('message', h); ws.send(JSON.stringify({ id, method, params, sessionId: sid }));
  setTimeout(() => { ws.removeEventListener('message', h); res({}); }, 30000);
});
sendS.n = 0;

(async () => {
  await new Promise(r => relay.listen(LP, '127.0.0.1', r));
  const udd = path.join(os.tmpdir(), 'probe-' + Date.now());
  const chrome = spawn('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', [
    '--no-first-run', '--no-default-browser-check', '--disable-blink-features=AutomationControlled',
    '--window-size=900,700', '--lang=en-US', '--user-data-dir=' + udd,
    '--proxy-server=http://127.0.0.1:' + LP, '--remote-debugging-port=' + CP,
    '--blink-settings=imagesEnabled=false', '--disable-remote-fonts',
    '--flag-switches-begin', '--disable-features=CalculateNativeWinOcclusion', '--flag-switches-end',
    'about:blank'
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

  for (const wait of [8, 10, 15, 20]) {
    await sleep(wait * 1000);
    const dump = await ev(`JSON.stringify({
      href: location.href, title: document.title, len: document.documentElement.outerHTML.length,
      hasHcaptcha: typeof window.hcaptcha,
      widgetAttr: !!document.querySelector('[data-hcaptcha-widget-id]'),
      widgetAttrVal: (document.querySelector('[data-hcaptcha-widget-id]')||{}).getAttribute ? document.querySelector('[data-hcaptcha-widget-id]').getAttribute('data-hcaptcha-widget-id') : null,
      hcaptchaEls: [...document.querySelectorAll('[class*=captcha],[id*=captcha],[data-sitekey]')].slice(0,12).map(e=>({tag:e.tagName,id:e.id,cls:(e.className||'').toString().slice(0,60),sk:e.getAttribute&&e.getAttribute('data-sitekey'),attr:e.getAttribute&&e.getAttribute('data-hcaptcha-widget-id')})),
      iframes: [...document.querySelectorAll('iframe')].map(f=>f.src).filter(s=>/captcha/.test(s)),
      ajaxLogin: !!document.querySelector('#ajax-login'),
      pwLink: !!document.querySelector('.login-with-password-link'),
      scripts: [...document.querySelectorAll('script[src]')].map(s=>s.src).filter(s=>/captcha|hcaptcha/.test(s)).slice(0,5)
    })`);
    console.log('--- after', wait, 's ---'); console.log(dump);
  }

  // try clicking the password link and re-check
  const clicked = await ev(`(function(){var a=document.querySelector('.login-with-password-link');if(a){a.click();return 'clicked'}return 'none'})()`);
  console.log('pw link click:', clicked);
  await sleep(8000);
  console.log('after click:', await ev(`JSON.stringify({widgetAttr:!!document.querySelector('[data-hcaptcha-widget-id]'),hcaptchaEls:[...document.querySelectorAll('[class*=captcha],[id*=captcha],[data-sitekey]')].slice(0,15).map(e=>({tag:e.tagName,id:e.id,cls:(e.className||'').toString().slice(0,50),sk:e.getAttribute&&e.getAttribute('data-sitekey'),attr:e.getAttribute&&e.getAttribute('data-hcaptcha-widget-id')})),iframe:[...document.querySelectorAll('iframe')].map(f=>f.src).filter(s=>/captcha/.test(s))})`));

  console.log('form html:', String(await ev(`(function(){var f=document.querySelector('#ajax-login');return f?f.outerHTML.slice(0,1500):'no form'})()`)).replace(/\s+/g, ' ').slice(0, 1500));
  chrome.kill(); relay.close(); process.exit(0);
})();
