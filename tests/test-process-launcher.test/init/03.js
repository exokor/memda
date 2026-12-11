'use strict';
const S = require('../state');
const pfakeTimers = require('../parts/01-fake-timers');
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const CLEANUP_FAULT_TEXT = 'synthetic cleanup refusal sentinel';
const FAULT_PORT_BLOCK_START = 45000;
const FAULT_PORT_BLOCK_SIZE = 64;



test('L2 scheduler: a thrown raw release -- frozen, falsy and a throwing release lookup -- is the same negative receipt and keeps authority', async (t) => {
 // ONE parent registration and exactly seven cells, each its own sequential awaited subtest:
 // the first causal RED reports and the remaining six still run. Each subtest registers its
 // OWN cleanup immediately -- before it acquires or faults anything -- so no cell can leave
 // an unresolved owner, a stranded listener or a poisoned seam behind for the others.
  const scenarios = [
    { name: 'frozen Error', seam: 'callback', thrown: () => Object.freeze(new Error(CLEANUP_FAULT_TEXT)) },
    { name: 'falsy undefined', seam: 'callback', thrown: () => undefined },
    { name: 'falsy null', seam: 'callback', thrown: () => null },
    { name: 'falsy zero', seam: 'callback', thrown: () => 0 },
    { name: 'falsy empty string', seam: 'callback', thrown: () => '' },
    { name: 'falsy false', seam: 'callback', thrown: () => false },
    { name: 'throwing release property lookup', seam: 'lookup', thrown: () => Object.freeze(new Error(CLEANUP_FAULT_TEXT)) },
  ];
  for (const scenario of scenarios) {
    await t.test(`L2 scheduler: ${scenario.name}`, async (st) => {
      const { broker, state } = pfakeTimers.makeFaultedSchedulerBroker({ releaseBehavior: 'refuse' });
      const scheduler = new S.TestResourceScheduler({ maxConcurrent: 2, slotBroker: broker, resourceLimits: { 'local-server': 2 } });
      const observer = pfakeTimers.observeSchedulerFinalizer(scheduler);
 // `lookups` counts PROPERTY LOOKUPS of the raw release. A lookup that throws never
 // enters the function body, so for that cell the raw-call counters below must stay 0
 // while the scheduler still records one real attempt per pass.
      const seam = { lookups: 0, restore: () => {} };
      st.after(async () => {
 // Repair this cell's own seam BEFORE reconciling its one retained entry.
        seam.restore();
        await pfakeTimers.releaseFaultedScheduler(scheduler, state, observer);
        pfakeTimers.assertSchedulerFixtureDrained(scheduler);
      });
      state.descriptorFault = false;
      const handed = observer.acquire({ id: `l2-throw-${scenario.name.replace(/\s+/g, '-')}`, resources: ['local-server', 'sqlite-writer:l2.db'], portCount: 1 });
      await observer.settled();
      assert.equal(handed.outcome.state, 'resolved', 'the loan is really handed off');
      const lease = handed.outcome.lease;

      if (scenario.seam === 'lookup') {
 // A raw cleanup whose `release` PROPERTY LOOKUP itself throws: the retained entry must
 // own that failure exactly like a throwing call, and the raw body must never run.
        const target = state.leases[0];
        const realRelease = target.release;
        Object.defineProperty(target, 'release', {
          configurable: true,
          get() {
            seam.lookups += 1;
            throw scenario.thrown();
          },
        });
        seam.restore = () => Object.defineProperty(target, 'release', { value: realRelease, writable: true, configurable: true });
      } else {
        state.onRelease = () => { throw scenario.thrown(); };
      }

      let escaped = S.L2_NO_THROW;
      let receipt = null;
      try { receipt = lease.release(); } catch (error) { escaped = error; }
      assert.equal(escaped, S.L2_NO_THROW, 'the raw cleanup failure must never escape the public release closure');
      assert.deepEqual(receipt, { ok: false, retryable: true, leaseId: 'lease-1' }, 'the same negative receipt as a refusal');
 // A callback throw happens INSIDE the raw release body, so both raw counters move (1, then
 // 2). A throwing property LOOKUP never enters the body at all, so those raw counters must
 // stay 0 at both boundaries while the getter itself is the thing that is counted.
      const isLookup = scenario.seam === 'lookup';
      const firstRawCalls = isLookup ? 0 : 1;
      const secondRawCalls = isLookup ? 0 : 2;
      const firstLookups = isLookup ? 1 : 0;
      const secondLookups = isLookup ? 2 : 0;
      assert.equal(state.releaseCalls, firstRawCalls, isLookup
        ? 'a throwing property lookup never enters the raw release body'
        : 'the raw release body really was attempted once');
      assert.equal(state.leases[0].releaseCalls, firstRawCalls, 'and the per-lease raw counter agrees');
      assert.equal(seam.lookups, firstLookups, isLookup
        ? 'exactly one raw release lookup was attempted'
        : 'a thrown call is never reached through a second lookup');
      assert.equal(state.leases[0].held, true, 'the exact claim is retained');
      const snapshot = scheduler.snapshot();
      assert.equal(snapshot.active.length, 1, 'the local accounting is retained');
      assert.deepEqual(snapshot.heldPorts, [FAULT_PORT_BLOCK_START]);
      assert.deepEqual(snapshot.resourceCounts, { 'local-server': 1, 'sqlite-writer:l2.db': 1 });
      assert.deepEqual(snapshot.failedReleases, [{ leaseId: 'lease-1', attempts: 1, lastOutcome: 'threw' }], 'recorded as one thrown attempt');
      assert.equal(snapshot.failedAdmissions, undefined, 'never a failed admission');
      const serialized = JSON.stringify(snapshot);
      assert.equal(serialized.includes(CLEANUP_FAULT_TEXT), false, 'the raw thrown cleanup value is never serialized');
      assert.equal(serialized.includes('synthetic'), false, 'no broker object reaches the snapshot');
      assert.deepEqual(observer.escaped, [], 'nothing escapes the private finalizer');

      const pass = scheduler.retryFailedReleases();
      assert.equal(pass.ok, false, 'a still-throwing cleanup is not ok');
      assert.deepEqual(pass.pending, [{ leaseId: 'lease-1', attempts: 2, lastOutcome: 'threw' }], 'one attempt per pass, still typed threw');
      assert.equal(state.releaseCalls, secondRawCalls, isLookup
        ? 'the raw body is still never entered by the second lookup'
        : 'the second pass entered the raw body exactly once more');
      assert.equal(state.leases[0].releaseCalls, secondRawCalls, 'and the per-lease raw counter agrees after two passes');
      assert.equal(seam.lookups, secondLookups, isLookup
        ? 'and the pass really looked the raw release up a second time'
        : 'still no extra lookup for a thrown call');
      assert.equal(state.leases[0].held, true, 'the claim is still retained');
    });
  }
});

