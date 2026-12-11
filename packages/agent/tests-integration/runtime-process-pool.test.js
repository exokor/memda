'use strict';

const test = require('node:test');
const { describe, before, after, it } = test;
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RuntimeProcessPool } = require('../lib/runtime-process-pool');
const { RuntimeWorkerPoolManager } = require('../lib/runtime-worker-pool');
const sqliteConnectionBudget = require('../lib/sqlite-connection-budget');
const runtimeExecutionContext = require('../lib/runtime-execution-context');
const { ParentOwnerRequestBridge } = require('../lib/parent-owner-request-bridge');
const { SCHEDULER_CHILD_COLD_GRACE_MS } = require('../lib/runtime-worker-policy');
const { waitFor } = require('../../../tools/wait-for');
const crypto = require('node:crypto');
const { ArtifactAuthority } = require('../lib/artifact-authority');
const { verifyLocalWitness } = require('../lib/goal-local-witness');
const { ensureExecutionGrantSecret, issueExecutionGrant } = require('../coding/execution-grant');

ensureExecutionGrantSecret();

function authorizedShellPayload(input) {
  const cwd = path.join(__dirname, '..');
  return {
    name: 'run_shell',
    input,
    context: {
      cwd,
      projectRoot: cwd,
      executionGrant: issueExecutionGrant({ tool: 'run_shell', input, cwd, projectRoot: cwd }),
    },
  };
}

function createPool(options = {}) {
  return new RuntimeProcessPool({
    workerPath: path.join(__dirname, '..', 'workers', 'runtime-worker.js'),
    maxResultBytes: options.maxResultBytes || 1024 * 1024,
    maxPending: options.maxPending || 2,
    testOps: true,
    env: options.env,
    setTimeoutFn: options.setTimeoutFn,
    clearTimeoutFn: options.clearTimeoutFn,
  });
}

function createToolPool(options = {}) {
  return new RuntimeProcessPool({
    workerPath: path.join(__dirname, '..', 'workers', 'runtime-worker.js'),
    role: 'memda-tool-process',
    poolName: 'memda-runtime:test-tool-process',
    maxPending: 2,
    maxRequestBytes: 1024 * 1024,
    maxResultBytes: 1024 * 1024,
    ...options,
  });
}

test('parent-owner bridge bounds per-source count and bytes and isolates reused ids', () => {
  const sourceA = {};
  const sourceB = {};
  const countBridge = new ParentOwnerRequestBridge({ maxRequests: 1, maxBytes: 4096 });
  const first = countBridge.begin(sourceA, 1, 'fixture.owner', { tag: 'one' });
  assert.equal(Boolean(first.record), true);
  assert.equal(countBridge.begin(sourceA, 2, 'fixture.owner', { tag: 'two' }).error.code, 'MEMDA_PARENT_BRAIN_OWNER_QUEUE_FULL');
  const reused = countBridge.begin(sourceB, 1, 'fixture.owner', { tag: 'replacement' });
  assert.equal(Boolean(reused.record), true);
  assert.equal(countBridge.cancel(sourceA, 1), true);
  assert.equal(first.signal.aborted, true);
  assert.equal(reused.signal.aborted, false);
  assert.equal(countBridge.cancelSource(sourceA), 1);
  assert.equal(countBridge.cancelSource(sourceB), 1);
  assert.equal(reused.signal.aborted, true);

  const byteBridge = new ParentOwnerRequestBridge({ maxRequests: 8, maxBytes: 80 });
  const bytes = byteBridge.begin(sourceA, 3, 'fixture.owner', { value: 'x'.repeat(30) });
  assert.equal(Boolean(bytes.record), true);
  const byteOverflow = byteBridge.begin(sourceA, 4, 'fixture.owner', { value: 'x'.repeat(30) });
  assert.equal(byteOverflow.error.code, 'MEMDA_PARENT_BRAIN_OWNER_QUEUE_FULL');
  assert.equal(byteOverflow.error.retryAfterMs, 50);
  byteBridge.finish(sourceA, 3, bytes.record);
  const oversized = new ParentOwnerRequestBridge({ maxRequests: 8, maxBytes: 80 })
    .begin(sourceB, 5, 'fixture.owner', { value: 'x'.repeat(100) });
  assert.equal(oversized.error.code, 'MEMDA_PARENT_BRAIN_OWNER_REQUEST_TOO_LARGE');
});

test('DB-heavy runtime process is independently addressable and retires when idle', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pool = createPool();
  t.after(() => pool.close());
  const result = await pool.request('__testLargeResult', { bytes: 1024 });
  assert.equal(result.value.length, 1024);
  const running = pool.getStatus();
  assert.equal(running.processIsolated, true);
  assert.ok(running.pid > 0);
  assert.ok(running.rssBytes > 0, 'runtime child RSS must be visible to the governor');
  for (const field of ['handlerMs', 'encodeMs', 'transferMs', 'decodeMs']) {
    assert.equal(typeof running.lastMetrics[field], 'number', `${field} must be measured`);
    assert.ok(running.lastMetrics[field] >= 0, `${field} must use a consistent clock domain`);
  }
  assert.equal(running.lastMetrics.legacyWire, false);
  // The idle timer is armed by that request's settlement; the test advances the clock past it
  // instead of waiting it out.
  t.mock.timers.tick(pool.idleTimeoutMs);
  assert.equal(pool.getStatus().pid, null);
  assert.ok(pool.getStatus().retiredIdle >= 1);
});

test('retiring the db-process clears a stale dbConnectionOpen flag instead of leaving a phantom connection', async (t) => {
  const pool = createPool();
  t.after(() => pool.close());
  await pool.request('__testLargeResult', { bytes: 8 });
  // Simulate the child having reported an open SQLite handle right before it
  // idle-retires — this is exactly the leak that made a retired process look
  // like a permanent, live connection to the budget.
  pool.status.dbConnectionOpen = true;
  pool._retire();
  const status = pool.getStatus();
  assert.equal(status.ready, false);
  assert.equal(status.pid, null);
  assert.equal(status.dbConnectionOpen, false);
});

test('a post-startup child "error" event clears a stale dbConnectionOpen flag even without a following exit', async (t) => {
  const pool = createPool();
  t.after(() => pool.close());
  await pool.request('__testLargeResult', { bytes: 8 });
  assert.ok(pool.getStatus().ready);
  // Simulate the child having reported an open SQLite handle, then fire a
  // real 'error' event directly on the live child EventEmitter — the same
  // event the `child.on('error', ...)` listener reacts to — without letting
  // the process actually exit. `failStart` is a no-op post-startup
  // (`startupSettled` is already true), so this isolates the flag-hygiene
  // fix from `_failAll`/`exit` side effects.
  pool.status.dbConnectionOpen = true;
  pool.child.emit('error', new Error('simulated post-startup child error'));
  assert.equal(pool.getStatus().dbConnectionOpen, false);
  // The error handler intentionally does not retire the child or change
  // failStart semantics — the process is still considered ready/alive.
  assert.equal(pool.getStatus().ready, true);
});

test('oversized results are rejected inside the process protocol', async (t) => {
  const pool = createPool({ maxResultBytes: 4096 });
  t.after(() => pool.close());
  await assert.rejects(
    pool.request('__testLargeResult', { bytes: 64 * 1024 }),
    error => error.code === 'MEMDA_WORKER_RESULT_TOO_LARGE' || error.code === 'MEMDA_RUNTIME_PROCESS_RESULT_TOO_LARGE',
  );
});

