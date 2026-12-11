'use strict';

// Raw PTY bytes have exactly five gates.  This harness executes the real ownership
// adapter from the dashboard source so it catches accidental reintroduction of a
// render, activation, state-sync, geometry, or reconnect gate.

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const { extractFunctionSource } = require('./helpers/source-slice');
const { decideTerminalInput } = require('../public/js/terminal-input-policy');

const source = readDashboardClientSource(path.join(__dirname, '..'));
const ownershipSource = extractFunctionSource(source, '_terminalInputOwnershipForSession').text;

function ownershipHarness({
  socketReady = true,
  helloAccepted = true,
  routeLive = true,
  readOnly = false,
  session = {},
  resumeState = {},
} = {}) {
  const id = 'session-1';
  const state = {
    _socketGeneration: 5,
    ws: { readyState: socketReady ? 1 : 3, _ctmHelloReceived: helloAccepted },
  };
  const windowObj = {
    ResumeState: { STATES: { ERROR: 'error' } },
    CtmTerminalInputPolicy: { decideTerminalInput },
  };
  // Intentionally empty: this tests that an optimistic subscribe send cannot grant input.
  const subscribed = new Set();
  const ownership = new Function(
    'state', 'window', '_subscribedSessionIds', '_terminalReadOnlyActivationProjection',
    `${ownershipSource}; return _terminalInputOwnershipForSession;`,
  )(state, windowObj, subscribed, () => readOnly);
  return ownership({
    _id: id,
    _stateSyncSequenceSocketGeneration: routeLive ? 5 : 0,
    _stateSyncLastReceivedSeq: routeLive ? 1 : 0,
    ...session,
  }, resumeState);
}

test('a server-confirmed live route accepts bytes despite arbitrary render and lifecycle state', () => {
  const result = ownershipHarness({
    session: {
      _terminalActivationV2State: { phase: 'degraded', lastRenderedFrameGeneration: 0 },
      _stateSyncFrameApplyPending: true,
      _terminalGeometryCorrectionPreparingV2: true,
      _restorePlaceholderActive: true,
    },
    // No `terminalInputEnabled` --
    // the retired lease field is gone from resume-state.js's output; `state: 'preview'` alone
    // is enough to prove this fixture's point (resumeState cannot gate the raw decision).
    resumeState: { state: 'preview' },
  });
  assert.equal(result.rawTerminalInputEnabled, true);
  assert.equal(result.blockerCode, null);
});

test('a cold terminal without a current subscription route remains refused even if pixels exist', () => {
  const result = ownershipHarness({
    routeLive: false,
    session: {
      _terminalActivationV2State: { phase: 'ready', lastRenderedFrameGeneration: 7 },
      _cachedSnapshot: 'terminal pixels',
    },
    // Same -- the retired lease field is dropped from the fixture.
    resumeState: { state: 'live' },
  });
  assert.equal(result.rawTerminalInputEnabled, false);
  assert.equal(result.blockerCode, 'route_unavailable');
});

test('a server-created bootstrap acknowledgement admits the first byte for a silent live PTY', () => {
  const result = ownershipHarness({
    routeLive: false,
    session: { _terminalRouteBootstrapSocketGeneration: 5 },
  });
  assert.equal(result.rawTerminalInputEnabled, true);
  assert.equal(result.blockerCode, null);
});

test('socket readiness, hello acknowledgement, PTY exit, and server secondary role each fail closed', () => {
  assert.equal(ownershipHarness({ socketReady: false }).blockerCode, 'socket_disconnected');
  assert.equal(ownershipHarness({ helloAccepted: false }).blockerCode, 'socket_disconnected');
  assert.equal(ownershipHarness({ session: { _exited: true } }).blockerCode, 'pty_dead');
  assert.equal(ownershipHarness({ resumeState: { state: 'error' } }).rawTerminalInputEnabled, true,
    'presentation error is not server PTY lifecycle truth');
  assert.equal(ownershipHarness({ session: { _viewerRole: 'secondary' } }).blockerCode, 'read_only');
});

test('provider prompt navigation remains a separate semantic channel', () => {
  const result = ownershipHarness({
    routeLive: false,
    resumeState: { promptInputEnabled: true },
  });
  assert.equal(result.rawTerminalInputEnabled, false, 'no live route must still refuse raw bytes');
  assert.equal(result.promptActionEnabled, true);
  assert.equal(result.promptNavigationEnabled, true);
});
