'use strict';
const S = require('../state');
const assertLogical = require('../parts/01-assert-logical');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const CODE_DELEGATION_PROTOCOL = 'TEST_RESOURCE_ADMISSION_DELEGATION_PROTOCOL';
const CODE_LOGICAL_EXHAUSTED = 'TEST_RESOURCE_ADMISSION_LOGICAL_EXHAUSTED';
const F_ADMIT_TIMEOUT_CODE = 'TEST_RESOURCE_ADMISSION_TIMEOUT';
const F_ADMIT_TIMEOUT_MESSAGE = 'nested slot reservation is exhausted';



// Group 3 — a frozen primary escaping after publication: exact identity, one same-token
// cleanup, no outer repeat, and unproved teardown reported independently of the code.
S.test('logical owner correction: a frozen primary escaping after publication is retained once under the same token', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
  const fault = { armed: true };
  const refusals = { count: 0 };
  const removals = { count: 0 };
  const tokenWitness = { cleanups: 0, valid: 0, outsideToken: 0 };
 // Case-scope on purpose: `finally` heals the SAME object it must not lose, and holds
 // the raw guard handles it has to drain.
  const guardState = { lost: false, healed: false, guardOnly: false, activeToken: null };
  let guardHandle = null;
  const controlDir = fs.realpathSync(assertLogical.makeTmpDir());
  const controlFault = { armed: true };
  const controlRefusals = { count: 0 };
  let controlOwner = null;
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
    const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
    const kill = () => {};
    const slotZero = S.markerPath(descriptor.dir, descriptor.root.issuer, 0);
    const shim = {
      ...fs,
      rmSync(target, ...args) {
        if (String(target) === slotZero && fault.armed) {
 // Witness the opaque token of the initial cleanup pass WITHOUT asserting here.
          if (guardState.activeToken === null) tokenWitness.outsideToken += 1;
          else {
            tokenWitness.cleanups += 1;
            try { guardHandle.assertCurrent(guardState.activeToken); tokenWitness.valid += 1; } catch { /* recorded as invalid */ }
          }
          refusals.count += 1;
          throw assertLogical.errnoError('EACCES', 'injected refusal of the retained-claim cleanup');
        }
        if (String(target) === slotZero) removals.count += 1;
        return fs.rmSync(target, ...args);
      },
    };
    guardHandle = assertLogical.createLostConfirmationOnThrowGuard({ poolDir: path.dirname(slotZero), state: guardState });
    const tracked = assertLogical.trackedOwner({
      descriptor, owner: { pid: 300, ppid: 100 }, fsImpl: shim, kill, parentOf,
      mutationGuardFactory: () => guardHandle,
      sink: owners,
    });
    const { primary, signal, reads } = assertLogical.frozenPrimaryAfterPublication(slotZero);
    const thrown = assertLogical.thrownBy(() => tracked.borrowUpTo({ max: 1, signal }));
    const snapshot = tracked.snapshotRecovery();
    const row = snapshot.pending.length ? snapshot.pending[0] : null;
 // A pending guard must refuse the next guarded operation even though it is "healed":
 // only an explicit retryTeardown() may reopen it.
    const refusedWhilePending = assertLogical.thrownBy(() => tracked.borrowUpTo({ max: 1 }));
    const predicted = {
      identity: thrown === primary,
      frozen: Object.isFrozen(thrown),
      code: thrown && thrown.code ? thrown.code : null,
      refusals: refusals.count,
      removals: removals.count,
      pending: snapshot.pending.length,
      claims: row ? row.claims : null,
      guardPending: snapshot.guardPending,
      reads: reads.count,
      tokenCleanups: tokenWitness.cleanups,
      tokenValid: tokenWitness.valid,
      outsideTokenCleanups: tokenWitness.outsideToken,
      refusedWhilePendingCode: refusedWhilePending && refusedWhilePending.code ? refusedWhilePending.code : null,
    };
    assert.equal(predicted.identity, true,
      `the exact frozen primary must escape unchanged; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.frozen, true, 'the primary is never replaced or thawed');
    assert.equal(predicted.tokenCleanups, 1,
      `exactly one initial cleanup runs, and it runs under the live opaque token; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.tokenValid, 1,
      `that cleanup presents the CURRENT token (assertCurrent succeeds inside it); source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.outsideTokenCleanups, 0,
      `no cleanup is attempted outside a token; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.refusals, 1,
      `exactly one initial cleanup pass runs under the same token (no outer repeat); source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.pending, 1,
      `the published claim stays owned after the failure; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.claims, 1, 'the owned attempt counts its retained claim');
    assert.equal(predicted.guardPending, true,
      `unproved teardown is reported independently of the error code; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.refusedWhilePendingCode, 'TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_CLEANUP',
      `a pending guard refuses the next guarded operation until an explicit retryTeardown; source-predicted state ${JSON.stringify(predicted)}`);
 // Healing + disarm drains the owned claim exactly once.
    fault.armed = false;
    guardState.healed = true;
    tracked.retryFailedBorrows();
    const drained = tracked.snapshotRecovery();
    const drainedPredicted = { pending: drained.pending.length, guardPending: drained.guardPending, removals: removals.count };
    assert.deepEqual({ pending: drainedPredicted.pending, guardPending: drainedPredicted.guardPending }, { pending: 0, guardPending: false },
      `a healed guard lets failed-only recovery drain the owned claim; source-predicted state ${JSON.stringify(drainedPredicted)}`);
    assert.equal(drainedPredicted.removals, 1,
      `the owned claim is removed exactly once; source-predicted state ${JSON.stringify(drainedPredicted)}`);

 // Healthy-rollback control: same frozen primary, healthy guard, same exact identity
 // and still exactly one initial cleanup pass.
    const controlDescriptor = assertLogical.nestedDescriptor(controlDir, [0, 1]);
    const controlSlot = S.markerPath(controlDescriptor.dir, controlDescriptor.root.issuer, 0);
    const controlShim = {
      ...fs,
      rmSync(target, ...args) {
        if (String(target) === controlSlot && controlFault.armed) {
          controlRefusals.count += 1;
          throw assertLogical.errnoError('EACCES', 'injected refusal of the retained-claim cleanup');
        }
        return fs.rmSync(target, ...args);
      },
    };
    controlOwner = assertLogical.trackedOwner({
      descriptor: controlDescriptor, owner: { pid: 300, ppid: 100 }, fsImpl: controlShim, kill, parentOf, sink: owners,
    });
    const { primary: controlPrimary, signal: controlSignal } = assertLogical.frozenPrimaryAfterPublication(controlSlot);
    const controlThrown = assertLogical.thrownBy(() => controlOwner.borrowUpTo({ max: 1, signal: controlSignal }));
    const controlPredicted = {
      identity: controlThrown === controlPrimary,
      refusals: controlRefusals.count,
      guardPending: controlOwner.snapshotRecovery().guardPending,
    };
    assert.equal(controlPredicted.identity, true, `the healthy-rollback control keeps the exact primary; source-predicted state ${JSON.stringify(controlPredicted)}`);
    assert.equal(controlPredicted.refusals, 1, `and still runs exactly one initial cleanup pass; source-predicted state ${JSON.stringify(controlPredicted)}`);
    assert.equal(controlPredicted.guardPending, false, 'a healthy rollback never reports guardPending');
  } finally {
 // Heal and disarm FIRST, then drain every owner and raw guard, then drop the worlds.
    guardState.healed = true;
    guardState.activeToken = null;
    fault.armed = false;
    controlFault.armed = false;
    try { guardHandle?.retryTeardown(); } catch { /* private-world cleanup only */ }
    try { controlOwner?.retryFailedBorrows(); } catch { /* private-world cleanup only */ }
    try { controlOwner?.close(); } catch { /* private-world cleanup only */ }
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(controlDir, { recursive: true, force: true });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// Group 4 — two independent failed entries, reentrant recovery, no double removal.
S.test('logical owner correction: two independent failed entries reconcile reentrantly without double removal', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
  const parentOf = assertLogical.fakeAncestorMap([[100, 1], [200, 100], [300, 100], [400, 100]]);
  const kill = () => {};
  const owner = { pid: 300, ppid: 100 };
  let blockerOwner = null;
  let blocker = null;
  let replacement = null;
 // `fault.paths` is the mutable REFUSAL set (healed piecewise); `ownerClaimPaths` is the
 // constant counting set, and only this owner's own stamps are ever refused or counted.
  const fault = { paths: new Set() };
  const hook = { armed: false, fired: 0, afterNested: null, replacementGrant: null, replacementBytes: null, replacementError: null };
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
    const slotZero = S.markerPath(descriptor.dir, descriptor.root.issuer, 0);
    const slotOne = S.markerPath(descriptor.dir, descriptor.root.issuer, 1);
    const ownerClaimPaths = new Set([slotZero, slotOne]);
    fault.paths = new Set([slotZero, slotOne]);
    const removals = new Map();
    const stampPidAt = (markerDir) => {
      try { return JSON.parse(fs.readFileSync(path.join(String(markerDir), 'owner.json'), 'utf8')).pid; } catch { return null; }
    };
    const shim = {
      ...fs,
      rmSync(target, ...args) {
        const key = String(target);
 // The pid/filter witness is captured BEFORE the call: only this owner's own
 // failed claims (pid 300) are ever refused or counted, so the independent blocker
 // (pid 200) and a replacement (pid 400) always release for real.
        const ownerClaim = ownerClaimPaths.has(key) && stampPidAt(key) === owner.pid;
        if (ownerClaim && fault.paths.has(key)) throw assertLogical.errnoError('EACCES', 'injected refusal of a retained owner-300 claim cleanup');
        const result = fs.rmSync(target, ...args);
 // ... and the removal is counted ONLY once the filesystem call returned positively.
        if (ownerClaim) removals.set(key, (removals.get(key) || 0) + 1);
        return result;
      },
    };
    blockerOwner = assertLogical.trackedOwner({ descriptor, owner: { pid: 200, ppid: 100 }, fsImpl: shim, kill, parentOf, sink: owners });
    blocker = S.borrowReservation(descriptor, {
      max: 1, kill, parentOf, owner: { pid: 200, ppid: 100 }, recoveryOwner: blockerOwner, fsImpl: shim,
    });
 // Reentrant recovery hook: fires BEFORE the underlying lock is entered, i.e. while
 // the outer pass has already latched entry A busy. Observations only inside it.
    const mutationGuardFactory = ({ poolDir }) => {
      const inner = S.createPureLogicalMutationGuard({ poolDir });
      return {
        poolDir: inner.poolDir,
        tryRun(callback) {
          if (hook.armed && hook.fired === 0) {
            hook.fired += 1;
            hook.busySnapshot = tracked.snapshotRecovery();
            tracked.retryFailedBorrows();
            hook.afterNested = tracked.snapshotRecovery();
            const replacementOwnerIdentity = { pid: 400, ppid: 100 };
            const replacementBroker = new S.DelegatedSlotBroker({
              descriptor, owner: replacementOwnerIdentity, fsImpl: shim, kill, parentOf, mutationGuardFactory: S.pureMutationGuardFactory,
            });
            owners.push(replacementBroker);
            try {
              replacement = S.borrowReservation(descriptor, {
                max: 1, owner: replacementOwnerIdentity, recoveryOwner: replacementBroker, fsImpl: shim, kill, parentOf,
              });
              hook.replacementGrant = { granted: replacement.granted, slots: [...replacement.slots] };
              hook.replacementBytes = assertLogical.readMarkerBytes(path.join(slotZero, 'owner.json'));
            } catch (error) {
              hook.replacementError = String(error && error.message);
            }
          }
          return inner.tryRun(callback);
        },
        assertCurrent: (token) => inner.assertCurrent(token),
        snapshot: () => inner.snapshot(),
        retryTeardown: () => inner.retryTeardown(),
        close: () => inner.close(),
      };
    };
    const tracked = assertLogical.trackedOwner({ descriptor, owner, fsImpl: shim, kill, parentOf, mutationGuardFactory, sink: owners });
 // Entry A: partial exact two-slot borrow (only slot 1 claimable), cleanup refused.
    const failureA = assertLogical.thrownBy(() => S.borrowReservation(descriptor, {
      max: 2, exact: true, owner, recoveryOwner: tracked, fsImpl: shim, kill, parentOf,
    }));
    assert.equal(failureA && failureA.code ? failureA.code : null, CODE_LOGICAL_EXHAUSTED, 'entry A fails as genuine exhaustion');
    assert.equal(blocker.release(), true, 'the unrelated blocker releases its own pid-200 claim');
 // Entry B: the next exact two-slot attempt reconciles A first, then claims slot 0 and
 // fails the same way (slot 1 is still held by A's refused claim).
    const failureB = assertLogical.thrownBy(() => S.borrowReservation(descriptor, {
      max: 2, exact: true, owner, recoveryOwner: tracked, fsImpl: shim, kill, parentOf,
    }));
    assert.equal(failureB && failureB.code ? failureB.code : null, CODE_LOGICAL_EXHAUSTED, 'entry B fails as genuine exhaustion');
    const before = tracked.snapshotRecovery();
    const idsBefore = before.pending.map((row) => row.attemptId);
 // Heal only B's side (slot 0) and keep A refused (slot 1), then run the outer pass with
 // the reentrance hook armed.
    fault.paths = new Set([slotOne]);
    hook.armed = true;
    tracked.retryFailedBorrows();
    const after = tracked.snapshotRecovery();
 // Every observation is collected BEFORE the first assertion, so one wrong count cannot
 // hide the nested-pass witness.
    const predicted = {
      beforeCount: before.pending.length,
      beforeIds: idsBefore,
      beforeAttempts: before.pending.map((row) => row.attempts),
      fired: hook.fired,
      nestedIds: hook.afterNested ? hook.afterNested.pending.map((row) => row.attemptId) : null,
      nestedCount: hook.afterNested ? hook.afterNested.pending.length : null,
      afterIds: after.pending.map((row) => row.attemptId),
      afterAttempts: after.pending.map((row) => row.attempts),
      slotZeroRemovals: removals.get(slotZero) || 0,
      slotOneRemovals: removals.get(slotOne) || 0,
      busyRows: hook.busySnapshot
        ? hook.busySnapshot.pending.map((row) => ({ id: row.attemptId, attempts: row.attempts, outcome: row.outcome }))
        : null,
      replacementGrant: hook.replacementGrant,
      replacementBytes: hook.replacementBytes,
      replacementError: hook.replacementError,
    };
    assert.equal(predicted.beforeCount, 2,
      `two independent failed entries are owned; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(new Set(predicted.beforeIds).size, 2, 'their ids are independent');
    assert.deepEqual(predicted.beforeAttempts, [2, 1],
      `truthful recovery counts: A was cleaned once initially and once before B's admission, B once; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.fired, 1, 'the reentrance hook fired exactly once, before the underlying lock');
    const busyA = (predicted.busyRows || []).find((row) => row.id === idsBefore[0]);
    assert.ok(busyA, 'the reentrant inspection observed the outer pass mid-flight');
    assert.equal(busyA.attempts, 3,
      `OBSERVED ${JSON.stringify(predicted)}: the reentrant inspection never increments the busy entry again`);
    assert.equal(busyA.outcome, 'refused',
      `OBSERVED ${JSON.stringify(predicted)}: and never overwrites the outcome stored by the outer pass`);
    assert.equal(predicted.nestedCount, 1,
      `the nested pass completes another entry while A is latched busy; source-predicted state ${JSON.stringify(predicted)}`);
    assert.deepEqual(predicted.nestedIds, [idsBefore[0]],
      `and the entry it drains is B — leaving the busy A as the survivor; source-predicted state ${JSON.stringify(predicted)}`);
    assert.deepEqual(predicted.afterIds, [idsBefore[0]],
      `only A survives the outer pass; source-predicted state ${JSON.stringify(predicted)}`);
    assert.deepEqual(predicted.afterAttempts, [3],
      `the outer invocation counts once for A even though the nested pass skipped it busy; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.slotZeroRemovals, 1,
      `B is removed exactly once, never re-released by the stale outer iteration; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.replacementError, null,
      `a replacement published mid-recovery must really be granted; source-predicted state ${JSON.stringify(predicted)}`);
    assert.ok(predicted.replacementGrant && predicted.replacementGrant.granted === 1 && predicted.replacementGrant.slots.length === 1,
      `and it must carry its real grant; source-predicted state ${JSON.stringify(predicted)}`);
    assert.notEqual(predicted.replacementBytes, null,
      `with its own bytes on disk; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(assertLogical.readMarkerBytes(path.join(slotZero, 'owner.json')), predicted.replacementBytes,
      'the replacement survives byte-exact through the stale outer iteration');
 // Later heal: the remaining refusal (A) is removed exactly once too.
    fault.paths = new Set();
    tracked.retryFailedBorrows();
    const drained = tracked.snapshotRecovery();
    assert.equal(drained.pending.length, 0,
      `the remaining refusal is drained once the world heals; source-predicted state ${JSON.stringify(drained)}`);
    assert.equal(predicted.slotOneRemovals === 0 && removals.get(slotOne) === 1, true,
      `A is removed exactly once, and never before it healed; source-predicted state ${JSON.stringify({ predicted, after: removals.get(slotOne) || 0 })}`);
  } finally {
    fault.paths = new Set();
    try { replacement?.release(); } catch { /* private-world cleanup only */ }
    try { blocker?.release(); } catch { /* private-world cleanup only */ }
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Logical OWNER correction matrix, part 2 (tests-only; authored RED where the spec
// edge is uncovered). Same private canonical worlds, fake-alive owners, fake ancestry
// and reviewed pure guard; no native backend, no child, no port, no process exit.
// ---------------------------------------------------------------------------

// Matrix 1 — producer tags are strictly numeric, and the ACTUAL on-disk stamp version
// is revalidated (a copied descriptor tag/tag never stands in for the record).
S.test('logical owner correction: producer tags are strictly numeric and on-disk stamp versions are revalidated', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
 // The provided owner mirrors the ACTUAL physical record's identity (pid 100 / ppid 1 /
 // its nonce and since), so the only thing under test is the tag and never an unrelated
 // identity mismatch a control could be rejected for.
    const physicalSince = new Date().toISOString();
    const physical = { pid: 100, ppid: 1, delegationNonce: 'a'.repeat(32), since: physicalSince, resource: { memoryBytes: 512 } };
    const issuer = { pid: physical.pid, ppid: physical.ppid, delegationNonce: physical.delegationNonce, since: physicalSince };
    const grantFor = (records) => ({ slots: [{ records }], resource: { cpuSlots: records.length, memoryBytes: 512 * records.length } });
    const accepted = assertLogical.thrownBy(() => S.descriptorFromGrant({
      dir: descriptor.dir, grant: grantFor([{ slot: 0, record: { ...physical, delegationVersion: 2 } }]), owner: issuer,
    }));
    const descriptorFromStrict = accepted === null
      ? S.descriptorFromGrant({ dir: descriptor.dir, grant: grantFor([{ slot: 0, record: { ...physical, delegationVersion: 2 } }]), owner: issuer })
      : null;
    const refusals = {
      missing: assertLogical.thrownBy(() => S.descriptorFromGrant({ dir: descriptor.dir, grant: grantFor([{ slot: 0, record: { ...physical } }]), owner: issuer })),
      legacy: assertLogical.thrownBy(() => S.descriptorFromGrant({ dir: descriptor.dir, grant: grantFor([{ slot: 0, record: { ...physical, delegationVersion: 1 } }]), owner: issuer })),
      string: assertLogical.thrownBy(() => S.descriptorFromGrant({ dir: descriptor.dir, grant: grantFor([{ slot: 0, record: { ...physical, delegationVersion: '2' } }]), owner: issuer })),
      mixed: assertLogical.thrownBy(() => S.descriptorFromGrant({
        dir: descriptor.dir,
        grant: grantFor([{ slot: 0, record: { ...physical, delegationVersion: 2 } }, { slot: 1, record: { ...physical, delegationVersion: 1 } }]),
        owner: issuer,
      })),
    };
    const producer = {
      accepted: descriptorFromStrict !== null,
      version: descriptorFromStrict ? descriptorFromStrict.version : null,
      tags: descriptorFromStrict ? descriptorFromStrict.root.slots.map((slot) => slot.delegationVersion) : null,
      codes: Object.fromEntries(Object.entries(refusals).map(([label, error]) => [label, error && error.code ? error.code : null])),
    };
    assert.equal(producer.accepted, true, `a numeric delegationVersion 2 record is accepted; source-predicted state ${JSON.stringify(producer)}`);
    assert.equal(producer.version, S.VERSION, 'the produced descriptor carries the module VERSION');
    assert.deepEqual(producer.tags, [2], 'numeric tags are preserved as numbers, never coerced');
    assert.deepEqual(producer.codes, {
      missing: CODE_DELEGATION_PROTOCOL,
      legacy: CODE_DELEGATION_PROTOCOL,
      string: CODE_DELEGATION_PROTOCOL,
      mixed: CODE_DELEGATION_PROTOCOL,
    }, `missing, legacy, string and mixed tags all refuse as protocol errors (no Number coercion); source-predicted state ${JSON.stringify(producer)}`);

 // The ACTUAL record on disk is what matters: the descriptor's own numeric version/tag
 // must not launder a wrong on-disk stamp (these checks read the filesystem by nature).
    const ownerFile = path.join(descriptor.dir, '0', 'owner.json');
    const originalRecord = fs.readFileSync(ownerFile, 'utf8');
    try {
      const onDisk = {};
      for (const [label, value] of [['string', '2'], ['legacy', 1], ['missing', undefined]]) {
        const record = JSON.parse(originalRecord);
        if (value === undefined) delete record.delegationVersion; else record.delegationVersion = value;
        fs.writeFileSync(ownerFile, JSON.stringify(record));
        const refusal = assertLogical.thrownBy(() => S.validateDescriptor(descriptor, { kill: () => {} }));
        onDisk[label] = refusal && refusal.code ? refusal.code : null;
      }
      assert.deepEqual(onDisk, {
        string: CODE_DELEGATION_PROTOCOL,
        legacy: CODE_DELEGATION_PROTOCOL,
        missing: CODE_DELEGATION_PROTOCOL,
      }, `a wrong on-disk stamp version refuses even though the descriptor copies VERSION ${S.VERSION}; source-predicted state ${JSON.stringify(onDisk)}`);
    } finally {
      fs.writeFileSync(ownerFile, originalRecord);
    }
    assert.equal(assertLogical.thrownBy(() => S.validateDescriptor(descriptor, { kill: () => {} })), null, 'the restored actual record validates again');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// Matrix 2 — an own marker whose ACTUAL stamp version is invalid never grants remove
// authority, and the same handle still completes once its real V2 stamp is back.
for (const variant of [{ name: 'numeric legacy 1', tag: 1 }, { name: 'string "2"', tag: '2' }]) {
  S.test(`logical owner correction: an own marker stamped ${variant.name} never grants remove authority`, () => {
    const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
    const owners = [];
    let lease = null;
 // Case-wide so `finally` can restore the known original record even when an assertion
 // fails before the in-body restore.
    let markerDir = null;
    let ownerFile = null;
    let originalBytes = null;
    try {
      const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
      const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
      const kill = () => {};
      const owner = { pid: 300, ppid: 100 };
      const tracked = assertLogical.trackedOwner({ descriptor, owner, fsImpl: fs, kill, parentOf, sink: owners });
      lease = tracked.borrowUpTo({ max: 1 });
      markerDir = S.markerPath(descriptor.dir, descriptor.root.issuer, lease.slots[0]);
      ownerFile = path.join(markerDir, 'owner.json');
      originalBytes = fs.readFileSync(ownerFile, 'utf8');
      const downgraded = JSON.stringify({ ...JSON.parse(originalBytes), delegationVersion: variant.tag });
      fs.writeFileSync(ownerFile, downgraded);
      const refusalRelease = lease.release();
      const refusalHeld = tracked.held();
      const refusalBytesIntact = assertLogical.readMarkerBytes(ownerFile) === downgraded;
 // Restore the known original BEFORE the fixture cleanup releases/closes anything.
      if (fs.existsSync(markerDir)) fs.writeFileSync(ownerFile, originalBytes);
      const restoredRelease = lease.release();
      const restoredHeld = tracked.held();
      const predicted = { refusalRelease, refusalHeld, refusalBytesIntact, restoredRelease, restoredHeld };
      assert.equal(predicted.refusalRelease, false,
        `a stamp that is not this owner's V2 record is not this lease's to remove; source-predicted state ${JSON.stringify(predicted)}`);
      assert.equal(predicted.refusalHeld, 1, 'the same loan is retained');
      assert.equal(predicted.refusalBytesIntact, true, 'the record is left byte-identical, never deleted');
      assert.equal(predicted.restoredRelease, true,
        `the same handle completes once its real V2 stamp is back; source-predicted state ${JSON.stringify(predicted)}`);
      assert.equal(predicted.restoredHeld, 0, 'and only then does the loan leave the held set');
      lease = null;
    } finally {
 // Restore the KNOWN original record first (only if it still exists), then drain and
 // close the fixture; a missing marker is never recreated to mint authority.
      if (markerDir && originalBytes !== null && fs.existsSync(markerDir)) fs.writeFileSync(ownerFile, originalBytes);
      try { lease?.release(); } catch { /* private-world cleanup only */ }
      for (const instance of owners) { try { instance.retryFailedBorrows(); } catch { /* private-world cleanup only */ } }
      assertLogical.closeTrackedOwners(owners);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
}

// Matrix 3 — a FAILED own claim whose actual stamp tag is legacy stays owned, keeps its
// exact bytes, and is only drained once the real V2 record is back.
S.test('logical owner correction: a failed claim whose actual stamp tag is legacy stays owned and is never deleted', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
  const fault = { armed: true };
  const removals = { count: 0 };
  let sibling = null;
  let originalFailedBytes = null;
 // Case-wide: the failed claim's path is needed by `finally` even when an assertion fails.
  let failedMarker = null;
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
    const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
    const kill = () => {};
    const owner = { pid: 300, ppid: 100 };
    const siblingMarker = S.markerPath(descriptor.dir, descriptor.root.issuer, 0);
    failedMarker = S.markerPath(descriptor.dir, descriptor.root.issuer, 1);
    const shim = {
      ...fs,
      rmSync(target, ...args) {
        if (fault.armed && String(target) === failedMarker) throw assertLogical.errnoError('EACCES', 'injected refusal of the failed-claim cleanup');
        const result = fs.rmSync(target, ...args);
        if (String(target) === failedMarker) removals.count += 1;
        return result;
      },
    };
    const tracked = assertLogical.trackedOwner({ descriptor, owner, fsImpl: shim, kill, parentOf, sink: owners });
    sibling = tracked.borrowUpTo({ max: 1 });
    const siblingBytes = fs.readFileSync(path.join(siblingMarker, 'owner.json'), 'utf8');
    const failure = assertLogical.thrownBy(() => S.borrowReservation(descriptor, {
      max: 2, exact: true, owner, recoveryOwner: tracked, fsImpl: shim, kill, parentOf,
    }));
    originalFailedBytes = assertLogical.readMarkerBytes(path.join(failedMarker, 'owner.json'));
    const legacyBytes = JSON.stringify({ ...JSON.parse(originalFailedBytes), delegationVersion: 1 });
    fs.writeFileSync(path.join(failedMarker, 'owner.json'), legacyBytes);
    fault.armed = false;
    const pass = tracked.retryFailedBorrows();
    const recovery = tracked.snapshotRecovery();
    const row = recovery.pending.length ? recovery.pending[0] : null;
    const predicted = {
      failureCode: failure && failure.code ? failure.code : null,
      passOk: pass.ok,
      pending: recovery.pending.length,
      outcome: row ? row.outcome : null,
      claims: row ? row.claims : null,
      legacyBytesIntact: assertLogical.readMarkerBytes(path.join(failedMarker, 'owner.json')) === legacyBytes,
      removals: removals.count,
      siblingIntact: fs.readFileSync(path.join(siblingMarker, 'owner.json'), 'utf8') === siblingBytes,
      held: tracked.held(),
    };
    assert.equal(predicted.failureCode, CODE_LOGICAL_EXHAUSTED, 'the partial exact attempt fails as genuine exhaustion');
    assert.equal(predicted.pending, 1,
      `the legacy-stamped failure stays owned after recovery; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.outcome, 'foreign',
      `an identity-matching legacy record is reported as a foreign record, not removed; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.legacyBytesIntact, true,
      `the legacy record keeps its exact bytes; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.removals, 0,
      `no removal is attempted for a stamp that is not this owner's V2 record; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.siblingIntact, true, 'the successful sibling loan is untouched');
 // Restore the known original (only if the record still exists) and drain once.
    if (fs.existsSync(failedMarker)) fs.writeFileSync(path.join(failedMarker, 'owner.json'), originalFailedBytes);
    tracked.retryFailedBorrows();
    const drained = tracked.snapshotRecovery();
    const drainedPredicted = { pending: drained.pending.length, removals: removals.count };
    assert.equal(drainedPredicted.pending, 0,
      `the restored V2 failed claim drains exactly once; source-predicted state ${JSON.stringify(drainedPredicted)}`);
    assert.equal(drainedPredicted.removals, 1,
      `and exactly one removal is performed; source-predicted state ${JSON.stringify(drainedPredicted)}`);
  } finally {
 // Disarm FIRST, restore the KNOWN original record (only if it still exists), then
 // retry/release/close every owner before the private world is removed.
    fault.armed = false;
    if (failedMarker && originalFailedBytes !== null && fs.existsSync(failedMarker)) {
      fs.writeFileSync(path.join(failedMarker, 'owner.json'), originalFailedBytes);
    }
    try { sibling?.release(); } catch { /* private-world cleanup only */ }
    for (const instance of owners) { try { instance.retryFailedBorrows(); } catch { /* private-world cleanup only */ } }
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// Matrix 4 — pool canonicalization/filesystem binding: a failing pool realpath must
// refuse with the EXACT primary as cause, open no native guard and publish nothing.
S.test('logical owner correction: a failing pool canonicalization refuses with the exact primary cause and opens no guard', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
 // The current source may return a live owner here instead of refusing, so the actual
 // instance is retained case-wide and closed in `finally`.
  let actualInstance = null;
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
    const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
    const kill = () => {};
    const poolDir = path.dirname(S.markerPath(descriptor.dir, descriptor.root.issuer, 0));
    const primary = new Error('injected pool canonicalization failure');
    primary.code = 'INJECTED_PRIMARY';
    Object.freeze(primary);
    const calls = { poolRealpath: 0, factory: 0, published: 0 };
    const fsImpl = {
      ...fs,
      realpathSync(target, ...args) {
        if (String(target) === poolDir) { calls.poolRealpath += 1; throw primary; }
        return fs.realpathSync(target, ...args);
      },
      renameSync(...args) { calls.published += 1; return fs.renameSync(...args); },
      writeFileSync(target, ...args) {
        if (path.basename(String(target)) === 'owner.json') calls.published += 1;
        return fs.writeFileSync(target, ...args);
      },
    };
    const thrown = assertLogical.thrownBy(() => {
      actualInstance = new S.DelegatedSlotBroker({
        descriptor, owner: { pid: 300, ppid: 100 }, fsImpl, kill, parentOf,
        mutationGuardFactory: ({ poolDir: dir }) => { calls.factory += 1; return S.createPureLogicalMutationGuard({ poolDir: dir }); },
      });
    });
    const predicted = {
      code: thrown && thrown.code ? thrown.code : null,
      causeIsPrimary: Boolean(thrown) && thrown.cause === primary,
      causeFrozen: Boolean(thrown) && Object.isFrozen(thrown.cause),
      poolRealpathCalls: calls.poolRealpath,
      factoryCalls: calls.factory,
      published: calls.published,
      returnedOwner: actualInstance !== null,
    };
    assert.equal(predicted.code, 'TEST_RESOURCE_ADMISSION_DELEGATION_INITIALIZATION',
      `a failing pool canonicalization refuses with the initialization code; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.causeIsPrimary, true,
      `the cause is the EXACT primary failure, not a rebuilt message; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.causeFrozen, true, 'and it is never copied or thawed');
    assert.equal(predicted.factoryCalls, 0, 'no native guard is opened when pool preparation fails');
    assert.equal(predicted.published, 0, 'no canonical claim is published');

 // Positive control: a normal filesystem records the pool realpath and the guard factory
 // receives the SAME fsImpl reference together with the canonical pool.
    const okCalls = { poolRealpath: 0, factoryPool: null, factoryFsImpl: null };
    const okFsImpl = {
      ...fs,
      realpathSync(target, ...args) {
        if (String(target) === poolDir) okCalls.poolRealpath += 1;
        return fs.realpathSync(target, ...args);
      },
    };
    const okOwner = assertLogical.trackedOwner({
      descriptor, owner: { pid: 300, ppid: 100 }, fsImpl: okFsImpl, kill, parentOf, sink: owners,
      mutationGuardFactory: ({ poolDir: dir, fsImpl: factoryFs }) => {
        okCalls.factoryPool = dir;
        okCalls.factoryFsImpl = factoryFs;
        return S.createPureLogicalMutationGuard({ poolDir: dir });
      },
    });
    const positive = { poolRealpathCalls: okCalls.poolRealpath, poolMatches: okCalls.factoryPool === poolDir, sameFsImpl: okCalls.factoryFsImpl === okFsImpl, held: okOwner.held() };
    assert.equal(positive.poolRealpathCalls >= 1, true,
      `the canonical pool is really resolved through the injected filesystem; source-predicted state ${JSON.stringify(positive)}`);
    assert.equal(positive.poolMatches, true, 'the guard is handed the canonical issuer pool');
    assert.equal(positive.sameFsImpl, true,
      `the guard factory receives the SAME fsImpl reference; source-predicted state ${JSON.stringify(positive)}`);
  } finally {
    try { actualInstance?.close(); } catch { /* private-world cleanup only */ }
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// Matrix 5 — raw opportunistic policy is preserved (available-capacity grant, old raw
// shape) for the raw/opportunistic paths only; async admission keeps pre-claim rejection.
S.test('logical owner correction: raw opportunistic borrows keep their old over-capacity and memory semantics', async () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
  const grants = [];
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0]);
    const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
    const kill = () => {};
    const owner = { pid: 300, ppid: 100 };
    const poolDir = path.dirname(S.markerPath(descriptor.dir, descriptor.root.issuer, 0));
    const { shim, calls } = assertLogical.claimCountingFs(poolDir);
    const tracked = assertLogical.trackedOwner({ descriptor, owner, fsImpl: shim, kill, parentOf, sink: owners });
 // Opportunistic over-capacity request: claim what is available, old shape, no error.
    let opportunistic = null;
    const opportunisticError = assertLogical.thrownBy(() => { opportunistic = tracked.borrowUpTo({ max: 99 }); });
    grants.push(opportunistic);
    const opportunisticShape = opportunistic ? Object.keys(opportunistic).sort() : null;
    if (opportunistic) { opportunistic.release(); grants.pop(); }
 // The raw export keeps the same policy.
    let rawOverCapacity = null;
    const rawOverCapacityError = assertLogical.thrownBy(() => {
      rawOverCapacity = S.borrowReservation(descriptor, { max: 99, owner, recoveryOwner: tracked, fsImpl: shim, kill, parentOf });
    });
    grants.push(rawOverCapacity);
    if (rawOverCapacity) { rawOverCapacity.release(); grants.pop(); }
 // Raw exact over-capacity: coded exhaustion, zero publication.
    const beforeExact = { renames: calls.renames, writes: calls.writes };
    const rawExact = assertLogical.thrownBy(() => S.borrowReservation(descriptor, {
      max: 2, exact: true, owner, recoveryOwner: tracked, fsImpl: shim, kill, parentOf,
    }));
    const rawExactPublished = { renames: calls.renames - beforeExact.renames, writes: calls.writes - beforeExact.writes };
 // Raw memory demand above coverage: a valid claim is published and cleaned up first,
 // then the SAME coded exhaustion is raised (not a generic pre-claim rejection).
    const beforeMemory = { renames: calls.renames, writes: calls.writes };
    const rawMemory = assertLogical.thrownBy(() => S.borrowReservation(descriptor, {
      max: 1, memoryBytes: 4096, owner, recoveryOwner: tracked, fsImpl: shim, kill, parentOf,
    }));
    const rawMemoryPublished = { renames: calls.renames - beforeMemory.renames, writes: calls.writes - beforeMemory.writes };
    const memoryMarker = S.markerPath(descriptor.dir, descriptor.root.issuer, 0);
    const asyncBroker = assertLogical.trackedOwner({ descriptor, owner, fsImpl: shim, kill, parentOf, sink: owners });
    const beforeAsync = { renames: calls.renames, writes: calls.writes };
    const asyncCpu = await assert.rejects(() => asyncBroker.acquire({ resource: { cpuSlots: 5 } }), /ancestor capacity/).then(() => null, (error) => error);
    const asyncMemory = await assert.rejects(() => asyncBroker.acquire({ resource: { cpuSlots: 1, memoryBytes: 4096 } }), /ancestor reservation covers/).then(() => null, (error) => error);
    const asyncPublished = { renames: calls.renames - beforeAsync.renames, writes: calls.writes - beforeAsync.writes };
    const predicted = {
      opportunisticError: opportunisticError ? String(opportunisticError.message) : null,
      opportunisticGranted: opportunistic ? opportunistic.granted : null,
      opportunisticSlots: opportunistic ? opportunistic.slots : null,
      opportunisticShape,
      rawOverCapacityError: rawOverCapacityError ? String(rawOverCapacityError.message) : null,
      rawOverCapacityGranted: rawOverCapacity ? rawOverCapacity.granted : null,
      rawExactCode: rawExact && rawExact.code ? rawExact.code : null,
      rawExactPublished,
      rawMemoryCode: rawMemory && rawMemory.code ? rawMemory.code : null,
      rawMemoryPublished,
      memoryMarkerGone: !fs.existsSync(memoryMarker),
      asyncCpuRejected: asyncCpu === null,
      asyncMemoryRejected: asyncMemory === null,
      asyncPublished,
    };
    assert.equal(predicted.opportunisticError, null,
      `an opportunistic over-capacity request is not an error; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.opportunisticGranted, 1, 'it grants the capacity that exists');
    assert.deepEqual(predicted.opportunisticSlots, [0], 'and keeps the canonical slot mapping');
    assert.deepEqual(predicted.opportunisticShape, ['descriptor', 'exclusive', 'granted', 'ports', 'release', 'resource', 'slots'],
      `and the old raw grant shape; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.rawOverCapacityError, null,
      `the raw export keeps the same opportunistic policy; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.rawOverCapacityGranted, 1, 'granting what is available');
    assert.equal(predicted.rawExactCode, CODE_LOGICAL_EXHAUSTED,
      `a raw exact over-capacity request is a coded exhaustion; source-predicted state ${JSON.stringify(predicted)}`);
    assert.deepEqual(predicted.rawExactPublished, { renames: 0, writes: 0 },
      'with zero publication');
    assert.equal(predicted.rawMemoryCode, CODE_LOGICAL_EXHAUSTED,
      `raw memory demand above coverage keeps the coded exhaustion; source-predicted state ${JSON.stringify(predicted)}`);
    assert.ok(predicted.rawMemoryPublished.renames >= 1 && predicted.rawMemoryPublished.writes >= 1,
      `and it happens AFTER a real claim was published, not as a pre-claim rejection; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.memoryMarkerGone, true, 'the published claim is cleaned up by the same failure path');
    assert.equal(predicted.asyncCpuRejected, true, 'native async admission still rejects oversized CPU before claiming');
    assert.equal(predicted.asyncMemoryRejected, true, 'and oversized memory before claiming');
    assert.deepEqual(predicted.asyncPublished, { renames: 0, writes: 0 }, 'with zero publication');
  } finally {
    for (const entry of grants) { try { entry?.release(); } catch { /* private-world cleanup only */ } }
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// Matrix 6 — raw exact admission honours the CALLER's deadline/poll policy while stamps
// keep the injected constant clock.
S.test('logical owner correction: raw exact admission honours caller deadline and poll options on the global clock', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
  const controller = new AbortController();
 // The constant stamp clock starts at the MOCKED now (not a fixed past date, which would
 // make the fixture's own root stamp look stale once injection really works).
  const constantStampNow = Date.now();
  const injectedNow = () => constantStampNow;
  let blocker = null;
  let pending = null;
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0]);
    const parentOf = assertLogical.fakeAncestorMap([[100, 1], [200, 100], [300, 100]]);
    const kill = () => {};
    blocker = assertLogical.rawBorrow(descriptor, { owner: { pid: 200, ppid: 100 }, sink: owners, max: 1, kill, parentOf, now: injectedNow });
    assert.equal(blocker.granted, 1, 'the owned blocker holds the only slot');
    const blockerMarker = S.markerPath(descriptor.dir, descriptor.root.issuer, blocker.slots[0]);
    const blockerBytes = assertLogical.readMarkerBytes(path.join(blockerMarker, 'owner.json'));
    assert.equal(JSON.parse(blockerBytes).delegationVersion, 2, 'the initial claim stays fresh under the injected constant stamp clock');
    assert.equal(blocker.descriptor.chain[0].owner.since, new Date(constantStampNow).toISOString(),
      'the owner stamp uses the INJECTED constant clock');
    const waiter = assertLogical.trackedOwner({
      descriptor, owner: { pid: 300, ppid: 100 }, fsImpl: fs, kill, parentOf, now: injectedNow, sink: owners,
    });
    let settled = null;
    pending = S.acquireExactReservation(descriptor, {
      max: 1, owner: { pid: 300, ppid: 100 }, recoveryOwner: waiter, kill, parentOf, now: injectedNow,
      admissionTimeoutMs: 75, pollMs: 25, signal: controller.signal,
    }).then(
      (grant) => { settled = { ok: true, grant }; },
      (error) => { settled = { ok: false, code: error && error.code ? error.code : null, name: error && error.name ? error.name : null, error }; },
    );
    let ticks = 0;
    while (settled === null && ticks < 4) {
      ticks += 1;
      t.mock.timers.tick(25);
      for (let turn = 0; turn < 4; turn += 1) await Promise.resolve();
    }
    const predicted = {
      ticks,
      settled: settled === null ? null : { ok: settled.ok, code: settled.code, name: settled.name },
      blockerStillHeld: fs.existsSync(path.join(blockerMarker, 'owner.json')),
      blockerStampUnchanged: assertLogical.readMarkerBytes(path.join(blockerMarker, 'owner.json')) === blockerBytes,
      globalClockAdvanced: Date.now() > constantStampNow,
      waiterHeld: waiter.held(),
    };
    assert.notEqual(predicted.settled, null,
      `the caller's 75 ms deadline settles the wait on the GLOBAL clock; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.settled.ok, false, 'it cannot be granted while the only slot is blocked');
    assert.equal(predicted.settled.code, 'TEST_RESOURCE_ADMISSION_TIMEOUT',
      `the caller's policy governs the wait; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.blockerStillHeld, true, 'the unrelated blocker is untouched');
    assert.equal(predicted.blockerStampUnchanged, true, 'its stamp stays on the constant clock while the GLOBAL clock advances');
    assert.equal(predicted.globalClockAdvanced, true, 'the global Date really advanced during the wait');
    assert.equal(predicted.waiterHeld, 0, 'and no loan was handed to the waiter');
 // F-ADMIT-1:
 // the caller's deadline is the ONE information-loss boundary this change repairs. The freshly
 // minted terminal timeout is the ONLY carrier of the retained diagnostic, and the observation is
 // observational only: the occupied blocker, the caller's own cleanup and the terminal
 // code/message are all unchanged.
    const terminal = settled.error;
    assert.equal(terminal.code, F_ADMIT_TIMEOUT_CODE, 'the terminal code is the existing timeout code');
    assert.equal(terminal.message, F_ADMIT_TIMEOUT_MESSAGE, 'and the terminal message is the existing one');
    const diagnostic = terminal.logicalAdmissionDetails;
    assertLogical.assertLogicalAdmissionDiagnostic(diagnostic, { requestedCpu: 1, requestedMemoryBytes: 0, slotCount: 1 });
    assert.equal(diagnostic.lastCode, CODE_LOGICAL_EXHAUSTED, 'every poll of this wait was genuine exhaustion');
    assert.equal(diagnostic.busyPolls, 0, 'no poll was a guard contention here');
    assert.equal(diagnostic.exhaustedPolls, diagnostic.polls, 'each poll ends in exactly one retried code');
    assert.equal(diagnostic.ancestorCpu, 1, 'ancestor CPU comes from the private authority snapshot');
    assert.equal(diagnostic.ancestorMemoryBytes, 512, 'and so does the ancestor memory reservation');
 // fake-clock: this wait began at zero and selected the caller's exact 75 ms deadline.
    assert.equal(diagnostic.waitedMs, 75, 'the observed mocked wait is not fabricated zero');
    assert.equal(diagnostic.guardPending, false, 'a clean guard proof is reported truthfully');
    assert.deepEqual(diagnostic.slots, [{ slot: 0, state: 'present', pid: 200, ppid: 100, version: 2 }],
      'the occupied effective-authority marker is retained as numbers only -- no nonce, path or raw record');
    assert.throws(() => { diagnostic.waitedMs = 1; }, TypeError, 'the retained diagnostic is immutable');
    const diagnosticLine = S.formatAdmissionFailure('with-test-slots', terminal);
    assert.ok(diagnosticLine.startsWith(S.F_ADMIT_LINE_PREFIX),
      `the ONE shared formatter appends the allowlisted projection to the existing line: ${diagnosticLine}`);
    const projection = JSON.parse(diagnosticLine.slice(S.F_ADMIT_LINE_PREFIX.length));
    assert.equal(projection.version, 1, 'the operator line carries the same version-1 projection');
    assert.equal(projection.lastCode, CODE_LOGICAL_EXHAUSTED);
    assert.deepEqual(projection.slots, diagnostic.slots, 're-projected field by field, never stringified wholesale');
    assert.equal(diagnosticLine.includes(tmpRoot), false, 'no path reached the operator line');
  } finally {
 // Abort FIRST, then await the pending wait, then release/close owners, then drop the world.
    controller.abort();
    if (pending) await pending.catch(() => {});
    try { blocker?.release(); } catch { /* private-world cleanup only */ }
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// Matrix 7 — a malformed authority SHAPE is rejected before any filesystem work, with the
// exact protocol code, by the constructor, by the matching raw owner path, and by the
// public validator (the frozen version/shape-before-fs contract; no new policy or seam).
for (const malformed of [
  { name: 'negative root slot index', mutate: (draft) => { draft.root.slots[0].slot = -1; } },
  { name: 'duplicate physical slot', mutate: (draft) => { draft.root.slots[1] = { ...draft.root.slots[0] }; } },
  { name: 'malformed chain stage', mutate: (draft) => { draft.chain = [{ issuer: { ...draft.root.issuer }, owner: { ...draft.root.slots[0].owner }, slots: [] }]; } },
]) {
  S.test(`logical owner correction: malformed authority shape refuses before filesystem work (${malformed.name})`, () => {
    const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
    const owners = [];
    const counts = { total: 0 };
    let returnedOwner = null;
    try {
      const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
      const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
      const kill = () => {};
      const owner = { pid: 300, ppid: 100 };
 // Counts every filesystem observation/mutation the source actually performs.
      const counting = { ...fs };
      for (const method of ['realpathSync', 'readFileSync', 'writeFileSync', 'renameSync', 'mkdirSync', 'mkdtempSync', 'lstatSync', 'statSync', 'rmSync', 'existsSync', 'readdirSync', 'accessSync']) {
        const original = fs[method];
        if (typeof original !== 'function') continue;
        counting[method] = (...args) => { counts.total += 1; return original.apply(fs, args); };
      }
 // A matching, VALID tracked owner is established first, so the malformed refusals can
 // never be masked by an owner-mismatch priority; counters reset after it is built.
      const validOwner = assertLogical.trackedOwner({ descriptor, owner, fsImpl: counting, kill, parentOf, sink: owners });
      assert.equal(validOwner.held(), 0, 'the valid owner is established before any malformed call');
      const malformedDescriptor = structuredClone(descriptor);
      malformed.mutate(malformedDescriptor);
      counts.total = 0;
      const ctorRefusal = assertLogical.thrownBy(() => {
        returnedOwner = new S.DelegatedSlotBroker({
          descriptor: malformedDescriptor, owner, fsImpl: counting, kill, parentOf,
          mutationGuardFactory: ({ poolDir }) => S.createPureLogicalMutationGuard({ poolDir }),
        });
      });
      const ctorWork = counts.total;
      counts.total = 0;
      const rawRefusal = assertLogical.thrownBy(() => S.borrowReservation(malformedDescriptor, {
        max: 1, owner, recoveryOwner: validOwner, fsImpl: counting, kill, parentOf,
      }));
      const rawWork = counts.total;
      counts.total = 0;
      const publicRefusal = assertLogical.thrownBy(() => S.validateDescriptor(malformedDescriptor, { fsImpl: counting, kill }));
      const publicWork = counts.total;
      const predicted = {
        ctorCode: ctorRefusal && ctorRefusal.code ? ctorRefusal.code : null,
        ctorWork,
        rawCode: rawRefusal && rawRefusal.code ? rawRefusal.code : null,
        rawWork,
        publicCode: publicRefusal && publicRefusal.code ? publicRefusal.code : null,
        publicWork,
        returnedOwner: returnedOwner !== null,
      };
      assert.equal(predicted.ctorCode, CODE_DELEGATION_PROTOCOL,
        `the constructor rejects a malformed authority shape with the protocol code; source-predicted state ${JSON.stringify(predicted)}`);
      assert.equal(predicted.ctorWork, 0, 'before any filesystem observation or mutation');
      assert.equal(predicted.rawCode, CODE_DELEGATION_PROTOCOL,
        `the raw adapter rejects it too, never masked by owner-mismatch priority; source-predicted state ${JSON.stringify(predicted)}`);
      assert.equal(predicted.rawWork, 0, 'with zero filesystem work');
      assert.equal(predicted.publicCode, CODE_DELEGATION_PROTOCOL,
        `the public validator rejects it early as well; source-predicted state ${JSON.stringify(predicted)}`);
      assert.equal(predicted.publicWork, 0, 'with zero filesystem work');
    } finally {
      try { returnedOwner?.close(); } catch { /* private-world cleanup only */ }
      assertLogical.closeTrackedOwners(owners);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
}

S.PROOF_UNVERIFIED_FLAGS = [
  { name: 'transactionPending missing, closePending false', flags: { closePending: false } },
  { name: 'transactionPending null, closePending false', flags: { transactionPending: null, closePending: false } },
  { name: 'transactionPending "false", closePending false', flags: { transactionPending: 'false', closePending: false } },
  { name: 'closePending missing, transactionPending false', flags: { transactionPending: false } },
  { name: 'closePending null, transactionPending false', flags: { transactionPending: false, closePending: null } },
  { name: 'closePending "false", transactionPending false', flags: { transactionPending: false, closePending: 'false' } },
];

for (const variant of S.PROOF_UNVERIFIED_FLAGS) {
  S.test(`logical owner proof: an unverified guard proof (${variant.name}) keeps the loan and one listener`, () => {
    const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
    const owners = [];
    const state = assertLogical.proofState({ flags: variant.flags });
    const baseline = process.listenerCount('exit');
    let lease = null;
    try {
      const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
      const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
      const tracked = assertLogical.trackedOwner({
        descriptor, owner: { pid: 300, ppid: 100 }, kill: () => {}, parentOf,
        mutationGuardFactory: ({ poolDir }) => assertLogical.proofGuard({ poolDir, state }), sink: owners,
      });
      lease = tracked.borrowUpTo({ max: 1 });
      const markerDir = S.markerPath(descriptor.dir, descriptor.root.issuer, lease.slots[0]);
      state.arm = true;
      const release = lease.release();
      const during = {
        release,
        held: tracked.held(),
        guardPending: tracked.snapshotRecovery().guardPending,
        listeners: process.listenerCount('exit') - baseline,
        markerRemoved: !fs.existsSync(markerDir),
      };
      state.healed = true;
      tracked.retryFailedBorrows();
      const repaired = { held: tracked.held(), guardPending: tracked.snapshotRecovery().guardPending };
      const completed = lease.release();
      lease = null;
      const predicted = { during, repaired, completed, teardowns: state.teardownCalls };
      assert.equal(predicted.during.release, false,
        `OBSERVED ${JSON.stringify(predicted)}: a proof that is not a literal boolean is not a completed release`);
      assert.equal(predicted.during.held, 1, 'the same loan stays held');
      assert.equal(predicted.during.guardPending, true, 'the uncertainty is reported as guardPending');
      assert.equal(predicted.during.listeners, 1, 'exactly one temporary exit listener exists while the proof is unverified');
      assert.equal(predicted.during.markerRemoved, true, 'the marker itself was positively removed');
      assert.equal(predicted.repaired.held, 1, 'repairing the proof never finalizes the loan by itself');
      assert.equal(predicted.repaired.guardPending, false, 'a healed proof is clean again');
      assert.equal(predicted.completed, true, 'the SAME release completes once the proof is clean');
    } finally {
      state.arm = false;
      state.healed = true;
      try { lease?.release(); } catch { /* private-world cleanup only */ }
      assertLogical.closeTrackedOwners(owners);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
}

S.test('logical owner proof: a teardown that disagrees with the live proof never clears uncertainty', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
  const state = assertLogical.proofState({});
  let lease = null;
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
    const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
    const tracked = assertLogical.trackedOwner({
      descriptor, owner: { pid: 300, ppid: 100 }, kill: () => {}, parentOf,
      mutationGuardFactory: ({ poolDir }) => assertLogical.proofGuard({ poolDir, state }), sink: owners,
    });
    lease = tracked.borrowUpTo({ max: 1 });
    state.arm = true;
    assert.equal(lease.release(), false, 'the release cannot be reported complete');
    const observations = {};
    for (const mode of ['okButPending', 'okCleanButLivePending']) {
      state.teardownMode = mode;
 // The second control needs a LIVE pending proof while the RETURNED flags claim clean,
 // otherwise the mode would be vacuous (both sides clean).
      state.flags = mode === 'okCleanButLivePending' ? { transactionPending: true, closePending: false } : {};
      tracked.retryFailedBorrows();
      observations[mode] = { guardPending: tracked.snapshotRecovery().guardPending, held: tracked.held() };
    }
    state.teardownMode = 'real';
    state.flags = {};
    state.healed = true;
    tracked.retryFailedBorrows();
    observations.afterHeal = { guardPending: tracked.snapshotRecovery().guardPending, held: tracked.held() };
    const completed = lease.release();
    lease = null;
    const predicted = { observations, completed };
    assert.equal(predicted.observations.okButPending.guardPending, true,
      `OBSERVED ${JSON.stringify(predicted)}: ok:true with pending flags does not clear uncertainty`);
    assert.equal(predicted.observations.okCleanButLivePending.guardPending, true,
      `OBSERVED ${JSON.stringify(predicted)}: returned-clean flags do not overrule a still-pending LIVE proof`);
    assert.equal(predicted.observations.okCleanButLivePending.held, 1, 'and the loan is never finalized by failed-only recovery');
    assert.equal(predicted.observations.afterHeal.guardPending, false, 'a genuinely clean proof clears it');
    assert.equal(predicted.completed, true, 'and the same handle then completes');
  } finally {
    state.arm = false;
    state.healed = true;
    try { lease?.release(); } catch { /* private-world cleanup only */ }
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});