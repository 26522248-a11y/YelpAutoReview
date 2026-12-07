'use strict';

function status(opts) {
  const ledger = opts.ledger;
  const cfg = opts.cfg;
  const counts = ledger.counts();
  const attempts = Array.from(ledger.attempts.values());
  const n = attempts.length || 1;
  const link = attempts.filter(a => a.verdict === 'link').length;
  const tokfail = attempts.filter(a => a.verdict === 'tokfail').length;
  const unable = attempts.filter(a => a.verdict === 'unable').length;
  const bytes = attempts.reduce((s, a) => s + (Number(a.bytes) || 0), 0);
  const last = ledger.lastRun();

  const rate = (x) => Number((x / n).toFixed(4));
  const slo = [];
  if (counts.creds) {
    const unresolved = counts.creds - counts.terminal;
    if (unresolved / counts.creds > cfg.gates.unresolvedPause) slo.push({ name: 'unresolved', value: rate(unresolved), limit: cfg.gates.unresolvedPause });
  }
  const recent = attempts.slice(-40);
  if (recent.length >= 10) {
    const rl = recent.filter(a => a.verdict === 'link' || a.verdict === 'unable').length / recent.length;
    if (rl > cfg.gates.linkRatePause) slo.push({ name: 'link-rate', value: Number(rl.toFixed(4)), limit: cfg.gates.linkRatePause });
  }

  return {
    configHash: cfg._hash,
    ledger: { events: ledger.events, bytes: ledger.sizeBytes() },
    counts,
    rates: { link: rate(link), unable: rate(unable), tokfail: rate(tokfail), bytesPerRow: Math.round(bytes / n) },
    lastRun: last || null,
    slo
  };
}

module.exports = { status };
