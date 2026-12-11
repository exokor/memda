'use strict';
const S = require('../state');
const makeFake = require('../parts/01-make-fake');
const runLogical = require('../parts/02-run-logical');
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { binScript } = require('../../../packages/shared/repo-root');
const CLEANUP_SECRET_SENTINEL = 'SYNTHETIC-CLEANUP-EXCEPTION-SENTINEL-7f3c1a';
const RELEASE_EXIT_TAG = '[failed-release]';
const ADMISSION_EXIT_TAG = '[failed-admission]';



test('logical guard: a callback that throws null is still a throw, with its exact value', (t) => {
  const api = makeFake.nativeGuardApi();
  const world = makeFake.makeLogicalPool(t);
  const { factory, state } = makeFake.faultyGuardDatabaseFactory();
  const guard = api.createLogicalMutationGuard({ poolDir: world.poolDir, databaseFactory: factory });
  world.guards.push(guard);
  // An explicit caught flag, not `attempt()`: its null sentinel cannot distinguish
  // "returned null" from "threw null", which is exactly the case under test.
  const probe = (thrownValue, label) => {
    let threw = false;
    let caught;
    let returned = null;
    try { returned = guard.tryRun(() => { throw thrownValue; }); }
    catch (error) { threw = true; caught = error; }
    return { label, threw, caught, returned };
  };
  try {
    const nullCase = probe(null, 'null');
    assert.equal(nullCase.threw, true, 'throwing null is still a throw: the guard must never report a guarded success');
    assert.equal(nullCase.caught, null, 'the exact thrown value (null) is preserved');
    assert.equal(nullCase.returned, null, 'no success result is produced for a throwing callback');
    const zeroCase = probe(0, '0');
    assert.equal(zeroCase.threw, true, 'throwing 0 is still a throw');
    assert.equal(zeroCase.caught, 0, 'the exact thrown value (0) is preserved');
    const undefinedCase = probe(undefined, 'undefined');
    assert.equal(undefinedCase.threw, true, 'throwing undefined is still a throw');
    assert.equal(undefinedCase.caught, undefined, 'the exact thrown value (undefined) is preserved');
    // Each refusal really rolled back: no phantom transaction, no stuck flags.
    assert.equal(guard.tryRun(() => 'recovered').entered, true, 'the section is genuinely free after a throwing callback');
    assert.equal(makeFake.readNativeTransaction(state.native[0]), false, 'the genuine handle holds no transaction');
    assert.deepEqual(makeFake.projectSnapshot(guard.snapshot()), { active: false, transactionPending: false, closePending: false, closed: false }, 'no pending teardown is invented by a throwing callback');
  } finally {
    makeFake.releaseFaults({}, [guard], state.handles);
  }
});

test('logical guard: the connection is owned before its exec is inspected, so a throwing exec getter neither drops nor closes it', (t) => {
  const api = makeFake.nativeGuardApi();
  const world = makeFake.makeLogicalPool(t);
  const primary = new Error('frozen exec-probe failure');
  primary.code = 'ERR_SQLITE_ERROR';
  primary.errcode = 26;
  Object.freeze(primary);
  const closeRefusal = new Error('injected close refusal');
  const { factory, state, faults } = makeFake.faultyGuardDatabaseFactory({ faults: { execGetter: primary, close: closeRefusal } });
  const guard = api.createLogicalMutationGuard({ poolDir: world.poolDir, databaseFactory: factory });
  world.guards.push(guard);
  try {
    let calls = 0;
    const thrown = makeFake.attempt(() => guard.tryRun(() => { calls += 1; return 'never'; }));
    assert.equal(calls, 0, 'an ownership/probe failure never reaches the callback');
    assert.equal(thrown.error, primary, 'the frozen primary error propagates by identity');
    assert.equal(api.isLogicalAdmissionError(primary), true, 'the native open failure is branded');
    assert.equal(state.open, 1, 'exactly one factory open');
    assert.equal(state.native[0].isOpen, true, 'the genuine driver handle is still open: the guard owns it');
    const snapshot = guard.snapshot();
    assert.equal(snapshot.active, false, 'no callback is active');
    assert.equal(snapshot.closePending, true, 'the refused close of the owned handle is positively pending');
    assert.equal(snapshot.closed, false, 'an unverified close is not terminal');
    // Faults cleared: the SAME owned handle must be the one closed.
    faults.execGetter = null;
    faults.close = null;
    const repaired = makeFake.attempt(() => guard.retryTeardown());
    assert.equal(repaired.error, null, 'retryTeardown never throws');
    assert.deepEqual(makeFake.projectTeardown(repaired.value), { ok: true, transactionPending: false, closePending: false }, 'the later repair proves the retained handle clean');
    assert.equal(state.open, 1, 'no second connection was ever opened');
    assert.equal(state.native[0].isOpen, false, 'the SAME owned handle is the one closed');
  } finally {
    makeFake.releaseFaults(faults, [guard], state.handles);
  }
});

test('logical guard: an unprovable isOpen or isTransaction is never proof of a clean close or a completed rollback', (t) => {
  const api = makeFake.nativeGuardApi();
  // (i) an untrustworthy isOpen can never prove a close.
  for (const fault of ['undefined', 'nonboolean', 'throw']) {
    const world = makeFake.makeLogicalPool(t);
    const { factory, state, faults } = makeFake.faultyGuardDatabaseFactory();
    const guard = api.createLogicalMutationGuard({ poolDir: world.poolDir, databaseFactory: factory });
    world.guards.push(guard);
    try {
      assert.equal(guard.tryRun(() => 'warm').entered, true, `${fault}: one normal use first`);
      // Recorded BEFORE the observation is faulted: the genuine handle is open, and
      // that proof must never depend on a candidate attempting the native close (a
      // candidate may close and still be unable to observe it).
      const nativeOpenBefore = state.native[0].isOpen;
      assert.equal(nativeOpenBefore, true, `${fault}: the genuine handle is open before the observation is faulted`);
      faults.isOpenFault = fault;
      const closed = makeFake.attempt(() => guard.close());
      assert.equal(closed.error, null, `${fault}: close never throws`);
      assert.equal(closed.value.ok, false, `${fault}: an unprovable isOpen is never a proven close`);
      assert.equal(closed.value.transactionPending, false, `${fault}: no transaction is pending here`);
      assert.equal(closed.value.closePending, true, `${fault}: the unverified close is positively pending`);
      assert.equal(guard.snapshot().closed, false, `${fault}: the guard is not terminal on an unproven close`);
      faults.isOpenFault = null;
      const repaired = makeFake.attempt(() => guard.retryTeardown());
      assert.equal(repaired.error, null, `${fault}: retryTeardown never throws`);
      assert.deepEqual(makeFake.projectTeardown(repaired.value), { ok: true, transactionPending: false, closePending: false }, `${fault}: the repair completes once the observation is trustworthy`);
      assert.equal(state.open, 1, `${fault}: no second connection was ever opened`);
      assert.equal(state.native[0].isOpen, false, `${fault}: the same retained handle is the one closed`);
    } finally {
      makeFake.releaseFaults(faults, [guard], state.handles);
    }
  }
  // (ii) a no-op ROLLBACK plus an untrustworthy isTransaction can never prove a rollback.
  for (const fault of ['undefined', 'nonboolean']) {
    const world = makeFake.makeLogicalPool(t);
    const ref = { faults: null, armed: true, fired: 0 };
    // The transaction observation starts HEALTHY and is faulted only WHEN the rollback is
    // actually attempted: that reaches the post-operation uncertainty this case is about,
    // instead of stopping the guard before it ever issues the (no-op) rollback.
    const hooks = {
      onRollback: () => {
        if (!ref.armed || ref.fired > 0) return;   // ONE-SHOT
        ref.fired += 1;
        ref.faults.isTransactionFault = fault;
      },
    };
    const { factory, state, faults } = makeFake.faultyGuardDatabaseFactory({ hooks, faults: { rollbackNoop: true } });
    ref.faults = faults;
    const guard = api.createLogicalMutationGuard({ poolDir: world.poolDir, databaseFactory: factory });
    world.guards.push(guard);
    try {
      let calls = 0;
      const outcome = makeFake.attempt(() => guard.tryRun(() => { calls += 1; return 'claimed'; }));
      assert.equal(calls, 1, `${fault}: the callback ran once`);
      assert.equal(ref.fired, 1, `${fault}: the (no-op) rollback really was attempted`);
      assert.equal(state.noopRollbacks, 1, `${fault}: exactly one rollback was a no-op`);
      assert.equal(state.actualIsTransaction, true, `${fault}: the driver genuinely retained a write transaction`);
      assert.equal(state.native[0].isTransaction, true, `${fault}: the real transaction is still open`);
      assert.notEqual(outcome.value === null ? null : outcome.value.entered, true, `${fault}: a no-op rollback is never reported as a completed section`);
      assert.ok(outcome.error, `${fault}: uncertainty is a failure, never a clean success`);
      assert.equal(outcome.error.code, 'TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_CLEANUP', `${fault}: the typed cleanup code`);
      assert.equal(guard.snapshot().transactionPending, true, `${fault}: the retained transaction is positively pending`);
      ref.armed = false;
      faults.isTransactionFault = null;
      faults.rollbackNoop = false;
      const repaired = makeFake.attempt(() => guard.retryTeardown());
      assert.equal(repaired.error, null, `${fault}: retryTeardown never throws`);
      assert.deepEqual(makeFake.projectTeardown(repaired.value), { ok: true, transactionPending: false, closePending: false }, `${fault}: the real rollback and close complete once the observation is trustworthy`);
      assert.equal(state.noopRollbacks, 1, `${fault}: exactly one rollback was a no-op`);
      assert.equal(state.native[0].isOpen, false, `${fault}: the same handle is closed by the repair`);
    } finally {
      makeFake.releaseFaults(faults, [guard], state.handles, hooks);
    }
  }
  // (iii) control: a close that silently does nothing, with isOpen genuinely true.
  const controlWorld = makeFake.makeLogicalPool(t);
  const control = makeFake.faultyGuardDatabaseFactory({ faults: { closeNoop: true } });
  const controlGuard = api.createLogicalMutationGuard({ poolDir: controlWorld.poolDir, databaseFactory: control.factory });
  controlWorld.guards.push(controlGuard);
  try {
    assert.equal(controlGuard.tryRun(() => 'warm').entered, true, 'one normal use first');
    const closed = makeFake.attempt(() => controlGuard.close());
    assert.equal(closed.error, null, 'close never throws');
    assert.equal(closed.value.ok, false, 'a close that did not close is never reported as success');
    assert.equal(closed.value.closePending, true, 'the unverified close is positively pending');
    assert.equal(control.state.actualIsOpen, true, 'the driver still reports the connection open');
    assert.equal(control.state.native[0].isOpen, true, 'the genuine handle is still open');
    control.faults.closeNoop = false;
    const repaired = makeFake.attempt(() => controlGuard.retryTeardown());
    assert.deepEqual(makeFake.projectTeardown(repaired.value), { ok: true, transactionPending: false, closePending: false }, 'the control completes once the close is real');
    assert.equal(control.state.native[0].isOpen, false, 'and the genuine handle is closed');
  } finally {
    makeFake.releaseFaults(control.faults, [controlGuard], control.state.handles);
  }
});

