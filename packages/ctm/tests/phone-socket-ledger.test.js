'use strict';
// @test-inputs: ../lib/phone-socket-ledger.js ../lib/ws/misc.js ../lib/plugin-ingress.js

//
// The phone's ring is untrusted input: every field is validated and clamped here, and an entry CTM
// cannot classify is counted as `other` rather than dropped, so a client that learns a new trigger
// shows up as `other` instead of vanishing. `transport` is never read from the frame — CTM derives
// it from the socket's own ingress provenance (relay mark → relay, managed-tunnel classification →
// tunnel, everything else → lan), which is the whole point of the field.
//
// Covers record/counts/recent, the clamps, the transport derivation against a fake relay-ingress
// socket, and the dispatcher routing `client-socket-report`.

const assert = require('node:assert/strict');
const test = require('node:test');

const ledger = require('../lib/phone-socket-ledger');
const RELAY_MARK = Symbol.for('ctm.ingress.plugin');

function entry(overrides = {}) {
  return {
    at: 1_794_170_000_000,
    code: 1006,
    reason: 'abnormal closure',
    trigger: 'socket_closed',
    openMs: 12_000,
    lastInboundAgoMs: 800,
    srttMs: 240,
    ...overrides,
  };
}

test('record() counts by trigger × transport and recent() returns the stored entries', () => {
  ledger.reset();
  const result = ledger.record([entry(), entry({ trigger: 'pong_dead', code: 1006 })], { clientId: 'phone-1', transport: 'relay' });
  assert.deepEqual(result, { recorded: 2, skipped: 0 });
  assert.deepEqual(ledger.counts(), { socket_closed: { relay: 1 }, pong_dead: { relay: 1 } });
  const recent = ledger.recent(20);
  assert.equal(recent.length, 2);
  assert.deepEqual(recent[0], {
    at: 1_794_170_000_000,
    code: 1006,
    reason: 'abnormal closure',
    trigger: 'socket_closed',
    openMs: 12_000,
    lastInboundAgoMs: 800,
    srttMs: 240,
    transport: 'relay',
    clientId: 'phone-1',
    receivedAt: recent[0].receivedAt,
  });
  assert.ok(Number.isFinite(recent[0].receivedAt) && recent[0].receivedAt > 0, 'receivedAt is stamped server-side');
});

test('counts accumulate per trigger × transport (same trigger on two transports)', () => {
  ledger.reset();
  ledger.record([entry({ trigger: 'hidden' })], { clientId: 'phone-1', transport: 'relay' });
  ledger.record([entry({ trigger: 'hidden' }), entry({ trigger: 'hidden' })], { clientId: 'phone-2', transport: 'tunnel' });
  ledger.record([entry({ trigger: 'hidden' })], { clientId: 'phone-3', transport: 'lan' });
  assert.deepEqual(ledger.counts(), { hidden: { relay: 1, tunnel: 2, lan: 1 } });
  assert.deepEqual(ledger.totals(), { reports: 3, entries: 4, retained: 4, capacity: 256 });
});

test('an unknown trigger is counted as `other`, a non-object entry is skipped, a non-array frame records nothing', () => {
  ledger.reset();
  const result = ledger.record([entry({ trigger: 'pong_timeout' }), entry({ trigger: 'restart_1012' }), null, 'nope'], { transport: 'lan' });
  assert.deepEqual(result, { recorded: 2, skipped: 2 });
  assert.deepEqual(ledger.counts(), { other: { lan: 1 }, restart_1012: { lan: 1 } });
  assert.deepEqual(ledger.record(undefined, { transport: 'lan' }), { recorded: 0, skipped: 0 });
  assert.deepEqual(ledger.record('nope', { transport: 'lan' }), { recorded: 0, skipped: 0 });
  assert.equal(ledger.totals().reports, 3, 'an empty frame is still a report');
  assert.equal(ledger.totals().entries, 2);
});

test('every field is clamped — close code, reason length, durations, timestamp', () => {
  ledger.reset();
  ledger.record([{
    at: -1,
    code: 99_999,
    reason: 'x'.repeat(500),
    trigger: 'pong_dead',
    openMs: -5,
    lastInboundAgoMs: 99 * 24 * 60 * 60 * 1000,
    srttMs: 'nonsense',
  }], { clientId: 'phone-1', transport: 'tunnel' });
  const [stored] = ledger.recent(1);
  assert.equal(stored.at, stored.receivedAt, 'a junk `at` falls back to the receive time');
  assert.equal(stored.code, 4999, 'the close code is capped at 4999');
  assert.equal(stored.reason.length, 200);
  assert.equal(stored.openMs, 0, 'a negative duration is 0');
  assert.equal(stored.lastInboundAgoMs, 30 * 24 * 60 * 60 * 1000, 'a 99-day duration is capped at 30 days');
  assert.equal(stored.srttMs, 0);
  const [negative] = ledger.record([entry({ code: -3, at: 0, reason: 7 })], { transport: 'lan' }) && ledger.recent(1);
  assert.equal(negative.code, 0);
  assert.equal(negative.reason, '', 'a non-string reason is empty');
  assert.ok(negative.at > 0, 'at: 0 is not a timestamp — the receive time is used');
});

