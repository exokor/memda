'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const {
  hasLiveGeometryOwner,
  shouldClaimGeometryFocus,
} = require('../lib/geometry-focus-owner');
const { mayHoldGeometryFocus } = require('../lib/terminal-grid-provenance');
const { readLogicalSource, extractFunctionSource } = require('./helpers/source-slice');

test('geometry owner is live only while its socket remains an attached open viewer', () => {
  const owner = { readyState: 1 };
  const demotedOwner = { readyState: 1, clientBuild: { geometryOwnerEligible: false } };
  const closedOwner = { readyState: 3 };
  assert.equal(hasLiveGeometryOwner({ owner, clients: [owner] }), true);
  assert.equal(hasLiveGeometryOwner({ owner, clients: [] }), false);
  assert.equal(hasLiveGeometryOwner({ owner: closedOwner, clients: [closedOwner] }), false);
  assert.equal(hasLiveGeometryOwner({ owner: null, clients: [owner] }), false);
  assert.equal(hasLiveGeometryOwner({ owner: demotedOwner, clients: [demotedOwner] }), false);
});

test('a newly attached visible secondary cannot steal geometry ownership', () => {
  assert.equal(shouldClaimGeometryFocus({
    ownerIsLive: true,
    ownerIsRequester: false,
    previousVisibility: '',
    hasVisibilitySnapshot: false,
    activeSessionChanged: true,
  }), false);
});

test('passive focus signals only establish a missing owner', () => {
  assert.equal(shouldClaimGeometryFocus({
    ownerIsLive: true,
    ownerIsRequester: false,
  }), false);
  assert.equal(shouldClaimGeometryFocus({
    ownerIsLive: false,
    ownerIsRequester: false,
  }), true);
  assert.equal(shouldClaimGeometryFocus({
    ownerIsLive: true,
    ownerIsRequester: true,
  }), true);
});

test('zero or unmeasured viewers cannot hold focus authority', () => {
  assert.equal(mayHoldGeometryFocus({ cols: 0, rows: 0, source: 'measured' }), false);
  assert.equal(mayHoldGeometryFocus({ cols: 80, rows: 24, source: 'default' }), false);
  assert.equal(mayHoldGeometryFocus({ cols: 100, rows: 30, source: 'measured' }), true);
});

// A viewer the input path
// already treats as read-only (an input-secondary, per server.js's _isSecondaryViewer) must
// not acquire the geometry lease either -- otherwise input and geometry ownership diverge
// exactly as they did in the incident (retained read-only input, then an 'owner-acquired' geometry
// claim resized the driving user's PTY). These tests drive the REAL handleSessionGeometryClaim
// reducer (lib/session-geometry-authority-handler.js) end to end through a full deps fixture,
// modeled on tests/geometry-claim-registers-viewer.test.js's makeEnv.
const handler = require('../lib/session-geometry-authority-handler');

function makeWs(overrides = {}) {
  return {
    clientId: 'ws', socketGeneration: 7, readyState: 1, clientBuild: {},
    viewing: new Set(['s1']), ...overrides,
  };
}

function makeGeometryClaimMsg(overrides = {}) {
  const base = {
    type: 'terminal-geometry-claim-v2', id: 's1', socketGeneration: 7, intent: 'activation',
    expectedOwnerGeneration: 0,
    measurement: {
      schemaVersion: 2, measurementId: 1, socketGeneration: 7, layoutEpoch: 1,
      visibilityEpoch: 1, cols: 100, rows: 30, source: 'fit',
    },
  };
  const msg = { ...base, ...overrides };
  if (overrides.measurement) msg.measurement = { ...base.measurement, ...overrides.measurement };
  return msg;
}

// Mirrors server.js's _isSecondaryViewer(session, ws) exactly: a live primary is
// assigned and this ws is not it.
function isSecondaryViewer(session, ws) {
  const p = session && session._primaryWs;
  return !!p && p !== ws && session.clients.includes(p) && p.readyState === 1;
}

