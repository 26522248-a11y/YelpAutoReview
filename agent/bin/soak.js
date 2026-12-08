#!/usr/bin/env node
'use strict';
// Soak-test analyzer. Reads JSONL logger output and checks three flat lines:
//   1. rss_mb has no positive per-hour trend
//   2. event_loop_lag_ms stays under the threshold
//   3. .db-wal is drained shortly after each maintenance cycle

const fs = require('fs');
const path = require('path');
const { load, ROOT } = require('../src/core/config');

function parseArgs(argv) {
  const out = { json: argv.includes('--json'), hours: 24, lagMax: 100, rssSlopeMax: 2, walMaxMb: 32, dataDir: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--hours') out.hours = Number(argv[++i]);
    else if (a === '--lag-max') out.lagMax = Number(argv[++i]);
    else if (a === '--rss-slope-max') out.rssSlopeMax = Number(argv[++i]);
    else if (a === '--wal-max-mb') out.walMaxMb = Number(argv[++i]);
    else if (a === '--data') out.dataDir = argv[++i];
  }
  return out;
}

function readEvents(logDir, since) {
  const events = [];
  let files = [];
  try { files = fs.readdirSync(logDir).filter(f => /^agent-\d{4}-\d{2}-\d{2}\.log$/.test(f)).sort(); } catch (e) { return events; }
  for (const f of files) {
    let text = '';
    try { text = fs.readFileSync(path.join(logDir, f), 'utf8'); } catch (e) { continue; }
    for (const line of text.split(/\r?\n/)) {
      if (!line) continue;
      let row = null;
      try { row = JSON.parse(line); } catch (e) { continue; }
      const ts = Date.parse(row.ts || '');
      if (!Number.isFinite(ts) || ts < since) continue;
      if (row.event === 'telemetry' && row.data) events.push({ ts, kind: 'telemetry', data: row.data });
      else if (row.event === 'daemon_maintenance') events.push({ ts, kind: 'maintenance', data: row.data || {} });
    }
  }
  events.sort((a, b) => a.ts - b.ts);
  return events;
}

function slopePerHour(samples) {
  if (samples.length < 3) return 0;
  const t0 = samples[0].ts;
  const xs = samples.map(s => (s.ts - t0) / 3600e3);
  const ys = samples.map(s => Number(s.data.rss_mb || 0));
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let num = 0, den = 0;
  for (let i = 0; i < xs.length; i++) { num += (xs[i] - mx) * (ys[i] - my); den += (xs[i] - mx) ** 2; }
  return den ? num / den : 0;
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cfg = load(opts.dataDir ? { dataDir: opts.dataDir } : {});
  const now = Date.now();
  const since = now - Math.max(1, opts.hours) * 3600e3;
  const events = readEvents(path.join(cfg.dataDir, 'logs'), since);
  const tele = events.filter(e => e.kind === 'telemetry');
  const maint = events.filter(e => e.kind === 'maintenance');
  const lags = tele.map(e => e.data.event_loop_lag_ms).filter(v => v != null && Number.isFinite(Number(v))).map(Number);
  const rssSlope = slopePerHour(tele);
  const spanHours = tele.length ? (tele[tele.length - 1].ts - tele[0].ts) / 3600e3 : 0;

  const walViolations = [];
  for (const m of maint) {
    const next = tele.find(t => t.ts >= m.ts + 120000);
    if (!next) continue;
    const mb = Number(next.data.wal_bytes || 0) / 1024 / 1024;
    if (mb > opts.walMaxMb) walViolations.push({ at: new Date(next.ts).toISOString(), mb: Math.round(mb * 10) / 10 });
  }

  const checks = {
    samples: tele.length >= Math.max(12, Math.ceil((opts.hours * 60) / 10)),
    rss_flat: rssSlope <= opts.rssSlopeMax,
    lag_ok: lags.length > 0 && Math.max(...lags) <= opts.lagMax,
    wal_drained: walViolations.length === 0,
  };
  const ok = Object.values(checks).every(Boolean);
  const out = {
    ok,
    windowHours: opts.hours,
    spanHours: Math.round(spanHours * 10) / 10,
    telemetrySamples: tele.length,
    maintenanceEvents: maint.length,
    rss: {
      firstMb: tele.length ? tele[0].data.rss_mb : null,
      lastMb: tele.length ? tele[tele.length - 1].data.rss_mb : null,
      slopeMbPerHour: Math.round(rssSlope * 100) / 100,
    },
    lag: {
      p50: percentile(lags, 50),
      p95: percentile(lags, 95),
      max: lags.length ? Math.max(...lags) : null,
    },
    wal: {
      maxMb: tele.length ? Math.round((Math.max(...tele.map(e => Number(e.data.wal_bytes || 0))) / 1024 / 1024) * 10) / 10 : null,
      violations: walViolations,
    },
    checks,
    logDir: path.join(cfg.dataDir, 'logs'),
  };
  if (opts.json) process.stdout.write(JSON.stringify(out) + '\n');
  else {
    console.log(`soak ${ok ? 'PASS' : 'FAIL'}  samples=${out.telemetrySamples} span=${out.spanHours}h`);
    console.log(`rss ${out.rss.firstMb} -> ${out.rss.lastMb} MB, slope ${out.rss.slopeMbPerHour} MB/h`);
    console.log(`lag p50=${out.lag.p50} p95=${out.lag.p95} max=${out.lag.max} ms`);
    console.log(`wal max=${out.wal.maxMb} MB, violations=${out.wal.violations.length}`);
  }
  process.exitCode = ok ? 0 : 2;
}

if (require.main === module) main();
module.exports = { readEvents, slopePerHour, percentile };
