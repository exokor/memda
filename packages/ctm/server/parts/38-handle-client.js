const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const completeRestore = require('./03-complete-restore');
const pdbOwner = require('./05-db-owner');
const getHeadless = require('./08-get-headless');
const remoteTerminal = require('./13-remote-terminal');
const markServer = require('./19-mark-server');
const imageDelivery = require('./36-image-delivery');
const executeGeometry = require('./37-execute-geometry');
const apiDiagnostics = require('./58-api-diagnostics');
const PTY_RESIZE_GUARD_POLL_MS = 500;



// Sole visible+subscribed client. Null on zero or >1.
function _soleVisibleSubscribedClientId(session, sessionId) {
  if (!session || !Array.isArray(session.clients) || !sessionId) return null;
  let candidate = null, visibleCount = 0;
  for (const client of session.clients) {
    if (!client || client.readyState !== 1) continue;
    if (!pdbOwner.isSubscribed(client, sessionId)) continue;
    // ws.viewing is the only per-socket visibility truth now.
    if (!(client.viewing instanceof Set) || !client.viewing.has(sessionId)) continue;
    visibleCount += 1;
    candidate = String(client.clientId || '');
    if (visibleCount > 1) return null;
  }
  return visibleCount === 1 ? candidate : null;
}

// Choke point for convergence -- gates via shouldForceConvergence, then commits through
// _applyPrimaryPtyResize (sole mirror writer) and stamps _forcedConvergenceEpoch (once/epoch).
// Null on any gate failure or a failed/impossible resize.
function _tryForceGeometryConvergence(session, sessionId, {
  claimantId, cols, rows, measurementId, layoutEpoch, socketGeneration, activationEpoch, wedgeAgeMs = 0, recoveryMeasurement = false,
} = {}) {
  cols = Math.max(0, Number(cols) || 0);
  rows = Math.max(0, Number(rows) || 0);
  if (!session || !sessionId || !session.ptyProcess || !cols || !rows) return null;
  // A borrowed PTY is not
  // divergent -- it is exactly the width the phone asked for -- so the wedge actor must never force
  // convergence on it. The skip lives HERE, at the one call site that has both the session and the
  // verdict, rather than threaded into the pure `shouldForceConvergence` reducer (either is allowed;
  // this keeps the reducer a plain predicate over scalars). `typeof S` keeps the module usable in a
  // slice harness that evaluates this file without the S seam.
  if (typeof S === 'object' && S.geometryBorrow && typeof S.geometryBorrow.isBorrowed === 'function'
    && S.geometryBorrow.isBorrowed(session)) return null;
  const previousLease = S._geometryLease(session, sessionId);
  const forceOk = S.shouldForceConvergence({
    claimantId, claimMeasurementId: measurementId, activationEpoch,
    soleVisibleSubscribedClientId: _soleVisibleSubscribedClientId(session, sessionId),
    leaseMeasurementId: Number(previousLease?.measurementId || 0),
    hasOpenTurn: markServer._sessionHasOpenTurn(session),
    forcedConvergenceEpoch: previousLease?._forcedConvergenceEpoch, wedgeAgeMs, recoveryMeasurement,
  });
  if (!forceOk) return null;
  _clearRowsFlapDebounce(session);
  if (!_applyPrimaryPtyResize(session, sessionId, cols, rows, { site: 'forced-convergence' })) return null;
  const nextLease = S.buildForcedConvergenceLease({
    previousLease, claimantId, cols, rows, measurementId, layoutEpoch, socketGeneration, activationEpoch,
  });
  const claimant = S.sessionGeometry.findClient(session, sessionId, claimantId, socketGeneration);
  if (claimant) imageDelivery._recordViewerDims(claimant, sessionId, nextLease.cols, nextLease.rows, 'measured');
  const receipt = S._commitGeometryLease(session, sessionId, nextLease);
  if (receipt.status === 'rejected') return null;
  wsOutbound.recordSessionDiagnostic(sessionId, 'geometry-forced-convergence', {
    cols, rows, fromMeasurementId: Number(previousLease?.measurementId || 0),
    toMeasurementId: nextLease.measurementId, activationEpoch: nextLease._forcedConvergenceEpoch,
    provenance: recoveryMeasurement ? 'divergence-recovery' : undefined,
    oscillation: S.incrementForcedConvergenceOscillation(session) });
  return nextLease;
}

// Forces convergence from a rejected claim, then replays the accepted-path
// side effects (viewer dims + geometry focus). Null when the gates don't clear.
function _applyForcedClaimConvergence(session, sessionId, ws, claim, interactionIntent) {
  const lease = _tryForceGeometryConvergence(session, sessionId, {
    claimantId: String(ws.clientId || ''), cols: claim.measurement.cols, rows: claim.measurement.rows,
    measurementId: claim.measurement.measurementId, layoutEpoch: claim.measurement.layoutEpoch,
    socketGeneration: claim.socketGeneration, activationEpoch: claim.socketGeneration,
  });
  if (!lease) return null;
  const geometryFence = {
    clientId: String(ws.clientId || ''), socketGeneration: lease.socketGeneration,
    ownerGeneration: lease.ownerGeneration, measurementId: lease.measurementId,
    layoutEpoch: lease.layoutEpoch, cols: lease.cols, rows: lease.rows,
  };
  const broadcastRolesAfterAck = executeGeometry._claimGeometryFocus(ws, sessionId, `geometry-claim-v2:${claim.intent}`, {
    interaction: interactionIntent, force: true, applyGeometry: false, broadcastRoles: false, geometryFence,
  });
  return { lease, broadcastRolesAfterAck };
}

// Client-reported render diagnostics (e.g. the rows-flap attribution probe in
// index.html _recordRowsFlapDiagnostic) land in the same per-session diagnostics
// ring the server events use, so a live investigation sees client layout facts next
// to the server's resize/reflow timeline. Hardened: whitelisted event name, scalar
// fields only, bounded sizes, 1/s per session.
// Geometry claim handling is owned by sessionGeometryAuthorityHandler. It updates
// only the neutral per-session lease; bootstrap and StateSync own projection recovery.

function handleClientThemeReport(ws, msg) {
  if (!ws || !msg) return;
  const sessionId = String(msg.id || '');
  const session = S.sessions.get(sessionId);
  if (!session || !Array.isArray(session.clients) || !session.clients.includes(ws)) return;
  const color = value => (/^#[0-9a-fA-F]{6}$/.test(String(value || ''))
    ? String(value).toLowerCase()
    : null);
  const fg = color(msg.fg);
  const bg = color(msg.bg);
  const cursor = color(msg.cursor);
  if (!fg || !bg || !cursor) return;
  ws._terminalTheme = { fg, bg, cursor };
  ws._terminalThemeAt = Date.now();
  if (S._geometryFocusClient(session, sessionId) === ws || !session._terminalTheme) {
    session._terminalTheme = ws._terminalTheme;
    session._terminalThemeAt = ws._terminalThemeAt;
  }
}

