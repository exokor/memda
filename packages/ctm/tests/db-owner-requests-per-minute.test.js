'use strict';

// Per-minute request
// counts on the CLIENT side of the DB-owner worker — which producers issue the 200k-1.8M
// post-boot requests, per op and per runtime-event / session-diagnostic name.
//
// Two layers are covered:
//   * DbOwnerRequestsPerMinute — the counter itself, driven by an injected clock (the client
//     spawns a real worker and has no time injection, so the ring/bound/flag behaviour is
//     unit-tested directly); and
//   * CtmDbOwnerWorkerClient — the four settle points (ok / timeout / refused / error) and
//     the getStatus() surface, driven through the same fake-worker seam the existing
//     db-owner-*.test.js files use (no worker thread is spawned).
//
// MEASUREMENT ONLY: these tests assert counters; nothing here changes request behaviour.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  createDbOwnerWorkerClient,
  DbOwnerRequestsPerMinute,
} = require('../lib/db-owner-worker-client');

const MINUTE_MS = 60 * 1000;
// Minute-aligned fake epoch, so every expected bucket start is exactly T0 + n * MINUTE_MS.
const T0 = Math.floor(1_700_000_000_000 / MINUTE_MS) * MINUTE_MS;

function makeClient(opts = {}) {
  // dbPath is required by the constructor but no worker starts until .start().
  return createDbOwnerWorkerClient({
    dbPath: '/tmp/ctm-requests-per-minute-unit.db',
    logger: { warn() {}, log() {}, error() {} },
    ...opts,
  });
}

// The message surface close() needs (lib/db-owner-close-evidence.js raceWorkerClose: on/off +
// a {type:'close'} postMessage answered with {type:'closed'}), plus the capture the existing
// db-owner tests use to read the outbound request.
function makeFakeWorker(sent) {
  const listeners = new Set();
  return {
    postMessage(message) {
      sent.push(message);
      if (message?.type === 'close') {
        for (const listener of [...listeners]) listener({ type: 'closed' });
      }
    },
    on(event, listener) { if (event === 'message') listeners.add(listener); },
    off(event, listener) { if (event === 'message') listeners.delete(listener); },
  };
}

// A client whose start() installs a fake worker capturing postMessage traffic — the seam
// tests/db-owner-worker-circuit-breaker.test.js already uses.
function makeClientWithFakeWorker(opts = {}) {
  const client = makeClient(opts);
  const sent = [];
  client.start = async () => {
    client._worker = makeFakeWorker(sent);
    client._ready = true;
    return client;
  };
  return { client, sent };
}

// The outcome counter ring is minute-keyed, so sum an op/event across buckets: a request that
// starts in one minute and settles in the next is attributed to the settle minute (one bucket
// apart at worst) and the totals must still add up.
function sumOp(buckets, op) {
  const total = { requested: 0, ok: 0, timeout: 0, refused: 0, error: 0 };
  for (const bucket of buckets) {
    const counts = bucket.byOp[op];
    if (!counts) continue;
    for (const key of Object.keys(total)) total[key] += counts[key];
  }
  return total;
}

function sumEvent(buckets, name) {
  return buckets.reduce((total, bucket) => total + (bucket.byEvent[name] || 0), 0);
}

test('12 simulated minutes give one bucket per active minute with correct per-op and per-event counts', () => {
  let nowMs = T0;
  const counter = new DbOwnerRequestsPerMinute({ now: () => nowMs });
  for (let minute = 0; minute < 12; minute += 1) {
    nowMs = T0 + minute * MINUTE_MS;
    counter.recordRequest('appendRuntimeEvent', { event: { type: 'assistant_turn' } });
    counter.recordOutcome('appendRuntimeEvent', 'ok');
    counter.recordRequest('catchUpTranscriptFiles', { sessionId: `s${minute}` });
    counter.recordOutcome('catchUpTranscriptFiles', 'timeout');
  }
  const buckets = counter.snapshot();
  assert.equal(buckets.length, 12, 'one bucket per minute that saw a request');
  assert.ok(buckets.length >= 10, 'at least 10 buckets for 12 simulated minutes');
  assert.ok(buckets.length <= 30, 'never more than 30 buckets');
  for (let index = 0; index < buckets.length; index += 1) {
    const bucket = buckets[index];
    assert.equal(bucket.minuteStartMs, T0 + index * MINUTE_MS, 'oldest first, current minute last');
    assert.deepEqual(bucket.byOp.appendRuntimeEvent, { requested: 1, ok: 1, timeout: 0, refused: 0, error: 0 });
    assert.deepEqual(bucket.byOp.catchUpTranscriptFiles, { requested: 1, ok: 0, timeout: 1, refused: 0, error: 0 });
    assert.deepEqual(bucket.byEvent, { assistant_turn: 1 });
  }
  // A minute with no request contributes no bucket (the ring is activity-keyed, not a clock).
  nowMs = T0 + 12 * MINUTE_MS;
  assert.equal(counter.snapshot().length, 12, 'an idle minute does not invent a bucket');
});

