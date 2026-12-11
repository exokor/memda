'use strict';

// The session-list broadcast fan-out payload used to
// go through one synchronous `JSON.stringify` of the whole session array on the main thread. The
// primary path now serialises off-main via the read-pool op `serializeSessionListPayload`; when
// the pool is unavailable, `serializeSessionListSliced` builds the array text in yielded slices
// instead. These tests pin byte identity, count- and byte-bounded yielding, and the serializer's
// replaceable active/latest-pending delivery contract.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
// A source read built from a path goes through the logical-source reader;
// an unsplit file still reads as the plain file.
// The unicode/deep-metadata session-row fixture the byte-identity and elision tests build their
// catalogs from now lives with the other session-list fixtures.
const { makeSession } = require('./helpers/session-list-fixtures');
const { ADMISSION_RESULTS } = require('../lib/ws-send-admission');
const _broadcastReasonStats = require('../lib/broadcast-reason-stats');

const {
  serializeSessionListSliced,
  serializeSessionListEnvelope,
  createBroadcastPayloadSerializer,
  bypassRowSignatureFromBuilt,
} = require('../lib/broadcast-serialize');
const { buildListPayloads, encodeResult } = require('../lib/session-list-delta');
const {
  readRepoSource, opResult, framedFull, _wp4Breaker, broadcastHarness, inventoryOptions,
  serverBroadcastSandbox, mixedInventoryOptions, mixedEnvelope, elisionEnvelope, clientsOf, mixedOptions,
} = require('./helpers/broadcast-serialize-fixtures');

// The read-pool op
// `serializeSessionListPayload` now takes `{ envelope, base }` and answers with the dual-payload

for (const n of [0, 1, 200]) {
  test(`golden: serializeSessionListSliced is byte-identical to JSON.stringify for n=${n}`, async () => {
    const sessions = Array.from({ length: n }, (_, i) => makeSession(i));
    const payload = { type: 'sessions', restoring: n % 2 === 0, sessions };
    const expected = JSON.stringify(payload);
    const actual = await serializeSessionListSliced(payload, { yieldEvery: 64 });
    assert.equal(actual, expected);
  });
}

test('serializeSessionListEnvelope (worker-side, unsliced) is also byte-identical', () => {
  const sessions = Array.from({ length: 37 }, (_, i) => makeSession(i));
  const payload = { type: 'sessions', restoring: false, sessions };
  assert.equal(serializeSessionListEnvelope(payload), JSON.stringify(payload));
});

test('the sliced path yields at least ceil(n/64)-1 times', async () => {
  const cases = [0, 1, 63, 64, 65, 128, 200];
  for (const n of cases) {
    const sessions = Array.from({ length: n }, (_, i) => makeSession(i));
    const payload = { type: 'sessions', restoring: false, sessions };
    let yieldCount = 0;
    await serializeSessionListSliced(payload, {
      yieldEvery: 64,
      yieldTick: () => { yieldCount += 1; return Promise.resolve(); },
    });
    const expectedMin = Math.max(0, Math.ceil(n / 64) - 1);
    assert.ok(yieldCount >= expectedMin,
      `n=${n}: expected at least ${expectedMin} yields, got ${yieldCount}`);
  }
});

test('the sliced path also yields on a serialized-byte boundary, including a single oversized row', async () => {
  const payload = {
    type: 'sessions',
    restoring: false,
    sessions: [
      { id: 'one', title: 'x'.repeat(512) },
      { id: 'two', title: 'y'.repeat(512) },
      { id: 'three', title: 'z'.repeat(512) },
    ],
  };
  let yieldCount = 0;
  const actual = await serializeSessionListSliced(payload, {
    yieldEvery: 64,
    yieldBytes: 256,
    yieldTick: () => { yieldCount += 1; return Promise.resolve(); },
  });

  assert.equal(actual, JSON.stringify(payload));
  assert.equal(yieldCount, 2, 'each oversized record is completed once before yielding to the next record');
});

test('the sliced path preserves a byte-boundary row without serializing stateful toJSON values twice', async () => {
  const calls = [];
  const row = (id) => ({
    toJSON() {
      calls.push(id);
      return { id, title: `${id}-${'x'.repeat(300)}` };
    },
  });
  const payload = { type: 'sessions', restoring: false, sessions: [row('first'), row('second')] };
  let yieldCount = 0;
  const actual = await serializeSessionListSliced(payload, {
    yieldEvery: 64,
    yieldBytes: 400,
    yieldTick: () => { yieldCount += 1; return Promise.resolve(); },
  });

  assert.equal(actual, '{"type":"sessions","restoring":false,"sessions":[{"id":"first","title":"first-'
    + `${'x'.repeat(300)}` + '"},{"id":"second","title":"second-'
    + `${'x'.repeat(300)}` + '"}]}');
  assert.deepEqual(calls, ['first', 'second']);
  assert.equal(yieldCount, 1);
});

test('the sliced path encodes undefined and sparse session entries as native JSON array nulls', async () => {
  const sessions = [undefined, , { id: 'defined' }, () => {}]; // eslint-disable-line no-sparse-arrays
  const payload = { type: 'sessions', restoring: false, sessions };
  assert.equal(await serializeSessionListSliced(payload, { yieldEvery: 1 }), JSON.stringify(payload));
});

test('serializeSessionListSliced throws a clear error if the sentinel cannot be found (defensive)', async () => {
  // Passing a `sessions` value that is not an array is tolerated (empty array), but a payload
  // whose OWN serialization of the sentinel string never appears (e.g. a toJSON that mangles
  // everything) must fail loudly rather than silently emit wrong bytes.
  const payload = {
    type: 'sessions',
    restoring: false,
    sessions: [],
    toJSON() { return { corrupted: true }; }, // envelope-level toJSON hides the sentinel entirely
  };
  await assert.rejects(
    () => serializeSessionListSliced(payload, { yieldEvery: 64 }),
    /sentinel not found/,
  );
});

test('broadcast() retains one active and one latest pending snapshot under sustained session-list overload', async () => {
  const sent = [];
  const wsSend = (client, payload) => { sent.push(payload); return ADMISSION_RESULTS.SENT; };
  const clients = [{ readyState: 1 }];

  const deferred = () => {
    let resolve;
    const promise = new Promise((res) => { resolve = res; });
    return { promise, resolve };
  };
  const first = deferred();
  const latest = deferred();
  const secondStarted = deferred();
  const offthreadCalls = [];
  // Mirror server.js's real `_offthreadRead` contract: resolve with the raw pool result, then let
  // the caller's onSuccess/onFail mappers turn it into the final string (or trigger the fallback).
  const offthreadRead = ({ payload, onSuccess }) => {
    offthreadCalls.push(payload);
    if (offthreadCalls.length === 2) secondStarted.resolve();
    const pending = offthreadCalls.length === 1 ? first.promise : latest.promise;
    return pending.then((res) => onSuccess(res));
  };

  const serializer = createBroadcastPayloadSerializer({
    offthreadRead,
    createBreaker: () => ({ isOpen: () => false, recordSuccess() {}, recordFailure() {} }),
    runSyncProbed: (name, fn) => fn(),
    wsSend,
  });

  const p1 = serializer.broadcast({ type: 'sessions', restoring: false, sessions: [{ id: 'first' }] }, clients);
  const replaced = [];
  for (let i = 1; i <= 1000; i++) {
    replaced.push(serializer.broadcast({
      type: 'sessions',
      restoring: i === 1000,
      sessions: [{ id: `snapshot-${i}` }],
    }, clients));
  }

  assert.deepEqual(serializer.getStatus(), {
    active: 1,
    pending: 1,
    activeGeneration: 1,
    pendingGeneration: 1001,
    coalesced: 999,
    failures: 0,
  });
  assert.equal(offthreadCalls.length, 1, 'the pending snapshot must not begin serialisation while active work is held');

  first.resolve(framedFull('"payload-1"'));
  await p1;
  await secondStarted.promise;
  assert.equal(offthreadCalls.length, 2, 'only the retained latest snapshot starts after active delivery settles');

  latest.resolve(framedFull('"payload-latest"'));
  const replacementReceipts = await Promise.all(replaced);
  await p1;

  assert.deepEqual(sent, ['"payload-1"', '"payload-latest"']);
  assert.equal(replacementReceipts.filter((receipt) => receipt.disposition === 'superseded').length, 999);
  assert.equal(replacementReceipts.at(-1).disposition, 'delivered');
  assert.equal(offthreadCalls[1].envelope.restoring, true, 'the latest retained envelope preserves restoring state');
  assert.deepEqual(serializer.getStatus(), {
    active: 0,
    pending: 0,
    activeGeneration: null,
    pendingGeneration: null,
    coalesced: 999,
    failures: 0,
  });
});

test('broadcast() reports a failed active serialisation, drains the retained latest snapshot, and never wedges', async () => {
  const sent = [];
  const errors = [];
  const wsSend = (client, payload) => { sent.push(payload); return ADMISSION_RESULTS.SENT; };
  const clients = [{ readyState: 1 }];

  // A completely broken offthreadRead (rejects instead of resolving via onSuccess/onFail like the
  // real `_offthreadRead` always does) is the worst case: even then the chain must not wedge.
  let call = 0;
  const offthreadRead = ({ onSuccess }) => {
    call += 1;
    return call === 1
      ? Promise.reject(new Error('serialize boom'))
      : Promise.resolve(framedFull('"ok"')).then((res) => onSuccess(res));
  };

  const serializer = createBroadcastPayloadSerializer({
    offthreadRead,
    createBreaker: () => ({ isOpen: () => false, recordSuccess() {}, recordFailure() {} }),
    runSyncProbed: (name, fn) => fn(),
    wsSend,
    onSendError: (err) => errors.push(err),
  });

  const failed = serializer.broadcast({ type: 'sessions', restoring: false, sessions: [] }, clients);
  const latest = serializer.broadcast({ type: 'sessions', restoring: false, sessions: [] }, clients);
  assert.equal((await failed).disposition, 'failed');
  assert.equal((await latest).disposition, 'delivered');

  assert.equal(errors.length, 1, 'the failed serialisation is reported exactly once');
  assert.match(errors[0].message, /serialize boom/);
  assert.deepEqual(sent, ['"ok"'], 'the second broadcast still sends despite the first failing');
  assert.deepEqual(serializer.getStatus(), {
    active: 0,
    pending: 0,
    activeGeneration: null,
    pendingGeneration: null,
    coalesced: 0,
    failures: 1,
  });
});

