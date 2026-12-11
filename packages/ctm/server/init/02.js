const S = require('../state');
const wsOutbound = require('../parts/01-ws-outbound');
const path = require('path');
const os = require('os');


// Per
// (session, client) circuit-breaker state for the stale-grid embargo. See
// lib/stale-grid-embargo.js's decideStaleGridThrottle for the pure decision this wraps. Bounded like the ack-stall
// heal-state maps (TTL sweep on overflow) so a long-running instance can't leak one entry per
// (session, client) pair forever.
// `ackedSeq` now reads the WORKER-reported
// ackedSeq for this delivery, recorded on the socket itself where the ack path posts type:'ack'
// to the worker (lib/ws/state-sync.js handleAck) -- not the ledger's ackReceivedSeq. A socket with
// no recorded ack for this session is UNKNOWN, and unknown must fail OPEN (serve), never withhold.
S._staleGridThrottleState = new Map(); // `${sessionId}:${clientId}` -> decideStaleGridThrottle's `next`
S._STALE_GRID_THROTTLE_STATE_TTL_MS = 10 * 60 * 1000;
S.CTM_PAINT_CLOCK_ENABLED = process.env.CTM_PAINT_CLOCK !== '0';
S.CTM_VERIFIED_RESCUE_ENABLED = process.env.CTM_VERIFIED_RESCUE !== '0';
S.CTM_PAINT_STALE_RELEASE_ENABLED = process.env.CTM_PAINT_STALE_RELEASE !== '0';
S.INTERACTIVE_SYNC_TORN_FRAME_MS = Math.max(1, Number(process.env.CTM_TORN_FRAME_HOLD_MS) || 250);
S.APPROVAL_TRANSITION_ECHO_RELEASE_MS = Math.max(1, Number(process.env.CTM_APPROVAL_ECHO_RELEASE_MS) || 250);
S.CTM_CLASSIFY_TAIL_BOUND = process.env.CTM_CLASSIFY_TAIL_BOUND !== '0';
// Confirmation-by-identity instead of
// confirmation-by-text-match. Default ON; '0' keeps the earlier text-only fallback.
S.CTM_CONV_TAIL_TRUTH = process.env.CTM_CONV_TAIL_TRUTH !== '0';
S.CTM_FLUSH_VERDICT_MEMO = process.env.CTM_FLUSH_VERDICT_MEMO !== '0';
S.CTM_FLUSH_BYTE_CAP = process.env.CTM_FLUSH_BYTE_CAP !== '0';
S.CTM_WS_SEND_ADMISSION_ENABLED = process.env.CTM_WS_SEND_ADMISSION !== '0';
S.CTM_RECONCILE_DAMPING_ENABLED = process.env.CTM_RECONCILE_DAMPING !== '0';
S.CTM_SNAPSHOT_PTY_GRID_ENABLED = process.env.CTM_SNAPSHOT_PTY_GRID !== '0';
S.CTM_FLOW_SEED_EXEMPT_ENABLED = process.env.CTM_FLOW_SEED_EXEMPT !== '0';
S.CTM_STREAM_STATUS_PATCH_V2_ENABLED = process.env.CTM_STREAM_STATUS_PATCH_V2 !== '0';
S.CTM_BROWSER_QOS_V2_ENABLED = process.env.CTM_BROWSER_QOS_V2 !== '0';
// Routes the activation compose work (row-history projection sha256/regex passes, native-seed
// coalesce+topup+hash, the resume-path scrollback-snapshot JSON.parse, and the runtime-work
// registry's sync SQLite read) through the read pool instead of the main event loop. Default ON
// in source; every routed call site falls back to the pre-existing main-thread
// compute on pool-down/error/timeout, so flipping this OFF reproduces today's behavior exactly.
// A `sessions` reply to an explicit client {type:'list'} request is a SOLICITED reply, not
// unsolicited push traffic — but ws-send-admission classifies channel 'sessions' as 'bulk', so a
// hidden client's list request would otherwise silently drop, leaving state.sessions empty and
// the sidebar dead. Kill switch honors the house `!== '0'` (default ON) convention.
S.CTM_WS_SOLICITED_REPLY_INTERACTIVE_ENABLED = process.env.CTM_WS_SOLICITED_REPLY_INTERACTIVE !== '0';
// Stop background restore/materialization waves from stamping
// last_meaningful_activity_at as if a human touched the session. Only a real user
// activation (explicit input / a message the user actually sent) counts. Default ON.
S.SIDEBAR_ACTIVITY_TRUTH_ENABLED = process.env.CTM_SIDEBAR_ACTIVITY_TRUTH !== '0';
// The server stamps
// every emitted row — live WS frames AND history page rows — with the canonical
// orderKey/turnId so the client never has to invent order. Kill switch only, same
// house `!== '0'` (default ON) convention as every neighboring flag.
S.CTM_CONV_ORDER_AUTHORITY_ENABLED = process.env.CTM_CONV_ORDER_AUTHORITY !== '0';
S.CTM_MEMDA_HISTORY_HTTP_FALLBACK_ENABLED = process.env.CTM_MEMDA_HISTORY_HTTP_FALLBACK !== '0';
S.CTM_MEMDA_HISTORY_LIFECYCLE_SHADOW_ENABLED = process.env.CTM_MEMDA_HISTORY_LIFECYCLE_SHADOW !== '0';
S.CTM_MEMDA_HISTORY_LIFECYCLE_PRESENTATION_ENABLED = process.env.CTM_MEMDA_HISTORY_LIFECYCLE_PRESENTATION !== '0';
// A queued grid-transition claim (streaming-grid-transition-queued) gets one bounded 5s
// wait for stream-quiet via _scheduleGeometryFocusClaim. If the replay still finds the
// stream busy, this escalates the commit instead of re-queueing forever — a running agent
// turn that repaints faster than realQuietMs would otherwise starve the claim indefinitely,
// freezing input. One bounded wait, then progress; never an unbounded loop on the
// interactive path.
S.CTM_QUEUED_GRID_COMMIT_ESCALATE_ENABLED = process.env.CTM_QUEUED_GRID_COMMIT_ESCALATE !== '0';


S.CTM_GRID_PROVENANCE = process.env.CTM_GRID_PROVENANCE !== '0';
S.CTM_READPOOL_INTERACTIVE_LANE_ENABLED = process.env.CTM_READPOOL_INTERACTIVE_LANE !== '0';
S.CTM_WAKE_MANIFEST_ENABLED = process.env.CTM_WAKE_MANIFEST !== '0';
S.CTM_WAKE_STAGING_ENABLED = process.env.CTM_WAKE_STAGING !== '0';
S.CTM_CLIENT_WS_LIVENESS_ENABLED = process.env.CTM_CLIENT_WS_LIVENESS !== '0';
S.CTM_WS_BACKPRESSURE_SUSTAINED_MS = Math.max(1000, Number(process.env.CTM_WS_BACKPRESSURE_SUSTAINED_MS) || 120_000);
console.info(`[state-sync-flags] receipts=on reconcileDamping=${S.CTM_RECONCILE_DAMPING_ENABLED} snapshotPtyGrid=${S.CTM_SNAPSHOT_PTY_GRID_ENABLED} flowSeedExempt=${S.CTM_FLOW_SEED_EXEMPT_ENABLED} baselineV2=retired gridProvenance=${S.CTM_GRID_PROVENANCE}`);

