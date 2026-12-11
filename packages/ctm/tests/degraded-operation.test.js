'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDegradedOperationRegistry } = require('../lib/degraded-operation');

test('degradeInsteadOfMain serves stale data and tracks bounded counters', () => {
  const registry = createDegradedOperationRegistry({ maxOps: 2, now: () => 123 });
  const stale = [{ id: 'cached' }];
  assert.deepEqual(registry.degradeInsteadOfMain('catalog', stale, 'worker_timeout'), {
    value: stale,
    stale: true,
    degraded: true,
    reason: 'worker_timeout',
  });
  registry.degradeInsteadOfMain('catalog', stale, 'queue_full');
  registry.degradeInsteadOfMain('transcript', [], 'worker_timeout');
  registry.degradeInsteadOfMain('third', null, 'worker_timeout');
  const status = registry.getStatus();
  assert.equal(status.total, 4);
  assert.equal(status.top.length, 2);
  assert.equal(status.top[0].op, 'catalog');
  assert.equal(status.top[0].count, 2);
  assert.equal(status.top[0].lastAt, 123);
});
