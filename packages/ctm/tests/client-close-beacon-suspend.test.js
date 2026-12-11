'use strict';

// The close beacon's suspend evidence.
//
// The page socket can close with `code 1006`, and `client-ws-close-observed` is emitted
// once on the REPLACEMENT socket (after hello) from the `_pendingWsCloseBeacon` record. index.html
// stamps that record with `driftAtCloseMs` (wall clock minus monotonic clock -- index.html:4564) and
// `closedAt`; runtime-03.js's onReconnected now adds the report-time drift, the sleep it implies
// (`suspendMs`, a value much greater than 0 means the machine slept rather than the network
// dropping) and how long the socket was down (`closedForMs`).
//
// runtime-03.js is not a CommonJS module, so the rig extracts the REAL onReconnected and EXECUTES it
// in a vm context with the page's bindings stubbed, then reads the message its `send` got.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');
const { extractFunctionSource } = require('./helpers/source-slice');

const runtime03 = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-03.js'), 'utf8');
const ON_RECONNECTED = extractFunctionSource(runtime03, 'onReconnected', { kind: 'function' }).text;

// One reconnect through the real function. `timeOriginMs + monotonicNowMs` is the monotonic clock
// reading and `wallNowMs` the wall clock, so the report-time drift is exactly
// `wallNowMs - (timeOriginMs + monotonicNowMs)`.
function reconnect({ beacon, wallNowMs, timeOriginMs, monotonicNowMs }) {
  const sent = [];
  const sandbox = {
    _pendingWsCloseBeacon: beacon,
    send(message) { sent.push(message); return true; },
    Date: { now: () => wallNowMs },
    performance: { timeOrigin: timeOriginMs, now: () => monotonicNowMs },
    state: { activeTab: '', sessions: new Map() },
    _promptScanCache: {},
    loadRecentSessions() {},
    refreshSessionPrompts() {},
    requestOwnerFrame() { return 0; },
    focusTerminalIfSafe() {},
  };
  vm.createContext(sandbox);
  vm.runInContext(`${ON_RECONNECTED}\nonReconnected('recovered');`, sandbox);
  return { sent, sandbox };
}

test('a 300 s drift between close and report is reported as suspendMs', () => {
  const wallNowMs = 1_700_000_300_010;
  const { sent, sandbox } = reconnect({
    beacon: {
      code: 1006,
      reason: 'abnormal closure',
      wasClean: false,
      driftAtCloseMs: 10,
      closedAt: wallNowMs - 305_000,
    },
    wallNowMs,
    timeOriginMs: 1_700_000_000_000,
    monotonicNowMs: 0,
  });

  assert.equal(sent.length, 1);
  const message = sent[0];
  assert.equal(message.type, 'client-diag');
  assert.equal(message.id, 'global');
  assert.equal(message.event, 'client-ws-close-observed');

  const details = message.details;
  // the existing fields survive
  assert.equal(details.code, 1006);
  assert.equal(details.reason, 'abnormal closure');
  assert.equal(details.wasClean, false);
  assert.equal(details.driftAtCloseMs, 10);
  assert.equal(details.closedAt, wallNowMs - 305_000);
  // and the new evidence: driftAtReportMs = 1_700_000_300_010 - 1_700_000_000_000
  assert.equal(details.driftAtReportMs, 300010);
  assert.equal(details.suspendMs, 300000);
  assert.equal(details.closedForMs, 305000);
  assert.equal(sandbox._pendingWsCloseBeacon, null, 'the record is consumed exactly once');
});

test('an ordinary drop does not look like a suspend', () => {
  const wallNowMs = 1_700_000_001_000;
  const { sent } = reconnect({
    beacon: { code: 1006, reason: '', wasClean: false, driftAtCloseMs: 12, closedAt: wallNowMs - 900 },
    wallNowMs,
    timeOriginMs: 1_700_000_000_000,
    monotonicNowMs: 300,
  });

  assert.equal(sent.length, 1);
  assert.equal(sent[0].details.driftAtReportMs, 700);
  assert.equal(sent[0].details.suspendMs, 688);
  assert.equal(sent[0].details.closedForMs, 900);
});

test('a close record with no drift stamps reports no suspend evidence', () => {
  const wallNowMs = 1_700_000_001_000;
  const { sent } = reconnect({
    beacon: { code: 1006, reason: '', wasClean: false },
    wallNowMs,
    timeOriginMs: 1_700_000_000_000,
    monotonicNowMs: 500,
  });

  assert.equal(sent.length, 1);
  assert.equal(sent[0].details.driftAtReportMs, 500);
  assert.equal(Object.hasOwn(sent[0].details, 'suspendMs'), false);
  assert.equal(Object.hasOwn(sent[0].details, 'closedForMs'), false);
});

test('no pending close record means no beacon and no throw', () => {
  const { sent } = reconnect({
    beacon: null,
    wallNowMs: 1_700_000_001_000,
    timeOriginMs: 1_700_000_000_000,
    monotonicNowMs: 500,
  });

  assert.deepEqual(sent, []);
});
