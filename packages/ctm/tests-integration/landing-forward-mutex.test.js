'use strict';
// Acceptance: the "Mutex / no lost update" contract, and the agreement check for the three
// terminality readers.
//
// THE DEFECT. `recordForwarded` used to be two queue.json operations with NO hold around
// them and none between them:
//
//   queue.updateJob(root, id, patch);                                    // takes + releases the mutex
//   queue.writeQueue(root, queue.readQueue(root).order.filter(...));     // no mutex at all
//
// A concurrent `land` writer could interleave the read of `order` with the write, so the job's record
// and `queue.json`'s order disagree: a job this box handed off reappears in the order a runner takes
// from. The fix puts BOTH writes in ONE `state.withMutex` hold (the same non-reentrant hold every
// other queue writer takes). `state.withMutex` is NOT re-entrant, so the held body must not call the
// mutex-wrapping `queue.updateJob`; it writes the job and the order itself.
//
// HOW THIS FILE PROVES IT.
//   * In-process: monkeypatch the queue facade's three queue.json entry points and assert every one of
//     them observed the mutex directory PRESENT while it ran — the write of the job record, the read
//     of the order and the rewrite of the order all sit inside the same hold. Under the pre-fix code
//     the order read/rewrite run after `updateJob` released the mutex, so this fails.
//   * Two real processes: both are handed the same root and a different job id, both slow their own
//     order rewrite down (an `Atomics.wait` inside the patched `writeQueue`), so each has already read
//     `order` before either writes. Without the hold the later write clobbers the earlier one and a
//     handed-off id reappears in the order; with it the two rewrites serialize and the order ends
//     empty. The child is `node -e` over absolute, `require.resolve`d paths — never a literal layout.
//
// @test-inputs: ../lib/landing/forward.js
// @test-inputs: ../lib/landing/queue.js
// @test-inputs: ../lib/landing/state.js
// @test-inputs: ../../../tools/wait-for.js

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
const forward = require('../lib/landing/forward');
const queue = require('../lib/landing/queue');
const state = require('../lib/landing/state');
const batchLoop = require('../lib/program/batch-loop');
const landingJobOf = require('../lib/program/landing-job-of');
const stats = require('../lib/landing/stats');

const tmpDirs = [];
after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A scratch landing root under `os.tmpdir()` (H-7: never in-tree). */
function newRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-forward-mutex-'));
  tmpDirs.push(dir);
  return dir;
}

/** Seed `order` with `ids`, each with its own job record in `queued`. */
function seed(root, ids) {
  for (const id of ids) queue.writeJob(root, { id, state: 'queued', reason: null });
  queue.writeQueue(root, [...ids]);
}

function orderOf(root) {
  return queue.readQueue(root).order;
}

function jobOf(root, id) {
  return queue.readJob(root, id);
}

describe('recordForwarded holds ONE state mutex across both queue.json writes', () => {
  test('the job write, the order read and the order rewrite all run inside the hold', () => {
    const root = newRoot();
    seed(root, ['job-hold-1']);

    // The mutex directory exists for exactly the duration of the hold (`state.withMutex` creates it
    // on claim and renames it away on release), so "was it present?" is the hold, observed directly.
    const seen = [];
    const real = { writeJob: queue.writeJob, readQueue: queue.readQueue, writeQueue: queue.writeQueue };
    queue.writeJob = (r, job) => { seen.push(['writeJob', fs.existsSync(state.mutexPath(r))]); return real.writeJob(r, job); };
    queue.readQueue = (r) => { seen.push(['readQueue', fs.existsSync(state.mutexPath(r))]); return real.readQueue(r); };
    queue.writeQueue = (r, order) => { seen.push(['writeQueue', fs.existsSync(state.mutexPath(r))]); return real.writeQueue(r, order); };
    try {
      forward.recordForwarded(root, 'job-hold-1', { state: 'forwarded' });
    } finally {
      queue.writeJob = real.writeJob;
      queue.readQueue = real.readQueue;
      queue.writeQueue = real.writeQueue;
    }

    assert.deepEqual(
      seen.filter(([, held]) => !held).map(([name]) => name),
      [],
      'a queue.json write ran OUTSIDE the state mutex',
    );
    const names = seen.map(([name]) => name);
    assert.ok(names.includes('writeJob'), `the job record write was not observed through the facade: ${names.join(', ')}`);
    assert.ok(names.includes('writeQueue'), `the order rewrite was not observed through the facade: ${names.join(', ')}`);

    // The record and the order agree: the job is `forwarded` on disk and is GONE from the order.
    assert.equal(jobOf(root, 'job-hold-1').state, 'forwarded');
    assert.deepEqual(orderOf(root), []);
  });
});

