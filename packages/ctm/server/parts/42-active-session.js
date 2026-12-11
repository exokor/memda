const S = require('../state');
const { resolveTitleView, membershipForRow } = require('../../lib/session-title/policy');
const wsOutbound = require('./01-ws-outbound');
const pdbOwner = require('./05-db-owner');
const runCtm = require('./06-run-ctm');
const getHeadless = require('./08-get-headless');
const checkpointWal = require('./10-checkpoint-wal');
const recentSession = require('./16-recent-session');
const markServer = require('./19-mark-server');
const broadcastAnalysis = require('./25-broadcast-analysis');
const terminalTail = require('./28-terminal-tail');
const waitState = require('./30-wait-state');
const resumeLifecycle = require('./32-resume-lifecycle');
const phandleKill = require('./39-handle-kill');
const sessionPayload = require('./44-session-payload');
const heartbeatToken = require('./46-heartbeat-token');
const refreshSession = require('./47-refresh-session');
const apiInstance = require('./48-api-instance');
const createHost = require('./56-create-host');
const path = require('path');
const _TITLE_INFO_TTL_MS = 1000;



function _tripMemdaTurnWatchdog(session) {
  const turnId = session._memdaRuntimeTurnId || '';
  const lastAtMs = Number(session._memdaLastPartAt || Date.now());
  const appended = waitState._appendMemdaTurnTerminal(session, turnId, {
    status: 'interrupted_infra',
    reason: 'watchdog_quiet',
    source: 'watchdog',
    detectedBy: 'watchdog',
    message: `Memda went quiet for over ${Math.max(1, Math.round(S.MEMDA_TURN_QUIET_MS / 60000))} minute(s) — nothing is running now.`,
    lastActivityAt: new Date(lastAtMs).toISOString(),
  });
  // Guard already tripped for this turn (e.g. it settled between the snapshot and
  // this call) — never abort a turn we didn't just close.
  if (!appended) return;
  console.warn(`[memda-turn-watchdog] session=${session.id} quiet for ${Date.now() - lastAtMs}ms — closing turn ${turnId || '(unknown)'} and aborting.`);
  session._memdaInfraAbort = {
    code: 'MEMDA_WATCHDOG_QUIET',
    message: 'Memda stopped responding and the infrastructure watchdog closed the run.',
    detectedAt: Date.now(),
  };
  // Read by the turn-finally block's permission-expiry push to
  // tell a watchdog kill apart from a plain cancel/run-end so the browser
  // gets the true reason ('watchdog_quiet'), not a generic one.
  session._memdaWatchdogTripped = true;
  try { session.abortController && session.abortController.abort(); } catch {}
}

function _memdaTurnWatchdogTick() {
  const now = Date.now();
  const snapshot = [];
  const byId = new Map();
  // Computed ONCE per tick (not per session) so the pure helper stays
  // pure. _runLiveStatusHeartbeat (the refresh's only caller) early-returns
  // with zero WS clients and never calls _refreshMemdaPendingPermissionsOffThread
  // at all, so with no browser attached `refreshedAt` is legitimately never
  // stamped — that's "nobody asked", not "the read pool is down", and must not
  // be read as unavailable evidence (see resolveMemdaTurnExecutionPhase's
  // refreshExpected doc comment for why this must gate staleness specifically).
  const refreshExpected = S.wss.clients.size > 0;
  for (const session of S.sessions.values()) {
    if (!session || session.type !== 'memda' || !session.abortController) continue;
    byId.set(session.id, session);
    // The watchdog tick has
    // three sources, ANY of which parks the turn. The rule to
    // preserve: a session may only be watchdog-killed on affirmative evidence
    // that nothing is parked; absence of evidence is never permission to
    // kill. A past incident was exactly the old
    // single-source version failing OPEN when its one source (the projection)
    // went stale from a timed-out off-thread refresh.
    const executionPhase = S.serverConfig.CTM_MEMDA_PARK_LIVENESS !== '0'
      ? S.resolveMemdaTurnExecutionPhase({
          projectionSaysParked: !!markServer._memdaPendingPermissionProjection(session, now),
          snapshotFresh: S.isMemdaPermissionSnapshotFresh({
            refreshedAt: session._memdaPendingPermissionSnapshot?.refreshedAt,
            now,
            refreshIntervalMs: S.MEMDA_PERMISSION_PROJECTION_REFRESH_MS,
          }),
          refreshExpected,
          // In-memory only (a Set maintained beside the _memdaLastPartAt bump
          // above) — no DB/fs read here. This tick reads ONLY in-memory
          // timestamps by design (see the comment above MEMDA_TURN_QUIET_MS);
          // getPendingEscalations is a synchronous main-thread better-sqlite3
          // call and, even though it's indexed on session_id, running it once
          // per active memda session on every 30s tick would be exactly the
          // kind of main-thread DB read this watchdog was built to avoid.
          pendingEscalationRowsExist: !!(session._memdaOpenPermissionIds
            && session._memdaOpenPermissionIds.size > 0),
        })
      : (markServer._memdaPendingPermissionProjection(session, now) ? 'awaiting_permission' : 'running');
    snapshot.push({
      id: session.id,
      active: true,
      lastPartAt: Number(session._memdaLastPartAt || 0),
      startedAt: Number(session._memdaTurnStartedAt || 0),
      executionPhase,
    });
  }
  const quietIds = S.selectQuietMemdaTurns(snapshot, { now, quietMs: S.MEMDA_TURN_QUIET_MS });
  for (const id of quietIds) {
    const session = byId.get(id);
    if (session) _tripMemdaTurnWatchdog(session);
  }
}

function _startMemdaTurnWatchdog() {
  if (S._memdaTurnWatchdogTimer || process.env.MEMDA_TURN_WATCHDOG === '0') return;
  S._memdaTurnWatchdogTimer = S._perfTracker.namedInterval('timer:memda-turn-watchdog', _memdaTurnWatchdogTick, S.MEMDA_TURN_WATCHDOG_TICK_MS);
  if (typeof S._memdaTurnWatchdogTimer.unref === 'function') S._memdaTurnWatchdogTimer.unref();
}