test('broadcast() explicitly rejects non-session envelopes before serializer or socket side effects', async () => {
  let serializations = 0;
  let sends = 0;
  const errors = [];
  const serializer = createBroadcastPayloadSerializer({
    offthreadRead: () => { serializations += 1; return Promise.resolve(); },
    createBreaker: () => ({ isOpen: () => false, recordSuccess() {}, recordFailure() {} }),
    runSyncProbed: (name, fn) => fn(),
    wsSend: () => { sends += 1; return ADMISSION_RESULTS.SENT; },
    onSendError: (err) => errors.push(err),
  });

  const receipt = await serializer.broadcast({ type: 'approval', value: 'no-coalesce' }, [{ readyState: 1 }]);
  assert.equal(receipt.disposition, 'rejected');
  assert.equal(serializations, 0);
  assert.equal(sends, 0);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /only supports sessions envelopes/);
});

// ---- A refused/superseded frame is skipped; the on-main slice is for a disabled pool only ----

test('a frame superseded in the worker is skipped, the next frame is the one delivered', async () => {
  const sent = [];
  const errors = [];
  const calls = [];
  const clients = [{ readyState: 1 }, { readyState: 1 }];
  const e1 = { type: 'sessions', restoring: false, sessions: [{ id: 'one' }] };
  const e2 = { type: 'sessions', restoring: true, sessions: [{ id: 'two' }] };
  const offthreadRead = (opts) => {
    calls.push(opts);
    if (calls.length === 1) {
      return Promise.resolve().then(() => opts.onFail({
        code: 'CTM_READ_POOL_REQUEST_CANCELLED',
        message: 'Read-pool request superseded before execution: serializeSessionListPayload',
      }));
    }
    return Promise.resolve(framedFull(JSON.stringify(e2))).then(opts.onSuccess);
  };
  const serializer = createBroadcastPayloadSerializer({
    offthreadRead, createBreaker: _wp4Breaker,
    runSyncProbed: () => { throw new Error('must not run on main'); },
    wsSend: (c, p) => { sent.push(p); return ADMISSION_RESULTS.SENT; }, onSendError: (e) => errors.push(e),
  });
  const r1 = serializer.broadcast(e1, clients);
  const r2 = serializer.broadcast(e2, clients);
  assert.equal((await r1).disposition, 'skipped');
  assert.equal((await r2).disposition, 'delivered');
  assert.deepEqual(sent, [JSON.stringify(e2), JSON.stringify(e2)], 'exactly one send per client');
  assert.deepEqual(errors, []);
  assert.deepEqual(serializer.getStats(), { sent: 1, skipped: 1, mainFallback: 0, superseded: 1 });
  assert.equal(calls.length, 2);
  for (const c of calls) {
    assert.equal(c.coalesceKey, 'sessions-broadcast');
    assert.equal(c.op, 'serializeSessionListPayload');
  }
});

test('a refused frame (queue full) resolves null, never touches main, never reports an error', async () => {
  const errors = [];
  let sends = 0;
  let probed = 0;
  const serializer = createBroadcastPayloadSerializer({
    offthreadRead: ({ onFail }) => Promise.resolve().then(() => onFail({
      code: 'QUEUE_FULL', message: 'read-pool interactive queue is full: serializeSessionListPayload',
    })),
    createBreaker: _wp4Breaker,
    runSyncProbed: (n, fn) => { probed += 1; return fn(); },
    wsSend: () => { sends += 1; return ADMISSION_RESULTS.SENT; }, onSendError: (e) => errors.push(e),
  });
  const envelope = { type: 'sessions', restoring: false, sessions: [{ id: 'a' }] };
  assert.equal(await serializer.serialize(envelope), null);
  const receipt = await serializer.broadcast(envelope, [{ readyState: 1 }]);
  assert.equal(receipt.disposition, 'skipped');
  assert.equal(probed, 0);
  assert.equal(sends, 0);
  assert.deepEqual(errors, []);
  assert.equal(serializer.getStats().skipped, 2);
  assert.equal(serializer.getStats().superseded, 0);
});

test('only a disabled pool falls back to the sliced on-main stringify', async () => {
  const sent = [];
  const probes = [];
  const serializer = createBroadcastPayloadSerializer({
    offthreadRead: ({ onFail }) => Promise.resolve().then(() => onFail({
      code: 'CTM_READ_POOL_UNAVAILABLE', message: 'Read pool unavailable',
    })),
    createBreaker: _wp4Breaker,
    runSyncProbed: (n, fn) => { probes.push(n); return fn(); },
    wsSend: (c, p) => { sent.push(p); return ADMISSION_RESULTS.SENT; },
  });
  const envelope = { type: 'sessions', restoring: false, sessions: [{ id: 'a' }, { id: 'b', x: 'é' }] };
  const receipt = await serializer.broadcast(envelope, [{ readyState: 1 }]);
  assert.equal(receipt.disposition, 'delivered');
  assert.ok(probes.includes('broadcast:stringify'));
  // The on-main fallback is still a full list, and the serializer's `listSeq` rides the
  // envelope (the only envelope change for a client that never declares the capability).
  assert.deepEqual(sent, [JSON.stringify({ type: envelope.type, restoring: envelope.restoring, sessions: envelope.sessions, listSeq: 1 })]);
  assert.deepEqual(serializer.getStats(), { sent: 1, skipped: 0, mainFallback: 1, superseded: 0 });
});


test('server same-inventory retry after pool refusal delivers the previously unknown session', async () => {
  const h = broadcastHarness();
  const { context, receipts } = serverBroadcastSandbox(h.serializer);
  const arr = [{ _lightPayloadMemo: { key: 'new-session:renamed:mirror' } }];
  const built = [{ id: 'new-session', title: 'Renamed title', mirror: { text: 'native prompt' } }];
  h.refuse(true);
  context._finishBroadcast(arr, built, false);
  assert.equal((await receipts[0]).disposition, 'skipped');
  h.refuse(false);
  context._finishBroadcast(arr, built, false);
  assert.equal(receipts.length, 2, 'an undelivered signature must not elide the unchanged inventory');
  assert.equal((await receipts[1]).disposition, 'delivered');
  // The refused first frame still consumed seq 1 (the sequence is assigned when the
  // serialization starts), so the delivered retry names seq 2 — and its base is null, since a
  // refused frame commits no row-hash base, which is exactly why it is a full list.
  assert.deepEqual(h.delivered[0], { type: 'sessions', restoring: false, sessions: built, listSeq: 2 });
});

test('actual heartbeat retries a retained full inventory without an external inventory event', async () => {
  const h = broadcastHarness();
  const { context, receipts, retries } = serverBroadcastSandbox(h.serializer);
  const built = [{ id: 'new-session', title: 'Latest title', mirror: { text: 'retained prompt' } }];
  h.refuse(true);
  context._restoreInProgress = true;
  context._finishBroadcast([{ _lightPayloadMemo: { key: 'new-session' } }], built, false);
  await receipts[0];
  h.refuse(false);
  context._runLiveStatusHeartbeat();
  assert.equal(retries.length, 1, 'the existing heartbeat boundary must retry once');
  assert.equal((await retries[0]).disposition, 'delivered');
  assert.deepEqual(h.delivered, [{ type: 'sessions', restoring: true, sessions: built, listSeq: 2 }]);
});

test('known websocket non-SENT admission remains undelivered and retries after backpressure recovery', async () => {
  for (const refused of [ADMISSION_RESULTS.DROPPED_BACKPRESSURE, ADMISSION_RESULTS.CLOSED_BACKPRESSURE]) {
    const h = broadcastHarness();
    const envelope = { type: 'sessions', restoring: false, sessions: [{ id: 'retained' }] };
    h.admit(refused);
    assert.equal((await h.serializer.broadcast(envelope, [{ readyState: 1 }], inventoryOptions('retained'))).disposition, 'undelivered');
    assert.equal(h.serializer.getStatus().pending, 1);
    assert.deepEqual(h.delivered, []);
    h.admit(ADMISSION_RESULTS.SENT);
    assert.equal((await h.serializer.retryRetained()).disposition, 'delivered');
    assert.deepEqual(h.delivered, [{ ...envelope, listSeq: 2 }]);
    assert.equal((await h.serializer.broadcast(envelope, [{ readyState: 1 }], inventoryOptions('retained'))).disposition, 'elided');
  }
});

test('an invalid worker result never impersonates a disabled pool main fallback', async () => {
  let mainCalls = 0;
  const errors = [];
  const serializer = createBroadcastPayloadSerializer({
    offthreadRead: async ({ onSuccess }) => onSuccess({ __resultBuffer: 'not a Buffer' }),
    createBreaker: _wp4Breaker,
    runSyncProbed: (_name, fn) => { mainCalls += 1; return fn(); },
    wsSend: () => ADMISSION_RESULTS.SENT, onSendError: (error) => errors.push(error),
  });
  assert.equal((await serializer.broadcast({ type: 'sessions', sessions: [] }, [{ readyState: 1 }])).disposition, 'failed');
  assert.equal(mainCalls, 0);
  assert.equal(errors.length, 1);
  assert.equal(serializer.getStatus().pending, 1);
});

