'use strict';
// "Login farm": 1 Chrome headful = nhiều lane (tab) = nhiều account/IP-session.
// Đây là phần gộp quy trình login của yelp-VPS1 (encoded path, lane pacing, token guard,
// capture cookie) với phần session handling của YelpAutoReview (cookie jar đầy đủ + UA + TZ).
//
// Đầu ra mỗi row: { email, state, session?, stats?, tokMs, postMs, status, body, ip }
// state: ok | badpass | link | closed | unable | noise | tokfail | block
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http'), { spawn } = require('child_process');
const C = require('../../autoreview/lib/core');
const { fromCdp, yelpOnly } = require('./cookies');
const { sleep } = require('./http');

const DEFAULT_SITEKEY = '6660d4df-1884-4ac6-a933-e5f3bd460946';
const DEFAULT_POST = '/login/%6E%65%77%61%6A%61%78';
const CHROME = process.env.CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

function relay(ref, live) {
  const s = http.createServer((q, rs) => {
    rs.on('error', () => {}); q.on('error', () => {});
    try {
      const u = new URL(q.url);
      const pr = http.request({ host: u.hostname, port: u.port || 80, method: q.method, path: u.pathname + u.search, headers: { ...q.headers, host: u.host } }, r => { rs.writeHead(r.statusCode, r.headers); r.pipe(rs); });
      pr.on('error', () => rs.destroy()); q.pipe(pr);
    } catch (e) { rs.destroy(); }
  });
  s.on('clientError', (e, cs) => { try { cs.destroy(); } catch (x) {} });
  s.on('connect', async (rq, cs, head) => {
    live.add(cs);
    cs.on('close', () => live.delete(cs));
    cs.on('error', () => { try { cs.destroy(); } catch (e) {} });
    rq.on('error', () => { try { cs.destroy(); } catch (e) {} });
    const i = rq.url.lastIndexOf(':');
    const host = rq.url.slice(0, i), port = Number(rq.url.slice(i + 1)) || 443;
    try {
      const sock = await C.openTunnel(ref.px, host, port, 20000);
      cs.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) sock.write(head);
      sock.pipe(cs); cs.pipe(sock);
      sock.on('error', () => cs.destroy()); cs.on('error', () => sock.destroy());
    } catch (e) { try { cs.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); } catch (x) {} }
  });
  return s;
}

const listen = (s, p) => new Promise(r => {
  const on = e => { s.removeListener('error', on); r(e); };
  s.once('error', on); s.listen(p, '127.0.0.1', () => { s.removeListener('error', on); r(null); });
});

