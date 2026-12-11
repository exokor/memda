'use strict';
const S = require('../state');
const makeFake = require('../parts/01-make-fake');
const runLogical = require('../parts/02-run-logical');
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const CLEANUP_SECRET_SENTINEL = 'SYNTHETIC-CLEANUP-EXCEPTION-SENTINEL-7f3c1a';
const EXIT_CLEANUP_TAG = '[failed-admission]';
const LOGICAL_GUARD_ANCHOR_NAME = '.logical-mutation.sqlite';








{ const __split_t = require('node:child_process'); S.spawn = __split_t.spawn; }

{ const __split_t = require('../../../tools/test-resource-scheduler'); S.TestResourceScheduler = __split_t.TestResourceScheduler; }
{ const __split_t = require('../../../tools/test-process-launcher'); S.TestProcessLauncher = __split_t.TestProcessLauncher; }
{ const __split_t = require('../../../tools/test-slot-broker'); S.resolveExclusiveToken = __split_t.resolveExclusiveToken; S.isAdmissionError = __split_t.isAdmissionError; S.ADMISSION_EXIT_CODE = __split_t.ADMISSION_EXIT_CODE; }
{ const __split_t = require('../../../tools/wait-for'); S.waitFor = __split_t.waitFor; }
S.withTestSlots = require('../../../tools/with-test-slots');

test('same-database writers serialize while different databases may overlap', async () => {
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 4, portStart: 44000, portEnd: 44020 });
  const first = await scheduler.acquire({ id: 'first', resources: ['sqlite-writer:brain.db'] });
  let sameDbAcquired = false;
  const sameDb = scheduler.acquire({ id: 'second', resources: ['sqlite-writer:brain.db'] })
    .then((lease) => { sameDbAcquired = true; return lease; });
  const otherDb = await scheduler.acquire({ id: 'third', resources: ['sqlite-writer:sessions.db'] });
  await Promise.resolve();
  assert.equal(sameDbAcquired, false);
  assert.equal(otherDb.resources.includes('sqlite-writer:sessions.db'), true);
  otherDb.release();
  first.release();
  const second = await sameDb;
  assert.equal(sameDbAcquired, true);
  second.release();
  assert.equal(scheduler.snapshot().active.length, 0);
});

test('browser, package network, and platform service tokens are exclusive', async () => {
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 6 });
  for (const resource of ['browser', 'package-network', 'platform-service']) {
    const first = await scheduler.acquire({ id: `${resource}-1`, resources: [resource] });
    let acquired = false;
    const waiting = scheduler.acquire({ id: `${resource}-2`, resources: [resource] })
      .then((lease) => { acquired = true; return lease; });
    await Promise.resolve();
    assert.equal(acquired, false, resource);
    first.release();
    const second = await waiting;
    second.release();
  }
});

test('local-server leases reserve disjoint bounded port sets', async () => {
  const scheduler = new S.TestResourceScheduler({
    maxConcurrent: 4,
    portStart: 44100,
    portEnd: 44105,
    resourceLimits: { 'local-server': 2 },
  });
  const first = await scheduler.acquire({ id: 'server-a', resources: ['local-server'], portCount: 2 });
  const second = await scheduler.acquire({ id: 'server-b', resources: ['local-server'], portCount: 2 });
  assert.equal(first.ports.length, 2);
  assert.equal(second.ports.length, 2);
  assert.equal(first.ports.some((port) => second.ports.includes(port)), false);
  first.release();
  second.release();
});

test('unknown classes and impossible port requests fail closed', async () => {
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 1, portStart: 44200, portEnd: 44200 });
  await assert.rejects(scheduler.acquire({ id: 'bad', resources: ['gpu'] }), /resource class/i);
  await assert.rejects(scheduler.acquire({ id: 'ports', resources: ['local-server'], portCount: 2 }), /port/i);
});

// The scheduler must tell the broker
// whether THIS lease's resource vector binds a port, derived from the same
// `resources`/`portCount` it already has -- an un-derived `resource.ports`
// defaults to port-bearing inside the broker (_resourceRequest), which
// clamps every test-file lease (pure/filesystem included) to
// MAX_PORT_SLOTS=15.
test('pure/filesystem/sqlite-writer leases reach the broker with resource.ports === false', async () => {
  const broker = makeFake.makeFakeBroker({ capacity: 4 });
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 4, slotBroker: broker });
  for (const resources of [['pure'], ['filesystem'], ['sqlite-writer:brain.db']]) {
    const lease = await scheduler.acquire({ id: resources[0], resources });
    assert.equal(broker.calls.at(-1).resource.ports, false, `${resources[0]} must be port-less`);
    lease.release();
  }
});

test('local-server and browser leases reach the broker with resource.ports === true', async () => {
  const broker = makeFake.makeFakeBroker({ capacity: 4 });
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 4, slotBroker: broker });
  const server = await scheduler.acquire({ id: 'server', resources: ['local-server'], portCount: 1 });
  assert.equal(broker.calls.at(-1).resource.ports, true, 'local-server must be port-bearing');
  server.release();
  const browser = await scheduler.acquire({ id: 'browser', resources: ['browser'] });
  assert.equal(broker.calls.at(-1).resource.ports, true, 'browser must be port-bearing');
  browser.release();
});

test('with a slotBroker, a lease does not resolve until the broker grants a slot', async () => {
  const broker = makeFake.makeFakeBroker({ capacity: 1 });
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 4, slotBroker: broker });
  let firstResolved = false;
  const firstPromise = scheduler.acquire({ id: 'first', resources: ['pure'] }).then((lease) => { firstResolved = true; return lease; });
  await Promise.resolve();
  // The fake broker's own acquire() awaits a microtask before granting -- give
  // the event loop one more tick before asserting resolution state.
  await new Promise((resolve) => setImmediate(resolve));
  const first = await firstPromise;
  assert.equal(firstResolved, true);
  first.release();
});

test('with a slotBroker, local-server ports come from the granted slot\'s block', async () => {
  const broker = makeFake.makeFakeBroker({ capacity: 4 });
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 4, slotBroker: broker });
  const lease = await scheduler.acquire({ id: 'server', resources: ['local-server'], portCount: 3 });
  assert.equal(lease.ports.length, 3);
  const start = lease.ports[0];
  assert.equal((start - 42000) % 64, 0, 'a slot block always starts 42000 + a multiple of 64');
  assert.deepEqual(lease.ports, [start, start + 1, start + 2]);
  assert.ok(start >= 42000 && start <= 42000 + 64 * 3);
  lease.release();
});

test('with a slotBroker, the browser/platform-service/package-network tokens map onto the broker (not the in-process heldTokens Set)', async () => {
  const broker = makeFake.makeFakeBroker({ capacity: 4 });
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 4, slotBroker: broker });
  const first = await scheduler.acquire({ id: 'b1', resources: ['browser'] });
  // The token is the per-worktree one, not the bare name.
  assert.equal(broker.calls.at(-1).exclusive, S.resolveExclusiveToken('browser'));
  let secondGranted = false;
  const secondPromise = scheduler.acquire({ id: 'b2', resources: ['browser'] }).then((lease) => { secondGranted = true; return lease; });
  await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(secondGranted, false, 'the broker token should still be held by the first lease');
  first.release();
  const second = await secondPromise;
  assert.equal(secondGranted, true);
  second.release();
});

