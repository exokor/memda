const S = require('../state');
const wsOutbound = require('../parts/01-ws-outbound');
const resumeLifecycle = require('../parts/32-resume-lifecycle');
const path = require('path');
const crypto = require('crypto');

require('@memda/shared/network/external-network-guard').armExternalNetworkGuardFromEnv();
{ const __split_t = require('../../lib/hermetic-agent-launch-guard'); S.assertTestAgentLaunchAllowed = __split_t.assertTestAgentLaunchAllowed; S.isHermeticTestEnv = __split_t.isHermeticTestEnv; S.shouldDisableAutonomousServices = __split_t.shouldDisableAutonomousServices; }

// Load .env file from project root (no dependencies). A skip/hermetic server reads <dataDir>/.env instead,
// the file it writes (lib/env-file-path.js); lib/data-dir.js and packages/shared/repo-root.js (marker walk) are dependency-free.
try {
  const envPath = require('../../lib/env-file-path').resolveEnvFilePath({ repoRoot: require('@memda/shared/repo-root').resolveRepoRoot(S.__dirname), dataDir: require('../../lib/data-dir').getDataDir() });
  require('fs').readFileSync(envPath, 'utf8').split('\n').forEach(line => {
    const match = line.match(/^\s*([^#=]+?)\s*=\s*(.*?)\s*$/);
    if (match && !process.env[match[1]]) {
      let value = match[2];
      if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
        try { value = JSON.parse(value); } catch { value = value.slice(1, -1); }
      } else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
        value = value.slice(1, -1);
      }
      process.env[match[1]] = value;
    }
  });
} catch (error) {
  // A managed .env link that is dangling/looped/divergent (or a nonregular/inaccessible
  // path) is a configuration fault. Refuse to boot rather than silently continuing on default
  // storage/config — a silent fallback here is how a server ends up reading a different file than
  // the writers replace. Every other read failure keeps the historical best-effort behavior.
  if (error && error.code === 'ENV_CONFIG_LINK_INVALID') throw error;
}

process.env.CTM_PROCESS_ROLE = process.env.CTM_PROCESS_ROLE || 'ctm-server';
// Only the long-lived CTM daemon runs shadow-outbox replay/repair
// ticks — ephemeral processes (memda-mcp-stdio.js, eval one-shot runs) share
// the same Postgres shadow outbox but would otherwise claim rows they never
// get a second tick to retry.
process.env.CTM_DB_SHADOW_REPLAY = process.env.CTM_DB_SHADOW_REPLAY || '1';
S.serverConfig = require('../../lib/server-config');
// Install the host adapters behind api.instance / api.ingress.setEnabled / api.network
// BEFORE plugins load — a plugin reads them during activate(), and the durable origin ledger is
// read (never re-admitted) here. Then plugins (packages/shared/plugin-host) load once, before routes are
// built; no plugins -> no-op.
S.pluginHostRuntime = require('../../lib/plugin-host-runtime').install({ serverConfig: S.serverConfig });
require('@memda/shared/plugin-host').loadPlugins({ host: 'ctm' });
{ const __split_t = require('../../lib/media-store-options'); S.prepareMainMediaStore = __split_t.prepareMainMediaStore; S.createMediaJournalProjector = __split_t.createMediaJournalProjector; }
{ const __split_t = require('../../lib/legacy-draft-cancellation-recovery'); S.createLegacyDraftCancellationRecovery = __split_t.createLegacyDraftCancellationRecovery; }
{ const __split_t = require('../../lib/terminal-draft-request-cancellations'); S.runLegacyDraftRequestCancellation = __split_t.runLegacyDraftRequestCancellation; }
try { require('../../lib/timestamped-output').installTimestampedOutput(); } catch {}

// Refuse to boot under a Node major that mismatches the pinned one BEFORE any
// native module (better-sqlite3, etc.) loads — a wrong-ABI launch would corrupt
// the shared binary and crash-loop the daemon. No-op in shipped installs.
require('../../lib/node-pin-guard').assertPinnedNode();
try {
  if (process.env.CTM_STORAGE_MIGRATION_BYPASS !== '1') {
    const guard = require('../../lib/storage-migration').startupGuard('CTM', process.env);
    if (!guard.ok) {
      console.error('[storage-migration] CTM startup paused while storage migration is active.');
      process.exit(75);
    } else if (guard.stale) {
      console.warn('[storage-migration] Ignoring stale storage migration lock.');
    }
  }
} catch (e) {
  console.warn('[storage-migration] Startup guard failed open:', e.message);
}

{ const __split_t = require('../../lib/size-cap'); S.isOverParseCap = __split_t.isOverParseCap; }
{ const __split_t = require('../../lib/session-class'); S.sessionPolicy = __split_t.sessionPolicy; S.isWorkerSessionObj = __split_t.isWorkerSession; }
{ const __split_t = require('../../lib/conversation-self-link-adoption'); S.listSelfLinkedConversationPartitions = __split_t.listSelfLinkedConversationPartitions; }
{ const __split_t = require('../../lib/setup-provider-test-routing'); S.shouldRouteOllamaTestViaOwner = __split_t.shouldRouteOllamaTestViaOwner; S.buildOwnerTestConnectionBody = __split_t.buildOwnerTestConnectionBody; }
{ const __split_t = require('@memda/shared/conversation-admission'); S.DURABLE_KINDS = __split_t.DURABLE_KINDS; }
// The FDA grant must name the exec that actually runs, not a fixed bundle path.
{ const __split_t = require('@memda/shared/macos-fda-target'); S.fdaTargetForExec = __split_t.fdaTargetForExec; }
{ const __split_t = require('../../lib/tui-input-modes'); S.scanTuiInputModes = __split_t.scanTuiInputModes; S.tuiModesChanged = __split_t.tuiModesChanged; }
{ const __split_t = require('../../lib/resume-firstframe-watchdog'); S.resumeFirstFrameWatchdogDecision = __split_t.resumeFirstFrameWatchdogDecision; }
{ const __split_t = require('../../lib/session-wait-projection'); S.waitProjection = __split_t.waitProjection; }
{ const __split_t = require('../../lib/resume-blocked-wire'); S.normalizeStoreTurns = __split_t.normalizeStoreTurns; S.resumeBlockedRungWire = __split_t.resumeBlockedRungWire; S.resumeBlockSetDetails = __split_t.resumeBlockSetDetails; S.resumeBlockedWire = __split_t.resumeBlockedWire; S.sendResumeBlockedToClients = __split_t.sendResumeBlockedToClients; }
{ const __split_t = require('../../lib/session-create/codex-startup-pointer'); S.persistCodexStartupResumeFromLink = __split_t.persistCodexStartupResumeFromLink; }
{ const __split_t = require('../../lib/resume-admission'); S.resumeHardCeilingEnabled = __split_t.resumeHardCeilingEnabled; S.resumeHardCeilingMs = __split_t.resumeHardCeilingMs; S.resumeHardCeilingDecision = __split_t.resumeHardCeilingDecision; }
{ const __split_t = require('../../lib/rendered-frame-stream'); S.advanceRenderedFrameProbe = __split_t.advanceRenderedFrameProbe; }
{ const __split_t = require('../../lib/resume-admission'); S.clearResumeFailureExit = __split_t.clearResumeFailureExit; S.markResumeFailureExit = __split_t.markResumeFailureExit; S.resumeExitContext = __split_t.resumeExitContext; S.sessionExitPersistenceDecision = __split_t.sessionExitPersistenceDecision; }
{ const __split_t = require('../../lib/park-exit-claim'); S.claimParkExit = __split_t.claimParkExit; }
// The pure announce
// helpers a live defer (adopted exit handler and session-create exit handler) shares -- see
// _announceLiveDefer below.
{ const __split_t = require('../../lib/live-defer-announce'); S.liveDeferSource = __split_t.liveDeferSource; S.announceLiveDefer = __split_t.announceLiveDefer; S.hostDeathEvidence = __split_t.hostDeathEvidence; }
// The park decision's draft
// truth is the agent's composer row in this process's headless mirror, not browser keystrokes.
{ const __split_t = require('../../lib/park-composer-draft'); S.readComposerDraft = __split_t.readComposerDraft; }
{ const __split_t = require('../../lib/single-flight'); S.createSingleFlight = __split_t.createSingleFlight; }
{ const __split_t = require('../../lib/memda-runtime-turn-identity'); S.resolveMemdaRuntimeTurnId = __split_t.resolveMemdaRuntimeTurnId; }
{ const __split_t = require('../../lib/memda-paged-read'); S.requestMemdaAllPages = __split_t.requestMemdaAllPages; }
{ const __split_t = require('../../lib/launchd-recovery'); S.buildRestartRecoveryScript = __split_t.buildRestartRecoveryScript; S.isLaunchdManagedPrimary = __split_t.isLaunchdManagedPrimary; S.noRespawnSentinelPath = __split_t.noRespawnSentinelPath; S.plistPathForLabel = __split_t.plistPathForLabel; }
{ const __split_t = require('../../lib/sanitize-anthropic-auth'); S.sanitizeAnthropicAuth = __split_t.sanitizeAnthropicAuth; }
{ const __split_t = require('../../lib/sanitize-openai-auth'); S.sanitizeOpenAiAuth = __split_t.sanitizeOpenAiAuth; }
{ const __split_t = require('../../lib/terminal-query-protocol'); S.DEFAULT_TERMINAL_QUERY_THEME = __split_t.DEFAULT_THEME; S.answerTerminalQuery = __split_t.answerFor; S.classifyHostBoundReply = __split_t.classifyHostBoundReply; S.findResponseEliciting = __split_t.findResponseEliciting; S.neuterQueries = __split_t.neuterQueries; S.stripTerminalReplies = __split_t.stripReplies; S.stripRepliesStateful = __split_t.stripRepliesStateful; S.writeWithDeviceReplyFirewall = __split_t.writeWithDeviceReplyFirewall; }
{ const __split_t = require('../../lib/hosted-input-dispatch'); S._observePtyWrite = __split_t.observePtyWrite; }
{ const __split_t = require('../../lib/terminal-activity-evidence'); S.classifyPtyChunk = __split_t.classifyPtyChunk; S.ptyRuntimeActivityDecision = __split_t.ptyRuntimeActivityDecision; S.shouldRecordProviderBusyStatusEvidence = __split_t.shouldRecordProviderBusyStatusEvidence; }
S.statusRuntime = require('../../lib/session-status-runtime');
{ const __split_t = require('../../lib/server-extracted-helpers'); S._recentSessionApiIds = __split_t._recentSessionApiIds; S._publicRuntimeApproval = __split_t._publicRuntimeApproval; S._storageMetricRollup = __split_t._storageMetricRollup; S._publicRemoteDevice = __split_t._publicRemoteDevice; S._createDurationHistogram = __split_t._createDurationHistogram; S._serializedSnapshotHasStyleAttrs = __split_t._serializedSnapshotHasStyleAttrs; S._publicWorktreeCreateJob = __split_t._publicWorktreeCreateJob; }
{ const __split_t = require('../../lib/session-status-ledger'); S.STATUS_EVIDENCE = __split_t.EVIDENCE; }
{ const __split_t = require('../../lib/turn-output-quiet-backstop'); S.TURN_OUTPUT_QUIET_BACKSTOP_DEFAULT_MS = __split_t.TURN_OUTPUT_QUIET_BACKSTOP_MS; }
{ const __split_t = require('../../lib/turn-stall-policy'); S.shouldAutoNudgeStalledTurn = __split_t.shouldAutoNudgeStalledTurn; }
S.smartRoutingManager = require('../../lib/smart-routing-manager');
S.smartRoutingSummary = require('../../lib/smart-routing-summary');
S.smartRoutingManagerSkills = require('../../lib/smart-routing-manager-skills');
S.ctmWorkflowRouting = require('../../lib/ctm-workflow-routing');
{ const __split_t = require('../../lib/transcript-cursor'); S.createCompactBakSizeCache = __split_t.createCompactBakSizeCache; S.compactBakPathFor = __split_t.compactBakPathFor; S.previousJsonlSizeForShrink = __split_t.previousJsonlSizeForShrink; S.effectiveFileMeta = __split_t.effectiveFileMeta; }
{ const __split_t = require('../../lib/resume-admission'); S.createRestoreAdmissionController = __split_t.createRestoreAdmissionController; S.inRestoreStorm = __split_t.inRestoreStorm; S.offthreadFallback = __split_t.offthreadFallback; }
{ const __split_t = require('../../lib/version-info'); S.createRuntimeVersionSnapshot = __split_t.createRuntimeVersionSnapshot; }
{ const __split_t = require('../../lib/runtime-event-buffer'); S.createRuntimeEventBuffer = __split_t.createRuntimeEventBuffer; }
{ const __split_t = require('../../lib/error-sink'); S.createErrorSink = __split_t.createErrorSink; }
{ const __split_t = require('../../lib/redact-secrets'); S.redactSecrets = __split_t.redactSecrets; }
{ const __split_t = require('../../lib/claude-model-truth'); S.classifyClaudeSelection = __split_t.classifyClaudeSelection; }
{ const __split_t = require('../../lib/memda-data-error'); S.memdaDataError = __split_t.memdaDataError; S.overviewMemdaState = __split_t.overviewMemdaState; }
{ const __split_t = require('../../lib/client-error-rollup'); S.normalizeClientErrorRollup = __split_t.normalizeClientErrorRollup; }
{ const __split_t = require('../../lib/error-sink-runtime-rollup'); S.createErrorSinkRuntimeEvent = __split_t.createErrorSinkRuntimeEvent; S.createErrorSinkRuntimeRollup = __split_t.createErrorSinkRuntimeRollup; }
{ const __split_t = require('../../lib/route-error'); S.setRouteErrorSink = __split_t.setRouteErrorSink; }
{ const __split_t = require('../../lib/conversation-publication-backoff'); S.createConversationPublicationBackoff = __split_t.createConversationPublicationBackoff; }
{ const __split_t = require('../../lib/geometry-revoke-grace'); S.GeometryRevokeGraceTracker = __split_t.GeometryRevokeGraceTracker; S.graceClaimSettlement = __split_t.graceClaimSettlement; }
{ const __split_t = require('../../lib/geometry-focus-owner'); S.geometryFocusClaimDecision = __split_t.geometryFocusClaimDecision; S.hasLiveGeometryOwner = __split_t.hasLiveGeometryOwner; S.staleOwnerArbitration = __split_t.staleOwnerArbitration; }
{ const __split_t = require('../../lib/terminal-grid-provenance'); S.classifyInboundGrid = __split_t.classifyInboundGrid; S.looksLikeXtermDefault = __split_t.looksLikeXtermDefault; S.mayDrivePtyResize = __split_t.mayDrivePtyResize; S.mayHoldGeometryFocus = __split_t.mayHoldGeometryFocus; }
{ const __split_t = require('../../lib/frame-receipt-resize-authority'); S.frameReceiptResizeDecision = __split_t.frameReceiptResizeDecision; }
{ const __split_t = require('../../lib/terminal-input-admission'); S.decideRawTerminalInput = __split_t.decideRawTerminalInput; S.terminalInputAdmissionFacts = __split_t.terminalInputAdmissionFacts; S.shouldWakeDeferredOnRawInput = __split_t.shouldWakeDeferredOnRawInput; }
{ const __split_t = require('../../lib/interaction-convergence-budget'); S.createInteractionConvergenceBudget = __split_t.createInteractionConvergenceBudget; }

// The idle-notify cluster (checkIdleNotify + its four private helpers) --
// see the module header. Declared HERE, beside the top-of-file lib require block, and NOT
// beside the seam at the end of the file: module-init object literals far below read
// idleNotify.checkIdleNotify by value, so the binding must already be in TDZ-safe scope when
// they are evaluated. The require is side-effect free (the module only defines
// functions and configure()), and the moved functions are only CALLED after boot.
S.idleNotify = require('../../lib/idle-notify');

// The session-park cluster (parkSession + its five private helpers) --
// see the module header. Declared HERE, beside the top-of-file lib require block, and NOT
// beside the seam at the end of the file: module-init object literals far below read
// sessionPark.parkSession by value, so the binding must already be in TDZ-safe scope when
// they are evaluated. The require is side-effect free (the module only defines
// functions and configure()), and the moved functions are only CALLED after boot.
S.sessionPark = require('../../lib/session-park');

// The terminal draft-operation cluster (_runTerminalDraftOperation + its two
// private helpers _runLegacyTerminalDraftDbAction and _publishCommittedDraft) -- see the module
// header. Declared HERE, beside the top-of-file lib require block, and NOT beside the seam
// at the end of the file: the module-init statement `setTerminalDraftRunner(...)` far below reads
// terminalDraftOperation._runTerminalDraftOperation by value, so the binding must already be in
// TDZ-safe scope when it is evaluated. The require is side-effect free (the module
// only defines functions and configure()), and the moved functions are only CALLED after boot.
S.terminalDraftOperation = require('../../lib/terminal-draft-operation');
S.imageDraftAttemptDelivery = require('../../lib/image-draft-attempt-delivery');

// The conversation-freshness diagnostics pair (_conversationFreshnessDiagnostics
// + its private helper _conversationPermanentStaleSnapshot) -- see the module header. Declared
// HERE, beside the top-of-file lib require block, and NOT beside the seam at the end
// of the file: the moved function is only CALLED from apiDiagnosticsConversationFreshness, so the
// binding must be in scope there. The require is side-effect free (the module only defines
// functions and configure()).
S.conversationFreshnessDiagnostics = require('../../lib/conversation-freshness-diagnostics');

// The Memda row-history cluster (_memdaRowHistoryForCtmId, _memdaHistoryForReview,
// _appendMemdaUserRowAtSubmit, _memdaProgressTranscriptPart) -- see the module header. Declared HERE,
// beside the top-of-file lib require block, because the module-init configure() objects below read
// memdaRowHistory.<name> by value (TDZ). The require is side-effect free (the module only defines
// functions and configure()), and the moved functions are only CALLED after boot.
S.memdaRowHistory = require('../../lib/memda-row-history');
{ const __split_t = require('../../lib/ws-send-admission'); S.ADMISSION_RESULTS = __split_t.ADMISSION_RESULTS; S.classifyWsPayload = __split_t.classifyWsPayload; S.createAdmissionState = __split_t.createAdmissionState; S.decideWsAdmission = __split_t.decideWsAdmission; S.normalizeWsPayload = __split_t.normalizePayload; S.wsPayloadChannel = __split_t.payloadChannel; S.prepareExactJsonEnvelope = __split_t.prepareExactJsonEnvelope; S.prepareFrameFanoutEncoding = __split_t.prepareFrameFanoutEncoding; S.sendFrame = __split_t.sendFrame; S.admittedWsSend = __split_t.wsSend; }
// Typed WS protocol envelope --
// see protocol/messages.js header for the env-stamping/validation contract.
S._protocolMessages = require('../../protocol/messages');
{ const __split_t = require('../../lib/memda-history-request-contract'); S.classifyReadPoolMiss = __split_t.classifyReadPoolMiss; S.createHistoryLaneBudget = __split_t.createHistoryLaneBudget; S.readPoolQueueFullKind = __split_t.readPoolQueueFullKind; S._memdaHistoryCorrelationFields = __split_t.memdaHistoryCorrelationFields; S._memdaHistoryHttpCorrelationFromUrl = __split_t.memdaHistoryHttpCorrelationFromUrl; }
{ const __split_t = require('../../lib/queue-send-admission'); S.deferQueueSend = __split_t.deferQueueSend; S.mayResumeStoredQueueSend = __split_t.mayResumeStoredQueueSend; }
S.RECOVERED_DEFERRED_ADMISSION = Symbol('recovered-deferred-admission');
{ const __split_t = require('../../lib/wake-manifest'); S.buildWakeManifest = __split_t.buildWakeManifest; }
{ const __split_t = require('../../lib/deferred-input-generation'); S.drainDeferredInputs = __split_t.drainDeferredInputs; S.enqueueDeferredInput = __split_t.enqueueDeferredInput; }
{ const __split_t = require('../../lib/resume-ready-history'); S.createResumeReadyEstimator = __split_t.createResumeReadyEstimator; }
{ const __split_t = require('../../lib/resume-transcript-stat'); S.resumeTranscriptPaths = __split_t.resumeTranscriptPaths; }





 { const __split_t = require('../../lib/env-file-path'); S.resolveEnvFilePath = __split_t.resolveEnvFilePath; } { const __split_t = require('@memda/shared/repo-root'); S.resolveRepoRoot = __split_t.resolveRepoRoot; } // One .env root


{ const __split_t = require('node:perf_hooks'); S.performance = __split_t.performance; }
S._perfTracker = require('../../lib/perf-tracker');
require('../../lib/spawn-attribution').install({ thread: 'main' }); // passive child-process census; boot-order-sensitive — must precede the first git spawn
require('../../lib/process-launch').startBroker().catch((err) => console.warn('[spawn-broker] start failed: ' + (err && err.message))); // Fork the spawn broker once at boot; not awaited — callers fall back to native for the first few ms and a failed start is retried per call
S._broadcastReasonStats = require('../../lib/broadcast-reason-stats'); // Per-reason counters for the session-list broadcast
S.golden = require('../../lib/golden-signals');
// Threads across /api/services/status polls so the global banner's show/hide can be debounced.
// The banner is in-flow above <main>, so each transition resizes the terminal grid; see
// applyBannerHysteresis() for why an un-debounced threshold flip flaps the terminal rows.
S._globalBannerHysteresisState = null;
{ const __split_t = require('../../lib/terminal-authority-divergence'); S.diffTerminalAuthority = __split_t.diffTerminalAuthority; } { const __split_t = require('../../lib/ws-close-attribution'); S._attributedClose = __split_t.attributedClose; S._attributedTerminate = __split_t.attributedTerminate; S._createWsCloseBeacon = __split_t.createWsCloseBeacon; S._setDefaultWsCloseBeacon = __split_t.setDefaultWsCloseBeacon; } { const __split_t = require('../../public/js/authority-adopt-rules'); S._isAuthorityAdoptReconcilable = __split_t.isReconcilable; }
S._mainDbCensus = require('../../lib/main-db-census');
{ const __split_t = require('../../lib/turn-closed-fanout'); S.runTurnClosedFanout = __split_t.runTurnClosedFanout; }
S._syncIoCensus = require('../../lib/sync-io-census');
{ const __split_t = require('../../lib/perf-summary'); S.buildPerfSummary = __split_t.buildPerfSummary; }
S.PERF_CERTIFICATION_LEDGER_PATH = path.join(S.__dirname, 'docs', 'perf-certification.json');
{ const __split_t = require('../../lib/typing-interaction-trace'); S.createTypingInteractionTraceStore = __split_t.createTypingInteractionTraceStore; S.noteWorkerStageMessage = __split_t.noteWorkerStageMessage; S.pendingInteractionIdsFor = __split_t.pendingInteractionIdsFor; }
// The single-grapheme input class that can carry an echo prediction -- see lib/typing-worker-stages.js.
{ const __split_t = require('../../lib/typing-worker-stages'); S.isSingleGraphemeEcho = __split_t.isSingleGraphemeEcho; }
{ const __split_t = require('../../lib/state-sync/worker-loop-lag-state'); S.getWorkerLoopLag = __split_t.getWorkerLoopLag; S.buildRollupExtras = __split_t.buildRollupExtras; S.noteIfWorkerLoopLag = __split_t.noteIfWorkerLoopLag; }
{ const __split_t = require('../../lib/visible-revision-watchdog'); S.createVisibleRevisionWatchdog = __split_t.createVisibleRevisionWatchdog; }
{ const __split_t = require('../../lib/client-diag-handler'); S.createClientDiagHandler = __split_t.createClientDiagHandler; }
{ const __split_t = require('../../lib/memory-ledger'); S.buildMemoryLedger = __split_t.buildMemoryLedger; }
{ const __split_t = require('../../lib/server-memory-sampler-runtime'); S.startServerMemorySamplerRuntime = __split_t.startServerMemorySamplerRuntime; S.serverProcessList = __split_t.serverProcessList; }
S._errorSinkRuntimeRollup = null;
S.errorSink = S.createErrorSink({
  name: 'server',
  onRecord: (entry) => {
    if (entry.sessionId) wsOutbound.recordSessionDiagnostic(entry.sessionId, 'error-sink', entry);
    S._errorSinkRuntimeRollup?.record(entry);
  },
});
S.setRouteErrorSink(S.errorSink);
{ const __split_t = require('../../lib/dirty-projection-queue'); S.createDirtyProjectionQueue = __split_t.createDirtyProjectionQueue; }
{ const __split_t = require('../../lib/terminal-draft-owner'); S.createTerminalDraftOwnerResolver = __split_t.createTerminalDraftOwnerResolver; }
{ const __split_t = require('../../lib/control-snapshot'); S.createControlSnapshot = __split_t.createControlSnapshot; }
{ const __split_t = require('../../lib/recent-session-catalog-response'); S.decodeRecentSessionCatalogVariantBundle = __split_t.decodeRecentSessionCatalogVariantBundle; S.normalizeRecentCatalogShape = __split_t.normalizeRecentCatalogShape; S.snapshotRecentCatalogSessions = __split_t.snapshotRecentCatalogSessions; }
{ const __split_t = require('../../lib/load-pressure'); S.createLoadPressureController = __split_t.createLoadPressureController; S.canRunDbOwnerProducer = __split_t.canRunDbOwnerProducer; }
{ const __split_t = require('../../lib/activation-pressure'); S.withActivationPressure = __split_t.withActivationPressure; S.activationPressureSummary = __split_t.activationPressureSummary; }
{ const __split_t = require('../../lib/recovery-scheduling-policy'); S.createRecoverySchedulingPolicy = __split_t.createRecoverySchedulingPolicy; }
{ const __split_t = require('../../lib/degraded-operation'); S.createDegradedOperationRegistry = __split_t.createDegradedOperationRegistry; }
{ const __split_t = require('../../lib/session-analysis-memory'); S.analysisFingerprint = __split_t.analysisFingerprint; S.buildOutcomeAwareAnalysisInput = __split_t.buildOutcomeAwareAnalysisInput; S.collectActiveSessionIds = __split_t.collectActiveSessionIds; S.createRecentlyIdleAnalysisScheduler = __split_t.createRecentlyIdleAnalysisScheduler; S.decideRecentlyIdleAnalysisAdmission = __split_t.decideRecentlyIdleAnalysisAdmission; S.decodeCodingJournalOutcomeRows = __split_t.decodeCodingJournalOutcomeRows; S.defaultBrainDbPath = __split_t.defaultBrainDbPath; S.loadCodingJournalOutcomesInBatches = __split_t.loadCodingJournalOutcomesInBatches; S.quiesceRecentlyIdleAnalysisScheduler = __split_t.quiesceRecentlyIdleAnalysisScheduler; S.registerRecentlyIdleAnalysisScheduler = __split_t.registerRecentlyIdleAnalysisScheduler; }
{ const __split_t = require('../../lib/session-analysis-worker-coordinator'); S.createSessionAnalysisWorkerCoordinator = __split_t.createSessionAnalysisWorkerCoordinator; S.summarizeSessionAnalysisShadowComparison = __split_t.summarizeSessionAnalysisShadowComparison; }
{ const __split_t = require('../../lib/session-analysis-scheduled-flow'); S.orchestrateScheduledAnalysisTick = __split_t.orchestrateScheduledAnalysisTick; }
{ const __split_t = require('../../lib/session-analysis-embedding-writer'); S.pushSessionAnalysisEmbedding = __split_t.pushSessionAnalysisEmbedding; }
{ const __split_t = require('../../lib/boot-static-assets'); S.snapshotStaticTree = __split_t.snapshotStaticTree; }
{ const __split_t = require('../../lib/static-live-reload'); S.resolveStaticBytesSource = __split_t.resolveStaticBytesSource; }
{ const __split_t = require('../../lib/static-asset-etag'); S.resolveStaticResponseHead = __split_t.resolveStaticResponseHead; }
{ const __split_t = require('../../lib/client-update-advisory'); S.buildClientUpdateAdvisory = __split_t.buildClientUpdateAdvisory; }
{ const __split_t = require('ws'); S.WebSocketServer = __split_t.WebSocketServer; }
{ const __split_t = require('../../lib/tunnel-ws-compression'); S.TUNNEL_WS_PER_MESSAGE_DEFLATE = __split_t.TUNNEL_WS_PER_MESSAGE_DEFLATE; S.admitTunnelCompressionOffer = __split_t.admitTunnelCompressionOffer; }
{ const __split_t = require('../../lib/graceful-shutdown'); S.closeWebSocketClients = __split_t.closeWebSocketClients; S.installHttpConnectionTracking = __split_t.installHttpConnectionTracking; S.installHttpClientErrorLogging = __split_t.installHttpClientErrorLogging; S.stopAcceptingHttpRequests = __split_t.stopAcceptingHttpRequests; }
S.sdNotify = require('../../lib/sd-notify');
S._serverCompactBakSizeCache = S.createCompactBakSizeCache();
// A backend generation serves exactly the browser bytes it booted with. Deploys
// may replace public/ on disk, but those bytes become visible only after restart.
// PRIMARY ONLY: this invariant never changes for the primary role. A
// /ctm-dev instance may opt into live static reload — see
// lib/static-live-reload.js and CTM_STATIC_LIVE_RELOAD below.
// The SMALL profile retains only the boot-classic capture
// set; the standard profile keeps today's full snapshot. `*.map` is never retained on any
// profile. The non-retained files are stat-checked and read per request — see
// lib/boot-static-assets.js resolveAsset and server/init/14.js's resolveLazyStaticAsset.
S._bootStaticAssets = S.snapshotStaticTree(path.join(S.__dirname, 'public'), {
  lazyDynamic: require('@memda/shared/memory-profile').getMemoryProfile().class === 'small',
});
S._bootStaticAssetsTime = Date.now();
// The user's public/ overlay. A READ-ONLY drop-in directory under the
// data dir — OUTSIDE releases/, so a `create-memda update` pointer swap never rotates it away —
// snapshotted at boot exactly like the release tree (the primary never reads disk per
// request; this is restart-gated like the snapshot it shadows). A file present in the overlay
// REPLACES the release file of the same path: no manifest, no merge. Its presence IS the switch —
// no flag — and a missing directory is an empty overlay, never a boot failure.
// _resolveStaticAssetBytes (server/parts/11-authorize-ws.js) consults this map first.
S._overlayStaticRoot = require('../../lib/boot-static-assets').resolvePublicOverlayRoot(require('../../lib/data-dir').getDataDir());
S._overlayStaticAssets = S.snapshotStaticTree(S._overlayStaticRoot, { optionalRoot: true });
// The validator every static ETag / `?v=` immutable token / gzip-cache key is keyed on. It must
// COVER the overlay, or a browser holding the release css/js revalidates to 304 and keeps the old
// bytes while the overlay serves new ones. With an empty overlay it IS the release identity,
// verbatim — an overlay-less install is byte-for-byte unchanged.
S._staticAssetIdentity = require('../../lib/boot-static-assets')
  .resolveStaticAssetIdentity(S._bootStaticAssets.identity, S._overlayStaticAssets);
if (S._overlayStaticAssets.size > 0) {
  console.log(`[boot] public overlay active: ${S._overlayStaticAssets.size} file(s) from ${S._overlayStaticRoot}`);
}
S._claudeProjectsReaddirFlight = S.createSingleFlight({
  name: 'claude-projects-readdir',
  ttlMs: Math.max(0, Number(process.env.CTM_CLAUDE_PROJECTS_READDIR_TTL_MS || 250)),
});
{ const __split_t = require('../../lib/build-info'); S.readBuildInfo = __split_t.readBuildInfo; S.resolveBootBuildSha = __split_t.resolveBootBuildSha; }
// Resolved ONCE
// at require time (module load happens once per boot) so the `[boot]` banner never re-shells out.
S._bootBuildSha = S.resolveBootBuildSha(path.resolve(S.__dirname, '../..'));
// The CTM↔Memda
// pair protocol version THIS process booted with. Captured ONCE, here, so the comparison in
// lib/api/worktrees.js's apiRestartMemda (and the /api/services/status skew field) measures "what
// this CTM can prove to Memda" — not "what the tree says now", which a working-tree update or a
// checkout switch changes under a running process. 0 means unreadable (a broken checkout): callers
// fail OPEN (never refuse a restart) — see packages/shared/ctm-memda-pair-protocol.js.
S._bootPairProtocol = ((r) => (r.ok ? r.version : 0))(require('@memda/shared/ctm-memda-pair-protocol').readOnDiskPairProtocol());
{ const __split_t = require('../../lib/client-build-info'); S.clientBuildAsset = __split_t.clientBuildAsset; S.clientBuildDiagnosticDetails = __split_t.clientBuildDiagnosticDetails; S.clientBuildHasDiagnosticIdentity = __split_t.clientBuildHasDiagnosticIdentity; S.markClientAttachDiagnosticDue = __split_t.markClientAttachDiagnosticDue; S.pruneClientAttachDiagnosticStore = __split_t.pruneClientAttachDiagnosticStore; S.sanitizeClientInfo = __split_t.sanitizeClientInfo; S.TERMINAL_PROTOCOL_EPOCH = __split_t.TERMINAL_PROTOCOL_EPOCH; S.terminalProtocolDecision = __split_t.terminalProtocolDecision; }
{ const __split_t = require('../../lib/hosted-sync-worker'); S.startHostedSyncWorker = __split_t.startHostedSyncWorker; S.parseSyncPeers = __split_t.parseSyncPeers; }
{ const __split_t = require('../../lib/sync-push'); S.syncApplyResponseStatus = __split_t.syncApplyResponseStatus; }
{ const __split_t = require('../../lib/session-db-read-contract'); S.classifyDbConversationFreshness = __split_t.classifyDbConversationFreshness; S.freshnessResponseFields = __split_t.freshnessResponseFields; }
{ const __split_t = require('../../lib/conversation-import-priority'); S.targetedConversationImportPriority = __split_t.targetedConversationImportPriority; S.targetedConversationImportRank = __split_t.targetedConversationImportRank; S.droppedImportRetryPriority = __split_t.droppedImportRetryPriority; S.transcriptDeltaPriority = __split_t.transcriptDeltaPriority; }
{ const __split_t = require('../../lib/conversation-import-progress'); S.createConversationImportProgressTracker = __split_t.createConversationImportProgressTracker; }
{ const __split_t = require('../../lib/state-transition-hysteresis'); S.createStateTransitionHysteresis = __split_t.createStateTransitionHysteresis; }
{ const __split_t = require('../../lib/conversation-source-registry'); S.conversationMigrationEnabled = __split_t.conversationMigrationEnabled; S.conversationPublisherEnabled = __split_t.conversationPublisherEnabled; S.historySourceSupport = __split_t.historySourceSupport; S.providerAdapterKind = __split_t.providerAdapterKind; }
S.pty = require('../../lib/pty-exit-drain').withPtyExitDrain(require('node-pty')); // Drain unread output before node-pty's exit destroy
S.dbModule = require('../../db-owner-client');
// The ONE
// row-pinned fetch a composition root injects into a row dial — the process singleton
// (lib/peer-row-fetch.js) over lib/peer-transport.js `createRowPinnedFetch`. Rows come from the cached
// `listMachineRows()` list (the row carries `lanTls { fingerprint, urls }`), read per dial; a
// non-LAN/non-https url passes straight through. Injected at server/init/13.js and read lazily.
// The rows reader is installed HERE (the module itself never requires the DB, test-reach).
S.peerRowFetch = require('../../lib/peer-row-fetch').peerRowFetch;
require('../../lib/peer-row-fetch').setMachineRowsSource(() => (typeof S.dbModule.listMachineRows === 'function' ? S.dbModule.listMachineRows() || [] : []));
// In `allowlist` mode the guard's default-deny
// would otherwise refuse this box's own pool members — the registry probe sweep's `_getJsonBox` and a
// member's relay origin (`lib/hub-bridge-peer.js` `probeMemberOverPeerLane`). Install the live source
// (persisted registry rows ∩ current pool membership) HERE, beside the rows source above; ONLY the CTM
// server process installs it (Memda, agent CLI children and every other process stay default-deny).
require('../../lib/pool-origin-admission').installPoolOriginSource({
  listMachineRows: () => (typeof S.dbModule.listMachineRows === 'function' ? S.dbModule.listMachineRows() || [] : []),
  isMember: (id) => require('../../lib/machine-pool').getMachinePool().isMember(id),
});
{ const __split_t = require('../../lib/session-runtime/composition'); S.createSessionRuntimeComposition = __split_t.createSessionRuntimeComposition; }
{ const __split_t = require('../../lib/session-runtime/authority-readiness'); S.buildAuthorityReadinessRequest = __split_t.buildAuthorityReadinessRequest; S.unavailableAuthorityReadiness = __split_t.unavailableAuthorityReadiness; }
S.dbModule.setErrorSink(S.errorSink);
S.dbAsync = require('../../db-async');
// The memoized, DB-open-gated instance identity
// accessor. See its own header comment for the boot-order bug it replaces (a module-scope
// `const` used to snapshot the instance id hundreds of lines before dbModule.initDb() ran,
// swallowing "Database not initialized" into a plausible-looking-but-wrong hostname-derived
// default). Declared here, at true module scope, because it is used both near where the old
// snapshot consts used to live and much further down in the ownership-projection hot path.
S._instanceIdentityAccess = require('../../lib/instance-identity-access');
{ const __split_t = require('../../lib/real-node'); S.resolveRealNode = __split_t.resolveRealNode; }
// --- Storage abstraction wiring (SQLite↔Postgres migration, Chunk 1) ---------
// Route a small allowlist of ops through the active StorageBackend. In the
// default `sqlite` mode this is identical to calling dbModule.* directly (the
// backend just delegates), so adopting the seam is a provable no-op. Wrapped so
// a misconfigured flag can never crash boot — on any error we stay on direct
// SQLite passthrough (the safe source of truth) and log loudly.
S._shadowActive = false; // true only when a real shadow backend is wired
S._storageShadowRuntime = null;
S._effectiveStorageBackends = {
  ctm: 'sqlite',
  memda: String(process.env.MEMDA_DB_BACKEND || 'sqlite').trim().toLowerCase() || 'sqlite',
  shadowActive: false,
};
try {
  const storage = require('@memda/shared/storage');
  const requestedEnv = storage.readStorageEnv('CTM');
  // CTM canonical storage is intentionally SQLite-only. A stale launchd or shell value must
  // not reactivate Postgres shadow/fanout work while the row-store migration is running.
  const env = { ...requestedEnv, backend: 'sqlite' };
  if (requestedEnv.backend !== 'sqlite') {
    console.warn(`[storage] ignoring CTM_DB_BACKEND=${requestedEnv.backend}; CTM Postgres storage is disabled`);
  }
  S._effectiveStorageBackends.ctm = env.backend;
  const backend = storage.buildBackend(env.backend, {
    sqlite: new storage.SqliteBackend(S.dbModule, { databaseId: 'ctm', ownerToken: storage.claimSqliteOwnerToken({ databaseId: 'ctm', ownerId: 'ctm-server-storage' }) }),
  });
  const ctmOps = storage.pgImplementedOpsFor(S.dbModule);
  const passthrough = backend instanceof storage.SqliteBackend && env.fastpathSqlite;
  const ctmOverrides = storage.buildOverrides(backend, {
    ops: ctmOps,
    allow: env.allow,
    passthrough,
  });
  S.dbAsync.configure({ overrides: ctmOverrides });
  S._storageShadowRuntime = {
    env,
    backend,
    pg: null,
    parity: null,
    ledger: null,
    opsCount: ctmOps.length,
    allowedCount: Object.keys(ctmOverrides).length,
  };
  S._shadowActive = false;
  S._effectiveStorageBackends.shadowActive = S._shadowActive;
  if (env.backend !== 'sqlite' || env.wildcardBlocked) {
    const line = storage.describeStorageBoot('CTM', env, { opsCount: ctmOps.length, allowedCount: Object.keys(ctmOverrides).length });
    if (env.wildcardBlocked) console.warn(line); else console.log(line);
  }
} catch (e) {
  S._shadowActive = false;
  S._storageShadowRuntime = null;
  S._effectiveStorageBackends.ctm = 'sqlite';
  S._effectiveStorageBackends.shadowActive = false;
  console.error('[storage] wiring failed — staying on direct SQLite passthrough:', e.message);
}
console.log(`[storage] effective backends ctm=${S._effectiveStorageBackends.ctm} memda=${S._effectiveStorageBackends.memda} shadow=${S._effectiveStorageBackends.shadowActive ? 'on' : 'off'}`);
// Engage immediately so initDb + the synchronous pre-listen work and the async
// restore run unshadowed. Resumed by _resumeShadowAfterBoot() once restore
// settles, with a hard safety timer so a hung boot can never permanently
// disable steady-state shadowing.
wsOutbound._setShadowSuppressed(true, 'boot');
S._shadowBootResumed = false;
S._hasBootListenerBound = false;
S._shadowBootSafetyMs = Number(process.env.CTM_SHADOW_BOOT_SUPPRESS_MAX_MS || 120000);
if (S._shadowBootSafetyMs > 0) {
  const t = setTimeout(() => wsOutbound._resumeShadowAfterBoot('boot-safety-timeout'), S._shadowBootSafetyMs);
  if (t && typeof t.unref === 'function') t.unref();
}

{ const __split_t = require('../../lib/session-title-mirror'); S.mirrorSessionTitle = __split_t.mirrorSessionTitle; S.applyProviderTitle = __split_t.applyProviderTitle; }
S.streamResizePolicy = require('../../public/js/stream-resize-policy');
{ const __split_t = require('../../lib/deferred-resize-quiet-policy'); S.turnSettleQuietResizeAction = __split_t.turnSettleQuietResizeAction; S.deferredResizeReleaseDecision = __split_t.deferredResizeReleaseDecision; }
{ const __split_t = require('../../lib/rows-flap-debounce'); S.rowsFlapResizeDecision = __split_t.rowsFlapResizeDecision; S.ROWS_FLAP_DEBOUNCE_MS = __split_t.DEBOUNCE_MS; S.ROWS_FLAP_MAX_HOLD_MS = __split_t.MAX_HOLD_MS; }
S.CTM_ROWS_FLAP_DEBOUNCE_ENABLED = process.env.CTM_ROWS_FLAP_DEBOUNCE !== '0';
// Fresh-process adopt window (a resize
// shortly after PTY spawn is nearly free — apply immediately instead of the 30s streaming defer)
// and stale-grid payload embargo (never serve/serialize at a grid that contradicts the
// current PTY). Both default ON; either can be killed independently via env.
S.CTM_FRESH_PROCESS_ADOPT_ENABLED = process.env.CTM_FRESH_PROCESS_ADOPT !== '0';
S.CTM_FRESH_PROCESS_ADOPT_MS = Number(S.serverConfig.CTM_FRESH_PROCESS_ADOPT_MS) > 0
  ? Number(S.serverConfig.CTM_FRESH_PROCESS_ADOPT_MS) : 5000;
S.CTM_STALE_GRID_EMBARGO_ENABLED = process.env.CTM_STALE_GRID_EMBARGO !== '0';
{ const __split_t = require('../../lib/stale-grid-embargo'); S.decideServeGrid = __split_t.decideServeGrid; S.decideStaleGridThrottle = __split_t.decideStaleGridThrottle; }
{ const __split_t = require('../../lib/kernel'); S.createSessionDiagnosticCoalescer = __split_t.createSessionDiagnosticCoalescer; S.deriveInnerBudget = __split_t.deriveInnerBudget; } // Canonical inner-budget derivation
{ const __split_t = require('../../lib/visible-revision-marginal-coalescer'); S.createVisibleRevisionMarginalCoalescer = __split_t.createVisibleRevisionMarginalCoalescer; S._VRS_MARGINAL_MISS_THRESHOLD_MS = __split_t.MARGINAL_MISS_THRESHOLD_MS; }
{ const __split_t = require('../../lib/visible-revision-marginal-router'); S.routeVisibleRevisionIncident = __split_t.routeVisibleRevisionIncident; }
{ const __split_t = require('../../lib/image-canary-rollup'); S.createImageCanaryRollup = __split_t.createImageCanaryRollup; S._IMAGE_CANARY_ROLLUP_SESSION_ID = __split_t.ROLLUP_SESSION_ID; }
{ const __split_t = require('../../lib/image-canary-result-router'); S.routeImageCanaryResult = __split_t.routeImageCanaryResult; S.HOST_SCOPE_ID = __split_t.HOST_SCOPE_ID; }
{ const __split_t = require('../../lib/state-sync/frame-fanout'); S.planFrameFanout = __split_t.planFrameFanout; }
{ const __split_t = require('../../lib/state-sync/frame-protocol'); S.FRAME_PROTOCOL_V1 = __split_t.FRAME_PROTOCOL_V1; S.FRAME_PROTOCOL_V2 = __split_t.FRAME_PROTOCOL_V2; S.admitV2ContentRecovery = __split_t.admitV2ContentRecovery; S.isV2ContentRecoveryConsumed = __split_t.isV2ContentRecoveryConsumed; S.markV2ContentRecoveryConsumed = __split_t.markV2ContentRecoveryConsumed; S.negotiateFrameProtocol = __split_t.negotiateFrameProtocol; S.projectFrameForProtocol = __split_t.projectFrameForProtocol; }
{ const __split_t = require('../../lib/terminal-geometry-claim'); S.GeometryClaimValidationError = __split_t.GeometryClaimValidationError; S.sanitizeGeometryClaim = __split_t.sanitizeGeometryClaim; S.sanitizeGeometryResize = __split_t.sanitizeGeometryResize; S.reduceGeometryClaim = __split_t.reduceGeometryClaim; S.reduceRevalidateClaim = __split_t.reduceRevalidateClaim; S.validateGeometryFence = __split_t.validateGeometryFence; S.validateGeometryInputAuthority = __split_t.validateGeometryInputAuthority; S.validateReadOnlyActivationFence = __split_t.validateReadOnlyActivationFence; S.geometryClaimCommitDecision = __split_t.geometryClaimCommitDecision; S.geometryLeaseRevokeNotifyDecision = __split_t.geometryLeaseRevokeNotifyDecision; S.isGeometryRefusalRetryable = __split_t.isGeometryRefusalRetryable; S.shouldForceConvergence = __split_t.shouldForceConvergence; S.buildForcedConvergenceLease = __split_t.buildForcedConvergenceLease; }
{ const __split_t = require('../../lib/geometry-divergence-clock'); S.recordDivergenceAndAge = __split_t.recordDivergenceAndAge; S.resolveWedgeConvergenceInput = __split_t.resolveWedgeConvergenceInput; } // isDivergenceReconcilable no longer consumed here -- reconcilable is now derived from ADOPT_RULES (see _isAuthorityAdoptReconcilable), still exported/tested from lib/geometry-divergence-clock.js directly
// Default ON per repo convention -- announce every geometry-lease revoke to the client that
// held it so its stale "accepted" belief can reset instead of surviving until a manifest ack
// that hidden-tab deferral may prevent forever.
S.CTM_LEASE_REVOKE_NOTIFY_ENABLED = process.env.CTM_LEASE_REVOKE_NOTIFY !== '0';
{ const __split_t = require('../../lib/secondary-snapshot-retry'); S.reduceSecondarySnapshotRetry = __split_t.reduceSecondarySnapshotRetry; }
S.CTM_TERMINAL_GEOMETRY_CLAIM_V2_ENABLED = process.env.CTM_TERMINAL_GEOMETRY_CLAIM_V2 !== '0';
S.CTM_TERMINAL_TAIL_TRUTH_V2_ENABLED = process.env.CTM_TERMINAL_TAIL_TRUTH_V2 !== '0';
// Prefer repair over refusal when a lease-valid activation races its own just-committed
// resize. Flag OFF restores today's boolean-equivalent refusal (no repair attempted).
S.CTM_FENCE_RESIZE_REPAIR_ENABLED = process.env.CTM_FENCE_RESIZE_REPAIR !== '0';
{ const __split_t = require('../../lib/client-build-skew-details'); S.buildClientBuildSkewDetails = __split_t.buildClientBuildSkewDetails; }
{ const __split_t = require('../../lib/stale-client-build-close'); S._isStaleClientAssetEpochMismatch = __split_t.isAssetEpochMismatch; S._staleClientReloadAdvisoryFields = __split_t.staleClientReloadAdvisoryFields; S._armStaleClientReloadClose = __split_t.armStaleClientReloadClose; S._staleClientReloadArmBudgetFor = __split_t.armBudgetFor; S._staleClientReloadTabIdentityFor = __split_t.tabIdentityFor; S._STALE_CLIENT_RELOAD_CLOSE_CODE = __split_t.CLOSE_CODE; S._STALE_CLIENT_RELOAD_CLOSE_REASON = __split_t.CLOSE_REASON; }
{ const __split_t = require('../../lib/state-sync/drop-throttle'); S.createDropThrottle = __split_t.createDropThrottle; S.createFirstOccurrenceTracker = __split_t.createFirstOccurrenceTracker; }
{ const __split_t = require('../../lib/state-sync/mouse-mode-flip'); S.createMouseModeFlipTracker = __split_t.createMouseModeFlipTracker; }
{ const __split_t = require('../../lib/state-sync/keyframe-floor'); S.decideKeyframeFloor = __split_t.decideKeyframeFloor; }
{ const __split_t = require('../../lib/state-sync/secondary-push-budget'); S.admitSecondaryPush = __split_t.admit; }
{ const __split_t = require('../../lib/state-sync/client-ledger'); S.createClientStateSyncLedger = __split_t.createClientStateSyncLedger; S.firstMissingStateSyncBoundary = __split_t.firstMissingBoundary; }
{ const __split_t = require('../../lib/geometry-diagnostic-rows'); S.buildPtyResizeAppliedDetail = __split_t.buildPtyResizeAppliedDetail; S.incrementForcedConvergenceOscillation = __split_t.incrementForcedConvergenceOscillation; S.resetForcedConvergenceOscillation = __split_t.resetForcedConvergenceOscillation; }
// The ack-stall heal ladder (lib/state-sync/ack-stall-autoheal.js),
// its diagnostic-evidence formatting (lib/state-sync/ack-stall-evidence.js) and the
// zombie-unsubscribe ladder (lib/state-sync/zombie-heal-ladder.js) are all deleted -- the
// delivery path recovers on its own now. applyZombieUnsubscribe (the one piece with an
// unrelated caller) moved to lib/attachment-teardown.js, its real departure-path caller.
{ const __split_t = require('../../lib/event-loop-incidents'); S.createEventLoopIncidentStore = __split_t.createEventLoopIncidentStore; S.sanitizeProcessLanes = __split_t.sanitizeProcessLanes; }
{ const __split_t = require('../../lib/client-health-ingest'); S.sanitizeClientHealthEnvelope = __split_t.sanitizeClientHealthEnvelope; S.sanitizeClientHealthLifecycleEnvelope = __split_t.sanitizeClientHealthLifecycleEnvelope; S.sanitizeClientHealthMemorySample = __split_t.sanitizeClientHealthMemorySample; S.createClientHealthLifecycleStore = __split_t.createClientHealthLifecycleStore; S.correlateClientHealthIncident = __split_t.correlateClientHealthIncident; S.summarizePerformanceEvidence = __split_t.summarizePerformanceEvidence; S.formatInputPerformanceHeadline = __split_t.formatInputPerformanceHeadline; }
{ const __split_t = require('../../lib/resume-client-metrics'); S.RESUME_CLIENT_BEACON_METRICS = __split_t.METRICS; S.ResumeClientMetricRollup = __split_t.ResumeClientMetricRollup; S.sanitizeResumeClientMetric = __split_t.sanitizeResumeClientMetric; }
{ const __split_t = require('../../public/js/terminal-queue-plan'); S.buildTerminalQueuePlan = __split_t.buildTerminalQueuePlan; }
{ const __split_t = require('../../lib/queue-session-image-refs'); S.createQueueSessionImageRefRecorder = __split_t.createQueueSessionImageRefRecorder; }
S.flowControl = require('../../lib/flow-control');
{ const __split_t = require('../../lib/db-owner-worker-client'); S.createDbOwnerWorkerClient = __split_t.createDbOwnerWorkerClient; }
{ const __split_t = require('../../lib/db-owner-op-registry'); S.getDbOwnerDispatchDeclaration = __split_t.getDbOwnerDispatchDeclaration; }
{ const __split_t = require('../../lib/db-owner-failure-rollup'); S.createFailureRollup = __split_t.createFailureRollup; }
// The source of the
// mass-expiry storm — a wedged worker's mass-expiry drain rejects
// thousands of detached owner mutations at once and each used to fire an
// unrated console.error. The detached store mutations share this instance so
// a mass-rejection drain reports as ONE aggregate, not two interleaved storms.
S._detachedOwnerMutationRollup = S.createFailureRollup({ prefix: '[db-owner]' });
// The worker-op domain-routing keystone: `_dal` gives `_runCtmDbWorkerOp` the same flip-aware domain-routing
// decision lib/dal.js's own write() uses, so worker ops dispatched through server.js's
// pinned `_ctmDbWorker` client (not through dal.write()) still reach the correct
// domain's owner-worker once that domain has flipped. `isDomainSplitEnabled` is read
// dynamically (never cached) — see lib/domain-db-paths.js's own module doc for why.
S._dal = require('../../lib/dal');
{ const __split_t = require('../../lib/domain-db-paths'); S._domainSplitEnabled = __split_t.isDomainSplitEnabled; }
{ const __split_t = require('../../lib/domain-split-migration'); S._domainSplitReclaimTimerDelayMs = __split_t.reclaimTimerDelayMs; }
{ const __split_t = require('../../lib/migration-retry-policy'); S.nextMigrationRetryBackoff = __split_t.nextMigrationRetryBackoff; }
{ const __split_t = require('../../lib/media-store'); S.createMediaStore = __split_t.createMediaStore; }
{ const __split_t = require('../../lib/upload-metrics'); S.createUploadMetrics = __split_t.createUploadMetrics; }
{ const __split_t = require('../../lib/image-attachment-timeline'); S.createAttachmentTimeline = __split_t.createAttachmentTimeline; }
{ const __split_t = require('../../lib/journal-lag-alarm'); S.createJournalLagAlarm = __split_t.createJournalLagAlarm; }
{ const __split_t = require('../../lib/image-delivery-canary'); S.createImageDeliveryCanary = __split_t.createImageDeliveryCanary; }
{ const __split_t = require('../../lib/image-delivery-canary-v3'); S.runPoolDeliveryCanary = __split_t.runPoolDeliveryCanary; }
{ const __split_t = require('../../lib/image-upload-canary'); S.createImageUploadCanary = __split_t.createImageUploadCanary; }
{ const __split_t = require('../../lib/upload-diagnostics'); S.computeUploadSeverity = __split_t.computeUploadSeverity; S.uploadEpisodeKey = __split_t.uploadEpisodeKey; S.filterCanaryFromAgeSummary = __split_t.filterCanaryFromAgeSummary; S.markSyntheticTimeline = __split_t.markSyntheticTimeline; }
{ const __split_t = require('../../lib/read-pool-client'); S.createReadPoolClient = __split_t.createReadPoolClient; }
{ const __split_t = require('../../lib/worktree-worker-client'); S.createWorktreeWorkerClient = __split_t.createWorktreeWorkerClient; }
{ const __split_t = require('../../lib/best-of-attempts'); S.createBestOfAttemptService = __split_t.createBestOfAttemptService; S.validateBestOfLaunch = __split_t.validateLaunch; S.classifyBestOfAttemptRuntime = __split_t.classifyAttemptRuntime; }
// The launch decision (mode + argv) as a pure function, so the
// best-of launch shape is testable without requiring this file.
{ const __split_t = require('../../lib/best-of-launch-plan'); S.bestOfLaunchPlan = __split_t.bestOfLaunchPlan; }
{ const __split_t = require('@memda/shared/sqlite-write-lock'); S.getMainThreadWriteEscapeStats = __split_t.getMainThreadWriteEscapeStats; S.setMainThreadWriteEnforcement = __split_t.setMainThreadWriteEnforcement; S.withMainThreadWriteAllowance = __split_t.withMainThreadWriteAllowance; }
S.rowCursorRegistry = require('../../lib/row-cursor-registry');
{ const __split_t = require('../../lib/memda-projection-lag'); S.projectionLagFromCursor = __split_t.projectionLagFromCursor; }
{ const __split_t = require('../../lib/row-cursor-watcher-publication'); S.publishWatcherFileChange = __split_t.publishWatcherFileChange; }
{ const __split_t = require('../../lib/session-image-refs'); S.attachSessionImageRefs = __split_t.attachSessionImageRefs; }
{ const __split_t = require('../../lib/session-image-ref-reader'); S.readSessionImageRefsFromDir = __split_t.readSessionImageRefsFromDir; S.submittedAttachmentReference = __split_t.submittedAttachmentReference; }
{ const __split_t = require('../../lib/session-host-manager'); S.createHeadlessTerminalRouter = __split_t.createHeadlessTerminalRouter; S.createSessionHostManager = __split_t.createSessionHostManager; S.HostedPtyAdapter = __split_t.HostedPtyAdapter; }
{ const __split_t = require('../../lib/process-exit-wait'); S.waitForProcessExit = __split_t.waitForProcessExit; }
{ const __split_t = require('../../lib/host-registry'); S._listHostRecords = __split_t.listHostRecords; S._removeHostRecordFileRaw = __split_t.removeHostRecord; S._unlinkSocketIfWithinRegistryRaw = __split_t.unlinkSocketIfWithinRegistry; S._probeHostAlive = __split_t.probeHostAlive; S._readHostCrashes = __split_t.readHostCrashes; S._recordHostCrash = __split_t.recordHostCrash; S._isProcessAlive = __split_t.isProcessAlive; S._probeHostAliveDetailed = __split_t.probeHostAliveDetailed; }
// Pure crash-cap decision consulted by boot
// reconcile before it probes any registry record for adoption.
{ const __split_t = require('../../lib/host-crash-cap'); S._isHostCrashCapTripped = __split_t.isCrashCapTripped; }
// The readiness ledger
// a live deadline-miss verdict is recorded against (lib/ws/state-sync.js), and
// the revive action it triggers (_reviveUnresponsiveHost, next to
// _shutdownOrphanHost below).
{ const __split_t = require('../../lib/host-health-ledger'); S.createHostHealthLedger = __split_t.createHostHealthLedger; S.readStallFromDataDir = __split_t.readStallFromDataDir; }
{ const __split_t = require('../../lib/host-health-revive'); S.createReviveUnresponsiveHost = __split_t.createReviveUnresponsiveHost; }
// Evacuate first, revive second.
{ const __split_t = require('../../lib/host-threadpool-evacuation'); S.createEvacuateStalledHost = __split_t.createEvacuateStalledHost; S.evacuateStalledAdoptedHosts = __split_t.evacuateStalledAdoptedHosts; }
{ const __split_t = require('../../lib/pty-startup-reservation'); S.createPtyStartupReservation = __split_t.createPtyStartupReservation; S.ptyStartupCommitComplete = __split_t.ptyStartupCommitComplete; }
S.SearchRanking = require('../../session-search-ranking');
S.SessionSearchFusion = require('../../lib/session-search-fusion');
S._serverBootId = crypto.randomUUID();
S._ownerRecovery = undefined;
S._removeHostRecordFile = (dir, id) => S._ownerRecovery?.protectsHost(id) ? Promise.resolve(false) : S._removeHostRecordFileRaw(dir, id);
S._unlinkSocketIfWithinRegistry = (dir, socket) => S._ownerRecovery?.protectsSocket(socket) ? Promise.resolve(false) : S._unlinkSocketIfWithinRegistryRaw(dir, socket);
S._mediaWriteBehindEnabled = process.env.CTM_MEDIA_WRITE_BEHIND !== '0';
S._mediaStore = null;
S._mediaStorePromise = null;
// Assigned once handleAttachImage's dependencies exist
// (see the createImageDeliveryReconciler() call below it). Referenced here only inside
// function bodies invoked after server startup, so the forward reference is safe.
S.imageDeliveryReconciler = null;
// Assigned alongside the reconciler below (before the boot sequence runs). The
// publication owner holds no timers and no store handles; every entry of it is dropped by
// release()/releaseSession()/dispose().
S._draftPublication = null;
// Bounded per-input write-proof registry (see lib/terminal-draft-publication-write-proof.js).
// Assigned next to the publication owner below; released on purge/retirement/teardown/shutdown.
S._imageWriteProofs = null;
S._eventLoopIncidents = S.createEventLoopIncidentStore({ limit: 200 });
S._controlSnapshot = S.createControlSnapshot();
S._loadPressure = S.createLoadPressureController({
  enabled: process.env.CTM_LOAD_SHED !== '0',
  shedThreshold: process.env.CTM_LOAD_SHED_THRESHOLD,
  pauseThreshold: process.env.CTM_LOAD_PAUSE_THRESHOLD,
  hysteresisMs: process.env.CTM_LOAD_SHED_HYSTERESIS_MS,
  minimumProgressMs: process.env.CTM_RECOVERY_MIN_PROGRESS_MS,
});
S._recoverySchedulingPolicy = S.createRecoverySchedulingPolicy({
  consumeMinimumProgressToken: () => S._loadPressure.consumeBatchToken(),
});
S._degradedOperations = S.createDegradedOperationRegistry({ maxOps: 128 });
S._stateSyncClientLedger = S.createClientStateSyncLedger({ limit: 1000 });
S._typingInteractionTelemetryEnabled = process.env.CTM_TYPING_E2E_TELEMETRY !== '0';
S._typingInteractionTracingEnabled = S._typingInteractionTelemetryEnabled;
S._typingInteractionTraces = S.createTypingInteractionTraceStore({
  limit: 512,
  publicLimit: 128,
  ttlMs: 60_000,
  getRollupExtras: () => S.buildRollupExtras(S._loadPressure.getStatus()), // report-only
  mainSpansForWindow: (startMs, endMs) => resumeLifecycle._mainSpansForWindow(startMs, endMs), // report-only
  // Persist the
  // keystroke-to-paint distribution past the 60s in-memory ring. _eventLoopIncidents is
  // resolved lazily here (this callback only ever runs later, on the flush timer below) even
  // though it happens to be defined above this line already -- same defensive pattern as the
  // other forward-referencing closures in this block (recordSessionDiagnostic itself is a
  // hoisted function declaration further below).
  onRollup: (r) => {
    const _ml = S._eventLoopIncidents?.summarize({ startedAt: r.minuteStartedAt, endedAt: r.minuteStartedAt + 60_000 }) || {};
    return wsOutbound.recordSessionDiagnostic(r.sessionId, 'typing-latency-rollup', { ...r,
      eventLoopMaxMs: Number(_ml.topOp?.maxMs || 0), mainLoopBlockedMs: Number(_ml.blockedMs || 0), mainLoopBusyMs: Number(_ml.busyMs || 0),
      mainLoopDeschedMs: Number(_ml.deschedMs || 0), mainLoopTopOp: _ml.topOp || null });
  },
  // The stage vector
  // for a slow-or-dropped keystroke, persisted past the store's own 60s ring (report-only).
  onSlow: (r) => wsOutbound.recordSessionDiagnostic(r.sessionId, 'typing-interaction-slow', r),
});
// Same 60s cadence the store's own TTL pruning already runs at (see prune() inside
// lib/typing-interaction-trace.js, invoked from flushRollups() itself) -- one timer, not a
// second watchdog.
S._perfTracker.namedInterval('timer:typing-latency-rollup-flush', () => {
  try { S._typingInteractionTraces.flushRollups(); } catch (e) { S.errorSink.report('typing-latency-rollup-flush-failed', e); }
}, 60_000).unref?.();
S._visibleRevisionWatchdogEnabled = process.env.CTM_VISIBLE_REVISION_WATCHDOG !== '0';
S._visibleRevisionWatchdog = S.createVisibleRevisionWatchdog();
// Coalesce marginal-miss visible-revision-stall telemetry (boundaryAgeMs <
// MARGINAL_MISS_THRESHOLD_MS) into one row per session per window; genuine misses still get
// their immediate row. Flag-off (CTM_VRS_COALESCE='0') restores today's one-row-per-incident
// behavior for every incident, marginal or not. recordSessionDiagnostic is a hoisted function
// DECLARATION defined further below, so referencing it in this closure — textually above its
// own definition — is safe: the closure is only ever INVOKED later, after module init
// finishes (same precedent as _sessionDiagnosticCoalescer's own emit callback).
S._vrsCoalesceEnabled = require('../../lib/env-flags').boolFlag('CTM_VRS_COALESCE', true);
S._visibleRevisionMarginalCoalescer = S.createVisibleRevisionMarginalCoalescer({
  emit: (sessionId, details) => wsOutbound.recordSessionDiagnostic(sessionId, 'visible-revision-stall-marginal', details),
  setTimer: (cb, ms) => { const h = setTimeout(cb, ms); h.unref?.(); return h; },
  clearTimer: (h) => clearTimeout(h),
});
