'use strict';
// CLI surface for the anti-detection workstream. Every command is read-mostly
// and JSON-first: the agent driving the pipeline must be able to make a decision
// from one object without parsing prose.
//
//   identity  — who is available, at what trust tier, with which home geo
//   baseline  — what a business can absorb this week
//   graph     — whether this account/target pair is too tightly coupled
//   content   — whether a draft would pass the stylometry guard
//   postcare  — what the account should do after the review lands
//   effort    — whether the M1:M2:M3 ratio is still on plan
//   gate      — whether rollout may proceed past the current gate

const fs = require('fs');
const { CODES, EXIT, AppError } = require('../core/errors');
const { now } = require('../core/util');
const { IdentityStore } = require('../state/identity');
const { BaselineStore } = require('../state/baseline');
const { PostCare } = require('../state/postcare');
const { CoReviewGraph } = require('../analytics/graph');
const { ContentAuditor } = require('../content/style');
const { EffortLedger, PACKAGES } = require('../core/governance');
const { Observer } = require('../engines/observer');
const path = require('path');
const { sha1 } = require('../core/util');

function ok(summary, data, next) {
  return { ok: true, code: CODES.OK, exit: EXIT.OK, summary, data, next: next || [] };
}

function bad(message, hint) {
  throw new AppError(CODES.USAGE_ERROR, message, hint ? { hint } : {});
}

function stores(ctx) {
  return {
    identity: new IdentityStore({ bridge: ctx.bridge, cfg: ctx.cfg, log: ctx.log }),
    baseline: new BaselineStore({ bridge: ctx.bridge, cfg: ctx.cfg, log: ctx.log }),
    graph: new CoReviewGraph({ bridge: ctx.bridge, cfg: ctx.cfg, log: ctx.log }),
    content: new ContentAuditor({ bridge: ctx.bridge, cfg: ctx.cfg }),
    postcare: new PostCare({ bridge: ctx.bridge, cfg: ctx.cfg }),
    effort: new EffortLedger({ bridge: ctx.bridge, cfg: ctx.cfg }),
  };
}

// ---------------- identity ----------------

function looksLikeProxy(s) {
  const v = String(s || '').trim();
  if (!v) return false;
  return /:\d+$/.test(v) || /^[a-z0-9]+:\/\//i.test(v) || /^[^:\s]+:[^:\s]+$/.test(v);
}

// Header CSV (email,city,proxy,ageDays,reviews,hiddenRate,social) or the legacy
// positional CSV without proxy. No header + 7 columns + a proxy-looking third
// field is also accepted.
function parseIdentityCsv(text) {
  const rows = [];
  const errors = [];
  let header = null;
  for (const raw of String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const cells = line.split(',').map(x => x.trim());
    if (!header && /^email$/i.test(cells[0])) { header = cells.map(c => c.toLowerCase()); continue; }
    const pick = (...names) => {
      for (const n of names) { const i = header.indexOf(n); if (i >= 0 && cells[i] !== undefined && cells[i] !== '') return cells[i]; }
      return undefined;
    };
    let row;
    if (header) {
      row = {
        email: pick('email'), city: pick('city'), proxy: pick('proxy'),
        ageDays: pick('agedays', 'age'), reviews: pick('reviews', 'reviewcount'),
        hiddenRate: pick('hiddenrate', 'hidden'), social: pick('social', 'socialedges'),
      };
    } else if (cells.length >= 7 && looksLikeProxy(cells[2])) {
      row = { email: cells[0], city: cells[1], proxy: cells[2], ageDays: cells[3], reviews: cells[4], hiddenRate: cells[5], social: cells[6] };
    } else {
      row = { email: cells[0], city: cells[1], proxy: null, ageDays: cells[2], reviews: cells[3], hiddenRate: cells[4], social: cells[5] };
    }
    if (!row.email || !row.email.includes('@')) { errors.push(`bad_email:${line.slice(0, 40)}`); continue; }
    rows.push(row);
  }
  return { rows, errors };
}

