#!/usr/bin/env node
'use strict';
// YelpAutoReview CLI. Lệnh: doctor | sheet-init | sheet-pull | sheet-push | account-import |
// check | queue-add | cycle | monitor | delete | report.
const fs = require('fs'), path = require('path'), os = require('os'), { spawn } = require('child_process');
const C = require('../lib/core');
const B = require('../lib/browser');
const G = require('../lib/gen');
const GEO = require('../lib/geo');
const N = require('../lib/notify');

const ROOT = path.join(__dirname, '..');
const CACHE = path.join(ROOT, 'targets.json');
const LOCK = path.join(C.DIR, 'lock');
let COOL_HOURS = 24;

// 4 tab. Chỉ tab "Đơn" là chủ nhập; 3 tab còn lại tool tự ghi.
const HEAD = {
  dashboard: ['Mục', 'Số lượng', 'Ý nghĩa'],
  maps: ['Link map', 'Tên quán', 'Tổng số bài', 'Đã đăng', 'Bài/ngày', 'Hôm nay', 'Ưu tiên', 'Rating', 'Nội dung', 'Trạng thái', 'Ghi chú'],
  reviews: ['Quán', 'Tài khoản', 'Rating', 'Trạng thái', 'Link review', 'Ngày đăng', 'Ghi chú', 'IP'],
  accounts: ['Tài khoản', 'Mật khẩu', 'Tên profile', 'Nhóm', 'Review', 'Ảnh', 'Bạn bè', 'Trạng thái', 'Đã đăng'],
  commands: ['Lệnh', 'Trạng thái', 'Ghi chú'],
};
// Ghi chú (tooltip) cho từng ô header — để không ai phải đoán cột này nghĩa gì.
const NOTES = {
  maps: [
    'Bắt buộc. Dán link Yelp của quán: https://www.yelp.com/biz/<tên-quán>. Mỗi dòng = 1 quán.',
    'Để trống, tool tự điền tên quán.',
    'TỔNG số review muốn có cho quán này. Ghi 3 = cả đời quán này đăng 3 bài rồi dừng. Muốn giới hạn mỗi ngày thì dùng cột Bài/ngày.',
    'Tool tự đếm số bài đã đăng thành công. Không sửa tay.',
    'Số bài tối đa mỗi ngày cho quán này. Trống hoặc 0 = không giới hạn (đăng hết trong lần chạy). Ví dụ 1 = mỗi ngày 1 bài, hết hạn mức thì tool để "chờ mai".',
    'Tool đếm số bài đã đăng hôm nay. Không sửa tay.',
    'VIP = chỉ dùng account VIP. Thường = chỉ dùng account thường. Để trống hoặc gõ sai = dùng cả hai nhóm, VIP trước. Nếu chưa có account đúng nhóm, tool vẫn dùng account khác để không kẹt đơn.',
    'Số sao 1–5, mặc định 5. Áp dụng cho các bài tool tự sinh.',
    'Để trống hoặc "tự động" = DeepSeek tự viết đủ số bài. Muốn tự đưa text: dán JSON dạng [{"text":"...","rating":5}].',
    'Tool tự cập nhật: chờ → đang đăng → xong. Gõ "tạm dừng" để tool bỏ qua (giữ dòng, không đăng). Muốn huỷ hẳn thì xoá cả dòng. Gõ chữ khác không có tác dụng.',
    'Tool tự ghi lý do/kế hoạch. Sửa tay được, không ảnh hưởng đăng bài.',
  ],
  reviews: [
    'Tên quán (lấy từ tab Đơn).',
    'Account đã đăng bài này.',
    'Số sao của bài.',
    'đang sống = review hiển thị; bị lọc = Yelp ẩn; bị xoá = Yelp xoá; đã xoá = tool xoá.',
    'Link mở đúng review trên Yelp.',
    'Thời điểm đăng thật.',
    'Ghi chú của tool.',
    'IP dùng để đăng review (proxy của chunk).',
  ],
  accounts: [
    'Email account Yelp. Thêm dòng mới ở đây (email + mật khẩu) là tool tự dùng; dòng chưa có trạng thái sẽ được login/check khi chạy.',
    'Mật khẩu.',
    'Tên hiển thị trên Yelp.',
    'VIP/Thường theo số review, ảnh, bạn bè.',
    'Số review trên profile.',
    'Số ảnh.',
    'Số bạn bè.',
    'sẵn sàng = login được, chưa đăng bài; đã đăng N bài; cần xác nhận email = Yelp chặn tới khi mở mail. Account sai mật khẩu / đóng / chưa check không hiện ở tab này.',
    'Số bài tool đã đăng bằng account này.',
  ],
  commands: [
    'Chọn 1 lệnh rồi để đó. Lượt cycle kế tiếp (15 phút) sẽ chạy và ghi kết quả sang cột bên cạnh.',
    'Tool ghi kết quả: ok / ? / lỗi.',
    'Thời điểm chạy + giải thích.',
  ],
};

