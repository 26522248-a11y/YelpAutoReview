'use strict';
// Chrome headed + CDP. Má»™t browser dÃ¹ng cho nhiá»u IP: Ä‘á»•i upstream qua relay,
// xoÃ¡ cookie/storage giá»¯a cÃ¡c chunk, cache Ä‘Ä©a giá»¯ láº¡i Ä‘á»ƒ láº§n sau load ráº».
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http'), { spawn } = require('child_process');
const C = require('./core');
const GEO = require('./geo');
const M = require('./model');

const CHROME = process.env.CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const SITEKEY = '6660d4df-1884-4ac6-a933-e5f3bd460946';
const sleep = C.sleep;
const WIDGET = `(function(){if(!window.hcaptcha)return 0;var c=document.querySelector('[data-hcaptcha-widget-id]');if(c){window.__wid=c.getAttribute('data-hcaptcha-widget-id');return 1;}var n=document.getElementById('__f');if(n)n.remove();var d=document.createElement('div');d.id='__f';document.body.appendChild(d);window.__tok='';window.__wid=hcaptcha.render(d,{sitekey:'${SITEKEY}',size:'invisible',callback:function(t){window.__tok=t;}});return 1;})()`;
// Chờ bundle hCaptcha (tab mới có thể chưa load xong) rồi arm; trả '1' khi widget sẵn sàng.
const ARM = `(function(){var c=document.querySelector('[data-hcaptcha-widget-id]');if(c&&window.hcaptcha){window.__wid=c.getAttribute('data-hcaptcha-widget-id');return '1';}if(window.hcaptcha){var n=document.getElementById('__f');if(n)n.remove();var d=document.createElement('div');d.id='__f';document.body.appendChild(d);window.__tok='';window.__wid=hcaptcha.render(d,{sitekey:'${SITEKEY}',size:'invisible',callback:function(t){window.__tok=t;}});return '1';}return '0';})()`;
const RESET = `(function(){try{if(window.__wid)hcaptcha.reset(window.__wid);}catch(e){}var n=document.getElementById('__f');if(n)n.remove();var d=document.createElement('div');d.id='__f';document.body.appendChild(d);window.__tok='';window.__wid=hcaptcha.render(d,{sitekey:'${SITEKEY}',size:'invisible',callback:function(t){window.__tok=t;}});return 1;})()`;
const EXEC = `new Promise(function(res){window.__tok='';try{if(window.__wid&&window.hcaptcha)hcaptcha.reset(window.__wid);hcaptcha.execute(window.__wid);}catch(e){res('');return;}var n=0;var iv=setInterval(function(){n++;if(window.__tok){clearInterval(iv);res(window.__tok);}else if(n>110){clearInterval(iv);res('');}},100);})`;

function relay(ref, live) {
  const s = http.createServer((q, rs) => {
    rs.on('error', () => {}); q.on('error', () => {});
    try {
      const u = new URL(q.url);
      const pr = http.request({ host: u.hostname, port: u.port || 80, method: q.method, path: u.pathname + u.search, headers: { ...q.headers, host: u.host } }, r => { rs.writeHead(r.statusCode, r.headers); r.pipe(rs); });
      pr.on('error', () => rs.destroy()); q.pipe(pr);
    } catch (e) { rs.destroy(); }
  });
  s.on('connect', async (rq, cs) => {
    live.add(cs); cs.on('close', () => live.delete(cs)); cs.on('error', () => { try { cs.destroy(); } catch (e) {} }); rq.on('error', () => { try { cs.destroy(); } catch (e) {} });
    const px = ref.px;
    if (!px) return cs.end('HTTP/1.1 502 No Proxy\r\n\r\n');
    const i = rq.url.lastIndexOf(':'), host = rq.url.slice(0, i), port = Number(rq.url.slice(i + 1)) || 443;
    try {
      const sock = await C.openTunnel(px, host, port, 20000);
      cs.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      sock.pipe(cs); cs.pipe(sock);
      sock.on('error', () => cs.destroy()); cs.on('error', () => sock.destroy());
    } catch (e) {
      try { cs.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); } catch (e2) {}
    }
  });
  return s;
}
const listen = (s, p) => new Promise(r => { const on = () => { s.removeListener('error', on); r(false); }; s.once('error', on); s.listen(p, '127.0.0.1', () => { s.removeListener('error', on); r(true); }); });

