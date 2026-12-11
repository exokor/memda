// @test-inputs: ../lib/ws/lifecycle.js ../lib/ws-router.js ../lib/restore-window-verdict.js ../lib/session-geometry-authority-handler.js ../lib/terminal-attach-geometry.js
'use strict';

// (issue A, second mode) — a hub `wake` that reaches the box INSIDE its boot restore window
// must be HELD and answered when the session is restored, never refused with session_not_found.
//
// THE FAILURE: a hub `wake` that reaches the box inside its boot restore window is refused with
// session_not_found, so that viewer never goes live. The hub sends `wake` exactly once per
// viewer-link open (lib/remote-machine-link-helpers.js), so a refusal there is terminal for that
// view: the page stays not-live with no click to recover.
//
// This is the SAME race lib/terminal-attach-geometry.js#handleTerminalBootstrap already resolves
// through the restore-window verdict (tests/terminal-bootstrap-restore-window.test.js).
// extends that verdict with a held-wake list and reuses it from lib/ws/lifecycle.js#handleWake.
//
// A wake for a restore-window-pending id is answered `pending` (no refusal line), and when the
// session is announced restored the SAME start path runs once and the final `started` result is
// sent to that socket.
// The restore window ends without the id -> exactly one `session_not_found` refusal (and its
// diagnostic line).
// An id that is not restore-window-pending keeps today's immediate refusal, byte-for-byte.
// A socket closed before the restore drops its held entry with no send.
// Bounded — at most one held wake per (id, socket) — and exactly one final result per held wake.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const lifecycle = require('../lib/ws/lifecycle');
const { dispatchWs } = require('../lib/ws-router');
const { createRestoreWindowVerdict } = require('../lib/restore-window-verdict');
const geometryAuthority = require('../lib/session-geometry-authority-handler');
const attachGeometry = require('../lib/terminal-attach-geometry');

const settle = () => new Promise((resolve) => setImmediate(resolve));

// WsRouter rejects a duplicate type registration, so `register()` runs once per process while
// `configure()` runs per test (the same convention as tests/lifecycle-wake-refusal.test.js).
let registered = false;
function ensureRegistered() {
  if (!registered) { lifecycle.register(); registered = true; }
}

function openWs() { return { readyState: 1, clientId: 'c1' }; }

// A real verdict module wired to recording deps, plus the lifecycle deps that bind handleWake to it —
// so the wake is dispatched through the actual ws-router into the actual handleWake, not a copy.
function makeHarness({ wakeLifecycleSession } = {}) {
  const calls = { wsSend: [], visibility: [], attach: [], failed: [], wake: [] };
  const verdict = createRestoreWindowVerdict({
    wsSend: (ws, payload, opts) => { calls.wsSend.push({ ws, payload, opts }); },
    sendStateSyncVisibility: (id) => { calls.visibility.push(id); },
    recordClientAttachDiagnostic: (session, id, ws) => { calls.attach.push({ session, id, ws }); },
    sendTerminalBootstrapFailed: (ws, id, reason, retryable) => { calls.failed.push({ ws, id, reason, retryable }); },
    wakeLifecycleSession: (id, opts) => {
      calls.wake.push({ id, opts });
      return wakeLifecycleSession ? wakeLifecycleSession(id, opts) : Promise.resolve(true);
    },
  });
  const sessions = new Map();
  const sent = [];
  const ctx = {
    ws: openWs(),
    getSession: (id) => sessions.get(String(id)) || null,
    send: (raw) => { sent.push(JSON.parse(raw)); },
  };
  lifecycle.configure({
    sessionOwnerDecision: () => ({ ok: true }),
    ownerDecisionInvalidRequest: () => false,
    emitOwnerMismatchDiagnostic: () => {},
    wakeLifecycleSession: () => Promise.resolve(false),
    lifecycleClientKind: () => 'desktop',
    restoreWindowPending: (id) => verdict.restoreWindowPending(id, true),
    retainRestoreWake: (id, ws, opts) => verdict.retainRestoreWake(id, ws, opts),
  });
  ensureRegistered();
  return { verdict, calls, sessions, sent, ctx };
}

// Capture every console.log line so a case can assert the refusal diagnostic did / did not fire.
function captureLogs(run) {
  const logs = [];
  const original = console.log;
  console.log = (...args) => { logs.push(args.join(' ')); };
  try {
    return { logs, result: run() };
  } finally {
    console.log = original;
  }
}

