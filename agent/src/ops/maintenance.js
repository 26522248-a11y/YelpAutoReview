'use strict';
// Log/archive hygiene: compress rotated files, enforce a hard total cap.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

function walk(dir, out = []) {
  let names = [];
  try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
  for (const ent of names) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

function compressLogs(opts = {}) {
  const dir = opts.dir;
  if (!dir) return { compressed: 0, removed: 0 };
  const keepDays = Math.max(1, Number(opts.keepDays || 14));
  const maxBytes = Math.max(1024 * 1024, Number(opts.maxBytes || 200 * 1024 * 1024));
  let compressed = 0;
  let removed = 0;
  for (const p of walk(dir)) {
    if (/\.log\.\d+$/.test(p)) {
      try {
        const gz = `${p}.gz`;
        if (!fs.existsSync(gz)) fs.writeFileSync(gz, zlib.gzipSync(fs.readFileSync(p)));
        fs.unlinkSync(p);
        compressed++;
      } catch (e) { /* file may be locked; next cycle */ }
    }
  }
  let files = walk(dir).map(p => ({ p, st: (() => { try { return fs.statSync(p); } catch (e) { return null; } })() })).filter(x => x.st);
  for (const { p, st } of files) {
    if (!/\.(gz|log\.\d+)$/.test(p)) continue;
    if (Date.now() - st.mtimeMs > keepDays * 86400e3) {
      try { fs.unlinkSync(p); removed++; } catch (e) {}
    }
  }
  let total = walk(dir).reduce((n, p) => { try { return n + fs.statSync(p).size; } catch (e) { return n; } }, 0);
  if (total > maxBytes) {
    files = walk(dir).map(p => ({ p, st: (() => { try { return fs.statSync(p); } catch (e) { return null; } })() }))
      .filter(x => x.st && /\.(gz|log\.\d+)$/.test(x.p)).sort((a, b) => a.st.mtimeMs - b.st.mtimeMs);
    for (const { p, st } of files) {
      if (total <= maxBytes) break;
      try { fs.unlinkSync(p); total -= st.size; removed++; } catch (e) {}
    }
  }
  return { compressed, removed, totalBytes: total };
}

module.exports = { compressLogs };