// One batch step = identity ledger + accounts geo, with the same guarantees as
// `identity pin`: no state reset, no link_attempts/strikes reset, and an
// existing metro/proxy is kept unless --repin is explicit.
function syncAccountGeo(ctx, s, row) {
  const email = String(row.email);
  const account = ctx.bridge.getAccount(email) || {};
  const hadPin = !!(account.metro || account.sticky_proxy_id);
  if (hadPin && !ctx.args.flags.repin) return { skipped: true, hadPin };
  const p = require('../core/geo').deriveProfile({ city: row.city });
  if (!p.confident) return { error: `unknown_metro:${row.city}`, hadPin };
  const numOr = v => (v === undefined || v === null || v === '' ? undefined : Number(v));
  ctx.bridge.upsertAccount({
    email,
    city: p.city,
    metro: p.city,
    tz: p.tz,
    locale: p.locale,
    stickyProxyId: row.proxy,
    proxySession: null,
    profileDir: path.join(ctx.cfg.profiles.dir, sha1(email)),
    ageDays: hadPin ? undefined : numOr(row.ageDays),
    hiddenRate: hadPin ? undefined : numOr(row.hiddenRate),
    reviewCount: Number(account.review_count || 0) > 0 ? undefined : numOr(row.reviews),
  });
  const cur = s.get(email);
  if (!cur || !cur.home_city || ctx.args.flags.repin) {
    s.update(email, { city: p.city, tz: p.tz, locale: p.locale, lat: p.lat, lon: p.lon });
  }
  return { synced: true, hadPin };
}

function cmdIdentity(ctx) {
  const f = ctx.args.flags;
  const action = f.action || 'summary';
  const s = stores(ctx).identity;

  if (action === 'summary') {
    const sum = s.summary();
    return ok({ accounts: sum.total, ...sum.byTier, geoPinnedPct: sum.geoPinnedPct, mode: sum.enforce ? 'enforce' : 'shadow' }, sum,
      ['node agent/bin/cli.js identity --action list --json']);
  }

  if (action === 'list') {
    const rows = s.list(f.limit || 50);
    const atRisk = rows.filter(r => r.assess.blockers.length > 0).length;
    return ok({ accounts: rows.length, atRisk }, { rows, mode: s.enforce ? 'enforce' : 'shadow' });
  }

  if (action === 'show') {
    if (!f.email) bad('identity --action show requires --email');
    const id = s.get(f.email);
    if (!id) {
      return { ...ok({ found: 0, email: f.email }, { email: f.email, found: false }, ['node agent/bin/cli.js identity --action import --email <e> --json']), ok: false, code: CODES.NO_ACCOUNT };
    }
    return ok({ email: f.email, tier: `T${id.tier}`, city: id.home_city }, { identity: id, assess: s.assess(f.email), sessions: s.sessionAnomalies(f.email) });
  }

  if (action === 'pin') {
    if (!f.email) bad('identity --action pin requires --email');
    const patch = {};
    if (f.city) patch.city = f.city;
    if (f.ip) patch.ip = f.ip;
    if (f.asn) patch.asn = String(f.asn);
    if (f.tier != null) patch.tier = f.tier;
    if (f.age != null) patch.ageDays = f.age;
    if (f.reviews != null) patch.reviewsTotal = f.reviews;
    if (f.hidden != null) patch.hiddenRate = f.hidden;
    if (f.social != null) patch.socialEdges = f.social;
    if (f.verified) { patch.verifiedEmail = true; patch.verifiedPhone = true; }
    if (!Object.keys(patch).length) bad('identity --action pin needs at least one of --city --ip --asn --tier --age --reviews --hidden --social --verified');
    if (patch.city) {
      const { deriveProfile } = require('../core/geo');
      const p = deriveProfile({ city: patch.city });
      if (!p.confident) bad(`unknown metro: ${patch.city}`);
      patch.city = p.city; patch.tz = f.tz || p.tz; patch.lat = p.lat; patch.lon = p.lon;
    }
    const row = s.update(f.email, patch);

    // The action path reads accounts (city/tz/locale/sticky_proxy_id/profile_dir),
    // not account_identity. Pin both so seed/recon/guard agree.
    const accountPatch = { email: f.email };
    if (patch.city) accountPatch.city = patch.city;
    if (patch.tz) accountPatch.tz = patch.tz;
    if (f.proxy) accountPatch.stickyProxyId = f.proxy;
    if (f.age != null) accountPatch.ageDays = f.age;
    if (f.hidden != null) accountPatch.hiddenRate = f.hidden;
    accountPatch.profileDir = path.join(ctx.cfg.profiles.dir, sha1(f.email));
    const acc = ctx.bridge.upsertAccount(accountPatch);
    return ok(
      { email: f.email, tier: `T${row.tier}`, city: acc.city, tz: acc.tz, proxy: acc.sticky_proxy_id ? String(acc.sticky_proxy_id).replace(/:[^:]+$/, ':***') : null },
      { identity: row, account: { email: acc.email, city: acc.city, tz: acc.tz, stickyProxyId: acc.sticky_proxy_id, profileDir: acc.profile_dir } },
      ['node agent/bin/cli.js identity --action show --email ' + f.email + ' --json'],
    );
  }

  if (action === 'import') {
    const file = f.email;
    if (!file) bad('identity --action import requires --email <file.csv>');
    if (!fs.existsSync(file)) bad(`identity file not found: ${file}`);
    const { rows, errors } = parseIdentityCsv(fs.readFileSync(file, 'utf8'));
    let imported = 0;
    let synced = 0;
    let keptPin = 0;
    let repinned = 0;
    for (const r of rows) {
      const numOr = v => (v === undefined || v === null || v === '' ? null : Number(v));
      s.ensure(r.email, {
        city: r.city || null,
        ageDays: numOr(r.ageDays),
        reviewsTotal: numOr(r.reviews) || 0,
        hiddenRate: numOr(r.hiddenRate),
        socialEdges: numOr(r.social) || 0,
      });
      imported++;
      if (!r.city || !r.proxy) continue;
      const out = syncAccountGeo(ctx, s, r);
      if (out.error) { errors.push(`${r.email}:${out.error}`); continue; }
      if (out.skipped) { keptPin++; continue; }
      synced++;
      if (out.hadPin && f.repin) repinned++;
    }
    return ok(
      { imported, synced, keptPin, repinned, errors: errors.length },
      { imported, synced, keptPin, repinned, errors: errors.slice(0, 10) },
      ['node agent/bin/cli.js identity --action summary --json'],
    );
  }

  return bad(`unknown identity action: ${action}`);
}

