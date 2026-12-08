'use strict';
// Tầng Google Sheet: đẩy kết quả, kéo tài khoản/kết quả. Không chứa logic đăng bài.
const C = require('./core'), N = require('./notify');
const { statusText, stateText, needOf, perDayOf, todayCount } = require('./model');
const say = (...a) => console.log(...a);

async function linkify(c, rows) {
  const t = c.sheetTabs;
  if (!t.maps && !t.reviews) return;
  const ids = await C.tabs(c).catch(() => []);
  const req = [];
  const add = (tabName, col, values) => {
    const id = ids.find(x => x.title === tabName)?.sheetId; if (id == null) return;
    values.forEach((url, i) => {
      if (!/^https?:\/\//.test(String(url || ''))) return;
      req.push({ updateCells: {
        range: { sheetId: id, startRowIndex: i + 1, endRowIndex: i + 2, startColumnIndex: col, endColumnIndex: col + 1 },
        rows: [{ values: [{ userEnteredValue: { stringValue: url }, hyperlink: url, userEnteredFormat: { textFormat: { foregroundColor: { red: 0.06, green: 0.35, blue: 0.72 }, underline: true } } }] }],
        fields: 'hyperlink,userEnteredFormat.textFormat(foregroundColor,underline)',
      } });
    });
  };
  if (t.maps) add(t.maps, 0, (rows.maps || []).map(r => r[0]));
  if (t.reviews) add(t.reviews, 4, (rows.reviews || []).map(r => r[4]));
  for (let i = 0; i < req.length; i += 60) await C.batch(c, req.slice(i, i + 60)).catch(e => say('link lỗi:', e.message));
}

async function sheetPush(c) {
  if (!c.spreadsheetId) return;
  // Phiên đăng nhập gọn cho sheet: thời điểm, IP, tz, UA, cookie [name,value,domain].
  const sessCell = a => {
    const s = a.session;
    if (!s || !s.cookies || !s.cookies.length) return '';
    try {
      const out = JSON.stringify({ at: s.savedAt || a.cookieAt || '', ip: s.ip || a.lastIp || '', tz: s.tz || '', ua: s.ua || '', ck: s.cookies.map(x => [x.name, x.value, x.domain || '']) });
      return out.length > 45000 ? '' : out;
    } catch (e) { return ''; }
  };
  const t = c.sheetTabs, acc = C.read('accounts'), maps = C.read('queue'), revs = C.read('reviews'), qs = C.read('queue');
  const tab = k => t[k] || null;
  const rank = a => statusText(a) === 'sẵn sàng' ? 0 : statusText(a) === 'đã đánh giá' ? 1 : 2;
  // Map account đã review (gộp theo alias, kèm trạng thái).
  const mapBy = new Map();
  for (const r of revs) {
    if (!r.email || r.state === 'deleted') continue;
    const name = (C.find('queue', q => q.alias === r.alias) || {}).name || r.alias;
    const st = { recommended: 'sống', filtered: 'lọc', removed: 'xoá', pending: 'chờ' }[r.state] || r.state;
    const key = r.email + '|' + r.alias;
    if (!mapBy.has(r.email)) mapBy.set(r.email, new Map());
    mapBy.get(r.email).set(key, `${name} (${st})`);
  }
  const mapList = a => [...(mapBy.get(a.email)?.values() || [])].join('; ');
  // VIP trước, rồi account đã review, rồi mới đến trạng thái.
  const hits = acc.filter(a => a.pass && (a.state === 'valid' || a.state === 'unconfirmed')).sort((x, y) =>
    ((y.class === 'vip') - (x.class === 'vip')) ||
    (((y.reviewCount || 0) > 0) - ((x.reviewCount || 0) > 0)) ||
    rank(x) - rank(y) ||
    ((y.reviewCount || 0) - (x.reviewCount || 0)) ||
    ((y.stats?.reviews || 0) - (x.stats?.reviews || 0)) ||
    String(x.profileName || x.email).localeCompare(String(y.profileName || y.email)));
  const mapName = a => C.find('queue', q => q.alias === a)?.name || a;
  const orderQ = q => q.status === 'pending' || q.status === 'running' ? 0 : q.status === 'off_peak' ? 1 : q.status === 'waiting' ? 2 : q.status === 'paused' ? 3 : 4;
  const rows = {
    accounts: hits.map(a => [a.email, a.pass || '', a.profileName || a.stats?.name || '', a.class === 'vip' ? 'VIP' : 'Thường',
      a.stats?.reviews ?? '', a.stats?.photos ?? '', a.stats?.friends ?? '', statusText(a), a.reviewCount || 0, mapList(a), sessCell(a)]),
    maps: maps.slice().sort((a, b) => orderQ(a) - orderQ(b) || String(a.name || a.alias).localeCompare(String(b.name || b.alias))).map(q => {
      const need = needOf(q), done = q.done || 0, perDay = perDayOf(q), today = todayCount(q.alias);
      const st = q.status === 'paused' ? 'tạm dừng'
        : q.status === 'done' || done >= need ? 'xong'
        : perDay > 0 && today >= perDay ? 'chờ mai'
        : q.status === 'off_peak' ? 'chờ giờ vàng'
        : done ? 'đang đăng' : 'chờ';
      return [q.url || '', q.name || '', need, done, perDay || '', today, q.priority || '', q.rating || 5, q.autoText ? 'tự động' : JSON.stringify(q.texts || []), st, st === 'xong' ? '' : (q.note || '')];
    }),
    reviews: revs.filter(r => !r.hidden).slice().sort((a, b) => String(b.postedAt || '').localeCompare(String(a.postedAt || ''))).map(r => [mapName(r.alias), r.email || '', r.rating || '', stateText(r.state),
      r.encid ? 'https://www.yelp.com/biz/' + r.alias + '?hrid=' + r.encid : '', r.postedAt ? C.FULL(r.postedAt) : '', r.note || '', r.ip || '']),
  };
  for (const k of Object.keys(rows)) if (tab(k)) await C.clear(c, tab(k), 'A2:L5000');
  const data = Object.entries(rows).filter(([k, v]) => v.length && tab(k)).map(([k, v]) => ({ range: "'" + tab(k) + "'!A2", values: v }));
  if (data.length) await C.putMany(c, data);
  await linkify(c, rows);
  const alive = revs.filter(r => !r.hidden && r.state === 'recommended').length;
  const ready = acc.filter(a => a.state === 'valid' && !(a.reviewCount || 0));
  const needs = N.collect(c);
  const needRows = needs.length
    ? needs.map(x => ['⚠️ CẦN BẠN', x.level === 'high' ? 'gấp' : 'thông tin', x.text + ' → ' + x.ask])
    : [['✅ KHÔNG CẦN GÌ', '', 'Đủ account/proxy/đĩa để chạy.']];
  const dash = [
    ...needRows,
    ['', '', ''],
    ['Tổng dòng tab Tài khoản', hits.length, 'Bằng đúng số dòng trong tab Tài khoản (chỉ account login được).'],
    ['   sẵn sàng', ready.length, 'Đăng nhập được, chưa đăng bài nào — dùng được ngay.'],
    ['      trong đó VIP', ready.filter(a => a.class === 'vip').length, 'Đơn Ưu tiên = VIP sẽ lấy nhóm này trước.'],
    ['   đã đăng bài', acc.filter(a => a.state === 'valid' && (a.reviewCount || 0) > 0).length, 'Đã đăng ít nhất 1 bài; vẫn dùng được cho quán khác.'],
    ['   cần xác nhận email', acc.filter(a => a.state === 'unconfirmed').length, 'Yelp đòi xác nhận email; mở mail xác nhận rồi báo lại.'],
    ['Account chưa check (không hiện ở tab)', acc.filter(a => a.state === 'new').length, 'Chưa login lần nào; tool tự login, chấm hạng rồi mới ghi vào tab Tài khoản.'],
    ['Account lỗi / bị xoá khỏi sheet (không hiện ở tab)', acc.filter(a => ['dead', 'closed', 'removed'].includes(a.state)).length, 'Sai mật khẩu, tài khoản đóng, hoặc bạn đã xoá dòng đó khỏi tab Tài khoản.'],
    ['Đơn đang chờ', qs.filter(q => q.status === 'pending' || q.status === 'running').length, 'Đơn trong tab Đơn còn thiếu bài so với Tổng số bài.'],
    ['Đơn chờ mai', qs.filter(q => q.status === 'waiting').length, 'Đơn đã đủ hạn mức Bài/ngày hôm nay; tool tự đăng tiếp vào lần chạy sau.'],
    ['Đơn chờ giờ vàng', qs.filter(q => q.status === 'off_peak').length, 'Đơn đang ngoài khung giờ cao điểm của Yelp; tool chỉ đăng trong khung đã cấu hình.'],
    ['Đơn tạm dừng', qs.filter(q => q.status === 'paused').length, 'Đơn có chữ tạm dừng ở cột Trạng thái — tool bỏ qua.'],
    ['Bài đang sống', alive, 'Review đang hiển thị trên Yelp (khớp tab Kết quả).'],
    ['Bài bị lọc / xoá', revs.filter(r => !r.hidden && ['filtered', 'removed', 'deleted'].includes(r.state)).length, 'Review bị Yelp ẩn, bị Yelp xoá, hoặc đã xoá theo yêu cầu.'],
    ['Cập nhật lúc', C.FULL(), 'Lần cuối tool ghi sheet.'],
  ];
  if (tab('dashboard')) { await C.clear(c, tab('dashboard'), 'A2:C300'); await C.put(c, tab('dashboard'), 'A2', dash); }
  if (tab('log')) {
    const from = parseInt(C.metaGet('sheet_cursor') || '0', 10) || 0;
    const ev = C.read('events');
    if (ev.length > from) { await C.appendRows(c, tab('log'), ev.slice(from).map(e => [C.FULL(e.ts), e.stage || '', e.status || '', String(e.detail || '').slice(0, 300)])); C.metaSet('sheet_cursor', ev.length); }
  }
}

async function sheetPullAccounts(c) {
  if (!c.spreadsheetId || !c.sheetTabs.accounts) return 0;
  let rows = []; try { rows = await C.values(c, c.sheetTabs.accounts, 'A2:K2000'); } catch (e) { return 0; }
  let n = 0;
  const seen = new Set();
  for (const r of rows) {
    let email = String(r[0] || '').trim(), pass = String(r[1] || '').trim();
    if (!pass && email.includes(':')) { const i = email.indexOf(':'); pass = email.slice(i + 1).trim(); email = email.slice(0, i).trim(); }
    if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) continue;
    seen.add(email);
    const cur = C.find('accounts', x => x.email === email);
    if (/^[•*·]+$/.test(pass) || (!pass && cur)) pass = cur.pass || '';
    if (!cur && !pass) continue;
    const stText = String(r[7] || '').toLowerCase();
    // Chỉ 3 trạng thái; 'sai pass' không tự set dead khi pull (tránh vòng lặp với account unconfirmed).
    const state = /sẵn sàng|đã đánh giá|đã đăng|valid/.test(stText) ? 'valid' : '';
    const cls = /vip/i.test(String(r[3] || '')) ? 'vip' : (/thường|thuong|normal/i.test(String(r[3] || '')) ? 'normal' : '');
    const nums = { reviews: Number(r[4]), photos: Number(r[5]), friends: Number(r[6]) };
    const hasStats = [nums.reviews, nums.photos, nums.friends].every(x => Number.isFinite(x));
    // Cột Phiên: cookie/UA/tz chủ gán hoặc tool đẩy lên; chỉ nhận bản mới hơn bản local.
    let sheetSess = null;
    const rawSess = String(r[10] || '').trim();
    if (rawSess) {
      try {
        const o = JSON.parse(rawSess);
        if (o && Array.isArray(o.ck) && o.ck.length) sheetSess = { savedAt: o.at || '', ip: o.ip || '', tz: o.tz || '', ua: o.ua || '', cookies: o.ck.map(x => ({ name: x[0], value: x[1], domain: x[2] || '.yelp.com' })) };
      } catch (e) {}
    }
    if (!cur) {
      C.upsert('accounts', x => x.email, {
        email, pass, state: state || 'new', class: cls || 'normal', hits: 0, loginCount: 0, reviewCount: 0, sheetSynced: true,
        ...(sheetSess ? { session: sheetSess, cookieAt: sheetSess.savedAt } : {}),
        ...(hasStats ? { stats: { ...nums, name: String(r[2] || ''), avatar: false, elite: false }, profileName: String(r[2] || '') } : {}),
      });
      n++; continue;
    }
    const patch = { ...cur };
    if (sheetSess && (!cur.session || new Date(sheetSess.savedAt || 0) > new Date(cur.session.savedAt || cur.cookieAt || 0))) Object.assign(patch, { session: sheetSess, cookieAt: sheetSess.savedAt });
    if (pass && pass !== cur.pass) Object.assign(patch, { pass, state: 'new', hitAt: '', stats: undefined, class: 'normal' });
    if (state && state !== cur.state) patch.state = state;
    if (cls) patch.class = cls;
    if (hasStats && (!cur.stats || !cur.stats.reviews)) Object.assign(patch, { stats: { ...nums, name: String(r[2] || ''), avatar: false, elite: !!(cur.stats && cur.stats.elite) }, profileName: String(r[2] || '') || cur.profileName });
    if (!patch.sheetSynced) patch.sheetSynced = true;
    if (JSON.stringify(patch) !== JSON.stringify(cur)) { C.upsert('accounts', x => x.email, patch); n++; }
  }
  if (rows.length) {
    let gone = 0;
    for (const a of C.read('accounts')) {
      if (a.sheetSynced && a.state !== 'removed' && a.state !== 'new' && !seen.has(a.email)) {
        C.upsert('accounts', x => x.email, { ...a, state: 'removed', sheetSynced: false });
        gone++;
      }
    }
    if (gone) require('./model').log('accounts', 'sheet_removed', { n: gone });
  }
  if (n) require('./model').log('accounts', 'sheet_pull', { n });
  return n;
}

async function sheetPullReviews(c) {
  if (!c.spreadsheetId || !c.sheetTabs.reviews) return 0;
  let rows = []; try { rows = await C.values(c, c.sheetTabs.reviews, 'A2:H2000'); } catch (e) { return 0; }
  if (!rows.length) return 0;
  const seen = new Set();
  for (const r of rows) { const m = String(r[4] || '').match(/hrid=([A-Za-z0-9_-]{10,})/); if (m) seen.add(m[1]); }
  if (!seen.size) return 0;
  let n = 0;
  for (const r of C.read('reviews')) {
    const hidden = !seen.has(r.encid);
    if (!!r.hidden !== hidden) { C.upsert('reviews', x => x.encid, { ...r, hidden }); n++; }
  }
  if (n) require('./model').log('reviews', 'sheet_sync', { n });
  return n;
}

module.exports = { sheetPush, sheetPullAccounts, sheetPullReviews, linkify };
