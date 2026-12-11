const S = require('../state');
const { resolvePayloadTitleView } = require('../../lib/session-title/policy');
const wsOutbound = require('./01-ws-outbound');
const completeRestore = require('./03-complete-restore');
const remoteTerminal = require('./13-remote-terminal');
const recordRuntime = require('./14-record-runtime');
const recentSession = require('./16-recent-session');
const psmartRouting = require('./18-smart-routing');
const markServer = require('./19-mark-server');
const stateSync = require('./27-state-sync');
const resumeLifecycle = require('./32-resume-lifecycle');
const fireResume = require('./33-fire-resume');
const phandleKill = require('./39-handle-kill');
const smartRouting2 = require('./40-smart-routing-2');
const pactiveSession = require('./42-active-session');
const indexModel = require('./43-index-model');
const apiInstance = require('./48-api-instance');
const fs = require('fs');
const path = require('path');
const { resolveClaudeProjectsRoot } = require('../../lib/resume-cwd');

// The sidebar "? N" chip's data (public/index.html#_activeSessionRowHtml reads
// `s.ownerQuestions`). This is the store's IN-MEMORY summary (lib/program/owner-questions.js#openSummary,
// the same map the count rides) reached through the lazy require the other hot-path projections use —
// never a SQLite read, so a broadcast stays an in-memory projection. An empty or unreadable summary
// spreads NOTHING, so a row with no open questions is byte-identical to before.
//
// A module-scope helper on purpose: `_sessionPayload` is at its own-line ceiling (tools/file-size-lint),
// so the one line the payload adds is the spread at the end of its literal.
//
// A per-row `require()` paid
// `internalModuleStat` on every build (927 ms / 120 s). The programs API is now resolved ONCE
// and reused. The cache lives on the shared server state `S` because this module (server/parts) and
// server/init/07.js's status binding are separate split parts with no common lexical scope — `S` is
// the one object both already hold — so all three call sites share one resolution. It is written
// inline (cache read first, `require` only on the cold first call) because the extraction-style
// tests run these two spreads' SOURCE in a vm that provides `require` and a mock `S` but not this
// module's scope: an inline cache still lands on their `require` stub, a module-scope helper would
// throw ReferenceError there. Never a SQLite read, so a broadcast stays an in-memory projection.
function _ownerQuestionsSpread(session) {
  try {
    const store = (S._programsApi || (S._programsApi = require('../../lib/api/programs'))).ownerQuestions;
    const rows = store && typeof store.openSummary === 'function' ? store.openSummary(session.id) : [];
    return Array.isArray(rows) && rows.length ? { ownerQuestions: rows } : {};
  } catch (error) {
    // REPORT: a payload row must still build when the question store is unreadable — the chip just
    // does not render.
    console.error('[session-payload] open owner questions read failed:', (error && error.message) || error);
    return {};
  }
}

// The box states
// its OWN pending grants on the requesting EM's row, exactly as the open questions above ride it. This
// is the store's IN-MEMORY summary (lib/program/pending-grant-summary.js, reached the same lazy way as
// `ownerQuestions`) — never a SQLite read, so a broadcast stays an in-memory projection. The row
// carries at most 5 rows (oldest first) plus the EXACT count, so a card can say "N to approve" without
// a second read. A row with no grants spreads NOTHING and stays byte-identical to before (a lane
// never requests a grant, so a lane row never carries either key).
function _pendingGrantsSpread(session) {
  try {
    const store = (S._programsApi || (S._programsApi = require('../../lib/api/programs'))).pendingGrantSummary;
    const rows = store && typeof store.summary === 'function' ? store.summary(session.id) : [];
    if (!Array.isArray(rows) || rows.length === 0) return {};
    return { pendingGrants: rows.slice(0, 5), pendingGrantCount: rows.length };
  } catch (error) {
    // REPORT: a payload row must still build when the grant store is unreadable — the grant chip just
    // does not render.
    console.error('[session-payload] pending grants read failed:', (error && error.message) || error);
    return {};
  }
}

// The compact route
// decision a ROUTED worker's sidebar row reads, so a worker that ran off the delegate pick can say so
// in its model chip (public/js/core/worker-tree.js#routedWorkerModelChipAttrs). The writer stamps the
// durable record on the worker row's `launch_json.routeDecision`; this carries only what that chip
// needs, with the reason bounded exactly as the chip renders it. DEFENSIVE by contract: an older row
// (no routeDecision at all), a decision with no source, or an unparseable launch_json leaves the
// marker null, and the chip then renders byte-identically to before.
//
// It rides the SAME cold-read pass as the failure/spend markers below (the `_workerFailureLoaded`
// gate, worker rows only), so it is one read per session per process -- never a per-broadcast read.
// Naming note: the payload is a `meta` field ({source, basis, reason, champion_model}), but the
// producer reads the `champion.model` half, so the two names do not match one-for-one on purpose.
function _stampWorkerRouteDecision(session, row) {
  session._workerRouteDecision = null;
  let launch = null;
  try { launch = row && row.launch_json ? JSON.parse(row.launch_json) : null; } catch { return; /* expected: a legacy non-JSON launch_json leaves the chip off */ }
  const decision = launch && typeof launch === 'object' && launch.routeDecision && typeof launch.routeDecision === 'object' ? launch.routeDecision : null;
  if (!decision || typeof decision.source !== 'string' || !decision.source.trim()) return;
  const champion = decision.champion && typeof decision.champion === 'object' ? decision.champion : null;
  session._workerRouteDecision = {
    source: decision.source.trim(),
    basis: typeof decision.basis === 'string' && decision.basis ? decision.basis : null,
    reason: typeof decision.reason === 'string' ? decision.reason.slice(0, 120) : '',
    champion_model: champion && typeof champion.model === 'string' ? champion.model : '',
  };
}