// Injected-uncertainty control, NOT a claim that real SQLite throws after a
// successful write transaction: the post-BEGIN observation fails only while this
// guard's own connection genuinely holds a write transaction AND its rollback is
// refused, so the failure lands exactly where a swallowed teardown error would hide.
test('logical guard: a post-BEGIN anchor observation failure keeps its original error and retains the real transaction', (t) => {
  const api = makeFake.nativeGuardApi();
  const world = makeFake.makeLogicalPool(t);
  const primary = new Error('EIO: injected post-BEGIN anchor observation failure');
  primary.code = 'EIO';
  Object.freeze(primary);
  const { factory, state, faults } = makeFake.faultyGuardDatabaseFactory({ faults: { rollback: makeFake.sqliteRefusal('injected rollback refusal', 5) } });
  const observed = { postBeginLstats: 0 };
  const fsImpl = {
    ...fs,
    lstatSync(target, ...args) {
      const held = state.handles.length > 0 && makeFake.readNativeTransaction(state.native[0]) === true;
      if (held) {
        observed.postBeginLstats += 1;
        throw primary;
      }
      return fs.lstatSync(target, ...args);
    },
  };
  const guard = api.createLogicalMutationGuard({ poolDir: world.poolDir, fsImpl, databaseFactory: factory });
  world.guards.push(guard);
  try {
    let calls = 0;
    const thrown = makeFake.attempt(() => guard.tryRun(() => { calls += 1; return 'never'; }));
    assert.equal(calls, 0, 'the callback never runs when the post-BEGIN anchor check refuses');
    assert.equal(thrown.error, primary, 'the frozen primary error is preserved exactly');
    assert.equal(observed.postBeginLstats, 1, 'the fault fired exactly once, on the post-BEGIN observation');
    assert.equal(state.rollback, 1, 'the rollback really was attempted and really was refused');
    // Native proof only: the fixture wrapper records `state.actualIsTransaction` solely from
    // production's own reads, so this case proves the retained transaction through the raw
    // handle instead of depending on how -- or whether -- the guard reaches that observation.
    assert.equal(makeFake.readNativeTransaction(state.native[0]), true, 'the genuine native transaction is still open');
    assert.equal(state.native[0].isOpen, true, 'the genuine handle is retained, not dropped');
    assert.equal(guard.snapshot().transactionPending, true, 'the refused rollback is positively pending');
    assert.equal(state.open, 1, 'exactly one factory open for the whole lifetime');
    faults.rollback = null;
    const repaired = makeFake.attempt(() => guard.retryTeardown());
    assert.equal(repaired.error, null, 'retryTeardown never throws');
    assert.deepEqual(makeFake.projectTeardown(repaired.value), { ok: true, transactionPending: false, closePending: false }, 'the later repair proves teardown clean');
    assert.equal(state.native[0].isOpen, false, 'the SAME retained handle is the one closed');
    assert.equal(state.open, 1, 'and no second connection was opened');
  } finally {
    makeFake.releaseFaults(faults, [guard], state.handles);
  }
});

test('logical guard: genuine native contention and a non-BUSY boundary failure are never reported as a clean admission', (t) => {
  const api = makeFake.nativeGuardApi();
  // (i) a genuinely held write transaction on the same anchor, with no injected error.
  const world = makeFake.makeLogicalPool(t);
  const live = makeFake.faultyGuardDatabaseFactory();
  const guard = api.createLogicalMutationGuard({ poolDir: world.poolDir, databaseFactory: live.factory });
  world.guards.push(guard);
  try {
    assert.equal(guard.tryRun(() => 'warm').entered, true, 'the pool is bootstrapped first: the side effect under test');
    const beginCount = live.state.begin;
    const blocker = makeFake.openSqlite(world.anchorPath);
    try {
      blocker.exec('BEGIN IMMEDIATE');
      let calls = 0;
      const contended = makeFake.attempt(() => guard.tryRun(() => { calls += 1; return 'never'; }));
      assert.equal(calls, 0, 'genuine native contention never runs the callback');
      assert.equal(contended.error, null, 'a genuine BUSY is a result, not an exception');
      assert.deepEqual(contended.value, { entered: false, reason: 'busy' }, 'and it is reported as non-entering contention');
      // At most its own BEGIN was reached (a candidate may legitimately reach BEGIN
      // before noticing the other writer); what must not happen is a second
      // connection, a callback, or any retained state.
      assert.ok(live.state.begin <= beginCount + 1, 'the contention is detected at the first write boundary, not after retrying behind the callback');
      assert.equal(live.state.open, 1, 'a genuine BUSY opens no second connection of its own');
      assert.notEqual(makeFake.readNativeTransaction(live.state.native[0]), true, 'no write transaction of its own is left behind');
      const snapshot = guard.snapshot();
      assert.equal(snapshot.active, false, 'nothing is active');
      assert.equal(snapshot.transactionPending, false, 'a genuine BUSY creates no pending transaction');
      assert.equal(snapshot.closePending, false, 'nor a pending close');
    } finally {
      try { blocker.exec('ROLLBACK'); } catch { /* fixture cleanup only */ }
      try { blocker.close(); } catch { /* fixture cleanup only */ }
    }
    assert.equal(guard.tryRun(() => 'after-release').entered, true, 'the guard is admitted once the other writer is gone');
  } finally {
    makeFake.releaseFaults(live.faults, [guard], live.state.handles);
  }
  // (ii) a non-BUSY failure at the transaction boundary, AFTER the guard already
  // performed its own side effect: it must propagate and leave no false state.
  const armedWorld = makeFake.makeLogicalPool(t);
  const armed = makeFake.faultyGuardDatabaseFactory();
  const armedGuard = api.createLogicalMutationGuard({ poolDir: armedWorld.poolDir, databaseFactory: armed.factory });
  armedWorld.guards.push(armedGuard);
  try {
    assert.equal(armedGuard.tryRun(() => 'warm').entered, true, 'one completed operation first');
    armed.faults.begin = makeFake.sqliteRefusal('database table is locked', 6);
    let calls = 0;
    const failed = makeFake.attempt(() => armedGuard.tryRun(() => { calls += 1; return 'never'; }));
    assert.equal(calls, 0, 'a boundary failure never runs the callback');
    assert.notDeepEqual(failed.value, { entered: false, reason: 'busy' }, 'a non-BUSY boundary failure is never contention');
    assert.ok(failed.error, 'it propagates instead');
    assert.equal(failed.error.code, 'ERR_SQLITE_ERROR', 'with its own native code');
    assert.equal(failed.error.errcode, 6, 'and its own native errcode');
    const snapshot = armedGuard.snapshot();
    assert.equal(snapshot.transactionPending, false, 'no false pending transaction');
    assert.equal(snapshot.closePending, false, 'no false pending close');
    assert.notEqual(makeFake.readNativeTransaction(armed.state.native[0]), true, 'no genuine write transaction is left open');
    armed.faults.begin = null;
    assert.equal(armedGuard.tryRun(() => 'after-repair').entered, true, 'the guard is not stuck: a later operation is admitted');
  } finally {
    makeFake.releaseFaults(armed.faults, [armedGuard], armed.state.handles);
  }
});