test('actual offthread wrapper preserves invalid worker Buffer failure and retained ownership', async () => {
  const sourcePath = path.join(__dirname, '..', 'server.js');
  const source = readRepoSource(sourcePath);
  for (const result of [undefined, { __resultBuffer: 'not a Buffer' }, { __resultBuffer: Buffer.alloc(0) }]) {
    const errors = [], wrapperErrors = [], probes = [];
    let sends = 0, mainCalls = 0;
    const context = vm.createContext({
      _getReadPoolClient: () => ({ request: async () => result }),
      _domainRouteReadPayload: (_op, payload) => payload,
      _effectiveOffthreadTimeoutMs: timeout => timeout,
      _RECENT_READPOOL_TIMEOUT_MS: 2000,
      _perfTracker: { runSyncProbed: (name, fn) => { probes.push(name); return fn(); } },
      errorSink: { report: (...args) => wrapperErrors.push(args) },
      console: { error: (...args) => wrapperErrors.push(args) },
    });
    vm.runInContext(extractFunctionSource(source, '_offthreadRead', { sourcePath }).text, context);
    const serializer = createBroadcastPayloadSerializer({
      offthreadRead: options => context._offthreadRead(options), createBreaker: _wp4Breaker,
      runSyncProbed: (_name, fn) => { mainCalls++; return fn(); },
      wsSend: () => { sends++; return ADMISSION_RESULTS.SENT; },
      onSendError: error => errors.push(error),
    });
    assert.equal((await serializer.broadcast({ type: 'sessions', sessions: [{ id: 'old' }] }, [{ readyState: 1 }])).disposition, 'failed');
    assert.equal(errors.length, 1); assert.ok(errors[0] instanceof TypeError);
    assert.equal(sends, 0); assert.equal(mainCalls, 0);
    assert.equal(serializer.getStatus().pending, 1);
    assert.deepEqual(probes, ['readPool:onSuccess:serializeSessionListPayload']);
    assert.equal(wrapperErrors.length, 1);
  }
});

test('remote machine hub: extraSignature (rows appended after the local snapshot) defeats the no-op elision', async () => {
  const h = broadcastHarness();
  const envelope = { type: 'sessions', restoring: false, sessions: [{ id: 'a' }] };
  const clients = [{ readyState: 1 }];
  const withRemote = (sig) => ({ ...inventoryOptions('a'), extraSignature: sig });
  assert.equal((await h.serializer.broadcast(envelope, clients, withRemote('box:v1'))).disposition, 'delivered');
  assert.equal((await h.serializer.broadcast(envelope, clients, withRemote('box:v1'))).disposition, 'elided');
  assert.equal((await h.serializer.broadcast(envelope, clients, withRemote('box:v2'))).disposition, 'delivered',
    'the local rows did not move but a box session did: the frame is sent');
  assert.equal((await h.serializer.broadcast(envelope, clients, inventoryOptions('a'))).disposition, 'delivered',
    'no extraSignature is its own key');
  assert.equal((await h.serializer.broadcast(envelope, clients, inventoryOptions('a'))).disposition, 'elided');
});

test('only delivered signatures elide; fresh inventories always send', async () => {
  const h = broadcastHarness();
  const envelope = { type: 'sessions', restoring: false, sessions: [{ id: 'a' }] };
  const clients = [{ readyState: 1 }];
  assert.equal((await h.serializer.broadcast(envelope, clients, inventoryOptions('a'))).disposition, 'delivered');
  assert.equal((await h.serializer.broadcast(envelope, clients, inventoryOptions('a'))).disposition, 'elided');
  assert.equal((await h.serializer.broadcast(envelope, clients, inventoryOptions('a', true))).disposition, 'delivered');
  assert.equal((await h.serializer.broadcast(envelope, clients, inventoryOptions('a'))).disposition, 'delivered');
  assert.equal((await h.serializer.broadcast(envelope, clients, inventoryOptions('a'))).disposition, 'elided');
  assert.equal(h.delivered.length, 3);
});

test('an unchanged built-row signature for a memo-bypassed row still elides', async () => {
  const h = broadcastHarness();
  const envelope = mixedEnvelope();
  const clients = [{ readyState: 1 }];
  const stable = () => 'w:' + JSON.stringify({ id: 'memda-1' });
  assert.equal((await h.serializer.broadcast(envelope, clients, mixedInventoryOptions(stable))).disposition, 'delivered');
  assert.equal((await h.serializer.broadcast(envelope, clients, mixedInventoryOptions(stable))).disposition, 'elided');
  assert.equal(h.delivered.length, 1, 'the unchanged frame is not re-sent');
});

test('a changed built-row signature defeats the no-op elision', async () => {
  const h = broadcastHarness();
  const envelope = mixedEnvelope();
  const clients = [{ readyState: 1 }];
  assert.equal((await h.serializer.broadcast(envelope, clients, mixedInventoryOptions(() => 'w:row-1'))).disposition, 'delivered');
  assert.equal((await h.serializer.broadcast(envelope, clients, mixedInventoryOptions(() => 'w:row-1'))).disposition, 'elided');
  assert.equal((await h.serializer.broadcast(envelope, clients, mixedInventoryOptions(() => 'w:row-2'))).disposition, 'delivered',
    'the row moved (idleMin ticked): the frame is sent');
  assert.equal(h.delivered.length, 2);
});

test('no usable built-row signature keeps the always-send behaviour', async () => {
  const h = broadcastHarness();
  const envelope = mixedEnvelope();
  const clients = [{ readyState: 1 }];
  // Absent entirely (today's shape).
  assert.equal((await h.serializer.broadcast(envelope, clients, mixedInventoryOptions())).disposition, 'delivered');
  assert.equal((await h.serializer.broadcast(envelope, clients, mixedInventoryOptions())).disposition, 'delivered');
  // Present, but not a non-empty string.
  for (const [label, part] of [['null', () => null], ['empty string', () => ''], ['undefined', () => undefined], ['number', () => 42]]) {
    assert.equal((await h.serializer.broadcast(envelope, clients, mixedInventoryOptions(part))).disposition, 'delivered', label);
    assert.equal((await h.serializer.broadcast(envelope, clients, mixedInventoryOptions(part))).disposition, 'delivered', label + ' (repeat)');
  }
  assert.equal(h.delivered.length, 10);
});

test('a fresh inventory never elides even with a matching built-row signature', async () => {
  const h = broadcastHarness();
  const envelope = mixedEnvelope();
  const clients = [{ readyState: 1 }];
  const stable = () => 'w:row-1';
  const opts = (fresh) => ({ ...mixedInventoryOptions(stable), fresh });
  assert.equal((await h.serializer.broadcast(envelope, clients, opts(false))).disposition, 'delivered');
  assert.equal((await h.serializer.broadcast(envelope, clients, opts(true))).disposition, 'delivered');
  assert.equal((await h.serializer.broadcast(envelope, clients, opts(false))).disposition, 'delivered',
    'the fresh send reset the delivered signature, so the next debounced frame is sent');
  assert.equal((await h.serializer.broadcast(envelope, clients, opts(false))).disposition, 'elided');
  assert.equal(h.delivered.length, 3);
});

test('_finishBroadcast signs a Memda row from the built row, so an unchanged frame elides', async () => {
  const h = broadcastHarness();
  const { context, receipts } = serverBroadcastSandbox(h.serializer, {
    _lightPayloadMemo: { isMemoBypass: require('../lib/broadcast-payload-memo').isMemoBypass },
  });
  const arr = [
    { id: 'memo-1', _lightPayloadMemo: { key: 'memo-1:key' } },
    { id: 'memda-1', type: 'memda' },
  ];
  context._finishBroadcast(arr, arr.map(s => ({ id: s.id, title: 'T' })), false);
  assert.equal((await receipts[0]).disposition, 'delivered');
  context._finishBroadcast(arr, arr.map(s => ({ id: s.id, title: 'T' })), false);
  assert.equal((await receipts[1]).disposition, 'elided', 'a row-identical frame is not re-sent');
  assert.equal(h.delivered.length, 1);
  context._finishBroadcast(arr, [{ id: 'memo-1', title: 'T' }, { id: 'memda-1', title: 'T', idleMin: 6 }], false);
  assert.equal((await receipts[2]).disposition, 'delivered', "the Memda row's clock field moved");
  assert.equal(h.delivered.length, 2);
});

test('_finishBroadcast never elides a restoring- or machinesPending-only change', async () => {
  const h = broadcastHarness();
  let pending = 0;
  const { context, receipts } = serverBroadcastSandbox(h.serializer, {
    remoteMachineCatalog: {
      mergeSessionRows: (rows) => rows, lastMergeSignature: () => 'remote-sig',
      hasEnabledMachines: () => true, catalogPendingCount: () => pending,
    },
  });
  const arr = [{ id: 'memda-1', type: 'memda' }];
  const built = [{ id: 'memda-1', title: 'T' }];
  const send = () => { context._finishBroadcast(arr, built, false); return receipts.at(-1); };
  context._restoreInProgress = false;
  assert.equal((await send()).disposition, 'delivered');
  assert.equal((await send()).disposition, 'elided', 'identical rows and envelope fields elide');
  context._restoreInProgress = true;                       // rows identical, envelope flag flipped
  assert.equal((await send()).disposition, 'delivered', 'a restoring-only change is sent');
  assert.equal((await send()).disposition, 'elided');
  pending = 3;                                             // rows identical, pending count moved
  assert.equal((await send()).disposition, 'delivered', 'a machinesPending-only change is sent');
  assert.equal((await send()).disposition, 'elided');
  assert.equal(h.delivered.length, 3);
  assert.deepEqual(h.delivered.map(frame => [frame.restoring, frame.machinesPending]),
    [[false, 0], [true, 0], [true, 3]]);
});

test('helper: bypassRowSignatureFromBuilt hashes the built row and refuses what it cannot compare', () => {
  const same = { id: 'memda-1', title: 'T', idleMin: 4 };
  const build = (built) => bypassRowSignatureFromBuilt(built);
  assert.equal(build([same])({ id: 'memda-1', type: 'memda' }), build([same])({ id: 'memda-1' }),
    'the signature is a function of the built row, not the session object');
  assert.notEqual(build([same])({ id: 'memda-1' }), build([{ id: 'memda-1', title: 'T', idleMin: 5 }])({ id: 'memda-1' }),
    'a moved row hashes differently');
  assert.equal(build([same])({ id: 'absent' }), null, 'no built row for the session');
  assert.equal(build([same])(null), null, 'no session at all');
  assert.equal(build([{ title: 'no id' }])({ id: 'memda-1' }), null, 'an id-less built row cannot be matched');
  assert.equal(build([null, undefined])({ id: 'memda-1' }), null, 'null rows are skipped');
  assert.equal(build(undefined)({ id: 'memda-1' }), null, 'a non-array `built` disables elision');
  const boom = { id: 'memda-1', get toJSON() { throw new Error('unserializable row'); } };
  assert.equal(build([boom])({ id: 'memda-1' }), null,
    'an unserializable row yields null (the frame is sent, never skipped)');
});