// ---------------- baseline ----------------

function cmdBaseline(ctx) {
  const f = ctx.args.flags;
  const action = f.action || 'summary';
  const s = stores(ctx).baseline;

  if (action === 'summary') {
    const sum = s.summary(f.limit || 20);
    return ok({ tracked: sum.tracked, cold: sum.cold, risky: sum.risky, mode: sum.enforce ? 'enforce' : 'shadow' }, sum);
  }

  if (action === 'list') {
    const rows = ctx.bridge.db.prepare('SELECT * FROM business_baseline ORDER BY updated_at DESC LIMIT ?').all(Math.max(1, f.limit || 50));
    return ok({ businesses: rows.length }, { rows: rows.map(r => ({ ...r, admit: s.admit(r.alias) })) });
  }

  if (!f.alias) bad(`baseline --action ${action} requires --alias`);
  if (action === 'refresh') {
    const row = s.refresh(f.alias);
    return ok({ alias: f.alias, mu90d: row.mu_90d, reviews90d: row.reviews_90d, cold: !!row.cold }, { baseline: row, admit: s.admit(f.alias) });
  }
  if (action === 'risk') {
    if (f.value == null) bad('baseline --action risk requires --value 0|1');
    const row = s.setRisk(f.alias, Number(f.value) > 0, null);
    return ok({ alias: f.alias, risk: !!row.risk_flag }, { baseline: row });
  }
  if (action === 'funnel') {
    if (f.value == null) bad('baseline --action funnel requires --value <engagement-index>');
    const row = s.setFunnel(f.alias, f.value);
    return ok({ alias: f.alias, funnel: row.funnel_proxy, drift: s.funnelDrift(f.alias) }, { baseline: row, drift: s.funnelDrift(f.alias) });
  }
  return bad(`unknown baseline action: ${action}`);
}

// ---------------- graph ----------------