test('runtime process does not inherit the CTM server ownership role', async (t) => {
  const pool = createPool({ env: { ...process.env, CTM_PROCESS_ROLE: 'ctm-server' } });
  t.after(() => pool.close());
  const result = await pool.request('__testProcessEnv', {});
  assert.equal(result.memdaRole, 'memda-runtime-process');
  assert.equal(result.ctmRole, '');
});

test('local tools execute only in the dedicated process and forward progress', async (t) => {
  const pool = createToolPool({ env: { ...process.env, MEMDA_SHELL_PROGRESS_AFTER_MS: '10' } });
  t.after(() => pool.close());
  const progress = [];
  const input = {
    command: process.execPath,
    args: ['-e', "setTimeout(() => process.stdout.write('isolated-tool\\n'), 60)"],
    timeout_ms: 2000,
  };
  const result = await pool.request('localTool.execute', authorizedShellPayload(input), {
    onProgress: (item) => progress.push(item),
  });
  assert.match(String(result.stdout || result.output || ''), /isolated-tool/);
  assert.equal(pool.getStatus().role, 'memda-tool-process');
  assert.ok(progress.length >= 1);
});

test('aborting one isolated tool cancels its shell and preserves the queued tool request', async (t) => {
  const pool = createToolPool({ env: { ...process.env, MEMDA_SHELL_PROGRESS_AFTER_MS: '10' } });
  t.after(() => pool.close());
  const controller = new AbortController();
  let startedResolve;
  const started = new Promise((resolve) => { startedResolve = resolve; });
  const slowInput = {
    command: `printf TOOL_STARTED_MARKER; ${JSON.stringify(process.execPath)} -e ${JSON.stringify('setInterval(() => {}, 1000)')}`,
    timeout_ms: 5000,
  };
  const fastInput = { command: 'printf SECOND_TOOL_COMPLETED', timeout_ms: 3000 };
  const first = pool.request('localTool.execute', authorizedShellPayload(slowInput), {
    signal: controller.signal,
    onProgress(item) {
      if (item?.command?.includes('TOOL_STARTED_MARKER')) startedResolve(item);
    },
  });
  const firstOutcome = first.then((result) => ({ result }), (error) => ({ error }));
  const second = pool.request('localTool.execute', authorizedShellPayload(fastInput));
  const secondOutcome = second.then((result) => ({ result }), (error) => ({ error }));
  await Promise.all([
    started,
    waitFor(() => pool.getStatus().pendingClientRequests === 2, { label: 'both isolated tool requests admitted' }),
  ]);
  const originalPid = pool.getStatus().pid;
  controller.abort();
  assert.equal((await firstOutcome).error?.code, 'ABORT_ERR');
  assert.equal((await firstOutcome).error?.outcome, 'commit_unknown');
  assert.equal(pool.getStatus().pendingClientRequests, 2, 'caller settlement must retain physical occupancy until child response');
  assert.equal(pool.getStatus().pid, originalPid);
  const secondResult = await secondOutcome;
  assert.equal(secondResult.error, undefined);
  const result = secondResult.result;
  assert.match(String(result.stdout || result.output || ''), /SECOND_TOOL_COMPLETED/);
  assert.equal(pool.getStatus().pid, originalPid);
  assert.equal(pool.getStatus().pendingClientRequests, 0);
  assert.equal(pool.getStatus().pendingClientBytes, 0);
});