test('L2 scheduler: a legacy undefined-returning raw release stays a positive completion for a handed-off loan', async (t) => {
  const { broker, state } = pfakeTimers.makeFaultedSchedulerBroker({ releaseBehavior: 'legacy' });
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 2, slotBroker: broker, resourceLimits: { 'local-server': 2 } });
  const baselineExitListeners = process.listenerCount('exit');
  const observer = pfakeTimers.observeSchedulerFinalizer(scheduler);
  t.after(async () => {
    await pfakeTimers.releaseFaultedScheduler(scheduler, state, observer);
    pfakeTimers.assertSchedulerFixtureDrained(scheduler);
  });
  state.descriptorFault = false;
  const handed = observer.acquire({ id: 'l2-legacy', resources: ['local-server', 'sqlite-writer:l2.db'], portCount: 1 });
  await observer.settled();
  assert.equal(handed.outcome.state, 'resolved');
  const lease = handed.outcome.lease;

 // The pre-existing convention: only an explicit `false` is a refusal, so `undefined` completes.
  assert.deepEqual(lease.release(), { ok: true, alreadyReleased: false, leaseId: 'lease-1' }, 'undefined is a positive completion, not a refusal');
  assert.equal(state.leases[0].releaseCalls, 1);
  assert.equal(state.leases[0].held, false);
  const snapshot = scheduler.snapshot();
  assert.equal(snapshot.active.length, 0);
  assert.deepEqual(snapshot.heldPorts, []);
  assert.deepEqual(snapshot.resourceCounts, {});
  assert.equal(snapshot.failedReleases, undefined, 'a positive completion never enters the release collection');
  assert.equal(process.listenerCount('exit'), baselineExitListeners, 'and installs no backstop');
  assert.deepEqual(lease.release(), { ok: true, alreadyReleased: true, leaseId: 'lease-1' }, 'a completed loan is idempotent');
  assert.equal(state.releaseCalls, 1, 'with no second raw call');
});

test('L2 scheduler: a nested pass started inside the raw release reports the busy entry and completes a different pending entry exactly once', async (t) => {
  const { broker, state } = pfakeTimers.makeFaultedSchedulerBroker({ releaseBehavior: 'refuse' });
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 4, slotBroker: broker, resourceLimits: { 'local-server': 4 } });
  const observer = pfakeTimers.observeSchedulerFinalizer(scheduler);
  t.after(async () => {
    await pfakeTimers.releaseFaultedScheduler(scheduler, state, observer);
    pfakeTimers.assertSchedulerFixtureDrained(scheduler);
  });
  state.descriptorFault = false;
 // The two pending entries are acquired in sequence; only the NESTED pass started from
 // inside lease-1's raw cleanup below is reentrancy, and that is what this case pins.
  const first = observer.acquire({ id: 'l2-nested-1', resources: ['local-server', 'sqlite-writer:one.db'], portCount: 1 });
  const second = observer.acquire({ id: 'l2-nested-2', resources: ['local-server', 'sqlite-writer:two.db'], portCount: 1 });
  await observer.settled();
  assert.equal(first.outcome.state, 'resolved');
  assert.equal(second.outcome.state, 'resolved');
 // Both requested releases are refused once, so BOTH entries are pending (attempts 1 each).
  assert.deepEqual(first.outcome.lease.release(), { ok: false, retryable: true, leaseId: 'lease-1' });
  assert.deepEqual(second.outcome.lease.release(), { ok: false, retryable: true, leaseId: 'lease-2' });
  assert.deepEqual((scheduler.snapshot().failedReleases || []).map((row) => row.leaseId), ['lease-1', 'lease-2']);

 // While lease-1's own attempt is in flight its raw cleanup starts exactly ONE nested pass;
 // lease-2 is releasable inside it.
  const nested = [];
  let nestedStarted = false;
  state.releaseBehaviorFor = (lease) => (lease.index === 0 ? 'refuse' : 'success');
  state.onRelease = (lease) => {
    if (lease.index !== 0 || nestedStarted) return;
    nestedStarted = true;
    nested.push(scheduler.retryFailedReleases());
  };
  const outer = scheduler.retryFailedReleases();
  assert.equal(nested.length, 1, "the busy entry's raw cleanup starts exactly one nested pass");
  assert.equal(nested[0].ok, false);
  assert.deepEqual(nested[0].pending, [{ leaseId: 'lease-1', attempts: 2, lastOutcome: 'busy' }], 'the nested pass cannot claim the entry its caller is inside');
  assert.equal(state.leases[1].releaseCalls, 2, 'the OTHER pending entry is released exactly once, by the nested pass');
  assert.equal(state.leases[1].held, false, 'and its broker claim is freed');
  assert.equal(outer.ok, false);
  assert.deepEqual(outer.pending, [{ leaseId: 'lease-1', attempts: 2, lastOutcome: 'refused' }], 'the outer pass keeps its own outcome and never re-releases the nested entry');
  assert.equal(state.leases[0].releaseCalls, 2, 'the busy entry is attempted exactly once by its own pass');
  assert.equal(state.leases[0].held, true);
  const snapshot = scheduler.snapshot();
  assert.equal(snapshot.active.length, 1, 'only the refusing entry is still accounted');
  assert.equal(snapshot.active[0].leaseId, 'lease-1');
  assert.deepEqual(snapshot.heldPorts, [FAULT_PORT_BLOCK_START], "the released entry's ports are back");
  assert.deepEqual(snapshot.resourceCounts, { 'local-server': 1, 'sqlite-writer:one.db': 1 }, 'and its counts were decremented exactly once');
  assert.deepEqual(snapshot.failedReleases, [{ leaseId: 'lease-1', attempts: 2, lastOutcome: 'refused' }]);

 // Clean completion removes the column instead of leaving stale rows.
  state.releaseBehaviorFor = null;
  state.onRelease = null;
  state.releaseBehavior = 'success';
  assert.deepEqual(scheduler.retryFailedReleases(), { ok: true, pending: [] });
  assert.equal(state.leases[0].releaseCalls, 3);
  assert.equal(scheduler.snapshot().failedReleases, undefined);
  assert.deepEqual(scheduler.snapshot().resourceCounts, {});
});

