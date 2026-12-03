'use strict';
// Pure helpers dùng chung: ngày giờ, hạn mức, trạng thái, chọn worker.
const C = require('./core'), GEO = require('./geo'), os = require('os');

const log = (stage, status, detail) => { C.append('events', { stage, status, detail }); if (process.env.VERBOSE) console.log(status, stage, detail || ''); };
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

function autoWorkers(c) {
  if (process.env.WORKERS) return +process.env.WORKERS;
  const free = os.freemem() / 1e6;
  return Math.max(1, Math.min(c.workers || 4, Math.floor(free / 1200)));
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

module.exports = { log, hitOf, needOf, perDayOf, dayKey, hourInTz, peakWindows, inPeak, peakText, todayCount, statusText, stateText, autoWorkers, perIpNow };
