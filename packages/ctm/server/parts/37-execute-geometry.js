const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const completeRestore = require('./03-complete-restore');
const cachedSnapshot = require('./35-cached-snapshot');
const imageDelivery = require('./36-image-delivery');
const handleClient = require('./38-handle-client');
const phandleKill = require('./39-handle-kill');
const restoreIdentity = require('./45-restore-identity');
const GEOMETRY_OWNER_MIN_HOLD_MS = 10_000;
const GEOMETRY_OWNER_DEPART_GRACE_MS = 30_000;
const GEOMETRY_REVOKE_GRACE_MS = 15000;
const SECONDARY_PUSH_DEBOUNCE_MS = 100;
const SECONDARY_PUSH_MIN_INTERVAL_MS = 1000;
const SECONDARY_PUSH_ACK_TIMEOUT_MS = 5000;
const PRIMARY_HANDOFF_IDLE_MS = 1500;



// Serialize the session's headless mirror at the requested authority grid
// (resize first, then serialize — the worker processes FIFO so the reply
// reflects those dimensions). Legacy secondary-viewer mode passes a viewer
// grid; PTY-grid mode always passes the current PTY grid.
function _serializeSessionSnapshotAtDims(
  sessionId,
  cols,
  rows,
  scrollbackRows,
  timeoutMs = 5000,
  source = 'snapshot-at-dims',
) {
  return new Promise((resolve) => {
    const session = S.sessions.get(sessionId);
    if (!session) { resolve(null); return; }
    try { if (typeof session._flushHeadlessFeed === 'function') session._flushHeadlessFeed(); } catch {}
    const reqId = `secsnap-${String(sessionId).slice(0, 8)}-${++S._scrollbackSnapshotReqSeq}`;
    let done = false, timer = null;
    const onMsg = (resp) => {
      if (!resp || resp.type !== 'serialized' || resp.requestId !== reqId) return;
      finish(resp && resp.data ? resp : null);
    };
    const finish = (v) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      try { S.headlessWorker.off('message', onMsg); } catch {}
      resolve(v);
    };
    timer = setTimeout(() => finish(null), timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    S.headlessWorker.on('message', onMsg);
    try {
      if (cols > 0 && rows > 0) S.headlessWorker.postMessage({ type: 'resize', sessionId, cols, rows });
      S.headlessWorker.postMessage({ type: 'serialize', sessionId, requestId: reqId, scrollback: scrollbackRows });
      // `cols`/`rows` are a projection grid, not a new geometry authority. Restore the
      // mirror in the same FIFO batch so an activation that captured the old PTY grid
      // cannot strand live state-sync there after the PTY adopts a measured viewer grid.
      restoreIdentity._restoreMirrorToPtyGridAfterSerialize(session, sessionId, { cols, rows }, source);
    } catch { finish(null); }
  });
}
function _scheduleSecondaryPush(session, sessionId, reason) {
  if (!session || !session._hasSecondaryViewers) { if (S.serverConfig.CTM_DEBUG_SECPUSH && session) console.warn(`[secsched] ${sessionId.slice(0,6)} reason=${reason} SKIP hasSecondary=${!!(session&&session._hasSecondaryViewers)}`); return; }
  if (session._secondaryPushTimer) { if (S.serverConfig.CTM_DEBUG_SECPUSH) console.warn(`[secsched] ${sessionId.slice(0,6)} reason=${reason} coalesced`); return; } // coalesce a burst into one push
  session._secondaryPushTimer = setTimeout(() => {
    session._secondaryPushTimer = null;
    _pushSecondarySnapshots(session, sessionId, reason).catch(() => {});
  }, SECONDARY_PUSH_DEBOUNCE_MS);
  if (session._secondaryPushTimer && typeof session._secondaryPushTimer.unref === 'function') {
    session._secondaryPushTimer.unref();
  }
}
// Delivery-path reset: _fenceClient/_unfenceClient (and ws._invalidBaseline/_fencedAt/
// _fenceTrials) are deleted -- the fan-out no longer reads the fence (planFrameFanout dropped its
// invalid-baseline gate), so it was pure vestigial bookkeeping: the watchdog-generation
// fence, the fence-breaker sweep, and the dev-fault force-client-fence route were its only
// remaining writers/sweepers and are all deleted with it.
// With no elected primary, secondary
// pushes go ONLY to viewers this server has already told they are secondary (ws._sessionRole, set by
// _notifyViewerRole). _broadcastViewerRoles never demotes without a primary, so a viewer still holding
// client role 'primary' would apply a secondary-push as an ordinary restore while also applying the
// live stream (live: a past session). The 30 s owner-departure grace
// (_handoffGeometryFocusAfterDeparture, 'owner-departed-grace') legitimately has no primary and must
// keep reflowing the remaining, already-told secondaries -- hence the guard lives here, not in arbitrate.
// The primary is NEVER a recipient, fenced
// or not -- a fenced primary is repaired by a keyframe grant instead (see `_pushSecondarySnapshots`).
function _secondaryPushRecipients(arb, sessionId) {
  const told = (row) => row.ws?._sessionRole?.get?.(sessionId) === 'secondary';
  const base = arb.primaryWs ? arb.secondaries.slice() : arb.secondaries.filter(told);
  // Never the primary, fenced or not.
  // A fenced primary is repaired by a keyframe grant (see _pushSecondarySnapshots), never by a
  // viewer-grid snapshot. The former `_invalidBaseline` fallback pushed the PRIMARY at its own stale
  // grid 10/s (live: a past session): the composer vanished and the mirror flapped repeatedly.
  return base.filter((row) => row.ws !== arb.primaryWs);
}
// Pure
// per-push accounting for the 10 s summary window, factored out of `_pushSecondarySnapshots`
// so it is testable without vm-slicing the whole (async, many-deps) push function. Checks the
// window's age BEFORE counting the current push -- a push that lands at/after the 10 s mark
// flushes the PRIOR window's totals and starts a fresh one that includes only itself.
function _noteSecondaryPushWindow(session, sessionId, { recipients, primaryWs, grids, reason, now, budgeted }) {
  const nowTs = now == null ? Date.now() : Number(now);
  let window = session._secondaryPushWindow;
  let flushed = null;
  if (window && (nowTs - window.startedAt) >= 10000) {
    flushed = {
      windowMs: nowTs - window.startedAt,
      pushes: window.pushes,
      primaryRecipients: window.primaryRecipients,
      grids: [...window.grids],
      reasons: [...window.reasons],
      budgeted: window.budgeted,
    };
    window = null;
  }
  if (!window) {
    window = { startedAt: nowTs, pushes: 0, primaryRecipients: 0, grids: new Set(), reasons: new Set(), budgeted: 0 };
  }
  window.pushes += 1;
  for (const recipient of (recipients || [])) {
    if (recipient.ws === primaryWs) window.primaryRecipients += 1;
  }
  for (const grid of (grids || [])) window.grids.add(grid);
  if (reason) window.reasons.add(reason);
  // Push budget: recipients this push skipped because their per-socket
  // budget didn't admit them (see admitSecondaryPush in _pushSecondarySnapshots).
  window.budgeted += Number(budgeted) || 0;
  session._secondaryPushWindow = window;
  return { flushed };
}
async function _pushSecondarySnapshots(session, sessionId, reason) {
  if (!S.sessions.has(sessionId) || S.sessions.get(sessionId) !== session) return;
  if (session._secondaryPushInFlight) { session._secondaryPushAgain = true; if (S.serverConfig.CTM_DEBUG_SECPUSH) console.warn(`[secpush] ${sessionId.slice(0,6)} reason=${reason} INFLIGHT-defer`); return; }
  const arb = S._viewerArbitration(session, sessionId);
  if (S.serverConfig.CTM_DEBUG_SECPUSH) console.warn(`[secpush] ${sessionId.slice(0,6)} reason=${reason} secondaries=${arb.secondaries.length} primary=${arb.primaryCols}x${arb.primaryRows}`);
  const recipients = _secondaryPushRecipients(arb, sessionId);
  // Delivery-path reset: the fenced-primary special case (a fenced primary gets a
  // keyframe grant instead of a secondary push) is deleted with the client fence -- there is no
  // more fenced state to check.
  if (!recipients.length) return;
  const primaryCols = session._ptyCols || arb.primaryCols || 0;
  const primaryRows = session._ptyRows || arb.primaryRows || 0;
  const nowMs = Date.now();
  // Push budget: admit each recipient socket independently -- a recipient
  // that is over its 1 s/unacked budget is skipped from this push's fan-out entirely (never
  // moved off the grid rules above, just held back from THIS wave).
  let budgetedOut = 0;
  const admittedRecipients = [];
  for (const v of recipients) {
    const entry = v.ws?._secondaryPushLedger?.get(sessionId);
    const decision = S.admitSecondaryPush({
      entry, now: nowMs,
      minIntervalMs: SECONDARY_PUSH_MIN_INTERVAL_MS,
      ackTimeoutMs: SECONDARY_PUSH_ACK_TIMEOUT_MS,
    });
    if (decision.admit) admittedRecipients.push(v);
    else budgetedOut += 1;
  }
  // Distinct secondary grids → one serialize per grid, fanned out to its viewers.
  const byGrid = new Map();
  for (const v of admittedRecipients) {
    // The fence never selects the grid. PTY-grid mode serializes every secondary at the PTY grid.
    const cols = S.CTM_SNAPSHOT_PTY_GRID_ENABLED ? primaryCols : v.cols;
    const rows = S.CTM_SNAPSHOT_PTY_GRID_ENABLED ? primaryRows : v.rows;
    const key = cols + 'x' + rows;
    if (!byGrid.has(key)) byGrid.set(key, { cols, rows, wss: [] });
    byGrid.get(key).wss.push(v.ws);
  }
  // Coalesce per-push accounting into a 10 s summary instead of
  // logging every push -- a fenced-primary storm can push dozens of times a second.
  const { flushed: secondaryPushSummary } = _noteSecondaryPushWindow(session, sessionId, {
    recipients,
    primaryWs: arb.primaryWs,
    grids: [...byGrid.keys()],
    reason,
    now: nowMs,
    budgeted: budgetedOut,
  });
  if (secondaryPushSummary) {
    wsOutbound.recordSessionDiagnostic(sessionId, 'secondary-push-summary', secondaryPushSummary);
    console.log(`[secondary-push] summary session=${String(sessionId).slice(0, 8)} pushes=${secondaryPushSummary.pushes} primary=${secondaryPushSummary.primaryRecipients} budgeted=${secondaryPushSummary.budgeted} grids=${secondaryPushSummary.grids.join(',')} reasons=${secondaryPushSummary.reasons.join(',')} windowMs=${secondaryPushSummary.windowMs}`);
  }
  // Every recipient budgeted out — no serialize needed at all (the whole point of the
  // budget is skipping the headless mirror-resize/serialize cost, not just the send).
  if (!admittedRecipients.length) return;
  const scrollbackRows = S.normalizeSnapshotScrollbackRows(session._snapshotScrollbackRows);
  // Codex rollout-backed history applies to co-viewing devices too: serialize the
  // native live region only and compose per-grid history at that grid's width.
  const useRolloutHistory = S.codexRolloutHistory._codexRolloutHistoryActive(session, sessionId);
  session._secondaryPushInFlight = true;
  try {
    for (const grid of byGrid.values()) {
      // Capture before serialization. If another output-budget dirty event lands
      // while this snapshot is being composed, its newer generation cannot be
      // falsely satisfied by these older pixels; the coalesced follow-up carries
      // the newer generation.
      const dirtyGeneration = Number(session._outputBudgetDirtyGeneration || 0);
      let resp = await _serializeSessionSnapshotAtDims(
        sessionId,
        grid.cols,
        grid.rows,
        useRolloutHistory ? 0 : scrollbackRows,
        5000,
        'secondary-push',
      );
      if (resp && resp.data && useRolloutHistory) resp = S.codexRolloutHistory._composeCodexRolloutResp(session, sessionId, resp);
      if (S.serverConfig.CTM_DEBUG_SECPUSH) console.warn(`[secpush] ${sessionId.slice(0,6)} serialized ${grid.cols}x${grid.rows} -> ${resp&&resp.data?('bytes='+resp.data.length+' @'+resp.cols+'x'+resp.rows):'NULL'} wss=${grid.wss.length}`);
      if (!S.sessions.has(sessionId) || S.sessions.get(sessionId) !== session) return;
      if (!resp || !resp.data) continue;
      const snapshotData = cachedSnapshot._coalesceSnapshotSynchronizedFrames(resp.data);
      for (const ws of grid.wss) {
        if (ws.readyState === 1) {
          try {
            const sendResult = wsOutbound._wsSend(ws, JSON.stringify({
              type: 'snapshot', id: sessionId, data: snapshotData,
              ptyCols: resp.cols, ptyRows: resp.rows, scrollback: resp.scrollback,
              restoreSource: 'secondary-push', fp: resp.fp, autoStartRestore: true,
              dirtyGeneration,
              socketGeneration: Number(ws.socketGeneration || 0),
              codexRolloutComposed: resp.codexRolloutComposed || undefined,
              frameOwnedViewport: resp.frameOwnedViewport || undefined,
              terminalDisplayMode: resp.terminalDisplayMode || undefined,
              renderProjection: resp.renderProjection || undefined,
            }));
            // Start this recipient's budget window only once the push actually
            // went out -- a dropped/backpressured send must not consume the 1 s admission.
            if (sendResult === S.ADMISSION_RESULTS.SENT) {
              (ws._secondaryPushLedger ??= new Map()).set(sessionId, { sentAt: Date.now(), ackedAt: 0 });
            }
          } catch {}
        }
      }
    }
  } finally {
    // _serializeSessionSnapshotAtDims restores each projection to the PTY grid in
    // the same FIFO batch; no second best-effort restore is needed here.
    session._secondaryPushInFlight = false;
    if (session._secondaryPushAgain) {
      session._secondaryPushAgain = false;
      _scheduleSecondaryPush(session, sessionId, 'coalesced-again');
    }
  }
}
// Tell a viewer its role so the client knows whether to consume the raw stream
// (primary) or render from pushed snapshots (secondary). Idempotent per-ws.
function _notifyViewerRole(ws, sessionId, role) {
  if (!ws || ws.readyState !== 1) return;
  if (!ws._sessionRole) ws._sessionRole = new Map();
  if (ws._sessionRole.get(sessionId) === role) return;
  ws._sessionRole.set(sessionId, role);
  try { wsOutbound._wsSend(ws, JSON.stringify({ type: 'viewer-role', id: sessionId, role })); } catch {}
}
function _broadcastViewerRoles(session, sessionId) {
  const arb = S._viewerArbitration(session, sessionId);
  if (!arb.primaryWs) {
    // No electable primary (no viewer with MEASURED dims, or all viewers stale). 'secondary' means
    // "another viewer drives the PTY at a different width"; with nobody driving, demoting everyone
    // only maps to read_only on every tab (runtime-12 _terminalInputOwnershipForSession) with no
    // primary to hand input back. Leave roles untouched; the next election with a measurable viewer
    // re-broadcasts truthfully. Live evidence from past sessions.
    if (arb.viewerCount > 0) {
      wsOutbound.recordSessionDiagnostic(sessionId, 'viewer-roles-no-primary', { viewerCount: arb.viewerCount });
    }
    return;
  }
  _notifyViewerRole(arb.primaryWs, sessionId, 'primary');
  for (const v of arb.secondaries) _notifyViewerRole(v.ws, sessionId, 'secondary');
}