// Admission-outcome tallies for /api/diagnostics/event-loop — the send-admission choke previously
// had zero observability, so socket-churn (repeated 4009 hard-closes) couldn't be attributed to a
// specific incident window. Counters only; reset requires a process restart (matches the other
// diagnostics counters exposed from that endpoint).
S._wsAdmissionCounters = { sent: 0, droppedBackpressure: 0, closedBackpressure: 0 };
S._wsAdmissionByClass = {
  interactive: { sent: 0, droppedBackpressure: 0, closedBackpressure: 0 },
  stream: { sent: 0, droppedBackpressure: 0, closedBackpressure: 0 },
  bulk: { sent: 0, droppedBackpressure: 0, closedBackpressure: 0 },
};
// Outbound BYTES per client, by message type and traffic class. The admission tallies above count
// MESSAGES but never their size, so "do the remaining session-list broadcasts still delay typing"
// Had no byte answer. Always on, no flag -- same as _wsAdmissionCounters; read from
// /api/diagnostics/event-loop's `wsOutbound`.
//   `byType` keeps at most 64 NAMED type keys; every further type is counted under 'other', so a
//   churning type name can never grow this map without bound.
//   `byClass` mirrors the four classes the wire actually uses: classifyWsPayload's
//   interactive/stream/bulk, plus the frame channel's own 'frame' (frames bypass _wsSend).
S._wsOutbound = {
  startedAt: Date.now(),
  byType: new Map(),
  byClass: {
    interactive: { messages: 0, bytes: 0 },
    stream: { messages: 0, bytes: 0 },
    bulk: { messages: 0, bytes: 0 },
    frame: { messages: 0, bytes: 0 },
  },
};
S._memdaAdmissionBySession = new Map();
S._wsSolicitedReplyCounters = { sent: 0, droppedBackpressure: 0, closedBackpressure: 0 };
S._WS_ADMISSION_COUNTER_KEY = {
  [S.ADMISSION_RESULTS.SENT]: 'sent',
  [S.ADMISSION_RESULTS.DROPPED_BACKPRESSURE]: 'droppedBackpressure',
  [S.ADMISSION_RESULTS.CLOSED_BACKPRESSURE]: 'closedBackpressure',
  // A bulk frame held over the bulk high-water was not written; it counts
  // where the same frame counted before the deferral existed, so no counter object needs a new key.
  [S.ADMISSION_RESULTS.DEFERRED_BULK]: 'droppedBackpressure',
};
S._tunnelLaneGovernor = require('../../lib/tunnel-lane-governor').createTunnelLaneGovernor({ send: (ws, payload) => S.admittedWsSend(ws, payload, { admissionEnabled: S.CTM_WS_SEND_ADMISSION_ENABLED, sustainedBehindMs: S.CTM_WS_BACKPRESSURE_SUSTAINED_MS }) });
// The server-side ack-stall auto-heal ladder (heal state, seq-freeze
// tracking, zombie-skip counters, and the client fence it could escalate to) is deleted -- the
// delivery path recovers on its own now (the emitter forces a keyframe after 3 s of a lost
// ack; a keyframe request is always relayed through the 250 ms trailing floor and never dropped).
// (preconditions read from env in lib/attachment-reconciler-wiring.js's createTeardownGateFromEnv).
// This registry is unrelated to the deleted ack-stall ladder -- it drives the attachment
// reconciler's own authority-report dispatch (wedge remediation / geometry convergence).
S._teardownGate = require('../../lib/attachment-reconciler-wiring').createTeardownGateFromEnv();
S._attachmentReconcilers = require('../../lib/attachment-reconciler-wiring').createAttachmentReconcilerRegistry(S._teardownGate.reconcilerOptions);

S._stateSyncUnknownSubscriptionRejected = 0;

S._clientHealthReports = new Map();
S._recentClientHealthIncidents = [];
S._recentClientHealthLifecycleEvents = S.createClientHealthLifecycleStore({ limit: 100 });
S._resumeClientMetricRollup = new S.ResumeClientMetricRollup({ limit: 4000 });
// Bounded in-memory ring of resume-prompt latencies (elapsedMs to reach
// 'awaiting_user'), fed by the recordDiagnostic hook passed into the resume
// lifecycle coordinator. See the /api/diagnostics/resume-metrics handler for why
// this is in-memory rather than a durable read-pool query.

S._resumePromptLatencyRing = [];

// In-memory since-boot rollup for the
// /api/diagnostics/resume-metrics `adoption` block. Same in-memory/since-boot
// trade-off already accepted above for promptLatency -- there is no durable
// cross-session read path for session_diagnostics on the main thread.
// The counting/percentile logic itself lives in lib/host-adoption-metrics.js
// (pure, unit-testable without loading server.js).
{ const __split_t = require('../../lib/host-adoption-metrics'); S.createHostAdoptionRollup = __split_t.createHostAdoptionRollup; }
S._hostAdoptionRollup = S.createHostAdoptionRollup();
S._recordHostAdoptionOutcome = S._hostAdoptionRollup.recordOutcome;
S._hostAdoptionMetricsSummary = S._hostAdoptionRollup.summary; S._restartOutcomeTruth = require('../../lib/restart-outcome-truth'); S._hostHandoffOrchestrator = require('../../lib/host-handoff-orchestrator');
// The
// sessionHostManager's own log line already fires exactly once per state transition
// (see lib/session-host-manager.js's _handleThreadpoolFrame) -- this is the DIAGNOSTIC
// ROW side of those transitions, throttled to roughly one `__host__` row per minute per hostId in
// the steady state, while still recording every transition immediately (the interesting
// event, worth a row even inside the same minute as the last periodic one). Report-only:
// this never triggers a restart/respawn -- it is a pure recorder.
S._threadpoolDiagLastAt = new Map();
S._threadpoolDiagLastState = new Map();

{ const __split_t = require('../../lib/socket-generation'); S.socketGenerationSeed = __split_t.socketGenerationSeed; }
S._nextSocketGeneration = S.socketGenerationSeed();
{ const __split_t = require('../../api-prompts'); S.handlePromptApi = __split_t.handlePromptApi; S.resolveApprovalDecisionById = __split_t.resolveApprovalDecisionById; S.queueEngine = __split_t.queueEngine; S.runIncrementalConversationImport = __split_t.runIncrementalConversationImport; S.runCursorConversationImport = __split_t.runCursorConversationImport; S.runOpencodeConversationImport = __split_t.runOpencodeConversationImport; S.ensureOpencodeSessionPinned = __split_t.ensureOpencodeSessionPinned; S.importSessionFile = __split_t.importSessionFile; S.setUiPrefsBroadcaster = __split_t.setUiPrefsBroadcaster; S.setPromptExecutionsOffThread = __split_t.setPromptExecutionsOffThread; S.setPromptExecutionStatsOffThread = __split_t.setPromptExecutionStatsOffThread; S.setPromptStatsOffThread = __split_t.setPromptStatsOffThread; S.setControlSnapshotReader = __split_t.setControlSnapshotReader; S.setRequestControlReader = __split_t.setRequestControlReader; S.setApprovalDecisionExecutor = __split_t.setApprovalDecisionExecutor; S.setLiveHookParkResolver = __split_t.setLiveHookParkResolver; S.escalationGroupKeyForRow = __split_t.escalationGroupKeyForRow; S.setManualConversationImportRunner = __split_t.setManualConversationImportRunner; S.setPromptsListOffThread = __split_t.setPromptsListOffThread; S.setConversationsListOffThread = __split_t.setConversationsListOffThread; S.setDbMaintenanceRunner = __split_t.setDbMaintenanceRunner; S.setConversationRepairScheduler = __split_t.setConversationRepairScheduler; S.setConversationReader = __split_t.setConversationReader; S.setImageSaveRunner = __split_t.setImageSaveRunner; S.setImageMetricsRecorder = __split_t.setImageMetricsRecorder; S.setThreadpoolStatusReader = __split_t.setThreadpoolStatusReader; S.setTerminalDraftRunner = __split_t.setTerminalDraftRunner; S.setHarvestRunner = __split_t.setHarvestRunner; S.setMemdaImportAuthorityResolver = __split_t.setMemdaImportAuthorityResolver; S.setSessionDiagnosticRecorder = __split_t.setSessionDiagnosticRecorder; S.ensureHotkeyDaemon = __split_t.ensureHotkeyDaemon; S.getConversationImportConvergenceStats = __split_t.getConversationImportConvergenceStats; S._backgroundTranscriptMaxBacklogBytes = __split_t._backgroundTranscriptMaxBacklogBytes; S._backgroundTranscriptIdleMs = __split_t._backgroundTranscriptIdleMs; S._backgroundTranscriptHardDeferBytes = __split_t._backgroundTranscriptHardDeferBytes; S.readBody = __split_t.readBody; S.readRawBody = __split_t.readRawBody; }
{ const __split_t = require('../../lib/memda-history-migration-runtime'); S.createMemdaHistoryMigrationRuntime = __split_t.createMemdaHistoryMigrationRuntime; }
S.harvest = require('../../prompt-harvest');
S.approvalAgent = require('../../approval-agent'); { const __split_t = require('../../lib/session-create/human-input-events'); S.emitHumanSubmit = __split_t.emitHumanSubmit; } require('../../lib/wait-state').configureApprovalLabel(S.approvalAgent); // wait-state no longer requires approval-agent; human-input events
S.approvalAgent.setPermissionPolicySnapshotReader(() => S._controlSnapshot.snapshot());
{ const __split_t = require('../../lib/approval-session-provider'); S.resolveApprovalSessionProvider = __split_t.resolveApprovalSessionProvider; }
{ const __split_t = require('../../lib/memda-action-plan-policy'); S.evaluateMemdaActionPlan = __split_t.evaluateMemdaActionPlan; S.applyMemdaPlanRollout = __split_t.applyMemdaPlanRollout; S.actionCommand = __split_t.actionCommand; }
{ const __split_t = require('../../lib/permission-bridge-doctor'); S.buildPermissionBridgeDoctor = __split_t.buildPermissionBridgeDoctor; }
S.approvalHook = require('../../lib/approval-hook');
{ const __split_t = require('../../lib/claude-approval-hook-route'); S.resolveClaudeApprovalHookResponse = __split_t.resolveClaudeApprovalHookResponse; }
S.runtimeApprovals = require('../../lib/runtime-approval-recorder');
{ const __split_t = require('../../lib/codex-approval-proxy-runtime'); S.beginCodexApprovalProxyPreparation = __split_t.beginCodexApprovalProxyPreparation; S.bindCodexApprovalProxyToPty = __split_t.bindCodexApprovalProxyToPty; }
// One parser for
// CTM_CODEX_APPSERVER_READINESS, shared with lib/codex-app-server-readiness.js — see
// lib/codex-readiness-flag.js for the mode table.
{ const __split_t = require('../../lib/codex-readiness-flag'); S.codexReadinessMode = __split_t.codexReadinessMode; }
S.CTM_CODEX_APPSERVER_ROLLOUT = S.codexReadinessMode(process.env);
S.CTM_CODEX_APPROVAL_PROXY_SHADOW = S.CTM_CODEX_APPSERVER_ROLLOUT === 'proxy-shadow';
S.CTM_CODEX_APPROVAL_PROXY_CANARY = S.CTM_CODEX_APPSERVER_ROLLOUT === 'proxy-canary';

