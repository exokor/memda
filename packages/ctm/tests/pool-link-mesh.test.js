'use strict';

// The LINK
// MESH — one outbound reach link per enabled peer ≠ self ≠ coordinator, reconciled every TICK_MS, held
// only while the outbound-only fact is in force.
//
// What this file pins (the mesh side, plus the dial-address rules and the backoff):
//   *      M with two peers holds ONE link per peer, keyed by the roster INSTANCE ID (never by
//          url), and the dial list is `memberDialCandidates(peer)` narrowed to `lan`|`relay` (
//          never a `row` url, a loopback forward, or the coordinator alias).
//   *      a peer removed from the roster has its link STOPPED within one tick.
//   *      the fact going off stops every link — and the mesh opens no listener of its own, ever.
//   *      a peer whose urls changed re-aims onto the new list; a peer whose ID was re-minted re-keys.
//   *      a dial failure backs off with full jitter (1 s .. 60 s), copied from lib/reach-dialer.js.
//
// Fully injected: a FAKE dialer factory and a FAKE timer, so this file opens no socket and arms no
// real interval.
//
// @test-inputs: ../lib/pool-link-mesh.js ../lib/member-dial-candidates.js

const test = require('node:test');
const assert = require('node:assert/strict');

const mesh = require('../lib/pool-link-mesh');

const FP = 'b'.repeat(64);
const SELF = 'ctm-self-1';
const COORD = 'ctm-coord-1';
const RELAY = (name) => `https://${name}.r.example.test`;

/** A deterministic fake timer: nothing fires until `tick()` is called. */
function makeClock() {
  const timers = new Map();
  let seq = 0;
  return {
    setInterval(fn, ms) {
      const handle = { id: ++seq, fn, ms };
      timers.set(handle.id, handle);
      return handle;
    },
    clearInterval(handle) {
      if (handle) timers.delete(handle.id);
    },
    tick() {
      for (const handle of [...timers.values()]) handle.fn();
    },
    count() {
      return timers.size;
    },
  };
}

/**
 * A fake dialer factory: one fresh dialer per call, each recording everything the mesh did to it, so a
 * test can assert "one dialer per peer" and "stopped within one tick" without a socket.
 */
function makeDialerFactory() {
  const created = [];
  // `refuse`/`lastError` are the PEER's, not one dialer's: a dial that is refused is refused again by
  // any dialer the mesh builds for it (the real one reads the pool bearer + this member's identity).
  const shared = { refuse: false, lastError: '' };
  return {
    created,
    shared,
    factory() {
      const record = { starts: [], stops: 0, connected: false, live: true };
      const dialer = {
        record,
        start({ urls = [], coordinatorId = '' } = {}) {
          record.starts.push({ urls: [...urls], coordinatorId });
          if (shared.refuse) return false;
          record.live = true;
          return true;
        },
        stop() {
          record.stops += 1;
          record.live = false;
        },
        isLive() {
          return record.live;
        },
        status() {
          return record.live ? [{ grantId: 'g', state: record.connected ? 'connected' : 'dialing' }] : [];
        },
        lastError() {
          return shared.lastError;
        },
      };
      created.push(dialer);
      return dialer;
    },
  };
}

/** The mesh under test, with every dep injected. `state` is mutable so a case can flip the fact. */
function harness({ rows, inForce = true, now = 1_000_000, random = 0, notifier = null } = {}) {
  const clock = makeClock();
  const dialers = makeDialerFactory();
  const state = { rows, inForce, now };
  const logs = [];
  const instance = mesh.createPoolLinkMesh({
    roster: () => state.rows,
    selfId: () => SELF,
    coordinatorId: () => COORD,
    dialerFactory: dialers.factory,
    outboundOnly: () => state.inForce,
    now: () => state.now,
    random: () => random,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    logger: { warn: (line) => logs.push(line), info: () => {} },
    ...(notifier ? { onOutboundOnlyChange: notifier } : {}),
  });
  return { instance, clock, dialers, state, logs };
}

/** A peer row whose dial address is its relay origin (kind `relay` — a dialable address). */
const peer = (instanceId, relayOrigin = RELAY(instanceId)) => ({
  instanceId, displayName: instanceId, url: '', urls: [], peer: { relayOrigins: [relayOrigin] },
});