// The child runs one `recordForwarded`, but it first slows its own `writeQueue` down so that BOTH
// children have read `order` before EITHER writes: the exact interleave the missing hold allowed.
const CHILD_SCRIPT = `
  const queue = require(process.argv[1]);
  const forward = require(process.argv[2]);
  const root = process.argv[3];
  const id = process.argv[4];
  const realWriteQueue = queue.writeQueue;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  queue.writeQueue = (r, order) => { Atomics.wait(sleeper, 0, 0, 400); return realWriteQueue(r, order); };
  forward.recordForwarded(root, id, { state: 'forwarded' });
`;

/** Spawn one forwarding child and record its exit in `exited` (keyed by job id). */
function spawnChild(exited, queuePath, forwardPath, root, id) {
  const child = spawn(process.execPath, ['-e', CHILD_SCRIPT, queuePath, forwardPath, root, id], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('error', (error) => exited.set(id, { code: null, error, stderr }));
  child.on('exit', (code, signal) => exited.set(id, { code, signal, stderr }));
  return child;
}

describe('two concurrent recordForwarded calls lose nothing', () => {
  test('both handed-off ids leave the order and both records keep their state', async () => {
    const queuePath = require.resolve('../lib/landing/queue');
    const forwardPath = require.resolve('../lib/landing/forward');
    // A wait deadline, never a verdict: the guard sits under this file's own tier budget.
    const deadlineMs = hangGuardMsFor(__filename);
    const rounds = 3;
    for (let round = 0; round < rounds; round += 1) {
      const root = newRoot();
      seed(root, ['dupe-a', 'dupe-b']);
      const exited = new Map();
      spawnChild(exited, queuePath, forwardPath, root, 'dupe-a');
      spawnChild(exited, queuePath, forwardPath, root, 'dupe-b');
      await waitFor(() => exited.size === 2, { timeoutMs: deadlineMs, label: `round ${round}: both forwarders exited` });
      for (const id of ['dupe-a', 'dupe-b']) {
        const result = exited.get(id);
        assert.equal(result.code, 0, `${id} exited ${result.code} (${result.signal || 'no signal'}): ${result.stderr}`);
      }
      assert.deepEqual(orderOf(root), [], `round ${round}: a handed-off job is back in the order a runner takes from`);
      assert.equal(jobOf(root, 'dupe-a').state, 'forwarded');
      assert.equal(jobOf(root, 'dupe-b').state, 'forwarded');
    }
  });
});

describe('the three terminality readers derive from one canonical predicate', () => {
  test('the canonical predicates carry the three partitions of TERMINAL_STATES', () => {
    const terminals = [...queue.TERMINAL_STATES];
    assert.deepEqual([...queue.WAIT_RESOLVED_STATES], terminals, 'wait-resolving is every terminal state');
    assert.deepEqual([...queue.FAILED_STATES], terminals.filter((s) => s !== 'landed'), 'failed is terminal minus landed');
    assert.deepEqual(
      [...queue.SETTLED_FOR_REPORTING_STATES],
      terminals.filter((s) => s !== 'blocked' && s !== 'parked_conflict'),
      'settled-for-reporting is terminal minus blocked minus parked_conflict',
    );
    for (const s of terminals) {
      assert.equal(queue.isWaitResolved(s), true, `${s} must resolve a wait`);
      assert.equal(queue.isFailedState(s), s !== 'landed', `${s} failed predicate`);
      assert.equal(queue.isSettledForReporting(s), s !== 'blocked' && s !== 'parked_conflict', `${s} settled predicate`);
    }
  });

  test('each of the three sites reads the canonical declaration, not a local re-slice', () => {
    assert.deepEqual([...stats.WINDOW_STATES], ['open', ...queue.SETTLED_FOR_REPORTING_STATES]);
    assert.deepEqual([...batchLoop.JOB_FAILED_STATES], [...queue.FAILED_STATES]);
    assert.deepEqual([...landingJobOf.WAIT_RESOLVED_STATES], [...queue.WAIT_RESOLVED_STATES]);
  });
});
