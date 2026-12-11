'use strict';

// Second extraction slice out of server.js's monolithic `_wsMessageHandler`
// switch. Owns the
// session-lifecycle cluster: lifecycle-draft presence tracking, the
// wake/tui-painted evidence hook, park/pin/wake/prewarm actions, and kill.
// None of these touch terminal activation/geometry (reshaped by the 8
// terminal/geometry commits merged into main just before this slice) — each
// case's current server.js shape was re-verified against that merge before
// moving, to confirm no entanglement.
//
// Six of the seven original handlers below are inline-moved: the legacy
// switch case body ran directly against top-level server.js state (the
// `sessions` map, lifecycle helper functions), so the case body moves
// verbatim here with those dependencies threaded through configure(deps) and
// the raw `sessions.get()` lookups swapped for `ctx.getSession()`
// (server-state.js accessor — see lib/ws/misc.js's
// handleSessionSurfacePreference for the precedent). 'kill' is the
// exception: the legacy case was already a one-line delegate to a top-level
// handler taking the socket as its first argument
// (the socket, then msg), so it moves as a dispatch
// mapping and the handler itself STAYS in server.js (same approach
// used for client-info/client-theme-report/etc).
//
// An eighth entry, 'authority-verdict-ack' (the
// verdict/adopt round-trip ack), using the same dispatch-only pattern as
// 'kill': the legacy case was already a one-line delegate to
// _handleAuthorityVerdictAck(socket, msg) in server.js, which mutates
// session._authorityVerdictAcks directly, so only the dispatch mapping
// moved here.
//
// A later group added four more: 'subscribe',
// 'unsubscribe', 'subscribe-stream', 'set-visible'. These are NOT one-line
// delegates — verbatim-moved bodies, same convention as group (a)
// (lib/ws/state-sync.js): every top-level server.js dependency threaded
// through configure() by its original name, `sessions.get(x)` ->
// `ctx.getSession(x)`, every socket reference rewritten to `ctx.ws` inline.

const { registerWsHandlers } = require('../ws-router');
const { _attachOrPostSerialize, _refreshSerializedSnapshotCache } = require('./state-sync');
// the production
// "is this session a program LANE?" reader the pin refusal below falls back to. It resolves the core
// handle itself, so this file still imports no server/ module.
const { isProgramLaneSessionFor } = require('../program/lane-pin');
// the ws half of the pin refusal.
// Same shape as the lane reader above — resolves the store's cached member index itself, so this file
// still imports no server/ module.
const { isGroupMember } = require('../session-group-stamp');

let _deps = null;