function _sendTerminalGeometryClaimAckV2(ws, details) {
  if (!ws || ws.readyState !== 1 || !details) return false;
  const sessionId = String(details.id || '').slice(0, 128);
  if (S.devFaultApi.shouldDropClaimAck(sessionId)) return false; // dev-fault-injection withholds this ack (see lib/api/dev-fault.js)
  const disposition = String(details.disposition || 'rejected');
  return wsOutbound._wsSend(ws, {
    type: 'terminal-geometry-claim-ack-v2',
    id: sessionId,
    socketGeneration: Number(details.socketGeneration || ws.socketGeneration || 0),
    measurementId: Math.max(0, Number(details.measurementId) || 0),
    expectedOwnerGeneration: Math.max(0, Number(details.expectedOwnerGeneration) || 0),
    disposition,
    reason: String(details.reason || 'claim-invalid'),
    ownerGeneration: Math.max(0, Number(details.ownerGeneration) || 0),
    // Teach fields on every disposition, including 'rejected'.
    leaseMeasurementId: Math.max(0, Number(details.leaseMeasurementId) || 0),
    retryable: disposition === 'accepted' ? true : S.isGeometryRefusalRetryable(details.reason),
    viewerRegistered: details.viewerRegistered === true,
    committedGrid: {
      cols: Math.max(0, Number(details.committedGrid?.cols) || 0),
      rows: Math.max(0, Number(details.committedGrid?.rows) || 0),
    },
  }, { class: 'interactive', channel: 'terminal-geometry-claim-ack-v2', sessionId });
} /* The verdict/adopt round-trip -- server ships the SAME server-side values diffTerminalAuthority compared (no new reads), keyed by a per-session monotonic verdictSerial; ack recording lives in _handleAuthorityVerdictAck below. */ function _sendAuthorityVerdictV2(ws, sessionId, fields, authorityTruth, verdictSerial) { if (!ws || ws.readyState !== 1) return false; return wsOutbound._wsSend(ws, { type: 'authority-verdict', id: sessionId, verdictSerial: Math.max(0, Number(verdictSerial) || 0), fields: Array.isArray(fields) ? fields : [], authorityTruth }, { class: 'interactive', channel: 'authority-verdict', sessionId }); } function _handleAuthorityVerdictAck(ws, msg) { const sid = String(msg?.id || ''); const session = S.getSession(sid); if (!session) return false; const clientId = String(ws?.clientId || ''); if (!(session._authorityVerdictAcks instanceof Map)) session._authorityVerdictAcks = new Map(); const incoming = Math.max(0, Number(msg?.verdictSerial) || 0); const prior = session._authorityVerdictAcks.get(clientId); const priorSerial = prior ? (Number(prior.lastVerdictAckSerial) || 0) : -1; if (incoming <= priorSerial) return false; session._authorityVerdictAcks.set(clientId, { lastVerdictAckSerial: incoming, lastVerdictAckAt: Date.now() }); return true; }