test('L2 scheduler: a partial-progress release pass reports only the live row and wakes the queued work the healed claim was blocking', async (t) => {
  const { broker, state } = pfakeTimers.makeFaultedSchedulerBroker({ releaseBehavior: 'refuse' });
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 4, slotBroker: broker, resourceLimits: { 'local-server': 4 } });
  const observer = pfakeTimers.observeSchedulerFinalizer(scheduler);
  const controllers = [new AbortController()];
  t.after(async () => {
    await pfakeTimers.releaseFaultedScheduler(scheduler, state, observer, controllers);
    pfakeTimers.assertSchedulerFixtureDrained(scheduler);
  });
  state.descriptorFault = false;
  const stubborn = observer.acquire({ id: 'l2-stubborn', resources: ['local-server', 'sqlite-writer:stubborn.db'], portCount: 1 });
  const healable = observer.acquire({ id: 'l2-healable', resources: ['local-server', 'sqlite-writer:healable.db'], portCount: 1 });
  await observer.settled();
  assert.deepEqual(stubborn.outcome.lease.release(), { ok: false, retryable: true, leaseId: 'lease-1' });
  assert.deepEqual(healable.outcome.lease.release(), { ok: false, retryable: true, leaseId: 'lease-2' });
  assert.deepEqual((scheduler.snapshot().failedReleases || []).map((row) => row.leaseId), ['lease-1', 'lease-2'], 'both refused releases are retained as pending');

 // ONE real queued request, blocked by exactly one thing: the healable loan's own SQLite
 // token (maxConcurrent and the local-server limit still have room). It owns its controller
 // from the start, so a RED run can never strand it.
  const queued = observer.acquire({ id: 'l2-partial-queued', resources: ['local-server', 'sqlite-writer:healable.db'], portCount: 1, signal: controllers[0].signal });
  await observer.settled();
  assert.equal(queued.outcome.state, 'pending', "the queued request waits on lease-2's token");
  assert.equal(state.acquireCalls, 2, 'a queued request asks the broker for nothing yet');

 // One pass heals lease-2 while lease-1 keeps refusing: the reconciled row must disappear,
 // the still-pending row must survive, and the freed token must really wake the queued
 // request -- a partial-progress pass is not allowed to stall work it just unblocked.
  state.releaseBehaviorFor = (lease) => (lease.index === 0 ? 'refuse' : 'success');
  const partial = scheduler.retryFailedReleases();
  assert.equal(partial.ok, false);
  assert.deepEqual(partial.pending, [{ leaseId: 'lease-1', attempts: 2, lastOutcome: 'refused' }], 'only the live, still-pending entry is reported');
 // The drain this pass performs can start the queued acquisition SYNCHRONOUSLY (the broker
 // call is evaluated before its `await` suspends), so the fake broker may already hold a
 // third lease by the time this call returns: only the two ORIGINAL counters are compared.
  assert.deepEqual(state.leases.map((lease) => lease.releaseCalls).slice(0, 2), [2, 2], 'each ORIGINAL entry is attempted exactly once by the pass');
  assert.deepEqual(scheduler.snapshot().failedReleases, [{ leaseId: 'lease-1', attempts: 2, lastOutcome: 'refused' }], 'a reconciled entry never leaves a stale row');
  assert.equal(state.leases[1].held, false);
  await observer.settled();
  assert.equal(queued.outcome.state, 'resolved', "the queued request really wakes as soon as lease-2's token is back");
  assert.equal(state.acquireCalls, 3, 'and it was granted exactly one new broker claim');
  assert.deepEqual(queued.outcome.lease.ports, [FAULT_PORT_BLOCK_START + 2 * FAULT_PORT_BLOCK_SIZE], 'with its own distinct block');
  assert.equal(state.leases[2].releaseCalls, 0, 'and the queued claim was handed off untouched by the pass');
  assert.equal(state.leases[0].releaseCalls, 2, 'the untouched stubborn debt is not retried twice by that pass');
  assert.deepEqual(scheduler.snapshot().resourceCounts, { 'local-server': 2, 'sqlite-writer:stubborn.db': 1, 'sqlite-writer:healable.db': 1 });

 // The queued loan is handed back HERE, by the case that owns it.
  assert.deepEqual(queued.outcome.lease.release(), { ok: true, alreadyReleased: false, leaseId: 'lease-3' });
  state.releaseBehaviorFor = null;
  state.releaseBehavior = 'success';
  assert.deepEqual(scheduler.retryFailedReleases(), { ok: true, pending: [] });
  assert.equal(state.leases[0].releaseCalls, 3, 'the remaining entry is attempted once more, never twice');
  assert.equal(scheduler.snapshot().failedReleases, undefined, 'a clean completion removes the column');
  assert.deepEqual(scheduler.snapshot().resourceCounts, {});
  assert.equal(scheduler.snapshot().active.length, 0, 'every lease was handed back');
});

// A regression, reproduced here as the smallest deterministic unit case: the batch pass's summary is read BEFORE its own normal
// drain, but that drain can synchronously RE-ENTER the pass -- the queued request's broker call
// runs inside `_drain`, and this broker uses that callout to start a nested pass that heals the
// last pending entry. The outer call then returns a STALE negative summary even though the live
// map is empty at the moment it returns, so a caller would keep retrying (or reporting) a claim
// that no longer exists. The return value must be the LIVE summary, i.e. reconciled WITH the
// reentry its own drain performed.
test('L2 scheduler: drain-side reentry returns the live summary', async (t) => {
 // A private in-memory broker (never a real HostSlotBroker). `allHealed` heals every claim;
 // `partial` heals only the claims this case wants healed; the queued request's own broker
 // callout starts the nested pass.
  const state = { allHealed: false, partial: false, acquires: 0, leases: [], nested: null };
  const broker = {
    excludedPorts: [],
    async acquire(request) {
      const index = state.acquires;
      state.acquires += 1;
      const raw = {
        index,
        held: true,
        calls: 0,
        resource: { cpuSlots: 1 },
        release() {
          raw.calls += 1;
          if (!state.allHealed && (!state.partial || index === 0)) return false;
          raw.held = false;
          return true;
        },
      };
      state.leases.push(raw);
      if (request.phase === 'l2-live-queued') {
 // Synchronous reentry from INSIDE the outer pass's drain: this nested pass is what
 // heals the last pending entry before the outer call returns.
        state.allHealed = true;
        state.nested = scheduler.retryFailedReleases();
      }
      return raw;
    },
  };
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 3, slotBroker: broker });
  const observer = pfakeTimers.observeSchedulerFinalizer(scheduler);
  const controllers = [new AbortController()];
  const handled = { first: null, second: null, queued: null };
  let queuedPromise = null;
 // Immediate teardown for the handles this case owns: heal the broker, cancel the one queued
 // request, join it, hand every public lease back, reconcile both collections and prove the
 // fixture empty -- so a RED run can never strand a queue entry, a listener or an active row.
  t.after(async () => {
    state.allHealed = true;
    for (const controller of controllers) controller.abort();
    await observer.settled();
    if (queuedPromise && !handled.queued) {
      try { handled.queued = await queuedPromise; } catch { /* canceled by this teardown */ }
    }
    for (const lease of [handled.first, handled.second, handled.queued]) lease?.release();
    scheduler.retryFailedAdmissions?.();
    scheduler.retryFailedReleases?.();
    pfakeTimers.assertSchedulerFixtureDrained(scheduler);
  });

  handled.first = await scheduler.acquire({ id: 'l2-live-stubborn', resources: ['sqlite-writer:one'] });
  handled.second = await scheduler.acquire({ id: 'l2-live-healable', resources: ['sqlite-writer:two'] });
  assert.equal(state.acquires, 2, 'both ordinary loans really reached the broker');
  assert.equal(handled.first.leaseId, 'lease-1');
  assert.equal(handled.second.leaseId, 'lease-2');

 // Both requested releases are refused once, so BOTH entries are pending (attempts 1 each).
  assert.deepEqual(handled.first.release(), { ok: false, retryable: true, leaseId: 'lease-1' });
  assert.deepEqual(handled.second.release(), { ok: false, retryable: true, leaseId: 'lease-2' });
  assert.deepEqual((scheduler.snapshot().failedReleases || []).map((row) => row.leaseId), ['lease-1', 'lease-2']);

 // ONE queued request, blocked by exactly one thing: the second loan's own token. It owns its
 // controller and its rejection is observed, so a RED run cannot leak.
  queuedPromise = scheduler.acquire({ id: 'l2-live-queued', resources: ['sqlite-writer:two'], signal: controllers[0].signal });
  queuedPromise.catch(() => { /* observed by the await below and by the teardown */ });
  await observer.settled();
  assert.equal(scheduler.snapshot().queued.length, 1, 'the queued request waits on lease-2');
  assert.equal(state.acquires, 2, 'and asks the broker for nothing yet');

 // Only the FIRST loan keeps refusing; the pass heals the second, and its own drain admits the
 // queued request -- whose broker callout re-enters the pass and heals the last pending entry.
  state.partial = true;
  const outer = scheduler.retryFailedReleases();
  assert.deepEqual(state.nested, { ok: true, pending: [] }, 'the nested drain-side pass healed the last pending entry');
  assert.equal(scheduler.snapshot().failedReleases, undefined, 'and the live map is empty when the outer call returns');
  assert.deepEqual(observer.escaped, [], 'nothing escapes the private finalizer');

 // THE CONTRACT UNDER TEST: a summary read before the pass's own drain is not the live
 // summary. The return must agree with the live map it just reconciled.
  assert.deepEqual(outer, { ok: true, pending: [] }, 'a drain-side reentry reconciled the last entry, so the return must reflect the LIVE summary');

  assert.equal(state.acquires, 3, 'the drain granted the queued request exactly one new claim');
  assert.equal(state.leases[0].calls, 3, 'the stubborn claim was attempted once per pass: public, outer and nested');
  assert.equal(state.leases[1].calls, 2, 'the healable claim was attempted once per pass: public and outer');
  assert.equal(state.leases[2].calls, 0, 'the queued claim was never released');
  assert.equal(state.leases[0].held, false);
  assert.equal(state.leases[1].held, false);

 // Positive same-handle view control: the batch pass completed lease-1, so its own public
 // closure reports that completion and never touches the raw claim again.
  assert.deepEqual(handled.first.release(), { ok: true, alreadyReleased: true, leaseId: 'lease-1' });
  assert.deepEqual(state.leases.map((lease) => lease.calls), [3, 2, 0], 'the same-handle view never re-releases a claim the batch pass completed');

  handled.queued = await queuedPromise;
  assert.equal(handled.queued.leaseId, 'lease-3');
  assert.equal(state.leases[2].calls, 0, 'the queued claim is handed off untouched');
});

