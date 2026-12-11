'use strict';
// Test fixture: run one Runner job against a slow adapter so the parent can
// stop it mid-flight and observe lock/DB state.
// Usage: node signal-runner.js <dataDir>
const { Runner } = require('../../src/engines/runner');
const { Bridge } = require('../../src/state/bridge');
const { load } = require('../../src/core/config');

const dir = process.argv[2];
const cfg = load({ dataDir: dir });
cfg.offline = true;
const bridge = new Bridge(cfg.bridge.file, {});
const noop = { debug() {}, info() {}, warn() {}, error() {} };
let closed = false;
const browser = { close() { closed = true; } };
const adapter = {
  openProfile: async () => {
    // Long enough for the parent to send the signal.
    await new Promise(r => setTimeout(r, 8000));
    return { loggedIn: true, loginRequired: false, browser, session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua' } };
  },
  login: async () => { throw new Error('must not login'); },
  create: async () => { throw new Error('must not create'); },
  close() {},
};
const runner = new Runner({ cfg, bridge, adapterFactory: () => adapter, offline: true, log: noop });
runner.run({ limit: 1 }).then(out => {
  process.stdout.write(JSON.stringify({ ok: true, stopped: out.stopped }));
  bridge.close();
  process.exit(0);
}).catch(e => {
  bridge.close();
  process.stderr.write(String(e && e.stack || e));
  process.exit(1);
});
process.on('exit', () => { try { bridge.close(); } catch (e) {} });
