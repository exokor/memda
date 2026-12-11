'use strict';
const S = require('../state');
const makeFake = require('../parts/01-make-fake');
const runLogical = require('../parts/02-run-logical');
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const CLEANUP_SECRET_SENTINEL = 'SYNTHETIC-CLEANUP-EXCEPTION-SENTINEL-7f3c1a';
const EXIT_REENTRY_OBSERVATION_TAG = 'L2_SCHEDULER_EXIT_REENTRY_OBSERVATION';



test('L2 scheduler exit: reentrant public recovery inside the exit callback never admits queued work', async (t) => {
  const run = await runLogical.runExitReentryChild(t);
  assert.equal(run.spawnError, null, `the child must start: ${run.stdout} ${run.stderr}`);
  assert.ok(run.observation, `the child must report its exit witness (${EXIT_REENTRY_OBSERVATION_TAG}): ${run.stdout} ${run.stderr}`);
  const o = run.observation;
  const observed = { code: run.code, signal: run.signal, ...o };
  // THE CONTRACT: an exit pass never starts queued work, not even through a synchronous public
  // recovery it re-entered.
  assert.equal(o.acquires, 2, `OBSERVED ${JSON.stringify(observed)}: the exit pass must not acquire the queued claim (or a replacement)`);
  assert.deepEqual(o.rawCalls, [2, 2], `OBSERVED ${JSON.stringify(observed)}: each pending claim is attempted once per pass and the queued claim never`);
  assert.deepEqual(o.held, [true, false], `OBSERVED ${JSON.stringify(observed)}: the still-refusing claim is retained while the healed one is freed`);
  assert.equal(o.queuedStarted, false, `OBSERVED ${JSON.stringify(observed)}: the queued request is never admitted`);
  assert.equal(o.queuedCount, 1, `OBSERVED ${JSON.stringify(observed)}: it is still queued afterwards`);
  assert.equal(o.activeCount, 1, `OBSERVED ${JSON.stringify(observed)}: only the still-refusing claim stays accounted`);
  assert.deepEqual(o.failedReleases, [{ leaseId: 'lease-1', attempts: 2, lastOutcome: 'refused' }], `OBSERVED ${JSON.stringify(observed)}: only the still-refusing entry is reported`);
  assert.ok(o.nested, `OBSERVED ${JSON.stringify(observed)}: the first claim's raw release really re-entered the public recovery API`);
  assert.equal(o.nested.ok, false, `OBSERVED ${JSON.stringify(observed)}: and that nested pass could not claim the entry its caller is inside`);
  assert.equal(o.listenersBeforeObserver, o.baselineExitListeners + 1, `OBSERVED ${JSON.stringify(observed)}: exactly one production exit listener exists`);
  assert.equal(run.signal, null, 'the child exits natively, never on a signal');
  assert.equal(run.code, 3, `OBSERVED ${JSON.stringify(observed)}: an otherwise-zero exit becomes the infrastructure code 3`);
  // Status/tag rules, observed on the child's own diagnostic.
  assert.equal(o.syncFd2, 1, `OBSERVED ${JSON.stringify(observed)}: exactly one tagged exit diagnostic is attempted`);
  assert.match(String(o.diagnostic), /^\[failed-release\]/);
  assert.match(String(o.diagnostic), /\bcount\s*[:=]?\s*1\b/);
  assert.match(String(o.diagnostic), /lease-1/);
  assert.equal(String(o.diagnostic).includes('lease-2'), false, 'the healed entry is not reported');
  assert.equal(o.exitCodeAtWrite, '3', 'the status is settled before the diagnostic');
  assert.equal(`${run.stdout}${run.stderr}`.includes(CLEANUP_SECRET_SENTINEL), false, 'the synthetic secret never reaches the child output');
});

