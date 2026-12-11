'use strict';

const test = require('node:test');
const { describe, before, after } = test;
const assert = require('node:assert/strict');
const {
  createReadPoolClient,
  _normalizeWorkerErrorForTests,
} = require('../lib/read-pool-client');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(20);
  }
  return predicate();
}

test('worker-side deadline expiry preserves the public timeout contract', () => {
  const error = _normalizeWorkerErrorForTests({
    message: 'Read-pool request expired: ping',
    code: 'CTM_READ_POOL_REQUEST_EXPIRED',
  }, 'ping');
  assert.match(error.message, /read-pool request timed out: ping/);
  assert.equal(error.code, 'CTM_READ_POOL_REQUEST_EXPIRED');
});

test('timed-out heavy work is cooperatively cancelled while light work uses a reserved worker', async () => {
  const pool = createReadPoolClient({ size: 3, requestTimeoutMs: 1000, closeTimeoutMs: 1000 });
  await pool.start();
  try {
    const picks = [];
    const originalPickWorker = pool._pickWorker.bind(pool);
    pool._pickWorker = (heavy, requestClass) => {
      const worker = originalPickWorker(heavy, requestClass);
      picks.push({
        heavy,
        requestClass,
        workerIndex: pool._workers.indexOf(worker),
        inFlight: worker.inFlight,
        heavyInFlight: worker.heavyInFlight,
      });
      return worker;
    };

    const heavy = pool.request('ping', { ts: 1, sleepMs: 220 }, { heavy: true, timeoutMs: 35 });
    await assert.rejects(heavy, /timed out/);

    let status = pool.getStatus();
    assert.ok(status.heavyInFlight <= 1, 'cancellation cleanup may race the timeout callback');

    const light = await pool.request('ping', { ts: 99 }, { timeoutMs: 1500 });
    assert.equal(light.ts, 99);
    const lightPick = picks.find((pick) => pick.heavy === false);
    assert.ok(lightPick, 'light request should dispatch through the light picker');
    assert.equal(lightPick.heavyInFlight, 0, 'light request used a reserved worker instead of the timed-out heavy worker');

    assert.equal(await waitUntil(() => pool.getStatus().heavyInFlight === 0, 250), true,
      'shared cancellation releases the worker well before the original 220ms operation');
    status = pool.getStatus();
    assert.equal(status.heavyInFlight, 0, 'cancel response releases the admission slot exactly once');
    assert.equal(status.workers.reduce((sum, worker) => sum + worker.inFlight, 0), 0);
  } finally {
    await pool.close();
  }
});

test('an expired request waiting behind active work never starts', async () => {
  const pool = createReadPoolClient({ size: 1, requestTimeoutMs: 1000, closeTimeoutMs: 1000 });
  await pool.start();
  try {
    const blocker = pool.request('ping', { ts: 1, sleepMs: 90 }, { timeoutMs: 500 });
    // Await the actual admission (worker occupied) instead of a fixed sleep.
    await waitUntil(() => pool.getStatus().workers.reduce((sum, w) => sum + w.inFlight, 0) > 0);
    const inputBefore = pool.getStatus().inputCount;
    // timeoutMs 20 < ping expectedMs 25, so the pool drops it on its wait budget before any worker sees it.
    await assert.rejects(
      pool.request('ping', { ts: 2, sleepMs: 200 }, { timeoutMs: 20 }),
      (error) => error?.code === 'CTM_READ_POOL_WAIT_BUDGET_EXCEEDED',
    );
    assert.equal(pool.getStatus().inputCount, inputBefore);
    assert.equal((await blocker).ts, 1);
    const drained = await pool.request('drain', {}, { timeoutMs: 500 });
    assert.equal(drained.completed, 1);
  } finally {
    await pool.close();
  }
});