test('a same-signature reversion queued behind an older active inventory cannot elide', async () => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const sent = [];
  let calls = 0;
  const serializer = createBroadcastPayloadSerializer({
    offthreadRead: async ({ payload, onSuccess }) => {
      if (++calls === 2) await held;
      return onSuccess(opResult(payload));
    },
    createBreaker: _wp4Breaker, runSyncProbed: (_name, fn) => fn(),
    wsSend: (_client, payload) => { sent.push(JSON.parse(payload).sessions[0].id); return ADMISSION_RESULTS.SENT; },
  });
  const clients = [{ readyState: 1 }];
  const envelope = id => ({ type: 'sessions', sessions: [{ id }] });
  await serializer.broadcast(envelope('a'), clients, inventoryOptions('a'));
  const older = serializer.broadcast(envelope('b'), clients, inventoryOptions('b'));
  const reversion = serializer.broadcast(envelope('a'), clients, inventoryOptions('a'));
  assert.equal(serializer.getStatus().pending, 1);
  release();
  assert.equal((await older).disposition, 'delivered');
  assert.equal((await reversion).disposition, 'delivered');
  assert.deepEqual(sent, ['a', 'b', 'a']);
});

test('the newest refused inventory replaces the retained older snapshot', async () => {
  const h = broadcastHarness();
  const clients = [{ readyState: 1 }];
  h.refuse(true);
  await h.serializer.broadcast({ type: 'sessions', restoring: false, sessions: [{ id: 'old' }] }, clients, inventoryOptions('old'));
  const latest = { type: 'sessions', restoring: true, sessions: [{ id: 'new', title: 'renamed', mirror: { cursor: 9 } }] };
  await h.serializer.broadcast(latest, clients, inventoryOptions('new'));
  assert.equal(h.serializer.getStatus().active, 0);
  assert.equal(h.serializer.getStatus().pending, 1);
  h.refuse(false);
  await h.serializer.retryRetained();
  assert.deepEqual(h.delivered, [{ ...latest, listSeq: 3 }]);
  assert.equal(h.serializer.getStatus().pending, 0);
});

test('reset fences late old serialization and cannot commit its signature over a newer delivery', async () => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const sent = [];
  const serializer = createBroadcastPayloadSerializer({
    offthreadRead: async ({ payload, onSuccess }) => {
      if (++calls === 1) await held;
      return onSuccess(opResult(payload));
    },
    createBreaker: _wp4Breaker, runSyncProbed: (_name, fn) => fn(),
    wsSend: (_client, payload) => { sent.push(JSON.parse(payload).sessions[0].id); return ADMISSION_RESULTS.SENT; },
  });
  const clients = [{ readyState: 1 }];
  const old = serializer.broadcast({ type: 'sessions', sessions: [{ id: 'old' }] }, clients, inventoryOptions('old'));
  serializer.reset();
  const next = { type: 'sessions', sessions: [{ id: 'new' }] };
  const newer = serializer.broadcast(next, clients, inventoryOptions('new'));
  release();
  assert.equal((await old).disposition, 'superseded');
  assert.equal((await newer).disposition, 'delivered');
  assert.deepEqual(sent, ['new']);
  assert.equal((await serializer.broadcast(next, clients, inventoryOptions('new'))).disposition, 'elided');
});

test('actual no-client broadcast reset retires the delivered signature through the serializer owner', async () => {
  const h = broadcastHarness();
  const { context, receipts } = serverBroadcastSandbox(h.serializer);
  const arr = [{ _lightPayloadMemo: { key: 'a' } }];
  const built = [{ id: 'a' }];
  context._finishBroadcast(arr, built, false);
  await receipts[0];
  context.wss.clients.clear();
  context._doBroadcastSessionList();
  context.wss.clients.add({ readyState: 1 });
  context._finishBroadcast(arr, built, false);
  assert.equal((await receipts[1]).disposition, 'delivered');
  assert.equal(h.delivered.length, 2);
});

// Exercise the actual server construction site, including its live-membership and refresh wiring.
function handoffHarness({ hold = false, refusal = false, send, factory = {}, slicedBuild, onSerialize, onReceipt } = {}) {
  const sourcePath = path.join(__dirname, '..', 'server.js');
  const source = readRepoSource(sourcePath);
  const held = [], frames = [], errors = [], receipts = [], retries = [];
  const sessions = new Map([['old', { id: 'old' }]]);
  const context = vm.createContext({
    _broadcastReasonStats,
    // server.js requires `./lib/broadcast-serialize` both for the construction site (factory-injected
    // here) and, now, inline for the built-row signature helper — hand both back. It also
    // constructs the peer catalog module here, so the id is served rather than ignored.
    require: (id) => {
      if (id === './lib/peer-catalog-stream') return require('../lib/peer-catalog-stream');
      if (id === './lib/catalog-owner-evidence') return require('../lib/catalog-owner-evidence');
      return Object.assign({}, require('../lib/broadcast-serialize'), {
        createBroadcastPayloadSerializer: options => createBroadcastPayloadSerializer({ ...options, ...factory }),
        // _finishBroadcast annotates rows with `program`; no program store here → no-op.
        annotateProgramRows: rows => rows,
      });
    },
    // The peer stream reads these at CONSTRUCTION (property values, not closures), so the sandbox binds
    // the three names init/12's normalized text uses; both functions are the extracted PRODUCTION ones (below).
    _instanceIdentityAccess: require('../lib/instance-identity-access'), _sessionOwnershipProjectionCache: new Map(), _SESSION_OWNERSHIP_PROJECTION_TTL_MS: 0, _refreshSessionOwnershipProjection: async () => {},
    _offthreadRead: options => {
      onSerialize?.(options);
      if (refusal) return Promise.resolve(options.onFail({ code: 'QUEUE_FULL' }));
      if (!hold) return Promise.resolve(options.onSuccess(opResult(options.payload)));
      return new Promise(resolve => held.push({ options, resolve }));
    },
    createReadPoolBreaker: _wp4Breaker,
    _perfTracker: { runSyncProbed: (_name, fn) => fn() },
    _wsSend: (client, payload) => { frames.push({ client, ids: JSON.parse(payload).sessions.map(s => s.id) }); return send ? send(client) : ADMISSION_RESULTS.SENT; },
    errorSink: { report: (_name, error) => errors.push(error) },
    sessions, sessionIdsMissingFromSnapshot: require('../lib/session-payload-slice').sessionIdsMissingFromSnapshot,
    wss: { clients: new Set([{ readyState: 1 }]) },
    _BROADCAST_ELIDE_NOOP: true,
    _lightPayloadMemo: { isMemoBypass: () => false }, _restoreInProgress: false,
    remoteMachineCatalog: { mergeSessionRows: (rows) => rows, lastMergeSignature: () => '' }, // zero machines
    wantsSessionList: require('../lib/tunnel-ws-compression').wantsSessionList,
    wantsSessionPoke: require('../lib/tunnel-ws-compression').wantsSessionPoke, // (phone-only flush)
    _pokeSessionsChanged: () => {}, // see tests/sessions-poke-fanout.test.js
    _deferredRestoreBroadcastDepth: 0, _deferredRestoreBroadcastPending: false,
    _broadcastTimer: null, _CHUNKED_BROADCAST: !!slicedBuild, _IMMEDIATE_BROADCAST_MEMO: true,
    _broadcastBuildInFlight: false, _broadcastCoalesced: null, _BROADCAST_BUILD_SLICE_MS: 1,
    buildSlicedPayloads: slicedBuild,
    console: { warn: (...args) => errors.push(args), error: (...args) => errors.push(args) },
    _refreshSessionWorktreeStatusCache: () => Promise.resolve(),
    restoreRuntime: { restoreStartingActive: () => false }, _underTransientLoadSurge: () => false,
    _prewarmBroadcastPayloadCaches: () => {}, _BROADCAST_PREWARM_MIN_MISSES: 1,
    _lightweightSessionPayloadMemoized: s => ({ id: s.id }), _sessionPayload: s => ({ id: s.id }),
    _heartbeatBuildInFlight: true, _heartbeatBuildPending: false,
  });
  const start = source.indexOf('const _broadcastPayload =');
  assert.equal(source.indexOf('const _broadcastPayload =', start + 1), -1);
  const end = source.indexOf('function _finishBroadcast(', start); // The real function boundary, not a prose marker
  assert.ok(start >= 0 && end > start);
  vm.runInContext(source.slice(start, end) + '\nthis.serializer = _broadcastPayload;\n' +
    ['_finishBroadcast', '_listableSessions', 'broadcastSessionList', '_doBroadcastSessionList', '_runLiveStatusHeartbeat',
      '_partitionSessionClients', '_broadcastPeerCatalog', '_isSameOwnerLineageSnapshot', '_sessionOwnershipProjection']
      .map(name => extractFunctionSource(source, name, { sourcePath }).text).join('\n'), context);
  const original = context.serializer.broadcast;
  context.serializer.broadcast = (...args) => { const result = original(...args); receipts.push(result); onReceipt?.(result); return result; };
  const retry = context.serializer.retryRetained;
  context.serializer.retryRetained = (...args) => { const result = retry(...args); retries.push(result); return result; };
  return { context, sessions, frames, held, errors, receipts, retries, serializer: context.serializer,
    setHold: value => { hold = value; }, setRefusal: value => { refusal = value; },
    finish: () => { const arr = [...sessions.values()]; context._finishBroadcast(arr, arr.map(s => ({ id: s.id })), true); return receipts.at(-1); },
    release: () => { const item = held.shift(); item.resolve(item.options.onSuccess(opResult(item.options.payload))); },
  };
}