{ const __split_t = require('../../lib/runtime-approval-executor'); S.createRuntimeApprovalExecutor = __split_t.createRuntimeApprovalExecutor; }
{ const __split_t = require('../../lib/human-approval-resolver'); S.createDeliveryBlockedApprover = __split_t.createDeliveryBlockedApprover; S.createHumanApprovalResolver = __split_t.createHumanApprovalResolver; }
{ const __split_t = require('../../lib/runtime-approval-resolve-contract'); S.approvalResolveResultIsTerminal = __split_t.approvalResolveResultIsTerminal; S.publicApprovalResolveBody = __split_t.publicApprovalResolveBody; S.statusForApprovalResolveResult = __split_t.statusForApprovalResolveResult; }
{ const __split_t = require('../../lib/approval-attention-runtime'); S.createApprovalAttentionRuntime = __split_t.createApprovalAttentionRuntime; }
{ const __split_t = require('../../lib/recovered-prompt-rescue-service'); S.createRecoveredPromptRescueService = __split_t.createRecoveredPromptRescueService; }
S.runtimeQueue = require('../../lib/runtime-queue-recorder');
S.runtimeWork = require('../../lib/runtime-work-recorder');
S.runtimeSession = require('../../lib/runtime-session-recorder');
S.runtimeProviderImports = require('../../lib/runtime-provider-import-recorder');
S.runtimeInputs = require('../../lib/runtime-input-recorder');
S.runtimeInputPhaseCache = require('../../lib/runtime-input-phase-cache');
{ const __split_t = require('../../lib/agent-web-stream-ingress'); S.createAgentWebStreamIngress = __split_t.createAgentWebStreamIngress; }
{ const __split_t = require('../../lib/terminal-image-transport'); S.bracketedPastePayload = __split_t.bracketedPastePayload; S.providerAcceptsImagePathPaste = __split_t.providerAcceptsImagePathPaste; S.providerExplicitReferencePastePayload = __split_t.providerExplicitReferencePastePayload; S.providerPathPastePayload = __split_t.providerPathPastePayload; S.providerPathReferenceText = __split_t.providerPathReferenceText; S.quoteProviderPath = __split_t.quoteProviderPath; }
{ const __split_t = require('../../lib/terminal-image-diagnostics'); S.sanitizeTerminalImageDiagnostic = __split_t.sanitizeTerminalImageDiagnostic; }
{ const __split_t = require('../../lib/image-delivery-reconciler'); S.createImageDeliveryReconciler = __split_t.createImageDeliveryReconciler; }
{ const __split_t = require('../../lib/image-delivery-readiness'); S.buildImageDeliveryReadinessSignals = __split_t.buildImageDeliveryReadinessSignals; }
// The one
// owner that turns a committed draft receipt into a complete canonical wire publication.
{ const __split_t = require('../../lib/terminal-draft-publication'); S.createTerminalDraftPublisher = __split_t.createTerminalDraftPublisher; S.draftReceiptPublication = __split_t.draftReceiptPublication; }
// A posted frame is not a write — proof may only come from the host's 'input-ack'.
{ const __split_t = require('../../lib/terminal-draft-publication-write-proof'); S.createTerminalDraftWriteProofTracker = __split_t.createTerminalDraftWriteProofTracker; S.imageWriteProofHint = __split_t.imageWriteProofHint; }
S.agentSessionKernel = require('../../lib/agent-session-kernel');
S.runtimeRegistry = require('../../lib/runtime-registry');
S.runtimeContextTruth = require('../../lib/runtime-context-truth');
{ const __split_t = require('../../lib/memda-generation-reconcile'); S.nextMemdaHeartbeatDeadline = __split_t.nextHeartbeatDeadline; S.shouldBroadcastMemdaHeartbeat = __split_t.shouldBroadcastHeartbeat; }
{ const __split_t = require('../../lib/runtime-turn-completion'); S.completeRuntimeTurnRecord = __split_t.completeRuntimeTurnRecord; S.closeTerminalGoalRuntimeTurns = __split_t.closeTerminalGoalRuntimeTurns; }
{ const __split_t = require('../../lib/memda-turn-result-recovery'); S.beginMemdaTurnObservation = __split_t.beginMemdaTurnObservation; S.observeMemdaSessionTurnEvent = __split_t.observeMemdaSessionTurnEvent; S.clearMemdaTurnObservation = __split_t.clearMemdaTurnObservation; S.resolveMemdaTurnResult = __split_t.resolveMemdaTurnResult; }
{ const __split_t = require('../../lib/memda-turn-terminal'); S.needsYouForTerminalStatus = __split_t.needsYouForTerminalStatus; S.resolveTurnTerminalWrite = __split_t.resolveTurnTerminalWrite; S.classifyMemdaTurnOutcome = __split_t.classifyMemdaTurnOutcome; S.buildMemdaSuccessTerminalData = __split_t.buildMemdaSuccessTerminalData; S.selectQuietMemdaTurns = __split_t.selectQuietMemdaTurns; S.MEMDA_TURN_QUIET_MS_DEFAULT = __split_t.MEMDA_TURN_QUIET_MS_DEFAULT; S.MEMDA_PERMISSION_PROJECTION_REFRESH_MS_DEFAULT = __split_t.MEMDA_PERMISSION_PROJECTION_REFRESH_MS_DEFAULT; S.isMemdaPermissionSnapshotFresh = __split_t.isMemdaPermissionSnapshotFresh; S.resolveMemdaTurnExecutionPhase = __split_t.resolveMemdaTurnExecutionPhase; S.memdaLivenessBumpForProgressEvent = __split_t.memdaLivenessBumpForProgressEvent; S.detectOpenMemdaTurn = __split_t.detectOpenMemdaTurn; S.findLastMemdaTurnTerminal = __split_t.findLastMemdaTurnTerminal; S.resolveMemdaResumeContext = __split_t.resolveMemdaResumeContext; S.isMemdaTurnCancelled = __split_t.isMemdaTurnCancelled; }
S.runtimeLineage = require('../../lib/runtime-lineage');
S.codexSandboxArgs = require('../../lib/codex-sandbox-args');
S.approvalAiRefinement = require('../../lib/approval-ai-refinement');
S.approvalAdmission = require('../../lib/approval-admission');
S.approvalRescueDispatch = require('../../lib/approval-rescue-dispatch');
S.approvalSelfAdapt = require('../../lib/approval-self-adapt');
S.approvalProviders = require('../../providers');
S.approvalDrift = require('../../lib/approval-drift');
// api-reviews.js is no longer required here.
// init/12.js installs lazy getters for S.handleReviewApi / S.checkForChanges; both are read only when
// a Review request (parts/11-authorize-ws.js:990) or the 30s review sweep (init/12.js:228) runs.
S.documentReview = require('../../lib/document-review');
{ const __split_t = require('../../lib/feedback-api'); S.handleFeedbackApi = __split_t.handleFeedbackApi; }
S.remoteFeedbackClient = require('../../lib/remote-feedback-client');
{ const __split_t = require('../../server-state'); S.sessions = __split_t.sessions; S.sessionEvents = __split_t.sessionEvents; S.getSession = __split_t.getSession; S.requireSession = __split_t.requireSession; }
S._perfTracker.namedInterval('timer:visible-revision-watchdog', () => {
  if (!S._visibleRevisionWatchdogEnabled) return;
  for (const incident of S._visibleRevisionWatchdog.sweep()) {
    // Telemetry-only split — the deadline/classification above is UNTOUCHED. A
    // marginal miss (cleared the deadline by less than MARGINAL_MISS_THRESHOLD_MS) is
    // coalesced into one row per session per window instead of one row per incident.
    S.routeVisibleRevisionIncident({
      incident,
      coalesceEnabled: S._vrsCoalesceEnabled,
      marginalMissThresholdMs: S._VRS_MARGINAL_MISS_THRESHOLD_MS,
      recordDiagnostic: wsOutbound.recordSessionDiagnostic,
      coalescer: S._visibleRevisionMarginalCoalescer,
    });
    // Report-only (lib/visible-revision-watchdog.js): a late boundary never forces a keyframe.
  }
}, 25).unref?.();
// The fence-breaker sweep (lib/state-sync/fence-breaker.js) existed
// only to repair a fenced session whose own repair keyframe-req got dropped/throttled -- with the
// client fence deleted, there is nothing left for it to react to.
S._uploadMetrics = S.createUploadMetrics({
  getContext: () => {
    const storeStatus = S._mediaStore?.getStatus?.() || {};
    const journal = storeStatus.journal || {};
    const worker = S._ctmDbWorker?.getStatus?.() || {};
    const depths = worker.queueDepths || {};
    // Tell
    // upload-metrics whether the current lag is a KNOWN load-pressure deferral (shed rejection)
    // rather than an unexplained wedge, so it can emit 'journal-drain-deferred' instead of the
    // alarm-worthy 'journal-lag'. lastError is the raw Error#message the media-store catch block
    // stores on a shed rejection (see lib/media-store.js) — matched by substring since the store
    // doesn't (yet) expose a structured error code here.
    const lastError = typeof storeStatus.lastError === 'string' ? storeStatus.lastError : '';
    const journalDeferred = /load pressure/i.test(lastError);
    return {
      lane: 'filesystem',
      laneDepth: Number(depths.urgent || 0),
      ...(storeStatus.journal ? {
        journalBacklog: Number.isFinite(journal.backlog) ? journal.backlog : null,
        journalLagMs: Number.isFinite(journal.oldestLagMs) ? journal.oldestLagMs : null,
        journalAppendAvailable: journal.appendAvailable,
        journalAppendError: journal.appendError,
      } : {}),
      journalDeferred,
      queueDepths: {
        urgent: Number(depths.urgent || 0),
        high: Number(depths.high || 0),
        low: Number(depths.low || 0),
      },
    };
  },
  // "uploads are
  // degraded" is ONE host-wide fact, not one independent fact per live session. This used to fan
  // the transition out to every session (`for (const sessionId of sessions.keys())`), i.e. one row
  // per session per transition, and re-announce an unchanged condition on every
  // false→true edge. Fixed: record ONE row against HOST_SCOPE_ID ('__host__') — the same sentinel
  // lib/image-canary-result-router.js uses for the canary fact
  // and lib/server-memory-sampler.js uses for host memory. sessionCount preserves the fan-out
  // width as a number in details instead of as row count. tests/diagnostic-fanout-gate.test.js
  // Keeps this from regressing.
  onDegradedChange: (degraded, status) => {
    wsOutbound.recordSessionDiagnostic(S.HOST_SCOPE_ID, degraded ? 'uploads-degraded' : 'uploads-recovered', {
      p95Ms: status.p95Ms,
      attributedP95Ms: status.attributedP95Ms,
      journalBacklog: status.journalBacklog,
      journalLagMs: status.journalLagMs,
      reasons: status.degradedReasons,
      episodeId: status.episodeId,
      hostStall: { samples: status.hostStallSamples, maxMs: status.hostStallMaxMs, signal: status.hostStallSignal },
      sessionCount: S.sessions.size,
    });
  },
});
// The MAIN process
// gets the same report-only threadpool monitor the session-host workers already run, so
// tpOldestMs on every [img-upload] line and the diagnostics payload can separate "our fs syscalls
// queued" from "the loop was descheduled". onFrame fires on a state change AND once per
// reportIntervalMs; only the transition is logged, so a healthy run stays silent.
{ const __split_t = require('../../lib/host-threadpool-monitor'); S.createHostThreadpoolMonitor = __split_t.createHostThreadpoolMonitor; }
S._lastMainTpState = 'ok';
S._mainThreadpoolMonitor = S.createHostThreadpoolMonitor({
  rootDir: require('../../lib/data-dir').getDataDir(),
  onFrame: (frame) => {
    if (frame.state === S._lastMainTpState) return;
    S._lastMainTpState = frame.state;
    console.warn(`[main-threadpool] state=${frame.state} oldestPendingMs=${frame.oldestPendingMs} pending=${frame.pendingRequests}`);
  },
});
S._mainThreadpoolMonitor.start();
// Stage-timeline SLI. recordSessionDiagnostic is a
// function DECLARATION (hoisted), so referencing it here — textually above its own definition
// — is safe; it is only ever CALLED later, at runtime, well after module init finishes.
S._attachmentTimeline = S.createAttachmentTimeline({
  recordDiagnostic: (sessionId, event, details) => wsOutbound.recordSessionDiagnostic(sessionId, event, details),
});
// journalLagMs > 5s sustained gets its own dedicated, tightly-thresholded alert,
// distinct from upload-metrics' own 30s-threshold "uploads are broken" degraded verdict — a
// growing backlog should page well before it gets that bad (doc SLO: journal lag p99 <= 5s).
// Polled on a cheap dedicated timer (not gated on upload activity) so a lag that persists with
// no NEW uploads arriving is still caught.
S._journalLagAlarm = S.createJournalLagAlarm({ thresholdMs: Math.max(1000, Number(process.env.CTM_JOURNAL_LAG_ALARM_MS) || 5000) });
S._journalLagAlarmTimer = S._perfTracker.namedInterval('timer:journal-lag-alarm', () => {
  try {
    const journalLagMs = S._uploadMetrics.getStatus().journalLagMs;
    const result = S._journalLagAlarm.evaluate(journalLagMs);
    if (result.transition === 'start') {
      console.warn(`[journal-lag-alarm] journalLagMs=${journalLagMs} exceeded threshold=${result.thresholdMs}ms`);
      // The alarm is a host-wide fact — ONE row, not one per open session.
      wsOutbound.recordSessionDiagnostic(S.HOST_SCOPE_ID, 'journal-lag-alert', { journalLagMs, thresholdMs: result.thresholdMs, sessionCount: S.sessions.size });
    } else if (result.transition === 'clear') {
      console.warn(`[journal-lag-alarm] journalLagMs=${journalLagMs} recovered below threshold=${result.thresholdMs}ms`);
      // One host row for the clear too.
      wsOutbound.recordSessionDiagnostic(S.HOST_SCOPE_ID, 'journal-lag-clear', { journalLagMs, thresholdMs: result.thresholdMs, sessionCount: S.sessions.size });
    }
  } catch { /* diagnostics-only timer must never throw */ }
  // Register the
  // media journal as a producer in the load-pressure debt framework, same shape as
  // read-pool-batch/provider-index (server.js ~8033). Guarded so a missing/uninitialized
  // store is a no-op — this timer must never throw.
  try {
    const journal = S._mediaStore?.getStatus?.().journal;
    if (journal && journal.appendAvailable !== false
      && Number.isFinite(journal.backlog) && Number.isFinite(journal.oldestLagMs)) {
      S._loadPressure.recordProducerDebt('media-journal', {
        count: journal.backlog,
        oldestAt: journal.backlog > 0 ? Date.now() - journal.oldestLagMs : 0,
      });
    }
  } catch { /* diagnostics-only timer must never throw */ }
}, 5000);
if (S._journalLagAlarmTimer && typeof S._journalLagAlarmTimer.unref === 'function') S._journalLagAlarmTimer.unref();