test('a wake for a restore-pending id is answered pending (no refusal), then announce runs the start once and sends started', async () => {
  const harness = makeHarness();
  const id = 'abcdef01-0000-4000-8000-000000000001';
  harness.verdict.fillRestorePendingIds([id]);

  // Dispatch through the real router under a console.log spy (no refusal line may be printed).
  const logs = [];
  const original = console.log;
  console.log = (...args) => { logs.push(args.join(' ')); };
  try {
    await dispatchWs(harness.ctx, { type: 'wake', id });
  } finally {
    console.log = original;
  }

  assert.deepEqual(harness.sent, [
    { type: 'session-lifecycle-result', action: 'wake', id, ok: true, status: 'pending' },
  ], 'the held wake is acked with the existing pending reply');
  assert.equal(logs.filter((line) => /wake refused/.test(line)).length, 0, 'a held wake logs no refusal line');
  assert.equal(harness.verdict.restoreHeldWakes.get(id).length, 1, 'the wake is held for the id');

  // The box reaches the session during the restore loop -> the held wake runs the same start path.
  const session = { id, clients: [] };
  harness.sessions.set(id, session);
  harness.verdict.announceRestoredSessionLive(session, id, 'adopted');
  await settle();
  await settle();

  assert.equal(harness.calls.wake.length, 1, 'wakeLifecycleSession runs exactly once');
  assert.deepEqual(harness.calls.wake[0], { id, opts: { source: 'remote-activate', clientKind: 'desktop' } });
  const finals = harness.calls.wsSend.filter((c) => c.payload.action === 'wake');
  assert.deepEqual(finals.map((c) => c.payload), [
    { type: 'session-lifecycle-result', action: 'wake', id, ok: true, status: 'started' },
  ], 'exactly one final `started` result reaches the held socket');
  assert.deepEqual(finals[0].opts, { class: 'interactive', channel: 'lifecycle', sessionId: id });
  assert.equal(harness.verdict.restoreHeldWakes.has(id), false, 'the held entry is consumed');
});

// (failure arm): a held wake whose start returns false sends the failure reply, and a recorded
// restore failure still rides it (same shape as a live wake).
test('a held wake whose start fails sends failed, carrying the recorded restore failure code', async () => {
  const harness = makeHarness({ wakeLifecycleSession: () => Promise.resolve(false) });
  const id = 'abcdef01-0000-4000-8000-000000000002';
  harness.verdict.fillRestorePendingIds([id]);
  await dispatchWs(harness.ctx, { type: 'wake', id });

  const session = { id, clients: [], _lastRestoreFailure: { code: 'context_unavailable', message: 'Could not prepare the session launch.' } };
  harness.sessions.set(id, session);
  harness.verdict.announceRestoredSessionLive(session, id, 'adopted');
  await settle();
  await settle();

  assert.deepEqual(harness.calls.wsSend.filter((c) => c.payload.action === 'wake').map((c) => c.payload), [
    {
      type: 'session-lifecycle-result', action: 'wake', id, ok: false, status: 'failed',
      code: 'context_unavailable', error: 'Could not prepare the session launch.',
    },
  ]);
});

test('the restore window ending without the id answers the held wake with one session_not_found refusal', async () => {
  const harness = makeHarness();
  const id = 'abcdef01-0000-4000-8000-000000000003';
  harness.verdict.fillRestorePendingIds([id]);
  await dispatchWs(harness.ctx, { type: 'wake', id });
  assert.equal(harness.verdict.restoreHeldWakes.get(id).length, 1);

  let logs;
  ({ logs } = captureLogs(() => harness.verdict.clearAtRestoreEnd()));

  const refusals = harness.calls.wsSend.filter((c) => c.payload.action === 'wake' && c.payload.code === 'session_not_found');
  assert.deepEqual(refusals.map((c) => c.payload), [
    { type: 'session-lifecycle-result', action: 'wake', id, ok: false, code: 'session_not_found' },
  ], 'exactly one terminal refusal');
  assert.equal(logs.filter((line) => /wake refused .*code=session_not_found/.test(line)).length, 1, 'the diagnostic line is emitted once');
  assert.equal(harness.verdict.restoreHeldWakes.size, 0, 'nothing lingers past the restore');
});

