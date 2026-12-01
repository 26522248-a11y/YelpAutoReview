'use strict';
const { request } = require('./http');

const DOC = {
  query: 'b63898b6758757ed72037460fdc3aa902b09c4b2099947245537c2dd0c7cf34e',
};
const H = name => ({ 'content-type': 'application/json', 'x-apollo-operation-name': name, origin: 'https://www.yelp.com', referer: 'https://www.yelp.com/' });

async function resolveAlias(px, alias) {
  const body = JSON.stringify([{ operationName: 'NotRecommendedReviewsPageData', variables: { businessEncidOrAlias: alias, nrrFirst: 1, nrrAfter: null, removedFirst: 1, removedAfter: null }, extensions: { operationType: 'query', documentId: DOC.query } }]);
  const r = await request(px, { method: 'POST', path: '/gql/batch', body, headers: H('NotRecommendedReviewsPageData') });
  const j = JSON.parse(r.body), b = j[0] && j[0].data && j[0].data.businessByEncidOrAlias;
  if (!b || !b.encid) throw new Error('resolve fail: ' + alias + ' :: ' + (r.body || '').slice(0, 180));
  return { encid: b.encid, alias: b.alias || alias, name: b.name || '' };
}

async function verifyAlias(px, alias, encids) {
  const body = JSON.stringify([{ operationName: 'NotRecommendedReviewsPageData', variables: { businessEncidOrAlias: alias, nrrFirst: 100, nrrAfter: null, removedFirst: 100, removedAfter: null }, extensions: { operationType: 'query', documentId: DOC.query } }]);
  const r = await request(px, { method: 'POST', path: '/gql/batch', body, headers: H('NotRecommendedReviewsPageData') });
  const j = JSON.parse(r.body), b = j[0] && j[0].data && j[0].data.businessByEncidOrAlias;
  if (!b) throw new Error('verify fail: ' + alias);
  const nr = new Set((b.notRecommendedReviews.edges || []).map(e => e.node.encid));
  const rm = new Set((b.adminRemovedReviews.edges || []).map(e => e.node.encid));
  return encids.map(e => ({ encid: e, state: rm.has(e) ? 'removed' : nr.has(e) ? 'filtered' : 'recommended' }));
}

module.exports = { resolveAlias, verifyAlias };
