'use strict';
// Print exit ip/tz for each proxy in proxies.txt (through the proxy, via C.geo).
const fs = require('fs');
const C = require('../autoreview/lib/core');
const { parseProxies } = require('../agent/src/state/proxies');

(async () => {
  const proxies = parseProxies(fs.readFileSync('proxies.txt', 'utf8'));
  const out = [];
  for (let i = 0; i < proxies.length; i++) {
    const g = await C.geo(proxies[i]);
    out.push({ i, ip: g.ip, tz: g.tz });
  }
  console.log(JSON.stringify(out, null, 1));
})();
