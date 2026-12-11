'use strict';

// readCanonicalAgentEvents was called with up to 16 session ids in one read-pool op
// (server.js _hydrateCanonicalAgentEventCaches, CANONICAL_HYDRATE_BATCH_SIZE) — a live-proven
// OOM contributor. Proves lib/canonical-event-hydration-chunker.js splits a large session-id
// list into ≤batchSize chunks per underlying call, and that the merged result equals what a
// single unchunked call would have produced.

const test = require('node:test');
const assert = require('node:assert/strict');
const { hydrateCanonicalEventsChunked } = require('../lib/canonical-event-hydration-chunker');

function _fakeEventsFor(sessionId) {
  return [{ seq: 1, type: `event-${sessionId}-a` }, { seq: 2, type: `event-${sessionId}-b` }];
}

test('hydrateCanonicalEventsChunked: 16 session ids dispatch in chunks of ≤4', async () => {
  const sessionIds = Array.from({ length: 16 }, (_, i) => `sess-${i}`);
  const calls = [];
  const result = await hydrateCanonicalEventsChunked(sessionIds, {
    batchSize: 4,
    fetchBatch: async (batch) => {
      calls.push(batch);
      const eventsBySession = {};
      for (const id of batch) eventsBySession[id] = _fakeEventsFor(id);
      return { eventsBySession, truncated: {} };
    },
  });

  assert.equal(calls.length, 4, 'expected 16 ids / batchSize 4 == 4 underlying calls');
  for (const batch of calls) assert.ok(batch.length <= 4, `batch exceeded 4: ${batch.length}`);
  assert.equal(calls.flat().length, 16);
  assert.deepEqual(new Set(calls.flat()), new Set(sessionIds));

  for (const id of sessionIds) {
    assert.deepEqual(result.eventsBySession[id], _fakeEventsFor(id));
  }
});

test('hydrateCanonicalEventsChunked: merged result equals an unchunked (batchSize >= N) call on small data', async () => {
  const sessionIds = Array.from({ length: 6 }, (_, i) => `s${i}`);
  const fetchBatch = async (batch) => {
    const eventsBySession = {};
    const truncated = {};
    for (const id of batch) {
      eventsBySession[id] = _fakeEventsFor(id);
      if (id === 's3') truncated[id] = true; // one truncated session, to prove merge preserves it
    }
    return { eventsBySession, truncated };
  };

  const chunked = await hydrateCanonicalEventsChunked(sessionIds, { batchSize: 4, fetchBatch });
  const unchunked = await hydrateCanonicalEventsChunked(sessionIds, { batchSize: 999, fetchBatch });

  assert.deepEqual(chunked, unchunked);
  assert.deepEqual(chunked.truncated, { s3: true });
});

test('hydrateCanonicalEventsChunked: onBatch fires once per chunk with that chunk\'s result', async () => {
  const sessionIds = Array.from({ length: 9 }, (_, i) => `id${i}`);
  const seenBatches = [];
  await hydrateCanonicalEventsChunked(sessionIds, {
    batchSize: 4,
    fetchBatch: async (batch) => ({
      eventsBySession: Object.fromEntries(batch.map((id) => [id, _fakeEventsFor(id)])),
      truncated: {},
    }),
    onBatch: (batch, result) => seenBatches.push({ batch, keys: Object.keys(result.eventsBySession) }),
  });
  assert.equal(seenBatches.length, 3); // ceil(9/4)
  for (const { batch, keys } of seenBatches) assert.deepEqual(keys, batch);
});

test('hydrateCanonicalEventsChunked: a failing chunk rejects and stops issuing further chunks', async () => {
  const sessionIds = ['a', 'b', 'c', 'd', 'e', 'f'];
  const calls = [];
  await assert.rejects(
    () => hydrateCanonicalEventsChunked(sessionIds, {
      batchSize: 2,
      fetchBatch: async (batch) => {
        calls.push(batch);
        if (calls.length === 2) throw new Error('boom');
        return { eventsBySession: {}, truncated: {} };
      },
    }),
    /boom/,
  );
  assert.equal(calls.length, 2, 'must not dispatch chunks after the failing one');
});

test('hydrateCanonicalEventsChunked: dedupes and trims session ids before chunking', async () => {
  const calls = [];
  await hydrateCanonicalEventsChunked([' a ', 'a', 'b', '', null, 'b'], {
    batchSize: 10,
    fetchBatch: async (batch) => {
      calls.push(batch);
      return { eventsBySession: {}, truncated: {} };
    },
  });
  assert.deepEqual(calls, [['a', 'b']]);
});
