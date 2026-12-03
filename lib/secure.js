'use strict';
// DPAPI (Windows, CurrentUser): che config.json / proxies.txt khi không chạy.
// Không dùng cho state.db vì SQLite cần file plaintext khi mở.
const fs = require('fs'), os = require('os'), path = require('path'), { execFileSync } = require('child_process');

function ps(script) {
  execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: ['ignore', 'ignore', 'pipe'] });
}
function run(buf, mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yar-dpapi-'));
  const a = path.join(dir, 'in'), b = path.join(dir, 'out');
  try {
    fs.writeFileSync(a, buf);
    ps(`Add-Type -AssemblyName System.Security; $b=[IO.File]::ReadAllBytes('${a}'); $p=[Security.Cryptography.ProtectedData]::${mode}($b,$null,'CurrentUser'); [IO.File]::WriteAllBytes('${b}',$p)`);
    return fs.readFileSync(b);
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} }
}
const protect = buf => run(buf, 'Protect');
const unprotect = buf => run(buf, 'Unprotect');

function seal(file, enc) {
  if (!fs.existsSync(file)) return false;
  fs.writeFileSync(enc, protect(fs.readFileSync(file)));
  fs.unlinkSync(file);
  return true;
}
function open(enc, file) {
  if (!fs.existsSync(enc)) return false;
  fs.writeFileSync(file, unprotect(fs.readFileSync(enc)));
  fs.unlinkSync(enc);
  return true;
}
module.exports = { protect, unprotect, seal, open };