// Called once at boot (mirrors lib/ws/misc.js's configure() pattern).
// Keep this list minimal and explicit — no ambient server.js globals.
function configure({
  handleKill,
  handleAuthorityVerdictAck,
  sessionOwnerDecision,
  ownerDecisionInvalidRequest,
  emitOwnerMismatchDiagnostic,
  parkLifecyclePressureReliefVictim,
  parkSession,
  broadcastLifecyclePressureStatus,
  persistSessionLifecycle,
  broadcastSessionList,
  wakeLifecycleSession,
  lifecycleClientKind,
  lifecycleConfig,
  startDeferredRestoreSession,
  maybeAutoNudgeStalledTurn,
  recordLifecycleWakeTuiPainted,
  // Optional — "is this session a program lane?". Left unset in production, where the pin
  // refusal falls back to lib/program/lane-pin.js's own reader; a test injects its fixture here.
  isProgramLaneSession,
  // Optional — "is this session a member of a user group?". Same posture as
  // `isProgramLaneSession` above; the refusal falls back to lib/session-group-stamp.js's own reader.
  isGroupMemberOf,
  // The restore-window seam for a wake, injected by name (server/init/14.js) like
  // the terminal-bootstrap handlers already get `_restoreWindowPending`/`_retainRestoreAwaitingSocket`
  // from the same verdict module via server/init/14.js#attachGeometry.configure. Both are optional so
  // a partial configure() in a test falls through to the ordinary immediate refusal.
  restoreWindowPending,
  retainRestoreWake,
  // group (b) additions below
  _subscribeStateSyncClient,
  _runtimeWorkSnapshotForSession,
  _notifyStateSyncClientDetached,
  _clearKeyframeFloorTimers,
  _forgetViewer,
  _handoffGeometryFocusAfterDeparture,
  _viewerArbitration,
  _broadcastViewerRoles,
  _flowOnViewerChange,
  normalizeSnapshotScrollbackRows,
  _snapshotOutputMarker,
  _codexRolloutHistoryActive,
  headlessWorker,
  _liveRolloutSnapshotComposeDecision,
  _composeCodexRolloutResp,
  _cacheSerializedSnapshot,
  recordSessionDiagnostic,
  // Needed so the pre-cache's shared `_refreshSerializedSnapshotCache` call
  // runs the stale-grid embargo identically to the interactive path.
  CTM_STALE_GRID_EMBARGO_ENABLED,
  // The readiness ledger + hostId lookup + revive action,
  // so the unsubscribe pre-cache's own coalescer entry records a hard-deadline
  // miss for its host exactly like the interactive snapshot path does.
  hostHealth,
  sessionHostManager,
  _reviveUnresponsiveHost,
  _sessionStream,
  _sendWsJsonBounded,
  _ensureCodexThreadLinkOffThread,
  _sessionCapture,
  _canonicalAgentWebEventAtIngress,
  agentSessionKernel,
  _streamEventWsPayload,
  _markStreamBehind,
  _stateSyncClientLedger,
  _lifecycleVisibilityObserved,
  _lifecycleVisibilityGrace,
  _cancelGeometryRevokeGrace,
  _revokeTerminalGeometryOwnerForIneligibleViewer,
  _markLifecycleFocus,
  _pushViewingToWorker,
  // Replay any geometry claim
  // parked because it raced set-visible, for every id now visible.
  replayParkedGeometryClaim,
 // — role on attach: a socket
  // that starts viewing a session whose primary is ANOTHER live socket is told its role AT ATTACH,
  // through this lifecycle dep. Without it the client's own keyboard-claim gate never fires on a
  // first keystroke: the role was only ever sent on claim/handoff/close, which is the
  // other half of the frozen-composer bug fixes.
  //
  // Both deps are the production truth used elsewhere — server/parts/36-image-delivery.js's
  // _isSecondaryViewer (the exact predicate the read-only refusal ladder consults) and
  // server/parts/37-execute-geometry.js's _notifyViewerRole (the notifier every claim/handoff/close
  // path already uses) — injected by name like the dep above, never re-implemented here.
  // server/init/14.js appends them to the end of its pinned CTM_STALE_GRID_EMBARGO_ENABLED line
  // rather than adding a line of its own: server/ is a SPLIT tree, and every top-level statement in
  // a split server file must keep its exact line count (tools/logical-source.js pairs each statement
  // with its stored range in lint/split-plans/packages-ctm-server.json).
  //
  // (same convention as the PRECACHE_* literals below) so a partial configure — e.g. a
  // test that only wires the deps it exercises — degrades to "never announce a role", not a TypeError.
  isSecondaryViewer = () => false,
  notifyViewerRole = () => {},
  // Literals made
  // injectable (same convention as lib/ws/state-sync.js's
  // SNAPSHOT_SOFT/HARD_TIMEOUT_MS) so a test can drive the pre-cache's own
  // soft/hard timers in milliseconds instead of waiting out the real 5s/60s
  // when it creates the shared serialize-coalescer entry.
  PRECACHE_SOFT_TIMEOUT_MS = 5000,
  PRECACHE_HARD_TIMEOUT_MS = 60000,
 // the `view` frame's new
  // optional `reviewIds` needs a worker-row reader and the retention module's owner-open stamp.
  // default null so a partial configure (a test wiring only what it exercises) degrades to
  // "no review ids declared" rather than a TypeError -- same posture as the other optional deps.
  // `onReviewKeysChanged(gainedKeys, lostKeys)` is the native-tab expiry hook point;
  // until then it is null and the declaration is simply recorded.
  dbModule = null,
  workerRetention = null,
  onReviewKeysChanged = null,
} = {}) {
  _deps = {
    handleKill,
    handleAuthorityVerdictAck,
    sessionOwnerDecision,
    ownerDecisionInvalidRequest,
    emitOwnerMismatchDiagnostic,
    parkLifecyclePressureReliefVictim,
    parkSession,
    broadcastLifecyclePressureStatus,
    persistSessionLifecycle,
    broadcastSessionList,
    wakeLifecycleSession,
    lifecycleClientKind,
    lifecycleConfig,
    startDeferredRestoreSession,
    maybeAutoNudgeStalledTurn,
    recordLifecycleWakeTuiPainted,
    isProgramLaneSession,
    isGroupMember: isGroupMemberOf,
    restoreWindowPending,
    retainRestoreWake,
    _subscribeStateSyncClient,
    _runtimeWorkSnapshotForSession,
    _notifyStateSyncClientDetached,
    _clearKeyframeFloorTimers,
    _forgetViewer,
    _handoffGeometryFocusAfterDeparture,
    _viewerArbitration,
    _broadcastViewerRoles,
    _flowOnViewerChange,
    normalizeSnapshotScrollbackRows,
    _snapshotOutputMarker,
    _codexRolloutHistoryActive,
    headlessWorker,
    _liveRolloutSnapshotComposeDecision,
    _composeCodexRolloutResp,
    _cacheSerializedSnapshot,
    recordSessionDiagnostic,
    hostHealth,
    sessionHostManager,
    _reviveUnresponsiveHost,
    CTM_STALE_GRID_EMBARGO_ENABLED,
    _sessionStream,
    _sendWsJsonBounded,
    _ensureCodexThreadLinkOffThread,
    _sessionCapture,
    _canonicalAgentWebEventAtIngress,
    agentSessionKernel,
    _streamEventWsPayload,
    _markStreamBehind,
    _stateSyncClientLedger,
    _lifecycleVisibilityObserved,
    _lifecycleVisibilityGrace,
    _cancelGeometryRevokeGrace,
    _revokeTerminalGeometryOwnerForIneligibleViewer,
    _markLifecycleFocus,
    _pushViewingToWorker,
    replayParkedGeometryClaim,
    isSecondaryViewer,
    notifyViewerRole,
    PRECACHE_SOFT_TIMEOUT_MS,
    PRECACHE_HARD_TIMEOUT_MS,
    dbModule,
    workerRetention,
    onReviewKeysChanged,
  };
}

function handleLifecycleDraft(ctx, msg) {
  // This message is now only a typing hint —
  // a client reporting present text while the agent looks stalled wakes the stall nudge. The
  // server keeps NO draft state of its own: the park decision reads the agent's composer row
  // (lib/park-composer-draft.js), so browser presence can never protect a PTY session.
  const session = ctx.getSession(String(msg.id || ''));
  if (!session) return;
  if (msg.present === true && session._turnStalledAt) _deps.maybeAutoNudgeStalledTurn(session, Date.now());
}

function handleWakeTuiPainted(ctx, msg) {
  const session = ctx.getSession(String(msg.id || ''));
  if (session?.clients?.includes(ctx.ws)) _deps.recordLifecycleWakeTuiPainted(session);
}