// Compatibility
// decision only, pulled out of handleClientInfo so _wsMessageHandler can apply it
// pre-dispatch. Idempotent; called twice (pre-dispatch + from handleClientInfo).
function _applyClientBuildCompatibility(ws, msg) {
  ws.clientBuild = S.sanitizeClientInfo(msg);
  // The content protocol is fixed for this socket generation. A changed client-info
  // message cannot make one live surface alternate between v1 and v2 frames.
  const negotiatedFrameProtocol = S.negotiateFrameProtocol(ws.clientBuild, { enabled: true });
  if (ws.frameProtocol == null) ws.frameProtocol = negotiatedFrameProtocol;
  const protocol = S.terminalProtocolDecision(ws.clientBuild.terminalProtocol, S.TERMINAL_PROTOCOL_EPOCH);
  const clientAssetEpoch = String(ws.clientBuild.assetEpoch || '');
  // The epoch a current page reports is the one this boot SERVED: the HTML embeds
  // `__CTM_ASSET_EPOCH__` from the static handler's `staticIdentity`, which is the
  // overlay-aware S._staticAssetIdentity (server/init/01.js). Comparing against
  // S._bootStaticAssets.identity instead would call every client of an overlay install
  // stale and arm the reload nudge for a tab whose assets are current.
  const assetCompatible = !!clientAssetEpoch && clientAssetEpoch === S._staticAssetIdentity;
  ws.terminalProtocolCompatible = protocol.compatible;
  ws.terminalProtocolReason = !protocol.compatible
    ? protocol.reason
    : (!clientAssetEpoch ? 'client-asset-epoch-missing' : (assetCompatible ? 'match' : 'asset-epoch-mismatch'));
  return { protocol, clientAssetEpoch, assetCompatible };
}

function handleClientInfo(ws, msg) {
  if (!ws || !msg) return;
  const hadBuildIdentity = S.clientBuildHasDiagnosticIdentity(ws.clientBuild);
  const { protocol, clientAssetEpoch, assetCompatible } = _applyClientBuildCompatibility(ws, msg);
  if (ws.clientBuild.geometryOwnerEligible === false) {
    for (const [sessionId, session] of S.sessions) {
      if (S._geometryFocusClient(session, sessionId) !== ws) continue;
      // staleOwnerArbitration: demote the stale owner only when an eligible viewer exists to
      // hand off to. Demoting a SOLE viewer just orphans the lease and kills its in-flight
      // activation — the exact input-lock loop measured live.
      if (!imageDelivery._sessionHasEligibleGeometryCandidate(session, sessionId, ws)) {
        wsOutbound.recordSessionDiagnostic(sessionId, 'geometry-focus-owner-retained', {
          clientId: String(ws.clientId || '').slice(0, 12),
          reason: 'sole-viewer-stale-fallback',
        });
        continue;
      }
      wsOutbound.recordSessionDiagnostic(sessionId, 'geometry-focus-owner-demoted', {
        clientId: String(ws.clientId || '').slice(0, 12),
        reason: 'restart-required-stale-tab',
      });
      executeGeometry._handoffGeometryFocusAfterDeparture(session, sessionId, ws, 'stale-client-demoted');
      executeGeometry._broadcastViewerRoles(session, sessionId);
    }
  }
  if ((!protocol.compatible || !assetCompatible) && ws.readyState === 1) {
    // Arm the reload-then-close grace exactly once per socket, only for the one
    // scenario the binding rule targets (a wire-compatible client on a stale asset
    // epoch). A protocol-incompatible client is a different, unrelated failure mode.
    const _staleReloadCandidate = S._isStaleClientAssetEpochMismatch({
      protocolCompatible: protocol.compatible,
      assetCompatible,
      reason: ws.terminalProtocolReason,
    }) && !ws._staleClientReloadArmed;
    // Each reconnect is a NEW socket, so without a per-clientId budget a
    // tab whose reload never changes the epoch (HTTP-cached index.html, an extension pinning
    // old assets, mid-deploy) would be armed and closed 4012 every 30s forever while
    // planClientReload's own once-per-diskEpoch guard suppresses it from ever reloading again --
    // the paint-recovery reload-loop shape. Past the budget: no arm, plain banner, nudged:false.
    // The budget key is the tab's own identity (asset epoch + the
    // page-load stamp it resends every client-info), NOT `ws.clientId` -- that field
    // is a fresh crypto.randomUUID() per socket, so keying on it gives every reconnect a
    // virgin budget and lets `_armCountByClientId` grow one entry per socket forever.
    const _staleReloadBudget = _staleReloadCandidate
      ? S._staleClientReloadArmBudgetFor(S._staleClientReloadTabIdentityFor(ws.clientBuild))
      : null;
    const _armStaleReload = !!(_staleReloadCandidate && _staleReloadBudget.allowed);
    const _staleReloadSuppressed = _staleReloadCandidate && !_staleReloadBudget.allowed
      ? 'arm-budget'
      : '';
    if (_armStaleReload) {
      ws._staleClientReloadArmed = true;
      // Stash the timer handle so the socket's own close handler can clear it -- an
      // already-closed socket (by any OTHER path) must not leave a dangling grace timer that
      // fires later against a dead/replaced `ws`.
      ws._staleClientReloadTimer = S._armStaleClientReloadClose({
        ws,
        getDiskAssetEpoch: () => S._staticAssetIdentity,
        closeFn: (socket) => S._attributedClose(socket, {
          code: S._STALE_CLIENT_RELOAD_CLOSE_CODE,
          reason: S._STALE_CLIENT_RELOAD_CLOSE_REASON,
          initiator: 'build-skew',
          clientId: socket && socket.clientId,
        }),
      });
    }
    try {
      const advisory = protocol.compatible
        ? {
          type: 'client-update-available',
          currentEpoch: clientAssetEpoch,
          diskEpoch: S._staticAssetIdentity,
          backendRestartRequired: apiDiagnostics._appVersionBackendRestartRequired(),
          ...(_armStaleReload ? S._staleClientReloadAdvisoryFields() : {}),
        }
        : {
          type: 'terminal-protocol-incompatible',
          required: S.TERMINAL_PROTOCOL_EPOCH,
          received: Number(ws.clientBuild.terminalProtocol) || 0,
          reason: ws.terminalProtocolReason,
          requiredAssetEpoch: S._staticAssetIdentity,
          receivedAssetEpoch: clientAssetEpoch,
          backendRestartRequired: apiDiagnostics._appVersionBackendRestartRequired(),
        };
      wsOutbound._wsSend(ws, JSON.stringify(advisory));
    } catch {}
    // This mismatch
    // used to nudge-and-say-nothing to ctm.log — a tab can be
    // CURRENT and still hit `asset-epoch-mismatch`, and there is no attach row to disprove
    // the wrong-but-plausible "stale bundle" guess. No sessionId is reachable at this
    // per-client (not per-session) site; fall back to a subscribed session if one exists,
    // else the literal string 'global'.
    const _skewSessionIds = [...pdbOwner.attachedSessionIds(ws, { limit: 8 })];
    if (!_skewSessionIds.length) _skewSessionIds.push('global');
    for (const _skewSessionId of _skewSessionIds) {
      wsOutbound.recordSessionDiagnostic(_skewSessionId, 'client-build-skew', S.buildClientBuildSkewDetails({
        clientAssetEpoch: clientAssetEpoch.slice(0, 16),
        requiredAssetEpoch: String(S._staticAssetIdentity || '').slice(0, 16),
        reason: ws.terminalProtocolReason,
        clientId: ws.clientId,
        nudged: _armStaleReload,
        nudgeSuppressed: _staleReloadSuppressed,
      }));
    }
  }
  const hasBuildIdentity = S.clientBuildHasDiagnosticIdentity(ws.clientBuild);
  if (hasBuildIdentity && !hadBuildIdentity && !ws._clientBuildInfoAnnounced) {
    ws._clientBuildInfoAnnounced = true;
    _recordClientBuildInfoDiagnostics(ws);
  }
}

