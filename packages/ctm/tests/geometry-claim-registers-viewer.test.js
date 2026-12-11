'use strict';

// A second terminal viewer whose geometry claim is disposed
// 'retained' (a live OTHER owner holds the lease) still reported a real fit measurement --
// today that measurement is dropped on the floor instead of being registered as this viewer's
// dims, so the server never learns this socket's actual viewport and can't push it a correctly
// sized secondary stream. RED-only: no production code changes here.
//
// This file builds a LIVE OTHER OWNER (a second ws in session.clients, readyState 1, eligible)
// holding a committed lease, then claims from a DIFFERENT ws ('viewer-b') and asserts the viewer
// registration side effects (_recordViewerDims / _broadcastViewerRoles / _scheduleSecondaryPush /
// ack+diagnostic 'viewerRegistered') that the fix must add on every disposition that carries a real
// measurement -- not only 'accepted'.

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const handler = require('../lib/session-geometry-authority-handler');
const { maskNonCode } = require('../../../tools/lib/lint-mask');

// Matches sanitizeGeometryClaim's exactKeys shape exactly (lib/terminal-geometry-claim.js).
function makeClaimMsg(overrides = {}) {
  const base = {
    type: 'terminal-geometry-claim-v2',
    id: 's1',
    socketGeneration: 7,
    intent: 'activation',
    expectedOwnerGeneration: 1,
    measurement: {
      schemaVersion: 2, measurementId: 1, socketGeneration: 7, layoutEpoch: 1, visibilityEpoch: 1, cols: 100, rows: 30, source: 'fit',
    },
  };
  const msg = { ...base, ...overrides };
  if (overrides.measurement) msg.measurement = { ...base.measurement, ...overrides.measurement };
  return msg;
}

function makeClaimantWs(overrides = {}) {
  return {
    clientId: 'viewer-b',
    socketGeneration: 7,
    readyState: 1,
    clientBuild: {},
    viewing: new Set(['s1']),
    ...overrides,
  };
}

function makeOwnerWs(overrides = {}) {
  return {
    clientId: 'owner',
    socketGeneration: 1,
    readyState: 1,
    clientBuild: {},
    viewing: new Set(['s1']),
    ...overrides,
  };
}

// Builds a fresh fixture with a LIVE OTHER OWNER already holding the lease
// { clientId: 'owner', socketGeneration: 1, ownerGeneration: 1, measurementId: 2, layoutEpoch: 1,
//   cols: 148, rows: 44 }, satisfying every REQUIRED_DEPS entry plus the `_viewerDimensions`
// dep this file's tests observe (configure() does not reject unknown keys -- verified by reading
// requireConfigured(), which only checks REQUIRED_DEPS entries are present via `in`, never that
// `deps` has no extra keys -- so injecting `_viewerDimensions` today is harmless).
function makeEnv({ ownerClaimedAt = 0, hasSecondaryViewersAfterBroadcast = false } = {}) {
  const acks = [];
  const diagnostics = [];
  const commits = [];
  const recordViewerDimsCalls = [];
  const broadcastViewerRolesCalls = [];
  const scheduleSecondaryPushCalls = [];
  const dimsStore = new Map(); // ws -> Map(sessionId -> { cols, rows, kind })

  let lease = {
    protocolVersion: 2, clientId: 'owner', socketGeneration: 1, ownerGeneration: 1,
    measurementId: 2, layoutEpoch: 1, cols: 148, rows: 44, claimedAtMs: 0, lastInteractionAtMs: 0,
  };

  const ownerWs = makeOwnerWs();
  const session = {
    id: 's1', _ptyCols: 148, _ptyRows: 44, ptyProcess: {}, clients: [ownerWs], _hasSecondaryViewers: false,
  };
  const sessions = new Map([['s1', session]]);

  const deps = {
    _applyForcedClaimConvergence: () => null,
    _applyPrimaryPtyResize: () => true,
    _broadcastViewerRoles: (sess, id) => {
      broadcastViewerRolesCalls.push([sess, id]);
      if (hasSecondaryViewersAfterBroadcast) sess._hasSecondaryViewers = true;
    },
    _cancelGeometryRevokeGrace: () => {},
    _claimGeometryFocus: () => false,
    _clearRowsFlapDebounce: () => {},
    _commitGeometryLease: (_session, _id, nextLease) => {
      commits.push(nextLease);
      lease = nextLease;
      return { status: 'accepted' };
    },
    _executeGeometryRevokeGrace: () => {},
    _geometryDepartGraceUntil: () => 0,
    _geometryFocusClaimedAt: () => ownerClaimedAt,
    _geometryFocusClient: () => ownerWs,
    _geometryLease: () => lease,
    _geometryRevokeGraceTracker: { has: () => false },
    _lifecycleClientKind: () => 'browser',
    _providerIdFromCmd: () => 'shell',
    _ptyOutputInFlight: () => false,
    _recordTerminalGeometryClaimDiagnostic: (_sess, id, clientId, details) => {
      diagnostics.push({ id, clientId, details });
    },
    _recordViewerDims: (ws, id, cols, rows, kind) => {
      recordViewerDimsCalls.push([ws, id, cols, rows, kind]);
      if (!dimsStore.has(ws)) dimsStore.set(ws, new Map());
      dimsStore.get(ws).set(id, { cols, rows, kind });
    },
    // Will add this to REQUIRED_DEPS; harmless extra key on the current tree.
    _viewerDimensions: (ws, id) => dimsStore.get(ws)?.get(id) || null,
    _scheduleDeferredRestoreStart: () => {},
    _scheduleGeometryFocusClaim: () => {},
    _scheduleSecondaryPush: (sess, id, reason) => { scheduleSecondaryPushCalls.push([sess, id, reason]); },
    _sendTerminalGeometryClaimAckV2: (_ws, payload) => { acks.push(payload); },
    _sessionHasEligibleGeometryCandidate: () => false,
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
    commits,
    recordViewerDimsCalls,
    broadcastViewerRolesCalls,
    scheduleSecondaryPushCalls,
    session,
    ownerWs,
    dimsStore,
    lastAck: () => acks[acks.length - 1],
  };
}

