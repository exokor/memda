'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { clampStreamPart, byteLength } = require('../public/js/stream-guards');

test('stream-part clamp preserves small data and bounds oversized UTF-8 data', () => {
  assert.equal(clampStreamPart('small', { maxRenderBytes: 10 }).text, 'small');
  const result = clampStreamPart('界'.repeat(1000), { maxRenderBytes: 1024 });
  assert.equal(result.clamped, true);
  assert.ok(byteLength(result.text) <= 1200, 'marker and bounded payload stay finite');
  assert.doesNotThrow(() => Buffer.from(result.text, 'utf8'));
});