// The transcript archive cache's stranded
// temp reclaimer. A terminated read-pool thread leaves `<frame>.bin.tmp-<pid>-<threadId>-<hex>`
// behind (thousands of them); the sweep is host-wide hygiene, never a correctness path. It is
// async on purpose: the live cache holds thousands of `<key>` dirs and a sync walk here stalls the
// main loop.
S._diskHygieneLogged = new Set();
// CTM's OWN inherited stdio. launchd
// opens ctm.log/ctm.err O_APPEND for the life of the process and nothing rotates them.
// logDir is a flag read so it stays in lib/env-flags.js.
S._stdioLogDir = require('../../lib/env-flags').strFlag('MEMDA_LOG_DIR', '') || path.join(os.homedir(), '.memda', 'logs');
S._diskHygieneTimer = S._perfTracker.namedInterval('timer:disk-hygiene', () => { wsOutbound.runDiskHygiene().catch(wsOutbound.reportDiskHygieneError); }, 10 * 60_000);
if (S._diskHygieneTimer && typeof S._diskHygieneTimer.unref === 'function') S._diskHygieneTimer.unref();

// Host fseventsd sampler + health monitor (primary, macOS only); see lib/host-fsevents-monitor.js startHostFsEventsWatch.
S._fsevMonitor = require('../../lib/host-fsevents-monitor').startHostFsEventsWatch({ devPort: S.serverConfig.DEV_CTM_PORT, flag: require('../../lib/env-flags').strFlag('CTM_FSEVENTSD_SAMPLER', '1'), namedInterval: S._perfTracker.namedInterval.bind(S._perfTracker), repoRoot: path.resolve(S.__dirname, '../..') });