function makeHandlerEnv({ primaryWs = null, incumbentWs = null, currentLease = null, graceOwnerClientId = null } = {}) {
  const acks = [];
  const ptyResizeCalls = [];
  const executeGraceCalls = [];
  const clients = [];
  if (primaryWs) clients.push(primaryWs);
  if (incumbentWs && incumbentWs !== primaryWs) clients.push(incumbentWs);
  const session = {
    id: 's1', _ptyCols: 100, _ptyRows: 30, ptyProcess: {}, clients, _primaryWs: primaryWs,
  };
  const sessions = new Map([['s1', session]]);
  let lease = currentLease;

  const deps = {
    _applyForcedClaimConvergence: () => null,
    _applyPrimaryPtyResize: (...args) => { ptyResizeCalls.push(args); return true; },
    _broadcastViewerRoles: () => {},
    _cancelGeometryRevokeGrace: () => {},
    _claimGeometryFocus: () => false,
    _clearRowsFlapDebounce: () => {},
    _commitGeometryLease: (_s, _id, nextLease) => { lease = nextLease; return { status: 'accepted' }; },
    _executeGeometryRevokeGrace: (sessionId, clientId, reason) => { executeGraceCalls.push([sessionId, clientId, reason]); },
    _geometryDepartGraceUntil: () => 0,
    _geometryFocusClaimedAt: () => 0,
    _geometryFocusClient: () => incumbentWs,
    _geometryLease: () => lease,
    _geometryRevokeGraceTracker: {
      has: (id, clientId) => graceOwnerClientId != null && id === 's1' && clientId === graceOwnerClientId,
    },
    _lifecycleClientKind: () => 'browser',
    _providerIdFromCmd: () => 'shell',
    _ptyOutputInFlight: () => false,
    _recordTerminalGeometryClaimDiagnostic: () => {},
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
    isSecondaryViewer,
    recordSessionDiagnostic: () => {},
  };
  handler.configure(deps);
  return { acks, ptyResizeCalls, executeGraceCalls, session, lastAck: () => acks[acks.length - 1] };
}

test('(i) input-secondary activation claim retained when the focus client is missing, no PTY resize', () => {
  const primaryWs = makeWs({ clientId: 'primary' });
  const claimant = makeWs({ clientId: 'viewer-b' });
  const env = makeHandlerEnv({ primaryWs, incumbentWs: null });
  handler.handleSessionGeometryClaim(claimant, makeGeometryClaimMsg());
  const ack = env.lastAck();
  assert.equal(ack.disposition, 'retained');
  assert.equal(ack.reason, 'live-owner-retained');
  assert.equal(env.ptyResizeCalls.length, 0, 'a retained claim must never resize the PTY');
});

test('(ii) input-secondary activation claim retained when the focus client is geometryOwnerEligible:false, no PTY resize', () => {
  const primaryWs = makeWs({ clientId: 'primary' });
  const staleIncumbent = makeWs({ clientId: 'stale-owner', clientBuild: { geometryOwnerEligible: false } });
  const claimant = makeWs({ clientId: 'viewer-b' });
  const env = makeHandlerEnv({ primaryWs, incumbentWs: staleIncumbent });
  handler.handleSessionGeometryClaim(claimant, makeGeometryClaimMsg());
  const ack = env.lastAck();
  assert.equal(ack.disposition, 'retained');
  assert.equal(ack.reason, 'live-owner-retained');
  assert.equal(env.ptyResizeCalls.length, 0, 'a retained claim must never resize the PTY');
});

