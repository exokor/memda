'use strict';

// The DELEGATED half of the sibling-family admission rule.
//
// WHY. With CTM_GATE_OVERLAP_GROUPS default ON (tools/test-gate.sh), a later group of a gate run
// starts while its own run's earlier group still holds the gate's reserved slots. Under a NARROW
// inherited reservation that contention lands on the NESTED path: every logical claim of one
// reservation lives in ONE issuer pool (`delegations/<issuer.pid>-<issuer.nonce>/<slot>`, see
// tools/test-slot-delegation/parts/01-validate-descriptor.js#markerPath), and
// parts/02-release-loan.js#attemptBorrow proves every claimant is a DESCENDANT of that issuer before
// it may claim at all -- so every holder in a pool is a phase of the SAME gate run. Before this rule
// the later phase burned its 120 s admission budget polling behind that holder and then failed with
// TEST_RESOURCE_ADMISSION_LOGICAL_EXHAUSTED while the holder was still running.
//
// WHO CARRIES THE IDENTITY. It is the REQUESTER, never the ISSUER. The ISSUER is the
// ancestor that minted the nested reservation, and with a narrow inherited reservation that
// ancestor is the OUTER wrapper (`with-test-slots --phase ... -- node --test ...`), which runs OUTSIDE
// any gate and so carries NO family at all. The phases that actually contend are the gate's own
// REQUESTERS, whose env carries CTM_TEST_SLOT_FAMILY. A rule keyed on the issuer's claim is therefore
// inert by construction -- which is exactly the bug this test suite now pins:
// * the fixture's ISSUER record carries NO family, or a FOREIGN one, and the rule still fires (tests
// 1 and 2);
// * the HOLDER stamps its OWN family on the logical claim it writes, and the waiter matches it
// (tests 1/2);
// * holders that name a DIFFERENT family, or no family, leave the caller's own deadline in charge,
// exactly as before (tests 3 and 4);
// * a request that can NEVER fit is still refused at once and is never a restarted wait (test 5).
// Every world is private, canonical and deterministic: a mocked clock, injected ancestry, no child
// process, no server and no real SQLite (the reviewed pure guard seam is injected).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getEventListeners } = require('node:events');

const S = require('../tools/test-slot-delegation');
// Loaded AFTER the facade on purpose: the split loader re-requires its parts from the shared cache, so
// this is the SAME parts/02 instance the facade wired into the broker (`reapDeadPoolClaims` et al).
const releaseLoan = require('../tools/test-slot-delegation/parts/02-release-loan.js');
const siblingFamily = require('../tools/test-slot-broker/sibling-family');
const { createPureLogicalMutationGuard } = require('./helpers/logical-mutation-guard.js');

const STAMP_VERSION_FIELD = 'delegationVersion';
const TIMEOUT = 'TEST_RESOURCE_ADMISSION_TIMEOUT';
const TIMEOUT_MESSAGE = 'nested slot reservation is exhausted';

function makeTmpRoot() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'slot-delegation-siblings-')));
}

// The ancestor's own PHYSICAL claim records -- the ISSUER of the nested reservation. In the real-world
// shape this ancestor is the OUTER wrapper, which runs outside any gate and carries NO family, so
// `issuerFamily` defaults to null. It is settable ONLY so a test can prove the rule IGNORES the
// issuer's family (test 2). A nested descriptor is minted from exactly these records.
function nestedDescriptor(tmpRoot, slots, issuerFamily = null) {
  fs.mkdirSync(tmpRoot, { recursive: true });
  const dir = path.join(fs.realpathSync(tmpRoot), 'slots');
  const root = {
    pid: 100, ppid: 1, delegationNonce: 'a'.repeat(32), since: new Date().toISOString(),
    resource: { memoryBytes: 512 }, [STAMP_VERSION_FIELD]: S.VERSION,
    ...(issuerFamily ? { family: issuerFamily } : {}),
  };
  for (const slot of slots) {
    const slotDir = path.join(dir, String(slot));
    fs.mkdirSync(slotDir, { recursive: true });
    fs.writeFileSync(path.join(slotDir, 'owner.json'), JSON.stringify(root));
  }
  return {
    version: S.VERSION,
    dir,
    root: {
      issuer: root,
      slots: slots.map((slot) => ({ slot, owner: root, memoryBytes: 512, [STAMP_VERSION_FIELD]: S.VERSION })),
    },
    chain: [],
    reservationCoverage: { cpuSlots: slots.length, memoryBytes: slots.length * 512 },
  };
}

function siblingAncestry(pids) {
  const parents = new Map([[100, 1], ...pids.map((pid) => [pid, 100])]);
  return (pid) => parents.get(pid) ?? null;
}

function markerFileOf(descriptor, slot) {
  return path.join(S.markerPath(descriptor.dir, descriptor.root.issuer, slot), 'owner.json');
}