test('retained disposition (live other owner, non-interaction intent) still registers viewer dims and broadcasts viewer roles', () => {
  const env = makeEnv({ hasSecondaryViewersAfterBroadcast: true });
  const ws = makeClaimantWs();
  handler.handleSessionGeometryClaim(ws, makeClaimMsg());

  const ack = env.lastAck();
  assert.equal(ack.disposition, 'retained');
  assert.equal(ack.reason, 'live-owner-retained');

  assert.equal(env.recordViewerDimsCalls.length, 1, '_recordViewerDims must be called exactly once for a retained claim');
  assert.deepEqual(env.recordViewerDimsCalls[0], [ws, 's1', 100, 30, 'measured']);

  assert.equal(env.broadcastViewerRolesCalls.length, 1, '_broadcastViewerRoles must be called exactly once');
  assert.deepEqual(env.broadcastViewerRolesCalls[0], [env.session, 's1']);

  assert.equal(env.commits.length, 0, '_commitGeometryLease must NOT be called for a retained claim');

  assert.equal(ack.viewerRegistered, true, 'ack must report viewerRegistered:true');
  const diag = env.diagnostics[env.diagnostics.length - 1];
  assert.equal(diag.details.viewerRegistered, true, 'diagnostic details must report viewerRegistered:true');

  assert.equal(env.scheduleSecondaryPushCalls.length, 1, '_scheduleSecondaryPush must fire once when _broadcastViewerRoles turns on _hasSecondaryViewers');
  assert.deepEqual(env.scheduleSecondaryPushCalls[0], [env.session, 's1', 'viewer-registered']);
});

test('(no secondary viewers): _scheduleSecondaryPush is not called when _broadcastViewerRoles leaves _hasSecondaryViewers false', () => {
  const env = makeEnv({ hasSecondaryViewersAfterBroadcast: false });
  const ws = makeClaimantWs();
  handler.handleSessionGeometryClaim(ws, makeClaimMsg());

  assert.equal(env.broadcastViewerRolesCalls.length, 1);
  assert.equal(env.session._hasSecondaryViewers, false);
  assert.equal(env.scheduleSecondaryPushCalls.length, 0, '_scheduleSecondaryPush must NOT fire when there are no secondary viewers');
});

test('(i) expectedOwnerGeneration mismatch is rejected but still registers viewer dims', () => {
  const env = makeEnv();
  const ws = makeClaimantWs();
  handler.handleSessionGeometryClaim(ws, makeClaimMsg({ expectedOwnerGeneration: 0 }));

  const ack = env.lastAck();
  assert.equal(ack.disposition, 'rejected');
  assert.equal(ack.reason, 'owner-generation-mismatch');

  assert.equal(env.recordViewerDimsCalls.length, 1, '_recordViewerDims must be called exactly once even on a mismatch rejection');
  assert.deepEqual(env.recordViewerDimsCalls[0], [ws, 's1', 100, 30, 'measured']);
  assert.equal(ack.viewerRegistered, true);
});

test('(ii) keyboard intent inside the min-hold window is never accepted, but still registers viewer dims', () => {
  const env = makeEnv({ ownerClaimedAt: Date.now() });
  const ws = makeClaimantWs();
  handler.handleSessionGeometryClaim(ws, makeClaimMsg({ intent: 'keyboard' }));

  const ack = env.lastAck();
  assert.notEqual(ack.disposition, 'accepted');
  // Record which disposition arbitration actually produced -- 'queued' (interaction-hysteresis)
  // or 'retained' are both acceptable; only 'accepted' would be wrong here.
  assert.ok(ack.disposition === 'queued' || ack.disposition === 'retained', `unexpected disposition: ${ack.disposition}`);

  assert.equal(env.recordViewerDimsCalls.length, 1, '_recordViewerDims must be called exactly once even when the interaction is queued/retained');
  assert.deepEqual(env.recordViewerDimsCalls[0], [ws, 's1', 100, 30, 'measured']);
});