function _requireCompatibleTerminalProtocol(ws, messageType, msg = null) {
  if (ws && ws.terminalProtocolCompatible === true) return true;
  // EVERY refused create gets its own id back,
  // so the browser's pending "Starting…" settles instead of waiting out its TTL.
  if (ws && ws.readyState === 1 && messageType === 'create') {
    try {
      wsOutbound._wsSend(ws, JSON.stringify({ type: 'error', code: 'terminal_protocol_incompatible', id: String(msg && msg.id || '').slice(0, 200), machine: String(msg && msg.machine || '').slice(0, 160), message: 'CTM was updated — reload this page, then start the session again.' }));
    } catch (error) { console.warn(`[create-ingress] refusal send failed: ${error && error.message}`); }
  }
  if (ws && ws.readyState === 1 && !ws._terminalProtocolMismatchSent) {
    ws._terminalProtocolMismatchSent = true;
    try {
      wsOutbound._wsSend(ws, JSON.stringify({
        type: 'terminal-protocol-incompatible',
        required: S.TERMINAL_PROTOCOL_EPOCH,
        received: Number(ws.clientBuild && ws.clientBuild.terminalProtocol) || 0,
        reason: ws.terminalProtocolReason || 'client-epoch-missing',
        blockedMessage: String(messageType || '').slice(0, 40),
        requiredAssetEpoch: S._staticAssetIdentity,
        receivedAssetEpoch: String(ws.clientBuild && ws.clientBuild.assetEpoch || ''),
        backendRestartRequired: apiDiagnostics._appVersionBackendRestartRequired(),
      }));
    } catch {}
  }
  return false;
}

function _wsClientAsset(ws) {
  return S.clientBuildAsset(ws && ws.clientBuild) || null;
}

function _clientAttachDiagnosticStore(session) {
  if (!session._clientAttachDiagAt) session._clientAttachDiagAt = Object.create(null);
  S.pruneClientAttachDiagnosticStore(session._clientAttachDiagAt, 256);
  return session._clientAttachDiagAt;
}

function _recordClientBuildInfoDiagnostics(ws) {
  if (!ws) return;
  const details = S.clientBuildDiagnosticDetails(ws.clientBuild || {});
  if (!Object.keys(details).length) return;
  const now = Date.now();
  const clientId = ws.clientId || 'unknown';
  const sessionIds = pdbOwner.attachedSessionIds(ws, { limit: 8 });
  for (const sessionId of sessionIds) {
    const session = S.sessions.get(sessionId);
    if (!session || !Array.isArray(session.clients) || !session.clients.includes(ws)) continue;
    const store = _clientAttachDiagnosticStore(session);
    store[String(clientId)] = now;
    wsOutbound.recordSessionDiagnostic(sessionId, 'client-build-info', {
      clientId: String(clientId).slice(0, 120),
      connectedAt: String(ws.connectedAt || '').slice(0, 120),
      ...details,
    });
  }
}

function _recordClientAttachDiagnostic(session, sessionId, ws) {
  if (!session || !sessionId || !ws) return;
  const now = Date.now();
  const clientId = ws.clientId || 'unknown';
  const store = _clientAttachDiagnosticStore(session);
  const hasBuildIdentity = S.clientBuildHasDiagnosticIdentity(ws.clientBuild);
  const rateKey = hasBuildIdentity ? clientId : `${clientId}:nobuild`;
  const windowMs = hasBuildIdentity ? 5 * 60 * 1000 : 60 * 1000;
  if (!S.markClientAttachDiagnosticDue(store, rateKey, now, windowMs)) return;
  wsOutbound.recordSessionDiagnostic(sessionId, 'client-attach', {
    clientId: String(clientId).slice(0, 120),
    connectedAt: String(ws.connectedAt || '').slice(0, 120),
    ...S.clientBuildDiagnosticDetails(ws.clientBuild || {}),
  });
}

function handleSecondarySnapshotRetry(ws, msg) {
  if (!msg || !msg.id || !ws || ws.readyState !== 1) return;
  const session = S.sessions.get(msg.id);
  if (!session || !Array.isArray(session.clients) || !session.clients.includes(ws)) return;
  if (!pdbOwner.isSubscribed(ws, msg.id)) return;
  const attempt = Number(msg.attempt || 0);
  const dirtyGeneration = Number(msg.dirtyGeneration || 0);
  const currentDirtyGeneration = Number(session._outputBudgetDirtyGeneration || 0);
  if (Number(msg.socketGeneration || 0) !== Number(ws.socketGeneration || 0)) return;
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > 3) return;
  if (!Number.isInteger(dirtyGeneration) || dirtyGeneration < 0
      || !Number.isInteger(currentDirtyGeneration)
      || dirtyGeneration !== currentDirtyGeneration) return;
  const arbitration = S._viewerArbitration(session, msg.id);
  if (!arbitration.secondaries.some(viewer => viewer.ws === ws)) return;
  if (!(ws._secondarySnapshotRetryState instanceof Map)) ws._secondarySnapshotRetryState = new Map();
  const now = Date.now();
  const decision = S.reduceSecondarySnapshotRetry(ws._secondarySnapshotRetryState.get(msg.id), {
    attempt,
    dirtyGeneration,
    currentDirtyGeneration,
    now,
    minIntervalMs: 1000,
    capacityAvailable: ws._secondarySnapshotRetryState.has(msg.id)
      || ws._secondarySnapshotRetryState.size < 64,
  });
  if (!decision.accepted) return;
  ws._secondarySnapshotRetryState.delete(msg.id);
  ws._secondarySnapshotRetryState.set(msg.id, decision.state);
  wsOutbound.recordSessionDiagnostic(msg.id, 'secondary-snapshot-retry', { attempt, dirtyGeneration });
  executeGeometry._scheduleSecondaryPush(session, msg.id, 'secondary-recovery-retry');
}