S._imageCanaryStorePromise = null;
S._imageDeliveryCanary = null;
// Quiets the per-session 'uploads-recovered' row a PASSING canary sweep wrote
// every ~10 minutes for every live session (thousands of rows/day). Flag-off restores today's
// per-pass, per-session rows exactly.
S._canaryQuietEnabled = require('../../lib/env-flags').boolFlag('CTM_CANARY_QUIET', true);
S._imageCanaryRollup = S.createImageCanaryRollup({
  emit: (details) => wsOutbound.recordSessionDiagnostic(S._IMAGE_CANARY_ROLLUP_SESSION_ID, 'uploads-canary-rollup', details),
  setTimer: (cb, ms) => { const h = setTimeout(cb, ms); h.unref?.(); return h; },
  clearTimer: (h) => clearTimeout(h),
});

{ const __split_t = require('../../lib/session-lifecycle'); S.ActivationGate = __split_t.ActivationGate; S.LifecycleDiagnostics = __split_t.LifecycleDiagnostics; S.MemoryBudgetController = __split_t.MemoryBudgetController; S.PressureController = __split_t.PressureController; S.automaticParkSweepPolicy = __split_t.automaticParkSweepPolicy; S.computeParkSweepMaxParks = __split_t.computeParkSweepMaxParks; S.classifyWakeOutcome = __split_t.classifyWakeOutcome; S.describePressureCause = __split_t.describePressureCause; S.evaluateManualPark = __split_t.evaluateManualPark; S.evaluatePark = __split_t.evaluatePark; S.lifecycleConfigFromEnv = __split_t.lifecycleConfigFromEnv; S.normalizeActivationSource = __split_t.normalizeActivationSource; S.normalizeClientKind = __split_t.normalizeClientKind; S.selectParkVictim = __split_t.selectParkVictim; S.summarizeParkEligibility = __split_t.summarizeParkEligibility; }
{ const __split_t = require('../../lib/activation-origin'); S.activationOriginForSource = __split_t.activationOriginForSource; }
{ const __split_t = require('../../lib/lane-priority-queue'); S.createLanePriorityQueue = __split_t.createLanePriorityQueue; }
{ const __split_t = require('../../lib/session-resource-sampler'); S.SessionResourceSampler = __split_t.SessionResourceSampler; }
{ const __split_t = require('../../lib/park-journal'); S.appendParkRecord = __split_t.appendParkRecord; S.armParkFollowup = __split_t.armParkFollowup; S.createParkAttemptRecorder = __split_t.createParkAttemptRecorder; S.hostMemorySnapshot = __split_t.hostMemorySnapshot; S.readLastParkFollowup = __split_t.readLastParkFollowup; }
{ const __split_t = require('../../lib/session-park-copy'); S.parkedSessionMessage = __split_t.parkedSessionMessage; }
{ const __split_t = require('../../lib/reclaim-evidence'); S.createReclaimRecorder = __split_t.createReclaimRecorder; }
{ const __split_t = require('../../lib/trim-cadence'); S.createTrimCadence = __split_t.createTrimCadence; }
S._lifecycleStartedAt = Date.now();
S._lifecycleConfig = S.lifecycleConfigFromEnv(process.env);
S._lifecycleWakeExperimentArm = (S.serverConfig.CTM_DEV_INSTANCE === '1' || S.serverConfig.NODE_ENV === 'test')
  && ['normal', 'mcp-free'].includes(String(S.serverConfig.CTM_WAKE_EXPERIMENT_ARM || ''))
  ? String(S.serverConfig.CTM_WAKE_EXPERIMENT_ARM)
  : '';