// Lead source-trace blocker (synchronous exit-listener registration reentry): Node emits
// `newListener` SYNCHRONOUSLY *before* it attaches a listener, so a one-shot probe that re-enters
// the SAME public release handle from inside `process.on('exit', ...)` runs while the scheduler is
// still inside its own retention for that loan -- the shared `releaseEntry` is still null, so the
// reentry builds a SECOND entry object that replaces the first in the live map, and the outer
// assignment then restores the stale first entry. The two subtests below pin the two consequences:
// a refused release whose original handle can never complete its own claim, and a healthy release
// whose cleanup removes a listener that `process.on` has not attached yet (orphan listener).
test('L2 scheduler: synchronous exit-listener registration reentry preserves the one shared release entry', async (t) => {
 // (a) The raw claim refuses, so the loan stays pending across the reentry.
  await t.test('L2 scheduler: a refused-release registration reentry keeps one entry and the same handle', async (st) => {
    const { broker, state } = pfakeTimers.makeFaultedSchedulerBroker({ releaseBehavior: 'refuse' });
    const scheduler = new S.TestResourceScheduler({ maxConcurrent: 2, slotBroker: broker, resourceLimits: { 'local-server': 2 } });
    const baselineExitListeners = process.listenerCount('exit');
    const preExistingExitListeners = new Set(process.listeners('exit'));
    const observer = pfakeTimers.observeSchedulerFinalizer(scheduler);
    let handledLease = null;
    let armed = false;
    let reentered = false;
    let nestedReceipt = null;
 // The fixture's ONE newListener probe, self-removing on first use: it observes the
 // scheduler's own exit-listener registration and re-enters the SAME public handle once.
    const probe = (eventName) => {
      if (!armed || eventName !== 'exit' || reentered) return;
      reentered = true;
      process.removeListener('newListener', probe);
      nestedReceipt = handledLease.release();
    };
    process.on('newListener', probe);
    st.after(async () => {
      process.removeListener('newListener', probe);
      await pfakeTimers.releaseFaultedScheduler(scheduler, state, observer);
      scheduler.retryFailedReleases?.();
      pfakeTimers.assertSchedulerFixtureDrained(scheduler);
 // RED fallback: strip ONLY the exit callbacks this fixture introduced (a source bug can
 // leave one behind), then prove the baseline is exact rather than merely assumed.
      for (const listener of process.listeners('exit')) {
        if (!preExistingExitListeners.has(listener)) process.removeListener('exit', listener);
      }
      assert.equal(process.listenerCount('exit'), preExistingExitListeners.size, 'teardown proof: the exit-listener baseline is exact');
    });
    state.descriptorFault = false;
    const handed = observer.acquire({ id: 'l2-newlistener-refuse', resources: ['local-server', 'sqlite-writer:l2.db'], portCount: 1 });
    await observer.settled();
    assert.equal(handed.outcome.state, 'resolved', 'the loan is really handed off');
    handledLease = handed.outcome.lease;
    assert.equal(handledLease.leaseId, 'lease-1');
    assert.equal(state.releaseCalls, 0, 'no cleanup before the release is requested');

    armed = true;
    const receipt = handledLease.release();
    armed = false;
    assert.equal(reentered, true, 'Node fired newListener before attaching the exit callback, and the probe re-entered the SAME public handle');
    assert.deepEqual(nestedReceipt, { ok: false, retryable: true, leaseId: 'lease-1' }, 'the nested call is negative while the raw claim refuses');
    assert.deepEqual(receipt, { ok: false, retryable: true, leaseId: 'lease-1' }, 'and so is the outer call');
    assert.ok(state.releaseCalls >= 1, 'at least one real raw attempt happened while refusing');
    assert.equal(state.leases.length, 1, 'no replacement broker claim was created');
    assert.equal(state.leases[0].held, true, 'the one real claim is still held while it refuses');
    const pending = scheduler.snapshot().failedReleases;
    assert.equal(pending.length, 1, 'exactly ONE live entry is pending after the reentry');
    assert.equal(pending[0].leaseId, 'lease-1');
    assert.equal(pending[0].attempts, state.leases[0].releaseCalls, 'the recorded attempt count equals the real raw call count');
    assert.equal(process.listenerCount('exit'), baselineExitListeners + 1, 'the one shared backstop exists while the release is unresolved');

 // The fault heals: the ORIGINAL public handle must complete its own claim, exactly once.
    const refusingCalls = state.releaseCalls;
    state.releaseBehavior = 'success';
    assert.deepEqual(handledLease.release(), { ok: true, alreadyReleased: false, leaseId: 'lease-1' }, 'the ORIGINAL public handle completes the SAME claim after the heal');
    assert.equal(state.releaseCalls, refusingCalls + 1, 'the healing call attempted the raw claim exactly once');
    assert.equal(state.leases[0].held, false, 'the one real claim is freed');
    assert.equal(scheduler.snapshot().failedReleases, undefined, 'nothing is pending once the handle completed');
    assert.equal(process.listenerCount('exit'), baselineExitListeners, 'and the shared backstop is gone');
    const after = scheduler.snapshot();
    assert.equal(after.active.length, 0, 'the normal path drained the accounting');
    assert.deepEqual(after.heldPorts, []);
    assert.deepEqual(after.resourceCounts, {});
  });

 // (b) The raw claim is healthy: its cleanup completes the loan (and removes the listener)
 // BEFORE `process.on('exit', ...)` has finished attaching it.
  await t.test('L2 scheduler: a healthy-release registration reentry leaves no orphan exit listener', async (st) => {
    const { broker, state } = pfakeTimers.makeFaultedSchedulerBroker({ releaseBehavior: 'success' });
    const scheduler = new S.TestResourceScheduler({ maxConcurrent: 2, slotBroker: broker, resourceLimits: { 'local-server': 2 } });
    const baselineExitListeners = process.listenerCount('exit');
    const preExistingExitListeners = new Set(process.listeners('exit'));
    const observer = pfakeTimers.observeSchedulerFinalizer(scheduler);
    let handledLease = null;
    let armed = false;
    let reentered = false;
    const probe = (eventName) => {
      if (!armed || eventName !== 'exit' || reentered) return;
      reentered = true;
      process.removeListener('newListener', probe);
      handledLease.release();
    };
    process.on('newListener', probe);
    st.after(async () => {
      process.removeListener('newListener', probe);
      await pfakeTimers.releaseFaultedScheduler(scheduler, state, observer);
      scheduler.retryFailedReleases?.();
      pfakeTimers.assertSchedulerFixtureDrained(scheduler);
 // RED fallback: this subtest's source defect leaves its registration behind as an orphan
 // listener, so strip ONLY the callbacks this fixture introduced and then prove the exact
 // baseline. The normal-path assertion above (before any fallback) is unchanged.
      for (const listener of process.listeners('exit')) {
        if (!preExistingExitListeners.has(listener)) process.removeListener('exit', listener);
      }
      assert.equal(process.listenerCount('exit'), preExistingExitListeners.size, 'teardown proof: the exit-listener baseline is exact');
    });
    state.descriptorFault = false;
    const handed = observer.acquire({ id: 'l2-newlistener-healthy', resources: ['local-server', 'sqlite-writer:l2.db'], portCount: 1 });
    await observer.settled();
    assert.equal(handed.outcome.state, 'resolved', 'the loan is really handed off');
    handledLease = handed.outcome.lease;
    assert.equal(handledLease.leaseId, 'lease-1');
    assert.equal(state.releaseCalls, 0, 'no cleanup before the release is requested');

    armed = true;
    const receipt = handledLease.release();
    armed = false;
    assert.equal(reentered, true, 'the probe really re-entered the same handle from inside the registration');
 // BEFORE any fixture fallback: a release that completes during the registration must not
 // leave the registration behind as an orphan listener.
    assert.equal(process.listenerCount('exit'), baselineExitListeners, 'a completed release must leave no orphan exit listener behind');
    assert.equal(state.releaseCalls, 1, 'the healthy claim was released exactly once');
    assert.equal(state.leases[0].held, false, 'and its claim is freed');
    assert.equal(receipt.ok, true, 'the outer call still reports the completed release positively');
    assert.equal(receipt.leaseId, 'lease-1');
    assert.equal(scheduler.snapshot().failedReleases, undefined, 'nothing is pending');
    assert.equal(scheduler.snapshot().active.length, 0, 'and the accounting is empty');
  });
});

