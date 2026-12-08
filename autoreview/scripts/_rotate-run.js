'use strict';
// Quy trình cũ + đảo proxy: sinh proxy mới qua API socksnode, chạy cycle từng proxy, dừng khi đăng được.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const C = require('../lib/core');

const ROOT = path.join(__dirname, '..');
const KEY = process.env.SK || 'sk_04f96bef9b82._UN-y0VO_KkGfNYjSHqpYpgJTs_RRT12';
const ALIAS = 'ling-lings-dim-sum-and-bakery-norfolk-2';

async function genProxies() {
  const specs = [
    { pool: '3', state: 'virginia', city: 'norfolk' },
    { pool: '2', state: 'virginia', city: 'norfolk' },
    { pool: '3', state: 'virginia' },
    { pool: '2', state: 'virginia', city: 'virginiabeach' },
    { pool: '1', state: 'virginia', city: 'norfolk' },
    { pool: '3', state: 'virginia', city: 'richmond' },
  ];
  const out = [];
  for (const s of specs) {
    const body = { protocol: 'http', country: 'us', state: s.state, city: s.city, sessionMode: 'sticky', stickyDurationMinutes: 30, count: 1, pool: s.pool, label: 'yar-norfolk-p' + s.pool };
    const r = await fetch('https://socksnode.com/api/v1/proxies', { method: 'POST', headers: { authorization: 'Bearer ' + KEY, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const t = await r.text();
    let j = {}; try { j = JSON.parse(t); } catch (e) {}
    if (!r.ok) { console.log('gen fail', s.pool, r.status, t.slice(0, 160)); continue; }
    for (const d of j.data || []) out.push({ line: `${d.host}:${d.port}:${d.username}:${d.password}`, meta: s.pool + '/' + (s.city || 'state') });
  }
  return out;
}

(async () => {
  const list = await genProxies();
  // thêm session cũ đã có
  list.push({ line: 'global.socksnode.com:10000:eb458dvg-country-us-state-virginia-city-norfolk-session-4569dc8b-lifetime-30:qaAAxDegZWSYYbdh', meta: 'given' });
  console.log('proxies', list.length);
  for (const { line, meta } of list) {
    const px = C.pairsText(line)[0];
    const g = await C.gate(px, 20000).catch(e => ({ ok: false, err: e.message }));
    const ge = g.ok ? await C.geo(px).catch(() => null) : null;
    console.log('--', meta, JSON.stringify(g), JSON.stringify(ge));
    if (!g.ok || !ge || ge.tz !== 'America/New_York') { console.log('skip', meta); continue; }
    fs.writeFileSync(path.join(ROOT, 'proxies.txt'), line + '\n');
    const r = spawnSync(process.execPath, [path.join(ROOT, 'runner', 'cli.js'), 'cycle', '--anytime'], { cwd: ROOT, encoding: 'utf8', timeout: 15 * 60000 });
    const out = (r.stdout || '') + (r.stderr || '');
    const lines = out.split(/\r?\n/).filter(l => /-> (done|already|failed|queued|needs_email)/.test(l) || /"jobs"/.test(l));
    console.log(lines.slice(-6).join('\n'));
    // Account vừa bị Yelp đòi xác nhận email -> đánh needs_email để lượt sau lấy account khác (không đổi state account).
    try {
      const { DatabaseSync } = require('node:sqlite');
      const d = new DatabaseSync(path.join(C.DIR, 'state.db'));
      const rows = d.prepare("select key,json from records where store='jobs'").all().map(x => ({ key: x.key, j: JSON.parse(x.json) }));
      for (const { key, j } of rows) {
        if (j.alias !== ALIAS || j.status !== 'failed') continue;
        if (Date.now() - new Date(j.finishedAt || 0).getTime() > 10 * 60000) continue;
        j.status = 'needs_email';
        j.note = (j.note || '') + ' | Yelp đòi xác nhận email';
        d.prepare("update records set json=? where store='jobs' and key=?").run(JSON.stringify(j), key);
      }
    } catch (e) { console.log('mark err', e.message); }
    if (/-> done/.test(out) || /-> already/.test(out)) { console.log('OK', meta); break; }
  }
})();