test('logical guard: an anchor substituted during the open is refused and left as found', (t) => {
  const api = makeFake.nativeGuardApi();
  // The inode changes between the pre-open observation and the moment the factory
  // hands the connection back.
  const world = makeFake.makeLogicalPool(t);
  makeFake.createProtocolAnchor(world.anchorPath, 2);
  const originalIdentity = makeFake.statIdentityOf(world.anchorPath);
  const substitute = path.join(world.base, 'substitute.sqlite');
  makeFake.createProtocolAnchor(substitute, 2);
  const substituteBytes = fs.readFileSync(substitute);
  const substituteIdentity = makeFake.statIdentityOf(substitute);
  const underlying = makeFake.faultyGuardDatabaseFactory();
  const swappingFactory = (anchorPath, options) => {
    fs.rmSync(world.anchorPath, { force: true });
    fs.renameSync(substitute, world.anchorPath);
    return underlying.factory(anchorPath, options);
  };
  const guard = api.createLogicalMutationGuard({ poolDir: world.poolDir, databaseFactory: swappingFactory });
  world.guards.push(guard);
  try {
    let calls = 0;
    const refused = makeFake.attempt(() => guard.tryRun(() => { calls += 1; return 'never'; }));
    assert.equal(calls, 0, 'an anchor substituted during the open never reaches the callback');
    assert.ok(refused.error, 'the guarded operation refuses');
    assert.equal(api.isLogicalAdmissionError(refused.error), true, 'as a branded guard failure');
    assert.notDeepEqual(substituteIdentity, originalIdentity, 'the substitution really changed the anchor inode');
    assert.deepEqual(makeFake.statIdentityOf(world.anchorPath), substituteIdentity, 'the substitute is left exactly as found');
    assert.deepEqual(fs.readFileSync(world.anchorPath), substituteBytes, 'and is never rewritten');
    assert.deepEqual(makeFake.readProtocolRows(world.anchorPath), [{ id: 1, version: 2 }], 'the substitute keeps its own valid row');
  } finally {
    makeFake.releaseFaults(underlying.faults, [guard], underlying.state.handles);
  }
});

test('logical guard: an initial symlink anchor is refused before any connection is opened', (t) => {
  const api = makeFake.nativeGuardApi();
  const linkWorld = makeFake.makeLogicalPool(t);
  const target = path.join(linkWorld.base, 'target.sqlite');
  makeFake.createProtocolAnchor(target, 2);
  const targetBytes = fs.readFileSync(target);
  fs.symlinkSync(target, linkWorld.anchorPath);
  const linkFault = makeFake.faultyGuardDatabaseFactory();
  const linkGuard = api.createLogicalMutationGuard({ poolDir: linkWorld.poolDir, databaseFactory: linkFault.factory });
  linkWorld.guards.push(linkGuard);
  try {
    let calls = 0;
    const refused = makeFake.attempt(() => linkGuard.tryRun(() => { calls += 1; return 'never'; }));
    assert.equal(calls, 0, 'a symlinked anchor never reaches the callback');
    assert.ok(refused.error, 'the guarded operation refuses');
    assert.equal(api.isLogicalAdmissionError(refused.error), true, 'as a branded guard failure');
    assert.equal(linkFault.state.open, 0, 'the refusal happens BEFORE any connection is opened: zero factory calls');
    assert.equal(fs.lstatSync(linkWorld.anchorPath).isSymbolicLink(), true, 'the symlink itself is untouched');
    assert.equal(fs.readlinkSync(linkWorld.anchorPath), target, 'and still points where it did');
    assert.deepEqual(fs.readFileSync(target), targetBytes, 'the symlink target is byte-for-byte unchanged');
  } finally {
    makeFake.releaseFaults(linkFault.faults, [linkGuard], linkFault.state.handles);
  }
});

// Independent SPEC clarification: the operation latch must cover STANDALONE teardown
// too, so a nested operation during this handle's own close/retry cannot enter, cannot
// recurse into another native close, and cannot open a second connection.
test('logical guard: the operation latch covers standalone teardown, so a nested operation cannot enter or recurse', (t) => {
  const api = makeFake.nativeGuardApi();
  for (const mode of ['retryTeardown', 'close']) {
    const world = makeFake.makeLogicalPool(t);
    const probe = { fired: 0, nested: null, nestedCallbackRan: 0, nestedClose: null, nestedRetry: null, guard: null };
    // ONE-SHOT: the nested attempts must not re-enter this hook and recurse.
    const hooks = {
      onClose: () => {
        if (probe.fired > 0 || probe.guard === null) return;
        probe.fired += 1;
        const entered = makeFake.attempt(() => probe.guard.tryRun(() => { probe.nestedCallbackRan += 1; return 'nested'; }));
        probe.nested = { value: entered.value, errorCode: entered.error ? entered.error.code : null };
        probe.nestedClose = makeFake.attempt(() => probe.guard.close()).value;
        probe.nestedRetry = makeFake.attempt(() => probe.guard.retryTeardown()).value;
      },
    };
    const { factory, state, faults } = makeFake.faultyGuardDatabaseFactory({ hooks });
    const guard = api.createLogicalMutationGuard({ poolDir: world.poolDir, databaseFactory: factory });
    probe.guard = guard;
    world.guards.push(guard);
    try {
      assert.equal(guard.tryRun(() => 'warm').entered, true, `${mode}: a healthy warmed guard first`);
      const outer = makeFake.attempt(() => guard[mode]());
      const observed = {
        mode,
        fired: probe.fired,
        nested: probe.nested,
        nestedCallbackRan: probe.nestedCallbackRan,
        nestedClose: probe.nestedClose,
        nestedRetry: probe.nestedRetry,
        outer: outer.value,
        outerError: outer.error ? outer.error.code : null,
        open: state.open,
        nativeCloses: state.close,
      };
      assert.equal(observed.fired, 1, `${mode}: the close hook fires exactly once; observed ${JSON.stringify(observed)}`);
      assert.deepEqual(observed.nested, { value: { entered: false, reason: 'busy' }, errorCode: null }, `${mode}: a nested operation during standalone teardown is BUSY and runs no callback; observed ${JSON.stringify(observed)}`);
      assert.equal(observed.nestedCallbackRan, 0, `${mode}: the nested callback never runs; observed ${JSON.stringify(observed)}`);
      assert.deepEqual(observed.nestedClose, { ok: false, transactionPending: false, closePending: false }, `${mode}: a nested close is refused rather than recursed; observed ${JSON.stringify(observed)}`);
      assert.deepEqual(observed.nestedRetry, { ok: false, transactionPending: false, closePending: false }, `${mode}: a nested retryTeardown is refused rather than recursed; observed ${JSON.stringify(observed)}`);
      assert.equal(observed.nativeCloses, 1, `${mode}: the owned handle is closed exactly once; observed ${JSON.stringify(observed)}`);
      assert.equal(observed.open, 1, `${mode}: no second connection is opened; observed ${JSON.stringify(observed)}`);
      assert.equal(observed.outerError, null, `${mode}: the outer teardown never throws; observed ${JSON.stringify(observed)}`);
      assert.deepEqual(makeFake.projectTeardown(observed.outer), { ok: true, transactionPending: false, closePending: false }, `${mode}: a healthy standalone teardown reports a clean, flag-free success; observed ${JSON.stringify(observed)}`);
      assert.equal(state.native[0].isOpen, false, `${mode}: the same handle is the one closed`);
      assert.equal(guard.snapshot().closed, mode === 'close', `${mode}: only close() is terminal`);
    } finally {
      makeFake.releaseFaults(faults, [guard], state.handles, hooks);
    }
  }
});