test('(iii) input-secondary activation claim retained inside a view-hidden revoke grace; the grace runs on (no preempt for a non-interaction intent), no PTY resize', () => {
  const primaryWs = makeWs({ clientId: 'primary' });
  const claimant = makeWs({ clientId: 'viewer-b' });
  const currentLease = {
    protocolVersion: 2, clientId: 'primary', socketGeneration: 7, ownerGeneration: 1,
    measurementId: 2, layoutEpoch: 1, cols: 100, rows: 30, claimedAtMs: 0, lastInteractionAtMs: 0,
  };
  const env = makeHandlerEnv({
    primaryWs, incumbentWs: primaryWs, currentLease, graceOwnerClientId: 'primary',
  });
  handler.handleSessionGeometryClaim(claimant, makeGeometryClaimMsg({ expectedOwnerGeneration: 1 }));
  const ack = env.lastAck();
  assert.equal(ack.disposition, 'retained');
  assert.equal(ack.reason, 'live-owner-retained');
  assert.equal(env.executeGraceCalls.length, 0, 'a non-interaction claim must leave the pending revoke grace running');
  assert.equal(env.ptyResizeCalls.length, 0, 'a retained claim must never resize the PTY');
});

test('the same activation claim from the primary viewer still acquires', () => {
  const primaryWs = makeWs({ clientId: 'primary' });
  const env = makeHandlerEnv({ primaryWs, incumbentWs: null });
  handler.handleSessionGeometryClaim(primaryWs, makeGeometryClaimMsg());
  const ack = env.lastAck();
  assert.equal(ack.disposition, 'accepted');
  assert.equal(ack.reason, 'owner-acquired');
});

test('an interaction intent from the secondary past GEOMETRY_OWNER_MIN_HOLD_MS still hands off', () => {
  const primaryWs = makeWs({ clientId: 'primary' });
  const claimant = makeWs({ clientId: 'viewer-b' });
  const currentLease = {
    protocolVersion: 2, clientId: 'primary', socketGeneration: 7, ownerGeneration: 1,
    measurementId: 2, layoutEpoch: 1, cols: 100, rows: 30, claimedAtMs: 0, lastInteractionAtMs: 0,
  };
  const env = makeHandlerEnv({ primaryWs, incumbentWs: primaryWs, currentLease });
  handler.handleSessionGeometryClaim(claimant, makeGeometryClaimMsg({ intent: 'pointer', expectedOwnerGeneration: 1 }));
  const ack = env.lastAck();
  assert.equal(ack.disposition, 'accepted', 'the interaction hand-off rule is unchanged');
  assert.equal(ack.reason, 'owner-acquired');
});

// ---------------------------------------------------------------------------------------------
// The queued-claim replay: a keyboard claim the hysteresis queue answered 'queued' promises a
// bounded later ack. `_scheduleGeometryFocusClaim` (server/parts/37-execute-geometry.js) parks the
// pending claim, displaces any different older one with
// `_resolvePendingTerminalGeometryClaimV2(..., 'interaction-hysteresis-superseded')`, and its timer
// either returns silently (`S.sessions.get(sessionId) !== session`) or re-enters the REAL
// `handleSessionGeometryClaim`. These tests run the real queue and the real handler it re-enters,
// with the WebSocket sink captured, and pin down which disposition/reason (or none) the waiting
// client gets in each shape.
// ---------------------------------------------------------------------------------------------

const SERVER_SOURCE = readLogicalSource(require('node:path').join(__dirname, '..', 'server.js'));
const serverFn = (name) => extractFunctionSource(SERVER_SOURCE, name, { kind: 'function' }).text;