// The client reports what it BELIEVES about terminal authority; this joins it against what the
// server KNOWS and names every field the two disagree about (lib/terminal-authority-divergence.js),
// even while input still works, so drift is visible before a freeze rather than only after.
function _recordTerminalAuthorityReport(ws, session, sessionId, details) {
  let lease = S._geometryLease(session, sessionId);
  S.devFaultApi.applyLeaseBeliefDesyncIfArmed({
    sessionId,
    lease,
    revokeLease: previous => S._revokeGeometryLease(session, sessionId, previous),
    recordDiagnostic: wsOutbound.recordSessionDiagnostic,
    clientId: ws?.clientId,
  });
  lease = S._geometryLease(session, sessionId);
  S.devFaultApi.applyMeasurementSkewIfArmed({
    sessionId,
    lease,
    commitLease: next => S._commitGeometryLease(session, sessionId, next),
    recordDiagnostic: wsOutbound.recordSessionDiagnostic,
    clientId: ws?.clientId,
  });
  lease = S._geometryLease(session, sessionId);
  const record = null;
  const verdict = S.diffTerminalAuthority({
    leaseOwnerClientId: lease?.clientId || null,
    ownerGeneration: lease ? Number(lease.ownerGeneration || 0) : null,
    measurementId: lease ? Number(lease.measurementId || 0) : null,
    cols: Number(session?._ptyCols || 0) || null,
    rows: Number(session?._ptyRows || 0) || null,
    activationEpoch: record ? Number(record.activationEpoch || 0) : null,
    activationPhase: record ? String(record.phase || '') : null,
    ptyAlive: remoteTerminal._isLiveTerminalSession(session),
  }, {
    clientId: String(ws?.clientId || ''),
    believesOwnsLease: details.believesOwnsLease === true,
    ownerGeneration: Number.isFinite(Number(details.ownerGeneration)) ? Number(details.ownerGeneration) : null,
    measurementId: Number.isFinite(Number(details.measurementId)) ? Number(details.measurementId) : null,
    cols: Number(details.cols) || null,
    rows: Number(details.rows) || null,
    activationEpoch: Number.isFinite(Number(details.activationEpoch)) ? Number(details.activationEpoch) : null,
    activationPhase: details.activationPhase ? String(details.activationPhase).slice(0, 32) : null,
    inputEnabled: details.inputEnabled === true,
  }); if (verdict.divergences.length) { const _authorityTruth = { ownerGeneration: lease ? Number(lease.ownerGeneration || 0) : null, leaseOwnerClientId: lease?.clientId || null, measurementId: lease ? Number(lease.measurementId || 0) : null, cols: Number(session?._ptyCols || 0) || null, rows: Number(session?._ptyRows || 0) || null, activationEpoch: record ? Number(record.activationEpoch || 0) : null, activationPhase: record ? String(record.phase || '') : null }; session._authorityVerdictSerial = Math.max(0, Number(session._authorityVerdictSerial) || 0) + 1; executeGeometry._sendAuthorityVerdictV2(ws, sessionId, verdict.fields, _authorityTruth, session._authorityVerdictSerial); } // Verdict carries the SAME server-side values the diff above compared -- no new reads.
  // Tracker runs on EVERY report
  // (healthy ends the run); actionable predicate + duration-tier ladder + full rationale live in
  // lib/wedge-remediation-precondition.js — this site only wires the side-effecting closures.
  const clientIdStr = String(ws?.clientId || '');
  const _wedgeAgeMs = S.recordDivergenceAndAge(session, clientIdStr, verdict.fields);
  const leaseOwnerMatches = (lease?.clientId || '') === clientIdStr;
  // ONE driver (the reconciler); outcomes: converge (grid divergence), route-rebootstrap (route dead), observed.
  const blockerStr = String(details.blocker || '');
  const lockedSinceMs = Number(details.lockedSinceMs) || 0;
  const remediationNow = Date.now();
  const remediationDeferred = S.activationRemediationDeferred(record, remediationNow);
  const wedgeObservation = S._wedgeConsecutiveTracker.observe(clientIdStr, sessionId, {
    actionable: !remediationDeferred && S.computeWedgeActionable(details), lockedSinceMs, now: remediationNow,
  });
  const _lastClientMessageAgeMs = Math.max(0, Date.now() - Number(ws?.lastClientHealthBeatAt || ws?.connectedAtMs || Date.now())); // Beat, not lastClientMessageAt (self-refreshed by THIS report)
  if (!remediationDeferred) S._authorityReportReconcilerDispatch({
    ws, session, sessionId, details, record, lease, verdict, clientIdStr, wedgeAgeMs: _wedgeAgeMs,
    leaseOwnerMatches, wedgeObservation, lockedSinceMs, lastClientMessageAgeMs: _lastClientMessageAgeMs, ptyAlive: remoteTerminal._isLiveTerminalSession(session),
  });
  if (!verdict.divergences.length && !verdict.lockedWithoutDivergence) return;
  wsOutbound.recordSessionDiagnostic(sessionId, 'terminal-authority-divergence', {
    wedged: verdict.wedged,
    lockedWithoutDivergence: verdict.lockedWithoutDivergence,
    // readOnly is the SERVER's verdict —
    // does this socket hold input authority over the current lease? The client's own word is kept as
    // clientReadOnly so a disagreement is visible in one row (live: readOnly:false while
    // blocker=read_only).
    readOnly: !S.validateGeometryInputAuthority(lease, {
      clientId: clientIdStr,
      socketGeneration: Number(ws?.socketGeneration || 0),
      focusOwnerMatches: S._geometryFocusClient(session, sessionId) === ws,
    }).ok,
    clientReadOnly: details.readOnly === true,
    inputEnabled: details.inputEnabled === true,
    blocker: blockerStr.slice(0, 40),
    fields: verdict.fields.join(','),
    // Both sides of every disagreement, so a diagnosis needs no second round trip.
    detail: verdict.divergences
      .map((d) => `${d.field}:${d.server}!=${d.client}`).join(' ').slice(0, 240),
    leaseOwnerMatches, leaseOwnerPresent: Boolean(lease?.clientId), reconcilable: S._isAuthorityAdoptReconcilable(verdict.fields), // Honest -- derived from ADOPT_RULES, true iff every diverged field has a non-exempt rule
    ptyAlive: remoteTerminal._isLiveTerminalSession(session),
    // The client has shipped lockedMs for a while; the server never consumed it
    // anywhere, so a duration-based diagnosis always had to be reverse-engineered from a stream
    // of separate rows. Persisted here so one row carries the whole story.
    lockedSinceMs,
  });
}
function handleClientDiag(ws, msg) { return S._clientDiagHandler(ws, msg); }

function handleClientErrorRollup(ws, msg) {
  const now = Date.now();
  const lastAt = Number(ws._lastClientErrorRollupAt) || 0;
  if (lastAt && now - lastAt < 5000) return;
  ws._lastClientErrorRollupAt = now;
  for (const row of S.normalizeClientErrorRollup(msg)) {
    const error = new Error(row.message || row.name);
    error.name = row.name;
    if (row.stackHead) error.stack = row.stackHead;
    S.errorSink.report(`client:${row.kind}`, error, { occurrences: row.count });
  }
}

