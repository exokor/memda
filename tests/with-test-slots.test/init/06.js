'use strict';
const S = require('../state');
const assertLogical = require('../parts/01-assert-logical');
const ownerRead = require('../parts/02-owner-read');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const CODE_LOGICAL_EXHAUSTED = 'TEST_RESOURCE_ADMISSION_LOGICAL_EXHAUSTED';
const CODE_LOGICAL_MUTATION_BUSY = 'TEST_RESOURCE_ADMISSION_LOGICAL_MUTATION_BUSY';
const F_ADMIT_TIMEOUT_CODE = 'TEST_RESOURCE_ADMISSION_TIMEOUT';
const F_ADMIT_TIMEOUT_MESSAGE = 'nested slot reservation is exhausted';



S.test('logical owner proof: a recovery pass whose current guard call throws reports the current outcome', () => {
  const observed = {};
  for (const variant of ['busy', 'foreign']) {
    const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
    const owners = [];
    const fault = { armed: true };
    const state = { mode: 'real', primary: Object.freeze(Object.assign(new Error('injected tryRun failure'), { code: 'INJECTED_TRYRUN' })) };
    let holder = null;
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
      const shim = {
        ...fs,
        rmSync(target, ...args) {
          if (fault.armed && String(target) === failedMarker) throw assertLogical.errnoError('EACCES', 'injected refusal of the failed-claim cleanup');
          return fs.rmSync(target, ...args);
        },
      };
 // Slot 0 stays occupied by an unrelated valid claim, so the exact two-slot borrow is partial.
      const foreignDir = S.markerPath(descriptor.dir, descriptor.root.issuer, 0);
      fs.mkdirSync(foreignDir, { recursive: true });
      fs.writeFileSync(path.join(foreignDir, 'owner.json'),
        JSON.stringify({ ...descriptor.root.issuer, pid: 55555, ppid: 100, delegationNonce: 'f'.repeat(32) }));
      const tracked = assertLogical.trackedOwner({
        descriptor, owner, fsImpl: shim, kill, parentOf,
        mutationGuardFactory: ({ poolDir }) => assertLogical.throwingTryRunGuard({ poolDir, state }), sink: owners,
      });
 // A genuine retained failed claim (cleanup refused), reported as 'refused'.
      const failure = assertLogical.thrownBy(() => S.borrowReservation(descriptor, {
        max: 2, exact: true, owner, recoveryOwner: tracked, fsImpl: shim, kill, parentOf,
      }));
      originalBytes = assertLogical.readMarkerBytes(failedOwnerFile);
      const retained = tracked.snapshotRecovery();
 // First recovery pass: real contention (BUSY) or a readable legacy record (foreign).
      if (variant === 'busy') {
        holder = S.createPureLogicalMutationGuard({ poolDir: path.dirname(S.markerPath(descriptor.dir, descriptor.root.issuer, 0)) });
        holder.tryRun(() => { tracked.retryFailedBorrows(); });
      } else {
        fs.writeFileSync(failedOwnerFile, JSON.stringify({ ...JSON.parse(originalBytes), delegationVersion: 1 }));
        tracked.retryFailedBorrows();
      }
      const firstPass = tracked.snapshotRecovery();
 // The next pass: the guard call itself throws, with the live proof still clean.
      fault.armed = false;
      if (holder) { holder.close(); holder = null; }
      state.mode = 'throw';
      const thrownOnRecovery = assertLogical.thrownBy(() => tracked.retryFailedBorrows());
      const throwingPass = tracked.snapshotRecovery();
 // Heal everything: the original claim drains, and nothing is retained.
      state.mode = 'real';
      if (originalBytes !== null && fs.existsSync(failedMarker)) fs.writeFileSync(failedOwnerFile, originalBytes);
      tracked.retryFailedBorrows();
      const healed = tracked.snapshotRecovery();
      observed[variant] = {
        failureCode: failure && failure.code ? failure.code : null,
        retained: { rows: retained.pending.length, claims: retained.pending.length ? retained.pending[0].claims : null, outcome: retained.pending.length ? retained.pending[0].outcome : null },
        firstPass: { rows: firstPass.pending.length, attempts: firstPass.pending.length ? firstPass.pending[0].attempts : null, outcome: firstPass.pending.length ? firstPass.pending[0].outcome : null },
        throwingPass: {
          threw: thrownOnRecovery ? String(thrownOnRecovery.message) : null,
          primaryEscaped: thrownOnRecovery === state.primary,
          rows: throwingPass.pending.length,
          claims: throwingPass.pending.length ? throwingPass.pending[0].claims : null,
          attempts: throwingPass.pending.length ? throwingPass.pending[0].attempts : null,
          outcome: throwingPass.pending.length ? throwingPass.pending[0].outcome : null,
          guardPending: throwingPass.guardPending,
        },
        healed: { rows: healed.pending.length, markerPresent: failedMarker ? fs.existsSync(failedMarker) : null },
      };
    } finally {
      fault.armed = false;
      state.mode = 'real';
      try { holder?.close(); } catch { /* private-world cleanup only */ }
      if (failedOwnerFile && originalBytes !== null && failedMarker && fs.existsSync(failedMarker)) {
        try { fs.writeFileSync(failedOwnerFile, originalBytes); } catch { /* private-world cleanup only */ }
      }
      assertLogical.closeTrackedOwners(owners);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }
  for (const variant of ['busy', 'foreign']) {
    const entry = observed[variant];
    assert.equal(entry.failureCode, CODE_LOGICAL_EXHAUSTED, `OBSERVED ${JSON.stringify(observed)}: ${variant} starts from a genuine retained failure`);
    assert.equal(entry.retained.outcome, 'refused', `${variant}: the initial failure is reported refused`);
    assert.equal(entry.firstPass.outcome, variant, `${variant}: the first pass reports its own truthful outcome`);
    assert.equal(entry.firstPass.attempts, 2, `${variant}: counted once`);
    assert.equal(entry.throwingPass.threw, null,
      `OBSERVED ${JSON.stringify(observed)}: recovery is non-throwing even when the guard call throws`);
    assert.equal(entry.throwingPass.primaryEscaped, false, `${variant}: the raw injected primary never escapes`);
    assert.equal(entry.throwingPass.outcome, 'threw',
      `OBSERVED ${JSON.stringify(observed)}: the ticked pass reports the CURRENT outcome, never the historical ${variant}`);
    assert.equal(entry.throwingPass.attempts, 3, `${variant}: the throwing pass is counted exactly once`);
    assert.equal(entry.throwingPass.rows, 1, `${variant}: the original claim is still retained`);
    assert.equal(entry.throwingPass.claims, 1, `${variant}: with its claim counted`);
    assert.equal(entry.throwingPass.guardPending, false, `${variant}: a clean live proof is not uncertainty`);
    assert.equal(entry.healed.rows, 0, `${variant}: a healed world drains the retained claim`);
    assert.equal(entry.healed.markerPresent, false, `${variant}: and removes its marker`);
  }
});