// Kill-switch variant: the legacy admission (no wait budget) queues the request at the worker, which expires it there and never starts it.
describe('an expired request waiting behind active work never starts (CTM_READPOOL_WAIT_BUDGET=0)', () => {
  let previous;
  before(() => { previous = process.env.CTM_READPOOL_WAIT_BUDGET; process.env.CTM_READPOOL_WAIT_BUDGET = '0'; });
  after(() => { if (previous === undefined) delete process.env.CTM_READPOOL_WAIT_BUDGET; else process.env.CTM_READPOOL_WAIT_BUDGET = previous; });
  test('worker-side expiry', async () => {
    const pool = createReadPoolClient({ size: 1, requestTimeoutMs: 1000, closeTimeoutMs: 1000 });
    await pool.start();
    try {
      const blocker = pool.request('ping', { ts: 1, sleepMs: 90 }, { timeoutMs: 500 });
      await waitUntil(() => pool.getStatus().workers.reduce((sum, w) => sum + w.inFlight, 0) > 0);
      await assert.rejects(pool.request('ping', { ts: 2, sleepMs: 200 }, { timeoutMs: 20 }), /timed out/);
      assert.equal((await blocker).ts, 1);
      const drained = await pool.request('drain', {}, { timeoutMs: 500 });
      assert.equal(drained.completed, 1, 'the expired queued ping was cancelled without execution');
    } finally {
      await pool.close();
    }
  });
});

test('queued work with the same coalesce key keeps only the newest request', async () => {
  const pool = createReadPoolClient({ size: 1, requestTimeoutMs: 1000, closeTimeoutMs: 1000 });
  await pool.start();
  try {
    const blocker = pool.request('ping', { ts: 1, sleepMs: 80 }, { timeoutMs: 2000 });
    // Await the actual admission instead of a fixed sleep, for the same
    // load-independence reason as the "expired request" test above.
    await waitUntil(() => pool.getStatus().workers.reduce((sum, w) => sum + w.inFlight, 0) > 0);
    // This test owns the supersession contract; strict deadline behavior is covered above.
    // Leave enough headroom for schema-heavy test files running concurrently in CI.
    const stale = pool.request('ping', { ts: 2 }, { timeoutMs: 2000, coalesceKey: 'session:s1' });
    const latest = pool.request('ping', { ts: 3 }, { timeoutMs: 2000, coalesceKey: 'session:s1' });
    await assert.rejects(stale, (error) => error?.code === 'CTM_READ_POOL_REQUEST_CANCELLED');
    assert.equal((await blocker).ts, 1);
    assert.equal((await latest).ts, 3);
  } finally {
    await pool.close();
  }
});

test('heavy FIFO wait consumes the configured total timeout and removes the expired waiter', async () => {
  const pool = createReadPoolClient({ size: 3, requestTimeoutMs: 1000, closeTimeoutMs: 1000 });
  await pool.start();
  try {
    const occupying = pool.request('ping', { ts: 1, sleepMs: 220 }, { heavy: true, timeoutMs: 1000 });
    assert.equal(pool.getStatus().heavyInFlight, 1);

    // "Does not expire before its timeout" is proved by the MECHANISM -- the request is
    // queued as a FIFO waiter (not rejected synchronously on admission) and only the deadline
    // timer removes it -- rather than by a wall-clock lower bound on the elapsed ms.
    const queued = pool.request('ping', { ts: 2 }, { heavy: true, timeoutMs: 50 });
    assert.equal(pool.getStatus().heavyWaiting, 1, 'the second heavy request queues behind the slot owner instead of failing immediately');
    await assert.rejects(queued, /timed out/);
    assert.equal(pool.getStatus().heavyWaiting, 0, 'expired waiter is removed from the FIFO');
    assert.equal(pool.getStatus().heavyInFlight, 1, 'the occupying heavy request still owns the only slot');
    assert.equal((await occupying).ts, 1);
    assert.equal(pool.getStatus().heavyInFlight, 0);
  } finally {
    await pool.close();
  }
});

