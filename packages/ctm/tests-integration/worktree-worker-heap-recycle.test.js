'use strict';

// The worktree worker's idle heap recycle and its heap instrumentation, driven through the REAL
// worker file and the REAL client.
//
// Why this exists: the worker runs on a fixed `--max-old-space-size`
// (packages/shared/memory-profile.js 'ctm.worktreeWorker'), and its single serial lane is where the
// heaviest reads land. When a long-lived lane's LIVE heap creeps toward that cap, V8 eventually
// aborts it mid-request ("FATAL ERROR: Reached heap limit") and every in-flight caller sees
// CTM_WORKTREE_WORKER_EXIT. Instead the worker now recycles ITSELF while idle: it posts `recycling`,
// answers anything that still arrives with CTM_WORKTREE_WORKER_RECYCLING, and exits 0, so the client
// re-forks a fresh worker on the next call. The trigger is `used_heap_size / heap_size_limit` AFTER a
// `globalThis.gc()`, so a heap that is merely uncollected garbage is reclaimed, never recycled away
// from under the next caller.
//
// The op used is the test-only `__testSleep` (workers/worktree-worker.js) with its heap payload
// flags: `retainMb` allocates SMI arrays and keeps them reachable (a real live heap), `churnMb`
// allocates the same and drops them (garbage), `crash`/`crashAfterMs` abort the worker so the client's
// exit path can be observed. No git and no repo are involved.
//
// A small heap keeps the test quick and deterministic: `--max-old-space-size=64
// --max-semi-space-size=1` puts `heap_size_limit` at roughly 67 MB, so ~40 MB retained crosses a 50%
// threshold with room to spare. NODE_OPTIONS is how the harness delivers it, and the client's
// `forkExecArgv` respects it (it never duplicates a heap flag NODE_OPTIONS already sets), so the fork
// gets exactly the heap the test asked for.

const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWorktreeWorkerClient } = require('../lib/worktree-worker-client');
const { waitFor } = require('../../../tools/wait-for');

const GENEROUS_TIMEOUT_MS = 60_000;
const WAIT_TIMEOUT_MS = 30_000;
// Enough retained SMI-array heap to cross RECYCLE_PCT of a ~67 MB limit, and to show up plainly in
// status().heap.peakUsedMb and opHeapGrowth.
const RETAIN_MB = 40;
const RECYCLE_PCT = 50;

// Every env key this file touches, so each test starts from the same known state.
const MANAGED_ENV = [
  'NODE_ENV',
  'NODE_OPTIONS',
  'CTM_WORKTREE_WORKER_TEST_OPS',
  'CTM_WORKTREE_WORKER_HEAP_RECYCLE_PCT',
  'CTM_WORKTREE_WORKER_PROCESS',
];

let savedEnv;
before(() => {
  savedEnv = {};
  for (const key of MANAGED_ENV) savedEnv[key] = process.env[key];
  process.env.NODE_ENV = 'test';
  process.env.CTM_WORKTREE_WORKER_TEST_OPS = '1';
});
after(() => {
  for (const key of MANAGED_ENV) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});
