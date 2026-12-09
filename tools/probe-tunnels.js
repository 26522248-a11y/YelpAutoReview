'use strict';
const fs = require('fs');
const C = require('../autoreview/lib/core');
const { parseProxies } = require('../agent/src/state/proxies');

(async () => {
  const proxies = parseProxies(fs.readFileSync('proxies.txt', 'utf8'));
  const out = [];
  for (let i = 0; i < proxies.length; i++) {
    const px = proxies[i];
    const tag = String(px.u || '').slice(0, 12) + '…';
    try {
      const sock = await C.openTunnel(px, 'www.yelp.com', 443, 15000);
      sock.destroy();
      out.push({ i, tag, ok: true });
    } catch (e) {
      out.push({ i, tag, ok: false, err: String(e.message || e).slice(0, 60) });
    }
  }
  console.log(JSON.stringify(out, null, 1));
})();