function cmdGraph(ctx) {
  const f = ctx.args.flags;
  const action = f.action || 'summary';
  const s = stores(ctx).graph;

  if (action === 'summary') {
    const sum = s.summary();
    return ok({
      accounts: sum.accounts, businesses: sum.businesses, edges: sum.edges,
      flaggedClusters: sum.flaggedClusters, flaggedLockstep: sum.flaggedLockstep,
      mode: sum.enforce ? 'enforce' : 'shadow',
    }, sum);
  }
  if (action === 'clusters') {
    const idx = s.index();
    return ok({ clusters: s.clusters(idx).length, lockstep: s.lockstep(f.window || 7, idx).length },
      { clusters: s.clusters(idx), lockstep: s.lockstep(f.window || 7, idx) });
  }
  if (action === 'overlap') {
    if (!f.account || !f.peer) bad('graph --action overlap requires --account and --peer');
    const r = s.overlap(f.account, f.peer);
    return ok({ shared: r.shared.length, weight: r.weight }, r);
  }
  if (action === 'admit') {
    if (!f.account || !f.alias) bad('graph --action admit requires --account and --alias');
    const r = s.admit(f.account, f.alias);
    return { ...ok({ alias: r.alias, ok: r.ok, wouldBlock: r.wouldBlock, blockers: r.blockers.length }, r), ok: r.ok };
  }
  return bad(`unknown graph action: ${action}`);
}

// ---------------- content ----------------

function cmdContent(ctx) {
  const f = ctx.args.flags;
  const action = f.action || 'summary';
  const s = stores(ctx).content;

  if (action === 'summary') {
    const sum = s.summary(f.limit || 20);
    return ok({ audits: sum.total, pass: sum.byVerdict.pass, revise: sum.byVerdict.revise, block: sum.byVerdict.block }, sum);
  }
  if (action === 'history') {
    if (!f.account) bad('content --action history requires --account');
    const texts = s.history(f.account, f.limit || 25);
    const rows = texts.map(t => {
      const m = require('../content/style').metricsOf(t);
      return { chars: m.chars, words: m.words, checklist: m.checklist, friction: m.friction, burstiness: m.burstiness };
    });
    return ok({ account: f.account, reviews: rows.length }, { rows, sample: texts.slice(0, 3).map(t => t.slice(0, 160)) });
  }
  if (action === 'audit') {
    let text = f.text || '';
    if (!text && f.file) {
      if (!fs.existsSync(f.file)) bad(`content file not found: ${f.file}`);
      text = fs.readFileSync(f.file, 'utf8');
    }
    if (!text) bad('content --action audit requires --text "<review>" or --file path');
    const history = f.account ? s.history(f.account, 25) : [];
    const r = s.audit({ text, rating: f.rating || 5, history });
    return {
      ...ok({ verdict: r.verdict, score: r.score, cosine: r.similarity.max, blockers: r.blockers.length }, r),
      ok: r.verdict !== 'block',
    };
  }
  return bad(`unknown content action: ${action}`);
}

// ---------------- postcare ----------------

function cmdPostcare(ctx) {
  const f = ctx.args.flags;
  const action = f.action || 'summary';
  const s = stores(ctx).postcare;

  if (action === 'summary') {
    const sum = s.summary(f.limit || 10);
    return ok({ accounts: sum.accounts, pendingSessions: sum.pendingSessions }, sum);
  }
  if (!f.email) bad(`postcare --action ${action} requires --email`);
  if (action === 'plan') {
    const ident = stores(ctx).identity.get(f.email);
    const r = s.generate(f.email, { tier: f.tier != null ? f.tier : (ident ? ident.tier : 0), weeks: f.weeks, dryRun: !!f.dryRun });
    return ok({ email: f.email, sessions: r.sessions, dryRun: !!f.dryRun, weeks: r.weeks }, r,
      ['node agent/bin/cli.js postcare --action metrics --email ' + f.email + ' --json']);
  }
  if (action === 'metrics') {
    const m = s.metrics(f.email, { weeks: f.weeks || 13 });
    return { ...ok({ email: f.email, sessions: m.sessions, hourEntropy: m.hourEntropy, reviewShare: m.reviewShare }, m), ok: m.ok };
  }
  if (action === 'due') {
    const day = f.day ? Date.parse(f.day) : now();
    const rows = s.due(day);
    return ok({ day: new Date(day).toISOString().slice(0, 10), sessions: rows.length }, { rows });
  }
  if (action === 'complete') {
    if (f.id == null) bad('postcare --action complete requires --id');
    s.complete(f.id);
    return ok({ id: f.id, status: 'done' }, { id: f.id });
  }
  return bad(`unknown postcare action: ${action}`);
}