test('timing out one cooperative isolated tool preserves the queued tool request', async (t) => {
  const timers = [];
  const pool = createToolPool({
    env: { ...process.env, MEMDA_SHELL_PROGRESS_AFTER_MS: '10' },
    setTimeoutFn(fn, ms) {
      const timer = { fn, ms, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimeoutFn() {},
  });
  t.after(() => pool.close());
  // Warm the child so cold-spawn latency never eats the slow request's wall-clock deadline.
  await pool.start();
  // The request deadline is driven ONLY by the injected setTimeoutFn above (the test fires
  // the captured timer by hand). The pool ALSO forwards that absolute `deadlineAt` to the
  // child, whose execution queue enforces it on the REAL clock at enqueue time — so a
  // near-future deadline is a race: under host load the starved child can receive the
  // request after the deadline has already passed and reject it with
  // MEMDA_RUNTIME_QUEUE_DEADLINE_EXPIRED before the tool ever runs, so no
  // TOOL_TIMEOUT_STARTED progress is emitted and the tool is never exercised. Keep the
  // deadline far outside any scheduling jitter so the manual timer is the only thing that
  // can settle the request; the injected clock stays the sole driver.
  const requestTimeoutMs = 45_000;
  let startedFlag = false;
  // The slow tool must still be RUNNING when the request deadline is fired, so the shell's
  // own timeout sits above the request deadline and can never self-terminate it first.
  const slowInput = {
    command: `printf TOOL_TIMEOUT_STARTED; ${JSON.stringify(process.execPath)} -e ${JSON.stringify('setInterval(() => {}, 1000)')}`,
    timeout_ms: 90_000,
  };
  const fastInput = { command: 'printf TOOL_AFTER_TIMEOUT_COMPLETED', timeout_ms: 3000 };
  const first = pool.request('localTool.execute', authorizedShellPayload(slowInput), {
    timeoutMs: requestTimeoutMs, /* fake-clock: armed through the injected setTimeoutFn above; the test fires the captured timer */
    onProgress(item) {
      if (item?.command?.includes('TOOL_TIMEOUT_STARTED')) startedFlag = true;
    },
  });
  const firstOutcome = first.then((result) => ({ result }), (error) => ({ error }));
  const second = pool.request('localTool.execute', authorizedShellPayload(fastInput));
  const secondOutcome = second.then((result) => ({ result }), (error) => ({ error }));
  await Promise.all([
    // Bounded through this file's own hang guard: a lost progress delivery becomes a NAMED
    // failure instead of an unbounded await that stalls the whole file process.
    waitFor(() => startedFlag, { label: 'slow tool forwarded TOOL_TIMEOUT_STARTED progress' }),
    waitFor(() => pool.getStatus().pendingClientRequests === 2, { label: 'both timeout tool requests admitted' }),
  ]);
  const originalPid = pool.getStatus().pid;
  timers.find((timer) => timer.ms === requestTimeoutMs).fn();
  const timeout = (await firstOutcome).error;
  assert.equal(timeout?.code, 'MEMDA_RUNTIME_PROCESS_TIMEOUT');
  assert.equal(timeout?.outcome, 'commit_unknown');
  assert.equal(pool.getStatus().pid, originalPid);
  const secondResult = await secondOutcome;
  assert.equal(secondResult.error, undefined);
  assert.match(String(secondResult.result.stdout || secondResult.result.output || ''), /TOOL_AFTER_TIMEOUT_COMPLETED/);
  assert.equal(pool.getStatus().pid, originalPid);
  assert.equal(pool.getStatus().pendingClientRequests, 0);
  assert.equal(pool.getStatus().pendingClientBytes, 0);
});

test('runtime process startup is deadline-bounded and reaps a never-ready child', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-runtime-never-ready-'));
  const workerPath = path.join(dir, 'worker.js');
  fs.writeFileSync(workerPath, 'setInterval(() => {}, 1000);\n');
  /* timing-keep: one-sided; the fixture child never reports ready, so only the startup deadline can end start() */
  const pool = new RuntimeProcessPool({ workerPath, startupTimeoutMs: 100 });
  t.after(async () => {
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await assert.rejects(pool.start(), (error) => error.code === 'MEMDA_RUNTIME_PROCESS_START_TIMEOUT');
  assert.equal(pool.getStatus().pid, null);
  assert.equal(pool.getStatus().ready, false);
});

test('runtime child cancellation reaches the held daemon-side parent-owner callback', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-parent-owner-cancel-child-'));
  const workerPath = path.join(dir, 'worker.js');
  const parentOwnerPath = path.resolve(__dirname, '..', 'lib', 'parent-brain-owner-client.js');
  const contextPath = path.resolve(__dirname, '..', 'lib', 'runtime-execution-context.js');
  fs.writeFileSync(workerPath, `
    const parentOwner = require(${JSON.stringify(parentOwnerPath)});
    const executionContext = require(${JSON.stringify(contextPath)});
    const controllers = new Map();
    process.send({ type: 'ready', status: { ready: true } });
    process.on('message', (message) => {
      if (parentOwner.handleMessage(message)) return;
      if (message.type === 'request' && message.op === 'exercise-parent-owner') {
        const contextController = new AbortController();
        const callerController = new AbortController();
        controllers.set(message.requestId, contextController);
        const cancelled = executionContext.run(
          { signal: contextController.signal, deadlineAt: message.deadlineAt },
          () => parentOwner.request('fixture.owner', { tag: 'cancelled' }, { timeoutMs: 5000, signal: callerController.signal }),
        );
        const unrelated = parentOwner.request('fixture.owner', { tag: 'unrelated' }, { timeoutMs: 5000 });
        Promise.allSettled([cancelled, unrelated]).then(
          (results) => process.send({
            type: 'response', requestId: message.requestId,
            result: results.map((item) => item.status === 'fulfilled'
              ? { status: item.status, value: item.value }
              : { status: item.status, code: item.reason?.code, outcome: item.reason?.outcome }),
          }),
        ).finally(() => controllers.delete(message.requestId));
      } else if (message.type === 'request' && message.op === 'exercise-parent-owner-timeout') {
        parentOwner.request('fixture.owner', { tag: 'timeout' }, { timeoutMs: 100 }).then(
          (result) => process.send({ type: 'response', requestId: message.requestId, result }),
          (error) => process.send({ type: 'response', requestId: message.requestId, error: { code: error.code, message: error.message, outcome: error.outcome } }),
        );
      }
      if (message.type === 'cancel') {
        controllers.get(message.requestId)?.abort();
        process.send({ type: 'test-child-aborted', requestId: message.requestId });
      }
      if (message.type === 'close') {
        process.send({ type: 'closed' });
        process.disconnect();
      }
    });
  `);
  const ownerRequests = [];
  let ownerStartedResolve;
  const ownerStarted = new Promise((resolve) => { ownerStartedResolve = resolve; });
  let releaseOwner = null;
  let releaseUnrelated = null;
  const pool = new RuntimeProcessPool({
    workerPath,
    workerRequestHandler: (request) => {
      ownerRequests.push(request);
      if (ownerRequests.length === 2) ownerStartedResolve();
      return new Promise((resolve, reject) => {
        if (request.payload.tag === 'cancelled' || request.payload.tag === 'timeout') {
          request.options.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('owner callback observed cancellation'), { code: 'ABORT_ERR', outcome: 'commit_unknown' }));
          }, { once: true });
          releaseOwner = () => resolve({ ok: true });
        } else {
          releaseUnrelated = () => resolve({ ok: true });
        }
      });
    },
  });
  t.after(async () => {
    releaseOwner?.();
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const controller = new AbortController();
  const childAborted = new Promise((resolve) => {
    const onMessage = (message) => {
      if (message?.type !== 'test-child-aborted') return;
      pool.child?.off('message', onMessage);
      resolve(message);
    };
    pool.start().then(() => pool.child?.on('message', onMessage));
  });
  const pending = pool.request('exercise-parent-owner', {}, { signal: controller.signal });
  const pendingOutcome = pending.then((result) => ({ result }), (error) => ({ error }));
  await ownerStarted;
  assert.equal(ownerRequests.length, 2);
  controller.abort();
  await childAborted;
  assert.equal(ownerRequests.find((request) => request.payload.tag === 'cancelled').options.signal?.aborted, true);
  assert.equal(ownerRequests.find((request) => request.payload.tag === 'unrelated').options.signal?.aborted, false);
  releaseUnrelated?.();
  assert.equal((await pendingOutcome).error?.code, 'ABORT_ERR');
  await waitFor(() => pool.getStatus().pendingClientRequests === 0, { label: 'parent-owner cancellation response settlement' });
  assert.equal(pool.getStatus().pendingClientRequests, 0);
  assert.equal(pool.getStatus().pendingClientBytes, 0);

  const timeoutTask = pool.request('exercise-parent-owner-timeout', {});
  const timeoutOutcome = timeoutTask.then((result) => ({ result }), (error) => ({ error }));
  await waitFor(() => ownerRequests.some((request) => request.payload.tag === 'timeout'), { label: 'parent-owner timeout admission' });
  const timeoutSignal = ownerRequests.find((request) => request.payload.tag === 'timeout').options.signal;
  if (!timeoutSignal.aborted) await new Promise((resolve) => timeoutSignal.addEventListener('abort', resolve, { once: true }));
  const timeoutResult = await timeoutOutcome;
  assert.equal(timeoutResult.error?.code, 'MEMDA_PARENT_BRAIN_OWNER_TIMEOUT');
  assert.equal(timeoutResult.error?.outcome, 'commit_unknown');
});