// Forwards a stored/explicit mcp_profile, normalized; default (no setting) is now 'core' (resolveMcpProfile()).
{ const __split_t = require('../../lib/lifecycle-wake-experiment'); S._normalizeMcpProfile = __split_t.normalizeMcpProfile; }
S._lifecycleDiagnostics = new S.LifecycleDiagnostics();
S._lifecyclePressure = new S.PressureController();
S._lifecycleMemoryBudget = new S.MemoryBudgetController({
  budgetMB: S._lifecycleConfig.rssBudgetMB,
  graceMs: S._lifecycleConfig.rssBudgetGraceMs,
  // The budget lane disarms only below
  // budget x (1 - margin%); 10% by default, CTM_RSS_BUDGET_RECLAIM_MARGIN_PCT overrides.
  reclaimMarginPct: S._lifecycleConfig.rssBudgetReclaimMarginPct,
});
// The ONE refusal log the two park-refusal writers share --
// the console line (lib/session-park.js) and the sweep's journal row (server/parts/27-state-sync.js).
// Built here, beside the lifecycle config it reads its two knobs from, and exposed on S; the two
// config keys fall back to their defaults so this is correct before (and after) lifecycleConfigFromEnv
// grows them: dedup ON unless explicitly '0', a 10 min heartbeat window.
S._parkRefusalLog = require('../../lib/park-refusal-log').configureRefusalLog({
  enabled: S._lifecycleConfig.parkRefusalDedup !== false,
  repeatMs: Number(S._lifecycleConfig.parkRefusalRepeatMs) || 600_000,
});
// Last budget observation, for /api/diagnostics/lifecycle's
// pressure block -- the sweep computes this every 60s but nothing previously surfaced
// which input (footprint vs rss-fallback) it actually decided on.
S._lastLifecycleBudget = { overBudget: false, actionable: false, hard: false, inputKind: 'rss', inputMB: 0 };
// The warn episode's own clock -- set on the first sweep
// whose pressure is 'warn' after a non-warn sweep, cleared the moment pressure leaves warn.
// 0 (not a timestamp) means "not currently in a warn episode". Read every sweep to compute
// warnPersistedMs for automaticParkSweepPolicy and surfaced at /api/diagnostics/lifecycle.
S._lifecycleWarnEpisodeStartedAt = 0;
S._lifecycleActivationGate = new S.ActivationGate({
  maxConcurrent: S._lifecycleConfig.activateMaxConcurrent,
  throttleMs: S._lifecycleConfig.activateThrottleMs,
  // Literal, not env-backed — a click may
  // reach one slot beyond activateMaxConcurrent when both base slots are
  // background-held (see lib/session-lifecycle.js ActivationGate comment).
  interactiveReserved: 1,
});
// A host whose capability table has no resource sampling (win32: no `ps`) gets interval 0, so due() never fires.
S._sessionResourceSampler = new S.SessionResourceSampler({ intervalMs: require('@memda/shared/platform/capabilities.js').platformCapabilities().resourceSampling ? S._lifecycleConfig.resourceSampleMs : 0 });
// "exit is the reclamation, and it is measured" --
// every read-pool worker retirement and every _trimMemoryPressureCaches sweep records a
// before/after main-process footprint delta in the park journal (event: 'reclaim'). The
// after-sample is a single on-demand footprint read, coalesced across every reclaim that
// lands inside the same 5s window (see lib/reclaim-evidence.js). Anti-goal: this is
// evidence only -- no process recycling, no --expose-gc, no malloc tricks live here or ever
// will as a result of this module.
S._reclaimRecorder = S.createReclaimRecorder({
  appendParkRecord: S.appendParkRecord,
  sampleFootprintMB: (pid) => S._sessionResourceSampler.sampleFootprintMB(pid),
  pid: process.pid,
});
S._lifecycleSweepRunning = false;
S._lifecycleCapRetryTimer = null;
S._lifecycleCapRetryAttempts = 0;
// Id -> { origin, reservedAt }. Was a plain Set of ids;
// the origin tag lets a user-click reservation preferentially reclaim a background-origin
// HOLDER (see _reclaimBackgroundOriginLifecycleSession) instead of only prewarm/speculative
// sessions or falling straight to the general park-victim heuristic.
S._lifecycleWakeReservations = new Map();
// Admission requests serialize (one reserve() body runs at a time — it does its own
// speculative/background/victim-park await loop and must not race another reservation's
// cap check), but WHICH one runs next is lane-prioritized: a user-click reservation jumps
// ahead of every still-queued background reservation (lib/lane-priority-queue.js).
S._lifecycleWakeAdmissionQueue = S.createLanePriorityQueue({ lanes: ['interactive', 'background'] });
S._lifecycleWakeAdmissionPumping = false;
S._lifecyclePressureStatusKey = '';
S._lifecycleVisibilityGrace = new Map();
S._lifecycleVisibilityObserved = new Set();
S._persistedLifecycleRelief = S.readLastParkFollowup();
S._lastLifecycleRelief = S._persistedLifecycleRelief
  ? {
    at: S._persistedLifecycleRelief.at,
    sessionId: String(S._persistedLifecycleRelief.id || ''),
    deltaFreeMB: Number(S._persistedLifecycleRelief.deltaFreeMB) || 0,
    deltaSwapPct: Number(S._persistedLifecycleRelief.deltaSwapPct) || 0,
  }
  : null;
