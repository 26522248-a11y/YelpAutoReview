'use strict';
const fs = require('fs');
const crypto = require('crypto');

// Offline worker: same record shape as batch-fast.js, no Chrome, no proxy, no network.
// Used by `run.js run --mock` and by the integration test to prove that every row
// reaches a terminal verdict (or an explicit retry state) and that re-runs are no-ops.
const LIST = process.env.LIST;
const OUT = process.env.OUT;
const MODE = process.env.MOCK_MODE || 'mixed';
const CRASH_AT = Number(process.env.MOCK_CRASH_AT || -1);
const FAIL_AT = Number(process.env.MOCK_FAIL_AT || -1);
const EMPTY_TOKENS = Number(process.env.MOCK_EMPTY_TOKENS || 0);

const rec = o => fs.appendFileSync(OUT, `${JSON.stringify(o)}\n`);
const h = s => crypto.createHash('sha256').update(s).digest();
const sleep = () => new Promise(r => setTimeout(r, 1));

(async () => {
  const creds = fs.readFileSync(LIST, 'utf8').split(/\r?\n/).filter(l => l.includes(':')).map(l => {
    const i = l.indexOf(':');
    return { email: l.slice(0, i), pass: l.slice(i + 1) };
  });
  rec({ event: 'start', n: creds.length, mode: 'mock', path: process.env.POST_PATH || '/mock' });

  // Fault modes that must not depend on Chrome or a proxy.
  if (MODE === 'dom-drift') {
    rec({ event: 'hydrated', lane: 'mock', ok: false, detail: '{"f":false,"h":true,"l":260000}' });
    rec({ event: 'abort', why: 'hydrate', reason: 'no-form' });
    process.exit(4);
  }
  if (MODE === 'tz-mismatch') {
    rec({ event: 'tz', info: '{"tz":"Asia/Saigon","off":-420}' });
    rec({ event: 'abort', why: 'tz' });
    process.exit(4);
  }
  if (MODE === 'session-mismatch') {
    rec({ event: 'ip', ip: '203.0.113.9' });
    rec({ event: 'session_mismatch', expect: '198.51.100.7', got: '203.0.113.9' });
    process.exit(4);
  }
  let validated = 0, success = 0, closed = 0, link = 0, able = 0, tokfail = 0, posted = 0;
  const successes = [];

  for (let i = 0; i < creds.length; i++) {
    if (i === CRASH_AT) { rec({ event: 'abort', why: 'crash', at: i + 1 }); process.exit(3); }
    const c = creds[i];
    if (MODE !== 'all-invalid') await sleep();

    if (EMPTY_TOKENS && i < EMPTY_TOKENS) {
      tokfail++;
      rec({ event: 'tokfail', at: i + 1, lane: 'mock', tokMs: 40000, streak: i + 1 });
      rec({ i: i + 1, email: c.email, pass: c.pass, lane: 'mock', status: 200, success: false, validated: false, unable: true, link: false, closed: false, tokLen: 0, tokMs: 40000, postMs: 900, body: "We're unable to log you in right now.", profileStatus: null, zss: 0, zssLen: 0, cookies: null, ms: 40900 });
      continue;
    }

    if (i === FAIL_AT) {
      posted++;
      rec({ event: 'r403', at: i + 1, posted, lane: 'mock', body: 'Forbidden' });
      rec({ i: i + 1, email: c.email, pass: c.pass, lane: 'mock', status: 403, success: false, validated: false, unable: false, link: false, closed: false, tokLen: 1900, tokMs: 1000, postMs: 300, body: 'Forbidden', profileStatus: null, zss: 0, zssLen: 0, cookies: null, ms: 1300 });
      continue;
    }
    if (MODE === 'mid-407' && i === Math.floor(creds.length / 2)) {
      posted++;
      rec({ event: 'r407', at: i + 1, posted, lane: 'mock', body: 'traffic limit reached' });
      rec({ i: i + 1, email: c.email, pass: c.pass, lane: 'mock', status: 407, success: false, validated: false, unable: false, link: false, closed: false, tokLen: 1900, tokMs: 1000, postMs: 300, body: 'traffic limit reached', profileStatus: null, zss: 0, zssLen: 0, cookies: null, ms: 1300 });
      process.exit(0);
    }

    const d = h(`${c.email}:${c.pass}`);
    const bucket = MODE === 'all-invalid' ? 50 : MODE === 'all-link' ? 90 : d[0] % 100;
    posted++;
    let out;
    if (bucket < 2) {
      success++;
      out = { success: true, zssLen: 30, profileStatus: 200, body: '{"success":true}', cookies: `<30-char-zss-${d.toString('hex').slice(0, 8)}>` };
      successes.push({ email: c.email, pass: c.pass, lane: 'mock', profileStatus: 200, zss: [{ d: '.yelp.com', len: 30 }], cookies: 'zss=...' });
    } else if (bucket < 5) {
      closed++;
      out = { body: '{"errors":["This account has been closed."]}' };
    } else if (bucket < 85) {
      validated++;
      out = { body: '{"errors":["The email address or password you entered is incorrect."],"error_fields":["password"]}' };
    } else if (bucket < 94) {
      link++;
      out = { body: "{\"require_link\":true,\"errors\":[\"We need to confirm it's really you\"]}" };
    } else if (bucket < 98) {
      able++;
      out = { body: "{\"errors\":[\"We're unable to log you in right now.\"]}" };
    } else {
      rec({ event: 'retry_route', at: i + 1, lane: 'mock' });
      out = { body: '{"errors":["We had some trouble sending a login link"]}' };
    }

    rec({
      i: i + 1, email: c.email, pass: c.pass, lane: 'mock', status: 200,
      success: !!out.success, validated: /password you entered is incorrect/.test(out.body || ''), unable: /unable to log you in/.test(out.body || ''),
      link: !!out.success ? false : /confirm it|login link|magic link|require_link/.test(out.body || ''),
      closed: /has been closed/.test(out.body || ''),
      tokLen: 1900, tokMs: 900, postMs: 700, body: out.body,
      profileStatus: out.profileStatus || null, zss: out.zssLen ? 1 : 0, zssLen: out.zssLen || 0,
      cookies: out.cookies || null, ms: 1600
    });
  }

  const bytes = creds.length * 4800;
  rec({ event: 'summary', mode: 'mock', processed: posted, posted, validated, success, unable: able, link, closed, unknown: 0, r429: 0, r403: 0, r407: 0, tokFail: tokfail, bytes, mb: Math.round(bytes / 1048576 * 10) / 10, bytesPerPost: 4800, secs: 1, successes, path: process.env.POST_PATH || '/mock', paceRate: 0, budget: creds.length, reloads: 0, unresolved: 0, lanes: [{ host: 'mock', ready: true, dead: false, posted, r429: 0, tokFail: tokfail }] });
  process.exit(0);
})();