test('parent-owner client rejects invalid, oversized, pre-aborted, and expired requests before IPC', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-parent-owner-validation-'));
  const workerPath = path.join(dir, 'worker.js');
  const parentOwnerPath = path.resolve(__dirname, '..', 'lib', 'parent-brain-owner-client.js');
  const contextPath = path.resolve(__dirname, '..', 'lib', 'runtime-execution-context.js');
  fs.writeFileSync(workerPath, `
    const parentOwner = require(${JSON.stringify(parentOwnerPath)});
    const executionContext = require(${JSON.stringify(contextPath)});
    process.send({ type: 'ready', status: { ready: true } });
    process.on('message', async (message) => {
      if (parentOwner.handleMessage(message)) return;
      if (message.type !== 'request') return;
      const cyclic = {}; cyclic.self = cyclic;
      const aborted = new AbortController(); aborted.abort();
      const describe = (promise) => promise.then(
        () => ({ code: 'unexpected-pass' }),
        (error) => ({ code: error.code, outcome: error.outcome }),
      );
      const results = await Promise.all([
        describe(parentOwner.request('cyclic', cyclic)),
        describe(parentOwner.request('oversized', { value: 'x'.repeat(8 * 1024 * 1024 + 128) })),
        describe(parentOwner.request('aborted', {}, { signal: aborted.signal })),
        describe(executionContext.run({ deadlineAt: Date.now() - 1 }, () => parentOwner.request('expired', {}))),
      ]);
      process.send({ type: 'response', requestId: message.requestId, result: results });
    });
  `);
  let ownerCalls = 0;
  const pool = new RuntimeProcessPool({
    workerPath,
    workerRequestHandler: async () => { ownerCalls += 1; return { unexpected: true }; },
  });
  t.after(async () => {
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const result = await pool.request('validate-owner');
  assert.deepEqual(result, [
    { code: 'MEMDA_PARENT_BRAIN_OWNER_INVALID' },
    { code: 'MEMDA_PARENT_BRAIN_OWNER_REQUEST_TOO_LARGE' },
    { code: 'ABORT_ERR', outcome: 'cancelled_before_start' },
    { code: 'MEMDA_PARENT_BRAIN_OWNER_DEADLINE_EXCEEDED', outcome: 'cancelled_before_start' },
  ]);
  assert.equal(ownerCalls, 0);
});

test('parent-owner client bounds retained count and bytes without consuming rejected request ids', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-parent-owner-bounds-'));
  const workerPath = path.join(dir, 'worker.js');
  const parentOwnerPath = path.resolve(__dirname, '..', 'lib', 'parent-brain-owner-client.js');
  const contextPath = path.resolve(__dirname, '..', 'lib', 'runtime-execution-context.js');
  fs.writeFileSync(workerPath, `
    const parentOwner = require(${JSON.stringify(parentOwnerPath)});
    const executionContext = require(${JSON.stringify(contextPath)});
    const controllers = new Map();
    process.send({ type: 'ready', status: { ready: true } });
    process.on('message', (message) => {
      if (parentOwner.handleMessage(message)) return;
      if (message.type === 'request' && message.op.startsWith('parent-owner-flood')) {
        const controller = new AbortController();
        controllers.set(message.requestId, controller);
        const count = message.op.endsWith('count') ? 65 : 14;
        const value = message.op.endsWith('bytes') ? 'x'.repeat(600 * 1024) : 'small';
        const tasks = executionContext.run({ signal: controller.signal, deadlineAt: message.deadlineAt }, () =>
          Array.from({ length: count }, (_, index) => parentOwner.request(
            'fixture.owner', { kind: message.op, index, value }, { timeoutMs: 5000 },
          ).then(
            () => ({ ok: true }),
            (error) => ({ code: error.code, outcome: error.outcome, retryAfterMs: error.retryAfterMs }),
          ))
        );
        Promise.all(tasks).then((results) => {
          const deferred = results.find((result) => result.code === 'MEMDA_PARENT_BRAIN_OWNER_QUEUE_FULL');
          const summary = {
            admitted: results.filter((result) => result.code !== 'MEMDA_PARENT_BRAIN_OWNER_QUEUE_FULL').length,
            queueFull: results.filter((result) => result.code === 'MEMDA_PARENT_BRAIN_OWNER_QUEUE_FULL').length,
            retryAfterMs: deferred?.retryAfterMs,
          };
          process.send({ type: 'parent-owner-batch-summary', requestId: message.requestId, summary });
          process.send({ type: 'response', requestId: message.requestId, result: summary });
        }).finally(() => controllers.delete(message.requestId));
      } else if (message.type === 'request' && message.op === 'parent-owner-single') {
        parentOwner.request('fixture.owner', { kind: 'single' }, { timeoutMs: 5000 }).then(
          (result) => process.send({ type: 'response', requestId: message.requestId, result }),
          (error) => process.send({ type: 'response', requestId: message.requestId, error: { code: error.code, message: error.message } }),
        );
      } else if (message.type === 'cancel') {
        controllers.get(message.requestId)?.abort();
      } else if (message.type === 'close') {
        process.send({ type: 'closed' });
        process.disconnect();
      }
    });
  `);
  const ownerRequests = [];
  const pool = new RuntimeProcessPool({
    workerPath,
    workerRequestHandler: (request) => {
      if (request.payload.kind === 'single') return Promise.resolve({ ok: true });
      ownerRequests.push(request);
      return new Promise((resolve, reject) => {
        request.options.signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('owner callback cancelled'), { code: 'ABORT_ERR', outcome: 'commit_unknown' }));
        }, { once: true });
      });
    },
  });
  t.after(async () => {
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await pool.start();
  const source = pool.child;
  const summaries = [];
  source.on('message', (message) => {
    if (message?.type === 'parent-owner-batch-summary') summaries.push(message);
  });
  const seenOwnerIds = [];
  const originalHandleOwnerRequest = pool._handleOwnerRequest.bind(pool);
  pool._handleOwnerRequest = (child, message) => {
    seenOwnerIds.push(message.requestId);
    return originalHandleOwnerRequest(child, message);
  };

  async function runFlood(op, expectedAdmitted, expectedNextId) {
    const controller = new AbortController();
    const flood = pool.request(op, {}, { signal: controller.signal });
    const floodOutcome = flood.then((result) => ({ result }), (error) => ({ error }));
    await waitFor(() => ownerRequests.filter((request) => request.payload.kind === op).length === expectedAdmitted, {
      label: `${op} owner admission`,
    });
    controller.abort();
    assert.equal((await floodOutcome).error?.code, 'ABORT_ERR');
    await waitFor(() => summaries.some((message) => message.summary.admitted === expectedAdmitted), { label: `${op} child settlement` });
    await waitFor(() => pool.getStatus().pendingClientRequests === 0, { label: `${op} process response cleanup` });
    const current = ownerRequests.filter((request) => request.payload.kind === op);
    assert.equal(current.length, expectedAdmitted);
    assert.equal(current.every((request) => request.options.signal.aborted), true);
    const summary = summaries.find((message) => message.summary.admitted === expectedAdmitted).summary;
    assert.deepEqual(summary, { admitted: expectedAdmitted, queueFull: 1, retryAfterMs: 50 });
    await pool.request('parent-owner-single');
    assert.equal(seenOwnerIds.at(-1), expectedNextId);
  }

  await runFlood('parent-owner-flood-count', 64, 65);
  await runFlood('parent-owner-flood-bytes', 13, 79);
});