S._lifecycleQueueReadWarned = false;
S._lifecycleOrphanGroups = new Map();
S._lifecycleOrphanEvents = 0;
{ const __split_t = require('../../lib/runtime-work-registry'); S.createRuntimeWorkRegistry = __split_t.createRuntimeWorkRegistry; }
{ const __split_t = require('../../lib/session-runtime/geometry-authority-adapter'); S.createSessionGeometryAuthorityAdapter = __split_t.createSessionGeometryAuthorityAdapter; }
{ const __split_t = require('../../lib/runtime-goal-api'); S.createRuntimeGoalApi = __split_t.createRuntimeGoalApi; S.resolveRuntimeGoalToken = __split_t.resolveRuntimeGoalToken; }
{ const __split_t = require('../../lib/runtime-goal-store-factory'); S.createServerRuntimeGoalStore = __split_t.createServerRuntimeGoalStore; }
{ const __split_t = require('../../lib/browser-host-api'); S.createBrowserHostApi = __split_t.createBrowserHostApi; }
{ const __split_t = require('../../lib/external-connector-host-api'); S.createExternalConnectorHostApi = __split_t.createExternalConnectorHostApi; }
{ const __split_t = require('../../lib/browser-session-registry'); S.BrowserSessionRegistry = __split_t.BrowserSessionRegistry; }
{ const __split_t = require('../../lib/browser-session-broker'); S.BrowserSessionBroker = __split_t.BrowserSessionBroker; }
{ const __split_t = require('../../lib/browser-use-adapter'); S.BrowserUseAdapter = __split_t.BrowserUseAdapter; }
{ const __split_t = require('../../lib/managed-browser-profile-migration'); S.ManagedBrowserProfileMigration = __split_t.ManagedBrowserProfileMigration; }
{ const __split_t = require('../../lib/privacy-safe-lifecycle-telemetry'); S.createPrivacySafeLifecycleTelemetry = __split_t.createPrivacySafeLifecycleTelemetry; }
{ const __split_t = require('../../lib/safe-upload-stage'); S.stageUploadFiles = __split_t.stageUploadFiles; S.readBoundedFile = __split_t.readBoundedFile; }
{ const __split_t = require('../../lib/runtime-interaction-action-resolver'); S.createConsequentialApprovalValidator = __split_t.createConsequentialApprovalValidator; S.createRuntimeInteractionActionResolver = __split_t.createRuntimeInteractionActionResolver; S.loadConfiguredRuntimeExternalCapabilities = __split_t.loadConfiguredRuntimeExternalCapabilities; }
{ const __split_t = require('../../lib/runtime-goal-continuation-dispatcher'); S.createRuntimeGoalContinuationDispatcher = __split_t.createRuntimeGoalContinuationDispatcher; S.resolveStartupTaskContext = __split_t.resolveStartupTaskContext; }
{ const __split_t = require('../../lib/memda-goal-projection'); S.loadRuntimeGoalProjectionForSession = __split_t.loadRuntimeGoalProjectionForSession; S.runtimeTurnProjectionForGoal = __split_t.runtimeTurnProjectionForGoal; }
S.sessionIntegrity = require('../../session-integrity');
S.codexLaunchHealth = require('../../lib/codex-launch-health');
S.codexPaths = require('../../lib/codex-paths');
{ const __split_t = require('../../lib/transcript-roots'); S.classifyAndLogBootRoots = __split_t.classifyAndLogBootRoots; }
{ const __split_t = require('../../lib/main-thread-session-walk'); S.createMainThreadSessionWalk = __split_t.createMainThreadSessionWalk; }
S.codexConfigGuard = require('../../lib/codex-config-guard');
{ const __split_t = require('../../lib/codex-session-store-stats'); S.computeCodexSessionStoreStats = __split_t.computeCodexSessionStoreStats; }
{ const __split_t = require('../../lib/codex-session-prune'); S.pruneCodexSession = __split_t.pruneCodexSession; }
// The store walk stats a few hundred files under a 65GB tree — cheap in wall time (async,
// yields), but repeat GETs (a status poll) shouldn't repeat the walk within a short window.
// (the cache + its TTL constant now live in lib/api/codex-store.js, the only
// place that reads/writes them -- see that module's header)
{ const __split_t = require('../../lib/native-agent-model-args'); S.injectNativeAgentModelArgs = __split_t.injectNativeAgentModelArgs; S.selectNativeAgentLaunchModel = __split_t.selectNativeAgentLaunchModel; }
S.terminalChoice = require('../../lib/terminal-choice');
{ const __split_t = require('../../lib/terminal-tail-payload'); S.buildTailExtras = __split_t.buildTailExtras; S.terminalComposerState = __split_t.composerState; }
S.macCaps = require('../../lib/macos-capabilities');
{ const __split_t = require('../../lib/relink-audit'); S.auditRelink = __split_t.auditRelink; }
{ const __split_t = require('../../lib/relink-repair-batches'); S.applyRelinkRepairBatches = __split_t.applyRelinkRepairBatches; }
{ const __split_t = require('../../lib/db-owner-payload-limits'); S.DB_OWNER_PAYLOAD_LIMITS = __split_t.DB_OWNER_PAYLOAD_LIMITS; }
{ const __split_t = require('../../lib/session-history'); S.checkCodexStateIntegrity = __split_t.checkCodexStateIntegrity; S.codexRolloutIdFromPath = __split_t.codexRolloutIdFromPath; S.extractResumeTarget = __split_t.extractResumeTarget; S.prebuildCodexRolloutIndex = __split_t.prebuildCodexRolloutIndex; S.findCodexThreadForSession = __split_t.findCodexThreadForSession; S.getCodexThreadResumeCwdInfo = __split_t.getCodexThreadResumeCwdInfo; S.getResumeSpec = __split_t.getResumeSpec; S.listCodexSessionsFromRollouts = __split_t.listCodexSessionsFromRollouts; S.normalizeCodexRecentThreadRows = __split_t.normalizeCodexRecentThreadRows; S.parseSessionStartMs = __split_t.parseSessionStartMs; S.parseCodexJsonlIntoMessages = __split_t.parseCodexJsonlIntoMessages; S.parseCodexJsonlFileIntoMessages = __split_t.parseCodexJsonlFileIntoMessages; S.parseCodexJsonlTailFileIntoMessages = __split_t.parseCodexJsonlTailFileIntoMessages; S.createCodexUserDeduper = __split_t.createCodexUserDeduper; }
{ const __split_t = require('../../lib/process-title'); S.CTM_PROCESS_NAME = __split_t.CTM_PROCESS_NAME; S.formatProcessTitle = __split_t.processTitle; }
{ const __split_t = require('../../lib/activity-time'); S.observedTimeInfo = __split_t.observedTimeInfo; }
{ const __split_t = require('../../atomic-write'); S.atomicWriteFileSync = __split_t.atomicWriteFileSync; }
{ const __split_t = require('child_process'); S.execFileCb = require('../../lib/process-launch').execFile; S.execFileSync = __split_t.execFileSync; }
{ const __split_t = require('worker_threads'); S.Worker = __split_t.Worker; }
{ const __split_t = require('../../lib/online-backup-worker-client'); S.createOnlineBackupRunner = __split_t.createOnlineBackupRunner; }
{ const __split_t = require('../../lib/scheduler'); S.Scheduler = __split_t.Scheduler; }
{ const __split_t = require('../../lib/fs-watcher'); S.JsonlWatcher = __split_t.JsonlWatcher; }
{ const __split_t = require('../../lib/session-token-usage'); S.computeSessionTokenUsage = __split_t.computeSessionTokenUsage; S.shouldEnrichFileBackedTokenSummary = __split_t.shouldEnrichFileBackedTokenSummary; S._primeTokenUsageCache = __split_t.primeCache; S._peekTokenUsageCacheEntry = __split_t._peekCacheEntry; }
{ const __split_t = require('../../lib/model-pricing'); S.narrowPricingRowsForPayload = __split_t.narrowPricingRowsForPayload; }
{ const __split_t = require('../../lib/memda-token-chip'); S.shapeMemdaLedgerSummary = __split_t.shapeMemdaLedgerSummary; }
{ const __split_t = require('../../lib/session-jobs'); S.registerSessionJobs = __split_t.registerSessionJobs; S.registerStreamJobs = __split_t.registerStreamJobs; }
{ const __split_t = require('../../lib/startup-task-reconciliation'); S.planStartupTaskReconciliation = __split_t.planStartupTaskReconciliation; }
{ const __split_t = require('../../lib/session-stream'); S.SessionStream = __split_t.SessionStream; }
{ const __split_t = require('../../lib/scheduled-wake'); S._hasPendingScheduledWake = __split_t.hasPendingScheduledWake; }
{ const __split_t = require('../../lib/conversation-tail-merge'); S.mergeMessagesWithStreamEvents = __split_t.mergeMessagesWithStreamEvents; S.mergeMessageTail = __split_t.mergeMessageTail; S.streamEventToMessage = __split_t.streamEventToMessage; }
{ const __split_t = require('../../lib/session-prompt-index'); S.promptIdentityKey = __split_t.promptIdentityKey; }
{ const __split_t = require('../../lib/session-message-response-cache'); S.createResponseCache = __split_t.createResponseCache; S.buildResponseCacheKey = __split_t.buildResponseCacheKey; }
{ const __split_t = require('../../lib/terminal-snapshot-budget'); S.createTerminalSnapshotBudget = __split_t.createTerminalSnapshotBudget; }
{ const __split_t = require('../../lib/timeline-order'); S.latestTimelineTimestampMs = __split_t.latestTimelineTimestampMs; S.sortTimelineMessagesInPlace = __split_t.sortTimelineMessagesInPlace; S.timelineTimestampMs = __split_t.timelineTimestampMs; }
{ const __split_t = require('../../lib/transcript-store'); S.mergeMessageLists = __split_t.mergeMessageLists; S.transcriptSourceIds = __split_t.transcriptSourceIds; }
// Read migration: serve conversations from the faithful per-message rows (session_message_rows)
// instead of the retired monolithic blob table.
// Row store is the DEFAULT (opt-out): set CTM_SESSION_ROWS=0 to disable. The read path is
// gate-protected (sessionContentRowsAvailable -> falls back to the cache/JSONL ladder for any session
// not yet backfilled), so default-on is safe on a fresh install AND an upgrade (no boot freeze: the
// backfill is bounded + off-thread). This is what makes npx upgraders get the migration automatically.
S.CTM_SESSION_ROWS_ENABLED = require('../../lib/env-flags').boolFlag('CTM_SESSION_ROWS', true);
// Flow control / backpressure: when on, a saturated client can ask the server to
// pause the PTY (real kernel backpressure to the child) instead of CTM dropping
// output and repairing via a snapshot. Off ('0') => no pause is ever issued and
// the output-budget drop path is byte-identical to before.
S.CTM_FLOW_CONTROL_ENABLED = S.flowControl.flowControlEnabled(process.env);
S.CTM_FLOW_MAX_PAUSE_MS = S.flowControl.maxPauseMs(process.env);
// Codex Term-view history is rebuilt from the authoritative per-message row store
// (faithful, width-clean, native-styled) instead of the lossy reflow→serialize→snapshot
// of the repaint TUI. DEFAULT-ON (opt-out: CTM_CODEX_ROLLOUT_HISTORY=0). Fully
// gate-protected (codex + sessionContentRowsAvailable + any failure → the original
// serialize blob), so off OR un-backfilled OR non-codex behaves exactly like today.
S.CTM_CODEX_ROLLOUT_HISTORY_ENABLED = process.env.CTM_CODEX_ROLLOUT_HISTORY !== '0';
// Cosmetic Codex composer semantic-token restyle (dim/recolor of $/slash/image tokens) is a
// non-correctness-critical pass. A very long wrapped-command approval prompt produces a huge
// redraw batch; classifying it is pure overhead and (historically) blocked the event loop. Skip
// the semantic pass above this byte ceiling — the frame still renders, just without the cosmetic
// restyle, which is invisible on an oversize multi-row command. Set to 0 to disable the ceiling.
S.CTM_CODEX_SEMANTIC_MAX_BYTES = Math.max(0, Number(process.env.CTM_CODEX_SEMANTIC_MAX_BYTES ?? 32768));
// Cap the synthesized history to the most recent N messages (bounded, indexed read —
// never a full-JSONL parse). Generous enough to back a full scrollback budget.
S.CODEX_ROLLOUT_HISTORY_MSG_CAP = Math.max(50, Number(process.env.CTM_CODEX_ROLLOUT_HISTORY_MSG_CAP) || 1500);
// Cap the synthesized history LINES the CLIENT must xterm-write + reflow per snapshot. The msg cap
// above bounds message COUNT, but a few large messages still render to thousands of lines, which
// the client re-applies synchronously on every fp change
// (new output / rows-flap / width change) → multi-second main-thread freezes. Bounding to the most
// recent N lines makes that apply ~N/total cheaper; older scrollback stays in the Conversation view.
S.CODEX_ROLLOUT_HISTORY_MAX_LINES = Math.max(120, Number(process.env.CTM_CODEX_ROLLOUT_HISTORY_MAX_LINES) || 1000);
// Explicit reflow/width-change snapshots are the repair path for mixed-width baked scrollback.
// They can afford a larger one-shot history horizon so older same-turn blocks are recomposed at
// the new width instead of leaving old-width rows above the normal hot-path cap.
S.CODEX_ROLLOUT_HISTORY_REFLOW_MAX_LINES = Math.max(
  S.CODEX_ROLLOUT_HISTORY_MAX_LINES,
  Number(process.env.CTM_CODEX_ROLLOUT_HISTORY_MAX_LINES_REFLOW) || 5000
);
S._CODEX_DURABLE_STALE_RENDER_MS_ENV = Number(process.env.CTM_CODEX_ROLLOUT_DURABLE_STALE_RENDER_MS);
S.CODEX_ROLLOUT_DURABLE_STALE_RENDER_MS = Number.isFinite(S._CODEX_DURABLE_STALE_RENDER_MS_ENV)
  ? Math.max(0, S._CODEX_DURABLE_STALE_RENDER_MS_ENV)
  : 5 * 60 * 1000;