function _samePendingTerminalGeometryClaimV2(left, right) {
  const a = left?.geometryClaimV2Message;
  const b = right?.geometryClaimV2Message;
  return !!(a && b && left.ws === right.ws
    && Number(a.socketGeneration || 0) === Number(b.socketGeneration || 0)
    && Number(a.expectedOwnerGeneration || 0) === Number(b.expectedOwnerGeneration || 0)
    && Number(a.measurement?.measurementId || 0) === Number(b.measurement?.measurementId || 0));
}

function _resolvePendingTerminalGeometryClaimV2(session, pending, reason) {
  const message = pending?.geometryClaimV2Message;
  if (!message) return false;
  const lease = S._geometryLease(session, message.id);
  return _sendTerminalGeometryClaimAckV2(pending.ws, {
    id: message.id,
    socketGeneration: message.socketGeneration,
    measurementId: message.measurement?.measurementId,
    expectedOwnerGeneration: message.expectedOwnerGeneration,
    disposition: 'rejected',
    reason: reason || 'interaction-hysteresis-cancelled',
    ownerGeneration: Number(lease?.ownerGeneration || 0),
    leaseMeasurementId: Number(lease?.measurementId || 0),
    committedGrid: {
      cols: Number(session?._ptyCols || 0),
      rows: Number(session?._ptyRows || 0),
    },
  });
}