test('a child that aborts itself during a request rejects with code+signal', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-runtime-self-abort-'));
  const workerPath = path.join(dir, 'worker.js');
  // A child that reports ready, then aborts on its own signal the moment a
  // request arrives — the shape that turns into a `backfill` crash loop.
  fs.writeFileSync(workerPath, [
    "process.send({ type: 'ready', status: { ready: true } });",
    "process.on('message', (message) => {",
    "  if (message && message.type === 'request') process.abort();",
    "});",
  ].join('\n'));
  const pool = new RuntimeProcessPool({ workerPath });
  t.after(async () => {
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const outcome = await pool.request('self-abort', {}).then(
    (result) => ({ result }),
    (error) => ({ error }),
  );
  assert.ok(outcome.error, 'the in-flight request must reject when the child aborts');
  assert.equal(outcome.error.code, 'MEMDA_RUNTIME_PROCESS_EXITED');
  assert.equal(outcome.error.signal, 'SIGABRT');
  assert.equal(outcome.error.exitCode, null, 'a signal death carries no numeric exit code');
});

test('cancelled caller retains process capacity until its held child replies', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-runtime-held-child-'));
  const workerPath = path.join(dir, 'worker.js');
  fs.writeFileSync(workerPath, "let held=null;process.send({type:'ready',status:{ready:true}});process.on('message',m=>{if(m.type==='request'){held=m;process.send({type:'held'})}if(m.type==='release'&&held)process.send({type:'response',requestId:held.requestId,result:{ok:true}})})");
  const pool = new RuntimeProcessPool({ workerPath, maxPending: 1 });
  t.after(async () => { await pool.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const controller = new AbortController();
  const pending = pool.request('held', {}, { signal: controller.signal });
  const held = new Promise((resolve) => {
    const onMessage = (message) => {
      if (message.type !== 'held') return;
      pool.child.off('message', onMessage);
      resolve();
    };
    pool.child.on('message', onMessage);
  });
  await held;
  controller.abort();
  await assert.rejects(pending, error => error.code === 'ABORT_ERR');
  assert.equal(pool.pending.get(1)?.resolve, null);
  assert.equal(pool.pending.get(1)?.reject, null, 'logical settlement releases caller callbacks while physical occupancy remains');
  assert.equal(pool.getStatus().pendingClientRequests, 1);
  assert.ok(pool.getStatus().pendingClientBytes > 0);
  await assert.rejects(pool.request('overflow', {}), error => error.code === 'MEMDA_RUNTIME_PROCESS_QUEUE_FULL');
  pool.child.send({ type: 'release' });
  await waitFor(() => pool.getStatus().pendingClientRequests === 0, { label: 'held child response' });
  assert.equal(pool.getStatus().pendingClientRequests, 0);
  assert.equal(pool.getStatus().pendingClientBytes, 0);
  assert.equal(pool.getStatus().failed, 1);
  assert.equal(pool.getStatus().completed, 0);
});

test('tool cancellation grace preserves the captured physical child', () => {
  const timers = [];
  const pool = new RuntimeProcessPool({
    workerPath: __filename,
    role: 'memda-tool-process',
    setTimeoutFn: (fn) => { timers.push(fn); return fn; },
    clearTimeoutFn() {},
  });
  const child = { kill() {} };
  pool.child = child;
  pool.pending.set(1, { requestBytes: 1, child, resolve() {}, reject() {}, settled: false, timer: null, signal: null, onAbort: null });
  let retired = 0;
  pool._retire = () => { retired += 1; };
  pool._settleCaller(1, Object.assign(new Error('cancelled'), { code: 'ABORT_ERR' }));
  assert.equal(timers.length, 1, 'tool caller cancellation must retain physical occupancy during grace');
  const oldGrace = timers[0];
  pool.child = { kill() {} };
  oldGrace();
  assert.equal(retired, 0, 'stale grace must not retire a replacement child');
  pool.pending.set(2, { requestBytes: 1, child: pool.child, resolve() {}, reject() {}, settled: false, timer: null, signal: null, onAbort: null });
  pool._settleCaller(2, Object.assign(new Error('noncooperative tool'), { code: 'ABORT_ERR' }));
  timers[1]();
  assert.equal(retired, 1, 'a noncooperative tool retires only after the bounded grace');
});

test('concurrent startup flood reserves maxPending capacity before child readiness', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-runtime-startup-flood-'));
  const workerPath = path.join(dir, 'worker.js');
  fs.writeFileSync(workerPath, "let ready=false;process.on('message',m=>{if(m.type==='ready-now'){ready=true;process.send({type:'ready',status:{ready:true}})}else if(ready&&m.type==='request')process.send({type:'response',requestId:m.requestId,result:{ok:true}})})");
  const pool = new RuntimeProcessPool({ workerPath, maxPending: 2 });
  t.after(async () => { await pool.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const attempts = Array.from({ length: 100 }, () => pool.request('flood', {}).then(
    () => ({ ok: true }), (error) => ({ ok: false, code: error.code }),
  ));
  assert.ok(pool.startingCount <= 2);
  const child = pool.child;
  child.send({ type: 'ready-now' });
  const results = await Promise.all(attempts);
  assert.equal(results.filter((result) => result.ok).length, 2);
  assert.equal(results.filter((result) => result.code === 'MEMDA_RUNTIME_PROCESS_QUEUE_FULL').length, 98);
  assert.equal(pool.getStatus().pendingClientRequests, 0);
  assert.equal(pool.getStatus().pendingClientBytes, 0);
});

test('startup deadlines and aborts release only their unsent reservation before readiness', async () => {
  const timers = [];
  const pool = new RuntimeProcessPool({
    workerPath: __filename,
    maxPending: 6,
    maxQueuedBytes: 4096,
    setTimeoutFn: (fn, ms) => {
      const timer = { fn, ms, cleared: false, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimeoutFn: (timer) => { timer.cleared = true; },
  });
  let resolveStart;
  pool.start = () => new Promise((resolve) => { resolveStart = resolve; });
  const sent = [];
  pool.child = { connected: true, send: (message) => sent.push(message) };
  const controller = new AbortController();
  const contextController = new AbortController();
  const combinedOptionController = new AbortController();
  const contextDeadlineAt = Date.now() + 150;
  const expiring = runtimeExecutionContext.run({ deadlineAt: contextDeadlineAt }, () => pool.request('expiring', { a: 1 }));
  const optionDeadlineAt = Date.now() + 180;
  const optionExpiring = pool.request('option-expiring', { d: 4 }, { deadlineAt: optionDeadlineAt });
  const relativeExpiring = pool.request('relative-expiring', { e: 5 }, { timeoutMs: 250 /* fake-clock: armed through the injected setTimeoutFn above; the test fires the captured timer */ });
  const aborting = pool.request('aborting', { b: 2 }, { signal: controller.signal });
  const contextAborting = runtimeExecutionContext.run({ signal: contextController.signal }, () =>
    pool.request('context-aborting', { f: 6 }, { signal: combinedOptionController.signal }));
  const unrelated = pool.request('unrelated', { c: 3 });
  const expiringOutcome = expiring.then(() => null, error => error);
  const optionOutcome = optionExpiring.then(() => null, error => error);
  const relativeOutcome = relativeExpiring.then(() => null, error => error);
  const abortingOutcome = aborting.then(() => null, error => error);
  const contextAbortingOutcome = contextAborting.then(() => null, error => error);
  const startupRecords = new Map(Array.from(pool.startingRequests, record => [record.op, record]));

  assert.equal(pool.getStatus().startingCount, 6);
  const shortDeadlineTimers = timers.filter(timer => timer.ms < 500);
  assert.ok(shortDeadlineTimers.length >= 3, 'relative, context, and option deadlines start at enqueue');
  shortDeadlineTimers.sort((left, right) => left.ms - right.ms).slice(0, 3).forEach(timer => timer.fn());
  controller.abort();
  contextController.abort();
  assert.equal((await expiringOutcome)?.outcome, 'cancelled_before_start');
  assert.equal((await optionOutcome)?.outcome, 'cancelled_before_start');
  assert.equal((await relativeOutcome)?.outcome, 'cancelled_before_start');
  assert.equal((await abortingOutcome)?.outcome, 'cancelled_before_start');
  assert.equal((await contextAbortingOutcome)?.outcome, 'cancelled_before_start');
  assert.equal(combinedOptionController.signal.aborted, false, 'context cancellation does not mutate the caller signal');
  for (const op of ['expiring', 'option-expiring', 'relative-expiring', 'aborting', 'context-aborting']) {
    const record = startupRecords.get(op);
    assert.equal(record.payload, null, `${op} releases its payload before readiness`);
    assert.equal(record.resolve, null);
    assert.equal(record.reject, null);
  }
  assert.equal(pool.getStatus().startingCount, 1, 'unrelated startup reservation survives cancellation');
  assert.ok(pool.getStatus().startingBytes > 0);
  await assert.rejects(pool.request('byte-overflow', { body: 'x'.repeat(4100) }), error => error.code === 'MEMDA_RUNTIME_PROCESS_QUEUE_FULL');
  assert.equal(pool.getStatus().startingCount, 1, 'byte rejection does not change accepted startup count');

  pool.status.ready = true;
  resolveStart(pool);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(sent.map(message => message.op), ['unrelated'], 'cancelled requests must never be dispatched after readiness');
  assert.equal(pool.getStatus().startingCount, 0);
  assert.equal(pool.getStatus().pendingClientRequests, 1);
  pool._finish(1, null, { ok: true });
  assert.deepEqual(await unrelated, { ok: true });
});

test('synchronous startup failure and close-before-ready release request reservations once', async () => {
  const failed = new RuntimeProcessPool({ workerPath: __filename });
  failed.start = () => { throw Object.assign(new Error('sync startup failure'), { code: 'START_THROW' }); };
  await assert.rejects(failed.request('sync-fail', { value: 'bounded' }), error => {
    assert.equal(error.code, 'START_THROW');
    assert.equal(error.outcome, 'failed_before_start');
    return true;
  });
  assert.equal(failed.getStatus().startingCount, 0);
  assert.equal(failed.getStatus().startingBytes, 0);

  let resolveStart;
  const closing = new RuntimeProcessPool({ workerPath: __filename });
  closing.start = () => new Promise(resolve => { resolveStart = resolve; });
  const lateSends = [];
  const pending = closing.request('close-before-ready', { value: 'released' });
  const pendingOutcome = pending.then(() => null, error => error);
  await closing.close();
  assert.equal((await pendingOutcome)?.outcome, 'failed_before_start');
  assert.equal(closing.getStatus().startingCount, 0);
  assert.equal(closing.getStatus().startingBytes, 0);
  closing.child = { connected: true, send: message => lateSends.push(message) };
  closing.status.ready = true;
  resolveStart(closing);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(lateSends, [], 'closed startup record cannot dispatch after late readiness');
});

test('readiness cannot dispatch a startup request whose absolute deadline passed before its timer callback', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const timers = [];
  const pool = new RuntimeProcessPool({
    workerPath: __filename,
    setTimeoutFn: (fn, ms) => { const timer = { fn, ms, unref() {} }; timers.push(timer); return timer; },
    clearTimeoutFn() {},
  });
  let resolveStart;
  pool.start = () => new Promise(resolve => { resolveStart = resolve; });
  const sent = [];
  pool.child = { connected: true, send: message => {
    sent.push(message);
    if (message.type === 'request') pool._finish(message.requestId, null, { unexpectedlySent: true });
  } };
  const request = pool.request('late-after-deadline', { retained: 'payload' }, { timeoutMs: 100 });
  const outcome = request.then(() => null, error => error);
  assert.equal(timers[0].ms, 100);

  t.mock.timers.tick(101);
  pool.status.ready = true;
  resolveStart(pool);
  assert.equal((await outcome)?.outcome, 'cancelled_before_start');
  assert.deepEqual(sent, [], 'predispatch deadline fence must not depend on timer callback delivery');
  assert.equal(pool.getStatus().startingCount, 0);
  assert.equal(pool.getStatus().pendingClientRequests, 0);
});

test('a stale startup timeout cannot clear replacement-child state', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-runtime-start-generation-'));
  const workerPath = path.join(dir, 'worker.js');
  fs.writeFileSync(workerPath, "process.on('message', message => { if (message.type === 'close') process.exit(0); });\n");
  const pool = new RuntimeProcessPool({ workerPath, startupTimeoutMs: 100 });
  const oldStart = pool.start().catch(error => error);
  const oldChild = pool.child;
  assert.ok(oldChild);

  pool._retire();
  pool.startupTimeoutMs = 500;
  const replacementStartCall = pool.start();
  const replacementStart = pool.startPromise;
  const replacementStartOutcome = replacementStartCall.catch(error => error);
  const replacementChild = pool.child;
  assert.ok(replacementChild);
  assert.notEqual(replacementChild, oldChild);
  pool.status.ready = true;
  pool.status.pid = replacementChild.pid;
  t.mock.timers.tick(100);

  assert.equal((await oldStart)?.code, 'MEMDA_RUNTIME_PROCESS_START_TIMEOUT');
  assert.equal(pool.child, replacementChild);
  assert.equal(pool.startPromise, replacementStart);
  assert.equal(pool.status.ready, true);
  assert.equal(pool.status.pid, replacementChild.pid);

  t.mock.timers.reset();
  await pool.close();
  await replacementStartOutcome;
  fs.rmSync(dir, { recursive: true, force: true });
});

test('idle retirement is suppressed while a startup reservation is live', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pool = new RuntimeProcessPool({ workerPath: __filename, idleTimeoutMs: 100 });
  const child = { connected: true, kill() {} };
  pool.child = child;
  pool.status.ready = true;
  const startingRequest = {};
  pool.startingRequests.add(startingRequest);
  pool.startingCount = 1;
  pool._armIdle();
  t.mock.timers.tick(100);
  assert.equal(pool.child, child, 'idle callback cannot retire a child with starting work');
  assert.equal(pool.status.retiredIdle, 0);
});

test('tool bootstrap carries configured request limits without widening defaults', async (t) => {
  const payload = { blob: 'x'.repeat(300 * 1024) };
  const configured = createToolPool({ maxRequestBytes: 512 * 1024, maxQueuedBytes: 512 * 1024, testOps: true });
  t.after(() => configured.close());
  const accepted = await configured.request('__testProcessEnv', payload);
  assert.equal(accepted.memdaRole, 'memda-tool-process');

  const defaulted = new RuntimeProcessPool({
    workerPath: path.join(__dirname, '..', 'workers', 'runtime-worker.js'),
    role: 'memda-tool-process', testOps: true,
  });
  t.after(() => defaulted.close());
  await assert.rejects(defaulted.request('__testProcessEnv', payload), error => error.code === 'MEMDA_RUNTIME_PROCESS_REQUEST_TOO_LARGE');
});

test('goal-proof witness crosses the real tool-process boundary and verifies in the parent', async (t) => {
  const authority = new ArtifactAuthority();
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ipc-witness-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'src'));
  const goalProofContext = {
    goalId: 'goal-ipc-witness',
    contractVersion: 2,
    objectiveHash: 'b'.repeat(64),
    attemptNo: 2,
    providerRunId: 'provider-run-ipc-witness',
  };
  const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
  const pool = createToolPool({
    artifactAuthorityBootstrap: authority.workerBootstrap(),
  });
  t.after(() => pool.close());

  async function edit(file, context, extraInput = {}) {
    fs.writeFileSync(path.join(root, 'src', file), 'alpha\n');
    const input = { file_path: `src/${file}`, old_string: 'alpha', new_string: 'beta', ...extraInput };
    const grant = issueExecutionGrant({ tool: 'edit_file', input, cwd: root, projectRoot: root });
    return pool.request('localTool.execute', {
      name: 'edit_file',
      input,
      context: { cwd: root, projectRoot: root, executionGrant: grant, ...context },
    });
  }
  const verifyContext = (file, extra = {}) => ({
    ...goalProofContext, toolCallId: 'call-ipc-1', projectRoot: root, path: `src/${file}`, ...extra,
  });

  await t.test('signed witness verifies against the shared authority only', async () => {
    const result = await edit('a.txt', { toolCallId: 'call-ipc-1', goalProofContext });
    assert.equal(result.edited, true);
    assert.equal(fs.readFileSync(path.join(root, 'src', 'a.txt'), 'utf8'), 'beta\n');
    assert.ok(result.localWitness, JSON.stringify(result));
    assert.equal(result.localWitness.operation, 'modify');
    assert.equal(result.localWitness.path, 'src/a.txt');
    assert.equal(result.localWitness.before.digest, sha256('alpha\n'));
    assert.equal(result.localWitness.after.digest, sha256('beta\n'));
    assert.equal(verifyLocalWitness(result.localWitness, { authority, context: verifyContext('a.txt') }).ok, true);
    assert.equal(verifyLocalWitness(result.localWitness, {
      authority: new ArtifactAuthority(), context: verifyContext('a.txt'),
    }).ok, false);
    assert.equal(JSON.stringify(result).includes(authority.workerBootstrap().privateKeyPkcs8Der), false);
  });

  await t.test('forged goalProofContext inside input does not override the real context', async () => {
    const forged = { ...goalProofContext, goalId: 'forged' };
    const result = await edit('b.txt', { toolCallId: 'call-ipc-1', goalProofContext }, { goalProofContext: forged });
    assert.ok(result.localWitness, JSON.stringify(result));
    assert.equal(verifyLocalWitness(result.localWitness, { authority, context: verifyContext('b.txt') }).ok, true);
    assert.equal(verifyLocalWitness(result.localWitness, {
      authority, context: verifyContext('b.txt', { goalId: 'forged' }),
    }).ok, false);
  });

  await t.test('without a toolCallId the projection drops the proof context and no witness is produced', async () => {
    const result = await edit('c.txt', { goalProofContext });
    assert.equal(result.edited, true);
    assert.equal(fs.readFileSync(path.join(root, 'src', 'c.txt'), 'utf8'), 'beta\n');
    assert.equal('localWitness' in result, false);
  });

});
test('runtime worker starts usage-observation delivery so scheduler jobs do not drop usage rows', async (t) => {
  const pool = createPool();
  t.after(() => pool.close());
  const env = await pool.request('__testProcessEnv', {});
  assert.equal(env.usageDelivery.available, true);
});