test('an id that is not restore-window-pending keeps today\'s immediate refusal byte-for-byte', async () => {
  // restoreWindowPending is false (id outside the startup set / restore not in progress).
  const calls = { wake: 0, retained: 0 };
  const sessions = new Map();
  const sent = [];
  const ctx = {
    ws: openWs(),
    getSession: (id) => sessions.get(String(id)) || null,
    send: (raw) => { sent.push(JSON.parse(raw)); },
  };
  lifecycle.configure({
    sessionOwnerDecision: () => ({ ok: true }),
    ownerDecisionInvalidRequest: () => false,
    emitOwnerMismatchDiagnostic: () => {},
    wakeLifecycleSession: () => Promise.resolve(false),
    lifecycleClientKind: () => 'desktop',
    restoreWindowPending: () => false,
    retainRestoreWake: () => { calls.retained += 1; return true; },
  });
  ensureRegistered();

  let logs = [];
  const original = console.log;
  console.log = (...args) => { logs.push(args.join(' ')); };
  try {
    await dispatchWs(ctx, { type: 'wake', id: 'abcdef01-0000-4000-8000-0000000000ff' });
  } finally {
    console.log = original;
  }

  assert.deepEqual(sent, [
    { type: 'session-lifecycle-result', action: 'wake', id: 'abcdef01-0000-4000-8000-0000000000ff', ok: false, code: 'session_not_found' },
  ], 'the exact refusal reply, and nothing held');
  assert.equal(calls.retained, 0, 'nothing is held for a non-pending id');
  assert.equal(logs.filter((line) => /wake refused id=/.test(line)).length, 1, 'the existing refusal line still fires');
});

test('a socket closed before the restore drops its held entry with no send', async () => {
  const harness = makeHarness();
  const id = 'abcdef01-0000-4000-8000-000000000004';
  harness.verdict.fillRestorePendingIds([id]);
  await dispatchWs(harness.ctx, { type: 'wake', id });
  assert.equal(harness.verdict.restoreHeldWakes.get(id).length, 1);

  harness.ctx.ws.readyState = 3; // closed after the hold
  harness.verdict.dropAwaitingSocket(harness.ctx.ws);
  assert.equal(harness.verdict.restoreHeldWakes.has(id), false, 'the closed socket\'s held entry is dropped');

  const session = { id, clients: [] };
  harness.sessions.set(id, session);
  harness.verdict.announceRestoredSessionLive(session, id, 'adopted');
  await settle();
  await settle();
  assert.equal(harness.calls.wake.length, 0, 'no start runs for a dropped held wake');
  assert.equal(harness.calls.wsSend.filter((c) => c.payload.action === 'wake').length, 0, 'no send to a closed socket');
});

// (bounded + exactly-once)
test('at most one held wake per (id, socket), and exactly one final result even if the restore ends after the announce', async () => {
  const harness = makeHarness();
  const id = 'abcdef01-0000-4000-8000-000000000005';
  harness.verdict.fillRestorePendingIds([id]);

  assert.equal(harness.verdict.retainRestoreWake(id, harness.ctx.ws, { clientKind: 'desktop' }), true);
  assert.equal(harness.verdict.retainRestoreWake(id, harness.ctx.ws, { clientKind: 'desktop' }), false, 'a second wake for the same (id, socket) is a no-op');
  assert.equal(harness.verdict.restoreHeldWakes.get(id).length, 1);

  const session = { id, clients: [] };
  harness.sessions.set(id, session);
  harness.verdict.announceRestoredSessionLive(session, id, 'adopted');
  await settle();
  await settle();
  // The restore then ends (the id is already restored) -- no second result, no refusal.
  harness.verdict.clearAtRestoreEnd();
  await settle();

  const finals = harness.calls.wsSend.filter((c) => c.payload.action === 'wake');
  assert.equal(finals.length, 1, 'exactly one final result per held wake');
  assert.equal(finals[0].payload.status, 'started');
  assert.equal(harness.calls.wake.length, 1);
});

// ---------------------------------------------------------------------------------------------
// The SAME restore-window race, for the two handlers that were never converted --
// `session-geometry-authority-handler.handleSessionGeometryClaim` (a viewer whose link re-opens
// during the restore window still sends its geometry claim; it was answered
// `terminal-geometry-claim-ack-v2 reason=session-not-found`) and `terminal-attach-geometry.handleAttach`
// (answered `{type:'error', message:'Session not found'}`). Both must RETAIN the socket and send no
// terminal refusal; the insertion seam is what re-drives the client.
// ---------------------------------------------------------------------------------------------

