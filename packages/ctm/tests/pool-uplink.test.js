'use strict';

// The pool
// uplink's outbound-only override — an outbound-only member dials on the FIRST tick and is never
// stopped by the LAN-stop rule or the flap hold; the fact off leaves the rules unchanged.
//
//   outbound-only + a named coordinator ⇒ dials on the very first tick (no 2-tick wait).
//   lanReader() true for 10 ticks ⇒ no _lanStop, state stays dialing, counters stay 0.
//   The fact off ⇒ the existing rules (2-tick start; LAN-stop while dialling) are unchanged.
//   outbound-only, the plan's url list changes with no link standing ⇒ the loop re-aims onto the
//          new list and still never LAN-stops.
//
// Everything is injected (a fake dialer, scripted probe/lan readers, fake time), so no socket is opened.
//
// @test-inputs: ../lib/pool-uplink.js ../lib/outbound-only.js ../lib/machine-self.js

const test = require('node:test');
const assert = require('node:assert/strict');

const { createPoolUplink } = require('../lib/pool-uplink');

const COORD = 'ctm-coord-3456';
const SELF = 'ctm-member-3456';
const BASE = 'http://coord.example.test:3456';

function dialerRig() {
  const calls = { start: [], stop: 0 };
  let live = false;
  return {
    calls,
    dialer: {
      start: (args) => { calls.start.push({ ...args }); live = true; },
      stop: () => { calls.stop += 1; live = false; },
      isLive: () => live,
      status: () => [],
    },
  };
}

function makeUplink({ outboundOnly, probe = () => null, lan = () => false } = {}) {
  const rig = dialerRig();
  const uplink = createPoolUplink({
    enabled: true,
    outboundOnly,
    assignment: () => ({ coordinatorId: COORD, selfId: SELF, urls: [BASE] }),
    probeReader: probe,
    lanReader: lan,
    dialer: rig.dialer,
    logger: null,
    now: () => 1000,
  });
  return { uplink, calls: rig.calls };
}

// ── the override dials on the first tick ────────────────────────────────────────────────────────

test('an outbound-only member dials on the FIRST tick — no 2-tick wait', () => {
  const out = makeUplink({ outboundOnly: () => true, probe: () => ({ reachable: false }), lan: () => true });
  assert.equal(out.uplink.tick(), 'dialing', 'the first tick already dialled');
  assert.equal(out.calls.start.length, 1);
  assert.equal(out.uplink.status().state, 'dialing');

  // Contrast: the normal rule needs 2 consecutive unreachable ticks before it dials.
  const normal = makeUplink({ outboundOnly: () => false, probe: () => ({ reachable: false }), lan: () => true });
  assert.equal(normal.uplink.tick(), 'waiting', 'a normal member waits for the second tick');
  assert.equal(normal.calls.start.length, 0);
  assert.equal(normal.uplink.tick(), 'dialing');
  assert.equal(normal.calls.start.length, 1);
});

test('the override is evaluated BEFORE the probe — an unknown probe would otherwise hold the loop', () => {
  // A probe that reads nothing (boot grace / degraded reader) holds a NORMAL member at 'waiting'.
  const normal = makeUplink({ outboundOnly: () => false, probe: () => null, lan: () => true });
  assert.equal(normal.uplink.tick(), 'waiting');
  assert.equal(normal.calls.start.length, 0);
  // An outbound-only member dials regardless of the probe.
  const out = makeUplink({ outboundOnly: () => true, probe: () => null, lan: () => true });
  assert.equal(out.uplink.tick(), 'dialing');
  assert.equal(out.calls.start.length, 1);
});

// ── no LAN-stop while the override is in force ──────────────────────────────────────────────────

test('with lanReader() true for 10 ticks an outbound-only member never _lanStop()s and stays dialing', () => {
  const out = makeUplink({ outboundOnly: () => true, probe: () => ({ reachable: true, lan: true }), lan: () => true });
  for (let i = 1; i <= 10; i += 1) {
    assert.equal(out.uplink.tick(), 'dialing', `tick ${i} stays dialing`);
  }
  assert.equal(out.calls.stop, 0, 'the LAN-stop rule never ran');
  assert.equal(out.calls.start.length, 1, 'still the one loop — no redial churn');
  const status = out.uplink.status();
  assert.equal(status.state, 'dialing');
  assert.equal(status.lanTicks, 0, 'the LAN tick counter never accrued');
  assert.equal(status.dialLanTicks, 0, 'the dial-LAN counter never accrued');
  assert.equal(status.lanStopHoldUntil, 0, 'no flap hold was ever armed');

  // Contrast: a NORMAL member that reaches the coordinator over its LAN url stops and never dials.
  const normal = makeUplink({ outboundOnly: () => false, probe: () => ({ reachable: true, lan: true }), lan: () => true });
  assert.equal(normal.uplink.tick(), 'waiting');
  assert.equal(normal.uplink.tick(), 'lan', 'the normal member stops for LAN reach');
  assert.equal(normal.calls.start.length, 0);
  assert.equal(normal.calls.stop, 0);
});

// ── the fact off leaves the normal rules unchanged ───────────────────────────────────────────────

