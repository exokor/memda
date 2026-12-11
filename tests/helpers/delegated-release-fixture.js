'use strict';

// SYNTHETIC logical-reservation release fixture shared by
// the unit launcher owner (`tests/test-process-launcher.test.js`) and the native scheduler owner
// (`tests-integration/test-resource-scheduler.test.js`).
//
// HONEST LIMITS: the `<tempRoot>/slots/<n>/owner.json` records are hand-written here, so nothing
// in this fixture is HostSlotBroker admission evidence (the native integration cell says so too).
// The pids are not real processes (`kill` is a stub, `parentOf` is a synthetic map); no process,
// server, host port, database (`db.initDb` is never called), installer or repository path is
// touched. The guard defaults to the EXISTING pure in-process seam
// (`tests/helpers/logical-mutation-guard.js`) and is wrapped ONLY to expose a controlled clean
// refusal plus exact call counts; the native integration cell injects the real
// `createLogicalMutationGuard`, so this module never requires `node:sqlite`.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { DelegatedSlotBroker, VERSION, markerPath } = require('../../tools/test-slot-delegation.js');
const schedulerModule = require('../../tools/test-resource-scheduler.js');
const { createPureLogicalMutationGuard } = require('./logical-mutation-guard.js');

const { TestResourceScheduler } = schedulerModule;

const SLOT_IDS = Object.freeze([0, 1, 2]);
const SLOT_MEMORY_BYTES = 1024 * 1024 * 1024;
const ISSUER_PID = 100;
const ISSUER_PPID = 1;
const REQUESTER_PID = 200;
const REQUESTER_PPID = 100;
const ISSUER_NONCE = 'a'.repeat(32);
// The literal on-disk producer tag the logical owner validates (`isOwnV2Stamp` reads this exact
// key; the module exports VERSION but not the field name).
const STAMP_FIELD = 'delegationVersion';

function syntheticPhysicalRecords(slotsDir, since) {
  fs.mkdirSync(slotsDir, { recursive: true });
  for (const slot of SLOT_IDS) {
    const slotDir = path.join(slotsDir, String(slot));
    fs.mkdirSync(slotDir, { recursive: true });
    fs.writeFileSync(path.join(slotDir, 'owner.json'), JSON.stringify({
      pid: ISSUER_PID,
      ppid: ISSUER_PPID,
      delegationNonce: ISSUER_NONCE,
      since,
      resourceVersion: 2,
      [STAMP_FIELD]: VERSION,
      resource: { cpuSlots: SLOT_IDS.length, memoryBytes: SLOT_MEMORY_BYTES },
    }));
  }
}

function syntheticDescriptor(tempRoot, since) {
  const dir = path.join(tempRoot, 'slots');
  syntheticPhysicalRecords(dir, since);
  const issuer = { pid: ISSUER_PID, ppid: ISSUER_PPID, delegationNonce: ISSUER_NONCE, since };
  return {
    version: VERSION,
    dir,
    root: {
      issuer: { ...issuer },
      slots: SLOT_IDS.map((slot) => ({
        slot, owner: { ...issuer }, memoryBytes: SLOT_MEMORY_BYTES, [STAMP_FIELD]: VERSION,
      })),
    },
    chain: [],
    reservationCoverage: { cpuSlots: SLOT_IDS.length, memoryBytes: SLOT_IDS.length * SLOT_MEMORY_BYTES },
    exclusive: null,
    excludedPorts: [],
  };
}

function countingFs(counts) {
  const fsImpl = Object.create(fs);
  fsImpl.rmSync = (target, ...rest) => {
    const key = String(target);
    counts.rmSync += 1;
    counts.rmByPath.set(key, (counts.rmByPath.get(key) || 0) + 1);
    return fs.rmSync(target, ...rest);
  };
  fsImpl.readFileSync = (target, ...rest) => {
    counts.readFileSync += 1;
    return fs.readFileSync(target, ...rest);
  };
  fsImpl.lstatSync = (target, ...rest) => {
    counts.lstatSync += 1;
    return fs.lstatSync(target, ...rest);
  };
  return fsImpl;
}

