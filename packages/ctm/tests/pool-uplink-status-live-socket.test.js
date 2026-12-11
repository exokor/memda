'use strict';

// tests/pool-uplink-status-live-socket.test.js — the live-socket check:
// the uplink status must name the LIVE socket.
//
// The failure this guards: GET /api/machine-self could read state "linked" via a stale LAN
// origin while no socket to that address existed — the link actually ran over the relay. A
// coordinator restart closed and reopened the socket and the row did not move at all.
//
//   The plan is [lan, relay]; lan fails and the relay connects ⇒ via is the relay origin and
//         kinds names `relay`;
//   A reconnect that moves the socket lan → relay ⇒ via moves with it;
//   A CLOSED socket never reads linked;
//   `since` moves on every connect the dialer reports; a peer restart that closes the socket
//         produces a non-linked state until the new socket opens;
//   A refused announce retries on the next tick and an accepted announce clears `announce_refused`.
//
// Tier: unit, hermetic — the status projections are pure functions over injected objects and the uplink
// dialer is a fake. Nothing binds a port, spawns a process or writes inside the tree.
// Generic names only.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { outboundLinkStatus } = require('../lib/pool-uplink-boot');
const { createPoolUplink } = require('../lib/pool-uplink');

const COORD = 'coord-a';
const SELF = 'member-b';
const LAN = 'https://lan.example:3656';
const RELAY = 'https://relay.example';

/** The one `kind:'uplink'` row a status read projects. */
function uplinkRow(status) {
  const out = outboundLinkStatus({ inForce: true, uplink: { status: () => status }, mesh: null });
  return out.links.find((link) => link.kind === 'uplink') || null;
}

/** A status object in the shape lib/pool-uplink.js `status()` produces. */
function makeStatus({ dialer = [], since = 100, lastError = '' } = {}) {
  return {
    armed: true,
    state: 'dialing',
    coordinatorId: COORD,
    candidateKinds: ['lan', 'relay'],
    urls: [LAN, RELAY],
    dialer,
    since,
    lastError,
  };
}

const connected = (url, since, remote = '203.0.113.9:443') => ({ grantId: 'g', state: 'connected', url, remote, since, lastError: null, lastErrorCode: null });

// ── the connected origin names via and kinds ───────────────────────────────────────────────────────

test('lan fails, the relay connects ⇒ via is the relay origin and kinds names relay', () => {
  const row = uplinkRow(makeStatus({ dialer: [connected(`${RELAY}/api/reach/attach`, 111)] }));
  assert.equal(row.state, 'linked');
  assert.equal(row.via, 'https://relay.example', 'the ORIGIN the socket connected through');
  assert.deepEqual(row.kinds, ['relay'], 'the CONNECTED url\'s kind, not the plan head (lan)');
  assert.equal(row.remote, '203.0.113.9:443', 'the real peer address');
  assert.equal(row.since, 111, 'the connected socket\'s own connect time');
});

test('a socket connected on the LAN names lan (the plan head is not assumed)', () => {
  const row = uplinkRow(makeStatus({ dialer: [connected(`${LAN}/api/reach/attach`, 7)] }));
  assert.equal(row.via, 'https://lan.example:3656');
  assert.deepEqual(row.kinds, ['lan']);
});

// ── a reconnect moves via; a restart moves since ──────────────────────────────────────────────────

test('a reconnect that moves the socket lan → relay moves via with it', () => {
  const onLan = uplinkRow(makeStatus({ dialer: [connected(`${LAN}/api/reach/attach`, 100)] }));
  assert.equal(onLan.via, 'https://lan.example:3656');
  const onRelay = uplinkRow(makeStatus({ dialer: [connected(`${RELAY}/api/reach/attach`, 200)] }));
  assert.equal(onRelay.via, 'https://relay.example');
});

