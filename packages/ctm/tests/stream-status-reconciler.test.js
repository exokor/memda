'use strict';
const assert = require('node:assert');
const test = require('node:test');
const { createStreamStatusReconciler } = require('../public/js/stream-status-reconciler');

test('keeps latest status and patches only changed session ids', () => {
  const r = createStreamStatusReconciler(); const patched = [];
  r.ingest({ sessionId: 'a', status: 'running' });
  r.ingest({ sessionId: 'a', status: 'idle' });
  r.ingest({ sessionId: 'b', status: 'running' });
  assert.deepStrictEqual(r.flushVisible((id, value) => patched.push([id, value.status])), ['a', 'b']);
  assert.deepStrictEqual(patched, [['a', 'idle'], ['b', 'running']]);
  assert.strictEqual(r.takeOrderDirty(), true);
  assert.strictEqual(r.takeOrderDirty(), false);
  assert.strictEqual(r.takeHiddenDirty(), true);
});

test('identical status does not schedule another patch', () => {
  const r = createStreamStatusReconciler();
  assert.strictEqual(r.ingest({ sessionId: 'a', status: 'idle', lastActivity: 1 }), true);
  r.flushVisible(() => {});
  assert.strictEqual(r.ingest({ sessionId: 'a', status: 'idle', lastActivity: 1 }), false);
  assert.deepStrictEqual(r.flushVisible(() => assert.fail('must not patch')), []);
});

test('visible reconciliation yields as a continuation without consuming unpatched ids', () => {
  const r = createStreamStatusReconciler();
  for (let i = 0; i < 6; i += 1) r.ingest({ sessionId: `s${i}`, status: 'running' });
  const patched = [];
  let checks = 0;
  let continuation = r.flushVisibleSlice((id) => patched.push(id), {
    shouldYield: () => ++checks >= 2,
  });
  assert.deepEqual(patched, ['s0', 's1']);
  assert.equal(typeof continuation, 'function');
  continuation = continuation({ shouldYield: () => false });
  assert.equal(continuation, null);
  assert.deepEqual(patched, ['s0', 's1', 's2', 's3', 's4', 's5']);
  assert.equal(r.snapshot().dirty, 0);
});
