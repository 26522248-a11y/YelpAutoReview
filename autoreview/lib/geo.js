'use strict';
// Suy ra thành phố/state/timezone của business từ 50 review public + geocode, cache lại.
const fs = require('fs'), path = require('path');
const C = require('./core');

const FILE = path.join(C.DIR, 'geo.json');
const DOC = 'b63898b6758757ed72037460fdc3aa902b09c4b2099947245537c2dd0c7cf34e';
const TZ = {
  AL: 'America/Chicago', AK: 'America/Anchorage', AZ: 'America/Phoenix', AR: 'America/Chicago', CA: 'America/Los_Angeles',
  CO: 'America/Denver', CT: 'America/New_York', DE: 'America/New_York', DC: 'America/New_York', FL: 'America/New_York',
  GA: 'America/New_York', HI: 'Pacific/Honolulu', ID: 'America/Boise', IL: 'America/Chicago', IN: 'America/Indiana/Indianapolis',
  IA: 'America/Chicago', KS: 'America/Chicago', KY: 'America/New_York', LA: 'America/Chicago', ME: 'America/New_York',
  MD: 'America/New_York', MA: 'America/New_York', MI: 'America/Detroit', MN: 'America/Chicago', MS: 'America/Chicago',
  MO: 'America/Chicago', MT: 'America/Denver', NE: 'America/Chicago', NV: 'America/Los_Angeles', NH: 'America/New_York',
  NJ: 'America/New_York', NM: 'America/Denver', NY: 'America/New_York', NC: 'America/New_York', ND: 'America/Chicago',
  OH: 'America/New_York', OK: 'America/Chicago', OR: 'America/Los_Angeles', PA: 'America/New_York', RI: 'America/New_York',
  SC: 'America/New_York', SD: 'America/Chicago', TN: 'America/Chicago', TX: 'America/Chicago', UT: 'America/Denver',
  VT: 'America/New_York', VA: 'America/New_York', WA: 'America/Los_Angeles', WV: 'America/New_York', WI: 'America/Chicago', WY: 'America/Denver',
};
const OFF = { '-5': 'America/New_York', '-6': 'America/Chicago', '-7': 'America/Denver', '-8': 'America/Los_Angeles', '-9': 'America/Anchorage', '-10': 'Pacific/Honolulu' };
const OFFH = { 'America/Los_Angeles': -8, 'America/Denver': -7, 'America/Phoenix': -7, 'America/Chicago': -6, 'America/New_York': -5, 'America/Detroit': -5, 'America/Indiana/Indianapolis': -5, 'America/Boise': -7, 'America/Anchorage': -9, 'Pacific/Honolulu': -10 };

const all = () => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { return {}; } };
const get = alias => all()[alias] || null;
function put(alias, g) { const a = all(); a[alias] = g; fs.mkdirSync(C.DIR, { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(a, null, 1)); return g; }
const slug = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');

function mode(list) {
  const m = new Map();
  for (const x of list) m.set(x, (m.get(x) || 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1])[0] || null;
}

async function infer(px, alias) {
  const body = JSON.stringify([{ operationName: 'NotRecommendedReviewsPageData', variables: { businessEncidOrAlias: alias, nrrFirst: 50, nrrAfter: null, removedFirst: 1, removedAfter: null }, extensions: { operationType: 'query', documentId: DOC } }]);
  const r = await C.req(px, { method: 'POST', path: '/gql/batch', body, headers: { 'content-type': 'application/json', 'x-apollo-operation-name': 'NotRecommendedReviewsPageData', origin: 'https://www.yelp.com', referer: 'https://www.yelp.com/' } });
  const j = JSON.parse(r.body)[0].data.businessByEncidOrAlias;
  const edges = (j.notRecommendedReviews && j.notRecommendedReviews.edges) || [];
  const locs = [], offs = [];
  for (const e of edges) {
    const loc = e.node.author && e.node.author.displayLocation;
    if (loc) {
      const m = String(loc).match(/([^,]+),\s*([A-Z]{2})\s*$/);
      if (m) locs.push(m[1].trim() + ', ' + m[2]);
    }
    const dt = e.node.createdAt && e.node.createdAt.localDateTimeForBusiness;
    const om = dt && String(dt).match(/([+-]\d{2}):\d{2}$/);
    if (om) offs.push(om[1]);
  }
  const top = mode(locs);
  let city = '', state = '';
  if (top) { const p = top[0].split(', '); city = p[0]; state = p[1]; }
  else {
    const tok = alias.split('-');
    const st = tok.find(t => TZ[t.toUpperCase()]);
    if (st) state = st.toUpperCase();
  }
  const tz = TZ[state] || (mode(offs) ? OFF[String(parseInt(mode(offs)[0], 10))] : null) || null;
  if (!city && !tz) return null;
  return { city, state, tz, lat: null, lng: null, source: 'reviews', at: new Date().toISOString() };
}

async function geocode(city, state, alias) {
  if (!city) return null;
  try {
    const q = encodeURIComponent((alias ? alias.split('-').slice(0, 3).join(' ') + ', ' : '') + city + ', ' + state + ', USA');
    const r = await fetch('https://nominatim.openstreetmap.org/search?format=json&limit=1&q=' + q, { headers: { 'user-agent': 'YelpAutoReview/1.0' }, signal: AbortSignal.timeout(6000) });
    const j = await r.json();
    if (j && j[0]) return { lat: parseFloat(j[0].lat), lng: parseFloat(j[0].lon) };
  } catch (e) {}
  return null;
}

async function ensure(alias, px) {
  if (get(alias)) return get(alias);
  const g = await infer(px, alias);
  if (!g) return null;
  const c = await geocode(g.city, g.state, alias);
  if (c) { g.lat = c.lat; g.lng = c.lng; }
  return put(alias, g);
}

async function apply(s, g) {
  if (!g) return;
  if (g.tz) await s.S('Emulation.setTimezoneOverride', { timezoneId: g.tz }).catch(() => {});
  if (g.lat != null && g.lng != null) {
    await s.S('Browser.grantPermissions', { origin: 'https://www.yelp.com', permissions: ['geolocation'] }).catch(() => {});
    await s.S('Emulation.setGeolocationOverride', { latitude: g.lat, longitude: g.lng, accuracy: 25 }).catch(() => {});
  }
}

function visitTs(g) {
  const d = new Date(Date.now() - (2 + Math.floor(Math.random() * 8)) * 86400e3);
  const off = (g && OFFH[g.tz] != null) ? OFFH[g.tz] : -6;
  const hour = 10 + Math.floor(Math.random() * 9);
  return Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour - off, Math.floor(Math.random() * 60)) / 1000);
}

module.exports = { get, put, ensure, apply, visitTs, slug, infer, geocode };