test('final handoff rejects an old actual-server frame after new-session ACK and drains queued latest', async () => {
  const h = handoffHarness({ hold: true });
  assert.equal(h.context.sessionIdsMissingFromSnapshot([{ id: 'old' }], h.context._listableSessions()).length, 0);
  const old = h.finish();
  assert.equal(h.held.length, 1);
  h.sessions.set('new', { id: 'new' }); // live registration and modeled create ACK before worker release
  const latest = h.finish();
  h.release();
  await old;
  assert.equal(h.held.length, 1, 'the queued fresh replacement starts after obsolete settlement');
  assert.equal(h.serializer.getStatus().pending, 0, 'no obsolete inventory remains for a hot retry');
  h.release();
  await latest; await Promise.all(h.receipts);
  assert.ok(h.frames.every(frame => frame.ids.includes('new')), 'no accepted frame after ACK may omit new');
  assert.equal(h.serializer.getStatus().pending, 0);
});

test('actual onObsolete builds a fresh complete inventory without an external latest event', async () => {
  const h = handoffHarness({ hold: true }); const old = h.finish();
  h.sessions.set('new', { id: 'new' }); h.setHold(false); h.release();
  assert.equal((await old).disposition, 'obsolete'); await Promise.all(h.receipts);
  assert.deepEqual(h.frames.map(f => f.ids), [['old', 'new']]);
  assert.equal(h.receipts.length, 2);
});

test('actual sliced build recovers a late obsolete handoff through a fresh complete sliced build', async () => {
  const { buildSlicedPayloads } = require('../lib/session-payload-slice');
  const serializing = Promise.withResolvers(), freshReceipt = Promise.withResolvers();
  let buildCalls = 0, receiptCalls = 0;
  const h = handoffHarness({ hold: true,
    slicedBuild: (...args) => { buildCalls++; return buildSlicedPayloads(...args); },
    onSerialize: () => serializing.resolve(),
    onReceipt: result => { if (++receiptCalls === 2) freshReceipt.resolve(result); },
  });
  h.context._doBroadcastSessionList({ fresh: false });
  await serializing.promise;
  assert.equal(h.held.length, 1, 'old serialization starts only after actual sliced build completes');
  const old = h.receipts[0];
  h.sessions.set('new', { id: 'new' }); // modeled create ACK before held old completion
  h.setHold(false); h.release();
  assert.equal((await old).disposition, 'obsolete');
  assert.equal((await freshReceipt.promise).disposition, 'delivered');
  assert.equal(buildCalls, 2);
  assert.deepEqual(h.frames.map(frame => frame.ids), [['old', 'new']]);
  assert.equal(h.serializer.getStatus().pending, 0);
  assert.equal(h.errors.length, 0);
});

test('actual sliced build guard preserves fresh-sticky coalescing during a held build yield', async () => {
  const { buildSlicedPayloads } = require('../lib/session-payload-slice');
  const yielded = Promise.withResolvers(), release = Promise.withResolvers(), receiptReady = Promise.withResolvers();
  let tick = 0, yields = 0, builds = 0, serializations = 0;
  const h = handoffHarness({
    slicedBuild: (items, buildOne, options) => {
      builds++;
      return buildSlicedPayloads(items, buildOne, { ...options, now: () => tick++,
        yieldTick: () => { if (++yields === 1) { yielded.resolve(); return release.promise; } return Promise.resolve(); },
      });
    },
    onSerialize: () => { serializations++; }, onReceipt: result => receiptReady.resolve(result),
  });
  h.sessions.set('seed', { id: 'seed' });
  h.context._doBroadcastSessionList({ fresh: false });
  await yielded.promise;
  assert.equal(h.context._broadcastBuildInFlight, true);
  h.sessions.set('new', { id: 'new' }); // new ACK while old snapshot is paused in actual helper
  h.context.broadcastSessionList(true);
  h.context._doBroadcastSessionList({ fresh: false });
  assert.equal(h.context._broadcastCoalesced.fresh, true, 'later debounce cannot downgrade fresh recovery');
  release.resolve();
  assert.equal((await receiptReady.promise).disposition, 'delivered');
  assert.equal(builds, 2); assert.equal(serializations, 1, 'existing build guard prevents serialization of old snapshot');
  assert.deepEqual(h.frames.map(frame => frame.ids), [['old', 'seed', 'new']]);
  assert.equal(h.errors.length, 1); assert.match(h.errors[0][0], /skipped stale sessions list/);
  assert.equal(h.serializer.getStatus().pending, 0);
});

test('retained QUEUE_FULL inventory is guarded before heartbeat retry serialization', async () => {
  const h = handoffHarness({ refusal: true }); await h.finish();
  h.sessions.set('new', { id: 'new' }); h.setRefusal(false);
  h.context._runLiveStatusHeartbeat(); await Promise.all(h.receipts);
  assert.deepEqual(h.frames.map(f => f.ids), [['old', 'new']]);
});

test('synchronous first-recipient creation prevents stale handoff to the second recipient', async () => {
  let h, added = false;
  h = handoffHarness({ send: () => { if (!added) { added = true; h.sessions.set('new', { id: 'new' }); } return ADMISSION_RESULTS.SENT; } });
  const second = { readyState: 1 }; h.context.wss.clients.add(second);
  assert.equal((await h.finish()).disposition, 'obsolete'); await Promise.all(h.receipts);
  assert.ok(h.frames.filter(f => f.client === second).every(f => f.ids.includes('new')));
  assert.equal(h.serializer.getStats().sent, 1, 'partial old acceptance must not count as delivered');
});

test('ID snapshot is frozen at allocation and removals alone remain current', async () => {
  let snapshot;
  const h = handoffHarness({ hold: true, factory: { isSnapshotCurrent: value => { snapshot = value; return true; } } });
  const input = { id: 'old' }; const array = [input];
  const result = h.serializer.broadcast({ type: 'sessions', sessions: array }, h.context.wss.clients);
  input.id = 'mutated'; array.push({ id: 'later' }); h.release(); await result;
  assert.deepEqual(Array.from(snapshot, s => s.id), ['old']);
  assert.ok(Object.isFrozen(snapshot) && Object.isFrozen(snapshot[0]));
  const removal = handoffHarness({ hold: true }); const old = removal.finish();
  removal.sessions.delete('old'); removal.setHold(false); removal.release();
  assert.equal((await old).disposition, 'delivered');
});

test('omitted guard does not evaluate additional ID getters', async () => {
  let reads = 0;
  const h = handoffHarness({ factory: { isSnapshotCurrent: undefined, onObsolete: undefined } });
  const result = await h.serializer.broadcast({ type: 'sessions', sessions: [{ get id() { reads++; return 'old'; } }] }, h.context.wss.clients);
  // The row id is now read twice on the wire path — once as the delta's row key
  // (`rowIdKey`) and once inside `JSON.stringify(row)`. With the guard omitted there is STILL no
  // snapshot read (a supplied guard would add a third), which is what this test pins.
  assert.equal(result.disposition, 'delivered'); assert.equal(reads, 2);
});

for (const invalid of ['throw', 'nonboolean', 'promise']) {
  test(`unknown guard ${invalid} fails and retains without sending or hot refresh`, async () => {
    for (const stage of ['preflight', 'handoff']) {
      let current = stage === 'handoff';
      const h = handoffHarness({ hold: true, factory: { isSnapshotCurrent: () => {
        if (current) return true;
        if (invalid === 'throw') throw new Error('controlled predicate failure');
        return invalid === 'promise' ? Promise.resolve(false) : null;
      } } });
      const result = h.finish();
      if (current) { current = false; h.release(); }
      assert.equal((await result).disposition, 'failed');
      assert.equal(h.errors.length, 1); assert.equal(h.frames.length, 0);
      assert.equal(h.receipts.length, 1); assert.equal(h.serializer.getStatus().pending, 1);
      h.context._runLiveStatusHeartbeat();
      await h.retries.at(-1);
      assert.equal(h.serializer.getStatus().pending, 1, 'unknown evidence stays retained at the existing heartbeat');
      assert.equal(h.errors.length, 2); assert.equal(h.frames.length, 0);
    }
  });
}

test('refresh callback failure reports once, stays obsolete, and later fresh succeeds', async () => {
  const h = handoffHarness({ hold: true, factory: { onObsolete: () => { throw new Error('refresh failed'); } } });
  const old = h.finish(); h.sessions.set('new', { id: 'new' }); h.release();
  assert.equal((await old).disposition, 'obsolete');
  assert.equal(h.errors.length, 1); assert.equal(h.serializer.getStatus().pending, 0);
  h.setHold(false); assert.equal((await h.finish()).disposition, 'delivered');
});

test('unsupported rejected Promise guard reports rejection without unhandled-rejection escape', async () => {
  const rejected = new Error('controlled asynchronous guard rejection');
  const h = handoffHarness({ factory: { isSnapshotCurrent: () => Promise.reject(rejected) } });
  assert.equal((await h.finish()).disposition, 'failed');
  assert.equal(h.frames.length, 0); assert.equal(h.receipts.length, 1);
  assert.equal(h.serializer.getStatus().pending, 1);
  assert.equal(h.errors.length, 2);
  assert.ok(h.errors.includes(rejected));
  assert.ok(h.errors.some(error => error instanceof TypeError));
});

test('rejected Promise refresh reports once without retaining obsolete frame and later fresh works', async () => {
  const rejected = new Error('controlled asynchronous refresh rejection');
  const h = handoffHarness({ hold: true, factory: { onObsolete: () => Promise.reject(rejected) } });
  const old = h.finish(); h.sessions.set('new', { id: 'new' }); h.release();
  assert.equal((await old).disposition, 'obsolete');
  assert.equal(h.errors.length, 1); assert.equal(h.errors[0], rejected);
  assert.equal(h.serializer.getStatus().pending, 0);
  assert.equal(h.serializer.getStatus().failures, 1);
  h.setHold(false); assert.equal((await h.finish()).disposition, 'delivered');
});

test('actual no-client epoch reset fences late serialization without refresh', async () => {
  const h = handoffHarness({ hold: true }); const old = h.finish();
  h.context.wss.clients.clear(); h.context._doBroadcastSessionList();
  h.sessions.set('new', { id: 'new' }); h.release();
  assert.equal((await old).disposition, 'superseded');
  assert.equal(h.frames.length, 0); assert.equal(h.receipts.length, 1);
});

