'use strict';

// workers/read-pool-worker.js:2584-2639 dispatches every task through
//
//   Promise.resolve()
//     .then(() => _runOp(...))
//     .then(onFulfilled, onRejected)   // two-arg .then()
//     .finally(...)
//
// `_assertTaskLive(task)` is the FIRST line of `onFulfilled` (:2587). If the task
// expired between _runOp resolving and that line running, the throw happens INSIDE
// onFulfilled — which a two-arg `.then(onFulfilled, onRejected)` does NOT catch
// (onRejected only handles rejection of the promise `.then` was chained onto). No
// unhandledRejection handler was installed either, so Node kills the whole worker
// thread, taking any other in-flight/queued request on that worker down with it.
//
// These tests talk to the REAL workers/read-pool-worker.js directly over a raw
// worker_threads.Worker — bypassing lib/read-pool-client.js's own timeout timer —
// so the worker's *own* `task.deadline` check is what's exercised, deterministically,
// without racing the client's local setTimeout (which, per read-pool-client.js:719-724,
// can independently drop `pending` before the worker even responds).

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Worker } = require('node:worker_threads');
const { waitFor: sharedWaitFor } = require('../../../tools/wait-for');

const WORKER_PATH = path.resolve(__dirname, '../workers/read-pool-worker.js');

let nextRequestId = 1;

// Minimal protocol harness talking directly to the real worker file, so we control
// `deadline` independently of any client-side cancellation timer.
function createRawWorker() {
  // The `ping` op's rawSleepMs / triggerUncaughtFault affordances are inert unless this is
  // set (workers/read-pool-worker.js:897). They default OFF in production because
  // triggerUncaughtFault deliberately kills the worker; the tests opt in explicitly here.
  const worker = new Worker(WORKER_PATH, { env: { ...process.env, CTM_READPOOL_TEST_HOOKS: '1' } });
  const pending = new Map(); // requestId -> resolve
  const events = [];
  let exited = false;
  let exitCode = null;
  let workerErrors = 0;

  const readyPromise = new Promise((resolve) => {
    worker.once('message', function onFirst(msg) {
      if (msg && msg.type === 'ready') resolve(msg);
      else worker.once('message', onFirst);
    });
  });

  worker.on('message', (msg) => {
    events.push(msg);
    if (msg && msg.type === 'response' && pending.has(msg.requestId)) {
      const resolve = pending.get(msg.requestId);
      pending.delete(msg.requestId);
      resolve(msg);
    }
  });
  // A pre-fix crash surfaces here (uncaught exception inside the worker triggers
  // the 'error' event on this side). Capture it instead of letting Node crash the
  // whole test process — the count/records are exactly what test 1 asserts against.
  worker.on('error', () => { workerErrors += 1; });
  worker.on('exit', (code) => { exited = true; exitCode = code; });

  function send(op, payload, { deadline = 0, requestClass = 'interactive', priority = 'high' } = {}) {
    const requestId = nextRequestId++;
    const cancelBuffer = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    const response = new Promise((resolve) => { pending.set(requestId, resolve); });
    worker.postMessage({
      type: 'request',
      requestId,
      op,
      payload,
      deadline,
      priority,
      requestClass,
      coalesceKey: '',
      maxOutputBytes: 8 * 1024 * 1024,
      cancelBuffer,
    });
    return { requestId, response };
  }

  // No verdict deadline. The shared hang guard bounds a response that never arrives, and the
  // rethrow keeps the worker state in the failure message.
  async function waitFor(response, { label = 'response' } = {}) {
    let settled = false;
    let value;
    response.then((msg) => { settled = true; value = msg; });
    try {
      await sharedWaitFor(() => settled, { intervalMs: 5, label });
    } catch (error) {
      throw new Error(`timed out waiting for ${label} (worker alive=${!exited}, exitCode=${exitCode}, workerErrors=${workerErrors})`, { cause: error });
    }
    return value;
  }

  return {
    worker,
    readyPromise,
    send,
    waitFor,
    isAlive: () => !exited,
    exitCode: () => exitCode,
    workerErrorCount: () => workerErrors,
    async terminate() { try { await worker.terminate(); } catch { /* best-effort teardown */ } },
  };
}

