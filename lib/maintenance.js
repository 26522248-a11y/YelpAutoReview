'use strict';
// Bảo trì định kỳ: retention dữ liệu, nén DB, dọn log/temp. Chạy đầu mỗi cycle.
const fs = require('fs');
const path = require('path');
const os = require('os');
const C = require('./core');
const logger = require('./logger');

const logDir = () => path.resolve(process.env.LOG_DIR || path.join(__dirname, '..', 'logs'));

function cleanupLogs(c) {
  const dir = logDir();
  const days = Number(c.retention?.logsDays ?? 14);
  const cut = Date.now() - days * 864e5;
  let n = 0, freed = 0;
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!/\.log$/i.test(f)) continue;
      const p = path.join(dir, f);
      const st = fs.statSync(p);
      if (st.mtimeMs < cut) { freed += st.size; fs.unlinkSync(p); n++; }
    }
  } catch (e) {}
  return { removed: n, mb: Math.round(freed / 1e6) };
}

function pruneData(c) {
  const r = c.retention || {};
  const now = Date.now();
  const cut = days => Date.now() - Number(days) * 864e5;
  const stat = {};

  // events: giữ N ngày (mặc định 30)
  stat.events = C.DB.prune('events', e => !e.ts || new Date(e.ts).getTime() >= cut(r.eventsDays ?? 30));

  // jobs: giữ QUEUED vĩnh viễn; job đã chốt giữ N ngày (mặc định 90)
  stat.jobs = C.DB.prune('jobs', j => !j.finishedAt || j.status === 'queued' || new Date(j.finishedAt).getTime() >= cut(r.jobsDays ?? 90));

  // checkruns: N ngày (mặc định 30)
  stat.checkruns = C.DB.prune('checkruns', x => !x.ts || new Date(x.ts).getTime() >= cut(r.checkrunsDays ?? 30));

  // proxyHealth: quên proxy không dùng N ngày (mặc định 30)
  stat.proxyHealth = C.DB.prune('proxyHealth', x => !x.lastAt || new Date(x.lastAt).getTime() >= cut(r.proxyDays ?? 30));

  // queue: cap texts (tránh mảng phình) + cap note
  let capped = 0;
  for (const q of C.read('queue')) {
    const texts = Array.isArray(q.texts) ? q.texts.slice(-20) : q.texts;
    const note = String(q.note || '').slice(0, 300);
    if ((Array.isArray(q.texts) && q.texts.length > 20) || String(q.note || '').length > 300) {
      C.upsert('queue', x => x.id, { ...q, texts, note });
      capped++;
    }
  }
  stat.queueCapped = capped;
  return stat;
}

function vacuumIfDue(c) {
  const days = Number(c.retention?.vacuumDays ?? 7);
  const last = C.metaGet('last_vacuum');
  if (last && nowMinus(last) < days * 864e5) return false;
  const before = C.DB.size();
  const ok = C.DB.vacuum();
  const after = C.DB.size();
  C.metaSet('last_vacuum', new Date().toISOString());
  logger.info('maint vacuum', { ok, before_mb: Math.round(before / 1e6), after_mb: Math.round(after / 1e6) });
  return { ok, freedMb: Math.max(0, Math.round((before - after) / 1e6)) };
}
const nowMinus = iso => Date.now() - new Date(iso).getTime();

function cleanupTemp() {
  const cut = Date.now() - 2 * 3600e3;
  let n = 0;
  try {
    for (const d of fs.readdirSync(os.tmpdir())) {
      if (!/^(yar\d|cdp-|cy\d)/.test(d)) continue;
      const p = path.join(os.tmpdir(), d);
      try { if (fs.statSync(p).mtimeMs < cut) { fs.rmSync(p, { recursive: true, force: true }); n++; } } catch (e) {}
    }
  } catch (e) {}
  return n;
}

async function run(c) {
  const out = {};
  try { out.logs = cleanupLogs(c); } catch (e) { logger.warn('maint logs: ' + e.message); }
  try { out.pruned = pruneData(c); } catch (e) { logger.warn('maint prune: ' + e.message); }
  try { out.temp = cleanupTemp(); } catch (e) {}
  try { out.vacuum = vacuumIfDue(c); } catch (e) { logger.warn('maint vacuum: ' + e.message); }
  try { C.DB.flush(); } catch (e) {}
  out.db = C.DB.counts();
  out.sizeMb = Math.round(C.DB.size() / 1e6);
  return out;
}

module.exports = { run, pruneData, cleanupLogs, cleanupTemp, vacuumIfDue };