// ── one scheduler child process per scheduler pool ──────────
const SCHEDULER_POOLS = ['io', 'llm', 'llm_background', 'embedding', 'task', 'maintenance'];

function createSchedulerManager() {
  return new RuntimeWorkerPoolManager({
    workerPath: path.join(__dirname, '..', 'workers', 'runtime-worker.js'),
    dbProcessTestOps: true,
    resourceGovernor: { setRuntimeStatusProvider() {}, acquire() { return { release() {} }; }, getStatus() { return {}; } },
    logger: { log() {}, warn() {}, error() {} },
  });
}

function runSchedulerTestJob(manager, schedulerPool, extra = {}) {
  return manager.request(
    'scheduler.runJob',
    { jobName: '__testSchedulerJob', schedulerPool, ...extra },
    { heavy: true, schedulerPool },
  );
}

function pidIsDead(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

describe('scheduler jobs run in one child process per scheduler pool', () => {
  it('different pools run in different pids, one pool shares one pid', async (t) => {
    const manager = createSchedulerManager();
    t.after(() => manager.close());
    const [io1, llm, io2] = await Promise.all([
      runSchedulerTestJob(manager, 'io'),
      runSchedulerTestJob(manager, 'llm'),
      runSchedulerTestJob(manager, 'io'),
    ]);
    assert.notEqual(io1.pid, llm.pid);
    assert.equal(io1.pid, io2.pid);
    assert.equal(io1.pool, 'io');
    assert.equal(llm.pool, 'llm');
    const status = manager.getStatus({ includeGovernor: false });
    assert.deepEqual(Object.keys(status.dbProcesses).sort(), ['io', 'llm']);
    assert.equal(status.dbProcesses.io.pid, io1.pid);
    assert.equal(status.dbProcesses.llm.pid, llm.pid);
  });

  it('a job that blocks its event loop does not delay a job in another pool', async (t) => {
    const manager = createSchedulerManager();
    t.after(() => manager.close());
    // Warm both children so child startup cannot decide the order.
    await Promise.all([runSchedulerTestJob(manager, 'maintenance'), runSchedulerTestJob(manager, 'io')]);
    const blocked = runSchedulerTestJob(manager, 'maintenance', { blockMs: 3000 }).then(() => 'blocked');
    const other = runSchedulerTestJob(manager, 'io').then(() => 'other');
    assert.equal(await Promise.race([blocked, other]), 'other', 'the io job completes while maintenance is still blocked');
    assert.equal(await blocked, 'blocked');
  });

  it('a rare pool child retires after its grace and respawns on its next job; a warm pool keeps its child', async (t) => {
    let now = 5_000_000;
    // Cadence comes from the injected clock; the retirement itself is observed in real time on the
    // production rare-pool grace (10 s). The warm window keeps its 120 s default.
    const manager = new RuntimeWorkerPoolManager({
      workerPath: path.join(__dirname, '..', 'workers', 'runtime-worker.js'),
      dbProcessTestOps: true,
      resourceGovernor: { setRuntimeStatusProvider() {}, acquire() { return { release() {} }; }, getStatus() { return {}; } },
      logger: { log() {}, warn() {}, error() {} },
      now: () => now,
    });
    t.after(() => manager.close());
    // io ticks every 30 s; llm's last gap is 120 s.
    await runSchedulerTestJob(manager, 'llm');
    const io1 = await runSchedulerTestJob(manager, 'io');
    now += 30000;
    const io2 = await runSchedulerTestJob(manager, 'io');
    now += 90000;
    const llm1 = await runSchedulerTestJob(manager, 'llm');
    assert.equal(io1.pid, io2.pid);
    const status = manager.getStatus({ includeGovernor: false }).dbProcesses;
    assert.equal(status.llm.idleTimeoutMs, SCHEDULER_CHILD_COLD_GRACE_MS);
    assert.equal(status.io.idleTimeoutMs, 120000);
    await waitFor(() => manager.getDbProcessPool('llm').getStatus().retiredIdle === 1, { label: 'the rare pool child retires after its grace' });
    assert.equal(manager.getDbProcessPool('llm').getStatus().pid, null);
    assert.equal(manager.getDbProcessPool('io').getStatus().pid, io1.pid, 'the warm pool child is still resident');
    await waitFor(() => pidIsDead(llm1.pid), { label: `retired llm pid ${llm1.pid} exits` });
    const io3 = await runSchedulerTestJob(manager, 'io');
    assert.equal(io3.pid, io1.pid, 'retiring another pool never touches this child');
    now += 120000;
    const llm2 = await runSchedulerTestJob(manager, 'llm');
    assert.notEqual(llm2.pid, llm1.pid, 'the next job respawns its own child');
    assert.equal(llm2.pool, 'llm');
  });

  it('close() closes every child and each recorded pid is dead', async () => {
    const manager = createSchedulerManager();
    const results = await Promise.all(SCHEDULER_POOLS.map((pool) => runSchedulerTestJob(manager, pool)));
    const pids = results.map((result) => result.pid);
    assert.equal(new Set(pids).size, SCHEDULER_POOLS.length);
    for (const pid of pids) assert.equal(pidIsDead(pid), false, `pid ${pid} is alive before close`);
    await manager.close();
    for (const pid of pids) {
      await waitFor(() => pidIsDead(pid), { label: `pid ${pid} exits after close` });
    }
    assert.deepEqual(manager.getStatus({ includeGovernor: false }).dbProcesses, {});
  });

  it('the default budget covers every pool child plus the default child, the tool process, daemon, owner and two readers', async (t) => {
    const manager = createSchedulerManager();
    t.after(() => manager.close());
    await Promise.all(SCHEDULER_POOLS.map((pool) => runSchedulerTestJob(manager, pool)));
    // The test children have no brain open; mark each as holding the one read
    // connection a real scheduler child holds, as the phantom-flag tests do.
    for (const pool of SCHEDULER_POOLS) manager.getDbProcessPool(pool).status.dbConnectionOpen = true;
    const restore = sqliteConnectionBudget.configureRuntimeStatusProvider(() => manager.getStatus({ includeGovernor: false }));
    t.after(restore);
    const budget = sqliteConnectionBudget.getSqliteConnectionBudgetStatus();
    assert.equal(budget.by_role.runtime, SCHEDULER_POOLS.length);
    assert.ok(budget.open <= budget.max, `${budget.open} open of ${budget.max}`);
    const daemon = 1; const owner = 1; const readers = 2; const defaultChild = 1; const toolProcess = 1;
    assert.ok(
      sqliteConnectionBudget.maxConnections({}) >= daemon + owner + readers + SCHEDULER_POOLS.length + defaultChild + toolProcess,
      'DEFAULT_MAX_CONNECTIONS must admit every child live at once',
    );
  });
});

describe('a full connection budget refuses one more scheduler child without crashing', () => {
  let previousMax;
  before(() => {
    previousMax = process.env.MEMDA_SQLITE_MAX_CONNECTIONS;
    process.env.MEMDA_SQLITE_MAX_CONNECTIONS = '4';
  });
  after(() => {
    if (previousMax === undefined) delete process.env.MEMDA_SQLITE_MAX_CONNECTIONS;
    else process.env.MEMDA_SQLITE_MAX_CONNECTIONS = previousMax;
  });

  it('creating one more child fails with MEMDA_SQLITE_CONNECTION_BUDGET', async (t) => {
    const manager = createSchedulerManager();
    t.after(() => manager.close());
    const live = SCHEDULER_POOLS.slice(0, 4);
    await Promise.all(live.map((pool) => runSchedulerTestJob(manager, pool)));
    for (const pool of live) manager.getDbProcessPool(pool).status.dbConnectionOpen = true;
    const restore = sqliteConnectionBudget.configureRuntimeStatusProvider(() => manager.getStatus({ includeGovernor: false }));
    t.after(restore);
    assert.equal(sqliteConnectionBudget.getSqliteConnectionBudgetStatus().open, 4);
    await assert.rejects(
      runSchedulerTestJob(manager, 'maintenance'),
      (error) => error.code === 'MEMDA_SQLITE_CONNECTION_BUDGET',
    );
    assert.equal(manager.getDbProcessPool('maintenance').getStatus().pid, null, 'the refused pool spawned no child');
    // Already-counted children keep serving.
    const again = await runSchedulerTestJob(manager, 'io');
    assert.equal(again.pid, manager.getDbProcessPool('io').getStatus().pid);
  });
});

// ===========================================================================
// A timeout
// carries where its time went (outcome, phase, queue_ms, run_ms, child_started), read from
// the request record; a child exit carries childUptimeMs, and a boot job that dies with it
// reports signal/exit_code/child_uptime_ms/node_abi. Date is a fake clock; timers are injected.
// ===========================================================================

function capturedTimerPool(timers) {
  return new RuntimeProcessPool({
    workerPath: __filename,
    maxPending: 4,
    setTimeoutFn: (fn, ms) => { const timer = { fn, ms, unref() {} }; timers.push(timer); return timer; },
    clearTimeoutFn: () => {},
  });
}

test('a timeout before dispatch carries phase starting, queue_ms and child_started false', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const timers = [];
  const pool = capturedTimerPool(timers);
  pool.start = () => new Promise(() => {});
  const outcome = pool.request('never-ready', {}, { timeoutMs: 90_000 /* fake-clock: armed through the injected setTimeoutFn; the test fires the captured timer */ })
    .then(() => null, (error) => error);
  t.mock.timers.tick(90_002);
  timers.find((timer) => timer.ms === 90_000).fn();
  const error = await outcome;
  assert.equal(error.code, 'MEMDA_RUNTIME_PROCESS_TIMEOUT');
  assert.deepEqual(error.telemetryContext, {
    outcome: 'cancelled_before_start', phase: 'starting', queue_ms: 90_002, run_ms: 0, child_started: false,
  });
});

