#!/usr/bin/env node
'use strict';
// YelpAutoReview CLI. Lệnh: doctor | sheet-init | sheet-pull | sheet-push | account-import |
// check | queue-add | cycle | monitor | delete | report.
const fs = require('fs'), path = require('path'), os = require('os'), { spawn } = require('child_process');
const C = require('../lib/core');
const B = require('../lib/browser');
const G = require('../lib/gen');
const GEO = require('../lib/geo');
const M = require('../lib/model');
const S = require('../lib/sheet');
const { log, hitOf, needOf, perDayOf, dayKey, hourInTz, peakWindows, inPeak, peakText, todayCount, statusText, stateText, autoWorkers, perIpNow } = M;
const { sheetPush, sheetPullAccounts, sheetPullReviews } = S;
const N = require('../lib/notify');
const CONFIG = require('../lib/config');
const logger = require('../lib/logger');
const { loadInput } = require('../lib/input');

const ROOT = path.join(__dirname, '..');
const CACHE = path.join(ROOT, 'targets.json');
const LOCK = path.join(C.DIR, 'lock');
let COOL_HOURS = 24;

// 4 tab. Chỉ tab "Đơn" là chủ nhập; 3 tab còn lại tool tự ghi.
const HEAD = {
  dashboard: ['Mục', 'Số lượng', 'Ý nghĩa'],
  maps: ['Link map', 'Tên quán', 'Tổng số bài', 'Đã đăng', 'Bài/ngày', 'Hôm nay', 'Ưu tiên', 'Rating', 'Nội dung', 'Trạng thái', 'Ghi chú'],
  reviews: ['Quán', 'Tài khoản', 'Rating', 'Trạng thái', 'Link review', 'Ngày đăng', 'Ghi chú', 'IP'],
  accounts: ['Tài khoản', 'Mật khẩu', 'Tên profile', 'Phân loại', 'Review', 'Ảnh', 'Bạn bè', 'Trạng thái', 'Đã đăng', 'Đã review map', 'Phiên'],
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
    'Mật khẩu thật (hiển thị để bạn kiểm tra; sheet chỉ share cho owner + service account).',
    'Tên hiển thị trên Yelp.',
    'Phân loại: VIP (Elite hoặc nhiều review/ảnh/bạn bè) hay Thường. Tool tự chấm, có thể sửa tay.',
    'Số review trên profile (Yelp cập nhật sau mỗi lần đăng).',
    'Số ảnh trên profile.',
    'Số bạn bè trên profile.',
    'Trạng thái: sẵn sàng = login được, chưa đăng bài; đã đánh giá = đã đăng ít nhất 1 bài; sai pass = sai mật khẩu. Yelp đòi xác nhận email là do IP bẩn → tool tự retry IP khác, không đổi trạng thái.',
    'Số bài tool đã đăng bằng account này.',
    'Các map account này đã review (kèm trạng thái sống/lọc/xoá).',
    'Phiên đăng nhập (JSON: thời điểm, IP, timezone, UA, cookie). Tool tự ghi mỗi lần login thành công; để trống nếu chưa có. Dùng để nuôi account qua API sau này.',
  ],
  commands: [
    'Chọn 1 lệnh rồi để đó. Lượt cycle kế tiếp (15 phút) sẽ chạy và ghi kết quả sang cột bên cạnh.',
    'Tool ghi kết quả: ok / ? / lỗi.',
    'Thời điểm chạy + giải thích.',
  ],
};