test('release() after the child is reaped hands the broker slot back', async () => {
  const broker = makeFake.makeFakeBroker({ capacity: 1 });
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 4, slotBroker: broker });
  const first = await scheduler.acquire({ id: 'a', resources: ['pure'] });
  let secondResolved = false;
  const secondPromise = scheduler.acquire({ id: 'b', resources: ['pure'] }).then((lease) => { secondResolved = true; return lease; });
  await Promise.resolve();
  assert.equal(secondResolved, false, 'capacity 1 broker: the second lease must wait for the first to release');
  first.release();
  const second = await secondPromise;
  assert.equal(secondResolved, true);
  second.release();
});

test('slotBroker === null keeps today\'s behaviour exactly (no broker calls, in-process port band)', async () => {
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 4, portStart: 44300, portEnd: 44310 });
  const lease = await scheduler.acquire({ id: 'no-broker', resources: ['local-server'], portCount: 2 });
  assert.equal(lease.ports.length, 2);
  assert.ok(lease.ports.every((p) => p >= 44300 && p <= 44310));
  lease.release();
});

// `brokerLease` must be released even if _finalize
// throws AFTER the broker grant (e.g. during port bookkeeping) -- previously
// it was declared inside the try, so the catch had no way to release it and
// the broker slot leaked forever.
test('a throw after the broker grant still releases the broker slot', async () => {
  let released = false;
  const brokenBroker = {
    async acquire() {
      return {
        slot: 0,
        // Deliberately no `.ports` field -- _finalize's `brokerLease.ports.start`
        // (for the requested local-server ports) throws a TypeError, simulating
        // an unexpected failure after the grant.
        release: () => { released = true; },
      };
    },
  };
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 4, slotBroker: brokenBroker });
  await assert.rejects(scheduler.acquire({ id: 'x', resources: ['local-server'], portCount: 2 }));
  assert.equal(released, true, 'the broker slot must be released even though _finalize threw after the grant');
});

// A lease declaring
// `resources: ['browser']` and a render phase started by
// `with-test-slots --exclusive browser` must ask the broker for the SAME token
// name, so the two exclude each other inside one worktree -- the invariant the
// token exists to express. Both resolve through the
// single definition in tools/test-slot-broker.js.
test('a `browser` lease asks the broker for the same per-worktree token with-test-slots resolves', async () => {
  const broker = makeFake.makeFakeBroker({ capacity: 2 });
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 2, slotBroker: broker });
  const lease = await scheduler.acquire({ id: 'browser-lease', resources: ['browser'] });
  const expected = S.withTestSlots.resolveExclusiveToken('browser', process.cwd());
  assert.match(expected, /^browser@[0-9a-f]{8}$/);
  assert.equal(broker.calls.at(-1).exclusive, expected, 'the scheduler and with-test-slots must name the SAME browser token');
  lease.release();
});

test('platform-service and package-network stay host-wide (unchanged by the token resolution)', async () => {
  const broker = makeFake.makeFakeBroker({ capacity: 2 });
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 2, slotBroker: broker });
  for (const resource of ['platform-service', 'package-network']) {
    const lease = await scheduler.acquire({ id: resource, resources: [resource] });
    assert.equal(broker.calls.at(-1).exclusive, resource);
    lease.release();
  }
});

// ---------------------------------------------------------------------------
// A scheduler-owned process exit backstop exists only
// while the failed-admission map is nonempty, makes one final SYNCHRONOUS
// reconciliation pass WITHOUT draining the queue, and never turns a nonzero exit
// into a zero one.
//
// These are the real native exit-code controls: each case is a disposable `node`
// child with a purely synthetic in-memory broker -- no host slot, no port bind,
// no server, no database and no primary job is created or controlled. The child
// is spawned with FILE-backed stdio (synchronous by construction on macOS) so the
// exit-time line is complete, captured from the actual `exit`/`close`/`error`
// events -- never by faking a process exit in this test process.
// ---------------------------------------------------------------------------

S.SCHEDULER_MODULE_PATH = S.__require.resolve('../tools/test-resource-scheduler');
S.LAUNCHER_MODULE_PATH = S.__require.resolve('../tools/test-process-launcher');

// The fixed cleanup tag: printed once for the unresolved pending claims, with
// the pending count and the locally generated lease IDs -- never the cleanup
// exception text.



test('a refused or thrown post-grant cleanup turns an otherwise-zero native exit into the infrastructure code 3', async (t) => {
  for (const behavior of ['refuse', 'throw']) {
    // Numeric zero AND the string '0' (a string exit code is a real Node
    // contract, so a truthiness test on process.exitCode is not enough).
    for (const initialExit of [0, '0']) {
      const label = `${behavior} initialExit=${JSON.stringify(initialExit)}`;
      const child = await makeFake.runExitContractChild(t, { behavior, initialExit });
      assert.equal(child.spawnError, null, `${label}: the child must start`);
      const observation = makeFake.parseChildObservation(child.stdout);
      assert.equal(observation.publicState, 'rejected', `${label}: the public acquire must settle`);
      assert.equal(observation.publicRejectsOriginal, true, `${label}: with the ORIGINAL error`);
      assert.equal(observation.escapedPrivateRejection, false, `${label}: no private rejection may escape`);
      assert.equal(child.signal, null, `${label}: the child must exit natively, never be signalled`);
      assert.equal(child.code, 3, `${label}: an otherwise-zero exit must become the infrastructure code 3`);
    }
  }
});

// The exit-time report write is unguarded, so a stream that
// is already gone (fd 2 closed before exit) turns the whole exit sequence into a
// failure and loses the exit code the contract promises.
test('the exit report keeps its native code 3 when stderr is already closed', async (t) => {
  const child = await makeFake.runExitContractChild(t, { behavior: 'refuse', initialExit: 0, closedStderr: true });
  assert.equal(child.spawnError, null);
  assert.equal(child.signal, null, 'the child must still exit natively, never be signalled');
  assert.equal(child.code, 3, 'a closed stderr must not replace the infrastructure code');
  const observation = makeFake.parseChildObservation(child.stdout);
  assert.equal(observation.publicState, 'rejected');
  assert.equal(observation.publicRejectsOriginal, true);
});

test('a nonzero native exit code survives an unresolved failed admission', async (t) => {
  for (const behavior of ['refuse', 'throw']) {
    const child = await makeFake.runExitContractChild(t, { behavior, initialExit: 7 });
    const observation = makeFake.parseChildObservation(child.stdout);
    assert.equal(observation.publicRejectsOriginal, true, `${behavior}: the ORIGINAL error still owns the rejection`);
    assert.equal(child.signal, null, `${behavior}: the child must exit natively`);
    assert.equal(child.code, 7, `${behavior}: an existing nonzero code is preserved`);
  }
});

test('a cleanup restored before exit reconciles the same claim, drops the owned listener and starts no queued work', async (t) => {
  const child = await makeFake.runExitContractChild(t, { behavior: 'restore', initialExit: 0 });
  assert.equal(child.spawnError, null);
  assert.equal(child.signal, null);
  assert.equal(child.code, 0, 'a fully reconciled child keeps the ordinary zero exit');
  const observation = makeFake.parseChildObservation(child.stdout);
  assert.equal(observation.publicRejectsOriginal, true);
  assert.equal(observation.brokerHeld, false, 'the SAME claim is freed by the exit pass');
  assert.equal(observation.releaseCalls, 2, 'the original refusal plus exactly one exit-pass release');
  assert.equal(observation.activeCount, 0);
  assert.equal(observation.queuedCount, 1, 'the exit pass must not admit queued work');
  assert.equal(observation.queuedStarted, false);
  assert.equal(observation.heldPortsCount, 0);
  assert.deepEqual(observation.resourceCounts, {});
  assert.equal(observation.pendingSummary, null, 'nothing is pending once the exit pass reconciled it');
  assert.equal(
    observation.exitListenerCount,
    observation.baselineExitListeners + 1,
    'only the child observer listener remains; the owned backstop was removed',
  );
});

