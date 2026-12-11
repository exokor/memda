'use strict';

// No-fallback meta-test: with every link failing, a FLAPPING roster, and a FACT
// TOGGLE STORM, the mesh never reaches for a listener, a tunnel or a relay as a recovery step, and
// never leaks a dialer.
//
//   10 ticks of every link failing + a flapping roster + 50 fact flips never call
//          lanListener.start, the dev-tunnel start or the relay setup op; the dialer count returns to
//          the roster size (fact on, every peer failing) or 0 (fact off).
//   All links down ⇒ `outboundLinkStatus()` reads `isolated:true`.
//   A link coming back ⇒ `isolated` clears on the next reconcile (no sticky state).
//
// UNIT + INJECTED: `createPoolLinkMesh` gets a fake dialer factory, a fake clock, and no-op timers, so
// no socket is opened and no real timer is armed. The listener/tunnel/relay modules are spied on — the
// contract is that NOTHING in this tree's dial/backoff/stop path reaches them.
//
// @test-inputs: ../lib/pool-link-mesh.js ../lib/pool-uplink-boot.js ../lib/lan-listener.js
//               ../lib/microsoft-dev-tunnel-setup.js ../lib/relay-setup-op.js ../lib/member-dial-candidates.js

const test = require('node:test');
const assert = require('node:assert/strict');

const { createPoolLinkMesh } = require('../lib/pool-link-mesh');
const { outboundLinkStatus } = require('../lib/pool-uplink-boot');
const lanListener = require('../lib/lan-listener');
const devTunnel = require('../lib/microsoft-dev-tunnel-setup');
const relaySetupOp = require('../lib/relay-setup-op');

/** Spy on a module function without calling it; returns a `{ calls }` record + a restore fn. */
function spy(object, name) {
  const original = object[name];
  const record = { calls: 0 };
  object[name] = (...args) => { record.calls += 1; return original ? original.apply(object, args) : undefined; };
  return { record, restore: () => { object[name] = original; } };
}

/** A dialer whose dials ALWAYS fail: `start` accepts, then the loop is never live (a refused attach). */
function failingDialerFactory(created) {
  return () => {
    const record = { starts: [], stops: 0, live: false };
    const dialer = {
      record,
      start({ urls = [], coordinatorId = '' } = {}) { record.starts.push({ urls: [...urls], coordinatorId }); return true; },
      stop() { record.stops += 1; record.live = false; },
      isLive() { return record.live === true; },
      status() { return record.live ? [{ state: 'connected' }] : []; },
      lastError() { return 'attach_refused'; },
      setLive(v) { record.live = v === true; },
    };
    created.push(dialer);
    return dialer;
  };
}

/** A roster reader backed by a mutable map of peer rows. */
function rosterReader(rows) {
  return () => [...rows.values()];
}

const PEER = (id, origin) => ({ instanceId: id, displayName: id, peer: { relayOrigins: [origin] } });

test('10 ticks of every link failing + a flapping roster + 50 fact flips never open a listener, tunnel or relay, and never leak a dialer', () => {
  const spied = [
    spy(lanListener, 'start'),
    spy(devTunnel, 'start'),
    spy(devTunnel, 'managedTunnelStart'),
    spy(relaySetupOp, 'run'),
    spy(relaySetupOp, 'runSetup'),
  ];
  try {
    const created = [];
    const rows = new Map([
      ['ctm-p1-3456', PEER('ctm-p1-3456', 'https://p1.r.example.test')],
      ['ctm-p2-3456', PEER('ctm-p2-3456', 'https://p2.r.example.test')],
    ]);
    let fact = true;
    let clock = 1_000_000;
    const timers = [];
    const mesh = createPoolLinkMesh({
      roster: rosterReader(rows),
      selfId: () => 'ctm-self-3456',
      coordinatorId: () => 'ctm-coord-3456',
      outboundOnly: () => fact,
      dialerFactory: failingDialerFactory(created),
      now: () => clock,
      random: () => 0,
      setInterval: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
      clearInterval: () => {},
      logger: null,
    });
    mesh.start();

    // 10 ticks, every link failing, roster flapping (a peer leaves, comes back, a new one appears).
    for (let tick = 0; tick < 10; tick += 1) {
      clock += 31_000;
      if (tick % 2 === 1) rows.delete('ctm-p2-3456'); else rows.set('ctm-p2-3456', PEER('ctm-p2-3456', 'https://p2.r.example.test'));
      if (tick === 5) rows.set('ctm-p3-3456', PEER('ctm-p3-3456', 'https://p3.r.example.test'));
      if (tick === 7) rows.delete('ctm-p3-3456');
      mesh.reconcile();
    }

    // The fact toggle storm: 50 flips, reconciled each time (the boot reconciles on the notifier).
    for (let flip = 0; flip < 50; flip += 1) {
      fact = flip % 2 === 0;
      mesh.reconcile();
    }

    // End with the fact OFF: every dialer the storm created must have been stopped and the mesh empty.
    fact = false;
    mesh.reconcile();
    assert.equal(created.length > 0, true, 'the storm really created dialers (a non-vacuous run)');
    assert.equal(created.every((dialer) => dialer.record.stops >= 1), true, 'every dialer was stopped at least once');
    assert.deepEqual(mesh.status(), [], 'the fact off leaves no link held');

    // End with the fact ON: one live dialer per peer currently in the (flapped) roster, each holding a
    // failing loop — the roster ended at one peer (the flap loop removed the other).
    fact = true;
    clock += 61_000; // clear every backoff window
    mesh.reconcile();
    assert.equal(rows.size, 1, 'the flap loop left exactly one peer in the roster');
    assert.equal(created.filter((dialer) => dialer.record.stops === 0).length, rows.size, 'the current roster size is dialled');

    // Nothing in this path reached for a listener, a tunnel or a relay.
    for (const { record } of spied) assert.equal(record.calls, 0, 'no listener/tunnel/relay recovery call was made');
    mesh.stop();
  } finally {
    for (const { restore } of spied) restore();
  }
});

