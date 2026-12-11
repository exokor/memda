'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  compactHeap,
  compactMemoryInventory,
  compactSerialization,
} = require('../lib/status-projection');

test('status projections retain bounded numeric health fields', () => {
  assert.deepEqual(compactMemoryInventory({
    generated_at: '2026-07-21T00:00:00.000Z',
    cache_count: 2,
    current_bytes: 100,
    max_bytes: 200,
    pressure: { active: false },
    caches: [{ name: 'large', private: 'omitted' }],
  }), {
    generated_at: '2026-07-21T00:00:00.000Z',
    cache_count: 2,
    current_bytes: 100,
    max_bytes: 200,
    pressure: { active: false },
  });
  assert.deepEqual(compactHeap({ rss: 500, heapUsed: 200, heapTotal: 300, external: 20, arrayBuffers: 10 }), {
    rss_bytes: 500,
    heap_used_bytes: 200,
    heap_total_bytes: 300,
    external_bytes: 20,
    array_buffers_bytes: 10,
  });
  assert.deepEqual(compactSerialization({ requestBytes: 10, resultBytes: 20, handlerMs: 3, encodeMs: 1 }), {
    request_bytes: 10,
    result_bytes: 20,
    handler_ms: 3,
    encode_ms: 1,
    transfer_ms: 0,
    decode_ms: 0,
  });
});