function cfg() {
  const c = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8').replace(/^\uFEFF/, ''));
  const plain = path.join(ROOT, 'config.json'), enc = path.join(ROOT, 'config.enc');
  try {
    if (fs.existsSync(plain)) Object.assign(c, JSON.parse(fs.readFileSync(plain, 'utf8').replace(/^\uFEFF/, '')));
    else if (fs.existsSync(enc)) Object.assign(c, JSON.parse(require('../lib/secure').unprotect(fs.readFileSync(enc)).toString('utf8')));
  } catch (e) { console.error('config lỗi:', e.message); }
  return c;
}
function proxyText() {
  const plain = path.join(ROOT, 'proxies.txt'), enc = path.join(ROOT, 'proxies.enc');
  if (fs.existsSync(plain)) return fs.readFileSync(plain, 'utf8');
  if (fs.existsSync(enc)) return require('../lib/secure').unprotect(fs.readFileSync(enc)).toString('utf8');
  return '';
}
function args(v) {
  const o = { _: [] };
  for (let i = 0; i < v.length; i++) {
    const a = v[i];
    if (a.startsWith('--')) { const k = a.slice(2), n = v[i + 1]; if (n && !n.startsWith('--')) { o[k] = n; i++; } else o[k] = '1'; }
    else o._.push(a);
  }
  return o;
}
const say = (...a) => console.log(...a);
const log = (stage, status, detail) => { C.append('events', { stage, status, detail }); if (process.env.VERBOSE) say(status, stage, detail || ''); };
const hitOf = a => a.hitAt || (a.state === 'valid' ? a.checkedAt : '');
const needOf = q => Number(q.need || 1);
const perDayOf = q => Math.max(0, Number(q.perDay || 0));
const dayKey = t => { const d = new Date(t || Date.now()), p = n => String(n).padStart(2, '0'); return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()); };
const hourInTz = tz => { try { return Number(new Date().toLocaleString('en-US', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' }).slice(0, 2)); } catch (e) { return new Date().getHours(); } };
const peakWindows = c => (Array.isArray(c.options?.peakWindows) && c.options.peakWindows.length ? c.options.peakWindows : [[11, 14], [18, 22]]);
const inPeak = (c, alias) => { if (c.options?.peakOnly === false || c.anytime) return true; const tz = GEO.get(alias)?.tz; const h = hourInTz(tz); return peakWindows(c).some(([a, b]) => h >= a && h < b); };
const peakText = c => peakWindows(c).map(([a, b]) => `${a}–${b}h`).join(', ');
const todayCount = alias => C.read('reviews').filter(r => r.alias === alias && r.postedAt && dayKey(r.postedAt) === dayKey()).length;
const statusText = a => a.state === 'dead' ? 'sai mật khẩu'
  : a.state === 'closed' ? 'tài khoản đóng'
  : a.state === 'unconfirmed' ? 'cần xác nhận email'
  : a.state === 'valid' ? ((a.reviewCount || 0) > 0 ? 'đã đăng ' + a.reviewCount + ' bài' : 'sẵn sàng')
  : 'chưa kiểm tra';
const stateText = s => ({ recommended: 'đang sống', filtered: 'bị lọc', removed: 'bị xoá', deleted: 'đã xoá', pending: 'chờ duyệt' })[s] || s || '';

function lock() {
  try { const p = parseInt(fs.readFileSync(LOCK, 'utf8'), 10); process.kill(p, 0); throw new Error('đang chạy pid ' + p); }
  catch (e) { if (/đang chạy/.test(e.message)) throw e; }
  fs.writeFileSync(LOCK, String(process.pid));
  process.on('exit', () => { try { fs.unlinkSync(LOCK); } catch (e) {} });
}
const proxies = () => {
  let list = []; try { list = C.pairsText(proxyText()); } catch (e) { return []; }
  const h = C.read('proxyHealth'), now = Date.now();
  const key = p => p.host ? p.host + ':' + p.port : p.u;
  const score = p => { const x = h.find(z => z.key === key(p)); return x ? (x.wins || 0) - (x.fails || 0) * 2 : 0; };
  return list.map(p => ({ ...p, key: key(p) }))
    .filter(p => { const x = h.find(z => z.key === p.key); return !(x && x.until > now); })
    .sort((a, b) => score(b) - score(a));
};
function healthMark(px, ok, code) {
  if (!px || !px.key) return;
  const x = C.find('proxyHealth', z => z.key === px.key) || { key: px.key, wins: 0, fails: 0 };
  const next = { ...x, wins: (x.wins || 0) + (ok ? 1 : 0), fails: (x.fails || 0) + (ok ? 0 : 1), lastAt: new Date().toISOString(), lastCode: String(code || '') };
  if (/^(403|407)$/.test(String(code)) || next.fails >= 3) next.until = Date.now() + 3600e3;
  C.upsert('proxyHealth', z => z.key, next);
}
function cache() { try { return JSON.parse(fs.readFileSync(CACHE, 'utf8')); } catch (e) { return {}; } }
async function resolve(px, alias) {
  const c = cache()[alias];
  if (c?.encid) return c;
  const t = await C.resolve(null, alias).catch(() => C.resolve(px, alias));
  const n = cache(); n[alias] = t; n[t.encid] = t; fs.writeFileSync(CACHE, JSON.stringify(n, null, 1));
  return t;
}

// ---------- sheet ----------
const THEME = {
  header: { red: 0.09, green: 0.32, blue: 0.36 },
  band1: { red: 1, green: 1, blue: 1 },
  band2: { red: 0.95, green: 0.97, blue: 0.97 },
  tab: { dashboard: { red: 0.42, green: 0.45, blue: 0.5 }, maps: { red: 0.09, green: 0.32, blue: 0.36 }, reviews: { red: 0.11, green: 0.45, blue: 0.28 }, accounts: { red: 0.16, green: 0.33, blue: 0.6 }, commands: { red: 0.45, green: 0.28, blue: 0.1 } },
};
const WIDTHS = {
  dashboard: [260, 110, 430],
  maps: [250, 180, 110, 95, 95, 95, 105, 70, 90, 120, 220],
  reviews: [190, 240, 70, 110, 250, 140, 190, 150],
  accounts: [240, 150, 150, 80, 70, 60, 70, 150, 80],
  commands: [220, 110, 340],
};
const CENTER = { maps: [2, 3, 4, 5, 7], reviews: [2], accounts: [4, 5, 6, 8] };
// Dropdown cho các cột chọn nhanh: [cột 0-based, danh sách giá trị]
const DROPDOWN = {
  maps: [[4, ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10']], [6, ['VIP', 'Thường']], [7, ['1', '2', '3', '4', '5']], [9, ['tự động', 'chờ', 'đang đăng', 'chờ mai', 'chờ giờ vàng', 'xong', 'tạm dừng']]],
  accounts: [[3, ['VIP', 'Thường']]],
  commands: [[0, ['chạy ngay', 'tạm dừng tất cả', 'chạy lại job lỗi']]],
};
const WRAP = { maps: [10, 8], reviews: [6], accounts: [] };
const COLOR = {
  green: { red: 0.82, green: 0.93, blue: 0.82 }, amber: { red: 1, green: 0.93, blue: 0.75 },
  red: { red: 0.99, green: 0.83, blue: 0.82 }, purple: { red: 0.9, green: 0.85, blue: 0.97 },
  gray: { red: 0.92, green: 0.92, blue: 0.92 }, blue: { red: 0.83, green: 0.9, blue: 0.99 },
};
// Quy tắc tô màu: [cột 0-based, kiểu so khớp, giá trị, màu, in đậm]
const RULES = {
  maps: [[9, 'TEXT_EQ', 'xong', 'green'], [9, 'TEXT_EQ', 'đang đăng', 'amber'], [9, 'TEXT_EQ', 'tạm dừng', 'red'], [9, 'TEXT_EQ', 'chờ mai', 'blue'], [9, 'TEXT_EQ', 'chờ giờ vàng', 'purple'], [9, 'TEXT_EQ', 'chờ', 'gray']],
  reviews: [[3, 'TEXT_EQ', 'đang sống', 'green'], [3, 'TEXT_EQ', 'bị lọc', 'amber'], [3, 'TEXT_EQ', 'bị xoá', 'red'], [3, 'TEXT_EQ', 'đã xoá', 'red'], [3, 'TEXT_EQ', 'chờ duyệt', 'gray']],
  accounts: [[3, 'TEXT_EQ', 'VIP', 'purple', true], [7, 'TEXT_EQ', 'sẵn sàng', 'green', true], [7, 'TEXT_STARTS_WITH', 'đã đăng', 'blue'], [7, 'TEXT_EQ', 'cần xác nhận email', 'amber'], [7, 'TEXT_EQ', 'sai mật khẩu', 'red'], [7, 'TEXT_EQ', 'tài khoản đóng', 'red'], [7, 'TEXT_EQ', 'chưa kiểm tra', 'gray']],
};
async function decorate(c, tabs) {
  const auth = await C.auth(c);
  const meta = await (await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + c.spreadsheetId + '?fields=sheets(properties(sheetId,title),bandedRanges,conditionalFormats)', { headers: { authorization: 'Bearer ' + auth } })).json();
  const req = [];
  for (const [k, t] of tabs) {
    const sh = (meta.sheets || []).find(x => x.properties.title === t); if (!sh) continue;
    const id = sh.properties.sheetId, last = HEAD[k].length;
    for (const b of sh.bandedRanges || []) req.push({ deleteBanding: { bandedRangeId: b.bandedRangeId } });
    (sh.conditionalFormats || []).forEach(() => req.push({ deleteConditionalFormatRule: { sheetId: id, index: 0 } }));
    req.push({ updateSheetProperties: { properties: { sheetId: id, tabColor: THEME.tab[k] || THEME.header, gridProperties: { frozenRowCount: 1 } }, fields: 'tabColor,gridProperties.frozenRowCount' } });
    req.push({ repeatCell: { range: { sheetId: id, startRowIndex: 0, endRowIndex: 1 }, cell: { userEnteredFormat: { backgroundColor: THEME.header, horizontalAlignment: 'CENTER', verticalAlignment: 'MIDDLE', wrapStrategy: 'WRAP', textFormat: { bold: true, fontSize: 10, foregroundColor: { red: 1, green: 1, blue: 1 } } } }, fields: 'userEnteredFormat(backgroundColor,horizontalAlignment,verticalAlignment,wrapStrategy,textFormat)' } });
    req.push({ updateDimensionProperties: { range: { sheetId: id, dimension: 'ROWS', startIndex: 0, endIndex: 1 }, properties: { pixelSize: 40 }, fields: 'pixelSize' } });
    (WIDTHS[k] || []).forEach((w, i) => req.push({ updateDimensionProperties: { range: { sheetId: id, dimension: 'COLUMNS', startIndex: i, endIndex: i + 1 }, properties: { pixelSize: w }, fields: 'pixelSize' } }));
    // Căn giữa cột số, xuống dòng cột ghi chú
    for (const c of (CENTER[k] || [])) req.push({ repeatCell: { range: { sheetId: id, startRowIndex: 1, endRowIndex: 1000, startColumnIndex: c, endColumnIndex: c + 1 }, cell: { userEnteredFormat: { horizontalAlignment: 'CENTER' } }, fields: 'userEnteredFormat.horizontalAlignment' } });
    for (const c of (WRAP[k] || [])) req.push({ repeatCell: { range: { sheetId: id, startRowIndex: 1, endRowIndex: 1000, startColumnIndex: c, endColumnIndex: c + 1 }, cell: { userEnteredFormat: { wrapStrategy: 'WRAP', verticalAlignment: 'TOP' } }, fields: 'userEnteredFormat(wrapStrategy,verticalAlignment)' } });
    req.push({ addBanding: { bandedRange: { range: { sheetId: id, startRowIndex: 1, endRowIndex: 1000, startColumnIndex: 0, endColumnIndex: last }, rowProperties: { firstBandColor: THEME.band1, secondBandColor: THEME.band2 } } } });
    for (const [ci, list] of (DROPDOWN[k] || [])) req.push({ setDataValidation: { range: { sheetId: id, startRowIndex: 1, endRowIndex: 1000, startColumnIndex: ci, endColumnIndex: ci + 1 }, rule: { condition: { type: 'ONE_OF_LIST', values: list.map(v => ({ userEnteredValue: v })) }, showCustomUi: true, strict: false, inputMessage: 'Chọn trong danh sách' } } });
    if (k !== 'dashboard') req.push({ setBasicFilter: { filter: { range: { sheetId: id, startRowIndex: 0, endRowIndex: 1000, startColumnIndex: 0, endColumnIndex: last } } } });
    for (const [ci, type, val, color, bold] of (RULES[k] || [])) req.push({ addConditionalFormatRule: { index: 0, rule: { ranges: [{ sheetId: id, startRowIndex: 1, endRowIndex: 1000, startColumnIndex: ci, endColumnIndex: ci + 1 }], booleanRule: { condition: { type, values: [{ userEnteredValue: val }] }, format: { backgroundColor: COLOR[color], textFormat: { bold: !!bold } } } } } });
  }
  for (let i = 0; i < req.length; i += 60) await C.batch(c, req.slice(i, i + 60)).catch(e => say('decorate lỗi:', e.message));
}
async function sheetInit(c) {
  if (!c.spreadsheetId) throw new Error('thiếu spreadsheetId');
  const tabs = Object.entries(c.sheetTabs).filter(([k, t]) => t && HEAD[k]);
  for (const [k, t] of tabs) await C.ensure(c, t, HEAD[k]);
  for (const [k, t] of tabs) await C.put(c, t, 'A1', [HEAD[k]]).catch(() => {});
  await decorate(c, tabs);
  // Tooltip cho header
  const ids = await C.tabs(c), notes = [];
  for (const [k, t] of tabs) {
    const id = ids.find(x => x.title === t)?.sheetId; if (id == null) continue;
    (NOTES[k] || []).forEach((note, ci) => notes.push({ updateCells: { range: { sheetId: id, startRowIndex: 0, endRowIndex: 1, startColumnIndex: ci, endColumnIndex: ci + 1 }, rows: [{ values: [{ note }] }], fields: 'note' } }));
  }
  if (notes.length) await C.batch(c, notes).catch(() => {});
  if (c.shareEmail) { const t = await C.auth(c).catch(() => ''); if (t) await fetch('https://www.googleapis.com/drive/v3/files/' + c.spreadsheetId + '/permissions?sendNotificationEmail=true', { method: 'POST', headers: { authorization: 'Bearer ' + t, 'content-type': 'application/json' }, body: JSON.stringify({ type: 'user', role: 'writer', emailAddress: c.shareEmail }) }).catch(() => {}); }
  say('sheet ok: https://docs.google.com/spreadsheets/d/' + c.spreadsheetId + '/edit');
}
// Biến cột link thành hyperlink bấm được (Đơn: Link map, Kết quả: Link review).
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
  const t = c.sheetTabs, acc = C.read('accounts'), maps = C.read('queue'), revs = C.read('reviews'), qs = C.read('queue');
  const tab = k => t[k] || null;
  // Tab Tài khoản: chỉ account login được (sẵn sàng / đã đăng / cần xác nhận email). Không ghi sai pass, tài khoản đóng, chưa check.
  const rank = a => { const s = statusText(a); return s === 'sẵn sàng' ? 0 : s.startsWith('đã đăng') ? 1 : 2; };
  const hits = acc.filter(a => a.pass && (a.state === 'valid' || a.state === 'unconfirmed')).sort((x, y) =>
    rank(x) - rank(y) ||
    ((y.class === 'vip') - (x.class === 'vip')) ||
    ((y.reviewCount || 0) - (x.reviewCount || 0)) ||
    ((y.stats?.reviews || 0) - (x.stats?.reviews || 0)) ||
    String(x.profileName || x.email).localeCompare(String(y.profileName || y.email)));
  const mapName = a => C.find('queue', q => q.alias === a)?.name || a;
  const orderQ = q => q.status === 'pending' || q.status === 'running' ? 0 : q.status === 'off_peak' ? 1 : q.status === 'waiting' ? 2 : q.status === 'paused' ? 3 : 4;
  const rows = {
    accounts: hits.map(a => [a.email, '••••••', a.profileName || a.stats?.name || '', a.class === 'vip' ? 'VIP' : 'Thường',
      a.stats?.reviews ?? '', a.stats?.photos ?? '', a.stats?.friends ?? '', statusText(a), a.reviewCount || 0]),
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
    let from = parseInt(C.metaGet('sheet_cursor') || '0', 10) || 0;
    const ev = C.read('events');
    if (ev.length > from) { await C.appendRows(c, tab('log'), ev.slice(from).map(e => [C.FULL(e.ts), e.stage || '', e.status || '', String(e.detail || '').slice(0, 300)])); C.metaSet('sheet_cursor', ev.length); }
  }
}
// Nhập creds Yelp từ tab Tài khoản: dòng nào có email (và pass) thì đưa vào kho local.
// Dòng chưa có trạng thái -> 'new' (chưa check) để cycle tự login, chấm profile rồi ghi lại sheet.
async function sheetPullAccounts(c) {
  if (!c.spreadsheetId || !c.sheetTabs.accounts) return 0;
  let rows = []; try { rows = await C.values(c, c.sheetTabs.accounts, 'A2:I2000'); } catch (e) { return 0; }
  let n = 0;
  const seen = new Set();
  for (const r of rows) {
    let email = String(r[0] || '').trim(), pass = String(r[1] || '').trim();
    if (!pass && email.includes(':')) { const i = email.indexOf(':'); pass = email.slice(i + 1).trim(); email = email.slice(0, i).trim(); }
    if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) continue;
    seen.add(email);
    const cur = C.find('accounts', x => x.email === email);
    // Sheet chỉ hiện mật khẩu dạng ••••••; giá trị che không được ghi đè pass thật.
    if (/^[•*·]+$/.test(pass) || (!pass && cur)) pass = cur.pass || '';
    if (!cur && !pass) continue;
    const stText = String(r[7] || '').toLowerCase();
    const state = /xác nhận/.test(stText) ? 'unconfirmed' : /sẵn sàng|đã đăng|valid/.test(stText) ? 'valid' : '';
    const cls = /vip/i.test(String(r[3] || '')) ? 'vip' : (/th/i.test(String(r[3] || '')) ? 'normal' : '');
    const nums = { reviews: Number(r[4]), photos: Number(r[5]), friends: Number(r[6]) };
    const hasStats = [nums.reviews, nums.photos, nums.friends].every(x => Number.isFinite(x));
    if (!cur) {
      C.upsert('accounts', x => x.email, {
        email, pass, state: state || 'new', class: cls || 'normal', hits: 0, loginCount: 0, reviewCount: 0, sheetSynced: true,
        ...(hasStats ? { stats: { ...nums, name: String(r[2] || ''), avatar: false, elite: false }, profileName: String(r[2] || '') } : {}),
      });
      n++; continue;
    }
    const patch = { ...cur };
    if (pass && pass !== cur.pass) Object.assign(patch, { pass, state: 'new', hitAt: '', stats: undefined, class: 'normal' });
    if (state && state !== cur.state) patch.state = state;
    if (cls) patch.class = cls;
    if (hasStats && (!cur.stats || !cur.stats.reviews)) Object.assign(patch, { stats: { ...nums, name: String(r[2] || ''), avatar: false, elite: !!(cur.stats && cur.stats.elite) }, profileName: String(r[2] || '') || cur.profileName });
    if (!patch.sheetSynced) patch.sheetSynced = true;
    if (JSON.stringify(patch) !== JSON.stringify(cur)) { C.upsert('accounts', x => x.email, patch); n++; }
  }
  // Sheet là chuẩn: account từng nằm trên sheet mà nay bị xoá khỏi sheet thì ẩn khỏi kho dùng.
  // Chỉ áp dụng khi đọc được dữ liệu (rows > 0) để tránh xoá oan khi API lỗi/trả rỗng.
  if (rows.length) {
    let gone = 0;
    for (const a of C.read('accounts')) {
      if (a.sheetSynced && a.state !== 'removed' && a.state !== 'new' && !seen.has(a.email)) {
        C.upsert('accounts', x => x.email, { ...a, state: 'removed', sheetSynced: false });
        gone++;
      }
    }
    if (gone) log('accounts', 'sheet_removed', { n: gone });
  }
  if (n) log('accounts', 'sheet_pull', { n });
  return n;
}
// Sheet là chuẩn cho tab Kết quả: dòng bị xoá trên sheet thì ẩn khỏi local, không đẩy lại.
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
  if (n) log('reviews', 'sheet_sync', { n });
  return n;
}
async function sheetPull(c) {
  if (!c.spreadsheetId) return 0;
  const rows = await C.values(c, c.sheetTabs.maps, 'A2:K2000'), by = new Map();
  for (const r of rows) {
    const [url, name, need, sheetDone, perDay, , priority, rating, texts, status, note] = r;
    const a = (String(url || '').match(/\/biz\/([A-Za-z0-9_-]+)/) || [])[1];
    if (!url || !a) continue;
    let t = [], autoText = true, badJson = false;
    const raw = String(texts || '').trim();
    if (raw && raw !== 'tự động' && /^[[{]/.test(raw)) {
      try { t = JSON.parse(raw); autoText = false; } catch (e) { t = []; badJson = true; }
    }
    t = (Array.isArray(t) ? t : []).map(x => typeof x === 'string' ? { text: x, rating: Number(rating) || 5 } : x).filter(Boolean);
    // Ghi chú rõ ràng cho người dùng thay vì đoán
    const warn = [];
    if (badJson) warn.push('Nội dung JSON không đọc được → tool tự viết');
    if (priority && !/^(vip|thường|thuong|normal)$/i.test(String(priority).trim())) warn.push(`Ưu tiên "${priority}" không hợp lệ (chỉ VIP/Thường/trống) → dùng cả hai nhóm`);
    if (Number(need) <= 0) warn.push('Tổng số bài ≤ 0 → hiểu là 1');
    if (by.has(a)) warn.push('Trùng dòng phía trên → dòng này được dùng');
    const keepNote = String(note || '').trim();
    const pdRaw = String(perDay ?? '').trim();
    const pd = pdRaw === '' ? (C.find('queue', q => q.alias === a)?.perDay ?? Number(c.options?.defaultPerDay || 0)) : Math.max(0, Number(pdRaw) || 0);
    by.set(a, { url, alias: a, name: name || '', need: Math.max(1, Number(need) || 1), done: Math.max(0, Number(sheetDone) || 0), perDay: pd, priority: /^(vip|thường|thuong|normal)$/i.test(String(priority || '').trim()) ? String(priority).trim() : '', rating: Math.min(5, Math.max(1, Number(rating) || Number(c.options?.defaultRating || 5))), texts: t, autoText, status: String(status || '').toLowerCase(), note: [...(keepNote ? [keepNote] : []), ...warn].join(' · ') });
  }
  const keep = new Set(by.keys()), seen = new Set();
  C.write('queue', C.read('queue').filter(q => (keep.has(q.alias) || q.source !== 'sheet') && !seen.has(q.alias) && seen.add(q.alias)));
  for (const [a, r] of by) {
    const cur = C.find('queue', q => q.alias === a);
    const localDone = cur?.done || 0;
    const done = Math.max(localDone, r.done || 0);
    const doneNote = r.done > localDone ? `Đã đăng trên sheet (${r.done}) > máy (${localDone}) → lấy theo sheet` : '';
    const paused = String(r.status).includes(String(c.options?.pauseKeyword || 'tạm dừng').toLowerCase()) || /pause/.test(r.status);
    C.upsert('queue', q => q.id, {
      id: cur ? cur.id : 'm_' + a, source: 'sheet', url: r.url, alias: a, name: r.name || cur?.name || '', need: r.need, priority: r.priority,
      done, perDay: r.perDay, rating: r.rating, texts: r.texts.length ? r.texts : cur?.texts || [], autoText: r.texts.length ? false : (cur ? cur.autoText !== false : true), note: [r.note, doneNote].filter(Boolean).join(' · '),
      status: paused ? 'paused' : done >= r.need ? 'done' : done ? 'running' : 'pending',
    });
  }
  return by.size;
}

// ---------- doctor ----------
async function doctor(c) {
  const out = [], add = (k, ok, v) => out.push([k, ok, v]);
  add('node', +process.versions.node.split('.')[0] >= 22, process.versions.node);
  add('chrome', fs.existsSync(process.env.CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'), 'chrome');
  try { const s = fs.statfsSync(os.tmpdir()); add('disk_gb', s.bavail * s.bsize / 1e9 >= 2, (s.bavail * s.bsize / 1e9).toFixed(1)); } catch (e) {}
  try { const cnt = C.DB.counts() || {}; add('state_db', C.DB.available(), Object.entries(cnt).map(([k, v]) => k + '=' + v).join(' ')); } catch (e) { add('state_db', false, e.message); }
  add('config', fs.existsSync(path.join(ROOT, 'config.json')) || fs.existsSync(path.join(ROOT, 'config.example.json')), fs.existsSync(path.join(ROOT, 'config.json')) ? 'config.json' : 'config.example.json');
  add('credentials', fs.existsSync(c.credentialsPath), c.credentialsPath);
  add('proxies', proxyText().trim().length > 0, fs.existsSync(path.join(ROOT, 'proxies.enc')) && !fs.existsSync(path.join(ROOT, 'proxies.txt')) ? 'proxies.enc' : 'proxies.txt');
  try { const p = proxies(); add('proxy_formats', p.length > 0, p.length + ' proxy (' + [...new Set(p.map(x => x.kind || 'oxylabs'))].join(',') + ')'); } catch (e) { add('proxy_formats', false, e.message); }
  try { const hb = fs.readFileSync(path.join(C.DIR, 'heartbeat'), 'utf8'); const age = (Date.now() - new Date(hb).getTime()) / 60000; add('heartbeat', age < 45, Math.round(age) + ' phút'); } catch (e) { add('heartbeat', false, 'chưa có'); }
  try { const n = fs.readdirSync(path.join(C.DIR, 'backups')).filter(f => /\.db\.enc$/.test(f)).length; add('backups', n > 0, n + ' bản mã hoá'); } catch (e) { add('backups', false, '0'); }
  add('accounts_valid', C.read('accounts').filter(a => a.state === 'valid').length > 0, String(C.read('accounts').filter(a => a.state === 'valid').length));
  add('llm', !!(c.llm && c.llm.apiKey && c.llm.model), c.llm ? c.llm.model : 'thiếu llm');
  try { add('geo_cache', true, Object.keys(JSON.parse(fs.readFileSync(path.join(C.DIR, 'geo.json'), 'utf8'))).length + ' map'); } catch (e) { add('geo_cache', true, '0 map'); }
  if (c.spreadsheetId) { try { const names = (await C.tabs(c)).map(x => x.title); const miss = Object.entries(c.sheetTabs).filter(([k, t]) => t && HEAD[k] && !names.includes(t)).map(([, t]) => t); add('sheet', !miss.length, miss.length ? 'thiếu tab: ' + miss.join(',') : c.spreadsheetId); } catch (e) { add('sheet', false, e.message); } }
  out.forEach(r => say((r[1] ? 'OK' : 'FAIL').padEnd(5), r[0].padEnd(15), r[2]));
  if (out.some(r => !r[1] && ['node', 'chrome', 'credentials', 'sheet'].includes(r[0]))) process.exitCode = 1;
}

// ---------- accounts ----------
function cleanTemp() {
  // Chrome để lại profile 30-80 MB mỗi chunk; đầy đĩa làm hydrate stall, trông y như bị block.
  try { for (const d of fs.readdirSync(os.tmpdir())) if (/^(yar\d|cdp-|cy\d)/.test(d)) fs.rmSync(path.join(os.tmpdir(), d), { recursive: true, force: true }); } catch (e) {}
  try { const st = fs.statfsSync('C:'); say('disk', (st.bavail * st.bsize / 1e9).toFixed(2), 'GB'); } catch (e) {}
}
// Dọn rác định kỳ: log phình, cache Chrome phình, backup DB 1 bản/ngày (giữ 7).
function maintain() {
  const out = [];
  try {
    const lf = path.join(C.DIR, 'task.log');
    if (fs.existsSync(lf) && fs.statSync(lf).size > 5e6) { const b = fs.readFileSync(lf); fs.writeFileSync(lf, b.subarray(b.length - 1e6)); out.push('log'); }
  } catch (e) {}
  try {
    const cd = path.join(C.DIR, 'cache');
    if (fs.existsSync(cd)) {
      let sz = 0;
      const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else { try { sz += fs.statSync(p).size; } catch (e2) {} } } };
      walk(cd);
      if (sz > 4e8) { fs.rmSync(cd, { recursive: true, force: true }); out.push('cache ' + Math.round(sz / 1e6) + 'MB'); }
    }
  } catch (e) {}
  try {
    const V = require('../lib/vault');
    const bk = path.join(C.DIR, 'backups');
    fs.mkdirSync(bk, { recursive: true });
    // Chuyển backup plaintext cũ sang .enc rồi xoá bản rõ.
    for (const f of fs.readdirSync(bk).filter(x => /^state-\d{8}\.db$/.test(x))) {
      const p = path.join(bk, f);
      fs.writeFileSync(p + '.enc', V.encrypt(fs.readFileSync(p)));
      fs.unlinkSync(p);
    }
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const enc = path.join(bk, 'state-' + day + '.db.enc');
    if (!fs.existsSync(enc)) {
      const tmp = path.join(bk, '.tmp-' + day + '.db');
      if (C.backup(tmp)) { fs.writeFileSync(enc, V.encrypt(fs.readFileSync(tmp))); fs.unlinkSync(tmp); }
      else { try { fs.unlinkSync(tmp); } catch (e) {} }
    }
    const old = fs.readdirSync(bk).filter(f => /^state-\d{8}\.db\.enc$/.test(f)).sort();
    while (old.length > 7) { try { fs.unlinkSync(path.join(bk, old.shift())); } catch (e) {} }
    out.push('db');
  } catch (e) {}
  try { fs.writeFileSync(path.join(C.DIR, 'heartbeat'), new Date().toISOString()); } catch (e) {}
  try {
    const day = new Date().toISOString().slice(0, 10);
    if (new Date().getDay() === 1 && C.metaGet('last_integrity') !== day) {
      C.metaSet('last_integrity', day);
      const ok = C.integrityOk();
      log('db', 'integrity', { ok });
      if (ok === false) out.push('integrity FAIL');
    }
  } catch (e) {}
  // Evidence check cũ (mỗi lần 1 thư mục, chứa credential): giữ 10 lần gần nhất.
  try {
    const rd = path.join(ROOT, 'runs');
    if (fs.existsSync(rd)) {
      const ds = fs.readdirSync(rd, { withFileTypes: true }).filter(e => e.isDirectory() && /^check-/.test(e.name))
        .map(e => ({ n: e.name, t: fs.statSync(path.join(rd, e.name)).mtimeMs })).sort((a, b) => b.t - a.t);
      const drop = ds.slice(10);
      for (const d of drop) fs.rmSync(path.join(rd, d.n), { recursive: true, force: true });
      if (drop.length) out.push('runs ' + drop.length);
    }
  } catch (e) {}
  if (out.length) say('maint', out.join(' '));
}
function importAccounts(f) {
  let n = 0;
  for (const a of C.accounts(f)) { const cur = C.find('accounts', x => x.email === a.email); if (cur) { if (cur.pass !== a.pass) C.upsert('accounts', x => x.email, { ...cur, pass: a.pass, state: 'new' }); continue; } C.upsert('accounts', x => x.email, { email: a.email, pass: a.pass, state: 'new', hits: 0, loginCount: 0, reviewCount: 0 }); n++; }
  return n;
}
function ingestInbox() {
  const dir = path.join(ROOT, 'inbox');
  if (!fs.existsSync(dir)) return 0;
  let n = 0;
  for (const f of fs.readdirSync(dir).filter(x => /\.txt$/i.test(x))) {
    const p = path.join(dir, f);
    try {
      n += importAccounts(p);
      fs.mkdirSync(path.join(dir, 'done'), { recursive: true });
      fs.renameSync(p, path.join(dir, 'done', Date.now() + '-' + f));
    } catch (e) { log('accounts', 'inbox_fail', { f, err: e.message }); }
  }
  if (n) say('inbox', n);
  return n;
}
async function runCheck(c, f, take, workers, recheck) {
  const dir = path.join(ROOT, 'runs', 'check-' + Date.now()), src = path.join(dir, 'in.txt');
  fs.mkdirSync(dir, { recursive: true });
  const rows = C.accounts(f).filter(x => { const a = C.find('accounts', z => z.email === x.email); return !a || a.state !== 'valid' || recheck; }).slice(0, take);
  fs.writeFileSync(src, rows.map(a => a.email + ':' + a.pass).join('\n') + '\n');
  log('check', 'start', { n: rows.length, take });
  const px = proxies();
  if (!px.length) throw new Error('proxies.txt rỗng hoặc không đọc được');
  const lines = fs.readFileSync(src, 'utf8').split(/\r?\n/).filter(Boolean);
  // Chia list theo số worker (tối đa 250/row-chunk) để 2 lane chạy song song thay vì 1 chunk to.
  const size = Math.max(25, Math.min(250, Math.ceil(lines.length / Math.max(1, workers))));
  const chunks = []; for (let i = 0; i < lines.length; i += size) chunks.push(lines.slice(i, i + size));
  let pi = 0, valid = 0, bad = 0;
  const dead = new Set();
  const pickPx = () => { for (let k = 0; k < px.length * 3; k++) { const i = pi++ % px.length; if (!dead.has(i)) return { p: px[i], i }; } return null; };
  const seenEmails = new Set();
  const handle = (out, final) => {
    const links = [];
    if (!fs.existsSync(out)) return links;
    for (const l of fs.readFileSync(out, 'utf8').split(/\r?\n/).filter(Boolean)) {
      let o; try { o = JSON.parse(l); } catch (e) { continue; }
      if (!o.email) { if (o.event === 'abort' && /dd|hydrate|lanes/.test(String(o.why || ''))) log('check', 'exit_bad', { why: o.why }); continue; }
      seenEmails.add(o.email);
      const a = C.find('accounts', x => x.email === o.email); if (!a) continue;
      if (o.success && (o.zssLen >= 20 || o.profileStatus === 200)) {
        valid++;
        const stats = { reviews: o.reviews || 0, photos: o.photos || 0, friends: o.friends || 0, avatar: !!o.avatar, name: o.name || '', elite: !!o.elite };
        const cls = C.classOf(stats);
        C.upsert('accounts', x => x.email, { ...a, pass: o.pass, state: 'valid', class: cls, profileName: stats.name || a.profileName || '', stats, hitAt: new Date().toISOString(), hits: (a.hits || 0) + 1 });
      }
      else if (o.closed) { bad++; C.upsert('accounts', x => x.email, { ...a, state: 'closed' }); }
      else if (/or password you ent/.test(o.body || '')) { bad++; C.upsert('accounts', x => x.email, { ...a, state: 'dead' }); }
      else if (o.link) {
        // Magic link là IP-level (exit bẩn), không phải verdict account. Chỉ kết luận
        // 'cần xác nhận email' khi link lặp lại trên exit khác; account valid giữ nguyên.
        if (final) C.upsert('accounts', x => x.email, { ...a, state: a.state === 'valid' ? 'valid' : 'unconfirmed', note: 'Yelp đòi xác nhận email trên 2 exit khác nhau' });
        links.push(o.email + ':' + o.pass);
      }
    }
    return links;
  };
  const batch = async (ch, at, final) => {
    const slot = pickPx(); if (!slot) throw new Error('pool chết: toàn bộ proxy 407/403');
    const p = slot.p;
    const sess = C.session(p), list = path.join(dir, 'c' + Math.random().toString(36).slice(2, 6) + '.txt'), out = list + '.jsonl';
    fs.writeFileSync(list, ch.join('\n') + '\n');
    const g = await C.gate(sess); healthMark(p, g.ok, g.code); if (!g.ok) { log('check', 'gate_fail', g.code); if (/40[37]|429/.test(String(g.err || '') + String(g.code))) dead.add(slot.i); return null; }
    const env = { ...process.env, LIST: list, OUT: out, PU_BASE: p.u, PW: p.p, BID: String(at), BUDGET: '250', TZID: process.env.TZID || 'America/Chicago', LOCALE: process.env.LOCALE || 'en-US' };
    await new Promise(r => spawn(process.execPath, [path.join(__dirname, 'batch-fast.js')], { env, stdio: 'inherit' }).on('exit', r));
    if (!fs.existsSync(out)) { log('check', 'no_out', { list }); return null; }
    return handle(out, !!final);
  };
  const one = async ch => {
    for (let at = 0; at < 3; at++) { const r = await batch(ch, at); if (r) return r; }
    log('check', 'gate_drop', ch.length);
    return [];
  };
  const res = await Promise.all(Array.from({ length: Math.min(workers, chunks.length) }, async () => { const out = []; while (chunks.length) out.push(...await one(chunks.shift())); return out; }));
  // magic link -> đổi IP login lại 1 lần
  const retry = res.flat();
  if (retry.length) {
    log('check', 'link_retry', { n: retry.length });
    for (let i = 0; i < retry.length; i += 250) {
      const ch = retry.slice(i, i + 250);
      for (let at = 0; at < 2; at++) { const r = await batch(ch, 3 + at, true); if (r) break; }
    }
  }
  // Vòng bù: row không có record nào (route noise / chunk chết / gate fail) không được bỏ.
  // Chạy lại tối đa 2 lượt trên IP mới; còn lại ghi nhận là unresolved, không giả vờ có verdict.
  const inputEmails = lines.map(x => x.split(':')[0]);
  let missing = inputEmails.filter(e => !seenEmails.has(e));
  for (let pass = 1; pass <= 2 && missing.length; pass++) {
    log('check', 'missed_retry', { n: missing.length, pass });
    const ch = missing.map(e => { const a = C.find('accounts', z => z.email === e); return a ? e + ':' + a.pass : ''; }).filter(Boolean);
    if (!ch.length) break;
    for (let i = 0; i < ch.length; i += 250) {
      const part = ch.slice(i, i + 250);
      for (let at = 0; at < 2; at++) { const r = await batch(part, 5 + at); if (r) break; }
    }
    missing = missing.filter(e => !seenEmails.has(e));
  }
  if (missing.length) {
    log('check', 'unresolved', { n: missing.length, emails: missing.slice(0, 20) });
    for (const e of missing) { const a = C.find('accounts', x => x.email === e); if (a) C.upsert('accounts', x => x.email, { ...a, note: 'chưa có verdict (route noise/chunk chết) — chạy check lại' }); }
  }
  C.append('checkruns', { dir, valid, bad });
  try { fs.writeFileSync(path.join(ROOT, 'hits.txt'), C.read('accounts').filter(a => a.state === 'valid').map(a => a.email + ':' + a.pass).join('\n') + '\n'); } catch (e) {}
  await sheetPush(c).catch(() => {});
  return { valid, bad, dir };
}

// ---------- map / plan ----------
function addMap(url, alias, texts, rating, need) {
  const id = 'm_' + (alias || Date.now().toString(36)), cur = C.find('queue', q => q.id === id);
  C.upsert('queue', q => q.id, { id, source: cur?.source || 'cli', url, alias, name: cur?.name || '', need: Math.max(need, cur?.need || 0), done: cur?.done || 0, rating, texts, status: 'pending', createdAt: new Date().toISOString() });
  return id;
}
function freeAccounts(alias) {
  const used = new Set([
    ...C.read('reviews').filter(r => r.alias === alias && r.state !== 'deleted').map(r => r.email),
    ...C.read('jobs').filter(j => j.alias === alias && ['done', 'already', 'queued'].includes(j.status)).map(j => j.email),
  ]);
  // Cooldown 24h/account + nghỉ account đã bị lọc/xoá 2 lần trong 30 ngày.
  const now = Date.now(), coolCut = now - COOL_HOURS * 3600e3, badCut = now - 30 * 864e5;
  const recent = new Set(C.read('accounts').filter(a => a.lastReviewAt && new Date(a.lastReviewAt).getTime() > coolCut).map(a => a.email));
  const badN = {};
  for (const r of C.read('reviews')) if (['filtered', 'removed', 'deleted'].includes(r.state) && r.postedAt && new Date(r.postedAt).getTime() > badCut) badN[r.email] = (badN[r.email] || 0) + 1;
  const pool = C.read('accounts').filter(a => a.pass && !used.has(a.email) && !recent.has(a.email) && (badN[a.email] || 0) < 2);
  // valid trước; hết thì lấy 'new' (chưa từng login) — login + chấm profile + review trong cùng 1 session.
  const valid = pool.filter(a => a.state === 'valid');
  const fresh = pool.filter(a => a.state === 'new');
  return [...valid, ...fresh];
}
async function prefetchTexts(c) {
  const px = proxies()[0];
  const minChars = Number(c.options?.minTextChars || 20);
  const pend = C.read('queue').filter(q => ['pending', 'running', 'no_account', 'need_texts'].includes(q.status));
  await Promise.allSettled(pend.map(async q => {
    const left = Math.max(0, needOf(q) - (q.done || 0));
    if (!left) return;
    if (!freeAccounts(q.alias).length) return;
    const used = new Set(C.read('jobs').filter(j => j.alias === q.alias && j.status !== 'failed').map(j => j.text));
    const avail = (q.texts || []).map(x => typeof x === 'string' ? { text: x, rating: q.rating || 5 } : x).filter(x => x && String(x.text || '').trim().length >= minChars && !used.has(x.text));
    if (avail.length >= left) return;
    let name = q.name;
    if (!name) { try { name = (await resolve(px, q.alias)).name; } catch (e) {} }
    try {
      const got = await G.generate(c, { name, alias: q.alias, rating: q.rating || 5, need: Math.min(5, left - avail.length), avoid: [...used, ...avail.map(x => x.text)] });
      const add = got.map(x => ({ text: x, rating: q.rating || 5 }));
      C.upsert('queue', x => x.id, { ...q, texts: [...(q.texts || []), ...add], autoText: true, updatedAt: new Date().toISOString() });
    } catch (e) { log('gen', 'error', { alias: q.alias, err: e.message.slice(0, 120) }); }
  }));
}

async function plan(c) {
  const jobs = [], px = proxies()[0];
  const minChars = Number(c.options?.minTextChars || 20);
  const pend = C.read('queue').filter(q => ['pending', 'running', 'no_account', 'waiting'].includes(q.status));
  const aliases = new Set(pend.map(q => q.alias));
  // Đơn đã đủ hạn mức hôm nay thì không nhận thêm job, kể cả job đang chờ sẵn.
  const overQuota = new Set(pend.filter(q => perDayOf(q) > 0 && todayCount(q.alias) >= perDayOf(q)).map(q => q.alias));
  for (const j of C.read('jobs')) if (j.status === 'queued' && aliases.has(j.alias) && !overQuota.has(j.alias)) jobs.push({ jobId: j.jobId, alias: j.alias, biz: j.biz, email: j.email, pass: j.pass, rating: j.rating, text: j.text });
  const runUsed = new Set(); // 1 account không đăng 2 map trong cùng 1 lượt chạy
  for (const q of pend) {
    if (overQuota.has(q.alias)) { C.upsert('queue', x => x.id, { ...q, status: 'waiting', note: `đã đủ ${perDayOf(q)} bài hôm nay, mai đăng tiếp` }); continue; }
    if (!inPeak(c, q.alias)) { C.upsert('queue', x => x.id, { ...q, status: 'off_peak', note: `ngoài giờ cao điểm — chỉ đăng trong ${peakText(c)} giờ quán` }); continue; }
    const queued = jobs.filter(j => j.alias === q.alias).length;
    const remaining = Math.max(0, needOf(q) - (q.done || 0) - queued);
    if (!remaining) { C.upsert('queue', q => q.id, { ...q, status: (q.done || 0) >= needOf(q) ? 'done' : 'running', note: '' }); continue; }
    // Hạn mức mỗi ngày: perDay = 0/trống là không giới hạn.
    const perDay = perDayOf(q), today = todayCount(q.alias);
    const quotaLeft = perDay > 0 ? Math.max(0, perDay - today) : remaining;
    if (!quotaLeft) { C.upsert('queue', q => q.id, { ...q, status: 'waiting', note: `đã đủ ${perDay} bài hôm nay, mai đăng tiếp (còn ${remaining} bài)` }); continue; }
    const left = Math.min(remaining, quotaLeft);
    let t; try { t = await resolve(px, q.alias); } catch (e) { C.upsert('queue', q => q.id, { ...q, status: 'failed', note: e.message.slice(0, 180) }); continue; }
    if (!GEO.get(q.alias)) await GEO.ensure(q.alias, px).catch(() => null);
    const pr = String(q.priority || '').trim();
    const wantVip = /^vip$/i.test(pr);
    // Chế độ mặc định (Ưu tiên trống hoặc "Thường"): KHÔNG dùng account VIP. Chỉ đơn ghi VIP mới lấy VIP.
    // Account 'new' (chưa check) vẫn được chọn để login -> chấm profile -> ghi lại sheet.
    const poolAll = freeAccounts(q.alias).filter(a => !runUsed.has(a.email));
    const knownFit = poolAll.filter(a => a.state === 'valid' && (wantVip ? a.class === 'vip' : a.class !== 'vip'));
    const fresh = poolAll.filter(a => a.state === 'new');
    let pool = knownFit.concat(fresh);
    // Xếp gọn: account sẵn sàng trước, dùng ít lần trước, profile nhiều review trước, rồi theo tên.
    pool.sort((a, b) =>
      ((a.state === 'valid' ? 0 : 1) - (b.state === 'valid' ? 0 : 1)) ||
      ((a.reviewCount || 0) - (b.reviewCount || 0)) ||
      ((b.stats?.reviews || 0) - (a.stats?.reviews || 0)) ||
      String(a.email).localeCompare(String(b.email)));
    if (!pool.length) { C.upsert('queue', q => q.id, { ...q, status: 'no_account', note: `cần ${left} account ${wantVip ? 'VIP' : 'thường'} chưa review map này` }); continue; }
    const usedTexts = new Set(C.read('jobs').filter(j => j.alias === q.alias && j.status !== 'failed').map(j => j.text));
    const rawTexts = (q.texts || []).map(x => typeof x === 'string' ? { text: x, rating: q.rating || 5 } : x);
    let avail = rawTexts.filter(x => x && String(x.text || '').trim().length >= minChars && !usedTexts.has(x.text));
    let genErr = '';
    if (avail.length < left && !c.noGen) {
      for (let tries = 0; tries < 4 && avail.length < left; tries++) {
        try {
          const got = await G.generate(c, { name: q.name || t.name, alias: q.alias, rating: q.rating || 5, need: Math.min(5, left - avail.length), avoid: [...usedTexts, ...avail.map(x => x.text)] });
          const add = got.map(x => ({ text: x, rating: q.rating || 5 }));
          q.texts = [...(q.texts || []), ...add];
          C.upsert('queue', x => x.id, { ...q, texts: q.texts, autoText: true, updatedAt: new Date().toISOString() });
          avail = avail.concat(add);
        } catch (e) {
          genErr = 'gen lỗi: ' + e.message.slice(0, 120);
          break;
        }
      }
    }
    const texts = avail.slice(0, left);
    if (!texts.length) { C.upsert('queue', q => q.id, { ...q, status: 'need_texts', note: genErr || 'thiếu nội dung (LLM tắt)' }); continue; }
    const cap = Number(c.options?.maxJobsPerOrder ?? 1);
    const room = cap > 0 ? Math.max(0, cap - queued) : Infinity;
    const n = Math.min(left, pool.length, texts.length, room);
    if (!pool.length) { C.upsert('queue', q => q.id, { ...q, status: 'no_account', note: `cần ${left} account ${wantVip ? 'VIP' : 'thường'} chưa review map này` }); continue; }
    const short = n < left ? `còn ${left - n} bài cho lượt sau` : '';
    for (let i = 0; i < n; i++) {
      const a = pool[i], tx = texts[i], jobId = C.uid('j');
      runUsed.add(a.email);
      C.upsert('jobs', x => x.jobId, { jobId, queueId: q.id, alias: q.alias, biz: t.encid, email: a.email, pass: a.pass, rating: tx.rating || q.rating || 5, text: tx.text, status: 'queued', attempts: 0, createdAt: new Date().toISOString() });
      jobs.push({ jobId, alias: q.alias, biz: t.encid, email: a.email, pass: a.pass, rating: tx.rating || q.rating || 5, text: tx.text });
    }
    C.upsert('queue', q => q.id, { ...q, status: 'running', note: short || q.note || '', name: q.name || t.name, encid: t.encid, updatedAt: new Date().toISOString() });
  }
  return jobs;
}
function apply(r) {
  const j = C.find('jobs', x => x.jobId === r.jobId); if (!j) return;
  const retryable = ['retry', 'login_fail', 'block'].includes(r.ev);
  const attempts = (j.attempts || 0) + (retryable ? 1 : 0);
  let status;
  if (r.ev === 'created') status = 'done';
  else if (r.ev === 'needs_email') status = 'needs_email';
  else if (r.ev === 'already') status = 'already';
  else if (r.ev === 'create_error') status = 'failed';
  else if (r.ev === 'noise') status = 'queued';
  else status = attempts >= 3 ? 'failed' : 'queued';
  if (r.ev === 'login_fail' && r.state === 'badpass') status = 'failed';
  const note = (attempts > 1 ? '#' + attempts + ' ' : '') + (r.note || '');
  C.upsert('jobs', x => x.jobId, { ...j, status, attempts, encid: r.encid || null, code: r.code || null, note: note.slice(0, 260), finishedAt: new Date().toISOString() });
  say('job', (r.alias || '').slice(0, 30), r.email, '->', status, r.encid || r.code || (r.note || '').slice(0, 20));
  const a = C.find('accounts', x => x.email === r.email);
  if (a) {
    const repeated = (j.attempts || 0) >= 1;
    const st0 = r.ev === 'needs_email' ? (repeated ? 'unconfirmed' : null) : r.ev === 'login_fail' && r.state === 'badpass' ? 'dead' : null;
    const st = st0 || (r.prof && r.prof.s === 200 ? 'valid' : a.state);
    const patch = { ...a, state: st, loginCount: (a.loginCount || 0) + 1, lastLoginAt: new Date().toISOString(), lastIp: r.ip || a.lastIp, lastMap: r.alias || a.lastMap, lastMapName: C.find('queue', q => q.alias === r.alias)?.name || a.lastMapName, lastReviewAt: r.ev === 'created' ? new Date().toISOString() : a.lastReviewAt, reviewCount: (a.reviewCount || 0) + (r.ev === 'created' ? 1 : 0) };
    if (r.prof && r.prof.s === 200) {
      const stats = { reviews: r.prof.reviews || 0, photos: r.prof.photos || 0, friends: r.prof.friends || 0, avatar: !!r.prof.avatar, name: r.prof.name || '', elite: !!r.prof.elite };
      const cls = C.classOf(stats);
      Object.assign(patch, { stats, class: cls, profileName: stats.name || a.profileName || '', hits: (a.hits || 0) + 1, hitAt: new Date().toISOString() });
    }
    C.upsert('accounts', x => x.email, patch);
  }
  if (r.encid) C.upsert('reviews', x => x.encid, { encid: r.encid, alias: r.alias, email: r.email, rating: r.rating, text: r.text, state: 'pending', ip: r.ip || null, postedAt: new Date().toISOString() });
  // Review có sẵn trên Yelp (recommended) thì tính luôn vào đơn, không đăng thêm.
  if (r.counted && r.encid) {
    const cur = C.find('reviews', x => x.encid === r.encid);
    if (!cur || cur.state !== 'recommended') C.upsert('reviews', x => x.encid, { encid: r.encid, alias: r.alias, email: r.email, rating: r.rating || 5, text: cur?.text || '', state: 'recommended', ip: r.ip || null, postedAt: cur?.postedAt || new Date().toISOString(), note: 'review có sẵn' });
    const q0 = C.find('queue', x => x.alias === r.alias);
    if (q0) { const done = (q0.done || 0) + 1; C.upsert('queue', x => x.id, { ...q0, done, status: done >= needOf(q0) ? 'done' : 'running', updatedAt: new Date().toISOString() }); }
  }
  const q = C.find('queue', x => x.alias === r.alias);
  if (q && r.ev === 'created') {
    const done = (q.done || 0) + 1;
    C.upsert('queue', x => x.id, { ...q, done, status: done >= needOf(q) ? 'done' : 'running', updatedAt: new Date().toISOString() });
  }
  log('post', r.ev, { email: r.email, alias: r.alias, encid: r.encid, code: r.code });
}
function perIpNow(c) {
  const base = Math.max(1, Number(c.perIp || 2));
  const cut = Date.now() - 7 * 864e5;
  const rev = C.read('reviews').filter(r => r.postedAt && new Date(r.postedAt).getTime() > cut);
  if (rev.length < 8) return base;
  const bad = rev.filter(r => ['filtered', 'removed', 'deleted'].includes(r.state)).length;
  const rate = bad / rev.length;
  return rate > 0.15 ? 2 : rate < 0.08 ? Math.min(3, base + 1) : base;
}
async function runJobs(c, jobs, mock) {
  if (mock) { for (const j of jobs) { await C.sleep(80); apply({ ...j, ev: 'created', encid: Buffer.from(j.jobId + Date.now()).toString('base64url').slice(0, 22), ip: 'mock' }); } return; }
  const px = proxies(); if (!px.length) throw new Error('proxies.txt rỗng');
  const chunks = [], last = new Map();
  for (const j of jobs) {
    let cur = last.get(j.alias);
    if (!cur || cur.length >= perIpNow(c)) { cur = []; chunks.push(cur); last.set(j.alias, cur); }
    cur.push(j);
  }
  const n = Math.max(1, Math.min(autoWorkers(c), chunks.length));
  // Pool health-gate (pool.ps1): mỗi chunk lấy session mới, gate trước khi mở Chrome.
  // 407 = hết quota account, 403/429 = IP cháy -> bỏ account đó cho cả lần chạy.
  const dead = new Set();
  let pi = 0, fails = 0, bid = 0;
  const pick = () => { for (let k = 0; k < px.length * 3; k++) { const i = pi++ % px.length; if (!dead.has(i)) return { p: px[i], i }; } return null; };
  const ctx = { durability: c.durability, rec: (e, d) => { if (e !== 'gate') log('post', e, d); } };
  const one = async () => {
    while (chunks.length && fails < 9) {
      let pend = chunks.shift(), got = [];
      let lastWhy = '';
      for (let at = 0; at < 3 && pend.length; at++) {
        const slot = pick(); if (!slot) { log('post', 'pool_dead', {}); break; }
        // Gate đúng session sẽ dùng (kèm city), rồi chunk khỏi gate lại.
        const geo = GEO.get(pend[0].alias);
        const city = geo && !geo.cityFail ? GEO.slug(geo.city) : '';
        const pxS = C.session(slot.p, 1800, city);
        const g = await C.gate(pxS, city ? 10000 : 20000);
        healthMark(slot.p, g.ok, g.code);
        if (!g.ok) {
          log('post', 'pool_skip', { code: g.code, err: g.err });
          if (/40[37]|429/.test(String(g.err || '') + String(g.code))) dead.add(slot.i);
          fails++; continue;
        }
        // Đổi IP = relaunch Chrome, không xoay upstream trong browser đang sống (pitfall #20).
        const sess = await B.open(null, ++bid, { cacheDir: path.join(C.DIR, 'cache', 'w' + (bid % 2)) });
        if (!sess) { log('post', 'chrome_fail', bid); fails++; continue; }
        try {
          const r = await B.chunk({ ...ctx, sess }, pend, slot.p, Date.now() % 100000, { px: pxS, skipGate: true }).catch(e => ({ ok: false, out: [], why: e.message }));
          got.push(...r.out);
          pend = pend.filter(j => !got.some(x => x.jobId === j.jobId));
          if (!r.ok) { fails++; lastWhy = r.why; log('post', 'chunk_fail', r.why); if (r.why === 'block') { dead.add(slot.i); healthMark(slot.p, false, '403'); } } else { fails = 0; lastWhy = ''; healthMark(slot.p, true, '200'); }
        } finally { sess.close(); }
        await C.sleep(1200);
      }
      got.forEach(apply);
    }
  };
  await Promise.all(Array.from({ length: n }, one));
}
async function verifyList(list, mock) {
  const px = proxies();
  for (const [alias, enc] of Object.entries(list.reduce((m, r) => ((m[r.alias] = m[r.alias] || []).push(r.encid), m), {}))) {
    try {
      const v = mock ? enc.map(e => ({ encid: e, state: 'recommended' })) : await C.verify(null, alias, enc).catch(() => C.verify(px[0], alias, enc));
      for (const x of v) { const r = C.find('reviews', y => y.encid === x.encid); if (r) C.upsert('reviews', y => y.encid, { ...r, state: x.state, verifiedAt: new Date().toISOString(), link: 'https://www.yelp.com/biz/' + alias + '?hrid=' + x.encid }); }
    } catch (e) { log('verify', 'error', e.message); }
  }
}
function autoWorkers(c) {
  if (process.env.WORKERS) return +process.env.WORKERS;
  const free = os.freemem() / 1e6;
  return Math.max(1, Math.min(c.workers || 4, Math.floor(free / 1200)));
}

// ---------- cycle ----------
// Tab Lệnh: chủ chọn 1 lệnh, cycle kế tiếp chạy rồi ghi kết quả.
async function runCommands(c) {
  const t = c.sheetTabs?.commands;
  if (!t) return false;
  let rows = []; try { rows = await C.values(c, t, 'A2:C20'); } catch (e) { return false; }
  let anytime = false;
  for (let i = 0; i < rows.length; i++) {
    const cmd = String(rows[i][0] || '').trim().toLowerCase();
    if (!cmd) continue;
    let st = 'ok', note = '';
    try {
      if (/chạy ngay|chay ngay|^run$/.test(cmd)) { anytime = true; note = 'lượt này bỏ qua khung giờ vàng'; }
      else if (/tạm dừng tất cả|tam dung tat ca|pause all/.test(cmd)) {
        let n = 0;
        for (const q of C.read('queue')) if (!['done', 'paused'].includes(q.status)) { C.upsert('queue', x => x.id, { ...q, status: 'paused', note: 'tạm dừng từ tab Lệnh' }); n++; }
        note = 'đã tạm dừng ' + n + ' đơn';
      } else if (/chạy lại job lỗi|chay lai job loi|retry/.test(cmd)) {
        let n = 0;
        for (const j of C.read('jobs')) if (j.status === 'failed' && Date.now() - new Date(j.finishedAt || 0).getTime() < 7 * 864e5) { C.upsert('jobs', x => x.jobId, { ...j, status: 'queued', attempts: 0, note: '' }); n++; }
        note = 'đã đưa ' + n + ' job lỗi về hàng đợi';
      } else { st = '?'; note = 'không hiểu lệnh'; }
    } catch (e) { st = 'lỗi'; note = e.message.slice(0, 120); }
    await C.put(c, t, 'A' + (i + 2), [['']]).catch(() => {});
    await C.put(c, t, 'B' + (i + 2), [[st]]).catch(() => {});
    await C.put(c, t, 'C' + (i + 2), [[C.FULL() + ' — ' + note]]).catch(() => {});
  }
  return anytime;
}
async function cycle(c, a) {
  lock();
  cleanTemp();
  maintain();
  ingestInbox();
  const dry = !!a.dry;
  c.noGen = !!a['no-gen'] || c.options?.autoGen === false;
  COOL_HOURS = Math.max(0, Number(c.options?.accountCooldownHours ?? 24));
  if (a.anytime) c.anytime = true;
  if (a.burst) c.options = { ...(c.options || {}), maxJobsPerOrder: 0 };
  try { for (const d of fs.readdirSync(os.tmpdir())) { if (/^(yar\\d|cdp-|cy\\d)/.test(d)) { const p = path.join(os.tmpdir(), d); if (Date.now() - fs.statSync(p).mtimeMs > 1800000) fs.rmSync(p, { recursive: true, force: true }); } } } catch (e) {}
  for (const q of C.read('queue').filter(q => q.status === 'planned')) C.upsert('queue', x => x.id, { ...q, status: 'pending' });
  if (c.spreadsheetId) { try { const n = await sheetPull(c); if (n) say('pull', n); const na = await sheetPullAccounts(c); if (na) say('pull acc', na); await sheetPullReviews(c); } catch (e) { say('sheet pull lỗi:', e.message); } }
  if (await runCommands(c).catch(() => false)) c.anytime = true;
  if (!c.noGen) await prefetchTexts(c).catch(e => say('gen lỗi:', e.message));
  const qmap = new Map(C.read('queue').map(q => [q.alias, q])), seen = new Map(), seenKey = new Set();
  C.write('jobs', C.read('jobs').filter(j => {
    if (j.status !== 'queued') return true;
    const q = qmap.get(j.alias); if (!q || q.status === 'paused') return false;
    if (seenKey.has(j.alias + '|' + j.email)) return false;
    seenKey.add(j.alias + '|' + j.email);
    const cap = Math.max(0, needOf(q) - (q.done || 0)), n = seen.get(j.alias) || 0;
    if (n >= cap) return false; seen.set(j.alias, n + 1); return true;
  }));
  let jobs = await plan(c);
  if (!jobs.length && a.check && fs.existsSync(path.join(ROOT, 'inbox.txt'))) { await runCheck(c, path.join(ROOT, 'inbox.txt'), Number(a.take || 250), 2); jobs = await plan(c); }
  say('jobs', jobs.length, 'workers', autoWorkers(c), 'dry', dry, 'mock', !!a.mock);
  if (!jobs.length && !C.read('accounts').some(x => x.state === 'valid')) say('chưa có account valid — chạy account-import rồi check');
  if (jobs.length && !dry) {
    try {
      await runJobs(c, jobs, !!a.mock);
      // retry magic-link 1 lần
      const retry = C.read('jobs').filter(j => jobs.some(x => x.jobId === j.jobId) && j.status === 'needs_email' && (j.attempts || 0) < 1);
      if (retry.length) {
        for (const j of retry) C.upsert('jobs', x => x.jobId, { ...j, status: 'queued', attempts: (j.attempts || 0) + 1 });
        await runJobs(c, retry.map(j => ({ jobId: j.jobId, alias: j.alias, biz: j.biz, email: j.email, pass: j.pass, rating: j.rating, text: j.text })), !!a.mock);
      }
      // mint rỗng / route noise: job còn 'queued' phải có thêm lượt trên IP mới, không để treo
      for (let round = 1; round <= 2; round++) {
        const left = C.read('jobs').filter(j => jobs.some(x => x.jobId === j.jobId) && j.status === 'queued' && (j.attempts || 0) < 3);
        if (!left.length) break;
        say('retry queued', left.length, 'round', round);
        await runJobs(c, left.map(j => ({ jobId: j.jobId, alias: j.alias, biz: j.biz, email: j.email, pass: j.pass, rating: j.rating, text: j.text })), !!a.mock);
      }
      const done = C.read('jobs').filter(j => jobs.some(x => x.jobId === j.jobId) && j.status === 'done');
      await verifyList(done, !!a.mock);
    } catch (e) { say('post lỗi:', e.message); }
  }
  // Chốt verdict cho mọi job của lần chạy này: không job nào được để 'queued' (treo).
  if (jobs.length && !dry) {
    for (const j of C.read('jobs').filter(j => jobs.some(x => x.jobId === j.jobId) && j.status === 'queued')) {
      C.upsert('jobs', x => x.jobId, { ...j, status: 'failed', code: j.code || 'RETRY_EXHAUSTED', note: (j.note || '') + ' | hết lượt thử', finishedAt: new Date().toISOString() });
    }
  }
  await sheetPush(c).catch(e => say('sheet push lỗi:', e.message));
  try {
    const nr = await N.run(c);
    if (nr.fresh && nr.fresh.length) say('cần bạn', nr.fresh.length, nr.sent.length ? 'đã gửi ' + nr.sent.join(',') : 'xem tab Tổng quan');
  } catch (e) { say('notify lỗi:', e.message.slice(0, 100)); }
  const js = C.read('jobs');
  say(JSON.stringify({ jobs: jobs.length, done: js.filter(j => j.status === 'done').length, failed: js.filter(j => j.status === 'failed').length }));
}

async function monitor(c, a) {
  lock();
  const cut = Date.now() - Number(a['since-hours'] || 72) * 3600e3;
  const list = C.read('reviews').filter(r => ['pending', 'recommended', 'filtered'].includes(r.state) && (!r.verifiedAt || new Date(r.verifiedAt) < cut));
  say('monitor', list.length);
  const px = proxies();
  for (const [alias, enc] of Object.entries(list.reduce((m, r) => ((m[r.alias] = m[r.alias] || []).push(r.encid), m), {}))) {
    let v; try { v = await C.verify(px[0], alias, enc); } catch (e) { log('monitor', 'error', e.message); continue; }
    for (const x of v) { const r = C.find('reviews', y => y.encid === x.encid); if (r) C.upsert('reviews', y => y.encid, { ...r, state: x.state, verifiedAt: new Date().toISOString(), link: 'https://www.yelp.com/biz/' + alias + '?hrid=' + x.encid }); }
  }
  await sheetPush(c); say('ok');
}
async function del(c, a) {
  lock();
  const enc = a.encid || a._[1], r = C.find('reviews', x => x.encid === enc);
  if (!a.force) throw new Error('xoá review cần --force (thao tác không hoàn tác được)');
  if (!r) throw new Error('không thấy encid');
  if (!proxies().length) throw new Error('thiếu proxies.txt');
  const res = await B.removeOne(proxies(), r);
  say(JSON.stringify(res));
  if (res.ok) C.upsert('reviews', x => x.encid, { ...r, state: 'deleted', verifiedAt: new Date().toISOString() });
  await sheetPush(c).catch(() => {});
}
async function report() {
  const by = (arr, k) => arr.reduce((m, x) => (m[x[k]] = (m[x[k]] || 0) + 1, m), {});
  const acc = C.read('accounts'), qs = C.read('queue'), js = C.read('jobs'), rv = C.read('reviews');
  const st = by(js, 'status');
  const verdicts = (st.done || 0) + (st.already || 0) + (st.needs_email || 0) + (st.failed || 0) + (st.cancelled || 0);
  const hung = js.filter(j => j.status === 'queued').length;
  say(JSON.stringify({
    accounts: by(acc, 'state'),
    maps: by(qs, 'status'),
    jobs: st,
    reviews: by(rv.filter(r => !r.hidden), 'state'),
    sheet_sync: { accounts_removed: acc.filter(a => a.state === 'removed').length, reviews_hidden: rv.filter(r => r.hidden).length },
    slots_left: qs.reduce((s, q) => s + Math.max(0, needOf(q) - (q.done || 0)), 0),
    verdict: { jobs_total: js.length, with_verdict: verdicts, hung, ok: verdicts === js.length },
    reviews_missing_encid: js.filter(j => j.status === 'done' && !/^[A-Za-z0-9_-]{22}$/.test(j.encid || '')).length,
    reviews_missing_state: rv.filter(r => !['recommended', 'filtered', 'removed', 'deleted'].includes(r.state)).length,
  }, null, 2));
}

// Đồng bộ 2 chiều: sheet -> máy -> sheet, rồi đối chiếu số dòng.
async function syncCmd(c) {
  const pulled = { orders: await sheetPull(c), accounts: await sheetPullAccounts(c), reviews: await sheetPullReviews(c) };
  await sheetPush(c);
  const acc = C.read('accounts').filter(x => x.pass && (x.state === 'valid' || x.state === 'unconfirmed'));
  const q = C.read('queue'), rv = C.read('reviews').filter(x => !x.hidden);
  const sheet = {};
  const cnt = async k => { try { return (await C.values(c, c.sheetTabs[k], 'A2:A5000')).length; } catch (e) { return -1; } };
  sheet.orders = await cnt('maps'); sheet.accounts = await cnt('accounts'); sheet.reviews = await cnt('reviews');
  const diff = { orders: sheet.orders - q.length, accounts: sheet.accounts - acc.length, reviews: sheet.reviews - rv.length };
  const ok = Object.values(diff).every(x => x === 0);
  C.metaSet('last_sync', new Date().toISOString());
  say(JSON.stringify({ pulled, local: { orders: q.length, accounts: acc.length, reviews: rv.length }, sheet, diff, ok, db: C.DB.counts(), integrity: C.DB.integrity() }, null, 2));
  if (!ok) process.exitCode = 2;
}
async function dbCmd(c, a) {
  if (a.rebuild) { C.DB.flush(); say('đã ghi lại JSONL từ DB'); }
  say(JSON.stringify({ file: C.DB.FILE, available: C.DB.available(), counts: C.DB.counts(), meta: C.DB.metaAll(), integrity: C.DB.integrity() }, null, 2));
}

(async () => {
  const a = args(process.argv.slice(2)), cmd = a._[0] || 'help', c = cfg();
  process.on('exit', () => { try { C.DB.flush(); } catch (e) {} });
  process.on('uncaughtException', e => { console.error('FATAL', e.message); process.exit(1); });
  process.on('unhandledRejection', e => { console.error('WARN unhandled:', e && e.message || e); });
  try {
    switch (cmd) {
      case 'doctor': return await doctor(c);
      case 'sheet-init': return await sheetInit(c);
      case 'sheet-push': await sheetPush(c); return say('pushed');
      case 'sync': return await syncCmd(c);
      case 'db': return await dbCmd(c, a);
      case 'sheet-pull': return say('pulled', await sheetPull(c), 'accounts', await sheetPullAccounts(c), 'reviews', await sheetPullReviews(c));
      case 'export': {
        C.DB.flush();
        const out = path.resolve(a.out || 'handoff');
        fs.mkdirSync(out, { recursive: true });
        const S = require('../lib/secure');
        for (const [plain, enc] of [['config.json', 'config.enc'], ['proxies.txt', 'proxies.enc']]) {
          const p = path.join(ROOT, plain), e = path.join(ROOT, enc);
          if (fs.existsSync(p)) fs.copyFileSync(p, path.join(out, plain));
          else if (fs.existsSync(e)) fs.writeFileSync(path.join(out, plain), S.unprotect(fs.readFileSync(e)));
        }
        for (const f of ['inbox.txt', 'hits.txt', 'targets.json']) { const src = path.join(ROOT, f); if (fs.existsSync(src)) fs.copyFileSync(src, path.join(out, f)); }
        fs.cpSync(C.DIR, path.join(out, 'data'), { recursive: true });
        say('exported', out);
        say('CẢNH BÁO: thư mục này chứa config.json, proxies.txt và data/accounts.jsonl (mật khẩu). Không đưa lên git.');
        return;
      }
      case 'import': {
        const from = path.resolve(a.from || 'handoff');
        if (!fs.existsSync(from)) throw new Error('không thấy ' + from);
        for (const f of ['config.json', 'proxies.txt', 'inbox.txt', 'hits.txt', 'targets.json']) { const src = path.join(from, f); if (fs.existsSync(src)) fs.copyFileSync(src, path.join(ROOT, f)); }
        const dsrc = path.join(from, 'data'); if (fs.existsSync(dsrc)) fs.cpSync(dsrc, C.DIR, { recursive: true });
        say('imported', from);
        return;
      }
      case 'resolve': { const al = a.alias || (a.url || a._[1] || '').match(/\/biz\/([A-Za-z0-9_-]+)/)?.[1]; if (!al) throw new Error('cần --alias'); return say(JSON.stringify(await resolve(proxies()[0], al))); }
      case 'account-import': { const f = a.file || a._[1]; if (!f || !fs.existsSync(f)) throw new Error('không thấy file account'); say('imported', importAccounts(f)); return await sheetPush(c).catch(() => {}); }
      case 'account-valid': { lock(); const e = a.email || a._[1]; const x = C.find('accounts', z => z.email === e); if (!x) throw new Error('không thấy account'); C.upsert('accounts', z => z.email, { ...x, state: 'valid', hitAt: x.hitAt || new Date().toISOString() }); say('ok', e); return await sheetPush(c).catch(() => {}); }
      case 'account-pass': { const e = a.email || a._[1]; const x = C.find('accounts', z => z.email === e); if (!x) throw new Error('không thấy account'); return say(x.email + ':' + x.pass); }
      case 'restore': {
        const f = a.file || a._[1];
        if (!f || !fs.existsSync(f)) throw new Error('cần --file <state-YYYYMMDD.db.enc>');
        if (fs.existsSync(LOCK)) throw new Error('tool đang chạy — dừng cycle rồi restore');
        const V = require('../lib/vault');
        const buf = V.decrypt(fs.readFileSync(f));
        C.DB.close();
        for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(path.join(C.DIR, 'state.db' + s)); } catch (e) {} }
        fs.writeFileSync(path.join(C.DIR, 'state.db'), buf);
        return say('restored', path.basename(String(f)), buf.length, 'bytes');
      }
      case 'secure-on': {
        const S = require('../lib/secure');
        const a1 = S.seal(path.join(ROOT, 'config.json'), path.join(ROOT, 'config.enc'));
        const a2 = S.seal(path.join(ROOT, 'proxies.txt'), path.join(ROOT, 'proxies.enc'));
        return say('secured', a1 ? 'config.enc' : '', a2 ? 'proxies.enc' : '');
      }
      case 'secure-off': {
        const S = require('../lib/secure');
        const a1 = S.open(path.join(ROOT, 'config.enc'), path.join(ROOT, 'config.json'));
        const a2 = S.open(path.join(ROOT, 'proxies.enc'), path.join(ROOT, 'proxies.txt'));
        return say('unsecured', a1 ? 'config.json' : '', a2 ? 'proxies.txt' : '');
      }
      case 'check': { const f = a.file ? path.resolve(a.file) : path.join(ROOT, 'inbox.txt'); if (!fs.existsSync(f)) throw new Error('không thấy ' + f); lock(); cleanTemp(); importAccounts(f); return say(JSON.stringify(await runCheck(c, f, Number(a.take || 250), Number(a.workers || 2), !!a.recheck))); }
      case 'queue-add': {
        lock();
        const url = a.url || a._[1];
        if (!url) throw new Error('cần --url');
        const alias = a.alias || url.match(/\/biz\/([A-Za-z0-9_-]+)/)?.[1] || '';
        if (!alias) throw new Error('URL không có /biz/<alias>');
        const text = String(a.text || '').trim();
        if (text && text.length < 20) throw new Error('nội dung quá ngắn (<20 ký tự)');
        const rating = Math.min(5, Math.max(1, Math.round(Number(a.rating || c.rating))));
        const texts = text ? [{ text, rating }] : [];
        say('queued', addMap(url, alias, texts, rating, Number(a.count || texts.length || 1))); return await sheetPush(c).catch(() => {});
      }
      case 'cycle': return await cycle(c, a);
      case 'monitor': return await monitor(c, a);
      case 'delete': return await del(c, a);
      case 'alerts': {
        const needs = N.collect(c);
        N.write(needs);
        if (!needs.length) return say('không cần gì');
        for (const x of needs) say(x.level === 'high' ? '!!' : '--', x.text, '|', x.ask);
        const r = await N.run(c, { force: !!a.test });
        return say('gửi', r.sent.join(',') || 'chưa có kênh ngoài (đã ghi sheet + data/NEEDS.txt)', 'mới', (r.fresh || []).length);
      }
      case 'dashboard': return await require('./dashboard').start(c, a);
      case 'report': return await report();
      default: say('doctor | sheet-init | sheet-pull | sheet-push | sync | db [--rebuild] | account-import | account-valid --email | account-pass --email | secure-on/off | check [--recheck] | queue-add | cycle [--dry|--mock|--no-gen|--anytime|--burst] | alerts [--test] | dashboard [--port] | monitor | restore --file | delete --force | export/import | report');
    }
  } catch (e) { console.error('FATAL', e.stack || e.message); process.exit(1); }
})();
