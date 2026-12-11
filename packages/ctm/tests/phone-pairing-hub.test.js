'use strict';

// @test-inputs: ../lib/phone-pairing-hub.js ../lib/phone-access-pending-shape.js

// The HUB'S HALF of the phone-pairing push. The holder (lib/phone-pairing-push.js) sends a
// `phone-pairing` frame up every authenticated control socket; this store is the consumer:
//
//   A frame whose `machine` ≠ the LINK's peer id, an older `(bootId, seq)`, or an invalid row is
//          dropped — the hub trusts the link's authenticated id, never the frame's own claim.
//   41 s without a frame, or a link-down, makes `freshAnswer` null at once (the plan then pulls).
//   A new request id triggers exactly ONE change signal; a keepalive with an unchanged set fires
//          nothing. One change signal == one `phone-access-changed` broadcast.
//
// Everything is injected (clock, validator, change sink), so there is no timer and no sleep here.
// Hermetic: no listen(), no port, no network.
//
// Follow-up (tools/test-reach-lint.js hubFilesOver25Pct): this file stays a LIGHT
// reader. It requires only lib/phone-pairing-hub.js and lib/phone-access-pending-shape.js, both
// require-free of the peer-bridge/db closure. The heavier edges this store has — the link router
// (lib/remote-machine-link-sinks.js) that feeds it and the browser dispatch (public/js/ws/live-dispatch.js)
// that pokes the page — are proved in the test files that already carry those modules
// (tests/peer-link-frame-policy.test.js for the sinks routing, tests/phone-owner-asks.test.js for the
// CtmPhoneAccess dispatch), so requiring them here would pull lib/regex-scan-bound.js over the hub ceiling.

const test = require('node:test');
const assert = require('node:assert/strict');

const hub = require('../lib/phone-pairing-hub');
const { parsePendingAnswer } = require('../lib/phone-access-pending-shape');

const LINK_ID = 'ctm-box-a';
const OTHER_ID = 'ctm-laptop-a';
const T0 = 1_760_000_000_000;
// A default expiry far past ANY real clock, so the pinned-clock store tests keep the default row live.
const LIVE_UNTIL = 9_000_000_000_000;

const FACTS = Object.freeze({
  instanceId: LINK_ID, name: 'Box A', publicUrls: ['https://box-a.relay.example.test'], pairable: true,
});

/** One public plan row (the `pendingFromRequests` output shape the holder already sends). */
function row(overrides = {}) {
  return {
    requestId: 'pair_box_a_1', code: '123456', label: 'Phone', createdAt: T0 - 1000,
    expiresAt: LIVE_UNTIL, instanceId: LINK_ID, machineName: 'Box A',
    origin: 'https://phone.example.sh', deviceHint: 'iPhone', isAnchor: false, ...overrides,
  };
}

/** One `phone-pairing` frame exactly as lib/phone-pairing-push.js shapes it. */
function frame(overrides = {}) {
  return {
    type: 'phone-pairing', machine: LINK_ID, machineName: 'Box A',
    bootId: 'boot-1', seq: 1, at: T0,
    facts: { ...FACTS }, pending: [row()], truncated: false, ...overrides,
  };
}

/** A store with a pinned clock; `changes` collects every onChanged call. */
function makeStore({ validate, changes = [] } = {}) {
  const clock = { now: T0 };
  const store = hub.createPairingHubStore({
    now: () => clock.now,
    ...(validate ? { validate } : {}),
    onChanged: (id) => changes.push(id),
  });
  return { store, clock, changes };
}

test.afterEach(() => {
  hub._resetForTests();
});

// =============================================================================================
// The frame is trusted only through the LINK it arrived on
// =============================================================================================