// Everything is published into `ctx` AS IT IS CREATED, so a failure halfway through setup still
// leaves teardown the exact authority it must close (never a half-built world declared clean).
function buildWorld(ctx, options) {
  const counts = {
    rmSync: 0,
    rmByPath: new Map(),
    readFileSync: 0,
    lstatSync: 0,
    reset() {
      counts.rmSync = 0;
      counts.rmByPath.clear();
      counts.readFileSync = 0;
      counts.lstatSync = 0;
    },
  };
 // `releaseBlocked` is the controlled clean refusal (exact `{entered:false, reason:'busy'}`, no
 // callback started); `blockFromTryRun` is the same seam expressed as a call index for the one
 // caller with no `onStarted` hook. Both are cleared by `heal()`.
  const behavior = {
    releaseBlocked: false,
    blockFromTryRun: null,
    tryRunCalls: 0,
    blockedTryRuns: 0,
    enteredTryRuns: 0,
 // The LAST outcome the wrapped (real or pure) guard produced, so a native contention can be
 // proved to be the clean non-entry instead of an uncertain teardown.
    lastInnerOutcome: null,
  };
  ctx.behavior = behavior;
  ctx.counts = counts;
  const fsImpl = countingFs(counts);
  ctx.fsImpl = fsImpl;
  const descriptor = options.descriptor || syntheticDescriptor(ctx.tempRoot, new Date().toISOString());
  ctx.descriptor = descriptor;
 // The owner prepares exactly this canonical pool; the path must EXIST before it is canonicalized.
  const poolPath = path.join(descriptor.dir, 'delegations', `${ISSUER_PID}-${ISSUER_NONCE}`);
  fs.mkdirSync(poolPath, { recursive: true });
  const poolDir = fs.realpathSync(poolPath);
  ctx.poolDir = poolDir;

  const innerGuardFactory = options.guardFactory
    || (({ poolDir: dir }) => createPureLogicalMutationGuard({ poolDir: dir }));
  function seamGuardFactory({ poolDir: dir, fsImpl: guardFs }) {
    const inner = innerGuardFactory({ poolDir: dir, fsImpl: guardFs });
    return {
      poolDir: inner.poolDir,
      tryRun(callback) {
        behavior.tryRunCalls += 1;
        if (behavior.releaseBlocked === true
            || (behavior.blockFromTryRun !== null && behavior.tryRunCalls >= behavior.blockFromTryRun)) {
          behavior.blockedTryRuns += 1;
          behavior.lastInnerOutcome = { entered: false, reason: 'busy', threw: false };
          return { entered: false, reason: 'busy' };
        }
        behavior.enteredTryRuns += 1;
        try {
          const result = inner.tryRun(callback);
          behavior.lastInnerOutcome = {
            entered: result?.entered === true,
            reason: typeof result?.reason === 'string' ? result.reason : null,
            threw: false,
          };
          return result;
        } catch (error) {
          behavior.lastInnerOutcome = { entered: null, reason: null, threw: true };
          throw error;
        }
      },
      assertCurrent(token) { return inner.assertCurrent(token); },
      snapshot() { return inner.snapshot(); },
      retryTeardown() { return inner.retryTeardown(); },
      close() { return inner.close(); },
    };
  }

  const owner = new DelegatedSlotBroker({
    descriptor,
    owner: { pid: REQUESTER_PID, ppid: REQUESTER_PPID },
    fsImpl,
 // Synthetic authority: every declared pid reads as alive, and 200 -> 100 is the only edge.
    kill: () => {},
    parentOf: (pid) => (pid === REQUESTER_PID ? ISSUER_PID : null),
    mutationGuardFactory: seamGuardFactory,
  });
  ctx.owner = owner;   // published BEFORE the next fallible step
  const scheduler = new TestResourceScheduler({
    maxConcurrent: options.maxConcurrent || 1,
    slotBroker: owner,
    ...(options.schedulerOptions || {}),
  });
  ctx.scheduler = scheduler;

  const leases = [];
  const acquirers = [];
  const releaseWaits = [];
  ctx.leases = leases;
  ctx.acquirers = acquirers;
  ctx.releaseWaits = releaseWaits;

 // Every genuine handoff is recorded through the scheduler's OWN public `acquire` (its `this`
 // binding and the minted frozen lease object are untouched), so teardown can release what the
 // world really owns -- including leases the LAUNCHER acquired, which never pass through this
 // fixture's convenience helper. The pending acquirer is registered with its abort controller
 // BEFORE the await, so a queued request can always be cancelled and joined at teardown.
  const rawAcquire = scheduler.acquire.bind(scheduler);
  scheduler.acquire = (requestOptions = {}) => {
    const controller = requestOptions.signal ? null : new AbortController();
    const record = { controller, signal: requestOptions.signal || controller.signal, promise: null };
    acquirers.push(record);
    record.promise = rawAcquire({ ...requestOptions, signal: record.signal }).then((lease) => {
      leases.push(lease);
      return lease;
    });
    return record.promise;
  };

  function acquire({ id, cpuSlots = 1, memoryBytes = SLOT_MEMORY_BYTES, signal } = {}) {
    return scheduler.acquire({
      id: id || `fixture-lease-${acquirers.length + 1}`,
      resources: ['pure'],
      resource: { cpuSlots, memoryBytes },
      signal,
    });
  }

 // The ONE trusted lookup. `typeof` is asserted FIRST, so a missing export fails with an
 // explanatory message instead of a TypeError, and a missing API never skips the case.
  function schedulerWaiterFor(lease) {
    assert.equal(
      typeof schedulerModule.getSchedulerReleaseWaiter,
      'function',
      'tools/test-resource-scheduler.js must export getSchedulerReleaseWaiter(lease): it mints one private release-wait capability per genuine logical scheduler lease',
    );
    return schedulerModule.getSchedulerReleaseWaiter(lease);
  }

  function beginReleaseWait(lease, { deadlineMs, signal, controller = null } = {}) {
    const waiter = schedulerWaiterFor(lease);
    if (typeof waiter !== 'function') return null;
    const abortController = signal ? null : (controller || new AbortController());
    const record = { lease, waiter, controller: abortController, signal: signal || abortController.signal, promise: null };
    record.promise = waiter({ deadlineMs, signal: record.signal });
    releaseWaits.push(record);
    return record;
  }

  const world = {
    tempRoot: ctx.tempRoot,
    slotsDir: path.join(ctx.tempRoot, 'slots'),
    descriptor,
    poolDir,
    owner,
    scheduler,
    behavior,
    counts,
    fsImpl,
    acquire,
    schedulerWaiterFor,
    beginReleaseWait,
    leases,
    acquirers,
    releaseWaits,
    marker: (slot) => markerPath(descriptor.dir, descriptor.root.issuer, slot),
    markerFile: (slot) => path.join(markerPath(descriptor.dir, descriptor.root.issuer, slot), 'owner.json'),
    markerRemovals: (slot) => counts.rmByPath.get(markerPath(descriptor.dir, descriptor.root.issuer, slot)) || 0,
 // A teardown step runs BEFORE the world's own closure checks, so a caller can join its own
 // lifecycle (fake child, launcher row, extra native guard) while this private world still
 // exists, without depending on hook ordering.
    addTeardownStep(step) { ctx.teardownSteps.push(step); },
    heal() {
      behavior.releaseBlocked = false;
      behavior.blockFromTryRun = null;
      return true;
    },
    blockReleases() {
      behavior.releaseBlocked = true;
      return true;
    },
    resetCounts() {
      behavior.tryRunCalls = 0;
      behavior.blockedTryRuns = 0;
      behavior.enteredTryRuns = 0;
      counts.reset();
    },
  };
  ctx.built = world;
  return world;
}

async function fixtureTeardown(ctx) {
  const violations = [];
  for (const step of ctx.teardownSteps || []) {
    try { await step(); } catch (error) { violations.push(`teardown step threw: ${error && error.message}`); }
  }
  ctx.built?.heal();
  for (const record of ctx.acquirers || []) {
    try { record.controller?.abort(); } catch { /* own cleanup only */ }
  }
  for (const record of ctx.acquirers || []) {
    try { await record.promise; } catch { /* a cancelled admission is an outcome, not a teardown fault */ }
  }
  for (const record of ctx.releaseWaits || []) {
    try { record.controller?.abort(); } catch { /* own cleanup only */ }
    try { await record.promise; } catch { /* joining the proof is the point; its value is data */ }
  }
  for (const lease of ctx.leases || []) {
    try {
      const receipt = lease.release();
      if (!receipt || receipt.ok !== true) violations.push(`lease ${lease.leaseId} did not release: ${JSON.stringify(receipt)}`);
    } catch (error) {
      violations.push(`lease ${lease.leaseId} release threw: ${error && error.message}`);
    }
  }
  try { ctx.scheduler?.retryFailedReleases(); } catch (error) { violations.push(`retryFailedReleases threw: ${error && error.message}`); }
  try { ctx.owner?.retryFailedBorrows(); } catch (error) { violations.push(`retryFailedBorrows threw: ${error && error.message}`); }
  if (ctx.scheduler) {
    const snapshot = ctx.scheduler.snapshot();
    if (snapshot.active.length !== 0) violations.push(`scheduler still accounts ${snapshot.active.length} active lease(s)`);
    if (snapshot.queued.length !== 0) violations.push(`scheduler still queues ${snapshot.queued.length} request(s)`);
    if ((snapshot.failedAdmissions || []).length !== 0) violations.push(`scheduler retains ${(snapshot.failedAdmissions || []).length} failed admission(s)`);
    if ((snapshot.failedReleases || []).length !== 0) violations.push(`scheduler retains ${(snapshot.failedReleases || []).length} failed release(s)`);
  }
  if (ctx.owner) {
    if (ctx.owner.held() !== 0) violations.push(`logical owner still holds ${ctx.owner.held()} loan(s)`);
    let closed = null;
    try { closed = ctx.owner.close(); } catch (error) { violations.push(`logical owner close threw: ${error && error.message}`); }
    if (!closed || closed.ok !== true || closed.reason !== null
        || closed.recovery?.ok !== true || (closed.recovery?.pending?.length ?? -1) !== 0
        || closed.recovery?.guardPending !== false) {
      violations.push(`logical owner did not close positively: ${JSON.stringify(closed)}`);
    }
  }
 // The private world is removed ONLY once its own closure is proved; otherwise it is retained.
  const clean = violations.length === 0;
  if (clean) fs.rmSync(ctx.tempRoot, { recursive: true, force: true });
 // A setup failure stays the primary outcome; its teardown facts are reported, never hidden.
  if (ctx.setupError !== null) {
    if (!clean) process.stderr.write(`[delegated-release-fixture] retained ${ctx.tempRoot}: ${violations.join('; ')}\n`);
    return;
  }
  assert.deepEqual(violations, []);
}

function createDelegatedReleaseWorld(t, options = {}) {
  assert.equal(typeof t?.after, 'function', 'delegated release fixture requires a node:test context with t.after');
  const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'delegated-release-')));
  const ctx = { tempRoot, built: null, setupError: null, teardownSteps: [] };
  t.after(() => fixtureTeardown(ctx));
  try {
    return buildWorld(ctx, options);
  } catch (error) {
    ctx.setupError = error;
    throw error;
  }
}

module.exports = {
  createDelegatedReleaseWorld,
  SLOT_IDS,
  SLOT_MEMORY_BYTES,
  ISSUER_PID,
  ISSUER_PPID,
  REQUESTER_PID,
  REQUESTER_PPID,
  ISSUER_NONCE,
  STAMP_FIELD,
  syntheticDescriptor,
};