// "Output in flight" keys on RAW byte recency (_lastRawPtyOutputAt, stamped in both
// onData paths before any classification). The classified lastPtyActivity is wrong
// for this purpose: every client resize arms a 7s UI-refresh suppression window that
// hides genuine streaming output, which would read as "quiet" exactly when a flap
// storm is underway. Raw recency also covers post-redraw repaints — a SIGWINCH is
// dangerous whenever ANY bytes are flowing. lastPtyActivity remains as a fallback
// for restored sessions that predate the raw stamp.
function _ptyOutputInFlight(session, now = Date.now()) {
  const last = Math.max(Number(session?._lastRawPtyOutputAt || 0), Number(session?.lastPtyActivity || 0));
  return last > 0 && (now - last) < S.streamResizePolicy.DEFAULTS.realQuietMs;
}

// The actual primary-path PTY+headless resize (extracted from handleResize so the
// deferred apply shares one implementation). Returns false when the PTY raced exit.
// `site`/`intent` name the caller for the report-only `pty-resize-applied`
// diagnostic -- fired once per actual SIGWINCH, never per no-op proposal.
function _applyPrimaryPtyResize(session, sessionId, cols, rows, { site, intent } = {}) {
  // While the phone borrows the
  // terminal's columns, EVERY caller but the borrow's own two sites is absorbed here -- the borrow
  // records the (cols, rows) the server must restore instead, and nothing is written. This is the
  // file's one PTY+mirror writer, so the gate has to be its FIRST statement: a statement above it
  // could settle a size the phone never asked for and leave the borrow's restore target stale.
  // `typeof S` keeps the slice-eval harnesses green (tests/pty-resize-guard.test.js and
  // tests/headless-fingerprint-memo-resize.test.js evaluate this function without the S seam).
  if (typeof S === 'object' && S.geometryBorrow && typeof S.geometryBorrow.gate === 'function'
    && S.geometryBorrow.gate(session, sessionId, cols, rows, site)) return true;
  const ptyDimsChanged = session._ptyCols !== cols || session._ptyRows !== rows;
  if (ptyDimsChanged) {
    try {
      session.ptyProcess.resize(cols, rows);
      session._ptyCols = cols;
      session._ptyRows = rows;
      session._lastViewerProvokeAt = Date.now(); // SIGWINCH repaint = viewer-provoked output
      wsOutbound.recordSessionDiagnostic(sessionId, 'pty-resize-applied', S.buildPtyResizeAppliedDetail({ site, cols, rows, intent }));
    } catch (e) {
      // PTY fd already closed or detached from a tty — happens when a
      // session exits in the same tick as a client resize message.
      // EBADF / ENOTTY:  generic libc errors when fd is closed/not-a-tty.
      // `ioctl(N) failed`: node-pty's UnixTerminal.resize wraps the TIOCSWINSZ
      // syscall and rethrows this exact phrasing on EBADF; without catching it
      // the whole CTM process [FATAL]-crashes when one PTY race-exits.
      if (e.message && (
        e.message.includes('EBADF')
        || e.message.includes('ENOTTY')
        || /ioctl\(\d+\) failed/.test(e.message)
      )) return false;
      throw e;
    }
  }
  // Keep headless terminal in sync so snapshots have correct dimensions. Repeated same-dims
  // proposals are an end-to-end no-op; otherwise each one reaches the worker and used to force
  // another keyframe even though neither terminal changed.
  if (session._mirrorCols !== cols || session._mirrorRows !== rows) {
    session._mirrorCols = cols;
    session._mirrorRows = rows;
    S.headlessWorker.postMessage({ type: 'resize', sessionId, cols, rows });
  }
  // When dims change, the last heartbeat fp was measured at the OLD dims, so the
  // client's reconcile dims-guard would skip forever. An idle session never
  // produces the new output that would otherwise arm the output-quiet timer (or
  // its eligibility gate on _outputBytesCounter), so a resize on an idle session
  // used to leave the client re-asserting the same dims forever. Invalidate the
  // stale memo bucket and fire the fingerprint heartbeat NOW, at the mirror's real
  // (already-updated) dims -- the output-quiet schedule below is kept too, purely
  // for its one-shot confirming re-probe of a session that is genuinely idle.
  if (ptyDimsChanged) {
    getHeadless._invalidateHeadlessFingerprintMemo(sessionId);
    completeRestore._refreshSessionFingerprint(session).catch(() => {});
    completeRestore._scheduleFingerprintRefreshAfterOutputQuiet(session);
    // PTY width moved → secondaries' last snapshots are now stale; refresh them.
    if (session._hasSecondaryViewers) executeGeometry._scheduleSecondaryPush(session, sessionId, 'primary-resize');
  }
  _syncHeadlessEmitClamp(session, sessionId); // PTY caught up to the client ⇒ release any bottom-anchor clamp
  return true;
}

// The outcome object is confirmed unchanged —
// {applied, at, cols, rows, reason} already ships. `reason` additionally documents the
// 'child-not-listening' value the resume gate will start returning (no first-draw evidence yet, so a
// probe was suppressed rather than written) — this change adds the enum entry and the
// session._resumeProbeUndelivCount counter that reads it (see scheduleEvidenceProbe in
// lib/resume-session-coordinator.js), but does NOT implement the gate that produces it; that is
// another change's gate. Until it lands, this reason is never actually returned, so probeUndeliv stays honestly
// 0 on every [resume] line.
/**
 * @returns {{
 *   applied: boolean,        // resize actually written to the pty
 *   at: number,              // Date.now() of the write, 0 if not applied
 *   cols: number, rows: number,
 *   reason: 'ok' | 'no-pty' | 'bad-dims' | 'resize-failed' | 'child-not-listening' | 'geometry_borrowed',
 * }}
 */