test('a frame whose machine names another machine is dropped', () => {
  const { store } = makeStore();
  assert.equal(store.noteFrame(LINK_ID, frame({ machine: OTHER_ID })), false,
    'the frame claims another machine — the link id is the authority, so it is refused');
  assert.equal(store.freshAnswer(LINK_ID), null);
  // The same body under the link's OWN id is accepted, so the drop was the machine mismatch, not the body.
  assert.equal(store.noteFrame(LINK_ID, frame()), true);
  assert.equal(store.freshAnswer(LINK_ID).facts.name, 'Box A');
});

test('a stale (bootId, seq) is dropped; a new bootId is accepted', () => {
  const { store } = makeStore();
  assert.equal(store.noteFrame(LINK_ID, frame({ seq: 5, pending: [row({ requestId: 'r5' })] })), true);
  // Same boot, not newer: dropped.
  assert.equal(store.noteFrame(LINK_ID, frame({ seq: 5, pending: [row({ requestId: 'r5b' })] })), false);
  assert.equal(store.noteFrame(LINK_ID, frame({ seq: 4, pending: [row({ requestId: 'r4' })] })), false);
  assert.deepEqual(store.freshAnswer(LINK_ID).pending.map((r) => r.requestId), ['r5'], 'nothing older landed');
  // Newer seq in the same boot: accepted.
  assert.equal(store.noteFrame(LINK_ID, frame({ seq: 6, pending: [row({ requestId: 'r6' })] })), true);
  assert.deepEqual(store.freshAnswer(LINK_ID).pending.map((r) => r.requestId), ['r6']);
  // A NEW bootId resets the watermark, so seq 1 is newer than the old boot's anything.
  assert.equal(store.noteFrame(LINK_ID, frame({ bootId: 'boot-2', seq: 1, pending: [row({ requestId: 'rnew' })] })), true,
    'a new bootId is always accepted');
  assert.deepEqual(store.freshAnswer(LINK_ID).pending.map((r) => r.requestId), ['rnew']);
  assert.equal(store.snapshot()[LINK_ID].bootId, 'boot-2');
});

test('malformed facts or rows are dropped (the pull path would call them malformed too)', () => {
  const { store } = makeStore();
  // A non-object facts, and a row with no requestId / a bad expiry — exactly what
  // lib/phone-access-pending-shape.js `validatePendingRows` refuses on the pull.
  assert.equal(store.noteFrame(LINK_ID, frame({ facts: null })), false);
  assert.equal(store.noteFrame(LINK_ID, frame({ facts: [] })), false);
  assert.equal(store.noteFrame(LINK_ID, frame({ pending: [{ code: '1', expiresAt: T0 + 1 }] })), false,
    'a row with no requestId is malformed');
  assert.equal(store.noteFrame(LINK_ID, frame({ pending: [{ requestId: 'ok', expiresAt: 'soon' }] })), false,
    'a non-finite expiresAt is malformed');
  assert.equal(store.freshAnswer(LINK_ID), null, 'nothing malformed was stored');
  // A well-formed row alongside a malformed one is still refused whole (parity with the pull's verdict).
  assert.equal(store.noteFrame(LINK_ID, frame({ pending: [row(), { requestId: '' }] })), false);
  assert.equal(store.freshAnswer(LINK_ID), null);
});

test('a non-finite seq, a non-object frame, and an empty link id are refused', () => {
  const { store } = makeStore();
  assert.equal(store.noteFrame(LINK_ID, null), false);
  assert.equal(store.noteFrame(LINK_ID, 'phone-pairing'), false);
  assert.equal(store.noteFrame(LINK_ID, frame({ seq: 'later' })), false, 'seq must be a finite number');
  assert.equal(store.noteFrame('', frame()), false, 'no link id, no store');
  assert.equal(store.freshAnswer(LINK_ID), null);
});

// =============================================================================================
// Freshness and link-down
// =============================================================================================