// =================================================================================================
// One link per peer, keyed by instance id
// =================================================================================================

test('one link per enabled peer ≠ self ≠ coordinator, keyed by instance id', () => {
  const h = harness({
    rows: [
      { instanceId: SELF, displayName: 'self', url: 'http://192.0.2.1:3999', peer: { relayOrigins: [RELAY('self')] } },
      peer(COORD),
      peer('ctm-p1', RELAY('p1')),
      { instanceId: 'ctm-p2', displayName: 'p2', lanTls: { fingerprint: FP, urls: ['https://192.0.2.12:3556'] } },
      { instanceId: 'ctm-off', displayName: 'off', enabled: 0, peer: { relayOrigins: [RELAY('off')] } },
    ],
  });
  h.instance.start();
  const status = h.instance.status();
  assert.deepEqual(status.map((s) => s.peerId), ['ctm-p1', 'ctm-p2'], 'one row per held link, sorted by peer id');
  assert.equal(h.dialers.created.length, 2, 'one FRESH dialer per peer (never shared — each owns its own loop)');
  assert.deepEqual(h.dialers.created[0].record.starts[0].urls, [RELAY('p1')], 'p1’s relay origin');
  assert.equal(h.dialers.created[0].record.starts[0].coordinatorId, 'ctm-p1', 'keyed to its OWN peer id, not the coordinator');
  assert.deepEqual(h.dialers.created[1].record.starts[0].urls, ['https://192.0.2.12:3556'], 'p2’s pinned LAN url');
  assert.equal(h.clock.count(), 1, 'exactly one interval was armed');
  // Self and the coordinator are the UPLINK’s job — the mesh never dials either.
  assert.equal(h.dialers.created.some((d) => d.record.starts[0].coordinatorId === SELF), false, 'self is never dialled');
  assert.equal(h.dialers.created.some((d) => d.record.starts[0].coordinatorId === COORD), false, 'the coordinator is never dialled');
});