test('bound: the ring keeps the last 30 minutes and evicts the oldest', () => {
  let nowMs = T0;
  const counter = new DbOwnerRequestsPerMinute({ now: () => nowMs });
  for (let minute = 0; minute < 40; minute += 1) {
    nowMs = T0 + minute * MINUTE_MS;
    counter.recordRequest(`op_${minute}`);
  }
  const buckets = counter.snapshot();
  assert.equal(buckets.length, 30, 'never more than 30 buckets');
  assert.equal(buckets[0].minuteStartMs, T0 + 10 * MINUTE_MS, 'oldest buckets are evicted');
  assert.equal(buckets[buckets.length - 1].minuteStartMs, T0 + 39 * MINUTE_MS, 'current minute last');
  assert.equal(buckets[0].byOp.op_10.requested, 1);
  assert.equal(buckets[buckets.length - 1].byOp.op_39.requested, 1);
});

test('key bound: 100 distinct op names in one minute fold into 64 keys + _other with the remaining sum', () => {
  const counter = new DbOwnerRequestsPerMinute({ now: () => T0 });
  for (let index = 0; index < 100; index += 1) {
    counter.recordRequest(`op_${index}`);
    counter.recordOutcome(`op_${index}`, 'ok');
  }
  const buckets = counter.snapshot();
  assert.equal(buckets.length, 1);
  const { byOp } = buckets[0];
  const named = Object.keys(byOp).filter((key) => key !== '_other');
  assert.equal(named.length, 64, 'at most 64 distinct op keys per bucket');
  assert.deepEqual(byOp._other, { requested: 36, ok: 36, timeout: 0, refused: 0, error: 0 });
  const requested = Object.values(byOp).reduce((total, counts) => total + counts.requested, 0);
  assert.equal(requested, 100, 'every request is counted, folded or named');
});

test('key bound: 100 distinct event names in one minute fold into 64 keys + _other with the remaining sum', () => {
  const counter = new DbOwnerRequestsPerMinute({ now: () => T0 });
  for (let index = 0; index < 100; index += 1) {
    counter.recordRequest('appendRuntimeEvent', { event: { type: `evt_${index}` } });
  }
  const { byEvent } = counter.snapshot()[0];
  const named = Object.keys(byEvent).filter((key) => key !== '_other');
  assert.equal(named.length, 64, 'at most 64 distinct event keys per bucket');
  assert.equal(byEvent._other, 36);
  const total = Object.values(byEvent).reduce((sum, count) => sum + count, 0);
  assert.equal(total, 100, 'every event write is counted, folded or named');
});

test('event names are picked out of both dispatch shapes, and a batch counts each element', () => {
  const counter = new DbOwnerRequestsPerMinute({ now: () => T0 });
  counter.recordRequest('appendRuntimeEvent', { event: { type: 'turn' } });
  counter.recordRequest('runDbMutation', { action: 'appendRuntimeEvent', args: [{ type: 'compact' }] });
  counter.recordRequest('appendRuntimeEventsBatch', { events: [{ type: 'a' }, { type: 'b' }] });
  counter.recordRequest('runDbMutation', {
    action: 'addSessionDiagnostic',
    args: ['sess-1', 'agent-web-seq-gap', {}],
  });
  counter.recordRequest('addSessionDiagnostic', { sessionId: 'sess-1', event: 'boot-marker' });
  counter.recordRequest('flushSessionDiagnostics', { entries: [{ sessionId: 'sess-1', event: 'flush-a' }] });
  counter.recordRequest('catchUpTranscriptFiles', { sessionId: 'sess-1' });
  const [bucket] = counter.snapshot();
  assert.deepEqual(bucket.byEvent, {
    turn: 1,
    compact: 1,
    a: 1,
    b: 1,
    'agent-web-seq-gap': 1,
    'boot-marker': 1,
    'flush-a': 1,
  });
  assert.equal(bucket.byOp.catchUpTranscriptFiles.requested, 1, 'a non-event op is still counted');
  assert.equal(bucket.byEvent.catchUpTranscriptFiles, undefined, 'a non-event op contributes no event name');
});

