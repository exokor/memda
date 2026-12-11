'use strict';
const S = require('../state');
const assertLogical = require('../parts/01-assert-logical');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const CODE_BORROW_RECOVERY_OWNER = 'TEST_RESOURCE_ADMISSION_BORROW_RECOVERY_OWNER';
const CODE_DELEGATION_PROTOCOL = 'TEST_RESOURCE_ADMISSION_DELEGATION_PROTOCOL';
const CODE_LOGICAL_EXHAUSTED = 'TEST_RESOURCE_ADMISSION_LOGICAL_EXHAUSTED';
const CODE_LOGICAL_MUTATION_BUSY = 'TEST_RESOURCE_ADMISSION_LOGICAL_MUTATION_BUSY';
const CODE_GUARD_CLEANUP = 'TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_CLEANUP';



S.test('logical owner proof: a close that reports ok while the live proof is pending is not terminal', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
  const state = assertLogical.proofState({ closeMode: 'okWhilePending', flags: { transactionPending: true, closePending: false } });
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
    const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
    const tracked = assertLogical.trackedOwner({
      descriptor, owner: { pid: 300, ppid: 100 }, kill: () => {}, parentOf,
      mutationGuardFactory: ({ poolDir }) => assertLogical.proofGuard({ poolDir, state }), sink: owners,
    });
    const lease = tracked.borrowUpTo({ max: 1 });
    assert.equal(lease.release(), true, 'the healthy release completes');
 // Only NOW is the guard proof induced unverified: no loans are held, so close is reached.
    state.pending = true;
    const first = tracked.close();
    const second = tracked.close();
    const predicted = { first, second };
    assert.deepEqual({ ok: predicted.first.ok, reason: predicted.first.reason }, { ok: false, reason: 'guard-uncertain' },
      `OBSERVED ${JSON.stringify(predicted)}: a close whose live proof is pending must not be reported terminal`);
    assert.equal(predicted.second.ok, false, 'and a refused close stays usable rather than becoming terminal');
  } finally {
    state.healed = true;
    state.pending = false;
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

S.test('logical owner proof: an unverified proof discovered after a successful cleanup keeps the failed claim unresolved', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
  const fault = { armed: true };
  const state = assertLogical.proofState({});
  let sibling = null;
  let failedMarker = null;
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
    const parentOf = assertLogical.fakeAncestorMap([[100, 1], [200, 100], [300, 100]]);
    const kill = () => {};
    const owner = { pid: 300, ppid: 100 };
    failedMarker = S.markerPath(descriptor.dir, descriptor.root.issuer, 1);
    const shim = {
      ...fs,
      rmSync(target, ...args) {
        if (fault.armed && String(target) === failedMarker) throw assertLogical.errnoError('EACCES', 'injected refusal of the failed-claim cleanup');
        return fs.rmSync(target, ...args);
      },
    };
    const blockerOwner = assertLogical.trackedOwner({ descriptor, owner: { pid: 200, ppid: 100 }, fsImpl: shim, kill, parentOf, sink: owners });
    sibling = S.borrowReservation(descriptor, { max: 1, kill, parentOf, owner: { pid: 200, ppid: 100 }, recoveryOwner: blockerOwner, fsImpl: shim });
    const tracked = assertLogical.trackedOwner({
      descriptor, owner, fsImpl: shim, kill, parentOf,
      mutationGuardFactory: ({ poolDir }) => assertLogical.proofGuard({ poolDir, state }), sink: owners,
    });
    const failure = assertLogical.thrownBy(() => S.borrowReservation(descriptor, {
      max: 2, exact: true, owner, recoveryOwner: tracked, fsImpl: shim, kill, parentOf,
    }));
    const retained = tracked.snapshotRecovery();
 // The filesystem heals; the pass really enters and really removes the claim, and the
 // proof only becomes unverified AFTER that successful cleanup returned.
    fault.armed = false;
    state.flags = { closePending: false };
    state.arm = true;
    tracked.retryFailedBorrows();
    const after = tracked.snapshotRecovery();
    const predicted = {
      failureCode: failure && failure.code ? failure.code : null,
      retainedClaims: retained.pending.length ? retained.pending[0].claims : null,
      pending: after.pending.length,
      guardPending: after.guardPending,
      ok: after.ok,
      removed: !fs.existsSync(failedMarker),
    };
    assert.equal(predicted.failureCode, CODE_LOGICAL_EXHAUSTED, 'the partial failure is coded exhaustion');
    assert.equal(predicted.removed, true, 'the cleanup really removed the claim');
    assert.equal(predicted.guardPending, true,
      `OBSERVED ${JSON.stringify(predicted)}: an unverified proof after a successful cleanup is retained, not reported clean`);
    assert.equal(predicted.ok, false, 'and the summary never claims ok while the proof is unverified');
 // Heal the proof: the remaining state drains and the listener goes away.
    state.healed = true;
    tracked.retryFailedBorrows();
    assert.equal(tracked.snapshotRecovery().guardPending, false, 'a clean proof clears the retained uncertainty');
  } finally {
    fault.armed = false;
    state.healed = true;
    state.pending = false;
    try { sibling?.release(); } catch { /* private-world cleanup only */ }
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

S.test('logical owner proof: an abort that becomes true after publication throws AbortError and retains the claim', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
  const fault = { armed: true };
  const refusals = { count: 0 };
  const state = assertLogical.proofState({});
  let failedMarker = null;
  let reads = null;
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
    const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
    const kill = () => {};
    const owner = { pid: 300, ppid: 100 };
    failedMarker = S.markerPath(descriptor.dir, descriptor.root.issuer, 0);
    const shim = {
      ...fs,
      rmSync(target, ...args) {
        if (fault.armed && String(target) === failedMarker) { refusals.count += 1; throw assertLogical.errnoError('EACCES', 'injected refusal of the aborted-claim cleanup'); }
        return fs.rmSync(target, ...args);
      },
    };
    const tracked = assertLogical.trackedOwner({
      descriptor, owner, fsImpl: shim, kill, parentOf,
      mutationGuardFactory: ({ poolDir }) => assertLogical.proofGuard({ poolDir, state }), sink: owners,
    });
    const counter = { count: 0 };
    reads = counter;
    const signal = {
 // Turns TRUE (never throws) once this attempt's own canonical marker exists.
      get aborted() { counter.count += 1; return fs.existsSync(path.join(failedMarker, 'owner.json')); },
      addEventListener() {},
      removeEventListener() {},
    };
    const thrown = assertLogical.thrownBy(() => tracked.borrowUpTo({ max: 1, signal }));
    const during = {
      name: thrown && thrown.name ? thrown.name : null,
      code: thrown && thrown.code ? thrown.code : null,
      samePrimary: state.lastError === thrown,
      refusals: refusals.count,
      markerPresent: fs.existsSync(failedMarker),
      pending: tracked.snapshotRecovery().pending.length,
      reads: counter.count,
    };
 // Recoverable: heal the world and drain once.
    fault.armed = false;
    tracked.retryFailedBorrows();
    const recovered = { pending: tracked.snapshotRecovery().pending.length, markerPresent: fs.existsSync(failedMarker) };
    const predicted = { during, recovered };
    assert.equal(predicted.during.name, 'AbortError',
      `OBSERVED ${JSON.stringify(predicted)}: an abort observed after publication is an AbortError, never a generic exhaustion`);
    assert.equal(predicted.during.code, null, 'and it carries no exhaustion code');
    assert.equal(predicted.during.samePrimary, true, 'the primary the guard captured is the same object the caller sees');
    assert.equal(predicted.during.refusals, 1, 'exactly one initial cleanup pass ran under the same token');
    assert.equal(predicted.during.markerPresent, true, 'the exact partial claim is retained');
    assert.equal(predicted.during.pending, 1, 'and it is owned as a failed attempt');
    assert.equal(predicted.recovered.pending, 0, 'a healed world drains it once');
    assert.equal(predicted.recovered.markerPresent, false, 'and the marker really goes away');
  } finally {
    fault.armed = false;
    state.healed = true;
    state.pending = false;
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

S.test('logical owner proof: nested coverage and ports are part of the private authority value', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
  const grants = [];
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1, 2, 3]);
    const coverage = { cpuSlots: 4, memoryBytes: 2048, ports: false, reservationCoverage: { cpuSlots: 4, memoryBytes: 2048, ports: false } };
    descriptor.reservationCoverage = coverage;
    const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
    const kill = () => {};
    const owner = { pid: 300, ppid: 100 };
    const poolDir = path.dirname(S.markerPath(descriptor.dir, descriptor.root.issuer, 0));
    const { shim, calls } = assertLogical.claimCountingFs(poolDir);
    const tracked = assertLogical.trackedOwner({ descriptor, owner, fsImpl: shim, kill, parentOf, sink: owners });
 // Pristine value copy BEFORE any mutation: the owner's authority IS this value, so the
 // later value-equal control must be built from it and never from a mutated caller object.
    const pristine = structuredClone(descriptor);
    const first = tracked.borrowUpTo({ max: 1 });
    grants.push(first);
    const nested = first.resource.reservationCoverage;
    const originalNested = nested.reservationCoverage.memoryBytes;
 // Independent nested mutations on the caller, the public view and the returned grant.
    const attempts = {};
    const attempt = (label, mutate) => { try { mutate(); attempts[label] = 'applied'; } catch (error) { attempts[label] = `refused:${error && error.name ? error.name : 'error'}`; } };
    attempt('callerNested', () => { descriptor.reservationCoverage.reservationCoverage.memoryBytes = 111111; });
    attempt('callerPorts', () => { descriptor.reservationCoverage.ports = true; });
    attempt('publicNested', () => { tracked.descriptor.reservationCoverage.reservationCoverage.memoryBytes = 222222; });
    attempt('grantNested', () => { nested.reservationCoverage.memoryBytes = 333333; });
    const second = tracked.borrowUpTo({ max: 1 });
    grants.push(second);
 // A matching raw call whose ONLY difference is the declared coverage/ports value.
    const changedCoverage = structuredClone(pristine);
    changedCoverage.reservationCoverage = {
      cpuSlots: 4,
      memoryBytes: 2048,
      ports: true,
      reservationCoverage: { cpuSlots: 4, memoryBytes: 999999, ports: false },
    };
    const beforeChanged = { renames: calls.renames, writes: calls.writes };
 // If the source wrongly accepts the mismatched declaration, its grant is captured here so
 // this fixture owns and releases it BEFORE the private world is removed.
    let changedGrant = null;
    const changedRefusal = assertLogical.thrownBy(() => {
      changedGrant = S.borrowReservation(changedCoverage, { max: 1, owner, recoveryOwner: tracked, fsImpl: shim, kill, parentOf });
    });
    if (changedGrant) grants.push(changedGrant);
    const changedPublished = { renames: calls.renames - beforeChanged.renames, writes: calls.writes - beforeChanged.writes };
    const valueEqual = structuredClone(pristine);
    const control = S.borrowReservation(valueEqual, { max: 1, owner, recoveryOwner: tracked, fsImpl: shim, kill, parentOf });
    grants.push(control);
    const predicted = {
      attempts,
      nextNestedMemory: second.resource.reservationCoverage.reservationCoverage.memoryBytes,
      nextPorts: second.resource.reservationCoverage.ports,
      originalNested,
      callerFrozen: Object.isFrozen(descriptor),
      changedCode: changedRefusal && changedRefusal.code ? changedRefusal.code : null,
      changedPublished,
      controlGranted: control.granted,
      viewIndependence: {
        publicIsNotCaller: tracked.descriptor !== descriptor,
        publicCoverageIsNotCaller: tracked.descriptor.reservationCoverage !== descriptor.reservationCoverage,
        grantCoverageIsNotPublic: second.resource.reservationCoverage !== tracked.descriptor.reservationCoverage,
        callerCoverageIsNotAuthority: descriptor.reservationCoverage !== tracked.descriptor.reservationCoverage,
      },
    };
    assert.equal(predicted.callerFrozen, false, 'the caller graph is not frozen');
    assert.deepEqual(predicted.viewIndependence, {
      publicIsNotCaller: true,
      publicCoverageIsNotCaller: true,
      grantCoverageIsNotPublic: true,
      callerCoverageIsNotAuthority: true,
    }, `OBSERVED ${JSON.stringify(predicted)}: caller, public and grant views are independent of the private authority`);
    assert.equal(predicted.nextNestedMemory, originalNested,
      `OBSERVED ${JSON.stringify(predicted)}: nested coverage is copied by value, so no mutation moves the next grant`);
    assert.equal(predicted.nextPorts, false, 'and the retained ports flag is copied by value too');
    assert.equal(predicted.changedCode, CODE_BORROW_RECOVERY_OWNER,
      `OBSERVED ${JSON.stringify(predicted)}: a declared authority differing only in nested coverage/ports refuses before any publication`);
    assert.deepEqual(predicted.changedPublished, { renames: 0, writes: 0 }, 'with zero canonical publication');
    assert.equal(predicted.controlGranted, 1, 'while a value-equal copy still binds');
    for (const grant of grants) { try { grant.release(); } catch { /* private-world cleanup only */ } }
    grants.length = 0;
  } finally {
    for (const grant of grants) { try { grant?.release(); } catch { /* private-world cleanup only */ } }
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

S.test('logical owner proof: the root issuer identity includes since, and a rebuild is refused before fs work', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
    const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
    const kill = () => {};
    const owner = { pid: 300, ppid: 100 };
    const counts = { total: 0 };
    const counting = { ...fs };
    for (const method of ['realpathSync', 'readFileSync', 'writeFileSync', 'renameSync', 'mkdirSync', 'mkdtempSync', 'lstatSync', 'rmSync', 'existsSync']) {
      const original = fs[method];
      if (typeof original !== 'function') continue;
      counting[method] = (...args) => { counts.total += 1; return original.apply(fs, arguments.length ? args : []); };
    }
    const valid = assertLogical.trackedOwner({ descriptor, owner, fsImpl: counting, kill, parentOf, sink: owners });
 // Replace ONLY the issuer OBJECT (structuredClone preserves aliasing, so mutating the
 // shared `since` would move the physical stamps too).
    const rebuilt = structuredClone(descriptor);
    const shifted = new Date(Date.parse(rebuilt.root.issuer.since) + 1).toISOString();
    rebuilt.root.issuer = { ...rebuilt.root.issuer, since: shifted };
    const differs = rebuilt.root.issuer.since !== descriptor.root.slots[0].owner.since
      && rebuilt.root.slots[0].owner.since === descriptor.root.issuer.since;
    counts.total = 0;
    const ctorRefusal = assertLogical.thrownBy(() => new S.DelegatedSlotBroker({
      descriptor: rebuilt, owner, fsImpl: counting, kill, parentOf, mutationGuardFactory: S.pureMutationGuardFactory,
    }));
    const ctorWork = counts.total;
    counts.total = 0;
    const rawRefusal = assertLogical.thrownBy(() => S.borrowReservation(rebuilt, { max: 1, owner, recoveryOwner: valid, fsImpl: counting, kill, parentOf }));
    const rawWork = counts.total;
    counts.total = 0;
    const publicRefusal = assertLogical.thrownBy(() => S.validateDescriptor(rebuilt, { fsImpl: counting, kill }));
    const publicWork = counts.total;
    const predicted = {
      differs,
      ctorCode: ctorRefusal && ctorRefusal.code ? ctorRefusal.code : null,
      ctorWork,
      rawCode: rawRefusal && rawRefusal.code ? rawRefusal.code : null,
      rawWork,
      publicCode: publicRefusal && publicRefusal.code ? publicRefusal.code : null,
      publicWork,
      restoredValid: assertLogical.thrownBy(() => S.validateDescriptor(descriptor, { fsImpl: counting, kill })) === null,
    };
    assert.equal(predicted.differs, true, 'the rebuilt issuer really differs in `since` while the physical stamps do not');
    assert.equal(predicted.ctorCode, CODE_DELEGATION_PROTOCOL,
      `OBSERVED ${JSON.stringify(predicted)}: a rebuilt issuer identity is a protocol refusal`);
    assert.equal(predicted.ctorWork, 0, 'before any filesystem work');
    assert.equal(predicted.rawCode, CODE_DELEGATION_PROTOCOL, 'the raw adapter refuses the same way');
    assert.equal(predicted.rawWork, 0, 'with zero filesystem work');
    assert.equal(predicted.publicCode, CODE_DELEGATION_PROTOCOL, 'and so does the public validator');
    assert.equal(predicted.publicWork, 0, 'with zero filesystem work');
    assert.equal(predicted.restoredValid, true, 'the untouched descriptor still validates');
  } finally {
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

S.test('logical owner proof: the complete result exists before the guard proof, and admission is still owned', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
  const state = {
    owner: null, internal: null, releaseType: null, keys: null, heldDuring: null, closeReasonDuring: null,
 // The acquisition borrow is the FIRST guarded callback; later callbacks (a release returns a
 // number) must never overwrite what was observed there.
    captured: false,
  };
  let lease = null;
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
    const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
    const tracked = assertLogical.trackedOwner({
      descriptor, owner: { pid: 300, ppid: 100 }, kill: () => {}, parentOf, sink: owners,
      mutationGuardFactory: ({ poolDir }) => {
        const inner = S.createPureLogicalMutationGuard({ poolDir });
        return {
          poolDir: inner.poolDir,
          tryRun(callback) {
            return inner.tryRun((token) => {
              const value = callback(token);
              if (!state.captured) {
                state.captured = true;
 // Observations only, while the underlying pure mutex is still held.
                state.internal = value;
                state.releaseType = typeof (value && value.release);
                state.keys = value ? Object.keys(value).sort() : null;
                state.heldDuring = tracked.held();
                state.closeReasonDuring = tracked.close().reason;
              }
              return value;
            });
          },
          assertCurrent: (token) => inner.assertCurrent(token),
          snapshot: () => inner.snapshot(),
          retryTeardown: () => inner.retryTeardown(),
          close: () => inner.close(),
        };
      },
    });
    state.owner = tracked;
    lease = tracked.borrowUpTo({ max: 1 });
    const after = { held: tracked.held(), closeReason: tracked.close().reason, slots: lease.slots, granted: lease.granted };
    const release = lease.release();
    const closed = tracked.close();
    lease = null;
    const predicted = {
      releaseType: state.releaseType,
      keys: state.keys,
      heldDuring: state.heldDuring,
      closeReasonDuring: state.closeReasonDuring,
      after,
      release,
      closed: { ok: closed.ok, reason: closed.reason },
    };
    assert.equal(predicted.releaseType, 'function',
      `OBSERVED ${JSON.stringify(predicted)}: the complete result (with its release) exists before the guard proof returns`);
    assert.deepEqual(predicted.keys, ['descriptor', 'exclusive', 'granted', 'ports', 'release', 'resource', 'slots'],
      'with the complete raw grant shape');
    assert.equal(predicted.heldDuring, 0, 'and the loan is not registered before the proof');
    assert.equal(predicted.closeReasonDuring, 'active-acquisition', 'while the acquiring entry is still owned');
    assert.equal(predicted.after.held, 1, 'after the proof the loan is registered exactly once');
    assert.equal(predicted.after.closeReason, 'active-loans', 'and close reports the live loan instead');
    assert.equal(predicted.release, true, 'the same handle releases');
    assert.deepEqual(predicted.closed, { ok: true, reason: null }, 'and the owner then closes cleanly');
  } finally {
    try { lease?.release(); } catch { /* private-world cleanup only */ }
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

S.test('logical owner proof: recovery outcomes are recomputed for the current pass, never stale', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
  const fault = { armed: true };
  let sibling = null;
  let failedMarker = null;
  let failedOwnerFile = null;
  let originalBytes = null;
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
    const parentOf = assertLogical.fakeAncestorMap([[100, 1], [200, 100], [300, 100]]);
    const kill = () => {};
    const owner = { pid: 300, ppid: 100 };
    failedMarker = S.markerPath(descriptor.dir, descriptor.root.issuer, 1);
    failedOwnerFile = path.join(failedMarker, 'owner.json');
    const faults = { read: null };
    const shim = {
      ...fs,
      readFileSync(target, ...args) {
        if (faults.read && String(target) === faults.read.path) throw assertLogical.errnoError(faults.read.code, 'injected owner read failure');
        return fs.readFileSync(target, ...args);
      },
      rmSync(target, ...args) {
        if (fault.armed && String(target) === failedMarker) throw assertLogical.errnoError('EACCES', 'injected refusal of the failed-claim cleanup');
        return fs.rmSync(target, ...args);
      },
    };
    const blockerOwner = assertLogical.trackedOwner({ descriptor, owner: { pid: 200, ppid: 100 }, fsImpl: shim, kill, parentOf, sink: owners });
    sibling = S.borrowReservation(descriptor, { max: 1, kill, parentOf, owner: { pid: 200, ppid: 100 }, recoveryOwner: blockerOwner, fsImpl: shim });
    const tracked = assertLogical.trackedOwner({ descriptor, owner, fsImpl: shim, kill, parentOf, sink: owners });
    assertLogical.thrownBy(() => S.borrowReservation(descriptor, { max: 2, exact: true, owner, recoveryOwner: tracked, fsImpl: shim, kill, parentOf }));
    originalBytes = assertLogical.readMarkerBytes(failedOwnerFile);
    const holder = S.createPureLogicalMutationGuard({ poolDir: path.dirname(S.markerPath(descriptor.dir, descriptor.root.issuer, 0)) });
    const firstRow = () => { const snapshot = tracked.snapshotRecovery(); return snapshot.pending.length ? snapshot.pending[0] : null; };
    const before = firstRow();
 // (a) A foreign holder makes the pass BUSY.
    holder.tryRun(() => { tracked.retryFailedBorrows(); });
    const busyRow = firstRow();
 // (b) The holder is gone but the filesystem still refuses: the pass is really entered.
    tracked.retryFailedBorrows();
    const refusedRow = firstRow();
 // (c) The stamp is downgraded to a readable legacy record => foreign.
    fs.writeFileSync(failedOwnerFile, JSON.stringify({ ...JSON.parse(originalBytes), delegationVersion: 1 }));
    tracked.retryFailedBorrows();
    const foreignRow = firstRow();
 // (d) The own stamp is back but unreadable => refused/threw, never stale foreign.
    fs.writeFileSync(failedOwnerFile, originalBytes);
    fault.armed = false;
    faults.read = { path: failedOwnerFile, code: 'EACCES' };
    tracked.retryFailedBorrows();
    const unreadableRow = firstRow();
    faults.read = null;
    tracked.retryFailedBorrows();
    const drained = tracked.snapshotRecovery();
    const predicted = {
      before: before ? { attempts: before.attempts, outcome: before.outcome } : null,
      busy: busyRow ? { attempts: busyRow.attempts, outcome: busyRow.outcome } : null,
      refused: refusedRow ? { attempts: refusedRow.attempts, outcome: refusedRow.outcome } : null,
      foreign: foreignRow ? { attempts: foreignRow.attempts, outcome: foreignRow.outcome } : null,
      unreadable: unreadableRow ? { attempts: unreadableRow.attempts, outcome: unreadableRow.outcome } : null,
      drainedPending: drained.pending.length,
    };
    assert.equal(predicted.before.outcome, 'refused', `OBSERVED ${JSON.stringify(predicted)}: the initial failure is reported refused`);
    assert.deepEqual(predicted.busy, { attempts: 2, outcome: 'busy' },
      `OBSERVED ${JSON.stringify(predicted)}: a contended pass is counted once and reported busy`);
    assert.deepEqual(predicted.refused, { attempts: 3, outcome: 'refused' },
      `OBSERVED ${JSON.stringify(predicted)}: the next entered pass recomputes the outcome instead of keeping a stale busy`);
    assert.deepEqual(predicted.foreign, { attempts: 4, outcome: 'foreign' },
      `OBSERVED ${JSON.stringify(predicted)}: a readable legacy record is reported foreign`);
    assert.ok(['refused', 'threw'].includes(predicted.unreadable.outcome),
      `OBSERVED ${JSON.stringify(predicted)}: an unreadable read is refused/threw, never a stale foreign`);
    assert.equal(predicted.drainedPending, 0, 'and a healed world drains the claim');
  } finally {
    fault.armed = false;
    if (failedOwnerFile && originalBytes !== null && fs.existsSync(failedMarker)) fs.writeFileSync(failedOwnerFile, originalBytes);
    try { sibling?.release(); } catch { /* private-world cleanup only */ }
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

S.test('logical owner proof: unsupported versions refuse with one fixed actionable protocol message', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const secret = 'SECRET-VERSION-2';
  const owners = [];
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
    const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
    const kill = () => {};
    const owner = { pid: 300, ppid: 100 };
    const counts = { total: 0 };
    const counting = { ...fs };
    for (const method of ['realpathSync', 'readFileSync', 'writeFileSync', 'renameSync', 'mkdirSync', 'mkdtempSync', 'lstatSync', 'rmSync']) {
      const original = fs[method];
      if (typeof original !== 'function') continue;
      counting[method] = (...args) => { counts.total += 1; return original.apply(fs, args); };
    }
    const observed = {};
    for (const [label, value] of [['secret string', secret], ['numeric 99', 99], ['bigint', 2n]]) {
      counts.total = 0;
      const refusal = assertLogical.thrownBy(() => new S.DelegatedSlotBroker({
        descriptor: { ...descriptor, version: value }, owner, fsImpl: counting, kill, parentOf, mutationGuardFactory: S.pureMutationGuardFactory,
      }));
      observed[label] = {
        code: refusal && refusal.code ? refusal.code : null,
        message: refusal ? String(refusal.message) : null,
        work: counts.total,
      };
    }
    const malformed = assertLogical.thrownBy(() => S.decodeDescriptor(`{"version":2,"dir":"/tmp/${secret}",`));
 // Supplied non-descriptors (scalars, arrays, an object without the authority shape)
 // must all be refused with ONE fixed actionable message; an ordinary empty env string
 // is absence, not a malformed payload.
    const decoded = {};
    for (const encoded of ['false', '0', 'null', '""', '[]', '[1,2]', '{"version":2}']) {
      const refusal = assertLogical.thrownBy(() => S.decodeDescriptor(encoded));
      decoded[encoded] = { code: refusal && refusal.code ? refusal.code : null, message: refusal ? String(refusal.message) : null };
    }
    const absences = { empty: S.decodeDescriptor(''), nullValue: S.decodeDescriptor(null), undefinedValue: S.decodeDescriptor(undefined) };
    const predicted = {
      observed,
      decodeCode: malformed && malformed.code ? malformed.code : null,
      decodeMessage: malformed ? String(malformed.message) : null,
      decoded,
      absences,
    };
    for (const [label, entry] of Object.entries(observed)) {
      assert.equal(entry.code, CODE_DELEGATION_PROTOCOL, `OBSERVED ${JSON.stringify(predicted)}: ${label} is a protocol refusal`);
      assert.match(entry.message || '', /update (the )?(parent|worktree)/i,
        `OBSERVED ${JSON.stringify(predicted)}: ${label} must tell the operator to update the parent/worktree`);
      assert.equal((entry.message || '').includes(secret), false, `${label} never echoes the supplied value`);
      assert.equal(entry.work, 0, `${label} is refused before any filesystem work`);
    }
    assert.equal(predicted.decodeCode, CODE_DELEGATION_PROTOCOL,
      `OBSERVED ${JSON.stringify(predicted)}: malformed encoded JSON is a typed protocol refusal`);
    assert.equal((predicted.decodeMessage || '').includes(secret), false, 'and never echoes the raw payload');
    assert.deepEqual(absences, { empty: null, nullValue: null, undefinedValue: null },
      `OBSERVED ${JSON.stringify(predicted)}: an ordinary empty env string is absence, not a refusal`);
    const decodedMessages = new Set();
    for (const [encoded, entry] of Object.entries(predicted.decoded)) {
      assert.equal(entry.code, CODE_DELEGATION_PROTOCOL,
        `OBSERVED ${JSON.stringify(predicted)}: supplied ${encoded} is a typed protocol refusal`);
      decodedMessages.add(entry.message);
    }
    assert.equal(decodedMessages.size, 1,
      `OBSERVED ${JSON.stringify(predicted)}: every supplied non-descriptor shares ONE fixed message`);
    for (const [label, entry] of Object.entries(predicted.decoded)) {
      assert.match(entry.message || '', /update (the )?(parent|worktree)/i,
        `OBSERVED ${JSON.stringify(predicted)}: ${label} must tell the operator to update the parent/worktree`);
      assert.equal((entry.message || '').includes(secret), false, `${label} never echoes supplied content`);
    }
  } finally {
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Logical OWNER proof batch, part 3 (tests-only): three designs are pinned here BEFORE the
// final source correction. All of them reach real callees with the reviewed pure guard and
// private canonical worlds.
// ---------------------------------------------------------------------------



S.test('logical owner proof: deep declared coverage is copied and bound without any depth cap', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
  const grants = [];
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1, 2, 3]);
    const { root: deepRoot, leaf: deepLeaf } = assertLogical.deepCoverageChain();
    descriptor.reservationCoverage = deepRoot;
    const pristine = structuredClone(descriptor);
    const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
    const kill = () => {};
    const owner = { pid: 300, ppid: 100 };
    const poolDir = path.dirname(S.markerPath(descriptor.dir, descriptor.root.issuer, 0));
    const { shim, calls } = assertLogical.claimCountingFs(poolDir);
    const tracked = assertLogical.trackedOwner({ descriptor, owner, fsImpl: shim, kill, parentOf, sink: owners });
    const first = tracked.borrowUpTo({ max: 1 });
    grants.push(first);
    const originalLeaf = assertLogical.coverageNodeAt(first.resource.reservationCoverage).nested.leaf;
    const attempts = {};
    const attempt = (label, mutate) => { try { mutate(); attempts[label] = 'applied'; } catch (error) { attempts[label] = `refused:${error && error.name ? error.name : 'error'}`; } };
 // Independent deep mutations through the caller graph, the public view and the grant.
    attempt('caller', () => { deepLeaf.nested.leaf = 'MUTATED-CALLER'; });
    attempt('public', () => { assertLogical.coverageNodeAt(tracked.descriptor.reservationCoverage).nested.leaf = 'MUTATED-PUBLIC'; });
    attempt('grant', () => { assertLogical.coverageNodeAt(first.resource.reservationCoverage).nested.leaf = 'MUTATED-GRANT'; });
    const second = tracked.borrowUpTo({ max: 1 });
    grants.push(second);
 // The mismatch proof: only a depth-12 leaf of the declared coverage differs.
    const mismatch = assertLogical.reorderKeysDeep(pristine);
    const mismatchLeaf = assertLogical.coverageNodeAt(mismatch.reservationCoverage);
    mismatchLeaf.nested.leaf = 'MISMATCH';
    const beforeMismatch = { renames: calls.renames, writes: calls.writes };
    const mismatchRefusal = assertLogical.thrownBy(() => S.borrowReservation(mismatch, { max: 1, owner, recoveryOwner: tracked, fsImpl: shim, kill, parentOf }));
    const mismatchPublished = { renames: calls.renames - beforeMismatch.renames, writes: calls.writes - beforeMismatch.writes };
 // Order-independent value-equality: the same values in a different key order still bind.
    const reordered = { ...assertLogical.reorderKeysDeep(pristine), dir: pristine.dir };
    const control = S.borrowReservation(reordered, { max: 1, owner, recoveryOwner: tracked, fsImpl: shim, kill, parentOf });
    grants.push(control);
    const predicted = {
      originalLeaf,
      nextLeaf: assertLogical.coverageNodeAt(second.resource.reservationCoverage).nested.leaf,
      attempts,
      callerLeafFrozen: Object.isFrozen(deepLeaf.nested),
      callerDeepFrozen: Object.isFrozen(deepLeaf),
      mismatchCode: mismatchRefusal && mismatchRefusal.code ? mismatchRefusal.code : null,
      mismatchPublished,
      controlGranted: control.granted,
    };
    assert.equal(predicted.callerLeafFrozen, false,
      `OBSERVED ${JSON.stringify(predicted)}: the caller's deep coverage graph is never frozen by the owner`);
    assert.equal(predicted.callerDeepFrozen, false, 'nor any level of it');
    assert.equal(predicted.attempts.caller, 'applied', 'and the caller can still mutate it');
    assert.equal(predicted.nextLeaf, originalLeaf,
      `OBSERVED ${JSON.stringify(predicted)}: every level of the private coverage is an independent copy — no depth cap, no truncation`);
    assert.equal(predicted.mismatchCode, CODE_BORROW_RECOVERY_OWNER,
      `OBSERVED ${JSON.stringify(predicted)}: a depth-12 declared-coverage difference is part of the binding`);
    assert.deepEqual(predicted.mismatchPublished, { renames: 0, writes: 0 }, 'with zero canonical publication');
    assert.equal(predicted.controlGranted, 1,
      `OBSERVED ${JSON.stringify(predicted)}: the same values in a different key order still bind`);
  } finally {
    for (const grant of grants) { try { grant?.release(); } catch { /* private-world cleanup only */ } }
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

S.test('logical owner proof: a real grant exposes no internal claim record or loan container', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
  let grant = null;
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
    const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
    const kill = () => {};
    const tracked = assertLogical.trackedOwner({ descriptor, owner: { pid: 300, ppid: 100 }, fsImpl: fs, kill, parentOf, sink: owners });
    grant = tracked.borrowUpTo({ max: 1 });
 // Walk the reachable object graph (bounded) looking for internal containers / records /
 // private closures. Only the returned `release` closure is part of the contract.
    const findings = [];
    const seen = new Set();
    const walk = (value, path, depth) => {
      if (!value || typeof value !== 'object' || depth > 6 || seen.has(value)) return;
      seen.add(value);
      for (const symbol of Object.getOwnPropertySymbols(value)) findings.push(`${path || '<root>'}:symbol:${String(symbol.description || symbol)}`);
      if (value instanceof Map || value instanceof Set || value instanceof WeakMap || value instanceof WeakSet) {
        findings.push(`${path || '<root>'}:container:${value.constructor.name}`);
      }
      for (const key of Object.keys(value)) {
        const entry = value[key];
        if (typeof entry === 'function') {
          if (!(path === '' && key === 'release')) findings.push(`${path || '<root>'}:function:${key}`);
          continue;
        }
        walk(entry, `${path}.${key}`, depth + 1);
      }
    };
    walk(grant, '', 0);
    const predicted = {
      keys: Object.keys(grant).sort(),
      symbols: Object.getOwnPropertySymbols(grant).map((symbol) => String(symbol.description || symbol)),
      findings,
    };
    assert.deepEqual(predicted.keys, ['descriptor', 'exclusive', 'granted', 'ports', 'release', 'resource', 'slots'],
      `OBSERVED ${JSON.stringify(predicted)}: the public raw grant shape is exactly the seven contract fields`);
    assert.deepEqual(predicted.symbols, [],
      `OBSERVED ${JSON.stringify(predicted)}: a grant carries no symbol-keyed internal record`);
    assert.deepEqual(predicted.findings, [],
      `OBSERVED ${JSON.stringify(predicted)}: nothing reachable from a grant exposes a claim record, a loan container or a private closure`);
    assert.equal(typeof grant.release, 'function', 'the returned release closure itself is part of the contract');
  } finally {
    try { grant?.release(); } catch { /* private-world cleanup only */ }
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

S.test('logical owner proof: caller nested metadata stays mutable and independent of every owner view', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
  const grants = [];
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
 // Unknown nested metadata attached to the retained graphs: root, a slot record, the issuer.
    const metadata = {
      root: { note: 'root-meta', nested: { deep: true } },
      slot: { note: 'slot-meta', nested: { deep: true } },
      issuer: { note: 'issuer-meta', nested: { deep: true } },
    };
    descriptor.root.metadata = metadata.root;
    descriptor.root.slots[0].metadata = metadata.slot;
    descriptor.root.issuer.metadata = metadata.issuer;
    const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
    const kill = () => {};
    const tracked = assertLogical.trackedOwner({ descriptor, owner: { pid: 300, ppid: 100 }, fsImpl: fs, kill, parentOf, sink: owners });
    const grant = tracked.borrowUpTo({ max: 1 });
    grants.push(grant);
    const frozen = {
      root: Object.isFrozen(metadata.root),
      rootNested: Object.isFrozen(metadata.root.nested),
      slot: Object.isFrozen(metadata.slot),
      slotNested: Object.isFrozen(metadata.slot.nested),
      issuer: Object.isFrozen(metadata.issuer),
      issuerNested: Object.isFrozen(metadata.issuer.nested),
    };
    const writes = {};
    const attempt = (label, mutate) => { try { mutate(); writes[label] = 'applied'; } catch (error) { writes[label] = `refused:${error && error.name ? error.name : 'error'}`; } };
 // Views may deep-copy the metadata or drop it; either way they must not reach the caller's graph.
    attempt('publicRoot', () => { tracked.descriptor.root.metadata.nested.deep = 'public'; });
    attempt('publicIssuer', () => { tracked.descriptor.root.issuer.metadata.nested.deep = 'public'; });
    attempt('grantSlot', () => { grant.descriptor.root.slots[0].metadata.nested.deep = 'grant'; });
    const callerLeafBefore = metadata.root.nested.deep;
    attempt('caller', () => { metadata.root.nested.deep = 'caller'; });
    const predicted = { frozen, writes, callerLeafBefore, callerLeafAfter: metadata.root.nested.deep };
    for (const [label, value] of Object.entries(predicted.frozen)) {
      assert.equal(value, false,
        `OBSERVED ${JSON.stringify(predicted)}: the caller's ${label} metadata is never frozen by the owner`);
    }
    assert.equal(predicted.callerLeafBefore, true,
      `OBSERVED ${JSON.stringify(predicted)}: public/grant view mutations never reach the caller's retained metadata`);
    assert.equal(predicted.callerLeafAfter, 'caller', 'while the caller can still mutate its own graph');
  } finally {
    for (const entry of grants) { try { entry?.release(); } catch { /* private-world cleanup only */ } }
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

S.test('logical owner proof: an unknown acquisition post-proof is a typed guard cleanup with a retained claim', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
 // The proof turns non-boolean AFTER the acquisition callback returned successfully.
  const state = assertLogical.proofState({ arm: true, flags: { closePending: false } });
  let lease = null;
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
    const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
    const kill = () => {};
    const markerDir = S.markerPath(descriptor.dir, descriptor.root.issuer, 0);
    const tracked = assertLogical.trackedOwner({
      descriptor, owner: { pid: 300, ppid: 100 }, kill, parentOf,
      mutationGuardFactory: ({ poolDir }) => assertLogical.proofGuard({ poolDir, state }), sink: owners,
    });
    const thrown = assertLogical.thrownBy(() => { lease = tracked.borrowUpTo({ max: 1 }); });
    const recovery = tracked.snapshotRecovery();
    const during = {
      code: thrown && thrown.code ? thrown.code : null,
      message: thrown ? String(thrown.message) : null,
      isExhausted: Boolean(thrown) && thrown.code === CODE_LOGICAL_EXHAUSTED,
      isBusy: Boolean(thrown) && thrown.code === CODE_LOGICAL_MUTATION_BUSY,
      held: tracked.held(),
      pendingRows: recovery.pending.length,
      pendingClaims: recovery.pending.length ? recovery.pending[0].claims : null,
      guardPending: recovery.guardPending,
      markerPresent: fs.existsSync(path.join(markerDir, 'owner.json')),
    };
    state.healed = true;
    tracked.retryFailedBorrows();
    const healed = {
      pendingRows: tracked.snapshotRecovery().pending.length,
      guardPending: tracked.snapshotRecovery().guardPending,
      markerPresent: fs.existsSync(path.join(markerDir, 'owner.json')),
    };
    const predicted = { during, healed };
    assert.equal(during.code, CODE_GUARD_CLEANUP,
      `OBSERVED ${JSON.stringify(predicted)}: an unknown acquisition post-proof is the typed guard-cleanup code`);
    assert.equal(during.isExhausted, false, 'never a resource-exhaustion code the exact acquire would retry');
    assert.equal(during.isBusy, false, 'and never a contention code');
    assert.equal(during.held, 0, 'no loan is handed off on an unproven teardown');
    assert.equal(during.pendingRows, 1, 'the published claim is retained as a backstop');
    assert.equal(during.pendingClaims, 1, 'with its claim counted');
    assert.equal(during.guardPending, true, 'and the uncertainty is reported as guardPending');
    assert.equal(during.markerPresent, true, 'the canonical marker really exists on disk');
    assert.equal(healed.pendingRows, 0, 'a healed positive proof drains the retained claim');
    assert.equal(healed.guardPending, false, 'and clears the uncertainty');
    assert.equal(healed.markerPresent, false, 'removing the marker exactly once');
  } finally {
    state.arm = false;
    state.healed = true;
    try { lease?.release(); } catch { /* private-world cleanup only */ }
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

S.test('logical owner proof: an unreadable close proof refuses guard-uncertain instead of throwing', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
  const state = assertLogical.unreadableProofState();
  let grant = null;
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
    const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
    const kill = () => {};
    const tracked = assertLogical.trackedOwner({
      descriptor, owner: { pid: 300, ppid: 100 }, kill, parentOf,
      mutationGuardFactory: ({ poolDir }) => assertLogical.unreadableProofGuard({ poolDir, state }), sink: owners,
    });
    grant = tracked.borrowUpTo({ max: 1 });
    assert.equal(grant.release(), true, 'the healthy release completes before the proof is made unreadable');
 // No loans and no acquisition are live now, so close() reaches the proof itself.
    state.pending = true;
    state.unreadable = true;
 // Each invocation is captured without ever letting a throw escape this fixture.
    const callClose = () => {
      try {
        const result = tracked.close();
        return { ok: result.ok, reason: result.reason, error: null };
      } catch (error) {
        return { ok: null, reason: null, error: String(error && error.message ? error.message : error) };
      }
    };
    const first = callClose();
    const second = callClose();
    const predicted = {
      first,
      second,
      replacedPrimary: first.error === String(state.primary.message) || second.error === String(state.primary.message),
    };
    assert.equal(predicted.first.error, null,
      `OBSERVED ${JSON.stringify(predicted)}: close() is non-throwing even when the proof result is unreadable`);
    assert.equal(predicted.second.error, null,
      `OBSERVED ${JSON.stringify(predicted)}: and stays non-throwing on every later invocation`);
    assert.equal(predicted.replacedPrimary, false, 'the raw frozen primary never escapes in its place');
    assert.deepEqual({ ok: predicted.first.ok, reason: predicted.first.reason }, { ok: false, reason: 'guard-uncertain' },
      `OBSERVED ${JSON.stringify(predicted)}: an unreadable close proof refuses typed instead of terminal`);
    assert.deepEqual({ ok: predicted.second.ok, reason: predicted.second.reason }, { ok: false, reason: 'guard-uncertain' },
      `OBSERVED ${JSON.stringify(predicted)}: and the owner stays usable rather than terminal`);
 // Heal with a positive proof: the owner closes cleanly afterwards.
    state.unreadable = false;
    state.healed = true;
    const closed = tracked.close();
    assert.deepEqual({ ok: closed.ok, reason: closed.reason }, { ok: true, reason: null },
      `OBSERVED ${JSON.stringify(predicted)}: a healed positive proof allows the terminal close`);
    grant = null;
  } finally {
    state.unreadable = false;
    state.healed = true;
    try { grant?.release(); } catch { /* private-world cleanup only */ }
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

S.test('logical owner proof: an unreadable teardown proof keeps the same loan and never throws', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
  const state = assertLogical.unreadableProofState();
  let lease = null;
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
    const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
    const kill = () => {};
    const markerDir = S.markerPath(descriptor.dir, descriptor.root.issuer, 0);
    const tracked = assertLogical.trackedOwner({
      descriptor, owner: { pid: 300, ppid: 100 }, kill, parentOf,
      mutationGuardFactory: ({ poolDir }) => assertLogical.unreadableProofGuard({ poolDir, state }), sink: owners,
    });
    lease = tracked.borrowUpTo({ max: 1 });
 // First release observes the pending proof and keeps the loan.
    state.pending = true;
    const firstRelease = lease.release();
 // Second release must repair teardown, but the proof result itself is unreadable.
    state.unreadable = true;
    const thrownOnRelease = assertLogical.thrownBy(() => lease.release());
    const during = {
      firstRelease,
      thrown: thrownOnRelease ? String(thrownOnRelease.message) : null,
      replacedPrimary: thrownOnRelease === state.primary,
      held: tracked.held(),
      guardPending: tracked.snapshotRecovery().guardPending,
      markerPresent: fs.existsSync(path.join(markerDir, 'owner.json')),
    };
 // Healed positive proof: the SAME owner retains the loan until the same handle completes.
    state.unreadable = false;
    state.healed = true;
    const completed = lease.release();
    const after = { held: tracked.held(), guardPending: tracked.snapshotRecovery().guardPending };
    const predicted = { during, completed, after };
    assert.equal(predicted.during.firstRelease, false, 'the first release keeps the loan while the proof is pending');
    assert.equal(predicted.during.thrown, null,
      `OBSERVED ${JSON.stringify(predicted)}: release() stays non-throwing when the teardown result is unreadable`);
    assert.equal(predicted.during.replacedPrimary, false, 'and never surfaces the raw frozen primary');
    assert.equal(predicted.during.held, 1,
      `OBSERVED ${JSON.stringify(predicted)}: the same owner retains the loan through the unreadable proof`);
    assert.equal(predicted.during.guardPending, true, 'reporting the uncertainty rather than a false success');
    assert.equal(predicted.completed, true, 'and the same handle completes once the proof is positive again');
    assert.deepEqual(predicted.after, { held: 0, guardPending: false },
      `OBSERVED ${JSON.stringify(predicted)}: after healing, nothing is retained`);
  } finally {
    state.unreadable = false;
    state.healed = true;
    try { lease?.release(); } catch { /* private-world cleanup only */ }
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});