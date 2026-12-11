'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { fork } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createBulkReadServiceClient,
  _workerErrorForTests: workerError,
} = require('../lib/bulk-read-service-client');

const { waitFor } = require('../../../tools/wait-for');
const WEDGE_CHILD = require.resolve('../tests/helpers/bulk-read-service-wedge-child');

function createWedgedFirstGeneration(options) {
  const children = [];
  const closed = [];
  const modules = [];
  const client = createBulkReadServiceClient({ ...options, forkFn(modulePath, args, childOptions) {
    const target = children.length === 0 ? WEDGE_CHILD : modulePath;
    const child = fork(target, args, childOptions);
    children.push(child);
    modules.push(target);
    // Join the actual close, including on startup failure; never fake a terminal event.
    closed.push(new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal }))));
    return child;
  } });
  return { client, children, closed, modules };
}

// Raw child requests below send `deadline: 0`: the bulk process forwards it unchanged
// (workers/bulk-read-service-process.js:176-180) and the worker arms no deadline for 0
// (workers/read-pool-worker.js:3083, checked only when > 0 at :1139,:1145,:3099), so expiry can
// never be the deciding event where the deadline is not the subject.

// Ends on the message or on the child's exit (its terminal event); the file timeout is the hang guard.
function waitForChildMessage(child, predicate) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      child.off('message', onMessage);
      child.off('exit', onExit);
    };
    const onMessage = (message) => {
      if (!predicate(message)) return;
      cleanup();
      resolve(message);
    };
    const onExit = (code, signal) => {
      cleanup();
      reject(new Error(`bulk child exited (code=${code} signal=${signal}) before the expected message`));
    };
    child.on('message', onMessage);
    child.once('exit', onExit);
  });
}

async function waitForFile(filePath) {
  await waitFor(() => fs.existsSync(filePath), { label: `worker marker ${filePath}` });
  assert.equal(fs.existsSync(filePath), true, `expected worker marker ${filePath}`);
}

// Real-child teardown: ask for a clean shutdown and wait for the exit event itself.
async function stopForkedChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  if (child.connected) child.send({ type: 'shutdown' });
  else child.kill('SIGTERM');
  await exited;
}

test('bulk transport preserves a serialized secondary cleanup failure', () => {
  const error = workerError({
    message: 'candidate operation failed',
    code: 'EIO',
    cleanupError: {
      message: 'secondary cleanup failed (EACCES)',
      code: 'EACCES',
    },
  }, 'buildSessionAnalysisCandidates');
  assert.equal(error.code, 'EIO');
  assert.equal(error.cleanupError?.code, 'EACCES');
  assert.equal(error.cleanupError?.message, 'secondary cleanup failed (EACCES)');
});

class FakeBulkChild extends EventEmitter {
  constructor(pid) {
    super();
    this.pid = pid;
    this.connected = true;
  }

  send() {}

  kill(signal) {
    this.connected = false;
    queueMicrotask(() => this.emit('exit', null, signal));
  }
}

class StubbornBulkChild extends EventEmitter {
  constructor(pid) {
    super();
    this.pid = pid;
    this.connected = true;
    this.killSignals = [];
  }

  send() {}

  kill(signal) {
    this.killSignals.push(signal);
    return false;
  }
}

class DeadlineBulkChild extends FakeBulkChild {
  send(message) {
    if (message?.type !== 'request') return;
    queueMicrotask(() => this.emit('message', {
      type: 'response',
      requestId: message.requestId,
      error: {
        code: 'CTM_READ_POOL_REQUEST_EXPIRED',
        message: `Read-pool request expired: ${message.op}`,
      },
    }));
  }
}

class CapturingBulkChild extends FakeBulkChild {
  send(message) {
    if (message?.type !== 'request') return;
    this.lastRequest = { ...message, sentAt: Date.now() };
    queueMicrotask(() => this.emit('message', {
      type: 'response',
      requestId: message.requestId,
      result: { pong: true, ts: message.payload.ts },
    }));
  }
}

class CancellableBulkChild extends FakeBulkChild {
  constructor(pid) {
    super(pid);
    this.messages = [];
  }

  send(message) {
    this.messages.push(message);
  }
}

function trackingAbortSignal() {
  let listener = null;
  return {
    signal: {
      aborted: false,
      reason: undefined,
      addEventListener(type, fn) {
        if (type === 'abort') listener = fn;
      },
      removeEventListener(type, fn) {
        if (type === 'abort' && listener === fn) listener = null;
      },
    },
    abort(reason = 'cancelled') {
      this.signal.aborted = true;
      this.signal.reason = reason;
      listener?.();
    },
    listenerCount() { return listener ? 1 : 0; },
  };
}

test('bulk service runs operations in a separately measured child process', async () => {
  const client = createBulkReadServiceClient({ idleMs: 5000 });
  try {
    const result = await client.request('ping', { ts: 42 });
    assert.deepEqual(result, { pong: true, ts: 42 });
    const status = client.getStatus();
    assert.ok(status.pid > 0);
    assert.ok(status.memory.rss > 0);
    assert.equal(status.responseCount, 1);
    assert.equal(status.workerStatus?.errors?.total, 0);
  } finally {
    await client.close();
  }
});

test('bulk queue is bounded and a terminated wedge restarts on demand', async () => {
  const { client, children, closed, modules } = createWedgedFirstGeneration({ maxQueue: 1, idleMs: 5000 });
  try {
    // A stopped production child can answer during graceful termination after
    // SIGCONT. This real fixture instead never answers, even while runnable.
    await client.start();
    const received = Promise.allSettled([waitForChildMessage(children[0],
      message => message?.type === 'wedge-request-received')]);
    // request() admits synchronously (lib/bulk-read-service-client.js:176-191), so the second call
    // sees the first one's slot with no wait.
    const wedged = client.request('ping', { ts: 1 });
    const settled = Promise.allSettled([wedged]);
    assert.equal(client.getStatus().admitted, 1, 'the wedge holds the only queue slot');
    await assert.rejects(
      client.request('ping', { ts: 2 }),
      (error) => error?.code === 'QUEUE_FULL',
    );
    const [dispatch] = await received;
    if (dispatch.status === 'rejected') throw dispatch.reason;
    assert.equal(dispatch.value.op, 'ping');
    assert.equal(client.getStatus().pending, 1, 'the child received the deliberately unanswered read');
    assert.deepEqual(await client.terminate('test-wedge'), { terminated: true, reason: 'test-wedge' });
    await closed[0];
    const [outcome] = await settled;
    assert.equal(outcome.status, 'rejected');
    assert.match(outcome.reason.message, /terminated|exited|unavailable/);
    assert.equal(client.child, null);
    assert.deepEqual(await client.request('ping', { ts: 3 }), { pong: true, ts: 3 });
    assert.ok(client.getStatus().restartCount >= 2);
    assert.equal(modules[1], client.processPath, 'the demand restart uses the real production worker');
  } finally {
    await client.close();
    await Promise.all(closed);
  }
});

test('bulk queue admission is bounded by aggregate input bytes', async () => {
  const client = createBulkReadServiceClient({
    maxQueue: 8,
    maxQueueBytes: 1024,
    idleMs: 5000,
  });
  try {
    // Admission is synchronous in request() (:176-191): the first call holds 800 bytes before
    // the second call is made, with no wait in between.
    const first = client.request('ping', { ts: 1, sleepMs: 300 }, { inputBytes: 800 });
    await assert.rejects(
      client.request('ping', { ts: 2 }, { inputBytes: 300 }),
      (error) => error?.code === 'QUEUE_BYTES_FULL',
    );
    assert.equal((await first).ts, 1);
    assert.equal(client.getStatus().admittedBytes, 0);
    assert.equal(client.getStatus().queueByteRejects, 1);
  } finally {
    await client.close();
  }
});

test('bulk request deadline terminates a wedged process and the next request restarts it', async (t) => {
  // The request deadline is the subject. The parent's clock is fake, so the default deadline
  // (requestTimeoutMs 30 000, lib/bulk-read-service-client.js:83,217) fires only on tick(). The real
  // first child acknowledges dispatch but never answers; the next generation is production.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { client, children, closed, modules } = createWedgedFirstGeneration({ idleMs: 5000 });
  try {
    await client.start();
    const received = Promise.allSettled([waitForChildMessage(children[0],
      message => message?.type === 'wedge-request-received')]);
    const wedged = client.request('ping', { ts: 1 });
    const settled = Promise.allSettled([wedged]);
    const [dispatch] = await received;
    if (dispatch.status === 'rejected') throw dispatch.reason;
    assert.equal(dispatch.value.op, 'ping');
    assert.equal(client.getStatus().pending, 1, 'the child received the deliberately unanswered read');
    // Only the fake parent clock fires the deadline; no resume signal can introduce an answer.
    t.mock.timers.tick(30_000);
    const [outcome] = await settled;
    assert.equal(outcome.status, 'rejected');
    assert.equal(outcome.reason.code, 'CTM_BULK_TIMEOUT');
    await closed[0];
    const result = await client.request('ping', { ts: 2 });
    assert.equal(result.ts, 2);
    const status = client.getStatus();
    assert.ok(status.timeoutTerminations >= 1);
    assert.ok(status.restartCount >= 2);
    assert.equal(modules[1], client.processPath, 'the demand restart uses the real production worker');
  } finally {
    await client.close();
    await Promise.all(closed);
  }
});

test('child-first deadline expiry uses the bulk timeout contract and recycles the process', async () => {
  const child = new DeadlineBulkChild(505);
  const client = createBulkReadServiceClient({
    forkFn: () => child,
    idleMs: 5000,
  });
  try {
    const request = client.request('ping', { ts: 1 });
    child.emit('message', { type: 'ready' });
    await assert.rejects(request, (error) => error?.code === 'CTM_BULK_TIMEOUT');
    assert.equal(client.getStatus().timeoutTerminations, 1);
    assert.equal(client.getStatus().terminated, 1);
    assert.equal(client.child, null);
  } finally {
    await client.close();
  }
});

test('explicit bulk timeout preserves the remaining caller deadline below 100ms', async (t) => {
  // The 25 ms caller budget is the subject; with Date faked the dispatched budget is exact.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const child = new CapturingBulkChild(606);
  const client = createBulkReadServiceClient({
    forkFn: () => child,
    idleMs: 5000,
  });
  try {
    const request = client.request('ping', { ts: 7 }, { timeoutMs: 25 });
    child.emit('message', { type: 'ready' });
    assert.equal((await request).ts, 7);
    const dispatchedBudgetMs = child.lastRequest.deadline - child.lastRequest.sentAt;
    assert.equal(dispatchedBudgetMs, 25, `bulk child deadline was inflated to ${dispatchedBudgetMs}ms`);
  } finally {
    await client.close();
  }
});