function _clearGeometryFocusTimers(session) {
  if (!session) return;
  const pending = session._geometryOwnerPending;
  if (session._geometryOwnerPendingTimer) clearTimeout(session._geometryOwnerPendingTimer);
  if (session._geometryOwnerDepartTimer) clearTimeout(session._geometryOwnerDepartTimer);
  session._geometryOwnerPendingTimer = null;
  session._geometryOwnerDepartTimer = null;
  session._geometryOwnerPending = null;
  session._geometryOwnerPendingToken = Number(session._geometryOwnerPendingToken || 0) + 1;
  _resolvePendingTerminalGeometryClaimV2(session, pending, 'interaction-hysteresis-cancelled');
}

function _scheduleGeometryFocusClaim(session, sessionId, pending) {
  if (!session || !pending?.ws) return false;
  const displaced = session._geometryOwnerPending;
  if (displaced && !_samePendingTerminalGeometryClaimV2(displaced, pending)) {
    _resolvePendingTerminalGeometryClaimV2(session, displaced, 'interaction-hysteresis-superseded');
  }
  if (session._geometryOwnerPendingTimer) clearTimeout(session._geometryOwnerPendingTimer);
  const scheduleToken = Number(session._geometryOwnerPendingToken || 0) + 1;
  session._geometryOwnerPendingToken = scheduleToken;
  session._geometryOwnerPending = { ...pending, scheduleToken };
  const delayMs = Math.max(0, Number(pending.dueAt) - Date.now());
  session._geometryOwnerPendingTimer = setTimeout(() => {
    const next = session._geometryOwnerPending;
    if (!next || Number(next.scheduleToken || 0) !== scheduleToken) return;
    session._geometryOwnerPendingTimer = null;
    session._geometryOwnerPending = null;
    if (!next || S.sessions.get(sessionId) !== session) return;
    if (next.geometryClaimV2Message) {
      // Re-enter the typed claim path at the hysteresis boundary. That path
      // revalidates socket/subscription/visibility/CAS state, advances the v2
      // lease, and only then updates focus + viewer roles atomically.
      // waitForStreamQuiet marks a claim that was queued waiting for the PTY
      // stream to go quiet — if it is STILL busy on replay, escalate and
      // commit the grid transition anyway rather than re-queueing forever.
      S.sessionGeometryAuthorityHandler.handleSessionGeometryClaim(next.ws, next.geometryClaimV2Message, {
        queuedReplay: next.waitForStreamQuiet === true,
      });
      return;
    }
    _claimGeometryFocus(next.ws, sessionId, next.reason, {
      interaction: true,
      force: true,
      applyGeometry: next.applyGeometry !== false,
    });
  }, delayMs);
  session._geometryOwnerPendingTimer.unref?.();
  return true;
}

