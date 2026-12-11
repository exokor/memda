'use strict';
// @test-inputs: ../lib/remote-machine-link.js ../lib/remote-machine-link/

//
// Two halves, one contract:
//   * the predicate the box's outbound choke point asks (unit level);
//   * the CONSISTENCY test: lib/peer-link-frame-policy.js's set is exactly the session-less
//     frame vocabulary the hub's relay routes. The REAL handler is driven through the same injected
//     harness tests/remote-machine-link.test.js uses (tests/helpers/remote-machine-link-fixtures.js:
//     a fake box socket, an injected timer harness and a log that records), so the two sides cannot
//     drift -- a type added or removed on either side fails here.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { PEER_SESSIONLESS_CONSUMED, peerLinkDropsFrame } = require('../lib/peer-link-frame-policy');
const link = require('../lib/remote-machine-link');
// The phone-pairing push's ROUTING tests live here (moved out of
// tests/phone-pairing-hub.test.js), because this file already carries lib/remote-machine-link.js — whose
// `route()` is exactly lib/remote-machine-link-sinks.js — so the store is proved against the REAL sink
// path without adding an edge to a light test file (tools/test-reach-lint.js hubFilesOver25Pct).
const sinks = require('../lib/remote-machine-link-sinks');
const hub = require('../lib/phone-pairing-hub');
const { FakeBoxSocket, makeDeps, readyLink } = require('./helpers/remote-machine-link-fixtures');
const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice');
const { projectDirs } = require('../../../tools/lib-repo-layout');

// The layout, never a spelling of it (tools/layout-literal-lint.js): the project directory comes from
// the one layout table -- the tools checkout's spelling here, `packages/ctm` in the OSS export.
const CTM_DIR = projectDirs(path.resolve(__dirname, '..', '..', '..')).ctm;

const hubSource = readLogicalSource(path.join(CTM_DIR, 'lib', 'remote-machine-link.js'));
// Two of the routed session-less types
// (`review-projects-updated`, `owner-asks`) moved out of `_onUpstreamFrame` into this sink module to
// keep the link under its 1,500-line cap. The drift alarm below reads BOTH sources, so the contract
// is still "the set equals every type the hub actually routes session-lessly", wherever it lives.
const sinkSource = readLogicalSource(path.join(CTM_DIR, 'lib', 'remote-machine-link-sinks.js'));

// ---------------------------------------------------------------------------------------------
// The predicate (box side)
// ---------------------------------------------------------------------------------------------

test('the set is exactly the eleven session-less types the hub routes, frozen (phone-pairing added)', () => {
  assert.ok(Object.isFrozen(PEER_SESSIONLESS_CONSUMED), 'the set is frozen');
  assert.deepEqual([...PEER_SESSIONLESS_CONSUMED], [
    'hello', 'sessions', 'sessions-delta', 'server-restarting', 'review-projects-updated', 'owner-asks', 'owner-presence',
    'phone-pairing', 'terminal-protocol-incompatible', 'auth-error', 'hub-bridge-request',
  ]);
});

test('a session-less phone-pairing frame is consumed, never dropped by the box outbound choke point', () => {
  // The holder pushes its pairing snapshot up
  // every control socket; without this entry `_wsSend` reports it unrouted and the push dies silently.
  assert.equal(peerLinkDropsFrame('control', 'phone-pairing', ''), false, 'a control socket carries it');
  assert.equal(peerLinkDropsFrame('viewer', 'phone-pairing', ''), false, 'the set is peer-link-wide');
  // A phone-pairing frame names no session, so the diet's whole case applies (the entry is the exemption).
  assert.equal(peerLinkDropsFrame('control', 'phone-pairing', 'session-1'), false);
});

test('a peer link drops a session-less frame whose type is outside the set', () => {
  for (const type of ['session-activity', 'files-changed', 'anything-else']) {
    assert.equal(peerLinkDropsFrame('control', type, ''), true, `control + ${type}`);
    assert.equal(peerLinkDropsFrame('viewer', type, ''), true, `viewer + ${type}`);
  }
});

test('the two exemptions -- a session-named frame, and a type the hub consumes', () => {
  for (const sessionId of ['session-1', 'a', ' ']) {
    // Any non-empty sessionId is a frame the hub relays; `_wsSend` derives a string, never null.
    assert.equal(peerLinkDropsFrame('control', 'session-activity', sessionId), false, 'names a session');
  }
  for (const type of PEER_SESSIONLESS_CONSUMED) {
    assert.equal(peerLinkDropsFrame('control', type, ''), false, type);
  }
  // An empty session id names no session: that is the diet's whole case.
  for (const sessionId of ['', undefined, null]) {
    assert.equal(peerLinkDropsFrame('control', 'session-activity', sessionId), true, `empty session id: ${String(sessionId)}`);
  }
});