test('bulk AbortSignal sends cooperative cancel and cleans pending admission/listeners', async () => {
  const child = new CancellableBulkChild(707);
  const client = createBulkReadServiceClient({
    forkFn: () => child,
    idleMs: 5000,
  });
  const tracked = trackingAbortSignal();
  try {
    const request = client.request('ping', { ts: 9 }, { signal: tracked.signal, inputBytes: 64 });
    child.emit('message', { type: 'ready' });
    await new Promise((resolve) => setImmediate(resolve));
    const dispatched = child.messages.find((message) => message.type === 'request');
    assert.ok(dispatched);
    assert.equal(tracked.listenerCount(), 1);

    tracked.abort(new Error('new input accepted'));
    await assert.rejects(request, (error) => error?.name === 'AbortError' && error?.code === 'ABORT_ERR');

    assert.ok(child.messages.some((message) => (
      message.type === 'cancel' && message.requestId === dispatched.requestId
    )));
    assert.equal(tracked.listenerCount(), 0);
    assert.equal(client.getStatus().pending, 0);
    assert.equal(client.getStatus().admitted, 0);
    assert.equal(client.getStatus().admittedBytes, 0);
  } finally {
    await client.close();
  }
});

test('already-aborted bulk request fails before admission or child startup', async () => {
  let forks = 0;
  const client = createBulkReadServiceClient({
    forkFn: () => { forks += 1; return new FakeBulkChild(808); },
  });
  const controller = new AbortController();
  controller.abort('superseded');
  try {
    await assert.rejects(
      client.request('ping', { ts: 1 }, { signal: controller.signal, inputBytes: 64 }),
      (error) => error?.name === 'AbortError' && error?.code === 'ABORT_ERR',
    );
    assert.equal(forks, 0);
    assert.equal(client.getStatus().admitted, 0);
    assert.equal(client.getStatus().admittedBytes, 0);
  } finally {
    await client.close();
  }
});

test('abort during bulk startup schedules the subsequently-ready unused child for idle exit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const child = new CancellableBulkChild(909);
  const client = createBulkReadServiceClient({
    forkFn: () => child,
    idleMs: 100,
  });
  const controller = new AbortController();
  try {
    const request = client.request('ping', { ts: 1 }, { signal: controller.signal, inputBytes: 64 });
    controller.abort('superseded while starting');
    await assert.rejects(request, (error) => error?.name === 'AbortError');
    assert.equal(client.getStatus().admitted, 0);
    child.emit('message', { type: 'ready' });
    // Fire the idle-exit timer (idleMs 100), then let the fake child's exit microtask settle.
    t.mock.timers.tick(100);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(client.child, null);
    assert.equal(client.getStatus().terminated, 1);
  } finally {
    await client.close();
  }
});

test('one startup waiter abort does not disrupt a surviving shared-start caller', async () => {
  const child = new CapturingBulkChild(910);
  const client = createBulkReadServiceClient({
    forkFn: () => child,
    idleMs: 5000,
  });
  const controller = new AbortController();
  try {
    const aborted = client.request('ping', { ts: 1 }, { signal: controller.signal });
    const surviving = client.request('ping', { ts: 2 });
    controller.abort('only the first caller is obsolete');
    await assert.rejects(aborted, (error) => error?.name === 'AbortError');
    child.emit('message', { type: 'ready' });
    assert.equal((await surviving).ts, 2);
    assert.equal(client.getStatus().responseCount, 1);
  } finally {
    await client.close();
  }
});

test('real bulk process cooperatively cancels a running request and remains reusable', async () => {
  const client = createBulkReadServiceClient({ idleMs: 5000 });
  const controller = new AbortController();
  try {
    // Ready first, so dispatch happens in microtasks and is observable after one macrotask turn
    // (no poll that could miss it). The ping checks liveness every 10 ms, so the 5 s cap
    // (workers/read-pool-worker.js:1167) costs nothing once cancelled.
    await client.start();
    const request = client.request('ping', { ts: 1, sleepMs: 5000 }, {
      signal: controller.signal,
      inputBytes: 64,
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(client.getStatus().pending, 1, 'real request reached the child process');
    controller.abort(new Error('new input'));
    // "settles promptly" is the mechanism claim, not a wall-clock budget —
    // the client's abort handler rejects synchronously off the AbortSignal event
    // (lib/bulk-read-service-client.js) rather than waiting on the child's 1s
    // sleepMs to finish naturally. `code === 'ABORT_ERR'` (vs. e.g. a timeout or
    // real-completion error) proves the rejection came from that synchronous
    // client-side path, and the immediate pending/admitted resets below prove no
    // residual wait was needed.
    await assert.rejects(request, (error) => error?.name === 'AbortError' && error?.code === 'ABORT_ERR');
    assert.equal(client.getStatus().pending, 0);
    assert.equal(client.getStatus().admitted, 0);
    assert.equal((await client.request('ping', { ts: 2 })).ts, 2);
  } finally {
    await client.close();
  }
});

test('real bulk child interrupts a synchronous traversal through its shared cancel view', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-bulk-sync-cancel-'));
  const startedPath = path.join(dir, 'started');
  const completedPath = path.join(dir, 'completed');
  const child = fork(path.join(__dirname, '..', 'workers', 'bulk-read-service-process.js'), [], {
    env: { ...process.env, CTM_READPOOL_TEST_HOOKS: '1' },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    serialization: 'advanced',
  });
  t.after(async () => {
    await stopForkedChild(child);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await waitForChildMessage(child, (message) => message?.type === 'ready');
  const response = waitForChildMessage(
    child,
    (message) => message?.type === 'response' && message.requestId === 'sync-traversal',
  );
  child.send({
    type: 'request',
    requestId: 'sync-traversal',
    op: 'statFiles',
    payload: {
      paths: [],
      testSyncTraversalSteps: 50_000_000,
      testSyncTraversalStartedPath: startedPath,
      testSyncTraversalCompletedPath: completedPath,
    },
    deadline: 0,
    priority: 'low',
    requestClass: 'batch',
    maxOutputBytes: 8 * 1024 * 1024,
  });
  await waitForFile(startedPath);
  child.send({ type: 'cancel', requestId: 'sync-traversal' });

  const cancelled = await response;
  assert.equal(cancelled.error?.code, 'CTM_READ_POOL_REQUEST_CANCELLED');
  assert.equal(fs.existsSync(completedPath), false, 'synchronous traversal stops before completion');

  const ping = waitForChildMessage(
    child,
    (message) => message?.type === 'response' && message.requestId === 'after-cancel',
  );
  child.send({
    type: 'request', requestId: 'after-cancel', op: 'ping', payload: { ts: 99 },
    deadline: 0, priority: 'high', requestClass: 'interactive',
    maxOutputBytes: 1024,
  });
  assert.equal((await ping).result?.ts, 99, 'worker remains reusable after cooperative cancellation');
});

test('late events from a retired bulk generation cannot clear its replacement', async () => {
  const children = [new FakeBulkChild(101), new FakeBulkChild(202)];
  const client = createBulkReadServiceClient({
    forkFn: () => children.shift(),
    idleMs: 5000,
  });
  try {
    const firstStart = client.start();
    client.child.emit('message', { type: 'ready' });
    await firstStart;
    const retired = client.child;
    await client.terminate('generation-test');

    const secondStart = client.start();
    client.child.emit('message', { type: 'ready' });
    await secondStart;
    retired.emit('message', { type: 'ready' });
    retired.emit('exit', 1, null);

    assert.equal(client.getStatus().pid, 202);
    assert.equal(client.getStatus().circuit, 'closed');
    assert.equal(client.child.pid, 202);
  } finally {
    await client.close();
  }
});

test('failed process termination quarantines bulk service until the old child exits', async () => {
  const stubborn = new StubbornBulkChild(303);
  const replacement = new FakeBulkChild(404);
  let forks = 0;
  const client = createBulkReadServiceClient({
    forkFn: () => {
      forks += 1;
      return forks === 1 ? stubborn : replacement;
    },
    terminateForceMs: 10,
    terminateFailureMs: 25,
    idleMs: 5000,
  });
  try {
    const firstStart = client.start();
    stubborn.emit('message', { type: 'ready' });
    await firstStart;

    assert.deepEqual(await client.terminate('stubborn-child'), {
      terminated: false,
      reason: 'stubborn-child',
    });
    await assert.rejects(
      client.start(),
      (error) => error?.code === 'CTM_BULK_TERMINATE_FAILED',
    );
    assert.equal(forks, 1);
    assert.deepEqual(stubborn.killSignals, ['SIGTERM', 'SIGKILL']);

    stubborn.connected = false;
    stubborn.emit('exit', null, 'SIGKILL');
    const secondStart = client.start();
    replacement.emit('message', { type: 'ready' });
    await secondStart;
    assert.equal(forks, 2);
    assert.equal(client.getStatus().pid, 404);
  } finally {
    await client.close();
  }
});

// ===========================================================================
// Immutable read-pool history bootstrap (append-only runtime contracts).
//
// `createBulkReadServiceClient({ historyReaderContext: { serverBootId: <lowercase uuid> } })`
// captures the caller's context ONCE at construction, keeps it across its own
// terminate/respawn generation, and reports it on every real `drain` result -- or `null`
// when no context was supplied. Caller mutation, lookalike instance properties and forged
// request fields never acquire authority. The capture is never coerced, traversed or made
// to throw. No new operation, API or test-only export is involved; the direct-child cases
// above are untouched.
//
// NOTE: this is the future interface. Until the production bootstrap lands these cases are
// expected RED; they assert the contract, not today's behavior.
// ===========================================================================

function newSyntheticServerBootIdForTest() {
  return require('node:crypto').randomUUID();
}

// Caller-owned forged payload: every field a buggy implementation could mistake for authority.
function forgedHistoryReaderPayloadForTest(forgedBootId) {
  return {
    serverBootId: forgedBootId,
    historyReaderContext: { serverBootId: forgedBootId },
    requestedHistoryViewProof: { serverBootId: forgedBootId, view: 'forged' },
  };
}

function assertSingleFieldHistoryReaderContextForTest(value, expectedBootId, label) {
  assert.ok(value && typeof value === 'object', `${label}: expected a captured context object`);
  assert.equal(value.serverBootId, expectedBootId, `${label}: retained the constructor UUID`);
  assert.deepEqual(Object.keys(value), ['serverBootId'], `${label}: exactly one field`);
}

// Install a lookalike `historyReaderContext` on the client instance. A property that happens
// to be read-only cannot be made to hold authority either, so a refused write is not a
// failure -- what matters is the value the next drain reports.
function setHistoryReaderContextLookalikeForTest(target, bootId) {
  try { target.historyReaderContext = { serverBootId: bootId }; } catch { /* expected: a read-only lookalike cannot hold authority either */ }
}

// Close every owned bulk client independently and aggregate the failures: one rejecting close
// must never abandon the resources after it.
async function closeAllOwnedForTest(resources) {
  const settled = await Promise.allSettled(resources.filter(Boolean).map((resource) => resource.close()));
  const failures = settled.filter((entry) => entry.status === 'rejected').map((entry) => entry.reason);
  if (failures.length > 0) throw new AggregateError(failures, 'owned bulk client history bootstrap cleanup failed');
}

// Fork the real bulk read service process directly over the existing message protocol. The
// exit promise is registered synchronously (before any send/await), so cleanup can always
// observe a real exit without racing it.
function forkBulkServiceProcessForTest(extraArgv = []) {
  const child = fork(path.join(__dirname, '..', 'workers', 'bulk-read-service-process.js'), extraArgv, {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    serialization: 'advanced',
  });
  return {
    child,
    exited: new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal }))),
  };
}

