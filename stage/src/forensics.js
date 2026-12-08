'use strict';
// Forensics: lưu snapshot phản hồi khi SCHEMA_DRIFT / UNKNOWN_ERROR.
// Tự che cookie, password, token, email trước khi ghi đĩa.
const fs = require('fs'), path = require('path');
const { mask, now } = require('./util');

function redactText(s) {
  let t = String(s == null ? '' : s);
  t = t.replace(/(zss|ys|csrftok|hcaptcha_response)=([^;\s"']+)/gi, '$1=***');
  t = t.replace(/("?(?:password|pass|token|authorization|cookie|apiKey)"?\s*[:=]\s*")([^"]*)(")/gi, '$1***$3');
  t = t.replace(/(Set-Cookie:\s*[^=\s]+=)([^;\r\n]+)/gi, '$1***');
  t = t.replace(/\b([A-Za-z0-9._%+-]{2})[A-Za-z0-9._%+-]*(@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g, '$1***$2');
  return t;
}

class Forensics {
  constructor(dir, maxBytes = 200000) {
    this.dir = dir;
    this.maxBytes = Number(maxBytes) || 200000;
    fs.mkdirSync(this.dir, { recursive: true });
  }

  save({ itemId, stage, code, message, meta, body }) {
    const ts = new Date();
    const name = `${ts.toISOString().replace(/[:.]/g, '-')}-${stage}-${String(itemId || 'na').slice(0, 12)}-${code}.json`;
    const file = path.join(this.dir, name);
    let text = typeof body === 'string' ? body : JSON.stringify(body == null ? '' : body);
    if (Buffer.byteLength(text) > this.maxBytes) text = text.slice(0, this.maxBytes) + '\n...[truncated]';
    const rec = {
      at: ts.toISOString(), itemId, stage, code,
      message: String(message || '').slice(0, 1000),
      meta: mask(meta || {}),
      body: redactText(text),
    };
    try { fs.writeFileSync(file, JSON.stringify(rec, null, 1)); } catch (e) { return null; }
    // Giữ tối đa 500 snapshot gần nhất.
    try {
      const files = fs.readdirSync(this.dir).filter(f => f.endsWith('.json')).sort();
      for (const f of files.slice(0, Math.max(0, files.length - 500))) { try { fs.unlinkSync(path.join(this.dir, f)); } catch (e) {} }
    } catch (e) {}
    return file;
  }
}

module.exports = { Forensics, redactText };
