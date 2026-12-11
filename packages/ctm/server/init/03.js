const S = require('../state');
const wsOutbound = require('../parts/01-ws-outbound');
const completeRestore = require('../parts/03-complete-restore');
const handleMemda = require('../parts/04-handle-memda');
const pdbOwner = require('../parts/05-db-owner');
const runCtm = require('../parts/06-run-ctm');
const getHeadless = require('../parts/08-get-headless');
const remoteTerminal = require('../parts/13-remote-terminal');
const runtimeDev = require('../parts/15-runtime-dev');
const recordLifecycle = require('../parts/26-record-lifecycle');
const stateSync = require('../parts/27-state-sync');
const apiResume = require('../parts/34-api-resume');
const imageDelivery = require('../parts/36-image-delivery');
const heartbeatToken = require('../parts/46-heartbeat-token');
const refreshSession = require('../parts/47-refresh-session');
const apiInstance = require('../parts/48-api-instance');
const path = require('path');
// The usage-limit flags and
// the two guarded helpers the service's deps need — the shared registered sleep and the lane-key bytes.
const flags = require('../../lib/env-flags');
const { bytesForKey } = require('../../lib/program/lane-key');
const { defaultSleep } = require('../../lib/agent-cli-update-wait');


{ const __split_t = require('../../lib/coalesce-sync-frames'); S.coalesceSyncFrames = __split_t.coalesceSyncFrames; }
{ const __split_t = require('../../lib/state-sync/restore-frame-hold'); S.createRestoreHold = __split_t.createRestoreHold; S.armRestoreHoldBackstop = __split_t.armRestoreHoldBackstop; }
{ const __split_t = require('../../lib/resume-replay-dedup'); S._decideResumeReplaySkip = __split_t.decideReplaySkip; S._hashCodexComposeViewport = __split_t.hashViewport; S._buildCodexComposedMemoKey = __split_t.buildComposedMemoKey; S._decideCodexComposedMemoReuse = __split_t.decideComposedMemoReuse; S._resolveRestoreRepaintHoldCapMs = __split_t.resolveRestoreRepaintHoldCapMs; }
// Kill redundant per-activation replay work — skip the
// headless scrollback re-feed+re-serialize when the cached snapshot already matches the current
// output marker, memoize the composed codex-rollout output per (renderKey, viewportHash), and
// shrink the restore-repaint frame-hold cap 2500ms -> 800ms. Default ON; '0' restores the previous
// behavior for all three (same idiom as CTM_RESUME_FASTREADY).
S.RESUME_REPLAY_DEDUP_ENABLED = process.env.CTM_RESUME_REPLAY_DEDUP !== '0';
{ const __split_t = require('../../lib/state-sync/emit-clamp'); S.bottomAnchorClampRows = __split_t.bottomAnchorClampRows; }
S._lightPayloadMemo = require('../../lib/broadcast-payload-memo');
{ const __split_t = require('../../lib/session-payload-slice'); S.buildSlicedPayloads = __split_t.buildSlicedPayloads; S.sessionIdsMissingFromSnapshot = __split_t.sessionIdsMissingFromSnapshot; }
{ const __split_t = require('../../lib/async-sliced-scan'); S.forEachAsyncSliced = __split_t.forEachAsyncSliced; }
S._flushRedrawMarkers = require('../../lib/flush-redraw-markers');
{ const __split_t = require('../../lib/ttl-memo'); S.createTtlMemo = __split_t.createTtlMemo; }
{ const __split_t = require('../../lib/mirror-feed-guards'); S.headlessFeedShouldDeliver = __split_t.headlessFeedShouldDeliver; S.snapshotHydrationReady = __split_t.snapshotHydrationReady; }
// armReactivateUnpaintedTimeout was the ack-stall heal ladder's
// own 'reactivate' rung timeout -- deleted with the ladder. postAckStallHealKeyframe survives:
// the attachment reconciler's authority-report dispatch (lib/attachment-reconciler-wiring.js,
// an unrelated mechanism -- wedge remediation/geometry convergence, not the ack-stall sweep)
// still uses it for its own 'keyframe'/'fast-forward' effect.
{ const __split_t = require('../../lib/ack-stall-reactivate-heal'); S.postAckStallHealKeyframe = __split_t.postAckStallHealKeyframe; }
{ const __split_t = require('../../lib/activation-geometry-verdict'); S.activationGeometryVerdict = __split_t.activationGeometryVerdict; }
{ const __split_t = require('../../lib/mirror-feed-sanitize'); S.splitMirrorAndBrowserChunks = __split_t.splitMirrorAndBrowserChunks; }
{ const __split_t = require('../../lib/session-standup'); S.buildSessionStandupSnapshot = __split_t.buildSessionStandupSnapshot; S.isMemdaOwnedSession = __split_t.isMemdaOwnedSession; S.remoteStandupSession = __split_t.remoteStandupSession; S.selectUnmatchedStartupTaskPlaceholders = __split_t.selectUnmatchedStartupTaskPlaceholders; S.isStandupStartupTaskSeedEnabled = __split_t.isStandupStartupTaskSeedEnabled; }
{ const __split_t = require('../../lib/concurrency-pool'); S.runWithConcurrency = __split_t.runWithConcurrency; S.withTimeout = __split_t.withTimeout; }
{ const __split_t = require('../../lib/restart-guard'); S.summarizeRestartGuard = __split_t.summarizeRestartGuard; }
{ const __split_t = require('../../lib/systemd-scope'); S.pidSurvivesServiceStop = __split_t.pidSurvivesServiceStop; }
// The survival-evidence primitive, next to the wrapper it now backs.
{ const __split_t = require('../../lib/restart-survival'); S.hostSurvivalEvidence = __split_t.hostSurvivalEvidence; S.primeHostPgid = __split_t.primeHostPgid; S.primeSelfPgid = __split_t.primeSelfPgid; S.forgetHostPgid = __split_t.forgetHostPgid; }
{ const __split_t = require('../../lib/create-intent-lease'); S.noteCreateIntent = __split_t.noteCreateIntent; S.activeCreateIntent = __split_t.activeCreateIntent; } // The in-flight-create signal for the restart guard
S.leadModelObserver = require('../../lib/lead-model-observer');
S._restartLedger = require('../../lib/restart-ledger'), S._restartProfile = require('../../lib/restart-profile'); // Hoisted -- teardown must not load files from the new checkout
S._watchWorkerClient = require('../../lib/watch-worker-client'); // Hoisted -- the exit doors call killForExit() and must not load files from the new checkout
S.usageLedgerRuntime = require('../../lib/usage-ledger/client'); // Hoisted -- ONE module capture for boot and every exit path (the worker handle itself is acquired by startUsageLedger)
{ const __split_t = require('../../lib/restart-preflight'); S._computeRestartPreflight = __split_t.computeRestartPreflight; } { const __split_t = require('../../lib/db-owner-process-exit'); S._closeDbForProcessExitSeq = __split_t.closeDbForProcessExit; }
{ const __split_t = require('../../lib/restart-teardown-deadline'); S._withTeardownDeadline = __split_t.withTeardownDeadline; S._createTeardownExpiry = __split_t.createTeardownExpiry; }
{ const __split_t = require('../../lib/resume-admission'); S.classifyStartupTaskRestore = __split_t.classifyStartupTaskRestore; } S._hostAdoptDial = require('../../lib/host-adopt-dial'); S._hostReconcileMembership = require('../../lib/host-reconcile-membership');
{ const __split_t = require('../../lib/memda-history-hydration'); S.isMemdaLikeSession = __split_t.isMemdaLikeSession; S.isRenderableMemdaHistoryWindow = __split_t.isRenderableMemdaHistoryWindow; S.catchUpKind = __split_t.catchUpKind; S.shouldAutoStartDeferredRestore = __split_t.shouldAutoStartDeferredRestore; S.subscribeMemdaHistoryRequestClient = __split_t.subscribeMemdaHistoryRequestClient; }
S.restoreRuntime = require('../../lib/restore-runtime');
{ const __split_t = require('../../lib/ui-refresh-suppression-replay'); S.createSuppressionReplay = __split_t.createSuppressionReplay; }
// Shared with the
// client (public/js/mouse-input-class.js) and lib/wheel-rtt-sampler.js.
{ const __split_t = require('../../public/js/mouse-input-class'); S.isPureMouseReportInput = __split_t.isPureMouseReportInput; S.outputIsMouseProvoked = __split_t.outputIsMouseProvoked; }
{ const __split_t = require('../../lib/restore-resume-batch'); S.drainDeferredInBatches = __split_t.drainDeferredInBatches; }
{ const __split_t = require('../../lib/resume-admission'); S.createResumeStormBudget = __split_t.createResumeStormBudget; }
{ const __split_t = require('../../lib/resume-admission'); S.resumeDrainDietDecision = __split_t.resumeDrainDietDecision; }
{ const __split_t = require('../../lib/resume-admission'); S.noteInteractiveActivationStart = __split_t.noteInteractiveActivationStart; S.noteInteractiveActivationEnd = __split_t.noteInteractiveActivationEnd; S.hasActiveInteractiveActivation = __split_t.hasActiveInteractiveActivation; }
{ const __split_t = require('../../lib/resume-admission'); S.createRestoreBackoff = __split_t.createRestoreBackoff; }
{ const __split_t = require('../../lib/restore-wire-contract'); S.restoreFailureWirePayload = __split_t.restoreFailureWirePayload; S.announceDeferredRestoreRetry = __split_t.announceDeferredRestoreRetry; }
{ const __split_t = require('../../lib/restore-backoff-gate'); S.createAwaitRestoreBackoffOutsideGate = __split_t.createAwaitRestoreBackoffOutsideGate; }
{ const __split_t = require('../../lib/codex-mcp-launch-wait'); S.createAwaitCodexMcpReadinessForPlan = __split_t.createAwaitCodexMcpReadinessForPlan; S.mcpWaitAnnouncer = __split_t.mcpWaitAnnouncer; }
{ const __split_t = require('../../lib/restore-prepare-retry'); S.createScheduleDeferredRestoreStart = __split_t.createScheduleDeferredRestoreStart; S.createScheduleDeferredRestoreRetry = __split_t.createScheduleDeferredRestoreRetry; }
{ const __split_t = require('../../lib/resume-admission'); S.resolveAutoResumeDeferredPolicy = __split_t.resolveAutoResumeDeferredPolicy; S.selectAutoResumeDeferredIds = __split_t.selectAutoResumeDeferredIds; S.orderAutoResumeDeferredIds = __split_t.orderAutoResumeDeferredIds; S.resolveAutoResumePolicy = __split_t.resolveAutoResumePolicy; S.bootAutoResumePolicy = __split_t.bootAutoResumePolicy; }
{ const __split_t = require('../../lib/restore-interruption-detector'); S.detectRestoreInterruption = __split_t.detectRestoreInterruption; S.gateRestoreInterruption = __split_t.gateRestoreInterruption; S.resolveRestoreInterruptionTarget = __split_t.resolveRestoreInterruptionTarget; S.detectRestoreInterruptionFromTail = __split_t.detectRestoreInterruptionFromTail; }
{ const __split_t = require('../../lib/standup-incremental'); S.createStandupIncrementalCache = __split_t.createStandupIncrementalCache; S.snapshotRevisionChanged = __split_t.snapshotRevisionChanged; S.dataChangedMarksStandupDirty = __split_t.dataChangedMarksStandupDirty; }
{ const __split_t = require('../../lib/standup-search-adapter'); S.isStandupDeepSearchEnabled = __split_t.isStandupDeepSearchEnabled; S.buildStandupSearchResponse = __split_t.buildStandupSearchResponse; }
{ const __split_t = require('../../lib/standup-attention'); S.buildStandupAttentionContext = __split_t.buildStandupAttentionContext; S.heuristicStandupAttention = __split_t.heuristicStandupAttention; S.mergeStickyStandupAttention = __split_t.mergeStickyStandupAttention; S.parseStandupAttentionResult = __split_t.parseStandupAttentionResult; }
{ const __split_t = require('../../session-utils'); S.getAllSessionFilesAsyncFromUtils = __split_t.getAllSessionFilesAsync; }
{ const __split_t = require('../../lib/session-capture'); S.SessionCapture = __split_t.SessionCapture; }
{ const __split_t = require('../../lib/launch-presets'); S.resolveLaunchFallback = __split_t.resolveFallback; S.isEarlyExit = __split_t.isEarlyExit; }
{ const __split_t = require('../../lib/agent-presets'); S.buildTelemetryEnv = __split_t.buildTelemetryEnv; S.buildClaudeRendererLaunchEnv = __split_t.buildClaudeRendererLaunchEnv; S.detectPresetId = __split_t.detectPresetId; S.sanitizeInheritedAgentEnv = __split_t.sanitizeInheritedAgentEnv; S.getPreset = __split_t.getPreset; S.AGENT_PRESETS = __split_t.PRESETS; }
{ const __split_t = require('../../lib/resume-cwd'); S.parseAgentWorktreePath = __split_t.parseAgentWorktreePath; S.resolveResumeCwd = __split_t.resolveResumeCwd; S.resolveResumeCwdFallback = __split_t.resolveResumeCwdFallback; S.encodeClaudeProjectSegment = __split_t.encodeClaudeProjectSegment; }
{ const __split_t = require('../../lib/path-suggest'); S._parseTypedSuggestPath = __split_t.parseTypedPath; S._matchDirEntries = __split_t.matchDirEntries; S._buildDirSuggestions = __split_t.buildSuggestions; }
{ const __split_t = require('../../lib/host-path-status'); S.HOST_PATH_STATUS_LIMIT = __split_t.DEFAULT_LIMIT; S.inspectHostPaths = __split_t.inspectHostPaths; }
{ const __split_t = require('../../lib/session-workspace-binding'); S.findWorkspaceWorktreeByPath = __split_t.findWorktreeByPath; S.isWorkspaceMainBranch = __split_t.isMainBranch; S.normalizeWorkspaceBranch = __split_t.normalizeBranch; S.normalizeWorkspacePath = __split_t.normalizePath; S.resolveSessionWorkspaceBinding = __split_t.resolveSessionWorkspaceBinding; S.resolveSessionWorkspaceBindingAsync = __split_t.resolveSessionWorkspaceBindingAsync; S._memoizedSafeRealpath = __split_t.safeRealpath; S.sessionForWorkspaceBinding = __split_t.sessionForWorkspaceBinding; }
{ const __split_t = require('../../lib/session-workspace-identity-snapshot'); S.workspaceIdentityFromCompact = __split_t.workspaceIdentityFromCompact; }
S.sessionWorkspaceTransaction = require('../../lib/session-workspace-transaction');
S.hostedWorkspaceBindings = require('../../lib/workspace-bindings');
{ const __split_t = require('../../lib/resume-preflight'); S.validateResumeTarget = __split_t.validateResumeTarget; S.applyClaudeRestoreBakDecision = __split_t.applyClaudeRestoreBakDecision; S.readRestoreFileFingerprint = __split_t.readRestoreFileFingerprint; S.MISSING_TRANSCRIPT_CODES = __split_t.MISSING_TRANSCRIPT_CODES; }
{ const __split_t = require('../../lib/coding-agent-models'); S.createCodingAgentModelSync = __split_t.createCodingAgentModelSync; S.resolveModelToRegistry = __split_t.resolveModelToRegistry; S.getCodexThreadAgentName = __split_t.getCodexThreadAgentName; }
{ const __split_t = require('../../lib/coding-session-model-projection'); S.MODEL_RESULT_PAGE_SIZE = __split_t.MODEL_RESULT_PAGE_SIZE; S.MAX_MODEL_RESULT_BYTES = __split_t.MAX_MODEL_RESULT_BYTES; } { const __split_t = require('../../lib/coding-session-model-runtime'); S.createCodingSessionModelRuntime = __split_t.createCodingSessionModelRuntime; }
{ const __split_t = require('../../lib/coding-session-generation-runtime'); S.createCodingSessionGenerationRuntime = __split_t.createCodingSessionGenerationRuntime; }
S.agentCliCache = require('../../lib/agent-cli-cache');
{ const __split_t = require('../../lib/launch-plan-pool'); S.LaunchPlanUnavailableError = __split_t.LaunchPlanUnavailableError; S.createLaunchPlanCoordinator = __split_t.createLaunchPlanCoordinator; S.createLaunchPlanPool = __split_t.createLaunchPlanPool; }
S.agentVersionService = require('../../lib/agent-version-service');
S.memdaClient = require('../../lib/memda-client');
{ const __split_t = require('../../lib/memda-ledger-bridge'); S.enqueueConversationEditBridge = __split_t.enqueueConversationEditBridge; }
{ const __split_t = require('../../lib/memda-ready-retry'); S.createMemdaUnavailableError = __split_t.createMemdaUnavailableError; S.isRetriableMemdaReadyError = __split_t.isRetriableMemdaReadyError; S.parseMemdaReadyRetryDelays = __split_t.parseRetryDelays; S.retryMemdaReadyRequest = __split_t.retryMemdaReadyRequest; }
S.memdaTranscript = require('../../lib/memda-transcript');
S.transcriptSource = require('../../lib/transcript-source');
S.transcriptSource.setDefaultManifestSource({ db: () => S.dbModule.getDb() }); // archived and pinned transcripts resolve through the manifest on the local handle
S.memdaActivityRecency = require('../../lib/memda-activity-recency');
S.MEMDA_ACTIVITY_RECENCY_ENABLED = S.memdaActivityRecency.enabled();
// CTM-local project-slug (must not import Memda internals — see
// tests/memda-client-boundary.test.js). Kept byte-identical to Memda's.
S.ctmProjectPaths = require('../../lib/project-slug');
S.claudeDesktopSessions = require('../../lib/claude-desktop-sessions');
{ const __split_t = require('../../lib/claude-desktop-index-client'); S.createClaudeDesktopIndexClient = __split_t.createClaudeDesktopIndexClient; }
S._desktopIndexEnabled = process.env.CTM_PROVIDER_INDEX_PROCESS !== '0';
S._desktopIndex = S.createClaudeDesktopIndexClient({
  snapshotPath: process.env.CTM_PROVIDER_INDEX_SNAPSHOT
    || path.join(require('../../lib/data-dir').getDataDir(), 'claude-desktop-index.json'),
  onSnapshot: (snapshot) => S.claudeDesktopSessions.installPublishedSnapshot(snapshot),
  // The child restores and publishes the persisted generation immediately. Do
  // not parse the potentially large snapshot a second time on the primary loop.
  loadSnapshot: false,
});
S.cursorConversationStore = require('../../lib/cursor-conversation-store');
S.SessionSearchUtils = require('../../public/js/session-search-utils.js');
S.SessionSearchGrammar = require('../../lib/session-search-grammar');
S.agentHooksInstaller = require('../../lib/agent-hooks-installer');
S.statusHooks = require('../../lib/status-hooks');
S.SessionPhase = require('../../public/js/session-phase');
{ const __split_t = require('../../lib/restore-window-verdict'); S.createRestoreWindowVerdict = __split_t.createRestoreWindowVerdict; }
{ const __split_t = require('../../lib/memda-mcp-auto-config'); S.ensureMemdaMcpForAgentSession = __split_t.ensureMemdaMcpForAgentSession; S.isMemdaMcpConfiguredFor = __split_t.isMemdaMcpConfiguredFor; }
{ const __split_t = require('../../workers/state-detectors'); S.getStateDetector = __split_t.getStateDetector; S.isSessionAtLivePrompt = __split_t.isSessionAtLivePrompt; }
{ const __split_t = require('../../lib/wait-state'); S.evaluateWaitState = __split_t.evaluateWaitState; S.shouldClearWaitCard = __split_t.shouldClearWaitCard; S.deriveChoiceLabel = __split_t.deriveChoiceLabel; S.shouldSupersedeEscalation = __split_t.shouldSupersedeEscalation; }
{ const __split_t = require('../../lib/terminal-interaction-policy'); S.selectionCardForViewport = __split_t.selectionCardForViewport; }
S.promptIntent = require('../../lib/prompt-intent');
{ const __split_t = require('../../lib/agent-capabilities'); S.canResumeAgent = __split_t.canResumeAgent; S.getAgentCapabilities = __split_t.getAgentCapabilities; S.getAgentSurfaceIds = __split_t.getAgentSurfaceIds; S.normalizeAgentType = __split_t.normalizeAgentType; }
// The
// SAME `created`-frame builder a fresh spawn uses, so a duplicate create is re-answered with one
// frame shape, never a second one hand-rolled here.
{ const __split_t = require('../../lib/coding-session-model-public'); S.buildCreatedSessionPayload = __split_t.buildCreatedSessionPayload; }
{ const __split_t = require('../../lib/resume-noise'); S.classifyResumeNoise = __split_t.classifyResumeNoise; S.resumeFailureDetail = __split_t.resumeFailureDetail; }
{ const __split_t = require('../../lib/resume-attempts'); S.createResumeAttemptTracker = __split_t.createResumeAttemptTracker; }
{ const __split_t = require('../../lib/resume-attempt-state'); S.RESUME_EVENT = __split_t.RESUME_EVENT; S.RESUME_PHASE = __split_t.RESUME_PHASE; S.legacyResumeFieldsForAttempt = __split_t.legacyResumeFieldsForAttempt; S.releaseResumeAutoAnswerAttempt = __split_t.releaseResumeAutoAnswerAttempt; S.resumePolicyForAttempt = __split_t.resumePolicyForAttempt; S.resolveResumeGeneration = __split_t.resolveResumeGeneration; S.serializeResumeAttempt = __split_t.serializeResumeAttempt; S.shouldVacatePrompt = __split_t.shouldVacatePrompt; }
{ const __split_t = require('../../lib/resume-session-coordinator'); S.createResumeSessionCoordinator = __split_t.createResumeSessionCoordinator; }
{ const __split_t = require('../../lib/resume-firstbyte-budget'); S.resumeFirstByteBudgetMs = __split_t.resumeFirstByteBudgetMs; }
{ const __split_t = require('../../lib/resume-projection-republish'); S.shouldRepublishResumeProjection = __split_t.shouldRepublishResumeProjection; }
{ const __split_t = require('../../lib/session-status'); S.projectSessionStatus = __split_t.projectSessionStatus; }
{ const __split_t = require('../../lib/input-readiness'); S.detectCodexStartupDialog = __split_t.detectCodexStartupDialog; S.evaluateResumeGateInput = __split_t.evaluateResumeGateInput; S.inputReadinessDecision = __split_t.inputReadinessDecision; S.resumeEtaMs = __split_t.resumeEtaMs; S.sanitizeForDraft = __split_t.sanitizeForDraft; S.terminalFirstPromptInputMatches = __split_t.terminalFirstPromptInputMatches; }
{ const __split_t = require('../../lib/generation-scoped-map'); S.createGenerationScopedMap = __split_t.createGenerationScopedMap; }
{ const __split_t = require('../../lib/resume-telemetry'); S.resumeTelemetryEvents = __split_t.resumeTelemetryEvents; }
{ const __split_t = require('../../lib/resume-prompt-latency'); S.summarizePromptLatency = __split_t.summarizePromptLatency; }
{ const __split_t = require('../../lib/resume-viewport-classifier'); S.classifyResumeViewport = __split_t.classifyResumeViewport; S.viewportFingerprint = __split_t.viewportFingerprint; }
{ const __split_t = require('../../lib/workflow-routing-policy'); S.resolveWorkflowRoutingPolicy = __split_t.resolveWorkflowRoutingPolicy; }
{ const __split_t = require('../../lib/agent-ui-flags'); S.resolveAgentUiFlags = __split_t.resolveAgentUiFlags; }
{ const __split_t = require('../../lib/session-restore'); S.resolveCodexLinkRestoreArgs = __split_t.resolveCodexLinkRestoreArgs; }
{ const __split_t = require('../../lib/codex-thread-ownership'); S.classifyCodexThreadOwner = __split_t.classifyCodexThreadOwner; S.reclaimOptionsFor = __split_t.reclaimOptionsFor; }
{ const __split_t = require('../../lib/update-telemetry'); S.clientUpdateTelemetryEvent = __split_t.clientUpdateTelemetryEvent; S.updateTelemetryErrorKind = __split_t.errorKind; S.trackUpdateTelemetry = __split_t.trackUpdateTelemetry; }
S.apiRouter = require('../../lib/api-router');
S.worktreesApi = require('../../lib/api/worktrees');
S.transcriptHistoryApi = require('../../lib/api/transcript-history');
S.resumeFromStoreApi = require('../../lib/api/resume-from-store');
S.servicesApi = require('../../lib/api/services'); S.devFaultApi = require('../../lib/api/dev-fault');
S.setupNetworkApi = require('../../lib/api/setup-network'); S.runtimeApprovalsApi = require('../../lib/api/runtime-approvals');
S.approvalDeliveryActionApi = require('../../lib/api/approval-delivery-action');
// The machine registry — routes in
// lib/api/machines.js, policy/probe loop in lib/machine-registry.js.
S.machinesApi = require('../../lib/api/machines');
S.machineRegistry = require('../../lib/machine-registry');
require('../../lib/machine-owner-label').configure({ db: S.dbModule, listMachines: S.machineRegistry.listMachines }); // The label binding reads the registry through the injected handle + db (never a require back — that would close a lib/** cycle)
// This machine's own host
// stats. The sampler is ONE per process and is fed by the existing 60s resource tick (no new
// timer); lib/api/host-stats.js is the read surface the picker and the hub's ?machine= proxy use.
{ const __split_t = require('../../lib/host-stats'); S.createHostStats = __split_t.createHostStats; }
S.hostStatsApi = require('../../lib/api/host-stats');
// The box-side MEMBER front
// routes for the v2 brain replica — CTM fronts its own loopback Memda for the hub.
S.memorySyncApi = require('../../lib/api/memory-sync-routes');
// The
// brand-window surface — POST /api/brand-window/open, POST /api/brand-window/close, GET
// /api/brand-window — over lib/brand-window-control.js's own exports (the routes add no call of their
// own). NEW surface, so there is no legacy handleApi branch to delete, and its three auth rows
// (admin/read + loopbackOnly) live in lib/auth-rules/init/02.js.
//
// Unusually for this file, the cluster is REQUIRED AND REGISTERED here rather than configured and
// registered with its peers in server/init/13.js. `register()` alone is a COMPLETE wiring for this
// module: it parses its own request body and writes its own JSON (the lib/api/owner-asks.js:83 idiom),
// so it needs nothing injected and is drivable by a bare `register()` — which is what
// tools/generate-route-golden.js does to every lib/api/*.js. Its `configure()` seam still exists and the
// server's own helpers are in scope in this very file (`handleMemda.sendJsonResponse` /
// `handleMemda.readJsonRequestBody`, required at the top of this file), so wiring them is a one-line
// option; it is not needed for correctness and 13.js sits exactly at its 1500-line ceiling
// (lint/file-size.config.json maxFileLines), so the module goes unconfigured rather than pushing that
// file over the cap.
S.brandWindowApi = require('../../lib/api/brand-window-routes');
S.brandWindowApi.register();
// The egress-proxy route
// surface (GET /api/egress/status, POST /api/egress/check, POST /api/egress/detect, PUT
// /api/egress/proxy) plus the info-only boot check. Same brand-window shape — NEW surface, no legacy
// handleApi branch to delete, `register()` alone is a COMPLETE wiring (own bounded body reader, own
// JSON writer), so it needs nothing injected and tools/generate-route-golden.js can drive it with a bare
// `register()`. Its four auth rows (admin; PUT/POST mutation; loopbackOnly on PUT + detect) live in
// lib/auth-rules/init/02.js.
S.egressApi = require('../../lib/api/egress');
S.egressApi.register();
// The peer-traffic ledger READ surface (GET /api/traffic/peer-ledger,
// lib/api/peer-traffic-ledger.js) — the windowed rollup of the persisted per-peer × stream ×
// direction byte ledger. Same brand-window/egress shape: a NEW surface with no legacy handleApi
// branch to delete, so `register()` alone is the complete wiring. Its auth row (plain `read`, no
// mutation) lives in lib/auth-rules/init/03.js; lib/security/auth-matrix.json is regenerated from it.
S.peerTrafficLedgerApi = require('../../lib/api/peer-traffic-ledger');
S.peerTrafficLedgerApi.register();
// The sharp-rise + pre-cap alert timer (lib/relay-traffic-alert.js) and the
// ONE dismiss mutation it exposes (POST /api/traffic/alert-dismiss, lib/api/relay-traffic-alert.js).
// `register()` alone wires the route (no legacy handleApi branch); `startRunner()` arms the ≤ hourly
// evaluation timer — never on the request path — and its auth row lives in lib/auth-rules/init/03.js.
S.relayTrafficAlertApi = require('../../lib/api/relay-traffic-alert');
S.relayTrafficAlertApi.register();
require('../../lib/relay-traffic-alert').startRunner();
// The ingress half of that ledger labels each accepted ingress socket by its request
// class, read from lib/transport-security.js's `classifyTunnelRequest`. It is INJECTED here (the
// lib/machine-owner-label.js `configure()` idiom at the top of this file) rather than required by
// lib/plugin-ingress.js, because lib/transport-security.js requires THAT module — a require back
// would close a lib/** cycle, which lint/dependency-baseline.json refuses at ceiling 0.
require('../../lib/plugin-ingress').configureIngressRequestClassify(
  require('../../lib/transport-security').classifyTunnelRequest,
);
// The CLAIMED-label half of the same ledger row. A caller writes `x-ctm-sync-peer` about
// itself, and the ONE module allowed to READ that header is the auth wall (lib/auth-context.js
// `claimedPeerIdFromRequest`, bin/header-identity-lint.js); it is INJECTED here rather than required by
// lib/plugin-ingress.js because lib/auth-context.js is not in packages/ctm/db.js's forward closure and a
// require edge there would grow it (tools/test-reach-lint.js). Unset, an unsigned caller is
// `relay:anonymous`.
require('../../lib/plugin-ingress').configureIngressClaimedPeerReader(
  require('../../lib/auth-context').claimedPeerIdFromRequest,
);
// The relay byte budget needs two things this box's identity owns — its ROLE (a dev
// instance never sends a budget feature over the relay) and its own relay ORIGINS (a dial to one is
// `relay_self_dial`). Both are INJECTED here, the same way and for the same reason as the reader
// above: lib/relay-budget.js stays a leaf of {registry, ledger, env-flags}, while lib/peer-identity.js
// and lib/instance-role.js would add ten files to packages/ctm/db.js's forward closure
// (tools/test-reach-lint.js). The own-host list is labelled by the ONE relay rule
// (lib/member-dial-candidates.js `relayHostnamesOf`), never re-derived here.
{
  const { resolveInstanceRole } = require('../../lib/instance-role');
  // The role is resolved once and kept: a running process's role never changes, and resolveInstanceRole
  // may read the install marker. An unreadable role is not a dev instance (never a reason to refuse).
  let roleIsDev = null;
  require('../../lib/relay-budget').configureRelayBudget({
    ownRelayHosts: () => require('../../lib/member-dial-candidates')
      .relayHostnamesOf({ peer: { relayOrigins: require('../../lib/peer-identity').ownRelayOrigins() } }),
    isDevRole: () => {
      if (roleIsDev === null) {
        try {
          roleIsDev = resolveInstanceRole().role === 'dev';
        } catch {
          roleIsDev = false; // expected: an unreadable role never refuses a dial
        }
      }
      return flags.ctmDevInstance() || roleIsDev;
    },
  });
}
// The session-links READ
// route (GET /api/sessions/:id/links, lib/api/session-links.js) — which sessions spawned or drove
// this one. It is REQUIRED AND REGISTERED here rather than in server/init/13.js, by the same rule the
// brand-window and egress clusters above follow: 13.js sits exactly on the 1,500-line cap
// (lint/file-size.config.json maxFileLines), so the module goes where there is room. Its auth row
// (scope `read`, no mutation, loopbackOnly) is appended to the `/api/sessions/:id/*` regex line in
// lib/auth-rules/init/02.js — that file is on the same cap, so the row shares an existing line rather
// than adding one; lib/security/auth-matrix.json (regenerated) is the checked-in census of it.
//
// The core handle is INJECTED, not required by the module (the lib/api/outcome-facts.js shape): a
// static `require('../../db')` from a lib/api module is a test-reach graph edge, and
// tools/test-reach-lint.js's hub ceiling is the reason lib/api/lane-probe.js had to give it up. The
// module resolves `_deps.dbModule` per request, so an unconfigured module answers
// `session_links_unavailable` rather than reading the wrong handle — and `register()` alone remains a
// complete goldable wiring for tools/generate-route-golden.js.
S.sessionLinksApi = require('../../lib/api/session-links');
S.sessionLinksApi.configure({ dbModule: S.dbModule, sendJsonResponse: handleMemda.sendJsonResponse });
S.sessionLinksApi.register();
// Hand lib/api/session-queue-send.js the db module its drive-link writer
// (lib/session-links.js#recordSessionLinkRouted) needs, so that module carries no `require('../db')` —
// the hub edge the test-reach lint's `hubFilesOver25Pct` ceiling rejects (the lib/api/lane-probe.js
// precedent). It is set HERE, in the init step that already holds S.dbModule and runs before 13.js's
// install() of the route deps; the seam is deliberately separate from those deps so the later install
// cannot drop it. The write is best-effort (_recordDriveLink reports and swallows a fault).
require('../../lib/api/session-queue-send').setDbModule(S.dbModule);
// The PROMOTION listener
// hangs off the seam in lib/session-links.js — the FIRST link a non-member caller records
// promotes it in place (or adopts the session it drove). Everything is resolved LAZILY, at link time:
// lib/api/programs is configured far later (server/init/14.js), so the real program-ops bundle is
// fetched per link through the part's own `programOpsDeps()` (REUSED, never duplicated) and the core
// handle is read off S.dbModule then. The listener is a side path — lib/session-links.js reports and
// swallows its faults, so a promotion can never reach the WS create/input frame that recorded the link.
require('../../lib/session-links').setOnLinkRecorded((link) => {
  const promotion = require('../../lib/program/session-promotion');
  const programOps = require('../../lib/program/program-ops');
  return promotion.onSessionLink(link, {
    db: S.dbModule.getDomainDb('core'),
    dbModule: S.dbModule,
    startProgram: programOps.startProgram,
    adoptSession: programOps.adoptSession,
    programDepsFn: () => require('../../lib/api/programs/parts/02-handle-post').programOpsDeps(),
    sessionTitle: (id) => String((S.getSession(id) || {}).title || ''),
    now: () => Date.now(),
  });
});
// The ONE boot egress check must run AFTER a listener is up, but init/03 is required
// BEFORE init/06 builds `S._listenerServers` — so the subscription is deferred by one tick, exactly the
// init/05.js:288 idiom (requires are synchronous, so by then every init module has loaded and the
// listeners are armed), with an already-bound listener handled on the spot. One `setImmediate`, no
// timer; the module then defers the check itself and never awaits it, so boot can never wait on it.
setImmediate(() => {
  const listeners = Array.isArray(S._listenerServers) ? S._listenerServers : [];
  if (listeners.length === 0 || listeners.some((listener) => listener.server && listener.server.listening)) {
    S.egressApi.scheduleBootCheck();
    return;
  }
  for (const listener of listeners) {
    if (listener.server) listener.server.once('listening', () => S.egressApi.scheduleBootCheck());
  }
});
// ─── usage-limit service ────────────────────────────────────────────────────────────────────────
// The server-side COMPOSER over lib/usage-limit/**: every provider branch lives behind
// `adapterFor(providerId)` in lib/usage-limit/adapters/**, and the core keeps no clock and no
// timer of its own — the clock, the delay, the screen reader, the two guarded writers, the identity
// launcher and the settings store are all injected here.
//
// Constructed in init/03 but USED only at runtime, so two boot-order facts are load-bearing:
//   * the instance identity is MINTED in init/04, after this block — so `machineId` is a GETTER
//     read on first use; an eager read would key every episode as `unknown`;
//   * `S.remoteSessionsApi` (the guarded submit) is built in init/14 and `S.ownerHold`/`S.idleNotifyState`
//     in init/09/14 — every one of them is reached through a per-call read, never captured here.
// The ONE settings-KV adapter this block needs. The account-label store and the
// usage-limit owner-question RECEIPT both read/write the EXISTING settings table through it, so
// the two can never disagree about where a label/receipt lives. `getSetting` is resolved LAZILY through
// the in-memory control snapshot (a request-zone main-DB read is refused on a primary); the write is
// owner-routed, so a detached failure is REPORTED rather than left unhandled.
const usageLimitGetSetting = (key, fallback) => require('../../lib/github-session-wiring')
  .snapshotSettingsDbModule(S.dbModule, S._controlSnapshot)
  .getSetting(key, fallback);
