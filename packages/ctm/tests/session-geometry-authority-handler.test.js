'use strict';

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const root = path.join(__dirname, '..');
const neutralPath = path.join(root, 'lib', 'session-geometry-authority-handler.js');
const routePath = path.join(root, 'lib', 'ws', 'geometry-claim.js');

test('neutral server geometry handler owns only injected viewer/grid/PTY authority', () => {
  const source = fs.readFileSync(neutralPath, 'utf8');
  assert.match(source, /module\.exports = \{\s*configure, handleSessionGeometryClaim, REQUIRED_DEPS,\s*replayParkedGeometryClaim, GEOMETRY_CLAIM_PARK_TTL_MS,\s*\}/);
  assert.doesNotMatch(source, /terminal-activation-v2/);
  for (const forbidden of ['activationEpoch', '_terminalActivation', 'terminalInput', 'disableStdin', 'inputChannel']) {
    assert.equal(source.includes(forbidden), false, `neutral geometry handler must not own ${forbidden}`);
  }
  assert.match(source, /\['reconnect', 'activation', 'pointer', 'keyboard', 'split-focus', 'revalidate', 'selection'\]/,
    'legacy wire intent labels remain compatibility inputs while the protocol transition is in progress');
  assert.match(source, /type: 'terminal-geometry-claim-v2'/,
    'the current wire type remains a transport compatibility boundary, not local activation state');
  const handler = require('../lib/session-geometry-authority-handler');
  assert.throws(() => handler.handleSessionGeometryClaim({}, {}), /configure/);
  // Geometry ownership consults the same
  // "is this viewer a connected secondary" fact input read-only uses.
  assert.ok(handler.REQUIRED_DEPS.includes('isSecondaryViewer'),
    'the deps contract must require isSecondaryViewer so geometry cannot diverge from input read-only');
});

test('geometry WS route depends directly on the neutral handler, not activation V2', () => {
  const source = fs.readFileSync(routePath, 'utf8');
  assert.match(source, /require\('\.\.\/session-geometry-authority-handler'\)/);
  assert.match(source, /sessionGeometryAuthorityHandler\.handleSessionGeometryClaim\(ctx\.ws, msg\)/);
  assert.doesNotMatch(source, /terminal-activation-v2/);
});

// The `terminal-geometry-claim` diagnostic logged only `cols/rows` -- the COMMITTED grid,
// initialised from `session._ptyCols/_ptyRows`. A queued or rejected claim for 196 against a
// 94-col pty therefore logged `cols: 94` with nothing anywhere saying what the client had
// actually asked for, which is exactly what hid the live 94-cols-in-a-196-col-pane incident.
// The diagnostic must carry the CLAIMED grid beside the committed one.

const handler = require('../lib/session-geometry-authority-handler');

function makeClaimMsg({ id = 's1', socketGeneration = 1, intent = 'activation', expectedOwnerGeneration = 0, measurementId = 1, cols = 80, rows = 24 } = {}) {
  return {
    type: 'terminal-geometry-claim-v2',
    id,
    socketGeneration,
    intent,
    expectedOwnerGeneration,
    measurement: {
      schemaVersion: 2, measurementId, socketGeneration, layoutEpoch: 1, visibilityEpoch: 1, cols, rows, source: 'fit',
    },
  };
}

