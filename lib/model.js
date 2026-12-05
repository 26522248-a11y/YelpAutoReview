'use strict';
// Pure helpers dùng chung: ngày giờ, hạn mức, trạng thái, chọn worker.
const C = require('./core'), GEO = require('./geo'), os = require('os');
const logger = require('./logger');

const log = (stage, status, detail) => { C.append('events', { stage, status, detail }); logger.fileLog('info', `[${stage}] ${status}`, detail); if (process.env.VERBOSE) console.log(status, stage, detail || ''); };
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

// ---------- hardening: trust account, business health, geo ----------
const tzOffset = tz => {
  try {
    const d = new Date(), s = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'shortOffset' }).formatToParts(d).find(p => p.type === 'timeZoneName').value;
    const m = s.match(/GMT([+-]\d{1,2})(?::(\d{2}))?/i); if (!m) return 0;
    return Number(m[1]) + (m[1][0] === '-' ? -1 : 1) * Number(m[2] || 0) / 60;
  } catch (e) { return null; }
};
const geoCompatible = (bizTz, proxyTz, maxDiff = 1) => {
  if (!bizTz || !proxyTz) return true;
  const a = tzOffset(bizTz), b = tzOffset(proxyTz);
  if (a == null || b == null) return true;
  return Math.abs(a - b) <= Number(maxDiff);
};
// Hạng account: solid (>=10 review hoặc avatar+>=3), ok (>=3), weak (<3), unknown (chưa check).
const trustOf = a => {
  const r = Number(a.stats?.reviews || 0), ph = Number(a.stats?.photos || 0), fr = Number(a.stats?.friends || 0);
  if (!a.stats || (!a.checkedAt && !a.lastLoginAt)) return 'unknown';
  if (r >= 10 || (a.stats.avatar && r >= 3) || (r >= 5 && ph >= 2) || (r >= 3 && fr >= 10)) return 'solid';
  if (r >= 3) return 'ok';
  return 'weak';
};
const canPost = (a, c = {}) => {
  const min = Number(c.options?.minProfileReviews ?? 3);
  const tier = trustOf(a);
  if (tier === 'unknown') return { ok: true, tier };
  return { ok: Number(a.stats?.reviews || 0) >= min || !!a.stats?.avatar, tier };
};
// Sức khoẻ business: chỉ đóng băng khi tỉ lệ lọc > ngưỡng (mặc định 70%) với đủ mẫu.
function businessHealth(alias, c = {}) {
  const days = Number(c.options?.nrFreezeDays ?? 7);
  const minRev = Number(c.options?.nrFreezeMinReviews ?? 3);
  const rateCut = Number(c.options?.nrFreezeRate ?? 0.7);
  const hours = Number(c.options?.nrFreezeHours ?? 72);
  const cut = Date.now() - days * 864e5;
  const rev = C.read('reviews').filter(r => r.alias === alias && r.postedAt && new Date(r.postedAt).getTime() > cut);
  const bad = rev.filter(r => ['filtered', 'removed'].includes(r.state)).length;
  const rate = rev.length ? bad / rev.length : 0;
  const frozen = rev.length >= minRev && rate > rateCut;
  return { recent: rev.length, bad, rate, frozen, until: frozen ? new Date(Date.now() + hours * 3600e3).toISOString() : null };
}

module.exports = { log, hitOf, needOf, perDayOf, dayKey, hourInTz, peakWindows, inPeak, peakText, todayCount, statusText, stateText, autoWorkers, perIpNow, tzOffset, geoCompatible, trustOf, canPost, businessHealth };