// The same regression, reproduced as a checked-in unit case. The scheduler's own exit callback reconciles with drain:false, but that is not
// TRANSITIVE: the first claim's raw release, running inside that callback, calls the PUBLIC batch
// recovery API, whose nested progress drains and admits the queued request. Only the EXACT
// installed scheduler callback is invoked here -- never process.emit('exit'), and no real child.
test('L2 scheduler: exit recovery cannot drain queued work through a reentrant public recovery', async (t) => {
  const preExistingExitListeners = new Set(process.listeners('exit'));
  const priorExitCode = process.exitCode;
  const state = { exitPass: false, healed: false, acquires: 0, raw: [], nested: null };
  const broker = { excludedPorts: [], async acquire() {
    const index = state.acquires;
    state.acquires += 1;
    const claim = { index, held: true, calls: 0, resource: { cpuSlots: 1 }, release() {
      claim.calls += 1;
 // The exit pass's own raw release re-enters the PUBLIC recovery API.
      if (state.exitPass && index === 0) state.nested = scheduler.retryFailedReleases();
      if (!state.healed && (!state.exitPass || index === 0)) return false;
      claim.held = false;
      return true;
    } };
    state.raw.push(claim);
    return claim;
  } };
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 3, slotBroker: broker });
  const observer = pfakeTimers.observeSchedulerFinalizer(scheduler);
  const controllers = [new AbortController()];
 // Capture this fixture's OWN tagged exit diagnostic instead of letting it reach the runner.
  const realWriteSync = fs.writeSync;
  const tagged = [];
  let exitCodeAtWrite = 'unset';
  fs.writeSync = (fd, ...rest) => {
    if (fd === 2) {
      const first = rest[0];
      const payload = typeof first === 'string' ? first : (Buffer.isBuffer(first) ? first.toString('utf8') : '');
      if (payload.includes('[failed-release]')) {
        tagged.push(payload);
        exitCodeAtWrite = process.exitCode === undefined ? 'undefined' : String(process.exitCode);
        return Buffer.byteLength(payload);
      }
    }
    return realWriteSync(fd, ...rest);
  };
  let first = null;
  let second = null;
  let queued = null;
  let queuedLease = null;
  const queuedOutcome = { state: 'pending' };
  t.after(async () => {
 // Immediate owned cleanup: leave the exit-pass flag, heal the broker, abort and join the
 // owned queued request, hand back every owned handle, reconcile BOTH collections and prove
 // the fixture empty -- and only THEN strip the callbacks this fixture introduced.
    fs.writeSync = realWriteSync;
    state.exitPass = false;
    state.healed = true;
    for (const controller of controllers) controller.abort();
    if (queued && !queuedLease) { try { queuedLease = await queued; } catch { /* canceled by this teardown */ } }
    first?.release();
    second?.release();
    queuedLease?.release();
    await observer.settled();
    scheduler.retryFailedAdmissions?.();
    scheduler.retryFailedReleases?.();
    const snapshot = scheduler.snapshot();
    assert.equal(snapshot.active.length, 0, 'teardown proof: no lease may stay active');
    assert.equal(snapshot.queued.length, 0, 'teardown proof: no request may stay queued');
    assert.equal(snapshot.failedReleases, undefined, 'teardown proof: no failed release may stay pending');
    assert.equal(snapshot.failedAdmissions, undefined, 'teardown proof: no failed admission may stay pending');
    process.exitCode = priorExitCode;
    for (const listener of process.listeners('exit')) {
      if (!preExistingExitListeners.has(listener)) process.removeListener('exit', listener);
    }
    assert.equal(process.listenerCount('exit'), preExistingExitListeners.size, 'teardown proof: the exit-listener baseline is exact');
  });
  state.descriptorFault = false;
  first = await scheduler.acquire({ id: 'l2-exit-recovery-first', resources: ['sqlite-writer:one.db'] });
  second = await scheduler.acquire({ id: 'l2-exit-recovery-second', resources: ['sqlite-writer:two.db'] });
  assert.equal(state.acquires, 2, 'both ordinary loans really reached the broker');
  assert.equal(first.leaseId, 'lease-1');
  assert.equal(second.leaseId, 'lease-2');
  assert.deepEqual(first.release(), { ok: false, retryable: true, leaseId: 'lease-1' });
  assert.deepEqual(second.release(), { ok: false, retryable: true, leaseId: 'lease-2' });
 // ONE queued request, blocked by the second loan's own token (maxConcurrent still has room).
  queued = scheduler.acquire({ id: 'l2-exit-recovery-queued', resources: ['sqlite-writer:two.db'], signal: controllers[0].signal });
  queued.then(() => { queuedOutcome.state = 'resolved'; }, () => { queuedOutcome.state = 'rejected'; });
  await observer.settled();
  assert.equal(scheduler.snapshot().queued.length, 1, 'the queued request waits on lease-2');
  assert.equal(state.acquires, 2, 'and asks the broker for nothing yet');

 // The EXACT scheduler-owned exit callback, identified by diffing the listener set.
  const installed = process.listeners('exit').filter((listener) => !preExistingExitListeners.has(listener));
  assert.equal(installed.length, 1, 'exactly one scheduler-owned exit callback is installed');
  state.exitPass = true;
  try {
    installed[0]();
  } finally {
    state.exitPass = false;
  }
  const codeAfterCallback = process.exitCode;
  process.exitCode = priorExitCode;
  await observer.settled();
  const observed = {
    acquires: state.acquires,
    rawCalls: state.raw.map((row) => row.calls),
    nested: state.nested,
    queuedState: queuedOutcome.state,
    live: scheduler.snapshot().failedReleases === undefined ? null : scheduler.snapshot().failedReleases,
    exitCode: codeAfterCallback,
  };
 // THE CONTRACT: an exit pass never starts queued work, not even through a synchronous public
 // recovery it re-entered.
  assert.equal(observed.acquires, 2, `OBSERVED ${JSON.stringify(observed)}: no queued acquisition may start inside the exit callback`);
  assert.deepEqual(observed.rawCalls, [2, 2], `OBSERVED ${JSON.stringify(observed)}: each pending claim is attempted once per pass and the queued claim never`);
  assert.equal(state.raw.length, 2, `OBSERVED ${JSON.stringify(observed)}: no replacement or queued broker claim was created`);
  assert.equal(observed.queuedState, 'pending', `OBSERVED ${JSON.stringify(observed)}: the queued request is never admitted by the exit pass`);
  assert.equal(scheduler.snapshot().queued.length, 1, `OBSERVED ${JSON.stringify(observed)}: it is still queued`);
  assert.ok(state.nested, 'the first claim\'s raw release really re-entered the public recovery API');
  assert.equal(state.nested.ok, false, 'and the nested pass could not claim the entry its caller is inside');
  assert.equal(state.raw[0].held, true, 'the still-refusing claim is retained');
  assert.equal(state.raw[1].held, false, 'while the healed one is freed');
  assert.deepEqual(scheduler.snapshot().failedReleases, [{ leaseId: 'lease-1', attempts: 2, lastOutcome: 'refused' }], 'only the still-refusing entry stays pending');
 // Native status/tag rules, observed on this fixture's own diagnostic.
  assert.equal(tagged.length, 1, `OBSERVED ${JSON.stringify(observed)}: exactly one tagged exit diagnostic is attempted`);
  assert.match(tagged[0], /^\[failed-release\]/);
  assert.match(tagged[0], /\bcount\s*[:=]?\s*1\b/);
  assert.match(tagged[0], /lease-1/);
  assert.equal(tagged[0].includes('lease-2'), false, 'the healed entry is not reported');
  assert.equal(exitCodeAtWrite, '3', 'the infrastructure status is settled before the diagnostic');
  assert.equal(codeAfterCallback, 3, 'and the otherwise-zero status became the infrastructure code');
});