// ---------------------------------------------------------------------------
// Logical OWNER proof, part 6 (tests-only): the acquisition LIFETIME gap. An exact
// acquire that is waiting between polls owns no sync attempt, no failed claim and no loan,
// so close() must still refuse it for the WHOLE operation - never terminate the owner
// underneath a pending wait.
// ---------------------------------------------------------------------------

S.test('logical owner proof: close refuses while an exact acquire is still waiting between polls', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
  const realSetTimeout = globalThis.setTimeout;
  const queued = { count: 0 };
 // Witness that the wait really reaches its poll (no real waiting, no timing assertion).
  globalThis.setTimeout = function (...args) { queued.count += 1; return realSetTimeout.apply(this, args); };
  const controller = new AbortController();
  let blocker = null;
  let pending = null;
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0]);
    const parentOf = assertLogical.fakeAncestorMap([[100, 1], [200, 100], [300, 100]]);
    const kill = () => {};
    blocker = assertLogical.rawBorrow(descriptor, { owner: { pid: 200, ppid: 100 }, sink: owners, max: 1, kill, parentOf });
    const waiter = assertLogical.trackedOwner({ descriptor, owner: { pid: 300, ppid: 100 }, kill, parentOf, sink: owners });
    let settled = null;
 // The rejection is captured immediately, so nothing is ever unhandled.
    pending = waiter.acquire({ resource: { cpuSlots: 1 }, signal: controller.signal }).then(
      (grant) => { settled = { ok: true, grant }; return grant; },
      (error) => { settled = { ok: false, code: error && error.code ? error.code : null, name: error && error.name ? error.name : null }; return null; },
    );
 // Drain microtasks so the first attempt really exhausted and its poll is really queued.
    for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
    const queuedAfterFirstAttempt = queued.count;
    const closeDuringWait = waiter.close();
 // Let the wait settle: release the blocker and drive the queued poll.
    const blockerReleased = blocker.release();
    for (let tick = 0; tick < 4 && settled === null; tick += 1) {
      t.mock.timers.tick(25);
      for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
    }
    await pending;                                   // join the ACTUAL pending acquire first
    const afterWait = {
 // Optional diagnostic fields are normalized here so the positive control is actually
 // reachable GREEN; the behaviour assertion itself is unchanged.
      settled: settled === null ? null : { ok: settled.ok, code: settled.code ?? null, name: settled.name ?? null },
      held: waiter.held(),
      guardPending: waiter.snapshotRecovery().guardPending,
    };
    const grant = settled && settled.ok ? settled.grant : null;
    const grantReleased = grant ? grant.release() : null;
    const closeAfter = waiter.close();
 // Every fact is captured BEFORE the first assertion; nothing is pending and no world is gone.
    const predicted = {
      queuedAfterFirstAttempt,
      blockerReleased,
      closeDuringWait: { ok: closeDuringWait.ok, reason: closeDuringWait.reason },
      afterWait,
      grantReleased,
      closeAfter: { ok: closeAfter.ok, reason: closeAfter.reason },
    };
    assert.ok(predicted.queuedAfterFirstAttempt >= 1,
      `OBSERVED ${JSON.stringify(predicted)}: the exact acquire really reached its poll loop`);
    assert.deepEqual(predicted.closeDuringWait, { ok: false, reason: 'active-acquisition' },
      `OBSERVED ${JSON.stringify(predicted)}: close must refuse while an exact acquire is still waiting between polls`);
    assert.equal(predicted.blockerReleased, true, 'the blocker releases its own slot');
    assert.deepEqual(predicted.afterWait.settled, { ok: true, code: null, name: null },
      `OBSERVED ${JSON.stringify(predicted)}: the waiting acquire still settles positively`);
    assert.deepEqual(predicted.afterWait.held, 1, 'and the waiter holds exactly one loan');
    assert.equal(predicted.afterWait.guardPending, false, 'with no manufactured uncertainty');
    assert.equal(predicted.grantReleased, true, 'the granted loan releases');
    assert.deepEqual(predicted.closeAfter, { ok: true, reason: null },
      `OBSERVED ${JSON.stringify(predicted)}: the acquisition counter clears once the wait has settled`);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    controller.abort();
    if (pending) await pending.catch(() => {});
    try { blocker?.release(); } catch { /* private-world cleanup only */ }
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


// One pure case: the physical producer's own claim, read back from disk and handed to the actual
// logical owner. It spawns nothing, opens no SQLite and touches no host port. (The wrapper `main`
// cases that needed a real broker context and real process identity live in
// tests-integration/test-runner-adapter-spawn.test.js.)
// ---------------------------------------------------------------------------