// Gracefully shut every directly forked child down independently and aggregate the failures:
// a still-live child is asked to exit over the existing protocol, then its fork-time exit
// promise is awaited. A fixture child is never killed merely because an assertion failed, and
// no timer, signal escalation or extra timeout is added -- the canonical file budget owns hangs.
async function shutdownAllForkedForTest(entries) {
  const settled = await Promise.allSettled(entries.filter(Boolean).map(async ({ child, exited }) => {
    if (child.connected && child.exitCode === null && child.signalCode === null) child.send({ type: 'shutdown' });
    return await exited;
  }));
  const failures = settled.filter((entry) => entry.status === 'rejected').map((entry) => entry.reason);
  if (failures.length > 0) throw new AggregateError(failures, 'forked bulk child shutdown failed');
}

// Invalid-context table: none of these may be coerced, traversed, or granted authority.
function makeCaptureNegativeHistoryReaderContextVariantsForTest(validBootId) {
  const probes = { accessorGets: 0, setterSets: 0 };
  const getterContext = {};
  Object.defineProperty(getterContext, 'serverBootId', {
    enumerable: true,
    configurable: true,
    get() { probes.accessorGets += 1; return validBootId; },
  });
  const setterOnlyContext = {};
  Object.defineProperty(setterOnlyContext, 'serverBootId', {
    enumerable: true,
    configurable: true,
    set() { probes.setterSets += 1; },
  });
  return {
    probes,
    variants: [
      { name: 'non-uuid string', value: 'not-a-uuid' },
      { name: 'empty string', value: '' },
      { name: 'non-string value', value: 42 },
      { name: 'array wrapping a valid uuid', value: [validBootId] },
      { name: 'inherited-only field', value: Object.create({ serverBootId: validBootId }) },
      { name: 'getter accessor', value: getterContext },
      { name: 'setter-only accessor', value: setterOnlyContext },
      { name: 'metadata-only object', value: { label: 'reader', server_boot_id: validBootId } },
    ],
  };
}

test('a standalone bulk client captures its history context once and keeps it across a real child restart, caller mutation, and forged payloads', async (t) => {
  const originalBootId = newSyntheticServerBootIdForTest();
  const lookalikeBootId = newSyntheticServerBootIdForTest();
  const nestedContext = { serverBootId: originalBootId };
  const options = { idleMs: 30000, historyReaderContext: nestedContext };
  const client = createBulkReadServiceClient(options);
  t.after(async () => { await client.close(); });

  // Caller mutation after construction and BEFORE the first request (the client forks lazily):
  // the capture point under test is the constructor, so a lazy capture at first request would
  // be poisoned here.
  nestedContext.serverBootId = lookalikeBootId;
  options.historyReaderContext = { serverBootId: lookalikeBootId };
  setHistoryReaderContextLookalikeForTest(client, lookalikeBootId);

  const first = await client.request('drain', forgedHistoryReaderPayloadForTest(lookalikeBootId));
  const firstPid = client.getStatus().pid;
  assert.ok(firstPid > 0, 'the real bulk child process ran the drain');
  assertSingleFieldHistoryReaderContextForTest(first.historyReaderContext, originalBootId, 'standalone bulk drain');

  const second = await client.request('drain', forgedHistoryReaderPayloadForTest(lookalikeBootId));
  assertSingleFieldHistoryReaderContextForTest(second.historyReaderContext, originalBootId, 'standalone bulk drain after caller mutation');
  assert.deepEqual(await client.request('ping', { ts: 21 }), { pong: true, ts: 21 }, 'ping keeps its exact old shape');

  const terminated = await client.terminate('bootstrap-test-restart');
  assert.equal(terminated.terminated, true, 'the owned bulk child terminated');

  const third = await client.request('drain', forgedHistoryReaderPayloadForTest(lookalikeBootId));
  const thirdPid = client.getStatus().pid;
  assert.ok(thirdPid > 0, 'the respawned bulk child process ran the drain');
  assert.notEqual(thirdPid, firstPid, 'a different bulk process identity serves the next drain');
  assertSingleFieldHistoryReaderContextForTest(third.historyReaderContext, originalBootId, 'standalone bulk drain after restart');
});

test('a standalone bulk client without a history context reports null, ignores forged request fields, and still pings', async (t) => {
  const forgedBootId = newSyntheticServerBootIdForTest();
  const client = createBulkReadServiceClient({ idleMs: 30000 });
  t.after(async () => { await client.close(); });

  const result = await client.request('drain', forgedHistoryReaderPayloadForTest(forgedBootId));
  assert.equal(result.ok, true, 'a context-less bulk client still accepts drain');
  assert.equal(result.historyReaderContext, null, 'no constructor context means null, never a request-supplied field');
  assert.deepEqual(await client.request('ping', { ts: 22 }), { pong: true, ts: 22 });
});

test('every invalid history-reader context is accepted with null and never traversed through a real bulk client', async (t) => {
  const validBootId = newSyntheticServerBootIdForTest();
  const { probes, variants } = makeCaptureNegativeHistoryReaderContextVariantsForTest(validBootId);
  const clients = [];
  // Registered before the first acquisition; every owned client is closed independently.
  t.after(async () => { await closeAllOwnedForTest(clients); });
  for (const variant of variants) {
    const client = createBulkReadServiceClient({
      idleMs: 30000,
      historyReaderContext: variant.value,
    });
    clients.push(client);
    try {
      const result = await client.request('drain', forgedHistoryReaderPayloadForTest(validBootId));
      assert.equal(result.ok, true, `${variant.name}: the bulk request is still accepted`);
      assert.equal(result.historyReaderContext, null, `${variant.name}: no authority is acquired`);
      if (variant.value && typeof variant.value === 'object') {
        assert.equal(Object.isFrozen(variant.value), false, `${variant.name}: the caller's own object stays mutable`);
      }
    } finally {
      await client.close();
    }
  }
  assert.equal(probes.accessorGets, 0, 'an accessor context is never traversed');
  assert.equal(probes.setterSets, 0, 'a setter-only accessor is never written');
});

test('a directly forked bulk read service process tolerates a malformed optional json argument and no argument at all', async (t) => {
  const forked = [];
  // Registered before the first acquisition: every forked child is asked to shut down
  // gracefully and awaited independently, so one child's fate never hides its sibling's.
  t.after(async () => { await shutdownAllForkedForTest(forked); });

  const variants = [
    { name: 'malformed optional json argument', argv: ['{"serverBootId":'] },
    { name: 'no optional argument', argv: [] },
  ];
  for (let index = 0; index < variants.length; index += 1) {
    const variant = variants[index];
    const entry = forkBulkServiceProcessForTest(variant.argv);
    forked.push(entry);
    const { child } = entry;
    const requestId = `drain-bootstrap-${index}`;
    const pingId = `ping-bootstrap-${index}`;
    // Each wait is subscribed immediately BEFORE its own send, so no reply can be missed, and an
    // earlier failing assertion cannot leave a later timer promise to reject unawaited.
    const ready = waitForChildMessage(child, (message) => message?.type === 'ready');
    await ready;

    const drained = waitForChildMessage(child, (message) => message?.type === 'response' && message.requestId === requestId);
    child.send({
      type: 'request',
      requestId,
      op: 'drain',
      payload: {},
      deadline: 0,
      requestClass: 'batch',
      priority: 'low',
      coalesceKey: '',
      maxOutputBytes: 8 * 1024 * 1024,
    });

    const response = await drained;
    assert.equal(response.error, undefined, `${variant.name}: drain succeeds`);
    assert.equal(response.result?.ok, true, `${variant.name}: drain reports ok`);
    assert.strictEqual(response.result?.historyReaderContext, null, `${variant.name}: no bootstrap context is invented`);

    const pinged = waitForChildMessage(child, (message) => message?.type === 'response' && message.requestId === pingId);
    child.send({
      type: 'request',
      requestId: pingId,
      op: 'ping',
      payload: { ts: 41 },
      deadline: 0,
      requestClass: 'interactive',
      priority: 'high',
      maxOutputBytes: 1024,
    });
    const ping = await pinged;
    assert.equal(ping.error, undefined, `${variant.name}: ping succeeds`);
    assert.deepEqual(ping.result, { pong: true, ts: 41 }, `${variant.name}: ping keeps its exact old shape`);

    // The exit promise was registered at fork time, before this send.
    const exit = entry.exited;
    child.send({ type: 'shutdown' });
    assert.equal((await exit).code, 0, `${variant.name}: the process shut down gracefully`);
  }
});

