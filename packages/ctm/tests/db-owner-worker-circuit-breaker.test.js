'use strict';

// Unit tests for the db-owner-worker circuit breaker (lib/db-owner-worker-client.js).
//
// Context: when the worker is merely SLOW (busy, not dead), RPC requests time out
// and a synchronous main-thread fallback would turn worker slowness into long
// event-loop freezes and a fallback cascade (a slow lock holder wedges the worker →
// every queued op times out → all run on main). The breaker detects "degraded" (N
// consecutive timeouts) and lets callers fail best-effort ops fast WITHOUT enqueuing,
// so a wedged worker stops accumulating stale work that re-holds the lock. A half-open
// cooldown auto-recovers.
//
// These drive the breaker state machine directly — no worker is spawned (the
// constructor does not start one), so they are deterministic and fast.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createDbOwnerWorkerClient } = require('../lib/db-owner-worker-client');

function makeClient(opts = {}) {
  // dbPath is required by the constructor but no worker starts until .start().
  return createDbOwnerWorkerClient({ dbPath: '/tmp/ctm-breaker-unit.db', logger: { warn() {}, log() {} }, ...opts });
}

test('degrades only after N consecutive timeouts', () => {
  const c = makeClient({ degradeAfterTimeouts: 3, degradeCooldownMs: 5000 });
  assert.equal(c.isDegraded(), false);
  c._recordTimeout('appendScrollbackBatch');
  assert.equal(c.isDegraded(), false, 'one timeout is not enough');
  c._recordTimeout('appendScrollbackBatch');
  assert.equal(c.isDegraded(), false, 'two timeouts is not enough');
  c._recordTimeout('appendScrollbackBatch');
  assert.equal(c.isDegraded(), true, 'third consecutive timeout trips the breaker');
  assert.equal(c.getStatus().degraded, true);
  assert.equal(c.getStatus().consecutiveTimeouts, 3);
});

test('an in-time success resets the breaker', () => {
  const c = makeClient({ degradeAfterTimeouts: 2, degradeCooldownMs: 5000 });
  c._recordTimeout('op');
  c._recordTimeout('op');
  assert.equal(c.isDegraded(), true);
  c._recordSuccess();
  assert.equal(c.isDegraded(), false, 'a success clears degraded');
  assert.equal(c.getStatus().consecutiveTimeouts, 0);
});

test('recovery callback fires when degraded worker records a success', () => {
  let recovered = 0;
  const c = makeClient({ degradeAfterTimeouts: 1, degradeCooldownMs: 5000, onRecovered: () => { recovered += 1; } });
  c._recordTimeout('op');
  assert.equal(c.isDegraded(), true);
  c._recordSuccess();
  assert.equal(recovered, 1);
  c._recordSuccess();
  assert.equal(recovered, 1, 'callback does not fire for already-healthy successes');
});

test('best-effort request fails fast while degraded WITHOUT starting the worker', async () => {
  const c = makeClient({ degradeAfterTimeouts: 1, degradeCooldownMs: 60000 });
  c._recordTimeout('appendScrollbackBatch');
  assert.equal(c.isDegraded(), true);

  // Spy: if the breaker were not short-circuiting, request() would call start().
  let startCalled = false;
  c.start = async () => { startCalled = true; return c; };

  await assert.rejects(
    () => c.request('appendScrollbackBatch', { sessionId: 's' }, { bestEffort: true }),
    (err) => err && err.code === 'CTM_DB_OWNER_WORKER_DEGRADED'
  );
  assert.equal(startCalled, false, 'a degraded best-effort op must not even reach start()/the worker');
});

test('urgent best-effort request is never skipped by the degraded breaker', async () => {
  const c = makeClient({ degradeAfterTimeouts: 1, degradeCooldownMs: 60000 });
  c._recordTimeout('appendScrollbackBatch');
  c.start = async () => { throw new Error('URGENT_REACHED_START'); };
  await assert.rejects(
    () => c.request('saveImage', {}, { bestEffort: true, priority: 'urgent' }),
    /URGENT_REACHED_START/,
  );
});

test('non-best-effort requests are NOT short-circuited by the breaker', async () => {
  const c = makeClient({ degradeAfterTimeouts: 1, degradeCooldownMs: 60000 });
  c._recordTimeout('op');
  assert.equal(c.isDegraded(), true);

  // Critical ops must still attempt the worker even while degraded (correctness >
  // freeze-avoidance — they fall back to main if they fail). Stub start() to throw
  // a sentinel so we can prove request() proceeded PAST the breaker check.
  c.start = async () => { throw new Error('SENTINEL_REACHED_START'); };
  await assert.rejects(
    () => c.request('renameSession', {}, { /* no bestEffort */ }),
    /SENTINEL_REACHED_START/
  );
});

test('half-open: degraded clears once the cooldown elapses', () => {
  const c = makeClient({ degradeAfterTimeouts: 1, degradeCooldownMs: 5000 });
  c._recordTimeout('op');
  assert.equal(c.isDegraded(), true);
  // Simulate the cooldown elapsing without sleeping by rewinding the deadline.
  c._degradedUntil = Date.now() - 1;
  assert.equal(c.isDegraded(), false, 'after cooldown a best-effort probe is allowed through again');
  // The counter is still armed, so the next timeout immediately re-trips.
  c._recordTimeout('op');
  assert.equal(c.isDegraded(), true, 'a failed half-open probe re-arms the cooldown');
});

test('getStatus surfaces breaker fields', () => {
  const c = makeClient({ degradeAfterTimeouts: 2 });
  const s = c.getStatus();
  assert.equal(typeof s.degraded, 'boolean');
  assert.equal(s.consecutiveTimeouts, 0);
});

test('timed-out best-effort request cancels queued worker work', async () => {
  const c = makeClient({ requestTimeoutMs: 10, degradeAfterTimeouts: 99 });
  const sent = [];
  c.start = async () => {
    c._worker = { postMessage: (message) => sent.push(message) };
    c._ready = true;
    return c;
  };

  await assert.rejects(
    () => c.request('backfillTranscriptEventsFtsBatch', {}, {
      bestEffort: true,
      priority: 'low',
      timeoutMs: 10,
    }),
    /timed out/
  );

  assert.equal(sent[0].type, 'request');
  assert.equal(sent[0].priority, 'low');
  assert.ok(sent[0].expiresAt > Date.now() - 1000, 'request carries its worker-side expiry');
  assert.deepEqual(sent.at(-1), { type: 'cancel', requestId: sent[0].requestId });
});