test('the ring keeps the newest 256 entries and one frame contributes at most 256', () => {
  ledger.reset();
  const many = Array.from({ length: 300 }, (unused, index) => entry({ at: 1_000_000 + index, trigger: 'socket_closed' }));
  assert.deepEqual(ledger.record(many, { transport: 'relay' }), { recorded: 256, skipped: 44 });
  assert.equal(ledger.recent(1000).length, 256);
  assert.equal(ledger.recent(1)[0].at, 1_000_299, 'the LAST 256 entries are the ones kept');
  assert.equal(ledger.recent(1000)[0].at, 1_000_044, 'the frame\'s first 44 entries fell off the end');
  assert.deepEqual(ledger.totals(), { reports: 1, entries: 256, retained: 256, capacity: 256 });
  ledger.record([entry({ at: 2_000_000, trigger: 'hidden' })], { transport: 'tunnel' });
  assert.equal(ledger.recent(1000).length, 256, 'the ring never grows past its capacity');
  assert.equal(ledger.recent(1)[0].trigger, 'hidden');
  assert.deepEqual(ledger.counts(), { socket_closed: { relay: 256 }, hidden: { tunnel: 1 } }, 'counts are lifetime totals, not ring-resident ones');
});

test('recent() is bounded, ordered oldest→newest, and copies (a reader cannot mutate the ring)', () => {
  ledger.reset();
  ledger.record([entry({ at: 10_000 }), entry({ at: 20_000 }), entry({ at: 30_000 })], { transport: 'lan' });
  assert.equal(ledger.recent(0).length, 0);
  assert.deepEqual(ledger.recent(2).map((item) => item.at), [20_000, 30_000]);
  const copy = ledger.recent(1)[0];
  copy.trigger = 'hidden';
  assert.equal(ledger.recent(1)[0].trigger, 'socket_closed');
});

test('transport is derived from the socket, never from the frame', () => {
  const relaySocket = { clientId: 'phone-1', _socket: { [RELAY_MARK]: { pluginId: 'relay', listenerId: 'phone' } } };
  const relaySocketViaProperty = { socket: { [RELAY_MARK]: { pluginId: 'relay' } } };
  const rawRelaySocket = { [RELAY_MARK]: { pluginId: 'relay' } };
  const tunnelSocket = { clientId: 'phone-2', tunnelClass: { kind: 'tunnel', hostSeen: 'public', tunnelHost: 'x.devtunnels.ms' } };
  assert.equal(ledger.deriveTransport(relaySocket), 'relay');
  assert.equal(ledger.deriveTransport(relaySocketViaProperty), 'relay');
  assert.equal(ledger.deriveTransport(rawRelaySocket), 'relay');
  assert.equal(ledger.deriveTransport(tunnelSocket), 'tunnel');
  assert.equal(ledger.deriveTransport({ tunnelClass: { kind: 'forwarded' } }), 'lan');
  assert.equal(ledger.deriveTransport({ tunnelClass: { kind: 'local' } }), 'lan');
  assert.equal(ledger.deriveTransport({ [RELAY_MARK]: { pluginId: 'hub-bridge' } }), 'lan', 'another plugin ingress is not the relay');
  assert.equal(ledger.deriveTransport({}), 'lan');
  assert.equal(ledger.deriveTransport(null), 'lan');
  assert.equal(ledger.deriveTransport(undefined), 'lan');
  const hostile = {};
  Object.defineProperty(hostile, '_socket', { get() { throw new Error('boom'); } });
  assert.equal(ledger.deriveTransport(hostile), 'lan');

  ledger.reset();
  // A frame that CLAIMS relay while arriving over the LAN is recorded as lan.
  ledger.record([entry({ transport: 'relay' })], { clientId: 'phone-3', transport: ledger.deriveTransport({}) });
  assert.deepEqual(ledger.counts(), { socket_closed: { lan: 1 } });
});

test('a frame-level transport the server does not trust falls back to the socket derivation', () => {
  ledger.reset();
  assert.deepEqual(ledger.record([entry()], { transport: 'carrier-pigeon', source: { tunnelClass: { kind: 'tunnel' } } }),
    { recorded: 1, skipped: 0 });
  assert.deepEqual(ledger.counts(), { socket_closed: { tunnel: 1 } });
  ledger.record([entry()], { transport: 42 });
  assert.deepEqual(ledger.counts(), { socket_closed: { tunnel: 1, lan: 1 } });
});

test('the WS dispatcher routes client-socket-report beside ping, with the socket-derived transport', async () => {
  const misc = require('../lib/ws/misc');
  const { dispatchWs, listRegisteredWsTypes } = require('../lib/ws-router');
  misc.register();
  const registered = listRegisteredWsTypes().find((item) => item.type === 'client-socket-report');
  assert.deepEqual(registered, { group: 'misc', type: 'client-socket-report' });
  const pingIndex = listRegisteredWsTypes().findIndex((item) => item.type === 'ping');
  const reportIndex = listRegisteredWsTypes().findIndex((item) => item.type === 'client-socket-report');
  assert.equal(reportIndex, pingIndex + 1, 'a sibling handler in the same dispatcher group, next to ping');

  ledger.reset();
  const handled = await dispatchWs(
    { ws: { clientId: 'phone-1', _socket: { [RELAY_MARK]: { pluginId: 'relay' } } } },
    { type: 'client-socket-report', entries: [entry({ trigger: 'restart_1012', code: 1012, reason: 'CTM restart' })] },
  );
  assert.equal(handled, true);
  assert.deepEqual(ledger.counts(), { restart_1012: { relay: 1 } });
  assert.equal(ledger.recent(1)[0].clientId, 'phone-1');
});