// ===========================================================================
// Native namespace observation through the REAL bulk read service
// (append-only runtime contracts).
//
// The bulk child process forwards its inner worker thread's response and the inner
// thread captures its own `workerData.historyReaderContext` exactly like the ordinary
// read-pool worker. Two independent defects are pinned here, and neither depends on the
// other: (1) the existing worker metadata (`contractVersion`/`status`/`reason`) that
// runWorkerOp already returns must survive the bulk transport in `__resultMetadata`;
// (2) the v4 body must carry the captured boot's namespace observation.
//
// NOTE: these cases assert the FUTURE interface and are expected RED until the producer
// lands. The fixture is native: real migrations, a real writer commit on a local temp
// SQLite file, the real forked child process and its real inner worker thread.
// ===========================================================================

const { once: h1bV4Once } = require('node:events');

const H1B_V4_BULK_PROOF_KEYS_FOR_TEST = [
  'version', 'serverBootId', 'storeEpoch', 'canonicalSessionId',
  'view', 'population', 'historyLifetimeId', 'orderingRevision',
];
const H1B_V4_BULK_BOOT_FOR_TEST = '11111111-1111-4111-8111-111111111111';
const H1B_V4_BULK_BOOT_FORGED_FOR_TEST = '33333333-3333-4333-8333-333333333333';
const H1B_V4_BULK_ROWS_FOR_TEST = [
  { stableKey: 'prompt-1', turnId: 'turn-one', kind: 'user_prompt', provenance: 'human', text: 'Synthetic bulk prompt one.', positionKey: 'p0000' },
  { stableKey: 'answer-1', turnId: 'turn-one', kind: 'assistant_final', text: 'Synthetic bulk answer one.', positionKey: 'p0001' },
  { stableKey: 'prompt-2', turnId: 'turn-two', kind: 'user_prompt', provenance: 'human', text: 'Synthetic bulk prompt two.', positionKey: 'p0002' },
  { stableKey: 'answer-2', turnId: 'turn-two', kind: 'assistant_final', text: 'Synthetic bulk answer two.', positionKey: 'p0003' },
];

