'use strict';
// Chủ động nhắn chủ khi tool bị chặn: thiếu account / proxy / quyền mail / đĩa / LLM.
// Kênh: tab Tổng quan (luôn), data/NEEDS.txt (luôn), ntfy / Telegram / webhook (nếu cấu hình).
const fs = require('fs'), path = require('path');
const C = require('./core');

const ROOT = path.join(__dirname, '..');
const FILE = path.join(C.DIR, 'NEEDS.txt');

function collect(cfg = {}) {
  const acc = C.read('accounts'), qs = C.read('queue'), jobs = C.read('jobs');
  const out = [];
  const add = (key, level, text, ask) => out.push({ key, level, text, ask });
  const valid = acc.filter(a => a.state === 'valid');
  const pend = qs.filter(q => ['pending', 'running', 'no_account', 'waiting', 'off_peak'].includes(q.status));

  // 1. Đơn không còn account nào chưa review map đó.
  for (const q of qs.filter(q => q.status === 'no_account')) {
    const vip = /^vip$/i.test(String(q.priority || '').trim());
    add('noacc:' + q.alias, 'high',
      `Đơn "${q.name || q.alias}" thiếu account ${vip ? 'VIP' : 'thường'} chưa review map này.`,
      `Gửi thêm email:pass ${vip ? 'VIP' : 'thường'} (hoặc đổi cột Ưu tiên) rồi để tool chạy tiếp.`);
  }

  // 2. Kho account tổng quá mỏng so với số đơn đang chờ.
  const minValid = Number(cfg.notify?.minValidAccounts ?? 10);
  if (pend.length && valid.length < minValid) {
    add('pool', 'high', `Kho chỉ còn ${valid.length} account dùng được (ngưỡng ${minValid}).`,
      'Gửi thêm email:pass, hoặc xác nhận email cho các account đang kẹt.');
  }

  // 3. Account bị Yelp đòi xác nhận email (có thể do IP bẩn, không hẳn account chết).
  const unc = acc.filter(a => a.state === 'unconfirmed').length;
  if (unc) {
    add('email', 'info', `${unc} account bị Yelp đòi xác nhận email.`,
      'Nếu có quyền hộp mail: gửi mail:pass (IMAP) để tool tự xác nhận; không thì xác nhận tay rồi báo lại.');
  }

  // 4. Proxy: quá ít hoặc lỗi gate dồn dập trong 24h.
  let px = 0;
  try { px = fs.readFileSync(path.join(ROOT, 'proxies.txt'), 'utf8').split(/\r?\n/).filter(l => l.trim() && !l.trim().startsWith('#')).length; } catch (e) {}
  if (pend.length && px < 3) {
    add('proxy', 'high', `Chỉ còn ${px} proxy trong proxies.txt.`,
      'Gửi thêm proxy (host:port:user:pass) hoặc nạp quota Oxylabs.');
  }
  const ev = C.read('events').filter(e => Date.now() - new Date(e.ts).getTime() < 864e5 &&
    (/gate_fail|pool_dead|exit_bad|407/.test(String(e.status || '')) || /407/.test(String(e.detail || ''))));
  if (ev.length >= 3) {
    add('proxyfail', 'high', `${ev.length} lần proxy lỗi/hết quota trong 24h.`,
      'Kiểm tra quota Oxylabs hoặc gửi proxy mới.');
  }

  // 5. Đĩa.
  try {
    const st = fs.statfsSync('C:'), gb = st.bavail * st.bsize / 1e9;
    if (gb < 2.5) add('disk', 'high', `Đĩa chỉ còn ${gb.toFixed(1)} GB.`, 'Dọn đĩa hoặc mở rộng ổ; dưới 2 GB Chrome sẽ treo.');
  } catch (e) {}

  // 6. LLM / nội dung.
  if (cfg.options?.autoGen !== false && !cfg.llm?.apiKey) {
    add('llm', 'high', 'Thiếu llm.apiKey nên không sinh được nội dung review.', 'Gửi API key hoặc bật lại sinh nội dung.');
  }
  const needText = qs.filter(q => q.status === 'need_texts').length;
  if (needText) {
    add('texts', 'high', `${needText} đơn thiếu nội dung review.`, 'Dán nội dung vào cột Nội dung hoặc bật LLM.');
  }

  // 7. Job lỗi dồn dập.
  const fail = jobs.filter(j => j.status === 'failed' && j.finishedAt && Date.now() - new Date(j.finishedAt).getTime() < 864e5).length;
  if (fail >= 3) add('jobfail', 'info', `${fail} job lỗi trong 24h.`, 'Xem tab Kết quả / Ghi chú rồi quyết định chạy lại.');

  // 8. Hết việc: xin đơn mới.
  if (!pend.length && !qs.some(q => q.status === 'paused')) {
    add('orders', 'info', 'Không có đơn nào đang chờ.', 'Thêm Link map + Tổng số bài vào tab Đơn nếu muốn đăng tiếp.');
  }

  return out;
}