test('client: a worker reply counts ok for that op, and a batch payload attributes each event', async () => {
  const { client, sent } = makeClientWithFakeWorker();
  const pending = client.request('appendRuntimeEventsBatch', {
    events: [{ type: 'turn' }, { type: 'compact' }],
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent[0].op, 'appendRuntimeEventsBatch');
  client._finishRequest(sent[0].requestId, null, { rows: [] });
  await pending;

  const buckets = client.getStatus().requestsPerMinute;
  assert.ok(Array.isArray(buckets) && buckets.length >= 1);
  assert.deepEqual(sumOp(buckets, 'appendRuntimeEventsBatch'), {
    requested: 1, ok: 1, timeout: 0, refused: 0, error: 0,
  });
  assert.equal(sumEvent(buckets, 'turn'), 1);
  assert.equal(sumEvent(buckets, 'compact'), 1);
  await client.close();
});

test('client: a timed-out request counts timeout for that op', async () => {
  const { client } = makeClientWithFakeWorker({ requestTimeoutMs: 10, degradeAfterTimeouts: 99 });
  await assert.rejects(
    () => client.request('catchUpTranscriptFiles', { sessionId: 's1' }, { timeoutMs: 10 }),
    /timed out/,
  );
  const buckets = client.getStatus().requestsPerMinute;
  assert.deepEqual(sumOp(buckets, 'catchUpTranscriptFiles'), {
    requested: 1, ok: 0, timeout: 1, refused: 0, error: 0,
  });
  await client.close();
});

test('client: a worker error reply counts error for that op', async () => {
  const { client, sent } = makeClientWithFakeWorker();
  const pending = client.request('runDbMutation', { action: 'addSessionDiagnostic', args: ['s1', 'boom', {}] });
  const settled = pending.catch((error) => error);
  await new Promise((resolve) => setImmediate(resolve));
  client._finishRequest(sent[0].requestId, { code: 'SQLITE_ERROR', message: 'nope' });
  assert.equal((await settled).code, 'SQLITE_ERROR');
  const buckets = client.getStatus().requestsPerMinute;
  assert.deepEqual(sumOp(buckets, 'runDbMutation'), {
    requested: 1, ok: 0, timeout: 0, refused: 0, error: 1,
  });
  assert.equal(sumEvent(buckets, 'boom'), 1, 'the diagnostic name is attributed even on failure');
  await client.close();
});

test('client: refused requests are counted — quarantined, degraded, and no worker running', async () => {
  // Quarantine: two consecutive deadlines for the same (op, sourceKey) lock the op out.
  const quarantined = makeClient({ opQuarantineThreshold: 2, opQuarantineCooldownMs: 60_000 });
  quarantined._opQuarantine.recordDeadline('appendRuntimeEvent', 'sess-1');
  quarantined._opQuarantine.recordDeadline('appendRuntimeEvent', 'sess-1');
  await assert.rejects(
    () => quarantined.request('appendRuntimeEvent', { sessionId: 'sess-1' }),
    (error) => error.code === 'CTM_DB_OWNER_OP_QUARANTINED',
  );
  assert.deepEqual(sumOp(quarantined.getStatus().requestsPerMinute, 'appendRuntimeEvent'), {
    requested: 1, ok: 0, timeout: 0, refused: 1, error: 0,
  });

  // Degraded circuit breaker: a best-effort op is refused before it reaches the worker.
  const degraded = makeClient({ degradeAfterTimeouts: 1, degradeCooldownMs: 60_000 });
  // Trip the breaker through its own seam, naming an unrelated op so this call is not itself
  // attributed to the op under test.
  degraded._recordTimeout('unrelatedOp');
  await assert.rejects(
    () => degraded.request('appendScrollbackBatch', { sessionId: 's1' }, { bestEffort: true }),
    (error) => error.code === 'CTM_DB_OWNER_WORKER_DEGRADED',
  );
  assert.deepEqual(sumOp(degraded.getStatus().requestsPerMinute, 'appendScrollbackBatch'), {
    requested: 1, ok: 0, timeout: 0, refused: 1, error: 0,
  });

  // start() resolves without installing a worker: "not running" is a refusal, not an error.
  const notRunning = makeClient();
  notRunning.start = async () => notRunning;
  await assert.rejects(
    () => notRunning.request('catchUpTranscriptFiles', {}),
    /not running/,
  );
  assert.deepEqual(sumOp(notRunning.getStatus().requestsPerMinute, 'catchUpTranscriptFiles'), {
    requested: 1, ok: 0, timeout: 0, refused: 1, error: 0,
  });
});

test('client: work rejected by a worker death/recycle is counted as refused', async () => {
  const { client } = makeClientWithFakeWorker();
  const pending = client.request('runDbMutation', { action: 'saveSetting', args: [] });
  const settled = pending.catch((error) => error);
  await new Promise((resolve) => setImmediate(resolve));
  client._rejectAllPending(Object.assign(new Error('DB owner worker exited with code 1'), {
    code: 'CTM_DB_OWNER_WORKER_EXITED',
  }));
  assert.equal((await settled).code, 'CTM_DB_OWNER_WORKER_EXITED');
  assert.deepEqual(sumOp(client.getStatus().requestsPerMinute, 'runDbMutation'), {
    requested: 1, ok: 0, timeout: 0, refused: 1, error: 0,
  });
  await client.close();
});

test('getStatus exposes the ring shape (minuteStartMs / byOp / byEvent) oldest first', async () => {
  const client = makeClient();
  assert.deepEqual(client.getStatus().requestsPerMinute, [], 'empty ring before any request');
  const counter = client._requestsPerMinute;
  assert.ok(counter instanceof DbOwnerRequestsPerMinute);
  counter.recordRequest('opA');
  counter.recordOutcome('opA', 'ok');
  const buckets = client.getStatus().requestsPerMinute;
  assert.equal(buckets.length, 1);
  assert.equal(typeof buckets[0].minuteStartMs, 'number');
  assert.equal(buckets[0].minuteStartMs % MINUTE_MS, 0, 'buckets are aligned to the minute');
  assert.deepEqual(buckets[0].byOp.opA, { requested: 1, ok: 1, timeout: 0, refused: 0, error: 0 });
  assert.deepEqual(buckets[0].byEvent, {});
});

test('CTM_PERF_ATTRIBUTION=0: requestsPerMinute is [] and nothing is counted', async (t) => {
  const previous = process.env.CTM_PERF_ATTRIBUTION;
  process.env.CTM_PERF_ATTRIBUTION = '0';
  t.after(() => {
    if (previous === undefined) delete process.env.CTM_PERF_ATTRIBUTION;
    else process.env.CTM_PERF_ATTRIBUTION = previous;
  });

  // The counter class gates on its own `enabled` option (the client derives it from the flag).
  const disabled = new DbOwnerRequestsPerMinute({ enabled: false, now: () => T0 });
  disabled.recordRequest('appendRuntimeEvent', { event: { type: 'turn' } });
  disabled.recordOutcome('appendRuntimeEvent', 'ok');
  assert.deepEqual(disabled.snapshot(), []);

  const { client, sent } = makeClientWithFakeWorker();
  const pending = client.request('appendRuntimeEventsBatch', { events: [{ type: 'turn' }] });
  await new Promise((resolve) => setImmediate(resolve));
  client._finishRequest(sent[0].requestId, null, { rows: [] });
  await pending;
  assert.equal(sent.length, 1, 'the flag is measurement-only: the request still reaches the worker');
  assert.deepEqual(client.getStatus().requestsPerMinute, []);
  await client.close();
});
