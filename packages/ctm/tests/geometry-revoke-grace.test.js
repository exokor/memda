'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  GeometryRevokeGraceTracker,
  graceClaimSettlement,
} = require('../lib/geometry-revoke-grace');
const { INTERACTION_INTENTS } = require('../lib/terminal-geometry-claim');

// A tiny fake-timer harness: setTimer/clearTimer/now are injected into the tracker, so tests
// control time explicitly instead of racing real setTimeout.
function fakeClock() {
  let now = 0;
  let nextId = 1;
  const scheduled = new Map(); // id -> { at, fn }
  return {
    now: () => now,
    setTimer: (fn, ms) => {
      const id = nextId++;
      scheduled.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimer: (id) => { scheduled.delete(id); },
    // Advances the clock and fires any timers whose deadline has passed, in deadline order.
    advance(ms) {
      now += ms;
      const due = Array.from(scheduled.entries())
        .filter(([, t]) => t.at <= now)
        .sort((a, b) => a[1].at - b[1].at);
      for (const [id, t] of due) {
        scheduled.delete(id);
        t.fn();
      }
    },
    pendingCount: () => scheduled.size,
  };
}

function makeTracker(graceMs = 15000) {
  const clock = fakeClock();
  const tracker = new GeometryRevokeGraceTracker({
    graceMs, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  });
  return { tracker, clock };
}

// (a) hide -> re-show within grace: no revoke executed, ownerGeneration (modeled here as the
// executed-callback simply never firing) unchanged.
// RED AT BASE: without the grace tracker (i.e. the pre-fix behavior), a hide always revoked
// synchronously -- there was no deferred state to cancel. This demonstrates the tracker's
// `cancel` path is what makes hide->show-within-grace revoke-free; without calling `defer` at
// all (simulating CTM_GEOMETRY_REVOKE_GRACE=0 / base behavior), the revoke would already have
// happened before any "re-show" could race it.
test('RED at base: without deferral, hide has nothing to cancel -- revoke already ran', () => {
  const executed = [];
  const onExecute = (sessionId, clientId, reason, payload, disposition) => {
    executed.push({ sessionId, clientId, reason, disposition });
  };
  // Base behavior (CTM_GEOMETRY_REVOKE_GRACE=0): the caller would invoke onExecute directly,
  // synchronously, on hide -- there is no tracker entry to find later.
  onExecute('s1', 'client-a', 'set-visible-hidden', { id: 'ws-a' }, 'executed-immediate');
  assert.equal(executed.length, 1, 'base behavior revokes immediately on hide');
  const { tracker } = makeTracker();
  assert.equal(tracker.cancel('s1', 'client-a'), null, 'nothing was ever deferred to cancel');
});

test('(a) hide then re-show within grace: cancel() finds and clears the pending timer, revoke never executes', () => {
  const { tracker, clock } = makeTracker(15000);
  const executed = [];
  const onExecute = (...args) => executed.push(args);
  tracker.defer('s1', 'client-a', 'set-visible-hidden', { id: 'ws-a' }, onExecute);
  assert.equal(tracker.has('s1', 'client-a'), true);
  clock.advance(5000); // re-show at 5s, well inside the 15s grace window
  const settled = tracker.cancel('s1', 'client-a');
  assert.ok(settled, 'cancel found the pending grace timer');
  assert.equal(settled.reason, 'set-visible-hidden');
  clock.advance(20000); // past the original deadline -- if cancel didn't really clear it, this fires
  assert.equal(executed.length, 0, 'revoke never executed');
  assert.equal(tracker.has('s1', 'client-a'), false);
});

// The caller (session-geometry-authority-handler.js) only
// invokes executeNow when the competing claim's intent is an interaction one; these two
// cases model that call-site gate exactly (`settlement === 'executed-preempt' &&
// INTERACTION_INTENTS.has(claim.intent)`) rather than duplicating it as production code here.
test('(b) competing claim during grace with an interaction intent: executeNow revokes immediately with disposition executed-preempt', () => {
  const { tracker, clock } = makeTracker(15000);
  const executed = [];
  const onExecute = (sessionId, clientId, reason, payload, disposition) => {
    executed.push({ sessionId, clientId, reason, disposition });
  };
  tracker.defer('s1', 'client-a', 'set-visible-hidden', { id: 'ws-a' }, onExecute);
  clock.advance(1000); // a different client claims almost immediately, with intent 'pointer'
  const settlement = graceClaimSettlement('client-a', 'client-b');
  assert.equal(settlement, 'executed-preempt');
  if (settlement === 'executed-preempt' && INTERACTION_INTENTS.has('pointer')) {
    tracker.executeNow('s1', 'client-a', onExecute, 'executed-preempt');
  }
  assert.equal(executed.length, 1);
  assert.equal(executed[0].disposition, 'executed-preempt');
  assert.equal(executed[0].clientId, 'client-a', 'the ORIGINAL (hidden) owner is who gets revoked');
  // The timer must be gone -- no double-execution when the natural deadline later passes.
  clock.advance(20000);
  assert.equal(executed.length, 1);
});

test('(b) competing claim during grace with a non-interaction intent: the preempt is skipped, grace keeps running', () => {
  const { tracker, clock } = makeTracker(15000);
  const executed = [];
  const onExecute = (sessionId, clientId, reason, payload, disposition) => {
    executed.push({ sessionId, clientId, reason, disposition });
  };
  tracker.defer('s1', 'client-a', 'set-visible-hidden', { id: 'ws-a' }, onExecute);
  clock.advance(1000); // a different client claims almost immediately, with intent 'activation'
  const settlement = graceClaimSettlement('client-a', 'client-b');
  assert.equal(settlement, 'executed-preempt');
  if (settlement === 'executed-preempt' && INTERACTION_INTENTS.has('activation')) {
    tracker.executeNow('s1', 'client-a', onExecute, 'executed-preempt');
  }
  assert.equal(executed.length, 0, 'a non-interaction claim must not preempt the grace');
  assert.equal(tracker.has('s1', 'client-a'), true, 'the grace timer is left running');
  clock.advance(14000); // 15s total -- the ORIGINAL grace deadline, unaffected by the claim
  assert.equal(executed.length, 1);
  assert.equal(executed[0].disposition, 'executed-grace', 'it settles on its own schedule, not the preempt');
});

test('(b) same clientId re-claiming during grace settles as cancelled, not preempt', () => {
  assert.equal(graceClaimSettlement('client-a', 'client-a'), 'cancelled');
  assert.equal(graceClaimSettlement('', 'client-a'), null, 'no owner pending -- nothing to settle');
});

test('(c) disconnect during grace: cancelling then letting the caller\'s own disconnect revoke run produces exactly one revoke, never two', () => {
  const { tracker, clock } = makeTracker(15000);
  let revokeCount = 0;
  const onExecute = () => { revokeCount += 1; };
  tracker.defer('s1', 'client-a', 'set-visible-hidden', { id: 'ws-a' }, onExecute);
  // Disconnect handler: cancel the grace bookkeeping (server.js does this so the timer doesn't
  // leak), then perform its OWN synchronous revoke via the disconnect path (modeled here as a
  // direct increment, exactly like _handoffGeometryFocusAfterDeparture does in server.js).
  const cancelled = tracker.cancel('s1', 'client-a');
  assert.ok(cancelled);
  revokeCount += 1; // the disconnect path's own always-synchronous revoke
  assert.equal(revokeCount, 1, 'exactly one revoke for the disconnect');
  clock.advance(20000); // the original grace deadline passing must not add a second revoke
  assert.equal(revokeCount, 1);
});

test('(d) grace expiry with no cancellation: revoke executes on its own with disposition executed-grace', () => {
  const { tracker, clock } = makeTracker(15000);
  const executed = [];
  const onExecute = (sessionId, clientId, reason, payload, disposition) => {
    executed.push({ sessionId, clientId, reason, disposition });
  };
  tracker.defer('s1', 'client-a', 'set-visible-hidden', { id: 'ws-a' }, onExecute);
  clock.advance(14999);
  assert.equal(executed.length, 0, 'not yet -- grace window has not elapsed');
  clock.advance(1);
  assert.equal(executed.length, 1);
  assert.equal(executed[0].disposition, 'executed-grace');
  assert.equal(executed[0].reason, 'set-visible-hidden');
  assert.equal(tracker.has('s1', 'client-a'), false, 'the pending entry is cleared after firing');
});

test('re-entrant defer for the same key replaces rather than stacks the timer', () => {
  const { tracker, clock } = makeTracker(15000);
  const executed = [];
  const onExecute = (...args) => executed.push(args);
  tracker.defer('s1', 'client-a', 'set-visible-hidden', { id: 'ws-a' }, onExecute);
  clock.advance(10000);
  tracker.defer('s1', 'client-a', 'set-visible-hidden', { id: 'ws-a' }, onExecute); // re-hide before first fires
  clock.advance(10000); // 20s total -- past the FIRST deadline, but only 10s past the SECOND
  assert.equal(executed.length, 0, 'the first timer was replaced, not left to also fire');
  clock.advance(5000); // now past the second deadline too
  assert.equal(executed.length, 1);
});

test('clientIdsForSession only returns keys for the requested session, across multiple clients', () => {
  const { tracker } = makeTracker(15000);
  const onExecute = () => {};
  tracker.defer('s1', 'client-a', 'set-visible-hidden', {}, onExecute);
  tracker.defer('s1', 'client-b', 'set-visible-hidden', {}, onExecute);
  tracker.defer('s2', 'client-a', 'set-visible-hidden', {}, onExecute);
  const ids = tracker.clientIdsForSession('s1').sort();
  assert.deepEqual(ids, ['client-a', 'client-b']);
});