test('no peer link means no diet -- a browser socket is never touched', () => {
  for (const peerLink of [undefined, null, '', false]) {
    assert.equal(peerLinkDropsFrame(peerLink, 'session-activity', ''), false, String(peerLink));
  }
  // A channel with no type at all still names no session, so a peer link drops it.
  assert.equal(peerLinkDropsFrame('control', undefined, ''), true);
});

// ---------------------------------------------------------------------------------------------
// Consistency with the hub's real frame handler
// ---------------------------------------------------------------------------------------------

/** Drive ONE upstream frame through a freshly opened, handshaken link; collect the warn lines. */
function driveUpstreamFrame(frame) {
  link._resetForTests();
  FakeBoxSocket.reset();
  const warnings = [];
  const harness = makeDeps({ log: { warn: (message) => warnings.push(String(message)) } });
  const opened = readyLink(harness);
  opened.socket.frame(frame);
  const unrouted = opened.link._unroutedTypes ? [...opened.link._unroutedTypes] : [];
  link._resetForTests();
  return { warnings, unrouted };
}

test('every type in the box\'s set is routed by the hub (never reported unrouted)', () => {
  for (const type of PEER_SESSIONLESS_CONSUMED) {
    const { warnings, unrouted } = driveUpstreamFrame({ type });
    assert.equal(unrouted.includes(type), false,
      `the hub reports ${type} as unrouted, so the peer diet must not exempt it`);
    assert.equal(warnings.some((line) => line.includes(`dropped upstream frame type=${type}`)), false,
      `${type} must not be logged as a dropped upstream frame`);
  }
});

test('a session-less type OUTSIDE the set is reported unrouted (the diet is needed)', () => {
  const { warnings, unrouted } = driveUpstreamFrame({ type: 'session-activity' });
  assert.deepEqual(unrouted, ['session-activity'], 'the hub drops it');
  assert.equal(warnings.filter((line) => line.includes('dropped upstream frame type=session-activity')).length, 1,
    'once per (link, type)');
  // The other type is dropped the same way, and the box drops both.
  for (const type of ['files-changed']) {
    assert.deepEqual(driveUpstreamFrame({ type }).unrouted, [type]);
    assert.equal(peerLinkDropsFrame('control', type, ''), true);
  }
  // The third such type is routed now (the box sends it slim), so the hub never reports
  // it unrouted and the peer diet no longer drops it.
  assert.deepEqual(driveUpstreamFrame({ type: 'review-projects-updated' }).unrouted, []);
  assert.equal(peerLinkDropsFrame('control', 'review-projects-updated', ''), false);
});

test('a session-named frame of the same type is relayed, not reported unrouted', () => {
  for (const frame of [
    { type: 'session-activity', id: 'session-1' },
    { type: 'session-activity', sessionId: 'session-1' },
    { type: 'conversation-updated', ctmSessionId: 'session-1' },
  ]) {
    const { warnings, unrouted } = driveUpstreamFrame(frame);
    assert.deepEqual(unrouted, [], `${JSON.stringify(frame)} names a session, so the hub routes it`);
    assert.equal(warnings.some((line) => line.includes('dropped upstream frame')), false);
  }
});

