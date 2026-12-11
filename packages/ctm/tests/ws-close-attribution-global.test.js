'use strict';

// createWsCloseBeacon used to return early when
// there was no sessionId, so a page socket killed by the pong reaper (server/init/12.js
// initiator:'reaper') or by a graceful shutdown left NO telemetry row -- the client only ever
// reported code:1006. When a clientId is present but no sessionId is, the row is now recorded under
// the synthetic session id 'global' (the id the client close beacon already uses,
// lib/client-diag-handler.js).

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  attributedClose, attributedTerminate, createWsCloseBeacon,
} = require('../lib/ws-close-attribution');

function fakeWs(extra = {}) {
  return {
    readyState: 1,
    terminates: 0,
    closes: [],
    terminate() { this.terminates += 1; },
    close(code, reason) { this.closes.push({ code, reason }); },
    ...extra,
  };
}

function recorder() {
  const calls = [];
  return { calls, record: (sessionId, event, details) => calls.push({ sessionId, event, details }) };
}

test('a terminate with a clientId but no sessionId records one global ws-close-attributed row', () => {
  const ws = fakeWs();
  const { calls, record } = recorder();
  attributedTerminate(ws, {
    initiator: 'reaper',
    clientId: 'client-1',
    sessionId: '',
    beacon: createWsCloseBeacon(record),
    log: () => {},
  });
  assert.deepEqual(calls, [{
    sessionId: 'global',
    event: 'ws-close-attributed',
    details: { code: 'terminate', initiator: 'reaper', clientId: 'client-1' },
  }]);
  assert.equal(ws.terminates, 1, 'the socket is still terminated exactly once');
});

test('a page socket that declared surface machine-hub carries it on the global row', () => {
  const ws = fakeWs({ clientBuild: { surface: 'machine-hub' } });
  const { calls, record } = recorder();
  attributedTerminate(ws, {
    initiator: 'reaper',
    clientId: 'client-1',
    sessionId: '',
    beacon: createWsCloseBeacon(record),
    log: () => {},
  });
  assert.deepEqual(calls, [{
    sessionId: 'global',
    event: 'ws-close-attributed',
    details: { code: 'terminate', initiator: 'reaper', clientId: 'client-1', surface: 'machine-hub' },
  }]);
  assert.equal(ws.terminates, 1);
});

test('an attributedClose with no sessionId also lands under global', () => {
  const ws = fakeWs();
  const { calls, record } = recorder();
  attributedClose(ws, {
    code: 1012,
    reason: 'shutdown',
    initiator: 'shutdown',
    clientId: 'client-1',
    sessionId: '',
    beacon: createWsCloseBeacon(record),
    log: () => {},
  });
  assert.deepEqual(calls, [{
    sessionId: 'global',
    event: 'ws-close-attributed',
    details: { code: 1012, initiator: 'shutdown', clientId: 'client-1' },
  }]);
  assert.deepEqual(ws.closes, [{ code: 1012, reason: 'shutdown' }]);
});

test('a sessionId still wins, and a close with neither session nor client stays unattributed', () => {
  const { calls, record } = recorder();
  const beacon = createWsCloseBeacon(record);

  beacon({ code: 'terminate', initiator: 'reaper', sessionId: 'sess-a', clientId: 'client-1' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sessionId, 'sess-a');
  assert.equal(calls[0].event, 'ws-close-attributed');

  beacon({ code: 'terminate', initiator: 'reaper', sessionId: '', clientId: '' });
  assert.equal(calls.length, 1, 'a pre-handshake close with no client is not attributed');
});

test('a terminator with no beacon provided still terminates exactly once', () => {
  const ws = fakeWs();
  attributedTerminate(ws, { initiator: 'shutdown', clientId: 'client-1', log: () => {} });
  assert.equal(ws.terminates, 1);
});
