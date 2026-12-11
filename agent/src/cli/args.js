'use strict';
// Strict, spec-driven argv parser. No prompts, no positional guessing beyond a
// single id. Unknown flags are fatal: silent misparsing is worse than failing.

const { AppError, CODES, EXIT } = require('../core/errors');

const GLOBAL = {
  config: { type: 'string' },
  data: { type: 'string' },
  proxies: { type: 'string' },
  json: { type: 'bool' },
  offline: { type: 'bool' },
  verbose: { type: 'bool' },
  'log-level': { type: 'string', choices: ['debug', 'info', 'warn', 'error', 'silent'] },
  'timeout-ms': { type: 'int', min: 100, max: 86400000 },
  'force-lock': { type: 'bool' },
  'allow-concurrent': { type: 'bool' },
  'allow-shared-gateway': { type: 'bool' },
  help: { type: 'bool' },
  version: { type: 'bool' },
};

const LIMITS = {
  limit: { type: 'int', min: 1, max: 10000 },
  all: { type: 'bool' },
  'account-id': { type: 'string' },
  concurrency: { type: 'int', min: 1, max: 64 },
  'idle-ms': { type: 'int', min: 1000, max: 3600000 },
  'dry-run': { type: 'bool' },
};

const COMMANDS = {
  status: {
    summary: 'read-only snapshot of the bridge (safe, no lock)',
    flags: {},
    positional: 0,
  },
  health: {
    summary: 'daemon health endpoint (falls back to SQLite status)',
    flags: {},
    positional: 0,
  },
  inspect: {
    summary: 'show compact items or the latest drift snapshot',
    flags: {
      id: { type: 'string' },
      'account-id': { type: 'string' },
      state: { type: 'string', choices: ['PENDING', 'RUNNING', 'DONE', 'DEAD'] },
      code: { type: 'string' },
      limit: { type: 'int', min: 1, max: 200 },
      events: { type: 'int', min: 0, max: 50 },
      snapshot: { type: 'bool' },
      lines: { type: 'int', min: 5, max: 200 },
    },
    positional: 1,
  },
  seed: {
    summary: 'import accounts/targets and materialize work items (idempotent)',
    flags: {
      accounts: { type: 'string' },
      targets: { type: 'string' },
      'from-legacy': { type: 'bool' },
      'no-legacy': { type: 'bool' },
      text: { type: 'string' },
      rating: { type: 'int', min: 1, max: 5 },
      limit: { type: 'int', min: 1, max: 10000 },
      all: { type: 'bool' },
      'accounts-only': { type: 'bool' },
      'targets-only': { type: 'bool' },
      'no-auto-enrich': { type: 'bool' },
      alias: { type: 'string' },
      'dry-run': { type: 'bool' },
    },
    positional: 0,
  },
  post: {
    summary: 'one-shot: seed one alias and post it (optionally with --dry-run)',
    flags: {
      alias: { type: 'string' },
      rating: { type: 'int', min: 1, max: 5 },
      text: { type: 'string' },
      accounts: { type: 'string' },
      'account-id': { type: 'string' },
      'no-legacy': { type: 'bool' },
      'no-auto-enrich': { type: 'bool' },
      'dry-run': { type: 'bool' },
      limit: { type: 'int', min: 1, max: 10 },
      rate: { type: 'float', min: 0.01, max: 20 },
    },
    positional: 0,
    mutating: true,
  },
  batch: {
    summary: 'one-shot batch: seed accounts/targets then execute up to --limit jobs',
    flags: {
      accounts: { type: 'string' },
      targets: { type: 'string' },
      text: { type: 'string' },
      rating: { type: 'int', min: 1, max: 5 },
      'no-legacy': { type: 'bool' },
      'no-auto-enrich': { type: 'bool' },
      'dry-run': { type: 'bool' },
      limit: { type: 'int', min: 1, max: 10000 },
      all: { type: 'bool' },
      'account-id': { type: 'string' },
      rate: { type: 'float', min: 0.01, max: 20 },
    },
    positional: 0,
    mutating: true,
  },
  run: {
    summary: 'execute PENDING items, bounded by --limit (single engine)',
    flags: { ...LIMITS, rate: { type: 'float', min: 0.01, max: 20 } },
    positional: 0,
    mutating: true,
  },
  'retry-dead': {
    summary: 'move DEAD items back to PENDING (surgical reset)',
    flags: {
      id: { type: 'string' },
      'account-id': { type: 'string' },
      state: { type: 'string', choices: ['DEAD', 'PENDING', 'DONE', 'RUNNING'] },
      code: { type: 'string' },
      limit: { type: 'int', min: 1, max: 10000 },
      all: { type: 'bool' },
      'dry-run': { type: 'bool' },
    },
    positional: 1,
    mutating: true,
  },
  clean: {
    summary: 'sweep leases, prune events/runs/snapshots, checkpoint WAL',
    flags: {
      'events-days': { type: 'int', min: 0, max: 3650 },
      'runs-days': { type: 'int', min: 0, max: 3650 },
      'keep-snapshots': { type: 'int', min: 0, max: 1000 },
      auto: { type: 'bool' },
      vacuum: { type: 'bool' },
      'dry-run': { type: 'bool' },
    },
    positional: 0,
    mutating: true,
  },
  backup: {
    summary: 'atomic WAL snapshot via VACUUM INTO (default <db>.v1-backup-<ts>.db)',
    flags: { out: { type: 'string' } },
    positional: 0,
    mutating: false,
  },
  'import-done': {
    summary: 'import completed (account,target) pairs from stage v4 as ACTION_DONE',
    flags: {
      'from-stage': { type: 'string' },
      limit: { type: 'int', min: 1, max: 100000 },
      all: { type: 'bool' },
      'dry-run': { type: 'bool' },
    },
    positional: 0,
    mutating: true,
  },
  proxies: {
    summary: 'SocksNode API: check balance, ensure or fetch rotating proxies',
    flags: {
      action: { type: 'string', choices: ['status', 'ensure', 'fetch'] },
      count: { type: 'int', min: 1, max: 20 },
      min: { type: 'int', min: 0, max: 100 },
      protocol: { type: 'string', choices: ['http', 'socks5'] },
      country: { type: 'string' },
      state: { type: 'string' },
      city: { type: 'string' },
      asn: { type: 'int', min: 1, max: 4294967295 },
      session: { type: 'string', choices: ['rotating', 'sticky'] },
      minutes: { type: 'int', min: 1, max: 1440 },
      pool: { type: 'string' },
      gateway: { type: 'string' },
      os: { type: 'string', choices: ['windows', 'android', 'ios', 'mac'] },
      label: { type: 'string' },
      out: { type: 'string' },
      'api-key': { type: 'string' },
      force: { type: 'bool' },
      'dry-run': { type: 'bool' },
    },
    positional: 0,
    mutating: true,
  },
  pause: {
    summary: 'stop the daemon from claiming work (agent/human switch)',
    flags: { reason: { type: 'string' } },
    positional: 0,
  },
  resume: {
    summary: 'clear PAUSED / PAUSED_NEEDS_HUMAN and allow work again',
    flags: {},
    positional: 0,
  },
  doctor: {
    summary: 'environment + data + proxy diagnostics',
    flags: { probe: { type: 'bool' } },
    positional: 0,
  },
  snapshot: {
    summary: 'print latest drift metadata and a short sanitized outline',
    flags: { lines: { type: 'int', min: 5, max: 200 } },
    positional: 0,
  },
  // ---- anti-detection workstream (see docs/PLAN_TRIEN_KHAI_DOI_SACH.md) ----
  identity: {
    summary: 'identity ledger: trust tier, home geo, ATO signals',
    flags: {
      action: { type: 'string', choices: ['summary', 'list', 'show', 'pin', 'import'] },
      email: { type: 'string' },
      city: { type: 'string' },
      ip: { type: 'string' },
      asn: { type: 'string' },
      age: { type: 'int', min: 0, max: 100000 },
      reviews: { type: 'int', min: 0, max: 100000 },
      hidden: { type: 'float', min: 0, max: 1 },
      social: { type: 'int', min: 0, max: 10000 },
      tz: { type: 'string' },
      proxy: { type: 'string' },
      repin: { type: 'bool' },
      tier: { type: 'int', min: 0, max: 3 },
      verified: { type: 'bool' },
      limit: { type: 'int', min: 1, max: 500 },
    },
    positional: 0,
  },
  observe: {
    summary: 'anonymous business enrichment + cohort bucket checks',
    flags: {
      enrich: { type: 'bool' },
      verify: { type: 'bool' },
      report: { type: 'bool' },
      alias: { type: 'string' },
      limit: { type: 'int', min: 1, max: 500 },
      'dry-run': { type: 'bool' },
    },
    positional: 0,
  },
  baseline: {
    summary: 'business pacing baseline: mu_90d, weekly cap, risk flag',
    flags: {
      action: { type: 'string', choices: ['summary', 'list', 'refresh', 'risk', 'funnel'] },
      alias: { type: 'string' },
      value: { type: 'float' },
      limit: { type: 'int', min: 1, max: 500 },
    },
    positional: 0,
  },
  graph: {
    summary: 'co-review graph: overlap, lockstep, near-biclique',
    flags: {
      action: { type: 'string', choices: ['summary', 'overlap', 'admit', 'clusters'] },
      account: { type: 'string' },
      alias: { type: 'string' },
      peer: { type: 'string' },
      window: { type: 'int', min: 1, max: 90 },
    },
    positional: 0,
  },
  content: {
    summary: 'stylometry guard: audit text, show history or campaign summary',
    flags: {
      action: { type: 'string', choices: ['audit', 'history', 'summary'] },
      text: { type: 'string' },
      file: { type: 'string' },
      account: { type: 'string' },
      rating: { type: 'int', min: 1, max: 5 },
      limit: { type: 'int', min: 1, max: 200 },
    },
    positional: 0,
  },
  postcare: {
    summary: 'post-care calendar: plan, due sessions, entropy metrics',
    flags: {
      action: { type: 'string', choices: ['summary', 'plan', 'due', 'complete', 'metrics'] },
      email: { type: 'string' },
      tier: { type: 'int', min: 0, max: 3 },
      weeks: { type: 'int', min: 1, max: 52 },
      id: { type: 'int', min: 1 },
      day: { type: 'string' },
      'dry-run': { type: 'bool' },
      limit: { type: 'int', min: 1, max: 200 },
    },
    positional: 0,
  },
  effort: {
    summary: 'tier-scoped effort ledger (M1:M2:M3 = 5:2:1)',
    flags: {
      action: { type: 'string', choices: ['summary', 'log', 'packages'] },
      package: { type: 'string' },
      tier: { type: 'int', min: 1, max: 3 },
      pd: { type: 'float', min: 0.01, max: 1000 },
      owner: { type: 'string' },
      day: { type: 'string' },
      note: { type: 'string' },
    },
    positional: 0,
  },
  gate: {
    summary: 'rollout gates G0-G5 and canary percentage',
    flags: {
      action: { type: 'string', choices: ['list', 'set', 'rollout'] },
      name: { type: 'string' },
      status: { type: 'string', choices: ['pending', 'pass', 'fail', 'blocked'] },
      note: { type: 'string' },
    },
    positional: 0,
  },
  guard: {
    summary: 'preflight log: what would have been blocked, by reason',
    flags: {
      action: { type: 'string', choices: ['summary', 'log'] },
      limit: { type: 'int', min: 1, max: 500 },
    },
    positional: 0,
  },
  help: { summary: 'this help', flags: {}, positional: 0 },
  version: { summary: 'print version', flags: {}, positional: 0 },
};