test('the set is exactly the hub handler\'s own session-less type vocabulary', () => {
  // The handler's `frame.type === '...'` branches, read from its source. This is the drift alarm
  // for the OTHER direction: a type the hub starts routing without the box's set learning about it
  // (and vice versa) fails here even though the behavioural drive above would still pass.
  const handler = extractFunctionSource(hubSource, '_onUpstreamFrame', { kind: 'function' }).text;
  assert.ok(handler.includes('_reportUnroutedOnce'), 'the handler source was located');
  const routed = new Set([...handler.matchAll(/frame\.type === '([^']+)'/g)].map((match) => match[1]));
  // The two branches that moved into `lib/remote-machine-link-sinks.js route()` are part of the
  // same vocabulary -- union both sources before comparing, so a type added to either one alone fails.
  const sinkHandler = extractFunctionSource(sinkSource, 'route', { kind: 'function' }).text;
  for (const match of sinkHandler.matchAll(/frame\.type === '([^']+)'/g)) routed.add(match[1]);
  // The handler's `input-dropped` branch is a box's verdict for ONE held
  // keystroke -- it always names its session (`frame.id`) and is matched only with `frame.relayInput`,
  // so it is session-scoped and peerLinkDropsFrame never consults the session-less set for it.
  for (const sessionScoped of ['input-dropped']) {
    assert.ok(handler.includes(`frame.type === '${sessionScoped}' && frame.relayInput`),
      `${sessionScoped} is still the session-scoped relayInput branch`);
    routed.delete(sessionScoped);
  }
  assert.deepEqual([...routed].sort(), [...PEER_SESSIONLESS_CONSUMED].sort(),
    'the link handler + its sink module route exactly the types lib/peer-link-frame-policy.js names');
});

// ---------------------------------------------------------------------------------------------
// The phone-pairing push reaches the hub store through the
// REAL sink path (moved here from tests/phone-pairing-hub.test.js so the store's own test file stays
// a light reader; see the require block at the top). `route()`/`noteLinkDown()` are the exact path
// lib/remote-machine-link.js takes — every routing assertion below is unchanged.
// ---------------------------------------------------------------------------------------------

const LINK_ID = 'ctm-box-a';
const OTHER_ID = 'ctm-laptop-a';
const T0 = 1_760_000_000_000;
// A default expiry far past ANY real clock, so the routing tests (which drive the process singleton on
// the real `Date.now()`) keep the default row live.
const LIVE_UNTIL = 9_000_000_000_000;

const PAIRING_FACTS = Object.freeze({
  instanceId: LINK_ID, name: 'Box A', publicUrls: ['https://box-a.relay.example.test'], pairable: true,
});

/** One public plan row (the `pendingFromRequests` output shape the holder already sends). */
function pairingRow(overrides = {}) {
  return {
    requestId: 'pair_box_a_1', code: '123456', label: 'Phone', createdAt: T0 - 1000,
    expiresAt: LIVE_UNTIL, instanceId: LINK_ID, machineName: 'Box A',
    origin: 'https://phone.example.sh', deviceHint: 'iPhone', isAnchor: false, ...overrides,
  };
}

/** One `phone-pairing` frame exactly as lib/phone-pairing-push.js shapes it. */
function pairingFrame(overrides = {}) {
  return {
    type: 'phone-pairing', machine: LINK_ID, machineName: 'Box A',
    bootId: 'boot-1', seq: 1, at: T0,
    facts: { ...PAIRING_FACTS }, pending: [pairingRow()], truncated: false, ...overrides,
  };
}

// The moved tests touch two process singletons (the hub store and the sink's own link map); reset both
// so a later test file cannot see a stale row or a stale link-down. Scoped to this describe so the
// frame-policy tests above are untouched.
test.afterEach(() => {
  hub._resetForTests();
  sinks._resetForTests();
});

test("routing: 'phone-pairing' is in the peer diet's session-less set, so the box never drops it", () => {
  assert.equal(PEER_SESSIONLESS_CONSUMED.has('phone-pairing'), true);
});

test('routing: route() with a phone-pairing frame reaches the hub store, keyed by the link id', () => {
  const linkRow = { kind: 'control', machineInstanceId: LINK_ID };
  assert.equal(sinks.route(linkRow, pairingFrame({ seq: 4 })), true, 'the sink consumes the frame');
  const fresh = hub.getPairingHubStore().freshAnswer(LINK_ID);
  assert.ok(fresh, 'the store received it through route()');
  assert.equal(fresh.seq, 4);
  assert.deepEqual(fresh.pending.map((r) => r.requestId), ['pair_box_a_1']);
});

test('routing: a frame whose machine differs from the link id is dropped by the store', () => {
  sinks.route({ kind: 'control', machineInstanceId: LINK_ID }, pairingFrame({ machine: OTHER_ID }));
  assert.equal(hub.getPairingHubStore().freshAnswer(LINK_ID), null);
  assert.equal(hub.getPairingHubStore().freshAnswer(OTHER_ID), null, 'and nothing landed under the claimed id');
});

test('routing: noteLinkDown(control) clears freshness; a viewer link does not', () => {
  const linkRow = { kind: 'control', machineInstanceId: LINK_ID };
  sinks.route(linkRow, pairingFrame({ seq: 1 }));
  assert.ok(hub.getPairingHubStore().freshAnswer(LINK_ID));
  // A viewer leg closing is per hub socket with the control link still up — it must NOT mark stale.
  sinks.noteLinkDown({ kind: 'viewer', machineInstanceId: LINK_ID });
  assert.ok(hub.getPairingHubStore().freshAnswer(LINK_ID), 'a viewer link-down leaves the push fresh');
  sinks.noteLinkDown(linkRow);
  assert.equal(hub.getPairingHubStore().freshAnswer(LINK_ID), null, 'the control link-down clears it');
});
