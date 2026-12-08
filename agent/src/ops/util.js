'use strict';
// Shared helpers for the long-running supervisor and watchdog. Zero deps:
// child_process + fs only, so it runs on the same Node as the CLI.

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { now, pidAlive, atomicWrite, parseJson } = require('../core/util');

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function readJson(file, fallback = null) {
  try { return JSON.parse(String(fs.readFileSync(file, 'utf8')).replace(/^\uFEFF/, '')); } catch (e) { return fallback; }
}

function writeJson(file, obj) {
  try { atomicWrite(file, JSON.stringify(obj, null, 1) + '\n'); } catch (e) { /* best effort */ }
}

function appendJsonl(file, obj, maxBytes = 5 * 1024 * 1024) {
  try {
    ensureDir(path.dirname(file));
    try {
      const st = fs.statSync(file);
      if (st.size > maxBytes) {
        try { fs.renameSync(file, `${file}.1`); } catch (e) {}
      }
    } catch (e) { /* new file */ }
    fs.appendFileSync(file, JSON.stringify(obj) + '\n');
  } catch (e) { /* logging must never crash the supervisor */ }
}

function log(file, event, data = {}) {
  appendJsonl(file, { ts: new Date().toISOString(), pid: process.pid, event, data });
}

function tailLines(file, n = 20, maxBytes = 64 * 1024) {
  try {
    const st = fs.statSync(file);
    const start = Math.max(0, st.size - maxBytes);
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(st.size - start);
    try { fs.readSync(fd, buf, 0, buf.length, start); } finally { fs.closeSync(fd); }
    return buf.toString('utf8').split(/\r?\n/).filter(Boolean).slice(-n);
  } catch (e) {
    return [];
  }
}

function sleep(ms, signal) {
  return new Promise(resolve => {
    if (signal && signal.aborted) return resolve();
    const t = setTimeout(resolve, Math.max(0, ms));
    if (signal) signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });
}

// Kill a whole process tree. Windows uses taskkill /T; POSIX uses a process
// group when the child was detached, otherwise a direct SIGKILL.
function killTree(pid, opts = {}) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0 || !pidAlive(n)) return false;
  const graceMs = Math.max(0, Number(opts.graceMs || 0));
  const doKill = () => {
    if (process.platform === 'win32') {
      try {
        spawnSync('taskkill', ['/PID', String(n), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 15000 });
        return true;
      } catch (e) {
        return false;
      }
    }
    try { process.kill(-n, 'SIGKILL'); return true; } catch (e) {}
    try { process.kill(n, 'SIGKILL'); return true; } catch (e) {}
    return false;
  };
  if (graceMs > 0) {
    try { process.kill(n, 'SIGTERM'); } catch (e) {}
    const until = now() + graceMs;
    const sab = new SharedArrayBuffer(4);
    while (now() < until && pidAlive(n)) {
      try { Atomics.wait(new Int32Array(sab), 0, 0, 50); } catch (e) { break; }
    }
  }
  return doKill();
}

function killTreeAsync(pid, graceMs = 0) {
  return new Promise(resolve => {
    if (!Number.isInteger(Number(pid)) || !pidAlive(pid)) return resolve(false);
    killTree(pid, { graceMs });
    setTimeout(() => resolve(!pidAlive(pid)), 200);
  });
}

// Run a child node command, capture bounded output, enforce a hard timeout.
function runNode(entry, args, opts = {}) {
  return new Promise(resolve => {
    const timeoutMs = Math.max(1000, Number(opts.timeoutMs || 60000));
    const stdoutCap = Number(opts.stdoutCap || 2 * 1024 * 1024);
    const stderrCap = Number(opts.stderrCap || 64 * 1024);
    const started = now();
    const child = spawn(process.execPath, [entry, ...args], {
      cwd: opts.cwd || path.dirname(entry),
      env: { ...process.env, ...(opts.env || {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    if (typeof opts.onSpawn === 'function') {
      try { opts.onSpawn(child); } catch (e) { /* observer must not break the run */ }
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, timeoutMs);
    const onData = (which) => (chunk) => {
      const s = chunk.toString('utf8');
      if (which === 'out') {
        if (stdout.length < stdoutCap) stdout += s;
      } else if (stderr.length < stderrCap) stderr += s;
    };
    child.stdout.on('data', onData('out'));
    child.stderr.on('data', onData('err'));
    child.on('error', e => {
      clearTimeout(timer);
      resolve({ code: 1, signal: null, stdout, stderr: stderr + String(e.message || e), ms: now() - started, timedOut, pid: child.pid });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code: code == null ? 1 : code, signal, stdout, stderr, ms: now() - started, timedOut, pid: child.pid });
    });
  });
}

// Last JSON object printed by a CLI command (stdout may contain one line only,
// but this tolerates a stray warning line without letting it poison the parse).
function lastJson(text) {
  const lines = String(text || '').trim().split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const v = parseJson(lines[i], null);
    if (v && typeof v === 'object') return v;
  }
  return null;
}

function writePid(file, extra = {}) {
  writeJson(file, { pid: process.pid, startedAt: new Date().toISOString(), ...extra });
}

function readPid(file) {
  const v = readJson(file, null);
  const pid = v && Number(v.pid);
  return { pid: Number.isInteger(pid) ? pid : null, raw: v };
}

function processStartTime(pid) {
  // Windows and POSIX both accept a quick liveness check; start time is only
  // used to avoid PID reuse when ps is unavailable.
  return pidAlive(pid) ? now() : 0;
}

module.exports = {
  ensureDir, readJson, writeJson, appendJsonl, log, tailLines, sleep,
  killTree, killTreeAsync, runNode, lastJson, writePid, readPid, processStartTime,
};