test('per-worker capacity refusal reports a worker_capacity snapshot to the pool', async () => {
  const pool = createReadPoolClient({ size: 3, requestTimeoutMs: 2000, closeTimeoutMs: 1000, logger: { warn() {}, info() {}, error() {}, log() {} } });
  await pool.start();
  try {
    const worker = pool._workers[0];
    worker.classInFlight.interactive = 1000; // The per-worker bound is max(4, capacity / live), so saturate the count instead
    await assert.rejects(worker.request('ping', {}, 1000, { requestClass: 'interactive' }), { code: 'QUEUE_FULL' });
    const snapshot = pool.getStatus().lastRefusals.at(-1);
    assert.equal(snapshot.reason, 'worker_capacity');
    assert.equal(snapshot.requestClass, 'interactive');
    // The worker-capacity QUEUE_FULL is counted in the status like every other QUEUE_FULL path.
    assert.equal(pool.getStatus().queueFull.interactive, 1);
  } finally {
    await pool.close();
  }
});

test('arrival doom check is strictly less-than, dead helpers are gone, rows carry idleMs and isLive', async () => {
  const pool = createReadPoolClient({ size: 1, requestTimeoutMs: 2000, closeTimeoutMs: 1000, logger: { warn() {}, info() {}, error() {}, log() {} } });
  const realNow = Date.now;
  let waiting;
  try {
    // Exactly expectedMs left is NOT doomed (matches the dequeue check's "below expectedMs" rule).
    pool._canStartClass = () => false;
    Date.now = () => 1_000_000;
    waiting = pool._acquireClassSlot('interactive', 1_000_500, 'ping', undefined, 500).then(() => null, (error) => error);
    assert.equal(pool._waitersByClass.interactive.length, 1, 'queued, not dropped as doomed');
    assert.equal(pool.getStatus().lastRefusals.length, 0);
  } finally {
    Date.now = realNow;
  }
  assert.equal(pool._leastBusy, undefined);
  assert.equal(pool._acquireHeavySlot, undefined);
  assert.equal(pool._releaseHeavySlot, undefined);
  assert.equal(pool._workers[0].isLive, false, 'never started');
  const row = pool.getStatus().workers[0];
  assert.equal(typeof row.idleMs, 'number');
  assert.ok(row.idleMs >= 0);
  assert.equal(pool.getStatus().ghostTerminations, 0);
  await pool.close();
  await waiting;
});

const FROZEN_EDGES = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, Infinity];

test('getStatus exposes the live-shape fields on a started size-1 pool', async () => {
  const pool = createReadPoolClient({ size: 1, requestTimeoutMs: 2000, closeTimeoutMs: 1000 });
  await pool.start();
  try {
    await pool.request('ping', { ts: 1 }, { timeoutMs: 1500 });
    const status = pool.getStatus();
    assert.equal(status.liveSize, 1);
    assert.equal(status.respawns, 0);
    assert.equal(status.ghostRetirements, 0);
    for (const field of ['classRunning', 'classWaiting', 'sojournMs', 'serviceMs']) {
      assert.deepEqual(Object.keys(status[field]).sort(), ['batch', 'interactive', 'service'], field);
    }
    assert.deepEqual(Object.keys(status.lastEmptyAgeMs), ['interactive']);
    assert.equal(status.lastEmptyAgeMs.interactive, 0);
    assert.ok(Array.isArray(status.lastRefusals));
    for (const histogram of [...Object.values(status.sojournMs), ...Object.values(status.serviceMs)]) {
      assert.equal(histogram.buckets.length, 13);
      assert.equal(typeof histogram.count, 'number');
      assert.equal(typeof histogram.sum, 'number');
    }
    assert.equal(status.sojournMs.interactive.count, 1);
    assert.equal(status.serviceMs.interactive.count, 1);
  } finally {
    await pool.close();
  }
});

test('histogram bucket edges are frozen', () => {
  const { _histogramEdgesForTests } = require('../lib/read-pool-client');
  assert.deepEqual([..._histogramEdgesForTests()], FROZEN_EDGES);
});