function readClaim(descriptor, slot) {
  return JSON.parse(fs.readFileSync(markerFileOf(descriptor, slot), 'utf8'));
}

// A private world. The owner's own clock is a CONSTANT (a claim's stamp is stable and never stale),
// while the admission deadline reads the MOCKED global clock that `pump` advances. The REQUESTER's run
// family is injected through the broker's OWN `env` seam (`CTM_TEST_SLOT_FAMILY`) -- hermetic: the
// test never reads the ambient process env, so it behaves identically inside and outside a gate run.
function makeWorld({ descriptor, pids, family = null, admissionTimeoutMs = 60, pollMs = 20, kill = () => {}, processStart = () => 'test-start' }) {
  const stamp = Date.now();
  const owners = [];
  const parentOf = siblingAncestry(pids);
  const env = family ? { CTM_TEST_SLOT_FAMILY: family } : {};
  const open = (pid, overrides = {}) => {
    const instance = new S.DelegatedSlotBroker({
      descriptor, owner: { pid, ppid: 100 }, kill, parentOf, now: () => stamp, env,
      admissionTimeoutMs, pollMs, mutationGuardFactory: ({ poolDir }) => createPureLogicalMutationGuard({ poolDir }),
      processStart,
      ...overrides,
    });
    owners.push(instance);
    return instance;
  };
  return { stamp, owners, parentOf, open };
}

// A kill probe that reports EXACTLY `deadPids` gone (the real isAlive contract: anything but ESRCH
// counts as alive, so this throws only for the pids it names).
function esrch() { const error = new Error('gone'); error.code = 'ESRCH'; return error; }
function killExcluding(deadPids) {
  return (pid) => {
    if (deadPids.includes(pid)) throw esrch();
  };
}

// One claim directory of a bare issuer pool, written exactly as parts/02-release-loan.js#claimOwnClaim
// writes it (flat record; no envelope).
function writePoolClaim(dir, issuer, slot, record) {
  const marker = path.join(S.markerPath(dir, issuer, slot));
  fs.mkdirSync(marker, { recursive: true });
  fs.writeFileSync(path.join(marker, 'owner.json'), JSON.stringify(record));
}

function claimRecord(overrides = {}) {
  return {
    pid: 200, ppid: 100, delegationNonce: 'b'.repeat(32), since: new Date().toISOString(),
    family: null, processStart: 'test-start', [STAMP_VERSION_FIELD]: S.VERSION, ...overrides,
  };
}

async function pump(t, isSettled, { ticks, stepMs = 20 }) {
  for (let index = 0; index < ticks && !isSettled(); index += 1) {
    t.mock.timers.tick(stepMs);
    for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
  }
  return isSettled();
}

function settle(promise) {
  const state = { done: false, ok: false, grant: null, error: null };
  promise.then(
    (grant) => { state.done = true; state.ok = true; state.grant = grant; },
    (error) => { state.done = true; state.ok = false; state.error = error; },
  );
  return state;
}