async function open(px, bid, opt = {}) {
  const ref = { px }, live = new Set();
  let rl = null, LP = 0;
  for (let k = 0; k < 12 && !rl; k++) { LP = 20000 + Math.floor(Math.random() * 18000); const s = relay(ref, live); if (await listen(s, LP)) rl = s; else try { s.close(); } catch (e) {} }
  if (!rl) return null;
  const CP = LP + 1, udd = path.join(os.tmpdir(), 'yar' + bid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5));
  const flags = ['--no-first-run', '--no-default-browser-check', '--disable-blink-features=AutomationControlled', '--window-size=900,700', '--lang=en-US', '--user-data-dir=' + udd, '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling', '--blink-settings=imagesEnabled=false', '--disable-remote-fonts', '--proxy-server=http://127.0.0.1:' + LP, '--remote-debugging-port=' + CP, 'about:blank'];
  if (opt.cacheDir) { fs.mkdirSync(opt.cacheDir, { recursive: true }); flags.splice(flags.length - 1, 0, '--disk-cache-dir=' + opt.cacheDir, '--disk-cache-size=67108864'); }
  const chrome = spawn(CHROME, flags, { stdio: 'ignore' });
  let ws = null;
  for (let k = 0; k < 100 && !ws; k++) { await sleep(100); try { ws = new WebSocket((await (await fetch('http://127.0.0.1:' + CP + '/json/version')).json()).webSocketDebuggerUrl); } catch (e) {} }
  if (!ws) { chrome.kill(); rl.close(); return null; }
  await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j); });
  let id = 0; const pend = new Map();
  ws.addEventListener('message', e => { let m; try { m = JSON.parse(e.data); } catch (x) { return; } if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
  const raw = (mth, p, sid) => new Promise(r => { const mid = ++id; pend.set(mid, r); ws.send(JSON.stringify({ id: mid, method: mth, params: p || {}, ...(sid ? { sessionId: sid } : {}) })); });
  let sid = null;
  for (let k = 0; k < 100 && !sid; k++) {
    await sleep(100);
    const pg = ((await raw('Target.getTargets')).result?.targetInfos || []).find(x => x.type === 'page');
    if (pg) sid = (await raw('Target.attachToTarget', { targetId: pg.targetId, flatten: true })).result?.sessionId;
  }
  if (!sid) { chrome.kill(); rl.close(); return null; }
  const S = (m, p) => raw(m, p, sid), timers = new Set();
  const ev = x => new Promise(r => {
    const mid = Math.floor(Math.random() * 1e9);
    const tm = setTimeout(() => { timers.delete(tm); ws.removeEventListener('message', h); r(null); }, 30000);
    timers.add(tm);
    const h = e => { try { const m = JSON.parse(e.data); if (m.id === mid) { clearTimeout(tm); timers.delete(tm); ws.removeEventListener('message', h); r(m.result?.result?.value ?? null); } } catch (e) {} };
    ws.addEventListener('message', h);
    ws.send(JSON.stringify({ id: mid, method: 'Runtime.evaluate', params: { expression: x, returnByValue: true, awaitPromise: true }, sessionId: sid }));
  });
  const wait = async (x, ok, ms) => { const t = Date.now(); while (Date.now() - t < ms) { const s = await ev(x); if (s) { let o; try { o = JSON.parse(s); } catch (e) {} if (o && ok(o)) return o; } await sleep(120); } return null; };
  await S('Page.enable'); await S('Network.enable'); await S('Emulation.setFocusEmulationEnabled', { enabled: true });

  const reset = async () => {
    await S('Network.clearBrowserCookies').catch(() => {});
    await S('Storage.clearDataForOrigin', { origin: 'https://www.yelp.com', storageTypes: 'all' }).catch(() => {});
    await S('Page.navigate', { url: 'about:blank' }).catch(() => {});
  };
  const prepare = async () => {
    await S('Page.navigate', { url: 'https://www.yelp.com/login/' });
    const dd = await wait(`JSON.stringify({t:document.title,l:document.documentElement.outerHTML.length})`, o => o.l > 200000 && /Log In/i.test(o.t || ''), 20000);
    if (!dd) return false;
    return !!(await wait(`JSON.stringify({c:!!document.querySelector('#ajax-login input[name=csrftok]'),h:!!window.hcaptcha})`, o => o.c && o.h, 25000));
  };
  const close = () => {
    for (const t of timers) clearTimeout(t); timers.clear();
    try { ws.close(); } catch (e) {}
    try { spawn('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (e) { try { chrome.kill(); } catch (e2) {} }
    try { rl.close(); } catch (e) {}
    setTimeout(() => { try { fs.rmSync(udd, { recursive: true, force: true }); } catch (e) {} }, 300);
  };
  return { ev, S, wait, reset, prepare, close, setProxy: p => { ref.px = p; for (const x of live) { try { x.destroy(); } catch (e) {} } live.clear(); } };
}

async function arm(s) {
  for (let k = 0; k < 16; k++) {
    if (await s.ev(ARM) === '1') return true;
    await sleep(500);
  }
  return false;
}
const PROFILE_JS = `(async()=>{ try { const r=await fetch('/profile',{credentials:'include'}); const t=await r.text(); const num=(re)=>{const m=t.match(re);return m?+m[1]:0;}; const av=t.match(/"avatarUrl":"(https?:[^"]+)"/)||t.match(/class="photo-box-img"[^>]*src="([^"]+)"/); return JSON.stringify({s:r.status,reviews:num(/"reviewCount":(\\d+)/),photos:num(/"photoCount":(\\d+)/)||num(/"businessPhotoCount":(\\d+)/),friends:num(/"friendCount":(\\d+)/),name:(t.match(/"displayName":"([^"]+)"/)||[])[1]||'',avatar:(function(){var u=av?(av[1]||''):'';return !!u&&!/default|placeholder|anonymous/i.test(u);})(),elite:/Elite \\d{4}/i.test(t)}); } catch(e){ return JSON.stringify({s:-1}); } })()`;
async function profile(s) {
  try { return JSON.parse(await s.ev(PROFILE_JS)); } catch (e) { return { s: -1 }; }
}
async function mint(s) {
  for (let a = 0; a < 3; a++) {
    if (a) { await s.ev(RESET); await sleep(600); }
    const t = await s.ev(EXEC);
    if (t) return t;
    await sleep(400);
  }
  return '';
}
async function login(s, email, pass, tok) {
  const csrf = await s.ev(`(function(){var x=document.querySelector('#ajax-login input[name=csrftok]');return x?x.value:'';})()`);
  const token = tok || await mint(s);
  if (!token) return { state: 'mint' };
  // Đường encoded từng né rate-limit của checker; nếu Yelp đẩy encoded path sang flow "confirm email" thì đổi bằng env LOGIN_PATH.
  const loginPath = process.env.LOGIN_PATH || '/login/%6E%65%77%61%6A%61%78';
  const raw = await s.ev(`(async function(){var b=new URLSearchParams();b.set('csrftok',${JSON.stringify(csrf)});b.set('email',${JSON.stringify(email)});b.set('password',${JSON.stringify(pass)});b.set('hcaptcha_response',${JSON.stringify(token)});var r=await fetch(${JSON.stringify(loginPath)},{method:'POST',credentials:'include',headers:{'content-type':'application/x-www-form-urlencoded','x-requested-with':'XMLHttpRequest'},body:b.toString()});return JSON.stringify({s:r.status,b:(await r.text()).slice(0,1500)});})()`);
  let o = {}, j = null; try { o = JSON.parse(raw); j = JSON.parse(o.b); } catch (e) {}
  const txt = (j?.errors || []).join(' ') || o.b || '';
  if (/sending a (login|magic) link/i.test(txt)) return { state: 'noise', status: o.s, body: txt.slice(0, 160) };
  if (j?.success !== true) return { state: /confirm it's really you|login link|magic link/i.test(txt) ? 'link' : /incorrect/i.test(txt) ? 'badpass' : 'fail', status: o.s, body: txt.slice(0, 160), raw: String(o.b || '').slice(0, 1200), csrfLen: String(csrf || '').length, tokLen: String(token || '').length, path: loginPath };
  const ck = await s.S('Network.getCookies', { urls: ['https://www.yelp.com/'] });
  if (!((ck.result?.cookies || []).some(c => c.name === 'zss' && c.value))) return { state: 'nozss', status: o.s };
  // Lưu phiên để nuôi account sau này bằng API: cookie + UA + timezone + thời điểm.
  const cookies = (ck.result?.cookies || []).map(c => ({ name: c.name, value: c.value, domain: c.domain, path: c.path, expires: c.expires, httpOnly: !!c.httpOnly, secure: !!c.secure, sameSite: c.sameSite || null }));
  const ua = await s.ev('navigator.userAgent').catch(() => '');
  const tz = await s.ev('Intl.DateTimeFormat().resolvedOptions().timeZone').catch(() => '');
  const sess = { cookies, ua, tz, savedAt: new Date().toISOString() };
  return { state: 'ok', sess };
}
async function create(s, biz, rating, text, opt = {}) {
  const input = { businessEncid: biz, rating: Number(rating) || 5, comment: text, reviewOrigin: 'biz-details-war-button' };
  if (opt.timeVisited) input.timeVisited = opt.ts || Math.floor(Date.now() / 1000) - (2 + Math.floor(Math.random() * 8)) * 86400;
  const payload = JSON.stringify([{ operationName: 'CreateReview', variables: { input }, extensions: { operationType: 'mutation', documentId: 'e99ac0db780e2a147705ff77cd3e4ab975e4aaf7440148d3884a230577a51c63' } }]);
  const raw = await s.ev(`(async function(){var r=await fetch('/gql/batch',{method:'POST',credentials:'include',headers:{'content-type':'application/json','x-apollo-operation-name':'CreateReview'},body:${JSON.stringify(payload)}});return JSON.stringify({s:r.status,b:(await r.text()).slice(0,700)});})()`);
  let o = {}, arr = null, n = null;
  try { o = JSON.parse(raw); arr = JSON.parse(o.b); } catch (e) {}
  if (!Array.isArray(arr)) return { status: o.s || 0, bad: true, raw: raw.slice(0, 180) };
  const gerr = arr[0]?.errors?.[0]?.message || null;
  n = arr[0]?.data?.createReview || null;
  return { status: o.s || 0, code: n?.code || (gerr ? 'GRAPHQL_ERROR' : null), msg: gerr, encid: n?.review?.encid, raw: raw.slice(0, 240) };
}
async function del(s, encid) {
  const raw = await s.ev(`(async function(){var body=[{operationName:'DeleteReview',variables:{input:{reviewEncid:${JSON.stringify(encid)},reason:'OTHER'}},extensions:{operationType:'mutation',documentId:'2e5451411c087b495d337aee60c4e78896e01ad7f6eb113baf0b7e4baa7875e9'}}];var r=await fetch('/gql/batch',{method:'POST',credentials:'include',headers:{'content-type':'application/json','x-apollo-operation-name':'DeleteReview'},body:JSON.stringify(body)});return JSON.stringify({s:r.status,b:(await r.text()).slice(0,300)});})()`);
  let o = {}; try { o = JSON.parse(raw); } catch (e) {}
  return { status: o.s || 0, raw: raw ? raw.slice(0, 200) : '' };
}

// 1 chunk = 1 IP, dÃ¹ng browser Ä‘Ã£ má»Ÿ sáºµn (ctx.sess)
// ---------- kiểm tra review cũ trước khi đăng ----------
// Lấy review của account đang login (href dạng /biz/<alias>?hrid=<encid>).
async function myReviews(s) {
  const raw = await s.ev(`(async function(){
    try{
      var t = await (await fetch('/profile',{credentials:'include'})).text();
      var m = t.match(/user_details\\?userid=([A-Za-z0-9_-]+)/);
      if(!m) return JSON.stringify({ok:false});
      var h = await (await fetch('/user_details?userid='+m[1],{credentials:'include'})).text();
      var out=[], re=/href="[^"]*\\/biz\\/([A-Za-z0-9_-]+)\\?[^"]*hrid=([A-Za-z0-9_-]{15,})/g, x;
      while((x=re.exec(h))) out.push({alias:x[1],encid:x[2]});
      return JSON.stringify({ok:true,reviews:out});
    }catch(e){ return JSON.stringify({ok:false,err:String(e&&e.message||e)}); }
  })()`).catch(() => '');
  try { return (JSON.parse(raw).reviews) || []; } catch (e) { return []; }
}
async function stateOf(px, alias, encid) {
  const v = await C.verify(null, alias, [encid]).catch(() => C.verify(px, alias, [encid])).catch(() => null);
  return v && v[0] ? v[0].state : 'unknown';
}
// Review cũ của account cho đúng map: ưu tiên dữ liệu máy, sau đó trang profile.
async function existingReview(s, j, px) {
  const local = C.read('reviews').find(r => r.alias === j.alias && r.email === j.email && r.state !== 'deleted');
  let encid = local?.encid || '', src = local ? 'db' : '';
  if (!encid) { const hit = (await myReviews(s)).find(r => r.alias === j.alias); if (hit) { encid = hit.encid; src = 'profile'; } }
  if (!encid) return null;
  return { encid, src, state: await stateOf(px, j.alias, encid) };
}
// Sửa review NR qua trang edit của Yelp (best-effort), giữ nguyên số sao.
// Yelp hiện dùng SPA editor: /writeareview/biz/<bizEncid>?review_id=<encid> (không phải /writeareview/edit).
async function editReview(s, bizEncid, encid, text) {
  const url = 'https://www.yelp.com/writeareview/biz/' + encodeURIComponent(bizEncid) + '?review_id=' + encodeURIComponent(encid);
  await s.ev('location.href=' + JSON.stringify(url)).catch(() => null);
  // Chờ editor hydrate text cũ rồi mới thay, nếu không React sẽ ghi đè.
  for (let k = 0; k < 14; k++) {
    await C.sleep(1000);
    const n = await s.ev(`(function(){var e=document.querySelector('[contenteditable="true"]');return e?e.innerText.length:0;})()`).catch(() => 0);
    if (+n > 40) break;
  }
  const focused = await s.ev(`(function(){var e=document.querySelector('[contenteditable="true"]');if(!e)return 0;e.focus();var r=document.createRange();r.selectNodeContents(e);var sel=window.getSelection();sel.removeAllRanges();sel.addRange(r);return 1;})()`).catch(() => 0);
  if (!+focused) return { ok: false, button: '', why: 'no editor' };
  await C.sleep(300);
  await s.S('Input.insertText', { text: String(text || '') }).catch(() => null);
  await C.sleep(900);
  let head = await s.ev(`(function(){var e=document.querySelector('[contenteditable="true"]');return e?e.innerText.slice(0,30):'';})()`).catch(() => '');
  if (!String(head).startsWith(String(text || '').slice(0, 15))) {
    await s.ev(`(function(){var e=document.querySelector('[contenteditable="true"]');e.focus();var r=document.createRange();r.selectNodeContents(e);var sel=window.getSelection();sel.removeAllRanges();sel.addRange(r);document.execCommand('insertText',false,${JSON.stringify(String(text || ''))});return 1;})()`).catch(() => null);
    await C.sleep(800);
    head = await s.ev(`(function(){var e=document.querySelector('[contenteditable="true"]');return e?e.innerText.slice(0,30):'';})()`).catch(() => '');
  }
  if (!String(head).startsWith(String(text || '').slice(0, 15))) return { ok: false, button: '', why: 'text not set' };
  const r = await s.ev(`(function(){
    var b=[].slice.call(document.querySelectorAll('button')).find(function(x){return /post review/i.test(x.textContent||'')&&!x.disabled});
    if(!b) return '';
    b.click(); return b.textContent.trim();
  })()`).catch(() => '');
  await C.sleep(6000);
  return { ok: !!r, button: r || '' };
}

// Khoảng cách tối thiểu giữa 2 lần post/edit trên cùng một business (mặc định 5 phút, tránh burst).
const POST_GAP_MS = 300000;
const lastPostAt = new Map();

async function chunk(ctx, jobs, base, bid, opt = {}) {
  const alias = jobs[0] && jobs[0].alias;
  const gapMs = Number(ctx.postGapMs ?? POST_GAP_MS);
  const geo = alias ? GEO.get(alias) : null;
  const city = geo && !geo.cityFail && opt.useCity !== false ? GEO.slug(geo.city) : '';
  const px = opt.px || C.session(base, 1800, city), out = [], rec = ctx.rec, s = ctx.sess;
  const g = opt.skipGate ? { ok: true, code: 'pre' } : await C.gate(px, city ? 8000 : 20000);
  rec('gate', { bid, code: g.code, err: g.err, city });
  if (!g.ok) { if (city && geo) GEO.put(alias, { ...geo, cityFail: true }); return { ok: false, out, why: 'gate' }; }
  s.setProxy(px);
  await s.reset();
  // Đã có geo từ review (city/tz) thì khỏi gọi dịch vụ IP; IP chỉ để log nên bỏ được.
  // Luôn lấy IP thật của chunk để lưu vết (geo cache chỉ bỏ được phần city/tz, không bỏ IP).
  const pg = await C.geo(px).catch(() => ({ ip: null, tz: null }));
  // IP và timezone business phải cùng vùng (tối đa lệch 1 giờ), nếu không Yelp coi là login lạ.
  if (geo && pg.tz && !M.geoCompatible(geo.tz, pg.tz, Number(ctx.geoMaxTzDiff ?? 1))) {
    rec('geo_mismatch', { bid, alias, bizTz: geo.tz, ipTz: pg.tz, ip: pg.ip });
    return { ok: false, out, why: 'geo' };
  }
  if (geo) await GEO.apply(s, geo);
  else {
    if (pg.tz) await s.S('Emulation.setTimezoneOverride', { timezoneId: pg.tz }).catch(() => {});
    await s.S('Emulation.clearGeolocationOverride').catch(() => {});
  }
  const [w, h] = [[1366, 768], [1440, 900], [1536, 864], [1600, 900]][Math.floor(Math.random() * 4)];
  await s.S('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false }).catch(() => {});
  // Warm-up cho account chưa từng login: xem home + trang quán trước khi vào form.
  const warmJob = jobs.find(j => { const a = C.find('accounts', x => x.email === j.email); return a && !(a.loginCount || 0) && !a.warmAt; });
  if (warmJob) {
    const wa = C.find('accounts', x => x.email === warmJob.email);
    try {
      await s.S('Page.navigate', { url: 'https://www.yelp.com/' });
      await sleep(4000 + Math.random() * 4000);
      await s.ev('(function(){window.scrollTo(0,300+Math.random()*500);return 1})()').catch(() => null);
      await sleep(2000 + Math.random() * 3000);
      await s.S('Page.navigate', { url: 'https://www.yelp.com/biz/' + warmJob.alias });
      await sleep(5000 + Math.random() * 5000);
      await s.ev('(function(){window.scrollTo(0,400+Math.random()*800);return 1})()').catch(() => null);
      if (wa) C.upsert('accounts', x => x.email, { ...wa, warmAt: new Date().toISOString() });
      rec('warmup', { bid, email: warmJob.email, alias: warmJob.alias });
    } catch (e) { rec('warmup_fail', { bid, email: warmJob.email }); }
  }
  const ip = pg.ip;
  const tzNow = await s.ev('Intl.DateTimeFormat().resolvedOptions().timeZone');
  rec('ip', { bid, ip, city, tz: geo && geo.tz, tzNow });
  // Chuẩn bị trang login theo từng job: ưu tiên phiên đã lưu (cookie) để Yelp nhận là thiết bị quen.
  const DUA = await s.ev('navigator.userAgent').catch(() => '');
  const useSession = async ss => {
    await s.S('Network.clearBrowserCookies').catch(() => {});
    await s.S('Storage.clearDataForOrigin', { origin: 'https://www.yelp.com', storageTypes: 'all' }).catch(() => {});
    if (ss.ua) await s.S('Network.setUserAgentOverride', { userAgent: ss.ua }).catch(() => {});
    for (const c of ss.cookies || []) {
      if (!c || !c.name) continue;
      const p = { name: c.name, value: String(c.value == null ? '' : c.value), domain: c.domain || '.yelp.com', path: c.path || '/', secure: c.secure !== false, httpOnly: !!c.httpOnly };
      if (c.expires && Number(c.expires) > 0) p.expires = Math.round(Number(c.expires));
      await s.S('Network.setCookie', p).catch(() => {});
    }
    await s.S('Page.navigate', { url: 'https://www.yelp.com/profile' }).catch(() => {});
    const raw = await s.ev(`(async()=>{try{const r=await fetch('/profile',{credentials:'include'});return JSON.stringify({s:r.status});}catch(e){return JSON.stringify({s:0});}})()`).catch(() => '');
    let o = {}; try { o = JSON.parse(raw); } catch (e) {}
    const ck = await s.S('Network.getCookies', { urls: ['https://www.yelp.com/'] }).catch(() => ({}));
    const zss = ((ck.result?.cookies) || []).some(c => c.name === 'zss' && c.value);
    return o.s === 200 && zss;
  };
  let prepped = false;
  void prepped;
  for (const j of jobs) {
    const accJ = C.find('accounts', x => x.email === j.email);
    const savedSess = accJ && accJ.session;
    const jg = j.alias === alias ? geo : GEO.get(j.alias);
    let lg = null;
    if (savedSess && Array.isArray(savedSess.cookies) && savedSess.cookies.length) {
      const ok = await useSession(savedSess).catch(() => false);
      if (ok) { rec('session_reuse', { bid, email: j.email, alias: j.alias, ip }); if (jg) await GEO.apply(s, jg).catch(() => {}); lg = { state: 'ok', sess: { ...savedSess, savedAt: new Date().toISOString() } }; }
      else rec('session_stale', { bid, email: j.email, ip });
    }
    if (!lg) {
      await s.reset();
      if (DUA) await s.S('Network.setUserAgentOverride', { userAgent: DUA }).catch(() => {});
      if (!(await s.prepare())) { if (city && geo) GEO.put(alias, { ...geo, cityFail: true }); return { ok: false, out, why: 'hydrate' }; }
      // Dừng lại đọc trang login như người thật trước khi gửi: Yelp chấm rủi ro theo hành vi vào form.
      await s.ev('window.scrollTo(0,' + (80 + Math.floor(Math.random() * 320)) + ')').catch(() => {});
      await s.S('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 250 + Math.floor(Math.random() * 400), y: 180 + Math.floor(Math.random() * 260) }).catch(() => {});
      await C.sleep(2500 + Math.random() * 4000);
      await s.ev('window.scrollBy(0,' + (40 + Math.floor(Math.random() * 160)) + ')').catch(() => {});
      await C.sleep(800 + Math.random() * 1700);
      await arm(s);
      let tok = await mint(s);
      if (!tok) { await arm(s); tok = await mint(s); }
      if (!tok) { out.push({ ...j, ev: 'retry', note: 'mint rá»—ng', ip }); continue; }
      if (jg && j.alias !== alias) await GEO.apply(s, jg);
      lg = await login(s, j.email, j.pass, tok);
      // Magic-clock routing noise: re-login once with a fresh token; not an account verdict.
      if (lg.state === 'noise') { await C.sleep(900); const t2 = await mint(s); if (t2) lg = await login(s, j.email, j.pass, t2); }
    }
    rec('login', { bid, email: j.email, state: lg.state, body: lg.body || undefined, raw: lg.raw || undefined, csrfLen: lg.csrfLen, tokLen: lg.tokLen, path: lg.path });
    if (lg.state === 'noise') { out.push({ ...j, ev: 'noise', note: 'magic noise', ip }); continue; }
    if (lg.state === 'fail' || lg.state === 'nozss' || lg.state === 'mint') { out.push({ ...j, ev: 'login_fail', state: lg.state, note: lg.state, ip }); continue; }
    if (lg.state !== 'ok') {
      // `link` (Yelp đòi xác nhận email) là blocker của IP bẩn, không phải trạng thái account:
      // đưa về hàng đợi để thử lại trên IP khác, không đổi state account.
      const ev = lg.state === 'badpass' ? 'login_fail' : lg.state === 'link' ? 'link' : 'login_fail';
      out.push({ ...j, ev, state: lg.state, note: lg.state === 'link' ? 'email confirm (IP)' : lg.state, ip });
      continue;
    }
    // Phiên đăng nhập (cookie/UA/tz) để lưu vào account + sheet.
    const sess = lg.sess ? { ...lg.sess, ip } : null;
    // Reaudit: xoá review cũ ngay sau khi login (dùng chung flow mint/arm đã ổn định).
    if (j.remove) {
      const d = await del(s, j.encid).catch(() => ({ status: 0 }));
      rec('reaudit_delete', { bid, email: j.email, encid: j.encid, status: d.status });
      out.push({ ...j, ev: d.status === 200 ? 'removed' : 'delete_fail', note: 'delete ' + d.status, ip, sess });
      continue;
    }
    // Đăng nhập xong là chấm profile + phân loại ngay trong cùng session/IP, rồi vào job luôn.
    const prof = await profile(s);
    rec('profile', { bid, email: j.email, s: prof.s, reviews: prof.reviews, photos: prof.photos, name: prof.name });
    // Đã review map này chưa? recommended -> giữ nguyên (already); NR -> sửa text; vẫn NR -> xoá rồi đăng lại.
    const ex = await existingReview(s, j, px).catch(() => null);
    if (ex) {
      rec('review_existing', { email: j.email, alias: j.alias, encid: ex.encid, src: ex.src, state: ex.state });
      if (ex.state === 'recommended') { out.push({ ...j, ev: 'already', encid: ex.encid, note: 'review cũ đang sống', counted: ex.src === 'profile', ip, prof, sess }); continue; }
      const ed = await editReview(s, j.biz, ex.encid, j.text).catch(() => ({ ok: false }));
      lastPostAt.set(j.alias, Date.now());
      const st = ed.ok ? await stateOf(px, j.alias, ex.encid) : ex.state;
      if (st === 'recommended') { out.push({ ...j, ev: 'already', encid: ex.encid, note: 'NR sửa text → recommended', ip, prof, sess }); continue; }
      // Không xoá + đăng lại trong cùng session: chỉ ghi nhận đã sửa, chờ Yelp duyệt lại (tránh vòng xoá/đăng).
      const lr = C.find('reviews', x => x.encid === ex.encid);
      if (lr) C.upsert('reviews', x => x.encid, { ...lr, text: j.text, state: st, editedAt: new Date().toISOString(), note: 'NR edit, chờ duyệt lại' });
      rec('review_edit_nr', { email: j.email, encid: ex.encid, state: st });
      out.push({ ...j, ev: 'nr_edit', encid: ex.encid, note: 'NR: đã sửa text, chờ duyệt lại', ip, prof, sess });
      continue;
    }
    tokP = mint(s);
    const d = ctx.durability || {};
    if (d.dwellMax) {
      const words = String(j.text || '').split(/\s+/).length;
      const ms = Math.min(6500, Math.max(1600, (words / 3.2) * 1000));
      await s.ev('window.scrollBy(0,' + (150 + Math.floor(Math.random() * 300)) + ')');
      await s.S('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 200 + Math.floor(Math.random() * 500), y: 200 + Math.floor(Math.random() * 350) }).catch(() => {});
      await C.sleep(ms * 0.55);
      await s.ev('window.scrollBy(0,' + (100 + Math.floor(Math.random() * 250)) + ')');
      await s.S('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 200 + Math.floor(Math.random() * 500), y: 200 + Math.floor(Math.random() * 350) }).catch(() => {});
      await C.sleep(ms * 0.45);
    }
    const gapLeft = gapMs - (Date.now() - (lastPostAt.get(j.alias) || 0));
    if (gapLeft > 0) { rec('post_gap', { bid, alias: j.alias, ms: gapLeft }); await C.sleep(gapLeft); }
    lastPostAt.set(j.alias, Date.now());
    const cr = await create(s, j.biz, j.rating, j.text, { timeVisited: d.timeVisited, ts: GEO.visitTs(jg) });
    if (cr.bad) { out.push({ ...j, ev: 'retry', note: 'bad response', ip, prof, sess }); continue; }
    if (cr.status === 403 || cr.status === 429) { out.push({ ...j, ev: 'block', ip, prof, sess }); return { ok: false, out, why: 'block' }; }
    const ev = cr.encid ? 'created' : /UNCONFIRMED|FORBIDDEN/.test(cr.code || '') ? 'needs_email' : cr.code === 'CANNOT_CREATE_REVIEW_UPDATE' ? 'already' : 'create_error';
    rec(ev, { bid, email: j.email, alias: j.alias, code: cr.code, encid: cr.encid });
    // Sau khi đăng: chấm lại profile để cập nhật đủ chỉ số (review/ảnh/bạn bè) lên Sheet.
    let prof2 = prof;
    if (cr.encid) { const p2 = await profile(s).catch(() => null); if (p2 && p2.s === 200) prof2 = p2; }
    out.push({ ...j, ev, code: cr.code || null, encid: cr.encid || null, note: (cr.msg || cr.raw || '').slice(0, 200), ip, prof: prof2, sess });
  }
  return { ok: true, out };
}

async function removeOne(proxies, r) {
  // Thử lần lượt nhiều proxy: hydrate/mint có thể fail do IP bẩn.
  for (const base of proxies.slice(0, 6)) {
    let s = null;
    try {
      s = await open(null, 900, {});
      if (!s) continue;
      s.setProxy(C.session(base, 600));
      await s.reset();
      if (!(await s.prepare())) { s.close(); continue; }
      await arm(s);
      const tok = await mint(s);
      const lg = await login(s, r.email, r.pass, tok);
      if (lg.state !== 'ok') { s.close(); continue; }
      const d = await del(s, r.encid);
      s.close();
      return { ok: d.status === 200 && /Success/i.test(d.raw), why: d.status };
    } catch (e) {
      try { s && s.close(); } catch (e2) {}
    }
  }
  return { ok: false, why: 'all_proxies' };
}

module.exports = { open, chunk, removeOne, login, mint, arm };

