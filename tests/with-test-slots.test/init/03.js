'use strict';
const S = require('../state');
const assertLogical = require('../parts/01-assert-logical');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');



// L2-A: "exactly what the caller asked to release", not "every held loan". A requested
// release that a real filesystem refusal could not complete keeps the loan (and exactly one
// temporary exit listener) while an UNTOUCHED successful sibling stays held; completing the
// SAME handle removes the listener without finalizing that sibling.
S.test('L2 owner: a refused requested release keeps exactly one exit listener until the same handle completes and never finalizes the untouched sibling', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
  const kill = () => {};
  const owner = { pid: 300, ppid: 100 };
  const baseline = process.listenerCount('exit');
  const preExisting = new Set(process.listeners('exit'));
  // Case-scope on purpose: `finally` disarms the SAME object by identity and owns every
  // returned handle, so a RED assertion can never leave a live exit listener behind.
  const fault = { armed: true, path: null, code: 'EACCES' };
  let broker = null;
  let requested = null;
  let sibling = null;
  let requestedMarker = null;
  let siblingMarker = null;
  let siblingBytes = null;
  try {
    const descriptor = { ...assertLogical.nestedDescriptor(tmpRoot, [0, 1]), version: S.VERSION };
    const poolDir = path.dirname(S.markerPath(descriptor.dir, descriptor.root.issuer, 0));
    requestedMarker = S.markerPath(descriptor.dir, descriptor.root.issuer, 0);
    siblingMarker = S.markerPath(descriptor.dir, descriptor.root.issuer, 1);
    fault.path = requestedMarker;
    const { shim, calls } = assertLogical.claimCountingFs(poolDir, fault);
    broker = new S.DelegatedSlotBroker({ descriptor, owner, fsImpl: shim, kill, parentOf, mutationGuardFactory: S.pureMutationGuardFactory });
    requested = broker.borrowUpTo({ max: 1 });
    sibling = broker.borrowUpTo({ max: 1 });
    assert.deepEqual(requested.slots, [0], 'the first real loan takes the first free canonical slot');
    assert.deepEqual(sibling.slots, [1], 'the second real loan takes the next free canonical slot');
    assert.equal(broker.held(), 2, 'two real successful loans are held before any release is requested');
    siblingBytes = fs.readFileSync(path.join(siblingMarker, 'owner.json'), 'utf8');

    // Only the FIRST loan's own canonical removal is refused, and the guard is healthy:
    // nothing here is a failed borrow.
    const refused = requested.release();
    const observed = {
      refused,
      refusals: calls.refusals,
      listeners: process.listenerCount('exit') - baseline,
      held: broker.held(),
      recovery: assertLogical.recoveryView(broker.snapshotRecovery()),
      requestedPresent: fs.existsSync(requestedMarker),
    };
    assert.equal(observed.refused, false, `a refused canonical removal is never a completed release; source-predicted state ${JSON.stringify(observed)}`);
    assert.ok(observed.refusals >= 1, `the injected refusal really reached the requested loan's own canonical removal; source-predicted state ${JSON.stringify(observed)}`);
    assert.equal(observed.listeners, 1,
      `exactly one temporary exit listener while a requested successful loan is unfinished; source-predicted state ${JSON.stringify(observed)}`);
    assert.equal(observed.held, 2, 'a refused release never finalizes either loan');
    assert.deepEqual(observed.recovery, { ok: true, pending: 0, guardPending: false },
      'a filesystem refusal is not a failed borrow: the failed-borrow recovery view stays clean and empty');
    assert.equal(observed.requestedPresent, true, 'the refused marker is retained');

    // Repeated observers and failed-borrow retries neither accumulate listeners nor release a loan.
    broker.snapshotRecovery();
    broker.retryFailedBorrows();
    broker.snapshotRecovery();
    const repeated = {
      listeners: process.listenerCount('exit') - baseline,
      held: broker.held(),
      removals: calls.removals,
      recovery: assertLogical.recoveryView(broker.snapshotRecovery()),
    };
    assert.equal(repeated.listeners, 1, `repeated observers never accumulate listeners; source-predicted state ${JSON.stringify(repeated)}`);
    assert.equal(repeated.held, 2, `failed-only retries never release a successful loan; source-predicted state ${JSON.stringify(repeated)}`);
    assert.equal(repeated.removals, 0, `a refused removal is never counted as a removal; source-predicted state ${JSON.stringify(repeated)}`);
    assert.deepEqual(repeated.recovery, { ok: true, pending: 0, guardPending: false }, 'and the failed-borrow view is still clean and empty');
    const refusedClose = broker.close();
    assert.deepEqual({ ok: refusedClose.ok, reason: refusedClose.reason },
      { ok: false, reason: 'active-loans' }, 'close still refuses while the requested loan and its sibling are live');
    assert.equal(process.listenerCount('exit') - baseline, 1, 'and a refused close neither adds nor drops the listener');

    // Heal the world: the SAME request completes exactly once.
    fault.armed = false;
    assert.equal(requested.release(), true, 'the same handle completes once its own removal is possible');
    const completed = {
      listeners: process.listenerCount('exit') - baseline,
      held: broker.held(),
      removals: calls.removals,
      requestedPresent: fs.existsSync(requestedMarker),
      siblingUntouched: fs.readFileSync(path.join(siblingMarker, 'owner.json'), 'utf8') === siblingBytes,
      completedAgain: requested.release(),
    };
    assert.equal(completed.listeners, 0,
      `completing the requested loan removes the listener although the untouched sibling is still held; source-predicted state ${JSON.stringify(completed)}`);
    assert.equal(completed.held, 1, `the untouched sibling stays held; source-predicted state ${JSON.stringify(completed)}`);
    assert.equal(completed.removals, 1, `the canonical marker is removed exactly once; source-predicted state ${JSON.stringify(completed)}`);
    assert.equal(completed.requestedPresent, false, 'the released loan no longer occupies its canonical path');
    assert.equal(completed.siblingUntouched, true, 'the untouched sibling stamp is byte-identical');
    assert.equal(completed.completedAgain, true, 'a completed release stays complete');
    assert.equal(process.listenerCount('exit') - baseline, 0, 'and repeating it installs nothing');

    // The NORMAL path proves the cleanup itself: the untouched sibling releases on request, the
    // owner closes cleanly, and no temporary listener survives -- asserted BEFORE any fallback.
    assert.equal(sibling.release(), true, 'the untouched sibling releases on demand');
    const closed = broker.close();
    assert.deepEqual({ ok: closed.ok, reason: closed.reason }, { ok: true, reason: null },
      'a clean owner closes once the requested loan completed and the sibling was released');
    assert.equal(process.listenerCount('exit') - baseline, 0,
      'the completed normal path leaves exactly zero temporary exit listeners');
    requested = null;
    sibling = null;
  } finally {
    // Fallback cleanup only (reached when a RED assertion threw): heal the fault, release whatever
    // the case still owns, and drop any listener THIS fixture added. A count taken after this loop
    // is not evidence of production cleanup -- that is asserted on the normal path above.
    fault.armed = false;
    try { requested?.release(); } catch { /* private-world cleanup only */ }
    try { sibling?.release(); } catch { /* private-world cleanup only */ }
    try { broker?.close(); } catch { /* private-world cleanup only */ }
    for (const listener of process.listeners('exit')) if (!preExisting.has(listener)) process.removeListener('exit', listener);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// L2-A: the EXACT listener the owner installed for a refused requested release performs ONE
// bounded recovery of that loan once the world heals. The callback is taken from the listener
// set difference and invoked directly -- never a synthetic `process.emit('exit')`, which would
// run every unrelated listener in this process.
S.test('L2 owner: the exact installed exit listener recovers the requested loan once and leaves the untouched sibling alone', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
  const kill = () => {};
  const owner = { pid: 300, ppid: 100 };
  const baseline = process.listenerCount('exit');
  const preExisting = new Set(process.listeners('exit'));
  const savedExitCode = process.exitCode;
  const fault = { armed: true, path: null, code: 'EACCES' };
  let broker = null;
  let requested = null;
  let sibling = null;
  let requestedMarker = null;
  let siblingMarker = null;
  let siblingBytes = null;
  try {
    const descriptor = { ...assertLogical.nestedDescriptor(tmpRoot, [0, 1]), version: S.VERSION };
    const poolDir = path.dirname(S.markerPath(descriptor.dir, descriptor.root.issuer, 0));
    requestedMarker = S.markerPath(descriptor.dir, descriptor.root.issuer, 0);
    siblingMarker = S.markerPath(descriptor.dir, descriptor.root.issuer, 1);
    fault.path = requestedMarker;
    const { shim, calls } = assertLogical.claimCountingFs(poolDir, fault);
    broker = new S.DelegatedSlotBroker({ descriptor, owner, fsImpl: shim, kill, parentOf, mutationGuardFactory: S.pureMutationGuardFactory });
    requested = broker.borrowUpTo({ max: 1 });
    sibling = broker.borrowUpTo({ max: 1 });
    siblingBytes = fs.readFileSync(path.join(siblingMarker, 'owner.json'), 'utf8');
    const refused = requested.release();
    const installed = process.listeners('exit').filter((listener) => !preExisting.has(listener));
    const installedView = { refused, refusals: calls.refusals, installed: installed.length, held: broker.held() };
    assert.equal(installedView.refused, false, `the requested release really was refused; source-predicted state ${JSON.stringify(installedView)}`);
    assert.ok(installedView.refusals >= 1, `the injected refusal really reached the requested loan's own canonical removal; source-predicted state ${JSON.stringify(installedView)}`);
    assert.equal(installed.length, 1,
      `exactly one listener is installed by the refused requested release; source-predicted state ${JSON.stringify(installedView)}`);
    assert.equal(installedView.held, 2, 'both real loans are still held');
    assert.equal(siblingBytes.length > 0, true, 'the untouched sibling really has its own stamp on disk');

    // ONE bounded recovery: the exact callback, called directly, after the fault heals.
    fault.armed = false;
    installed[0]();
    const recovered = {
      listeners: process.listenerCount('exit') - baseline,
      held: broker.held(),
      removals: calls.removals,
      requestedPresent: fs.existsSync(requestedMarker),
      siblingUntouched: fs.readFileSync(path.join(siblingMarker, 'owner.json'), 'utf8') === siblingBytes,
      exitCode: process.exitCode,
    };
    assert.equal(recovered.listeners, 0, `the one bounded pass removes the listener it owned; source-predicted state ${JSON.stringify(recovered)}`);
    assert.equal(recovered.held, 1, `the requested loan really released; the untouched sibling stays held; source-predicted state ${JSON.stringify(recovered)}`);
    assert.equal(recovered.removals, 1, `the requested loan's own marker is removed exactly once, never twice; source-predicted state ${JSON.stringify(recovered)}`);
    assert.equal(recovered.requestedPresent, false, 'and it is really gone from its canonical path');
    assert.equal(recovered.siblingUntouched, true, 'the untouched sibling stamp is byte-identical: the pass never touched it');
    assert.equal(recovered.exitCode, savedExitCode, 'a fully recovered pass settles no infrastructure status');

    // The SAME public handle stays idempotent after the pass, and removes nothing again.
    assert.equal(requested.release(), true, 'the completed handle still reports complete');
    assert.equal(calls.removals, 1, 'and removes nothing a second time');
    assert.equal(process.listenerCount('exit') - baseline, 0, 'no listener is reinstalled');

    // The NORMAL path proves the cleanup itself: the untouched sibling releases on request, the
    // owner closes cleanly, and no temporary listener survives -- asserted BEFORE any fallback.
    assert.equal(sibling.release(), true, 'the untouched sibling releases on demand');
    const closed = broker.close();
    assert.deepEqual({ ok: closed.ok, reason: closed.reason }, { ok: true, reason: null },
      'a clean owner closes once the requested loan completed and the sibling was released');
    assert.equal(process.listenerCount('exit') - baseline, 0,
      'the completed normal path leaves exactly zero temporary exit listeners');
    requested = null;
    sibling = null;
  } finally {
    // Fallback cleanup only (reached when a RED assertion threw): heal the fault, release whatever
    // the case still owns, restore the caller's exit status and drop any listener THIS fixture
    // added. That post-removal count is not evidence of production cleanup -- the normal path above
    // is where the production cleanup is asserted.
    process.exitCode = savedExitCode;
    fault.armed = false;
    try { requested?.release(); } catch { /* private-world cleanup only */ }
    try { sibling?.release(); } catch { /* private-world cleanup only */ }
    try { broker?.close(); } catch { /* private-world cleanup only */ }
    for (const listener of process.listeners('exit')) if (!preExisting.has(listener)) process.removeListener('exit', listener);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// L2-A: a requested release whose own canonical marker is UNREADABLE, or belongs to a FOREIGN
// stamp, is retained across every recovery attempt -- no foreign deletion, no double removal --
// and a REAL synchronous reentrancy (a nested release attempted from inside the outer release's
// own guarded callback, while the same handle is busy) is refused without any filesystem work.
// Once the world proves this owner's own stamp again, the ONE installed listener completes the
// loan exactly once.
S.test('L2 owner: an unreadable or foreign canonical marker survives the requested-release recovery and is never double-removed', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100], [400, 100]]);
  const kill = () => {};
  const owner = { pid: 300, ppid: 100 };
  const foreign = { pid: 400, ppid: 100 };
  const baseline = process.listenerCount('exit');
  const preExisting = new Set(process.listeners('exit'));
  const savedExitCode = process.exitCode;
  const faults = { read: false, readCode: 'EACCES' };
  const calls = { removals: 0, ownerFileReads: 0 };
  // ONE nested release attempt, fired from INSIDE the outer release's own guarded marker-read
  // callback while the SAME handle is busy. The fixture flag rations it to exactly one call, so
  // this is a real synchronous reentrancy witness, never a loop.
  const reentrancy = { armed: true, calls: 0, nested: null, listenersBeforeNested: null, listenersAfterNested: null };
  let broker = null;
  let requested = null;
  let sibling = null;
  let requestedMarker = null;
  let siblingMarker = null;
  let ownStamp = null;
  try {
    const descriptor = { ...assertLogical.nestedDescriptor(tmpRoot, [0, 1]), version: S.VERSION };
    requestedMarker = S.markerPath(descriptor.dir, descriptor.root.issuer, 0);
    siblingMarker = S.markerPath(descriptor.dir, descriptor.root.issuer, 1);
    const ownerFile = path.join(requestedMarker, 'owner.json');
    const shim = {
      ...fs,
      readFileSync(target, ...args) {
        if (String(target) === ownerFile) {
          calls.ownerFileReads += 1;
          if (faults.read) {
            if (reentrancy.armed) {
              reentrancy.armed = false;
              reentrancy.calls += 1;
              // The REAL witness that this nested attempt happens inside the outer release's own
              // guarded callback: the pure guard reports its callback active right now.
              reentrancy.guardActive = guards[0].snapshot().active;
              // Captured IMMEDIATELY around the nested call, inside the read itself: the
              // requested-loan listener is already installed before this fallible cleanup step.
              reentrancy.listenersBeforeNested = process.listenerCount('exit') - baseline;
              reentrancy.nested = requested.release();
              reentrancy.listenersAfterNested = process.listenerCount('exit') - baseline;
            }
            throw assertLogical.errnoError(faults.readCode, 'injected marker owner read failure');
          }
        }
        return fs.readFileSync(target, ...args);
      },
      // Counts only SUCCESSFUL removals of this loan's own canonical marker: the proof that a
      // retained marker is never removed, and that a recovery removes it exactly once.
      rmSync(target, ...args) {
        const result = fs.rmSync(target, ...args);
        if (String(target) === requestedMarker) calls.removals += 1;
        return result;
      },
    };
    const guards = [];
    const mutationGuardFactory = ({ poolDir }) => {
      const guard = S.createPureLogicalMutationGuard({ poolDir });
      guards.push(guard);
      return guard;
    };
    broker = new S.DelegatedSlotBroker({ descriptor, owner, fsImpl: shim, kill, parentOf, mutationGuardFactory });
    requested = broker.borrowUpTo({ max: 1 });
    sibling = broker.borrowUpTo({ max: 1 });
    ownStamp = fs.readFileSync(ownerFile, 'utf8');
    const siblingBytes = fs.readFileSync(path.join(siblingMarker, 'owner.json'), 'utf8');
    const listenerDelta = () => process.listenerCount('exit') - baseline;
    const listenersBeforeRequestedRelease = listenerDelta();

    // (1) UNREADABLE + REENTRANT: this very loan's own stamp cannot be read back, and that same
    // read callback makes exactly one nested release attempt on the busy handle.
    assert.equal(listenersBeforeRequestedRelease, 0,
      'no temporary exit listener exists before the caller requests this release');
    // Delta controls, captured explicitly rather than inferred from global totals: earlier admission
    // and sibling-occupancy reads must not be counted as this release's own work.
    const readsBeforeRequestedRelease = calls.ownerFileReads;
    faults.read = true;
    const unreadable = requested.release();
    const unreadableView = {
      unreadable,
      bytes: fs.readFileSync(ownerFile, 'utf8') === ownStamp,
      removals: calls.removals,
      ownerFileReads: calls.ownerFileReads - readsBeforeRequestedRelease,
      listeners: listenerDelta(),
      held: broker.held(),
      recovery: assertLogical.recoveryView(broker.snapshotRecovery()),
    };
    assert.equal(unreadableView.unreadable, false, `an unreadable own stamp is never reported released; source-predicted state ${JSON.stringify(unreadableView)}`);
    assert.equal(unreadableView.bytes, true, 'the unreadable marker is retained byte for byte');
    assert.equal(unreadableView.removals, 0, 'nothing was removed while the stamp could not be read');
    assert.equal(unreadableView.listeners, 1, `the requested-but-unfinished loan keeps exactly one exit listener; source-predicted state ${JSON.stringify(unreadableView)}`);
    assert.equal(unreadableView.held, 2, 'no loan is dropped by an unprovable release');
    assert.deepEqual(unreadableView.recovery, { ok: true, pending: 0, guardPending: false }, 'an unreadable own marker is not a failed borrow');
    assert.equal(unreadableView.ownerFileReads, 1,
      `the requested release added exactly one stamp read (before ${readsBeforeRequestedRelease}, after ${calls.ownerFileReads}), so the nested attempt did no filesystem work of its own; source-predicted state ${JSON.stringify(unreadableView)}`);
    assert.equal(reentrancy.armed, false, 'the reentrancy witness really fired: its fixture flag is spent');
    assert.equal(reentrancy.calls, 1, 'the nested release attempt happened exactly once, never in a loop');
    assert.equal(reentrancy.guardActive, true, "the nested attempt really ran inside the outer release's own guarded callback");
    assert.equal(reentrancy.listenersBeforeNested, 1,
      `the requested-loan exit listener is already installed before the fallible marker cleanup; source-predicted state ${JSON.stringify(reentrancy)}`);
    assert.equal(reentrancy.listenersAfterNested, reentrancy.listenersBeforeNested,
      `the nested call neither adds nor drops a listener; source-predicted state ${JSON.stringify(reentrancy)}`);
    assert.equal(reentrancy.nested, false, 'a nested release on the SAME busy handle is refused, not completed');

    // Repeated public release + observer calls: no accumulation, no double removal.
    assert.equal(requested.release(), false, 'repeating the same public release is still not a completion');
    broker.snapshotRecovery();
    broker.retryFailedBorrows();
    assert.equal(requested.release(), false, 'and a third call is still refused the same way');
    const repeated = {
      removals: calls.removals,
      listeners: listenerDelta(),
      held: broker.held(),
      recovery: assertLogical.recoveryView(broker.snapshotRecovery()),
    };
    assert.equal(repeated.removals, 0, `a marker that could not be read is never removed, let alone twice; source-predicted state ${JSON.stringify(repeated)}`);
    assert.equal(repeated.listeners, 1, `repeated public calls never accumulate listeners; source-predicted state ${JSON.stringify(repeated)}`);
    assert.equal(repeated.held, 2, 'nor release either loan');
    assert.deepEqual(repeated.recovery, { ok: true, pending: 0, guardPending: false }, 'the public observer stays failed-borrow-only through every repeat');

    // (2) FOREIGN: a readable record that is not this loan's own V2 stamp.
    faults.read = false;
    fs.writeFileSync(ownerFile, JSON.stringify({ ...JSON.parse(ownStamp), pid: foreign.pid, ppid: foreign.ppid, delegationNonce: 'f'.repeat(32) }));
    const foreignBytes = fs.readFileSync(ownerFile, 'utf8');
    assert.equal(requested.release(), false, 'a readable foreign stamp is never reported released');
    broker.snapshotRecovery();
    broker.retryFailedBorrows();
    const foreignView = {
      bytes: fs.readFileSync(ownerFile, 'utf8') === foreignBytes,
      removals: calls.removals,
      listeners: listenerDelta(),
      held: broker.held(),
    };
    assert.equal(foreignView.bytes, true, `the foreign stamp is retained byte for byte: a failed release never deletes a foreign marker; source-predicted state ${JSON.stringify(foreignView)}`);
    assert.equal(foreignView.removals, 0, 'and no foreign marker is ever counted as a removal');
    assert.equal(foreignView.held, 2, 'a foreign marker keeps the requested loan (and its sibling) held');
    assert.equal(foreignView.listeners, 1, 'with exactly one temporary listener, still');

    // (3) The world proves this owner's own stamp again: the ONE installed listener completes it.
    fs.writeFileSync(ownerFile, ownStamp);
    const installed = process.listeners('exit').filter((listener) => !preExisting.has(listener));
    assert.equal(installed.length, 1, `exactly one listener is installed at this point; observed ${installed.length}`);
    installed[0]();
    const recovered = {
      listeners: listenerDelta(),
      held: broker.held(),
      removals: calls.removals,
      requestedPresent: fs.existsSync(requestedMarker),
      siblingUntouched: fs.readFileSync(path.join(siblingMarker, 'owner.json'), 'utf8') === siblingBytes,
      exitCode: process.exitCode,
    };
    assert.equal(recovered.listeners, 0, `the bounded pass removes the listener it owned; source-predicted state ${JSON.stringify(recovered)}`);
    assert.equal(recovered.held, 1, `exactly the requested loan released; the untouched sibling stays held; source-predicted state ${JSON.stringify(recovered)}`);
    assert.equal(recovered.removals, 1, `the canonical marker is removed exactly once; source-predicted state ${JSON.stringify(recovered)}`);
    assert.equal(recovered.requestedPresent, false, 'and it is really gone from its canonical path');
    assert.equal(recovered.siblingUntouched, true, 'the untouched sibling stamp is byte-identical');
    assert.equal(recovered.exitCode, savedExitCode, 'nothing is unresolved, so no infrastructure status is settled');

    // The NORMAL path proves the cleanup itself: the untouched sibling releases on request, the
    // owner closes cleanly, and no temporary listener survives -- asserted BEFORE any fallback.
    assert.equal(sibling.release(), true, 'the untouched sibling releases on demand');
    const closed = broker.close();
    assert.deepEqual({ ok: closed.ok, reason: closed.reason }, { ok: true, reason: null },
      'a clean owner closes once the requested loan was recovered and the sibling was released');
    assert.equal(listenerDelta(), 0, 'the completed normal path leaves exactly zero temporary exit listeners');
    requested = null;
    sibling = null;
  } finally {
    // Fallback cleanup only (reached when a RED assertion threw): restore this owner's own stamp
    // before releasing so a case that died on a foreign/unreadable marker cannot leave a loan
    // behind, then release whatever the case still owns and drop any listener THIS fixture added.
    // That post-removal count is not evidence of production cleanup -- the normal path above is.
    process.exitCode = savedExitCode;
    faults.read = false;
    if (ownStamp !== null && requestedMarker !== null) {
      try { fs.writeFileSync(path.join(requestedMarker, 'owner.json'), ownStamp); } catch { /* private-world cleanup only */ }
    }
    try { requested?.release(); } catch { /* private-world cleanup only */ }
    try { sibling?.release(); } catch { /* private-world cleanup only */ }
    try { broker?.close(); } catch { /* private-world cleanup only */ }
    for (const listener of process.listeners('exit')) if (!preExisting.has(listener)) process.removeListener('exit', listener);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// L2-A: Node emits `newListener` SYNCHRONOUSLY, BEFORE EventEmitter registers the listener. A
// healthy requested release publishes its temporary exit listener BEFORE any fallible cleanup, so
// a one-shot `process.on('newListener')` witness can reenter the SAME public requested handle
// while the outer release is still in flight. This case pins the corrected lifecycle: the loan is
// marked busy BEFORE the registration callout, so the nested release is refused as busy (not
// completed), and the install lifecycle reconciles its published reference with live eligibility
// once `process.on` returns -- so the outer release completes exactly ONCE, the accounting stays
// correct, and the exact exit-listener baseline is restored before any manual fixture cleanup.
S.test('L2 owner: a synchronous newListener reentry is refused as busy and the outer requested release leaves no leaked exit listener', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
  const kill = () => {};
  const owner = { pid: 300, ppid: 100 };
  const baseline = process.listenerCount('exit');
  const preExisting = new Set(process.listeners('exit'));
  const fault = { armed: false, path: null, code: 'EACCES' };
  const reentrancy = { calls: 0, nested: null, duringOuterRelease: null, listenersAtTrigger: null, listenersAfterNested: null };
  let outerReturned = false;
  let broker = null;
  let requested = null;
  let sibling = null;
  let requestedMarker = null;
  let siblingMarker = null;
  let siblingBytes = null;
  // ONE nested release attempt, fired from INSIDE the outer release's own `process.on('exit', ...)`
  // registration, while the outer loan is still in flight. The witness removes itself as soon as it
  // fires, so exactly one nested attempt is possible and this fixture can never observe (or perturb)
  // a later exit-listener registration in this process. Never `process.emit('exit')`, never a global
  // registry, never a loop.
  function onNewListener(event) {
    if (event !== 'exit') return;
    if (reentrancy.calls > 0) return;
    reentrancy.calls += 1;
    process.removeListener('newListener', onNewListener);
    // Node emits `newListener` BEFORE adding the listener, and the outer public call has not yet
    // returned: the outer exit listener is not registered at this instant.
    reentrancy.duringOuterRelease = outerReturned === false;
    reentrancy.listenersAtTrigger = process.listenerCount('exit') - baseline;
    reentrancy.nested = requested.release();
    reentrancy.listenersAfterNested = process.listenerCount('exit') - baseline;
  }
  try {
    const descriptor = { ...assertLogical.nestedDescriptor(tmpRoot, [0, 1]), version: S.VERSION };
    const poolDir = path.dirname(S.markerPath(descriptor.dir, descriptor.root.issuer, 0));
    requestedMarker = S.markerPath(descriptor.dir, descriptor.root.issuer, 0);
    siblingMarker = S.markerPath(descriptor.dir, descriptor.root.issuer, 1);
    fault.path = requestedMarker;
    const { shim, calls } = assertLogical.claimCountingFs(poolDir, fault);
    broker = new S.DelegatedSlotBroker({ descriptor, owner, fsImpl: shim, kill, parentOf, mutationGuardFactory: S.pureMutationGuardFactory });
    requested = broker.borrowUpTo({ max: 1 });
    sibling = broker.borrowUpTo({ max: 1 });
    siblingBytes = fs.readFileSync(path.join(siblingMarker, 'owner.json'), 'utf8');
    assert.deepEqual(requested.slots, [0], 'the first real loan takes the first free canonical slot');
    assert.deepEqual(sibling.slots, [1], 'the second real loan takes the next free canonical slot');
    assert.equal(broker.held(), 2, 'two real healthy loans are held before any release is requested');
    assert.equal(process.listenerCount('exit') - baseline, 0, 'no temporary exit listener exists before the release is requested');

    process.on('newListener', onNewListener);
    const outer = requested.release();
    outerReturned = true;

    const observed = {
      outer,
      nested: reentrancy.nested,
      calls: reentrancy.calls,
      duringOuterRelease: reentrancy.duringOuterRelease,
      listenersAtTrigger: reentrancy.listenersAtTrigger,
      listenersAfterNested: reentrancy.listenersAfterNested,
      listeners: process.listenerCount('exit') - baseline,
      held: broker.held(),
      removals: calls.removals,
      requestedPresent: fs.existsSync(requestedMarker),
      siblingUntouched: fs.readFileSync(path.join(siblingMarker, 'owner.json'), 'utf8') === siblingBytes,
      completedAgain: requested.release(),
    };
    assert.equal(observed.calls, 1,
      `the synchronous newListener witness really fired exactly once; source-predicted state ${JSON.stringify(observed)}`);
    assert.equal(observed.duringOuterRelease, true,
      `the nested release really ran while the outer release was still in flight; source-predicted state ${JSON.stringify(observed)}`);
    assert.equal(observed.listenersAtTrigger, 0,
      `newListener is emitted before the outer exit listener is registered; source-predicted state ${JSON.stringify(observed)}`);
    assert.equal(observed.nested, false,
      `a nested release of the SAME busy loan is refused, never completed; source-predicted state ${JSON.stringify(observed)}`);
    assert.equal(observed.listenersAfterNested, 0,
      `the refused nested call changes no listener while the outer registration is mid-flight; source-predicted state ${JSON.stringify(observed)}`);
    assert.equal(observed.outer, true,
      `the outer call still reports the same handle complete; source-predicted state ${JSON.stringify(observed)}`);
    assert.equal(observed.held, 1, `exactly the requested loan released; the untouched sibling stays held; source-predicted state ${JSON.stringify(observed)}`);
    assert.equal(observed.removals, 1,
      `the requested loan's own canonical marker is removed exactly once, with no second filesystem mutation; source-predicted state ${JSON.stringify(observed)}`);
    assert.equal(observed.requestedPresent, false, 'and it is really gone from its canonical path');
    assert.equal(observed.siblingUntouched, true, 'the untouched sibling stamp is byte-identical');
    assert.equal(observed.completedAgain, true, 'a completed release stays complete');
    assert.equal(observed.listeners, 0,
      `a loan that completed before its exit listener was registered must leave the exact listener baseline restored; source-predicted state ${JSON.stringify(observed)}`);

    // The NORMAL path proves the cleanup itself: the untouched sibling releases on request, the
    // owner closes cleanly, and no temporary listener survives -- asserted BEFORE any fallback.
    assert.equal(sibling.release(), true, 'the untouched sibling releases on demand');
    const closed = broker.close();
    assert.deepEqual({ ok: closed.ok, reason: closed.reason }, { ok: true, reason: null },
      'a clean owner closes once the requested loan completed and the sibling was released');
    assert.equal(process.listenerCount('exit') - baseline, 0,
      'the completed normal path leaves exactly zero temporary exit listeners');
    requested = null;
    sibling = null;
  } finally {
    // Fallback cleanup only (reached when a RED assertion threw): release whatever the case still
    // owns, close the owner, strip only THIS fixture's own callbacks (the newListener witness by
    // exact identity, plus any exit listener that is not pre-existing). A count taken after this
    // loop is not evidence of production cleanup -- the normal path above is.
    process.removeListener('newListener', onNewListener);
    try { requested?.release(); } catch { /* private-world cleanup only */ }
    try { sibling?.release(); } catch { /* private-world cleanup only */ }
    try { broker?.close(); } catch { /* private-world cleanup only */ }
    for (const listener of process.listeners('exit')) if (!preExisting.has(listener)) process.removeListener('exit', listener);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// L2-A: Node's `removeListener` ALSO emits synchronously -- AFTER the listener is detached and
// BEFORE `removeListener` returns. A nested requested release that lands in that window therefore
// runs while `state.exitListener` still names the listener being detached: the nested install is
// skipped as "already installed", the outer then clears the reference, and the newly-pending
// requested loan is left with NO exit listener at all. This case pins the replacement install:
// A completes healthy, B's canonical removal is refused, and exactly ONE exit listener must remain
// live for the pending requested loan before any fixture cleanup.
S.test('L2 owner: a nested requested release during the removal callout still installs exactly one exit listener for the pending loan', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
  const kill = () => {};
  const owner = { pid: 300, ppid: 100 };
  const baseline = process.listenerCount('exit');
  const preExisting = new Set(process.listeners('exit'));
  const fault = { armed: true, path: null, code: 'EACCES' };
  const witness = { installedA: null, removalCalls: 0, listenersDuringCallout: null, listenersAfterCallout: null, bRelease: null };
  let broker = null;
  let loanA = null;
  let loanB = null;
  let markerA = null;
  let markerB = null;
  let bStamp = null;
  // Capture A's EXACT installed callback, one-shot and self-removing, so the removal witness below
  // is limited to that identity -- never to a fixture-foreign or unrelated exit listener.
  function onNewListener(event, listener) {
    if (event !== 'exit') return;
    process.removeListener('newListener', onNewListener);
    witness.installedA = listener;
  }
  // ONE nested release attempt, fired from INSIDE the owner's own `process.removeListener('exit', …)`
  // callout -- after A's listener is detached, before the published reference is cleared. The witness
  // removes ITSELF by identity FIRST, so exactly one nested attempt is possible. Never a synthetic
  // `process.emit('exit')`, never a process registry, never a loop.
  function onRemoveListener(event, listener) {
    if (event !== 'exit') return;
    if (listener !== witness.installedA) return;
    process.removeListener('removeListener', onRemoveListener);
    witness.removalCalls += 1;
    witness.listenersDuringCallout = process.listenerCount('exit') - baseline;
    witness.bRelease = loanB.release();
    witness.listenersAfterCallout = process.listenerCount('exit') - baseline;
  }
  try {
    const descriptor = { ...assertLogical.nestedDescriptor(tmpRoot, [0, 1]), version: S.VERSION };
    const poolDir = path.dirname(S.markerPath(descriptor.dir, descriptor.root.issuer, 0));
    markerA = S.markerPath(descriptor.dir, descriptor.root.issuer, 0);
    markerB = S.markerPath(descriptor.dir, descriptor.root.issuer, 1);
    fault.path = markerB;
    const { shim, calls } = assertLogical.claimCountingFs(poolDir, fault);
    broker = new S.DelegatedSlotBroker({ descriptor, owner, fsImpl: shim, kill, parentOf, mutationGuardFactory: S.pureMutationGuardFactory });
    loanA = broker.borrowUpTo({ max: 1 });
    loanB = broker.borrowUpTo({ max: 1 });
    bStamp = fs.readFileSync(path.join(markerB, 'owner.json'), 'utf8');
    assert.deepEqual(loanA.slots, [0], 'the first real loan takes the first free canonical slot');
    assert.deepEqual(loanB.slots, [1], 'the second real loan takes the next free canonical slot');
    assert.equal(broker.held(), 2, 'two real healthy loans are held before any release is requested');
    assert.equal(process.listenerCount('exit') - baseline, 0, 'no temporary exit listener exists before the releases are requested');

    process.on('newListener', onNewListener);
    process.on('removeListener', onRemoveListener);
    // A is healthy: it completes and detaches its own listener, which fires the removal witness while
    // B's release is requested from inside that callout.
    const releasedA = loanA.release();
    process.removeListener('newListener', onNewListener);
    process.removeListener('removeListener', onRemoveListener);

    const observed = {
      releasedA,
      capturedA: typeof witness.installedA === 'function',
      removalCalls: witness.removalCalls,
      duringCallout: witness.listenersDuringCallout,
      afterCallout: witness.listenersAfterCallout,
      bRelease: witness.bRelease,
      listeners: process.listenerCount('exit') - baseline,
      held: broker.held(),
      refusals: calls.refusals,
      removals: calls.removals,
      aPresent: fs.existsSync(markerA),
      bPresent: fs.existsSync(markerB),
      bStampIntact: fs.readFileSync(path.join(markerB, 'owner.json'), 'utf8') === bStamp,
      aAgain: loanA.release(),
    };
    assert.equal(observed.capturedA, true,
      `the exact owner A callback was captured before its removal; source-predicted state ${JSON.stringify(observed)}`);
    assert.equal(observed.releasedA, true,
      `the healthy loan A completes; source-predicted state ${JSON.stringify(observed)}`);
    assert.equal(observed.removalCalls, 1,
      `the synchronous removeListener witness fired exactly once, for A's exact callback; source-predicted state ${JSON.stringify(observed)}`);
    assert.equal(observed.duringCallout, 0,
      `A's listener is already detached when the removal callout runs; source-predicted state ${JSON.stringify(observed)}`);
    assert.equal(observed.bRelease, false,
      `B's requested release is refused by the injected canonical removal fault; source-predicted state ${JSON.stringify(observed)}`);
    assert.ok(observed.refusals >= 1,
      `the injected refusal really reached B's own canonical removal; source-predicted state ${JSON.stringify(observed)}`);
    assert.equal(observed.held, 1, `only B stays held; source-predicted state ${JSON.stringify(observed)}`);
    assert.equal(observed.removals, 0,
      `the shim counts only B's fault-target marker, which is not removed yet; source-predicted state ${JSON.stringify(observed)}`);
    assert.equal(observed.aPresent, false, 'A is really gone from its canonical path');
    assert.equal(observed.bPresent, true, 'B is still pending, so its canonical marker must be retained');
    assert.equal(observed.bStampIntact, true, 'B\'s stamp is byte-identical: the refused removal never touched it');
    assert.equal(observed.aAgain, true, 'a completed release stays complete');
    assert.equal(observed.listeners, 1,
      `a requested-but-unfinished loan still owns exactly one exit listener after a nested install during the removal callout; source-predicted state ${JSON.stringify(observed)}`);

    // Heal the world and prove the normal path: the SAME B handle completes exactly once, the
    // temporary listener is gone, and the owner closes cleanly -- asserted BEFORE any fallback.
    fault.armed = false;
    assert.equal(loanB.release(), true, 'the same B handle completes once its own removal is possible');
    const completed = {
      listeners: process.listenerCount('exit') - baseline,
      held: broker.held(),
      removals: calls.removals,
      bPresent: fs.existsSync(markerB),
      aPresent: fs.existsSync(markerA),
    };
    assert.equal(completed.listeners, 0,
      `completing the pending loan removes the listener exactly once; source-predicted state ${JSON.stringify(completed)}`);
    assert.equal(completed.held, 0, `no loan stays held after B completes; source-predicted state ${JSON.stringify(completed)}`);
    assert.equal(completed.removals, 1, 'B\'s fault-target marker is removed exactly once; A\'s absence was independently checked');
    assert.equal(completed.bPresent, false, 'B is gone from its canonical path once released');
    assert.equal(completed.aPresent, false, 'A stays gone');
    const closed = broker.close();
    assert.deepEqual({ ok: closed.ok, reason: closed.reason }, { ok: true, reason: null },
      'a clean owner closes once both requested loans completed');
    assert.equal(process.listenerCount('exit') - baseline, 0,
      'the completed normal path leaves exactly zero temporary exit listeners');
    loanA = null;
    loanB = null;
  } finally {
    // Fallback cleanup only (reached when a RED assertion threw): drop THIS fixture's own witnesses by
    // identity, heal the fault, release/close whatever the case still owns, and strip any exit listener
    // this fixture added. A count taken after this loop is not evidence of production cleanup -- the
    // normal path above is.
    process.removeListener('newListener', onNewListener);
    process.removeListener('removeListener', onRemoveListener);
    fault.armed = false;
    try { loanA?.release(); } catch { /* private-world cleanup only */ }
    try { loanB?.release(); } catch { /* private-world cleanup only */ }
    try { broker?.close(); } catch { /* private-world cleanup only */ }
    for (const listener of process.listeners('exit')) if (!preExisting.has(listener)) process.removeListener('exit', listener);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// L2-A: the remaining explicit boundary is that a REAL Node observer can throw synchronously.
// `process.on('newListener', …)` runs before the listener is attached, and `process.removeListener`
// runs its `removeListener` observer after detachment but before it returns -- both inside the
// owner's own registration/removal callout. A throw there must never escape the public `release()`:
// a healthy release still completes, and a refused release still leaves exactly ONE bounded backstop
// listener for the requested-but-unfinished loan. Each subcase is a real one-shot Node observer
// (never a monkey-patched `process.on`, never `process.emit('exit')`), removes ITSELF by identity
// FIRST, then throws a frozen sentinel; the throw is observed with an explicit flag rather than
// allowed to escape the test.
S.test('L2 owner: throwing listener observers never escape requested release', async (t) => {
  await t.test('L2 owner: a throwing exit newListener observer never escapes a healthy requested release', () => {
    const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
    const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
    const kill = () => {};
    const owner = { pid: 300, ppid: 100 };
    const baseline = process.listenerCount('exit');
    const preExisting = new Set(process.listeners('exit'));
    const fault = { armed: false, path: null, code: 'EACCES' };
    const sentinel = Object.freeze({ tag: 'newListener-observer-throw' });
    const observer = { calls: 0, captured: null };
    let escaped = false;
    let caught = null;
    let broker = null;
    let loan = null;
    let marker = null;
    function onNewListener(event, listener) {
      if (event !== 'exit') return;
      process.removeListener('newListener', onNewListener);
      observer.calls += 1;
      observer.captured = listener;
      throw sentinel;
    }
    try {
      const descriptor = { ...assertLogical.nestedDescriptor(tmpRoot, [0, 1]), version: S.VERSION };
      const poolDir = path.dirname(S.markerPath(descriptor.dir, descriptor.root.issuer, 0));
      marker = S.markerPath(descriptor.dir, descriptor.root.issuer, 0);
      fault.path = marker;
      const { shim, calls } = assertLogical.claimCountingFs(poolDir, fault);
      broker = new S.DelegatedSlotBroker({ descriptor, owner, fsImpl: shim, kill, parentOf, mutationGuardFactory: S.pureMutationGuardFactory });
      loan = broker.borrowUpTo({ max: 1 });
      assert.equal(broker.held(), 1, 'one real healthy loan is held before the release');
      assert.equal(process.listenerCount('exit') - baseline, 0, 'no temporary exit listener exists before the release is requested');

      process.on('newListener', onNewListener);
      let released = null;
      try { released = loan.release(); } catch (error) { escaped = true; caught = error; }
      process.removeListener('newListener', onNewListener);

      const observed = {
        escaped,
        sentinel: caught === sentinel,
        released,
        observerCalls: observer.calls,
        captured: typeof observer.captured === 'function',
        listeners: process.listenerCount('exit') - baseline,
        held: broker.held(),
        removals: calls.removals,
        markerPresent: fs.existsSync(marker),
      };
      assert.equal(observed.escaped, false,
        `a throwing newListener observer must never escape the public release; source-predicted state ${JSON.stringify(observed)}`);
      assert.equal(observed.released, true,
        `the healthy requested release still completes; source-predicted state ${JSON.stringify(observed)}`);
      assert.equal(observed.observerCalls, 1,
        `the exact install was observed exactly once; source-predicted state ${JSON.stringify(observed)}`);
      assert.equal(observed.captured, true, "the observer really saw the owner's installed callback");
      assert.equal(observed.held, 0, `the loan is released, not left held by the throw; source-predicted state ${JSON.stringify(observed)}`);
      assert.equal(observed.markerPresent, false, 'the canonical marker is gone');
      assert.equal(observed.removals, 1, `the marker was removed exactly once; source-predicted state ${JSON.stringify(observed)}`);
      assert.equal(observed.listeners, 0,
        `the throw never leaves a temporary exit listener behind; source-predicted state ${JSON.stringify(observed)}`);
      const closed = broker.close();
      assert.deepEqual({ ok: closed.ok, reason: closed.reason }, { ok: true, reason: null },
        'a clean owner closes after the completed release');
      assert.equal(process.listenerCount('exit') - baseline, 0, 'and the normal path leaves the exact listener baseline');
      loan = null;
    } finally {
      // Fallback cleanup only: drop THIS fixture's observer by identity, release/close whatever the
      // case still owns, and strip only exit listeners this fixture added.
      process.removeListener('newListener', onNewListener);
      try { loan?.release(); } catch { /* private-world cleanup only */ }
      try { broker?.close(); } catch { /* private-world cleanup only */ }
      for (const listener of process.listeners('exit')) if (!preExisting.has(listener)) process.removeListener('exit', listener);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await t.test('L2 owner: a throwing exit newListener observer during a refused release leaves exactly one bounded backstop listener', () => {
    const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
    const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
    const kill = () => {};
    const owner = { pid: 300, ppid: 100 };
    const baseline = process.listenerCount('exit');
    const preExisting = new Set(process.listeners('exit'));
    const fault = { armed: true, path: null, code: 'EACCES' };
    const sentinel = Object.freeze({ tag: 'newListener-observer-throw-refused' });
    const observer = { calls: 0, captured: null };
    let escaped = false;
    let caught = null;
    let broker = null;
    let loan = null;
    let marker = null;
    function onNewListener(event, listener) {
      if (event !== 'exit') return;
      process.removeListener('newListener', onNewListener);
      observer.calls += 1;
      observer.captured = listener;
      throw sentinel;
    }
    try {
      const descriptor = { ...assertLogical.nestedDescriptor(tmpRoot, [0, 1]), version: S.VERSION };
      const poolDir = path.dirname(S.markerPath(descriptor.dir, descriptor.root.issuer, 0));
      marker = S.markerPath(descriptor.dir, descriptor.root.issuer, 0);
      fault.path = marker;
      const { shim, calls } = assertLogical.claimCountingFs(poolDir, fault);
      broker = new S.DelegatedSlotBroker({ descriptor, owner, fsImpl: shim, kill, parentOf, mutationGuardFactory: S.pureMutationGuardFactory });
      loan = broker.borrowUpTo({ max: 1 });
      assert.equal(broker.held(), 1, 'one real healthy loan is held before the refused release');
      assert.equal(process.listenerCount('exit') - baseline, 0, 'no temporary exit listener exists before the refusal');

      process.on('newListener', onNewListener);
      let released = null;
      try { released = loan.release(); } catch (error) { escaped = true; caught = error; }
      process.removeListener('newListener', onNewListener);

      const observed = {
        escaped,
        sentinel: caught === sentinel,
        released,
        observerCalls: observer.calls,
        captured: typeof observer.captured === 'function',
        listeners: process.listenerCount('exit') - baseline,
        held: broker.held(),
        refusals: calls.refusals,
        removals: calls.removals,
        markerPresent: fs.existsSync(marker),
      };
      assert.equal(observed.escaped, false,
        `a throwing newListener observer must never escape the refused public release; source-predicted state ${JSON.stringify(observed)}`);
      assert.equal(observed.released, false,
        `the refused release still reports failure rather than throwing; source-predicted state ${JSON.stringify(observed)}`);
      assert.ok(observed.refusals >= 1,
        `the injected refusal really reached the loan's own canonical removal; source-predicted state ${JSON.stringify(observed)}`);
      assert.equal(observed.observerCalls, 1,
        `the exact install was observed exactly once; source-predicted state ${JSON.stringify(observed)}`);
      assert.equal(observed.held, 1, `the requested loan stays held after the refusal; source-predicted state ${JSON.stringify(observed)}`);
      assert.equal(observed.markerPresent, true, 'the refused marker is retained');
      assert.equal(observed.removals, 0, `nothing was removed while the release was refused; source-predicted state ${JSON.stringify(observed)}`);
      assert.equal(observed.listeners, 1,
        `exactly one bounded backstop exit listener must exist after the refused pass; source-predicted state ${JSON.stringify(observed)}`);

      // Heal the world: the SAME handle completes once, the backstop is removed, and the
      // failed-borrow accounting stays clean and empty.
      fault.armed = false;
      assert.equal(loan.release(), true, 'the SAME handle completes once its own removal is possible');
      const completed = {
        listeners: process.listenerCount('exit') - baseline,
        held: broker.held(),
        removals: calls.removals,
        markerPresent: fs.existsSync(marker),
        recovery: assertLogical.recoveryView(broker.snapshotRecovery()),
      };
      assert.equal(completed.listeners, 0,
        `completing the loan removes the bounded backstop exactly once; source-predicted state ${JSON.stringify(completed)}`);
      assert.equal(completed.held, 0, `nothing stays held; source-predicted state ${JSON.stringify(completed)}`);
      assert.equal(completed.removals, 1, `the canonical marker is removed exactly once; source-predicted state ${JSON.stringify(completed)}`);
      assert.equal(completed.markerPresent, false, 'and it is really gone from its canonical path');
      assert.deepEqual(completed.recovery, { ok: true, pending: 0, guardPending: false },
        'no failed borrow is invented by a refused requested release');
      const closed = broker.close();
      assert.deepEqual({ ok: closed.ok, reason: closed.reason }, { ok: true, reason: null },
        'a clean owner closes once the requested loan completed');
      assert.equal(process.listenerCount('exit') - baseline, 0, 'and the normal path leaves the exact listener baseline');
      loan = null;
    } finally {
      // Fallback cleanup only: drop THIS fixture's observer by identity, heal the fault, then
      // release/close whatever the case still owns and strip only exit listeners this fixture added.
      process.removeListener('newListener', onNewListener);
      fault.armed = false;
      try { loan?.release(); } catch { /* private-world cleanup only */ }
      try { broker?.close(); } catch { /* private-world cleanup only */ }
      for (const listener of process.listeners('exit')) if (!preExisting.has(listener)) process.removeListener('exit', listener);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await t.test('L2 owner: a throwing exit removeListener observer never escapes a healthy requested release', () => {
    const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
    const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
    const kill = () => {};
    const owner = { pid: 300, ppid: 100 };
    const baseline = process.listenerCount('exit');
    const preExisting = new Set(process.listeners('exit'));
    const fault = { armed: false, path: null, code: 'EACCES' };
    const sentinel = Object.freeze({ tag: 'removeListener-observer-throw' });
    const observer = { installs: 0, removals: 0, captured: null };
    let escaped = false;
    let caught = null;
    let broker = null;
    let loan = null;
    let marker = null;
    // Capture the owner's EXACT installed callback first, so the removal observer is limited to that
    // identity -- never a fixture-foreign or unrelated exit listener.
    function onNewListener(event, listener) {
      if (event !== 'exit') return;
      process.removeListener('newListener', onNewListener);
      observer.installs += 1;
      observer.captured = listener;
    }
    function onRemoveListener(event, listener) {
      if (event !== 'exit') return;
      if (listener !== observer.captured) return;
      process.removeListener('removeListener', onRemoveListener);
      observer.removals += 1;
      throw sentinel;
    }
    try {
      const descriptor = { ...assertLogical.nestedDescriptor(tmpRoot, [0, 1]), version: S.VERSION };
      const poolDir = path.dirname(S.markerPath(descriptor.dir, descriptor.root.issuer, 0));
      marker = S.markerPath(descriptor.dir, descriptor.root.issuer, 0);
      fault.path = marker;
      const { shim, calls } = assertLogical.claimCountingFs(poolDir, fault);
      broker = new S.DelegatedSlotBroker({ descriptor, owner, fsImpl: shim, kill, parentOf, mutationGuardFactory: S.pureMutationGuardFactory });
      loan = broker.borrowUpTo({ max: 1 });
      assert.equal(broker.held(), 1, 'one real healthy loan is held before the release');
      assert.equal(process.listenerCount('exit') - baseline, 0, 'no temporary exit listener exists before the release is requested');

      process.on('newListener', onNewListener);
      process.on('removeListener', onRemoveListener);
      let released = null;
      try { released = loan.release(); } catch (error) { escaped = true; caught = error; }
      process.removeListener('newListener', onNewListener);
      process.removeListener('removeListener', onRemoveListener);

      const observed = {
        escaped,
        sentinel: caught === sentinel,
        released,
        installs: observer.installs,
        removalCalls: observer.removals,
        captured: typeof observer.captured === 'function',
        listeners: process.listenerCount('exit') - baseline,
        held: broker.held(),
        removals: calls.removals,
        markerPresent: fs.existsSync(marker),
      };
      assert.equal(observed.escaped, false,
        `a throwing removeListener observer must never escape the public release; source-predicted state ${JSON.stringify(observed)}`);
      assert.equal(observed.released, true,
        `the healthy requested release still completes; source-predicted state ${JSON.stringify(observed)}`);
      assert.equal(observed.captured, true, "the owner's exact installed callback was captured");
      assert.equal(observed.installs, 1, `the exact install was observed exactly once; source-predicted state ${JSON.stringify(observed)}`);
      assert.equal(observed.removalCalls, 1,
        `the removal observer ran exactly once, for the owner's own callback; source-predicted state ${JSON.stringify(observed)}`);
      assert.equal(observed.held, 0, `the loan is released, not left held by the throw; source-predicted state ${JSON.stringify(observed)}`);
      assert.equal(observed.markerPresent, false, 'the canonical marker is gone');
      assert.equal(observed.removals, 1, `the marker was removed exactly once; source-predicted state ${JSON.stringify(observed)}`);
      assert.equal(observed.listeners, 0,
        `the removal throw never leaves a temporary exit listener behind; source-predicted state ${JSON.stringify(observed)}`);
      const closed = broker.close();
      assert.deepEqual({ ok: closed.ok, reason: closed.reason }, { ok: true, reason: null },
        'a clean owner closes after the completed release');
      assert.equal(process.listenerCount('exit') - baseline, 0, 'and the normal path leaves the exact listener baseline');
      loan = null;
    } finally {
      // Fallback cleanup only: drop THIS fixture's observers by identity, release/close whatever the
      // case still owns, and strip only exit listeners this fixture added.
      process.removeListener('newListener', onNewListener);
      process.removeListener('removeListener', onRemoveListener);
      try { loan?.release(); } catch { /* private-world cleanup only */ }
      try { broker?.close(); } catch { /* private-world cleanup only */ }
      for (const listener of process.listeners('exit')) if (!preExisting.has(listener)) process.removeListener('exit', listener);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});