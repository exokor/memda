'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRuntimeEventBuffer } = require('../lib/runtime-event-buffer');

function event(index, sessionId = 'session-a') {
  return {
    eventId: `event-${index}`,
    idempotencyKey: `event-${index}`,
    ctmSessionId: sessionId,
    adapter: 'codex',
    type: 'canonical_ui_event',
    payload: { index },
    createdAtMs: index,
  };
}

test('batches by family, retries without loss, and preserves order', async () => {
  let attempts = 0;
  const persisted = [];
  const buffer = createRuntimeEventBuffer({
    flushMs: 10_000,
    flushThreshold: 3,
    retryBaseMs: 1,
    retryMaxMs: 2,
    flushBatch: async (events) => {
      attempts += 1;
      if (attempts === 1) throw new Error('owner wedged');
      persisted.push(...events.map((item) => item.eventId));
      return events;
    },
  });
  try {
    const writes = [buffer.enqueue(event(1)), buffer.enqueue(event(2)), buffer.enqueue(event(3))];
    await Promise.all(writes);
    assert.deepEqual(persisted, ['event-1', 'event-2', 'event-3']);
    assert.equal(attempts, 2);
    assert.equal(buffer.getStatus().depth, 0);
    assert.equal(buffer.getStatus().retries, 1);
    assert.equal(buffer.getStatus().dropped, 0);
    assert.ok(buffer.getStatus().flushP95Ms >= 0);
  } finally {
    await buffer.close();
  }
});

test('new arrivals cannot bypass an active stream backoff', async () => {
  let attempts = 0;
  const buffer = createRuntimeEventBuffer({
    flushMs: 10_000,
    flushThreshold: 1,
    retryBaseMs: 50,
    retryMaxMs: 50,
    flushBatch: async (events) => {
      attempts += 1;
      if (attempts === 1) throw new Error('owner wedged');
      return events;
    },
    });
  try {
    const pending = buffer.enqueue(event(1));
    while (attempts < 1) await new Promise((resolve) => setImmediate(resolve));
    const arrivals = [buffer.enqueue(event(2)), buffer.enqueue(event(3))];
    assert.equal(attempts, 1, 'threshold arrivals must wait for the half-open retry timer');
    await Promise.all([pending, ...arrivals]);
    assert.equal(attempts, 2, 'the half-open retry drains the retained batch and new arrivals together');
  } finally {
    await buffer.close();
  }
});

test('bounds each stream family and makes overflow explicit', async () => {
  const buffer = createRuntimeEventBuffer({
    maxPerStream: 2,
    flushMs: 10_000,
    flushThreshold: 100,
    flushBatch: async (events) => events,
  });
  try {
    const first = buffer.enqueue(event(1));
    first.catch(() => {});
    buffer.enqueue(event(2)).catch(() => {});
    buffer.enqueue(event(3)).catch(() => {});
    await assert.rejects(first, { code: 'CTM_RUNTIME_EVENT_BUFFER_OVERFLOW' });
    assert.equal(buffer.getStatus().dropped, 1);
    assert.equal(buffer.getStatus().depth, 2);
  } finally {
    await buffer.close({ flush: false });
  }
});

test('preserves per-session order across runtime event types', async () => {
  const persisted = [];
  const buffer = createRuntimeEventBuffer({
    flushMs: 10_000,
    flushThreshold: 100,
    flushBatch: async (events) => {
      if (events[0]?.type === 'first') await new Promise((resolve) => setTimeout(resolve, 10));
      persisted.push(...events.map((item) => item.type));
      return events;
    },
  });
  try {
    const writes = [
      buffer.enqueue({ ...event(1), type: 'first' }),
      buffer.enqueue({ ...event(2), type: 'second' }),
    ];
    await buffer.flush();
    await Promise.all(writes);
    assert.deepEqual(persisted, ['first', 'second']);
  } finally {
    await buffer.close();
  }
});

test('rejects new events as soon as shutdown draining begins', async () => {
  let releaseFlush;
  let flushes = 0;
  const buffer = createRuntimeEventBuffer({
    flushMs: 10_000,
    flushThreshold: 100,
    flushBatch: async (events) => {
      flushes += 1;
      if (flushes === 1) await new Promise((resolve) => { releaseFlush = resolve; });
      return events;
    },
  });
  const pending = buffer.enqueue(event(1));
  const closing = buffer.close();
  await new Promise((resolve) => setImmediate(resolve));
  const late = buffer.enqueue(event(2));
  releaseFlush();
  await pending;
  await closing;
  await assert.rejects(late, { code: 'CTM_RUNTIME_EVENT_BUFFER_CLOSED' });
});

test('final drain times out explicitly when the owner never settles', async () => {
  const buffer = createRuntimeEventBuffer({
    flushMs: 10_000,
    flushThreshold: 1,
    flushBatch: async () => new Promise(() => {}),
  });
  const pending = buffer.enqueue(event(1));
  pending.catch(() => {});
  await assert.rejects(buffer.close({ timeoutMs: 25 }), {
    code: 'CTM_RUNTIME_EVENT_DRAIN_TIMEOUT',
  });
  await assert.rejects(pending, { code: 'CTM_RUNTIME_EVENT_DRAIN_TIMEOUT' });
  assert.equal(buffer.getStatus().dropped, 1);
});

// Shard S4: apiDiagnosticsPerfSummary moved VERBATIM out of server.js into
// lib/api/diagnostics.js, so its body now reads server.js bindings as `_deps.<name>`. Source
// assertions read the module with that seam prefix stripped and appended to server.js (same
// convention as tests/memda-history-request-contract.test.js, shard S3).
const diagnosticsApiSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'diagnostics.js'), 'utf8')
  .replace(/\b_deps\./g, '')
  .replace(/\nmodule\.exports = [\s\S]*$/, '')
  .replace(/require\('\.\.\//g, "require('./lib/");

test('owner mutation bridge routes runtime events through the batch op', () => {
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + diagnosticsApiSource;
  assert.match(server, /action === 'appendRuntimeEvent'[\s\S]*_runtimeEventBuffer\.enqueue/);
  assert.match(server, /'appendRuntimeEventsBatch', \{ events \}/);
  assert.match(server, /runtimeEvents: _runtimeEventBuffer\.getStatus\(\)/);
});