test('freshAnswer is the pushed answer for FRESH_MS, then null at 41 s', () => {
  assert.equal(hub.PAIRING_PUSH_FRESH_MS, 40000, 'the freshness window is 40 s');
  const { store, clock } = makeStore();
  store.noteFrame(LINK_ID, frame({ seq: 3 }));
  const fresh = store.freshAnswer(LINK_ID);
  assert.equal(fresh.facts.name, 'Box A');
  assert.equal(fresh.seq, 3);
  assert.deepEqual(fresh.pending.map((r) => r.requestId), ['pair_box_a_1']);

  clock.now = T0 + 39_999;
  assert.ok(store.freshAnswer(LINK_ID), 'still fresh one millisecond inside the window');
  clock.now = T0 + 40_000;
  assert.equal(store.freshAnswer(LINK_ID), null, '41 s without a frame falls back to the pull');
});

test('freshAnswer drops a row whose expiresAt has passed (the caller clock)', () => {
  const { store, clock } = makeStore();
  store.noteFrame(LINK_ID, frame({
    pending: [row({ requestId: 'live', expiresAt: T0 + 5000 }), row({ requestId: 'dead', expiresAt: T0 - 1 })],
  }));
  assert.deepEqual(store.freshAnswer(LINK_ID).pending.map((r) => r.requestId), ['live'],
    'an already-expired pushed row is never offered');
  clock.now = T0 + 6000;
  assert.deepEqual(store.freshAnswer(LINK_ID).pending.map((r) => r.requestId), [],
    'and it ages out with the clock, exactly as the pull filters');
});

test('noteLinkDown makes freshAnswer null at once and keeps the rows for diagnostics', () => {
  const { store } = makeStore();
  store.noteFrame(LINK_ID, frame({ seq: 2 }));
  assert.ok(store.freshAnswer(LINK_ID));
  assert.equal(store.noteLinkDown(LINK_ID), true);
  assert.equal(store.freshAnswer(LINK_ID), null, 'a link-down is stale AT ONCE, not after the window');
  // "marks stale; keeps rows for last-good" — the snapshot still names what was held.
  assert.equal(store.snapshot()[LINK_ID].down, true);
  assert.equal(store.snapshot()[LINK_ID].count, 1);
  // The (bootId, seq) watermark survives, so a re-attach cannot replay a superseded frame.
  assert.equal(store.noteFrame(LINK_ID, frame({ seq: 2 })), false, 'the old seq is still not newer');
  assert.equal(store.noteFrame(LINK_ID, frame({ seq: 3 })), true, 'a newer frame revives the link');
  assert.ok(store.freshAnswer(LINK_ID));
  assert.equal(store.snapshot()[LINK_ID].down, false);
});

test('a truncated push is not authoritative, so the plan pulls', () => {
  const { store } = makeStore();
  assert.equal(store.noteFrame(LINK_ID, frame({ truncated: true })), true, 'the frame is accepted and stored');
  assert.equal(store.freshAnswer(LINK_ID), null,
    'a holder with more than the cap sends truncated:true, and the hub then also pulls');
});

// =============================================================================================
// One change signal per fingerprint change
// =============================================================================================

test('a new request id fires exactly one change; an unchanged keepalive fires none', () => {
  const { store, changes } = makeStore();
  assert.equal(store.noteFrame(LINK_ID, frame({ seq: 1, pending: [row({ requestId: 'a' })] })), true);
  assert.deepEqual(changes, [LINK_ID], 'the first frame is a change');

  // A keepalive with the SAME set (a higher seq, same ids) is silent.
  assert.equal(store.noteFrame(LINK_ID, frame({ seq: 2, pending: [row({ requestId: 'a' })] })), true);
  assert.deepEqual(changes, [LINK_ID], 'a keepalive with an unchanged set triggers no change signal');

  // A NEW id is a change.
  assert.equal(store.noteFrame(LINK_ID, frame({ seq: 3, pending: [row({ requestId: 'a' }), row({ requestId: 'b' })] })), true);
  assert.deepEqual(changes, [LINK_ID, LINK_ID], 'a new request id triggers exactly one change');

  // Removing an id is also a change; the ORDER of the same set is not.
  assert.equal(store.noteFrame(LINK_ID, frame({ seq: 4, pending: [row({ requestId: 'b' }), row({ requestId: 'a' })] })), true);
  assert.equal(changes.length, 2, 'reordering the same set is not a change');
  assert.equal(store.noteFrame(LINK_ID, frame({ seq: 5, pending: [row({ requestId: 'b' })] })), true);
  assert.equal(changes.length, 3, 'dropping an id is a change');
});