// ---------------------------------------------------------------------------
// The logical-release contention contract: the scheduler's minted release-wait capability
// against the REAL
// native logical mutation guard.
//
// EXPLICITLY SYNTHETIC AUTHORITY: the three `<tempRoot>/slots/<n>/owner.json` records this
// cell validates are hand-written by tests/helpers/delegated-release-fixture.js — the physical
// producer never ran, and nothing here is HostSlotBroker admission evidence. What IS real: the
// native guard (`node:sqlite`, real `BEGIN IMMEDIATE` over the fixture's own private pool
// directory), the real `DelegatedSlotBroker`, the real `TestResourceScheduler` and the real
// release-wait machinery on top of them. No child process, no host port, no server, no
// `db.initDb`, no active-account data, no installer, no real sleep and no elapsed-time bound.
// ---------------------------------------------------------------------------
test('R1 native scheduler release capability: a real held guard defers the release, and the same single proof completes positively once the holder rolls back', async (t) => {
  const api = makeFake.nativeGuardApi();
  const { performance } = require('node:perf_hooks');
  const { fileTimeoutMsFor } = require('../../../tools/lib-test-env');
  const schedulerModule = require('../../../tools/test-resource-scheduler.js');
  assert.equal(
    typeof schedulerModule.getSchedulerReleaseWaiter,
    'function',
    'R1 requires tools/test-resource-scheduler.js to EXPORT getSchedulerReleaseWaiter(lease): a property-free lookup that returns the minted release waiter for a genuine logical scheduler lease',
  );
  const { createDelegatedReleaseWorld } = require('../../../tests/helpers/delegated-release-fixture.js');
  // The bounded wait this mechanism test needs is DERIVED from the existing integration-tier file
  // allowance (`fileTimeoutMsFor` on this very tier's path) as a tenth of it; it is not a new
  // production default, the harness owns the total budget, and nothing here asserts elapsed time.
  const MECHANISM_DEADLINE_MS = Math.floor(fileTimeoutMsFor('tests-integration/test-resource-scheduler.test.js') / 10);
  const world = createDelegatedReleaseWorld(t, {
    maxConcurrent: 2,
    guardFactory: ({ poolDir }) => api.createLogicalMutationGuard({ poolDir }),
  });
  let holder = null;
  // Runs BEFORE the fixture's own closure checks and before its private world is removed: both
  // native guards are positively proved closed, and a non-positive closure retains the residue as
  // a loud teardown violation instead of deleting evidence.
  world.addTeardownStep(() => {
    if (!holder) return;
    const retry = holder.retryTeardown();
    const closed = holder.close();
    const positive = (result) => result?.ok === true && result.transactionPending === false && result.closePending === false;
    if (!positive(retry) || !positive(closed)) {
      throw new Error(`the held native guard did not close positively: ${JSON.stringify({ retry, closed })}`);
    }
  });
  try {
    // The poll cadence is the owner's own existing 25 ms; mocking the timer keeps this cell free
    // of a real sleep while still exercising the REAL poll mechanism.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const releasing = await world.acquire({ id: 'releasing' });
    const sibling = await world.acquire({ id: 'sibling' });
    const waiter = world.schedulerWaiterFor(releasing);
    assert.equal(typeof waiter, 'function', 'a genuine scheduler lease over the real native guard mints exactly one release waiter');
    assert.equal(world.owner.held(), 2, 'both loans are really owned by the logical owner');

    // A SECOND real guard handle over the SAME canonical pool: its synchronous section is what
    // makes the owner's release pass report the exact clean `entered:false/reason:'busy'`
    // non-entry classified as deferrable.
    holder = api.createLogicalMutationGuard({ poolDir: world.poolDir });
    const witness = {
      inCallback: false, promise: null, nativeOutcome: null,
      activeAfterStart: null, heldAfterStart: null, markerAfterStart: null,
    };
    const outcome = holder.tryRun(() => {
      witness.inCallback = true;
      // Started INSIDE the synchronously held native section. The promise is STORED, never
      // returned: a thenable return would be the guard's own ASYNC protocol refusal.
      witness.promise = world.beginReleaseWait(releasing, { deadlineMs: performance.now() + MECHANISM_DEADLINE_MS }).promise;
      // Observed AFTER that wait's first pass ran: this is what actually proves no release
      // completed while the native section was held.
      witness.nativeOutcome = world.behavior.lastInnerOutcome;
      witness.activeAfterStart = world.scheduler.snapshot().active.length;
      witness.heldAfterStart = world.owner.held();
      witness.markerAfterStart = fs.existsSync(world.markerFile(0));
      return 'held';
    });
    assert.equal(outcome.entered, true, 'the holder really entered its native section');
    assert.equal(outcome.value, 'held');
    assert.equal(witness.inCallback, true);
    assert.deepEqual(witness.nativeOutcome, { entered: false, reason: 'busy', threw: false },
      'the REAL native contention is the clean non-entry (no callback started), never an uncertain teardown');
    assert.equal(witness.activeAfterStart, 2, 'no release completed after the waiter started inside the held section');
    assert.equal(witness.heldAfterStart, 2, 'both logical loans were still owned at that same instant');
    assert.equal(witness.markerAfterStart, true, 'and the release claim was still published');
    assert.ok(witness.promise instanceof Promise, 'the trusted waiter publishes one native promise');

    let observed = null;
    witness.promise.then((value) => { observed = value; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(observed, null, 'the clean refusal stays pending until the holder rolls back');
    assert.equal(world.scheduler.snapshot().active.length, 2, 'the pending proof retains both leases and their accounting');
    assert.equal(world.owner.held(), 2);
    assert.equal(world.schedulerWaiterFor(releasing)({ deadlineMs: performance.now() + 1000 }), witness.promise, 'later lookups join the one proof instead of minting another');

    // The holder has already returned and rolled its own section back; the next poll enters.
    t.mock.timers.tick(25);
    const receipt = await witness.promise;
    assert.deepEqual(receipt, { ok: true, alreadyReleased: false, leaseId: releasing.leaseId },
      'the same single proof completes with the EXISTING positive ReleaseReceipt object');
    assert.equal(observed, receipt);
    const snapshot = world.scheduler.snapshot();
    assert.deepEqual(snapshot.active.map((row) => row.leaseId), [sibling.leaseId], 'only the untouched sibling remains owned');
    assert.deepEqual(snapshot.failedReleases || [], [], 'a positively completed release leaves no pending entry');
    assert.equal(world.owner.held(), 1, 'the sibling loan is preserved');
    assert.equal(world.markerRemovals(0), 1, 'exactly one release removal: the body and the acquisition were never replayed');
    assert.equal(fs.existsSync(world.markerFile(0)), false, 'the released claim is gone');
    assert.equal(fs.existsSync(world.markerFile(1)), true, 'the sibling keeps its own claim');
    assert.equal(world.leases.length, 2, 'no acquisition was replayed');
    assert.equal(world.schedulerWaiterFor(releasing)({ deadlineMs: performance.now() + 1000 }), witness.promise, 'the settled proof is immutable');
  } finally {
    // The holder's own closure is proved by the teardown step above; this is the failure-path
    // backstop only (idempotent), never a substitute for that proof.
    try { holder?.retryTeardown(); } catch { /* private-world cleanup only */ }
    try { holder?.close(); } catch { /* private-world cleanup only */ }
  }
});

// ---------------------------------------------------------------------------
// The new 'fixed-port' resource. A lease whose
// resource vector includes it is admitted at most 1 at a time (a fixed port number
// cannot be shared), while ephemeral-port local-server leases keep running up to the
// caller's wider local-server limit. Both limits come from resourceLimits, exactly as
// tools/test-runner-adapter/parts/02-read-delegated.js passes them for a project.
test('fixed-port: the scheduler admits at most 1 fixed-port lease while local-server runs up to 4', async () => {
  const { TestResourceScheduler } = require('../../../tools/test-resource-scheduler.js');
  const scheduler = new TestResourceScheduler({
    maxConcurrent: 16,
    resourceLimits: { filesystem: 4, 'local-server': 4, 'fixed-port': 1 },
  });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  assert.equal(scheduler.resourceLimits['fixed-port'], 1, 'the fixed-port limit is in force');

  const firstFixed = await scheduler.acquire({ id: 'fixed-1', resources: ['local-server', 'fixed-port'], portCount: 1 });
  let secondFixedAdmitted = false;
  const secondFixed = scheduler.acquire({ id: 'fixed-2', resources: ['local-server', 'fixed-port'], portCount: 1 })
    .then((lease) => { secondFixedAdmitted = true; return lease; });
  await settle();
  assert.equal(secondFixedAdmitted, false, 'a second fixed-port lease waits behind the first');
  assert.equal(scheduler.inFlightCount(), 1);
  firstFixed.release();
  const secondFixedLease = await secondFixed;
  assert.equal(secondFixedAdmitted, true, 'releasing the fixed-port lease admits the queued one');
  secondFixedLease.release();
  assert.equal(scheduler.inFlightCount(), 0);

  const servers = [];
  for (let index = 0; index < 4; index += 1) {
    servers.push(await scheduler.acquire({ id: `server-${index}`, resources: ['local-server'], portCount: 1 }));
  }
  assert.equal(scheduler.inFlightCount(), 4, 'four ephemeral-port server leases run together');
  let fifthAdmitted = false;
  const fifth = scheduler.acquire({ id: 'server-4', resources: ['local-server'], portCount: 1 })
    .then((lease) => { fifthAdmitted = true; return lease; });
  await settle();
  assert.equal(fifthAdmitted, false, 'the fifth waits at the local-server limit');
  for (const lease of servers) lease.release();
  const fifthLease = await fifth;
  assert.equal(fifthAdmitted, true);
  fifthLease.release();
  assert.equal(scheduler.inFlightCount(), 0);
});