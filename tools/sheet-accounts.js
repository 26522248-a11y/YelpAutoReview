'use strict';
// Pull the account pool from the project Google Sheet into agent/data/scheduled/accounts.txt
// without printing credentials. Usage: node tools/sheet-accounts.js [--dry-run]
const fs = require('fs');
const path = require('path');
const C = require('../autoreview/lib/core');
const CFG = require('../autoreview/lib/config');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'agent', 'data', 'scheduled', 'accounts.txt');
const ME = 'cweldon@staminacapitalllc.com'; // already reviewed Ling Ling's on 2026-12-08

async function main() {
  const dry = process.argv.includes('--dry-run');
  const minReviews = Number((process.argv.find(a => a.startsWith('--min-reviews=')) || '').split('=')[1] || 1);
  const cfg = CFG.load({});
  const spreadsheetId = cfg && cfg.spreadsheetId;
  if (!spreadsheetId) throw new Error('missing spreadsheetId (autoreview/.env)');
  const rows = await C.values(cfg, 'Tài khoản', 'A1:J400');
  const body = rows.slice(1).filter(r => r && r[0] && r[1]);
  const BLOCK = new Set([ME, 'soshedidhair@gmail.com']); // reviewed Ling Ling's / bridge says banned
  const lines = [];
  const skipped = { bad: 0, self: 0, dup: 0, thin: 0 };
  const seen = new Set();
  const picked = body.map(r => ({
    email: String(r[0]).trim(),
    pass: String(r[1]),
    cls: String(r[3] || ''),
    reviews: Number(r[4] || 0),
    friends: Number(r[6] || 0),
    status: String(r[7] || ''),
  })).filter(a => {
    if (!/^[^@\s]+@[^@\s]+$/.test(a.email)) { skipped.bad++; return false; }
    const k = a.email.toLowerCase();
    if (BLOCK.has(k)) { skipped.self++; return false; }
    if (seen.has(k)) { skipped.dup++; return false; }
    seen.add(k);
    if (a.reviews < minReviews) { skipped.thin++; return false; }
    return true;
  }).sort((a, b) => {
    const av = /vip/i.test(a.cls) ? 0 : 1;
    const bv = /vip/i.test(b.cls) ? 0 : 1;
    if (av !== bv) return av - bv;
    if (a.reviews !== b.reviews) return b.reviews - a.reviews;
    return b.friends - a.friends;
  });
  for (const a of picked) lines.push(`${a.email}:${a.pass}`);
  const text = `# from Google Sheet 'Tài khoản' (${new Date().toISOString().slice(0, 10)}) — min ${minReviews} review(s), email:pass\n${lines.join('\n')}\n`;
  if (!dry) {
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT, text, 'utf8');
  }
  process.stdout.write(JSON.stringify({ ok: true, dryRun: dry, sheetRows: body.length, written: lines.length, skipped, file: OUT }) + '\n');
}

main().catch(e => { process.stdout.write(JSON.stringify({ ok: false, error: String(e.message || e) }) + '\n'); process.exit(1); });