test('a rejected frame never fires a change signal', () => {
  const { store, changes } = makeStore();
  store.noteFrame(LINK_ID, frame({ seq: 9, machine: OTHER_ID }));      // wrong machine
  store.noteFrame(LINK_ID, frame({ seq: 9, pending: [{ requestId: '' }] })); // malformed row
  assert.deepEqual(changes, [], 'nothing was accepted, so nothing changed');
});

// =============================================================================================
// The flag
// =============================================================================================

test('CTM_PHONE_PAIRING_PUSH defaults ON and only "0" turns the lane off', () => {
  assert.equal(hub.pairingPushEnabled({}), true, 'default ON');
  assert.equal(hub.pairingPushEnabled({ CTM_PHONE_PAIRING_PUSH: '1' }), true);
  assert.equal(hub.pairingPushEnabled({ CTM_PHONE_PAIRING_PUSH: '0' }), false);
});

test('the lane off means an arriving frame is consumed and ignored', () => {
  const changes = [];
  const store = hub.createPairingHubStore({ now: () => T0, enabled: () => false, onChanged: (id) => changes.push(id) });
  assert.equal(store.noteFrame(LINK_ID, frame()), false, 'off: nothing is stored');
  assert.equal(store.freshAnswer(LINK_ID), null, 'off: no fresh answer, so the plan pulls');
  assert.deepEqual(changes, [], 'off: no poke');
});

// =============================================================================================
// the change signal is the browser poke
// =============================================================================================

test('a store change pokes the browser broadcast once; nothing wired is silent', () => {
  const frames = [];
  hub.setBrowserBroadcast((f) => frames.push(f));
  const singleton = hub.getPairingHubStore();
  assert.equal(singleton.noteFrame(LINK_ID, frame({ seq: 1, pending: [row({ requestId: 'a' })] })), true);
  assert.deepEqual(frames, [{ type: 'phone-access-changed', machine: LINK_ID }], 'one poke per fingerprint change');
  singleton.noteFrame(LINK_ID, frame({ seq: 2, pending: [row({ requestId: 'a' })] }));
  assert.equal(frames.length, 1, 'an unchanged keepalive pokes nobody');
  // With no broadcast wired, a change is a silent no-op (never a throw).
  hub.setBrowserBroadcast(null);
  assert.equal(singleton.noteFrame(LINK_ID, frame({ seq: 3, pending: [row({ requestId: 'b' })] })), true);
  assert.equal(frames.length, 1, 'no broadcast wired: the change is stored, nobody is poked');
});

// =============================================================================================
// the validator is the pull's own
// =============================================================================================

test('the default validator is lib/phone-access-pending-shape.js\'s own projection (push/pull parity)', () => {
  // The SAME reader lib/phone-access-peer.js's pull path re-exports. The same body
  // through that parser and through the store must agree on facts + rows.
  const body = { ...FACTS, pending: [row()] };
  const parsed = parsePendingAnswer(body, {});
  assert.equal(parsed.malformedField, null);
  const { store } = makeStore();
  store.noteFrame(LINK_ID, frame());
  const fresh = store.freshAnswer(LINK_ID);
  assert.deepEqual(fresh.facts, parsed.facts, 'the push facts are the pull parser’s facts');
  assert.deepEqual(fresh.pending, parsed.pending, 'and so are the rows — one projection, not two');
});