function camel(k) {
  return String(k).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}

function fail(message, extra) {
  throw new AppError(CODES.USAGE_ERROR, message, extra || {});
}

function coerce(name, spec, raw) {
  if (spec.type === 'bool') {
    if (raw === undefined) return true;
    const s = String(raw).toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(s)) return true;
    if (['0', 'false', 'no', 'off'].includes(s)) return false;
    fail(`flag --${name} expects true/false, got "${raw}"`);
  }
  if (spec.type === 'int') {
    if (!/^-?\d+$/.test(String(raw))) fail(`flag --${name} expects an integer, got "${raw}"`);
    const n = Number(raw);
    if (spec.min != null && n < spec.min) fail(`flag --${name} must be >= ${spec.min}`);
    if (spec.max != null && n > spec.max) fail(`flag --${name} must be <= ${spec.max}`);
    return n;
  }
  if (spec.type === 'float') {
    const n = Number(raw);
    if (!Number.isFinite(n)) fail(`flag --${name} expects a number, got "${raw}"`);
    if (spec.min != null && n < spec.min) fail(`flag --${name} must be >= ${spec.min}`);
    if (spec.max != null && n > spec.max) fail(`flag --${name} must be <= ${spec.max}`);
    return n;
  }
  if (spec.choices && !spec.choices.includes(String(raw))) {
    fail(`flag --${name} must be one of: ${spec.choices.join(', ')}`);
  }
  return String(raw);
}