function closeWorld(world, tmpRoot) {
  const report = { releaseAll: [], recovery: [], close: [], held: [] };
  for (const owner of world.owners) {
    report.releaseAll.push(owner.releaseAll());
    report.recovery.push(owner.retryFailedBorrows());
    report.held.push(owner.held());
    report.close.push(owner.close());
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  return report;
}

// The teardown for a world whose HOLDER was reaped. The leaked holder here is an in-process stand-in
// for a process that DIED and so never runs its own release; it is deliberately NOT released, because
// its slot now belongs to someone else and a release would (correctly) report a FOREIGN claim and
// install a real process exit listener. What the reaper touched is asserted to be consistent instead.
function assertReapTeardown(world, leakedIndex, tmpRoot, exitListenersBefore) {
  const waiter = world.owners[world.owners.length - 1];
  assert.equal(waiter.held(), 0, 'the waiter holds no loan after its grant was released');
  assert.equal(waiter.close().ok, true, 'the waiter closes cleanly');
  assert.equal(world.owners[leakedIndex].held(), 1, 'the reaped holder is left exactly as it was found');
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  assert.equal(getEventListeners(process, 'exit').length, exitListenersBefore,
    'the world retains no process exit listener');
}

function assertCleanTeardown(report, exitListenersBefore) {
  assert.deepEqual(report.releaseAll, report.releaseAll.map(() => true), 'every world loan released positively');
  assert.deepEqual(report.recovery, report.recovery.map(() => ({ ok: true, pending: [], guardPending: false })),
    'no failed borrow, retained claim or guard uncertainty survives the world');
  assert.deepEqual(report.held, report.held.map(() => 0), 'no owner still holds a loan');
  assert.deepEqual(report.close.map((result) => result.ok), report.close.map(() => true),
    `every world owner closed cleanly, got ${JSON.stringify(report.close)}`);
  assert.equal(getEventListeners(process, 'exit').length, exitListenersBefore,
    'the world retains no process exit listener');
}

// ─── the predicate both halves of the rule share ─────────────────────────────────────────────

test('familyHolderIsSibling is the tenant-agnostic core of the host broker rule', () => {
  assert.equal(siblingFamily.familyHolderIsSibling({ family: 'F' }, 'F'), true);
  assert.equal(siblingFamily.familyHolderIsSibling({ family: 'G' }, 'F'), false, 'a foreign family is not a sibling');
  assert.equal(siblingFamily.familyHolderIsSibling({}, 'F'), false, 'a record with no family is not a sibling');
  assert.equal(siblingFamily.familyHolderIsSibling({ family: 'F' }, null), false, 'no family: no sibling rule');
  assert.equal(siblingFamily.familyHolderIsSibling({ family: 'F' }, ''), false, 'an empty family is never a family');
  assert.equal(siblingFamily.familyHolderIsSibling(null, 'F'), false);
  assert.equal(siblingFamily.familyHolderIsSibling(undefined, 'F'), false);
 // The host broker's tenant-aware form is the same core plus the tenant distinction, unchanged.
  assert.equal(siblingFamily.holderIsSibling({ family: 'F', tenantId: 'b' }, 'F', 'a'), true);
  assert.equal(siblingFamily.holderIsSibling({ family: 'F', tenantId: 'a' }, 'F', 'a'), false, 'the same tenant is not a sibling phase');
  assert.equal(siblingFamily.holderIsSibling({ family: 'G', tenantId: 'b' }, 'F', 'a'), false);
});

// ─── 1. the fix, in the REAL-WORLD shape: a family-less ISSUER, a family-bearing REQUESTER ────

test('delegated: a family-less issuer does not stop a shortfall held by SIBLING phases from waiting locally', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const exitListenersBefore = getEventListeners(process, 'exit').length;
  const tmpRoot = makeTmpRoot();
  const controller = new AbortController();
 // The ISSUER (the ancestor that minted the reservation) carries NO family -- the outer wrapper, which
 // runs outside any gate. Only the REQUESTERS (the gate's own phases) know the run family.
  const descriptor = nestedDescriptor(tmpRoot, [0, 1], null);
  const world = makeWorld({ descriptor, pids: [200, 300], family: 'gate-run-siblings' });
  try {
 // Two loans of THIS run hold the whole reservation (capacity 2): the "G0 phases still running"
 // shape, in a different process from the waiter.
    const holder = world.open(200);
    const held = holder.borrowUpTo({ max: 2 });
    assert.equal(held.granted, 2, 'the sibling holds all capacity');
    assert.deepEqual(held.slots, [0, 1]);
    for (const slot of [0, 1]) {
      assert.equal(readClaim(descriptor, slot).family, 'gate-run-siblings',
        `the HOLDER stamps its own run family on the logical claim, not the issuer's (slot ${slot})`);
    }

    const waiter = world.open(300);
    assert.equal(waiter.capacity, 2, 'the waiter shares the sibling reservation');
    const pending = waiter.acquire({ resource: { cpuSlots: 1 }, signal: controller.signal });
    const state = settle(pending);
 // Five 20 ms ticks = 100 ms, comfortably past the 60 ms admission budget. Before this rule the
 // waiter was refused here with LOGICAL_EXHAUSTED/TIMEOUT while the holder was still running.
    await pump(t, () => state.done, { ticks: 5 });
    assert.equal(state.done, false, 'a sibling-held shortfall never consumes the admission deadline');
    assert.equal(waiter.held(), 0, 'and the waiter holds nothing while it waits');

 // The sibling returns its loans; the next poll is admitted.
    assert.equal(holder.releaseAll(), true, 'the sibling releases its loans');
    await pump(t, () => state.done, { ticks: 6 });
    assert.equal(state.done, true, 'the wait ends when the sibling releases');
    assert.equal(state.error, null, `a sibling wait is never refused, got ${state.error && state.error.code}`);
    assert.deepEqual(state.grant.slots, [0], 'the sibling wait is admitted on the loan the sibling returned');
    assert.equal(state.grant.release(), true);
  } finally {
    controller.abort();
    const report = closeWorld(world, tmpRoot);
    assertCleanTeardown(report, exitListenersBefore);
  }
});

// ─── 2. the ISSUER's family is irrelevant: a FOREIGN issuer family still waits locally ────────