// Every session payload carries `titleView` — the view the title
// payload already resolved, RE-resolved with the row's own membership when it names one (the
// `getSessionDisplayTitleInfo` view is a membership-less DB read, so on a lane worker it carried
// `prefix:''` with the lane still inside `base`; `resolvePayloadTitleView` fixes that structured shape
// and returns the payload's own view unchanged when the row names no lane). The legacy title fields stay
// one release for old clients and read the same values as before. A module-scope helper, like
// `_ownerQuestionsSpread`: `_sessionPayload` is at its own-line ceiling (tools/file-size-lint), so the
// payload's cost is the one spread line below.
function _titleFieldsFor(s, titlePayload) {
  return {
    label: titlePayload.title || s.title || s.label,
    titleView: resolvePayloadTitleView(s, titlePayload),
    title: titlePayload.title || s.title || s.label || '',
    aiTitle: titlePayload.aiTitle || '',
    displayTitle: titlePayload.displayTitle || titlePayload.title || s.title || s.label || '',
    titleSource: titlePayload.titleSource || '',
  };
}

// The agent-type derivation runs on the
// broadcast hot path — once per session here, and again per session in 46-heartbeat-token's token
// sweeper — but its inputs (`type`/`agentType`/`_providerId`/`cmd`) are fixed for a session's life.
// Memoize the result ON the session object, keyed by exactly those inputs, so the
// `normalizeAgentType`/`detectAgentType` pair is not re-run on every broadcast for every session.
//
// Reached from `_sessionPayload` and 46 through a `typeof` guard, NOT a missing dependency: the
// extraction-style vm tests run those functions' SOURCE with only the collaborators they know, and an
// unguarded call to a module-scope helper would throw ReferenceError there. Same pattern as
// `_linkDerivedClaudeTranscriptsOnce` in server/parts/57-pid-command.js; each caller keeps its own
// trailing fallback (this file appends `|| 'shell'`). The cache is one extra own field on the session
// (`_agentTypeCache`), never a payload field.
function _agentTypeForSession(s) {
  const cached = s._agentTypeCache;
  if (cached && cached.type === s.type && cached.agentType === s.agentType
      && cached.providerId === s._providerId && cached.cmd === s.cmd) return cached.value;
  const value = s.type === 'memda' ? 'memda' : (S.normalizeAgentType(s.agentType || s._providerId) || S.detectAgentType(s.cmd || ''));
  s._agentTypeCache = { type: s.type, agentType: s.agentType, providerId: s._providerId, cmd: s.cmd, value };
  return value;
}