function parse(argv) {
  const args = Array.isArray(argv) ? argv.slice() : [];
  const jsonHint = args.includes('--json') || process.env.AGENT_JSON === '1' || !process.stdout.isTTY;
  if (!args.length) {
    return { cmd: 'status', flags: {}, jsonHint, positional: [] };
  }
  if (args[0] === '-h' || args[0] === '--help') return { cmd: 'help', flags: {}, jsonHint, positional: [] };
  if (args[0] === '-v' || args[0] === '--version') return { cmd: 'version', flags: {}, jsonHint, positional: [] };
  if (args[0].startsWith('-')) {
    fail(`expected a command before flags, got "${args[0]}"`, { usage: true });
  }

  const cmd = args.shift();
  if (!COMMANDS[cmd]) fail(`unknown command "${cmd}"`, { usage: true, commands: Object.keys(COMMANDS) });
  const spec = COMMANDS[cmd];
  const flags = {};
  const positional = [];

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === '--') {
      for (const rest of args.slice(i + 1)) positional.push(rest);
      break;
    }
    if (!token.startsWith('-') || token === '-') {
      positional.push(token);
      continue;
    }
    let name;
    let inline;
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      name = eq >= 0 ? token.slice(2, eq) : token.slice(2);
      inline = eq >= 0 ? token.slice(eq + 1) : undefined;
    } else if (token === '-h') name = 'help';
    else if (token === '-v') name = 'version';
    else fail(`unknown short flag "${token}"`);

    const def = spec.flags[name] || GLOBAL[name];
    if (!def) fail(`unknown flag --${name} for command "${cmd}"`, { usage: true });
    if (def.type === 'bool') {
      flags[camel(name)] = coerce(name, def, inline);
      continue;
    }
    let value = inline;
    if (value === undefined) {
      value = args[i + 1];
      if (value === undefined || (String(value).startsWith('--') && value !== '--')) {
        fail(`flag --${name} requires a value`);
      }
      i++;
    }
    flags[camel(name)] = coerce(name, def, value);
  }

  if (positional.length > (spec.positional || 0)) {
    fail(`command "${cmd}" accepts ${spec.positional || 0} positional argument(s), got ${positional.length}`, { usage: true });
  }
  if (positional.length && (cmd === 'inspect' || cmd === 'retry-dead')) {
    if (flags.id && flags.id !== positional[0]) fail('specify the id either positionally or with --id, not both');
    flags.id = positional[0];
  }

  if (cmd !== 'seed' && flags.all && flags.limit) fail('--all and --limit are mutually exclusive');
  if (flags.noLegacy && flags.fromLegacy) fail('--from-legacy and --no-legacy are mutually exclusive');
  if (flags.help) return { cmd: 'help', flags, jsonHint, positional: [] };

  return { cmd, flags, jsonHint, positional, spec };
}

function usageText() {
  const lines = [];
  lines.push('agent CLI - single-engine v2 (PENDING -> RUNNING -> DONE/DEAD)');
  lines.push('');
  lines.push('Usage: node agent/bin/cli.js <command> [flags]');
  lines.push('');
  for (const [name, spec] of Object.entries(COMMANDS)) {
    if (name === 'help' || name === 'version') continue;
    const flags = Object.keys(spec.flags);
    lines.push(`  ${name.padEnd(12)} ${spec.summary}`);
    if (flags.length) lines.push(`               flags: ${flags.map(f => '--' + f).join(' ')}`);
  }
  lines.push('');
  lines.push('Global flags: --json --offline --data DIR --proxies FILE --config FILE');
  lines.push('              --timeout-ms N --force-lock --allow-concurrent --verbose');
  lines.push('');
  lines.push('Exit codes: 0 ok | 1 config/usage | 2 rate-limit/timeout | 3 schema drift | 4 proxies/sessions');
  return lines.join('\n');
}

module.exports = { parse, usageText, COMMANDS, GLOBAL, EXIT };