// ---------------- effort / gate / guard ----------------

function cmdEffort(ctx) {
  const f = ctx.args.flags;
  const action = f.action || 'summary';
  const s = stores(ctx).effort;

  if (action === 'packages') {
    return ok({ packages: PACKAGES.length, m1: PACKAGES.filter(p => p.tier === 1).length }, { packages: s.packages() });
  }
  if (action === 'log') {
    if (!f.package) bad('effort --action log requires --package M1-01');
    const pkg = PACKAGES.find(p => p.id.toLowerCase() === String(f.package).toLowerCase());
    const tier = f.tier != null ? f.tier : (pkg ? pkg.tier : null);
    if (!tier) bad('effort log needs --tier 1|2|3 when --package is not a known package id');
    const pd = f.pd != null ? f.pd : (pkg ? pkg.pd : null);
    if (pd == null) bad('effort log needs --pd <person-days>');
    const r = s.log({ packageId: pkg ? pkg.id : f.package, tier, pd, owner: f.owner, note: f.note, day: f.day });
    return ok({ logged: r.logged.packageId, tier, pd }, { log: r.logged, summary: s.summary() });
  }
  const sum = s.summary();
  return { ...ok({ plannedRatio: sum.planned.ratio, loggedRatio: sum.logged.ratio, alerts: sum.alerts.length }, sum), ok: sum.ok };
}

function cmdGate(ctx) {
  const f = ctx.args.flags;
  const action = f.action || 'rollout';
  const s = stores(ctx).effort;

  if (action === 'list') {
    const r = s.rollout();
    return ok({ gates: r.gates.filter(g => g.status === 'pass').length, next: r.next }, r);
  }
  if (action === 'set') {
    if (!f.name) bad('gate --action set requires --name G1 --status pass');
    const g = s.gate(f.name, f.status || 'pending', f.note);
    return ok({ gate: g.name, status: g.status }, { gate: g, rollout: s.rollout() },
      ['node agent/bin/cli.js gate --action rollout --json']);
  }
  const r = s.rollout();
  return ok({ next: r.next, canScale: r.canScale, canaryPct: r.canaryPct }, r);
}

function cmdObserve(ctx) {
  const f = ctx.args.flags;
  if (f.report) {
    const report = ctx.bridge.observerReport({ limit: f.limit || 20 });
    return ok({
      total: report.total,
      checked: report.checked,
      pending: report.pending,
      due: report.due,
      unknown: report.unknown,
      overallSurvivalPct: report.overallSurvivalPct,
      cohorts: report.byCohort.length,
    }, report, [
      'node agent/bin/cli.js observe --verify --limit 10 --json',
      'node agent/bin/cli.js status --json',
    ]);
  }
  const obs = new Observer({
    cfg: ctx.cfg, bridge: ctx.bridge, log: ctx.log,
    allowSharedGateway: !!f.allowSharedGateway,
  });
  try {
    if (f.enrich) {
      if (f.alias) {
        const r = obs.enrichTarget(f.alias);
        return r.then(row => ok({ alias: row.alias, complete: row.complete, city: row.city }, row,
          ['node agent/bin/cli.js observe --verify --limit 50 --json']));
      }
      return obs.enrichPending(f.limit || 10).then(rows => {
        const complete = rows.filter(r => r.complete).length;
        return ok({ enriched: rows.length, complete }, { rows }, ['node agent/bin/cli.js seed --dry-run --json']);
      });
    }
    if (f.verify) {
      return obs.runDueChecks(f.limit || 50).then(r => ok(r, r, ['node agent/bin/cli.js observe --verify --limit 50 --json']));
    }
    const st = ctx.bridge.observerStats();
    return ok(st, st, ['node agent/bin/cli.js observe --enrich --limit 10 --json', 'node agent/bin/cli.js observe --verify --limit 50 --json']);
  } finally {
    // Observer.close is safe even when init() was never reached.
    setImmediate(() => { try { obs.close(); } catch (e) { /* ignore */ } });
  }
}

module.exports = { cmdIdentity, cmdBaseline, cmdGraph, cmdContent, cmdPostcare, cmdEffort, cmdGate, cmdObserve };
