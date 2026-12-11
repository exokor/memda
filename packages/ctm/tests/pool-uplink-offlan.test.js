'use strict';

// @test-inputs: ../lib/member-dial-candidates.js ../lib/pool-uplink.js ../lib/reach-dialer.js

// The outbound-only pool member mode: an
// outbound-only member M dials its coordinator C from OUTSIDE the LAN. C's row on M carries a PINNED
// LAN fingerprint (from the LAN join) AND C's relay origin; the LAN pin is dead off the home LAN, so
// the uplink's dial list must still name C's relay origin / alias.
//
// Two facts, two layers:
//
//   The dial list. `applicationDialCandidates` drops the relay/alias candidates for a PINNED row,
//         so an off-LAN member's pinned coordinator row would name ONLY the dead LAN url. The
//         `keepRelayWhenPinned` option (passed by the pool uplink's `_poolPlan`) keeps them, while the
//         default stays byte-for-byte unchanged (the peer lane is unchanged).
//   The WALK. `lib/reach-dialer.js` walks the roster url-by-url: a black-holed candidate costs
//         its bounded `handshakeTimeout` (REACH_DIAL_HANDSHAKE_MS), then the loop backs off and dials
//         the NEXT url — so a dead LAN candidate cannot hold the cycle.
//
// Tier: unit. The injected clock owns every timer and the injected WebSocket records every dial, so no
// port is bound and nothing is waited on.

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const dial = require('../lib/member-dial-candidates');
const { createPoolUplink } = require('../lib/pool-uplink');
const {
  createReachDialer,
  REACH_DIAL_HANDSHAKE_MS,
  BACKOFF_MIN_MS,
} = require('../lib/reach-dialer');

// A pinned LAN listener address. `classifyDialUrl` marks a candidate `lan` by membership in
// `row.lanTls.urls` (never by an RFC1918 test), so a TEST-NET-1 address keeps the fixture
// documentation-clean without changing the classification under test.
const LAN_URL = 'https://192.0.2.50:3656';
const DEAD_LAN = 'https://192.0.2.1:3466';       // TEST-NET-1: black-holed, SYN never answered
const DEAD_REFUSED = 'https://192.0.2.1:3467';   // a second dead candidate (refused/black-holed)
const RELAY_URL = 'https://c.r.example.test';    // the coordinator's relay origin (the off-LAN candidate)
const ALIAS_URL = 'https://mac.r.example.test';  // the coordinator alias anchor
const FINGERPRINT = 'a'.repeat(64);

// The pinned coordinator row M stores after a LAN join: a LAN pin AND the relay origin.
const pinnedCoordinatorRow = (overrides = {}) => ({
  instanceId: 'ctm-coordinator-3456',
  url: LAN_URL,
  urls: [LAN_URL, DEAD_LAN, DEAD_REFUSED, RELAY_URL],
  lanTls: { fingerprint: FINGERPRINT, urls: [LAN_URL] },
  peer: { memberKey: 'k', relayOrigins: [RELAY_URL] },
  ...overrides,
});

// =============================================================================================
// The option: the pin must not hide the off-LAN candidate, and the default must stay unchanged
// =============================================================================================

test('a pinned coordinator row keeps its relay + alias only with keepRelayWhenPinned', () => {
  const row = pinnedCoordinatorRow();

  // The un-fixed plan call (today): the pin drops the relay/alias, leaving the dead LAN urls first.
  const before = dial.applicationDialCandidates(row, { aliasOrigin: ALIAS_URL, bootstrap: true });
  assert.deepEqual(before, [
    { kind: 'lan', url: LAN_URL },
    { kind: 'other', url: DEAD_LAN },
    { kind: 'other', url: DEAD_REFUSED },
  ], 'a pinned row dials its own addresses only — the relay origin and the alias are dropped');
  assert.equal(before.some((c) => c.url === RELAY_URL || c.url === ALIAS_URL), false,
    'the off-LAN candidates are gone: the pin hides the only address that works off the LAN');

  // The fixed plan call: the relay origin and the alias survive the pin, dialled after the dead urls.
  const after = dial.applicationDialCandidates(row, { aliasOrigin: ALIAS_URL, bootstrap: true, keepRelayWhenPinned: true });
  assert.deepEqual(after.map((c) => c.kind), ['lan', 'other', 'other', 'relay', 'alias'],
    'the relay origin and the alias are dialled after the row addresses');
  assert.equal(after.some((c) => c.url === RELAY_URL), true, 'the relay origin is a dial candidate');
  assert.equal(after.some((c) => c.url === ALIAS_URL), true, 'the coordinator alias is a dial candidate');
  assert.deepEqual(dial.applicationDialUrlsOf(row, { aliasOrigin: ALIAS_URL, bootstrap: true, keepRelayWhenPinned: true }),
    after.map((c) => c.url), 'applicationDialUrlsOf threads the same option');
});

