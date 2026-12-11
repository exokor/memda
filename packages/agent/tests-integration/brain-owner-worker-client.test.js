'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  BrainOwnerWorkerClient,
  getSharedBrainOwnerClient,
  setSharedBrainOwnerClient,
} = require('../lib/brain-owner-worker-client');
const REAL_WORKER_PATH = path.resolve(__dirname, '..', 'workers', 'brain-owner-worker.js');

// The owner queue is deliberately a pure seam so admission/fairness decisions can
// be exercised without a real SQLite mutation or a wall-clock assertion.
const { BrainOwnerWorkQueue } = require('../lib/brain-owner-work-queue');
const runtimeExecutionContext = require('../lib/runtime-execution-context');
// Causal waits on state the owner reports, never on elapsed time.
const { waitFor } = require('../../../tools/wait-for');
const { fork } = require('node:child_process');

function makeFakeWorker(script) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-brain-worker-client-'));
  const workerPath = path.join(dir, 'fake-worker.js');
  fs.writeFileSync(workerPath, script);
  return {
    workerPath,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeFakeProcess(script) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-brain-owner-process-fixture-'));
  const workerPath = path.join(dir, 'fake-owner-process.js');
  fs.writeFileSync(workerPath, script);
  return {
    workerPath,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

const ECHO_WORKER = `
  const { parentPort, workerData } = require('node:worker_threads');
  let completed = 0;
  parentPort.postMessage({
    type: 'ready',
    status: { ready: true, dbPath: workerData.dbPath, rssBytes: process.memoryUsage().rss },
  });
  parentPort.on('message', (msg) => {
    if (msg.type === 'close') {
      parentPort.postMessage({ type: 'closed' });
      parentPort.close();
      return;
    }
    if (msg.type !== 'request') return;
    if (msg.op === 'fail') {
      parentPort.postMessage({
        type: 'response',
        requestId: msg.requestId,
        error: { message: 'forced failure', code: 'E_FORCED' },
      });
      return;
    }
    completed += 1;
    parentPort.postMessage({
      type: 'status',
      status: { ready: true, completed, pending: 0, active: null },
    });
    parentPort.postMessage({
      type: 'response',
      requestId: msg.requestId,
      result: {
        op: msg.op,
        payload: msg.payload || null,
        dbPath: workerData.dbPath,
        dataDir: process.env.MEMDA_DATA_DIR || null,
        storageEnv: {
          backend: process.env.MEMDA_DB_BACKEND || null,
          sample: process.env.MEMDA_DB_SHADOW_SAMPLE || null,
          ops: process.env.MEMDA_DB_SHADOW_OPS || null,
          allowWildcard: process.env.MEMDA_DB_SHADOW_ALLOW_WILDCARD || null,
          durableOps: process.env.MEMDA_DB_SHADOW_DURABLE_OPS || null,
          pgUrl: process.env.MEMDA_DB_PG_URL || null,
          replay: process.env.MEMDA_DB_SHADOW_REPLAY || null,
        },
      },
    });
  });
`;

const HANG_WORKER = `
  const { parentPort } = require('node:worker_threads');
  parentPort.postMessage({ type: 'ready', status: { ready: true } });
  parentPort.on('message', (msg) => {
    if (msg.type === 'close') {
      parentPort.postMessage({ type: 'closed' });
      parentPort.close();
    }
  });
`;

const NEVER_READY_WORKER = `
  setInterval(() => {}, 1000);
`;

const HELD_READY_WORKER = `
  const { parentPort } = require('node:worker_threads');
  parentPort.postMessage({ type: 'held-ready' });
  parentPort.on('message', (msg) => {
    if (msg.type === 'release-ready') {
      parentPort.postMessage({ type: 'ready', status: { ready: true } });
      return;
    }
    if (msg.type === 'close') {
      parentPort.postMessage({ type: 'closed' });
      parentPort.close();
      return;
    }
    if (msg.type === 'request') {
      parentPort.postMessage({ type: 'response', requestId: msg.requestId, result: { requestId: msg.requestId } });
    }
  });
`;

const REPLACEMENT_HOLD_RESPONSE_WORKER = `
  const { parentPort } = require('node:worker_threads');
  parentPort.postMessage({ type: 'ready', status: { ready: true, owner: 'replacement' } });
  let pendingRequestId = null;
  parentPort.on('message', (msg) => {
    if (msg.type === 'request') {
      pendingRequestId = msg.requestId;
      parentPort.postMessage({ type: 'received', requestId: msg.requestId });
    }
    if (msg.type === 'release-response' && pendingRequestId != null) {
      parentPort.postMessage({ type: 'response', requestId: pendingRequestId, result: { from: 'replacement' } });
      pendingRequestId = null;
    }
    if (msg.type === 'close') {
      parentPort.postMessage({ type: 'closed' });
      parentPort.close();
    }
  });
`;

test('owner startup is deadline-bounded and terminates a never-ready worker', async () => {
  const fake = makeFakeWorker(NEVER_READY_WORKER);
  const client = new BrainOwnerWorkerClient({
    dbPath: '/tmp/example-memda-brain.db',
    workerPath: fake.workerPath,
    /* timing-keep: one-sided: the never-ready worker cannot post ready, so only the startup timer can settle start() */
    startupTimeoutMs: 100,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    await assert.rejects(
      client.start(),
      (error) => error.code === 'MEMDA_BRAIN_OWNER_WORKER_START_TIMEOUT',
    );
    assert.equal(client.getStatus().ready, false);
  } finally {
    await client.close();
    fake.cleanup();
  }
});

test('retired owner events cannot mutate or settle the replacement client generation', async () => {
  const retiredFixture = makeFakeWorker(HELD_READY_WORKER);
  const replacementFixture = makeFakeWorker(REPLACEMENT_HOLD_RESPONSE_WORKER);
  const logMessages = [];
  let schemaMoved = 0;
  const client = new BrainOwnerWorkerClient({
    dbPath: '/tmp/example-generation-fence.db', workerPath: retiredFixture.workerPath,
    logger: { log(message) { logMessages.push(message); }, warn() {}, error(message) { logMessages.push(message); } },
    onSchemaMoved() { schemaMoved += 1; },
  });
  let retiredWorker;
  let replacementWorker;
  let retiredOriginalTerminate;
  let replacementTerminate;
  let request;
  try {
    const retiredStartup = client.start();
    retiredWorker = client._worker;
    await new Promise((resolve) => retiredWorker.once('message', (msg) => {
      if (msg?.type === 'held-ready') resolve();
    }));

    // Hold physical retirement so late events can be delivered in a controlled
    // order after the replacement is current and has admitted a request.
    retiredOriginalTerminate = retiredWorker.terminate.bind(retiredWorker);
    retiredWorker.terminate = () => Promise.resolve(0);
    retiredWorker.emit('error', Object.assign(new Error('retired startup failed'), { code: 'RETIRED_START_FAILED' }));
    await assert.rejects(retiredStartup, (error) => error.code === 'RETIRED_START_FAILED');

    client.workerPath = replacementFixture.workerPath;
    const replacementStartup = client.start();
    replacementWorker = client._worker;
    replacementTerminate = replacementWorker.terminate.bind(replacementWorker);
    await new Promise((resolve) => replacementWorker.once('message', (msg) => {
      if (msg?.type === 'ready') resolve();
    }));
    assert.equal(await replacementStartup, client);
    const replacementGeneration = client._ownerGeneration;
    request = client.request('setKv', { key: 'replacement', value: 'must-settle' });
    const requestOutcome = request.then((result) => ({ result }), (error) => ({ error }));
    const received = await new Promise((resolve) => replacementWorker.on('message', (msg) => {
      if (msg?.type === 'received') resolve(msg);
    }));
    assert.equal(client._pending.has(received.requestId), true);

    retiredWorker.emit('message', { type: 'status', status: { owner: 'retired', ready: false } });
    assert.equal(client._worker, replacementWorker);
    assert.equal(client.getStatus().ready, true);
    assert.equal(client.getStatus().owner, 'replacement');

    retiredWorker.emit('message', { type: 'closed' });
    assert.equal(client._closed, false);
    assert.equal(client.getStatus().ready, true);

    retiredWorker.emit('message', { type: 'fatal', code: 'RETIRED_FATAL', message: 'late retired fatal' });
    assert.equal(client._pending.has(received.requestId), true);
    assert.equal(client.getStatus().pendingClientBytes > 0, true);

    // The response intentionally omits ownerGeneration to cover legacy frames;
    // worker identity must fence it before it can settle the replacement id.
    retiredWorker.emit('message', { type: 'response', requestId: received.requestId, result: { from: 'retired' } });
    assert.equal(client._pending.has(received.requestId), true);

    retiredWorker.emit('message', { type: 'schema-moved', bootVersion: 1, nowVersion: 2 });
    retiredWorker.emit('message', { type: 'log', level: 'error', message: 'retired log' });
    assert.equal(schemaMoved, 0);
    assert.equal(logMessages.some((message) => message.includes('retired')), false);

    retiredWorker.emit('error', Object.assign(new Error('late retired error'), { code: 'RETIRED_ERROR' }));
    assert.equal(client._worker, replacementWorker);
    assert.equal(client.getStatus().ready, true);
    assert.equal(client._pending.has(received.requestId), true);

    retiredWorker.emit('exit', 1);
    assert.equal(client._worker, replacementWorker);
    assert.equal(client._ownerGeneration, replacementGeneration);
    assert.equal(client.getStatus().ready, true);
    assert.equal(client._pending.has(received.requestId), true);

    replacementWorker.postMessage({ type: 'release-response' });
    assert.deepEqual(await requestOutcome, { result: { from: 'replacement' } });
    assert.equal(client.getStatus().pendingClientRequests, 0);
    assert.equal(client.getStatus().pendingClientBytes, 0);
  } finally {
    if (retiredWorker && retiredOriginalTerminate) {
      retiredWorker.terminate = retiredOriginalTerminate;
      await retiredOriginalTerminate().catch(() => {});
    }
    await client.close({ timeoutMs: 0 }).catch(() => {});
    if (replacementWorker && replacementTerminate) await replacementTerminate().catch(() => {});
    retiredFixture.cleanup();
    replacementFixture.cleanup();
    await request?.catch(() => {});
  }
});

test('BrainOwnerWorkerClient admits and bounds requests while owner readiness is explicitly held', async () => {
  const fake = makeFakeWorker(HELD_READY_WORKER);
  const client = new BrainOwnerWorkerClient({
    dbPath: '/tmp/example-held-ready-owner.db',
    workerPath: fake.workerPath,
    maxPendingRequests: 1,
    maxPendingBytes: 1024,
    logger: { log() {}, warn() {}, error() {} },
  });
  let second;
  const frames = [];
  try {
    const first = client.request('setKv', { key: 'first', value: 'retained-during-startup' });
    await new Promise((resolve) => client._worker.once('message', (msg) => {
      if (msg?.type === 'held-ready') resolve();
    }));
    second = client.request('setKv', { key: 'second', value: 'must-not-be-retained' });
    const status = client.getStatus();
    assert.equal(status.pendingClientRequests, 1);
    assert.ok(status.pendingClientBytes > 0);
    await assert.rejects(second, (error) => error.code === 'MEMDA_BRAIN_OWNER_QUEUE_FULL');
    const post = client._worker.postMessage.bind(client._worker);
    client._worker.postMessage = (frame) => { frames.push(frame); return post(frame); };
    client._worker.postMessage({ type: 'release-ready' });
    assert.deepEqual(await first, { requestId: 1 });
    const bootstrapIndex = frames.findIndex((frame) => frame.type === 'bootstrap');
    const requestIndex = frames.findIndex((frame) => frame.type === 'request');
    assert.ok(bootstrapIndex >= 0 && requestIndex > bootstrapIndex);
    assert.equal(frames[bootstrapIndex].ownerGeneration, frames[requestIndex].ownerGeneration);
  } finally {
    client._worker?.postMessage({ type: 'release-ready' });
    await second?.catch(() => {});
    await client.close().catch(() => {});
    fake.cleanup();
  }
});

test('BrainOwnerWorkerClient abort before startup readiness releases payload and sends no request frame', async () => {
  const fake = makeFakeWorker(HELD_READY_WORKER);
  const client = new BrainOwnerWorkerClient({ dbPath: '/tmp/example-abort-held-owner.db', workerPath: fake.workerPath });
  const controller = new AbortController();
  const runtimeController = new AbortController();
  const frames = [];
  let request;
  try {
    request = runtimeExecutionContext.run(
      { signal: runtimeController.signal },
      () => client.request('setKv', { key: 'held', value: 'abort' }, { signal: controller.signal }),
    );
    await new Promise((resolve) => client._worker.once('message', (msg) => {
      if (msg?.type === 'held-ready') resolve();
    }));
    const pending = client._pending.values().next().value;
    const post = client._worker.postMessage.bind(client._worker);
    client._worker.postMessage = (frame) => { frames.push(frame); return post(frame); };
    runtimeController.abort();
    await assert.rejects(request, (error) => error.outcome === 'cancelled_before_start');
    assert.equal(pending.payload, null);
    assert.equal(client.getStatus().pendingClientBytes, 0);
    client._worker.postMessage({ type: 'release-ready' });
    await new Promise((resolve) => client._worker.once('message', (msg) => {
      if (msg?.type === 'ready') resolve();
    }));
    assert.equal(frames.some((frame) => frame.type === 'request'), false);
  } finally {
    client._worker?.postMessage({ type: 'release-ready' });
    await client.close({ timeoutMs: 0 }).catch(() => {});
    fake.cleanup();
  }
});

test('BrainOwnerWorkerClient abort after send reports uncertain outcome and cancels the sent generation', async () => {
  const frames = [];
  const fake = makeFakeWorker(`
    const { parentPort } = require('node:worker_threads');
    parentPort.postMessage({ type: 'ready', status: { ready: true } });
    parentPort.on('message', (msg) => {
      if (msg.type === 'request') parentPort.postMessage({ type: 'received', requestId: msg.requestId });
      if (msg.type === 'cancel') {
        parentPort.postMessage({ type: 'response', requestId: msg.requestId, result: { late: true } });
        parentPort.postMessage({ type: 'cancel-ack' });
      }
      if (msg.type === 'close') { parentPort.postMessage({ type: 'closed' }); parentPort.close(); }
    });
  `);
  const client = new BrainOwnerWorkerClient({ dbPath: '/tmp/example-abort-sent-owner.db', workerPath: fake.workerPath });
  const controller = new AbortController();
  try {
    await client.start();
    const worker = client._worker;
    const post = worker.postMessage.bind(worker);
    worker.postMessage = (frame) => { frames.push(frame); return post(frame); };
    const received = new Promise((resolve) => worker.on('message', (msg) => {
      if (msg?.type === 'received') resolve(msg);
    }));
    const cancelAck = new Promise((resolve) => worker.on('message', (msg) => {
      if (msg?.type === 'cancel-ack') resolve();
    }));
    const request = client.request('setKv', { key: 'sent', value: 'abort' }, { signal: controller.signal });
    const sent = await received;
    controller.abort();
    await assert.rejects(request, (error) => error.outcome === 'commit_unknown');
    await cancelAck;
    const requestFrame = frames.find((frame) => frame.type === 'request' && frame.requestId === sent.requestId);
    const cancelFrame = frames.find((frame) => frame.type === 'cancel' && frame.requestId === sent.requestId);
    assert.ok(requestFrame);
    assert.equal(cancelFrame.ownerGeneration, requestFrame.ownerGeneration);
    assert.equal(client.getStatus().pendingClientRequests, 0);
    assert.equal(client.getStatus().pendingClientBytes, 0);
    assert.equal(client._pending.size, 0);
  } finally {
    await client.close({ timeoutMs: 0 }).catch(() => {});
    fake.cleanup();
  }
});

test('BrainOwnerWorkerClient releases retained accounting when startup fails', async () => {
  const fake = makeFakeWorker(`
    const { parentPort } = require('node:worker_threads');
    parentPort.postMessage({ type: 'fatal', code: 'STARTUP_BROKE', message: 'startup broke' });
  `);
  const client = new BrainOwnerWorkerClient({ dbPath: '/tmp/example-start-failure-owner.db', workerPath: fake.workerPath });
  try {
    await assert.rejects(client.request('setKv', { key: 'held', value: 'failure' }), (error) => error.code === 'STARTUP_BROKE');
    assert.equal(client.getStatus().pendingClientRequests, 0);
    assert.equal(client.getStatus().pendingClientBytes, 0);
  } finally {
    await client.close().catch(() => {});
    fake.cleanup();
  }
});

test('BrainOwnerWorkerClient applies aggregate byte admission while owner readiness is held', async () => {
  const fake = makeFakeWorker(HELD_READY_WORKER);
  const payload = { key: 'same', value: 'x'.repeat(700) };
  const bytes = Buffer.byteLength(JSON.stringify({ op: 'setKv', payload }));
  assert.ok(bytes < 1024 && bytes * 2 > 1024);
  const client = new BrainOwnerWorkerClient({
    dbPath: '/tmp/example-held-byte-owner.db', workerPath: fake.workerPath,
    maxPendingRequests: 4, maxPendingBytes: 1024,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    const first = client.request('setKv', payload);
    await new Promise((resolve) => client._worker.once('message', (msg) => {
      if (msg?.type === 'held-ready') resolve();
    }));
    assert.equal(client.getStatus().pendingClientBytes, bytes);
    await assert.rejects(client.request('setKv', payload), (error) => error.code === 'MEMDA_BRAIN_OWNER_QUEUE_FULL');
    assert.equal(client.getStatus().pendingClientRequests, 1);
    assert.equal(client.getStatus().pendingClientBytes, bytes);
    client._worker.postMessage({ type: 'release-ready' });
    await first;
  } finally {
    client._worker?.postMessage({ type: 'release-ready' });
    await client.close().catch(() => {});
    fake.cleanup();
  }
});

test('BrainOwnerWorkerClient rejects invalid, expired, and already-aborted requests before spawning owner', async () => {
  const fake = makeFakeWorker(HELD_READY_WORKER);
  const client = new BrainOwnerWorkerClient({ dbPath: '/tmp/example-invalid-owner.db', workerPath: fake.workerPath, maxIpcBytes: 1024 });
  const cyclic = {};
  cyclic.self = cyclic;
  const controller = new AbortController();
  controller.abort();
  try {
    await assert.rejects(client.request('setKv', cyclic), (error) => error.code === 'MEMDA_BRAIN_OWNER_IPC_INVALID');
    await assert.rejects(
      client.request('setKv', { value: 'x'.repeat(2048) }),
      (error) => error.code === 'MEMDA_BRAIN_OWNER_IPC_TOO_LARGE',
    );
    await assert.rejects(
      client.request('setKv', {}, { signal: controller.signal }),
      (error) => error.outcome === 'cancelled_before_start',
    );
    await assert.rejects(
      runtimeExecutionContext.run({ deadlineAt: Date.now() - 1 }, () => client.request('setKv', {})),
      (error) => error.code === 'MEMDA_BRAIN_OWNER_DEADLINE_EXCEEDED',
    );
    assert.equal(client._worker, null);
    assert.equal(client.getStatus().pendingClientRequests, 0);
    assert.equal(client.getStatus().pendingClientBytes, 0);
  } finally {
    await client.close().catch(() => {});
    fake.cleanup();
  }
});

test('BrainOwnerWorkerClient releases admission when startup throws synchronously', async () => {
  const fake = makeFakeWorker(HELD_READY_WORKER);
  const client = new BrainOwnerWorkerClient({ dbPath: '/tmp/example-sync-start-owner.db', workerPath: fake.workerPath });
  client.start = () => { throw new Error('synchronous startup failure'); };
  try {
    await assert.rejects(client.request('setKv', { key: 'sync', value: 'failure' }), /synchronous startup failure/);
    assert.equal(client.getStatus().pendingClientRequests, 0);
    assert.equal(client.getStatus().pendingClientBytes, 0);
  } finally {
    await client.close().catch(() => {});
    fake.cleanup();
  }
});

test('BrainOwnerWorkerClient releases admission when readiness resolves without a live worker', async () => {
  const fake = makeFakeWorker(HELD_READY_WORKER);
  const client = new BrainOwnerWorkerClient({ dbPath: '/tmp/example-missing-worker-owner.db', workerPath: fake.workerPath });
  client.start = () => Promise.resolve(client);
  try {
    await assert.rejects(client.request('setKv', { key: 'missing', value: 'worker' }), (error) => error.code === 'MEMDA_BRAIN_OWNER_WORKER_CLOSED');
    assert.equal(client.getStatus().pendingClientRequests, 0);
    assert.equal(client.getStatus().pendingClientBytes, 0);
  } finally {
    await client.close().catch(() => {});
    fake.cleanup();
  }
});

test('BrainOwnerWorkerClient uses one request timeout across held startup and never sends late work', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const fake = makeFakeWorker(HELD_READY_WORKER);
  const client = new BrainOwnerWorkerClient({
    dbPath: '/tmp/example-timeout-owner.db', workerPath: fake.workerPath,
    requestTimeoutMs: 1000, startupTimeoutMs: 5000,
    logger: { log() {}, warn() {}, error() {} },
  });
  let request;
  try {
    request = client.request('setKv', { key: 'held', value: 'timeout' });
    await new Promise((resolve) => client._worker.once('message', (msg) => {
      if (msg?.type === 'held-ready') resolve();
    }));
    t.mock.timers.tick(999);
    assert.equal(client.getStatus().pendingClientRequests, 1);
    t.mock.timers.tick(1);
    await assert.rejects(request, (error) => error.code === 'MEMDA_BRAIN_OWNER_TIMEOUT' && error.outcome === 'cancelled_before_start');
    assert.equal(client.getStatus().pendingClientRequests, 0);
    assert.equal(client.getStatus().pendingClientBytes, 0);
    t.mock.timers.reset();
    client._worker.postMessage({ type: 'release-ready' });
    await new Promise((resolve) => client._worker.once('message', (msg) => {
      if (msg?.type === 'ready') resolve();
    }));
    assert.equal(client._pending.size, 0);
  } finally {
    t.mock.timers.reset();
    client._worker?.postMessage({ type: 'release-ready' });
    await client.close({ timeoutMs: 0 }).catch(() => {});
    fake.cleanup();
  }
});

test('BrainOwnerWorkerClient releases retained payload immediately when closed during startup', async () => {
  const fake = makeFakeWorker(HELD_READY_WORKER);
  const client = new BrainOwnerWorkerClient({ dbPath: '/tmp/example-close-held-owner.db', workerPath: fake.workerPath });
  let request;
  try {
    request = client.request('setKv', { key: 'held', value: 'close' });
    await new Promise((resolve) => client._worker.once('message', (msg) => {
      if (msg?.type === 'held-ready') resolve();
    }));
    const pending = client._pending.values().next().value;
    assert.ok(pending.payload);
    const closing = client.close({ timeoutMs: 0 });
    assert.equal(client.getStatus().pendingClientRequests, 0);
    assert.equal(client.getStatus().pendingClientBytes, 0);
    assert.equal(pending.payload, null);
    await assert.rejects(request, /closed before request start/);
    await closing;
  } finally {
    await client.close({ timeoutMs: 0 }).catch(() => {});
    fake.cleanup();
  }
});

const EXIT_AFTER_REQUEST_WORKER = `
  const { parentPort } = require('node:worker_threads');
  parentPort.postMessage({ type: 'ready', status: { ready: true } });
  parentPort.on('message', (msg) => {
    if (msg.type === 'request') process.exit(0);
  });
`;

const ECHO_PROCESS = `
  let completed = 0;
  process.send({ type: 'ready', status: { ready: true } });
  process.on('message', (msg) => {
    if (msg.type === 'close') {
      process.send({ type: 'closed' }, () => process.disconnect());
      return;
    }
    if (msg.type !== 'request') return;
    completed += 1;
    process.send({ type: 'status', status: { ready: true, completed, pending: 0, active: null } });
    process.send({
      type: 'response',
      requestId: msg.requestId,
      result: { op: msg.op, payload: msg.payload || null, fixtureSecret: process.env.FIXTURE_SECRET || null },
    });
  });
`;

const HANG_PROCESS = `
  process.send({ type: 'ready', status: { ready: true } });
  process.on('message', (msg) => {
    if (msg.type === 'close') process.send({ type: 'closed' }, () => process.disconnect());
  });
`;

const EXIT_AFTER_REQUEST_PROCESS = `
  process.send({ type: 'ready', status: { ready: true } });
  process.on('message', (msg) => {
    if (msg.type === 'request') process.exit(0);
  });
`;

test('BrainOwnerWorkerClient sends typed requests and tracks status', async () => {
  const fake = makeFakeWorker(ECHO_WORKER);
  const client = new BrainOwnerWorkerClient({
    dbPath: '/tmp/example-memda-brain.db',
    workerPath: fake.workerPath,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    const inserted = await client.insertChatMessage({ role: 'user', content: 'hello' });
    assert.equal(inserted.op, 'insertChatMessage');
    assert.equal(inserted.payload.role, 'user');
    assert.equal(inserted.dbPath, '/tmp/example-memda-brain.db');
    assert.equal(inserted.dataDir, '/tmp');
    assert.deepEqual(inserted.storageEnv, {
      backend: 'sqlite',
      sample: '0',
      ops: null,
      allowWildcard: null,
      durableOps: null,
      pgUrl: null,
      replay: null,
    });

    const schedulerState = await client.upsertSchedulerJobState({ job_name: 'think', run_count: 1 });
    assert.equal(schedulerState.op, 'upsertSchedulerJobState');
    assert.equal(schedulerState.payload.job_name, 'think');

    const schedulerStates = await client.upsertSchedulerJobStates([
      { job_name: 'think', run_count: 2 },
      { job_name: 'tasks', run_count: 1 },
    ]);
    assert.equal(schedulerStates.op, 'upsertSchedulerJobStates');
    assert.equal(schedulerStates.payload.states.length, 2);

    const projectRows = await client.getProjectJournalMemories('/repo-a', { recentLimit: 5 });
    assert.equal(projectRows.op, 'getProjectJournalMemories');
    assert.deepEqual(projectRows.payload, { repoKey: '/repo-a', recentLimit: 5 });

    const recalled = await client.markMemoriesRecalled(['memory-a', 'memory-b'], {
      recallId: 'project-memory:session:repo:rows',
    });
    assert.equal(recalled.op, 'markMemoriesRecalled');
    assert.deepEqual(recalled.payload, {
      ids: ['memory-a', 'memory-b'],
      recallId: 'project-memory:session:repo:rows',
    });

    const stats = client.getStatus();
    assert.equal(stats.ready, true);
    assert.equal(stats.closed, false);
    assert.ok(stats.rssBytes > 0, 'brain owner RSS must be visible to the governor');
    assert.equal(stats.pendingClientRequests, 0);
    assert.equal(stats.completed, 5);
  } finally {
    await client.close();
    fake.cleanup();
  }
});

test('real owner durably marks project recall exactly once for a replayed recall id', async () => {
  const Database = require('better-sqlite3');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-brain-owner-recall-'));
  const dbPath = path.join(dir, 'brain.db');
  const client = new BrainOwnerWorkerClient({
    dbPath,
    workerPath: REAL_WORKER_PATH,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    const inserted = await client.insertMemory({
      source: 'memda-coding', source_id: 'coding-journal:recall:run', source_channel: '/repo',
      memory_type: 'coding_journal', direction: 'outbound', subject: 'recall',
      content: 'journal', metadata: '{}', timestamp: '2026-05-01T00:00:00.000Z',
    });
    const first = await client.markMemoriesRecalled([inserted.id], { recallId: 'stable-recall-id' });
    const replay = await client.markMemoriesRecalled([inserted.id], { recallId: 'stable-recall-id' });
    assert.equal(first.touched, 1);
    assert.equal(first.replayed, false);
    assert.equal(replay.touched, 0);
    assert.equal(replay.replayed, true);
    await client.close();
    const db = new Database(dbPath, { readonly: true });
    try {
      const row = db.prepare('SELECT last_accessed, access_count FROM memories WHERE id = ?').get(inserted.id);
      assert.ok(row.last_accessed);
      assert.equal(row.access_count, 1);
    } finally {
      db.close();
    }
  } finally {
    await client.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('BrainOwnerWorkerClient preserves storage env for the default brain DB', async () => {
  const fake = makeFakeWorker(ECHO_WORKER);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-brain-worker-default-env-'));
  const keys = [
    'MEMDA_DATA_DIR',
    'MEMDA_DB_BACKEND',
    'MEMDA_DB_SHADOW_SAMPLE',
    'MEMDA_DB_SHADOW_OPS',
    'MEMDA_DB_SHADOW_ALLOW_WILDCARD',
    'MEMDA_DB_SHADOW_DURABLE_OPS',
    'MEMDA_DB_PG_URL',
    'MEMDA_DB_SHADOW_REPLAY',
  ];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    MEMDA_DATA_DIR: dir,
    MEMDA_DB_BACKEND: 'shadow-pg',
    MEMDA_DB_SHADOW_SAMPLE: '0.25',
    MEMDA_DB_SHADOW_OPS: 'insertMemory',
    MEMDA_DB_SHADOW_ALLOW_WILDCARD: 'fixture-allow',
    MEMDA_DB_SHADOW_DURABLE_OPS: 'insertMemory',
    MEMDA_DB_PG_URL: 'postgresql://fixture.invalid/brain',
    MEMDA_DB_SHADOW_REPLAY: '1',
  });
  const client = new BrainOwnerWorkerClient({
    dbPath: path.join(dir, 'memda-brain.db'),
    workerPath: fake.workerPath,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    const result = await client.insertMemory({ content: 'fixture' });
    assert.deepEqual(result.storageEnv, {
      backend: 'shadow-pg',
      sample: '0.25',
      ops: 'insertMemory',
      allowWildcard: 'fixture-allow',
      durableOps: 'insertMemory',
      pgUrl: 'postgresql://fixture.invalid/brain',
      replay: '1',
    });
  } finally {
    await client.close().catch(() => {});
    for (const key of keys) {
      if (previous[key] == null) delete process.env[key];
      else process.env[key] = previous[key];
    }
    fake.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('BrainOwnerWorkerClient uses a process transport for the real SQLite owner', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-brain-owner-process-'));
  const client = new BrainOwnerWorkerClient({
    dbPath: path.join(dir, 'brain.db'),
    workerPath: REAL_WORKER_PATH,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    assert.equal(client.getStatus().transport, 'process');
    await client.start();
    const child = client._worker;
    assert.ok(Number.isInteger(child?.pid), 'real owner must be a dedicated child process');
    const stats = await client.getBrainStats();
    assert.equal(typeof stats.memory_count, 'number');
    for (const field of ['handlerMs', 'encodeMs', 'transferMs', 'decodeMs']) {
      assert.equal(typeof client.getStatus().lastSerialization[field], 'number', `${field} must be measured`);
    }
    assert.equal(client.getStatus().lastSerialization.legacyWire, false);
    let exited = false;
    child.once('exit', () => { exited = true; });
    await client.close();
    assert.equal(exited, true, 'clean close must await dedicated owner process exit');
    assert.equal(client._worker, null);
  } finally {
    await client.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('BrainOwnerWorkerClient graceful close drains queued journals FIFO under SQLite contention', async () => {
  const Database = require('better-sqlite3');
  const { buildJournalEntry } = require('../coding/session-journal');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-brain-owner-close-drain-'));
  const dbPath = path.join(dir, 'brain.db');
  const client = new BrainOwnerWorkerClient({
    dbPath,
    workerPath: REAL_WORKER_PATH,
    requestTimeoutMs: 0, // no request timer: a real process must not race a wall-clock deadline under host load
    logger: { log() {}, warn() {}, error() {} },
  });
  let locker = null;
  try {
    await client.start();
    locker = new Database(dbPath);
    locker.exec('PRAGMA journal_mode = WAL');
    locker.exec('BEGIN IMMEDIATE');
    const writes = Array.from({ length: 8 }, (_, index) => client.persistCodingJournal(buildJournalEntry({
      runId: `close-drain-${index}`,
      sessionId: 'close-drain-session',
      repoKey: '/repo',
      request: `Persist queued journal ${index}`,
      terminalStatus: 'done',
      timestamp: `2026-07-16T00:00:0${index}.000Z`,
    })));
    await new Promise((resolve) => setImmediate(resolve));
    const closePromise = client.close({ timeoutMs: 0 });
    // The commit is a deferred the test resolves at a deterministic point: the owner's own report
    // that it is inside the contended write, so no verdict here reads elapsed time.
    const unlockPromise = waitFor(
      () => client.getActiveHolder() != null,
      { label: 'owner inside the contended journal write' },
    ).then(() => null, (error) => error).then((waitError) => {
      try {
        locker.exec('COMMIT');
        locker.close();
        locker = null;
      } catch (error) {
        return waitError || error;
      }
      return waitError;
    });
    const [outcomes, closeResult, unlockError] = await Promise.all([
      Promise.allSettled(writes), closePromise, unlockPromise,
    ]);
    assert.ifError(unlockError);
    assert.deepEqual(
      outcomes.map((outcome) => outcome.status),
      Array(8).fill('fulfilled'),
      outcomes.map((outcome) => outcome.reason?.message || '').filter(Boolean).join(' | '),
    );
    const results = outcomes.map((outcome) => outcome.value);
    assert.equal(results.filter((result) => result?.id).length, 8);
    assert.equal(closeResult.forced, false);
    assert.equal(closeResult.dropped, 0);
    assert.equal(closeResult.drained, closeResult.succeeded + closeResult.failed);
    assert.ok(closeResult.drained <= 8, 'close delta must not exceed the eight queued writes');
    assert.equal(closeResult.lifetimeSucceeded, 8);
    assert.equal(closeResult.lifetimeFailed, 0);
    const verify = new Database(dbPath, { readonly: true });
    try {
      assert.equal(verify.prepare("SELECT count(*) AS c FROM memories WHERE source_id LIKE 'coding-journal:close-drain-session:%'").get().c, 8);
    } finally {
      verify.close();
    }
  } finally {
    try { locker?.exec('ROLLBACK'); } catch {}
    try { locker?.close(); } catch {}
    await client.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test('BrainOwnerWorkerClient process transport preserves typed IPC and sanitizes unrelated env', async () => {
  const fake = makeFakeProcess(ECHO_PROCESS);
  const previousSecret = process.env.FIXTURE_SECRET;
  process.env.FIXTURE_SECRET = 'must-not-reach-owner-process';
  const client = new BrainOwnerWorkerClient({
    dbPath: '/tmp/example-process-memda-brain.db',
    workerPath: fake.workerPath,
    transport: 'process',
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    const result = await client.insertMemory({ content: 'fixture' });
    assert.equal(result.op, 'insertMemory');
    assert.equal(result.payload.content, 'fixture');
    assert.equal(result.fixtureSecret, null);
  } finally {
    await client.close().catch(() => {});
    if (previousSecret == null) delete process.env.FIXTURE_SECRET;
    else process.env.FIXTURE_SECRET = previousSecret;
    fake.cleanup();
  }
});

test('BrainOwnerWorkerClient process transport times out bounded requests and closes cleanly', async () => {
  const fake = makeFakeProcess(HANG_PROCESS);
  const client = new BrainOwnerWorkerClient({
    dbPath: '/tmp/example-process-memda-brain.db',
    workerPath: fake.workerPath,
    transport: 'process',
    /* timing-keep: one-sided: HANG_PROCESS answers no request, so only the request timer can settle it */
    requestTimeoutMs: 15,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    await assert.rejects(() => client.request('slow'), /timed out/);
  } finally {
    await client.close({ timeoutMs: 0 });
    fake.cleanup();
  }
});

test('BrainOwnerWorkerClient bounds aggregate admission and sends a cancel frame on caller timeout', async () => {
  const frames = [];
  const fake = makeFakeWorker(`
    const { parentPort } = require('node:worker_threads');
    parentPort.postMessage({ type: 'ready', status: { ready: true } });
    parentPort.on('message', (msg) => {
      if (msg.type === 'close') { parentPort.postMessage({ type: 'closed' }); parentPort.close(); return; }
      parentPort.postMessage({ type: 'status', status: { ready: true } });
      if (msg.type === 'cancel') parentPort.postMessage({ type: 'response', requestId: msg.requestId, error: { code: 'MEMDA_BRAIN_OWNER_CANCELLED_BEFORE_START', message: 'cancelled_before_start' } });
    });
  `);
  const client = new BrainOwnerWorkerClient({
    dbPath: '/tmp/example-bounded-owner.db',
    workerPath: fake.workerPath,
    maxPendingRequests: 1,
    maxPendingBytes: 1024,
    /* timing-keep: one-sided: the fake worker never answers a request frame, so only the request timer settles */
    requestTimeoutMs: 20,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    await client.start();
    const worker = client._worker;
    const post = worker.postMessage.bind(worker);
    worker.postMessage = (frame) => { frames.push(frame); return post(frame); };
    const pending = client.request('brainCall', { method: 'setKv', args: ['key', 'value'] });
    await assert.rejects(
      () => client.request('setKv', { key: 'second', value: 'value' }),
      (error) => error.code === 'MEMDA_BRAIN_OWNER_QUEUE_FULL',
    );
    await assert.rejects(() => pending, /timed out/);
    assert.ok(frames.some((frame) => frame.type === 'cancel' && frame.requestId === 1));
    assert.equal(client.getStatus().pendingClientRequests, 0);
    assert.equal(client.getStatus().pendingClientBytes, 0);
  } finally {
    await client.close({ timeoutMs: 0 }).catch(() => {});
    fake.cleanup();
  }
});

test('BrainOwnerWorkQueue expires cancelled work before execution and gives a waiting background turn', () => {
  const queue = new BrainOwnerWorkQueue({ maxPendingRequests: 16, maxPendingBytes: 4096 });
  assert.equal(queue.enqueue({ requestId: 'expired', op: 'setKv', wireBytes: 20, deadlineAt: 10, enqueuedAt: 0 }), null);
  assert.equal(queue.enqueue({ requestId: 'background', op: 'setKv', wireBytes: 20, priority: 'background', enqueuedAt: 0 }), null);
  for (let i = 0; i < 8; i++) {
    assert.equal(queue.enqueue({ requestId: `interactive-${i}`, op: 'setKv', wireBytes: 20, priority: 'interactive', enqueuedAt: 0 }), null);
  }
  assert.equal(queue.cancel('expired'), true);
  const first = queue.dequeue({ now: 20 });
  assert.equal(first.requestId, 'interactive-0');
  assert.equal(queue.release(first.requestId), true);
  for (let i = 1; i < 8; i++) {
    const task = queue.dequeue({ now: 20 });
    assert.equal(queue.release(task.requestId), true);
  }
  const background = queue.dequeue({ now: 20 });
  assert.equal(background.requestId, 'background');
  assert.equal(queue.release(background.requestId), true);
  assert.equal(queue.pendingCount, 0);
  assert.equal(queue.pendingBytes, 0);
});

test('real owner preserves numeric request identity through queued response settlement', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-owner-numeric-id-'));
  const client = new BrainOwnerWorkerClient({
    dbPath: path.join(dataDir, 'brain.db'),
    workerPath: REAL_WORKER_PATH,
    requestTimeoutMs: 0, // no request timer: a real process must not race a wall-clock deadline under host load
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    const result = await client.setKv('numeric-identity', 'settled');
    assert.equal(result.ok, true);
    assert.equal(client.getStatus().pendingClientRequests, 0);
    assert.equal(client.getStatus().pendingClientBytes, 0);
  } finally {
    await client.close().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('already-expired owner request is rejected before its request frame is sent', async () => {
  const frames = [];
  const fake = makeFakeWorker(ECHO_WORKER);
  const client = new BrainOwnerWorkerClient({
    dbPath: '/tmp/example-expired-owner.db', workerPath: fake.workerPath,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    await client.start();
    const post = client._worker.postMessage.bind(client._worker);
    client._worker.postMessage = (frame) => { frames.push(frame); return post(frame); };
    await assert.rejects(
      () => client.request('setKv', { key: 'late', value: 'value' }, { deadlineAt: Date.now() - 1 }),
      (error) => error.code === 'MEMDA_BRAIN_OWNER_DEADLINE_EXCEEDED',
    );
    assert.equal(frames.some((frame) => frame.type === 'request'), false);
  } finally {
    await client.close().catch(() => {});
    fake.cleanup();
  }
});

test('BrainOwnerWorkerClient rejects pending requests when the owner process crashes', async () => {
  const fake = makeFakeProcess(EXIT_AFTER_REQUEST_PROCESS);
  const client = new BrainOwnerWorkerClient({
    dbPath: '/tmp/example-process-memda-brain.db',
    workerPath: fake.workerPath,
    transport: 'process',
    requestTimeoutMs: 0, // no request timer: a real process must not race a wall-clock deadline under host load
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    await assert.rejects(
      () => client.request('slow'),
      (error) => error?.code === 'MEMDA_BRAIN_OWNER_WORKER_EXITED',
    );
  } finally {
    await client.close({ timeoutMs: 0 });
    fake.cleanup();
  }
});

test('BrainOwnerWorkerClient close waits for worker exit and clears only its shared registration', async () => {
  const fake = makeFakeWorker(ECHO_WORKER);
  const neverStarted = new BrainOwnerWorkerClient({
    dbPath: '/tmp/example-never-started-memda-brain.db',
    workerPath: fake.workerPath,
    logger: { log() {}, warn() {}, error() {} },
  });
  const client = new BrainOwnerWorkerClient({
    dbPath: '/tmp/example-memda-brain.db',
    workerPath: fake.workerPath,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    setSharedBrainOwnerClient(neverStarted);
    await neverStarted.close();
    assert.equal(getSharedBrainOwnerClient(), null, 'closing the registered client must clear it');

    await client.start();
    const worker = client._worker;
    let exited = false;
    worker.once('exit', () => { exited = true; });
    const replacement = { name: 'replacement-client' };
    setSharedBrainOwnerClient(client);
    setSharedBrainOwnerClient(replacement);

    await client.close();

    assert.equal(exited, true, 'close must not resolve while its worker thread is still live');
    assert.equal(getSharedBrainOwnerClient(), replacement, 'close must not clear a newer shared client');
  } finally {
    setSharedBrainOwnerClient(null);
    await client.close().catch(() => {});
    fake.cleanup();
  }
});

test('BrainOwnerWorkerClient persists scheduler job state through the real typed worker', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-brain-worker-scheduler-state-'));
  const dbPath = path.join(dir, 'brain.db');
  const client = new BrainOwnerWorkerClient({
    dbPath,
    workerPath: REAL_WORKER_PATH,
    requestTimeoutMs: 0, // no request timer: a real process must not race a wall-clock deadline under host load
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    await client.upsertSchedulerJobStates([
      {
        job_name: 'think',
        last_run_at: 100,
        last_finished_at: 120,
        next_eligible_at: 220,
        run_count: 2,
        error_count: 0,
      },
      {
        job_name: 'tasks',
        last_run_at: 200,
        last_finished_at: 230,
        next_eligible_at: 330,
        run_count: 1,
        error_count: 1,
        last_error: 'probe',
      },
    ]);
    await client.close();

    const previousDataDir = process.env.MEMDA_DATA_DIR;
    const previousAllowEmbedded = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
    process.env.MEMDA_DATA_DIR = dir;
    process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
    delete require.cache[require.resolve('../brain.js')];
    const brain = require('../brain.js');
    try {
      brain.initDb(dbPath);
      const think = brain.getSchedulerJobState('think');
      const tasks = brain.getSchedulerJobState('tasks');
      assert.equal(think.run_count, 2);
      assert.equal(think.next_eligible_at, 220);
      assert.equal(tasks.error_count, 1);
      assert.equal(tasks.last_error, 'probe');
    } finally {
      try { brain.closeDb(true); } catch {}
      delete require.cache[require.resolve('../brain.js')];
      if (previousDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
      else process.env.MEMDA_DATA_DIR = previousDataDir;
      if (previousAllowEmbedded === undefined) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
      else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = previousAllowEmbedded;
    }
  } finally {
    try { await client.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The brain OWNER
// seeds the fallback list once at boot, and its setFallbackPrimary RPC (the renamed default-change
// hook) moves a provider to position 1 without touching anything else.
test('real owner seeds the fallback list at boot and moves the primary through setFallbackPrimary', async () => {
  const Database = require('better-sqlite3');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-brain-owner-fallback-seed-'));
  const dbPath = path.join(dir, 'brain.db');
  const previousDataDir = process.env.MEMDA_DATA_DIR;
  const previousAllowEmbedded = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  process.env.MEMDA_DATA_DIR = dir;
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  delete require.cache[require.resolve('../brain.js')];
  const brain = require('../brain.js');
  try {
    brain.initDb(dbPath);
    for (const [id, type, model] of [['deepseek-default', 'deepseek', 'deepseek-v4-pro'], ['moonshot-default', 'moonshot', 'kimi-k2']]) {
      brain.upsertModelProvider({ id, name: type, type, apiKeyEncrypted: 'unit-secret', enabled: 1 });
      brain.upsertModelRegistryEntry({ id: `${id}:${model}`, providerId: id, modelId: model, displayName: model, capabilities: ['chat'], enabled: 1 });
    }
    brain.setDefaultProviderSelection({ type: 'deepseek', requestedModel: 'deepseek-v4-pro', targetModel: 'deepseek-v4-pro' });
    assert.equal(brain.getModelRoutingPolicy('default').policy.seeded_at, null, 'fixture: unseeded before the owner boots');
  } finally {
    try { brain.closeDb(true); } catch {}
    delete require.cache[require.resolve('../brain.js')];
    if (previousDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
    else process.env.MEMDA_DATA_DIR = previousDataDir;
    if (previousAllowEmbedded === undefined) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
    else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = previousAllowEmbedded;
  }
  const client = new BrainOwnerWorkerClient({
    dbPath,
    workerPath: REAL_WORKER_PATH,
    requestTimeoutMs: 0, // no request timer: a real process must not race a wall-clock deadline under host load
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    await client.start();
    // Boot seed (before any RPC): the owner stamps seeded_at on its own.
    const probe = new Database(dbPath, { readonly: true });
    try {
      const seededAt = await require('../../../tools/wait-for').waitFor(
        () => probe.prepare("SELECT seeded_at FROM model_routing_policies WHERE id = 'default'").get()?.seeded_at,
        { intervalMs: 100, label: 'owner boot seed' }
      );
      assert.ok(seededAt, 'the owner boot seeded the list');
      assert.deepEqual(
        probe.prepare("SELECT provider_id FROM model_routing_policy_routes WHERE source = 'effective' AND provider_id IS NOT NULL ORDER BY route_order").all().map((row) => row.provider_id),
        ['deepseek-default', 'moonshot-default'],
        'the boot seed follows the provider-card default'
      );
    } finally {
      probe.close();
    }
    const moved = await client.setFallbackPrimary({ providerType: 'moonshot' });
    assert.equal(moved[0].id, 'moonshot-default', 'the RPC moves the provider to position 1');
    await client.close();
    const db = new Database(dbPath, { readonly: true });
    try {
      const policy = db.prepare("SELECT seeded_at FROM model_routing_policies WHERE id = 'default'").get();
      assert.ok(policy.seeded_at, 'the owner seeded the list (boot seed / first primary move)');
      const routes = db.prepare("SELECT source, provider_id FROM model_routing_policy_routes WHERE policy_id = 'default' ORDER BY source, route_order").all()
        .filter((row) => row.provider_id);
      assert.deepEqual([...new Set(routes.map((row) => row.source))], ['effective']);
      assert.deepEqual(routes.map((row) => row.provider_id), ['moonshot-default', 'deepseek-default']);
    } finally {
      db.close();
    }
  } finally {
    try { await client.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('BrainOwnerWorkerClient persists batched brain writes through the real typed worker', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-brain-worker-batch-writes-'));
  const dbPath = path.join(dir, 'brain.db');
  const client = new BrainOwnerWorkerClient({
    dbPath,
    workerPath: REAL_WORKER_PATH,
    requestTimeoutMs: 0, // no request timer: a real process must not race a wall-clock deadline under host load
    logger: { log() {}, warn() {}, error() {} },
  });
  const timestamp = new Date().toISOString();
  let memoryId = null;
  try {
    const batch = await client.insertMemoryBatch([
      {
        source: 'unit-test',
        source_id: 'batch-memory-1',
        memory_type: 'fact',
        content: 'The owner worker writes this memory.',
        timestamp,
        importance: 0.7,
      },
    ]);
    assert.equal(batch.seen, 1);
    assert.equal(batch.inserted, 1);
    memoryId = batch.results[0].id;

    const index = await client.insertMemoryIndexBatch([
      {
        memory_id: memoryId,
        summary: 'Owner worker batch summary',
        key_entities: JSON.stringify(['owner-worker']),
        key_topics: JSON.stringify(['sqlite']),
        domain: 'technical',
        topic: 'database',
        timestamp,
      },
    ]);
    assert.equal(index.inserted, 1);

    await client.setKv('owner-worker:test-key', 'test-value');
    await client.upsertCheckpoint('owner-worker:test-loop', {
      last_memory_at: timestamp,
      metadata: JSON.stringify({ source: 'test' }),
    });
    await client.close();

    const previousDataDir = process.env.MEMDA_DATA_DIR;
    const previousAllowEmbedded = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
    process.env.MEMDA_DATA_DIR = dir;
    process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
    delete require.cache[require.resolve('../brain.js')];
    const brain = require('../brain.js');
    try {
      brain.initDb(dbPath);
      assert.equal(brain.getMemory(memoryId).source_id, 'batch-memory-1');
      assert.equal(brain.getMemoryIndex(memoryId).summary, 'Owner worker batch summary');
      assert.equal(brain.getKv('owner-worker:test-key'), 'test-value');
      assert.equal(brain.getCheckpoint('owner-worker:test-loop').last_memory_at, timestamp);
    } finally {
      try { brain.closeDb(true); } catch {}
      delete require.cache[require.resolve('../brain.js')];
      if (previousDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
      else process.env.MEMDA_DATA_DIR = previousDataDir;
      if (previousAllowEmbedded === undefined) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
      else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = previousAllowEmbedded;
    }
  } finally {
    try { await client.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('BrainOwnerWorkerClient propagates worker errors with codes', async () => {
  const fake = makeFakeWorker(ECHO_WORKER);
  const client = new BrainOwnerWorkerClient({
    dbPath: '/tmp/example-memda-brain.db',
    workerPath: fake.workerPath,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    await assert.rejects(
      () => client.request('fail'),
      (err) => err && err.code === 'E_FORCED' && /forced failure/.test(err.message)
    );
  } finally {
    await client.close();
    fake.cleanup();
  }
});

test('BrainOwnerWorkerClient degrades best-effort requests after repeated timeouts', async () => {
  const fake = makeFakeWorker(HANG_WORKER);
  const client = new BrainOwnerWorkerClient({
    dbPath: '/tmp/example-memda-brain.db',
    workerPath: fake.workerPath,
    /* timing-keep: one-sided: HANG_WORKER answers no request, so only the request timer can settle it */
    requestTimeoutMs: 15,
    degradeAfterTimeouts: 2,
    degradeCooldownMs: 500,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    await assert.rejects(() => client.request('slow'));
    await assert.rejects(() => client.request('slow'));
    assert.equal(client.getStatus().degraded, true);
    await assert.rejects(
      () => client.request('slow', {}, { bestEffort: true }),
      (err) => err && err.code === 'MEMDA_BRAIN_OWNER_WORKER_DEGRADED'
    );
  } finally {
    await client.close({ timeoutMs: 0 });
    fake.cleanup();
  }
});

test('BrainOwnerWorkerClient rejects pending requests when worker exits unexpectedly', async () => {
  const fake = makeFakeWorker(EXIT_AFTER_REQUEST_WORKER);
  const client = new BrainOwnerWorkerClient({
    dbPath: '/tmp/example-memda-brain.db',
    workerPath: fake.workerPath,
    requestTimeoutMs: 0, // no request timer: a real process must not race a wall-clock deadline under host load
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    await assert.rejects(
      () => client.request('slow'),
      (err) => err && err.code === 'MEMDA_BRAIN_OWNER_WORKER_EXITED' && /exited unexpectedly/.test(err.message),
    );
    const status = client.getStatus();
    assert.equal(status.ready, false);
    assert.equal(status.pendingClientRequests, 0);
    assert.equal(status.lastExitCode, 0);
  } finally {
    await client.close({ timeoutMs: 0 });
    fake.cleanup();
  }
});

test('The owner worker handles rebuildModelIdentity and returns the rebuildIdentityMap shape', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-brain-owner-identity-'));
  const client = new BrainOwnerWorkerClient({
    dbPath: path.join(dir, 'brain.db'),
    workerPath: REAL_WORKER_PATH,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    const out = await client.rebuildModelIdentity({ regenerateGroups: 'always' }, { timeoutMs: 0 });
    const result = out && out.result !== undefined ? out.result : out;
    for (const key of ['rows', 'identities', 'changed', 'low_confidence', 'ms']) {
      assert.ok(key in result, `result carries ${key}`);
    }
    const sent = [];
    const stub = Object.create(BrainOwnerWorkerClient.prototype);
    stub.request = (op, payload) => { sent.push([op, payload]); return Promise.resolve(null); };
    await stub.rebuildModelIdentity({ regenerateGroups: 'always' }, {});
    await stub.rebuildModelIdentity(undefined, {});
    assert.deepEqual(sent, [['rebuildModelIdentity', { regenerateGroups: 'always' }], ['rebuildModelIdentity', {}]]);
  } finally {
    await client.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runBootIdentityRebuild hands the rebuild to the owner client and falls back inline without one (source pin)', () => {
  const src = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.resolve(__dirname, '..', 'server.js')));
  const start = src.indexOf('function runBootIdentityRebuild()');
  const body = src.slice(start, src.indexOf('function printModelFactsBootCensus()'));
  const ownerAt = body.indexOf("client.rebuildModelIdentity({ regenerateGroups: 'always' }, { timeoutMs: 60000 })");
  const inlineAt = body.indexOf("rebuildIdentityMap(brain, { regenerateGroups: 'always' })");
  assert.ok(ownerAt > 0 && inlineAt > ownerAt, 'owner path precedes the inline fallback');
  assert.ok(!/await\s+client\.rebuildModelIdentity/.test(body), 'the owner call is not awaited');
  assert.match(body.slice(ownerAt, inlineAt), /\} else scheduleVerify/, 'the inline rebuild is the else branch of the owner path');
  assert.match(body, /\.catch\(\(err\) => console\.warn\(`\[model-identity\] boot rebuild failed/);
});

// A timeout and a slow op must name the op that HOLDS the owner.
const HOLDER_STATUS_WORKER = `
  const { parentPort } = require('node:worker_threads');
  parentPort.postMessage({ type: 'ready', status: { ready: true } });
  parentPort.postMessage({ type: 'status', status: {
    running: true, activeMethod: 'backfillEntityLinkBatch', activeOp: 'brainCall',
    activeStartedAt: Date.now() - 5000, activeRequestId: 'some-other-request',
  } });
  parentPort.on('message', (msg) => {
    if (msg.type === 'close') { parentPort.postMessage({ type: 'closed' }); parentPort.close(); }
  });
`;

async function startHolderClient(extra = {}) {
  const warnings = [];
  const fake = makeFakeWorker(HOLDER_STATUS_WORKER);
  const client = new BrainOwnerWorkerClient({
    dbPath: '/tmp/example-owner-holder.db',
    workerPath: fake.workerPath,
    logger: { log() {}, warn: (line) => warnings.push(line), error() {} },
    ...extra,
  });
  await client.start();
  // The holder status is a posted frame; wait on the state it carries, not on a delay.
  await waitFor(() => client.getActiveHolder()?.method === 'backfillEntityLinkBatch', {
    label: 'owner holder status lands',
  });
  return { client, fake, warnings };
}

test('The real owner logs exactly one slow-op line for an op that holds it >= 1000 ms, none for a fast op', async () => {
  const Database = require('better-sqlite3');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-brain-owner-slow-op-'));
  const dbPath = path.join(dir, 'brain.db');
  const warnings = [];
  const client = new BrainOwnerWorkerClient({
    dbPath,
    workerPath: REAL_WORKER_PATH,
    requestTimeoutMs: 0, // no request timer: a real process must not race a wall-clock deadline under host load
    logger: { log() {}, warn: (line) => warnings.push(line), error() {} },
  });
  let locker = null;
  try {
    await client.start();
    await client.request('setKv', { key: 'fast', value: 'v' });
    // Causal barrier for the absence below: the owner posts a slow-op log, if any, before it
    // releases the op and pumps the next request, so this later response proves that log hop has passed.
    await client.request('setKv', { key: 'fast-barrier', value: 'v' });
    assert.equal(warnings.filter((line) => /slow op /.test(line)).length, 0, 'a fast op logs nothing');
    // An external writer holds the lock, so the owner's setKv waits >= 1000 ms inside the handler.
    locker = new Database(dbPath);
    locker.exec('PRAGMA journal_mode = WAL');
    locker.exec('BEGIN IMMEDIATE');
    const requestSentAt = Date.now();
    const slow = client.request('setKv', { key: 'slow', value: 'v' });
    // The owner posts a status frame at the top of the handler, before the write blocks: a holder
    // whose own start stamp is at or after this request is provably inside the held-lock write, and waiting
    // on that frame is what makes the hold causal. A fixed delay from the request would measure queue time
    // instead — the worker thread can pick the request up late and then block for less than the threshold.
    await waitFor(() => (client.getActiveHolder()?.startedAt ?? 0) >= requestSentAt, {
      label: 'owner handler starts on the lock-held setKv',
    });
    // Release once the owner's own record says this handler has been blocked past the slow-op threshold, so
    // the logged span is >= the threshold on an idle host and on a loaded one.
    await waitFor(() => client.getStatus().activeAgeMs >= 1300, {
      label: 'owner handler blocked past the slow-op threshold',
    });
    locker.exec('COMMIT');
    locker.close();
    locker = null;
    await slow;
    await waitFor(() => warnings.some((line) => /slow op /.test(line)), { label: 'slow-op line lands' });
    const lines = warnings.filter((line) => /slow op /.test(line));
    assert.equal(lines.length, 1, lines.join(' | '));
    assert.match(lines[0], /slow op setKv handlerMs=\d+ queueMs=\d+ priority=normal outcome=ok/);
    assert.ok(Number(/handlerMs=(\d+)/.exec(lines[0])[1]) >= 1000);
  } finally {
    try { locker?.exec('ROLLBACK'); } catch {}
    try { locker?.close(); } catch {}
    await client.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test('A timed-out request names the op holding the owner, and getStatus ages it at read time', async () => {
  const { client, fake } = await startHolderClient();
  try {
    assert.ok(client.getStatus().activeAgeMs >= 4900, 'activeAgeMs is computed from activeStartedAt at read time');
    assert.ok(client.getStatus({ compact: true }).activeAgeMs >= 4900);
    assert.equal(client.getActiveHolder().method, 'backfillEntityLinkBatch');
    await assert.rejects(
      /* timing-keep: one-sided: the holder worker answers no request, so only the caller timer settles it */
      () => client.request('appendTurnLedgerEvent', {}, { timeoutMs: 200 }),
      (err) => err.code === 'MEMDA_BRAIN_OWNER_TIMEOUT'
        && err.message.startsWith('Brain owner worker request timed out: ')
        && err.message.includes('owner busy with backfillEntityLinkBatch for ')
        && err.ownerHolder.method === 'backfillEntityLinkBatch'
        && err.ownerHolder.ageMs >= 4900,
    );
  } finally {
    await client.close({ timeoutMs: 0 }).catch(() => {});
    fake.cleanup();
  }
});

test('The degraded line names the op holding the owner', async () => {
  const { client, fake, warnings } = await startHolderClient({ degradeAfterTimeouts: 2, degradeCooldownMs: 500 });
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      /* timing-keep: one-sided: the holder worker answers no request, so only the caller timer can settle it */
      await assert.rejects(() => client.request('slow', {}, { timeoutMs: 50 }));
    }
    const degraded = warnings.filter((line) => /degraded after 2 consecutive timeouts/.test(line));
    assert.equal(degraded.length, 1);
    assert.match(degraded[0], /\(last: slow; owner busy with backfillEntityLinkBatch \d+ms\)/);
  } finally {
    await client.close({ timeoutMs: 0 }).catch(() => {});
    fake.cleanup();
  }
});

const PRIORITY_ECHO_WORKER = `
  const { parentPort } = require('node:worker_threads');
  parentPort.postMessage({ type: 'ready', status: { ready: true } });
  parentPort.on('message', (msg) => {
    if (msg.type === 'close') { parentPort.postMessage({ type: 'closed' }); parentPort.close(); return; }
    if (msg.type !== 'request') return;
    parentPort.postMessage({ type: 'response', requestId: msg.requestId, result: { priority: msg.priority, method: msg.method } });
  });
`;

test('The posted request carries the method class unless the caller passes options.priority', async () => {
  const fake = makeFakeWorker(PRIORITY_ECHO_WORKER);
  const client = new BrainOwnerWorkerClient({
    dbPath: '/tmp/example-method-priority.db',
    workerPath: fake.workerPath,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    assert.equal((await client.request('brainCall', { method: 'backfillEntityLinkBatch', args: [] })).priority, 'background');
    assert.equal((await client.request('brainCall', { method: 'appendTurnLedgerEvent', args: [] })).priority, 'interactive');
    assert.equal((await client.request('brainCall', { method: 'someUnknown', args: [] })).priority, 'normal');
    assert.equal((await client.request('createBackup', {})).priority, 'bulk');
    assert.equal((await client.request('brainCall', { method: 'backfillEntityLinkBatch', args: [] }, { priority: 'control' })).priority, 'control');
    assert.equal((await client.request('brainCall', { method: 'backfillEntityLinkBatch', args: [] }, { priority: 'normal' })).priority, 'normal');
    assert.equal((await client.request('brainCall', { method: 'backfillEntityLinkBatch', args: [] }, { priority: 'nonsense' })).priority, 'background', 'an invalid priority falls back to the method class');
  } finally {
    await client.close().catch(() => {});
    fake.cleanup();
  }
});

test('On the real owner a turn-ledger append completes before queued backfill-class work', async () => {
  const Database = require('better-sqlite3');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-brain-owner-priority-'));
  const dbPath = path.join(dir, 'brain.db');
  const client = new BrainOwnerWorkerClient({
    dbPath,
    workerPath: REAL_WORKER_PATH,
    requestTimeoutMs: 0, // no request timer: a real process must not race a wall-clock deadline under host load
    logger: { log() {}, warn() {}, error() {} },
  });
  let locker = null;
  try {
    await client.start();
    await client.request('setKv', { key: 'warm', value: 'v' });
    // An external writer holds the lock, so the first backfill-class request holds the owner thread
    // (SQLite busy wait) while the other three and then the ledger append reach the owner's port. Once
    // the lock is released the owner must serve the ledger append right after the op that was running,
    // ahead of the backfill requests that arrived before it.
    locker = new Database(dbPath);
    locker.exec('PRAGMA journal_mode = WAL');
    locker.exec('BEGIN IMMEDIATE');
    const order = [];
    const track = (name, promise) => promise.then(() => { order.push(name); }, () => { order.push(name); });
    // The arrival order at the owner port is the posting order, so the queue the ledger has to beat is
    // built by waiting on the frames themselves rather than on a delay.
    const posted = [];
    const postFrame = client._worker.postMessage.bind(client._worker);
    client._worker.postMessage = (frame) => { posted.push(frame); return postFrame(frame); };
    const postedRequests = () => posted.filter((frame) => frame.type === 'request').length;
    const background = [1, 2, 3, 4].map((i) => track(`bg${i}`, client.request('brainCall', { method: 'backfillMarkEmbedFailed', args: [[`missing-${i}`]] })));
    await waitFor(() => postedRequests() >= 4, { label: 'four backfill requests reach the owner port' });
    const interactive = track('ledger', client.request('brainCall', {
      method: 'appendTurnLedgerEvent',
      args: [{ eventId: 'prio-1', sessionId: 'prio-session', turnId: 'prio-turn', type: 'turn.accepted', payload: { mode: 'agentic' } }],
    }));
    await waitFor(() => postedRequests() >= 5, { label: 'the ledger request reaches the owner port' });
    locker.exec('COMMIT');
    locker.close();
    locker = null;
    await Promise.all([...background, interactive]);
    const ledgerIndex = order.indexOf('ledger');
    assert.ok(ledgerIndex >= 0 && ledgerIndex <= 1, `the ledger append must finish before at least 3 background requests; order=${order.join(',')}`);
  } finally {
    try { locker?.exec('ROLLBACK'); } catch {}
    try { locker?.close(); } catch {}
    await client.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

// ---------------------------------------------------------------------------
// The owner-lifetime signal contracts. This file is FROZEN at its current
// size, so the fixtures + tests live in tests-integration/helpers/ and are registered
// here by ONE call (same gating tests, no skips).
require('./helpers/brain-owner-signal-contracts').registerSignalDrainContracts({
  test, assert, fs, os, path, fork, waitFor, makeFakeProcess, BrainOwnerWorkerClient, REAL_WORKER_PATH, HANG_PROCESS,
});