const usageLimitSetSetting = (key, value) => {
  try {
    const written = S.dbModule.setSetting(key, value);
    if (written && typeof written.catch === 'function') {
      written.catch((error) => S.errorSink.report('usage-limit:kv-write', error, { key }));
    }
  } catch (error) {
    S.errorSink.report('usage-limit:kv-write', error, { key });
  }
};
const usageLimitServiceModule = require('../../lib/usage-limit/service');
S.createUsageLimitService = usageLimitServiceModule.createUsageLimitService;
S.usageLimitService = S.createUsageLimitService({
  flags,
  // Review: the quiet bound and the shared registered sleep are handed in HERE, so lib/usage-limit/**
  // requires nothing db-adjacent (lib/blocking-dialog.js reaches db.js; lib/agent-cli-update-wait.js
  // reaches lib/env-flags.js) and a unit test can pass both values as fakes.
  dialogQuietMs: require('../../lib/blocking-dialog').DIALOG_QUIET_MS,
  delay: (ms) => defaultSleep(ms),
  machineId: () => S._instanceIdentityAccess.getCachedInstanceId()
    || (S._instanceIdentityAccess.getInstanceIdentity({ required: false }) || {}).instanceId || '',
  getSession: (id) => S.getSession(id),
  providerOf: (session) => (session
    ? (session._providerId || completeRestore._providerIdFromCmd(session.cmd || '') || null)
    : null),
  // The resumer re-reads the screen before every step and needs BOTH halves the
  // adapter's `readUi` reads — the mirror TEXT (the same source the wait-state claim hands to
  // `onScreenQuiet`, `getHeadless._getHeadlessViewportText`) and the composer ROWS
  // (`getHeadless._getHeadlessRows`, the same bounded ~900 ms read the claim makes). The build pass
  // served `rows: null`, so a real composer read as an unreadable one and the main Claude flow
  // (menu → Esc → composer → submit `continue`) stopped after Esc. `buildReadScreen` owns the read and
  // its failure collapses (rows stay `null`, text stays `''`) — see lib/usage-limit/service.js.
  readScreen: usageLimitServiceModule.buildReadScreen({ getHeadless }),
  // The ONLY bytes this feature may write are the two keys `KEY_BYTES` maps, through the same
  // guarded PTY writer the provider-login code path uses (lib/program/lane-key.js#bytesForKey). The
  // source is not 'input', so the write is CTM-generated and cannot move the owner-recency clocks. Never
  // a digit — the resumer's own plan has no numbered row.
  writeKey: (id, key) => {
    const session = S.getSession(id);
    const bytes = bytesForKey(key);
    if (!session || !bytes) return;
    recordLifecycle._writeLifecyclePty(session, bytes, 'usage-limit-resume');
  },
  // The resume TEXT rides the same guarded submit the park / one-off ladders use
  // (lib/program/park-wiring.js#buildProgramParkDeps). Resolved per call: the API cluster is built after
  // this block.
  submitPrompt: (id, text) => {
    const api = S.remoteSessionsApi;
    if (!api || typeof api._sendRemoteTerminalSubmission !== 'function') return Promise.resolve();
    return api._sendRemoteTerminalSubmission({ ctmAuth: {} }, id, text, { source: 'usage-limit-resume', action: 'submit-prompt' });
  },
  // A session the owner touched this recently is left alone. `S.ownerHold.get` is null when the hold
  // flag is off, which reads as "no hold" — the previous behaviour.
  ownerHoldOf: (id) => {
    const hold = S.ownerHold && typeof S.ownerHold.get === 'function' ? S.ownerHold.get(id) : null;
    return hold ? Number(hold.at) : null;
  },
  // The repaint window after an Esc is a plain wait on the shared registered sleep (no new timer).
  waitRepaint: (_id, ms) => defaultSleep(Math.max(0, Number(ms) || 0)),
  // Program coordinators first, then lanes, then workers, then other sessions. Two of the four are
  // knowable IN MEMORY, with no sync DB read on the serving thread: the WORKER class
  // (lib/session-class.js#isWorkerSession via `agentRole`) and the LANE class (the lane-spawn marker
  // lib/lead-session-policy.js#isProgramLaneSpawn, the same one lib/turn-route-ledger.js#sessionRoleOf
  // reads). An EM/`coordinator` has NO in-memory marker — its `program_members.role` lives in the DB,
  // which the serving thread must not read — so it keeps arrival order in the `other` rank.
  kindOf: (id) => {
    const session = S.getSession(id);
    if (!session) return 'other';
    if (session.agentRole === 'worker') return 'worker';
    try {
      if (String(id || '') && require('../../lib/lead-session-policy').isProgramLaneSpawn(String(id))) return 'lane';
    } catch {
      // REPORT-worthy by omission: an unreadable lane marker reads as "not a lane" — the alternative is
      // inventing a rank the resume order would then act on.
    }
    return 'other';
  },
  // The ledgered execFile-shaped launcher, exactly as lib/coding-agent-auth.js takes it (never a raw
  // child_process).
  runCommand: require('../../lib/process-launch').execFile,
  env: process.env,
  // Every REPORT disposition inside the service routes here (the server's own error sink).
  report: (context, error, meta) => S.errorSink.report(context, error, meta),
  // The durable transition sink. Every `opened`/`member`/`stale`/`cleared` episode
  // transition writes ONE `session_diagnostics` row through the SAME writer every wait verdict uses
  // (server/parts/01-ws-outbound.js#recordSessionDiagnostic → telemetry.db). Its `session_id` column has
  // no FOREIGN KEY, so a `stale`/`cleared` row whose episode names no member uses the literal sentinel
  // `usage-limit` (lib/usage-limit/service.js#TRANSITION_FALLBACK_SESSION). Absent (a unit test) writes
  // nothing and never throws; a throwing sink is REPORTed, never propagated.
  recordDiagnostic: (sessionId, event, details) => wsOutbound.recordSessionDiagnostic(sessionId, event, details),
  // An account display label is one row of the EXISTING settings table (never a new table) —
  // see `usageLimitGetSetting`/`usageLimitSetSetting` above for the snapshot-read and the
  // owner-routed write the two share with the receipt.
  getSetting: usageLimitGetSetting,
  setSetting: usageLimitSetSetting,
});
// The HTTP surface (lib/api/usage-limit.js): configure the server's own wire helpers, then register —
// the 'require + configure + register' shape every lib/api/*.js module in this file uses. (`configure`
// returns undefined by design — it is not a chainable builder — so the two calls stay separate
// statements.) The service is ALSO handed to the ingress cluster through its own seam: init/14's
// `configure()` REPLACES that module's `_deps` wholesale, so a `_deps.usageLimitService` set here
// would not survive it.
const usageLimitApi = require('../../lib/api/usage-limit');
usageLimitApi.configure({
  usageLimitService: S.usageLimitService,
  sendJsonResponse: handleMemda.sendJsonResponse,
  readJsonRequestBody: handleMemda.readJsonRequestBody,
});
usageLimitApi.register();
require('../../lib/api/ingress').setUsageLimitService(S.usageLimitService);
// The ONE owner question per usage-limit episode. The subscriber is handed to the
// service's own `onEpisodeChange` seam here — the service fires `opened` / `member` / `cleared`, and the
// module opens (once, deduped by a durable settings receipt) and closes (note `cleared: <signal>`) the
// question. The owner-question surface is read LAZILY at event time, because lib/api/programs' routes
// are configured AFTER this block.
S.usageLimitOwner = require('../../lib/program/usage-limit-owner').createUsageLimitOwner({
  service: S.usageLimitService,
  ownerQuestions: () => require('../../lib/api/programs').ownerQuestions,
  getSetting: usageLimitGetSetting,
  setSetting: usageLimitSetSetting,
});
S.usageLimitService.onEpisodeChange(S.usageLimitOwner.onEpisodeChange);
// The conversation-history
// feed, served by CTM itself (task-manager.db owns the items) — no Memda hop.
S.conversationSyncApi = require('../../lib/api/conversation-sync-routes');
// Landing queue routes: the only launcher of bin/land.js in this process (lib/landing/* is
// synchronous and never required here).
S.landingApi = require('../../lib/api/landing');
// The box-side agent-bundle ingress —
// routes in lib/api/agent-bundles.js, content store + verifier in lib/agent-bundle/store.js.
S.agentBundlesApi = require('../../lib/api/agent-bundles');
S.pluginOpsApi = require('../../lib/api/plugin-ops'); // POST /api/plugins/ops, the fleet owner resolver
// The remote catalog. It is the
// thin seam behind the two session-list projections below and the resume-on-origin branch; the
// lookup, the merge and the wire fields all live in lib/remote-machine-catalog.js.
S.remoteMachineCatalog = require('../../lib/remote-machine-catalog');
// The catalog's peers are wired HERE. Each of them transitively requires the catalog (the
// link's relay hook, the create post-hook, the sync worker's probe hook all call into it), so the
// catalog cannot `require` them without closing a lib/** dependency cycle (lint ceiling: 0). The
// getters keep them lazy, so this changes no load order — the modules load on the catalog's first
// use exactly as they did through the removed requires.
// The catalog's change signal (lib/remote-machine-catalog.js
// `_notifyChanged` — a box session-list change, or a sweep that flipped a machine's health). The
// WS re-broadcast already rides it (`onChange` below); these two additions invalidate the HTTP
// projections that never call `mergeSessionRows`: the materialized STANDUP snapshot (the phone home
// list is built ONLY from /api/sessions/standup, so a box card would otherwise never appear or
// disappear for the phone) and the published recent catalog (whose next build reads a fresh
// `machineTagInputs()`). Recent rows come from the LOCAL DB and their tags depend only on the
// registry, so the recent catalog is rebuilt only when the tag inputs change — never on every
// probe sweep's box session-list refresh (a full read-pool rebuild per sweep).
S._lastRecentMachineTagSignature = null;

