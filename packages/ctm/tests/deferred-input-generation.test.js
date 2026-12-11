'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  enqueueDeferredInput,
  drainDeferredInputs,
} = require('../lib/deferred-input-generation');

test('drains only input queued for the committed process generation', () => {
  let queue = [];
  queue = enqueueDeferredInput(queue, 'old', 3);
  queue = enqueueDeferredInput(queue, 'new-a', 4);
  queue = enqueueDeferredInput(queue, 'new-b', 4);
  const drained = drainDeferredInputs(queue, 4);
  assert.deepEqual(drained.data, ['new-a', 'new-b']);
  assert.deepEqual(drained.entries, [
    { data: 'new-a', generation: 4 },
    { data: 'new-b', generation: 4 },
  ]);
  assert.deepEqual(drained.stale, [{ data: 'old', generation: 3 }]);
});

test('legacy string entries bind to the requested generation during upgrade', () => {
  const drained = drainDeferredInputs(['legacy'], 7);
  assert.deepEqual(drained.data, ['legacy']);
  assert.deepEqual(drained.entries, [{ data: 'legacy', generation: 7 }]);
  assert.deepEqual(drained.stale, []);
});

test('deferred input preserves durable-envelope metadata through a flush', () => {
  const queue = enqueueDeferredInput([], 'prompt', 2, {
    clientMessageId: 'message-1',
    source: 'prompts-tab',
  });
  const drained = drainDeferredInputs(queue, 2);
  assert.deepEqual(drained.entries, [{
    data: 'prompt',
    generation: 2,
    clientMessageId: 'message-1',
    source: 'prompts-tab',
  }]);
});