test('a request never dispatches to a busy worker while an idle or retired one exists', async () => {
  const pool = createReadPoolClient({ size: 4, requestTimeoutMs: 5000, closeTimeoutMs: 1000 });
  await pool.start();
  try {
    const picks = [];
    const originalPickWorker = pool._pickWorker.bind(pool);
    pool._pickWorker = (heavy, requestClass) => {
      const worker = originalPickWorker(heavy, requestClass);
      picks.push({ index: pool._workers.indexOf(worker), inFlight: worker.inFlight, ready: worker.ready });
      return worker;
    };
    const busy = pool.request('ping', { sleepMs: 400 }, { timeoutMs: 5000 });
    assert.equal(await waitUntil(() => pool.getStatus().inFlight === 1), true);
    const second = pool.request('ping', { ts: 2 }, { timeoutMs: 5000 });
    const busyIndex = picks[0].index;
    await second;
    assert.equal(picks.length, 2);
    assert.notEqual(picks[1].index, busyIndex);
    assert.equal(picks[1].inFlight, 0);
    await busy;
    // With every ready worker busy, a retired worker is respawned rather than queueing behind a busy one.
    // Retirement floors: age past the 5-min lifetime / 60-s idle floor (test-only)
    for (const w of pool._workers) { w.startedAt = Date.now() - 600_000; w.lastActiveAt = Date.now() - 90_000; }
    await pool.retireIdleWorkers({ keep: 3, idleMs: 0 });
    assert.equal(pool.liveSize, 3);
    const respawnsBefore = pool.getStatus().respawns;
    const holds = Array.from({ length: 3 }, () => pool.request('ping', { sleepMs: 400 }, { timeoutMs: 5000 }));
    assert.equal(await waitUntil(() => pool.getStatus().inFlight === 3), true);
    const fourth = pool.request('ping', { ts: 4 }, { timeoutMs: 5000 });
    await fourth;
    assert.equal(picks.at(-1).ready, false, 'the fourth request went to the retired worker');
    assert.ok(pool.getStatus().respawns > respawnsBefore);
    await Promise.all(holds);
  } finally {
    await pool.close();
  }
});

test('source guard: admission shape in the client and per-worker request in the lifecycle handle', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'read-pool-client.js'), 'utf8');
  const handleSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'read-pool-worker-handle.js'), 'utf8');
  const body = (name) => {
    const start = source.indexOf(`\n  ${name}(`);
    assert.ok(start >= 0, `${name} found`);
    const next = source.indexOf('\n  }\n', start);
    return source.slice(start, next + 4);
  };
  const maxConcurrency = body('_maxConcurrency');
  for (const line of maxConcurrency.split('\n')) {
    if (line.includes('return this.queueCapacities.interactive;')) {
      assert.match(line, /_waitBudgetEnabled/, 'queue-capacity return only under the kill switch');
    }
  }
  assert.equal(maxConcurrency.split('return this.queueCapacities.interactive;').length - 1, 1, 'kill-switch return exists exactly once');
  assert.ok(body('_drainClassWaiters').includes("['interactive', 'service', 'batch']"));
  const workerStart = handleSource.indexOf('  async request(op, payload, timeoutMs');
  const workerEnd = handleSource.indexOf('  _mergeTelemetry(', workerStart);
  assert.ok(workerStart >= 0, 'per-worker async request found in the lifecycle handle');
  assert.ok(workerEnd > workerStart, 'per-worker async request is bounded by the subsequent _mergeTelemetry method');
  const worker = handleSource.slice(workerStart, workerEnd);
  const timeout = worker.match(/timer = setTimeout\(\(\) => \{[\s\S]*?\}, remainingMs\);/);
  assert.ok(timeout, 'client-timeout setTimeout callback found');
  assert.doesNotMatch(timeout[0], /_completeOccupancy/, 'the client timeout orphans occupancy; only the worker answer completes it');
});