// The symmetric contract to the registration reentry above: Node also emits `removeListener`
// SYNCHRONOUSLY, so a one-shot hook filtered to event 'exit' AND the EXACT scheduler callback can
// request ANOTHER loan's release from inside that removal. The scheduler may never end up with a
// requested, unfinished loan that owns no exit listener.
test('L2 scheduler: listener removal reentry retains another requested loan', async (t) => {
  const { broker, state } = pfakeTimers.makeFaultedSchedulerBroker({ releaseBehavior: 'refuse' });
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 2, slotBroker: broker, resourceLimits: { 'local-server': 2 } });
  const preExistingExitListeners = new Set(process.listeners('exit'));
  const observer = pfakeTimers.observeSchedulerFinalizer(scheduler);
 // Index 0 (the healthy loan) completes on its first release -- its completion is what removes
 // the listener. Index 1 (the refusing loan) is only REQUESTED from inside that removal.
  state.releaseBehaviorFor = (lease) => (lease.index === 0 ? 'success' : 'refuse');
  let healthyLease = null;
  let refusingLease = null;
  let schedulerCallback = null;
  let armed = false;
  let reentered = false;
  let hookReceipt = null;
 // Learn the EXACT scheduler callback identity when it is installed, so the removal hook below
 // can filter on that exact function rather than on the event alone.
  const capture = (eventName, listener) => {
    if (eventName !== 'exit' || schedulerCallback) return;
    schedulerCallback = listener;
  };
  process.on('newListener', capture);
 // ONE removeListener hook: it removes ITSELF first, then requests the other loan while the
 // scheduler is still inside its own removal.
  const hook = (eventName, removed) => {
    if (!armed || eventName !== 'exit' || removed !== schedulerCallback || reentered) return;
    reentered = true;
    process.removeListener('removeListener', hook);
    hookReceipt = refusingLease.release();
  };
  process.on('removeListener', hook);
  t.after(async () => {
    process.removeListener('newListener', capture);
    process.removeListener('removeListener', hook);
    await pfakeTimers.releaseFaultedScheduler(scheduler, state, observer);
    scheduler.retryFailedReleases?.();
    pfakeTimers.assertSchedulerFixtureDrained(scheduler);
    for (const listener of process.listeners('exit')) {
      if (!preExistingExitListeners.has(listener)) process.removeListener('exit', listener);
    }
    assert.equal(process.listenerCount('exit'), preExistingExitListeners.size, 'teardown proof: the exit-listener baseline is exact');
  });
  state.descriptorFault = false;
  const healthy = observer.acquire({ id: 'l2-removal-healthy', resources: ['local-server', 'sqlite-writer:one.db'], portCount: 1 });
  const refusing = observer.acquire({ id: 'l2-removal-refusing', resources: ['local-server', 'sqlite-writer:two.db'], portCount: 1 });
  await observer.settled();
  assert.equal(healthy.outcome.state, 'resolved', 'the healthy loan is handed off');
  assert.equal(refusing.outcome.state, 'resolved', 'and so is the refusing one');
  healthyLease = healthy.outcome.lease;
  refusingLease = refusing.outcome.lease;
  assert.equal(healthyLease.leaseId, 'lease-1');
  assert.equal(refusingLease.leaseId, 'lease-2');

  armed = true;
  const healthyReceipt = healthyLease.release();
  armed = false;
  assert.equal(reentered, true, 'the removal really re-entered the scheduler while it was removing its exit callback');
 // THE CONTRACT: a loan requested from inside that removal must own a listener of its own.
  const newListeners = process.listeners('exit').filter((listener) => !preExistingExitListeners.has(listener));
  assert.equal(newListeners.length, 1, `OBSERVED ${JSON.stringify({ newListeners: newListeners.length, receipt: healthyReceipt, hookReceipt, pending: scheduler.snapshot().failedReleases })}: exactly ONE new exit listener must exist for the loan requested during the removal`);
  assert.deepEqual(healthyReceipt, { ok: true, alreadyReleased: false, leaseId: 'lease-1' }, 'the healthy loan completed positively');
  assert.deepEqual(hookReceipt, { ok: false, retryable: true, leaseId: 'lease-2' }, 'and the loan requested from inside the removal is pending, not silently unowned');
  assert.deepEqual((scheduler.snapshot().failedReleases || []).map((row) => row.leaseId), ['lease-2'], 'with its pending column row');

 // Heal the refusing loan through its SAME handle: it must complete positively and drop the
 // listener it owns, leaving the ordinary baseline and no pending/accounting state.
  state.releaseBehaviorFor = null;
  state.releaseBehavior = 'success';
  assert.deepEqual(refusingLease.release(), { ok: true, alreadyReleased: false, leaseId: 'lease-2' }, 'the SAME handle completes the loan requested during the removal');
  assert.equal(process.listenerCount('exit'), preExistingExitListeners.size, 'and the baseline is exact once nothing is pending');
  const after = scheduler.snapshot();
  assert.equal(after.failedReleases, undefined, 'nothing is pending');
  assert.equal(after.failedAdmissions, undefined, 'in either collection');
  assert.equal(after.active.length, 0, 'and the accounting is empty');
  assert.deepEqual(after.resourceCounts, {});
  assert.deepEqual(after.heldPorts, []);
});