test('delegated: the ISSUER naming a different family cannot make the rule fire or fail -- the requester decides', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const exitListenersBefore = getEventListeners(process, 'exit').length;
  const tmpRoot = makeTmpRoot();
  const controller = new AbortController();
 // The issuer's own claim names a family that is NOT the run's. If the rule (wrongly) keyed on the
 // issuer, it would NOT fire here and the waiter would be refused; keyed on the requester, it does.
  const descriptor = nestedDescriptor(tmpRoot, [0, 1], 'issuer-outside-the-gate');
  const world = makeWorld({ descriptor, pids: [200, 300], family: 'gate-run-siblings' });
  try {
    const holder = world.open(200);
    assert.equal(holder.borrowUpTo({ max: 2 }).granted, 2, 'the sibling holds all capacity');

    const waiter = world.open(300);
    const state = settle(waiter.acquire({ resource: { cpuSlots: 1 }, signal: controller.signal }));
    await pump(t, () => state.done, { ticks: 5 });
    assert.equal(state.done, false, 'the requester family, not the issuer family, keeps the wait local');

    assert.equal(holder.releaseAll(), true);
    await pump(t, () => state.done, { ticks: 6 });
    assert.equal(state.done, true, 'the wait still ends on the sibling release');
    assert.equal(state.error, null, `got ${state.error && state.error.code}`);
    assert.equal(state.grant.release(), true);
  } finally {
    controller.abort();
    const report = closeWorld(world, tmpRoot);
    assertCleanTeardown(report, exitListenersBefore);
  }
});

// ─── 3. holders a DIFFERENT family still consume the deadline ───────────────────────────────

test('delegated: a holder that names a DIFFERENT family than the run still consumes the admission deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const exitListenersBefore = getEventListeners(process, 'exit').length;
  const tmpRoot = makeTmpRoot();
  const controller = new AbortController();
  const descriptor = nestedDescriptor(tmpRoot, [0, 1], null);
  const world = makeWorld({ descriptor, pids: [200, 300], family: 'gate-run-mine' });
  try {
    const holder = world.open(200);
    assert.equal(holder.borrowUpTo({ max: 2 }).granted, 2);
 // Re-stamp both logical claims as another run's: structurally identical, a different family, so NOT
 // a sibling this waiter may wait out.
    for (const slot of [0, 1]) {
      const claim = readClaim(descriptor, slot);
      claim.family = 'gate-run-someone-else';
      fs.writeFileSync(markerFileOf(descriptor, slot), JSON.stringify(claim));
    }

    const waiter = world.open(300);
    const state = settle(waiter.acquire({ resource: { cpuSlots: 1 }, signal: controller.signal }));
    await pump(t, () => state.done, { ticks: 12 });
    assert.equal(state.done, true, 'the caller deadline still settles a non-sibling wait');
    assert.equal(state.ok, false);
    assert.equal(state.error.code, TIMEOUT, 'unchanged terminal code');
    assert.equal(state.error.message, TIMEOUT_MESSAGE, 'unchanged terminal message');
    assert.equal(waiter.held(), 0);

    assert.equal(holder.releaseAll(), true, 'the unrelated holder still releases cleanly');
  } finally {
    controller.abort();
    const report = closeWorld(world, tmpRoot);
    assertCleanTeardown(report, exitListenersBefore);
  }
});

// ─── 4. a REQUESTER with NO family keeps today's behaviour ─────────────────────────────────

test('delegated: a requester with no family (a session/nightly) is unchanged', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const exitListenersBefore = getEventListeners(process, 'exit').length;
  const tmpRoot = makeTmpRoot();
  const controller = new AbortController();
  const descriptor = nestedDescriptor(tmpRoot, [0, 1], null);
  const world = makeWorld({ descriptor, pids: [200, 300], family: null });
  try {
    const holder = world.open(200);
    assert.equal(holder.borrowUpTo({ max: 2 }).granted, 2);
    for (const slot of [0, 1]) {
      assert.equal(readClaim(descriptor, slot).family, null, 'no family is invented on the claim');
    }

    const waiter = world.open(300);
    const state = settle(waiter.acquire({ resource: { cpuSlots: 1 }, signal: controller.signal }));
    await pump(t, () => state.done, { ticks: 12 });
    assert.equal(state.done, true);
    assert.equal(state.error.code, TIMEOUT, 'a family-less run keeps the unchanged refusal');
    assert.equal(state.error.message, TIMEOUT_MESSAGE);

    assert.equal(holder.releaseAll(), true);
  } finally {
    controller.abort();
    const report = closeWorld(world, tmpRoot);
    assertCleanTeardown(report, exitListenersBefore);
  }
});

// ─── 5. a request that can never fit still fails, and is never a restarted wait ─────────────