// Injected AMBIGUOUS-OPERATION control, never a claim about real SQLite behaviour: the
// failure is raised by the fixture AFTER a genuine native transaction exists, so the
// operation's state can no longer be inferred from the error alone.
test('logical guard: a non-BUSY boundary failure raised after a genuine native BEGIN is never a clean admission', (t) => {
  const api = makeFake.nativeGuardApi();
  const world = makeFake.makeLogicalPool(t);
  const primary = new Error('injected ambiguous boundary failure');
  primary.code = 'ERR_SQLITE_ERROR';
  primary.errcode = 6;
  Object.freeze(primary);
  const ref = { state: null, armed: false, fired: 0 };
  const hooks = {
    onBegin: () => {
      if (!ref.armed || ref.fired > 0) return;   // ONE-SHOT, only for the ambiguous call
      ref.fired += 1;
      ref.state.native[0].exec('BEGIN IMMEDIATE');
      throw primary;
    },
  };
  const { factory, state, faults } = makeFake.faultyGuardDatabaseFactory({ hooks });
  ref.state = state;
  const guard = api.createLogicalMutationGuard({ poolDir: world.poolDir, databaseFactory: factory });
  world.guards.push(guard);
  try {
    // The warm call must run with NO rollback fault armed, or it would itself refuse
    // with GUARD_CLEANUP before the ambiguity under test is ever reached.
    assert.equal(guard.tryRun(() => 'warm').entered, true, 'one completed operation first');
    faults.rollback = makeFake.sqliteRefusal('injected rollback refusal', 5);
    ref.armed = true;
    let calls = 0;
    const outcome = makeFake.attempt(() => guard.tryRun(() => { calls += 1; return 'never'; }));
    assert.equal(calls, 0, 'the callback never runs');
    assert.equal(ref.fired, 1, 'the ambiguity hook fired exactly once');
    assert.equal(outcome.error, primary, 'the exact frozen primary error is preserved');
    assert.equal(api.isLogicalAdmissionError(outcome.error), true, 'and is branded as a native failure');
    assert.equal(makeFake.readNativeTransaction(state.native[0]), true, 'the genuine native transaction is still open');
    assert.equal(state.native[0].isOpen, true, 'the owned handle is retained');
    assert.equal(guard.snapshot().transactionPending, true, 'the pending transaction is positively reported');
    ref.armed = false;
    faults.rollback = null;
    const repaired = makeFake.attempt(() => guard.retryTeardown());
    assert.equal(repaired.error, null, 'retryTeardown never throws');
    assert.deepEqual(makeFake.projectTeardown(repaired.value), { ok: true, transactionPending: false, closePending: false }, 'the later repair proves teardown clean');
    assert.equal(state.native[0].isOpen, false, 'the SAME handle is the one closed');
    assert.equal(state.open, 1, 'no second connection was ever opened');
  } finally {
    makeFake.releaseFaults(faults, [guard], state.handles, hooks);
  }
});

test('logical guard: a BUSY-shaped failure raised after the guard\'s own side effect is never clean contention', (t) => {
  const api = makeFake.nativeGuardApi();
  const world = makeFake.makeLogicalPool(t);
  const busyPrimary = new Error('database is locked');
  busyPrimary.code = 'ERR_SQLITE_ERROR';
  busyPrimary.errcode = 5;
  Object.freeze(busyPrimary);
  const ref = { state: null, armed: true, fired: 0 };
  const hooks = {
    onCreate: () => {
      if (!ref.armed || ref.fired > 0) return;   // ONE-SHOT
      ref.fired += 1;
      ref.state.native[0].exec('BEGIN IMMEDIATE');
      throw busyPrimary;
    },
  };
  const { factory, state, faults } = makeFake.faultyGuardDatabaseFactory({ hooks, faults: { rollback: makeFake.sqliteRefusal('injected rollback refusal', 5) } });
  ref.state = state;
  const guard = api.createLogicalMutationGuard({ poolDir: world.poolDir, databaseFactory: factory });
  world.guards.push(guard);
  try {
    let calls = 0;
    const outcome = makeFake.attempt(() => guard.tryRun(() => { calls += 1; return 'never'; }));
    assert.equal(calls, 0, 'the callback never runs');
    assert.equal(ref.fired, 1, 'the ambiguity hook fired exactly once');
    assert.equal(outcome.error, busyPrimary, 'a BUSY-shaped failure raised after the guard\'s own side effect is not swallowed as clean contention');
    assert.equal(api.isLogicalAdmissionError(outcome.error), true, 'and is branded as a native failure');
    assert.equal(makeFake.readNativeTransaction(state.native[0]), true, 'the genuine native transaction is still open');
    assert.equal(state.native[0].isOpen, true, 'the owned handle is retained');
    assert.equal(guard.snapshot().transactionPending, true, 'the pending transaction is positively reported');
    ref.armed = false;
    faults.rollback = null;
    const repaired = makeFake.attempt(() => guard.retryTeardown());
    assert.equal(repaired.error, null, 'retryTeardown never throws');
    assert.deepEqual(makeFake.projectTeardown(repaired.value), { ok: true, transactionPending: false, closePending: false }, 'the later repair proves teardown clean');
    assert.equal(state.native[0].isOpen, false, 'the SAME handle is the one closed');
    assert.equal(state.open, 1, 'no second connection was ever opened');
  } finally {
    makeFake.releaseFaults(faults, [guard], state.handles, hooks);
  }
});