function _probeResumeEvidence(session) {
  const cols = Number(session?._ptyCols) || 0;
  const rows = Number(session?._ptyRows) || 0;
  const generation = Number(session?._launchPlanGeneration || 0);
  const at = Date.now();
  if (!session?.ptyProcess) {
    return { applied: false, at, cols, rows, reason: 'no-pty' };
  }
  if (cols < 2 || rows < 1) {
    return { applied: false, at, cols, rows, reason: 'bad-dims' };
  }
  // While the phone borrows the
  // terminal's columns, this probe must not write at all. The borrow gate WOULD absorb the write, but
  // not before recording `cols - 1` as the desktop's restore target — so the pane would come back one
  // column narrow — and the probe would still count itself applied. Suppressed instead: the same
  // "not applied" shape, a reason of its own, and no counter bump. `typeof S` keeps the slice-eval
  // harness (tests/resume-evidence-probe-server.test.js) green — it evaluates this function with no
  // `S` seam.
  if (typeof S === 'object' && S.geometryBorrow && typeof S.geometryBorrow.isBorrowed === 'function'
    && S.geometryBorrow.isBorrowed(session)) {
    return { applied: false, at, cols, rows, reason: 'geometry_borrowed' };
  }
  if (!_applyPrimaryPtyResize(session, session.id, cols - 1, rows, { site: 'resume-evidence-probe', intent: 'probe' })) {
    return { applied: false, at, cols, rows, reason: 'resize-failed' };
  }
  session._resumeEvidenceProbes = Math.max(0, Number(session._resumeEvidenceProbes) || 0) + 1;
  session._resumeLastProbeAt = at;
  const restore = setTimeout(() => {
    const current = S.sessions.get(session.id);
    if (
      current !== session
      || !session.ptyProcess
      || Number(session._launchPlanGeneration || 0) !== generation
    ) return;
    try { _applyPrimaryPtyResize(session, session.id, cols, rows, { site: 'resume-evidence-probe-restore', intent: 'restore' }); }
    catch (error) {
      S.errorSink.report('resume-evidence-probe:restore', error, { sessionId: session.id });
    }
  }, 50);
  if (restore && typeof restore.unref === 'function') restore.unref();
  return { applied: true, at, cols, rows, reason: 'ok' };
}

// Bottom-anchor the headless state-sync emit while a primary rows-only SHRINK resize is HELD. During the
// hold the PTY/mirror stays TALLER than the (already-shrunk) client, so a top-aligned full-height frame
// pushes the agent's bottom-pinned composer past the client's last row, where xterm CUP-clamps every write
// onto the bottom row and the composer renders blank (the "running Claude composer is blank, reflow won't
// fix" bug). Forward the held target as the worker's emitClampRows so it emits only the bottom N rows
// (composer kept, client paints 1:1); clear it (0) once the PTY catches up. Posts only on a real change (the
// worker keyframes on each change). Strictly the rows-only flap signature: a cols change applies quickly via
// width arbitration and must not be bottom-anchored. Inverse of the client-side orphanRowsToClear.
function _syncHeadlessEmitClamp(session, sessionId) {
  if (!session) return;
  const pend = session._pendingPtyResize;
  const clamp = S.bottomAnchorClampRows({
    ptyCols: Number(session._ptyCols || 0),
    ptyRows: Number(session._ptyRows || 0),
    pendCols: pend ? Number(pend.cols || 0) : 0,
    pendRows: pend ? Number(pend.rows || 0) : 0,
  });
  if (clamp === Number(session._headlessEmitClampRows || 0)) return; // unchanged → no worker churn
  session._headlessEmitClampRows = clamp;
  try { S.headlessWorker.postMessage({ type: 'set-emit-clamp', sessionId, rows: clamp }); } catch {}
}

// Queue a primary resize while output is in flight. Returns true when deferred (the
// caller must NOT touch the PTY or headless). Bounce-backs to the current PTY dims
// cancel any pending resize outright — the oscillation costs zero SIGWINCHes.
// Scoped to AGENT TUIs: only ink/ratatui-style agents re-emit unerasable output on
// SIGWINCH. Plain shell PTYs (bash, vim, htop) handle SIGWINCH natively and need it
// immediately — holding theirs just makes a window resize feel broken.
function _deferPrimaryPtyResizeIfStreaming(session, sessionId, cols, rows, source, origin = {}) {
  if (!session || !session.ptyProcess) return false;
  const providerId = session._providerId || completeRestore._providerIdFromCmd(session.cmd || '');
  if (!providerId || providerId === 'shell') return false;
  const curCols = Number(session._ptyCols || 0);
  const curRows = Number(session._ptyRows || 0);
  if (!curCols || !curRows) return false; // no baseline yet (fresh spawn) — apply now
  if (cols === curCols && rows === curRows) {
    if (session._pendingPtyResize) {
      session._pendingPtyResize = null;
      _syncHeadlessEmitClamp(session, sessionId); // bounce back to PTY dims ⇒ release the clamp
      wsOutbound.recordSessionDiagnostic(sessionId, 'pty-resize-bounce-cancel', { cols, rows, source });
    }
    return false; // no-op for the PTY; the normal path skips the resize anyway
  }
  if (!_ptyOutputInFlight(session) && !session._pendingPtyResize) return false; // idle — apply now
  const prev = session._pendingPtyResize;
  const rowsFlapQueuedAt = Number(origin.rowsFlapQueuedAt)
    || Number(session._pendingRowsFlap?.queuedAt)
    || 0;
  session._pendingPtyResize = {
    cols, rows, source,
    geometryFence: origin.geometryFence || null,
    // Coalescing keeps the FIRST queue time so max-hold bounds total wait.
    queuedAt: prev ? prev.queuedAt : rowsFlapQueuedAt || Date.now(),
    flapMaxHoldMs: prev?.flapMaxHoldMs
      || (rowsFlapQueuedAt ? S.ROWS_FLAP_MAX_HOLD_MS : 0),
  };
  _syncHeadlessEmitClamp(session, sessionId); // held shrink ⇒ bottom-anchor emit so the composer stays visible
  wsOutbound.recordSessionDiagnostic(sessionId, 'pty-resize-deferred-streaming', {
    cols, rows, source, ptyCols: curCols, ptyRows: curRows,
  });
  _armPtyResizeGuard(session, sessionId);
  return true;
}

function _validateDeferredGeometryFence(session, sessionId, pending, trigger) {
  if (!pending?.geometryFence) return true;
  const verdict = S.validateGeometryFence(S._geometryLease(session, sessionId), pending.geometryFence);
  if (verdict.ok) return true;
  wsOutbound.recordSessionDiagnostic(sessionId, 'terminal-geometry-fenced', {
    operation: 'deferred-resize',
    reason: String(verdict.reason || 'lease-changed').slice(0, 40),
    trigger: String(trigger || 'deferred').slice(0, 32),
    ownerGeneration: Number(pending.geometryFence.ownerGeneration || 0),
    measurementId: Number(pending.geometryFence.measurementId || 0),
    cols: Number(pending.cols || 0),
    rows: Number(pending.rows || 0),
  });
  return false;
}