test('delegated: an impossible request (count > capacity) is refused at once, and is never restarted', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const exitListenersBefore = getEventListeners(process, 'exit').length;
  const tmpRoot = makeTmpRoot();
  const descriptor = nestedDescriptor(tmpRoot, [0, 1], null);
  const world = makeWorld({ descriptor, pids: [200, 300, 400], family: 'gate-run-impossible' });
  try {
    const holder = world.open(200);
    assert.equal(holder.borrowUpTo({ max: 2 }).granted, 2, 'sibling holders are in place');

 // (a) The public path refuses BEFORE any wait, even with sibling holders in place.
    const waiter = world.open(300);
    await assert.rejects(() => waiter.acquire({ resource: { cpuSlots: 3 } }), /ancestor capacity/);
    assert.equal(waiter.held(), 0);

 // (b) The raw exact path cannot fit either: it must still expire on its own deadline, and must
 // NEVER be turned into a restarted sibling wait. `max: 3` is the parts/02-release-loan.js
 // #guardedBorrow refusal; the sibling rule's own `count > capacity` precondition is what keeps
 // the clock running out instead of restarting behind the sibling holders.
    const raw = world.open(400);
    assert.equal(raw.capacity, 2);
    const state = settle(S.acquireExactReservation(descriptor, {
      max: 3, owner: { pid: 400, ppid: 100 }, recoveryOwner: raw, kill: () => {}, parentOf: world.parentOf,
      now: () => world.stamp, admissionTimeoutMs: 60, pollMs: 20,
      env: { CTM_TEST_SLOT_FAMILY: 'gate-run-impossible' },
    }));
 // Causal, not a delay: the sibling holders are STILL in place for the whole pump, so a wait that
 // had restarted behind them could never have settled. Settling with TIMEOUT here is therefore
 // exactly the proof that the caller's own deadline stayed in charge.
    await pump(t, () => state.done, { ticks: 12 });
    assert.equal(state.done, true, 'an impossible request still ends on the caller deadline');
    assert.equal(state.error.code, TIMEOUT, 'and is refused, never granted on a restarted wait');

    assert.equal(holder.releaseAll(), true);
  } finally {
    const report = closeWorld(world, tmpRoot);
    assertCleanTeardown(report, exitListenersBefore);
  }
});

// ─── 6. the reap decision itself, fail-closed ──────────────────────────────────────

test('delegated: only a PROVABLY gone holder is a reap reason -- dead, pid-reuse, or nothing', () => {
  const decided = (record, { kill = () => {}, processStart = () => 'x' } = {}) => releaseLoan.holderGoneReason({ kill, processStart }, record);
  assert.equal(decided(claimRecord({ pid: 42, processStart: 'x' }), { kill: killExcluding([42]), processStart: () => 'x' }), 'dead');
  assert.equal(decided(claimRecord({ pid: 42, processStart: 'x' }), { kill: killExcluding([42]) }), 'dead', 'ESRCH alone is the whole evidence');
  assert.equal(decided(claimRecord({ pid: 42, processStart: 'x' }), { processStart: () => 'x' }), null, 'a live holder whose start matches is never reaped');
  assert.equal(decided(claimRecord({ pid: 42, processStart: 'x' }), { processStart: () => 'y' }), 'pid-reuse');
  assert.equal(decided(claimRecord({ pid: 42, processStart: null }), { processStart: () => 'y' }), null, 'no recorded identity: never a reuse guess');
  assert.equal(decided(claimRecord({ pid: 42, processStart: undefined }), { processStart: () => 'y' }), null, 'an absent identity field stays fail-closed');
  assert.equal(decided(claimRecord({ pid: 42, processStart: 'x' }), { processStart: () => '' }), null, 'an empty reading is not evidence');
  assert.equal(decided(claimRecord({ pid: 42, processStart: 'x' }), { processStart: () => { throw new Error('unreadable'); } }), null, 'an unreadable start is not evidence');
 // EPERM and every other non-ESRCH failure mean "still there" (the existing isAlive contract).
  const eperm = () => { const error = new Error('denied'); error.code = 'EPERM'; throw error; };
  assert.equal(decided(claimRecord({ pid: 42, processStart: 'x' }), { kill: eperm }), null);

 // `sameClaimRecord` is what makes the removal TOCTOU-safe: a claim re-stamped by a NEWER owner
 // between the decision and the move is never the one that gets moved.
  const base = claimRecord();
  assert.equal(releaseLoan.sameClaimRecord({ ...base }, base), true);
  assert.equal(releaseLoan.sameClaimRecord(null, base), false, 'a vanished claim is not the one we decided on');
  assert.equal(releaseLoan.sameClaimRecord({ ...base, since: new Date(Date.now() + 1000).toISOString() }, base), false, 'a newer stamp is a different claim');
  assert.equal(releaseLoan.sameClaimRecord({ ...base, family: 'other' }, base), false);
  assert.equal(releaseLoan.sameClaimRecord({ ...base, processStart: 'other' }, base), false);
  assert.equal(releaseLoan.sameClaimRecord({ ...base, [STAMP_VERSION_FIELD]: 1 }, base), false, 'a legacy stamp is never this owner');

 // `readClaimStart` stamps only a real non-empty reading, and never lets a reader failure escape.
  assert.equal(releaseLoan.readClaimStart({ processStart: () => 's' }, 1), 's');
  assert.equal(releaseLoan.readClaimStart({ processStart: () => null }, 1), null);
  assert.equal(releaseLoan.readClaimStart({ processStart: () => '' }, 1), null);
  assert.equal(releaseLoan.readClaimStart({ processStart: () => { throw new Error('no procfs'); } }, 1), null);
});

