'use strict';
// Sửa text review NR bằng UI thật: /writeareview/biz/<bizEncid>?review_id=<encid>
const fs = require('fs');
const C = require('../lib/core');
const GEO = require('../lib/geo');
const B = require('../lib/browser');
const SITEKEY = '6660d4df-1884-4ac6-a933-e5f3bd460946';
const ARM = `(function(){var c=document.querySelector('[data-hcaptcha-widget-id]');if(c&&window.hcaptcha){window.__wid=c.getAttribute('data-hcaptcha-widget-id');return '1';}if(window.hcaptcha){var n=document.getElementById('__f');if(n)n.remove();var d=document.createElement('div');d.id='__f';document.body.appendChild(d);window.__tok='';window.__wid=hcaptcha.render(d,{sitekey:'${SITEKEY}',size:'invisible',callback:function(t){window.__tok=t;}});return '1';}return '0';})()`;

const args = process.argv.slice(2), opt = {};
process.on('uncaughtException', e => console.error('CAUGHT', e.message));
for (let i = 0; i < args.length; i++) { const a = args[i]; if (a.startsWith('--')) { const k = a.slice(2), n = args[i + 1]; if (n && !n.startsWith('--')) { opt[k] = n; i++; } else opt[k] = true; } }
if (!opt.encid) { console.error('cần --encid'); process.exit(2); }
const plans = JSON.parse(fs.readFileSync('data/nr-texts.json', 'utf8'));
const plan = plans.find(x => x.encid === opt.encid);
if (!plan) { console.error('không có text cho encid'); process.exit(2); }
const rev = C.find('reviews', x => x.encid === opt.encid) || {};
const alias = opt.alias || plan.alias || rev.alias;
const email = opt.email || rev.email;
const text = opt.text || plan.text;
const acc = C.find('accounts', a => a.email === email);
const geo = GEO.get(alias);
const sids = [opt.session, 'r' + Math.random().toString(16).slice(2, 9), 'r' + Math.random().toString(16).slice(2, 9), 'r' + Math.random().toString(16).slice(2, 9)].filter(Boolean);
const rec = (e, d) => { C.append('events', { e, ...d }); console.log('  ..', e, JSON.stringify(d).slice(0, 200)); };
function proxyLine(sid) {
  const tpl = process.env.NR_PROXY || (() => { try { return fs.readFileSync('data/nr-proxy.txt', 'utf8').trim(); } catch (e) { return ''; } })();
  if (!tpl) throw new Error('thiếu proxy: đặt env NR_PROXY hoặc data/nr-proxy.txt (dùng {sid})');
  return tpl.replace('{sid}', sid);
}

async function setText(sess, newText) {
  // Chờ React hydrate text cũ vào editor (tránh bị ghi đè sau khi insert).
  for (let k = 0; k < 12; k++) {
    const n = await sess.ev(`(function(){var e=document.querySelector('[contenteditable="true"]');return e?e.innerText.length:0;})()`);
    if (+n > 40) break;
    await C.sleep(1000);
  }
  const before = await sess.ev(`(function(){var e=document.querySelector('[contenteditable="true"]');return e?e.innerText.slice(0,50):'';})()`);
  const focused = await sess.ev(`(function(){var e=document.querySelector('[contenteditable="true"]');if(!e)return 0;e.focus();var r=document.createRange();r.selectNodeContents(e);var sel=window.getSelection();sel.removeAllRanges();sel.addRange(r);return 1;})()`);
  if (!+focused) return { ok: false, why: 'no contenteditable', before };
  await C.sleep(400);
  await sess.S('Input.insertText', { text: String(newText) }).catch(() => null);
  await C.sleep(1200);
  let after = await sess.ev(`(function(){var e=document.querySelector('[contenteditable="true"]');return e?e.innerText.length:0;})()`);
  let head = await sess.ev(`(function(){var e=document.querySelector('[contenteditable="true"]');return e?e.innerText.slice(0,60):'';})()`);
  // Fallback: execCommand trong page (React nhận beforeinput/input).
  if (!String(head).startsWith(String(newText).slice(0, 20))) {
    await sess.ev(`(function(){var e=document.querySelector('[contenteditable="true"]');e.focus();var r=document.createRange();r.selectNodeContents(e);var s=window.getSelection();s.removeAllRanges();s.addRange(r);document.execCommand('insertText',false,${JSON.stringify(String(newText))});return 1;})()`).catch(() => null);
    await C.sleep(1200);
    after = await sess.ev(`(function(){var e=document.querySelector('[contenteditable="true"]');return e?e.innerText.length:0;})()`);
    head = await sess.ev(`(function(){var e=document.querySelector('[contenteditable="true"]');return e?e.innerText.slice(0,60):'';})()`);
  }
  const ok = String(head).startsWith(String(newText).slice(0, 20));
  return { ok, before: String(before).slice(0, 40), len: after, head: String(head).slice(0, 60) };
}

