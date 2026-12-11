'use strict';

// tests/pool-uplink-hold-release-redial.test.js — a hold release re-dials WITHIN ~3 s.
//
// The behaviour under test (an outbound-only member, POST /api/machine-self/uplink): a `drop`
// hold release used to wait for the periodic dial tick instead of re-dialing at the hold's end — the
// next `[pool-uplink] dial attempt` landed roughly one tick later, not when the hold expired.
// Dial attempts landed on a 30 s cadence: that is the periodic tick (lib/pool-uplink.js
// `TICK_MS = 30_000`), NOT the end of the hold. So a drop release waited for the next tick.
//
// The fix (lib/pool-uplink.js + lib/pool-uplink-suspend.js): `suspend(ms)` arms ONE unref'd hold-end
// timer for the window's end; it runs `tick()` there, so the uplink re-decides the instant the hold
// expires. `resume()` and `stop()` cancel it; a second drop moves it. This file pins, all off the
// injected clock and timers (no socket, no real interval, no sleep):
//   - the hold-end timer fires at the window's end and dials with NO interval tick;
//   - the timer is unref'd, so a hold never keeps the process open;
//   - `resume()` dials at once AND cancels the timer; `stop()` cancels it too;
//   - a second drop re-arms it for the moved window (exactly one pending timer).
//
// @test-inputs: ../lib/pool-uplink.js ../lib/pool-uplink-suspend.js

const test = require('node:test');
const assert = require('node:assert/strict');

const { createPoolUplink, SUSPEND_MAX_MS } = require('../lib/pool-uplink');

const COORD = 'coord-a';
const SELF = 'member-b';
const BASE = 'https://relay.example';

/**
 * An uplink whose whole environment is injected: a fake dialer, a mutable clock, a fake interval that
 * never fires on its own, and a fake one-shot timer the test fires BY HAND. Interval handles and
 * one-shot handles are recorded separately, so "a drop armed no interval" is still assertable.
 */
function makeRig({ outboundOnly = () => true, coordinator = COORD } = {}) {
  const calls = { start: [], stop: 0 };
  let live = false;
  const clock = { t: 1000 };
  const intervals = [];
  const timeouts = [];
  const dialer = {
    start: (args = {}) => { calls.start.push({ urls: [...(args.urls || [])], coordinatorId: args.coordinatorId }); live = true; },
    stop: () => { calls.stop += 1; live = false; },
    isLive: () => live,
    status: () => (live ? [{ id: 'pool-link', state: 'connected' }] : []),
  };
  const uplink = createPoolUplink({
    enabled: true,
    outboundOnly,
    assignment: () => (coordinator ? { coordinatorId: coordinator, selfId: SELF, urls: [BASE] } : null),
    probeReader: () => null,
    lanReader: () => false,
    dialer,
    logger: null,
    now: () => clock.t,
    setInterval: (fn, ms) => { const handle = { fn, ms }; intervals.push(handle); return handle; },
    clearInterval: () => {},
    setTimeout: (fn, ms) => { const handle = { fn, ms, cleared: false, unrefCalled: false, unref() { this.unrefCalled = true; return this; } }; timeouts.push(handle); return handle; },
    clearTimeout: (handle) => { if (handle) handle.cleared = true; },
  });
  return {
    uplink, calls, clock, intervals, timeouts,
    pendingTimeouts: () => timeouts.filter((t) => t.cleared !== true),
  };
}

test('the hold-end timer fires at the window end and dials with NO interval tick', () => {
  const rig = makeRig({ outboundOnly: () => true });
  rig.uplink.start(); // tick 1: outbound-only dials at once
  assert.equal(rig.calls.start.length, 1, 'the standing loop was started');
  const intervalCount = rig.intervals.length;

  rig.uplink.suspend(20_000);
  assert.equal(rig.calls.stop, 1, 'the drop stopped the standing loop now');
  assert.equal(rig.intervals.length, intervalCount, 'a drop is not stop() — the 30 s tick interval is untouched');

  // Exactly ONE one-shot timer, for the hold's own window — the whole point of this fix.
  const pending = rig.pendingTimeouts();
  assert.equal(pending.length, 1, 'exactly one hold-end timer');
  assert.equal(pending[0].ms, 20_000, 'it is armed for the hold window, not the 30 s tick');
  assert.equal(pending[0].unrefCalled, true, 'the hold-end timer is unref’d — a hold never holds the process open');

  // Advance the injected clock to the window end and fire the timer — NO interval tick in between.
  rig.clock.t += 20_000;
  assert.equal(rig.uplink.isSuspended(), false, 'the window is over at the wall');
  pending[0].fn();

  assert.equal(rig.calls.start.length, 2, 'the hold release dialled with no 30 s tick and no resume()');
  assert.equal(rig.uplink.status().state, 'dialing');
});