function _sessionPayload(s, options = {}) {
  const now = Date.now();
  const lightweight = !!options.lightweight;
  const stormSafe = !!options.stormSafe;
  // Session-list broadcasts are an in-memory projection. Cache misses are warmed asynchronously
  // by _prewarmBroadcastPayloadCaches; they must never turn a WebSocket update into N SQLite reads.
  const allowColdRead = !lightweight && !stormSafe;
  const agentType = (typeof _agentTypeForSession === 'function' ? _agentTypeForSession(s) : (s.type === 'memda' ? 'memda' : (S.normalizeAgentType(s.agentType || s._providerId) || S.detectAgentType(s.cmd || '')))) || 'shell';
  const caps = S.getAgentCapabilities(agentType);
  if (s._surfacePreferenceLoaded !== true && allowColdRead) {
    try { s._surfacePreference = S.dbModule.getSessionSurfacePreference(s.id) || null; } catch { s._surfacePreference = null; }
    s._surfacePreferenceLoaded = true;
  }
  // Workers open in Term like every other session (their tool activity renders only in the terminal; Conv is
  // prose-only) -- the worker-session-rendering rule supersedes the lifecycle rule. '' is the Term default.
  const surfacePreference = s._surfacePreference?.surface || '';
  // A worker's classified failure reason (null unless
  // terminal_status === 'failed'), read from the single worker_sessions row markWorkerTerminal
  // (lib/session-create/delegate-worker.js) already persisted at exit -- never re-derived here,
  // and never read for a non-worker session (agentRole check keeps this DB lookup off the vast
  // majority of the broadcast's rows; the same allowColdRead guard as surfacePreference above
  // keeps it off lightweight/storm-safe passes).
  if (s._workerFailureLoaded !== true && allowColdRead) {
    s._workerFailure = null;
    if (s.agentRole === 'worker') { _stampWorkerRouteDecision(s, S.loadWorkerColdMarkers(s, S.dbModule)); } // The same cold pass, the same row (read once)
    s._workerFailureLoaded = true;
  }
  const workerFailure = s._workerFailure || null;
  // Warm the native list for a lead that has never been built, without blocking this payload
  // pass (the build is async + coalesced; the list lands on a later frame via broadcastSessionList).
  if (S._nativeSubagentRuntime && s.id && s._nativeSubagentsRev === undefined) { s._nativeSubagentsRev = 0; S._nativeSubagentRuntime.request(s.id); }
  const fileInfo = lightweight ? pactiveSession._cachedActiveSessionFileInfo(s, { allowColdRead }) : pactiveSession._activeSessionFileInfo(s, agentType);
  const agentSessions = pactiveSession._activeAgentSessionsForPayload(s, agentType, fileInfo, {
    materialize: !lightweight,
    useFileStats: !lightweight,
    allowColdRead,
  });
  const primaryAgent = agentSessions.find(agent => agent.agentSessionId === s._claudeSessionId) || agentSessions[0] || null;
  const agentSessionIds = recentSession._apiAgentSessionIds(agentSessions);
  const fallbackAgentId = s._claudeSessionId || null;
  if (fallbackAgentId && !agentSessionIds.includes(fallbackAgentId)) agentSessionIds.push(fallbackAgentId);
  const primaryAgentId = primaryAgent?.agentSessionId || agentSessionIds[0] || fallbackAgentId || null;
  const lastActivity = markServer._serverObservedTimeMs(s.lastActivity, now, s, 'lastActivity', 'session-payload');
  const lastPtyActivity = markServer._serverObservedTimeMs(s.lastPtyActivity, now, s, 'lastPtyActivity', 'session-payload');
  const createdAtMs = markServer._serverObservedTimeMs(s.createdAt, now, s, 'createdAt', 'session-payload');
  const fileModifiedAt = markServer._serverObservedTimeMs(fileInfo.modifiedAt, now, s, 'fileModifiedAt', 'session-payload');
  const modifiedAt = fileModifiedAt
    ? new Date(fileModifiedAt).toISOString()
    : (pactiveSession._sessionActivityIso(lastActivity, now, s, 'lastActivity', 'session-payload') ||
      pactiveSession._sessionActivityIso(createdAtMs, now, s, 'createdAt', 'session-payload'));
  const memdaPendingPermission = markServer._memdaPendingPermissionProjection(s, now);
  const liveResult = memdaPendingPermission ? null : markServer._standupLiveStatusWithReasonForSession(s, now);
  const liveStatus = liveResult ? liveResult.status : 'waiting_input';
  const ledgerVerdict = liveResult && liveResult.verdict;
  const stallProjection = ledgerVerdict && ledgerVerdict.status === 'stalled'
    ? { stalled: true, stalledAt: ledgerVerdict.since, stalledQuietMs: ledgerVerdict.evidenceAges.agentEvidence || 0 }
    : null;
  const activeTurnOpen = !!stallProjection
    || (ledgerVerdict ? !!(ledgerVerdict.turn && ledgerVerdict.turn.open) : markServer._sessionHasOpenTurn(s, now));
  const activeTurnStartedAt = markServer._activeTurnObservedMs(s._activeTurnStartedAt, now, s, 'activeTurnStartedAt');
  const activeTurnLastEvidenceAt = markServer._activeTurnObservedMs(s._activeTurnLastEvidenceAt, now, s, 'activeTurnLastEvidenceAt');
  const restoreInterrupted = completeRestore._isRestoreInterruptedSession(s);
  const restoreInterruption = restoreInterrupted ? (s._restoreInterruption || null) : null;
  const restoreStartingActive = S.restoreRuntime.restoreStartingActive(s, now);
  const restoreResuming = liveStatus === 'resuming' || restoreStartingActive;
  const restoreStatus = restoreResuming ? 'resuming' : '';
  const waitingForInput = memdaPendingPermission ? true : completeRestore._isServerWaitingForInput(s.id, s, now);
  const terminalControl = agentType !== 'memda' && remoteTerminal._isLiveTerminalSession(s);
  const workspaceTracking = S.projectSessionWorkspaceTracking(S._workspaceTrackingRuntime.snapshot(s), S._workspaceTrackingRuntime.gitSnapshot(s), S._workspaceTrackingRuntime.landingView(s));
  const trackingCompat = S.workspaceTrackingCompatibility(workspaceTracking);
  const worktreeStatus = trackingCompat?.status || phandleKill._sessionWorktreeStatusPayload(s);
  const workspaceBinding = trackingCompat?.binding || phandleKill._sessionWorkspaceBindingPayload(s, { allowColdRead });
  const displayBranch = trackingCompat ? trackingCompat.branch : workspaceBinding?.displayBranch || (!workspaceBinding?.hidesRuntimeBranch ? (s.branch || '') : '');
  const displayWorktreePath = trackingCompat?.worktreePath || workspaceBinding?.worktreePath || s.worktree_path || null;
  const memdaOwned = S.isMemdaOwnedSession({
    ...s,
    agentType,
    worktreeStatus,
  });
  const memdaModel = memdaOwned ? pactiveSession._memdaModelSelectionForActiveSession(s, { allowColdRead }) : null;
  const storedRestoreModel = _storedRestoreModelFor();
  function _storedRestoreModelFor() {
    // A session with NO live process (a deferred/parked restore placeholder) has no live owner to
    // observe, so its live model fields are empty even though the durable store still knows the model
    // it was restored with. Expose that stored model from the agent_sessions row this payload ALREADY
    // loaded -- never a new per-broadcast read (see `allowColdRead` above) -- so the chip can show
    // the stored model instead of "Model unavailable". A live process is never second-guessed: only
    // an empty restore placeholder qualifies, and every other session keeps a byte-identical
    // `model_id`. Nested (not module-level) on purpose: `_sessionPayload` is extracted and run
    // standalone by several unit harnesses, so it may not reference a module-scope free variable.
    if (memdaModel?.model_id || s.model_id) return null;
    if (!(s._restoreDeferred === true || s._lifecycleState === 'parked')) return null;
    const agent = agentSessions.find((row) => row.model);
    return agent ? agent.model : null;
  }
  const smartRoutingPref = memdaOwned ? smartRouting2._memdaSmartRoutingPreferenceForSession(s) : null;
  const nativeMemdaSession = s.type === 'memda';
  const memdaMode = String(s.agentMode || '').trim().toLowerCase();
  const memdaKind = String(s.agentKind || '').trim().toLowerCase();
  const memdaTaskType = String(s.taskType || '').trim().toLowerCase();
  const memdaChatSession = nativeMemdaSession && (
    memdaMode === 'chat'
    || memdaTaskType === 'chat'
    || /(?:memda)-chat/.test(memdaKind)
  );
  const titlePayload = pactiveSession._activeSessionTitlePayload(s, { allowColdRead });
  let runtimeWork = null;
  try { runtimeWork = S.runtimeWorkRegistry.summary(s.id, { hydrate: allowColdRead, now }); } catch {}
  const memdaStreamControl = nativeMemdaSession && !!s.abortController;
  const attentionMarkers = completeRestore._sessionAttentionMarkers(s, now);
  const ownership = apiInstance._sessionOwnershipProjection(s.id, { allowColdRead });
  const recoveredPromptRescue = S.RECOVERED_PROMPT_RESCUE_ENABLED
    ? S._publicRecoveredPromptRescueProjection(S._recoveredPromptRescueService.snapshot(s))
    : null;
  const resumeBlocked = fireResume.getSessionResumeBlocked(s.id);
  const legacyResume = S.RESUME_LIFECYCLE_V2_ENABLED
    ? S.legacyResumeFieldsForAttempt(s._resumeAttemptState, resumeBlocked)
    : null;
  const activityRecency = nativeMemdaSession && S.MEMDA_ACTIVITY_RECENCY_ENABLED
    ? S.memdaActivityRecency.activityProjection(s, now)
    : {
      lastMeaningfulActivityAt: Number(s.lastMeaningfulActivityAt || s.createdAt || 0),
      idleMin: Math.max(0, Math.floor((now - Number(s.lastMeaningfulActivityAt || s.createdAt || now)) / 60_000)),
    };
  return {
    id: s.id,
    type: s.type || 'pty',
    session_type: s.type || 'pty',
    runtime_type: s.type || 'pty',
    restoreDeferred: !!s._restoreDeferred,
    restore_deferred: !!s._restoreDeferred,
    restoreStarting: restoreStartingActive,
    restore_starting: restoreStartingActive,
    restoreResuming,
    restore_resuming: restoreResuming,
    restoreStatus,
    restore_status: restoreStatus,
    restoreInterrupted,
    restore_interrupted: restoreInterrupted,
    restoreInterruption,
    restore_interruption: restoreInterruption,
    // Local provider transcript is gone (Claude transcript or Codex rollout): the resume ladder's rung,
    // the store's coverage and the message -- null otherwise. The client card reads this.
    resumeRung: s._resumeRung || null,
    ownership,
    recoveredPromptRescue,
    approvalAttention: S._approvalAttentionFrame(s.id),
    recovered_prompt_rescue: recoveredPromptRescue,
    ownerInstanceId: ownership?.ownerInstanceId || '',
    owner_instance_id: ownership?.ownerInstanceId || '',
    currentOwnerInstanceId: ownership?.ownerInstanceId || '',
    current_owner_instance_id: ownership?.ownerInstanceId || '',
    originInstanceId: ownership?.originInstanceId || '',
    origin_instance_id: ownership?.originInstanceId || '',
    executionHostInstanceId: ownership?.executionHostInstanceId || '',
    execution_host_instance_id: ownership?.executionHostInstanceId || '',
    syncStatus: ownership?.syncStatus || '',
    sync_status: ownership?.syncStatus || '',
    // The read-only mirror gate was removed — sessions are never refused input on
    // ownership grounds, so this always reports false. Kept (not deleted) because older
    // clients (pre-restart) may still read these fields; _sessionOwnerDecision remains the
    // live reporting path for diagnosis.
    readOnlyMirror: false,
    read_only_mirror: false,
    memda_owned: !!memdaOwned,
    memdaOwned: !!memdaOwned,
    native_memda_session: nativeMemdaSession,
    nativeMemdaSession,
    memda_chat_session: memdaChatSession,
    memdaChatSession,
    chatSessionId: nativeMemdaSession ? (s.chatSessionId || S.memdaTranscript.resolveSessionTranscriptId(s.id, '', { roots: [S.MEMDA_SESSIONS_DIR] })) : null,
    chat_session_id: nativeMemdaSession ? (s.chatSessionId || S.memdaTranscript.resolveSessionTranscriptId(s.id, '', { roots: [S.MEMDA_SESSIONS_DIR] })) : null,
    agentMode: s.agentMode || null,
    agentKind: s.agentKind || (memdaOwned && !nativeMemdaSession ? 'memda-coding' : null),
    taskType: s.taskType || (memdaOwned && !nativeMemdaSession ? 'coding' : null),
    ..._titleFieldsFor(s, titlePayload),
    titleStatus: titlePayload.titleStatus || '',
    titleStatusReason: titlePayload.titleStatusReason || '',
    titleUpdatedAt: titlePayload.titleUpdatedAt || '',
    renameName: titlePayload.renameName || '',
    // Copied off the live session object, never a
    // synchronous DB read here — _emitTitleMirrorUpdate stashes it there once, when
    // mirrorSessionTitle settles (see _persistSessionRenameOnDbOwner).
    titleMirror: s._titleMirror || null,
    cmd: s.cmd,
    cwd: s.cwd,
    pid: s.pid,
    // The bundle truth of the RUNNING process, data-only (no UI this rev) — what the
    // box's row says for a session the hub relayed. `null` for anything that is not a Claude session
    // (Codex has no session-scoped bundle at all).
    agentBundle: recordRuntime._remoteTerminalAgentType(s) === 'claude' ? {
      applied: stateSync._appliedTreeForSession(s),
      expected: s._agentBundleExpected ?? null,
      drift: S.computeDrift({ applied: stateSync._appliedTreeForSession(s), expected: s._agentBundleExpected ?? null }).drift,
      pending: S._driftPending.get(String(s.id)) || null,
    } : null,
    createdAt: s.createdAt,
    lastActivity,
    lastPtyActivity,
    lifecycleState: s._exited ? 'exited' : (s._lifecycleState || (s._restoreDeferred ? 'deferred' : 'live')),
    lifecycle_state: s._exited ? 'exited' : (s._lifecycleState || (s._restoreDeferred ? 'deferred' : 'live')),
    parkReason: s._parkReason || '',
    park_reason: s._parkReason || '',
    wakeQueued: !!s._wakeQueued, wakeFailure: s._wakeFailure || null, // server-owned wake verdict
    wake_queued: !!s._wakeQueued, wakeEpoch: Number(s._wakeEpoch || 0),
    wakeQueuePosition: Number(s._wakeQueuePosition || 0),
    wake_queue_position: Number(s._wakeQueuePosition || 0),
    lifecyclePinned: !!s._lifecyclePinned,
    lifecycle_pinned: !!s._lifecyclePinned,
    lastMeaningfulActivityAt: activityRecency.lastMeaningfulActivityAt,
    last_meaningful_activity_at: activityRecency.lastMeaningfulActivityAt,
    idleMin: activityRecency.idleMin,
    rssMB: s._exited ? 0 : Number(s.rssMB || 0),
    cpuPct: Number(s.cpuPct || 0),
    procCount: Number(s.procCount || 0),
    resourceSampledAt: Number(s.resourceSampledAt || 0),
    lastActivation: s._lastActivation || null,
    liveStatus,
    liveStatusAt: now,
    ...S.statusRuntime.rowFields(ledgerVerdict, liveResult && liveResult.reason),
    ...(() => {
      const ph = markServer._sessionPhaseProjection(s, now, liveStatus, null);
      return ph ? {
        phase: ph.phase,
        phaseCls: ph.cls,
        phaseSource: ph.source,
        phaseConfidence: ph.confidence,
        phaseReason: ph.reason,
        looping: ph.looping,
        loopingUntil: ph.loopingUntil,
        phaseAt: now,
      } : {};
    })(),
    activeTurnOpen,
    active_turn_open: activeTurnOpen,
    activeTurnStartedAt: activeTurnStartedAt || null,
    active_turn_started_at: activeTurnStartedAt || null,
    activeTurnLastEvidenceAt: activeTurnLastEvidenceAt || null,
    active_turn_last_evidence_at: activeTurnLastEvidenceAt || null,
    activeTurnSource: s._activeTurnSource || '',
    active_turn_source: s._activeTurnSource || '',
    stalled: !!stallProjection,
    stalledAt: stallProjection?.stalledAt || null,
    stalledQuietMs: stallProjection?.stalledQuietMs || 0,
    waitingForInput,
    waitingForInputAt: waitingForInput ? (memdaPendingPermission?.waitingForInputAt || s._waitingForInputAt || null) : null,
    waitingReason: waitingForInput ? (memdaPendingPermission?.waitingReason || s._waitingForInputReason || '') : '',
    wait: S.waitProjection({
      waitingForInput,
      waitingReason: waitingForInput ? (memdaPendingPermission?.waitingReason || s._waitingForInputReason || '') : '',
      waitingMessage: s._waitingForInputMessage || '',
      waitingForInputAt: waitingForInput ? (memdaPendingPermission?.waitingForInputAt || s._waitingForInputAt || null) : null,
      waitingLiveConfirmed: s._waitingForInputLiveConfirmed ?? null,
      restoreInterrupted,
      approvalAttention: S._approvalAttentionFrame(s.id),
    }),
    backgroundWork: (ledgerVerdict && ledgerVerdict.background) || null,
    attentionDismissedAt: attentionMarkers.dismissedAt || 0,
    attention_dismissed_at: attentionMarkers.dismissedAt || 0,
    attentionDismissedInputAt: attentionMarkers.dismissedInputAt || 0,
    attention_dismissed_input_at: attentionMarkers.dismissedInputAt || 0,
    lastUserPromptInputAt: attentionMarkers.lastInputAt || 0,
    last_user_prompt_input_at: attentionMarkers.lastInputAt || 0,
    attentionDismissedActive: attentionMarkers.active,
    attention_dismissed_active: attentionMarkers.active,
    modifiedAt,
    fileModifiedAt: fileModifiedAt ? new Date(fileModifiedAt).toISOString() : null,
    // Prefer the size stat'd at resume-spawn when the live stat reads 0 — a silent
    // big-rollout resume can race the rollout file's appearance, leaving fileInfo at 0
    // and starving the client's "large session" copy. The spawn-time stat is authoritative.
    fileSize: fileInfo.fileSize || s._resumeLoadingFileSize || 0,
    // Compatibility projection derived from the server-owned resume lifecycle. It remains true
    // through loading and actionable startup prompts, then clears only on a semantic ready or
    // terminal transition. Schema-v2 clients use `resume` below as the authoritative state.
    resumeLoading: legacyResume ? legacyResume.resumeLoading : !!s._resumeLoading,
    resumeLoadingFileSize: s._resumeLoadingFileSize || 0,
    // Stable attempt start for elapsed/slow copy; unlike a client anchor it cannot be reset by a
    // blank render. Lifecycle-v2 deadlines and human-wait suspension are server-owned.
    resumeLoadingStartedAt: legacyResume
      ? legacyResume.resumeLoadingStartedAt
      : (s._resumeLoadingStartedAt || 0),
    ...(() => {
      const resume = resumeLifecycle._resumeLifecycleWireState(s);
      return resume
        ? { resume, inputReady: resume.inputReady === true }
        : { resume: null };
    })(),
    // Quarantine is server-owned lifecycle state. Project it in every session list so a
    // reconnect or a created/list ordering race cannot lose the actionable failure card.
    resumeBlocked: legacyResume ? legacyResume.resumeBlocked : !!resumeBlocked,
    resumeBlockedCode: legacyResume?.resumeBlockedCode || resumeBlocked?.code || '',
    resumeBlockedMessage: resumeBlocked?.message || '',
    resumeBlockedDetail: resumeBlocked?.detail || '',
    resumeBlockedAttempts: Math.max(0, Number(resumeBlocked?.attempts || 0)),
    resumeBlockedAgentType: resumeBlocked?.agentType || '',
    // Only set on the two missing-transcript codes.
    resumeBlockedLocalHistory: resumeBlocked?.localHistory || '', resumeBlockedLastSeenBytes: Math.max(0, Number(resumeBlocked?.lastSeenBytes || 0)),
    resumeBlockedLastSeenAt: resumeBlocked?.lastSeenAt || '', resumeBlockedTrashPath: resumeBlocked?.trashPath || '',
    resumeBlockedOriginalPath: resumeBlocked?.originalPath || '', resumeBlockedTrashReason: resumeBlocked?.trashReason || '', resumeBlockedTrashedAt: resumeBlocked?.trashedAt || '',
    resumeBlockedRung: resumeBlocked?.resumeRung || '', resumeBlockedCoverage: resumeBlocked?.coverage || null,
    resumeBlockedOfferStoreFirst: resumeBlocked?.offerStoreFirst === true, resumeBlockedRestoreError: resumeBlocked?.restoreError || '',
    resumeBlockedOrigin: resumeBlocked?.origin || 'unknown',
    resumeBlockedStoreTurns: S.normalizeStoreTurns(resumeBlocked?.storeTurns),
    resumeBlockedCheckedAt: resumeBlocked?.checkedAt || '', resumeBlockedDeterministic: resumeBlocked?.deterministic === true,
    tokens: ((s._tokenJsonlPath = fileInfo.filePath || s._tokenJsonlPath || ''),
      indexModel._sessionTokenSummary(s, agentType, fileInfo.filePath, {
        lightweight,
        requestSafe: !allowColdRead,
        // Gate on "not yet seeded" instead of storm state — an unseeded session's
        // cold read must never run on main, storm or not (see _sessionTokenSummary above).
        deferColdStartTokenSeed: lightweight && !s._tokenSeedTried,
        stat: fileInfo._stat,
        fileSize: fileInfo.fileSize || 0,
        modifiedAt: fileInfo.modifiedAt || '',
      })),
    model_id: storedRestoreModel || memdaModel?.model_id || s.model_id,
    model_provider: memdaModel?.model_provider || s.model_provider,
    // model_selected: enforced by
    // tests-integration/session-title-mirror-outbound.test.js's source-contract test, which requires
    // this to read the live session object ONLY -- never a synchronous per-broadcast DB read via
    // primaryAgent/agent_sessions. A delegate-worker's model_selected is made available on `s`
    // directly at create time instead (lib/session-create/delegate-worker.js sets
    // session.model_selected right next to session.agentRole), so this stays untouched.
    model_state: s.model_state || null, model_selected: s.model_selected || '', model_source: s.model_source || '', model_observed_at: Number(s.model_observed_at) || 0, model_last_turn: s.model_last_turn || '', model_effort: s.model_effort || '',
    model_registry_id: memdaModel?.model_registry_id || s.model_registry_id || '',
    model_provider_id: memdaModel?.model_provider_id || s.model_provider_id || '', model_pinned: memdaModel?.model_pinned != null ? !!memdaModel.model_pinned : !!s.model_pinned,
    /*
     * The canonical live owner + owner-scoped observation health + accepted current-owner switch
     * evidence, ADJACENT to the durable provenance above (which stays the qualified historical detail).
     * The singleton runtime is the only owner resolver — there is no second owner tree here — and it
     * answers null for a session with no native CLI owner (a shell, native Memda chat), in which case
     * the payload keeps its previous shape instead of carrying a false native-owner envelope. An
     * explicit null owner for a NATIVE session is deliberate: it is what stops a client falling back to
     * the raw/stored model id.
     */
    ...(S._codingSessionModelRuntime?.publicFields(s) || {}),
    lead_route: s.lead_route || null, subagent_pick: s.subagent_pick || null,
    // Worker identity:
    // agentRole/_parentAgentSessionId are the delegate-worker in-memory
    // markers (lib/session-create/delegate-worker.js), set synchronously right after
    // createSession() resolves, and re-armed once at boot from worker_sessions so
    // they survive a CTM restart. primaryAgent.agentRole/.parentAgentSessionId (the
    // agent_sessions thread-lineage row) is NEVER read here anymore -- the delegate path no
    // longer writes those columns (one table, one writer), so falling back to them would
    // silently resurrect the old thread-id-as-parent bug this change fixes.
    agent_role: s.agentRole || '',
    agentRole: s.agentRole || '',
    parent_agent_session_id: s._parentAgentSessionId || '',
    parentAgentSessionId: s._parentAgentSessionId || '',
    worker_harness: s._workerHarness || '',
    worker_profile: s._workerProfile || '',
    // A failure object or null; the sidebar row's `title`
    // tooltip (public/index.html _workerRowHtml) reads .message when a worker failed.
    worker_failure: workerFailure, native_subagents: s._nativeSubagents || null, ...(s.agentRole === 'worker' ? { workerTerminal: !!s._workerTerminalAt, worker_route_decision: s._workerRouteDecision || null } : {}), ...(s._workerFailed === true ? { workerFailed: true } : {}), worker_spend_usd: s.agentRole === 'worker' && typeof s._workerSpendUsd === 'number' ? s._workerSpendUsd : null, // workerFailed rides the SAME frame as workerTerminal -- both come from the one terminal stamp (markWorkerTerminal / stampRestoredWorkerMarkers / loadWorkerColdMarkers), so every frame the sidebar folds on carries the failed verdict. It is emitted only when true, because worker_failure below is cold-only and the session-list broadcast is always a lightweight pass; row cost chip; worker_route_decision rides the same worker-only spread
    smart_routing_mode: smartRoutingPref?.mode || '', smartRoutingMode: smartRoutingPref?.mode || '',
    smart_routing_agent_filter: smartRoutingPref?.agentType || '',
    smartRoutingAgentFilter: smartRoutingPref?.agentType || '',
    memda_model_id: memdaModel?.model_id || null,
    memda_model_provider: memdaModel?.model_provider || null,
    runtime_model_id: memdaOwned ? (s.model_id || null) : null,
    runtime_model_provider: memdaOwned ? (s.model_provider || null) : null,
    userRenamed: !!(titlePayload.userRenamed || s.userRenamed),
    branch: displayBranch || null,
    runtime_branch: s.branch || null,
    worktree_path: workspaceTracking ? s.worktree_path || null : displayWorktreePath,
    display_worktree_path: displayWorktreePath,
    runtime_worktree_path: s.worktree_path || null,
    workspaceBinding,
    workspace_binding: workspaceBinding,
    workspaceTracking,
    worktreeStatus,
    runtimeWork,
    runtime_work: runtimeWork,
    agentType,
    agentCapabilities: {
      surfaces: caps.surfaces,
      structuredTranscript: !!caps.structuredTranscript,
      promptNavigation: caps.promptNavigation || 'none',
      review: !!caps.review, ...(s.agentCapabilities && s.agentCapabilities.input ? { input: s.agentCapabilities.input } : {}), // A dsh session's LIVE image capability
      resume: !!caps.resume,
      terminalInput: terminalControl,
      terminalControl,
      canSendEscape: terminalControl || memdaStreamControl,
      streamControl: memdaStreamControl ? 'memda' : '',
    },
    surfacePreference,
    surface_preference: surfacePreference,
    claudeSessionId: primaryAgentId, // legacy compat
    agentSessionId: primaryAgentId, // same value, agent-agnostic name
    agentSessionIds,
    agentSessions,
    claudeProjectDir: s._claudeProjectDir ? path.basename(s._claudeProjectDir) : null, ..._ownerQuestionsSpread(s), ..._pendingGrantsSpread(s),
  };
}