test('the peer dial list is exactly `lan`+`relay` — never a row url, loopback or the alias', () => {
  const h = harness({
    rows: [{
      instanceId: 'ctm-p1',
      displayName: 'p1',
      // A plain non-loopback url (kind `row`), a loopback forward and a pinned LAN url together.
      url: 'http://192.0.2.11:3999',
      urls: ['http://ctm-p1.localhost:3999', 'http://127.0.0.1:3999'],
      lanTls: { fingerprint: FP, urls: ['https://192.0.2.11:3556'] },
      peer: { relayOrigins: [RELAY('p1')] },
    }],
  });
  h.instance.start();
  assert.deepEqual(h.dialers.created[0].record.starts[0].urls,
    ['https://192.0.2.11:3556', RELAY('p1')],
    'lan + relay only — the `row` url is not a link-mesh address, loopback never is, and no alias is passed');
  for (const url of h.dialers.created[0].record.starts[0].urls) {
    assert.equal(/127\.0\.0\.1|localhost|\/\/\[?::1/.test(url), false, `no loopback url: ${url}`);
  }
});

test('a link-only peer that is not linked is never dialled', () => {
  const h = harness({
    rows: [{
      instanceId: 'ctm-m',
      displayName: 'm',
      reach: 'link-only',
      lanTls: { fingerprint: FP, urls: ['https://192.0.2.11:3556'] },
      peer: { relayOrigins: [RELAY('m')] },
    }],
  });
  h.instance.start();
  assert.equal(h.dialers.created.length, 0, 'a link-only peer exposes no inbound address — nothing to dial');
  assert.deepEqual(h.instance.status(), [{ peerId: 'ctm-m', state: 'no_url', since: 1_000_000, lastError: '' }]);
});

test('a live link is reported as `linked` without waiting for the next tick', () => {
  const h = harness({ rows: [peer('ctm-p1')] });
  h.instance.start();
  assert.equal(h.instance.status()[0].state, 'dialing', 'a fresh dial has not attached yet');
  h.dialers.created[0].record.connected = true;
  assert.equal(h.instance.status()[0].state, 'linked', 'the dialer’s own report decides');
});

// =================================================================================================
// A peer that left has its link stopped within one tick
// =================================================================================================

test('a peer removed from the roster has its link stopped within ONE tick', () => {
  const h = harness({ rows: [peer('ctm-p1'), peer('ctm-p2')] });
  h.instance.start();
  assert.equal(h.dialers.created.length, 2);
  h.state.rows = [peer('ctm-p1')];
  h.clock.tick();
  assert.equal(h.dialers.created[1].record.stops, 1, 'the departed peer’s dialer was stopped');
  assert.equal(h.dialers.created[0].record.stops, 0, 'the surviving peer’s link is untouched');
  assert.deepEqual(h.instance.status().map((s) => s.peerId), ['ctm-p1'], 'and its status row is gone');
  h.state.rows = [];
  h.clock.tick();
  assert.equal(h.dialers.created[0].record.stops, 1, 'the last departure, too');
  assert.deepEqual(h.instance.status(), []);
});

test('a peer that becomes DISABLED is a departure as well', () => {
  const h = harness({ rows: [peer('ctm-p1')] });
  h.instance.start();
  h.state.rows = [{ ...peer('ctm-p1'), enabled: 0 }];
  h.clock.tick();
  assert.equal(h.dialers.created[0].record.stops, 1);
  assert.deepEqual(h.instance.status(), []);
});

// =================================================================================================
// The fact going off stops every link
// =================================================================================================

test('the fact going off stops every link within one tick', () => {
  const h = harness({ rows: [peer('ctm-p1'), peer('ctm-p2')] });
  h.instance.start();
  assert.equal(h.dialers.created.length, 2);
  h.state.inForce = false;
  h.clock.tick();
  assert.equal(h.dialers.created[0].record.stops, 1, 'link 1 stopped');
  assert.equal(h.dialers.created[1].record.stops, 1, 'link 2 stopped');
  assert.deepEqual(h.instance.status(), [], 'the mesh holds nothing');
});

test('with the fact off from the start the mesh dials NOTHING', () => {
  const h = harness({ rows: [peer('ctm-p1')], inForce: false });
  h.instance.start();
  assert.equal(h.dialers.created.length, 0, 'no dialer is ever created');
  assert.deepEqual(h.instance.status(), []);
  h.clock.tick();
  assert.equal(h.dialers.created.length, 0, 'and a later tick changes nothing');
});

test('the mesh reconciles on the fact’s OWN change, and drops the subscription on stop()', () => {
  const listeners = [];
  let unsubscribed = 0;
  const h = harness({ rows: [peer('ctm-p1')], notifier: (fn) => { listeners.push(fn); return () => { unsubscribed += 1; }; } });
  h.instance.start();
  assert.equal(listeners.length, 1, 'start() subscribed to the fact once');
  h.state.rows = [peer('ctm-p1'), peer('ctm-p2')];
  listeners[0](true); // the fact changed — reconciled at once, with no tick
  assert.equal(h.dialers.created.length, 2, 'the new peer got its link immediately');
  h.instance.stop();
  assert.equal(unsubscribed, 1, 'stop() dropped the subscription');
});

test('a notifier that throws never breaks start(), and the tick still paces', () => {
  const h = harness({ rows: [peer('ctm-p1')], notifier: () => { throw new Error('no notifier in this tree'); } });
  assert.doesNotThrow(() => h.instance.start());
  assert.equal(h.dialers.created.length, 1, 'the first reconcile ran');
  h.clock.tick();
  assert.equal(h.dialers.created.length, 1, 'a tick with an unchanged plan dials nothing new');
  h.state.rows = [peer('ctm-p1'), peer('ctm-p2')];
  h.clock.tick();
  assert.equal(h.dialers.created.length, 2, 'the tick still reconciles the roster');
  // A notifier that hands back a non-function is dropped just as safely.
  const h2 = harness({ rows: [peer('ctm-p1')], notifier: () => null });
  assert.doesNotThrow(() => h2.instance.start());
  assert.doesNotThrow(() => h2.instance.stop());
});

test('the mesh opens no listener — its surface is start/stop/reconcile/status only', () => {
  const h = harness({});
  // The owner's `suspend`/`resume`/`isSuspended` (POST /api/machine-self/uplink) — the
  // surface stays a closed verb set, still with no listener of its own (the loop below).
  assert.deepEqual(Object.keys(h.instance).sort(),
    ['isSuspended', 'reconcile', 'resume', 'start', 'status', 'stop', 'suspend']);
  for (const name of ['listen', 'createServer', 'serve', 'server']) {
    assert.equal(name in h.instance, false, `no ${name} on the mesh surface`);
  }
});

// =================================================================================================
// Re-aiming, and the jittered backoff
// =================================================================================================

test('a peer whose urls changed re-aims onto the NEW list (stop, then a fresh dial)', () => {
  const h = harness({ rows: [peer('ctm-p1', RELAY('p1'))] });
  h.instance.start();
  const first = h.dialers.created[0];
  assert.deepEqual(first.record.starts[0].urls, [RELAY('p1')]);
  h.state.rows = [peer('ctm-p1', RELAY('p1-new'))];
  h.clock.tick();
  assert.equal(first.record.stops, 1, 'the stale loop was stopped');
  assert.equal(h.dialers.created.length, 2, 'and a FRESH dialer carries the new plan');
  assert.deepEqual(h.dialers.created[1].record.starts[0].urls, [RELAY('p1-new')]);
  // An UNCHANGED list is left alone — no churn on every tick.
  h.clock.tick();
  assert.equal(h.dialers.created.length, 2);
  assert.equal(h.dialers.created[1].record.stops, 0);
});

test('a re-minted peer id re-keys — the old link is dropped and a new one opened', () => {
  const h = harness({ rows: [peer('ctm-p1', RELAY('shared'))] });
  h.instance.start();
  h.state.rows = [peer('ctm-p1-new', RELAY('shared'))];
  h.clock.tick();
  assert.equal(h.dialers.created[0].record.stops, 1, 'the id that left is stopped, even at the same url');
  assert.equal(h.dialers.created.length, 2, 'the new id gets its own dialer');
  assert.deepEqual(h.instance.status().map((s) => s.peerId), ['ctm-p1-new']);
});

test('a link whose loop ended on its own is dropped and re-dialled on the next tick', () => {
  const h = harness({ rows: [peer('ctm-p1')] });
  h.instance.start();
  const first = h.dialers.created[0];
  assert.equal(first.record.starts.length, 1, 'dialled once');
  // The loop dies on its own — a refused attach drops it from the dialer's map (reach-dialer `_endLoop`).
  first.record.live = false;
  h.clock.tick();
  assert.equal(first.record.stops, 1, 'the dead loop was dropped, not reported as standing');
  assert.equal(h.dialers.created.length, 2, 'and a FRESH dialer re-dials it');
  assert.deepEqual(h.dialers.created[1].record.starts[0].urls, [RELAY('ctm-p1')]);
  // A loop that is still live is NOT re-dialled merely because a tick passed.
  h.clock.tick();
  assert.equal(h.dialers.created.length, 2);
  assert.equal(h.dialers.created[1].record.stops, 0);
});

test('a refused dial backs off with full jitter, and is retried once the window elapses', () => {
  const h = harness({ rows: [peer('ctm-p1', RELAY('p1'))], random: 0 });
  h.instance.start();
  const dialer = h.dialers.created[0];
  h.dialers.shared.refuse = true;
  h.dialers.shared.lastError = 'no_self_id';
  h.state.rows = [peer('ctm-p1', RELAY('p1-moved'))]; // force a re-aim so the refusal is what is reported
  h.clock.tick();
  assert.equal(h.dialers.created.length, 2, 'one fresh attempt');
  const failed = h.instance.status()[0];
  assert.equal(failed.state, 'dial_failed', `refused ⇒ dial_failed: ${JSON.stringify(failed)}`);
  assert.equal(failed.lastError, 'no_self_id', 'the dialer’s own refusal word is carried, not a bare code');
  assert.equal(h.dialers.created[1].record.starts.length, 1);
  h.state.now += 999; // 1 ms short of the floor (random=0 ⇒ the window is exactly BACKOFF_MIN_MS)
  h.clock.tick();
  assert.equal(h.dialers.created[1].record.starts.length, 1, 'inside the backoff window nothing is re-dialled');
  h.state.now += 1;
  h.clock.tick();
  assert.equal(h.dialers.created[1].record.starts.length, 2, 'the window elapsed ⇒ a new attempt');
  assert.equal(dialer.record.stops, 1, 'the failed dialer was stopped exactly once, when the list moved');
});

test('the backoff window is capped at BACKOFF_MAX_MS — a long failure never waits longer', () => {
  const h = harness({ rows: [peer('ctm-p1', RELAY('p1'))], random: 1 }); // the ceiling case (jitter → 1)
  h.dialers.shared.refuse = true; // refused from the first attempt: nothing ever stands
  h.dialers.shared.lastError = 'dial_refused';
  h.instance.start();
  const dialer = h.dialers.created[0];
  assert.equal(dialer.record.starts.length, 1, 'the first attempt was refused');
  // windows(capped) = min(60 s, 1 s·2^attempt): 2 s, 4 s, 8 s, 16 s, 32 s, then 60 s for every later one.
  let window = 2_000;
  for (let attempt = 2; attempt <= 7; attempt += 1) {
    h.state.now += window;
    h.clock.tick();
    assert.equal(dialer.record.starts.length, attempt, `attempt ${attempt} fired after its ${window} ms window`);
    window = Math.min(mesh.BACKOFF_MAX_MS, window * 2);
  }
  assert.equal(h.instance.status()[0].state, 'dial_failed');
  // The 7th refusal's window is exactly the cap: one ms short waits, the cap itself re-dials.
  const before = dialer.record.starts.length;
  h.state.now += mesh.BACKOFF_MAX_MS - 1;
  h.clock.tick();
  assert.equal(dialer.record.starts.length, before, 'one ms short of the cap: still waiting');
  h.state.now += 1;
  h.clock.tick();
  assert.equal(dialer.record.starts.length, before + 1, 'the cap elapsed: a new attempt');
});

// =================================================================================================
// lifecycle
// =================================================================================================

test('start() is idempotent, stop() tears everything down, and a later start() re-dials', () => {
  const h = harness({ rows: [peer('ctm-p1')] });
  assert.equal(h.instance.start(), true, 'the first start arms the tick');
  assert.equal(h.instance.start(), false, 'a second start is a no-op');
  assert.equal(h.clock.count(), 1);
  assert.equal(h.instance.stop(), true);
  assert.equal(h.clock.count(), 0, 'the interval is cleared');
  assert.equal(h.dialers.created[0].record.stops, 1, 'the link is stopped');
  assert.deepEqual(h.instance.status(), []);
  assert.equal(h.instance.start(), true, 'and the mesh can be started again');
  assert.equal(h.dialers.created.length, 2);
});

test('a roster reader that throws wants no links (never a throw out of the tick)', () => {
  const clock = makeClock();
  const dialers = makeDialerFactory();
  const instance = mesh.createPoolLinkMesh({
    roster: () => { throw new Error('roster unreadable'); },
    selfId: () => SELF,
    coordinatorId: () => COORD,
    dialerFactory: dialers.factory,
    outboundOnly: () => true,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    logger: { warn: () => {} },
  });
  assert.doesNotThrow(() => instance.start());
  assert.deepEqual(instance.status(), []);
  assert.equal(dialers.created.length, 0);
});

test('a dialer factory that throws is a NAMED failure, never a throw', () => {
  const clock = makeClock();
  const instance = mesh.createPoolLinkMesh({
    roster: () => [peer('ctm-p1')],
    selfId: () => SELF,
    coordinatorId: () => COORD,
    dialerFactory: () => { throw new Error('factory broke'); },
    outboundOnly: () => true,
    now: () => 1_000,
    random: () => 0,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    logger: { warn: () => {} },
  });
  assert.doesNotThrow(() => instance.start());
  const status = instance.status();
  assert.equal(status.length, 1);
  assert.equal(status[0].state, 'dial_failed');
  assert.equal(status[0].lastError, 'no_dialer');
});

test('the module exports its cadence constants (TICK_MS is the 30 s the uplink ticks on)', () => {
  assert.equal(mesh.TICK_MS, 30_000);
  assert.equal(mesh.BACKOFF_MIN_MS, 1_000);
  assert.equal(mesh.BACKOFF_MAX_MS, 60_000);
  assert.deepEqual([...mesh.PEER_DIAL_KINDS].sort(), ['lan', 'relay']);
});