const activeWorkers = [];
async function spawnWorker() {
  const rw = createRawWorker();
  activeWorkers.push(rw);
  await rw.readyPromise;
  return rw;
}

after(async () => {
  await Promise.all(activeWorkers.splice(0).map((rw) => rw.terminate()));
});

test('a task that expires mid-flight yields a normal error response and the worker stays alive', async () => {
  const rw = await spawnWorker();
  const deadline = Date.now() + 30;
  // rawSleepMs (workers/read-pool-worker.js `ping` op) has no internal liveness check —
  // it just takes 150ms of real wall-clock time, so `deadline` (30ms out) elapses while
  // the op is genuinely still running, exactly like the production readSessionOwnership /
  // getSessionIdentitiesCompact / parseTranscriptDelta collateral deaths.
  const { response } = rw.send('ping', { ts: 1, rawSleepMs: 150 }, { deadline });
  const msg = await rw.waitFor(response, { label: 'expired ping response' });

  assert.equal(msg.type, 'response');
  assert.ok(msg.error, `expected an error response for the expired task, got: ${JSON.stringify(msg)}`);
  assert.equal(msg.error.code, 'CTM_READ_POOL_REQUEST_EXPIRED');
  // Distinguishing detail: the graceful pre-dispatch cancel path
  // (_postCancelledResponse) says "expired before execution"; _assertTaskLive's
  // post-completion check does not. This confirms we hit the :2587 assert, not the
  // already-correct graceful path.
  assert.doesNotMatch(msg.error.message, /before execution/);

  assert.equal(rw.workerErrorCount(), 0, 'worker must not have raised an uncaught/unhandled fault');
  assert.ok(rw.isAlive(), `worker must not have exited (exitCode=${rw.exitCode()})`);

  // And it keeps serving: a normal subsequent request completes normally.
  const { response: response2 } = rw.send('ping', { ts: 2 });
  const msg2 = await rw.waitFor(response2, { label: 'follow-up ping response' });
  assert.deepEqual(msg2.result, { pong: true, ts: 2 });
});

test('an expired task never delivers its result to the caller', async () => {
  const rw = await spawnWorker();
  const deadline = Date.now() + 30;
  const { response } = rw.send('ping', { ts: 99, rawSleepMs: 150 }, { deadline });
  const msg = await rw.waitFor(response, { label: 'expired ping response' });

  assert.ok(msg.error, 'expired task must not resolve with a result');
  assert.equal(msg.result, undefined);
  assert.notEqual(msg.error?.code, undefined);
});

test('a service-op expiry beside a queued interactive op leaves the interactive op alive', async () => {
  const rw = await spawnWorker();
  const serviceDeadline = Date.now() + 30;
  // First request occupies the worker (becomes `active`) and will expire mid-flight.
  const { response: serviceResponse } = rw.send(
    'ping', { ts: 1, rawSleepMs: 150 }, { deadline: serviceDeadline, requestClass: 'service' },
  );
  // Second request is enqueued immediately behind it (no deadline — must survive to
  // run once the first is done), simulating an interactive op sharing this worker.
  const { response: interactiveResponse } = rw.send(
    'ping', { ts: 2 }, { requestClass: 'interactive' },
  );

  const serviceMsg = await rw.waitFor(serviceResponse, { label: 'service (expiring) response' });
  assert.ok(serviceMsg.error, 'expiring service op should surface as an error');
  assert.equal(serviceMsg.error.code, 'CTM_READ_POOL_REQUEST_EXPIRED');

  assert.ok(rw.isAlive(), 'worker must survive the service op expiry to drain the queue');

  const interactiveMsg = await rw.waitFor(interactiveResponse, { label: 'queued interactive response' });
  assert.deepEqual(interactiveMsg.result, { pong: true, ts: 2 }, 'the queued interactive op must still run to completion');
});

test('(static gate): no two-argument .then(onFulfilled, onRejected) in read-pool-worker.js', () => {
  const source = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(WORKER_PATH));
  const violations = _findTwoArgThenCalls(source);
  assert.deepEqual(
    violations,
    [],
    `found two-arg .then(fn, fn) call(s) at line(s) ${violations.join(', ')} — `
    + 'the second argument silently fails to catch a throw from the first. Use .then(fn).catch(fn) instead.',
  );
});