test('a peer restart closes the socket ⇒ non-linked until the new socket opens, and `since` moves', () => {
  // (a) linked on the relay.
  const before = uplinkRow(makeStatus({ dialer: [connected(`${RELAY}/api/reach/attach`, 1_000)] }));
  assert.equal(before.state, 'linked');
  assert.equal(before.since, 1_000);

  // (b) the peer restarts: the socket closes. The dialer reports no connected row.
  const during = uplinkRow(makeStatus({
    dialer: [{ grantId: 'g', state: 'backoff', url: `${RELAY}/api/reach/attach`, remote: '', since: 1_000, lastError: 'ws_error:ECONNRESET', lastErrorCode: 'ECONNRESET' }],
  }));
  assert.notEqual(during.state, 'linked', 'a closed socket never reads linked');
  assert.equal(during.via, '', 'and names no live origin');

  // (c) the new socket opens on a FRESH `since`.
  const after = uplinkRow(makeStatus({ dialer: [connected(`${RELAY}/api/reach/attach`, 1_500)] }));
  assert.equal(after.state, 'linked');
  assert.equal(after.since, 1_500, 'the new socket\'s connect time — a reconnect moves `since`');
  assert.ok(after.since > before.since, 'and it moves FORWARD');
});

// ── a closed socket never reads linked ─────────────────────────────────────────────────────────────

test('a closed socket never reads linked', () => {
  for (const state of ['backoff', 'connecting', 'closed', 'waiting']) {
    const row = uplinkRow(makeStatus({ dialer: [{ grantId: 'g', state, url: `${RELAY}/api/reach/attach`, since: 5, lastError: null, lastErrorCode: null }] }));
    assert.notEqual(row.state, 'linked', `${state} is not a link`);
    assert.equal(row.via, '', `${state} names no live origin`);
  }
  // No rows at all: also not linked.
  assert.notEqual(uplinkRow(makeStatus({ dialer: [] })).state, 'linked');
});

// ── a refused announce retries and clears ──────────────────────────────────────────────────────────

/** A dialer that refuses the FIRST announce and accepts the second (the retry tick's). */
function announceDialer() {
  let startCalls = 0;
  let announce = { announced: '', lastError: 'announce_refused', lastAnnounce: { status: 401, at: 1 } };
  return {
    startCalls: () => startCalls,
    start: () => {
      startCalls += 1;
      if (startCalls >= 2) announce = { announced: SELF, lastError: '', lastAnnounce: { status: 200, at: 2 } };
    },
    stop: () => {},
    isLive: () => true,
    status: () => [{ grantId: 'g', state: 'connecting', url: LAN, remote: '', since: 1, lastError: null, lastErrorCode: null }],
    announceStatus: () => ({ ...announce }),
  };
}

test('a refused announce retries on the next tick and an accepted announce clears it', () => {
  const dialer = announceDialer();
  const uplink = createPoolUplink({
    enabled: true,
    outboundOnly: () => true,
    assignment: () => ({ coordinatorId: COORD, selfId: SELF, urls: [LAN] }),
    probeReader: () => null,
    lanReader: () => false,
    dialer,
    logger: null,
    now: () => 1_000,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
  });

  uplink.start(); // tick 1 dials → the announce is refused
  assert.equal(dialer.startCalls(), 1, 'the first dial announced once');
  assert.equal(uplink.status().lastError, 'announce_refused', 'the refusal is visible on the status');
  assert.equal(uplink.status().announced, '', 'and the memo is still empty');

  uplink.tick(); // tick 2 retries the announce on the same standing loop
  assert.equal(dialer.startCalls(), 2, 'the refused announce was retried on the next tick');
  assert.equal(uplink.status().lastError, '', 'an accepted announce clears announce_refused');
  assert.equal(uplink.status().announced, SELF, 'and the memo now names the accepted row');

  uplink.tick(); // tick 3: accepted ⇒ no further announce churn
  assert.equal(dialer.startCalls(), 2, 'no repeat once accepted');
  uplink.stop();
});