// Renewed owner QUALITY contract: the scheduler's ONE exit-listener registration/removal uses
// `process.on` / `process.removeListener`, and Node runs any `newListener` / `removeListener`
// observer SYNCHRONOUSLY inside those calls. An observer that throws must never escape the
// caller's requested release, in either phase. These three pure subcases use the actual scheduler
// with the private in-memory broker, install fixture-owned one-shot observers only (never a
// process-method override, never a global exit event, never a probe), and assert the normal path
// before any teardown fallback. The escape flag is a SENTINEL, so a falsy thrown value is still a
// measurable escape rather than a silent pass.
test('L2 scheduler: throwing listener observers never escape requested release', async (t) => {
 // (a) Healthy release: the observer throws a frozen Error from inside the registration.
  await t.test('L2 scheduler: a throwing newListener observer cannot escape a healthy release', async (st) => {
    const { broker, state } = pfakeTimers.makeFaultedSchedulerBroker({ releaseBehavior: 'success' });
    const scheduler = new S.TestResourceScheduler({ maxConcurrent: 2, slotBroker: broker, resourceLimits: { 'local-server': 2 } });
    const baselineExitListeners = new Set(process.listeners('exit'));
    const observer = pfakeTimers.observeSchedulerFinalizer(scheduler);
    let handledLease = null;
    let armed = false;
    let observedThrows = 0;
    const frozen = Object.freeze(new Error('SYNTHETIC-NEWLISTENER-OBSERVER-THROW'));
 // ONE fixture-owned observer: it exits ITSELF first, then throws.
    const thrower = (eventName) => {
      if (!armed || eventName !== 'exit') return;
      process.removeListener('newListener', thrower);
      observedThrows += 1;
      throw frozen;
    };
    process.on('newListener', thrower);
    st.after(async () => {
      process.removeListener('newListener', thrower);
      handledLease?.release();
      await pfakeTimers.releaseFaultedScheduler(scheduler, state, observer);
      scheduler.retryFailedReleases?.();
      pfakeTimers.assertSchedulerFixtureDrained(scheduler);
      for (const listener of process.listeners('exit')) {
        if (!baselineExitListeners.has(listener)) process.removeListener('exit', listener);
      }
      assert.equal(process.listenerCount('exit'), baselineExitListeners.size, 'teardown proof: the exit-listener baseline is exact');
    });
    state.descriptorFault = false;
    const handed = observer.acquire({ id: 'l2-observer-throw-healthy', resources: ['local-server', 'sqlite-writer:l2.db'], portCount: 1 });
    await observer.settled();
    assert.equal(handed.outcome.state, 'resolved', 'the loan is really handed off');
    handledLease = handed.outcome.lease;
    assert.equal(handledLease.leaseId, 'lease-1');
    assert.equal(state.releaseCalls, 0, 'no cleanup before the release is requested');

    armed = true;
    let escaped = S.L2_NO_THROW;
    let receipt = null;
    try { receipt = handledLease.release(); } catch (error) { escaped = error; }
    armed = false;
    assert.equal(escaped, S.L2_NO_THROW, `an observer exception must never escape the requested release (OBSERVED ${String(escaped)})`);
    assert.equal(observedThrows, 1, 'the observer really threw once, from inside the registration');
    assert.deepEqual(receipt, { ok: true, alreadyReleased: false, leaseId: 'lease-1' }, 'the healthy release still completes positively');
    assert.equal(state.releaseCalls, 1, 'the raw claim was released exactly once');
    assert.equal(state.leases[0].held, false, 'the claim is free');
    assert.equal(scheduler.snapshot().active.length, 0, 'the accounting is empty');
    assert.deepEqual(scheduler.snapshot().resourceCounts, {});
    assert.equal(scheduler.snapshot().failedReleases, undefined, 'nothing is pending');
    assert.equal(process.listenerCount('exit'), baselineExitListeners.size, 'and no listener is left behind');
  });

 // (b) Refusing release: the same observer throws, the claim stays pending, and exactly one
 // repaired backstop must exist once the call returns.
  await t.test('L2 scheduler: a throwing newListener observer cannot escape a refused release', async (st) => {
    const { broker, state } = pfakeTimers.makeFaultedSchedulerBroker({ releaseBehavior: 'refuse' });
    const scheduler = new S.TestResourceScheduler({ maxConcurrent: 2, slotBroker: broker, resourceLimits: { 'local-server': 2 } });
    const baselineExitListeners = new Set(process.listeners('exit'));
    const observer = pfakeTimers.observeSchedulerFinalizer(scheduler);
    let handledLease = null;
    let armed = false;
    let observedThrows = 0;
    const frozen = Object.freeze(new Error('SYNTHETIC-NEWLISTENER-OBSERVER-THROW'));
    const thrower = (eventName) => {
      if (!armed || eventName !== 'exit') return;
      process.removeListener('newListener', thrower);
      observedThrows += 1;
      throw frozen;
    };
    process.on('newListener', thrower);
    st.after(async () => {
      process.removeListener('newListener', thrower);
      handledLease?.release();
      await pfakeTimers.releaseFaultedScheduler(scheduler, state, observer);
      scheduler.retryFailedReleases?.();
      pfakeTimers.assertSchedulerFixtureDrained(scheduler);
      for (const listener of process.listeners('exit')) {
        if (!baselineExitListeners.has(listener)) process.removeListener('exit', listener);
      }
      assert.equal(process.listenerCount('exit'), baselineExitListeners.size, 'teardown proof: the exit-listener baseline is exact');
    });
    state.descriptorFault = false;
    const handed = observer.acquire({ id: 'l2-observer-throw-refused', resources: ['local-server', 'sqlite-writer:l2.db'], portCount: 1 });
    await observer.settled();
    assert.equal(handed.outcome.state, 'resolved', 'the loan is really handed off');
    handledLease = handed.outcome.lease;
    assert.equal(handledLease.leaseId, 'lease-1');

    armed = true;
    let escaped = S.L2_NO_THROW;
    let receipt = null;
    try { receipt = handledLease.release(); } catch (error) { escaped = error; }
    armed = false;
    assert.equal(escaped, S.L2_NO_THROW, `an observer exception must never escape the requested release (OBSERVED ${String(escaped)})`);
    assert.equal(observedThrows, 1, 'the observer really threw once, from inside the registration');
    assert.deepEqual(receipt, { ok: false, retryable: true, leaseId: 'lease-1' }, 'the refusal is returned as a receipt, never thrown');
    assert.equal(state.releaseCalls, 1, 'the refused claim was attempted exactly once');
    assert.deepEqual(scheduler.snapshot().failedReleases, [{ leaseId: 'lease-1', attempts: 1, lastOutcome: 'refused' }], 'and is pending with its first attempt recorded');
    assert.equal(process.listenerCount('exit'), baselineExitListeners.size + 1, 'a bounded repair leaves EXACTLY one backstop for the pending claim');

 // Heal through the SAME public handle: it must complete and drop that backstop.
    state.releaseBehavior = 'success';
    assert.deepEqual(handledLease.release(), { ok: true, alreadyReleased: false, leaseId: 'lease-1' }, 'the SAME handle completes after the heal');
    assert.equal(state.releaseCalls, 2, 'with exactly one further raw attempt');
    assert.equal(process.listenerCount('exit'), baselineExitListeners.size, 'and the baseline is restored');
    assert.equal(scheduler.snapshot().failedReleases, undefined, 'nothing is pending');
    assert.equal(scheduler.snapshot().active.length, 0, 'the accounting is empty');
    assert.deepEqual(scheduler.snapshot().resourceCounts, {});
    assert.deepEqual(scheduler.snapshot().heldPorts, []);
  });

 // (c) Healthy release: a one-shot `removeListener` observer filtered to the EXACT scheduler
 // callback self-removes and throws a FALSY value.
  await t.test('L2 scheduler: a throwing removeListener observer cannot escape a healthy release', async (st) => {
    const { broker, state } = pfakeTimers.makeFaultedSchedulerBroker({ releaseBehavior: 'success' });
    const scheduler = new S.TestResourceScheduler({ maxConcurrent: 2, slotBroker: broker, resourceLimits: { 'local-server': 2 } });
    const baselineExitListeners = new Set(process.listeners('exit'));
    const observer = pfakeTimers.observeSchedulerFinalizer(scheduler);
    let handledLease = null;
    let schedulerCallback = null;
    let armed = false;
    let observedThrows = 0;
 // Learn the EXACT scheduler callback identity when it is installed, so the removal observer
 // can filter on that exact function rather than on the event alone.
    const capture = (eventName, listener) => {
      if (eventName !== 'exit' || schedulerCallback) return;
      schedulerCallback = listener;
    };
    process.on('newListener', capture);
    const thrower = (eventName, removed) => {
      if (!armed || eventName !== 'exit' || removed !== schedulerCallback) return;
      process.removeListener('removeListener', thrower);
      observedThrows += 1;
      throw undefined;
    };
    process.on('removeListener', thrower);
    st.after(async () => {
      process.removeListener('newListener', capture);
      process.removeListener('removeListener', thrower);
      handledLease?.release();
      await pfakeTimers.releaseFaultedScheduler(scheduler, state, observer);
      scheduler.retryFailedReleases?.();
      pfakeTimers.assertSchedulerFixtureDrained(scheduler);
      for (const listener of process.listeners('exit')) {
        if (!baselineExitListeners.has(listener)) process.removeListener('exit', listener);
      }
      assert.equal(process.listenerCount('exit'), baselineExitListeners.size, 'teardown proof: the exit-listener baseline is exact');
    });
    state.descriptorFault = false;
    const handed = observer.acquire({ id: 'l2-observer-throw-removal', resources: ['local-server', 'sqlite-writer:l2.db'], portCount: 1 });
    await observer.settled();
    assert.equal(handed.outcome.state, 'resolved', 'the loan is really handed off');
    handledLease = handed.outcome.lease;
    assert.equal(handledLease.leaseId, 'lease-1');

    armed = true;
    let escaped = S.L2_NO_THROW;
    let receipt = null;
    try { receipt = handledLease.release(); } catch (error) { escaped = error; }
    armed = false;
    assert.equal(escaped, S.L2_NO_THROW, `a FALSY observer throw must not escape either (OBSERVED ${String(escaped)})`);
    assert.equal(observedThrows, 1, 'the removal observer really threw once');
    assert.ok(schedulerCallback, 'the EXACT scheduler callback was captured before the removal');
    assert.deepEqual(receipt, { ok: true, alreadyReleased: false, leaseId: 'lease-1' }, 'the healthy release still completes positively');
    assert.equal(state.releaseCalls, 1, 'the raw claim was released exactly once');
    assert.equal(state.leases[0].held, false, 'the claim is free');
    assert.equal(scheduler.snapshot().active.length, 0, 'the accounting is empty');
    assert.equal(scheduler.snapshot().failedReleases, undefined, 'nothing is pending');
    assert.equal(process.listenerCount('exit'), baselineExitListeners.size, 'and no listener is left behind');
  });
});

