'use strict';
const test = require('node:test'), assert = require('node:assert');
const M = require('../lib/model');

test('geoCompatible: cùng vùng / lệch 1h / lệch 3h', () => {
  assert.equal(M.geoCompatible('America/Chicago', 'America/Chicago'), true);
  assert.equal(M.geoCompatible('America/Chicago', 'America/New_York'), true); // lệch 1h
  assert.equal(M.geoCompatible('America/Los_Angeles', 'America/New_York'), false); // lệch 3h
  assert.equal(M.geoCompatible('America/Los_Angeles', 'America/Denver'), true); // lệch 1h
  assert.equal(M.geoCompatible(null, 'America/New_York'), true); // thiếu dữ liệu thì không chặn
});

test('trustOf/canPost: account yếu bị chặn, account chưa check thì cho qua', () => {
  const weak = { stats: { reviews: 1, avatar: false }, checkedAt: '2026-01-01' };
  const strong = { stats: { reviews: 12, avatar: true }, checkedAt: '2026-01-01' };
  const unknown = { state: 'new' };
  assert.equal(M.trustOf(weak), 'weak');
  assert.equal(M.trustOf(strong), 'solid');
  assert.equal(M.canPost(weak).ok, false);
  assert.equal(M.canPost(strong).ok, true);
  assert.equal(M.canPost(unknown).ok, true);
});

test('tzOffset: US timezones', () => {
  assert.equal(M.tzOffset('America/New_York'), -5);
  assert.equal(M.tzOffset('America/Los_Angeles'), -8);
  assert.equal(M.tzOffset('Asia/Ho_Chi_Minh'), 7);
});