// Independent SPEC blocker (Node 25.2.1 reads isTransaction on a closed database by
// throwing): a close whose POST-close observation is unreadable must be re-proved by
// observing the positive closed state FIRST, never by reading the transaction getter of a
// handle that is already closed. The raw native close below is genuine -- only the
// observation is faulted -- so the guard must end up drained, not transaction-pending.
//
// This case owns its private world explicitly instead of using makeLogicalPool: the
// deliberately broken candidate leaves guard-side teardown refusing, and a world hook that
// then threw would report a secondary failure instead of the real one. Cleanup happens in
// this test's own finally and is not part of the candidate's pass/fail evidence.
test('logical guard: a close with an unreadable post-close observation is re-proved by the closed state, not a transaction read', (t) => {
  const api = makeFake.nativeGuardApi();
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'logical-guard-unreadable-')));
  const poolDir = path.join(base, 'delegations', `100-${'a'.repeat(32)}`);
  fs.mkdirSync(poolDir, { recursive: true });
  const probe = { faults: null, armed: true, fired: 0 };
  const hooks = {
    onClose: () => {
      if (!probe.armed || probe.fired > 0) return;   // ONE-SHOT: only the first native close
      probe.fired += 1;
      // Armed BEFORE the native close runs, so the handle is genuinely closed while the
      // observation that follows it cannot be read.
      probe.faults.isOpenFault = 'throw';
    },
  };
  const { factory, state, faults } = makeFake.faultyGuardDatabaseFactory({ hooks });
  probe.faults = faults;
  const guard = api.createLogicalMutationGuard({ poolDir, databaseFactory: factory });
  try {
    assert.equal(guard.tryRun(() => 'warm').entered, true, 'a healthy warmed guard first');
    assert.equal(state.native[0].isOpen, true, 'the genuine handle is open before the close');
    const firstClose = makeFake.attempt(() => guard.close());
    assert.equal(firstClose.error, null, 'close never throws');
    assert.equal(probe.fired, 1, 'the one-shot close hook fired exactly once');
    assert.equal(firstClose.value.ok, false, 'a close whose post-close observation is unreadable is never reported as proven');
    assert.equal(firstClose.value.closePending, true, 'the unverified close is positively pending');
    assert.equal(state.native[0].isOpen, false, 'the raw native handle really was closed');
    assert.equal(state.open, 1, 'still exactly one factory open');
    assert.equal(guard.snapshot().closed, false, 'an unproven close is not terminal');
    // Observation readable again: the repair must prove the POSITIVE closed state first and
    // never read the transaction getter of the closed database.
    probe.armed = false;
    faults.isOpenFault = null;
    const repaired = makeFake.attempt(() => guard.retryTeardown());
    assert.equal(repaired.error, null, 'retryTeardown never throws');
    assert.deepEqual(makeFake.projectTeardown(repaired.value), { ok: true, transactionPending: false, closePending: false }, 'a positively closed handle is a drained success');
    assert.equal(guard.snapshot().transactionPending, false, 'the closed handle is not left pending a transaction read');
    assert.equal(guard.snapshot().closePending, false, 'and not left pending a close');
    assert.equal(state.open, 1, 'the repair opens no second connection');
    assert.equal(state.native[0].isOpen, false, 'the same raw handle stays closed');
    const terminal = makeFake.attempt(() => guard.close());
    assert.equal(terminal.error, null, 'close never throws');
    assert.deepEqual(makeFake.projectTeardown(terminal.value), { ok: true, transactionPending: false, closePending: false }, 'a later close is a drained success');
    assert.equal(guard.snapshot().closed, true, 'and is terminal');
  } finally {
    probe.armed = false;
    faults.isOpenFault = null;
    makeFake.releaseFaults(faults, [guard], state.handles, hooks);
    const stillOpen = state.native.filter((native) => {
      try { return native.isOpen !== false; } catch { return true; }
    });
    if (stillOpen.length > 0) {
      throw new Error(`logical-guard fixture: ${stillOpen.length} raw native handle(s) were not proved closed; retaining ${base} instead of deleting a directory an open connection may hold`);
    }
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// Fixture-lifecycle invariant for the child holder (QUALITY finding, never a production guard
// bug): `releaseAndJoin()` is ONE cached promise that releases the child cooperatively (EOF on its
// stdin), awaits the real exit/close callback -- stderr read included -- and only THEN removes the
// child directory, returning the exit result. This case was authored RED first, before the helper
// method existed; it now stands as the regression pin for that lifecycle.
test('logical guard holder fixture: releaseAndJoin joins the real child before its directory is removed', async (t) => {
  const api = makeFake.nativeGuardApi();
  const world = makeFake.makeLogicalPool(t);
  const holder = runLogical.runLogicalGuardHolderChild(t, { poolDir: world.poolDir });
  const childDir = path.dirname(holder.heldPath);
  const primary = new Error('frozen holder-fixture primary failure');
  primary.code = 'TEST_HOLDER_FIXTURE_PRIMARY';
  Object.freeze(primary);
  const observed = { heldProof: null, dirWhileHeld: null, dirAfterJoin: null, join: null, repeatJoin: null, guardedFollower: null };
  let closeEvents = 0;
  let exitEvents = 0;
  let exitCode = null;
  let exitSignal = null;
  holder.child.on('close', () => { closeEvents += 1; });
  holder.child.on('exit', (code, signal) => { exitEvents += 1; exitCode = code; exitSignal = signal; });
  let threw = false;
  let thrownValue = null;
  try {
    observed.heldProof = await S.waitFor(() => {
      try { return JSON.parse(fs.readFileSync(holder.heldPath, 'utf8')); } catch { return false; }
    }, { label: 'the holder child publishes its in-callback proof' });
    assert.equal(observed.heldProof.snapshot.active, true, 'the holder child really is inside its guarded callback');
    observed.dirWhileHeld = fs.existsSync(childDir);
    throw primary;                                  // the failure whose exact value must survive cleanup
  } catch (error) {
    threw = true;
    thrownValue = error;
  } finally {
    try {
      observed.join = await holder.releaseAndJoin();
      observed.dirAfterJoin = fs.existsSync(childDir);
      observed.repeatJoin = await holder.releaseAndJoin();
    } catch (error) {
      observed.joinError = error;
    }
  }
  assert.equal(threw, true, 'the simulated failure is what this case reports');
  assert.equal(thrownValue, primary, 'the exact frozen primary survives cleanup: never replaced by a cleanup error');
  assert.equal(observed.dirWhileHeld, true, 'the child directory exists while the child is held: it is never removed early');
  assert.equal(
    typeof holder.releaseAndJoin,
    'function',
    'the holder exposes its one cached join: cooperative stdin release, the real exit/close callback including the stderr read, then the child-directory removal',
  );
  assert.equal(observed.joinError, undefined, `releaseAndJoin resolves without error; observed ${observed.joinError && observed.joinError.message}`);
  assert.equal(observed.join && observed.join.code, 0, 'releaseAndJoin returns the real native exit code');
  assert.equal(observed.join && observed.join.signal, null, 'the child exited natively, never signalled');
  assert.equal(observed.join && observed.join.spawnError, null, 'the child started');
  assert.equal(typeof (observed.join && observed.join.stderr), 'string', 'stderr was captured before the child directory was removed');
  assert.equal(observed.dirAfterJoin, false, 'the child directory is removed only after the join');
  assert.equal(observed.repeatJoin && observed.repeatJoin.code, 0, 'a repeated releaseAndJoin still reports the real exit');
  assert.equal(observed.repeatJoin && observed.repeatJoin.signal, null, 'and still reports no signal');
  assert.equal(closeEvents, 1, 'the real child emitted exactly one close event');
  assert.equal(exitEvents, 1, 'and exactly one native exit event');
  assert.equal(exitCode, 0, 'which carried the native exit code 0');
  assert.equal(exitSignal, null, 'never a signal');
  assert.equal(fs.existsSync(world.anchorPath), true, 'the canonical anchor survives the join: only the child directory is removed');
  const freed = makeFake.openSqlite(world.anchorPath);
  try {
    freed.exec('BEGIN IMMEDIATE');
    observed.guardedFollower = true;
    freed.exec('ROLLBACK');
  } catch (error) {
    observed.guardedFollower = false;
  } finally {
    try { freed.close(); } catch { /* fixture cleanup only */ }
  }
  assert.equal(observed.guardedFollower, true, 'the child released the native mutex when it exited: a second native BEGIN succeeds');
});

// ---------------------------------------------------------------------------
// Logical OWNER exit transport (gen10/gen11, tests-only): a retained failed claim must
// settle the native exit status through a SYNCHRONOUS, fixed, secret-free diagnostic,
// even when fd 2 refuses or is genuinely closed, and it must never take the async stderr
// path. The child owns a private world beneath the parent's directory (removed only after
// the child really closed) and the parent never hooks its own process.
// ---------------------------------------------------------------------------


S.INTEGRATION_REPO_ROOT = path.resolve(S.__dirname, '..');
// The repo-root entry-script dir never spells either name literally: this test lives directly under
// the repo's own tests-integration/, so its child scripts' `test-slot-delegation.js` require really
// is the ROOT bin/tools directory, resolved by binScript() the same way the file's OWN entry (this
// split loader) got here.
S.TEST_SLOT_DELEGATION_PATH = binScript('test-slot-delegation.js', S.__dirname);

test('logical owner exit transport: a retained failed claim sets the infrastructure code with a sync, secret-free diagnostic', async () => {
  for (const scenario of [
    { initialExit: 0, stderrMode: 'normal', expected: 3 },
    { initialExit: '7', stderrMode: 'normal', expected: 7 },
    { initialExit: 0, stderrMode: 'throw', expected: 3 },
    { initialExit: 0, stderrMode: 'closed', expected: 3 },
  ]) {
    let run = null;
    try {
      run = await runLogical.runLogicalOwnerExitChild(scenario);
      assert.equal(run.spawnError, null, run.stdout + run.stderr);
      const line = run.stdout.split('\n').filter((row) => row.trim().length > 0).pop();
      assert.ok(line, `the child must report its observations: ${run.stdout} ${run.stderr}`);
      const observation = JSON.parse(line);
      const predicted = { scenario, code: run.code, signal: run.signal, ...observation };
      assert.equal(predicted.code, scenario.expected, `OBSERVED ${JSON.stringify(predicted)}`);
      assert.equal(predicted.signal, null, 'the child exits normally, never on a signal');
      assert.equal(predicted.borrowError && predicted.borrowError.code, 'TEST_RESOURCE_ADMISSION_LOGICAL_EXHAUSTED',
        `OBSERVED ${JSON.stringify(predicted)}: the retained claim comes from a genuine coded exhaustion`);
      assert.equal(predicted.held, 0, 'no loan is ever reported after a failed borrow');
      assert.equal(predicted.pendingBeforeExit, 1,
        `OBSERVED ${JSON.stringify(predicted)}: the failed claim is REALLY retained before exit`);
      assert.equal(predicted.claimedCanonical, true,
        `OBSERVED ${JSON.stringify(predicted)}: and its canonical marker really exists on disk`);
      assert.ok(predicted.syncFd2 >= 1,
        `OBSERVED ${JSON.stringify(predicted)}: the exit diagnostic is attempted synchronously on fd 2`);
      assert.equal(String(predicted.exitCodeAtWrite), String(scenario.expected),
        `OBSERVED ${JSON.stringify(predicted)}: the status is already settled when the diagnostic is written`);
      assert.equal(predicted.asyncStderr, 0,
        `OBSERVED ${JSON.stringify(predicted)}: the async stderr path is never used for the exit diagnostic`);
      assert.notEqual(predicted.diagnostic, null, 'a diagnostic payload was attempted');
      assert.equal(String(predicted.diagnostic).includes('SECRET'), false,
        `OBSERVED ${JSON.stringify(predicted)}: the attempted payload never leaks the synthetic secret`);
      if (scenario.stderrMode === 'normal') {
        assert.match(String(predicted.diagnostic), /\[logical-owner\]/, 'the diagnostic carries its fixed tag');
        assert.match(String(predicted.diagnostic), /failed=1/, 'and the fixed unresolved count');
      }
      assert.equal(run.stderr.includes('SECRET'), false, 'nor does any other output echo the synthetic secret');
    } finally {
      if (run) fs.rmSync(run.dir, { recursive: true, force: true });
    }
  }
});

test('a refused requested release is recovered by the owner exit listener with a fixed secret-free diagnostic', async (t) => {
  // ONE parent registration and exactly five cells, each its own awaited subtest: the first causal
  // RED reports and the remaining cells still run instead of being skipped by the parent's throw.
  for (const scenario of [
    { name: 'fault healed before exit', initialExit: 0, stderrMode: 'normal', healBeforeExit: true, expected: 0, recovered: true },
    { name: 'persistent refusal with an otherwise-zero status', initialExit: 0, stderrMode: 'normal', healBeforeExit: false, expected: 3, recovered: false },
    { name: 'persistent refusal with an existing numeric status', initialExit: 7, stderrMode: 'normal', healBeforeExit: false, expected: 7, recovered: false },
    { name: 'persistent refusal with a refusing synchronous fd 2 write', initialExit: 0, stderrMode: 'throw', healBeforeExit: false, expected: 3, recovered: false },
    { name: 'persistent refusal with fd 2 really closed', initialExit: 0, stderrMode: 'closed', healBeforeExit: false, expected: 3, recovered: false },
  ]) {
    await t.test(`L2 owner exit: ${scenario.name}`, async () => {
      let run = null;
      try {
        run = await runLogical.runLogicalOwnerLoanExitChild(scenario);
        assert.equal(run.spawnError, null, run.stdout + run.stderr);
        const line = run.stdout.split('\n').filter((row) => row.trim().length > 0).pop();
        assert.ok(line, `the child must report its observations: ${run.stdout} ${run.stderr}`);
        const observation = JSON.parse(line);
        const predicted = { scenario: scenario.name, code: run.code, signal: run.signal, ...observation };
        assert.equal(predicted.releaseResult, false,
          `OBSERVED ${JSON.stringify(predicted)}: the requested release really was refused by the injected fault`);
        assert.equal(predicted.heldBeforeExit, 2,
          `OBSERVED ${JSON.stringify(predicted)}: two real successful loans are held before the process exits`);
        assert.equal(predicted.snapshotOk, true,
          `OBSERVED ${JSON.stringify(predicted)}: the failed-borrow recovery view stays clean`);
        assert.equal(predicted.snapshotPending, 0, `OBSERVED ${JSON.stringify(predicted)}: and empty`);
        assert.equal(predicted.guardPending, false,
          `OBSERVED ${JSON.stringify(predicted)}: a filesystem refusal is not guard uncertainty`);
        assert.equal(predicted.requestedMarkerBeforeExit, true,
          `OBSERVED ${JSON.stringify(predicted)}: the requested marker is really on disk before the exit`);
        assert.equal(predicted.siblingMarkerBeforeExit, true,
          `OBSERVED ${JSON.stringify(predicted)}: and so is the untouched sibling`);
        assert.equal(predicted.siblingSlot, 1,
          `OBSERVED ${JSON.stringify(predicted)}: the untouched sibling is the second real loan`);
        assert.equal(predicted.code, scenario.expected, `OBSERVED ${JSON.stringify(predicted)}`);
        assert.equal(predicted.signal, null, 'the child exits natively, never on a signal');
        assert.equal(predicted.closeFd2Failed, false,
          `OBSERVED ${JSON.stringify(predicted)}: the genuine fd-2 close really succeeded in the closed cell`);
        if (scenario.recovered) {
          assert.equal(predicted.heldAfterOwnerListener, 1,
            `OBSERVED ${JSON.stringify(predicted)}: the owner exit listener released the requested loan, and the untouched sibling stays held`);
          assert.equal(predicted.requestedMarkerAfter, false,
            `OBSERVED ${JSON.stringify(predicted)}: the requested marker is really gone after the owner listener ran`);
          assert.equal(predicted.siblingMarkerAfter, true,
            `OBSERVED ${JSON.stringify(predicted)}: while the untouched sibling marker is retained`);
          assert.equal(predicted.syncFd2, 0,
            `OBSERVED ${JSON.stringify(predicted)}: nothing is unresolved, so no TAGGED owner diagnostic is written to fd 2`);
          assert.equal(predicted.diagnostic, null, 'and no infrastructure diagnostic payload is captured');
        } else {
          assert.equal(predicted.heldAfterOwnerListener, 2,
            `OBSERVED ${JSON.stringify(predicted)}: the persistent refusal retains both loans`);
          assert.equal(predicted.requestedMarkerAfter, true,
            `OBSERVED ${JSON.stringify(predicted)}: the requested marker is retained`);
          assert.equal(predicted.siblingMarkerAfter, true,
            `OBSERVED ${JSON.stringify(predicted)}: and the untouched sibling is never touched`);
          assert.ok(predicted.syncFd2 >= 1,
            `OBSERVED ${JSON.stringify(predicted)}: an unresolved requested loan attempts its TAGGED diagnostic synchronously on fd 2`);
          assert.equal(String(predicted.exitCodeAtWrite), String(scenario.expected),
            `OBSERVED ${JSON.stringify(predicted)}: the exit status is already settled when the diagnostic is attempted`);
          assert.notEqual(predicted.diagnostic, null,
            `OBSERVED ${JSON.stringify(predicted)}: a TAGGED diagnostic payload was attempted`);
          assert.match(String(predicted.diagnostic), /^\[logical-owner\]/,
            'the captured payload opens with the one fixed owner tag, so a wrong or missing tag cannot pass');
          assert.match(String(predicted.diagnostic), /releaseRequested=1/,
            'and the fixed requested-unfinished successful-loan count');
          assert.match(String(predicted.diagnostic), /failed=0/,
            'and the fixed failed-borrow count, which stays zero');
        }
        assert.equal(predicted.asyncStderrTagged, 0,
          `OBSERVED ${JSON.stringify(predicted)}: no exit diagnostic is ever routed through the async stderr path`);
        assert.equal(String(predicted.diagnostic).includes('SECRET'), false, 'the diagnostic never leaks the synthetic secret');
        assert.equal(run.stdout.includes('SECRET'), false, 'nor does the child stdout');
        assert.equal(run.stderr.includes('SECRET'), false, 'nor does the child stderr');
      } finally {
        // The child's private world is removed only after its real close was joined above.
        if (run) fs.rmSync(run.dir, { recursive: true, force: true });
      }
    });
  }
});

// ---------------------------------------------------------------------------
// The scheduler's ONE existing process exit backstop must also
// cover its separate failed-RELEASE collection -- a successful handoff whose REQUESTED
// release did not succeed. On today's source an explicit `false` returns the negative
// receipt while a THROW escapes the public release call outright, and neither case leaves a
// retained successful-release owner or any exit listener. The child below builds a REAL
// scheduler over a private injected in-memory broker (never a real HostSlotBroker), lets
// node exit NATURALLY (never `process.emit('exit')`, never a synthetic event in this test
// process) and reports what the production listener did before its own exit observer runs.
// No app DB, account state, host port, native module or primary job is involved: the only
// real things here are a real child process and its real exit.
// ---------------------------------------------------------------------------


// The two fixed production diagnostics. The failed-release tag is the NEW one; the
// failed-admission tag keeps its exact shape.



test('a handed-off failed release is retried once at real exit and an untouched sibling keeps its claim', async (t) => {
  const run = await runLogical.runSchedulerReleaseExitChild(t, { releaseFault: 'refuse', healBeforeExit: true, initialExit: 0 });
  const o = runLogical.requireReleaseExitObservation(run);
  const observed = { scenario: 'release healed before exit', code: run.code, signal: run.signal, ...o };
  assert.equal(o.firstReleaseThrew, false,
    `OBSERVED ${JSON.stringify(observed)}: the public release call must not throw on the retained-release contract`);
  assert.deepEqual(o.outcomesBeforeRelease, { handed: 'resolved', sibling: 'resolved', admission: 'skipped', queued: 'pending' },
    `OBSERVED ${JSON.stringify(observed)}: the intended handoffs really completed (and the queued request really waited) before the release was observed`);
  assert.deepEqual(o.firstReceipt, { ok: false, retryable: true, leaseId: 'lease-1' },
    `OBSERVED ${JSON.stringify(observed)}: the requested release really was refused by the injected fault`);
  assert.equal(o.listenerCountDuringFirstRelease, o.baselineExitListeners + 1,
    `OBSERVED ${JSON.stringify(observed)}: the production backstop is registered BEFORE the first raw cleanup call`);
  assert.deepEqual(o.failedReleasesAfterRequest, [{ leaseId: 'lease-1', attempts: 1, lastOutcome: 'refused' }],
    `OBSERVED ${JSON.stringify(observed)}: the unresolved requested release is retained in its own pending column`);
  assert.equal(o.listenersBeforeObserver, o.baselineExitListeners + 1,
    `OBSERVED ${JSON.stringify(observed)}: exactly one production-owned exit listener exists for it`);
  assert.equal(run.signal, null, 'the child exits natively, never on a signal');
  assert.equal(run.code, 0, `OBSERVED ${JSON.stringify(observed)}: a fully reconciled release keeps the ordinary zero exit`);
  assert.deepEqual(o.heldAtExit, [false, true],
    `OBSERVED ${JSON.stringify(observed)}: the exit pass freed the SAME handed-off claim and left the untouched sibling held`);
  assert.deepEqual(o.releaseCalls, [2, 0],
    `OBSERVED ${JSON.stringify(observed)}: one refusal plus exactly one exit-pass release, and the untouched sibling is never released`);
  assert.equal(o.acquireCalls, 2,
    `OBSERVED ${JSON.stringify(observed)}: the exit pass acquires no replacement claim, even though healing freed capacity`);
  assert.equal(o.queuedStarted, false, `OBSERVED ${JSON.stringify(observed)}: the exit pass drains no queue`);
  assert.equal(o.queuedCount, 1, `OBSERVED ${JSON.stringify(observed)}: the queued request is still waiting`);
  assert.equal(o.activeCount, 1, `OBSERVED ${JSON.stringify(observed)}: only the untouched sibling keeps a record`);
  assert.equal(o.failedReleases, null, `OBSERVED ${JSON.stringify(observed)}: nothing is pending once the exit pass reconciled it`);
  assert.equal(o.syncFd2, 0, `OBSERVED ${JSON.stringify(observed)}: nothing is unresolved, so no tagged diagnostic is written`);
  assert.equal(`${run.stdout}${run.stderr}`.includes(CLEANUP_SECRET_SENTINEL), false, 'the synthetic secret never reaches the child output');
});

test('a persistent failed release turns an otherwise-zero exit into 3, preserves a nonzero one and reports only its own tag', async (t) => {
  for (const scenario of [
    { name: 'refusal with an otherwise-zero status', releaseFault: 'refuse', initialExit: 0, expected: 3, lastOutcome: 'refused' },
    { name: 'throw with an otherwise-zero status', releaseFault: 'throw', initialExit: 0, expected: 3, lastOutcome: 'threw' },
    { name: 'refusal with an existing numeric status', releaseFault: 'refuse', initialExit: 7, expected: 7, lastOutcome: 'refused' },
    { name: 'refusal with a refusing synchronous fd 2 write', releaseFault: 'refuse', initialExit: 0, stderrMode: 'throw', expected: 3, lastOutcome: 'refused' },
    { name: 'refusal with fd 2 really closed', releaseFault: 'refuse', initialExit: 0, stderrMode: 'closed', expected: 3, lastOutcome: 'refused' },
  ]) {
    await t.test(`L2 scheduler exit: ${scenario.name}`, async (st) => {
      const run = await runLogical.runSchedulerReleaseExitChild(st, scenario);
      const o = runLogical.requireReleaseExitObservation(run);
      const observed = { scenario: scenario.name, code: run.code, signal: run.signal, ...o };
      assert.equal(o.firstReleaseThrew, false,
        `OBSERVED ${JSON.stringify(observed)}: the public release call must not throw on the retained-release contract`);
      assert.deepEqual(o.outcomesBeforeRelease, { handed: 'resolved', sibling: 'resolved', admission: 'skipped', queued: 'pending' },
        `OBSERVED ${JSON.stringify(observed)}: the intended handoffs really completed (and the queued request really waited) before the release was observed`);
      assert.deepEqual(o.firstReceipt, { ok: false, retryable: true, leaseId: 'lease-1' },
        `OBSERVED ${JSON.stringify(observed)}: the requested release really failed`);
      assert.equal(o.listenersBeforeObserver, o.baselineExitListeners + 1,
        `OBSERVED ${JSON.stringify(observed)}: exactly one production-owned exit listener exists while the release is unresolved`);
      assert.equal(run.signal, null, 'the child exits natively, never on a signal');
      assert.equal(run.code, scenario.expected, `OBSERVED ${JSON.stringify(observed)}: the promised exit status`);
      assert.deepEqual(o.heldAtExit, [true, true],
        `OBSERVED ${JSON.stringify(observed)}: the failed release keeps its claim and the untouched sibling keeps its own`);
      assert.deepEqual(o.releaseCalls, [2, 0],
        `OBSERVED ${JSON.stringify(observed)}: the exit pass attempts the SAME claim exactly once and never the sibling`);
      assert.equal(o.acquireCalls, 2, `OBSERVED ${JSON.stringify(observed)}: no replacement claim is acquired at exit`);
      assert.equal(o.queuedStarted, false, `OBSERVED ${JSON.stringify(observed)}: the exit pass drains no queue`);
      assert.equal(o.queuedCount, 1, `OBSERVED ${JSON.stringify(observed)}: the queued request is still waiting`);
      assert.equal(o.activeCount, 2, `OBSERVED ${JSON.stringify(observed)}: both remaining claims stay accounted`);
      assert.equal(o.closeFd2Failed, false, `OBSERVED ${JSON.stringify(observed)}: the genuine fd-2 close really succeeded in the closed cell`);
      assert.deepEqual(o.failedReleases, [{ leaseId: 'lease-1', attempts: 2, lastOutcome: scenario.lastOutcome }],
        `OBSERVED ${JSON.stringify(observed)}: the entry survives the one bounded exit pass, with its real attempt count`);
      assert.ok(o.syncFd2 >= 1,
        `OBSERVED ${JSON.stringify(observed)}: an unresolved release attempts its TAGGED diagnostic synchronously on fd 2`);
      assert.equal(o.exitCodeAtWrite, String(scenario.expected),
        `OBSERVED ${JSON.stringify(observed)}: the exit status is already settled when the diagnostic is attempted`);
      assert.match(String(o.diagnostic), /^\[failed-release\]/,
        'the captured payload opens with the one fixed release tag, so a wrong or missing tag cannot pass');
      assert.match(String(o.diagnostic), /\bcount\s*[:=]?\s*1\b/, 'and carries the pending release count');
      assert.match(String(o.diagnostic), /lease-1/, 'and the locally generated lease id');
      assert.equal(o.tagged.filter((line) => line.startsWith(ADMISSION_EXIT_TAG)).length, 0,
        'a failed release is never reported as a failed admission');
      assert.equal(`${run.stdout}${run.stderr}`.includes(CLEANUP_SECRET_SENTINEL), false,
        `OBSERVED ${JSON.stringify(observed)}: neither the diagnostic nor any child output may leak the cleanup value`);
    });
  }
});

test('mixed failed-admission and failed-release debt shares one listener, attempts both at exit and drains nothing', async (t) => {
  // THREE awaited subtests over one shared scaffold: exactly one collection heals, or neither
  // does. The middle cell is the dangerous ordering -- an ADMISSION-only recovery must leave
  // the still-pending failed release, its pending column, its shared listener and its own
  // diagnostic intact. Each subtest spawns its own real child, so the first causal RED cannot
  // skip the remaining cells.
  for (const scenario of [
    {
      name: 'the release heals while the admission persists',
      releaseFault: 'refuse', admissionFault: true, healBeforeExit: true,
      heldAtExit: [false, true, true], activeCount: 2, heldPortsCount: 2,
      failedReleases: null, failedAdmissions: [{ leaseId: 'lease-3', attempts: 2, lastOutcome: 'refused' }],
      releaseLines: 0, admissionLines: 1,
    },
    {
      name: 'the admission heals while the release persists',
      releaseFault: 'refuse', admissionFault: true, healAdmissionBeforeExit: true,
      heldAtExit: [true, true, false], activeCount: 2, heldPortsCount: 2,
      failedReleases: [{ leaseId: 'lease-1', attempts: 2, lastOutcome: 'refused' }], failedAdmissions: null,
      releaseLines: 1, admissionLines: 0,
    },
    {
      name: 'both categories persist',
      releaseFault: 'refuse', admissionFault: true,
      heldAtExit: [true, true, true], activeCount: 3, heldPortsCount: 3,
      failedReleases: [{ leaseId: 'lease-1', attempts: 2, lastOutcome: 'refused' }],
      failedAdmissions: [{ leaseId: 'lease-3', attempts: 2, lastOutcome: 'refused' }],
      releaseLines: 1, admissionLines: 1,
    },
  ]) {
    await t.test(`L2 scheduler exit: mixed debt, ${scenario.name}`, async (st) => {
      const run = await runLogical.runSchedulerReleaseExitChild(st, scenario);
      const o = runLogical.requireReleaseExitObservation(run);
      const observed = { scenario: scenario.name, code: run.code, signal: run.signal, ...o };
      // The release call itself, the intended handoffs, and both pending columns.
      assert.equal(o.firstReleaseThrew, false,
        `OBSERVED ${JSON.stringify(observed)}: the public release call must not throw on the retained-release contract`);
      assert.deepEqual(o.outcomesBeforeRelease, { handed: 'resolved', sibling: 'resolved', admission: 'rejected-original', queued: 'pending' },
        `OBSERVED ${JSON.stringify(observed)}: the handed-off loan resolved, the faulted admission kept its ORIGINAL error and the queued request waited`);
      assert.deepEqual(o.firstReceipt, { ok: false, retryable: true, leaseId: 'lease-1' },
        `OBSERVED ${JSON.stringify(observed)}: the requested release really failed`);
      assert.deepEqual(o.failedReleasesAfterRequest, [{ leaseId: 'lease-1', attempts: 1, lastOutcome: 'refused' }],
        `OBSERVED ${JSON.stringify(observed)}: the handed-off loan's release failure is retained in its own column`);
      assert.deepEqual(o.failedAdmissionsAfterRequest, [{ leaseId: 'lease-3', attempts: 1, lastOutcome: 'refused' }],
        `OBSERVED ${JSON.stringify(observed)}: and the post-grant admission failure in its existing one`);
      // ONE shared listener, installed before the first raw cleanup call of either category.
      assert.equal(o.listenersBeforeObserver, o.baselineExitListeners + 1,
        `OBSERVED ${JSON.stringify(observed)}: both collections share exactly ONE production exit listener, never one each`);
      assert.equal(o.listenerCountDuringFirstRelease, o.baselineExitListeners + 1,
        `OBSERVED ${JSON.stringify(observed)}: and it is installed before the first raw cleanup call of EITHER collection`);
      // The exit pass attempts BOTH categories exactly once each, drains nothing and stops
      // before any replacement claim.
      assert.equal(run.signal, null, 'the child exits natively, never on a signal');
      assert.equal(run.code, 3, `OBSERVED ${JSON.stringify(observed)}: otherwise-zero becomes the infrastructure code 3`);
      assert.deepEqual(o.releaseCalls, [2, 0, 2],
        `OBSERVED ${JSON.stringify(observed)}: both categories are attempted at exit, and no claim is released twice`);
      assert.equal(o.acquireCalls, 3, `OBSERVED ${JSON.stringify(observed)}: the exit pass acquires no replacement claim`);
      assert.equal(o.queuedStarted, false, `OBSERVED ${JSON.stringify(observed)}: the queued request is never admitted at exit`);
      assert.equal(o.queuedCount, 1, `OBSERVED ${JSON.stringify(observed)}: it is still waiting afterwards`);
      assert.equal(o.heldAtExit[1], true, `OBSERVED ${JSON.stringify(observed)}: the untouched sibling keeps its claim`);
      assert.deepEqual(o.heldAtExit, scenario.heldAtExit, `OBSERVED ${JSON.stringify(observed)}: only the healed category is freed`);
      assert.equal(o.activeCount, scenario.activeCount, `OBSERVED ${JSON.stringify(observed)}: the remaining claims stay accounted`);
      assert.equal(o.heldPortsCount, scenario.heldPortsCount, `OBSERVED ${JSON.stringify(observed)}: and keep their ports`);
      assert.deepEqual(o.failedReleases, scenario.failedReleases, `OBSERVED ${JSON.stringify(observed)}: the release column reflects only remaining debt`);
      assert.deepEqual(o.failedAdmissions, scenario.failedAdmissions, `OBSERVED ${JSON.stringify(observed)}: and so does the admission column`);
      // Diagnostics exist only for remaining debt, name only their own ids, and are written
      // after the status is settled.
      const releaseLines = o.tagged.filter((line) => line.startsWith(RELEASE_EXIT_TAG));
      const admissionLines = o.tagged.filter((line) => line.startsWith(ADMISSION_EXIT_TAG));
      assert.equal(releaseLines.length, scenario.releaseLines, `OBSERVED ${JSON.stringify(observed)}: one fixed release diagnostic per remaining release debt`);
      assert.equal(admissionLines.length, scenario.admissionLines, `OBSERVED ${JSON.stringify(observed)}: one fixed admission diagnostic per remaining admission debt`);
      assert.equal(o.syncFd2, scenario.releaseLines + scenario.admissionLines, `OBSERVED ${JSON.stringify(observed)}: nothing else is written to fd 2`);
      if (scenario.releaseLines === 1) {
        assert.match(releaseLines[0], /\bcount\s*[:=]?\s*1\b/);
        assert.match(releaseLines[0], /lease-1/);
        assert.equal(releaseLines[0].includes('lease-3'), false, 'the release diagnostic names only its own debt');
      }
      if (scenario.admissionLines === 1) {
        assert.match(admissionLines[0], /lease-3/);
        assert.equal(admissionLines[0].includes('lease-1'), false, 'the admission diagnostic names only its own debt');
      }
      assert.equal(o.exitCodeAtWrite, '3', 'the status is settled before the first diagnostic is attempted');
      assert.equal(`${run.stdout}${run.stderr}`.includes(CLEANUP_SECRET_SENTINEL), false, 'the synthetic secret never reaches the child output');
    });
  }
});

// ---------------------------------------------------------------------------
// Exit-side reentry: the production exit callback reconciles with
// drain:false, but that is NOT transitive -- the first claim's raw release, running inside that
// callback, can call the PUBLIC batch recovery API, whose own nested progress drains and admits
// queued work. The child lets node exit NATURALLY while the queued promise is still pending (an
// unresolved promise does not keep the loop alive) and its own exit witness -- registered AFTER
// the scheduler's backstop -- reports the state that production callback left behind. No timers,
// no ps, no fake close, no synthetic exit event and no new native file.
// ---------------------------------------------------------------------------