test('the unresolved exit report prints the fixed pending tag with its count and generated lease IDs, never the cleanup error text', async (t) => {
  for (const behavior of ['refuse', 'throw']) {
    const child = await makeFake.runExitContractChild(t, { behavior, initialExit: 0 });
    const combined = `${child.stdout}${child.stderr}`;
    assert.equal(combined.includes(CLEANUP_SECRET_SENTINEL), false, `${behavior}: the cleanup exception text must never be printed`);
    const line = combined.split('\n').find((row) => row.includes(EXIT_CLEANUP_TAG));
    assert.ok(line, `${behavior}: the fixed cleanup tag must be printed for unresolved claims`);
    assert.match(line, /\bcount\s*[:=]?\s*1\b/, 'the pending count must be printed with the tag');
    assert.match(line, /lease-1/, 'the locally generated lease id must be printed');
  }
});

// ---------------------------------------------------------------------------
// A genuine native FAIL that already COMPLETED keeps its row (and
// its FAIL verdict) when a later admission failure aborts the suite; cleanup
// recovery can never turn it into PASS or cache credit. Real `node --test`
// child, real runSuite receipt; only the brokering is stubbed.
// ---------------------------------------------------------------------------

test('a completed genuine native FAIL row is retained when a later admission fails', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-failed-admission-fail-row-'));
  const root = path.join(base, 'root');
  const runRoot = path.join(base, 'run');
  fs.mkdirSync(root);
  fs.mkdirSync(runRoot);
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const failingFile = 'zz-genuine-fail.test.js';
  const gatedFile = 'zz-gated-admission.test.js';
  fs.writeFileSync(path.join(root, failingFile), "require('node:test')('genuine native failure', () => { throw new Error('genuine failure'); });\n");
  fs.writeFileSync(path.join(root, gatedFile), "require('node:test')('never runs', () => {});\n");

  // The genuine FAIL file runs its ONE attempt (attempts: 1 -- no tail rerun may
  // be scheduled, or the gated admission below would wait on a rerun that can
  // only start once every first attempt has already settled).
  let openGate = () => {};
  const gate = new Promise((resolve) => { openGate = resolve; });
  const admissionError = new Error('HostSlotBroker: admission exceeded 120000ms waiting for CPU, memory, or capacity');
  admissionError.code = 'TEST_RESOURCE_ADMISSION_TIMEOUT';
  let leaseSeq = 0;
  const launcher = new S.TestProcessLauncher({
    scheduler: {
      acquire: async (request) => {
        if (String(request.id).includes('gated')) { await gate; throw admissionError; }
        leaseSeq += 1;
        const leaseId = `stub-lease-${leaseSeq}`;
        return {
          leaseId, id: request.id, resources: ['pure'], tokens: [], ports: [],
          acquiredAt: new Date().toISOString(), queueWaitMs: 0, resource: null,
          reservationDescriptor: null,
          release: () => ({ ok: true, alreadyReleased: false, leaseId }),
        };
      },
      snapshot: () => ({}),
      inFlightCount: () => 0,
    },
    sampleIdleCoresImpl: async () => 8,
    loadavgImpl: () => [0, 0, 0],
    onFileComplete: (row) => { if (String(row.file).includes('genuine-fail')) openGate(); },
  });
  const error = await launcher.runSuite({
    project: 'ctm', rootDir: root, runRoot, lane: 'unit', mode: 'development',
    files: [{ file: failingFile, resources: ['pure'], attempts: 1 }, { file: gatedFile, resources: ['pure'], attempts: 1 }],
    baseEnv: { PATH: process.env.PATH },
    tree: 'c'.repeat(40), artifactDigest: 'd'.repeat(64),
  }).then(() => null, (thrown) => thrown);
  assert.equal(error, admissionError, 'the admission failure is still the thrown value');
  assert.ok(error.receipt, 'the partial receipt is attached');
  assert.equal(error.receipt.verdict, 'FAIL');
  assert.ok(error.receipt.admissionFailure, 'the admission failure is named in the receipt');
  const failingRow = error.receipt.tests.find((row) => row.file === failingFile);
  assert.ok(failingRow, 'the completed genuine FAIL row must be retained in the partial receipt');
  assert.equal(failingRow.verdict, 'FAIL', 'cleanup recovery must never make a completed native failure PASS');
  assert.equal(failingRow.attempts.length, 1, 'the genuine failure ran exactly its one attempt');
});

test('a frozen admission error survives a launcher whose stdout reader is already closed', async (t) => {
  const child = await makeFake.runClosedReaderLauncherChild(t);
  assert.equal(child.spawnError, null, 'the child must start');
  assert.equal(child.signal, null, 'the child must exit natively, never be signalled');
  assert.ok(child.observation, `the child must record its observation (native code ${child.code})`);
  assert.equal(child.observation.throwsOriginal, true, 'runSuite still throws the ORIGINAL admission error');
  assert.equal(child.observation.receiptPersisted, true, 'the partial receipt is durable at the actual path');
  assert.equal(child.observation.receiptVerdict, 'FAIL');
  assert.equal(child.observation.receiptAdmissionCode, 'TEST_RESOURCE_ADMISSION_TIMEOUT');
  assert.equal(child.code, 0, 'a failing diagnostic report must not become a crashing exit');
});

// ---------------------------------------------------------------------------
// Logical mutation guard — candidate acceptance tests.
//
// The guarded require below is only a load-failure net. With the module present -- its
// normal, current state -- every case in this section evaluates the real guard contract.
// The two causal regressions that predate the
// guard remain pinned in tests/with-test-slots.test.js (the retained partial attempt and the
// nested release that deletes a replacement).
//
// Native only: a real `node:sqlite` connection, real temporary directories under
// os.tmpdir() and real disposable child processes. No sleeps, no wall-clock
// performance assertions, no host port, no randomness, no repository data dir.
// ---------------------------------------------------------------------------


S.LOGICAL_GUARD_MODULE_PATH = path.resolve(S.__dirname, '..', 'tools', 'test-logical-slot-mutation.js');


S.logicalGuardModule = null;
S.logicalGuardLoadError = null;
try {
  S.logicalGuardModule = require('../../../tools/test-logical-slot-mutation.js');
} catch (error) {
  S.logicalGuardLoadError = error;
}

S.nodeSqliteModule = null;

test('logical guard: a fresh pool bootstraps protocol version 2, one callback enters, and the rollback is proved', (t) => {
  const api = makeFake.nativeGuardApi();
  const world = makeFake.makeLogicalPool(t);
  assert.equal(fs.existsSync(world.anchorPath), false, 'the anchor does not exist before the first guarded operation');
  const guard = api.createLogicalMutationGuard({ poolDir: world.poolDir });
  world.guards.push(guard);
  let calls = 0;
  const result = guard.tryRun((token) => {
    calls += 1;
    assert.equal(guard.assertCurrent(token), token, 'the token minted for this callback is current inside it');
    return 'published';
  });
  assert.deepEqual(result, { entered: true, value: 'published' }, 'a synchronous callback returns its own value');
  assert.equal(calls, 1, 'exactly one callback ran');
  assert.equal(fs.existsSync(world.anchorPath), true, 'the first guarded operation bootstraps the anchor');
  assert.deepEqual(makeFake.readProtocolRows(world.anchorPath), [{ id: 1, version: 2 }], 'the anchor carries exactly the version 2 protocol row');
  const anchorIdentity = makeFake.statIdentityOf(world.anchorPath);
  assert.deepEqual(makeFake.projectSnapshot(guard.snapshot()), { active: false, transactionPending: false, closePending: false, closed: false }, 'a completed callback is not uncertain teardown');
  assert.equal(makeFake.beginImmediateSucceeds(world.anchorPath), true, 'the guard rolled its transaction back BEFORE returning');
  assert.deepEqual(makeFake.statIdentityOf(world.anchorPath), anchorIdentity, 'the guarded operation neither replaces nor deletes its anchor');
  assert.deepEqual(makeFake.findAnchors(world.base), [world.anchorPath], 'exactly one canonical anchor exists -- no secondary namespace');
  assert.equal(guard.close().ok, true, 'a proven close succeeds');
  assert.equal(guard.snapshot().closed, true);
  assert.equal(fs.existsSync(world.anchorPath), true, 'close never unlinks the anchor');
});