let _cfg = null;
function cfg(a = {}) {
  if (_cfg) return _cfg;
  _cfg = CONFIG.load({ configPath: a.config, envPath: a.env });
  return _cfg;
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
const say = (...a) => logger.info(a.map(x => (typeof x === 'string' ? x : (() => { try { return JSON.stringify(x); } catch (e) { return String(x); } })())).join(' '));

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
  accounts: [240, 150, 150, 90, 70, 60, 70, 110, 80, 300],
  commands: [220, 110, 340],
};
const CENTER = { maps: [2, 3, 4, 5, 7], reviews: [2], accounts: [3, 4, 5, 6, 8] };
// Dropdown cho các cột chọn nhanh: [cột 0-based, danh sách giá trị]
const DROPDOWN = {
  maps: [[4, ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10']], [6, ['VIP', 'Thường']], [7, ['1', '2', '3', '4', '5']], [9, ['tự động', 'chờ', 'đang đăng', 'chờ mai', 'chờ giờ vàng', 'xong', 'tạm dừng']]],
  accounts: [[3, ['VIP', 'Thường']], [7, ['sẵn sàng', 'đã đánh giá', 'sai pass']]],
  commands: [[0, ['chạy ngay', 'tạm dừng tất cả', 'chạy lại job lỗi']]],
};
const WRAP = { maps: [10, 8], reviews: [6], accounts: [9] };
const COLOR = {
  green: { red: 0.82, green: 0.93, blue: 0.82 }, amber: { red: 1, green: 0.93, blue: 0.75 },
  red: { red: 0.99, green: 0.83, blue: 0.82 }, purple: { red: 0.9, green: 0.85, blue: 0.97 },
  gray: { red: 0.92, green: 0.92, blue: 0.92 }, blue: { red: 0.83, green: 0.9, blue: 0.99 },
};
// Quy tắc tô màu: [cột 0-based, kiểu so khớp, giá trị, màu, in đậm]
const RULES = {
  maps: [[9, 'TEXT_EQ', 'xong', 'green'], [9, 'TEXT_EQ', 'đang đăng', 'amber'], [9, 'TEXT_EQ', 'tạm dừng', 'red'], [9, 'TEXT_EQ', 'chờ mai', 'blue'], [9, 'TEXT_EQ', 'chờ giờ vàng', 'purple'], [9, 'TEXT_EQ', 'chờ', 'gray']],
  reviews: [[3, 'TEXT_EQ', 'đang sống', 'green'], [3, 'TEXT_EQ', 'bị lọc', 'amber'], [3, 'TEXT_EQ', 'bị xoá', 'red'], [3, 'TEXT_EQ', 'đã xoá', 'red'], [3, 'TEXT_EQ', 'chờ duyệt', 'gray']],
  accounts: [[3, 'TEXT_EQ', 'VIP', 'purple', true], [7, 'TEXT_EQ', 'sẵn sàng', 'green', true], [7, 'TEXT_EQ', 'đã đánh giá', 'blue', true], [7, 'TEXT_EQ', 'sai pass', 'red']],
};
async function decorate(c, tabs) {
  const auth = await C.auth(c);
  const meta = await (await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + c.spreadsheetId + '?fields=sheets(properties(sheetId,title,gridProperties.columnCount),bandedRanges,conditionalFormats)', { headers: { authorization: 'Bearer ' + auth } })).json();
  const req = [];
  for (const [k, t] of tabs) {
    const sh = (meta.sheets || []).find(x => x.properties.title === t); if (!sh) continue;
    const id = sh.properties.sheetId, last = HEAD[k].length;
    // Xoá mọi cột thừa sau header (dữ liệu/ghi chú/validation cũ ở I..T sẽ biến mất).
    const colCount = sh.properties.gridProperties?.columnCount || last;
    if (colCount > last) req.push({ deleteDimension: { range: { sheetId: id, dimension: 'COLUMNS', startIndex: last, endIndex: colCount } } });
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
    // Tab Tài khoản: tô tím cả dòng cho account VIP (theo review/ảnh/bạn bè).
    // VIP được đánh dấu ★ ở cột Tên profile và luôn xếp trên.
  }
  for (let i = 0; i < req.length; i += 60) await C.batch(c, req.slice(i, i + 60)).catch(e => say('decorate lỗi:', e.message));
}
async function sheetInit(c) {
  if (!c.spreadsheetId) throw new Error('thiếu spreadsheetId');
  const tabs = Object.entries(c.sheetTabs).filter(([k, t]) => t && HEAD[k]);
  for (const [k, t] of tabs) await C.ensure(c, t, HEAD[k]);
  for (const [k, t] of tabs) { await C.clear(c, t, 'A1:Z1').catch(() => {}); await C.put(c, t, 'A1', [HEAD[k]]).catch(() => {}); }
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
    // Text do chủ dán vào sheet là text chủ định → đánh dấu owner, không qua bộ lọc chống văn mẫu.
    t = (Array.isArray(t) ? t : []).map(x => typeof x === 'string' ? { text: x, rating: Number(rating) || 5, owner: true } : { owner: true, ...x }).filter(Boolean);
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
    // Đóng băng tự động của tool: sheet cũng ghi "tạm dừng", nhưng không được ghi đè trạng thái local
    // khi note AUTO_FREEZE còn hiệu lực (nếu không mỗi cycle pull sẽ bật lại).
    const auto = /AUTO_FREEZE until (\S+)/.exec(cur?.note || '');
    const stillFrozen = !!(paused && auto && Date.now() < new Date(auto[1]).getTime());
    C.upsert('queue', q => q.id, {
      id: cur ? cur.id : 'm_' + a, source: 'sheet', url: r.url, alias: a, name: r.name || cur?.name || '', need: r.need, priority: r.priority,
      done, perDay: r.perDay, rating: r.rating, texts: r.texts.length ? r.texts : cur?.texts || [], autoText: r.texts.length ? false : (cur ? cur.autoText !== false : true), note: stillFrozen ? cur.note : [r.note, doneNote].filter(Boolean).join(' · '),
      status: stillFrozen ? 'paused' : paused ? 'paused' : done >= r.need ? 'done' : done ? 'running' : 'pending',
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
  try { const mb = Math.round(C.DB.size() / 1e6); add('db_size', mb < 300, mb + ' MB'); } catch (e) { add('db_size', false, e.message); }
  try {
    const ld = require('../lib/logger');
    let mb = 0; const dir = path.dirname(ld.file() || path.join(ROOT, 'logs', 'x'));
    if (fs.existsSync(dir)) for (const f of fs.readdirSync(dir)) { if (/\.log$/i.test(f)) { try { mb += fs.statSync(path.join(dir, f)).size; } catch (e) {} } }
    add('logs_size', mb < 100e6, Math.round(mb / 1e6) + ' MB');
  } catch (e) { add('logs_size', false, e.message); }
  add('config', !!(c._meta && c._meta.configPath), c._meta ? path.basename(c._meta.configPath) + (c._meta.envPath ? ' + .env' : '') : 'thiếu config.yaml');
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
async function maintain(c) {
  const out = [];
  try {
    const m = await require('../lib/maintenance').run(c);
    if (m.pruned && Object.values(m.pruned).some(Boolean)) out.push('prune ' + JSON.stringify(m.pruned));
    if (m.vacuum && m.vacuum.freedMb) out.push('vacuum -' + m.vacuum.freedMb + 'MB');
    if (m.logs && m.logs.removed) out.push('logs ' + m.logs.removed);
    if (m.temp) out.push('temp ' + m.temp);
  } catch (e) { out.push('maint lỗi: ' + e.message); }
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
  // Text truyền vào từ CLI/file là text chủ định (owner) → plan dùng nguyên văn, không chặn vì ngắn/thiếu chi tiết.
  const marked = (texts || []).map(x => typeof x === 'string' ? { text: x, rating, owner: true } : { owner: true, ...x });
  C.upsert('queue', q => q.id, { id, source: cur?.source || 'cli', url, alias, name: cur?.name || '', need: Math.max(need, cur?.need || 0), done: cur?.done || 0, rating, texts: marked, status: 'pending', createdAt: new Date().toISOString() });
  return id;
}
function freeAccounts(alias, c) {
  const used = new Set([
    ...C.read('reviews').filter(r => r.alias === alias && r.state !== 'deleted').map(r => r.email),
    ...C.read('jobs').filter(j => j.alias === alias && ['done', 'already', 'queued'].includes(j.status)).map(j => j.email),
    // Vừa bị đòi xác nhận email cho map này → nghỉ ngắn rồi mới thử lại (mặc định 6h).
    ...C.read('jobs').filter(j => j.alias === alias && (j.status === 'needs_email' || j.code === 'NEEDS_EMAIL') && Date.now() - new Date(j.finishedAt || j.createdAt || 0).getTime() < Number(c?.options?.needsEmailCooldownHours ?? 6) * 3600e3).map(j => j.email),
  ]);
  // Cooldown 24h/account + nghỉ account đã bị lọc/xoá 2 lần trong 30 ngày.
  const now = Date.now(), coolCut = now - COOL_HOURS * 3600e3, badCut = now - 30 * 864e5;
  const recent = new Set(C.read('accounts').filter(a => a.lastReviewAt && new Date(a.lastReviewAt).getTime() > coolCut).map(a => a.email));
  const badN = {};
  for (const r of C.read('reviews')) if (['filtered', 'removed', 'deleted'].includes(r.state) && r.postedAt && new Date(r.postedAt).getTime() > badCut) badN[r.email] = (badN[r.email] || 0) + 1;
  // Trust gate: account đã biết mà dưới ngưỡng review/không avatar thì không dùng để đăng.
  const pool = C.read('accounts').filter(a => a.pass && !used.has(a.email) && !recent.has(a.email) && (badN[a.email] || 0) < 2 && M.canPost(a, c).ok);
  // valid trước, rồi unconfirmed (tái dùng được), hết thì lấy 'new' — login + chấm profile trong cùng session.
  const valid = pool.filter(a => a.state === 'valid');
  const unconf = pool.filter(a => a.state === 'unconfirmed');
  const fresh = pool.filter(a => a.state === 'new');
  return [...valid, ...unconf, ...fresh];
}
async function prefetchTexts(c) {
  const px = proxies()[0];
  const minChars = Number(c.options?.minTextChars || 20);
  const pend = C.read('queue').filter(q => ['pending', 'running', 'no_account', 'need_texts'].includes(q.status)).filter(q => !M.businessHealth(q.alias, c).frozen);
  await Promise.allSettled(pend.map(async q => {
    const left = Math.max(0, needOf(q) - (q.done || 0));
    if (!left) return;
    if (!freeAccounts(q.alias, c).length) return;
    const used = new Set(C.read('jobs').filter(j => j.alias === q.alias && ['done', 'already'].includes(j.status)).map(j => j.text));
    const recent = C.read('reviews').filter(r => r.text && Date.now() - new Date(r.postedAt || 0).getTime() < 14 * 864e5).map(r => r.text).slice(-30);
    const avail = (q.texts || []).map(x => typeof x === 'string' ? { text: x, rating: q.rating || 5 } : x).filter(x => x && String(x.text || '').trim().length >= minChars && !used.has(x.text) && (x.owner === true || G.accept(x.text, [...used, ...recent])));
    if (avail.length >= left) return;
    let name = q.name;
    if (!name) { try { name = (await resolve(px, q.alias)).name; } catch (e) {} }
    try {
      const got = await G.generate(c, { name, alias: q.alias, rating: q.rating || 5, need: Math.min(5, left - avail.length), avoid: [...used, ...recent, ...avail.map(x => x.text)] });
      const add = got.map(x => ({ text: x, rating: q.rating || 5 }));
      C.upsert('queue', x => x.id, { ...q, texts: [...(q.texts || []), ...add], autoText: true, status: 'pending', updatedAt: new Date().toISOString() });
    } catch (e) { log('gen', 'error', { alias: q.alias, err: e.message.slice(0, 120) }); }
  }));
}

async function unpauseSheet(c, alias) {
  const tab = c.sheetTabs?.maps || 'Đơn';
  try {
    const rows = await C.values(c, tab, 'A2:K2000');
    for (let i = 0; i < rows.length; i++) {
      const url = String(rows[i][0] || '');
      if (!url.includes(alias)) continue;
      if (/AUTO_FREEZE/.test(String(rows[i][10] || '')) || /tạm dừng/i.test(String(rows[i][9] || ''))) {
        await C.put(c, tab, 'J' + (i + 2), [['chờ']]);
        await C.put(c, tab, 'K' + (i + 2), [['']]);
      }
      return;
    }
  } catch (e) { log('plan', 'unpause_sheet_error', { alias, err: e.message.slice(0, 120) }); }
}

async function plan(c) {
  const jobs = [], px = proxies()[0];
  const minChars = Number(c.options?.minTextChars || 20);
  // Tự mở đóng băng đã hết hạn (và mở luôn trên sheet để pull không bật lại).
  for (const q of C.read('queue')) {
    const m = /AUTO_FREEZE until (\S+)/.exec(q.note || '');
    if (q.status === 'paused' && m && Date.now() > new Date(m[1]).getTime()) {
      C.upsert('queue', x => x.id, { ...q, status: 'pending', note: 'hết thời gian đóng băng, chạy lại' });
      await unpauseSheet(c, q.alias);
    }
  }
  const pend = C.read('queue').filter(q => ['pending', 'running', 'no_account', 'waiting', 'need_texts'].includes(q.status));
  const aliases = new Set(pend.map(q => q.alias));
  const runUsed = new Set(); // 1 account không đăng 2 map trong cùng 1 lượt chạy (kể cả job đã queued sẵn)
  // Đơn đã đủ hạn mức hôm nay thì không nhận thêm job, kể cả job đang chờ sẵn.
  const overQuota = new Set(pend.filter(q => perDayOf(q) > 0 && todayCount(q.alias) >= perDayOf(q)).map(q => q.alias));
  for (const j of C.read('jobs')) if (j.status === 'queued' && aliases.has(j.alias) && !overQuota.has(j.alias)) { jobs.push({ jobId: j.jobId, alias: j.alias, biz: j.biz, email: j.email, pass: j.pass, rating: j.rating, text: j.text }); runUsed.add(j.email); }
  for (const q of pend) {
    const health = M.businessHealth(q.alias, c);
    if (health.frozen) { C.upsert('queue', x => x.id, { ...q, status: 'paused', note: `AUTO_FREEZE until ${health.until} — ${health.bad}/${health.recent} review bị lọc trong ${c.options?.nrFreezeDays ?? 7} ngày` }); log('plan', 'freeze', { alias: q.alias, bad: health.bad, recent: health.recent }); continue; }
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
    const poolAll = freeAccounts(q.alias, c).filter(a => !runUsed.has(a.email));
    const knownFit = poolAll.filter(a => (a.state === 'valid' || a.state === 'unconfirmed') && (wantVip ? a.class === 'vip' : a.class !== 'vip'));
    const fresh = poolAll.filter(a => a.state === 'new');
    let pool = knownFit.concat(fresh);
    // Xếp gọn: account sẵn sàng trước, dùng ít lần trước, profile nhiều review trước, rồi theo tên.
    // Ưu tiên account có lịch sử thật (đã check, nhiều review) trước account chưa kiểm tra.
    const trustRank = a => {
      const r = Number(a.stats?.reviews || 0);
      const known = r > 0 || !!(a.checkedAt || a.lastLoginAt);
      if (!known) return 3;
      return r >= 5 ? 0 : r >= 1 ? 1 : 2;
    };
    pool.sort((a, b) =>
      (trustRank(a) - trustRank(b)) ||
      ((a.state === 'valid' ? 0 : 1) - (b.state === 'valid' ? 0 : 1)) ||
      ((b.stats?.reviews || 0) - (a.stats?.reviews || 0)) ||
      ((a.reviewCount || 0) - (b.reviewCount || 0)) ||
      String(a.email).localeCompare(String(b.email)));
    if (!pool.length) { C.upsert('queue', q => q.id, { ...q, status: 'no_account', note: `cần ${left} account ${wantVip ? 'VIP' : 'thường'} chưa review map này` }); continue; }
    const usedTexts = new Set(C.read('jobs').filter(j => j.alias === q.alias && ['done', 'already'].includes(j.status)).map(j => j.text));
    // Tránh cluster toàn cục: so với text 14 ngày gần đây của mọi map, không chỉ map này.
    const recentTexts = C.read('reviews').filter(r => r.text && Date.now() - new Date(r.postedAt || 0).getTime() < 14 * 864e5).map(r => r.text).slice(-30);
    const rawTexts = (q.texts || []).map(x => typeof x === 'string' ? { text: x, rating: q.rating || 5 } : x);
    for (const x of rawTexts) if (x && typeof x === 'object' && !('owner' in x)) x.owner = false;
    let avail = rawTexts.filter(x => x && String(x.text || '').trim().length >= minChars && !usedTexts.has(x.text) && (x.owner || G.accept(x.text, [...usedTexts, ...recentTexts])));
    let genErr = '';
    if (avail.length < left && !c.noGen) {
      for (let tries = 0; tries < 4 && avail.length < left; tries++) {
        try {
          const got = await G.generate(c, { name: q.name || t.name, alias: q.alias, rating: q.rating || 5, need: Math.min(5, left - avail.length), avoid: [...usedTexts, ...recentTexts, ...avail.map(x => x.text)] });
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
  if (r.ev === 'removed' || r.ev === 'delete_fail') {
    const ok = r.ev === 'removed';
    C.upsert('jobs', x => x.jobId, { ...j, status: ok ? 'cancelled' : 'failed', code: ok ? 'REAUDIT_DELETED' : 'DELETE_FAIL', note: r.note || '', finishedAt: new Date().toISOString() });
    if (ok) {
      const rv = C.find('reviews', x => x.encid === j.encid);
      if (rv) C.upsert('reviews', x => x.encid, { ...rv, state: 'deleted', note: 'reaudit: xoá vì bị lọc, đăng lại', reauditAt: new Date().toISOString() });
      const q = C.find('queue', x => x.alias === j.alias);
      if (q) C.upsert('queue', x => x.id, { ...q, done: Math.max(0, (q.done || 0) - 1), status: 'pending', note: 'reaudit: đang đăng lại' });
      const a = C.find('accounts', x => x.email === j.email);
      if (a) C.upsert('accounts', x => x.email, { ...a, lastReviewAt: '', state: 'valid' });
    }
    say('reaudit', ok ? 'deleted' : 'delete_fail', j.email, j.alias, r.note || '');
    return;
  }
  const retryable = ['retry', 'login_fail', 'block', 'link'].includes(r.ev);
  const attempts = (j.attempts || 0) + (retryable ? 1 : 0);
  let status;
  if (r.ev === 'created') status = 'done';
  else if (r.ev === 'needs_email') status = 'needs_email';
  else if (r.ev === 'already') status = 'already';
  else if (r.ev === 'nr_edit') status = 'already';
  else if (r.ev === 'geo_fail') status = 'failed';
  else if (r.ev === 'create_error') status = 'failed';
  else if (r.ev === 'noise') status = 'queued';
  else status = attempts >= 3 ? 'failed' : 'queued';
  if (r.ev === 'login_fail' && r.state === 'badpass') status = 'failed';
  const note = (attempts > 1 ? '#' + attempts + ' ' : '') + (r.note || '');
  C.upsert('jobs', x => x.jobId, { ...j, status, attempts, encid: r.encid || null, code: r.ev === 'geo_fail' ? 'GEO_MISMATCH' : (r.code || null), note: note.slice(0, 260), finishedAt: new Date().toISOString() });
  say('job', (r.alias || '').slice(0, 30), r.email, '->', status, r.encid || r.code || (r.note || '').slice(0, 20));
  const a = C.find('accounts', x => x.email === r.email);
  if (a) {
    const repeated = (j.attempts || 0) >= 1;
    const st0 = r.ev === 'needs_email' ? 'unconfirmed' : r.ev === 'login_fail' && r.state === 'badpass' ? 'dead' : null;
    const st = st0 || (r.prof && r.prof.s === 200 ? 'valid' : a.state);
    const patch = { ...a, state: st, loginCount: (a.loginCount || 0) + 1, lastLoginAt: new Date().toISOString(), lastIp: r.ip || a.lastIp, lastMap: r.alias || a.lastMap, lastMapName: C.find('queue', q => q.alias === r.alias)?.name || a.lastMapName, lastReviewAt: r.ev === 'created' ? new Date().toISOString() : a.lastReviewAt, reviewCount: (a.reviewCount || 0) + (r.ev === 'created' ? 1 : 0) };
    if (r.prof && r.prof.s === 200) {
      const stats = { reviews: r.prof.reviews || 0, photos: r.prof.photos || 0, friends: r.prof.friends || 0, avatar: !!r.prof.avatar, name: r.prof.name || '', elite: !!r.prof.elite };
      const cls = C.classOf(stats);
      Object.assign(patch, { stats, class: cls, profileName: stats.name || a.profileName || '', hits: (a.hits || 0) + 1, hitAt: new Date().toISOString() });
    }
    // Phiên đăng nhập (cookie/UA/tz) — dùng để nuôi account qua API và giữ thiết bị quen thuộc.
    if (r.sess && r.sess.cookies && r.sess.cookies.length) Object.assign(patch, { session: r.sess, cookieAt: r.sess.savedAt });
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
  const ctx = { durability: c.durability, postGapMs: Number(c.options?.postGapMinutes ?? 5) * 60000, geoMaxTzDiff: Number(c.options?.geoMaxTzDiff ?? 1), rec: (e, d) => { if (e !== 'gate') log('post', e, d); } };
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
          // Proxy lệch múi giờ không phải lỗi của job: bỏ proxy đó, thử tiếp proxy khác trong lượt này.
          if (!r.ok && r.why === 'geo') { log('post', 'geo_skip', { proxy: slot.i }); fails++; continue; }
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
  await maintain(c);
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
  const out = {
    accounts: by(acc, 'state'),
    maps: by(qs, 'status'),
    jobs: st,
    reviews: by(rv.filter(r => !r.hidden), 'state'),
    sheet_sync: { accounts_removed: acc.filter(a => a.state === 'removed').length, reviews_hidden: rv.filter(r => r.hidden).length },
    slots_left: qs.reduce((s, q) => s + Math.max(0, needOf(q) - (q.done || 0)), 0),
    verdict: { jobs_total: js.length, with_verdict: verdicts, hung, ok: verdicts === js.length },
    reviews_missing_encid: js.filter(j => j.status === 'done' && !/^[A-Za-z0-9_-]{22}$/.test(j.encid || '')).length,
    reviews_missing_state: rv.filter(r => !['recommended', 'filtered', 'removed', 'deleted'].includes(r.state)).length,
  };
  say(JSON.stringify(out, null, 2));
  return out;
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
  if (a.vacuum) { const ok = C.DB.vacuum(); say('vacuum', ok, 'size_mb', Math.round(C.DB.size() / 1e6)); }
  say(JSON.stringify({ file: C.DB.FILE, available: C.DB.available(), size_mb: Math.round(C.DB.size() / 1e6), counts: C.DB.counts(), meta: C.DB.metaAll(), integrity: C.DB.integrity() }, null, 2));
}

function importAccountLines(lines) {
  let n = 0;
  for (const line of lines) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const email = line.slice(0, i).trim(), pass = line.slice(i + 1);
    if (!email || !pass) continue;
    const cur = C.find('accounts', x => x.email === email);
    if (cur) { if (cur.pass !== pass) C.upsert('accounts', x => x.email, { ...cur, pass, state: 'new' }); continue; }
    C.upsert('accounts', x => x.email, { email, pass, state: 'new', hits: 0, loginCount: 0, reviewCount: 0 });
    n++;
  }
  return n;
}

function writeProxies(lines, file) {
  const target = file || path.join(ROOT, 'proxies.txt');
  const cur = fs.existsSync(target) ? fs.readFileSync(target, 'utf8').split(/\r?\n/).map(x => x.trim()).filter(Boolean) : [];
  const seen = new Set(cur), add = [];
  for (const l of lines) { const v = String(l).trim(); if (!v || seen.has(v)) continue; seen.add(v); add.push(v); }
  if (add.length) fs.appendFileSync(target, (cur.length ? '' : '') + add.join('\n') + '\n');
  return { file: target, added: add.length, total: seen.size };
}

async function runCmd(c, a) {
  const t0 = Date.now();
  const inputPath = a.input || (a._[1] && !a._[1].startsWith('-') ? a._[1] : '');
  if (!inputPath) throw new Error('Thiếu --input <file>. Ví dụ: node runner/cli.js run --input orders.json');
  logger.info('run: đọc input', { file: inputPath });
  const data = loadInput(inputPath);
  logger.info('run: input', { orders: data.orders.length, accounts: data.accounts.length, proxies: data.proxies.length });

  // 1) proxies
  if (data.proxies.length) {
    const p = writeProxies(data.proxies, c._proxiesFile);
    say('proxy', p.added, 'dòng mới →', p.file);
  }

  // 2) accounts
  if (data.accounts.length) {
    const n = importAccountLines(data.accounts);
    say('account', n, 'mới');
    if (c.spreadsheetId) await sheetPush(c).catch(e => logger.warn('sheet push accounts lỗi: ' + e.message));
  }

  // 3) orders
  let added = 0;
  for (const o of data.orders) {
    const id = addMap(o.url, o.alias, o.texts, o.rating, o.count);
    const cur = C.find('queue', q => q.id === id);
    C.upsert('queue', q => q.id, {
      ...cur, perDay: o.perDay || cur?.perDay || 0, priority: o.priority || cur?.priority || '', rating: o.rating,
      status: cur?.status === 'paused' && /AUTO_FREEZE/.test(cur.note || '') ? cur.status : 'pending',
      note: cur?.status === 'paused' && /AUTO_FREEZE/.test(cur.note || '') ? cur.note : '',
    });
    added++;
  }
  if (added) say('order', added, 'đơn đã nạp');
  if (!data.orders.length && !data.accounts.length) throw new Error('Input không có đơn/account nào để chạy');

  // 4) kiểm tra cấu hình tối thiểu
  const missing = [];
  if (!c.spreadsheetId) missing.push('spreadsheetId / SPREADSHEET_ID');
  if (!c.llm || !c.llm.apiKey) missing.push('LLM_API_KEY');
  if (missing.length) throw new Error('Thiếu cấu hình: ' + missing.join(', ') + ' (xem config.yaml/.env)');

  // 5) chạy toàn bộ pipeline
  const dry = !!a.dry || !!data.options.dry;
  const beforeJobs = new Set(C.read('jobs').map(j => j.jobId));
  const cycleArgs = { dry, anytime: !!a.anytime || !!data.options.anytime, burst: !!a.burst || !!data.options.burst, mock: !!a.mock, check: !!a.check, 'no-gen': !!a['no-gen'] };
  await cycle(c, cycleArgs);
  if (dry) {
    // Dry chỉ lập kế hoạch: huỷ các job vừa tạo để không treo hàng đợi.
    for (const j of C.read('jobs')) if (!beforeJobs.has(j.jobId) && j.status === 'queued') C.upsert('jobs', x => x.jobId, { ...j, status: 'cancelled', note: 'dry run', finishedAt: new Date().toISOString() });
  }

  // 6) chốt sổ
  const rep = await report();
  const summary = {
    ok: !!(rep && rep.verdict && rep.verdict.ok),
    input: data.source,
    orders: data.orders.length,
    accounts_imported: data.accounts.length,
    proxies_added: data.proxies.length,
    jobs: rep && rep.jobs,
    reviews: rep && rep.reviews,
    verdict: rep && rep.verdict,
    ms: Date.now() - t0,
    log: logger.file(),
  };
  say(JSON.stringify(summary, null, 2));
  if (!summary.ok) process.exitCode = 2;
  return summary;
}


async function reauditCmd(c, a) {
  if (!a.locked) lock();
  const px = proxies();
  if (!px.length) throw new Error('cần proxy sống trong proxies.txt');
  const aliases = a.alias ? [String(a.alias)] : C.read('queue').map(q => q.alias);
  const done = { checked: 0, deleted: 0, failed: 0, reposted: 0 };
  const affected = new Set();

  // 1) Xác minh trạng thái live cho mọi review chưa xoá của các map.
  for (const alias of aliases) {
    const rs = C.read('reviews').filter(r => r.alias === alias && r.state !== 'deleted' && r.encid);
    if (!rs.length) continue;
    let v = [];
    try { v = await C.verify(px[0], alias, rs.map(r => r.encid)); } catch (e) { log('reaudit', 'verify_fail', { alias, err: e.message }); continue; }
    for (const x of v) {
      const r = C.find('reviews', y => y.encid === x.encid);
      if (r && x.state && x.state !== r.state) C.upsert('reviews', y => y.encid, { ...r, state: x.state, verifiedAt: new Date().toISOString() });
    }
  }

  // 2) Review bị lọc/xoá → xoá trên Yelp bằng flow login chuẩn (runJobs + job.remove).
  const targets = C.read('reviews').filter(r => aliases.includes(r.alias) && ['filtered', 'removed'].includes(r.state) && r.encid && r.email);
  done.checked = targets.length;
  if (a.dry) {
    for (const r of targets) say('DRY', r.alias, r.encid, r.email, r.state);
  } else if (targets.length) {
    const delJobs = [];
    for (const r of targets) {
      const acc = C.find('accounts', x => x.email === r.email);
      if (!acc || !acc.pass) { done.failed++; log('reaudit', 'no_cred', { encid: r.encid, email: r.email }); continue; }
      const biz = (C.find('queue', x => x.alias === r.alias) || {}).encid || r.biz || '';
      delJobs.push({ jobId: 'rd_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), alias: r.alias, biz, email: acc.email, pass: acc.pass, rating: r.rating || 5, text: '', encid: r.encid, remove: true });
    }
    if (delJobs.length) {
      for (let round = 0; round < 3; round++) {
        const left = delJobs.filter(j => { const rv = C.find('reviews', x => x.encid === j.encid); return rv && ['filtered', 'removed'].includes(rv.state); });
        if (!left.length) break;
        await runJobs(c, left);
      }
    }
    for (const r of targets) {
      const cur = C.find('reviews', x => x.encid === r.encid);
      if (cur && cur.state === 'deleted') { done.deleted++; affected.add(r.alias); }
    }
    done.failed = targets.length - done.deleted;
  }

  // 3) Đăng lại: nới maxJobsPerOrder + gap ngắn trong lượt này.
  if (affected.size) {
    const keep = { max: c.options.maxJobsPerOrder, gap: c.options.postGapMinutes };
    c.options = { ...c.options, maxJobsPerOrder: 0, postGapMinutes: Number(c.options.reauditGapMinutes ?? 1) };
    try {
      for (let round = 0; round < 4; round++) {
        await prefetchTexts(c).catch(e => log('reaudit', 'gen_fail', { err: e.message }));
        const jobs = await plan(c);
        if (!jobs.length) break;
        await runJobs(c, jobs);
        done.reposted += C.read('jobs').filter(j => jobs.some(x => x.jobId === j.jobId) && j.status === 'done').length;
      }
    } finally { c.options = { ...c.options, maxJobsPerOrder: keep.max, postGapMinutes: keep.gap }; }
    await verifyList(C.read('reviews').filter(r => affected.has(r.alias) && r.state === 'pending')).catch(() => {});
    await sheetPush(c);
  }
  C.metaSet('last_reaudit', new Date().toISOString());
  say(JSON.stringify({ ok: a.dry ? true : done.deleted === done.checked, ...done, maps: [...affected] }, null, 2));
  if (done.failed) process.exitCode = 2;
  return done;
}


async function main() {
  const a = args(process.argv.slice(2)), cmd = a._[0] || 'help';
  logger.init({ level: a['log-level'] || process.env.LOG_LEVEL, dir: a['log-dir'] || process.env.LOG_DIR, file: a['log-file'] });
  let c;
  try { c = cfg(a); } catch (e) { logger.error('config: ' + e.message); process.exit(1); }
  if (c && c._errors && c._errors.length) for (const e of c._errors) logger.warn('config: ' + e);
  process.on('exit', () => { try { C.DB.flush(); } catch (e) {} });
  process.on('uncaughtException', e => { logger.error('FATAL uncaught ' + (e.stack || e.message)); process.exit(1); });
  process.on('unhandledRejection', e => { logger.warn('unhandled rejection', e && e.stack || e); });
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
      case 'run': return await runCmd(c, a);
      case 'reaudit': return await reauditCmd(c, a);
      case 'maintain': return say(JSON.stringify(await require('../lib/maintenance').run(c), null, 2));
      case 'prune': return say(JSON.stringify(require('../lib/maintenance').pruneData(c), null, 2));
      case 'vacuum': return say(JSON.stringify({ ok: C.DB.vacuum(), size_mb: Math.round(C.DB.size() / 1e6) }, null, 2));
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
      default: say('run --input <file> | reaudit [--dry] [--alias] | doctor | maintain | prune | vacuum | sheet-init | sheet-pull | sheet-push | sync | db [--rebuild|--vacuum] | account-import | account-valid --email | account-pass --email | secure-on/off | check [--recheck] | queue-add | cycle [--dry|--mock|--no-gen|--anytime|--burst] | alerts [--test] | dashboard [--port] | monitor | restore --file | delete --force | export/import | report');
    }
  } catch (e) { logger.error('FATAL ' + (e.stack || e.message)); process.exit(1); }
}

if (require.main === module) main();

module.exports = { main, cfg, args, proxies, healthMark, resolve, plan, apply, freeAccounts, prefetchTexts, sheetPull, sheetInit, sheetPush, runCheck, runJobs, verifyList, monitor, report, addMap, importAccounts, importAccountLines, writeProxies, lock, cleanTemp, maintain, cycle };