function _resumeQueuedGeometryClaimOnOutputQuiet(session, sessionId) {
  const pending = session?._geometryOwnerPending;
  if (!pending?.waitForStreamQuiet || !pending.geometryClaimV2Message) return false;
  if (session._geometryOwnerPendingTimer) clearTimeout(session._geometryOwnerPendingTimer);
  session._geometryOwnerPendingTimer = null;
  session._geometryOwnerPending = null;
  session._geometryOwnerPendingToken = Number(session._geometryOwnerPendingToken || 0) + 1;
  S.sessionGeometryAuthorityHandler.handleSessionGeometryClaim(pending.ws, pending.geometryClaimV2Message);
  return true;
}

function _claimGeometryFocus(
  ws,
  sessionId,
  reason = 'focus',
  {
    interaction = false,
    force = false,
    applyGeometry = true,
    geometryFence = null,
    broadcastRoles = true,
  } = {},
) {
  if (!ws || typeof ws.send !== 'function') return false;
  const session = S.sessions.get(sessionId);
  if (!session || !Array.isArray(session.clients) || !session.clients.includes(ws)) return false;
  if (!S.staleOwnerArbitration({
    candidateEligible: ws.clientBuild?.geometryOwnerEligible,
    eligibleCompetitorExists: imageDelivery._sessionHasEligibleGeometryCandidate(session, sessionId, ws),
  }).allowed) return false;
  const dims = S._viewerDimensions(ws, sessionId);
  if (S.CTM_GRID_PROVENANCE && !S.mayHoldGeometryFocus(dims)) {
    // A reborn socket can claim focus (set-visible /
    // client-visibility) before its measured dims report arrives, so this refusal fires with
    // cols:0 rows:0 source:default -- and with no re-drive, the activation deadlines, input
    // stays locked, and the repair ladder ages out into a 4011 teardown that restarts the
    // whole loop on yet another dims-less socket. Arm a waiter
    // so the MEASURED dims arrival (_recordViewerDims) re-drives this exact claim once.
    if (!ws._geometryFocusDimsWaiters) ws._geometryFocusDimsWaiters = new Map();
    ws._geometryFocusDimsWaiters.set(sessionId, {
      reason: String(reason || 'focus').slice(0, 40),
      at: Date.now(),
    });
    phandleKill._recordGridProvenanceDiagnostic(session, sessionId, 'geometry-focus-refused', {
      reason: String(reason || 'focus').slice(0, 40),
      cols: Number(dims?.cols) || 0,
      rows: Number(dims?.rows) || 0,
      source: String(dims?.source || 'default').slice(0, 20),
      clientId: String(ws.clientId || '').slice(0, 12),
    });
    return false;
  }
  S._markViewerInteract(ws, sessionId);
  const now = Date.now();
  const ownerClient = S._geometryFocusClient(session, sessionId);
  const ownerIsLive = S.hasLiveGeometryOwner({ owner: ownerClient, clients: session.clients });
  const currentLease = S._geometryLease(session, sessionId);
  const decision = force
    ? { action: 'claim', reason: 'forced' }
    : S.geometryFocusClaimDecision({
      ownerIsLive,
      ownerIsRequester: ownerClient === ws,
      interaction,
      ownerClaimedAt: S._geometryFocusClaimedAt(session, sessionId, currentLease),
      departGraceUntil: S._geometryDepartGraceUntil(session),
      now,
      minHoldMs: GEOMETRY_OWNER_MIN_HOLD_MS,
    });
  if (decision.action === 'retain') {
    if (ownerClient === ws) {
      session._primaryWs = ws;
    }
    return false;
  }
  if (decision.action === 'park') return false;
  if (decision.action === 'queue') {
    _scheduleGeometryFocusClaim(session, sessionId, {
      ws,
      reason: String(reason || 'focus'),
      dueAt: decision.dueAt,
      applyGeometry,
    });
    wsOutbound.recordSessionDiagnostic(sessionId, 'geometry-focus-queued', {
      reason: String(reason || 'focus').slice(0, 40),
      dueInMs: Math.max(0, decision.dueAt - now),
      clientId: String(ws.clientId || '').slice(0, 12),
    });
    return false;
  }
  if (ownerClient === ws && session._primaryWs === ws) {
    session._primaryWs = ws;
    return false;
  }
  _clearGeometryFocusTimers(session);
  const receipt = S.sessionGeometry.selectPrimary(sessionId, ws, now);
  if (receipt.status === 'rejected') return false;
  S.sessionGeometry.setDepartGraceUntil(session, 0);
  session._primaryWs = ws;
  wsOutbound.recordSessionDiagnostic(sessionId, 'geometry-focus-owner', {
    reason: String(reason || 'focus').slice(0, 40),
    cols: Number(dims?.cols) || 0,
    rows: Number(dims?.rows) || 0,
    clientId: String(ws.clientId || '').slice(0, 12),
  });
  if (applyGeometry && dims?.cols > 0 && dims?.rows > 0 && session.ptyProcess
      && (Number(session._ptyCols) !== dims.cols || Number(session._ptyRows) !== dims.rows)) {
    if (!handleClient._deferPrimaryPtyResizeIfStreaming(
      session,
      sessionId,
      dims.cols,
      dims.rows,
      `focus-owner:${String(reason || 'focus').slice(0, 24)}`,
      { geometryFence },
    )) {
      handleClient._clearRowsFlapDebounce(session);
      handleClient._applyPrimaryPtyResize(session, sessionId, dims.cols, dims.rows, { site: 'geometry-focus-owner' });
    }
  }
  S._viewerArbitration(session, sessionId);
  if (broadcastRoles) {
    _broadcastViewerRoles(session, sessionId);
    if (session._hasSecondaryViewers) _scheduleSecondaryPush(session, sessionId, 'focus-owner-handoff');
  }
  return true;
}