test('logical guard: an incompatible protocol row refuses before the callback and is never rewritten', (t) => {
  const api = makeFake.nativeGuardApi();
  for (const version of [1, 99]) {
    const world = makeFake.makeLogicalPool(t);
    makeFake.createProtocolAnchor(world.anchorPath, version);
    const identity = makeFake.statIdentityOf(world.anchorPath);
    const guard = api.createLogicalMutationGuard({ poolDir: world.poolDir });
    world.guards.push(guard);
    let calls = 0;
    const refused = makeFake.attempt(() => guard.tryRun(() => { calls += 1; return 'never'; }));
    assert.ok(refused.error, `protocol version ${version}: the guarded operation must refuse`);
    assert.equal(calls, 0, `protocol version ${version}: the callback must not run for an incompatible protocol row`);
    assert.equal(api.isLogicalAdmissionError(refused.error), true, `protocol version ${version}: the refusal is a branded logical admission error`);
    assert.deepEqual(makeFake.readProtocolRows(world.anchorPath), [{ id: 1, version }], `protocol version ${version}: the incompatible row is never rewritten`);
    assert.deepEqual(makeFake.statIdentityOf(world.anchorPath), identity, `protocol version ${version}: the anchor is neither replaced nor deleted`);
    assert.equal(guard.snapshot().active, false, `protocol version ${version}: a refused operation leaves no active callback`);
    const second = makeFake.attempt(() => guard.tryRun(() => { calls += 1; return 'never'; }));
    assert.ok(second.error, `protocol version ${version}: the refusal is stable across calls`);
    assert.equal(calls, 0, `protocol version ${version}: still no callback`);
    assert.deepEqual(makeFake.readProtocolRows(world.anchorPath), [{ id: 1, version }], `protocol version ${version}: still the original row`);
  }
});

test('logical guard: an anchor observed missing, replaced or symlinked under a live owner refuses before the callback and is not repaired', (t) => {
  const api = makeFake.nativeGuardApi();
  for (const substitution of ['missing', 'replaced', 'symlinked']) {
    const world = makeFake.makeLogicalPool(t);
    const guard = api.createLogicalMutationGuard({ poolDir: world.poolDir });
    world.guards.push(guard);
    let calls = 0;
    assert.equal(guard.tryRun(() => { calls += 1; return 'owned'; }).entered, true, `${substitution}: the live owner bootstraps its own anchor`);
    const identity = makeFake.statIdentityOf(world.anchorPath);
    const foreign = path.join(world.base, `${substitution}-foreign.sqlite`);
    fs.rmSync(world.anchorPath, { force: true });
    if (substitution !== 'missing') {
      // A VALID version 2 anchor at a different inode: the refusal below can only
      // be about the recorded identity, never about the row it holds.
      makeFake.createProtocolAnchor(foreign, 2);
      if (substitution === 'symlinked') fs.symlinkSync(foreign, world.anchorPath);
      else fs.renameSync(foreign, world.anchorPath);
    }
    const foreignIdentity = substitution === 'missing' ? null : makeFake.statIdentityOf(world.anchorPath);
    const refused = makeFake.attempt(() => guard.tryRun(() => { calls += 1; return 'never'; }));
    assert.ok(refused.error, `${substitution}: a substituted anchor must refuse before the callback`);
    assert.equal(calls, 1, `${substitution}: the callback must not run for a substituted anchor`);
    assert.equal(api.isLogicalAdmissionError(refused.error), true, `${substitution}: the refusal is a branded logical admission error`);
    if (substitution === 'missing') {
      assert.equal(fs.existsSync(world.anchorPath), false, 'an anchor observed missing after ownership is never recreated by the owner that observed it');
    } else {
      assert.notDeepEqual(foreignIdentity, identity, `${substitution}: the substitution really changed the anchor identity`);
      assert.deepEqual(makeFake.statIdentityOf(world.anchorPath), foreignIdentity, `${substitution}: the substituted anchor is left exactly as found`);
      assert.deepEqual(makeFake.readProtocolRows(world.anchorPath), [{ id: 1, version: 2 }], `${substitution}: the substitute is not rewritten`);
      if (substitution === 'symlinked') {
        assert.equal(fs.lstatSync(world.anchorPath).isSymbolicLink(), true, 'the symlink itself is untouched');
        assert.equal(fs.readlinkSync(world.anchorPath), foreign, 'the symlink still points where the substitution put it');
      }
    }
    assert.equal(guard.snapshot().active, false, `${substitution}: the refusal leaves no active callback`);
    if (substitution === 'missing') {
      const fresh = api.createLogicalMutationGuard({ poolDir: world.poolDir });
      world.guards.push(fresh);
      assert.equal(fresh.tryRun(() => 'bootstrapped-again').entered, true, 'a FRESH owner bootstraps an anchor that is absent at its first acquisition');
    }
  }
});

