'use strict';

// Owner drops the uplink: the uplink-side
// `suspend(ms)` / `resume()` state machine, and the mesh's matching pair. These are what
// POST /api/machine-self/uplink `{action:'drop'|'relink'}` drives; the route itself is pinned in
// tests-integration/machine-uplink-control.test.js.
//
// What this file pins, all with injected deps (a fake dialer, a mutable clock, a fake timer — no
// socket, no real interval):
//   - a drop stops the standing dial loop NOW (`dialer.stop`), and a suspended tick never dials.
//   - the hold is bounded in the MODULE too (0 .. 600 s; missing/unparsable ⇒ the 30 s default).
//   - expiry re-dials on the next tick with no explicit relink; `resume()` re-dials at once.
//   - a drop is NOT `stop()`: the tick stays armed and the timer is left alone.
//   - `status().hasCoordinator` survives a drop, so the route stays idempotent (409 only for a box
//     that is genuinely not a member).
//   - mesh: a drop tears down every held peer link, a suspended reconcile dials nothing, and
//     `resume()` re-dials.
//
// @test-inputs: ../lib/pool-uplink.js ../lib/pool-link-mesh.js

const test = require('node:test');
const assert = require('node:assert/strict');

const { createPoolUplink, SUSPEND_DEFAULT_MS, SUSPEND_MAX_MS } = require('../lib/pool-uplink');
const { createPoolLinkMesh } = require('../lib/pool-link-mesh');

const COORD = 'ctm-coord-3456';
const SELF = 'ctm-member-3456';
const BASE = 'http://coord.example.test:3456';

/**
 * An uplink whose whole environment is injected: a fake dialer that records start/stop, a mutable
 * clock, and a fake interval that never fires on its own.
 */
function makeUplinkRig({ outboundOnly = () => true, coordinator = COORD } = {}) {
  const calls = { start: [], stop: 0 };
  let live = false;
  const clock = { t: 1000 };
  const timers = [];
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
    setInterval: (fn, ms) => { const handle = { fn, ms }; timers.push(handle); return handle; },
    clearInterval: () => {},
  });
  return { uplink, calls, clock, timers };
}

// ── uplink: drop ────────────────────────────────────────────────────────────────────────────────

test('AC-S: a drop stops the standing dial loop NOW and a suspended tick never dials', () => {
  const rig = makeUplinkRig({ outboundOnly: () => true });
  assert.equal(rig.uplink.tick(), 'dialing', 'an outbound-only member dials on the first tick');
  assert.equal(rig.calls.start.length, 1);
  assert.equal(rig.calls.stop, 0, 'nothing stopped the loop yet');

  const until = rig.uplink.suspend(60_000);
  assert.equal(until, 1000 + 60_000, 'suspend returns the wall time re-dialling resumes at');
  assert.equal(rig.calls.stop, 1, 'the live loop was stopped by the drop itself');

  // The whole point: a tick WHILE suspended dials nothing, even for a member that dials on tick one.
  for (let i = 0; i < 5; i += 1) {
    assert.equal(rig.uplink.tick(), 'suspended');
  }
  assert.equal(rig.calls.start.length, 1, 'no tick while suspended may start a loop');
  assert.equal(rig.uplink.status().state, 'suspended');
  assert.equal(rig.uplink.status().suspended, true);
  assert.equal(rig.uplink.status().suspendedUntil, until);
  assert.equal(rig.uplink.isSuspended(), true);
});

test('AC-S: a drop leaves the tick ARMED and the timer alone — it is not stop()', () => {
  const rig = makeUplinkRig();
  rig.uplink.start(); // arms the tick and dials once
  assert.equal(rig.uplink.isRunning(), true);
  const timerCount = rig.timers.length;

  rig.uplink.suspend(30_000);
  assert.equal(rig.uplink.isRunning(), true, 'a drop must not disarm the tick (that is stop())');
  assert.equal(rig.timers.length, timerCount, 'a drop must not clear/arm a timer');

  rig.uplink.resume();
  assert.equal(rig.uplink.isRunning(), true, 'a relink keeps the tick armed too');
});

test('AC-S: holdMs is bounded in the module — 0, the 600 s ceiling, and the 30 s default', () => {
  const rig = makeUplinkRig();
  // 0 ⇒ a zero-width window: not suspended the instant it is applied (the drop still stopped the loop).
  assert.equal(rig.uplink.suspend(0), rig.clock.t);
  assert.equal(rig.uplink.isSuspended(), false, 'holdMs 0 is a no-op window');

  // Way over the ceiling clamps to exactly 10 minutes.
  assert.equal(rig.uplink.suspend(10 ** 9), rig.clock.t + SUSPEND_MAX_MS);
  assert.equal(rig.uplink.status().suspendedUntil, rig.clock.t + SUSPEND_MAX_MS);

  // A missing or unparsable hold is the 30 s default, never an infinite hold and never a throw.
  for (const value of [undefined, null, '', 'soon', NaN, {}]) {
    rig.uplink.resume();
    assert.equal(rig.uplink.suspend(value), rig.clock.t + SUSPEND_DEFAULT_MS, `holdMs ${JSON.stringify(value)} ⇒ default`);
  }
  // Negative clamps to 0, not a negative window.
  assert.equal(rig.uplink.suspend(-5000), rig.clock.t);
});