function handleParkMessage(ctx, msg) {
  const pressureRelief = msg.mode === 'pressure-relief';
  if (!pressureRelief) {
    const ownerDecision = _deps.sessionOwnerDecision(String(msg.id || ''));
    if (!ownerDecision.ok) {
      if (_deps.ownerDecisionInvalidRequest(ownerDecision)) return;
      _deps.emitOwnerMismatchDiagnostic(ownerDecision);
    }
  }
  const action = pressureRelief
    ? _deps.parkLifecyclePressureReliefVictim(msg.id)
    : _deps.parkSession(msg.id, { reason: 'manual', manual: true });
  action.then(result => {
    if (!pressureRelief) _deps.broadcastLifecyclePressureStatus(true);
    if (ctx.ws.readyState === 1) ctx.send(JSON.stringify({ type: 'session-lifecycle-result', action: pressureRelief ? 'pressure-relief' : 'park', id: msg.id, ...result }));
  }).catch(error => {
    if (!pressureRelief) _deps.broadcastLifecyclePressureStatus(true);
    if (ctx.ws.readyState === 1) ctx.send(JSON.stringify({ type: 'session-lifecycle-result', action: pressureRelief ? 'pressure-relief' : 'park', id: msg.id, ok: false, error: error.message }));
  });
}

/**
 * The reader the pin refusal asks: the configure() seam's own `isProgramLaneSession`
 * when one was injected (a test, or a future wiring that holds the handle), else lane-pin.js's
 * production reader, which resolves the core handle itself. Never throws — an unanswerable reader is
 * not a lane, so the pin keeps its ordinary behaviour rather than failing on a guess.
 */
function _isProgramLaneSession(sessionId) {
  const reader = typeof _deps.isProgramLaneSession === 'function' ? _deps.isProgramLaneSession : isProgramLaneSessionFor;
  try {
    return reader(sessionId) === true;
  } catch {
    return false; // expected: an unreadable program store cannot refuse a pin
  }
}

/**
 * The reader the group-member pin refusal asks — the mirror of
 * `_isProgramLaneSession` above: the configure() seam's own reader when one was injected, else
 * session-group-stamp.js's production reader (the group store's cached member index with this CTM's
 * instance id, so it costs one Map lookup and touches no other machine). Never throws — an
 * unanswerable reader is not a group member, so the pin keeps its ordinary behaviour.
 */
function _isGroupMemberSession(sessionId) {
  const reader = typeof _deps.isGroupMember === 'function' ? _deps.isGroupMember : isGroupMember;
  try {
    return reader(sessionId) === true;
  } catch {
    return false; // expected: an unreadable group store cannot refuse a pin
  }
}

function handlePin(ctx, msg) {
  const session = ctx.getSession(String(msg.id || ''));
  const ownerDecision = _deps.sessionOwnerDecision(String(msg.id || ''));
  if (!ownerDecision.ok) {
    if (_deps.ownerDecisionInvalidRequest(ownerDecision)) return;
    _deps.emitOwnerMismatchDiagnostic(ownerDecision);
  }
  if (!session) {
    if (ctx.ws.readyState === 1) ctx.send(JSON.stringify({ type: 'session-lifecycle-result', action: 'pin', id: msg.id, ok: false, code: 'session_not_found' }));
    return;
  }
 // the ws half
  // of "a program LANE is not pinnable" — the owner pins the PROGRAM (the EM row). A refusal is a
  // PIN only: `pinned:false` still clears an old pin. The dep is the configure() seam (a test or a
  // future wiring may inject its own reader); with none injected the production reader answers, which
  // resolves the core handle itself rather than importing server/ from lib/.
  if (msg.pinned !== false && _isProgramLaneSession(String(msg.id || ''))) {
    if (ctx.ws.readyState === 1) ctx.send(JSON.stringify({ type: 'session-lifecycle-result', action: 'pin', id: msg.id, ok: false, error: 'lane_pin_not_supported' }));
    return;
  }
  // The ws half of "a session GROUP MEMBER is not pinnable" — the pin
  // lives on the group (`session_groups.pinned`, moved there when the session joined), so this
  // door refuses a PIN and never an UNPIN, in the same error-frame shape and with the same code as the
  // HTTP door (server/parts/48-api-instance.js#apiSessionPin).
  if (msg.pinned !== false && _isGroupMemberSession(String(msg.id || ''))) {
    if (ctx.ws.readyState === 1) ctx.send(JSON.stringify({ type: 'session-lifecycle-result', action: 'pin', id: msg.id, ok: false, error: 'group_member_pin_not_supported' }));
    return;
  }
  session._lifecyclePinned = msg.pinned !== false;
  _deps.persistSessionLifecycle(session, { lifecyclePinned: session._lifecyclePinned });
  _deps.broadcastSessionList(true, { reason: 'session-pin' });
  if (ctx.ws.readyState === 1) ctx.send(JSON.stringify({ type: 'session-lifecycle-result', action: 'pin', id: msg.id, ok: true, pinned: session._lifecyclePinned }));
}