// The extracted server functions reference their siblings and `S.*` state by bare name
// (extractFunctionSource strips the `S.` namespace), so the vm context supplies them as globals.
function makeQueuedReclaimEnv({ ownerClaimedAt = () => 0, subscribed = () => true } = {}) {
  const acks = [];
  const timers = [];
  const leases = new Map();
  const context = {
    Number, String, Math, Date, JSON, Array, Map, Set, Object,
    sessions: new Map(),
    _geometryLease: (session, id) => leases.get(id) || null,
    sessionGeometryAuthorityHandler: {
      handleSessionGeometryClaim: (...args) => handler.handleSessionGeometryClaim(...args),
    },
    setTimeout: (fn, ms) => { const timer = { fn, ms, cleared: false, fired: false }; timers.push(timer); return timer; },
    clearTimeout: (timer) => { if (timer && typeof timer === 'object') timer.cleared = true; },
    _sendTerminalGeometryClaimAckV2: (ws, details) => {
      if (!ws || ws.readyState !== 1 || !details) return false;
      acks.push({ clientId: ws.clientId, disposition: details.disposition, reason: details.reason });
      return true;
    },
    _claimGeometryFocus: () => true,
  };
  vm.createContext(context);
  vm.runInContext([
    serverFn('_samePendingTerminalGeometryClaimV2'),
    serverFn('_resolvePendingTerminalGeometryClaimV2'),
    serverFn('_scheduleGeometryFocusClaim'),
    'this.scheduleGeometryFocusClaim = _scheduleGeometryFocusClaim;',
  ].join('\n'), context);

  const primary = makeWs({ clientId: 'primary' });
  const secondary = makeWs({ clientId: 'viewer-b' });
  const session = {
    id: 's1', _ptyCols: 100, _ptyRows: 30, ptyProcess: {}, clients: [primary], _primaryWs: primary,
  };
  context.sessions.set('s1', session);
  leases.set('s1', {
    protocolVersion: 2, clientId: 'primary', socketGeneration: 7, ownerGeneration: 1,
    measurementId: 2, layoutEpoch: 1, cols: 100, rows: 30, claimedAtMs: 0, lastInteractionAtMs: 0,
  });

  handler.configure({
    _applyForcedClaimConvergence: () => null,
    _applyPrimaryPtyResize: () => true,
    _broadcastViewerRoles: () => {},
    _cancelGeometryRevokeGrace: () => {},
    _claimGeometryFocus: () => false,
    _clearRowsFlapDebounce: () => {},
    _commitGeometryLease: (_s, _id, nextLease) => { leases.set('s1', nextLease); return { status: 'accepted' }; },
    _executeGeometryRevokeGrace: () => {},
    _geometryDepartGraceUntil: () => 0,
    _geometryFocusClaimedAt: () => ownerClaimedAt(),
    _geometryFocusClient: () => primary,
    _geometryLease: () => leases.get('s1') || null,
    _geometryRevokeGraceTracker: { has: () => false },
    _lifecycleClientKind: () => 'browser',
    _providerIdFromCmd: () => 'shell',
    _ptyOutputInFlight: () => false,
    _recordTerminalGeometryClaimDiagnostic: () => {},
    _recordViewerDims: () => {},
    _scheduleDeferredRestoreStart: () => {},
    _scheduleGeometryFocusClaim: (s, id, pending) => context.scheduleGeometryFocusClaim(s, id, pending),
    _scheduleSecondaryPush: () => {},
    _sendTerminalGeometryClaimAckV2: (ws, payload) => {
      if (!ws || ws.readyState !== 1) return false;
      acks.push({ clientId: ws.clientId, disposition: payload.disposition, reason: payload.reason });
      return true;
    },
    _sessionHasEligibleGeometryCandidate: () => false,
    _viewerDimensions: () => null,
    CTM_FRESH_PROCESS_ADOPT_ENABLED: false,
    CTM_FRESH_PROCESS_ADOPT_MS: 0,
    CTM_QUEUED_GRID_COMMIT_ESCALATE_ENABLED: false,
    CTM_TERMINAL_GEOMETRY_CLAIM_V2_ENABLED: true,
    GEOMETRY_OWNER_MIN_HOLD_MS: 5000,
    getSession: (id) => context.sessions.get(id) || null,
    isSubscribed: () => subscribed(),
    isSecondaryViewer,
    recordSessionDiagnostic: () => {},
  });

  return {
    acks, timers, context, session, primary, secondary,
    // The pending record `_scheduleGeometryFocusClaim` receives from the handler for a queued
    // keyboard claim (see its call site in session-geometry-authority-handler.js).
    pending: (ws, { measurementId = 1 } = {}) => ({
      ws, reason: 'geometry-claim-v2:keyboard', dueAt: Date.now(), applyGeometry: true,
      waitForStreamQuiet: false,
      geometryClaimV2Message: makeGeometryClaimMsg({
        intent: 'keyboard', expectedOwnerGeneration: 1, measurement: { measurementId },
      }),
    }),
    fireTimers: () => {
      const live = timers.filter((t) => !t.cleared && !t.fired);
      for (const t of live) { t.fired = true; t.fn(); }
      return live.length;
    },
    acksFor: (clientId) => acks.filter((a) => a.clientId === clientId),
  };
}