test('the default is unchanged — the peer lane (pinned, no option) still drops the relay', () => {
  const row = pinnedCoordinatorRow();
  // With no option ⇒ exactly the pinned LAN url and the row urls, nothing else.
  assert.deepEqual(dial.applicationDialCandidates(row, { aliasOrigin: ALIAS_URL }), [
    { kind: 'lan', url: LAN_URL },
    { kind: 'other', url: DEAD_LAN },
    { kind: 'other', url: DEAD_REFUSED },
  ], 'a plain application dial (bootstrap:false) is untouched by the new option');
  // and the option is inert without `bootstrap:true` (a bearer-only route never dials a relay).
  assert.equal(
    dial.applicationDialCandidates(row, { aliasOrigin: ALIAS_URL, keepRelayWhenPinned: true })
      .some((c) => c.kind === 'relay' || c.kind === 'alias'),
    false,
    'keepRelayWhenPinned relaxes the PIN gate only; bootstrap:false still refuses every relay ingress',
  );
});

// =============================================================================================
// The walk: a black-holed candidate falls through to the next, in order
// =============================================================================================

/** A timer queue the test drives by hand; `now` moves only when a timer fires. */
function makeClock(start = 1_000_000) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) {
      seq += 1;
      timers.set(seq, { at: now + Math.max(0, Number(ms) || 0), seq, fn });
      return seq;
    },
    clearTimeout(id) { timers.delete(id); },
    pending: () => timers.size,
    fireNext() {
      let best = null;
      for (const [id, t] of timers) {
        if (!best || t.at < best.t.at || (t.at === best.t.at && t.seq < best.t.seq)) best = { id, t };
      }
      if (!best) return false;
      timers.delete(best.id);
      now = best.t.at;
      best.t.fn();
      return true;
    },
  };
}

/** The `ws` shape lib/reach-dialer.js uses; records each dial's url + handshake deadline. */
class FakeWebSocket {
  static instances = [];
  static reset() { FakeWebSocket.instances = []; }
  static get last() { return FakeWebSocket.instances[FakeWebSocket.instances.length - 1]; }
  constructor(url, options) {
    this.url = url;
    this.options = options;
    this._handlers = new Map();
    FakeWebSocket.instances.push(this);
  }
  on(event, fn) { const list = this._handlers.get(event) || []; list.push(fn); this._handlers.set(event, list); return this; }
  emit(event, ...args) { for (const fn of [...(this._handlers.get(event) || [])]) fn(...args); return this; }
  ping() {}
  close() {}
  terminate() { this.emit('close', 1006, ''); }
  /** The handshake deadline fires: `ws` emits 'error' then 'close' 1006, never 'open'. */
  handshakeTimeout() {
    this.emit('error', Object.assign(new Error('Opening handshake has timed out'), { code: 'ETIMEDOUT' }));
    this.emit('close', 1006, '');
  }
}

function makeDialer(record, clock) {
  const grants = {
    get: () => record,
    list: () => [record],
    markOrphaned() {},
    flush: () => Promise.resolve(),
  };
  return createReachDialer({
    grants,
    WebSocketImpl: FakeWebSocket,
    createWebSocketStream: () => ({ on() {}, pipe() {}, destroy() {} }),
    serveLink: () => ({ close() {} }),
    now: () => clock.now(),
    setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeout: (id) => clock.clearTimeout(id),
    random: () => 0.5,
    // Pin the per-candidate bound so the assertion does not depend on the link-quality flag's state.
    handshakeTimeoutMs: REACH_DIAL_HANDSHAKE_MS,
  });
}

beforeEach(() => { FakeWebSocket.reset(); });