function handleWake(ctx, msg) {
  const session = ctx.getSession(String(msg.id || ''));
  const ownerDecision = _deps.sessionOwnerDecision(String(msg.id || ''));
  if (!ownerDecision.ok) {
    if (_deps.ownerDecisionInvalidRequest(ownerDecision)) return;
    _deps.emitOwnerMismatchDiagnostic(ownerDecision);
  }
  if (!session) {
    // An id the restore loop has not reached YET is HELD, not
    // refused -- the same race lib/terminal-attach-geometry.js#handleTerminalBootstrap already
    // resolves through the restore-window verdict. The hub sends `wake` exactly once per viewer-link
    // open (lib/remote-machine-link-helpers.js), so a refusal here parks the hub view with no click
    // to recover. Answer the existing `pending` ack now and let the verdict module run the same
    // start once the session is announced restored -- or answer the held wake with the ordinary
    // session_not_found refusal if the restore window ends without this id. An id outside the
    // startup set (or once the loop has finished) keeps today's immediate refusal byte-for-byte.
    if (typeof _deps.restoreWindowPending === 'function' && _deps.restoreWindowPending(msg.id)) {
      if (ctx.ws.readyState === 1) ctx.send(JSON.stringify({ type: 'session-lifecycle-result', action: 'wake', id: msg.id, ok: true, status: 'pending' }));
      if (typeof _deps.retainRestoreWake === 'function') {
        _deps.retainRestoreWake(msg.id, ctx.ws, { clientKind: _deps.lifecycleClientKind(ctx.ws, msg) });
      }
      return;
    }
    // A wake for an id the box has no session for is refused here and
    // used to LOG NOTHING — leaving the refusal unaccountable (the hub
    // re-sends `wake` exactly once per viewer-link open, so a missing trail cannot be recovered).
    // One line per refusal; this file has no limiter pattern to reuse.
    console.log(`[lifecycle] wake refused id=${String(msg.id || '').slice(0, 8)} code=session_not_found source=remote-activate`);
    if (ctx.ws.readyState === 1) ctx.send(JSON.stringify({ type: 'session-lifecycle-result', action: 'wake', id: msg.id, ok: false, code: 'session_not_found' }));
    return;
  }
  if (ctx.ws.readyState === 1) ctx.send(JSON.stringify({ type: 'session-lifecycle-result', action: 'wake', id: msg.id, ok: true, status: 'pending' }));
  _deps.wakeLifecycleSession(msg.id, { source: 'remote-activate', clientKind: _deps.lifecycleClientKind(ctx.ws, msg) })
    .then(started => {
      // The live-session-cap refusal (`session-wake-blocked` + `code:'live_session_cap'`) is gone
      // with the count limit; the client keeps decoding it, because a newer hub page can still be
      // talking to an OLDER box that sends it.
      //
 // live-session-cap refusal (`session-wake-blocked` + `code:'live_session_cap'`) is gone
 // with the count limit; the client keeps decoding it, because a newer hub page can still be
 // talking to an OLDER box that sends it.
 //
 // a refusal whose restore side
      // already recorded WHY answers with that code + human sentence, so the parked card can name
      // the real failure instead of "unknown error". A start, and a failure with nothing recorded,
      // keep today's reply byte-for-byte (no extra keys).
      const failedSession = started ? null : ctx.getSession(String(msg.id || ''));
      const failure = failedSession && failedSession._lastRestoreFailure;
      // A start that returned false is a refusal too — name the
      // reason the restore side already recorded (or the bare `restore_refused`) on the box's stdout,
      // so a parked hub view can be told apart from a session the drain never reached.
      if (!started) console.log(`[lifecycle] wake refused id=${String(msg.id || '').slice(0, 8)} code=${(failure && (failure.githubCode || failure.code)) || 'restore_refused'} source=remote-activate`);
      if (ctx.ws.readyState === 1) ctx.send(JSON.stringify({
        type: 'session-lifecycle-result', action: 'wake', id: msg.id, ok: !!started, status: started ? 'started' : 'failed',
        ...(failure ? { code: failure.githubCode || failure.code, error: failure.message } : {}),
      }));
    })
    .catch(error => {
      console.warn(`[lifecycle] wake failed id=${String(msg.id || '').slice(0, 8)} error=${error.message}`);
      if (ctx.ws.readyState === 1) ctx.send(JSON.stringify({ type: 'session-lifecycle-result', action: 'wake', id: msg.id, ok: false, status: 'failed', error: error.message }));
    });
}

function handlePrewarm(ctx, msg) {
  if (!_deps.lifecycleConfig.prewarm) return;
  const session = ctx.getSession(String(msg.id || ''));
  if (!session?._restoreDeferred) return;
  _deps.startDeferredRestoreSession(session, {
    source: 'prewarm',
    prewarm: true,
    clientKind: _deps.lifecycleClientKind(ctx.ws, msg),
    intent: String(msg.intent || '').slice(0, 32),
  }).catch(error => console.warn(`[lifecycle] prewarm failed id=${String(msg.id || '').slice(0, 8)} error=${error.message}`));
}

// A later group. Verbatim-moved from server.js's
// switch (see the group (a) comment on lib/ws/state-sync.js for the exact
// convention this follows): `sessions.get(x)` -> `ctx.getSession(x)`, every
// socket reference -> `ctx.ws` inline.

// replaces
// handleSubscribe/handleUnsubscribe/handleSetVisible with the ONE per-socket writer of view
// state. Full-set semantics -- msg.ids is the complete set this socket shows, never a delta.
function _runUnsubscribePrecache(ctx, id, msg) {
  // Pre-cache snapshot on tab-away so next activation is instant. Fire-and-forget -- no
  // response needed, just update the cache (moved verbatim from the old handleUnsubscribe;
  // see the shared serialize coalescer).
  const _cacheSession = ctx.getSession(id);
  if (!_cacheSession) return;
  if (typeof _cacheSession._flushHeadlessFeed === 'function') _cacheSession._flushHeadlessFeed();
  const _cacheSessionId = id;
  const _cacheRolloutHistoryActive = _deps._codexRolloutHistoryActive(_cacheSession, _cacheSessionId);
  const _cacheScrollbackRows = _cacheRolloutHistoryActive
    ? 0
    : _deps.normalizeSnapshotScrollbackRows(msg && msg.scrollback);
  const _cacheOutputMarker = _deps._snapshotOutputMarker(_cacheSession);
  const _cacheCols = Number(_cacheSession?._ptyCols) || 0;
  const _cacheRows = Number(_cacheSession?._ptyRows) || 0;
  _attachOrPostSerialize(_cacheSessionId, _cacheCols, _cacheRows, {
    ws: ctx.ws,
    msg: msg || { id },
    onSoftTimeout: () => {
      console.warn(`[snapshot] Pre-cache slow for session ${_cacheSessionId.slice(0, 8)} (waiting up to 60s)`);
    },
    onHardTimeout: () => {
      console.warn(`[snapshot] Pre-cache HARD timeout for session ${_cacheSessionId.slice(0, 8)} — listener removed`);
    },
    onReply: (entry) => {
      if (entry.softTimedOut) console.log(`[snapshot] Pre-cache finally arrived for ${_cacheSessionId.slice(0, 8)} (after soft timeout)`);
    },
  }, {
    headlessWorker: _deps.headlessWorker,
    hostHealth: _deps.hostHealth,
    hostId: _deps.sessionHostManager?.hostIdForSession?.(_cacheSessionId) || null,
    _reviveUnresponsiveHost: _deps._reviveUnresponsiveHost,
    softMs: _deps.PRECACHE_SOFT_TIMEOUT_MS,
    hardMs: _deps.PRECACHE_HARD_TIMEOUT_MS,
    makeReqId: () => `cache-${Date.now()}-${Math.random().toString(36).slice(2, 4)}`,
    scrollbackRows: _cacheScrollbackRows,
    rolloutHistory: _cacheRolloutHistoryActive,
    buildPost: (reqId) => ({ type: 'serialize', sessionId: _cacheSessionId, requestId: reqId, scrollback: _cacheScrollbackRows }),
    refreshCache: (entry, resp) => _refreshSerializedSnapshotCache(entry, resp, {
      source: 'unsubscribe-precache',
      sid: _cacheSessionId,
      getSession: ctx.getSession,
      marker: _cacheOutputMarker,
      requestedWithRolloutHistory: _cacheRolloutHistoryActive,
      scrollbackRows: _cacheScrollbackRows,
      headlessWorker: _deps.headlessWorker,
      recordSessionDiagnostic: _deps.recordSessionDiagnostic,
      _liveRolloutSnapshotComposeDecision: _deps._liveRolloutSnapshotComposeDecision,
      _codexRolloutHistoryActive: _deps._codexRolloutHistoryActive,
      _composeCodexRolloutResp: _deps._composeCodexRolloutResp,
      _cacheSerializedSnapshot: _deps._cacheSerializedSnapshot,
      _snapshotOutputMarker: _deps._snapshotOutputMarker,
      CTM_STALE_GRID_EMBARGO_ENABLED: _deps.CTM_STALE_GRID_EMBARGO_ENABLED,
    }),
  });
}

