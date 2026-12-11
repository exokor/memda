'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  createErrorSinkRuntimeEvent,
  createErrorSinkRuntimeRollup,
} = require('../lib/error-sink-runtime-rollup');

function entry(index, overrides = {}) {
  return {
    first: true,
    scope: `scope-${index}`,
    code: `E${index}`,
    count: 1,
    sessionId: '',
    ...overrides,
  };
}

test('error-sink runtime rollup keeps first fingerprints only and caps each batch at 20', async () => {
  const batches = [];
  const rollup = createErrorSinkRuntimeRollup({
    intervalMs: 60_000,
    batchSize: 20,
    maxPending: 50,
    flushBatch: async (items) => batches.push(items),
  });
  try {
    for (let index = 0; index < 25; index += 1) rollup.record(entry(index));
    rollup.record(entry(0, { first: false, count: 2 }));

    await rollup.flush();
    assert.equal(batches.length, 1);
    assert.equal(batches[0].length, 20);
    assert.equal(rollup.getStatus().depth, 5);

    await rollup.flush();
    assert.equal(batches[1].length, 5);
    assert.deepEqual(batches[0][0], {
      scope: 'scope-0',
      code: 'E0',
      count: 1,
      sessionId: '',
    });
    assert.equal(rollup.getStatus().depth, 0);
    assert.equal(rollup.getStatus().flushed, 25);
  } finally {
    await rollup.close();
  }
});

test('error-sink runtime rollup bounds pending entries and drops failed batches', async () => {
  let attempts = 0;
  const rollup = createErrorSinkRuntimeRollup({
    intervalMs: 60_000,
    batchSize: 2,
    maxPending: 3,
    flushBatch: async () => {
      attempts += 1;
      throw new Error('telemetry unavailable');
    },
  });
  try {
    for (let index = 0; index < 5; index += 1) rollup.record(entry(index));
    assert.equal(rollup.getStatus().depth, 3);
    assert.equal(rollup.getStatus().dropped, 2);

    await rollup.flush();
    assert.equal(attempts, 1);
    assert.equal(rollup.getStatus().depth, 1);
    assert.equal(rollup.getStatus().dropped, 4);
    assert.equal(rollup.getStatus().flushErrors, 1);
  } finally {
    await rollup.close();
  }
});

test('error-sink runtime rollup sanitizes metadata and never throws into the sink hook', async () => {
  const batches = [];
  const rollup = createErrorSinkRuntimeRollup({
    intervalMs: 60_000,
    flushBatch: async (items) => batches.push(items),
  });
  const hostile = {};
  Object.defineProperties(hostile, {
    first: { get() { throw new Error('first getter'); } },
    scope: { get() { throw new Error('scope getter'); } },
  });
  try {
    assert.doesNotThrow(() => rollup.record(hostile));
    assert.doesNotThrow(() => rollup.record(entry(1, {
      scope: 'scope\nwith\tcontrols',
      code: 'X'.repeat(200),
      sessionId: 'session\nid',
    })));
    await rollup.flush();

    assert.deepEqual(batches[0][0], {
      scope: 'scope with controls',
      code: 'X'.repeat(80),
      count: 1,
      sessionId: 'sessionid',
    });
  } finally {
    await rollup.close();
  }
});

test('error-sink runtime events persist bounded metadata without raw error text', () => {
  const runtimeEvent = createErrorSinkRuntimeEvent({
    sessionId: 'session-1',
    scope: 'db-write',
    code: 'SQLITE_BUSY',
    count: 3,
    message: 'token=secret user@example.com',
    stackHead: '/Users/example-private/workspace/server.js:10',
  }, {
    eventId: 'error-sink-event-1',
    createdAtMs: 1234,
    source: 'server',
  });

  assert.deepEqual(runtimeEvent, {
    eventId: 'error-sink-event-1',
    idempotencyKey: 'error-sink-event-1',
    ctmSessionId: 'session-1',
    adapter: 'unknown',
    type: 'error-sink',
    payload: {
      scope: 'db-write',
      code: 'SQLITE_BUSY',
      count: 3,
      source: 'server',
    },
    createdAtMs: 1234,
  });
  assert.doesNotMatch(JSON.stringify(runtimeEvent), /secret|example\.com|Users\/private/);
});

test('drop-on-close does not await an in-flight persistence batch', async () => {
  let release;
  let started;
  const startedPromise = new Promise((resolve) => { started = resolve; });
  const blocked = new Promise((resolve) => { release = resolve; });
  let batchSettled = false;
  const rollup = createErrorSinkRuntimeRollup({
    intervalMs: 60_000,
    flushBatch: async () => {
      started();
      await blocked;
    },
  });
  rollup.record(entry(1));
  const flushPromise = rollup.flush().then((count) => { batchSettled = true; return count; });
  await startedPromise;

  // The in-flight batch can only settle once `release()` runs, so reaching the assertion below is
  // the proof that close({ flush: false }) dropped it instead of waiting for it -- no race against
  // a timer, and no wall-clock budget.
  await rollup.close({ flush: false });
  assert.equal(batchSettled, false, 'drop-on-close must not wait for the in-flight batch');

  release();
  await flushPromise;
});
