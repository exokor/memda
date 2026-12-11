'use strict';
// The server-side
// loaf-burst sanitizer keeps the page's wsTypes attribution.
const { test } = require('node:test');
const assert = require('node:assert/strict');
test('the server sanitizer keeps wsTypes (string, <= 120) and drops a non-string', () => {
  const { sanitizeLoafBurstEntries } = require('../lib/kernel');
  const kept = sanitizeLoafBurstEntries([{ fn: 'ws.onmessage', dur: 102, wsTypes: 'sessions-delta:7,frame-v2:1' }]);
  assert.equal(kept[0].wsTypes, 'sessions-delta:7,frame-v2:1');
  const long = sanitizeLoafBurstEntries([{ fn: 'x', dur: 101, wsTypes: 'a'.repeat(300) }]);
  assert.equal(long[0].wsTypes.length, 120);
  const bad = sanitizeLoafBurstEntries([{ fn: 'x', dur: 101, wsTypes: { nested: true } }]);
  assert.equal(bad[0].wsTypes, '');
  const absent = sanitizeLoafBurstEntries([{ fn: 'x', dur: 101 }]);
  assert.equal(Object.prototype.hasOwnProperty.call(absent[0], 'wsTypes'), false);
});