function _armPtyResizeGuard(session, sessionId) {
  if (session._ptyResizeGuardTimer) return;
  const poll = () => {
    session._ptyResizeGuardTimer = null;
    const live = S.sessions.get(sessionId);
    if (live !== session || !session.ptyProcess || !session._pendingPtyResize) {
      session._pendingPtyResize = null;
      return;
    }
    const p = session._pendingPtyResize;
    const now = Date.now();
    const paintWs = S._geometryFocusClient(session, sessionId) || session._primaryWs;
    const contentPaintAt = Number(paintWs?._lastAppliedStateSyncReceiptAt || 0);
    const verdict = S.streamResizePolicy.action({
      now,
      queuedAt: p.queuedAt,
      lastOutputAt: Math.max(Number(session._lastRawPtyOutputAt || 0), Number(session.lastPtyActivity || 0)),
      streaming: false, // output recency (lastOutputAt) is the streaming signal here
      proposal: { cols: p.cols, rows: p.rows },
      applied: { cols: Number(session._ptyCols || 0), rows: Number(session._ptyRows || 0) },
      visibleActive: S.CTM_PAINT_STALE_RELEASE_ENABLED
        && !!paintWs
        && paintWs.focused === sessionId,
      paintStaleMs: contentPaintAt > 0 ? Math.max(0, now - contentPaintAt) : 0,
      paintStaleSince: contentPaintAt,
      paintStaleReleasedEpisode: Number(session._streamResizePaintStaleReleasedEpisode || 0),
      flapMaxHoldMs: Number(p.flapMaxHoldMs) || S.streamResizePolicy.DEFAULTS.flapMaxHoldMs,
      currentViewport: session._lastClientFence
        && { cols: Number(session._lastClientFence.viewportCols) || 0, rows: Number(session._lastClientFence.viewportRows) || 0 },
    });
    if (verdict.action === 'drop') {
      session._pendingPtyResize = null;
      _syncHeadlessEmitClamp(session, sessionId); // held resize dropped ⇒ release the clamp
      wsOutbound.recordSessionDiagnostic(sessionId, 'pty-resize-deferred-drop', { cause: verdict.cause });
      return;
    }
    if (verdict.action === 'apply') {
      session._pendingPtyResize = null;
      if (!_validateDeferredGeometryFence(session, sessionId, p, 'stream-guard')) {
        _syncHeadlessEmitClamp(session, sessionId);
        return;
      }
      if (verdict.cause === 'paint-stale-release') {
        session._streamResizePaintStaleReleasedEpisode = Number(verdict.episode || 0);
      }
      wsOutbound.recordSessionDiagnostic(sessionId, 'pty-resize-deferred-apply', {
        cols: p.cols, rows: p.rows, cause: verdict.cause, heldMs: Date.now() - p.queuedAt, source: p.source,
      });
      _applyPrimaryPtyResize(session, sessionId, p.cols, p.rows, { site: 'deferred-guard-apply' });
      return;
    }
    session._ptyResizeGuardTimer = setTimeout(poll, PTY_RESIZE_GUARD_POLL_MS);
    if (session._ptyResizeGuardTimer.unref) session._ptyResizeGuardTimer.unref();
  };
  session._ptyResizeGuardTimer = setTimeout(poll, PTY_RESIZE_GUARD_POLL_MS);
  if (session._ptyResizeGuardTimer.unref) session._ptyResizeGuardTimer.unref();
}

// Called from the turn-settle output-quiet callback (_scheduleTurnSettleCleanSnapshotAfterOutputQuiet).
// _armPtyResizeGuard's own poll only applies a held resize once StreamResizePolicy sees DEEP raw-PTY
// quiet (flapQuietMs, 15s) or the 10-minute max-hold — a long streaming turn can go minutes without
// that much raw silence even while turn-settle output-quiet windows (a much shorter per-provider
// debounce) fire repeatedly. Use one of those windows as "quiet enough" via the narrower
// turnSettleQuietResizeAction gate instead, so a small pending resize can't outlive the turn.
function _maybeApplyDeferredResizeOnOutputQuiet(session) {
  if (!session) return;
  const sessionId = session.id;
  executeGeometry._resumeQueuedGeometryClaimOnOutputQuiet(session, sessionId);
  if (!session._pendingPtyResize || !session.ptyProcess) return;
  if (S.sessions.get(sessionId) !== session) { session._pendingPtyResize = null; return; }
  const p = session._pendingPtyResize;
  const verdict = S.turnSettleQuietResizeAction({
    now: Date.now(),
    queuedAt: p.queuedAt,
    proposal: { cols: p.cols, rows: p.rows },
    applied: { cols: Number(session._ptyCols || 0), rows: Number(session._ptyRows || 0) },
    minHoldMs: S.streamResizePolicy.DEFAULTS.flapMinHoldMs,
  });
  if (verdict.action === 'drop') {
    session._pendingPtyResize = null;
    _syncHeadlessEmitClamp(session, sessionId); // held resize dropped ⇒ release the clamp
    wsOutbound.recordSessionDiagnostic(sessionId, 'pty-resize-deferred-drop', { cause: verdict.cause, trigger: 'output-quiet' });
    return;
  }
  if (verdict.action === 'apply') {
    const heldMs = Date.now() - p.queuedAt;
    // The client may have already converged back onto the PTY grid (or the pend may be a
    // long-stale rows-only micro-flap) by the time this quiet-window release fires — re-check
    // against the CURRENT PTY grid before applying a possibly-obsolete correction.
    const flapDecision = S.rowsFlapResizeDecision({
      reqCols: p.cols, reqRows: p.rows,
      ptyCols: Number(session._ptyCols || 0), ptyRows: Number(session._ptyRows || 0),
    });
    const release = S.deferredResizeReleaseDecision({ flapAction: flapDecision.action, heldMs });
    if (release.action === 'drop') {
      session._pendingPtyResize = null;
      _syncHeadlessEmitClamp(session, sessionId); // dropped ⇒ release any bottom-anchor clamp
      wsOutbound.recordSessionDiagnostic(sessionId, 'deferred-resize-dropped-converged', {
        cols: p.cols, rows: p.rows, cause: release.cause, staleMs: release.cause === 'stale' ? heldMs : undefined,
      });
      return;
    }
    session._pendingPtyResize = null;
    if (!_validateDeferredGeometryFence(session, sessionId, p, 'output-quiet')) {
      _syncHeadlessEmitClamp(session, sessionId);
      return;
    }
    wsOutbound.recordSessionDiagnostic(sessionId, 'pty-resize-deferred-apply', {
      cols: p.cols, rows: p.rows, cause: verdict.cause, heldMs, source: p.source,
      trigger: 'output-quiet',
    });
    _applyPrimaryPtyResize(session, sessionId, p.cols, p.rows, { site: 'deferred-output-quiet-apply' });
  }
}

function _clearRowsFlapDebounce(session) {
  if (!session) return;
  if (session._rowsFlapDebounceTimer) {
    clearTimeout(session._rowsFlapDebounceTimer);
    session._rowsFlapDebounceTimer = null;
  }
  session._pendingRowsFlap = null;
}