test('the mesh never leaks a dialer across a fact flip — stop() drops every link', () => {
  const created = [];
  let fact = true;
  const rows = new Map([['ctm-p1-3456', PEER('ctm-p1-3456', 'https://p1.r.example.test')]]);
  const mesh = createPoolLinkMesh({
    roster: rosterReader(rows),
    selfId: () => 'ctm-self-3456',
    coordinatorId: () => 'ctm-coord-3456',
    outboundOnly: () => fact,
    dialerFactory: failingDialerFactory(created),
    now: () => 1_000_000,
    random: () => 0,
    setInterval: () => ({}),
    clearInterval: () => {},
    logger: null,
  });
  mesh.start();
  assert.equal(mesh.status().length, 1);
  mesh.stop();
  assert.deepEqual(mesh.status(), []);
  assert.equal(created[0].record.stops, 1, 'the dialer was stopped on stop()');
});

test('outboundLinkStatus reads isolated when no link is linked, and clears when one comes back', () => {
  // In force, mesh rows all down, uplink down ⇒ isolated.
  const down = outboundLinkStatus({
    inForce: true,
    mesh: { status: () => [{ peerId: 'p1', state: 'dial_failed', since: 10, lastError: 'x' }] },
    uplink: { status: () => ({ armed: true, state: 'dialing', coordinatorId: 'coord', since: 5, dialer: [] }) },
  });
  assert.equal(down.inForce, true);
  assert.equal(down.isolated, true, 'no row is linked ⇒ isolated');
  assert.deepEqual(down.links.map((row) => row.state), ['dial_failed', 'dialing']);

  // A link back ⇒ not isolated (no sticky state).
  const up = outboundLinkStatus({
    inForce: true,
    mesh: { status: () => [{ peerId: 'p1', state: 'linked', since: 99, lastError: '' }] },
    uplink: { status: () => ({ armed: true, state: 'dialing', coordinatorId: 'coord', since: 5, dialer: [] }) },
  });
  assert.equal(up.isolated, false, 'a linked row clears isolation');

  // The uplink's own connected dialer counts as a link too.
  const viaUplink = outboundLinkStatus({
    inForce: true,
    mesh: { status: () => [] },
    uplink: { status: () => ({ armed: true, state: 'dialing', coordinatorId: 'coord', since: 1, dialer: [{ state: 'connected' }] }) },
  });
  assert.equal(viaUplink.isolated, false, 'the uplink dialer being connected is a live link');
});

test('outboundLinkStatus: fact off is the pre-change shape (no links, not isolated)', () => {
  const off = outboundLinkStatus({
    inForce: false,
    mesh: { status: () => [{ peerId: 'p1', state: 'linked' }] },
    uplink: { status: () => ({ armed: true, state: 'dialing', coordinatorId: 'coord', dialer: [{ state: 'connected' }] }) },
  });
  assert.deepEqual(off, { inForce: false, links: [], isolated: false, uplinkSuspendedUntil: null });
});

test('outboundLinkStatus: an unreadable chain is no row, never a throw', () => {
  const bad = outboundLinkStatus({
    inForce: true,
    mesh: { status: () => { throw new Error('boom'); } },
    uplink: { status: () => { throw new Error('boom'); } },
  });
  assert.deepEqual(bad, { inForce: true, links: [], isolated: true, uplinkSuspendedUntil: null });
});