async function openBrowser(o = {}) {
  const ref = { px: o.proxy }, live = new Set();
  let rl = null, LP = 0;
  for (let k = 0; k < 12 && !rl; k++) {
    LP = 20000 + Math.floor(Math.random() * 20000);
    const s = relay(ref, live);
    if (!(await listen(s, LP))) rl = s; else try { s.close(); } catch (e) {}
  }
  if (!rl) throw new Error('relay listen fail');
  const CP = LP + 1;
  const udd = o.profileDir
    ? path.resolve(o.profileDir)
    : path.join(os.tmpdir(), 'yfarm-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5));
  try { fs.mkdirSync(udd, { recursive: true }); } catch (e) {}
  const CDD = o.cacheDir || path.join(os.tmpdir(), 'yelp-cache', 'farm');
  try { fs.mkdirSync(CDD, { recursive: true }); } catch (e) {}
  const flags = [
    '--no-first-run', '--no-default-browser-check', '--disable-blink-features=AutomationControlled',
    '--window-size=1000,780', '--lang=en-US', '--user-data-dir=' + udd,
    '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
    '--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling,Prerender2,SpeculationRulesPrefetch',
    ...(o.assets === false ? ['--blink-settings=imagesEnabled=false', '--disable-remote-fonts'] : []),
    '--disk-cache-dir=' + CDD, '--disk-cache-size=' + (64 * 1024 * 1024), '--media-cache-size=1',
    '--proxy-server=http://127.0.0.1:' + LP, '--remote-debugging-port=' + CP, 'about:blank',
  ];
  const chrome = spawn(CHROME, flags, { stdio: 'ignore', windowsHide: true });
  // Tự chết theo parent: orchestrator bị SIGKILL/Task Manager thì Chrome không được sống mồ côi.
  const wd = setInterval(() => {
    try { process.kill(process.ppid, 0); } catch (e) {
      try { spawn('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch (x) {}
      process.exit(137);
    }
  }, 5000);
  wd.unref && wd.unref();
  let ws = null;
  for (let k = 0; k < 400 && !ws; k++) {
    await sleep(100);
    try { ws = new WebSocket((await (await fetch('http://127.0.0.1:' + CP + '/json/version')).json()).webSocketDebuggerUrl); } catch (e) {}
  }
  if (!ws) { try { chrome.kill(); } catch (e) {} try { rl.close(); } catch (e) {} throw new Error('cdp not ready'); }
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });

  let id = 0;
  const pend = new Map();
  ws.addEventListener('message', e => {
    let m; try { m = JSON.parse(e.data); } catch (x) { return; }
    if (m.method === 'Fetch.requestPaused') {
      try { ws.send(JSON.stringify({ id: ++id, method: 'Fetch.failRequest', params: { requestId: m.params.requestId, errorReason: 'BlockedByClient' }, sessionId: m.sessionId })); } catch (x) {}
      return;
    }
    if (m.id && pend.has(m.id)) { const f = pend.get(m.id); pend.delete(m.id); f(m); }
  });
  const send = (m, p, sid) => new Promise(res => { const mid = ++id; pend.set(mid, res); ws.send(JSON.stringify({ id: mid, method: m, params: p || {}, ...(sid ? { sessionId: sid } : {}) })); });
  const sendS = (lane, m, p) => send(m, p, lane.sid);
  const ev = (lane, expr) => new Promise(res => {
    const mid = Math.floor(Math.random() * 1e9);
    const h = x => { try { const m = JSON.parse(x.data); if (m.id === mid) { ws.removeEventListener('message', h); res(m.result && m.result.result ? m.result.result.value : null); } } catch (e) {} };
    ws.addEventListener('message', h);
    try { ws.send(JSON.stringify({ id: mid, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true }, sessionId: lane.sid })); } catch (e) {}
    setTimeout(() => { try { ws.removeEventListener('message', h); } catch (e) {} res(null); }, 45000);
  });

  let first = null;
  for (let k = 0; k < 80 && !first; k++) {
    await sleep(200);
    const t = await send('Target.getTargets');
    const pg = t && t.result && t.result.targetInfos.find(x => x.type === 'page');
    if (pg) first = pg.targetId;
  }
  if (!first) { try { chrome.kill(); } catch (e) {} try { rl.close(); } catch (e) {} throw new Error('no page target'); }

  function close() {
    clearInterval(wd);
    try { ws.close(); } catch (e) {}
    try { spawn('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch (e) { try { chrome.kill(); } catch (x) {} }
    try { rl.close(); } catch (e) {}
    // Persistent profiles (profileDir) belong to the account: closing the
    // browser must never delete the user-data-dir. Only throwaway farm profiles
    // are removed.
    if (!o.profileDir) setTimeout(() => { try { fs.rmSync(udd, { recursive: true, force: true }); } catch (e) {} }, 300);
  }
  return { chrome, ws, send, sendS, ev, live, ref, close, first, LP, CP };
}

const ARM = sitekey => `(function(){
  if(window.__fcReady) return 'ready:'+window.__wid;
  if(!window.hcaptcha) return 'no-api';
  var c=document.querySelector('[data-hcaptcha-widget-id]');
  if(c && c.getAttribute('data-hcaptcha-widget-id')){window.__wid=c.getAttribute('data-hcaptcha-widget-id');window.__own=false;window.__fcReady=true;return 'site:'+window.__wid;}
  var old=document.getElementById('__fcap'); if(old) old.remove();
  var d=document.createElement('div'); d.id='__fcap'; d.style.display='none'; document.body.appendChild(d);
  try { window.__wid=window.hcaptcha.render(d,{sitekey:'${sitekey}',size:'invisible',callback:function(t){window.__fcTok=t;}}); }
  catch(e){ return 'err:'+e.message; }
  window.__own=true; window.__fcReady=true; return 'own:'+window.__wid;
})()`;

const MINT = `new Promise(function(res){
  var w=window.__wid;
  if(!w){ res(''); return; }
  var done=false;
  function fin(t){ if(!done){ done=true; res(t||''); } }
  window.__fcTok='';
  try {
    var ta=document.querySelector('textarea[name=h-captcha-response],input[name=h-captcha-response]'); if(ta) ta.value='';
    try { window.hcaptcha.reset(w); } catch(e) {}
    window.hcaptcha.execute(w);
  } catch(e){ fin(''); return; }
  var n=0;
  var iv=setInterval(function(){
    var t=window.__fcTok||'';
    if(!t){ try { t=window.hcaptcha.getResponse(w)||''; } catch(e){} }
    if(!t){ var el=document.querySelector('textarea[name=h-captcha-response],input[name=h-captcha-response]'); if(el) t=el.value||''; }
    if(t){ clearInterval(iv); fin(t); }
    else if(n>70){ clearInterval(iv); fin(''); }
    n++;
  },150);
})`;

const CREATE_IN_PAGE = payload => `(async function(){
  try {
    var r=await fetch('/gql/batch',{method:'POST',credentials:'include',headers:{'content-type':'application/json','x-apollo-operation-name':'CreateReview'},body:${JSON.stringify(payload)}});
    var t=await r.text();
    return JSON.stringify({s:r.status,b:t.slice(0,900)});
  } catch(e){ return JSON.stringify({s:0,b:'fetch:'+e.message}); }
})()`;

const PROFILE_IN_PAGE = `(async()=>{ try {
  const r=await fetch('/profile',{credentials:'include'}); const t=await r.text(); const num=(re)=>{const m=t.match(re);return m?+m[1]:0;};
  const av=t.match(/"avatarUrl":"(https?:[^"]+)"/)||t.match(/class="photo-box-img"[^>]*src="([^"]+)"/);
  return JSON.stringify({s:r.status,reviews:num(/"reviewCount":(\\d+)/),photos:num(/"photoCount":(\\d+)/)||num(/"businessPhotoCount":(\\d+)/),friends:num(/"friendCount":(\\d+)/),name:(t.match(/"displayName":"([^"]+)"/)||[])[1]||'',avatar:(function(){var u=av?(av[1]||''):'';return !!u&&!/default|placeholder|anonymous/i.test(u);})(),elite:/Elite \\d{4}/i.test(t)});
} catch(e){ return JSON.stringify({s:-1}); } })()`;

async function setupTab(B, lane, o) {
  await B.sendS(lane, 'Page.enable');
  await B.sendS(lane, 'Network.enable', {});
  await B.sendS(lane, 'Emulation.setFocusEmulationEnabled', { enabled: true });
  try { await B.sendS(lane, 'Emulation.setTimezoneOverride', { timezoneId: o.tz || 'America/Chicago' }); } catch (e) {}
  try { await B.sendS(lane, 'Emulation.setLocaleOverride', { locale: o.locale || 'en-US' }); } catch (e) {}
  try { await B.sendS(lane, 'Page.bringToFront', {}); } catch (e) {}
  // `assets: true` is the profile a real visitor produces: images, fonts and
  // media load normally, only ad/analytics hosts are blocked. Login farm keeps
  // the bandwidth-saving profile (assets false) because the captcha flow never
  // renders them anyway.
  if (o.assets === false) {
    try {
      await B.sendS(lane, 'Fetch.enable', { patterns: [
        { urlPattern: '*', resourceType: 'Image', requestStage: 'Request' },
        { urlPattern: '*', resourceType: 'Media', requestStage: 'Request' },
        { urlPattern: '*', resourceType: 'Font', requestStage: 'Request' },
      ] });
    } catch (e) {}
  }
  if (o.assets === false) {
    try { await B.sendS(lane, 'Network.setBlockedURLs', { urls: require('../../autoreview/runner/bw-blocklist') }); } catch (e) {}
  }
}

async function hydrate(B, lane, rounds = 3) {
  for (let a = 0; a < rounds; a++) {
    await B.sendS(lane, 'Page.navigate', { url: 'https://www.yelp.com/login/' });
    for (let k = 0; k < 22; k++) {
      await sleep(700);
      const s = await B.ev(lane, `JSON.stringify({f:!!document.getElementById('ajax-login'),h:!!window.hcaptcha,l:document.documentElement.outerHTML.length,u:location.pathname})`);
      try { const o = JSON.parse(s); if (o && o.f && o.h && o.l > 200000) return true; } catch (e) {}
    }
  }
  return false;
}

async function arm(B, lane, sitekey) {
  for (let k = 0; k < 16; k++) {
    const r = await B.ev(lane, ARM(sitekey));
    if (r && String(r).indexOf('err') !== 0 && r !== 'no-api') return String(r);
    await sleep(500);
  }
  return 'no-api';
}

async function mint(B, lane) {
  try { await B.sendS(lane, 'Page.bringToFront', {}); } catch (e) {}
  const tok = await B.ev(lane, MINT);
  return String(tok || '');
}

async function csrfOf(B, lane) {
  return String(await B.ev(lane, `(function(){var i=document.querySelector('#ajax-login input[name=csrftok]');return i?i.value:'';})()`) || '');
}

async function captureSession(B, lane, ip) {
  const ck = await B.sendS(lane, 'Network.getAllCookies', {});
  const all = (ck && ck.result && ck.result.cookies) || [];
  const cookies = fromCdp(yelpOnly(all));
  const ua = await B.ev(lane, 'navigator.userAgent').catch(() => '');
  const tz = await B.ev(lane, 'Intl.DateTimeFormat().resolvedOptions().timeZone').catch(() => '');
  return { cookies, ua: String(ua || ''), tz: String(tz || ''), ip: ip || '', savedAt: new Date().toISOString() };
}

// Positive profile check. Only /user_details + an auth cookie counts as
// logged-in; "no #ajax-login" alone is not evidence.
async function checkProfileSession(B, o = {}) {
  const lane = { sid: null };
  try {
    const a = await B.send('Target.attachToTarget', { targetId: B.first, flatten: true });
    lane.sid = a && a.result && a.result.sessionId;
    if (!lane.sid) return { loggedIn: false, reason: 'no_lane' };
    await setupTab(B, lane, { tz: o.tz, locale: o.locale, assets: true });

    const settle = async (url) => {
      await B.sendS(lane, 'Page.navigate', { url });
      let last = null;
      for (let i = 0; i < 16; i++) {
        await sleep(700);
        const raw = await B.ev(lane, `JSON.stringify({
          url: location.href,
          title: document.title,
          login: !!document.getElementById('ajax-login'),
          challenge: /unusual traffic|are you a robot|verify you are human/i.test((document.body && document.body.innerText) || '')
        })`).catch(() => null);
        try { last = JSON.parse(raw || 'null'); } catch (e) { last = null; }
        if (last && (/\/user_details/.test(last.url) || /\/login/.test(last.url) || last.challenge)) break;
      }
      return last;
    };

    // /profile is Account Settings when logged in; it does NOT redirect to
    // /user_details. Positive check: follow /user_details, which resolves to
    // /user_details?userid=... only for an authenticated session.
    let last = await settle('https://www.yelp.com/profile');
    if (last && !/\/login/.test(last.url) && !/\/user_details/.test(last.url)) {
      last = await settle('https://www.yelp.com/user_details');
    }
    const session = await captureSession(B, lane, o.ip);
    const auth = (session.cookies || []).some(c => c && (c.name === 'zss' || c.name === 'ys') && c.value);
    const url = last && last.url ? last.url : '';
    if (last && /\/user_details/.test(url) && auth) return { loggedIn: true, loginRequired: false, session, url };
    if (last && /\/login/.test(url)) return { loggedIn: false, loginRequired: true, url };
    return { loggedIn: false, loginRequired: false, challenge: !!(last && last.challenge), url, reason: 'profile_check_inconclusive' };
  } catch (e) {
    return { loggedIn: false, loginRequired: false, error: String((e && e.message) || e).slice(0, 120) };
  }
}

async function parseLogin(B, lane, cred, o) {
  const csrf = o.csrf;
  const t0 = Date.now();
  const tok = await mint(B, lane);
  const tokMs = Date.now() - t0;
  if (!tok) return { state: 'tokfail', tokLen: 0, tokMs, postMs: 0 };
  const tp = Date.now();
  const raw = await B.ev(lane, `(async function(){
    try {
      var b=new URLSearchParams();
      b.set('csrftok', ${JSON.stringify(csrf)});
      b.set('email', ${JSON.stringify(cred.email)});
      b.set('password', ${JSON.stringify(cred.pass)});
      b.set('hcaptcha_response', ${JSON.stringify(tok)});
      var r=await fetch(${JSON.stringify(o.postPath)}, {method:'POST',credentials:'include',headers:{'Content-Type':'application/x-www-form-urlencoded','X-Requested-With':'XMLHttpRequest'},body:b.toString()});
      return JSON.stringify({status:r.status,body:(await r.text()).slice(0,900)});
    } catch(e){ return JSON.stringify({status:-1,body:'fetch:'+e.message}); }
  })()`);
  const postMs = Date.now() - tp;
  let r = {}; try { r = JSON.parse(raw || '{}'); } catch (e) {}
  let js = null; try { js = JSON.parse(r.body || 'null'); } catch (e) {}
  const text = (js && (js.errors || []).join(' ')) || (r.body || '');
  const out = { status: r.status, body: text.slice(0, 180), tokLen: tok.length, tokMs, postMs };
  if (r.status === 429) return { ...out, state: 'r429' };
  if (r.status === 403 || r.status === 407) return { ...out, state: 'block' };
  if (js && js.success === true) return { ...out, state: 'ok' };
  if (/has been closed/i.test(text)) return { ...out, state: 'closed' };
  if (js && js.error_fields && js.error_fields.indexOf('password') >= 0 && /incorrect/i.test(text)) return { ...out, state: 'badpass' };
  if (/unable to log you in/i.test(text)) return { ...out, state: 'unable' };
  if (/sending a (login|magic) link/i.test(text)) return { ...out, state: 'noise' };
  if ((js && (js.require_link || js.magic_link)) || /login link|magic link/i.test(text)) return { ...out, state: 'link' };
  return { ...out, state: 'fail' };
}

// accounts: [{email,pass}] — gọi tuần tự trên từng lane, song song giữa các lane.
async function loginFarm(o = {}) {
  const accounts = (o.accounts || []).filter(a => a && a.email && a.pass);
  if (!accounts.length) return { rows: [], stats: { n: 0 } };
  const lanesN = Math.max(1, Math.min(Number(o.lanes || 2), 6));
  const tz = o.tz || 'America/Chicago', locale = o.locale || 'en-US';
  const sitekey = o.sitekey || DEFAULT_SITEKEY;
  const postPath = o.postPath || DEFAULT_POST;
  const budget = Number(o.budget || 250);
  const onRow = typeof o.onRow === 'function' ? o.onRow : null;
  const log = typeof o.log === 'function' ? o.log : () => {};
  const t0 = Date.now();
  const ownsBrowser = !o.browser;
  const B = o.browser || await openBrowser({ proxy: o.proxy, cacheDir: o.cacheDir, profileDir: o.profileDir, assets: o.assets !== false });
  const rows = [];
  const waiters = [];
  let posted = 0, success = 0, link = 0, bad = 0, tokfail = 0, aborted = null;

  const lanes = [];
  for (let i = 0; i < lanesN; i++) lanes.push({ idx: i, sid: null, tid: null, dark: false, pause: 0, csrf: '', posted: 0, tokStreak: 0 });

  try {
    for (const lane of lanes) {
      if (lane.idx === 0) { lane.tid = B.first; }
      else {
        const c = await B.send('Target.createTarget', { url: 'about:blank' });
        lane.tid = c && c.result && c.result.targetId;
      }
      const a = lane.tid && await B.send('Target.attachToTarget', { targetId: lane.tid, flatten: true });
      lane.sid = a && a.result && a.result.sessionId;
      if (!lane.sid) lane.dark = true;
      else await setupTab(B, lane, { tz, locale, assets: o.assets !== false });
    }
    // Lane 0 hydrate trước để phát hiện DataDome sớm, các lane còn lại song song.
    const ok0 = await hydrate(B, lanes[0], 3);
    if (!ok0) throw new Error('hydrate lane0');
    await Promise.all(lanes.slice(1).filter(l => !l.dark).map(async l => { if (!(await hydrate(B, l, 2))) l.dark = true; }));
    for (const l of lanes) {
      if (l.dark) continue;
      const ar = await arm(B, l, sitekey);
      l.csrf = await csrfOf(B, l);
      log('lane', { lane: l.idx, arm: ar, csrf: l.csrf.length });
      if (ar === 'no-api' || /^err/.test(ar) || !l.csrf) l.dark = true;
    }
    if (!lanes.some(l => !l.dark)) throw new Error('all lanes dead');

    const active = lanes.filter(l => !l.dark);
    let cursor = 0;
    let stop = false;

    async function laneLoop(lane) {
      while (!stop) {
        const i = cursor++;
        if (i >= accounts.length) return;
        if (posted >= budget) return;
        if (lane.pause > Date.now()) await sleep(lane.pause - Date.now());
        const cred = accounts[i];
        let row = null;
        for (let attempt = 0; attempt < 4 && !stop; attempt++) {
          if (attempt && lane.csrf && lane.posted % 25 === 0) {
            await hydrate(B, lane, 1).catch(() => false);
            lane.csrf = await csrfOf(B, lane);
            await arm(B, lane, sitekey);
          }
          const r = await parseLogin(B, lane, cred, { csrf: lane.csrf, postPath });
          lane.posted++; posted++;
          row = { email: cred.email, pass: cred.pass, ...r, lane: lane.idx, ip: o.ip || '', at: new Date().toISOString() };
          if (r.state === 'r429') { lane.pause = Date.now() + 60000; lane.csrf = await csrfOf(B, lane); continue; }
          if (r.state === 'block') { lane.dark = true; if (!lanes.some(l => !l.dark)) { stop = true; aborted = 'block'; } break; }
          if (r.state === 'tokfail') {
            tokfail++; lane.tokStreak++;
            await arm(B, lane, sitekey);
            await sleep(600);
            if (lane.tokStreak >= 3) { lane.dark = true; if (!lanes.some(l => !l.dark)) { stop = true; aborted = 'captcha'; } break; }
            continue;
          }
          lane.tokStreak = 0;
          if (r.state === 'noise') { lane.csrf = await csrfOf(B, lane); await sleep(400); continue; }
          if (r.state === 'unable' && attempt < 2) { await sleep(800); continue; }
          break;
        }
        if (!row) continue;
        if (row.state === 'ok') {
          row.session = await captureSession(B, lane, o.ip);
          const has = (row.session.cookies || []).some(c => (c.name === 'zss' || c.name === 'ys') && c.value);
          if (!has) { row.state = 'nozss'; }
        }
        if (row.state === 'ok') {
          success++;
          if (o.profile) {
            const pr = await B.ev(lane, PROFILE_IN_PAGE);
            try { row.stats = JSON.parse(pr); } catch (e) { row.stats = { s: -1 }; }
          }
          // Cho phép caller dùng chính page đang đăng nhập (create review trong browser) TRƯỚC khi xoá cookie.
          try {
            const w = onRow ? onRow(row, { lane, B }) : null;
            if (w && typeof w.then === 'function') await w;
          } catch (e) { log('onRow_err', { email: row.email, err: String(e && e.message || e) }); }
          if (!o.keepBrowser && !o.profileDir) { try { await B.sendS(lane, 'Network.clearBrowserCookies', {}); } catch (e) {} }
          if (lane.posted % 25 === 0) { lane.csrf = await csrfOf(B, lane); }
        } else {
          if (row.state === 'link') link++;
          if (row.state === 'badpass' || row.state === 'closed') bad++;
          if (!onRow) rows.push(row);
          else { try { const w = onRow(row, { lane, B }); if (w && typeof w.then === 'function') waiters.push(w); } catch (e) {} }
        }
      }
    }

    await Promise.all(active.map(laneLoop));
    if (waiters.length) await Promise.allSettled(waiters);
  } finally {
    // Keep the browser only when asked AND a login actually succeeded; a failed
    // login must not leak a Chrome process.
    if (!o.keepBrowser || success === 0) B.close();
  }
  const summary = {
    n: accounts.length, posted, success, link, bad, tokfail, aborted,
    ms: Date.now() - t0, rows: rows.length,
    perMin: posted ? +(posted / ((Date.now() - t0) / 60000)).toFixed(1) : 0,
  };
  return { rows, stats: summary, browser: o.keepBrowser ? B : null };
}

// Tạo review ngay trong page đang login (cùng cookie/IP) — fallback đáng tin nhất.
async function createInPage(B, lane, payload) {
  const raw = await B.ev(lane, CREATE_IN_PAGE(payload));
  let o = {}; try { o = JSON.parse(raw || '{}'); } catch (e) {}
  return { status: o.s || 0, text: String(o.b || '') };
}

module.exports = { loginFarm, openBrowser, createInPage, captureSession, setupTab, hydrate, arm, mint, csrfOf, checkProfileSession, PROFILE_IN_PAGE, DEFAULT_POST };
