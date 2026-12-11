'use strict';
// @test-inputs: ../lib/owner-presence-link.js ../lib/owner-presence.js

// Propagation across machines, driven with FAKE runtimes and FAKE legs — no server, no socket,
// no real network. Four machines:
//
//   A  a box the owner is typing on (an owner surface)
//   B  the hub of A and of C (B dialled each of them: one OUTBOUND control link per box)
//   C  a trusted-always member behind B (reached only through B)
//   D  a relay-only member that is NOT trusted always (a peer-control leg B must never publish on)
//
// A change on A reaches C with hops [A, B] after the 1 s debounce; D receives nothing.
// B's link to A going down leaves C's row for A listed, `stale` after STALE_MS.
// A frame whose last hop is not the delivering peer is dropped as malformed (counted).
// A socket that fails `_isControlSocket` is never a recipient.
// +     keepalive: one frame per recipient per tick; a change goes out inside the debounce.
// +     flag off: zero frames sent, incoming frames ignored.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createOwnerPresence, STALE_MS } = require('../lib/owner-presence');
const { createOwnerPresenceLink, _isControlSocket } = require('../lib/owner-presence-link');

const PEER_CONTROL = 'peer-control';

// ---------------------------------------------------------------------------------------------
// Harness: a manual clock and manual timers, so every window is driven with no waiting.
// ---------------------------------------------------------------------------------------------

function makeClock(t0 = 1_000_000) {
  return { t: t0 };
}

function makeTimers() {
  const pending = [];
  return {
    setTimeout: (fn, ms) => {
      const handle = { fn, ms, cleared: false };
      pending.push(handle);
      return handle;
    },
    clearTimeout: (handle) => {
      if (handle) handle.cleared = true;
    },
    flush: () => {
      const due = pending.splice(0);
      for (const handle of due) if (!handle.cleared) handle.fn();
    },
    pending: () => pending.length,
  };
}

/** An inbound CONTROL socket at `owner` whose authenticated peer is `peerId`. Its `send` delivers up
 *  to that peer (`peer.link.noteFrame`), exactly as `route()` calls it in production. */
function inboundControlSocket(owner, peerId) {
  return {
    readyState: 1,
    peerLink: 'control',
    auth: { authenticated: true, scopes: new Set([PEER_CONTROL]), peerInstanceId: peerId },
    sent: [],
    send(json) {
      this.sent.push(JSON.parse(json));
      owner._peers[peerId].link.noteFrame(JSON.parse(json), { viaInstanceId: owner.id });
    },
  };
}

function machine(id, { clock, trust, peers }) {
  const timers = makeTimers();
  const presence = createOwnerPresence({
    selfIdentity: () => ({ instanceId: id, displayName: `${id}-name` }),
    now: () => clock.t,
    bootId: `boot-${id}`,
  });
  const m = { id, presence, timers, inbound: [], links: [], _peers: peers, enabled: true };
  m.link = createOwnerPresenceLink({
    presence: () => presence,
    isEnabled: () => m.enabled,
    now: () => clock.t,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    inboundControlSockets: () => m.inbound,
    outboundControlLinks: () => m.links,
    sendToSocket: (ws, json) => ws.send(json),
    sendOnLink: (link, json) => link.socket.send(json),
    trustFor: (peerId) => trust(peerId),
    log: { warn() {} },
  });
  return m;
}

/** hub dials box: the hub gets an OUTBOUND control link, the box an INBOUND control socket. */
function dial(hub, box) {
  box.inbound.push(inboundControlSocket(box, hub.id));
  hub.links.push({
    machineInstanceId: box.id,
    kind: 'control',
    ready: true,
    socket: {
      send(json) {
        // hub -> box: the box's ws handler delivers to its own view with viaInstanceId = the hub.
        box.link.noteFrame(JSON.parse(json), { viaInstanceId: hub.id });
      },
    },
  });
}

/** The quartet: B dials A and C; D is a peer-control leg of B that is not trusted always. */
function quartet() {
  const clock = makeClock();
  const trust = (id) => (id === 'D' ? 'ask' : 'always');
  const peers = {};
  for (const id of ['A', 'B', 'C', 'D']) peers[id] = machine(id, { clock, trust, peers });
  const { A, B, C, D } = peers;
  dial(B, A);
  dial(B, C);
  // D dialled in to B (a relay-only member); B never opened a link to D, so D is not B's box.
  B.inbound.push(inboundControlSocket(B, 'D'));
  return { clock, trust, peers, A, B, C, D };
}

// ---------------------------------------------------------------------------------------------
// ---------------------------------------------------------------------------------------------

test('an owner input on A reaches C with hops [A, B] after the debounce; D receives nothing', () => {
  const { A, B, C, D } = quartet();

  A.presence.noteConnect('c_a', { kind: 'web', door: 'loopback' });
  A.presence.noteInput('c_a');
  assert.equal(A.link.markDirty(), true, 'a change arms exactly one debounce');
  assert.equal(A.timers.pending(), 1, 'the send is debounced, not immediate');
  assert.equal(C.presence.stats().framesIn, 0, 'nothing crossed before the debounce fires');

  A.timers.flush();

  const row = C.presence.view().machines.find((m) => m.instanceId === 'A');
  assert.ok(row, 'C knows machine A');
  assert.equal(row.hops, 2, 'the frame reached C as [A, B]');
  const surface = C.presence.view().surfaces.find((s) => s.machine.instanceId === 'A');
  assert.ok(surface, "A's surface is in C's view");
  assert.equal(surface.state, 'active');

  assert.equal(D.presence.stats().framesIn, 0, 'D is a relay-only, untrusted member: it received no frame');
  assert.equal(B.link.stats().skippedNonRecipient > 0, true, 'the filter, not a missing leg, is why D got nothing');
});

