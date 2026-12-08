'use strict';
// Pre-flight: kiểm tra môi trường trước khi chạy, fail-fast với gợi ý tiếng Việt.
const fs = require('fs'), os = require('os'), path = require('path');
const { execFileSync } = require('child_process');
const C = require('../../autoreview/lib/core');

function check(fn) { try { return fn(); } catch (e) { return { ok: false, value: e.message }; } }

function diskFree(dir) {
  try { const s = fs.statfsSync(dir); return s.bavail * s.bsize / 1e9; } catch (e) { return -1; }
}

function chromeVersion(exe) {
  try {
    const out = execFileSync(exe, ['--version'], { encoding: 'utf8', timeout: 8000, windowsHide: true });
    const m = /(\d+)\./.exec(out);
    return { ok: true, value: out.trim(), major: m ? Number(m[1]) : 0 };
  } catch (e) { return { ok: false, value: String(e.message || e), major: 0 }; }
}

function writable(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); const f = path.join(dir, '.w-' + process.pid); fs.writeFileSync(f, '1'); fs.unlinkSync(f); return true; } catch (e) { return false; }
}

function doctor(o = {}) {
  const out = [];
  const add = (name, ok, value, hint, fatal = true) => out.push({ name, ok: !!ok, value, hint: ok ? '' : hint, fatal });

  const major = Number(process.versions.node.split('.')[0]);
  add('node', major >= 22 && major < 26, process.version, 'Cài Node 22 LTS hoặc 24 (nvm install 22). Node 26+ chưa được test.');

  const chromeExe = process.env.CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  add('chrome_file', fs.existsSync(chromeExe), chromeExe, 'Cài Google Chrome hoặc đặt biến môi trường CHROME=<đường dẫn chrome.exe>.');
  if (fs.existsSync(chromeExe)) {
    const v = chromeVersion(chromeExe);
    add('chrome_version', v.ok, v.value, 'Không chạy được chrome --version; kiểm tra quyền thực thi.');
    if (o.chromeMajor) add('chrome_major', v.major === Number(o.chromeMajor), v.major, `Chrome đã đổi major (${v.major} != ${o.chromeMajor}). Chạy lại test smoke trước khi chạy lô lớn.`);
  }

  add('data_dir', writable(o.dataDir || C.DIR), o.dataDir || C.DIR, 'Không ghi được thư mục data. Kiểm tra quyền/ổ đĩa/antivirus.');
  add('temp_dir', writable(os.tmpdir()), os.tmpdir(), 'Không ghi được %TEMP%. Đặt TEMP sang ổ còn trống.');
  const free = diskFree(o.dataDir || C.DIR);
  add('disk_free_gb', free > Number(o.minDiskGB ?? 1.5), +free.toFixed(2), 'Cần > 1.5 GB trống cho Chrome profile + log + cache. Dọn %TEMP%/cache hoặc đổi ổ.');
  const ram = os.freemem() / 1e9;
  add('ram_free_gb', ram > Number(o.minRamGB ?? 0.4), +ram.toFixed(2), 'Cần > 0.4 GB RAM trống. Giảm --lanes hoặc đóng ứng dụng khác.');

  add('proxies', (o.proxies || []).length > 0, `${(o.proxies || []).length} proxy`, 'Tạo proxies.txt (mỗi dòng user:pass hoặc host:port:user:pass) hoặc đặt PROXIES_FILE.');
  const acc = C.read('accounts') || [];
  const withSession = acc.filter(a => a.session && Array.isArray(a.session.cookies) && a.session.cookies.length).length;
  add('accounts', acc.length > 0, `${acc.length} account / ${withSession} có session`, 'Import account: node pipeline/cli.js import --file inbox.txt', false);
  add('sessions', withSession > 0, `${withSession}`, 'Chưa có session — lần đầu sẽ phải login farm (chậm hơn nhưng tự động).', false);
  const c = o.c || {};
  add('llm', !!(c.llm && c.llm.apiKey), c.llm ? c.llm.model : 'thiếu', 'Thêm LLM_API_KEY vào .env nếu muốn tự sinh nội dung review.', false);
  add('sheet', !c.spreadsheetId || !!c.credentialsPath, c.spreadsheetId ? 'có cấu hình' : 'tắt', 'Đặt SPREADSHEET_ID + GOOGLE_APPLICATION_CREDENTIALS trong .env nếu muốn đồng bộ Sheet.', false);
  add('encoding', true, 'UTF-8 (write/read utf8)', '');

  const lock = o.lockFile && fs.existsSync(o.lockFile) ? fs.readFileSync(o.lockFile, 'utf8').trim() : '';
  let lockAlive = false;
  if (lock) { try { const j = JSON.parse(lock); process.kill(Number(j.pid || lock), 0); lockAlive = true; } catch (e) { try { process.kill(Number(lock), 0); lockAlive = true; } catch (e2) {} } }
  add('lock', !lockAlive, lock ? (lockAlive ? 'pid đang chạy' : 'stale') : 'trống', 'Tiến trình khác đang giữ lock. Đợi hoặc xoá lock nếu pid đã chết.');

  return { ok: out.every(x => !x.fatal || x.ok), items: out };
}

module.exports = { doctor };