test('AC-S: expiry re-dials on the next tick with no explicit relink', () => {
  const rig = makeUplinkRig({ outboundOnly: () => true });
  rig.uplink.tick();
  rig.uplink.suspend(30_000);
  assert.equal(rig.uplink.tick(), 'suspended');

  // One millisecond before the wall: still held.
  rig.clock.t += 30_000 - 1;
  assert.equal(rig.uplink.isSuspended(), true);
  assert.equal(rig.uplink.tick(), 'suspended');
  assert.equal(rig.calls.start.length, 1);

  // At the wall the very next tick dials again — no `resume()` call needed.
  rig.clock.t += 1;
  assert.equal(rig.uplink.isSuspended(), false);
  assert.equal(rig.uplink.tick(), 'dialing');
  assert.equal(rig.calls.start.length, 2, 'the expired window let the loop start again');
});

test('AC-S: relink ends the hold at once — armed resumes with an immediate dial, idle just settles', () => {
  // Armed: `resume()` ticks, so the loop comes back without waiting a whole TICK_MS.
  const armed = makeUplinkRig({ outboundOnly: () => true });
  armed.uplink.start();
  armed.uplink.suspend(600_000);
  assert.equal(armed.calls.start.length, 1);
  assert.equal(armed.uplink.resume(), true);
  assert.equal(armed.uplink.isSuspended(), false);
  assert.equal(armed.calls.start.length, 2, 'an armed relink dials immediately');
  assert.equal(armed.uplink.status().state, 'dialing');

  // Idle (never started): a relink clears the window and settles to 'idle' without dialling.
  const idle = makeUplinkRig();
  idle.uplink.suspend(600_000);
  assert.equal(idle.uplink.resume(), true);
  assert.equal(idle.uplink.isSuspended(), false);
  assert.equal(idle.uplink.status().state, 'idle');
  assert.equal(idle.calls.start.length, 0, 'an idle relink dials nothing — the next start/reconcile will');
});

test('AC-S: drop and relink are idempotent', () => {
  const rig = makeUplinkRig();
  rig.uplink.suspend(30_000);
  const first = rig.uplink.status().suspendedUntil;
  // A second drop merely moves the window later; it never throws and never doubles anything.
  rig.clock.t += 1000;
  const second = rig.uplink.suspend(30_000);
  assert.equal(second, first + 1000);
  assert.equal(rig.uplink.status().suspendedUntil, second);

  // A relink with nothing suspended is a harmless no-op.
  rig.uplink.resume();
  assert.equal(rig.uplink.resume(), true);
  assert.equal(rig.uplink.isSuspended(), false);
});

test('AC-S: hasCoordinator survives a drop, so the control route stays idempotent', () => {
  const rig = makeUplinkRig();
  assert.equal(rig.uplink.tick(), 'dialing');
  assert.equal(rig.uplink.status().hasCoordinator, true, 'a member with a coordinator reports it');
  rig.uplink.suspend(30_000);
  assert.equal(rig.uplink.status().hasCoordinator, true,
    'a drop keeps the coordinator fact — a second drop must not read as no_uplink');

  // A box whose plan names no coordinator is NOT a member, dropped or not.
  const orphan = makeUplinkRig({ coordinator: '' });
  orphan.uplink.tick();
  assert.equal(orphan.uplink.status().hasCoordinator, false);
});

// ── mesh ────────────────────────────────────────────────────────────────────────────────────────

/** A fake timer that never fires on its own, plus a recording dialer per link. */
function makeMeshRig() {
  const created = [];
  const clock = { t: 5000 };
  const mesh = createPoolLinkMesh({
    now: () => clock.t,
    outboundOnly: () => true,
    selfId: () => SELF,
    coordinatorId: () => COORD,
    // A peer row whose dial address is its relay origin (kind `relay` — the dialable set), the same
    // shape tests/pool-link-mesh.test.js builds.
    roster: () => [
      { instanceId: 'ctm-peer-a', displayName: 'a', url: '', urls: [], peer: { relayOrigins: ['https://a.r.example.test'] } },
      { instanceId: 'ctm-peer-b', displayName: 'b', url: '', urls: [], peer: { relayOrigins: ['https://b.r.example.test'] } },
    ],
    dialerFactory: () => {
      const record = { starts: 0, stops: 0, live: true };
      created.push(record);
      return {
        start: () => { record.starts += 1; record.live = true; },
        stop: () => { record.stops += 1; record.live = false; },
        isLive: () => record.live,
        status: () => (record.live ? [{ id: 'link', state: 'connected' }] : []),
      };
    },
    logger: null,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
  });
  return { mesh, created, clock };
}