// This used to discard `_cancelMemdaSessionTurn`'s result and send
// no reply at all, so the Stop button could sit armed forever with no visible
// outcome. Every cancel request now gets exactly one memda-cancel-ack, even
// when there was nothing to cancel (`alreadyIdle: true`). The
// client half of memda-cancel-ack is a later change's job; sending it now is harmless.
function handleMemdaCancel(ws, msg) {
  const ownerDecision = apiInstance._sessionOwnerDecision(msg.id);
  if (!ownerDecision.ok) {
    if (apiInstance._ownerDecisionInvalidRequest(ownerDecision)) return;
    apiInstance._emitOwnerMismatchDiagnostic(ownerDecision);
  }
  const result = _cancelMemdaSessionTurn(msg.id, 'ws');
  wsOutbound._wsSend(ws, JSON.stringify({
    type: 'memda-cancel-ack',
    id: msg.id,
    delivered: !!result?.delivered,
    alreadyIdle: !!result?.alreadyIdle,
    message: result?.message || '',
  }));
}

function _cancelMemdaSessionTurn(sessionId, source = 'ws') {
  const session = S.sessions.get(sessionId);
  if (!session) return { ok: false, error: 'session_not_found' };
  if (session.type !== 'memda') return { ok: false, error: 'not_memda_session' };
  if (session.abortController) {
    session._memdaCancelRequested = true;
    // Scope the stop to the live turn — flipping every active-status task also
    // captures stale leftovers from prior turns, which then pin the work bar
    // to "Stopping" because completeTurn only clears the current turnId.
    S.runtimeWorkRegistry.requestStop(session.id, { turnId: session._memdaRuntimeTurnId || '' });
    terminalTail._broadcastRuntimeWorkState(session.id, 'turn-stopping');
    session.abortController.abort();
    wsOutbound.recordSessionDiagnostic(session.id, 'memda-cancel-requested', { source });
    // Aborting the local request does NOT stop the run. Memda dispatches coding
    // turns through runDetached precisely so a dropped connection cannot kill a
    // long turn, so cancellation has to be an explicit request keyed by the run
    // id. Without this the turn kept executing after Stop while the UI said
    // "Nothing is running now" — a cancelled run that overlaps
    // the next prompt's run.
    //
    // Fire-and-forget: the local abort has already happened and the UI state
    // above does not depend on the reply. Both outcomes are recorded, so a stop
    // that never reached Memda leaves a trace instead of looking successful.
    const codingRunId = String(session._memdaRuntimeTurnId || '');
    if (codingRunId) {
      S.memdaClient.requestJson('/api/memda/coding/stop', {
        method: 'POST',
        body: { codingRunId, reason: `ctm_${source}` },
      }).then((reply) => {
        wsOutbound.recordSessionDiagnostic(session.id, 'memda-cancel-delivered', {
          codingRunId, running: reply?.running === true,
        });
      }).catch((error) => {
        wsOutbound.recordSessionDiagnostic(session.id, 'memda-cancel-delivery-failed', {
          codingRunId, error: error?.message || String(error),
        });
      });
    }
    return { ok: true, delivered: true, key: 'memda_cancel', stream: 'memda' };
  }
  return {
    ok: true,
    delivered: false,
    alreadyIdle: true,
    key: 'memda_cancel',
    stream: 'memda',
    message: 'Memda is not running a turn.',
  };
}

function _broadcastMemdaPermissionReceipt(receipt) {
  if (!receipt || !receipt.sessionId && !receipt.requestId) return;
  const sessionId = receipt.sessionId || '';
  const session = S.sessions.get(sessionId);
  if (!session) return;
  const status = receipt.state === 'resolved' ? 'resolved'
    : (receipt.state === 'denied' ? 'denied'
      : (receipt.state === 'expired' ? 'expired'
        : (receipt.state === 'forwarding' ? 'forwarding' : 'stale')));
  const payload = JSON.stringify({
    type: 'memda-permission-ack',
    id: session.id,
    permId: receipt.requestId,
    resolutionId: receipt.resolutionId,
    status,
    state: receipt.state,
    decision: receipt.action,
    retryable: Boolean(receipt.retryable),
    persistRefused: Boolean(receipt.persistRefused),
    persistReason: receipt.persistReason || '',
    persistMessage: receipt.persistMessage || '',
    code: receipt.code || '',
  });
  for (const client of session.clients) {
    if (client.readyState === 1) wsOutbound._wsSend(client, payload);
  }
}