// Side-effect half of geometryLeaseRevokeNotifyDecision -- find the live ws for the
// just-revoked owner (mirrors the wss.clients-by-clientId lookup pattern at ~line 1472) and
// tell it the lease is gone so its client-side belief can void instead of surviving until a
// manifest ack that hidden-tab deferral may prevent forever. `previousLease` MUST be
// captured by the caller before the selected authority advances the generation.
function _notifyGeometryLeaseRevoked(sessionId, previousLease, nextLease) {
  const decision = S.geometryLeaseRevokeNotifyDecision({
    enabled: S.CTM_LEASE_REVOKE_NOTIFY_ENABLED,
    previousLease,
    nextLease,
  });
  if (!decision.notify) return false;
  const target = Array.from(S.wss.clients).find((client) => (
    client?.clientId === decision.clientId && client.readyState === 1
  )) || null;
  // No separate recordSessionDiagnostic call here: both call sites already log the
  // 'terminal-geometry-owner-revoked' event for this same revoke (with clientId now added,
  // see below) -- a second log call here would double-write the diagnostics ring/batcher for
  // one logical revoke. `notified` on that existing entry carries this send's outcome.
  if (!target) return false;
  wsOutbound._wsSend(target, {
    type: 'terminal-geometry-owner-revoked',
    id: sessionId,
    ownerGeneration: decision.ownerGeneration,
  });
  return true;
}

function _handoffGeometryFocusAfterDeparture(session, sessionId, departedWs, reason) {
  if (!session) return false;
  const owner = S._geometryFocusClient(session, sessionId);
  if (owner && owner !== departedWs) return false;
  const departedClientId = String(departedWs?.clientId || '');
  const lease = S._geometryLease(session, sessionId);
  const isLeaseOwner = lease?.clientId === departedClientId;
if (isLeaseOwner) {
    const previousLease = lease;
    const revoked = S._revokeGeometryLease(session, sessionId, previousLease);
    if (revoked.receipt.status === 'rejected') return false;
    S.resetForcedConvergenceOscillation(session); // Lease revoked -> oscillation window resets
    const notified = _notifyGeometryLeaseRevoked(sessionId, previousLease, revoked.lease);
    wsOutbound.recordSessionDiagnostic(sessionId, 'terminal-geometry-owner-revoked', {
      reason: String(reason || 'departure').slice(0, 40),
      ownerGeneration: revoked.lease.ownerGeneration,
      clientId: String(previousLease?.clientId || '').slice(0, 12),
      notified,
    });
  }
  if (owner === departedWs && !isLeaseOwner) S.sessionGeometry.clearPrimary(sessionId);
  if (session._primaryWs === departedWs) session._primaryWs = null;
  const replacement = S._electPrimaryViewer(session, sessionId);
  if (!replacement) return false;
  _clearGeometryFocusTimers(session);
  const dueAt = Date.now() + GEOMETRY_OWNER_DEPART_GRACE_MS;
  S.sessionGeometry.setDepartGraceUntil(session, dueAt);
  session._primaryWs = null;
  session._geometryOwnerDepartTimer = setTimeout(() => {
    session._geometryOwnerDepartTimer = null;
    if (S.sessions.get(sessionId) !== session || S._geometryFocusClient(session, sessionId)) return;
    S.sessionGeometry.setDepartGraceUntil(session, 0);
    const next = S._electPrimaryViewer(session, sessionId);
    if (next) _claimGeometryFocus(next.ws, sessionId, reason || 'owner-departed', { force: true });
  }, GEOMETRY_OWNER_DEPART_GRACE_MS);
  session._geometryOwnerDepartTimer.unref?.();
  wsOutbound.recordSessionDiagnostic(sessionId, 'geometry-focus-parked', {
    reason: String(reason || 'owner-departed').slice(0, 40),
    graceMs: GEOMETRY_OWNER_DEPART_GRACE_MS,
  });
  S._viewerArbitration(session, sessionId);
  _broadcastViewerRoles(session, sessionId);
  _pushSecondarySnapshots(session, sessionId, 'owner-departed-grace').catch((error) => {
    wsOutbound._reportWorkerIpc('owner-departed-secondary-snapshot', error, sessionId);
  });
  return true;
}
function _maybeHandoffPrimaryOnInteract(ws, sessionId) {
  // Ignore non-websocket callers (HTTP API routes pass an {auth} stub, not a viewer).
  if (!ws || typeof ws.send !== 'function') return true;
  const session = S.sessions.get(sessionId);
  if (!session || !Array.isArray(session.clients) || !session.clients.includes(ws)) return true;
  {
    const lease = S._geometryLease(session, sessionId);
    const inputAuthority = S.validateGeometryInputAuthority(lease, {
      clientId: String(ws.clientId || ''),
      socketGeneration: Number(ws.socketGeneration || 0),
      focusOwnerMatches: S._geometryFocusClient(session, sessionId) === ws,
    });
    if (inputAuthority.ok) return true;
    const pending = session._geometryOwnerPending;
    if (pending?.ws === ws && pending.geometryClaimV2Message) return false;
    const latest = ws._geometryClaimV2Latest instanceof Map
      ? ws._geometryClaimV2Latest.get(sessionId)
      : null;
    if (latest) {
      // Input is an ownership interaction, but it is not itself a lease. Reuse
      // only the already-sanitized current-socket fit proof and let the normal
      // v2 handler enforce hysteresis/CAS before any raw bytes are admitted.
      S.sessionGeometryAuthorityHandler.handleSessionGeometryClaim(ws, {
        ...latest,
        intent: 'keyboard',
        expectedOwnerGeneration: Math.max(0, Number(lease?.ownerGeneration) || 0),
      });
    }
    return false;
  }
  _claimGeometryFocus(ws, sessionId, 'input', { interaction: true });
  return true;
  // Always track interaction recency (cheap Map set) so a later-joining second
  // viewer can't steal primary from an actively-typing sole viewer.
  S._markViewerInteract(ws, sessionId);
  // Fast path: single-client session (the common case) can never hand off — skip
  // the arbitration entirely so per-keystroke cost stays negligible.
  if (session.clients.length < 2) return true;
  if (session._primaryWs === ws) return true; // already primary
  const arb = S._viewerArbitration(session, sessionId);
  if (arb.viewerCount < 2) return true; // sole viewer — nothing to hand off
  const current = session._primaryWs;
  const currentIsViewer = current && arb.viewers.some(v => v.ws === current);
  const now = Date.now();
  const primaryInteractAt = S._viewerInteractionAt(current, sessionId);
  // Take over only if the current primary is gone or has been idle past the window.
  if (currentIsViewer && (now - primaryInteractAt) < PRIMARY_HANDOFF_IDLE_MS) return true;
  const dims = S._viewerDimensions(ws, sessionId);
  if (!dims || !(dims.cols > 0) || !(dims.rows > 0)) return true;
  session._primaryWs = ws; // _electPrimaryViewer is sticky to this from now on
  if (session.ptyProcess && (session._ptyCols !== dims.cols || session._ptyRows !== dims.rows)) {
    try {
      session.ptyProcess.resize(dims.cols, dims.rows);
      session._ptyCols = dims.cols;
      session._ptyRows = dims.rows;
      session._lastViewerProvokeAt = Date.now(); // SIGWINCH repaint = viewer-provoked output
      wsOutbound.recordSessionDiagnostic(sessionId, 'pty-resize-applied', S.buildPtyResizeAppliedDetail({ site: 'handoff', cols: dims.cols, rows: dims.rows }));
    } catch (e) {
      if (!(e.message && (e.message.includes('EBADF') || e.message.includes('ENOTTY') || /ioctl\(\d+\) failed/.test(e.message)))) throw e;
    }
    S.headlessWorker.postMessage({ type: 'resize', sessionId, cols: dims.cols, rows: dims.rows });
    completeRestore._scheduleFingerprintRefreshAfterOutputQuiet(session);
  }
  S._viewerArbitration(session, sessionId); // refresh _hasSecondaryViewers for the new split
  _broadcastViewerRoles(session, sessionId); // old primary → secondary, interactor → primary
  if (session._hasSecondaryViewers) _scheduleSecondaryPush(session, sessionId, 'handoff');
  if (S.serverConfig.CTM_DEBUG_SECPUSH) console.warn(`[handoff] ${sessionId.slice(0,6)} primary -> ${dims.cols}x${dims.rows}`);
  return true;
}