test('a timeout after dispatch splits queue_ms from run_ms and survives the scheduler merge', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 2_000_000 });
  const timers = [];
  const pool = capturedTimerPool(timers);
  let resolveStart;
  pool.start = () => new Promise((resolve) => { resolveStart = resolve; });
  const sent = [];
  pool.child = { connected: true, send: (message) => sent.push(message) };
  const outcome = pool.request('slow-job', {}, { timeoutMs: 120_000 /* fake-clock: armed through the injected setTimeoutFn; the test fires the captured timer */ })
    .then(() => null, (error) => error);
  t.mock.timers.tick(1_500);
  pool.status.ready = true;
  resolveStart(pool);
  await waitFor(() => sent.length === 1, { label: 'the request is dispatched to the child' });
  t.mock.timers.tick(118_501);
  timers.find((timer) => timer.ms === 120_000).fn();
  const error = await outcome;
  assert.equal(error.outcome, 'commit_unknown');
  assert.deepEqual(error.telemetryContext, {
    outcome: 'commit_unknown', phase: 'sent', queue_ms: 1_500, run_ms: 118_501, child_started: true,
  });
  // lib/scheduler.js keeps an existing telemetryContext when it adds its own job fields,
  // and telemetry.trackError spreads err.telemetryContext into the row meta.
  const { Scheduler } = require('../lib/scheduler');
  Scheduler.prototype._attachSchedulerTelemetryContext.call(
    { _schedulerModelSnapshot: () => ({}) },
    error,
    { descriptor: { name: 'note-dedupe', pool: 'db' } },
    { trigger: 'interval', durationMs: 120_001 },
  );
  for (const [key, value] of Object.entries({ outcome: 'commit_unknown', phase: 'sent', queue_ms: 1_500, run_ms: 118_501, child_started: true, scheduler_job: 'note-dedupe' })) {
    assert.equal(error.telemetryContext[key], value, key);
  }
});

test('a child that aborts itself yields a boot row with signal, exit_code, child_uptime_ms, node_abi', async (t) => {
  const { startBootJobWithRetry } = require('../lib/boot-job-retry');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-runtime-boot-abort-'));
  const workerPath = path.join(dir, 'worker.js');
  fs.writeFileSync(workerPath, [
    "process.send({ type: 'ready', status: { ready: true } });",
    "process.on('message', (message) => {",
    "  if (message && message.type === 'request') process.abort();",
    "});",
  ].join('\n'));
  const pool = new RuntimeProcessPool({ workerPath });
  t.after(async () => {
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const reports = [];
  const details = await startBootJobWithRetry('db-process:default', () => pool.request('self-abort', {}), {
    logger: { error() {} },
    onReport: (row) => reports.push(row),
  }).completion;
  assert.equal(reports.length, 1);
  assert.equal(details.code, 'MEMDA_RUNTIME_PROCESS_EXITED');
  assert.equal(details.signal, 'SIGABRT');
  assert.equal(details.exit_code, null);
  assert.ok(Number.isInteger(details.child_uptime_ms) && details.child_uptime_ms >= 0, `child_uptime_ms=${details.child_uptime_ms}`);
  assert.equal(details.node_abi, process.versions.modules);
});
