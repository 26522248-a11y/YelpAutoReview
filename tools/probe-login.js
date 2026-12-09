'use strict';
// Probe Yelp /login/ through the first proxy: length + key markers (no secrets printed).
const https = require('https');
const fs = require('fs');
const C = require('../autoreview/lib/core');
const { parseProxies } = require('../agent/src/state/proxies');

(async () => {
  const proxies = parseProxies(fs.readFileSync('proxies.txt', 'utf8'));
  const px = proxies[0];
  console.log('proxy', px.host, px.port, 'auth', !!px.u, 'kind', px.kind);
  const sock = await C.openTunnel(px, 'www.yelp.com', 443, 20000);
  const req = https.request({
    host: 'www.yelp.com', path: '/login/', method: 'GET', createConnection: () => sock, agent: false,
    headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
      accept: 'text/html,application/xhtml+xml',
      'accept-language': 'en-US,en;q=0.9',
    },
  }, res => {
    let body = '';
    res.on('data', d => { body += d; });
    res.on('end', () => {
      console.log(JSON.stringify({
        status: res.statusCode, bytes: body.length,
        ajaxLogin: body.includes('ajax-login'), hcaptcha: body.toLowerCase().includes('hcaptcha'),
        csrftok: body.includes('csrftok'), challenge: /datadome|captcha-delivery/i.test(body),
        title: (body.match(/<title>([^<]*)/) || [])[1] || '',
      }));
    });
  });
  req.on('error', e => console.log('ERR', e.message));
  req.setTimeout(30000, () => { req.destroy(); console.log('timeout'); });
  req.end();
})();
