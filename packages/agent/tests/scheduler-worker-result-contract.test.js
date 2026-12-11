'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { projectSchedulerResult } = require('../lib/scheduler-worker-jobs');

test('scheduler worker result projection bounds strings, arrays, depth, and buffers', () => {
  const projected = projectSchedulerResult({
    content: 'x'.repeat(200000),
    rows: Array.from({ length: 1000 }, (_, index) => ({ index, nested: { more: { deep: { value: 'secret' } } } })),
    bytes: Buffer.alloc(50 * 1024 * 1024),
  });
  assert.equal(projected.content.length, 2048);
  assert.equal(projected.rows.length, 51);
  assert.deepEqual(projected.bytes, { byte_length: 50 * 1024 * 1024, projected: true });
  assert.ok(Buffer.byteLength(JSON.stringify(projected)) < 128 * 1024);
});