function _onGeometryRevokeGraceExecute(sessionId, clientId, reason, ws, disposition) {
  _revokeTerminalGeometryOwnerNow(ws, sessionId, reason, {
    graceMs: GEOMETRY_REVOKE_GRACE_MS,
    disposition,
  });
  // A viewer that LEFT the view (no longer a session client) had its
  // departure handoff and attachment detach deferred by this grace (lib/ws/lifecycle.js
  // _viewLoseId) -- run both now.
  const session = S.sessions.get(sessionId);
  if (session && !(Array.isArray(session.clients) && session.clients.includes(ws))) {
    if (!_handoffGeometryFocusAfterDeparture(session, sessionId, ws, reason)) {
      S._viewerArbitration(session, sessionId);
      _broadcastViewerRoles(session, sessionId);
    }
    // The viewer left the view; the geometry grace expired with it.
    wsOutbound._notifyStateSyncClientDetached(sessionId, ws, { source: 'geometry-departure' });
  }
}

// Clears a pending grace timer WITHOUT revoking -- used when the same owner re-shows/re-claims
// before the grace window elapses (disposition 'cancelled') or when the owner has already been
// revoked by a different path in the meantime (disposition passed by the caller).
function _cancelGeometryRevokeGrace(sessionId, clientId, disposition) {
  const settled = S._geometryRevokeGraceTracker.cancel(sessionId, clientId);
  if (!settled) return false;
  wsOutbound.recordSessionDiagnostic(sessionId, 'terminal-geometry-owner-revoke-grace', {
    reason: settled.reason,
    graceMs: GEOMETRY_REVOKE_GRACE_MS,
    disposition: disposition || 'cancelled',
  });
  return true;
}

// Runs the deferred revoke immediately -- used both when the grace timer's own setTimeout fires
// (disposition 'executed-grace') and when a competing claim preempts the grace window
// (disposition 'executed-preempt').
function _executeGeometryRevokeGrace(sessionId, clientId, disposition) {
  const settled = S._geometryRevokeGraceTracker.executeNow(
    sessionId, clientId, _onGeometryRevokeGraceExecute, disposition || 'executed-preempt',
  );
  return !!settled;
}

