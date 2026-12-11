'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { handleMemoryDiagnostics } = require('../http/memory-diagnostics-handler');

function flushPromises() {
  return new Promise(resolve => setImmediate(resolve));
}

test('memory diagnostics responds asynchronously without holding the route open', async () => {
  const writes = [];
  const handled = handleMemoryDiagnostics({}, (res, body, status = 200) => {
    writes.push({ res, body, status });
  }, {
    loadInventory: () => ({ snapshotWithProcessRss: async () => ({ processes: [{ pid: 7, rssMB: 12 }] }) }),
  });

  assert.equal(handled, true);
  assert.deepEqual(writes, []);
  await flushPromises();
  assert.deepEqual(writes, [{
    res: {},
    body: { processes: [{ pid: 7, rssMB: 12 }] },
    status: 200,
  }]);
});

test('memory diagnostics contains both sync loader failures and async sampling failures', async () => {
  for (const loadInventory of [
    () => { throw new Error('module unavailable'); },
    () => ({ snapshotWithProcessRss: async () => { throw new Error('sample unavailable'); } }),
  ]) {
    const writes = [];
    assert.equal(handleMemoryDiagnostics({}, (res, body, status) => {
      writes.push({ body, status });
    }, { loadInventory }), true);
    await flushPromises();
    assert.deepEqual(writes, [{
      body: { error: writes[0].body.error, code: 'MEMDA_MEMORY_INVENTORY_FAILED' },
      status: 500,
    }]);
    assert.match(writes[0].body.error, /unavailable/);
  }
});