async function clickPost(sess) {
  return sess.ev(`(function(){var b=[].slice.call(document.querySelectorAll('button')).find(function(x){return /post review/i.test(x.textContent||'')&&!x.disabled});if(!b)return 0;b.click();return 1;})()`);
}

(async () => {
  const px0 = C.pairsText(proxyLine('00000000'))[0];
  const biz0 = await C.resolve(px0, alias).catch(() => null);
  const biz = opt.biz || (biz0 && biz0.encid);
  if (!biz) { console.error('không resolve được business encid'); process.exit(2); }
  console.log('REPAIR', opt.encid, alias, 'biz=' + biz, email);

  for (let attempt = 0; attempt < sids.length; attempt++) {
    const sid = sids[attempt];
    const base = C.pairsText(proxyLine(sid))[0];
    const px = C.session(base, 1800, '');
    const g = await C.gate(px, 30000);
    console.log(`[${attempt + 1}/${sids.length}] sid=${sid} gate=${g.code}`);
    if (!g.ok) { rec('repair_gate_fail', { encid: opt.encid, code: g.code, sid }); continue; }
    const sess = await B.open(null, 1, { cacheDir: C.DIR + '/cache/repair' });
    if (!sess) continue;
    try {
      sess.setProxy(px); await sess.reset(); if (geo) await GEO.apply(sess, geo);
      if (!(await sess.prepare())) { rec('repair_prepare_fail', { encid: opt.encid, sid }); continue; }
      for (let k = 0; k < 16; k++) if ((await sess.ev(ARM)) === '1') break; else await C.sleep(500);
      const tok = await B.mint(sess);
      let lg = await B.login(sess, email, acc.pass, tok);
      if (lg.state === 'noise') { await C.sleep(1200); lg = await B.login(sess, email, acc.pass, await B.mint(sess)); }
      rec('repair_login', { encid: opt.encid, email, state: lg.state, sid });
      if (lg.state !== 'ok') continue;
      const url = `https://www.yelp.com/writeareview/biz/${biz}?review_id=${opt.encid}`;
      await sess.ev('location.href=' + JSON.stringify(url));
      let ready = false;
      for (let k = 0; k < 12 && !ready; k++) { await C.sleep(1500); ready = !!(await sess.ev(`!!document.querySelector('[contenteditable="true"]')`)); }
      if (!ready) { rec('repair_editor_fail', { encid: opt.encid, sid }); continue; }
      const before = await sess.ev(`document.querySelector('[contenteditable="true"]').innerText.slice(0,50)`);
      const st = await setText(sess, text);
      rec('repair_settext', { encid: opt.encid, sid, before: String(before).slice(0, 40), ...st });
      if (!st.ok) continue;
      const clicked = await clickPost(sess);
      await C.sleep(8000);
      const after = await sess.ev(`JSON.stringify({url:location.href,body:document.body.innerText.slice(0,200)})`);
      // Xác nhận text đã lưu: tải lại trang review_share và tìm đoạn đầu text mới.
      const frag = String(text).slice(0, 40);
      const persisted = await sess.ev(`(async()=>{try{const r=await fetch('/review_share/${biz}/review/${opt.encid}',{credentials:'include'});const t=await r.text();return JSON.stringify({s:r.status,found:t.includes(${JSON.stringify(frag)})});}catch(e){return JSON.stringify({err:e.message})}})()`).catch(() => '{}');
      const state = await C.verify(px, alias, [opt.encid]).then(v => v[0] && v[0].state).catch(() => 'unknown');
      console.log('clicked', clicked, 'state', state, 'persisted', persisted, 'after', after);
      const cur = C.find('reviews', x => x.encid === opt.encid) || { encid: opt.encid, alias, email, rating: 5 };
      let pv = {}; try { pv = JSON.parse(persisted); } catch (e) {}
      C.upsert('reviews', x => x.encid, { ...cur, ...(st.ok && +clicked ? { text } : {}), state, editedAt: new Date().toISOString(), note: 'NR edit UI ' + new Date().toISOString() + ' (state ' + state + (pv.found ? ', text ok' : '') + ')' });
      rec('repair_edit_done', { encid: opt.encid, email, sid, clicked: !!+clicked, state, after: String(after).slice(0, 160) });
      console.log('DONE', state);
      return;
    } finally { try { sess.close(); } catch (e) {} }
  }
  console.error('FAILED: hết session sạch');
  process.exit(1);
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });
