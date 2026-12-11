'use strict';
const S = require('../state');
const assertLogical = require('./01-assert-logical');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const F_ADMIT_MAX_OWNER_BYTES = 4096;



// The syscall evidence for ONE owner record, attributed by path.
function ownerReadTrace(probe, ownerFile) {
  const opens = probe.calls.opens.filter((entry) => entry.path === ownerFile);
  return {
    opens: opens.length,
    successfulOpens: opens.filter((entry) => !entry.failed).length,
    noFollow: opens.map((entry) => entry.noFollow),
    fstatSizes: probe.calls.fstats.filter((entry) => entry.path === ownerFile).map((entry) => entry.size),
    readLengths: probe.calls.reads.filter((entry) => entry.path === ownerFile).map((entry) => entry.length),
    closes: probe.calls.closes.filter((entry) => entry.path === ownerFile).length,
  };
}

// One shared bound check for every owner-record scenario.
function assertBoundedOwnerRead(trace, { reads }) {
  assert.equal(trace.closes, trace.successfulOpens,
    'exactly one close per successful open, and no close for a refused open');
  for (const length of trace.readLengths) {
    assert.ok(Number.isSafeInteger(length) && length > 0 && length <= F_ADMIT_MAX_OWNER_BYTES,
      `every owner-record read requests a bounded window, got ${length}`);
  }
  if (reads === true) assert.ok(trace.readLengths.length >= 1, 'the retained record bytes are actually read');
  if (reads === false) assert.deepEqual(trace.readLengths, [], 'this record is refused before any byte is read');
  if (trace.opens > 0) {
    assert.deepEqual([...new Set(trace.noFollow)], [true], 'the record is never opened through a symlink');
  }
}

// Admission-timeout fixture teardown -- TEST fixture repair, never production recovery. A tamper scenario
// deliberately replaces blocker-owned marker records with foreign, symlinked, missing or nonregular
// data, which makes the owner's own release refuse and would otherwise leave retained claims and a
// synchronous `exit` listener alive until the process ends. Teardown therefore: restores exactly
// the private marker bytes captured BEFORE tampering, disarms every injected fault so the release
// path sees the real filesystem, then positively releases, reconciles and closes every owner --
// proving nothing is retained while the captured observation result and probe counters stay intact.
function teardownAdmissionWorld({ owners, probe, originalMarkers, exitListenersBefore, tmpRoot }) {
  for (const { dir, bytes } of originalMarkers) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    if (bytes !== null) fs.writeFileSync(path.join(dir, 'owner.json'), bytes);
  }
  if (probe) probe.disarm();
  const report = {
    releaseAll: owners.map((instance) => instance.releaseAll()),
    recovery: owners.map((instance) => instance.retryFailedBorrows()),
    close: owners.map((instance) => instance.close()),
    held: owners.map((instance) => instance.held()),
    exitListenersBefore,
    exitListenersAfter: S.processExitListenerCount(),
  };
  // Preserve an unclosed world for diagnosis; removal must never manufacture marker absence.
  assertCleanWorldTeardown(report);
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  return report;
}

// The teardown must be positively clean: no refused release, no retained claim or guard doubt, no
// owner still holding a loan, no owner refusing its close, and no process exit listener added.
function assertCleanWorldTeardown(teardown) {
  assert.deepEqual(teardown.releaseAll, teardown.releaseAll.map(() => true), 'every fixture loan released positively');
  assert.deepEqual(teardown.recovery, teardown.recovery.map(() => ({ ok: true, pending: [], guardPending: false })),
    'no failed borrow, retained claim or guard uncertainty survives the world');
  assert.deepEqual(teardown.held, teardown.held.map(() => 0), 'no owner still holds a loan');
  assert.deepEqual(teardown.close.map((result) => result.ok), teardown.close.map(() => true),
    `every fixture owner closed cleanly, got ${JSON.stringify(teardown.close)}`);
  assert.equal(teardown.exitListenersAfter, teardown.exitListenersBefore,
    'the world retains no process exit listener after teardown');
}

// Advances the MOCKED global clock only -- one tick per poll, then the acquisition's own
// microtasks. Never a real sleep and never a time-budget verdict.
async function pumpAdmissionTicks(t, isSettled, { maxTicks = 8, stepMs = 25 } = {}) {
  let ticks = 0;
  while (!isSettled() && ticks < maxTicks) {
    ticks += 1;
    t.mock.timers.tick(stepMs);
    for (let turn = 0; turn < 4; turn += 1) await Promise.resolve();
  }
  return ticks;
}

// A representative BUSY control: the guard reports its own contended outcome for every poll and
// never enters the callback -- exactly the code the acquisition retries on.
function busyMutationGuardFactory({ poolDir }) {
  const inner = S.createPureLogicalMutationGuard({ poolDir });
  return { ...inner, tryRun: () => ({ entered: false, reason: 'busy' }) };
}

// The deterministic admission-timeout world: the effective issuer's markers are already held by an
// UNRELATED blocker, so only the caller's own 75 ms admission deadline settles the wait (on the
// mocked global clock). `tamper` runs after the blocker claimed its markers and before the waiter
// starts; `fsFor` builds the injected filesystem shim the whole world shares; `probe`, when given,
// is disarmed during teardown so the private release path sees the real filesystem again. Teardown
// always restores the captured marker bytes, releases/reconciles/closes every owner and returns its
// verification report, on the success AND the failure path.
async function runAdmissionTimeoutWorld(t, {
  slots = [0], request = { max: 1, memoryBytes: 0 }, fsFor = null, tamper = null, probe = null,
  waiterGuardFactory = S.pureMutationGuardFactory, onStarted = null,
} = {}) {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
  const controller = new AbortController();
  const constantStampNow = Date.now();
  const injectedNow = () => constantStampNow;
  const parentOf = assertLogical.fakeAncestorMap([[100, 1], [200, 100], [300, 100]]);
  const kill = () => {};
  const waiterOwner = { pid: 300, ppid: 100 };
  const exitListenersBefore = S.processExitListenerCount();
  let originalMarkers = [];
  let world = null;
  let bodyError = null;
  let pending = null;
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, slots);
    // The effective issuer's marker paths are pure functions of the descriptor, so they are known
    // BEFORE any owner exists: the fault shim can be armed for the exact record under test.
    const markerDirs = slots.map((slot) => S.markerPath(descriptor.dir, descriptor.root.issuer, slot));
    const ownerFiles = markerDirs.map((dir) => path.join(dir, 'owner.json'));
    const fsImpl = typeof fsFor === 'function' ? fsFor({ descriptor, tmpRoot, markerDirs, ownerFiles }) : fs;
    // The blocker ALWAYS runs the reviewed pure seam: only the waiter's own guard is the control.
    const blocker = assertLogical.rawBorrow(descriptor, {
      owner: { pid: 200, ppid: 100 }, sink: owners, max: slots.length, kill, parentOf, now: injectedNow, fsImpl,
    });
    // Capture THIS private fixture's original marker state for EVERY blocker marker BEFORE any
    // tamper, so teardown can restore exactly what the scenario replaced -- and nothing else.
    originalMarkers = markerDirs.map((dir) => ({ dir, bytes: assertLogical.readMarkerBytes(path.join(dir, 'owner.json')) }));
    const blockerBytes = originalMarkers[0].bytes;
    if (tamper) tamper({ descriptor, markerDirs, ownerFiles, tmpRoot });
    const waiter = assertLogical.trackedOwner({
      descriptor, owner: waiterOwner, sink: owners, fsImpl, kill, parentOf, now: injectedNow,
      mutationGuardFactory: waiterGuardFactory,
    });
    let settled = null;
    pending = S.acquireExactReservation(descriptor, {
      ...request, owner: waiterOwner, recoveryOwner: waiter, fsImpl, kill, parentOf, now: injectedNow,
      admissionTimeoutMs: 75, pollMs: 25, signal: controller.signal,
    }).then((grant) => { settled = { ok: true, grant }; }, (error) => { settled = { ok: false, error }; });
    if (onStarted) onStarted({ descriptor, blocker, markerDirs, ownerFiles, waiter });
    const ticks = await pumpAdmissionTicks(t, () => settled !== null);
    if (settled === null) throw new Error('the admission-timeout world never settled on the mocked caller deadline');
    const after = {
      ticks,
      blockerStillHeld: fs.existsSync(ownerFiles[0]),
      blockerStampUnchanged: assertLogical.readMarkerBytes(ownerFiles[0]) === blockerBytes,
      waiterHeld: waiter.held(),
    };
    world = { tmpRoot, descriptor, blocker, markerDirs, ownerFiles, blockerBytes, waiter, settled, after };
  } catch (error) {
    bodyError = error;
  } finally {
    // Abort FIRST, then await the pending wait, then restore + release/close owners, then drop the
    // world -- on BOTH the success and the failure path, so no scenario can leak a fixture owner.
    controller.abort();
    if (pending) await pending.catch(() => { /* the world's own cleanup, never an assertion */ });
  }
  const teardown = teardownAdmissionWorld({ owners, probe, originalMarkers, exitListenersBefore, tmpRoot });
  if (bodyError) throw bodyError;
  return { ...world, teardown };
}
exports.ownerReadTrace = ownerReadTrace;
exports.assertBoundedOwnerRead = assertBoundedOwnerRead;
exports.teardownAdmissionWorld = teardownAdmissionWorld;
exports.assertCleanWorldTeardown = assertCleanWorldTeardown;
exports.pumpAdmissionTicks = pumpAdmissionTicks;
exports.busyMutationGuardFactory = busyMutationGuardFactory;
exports.runAdmissionTimeoutWorld = runAdmissionTimeoutWorld;
