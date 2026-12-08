'use strict';
// Browser fingerprint profiles. The goal is not a byte-perfect JA3 clone
// (Node/OpenSSL cannot reproduce every Chrome extension), but the TLS/HTTP2
// shape must stop looking like a bare Node client: Chrome cipher order, curves,
// ALPN h2, Chrome SETTINGS, sec-ch-ua/sec-fetch headers and header order.
// For an exact browser fingerprint use adapters.actionTransport=browser.

const CHROME_VERSION = '158';

const CHROME_CIPHERS = [
  'TLS_AES_128_GCM_SHA256',
  'TLS_AES_256_GCM_SHA384',
  'TLS_CHACHA20_POLY1305_SHA256',
  'ECDHE-ECDSA-AES128-GCM-SHA256',
  'ECDHE-RSA-AES128-GCM-SHA256',
  'ECDHE-ECDSA-AES256-GCM-SHA384',
  'ECDHE-RSA-AES256-GCM-SHA384',
  'ECDHE-ECDSA-CHACHA20-POLY1305',
  'ECDHE-RSA-CHACHA20-POLY1305',
  'ECDHE-RSA-AES128-SHA',
  'ECDHE-RSA-AES256-SHA',
  'AES128-GCM-SHA256',
  'AES256-GCM-SHA384',
  'AES128-SHA',
  'AES256-SHA',
].join(':');

const HEADER_ORDER = [
  'host', 'connection', 'content-length', 'sec-ch-ua', 'sec-ch-ua-mobile',
  'sec-ch-ua-platform', 'upgrade-insecure-requests', 'user-agent', 'content-type',
  'accept', 'origin', 'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest',
  'referer', 'accept-encoding', 'accept-language', 'cookie', 'priority', 'dnt',
  'x-apollo-operation-name',
];

const PROFILES = {
  chrome: {
    name: 'chrome',
    tls: {
      minVersion: 'TLSv1.2',
      maxVersion: 'TLSv1.3',
      ciphers: CHROME_CIPHERS,
      ecdhCurve: 'X25519:prime256v1:secp384r1',
      honorCipherOrder: true,
    },
    h2: {
      headerTableSize: 65536,
      enablePush: false,
      initialWindowSize: 6291456,
      maxHeaderListSize: 262144,
      maxConcurrentStreams: 1000,
    },
    headers: {
      'sec-ch-ua': `"Chromium";v="${CHROME_VERSION}", "Google Chrome";v="${CHROME_VERSION}", "Not?A_Brand";v="24"`,
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': '"Windows"',
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'cors',
      'sec-fetch-dest': 'empty',
      'upgrade-insecure-requests': '1',
      priority: 'u=1, i',
      dnt: '1',
    },
    order: HEADER_ORDER,
  },
  node: {
    name: 'node',
    tls: { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.3' },
    h2: {},
    headers: {},
    order: [],
  },
};

function profileOf(name) {
  return PROFILES[String(name || 'chrome').toLowerCase()] || PROFILES.chrome;
}

function tlsOptions(name, servername) {
  const p = profileOf(name);
  return { servername, ...p.tls };
}

function h2Settings(name) {
  return { ...profileOf(name).h2 };
}

function baseHeaders(name, ua) {
  const p = profileOf(name);
  if (p.name !== 'chrome') return {};
  const text = String(ua || '');
  const m = text.match(/Chrome\/(\d+)/);
  const major = m ? m[1] : CHROME_VERSION;
  const mobile = /Android|Mobile/i.test(text) ? '?1' : '?0';
  const platform = /Windows/i.test(text) ? '"Windows"'
    : /Macintosh|Mac OS X/i.test(text) ? '"macOS"'
      : /Android/i.test(text) ? '"Android"'
        : /Linux/i.test(text) ? '"Linux"' : '"Windows"';
  return {
    ...p.headers,
    'sec-ch-ua': `"Chromium";v="${major}", "Google Chrome";v="${major}", "Not?A_Brand";v="24"`,
    'sec-ch-ua-mobile': mobile,
    'sec-ch-ua-platform': platform,
  };
}

// Stable header order. Node's http1 writer follows insertion order; h2 lower
// cases keys but keeps our sequence for regular headers.
function orderHeaders(name, headers) {
  const order = profileOf(name).order || [];
  const idx = new Map(order.map((k, i) => [k, i]));
  return Object.entries(headers || {})
    .filter(([, v]) => v !== undefined && v !== null)
    .sort((a, b) => {
      const ia = idx.has(a[0].toLowerCase()) ? idx.get(a[0].toLowerCase()) : 999;
      const ib = idx.has(b[0].toLowerCase()) ? idx.get(b[0].toLowerCase()) : 999;
      if (ia !== ib) return ia - ib;
      return 0;
    })
    .reduce((acc, [k, v]) => { acc[k] = v; return acc; }, {});
}

module.exports = { PROFILES, CHROME_VERSION, profileOf, tlsOptions, h2Settings, baseHeaders, orderHeaders };