async function handleMemdaPermissionResponse(ws, msg) {
  const session = S.sessions.get(msg.id);
  if (!session || session.type !== 'memda') {
    wsOutbound._wsSend(ws, JSON.stringify({ type: 'memda-permission-ack', id: msg.id || '', permId: msg.permId || '', status: 'stale', code: 'permission_session_not_found' }));
    return;
  }
  const ownerDecision = await apiInstance._sessionOwnerDecisionAsync(msg.id);
  if (!ownerDecision.ok) {
    if (apiInstance._ownerDecisionInvalidRequest(ownerDecision)) {
      wsOutbound._wsSend(ws, JSON.stringify({ type: 'memda-permission-ack', id: session.id, permId: msg.permId || '', status: 'stale', code: 'permission_session_invalid' }));
      return;
    }
    apiInstance._emitOwnerMismatchDiagnostic(ownerDecision);
  }
  let replyResult = null;
  const ackToSession = (status, code = '') => {
    const payload = JSON.stringify({
      type: 'memda-permission-ack', id: session.id, permId: msg.permId, status, decision: msg.decision,
      persistRefused: Boolean(replyResult?.persistRefused),
      persistReason: replyResult?.persistReason || '',
      persistMessage: replyResult?.persistMessage || '',
      code,
    });
    for (const client of session.clients) {
      if (client.readyState === 1) wsOutbound._wsSend(client, payload);
    }
  };
  // Chat and coding permissions share Memda's PermissionService pending map and
  // durable reply API. Map the card's decision to once/always/reject.
  if (!msg.permId) {
    wsOutbound._wsSend(ws, JSON.stringify({ type: 'memda-permission-ack', id: session.id, permId: '', status: 'stale', code: 'permission_request_id_required' }));
    return;
  }
  if (Number(msg.schemaVersion || msg.schema_version || 1) >= 2) {
    const receipt = await S.permissionResolutionCoordinator.resolve({
      sessionId: session.id,
      requestId: msg.permId,
      expected: msg.expected && typeof msg.expected === 'object' ? msg.expected : {},
      resolutionId: msg.resolutionId || msg.resolution_id || '',
      action: msg.decision,
      message: msg.reason || '',
      sandboxAction: msg.sandboxAction || msg.sandbox_action || '',
    });
    replyResult = receipt;
    if (receipt.status === 200) {
      await S.resolveMemdaApprovalLifecycle({
        db: S.dbModule, runtimeApprovals: S.runtimeApprovals, permId: msg.permId, sessionId: session.id, decision: msg.decision,
      });
    }
    _broadcastMemdaPermissionReceipt({ ...receipt, sessionId: session.id });
    return;
  }
  const reply = msg.decision === 'allow_always_user' ? 'always_user'
    : (msg.decision === 'allow_always_project' || msg.decision === 'allow_always' ? 'always_project'
      : (msg.decision === 'deny' ? 'reject' : 'once'));
  try {
    replyResult = await S.memdaClient.requestJson(`/api/memda/permissions/${encodeURIComponent(msg.permId)}/reply`, {
      method: 'POST',
      // Pass the command + project root so Memda can persist an "always" rule when
      // the original turn is gone (orphaned card), so the resumed turn won't re-park.
      body: {
        reply,
        message: msg.reason || '',
        action: msg.sandboxAction || msg.sandbox_action || '',
        command: msg.command || '',
        tool: msg.tool || 'run_shell',
        projectRoot: session.cwd || '',
        permissionContextId: msg.permissionContextId || msg.permission_context_id || '',
        toolCallId: msg.toolCallId || msg.tool_call_id || '',
        turnId: msg.turnId || msg.turn_id || '',
      },
    });
  } catch (e) {
    // Network-level failure forwarding to Memda (down/unreachable). Surface it so
    // the card stops spinning rather than falsely showing "Allowed".
    console.error('[memda-permission] reply forward failed:', e.message);
    ackToSession('expired');
    return;
  }

  const { ackStatus } = S.classifyMemdaPermissionReply(replyResult, msg.decision);
  await S.resolveMemdaApprovalLifecycle({
    db: S.dbModule,
    runtimeApprovals: S.runtimeApprovals,
    permId: msg.permId,
    sessionId: session.id,
    decision: msg.decision,
  });
  // Legacy compatibility is live-only. An orphan never resumes from client text.
  ackToSession(ackStatus);
}

function handleRename(ws, msg) {
  const { id } = msg;
  const requestedTitle = msg.title || msg.label;
  if (!id || !requestedTitle) return;
  const trimmed = String(requestedTitle).trim().slice(0, 120);
  if (!trimmed) return;
  // For a
  // BOX-owned id the WS frame writes nothing — the same client gesture also sends the HTTP POST
  // (public/index.html:27959,27968), which is the single writer. No local write, no echo, no broadcast.
  if (S.remoteMachineCatalog.getMirrorSessionMachine(id)) return;

  // Update in-memory session if active
  const session = broadcastAnalysis.findLiveSessionByAnyId(id);
  const liveSessionId = session ? session.id : id;
  if (session) {
    session.title = trimmed;
    session.label = trimmed;
    session.userRenamed = true;
    _invalidateTitleInfoCache(session);
  }

  getHeadless._persistSessionRenameOnDbOwner(id, liveSessionId, trimmed);

  // The mirror attempt above is async and hasn't settled yet, so this
  // immediate echo's titleMirror was always null/stale, and no client ever read it — it
  // cost a synchronous DB read on every rename for nothing. Dropped from THIS reply only;
  // the requester learns the FINAL mirror state from the 'sessions' list refresh that
  // _emitTitleMirrorUpdate triggers once mirrorSessionTitle settles (see below), and
  // _titleMirrorForClient stays in use there.
  wsOutbound._wsSend(ws, JSON.stringify({ type: 'renamed', id, title: trimmed, label: trimmed }));
  S.sessionEvents.emit('session:renamed', { id, title: trimmed, label: trimmed });
  heartbeatToken.broadcastSessionList(false, { reason: 'session-rename' });
}

// Observe a session's live working directory (reported by the UI, or by an agent hook when the
// agent itself `cd`s to another worktree) and adapt: record it as the runtime work context,
// persist it for restart, and schedule a debounced branch recheck so the tab chip follows the
// session to wherever it actually is. No-op (returns false) when the cwd is unchanged, so it is
// cheap to call from hot hook paths. Returns true when the cwd changed.
function _observeSessionCwd(id, session, newCwd, source) {
  if (!session || !newCwd) return false;
  const normalized = S.normalizeWorkspacePath(newCwd);
  if (!normalized) return false;
  const mappedResumeCwd = _mappedResumeProjectCwdForObservedSession(id, session);
  if (mappedResumeCwd && mappedResumeCwd !== normalized) {
    const sourceLabel = String(source || 'cwd-observed').trim() || 'cwd-observed';
    const known = S.normalizeWorkspacePath(session._runtimeWorkContext?.cwd || session.cwd || '');
    const details = {
      source: sourceLabel,
      observed_cwd: normalized,
      mapped_cwd: mappedResumeCwd,
      provider: 'codex',
    };
    console.warn(`[ctm] ignored stale Codex cwd observation for ${String(id || '').slice(0, 8)}: ${normalized} -> ${mappedResumeCwd}`);
    wsOutbound.recordSessionDiagnostic(id, 'codex-cwd-observation-guarded', details);
    try {
      S.telemetry.track('session_identity_codex_cwd_observation_guarded', {
        session_id: String(id || '').slice(0, 8),
        source: sourceLabel,
      });
    } catch {}
    void pdbOwner._detachOwnerMutation('guarded-codex-cwd', () => S.dbModule.updateStartupTaskCwd(id, mappedResumeCwd));
    if (known !== mappedResumeCwd) {
      phandleKill._recordSessionRuntimeWorkContext(session, {
        cwd: mappedResumeCwd,
        source: `${sourceLabel}:mapped-resume-cwd`,
        confidence: 'mapped',
      });
      refreshSession._scheduleBranchRecheck(id, 250);
      return true;
    }
    return false;
  }
  const known = S.normalizeWorkspacePath(session._runtimeWorkContext?.cwd || session.cwd || '');
  if (normalized === known) return false; // unchanged — nothing to adapt
  phandleKill._recordSessionRuntimeWorkContext(session, {
    cwd: newCwd,
    source: source || 'cwd-observed',
    confidence: 'current',
  });
  // Update startup_tasks so the new cwd survives CTM restart
  void pdbOwner._detachOwnerMutation('observed-session-cwd', () => S.dbModule.updateStartupTaskCwd(id, newCwd));
  refreshSession._scheduleBranchRecheck(id, 250);
  return true;
}

