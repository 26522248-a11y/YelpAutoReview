'use strict';
const C = require('../lib/core');
const fs = require('fs');
const tpl = process.env.NR_PROXY || (() => { try { return fs.readFileSync('data/nr-proxy.txt', 'utf8').trim(); } catch (e) { return ''; } })();
if (!tpl) { console.error('thiếu proxy: env NR_PROXY hoặc data/nr-proxy.txt'); process.exit(2); }
const px = C.pairsText(tpl.replace('{sid}', 'v' + Math.random().toString(16).slice(2, 6)))[0];
const QDOC = 'b63898b6758757ed72037460fdc3aa902b09c4b2099947245537c2dd0c7cf34e';
const GH = n => ({ 'content-type': 'application/json', 'x-apollo-operation-name': n, origin: 'https://www.yelp.com', referer: 'https://www.yelp.com/' });
const want = ['zr2J6KMpoo0EOyymjdtgZQ', 'mMEXrXB2YTdL5a7QGPpMUA', '-SCbzt_s35aoj7JHOVmU6g', 'mKyYXwDjrMJRSgEMojti3Q', 'UpvHfltmZr1mi7Nqkvk2ZQ', '9fk4ij8z-GXKIAuBh24UDA', 'Z-2NYSd4GNNRudKoloCuxA'];
(async () => {
  for (const alias of ['paradise-nails-and-spa-beaverton', 'marlen-s-nail-bar-katy']) {
    const body = JSON.stringify([{ operationName: 'NotRecommendedReviewsPageData', variables: { businessEncidOrAlias: alias, nrrFirst: 100, nrrAfter: null, removedFirst: 1, removedAfter: null }, extensions: { operationType: 'query', documentId: QDOC } }]);
    const r = await C.req(px, { method: 'POST', path: '/gql/batch', body, headers: GH('NotRecommendedReviewsPageData'), timeout: 45000 });
    const b = (JSON.parse(r.body)[0] || {}).data?.businessByEncidOrAlias;
    const m = new Map();
    for (const [st, edges] of [['filtered', b.notRecommendedReviews?.edges || []], ['removed', b.adminRemovedReviews?.edges || []]]) for (const e of edges) if (want.includes(e.node.encid)) m.set(e.node.encid, { st, text: e.node.text?.full || '', name: e.node.author?.displayName });
    console.log('=== ' + alias);
    for (const e of want.filter(x => !m.size || true)) {
      const x = m.get(e);
      if (x) console.log('  NR ' + e + ' ' + (x.name || '') + ' | ' + x.text.slice(0, 90).replace(/\s+/g, ' '));
    }
    for (const e of want.filter(x => !m.has(x))) console.log('  recommended/không còn NR ' + e);
  }
})();