function _revokeTerminalGeometryOwnerForIneligibleViewer(ws, sessionId, reason) {
  if (!ws || !sessionId) return false;
  const session = S.sessions.get(sessionId);
  if (!session) return false;
  const lease = S._geometryLease(session, sessionId);
  const ownsFocus = S._geometryFocusClient(session, sessionId) === ws;
  const ownsLease = lease?.clientId === String(ws.clientId || '');
  if (!ownsFocus && !ownsLease) return false;
  // The view-loss reason is 'view-hidden' (lib/ws/lifecycle.js
  // _viewLoseId). This branch still compared the deleted 'set-visible-hidden', so the grace
  // never applied and every switch-away revoked the lease immediately.
  if (reason === 'view-hidden') {
    // While grace is pending, the hidden viewer REMAINS owner (session state is untouched) --
    // that is the point: returning within the grace window finds ownerGeneration unchanged, so
    // no re-claim, no PTY resize, no cols-changed reseed. defer() replaces (never stacks) a
    // stale timer for the same key (e.g. a re-entrant hide before the previous grace fired).
    S._geometryRevokeGraceTracker.defer(sessionId, ws.clientId, reason, ws, _onGeometryRevokeGraceExecute);
    wsOutbound.recordSessionDiagnostic(sessionId, 'terminal-geometry-owner-revoke-grace', {
      reason: String(reason).slice(0, 40),
      graceMs: GEOMETRY_REVOKE_GRACE_MS,
      disposition: 'deferred',
    });
    return true;
  }
  return _revokeTerminalGeometryOwnerNow(ws, sessionId, reason, { disposition: 'executed-immediate' });
}

// The session's PTY exiting must not leave a grace-deferred revoke dangling
// past process death -- execute every pending grace timer for this session right now (any
// clientId), same as a competing claim would.
function _executeGeometryRevokeGraceForSession(sessionId) {
  if (!sessionId) return;
  for (const clientId of S._geometryRevokeGraceTracker.clientIdsForSession(sessionId)) {
    _executeGeometryRevokeGrace(sessionId, clientId, 'executed-preempt');
  }
}

function _revokeTerminalGeometryOwnerNow(ws, sessionId, reason, telemetryExtra = {}) {
  if (!ws || !sessionId) return false;
  const session = S.sessions.get(sessionId);
  if (!session) return false;
  const lease = S._geometryLease(session, sessionId);
  const ownsFocus = S._geometryFocusClient(session, sessionId) === ws;
  const ownsLease = lease?.clientId === String(ws.clientId || '');
  if (!ownsFocus && !ownsLease) return false;
  if (ownsLease) {
    const previousLease = lease;
    const revoked = S._revokeGeometryLease(session, sessionId, previousLease);
    if (revoked.receipt.status === 'rejected') return false;
    S.resetForcedConvergenceOscillation(session); // Lease revoked -> oscillation window resets
    const notified = _notifyGeometryLeaseRevoked(sessionId, previousLease, revoked.lease);
    wsOutbound.recordSessionDiagnostic(sessionId, 'terminal-geometry-owner-revoked', {
      reason: String(reason || 'viewer-ineligible').slice(0, 40),
      ownerGeneration: revoked.lease.ownerGeneration,
      clientId: String(previousLease?.clientId || '').slice(0, 12),
      notified,
      ...telemetryExtra,
    });
  }
  if (ownsFocus) {
    if (!ownsLease) S.sessionGeometry.clearPrimary(sessionId);
    if (session._primaryWs === ws) session._primaryWs = null;
    const replacement = S._electPrimaryViewer(session, sessionId);
    S._viewerArbitration(session, sessionId);
    _broadcastViewerRoles(session, sessionId);
  }
  return true;
}
exports._serializeSessionSnapshotAtDims = _serializeSessionSnapshotAtDims;
exports._scheduleSecondaryPush = _scheduleSecondaryPush;
exports._secondaryPushRecipients = _secondaryPushRecipients;
exports._noteSecondaryPushWindow = _noteSecondaryPushWindow;
exports._pushSecondarySnapshots = _pushSecondarySnapshots;
exports._notifyViewerRole = _notifyViewerRole;
exports._broadcastViewerRoles = _broadcastViewerRoles;
exports._sendTerminalGeometryClaimAckV2 = _sendTerminalGeometryClaimAckV2;
exports._sendAuthorityVerdictV2 = _sendAuthorityVerdictV2;
exports._handleAuthorityVerdictAck = _handleAuthorityVerdictAck;
exports._samePendingTerminalGeometryClaimV2 = _samePendingTerminalGeometryClaimV2;
exports._resolvePendingTerminalGeometryClaimV2 = _resolvePendingTerminalGeometryClaimV2;
exports._clearGeometryFocusTimers = _clearGeometryFocusTimers;
exports._scheduleGeometryFocusClaim = _scheduleGeometryFocusClaim;
exports._resumeQueuedGeometryClaimOnOutputQuiet = _resumeQueuedGeometryClaimOnOutputQuiet;
exports._claimGeometryFocus = _claimGeometryFocus;
exports._notifyGeometryLeaseRevoked = _notifyGeometryLeaseRevoked;
exports._handoffGeometryFocusAfterDeparture = _handoffGeometryFocusAfterDeparture;
exports._maybeHandoffPrimaryOnInteract = _maybeHandoffPrimaryOnInteract;
exports._onGeometryRevokeGraceExecute = _onGeometryRevokeGraceExecute;
exports._cancelGeometryRevokeGrace = _cancelGeometryRevokeGrace;
exports._executeGeometryRevokeGrace = _executeGeometryRevokeGrace;
exports._revokeTerminalGeometryOwnerForIneligibleViewer = _revokeTerminalGeometryOwnerForIneligibleViewer;
exports._executeGeometryRevokeGraceForSession = _executeGeometryRevokeGraceForSession;
exports._revokeTerminalGeometryOwnerNow = _revokeTerminalGeometryOwnerNow;