// Minimum dep surface that drives a claim through arbitration, plus the two knobs these tests
// need: `outputInFlight` (routes an accepted claim through the queued commit path) and
// `providerId` (anything but 'shell' keeps the streaming commit unsafe, so it queues).
function makeEnv({ ptyCols = 94, ptyRows = 45, outputInFlight = false, providerId = 'claude' } = {}) {
  const acks = [];
  const diagnostics = [];
  let lease = null;
  const session = { id: 's1', _ptyCols: ptyCols, _ptyRows: ptyRows, ptyProcess: {}, clients: [] };
  const sessions = new Map([['s1', session]]);

  const deps = {
    _applyForcedClaimConvergence: () => null,
    _applyPrimaryPtyResize: () => true,
    _broadcastViewerRoles: () => {},
    _cancelGeometryRevokeGrace: () => {},
    _claimGeometryFocus: () => false,
    _clearRowsFlapDebounce: () => {},
    _commitGeometryLease: (_session, _id, nextLease) => {
      lease = nextLease;
      return { status: 'accepted' };
    },
    _executeGeometryRevokeGrace: () => {},
    _geometryDepartGraceUntil: () => 0,
    _geometryFocusClaimedAt: () => 0,
    _geometryFocusClient: () => null,
    _geometryLease: () => lease,
    _geometryRevokeGraceTracker: { has: () => false },
    _lifecycleClientKind: () => 'browser',
    _providerIdFromCmd: () => providerId,
    _ptyOutputInFlight: () => outputInFlight,
    _recordTerminalGeometryClaimDiagnostic: (_sess, id, clientId, details) => {
      diagnostics.push({ id, clientId, details });
    },
    _recordViewerDims: () => {},
    _scheduleDeferredRestoreStart: () => {},
    _scheduleGeometryFocusClaim: () => {},
    _scheduleSecondaryPush: () => {},
    _sendTerminalGeometryClaimAckV2: (_ws, payload) => { acks.push(payload); },
    _sessionHasEligibleGeometryCandidate: () => false,
    _viewerDimensions: () => null,
    CTM_FRESH_PROCESS_ADOPT_ENABLED: false,
    CTM_FRESH_PROCESS_ADOPT_MS: 0,
    CTM_QUEUED_GRID_COMMIT_ESCALATE_ENABLED: false,
    CTM_TERMINAL_GEOMETRY_CLAIM_V2_ENABLED: true,
    GEOMETRY_OWNER_MIN_HOLD_MS: 5000,
    getSession: (id) => sessions.get(id) || null,
    isSubscribed: () => true,
    isSecondaryViewer: () => false,
    recordSessionDiagnostic: () => {},
  };
  handler.configure(deps);

  return {
    acks,
    diagnostics,
    session,
    lastAck: () => acks[acks.length - 1],
    lastDiagnostic: () => diagnostics[diagnostics.length - 1],
  };
}

function makeWs() {
  return { readyState: 1, socketGeneration: 1, clientId: 'client-1', clientBuild: {}, viewing: new Set(['s1']) };
}

test('a queued claim records BOTH the committed grid and the claimed grid', () => {
  const env = makeEnv({ ptyCols: 94, ptyRows: 45, outputInFlight: true });
  const ws = makeWs();
  handler.handleSessionGeometryClaim(ws, makeClaimMsg({ cols: 196, rows: 45 }));

  assert.equal(env.lastAck().disposition, 'queued', 'output in flight must queue this claim');
  assert.equal(env.lastAck().reason, 'streaming-grid-transition-queued');

  const details = env.lastDiagnostic().details;
  assert.equal(details.cols, 94, 'cols stays the COMMITTED grid (the pty truth)');
  assert.equal(details.rows, 45);
  assert.equal(details.claimCols, 196, 'claimCols must record what the client actually asked for');
  assert.equal(details.claimRows, 45);
});

test('an accepted claim records claimCols equal to its own measurement', () => {
  const env = makeEnv({ ptyCols: 94, ptyRows: 45, outputInFlight: false });
  const ws = makeWs();
  handler.handleSessionGeometryClaim(ws, makeClaimMsg({ cols: 120, rows: 40 }));

  assert.equal(env.lastAck().disposition, 'accepted');
  const details = env.lastDiagnostic().details;
  assert.equal(details.cols, 120);
  assert.equal(details.rows, 40);
  assert.equal(details.claimCols, 120);
  assert.equal(details.claimRows, 40);
});

test('a claim that fails sanitize records claimCols/claimRows 0 and never throws', () => {
  const env = makeEnv();
  const ws = makeWs();
  // Missing `measurement` -- sanitizeGeometryClaim throws 'schema-version-invalid'.
  assert.doesNotThrow(() => handler.handleSessionGeometryClaim(ws, {
    type: 'terminal-geometry-claim-v2', id: 's1', socketGeneration: 1, intent: 'activation', expectedOwnerGeneration: 0,
  }));

  const details = env.lastDiagnostic().details;
  assert.equal(details.claimCols, 0);
  assert.equal(details.claimRows, 0);
  assert.equal(details.cols, 0, 'no session -> committed grid stays zero, as today');
  assert.equal(details.reason, 'schema-version-invalid');
});