const CLAIM_ID = 'abcdef01-0000-4000-8000-000000000010';

// A verdict wired to recording deps (the retained-socket bookkeeping is the real module, not a copy).
function makeRestoreVerdict() {
  const calls = { wsSend: [], visibility: [], attach: [], failed: [] };
  const verdict = createRestoreWindowVerdict({
    wsSend: (ws, payload, opts) => { calls.wsSend.push({ ws, payload, opts }); },
    sendStateSyncVisibility: (id) => { calls.visibility.push(id); },
    recordClientAttachDiagnostic: (session, id, ws) => { calls.attach.push({ session, id, ws }); },
    sendTerminalBootstrapFailed: (ws, id, reason, retryable) => { calls.failed.push({ ws, id, reason, retryable }); },
    wakeLifecycleSession: () => Promise.resolve(true),
  });
  return { verdict, calls };
}

// The full REQUIRED_DEPS key set (configure() validates it) plus the two restore-window deps, named
// exactly as server/init/14.js injects them for the converted handlers. No value here is reached on
// the restore-window path: the handler returns before arbitration touches any of them.
function makeGeometryDeps({ sessions, verdict, acks }) {
  const noop = () => {};
  return {
    _applyForcedClaimConvergence: () => null, _applyPrimaryPtyResize: () => true, _broadcastViewerRoles: noop,
    _cancelGeometryRevokeGrace: noop, _claimGeometryFocus: () => false, _clearRowsFlapDebounce: noop,
    _commitGeometryLease: () => ({ status: 'accepted' }), _executeGeometryRevokeGrace: noop,
    _geometryDepartGraceUntil: () => 0, _geometryFocusClaimedAt: () => 0, _geometryFocusClient: () => null,
    _geometryLease: () => null, _geometryRevokeGraceTracker: { has: () => false },
    _lifecycleClientKind: () => 'desktop', _providerIdFromCmd: () => 'claude', _ptyOutputInFlight: () => false,
    _recordTerminalGeometryClaimDiagnostic: noop, _recordViewerDims: noop, _scheduleDeferredRestoreStart: noop,
    _scheduleGeometryFocusClaim: noop, _scheduleSecondaryPush: noop,
    _sendTerminalGeometryClaimAckV2: (ws, details) => { acks.push(details); },
    _sessionHasEligibleGeometryCandidate: () => false, _viewerDimensions: () => null,
    CTM_FRESH_PROCESS_ADOPT_ENABLED: false, CTM_FRESH_PROCESS_ADOPT_MS: 0,
    CTM_QUEUED_GRID_COMMIT_ESCALATE_ENABLED: false, CTM_TERMINAL_GEOMETRY_CLAIM_V2_ENABLED: true,
    GEOMETRY_OWNER_MIN_HOLD_MS: 0, getSession: (id) => sessions.get(String(id)) || null,
    isSubscribed: () => false, isSecondaryViewer: () => false, recordSessionDiagnostic: noop,
    _restoreWindowPending: (id) => verdict.restoreWindowPending(id, true),
    _retainRestoreAwaitingSocket: (id, ws) => verdict.retainRestoreAwaitingSocket(id, ws),
  };
}

function makeClaimMsg({ id, socketGeneration = 1, intent = 'activation', expectedOwnerGeneration = 0, measurementId = 1, cols = 80, rows = 24 } = {}) {
  return {
    type: 'terminal-geometry-claim-v2', id, socketGeneration, intent, expectedOwnerGeneration,
    measurement: { schemaVersion: 2, measurementId, socketGeneration, layoutEpoch: 1, visibilityEpoch: 1, cols, rows, source: 'fit' },
  };
}

const RESTORED_WAKE_READY = [{ type: 'session-wake-ready', id: CLAIM_ID, phase: 'restored', source: 'adopted' }];

