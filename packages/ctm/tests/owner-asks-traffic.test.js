'use strict';
// @test-inputs: ../lib/owner-asks.js ../lib/owner-asks-traffic.js ../lib/owner-asks-hub.js ../lib/api/owner-asks.js ../lib/relay-traffic-alert.js ../public/js/core/owner-asks-inbox.js ../public/js/core/owner-asks-cards.js ../public/js/core/owner-asks-inbox-style.js

// The `traffic` producer as the owner-asks lane sees it: the re-export the
// source wiring reads, and the WHOLE path from a box raising the ask to the coordinator's hub listing it.
//
// An ask raised on box A is listed by the owner-asks hub on the coordinator. The box's outbox
// frames the ask on its control socket; the coordinator's hub stores that frame and `merged()` names it.
//
// HERMETIC: a fake clock and fake sockets, an in-memory dismissal store, the REAL hub store. No server,
// no port, no real filesystem, no wall clock. Synthetic names only (`box-a`, `ctm-peer-a`).

const test = require('node:test');
const assert = require('node:assert/strict');

const ownerAsks = require('../lib/owner-asks');
const { trafficAsks } = require('../lib/owner-asks-traffic');
const { createOwnerAskHub } = require('../lib/owner-asks-hub');
const { PEER_CONTROL_SCOPE } = require('../lib/auth-rules');

const GIB = 2 ** 30;

// --- the fake clock and sockets the outbox drives directly (the lib/owner-asks-outbox.test.js idiom) ---

function makeTimers() {
  let nowMs = 1000;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => nowMs,
    setTimeout: (fn, ms) => { const id = nextId++; timers.set(id, { id, fn, at: nowMs + Number(ms || 0), interval: 0 }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    setInterval: (fn, ms) => { const id = nextId++; timers.set(id, { id, fn, at: nowMs + Number(ms || 0), interval: Math.max(1, Number(ms || 0)) }); return id; },
    clearInterval: (id) => { timers.delete(id); },
    advance(ms) {
      const target = nowMs + ms;
      for (let guard = 0; guard < 10000; guard += 1) {
        let earliest = null;
        for (const timer of timers.values()) if (!earliest || timer.at < earliest.at) earliest = timer;
        if (!earliest || earliest.at > target) break;
        nowMs = earliest.at;
        if (earliest.interval) earliest.at = nowMs + earliest.interval;
        else timers.delete(earliest.id);
        earliest.fn();
      }
      nowMs = target;
    },
  };
}

/** A socket as server/init/08.js leaves one: the advisory peer link, then the resolved principal. */
function controlSocket() {
  return { peerLink: 'control', readyState: 1, auth: { authenticated: true, isLoopback: false, scopes: new Set(['sync', PEER_CONTROL_SCOPE]), source: 'machine-pool' }, sent: [] };
}

const RISE = {
  kind: 'rise', rule: 'absolute', fingerprint: 'rise|box-replica|ctm-peer-a|2026-12-08T14',
  bytesPerHour: 3 * GIB, threshold: GIB, top: [{ feature: 'box-replica', peerId: 'ctm-peer-a', bytes: 3 * GIB }], episodeStartHour: '2026-12-08T14',
};

/** The one ask the producer frames for a relay rise on box A. */
function trafficAsk() {
  const store = require('../lib/relay-traffic-alert').createDismissalStore({ filePath: null });
  return trafficAsks({ state: { rise: RISE, pace: null }, store, skips: [], enabled: true, nowMs: 1_800_000_000_000, machine: 'box-a', machineName: 'box-a' })[0];
}

// ---------------------------------------------------------------------------------------------
// Wiring and the kind list
// ---------------------------------------------------------------------------------------------

test('wiring: trafficAsks is re-exported LAST-in-kind for the source wiring', () => {
  assert.equal(typeof ownerAsks.trafficAsks, 'function', 're-exported from lib/owner-asks.js');
  assert.equal(ownerAsks.OWNER_ASK_KINDS[ownerAsks.OWNER_ASK_KINDS.length - 1], 'traffic', 'traffic is appended LAST, so no existing kind moved');
  assert.ok(ownerAsks.OWNER_ASK_KINDS.includes('traffic'));
});

test('wiring: lib/api/owner-asks.js collects a `traffic` source (the machineJoinAsks site)', () => {
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'lib', 'api', 'owner-asks.js'), 'utf8');
  assert.match(source, /traffic: \(\) => ownerAsks\.trafficAsks\(/, 'the boot wiring raises the traffic source beside machine_join');
});