function write(needs) {
  const stamp = new Date().toLocaleString('vi-VN');
  const body = needs.length
    ? `CẦN BẠN — ${stamp}\n\n` + needs.map(x => `[${x.level === 'high' ? 'GẤP' : 'THÔNG TIN'}] ${x.text}\n  → ${x.ask}`).join('\n\n') + '\n'
    : `KHÔNG CẦN GÌ — ${stamp}\nTool đủ account/proxy/đĩa để chạy.\n`;
  try { fs.writeFileSync(FILE, body); } catch (e) {}
  return body;
}

function fresh(cfg, needs) {
  const hours = Number(cfg.notify?.cooldownHours ?? 6);
  const cut = Date.now() - hours * 3600e3;
  return needs.filter(x => {
    const t = C.metaGet('notify:' + x.key);
    const ts = t ? new Date(t).getTime() : 0;
    return !ts || ts < cut;
  });
}

async function send(cfg, needs) {
  const n = cfg.notify || {}, sent = [], errs = [];
  const title = 'YelpAutoReview cần bạn';
  const text = title + ':\n' + needs.map(x => (x.level === 'high' ? '🔴 ' : 'ℹ️ ') + x.text + '\n   → ' + x.ask).join('\n');
  const timeout = 10000;
  if (n.ntfy?.topic) {
    try {
      const url = String(n.ntfy.url || 'https://ntfy.sh').replace(/\/+$/, '') + '/' + n.ntfy.topic;
      const h = { 'Title': title, 'Priority': needs.some(x => x.level === 'high') ? 'high' : 'default', 'Tags': 'warning' };
      if (n.ntfy.token) h['Authorization'] = 'Bearer ' + n.ntfy.token;
      const r = await fetch(url, { method: 'POST', headers: h, body: text, signal: AbortSignal.timeout(timeout) });
      if (r.ok) sent.push('ntfy'); else errs.push('ntfy ' + r.status);
    } catch (e) { errs.push('ntfy ' + e.message.slice(0, 60)); }
  }
  if (n.telegram?.token && n.telegram?.chatId) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${n.telegram.token}/sendMessage`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: n.telegram.chatId, text, disable_web_page_preview: true }),
        signal: AbortSignal.timeout(timeout),
      });
      if (r.ok) sent.push('telegram'); else errs.push('telegram ' + r.status);
    } catch (e) { errs.push('telegram ' + e.message.slice(0, 60)); }
  }
  if (n.webhook?.url) {
    try {
      const r = await fetch(n.webhook.url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, text, needs }),
        signal: AbortSignal.timeout(timeout),
      });
      if (r.ok) sent.push('webhook'); else errs.push('webhook ' + r.status);
    } catch (e) { errs.push('webhook ' + e.message.slice(0, 60)); }
  }
  return { sent, errs };
}

// Gọi mỗi lượt cycle: ghi file + sheet đã có; chỉ đẩy kênh ngoài khi có cái mới.
async function run(cfg, opts = {}) {
  const needs = collect(cfg);
  write(needs);
  if (!needs.length || cfg.notify?.enabled === false) return { needs, sent: [], fresh: [] };
  const list = opts.force ? needs : fresh(cfg, needs);
  if (!list.length) return { needs, sent: [], fresh: [] };
  const r = await send(cfg, list);
  const hasChannel = !!(cfg.notify?.ntfy?.topic || (cfg.notify?.telegram?.token && cfg.notify?.telegram?.chatId) || cfg.notify?.webhook?.url);
  if (r.sent.length || !hasChannel) for (const x of list) C.metaSet('notify:' + x.key, new Date().toISOString());
  return { needs, fresh: list, ...r };
}

module.exports = { FILE, collect, write, fresh, send, run };