test('delegated: reapDeadPoolClaims takes only a well-formed V2 claim of a gone, OTHER process', () => {
  const tmpRoot = makeTmpRoot();
  try {
    const issuer = { pid: 100, ppid: 1, delegationNonce: 'a'.repeat(32), since: new Date().toISOString() };
    writePoolClaim(tmpRoot, issuer, 0, claimRecord({ pid: 200 }));          // gone: reapable
    writePoolClaim(tmpRoot, issuer, 1, claimRecord({ pid: 300 }));          // the caller's OWN pid: never
    writePoolClaim(tmpRoot, issuer, 2, { pid: 200 });                        // malformed identity: never
    writePoolClaim(tmpRoot, issuer, 3, claimRecord({ pid: 200, [STAMP_VERSION_FIELD]: 1 })); // legacy stamp: never
 // slot 4 is deliberately absent: a free slot is nothing to reap
    const state = {
      canonicalDir: fs.realpathSync(tmpRoot), requester: { pid: 300, ppid: 100 }, fsImpl: fs,
      kill: killExcluding([200]), processStart: () => 'test-start',
    };
    const available = [0, 1, 2, 3, 4].map((slot) => ({ slot }));
    const reaped = releaseLoan.reapDeadPoolClaims(state, available, issuer);
    assert.equal(reaped, 1, 'exactly the one dead, well-formed, foreign claim is reclaimed');
    assert.equal(fs.existsSync(path.join(S.markerPath(tmpRoot, issuer, 0), 'owner.json')), false, 'slot 0 is back to free');
    for (const slot of [1, 2, 3]) {
      assert.equal(fs.existsSync(path.join(S.markerPath(tmpRoot, issuer, slot), 'owner.json')), true,
        `slot ${slot} is retained (own process / malformed / legacy)`);
    }
 // A second pass over the same pool is a no-op: nothing reapable is left.
    assert.equal(releaseLoan.reapDeadPoolClaims(state, available, issuer), 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ─── 7. a claim leaked by a DEAD holder no longer wedges the pool ───────────────────

test('delegated: a claim left by a DEAD holder is reclaimed on the next acquire and the waiter is granted', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const exitListenersBefore = getEventListeners(process, 'exit').length;
  const tmpRoot = makeTmpRoot();
  const controller = new AbortController();
  const descriptor = nestedDescriptor(tmpRoot, [0, 1], null);
  const world = makeWorld({ descriptor, pids: [200, 300], family: null });
  const lines = [];
  const originalWrite = process.stderr.write;
  try {
 // The holder (another process) claims the WHOLE pool and then dies without releasing -- exactly
 // what a SIGTERMed phase leaves behind.
    const holder = world.open(200);
    assert.equal(holder.borrowUpTo({ max: 2 }).granted, 2, 'the dead holder leaked both claims');
    for (const slot of [0, 1]) assert.equal(readClaim(descriptor, slot).pid, 200, `slot ${slot} is leaked`);
    assert.equal(readClaim(descriptor, 0).processStart, 'test-start', 'the claim records its own start identity');

 // The waiter's OWN kill probe reports pid 200 gone; nothing else about the world changes.
    process.stderr.write = (chunk) => { lines.push(String(chunk)); return true; };
    const waiter = world.open(300, { kill: killExcluding([200]) });
    const state = settle(waiter.acquire({ resource: { cpuSlots: 1 }, signal: controller.signal }));
    await pump(t, () => state.done, { ticks: 4 });
    process.stderr.write = originalWrite;

    assert.equal(state.done, true, 'the dead holder no longer blocks the pool: the FIRST poll is admitted');
    assert.equal(state.error, null, `got ${state.error && state.error.code}`);
    assert.deepEqual(state.grant.slots, [0], 'the waiter is granted the reclaimed slot');
    assert.ok(lines.some((line) => /^\[nested-slot-pool\] reclaimed nested slot claim slot=0 pid=200 reason=dead total=1$/.test(line.replace(/\n$/, ''))),
      `the reap is reported on stderr, got ${JSON.stringify(lines)}`);
    assert.equal(state.grant.release(), true);
  } finally {
    process.stderr.write = originalWrite;
    controller.abort();
    assertReapTeardown(world, 0, tmpRoot, exitListenersBefore);
  }
});

test('delegated: a pid-REUSED holder is reclaimed, and the caller is admitted', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const exitListenersBefore = getEventListeners(process, 'exit').length;
  const tmpRoot = makeTmpRoot();
  const controller = new AbortController();
  const descriptor = nestedDescriptor(tmpRoot, [0, 1], null);
  const world = makeWorld({ descriptor, pids: [200, 300], family: null, processStart: () => 'start-old' });
  const lines = [];
  const originalWrite = process.stderr.write;
  try {
    const holder = world.open(200);
    assert.equal(holder.borrowUpTo({ max: 2 }).granted, 2);
    assert.equal(readClaim(descriptor, 0).processStart, 'start-old');

 // pid 200 is ALIVE here, but its start identity is not the one the claim was stamped with: the
 // holder died and an unrelated process now owns the pid. Reading reuse as "still held" is how the
 // pool stays wedged forever.
    process.stderr.write = (chunk) => { lines.push(String(chunk)); return true; };
    const waiter = world.open(300, { kill: () => {}, processStart: () => 'start-new' });
    const state = settle(waiter.acquire({ resource: { cpuSlots: 1 }, signal: controller.signal }));
    await pump(t, () => state.done, { ticks: 4 });
    process.stderr.write = originalWrite;

    assert.equal(state.done, true, 'a reused pid does not keep the pool wedged');
    assert.equal(state.error, null, `got ${state.error && state.error.code}`);
    assert.ok(lines.some((line) => /reason=pid-reuse/.test(line)), `the reuse is named, got ${JSON.stringify(lines)}`);
    assert.equal(state.grant.release(), true);
  } finally {
    process.stderr.write = originalWrite;
    controller.abort();
    assertReapTeardown(world, 0, tmpRoot, exitListenersBefore);
  }
});

test('delegated: a LIVE holder whose start identity matches is never reclaimed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const exitListenersBefore = getEventListeners(process, 'exit').length;
  const tmpRoot = makeTmpRoot();
  const controller = new AbortController();
  const descriptor = nestedDescriptor(tmpRoot, [0, 1], null);
 // Both worlds share ONE start identity and the holder is alive: nothing is provable here.
  const world = makeWorld({ descriptor, pids: [200, 300], family: null, processStart: () => 'test-start' });
  try {
    const holder = world.open(200);
    assert.equal(holder.borrowUpTo({ max: 2 }).granted, 2);
    const before = [readClaim(descriptor, 0), readClaim(descriptor, 1)];

    const waiter = world.open(300, { kill: () => {}, processStart: () => 'test-start' });
    const state = settle(waiter.acquire({ resource: { cpuSlots: 1 }, signal: controller.signal }));
    await pump(t, () => state.done, { ticks: 12 });
    assert.equal(state.done, true);
    assert.equal(state.error.code, TIMEOUT, 'a live holder still consumes the admission deadline');
    assert.equal(state.error.message, TIMEOUT_MESSAGE);
    assert.equal(waiter.held(), 0);
    assert.deepEqual([readClaim(descriptor, 0), readClaim(descriptor, 1)], before, 'the live claims are byte-for-byte untouched');

    assert.equal(holder.releaseAll(), true, 'and the untouched holder still releases cleanly');
  } finally {
    controller.abort();
    const report = closeWorld(world, tmpRoot);
    assertCleanTeardown(report, exitListenersBefore);
  }
});

test('delegated: a claim carrying NO start identity is retained even when its pid is alive', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const exitListenersBefore = getEventListeners(process, 'exit').length;
  const tmpRoot = makeTmpRoot();
  const controller = new AbortController();
  const descriptor = nestedDescriptor(tmpRoot, [0, 1], null);
 // The holder could not read a start identity (an unreadable /proc): the claim is stamped null, and
 // null is never evidence of reuse, so the pool is retained and the caller's deadline still decides.
  const world = makeWorld({ descriptor, pids: [200, 300], family: null, processStart: () => null });
  try {
    const holder = world.open(200);
    assert.equal(holder.borrowUpTo({ max: 2 }).granted, 2);
    assert.equal(readClaim(descriptor, 0).processStart, null, 'an unreadable start is stamped null, never a guess');

    const waiter = world.open(300, { kill: () => {}, processStart: () => 'anything' });
    const state = settle(waiter.acquire({ resource: { cpuSlots: 1 }, signal: controller.signal }));
    await pump(t, () => state.done, { ticks: 12 });
    assert.equal(state.done, true);
    assert.equal(state.error.code, TIMEOUT, 'an unprovable holder still consumes the admission deadline');
    assert.equal(waiter.held(), 0);
    for (const slot of [0, 1]) assert.equal(readClaim(descriptor, slot).pid, 200, `slot ${slot} is untouched`);

    assert.equal(holder.releaseAll(), true, 'and the untouched holder still releases cleanly');
  } finally {
    controller.abort();
    const report = closeWorld(world, tmpRoot);
    assertCleanTeardown(report, exitListenersBefore);
  }
});