// A local native SQLite fixture: the real store DDL, the real v36 migration and one real
// writer commit, then the writer is CLOSED before any reader or bulk child exists.
//
// The CALLER owns `resources` and registers its cleanup BEFORE this helper runs, so a failure
// part-way through acquisition still leaves every acquired handle reachable for real teardown.
// The writer is assigned into that object the moment it exists and cleared only after its
// native open===false has actually been observed.
function h1bV4BulkFixtureForTest(name, resources) {
  const Database = require('better-sqlite3');
  const { ensureConversationStoreV2, commitConversationBatchV2 } = require('../lib/conversation-store-v2');
  const { migrateToV36 } = require('../lib/migrations/v36-conversation-projection-deletes');
  resources.writerAcquisitionUncertain = true;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-v4-bulk-${name}-`));
  resources.dir = dir;
  const dbPath = path.join(dir, 'task-manager.db');
  const sessionId = `v4-bulk-${name}-session`;
  const writer = new Database(dbPath);
  resources.writer = writer;
  writer.pragma('journal_mode = WAL');
  ensureConversationStoreV2(writer);
  migrateToV36({ getDb: () => writer, setSchemaVersion: () => {} });
  commitConversationBatchV2(writer, {
    items: H1B_V4_BULK_ROWS_FOR_TEST.map((row, index) => ({
      stableKey: row.stableKey,
      sessionId,
      turnId: row.turnId,
      kind: row.kind,
      text: row.text,
      provenance: row.provenance || '',
      provider: 'claude',
      model: '',
      createdAtMs: 1_700_400_000_000 + index,
      positionKey: row.positionKey,
    })),
    cursor: {
      sourceId: `claude:${sessionId}`, provider: 'claude', sourceFingerprint: 'synthetic-v4-bulk',
      byteOffset: H1B_V4_BULK_ROWS_FOR_TEST.length, sourceSize: H1B_V4_BULK_ROWS_FOR_TEST.length, parserVersion: 2,
    },
    nowMs: 1_700_400_000_100,
  });
  writer.pragma('wal_checkpoint(TRUNCATE)');
  writer.close();
  if (writer.open) throw new Error('the bulk fixture writer is still open after close()');
  resources.writer = null;
  resources.writerAcquisitionUncertain = false;
  return {
    dir,
    dbPath,
    sessionId,
    openReader() {
      const reader = new Database(dbPath, { readonly: true, fileMustExist: true });
      resources.readers.add(reader);
      return reader;
    },
  };
}

// The test-owned lifecycle object: created before the cleanup is registered and before the
// fixture acquires anything, then handed to the fixture and to every real handle acquired later.
function h1bV4BulkResourcesForTest() {
  return {
    dir: '',
    writer: null,
    writerAcquisitionUncertain: false,
    startupUncertain: false,
    readers: new Set(),
    clients: [],
    childExits: [],
  };
}

// Wrap the existing constructor `forkFn` seam so each REAL bulk child's exit is registered
// synchronously at spawn time -- i.e. as soon as the client starts, and before any request is
// sent. Cleanup therefore always has a physical exit oracle instead of an empty list.
function h1bV4BulkCapturingForkForTest(resources) {
  return (modulePath, args, options) => {
    const child = fork(modulePath, args, options);
    resources.childExits.push(h1bV4Once(child, 'exit'));
    return child;
  };
}

function h1bV4BulkPersistedNamespaceForTest(reader, sessionId) {
  return reader.prepare(
    'SELECT epoch,'
    + ' (SELECT history_lifetime_id FROM conversation_session_generation_v2 WHERE session_id=?) AS lifetime,'
    + ' (SELECT CAST(generation AS TEXT) FROM conversation_session_generation_v2 WHERE session_id=?) AS revision'
    + ' FROM conversation_store_epoch_v2 WHERE id=1',
  ).get(sessionId, sessionId);
}

// The shared teardown shape: readers first, then each owned client (whose close() awaits its
// real child exit), then the captured exits, then the root -- and only when nothing failed,
// every owned handle is provably closed and no acquisition is uncertain. A client close
// exception keeps the root even if the captured exit list is empty, and a failed cleanup is
// never marked cleaned, so retained owners can be retried.
function h1bV4BulkCleanupForTest(resources, label) {
  let cleaned = false;
  return async () => {
    if (cleaned) return;
    const errors = [];
    for (const reader of [...resources.readers]) {
      try {
        reader.close();
        if (reader.open) throw new Error('an owned bulk fixture reader is still open after close()');
        resources.readers.delete(reader);
      } catch (error) { errors.push(error); }
    }
    let clientsClosed = 0;
    try {
      await closeAllOwnedForTest(resources.clients);
      clientsClosed = resources.clients.length;
    } catch (error) {
      errors.push(error);
      const failed = Array.isArray(error?.errors) ? error.errors.length : resources.clients.length;
      clientsClosed = resources.clients.length - failed;
    }
    let exitsObserved = 0;
    for (const exit of resources.childExits) {
      try {
        await exit;
        exitsObserved += 1;
      } catch (error) { errors.push(error); }
    }
    if (resources.writer) {
      try {
        if (resources.writer.open) resources.writer.close();
        if (resources.writer.open) {
          errors.push(new Error(`the ${label} bulk fixture writer is still open after close()`));
        } else {
          resources.writer = null;
          resources.writerAcquisitionUncertain = false;
        }
      } catch (error) { errors.push(error); }
    }
    if (resources.writerAcquisitionUncertain) {
      errors.push(new Error(`preserving the ${label} bulk history root: the fixture writer ownership is unknown`));
    }
    if (resources.startupUncertain) {
      errors.push(new Error(`preserving the ${label} bulk history root: child acquisition or ownership is unknown`));
    }
    const rootRemovable = resources.dir
      && errors.length === 0
      && resources.readers.size === 0
      && clientsClosed === resources.clients.length
      && exitsObserved === resources.childExits.length
      && !resources.startupUncertain
      && !resources.writerAcquisitionUncertain
      && resources.writer === null;
    if (rootRemovable) {
      try { fs.rmSync(resources.dir, { recursive: true, force: true }); } catch (error) { errors.push(error); }
    } else if (resources.dir) {
      errors.push(new Error(`preserving the ${label} bulk history root: an owned reader, client, child or writer did not close cleanly`));
    }
    if (errors.length) throw new AggregateError(errors, `${label} bulk history cleanup failed`);
    cleaned = true;
  };
}

test('v4 bulk legacy metadata control: a no-bootstrap bulk v4 body succeeds and its transferred __resultMetadata preserves contractVersion/status/reason', async (t) => {
  // The test owns the lifecycle object; cleanup is registered BEFORE the fixture acquires the
  // directory/writer or the client forks its real child.
  const resources = h1bV4BulkResourcesForTest();
  const cleanup = h1bV4BulkCleanupForTest(resources, 'legacy');
  t.after(cleanup);

  const fixture = h1bV4BulkFixtureForTest('legacy', resources);
  const reader = fixture.openReader();
  const expectedPage = JSON.parse(JSON.stringify(
    require('../lib/conversation-page-v4').buildConversationPageV4(reader, {
      sessionId: fixture.sessionId, limitTurns: 5,
    }),
  ));
  assert.equal(expectedPage.status, 'ready');
  assert.equal(expectedPage.turns.length, 2);

  const client = createBulkReadServiceClient({
    idleMs: 30_000,
    forkFn: h1bV4BulkCapturingForkForTest(resources),
  });
  resources.clients.push(client);
  // Start (fork) explicitly and keep uncertainty until the real child and its exit observation
  // exist -- so no request can run before cleanup has a physical exit oracle.
  resources.startupUncertain = true;
  await client.start();
  resources.startupUncertain = false;
  assert.strictEqual(resources.childExits.length, 1, 'the real bulk child was forked with its exit observation registered');

  const result = await client.request('buildConversationPageV4', {
    dbPath: fixture.dbPath,
    sessionId: fixture.sessionId,
    limitTurns: 5,
    ...forgedHistoryReaderPayloadForTest(H1B_V4_BULK_BOOT_FORGED_FOR_TEST),
  });
  const status = client.getStatus();
  assert.ok(status.pid > 0, 'a real bulk child process ran the request');
  assert.ok(status.workerStatus && typeof status.workerStatus === 'object', 'the inner worker thread reported its status');
  assert.strictEqual(status.workerStatus.historyReaderContext, null,
    'the inner thread captured no bootstrap context for this client');
  assert.ok(client.child, 'the owned bulk child exists');

  assert.ok(Buffer.isBuffer(result.__resultBuffer), 'the bulk service answered with transferred bytes');
  const body = JSON.parse(result.__resultBuffer.toString('utf8'));
  assert.deepEqual(body, expectedPage, 'the bulk body is the same real native v4 content');
  assert.equal(Object.hasOwn(body, 'historyViewProof'), false, 'a context-less client emits no own proof field');
  assert.equal(Object.hasOwn(body, 'resumeHistoryViewProof'), false, 'a context-less client emits no own target field');

  assert.ok(result.__resultMetadata && typeof result.__resultMetadata === 'object',
    'the bulk transport preserves the worker metadata object alongside the transferred bytes');
  assert.deepEqual(result.__resultMetadata, { contractVersion: 4, status: 'ready', reason: '' },
    'the bulk metadata is exactly the runWorkerOp contractVersion/status/reason');
  assert.deepEqual(await client.request('ping', { ts: 61 }), { pong: true, ts: 61 },
    'ordinary content keeps its exact old shape');

  await closeAllOwnedForTest(resources.clients);
  await Promise.all(resources.childExits);
  await cleanup();
});

test('v4 bulk control: the real bulk child and its inner thread serve the captured boot namespace while a context-less client keeps the exact old omission', async (t) => {
  // The test owns the lifecycle object; cleanup is registered BEFORE the fixture acquires the
  // directory/writer or either client forks its real child.
  const resources = h1bV4BulkResourcesForTest();
  const cleanup = h1bV4BulkCleanupForTest(resources, 'control');
  t.after(cleanup);

  const fixture = h1bV4BulkFixtureForTest('control', resources);
  const reader = fixture.openReader();
  const persisted = h1bV4BulkPersistedNamespaceForTest(reader, fixture.sessionId);
  assert.match(persisted.epoch, /^[0-9a-f]{32}$/, 'the fixture carries its real persisted store epoch');
  assert.match(persisted.lifetime, /^[0-9a-f]{32}$/, 'the real commit born a history lifetime');
  assert.equal(persisted.revision, '2');
  const expectedProof = {
    version: 1,
    serverBootId: H1B_V4_BULK_BOOT_FOR_TEST,
    storeEpoch: persisted.epoch,
    canonicalSessionId: fixture.sessionId,
    view: 'conversation-v4',
    population: 'materialized',
    historyLifetimeId: persisted.lifetime,
    orderingRevision: persisted.revision,
  };
  const expectedPage = JSON.parse(JSON.stringify(
    require('../lib/conversation-page-v4').buildConversationPageV4(reader, {
      sessionId: fixture.sessionId, limitTurns: 5,
    }),
  ));

  const withContext = createBulkReadServiceClient({
    idleMs: 30_000,
    historyReaderContext: { serverBootId: H1B_V4_BULK_BOOT_FOR_TEST },
    forkFn: h1bV4BulkCapturingForkForTest(resources),
  });
  const withoutContext = createBulkReadServiceClient({
    idleMs: 30_000,
    forkFn: h1bV4BulkCapturingForkForTest(resources),
  });
  resources.clients.push(withContext, withoutContext);
  // Start (fork) BOTH children explicitly, keeping uncertainty until every real child has its
  // exit observation registered -- so no request can run before cleanup has an exit oracle.
  resources.startupUncertain = true;
  await withContext.start();
  await withoutContext.start();
  resources.startupUncertain = false;
  assert.strictEqual(resources.childExits.length, 2,
    'both real bulk children were forked with their exit observations registered before any request');

  const forgedPayload = {
    dbPath: fixture.dbPath,
    sessionId: fixture.sessionId,
    limitTurns: 5,
    ...forgedHistoryReaderPayloadForTest(H1B_V4_BULK_BOOT_FORGED_FOR_TEST),
  };
  const result = await withContext.request('buildConversationPageV4', { ...forgedPayload });

  const status = withContext.getStatus();
  assert.ok(status.pid > 0, 'a real bulk child process ran the request');
  assert.ok(status.workerStatus && typeof status.workerStatus === 'object', 'a real inner worker thread reported its status');
  assert.deepEqual(status.workerStatus.historyReaderContext, { serverBootId: H1B_V4_BULK_BOOT_FOR_TEST },
    'the inner thread captured exactly the client constructor boot');
  assert.ok(withContext.child, 'the owned bulk child exists');
  const drained = await withContext.request('drain', {});
  assert.equal(drained.ok, true, 'the existing drain op stays usable');
  assert.deepEqual(drained.historyReaderContext, { serverBootId: H1B_V4_BULK_BOOT_FOR_TEST },
    'the existing drain op reports the same captured bootstrap through the real child');

  assert.ok(Buffer.isBuffer(result.__resultBuffer), 'the bulk service answered with transferred bytes');
  const body = JSON.parse(result.__resultBuffer.toString('utf8'));
  assert.equal(body.contractVersion, 4);
  assert.equal(body.status, 'ready');
  assert.equal(body.generation, '2');
  assert.deepEqual(body.turns.map((turn) => turn.turnId), ['turn-one', 'turn-two']);
  assert.equal(body.turns[0].prompt.text, 'Synthetic bulk prompt one.');
  assert.equal(body.turns[1].entries[0].text, 'Synthetic bulk answer two.');
  assert.ok(Object.hasOwn(body, 'historyViewProof'), 'the transferred body carries an own historyViewProof');
  assert.deepEqual(Object.keys(body.historyViewProof), H1B_V4_BULK_PROOF_KEYS_FOR_TEST,
    'exactly the eight persisted scalars');
  assert.deepEqual({ ...body.historyViewProof }, expectedProof,
    'the captured boot plus the real persisted SQL values -- never the forged request fields');
  assert.equal(Object.hasOwn(body, 'resumeHistoryViewProof'), false);
  assert.ok(result.__resultMetadata && typeof result.__resultMetadata === 'object',
    'the bulk transport preserves the worker metadata object alongside the transferred bytes');
  assert.deepEqual(result.__resultMetadata.historyViewProof, body.historyViewProof,
    'the transferred body and its metadata carry the same conditional proof');
  assert.equal(result.__resultMetadata.status, 'ready');
  assert.equal(result.__resultMetadata.reason, '');
  assert.deepEqual(await withContext.request('ping', { ts: 62 }), { pong: true, ts: 62 },
    'ordinary content keeps its exact old shape');

  const plain = await withoutContext.request('buildConversationPageV4', { ...forgedPayload });
  assert.ok(withoutContext.getStatus().pid > 0, 'a second real bulk child serves the context-less client');
  assert.strictEqual(withoutContext.getStatus().workerStatus.historyReaderContext, null,
    'the context-less client never adopts the forged values');
  assert.ok(Buffer.isBuffer(plain.__resultBuffer), 'the context-less client also answers transferred bytes');
  const plainBody = JSON.parse(plain.__resultBuffer.toString('utf8'));
  assert.deepEqual(plainBody, expectedPage, 'the context-less client keeps the exact old v4 body');
  assert.equal(Object.hasOwn(plainBody, 'historyViewProof'), false, 'no own proof field without a constructor boot');
  assert.equal(Object.hasOwn(plainBody, 'resumeHistoryViewProof'), false, 'no own target field without a constructor boot');
  assert.deepEqual(plain.__resultMetadata, { contractVersion: 4, status: 'ready', reason: '' },
    'no own proof field in the metadata either');

  await closeAllOwnedForTest(resources.clients);
  await Promise.all(resources.childExits);
  await cleanup();
});

// ===========================================================================
// Optional persisted-namespace observation over the REAL bulk child
//
// NOTE: TESTS-FIRST. The contract-3 branch of workers/read-pool-worker.js has no namespace
// observation at this base, so the proof/parity assertions below are expected RED until the producer
// lands. Everything else is the EXISTING native bulk fixture: the real v36 migration, the real
// writer commit, the real forked child process and its real inner worker thread.
// ===========================================================================

const H1B_V3_BULK_PROOF_KEYS_FOR_TEST = [
  'version', 'serverBootId', 'storeEpoch', 'canonicalSessionId',
  'view', 'population', 'historyLifetimeId', 'orderingRevision',
];
const H1B_V3_BULK_OBSERVATION_FIELDS_FOR_TEST = [
  'historyViewProof', 'historyViewProofError', 'resumeHistoryViewProof', 'resumeHistoryViewProofError',
];
// The twenty rangeMetrics keys the v3 worker branch already emits (workers/read-pool-worker.js).
const H1B_V3_BULK_RANGE_METRIC_KEYS_FOR_TEST = [
  'sessionId', 'status', 'contentEpoch', 'rangeEpoch', 'sourceRowCount', 'visibleRecordCount',
  'bytes', 'latencyMs', 'workerMs', 'queryMs', 'renderMs', 'proofValid', 'proofCause',
  'missingRowUuidCount', 'summarySpanCollisionCount', 'snapshotHwmMismatchCount',
  'lowerBound', 'upperBound', 'gapCount', 'gaps',
];
const H1B_V3_BULK_VIEW_FOR_TEST = 'conversation-v3';

test('v3 bulk: the real bulk child serves the client-captured boot namespace for contract-3 pages, with transferred body and own __resultMetadata parity for the proof, the null namespace and the invalidation target', async (t) => {
  const Database = require('better-sqlite3');
  const { ensureConversationStoreV2, commitConversationBatchV2 } = require('../lib/conversation-store-v2');
  // Two per-root fixture lifecycles. The FIRST (page) root additionally owns the two real bulk
  // children, and EITHER child can read EITHER file, so neither root may be removed while a child is
  // alive. That dependency is therefore NOT left to hook ordering: both t.after wrappers below await
  // ONE shared, memoized external close before their own per-root helper cleanup.
  const resources = h1bV4BulkResourcesForTest();
  const nullResources = h1bV4BulkResourcesForTest();
  const cleanup = h1bV4BulkCleanupForTest(resources, 'v3-page');
  const nullCleanup = h1bV4BulkCleanupForTest(nullResources, 'v3-null');

  // ONE external close shared by BOTH roots, built on the EXISTING lifecycle fields of the main
  // `resources` object (clients / childExits / startupUncertain) -- no edit to the original helpers.
  // It awaits every owned client independently, then every physically captured child exit, aggregates
  // failures and startup uncertainty, and REJECTS if anything failed. Arrays and owners are never
  // cleared, so a failure is retained for a retry and can never disappear on a second call.
  let sharedClosePromise = null;
  const sharedChildClose = () => {
    if (sharedClosePromise) return sharedClosePromise;
    sharedClosePromise = (async () => {
      const errors = [];
      if (resources.startupUncertain) {
        errors.push(new Error('v3 bulk shared lifecycle: child acquisition or exit capture is uncertain'));
      }
      try { await closeAllOwnedForTest(resources.clients); } catch (error) { errors.push(error); }
      const settled = await Promise.allSettled(resources.childExits);
      for (const entry of settled) {
        if (entry.status === 'rejected') errors.push(entry.reason);
      }
      if (errors.length) throw new AggregateError(errors, 'shared v3 bulk child lifecycle cleanup failed');
    })();
    return sharedClosePromise;
  };
  // One root's teardown: it ALWAYS runs its own local cleanup, so every owned local reader/writer and
  // client is still closed even when the shared child close fails -- a shared failure can never
  // suppress local cleanup. The shared failure is retained too: the resource is flagged
  // `startupUncertain`, which the EXISTING helper consumes as its explicit keep-root signal, and the
  // ORIGINAL shared error is aggregated with the local failure instead of replacing it.
  const cleanupRoot = async (resource, localCleanup) => {
    const errors = [];
    try {
      await sharedChildClose();
    } catch (error) {
      errors.push(error);
      resource.startupUncertain = true;
    }
    try {
      await localCleanup();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length) throw new AggregateError(errors, 'v3 bulk root cleanup failed (shared child close and/or local root)');
  };
  // BOTH wrappers are registered BEFORE either fixture acquires anything.
  t.after(() => cleanupRoot(resources, cleanup));
  t.after(() => cleanupRoot(nullResources, nullCleanup));

  const fixture = h1bV4BulkFixtureForTest('v3-page', resources);
  const nullFixture = h1bV4BulkFixtureForTest('v3-null', nullResources);

  // The ordinary-null world: the SAME real migrated store with its store-epoch row removed, using
  // an extra native writer that is registered in the fixture's own lifecycle before it is used and
  // whose acquisition is flagged BEFORE construction and whose close() is OBSERVED before the
  // reference and the flag are cleared.
  nullResources.writerAcquisitionUncertain = true;
  const nullWriter = new Database(nullFixture.dbPath);
  nullResources.writer = nullWriter;
  nullWriter.prepare('DELETE FROM conversation_store_epoch_v2 WHERE id=1').run();
  nullWriter.close();
  assert.equal(nullWriter.open, false, 'the v3 bulk null-namespace writer really closed');
  nullResources.writer = null;
  nullResources.writerAcquisitionUncertain = false;

  const reader = fixture.openReader();
  const persistedBefore = h1bV4BulkPersistedNamespaceForTest(reader, fixture.sessionId);
  assert.match(persistedBefore.epoch, /^[0-9a-f]{32}$/, 'the fixture carries its real persisted store epoch');
  assert.match(persistedBefore.lifetime, /^[0-9a-f]{32}$/, 'the real commit born a history lifetime');
  assert.equal(persistedBefore.revision, '2', 'a real first commit births revision two');

  const context = { serverBootId: H1B_V4_BULK_BOOT_FOR_TEST };
  const withContext = createBulkReadServiceClient({
    idleMs: 30_000,
    historyReaderContext: context,
    forkFn: h1bV4BulkCapturingForkForTest(resources),
  });
  const withoutContext = createBulkReadServiceClient({
    idleMs: 30_000,
    forkFn: h1bV4BulkCapturingForkForTest(resources),
  });
  resources.clients.push(withContext, withoutContext);
  resources.startupUncertain = true;
  await withContext.start();
  await withoutContext.start();
  resources.startupUncertain = false;
  assert.strictEqual(resources.childExits.length, 2,
    'both real bulk children were forked with their exit observations registered before any request');
  // Caller mutation AFTER construction: the capture point under test is the constructor.
  context.serverBootId = H1B_V4_BULK_BOOT_FORGED_FOR_TEST;

  const payload = {
    contractVersion: 3,
    dbPath: fixture.dbPath,
    sessionId: fixture.sessionId,
    rowSourceId: fixture.sessionId,
    mode: 'messages',
    direction: 'range',
    limit: 20,
    exclusionRows: [],
    ...forgedHistoryReaderPayloadForTest(H1B_V4_BULK_BOOT_FORGED_FOR_TEST),
  };
  const expectedProof = {
    version: 1,
    serverBootId: H1B_V4_BULK_BOOT_FOR_TEST,
    storeEpoch: persistedBefore.epoch,
    canonicalSessionId: fixture.sessionId,
    view: H1B_V3_BULK_VIEW_FOR_TEST,
    population: 'materialized',
    historyLifetimeId: persistedBefore.lifetime,
    orderingRevision: persistedBefore.revision,
  };

  const result = await withContext.request('buildSessionMessagesPageResponseFromRows', { ...payload });
  assert.ok(withContext.getStatus().pid > 0, 'a real bulk child process ran the contract-3 request');
  assert.ok(Buffer.isBuffer(result.__resultBuffer), 'the bulk service answered with transferred bytes');
  const body = JSON.parse(result.__resultBuffer.toString('utf8'));
  const metadata = result.__resultMetadata;

  assert.equal(body.contractVersion, 3, 'the transferred body is the real contract-3 page');
  assert.equal(body.result.status, 'ready');
  assert.deepEqual(body.records.map((record) => record.recordKey),
    ['row:prompt-1', 'row:answer-1', 'row:prompt-2', 'row:answer-2'],
    'the four real native fixture rows are served deterministically');
  assert.deepEqual(body.records.map((record) => record.historyRowUuid),
    ['prompt-1', 'answer-1', 'prompt-2', 'answer-2']);
  assert.equal(body.requestedSessionId, fixture.sessionId);
  assert.equal(body.rowSourceId, fixture.sessionId);
  assert.equal(body.timeline.id, `session:${fixture.sessionId}:text-v2-v3`);
  assert.ok(body.page.rangeCursor, 'the served page emits its real range edge');

  assert.ok(Object.hasOwn(body, 'historyViewProof'), 'the transferred body carries an own historyViewProof');
  assert.deepEqual(Object.keys(body.historyViewProof), H1B_V3_BULK_PROOF_KEYS_FOR_TEST,
    'exactly the eight persisted scalars');
  assert.deepEqual({ ...body.historyViewProof }, expectedProof,
    'the captured boot plus the real persisted SQL values -- never the forged request fields');
  assert.equal(Object.hasOwn(body, 'resumeHistoryViewProof'), false);
  assert.equal(Object.hasOwn(body, 'historyViewProofError'), false);
  assert.equal(Object.isFrozen(body.historyViewProof), false,
    'a JSON-decoded proof is an ordinary non-frozen object -- freeze is not a wire property');

  assert.ok(metadata && typeof metadata === 'object', 'the bulk transport preserves the worker metadata object');
  assert.deepEqual(Object.keys(metadata).sort(),
    ['contractVersion', 'historyViewProof', 'rangeMetrics', 'reason', 'status'],
    'the four existing top-level metadata keys plus the one conditional observation');
  assert.deepEqual(Object.keys(metadata.rangeMetrics).sort(), [...H1B_V3_BULK_RANGE_METRIC_KEYS_FOR_TEST].sort(),
    'all twenty existing range metric keys remain');
  assert.equal(metadata.contractVersion, 3);
  assert.equal(metadata.status, 'ready');
  assert.equal(metadata.reason, '');
  assert.deepEqual(metadata.historyViewProof, body.historyViewProof,
    'the transferred body and the own metadata carry the same conditional proof');
  assert.equal(metadata.rangeMetrics.bytes, result.__resultBuffer.length,
    'the byte accounting still describes the transferred buffer');
  assert.equal(metadata.rangeMetrics.sourceRowCount, 4);
  assert.equal(metadata.rangeMetrics.visibleRecordCount, 4);
  assert.equal(metadata.rangeMetrics.proofValid, true);
  for (const key of ['queryMs', 'renderMs', 'workerMs', 'latencyMs']) {
    assert.ok(Number.isFinite(metadata.rangeMetrics[key]), `${key} stays a finite measurement`);
  }

  // The inner thread really captured the client's boot -- the existing drain contract is the witness.
  const drained = await withContext.request('drain', {});
  assert.equal(drained.ok, true, 'the existing drain op stays usable');
  assert.deepEqual(drained.historyReaderContext, { serverBootId: H1B_V4_BULK_BOOT_FOR_TEST },
    'the inner thread captured exactly the client constructor boot, never the forged payload boot');

  // A context-less client keeps the exact legacy omission even with forged payload fields.
  const plain = await withoutContext.request('buildSessionMessagesPageResponseFromRows', { ...payload });
  assert.ok(Buffer.isBuffer(plain.__resultBuffer), 'the context-less client also answers transferred bytes');
  const plainBody = JSON.parse(plain.__resultBuffer.toString('utf8'));
  assert.equal(H1B_V3_BULK_OBSERVATION_FIELDS_FOR_TEST.some((field) => Object.hasOwn(plainBody, field)), false,
    'no own observation field in the body without a constructor boot');
  assert.equal(H1B_V3_BULK_OBSERVATION_FIELDS_FOR_TEST.some((field) => Object.hasOwn(plain.__resultMetadata, field)), false,
    'nor in the metadata, even with forged payload fields');
  assert.deepEqual(Object.keys(plain.__resultMetadata).sort(),
    ['contractVersion', 'rangeMetrics', 'reason', 'status'],
    'the context-less metadata keeps its exact legacy four keys');
  const legacyBody = { ...body };
  for (const field of H1B_V3_BULK_OBSERVATION_FIELDS_FOR_TEST) delete legacyBody[field];
  assert.deepEqual(plainBody, legacyBody, 'the context-less client serves the exact same legacy page');
  assert.deepEqual(await withoutContext.request('ping', { ts: 63 }), { pong: true, ts: 63 },
    'the context-less client keeps its exact old ping shape');

  // The ordinary-null namespace: real content, an own null in body AND metadata, no marker.
  const nullResult = await withContext.request('buildSessionMessagesPageResponseFromRows', {
    ...payload, dbPath: nullFixture.dbPath, sessionId: nullFixture.sessionId, rowSourceId: nullFixture.sessionId,
  });
  const nullBody = JSON.parse(nullResult.__resultBuffer.toString('utf8'));
  assert.equal(nullBody.result.status, 'ready', 'a missing namespace still serves the real content');
  assert.deepEqual(nullBody.records.map((record) => record.recordKey),
    ['row:prompt-1', 'row:answer-1', 'row:prompt-2', 'row:answer-2']);
  assert.ok(Object.hasOwn(nullBody, 'historyViewProof'));
  assert.strictEqual(nullBody.historyViewProof, null, 'an unqualified namespace is an own null, not a marker');
  assert.equal(Object.hasOwn(nullBody, 'historyViewProofError'), false, 'a missing namespace is not a failure diagnostic');
  assert.strictEqual(nullResult.__resultMetadata.historyViewProof, null, 'the metadata carries the same own null');
  assert.equal(Object.hasOwn(nullResult.__resultMetadata, 'historyViewProofError'), false);

  // A REAL placement commit on the fixture's own file advances the range epoch. The extra writer is
  // registered in the fixture's lifecycle before use, and its acquisition is flagged BEFORE
  // construction and cleared only after its native open === false has been observed.
  resources.writerAcquisitionUncertain = true;
  const rekeyWriter = new Database(fixture.dbPath);
  resources.writer = rekeyWriter;
  rekeyWriter.pragma('journal_mode = WAL');
  ensureConversationStoreV2(rekeyWriter);
  commitConversationBatchV2(rekeyWriter, {
    items: H1B_V4_BULK_ROWS_FOR_TEST.map((row, index) => ({
      stableKey: row.stableKey,
      sessionId: fixture.sessionId,
      turnId: row.turnId,
      kind: row.kind,
      text: row.text,
      provenance: row.provenance || '',
      provider: 'claude',
      model: '',
      createdAtMs: 1_700_400_000_000 + index,
      positionKey: index === H1B_V4_BULK_ROWS_FOR_TEST.length - 1 ? 'p0009' : row.positionKey,
    })),
    cursor: {
      sourceId: `claude:${fixture.sessionId}`, provider: 'claude', sourceFingerprint: 'synthetic-v4-bulk',
      byteOffset: H1B_V4_BULK_ROWS_FOR_TEST.length, sourceSize: H1B_V4_BULK_ROWS_FOR_TEST.length, parserVersion: 2,
    },
    nowMs: 1_700_400_000_200,
  });
  rekeyWriter.close();
  assert.equal(rekeyWriter.open, false, 'the v3 bulk rekey writer really closed before cleanup');
  resources.writer = null;
  resources.writerAcquisitionUncertain = false;
  const persistedAfter = h1bV4BulkPersistedNamespaceForTest(reader, fixture.sessionId);
  assert.equal(persistedAfter.revision, '3', 'the real placement commit advanced the persisted revision');
  assert.equal(persistedAfter.lifetime, persistedBefore.lifetime, 'a correction never re-mints the lifetime');

  const stale = await withContext.request('buildSessionMessagesPageResponseFromRows', {
    ...payload, direction: 'range', cursor: body.page.rangeCursor,
  });
  const staleBody = JSON.parse(stale.__resultBuffer.toString('utf8'));
  assert.equal(stale.__resultMetadata.status, 'range-invalidated');
  assert.equal(stale.__resultMetadata.reason, 'rangeEpoch');
  assert.equal(staleBody.result.status, 'range-invalidated');
  assert.equal(Object.hasOwn(staleBody, 'historyViewProof'), false, 'an invalidation carries no served view');
  assert.equal(Object.hasOwn(staleBody, 'historyViewProofError'), false);
  assert.ok(Object.hasOwn(staleBody, 'resumeHistoryViewProof'), 'an invalidation carries ONLY the target field');
  assert.deepEqual(stale.__resultMetadata.resumeHistoryViewProof, staleBody.resumeHistoryViewProof,
    'the invalidation target has body/metadata parity too');
  assert.deepEqual({ ...staleBody.resumeHistoryViewProof }, {
    ...expectedProof, orderingRevision: persistedAfter.revision,
  }, 'the target names the CURRENT persisted namespace of the actual row source');
  assert.equal(Object.hasOwn(stale.__resultMetadata, 'historyViewProofError'), false);

  // The repeat runs AFTER the rekey, so it must report the ADVANCED revision with the SAME captured
  // boot -- never the pre-rekey proof (snapshot semantics: a fresh read is a fresh namespace).
  const repeated = await withContext.request('buildSessionMessagesPageResponseFromRows', { ...payload });
  const repeatedBody = JSON.parse(repeated.__resultBuffer.toString('utf8'));
  assert.deepEqual({ ...repeatedBody.historyViewProof }, {
    ...expectedProof, orderingRevision: persistedAfter.revision,
  }, 'a repeated read reports the namespace it actually read');
  assert.deepEqual(repeatedBody.historyViewProof, staleBody.resumeHistoryViewProof,
    'the invalidation target and the next fresh read agree on the CURRENT namespace');
  assert.notEqual(repeatedBody.historyViewProof.orderingRevision, body.historyViewProof.orderingRevision,
    'the revision really advanced between the two reads');
  assert.equal(repeatedBody.historyViewProof.serverBootId, H1B_V4_BULK_BOOT_FOR_TEST,
    'the captured boot does not move across reads or caller mutation');
  assert.deepEqual(repeated.__resultMetadata.historyViewProof, repeatedBody.historyViewProof,
    'the repeated read keeps body/metadata parity');
  assert.deepEqual(repeatedBody.records.map((record) => record.recordKey),
    ['row:prompt-1', 'row:answer-1', 'row:prompt-2', 'row:answer-2']);

  // Explicit terminal teardown invokes the SAME two wrappers the t.after hooks use -- no duplicate or
  // divergent cleanup path. It is idempotent: the shared close is memoized and each helper cleanup is
  // guarded by its own `cleaned` flag, so the later hooks resolve immediately.
  await cleanupRoot(resources, cleanup);
  await cleanupRoot(nullResources, nullCleanup);
});

// ===========================================================================
// HTTP V2 selected-base namespace observation through the REAL bulk child
// (TESTS-FIRST).
//
// The bulk child runs the SAME existing `buildSessionMessagesPageResponseFromRows` op, whose
// V2 branch now delegates to lib/conversation-page-v2.js#runWorkerOp. That producer's declared
// arity is two today, so the client's captured bootstrap is dropped on the floor and the
// observation is missing -- this file's causal RED. The fixture/child-exit/cleanup helpers are
// the already-qualified h1bV4Bulk* ones, reused UNCHANGED; no copied 300-line world and no
// cross-root shared-client ceremony is added.
// ===========================================================================

const H1B_V2_BULK_VIEW_FOR_TEST = 'conversation-v2';
const H1B_V2_BULK_PROOF_KEYS_FOR_TEST = [
  'version', 'serverBootId', 'storeEpoch', 'canonicalSessionId',
  'view', 'population', 'historyLifetimeId', 'orderingRevision',
];
const H1B_V2_BULK_OBSERVATION_FIELDS_FOR_TEST = [
  'historyViewProof', 'historyViewProofError', 'resumeHistoryViewProof', 'resumeHistoryViewProofError',
];
const H1B_V2_BULK_TEXTS_FOR_TEST = [
  'Synthetic bulk prompt one.', 'Synthetic bulk answer one.',
  'Synthetic bulk prompt two.', 'Synthetic bulk answer two.',
];

// A REAL second-connection writer over one of this world's own files, in the OWNED lifecycle shape
// the shared cleanup already understands: acquisition is flagged uncertain BEFORE construction, the
// reference is assigned the moment it exists, and both are cleared only after its native
// open === false has been OBSERVED. A close that cannot be proven keeps the owner reference and the
// uncertainty (so the root is retained). The body and the close are attempted INDEPENDENTLY: one
// failure is rethrown as the ORIGINAL error, two become an AggregateError carrying both.
function h1bV2BulkOwnedWriterForTest(resources, dbPath, run) {
  const Database = require('better-sqlite3');
  resources.writerAcquisitionUncertain = true;
  const writer = new Database(dbPath);
  resources.writer = writer;
  const failures = [];
  try {
    writer.pragma('journal_mode = WAL');
    run(writer);
  } catch (error) {
    failures.push(error);
  }
  try {
    writer.close();
  } catch (error) {
    failures.push(error);
  }
  if (writer.open) {
    failures.push(new Error('the v2 bulk control writer is still open after close()'));
  } else {
    resources.writer = null;
    resources.writerAcquisitionUncertain = false;
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'v2 bulk control writer lifecycle failed');
}

test('v2 bulk: the real bulk child serves the producer bytes plus the transferred own metadata for the client-captured boot, and a context-less client keeps the exact old shape', async (t) => {
  // The test owns the lifecycle object, and its cleanup is registered BEFORE the fixture
  // acquires the directory/writer or any real bulk child is forked.
  const resources = h1bV4BulkResourcesForTest();
  const cleanup = h1bV4BulkCleanupForTest(resources, 'v2-page');
  t.after(cleanup);

  const fixture = h1bV4BulkFixtureForTest('v2-page', resources);
  const reader = fixture.openReader();
  const persisted = h1bV4BulkPersistedNamespaceForTest(reader, fixture.sessionId);
  assert.match(persisted.epoch, /^[0-9a-f]{32}$/, 'the fixture carries its real persisted store epoch');
  assert.match(persisted.lifetime, /^[0-9a-f]{32}$/, 'the real commit born a history lifetime');
  assert.strictEqual(persisted.revision, '2', 'a real first commit births revision two');

  const context = { serverBootId: H1B_V4_BULK_BOOT_FOR_TEST };
  const withContext = createBulkReadServiceClient({
    idleMs: 30_000,
    historyReaderContext: context,
    forkFn: h1bV4BulkCapturingForkForTest(resources),
  });
  const withoutContext = createBulkReadServiceClient({
    idleMs: 30_000,
    forkFn: h1bV4BulkCapturingForkForTest(resources),
  });
  resources.clients.push(withContext, withoutContext);
  resources.startupUncertain = true;
  await withContext.start();
  await withoutContext.start();
  resources.startupUncertain = false;
  assert.strictEqual(resources.childExits.length, 2,
    'both real bulk children were forked with their exit observations registered before any request');
  // Caller mutation AFTER construction: the capture point under test is the constructor.
  context.serverBootId = H1B_V4_BULK_BOOT_FORGED_FOR_TEST;

  const payload = {
    contractVersion: 2,
    dbPath: fixture.dbPath,
    rowSourceId: fixture.sessionId,
    sessionId: 'requested-alias',
    mode: 'messages',
    limit: 20,
    streamEvents: [],
    skipStreamTail: true,
    extra: {
      settled: true,
      readiness: { reason: 'complete' },
      observedAt: '2026-10-15T00:00:00.000Z',
      callerFeature: 'kept',
      historyViewProof: { version: 1, view: 'forged' },
      historyViewProofError: 'forged_error',
      resumeHistoryViewProof: { version: 1, view: 'forged' },
      resumeHistoryViewProofError: 'forged_error',
    },
    serverBootId: H1B_V4_BULK_BOOT_FORGED_FOR_TEST,
    ...forgedHistoryReaderPayloadForTest(H1B_V4_BULK_BOOT_FORGED_FOR_TEST),
  };
  const expectedProof = {
    version: 1,
    serverBootId: H1B_V4_BULK_BOOT_FOR_TEST,
    storeEpoch: persisted.epoch,
    canonicalSessionId: fixture.sessionId,
    view: H1B_V2_BULK_VIEW_FOR_TEST,
    population: 'materialized',
    historyLifetimeId: persisted.lifetime,
    orderingRevision: persisted.revision,
  };

  const result = await withContext.request('buildSessionMessagesPageResponseFromRows', { ...payload });
  assert.ok(withContext.getStatus().pid > 0, 'a real bulk child process ran the V2 request');
  assert.ok(Buffer.isBuffer(result.__resultBuffer), 'the bulk service answered with transferred bytes');
  const body = JSON.parse(result.__resultBuffer.toString('utf8'));

  // The REAL SQL content first: this producer already served this page before any observation.
  assert.strictEqual(body.contractVersion, 2);
  assert.strictEqual(body.result.status, 'ok');
  assert.deepStrictEqual(body.messages.map((message) => message.recordKey),
    ['conversation-v2:prompt-1', 'conversation-v2:answer-1',
      'conversation-v2:prompt-2', 'conversation-v2:answer-2'],
    'the four real native fixture rows are served deterministically');
  assert.deepStrictEqual(body.messages.map((message) => message.text), H1B_V2_BULK_TEXTS_FOR_TEST);
  assert.strictEqual(body.total, 4);
  assert.strictEqual(body.streamEventCount, 0);

  // ... then the conditional observation under the CLIENT-captured boot, never the forged payload.
  assert.strictEqual(Object.hasOwn(body, 'historyViewProof'), true,
    'the transferred body carries an own historyViewProof');
  assert.deepStrictEqual(Object.keys(body.historyViewProof), H1B_V2_BULK_PROOF_KEYS_FOR_TEST,
    'exactly the eight persisted scalars, in order');
  assert.deepStrictEqual({ ...body.historyViewProof }, expectedProof,
    'the captured boot plus the real persisted SQL values -- never the forged request fields');
  assert.strictEqual(Object.hasOwn(body, 'resumeHistoryViewProof'), false);
  assert.strictEqual(Object.hasOwn(body, 'historyViewProofError'), false);
  assert.strictEqual(Object.isFrozen(body.historyViewProof), false,
    'a JSON-decoded proof is an ordinary non-frozen object -- freeze is not a wire property');
  assert.strictEqual(body.callerFeature, 'kept', 'every other caller extra field stays a feature');

  const metadata = result.__resultMetadata;
  assert.ok(metadata && typeof metadata === 'object', 'the bulk transport preserves the worker metadata');
  assert.strictEqual(Object.hasOwn(metadata, 'rangeMetrics'), false,
    'the V2 metadata is not the V3 rangeMetrics shape');
  assert.deepStrictEqual(Object.keys(metadata).sort(), ['historyViewProof', 'protocolFieldDrops', 'settled'],
    'the two existing keys plus the one conditional observation');
  assert.strictEqual(metadata.settled, true);
  assert.deepStrictEqual(metadata.protocolFieldDrops, []);
  assert.deepStrictEqual({ ...metadata.historyViewProof }, { ...body.historyViewProof },
    'the transferred body and the own metadata agree on the observation');

  // The inner thread really captured the client's boot -- the existing drain contract witnesses it.
  const drained = await withContext.request('drain', {});
  assert.strictEqual(drained.ok, true, 'the existing drain op stays usable');
  assert.deepStrictEqual(drained.historyReaderContext, { serverBootId: H1B_V4_BULK_BOOT_FOR_TEST },
    'the inner thread captured exactly the client constructor boot, never the forged payload boot');

  // A repeated request keeps both the content and the observation.
  const repeated = await withContext.request('buildSessionMessagesPageResponseFromRows', { ...payload });
  assert.deepStrictEqual(JSON.parse(repeated.__resultBuffer.toString('utf8')), body,
    'a repeated bulk request serves the same content');
  assert.deepStrictEqual(repeated.__resultMetadata, metadata, 'and the same observation');

  // The context-less client keeps the exact legacy shape even with forged payload/extra fields.
  const plain = await withoutContext.request('buildSessionMessagesPageResponseFromRows', { ...payload });
  const plainBody = JSON.parse(plain.__resultBuffer.toString('utf8'));
  const expectedPlainBody = { ...body };
  for (const field of H1B_V2_BULK_OBSERVATION_FIELDS_FOR_TEST) delete expectedPlainBody[field];
  assert.deepStrictEqual(plainBody, expectedPlainBody,
    'the context-less client serves the exact same legacy page');
  assert.strictEqual(H1B_V2_BULK_OBSERVATION_FIELDS_FOR_TEST
    .some((field) => Object.hasOwn(plain.__resultMetadata, field)), false,
    'nor any observation field in its metadata, even with forged payload fields');
  assert.deepStrictEqual(Object.keys(plain.__resultMetadata).sort(),
    ['protocolFieldDrops', 'settled'], 'the context-less metadata keeps its exact legacy two keys');
  assert.deepStrictEqual(await withoutContext.request('ping', { ts: 63 }), { pong: true, ts: 63 },
    'the context-less client keeps its exact old ping shape');

  // The PLAIN-SENTINEL IPC path with a QUALIFIED namespace, BEFORE any deletion: a stale-generation
  // request over the still-complete store must transport the exact persisted eight-scalar target,
  // keep the old empty/staleCursor/staleField keys, and carry target-only vocabulary (no served
  // field, no error marker). The post-deletion null controls below cannot prove this on their own.
  const stalePayload = {
    ...payload,
    cursorContext: { sessionId: fixture.sessionId, identity: null, generation: 999 },
  };
  const qualifiedTarget = await withContext.request('buildSessionMessagesPageResponseFromRows', {
    ...stalePayload,
  });
  assert.ok(!Buffer.isBuffer(qualifiedTarget),
    'a stale result is the plain sentinel, never a transferred byte body');
  assert.strictEqual(qualifiedTarget.empty, true);
  assert.strictEqual(qualifiedTarget.staleCursor, true);
  assert.strictEqual(qualifiedTarget.staleField, 'generation');
  assert.deepStrictEqual(Object.keys(qualifiedTarget).sort(),
    ['empty', 'resumeHistoryViewProof', 'staleCursor', 'staleField'],
    'target-only vocabulary: the old keys plus the target, nothing else');
  assert.deepStrictEqual({ ...qualifiedTarget.resumeHistoryViewProof }, expectedProof,
    'the exact persisted eight-scalar target survives the real bulk IPC transport');
  assert.strictEqual(qualifiedTarget.resumeHistoryViewProof.canonicalSessionId, fixture.sessionId);
  assert.strictEqual(Object.hasOwn(qualifiedTarget, 'historyViewProof'), false,
    'a target carries no served field');
  assert.strictEqual(Object.hasOwn(qualifiedTarget, 'resumeHistoryViewProofError'), false,
    'nor an error marker');
  assert.strictEqual(qualifiedTarget.resumeHistoryViewProofError, undefined);

  const plainQualifiedTarget = await withoutContext.request('buildSessionMessagesPageResponseFromRows', {
    ...stalePayload,
  });
  assert.strictEqual(plainQualifiedTarget.staleCursor, true);
  assert.strictEqual(Object.hasOwn(plainQualifiedTarget, 'resumeHistoryViewProof'), false,
    'a context-less client never gains a target');
  assert.strictEqual(Object.hasOwn(plainQualifiedTarget, 'historyViewProof'), false);

  // A REAL deletion on the SAME native root (owned writer: uncertainty raised before construction,
  // reference cleared only after its native open === false was observed): the completed page keeps
  // every native row with an own-null observation in body AND metadata, and the stale target is an
  // own null with no marker. No second world, no shared-helper change.
  h1bV2BulkOwnedWriterForTest(resources, fixture.dbPath,
    (writer) => writer.prepare('DELETE FROM conversation_store_epoch_v2 WHERE id=1').run());
  const unqualified = await withContext.request('buildSessionMessagesPageResponseFromRows', { ...payload });
  const unqualifiedBody = JSON.parse(unqualified.__resultBuffer.toString('utf8'));
  assert.strictEqual(unqualifiedBody.messages.length, 4, 'every real native row is still served');
  assert.deepStrictEqual(unqualifiedBody.messages.map((message) => message.recordKey),
    ['conversation-v2:prompt-1', 'conversation-v2:answer-1',
      'conversation-v2:prompt-2', 'conversation-v2:answer-2']);
  assert.strictEqual(Object.hasOwn(unqualifiedBody, 'historyViewProof'), true);
  assert.strictEqual(unqualifiedBody.historyViewProof, null,
    'a missing namespace is an own null, never a marker');
  assert.strictEqual(Object.hasOwn(unqualifiedBody, 'historyViewProofError'), false);
  assert.strictEqual(unqualified.__resultMetadata.historyViewProof, null, 'metadata parity for the null');
  assert.strictEqual(Object.hasOwn(unqualified.__resultMetadata, 'historyViewProofError'), false);

  const nullTarget = await withContext.request('buildSessionMessagesPageResponseFromRows', {
    ...stalePayload,
  });
  assert.strictEqual(nullTarget.staleCursor, true);
  assert.strictEqual(nullTarget.staleField, 'generation');
  assert.strictEqual(Object.hasOwn(nullTarget, 'resumeHistoryViewProof'), true);
  assert.strictEqual(nullTarget.resumeHistoryViewProof, null);
  assert.strictEqual(Object.hasOwn(nullTarget, 'resumeHistoryViewProofError'), false,
    'a missing namespace is not a getter failure');
  assert.strictEqual(Object.hasOwn(nullTarget, 'historyViewProof'), false);

  assert.deepStrictEqual(await withContext.request('ping', { ts: 64 }), { pong: true, ts: 64 },
    'the qualified client still pings after the deletion control');

  await cleanup();
});