function _viewGainId(ctx, id, options = {}) {
  // A terminal-bootstrap-implied view keeps that route's deliberate
  // skipWorkerAttach (its atomic activation already installed the delivery generation).
  const subscribed = _deps._subscribeStateSyncClient(ctx.ws, id, 'view', options.skipWorkerAttach === true ? { skipWorkerAttach: true } : {});
  const session = ctx.getSession(id);
  // The attach makes the app repaint; that output is viewer-provoked, not agent evidence.
  if (session) session._lastViewerProvokeAt = Date.now();
  // subscribe == deliverable: planFrameFanout iterates session.clients (frame-fanout.js), so
  // an attached-but-absent socket gets zero frames (tests/subscribe-clients-symmetry.test.js).
  if (session && Array.isArray(session.clients) && !session.clients.includes(ctx.ws)) {
    session.clients.push(ctx.ws);
  }
  // A socket that starts viewing a session whose primary is ANOTHER live socket is told
  // so AT ATTACH — without this the client's own keyboard-claim gate never fires on a first
  // keystroke (the role was only ever sent on claim/handoff/close). Nothing is sent for
  // the primary case: primary is earned by a claim, and _notifyViewerRole is idempotent per role.
  if (session && _deps.isSecondaryViewer(session, ctx.ws)) _deps.notifyViewerRole(ctx.ws, id, 'secondary');
  if (subscribed && session?.type === 'memda' && ctx.ws.readyState === 1) {
    ctx.send(JSON.stringify({
      type: 'work-state', id, sessionId: id, reason: 'view', state: _deps._runtimeWorkSnapshotForSession(id),
    }));
  }
  _deps._lifecycleVisibilityObserved.add(id);
  _deps._lifecycleVisibilityGrace.delete(id);
  _deps._cancelGeometryRevokeGrace(id, ctx.ws.clientId, 'cancelled');
  // A geometry claim parked
  // because this socket wasn't yet viewing the session gets one shot to replay now.
  _deps.replayParkedGeometryClaim(ctx.ws, id);
}

// Leaving a session's VIEW is not leaving its LIST. `session.clients` is the frame-fanout set
// (`_viewGainId`), so a tab switch / hidden window drops the socket from it -- but the client still
// renders the session's row in its sidebar, and the exit verdict is the only signal that sets
// `s._exited` (public/index.html:23233), which is what makes onSessionsList() PRESERVE the row
// instead of disposing the terminal + container (:24250, :24263-24271). So a session that exits while
// its tab is not the active view used to deliver nothing and the row vanished
// as `element(s) not found`. Retain the departing socket here for the exit path to address
// (`sendExitPayload` in lib/session-create/response.js, mirrored by the adopted-exit path in
// server/parts/53-restore-task.js). Dead sockets are pruned on every call, so the list is bounded by
// the live sockets that have viewed this session and lives exactly as long as the session object does.
function _retainExitVerdictRecipient(session, socket) {
  if (!session || !socket) return;
  const kept = [];
  for (const client of Array.isArray(session._exitVerdictClients) ? session._exitVerdictClients : []) {
    if (client && client !== socket && client.readyState === 1) kept.push(client);
  }
  kept.push(socket);
  session._exitVerdictClients = kept;
}

