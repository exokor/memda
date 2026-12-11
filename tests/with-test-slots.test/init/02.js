'use strict';
const S = require('../state');
const assertLogical = require('../parts/01-assert-logical');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const GUARD_ADMISSION_PREFIX = 'TEST_RESOURCE_ADMISSION_';
const CODE_BORROW_RECOVERY_OWNER = 'TEST_RESOURCE_ADMISSION_BORROW_RECOVERY_OWNER';
const CODE_DELEGATION_PROTOCOL = 'TEST_RESOURCE_ADMISSION_DELEGATION_PROTOCOL';
const CODE_LOGICAL_EXHAUSTED = 'TEST_RESOURCE_ADMISSION_LOGICAL_EXHAUSTED';
const CODE_LOGICAL_MUTATION_BUSY = 'TEST_RESOURCE_ADMISSION_LOGICAL_MUTATION_BUSY';



// A handle's own state must describe THAT handle, never a foreign handle that
// happens to hold the same canonical pool. The pool keeps exactly one lock --
// `tryRun` still contends per pool -- but `snapshot().active`, `close()` and
// `retryTeardown()` are per-handle observations, so an idle handle over a held
// pool is idle (closable, not active), and a foreign handle's close can never
// unlock the holder's in-flight callback.
//
// This test pins the per-handle invariant the shared `state.heldBy !== null` check used to
// conflate ("this handle is active" vs "some handle holds this pool"). It was authored RED
// first; the helper now implements the split, so it stands as the regression pin for it.
S.test('pure logical guard: active belongs to this handle, not a foreign holder', () => {
  const tmpRoot = assertLogical.makeTmpDir();
  try {
    const poolDir = path.join(tmpRoot, 'pure-logical-pool');
    const holder = S.createPureLogicalMutationGuard({ poolDir });
    const idle = S.createPureLogicalMutationGuard({ poolDir });
    const observed = {};
    const entered = holder.tryRun((token) => {
 // Observations only: nothing is asserted inside the callback, so a refusal
 // below cannot truncate the rest of the evidence. Order matters: the
 // unguarded contention call runs while the idle handle is still OPEN (BUSY),
 // and only the call AFTER close() is wrapped, because on a correct helper
 // close() succeeds and it throws CLOSED -- unguarded, that throw would end
 // the holder's callback and truncate every later observation.
      observed.idleSnapshot = idle.snapshot();
      observed.idleContended = idle.tryRun(() => 'never');
      observed.idleClose = idle.close();
      observed.holderSnapshot = holder.snapshot();
      observed.holderRefusedClose = holder.close();
      observed.idleAfterClose = assertLogical.thrownBy(() => idle.tryRun(() => 'never'));
      observed.holderTokenCurrent = holder.assertCurrent(token) === token;
      return 'holder-completed';
    });
    assert.deepEqual(entered, { entered: true, value: 'holder-completed' }, 'the holder runs its own callback to completion');
    assert.equal(observed.idleSnapshot.active, false, "an idle handle's active describes its own operation, not a foreign holder of the same pool");
    assert.equal(observed.idleClose.ok, true, 'closing an idle handle for the same pool succeeds');
    assert.equal(observed.holderSnapshot.active, true, "a foreign handle's close must not unlock the holder's in-flight callback");
    assert.equal(observed.holderRefusedClose.ok, false, 'the active handle refuses its own close');
    assert.equal(observed.holderRefusedClose.transactionPending, false, 'an active callback is not uncertain teardown');
    assert.equal(observed.holderRefusedClose.closePending, false);
    assert.deepEqual(observed.idleContended, { entered: false, reason: 'busy' }, 'the pool keeps exactly one lock: an idle handle still contends while the holder runs');
    assert.equal(observed.idleAfterClose && observed.idleAfterClose.code, 'TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_CLOSED', 'the closed handle refuses further callbacks');
    assert.equal(observed.holderTokenCurrent, true, "a foreign handle's close leaves the holder's live token current");
    assert.equal(holder.snapshot().active, false, 'the holder is idle again once its callback returns');
    assert.deepEqual(holder.tryRun(() => 'holder-again'), { entered: true, value: 'holder-again' }, 'the holder can enter again after its callback returns');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// Canonicalization is the guard's FIRST
// boundary, so an unusable one must refuse before any connection is opened or any
// callback runs. These are PURE controls -- the injected factory is a spy that never
// opens SQLite, and every path lives under the private os.tmpdir() fixture. This is
// invalid-seam defensive validation, NOT an observed production incident.


for (const scenario of [
  { name: 'fsImpl without realpathSync', fsImpl: { ...fs, realpathSync: undefined } },
  { name: 'realpathSync returning a relative path', fsImpl: { ...fs, realpathSync: () => path.join('relative', 'pool') } },
  { name: 'realpathSync returning undefined', fsImpl: { ...fs, realpathSync: () => undefined } },
]) {
  S.test(`pure logical guard seam: ${scenario.name} refuses before any connection or callback`, () => {
    const probe = assertLogical.runGuardSeamProbe({ label: scenario.name, fsImpl: scenario.fsImpl });
    try {
      assert.ok(probe.thrown, `${scenario.name}: an unusable canonicalization seam must refuse`);
      assert.equal(String(probe.thrown.code || '').startsWith(GUARD_ADMISSION_PREFIX), true, `${scenario.name}: the refusal is a typed admission/protocol error; observed ${probe.thrown.code}`);
      assert.equal(S.isLogicalAdmissionError(probe.thrown), true, `${scenario.name}: the guard brands its own refusal`);
      assert.equal(probe.thrown === probe.sentinel, false, `${scenario.name}: the refusal is not the factory sentinel`);
      assert.equal(probe.calls.factory, 0, `${scenario.name}: no connection is opened`);
      assert.equal(probe.calls.callback, 0, `${scenario.name}: no callback runs`);
    } finally {
      fs.rmSync(probe.tmpRoot, { recursive: true, force: true });
    }
  });
}

S.test('pure logical guard seam: a frozen realpathSync failure keeps its exact identity and private brand, with no connection opened', () => {
  const tmpRoot = assertLogical.makeTmpDir();
  try {
    const primary = new Error('EIO: injected realpath failure');
    primary.code = 'EIO';
    Object.freeze(primary);
    const calls = { factory: 0, callback: 0 };
    const guard = S.createLogicalMutationGuard({
      poolDir: path.join(tmpRoot, 'delegations', `100-${'a'.repeat(32)}`),
      fsImpl: { ...fs, realpathSync: () => { throw primary; } },
      databaseFactory: () => { calls.factory += 1; throw new Error('unreachable: no connection may be opened'); },
    });
    const thrown = assertLogical.thrownBy(() => guard.tryRun(() => { calls.callback += 1; return 'never'; }));
    assert.equal(thrown, primary, 'the exact frozen primary error is preserved by identity');
    assert.equal(Object.isFrozen(thrown), true, 'and is never replaced or thawed');
    assert.equal(S.isLogicalAdmissionError(thrown), true, 'the native seam failure is privately branded');
    assert.equal(calls.factory, 0, 'no connection is opened');
    assert.equal(calls.callback, 0, 'no callback runs');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Logical OWNER state machine, batch 1 (regression pins).
//
// The owner state machine these four cases specify now lives in
// tools/test-slot-delegation.js: a raw borrow must name its tracked owner, a failed
// claim must be OWNED and reconciled exactly once, a release whose guard rollback
// proof is lost must stay held until the SAME handle completes, and the descriptor
// version must be validated before any filesystem work. They were authored RED
// FIRST against a source that ignored `recoveryOwner` and had no borrowUpTo /
// snapshotRecovery / retryFailedBorrows / close (authored RED FIRST against the
// pre-fix source), and they now stand as the pins for the implemented contract. A
// failure here is a regression in the owner,
// never evidence that the real producer/wrappers are wired: those call sites are a
// separate task and may still be unwired.
//
// Fixtures are private `fs.realpathSync(makeTmpDir())` worlds (canonical, so a
// `/var` -> `/private/var` alias cannot desync a fault/filter predicate from the
// owner's canonical pool path) with a fake-alive (`kill: () => {}`) owner and fake
// ancestry, and every case injects the approved pure logical mutation guard through
// `mutationGuardFactory`. Nothing here opens SQLite, spawns a child, binds a port,
// reads the real clock or asserts elapsed time.
//
// The valid baseline uses the module's own `VERSION` (never a literal), so it
// survives the version-2 landing; the explicit version-1 case is the legacy
// negative control for that landing round (red until VERSION becomes 2), and old
// fixtures are deliberately left on their existing version.
// ---------------------------------------------------------------------------






S.RECOVERY_OUTCOMES = ['refused', 'threw', 'busy', 'foreign', 'guard-uncertain'];
S.PENDING_ROW_KEYS = ['attemptId', 'attempts', 'claims', 'outcome'];

S.pureMutationGuardFactory = ({ poolDir }) => S.createPureLogicalMutationGuard({ poolDir });

// Case 1: the raw exports keep their call shape and return shape, but they
// may not publish a canonical claim without an explicit, MATCHING tracked owner.
S.test('logical owner: a raw borrow without a matching recoveryOwner refuses before publishing any claim', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  let tracked = null;
  let conflicting = null;
  let control = null;
  let missingGrant = null;
  let mismatchGrant = null;
  try {
    const descriptor = { ...assertLogical.nestedDescriptor(tmpRoot, [0, 1]), version: S.VERSION };
    const poolDir = path.dirname(S.markerPath(descriptor.dir, descriptor.root.issuer, 0));
    const parentOf = assertLogical.fakeAncestorMap([[100, 1], [200, 100], [300, 100]]);
    const kill = () => {};
    const owner = { pid: 300, ppid: 100 };
    const { shim, calls } = assertLogical.claimCountingFs(poolDir);
    tracked = new S.DelegatedSlotBroker({ descriptor, owner, fsImpl: shim, kill, parentOf, mutationGuardFactory: S.pureMutationGuardFactory });
 // A real second owner over the same canonical pool: naming it here would be a
 // genuine authority conflict (different owner identity), not a formality.
    conflicting = new S.DelegatedSlotBroker({
      descriptor, owner: { pid: 200, ppid: 100 }, fsImpl: shim, kill, parentOf, mutationGuardFactory: S.pureMutationGuardFactory,
    });

 // Both negative calls keep whatever they actually returned: on today's source they
 // SUCCEED, so the fixture -- not only the future source -- must own those grants.
    const beforeMissing = { renames: calls.renames, writes: calls.writes };
    const missing = assertLogical.thrownBy(() => { missingGrant = S.borrowReservation(descriptor, { max: 1, owner, fsImpl: shim, kill, parentOf }); });
    const missingPublished = { renames: calls.renames - beforeMissing.renames, writes: calls.writes - beforeMissing.writes };
    const beforeMismatch = { renames: calls.renames, writes: calls.writes };
    const mismatch = assertLogical.thrownBy(() => { mismatchGrant = S.borrowReservation(descriptor, { max: 1, owner, recoveryOwner: conflicting, fsImpl: shim, kill, parentOf }); });
    const mismatchPublished = { renames: calls.renames - beforeMismatch.renames, writes: calls.writes - beforeMismatch.writes };
    const predicted = {
      missingCode: missing && missing.code ? missing.code : null,
      missingMessage: missing ? String(missing.message) : null,
      missingPublished,
      mismatchCode: mismatch && mismatch.code ? mismatch.code : null,
      mismatchMessage: mismatch ? String(mismatch.message) : null,
      mismatchPublished,
    };
    assert.equal(predicted.missingCode, CODE_BORROW_RECOVERY_OWNER,
      `NEW OWNER CONTRACT RED: raw borrowReservation must refuse an ownerless call with its typed code before it publishes anything; source-predicted state ${JSON.stringify(predicted)}`);
    assert.deepEqual(missingPublished, { renames: 0, writes: 0 },
      'an ownerless raw borrow publishes no canonical claim (rename into the pool, or owner.json write)');
    assert.equal(predicted.mismatchCode, CODE_BORROW_RECOVERY_OWNER,
      `NEW OWNER CONTRACT RED: a recoveryOwner that does not match this borrow's owner authority refuses the same way; source-predicted state ${JSON.stringify(predicted)}`);
    assert.deepEqual(mismatchPublished, { renames: 0, writes: 0 },
      'a conflicting recoveryOwner publishes no canonical claim either');
    assert.ok(calls.reads > 0, 'the refusal is not vacuous: descriptor validation really reads owner stamps');

 // Positive control: the matching tracked owner keeps the existing raw grant shape.
    control = S.borrowReservation(descriptor, { max: 1, owner, recoveryOwner: tracked, fsImpl: shim, kill, parentOf });
    assert.deepEqual(Object.keys(control).sort(), ['descriptor', 'exclusive', 'granted', 'ports', 'release', 'resource', 'slots'],
      'a matching owner keeps the raw grant shape byte-for-byte in key space');
    assert.equal(control.granted, 1);
    assert.deepEqual(control.slots, [0]);
    assert.deepEqual(control.ports, [S.portsForSlot(0)]);
    assert.deepEqual(control.resource, { cpuSlots: 1, memoryBytes: 512, reservationCoverage: descriptor.reservationCoverage });
    assert.equal(control.exclusive, null);
    assert.equal(control.descriptor.version, S.VERSION);
    assert.equal(control.release(), true, 'the raw grant releases through its own returned handle');
    control = null;
  } finally {
 // Fixture cleanup owns every returned handle, and closes the tracked owners only
 // through methods that exist, so a future assertion failure cannot strand a grant.
    try { missingGrant?.release(); } catch { /* private-world cleanup only */ }
    try { mismatchGrant?.release(); } catch { /* private-world cleanup only */ }
    try { control?.release(); } catch { /* private-world cleanup only */ }
    try { if (typeof tracked?.retryFailedBorrows === 'function') tracked.retryFailedBorrows(); } catch { /* private-world cleanup only */ }
    try { if (typeof tracked?.close === 'function') tracked.close(); } catch { /* private-world cleanup only */ }
    try { if (typeof conflicting?.retryFailedBorrows === 'function') conflicting.retryFailedBorrows(); } catch { /* private-world cleanup only */ }
    try { if (typeof conflicting?.close === 'function') conflicting.close(); } catch { /* private-world cleanup only */ }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// Case 2: a genuinely partial exact borrow keeps its exact stamp when its
// own cleanup is refused, is owned as a FAILED claim (never as a loan), and is
// reconciled exactly once -- without ever touching a successful sibling loan. The
// partiality is real (the owner's own live marker occupies the other slot), never an
// impossible memory/CPU request rejected before publication.
S.test('logical owner: a refused partial-claim cleanup is owned, reconciled once, and never touches the successful sibling', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100], [400, 100]]);
  const kill = () => {};
  const owner = { pid: 300, ppid: 100 };
  const replacementOwner = { pid: 400, ppid: 100 };
  let broker = null;
  let replacementBroker = null;
  let sibling = null;
  let replacement = null;
 // The fault object lives in the CASE scope, not inside `try`: `finally` must be
 // able to disarm the very same object by identity, and a `const` declared inside
 // `try` would be out of scope there (a ReferenceError would mask the real RED and
 // skip cleanup). Its exact marker path is assigned once the descriptor exists.
  const fault = { armed: true, path: null, code: 'EACCES' };
  try {
    const descriptor = { ...assertLogical.nestedDescriptor(tmpRoot, [0, 1]), version: S.VERSION };
    const poolDir = path.dirname(S.markerPath(descriptor.dir, descriptor.root.issuer, 0));
    const siblingMarker = S.markerPath(descriptor.dir, descriptor.root.issuer, 0);
    const failedMarker = S.markerPath(descriptor.dir, descriptor.root.issuer, 1);
    fault.path = failedMarker;
    const { shim, calls } = assertLogical.claimCountingFs(poolDir, fault);
    broker = new S.DelegatedSlotBroker({ descriptor, owner, fsImpl: shim, kill, parentOf, mutationGuardFactory: S.pureMutationGuardFactory });
    assert.equal(typeof broker.borrowUpTo, 'function', 'NEW OWNER CONTRACT RED: the owner has no synchronous opportunistic borrowUpTo yet');

 // A real successful loan of this owner occupies slot 0 ...
    sibling = broker.borrowUpTo({ max: 1 });
    assert.deepEqual(sibling.slots, [0], 'the opportunistic loan takes the first free canonical slot');
    assert.equal(broker.held(), 1, 'the successful loan is registered exactly once');
    const siblingBytes = fs.readFileSync(path.join(siblingMarker, 'owner.json'), 'utf8');

 // ... so an exact two-slot borrow can only claim slot 1: a real partial count,
 // decided AFTER publication, whose rollback the injected filesystem refuses.
    const failure = assertLogical.thrownBy(() => S.borrowReservation(descriptor, {
      max: 2, exact: true, owner, recoveryOwner: broker, fsImpl: shim, kill, parentOf,
    }));
    const failedBytes = assertLogical.readMarkerBytes(path.join(failedMarker, 'owner.json'));
    const failedStamp = failedBytes === null ? null : JSON.parse(failedBytes);
    const failed = {
      refusals: calls.refusals,
      code: failure && failure.code ? failure.code : null,
      message: failure ? String(failure.message) : null,
      stampPresent: failedStamp !== null,
      stampPid: failedStamp === null ? null : failedStamp.pid,
      stampNonce: failedStamp === null ? null : failedStamp.delegationNonce,
      held: broker.held(),
    };
    assert.ok(failed.refusals >= 1, `the injected cleanup refusal must be reached for the partial claim; source-predicted state ${JSON.stringify(failed)}`);
    assert.equal(failed.stampPresent, true, 'a refused cleanup retains the failed claim exactly where it published it');
    assert.equal(failed.stampPid, owner.pid, 'the retained stamp belongs to the failed attempt');
    assert.notEqual(failed.stampNonce, JSON.parse(siblingBytes).delegationNonce, 'the failed claim is a distinct attempt, not the sibling loan');
    assert.equal(failed.code, CODE_LOGICAL_EXHAUSTED,
      `NEW OWNER CONTRACT RED: the exact borrow must select the typed genuine-exhaustion error, never the cleanup refusal; source-predicted state ${JSON.stringify(failed)}`);
    assert.match(failed.message || '', /exhaust/i, 'the existing exhaustion text is preserved');
    assert.equal(failed.held, 1, 'held() counts successful loans only: a failed claim is not a loan');

    assert.equal(typeof broker.snapshotRecovery, 'function', 'NEW OWNER CONTRACT RED: the owner has no snapshotRecovery() yet');
    const snapshot = broker.snapshotRecovery();
    const row = Array.isArray(snapshot && snapshot.pending) && snapshot.pending.length ? snapshot.pending[0] : null;
    assert.deepEqual(assertLogical.recoveryView(snapshot), { ok: false, pending: 1, guardPending: false },
      "exactly one failed claim is pending, and this owner's guard is healthy");
    assert.ok(row, 'the pending row is present');
    assert.deepEqual(Object.keys(row).sort(), S.PENDING_ROW_KEYS,
      'a pending row is data-only: attemptId/claims/attempts/outcome, with no path, raw Error, callback, argv, env or handle');
    assert.match(String(row.attemptId), /^borrow-\d+$/, 'attempt ids are per-owner monotonic handles');
    assert.equal(row.claims, 1, 'the row counts the one claim this attempt still owns');
    assert.equal(row.attempts, 1, 'the attempt was made once');
    assert.ok(S.RECOVERY_OUTCOMES.includes(row.outcome), `the outcome is one of the sanctioned ${S.RECOVERY_OUTCOMES.join('/')}`);
    assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), snapshot, 'the snapshot survives a JSON round-trip: it is data-only');
    assert.equal(JSON.stringify(snapshot).includes(tmpRoot), false, 'no canonical path leaks into the recovery view');

    assert.equal(typeof broker.close, 'function', 'NEW OWNER CONTRACT RED: the owner has no close() yet');
    const refusedClose = broker.close();
    assert.deepEqual({ ok: refusedClose.ok, reason: refusedClose.reason }, { ok: false, reason: 'active-loans' },
      'a close with a live loan refuses, and names the reason');
    assert.equal(fs.readFileSync(path.join(siblingMarker, 'owner.json'), 'utf8'), siblingBytes, 'the refused close leaves the live loan alone');

 // Once access returns, the one owned failed claim is reconciled exactly once.
    fault.armed = false;
    const firstPass = broker.retryFailedBorrows();
    assert.deepEqual(assertLogical.recoveryView(firstPass), { ok: true, pending: 0, guardPending: false },
      'a guarded pass reconciles the owned failed claim');
    assert.equal(calls.removals, 1, 'the failed claim is removed exactly once');
    assert.equal(fs.existsSync(failedMarker), false, 'the failed claim no longer occupies the canonical path');
    assert.equal(fs.readFileSync(path.join(siblingMarker, 'owner.json'), 'utf8'), siblingBytes, 'failed-only recovery never touches the successful sibling');
    assert.equal(broker.held(), 1, 'and never changes what the owner holds');

 // "Exactly once" is proved with a real replacement at the identical path: a
 // repeated pass has nothing to iterate and must not delete a reused marker.
    replacementBroker = new S.DelegatedSlotBroker({
      descriptor, owner: replacementOwner, fsImpl: shim, kill, parentOf, mutationGuardFactory: S.pureMutationGuardFactory,
    });
    replacement = S.borrowReservation(descriptor, { max: 1, owner: replacementOwner, recoveryOwner: replacementBroker, fsImpl: shim, kill, parentOf });
    assert.deepEqual(replacement.slots, [1], 'the replacement owner publishes at the path the failed claim vacated');
    const replacementBytes = fs.readFileSync(path.join(failedMarker, 'owner.json'), 'utf8');
    assert.equal(JSON.parse(replacementBytes).pid, replacementOwner.pid);
    const secondPass = broker.retryFailedBorrows();
    assert.deepEqual(assertLogical.recoveryView(secondPass), { ok: true, pending: 0, guardPending: false }, 'a repeated failed-only pass has nothing left to reconcile');
    assert.equal(calls.removals, 1, 'no stale iteration removes a claim twice');
    assert.equal(fs.readFileSync(path.join(failedMarker, 'owner.json'), 'utf8'), replacementBytes, "the replacement owner's exact stamp survives the repeated pass");

    assert.equal(sibling.release(), true, 'the same sibling handle releases');
    assert.equal(broker.held(), 0);
    const closed = broker.close();
    assert.deepEqual({ ok: closed.ok, reason: closed.reason, recovery: assertLogical.recoveryView(closed.recovery) },
      { ok: true, reason: null, recovery: { ok: true, pending: 0, guardPending: false } }, 'a clean owner closes');
    const closedAgain = broker.close();
    assert.deepEqual({ ok: closedAgain.ok, reason: closedAgain.reason }, { ok: true, reason: null }, 'a successful close is terminal and idempotent');
  } finally {
 // Heal the injected fault FIRST, then own every returned handle and only call
 // owner methods that exist: a future assertion failure must not leave a retained
 // failed claim, a live exit callback or a half-removed marker in the fixture.
    fault.armed = false;
    try { if (typeof broker?.retryFailedBorrows === 'function') broker.retryFailedBorrows(); } catch { /* private-world cleanup only */ }
    try { replacement?.release(); } catch { /* private-world cleanup only */ }
    try { sibling?.release(); } catch { /* private-world cleanup only */ }
    try { if (typeof replacementBroker?.retryFailedBorrows === 'function') replacementBroker.retryFailedBorrows(); } catch { /* private-world cleanup only */ }
    try { if (typeof broker?.close === 'function') broker.close(); } catch { /* private-world cleanup only */ }
    try { if (typeof replacementBroker?.close === 'function') replacementBroker.close(); } catch { /* private-world cleanup only */ }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// Case 3: a successful release removes its marker and then loses its guard
// rollback confirmation, so the loan stays held and the public release reports false.
// Failed-only recovery may repair the guard state but must never finalize that loan;
// the SAME original release handle completes later, without touching a replacement's
// exact stamp at the canonical path it vacated.
S.test('logical owner: a release that loses its guard rollback proof keeps the loan until the same handle completes', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100], [400, 100]]);
  const kill = () => {};
  const ownerA = { pid: 300, ppid: 100 };
  const ownerB = { pid: 400, ppid: 100 };
  const state = { armed: false, pending: false, healed: false };
  const guards = [];
  let brokerA = null;
  let brokerB = null;
  let leaseA = null;
  let replacement = null;
  try {
    const descriptor = { ...assertLogical.nestedDescriptor(tmpRoot, [0, 1]), version: S.VERSION };
    const slotZeroMarker = S.markerPath(descriptor.dir, descriptor.root.issuer, 0);
    const mutationGuardFactory = ({ poolDir }) => {
      const guard = assertLogical.createLostConfirmationGuard({ poolDir, state });
      guards.push(guard);
      return guard;
    };
    brokerA = new S.DelegatedSlotBroker({ descriptor, owner: ownerA, fsImpl: fs, kill, parentOf, mutationGuardFactory });
    assert.equal(typeof brokerA.borrowUpTo, 'function', 'NEW OWNER CONTRACT RED: the owner has no synchronous opportunistic borrowUpTo yet');
    leaseA = brokerA.borrowUpTo({ max: 1 });
    assert.deepEqual(leaseA.slots, [0], 'the opportunistic loan takes the first free canonical slot');
    assert.equal(brokerA.held(), 1);
    assert.ok(guards.length >= 1, 'the owner holds one lazy guard for the issuer pool');
    const guardHandle = guards[0];
    assert.equal(guardHandle.innerSnapshot().active, false, 'the guard is idle after the claim');

 // The release really removes its marker, then loses the rollback confirmation.
    state.armed = true;
    const lostRelease = leaseA.release();
    const predicted = {
      release: lostRelease,
      armed: state.armed,
      markerGone: !fs.existsSync(slotZeroMarker),
      mutexReleased: guardHandle.innerSnapshot().active === false,
      held: brokerA.held(),
    };
    assert.equal(predicted.release, false, `an unproven guard rollback is never reported as a completed release; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.armed, false, 'the injected loss of confirmation was really reached by the release');
    assert.equal(predicted.markerGone, true, 'the successful release did remove its own marker');
    assert.equal(predicted.mutexReleased, true, 'lost confirmation, not a still-held mutex: the underlying lock really released');
    assert.equal(predicted.held, 1, 'the same successful loan stays held');

    assert.equal(typeof brokerA.snapshotRecovery, 'function', 'NEW OWNER CONTRACT RED: the owner has no snapshotRecovery() yet');
    assert.deepEqual(assertLogical.recoveryView(brokerA.snapshotRecovery()), { ok: false, pending: 0, guardPending: true },
      'uncertain guard teardown is reported as guardPending, and a successful loan is never a failed-borrow row');

 // Failed-only recovery repairs guard state; it can never finalize a successful loan.
    assert.equal(typeof brokerA.retryFailedBorrows, 'function', 'NEW OWNER CONTRACT RED: the owner has no retryFailedBorrows() yet');
    const stalled = brokerA.retryFailedBorrows();
    assert.deepEqual(assertLogical.recoveryView(stalled), { ok: false, pending: 0, guardPending: true },
      'recovery cannot repair a guard whose confirmation is still lost');
    assert.equal(brokerA.held(), 1, 'failed-only recovery never releases a successful loan');
    assert.equal(fs.existsSync(slotZeroMarker), false, 'and never recreates the marker the release already removed');
    state.healed = true;
    const repaired = brokerA.retryFailedBorrows();
    assert.deepEqual(assertLogical.recoveryView(repaired), { ok: true, pending: 0, guardPending: false },
      'a healed guard lets failed-only recovery prove its teardown');
    assert.equal(brokerA.held(), 1, 'proving guard teardown does not finalize a loan that is already off disk');

 // A different, real owner publishes a replacement at the identical canonical path.
    brokerB = new S.DelegatedSlotBroker({
      descriptor, owner: ownerB, fsImpl: fs, kill, parentOf, mutationGuardFactory: S.pureMutationGuardFactory,
    });
    replacement = S.borrowReservation(descriptor, { max: 1, owner: ownerB, recoveryOwner: brokerB, fsImpl: fs, kill, parentOf });
    assert.deepEqual(replacement.slots, [0], 'the replacement owner publishes where the vacated release left room');
    const replacementBytes = fs.readFileSync(path.join(slotZeroMarker, 'owner.json'), 'utf8');
    assert.equal(JSON.parse(replacementBytes).pid, ownerB.pid);

 // The SAME original release handle completes later, without touching the replacement.
    assert.equal(leaseA.release(), true, 'the same release handle completes once its guard teardown is resolved');
    assert.equal(fs.readFileSync(path.join(slotZeroMarker, 'owner.json'), 'utf8'), replacementBytes, "a completed release must not delete the replacement owner's exact stamp");
    assert.equal(brokerA.held(), 0, 'the completed release drops the loan exactly once');
    leaseA = null;
  } finally {
 // Heal the lost confirmation FIRST, then own every returned handle and only call
 // owner methods that exist.
    state.armed = false;
    state.healed = true;
    try { if (typeof brokerA?.retryFailedBorrows === 'function') brokerA.retryFailedBorrows(); } catch { /* private-world cleanup only */ }
    try { replacement?.release(); } catch { /* private-world cleanup only */ }
    try { leaseA?.release(); } catch { /* private-world cleanup only */ }
    try { if (typeof brokerB?.retryFailedBorrows === 'function') brokerB.retryFailedBorrows(); } catch { /* private-world cleanup only */ }
    try { if (typeof brokerA?.close === 'function') brokerA.close(); } catch { /* private-world cleanup only */ }
    try { if (typeof brokerB?.close === 'function') brokerB.close(); } catch { /* private-world cleanup only */ }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// Case 4: the descriptor version is validated BEFORE any filesystem work, and
// the constructor's public views are compatibility views, never authority. The raw call
// is made WITH a matching tracked owner, so the only thing wrong with it is the version.
// Version 99 is the unknown-version control; version 1 is the legacy negative control
// for the version-2 landing (red until VERSION becomes 2, by design).
S.test('logical owner: an unsupported descriptor version refuses with a typed admission error and zero filesystem work', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
  const kill = () => {};
  const owner = { pid: 300, ppid: 100 };
  let tracked = null;
  let liveBroker = null;
  let lease = null;
  try {
    const calls = { reads: 0, writes: 0, renames: 0, mkdirs: 0, mkdtemps: 0, lstats: 0, rms: 0, realpaths: 0 };
    const counting = {
      ...fs,
      readFileSync(...args) { calls.reads += 1; return fs.readFileSync(...args); },
      writeFileSync(...args) { calls.writes += 1; return fs.writeFileSync(...args); },
      renameSync(...args) { calls.renames += 1; return fs.renameSync(...args); },
      mkdirSync(...args) { calls.mkdirs += 1; return fs.mkdirSync(...args); },
      mkdtempSync(...args) { calls.mkdtemps += 1; return fs.mkdtempSync(...args); },
      lstatSync(...args) { calls.lstats += 1; return fs.lstatSync(...args); },
      rmSync(...args) { calls.rms += 1; return fs.rmSync(...args); },
      realpathSync(...args) { calls.realpaths += 1; return fs.realpathSync(...args); },
    };
    const filesystemWork = () => Object.values(calls).reduce((sum, value) => sum + value, 0);
    const resetWork = () => { for (const key of Object.keys(calls)) calls[key] = 0; };
    const base = { ...assertLogical.nestedDescriptor(tmpRoot, [0, 1]), version: S.VERSION };
    const unsupported = { ...base, version: 99 };

 // A real TRACKED owner is established first, against the valid baseline, so the raw
 // refusal below cannot be masked by a missing or mismatched owner authority: only the
 // descriptor version is wrong with the call that follows.
    tracked = new S.DelegatedSlotBroker({ descriptor: base, owner, fsImpl: counting, kill, parentOf, mutationGuardFactory: S.pureMutationGuardFactory });
    resetWork();

    const rawRefusal = assertLogical.thrownBy(() => S.borrowReservation(unsupported, { max: 1, owner, recoveryOwner: tracked, fsImpl: counting, kill, parentOf }));
    const rawWork = filesystemWork();
    resetWork();
    const constructedRefusal = assertLogical.thrownBy(() => new S.DelegatedSlotBroker({
      descriptor: unsupported, owner, fsImpl: counting, kill, parentOf, mutationGuardFactory: S.pureMutationGuardFactory,
    }));
    const constructionWork = filesystemWork();
    const predicted = {
      rawCode: rawRefusal && rawRefusal.code ? rawRefusal.code : null,
      rawMessage: rawRefusal ? String(rawRefusal.message) : null,
      rawWork,
      constructedCode: constructedRefusal && constructedRefusal.code ? constructedRefusal.code : null,
      constructionWork,
    };
    assert.equal(predicted.rawCode, CODE_DELEGATION_PROTOCOL,
      `NEW OWNER CONTRACT RED: an owner-matched raw borrow with an unsupported descriptor version must refuse with TEST_RESOURCE_ADMISSION_DELEGATION_PROTOCOL; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.rawWork, 0, 'an unsupported descriptor version is refused before any filesystem work');
    assert.equal(predicted.constructedCode, CODE_DELEGATION_PROTOCOL,
      `NEW OWNER CONTRACT RED: the owner constructor validates the same way; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.constructionWork, 0, 'and the constructor does no filesystem work either');

 // Legacy negative control for the version-2 landing: once VERSION is 2, a version-1
 // descriptor is legacy and must be refused rather than upgraded in place.
    const legacyRefusal = assertLogical.thrownBy(() => new S.DelegatedSlotBroker({
      descriptor: { ...base, version: 1 }, owner, fsImpl: counting, kill, parentOf, mutationGuardFactory: S.pureMutationGuardFactory,
    }));
    assert.equal(legacyRefusal && legacyRefusal.code ? legacyRefusal.code : null, CODE_DELEGATION_PROTOCOL,
      `a legacy version-1 descriptor must be refused with the protocol code once VERSION is 2 (this fixture currently reports VERSION=${S.VERSION})`);

 // The constructor's public views are compatibility views, never authority: mutating
 // them cannot change what the owner admits against, including its exact fsImpl.
    const liveRoot = path.join(tmpRoot, 'live');
    const live = { ...assertLogical.nestedDescriptor(liveRoot, [0, 1]), version: S.VERSION };
    liveBroker = new S.DelegatedSlotBroker({
      descriptor: live, owner, fsImpl: fs, kill, parentOf, mutationGuardFactory: S.pureMutationGuardFactory,
    });
    assert.equal(typeof liveBroker.borrowUpTo, 'function', 'NEW OWNER CONTRACT RED: the owner has no synchronous opportunistic borrowUpTo yet');
    const publicView = liveBroker.descriptor;
    assert.ok(publicView && typeof publicView === 'object', 'the owner keeps a public compatibility view of its descriptor');
    const poisoned = {
      ...fs,
      readFileSync() { throw new Error('a poisoned public option bag must never become authority'); },
      writeFileSync() { throw new Error('a poisoned public option bag must never become authority'); },
      renameSync() { throw new Error('a poisoned public option bag must never become authority'); },
      rmSync() { throw new Error('a poisoned public option bag must never become authority'); },
    };
 // Each mutation is attempted INDEPENDENTLY: a frozen compatibility view refusing the
 // first attempt must not skip the rest, and a frozen view is an accepted
 // implementation -- this case is about authority, not about mutability.
    const mutations = {};
    const attemptMutation = (label, mutate) => {
      try { mutate(); mutations[label] = 'applied'; } catch (error) { mutations[label] = `refused:${error && error.name ? error.name : 'error'}`; }
    };
    attemptMutation('viewVersion', () => { publicView.version = 99; });
    attemptMutation('viewSlots', () => { if (Array.isArray(publicView.root?.slots)) publicView.root.slots.length = 0; });
    attemptMutation('viewOptions', () => { if (liveBroker.options && typeof liveBroker.options === 'object') liveBroker.options.fsImpl = poisoned; });
 // The ORIGINAL caller-owned descriptor is mutated independently too: the authority the
 // owner admits against must be a value copy it retains, not the caller's object graph.
    attemptMutation('callerVersion', () => { live.version = 99; });
    attemptMutation('callerSlots', () => { if (Array.isArray(live.root?.slots)) live.root.slots.length = 0; });
    lease = liveBroker.borrowUpTo({ max: 1 });
    assert.deepEqual(lease.slots, [0],
      `the private authority is unaffected by public-view or caller-descriptor mutation; source-predicted state ${JSON.stringify(mutations)}`);
    assert.equal(lease.release(), true, 'and the owner still releases against its private authority');
    lease = null;
  } finally {
 // Own every returned handle, and touch owner methods only when they exist.
    try { if (typeof tracked?.retryFailedBorrows === 'function') tracked.retryFailedBorrows(); } catch { /* private-world cleanup only */ }
    try { lease?.release(); } catch { /* private-world cleanup only */ }
    try { if (typeof liveBroker?.retryFailedBorrows === 'function') liveBroker.retryFailedBorrows(); } catch { /* private-world cleanup only */ }
    try { if (typeof tracked?.close === 'function') tracked.close(); } catch { /* private-world cleanup only */ }
    try { if (typeof liveBroker?.close === 'function') liveBroker.close(); } catch { /* private-world cleanup only */ }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// Declared-authority binding by VALUE, refused before any publication.
S.test('logical owner correction: a raw call bound to a changed-but-valid declared root refuses before any canonical publication', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
  let control = null;
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
    const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
    const kill = () => {};
    const owner = { pid: 300, ppid: 100 };
    const poolDir = path.dirname(S.markerPath(descriptor.dir, descriptor.root.issuer, 0));
    const { shim, calls } = assertLogical.claimCountingFs(poolDir);
    const tracked = assertLogical.trackedOwner({ descriptor, owner, fsImpl: shim, kill, parentOf, sink: owners });
 // A VALID but different declared root: one slot, matching coverage. It must not be
 // accepted as this owner's authority (a value comparison, not just dir/pid/fs).
    const subset = structuredClone(descriptor);
    subset.root.slots = [subset.root.slots[0]];
    subset.reservationCoverage = { cpuSlots: 1, memoryBytes: 512 };
    const beforeSubset = { renames: calls.renames, writes: calls.writes };
    const subsetRefusal = assertLogical.thrownBy(() => S.borrowReservation(subset, {
      max: 1, owner, recoveryOwner: tracked, fsImpl: shim, kill, parentOf,
    }));
    const subsetPublished = { renames: calls.renames - beforeSubset.renames, writes: calls.writes - beforeSubset.writes };
 // A VALID declared root whose declared coverage disagrees with the bound authority.
    const wrongCoverage = structuredClone(descriptor);
    wrongCoverage.reservationCoverage = { cpuSlots: 2, memoryBytes: 2048 };
    const coverageRefusal = assertLogical.thrownBy(() => S.borrowReservation(wrongCoverage, {
      max: 1, owner, recoveryOwner: tracked, fsImpl: shim, kill, parentOf,
    }));
    const predicted = {
      subsetCode: subsetRefusal && subsetRefusal.code ? subsetRefusal.code : null,
      subsetMessage: subsetRefusal ? String(subsetRefusal.message) : null,
      subsetPublished,
      coverageCode: coverageRefusal && coverageRefusal.code ? coverageRefusal.code : null,
    };
    assert.equal(predicted.subsetCode, CODE_BORROW_RECOVERY_OWNER,
      `a declared root that is not the bound authority must refuse with the recovery-owner code; source-predicted state ${JSON.stringify(predicted)}`);
    assert.deepEqual(subsetPublished, { renames: 0, writes: 0 },
      'the refusal precedes every canonical publication (rename into the pool or owner.json write)');
    assert.equal(predicted.coverageCode, CODE_BORROW_RECOVERY_OWNER,
      `a disagreeing declared coverage must refuse the same way; source-predicted state ${JSON.stringify(predicted)}`);

 // Positive control: a VALUE-EQUAL copy still binds, and its grant is owned here.
    const valueEqual = structuredClone(descriptor);
    control = S.borrowReservation(valueEqual, { max: 1, owner, recoveryOwner: tracked, fsImpl: shim, kill, parentOf });
    assert.equal(control.granted, 1, 'a value-equal declared authority binds to the same owner');
    assert.deepEqual(control.slots, [0]);
    assert.equal(control.release(), true, 'the baseline grant releases through its own handle');
    control = null;
  } finally {
    try { control?.release(); } catch { /* private-world cleanup only */ }
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// Canonical alias binding keeps working under the stricter value rule.
S.test('logical owner correction: a canonical directory alias binds to the same owner and keeps its own grant', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
  let direct = null;
  let alias = null;
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
    const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
    const kill = () => {};
    const owner = { pid: 300, ppid: 100 };
    const tracked = assertLogical.trackedOwner({ descriptor, owner, fsImpl: fs, kill, parentOf, sink: owners });
    direct = assertLogical.rawBorrow(descriptor, { owner, sink: owners, max: 1, kill, parentOf });
    assert.equal(direct.granted, 1);
 // A REAL directory symlink inside this private world: the alias path differs from the
 // canonical broker directory while realpath resolves both to the same pool. No
 // platform-specific string rewriting, so the case is not vacuous off darwin.
    const aliasRoot = path.join(tmpRoot, 'alias-world');
    fs.symlinkSync(descriptor.dir, aliasRoot, 'dir');
    const aliased = { ...structuredClone(descriptor), dir: aliasRoot };
    assert.notEqual(aliased.dir, descriptor.dir, 'the alias path really differs from the canonical directory');
    assert.equal(fs.realpathSync(aliased.dir), fs.realpathSync(descriptor.dir), 'both paths resolve to the same broker directory');
    alias = S.borrowReservation(aliased, { max: 1, owner, recoveryOwner: tracked, kill, parentOf });
    const predicted = { aliasDir: aliased.dir, canonicalDir: descriptor.dir, aliasSlots: alias.slots };
    assert.equal(alias.granted, 1, `an alias of the canonical directory binds to the same owner; source-predicted state ${JSON.stringify(predicted)}`);
    assert.deepEqual([...direct.slots, ...alias.slots].sort((left, right) => left - right), [0, 1],
      'the alias borrow partitions the same canonical pool instead of opening a second one');
    assert.equal(alias.release(), true);
    assert.equal(direct.release(), true);
    alias = null;
    direct = null;
  } finally {
    try { alias?.release(); } catch { /* private-world cleanup only */ }
    try { direct?.release(); } catch { /* private-world cleanup only */ }
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// The public surface is not the machinery, and unknown options are inert.
S.test('logical owner correction: overridable public machinery and unknown options cannot change the stamped requester', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const otherRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
  let grant = null;
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
    const other = assertLogical.nestedDescriptor(otherRoot, [0, 1]);
    const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100], [400, 100]]);
    const kill = () => {};
    const owner = { pid: 300, ppid: 100 };
    const tracked = assertLogical.trackedOwner({ descriptor, owner, fsImpl: fs, kill, parentOf, sink: owners });
    const overridden = [];
    const exposed = [];
    for (const name of ['attemptBorrow', 'borrowRaw', 'acquireRawExact']) {
      if (typeof tracked[name] === 'function') {
        const original = tracked[name];
 // Observations only; no assertion runs inside the overridden method.
        tracked[name] = (...args) => {
          overridden.push(name);
          exposed.push(args.some((value) => value && typeof value === 'object' && 'leases' in value && 'acquiring' in value));
          return original.apply(tracked, args);
        };
      }
    }
 // pid 400 is a DESCENDANT of the issuer (100) in this fixture's map, so an
 // implementation that wrongly honours the injected requester is OBSERVED here
 // instead of refusing earlier on ancestry.
    grant = tracked.borrowUpTo({ max: 1, attemptOwner: { pid: 400, ppid: 100 }, callDescriptor: other });
    const stamp = JSON.parse(fs.readFileSync(path.join(S.markerPath(descriptor.dir, descriptor.root.issuer, grant.slots[0]), 'owner.json'), 'utf8'));
    const predicted = {
      overridden,
      exposedPrivateState: exposed.some(Boolean),
      stampedPid: stamp.pid,
      stampedNonce: stamp.delegationNonce,
      otherPoolTouched: fs.existsSync(path.join(other.dir, 'delegations')),
    };
    assert.deepEqual(overridden, [],
      `public borrowUpTo must not route through an overridable public method; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.exposedPrivateState, false,
      `no private state may be handed to an overridable public method; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.stampedPid, 300,
      `unknown options must not change the stamped requester; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.otherPoolTouched, false,
      'an injected callDescriptor must never become the pool this owner writes to');
    assert.equal(grant.release(), true);
    grant = null;
  } finally {
    try { grant?.release(); } catch { /* private-world cleanup only */ }
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(otherRoot, { recursive: true, force: true });
  }
});

// The caller's own graph stays mutable; public-view and returned-grant
// mutation may legitimately be refused, so each attempt is independent and the private
// coverage must be unmoved by any of them.
S.test('logical owner correction: caller coverage mutation stays inert while the caller graph itself stays mutable', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
  const grants = [];
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1, 2, 3]);
    const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
    const kill = () => {};
    const owner = { pid: 300, ppid: 100 };
    const tracked = assertLogical.trackedOwner({ descriptor, owner, fsImpl: fs, kill, parentOf, sink: owners });
    const first = tracked.borrowUpTo({ max: 1 });
    grants.push(first);
    const originalCoverage = first.resource.reservationCoverage.memoryBytes;
 // The caller's own value graph must stay MUTABLE (never frozen by the constructor) ...
    const callerWrite = { applied: false, error: null };
    try {
      descriptor.reservationCoverage.memoryBytes = 999999;
      callerWrite.applied = descriptor.reservationCoverage.memoryBytes === 999999;
    } catch (error) {
      callerWrite.error = String(error && error.name ? error.name : 'error');
    }
 // ... while the public view and the returned grant may legitimately be frozen, so
 // each mutation is attempted independently and a refusal is accepted.
    const attempts = {};
    const attempt = (label, mutate) => {
      try { mutate(); attempts[label] = 'applied'; } catch (error) { attempts[label] = `refused:${error && error.name ? error.name : 'error'}`; }
    };
    attempt('publicView', () => { tracked.descriptor.reservationCoverage.memoryBytes = 888888; });
    attempt('returnedGrant', () => { first.resource.reservationCoverage.memoryBytes = 777777; });
    const second = tracked.borrowUpTo({ max: 1 });
    grants.push(second);
    const predicted = {
      originalCoverage,
      callerWrite,
      attempts,
      observedCoverage: second.resource.reservationCoverage.memoryBytes,
      callerFrozen: Object.isFrozen(descriptor),
      slotFrozen: Object.isFrozen(descriptor.root.slots[0]),
      fsFrozen: Object.isFrozen(fs),
    };
    assert.equal(predicted.callerFrozen, false, 'the constructor must not freeze the caller descriptor graph');
    assert.equal(predicted.slotFrozen, false, 'nor the caller slot records');
    assert.equal(predicted.fsFrozen, false, 'nor the caller-injected filesystem object');
    assert.equal(predicted.callerWrite.applied, true,
      `the caller's own graph stays mutable; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.observedCoverage, originalCoverage,
      `private coverage is a value snapshot no caller/public/grant mutation can move; source-predicted state ${JSON.stringify(predicted)}`);
  } finally {
    for (const entry of grants) { try { entry?.release(); } catch { /* private-world cleanup only */ } }
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// Per-attempt freshness, independent of the coverage case above.
S.test('logical owner correction: each attempt stamps a fresh nonce even when the requested owner carries a fixed one', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
  const grants = [];
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
    const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
    const kill = () => {};
    const fixedNonce = 'f'.repeat(32);
    const requested = { pid: 300, ppid: 100, delegationNonce: fixedNonce };
    const tracked = assertLogical.trackedOwner({ descriptor, owner: requested, fsImpl: fs, kill, parentOf, sink: owners });
    const first = tracked.borrowUpTo({ max: 1 });
    grants.push(first);
    const second = tracked.borrowUpTo({ max: 1 });
    grants.push(second);
    const nonces = [first, second].map((entry) => JSON.parse(fs.readFileSync(
      path.join(S.markerPath(descriptor.dir, descriptor.root.issuer, entry.slots[0]), 'owner.json'), 'utf8')).delegationNonce);
    const predicted = { fixedNonce, nonces, distinct: nonces[0] !== nonces[1], reusesFixed: nonces.includes(fixedNonce) };
    assert.equal(predicted.distinct, true,
      `two sequential attempts must stamp distinct nonces; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.reusesFixed, false,
      `a requested fixed nonce must never become the attempt stamp; source-predicted state ${JSON.stringify(predicted)}`);
  } finally {
    for (const entry of grants) { try { entry?.release(); } catch { /* private-world cleanup only */ } }
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// Real contention is BUSY, never manufactured guard uncertainty.
S.test('logical owner correction: a foreign pool holder makes admission BUSY without manufacturing guard uncertainty', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
  let loan = null;
  let holder = null;
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
    const parentOf = assertLogical.fakeAncestorMap([[100, 1], [300, 100]]);
    const poolDir = path.dirname(S.markerPath(descriptor.dir, descriptor.root.issuer, 0));
    holder = S.createPureLogicalMutationGuard({ poolDir });
    const teardowns = { count: 0 };
    const mutationGuardFactory = ({ poolDir: dir }) => {
      const inner = S.createPureLogicalMutationGuard({ poolDir: dir });
      return {
        poolDir: inner.poolDir,
        tryRun: (callback) => inner.tryRun(callback),
        assertCurrent: (token) => inner.assertCurrent(token),
        snapshot: () => inner.snapshot(),
        retryTeardown: () => { teardowns.count += 1; return inner.retryTeardown(); },
        close: () => inner.close(),
      };
    };
    const tracked = assertLogical.trackedOwner({ descriptor, owner: { pid: 300, ppid: 100 }, kill: () => {}, parentOf, mutationGuardFactory, sink: owners });
    loan = tracked.borrowUpTo({ max: 1 });
    assert.equal(tracked.held(), 1, 'the loan is taken while the pool is free');
    const observed = {};
    const holderResult = holder.tryRun(() => {
 // Observations only: no assertion runs inside the foreign holder's section.
      observed.busyBorrow = assertLogical.thrownBy(() => tracked.borrowUpTo({ max: 1 }));
      observed.busyRelease = loan.release();
      observed.snapshot = tracked.snapshotRecovery();
      observed.teardowns = teardowns.count;
      return 'held';
    });
    const predicted = {
      holderResult,
      borrowCode: observed.busyBorrow && observed.busyBorrow.code ? observed.busyBorrow.code : null,
      borrowMessage: observed.busyBorrow ? String(observed.busyBorrow.message) : null,
      busyRelease: observed.busyRelease,
      guardPending: observed.snapshot.guardPending,
      pendingRows: observed.snapshot.pending.length,
      teardowns: observed.teardowns,
    };
    assert.equal(predicted.borrowCode, CODE_LOGICAL_MUTATION_BUSY,
      `a real foreign holder makes admission BUSY with the contention code; source-predicted state ${JSON.stringify(predicted)}`);
    assert.match(predicted.borrowMessage || '', /exhaust/i, 'BUSY keeps the existing exhaustion text');
    assert.equal(predicted.busyRelease, false, 'a release contended by a foreign holder is not a completed release');
    assert.equal(predicted.guardPending, false,
      `real contention is not uncertain teardown; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.pendingRows, 0,
      `pure contention must not manufacture a failed-borrow row; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.teardowns, 0,
      `a healthy idle guard is never asked to retry teardown; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(loan.release(), true, 'the same loan releases once the foreign holder is gone');
    assert.equal(tracked.held(), 0, 'the completed release drops the loan');
    assert.equal(teardowns.count, 0, 'and still no healthy-guard teardown call');
    loan = null;
  } finally {
    try { loan?.release(); } catch { /* private-world cleanup only */ }
    assertLogical.closeTrackedOwners(owners);
    try { holder?.close(); } catch { /* private-world cleanup only */ }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// Guard-only uncertainty owns exactly one exit listener, and healing it
// never finalizes the loan.
S.test('logical owner correction: guard-only uncertainty installs exactly one exit listener and healing never finalizes the loan', () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
  const state = { armed: false, pending: false, healed: false, lost: false, guardOnly: false };
  let lease = null;
  const baseline = process.listenerCount('exit');
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
    const mutationGuardFactory = ({ poolDir }) => assertLogical.createLostConfirmationGuard({ poolDir, state });
    const tracked = assertLogical.trackedOwner({
      descriptor, owner: { pid: 300, ppid: 100 }, kill: () => {},
      parentOf: assertLogical.fakeAncestorMap([[100, 1], [300, 100]]), mutationGuardFactory, sink: owners,
    });
    lease = tracked.borrowUpTo({ max: 1 });
    state.armed = true;
    const release = lease.release();
    const first = { listeners: process.listenerCount('exit') - baseline, guardPending: tracked.snapshotRecovery().guardPending };
    tracked.snapshotRecovery();
    tracked.retryFailedBorrows();
    const second = { listeners: process.listenerCount('exit') - baseline, guardPending: tracked.snapshotRecovery().guardPending };
    state.healed = true;
    tracked.retryFailedBorrows();
    const third = { listeners: process.listenerCount('exit') - baseline, held: tracked.held(), guardPending: tracked.snapshotRecovery().guardPending };
    const predicted = { release, first, second, third };
    assert.equal(predicted.release, false, 'lost confirmation is not a completed release');
    assert.equal(predicted.first.guardPending, true, 'guard-only uncertainty is reported as guardPending');
    assert.equal(predicted.first.listeners, 1,
      `exactly one temporary exit listener while guard teardown is unresolved; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.second.listeners, 1,
      `repeated observations and retries never accumulate listeners; source-predicted state ${JSON.stringify(predicted)}`);
 // Healing proves the guard teardown clean, but the loan whose release the caller
 // REQUESTED is still live and unfinished, so the temporary listener stays installed.
    assert.equal(predicted.third.guardPending, false,
      `healing really proves the guard teardown clean; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.third.listeners, 1,
      `the listener stays installed while the requested-but-unfinished successful loan remains; source-predicted state ${JSON.stringify(predicted)}`);
    assert.equal(predicted.third.held, 1, 'failed-only recovery never finalizes a successful loan');
    assert.equal(lease.release(), true, 'the same handle completes after healing');
    assert.equal(process.listenerCount('exit') - baseline, 0,
      'completing the requested loan removes the listener exactly once, and no other listener is left behind');
    lease = null;
  } finally {
    state.armed = false;
    state.healed = true;
    try { lease?.release(); } catch { /* private-world cleanup only */ }
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});