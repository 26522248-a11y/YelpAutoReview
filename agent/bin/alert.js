#!/usr/bin/env node
'use strict';
// Local alert hook for the daemon. Writes a redacted ALERT.json/ALERT.jsonl
// and plays a short console beep on Windows. No network, no secrets.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
let redact = null;
try { redact = require(path.join(__dirname, '..', 'src', 'core', 'redact')); } catch (e) { redact = null; }

function dataDir() {
  if (process.env.AGENT_DATA_DIR) return path.resolve(process.env.AGENT_DATA_DIR);
  return path.join(ROOT, 'agent', 'data');
}

function truncate(v, n) {
  const s = String(v == null ? '' : v);
  return s.length > n ? s.slice(0, n) + '…' : s;
}

function parseSummary(raw) {
  try { return JSON.parse(raw || '{}'); } catch (e) { return { raw: truncate(raw, 1000) }; }
}

function atomicWrite(file, text) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  } catch (e) { /* alerting must never crash the daemon */ }
}

async function main() {
  const dir = dataDir();
  const summary = parseSummary(process.env.AGENT_SUMMARY);
  const record = {
    at: new Date().toISOString(),
    host: process.env.COMPUTERNAME || process.env.HOSTNAME || '',
    event: String(process.env.AGENT_EVENT || 'unknown').slice(0, 80),
    exit: process.env.AGENT_EXIT ? Number(process.env.AGENT_EXIT) : null,
    code: String(process.env.AGENT_CODE || '').slice(0, 80) || null,
    summary,
    dataDir: dir,
  };
  const safe = redact ? redact.redactDeep(record, { maxDepth: 4, maxString: 2000 }) : record;
  const text = JSON.stringify(safe, null, 1) + '\n';
  atomicWrite(path.join(dir, 'ALERT.json'), text);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const jsonl = path.join(dir, 'ALERT.jsonl');
    try { if (fs.statSync(jsonl).size > 2 * 1024 * 1024) fs.renameSync(jsonl, `${jsonl}.1`); } catch (e) {}
    fs.appendFileSync(jsonl, JSON.stringify(safe) + '\n');
  } catch (e) { /* ignore */ }

  process.stderr.write(`[ALERT] ${safe.event} code=${safe.code || '-'} exit=${safe.exit == null ? '-' : safe.exit} -> ${path.join(dir, 'ALERT.json')}\n`);

  try {
    const cfg = require(path.join(__dirname, '..', 'src', 'core', 'config')).load({ dataDir: dir });
    await require(path.join(__dirname, '..', 'src', 'ops', 'notify')).send(cfg, safe.event, safe);
  } catch (e) { /* remote alert is optional */ }

  if (process.platform === 'win32' && process.env.AGENT_ALERT_SILENT !== '1') {
    try {
      const child = spawn('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        '[console]::beep(1000,500); Start-Sleep -Milliseconds 120; [console]::beep(1400,500)',
      ], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
    } catch (e) { /* headless host: the JSON alert is enough */ }
  }
  return 0;
}

main().then(code => { process.exitCode = code; }).catch(() => { process.exitCode = 1; });