test('disabled-pool yielded fallback checks final handoff after session creation', async () => {
  const h = handoffHarness({ factory: { offthreadRead: ({ onFail }) => onFail({ code: 'CTM_READ_POOL_UNAVAILABLE' }) } });
  for (let i = 0; i < 70; i++) h.sessions.set('s' + i, { id: 's' + i });
  const old = h.finish(); h.sessions.set('new', { id: 'new' });
  assert.equal((await old).disposition, 'obsolete'); await Promise.all(h.receipts);
  assert.ok(h.frames.every(f => f.ids.includes('new')));
});

test('optional handoff callbacks reject nonfunction configuration', () => {
  for (const name of ['isSnapshotCurrent', 'onObsolete']) {
    assert.throws(() => handoffHarness({ factory: { [name]: false } }), TypeError);
  }
});

// ---- (measurement only): every NON-elided frame's receipt carries `elision`, the first ----
// ---- matching reason it was not elided. These pin the cause vocabulary and nothing else.
function syncSerializer() {
  const sent = [];
  const serializer = createBroadcastPayloadSerializer({
    offthreadRead: async ({ payload, onSuccess }) => onSuccess(opResult(payload)),
    createBreaker: _wp4Breaker,
    runSyncProbed: () => { throw new Error('the synchronous harness must never touch main'); },
    wsSend: (_client, payload) => { sent.push(JSON.parse(payload)); return ADMISSION_RESULTS.SENT; },
  });
  return { serializer, sent };
}

test('elision cause `fresh` — a fresh inventory can never elide', async () => {
  const { serializer } = syncSerializer();
  const receipt = await serializer.broadcast(elisionEnvelope(), clientsOf(), inventoryOptions('a', true));
  assert.equal(receipt.disposition, 'delivered');
  assert.equal(receipt.elision, 'fresh');
});

test('elision cause `disabled` — elision off, or a non-array session source', async () => {
  const { serializer } = syncSerializer();
  const noElide = await serializer.broadcast(elisionEnvelope(), clientsOf(),
    { fresh: false, elideNoop: false, sourceSessions: [{ _lightPayloadMemo: { key: 'a' } }], isMemoBypass: () => false });
  assert.equal(noElide.elision, 'disabled');
  const nonArray = await serializer.broadcast(elisionEnvelope(), clientsOf(),
    { fresh: false, elideNoop: true, sourceSessions: 'not-an-array', isMemoBypass: () => false });
  assert.equal(nonArray.elision, 'disabled');
});

test('elision cause `no-row-signature` — a bypass row with no usable part', async () => {
  const { serializer } = syncSerializer();
  const receipt = await serializer.broadcast(mixedEnvelope(), clientsOf(), mixedInventoryOptions());
  assert.equal(receipt.disposition, 'delivered');
  assert.equal(receipt.elision, 'no-row-signature');
});

test('elision cause `no-baseline` — nothing delivered yet, and an elided frame has no field', async () => {
  const { serializer } = syncSerializer();
  const envelope = elisionEnvelope();
  const first = await serializer.broadcast(envelope, clientsOf(), inventoryOptions('a'));
  assert.equal(first.disposition, 'delivered');
  assert.equal(first.elision, 'no-baseline');
  const elided = await serializer.broadcast(envelope, clientsOf(), inventoryOptions('a'));
  assert.equal(elided.disposition, 'elided');
  assert.equal('elision' in elided, false, 'an elided receipt carries no elision field');
});

test('elision cause `no-baseline` after an undelivered first frame', async () => {
  const h = broadcastHarness();
  const envelope = elisionEnvelope();
  const clients = clientsOf();
  h.admit(ADMISSION_RESULTS.DROPPED_BACKPRESSURE);
  assert.equal((await h.serializer.broadcast(envelope, clients, inventoryOptions('a'))).disposition, 'undelivered');
  h.admit(ADMISSION_RESULTS.SENT);
  const second = await h.serializer.broadcast(envelope, clients, inventoryOptions('a'));
  assert.equal(second.disposition, 'delivered');
  assert.equal(second.elision, 'no-baseline', 'an undelivered frame leaves no baseline signature');
});

test('elision cause `in-flight` — same signature as the baseline, but a frame is active', async () => {
  const held = [];
  let hold = false;
  const serializer = createBroadcastPayloadSerializer({
    offthreadRead: ({ payload, onSuccess }) => (hold
      ? new Promise(resolve => held.push({ onSuccess, payload, resolve }))
      : Promise.resolve(onSuccess(opResult(payload)))),
    createBreaker: _wp4Breaker,
    runSyncProbed: () => { throw new Error('the synchronous harness must never touch main'); },
    wsSend: () => ADMISSION_RESULTS.SENT,
  });
  const envelope = elisionEnvelope();
  const clients = clientsOf();
  assert.equal((await serializer.broadcast(envelope, clients, inventoryOptions('a'))).disposition, 'delivered');
  hold = true;
  const heldActive = serializer.broadcast(envelope, clients, inventoryOptions('b'));
  const inFlight = serializer.broadcast(envelope, clients, inventoryOptions('a'));
  assert.equal(serializer.getStatus().active, 1);
  hold = false;
  held[0].resolve(held[0].onSuccess(opResult(held[0].payload)));
  assert.equal((await heldActive).disposition, 'delivered');
  const receipt = await inFlight;
  assert.equal(receipt.disposition, 'delivered');
  assert.equal(receipt.elision, 'in-flight');
});

test('elision cause `count` — the row count moved', async () => {
  const { serializer } = syncSerializer();
  const clients = clientsOf();
  const one = { fresh: false, elideNoop: true, sourceSessions: [{ _lightPayloadMemo: { key: 'a' } }], isMemoBypass: () => false };
  const two = { fresh: false, elideNoop: true,
    sourceSessions: [{ _lightPayloadMemo: { key: 'a' } }, { _lightPayloadMemo: { key: 'b' } }], isMemoBypass: () => false };
  assert.equal((await serializer.broadcast(elisionEnvelope(), clients, one)).disposition, 'delivered');
  const receipt = await serializer.broadcast({ type: 'sessions', restoring: false, sessions: [{ id: 'a' }, { id: 'b' }] }, clients, two);
  assert.equal(receipt.elision, 'count');
});

test('elision cause `extra` — only the envelope extra signature moved', async () => {
  const { serializer } = syncSerializer();
  const clients = clientsOf();
  const envelope = elisionEnvelope();
  const withExtra = (extraSignature) => ({ ...inventoryOptions('a'), extraSignature });
  assert.equal((await serializer.broadcast(envelope, clients, withExtra('box:v1'))).disposition, 'delivered');
  const receipt = await serializer.broadcast(envelope, clients, withExtra('box:v2'));
  assert.equal(receipt.elision, 'extra');
});

test('elision cause `rows-memo` — only a memo (non-bypass) row moved', async () => {
  const { serializer } = syncSerializer();
  const clients = clientsOf();
  const envelope = mixedEnvelope();
  assert.equal((await serializer.broadcast(envelope, clients, mixedOptions({ memoKey: 'm:1', bypass: 'w:1' }))).disposition, 'delivered');
  const receipt = await serializer.broadcast(envelope, clients, mixedOptions({ memoKey: 'm:2', bypass: 'w:1' }));
  assert.equal(receipt.elision, 'rows-memo');
});

test('elision cause `rows-bypass` — only a bypass row moved', async () => {
  const { serializer } = syncSerializer();
  const clients = clientsOf();
  const envelope = mixedEnvelope();
  assert.equal((await serializer.broadcast(envelope, clients, mixedOptions({ memoKey: 'm:1', bypass: 'w:1' }))).disposition, 'delivered');
  const receipt = await serializer.broadcast(envelope, clients, mixedOptions({ memoKey: 'm:1', bypass: 'w:2' }));
  assert.equal(receipt.elision, 'rows-bypass');
});

test('elision cause `rows-both` — a memo row and a bypass row both moved', async () => {
  const { serializer } = syncSerializer();
  const clients = clientsOf();
  const envelope = mixedEnvelope();
  assert.equal((await serializer.broadcast(envelope, clients, mixedOptions({ memoKey: 'm:1', bypass: 'w:1' }))).disposition, 'delivered');
  const receipt = await serializer.broadcast(envelope, clients, mixedOptions({ memoKey: 'm:2', bypass: 'w:2' }));
  assert.equal(receipt.elision, 'rows-both');
});

// =============================================================================================
// The PEER CATALOG STREAM: the owner-local projection, the client
// classification, and the REAL `_finishBroadcast` partition (browser = merged rows, peer = owner-local
// rows only, filtered BEFORE anything is serialized).
// =============================================================================================
const { createPeerCatalogStream } = require('../lib/peer-catalog-stream');
const { sessionIdsMissingFromSnapshot } = require('../lib/session-payload-slice');

const OWN_INSTANCE = 'hub-1';
const FOREIGN_INSTANCE = 'box-2';

function fakeIdentity(lineage = []) {
  return { instanceId: OWN_INSTANCE, lineage: new Set([`${OWN_INSTANCE}-old`, ...lineage]) };
}

function makeStream({ identity = fakeIdentity(), projections = new Map(), withheld = [] } = {}) {
  return createPeerCatalogStream({
    getInstanceIdentity: () => identity,
    isSameOwnerLineage: (candidate, current) => candidate === current || identity.lineage.has(candidate),
    getOwnershipProjection: (id) => projections.get(id) || null,
    randomToken: () => 'epoch-abc123',
    onWithheld: (info) => withheld.push(info),
  });
}

const localProjection = (owner = OWN_INSTANCE) => new Map([['own-1', { ownerInstanceId: owner }]]);
const foreignRow = (i) => ({ id: `foreign-${i}`, title: `Foreign ${i}`, machine: FOREIGN_INSTANCE, currentOwnerInstanceId: FOREIGN_INSTANCE });
const ownRow = () => ({ id: 'own-1', title: 'Own session' });
const ownSession = (key = 'own-1:k') => ({ id: 'own-1', _lightPayloadMemo: { key } });