test('logical guard: only a native BUSY result at the transaction boundary is admission contention', (t) => {
  const api = makeFake.nativeGuardApi();
  const cases = [
    { name: 'errcode 5 (BUSY)', fault: makeFake.sqliteRefusal('database is locked', 5), busy: true },
    { name: 'errcode 6 (LOCKED)', fault: makeFake.sqliteRefusal('database table is locked', 6), busy: false },
    { name: 'errcode 10 (IOERR)', fault: makeFake.sqliteRefusal('disk I/O error', 10), busy: false },
    { name: 'errcode 26 (NOTADB)', fault: makeFake.sqliteRefusal('file is not a database', 26), busy: false },
    { name: 'message-only lookalike', fault: Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR' }), busy: false },
    { name: 'a non-integer errcode', fault: makeFake.sqliteRefusal('database is locked', 5.5), busy: false },
    { name: 'extended errcode 261 (low byte 5)', fault: makeFake.sqliteRefusal('database is locked', 261), busy: true },
    { name: 'errcode 4294967301 (outside signed int32)', fault: makeFake.sqliteRefusal('database is locked', 4294967301), busy: false },
  ];
  for (const item of cases) {
    const world = makeFake.makeLogicalPool(t);
    const { factory, state, faults } = makeFake.faultyGuardDatabaseFactory({ faults: { begin: item.fault } });
    const guard = api.createLogicalMutationGuard({ poolDir: world.poolDir, databaseFactory: factory });
    world.guards.push(guard);
    try {
      let calls = 0;
      const outcome = makeFake.attempt(() => guard.tryRun(() => { calls += 1; return 'never'; }));
      assert.equal(calls, 0, `${item.name}: the callback must never run when the boundary refuses`);
      assert.ok(state.begin >= 1, `${item.name}: the transaction boundary was really reached`);
      if (item.busy) {
        assert.equal(outcome.error, null, `${item.name}: BUSY is a non-entering result, not an exception`);
        assert.deepEqual(outcome.value, { entered: false, reason: 'busy' }, `${item.name}: BUSY is reported as non-entering contention`);
      } else {
        assert.ok(outcome.error, `${item.name}: a non-BUSY boundary failure propagates instead of becoming contention`);
        assert.notDeepEqual(outcome.value, { entered: false, reason: 'busy' }, `${item.name}: never reclassified as BUSY`);
      }
    } finally {
      makeFake.releaseFaults(faults, [guard], state.handles);
    }
  }
});

test('logical guard: two handles over one canonical pool serialize, so the second is BUSY and its callback never runs', (t) => {
  const api = makeFake.nativeGuardApi();
  const world = makeFake.makeLogicalPool(t);
  const leader = api.createLogicalMutationGuard({ poolDir: world.poolDir });
  const follower = api.createLogicalMutationGuard({ poolDir: world.poolDir });
  world.guards.push(leader, follower);
  let followerCalls = 0;
  const observed = {};
  const result = leader.tryRun((token) => {
    observed.followerBusy = follower.tryRun(() => { followerCalls += 1; return 'never'; });
    observed.followerSnapshot = follower.snapshot();
    observed.followerClose = follower.close();
    observed.leaderSnapshot = leader.snapshot();
    observed.leaderRefusedClose = leader.close();
    leader.assertCurrent(token);
    return 'leader-completed';
  });
  assert.deepEqual(result, { entered: true, value: 'leader-completed' }, 'the holder completes its own callback');
  assert.deepEqual(observed.followerBusy, { entered: false, reason: 'busy' }, 'one canonical pool keeps one write transaction: the second handle cannot enter');
  assert.equal(followerCalls, 0, 'BUSY means the callback was not invoked');
  assert.equal(observed.followerSnapshot.active, false, "an idle handle's active describes ITS OWN operation, not a foreign holder of the same pool");
  assert.equal(observed.followerClose.ok, true, 'closing an idle handle succeeds');
  assert.equal(observed.followerSnapshot.closed, false, 'that snapshot was taken before the close');
  assert.equal(follower.snapshot().closed, true, 'the idle handle is terminal after its own close');
  assert.equal(observed.leaderSnapshot.active, true, "a foreign handle's close must not end the leader's in-flight callback");
  assert.equal(observed.leaderRefusedClose.ok, false, 'an active handle refuses its own close');
  assert.equal(observed.leaderRefusedClose.transactionPending, false, 'an ordinary active callback is not uncertain teardown');
  assert.equal(observed.leaderRefusedClose.closePending, false);
  assert.equal(leader.tryRun(() => 'after').entered, true, 'the pool is free once the leader returns');
  const closedFollower = makeFake.attempt(() => follower.tryRun(() => 'never'));
  assert.equal(closedFollower.error && closedFollower.error.code, 'TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_CLOSED', 'a closed handle refuses further callbacks');
  assert.equal(leader.close().ok, true);
});

test('logical guard: a canonical realpath alias resolves to the one anchor through the injected filesystem', (t) => {
  const api = makeFake.nativeGuardApi();
  const world = makeFake.makeLogicalPool(t);
  const aliasDir = path.join(world.base, 'alias-pool');
  fs.symlinkSync(world.poolDir, aliasDir, 'dir');
  const observed = { paths: [] };
  const guard = api.createLogicalMutationGuard({ poolDir: aliasDir, fsImpl: runLogical.recordingFs(observed) });
  world.guards.push(guard);
  assert.equal(guard.tryRun(() => 'aliased').entered, true, 'an alias spelling bootstraps the canonical pool');
  assert.equal(guard.tryRun(() => 'aliased-again').entered, true, 'the same owner re-enters through its canonical anchor');
  const canonicalDir = fs.realpathSync(world.poolDir);
  const canonicalAnchor = path.join(canonicalDir, LOGICAL_GUARD_ANCHOR_NAME);
  assert.ok(observed.paths.includes(canonicalAnchor), `the alias must be resolved through fsImpl to the canonical anchor (${canonicalAnchor}); observed ${JSON.stringify(observed.paths)}`);
  assert.equal(observed.paths.some((entry) => entry.startsWith(`${aliasDir}${path.sep}`)), false, 'after resolution the anchor is never addressed through the alias spelling');
  assert.deepEqual(makeFake.findAnchors(world.base), [canonicalAnchor], 'one canonical anchor -- no per-spelling namespace');
});

test('logical guard: a real second process holding the transaction makes this owner BUSY until that owner exits', async (t) => {
  const api = makeFake.nativeGuardApi();
  const world = makeFake.makeLogicalPool(t);
  const holder = runLogical.runLogicalGuardHolderChild(t, { poolDir: world.poolDir });
  const follower = api.createLogicalMutationGuard({ poolDir: world.poolDir });
  world.guards.push(follower);
  let followerCalls = 0;
  try {
    const held = await S.waitFor(() => {
      try { return JSON.parse(fs.readFileSync(holder.heldPath, 'utf8')); } catch { return false; }
    }, { label: 'the holder child publishes its in-callback proof' });
    assert.equal(held.snapshot.active, true, 'the holder observed its own callback active');
    const contended = follower.tryRun(() => { followerCalls += 1; return 'never'; });
    assert.deepEqual(contended, { entered: false, reason: 'busy' }, 'a real cross-process write transaction makes the second owner BUSY');
    assert.equal(followerCalls, 0, 'BUSY means the callback was not invoked');
    assert.equal(follower.snapshot().active, false, 'a BUSY result is not an active callback on this handle');
    // One byte on the holder's stdin is the release fence: its blocking read
    // returns, its callback returns, and its transaction is rolled back.
    holder.child.stdin.write('r');
    const exit = await holder.exited;
    assert.equal(exit.spawnError, null, 'the holder child must start');
    assert.equal(exit.signal, null, 'the holder must exit natively, never be signalled');
    assert.equal(exit.code, 0, `the holder must exit 0 (stderr: ${exit.stderr})`);
    const done = JSON.parse(fs.readFileSync(holder.donePath, 'utf8'));
    assert.deepEqual(done.result, { entered: true, value: { bytes: 1, released: 114, active: true } }, 'the holder ran exactly one synchronous callback inside the transaction');
    assert.equal(done.close.ok, true, 'the holder closes its own guard once the callback is over');
    assert.equal(follower.tryRun(() => 'after-exit').entered, true, 'process exit released the native mutex, so this owner can now enter');
    assert.deepEqual(makeFake.readProtocolRows(world.anchorPath), [{ id: 1, version: 2 }], 'the anchor survives its owning process');
  } finally {
    // Join the holder BEFORE any t.after hook -- this pool world's anchor hooks included:
    // cooperative EOF on its stdin, the real close callback (stderr read included), and only
    // then the child-directory removal. The join is cached, so the fixture's single teardown
    // hook reuses exactly this cleanup.
    try { await holder.releaseAndJoin(); } catch { /* fixture cleanup only */ }
  }
});

test('logical guard: a frozen body error survives a BUSY rollback and a refused close, and the retained handle closes later', (t) => {
  const api = makeFake.nativeGuardApi();
  const world = makeFake.makeLogicalPool(t);
  const { factory, state, faults } = makeFake.faultyGuardDatabaseFactory({
    faults: { rollback: makeFake.sqliteRefusal('injected rollback refusal', 5), close: makeFake.sqliteRefusal('injected close refusal', 5) },
  });
  const guard = api.createLogicalMutationGuard({ poolDir: world.poolDir, databaseFactory: factory });
  world.guards.push(guard);
  try {
    const primary = new Error('frozen logical claim failure');
    primary.code = 'TEST_FROZEN_LOGICAL_CLAIM_FAILURE';
    Object.freeze(primary);
    const ownNamesBefore = Object.getOwnPropertyNames(primary).sort();
    let calls = 0;
    const thrown = makeFake.attempt(() => guard.tryRun(() => { calls += 1; throw primary; }));
    assert.equal(calls, 1, 'the callback ran exactly once');
    assert.equal(thrown.error, primary, 'the frozen body error is rethrown by identity');
    assert.equal(thrown.error.message, 'frozen logical claim failure');
    assert.equal(api.isLogicalAdmissionError(primary), false, 'a callback-body error is never branded, even with BUSY-shaped failures on both teardown paths');
    assert.deepEqual(Object.getOwnPropertyNames(primary).sort(), ownNamesBefore, 'branding never writes onto (or otherwise mutates) the error object');
    assert.equal(state.open, 1, 'the guard owns exactly one connection: no second factory open');
    assert.equal(state.handles.length, 1, 'the retained handle is the one the guard opened');
    assert.equal(state.handles[0].isTransaction, true, 'a BUSY rollback is a teardown failure, not contention: the real transaction stays open');
    assert.equal(state.handles[0].isOpen, true, 'the connection is retained, never closed behind an uncertain rollback');
    // This pins only what must hold (not active, a genuinely
    // retained transaction, not closed) and never mandates the absence of a close
    // attempt. The positive closePending evidence is asserted below, after the
    // rollback can be repaired while the close is still refused.
    const uncertain = guard.snapshot();
    assert.equal(uncertain.active, false, 'the callback is over: the guard is not active');
    assert.equal(uncertain.transactionPending, true, 'the refused rollback is retained as pending teardown');
    assert.equal(uncertain.closed, false, 'an uncertain guard is not closed');
    const second = makeFake.attempt(() => guard.tryRun(() => { calls += 1; return 'never'; }));
    assert.equal(calls, 1, 'no second guarded operation runs while teardown is uncertain');
    assert.equal(second.value === null ? true : second.value.entered === false, true, 'the refused second operation never enters the guard');
    // The transaction can be rolled back now, but the close is still refused.
    faults.rollback = null;
    const refusedClose = makeFake.attempt(() => guard.retryTeardown());
    assert.equal(refusedClose.error, null, 'retryTeardown never throws');
    assert.deepEqual(makeFake.projectTeardown(refusedClose.value), { ok: false, transactionPending: false, closePending: true }, 'a refused close is retained as pending, decided by the real handle state');
    assert.equal(state.handles[0].isTransaction, false, 'the repair really rolled the transaction back');
    assert.equal(state.handles[0].isOpen, true, 'the refused close retained the SAME handle');
    // Faults cleared, the retained handle is proven closed.
    faults.close = null;
    const repaired = makeFake.attempt(() => guard.retryTeardown());
    assert.equal(repaired.error, null, 'retryTeardown never throws');
    assert.deepEqual(makeFake.projectTeardown(repaired.value), { ok: true, transactionPending: false, closePending: false }, 'the later repair proves the retained handle clean');
    assert.equal(state.handles[0].isOpen, false, 'the SAME retained handle is the one closed');
    assert.equal(state.open, 1, 'still exactly one factory open for the whole lifetime');
    assert.equal(guard.close().ok, true, 'a proven close is terminal');
    assert.equal(guard.snapshot().closed, true);
    const afterClose = makeFake.attempt(() => guard.tryRun(() => 'never'));
    assert.equal(afterClose.error && afterClose.error.code, 'TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_CLOSED');
  } finally {
    makeFake.releaseFaults(faults, [guard], state.handles);
  }
});

test('logical guard: an uncertain rollback after a successful body blocks the next callback until the rollback is repaired', (t) => {
  const api = makeFake.nativeGuardApi();
  const world = makeFake.makeLogicalPool(t);
  const { factory, state, faults } = makeFake.faultyGuardDatabaseFactory({ faults: { rollback: makeFake.sqliteRefusal('injected rollback refusal', 5) } });
  const guard = api.createLogicalMutationGuard({ poolDir: world.poolDir, databaseFactory: factory });
  world.guards.push(guard);
  try {
    let calls = 0;
    const thrown = makeFake.attempt(() => guard.tryRun(() => { calls += 1; return 'claimed'; }));
    assert.equal(calls, 1, 'the body ran exactly once');
    assert.ok(thrown.error, 'a successful body with an uncertain rollback is never handed off as success');
    assert.equal(thrown.error.code, 'TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_CLEANUP', `expected the guard cleanup code, saw ${thrown.error && thrown.error.code}`);
    assert.equal(api.isLogicalAdmissionError(thrown.error), true, 'the cleanup refusal is a branded guard error');
    assert.equal(state.handles[0].isTransaction, true, 'the transaction is genuinely still open');
    const blocked = makeFake.attempt(() => guard.tryRun(() => { calls += 1; return 'never'; }));
    assert.equal(calls, 1, 'the next callback is blocked while teardown is uncertain');
    assert.equal(blocked.value === null ? true : blocked.value.entered === false, true, 'the blocked call never enters the guard');
    faults.rollback = null;
    const repaired = makeFake.attempt(() => guard.retryTeardown());
    assert.equal(repaired.error, null, 'retryTeardown never throws');
    assert.deepEqual(makeFake.projectTeardown(repaired.value), { ok: true, transactionPending: false, closePending: false }, 'the later rollback repair proves teardown clean');
    assert.deepEqual(guard.tryRun(() => 'after-repair'), { entered: true, value: 'after-repair' }, 'a later guarded operation is admitted once teardown is proven clean');
  } finally {
    makeFake.releaseFaults(faults, [guard], state.handles);
  }
});

test('logical guard: bootstrap ownership keeps the constructor error, closes a healthy handle, and retains a refused one', (t) => {
  const api = makeFake.nativeGuardApi();
  const constructorRefusal = makeFake.sqliteRefusal('injected open refusal', 14);
  const createRefusal = makeFake.sqliteRefusal('injected bootstrap refusal', 26);
  const closeRefusal = new Error('injected close refusal');
  Object.freeze(constructorRefusal);
  Object.freeze(createRefusal);
  Object.freeze(closeRefusal);
  const owned = [];
  try {
    // (i) construction threw without returning a handle: nothing is invented.
    const openWorld = makeFake.makeLogicalPool(t);
    const openFault = makeFake.faultyGuardDatabaseFactory({ faults: { open: constructorRefusal } });
    const openGuard = api.createLogicalMutationGuard({ poolDir: openWorld.poolDir, databaseFactory: openFault.factory });
    openWorld.guards.push(openGuard);
    owned.push({ faults: openFault.faults, guard: openGuard, handles: openFault.state.handles });
    const openNames = Object.getOwnPropertyNames(constructorRefusal).sort();
    let openCalls = 0;
    const openThrown = makeFake.attempt(() => openGuard.tryRun(() => { openCalls += 1; return 'never'; }));
    assert.equal(openCalls, 0, 'a construction failure never reaches the callback');
    assert.equal(openThrown.error, constructorRefusal, 'the construction failure propagates by identity, frozen exactly as it was');
    assert.equal(api.isLogicalAdmissionError(constructorRefusal), true, 'a native open error is branded through the private WeakSet');
    assert.deepEqual(Object.getOwnPropertyNames(constructorRefusal).sort(), openNames, 'branding never mutates the frozen native error');
    assert.equal(openFault.state.handles.length, 0, 'no connection is invented when the factory threw');
    assert.equal(openGuard.snapshot().active, false, 'a failed construction leaves no active operation');

    // (ii) bootstrap failed and the owned handle closed cleanly: nothing is retained.
    const cleanWorld = makeFake.makeLogicalPool(t);
    const cleanFault = makeFake.faultyGuardDatabaseFactory({ faults: { create: createRefusal } });
    const cleanGuard = api.createLogicalMutationGuard({ poolDir: cleanWorld.poolDir, databaseFactory: cleanFault.factory });
    cleanWorld.guards.push(cleanGuard);
    owned.push({ faults: cleanFault.faults, guard: cleanGuard, handles: cleanFault.state.handles });
    let cleanCalls = 0;
    const cleanThrown = makeFake.attempt(() => cleanGuard.tryRun(() => { cleanCalls += 1; return 'never'; }));
    assert.equal(cleanCalls, 0, 'a bootstrap failure never reaches the callback');
    assert.equal(cleanThrown.error, createRefusal, 'the bootstrap failure propagates by identity');
    assert.equal(api.isLogicalAdmissionError(createRefusal), true, 'a native bootstrap error is branded');
    assert.equal(cleanFault.state.handles.length, 1, 'the guard owned the handle before the schema work failed');
    assert.equal(cleanFault.state.handles[0].isOpen, false, 'a bootstrap failure with a healthy close retains nothing');
    assert.equal(cleanGuard.snapshot().closePending, false, 'a proven close is not reported as pending');

    // (iii) bootstrap AND teardown refused: the exact handle is retained for a later close.
    const retainedWorld = makeFake.makeLogicalPool(t);
    const retainedFault = makeFake.faultyGuardDatabaseFactory({ faults: { create: createRefusal, close: closeRefusal } });
    const retainedGuard = api.createLogicalMutationGuard({ poolDir: retainedWorld.poolDir, databaseFactory: retainedFault.factory });
    retainedWorld.guards.push(retainedGuard);
    owned.push({ faults: retainedFault.faults, guard: retainedGuard, handles: retainedFault.state.handles });
    let retainedCalls = 0;
    const retainedThrown = makeFake.attempt(() => retainedGuard.tryRun(() => { retainedCalls += 1; return 'never'; }));
    assert.equal(retainedCalls, 0, 'the retained bootstrap also never reaches the callback');
    assert.equal(retainedThrown.error, createRefusal, 'a secondary teardown exception never replaces the bootstrap error');
    assert.equal(retainedFault.state.handles.length, 1, 'no second connection is invented for the repair');
    assert.equal(retainedFault.state.handles[0].isOpen, true, 'the refused teardown retains the exact native connection');
    // Policy note: retention is pinned positively (the refused close is reported
    // pending, the exact handle is still open); no assertion here mandates which
    // other pending flag a candidate sets for a bootstrap failure.
    const retainedSnapshot = retainedGuard.snapshot();
    assert.equal(retainedSnapshot.active, false, 'the retained bootstrap left no active operation');
    assert.equal(retainedSnapshot.closePending, true, 'the refused close is positively reported as pending');
    assert.equal(retainedSnapshot.closed, false, 'an unverified close is not terminal');
    retainedFault.faults.close = null;
    const retainedRepair = makeFake.attempt(() => retainedGuard.retryTeardown());
    assert.equal(retainedRepair.error, null, 'retryTeardown never throws');
    assert.deepEqual(makeFake.projectTeardown(retainedRepair.value), { ok: true, transactionPending: false, closePending: false }, 'the later repair proves the retained handle closed');
    assert.equal(retainedFault.state.handles[0].isOpen, false, 'the SAME retained handle is the one closed');
  } finally {
    for (const entry of owned) makeFake.releaseFaults(entry.faults, [entry.guard], entry.handles);
  }
});

test('logical guard: tokens are per-call, a thenable is a protocol error, and a terminal guard refuses callbacks', (t) => {
  const api = makeFake.nativeGuardApi();
  const world = makeFake.makeLogicalPool(t);
  const otherWorld = makeFake.makeLogicalPool(t);
  const guard = api.createLogicalMutationGuard({ poolDir: world.poolDir });
  const other = api.createLogicalMutationGuard({ poolDir: otherWorld.poolDir });
  world.guards.push(guard);
  otherWorld.guards.push(other);
  const observed = {};
  let heldToken = null;
  const entered = guard.tryRun((token) => {
    heldToken = token;
    observed.active = guard.snapshot();
    observed.refusedClose = guard.close();
    observed.refusedRetry = guard.retryTeardown();
    observed.forged = makeFake.attempt(() => guard.assertCurrent({ ...token })).error;
    observed.foreign = makeFake.attempt(() => other.assertCurrent(token)).error;
    observed.missing = makeFake.attempt(() => guard.assertCurrent(undefined)).error;
    observed.current = guard.assertCurrent(token) === token;
    return 'body';
  });
  assert.deepEqual(entered, { entered: true, value: 'body' }, 'a refusal inside the callback never ends the callback');
  assert.deepEqual(makeFake.projectSnapshot(observed.active), { active: true, transactionPending: false, closePending: false, closed: false }, 'an ordinary active callback is not uncertain teardown');
  assert.deepEqual(makeFake.projectTeardown(observed.refusedClose), { ok: false, transactionPending: false, closePending: false }, 'close refuses an active callback without claiming pending state');
  assert.deepEqual(makeFake.projectTeardown(observed.refusedRetry), { ok: false, transactionPending: false, closePending: false }, 'retryTeardown refuses an active callback without claiming pending state');
  assert.equal(observed.forged && observed.forged.code, 'TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_TOKEN', 'a hand-built imitation token is refused');
  assert.equal(observed.foreign && observed.foreign.code, 'TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_TOKEN', "another guard's live token is refused");
  assert.equal(observed.missing && observed.missing.code, 'TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_TOKEN', 'a missing token is refused');
  assert.equal(observed.current, true, 'the holder token stays current for the whole callback');
  assert.equal(api.isLogicalAdmissionError(observed.forged), true, 'token refusals are branded guard errors');
  const stale = makeFake.attempt(() => guard.assertCurrent(heldToken)).error;
  assert.equal(stale && stale.code, 'TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_TOKEN', 'a token kept past its call is stale and refused');
  let thenCalls = 0;
  const thenable = { then() { thenCalls += 1; return 'ignored'; } };
  const asyncRefusal = makeFake.attempt(() => guard.tryRun(() => thenable));
  assert.equal(asyncRefusal.error && asyncRefusal.error.code, 'TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_ASYNC', 'a thenable result is a protocol error, not a guarded success');
  assert.equal(thenCalls, 0, 'the guard never runs an asynchronous continuation');
  assert.equal(guard.snapshot().active, false, 'a refused async callback leaves no active operation');
  assert.equal(guard.tryRun(() => 'again').entered, true, 'the pool is free after the protocol refusal');
  const closed = guard.close();
  assert.equal(closed.ok, true, 'a proven close succeeds');
  assert.equal(guard.snapshot().closed, true, 'a successful close is terminal');
  const afterClose = makeFake.attempt(() => guard.tryRun(() => 'never'));
  assert.equal(afterClose.error && afterClose.error.code, 'TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_CLOSED', 'a terminal guard refuses further callbacks');
  assert.equal(guard.close().ok, true, 'repeated close is idempotent');
  assert.deepEqual(makeFake.projectTeardown(guard.retryTeardown()), { ok: true, transactionPending: false, closePending: false }, 'teardown after a terminal close is a drained success');
});

test('logical guard: the anchor is opened lazily with the exact options, and a corrupt native anchor propagates unchanged and branded', (t) => {
  const api = makeFake.nativeGuardApi();
  const world = makeFake.makeLogicalPool(t);
  const { factory, state } = makeFake.faultyGuardDatabaseFactory();
  const guard = api.createLogicalMutationGuard({ poolDir: world.poolDir, databaseFactory: factory });
  world.guards.push(guard);
  assert.deepEqual(makeFake.projectSnapshot(guard.snapshot()), { active: false, transactionPending: false, closePending: false, closed: false }, 'a constructed guard is idle');
  assert.equal(state.open, 0, 'no native connection is opened before the first guarded operation');
  assert.equal(guard.tryRun(() => 'first').entered, true, 'the first guarded operation enters');
  assert.equal(state.open, 1, 'the first guarded operation opens exactly one connection');
  assert.equal(guard.tryRun(() => 'second').entered, true, 'the same owner re-enters');
  assert.equal(state.open, 1, 'one lazy connection is owned and reused by this handle');
  assert.ok(state.options, 'the factory received the open options');
  assert.equal(state.options.timeout, 0, 'the guard opens with timeout 0: no blocking busy timeout spans the section');
  assert.equal(state.options.allowExtension, false, 'the guard never allows extension loading');

  // A file that exists but is not a database: the native error must survive exactly,
  // stay branded, and the file must not be repaired, replaced or deleted.
  const corruptWorld = makeFake.makeLogicalPool(t);
  const garbage = Buffer.from('this is not a sqlite database\n');
  fs.writeFileSync(corruptWorld.anchorPath, garbage);
  const corruptIdentity = makeFake.statIdentityOf(corruptWorld.anchorPath);
  const corruptGuard = api.createLogicalMutationGuard({ poolDir: corruptWorld.poolDir });
  corruptWorld.guards.push(corruptGuard);
  let corruptCalls = 0;
  const corruptThrown = makeFake.attempt(() => corruptGuard.tryRun(() => { corruptCalls += 1; return 'never'; }));
  assert.equal(corruptCalls, 0, 'a corrupt anchor never reaches the callback');
  assert.ok(corruptThrown.error, 'the native failure propagates');
  assert.equal(corruptThrown.error.code, 'ERR_SQLITE_ERROR', `expected the native code, saw ${corruptThrown.error && corruptThrown.error.code}`);
  assert.equal(corruptThrown.error.errcode, 26, 'NOTADB is not contention and is never reclassified as BUSY');
  assert.equal(api.isLogicalAdmissionError(corruptThrown.error), true, 'the native failure is branded as an infrastructure admission error');
  const corruptNames = Object.getOwnPropertyNames(corruptThrown.error).sort();
  assert.equal(api.isLogicalAdmissionError(corruptThrown.error), true);
  assert.deepEqual(Object.getOwnPropertyNames(corruptThrown.error).sort(), corruptNames, 'classification never mutates the native error');
  assert.deepEqual(fs.readFileSync(corruptWorld.anchorPath), garbage, 'the corrupt anchor is left byte-for-byte as found: never repaired, replaced or deleted');
  assert.deepEqual(makeFake.statIdentityOf(corruptWorld.anchorPath), corruptIdentity, 'the corrupt anchor keeps its identity');
});

// One top-level test per window on purpose: an assertion failure in one arm must
// never stop the other windows from reaching their own assertions.
for (const arm of ['realpath', 'lstat', 'factory', 'rollback']) {
  test(`logical guard: reentrancy is BUSY in the ${arm} window of the guarded operation`, (t) => {
    const api = makeFake.nativeGuardApi();
    const world = makeFake.makeLogicalPool(t);
    const probe = { fired: 0, nested: null, nestedCallbackRan: 0, nestedClose: null, nestedRetry: null, guard: null };
    // ONE-SHOT: the nested attempt must never re-enter this fixture's own hook, or
    // the observation would recurse instead of observing. Nothing is asserted here.
    const reenter = () => {
      if (probe.fired > 0 || probe.guard === null) return;
      probe.fired += 1;
      const outcome = makeFake.attempt(() => probe.guard.tryRun(() => { probe.nestedCallbackRan += 1; return 'nested'; }));
      probe.nested = { value: outcome.value, errorCode: outcome.error ? outcome.error.code : null };
      probe.nestedClose = makeFake.attempt(() => probe.guard.close()).value;
      probe.nestedRetry = makeFake.attempt(() => probe.guard.retryTeardown()).value;
    };
    const fsImpl = {
      ...fs,
      realpathSync(target, ...args) {
        const value = fs.realpathSync(target, ...args);
        if (arm === 'realpath') reenter();
        return value;
      },
      lstatSync(target, ...args) {
        if (arm === 'lstat') reenter();
        return fs.lstatSync(target, ...args);
      },
    };
    const hooks = { onBegin: null, onRollback: () => { if (arm === 'rollback') reenter(); } };
    const { factory, state, faults } = makeFake.faultyGuardDatabaseFactory({ hooks });
    const databaseFactory = (anchorPath, options) => {
      if (arm === 'factory') reenter();
      return factory(anchorPath, options);
    };
    const guard = api.createLogicalMutationGuard({ poolDir: world.poolDir, fsImpl, databaseFactory });
    probe.guard = guard;
    world.guards.push(guard);
    try {
      let outerCalls = 0;
      const outer = makeFake.attempt(() => guard.tryRun(() => { outerCalls += 1; return 'outer'; }));
      const observed = {
        arm,
        fired: probe.fired,
        nested: probe.nested,
        nestedCallbackRan: probe.nestedCallbackRan,
        nestedClose: probe.nestedClose,
        nestedRetry: probe.nestedRetry,
        open: state.open,
        outerCalls,
        outer: outer.value,
        outerError: outer.error ? outer.error.code : null,
      };
      assert.equal(observed.fired, 1, `${arm}: the reentrancy hook must fire exactly once; observed ${JSON.stringify(observed)}`);
      assert.deepEqual(observed.nested, { value: { entered: false, reason: 'busy' }, errorCode: null }, `${arm}: a nested operation during the guarded operation is BUSY and no callback runs; observed ${JSON.stringify(observed)}`);
      assert.equal(observed.nestedCallbackRan, 0, `${arm}: the nested callback never runs; observed ${JSON.stringify(observed)}`);
      assert.deepEqual(observed.nestedClose, { ok: false, transactionPending: false, closePending: false }, `${arm}: a nested close refuses the outer operation without claiming pending teardown; observed ${JSON.stringify(observed)}`);
      assert.deepEqual(observed.nestedRetry, { ok: false, transactionPending: false, closePending: false }, `${arm}: a nested retryTeardown refuses the same way; observed ${JSON.stringify(observed)}`);
      assert.equal(guard.snapshot().closed, false, `${arm}: a nested close must never terminal-close the outer operation`);
      assert.equal(observed.open, 1, `${arm}: the nested attempt opens no second connection; observed ${JSON.stringify(observed)}`);
      assert.deepEqual(observed.outer, { entered: true, value: 'outer' }, `${arm}: the outer operation still completes; observed ${JSON.stringify(observed)}`);
      assert.equal(observed.outerCalls, 1, `${arm}: the outer callback ran exactly once; observed ${JSON.stringify(observed)}`);
      assert.equal(guard.tryRun(() => 'after').entered, true, `${arm}: the pool is free once the outer operation completes`);
    } finally {
      makeFake.releaseFaults(faults, [guard], state.handles, hooks);
    }
  });
}