S.remoteMachineCatalog.configureProduction({
  link: () => require('../../lib/remote-machine-link'),
  create: () => require('../../lib/remote-machine-create'),
  proxy: () => require('../../lib/remote-machine-proxy'),
  originFacts: () => require('../../lib/resume-origin-facts'),
  db: () => require('../../db-owner-client'),
  // debounced; an unchanged merge is elided by its signature. The getter is called exactly once per
  // _notifyChanged, so marking the standup snapshot and the recent catalog dirty here changes no
  // catalog notify semantics. The returned closure labels its broadcast `remote-catalog` so
  // perf-summary.broadcast.byReason attributes these catalog notifications instead of `unspecified`.
  onChange: () => { wsOutbound._onRemoteMachineCatalogChanged(); return () => heartbeatToken.broadcastSessionList(false, { reason: 'remote-catalog' }); },
  // relay-hijack guard (lib/remote-machine-catalog.js _localSessionLookup): a session this
  // instance holds locally — live or a deferred boot placeholder — is never a box mirror.
  localSession: () => (ctmSessionId) => !!S.getSession(ctmSessionId),
  localSessions: () => () => Array.from(S.sessions.values(), (s) => ({ id: String(s.id || ''), title: String(s.title || '') })),
  // Ingest fence: the HUB's own ownership truth — its instance id and its lineage
  // closure — which no row a box sends can forge. A missing/throwing peer fails OPEN.
  localInstanceId: () => () => S.dbModule.getCurrentHostedInstanceId?.() || '',
  ownerLineage: () => (instanceId) => S.dbModule.isSameOwnerLineage?.(instanceId) === true,
  // THIS machine's own
  // display name, read from the SAME canonical manifest build 13.js's reach identity and the machine
  // pool publish (one builder — never lib/api/reach.js's bare build, which has no HOSTNAME to
  // fall back on). Lib-side this names the anchor's OWN session rows so a mixed list labels every row.
  // Lazy on purpose: the getter runs per merge, so boot order does not matter (03.js runs before 12.js
  // sets `S._ctmStartTime`, and every part is loaded before the first init file, so the require is a
  // module-cache hit — no new load-order edge).
  // Cached 30 s: the merge runs on every broadcast/heartbeat and a manifest build reads the DB, while a
  // rename (machine_self) only needs to show within seconds.
  selfName: (() => {
    let cached = '';
    let at = 0;
    return () => {
      if (at && Date.now() - at < 30_000) return cached;
      try {
        const manifest = refreshSession._buildInstanceManifest(null, Math.floor((Date.now() - S._ctmStartTime) / 1000));
        cached = String((manifest && manifest.executionHost && manifest.executionHost.displayName) || '');
      } catch {
        cached = ''; // expected: a failed canonical build leaves the local rows unnamed, never a failed list
      }
      // self-name-fix: a build before lib/machine-self.js has read the stored name is not cached, so the
      // next call (after the boot load) shows the real name instead of holding '' for 30 s.
      if (!require('../../lib/machine-self').isLoaded()) return cached;
      at = Date.now();
      return cached;
    };
  })(),
  // The boot timeline's
  // per-machine witness — the FIRST non-provisional list this process recorded for a box, with the
  // trigger that delivered it. It reads `S.bootReach` LAZILY (this file loads before init/12.js
  // creates it, and the callback only ever fires long after boot), so no load-order edge is added.
  onFirstList: () => (id, rows, trigger) => { if (S.bootReach) S.bootReach.mark('catalog:' + id, `rows=${rows} trigger=${trigger}`); }, // a getter, like every peer
  // The last-good store's path.
  // `getDataDir()` is the SAME canonical resolver config.json and the DBs already use (the rows
  // are no more private than the config file in the same dir), read through its own symbol — never a
  // new env read. Lazy, so boot order does not matter.
  lastGoodPath: () => path.join(require('../../lib/data-dir').getDataDir(), S.remoteMachineCatalog.LAST_GOOD_FILE),
});
// Load the persisted last-good lists ONCE at boot so a hub restart shows each
// box's sessions (parked) from the first sessions frame. ASYNC and never awaited: the read must not
// hold the boot sequence, and the store is best-effort (a missing or stale file is simply empty).
S.remoteMachineCatalog.loadLastGood().catch(() => { /* expected: loadLastGood never rejects */ });
// The local
// saved-tab OWNER HINTS. `ui_tab_order` is the browser's saved intent (ids only); this remembers
// which MACHINE each saved id resolved to, in ONE local settings key, so a hub restart can rebuild
// the mirror rows the user still has open without polling the whole roster (an unconfigured
// population admits zero ambient targets, so the sweep will never do it). A hint is INTENT, never
// ownership: every restore re-reads the current registry row and requires a current probe. All
// requires/composition live here — the module itself is pure DI.
S._remoteTabOwnerIsReachRow = (instanceId) => {
  try {
    // A machine reached over a live reach link is probed over that link's own /api/reach/hello,
    // never by dialling the box's manifest directly.
    return !!require('../../lib/reach-links').getLinkStore().live(String(instanceId || ''));
  } catch {
    return false; // expected: no reach link store ⇒ this is a direct row
  }
};
S._remoteTabOwnerStillIntended = (instanceId) => {
  // The CURRENT live demand, re-read at PROBE-DISPATCH time: a revocation or a
  // same-id target switch that lands before the dial must fence it. A refused read is NOT demand.
  const interests = S.remoteTabInterests;
  if (!interests || typeof interests.plan !== 'function') return false;
  const demand = interests.plan();
  return !!(demand && demand.ok === true && demand.owners.includes(instanceId));
};
S._probeRemoteTabOwner = async (row) => {
  const instanceId = String((row && row.instanceId) || '').trim();
  if (!instanceId) return { ok: false, code: 'machine_unknown' };
  if (S._remoteTabOwnerIsReachRow(instanceId)) {
    // The reach leg's ONE probe. Scoped to this EXACT id and re-checked against the CURRENT saved
    // intent, so a revocation that lands mid-probe stops the dial; the reach path early-returns
    // before the bulk/control legs.
    let result = null;
    try {
      result = await S.machineRegistry.probeMachinesOnce({}, {
        db: S.dbModule,
        // The SAME per-target credential builder every other sweep uses: on a reach leg that is the
        // link's own grant (buildPeerControlHeaders), never a peer secret the box would 403.
        peerHeadersFor: (id) => require('../../lib/remote-machine-create').buildPeerControlHeaders(process.env, { instanceId: id }) || {},
        ambientTargetIds: () => [instanceId],
        isAdmittedTarget: (candidate) => candidate === instanceId && S._remoteTabOwnerStillIntended(instanceId),
        // A STRING, not a getter: the sweep reads this once, and a function would be written through
        // the roster owner-mutation as a value (wrong type).
        selfInstanceId: S.dbModule.getCurrentHostedInstanceId?.() || '',
      });
    } catch (error) {
      // REPORT the machine's own error CODE (a fixed identifier, never a message/URL) so a refused
      // seam NAMES ITSELF in the hub log instead of being silenced into a vague refusal; the caller
      // still sees a failed probe, never a throw.
      wsOutbound.recordSessionDiagnostic('', 'remote-tab-hints-reach-threw', {
        code: String((error && error.code) || 'unknown').slice(0, 40),
      });
      return { ok: false, code: 'machine_unreachable' }; // a sweep fault is a failed probe, never a throw
    }
    // The sweep's public result rows are `{instanceId, url, ok, error?}` — never `{machine, probe}`.
    const hit = Array.isArray(result && result.results)
      ? result.results.find((entry) => entry && entry.instanceId === instanceId) : null;
    if (!hit) return { ok: false, code: 'machine_unprobed' };
    return hit.ok === true ? { ok: true } : { ok: false, code: 'machine_unreachable' };
  }
  // A DIRECT registered row probes the way it was registered: the manifest read IS the identity pin
  // (that method only manifests + pins/upserts + records the probe — no roster, no settings, no
  // skills, no fleet sweep), so a box the hub has never met cannot be demanded at all.
  const headers = require('../../lib/remote-machine-create').buildPeerControlHeaders(process.env, { instanceId });
  if (!headers) return { ok: false, code: 'peer_credential_missing' };
  let registered = null;
  try {
    registered = await S.machineRegistry.registerMachine(
      { url: row.url, displayName: row.displayName, memdaUrl: row.memdaUrl },
      { db: S.dbModule, peerHeaders: headers },
    );
  } catch (error) {
    // Same rule as the reach leg: report the exact CODE of a refused seam (a main-thread statement
    // guard, a serialization fault) and hand the caller a failed probe — never a raw-DB fallback and
    // never a silent success.
    wsOutbound.recordSessionDiagnostic('', 'remote-tab-hints-probe-threw', {
      code: String((error && error.code) || 'unknown').slice(0, 40),
    });
    return { ok: false, code: 'machine_probe_failed' };
  }
  return registered && registered.ok ? { ok: true } : { ok: false, code: (registered && registered.code) || 'machine_unreachable' };
};
S._remoteTabInterestsModule = require('../../lib/remote-tab-interests');
// The ONE owner-lookup order (module-provided, so its contract test exercises this exact seam): the
// RAW current-create entry first, then the catalog getter. The catalog hides a mapping whose machine
// is disabled, and an id whose CURRENT create owner is disabled must not fall back to a stale hint;
// the raw entry is intent only — the factory validates it against the current registry.
S.remoteTabInterests = S._remoteTabInterestsModule.createRemoteTabInterests({
  // READS go through the EXISTING PUBLISHED snapshot — the same in-memory `getSetting` adapter wired
  // by init/09 (`setControlSnapshotReader`) and lib/api/backup-retention. NEVER `dbModule.getSetting`
  // here: that is raw SQLite on the serving thread, which the main-thread statement guard refuses
  // (CTM_MAIN_THREAD_WRITE_FORBIDDEN) — exactly how a ui_tab_order PUT came back 202
  // remote_tab_hints_malformed. The snapshot is refreshed at boot, on a slow reconcile, AND on every
  // owner-mutation commit, including this module's own write below.
  readSavedTabOrder: () => S._controlSnapshot.getSetting('ui_tab_order', []),
  readOwnerHints: () => S._controlSnapshot.getSetting('ui_remote_tab_owners', null),
  // The WRITE stays the awaited owner-routed setter; its commit is what refreshes the snapshot above.
  writeOwnerHints: (payload) => S.dbModule.setSetting('ui_remote_tab_owners', payload),
  getMirrorSessionMachine: S._remoteTabInterestsModule.createMirrorSessionLookup({
    getLocalMirrorSession: (id) => require('../../lib/remote-machine-create').getLocalMirrorSession(id),
    getCatalogMirrorSession: (id) => S.remoteMachineCatalog.getMirrorSessionMachine(id),
  }),
  getLocalSession: (id) => S.getSession(id),
  findMachine: (instanceId) => S.remoteMachineCatalog.findMachine(instanceId),
  fetchCatalog: (instanceId) => S.remoteMachineCatalog.fetchCatalog(instanceId),
  // "Is there a CURRENT persisted ACCEPTED reach grant naming this machine?" — the reach-links PUBLIC
  // list (grantorInstanceId, live or not; a forgotten/revoked grant is absent from it). This may only
  // PRESERVE a hint this module already holds and produce the named offline state: it never discovers
  // an owner, never admits a target and never widens a dial scope.
  hasKnownReachGrant: (instanceId) => {
    try {
      const links = require('../../lib/reach-links').getLinkStore().list() || [];
      return links.some((link) => link && link.grantorInstanceId === instanceId);
    } catch {
      return false; // expected: no reach-link store ⇒ no stored grant
    }
  },
  probeOwner: (row) => S._probeRemoteTabOwner(row),
  // The EXISTING purpose vocabulary, unchanged: a saved tab the user still has open is bridge
  // intent, so it holds the machine's control link alive exactly like an in-flight box→hub op. The
  // release closure is this module's own — it never closes a shared link and never releases a
  // hold it did not take.
  acquireLinkPurpose: (row) => {
    const linkModule = require('../../lib/remote-machine-link');
    const link = linkModule.openLink(row);
    if (!link) return null;
    const release = linkModule.holdPurpose(link, 'bridge');
    return release ? { release } : null;
  },
  releaseLinkPurpose: (release) => require('../../lib/remote-machine-link').releaseLinkPurpose(release),
  // Is the hold this module took on `owner` still LIVE? A map entry is not evidence — an
  // external link close leaves the closure behind. Root checks only: the CURRENT control link for the
  // owner (identity — a reconnect makes a NEW link object), not closed, and `bridge` still held.
  isLinkPurposeLive: (release, owner) => {
    const linkModule = require('../../lib/remote-machine-link');
    const link = release && release.link;
    if (!link || link.closed) return false;
    if (linkModule.linkFor(owner) !== link) return false;
    return linkModule.heldPurposes(link).includes('bridge');
  },
  // MONOTONIC, never the wall clock: the 15 s demand backoff must not jump when the host clock does.
  now: () => require('node:perf_hooks').performance.now(),
  report: (stage, code) => {
    // A FIXED stage name, plus at most a machine error CODE (`CTM_…` identifier). Never an error
    // message, a URL or a token: scrubbing text is not privacy (a mangled URL is still identifiable),
    // so nothing but the module's own literals and a strict code shape pass.
    const safe = typeof stage === 'string' && /^[a-z0-9-]{1,40}$/.test(stage) ? stage : 'unknown';
    const detail = typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) ? { code } : {};
    wsOutbound.recordSessionDiagnostic('', `remote-tab-hints-${safe}`, detail);
  },
});
{ const __split_t = require('../../lib/api/conditional-json'); S.sendConditionalJson = __split_t.sendConditionalJson; } { const __split_t = require('../../lib/instance-manifest-runtime'); S._manifestEtagBody = __split_t.manifestEtagBody; } // ETag/304 for the identity reads
S.wsRouter = require('../../lib/ws-router');
{ const __split_t = require('../../lib/ws-causal-context'); S.runWsMessageWithTrace = __split_t.runWsMessageWithTrace; }
{ const __split_t = require('../../lib/runtime-causal-boundary'); S.recordRuntimeTransition = __split_t.recordRuntimeTransition; }
S.wsMiscApi = require('../../lib/ws/misc'); S.wsLifecycleApi = require('../../lib/ws/lifecycle');
S.wsGeometryClaimApi = require('../../lib/ws/geometry-claim'); // 'terminal-geometry-claim-v2'
S.wsStateSyncApi = require('../../lib/ws/state-sync'); // ack/nack/frame-receipt/keyframe-req/snapshot
S.wsInputApi = require('../../lib/ws/input'); // input/interrupt-session/submit-prompt/resume-prompt-*/attach-image*/image-deliver-now
S.wsTerminalAttachApi = require('../../lib/ws/terminal-attach'); // attach/activation/reconnect/resize cluster
{ const __split_t = require('../../lib/terminal-bootstrap'); S.parseTerminalBootstrapRequest = __split_t.parseTerminalBootstrapRequest; S.parseTerminalBootstrapAck = __split_t.parseTerminalBootstrapAck; S.parseTerminalBootstrapReady = __split_t.parseTerminalBootstrapReady; S.parseTerminalBootstrapFlushComplete = __split_t.parseTerminalBootstrapFlushComplete; S.composeTerminalBootstrapResult = __split_t.composeTerminalBootstrapResult; S.truncateBootstrapAnsi = __split_t.truncateBootstrapAnsi; }
S.wsMemdaControlApi = require('../../lib/ws/memda-control'); // memda-message/history/permission/model-change cluster
S.memdaTurnApi = require('../../lib/memda/turn'); // _handleMemdaMessageWithTranscriptLease
S.sessionGeometryAuthorityHandler = require('../../lib/session-geometry-authority-handler');
{ const __split_t = require('../../lib/terminal-snapshot-options'); S.normalizeSnapshotScrollbackRows = __split_t.normalizeSnapshotScrollbackRows; S.MIRROR_FOREGROUND_ROWS = __split_t.MIRROR_FOREGROUND_ROWS; S.MIRROR_BACKGROUND_ROWS = __split_t.MIRROR_BACKGROUND_ROWS; }
{ const __split_t = require('../../lib/terminal-archive-topup'); S._composeArchiveTopupData = __split_t.composeTopupData; }
{ const __split_t = require('../../lib/session-create/activation-topup'); S._createMirrorStatusReader = __split_t.createMirrorStatusReader; S._createActivationTopupApplier = __split_t.createActivationTopupApplier; } // Factories wired to I/O further down
{ const __split_t = require('../../lib/api/painted-rows'); S.createPaintedRowsReader = __split_t.createPaintedRowsReader; S.servePaintedRows = __split_t.servePaintedRows; } // The painted-rows route
{ const __split_t = require('../../lib/coalesce-sync-frames'); S._coalesceSyncFrames = __split_t.coalesceSyncFrames; }
{ const __split_t = require('../../lib/hydration-alignment'); S._hydrationScrollDataRows = __split_t.scrollDataRows; S._hydrationDecideAlignment = __split_t.decideAlignment; S._computeSeamDrift = __split_t.computeSeamDrift; }
{ const __split_t = require('../../lib/restored-scrollback-hydration-runtime'); S.createRestoredScrollbackHydrationRuntime = __split_t.createRestoredScrollbackHydrationRuntime; }
{ const __split_t = require('../../lib/snapshot-honesty'); S._runTurnCompleteSnapshot = __split_t.noteTurnCompleteSnapshot; S._shouldSkipShallowSnapshotOverwrite = __split_t.shouldSkipShallowOverwrite; }
{ const __split_t = require('../../lib/codex-transcript-pager'); S.looksLikeCodexTranscriptPagerSnapshot = __split_t.looksLikeCodexTranscriptPagerSnapshot; }
{ const __split_t = require('../../lib/restore-terminal-dims'); S.resolveRestoreSpawnGrid = __split_t.resolveRestoreSpawnGrid; S.resolveRestoredHeadlessRequestGrid = __split_t.resolveRestoredHeadlessRequestGrid; S.resolveRestoreSeedEffectiveGrid = __split_t.resolveRestoreSeedEffectiveGrid; }
{ const __split_t = require('../../lib/memda-session-context'); S.resolveMemdaChatContext = __split_t.resolveMemdaChatContext; }
{ const __split_t = require('../../lib/kernel'); S.createSessionDiagnostics = __split_t.createSessionDiagnostics; }
{ const __split_t = require('../../lib/kernel'); S.createSessionDiagnosticBatcher = __split_t.createSessionDiagnosticBatcher; }
{ const __split_t = require('../../lib/turn-abort-key-detect'); S.classifyTurnAbortKey = __split_t.classifyTurnAbortKey; S.shouldRecordTurnAbortKey = __split_t.shouldRecordTurnAbortKey; }
{ const __split_t = require('../../lib/worker-turn-counter'); S.WorkerTurnCounter = __split_t.WorkerTurnCounter; }
{ const __split_t = require('../../lib/worker-terminal-output'); S.formatWorkerTerminalOutput = __split_t.formatWorkerTerminalOutput; }
{ const __split_t = require('../../lib/write-coalescer'); S.createWriteCoalescer = __split_t.createWriteCoalescer; }
{ const __split_t = require('../../lib/create/resolve-launch-params'); S.resolveCreateLaunchParams = __split_t.resolveCreateLaunchParams; }
S.hiddenWorkerReconcile = require('../../lib/session-create/hidden-worker-reconcile'); // Boot retire of hidden workers' startup tasks
S.sessionCreateService = require('../../lib/session-create/service');
S.sessionCreateIdentity = require('../../lib/session-create/identity');
S.sessionCreateProvider = require('../../lib/session-create/provider-process');
S.sessionCreateTranscript = require('../../lib/session-create/transcript');
// The pre-PTY create
// dispatcher (Memda, then the DeepSeek Harness ACP session), its ACP child runtime, and the Memda
// boot-turn sweep (moved out of server.js so this file keeps its line ceiling).
S.sessionCreateStructured = require('../../lib/session-create/structured-session');
{ const __split_t = require('../../lib/acp/dsh-session-runtime'); S.createDshSessionRuntime = __split_t.createDshSessionRuntime; }
{ const __split_t = require('../../lib/acp/dsh-prompt-lane'); S.createDshPromptLane = __split_t.createDshPromptLane; } { const __split_t = require('../../lib/session-transport'); S.isAcpSession = __split_t.isAcpSession; } { const __split_t = require('../../lib/acp/dsh-context-truth'); S.createDshContextTruth = __split_t.createDshContextTruth; }
{ const __split_t = require('../../lib/structured-session-boot-sweep'); S.createStructuredSessionBootSweep = __split_t.createStructuredSessionBootSweep; } S.dshSession = require('../../lib/session-create/dsh-session'); { const __split_t = S.dshSession; S.restoreDshSession = __split_t.restoreDshSession; S.markDshRestartable = __split_t.markDshRestartable; S.dshTranscriptPathFor = __split_t.dshTranscriptPathFor; S.observeDshCompletedTurn = __split_t.observeDshCompletedTurn; }
{ const __split_t = require('../../lib/wheel-rtt-sampler'); S.createWheelRttSampler = __split_t.createWheelRttSampler; }
// Report-only, see
// lib/wheel-rtt-sampler.js. onInput at _writeLifecyclePty; onOutput at every raw PTY arrival seam.
S._wheelRttSampler = S.createWheelRttSampler({
  now: Date.now,
  record: (id, name, details) => wsOutbound.recordSessionDiagnostic(id, name, details),
});
{ const __split_t = require('../../lib/worktree-active-sync'); S.activeSessionQuiescence = __split_t.activeSessionQuiescence; S.activeSyncWorktreePolicy = __split_t.activeSyncWorktreePolicy; S.normalizeWorktreeLiveStatus = __split_t.normalizeLiveStatus; }
{ const __split_t = require('../../lib/ctm-session-context-api'); S.handleCtmSessionContextApi = __split_t.handleCtmSessionContextApi; }
{ const __split_t = require('../../lib/auth-context'); S.cloneAuthContextForWsTicket = __split_t.cloneAuthContextForWsTicket; S.publicAuthContext = __split_t.publicAuthContext; S.revalidateResolvedEnvAuth = __split_t.revalidateResolvedEnvAuth; S.resolveAuthContext = __split_t.resolveAuthContext; S.shouldForceRemoteForTest = __split_t.shouldForceRemoteForTest; }
S.wsDeviceCredentialProof = require('../../lib/ws-device-credential-proof');
S.sessionEmpty = require('../../lib/session-empty');
{ const __split_t = require('../../lib/session-empty-file-selection'); S.selectSafelyEmptyFiles = __split_t.selectSafelyEmptyFiles; }
S.mobileAuthStore = require('../../lib/mobile-auth-store');
S.mobileAuthStore.setErrorSink(S.errorSink);
{ const __split_t = require('../../lib/mobile-auth-api'); S.handleMobileAuthApi = __split_t.handleMobileAuthApi; S.isMobileAuthPublicEndpoint = __split_t.isMobileAuthPublicEndpoint; S.requestIsHttpsForMobileAuth = __split_t.requestIsHttps; S.readMobileJsonBody = __split_t.readJsonBody; S.tokenCookie = __split_t.tokenCookie; }
S.mobilePushStore = require('../../lib/mobile-push-store');
{ const __split_t = require('../../lib/mobile-push-api'); S.handleMobilePushApi = __split_t.handleMobilePushApi; }
{ const __split_t = require('../../lib/mobile-notification-dispatcher'); S.createMobileNotificationDispatcher = __split_t.createMobileNotificationDispatcher; }
{ const __split_t = require('../../lib/phone-access-health'); S.buildPhoneAccessHealth = __split_t.buildPhoneAccessHealth; S.TUNNEL_HOST_HEADER_NOTE = __split_t.TUNNEL_HOST_HEADER_NOTE; }
{ const __split_t = require('../../lib/canonical-origin'); S.buildCanonicalOriginStatus = __split_t.buildCanonicalOriginStatus; }
S.remoteRelayStore = require('../../lib/remote-relay-store');
S.connectionHealth = require('../../lib/connection-health');
S.remoteRelayProtocol = require('../../lib/remote-relay-protocol');
{ const __split_t = require('../../lib/remote-command-runtime'); S.createRemoteCommandRuntime = __split_t.createRemoteCommandRuntime; }
{ const __split_t = require('../../lib/remote-submission-status'); S.createRemoteSubmissionStatusWriter = __split_t.createRemoteSubmissionStatusWriter; } S.rootDeliveryRuntime = require('../../lib/root-delivery-runtime');
{ const __split_t = require('../../lib/root-prompt-flow'); S.createRootPromptFlow = __split_t.createRootPromptFlow; }
S.remoteSubmissionObserver = require('../../lib/remote-submission-observer');
{ const __split_t = require('../../lib/remote-submission-durability'); S.createRemoteSubmissionDurability = __split_t.createRemoteSubmissionDurability; }
S.promptSubmissionContract = require('../../lib/prompt-submission-contract');
S.remoteTerminalTarget = require('../../lib/remote-terminal-target');
{ const __split_t = require('../../lib/root-terminal-input-gateway'); S.createRootTerminalInputGateway = __split_t.createRootTerminalInputGateway; }
S.rootTerminalInputGateway = S.createRootTerminalInputGateway({ decideRawTerminalInput: S.decideRawTerminalInput, isSecondaryViewer: imageDelivery._isSecondaryViewer, sessionOwnerDecision: apiInstance._sessionOwnerDecision, emitOwnerMismatchDiagnostic: apiInstance._emitOwnerMismatchDiagnostic, isLiveTerminalSession: remoteTerminal._isLiveTerminalSession, isSubscribed: pdbOwner.isSubscribed, getSession: sessionId => S.sessions.get(sessionId), remoteTerminalTarget: S.remoteTerminalTarget, handleInput: imageDelivery.handleInput });
S.submissionAck = require('../../lib/submission-ack');