test('resume() dials at once AND cancels the hold-end timer', () => {
  const rig = makeRig({ outboundOnly: () => true });
  rig.uplink.start();
  rig.uplink.suspend(600_000);
  const [timer] = rig.pendingTimeouts();
  assert.ok(timer, 'a hold-end timer was armed');

  assert.equal(rig.uplink.resume(), true);
  assert.equal(rig.calls.start.length, 2, 'an armed relink dials immediately');
  assert.equal(timer.cleared, true, 'resume cancelled the hold-end timer');
  assert.equal(rig.pendingTimeouts().length, 0, 'nothing is left pending after a relink');
});

test('stop() cancels the hold-end timer', () => {
  const rig = makeRig({ outboundOnly: () => true });
  rig.uplink.start();
  rig.uplink.suspend(600_000);
  const [timer] = rig.pendingTimeouts();
  assert.ok(timer);

  rig.uplink.stop();
  assert.equal(timer.cleared, true, 'a stopped uplink holds nothing — the timer is cancelled');
  assert.equal(rig.pendingTimeouts().length, 0);
});

test('a second drop re-arms the timer for the moved window (exactly one pending)', () => {
  const rig = makeRig({ outboundOnly: () => true });
  rig.uplink.start();
  rig.uplink.suspend(10_000);
  const [first] = rig.pendingTimeouts();
  assert.equal(first.ms, 10_000);

  rig.clock.t += 1_000;
  rig.uplink.suspend(30_000);
  const pending = rig.pendingTimeouts();
  assert.equal(first.cleared, true, 'moving the window cancelled the earlier timer');
  assert.equal(pending.length, 1, 'exactly one hold-end timer stands');
  assert.equal(pending[0].ms, 30_000, 'armed for the NEW window');
  assert.equal(rig.uplink.status().suspendedUntil, rig.clock.t + 30_000);
});

test('the hold window is still the clamped one — a bogus hold arms the 30 s default, never 0', () => {
  const rig = makeRig({ outboundOnly: () => true });
  rig.uplink.start();
  // A missing/unparsable hold is the 30 s default (lib/pool-uplink-suspend.js clampHold); the timer must
  // follow the CLAMPED window, not `Number(undefined) === NaN → 0` (which would dial instantly).
  rig.uplink.suspend(undefined);
  assert.equal(rig.pendingTimeouts()[0].ms, 30_000);
  rig.uplink.resume();

  // Over the ceiling clamps to exactly SUSPEND_MAX_MS.
  rig.uplink.suspend(10 ** 9);
  assert.equal(rig.pendingTimeouts()[0].ms, SUSPEND_MAX_MS);
  rig.uplink.resume();
});

test('a throwing setTimeout never breaks the drop — the uplink still suspends and relinks', () => {
  // The failure path of the hold-end timer call: a timer seam that throws (a hostile/broken runtime, or a
  // test double) must not escape `suspend()`, and the 30 s tick still owns re-deciding.
  const calls = { start: [] };
  let live = false;
  const dialer = {
    start: (args = {}) => { calls.start.push(args); live = true; },
    stop: () => { live = false; },
    isLive: () => live,
    status: () => (live ? [{ id: 'pool-link', state: 'connected' }] : []),
  };
  const uplink = createPoolUplink({
    enabled: true,
    outboundOnly: () => true,
    assignment: () => ({ coordinatorId: COORD, selfId: SELF, urls: [BASE] }),
    probeReader: () => null,
    lanReader: () => false,
    dialer,
    logger: null,
    now: () => 1000,
    setInterval: () => ({}),
    clearInterval: () => {},
    setTimeout: () => { throw new Error('no timers'); },
    clearTimeout: () => {},
  });
  uplink.start();
  assert.equal(calls.start.length, 1);
  assert.equal(uplink.suspend(30_000), 1000 + 30_000, 'suspend still returns the window');
  assert.equal(uplink.isSuspended(), true, 'the hold is in force despite the timer fault');
  assert.equal(uplink.tick(), 'suspended', 'a tick while held dials nothing');
  assert.doesNotThrow(() => uplink.resume(), 'resume tolerates a timer seam that never armed');
  assert.equal(calls.start.length, 2, 'the relink still dialled at once');
});
