'use strict';
// Mã hoá backup at-rest (AES-256-GCM). Khoá nằm ở data/.backup-key — phải copy riêng
// khi chuyển máy; mất khoá là mất backup.
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const DIR = path.join(__dirname, '..', 'data');
const KEY = path.join(DIR, '.backup-key');
const MAGIC = Buffer.from('YAR1');

function key() {
  fs.mkdirSync(DIR, { recursive: true });
  if (!fs.existsSync(KEY)) fs.writeFileSync(KEY, crypto.randomBytes(32), { mode: 0o600 });
  return fs.readFileSync(KEY);
}
function encrypt(buf) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const body = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([MAGIC, iv, c.getAuthTag(), body]);
}
function decrypt(buf) {
  if (!buf.slice(0, 4).equals(MAGIC)) throw new Error('không phải file backup YAR');
  const iv = buf.slice(4, 16), tag = buf.slice(16, 32), body = buf.slice(32);
  const d = crypto.createDecipheriv('aes-256-gcm', key(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(body), d.final()]);
}
module.exports = { KEY, encrypt, decrypt };