test('AC-S mesh: a drop tears down every held peer link and a suspended reconcile dials nothing', () => {
  const rig = makeMeshRig();
  rig.mesh.reconcile();
  assert.equal(rig.mesh.status().length, 2, 'two enabled peers ⇒ two held links');
  assert.equal(rig.created.length, 2);
  assert.equal(rig.created.reduce((n, r) => n + r.starts, 0), 2);

  const until = rig.mesh.suspend(60_000);
  assert.equal(until, 5000 + 60_000);
  assert.equal(rig.mesh.status().length, 0, 'a drop leaves no held link');
  assert.equal(rig.created.reduce((n, r) => n + r.stops, 0), 2, 'every held link was stopped');
  assert.equal(rig.mesh.isSuspended(), true);

  // A reconcile while suspended (the tick's own path) must not re-open the links.
  rig.mesh.reconcile();
  rig.mesh.reconcile();
  assert.equal(rig.mesh.status().length, 0);
  assert.equal(rig.created.length, 2, 'no new dialer was built while suspended');
});

test('AC-S mesh: expiry and relink both bring the links back', () => {
  const rig = makeMeshRig();
  rig.mesh.suspend(30_000);
  rig.mesh.reconcile();
  assert.equal(rig.mesh.status().length, 0);
  assert.equal(rig.created.length, 0);

  // Expiry: advance the clock past the window and reconcile — the links are built again.
  rig.clock.t += 30_000;
  rig.mesh.reconcile();
  assert.equal(rig.mesh.status().length, 2, 'an expired hold reconciles normally');
  assert.equal(rig.created.length, 2);

  // Relink: arm the mesh, drop, then resume → an immediate reconcile re-dials (no wait for a tick).
  rig.mesh.start(); // arms the reconcile tick and reconciles once
  rig.mesh.suspend(600_000);
  assert.equal(rig.mesh.status().length, 0);
  rig.mesh.resume();
  assert.equal(rig.mesh.isSuspended(), false);
  assert.equal(rig.mesh.status().length, 2, 'a relink reconciles at once');
  rig.mesh.stop();
});

test('AC-S mesh: holdMs is bounded the same way as the uplink', () => {
  const rig = makeMeshRig();
  assert.equal(rig.mesh.suspend(0), rig.clock.t);
  assert.equal(rig.mesh.isSuspended(), false);
  assert.equal(rig.mesh.suspend(10 ** 9), rig.clock.t + SUSPEND_MAX_MS);
  assert.equal(rig.mesh.suspend(undefined), rig.clock.t + SUSPEND_DEFAULT_MS);
  assert.equal(rig.mesh.suspend('soon'), rig.clock.t + SUSPEND_DEFAULT_MS);
});

// ── diagnostic: dial only some candidate kinds (live mode-2 test: skip the LAN address) ──────────

test('only-kinds filter: the LAN candidate is skipped, the loop re-aims on the relay url, and clearing restores all', () => {
  const calls = [];
  let live = false;
  const dialer = {
    start: (args = {}) => { calls.push([...(args.urls || [])]); live = true; },
    stop: () => { live = false; },
    isLive: () => live,
    status: () => (live ? [{ id: 'pool-link', state: 'connected' }] : []),
  };
  const urls = ['https://lan.example.test:3466', 'https://relay.example.test'];
  const uplink = createPoolUplink({
    enabled: true,
    outboundOnly: () => true,
    assignment: () => ({ coordinatorId: COORD, selfId: SELF, urls }),
    candidateKinds: () => ['lan', 'relay'],
    probeReader: () => null,
    lanReader: () => false,
    dialer,
    logger: null,
    now: () => 1000,
    setInterval: () => ({}),
    clearInterval: () => {},
  });
  uplink.tick();
  assert.deepEqual(calls[0], urls, 'unfiltered: both candidates');
  assert.deepEqual(uplink.setOnlyKinds(['relay', 'bogus-kind']), ['relay'], 'an unknown kind is dropped');
  assert.deepEqual(calls[calls.length - 1], ['https://relay.example.test'], 'the loop re-aimed on the relay url only');
  assert.deepEqual(uplink.status().onlyKinds, ['relay']);
  assert.equal(uplink.setOnlyKinds([]), null, 'an empty list clears the filter');
  assert.deepEqual(calls[calls.length - 1], urls, 'cleared: both candidates again');
});