test('a queued claim displaced by a newer claimant gets exactly one later ack: rejected / interaction-hysteresis-superseded', () => {
  const env = makeQueuedReclaimEnv();
  // First claimant parks a queued keyboard claim...
  env.context.scheduleGeometryFocusClaim(env.session, 's1', env.pending(env.secondary));
  // ...then a different claimant asks for the terminal and displaces it before any replay.
  env.context.scheduleGeometryFocusClaim(env.session, 's1', env.pending(env.primary, { measurementId: 5 }));
  const displaced = env.acksFor('viewer-b');
  assert.equal(displaced.length, 1, 'the displaced claimant gets exactly one resolving ack');
  assert.equal(displaced[0].disposition, 'rejected');
  assert.equal(displaced[0].reason, 'interaction-hysteresis-superseded');
});

test('a queued claim whose requesting socket closed gets no later ack, and none is owed', () => {
  const env = makeQueuedReclaimEnv();
  env.context.scheduleGeometryFocusClaim(env.session, 's1', env.pending(env.secondary));
  env.secondary.readyState = 3; // the tab closed its socket before the hysteresis boundary
  const fired = env.fireTimers();
  assert.equal(fired, 1, 'the replay timer fired');
  assert.equal(env.acks.length, 0, 'no ack is sent to a closed socket (the client is gone, so nothing is owed)');
});

test('a queued claim whose session was removed gets no later ack', () => {
  const env = makeQueuedReclaimEnv();
  env.context.scheduleGeometryFocusClaim(env.session, 's1', env.pending(env.secondary));
  env.context.sessions.delete('s1');
  env.fireTimers();
  assert.equal(env.acks.length, 0, 'the timer returns silently when the session is gone');
});

test('a queued claim from a client that left the session gets rejected / not-subscribed', () => {
  const env = makeQueuedReclaimEnv({ subscribed: () => false });
  env.context.scheduleGeometryFocusClaim(env.session, 's1', env.pending(env.secondary));
  env.fireTimers();
  const acks = env.acksFor('viewer-b');
  assert.equal(acks.length, 1, 'a client that is still on the wire but left the session is told');
  assert.equal(acks[0].disposition, 'rejected');
  assert.equal(acks[0].reason, 'not-subscribed');
});

test('a re-queued replay converges to a terminal ack once the minimum hold elapses', () => {
  let claimedAt = Date.now(); // recent, so the first replay is queued again
  const env = makeQueuedReclaimEnv({ ownerClaimedAt: () => claimedAt });
  env.context.scheduleGeometryFocusClaim(env.session, 's1', env.pending(env.secondary));
  env.fireTimers();
  assert.deepEqual(env.acksFor('viewer-b').map((a) => a.disposition), ['queued'], 'the first replay re-queues');

  claimedAt = 0; // the hysteresis hold has elapsed
  env.fireTimers();
  const dispositions = env.acksFor('viewer-b').map((a) => a.disposition);
  assert.equal(dispositions.at(-1), 'accepted', 'the replay converges to a terminal verdict within a bounded number of replays');
  assert.equal(env.acksFor('viewer-b').at(-1).reason, 'owner-acquired');
});
