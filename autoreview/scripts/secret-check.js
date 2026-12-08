'use strict';
// Chặn commit lộ secret thật. Placeholder trong config.example.yaml/.env.example được bỏ qua.
const fs = require('fs'), { execSync } = require('child_process');
let files = [];
try { files = execSync('git ls-files', { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean); } catch (e) { process.exit(0); }
const bad = [];
for (const f of files) {
  if (/^(config\.json|proxies\.txt|inbox\.txt|hits\.txt)$/.test(f)) continue;
  let s = ''; try { s = fs.readFileSync(f, 'utf8'); } catch (e) { continue; }
  if (/oc_sk_[A-Za-z0-9_-]{20,}/.test(s)) bad.push(f + ': LLM API key');
  if (/customer-(resi|mobile)_[^:\s]+:[^\s]{6,}/.test(s)) bad.push(f + ': proxy credential');
  if (/-----BEGIN (RSA )?PRIVATE KEY-----/.test(s)) bad.push(f + ': private key');
}
if (bad.length) { console.error(bad.join('\n')); process.exit(1); }
console.log('secret check ok (' + files.length + ' files)');