// Single-pass tokenizer over the WHOLE file, tracking string/template/comment state
// continuously, so a `.then(` that appears inside a comment or string literal (e.g. a
// comment quoting the old buggy code, exactly like the one a few lines above this
// function) is never mistaken for a real call site. Whenever we're in plain code and
// see literal `.then(`, we start tracking paren/bracket/brace depth for that call's
// argument list; a comma seen while that depth is back at 0 (a second top-level
// argument) is a violation. Deliberately conservative: a `.then(fn)` single-arg call,
// however complex fn's body is, never trips this — all of fn's internal commas live
// at depth >= 1 relative to the `.then(` call's own open paren.
function _findTwoArgThenCalls(source) {
  const violations = [];
  let state = 'code'; // 'code' | 'sq' | 'dq' | 'tpl' | 'line-comment' | 'block-comment'
  // Stack of open `.then(` calls currently being tracked, each with its own depth
  // counter (relative depth of (), [], {} opened since that call's own `(`) and
  // template-literal nesting counter (so `${...}` inside a tracked call's args also
  // participates in depth correctly).
  const thenStack = [];
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    const c2 = source[i + 1];
    if (state === 'line-comment') {
      if (c === '\n') state = 'code';
      i += 1;
      continue;
    }
    if (state === 'block-comment') {
      if (c === '*' && c2 === '/') { state = 'code'; i += 2; continue; }
      i += 1;
      continue;
    }
    if (state === 'sq' || state === 'dq') {
      if (c === '\\') { i += 2; continue; }
      if ((state === 'sq' && c === "'") || (state === 'dq' && c === '"')) state = 'code';
      i += 1;
      continue;
    }
    if (state === 'tpl') {
      if (c === '\\') { i += 2; continue; }
      if (c === '`') { state = 'code'; i += 1; continue; }
      if (c === '$' && c2 === '{') {
        if (thenStack.length > 0) thenStack[thenStack.length - 1].depth += 1;
        state = 'code';
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    // state === 'code'
    if (c === '/' && c2 === '/') { state = 'line-comment'; i += 2; continue; }
    if (c === '/' && c2 === '*') { state = 'block-comment'; i += 2; continue; }
    if (c === "'") { state = 'sq'; i += 1; continue; }
    if (c === '"') { state = 'dq'; i += 1; continue; }
    if (c === '`') { state = 'tpl'; i += 1; continue; }
    if (c === '.' && source.startsWith('then', i + 1) && /\s*\(/.test(source.slice(i + 5, i + 8))) {
      const parenOffset = source.slice(i + 5).indexOf('(');
      i += 5 + parenOffset + 1; // land just past the `.then(`'s own open paren
      thenStack.push({ depth: 0, twoArg: false, line: source.slice(0, i).split('\n').length });
      continue;
    }
    if (c === '(' || c === '[' || c === '{') {
      if (thenStack.length > 0) thenStack[thenStack.length - 1].depth += 1;
      i += 1;
      continue;
    }
    if (c === ')' || c === ']' || c === '}') {
      const top = thenStack[thenStack.length - 1];
      if (top && top.depth === 0 && c === ')') {
        // Reached this `.then(...)`'s own closing paren.
        thenStack.pop();
        if (top.twoArg) violations.push(top.line);
        i += 1;
        continue;
      }
      if (top) top.depth -= 1;
      i += 1;
      continue;
    }
    if (c === ',' && thenStack.length > 0 && thenStack[thenStack.length - 1].depth === 0) {
      thenStack[thenStack.length - 1].twoArg = true;
    }
    i += 1;
  }
  return violations;
}

test('backstop: an uncaught fault detached from the task chain still posts a response for the active request, then still kills the worker', async () => {
  const rw = await spawnWorker();
  const { requestId, response } = rw.send('ping', { ts: 1, triggerUncaughtFault: true });
  const msg = await rw.waitFor(response, { label: 'backstop-posted response' });

  assert.equal(msg.requestId, requestId);
  assert.ok(msg.error, 'the backstop must post an error response for the active request before dying');

  // The response (posted from inside the fault handler, before it re-throws) can win
  // the race against this side's 'error'/'exit' events — both fire off the same
  // uncaughtException, but as separate, independently-scheduled events on the parent.
  // Wait for the worker to actually go down before checking how it went down.
  // The wait is the hang guard; its label names the failure if the worker never exits.
  await sharedWaitFor(() => !rw.isAlive(), { intervalMs: 20, label: 'worker exit after uncaught fault' });
  const exited = !rw.isAlive();
  assert.ok(exited, 'a fault the task chain could never have caught must still terminate the worker (not be swallowed)');
  assert.equal(rw.workerErrorCount(), 1, 'the fault must still surface as a genuine worker error/exit — the backstop must not swallow it');
});

test('a real OOM-shaped worker death still terminates immediately and engages op-quarantine', async () => {
  // Reuses the exact synthetic-worker pattern already used by
  // tests/read-pool-op-quarantine.test.js and tests/db-owner-worker-oom-death.test.js —
  // this is a regression check that the new additions did not touch
  // that existing, already-tested contract.
  const { createReadPoolClient } = require('../lib/read-pool-client');
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-read-pool-fault-oom-'));
  const oomWorkerPath = path.join(dir, 'oom-worker.js');
  fs.writeFileSync(oomWorkerPath, `
    'use strict';
    const { parentPort } = require('node:worker_threads');
    parentPort.postMessage({ type: 'ready' });
    parentPort.on('message', (msg) => {
      if (!msg || msg.type !== 'request') return;
      throw new Error('Worker terminated due to reaching memory limit: JS heap out of memory');
    });
  `);
  const errorLines = [];
  const pool = createReadPoolClient({
    size: 1,
    workerPath: oomWorkerPath,
    logger: { error: (...args) => errorLines.push(args.join(' ')), warn: () => {}, log: () => {} },
  });
  // After a worker thread throws, the client's 'error' handler fires (rejecting the
  // in-flight request) slightly BEFORE the subsequent 'exit' handler resets
  // worker/ready — a request issued in that narrow window can be handed to the
  // already-dying worker instead of a freshly-spawned one. Mirrors the identical
  // helper in tests/read-pool-op-quarantine.test.js.
  async function waitForWorkerReset() {
    await sharedWaitFor(() => {
      const worker = pool._workers[0];
      return !worker.ready && worker.worker === null;
    }, { intervalMs: 10, label: 'read-pool worker reset after OOM-shaped death' });
  }
  try {
    await pool.start();
    // Two deaths on the same op signature; quarantine threshold in this codebase is 2
    // (see tests/read-pool-op-quarantine.test.js).
    await assert.rejects(pool.request('readSessionOwnership', { sessionId: 'oom-target' }));
    await waitForWorkerReset();
    await assert.rejects(pool.request('readSessionOwnership', { sessionId: 'oom-target' }));
    await waitForWorkerReset();
    const third = pool.request('readSessionOwnership', { sessionId: 'oom-target' });
    await assert.rejects(third, (err) => /quarantin/i.test(err?.message || ''));
  } finally {
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A V8 fatal abort (SIGABRT) skips every 'error'/'exit' handler, so the only
// evidence it leaves is a synchronous write that PRECEDED the op. This proves the whole chain in a
// real subprocess: the test-only `__abortForTest` op (armed ONLY by CTM_READ_POOL_TEST_OPS=1, and
// deliberately absent from lib/read-pool-op-registry.js) kills the process from inside the worker
// thread with SIGABRT (Node forbids `process.abort()` in a worker); the breadcrumb file it wrote
// first is read back, reported and reclaimed by scanReadPoolBreadcrumbs -- the exact boot path
// server/parts/06-run-ctm.js runs.
test('a worker killed with SIGABRT leaves a busy breadcrumb a later process reports and reclaims', async () => {
  const os = require('node:os');
  const { scanReadPoolBreadcrumbs } = require('../lib/read-pool-breadcrumb');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-read-pool-abort-'));
  const script = path.join(dir, 'abort-child.js');
  // The child is the real pool + the real worker file; only the op name and the env token are
  // test-only. No private content, no session ids, nothing but the abort and its breadcrumb dir.
  fs.writeFileSync(script, `
    'use strict';
    const { createReadPoolClient } = require(${JSON.stringify(path.resolve(__dirname, '../lib/read-pool-client.js'))});
    const client = createReadPoolClient({
      size: 1,
      bulkProcessEnabled: false,
      breadcrumbDir: process.argv[2],
      logger: { info() {}, warn() {}, error() {}, log() {} },
    });
    client.start()
      .then(() => client.request('__abortForTest', {}, { timeoutMs: 10000 }))
      .then(() => { process.exitCode = 3; })
      .catch((error) => { process.stderr.write('op rejected: ' + (error && error.message) + '\\n'); process.exitCode = 4; });
  `);
  let exitInfo = null;
  let stderr = '';
  const child = spawn(process.execPath, [script, dir], {
    // Armed for THIS child only, via its own env -- the test process never sets it.
    env: { ...process.env, CTM_READ_POOL_TEST_OPS: '1' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });
  child.on('exit', (code, signal) => { exitInfo = { code, signal }; });
  try {
    await sharedWaitFor(() => exitInfo !== null, { intervalMs: 20, label: 'read-pool abort child exit' });
    // The worker's SIGABRT kills the whole child; Node reports the signal, or 134 through a shell.
    assert.ok(
      exitInfo.signal === 'SIGABRT' || exitInfo.code === 134,
      `expected the child to die from SIGABRT (134), got ${JSON.stringify(exitInfo)}; stderr=${stderr}`,
    );

    const files = fs.readdirSync(dir).filter((name) => name.endsWith('.bc'));
    assert.equal(files.length, 1, `expected exactly one breadcrumb file, got ${JSON.stringify(files)}`);
    assert.equal(files[0], `${child.pid}-w0.bc`);
    // The file is a fixed 4096-byte record (JSON padded with spaces), so it survives the abort.
    const raw = fs.readFileSync(path.join(dir, files[0]));
    assert.equal(raw.length, 4096, 'the breadcrumb record must be a fixed 4096 bytes');
    const record = JSON.parse(raw.toString('utf8'));
    assert.equal(record.state, 'busy', `a process killed mid-op must be left 'busy', got ${JSON.stringify(record)}`);
    assert.equal(record.op, '__abortForTest');
    assert.equal(record.worker, 0);
    assert.equal(record.pid, child.pid);

    // A junk file (empty, as a process killed between open and its first write leaves) must not be
    // REPORTED as a death -- it proves no op -- but a dead owner's file is still reclaimed.
    const reaped = spawn(process.execPath, ['-e', '']);
    const deadPid = reaped.pid;
    await new Promise((resolve) => reaped.on('exit', resolve));
    fs.writeFileSync(path.join(dir, `${deadPid}-w0.bc`), '');

    // The production boot scan (server/parts/06-run-ctm.js) reports the dead process's in-flight op
    // and then reclaims the file. Gone-child pid is detected by the real defaultIsPidAlive.
    const logs = [];
    const scanned = await scanReadPoolBreadcrumbs({ dir, log: { warn: (line) => logs.push(String(line)) } });
    assert.deepEqual(scanned, { scanned: 2, reported: 1, removed: 2 });
    assert.equal(logs.length, 1, `expected exactly one death report, got ${JSON.stringify(logs)}`);
    assert.match(
      logs[0],
      new RegExp(`^\\[read-pool\\] previous process pid=${child.pid} died with in-flight op=__abortForTest worker#0 startedAt=\\d{4}-\\d{2}-\\d{2}T`),
    );
    assert.equal(fs.existsSync(path.join(dir, files[0])), false, 'the scan must unlink the dead process breadcrumb');
    assert.equal(fs.existsSync(path.join(dir, `${deadPid}-w0.bc`)), false, 'the scan must reclaim a dead pid junk file too');
  } finally {
    try { child.kill('SIGKILL'); } catch { /* expected: the child already exited from the abort */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A non-testOps process must NOT run the abort op: it is undeclared, so the client refuses it before
// any dispatch. This is the guard that keeps a production instance from ever reaching process.abort().
test('(negative): __abortForTest is refused when CTM_READ_POOL_TEST_OPS is unset', async () => {
  const previous = process.env.CTM_READ_POOL_TEST_OPS;
  try {
    delete process.env.CTM_READ_POOL_TEST_OPS;
    const { createReadPoolClient } = require('../lib/read-pool-client');
    const pool = createReadPoolClient({ size: 1, bulkProcessEnabled: false, logger: { info() {}, warn() {}, error() {}, log() {} } });
    try {
      await assert.rejects(
        pool.request('__abortForTest', {}),
        (error) => /undeclared/i.test(error?.message || ''),
      );
    } finally {
      await pool.close().catch(() => { /* expected: teardown is best-effort in a test */ });
    }
  } finally {
    if (previous === undefined) delete process.env.CTM_READ_POOL_TEST_OPS; else process.env.CTM_READ_POOL_TEST_OPS = previous;
  }
});

test('retireWhenDrained stops new work immediately and terminates once drained', async () => {
  const { createReadPoolClient } = require('../lib/read-pool-client');
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-read-pool-fault-drain-'));
  const heldWorkerPath = path.join(dir, 'held-worker.js');
  // A worker whose request is held until the test posts 'release-held': the in-flight window the
  // drain assertions need stays open by construction, not by a sleep outlasting the test's steps.
  fs.writeFileSync(heldWorkerPath, `
    'use strict';
    const { parentPort } = require('node:worker_threads');
    let held = null;
    parentPort.postMessage({ type: 'ready' });
    parentPort.on('message', (msg) => {
      if (msg?.type === 'close') { parentPort.postMessage({ type: 'closed' }); parentPort.close(); return; }
      if (msg?.type === 'release-held') {
        const task = held;
        held = null;
        if (task) parentPort.postMessage({ type: 'response', requestId: task.requestId, result: { pong: true, ts: task.payload.ts } });
        return;
      }
      if (msg?.type !== 'request') return;
      held = msg;
      parentPort.postMessage({ type: 'held-started' });
    });
  `);
  const pool = createReadPoolClient({ size: 2, workerPath: heldWorkerPath });
  try {
    await pool.start();
    const worker = pool._workers[0];
    await worker.start();
    let heldStarted = false;
    worker.worker.on('message', (msg) => { if (msg?.type === 'held-started') heldStarted = true; });

    // timeoutMs 0 disables the per-request timer (lib/read-pool-worker-handle.js:411-413,422).
    const occupying = worker.request('ping', { ts: 1 }, 0, {
      deadline: 0, requestClass: 'interactive', maxOutputBytes: 1024 * 1024,
    });
    await sharedWaitFor(() => heldStarted, { label: 'request held on the worker' });

    worker.retireWhenDrained('test-drain');
    assert.equal(worker.retiring, true, 'retireWhenDrained must mark the worker retiring synchronously');
    assert.equal(worker.isSelectable('interactive'), false, 'a retiring worker must not accept new work');
    assert.ok(worker.occupied.size > 0, 'the in-flight request must still be occupying the worker while it drains');

    worker.worker.postMessage({ type: 'release-held' });
    const result = await occupying;
    assert.deepEqual(result, { pong: true, ts: 1 }, 'the in-flight interactive request must still complete normally while draining');

    await sharedWaitFor(() => worker.ready === false, { label: 'drained retiring worker terminated' });
    assert.equal(worker.ready, false, 'the worker must terminate itself once drained');
  } finally {
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// An isolation:'process' op runs in the bulk-read CHILD, so a V8 fatal OOM
// inside that child cannot abort the server. The test-only fatal-shape op (mode 'fatal') allocates
// one large contiguous array past the worker heap cap inside the child's inner worker; the CHILD
// process dies by SIGABRT, but the PARENT pool process must stay alive, reject the op with the typed
// CTM_READ_POOL_ISOLATE_ABORTED, and then serve the next isolated op after a re-fork.
test('a fatal-shape op on the process-isolated route rejects typed and the pool re-forks (parent alive)', async () => {
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-read-pool-isolate-'));
  const script = path.join(dir, 'isolate-child.js');
  fs.writeFileSync(script, `
    'use strict';
    const { createReadPoolClient } = require(${JSON.stringify(path.resolve(__dirname, '../lib/read-pool-client.js'))});
    const client = createReadPoolClient({
      size: 1,
      bulkProcessEnabled: true,
      breadcrumbDir: process.argv[2],
      logger: { info() {}, warn() {}, error() {}, log() {} },
    });
    (async () => {
      await client.start();
      let typed = null;
      try {
        await client.request('__abortForTest', { mode: 'fatal' }, { timeoutMs: 20000 });
        typed = { missing: true };
      } catch (error) {
        typed = { code: error.code, signal: error.signal ?? null, exitCode: error.exitCode ?? null };
      }
      const after = await client.request('__abortForTest', { mode: 'ok', ts: 5 }, { timeoutMs: 20000 });
      process.stdout.write(JSON.stringify({ typed, after, alive: true }) + '\\n');
      await client.close().catch(() => {});
      process.exit(0);
    })().catch((error) => {
      process.stderr.write('isolate child failed: ' + (error && error.message) + '\\n');
      process.exit(9);
    });
  `);
  let exitInfo = null;
  let stdout = '';
  let stderr = '';
  const child = spawn(process.execPath, [script, dir], {
    env: { ...process.env, CTM_READ_POOL_TEST_OPS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => { stdout += String(chunk); });
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });
  child.on('exit', (code, signal) => { exitInfo = { code, signal }; });
  try {
    await sharedWaitFor(() => exitInfo !== null, { intervalMs: 20, label: 'isolated fatal-op child exit' });
    assert.equal(exitInfo.code, 0, `the parent pool process must survive the child abort; got ${JSON.stringify(exitInfo)}; stderr=${stderr}`);
    const parsed = JSON.parse(stdout.trim());
    assert.equal(parsed.alive, true);
    assert.equal(parsed.typed.code, 'CTM_READ_POOL_ISOLATE_ABORTED', `expected a typed isolation abort, got ${JSON.stringify(parsed.typed)}`);
    assert.ok(parsed.typed.signal === 'SIGABRT' || parsed.typed.exitCode === 134,
      `the typed abort must carry the child's signal/exit code: ${JSON.stringify(parsed.typed)}`);
    assert.deepEqual(parsed.after, { pong: true, ts: 5, testOp: '__abortForTest' },
      'the next isolated op must succeed after the pool re-forks the bulk child');
  } finally {
    try { child.kill('SIGKILL'); } catch { /* expected: the child already exited */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The SAME fatal-shape op on the THREAD route (no bulk service) runs in a
// worker thread of this subprocess, and Node's worker V8 fatal OOM cannot be caught -- it aborts the
// WHOLE subprocess. This is the meta-test that proves the mechanism is real: if Node ever makes the
// allocation graceful, this subprocess exits non-zero WITHOUT an abort signal and the test fails.
test('meta: the same fatal-shape op on the thread route aborts the subprocess (rc 134 / SIGABRT)', async () => {
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-read-pool-thread-abort-'));
  const script = path.join(dir, 'thread-abort-child.js');
  fs.writeFileSync(script, `
    'use strict';
    const { createReadPoolClient } = require(${JSON.stringify(path.resolve(__dirname, '../lib/read-pool-client.js'))});
    const client = createReadPoolClient({
      size: 1,
      bulkProcessEnabled: false,
      breadcrumbDir: process.argv[2],
      logger: { info() {}, warn() {}, error() {}, log() {} },
    });
    (async () => {
      await client.start();
      await client.request('__abortForTest', { mode: 'fatal' }, { timeoutMs: 20000 });
      process.stdout.write('SURVIVED\\n');
      process.exit(3);
    })().catch((error) => {
      process.stderr.write('thread child rejected: ' + (error && error.message) + '\\n');
      process.exit(4);
    });
  `);
  let exitInfo = null;
  let stdout = '';
  let stderr = '';
  const child = spawn(process.execPath, [script, dir], {
    env: { ...process.env, CTM_READ_POOL_TEST_OPS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => { stdout += String(chunk); });
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });
  child.on('exit', (code, signal) => { exitInfo = { code, signal }; });
  try {
    await sharedWaitFor(() => exitInfo !== null, { intervalMs: 20, label: 'thread-route fatal-op child exit' });
    assert.ok(
      exitInfo.signal === 'SIGABRT' || exitInfo.code === 134,
      `the thread route must abort the subprocess (rc 134 / SIGABRT), got ${JSON.stringify(exitInfo)}; stdout=${stdout} stderr=${stderr}`,
    );
    assert.equal(stdout.trim(), '', 'the thread route must not survive to write its success marker');
  } finally {
    try { child.kill('SIGKILL'); } catch { /* expected: the child already exited from the abort */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