afterEach(() => {
  // The per-test knobs; NODE_ENV / TEST_OPS are set once in before() and left alone.
  for (const key of ['NODE_OPTIONS', 'CTM_WORKTREE_WORKER_HEAP_RECYCLE_PCT', 'CTM_WORKTREE_WORKER_PROCESS']) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

// A 64 MB old space with a 1 MB semi-space: heap_size_limit lands near 67 MB, so a few tens of
// retained MB are a large fraction of it and the recycle fires on the first idle check.
function useSmallHeap() {
  process.env.NODE_OPTIONS = '--max-old-space-size=64 --max-semi-space-size=1';
}

// A snapshot produced by the worker itself (`{type:'status'}` -> `{type:'status'}` reply).
function statusProbe(client) {
  return new Promise((resolve) => {
    const onMessage = (message) => {
      if (message?.type !== 'status') return;
      client.worker.off('message', onMessage);
      resolve(message.status);
    };
    client.worker.on('message', onMessage);
    client.worker.postMessage({ type: 'status' });
  });
}

test('the worker recycles itself once idle past the threshold, and the next request re-forks', async (t) => {
  useSmallHeap();
  process.env.CTM_WORKTREE_WORKER_HEAP_RECYCLE_PCT = String(RECYCLE_PCT);
  const client = createWorktreeWorkerClient({ requestTimeoutMs: GENEROUS_TIMEOUT_MS });
  try {
    await client.start();
    const firstPid = client.worker.pid;

    await client.request('__testSleep', { ms: 1, tag: 'retain', retainMb: RETAIN_MB }, { timeoutMs: GENEROUS_TIMEOUT_MS });

    await waitFor(() => client.recycles >= 1, { timeoutMs: WAIT_TIMEOUT_MS, label: 'the idle worker recycled itself' });
    assert.equal(client.recycles, 1, 'exactly one recycle');
    await waitFor(() => client.lastExit?.code === 0, { timeoutMs: WAIT_TIMEOUT_MS, label: 'the recycled worker exited 0' });
    assert.equal(client.lastExit.signal, null, 'a recycle is a clean exit, not a signal');

    // The next request must fork a fresh process rather than talk to the exiting one.
    const after = await client.request('__testSleep', { ms: 1, tag: 'after' }, { timeoutMs: GENEROUS_TIMEOUT_MS });
    assert.equal(after.tag, 'after');
    assert.equal(typeof client.worker.pid, 'number');
    assert.notEqual(client.worker.pid, firstPid, 'the next request ran on a fresh worker process');
    t.diagnostic(`recycles=${client.recycles} firstPid=${firstPid} newPid=${client.worker.pid} lastExit=${JSON.stringify(client.lastExit)}`);
  } finally {
    await client.close();
  }
});

test('a request sent while the worker is recycling is not lost', async (t) => {
  useSmallHeap();
  process.env.CTM_WORKTREE_WORKER_HEAP_RECYCLE_PCT = String(RECYCLE_PCT);
  const client = createWorktreeWorkerClient({ requestTimeoutMs: GENEROUS_TIMEOUT_MS });
  try {
    await client.start();
    const firstPid = client.worker.pid;
    await client.request('__testSleep', { ms: 1, tag: 'retain', retainMb: RETAIN_MB }, { timeoutMs: GENEROUS_TIMEOUT_MS });

    // Sent the instant the retaining op settled: it either lands on the recycling worker (answered
    // CTM_WORKTREE_WORKER_RECYCLING and retried by the client) or already on the fresh one. Either
    // way it must succeed -- that is the property the typed refusal exists for.
    const during = await client.request('__testSleep', { ms: 1, tag: 'during' }, { timeoutMs: GENEROUS_TIMEOUT_MS });
    assert.equal(during.tag, 'during', 'a request racing the recycle window still got its result');

    await waitFor(() => client.recycles >= 1, { timeoutMs: WAIT_TIMEOUT_MS, label: 'the worker recycled' });
    const later = await client.request('__testSleep', { ms: 1, tag: 'later' }, { timeoutMs: GENEROUS_TIMEOUT_MS });
    assert.equal(later.tag, 'later');
    t.diagnostic(`during request served; recycles=${client.recycles} firstPid=${firstPid}`);
  } finally {
    await client.close();
  }
});

test('a recycling refusal is retried exactly once, on a fresh worker', async (t) => {
  // A protocol stand-in, not the real worker: it refuses the FIRST request with the typed recycling
  // code and serves the retry, so the client's one-retry path is exercised deterministically (the
  // natural race above is timing-dependent).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-recycle-retry-'));
  const workerPath = path.join(dir, 'recycle-once-worker.js');
  fs.writeFileSync(workerPath, [
    "'use strict';",
    'let attempts = 0;',
    "process.on('message', (message) => {",
    "  if (!message || typeof message !== 'object') return;",
    "  if (message.type === 'status') { process.send({ type: 'status', status: {} }); return; }",
    "  if (message.type === 'close') { process.send({ type: 'closed' }); process.disconnect(); return; }",
    "  if (message.type !== 'request') return;",
    '  attempts += 1;',
    "  process.send({ type: 'progress', requestId: message.requestId, event: { stage: 'attempt', n: attempts } });",
    '  if (attempts === 1) {',
    '    process.send({',
    "      type: 'response', requestId: message.requestId, status: {},",
    "      error: { message: 'Worktree worker is recycling', code: 'CTM_WORKTREE_WORKER_RECYCLING', retryable: true },",
    '    });',
    '  } else {',
    "    process.send({ type: 'response', requestId: message.requestId, result: { attempt: attempts }, status: {} });",
    '  }',
    '});',
    "process.send({ type: 'ready', status: {} });",
    '',
  ].join('\n'));
  const client = createWorktreeWorkerClient({ workerPath, requestTimeoutMs: GENEROUS_TIMEOUT_MS });
  const attempts = [];
  try {
    const result = await client.request('__testSleep', { ms: 1, tag: 'retried' }, {
      timeoutMs: GENEROUS_TIMEOUT_MS,
      onProgress: (event) => { if (event?.stage === 'attempt') attempts.push(event.n); },
    });
    assert.deepEqual(result, { attempt: 2 }, 'the retry was served');
    assert.deepEqual(attempts, [1, 2], 'the request was sent twice: the original and exactly one retry');
    t.diagnostic(`attempts=${JSON.stringify(attempts)} result=${JSON.stringify(result)}`);
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a threshold of 0 disables the recycle', async (t) => {
  useSmallHeap();
  process.env.CTM_WORKTREE_WORKER_HEAP_RECYCLE_PCT = '0';
  const client = createWorktreeWorkerClient({ requestTimeoutMs: GENEROUS_TIMEOUT_MS });
  try {
    await client.start();
    const pid = client.worker.pid;
    await client.request('__testSleep', { ms: 1, tag: 'retain', retainMb: RETAIN_MB }, { timeoutMs: GENEROUS_TIMEOUT_MS });

    // Two more idle checks (one per op) after the heap already crossed 50%: a disabled threshold must
    // never fire.
    const status = await statusProbe(client);
    assert.equal(status.heap.recycleAtPct, 0, '0 reports as disabled');
    await client.request('__testSleep', { ms: 1, tag: 'again' }, { timeoutMs: GENEROUS_TIMEOUT_MS });

    assert.equal(client.recycles, 0, 'no recycle with the threshold disabled');
    assert.equal(client.worker.pid, pid, 'the worker is still the original process');
    t.diagnostic(`recycles=${client.recycles} used=${status.heap.usedMb} limit=${status.heap.limitMb}`);
  } finally {
    await client.close();
  }
});

test('garbage alone does not recycle', async (t) => {
  useSmallHeap();
  process.env.CTM_WORKTREE_WORKER_HEAP_RECYCLE_PCT = String(RECYCLE_PCT);
  const client = createWorktreeWorkerClient({ requestTimeoutMs: GENEROUS_TIMEOUT_MS });
  try {
    await client.start();
    const pid = client.worker.pid;

    // Allocate and release RETAIN_MB in one op: the op's growth is real, but the heap it leaves is
    // garbage, so the recycle's gc() reclaims it and the worker keeps running.
    await client.request('__testSleep', { ms: 1, tag: 'churn', churnMb: RETAIN_MB }, { timeoutMs: GENEROUS_TIMEOUT_MS });
    await client.request('__testSleep', { ms: 1, tag: 'settle' }, { timeoutMs: GENEROUS_TIMEOUT_MS });

    assert.equal(client.recycles, 0, 'a heap reclaimed by gc() must not recycle');
    assert.equal(client.worker.pid, pid, 'the worker survived its own garbage');
    const status = await statusProbe(client);
    assert.ok(status.heap.usedMb < RETAIN_MB / 2, `the live heap stayed small after gc, saw ${status.heap.usedMb} MB`);
    t.diagnostic(`used=${status.heap.usedMb} limit=${status.heap.limitMb} recycles=${client.recycles}`);
  } finally {
    await client.close();
  }
});

test('status() exposes the heap sample and the per-op growth aggregate', async (t) => {
  useSmallHeap();
  process.env.CTM_WORKTREE_WORKER_HEAP_RECYCLE_PCT = '0'; // keep the process alive for both samples
  const client = createWorktreeWorkerClient({ requestTimeoutMs: GENEROUS_TIMEOUT_MS });
  try {
    await client.start();
    const before = await statusProbe(client);
    assert.ok(before.heap && typeof before.heap === 'object', 'status carries a heap block');
    for (const key of ['usedMb', 'limitMb', 'peakUsedMb', 'recycleAtPct']) {
      assert.equal(typeof before.heap[key], 'number', `heap.${key} is a number`);
    }
    assert.ok(before.heap.limitMb > 0, 'the worker reports its real heap limit');
    assert.ok(Array.isArray(before.opHeapGrowth), 'status carries the op growth list');

    await client.request('__testSleep', { ms: 1, tag: 'retain', retainMb: RETAIN_MB }, { timeoutMs: GENEROUS_TIMEOUT_MS });
    const after = await statusProbe(client);
    const grow = after.opHeapGrowth.find((entry) => entry.op === '__testSleep');
    assert.ok(grow, 'the retaining op appears in opHeapGrowth');
    assert.equal(grow.count, 1, 'one run so far');
    assert.ok(grow.totalGrowthMb > 20, `the retaining op shows its growth, saw ${grow.totalGrowthMb}`);
    assert.ok(grow.maxGrowthMb >= grow.totalGrowthMb, 'max is at least the total for a single run');
    assert.ok(after.heap.peakUsedMb > before.heap.peakUsedMb, 'the peak tracks the retained heap');
    assert.ok(after.opHeapGrowth.length <= 8, `opHeapGrowth is capped at 8, saw ${after.opHeapGrowth.length}`);
    t.diagnostic(`heap=${JSON.stringify(after.heap)} growth=${JSON.stringify(grow)}`);
  } finally {
    await client.close();
  }
});

test('a crash logs the inflight line naming the ops still in flight', async (t) => {
  const client = createWorktreeWorkerClient({ requestTimeoutMs: GENEROUS_TIMEOUT_MS });
  const logged = [];
  const originalError = console.error;
  console.error = (...args) => { logged.push(args.join(' ')); };
  try {
    await client.start();
    // One op aborts the process, a second is already queued behind it: both are "in flight" when the
    // process dies.
    const crashing = client.request('__testSleep', { ms: 500, tag: 'crashy', crash: 'SIGABRT', crashAfterMs: 150 }, {
      timeoutMs: GENEROUS_TIMEOUT_MS,
    }).catch((error) => error);
    const queued = client.request('__testSleep', { ms: 5000, tag: 'queued' }, { timeoutMs: GENEROUS_TIMEOUT_MS }).catch((error) => error);

    const crashError = await crashing;
    assert.equal(crashError.code, 'CTM_WORKTREE_WORKER_EXIT', 'a crash fails the in-flight caller with the exit code');
    const queuedError = await queued;
    assert.equal(queuedError.code, 'CTM_WORKTREE_WORKER_EXIT');

    const line = logged.find((entry) => entry.startsWith('[worktree-worker] exited'));
    assert.ok(line, `the crash logged an exited line, saw ${JSON.stringify(logged)}`);
    assert.match(line, /signal=SIGABRT/, line);
    assert.match(line, /inflight=__testSleepx2/, line);
    assert.equal(client.lastExit.code, null, 'a signal has no numeric exit code');
    assert.equal(client.lastExit.signal, 'SIGABRT');
    assert.equal(client.lastExit.inflight, '__testSleepx2');
    t.diagnostic(line);
  } finally {
    console.error = originalError;
    await client.close();
  }
});