// ---------------------------------------------------------------------------------------------
// The producer: shape, dismissal and the flag
// ---------------------------------------------------------------------------------------------

test('the producer returns [] when there is no verdict', () => {
  assert.deepEqual(trafficAsks({ state: { rise: null, pace: null }, skips: [], enabled: true }), []);
  assert.deepEqual(trafficAsks({ state: null, skips: [], enabled: true }), []);
});

test('the producer is behind CTM_RELAY_TRAFFIC_ALERT (injected env, no process.env mutation)', () => {
  const state = { rise: RISE, pace: null };
  assert.deepEqual(trafficAsks({ state, skips: [], env: { CTM_RELAY_TRAFFIC_ALERT: '0' } }), []);
  assert.equal(trafficAsks({ state, skips: [], env: { CTM_RELAY_TRAFFIC_ALERT: '1' } }).length, 1);
});

// ---------------------------------------------------------------------------------------------
// Box A's ask reaches the coordinator's hub
// ---------------------------------------------------------------------------------------------

test('an ask raised on box A is listed by the owner-asks hub on the coordinator', () => {
  const timers = makeTimers();
  const control = controlSocket();
  const ask = trafficAsk();
  assert.ok(ask, 'the producer framed one ask');
  assert.equal(ask.kind, 'traffic');

  // The BOX: its outbox frames the ask on the control socket.
  const outbox = ownerAsks.createOwnerAskOutbox({
    selfInstanceId: () => 'box-a',
    selfName: () => 'box-a',
    sources: { traffic: () => [ask] },
    controlSockets: () => [control],
    send: (ws, json) => ws.sent.push(JSON.parse(json)),
    now: timers.now,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    randomUUID: () => 'boot-box-a',
    log: () => {},
  });
  outbox.markDirty('traffic');
  timers.advance(ownerAsks.OWNER_ASKS_DEBOUNCE_MS);
  assert.equal(control.sent.length, 1, 'exactly one frame reached the coordinator');
  const frame = control.sent[0];
  assert.equal(frame.type, 'owner-asks');
  assert.equal(frame.machine, 'box-a');

  // The COORDINATOR: its hub stores the frame and lists the ask.
  const hub = createOwnerAskHub({
    selfInstanceId: () => 'self',
    localSnapshot: () => null,
    catalogRows: () => [],
    broadcastToBrowsers: () => {},
    now: () => 777,
    log: () => {},
  });
  assert.equal(hub.noteFrame('box-a', frame), true, 'the hub accepts the frame');
  const merged = hub.merged();
  assert.ok(merged.asks.some((row) => row.kind === 'traffic' && row.id === ask.id), 'the traffic ask is listed');
  assert.ok(merged.machines.some((m) => m.machine === 'box-a'), 'and names box A');
});

// ---------------------------------------------------------------------------------------------
// The CLIENT card for the `traffic` kind
// ---------------------------------------------------------------------------------------------

test('OWNER_ASK_KIND_LABEL names the traffic kind "Relay traffic" (never the raw enum)', () => {
  const inbox = require('../public/js/core/owner-asks-inbox.js');
  assert.equal(inbox.OWNER_ASK_KIND_LABEL.traffic, 'Relay traffic');
});

test('a traffic card shows its title + detail and exactly one Dismiss, and NO dead Go-to-session', () => {
  const inbox = require('../public/js/core/owner-asks-inbox.js');
  const ask = trafficAsk();
  const html = inbox.renderOwnerAskInbox({ at: 1_800_000_000_000, machines: [{ machine: 'box-a', machineName: 'box-a', reach: 'live' }], asks: [ask] }, { now: 1_800_000_000_000, sessionOnPage: () => true });
  assert.match(html, /owner-ask-kind-traffic[^>]*>Relay traffic</, 'the chip reads the human label, not "traffic"');
  assert.ok(html.includes(ask.title), 'the card shows the ask title');
  assert.ok(html.includes(ask.detail), 'the card shows the ask detail');
  assert.equal((html.match(/data-owner-ask-hide="1"/g) || []).length, 1, 'exactly one Dismiss button');
  assert.equal(/>Go to session</.test(html), false, 'a traffic ask has no session, so no dead Go-to-session button');
});