// ---------------------------------------------------------------------------------------------
// ---------------------------------------------------------------------------------------------

test('B-A link down -> C\'s row for A turns stale after STALE_MS and is still listed', () => {
  const { clock, A, B, C } = quartet();
  A.presence.noteConnect('c_a', { kind: 'web', door: 'loopback' });
  A.presence.noteInput('c_a');
  A.link.markDirty();
  A.timers.flush();
  assert.equal(C.presence.view().machines.find((m) => m.instanceId === 'A').confidence, 'fresh');

  B.link.noteLinkDown('A'); // the CONTROL leg to A went away
  clock.t += STALE_MS + 1; // 90 s later, with no frame to renew it

  const rows = C.presence.view();
  const row = rows.machines.find((m) => m.instanceId === 'A');
  assert.ok(row, 'a link drop deletes nothing — the row stays listed');
  assert.equal(row.confidence, 'stale');
  assert.ok(rows.surfaces.some((s) => s.machine.instanceId === 'A'), "A's surface is still shown, labelled stale");
});

// ---------------------------------------------------------------------------------------------
// ---------------------------------------------------------------------------------------------

test('a frame whose last hop is not the delivering peer is dropped as malformed (counted)', () => {
  const { A, B } = quartet();
  const frame = A.presence.localFrame(); // hops === ['A']
  const before = B.link.stats().malformed;
  const result = B.link.noteFrame(frame, { viaInstanceId: 'C' }); // last hop A !== C
  assert.equal(result.accepted, false);
  assert.equal(result.reason, 'malformed');
  assert.equal(B.link.stats().malformed, before + 1, 'the malformed frame is counted');
});

// ---------------------------------------------------------------------------------------------
// ---------------------------------------------------------------------------------------------

test('no frame is ever sent to a socket that fails _isControlSocket', () => {
  const { A } = quartet();
  const browser = { readyState: 1, peerLink: null, auth: { authenticated: true, scopes: new Set(['read']), peerInstanceId: 'X' }, sent: [], send(json) { this.sent.push(json); } };
  const impostor = { readyState: 1, peerLink: 'control', auth: { authenticated: false, scopes: new Set([PEER_CONTROL]), peerInstanceId: 'X' }, sent: [], send(json) { this.sent.push(json); } };
  A.inbound.push(browser, impostor);

  assert.equal(_isControlSocket(browser), false);
  assert.equal(_isControlSocket(impostor), false);
  A.link.tick();

  assert.equal(browser.sent.length, 0, 'a browser socket is never a presence recipient');
  assert.equal(impostor.sent.length, 0, 'an unauthenticated "control" socket is never a presence recipient');
});

// ---------------------------------------------------------------------------------------------
// Keepalive + debounce
// ---------------------------------------------------------------------------------------------

test('keepalive: exactly one frame per recipient per tick; a change goes out inside the debounce', () => {
  const clock = makeClock();
  const trust = () => 'always';
  const peers = {};
  for (const id of ['B', 'C']) peers[id] = machine(id, { clock, trust, peers });
  const { B, C } = peers;
  dial(B, C);

  B.link.tick();
  assert.equal(C.presence.stats().framesIn, 1, 'one frame per recipient per tick');
  B.link.tick();
  assert.equal(C.presence.stats().framesIn, 2, 'and exactly one more on the next tick');

  B.presence.noteConnect('c_b', { kind: 'web', door: 'loopback' });
  B.presence.noteInput('c_b');
  B.link.markDirty();
  assert.equal(C.presence.stats().framesIn, 2, 'the change is debounced');
  B.timers.flush();
  assert.equal(C.presence.stats().framesIn, 3, 'the change went out after the debounce');
});

// ---------------------------------------------------------------------------------------------
// Flag off
// ---------------------------------------------------------------------------------------------

test('flag off: zero frames are sent and incoming frames are ignored', () => {
  const clock = makeClock();
  const trust = () => 'always';
  const peers = {};
  for (const id of ['B', 'C']) peers[id] = machine(id, { clock, trust, peers });
  const { B, C } = peers;
  dial(B, C);

  // receiver off: the frame crosses the wire but the disabled box ignores it
  C.enabled = false;
  B.link.tick();
  assert.equal(C.presence.stats().framesIn, 0, 'a disabled receiver ignores the frame');
  assert.equal(C.link.stats().ignoredDisabled >= 1, true, 'a disabled receiver counts the ignored frame');

  // sender off: nothing is built, nothing is armed
  B.enabled = false;
  const before = B.link.stats().localFrames;
  B.link.tick();
  assert.equal(B.link.markDirty(), false, 'a disabled lane arms no debounce');
  B.timers.flush();
  assert.equal(B.link.stats().localFrames, before, 'a disabled sender publishes nothing');
});