// ─── 8. the two platform-seam moves of a reap, on their failure paths ────────────────

test('delegated: a reap whose platform-seam MOVE fails reclaims nothing and leaves the pool intact', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const exitListenersBefore = getEventListeners(process, 'exit').length;
  const tmpRoot = makeTmpRoot();
  const controller = new AbortController();
  const descriptor = nestedDescriptor(tmpRoot, [0, 1], null);
  const world = makeWorld({ descriptor, pids: [200, 300], family: null });
  const poolDir = path.dirname(S.markerPath(descriptor.dir, descriptor.root.issuer, 0));
  try {
    const holder = world.open(200);
    assert.equal(holder.borrowUpTo({ max: 2 }).granted, 2, 'the dead holder leaked both claims');
    const before = [readClaim(descriptor, 0), readClaim(descriptor, 1)];

 // The reap's ONE platform-seam move refuses (a sharing violation). Nothing else may change: the
 // claim is RETAINED, the private staging container is cleaned up, and the caller's deadline decides.
    const busy = Object.assign(new Error('sharing violation'), { code: 'EBUSY' });
    const failingFs = Object.assign(Object.create(fs), { renameSync: () => { throw busy; } });
    const waiter = world.open(300, { kill: killExcluding([200]), fsImpl: failingFs });
    const state = settle(waiter.acquire({ resource: { cpuSlots: 1 }, signal: controller.signal }));
    await pump(t, () => state.done, { ticks: 12 });

    assert.equal(state.done, true);
    assert.equal(state.error.code, TIMEOUT, 'a move that cannot land keeps the claim, so the deadline still decides');
    assert.equal(waiter.held(), 0);
    assert.deepEqual([readClaim(descriptor, 0), readClaim(descriptor, 1)], before, 'the pool is byte-for-byte untouched');
    assert.deepEqual(fs.readdirSync(poolDir).filter((name) => name.startsWith('.reap-')), [],
      'the private staging container is cleaned up on every failed attempt, never left behind');
    assert.equal(holder.releaseAll(), true, 'the untouched holder still releases cleanly');
  } finally {
    controller.abort();
    const report = closeWorld(world, tmpRoot);
    assertCleanTeardown(report, exitListenersBefore);
  }
});