test('L2 scheduler: the retained failed release is reached only through a true-private path, never an overridable underscore property', async (t) => {
  const { broker, state } = pfakeTimers.makeFaultedSchedulerBroker({ releaseBehavior: 'refuse' });
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 2, slotBroker: broker, resourceLimits: { 'local-server': 2 } });
  const baselineExitListeners = process.listenerCount('exit');
  const observer = pfakeTimers.observeSchedulerFinalizer(scheduler);
  const proto = Object.getPrototypeOf(scheduler);
  const NEW_PRIMITIVES = ['_retryFailedRelease', '_reconcileFailedReleases', '_failedReleaseSummary'];
 // Save the descriptors and REGISTER the restoration FIRST, before a single assertion or
 // mutation below: a source bug that trips an assertion mid-loop can never leave the shared
 // class prototype (or this instance) poisoned for every later case in this file.
  const savedDescriptors = new Map();
  for (const name of NEW_PRIMITIVES) savedDescriptors.set(name, Object.getOwnPropertyDescriptor(proto, name));
  const poisonedProto = [];
  const poisonedInstance = [];
  t.after(async () => {
    for (const [name, descriptor] of savedDescriptors) {
      if (descriptor) Object.defineProperty(proto, name, descriptor);
      else delete proto[name];
    }
    for (const name of NEW_PRIMITIVES) delete scheduler[name];
    await pfakeTimers.releaseFaultedScheduler(scheduler, state, observer);
    pfakeTimers.assertSchedulerFixtureDrained(scheduler);
  });
  for (const name of NEW_PRIMITIVES) {
    assert.equal(Object.prototype.hasOwnProperty.call(proto, name), false, `the new cleanup/reconcile/summary primitive must be a true #private method, not public ${name}()`);
    proto[name] = () => { poisonedProto.push(name); return { ok: true, pending: [] }; };
  }
  state.descriptorFault = false;
  const handed = observer.acquire({ id: 'l2-private', resources: ['local-server', 'sqlite-writer:l2.db'], portCount: 1 });
  await observer.settled();
  assert.equal(handed.outcome.state, 'resolved');
  const lease = handed.outcome.lease;
 // The instance-level poison is the one a wrong implementation would actually call.
  for (const name of NEW_PRIMITIVES) scheduler[name] = () => { poisonedInstance.push(name); return { ok: true, pending: [] }; };
 // The backstop must already exist when the FIRST raw cleanup call is attempted.
  let listenersDuringFirstRelease = null;
  state.onRelease = () => { listenersDuringFirstRelease = process.listenerCount('exit'); };

  assert.deepEqual(lease.release(), { ok: false, retryable: true, leaseId: 'lease-1' });
  assert.deepEqual(poisonedInstance, [], 'no poisoned public primitive may intercept the retained entry');
  assert.deepEqual(poisonedProto, [], 'nor may a poisoned prototype property');
  assert.equal(listenersDuringFirstRelease, baselineExitListeners + 1, 'the backstop is registered BEFORE the first raw cleanup call');
  assert.deepEqual(scheduler.snapshot().failedReleases, [{ leaseId: 'lease-1', attempts: 1, lastOutcome: 'refused' }]);

  assert.deepEqual(scheduler.retryFailedReleases(), { ok: false, pending: [{ leaseId: 'lease-1', attempts: 2, lastOutcome: 'refused' }] }, 'the real batch path still runs');
  assert.deepEqual(poisonedInstance, []);
  assert.deepEqual(poisonedProto, []);
  assert.equal(state.releaseCalls, 2);

  state.releaseBehavior = 'success';
  state.onRelease = null;
  assert.deepEqual(scheduler.retryFailedReleases(), { ok: true, pending: [] });
  assert.equal(state.leases[0].held, false);
  assert.equal(process.listenerCount('exit'), baselineExitListeners, 'the backstop is removed once the release reconciled');
});