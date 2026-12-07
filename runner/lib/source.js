'use strict';
const fs = require('fs');
const { sha256 } = require('./fsx');

const MAX_EMAIL = 254;
const MAX_PASS = 512;

// Lists come from many places (Windows tools, macOS exports, concatenated dumps).
// Guessing UTF-8 silently turned CP1252/UTF-16 passwords into mojibake, which then
// looked like "wrong password" for every row in the file.
function decode(buf) {
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    return { encoding: 'utf-8-bom', text: buf.slice(3).toString('utf8') };
  }
  if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) {
    return { encoding: 'utf-16le-bom', text: buf.slice(2).toString('utf16le') };
  }
  if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
    const swapped = Buffer.from(buf.slice(2));
    swapped.swap16();
    return { encoding: 'utf-16be-bom', text: swapped.toString('utf16le') };
  }
  // No BOM: UTF-16LE ASCII text is full of NUL bytes at odd offsets.
  const sample = buf.slice(0, Math.min(buf.length, 4096));
  let oddNul = 0, evenNul = 0;
  for (let i = 0; i < sample.length; i++) if (sample[i] === 0) { if (i % 2) oddNul++; else evenNul++; }
  if (oddNul > sample.length / 8) return { encoding: 'utf-16le-heuristic', text: buf.toString('utf16le') };
  if (evenNul > sample.length / 8) {
    const swapped = Buffer.from(buf); swapped.swap16();
    return { encoding: 'utf-16be-heuristic', text: swapped.toString('utf16le') };
  }
  return { encoding: 'utf-8', text: buf.toString('utf8') };
}

function lineEnding(text) {
  const crlf = (text.match(/\r\n/g) || []).length;
  const lf = (text.match(/(^|[^\r])\n/g) || []).length;
  const cr = (text.match(/\r(?!\n)/g) || []).length;
  const kinds = [crlf && 'crlf', lf && 'lf', cr && 'cr'].filter(Boolean);
  return kinds.length > 1 ? 'mixed' : (kinds[0] || 'none');
}

// Content-addressed on the credential pair, not on the file, so the same pair in two
// sources is one credential and two lists cannot test it twice.
function credIdOf(emailNorm, pass) {
  return sha256(`cred\u0000${emailNorm}\u0000${pass}`).slice(0, 24);
}

function ingest(file) {
  const buf = fs.readFileSync(file);
  const { encoding, text } = decode(buf);
  const sha = sha256(buf);
  const eol = lineEnding(text);
  const rows = [];
  const seen = new Set();
  const stats = { lines: 0, rows: 0, dup: 0, bad: 0, encoding, lineEnding: eol, nonAscii: false, reasons: {} };
  const bad = [];
  const reason = (r) => { stats.reasons[r] = (stats.reasons[r] || 0) + 1; };

  for (const raw of text.split(/\r\n|\r|\n/)) {
    stats.lines++;
    const line = raw.replace(/^\uFEFF/, '');
    if (!line.trim()) continue;
    if (/[^\x09\x20-\x7E\u00A0-\uFFFF]/.test(line)) stats.nonAscii = true;

    const i = line.indexOf(':');
    if (i <= 0) { stats.bad++; reason('no-colon'); if (bad.length < 20) bad.push({ line: stats.lines, why: 'no-colon' }); continue; }
    // Never trim the password: a trailing space is part of the secret.
    const email = line.slice(0, i).trim();
    const pass = line.slice(i + 1);

    if (!email.includes('@') || /\s/.test(email)) { stats.bad++; reason('bad-email'); if (bad.length < 20) bad.push({ line: stats.lines, why: 'bad-email' }); continue; }
    if (email.length > MAX_EMAIL) { stats.bad++; reason('email-too-long'); continue; }
    if (!pass) { stats.bad++; reason('empty-pass'); continue; }
    if (pass.length > MAX_PASS) { stats.bad++; reason('pass-too-long'); continue; }
    if (pass.includes('\u0000') || email.includes('\u0000')) { stats.bad++; reason('nul'); continue; }

    const emailNorm = email.toLowerCase();
    const key = `${emailNorm}\u0000${pass}`;
    if (seen.has(key)) { stats.dup++; continue; }
    seen.add(key);
    rows.push({ idx: rows.length, email, emailNorm, pass, credId: credIdOf(emailNorm, pass) });
  }

  stats.rows = rows.length;
  return { path: file, sha, encoding, rows, stats, bad };
}

module.exports = { ingest, credIdOf, decode, lineEnding, MAX_EMAIL, MAX_PASS };