test('a black-holed candidate costs one bounded handshake, then the walk dials the next url', () => {
  const clock = makeClock();
  const record = {
    grantId: 'offlan-1',
    attachToken: 'dummy-attach-token-offlan-abc', // arbitrary: the test double never checks it
    revokedAt: null,
    orphanedAt: null,
    expiresAt: null,
    urls: [DEAD_LAN, DEAD_REFUSED, RELAY_URL],
  };
  const dialer = makeDialer(record, clock);

  assert.equal(dialer.kick(record.grantId), true, 'the loop starts');
  assert.equal(FakeWebSocket.instances.length, 1, 'exactly one dial so far');
  assert.equal(FakeWebSocket.last.url, `wss://192.0.2.1:3466/api/reach/attach`, 'the first candidate is dialled');
  assert.equal(FakeWebSocket.last.options.handshakeTimeout, REACH_DIAL_HANDSHAKE_MS,
    'the per-candidate connect bound is the dialer constant');

  // The first candidate black-holes: its handshake deadline fires (error + close, no open).
  FakeWebSocket.last.handshakeTimeout();
  const afterFirst = dialer.status()[0];
  assert.equal(afterFirst.state, 'backoff', 'a dead candidate leaves connecting for backoff');
  assert.equal(afterFirst.lastError, 'ws_error:ETIMEDOUT', 'the handshake failure is named');

  clock.fireNext(); // the backoff elapses -> the second candidate
  assert.equal(FakeWebSocket.instances.length, 2, 'the walk dialled again');
  assert.equal(FakeWebSocket.last.url, `wss://192.0.2.1:3467/api/reach/attach`, 'the NEXT candidate, in order');
  assert.equal(FakeWebSocket.last.options.handshakeTimeout, REACH_DIAL_HANDSHAKE_MS, 'the deadline rides every attempt');

  // The second candidate also black-holes.
  FakeWebSocket.last.handshakeTimeout();
  clock.fireNext(); // the backoff elapses -> the relay origin
  assert.equal(FakeWebSocket.instances.length, 3, 'the walk reached the third candidate');
  assert.equal(FakeWebSocket.last.url, 'wss://c.r.example.test/api/reach/attach', 'the relay origin is dialled third');

  // The relay origin answers: the link comes up and no further dial happens for a ping interval.
  FakeWebSocket.last.emit('open');
  assert.equal(dialer.status()[0].state, 'connected', 'the black-holed LAN candidates did not cost the link');
  assert.equal(FakeWebSocket.instances.length, 3, 'no extra dial after the link is up');
});

test('the walk is bounded — each dead candidate spends at most its handshake + one backoff', () => {
  const clock = makeClock();
  const record = { grantId: 'offlan-2', attachToken: 'dummy-attach-token-offlan-def', revokedAt: null, orphanedAt: null, expiresAt: null, urls: [DEAD_LAN, RELAY_URL] };
  const dialer = makeDialer(record, clock);
  dialer.kick(record.grantId);
  const startAt = clock.now();
  FakeWebSocket.last.handshakeTimeout();  // dead candidate
  assert.equal(clock.pending(), 1, 'exactly ONE backoff timer is armed, never a busy retry');
  // The backoff is the dialer's own minimum (the walk is not gated on a full 60 s).
  clock.fireNext();
  const reachedRelayAt = clock.now();
  assert.equal(FakeWebSocket.last.url, 'wss://c.r.example.test/api/reach/attach');
  // A black-holed candidate cannot hold the cycle longer than the handshake bound + one backoff floor.
  assert.ok(reachedRelayAt - startAt <= REACH_DIAL_HANDSHAKE_MS + BACKOFF_MIN_MS,
    `one dead candidate is bounded (spent ${reachedRelayAt - startAt} ms)`);
});

// =============================================================================================
// The pool uplink dials the fixed candidate list (the plan's call shape)
// =============================================================================================

test('the uplink dials every candidate the fixed plan produces, the relay origin included', () => {
  const row = pinnedCoordinatorRow();
  const urls = dial.applicationDialUrlsOf(row, {
    aliasOrigin: ALIAS_URL, bootstrap: true, keepRelayWhenPinned: true,
  });
  const starts = [];
  const uplink = createPoolUplink({
    enabled: true,
    now: () => 0,
    setInterval: () => null,
    clearInterval: () => {},
    outboundOnly: () => true, // an outbound-only member dials on the first tick
    assignment: () => ({ coordinatorId: row.instanceId, selfId: 'ctm-member', urls }),
    dialer: { start: (plan) => { starts.push(plan); }, stop: () => {}, isLive: () => true, status: () => [] },
  });

  uplink.tick();
  assert.equal(starts.length, 1, 'the uplink started the dial loop once');
  assert.deepEqual(starts[0].urls, urls, 'the dial loop received the full candidate list');
  assert.equal(starts[0].urls.includes(RELAY_URL), true, 'the off-LAN relay origin is in the dialed list');
  assert.equal(starts[0].urls.includes(ALIAS_URL), true, 'and the coordinator alias');

  // The un-fixed plan list (no option) would NOT name the relay — the gap this option closes.
  const gap = dial.applicationDialUrlsOf(row, { aliasOrigin: ALIAS_URL, bootstrap: true });
  assert.equal(gap.includes(RELAY_URL), false, 'without the option a pinned row names no relay origin');
  assert.equal(gap.includes(ALIAS_URL), false, 'and no alias');
});
