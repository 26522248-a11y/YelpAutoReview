'use strict';
// Output discipline: in --json mode stdout is exactly ONE JSON object. In human
// mode we print a compact block (still no raw bodies). All detail lives in logs
// and snapshots on disk.

const fs = require('fs');
const { redactDeep, redactText } = require('../core/redact');

function writeStdout(text) {
  const buf = Buffer.from(text, 'utf8');
  try {
    fs.writeSync(1, buf);
  } catch (e) {
    try { process.stdout.write(text); } catch (x) { /* nothing left to try */ }
  }
}

function buildEnvelope(opts = {}) {
  const env = {
    ok: !!opts.ok,
    cmd: opts.cmd || 'unknown',
    code: opts.code || (opts.ok ? 'OK' : 'UNKNOWN_ERROR'),
    exit: Number(opts.exit || 0),
    at: new Date().toISOString(),
    ms: Number(opts.ms || 0),
    summary: redactDeep(opts.summary || {}, { maxDepth: 3, maxString: 200 }),
    next: (opts.next || []).slice(0, 6).map(s => redactText(s, 300)),
  };
  if (opts.error) env.error = redactDeep(opts.error, { maxDepth: 3, maxString: 400 });
  if (opts.data) env.data = redactDeep(opts.data, { maxDepth: 5, maxString: 12000 });
  if (opts.log) env.log = opts.log;
  if (opts.timedOut) env.timedOut = true;
  return env;
}

function humanLines(env) {
  const out = [];
  const head = env.ok ? 'OK  ' : 'FAIL';
  out.push(`${head} ${env.cmd} code=${env.code} exit=${env.exit} ms=${env.ms}`);
  const s = env.summary || {};
  const parts = [];
  for (const [k, v] of Object.entries(s)) {
    if (v && typeof v === 'object') continue;
    parts.push(`${k}=${v}`);
  }
  if (parts.length) out.push('  ' + parts.join('  '));
  if (env.error) out.push(`  error: [${env.error.code}] ${redactText(env.error.message || '', 240)}`);
  if (env.next && env.next.length) {
    out.push('  next:');
    for (const n of env.next) out.push('    ' + n);
  }
  return out.join('\n') + '\n';
}

function emit(env, jsonMode) {
  if (jsonMode) {
    let text;
    try { text = JSON.stringify(env); } catch (e) { text = JSON.stringify({ ok: false, cmd: env.cmd, code: 'UNKNOWN_ERROR', exit: 1 }); }
    writeStdout(text + '\n');
  } else {
    writeStdout(humanLines(env));
  }
}

function suggestNext({ status, outcome, cmd } = {}) {
  const next = [];
  if (status && status.paused && status.paused.active) {
    return [
      'node agent/bin/cli.js status --json',
      'node agent/bin/cli.js resume --json',
    ];
  }
  if (status && status.drift && status.drift.open) {
    next.push('node agent/bin/cli.js inspect --snapshot --json');
    next.push('node agent/bin/cli.js snapshot --lines 40');
  }
  if (status && Number(status.counts && status.counts.quarantine) > 0) {
    next.push('node agent/bin/cli.js inspect --state QUARANTINE --limit 5 --json');
  }
  if (status && status.items && status.items.total === 0) {
    next.push('node agent/bin/cli.js seed --from-legacy --dry-run --json');
    next.push('node agent/bin/cli.js seed --from-legacy --limit 10 --json');
  }
  if (status && status.ready && status.ready.action > 0) {
    next.push('node agent/bin/cli.js act --limit 3 --dry-run --json');
    next.push('node agent/bin/cli.js act --limit 3 --json');
  }
  if (status && status.ready && status.ready.recon > 0) {
    next.push('node agent/bin/cli.js recon --limit 10 --json');
  }
  if (status && status.proxies && Number(status.proxies.alive) === 0) {
    next.push('node agent/bin/cli.js doctor --probe --json');
  }
  if (outcome) {
    if (outcome.action && outcome.action.mutated > 0 && !outcome.simulate) {
      next.push('node agent/bin/cli.js status --json');
    }
    if (outcome.stopped === 'timeout') {
      next.push('node agent/bin/cli.js status --json');
    }
    if (outcome.drift && outcome.drift.length) {
      next.push('node agent/bin/cli.js inspect --snapshot --json');
    }
  }
  if (!next.length) next.push('node agent/bin/cli.js status --json');
  return [...new Set(next)].slice(0, 6);
}

module.exports = { emit, buildEnvelope, suggestNext, writeStdout, humanLines };