test('delegated: a reap whose TOCTOU re-read finds a DIFFERENT claim restores it, and keeps the container if the restore cannot land', () => {
  const tmpRoot = makeTmpRoot();
  try {
    const issuer = { pid: 100, ppid: 1, delegationNonce: 'a'.repeat(32), since: new Date().toISOString() };
    const expected = claimRecord({ pid: 200 });
    const displaced = claimRecord({ pid: 999, since: new Date(Date.now() + 1000).toISOString() });
    const marker = S.markerPath(tmpRoot, issuer, 0);
    const poolDir = path.dirname(marker);
    const write = (record) => {
      fs.mkdirSync(marker, { recursive: true });
      fs.writeFileSync(path.join(marker, 'owner.json'), JSON.stringify(record));
    };
    const state = { canonicalDir: fs.realpathSync(tmpRoot), requester: { pid: 300, ppid: 100 }, fsImpl: fs };
    const containers = () => fs.readdirSync(poolDir).filter((name) => name.startsWith('.reap-'));

 // (a) A NEWER owner displaces the claim between the decision and the move: the moved record is not
 // the one we decided on, so the restore move is taken and the reap is refused.
    write(expected);
    let moves = 0;
    const displacingFs = Object.assign(Object.create(fs), {
      renameSync(src, dst) {
        moves += 1;
        fs.mkdirSync(dst, { recursive: true });
        fs.writeFileSync(path.join(dst, 'owner.json'), JSON.stringify(displaced));
        fs.rmSync(src, { recursive: true, force: true });
      },
    });
    assert.equal(releaseLoan.reclaimPoolClaim({ ...state, fsImpl: displacingFs }, marker, expected, 'dead', 0), false,
      'a displaced claim is never the one reclaimed');
    assert.equal(moves, 2, 'the TOCTOU re-read forces the restore move');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(marker, 'owner.json'), 'utf8')), displaced,
      'the displaced claim is put back exactly where it was');
    assert.deepEqual(containers(), [], 'the container is cleaned once restored');

 // (b) The restore move itself cannot land: the container is RETAINED (its private contents still
 // protect the displaced claim) and nothing throws.
    write(expected);
    const stuckFs = Object.assign(Object.create(fs), {
      renameSync(src, dst) {
        if (src !== marker) throw Object.assign(new Error('restore denied'), { code: 'EPERM' });
        fs.mkdirSync(dst, { recursive: true });
        fs.writeFileSync(path.join(dst, 'owner.json'), JSON.stringify(displaced));
        fs.rmSync(src, { recursive: true, force: true });
      },
    });
    assert.equal(releaseLoan.reclaimPoolClaim({ ...state, fsImpl: stuckFs }, marker, expected, 'dead', 0), false);
    assert.equal(containers().length, 1, 'an un-restorable displacement keeps its private container');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(poolDir, containers()[0], 'claim', 'owner.json'), 'utf8')), displaced,
      'and the displaced claim is still protected inside it');
    assert.equal(fs.existsSync(marker), false, 'the live path is left absent, never half-written');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