S._CODEX_HISTORY_ROWS_STALE_ALARM_MS_ENV = Number(process.env.CTM_CODEX_HISTORY_ROWS_STALE_ALARM_MS);
S.CODEX_HISTORY_ROWS_STALE_ALARM_MS = Number.isFinite(S._CODEX_HISTORY_ROWS_STALE_ALARM_MS_ENV)
  ? Math.max(0, S._CODEX_HISTORY_ROWS_STALE_ALARM_MS_ENV)
  : 10 * 60 * 1000;
{ const __split_t = require('../../lib/codex-history-terminal-renderer'); S.CODEX_HISTORY_RENDERER_VERSION = __split_t.STYLE_TABLE_VERSION; }
{ const __split_t = require('../../lib/durable-snapshot-freshness'); S.DURABLE_SNAPSHOT_DEFAULT_MAX_AGE_MS = __split_t.DEFAULT_MAX_AGE_MS; S._durableSnapshotFreshnessDecision = __split_t.durableSnapshotFreshnessDecision; }
S.CTM_SEAM_CONTENT_TRIM_ENABLED = process.env.CTM_SEAM_CONTENT_TRIM !== '0';
S.CTM_DURABLE_SNAPSHOT_VERSIONED_ENABLED = process.env.CTM_DURABLE_SNAPSHOT_VERSIONED !== '0';
S.CODEX_HISTORY_EFFECTIVE_RENDERER_VERSION = S.CODEX_HISTORY_RENDERER_VERSION;
S._durableSnapshotMaxAgeRaw = Number(S.serverConfig.CTM_DURABLE_SNAPSHOT_MAX_AGE_MS);
S.CTM_DURABLE_SNAPSHOT_MAX_AGE_MS = Math.max(
  0,
  S.serverConfig.CTM_DURABLE_SNAPSHOT_MAX_AGE_MS !== undefined
    && Number.isFinite(S._durableSnapshotMaxAgeRaw)
    ? S._durableSnapshotMaxAgeRaw
    : S.DURABLE_SNAPSHOT_DEFAULT_MAX_AGE_MS,
);
{ const __split_t = require('../../lib/codex-rollout-snapshot'); S._composeCodexHistorySnapshot = __split_t.composeCodexHistorySnapshot; S._codexViewportLooksSettled = __split_t.codexViewportLooksSettled; S._shouldSuppressMidTurnRestore = __split_t.shouldSuppressMidTurnRestore; S._cachedSnapshotServeDecision = __split_t.cachedSnapshotServeDecision; S._durableScrollbackSeedDecision = __split_t.durableScrollbackSeedDecision; S._frameOwnedCacheReplayDecision = __split_t.frameOwnedCacheReplayDecision; S._liveRolloutSnapshotComposeDecision = __split_t.liveRolloutSnapshotComposeDecision; }
{ const __split_t = require('../../lib/terminal-history-rows'); S.orderedAnsiRows = __split_t.orderedAnsiRows; }
{ const __split_t = require('../../lib/codex-rollout-compose-policy'); S._selectCodexHistoryLineCap = __split_t.selectHistoryLineCap; S._canReuseDurableHistoryRender = __split_t.canReuseDurableHistoryRender; S._observeCodexHistoryStaleRows = __split_t.observeStaleRows; }
{ const __split_t = require('../../lib/session-timeline'); S.collectTimelineStreamEvents = __split_t.collectTimelineStreamEvents; }
{ const __split_t = require('../../lib/session-timeline-summary'); S.mergeTimelineSummaries = __split_t.mergeTimelineSummaries; S.summarizeMessagesForTimeline = __split_t.summarizeMessagesForTimeline; }
{ const __split_t = require('../../lib/terminal-output-flush'); S.CODEX_BULK_INPUT_REDRAW_COALESCE_MS = __split_t.CODEX_BULK_INPUT_REDRAW_COALESCE_MS; S.CODEX_BULK_INPUT_MIN_BYTES = __split_t.CODEX_BULK_INPUT_MIN_BYTES; S.OUTPUT_FLUSH_BULK_INPUT_MAX_BYTES = __split_t.OUTPUT_FLUSH_BULK_INPUT_MAX_BYTES; S.OUTPUT_FLUSH_MAX_BYTES = __split_t.OUTPUT_FLUSH_MAX_BYTES; S.bulkOutputFastPathDecision = __split_t.bulkOutputFastPathDecision; S.computeFlushRedrawVerdict = __split_t.computeFlushRedrawVerdict; S.createBoundedFlushScheduler = __split_t.createBoundedFlushScheduler; S.createCompletedSyncFrameCoalescer = __split_t.createCompletedSyncFrameCoalescer; S.createFlushCoalesceMemo = __split_t.createFlushCoalesceMemo; S.headlessFeedFlushDelay = __split_t.headlessFeedFlushDelay; S.isCodexBulkInput = __split_t.isCodexBulkInput; S.planCappedOutputAppend = __split_t.planCappedOutputAppend; S.shouldReleaseCompletedInteractiveSyncFrame = __split_t.shouldReleaseCompletedInteractiveSyncFrame; S.terminalOutputBatchSize = __split_t.terminalOutputBatchSize; S.terminalOutputFlushDelay = __split_t.terminalOutputFlushDelay; }
{ const __split_t = require('../../lib/pty-drain-queue'); S.createPtyDrainQueue = __split_t.createPtyDrainQueue; }
{ const __split_t = require('../../lib/bounded-output-hold'); S.createBoundedOutputHold = __split_t.createBoundedOutputHold; }
{ const __split_t = require('../../lib/output-gap-watchdog'); S.createOutputGapWatchdog = __split_t.createOutputGapWatchdog; }
{ const __split_t = require('../../lib/terminal-output-classifier'); S.createTerminalClassifierCarry = __split_t.createTerminalClassifierCarry; S.runIsolatedWp5OutputDiagnostic = __split_t.runIsolatedWp5OutputDiagnostic; S.runTerminalOutputStages = __split_t.runTerminalOutputStages; }