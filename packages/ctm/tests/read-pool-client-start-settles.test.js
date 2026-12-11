'use strict';

// Regression guard for the pool-boot contract CtmReadPoolClient.start() must hold, whatever a worker
// does during boot. It exists because tests/program-board-spend.test.js is quarantined as
// "(exit-hang)": a withPool step wedged inside `await pool.start()` -- "start() awaits worker starts
// with no deadline" -- and, once that was fixed to reject, the pool it had half-started was never
// closed, so its worker threads held the process open and the FILE never exited.
//
// The contract pinned here:
//   * start() ALWAYS SETTLES. A worker that exits before `ready` (handle-side exit/error), or one that
//     never reaches `ready` at all (the client-side deadline backstop, this.startTimeoutMs), cannot
//     leave start() pending.
//   * start() DOES NOT LEAK. When no worker came up it tears the pool down before rejecting, so a
//     caller that ignores the rejection still cannot leave a live worker thread behind.
//   * start() is best-effort for a POOL: one worker's boot failure is skipped (it lazily respawns on
//     the next request), so a warm-up with working workers still succeeds.
//
// Worker fixtures are tiny scripts in os.tmpdir() (never in the tree); the only handle internals
// touched are the same `_workers`/`start` seams the other read-pool tests use.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createReadPoolClient } = require('../lib/read-pool-client');

const silentLogger = { info() {}, warn() {}, error() {}, log() {} };

/** A worker that exits immediately, before it ever posts `ready` (the boot-crash shape). */
function exitBeforeReadyWorker(dir, code = 0) {
  const workerPath = path.join(dir, `exit-${code}-${Math.random().toString(36).slice(2)}.js`);
  fs.writeFileSync(workerPath, `'use strict';\nprocess.exit(${code});\n`);
  return workerPath;
}

/** A worker that stays alive but never posts `ready` (the deadline backstop's shape). */
function neverReadyWorker(dir) {
  const workerPath = path.join(dir, `never-ready-${Math.random().toString(36).slice(2)}.js`);
  fs.writeFileSync(workerPath, `'use strict';\nsetInterval(() => {}, 1000);\n`);
  return workerPath;
}

/** A worker that boots normally: posts `ready` and stays alive (a bare postMessage would let the
 *  thread's empty event loop exit immediately, making `ready` a race). */
function readyWorker(dir) {
  const workerPath = path.join(dir, `ready-${Math.random().toString(36).slice(2)}.js`);
  fs.writeFileSync(workerPath, `'use strict';
const { parentPort } = require('node:worker_threads');
parentPort.on('message', (msg) => { if (msg && msg.type === 'close') { parentPort.postMessage({ type: 'closed' }); parentPort.close(); } });
parentPort.postMessage({ type: 'ready' });
`);
  return workerPath;
}

test('start() rejects promptly (never hangs) when its only worker exits before ready', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'read-pool-start-exit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const code of [0, 7]) {
    const pool = createReadPoolClient({
      size: 1, workerPath: exitBeforeReadyWorker(dir, code), closeTimeoutMs: 1000, logger: silentLogger,
    });
    // No race timer: a start() that never settles IS the bug, and the file's hang guard names it.
    try {
      await assert.rejects(
        pool.start(),
        { message: `read-pool worker exited with code ${code}` },
        `exit code ${code}`,
      );
      // A failed start must leave nothing running: the pool is torn down, so no thread holds the file open.
      assert.equal(pool.getStatus().closed, true, 'a rejected start() closes the pool');
      assert.equal(pool.getStatus().liveSize, 0, 'a rejected start() leaves no live worker');
    } finally {
      await pool.close();
    }
  }
});

test('start() rejects (never hangs) when its only worker never reaches ready — the deadline backstop', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'read-pool-start-wedge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pool = createReadPoolClient({
    size: 1, workerPath: neverReadyWorker(dir), closeTimeoutMs: 1000, startTimeoutMs: 250, logger: silentLogger,
  });
  try {
    // The reject message IS the causal barrier: it can only come from the deadline timer firing, so a
    // start() that hung instead of settling would trip the file's hang guard, never this rejection.
    await assert.rejects(pool.start(), /failed to start within 250ms/);
    assert.equal(pool.getStatus().liveSize, 0, 'the wedged worker is torn down, not left on a pending start');
  } finally {
    await pool.close();
  }
});

test('a worker that fails to boot does not fail the warm-up: the pool still comes up on its other workers', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'read-pool-start-tolerate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pool = createReadPoolClient({
    size: 3, workerPath: readyWorker(dir), closeTimeoutMs: 1000, logger: silentLogger,
  });
  const failed = pool._workers[1];
  failed.start = () => Promise.reject(new Error('simulated boot failure on worker#1'));
  try {
    await pool.start();
    assert.equal(pool.getStatus().closed, false, 'a partial boot failure does not close a usable pool');
    assert.equal(pool._workers.filter((w) => w.ready).length, 2, 'the two healthy workers are up');
    // The failed worker is a respawn candidate: not ready and holding no start promise (_pickWorker).
    assert.equal(failed.ready, false);
  } finally {
    await pool.close();
  }
});

test('a rejected start() leaves nothing running, so no worker thread can hold the process open', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'read-pool-start-noleak-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Every worker in a multi-worker pool dies before ready: start() must reject AND tear the pool down
  // -- a caller that ignores the rejection must not leave threads that keep the event loop alive
  // (the program-board-spend "(exit-hang)": the file passed its subtests but never exited).
  const pool = createReadPoolClient({
    size: 3, workerPath: exitBeforeReadyWorker(dir, 3), closeTimeoutMs: 1000, logger: silentLogger,
  });
  await assert.rejects(pool.start(), /read-pool worker exited with code 3/);
  assert.equal(pool.getStatus().closed, true, 'the failed start closed the pool');
  assert.equal(pool.getStatus().liveSize, 0, 'every worker is gone — nothing is left running');
});