test('(iii) claimant not visible is rejected without registering dims (pins today\'s behavior)', () => {
  const env = makeEnv();
  const ws = makeClaimantWs({ viewing: new Set() });
  handler.handleSessionGeometryClaim(ws, makeClaimMsg());

  const ack = env.lastAck();
  assert.equal(ack.disposition, 'rejected');
  assert.equal(ack.reason, 'not-visible');
  assert.equal(env.recordViewerDimsCalls.length, 0, '_recordViewerDims must NOT be called for a non-visible claimant');
  assert.ok(!ack.viewerRegistered, 'viewerRegistered must be falsy when nothing was registered');
});

test('owner replaying a stale measurement is rejected without registering dims (pins today\'s behavior)', () => {
  const env = makeEnv();
  const ws = makeOwnerWs();
  handler.handleSessionGeometryClaim(ws, makeClaimMsg({
    socketGeneration: 1,
    expectedOwnerGeneration: 1,
    measurement: { measurementId: 1, socketGeneration: 1 },
  }));

  const ack = env.lastAck();
  assert.equal(ack.disposition, 'rejected');
  assert.equal(ack.reason, 'measurement-stale');
  assert.equal(env.recordViewerDimsCalls.length, 0, '_recordViewerDims must NOT be called for the lease owner\'s own stale replay');
  assert.equal(env.broadcastViewerRolesCalls.length, 0);
});

test('200 identical claims register dims 200x but broadcast at most once; 200 alternating-dims claims broadcast once per change (elapsed time is diagnostic only)', () => {
  const env = makeEnv();
  const ws = makeClaimantWs();
  const t0 = Date.now();

  for (let i = 0; i < 200; i += 1) {
    handler.handleSessionGeometryClaim(ws, makeClaimMsg());
  }
  assert.equal(env.recordViewerDimsCalls.length, 200, '_recordViewerDims must be called once per claim even when the claim is idempotent');
  const broadcastsAfterIdentical = env.broadcastViewerRolesCalls.length;
  assert.ok(broadcastsAfterIdentical <= 1, `expected at most one broadcast for 200 identical claims, saw ${broadcastsAfterIdentical}`);

  // Broadcasts once per DIMS CHANGE, not once per claim: the first alternating claim (100x30)
  // repeats the grid the identical-claims loop left recorded, so it is not a change. Count changes.
  let lastCols = 100;
  let expectedChanges = 0;
  for (let i = 0; i < 200; i += 1) {
    const cols = i % 2 === 0 ? 100 : 120;
    if (cols !== lastCols) expectedChanges += 1;
    lastCols = cols;
    handler.handleSessionGeometryClaim(ws, makeClaimMsg({ measurement: { cols } }));
  }
  const t1 = Date.now();
  assert.equal(env.recordViewerDimsCalls.length, 400);
  const broadcastsFromAlternating = env.broadcastViewerRolesCalls.length - broadcastsAfterIdentical;
  assert.equal(expectedChanges, 199);
  assert.equal(broadcastsFromAlternating, expectedChanges, "broadcast count must equal the number of dims changes");
  console.log(`[perf-diagnostic] 400 geometry claims elapsed=${t1 - t0}ms`);
});

// two static pins proving the sendManualClaim ownership-ping-pong workaround is gone from the
// storm spec, and that _recordViewerDims is called before reduceRevalidateClaim in the handler
// source -- the retained-claim registration these tests prove live in
// secondary-push-fenced-primary.spec.js must happen ahead of any revalidate short-circuit.
test('the storm spec no longer contains sendManualClaim', () => {
  const specPath = path.join(__dirname, 'rendering/scenarios/secondary-push-fenced-primary.spec.js');
  const src = fs.readFileSync(specPath, 'utf8');
  assert.ok(!/sendManualClaim/.test(src), 'secondary-push-fenced-primary.spec.js must not reference sendManualClaim');
});

test('_recordViewerDims is called exactly twice in the handler, before reduceRevalidateClaim', () => {
  const handlerPath = path.join(__dirname, '../lib/session-geometry-authority-handler.js');
  const src = fs.readFileSync(handlerPath, 'utf8');
  const masked = maskNonCode(src);

  const recordViewerDimsCallRe = /_recordViewerDims\(/g;
  const recordViewerDimsIndices = [];
  let match;
  while ((match = recordViewerDimsCallRe.exec(masked))) recordViewerDimsIndices.push(match.index);
  assert.equal(recordViewerDimsIndices.length, 2, `expected exactly 2 _recordViewerDims( call sites, found ${recordViewerDimsIndices.length}`);

  const reduceRevalidateClaimIndex = masked.indexOf('reduceRevalidateClaim(');
  assert.ok(reduceRevalidateClaimIndex >= 0, 'reduceRevalidateClaim( must exist in the handler source');

  assert.ok(
    recordViewerDimsIndices[0] < reduceRevalidateClaimIndex,
    `expected the first _recordViewerDims( call (index ${recordViewerDimsIndices[0]}) before reduceRevalidateClaim( (index ${reduceRevalidateClaimIndex})`,
  );
});