test('a ghost occupancy logs its true runtime when the worker finally answers', async () => {
  // rawSleepMs (the worker-side non-cancelling delay) is a CTM_READPOOL_TEST_HOOKS-gated test affordance.
  const priorHooks = process.env.CTM_READPOOL_TEST_HOOKS;
  process.env.CTM_READPOOL_TEST_HOOKS = '1';
  const lines = { info: [], warn: [], error: [], log: [] };
  const logger = {
    info: (m) => lines.info.push(String(m)),
    warn: (m) => lines.warn.push(String(m)),
    error: (m) => lines.error.push(String(m)),
    log: (m) => lines.log.push(String(m)),
  };
  const ghostLine = /^\[read-pool\] worker#\d+ ghost op \S+ completed after \d+ms \(orphaned \d+ms earlier\)$/;
  const countGhostLines = () => lines.info.filter((l) => ghostLine.test(l)).length;
  const pool = createReadPoolClient({ size: 1, requestTimeoutMs: 2000, closeTimeoutMs: 2000, logger });
  await pool.start();
  try {
    // The caller gives up (client timer fires) while the worker keeps running -> the physical occupancy is orphaned (a ghost).
    await assert.rejects(
      pool.request('ping', { rawSleepMs: 400 }, { timeoutMs: 80 }),
      (error) => error.code === 'CTM_READ_POOL_REQUEST_EXPIRED',
    );
    const worker = pool._workers[0];
    assert.equal(worker.ghosts, 1, 'the client timeout orphaned the occupancy; the worker is still running the op');
    // The worker finally answers; the true runtime of the orphaned op is logged exactly once.
    assert.equal(await waitUntil(() => worker.ghosts === 0), true, 'the worker answered and released the ghost');
    assert.equal(countGhostLines(), 1, `exactly one ghost-completion line, got: ${JSON.stringify(lines.info)}`);
    // A normal (non-orphaned) completion logs no such line.
    assert.ok(await pool.request('ping', { ts: 7 }, { timeoutMs: 1500 }));
    assert.equal(countGhostLines(), 1, 'a normal completion logs no ghost-completion line');
  } finally {
    await pool.close();
    if (priorHooks === undefined) delete process.env.CTM_READPOOL_TEST_HOOKS;
    else process.env.CTM_READPOOL_TEST_HOOKS = priorHooks;
  }
});

test('source guard: server.js and session-stream.js forward coalesceKey and priority', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const read = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');
  // server.js is the split loader (file-size cap); read its PRE-SPLIT logical program.
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = server.indexOf('async function _offthreadRead(');
  assert.ok(start >= 0, '_offthreadRead found');
  const body = server.slice(start, server.indexOf('\n}\n', start));
  // The single `pool.request` call's options live in one object so the paged-catalog `run` path and
  // the direct call share them; the guard follows the options where they now live.
  assert.match(body, /const requestOptions = \{[^}]*coalesceKey[^}]*priority[^}]*\}/, 'the request options carry coalesceKey and priority');
  assert.match(body, /pool\.request\(op, routedPayload, requestOptions\)/, 'pool.request is handed those options');
  const fetchStart = server.indexOf('async function _fetchSessionSummaryPageOffThread(');
  assert.ok(fetchStart >= 0, '_fetchSessionSummaryPageOffThread found');
  const fetchBody = server.slice(fetchStart, server.indexOf('\n}\n', fetchStart));
  assert.match(fetchBody, /\{ limit, priority \} = \{\}/);
  assert.match(fetchBody, /\n\s+priority,\n/, 'priority forwarded to _offthreadRead');
  assert.match(read('lib', 'session-stream.js'), /_summaryPageLoader\(id, \{ limit: scan, priority: 'low' \}\)/);
});

// A worker thread that exits before it posts `ready` (a boot-time crash, an init failure on a
// CPU-starved host) must REJECT start(), never leave it pending: pool.start() is a Promise.all over the
// worker starts, so one unsettled start wedged every caller -- a nightly EXIT-HANG that stalled
// inside withPool's `await pool.start()`. The exit listener used
// to null `this.worker` and then call failStart, whose `this.worker !== worker` guard returned early.
test('start() rejects (never hangs) when a worker thread exits before it is ready', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'read-pool-early-exit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const code of [0, 7]) {
    const workerPath = path.join(dir, `exit-${code}.js`);
    fs.writeFileSync(workerPath, `process.exit(${code});\n`);
    const pool = createReadPoolClient({ size: 1, workerPath, closeTimeoutMs: 1000 });
    // No race timer: a start() that never settles is the bug, and the file's hang guard names it.
    try {
      await assert.rejects(pool.start(), { message: `read-pool worker exited with code ${code}` }, `exit code ${code}`);
    } finally {
      await pool.close();
    }
  }
});