function _resumeArgsListForMappedCwd(args) {
  if (Array.isArray(args)) return args;
  if (typeof args === 'string') {
    try {
      const parsed = JSON.parse(args);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function _mappedResumeProjectCwdForObservedSession(id, session) {
  const agentType = S.normalizeAgentType(session?.agentType || session?._providerId || '')
    || S.detectAgentType(session?.cmd || '')
    || S.normalizeAgentType(session?.type || '');
  if (agentType !== 'codex') return '';
  const resume = S.extractResumeTarget(agentType, _resumeArgsListForMappedCwd(session?.args));
  if (!resume?.sessionId) return '';
  const mapped = resumeLifecycle._ctmExpectedCodexResumeCwd(id, resume.sessionId, '');
  return S.normalizeWorkspacePath(mapped || '');
}

function handleUpdateSessionCwd(ws, msg) {
  const { id, cwd: newCwd } = msg;
  if (!id || !newCwd) return;
  const session = S.sessions.get(id);
  if (!session) return;
  _observeSessionCwd(id, session, newCwd, 'update-session-cwd');
  heartbeatToken.broadcastSessionList(false, { reason: 'session-cwd' });
}

// Resolve the live session from a provider hook payload and adapt to its reported cwd. Safe to
// call from any hook route: a no-op when the payload carries no cwd or no resolvable live session
// (e.g. providers whose stop hook omits cwd — those still get branch-in-place via the 30s sweep).
function _observeHookCwd(payload, source) {
  try {
    const cwd = payload && payload.cwd;
    if (!cwd) return;
    const token = payload.session_id || payload['thread-id'] || payload.thread_id || '';
    if (!token) return;
    const session = broadcastAnalysis.findLiveSessionByAnyId(token);
    if (!session || !session.id) return;
    if (_observeSessionCwd(session.id, session, cwd, source)) heartbeatToken.broadcastSessionList(false, { reason: 'session-cwd' });
  } catch {}
}
function _observeWorkspaceActivity(provider, route, payload) {
  const activity = S.normalizeWorkspaceActivity(provider, route, payload);
  if (!activity) return;
  // CTM_SESSION_ID is a routing hint, never permission to claim another live
  // tab. When present it must resolve to the same session selected by the
  // provider's live mapping.
  const declaredId = String(payload?.ctm_id || '').trim();
  const mapped = broadcastAnalysis.findLiveSessionByAnyId(activity.sourceId);
  if (!mapped || (declaredId && mapped.id !== declaredId)) return;
  const session = S.getSession(mapped.id);
  if (!session) return;
  S._workspaceTrackingRuntime.observe(session, activity).then((result) => {
    if (result?.accepted) refreshSession._scheduleBranchRecheck(session.id, 250);
  }).catch((error) => wsOutbound.recordSessionDiagnostic(session.id, 'workspace-tracking-unavailable', { code: error?.code || 'observation_failed' }));
}

function _observeMemdaWorkspaceActivity(session, runtimeTurnId, event) {
  const activity = require('../../lib/memda-workspace-activity').memdaWorkspaceActivity(session.id, runtimeTurnId, event);
  if (!activity || S.getSession(session.id) !== session) return;
  S._workspaceTrackingRuntime.observe(session, activity).then((result) => {
    if (result?.accepted) refreshSession._scheduleBranchRecheck(session.id, 250);
  }).catch((error) => wsOutbound.recordSessionDiagnostic(session.id, 'workspace-tracking-unavailable', { code: error?.code || 'observation_failed' }));
}

// The restore-choice callers keep this named wrapper; the ingress facade owns the
// guard itself — the live stream's CURRENT link for the exact CTM <-> provider pair, or '' when the
// pair is not linked right now.
function _linkedNativeSourcePath(ctmSessionId, providerSessionId) {
  return S.ingress.linkedNativeSourcePath(ctmSessionId, providerSessionId);
}

// Sessions the WS inventory lists: all except those whose user close was accepted (being retired).
function _listableSessions() {
  return Array.from(S.sessions.values()).filter(s => !s._userCloseAccepted);
}

function handleList(ws) {
  _prewarmBroadcastPayloadCaches(_listableSessions(), { minMisses: 1 });
  // The 'sessions' channel classifies as 'bulk' in ws-send-admission, which drops silently for a
  // hidden client — but THIS reply is solicited (the client just asked via {type:'list'}), not
  // unsolicited push traffic. Admit it regardless of visibility so a hidden/backgrounded tab that
  // requests a fresh list still gets one instead of waiting on a wake digest that may never come.
  // The solicited reply names the sequence its rows belong to, and the
  // socket's delta cursor is set to it — the reply is a list, so a following delta must be diffed
  // against exactly this frame, not against whatever broadcast preceded the request.
  // A PEER socket's solicited reply is the provider-OWNER-LOCAL
  // rows — never the merged browser list, which is where received third-party rows live. This
  // includes a VIEWER peer (its SOLICITED reply is owner-local too; only UNSOLICITED fan-out
  // excludes it). The owner-local selection runs BEFORE the remote merge, so a foreign row is never
  // materialized on this path and its bytes are never built.
  const peerStream = S._peerCatalogStream;
  const isPeer = !!(peerStream && peerStream.isPeer(ws));
  const listSeq = S._broadcastPayload && typeof S._broadcastPayload.getListSeq === 'function'
    ? S._broadcastPayload.getListSeq() : undefined;
  // The LOCAL lightweight rows, built ONCE, before the branch. A peer's reply
  // is selected out of exactly this array, so the REMOTE merge is never reached on the peer path;
  // the peer branch still gets the
  // SAME `program` annotate the broadcast applies (server/parts/46-heartbeat-token.js), so a
  // reply-seeded baseline carries the stamp too; a browser keeps the merged projection byte for byte.
  const localRows = _listableSessions().map(s => sessionPayload._sessionPayload(s, { lightweight: true }));
  const payload = { type: 'sessions', restoring: S._restoreInProgress, sessions: [] };
  if (isPeer) {
    // The peer stream's own sequence and identity; `machinesPending` (fleet-wide metadata) is omitted.
    const peerFields = peerStream.envelopeFields();
    const peerSeq = S._peerCatalogPayload && typeof S._peerCatalogPayload.getListSeq === 'function'
      ? S._peerCatalogPayload.getListSeq() : undefined;
    // The withheld split decides the frame's `complete`. Only rows the host could not
    // PROVE it owns (unproven) make a frame incomplete; a provably foreign row does not — it is not
    // this box's session at all, so its absence proves nothing.
    const picked = peerFields ? peerStream.ownerLocalRows(localRows) : null;
    // Unknown identity ⇒ nothing is exported (never guess an owner), and the reply is
    // never complete: an empty `sessions` from an unknown identity is a proof gap, not an empty catalog.
    payload.sessions = picked ? require('../../lib/program/payload-program').annotateProgramRows(picked.rows, {}) : []; // The solicited reply is program-annotated like the broadcast — see 46-heartbeat-token.js
    payload.complete = !!picked && picked.unproven === 0;
    if (peerFields) Object.assign(payload, peerFields);
    if (peerSeq !== undefined) payload.listSeq = peerSeq;
    // The reply is sent DIRECTLY (never through the serializer, which would advance the
    // shared stream behind every other recipient), so this socket holds no sequence of that stream —
    // its next peer broadcast is a consistent FULL list rather than a delta on a base it never had.
    ws._sessionsListSeq = null;
  } else {
    // Local live rows ∪ remote rows, deduped by ctm session id with a LOCAL
    // id always winning. With zero registered machines mergeSessionRows returns this exact array, so
    // the payload is byte-identical to the earlier one.
    payload.sessions = require('../../lib/program/payload-program').annotateProgramRows(S.remoteMachineCatalog.mergeSessionRows(localRows), {}); // `program` per row, one cached membership read
    // The wait window is why the count matters:
    // how many ENABLED machines have not delivered a list yet — a restored `ui_tab_order` id the
    // client cannot resolve may still be on its way, so it must not be dropped from the pref.
    // ABSENT on a single-machine install (zero registered machines), so that payload stays
    // byte-identical to today's — which is also why the helpers are read defensively: a
    // zero-machine catalog stub (tests/broadcast-serialize.test.js's sliced sandbox) has neither.
    if (typeof S.remoteMachineCatalog.hasEnabledMachines === 'function' && S.remoteMachineCatalog.hasEnabledMachines()) {
      payload.machinesPending = S.remoteMachineCatalog.catalogPendingCount();
    }
    if (listSeq !== undefined) payload.listSeq = listSeq;
    ws._sessionsListSeq = listSeq === undefined ? null : listSeq;
  }
  // The reply is the broadcast envelope shape, produced by the ONE canonical serializer
  // (`lib/broadcast-serialize.js` `serializeSessionListEnvelope`) instead of a second hand-rolled
  // JSON.stringify — the reply and a broadcast of the same rows cannot drift apart, and the peer
  // fields assigned above ride its fixed key order.
  const listPayload = require('../../lib/broadcast-serialize').serializeSessionListEnvelope(payload);
  // This is the SOLICITED reply to a
  // `list`, so it names itself in the outbound counter -- a hub polling every 15 s is exactly what
  // sessionsFull['list-reply'] must be able to price apart from an ordinary broadcast.
  wsOutbound._wsSend(ws, listPayload, { class: 'interactive', channel: 'sessions', cause: 'list-reply' });
  createHost._kickPendingAutoResumeDeferred('client-list');
  // If restore already finished, this client missed the broadcast — send it now.
  // `_restoreInProgress` alone is not sufficient: the server accepts sockets before
  // _restoreSessionsAsync has finished its launch-readiness preflight, so there is a
  // short boot window where no restore loop is running but startup is not ready.
  if (S._restoreCompletedAt > 0 && !S._restoreInProgress) {
    wsOutbound._wsSend(ws, JSON.stringify({ type: 'server-ready' }));
  }
  // A BROWSER
  // just asked for its list, so the saved tabs it is about to restore demand their owners NOW — probe
  // them and fetch their catalogs, instead of paying for the whole roster. This is the ONLY trigger
  // (never a peer/control/viewer catalog request, a role promotion or a timer), it fires AFTER the
  // reply (the first reply may legitimately be pending `machinesPending`), and the existing catalog
  // onChange publishes the completion. Fire-and-forget with a reported failure; never awaited here.
  if (!isPeer) {
    const interests = S.remoteTabInterests;
    if (interests && typeof interests.restore === 'function') {
      const failed = (error) => wsOutbound.recordSessionDiagnostic('', 'remote-tab-restore-failed', {
        code: String((error && error.code) || 'restore_failed'),
      });
      try {
        const pending = interests.restore();
        if (pending && typeof pending.catch === 'function') pending.catch(failed);
      } catch (error) {
        failed(error);
      }
    }
  }
}

function _activeSessionFileInfo(s, agentType) {
  const cached = _cachedActiveSessionFileInfo(s, { allowColdRead: false });
  if (cached.filePath || cached.modifiedAt) return cached;

  if (agentType === 'codex' && s._claudeSessionId) {
    const rolloutInfo = S.codexRolloutHistory._matchingPublishedCodexRollout(s);
    if (rolloutInfo?.path) {
      return {
        filePath: rolloutInfo.path,
        fileSize: rolloutInfo.fileSize || 0,
        modifiedAt: rolloutInfo.modifiedAt,
        _stat: Number.isFinite(rolloutInfo.mtimeMs)
          ? { size: rolloutInfo.fileSize || 0, mtimeMs: rolloutInfo.mtimeMs }
          : undefined,
      };
    }
  }

  return _runtimeActiveSessionFileInfo(s);
}

function _runtimeActiveSessionFileInfo(s) {
  if (!s) return { filePath: '', fileSize: 0, modifiedAt: '' };
  const inferredPath = s.jsonlPath
    || s.jsonl_path
    || s._tokenJsonlPath
    || (s._claudeProjectDir && s._claudeSessionId ? path.join(s._claudeProjectDir, `${s._claudeSessionId}.jsonl`) : '');
  return {
    filePath: inferredPath || '',
    fileSize: Math.max(0, Number(s.fileSize || s.file_size || s._resumeLoadingFileSize || 0) || 0),
    modifiedAt: s.modifiedAt || s.modified_at || s.updatedAt || s.updated_at || '',
  };
}

function _cachedActiveSessionFileInfo(s, options = {}) {
  if (!s?.id) return { filePath: '', fileSize: 0, modifiedAt: '' };
  const now = Date.now();
  const c = s._fileInfoPayloadCache;
  if (S._BROADCAST_PAYLOAD_CACHE) {
    if (c && (now - c.at) < S._BROADCAST_PAYLOAD_CACHE_TTL_MS) return c.value;
  }
  const value = (c && c.value) || _runtimeActiveSessionFileInfo(s);
  if (options.allowColdRead !== false) {
    _prewarmBroadcastPayloadCaches([s], { minMisses: 1 });
  }
  return value;
}

function _activeSessionStreamPath(s) {
  if (!s?._claudeSessionId) return '';
  const agentType = s.type === 'memda'
    ? 'memda'
    : (S.normalizeAgentType(s.agentType || s._providerId) || S.detectAgentType(s.cmd || '') || 'shell');
  const fileInfo = _activeSessionFileInfo(s, agentType);
  if (fileInfo.filePath) return fileInfo.filePath;
  if (agentType !== 'codex' && s._claudeProjectDir) return path.join(s._claudeProjectDir, `${s._claudeSessionId}.jsonl`);
  return '';
}

function _materializeActiveAgentMapping(s, agentType, fileInfo) {
  const agentSessionId = s?._claudeSessionId || '';
  if (!s?.id || !agentSessionId || agentType === 'shell') return;
  try {
    const existing = S.dbModule.getAgentSession(agentSessionId);
    if (existing?.ctm_session_id === s.id) return;
    if (existing?.ctm_session_id && existing.ctm_session_id !== s.id) return;
    void pdbOwner._detachOwnerMutation('materialize-active-agent-mapping', () => S.dbModule.upsertSession(s.id, {
      agentSessionId,
      providerResumeId: agentType === 'codex' ? (s._providerResumeId || agentSessionId) : '',
      provider: agentType,
      cwd: s.cwd || '',
      projectPath: s.cwd || '',
      title: s.label || '',
      jsonlPath: fileInfo?.filePath || '',
      fileSize: fileInfo?.fileSize || 0,
      modifiedAt: fileInfo?.modifiedAt || '',
      model: s.model_id || '',
      gitBranch: s.branch || '',
      hostname: S.HOSTNAME,
    }));
  } catch (e) {
    if (e.code !== 'E_CROSS_TAB_CLAIM') {
      console.error('[session-payload] materialize agent mapping error:', e.message);
    }
  }
}

function _activeAgentSessionsForPayload(s, agentType, fileInfo, options = {}) {
  if (options.materialize !== false) _materializeActiveAgentMapping(s, agentType, fileInfo);
  // Lightweight broadcast path (materialize:false, useFileStats:false): the result is a slow-
  // changing projection of agent_sessions rows. Memoize per session with the short TTL so a
  // 200ms broadcast burst doesn't re-run getAgentSessions + per-row mapping N times. Only this
  // exact (read-only, no-file-stats) shape is cached; the heavyweight path always recomputes.
  const cacheable = S._BROADCAST_PAYLOAD_CACHE && s && options.materialize === false && options.useFileStats === false;
  const cached = cacheable ? s._agentSessionsPayloadCache : null;
  if (cacheable) {
    if (cached && (Date.now() - cached.at) < S._BROADCAST_PAYLOAD_CACHE_TTL_MS) return cached.value;
  }
  if (options.allowColdRead === false) {
    return (cached && cached.value) || [];
  }
  let value;
  try {
    value = S.dbModule.getAgentSessions(s.id)
      .map(agent => recentSession._apiAgentSessionFromDbRow(
        agent,
        { id: s.id, provider: agentType, project_path: s.cwd || '', cwd: s.cwd || '' },
        { useFileStats: options.useFileStats !== false }
      ))
      .filter(agent => agent.agentSessionId);
  } catch {
    value = [];
  }
  if (cacheable) s._agentSessionsPayloadCache = { at: Date.now(), value };
  return value;
}
function _prewarmBroadcastPayloadCaches(sessionList, opts = {}) {
  if (!S._BROADCAST_PAYLOAD_CACHE) return;
  const list = Array.isArray(sessionList) ? sessionList.filter((s) => s && s.id) : [];
  if (list.length === 0) return;
  const now = Date.now();
  if (now < S._broadcastPayloadPrewarmRetryAt) return;
  const pool = runCtm._getReadPoolClient();
  if (pool?.poolHasCapacity && !pool.poolHasCapacity('batch')) {
    S._broadcastPayloadPrewarmRetryAt = now + S._BROADCAST_PREWARM_RETRY_MS;
    return;
  }
  const fresh = (c) => c && (now - c.at) < S._BROADCAST_PAYLOAD_CACHE_TTL_MS;
  const needFile = list.filter((s) => !fresh(s._fileInfoPayloadCache));
  const needAgents = list.filter((s) => !fresh(s._agentSessionsPayloadCache));
  const needSurfaces = list.filter((s) => s._surfacePreferenceLoaded !== true);
  if (needFile.length === 0 && needAgents.length === 0 && needSurfaces.length === 0) return;
  const minMisses = Number.isFinite(opts.minMisses) ? opts.minMisses : 1;
  if (minMisses > 1) {
    const missSessions = new Set([...needFile, ...needAgents, ...needSurfaces]);
    if (missSessions.size < minMisses) return;
  }
  if (S._broadcastPayloadPrewarmInFlight) {
    S._broadcastPayloadPrewarmQueued = true;
    return;
  }

  const fileIds = Array.from(new Set([
    ...needFile.map((s) => s.id),
    ...needFile.map((s) => s._claudeSessionId || s.id),
  ]));
  const ctmIds = Array.from(new Set([...needAgents, ...needSurfaces].map((s) => s.id)));
  const requestedAt = now;
  S._broadcastPayloadPrewarmInFlight = true;
  runCtm._runReadPoolOp('loadBroadcastPayloadRows', {
    dbPath: S.dbModule.getDbPath(),
    fileIds,
    ctmIds,
    telemetryReason: 'broadcast-prewarm',
  }, { timeoutMs: Math.max(5000, Number(process.env.CTM_BROADCAST_PREWARM_TIMEOUT_MS) || 15000) }).then((result) => {
    const fileRows = Array.isArray(result?.fileRows) ? result.fileRows : [];
    const agentRows = Array.isArray(result?.agentRows) ? result.agentRows : [];
    const surfacePreferenceRows = Array.isArray(result?.surfacePreferenceRows) ? result.surfacePreferenceRows : [];
    const completedAt = Date.now();
    const firstFileByCtm = new Map();
    const firstFileByAgent = new Map();
    for (let index = 0; index < fileRows.length; index++) {
      const row = fileRows[index];
      if (row.ctm_session_id && !firstFileByCtm.has(row.ctm_session_id)) {
        firstFileByCtm.set(row.ctm_session_id, { index, row });
      }
      if (row.agent_session_id && !firstFileByAgent.has(row.agent_session_id)) {
        firstFileByAgent.set(row.agent_session_id, { index, row });
      }
    }
    const byCtm = new Map();
    for (const row of agentRows) {
      if (!byCtm.has(row.ctm_session_id)) byCtm.set(row.ctm_session_id, []);
      byCtm.get(row.ctm_session_id).push(row);
    }
    for (const s of needFile) {
      if (Number(s._fileInfoPayloadCache?.at) > requestedAt) continue;
      const aliasKey = s._claudeSessionId || s.id;
      const ctmMatch = firstFileByCtm.get(s.id);
      const agentMatch = firstFileByAgent.get(aliasKey);
      const row = !ctmMatch
        ? agentMatch?.row
        : (!agentMatch || ctmMatch.index <= agentMatch.index ? ctmMatch.row : agentMatch.row);
      s._fileInfoPayloadCache = {
        at: completedAt,
        value: row ? recentSession.dbRowCachedFileInfo(row) : { filePath: '', fileSize: 0, modifiedAt: '' },
      };
    }
    for (const s of needAgents) {
      if (Number(s._agentSessionsPayloadCache?.at) > requestedAt) continue;
      const agentType = s.type === 'memda'
        ? 'memda'
        : (S.normalizeAgentType(s.agentType || s._providerId) || S.detectAgentType(s.cmd || '') || 'shell');
      const value = (byCtm.get(s.id) || [])
        .map((agent) => recentSession._apiAgentSessionFromDbRow(
          agent,
          { id: s.id, provider: agentType, project_path: s.cwd || '', cwd: s.cwd || '' },
          { useFileStats: false }
        ))
        .filter((agent) => agent.agentSessionId);
      s._agentSessionsPayloadCache = { at: completedAt, value };
    }
    const surfaceBySession = new Map(surfacePreferenceRows.map((row) => [String(row.ctm_session_id || ''), row]));
    let loadedSurfacePreference = false;
    for (const s of needSurfaces) {
      if (s._surfacePreferenceLoaded === true) continue;
      s._surfacePreference = surfaceBySession.get(String(s.id)) || null;
      s._surfacePreferenceLoaded = true;
      delete s._lightPayloadMemo;
      loadedSurfacePreference = true;
    }
    S._broadcastPayloadPrewarmRetryAt = 0;
    if (loadedSurfacePreference) heartbeatToken.broadcastSessionList(false, { reason: 'surface-preference-loaded' });
  }).catch((err) => {
    S._broadcastPayloadPrewarmRetryAt = Date.now() + S._BROADCAST_PREWARM_RETRY_MS;
    console.error('[broadcast-payload] worker prewarm failed:', err.message);
  }).finally(() => {
    S._broadcastPayloadPrewarmInFlight = false;
    if (!S._broadcastPayloadPrewarmQueued) return;
    S._broadcastPayloadPrewarmQueued = false;
    setImmediate(() => _prewarmBroadcastPayloadCaches(Array.from(S.sessions.values()), { minMisses: 1 }));
  });
}

function _sessionActivityIso(value, now = Date.now(), session = null, field = 'activity', source = 'payload') {
  const ms = markServer._serverObservedTimeMs(value, now, session, field, source);
  return ms ? new Date(ms).toISOString() : '';
}

function _memdaModelSelectionForActiveSession(session, options = {}) {
  const defaults = S._lastMemdaDefaultModelSelection;
  const fallback = session?.type === 'memda' ? {
    model_id: session.model_id || defaults.model_id || '',
    model_provider: session.model_provider || defaults.model_provider || '',
    model_registry_id: session.model_registry_id || '',
    model_provider_id: session.model_provider_id || '',
    model_pinned: !!session.model_pinned,
  } : {
    model_id: session?.memda_model_id || defaults.model_id || session?.model_id || '',
    model_provider: session?.memda_model_provider || defaults.model_provider || session?.model_provider || '',
    model_registry_id: session?.memda_model_registry_id || '',
    model_provider_id: session?.memda_model_provider_id || '',
    model_pinned: !!session?.memda_model_pinned,
  };
  const now = Date.now();
  const cached = session?._memdaModelPayloadCache;
  if (cached && (now - cached.at) < S._BROADCAST_PAYLOAD_CACHE_TTL_MS) return cached.value;
  if (options.allowColdRead === false) return cached?.value || fallback;
  let pref = null;
  try {
    pref = session?.id ? S.dbModule.getSessionModelPreference?.(session.id) || null : null;
  } catch (e) {
    console.error('[memda-session] model preference read error:', e.message);
  }
  const value = pref?.model_id ? {
      model_id: pref.model_id || '',
      model_provider: pref.provider_type || '',
      model_registry_id: pref.registry_id || '',
      model_provider_id: pref.provider_id || '',
      model_pinned: pref.pinned !== false,
    } : fallback;
  if (session) session._memdaModelPayloadCache = { at: now, value };
  return value;
}
function _invalidateTitleInfoCache(session) {
  if (session) session._titleInfoCache = null;
}
function _activeSessionTitleFallback(session) {
  const runtimeTitle = String(session?.title || session?.label || '').trim();
  // The runtime title is the display truth here, so it is ranked `default`
  // (rank 10) — never promoted to a provenance it does not have — and the one resolver builds the view.
  const titleView = resolveTitleView(
    { title: runtimeTitle, title_source: runtimeTitle ? 'default' : '' },
    membershipForRow(session),
  );
  return {
    titleView,
    title: runtimeTitle,
    aiTitle: '',
    displayTitle: runtimeTitle,
    userRenamed: !!session?.userRenamed,
    titleSource: titleView.source,
    titleStatus: '',
    titleStatusReason: '',
    titleUpdatedAt: '',
    renameName: '',
  };
}

function _activeSessionTitlePayload(session, options = {}) {
  if (!session?.id || typeof S.dbModule.getSessionDisplayTitleInfo !== 'function') {
    return _activeSessionTitleFallback(session);
  }
  const nowTs = Date.now();
  const cached = session._titleInfoCache;
  if (cached && (nowTs - cached.at) < _TITLE_INFO_TTL_MS) return cached.payload;
  if (options.allowColdRead === false) {
    return (cached && cached.payload) || _activeSessionTitleFallback(session);
  }
  // BOOT-STORM GUARD: during restore / the startup grace, the DB title lookup
  // (getSessionDisplayTitleInfo → rowForCtmId — a windowed agent_sessions query) is a
  // top boot-freeze site on a cold, sync-backed disk. The deferred-restore broadcast storm
  // calls this once/session/second and each call is expensive on cold pages — the 1s cache
  // caps frequency but not the cold per-call cost.
  // Titles tolerate lag, so serve the runtime title during the storm and let it refine once
  // restore settles (the cache below then handles steady state). Not cached → the first call
  // after the window does the real lookup. Rename/title edits still show live via runtimeTitle.
  if (checkpointWal._isStartupMaintenanceQuiet()) {
    return _activeSessionTitleFallback(session);
  }
  let payload;
  try {
    // getSessionDisplayTitleInfo already returns `titleView`; its own fallback is the
    // runtime-title view (`source: 'default'`), so a lookup miss still carries one.
    payload = S.dbModule.getSessionDisplayTitleInfo(session.id) || _activeSessionTitleFallback(session);
  } catch (e) {
    console.error('[session-payload] title lookup error:', e.message);
    try { S.telemetry.track('session_title_payload_error', { session_id: String(session.id).slice(0, 8), error: e.message }); } catch {}
    payload = _activeSessionTitleFallback(session);
  }
  session._titleInfoCache = { payload, at: nowTs };
  return payload;
}
exports._tripMemdaTurnWatchdog = _tripMemdaTurnWatchdog;
exports._memdaTurnWatchdogTick = _memdaTurnWatchdogTick;
exports._startMemdaTurnWatchdog = _startMemdaTurnWatchdog;
exports.handleMemdaCancel = handleMemdaCancel;
exports._cancelMemdaSessionTurn = _cancelMemdaSessionTurn;
exports._broadcastMemdaPermissionReceipt = _broadcastMemdaPermissionReceipt;
exports.handleMemdaPermissionResponse = handleMemdaPermissionResponse;
exports.handleRename = handleRename;
exports._observeSessionCwd = _observeSessionCwd;
exports._resumeArgsListForMappedCwd = _resumeArgsListForMappedCwd;
exports._mappedResumeProjectCwdForObservedSession = _mappedResumeProjectCwdForObservedSession;
exports.handleUpdateSessionCwd = handleUpdateSessionCwd;
exports._observeHookCwd = _observeHookCwd;
exports._observeWorkspaceActivity = _observeWorkspaceActivity;
exports._observeMemdaWorkspaceActivity = _observeMemdaWorkspaceActivity;
exports._linkedNativeSourcePath = _linkedNativeSourcePath;
exports._listableSessions = _listableSessions;
exports.handleList = handleList;
exports._activeSessionFileInfo = _activeSessionFileInfo;
exports._runtimeActiveSessionFileInfo = _runtimeActiveSessionFileInfo;
exports._cachedActiveSessionFileInfo = _cachedActiveSessionFileInfo;
exports._activeSessionStreamPath = _activeSessionStreamPath;
exports._materializeActiveAgentMapping = _materializeActiveAgentMapping;
exports._activeAgentSessionsForPayload = _activeAgentSessionsForPayload;
exports._prewarmBroadcastPayloadCaches = _prewarmBroadcastPayloadCaches;
exports._sessionActivityIso = _sessionActivityIso;
exports._memdaModelSelectionForActiveSession = _memdaModelSelectionForActiveSession;
exports._invalidateTitleInfoCache = _invalidateTitleInfoCache;
exports._activeSessionTitleFallback = _activeSessionTitleFallback;
exports._activeSessionTitlePayload = _activeSessionTitlePayload;