test('the fact off leaves the rules unchanged (2-tick start, then LAN-stop while dialling)', () => {
  let reachable = false;
  const out = makeUplink({
    outboundOnly: () => false,
    probe: () => ({ reachable }),
    lan: () => true,
  });
  assert.equal(out.uplink.tick(), 'waiting', 'tick 1: not yet 2 consecutive');
  assert.equal(out.uplink.tick(), 'dialing', 'tick 2: the unreachable rule dials');
  assert.equal(out.calls.start.length, 1);

  // Now the member reaches the coordinator over its LAN url for 2 ticks while dialling → a stop.
  reachable = true;
  assert.equal(out.uplink.tick(), 'dialing', 'tick 3: one LAN tick, no stop yet');
  assert.equal(out.uplink.tick(), 'lan', 'tick 4: the LAN-stop rule fires');
  assert.equal(out.calls.stop, 1);
});

test('the default reader (no injected seam) resolves the real fact, which is off in this process', () => {
  const rig = dialerRig();
  const uplink = createPoolUplink({
    enabled: true,
    // no `outboundOnly` — the lazy default is lib/outbound-only.js#outboundOnlyInForce()
    assignment: () => ({ coordinatorId: COORD, selfId: SELF, urls: [BASE] }),
    probeReader: () => ({ reachable: true, lan: true }),
    lanReader: () => true,
    dialer: rig.dialer,
    logger: null,
  });
  assert.equal(uplink.tick(), 'waiting', 'machine_self.outbound_only defaults to 0 ⇒ the normal rules decide');
  assert.equal(rig.calls.start.length, 0);
});

test('a threw-reader policy reads "not in force" — the normal rules decide', () => {
  const out = makeUplink({
    outboundOnly: () => { throw new Error('policy read failed'); },
    probe: () => ({ reachable: true, lan: true }),
    lan: () => true,
  });
  assert.equal(out.uplink.tick(), 'waiting');
  assert.equal(out.calls.start.length, 0);
});

// ── Re-aiming a standing loop whose list changed ──────────────────────────────────

test('outbound-only, the plan list changes with no link standing → the loop re-aims onto the new list', () => {
  // The outbound-only override must NOT return before the re-aim check: a late relay/alias
  // candidate (or a dropped LAN pin) changes the plan's list one or more ticks after the first dial,
  // and `_startDial` is idempotent, so without the re-aim the stale list would be dialled forever.
  let urls = ['http://a.example.test:3456'];
  const rig = dialerRig();
  const uplink = createPoolUplink({
    enabled: true,
    outboundOnly: () => true,
    assignment: () => ({ coordinatorId: COORD, selfId: SELF, urls }),
    probeReader: () => null, // irrelevant for an outbound-only member — deliberately unreadable
    lanReader: () => true,   // and the member CAN reach the coordinator's LAN: must still never LAN-stop
    dialer: rig.dialer,
    logger: null,
    now: () => 1000,
  });
  assert.equal(uplink.tick(), 'dialing');
  assert.equal(rig.calls.start.length, 1);
  assert.deepEqual(rig.calls.start[0].urls, ['http://a.example.test:3456']);

  // Nothing links the loop (the rig's status() reports no 'connected' row) and the plan's list moved.
  urls = ['http://b.example.test:3456'];
  assert.equal(uplink.tick(), 'dialing', 'the loop still stands');
  assert.equal(rig.calls.stop, 1, 'the stale loop was stopped once');
  assert.equal(rig.calls.start.length, 2, 'and restarted on the new list');
  assert.deepEqual(rig.calls.start[1].urls, ['http://b.example.test:3456'], 'the loop is on the new list');

  // Idempotent: the same list on the next tick does not re-aim again, and no LAN-stop ever fires.
  assert.equal(uplink.tick(), 'dialing');
  assert.equal(rig.calls.start.length, 2, 'no churn on an unchanged list');
  assert.equal(rig.calls.stop, 1, 'never _lanStop()s');
  const status = uplink.status();
  assert.equal(status.state, 'dialing');
  assert.equal(status.lanTicks, 0, 'the LAN tick counter never accrued');
  assert.equal(status.dialLanTicks, 0, 'the dial-LAN counter never accrued');
  assert.equal(status.lanStopHoldUntil, 0, 'no flap hold was ever armed');
});

test('a LINKED outbound-only loop is never re-aimed even when the plan list moves', () => {
  let urls = ['http://a.example.test:3456'];
  let connected = true;
  const calls = { start: [], stop: 0 };
  const dialer = {
    start: (args) => { calls.start.push({ ...args }); },
    stop: () => { calls.stop += 1; },
    isLive: () => true,
    status: () => (connected ? [{ state: 'connected' }] : [{ state: 'dialing' }]),
  };
  const uplink = createPoolUplink({
    enabled: true,
    outboundOnly: () => true,
    assignment: () => ({ coordinatorId: COORD, selfId: SELF, urls }),
    probeReader: () => null,
    lanReader: () => true,
    dialer,
    logger: null,
    now: () => 1000,
  });
  assert.equal(uplink.tick(), 'dialing');
  urls = ['http://b.example.test:3456'];
  assert.equal(uplink.tick(), 'dialing', 'a LINKED loop is left alone — the plan change does not restart it');
  assert.equal(calls.stop, 0);
  assert.equal(calls.start.length, 1);
});