{ const __split_t = require('../../lib/transport-security'); S.applySecurityHeaders = __split_t.applySecurityHeaders; S.authorizeRequestOrigin = __split_t.authorizeRequestOrigin; S.classifyTunnelRequest = __split_t.classifyTunnelRequest; S.getBindHostCandidates = __split_t.getBindHostCandidates; S.isLoopbackRequest = __split_t.isLoopbackRequest; S.isLocalOrTailnetRequest = __split_t.isLocalOrTailnetRequest; S.loadTlsOptions = __split_t.loadTlsOptions; S.parseAllowedOrigins = __split_t.parseAllowedOrigins; S.primaryProcessIpLockoutExemptions = __split_t.primaryProcessIpLockoutExemptions; S.requestClientIp = __split_t.requestClientIp; S.requestOrigin = __split_t.requestOrigin; S.rejectInvalidOriginRequest = __split_t.rejectInvalidOriginRequest; S.rejectInvalidOriginUpgrade = __split_t.rejectInvalidOriginUpgrade; S.ingressPolicy = __split_t.ingressPolicy; }
S._phoneAccessHealthRuntime = require('../../lib/phone-access-health-runtime').createPhoneAccessHealthRuntime({
  getDb: () => S.dbModule.getDb(),
  publicAuthContext: S.publicAuthContext,
  remoteStatus: runtimeDev._remoteRelayStatusPayload,
  connectionHealth: stateSync._connectionHealthForPairing,
  readCredentials: (deviceId) => runCtm._readMobileAuthStore('listCredentialsForDevice', deviceId),
  pushStore: S.mobilePushStore,
  requestOrigin: S.requestOrigin,
  buildHealth: S.buildPhoneAccessHealth,
  now: Date.now,
});
{ const __split_t = require('../../lib/cloudflare-access'); S.createCloudflareAccessVerifier = __split_t.createCloudflareAccessVerifier; }
{ const __split_t = require('../../lib/cloudflare-setup'); S.applyCloudflareFallbackSetup = __split_t.applyCloudflareFallbackSetup; S.detectCloudflaredSetup = __split_t.detectCloudflaredSetup; S.checkCloudflareTunnelSignin = __split_t.checkCloudflareTunnelSignin; S.detectCloudflareTunnelSetup = __split_t.detectCloudflareTunnelSetup; S.probeCloudflarePublicAccess = __split_t.probeCloudflarePublicAccess; }
{ const __split_t = require('../../lib/wan-scan'); S.createWanScan = __split_t.createWanScan; }
{ const __split_t = require('../../lib/tailscale-setup'); S.detectTailscaleSetup = __split_t.detectTailscaleSetup; S.generateTailscaleCert = __split_t.generateTailscaleCert; S.applyTailscaleServe = __split_t.applyTailscaleServe; S.detectTailscalePrivatePath = __split_t.detectTailscalePrivatePath; }
S.platformService = require('../../lib/platform-service');
{ const __split_t = require('../../lib/host-identity'); S.readHostIdentityFile = __split_t.readIdentityFile; }
{ const __split_t = require('../../lib/golive-plan'); S.createGolivePlan = __split_t.createGolivePlan; S.redactGolivePlanSteps = __split_t.redactGolivePlanSteps; }
S.tailscaleCertificateLifecycle = require('../../lib/tailscale-cert-lifecycle');
{ const __split_t = require('../../lib/tailscale-cert-supervisor'); S.createTailscaleCertificateSupervisor = __split_t.createTailscaleCertificateSupervisor; }
{ const __split_t = require('../../lib/microsoft-dev-tunnel-setup'); S.appendManagedTunnelHostEvent = __split_t.appendManagedTunnelHostEvent; S.applyMicrosoftDevTunnelSetup = __split_t.applyMicrosoftDevTunnelSetup; S.checkMicrosoftDevTunnelLoginStatus = __split_t.checkMicrosoftDevTunnelLoginStatus; S.clearMicrosoftDevTunnelTraffic = __split_t.clearMicrosoftDevTunnelTraffic; S.detectMicrosoftDevTunnelSetup = __split_t.detectMicrosoftDevTunnelSetup; S.getMicrosoftDevTunnelProgress = __split_t.getMicrosoftDevTunnelProgress; S.loadManagedTunnelState = __split_t.loadManagedTunnelState; S.logoutMicrosoftDevTunnelUser = __split_t.logoutMicrosoftDevTunnelUser; S.managedTunnelDesiredRunning = __split_t.managedTunnelDesiredRunning; S.probeMicrosoftDevTunnelPublicAccess = __split_t.probeMicrosoftDevTunnelPublicAccess; S.recordMicrosoftDevTunnelTraffic = __split_t.recordMicrosoftDevTunnelTraffic; S.resetMicrosoftDevTunnelPrivateAccess = __split_t.resetMicrosoftDevTunnelPrivateAccess; S.setMicrosoftDevTunnelKeepAwake = __split_t.setMicrosoftDevTunnelKeepAwake; S.startMicrosoftDevTunnelInstall = __split_t.startMicrosoftDevTunnelInstall; S.startMicrosoftDevTunnelLogin = __split_t.startMicrosoftDevTunnelLogin; S.stopMicrosoftDevTunnel = __split_t.stopMicrosoftDevTunnel; S.WATCHDOG_CHECK_INTERVAL_MS = __split_t.WATCHDOG_CHECK_INTERVAL_MS; S.WATCHDOG_WAKE_DRIFT_MS = __split_t.WATCHDOG_WAKE_DRIFT_MS; }
{ const __split_t = require('../../lib/devtunnel-edge-limit'); S.createTunnelRecoveryLogLatch = __split_t.createTunnelRecoveryLogLatch; }
// One egress ledger counting, for every
// HTTP request and WebSocket that arrives through the Dev Tunnel, the bytes CTM wrote
// back and the request count, keyed by UTC hour and route class. Local traffic is never
// counted. Every gate below classifies by
// the FORWARDED HEADERS (classifyTunnelRequest — the observed tunnel request arrives on a
// loopback socket with Host: localhost and x-forwarded-host naming the tunnel, so the Host
// test these gates used never fired), and the arriving Host CLASS is recorded in the
// ledger's per-boot witness so the next real request answers "what did Dev Tunnels send?".
// No gate may test req.headers.host for a tunnel again — bin/tunnel-host-gate-lint.js.
{ const __split_t = require('../../lib/tunnel-egress-ledger'); S.createTunnelEgressLedger = __split_t.createTunnelEgressLedger; }
{ const __split_t = require('../../lib/microsoft-tunnel-worker-client'); S.MicrosoftTunnelWorkerClient = __split_t.MicrosoftTunnelWorkerClient; }
S.microsoftTunnelWorkerClient = new S.MicrosoftTunnelWorkerClient();
{ const __split_t = require('../../lib/setup-network-config'); S.transportEnvValuesFromInput = __split_t.transportEnvValuesFromInput; S.writeEnvTransportConfig = __split_t.writeEnvTransportConfig; S.mergeCloudflareTransportEnv = __split_t.mergeCloudflareTransportEnv; S.mergeAllowedOriginTransportEnv = __split_t.mergeAllowedOriginTransportEnv; }
{ const __split_t = require('../../lib/auth-rules'); S.authorizeByRule = __split_t.authorize; S.getHttpAuthRule = __split_t.getHttpAuthRule; S.getWsAuthRule = __split_t.getWsAuthRule; S.listHttpAuthRules = __split_t.listHttpAuthRules; S.listWsAuthRules = __split_t.listWsAuthRules; }
{ const __split_t = require('../../lib/memda-permission-policy'); S.shouldConsultLearnedApprovalRuleForMemda = __split_t.shouldConsultLearnedApprovalRuleForMemda; }
{ const __split_t = require('../../lib/memda-permission-reply'); S.classifyMemdaPermissionReply = __split_t.classifyMemdaPermissionReply; S.resolveMemdaApprovalLifecycle = __split_t.resolveMemdaApprovalLifecycle; S.resolveMemdaPermissionV2 = __split_t.resolveMemdaPermissionV2; S.reconcileForwardingMemdaPermissions = __split_t.reconcileForwardingMemdaPermissions; }
{ const __split_t = require('../../lib/memda-permission-expiry-push'); S.closeMemdaPermissionsForClosedRun = __split_t.closeMemdaPermissionsForClosedRun; S.isMemdaPermissionTurnLive = __split_t.isMemdaPermissionTurnLive; }
{ const __split_t = require('../../lib/memda-runtime-approval-reconcile'); S.reconcileTerminalMemdaRuntimeApprovalMirrors = __split_t.reconcileTerminalMemdaRuntimeApprovalMirrors; }
{ const __split_t = require('../../lib/permission-resolution-coordinator'); S.PermissionResolutionCoordinator = __split_t.PermissionResolutionCoordinator; }
S.permissionResolutionCoordinator = new S.PermissionResolutionCoordinator({
  db: S.dbModule,
  memdaClient: S.memdaClient,
  recordStage(stage, detail) {
    wsOutbound.recordSessionDiagnostic(detail.sessionId || '', stage, {
      requestId: detail.requestId || '',
      resolutionId: detail.resolutionId || '',
      state: detail.state || '',
      code: detail.code || '',
    });
  },
});
{ const __split_t = require('../../lib/auth-rate-limit'); S.AuthRateLimiter = __split_t.AuthRateLimiter; S.RATE_KIND_CREDIT = __split_t.RATE_KIND_CREDIT; S.rateKindForRule = __split_t.rateKindForRule; S.shouldRecordIpAuthFailure = __split_t.shouldRecordIpAuthFailure; }
{ const __split_t = require('../../lib/memda-ctm-history'); S.applyMemdaToolEvent = __split_t.applyMemdaToolEvent; S.cloneToolCalls = __split_t.cloneToolCalls; S.normalizeMemdaDisplayContent = __split_t.normalizeMemdaDisplayContent; S.projectMemdaBranchMessages = __split_t.projectMemdaBranchMessages; S.projectMemdaForkSeedMessages = __split_t.projectMemdaForkSeedMessages; S.seedEditedForkPrompt = __split_t.seedEditedForkPrompt; } { const __split_t = require('../../lib/memda-turn-id-stamp'); S.memdaRecordLiveFrameWithoutTurn = __split_t.memdaRecordLiveFrameWithoutTurn; }
{ const __split_t = require('../../lib/memda-conversation-delete'); S.auditConversationSource = __split_t.auditConversationSource; S.materializeConversationSource = __split_t.materializeConversationSource; }
{ const __split_t = require('../../lib/memda-canonical-rollout'); S.canonicalMaterializationMetrics = __split_t.canonicalMaterializationMetrics; S.canonicalPrewarmEnabled = __split_t.canonicalPrewarmEnabled; S.createIdleConversationPrewarmer = __split_t.createIdleConversationPrewarmer; }
S.memdaHistoryRepairMetrics = require('../../lib/memda-history-repair-metrics');
{ const __split_t = require('../../lib/memda-history-repair-policy'); S.HistoryRepairPolicy = __split_t.HistoryRepairPolicy; S.HistoryRepairCooldown = __split_t.HistoryRepairCooldown; S.HistoryRepairBudget = __split_t.HistoryRepairBudget; S.HistoryRepairDeferralLogger = __split_t.HistoryRepairDeferralLogger; }
{ const __split_t = require('../../lib/memda-transcript-mutation'); S.withTranscriptMutation = __split_t.withTranscriptMutation; }
{ const __split_t = require('../../lib/memda-external-actions'); S.auditExternalActionReply = __split_t.auditExternalActionReply; S.buildCurrentTurnExternalActionApprovalsForMessage = __split_t.buildCurrentTurnExternalActionApprovalsForMessage; S.buildExternalActionApprovalsForMessage = __split_t.buildExternalActionApprovalsForMessage; S.extractLatestPendingExternalActions = __split_t.extractLatestPendingExternalActions; }
{ const __split_t = require('../../lib/memda-session-cache'); S.memdaConversationCacheFreshness = __split_t.memdaConversationCacheFreshness; S.memdaConversationCacheIdsForSource = __split_t.memdaConversationCacheIdsForSource; }
{ const __split_t = require('../../lib/setup-provider-config'); S.SETUP_PROVIDER_TYPES = __split_t.SETUP_PROVIDER_TYPES; S.SETUP_PROVIDER_NAMES = __split_t.SETUP_PROVIDER_NAMES; S.SETUP_PROVIDER_ENV_KEYS = __split_t.SETUP_PROVIDER_ENV_KEYS; S.SETUP_LOCAL_PROVIDER_TYPES = __split_t.SETUP_LOCAL_PROVIDER_TYPES; S.sanitizeSetupProviderType = __split_t.sanitizeSetupProviderType; S.isSetupProviderType = __split_t.isSetupProviderType; S.resolveSetupDefaultSelection = __split_t.resolveSetupDefaultSelection; S.setupProviderAuthMethodHasRuntimeAccess = __split_t.setupProviderAuthMethodHasRuntimeAccess; S.setupProviderHasRuntimeAccess = __split_t.setupProviderHasRuntimeAccess; S.setupProviderTypeList = __split_t.setupProviderTypeList; S.collapseSetupProviderInstances = __split_t.collapseSetupProviderInstances; }
{ const __split_t = require('../../lib/models-health-routing-notice'); S.sanitizeModelsHealthRoutingNotice = __split_t.sanitizeModelsHealthRoutingNotice; }
{ const __split_t = require('../../lib/provider-login-broker'); S.ProviderLoginBroker = __split_t.ProviderLoginBroker; }
S.codingAgentAuth = require('../../lib/coding-agent-auth');
{ const __split_t = require('../../lib/background-llm'); S.callBackgroundLlm = __split_t.callBackgroundLlm; S.getBackgroundLlmRouteStats = __split_t.getBackgroundLlmRouteStats; }
S.serverConfig.setErrorSink(S.errorSink);
{ const __split_t = S.serverConfig; S.CONFIG_DIR = __split_t.CONFIG_DIR; S.CONFIG_FILE = __split_t.CONFIG_FILE; S.HOST = __split_t.HOST; S.BIND_POLICY = __split_t.BIND_POLICY; S.HOSTNAME = __split_t.HOSTNAME; S.PORT = __split_t.PORT; S.MEMDA_PORT = __split_t.MEMDA_PORT; S.loadConfig = __split_t.loadConfig; S.ensureMemdaToken = __split_t.ensureMemdaToken; }
S.providerLoginBroker = new S.ProviderLoginBroker({ configDir: S.CONFIG_DIR, createSession: (m) => apiResume.handleCreatePrepared(null, m), getSession: (id) => S.getSession(id), resolveCli: (bin) => handleMemda.resolveAgentCliCommand(bin), writeToLoginTab: (s, d) => recordLifecycle._writeLifecyclePty(s, d, 'provider-login-code'), sessionsRestored: () => S._restoreCompletedAt > 0 }); // Sign-in opens a real terminal tab via the prepared-create entry point; all args are hoisted functions, resolved at call time. The code-return write uses source 'provider-login-code', so it is CTM-generated (never 'input') and cannot move the user-recency clocks. sessionsRestored gates the restart reconcile: a persisted open flow with no session is only "the tab is gone" after the session restore finished (_restoreCompletedAt, hoisted below)
S.bestOfAttempts = S.createBestOfAttemptService({
  statePath: path.join(S.CONFIG_DIR, 'best-of-attempts.json'),
  launchAttempt: handleMemda._launchBestOfAttempt,
  removeAttempt: handleMemda._removeBestOfAttempt,
  inspectAttempt: handleMemda._inspectBestOfAttempt,
});
{ const __split_t = require('../../lib/instance-sync-status'); S.buildInstanceSyncStatus = __split_t.buildInstanceSyncStatus; }
{ const __split_t = require('../../lib/hosted-primary-runtime'); S.buildHostedDeploymentPlan = __split_t.buildHostedDeploymentPlan; S.buildHostedPrimaryReadiness = __split_t.buildHostedPrimaryReadiness; S.buildLocalEdgeStatus = __split_t.buildLocalEdgeStatus; S.buildRemoteSecurityStatus = __split_t.buildRemoteSecurityStatus; S.buildWorkspaceBindingsStatus = __split_t.buildWorkspaceBindingsStatus; }
{ const __split_t = require('../../lib/terminal-remote-ux'); S.buildTerminalRemoteUxStatus = __split_t.buildTerminalRemoteUxStatus; }
{ const __split_t = require('../../lib/deadman-monitor'); S.buildDeadManStatus = __split_t.buildDeadManStatus; }
{ const __split_t = require('../../lib/model-overview-cache'); S.gatewaysFromLivePayload = __split_t.gatewaysFromLivePayload; S.readModelOverviewCache = __split_t.readModelOverviewCache; S.sanitizeOverviewPayload = __split_t.sanitizeOverviewPayload; S.stampOfflineGatewayState = __split_t.stampOfflineGatewayState; S.writeModelOverviewCache = __split_t.writeModelOverviewCache; }
{ const __split_t = require('../../lib/model-overview-brain-fallback'); S.readBrainModelOverview = __split_t.readBrainModelOverview; S.readBrainModelFacts = __split_t.readBrainModelFacts; }
{ const __split_t = require('../../lib/model-facts-id'); S.canonicalModelFactsId = __split_t.canonicalModelFactsId; }
{ const __split_t = require('../../lib/ctx-window-census'); S.tallyCtxWindowCensus = __split_t.tallyCtxWindowCensus; S.formatCtxWindowCensus = __split_t.formatCtxWindowCensus; }
{ const __split_t = require('../../lib/server-listeners'); S.buildCtmListenerConfigs = __split_t.buildCtmListenerConfigs; S.createListenerRetryCoordinator = __split_t.createListenerRetryCoordinator; S.listenerUrl = __split_t.listenerUrl; S.runGuardedBootSequence = __split_t.runGuardedBootSequence; S.clearStaleExitCodeIfServing = __split_t.clearStaleExitCodeIfServing; S.nextBootRepairsRetryDelayMs = __split_t.nextBootRepairsRetryDelayMs; S.createBootListenerWatchdog = __split_t.createBootListenerWatchdog; S.runBoundedCheckpointWithFallback = __split_t.runBoundedCheckpointWithFallback; }
{ const __split_t = require('../../lib/ctm-boot-lifecycle'); S.appendCtmBootLine = __split_t.appendCtmBootLine; S.isPrimaryInstance = __split_t.isPrimaryInstance; }
S._isPrimaryInstance = S.isPrimaryInstance({ configDir: S.CONFIG_DIR }); S._instanceRoleResolution = require('../../lib/instance-role').resolveInstanceRole({ configDir: S.CONFIG_DIR }); S._instanceRole = S._instanceRoleResolution.role; // restore policy: only the primary owns in-flight turns; the role (not isPrimary) decides the CLI sandbox, other isPrimaryInstance() consumers unchanged
{ const __split_t = require('../../lib/host-identity-access'); S.hostIdentityAccessAllowed = __split_t.hostIdentityAccessAllowed; S.missingBinaryChild = __split_t.missingBinaryChild; }
S.sessionTranscriptTrash = require('../../lib/session-transcript-trash');
{ const __split_t = require('../../lib/session-identity-guard'); S.isTrueGhost = __split_t.isTrueGhost; S.loadTrashIndex = __split_t.loadTrashIndex; }
S.SESSION_TRANSCRIPT_TRASH_ROOT = path.join(S.CONFIG_DIR, 'transcript-trash');
{ const __split_t = require('../../lib/instance-tag'); S.resolveInstanceTag = __split_t.resolveInstanceTag; }
{ const __split_t = require('../../lib/agent-hooks-boot-prune'); S.scheduleClaudeHookPruneAtBoot = __split_t.scheduleClaudeHookPruneAtBoot; }
{ const __split_t = require('../../lib/managed-skills-boot'); S.scheduleManagedSkillsRefreshAtBoot = __split_t.scheduleManagedSkillsRefreshAtBoot; }
S.agentBundleGc = require('../../lib/agent-bundle/gc'); // Event-driven store GC (boot + a materializing manifest PUT)
S.agentBundleCodexInstall = require('../../lib/agent-bundle/codex-install'); // Codex install-mode into $HOME/.agents/skills (the manifest PUT seam)
// The deps every Codex install run gets — at the manifest PUT seam and once per boot.
S._codexInstallDeps = () => ({ isPrimary: S.isPrimaryInstance({ configDir: S.CONFIG_DIR }), isMcpConfigured: (agent) => S.isMemdaMcpConfiguredFor(agent, { memdaPort: S.MEMDA_PORT, report: (error) => S.errorSink.report('agent-bundle-codex-install', error) }), report: (error) => S.errorSink.report('agent-bundle-codex-install', error) });
// Bundle drift — the pure
// rules, and the store resolver the reconciler reads "expected" through (the SAME resolver a spawn
// uses, lib/agent-bundle/store.js:502).
S.agentBundleStore = require('../../lib/agent-bundle/store');
{ const __split_t = require('../../lib/agent-bundle/drift'); S.DRIFT_MAX_ATTEMPTS = __split_t.DRIFT_MAX_ATTEMPTS; S.treeHashFromArgv = __split_t.treeHashFromArgv; S.treeHex = __split_t.treeHex; S.computeDrift = __split_t.computeDrift; S.evaluateDriftRelaunch = __split_t.evaluateDriftRelaunch; }
// The SPAWN-side
// bundle pair — the resolver and the argv/env transform createProviderSession applies. The attach
// route spawns outside createProviderSession, so it applies the same pair at its own spawn site.
{ const __split_t = require('../../lib/agent-bundle/spawn'); S.applyAgentBundleToSpawn = __split_t.applyAgentBundleToSpawn; S.resolveSpawnBundleForSession = __split_t.resolveSpawnBundleForSession; }
{ const __split_t = require('../../lib/memda-default-model'); S.resolveMemdaDefaultModelSelection = __split_t.resolveMemdaDefaultModelSelection; }
{ const __split_t = require('../../lib/memda-session-model-catalog'); S.canonicalMemdaSessionModelId = __split_t.canonicalModelId; }
{ const __split_t = require('@memda/shared/reasoning-control'); S.resolveReasoningControl = __split_t.resolveReasoningControl; S.validateReasoningEffort = __split_t.validateReasoningEffort; S.resolveCodingReasoningEffort = __split_t.resolveCodingReasoningEffort; }
{ const __split_t = require('../../lib/memda-turn-presentation'); S.createWaitingForModelEvent = __split_t.createWaitingForModelEvent; S.createRoutingTurnStateEvent = __split_t.createRoutingTurnStateEvent; }
{ const __split_t = require('../../lib/memda-history-public-payload'); S.publicHistoryMessage = __split_t.publicHistoryMessage; }
{ const __split_t = require('../../lib/memda-supervisor'); S.createMemdaSupervisor = __split_t.createMemdaSupervisor; }
{ const __split_t = require('../../lib/memda-repair'); S.createMemdaRepairManager = __split_t.createMemdaRepairManager; }
S.oauthProxySupervisor = require('../../lib/oauth-proxy-supervisor');
S.delegateWorker = require('../../lib/session-create/delegate-worker');
{ const __split_t = require('../../lib/session-class'); S._killSessionProcess = __split_t.killSessionProcess; } // The one kill authority (reason registry + class check)
// The attach spawn
// below builds its argv outside createProviderSession, so it replays the session's stored Claude
// lead-model pin through the same pure helper -- and the stored session lead effort through applyLaunchEffortOverride --
// on THIS spawn's argv only, never on session.args or the startup task row.
// The attach auto-restart is now a RESTORE (`_isRestore: true`): it no longer carries the
// pin itself, and provider-process replays pin + effort for it exactly like response.js:1180-1181.
{ const __split_t = require('../../lib/launch-model-override'); S.applyLaunchModelPin = __split_t.applyLaunchModelPin; S.applyLaunchEffortOverride = __split_t.applyLaunchEffortOverride; }
{ const __split_t = require('../../lib/session-create/worker-observability'); S.createWorkerEventPublisher = __split_t.createWorkerEventPublisher; S.stampRestoredWorkerMarkers = __split_t.stampRestoredWorkerMarkers; S.stampWorkerMarkersForId = __split_t.stampWorkerMarkersForId; S.copyWorkerMarkers = __split_t.copyWorkerMarkers; S.loadWorkerColdMarkers = __split_t.loadWorkerColdMarkers; }
S.MEMDA_CHAT_READY_RETRY_DELAYS_MS = S.parseMemdaReadyRetryDelays(process.env.MEMDA_CHAT_READY_RETRY_DELAYS_MS);
S.sessionDiagnostics = S.createSessionDiagnostics({ limit: 120 });
// Bounded, deduped reconnect diagnostics for the critical allowlist.
S._reconnectDiagLogger = require('../../lib/kernel').createReconnectDiagLogger();
// Bounded, deduped main-loop diagnostics for event-loop blocks and client stalls.
{ const __split_t = require('../../lib/kernel'); S.createDeadlineRegistry = __split_t.createDeadlineRegistry; S.createMainloopDiagLogger = __split_t.createMainloopDiagLogger; S.routeLoafBurstToMainloopDiag = __split_t.routeLoafBurstToMainloopDiag; S.routeKeyboardIncidentToMainloopDiag = __split_t.routeKeyboardIncidentToMainloopDiag; S.routeWakeFirstTickToMainloopDiag = __split_t.routeWakeFirstTickToMainloopDiag; }
S._mainloopDiagLogger = S.createMainloopDiagLogger();
// The HUB
// GRANT DECISION QUEUE — built here (a non-capped boot file) and published
// through lib/grant-decision-queue.js's own `setActiveQueue` holder, which the two hub-LOCAL route rows
// read. It is NOT injected through `lib/api/programs`'s `configure()`: that seam is rebuilt by a LATER
// server/init file (init/14.js), so a `_deps` field written here would be dropped.
//
// The queue is a SECOND durable decision outbox (its own file, `<dataDir>/grant-decision-outbox.json`,
// 0600) plus the delivery machine: the owner's click is stored on the hub BEFORE the hub answers 202
// then delivered once over the same peer-signed forward the owner-ask decider uses, with the
// owner-assert the click captured — one per leg. Default-ON: no flag.
S.grantDecisionOutbox = require('../../lib/owner-ask-decision-outbox').createGrantDecisionOutboxForServer(S, { writeFileAtomic: require('@memda/shared/platform/fs-replace.js').writeFileAtomic });
S.grantDecisionQueue = require('../../lib/grant-decision-queue').setActiveQueue(require('../../lib/grant-decision-queue').createGrantDecisionQueue({
  outbox: S.grantDecisionOutbox,
  // The owner gate and the binding-assert binder are INJECTED (lib/grant-decision-queue.js requires
  // neither — not even lazily — so its load graph stays a leaf and the reach ratchet stays honest). They
  // are the SAME functions the box re-derives: `card:<gid>` on the card leg, `<verb>:<gid>` on the decide
  // leg. An unwired queue refuses (403 / 503), never opens.
  ownerAuthOf: require('../../lib/program/owner-auth').ownerAuthOf,
  ownerAssertValueFor: require('../../lib/program/owner-auth').ownerAssertValueFor,
  ownerAssertHeader: require('../../lib/program/owner-auth').OWNER_ASSERT_HEADER,
  // The production registry the delivery resolves the machine's row through. `proxy` is deliberately
  // NOT injected: the catalog's own resolved target carries the per-target peer credential + RFC 9421
  // signature (`resolveForwardTarget` always returns a `proxy` on success), exactly as before.
  catalog: () => require('../../lib/remote-machine-catalog'),
  // The owning machine comes from the SAME resolver the live forward uses (the catalog's
  // mirror map), so the queue and the live path can never disagree about who owns a session. A session
  // that resolves to THIS machine (or to nothing) leaves `queue()` at 409 machine_live.
  resolveSessionOwner: (req, url, session) => require('../../lib/remote-session-forward').resolveSessionOwner(req, url, session, {}),
  // 'restarting'/'unreachable' from the machine registry plus the relay's own known-dead link
  // verdict — the exact transport set the client queues on. An unknown row is NOT queued (the live
  // path stays the only path the hub cannot prove is down).
  machineHealth: (machine) => {
    const status = (() => {
      try {
        const listed = S.machineRegistry && typeof S.machineRegistry.listMachines === 'function' ? S.machineRegistry.listMachines({ db: S.dbModule }) : [];
        const rows = Array.isArray(listed) ? listed : (listed && Array.isArray(listed.machines) ? listed.machines : []);
        const row = rows.find((candidate) => candidate && String(candidate.instanceId) === machine);
        return String((row && row.health) || '');
      } catch (error) {
        // REPORT: a registry fault is an UNKNOWN verdict, never a boot failure and never a queue refusal
        try { console.warn(`[grant-queue] health read failed for ${machine}: ${(error && error.message) || error}`); } catch { /* expected: a logging fault never breaks a health read */ }
        return '';
      }
    })();
    const linkDown = (() => {
      try {
        return !!require('../../lib/relay-link-state').machineLinkDown(require('../../lib/remote-machine-link').listLinks(), machine, Date.now());
      } catch (error) {
        // REPORT: a relay-state fault leaves the link verdict "not down", so the queue never invents one
        try { console.warn(`[grant-queue] link read failed for ${machine}: ${(error && error.message) || error}`); } catch { /* expected: a logging fault never breaks a link read */ }
        return false;
      }
    })();
    return { status: status || 'unknown', linkDown };
  },
  // The registry's health-transition edge — the PRIMARY delivery trigger (the backoff timer is the
  // fallback for a missed edge).
  onHealthTransition: (listener) => ((S.machineRegistry && typeof S.machineRegistry.onHealthTransition === 'function') ? S.machineRegistry.onHealthTransition(listener) : () => {}),
  log: (message) => { try { console.warn(message); } catch { /* expected: a logging fault never breaks the queue */ } },
}));
// The deps the two hub-LOCAL grant-queue rows need at runtime, published on THEIR module (a holder
// that survives `lib/api/programs`'s later `configure()`, which rebuilds `S._deps` wholesale). The route
// leaf itself requires none of these modules, so the reach ratchet sees no import edge from it into the
// owner-auth / priming / programs family. An unwired dep makes the row fail closed (403 owner_session_required
// / 503 store_unavailable), never open.
require('../../lib/api/programs/grant-queue-routes').setGrantQueueRouteDeps({
  ownerAuthOf: require('../../lib/program/owner-auth').ownerAuthOf,
  ownerSessionRequired: require('../../lib/program/owner-auth').OWNER_SESSION_REQUIRED,
  primeOwnerDeviceRow: require('../../lib/desktop-owner-priming').primeOwnerDeviceRow,
  coreHandle: require('../../lib/api/programs/parts/02-handle-post').coreHandle,
  writeJson: require('../../lib/api/programs/parts/01-super-agent').writeJson,
  activeQueue: () => require('../../lib/grant-decision-queue').activeQueue(),
});