test('advisory peerLink and a trusted auth peer both classify as peers; a browser never does', () => {
  const stream = makeStream();
  assert.equal(stream.isPeer({}), false, 'a browser declares neither signal');
  assert.equal(stream.isPeer({ auth: { peerInstanceId: '' } }), false, 'an empty auth peer id is not a peer');
  assert.equal(stream.isPeer({ peerLink: 'control' }), true, 'the advisory control header is sufficient');
  assert.equal(stream.isPeer({ peerLink: 'viewer' }), true);
  assert.equal(stream.isPeer({ auth: { peerInstanceId: FOREIGN_INSTANCE } }), true,
    'an UNTAGGED authenticated peer is a peer — it must never be handed the merged browser rows');
  assert.equal(stream.isPeer({ auth: { peer_instance_id: FOREIGN_INSTANCE } }), true, 'the snake_case alias reads too');
  assert.equal(stream.isPeer({ peerLink: 'nonsense' }), false, 'an unknown header value claims nothing');

  // A viewer opts out of the catalog fan-out; a control peer (or an untagged authenticated peer) is in it.
  assert.equal(stream.isPeerCatalogClient({ peerLink: 'viewer' }), false);
  assert.equal(stream.isPeerCatalogClient({ peerLink: 'control' }), true);
  assert.equal(stream.isPeerCatalogClient({ auth: { peerInstanceId: FOREIGN_INSTANCE } }), true);
  assert.equal(stream.isPeerCatalogClient({}), false);
});

test('the owner-local predicate is fail-CLOSED — identity, owner and lineage faults all withhold', () => {
  const stream = makeStream({ projections: localProjection() });
  assert.equal(stream.isOwnerLocalRow({ id: 'a', currentOwnerInstanceId: OWN_INSTANCE }), true, 'own alias');
  assert.equal(stream.isOwnerLocalRow({ id: 'a', ownerInstanceId: `${OWN_INSTANCE}-old` }), true, 'a lineage-linked re-mint is local');
  assert.equal(stream.isOwnerLocalRow(foreignRow(1)), false, 'a foreign owner is withheld');
  assert.equal(stream.isOwnerLocalRow({ id: 'own-1' }), true, 'no alias → the cached ownership projection decides');
  assert.equal(stream.isOwnerLocalRow({ id: 'unknown-9' }), false, 'no alias and no projection → withheld');
  assert.equal(stream.isOwnerLocalRow({ ...ownRow(), id: 'own-2' }), false, 'the projection is keyed by id, not assumed');
  assert.equal(stream.isOwnerLocalRow(null), false);

  const noIdentity = makeStream({ identity: null, projections: localProjection() });
  assert.equal(noIdentity.isOwnerLocalRow(ownRow()), false, 'unknown identity withholds every row');
  assert.equal(noIdentity.envelopeFields(), null, 'and nothing may be exported at all');
  assert.equal(noIdentity.currentOwnerId(), '');

  const throwingIdentity = createPeerCatalogStream({
    getInstanceIdentity: () => { throw new Error('identity down'); },
    isSameOwnerLineage: () => true, getOwnershipProjection: () => null, randomToken: () => 'e1',
  });
  assert.equal(throwingIdentity.isOwnerLocalRow(ownRow()), false, 'a throwing identity peer withholds (never throws)');

  const throwingLineage = createPeerCatalogStream({
    getInstanceIdentity: () => fakeIdentity(),
    isSameOwnerLineage: () => { throw new Error('lineage down'); },
    getOwnershipProjection: () => null, randomToken: () => 'e2',
  });
  assert.equal(throwingLineage.isOwnerLocalRow({ id: 'a', currentOwnerInstanceId: FOREIGN_INSTANCE }), false,
    'a throwing lineage peer withholds a non-exact owner');

  const throwingProjection = createPeerCatalogStream({
    getInstanceIdentity: () => fakeIdentity(),
    isSameOwnerLineage: () => false,
    getOwnershipProjection: () => { throw new Error('projection down'); },
    randomToken: () => 'e3',
  });
  assert.equal(throwingProjection.isOwnerLocalRow(ownRow()), false, 'a throwing projection peer withholds');
});

test('ownerLocalRows reports counts only, and the epoch is a bounded opaque token fixed per stream', () => {
  const withheld = [];
  const stream = makeStream({ projections: localProjection(), withheld });
  const result = stream.ownerLocalRows([ownRow(), foreignRow(1), foreignRow(2)]);
  assert.deepEqual(result.rows, [ownRow()], 'only the owner-local row survives');
  assert.equal(result.withheld, 2);
  assert.deepEqual(withheld, [{ withheld: 2, kept: 1, foreign: 2, unproven: 0, rescued: 0, reasons: { noIdentity: 0, nullEvidence: 0, noProof: 0 } }],
    'diagnostics carry counts, never a row');
  assert.equal(stream.getStats().onWithheldFailures, 0, 'a healthy diagnostics callback accounts no failure');

  // A THROWING diagnostics sink is ACCOUNTED, never fatal and never silently swallowed: the local
  // rows are untouched and the failure shows up as a count on the existing getStats() copy.
  const failing = makeStream({
    projections: localProjection(),
    withheld: { push() { throw new Error('diagnostics sink down'); } },
  });
  const survived = failing.ownerLocalRows([ownRow(), foreignRow(1)]);
  assert.deepEqual(survived.rows, [ownRow()], 'a throwing diagnostics callback never drops a local row');
  assert.equal(survived.withheld, 1);
  assert.equal(failing.getStats().onWithheldFailures, 1, 'the failed diagnostic is counted, not swallowed');
  failing.ownerLocalRows([foreignRow(2)]);
  assert.equal(failing.getStats().onWithheldFailures, 2, 'and the counter keeps counting');
  for (const value of Object.values(failing.getStats())) {
    assert.equal(typeof value, 'number', 'stats are numbers only — never an error text, a row or an id');
  }
  assert.equal(stream.catalogEpoch, 'epoch-abc123');
  assert.match(stream.catalogEpoch, /^[a-z0-9-]{1,32}$/, 'the epoch is an opaque bounded token');
  assert.deepEqual(stream.envelopeFields(), { catalogOwnerInstanceId: OWN_INSTANCE, catalogEpoch: 'epoch-abc123' });
  // A default (process-random) epoch is bounded too, and two streams never share one.
  const a = createPeerCatalogStream({ getInstanceIdentity: () => fakeIdentity(), isSameOwnerLineage: () => false, getOwnershipProjection: () => null });
  const b = createPeerCatalogStream({ getInstanceIdentity: () => fakeIdentity(), isSameOwnerLineage: () => false, getOwnershipProjection: () => null });
  for (const streamed of [a, b]) assert.match(streamed.catalogEpoch, /^[a-z0-9-]{1,32}$/);
  assert.notEqual(a.catalogEpoch, b.catalogEpoch);
});

test('remote-catalog partial frame: a peer `complete` rides the full payload, the sliced fallback AND the delta', async () => {
  for (const complete of [false, true]) {
    const env = {
      type: 'sessions', restoring: false, sessions: [{ id: 'a', title: 'A' }],
      catalogOwnerInstanceId: OWN_INSTANCE, catalogEpoch: 'epoch-abc123', complete, listSeq: 2,
    };
    const full = serializeSessionListEnvelope(env);
    assert.equal(JSON.parse(full).complete, complete, 'the box says whether it withheld unproven rows');
    assert.equal(await serializeSessionListSliced(env, { yieldEvery: 64 }), full, 'the on-main fallback matches byte for byte');
    const built = buildListPayloads(env, { listSeq: 1, rowHashes: [['a', 'old']] });
    assert.equal(JSON.parse(built.delta).complete, complete, 'and every delta carries it, so the hub reads the latest frame');
  }
  assert.ok(!serializeSessionListEnvelope({ type: 'sessions', restoring: false, sessions: [] }).includes('complete'),
    'a browser envelope (no field) keeps its exact bytes');
});

test('the two peer envelope fields ride the full payload AND the delta, and a browser envelope keeps its exact bytes', async () => {
  const peerEnvelope = {
    type: 'sessions', restoring: false, sessions: [{ id: 'a', title: 'A' }],
    catalogOwnerInstanceId: OWN_INSTANCE, catalogEpoch: 'epoch-abc123', listSeq: 2, // the producer's own key order: `listSeq` is appended LAST
  };
  const full = serializeSessionListEnvelope(peerEnvelope);
  assert.ok(full.includes('"catalogOwnerInstanceId":"hub-1"'), 'the provider identity is on the full payload');
  assert.ok(full.includes('"catalogEpoch":"epoch-abc123"'), 'and so is the epoch');
  const built = buildListPayloads(peerEnvelope, { listSeq: 1, rowHashes: [['a', 'old']] });
  assert.ok(built.delta.includes('"catalogOwnerInstanceId":"hub-1"'), 'and on the delta');
  assert.ok(built.delta.includes('"catalogEpoch":"epoch-abc123"'));
  // The on-main sliced fallback carries the same identity bytes as the off-main worker path.
  assert.equal(await serializeSessionListSliced(peerEnvelope, { yieldEvery: 64 }), full);

  // Byte identity for everything that is not a peer stream: no field, no byte.
  assert.equal(serializeSessionListEnvelope({ type: 'sessions', restoring: false, sessions: [] }),
    '{"type":"sessions","restoring":false,"sessions":[]}');
  const browserDelta = buildListPayloads({ type: 'sessions', restoring: false, sessions: [{ id: 'a', title: 'A' }], listSeq: 2 },
    { listSeq: 1, rowHashes: [] }).delta;
  assert.ok(!browserDelta.includes('catalogOwnerInstanceId') && !browserDelta.includes('catalogEpoch'),
    'a browser delta carries neither field');
});

// ---------------------------------------------------------------------------------------------
// The REAL `_finishBroadcast` partition, through the same source-slice sandbox the browser
// wiring already uses.
// ---------------------------------------------------------------------------------------------
function recordingSerializer(record) {
  return createBroadcastPayloadSerializer({
    offthreadRead: async ({ payload, onSuccess }) => onSuccess({
      __resultBuffer: encodeResult(buildListPayloads(payload.envelope, payload.base)),
    }),
    createBreaker: _wp4Breaker,
    runSyncProbed: () => { throw new Error('the fan-out path must never touch main'); },
    wsSend: (client, payload) => { record.push({ client, raw: payload }); return ADMISSION_RESULTS.SENT; },
  });
}