function _viewLoseId(ctx, id, msg) {
  const session = ctx.getSession(id);
  // Width arbitration: this client is no longer a viewer of id. Drop its dims, re-elect the
  // primary, and re-broadcast roles so a remaining secondary that just became the sole viewer
  // is PROMOTED to primary (otherwise it would stay in snapshot-only mode and freeze).
  if (session && Array.isArray(session.clients)) {
    // Record the departure before the frame set drops it, so the later exit verdict still
    // reaches this socket (it is still showing the session's row).
    if (session.clients.includes(ctx.ws)) _retainExitVerdictRecipient(session, ctx.ws);
    session.clients = session.clients.filter(c => c !== ctx.ws);
  }
  if (session && session._primaryWs === ctx.ws) session._primaryWs = null;
  // The 'view-hidden' revoke GRACE runs first. When it
  // defers (this socket still owns the geometry lease), the immediate departure handoff AND the
  // attachment detach are skipped -- the detach alone clears the aggregate's geometry owner
  // (viewer-disconnected), which is what made the grace dead. A switch back within the grace keeps
  // ownerGeneration (no re-claim/PTY resize/reseed); the server runs the revoke, the departure
  // handoff and the detach when the grace expires (_onGeometryRevokeGraceExecute).
  const graceDeferred = !!session
    && _deps._revokeTerminalGeometryOwnerForIneligibleViewer(ctx.ws, id, 'view-hidden') === true;
  if (session && (graceDeferred || !_deps._handoffGeometryFocusAfterDeparture(session, id, ctx.ws, 'unsubscribe'))) {
    _deps._viewerArbitration(session, id);
    _deps._broadcastViewerRoles(session, id);
  }
  // Name this departure's cause -- the client lost the view
  // (view-hidden / unsubscribe), so the delivery stopped on purpose rather than by failure.
  if (!graceDeferred) _deps._notifyStateSyncClientDetached(id, ctx.ws, { source: 'view-lost' });
  // A session no longer viewed must not fire a queued
  // trailing-floor keyframe-req for it later.
  _deps._clearKeyframeFloorTimers?.(ctx.ws, id);
  _deps._forgetViewer(ctx.ws, id);
  try { ctx.ws._sessionRole && ctx.ws._sessionRole.delete(id); } catch {}
  if (session) _deps._flowOnViewerChange(session, id, ctx.ws);
  _runUnsubscribePrecache(ctx, id, msg);
}

// the read-only review tab(s)
// a socket currently has open, declared by the browser in the `view` frame's optional `reviewIds`.
// Only 32 entries are examined, only strings count, and an entry is kept only when it NAMES
// something this box knows: a worker row (`dbModule.getWorkerSession`) or a native review key whose
// lead resolves. Absent field ⇒ empty set, which is exactly today's behaviour for an old client.
const REVIEW_IDS_CAP = 32;
const NATIVE_REVIEW_KEY_RE = /^native:[^:]+:.+$/;

function _reviewIdsDeclared(ctx, msg) {
  const raw = Array.isArray(msg.reviewIds) ? msg.reviewIds : [];
  const reviewing = new Set();
  for (const entry of raw.slice(0, REVIEW_IDS_CAP)) {
    const key = typeof entry === 'string' ? entry : '';
    if (!key) continue;
    if (NATIVE_REVIEW_KEY_RE.test(key)) {
      if (ctx.getSession(key.slice('native:'.length, key.indexOf(':', 'native:'.length)))) reviewing.add(key);
      continue;
    }
    if (typeof _deps.dbModule?.getWorkerSession !== 'function') continue;
    let row = null;
    try { row = _deps.dbModule.getWorkerSession(key); } catch { row = null; /* expected: an unreadable row names no worker, so the key is not a declaration */ }
    if (row) reviewing.add(key);
  }
  return reviewing;
}

// The FIRST time a socket declares a FAILED worker open, stamp the row's runtime_json with
// a generation-matched `owner_opened_at_ms` and re-arm retention through the one entry -- which turns
// "failed stays until the owner opens it" into a live deadline. The read/merge/write style mirrors
// lib/api/sessions/parts/03-functions.js#_stampReportDelivered (seed {} for an empty column, keep every
// other key, never mutate a malformed non-empty value). A later declaration does not move the stamp.
function _stampOwnerOpenedIfFailed(id, retention) {
  const db = _deps.dbModule;
  let row = null;
  try { row = db.getWorkerSession(id); } catch { row = null; /* expected: an unreadable row has nothing to stamp */ }
  if (!row || !retention.isFailedRow(row)) return;
  let runtime = {};
  try { runtime = typeof row.runtime_json === 'string' && row.runtime_json ? JSON.parse(row.runtime_json) : {}; }
  catch { return; /* expected: a malformed runtime_json is never replaced -- the owner-open fact is simply lost rather than the row rewritten */ }
  if (!runtime || typeof runtime !== 'object' || Array.isArray(runtime)) return;
  const generation = Number(row.generation || 1);
  const existing = runtime.owner_opened_at_ms;
  if (existing && Number(existing.generation) === generation && Number.isFinite(Number(existing.at_ms))) return;
  runtime.owner_opened_at_ms = { generation, at_ms: Date.now() };
  try { db.updateWorkerSession(id, { runtime_json: JSON.stringify(runtime) }); }
  catch (err) {
    // REPORT: without the stamp the failed row simply stays un-scheduled, so this is
    // surfaced rather than thrown into the socket's frame handling.
    console.warn(`[worker-retention] failed to stamp owner-open for ${id}: ${err && err.message}`);
    return;
  }
  try { retention.rearmRetention(id); } catch { /* expected: retention bookkeeping only; the owner-open stamp above is the durable fact */ }
}

// Write ctx.ws.reviewing from the declaration, then hand the gained/lost diff to the two
// consumers -- the failed-worker owner-open stamp (worker keys) and the native expiry hook point
// (`onReviewKeysChanged(gainedKeys, lostKeys)`, a no-op until the natives are wired). The hook sees
// the NATIVE keys only: a worker key's gained/lost edge is the owner-open stamp above, and keeping the
// two apart is what lets native expiry work without re-reading worker rows.
function _applyReviewIds(ctx, msg) {
  const reviewing = _reviewIdsDeclared(ctx, msg);
  const previous = ctx.ws.reviewing instanceof Set ? ctx.ws.reviewing : new Set();
  ctx.ws.reviewing = reviewing;
  const gained = [];
  const lost = [];
  for (const key of reviewing) if (!previous.has(key)) gained.push(key);
  for (const key of previous) if (!reviewing.has(key)) lost.push(key);
  const retention = _deps.workerRetention;
  if (retention && typeof retention.isFailedRow === 'function' && typeof retention.rearmRetention === 'function') {
    for (const key of gained) if (!NATIVE_REVIEW_KEY_RE.test(key)) _stampOwnerOpenedIfFailed(key, retention);
  }
  if (typeof _deps.onReviewKeysChanged === 'function') {
    const nativeGained = gained.filter((key) => NATIVE_REVIEW_KEY_RE.test(key));
    const nativeLost = lost.filter((key) => NATIVE_REVIEW_KEY_RE.test(key));
    if (nativeGained.length || nativeLost.length) {
      try { _deps.onReviewKeysChanged(nativeGained, nativeLost); } catch (err) { console.warn('[ws] onReviewKeysChanged hook failed:', err && err.message); }
    }
  }
}

