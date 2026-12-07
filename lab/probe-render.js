// Probe: capture Yelp's own hcaptcha.render() args (sitekey/rqdata) and whether it renders on submit.
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http'), net = require('net'), { spawn } = require('child_process');
const PH = 'pr.oxylabs.io', PP = 7777;
const PU = process.env.PU, PW = process.env.PW;
const AUTH = 'Basic ' + Buffer.from(PU + ':' + PW).toString('base64');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let LP = 23211, CP = 23212;
const relay = http.createServer((q, s) => { s.on('error', () => {}); q.on('error', () => {}); try { const u = new URL(q.url); const pr = http.request({ host: u.hostname, port: u.port || 80, method: q.method, path: u.pathname + u.search, headers: Object.assign({}, q.headers, { host: u.host }) }, r => { s.writeHead(r.statusCode, r.headers); r.pipe(s); }); pr.on('error', () => s.destroy()); q.pipe(pr); } catch (e) { s.destroy(); } });
relay.on('connect', (req, cs, head) => {
  const sock = net.connect(PP, PH, () => sock.write('CONNECT ' + req.url + ' HTTP/1.1\r\nHost: ' + req.url + '\r\nProxy-Authorization: ' + AUTH + '\r\n\r\n'));
  let buf = Buffer.alloc(0);
  const onData = d => { buf = Buffer.concat([buf, d]); const i = buf.indexOf('\r\n\r\n'); if (i < 0) return; sock.removeListener('data', onData); const rest = buf.slice(i + 4); const m = buf.slice(0, i).toString().match(/^HTTP\/1\.[01]\s+(\d+)/); if (!m || parseInt(m[1], 10) !== 200) { cs.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); sock.destroy(); return; } cs.write('HTTP/1.1 200 Connection Established\r\n\r\n'); if (rest.length) cs.write(rest); sock.pipe(cs); cs.pipe(sock); if (head && head.length) sock.write(head); sock.on('error', () => cs.destroy()); cs.on('error', () => sock.destroy()); };
  sock.on('data', onData); sock.on('error', () => { cs.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); });
});
const sendS = (ws, method, params, sid) => new Promise((res, rej) => {
  sendS.n = (sendS.n || 0) + 1; const id = sendS.n;
  const h = e => { try { const o = JSON.parse(e.data); if (o.id === id) { ws.removeEventListener('message', h); res(o); } } catch (err) {} };
  ws.addEventListener('message', h); ws.send(JSON.stringify({ id, method, params, sessionId: sid }));
  setTimeout(() => { ws.removeEventListener('message', h); res({}); }, 30000);
});
(async () => {
  await new Promise(r => relay.listen(LP, '127.0.0.1', r));
  const udd = path.join(os.tmpdir(), 'probe-r-' + Date.now());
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
  // hook hcaptcha.render before any page script runs
  await sendS(ws, 'Page.addScriptToEvaluateOnNewDocument', { source: `
    window.__renders=[];
    (function(){
      var desc=Object.getOwnPropertyDescriptor(window,'hcaptcha');
      var _v=window.hcaptcha;
      function wrap(h){
        if(!h||h.__wrapped) return h;
        var orig=h.render;
        h.render=function(el,opt){ try{window.__renders.push({el:(el&&el.id)||'',opt:JSON.parse(JSON.stringify(opt||{}))});}catch(e){} return orig.apply(h,arguments); };
        h.__wrapped=true; return h;
      }
      try{ Object.defineProperty(window,'hcaptcha',{configurable:true,get:function(){return wrap(_v);},set:function(n){_v=n;wrap(_v);}}); }catch(e){}
      setInterval(function(){ if(window.hcaptcha) wrap(window.hcaptcha); },50);
    })();
  ` }, sid);
  await sendS(ws, 'Page.navigate', { url: 'https://www.yelp.com/login/' }, sid);
  const ev = async expr => { const r = await sendS(ws, 'Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sid); return r && r.result && r.result.result ? r.result.result.value : null; };
  for (let k = 0; k < 30; k++) { await sleep(1000); const ok = await ev(`!!document.querySelector('#ajax-login') && document.documentElement.outerHTML.length>400000`); if (ok) break; }
  console.log('loaded. renders=', await ev(`JSON.stringify(window.__renders)`));
  console.log('has sitekey in DOM:', await ev(`JSON.stringify((document.documentElement.innerHTML.match(/data-sitekey[^>]{0,80}/)||[]).slice(0,3))`));
  console.log('rqdata mentions:', await ev(`JSON.stringify((document.documentElement.innerHTML.match(/rqdata[^,;]{0,60}/g)||[]).slice(0,5))`));
  // fill form and click submit to make Yelp render + execute its own widget
  await ev(`(function(){var e=document.querySelector('#email');var p=document.querySelector('#password');if(e)e.value='riskprobe.zzz@example.com';if(p)p.value='NotARealPass123!';var b=document.querySelector('#ajax-login button[type=submit]');if(b)b.click();return 1})()`);
  for (let k = 0; k < 20; k++) { await sleep(1000); const r = await ev(`JSON.stringify(window.__renders)`); if (r && r !== '[]') { console.log('renders after submit:', r); break; } }
  console.log('final renders:', await ev(`JSON.stringify(window.__renders)`));
  console.log('hcaptcha iframes:', await ev(`JSON.stringify([...document.querySelectorAll('iframe')].map(f=>f.src).filter(s=>/captcha/.test(s)))`));
  chrome.kill(); relay.close(); process.exit(0);
})();
