'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { RuntimeExecutionQueue } = require('../lib/runtime-execution-queue');

test('runtime worker status records a throwing brain probe instead of a healthy false', async () => {
  const worker = new Worker(path.resolve(__dirname, '..', 'workers', 'runtime-worker.js'), {
    env: {
      ...process.env,
      CTM_PROCESS_ROLE: 'server',
      MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM: '',
    },
    workerData: { role: 'memda-runtime-worker', slot: 1, testOps: true },
  });
  try {
    const message = await new Promise((resolve, reject) => {
      worker.once('error', reject);
      worker.on('message', (candidate) => {
        if (candidate?.type === 'ready') resolve(candidate);
      });
    });

    assert.equal(message.status.dbConnectionOpen, false);
    assert.match(message.status.probe_errors.db_connection_open.message, /must be accessed through its Memda API/);
    assert.ok(message.status.probe_errors.db_connection_open.code);
  } finally {
    await worker.terminate();
  }
});

test('runtime execution queue enforces count/actual-byte bounds and retains active occupancy until completion', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const rejected = [];
  const queue = new RuntimeExecutionQueue({ maxPending: 2, maxBytes: 100, maxMessageBytes: 80, run: async () => gate, onReject: (_, error) => rejected.push(error.code) });
  assert.equal(queue.enqueue({ requestId: 1, payload: { text: 'a' } }), true);
  assert.equal(queue.enqueue({ requestId: 2, payload: { text: 'b' } }), true);
  assert.equal(queue.enqueue({ requestId: 3, payload: { text: 'c' } }), false);
  assert.equal(queue.active.size, 1);
  queue.cancel(1);
  assert.equal(queue.active.size, 1, 'aborted active work remains occupied until it settles');
  release();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(queue.active.size, 1, 'next queued task starts only after active completion');
  assert.deepEqual(rejected, ['MEMDA_RUNTIME_QUEUE_REJECTED']);
});

test('runtime execution queue rejects invalid ids, expires queued work, preserves priority zero, serializes same job, and releases thrown work', async () => {
  const events = []; let now = 10; let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const queue = new RuntimeExecutionQueue({ maxActive: 1, now: () => now, onReject: (task, error) => events.push(`${task.requestId}:${error.code}`), onError: (_, task) => events.push(`${task.requestId}:error`), run: async (task) => {
    if (task.requestId === 1) await gate;
    if (task.requestId === 4) throw new Error('boom');
    events.push(`run:${task.requestId}`);
  } });
  assert.equal(queue.enqueue({ requestId: 0, payload: {} }), false);
  assert.equal(queue.enqueue({ requestId: 1, jobName: 'same', priority: 5, payload: {} }), true);
  assert.equal(queue.enqueue({ requestId: 2, jobName: 'same', priority: 0, payload: {} }), true);
  assert.equal(queue.enqueue({ requestId: 3, deadlineAt: 5, payload: {} }), true);
  assert.equal(queue.enqueue({ requestId: 4, payload: {} }), true);
  now = 11; release();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(events.includes('3:MEMDA_RUNTIME_QUEUE_DEADLINE_EXPIRED'));
  assert.ok(events.includes('4:error'));
  assert.ok(events.indexOf('run:2') > events.indexOf('run:1'));
});

test('runtime execution queue runs one bounded control task while two async tasks are held', async () => {
  const started = [];
  const releases = new Map();
  const queue = new RuntimeExecutionQueue({
    maxActive: 2,
    maxControl: 1,
    run: async (task) => {
      started.push(task.requestId);
      await new Promise((resolve) => releases.set(task.requestId, resolve));
    },
  });
  queue.enqueue({ requestId: 1, payload: {}, lane: 2 });
  queue.enqueue({ requestId: 2, payload: {}, lane: 2 });
  queue.enqueue({ requestId: 3, payload: {}, lane: 0, isControl: true });
  queue.enqueue({ requestId: 4, payload: {}, lane: 0, isControl: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, [1, 2, 3]);
  assert.deepEqual(queue.status(), {
    active: 3,
    activeAsync: 2,
    activeControl: 1,
    pending: 1,
    bytes: queue.bytes,
    pendingByLane: { 0: 1 },
    maxActive: 2,
    maxControl: 1,
    maxPending: 8,
    maxBytes: 1024 * 1024,
  });
  releases.get(3)();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, [1, 2, 3, 4]);
  releases.get(1)();
  releases.get(2)();
  releases.get(4)();
  await queue.waitForIdle();
});

test('runtime execution queue reports callback errors after releasing capacity', async () => {
  const callbackErrors = [];
  const queue = new RuntimeExecutionQueue({
    run: async () => ({ ok: true }),
    onResult() { throw new Error('result callback failed'); },
    onCallbackError(error) { callbackErrors.push(error.message); },
  });
  queue.enqueue({ requestId: 1, payload: {} });
  await queue.waitForIdle();
  assert.deepEqual(callbackErrors, ['result callback failed']);
  assert.equal(queue.active.size, 0);
  assert.equal(queue.bytes, 0);
});
