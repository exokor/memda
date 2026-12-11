'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { runIngestWithOwnedAdapters } = require('../lib/scheduler-worker-jobs');

function closeable(name, calls, error = null) {
  return {
    name,
    async close() {
      calls.push(name);
      if (error) throw error;
    },
  };
}

test('owned ingest closes every adapter after success', async () => {
  const closed = [];
  const adapters = [closeable('ctm', closed), {}, closeable('slack', closed)];

  const result = await runIngestWithOwnedAdapters(adapters, async (received) => {
    assert.equal(received, adapters);
    return { memoriesIngested: 2 };
  });

  assert.deepEqual(result, { memoriesIngested: 2 });
  assert.deepEqual(closed.sort(), ['ctm', 'slack']);
});

test('owned ingest closes every adapter and preserves the ingest error after failure', async () => {
  const closed = [];
  const ingestError = new Error('ingest failed');
  const adapters = [closeable('ctm', closed), closeable('slack', closed)];

  await assert.rejects(
    runIngestWithOwnedAdapters(adapters, async () => { throw ingestError; }),
    (error) => error === ingestError,
  );
  assert.deepEqual(closed.sort(), ['ctm', 'slack']);
});

test('owned ingest attempts all adapter closes and reports aggregate cleanup failure', async () => {
  const closed = [];
  const adapters = [
    closeable('ctm', closed, new Error('ctm close failed')),
    closeable('slack', closed),
  ];

  await assert.rejects(
    runIngestWithOwnedAdapters(adapters, async () => ({ ok: true })),
    (error) => error?.code === 'MEMDA_ADAPTER_CLOSE_FAILED'
      && error.errors?.length === 1
      && /ctm close failed/.test(error.errors[0].message),
  );
  assert.deepEqual(closed.sort(), ['ctm', 'slack']);
});

test('owned ingest attaches cleanup failure without replacing the ingest error', async () => {
  const closed = [];
  const ingestError = new Error('primary ingest failure');
  const adapters = [closeable('ctm', closed, new Error('secondary close failure'))];

  await assert.rejects(
    runIngestWithOwnedAdapters(adapters, async () => { throw ingestError; }),
    (error) => error === ingestError
      && error.cleanupError?.code === 'MEMDA_ADAPTER_CLOSE_FAILED',
  );
  assert.deepEqual(closed, ['ctm']);
});
