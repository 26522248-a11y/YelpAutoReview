'use strict';
// Một chunk = 1 IP: gate + Chrome + hydrate + login từng account + create.
const cdp = require('./cdp');
const http = require('./http');
const { sleep } = cdp;

async function postChunk(ctx, jobs, base, bid) {
  const px = http.sessionProxy(base, 1800);
  const rec = ctx.rec;
  const out = [];
  const g = await http.gate(px);
  rec('gate', { bid, code: g.code, len: g.len, err: g.err });
  if (!g.ok) return { ok: false, out, why: 'gate' };

  const ipP = http.ipOf(px).catch(() => null);
  const sess = await cdp.open(px, bid, rec);
  rec('browser', { bid, ok: !!sess });
  if (!sess) return { ok: false, out, why: 'cdp' };
  const ip = await ipP.catch(() => null);
  rec('ip', { bid, ip });

  try {
    const nav = sess.S('Page.navigate', { url: 'https://www.yelp.com/login/' });
    const ip = await ipP.catch(() => null);
    rec('ip', { bid, ip });
    await nav;
    const dd = await sess.wait(`JSON.stringify({l:document.documentElement.outerHTML.length,t:document.title})`, o => o.l > 200000 && /Log In/i.test(o.t || ''), 25000);
    if (!dd) return { ok: false, out, why: 'dd' };
    const form = await sess.wait(`JSON.stringify({c:!!document.querySelector('#ajax-login input[name=csrftok]'),h:!!window.hcaptcha})`, o => o.c && o.h, 30000);
    if (!form) return { ok: false, out, why: 'hydrate' };
    rec('ready', { bid, ms: Date.now() });

    let empty = 0;
    for (const j of jobs) {
      const r = await cdp.login(sess, j.email, j.pass).catch(e => ({ ok: false, state: 'fail', body: e.message }));
      rec('login', { bid, email: j.email, state: r.state, status: r.status });
      if (r.status === 403 || r.status === 429) return { ok: false, out, why: 'block' };
      if (!r.ok) { out.push({ ...j, ev: r.state === 'link' ? 'needs_email' : 'login_fail', note: r.body, state: r.state, ip }); continue; }
      const cr = await cdp.create(sess, j.biz, j.rating, j.text);
      if (cr.status === 403 || cr.status === 429) return { ok: false, out, why: 'block' };
      const ev = cr.encid ? 'created' : /UNCONFIRMED|FORBIDDEN/.test(cr.code || '') ? 'needs_email' : cr.code === 'CANNOT_CREATE_REVIEW_UPDATE' ? 'already' : 'create_error';
      rec(ev, { bid, email: j.email, alias: j.alias, code: cr.code, encid: cr.encid });
      out.push({ ...j, ev, code: cr.code || null, encid: cr.encid || null, note: cr.raw, ip });
      if (cr.code === 'CANNOT_CREATE_REVIEW_UPDATE') { /* still try next job on same IP */ }
      await sleep(150);
    }
  } finally { sess.close(); }
  return { ok: true, out };
}

async function deleteOne(ctx, review) {
  const base = ctx.proxies[0];
  const px = http.sessionProxy(base, 900);
  const sess = await cdp.open(px, 900, () => {});
  if (!sess) return { ok: false, why: 'cdp' };
  try {
    await sess.S('Page.navigate', { url: 'https://www.yelp.com/login/' });
    const form = await sess.wait(`JSON.stringify({c:!!document.querySelector('#ajax-login input[name=csrftok]'),h:!!window.hcaptcha})`, o => o.c && o.h, 35000);
    if (!form) return { ok: false, why: 'hydrate' };
    const lg = await cdp.login(sess, review.email, review.pass);
    if (!lg.ok) return { ok: false, why: 'login:' + lg.state };
    const d = await cdp.del(sess, review.encid);
    return { ok: d.status === 200 && /Success/i.test(d.raw), why: d.status, raw: d.raw };
  } finally { sess.close(); }
}

module.exports = { postChunk, deleteOne };
