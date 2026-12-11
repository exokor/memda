'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { waitFor } = require('../../../tools/wait-for');
const { WorkerThreadPool } = require('../lib/worker-thread-pool');
const {
  closeRuntimeWorkerPool,
  getRuntimeWorkerPool,
  RuntimeWorkerPoolManager,
  runtimeWorkerEnv,
  runtimeWorkerLaneSize,
} = require('../lib/runtime-worker-pool');

const workerPath = path.join(__dirname, '..', 'tests', 'fixtures', 'worker-thread-pool-fixture.js');

test('WorkerThreadPool round-robins light requests and closes cleanly', async () => {
  const pool = new WorkerThreadPool({
    name: 'fixture',
    workerPath,
    size: 2,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    const first = await pool.request('echo', { n: 1 });
    const second = await pool.request('echo', { n: 2 });
    assert.equal(first.op, 'echo');
    assert.equal(second.op, 'echo');
    assert.notEqual(first.slot, second.slot);
    assert.equal(pool.getStatus().workers.length, 2);
  } finally {
    await pool.close();
  }
});

test('WorkerThreadPool bounds startup and retires a partial never-ready generation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-thread-pool-never-ready-'));
  const neverReadyPath = path.join(dir, 'worker.js');
  fs.writeFileSync(neverReadyPath, 'setInterval(() => {}, 1000);\n');
  const pool = new WorkerThreadPool({
    name: 'never-ready',
    workerPath: neverReadyPath,
    size: 2,
    /* timing-keep: one-sided — the never-ready fixture never posts ready, so only the startup timer can end start() */
    startupTimeoutMs: 100,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    await assert.rejects(pool.start(), (error) => error.code === 'MEMDA_WORKER_START_TIMEOUT');
    assert.ok(pool.getStatus().workers.every((worker) => worker.ready === false));
  } finally {
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('WorkerThreadPool routes heavy requests to the least busy worker', async () => {
  const pool = new WorkerThreadPool({
    name: 'fixture',
    workerPath,
    size: 2,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    await pool.start();
    const slow = pool.request('echo', { delayMs: 80 }, { heavy: true });
    // Wait on the state the assertion below reads — the heavy request holding its slot
    // (the fixture's own 80 ms delay keeps it in flight) — never on a clock deadline.
    await waitFor(() => pool.getStatus().queuedOrRunning === 1, {
      label: 'the heavy request occupies a worker slot',
    });
    assert.equal(pool.getStatus().queuedOrRunning, 1);
    const fast = await pool.request('echo', { fast: true }, { heavy: true });
    const slowResult = await slow;
    assert.notEqual(fast.slot, slowResult.slot);
  } finally {
    await pool.close();
  }
});

test('WorkerThreadPool propagates typed worker errors', async () => {
  const pool = new WorkerThreadPool({
    name: 'fixture',
    workerPath,
    size: 1,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    await assert.rejects(
      () => pool.request('fail'),
      (err) => err.code === 'FIXTURE_FAILURE'
        && err.fromWorkerResponse === true
        && /fixture failure/.test(err.message)
    );
  } finally {
    await pool.close();
  }
});

test('WorkerThreadPool rejects pending work when a worker exits unexpectedly', async () => {
  const pool = new WorkerThreadPool({
    name: 'fixture',
    workerPath,
    size: 1,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    // The verdict is the worker's own exit event; the request deadline keeps its
    // production default (120 s, lib/worker-thread-pool.js:8), never a shrunk one.
    await assert.rejects(
      () => pool.request('exit-clean'),
      (err) => err.code === 'MEMDA_WORKER_EXITED' && /exited with code 0/.test(err.message)
    );
  } finally {
    await pool.close().catch(() => {});
  }
});

test('a worker crash (exit) clears a stale dbConnectionOpen flag instead of leaving a phantom connection', async () => {
  const pool = new WorkerThreadPool({
    name: 'fixture',
    workerPath,
    size: 1,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    await pool.start();
    // Simulate the worker having reported an open SQLite handle before it crashes.
    pool._workers[0]._status.dbConnectionOpen = true;
    // The verdict is the worker's own exit event; the request deadline keeps its
    // production default (120 s, lib/worker-thread-pool.js:8), never a shrunk one.
    await assert.rejects(
      () => pool.request('exit-clean'),
      (err) => err.code === 'MEMDA_WORKER_EXITED',
    );
    const status = pool.getStatus();
    assert.equal(status.workers[0].ready, false);
    assert.equal(status.workers[0].dbConnectionOpen, false);
  } finally {
    await pool.close().catch(() => {});
  }
});

test('retiring a worker (idle timeout) clears a stale dbConnectionOpen flag', async (t) => {
  // The idle timeout is the production timer under test: run it on the mock clock and
  // advance past it rather than waiting it out.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pool = new WorkerThreadPool({
    name: 'fixture',
    workerPath,
    size: 1,
    idleTimeoutMs: 25,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    await pool.request('echo', {});
    // The fixture worker never reports dbConnectionOpen itself; simulate a
    // runtime worker that had one open when it goes idle and gets retired.
    pool._workers[0]._status.dbConnectionOpen = true;
    // That request's settlement armed the idle timer; advance the mock clock past it.
    t.mock.timers.tick(pool.idleTimeoutMs);
    const status = pool.getStatus();
    assert.equal(status.workers[0].ready, false);
    assert.ok(status.workers[0].retiredIdle >= 1);
    assert.equal(status.workers[0].dbConnectionOpen, false);
  } finally {
    await pool.close().catch(() => {});
  }
});

test('WorkerThreadPool retires a worker slot after a timed-out request', async () => {
  const pool = new WorkerThreadPool({
    name: 'fixture',
    workerPath,
    size: 1,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    // The 20 ms deadline is the subject here, and it is one-sided: the fixture's
    // own 200 ms handler gates the answer, so it cannot beat the deadline.
    await assert.rejects(
      /* timing-keep: one-sided — the fixture's 200 ms handler cannot answer before the 20 ms deadline */
      () => pool.request('echo', { delayMs: 200 }, { timeoutMs: 20, terminateOnTimeout: true }),
      (err) => err.code === 'MEMDA_WORKER_REQUEST_TIMEOUT'
        && err.timeoutMs === 20
        && err.op === 'echo'
        && err.workerSlot === 0
        && /after 20ms/.test(err.message)
    );

    // The retry after the retirement is a plain happy path: production deadline (120 s).
    const result = await pool.request('echo', { afterTimeout: true });
    assert.equal(result.op, 'echo');
    assert.equal(result.payload.afterTimeout, true);
    const status = pool.getStatus();
    assert.equal(status.workers.length, 1);
    assert.equal(status.workers[0].ready, true);
    assert.ok(status.workers[0].timedOut >= 1);
    assert.equal(status.workers[0].running, false);
    assert.equal(status.workers[0].load, 0);
    assert.equal(status.queuedOrRunning, 0);
    assert.equal(status.available, 1);
  } finally {
    await pool.close().catch(() => {});
  }
});

test('WorkerThreadPool timeout errors include scheduler job context', async () => {
  const pool = new WorkerThreadPool({
    name: 'fixture',
    workerPath,
    size: 1,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    // Same one-sided shape as the echo case above: the fixture's 200 ms handler is the
    // only event that could answer, and it cannot do so inside 20 ms.
    await assert.rejects(
      () => pool.request('scheduler.runJob', { jobName: 'backfill', delayMs: 200 }, {
        /* timing-keep: one-sided — the fixture's 200 ms handler cannot answer before the 20 ms deadline */
        timeoutMs: 20,
        terminateOnTimeout: true,
        lane: 2,
        priority: 8,
      }),
      (err) => {
        assert.equal(err.code, 'MEMDA_WORKER_REQUEST_TIMEOUT');
        assert.match(err.message, /scheduler\.runJob job=backfill/);
        assert.equal(err.details.jobName, 'backfill');
        assert.equal(err.details.lane, 2);
        assert.equal(err.details.priority, 8);
        return true;
      }
    );
    const status = pool.getStatus();
    assert.match(status.workers[0].lastTimeoutOp, /scheduler\.runJob job=backfill/);
  } finally {
    await pool.close().catch(() => {});
  }
});

test('WorkerThreadPool handles typed worker-to-parent requests', async () => {
  const seen = [];
  const pool = new WorkerThreadPool({
    name: 'fixture',
    workerPath,
    size: 1,
    logger: { log() {}, warn() {}, error() {} },
    workerRequestHandler: async (request) => {
      seen.push(request);
      assert.equal(request.type, 'brainOwnerRequest');
      assert.equal(request.op, 'insertMemoryBatch');
      return { ok: true, inserted: request.payload.memories.length };
    },
  });
  try {
    const result = await pool.request('parent-request', {
      op: 'insertMemoryBatch',
      payload: { memories: [{ source: 'fixture' }, { source: 'fixture' }] },
      /* timing-keep: pure payload value the handler echoes back, asserted as data — no timer is armed from it */
      options: { timeoutMs: 1234 },
    });
    assert.equal(result.parentResult.ok, true);
    assert.equal(result.parentResult.inserted, 2);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].options.timeoutMs, 1234);
    assert.equal(seen[0].workerName, 'fixture');
    assert.equal(seen[0].workerSlot, 0);
  } finally {
    await pool.close().catch(() => {});
  }
});

test('runtime worker thread abort reaches its daemon-side parent-owner callback', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-thread-parent-owner-cancel-'));
  const fixturePath = path.join(dir, 'worker.js');
  const parentOwnerPath = path.resolve(__dirname, '..', 'lib', 'parent-brain-owner-client.js');
  const contextPath = path.resolve(__dirname, '..', 'lib', 'runtime-execution-context.js');
  fs.writeFileSync(fixturePath, `
    const { parentPort } = require('node:worker_threads');
    const parentOwner = require(${JSON.stringify(parentOwnerPath)});
    const executionContext = require(${JSON.stringify(contextPath)});
    const controllers = new Map();
    parentPort.postMessage({ type: 'ready', status: { ready: true } });
    parentPort.on('message', (message) => {
      if (parentOwner.handleMessage(message)) return;
      if (message.type === 'request' && message.op === 'exercise-owner') {
        const contextController = new AbortController();
        const callerController = new AbortController();
        controllers.set(message.requestId, contextController);
        executionContext.run({ signal: contextController.signal, deadlineAt: message.payload?.deadlineAt }, () =>
          parentOwner.request('fixture.owner', { value: 'held' }, { timeoutMs: 5000, signal: callerController.signal })
        ).then(
          (result) => parentPort.postMessage({ type: 'response', requestId: message.requestId, result }),
          (error) => parentPort.postMessage({ type: 'response', requestId: message.requestId, error: { code: error.code, message: error.message, outcome: error.outcome } }),
        ).finally(() => controllers.delete(message.requestId));
      }
      if (message.type === 'abortRuntime') {
        controllers.get(message.requestId)?.abort();
        parentPort.postMessage({ type: 'child-aborted', requestId: message.requestId });
      }
      if (message.type === 'close') {
        parentPort.postMessage({ type: 'closed' });
        parentPort.close();
      }
    });
  `);
  let ownerRequest = null;
  let ownerStartedResolve;
  const ownerStarted = new Promise((resolve) => { ownerStartedResolve = resolve; });
  const pool = new WorkerThreadPool({
    // The fixture's own 'ready' message is the event under test; the startup deadline
    // keeps its production default (30 s, lib/worker-thread-pool.js:9).
    name: 'runtime', workerPath: fixturePath, size: 1,
    env: { ...process.env, MEMDA_PROCESS_ROLE: 'memda-runtime-worker' },
    logger: { log() {}, warn() {}, error() {} },
    workerRequestHandler: (request) => {
      ownerRequest = request;
      ownerStartedResolve();
      return new Promise((resolve, reject) => {
        request.options.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('owner callback observed cancellation'), { code: 'ABORT_ERR', outcome: 'commit_unknown' }));
        }, { once: true });
      });
    },
  });
  t.after(async () => {
    await pool.close({ timeoutMs: 0 }).catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // The test aborts the request over the worker port (a real event), so the request
  // keeps its production deadline (120 s) instead of a shrunk one.
  const pending = pool.request('exercise-owner', {});
  const pendingOutcome = pending.then((result) => ({ result }), (error) => ({ error }));
  await ownerStarted;
  const slot = pool._workers[0];
  const aborted = new Promise((resolve) => {
    const onMessage = (message) => {
      if (message?.type !== 'child-aborted') return;
      slot._worker.off('message', onMessage);
      resolve(message);
    };
    slot._worker.on('message', onMessage);
  });
  slot._worker.postMessage({ type: 'abortRuntime', requestId: 1 });
  await aborted;
  assert.equal(ownerRequest.options.signal?.aborted, true);
  assert.equal((await pendingOutcome).error?.code, 'ABORT_ERR');
  assert.equal((await pendingOutcome).error?.outcome, 'commit_unknown');
});

test('WorkerThreadPool preserves the existing safe parent-error fields over worker RPC', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-thread-parent-error-fields-'));
  const fixturePath = path.join(dir, 'worker.js');
  fs.writeFileSync(fixturePath, `
    const { parentPort } = require('node:worker_threads');
    parentPort.postMessage({ type: 'ready', status: { ready: true } });
    parentPort.on('message', (message) => {
      if (message.type === 'request' && message.op === 'inspect-parent-error') {
        parentPort.postMessage({ type: 'brainOwnerRequest', requestId: 'inspect-error-1', op: 'fixture.error', payload: {} });
        global.outerRequestId = message.requestId;
      } else if (message.type === 'brainOwnerResponse' && message.requestId === 'inspect-error-1') {
        parentPort.postMessage({ type: 'response', requestId: global.outerRequestId, result: message.error });
      } else if (message.type === 'close') {
        parentPort.postMessage({ type: 'closed' });
        parentPort.close();
      }
    });
  `);
  const pool = new WorkerThreadPool({
    name: 'runtime', workerPath: fixturePath, size: 1,
    logger: { log() {}, warn() {}, error() {} },
    workerRequestHandler: async () => {
      const error = Object.assign(new Error('safe owner error'), {
        code: 'OWNER_SAFE_ERROR', details: { source: 'owner' }, status: 503, statusCode: 503,
        /* timing-keep: pure error field the pool serializes over worker RPC, asserted as data — no timer is armed from it */
        timeoutMs: 321, op: 'fixture.error', jobName: 'job-safe', workerSlot: 4,
        pendingClientRequests: 7, askReason: 'safe-reason', command_head: 'cmd --safe',
        approval_options: ['allow'], needs_attention: true,
        outcome: 'commit_unknown', retryAfterMs: 50,
      });
      throw error;
    },
  });
  t.after(async () => {
    await pool.close({ timeoutMs: 0 }).catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const result = await pool.request('inspect-parent-error');
  assert.equal(result.code, 'OWNER_SAFE_ERROR');
  assert.equal(result.message, 'safe owner error');
  assert.deepEqual(result.details, { source: 'owner' });
  assert.equal(result.status, 503);
  assert.equal(result.statusCode, 503);
  assert.equal(result.timeoutMs, 321);
  assert.equal(result.op, 'fixture.error');
  assert.equal(result.jobName, 'job-safe');
  assert.equal(result.workerSlot, 4);
  assert.equal(result.pendingClientRequests, 7);
  assert.equal(result.askReason, 'safe-reason');
  assert.equal(result.command_head, 'cmd --safe');
  assert.deepEqual(result.approval_options, ['allow']);
  assert.equal(result.needs_attention, true);
  assert.equal(result.outcome, 'commit_unknown');
  assert.equal(result.retryAfterMs, 50);
  assert.match(result.stack, /safe owner error/);
});

test('WorkerThreadPool does not treat stale worker running status as load', async () => {
  const pool = new WorkerThreadPool({
    name: 'fixture',
    workerPath,
    size: 1,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    await pool.start();
    pool._workers[0]._status.running = true;
    pool._workers[0]._status.active = null;
    pool._workers[0]._status.pending = 0;

    const status = pool.getStatus();
    assert.equal(status.staleStatusCount, 1);
    assert.equal(status.queuedOrRunning, 0);
    assert.equal(status.available, 1);
    assert.equal(status.workers[0].staleRunning, true);
  } finally {
    await pool.close().catch(() => {});
  }
});

test('WorkerThreadPool rejects oversized requests before structured clone', async () => {
  const pool = new WorkerThreadPool({
    name: 'fixture',
    workerPath,
    size: 1,
    maxRequestBytes: 1024,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    await assert.rejects(
      pool.request('echo', { value: 'x'.repeat(4096) }),
      (error) => error.code === 'MEMDA_WORKER_REQUEST_TOO_LARGE',
    );
  } finally {
    await pool.close();
  }
});

test('WorkerThreadPool bounds pending work and retires idle slots', async (t) => {
  // The idle timeout is the production timer under test: run it on the mock clock and
  // advance past it rather than waiting it out.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let admitted;
  const admittedPromise = new Promise((resolve) => { admitted = resolve; });
  const held = [];
  const pool = new WorkerThreadPool({
    name: 'fixture',
    workerPath,
    size: 1,
    maxPending: 1,
    idleTimeoutMs: 25,
    logger: { log() {}, warn() {}, error() {} },
    // The test holds the first request open and releases it itself, so "the queue is
    // full" is a state fact rather than a timing window.
    workerRequestHandler: () => new Promise((resolve) => { held.push(resolve); admitted(); }),
  });
  try {
    const first = pool.request('parent-request', { op: 'held' });
    await admittedPromise;
    await assert.rejects(
      pool.request('echo', { second: true }),
      (error) => error.code === 'MEMDA_WORKER_QUEUE_FULL',
    );
    held.forEach((resolve) => resolve({ ok: true }));
    await first;
    // The settled request armed the idle timer; advance the mock clock past it.
    t.mock.timers.tick(pool.idleTimeoutMs);
    assert.equal(pool.getStatus().workers[0].ready, false);
    assert.ok(pool.getStatus().workers[0].retiredIdle >= 1);
    const restarted = await pool.request('echo', { restarted: true });
    assert.equal(restarted.payload.restarted, true);
  } finally {
    await pool.close();
  }
});

test('runtime worker rejects a 50 MiB result before delivery to main', async () => {
  const runtimeWorkerPath = path.resolve(__dirname, '..', 'workers', 'runtime-worker.js');
  const pool = new WorkerThreadPool({
    name: 'runtime-result-bound',
    workerPath: runtimeWorkerPath,
    size: 1,
    maxResultBytes: 1024 * 1024,
    workerData: { testOps: true },
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    // The refusal is the child's own: it encodes the result and refuses it before
    // posting (workers/runtime-worker.js, encodeIpcResult().overLimit), and the pool
    // marks an error that arrived as a response frame with fromWorkerResponse.
    await assert.rejects(
      pool.request('__testLargeResult', { bytes: 50 * 1024 * 1024 }),
      (error) => error.code === 'MEMDA_WORKER_RESULT_TOO_LARGE' && error.fromWorkerResponse === true,
    );
    // The code alone does not say WHERE the refusal happened — the parent raises the same
    // code for a result it decoded and measured (lib/worker-thread-pool.js _finishRequest).
    // Its own rejection counter is the difference: a parent-side refusal would be the only
    // way to reach it here, and it stays 0, so the 50 MiB never crossed the port.
    const status = pool.getStatus();
    assert.equal(status.workers[0].rejected, 0, 'the parent never saw, decoded or measured the oversized result');
    assert.equal(status.workers[0].ready, true, 'the child that refused the oversized result is still healthy');
  } finally {
    await pool.close();
  }
});

test('runtime worker pool does not inherit CTM process role', async () => {
  const previousCtmRole = process.env.CTM_PROCESS_ROLE;
  const previousPoolSize = process.env.MEMDA_RUNTIME_WORKER_POOL_SIZE;
  process.env.CTM_PROCESS_ROLE = 'ctm-server';
  process.env.MEMDA_RUNTIME_WORKER_POOL_SIZE = '1';
  try {
    await closeRuntimeWorkerPool();

    const workerEnv = runtimeWorkerEnv(process.env);
    assert.equal(workerEnv.CTM_PROCESS_ROLE, undefined);
    assert.equal(workerEnv.MEMDA_PROCESS_ROLE, 'memda-runtime-worker');

    const pool = getRuntimeWorkerPool({
      workerPath,
      logger: { log() {}, warn() {}, error() {} },
    });
    const result = await pool.request('echo');
    assert.equal(result.env.ctmProcessRole, '');
    assert.equal(result.env.memdaProcessRole, 'memda-runtime-worker');
  } finally {
    await closeRuntimeWorkerPool();
    if (previousCtmRole === undefined) delete process.env.CTM_PROCESS_ROLE;
    else process.env.CTM_PROCESS_ROLE = previousCtmRole;
    if (previousPoolSize === undefined) delete process.env.MEMDA_RUNTIME_WORKER_POOL_SIZE;
    else process.env.MEMDA_RUNTIME_WORKER_POOL_SIZE = previousPoolSize;
  }
});

test('runtime worker pool manager routes scheduler jobs through one isolated process, not lane threads', async () => {
  await closeRuntimeWorkerPool();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-scheduler-process-route-'));
  const processWorker = path.join(dir, 'worker.js');
  fs.writeFileSync(processWorker, "let ready=false;process.on('message',m=>{if(m.type==='permission-authority-init'&&!ready){ready=true;process.send({type:'ready',status:{ready:true,pid:process.pid}})}else if(m.type==='request')process.send({type:'response',requestId:m.requestId,result:{pid:process.pid,op:m.op}});else if(m.type==='close')process.exit(0)})");
  const pool = getRuntimeWorkerPool({
    workerPath: processWorker,
    env: {
      ...process.env,
      MEMDA_RUNTIME_WORKER_TASK_SIZE: '1',
      MEMDA_RUNTIME_WORKER_LLM_SIZE: '1',
      MEMDA_RUNTIME_WORKER_LLM_BACKGROUND_SIZE: '1',
    },
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    const results = await Promise.all(['tasks', 'think', 'reflect'].map((jobName) => pool.request('scheduler.runJob', { jobName })));
    assert.equal(new Set(results.map((result) => result.pid)).size, 1);
    const status = pool.getStatus();
    assert.ok(status.dbProcesses.default.pid > 0);
    assert.equal(status.lanes.task.workers.length, 0);
    assert.equal(status.lanes.llm.workers.length, 0);
    assert.equal(status.lanes.llm_background.workers.length, 0);
  } finally {
    await closeRuntimeWorkerPool();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runtime worker status does not recursively resample the governor', () => {
  let runtimeStatusProvider = null;
  let governorStatusCalls = 0;
  const governor = {
    setRuntimeStatusProvider(provider) { runtimeStatusProvider = provider; },
    getStatus() {
      governorStatusCalls += 1;
      const runtime = runtimeStatusProvider();
      assert.equal(runtime.governor, null);
      return { pressure: { rssBytes: 1 } };
    },
  };
  const manager = new RuntimeWorkerPoolManager({
    workerPath,
    resourceGovernor: governor,
    logger: { log() {}, warn() {}, error() {} },
  });
  const status = manager.getStatus({ compact: true });
  assert.equal(governorStatusCalls, 1);
  assert.equal(status.governor.pressure.rssBytes, 1);
});

test('runtime logical CPU lanes share two physical worker threads while scheduler/tool stay process-isolated', async () => {
  const held = [];
  const requests = [];
  let releasing = false;
  let bothHeld;
  const bothHeldPromise = new Promise((resolve) => { bothHeld = resolve; });
  const manager = new RuntimeWorkerPoolManager({
    workerPath,
    env: { ...process.env, MEMDA_RUNTIME_WORKER_POOL_SIZE: '2' },
    resourceGovernor: { setRuntimeStatusProvider() {}, acquire() { return { release() {} }; }, getStatus() { return {}; } },
    workerRequestHandler: () => new Promise((resolve) => {
      if (releasing) {
        resolve({ ok: true });
        return;
      }
      held.push(resolve);
      if (held.length === 2) bothHeld();
    }),
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    assert.strictEqual(manager.getPool('foreground'), manager.getPool('io'));
    assert.strictEqual(manager.getPool('io'), manager.getPool('llm'));
    requests.push(
      manager.request('parent-request', { logical: 'foreground', op: 'held' }, { poolName: 'foreground' }),
      manager.request('parent-request', { logical: 'io', op: 'held' }, { poolName: 'io' }),
    );
    await bothHeldPromise;
    const status = manager.getStatus();
    assert.equal(status.size, 2);
    assert.equal(status.compute.workers.length, 2);
    assert.equal(status.workers.length, 2, 'aliases do not duplicate physical workers');
    assert.equal(status.lanes.foreground.size, 2);
    assert.equal(status.lanes.io.size, 2);
    assert.deepEqual(status.dbProcesses, {}, 'no db-process child exists until a request needs one');
    assert.equal(status.toolProcess.ready, false);
    held.forEach((resolve) => resolve({ ok: true }));
    const [foreground, io] = await Promise.all(requests);
    assert.notEqual(foreground.slot, io.slot, 'two held logical requests consume the shared executor capacity');
  } finally {
    releasing = true;
    held.splice(0).forEach((resolve) => resolve({ ok: true }));
    await Promise.allSettled(requests);
    await manager.close();
  }
});
