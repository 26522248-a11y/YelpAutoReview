'use strict';
// Mở Chrome có proxy, để chủ login tay (kể cả bấm link xác nhận trong mail), rồi lưu phiên vào account + sheet.
// Dùng: node scripts\session-login.js --email a@b.com [--proxy "<host:port:user:pass>"] [--timeout 900]
const path = require('path');
const C = require('../lib/core');
const B = require('../lib/browser');
const CONFIG = require('../lib/config');
const S = require('../lib/sheet');

const args = process.argv.slice(2);
const arg = k => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : ''; };
const email = arg('email');
const timeout = Number(arg('timeout') || 900);
if (!email) { console.log('thiếu --email'); process.exit(1); }

const cfg = CONFIG.load();
const proxyLine = arg('proxy') || (require('fs').readFileSync(path.join(__dirname, '..', 'proxies.txt'), 'utf8').split(/\r?\n/).find(l => l.trim()) || '');
const px = C.pairsText(proxyLine)[0];

(async () => {
  const acc = C.find('accounts', a => a.email === email);
  if (!acc) { console.log('không thấy account', email); process.exit(1); }
  const s = await B.open(null, 999, {});
  if (!s) { console.log('không mở được Chrome'); process.exit(1); }
  s.setProxy(px);
  await s.S('Page.navigate', { url: 'https://www.yelp.com/login/' }).catch(() => {});
  console.log('Đã mở Chrome. Hãy đăng nhập tay', email, '(bấm luôn link xác nhận Yelp gửi vào mail nếu có).');
  console.log('Tool tự dừng khi thấy phiên đăng nhập, tối đa', timeout, 'giây.');
  const t0 = Date.now();
  let saved = false;
  while (Date.now() - t0 < timeout * 1000) {
    await C.sleep(3000);
    const ck = await s.S('Network.getCookies', { urls: ['https://www.yelp.com/'] }).catch(() => ({}));
    const cookies = ck.result?.cookies || [];
    const hasZss = cookies.some(c => c.name === 'zss' && c.value);
    if (!hasZss) continue;
    const raw = await s.ev(`(async()=>{try{const r=await fetch('/profile',{credentials:'include'});return JSON.stringify({s:r.status});}catch(e){return JSON.stringify({s:0});}})()`).catch(() => '');
    let ok = false; try { ok = JSON.parse(raw).s === 200; } catch (e) {}
    if (!ok) continue;
    const ua = await s.ev('navigator.userAgent').catch(() => '');
    const tz = await s.ev('Intl.DateTimeFormat().resolvedOptions().timeZone').catch(() => '');
    const sess = { cookies: cookies.map(c => ({ name: c.name, value: c.value, domain: c.domain, path: c.path, expires: c.expires, httpOnly: !!c.httpOnly, secure: !!c.secure, sameSite: c.sameSite || null })), ua, tz, savedAt: new Date().toISOString() };
    C.upsert('accounts', a => a.email, { ...acc, state: 'valid', session: sess, cookieAt: sess.savedAt, lastLoginAt: sess.savedAt });
    console.log('Đã lưu phiên cho', email, '(' + sess.cookies.length + ' cookie, tz ' + tz + ')');
    if (cfg.spreadsheetId) await S.sheetPush(cfg).catch(e => console.log('sheet push lỗi:', e.message));
    saved = true;
    break;
  }
  s.close();
  console.log(saved ? 'XONG. Lượt cycle sau sẽ dùng phiên này, không cần login lại.' : 'Hết thời gian, chưa thấy phiên đăng nhập.');
  process.exit(saved ? 0 : 2);
})();