// Fire the trailing edge of a rows-only micro-flap debounce: the client stopped
// jittering, so apply the settled dims to the PTY exactly once. Re-validate against
// the CURRENT PTY grid (it may have moved via a genuine resize during the window),
// and if output resumed in the meantime hand off to the streaming defer machinery
// rather than SIGWINCHing into a live turn.
function _fireRowsFlapDebounce(session, sessionId) {
  if (!session) return;
  session._rowsFlapDebounceTimer = null;
  const pend = session._pendingRowsFlap;
  session._pendingRowsFlap = null;
  if (!pend) return;
  if (S.sessions.get(sessionId) !== session || !session.ptyProcess) return;
  if (!_validateDeferredGeometryFence(session, sessionId, pend, 'rows-flap')) return;
  if (session._waitingForInput || session._exited || session._closing) {
    if (session._rowsFlapAbandonedQueuedAt !== pend.queuedAt) {
      session._rowsFlapAbandonedQueuedAt = pend.queuedAt;
      wsOutbound.recordSessionDiagnostic(sessionId, 'rows-flap-debounce-abandoned', {
        reason: session._exited || session._closing ? 'session-terminating' : 'waiting-for-input',
        heldMs: Date.now() - (Number(pend.queuedAt) || Date.now()),
      });
    }
    return;
  }
  const decision = S.rowsFlapResizeDecision({
    reqCols: pend.cols, reqRows: pend.rows,
    ptyCols: Number(session._ptyCols || 0), ptyRows: Number(session._ptyRows || 0),
    pendingQueuedAt: Number(pend.queuedAt) || 0,
    now: Date.now(),
    maxHoldMs: S.ROWS_FLAP_MAX_HOLD_MS,
  });
  if (decision.action === 'noop') return; // settled back onto the current grid — nothing to do
  if (_ptyOutputInFlight(session)
      && _deferPrimaryPtyResizeIfStreaming(
        session,
        sessionId,
        pend.cols,
        pend.rows,
        'rows-flap-settle',
        { rowsFlapQueuedAt: pend.queuedAt, geometryFence: pend.geometryFence || null },
      )) {
    return; // a turn reopened during the settle window → let the stream policy own it
  }
  wsOutbound.recordSessionDiagnostic(sessionId, 'rows-flap-debounce-applied', {
    cols: pend.cols, rows: pend.rows, heldMs: Date.now() - (Number(pend.queuedAt) || Date.now()),
  });
  _applyPrimaryPtyResize(session, sessionId, pend.cols, pend.rows, { site: 'rows-flap-debounce-applied' });
}

// Idle-path guard against the resume-time rows-only chrome-height jitter (see
// lib/rows-flap-debounce). Returns
// true when the resize was absorbed into the trailing-edge debounce (the caller must
// NOT apply it now); false when it is a genuine resize the caller should apply.
// AGENT TUIs only — a plain shell PTY needs its SIGWINCH immediately.
function _maybeDebounceRowsFlapResize(session, sessionId, cols, rows, origin = {}) {
  if (!S.CTM_ROWS_FLAP_DEBOUNCE_ENABLED) return false;
  if (!session || !session.ptyProcess) return false;
  const providerId = session._providerId || completeRestore._providerIdFromCmd(session.cmd || '');
  if (!providerId || providerId === 'shell') return false;
  const pending = session._pendingRowsFlap;
  const decision = S.rowsFlapResizeDecision({
    reqCols: cols, reqRows: rows,
    ptyCols: Number(session._ptyCols || 0), ptyRows: Number(session._ptyRows || 0),
    pendingQueuedAt: pending ? Number(pending.queuedAt) || 0 : 0,
    now: Date.now(),
    maxHoldMs: S.ROWS_FLAP_MAX_HOLD_MS,
  });
  if (decision.action === 'noop') {
    // Bounced back onto the current PTY grid — the oscillation cancelled itself. Drop
    // the pending settle and let the caller's normal (no-op) apply path run.
    _clearRowsFlapDebounce(session);
    return false;
  }
  if (decision.action === 'apply-now') {
    // Genuine resize (cols change / large delta) or a flap that outlived max-hold.
    _clearRowsFlapDebounce(session);
    return false;
  }
  // decision.action === 'debounce' — a rows-only micro-flap. (Re)arm the settle timer.
  session._pendingRowsFlap = {
    cols, rows,
    geometryFence: origin.geometryFence || null,
    queuedAt: pending ? Number(pending.queuedAt) || Date.now() : Date.now(),
  };
  if (session._rowsFlapDebounceTimer) clearTimeout(session._rowsFlapDebounceTimer);
  const now = Date.now();
  if (now - Number(session._rowsFlapArmedDiagnosticAt || 0) >= 1000) {
    session._rowsFlapArmedDiagnosticAt = now;
    wsOutbound.recordSessionDiagnostic(sessionId, 'rows-flap-debounce-armed', {
      cols, rows, ptyRows: Number(session._ptyRows || 0), deltaRows: decision.deltaRows,
    });
  }
  const heldMs = Date.now() - session._pendingRowsFlap.queuedAt;
  const remainingMs = Math.max(0, S.ROWS_FLAP_MAX_HOLD_MS - heldMs);
  session._rowsFlapDebounceTimer = setTimeout(
    () => _fireRowsFlapDebounce(session, sessionId),
    Math.min(S.ROWS_FLAP_DEBOUNCE_MS, remainingMs),
  );
  if (session._rowsFlapDebounceTimer.unref) session._rowsFlapDebounceTimer.unref();
  return true;
}
exports._soleVisibleSubscribedClientId = _soleVisibleSubscribedClientId;
exports._tryForceGeometryConvergence = _tryForceGeometryConvergence;
exports._applyForcedClaimConvergence = _applyForcedClaimConvergence;
exports.handleClientThemeReport = handleClientThemeReport;
exports._applyClientBuildCompatibility = _applyClientBuildCompatibility;
exports.handleClientInfo = handleClientInfo;
exports._requireCompatibleTerminalProtocol = _requireCompatibleTerminalProtocol;
exports._wsClientAsset = _wsClientAsset;
exports._clientAttachDiagnosticStore = _clientAttachDiagnosticStore;
exports._recordClientBuildInfoDiagnostics = _recordClientBuildInfoDiagnostics;
exports._recordClientAttachDiagnostic = _recordClientAttachDiagnostic;
exports.handleSecondarySnapshotRetry = handleSecondarySnapshotRetry;
exports._recordTerminalAuthorityReport = _recordTerminalAuthorityReport;
exports.handleClientDiag = handleClientDiag;
exports.handleClientErrorRollup = handleClientErrorRollup;
exports._ptyOutputInFlight = _ptyOutputInFlight;
exports._applyPrimaryPtyResize = _applyPrimaryPtyResize;
exports._probeResumeEvidence = _probeResumeEvidence;
exports._syncHeadlessEmitClamp = _syncHeadlessEmitClamp;
exports._deferPrimaryPtyResizeIfStreaming = _deferPrimaryPtyResizeIfStreaming;
exports._validateDeferredGeometryFence = _validateDeferredGeometryFence;
exports._armPtyResizeGuard = _armPtyResizeGuard;
exports._maybeApplyDeferredResizeOnOutputQuiet = _maybeApplyDeferredResizeOnOutputQuiet;
exports._clearRowsFlapDebounce = _clearRowsFlapDebounce;
exports._fireRowsFlapDebounce = _fireRowsFlapDebounce;
exports._maybeDebounceRowsFlapResize = _maybeDebounceRowsFlapResize;