// (geometry claim)
test('a geometry claim for a restore-window-pending id is retained (no terminal ack); announce puts the socket in clients with session-wake-ready', () => {
  const { verdict, calls } = makeRestoreVerdict();
  const sessions = new Map();
  const acks = [];
  geometryAuthority.configure(makeGeometryDeps({ sessions, verdict, acks }));
  verdict.fillRestorePendingIds([CLAIM_ID]);
  const ws = { readyState: 1, clientId: 'c1', socketGeneration: 1 };

  const outcome = geometryAuthority.handleSessionGeometryClaim(ws, makeClaimMsg({ id: CLAIM_ID }));

  assert.deepEqual(acks, [], 'no terminal geometry-claim ack is sent for a restore-window-pending id');
  assert.deepEqual(outcome, { disposition: 'restore-starting', reason: 'restore-starting' });
  assert.equal(verdict.restoreAwaitingSockets.get(CLAIM_ID)?.has(ws), true, 'the claiming socket is retained');

  // The restore loop reaches the id -> the insertion/announce seam runs.
  const session = { id: CLAIM_ID, clients: [] };
  sessions.set(CLAIM_ID, session);
  verdict.announceRestoredSessionLive(session, CLAIM_ID, 'adopted');

  assert.equal(session.clients.includes(ws), true, 'the retained socket joins session.clients');
  assert.deepEqual(calls.wsSend.map((c) => c.payload), RESTORED_WAKE_READY, 'it receives session-wake-ready phase:restored');
  assert.equal(verdict.restoreAwaitingSockets.has(CLAIM_ID), false, 'nothing lingers after the announce');
});

// (attach)
test('an attach for a restore-window-pending id is retained (no error frame); announce puts the socket in clients with session-wake-ready', async () => {
  const { verdict, calls } = makeRestoreVerdict();
  const sessions = new Map();
  const frames = [];
  attachGeometry.configure({
    sessions,
    _wsSend: (ws, raw) => { frames.push(JSON.parse(raw)); },
    _restoreWindowPending: (id) => verdict.restoreWindowPending(id, true),
    _retainRestoreAwaitingSocket: (id, ws) => verdict.retainRestoreAwaitingSocket(id, ws),
  });
  verdict.fillRestorePendingIds([CLAIM_ID]);
  const ws = { readyState: 1, clientId: 'c1' };

  await attachGeometry.handleAttach(ws, { type: 'attach', id: CLAIM_ID });

  assert.deepEqual(frames, [], 'no Session-not-found error frame for a restore-window-pending id');
  assert.equal(verdict.restoreAwaitingSockets.get(CLAIM_ID)?.has(ws), true, 'the attaching socket is retained');

  const session = { id: CLAIM_ID, clients: [] };
  sessions.set(CLAIM_ID, session);
  verdict.announceRestoredSessionLive(session, CLAIM_ID, 'adopted');

  assert.equal(session.clients.includes(ws), true, 'the retained socket joins session.clients');
  assert.deepEqual(calls.wsSend.map((c) => c.payload), RESTORED_WAKE_READY, 'it receives session-wake-ready phase:restored');
});

// (both handlers: an id outside the startup set keeps today's refusal byte-for-byte)
test('an id that is NOT restore-window-pending keeps today\'s geometry-claim and attach refusals', async () => {
  const { verdict } = makeRestoreVerdict();
  const sessions = new Map();
  const acks = [];
  geometryAuthority.configure(makeGeometryDeps({ sessions, verdict, acks }));
  const ws = { readyState: 1, clientId: 'c1', socketGeneration: 1 };
  const unknown = 'beefbeef-0000-4000-8000-0000000000ff';

  geometryAuthority.handleSessionGeometryClaim(ws, makeClaimMsg({ id: unknown }));
  assert.equal(acks.length, 1, 'exactly one refusal ack');
  assert.equal(acks[0].disposition, 'rejected');
  assert.equal(acks[0].reason, 'session-not-found');
  assert.equal(verdict.restoreAwaitingSockets.size, 0, 'nothing is retained for a non-pending id');

  const frames = [];
  attachGeometry.configure({
    sessions,
    _wsSend: (ws2, raw) => { frames.push(JSON.parse(raw)); },
    _restoreWindowPending: (id) => verdict.restoreWindowPending(id, true),
    _retainRestoreAwaitingSocket: () => true,
  });
  await attachGeometry.handleAttach(ws, { type: 'attach', id: unknown });
  assert.deepEqual(frames, [{ type: 'error', message: 'Session not found', id: unknown }], 'the exact error frame, and nothing retained');
});