function broadcastDataChanged(resource, method, id = '') {
  if (S.dataChangedMarksStandupDirty(resource, method)) {
    psmartRouting._markStandupMaterializedDirty(`${resource}:${method || 'changed'}`);
  }
  const payload = JSON.stringify({ type: 'data-changed', resource, method, id });
  for (const client of S.wss.clients) {
    if (client.readyState === 1) wsOutbound._wsSend(client, payload);
  }
}

// Raw DB/WAL/SHM page-cache warming was retired. Once SQLite owns the live
// connection, production code must not open/read/close the database family
// directly; that can invalidate POSIX advisory locks and can fault WAL shared
// memory mappings on macOS. Future warming must use SQLite-owned APIs.
function isDbWarming() {
  return false;
} // stale-index safety valve

// Scan the Claude projects root ONCE. Collects *.jsonl / *.jsonl.bak basenames per project
// dir, and performs any pending .bak→.jsonl recovery asynchronously so the synchronous
// handleCreate restore path never touches the filesystem. The root comes from the ONE resolver
// (lib/resume-cwd.js#resolveClaudeProjectsRoot) so it honors CLAUDE_CONFIG_DIR exactly as the
// spawned claude child does.
// The result is returned to the caller; it is deliberately NOT stored on `S` (nothing read the
// old `S._restoreProjectsIndex` -- only the .bak recovery side effect is live).
async function _prebuildRestoreProjectsIndex() {
  const projectsDir = resolveClaudeProjectsRoot({
    homeDir: S.serverConfig.HOME, claudeConfigDir: S.serverConfig.CLAUDE_CONFIG_DIR,
  });
  const dirs = new Map();
  let recovered = 0;
  try {
    const entries = await S.transcriptSource.listTranscriptProjectDirs(projectsDir);
    for (const entry of entries) {
      const dirName = entry.name;
      const dirPath = path.join(projectsDir, dirName);
      let names;
      try {
        names = await fs.promises.readdir(dirPath);
      } catch { continue; }
      const set = new Set();
      for (const name of names) {
        if (name.endsWith('.jsonl') || name.endsWith('.jsonl.bak')) set.add(name);
      }
      // Recover <id>.jsonl from <id>.jsonl.bak when the live transcript is
      // missing OR a metadata-only stub (an interrupted Claude compaction
      // leaves the headers but drops the conversation → "No conversation
      // found"). Eligibility scans run in the worker; only guarded async apply runs here.
      const candidates = names.filter((name) => name.endsWith('.jsonl.bak')).map((name) => ({
        livePath: path.join(dirPath, name.slice(0, -4)), bakPath: path.join(dirPath, name),
      }));
      const decisions = await S._mainTranscriptReads.prepareRestoreBackups(candidates);
      for (const decision of decisions || []) {
        if (!decision.eligible) continue;
        let applied;
        try { applied = await S.applyClaudeRestoreBakDecision(decision, { db: S.dbModule.getDb() }); }
        catch (e) { console.error('[restore-index] backup apply error:', e.message); continue; }
        if (applied.restored) {
          set.add(path.basename(decision.livePath));
          recovered += 1;
        } else {
          console.error('[restore-index] backup apply failed:', {
            reason: applied.reason, errorCode: applied.errorCode || '', stubPath: applied.stubPath || '',
          });
        }
      }
      dirs.set(dirName, set);
    }
  } catch (e) {
    // ~/.claude/projects may not exist (no Claude sessions) — that's fine.
    if (e && e.code !== 'ENOENT') console.error('[restore-index] prebuild error:', e.message);
  }
  const index = { builtAt: Date.now(), dirs };
  console.log(`  Scanned Claude projects root ${projectsDir}: ${dirs.size} project dir(s) indexed${recovered ? `, recovered ${recovered} .jsonl from .bak` : ''}.`);
  return index;
}
exports._sessionPayload = _sessionPayload;
exports._agentTypeForSession = _agentTypeForSession;
exports.broadcastDataChanged = broadcastDataChanged;
exports.isDbWarming = isDbWarming;
exports._prebuildRestoreProjectsIndex = _prebuildRestoreProjectsIndex;
