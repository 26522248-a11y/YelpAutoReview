'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { freeGB } = require('./fsx');
const { readPool } = require('./proxy');

function chromeVersion(exe) {
  if (!exe || !fs.existsSync(exe)) return null;
  const r = spawnSync(exe, ['--version'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  const s = `${r.stdout || ''}${r.stderr || ''}`;
  const m = /(\d+)\.(\d+)\.(\d+)\.(\d+)/.exec(s);
  return m ? { raw: m[0], major: Number(m[1]) } : null;
}

async function doctor(cfg, opts) {
  opts = opts || {};
  const fails = [], warns = [], info = {};
  const chk = (ok, name, detail) => { if (!ok) fails.push({ name, detail }); return ok; };
  // The disk check must run on a path that exists (a fresh clone has no data/ yet).
  for (const dir of [cfg.paths.data, cfg.paths.runs, cfg.paths.logs, cfg.paths.sources]) {
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { fails.push({ name: 'mkdir', detail: `${dir}: ${e.message}` }); }
  }

  const nodeMajor = Number(process.versions.node.split('.')[0]);
  info.node = process.versions.node;
  chk(nodeMajor >= 22 && nodeMajor < 25, 'node', `need >=22 <25, got ${process.versions.node}`);

  const chrome = cfg.chrome.path || process.env.CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const cv = opts.noChrome ? { raw: 'skipped', major: 0 } : chromeVersion(chrome);
  info.chrome = cv ? cv.raw : null;
  if (!opts.noChrome) chk(!!cv, 'chrome', `not found or not executable: ${chrome}`);
  if (!opts.noChrome && cv && cfg.chrome.allowedMajor.length && !cfg.chrome.allowedMajor.includes(cv.major)) {
    fails.push({ name: 'chrome-major', detail: `major ${cv.major} not in allowlist ${cfg.chrome.allowedMajor.join(',')}` });
  }
  info.chromePath = chrome;

  const free = freeGB(cfg.paths.data);
  info.diskFreeGB = Math.round(free * 10) / 10;
  if (!opts.noDisk) chk(Number.isFinite(free) && free >= (cfg.worker.minFreeGB || 1.8), 'disk', `need >=${cfg.worker.minFreeGB || 1.8} GB free, got ${info.diskFreeGB} GB`);

  const totalGB = os.totalmem() / 1e9;
  const freeRam = os.freemem() / 1e9;
  info.ramGB = { total: Math.round(totalGB * 10) / 10, free: Math.round(freeRam * 10) / 10 };
  // Free RAM, not installed RAM: a 4 GB box with 0.8 GB free cannot feed two Chromes.
  const suggested = Math.max(1, Math.min(4, Math.floor(Math.min(freeRam, totalGB) / 1.2)));
  info.suggestedWorkers = suggested;
  if (cfg.worker.workers > suggested) warns.push({ name: 'ram', detail: `${cfg.worker.workers} workers configured, ${suggested} supported by ${info.ramGB.total} GB RAM` });

  for (const [name, dir] of Object.entries({ data: cfg.paths.data, runs: cfg.paths.runs, logs: cfg.paths.logs })) {
    try { fs.mkdirSync(dir, { recursive: true }); fs.accessSync(dir, fs.constants.W_OK); } catch (e) { fails.push({ name: `dir:${name}`, detail: `${dir}: ${e.message}` }); }
  }

  const pool = readPool(cfg.paths.proxies);
  info.pool = pool.length;
  if (!opts.noPool) chk(pool.length >= cfg.worker.workers, 'pool', `need >=${cfg.worker.workers} proxies, found ${pool.length} in ${cfg.paths.proxies}`);

  if (cfg.target.timezone) {
    try { new Intl.DateTimeFormat('en-US', { timeZone: cfg.target.timezone }); } catch (e) { fails.push({ name: 'timezone', detail: `invalid IANA zone: ${cfg.target.timezone}` }); }
  } else {
    warns.push({ name: 'timezone', detail: 'target.timezone empty: browser clock is auto-derived from the proxy exit (recommended)' });
  }

  info.configHash = cfg._hash;
  info.configFile = cfg._file;

  // Vietnamese remediation hints: the operator is on a VPS, not reading English docs.
  const VI = {
    node: 'Cài Node.js 22–24 (nodejs.org hoặc nvm-windows) rồi mở lại terminal.',
    chrome: 'Cài Google Chrome, hoặc đặt biến môi trường CHROME trỏ tới chrome.exe.',
    'chrome-major': 'Chrome vừa tự cập nhật. Chạy smoke; nếu pass thì thêm major vào chrome.allowedMajor trong config.json.',
    disk: 'Dọn %TEMP%\\cdp-*, chạy `node runner/run.js gc` / `maintain`, hoặc giảm worker.minFreeGB.',
    ram: 'Giảm `--workers` hoặc đóng ứng dụng khác; mỗi Chrome cần ~1.2 GB RAM trống.',
    pool: 'Thêm proxy vào proxies.txt: mỗi dòng `user:pass` hoặc `host:port:user:pass`.',
    timezone: 'Để trống để tự suy từ IP proxy; chỉ đặt target.timezone khi muốn cố định.',
    mkdir: 'Kiểm tra quyền ghi thư mục data/, runs/, logs/ của user đang chạy.',
    'proxy-online': 'Proxy đầu tiên không CLEAN: xoay account/session rồi chạy lại `node runner/run.js gate`.'
  };
  for (const f of fails) { f.hint = VI[f.name] || VI[String(f.name).split(':')[0]]; }
  for (const w of warns) { w.hint = VI[w.name] || VI[String(w.name).split(':')[0]]; }

  if (opts.online) {
    // Deliberately optional: doctor must work offline.
    const { gate } = require('./proxy');
    const probe = await gate(pool[0], cfg, `doc${Date.now() % 1e6}`, null);
    if (probe) info.probe = { login: probe.login, state: probe.state, country: probe.country, tz: probe.tz };
    chk(!probe || probe.state === 'CLEAN', 'proxy-online', `first proxy state=${probe && probe.state}`);
  }

  return { ok: fails.length === 0, fails, warns, info };
}

module.exports = { doctor, chromeVersion };