function handleView(ctx, msg, options = {}) {
  const requestedIds = Array.isArray(msg.ids) ? msg.ids.map(id => String(id || '')).filter(Boolean) : [];
  // Prune to live sessions -- a session the server no longer knows about cannot be viewed.
  const nextVisible = new Set();
  for (const id of requestedIds) {
    if (ctx.getSession(id)) nextVisible.add(id);
  }
  // what the user has on screen, independent of what
  // this socket receives frames for (a hidden window declares ids [] + shownIds).
  //
 // An IMPLIED view is NOT a statement about
  // the screen. `impliedView` below runs this same handler for a keystroke / keyframe-req /
  // terminal-bootstrap that names a session the socket never declared — a client bug served
  // deliberately — and unioning `nextVisible` into `shown` there made every such id look like
  // an open tab to park protection (`sessionIsDeclaredShown`), which is how phantom viewers
  // refused a Resume with `live_session_cap` while nothing was on screen. So an implied
  // call seeds `shown` from the ids the socket already declared (it must not ERASE a hidden
  // window's layout) and adds its own id ONLY when the caller stated it is really on screen
  // (`options.markShown`, set from `request.focused` — see lib/terminal-attach-geometry.js). A real
  // `view` frame (no `options.impliedId`) is unchanged.
  const impliedId = typeof options.impliedId === 'string' ? options.impliedId : '';
  const shown = new Set();
  if (Array.isArray(msg.shownIds)) {
    for (const raw of msg.shownIds) { const id = String(raw || ''); if (id && ctx.getSession(id)) shown.add(id); }
  }
  if (!impliedId) for (const id of nextVisible) shown.add(id);
  else if (options.markShown === true) shown.add(impliedId);
  ctx.ws.declaredShownIds = shown;
  ctx.ws.declaredActiveId = String(msg.activeId || '');
  const previousIds = ctx.ws.viewing instanceof Set ? ctx.ws.viewing : new Set();
  const activeId = String(msg.activeId || '');
  const focused = nextVisible.has(activeId) ? activeId : '';

  const gained = [];
  const lost = [];
  for (const id of nextVisible) if (!previousIds.has(id)) gained.push(id);
  for (const id of previousIds) if (!nextVisible.has(id)) lost.push(id);

  // Geometry arbitration is unchanged here: drive the existing
  // paint/geometry authority the same way the old set-visible message did. applyVisibleSet is
  // the single writer of ctx.ws.viewing -- the one per-socket view-set field (the
  // renamed field; there is no separate mirror field any more).
  ctx.sessionPaint.applyVisibleSet(ctx.ws, nextVisible);
  // The review-tab declaration rides the same frame (isOpenByOwner reads the
  // resulting ws.reviewing; a failed worker's first declaration stamps the owner-open fact).
  _applyReviewIds(ctx, msg);
  for (const id of gained) _viewGainId(ctx, id, options);
  for (const id of lost) _viewLoseId(ctx, id, msg);

  if (focused && focused !== ctx.ws.focused) {
    const focusedSession = ctx.getSession(focused);
    if (focusedSession) focusedSession._lastViewerProvokeAt = Date.now(); // focus change repaints
  }
  ctx.ws.focused = focused;

  // Preserve the client-state-sync ledger's subscription trail (client-health beacon input) --
  // two states now, no 'background' tier.
  for (const id of new Set([...previousIds, ...nextVisible])) {
    _deps._stateSyncClientLedger.noteSubscription({
      clientId: ctx.ws.clientId || '',
      socketGeneration: ctx.ws.socketGeneration || 0,
      sessionId: id,
      visibility: nextVisible.has(id) ? 'visible' : 'hidden',
      focused: id === focused,
    });
  }

  if (focused) {
    _deps._markLifecycleFocus(focused);
    const activeSession = ctx.getSession(focused);
    if (activeSession) {
      _deps._viewerArbitration(activeSession, focused);
      _deps._broadcastViewerRoles(activeSession, focused);
    }
  }
  _deps._pushViewingToWorker();
  // A view row needs a session to hang on -- the focused/first viewed id, else the
  // first id this declaration dropped. A declaration that touches no known session (empty set
  // after empty set) records nothing rather than a '' session row. `pruned` counts declared ids
  // the server did not know (they are never re-declared by the client's dedupe, so the row is
  // the only trace).
  const diagnosticId = focused || nextVisible.values().next().value || lost[0] || '';
  if (diagnosticId) {
    _deps.recordSessionDiagnostic(diagnosticId, 'view', {
      gained: gained.length,
      lost: lost.length,
      pruned: requestedIds.length - nextVisible.size,
      reason: String(msg.reason || ''),
 // name the socket and the
      // ids this declaration kept/lost, so a normal tab switch can no longer be read as "the box
      // dropped the session" (the row was filed under the focused id and carried neither ids
      // nor clientId). `sourceReason` is the page's own reason, forwarded by the hub .
      sourceReason: String(msg.sourceReason || '').slice(0, 48),
      clientId: String(ctx.ws.clientId || ''),
      keptIds: [...nextVisible].slice(0, 8),
      lostIds: lost.slice(0, 8),
      activeId: focused || '',
    });
  }
}