function peerSandbox({ foreign = [], projections = localProjection(), identity, live, peerClient, clients } = {}) {
  const browserSent = [];
  const peerSent = [];
  const peerReceipts = [];
  const stream = makeStream({ identity, projections });
  const browserSerializer = recordingSerializer(browserSent);
  const peerSerializer = recordingSerializer(peerSent);
  const browserSocket = { readyState: 1 };
  const peerSocket = peerClient || { readyState: 1, peerLink: 'control' };
  const liveSessions = live || [ownSession()];
  const sandbox = serverBroadcastSandbox(browserSerializer, {
    _peerCatalogStream: stream,
    _peerCatalogPayload: {
      broadcast: (...args) => { const result = peerSerializer.broadcast(...args); peerReceipts.push(result); return result; },
      retryRetained: (...args) => { const result = peerSerializer.retryRetained(...args); return result; },
      reset: () => peerSerializer.reset(),
      getListSeq: () => peerSerializer.getListSeq(),
    },
    remoteMachineCatalog: {
      mergeSessionRows: (rows) => rows.concat(foreign),
      lastMergeSignature: () => 'merge-sig',
      hasEnabledMachines: () => foreign.length > 0,
      catalogPendingCount: () => 0,
    },
    // The peer serializer declares init/12's snapshot guard: the OWNER-LOCAL live rows, never the
    // merged list — a foreign mirror row appearing or disappearing must not obsolete a peer frame.
    pactiveSession: { _listableSessions: () => liveSessions },
    sessionIdsMissingFromSnapshot,
    wss: { clients: new Set(clients || [browserSocket, peerSocket]) },
  });
  const framesFor = (record, client) => record.filter((entry) => entry.client === client).map((entry) => JSON.parse(entry.raw));
  return { ...sandbox, browserSent, peerSent, peerReceipts, browserSocket, peerSocket, stream, peerSerializer, framesFor };
}

test('the browser socket gets the merged rows; the peer socket gets owner-local rows only', async () => {
  const h = peerSandbox({ foreign: [foreignRow(1), foreignRow(2)] });
  h.context._finishBroadcast([ownSession()], [ownRow()], false, 'test');
  await h.receipts[0];

  const browserFrames = h.framesFor(h.browserSent, h.browserSocket);
  assert.equal(browserFrames.length, 1, 'the browser was handed exactly one frame');
  assert.deepEqual(browserFrames[0].sessions.map((row) => row.id), ['own-1', 'foreign-1', 'foreign-2'],
    'the browser still gets the merged catalog, byte-shape unchanged');
  assert.equal(browserFrames[0].catalogOwnerInstanceId, undefined, 'a browser frame carries no peer identity');

  const peerFrames = h.framesFor(h.peerSent, h.peerSocket);
  assert.equal(peerFrames.length, 1, 'the peer was handed exactly one frame');
  assert.deepEqual(peerFrames[0].sessions.map((row) => row.id), ['own-1'], 'ONLY the owner-local row crosses the edge');
  assert.equal(peerFrames[0].catalogOwnerInstanceId, OWN_INSTANCE);
  assert.equal(peerFrames[0].catalogEpoch, 'epoch-abc123');
  assert.equal(peerFrames[0].machinesPending, undefined, 'fleet-wide metadata never rides the peer stream');
});

test('a foreign row is dropped BEFORE the encoder — its toJSON is never invoked', async () => {
  let touched = 0;
  const poisoned = { id: 'foreign-9', title: 'Poison', machine: FOREIGN_INSTANCE, currentOwnerInstanceId: FOREIGN_INSTANCE,
    toJSON() { touched += 1; return { id: 'foreign-9' }; } };
  // Peer recipient ONLY: a browser recipient would (correctly) serialize the merged row.
  const h = peerSandbox({ foreign: [poisoned], clients: [{ readyState: 1, peerLink: 'control' }] });
  let threw = null;
  try {
    h.context._finishBroadcast([ownSession()], [ownRow()], false, 'test');
    await h.peerReceipts[0];
  } catch (error) { threw = error; }
  assert.equal(threw, null, 'no foreign row can break the peer fan-out');
  assert.equal(touched, 0, 'the withheld row was never serialized');
  const peerFrames = h.peerSent.map((entry) => JSON.parse(entry.raw));
  assert.deepEqual(peerFrames[0].sessions.map((row) => row.id), ['own-1']);
  assert.equal(h.browserSent.length, 0, 'no browser recipient ⇒ the merged payload was never built or sent');
});

test('a fresh browser heartbeat re-sends, while an unchanged peer frame elides', async () => {
  const h = peerSandbox({ foreign: [foreignRow(1)] });
  const arr = [ownSession('own-1:k1')];
  h.context._finishBroadcast(arr, [ownRow()], false, 'debounce');
  await h.receipts[0];
  h.context._finishBroadcast(arr, [ownRow()], true, 'immediate');
  await h.receipts[1];
  await h.peerReceipts[0];

  assert.equal(h.browserSent.length, 2, 'a fresh browser heartbeat always sends');
  assert.equal(h.peerSent.length, 1, 'the peer stream elides the unchanged owner-local frame');
  // A MOVED owner-local fact defeats the peer elision.
  h.context._finishBroadcast([ownSession('own-1:k2')], [{ id: 'own-1', title: 'Renamed' }], false, 'debounce');
  await h.receipts[2];
  await h.peerReceipts[1];
  assert.equal(h.peerSent.length, 2, 'a moved owner-local row is sent');
  assert.deepEqual(JSON.parse(h.peerSent[1].raw).sessions, [{ id: 'own-1', title: 'Renamed' }]);
});

test('the retained retry is partitioned — browser pending to browsers, peer pending to peers', async () => {
  const h = peerSandbox({ foreign: [foreignRow(1)] });
  h.context._finishBroadcast([ownSession()], [ownRow()], false, 'test');
  await h.receipts[0];
  await h.peerReceipts[0];
  // Both streams now have their own retained inventory; the heartbeat boundary retries each to its own set.
  h.context._runLiveStatusHeartbeat();
  await Promise.resolve();
  assert.equal(h.retryCalls.length, 1, 'the browser stream retries once');
  assert.deepEqual([...h.retryCalls[0]], [h.browserSocket], 'and only to the browser client');
  const buckets = h.context._partitionSessionClients();
  assert.deepEqual([...buckets.browser], [h.browserSocket]);
  assert.deepEqual([...buckets.peer], [h.peerSocket]);
  // A viewer peer is in NEITHER bucket: it opts out of the catalog fan-out entirely.
  h.context.wss.clients = new Set([h.browserSocket, h.peerSocket, { readyState: 1, peerLink: 'viewer' }]);
  const split = h.context._partitionSessionClients();
  assert.deepEqual([...split.browser], [h.browserSocket]);
  assert.deepEqual([...split.peer], [h.peerSocket]);
});

test('a foreign mirror change never makes an owner-local peer frame obsolete', async () => {
  const live = [ownSession()];
  const h = peerSandbox({ foreign: [], live });
  // The serializer's own guard (init/12's expression) reads the owner-local rows, not `merged`.
  const guard = (snapshot) => sessionIdsMissingFromSnapshot(snapshot, h.stream.ownerLocalRows(live).rows).length === 0;
  const envelope = { type: 'sessions', restoring: false, sessions: [ownRow()] };
  const clients = [{ readyState: 1 }];
  assert.equal((await h.peerSerializer.broadcast(envelope, clients, { fresh: false, elideNoop: false })).disposition, 'delivered');
  live.push(foreignRow(7)); // a mirror row appears on this hub; the owner-local set is unchanged
  assert.equal(guard([{ id: 'own-1' }]), true, 'the owner-local snapshot is still current');
  assert.equal((await h.peerSerializer.broadcast({ ...envelope }, clients, { fresh: true, elideNoop: false })).disposition, 'delivered',
    'and the frame is delivered rather than reported obsolete');
});

test('one owner-local row plus N foreign rows — per-edge bytes are constant and the fleet sum is linear', async () => {
  const perEdge = [];
  for (const n of [1, 2, 3, 10, 100]) {
    const foreign = Array.from({ length: n }, (_, i) => foreignRow(i));
    const h = peerSandbox({ foreign });
    h.context._finishBroadcast([ownSession()], [ownRow()], false, 'test');
    await h.receipts[0];
    await h.peerReceipts[0];
    const peerFrames = h.peerSent.map((entry) => entry.raw);
    assert.equal(peerFrames.length, 1, `N=${n}: the peer gets one frame`);
    assert.ok(!peerFrames[0].includes('foreign-'), `N=${n}: no foreign id crosses the edge`);
    perEdge.push(peerFrames[0].length);
  }
  assert.equal(new Set(perEdge).size, 1, `per-edge bytes must not move with N (got ${perEdge.join(',')})`);
  const constant = perEdge[0];
  // ≤ 2(N−1) ambient edges. Measure a real N-peer fan-out: the whole fleet's peer
  // traffic is N × one constant frame, i.e. linear in N, and never grows with the mirrored fleet.
  const n = 10;
  const peers = Array.from({ length: n }, () => ({ readyState: 1, peerLink: 'control' }));
  const h = peerSandbox({ foreign: Array.from({ length: 100 }, (_, i) => foreignRow(i)), clients: peers });
  h.context._finishBroadcast([ownSession()], [ownRow()], false, 'test');
  await h.peerReceipts[0];
  const fleetBytes = h.peerSent.reduce((sum, entry) => sum + entry.raw.length, 0);
  assert.equal(h.peerSent.length, n, `${n} peers, ${n} frames`);
  assert.equal(fleetBytes, constant * n, `fleet bytes = per-edge constant × edges, independent of 100 mirrored rows`);
  assert.ok(fleetBytes <= constant * (2 * n), 'and within the 2N edge budget');
});