// The physical producer must stamp its REAL claim with the literal V2 delegation tag, and
// the delegated owner must accept a descriptor minted from that real grant. The assertion reads
// the bytes the producer wrote -- a manually upgraded record proves nothing here.
S.test('producer: a real HostSlotBroker claim carries delegationVersion 2, and the owner accepts a descriptor minted from it', async () => {
  const tmpRoot = assertLogical.makeTmpDir();
  let broker;
  let owner;
  try {
    const dir = fs.realpathSync(tmpRoot);
    broker = new S.HostSlotBroker({ dir, capacity: 2, memoryBudgetBytes: 4 * 1024 });
    const lease = await broker.acquire({ phase: 'producer-tag', resource: { cpuSlots: 1, memoryBytes: 512 } });
 // The ACTUAL claim: exactly one numbered slot directory holds the producer's bytes.
    const claimDirs = fs.readdirSync(dir).filter((entry) => /^\d+$/.test(entry) && fs.existsSync(path.join(dir, entry, 'owner.json')));
    assert.equal(claimDirs.length, 1, `expected exactly one physical claim directory under ${dir}, got ${JSON.stringify(fs.readdirSync(dir))}`);
    const record = S.decodeBrokerRecord(JSON.parse(fs.readFileSync(path.join(dir, claimDirs[0], 'owner.json'), 'utf8')), 'owner');
    assert.equal(record.resourceVersion, 2, 'the producer keeps its existing resource version');
    assert.equal(typeof record.delegationVersion, 'number', 'the delegation tag is a literal number, never a string');
    assert.equal(record.delegationVersion, S.VERSION, 'the producer stamps the approved V2 delegation tag');

 // `descriptorFromGrant` takes the AGGREGATE grant shape its approved callers build -- exactly
 // what production's opaque/opportunistic paths pass (`{ slots: [lease], resource, exclusive }`).
 // The lease and its physical record are passed through UNTOUCHED: nothing here stamps or
 // replaces the producer's own bytes.
    const descriptor = S.descriptorFromGrant({
      dir,
      grant: { slots: [lease], resource: lease.resource, exclusive: lease.exclusive },
      owner: lease.records[0].record,
    });
    assert.equal(descriptor.version, S.VERSION);
    owner = new S.DelegatedSlotBroker({ descriptor, owner: { pid: process.pid, ppid: process.ppid }, mutationGuardFactory: S.createPureLogicalMutationGuard });
    const grant = owner.borrowUpTo({ max: 1 });
    assert.equal(grant.granted, 1, 'a real producer grant is accepted by the actual logical owner');
    assert.equal(owner.held(), 1);
    assert.equal(grant.release(), true);
    assert.deepEqual(owner.close(), { ok: true, reason: null, recovery: { ok: true, pending: [], guardPending: false } });
    assert.equal(lease.release(), true);
  } finally {
    try { owner?.releaseAll(); } catch { /* private-world cleanup only */ }
    try { owner?.close(); } catch { /* private-world cleanup only */ }
    try { broker?.releaseAll(); } catch { /* private-world cleanup only */ }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// A lone heavy file reserves ONE atomic weighted lease; the descriptor minted from it must
// give the nested owner that width, so the file's own nested 2-slot lease is admitted.
S.test('weighted reservation: one atomic 2-slot lease mints a descriptor under which a nested 2-slot acquire succeeds', async () => {
  const tmpRoot = assertLogical.makeTmpDir();
  let broker;
  let owner;
  let nested;
  try {
    const dir = fs.realpathSync(tmpRoot);
    broker = new S.HostSlotBroker({ dir, capacity: 4, memoryBudgetBytes: 8 * 1024 });
    const lease = await broker.acquire({ phase: 'weighted', resource: { cpuSlots: 2, memoryBytes: 1024 } });
    assert.equal(lease.records.length, 2, 'the weighted request holds two physical slots atomically');
    const descriptor = S.descriptorFromGrant({ dir, grant: { granted: 2, slots: [lease], resource: lease.resource }, owner: lease.records[0].record });
    owner = new S.DelegatedSlotBroker({ descriptor, owner: { pid: process.pid, ppid: process.ppid }, mutationGuardFactory: S.createPureLogicalMutationGuard });
    assert.equal(owner.capacity, 2, 'the nested owner sees the weighted width');
    nested = await owner.acquire({ resource: { cpuSlots: 2, memoryBytes: 1024 } });
    assert.equal(owner.held() > 0, true);
    assert.equal(nested.release(), true);
    assert.deepEqual(owner.close(), { ok: true, reason: null, recovery: { ok: true, pending: [], guardPending: false } });
    assert.equal(lease.release(), true);
  } finally {
    try { owner?.releaseAll(); } catch { /* private-world cleanup only */ }
    try { owner?.close(); } catch { /* private-world cleanup only */ }
    try { broker?.releaseAll(); } catch { /* private-world cleanup only */ }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

S.test('logical release diagnostic fixture preserves setup failure and removes only positively closed worlds', (t) => {
  const originalMkdtempSync = fs.mkdtempSync;
  const originalClose = S.DelegatedSlotBroker.prototype.close;
  const exitListenersBefore = process.listenerCount('exit');
  const closeResults = [];
  let capturedRoot = null;
  let setupError = null;
  fs.mkdtempSync = function (...args) {
    const created = originalMkdtempSync.apply(this, args);
    if (String(args[0]).startsWith(path.join(os.tmpdir(), 'with-test-slots-'))) capturedRoot = fs.realpathSync(created);
    return created;
  };
  S.DelegatedSlotBroker.prototype.close = function (...args) {
    const result = originalClose.apply(this, args);
    closeResults.push(result);
    return result;
  };
  try {
    try { assertLogical.makeLogicalReleaseDiagnosticWorld(t, { mainSlots: 3 }); }
    catch (error) { setupError = error; }
    assert.ok(setupError, 'the required sibling borrow fails after the first grant claims all three slots');
    assert.equal(setupError.code, CODE_LOGICAL_EXHAUSTED);
    assert.equal(setupError.message, 'nested slot reservation is exhausted', 'cleanup preserves the original setup failure');
    assert.ok(closeResults.length > 0, 'the partially constructed tracked owner is closed');
    assert.ok(closeResults.every((result) => result.ok === true
      && result.reason === null
      && result.recovery?.ok === true
      && result.recovery.pending.length === 0
      && result.recovery.guardPending === false), 'the private world is removed only after positive close proof');
    assert.ok(capturedRoot, 'the private temporary root was observed');
    assert.equal(fs.existsSync(capturedRoot), false, 'the positively closed setup-failure world is removed');
    assert.equal(process.listenerCount('exit'), exitListenersBefore, 'partial setup leaves no exit-listener debt');
  } finally {
    fs.mkdtempSync = originalMkdtempSync;
    S.DelegatedSlotBroker.prototype.close = originalClose;
  }
});

S.test('logical release notes: each reachable first-negative branch emits one fixed secret-free tag', async (t) => {
  const cases = [
    {
      name: 'SECTION_NOT_ENTERED', reason: 'SECTION_NOT_ENTERED',
      configure: (world) => { world.behavior.notEntered = 2; },
    },
    {
      name: 'SECTION_THREW', reason: 'SECTION_THREW',
      configure: (world) => { world.behavior.throwNext = 2; },
    },
    {
      name: 'SECTION_THREW (falsy null)', reason: 'SECTION_THREW',
      configure: (world) => { world.behavior.throwNext = 2; world.behavior.throwValue = null; },
    },
    {
      name: 'GUARD_PROOF_UNVERIFIED', reason: 'GUARD_PROOF_UNVERIFIED', mode: 'proof',
      configure: (world) => { world.proof.arm = true; },
    },
    {
      name: 'TEARDOWN_UNVERIFIED', reason: 'TEARDOWN_UNVERIFIED', mode: 'proof',
      configure: (world) => {
        world.proof.pending = true;
        assert.throws(() => world.owner.borrowUpTo({ max: 1 }), /logical mutation guard/,
          'a public failed acquisition can establish pending proof before the first release');
        assert.equal(world.owner.snapshotRecovery().guardPending, true);
      },
    },
    {
      name: 'CLAIM_FOREIGN', reason: 'CLAIM_FOREIGN',
      configure: (world) => {
        const slot = world.grant.slots[0];
        const original = JSON.parse(world.markerBytes.get(slot).toString('utf8'));
        fs.writeFileSync(world.markerFile(slot), JSON.stringify({ ...original, pid: 400 }));
        world.foreignSlots = [slot];
      },
    },
    {
      name: 'CLAIM_RETAINED', reason: 'CLAIM_RETAINED',
      configure: (world) => {
        world.rmFault = { path: world.marker(world.grant.slots[0]), calls: 0, code: 'EACCES' };
      },
    },
    {
      name: 'CLAIM_MIXED', reason: 'CLAIM_MIXED',
      configure: (world) => {
        const foreignSlot = world.grant.slots[0];
        const retainedSlot = world.grant.slots[1];
        const original = JSON.parse(world.markerBytes.get(foreignSlot).toString('utf8'));
        fs.writeFileSync(world.markerFile(foreignSlot), JSON.stringify({ ...original, pid: 400 }));
        world.foreignSlots = [foreignSlot];
        world.rmFault = { path: world.marker(retainedSlot), calls: 0, code: 'EACCES' };
      },
    },
    {
      name: 'LOAN_BUSY', reason: 'LOAN_BUSY',
      configure: (world) => { world.behavior.reenterNext = true; world.behavior.notEntered = 1; },
    },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, (caseT) => assertLogical.runLogicalReleaseNoteCell(caseT, scenario));
  }
});

S.test('logical release notes: success is silent and a throwing note writer cannot change release authority', async (t) => {
  await t.test('successful release emits no note', (caseT) => {
    const world = assertLogical.makeLogicalReleaseDiagnosticWorld(caseT);
    let probe = null;
    const exitCodeBefore = Object.getOwnPropertyDescriptor(process, 'exitCode') || null;
    try {
      const siblingBytes = fs.readFileSync(world.markerFile(world.sibling.slots[0]));
      probe = assertLogical.installLogicalReleaseNoteProbe(world);
      assert.equal(world.grant.release(), true);
      assert.deepEqual(probe.notes, []);
      assert.equal(fs.readFileSync(world.markerFile(world.sibling.slots[0]), 'utf8'), siblingBytes.toString('utf8'));
      assert.equal(world.sibling.release(), true);
      assert.deepEqual(Object.getOwnPropertyDescriptor(process, 'exitCode') || null, exitCodeBefore);
    } finally { probe?.restore(); }
  });

  await t.test('a synchronous note write throw is contained and the same retained loan later heals', (caseT) => {
    assertLogical.runLogicalReleaseNoteCell(caseT, {
      reason: 'SECTION_NOT_ENTERED',
      configure: (world) => { world.behavior.notEntered = 2; },
      throwOnNote: true,
    });
  });
});

S.test('logical release notes: a reentrant note writer gets the unchanged busy refusal without a duplicate line', (t) => {
  const world = assertLogical.makeLogicalReleaseDiagnosticWorld(t);
  let probe = null;
  const exitCodeBefore = Object.getOwnPropertyDescriptor(process, 'exitCode') || null;
  try {
    world.behavior.notEntered = 1;
    let nested = null;
    probe = assertLogical.installLogicalReleaseNoteProbe(world, { onNote: () => { nested = world.grant.release(); } });
    assert.equal(world.grant.release(), false);
    assert.equal(nested, false, 'the same loan is still refused while its outer release is busy');
    assert.deepEqual(probe.notes, ['[logical-release-note] reason=LREL_SECTION_NOT_ENTERED\n']);
    assertLogical.assertLogicalReleaseNote(probe, 'SECTION_NOT_ENTERED');
    world.heal();
    assert.equal(world.grant.release(), true);
    assert.equal(world.grant.release(), true);
    assert.deepEqual(probe.notes, ['[logical-release-note] reason=LREL_SECTION_NOT_ENTERED\n']);
    assert.deepEqual(Object.getOwnPropertyDescriptor(process, 'exitCode') || null, exitCodeBefore);
    assert.equal(world.sibling.release(), true);
  } finally { probe?.restore(); }
});

S.test('logical release waiter capability is private, identity-based, and recognizes only minted grants', async (t) => {
  const getWaiter = require('../../../tools/test-slot-delegation.js').getLogicalReleaseWaiter;
  assert.equal(typeof getWaiter, 'function', 'the module must export the private logical-release waiter lookup');
  const world = assertLogical.makeLogicalReleaseDiagnosticWorld(t);
  let getterReads = 0;
  const forged = Object.defineProperties({}, {
    release: { get() { getterReads += 1; throw new Error('SECRET_FORGED_RELEASE_GETTER'); } },
    then: { get() { getterReads += 1; throw new Error('SECRET_FORGED_THENABLE_GETTER'); } },
  });
  const proxy = new Proxy({}, { get() { getterReads += 1; throw new Error('SECRET_FORGED_PROXY_GETTER'); } });
  assert.equal(getWaiter(forged), null);
  assert.equal(getWaiter(proxy), null);
  assert.equal(getWaiter({ ...world.grant }), null, 'a shallow clone is not the minted capability');
  const rawWaiter = getWaiter(world.grant);
  assert.equal(typeof rawWaiter, 'function', 'the actual raw grant is recognized');
  assert.equal(getWaiter(world.grant), rawWaiter, 'repeated lookup returns the same private waiter');
  assert.equal(getterReads, 0, 'unknown grants are inspected by identity without property reads');

  let wrapped = null;
  try { wrapped = await world.owner.acquire({ resource: { cpuSlots: 1 } }); }
  catch (error) { assert.fail(`the fixture has an unclaimed slot for the wrapped-grant control: ${error.message}`); }
  assert.ok(wrapped, 'the real acquire path returns its wrapped grant');
  const wrappedWaiter = getWaiter(wrapped);
  assert.equal(typeof wrappedWaiter, 'function', 'the actual acquire wrapper is independently recognized');
  assert.equal(getWaiter(wrapped), wrappedWaiter);
  const rawProof = rawWaiter({ deadlineMs: S.performance.now() + 1_000 });
  assert.ok(rawProof instanceof Promise, 'the waiter exposes a native promise rather than an assimilated thenable');
  assert.equal(rawWaiter({ deadlineMs: S.performance.now() + 2_000 }), rawProof,
    'all raw-loan calls return the identical native promise');
  assert.equal(await rawProof, true);
  const wrappedProof = wrappedWaiter({ deadlineMs: S.performance.now() + 1_000 });
  assert.ok(wrappedProof instanceof Promise);
  assert.equal(wrappedWaiter({ deadlineMs: S.performance.now() + 2_000 }), wrappedProof,
    'repeated lookup calls on the wrapped loan retain its one promise');
  assert.equal(await wrappedProof, true);
  assert.equal(world.grant.release(), true, 'the synchronous compatibility path remains available');
  assert.equal(wrapped.release(), true);
  assert.equal(world.sibling.release(), true);
});

S.test('logical release waiter makes one immediate positive pass even when already interrupted', async (t) => {
  const getWaiter = require('../../../tools/test-slot-delegation.js').getLogicalReleaseWaiter;
  assert.equal(typeof getWaiter, 'function', 'the module must export the private logical-release waiter lookup');
  for (const control of [
    { name: 'expired deadline', options: () => ({ deadlineMs: 0 }) },
    { name: 'pre-aborted signal', options: () => { const controller = new AbortController(); controller.abort(); return { deadlineMs: S.performance.now() + 1_000, signal: controller.signal }; } },
  ]) {
    await t.test(control.name, async (caseT) => {
      const world = assertLogical.makeLogicalReleaseDiagnosticWorld(caseT);
      const noteProbe = assertLogical.installLogicalReleaseNoteProbe(world);
      assert.equal(typeof getWaiter, 'function', 'the module must export the private logical-release waiter lookup');
      try {
        const siblingBytes = fs.readFileSync(world.markerFile(world.sibling.slots[0]));
        const waiter = getWaiter(world.grant);
        assert.equal(typeof waiter, 'function');
        const result = await waiter(control.options());
        assert.equal(result, true, 'a completed first pass takes precedence over cancellation or expiry');
        assert.equal(fs.existsSync(world.markerFile(world.grant.slots[0])), false);
        assert.equal(fs.readFileSync(world.markerFile(world.sibling.slots[0]), 'utf8'), siblingBytes.toString('utf8'));
        assert.deepEqual(noteProbe.notes, [], 'successful cleanup remains silent');
        assert.equal(world.owner.held(), 1);
        assert.equal(world.sibling.release(), true);
      } finally { noteProbe.restore(); }
    });
  }
});

S.test('logical release waiter defers only clean non-entry and keeps one first-owner promise and authority', async (t) => {
  const getWaiter = require('../../../tools/test-slot-delegation.js').getLogicalReleaseWaiter;
  assert.equal(typeof getWaiter, 'function', 'the module must export the private logical-release waiter lookup');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 100;
  t.mock.method(S.performance, 'now', () => now);
  const world = assertLogical.makeLogicalReleaseDiagnosticWorld(t);
  world.behavior.notEntered = 1;
  const notes = assertLogical.installLogicalReleaseNoteProbe(world);
  t.after(() => notes.restore());
  const firstController = new AbortController();
  const laterController = new AbortController();
  laterController.abort();
  const waiter = getWaiter(world.grant);
  assert.equal(typeof waiter, 'function');
  let reentrantPromise = null;
  const firstOptions = {
    get deadlineMs() {
      reentrantPromise = waiter({ deadlineMs: 500, signal: laterController.signal });
      return 200;
    },
    get signal() { return firstController.signal; },
  };
  const attemptsBeforeWait = world.guardCounts.tryRun;
  const pending = waiter(firstOptions);
  try {
    assert.equal(reentrantPromise, pending, 'the native promise is published before option getters execute');
    const laterJoin = waiter({ deadlineMs: 101, signal: laterController.signal });
    assert.equal(laterJoin, pending, 'a later joiner cannot replace the original authority');
    assert.equal(typeof pending.then, 'function', 'the capability returns a native promise');
    assert.equal(world.guardCounts.tryRun - attemptsBeforeWait, 1, 'reentry and later join add no second first pass');
    let settled = null;
    pending.then((value) => { settled = value; }, () => { settled = 'rejected'; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, null, 'known clean contention remains pending before clock advancement');
    assert.equal(world.owner.held(), 2, 'the same requested loan and sibling remain held');
    assert.deepEqual(notes.notes, [], 'intermediate clean deferral emits no uncertainty note');
    laterController.abort();
    assert.equal(settled, null, 'a later already-aborted joiner does not cancel the first owner');
    world.heal();
    now = 125;
    t.mock.timers.tick(25);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(await pending, true, 'the original active authority permits the healed clean pass');
    assert.equal(settled, true);
    assert.equal(waiter({ deadlineMs: 900 }), pending, 'settlement does not replace or reset the proof');
    assert.equal(world.owner.held(), 1);
    assert.equal(world.sibling.release(), true);
  } finally {
    firstController.abort();
    await pending;
    notes.restore();
  }
});

S.test('logical release waiter uses an absolute deadline and an abort settles the first proof false', async (t) => {
  const getWaiter = require('../../../tools/test-slot-delegation.js').getLogicalReleaseWaiter;
  assert.equal(typeof getWaiter, 'function', 'the module must export the private logical-release waiter lookup');
  for (const control of ['deadline', 'abort']) {
    await t.test(control, async (caseT) => {
      caseT.mock.timers.enable({ apis: ['setTimeout'] });
      let now = 1_000;
      caseT.mock.method(S.performance, 'now', () => now);
      const world = assertLogical.makeLogicalReleaseDiagnosticWorld(caseT);
      world.behavior.notEntered = control === 'deadline' ? 2 : 1;
      const delays = [];
      const originalSetTimeout = globalThis.setTimeout;
      caseT.mock.method(globalThis, 'setTimeout', function (callback, delay, ...args) {
        delays.push(delay);
        return originalSetTimeout.call(this, callback, delay, ...args);
      });
      assert.equal(typeof getWaiter, 'function', 'the module must export the private logical-release waiter lookup');
      const waiter = getWaiter(world.grant);
      assert.equal(typeof waiter, 'function');
      const controller = new AbortController();
      const deadlineMs = control === 'deadline' ? 1_030 : 2_000;
      let pending = null;
      try {
        pending = waiter({ deadlineMs, signal: controller.signal });
        let settled = null;
        pending.then((value) => { settled = value; }, () => { settled = 'rejected'; });
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(settled, null, 'the exact loan remains pending during clean non-entry');
        assert.ok(delays.length > 0 && delays.every((delay) => Number.isFinite(delay) && delay >= 0 && delay <= deadlineMs - now),
          'each existing poll is clipped to the remaining absolute deadline');
        if (control === 'deadline') {
          delays.length = 0;
          now = 1_025;
          caseT.mock.timers.tick(25);
          await new Promise((resolve) => setImmediate(resolve));
          assert.equal(settled, null, 'a poll before the absolute deadline may defer again');
          assert.ok(delays.length > 0 && delays.every((delay) => Number.isFinite(delay) && delay >= 0 && delay <= 5),
            'the next poll is clipped to the five milliseconds remaining');
          const attemptsAtLastCleanDeferral = world.guardCounts.tryRun;
          now = 1_030;
          caseT.mock.timers.tick(5);
          await new Promise((resolve) => setImmediate(resolve));
          assert.equal(world.guardCounts.tryRun, attemptsAtLastCleanDeferral,
            'an observed absolute expiry performs no additional guarded mutation');
        } else {
          const attemptsBeforeAbort = world.guardCounts.tryRun;
          controller.abort();
          caseT.mock.timers.tick(25);
          await new Promise((resolve) => setImmediate(resolve));
          assert.equal(world.guardCounts.tryRun, attemptsBeforeAbort, 'cancellation is checked before another mutation');
        }
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(await pending, false, 'expiry or first-owner cancellation settles false');
        assert.equal(settled, false);
        assert.equal(waiter({ deadlineMs: 9_000 }), pending, 'the immutable false proof is retained after authority changes');
        assert.equal(world.owner.held(), 2, 'unresolved authority is retained for explicit recovery');
        world.heal();
        assert.equal(world.grant.release(), true, 'the old synchronous recovery remains available');
        assert.equal(world.sibling.release(), true);
      } finally {
        controller.abort();
        if (pending) await pending;
      }
    });
  }
});

S.test('logical release waiter refuses malformed policy and never polls on invalid input', async (t) => {
  const getWaiter = require('../../../tools/test-slot-delegation.js').getLogicalReleaseWaiter;
  assert.equal(typeof getWaiter, 'function', 'the module must export the private logical-release waiter lookup');
  const invalidCases = [
    ['missing deadline', {}], ['NaN deadline', { deadlineMs: NaN }],
    ['infinite deadline', { deadlineMs: Infinity }], ['negative deadline', { deadlineMs: -1 }],
    ['primitive options', 5], ['null options', null],
    ['malformed signal', { deadlineMs: S.performance.now() + 100, signal: {} }],
    ['throwing option getter', Object.defineProperty({}, 'deadlineMs', { get() { throw new Error('SECRET_INVALID_RELEASE_POLICY'); } })],
  ];
  for (const [name, options] of invalidCases) {
    await t.test(name, async (caseT) => {
      caseT.mock.timers.enable({ apis: ['setTimeout'] });
      let now = 100;
      caseT.mock.method(S.performance, 'now', () => now);
      const delays = [];
      const originalSetTimeout = globalThis.setTimeout;
      caseT.mock.method(globalThis, 'setTimeout', function (callback, delay, ...args) {
        delays.push(delay);
        return originalSetTimeout.call(this, callback, delay, ...args);
      });
      const world = assertLogical.makeLogicalReleaseDiagnosticWorld(caseT);
      world.behavior.notEntered = 1;
      const before = assertLogical.logicalReleaseDiagnosticCounts(world);
      assert.equal(typeof getWaiter, 'function', 'the module must export the private logical-release waiter lookup');
      const waiter = getWaiter(world.grant);
      assert.equal(typeof waiter, 'function');
      let result;
      assert.doesNotThrow(() => { result = waiter(options); }, 'invalid authority never escapes synchronously');
      assert.equal(typeof result.then, 'function', 'invalid authority still settles through the owned native promise');
      assert.equal(await result, false);
      assert.ok(assertLogical.logicalReleaseDiagnosticCounts(world).guard.tryRun - before.guard.tryRun <= 1,
        'invalid input performs at most its initial nonblocking check');
      assert.deepEqual(delays, [], 'invalid input never schedules a poll');
      assert.equal(world.owner.held(), 2);
      world.heal();
      assert.equal(world.grant.release(), true);
      assert.equal(world.sibling.release(), true);
    });
  }
});

S.test('logical release waiter does not defer any previously observed hard negative', async (t) => {
  const getWaiter = require('../../../tools/test-slot-delegation.js').getLogicalReleaseWaiter;
  assert.equal(typeof getWaiter, 'function', 'the module must export the private logical-release waiter lookup');
  const scenarios = [
    { name: 'throw including falsy null', configure: (world) => { world.behavior.throwNext = 1; world.behavior.throwValue = null; } },
    { name: 'unverified guard proof', mode: 'proof', configure: (world) => { world.proof.arm = true; } },
    { name: 'unverified teardown', mode: 'proof', configure: (world) => {
      world.proof.pending = true;
      assert.throws(() => world.owner.borrowUpTo({ max: 1 }), /logical mutation guard/,
        'a failed public acquisition establishes the retained teardown proof');
    } },
    { name: 'foreign claim', configure: (world) => {
      const slot = world.grant.slots[0];
      const original = JSON.parse(world.markerBytes.get(slot).toString('utf8'));
      fs.writeFileSync(world.markerFile(slot), JSON.stringify({ ...original, pid: 400 }));
      world.foreignSlots = [slot];
    } },
    { name: 'retained claim', configure: (world) => { world.rmFault = { path: world.marker(world.grant.slots[0]), calls: 0 }; } },
    { name: 'partial removal', mainSlots: 2, configure: (world) => { world.rmFault = { path: world.marker(world.grant.slots[1]), calls: 0 }; } },
    { name: 'loan reentrancy', configure: (world) => { world.behavior.reenterNext = true; world.behavior.notEntered = 1; } },
  ];
  for (const scenario of scenarios) {
    await t.test(scenario.name, async (caseT) => {
      assert.equal(typeof getWaiter, 'function', 'the module must export the private logical-release waiter lookup');
      const world = assertLogical.makeLogicalReleaseDiagnosticWorld(caseT, { mainSlots: scenario.mainSlots || 1, guardMode: scenario.mode || 'pure' });
      scenario.configure(world);
      const waiter = getWaiter(world.grant);
      assert.equal(typeof waiter, 'function');
      assert.equal(world.grant.release(), false, 'the synchronous negative is observed first');
      const proof = waiter({ deadlineMs: S.performance.now() + 10_000 });
      assert.equal(await proof, false, 'a prior hard negative cannot become a fresh qualification');
      assert.equal(waiter({ deadlineMs: S.performance.now() + 20_000 }), proof, 'the immutable negative proof is not reset');
      world.heal();
      assert.equal(world.grant.release(), true, 'explicit raw recovery still releases the retained loan');
      assert.equal(world.sibling.release(), true);
    });
  }
});

S.test('logical release waiter refuses fresh hard negatives without polling or weakening callback-started refusal', async (t) => {
  const getWaiter = require('../../../tools/test-slot-delegation.js').getLogicalReleaseWaiter;
  assert.equal(typeof getWaiter, 'function', 'the module must export the private logical-release waiter lookup');
  const scenarios = [
    { name: 'throw including null', configure: (world) => { world.behavior.throwNext = 1; world.behavior.throwValue = null; } },
    { name: 'guard proof unverified', mode: 'proof', configure: (world) => { world.proof.arm = true; } },
    { name: 'teardown unverified', mode: 'proof', configure: (world) => {
      world.proof.pending = true;
      assert.throws(() => world.owner.borrowUpTo({ max: 1 }), /logical mutation guard/);
    } },
    { name: 'foreign claim', configure: (world) => {
      const slot = world.grant.slots[0];
      const original = JSON.parse(world.markerBytes.get(slot).toString('utf8'));
      fs.writeFileSync(world.markerFile(slot), JSON.stringify({ ...original, pid: 400 }));
      world.foreignSlots = [slot];
    } },
    { name: 'retained claim', configure: (world) => { world.rmFault = { path: world.marker(world.grant.slots[0]), calls: 0 }; } },
    { name: 'mixed claims', mainSlots: 2, configure: (world) => {
      const foreign = world.grant.slots[0];
      const retained = world.grant.slots[1];
      const original = JSON.parse(world.markerBytes.get(foreign).toString('utf8'));
      fs.writeFileSync(world.markerFile(foreign), JSON.stringify({ ...original, pid: 400 }));
      world.foreignSlots = [foreign];
      world.rmFault = { path: world.marker(retained), calls: 0 };
    } },
    { name: 'partial removal', mainSlots: 2, configure: (world) => { world.rmFault = { path: world.marker(world.grant.slots[1]), calls: 0 }; } },
    { name: 'loan reentrancy', configure: (world) => { world.behavior.reenterNext = true; world.behavior.notEntered = 1; } },
    { name: 'callback started then busy refusal', configure: (world) => { world.behavior.callbackStartedNotEntered = 1; } },
  ];
  for (const scenario of scenarios) {
    await t.test(scenario.name, async (caseT) => {
      assert.equal(typeof getWaiter, 'function', 'the module must export the private logical-release waiter lookup');
      caseT.mock.timers.enable({ apis: ['setTimeout'] });
      const delays = [];
      const originalSetTimeout = globalThis.setTimeout;
      caseT.mock.method(globalThis, 'setTimeout', function (callback, delay, ...args) {
        delays.push(delay);
        return originalSetTimeout.call(this, callback, delay, ...args);
      });
      const world = assertLogical.makeLogicalReleaseDiagnosticWorld(caseT, { mainSlots: scenario.mainSlots || 1, guardMode: scenario.mode || 'pure' });
      scenario.configure(world);
      const waiter = getWaiter(world.grant);
      assert.equal(typeof waiter, 'function');
      const controller = new AbortController();
      const proof = waiter({ deadlineMs: S.performance.now() + 10_000, signal: controller.signal });
      let settled = null;
      proof.then((value) => { settled = value; }, () => { settled = 'rejected'; });
      try {
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(settled, false, 'a fresh hard negative settles immediately rather than entering the poll loop');
        assert.equal(waiter({ deadlineMs: S.performance.now() + 20_000 }), proof, 'the same negative proof cannot be reset');
        assert.deepEqual(delays, [], 'hard negatives never schedule polling');
        if (scenario.name === 'callback started then busy refusal') {
          assert.ok(world.grant.slots.every((slot) => !fs.existsSync(world.markerFile(slot))),
            'the callback-started seam removed all markers before the guard returned busy');
        }
        world.heal();
        assert.equal(world.grant.release(), true, 'explicit raw recovery remains available after the immutable proof');
        assert.equal(world.sibling.release(), true);
      } finally {
        controller.abort();
        await proof;
      }
    });
  }
});

S.test('logical release waiter observes synchronous raw recovery during a pending clean wait exactly once', async (t) => {
  const getWaiter = require('../../../tools/test-slot-delegation.js').getLogicalReleaseWaiter;
  assert.equal(typeof getWaiter, 'function', 'the module must export the private logical-release waiter lookup');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 10;
  t.mock.method(S.performance, 'now', () => now);
  const world = assertLogical.makeLogicalReleaseDiagnosticWorld(t);
  world.behavior.notEntered = 1;
  let ownMarkerRemovals = 0;
  const originalRmSync = world.fsImpl.rmSync;
  world.fsImpl.rmSync = function (target, ...args) {
    if (String(target) === world.marker(world.grant.slots[0])) ownMarkerRemovals += 1;
    return originalRmSync.call(this, target, ...args);
  };
  const waiter = getWaiter(world.grant);
  assert.equal(typeof waiter, 'function');
  const controller = new AbortController();
  const pending = waiter({ deadlineMs: 500, signal: controller.signal });
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(world.grant.release(), true, 'synchronous recovery completes the same live loan while the waiter sleeps');
    now = 35;
    t.mock.timers.tick(25);
    assert.equal(await pending, true, 'the waiter rechecks completion after its poll');
    assert.equal(ownMarkerRemovals, 1, 'the marker is removed exactly once');
    assert.equal(world.owner.held(), 1, 'only the untouched sibling remains held');
    assert.equal(world.sibling.release(), true);
  } finally {
    controller.abort();
    await pending;
  }
});

S.test('logical release positive outcomes never read an irrelevant refusal reason', async (t) => {
  const getWaiter = require('../../../tools/test-slot-delegation.js').getLogicalReleaseWaiter;
  assert.equal(typeof getWaiter, 'function');
  for (const mode of ['raw', 'waiter']) {
    await t.test(mode, async (caseT) => {
      const world = assertLogical.makeLogicalReleaseDiagnosticWorld(caseT);
      world.behavior.positiveReasonGetter = true;
      const result = mode === 'raw' ? world.grant.release()
        : await getWaiter(world.grant)({ deadlineMs: S.performance.now() + 1_000 });
      assert.equal(result, true, 'entered:true does not inspect an unrelated refusal-only field');
      assert.equal(world.owner.held(), 1);
      world.heal();
      assert.equal(world.sibling.release(), true);
    });
  }
});

S.test('logical release first-pass exception does not extend to interrupted post-wake recovery', async (t) => {
  const getWaiter = require('../../../tools/test-slot-delegation.js').getLogicalReleaseWaiter;
  assert.equal(typeof getWaiter, 'function');
  for (const mode of ['deadline', 'abort']) {
    await t.test(mode, async (caseT) => {
      caseT.mock.timers.enable({ apis: ['setTimeout'] });
      let now = 10;
      caseT.mock.method(S.performance, 'now', () => now);
      const world = assertLogical.makeLogicalReleaseDiagnosticWorld(caseT);
      world.behavior.notEntered = 1;
      const controller = new AbortController();
      const waiter = getWaiter(world.grant);
      const pending = waiter({ deadlineMs: 500, signal: controller.signal });
      try {
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(world.grant.release(), true, 'raw recovery may physically finish the pending loan');
        const calls = world.guardCounts.tryRun;
        now = mode === 'deadline' ? 500 : 35;
        caseT.mock.timers.tick(25);
        if (mode === 'abort') controller.abort();
        assert.equal(await pending, false, 'only the first pass may win over an observed interruption');
        assert.equal(world.guardCounts.tryRun, calls, 'no new mutation is attempted after the wait');
        assert.equal(waiter({ deadlineMs: 9_000 }), pending, 'physical recovery cannot reset qualification');
        assert.equal(world.sibling.release(), true);
      } finally {
        controller.abort();
        await pending;
      }
    });
  }
});

// ---------------------------------------------------------------------------
// The admission-timeout diagnostic:
// the terminal admission timeout is the ONLY carrier of retained, redacted evidence about the
// boundary that selected it. The observation happens strictly AFTER the pre-existing deadline
// condition has selected the timeout, is point-in-time (never an atomic availability or liveness
// proof), mutates nothing, and can never replace the selected timeout, its code, its message or
// the cleanup that already ran.
// ---------------------------------------------------------------------------





S.F_ADMIT_LINE_PREFIX = `[with-test-slots] admission aborted: ${F_ADMIT_TIMEOUT_MESSAGE}; logical diagnostic `;
S.F_ADMIT_DIAGNOSTIC_KEYS = [
  'version', 'waitedMs', 'polls', 'busyPolls', 'exhaustedPolls', 'lastCode',
  'requestedCpu', 'requestedMemoryBytes', 'ancestorCpu', 'ancestorMemoryBytes',
  'heldLoans', 'failedBorrows', 'retainedClaims', 'guardPending', 'observationsAtomic',
  'omittedSlots', 'slots',
];
S.F_ADMIT_COUNTER_KEYS = [
  'waitedMs', 'polls', 'busyPolls', 'exhaustedPolls', 'requestedCpu', 'requestedMemoryBytes',
  'ancestorCpu', 'ancestorMemoryBytes', 'heldLoans', 'failedBorrows', 'retainedClaims', 'omittedSlots',
];
S.F_ADMIT_SLOT_KEYS = ['slot', 'state', 'pid', 'ppid', 'version'];
S.F_ADMIT_SLOT_STATES = ['absent', 'present', 'unreadable', 'nonregular', 'unknown'];
S.F_ADMIT_RETRIED_CODES = [CODE_LOGICAL_EXHAUSTED, CODE_LOGICAL_MUTATION_BUSY];

// The admission-timeout owner-record read probe. Every fd syscall the observation makes for an owner
// record goes through this shim, so the contract's bounds are counted rather than assumed:
// bounded byte requests, no read at all for an oversized or nonregular record, and exactly ONE
// close per successful open -- including a failed or truncated read. Faults are armed for ONE
// exact path so a neighbouring record is never disturbed, and `disarm()` puts the shim back to
// the real filesystem for private fixture teardown while the captured calls stay readable.


S.processExitListenerCount = () => require('node:events').getEventListeners(process, 'exit').length;

S.test('a guard contention timeout reports BUSY polls, never a fabricated exhaustion', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const world = await ownerRead.runAdmissionTimeoutWorld(t, { waiterGuardFactory: ownerRead.busyMutationGuardFactory });
  ownerRead.assertCleanWorldTeardown(world.teardown);
  const terminal = world.settled.error;
  assert.equal(world.settled.ok, false, 'the caller deadline still settles the wait');
  assert.equal(terminal.code, F_ADMIT_TIMEOUT_CODE, 'a BUSY-only wait keeps the unchanged terminal code');
  assert.equal(terminal.message, F_ADMIT_TIMEOUT_MESSAGE, 'and the unchanged terminal message');
  const diagnostic = terminal.logicalAdmissionDetails;
  assertLogical.assertLogicalAdmissionDiagnostic(diagnostic, { requestedCpu: 1, requestedMemoryBytes: 0, slotCount: 1 });
  assert.equal(diagnostic.lastCode, CODE_LOGICAL_MUTATION_BUSY, 'the retained last code names the retried contention');
  assert.ok(diagnostic.busyPolls >= 1, 'at least one poll was a guard contention');
  assert.equal(diagnostic.exhaustedPolls, 0, 'no poll of this wait was genuine exhaustion');
  assert.equal(diagnostic.polls, diagnostic.busyPolls, 'each poll ends in exactly one retried code');
  assert.deepEqual(diagnostic.slots, [{ slot: 0, state: 'present', pid: 200, ppid: 100, version: 2 }],
    'a contending guard never hides the occupying owner');
  assert.equal(world.after.blockerStampUnchanged, true, 'the observation mutates nothing');
  assert.equal(world.after.waiterHeld, 0, 'and hands out no loan');
});

S.test('observing a retried refusal does not read its code again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const codeReads = [];
  const world = await ownerRead.runAdmissionTimeoutWorld(t, {
    waiterGuardFactory({ poolDir }) {
      const guard = S.createPureLogicalMutationGuard({ poolDir });
      return {
        ...guard,
        tryRun() {
          const index = codeReads.push(0) - 1;
          const refusal = new Error('synthetic exhausted refusal');
          Object.defineProperty(refusal, 'code', {
            get() {
              codeReads[index] += 1;
              if (codeReads[index] > 1) throw new Error('SYNTHETIC_REPEATED_CODE_READ');
              return CODE_LOGICAL_EXHAUSTED;
            },
          });
          throw refusal;
        },
      };
    },
  });
  ownerRead.assertCleanWorldTeardown(world.teardown);
  assert.equal(world.settled.ok, false);
  assert.equal(world.settled.error.code, F_ADMIT_TIMEOUT_CODE, 'the original timeout still settles the wait');
  assert.ok(codeReads.length >= 1);
  assert.deepEqual(codeReads, codeReads.map(() => 1), 'accounting reuses the original retry decision');
  assert.equal(world.settled.error.logicalAdmissionDetails.exhaustedPolls, codeReads.length);
});

S.test('a narrowed two-stage authority observes only its last issuer pool', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
  const exitListenersBefore = S.processExitListenerCount();
  const controller = new AbortController();
  const parentOf = assertLogical.fakeAncestorMap([[100, 1], [200, 100], [300, 200], [400, 300], [500, 300]]);
  const kill = () => {};
  const stampNow = Date.now();
  const now = () => stampNow;
  let pending = null;
  try {
    const root = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
    const first = assertLogical.rawBorrow(root, { owner: { pid: 200, ppid: 100 }, max: 2, sink: owners, kill, parentOf, now });
    assert.equal(first.granted, 2, 'the first stage still covers both root slots');
    const second = assertLogical.rawBorrow(first.descriptor, { owner: { pid: 300, ppid: 200 }, max: 1, sink: owners, kill, parentOf, now });
    assert.equal(second.granted, 1, 'only the second stage narrows the authority');
    assert.equal(second.descriptor.chain.length, 2, 'the tested authority really has two stages');
    const blocker = assertLogical.rawBorrow(second.descriptor, { owner: { pid: 400, ppid: 300 }, max: 1, sink: owners, kill, parentOf, now });
    const waiterIdentity = { pid: 500, ppid: 300 };
    const waiter = assertLogical.trackedOwner({ descriptor: second.descriptor, owner: waiterIdentity, sink: owners, kill, parentOf, now });
    let terminal = null;
    pending = S.acquireExactReservation(second.descriptor, {
      max: 1, owner: waiterIdentity, recoveryOwner: waiter, kill, parentOf, now,
      admissionTimeoutMs: 75, pollMs: 25, signal: controller.signal,
    }).then((grant) => { terminal = { grant }; }, (error) => { terminal = { error }; });
    await ownerRead.pumpAdmissionTicks(t, () => terminal !== null);
    assert.ok(terminal?.error, 'the blocked nested wait reached its own timeout');
    assert.equal(terminal.error.code, F_ADMIT_TIMEOUT_CODE);
    const details = terminal.error.logicalAdmissionDetails;
    assertLogical.assertLogicalAdmissionDiagnostic(details, { requestedCpu: 1, requestedMemoryBytes: 0, slotCount: 1 });
    assert.equal(details.ancestorCpu, 1, 'the root two-slot pool was narrowed');
    assert.equal(details.ancestorMemoryBytes, 512);
    assert.deepEqual(details.slots, [{ slot: blocker.slots[0], state: 'present', pid: 400, ppid: 300, version: 2 }],
      'neither the physical root nor either upstream issuer is substituted');
    assert.equal(waiter.held(), 0);
  } finally {
    controller.abort();
    if (pending) await pending.catch(() => { /* join this private world's acquisition */ });
    ownerRead.teardownAdmissionWorld({ owners: [...owners].reverse(), probe: null, originalMarkers: [], exitListenersBefore, tmpRoot });
  }
});