// A keystroke / keyframe-req / terminal-bootstrap for a session this socket never
// declared is a client bug, served anyway -- by running the SAME gained-view path a declaration
// would (attach + session.clients, the paint aggregate, grace cancel, parked-claim replay, and the
// worker set-viewing push), never a partial side-write of the socket's viewing set that leaves the worker's
// viewer set (or the fan-out's session.clients) behind. Focus is unchanged.
function impliedView(ctx, id, options = {}) {
  const current = ctx.ws.viewing instanceof Set ? [...ctx.ws.viewing] : [];
  handleView(ctx, {
    ids: [...current, id],
    activeId: String(ctx.ws.focused || ''),
    reason: 'view-implied',
    // An implied view carries the ids the socket already declared it shows, so it must not
    // erase what a hidden window declared (handleView seeds `shown` from exactly this list for
    // an implied call, and adds `id` itself only when `options.markShown` says it is really on
    // screen -- the implied id is NOT unioned in from `nextVisible` any more).
    shownIds: ctx.ws.declaredShownIds instanceof Set ? [...ctx.ws.declaredShownIds] : [],
  }, { ...options, impliedId: id });
}

// park protection asks what the user has OPEN, not who
// receives frames -- a hidden window declares ids [] but still shows its sessions. Pure.
// The loop binding is `client`, not the connection-closure name this extraction seam exists to
// eliminate: tests/ws-router-parity.test.js scans lib/ws/ source text including comments.
function sessionIsDeclaredShown(clients, id) {
  for (const client of clients || []) {
    if (client && client.readyState === 1 && client.declaredShownIds instanceof Set && client.declaredShownIds.has(id)) return true;
  }
  return false;
}

async function handleSubscribeStream(ctx, msg) {
  if (!msg.sessionId || !_deps._sessionStream) return;
  const _streamSession = ctx.getSession(msg.sessionId);
  // Resolve CTM tab ID to agent session ID
  let agentId = msg.sessionId;
  if (_streamSession && _streamSession._claudeSessionId) agentId = _streamSession._claudeSessionId;
  else {
    const codexLink = await _deps._ensureCodexThreadLinkOffThread(msg.sessionId, 'stream-subscribe');
    if (codexLink?.agentSessionId) agentId = codexLink.agentSessionId;
  }
  if (!ctx.ws._streamSubscriptions) ctx.ws._streamSubscriptions = new Map();
  if (!ctx.ws._streamSubscriptionsByCtm) ctx.ws._streamSubscriptionsByCtm = new Map();
  const previousAgentId = ctx.ws._streamSubscriptionsByCtm.get(msg.sessionId);
  if (previousAgentId && previousAgentId !== agentId) {
    const previousUnsub = ctx.ws._streamSubscriptions.get(previousAgentId);
    if (previousUnsub) {
      try { previousUnsub(); } catch {}
      ctx.ws._streamSubscriptions.delete(previousAgentId);
    }
  }
  // Avoid duplicate subscriptions
  if (ctx.ws._streamSubscriptions.has(agentId)) {
    ctx.ws._streamSubscriptionsByCtm.set(msg.sessionId, agentId);
    return;
  }
  // Send initial batch — include ctmSessionId so the client can find the
  // correct DOM element (conversation-view is keyed by CTM ID, not agent ID)
  const initEventsRaw = _deps._sessionCapture ? _deps._sessionCapture.getRecentEvents(agentId, 100) : _deps._sessionStream.getRecentEvents(agentId, 100);
  const initEvents = Array.isArray(initEventsRaw)
    ? initEventsRaw.map((e) => _deps._canonicalAgentWebEventAtIngress(msg.sessionId, e, _streamSession)).filter(Boolean)
    : initEventsRaw;
  if (ctx.ws.readyState === 1) {
    const afterSeq = Math.max(0, Number(msg.afterSeq || msg.after_seq || msg.lastSeq || msg.last_seq || 0) || 0);
    _deps._sendWsJsonBounded(ctx.ws, _deps.agentSessionKernel.buildStreamInitPayload({
      sessionId: agentId,
      ctmSessionId: msg.sessionId,
      events: initEvents,
      afterSeq,
    }));
  }
  // Subscribe to live events — include ctmSessionId for DOM lookup
  const _ctmIdForStream = msg.sessionId;
  const streamApi = _deps._sessionCapture || _deps._sessionStream;
  const unsub = streamApi.subscribe(agentId, (evt) => {
    if (ctx.ws.readyState !== 1) return;
    const canonical = _deps._canonicalAgentWebEventAtIngress(_ctmIdForStream, evt);
    const payload = _deps._streamEventWsPayload(_ctmIdForStream, evt, canonical);
    if (!payload) return;
    if (!_deps._sendWsJsonBounded(ctx.ws, payload)) _deps._markStreamBehind(ctx.ws, _ctmIdForStream, payload.seq || 0);
  });
  ctx.ws._streamSubscriptions.set(agentId, unsub);
  ctx.ws._streamSubscriptionsByCtm.set(msg.sessionId, agentId);
}

function register() {
  registerWsHandlers('lifecycle', {
    'lifecycle-draft': async (ctx, msg) => handleLifecycleDraft(ctx, msg),
    'wake-tui-painted': async (ctx, msg) => handleWakeTuiPainted(ctx, msg),
    'park': async (ctx, msg) => handleParkMessage(ctx, msg),
    'pin': async (ctx, msg) => handlePin(ctx, msg),
    'wake': async (ctx, msg) => handleWake(ctx, msg),
    'prewarm': async (ctx, msg) => handlePrewarm(ctx, msg),
    'kill': async (ctx, msg) => _deps.handleKill(ctx.ws, msg),
    // The verdict/adopt
    // round-trip ack. Handler stays in server.js (same dispatch-only pattern
    // as 'kill' above) — it mutates session._authorityVerdictAcks directly.
    'authority-verdict-ack': async (ctx, msg) => _deps.handleAuthorityVerdictAck(ctx.ws, msg),
    'subscribe-stream': async (ctx, msg) => handleSubscribeStream(ctx, msg),
 // replaces
    // 'subscribe'/'unsubscribe'/'set-visible' — see handleView above.
    'view': async (ctx, msg) => handleView(ctx, msg),
  });
}

module.exports = { configure, register, impliedView, sessionIsDeclaredShown, handleLifecycleDraft };
