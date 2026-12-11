'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

function functionSource(name) {
  const start = server.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist`);
  const brace = server.indexOf('{', start);
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let index = brace; index < server.length; index += 1) {
    const char = server[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = '';
      continue;
    }
    if (char === "'" || char === '"' || char === '`') { quote = char; continue; }
    if (char === '{') depth += 1;
    if (char === '}' && --depth === 0) return server.slice(start, index + 1);
  }
  throw new Error(`unterminated ${name}`);
}

function typedPending(ws, measurementId) {
  return {
    ws,
    dueAt: 2000,
    reason: 'geometry-claim-v2:keyboard',
    geometryClaimV2Message: {
      type: 'terminal-geometry-claim-v2',
      id: 's1',
      socketGeneration: ws.socketGeneration,
      intent: 'keyboard',
      expectedOwnerGeneration: 1,
      measurement: {
        schemaVersion: 2,
        measurementId,
        socketGeneration: ws.socketGeneration,
        layoutEpoch: 2,
        visibilityEpoch: 1,
        cols: 120 + measurementId,
        rows: 30,
        source: 'fit',
      },
    },
  };
}

test('a third viewer resolves the displaced queued claim and stale timer cannot settle its replacement', () => {
  const owner = { clientId: 'owner-a', socketGeneration: 1, readyState: 1 };
  const viewerB = { clientId: 'viewer-b', socketGeneration: 2, readyState: 1 };
  const viewerC = { clientId: 'viewer-c', socketGeneration: 3, readyState: 1 };
  const session = {
    clients: [owner, viewerB, viewerC],
    geometryLease: { ownerGeneration: 1 },
    _ptyCols: 100,
    _ptyRows: 28,
  };
  const timers = [];
  const acknowledgements = [];
  const replays = [];
  const context = {
    Date: { now: () => 1000 },
    sessions: new Map([['s1', session]]),
    _geometryLease: (current) => current?.geometryLease || null,
    setTimeout: (fn, delay) => {
      const timer = { fn, delay, cleared: false, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (timer) => { if (timer) timer.cleared = true; },
    _wsSend: (_ws, message) => { acknowledgements.push({ ws: _ws, message }); return true; },
    // The real code has a dev-only fault escape at the top of the real
    // _sendTerminalGeometryClaimAckV2 this context evals. Stub it DISARMED -- production outside
    // an explicitly-armed dev instance, which is the behaviour these scheduler assertions describe.
    devFaultApi: { shouldDropClaimAck: () => false },
    // The replay call site now reaches handleSessionGeometryClaim through
    // lib/terminal-activation-v2.js (`sessionGeometryAuthorityHandler`) instead of a server.js
    // top-level function -- stub the module handle the same way.
    sessionGeometryAuthorityHandler: {
      handleSessionGeometryClaim: (ws, message) => { replays.push({ ws, message }); },
    },
    _claimGeometryFocus: () => {},
    // _sendTerminalGeometryClaimAckV2 now stamps `retryable` via the real lib
    // function -- inject it so this vm-extracted slice still resolves the free variable.
    isGeometryRefusalRetryable: require('../lib/terminal-geometry-claim').isGeometryRefusalRetryable,
    // lib/api/dev-fault.js: _sendTerminalGeometryClaimAckV2 now consults
    // devFaultApi.shouldDropClaimAck before sending -- inject the real module (unconfigured, so
    // it reads as no fault armed) rather than a stub, mirroring tests/dev-fault-api.test.js and
    // tests/geometry-reconvergence.test.js's refusal-ack pin.
    devFaultApi: require('../lib/api/dev-fault'),
  };
  vm.runInNewContext(`
    ${functionSource('_sendTerminalGeometryClaimAckV2')}
    ${functionSource('_samePendingTerminalGeometryClaimV2')}
    ${functionSource('_resolvePendingTerminalGeometryClaimV2')}
    ${functionSource('_scheduleGeometryFocusClaim')}
    this.schedule = _scheduleGeometryFocusClaim;
  `, context);

  assert.equal(context.schedule(session, 's1', typedPending(viewerB, 2)), true);
  assert.equal(context.schedule(session, 's1', typedPending(viewerC, 3)), true);
  assert.equal(acknowledgements.length, 1);
  assert.equal(acknowledgements[0].ws, viewerB);
  assert.deepEqual({
    disposition: acknowledgements[0].message.disposition,
    reason: acknowledgements[0].message.reason,
    measurementId: acknowledgements[0].message.measurementId,
    expectedOwnerGeneration: acknowledgements[0].message.expectedOwnerGeneration,
  }, {
    disposition: 'rejected',
    reason: 'interaction-hysteresis-superseded',
    measurementId: 2,
    expectedOwnerGeneration: 1,
  });

  timers[0].fn();
  assert.equal(replays.length, 0, 'a cleared stale callback cannot settle the replacement claim early');
  timers[1].fn();
  assert.equal(replays.length, 1);
  assert.equal(replays[0].ws, viewerC);
  assert.equal(replays[0].message.measurement.measurementId, 3);
});
