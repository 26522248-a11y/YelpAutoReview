'use strict';
const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), os = require('os'), path = require('path');
const C = require('../lib/core');
const V = require('../lib/vault');

test('pairs: oxylabs, exact, http URL, socks5 URL', () => {
  const f = path.join(os.tmpdir(), 'pairs-' + Date.now() + '.txt');
  fs.writeFileSync(f, 'user-pass:secret\n1.2.3.4:8080:alice:p@ss:wd\nhttp://bob:pw@5.6.7.8:3128\nsocks5://carl:xx@9.9.9.9:1080\n# comment\n');
  const p = C.pairs(f);
  fs.unlinkSync(f);
  assert.equal(p.length, 4);
  assert.deepEqual(p[0], { u: 'user-pass', p: 'secret' });
  assert.equal(p[1].host, '1.2.3.4'); assert.equal(p[1].port, 8080); assert.equal(p[1].u, 'alice'); assert.equal(p[1].p, 'p@ss:wd'); assert.equal(p[1].kind, 'http');
  assert.equal(p[2].kind, 'http'); assert.equal(p[2].host, '5.6.7.8');
  assert.equal(p[3].kind, 'socks5'); assert.equal(p[3].u, 'carl');
});

test('session: exact proxy unchanged, oxylabs gets sticky suffix', () => {
  const ex = { host: '1.1.1.1', port: 1, u: 'a', p: 'b' };
  assert.equal(C.session(ex).host, '1.1.1.1');
  assert.equal(C.session(ex).u, 'a');
  const s = C.session({ u: 'customer-x', p: 'y' }, 1800, 'dallas');
  assert.ok(s.u.includes('-city-dallas'));
  assert.ok(s.u.includes('-sessid-'));
  assert.ok(s.u.endsWith('-sesstime-1800'));
});

test('vault: AES roundtrip + rejects non-backup', () => {
  const buf = Buffer.from('hello backup');
  assert.equal(V.decrypt(V.encrypt(buf)).toString(), 'hello backup');
  assert.throws(() => V.decrypt(Buffer.from('nope')));
});

test('socks5: handshake with local mock', async () => {
  const net = require('net');
  const srv = net.createServer(s => {
    let st = 0;
    s.on('data', () => {
      if (st === 0) { s.write(Buffer.from([5, 2])); st = 1; return; }
      if (st === 1) { s.write(Buffer.from([1, 0])); st = 2; return; }
      if (st === 2) s.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 80]));
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const sock = await C.openTunnel({ host: '127.0.0.1', port: srv.address().port, u: 'u', p: 'p', kind: 'socks5' }, 'example.com', 443, 5000);
  assert.ok(sock);
  sock.destroy();
  srv.close();
});

test('secure: DPAPI roundtrip', { skip: process.platform !== 'win32' }, () => {
  const S = require('../lib/secure');
  const b = Buffer.from('secret payload');
  assert.equal(S.unprotect(S.protect(b)).toString(), 'secret payload');
});
