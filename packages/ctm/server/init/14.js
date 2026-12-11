const S = require('../state');
const wsOutbound = require('../parts/01-ws-outbound');
const getMemda = require('../parts/02-get-memda');
const completeRestore = require('../parts/03-complete-restore');
const handleMemda = require('../parts/04-handle-memda');
const pdbOwner = require('../parts/05-db-owner');
const runCtm = require('../parts/06-run-ctm');
const dispatchMobile = require('../parts/07-dispatch-mobile');
const getHeadless = require('../parts/08-get-headless');
const notifyConversation = require('../parts/09-notify-conversation');
const checkpointWal = require('../parts/10-checkpoint-wal');
const remoteTerminal = require('../parts/13-remote-terminal');
S._selectRemoteTerminalChoice = remoteTerminal._selectRemoteTerminalChoice; // The owner-ask decide route's `choose` executor (lib/api/owner-asks.js selectChoice)
const recordRuntime = require('../parts/14-record-runtime');
const recentSession = require('../parts/16-recent-session');
const scheduleRecent = require('../parts/17-schedule-recent');
const psmartRouting = require('../parts/18-smart-routing');
const markServer = require('../parts/19-mark-server');
const apiSession = require('../parts/20-api-session');
const apiSession2 = require('../parts/21-api-session-2');
const loadCursor = require('../parts/22-load-cursor');
const loadMessages = require('../parts/23-load-messages');
const sessionSearch = require('../parts/24-session-search');
const broadcastAnalysis = require('../parts/25-broadcast-analysis');
const recordLifecycle = require('../parts/26-record-lifecycle');
const stateSync = require('../parts/27-state-sync');
const terminalTail = require('../parts/28-terminal-tail');
const providerWaiting = require('../parts/29-provider-waiting');
const waitState = require('../parts/30-wait-state');
const resolveMemda = require('../parts/31-resolve-memda');
const resumeLifecycle = require('../parts/32-resume-lifecycle');
const fireResume = require('../parts/33-fire-resume');
const apiResume = require('../parts/34-api-resume');
const cachedSnapshot = require('../parts/35-cached-snapshot');
const imageDelivery = require('../parts/36-image-delivery');
const executeGeometry = require('../parts/37-execute-geometry');
const handleClient = require('../parts/38-handle-client');
const phandleKill = require('../parts/39-handle-kill');
const smartRouting2 = require('../parts/40-smart-routing-2');
const readStored = require('../parts/41-read-stored');
const pactiveSession = require('../parts/42-active-session');
const indexModel = require('../parts/43-index-model');
const restoreIdentity = require('../parts/45-restore-identity');
const heartbeatToken = require('../parts/46-heartbeat-token');
const sessionPayload = require('../parts/44-session-payload');
const apiInstance = require('../parts/48-api-instance');
const papiCapabilities = require('../parts/50-api-capabilities');
const prestoreTask = require('../parts/53-restore-task');
const startDeferred = require('../parts/54-start-deferred');
const apiDiagnostics2 = require('../parts/59-api-diagnostics-2');
const runBoot = require('../parts/60-run-boot');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const GEOMETRY_OWNER_MIN_HOLD_MS = 10_000;
const CODEX_BULK_INPUT_REDRAW_WINDOW_MS = 5000;
const SESSION_ID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const PROJECT_ENTRY_RE = /^[a-zA-Z0-9._-]+$/;
const IDLE_NOTIFY_DELAY_MS = 5000;
const MEMDA_TRANSPORT_LOST_SUMMARY =
  'Lost connection to Memda mid-turn. The turn may still be running — check back before retrying.';
const TERMINAL_BOOTSTRAP_ABSOLUTE_LIFETIME_MS = 30_000;
const RENDER_CHURN_WINDOW_MS = 15000;
const RENDER_CHURN_FLASH_THRESHOLD = 3;
// Declarations the moved block needs, copied verbatim from server/init/13.js (same require path, same cached object).
const authorizeWs = require('../parts/11-authorize-ws');
const runtimeDev = require('../parts/15-runtime-dev');
const refreshSession = require('../parts/47-refresh-session');
const restartGuard = require('../parts/52-restart-guard');
// The Memda door guards a NON-owner restart with
// the CTM door's own session snapshot, called as apiRestartCtm does, and scans S.wss (assigned in
// init/07.js) for a live owner socket. Wired here because init/12.js, which configures worktreesApi, is at the size cap.
S.worktreesApi.configureRestartDoor({ restartGuardSnapshot: (opts) => restartGuard._restartGuardSnapshot(Date.now(), opts), wss: S.wss });
const fsp = require('fs/promises');
const QRCode = require('qrcode');
const REMOTE_TERMINAL_SUBMIT_DELAY_MS = 100;
const REMOTE_TERMINAL_SUBMIT_SETTLE_MAX_MS = 600;
const REMOTE_TERMINAL_SUBMIT_SETTLE_QUIET_MS = 80;
const REMOTE_TERMINAL_ENTER_RETRY_MIN_ELAPSED_MS = 1000;
const SELECT_CHOICE_FRAME_GAP_MS = 45;

// The route clusters from misc-ops to the session-stream API, moved here verbatim from
// server/init/13.js (order kept: ).
S.miscopsApi = require('../../lib/api/misc-ops');
S.miscopsApi.configure({
  apiCtmCoopJobsStatus: apiDiagnostics2.apiCtmCoopJobsStatus,
  apiCtmSessionRowsStatus: apiDiagnostics2.apiCtmSessionRowsStatus,
  apiCtmRetireLegacyStores: apiDiagnostics2.apiCtmRetireLegacyStores,
  apiCtmVacuum: apiDiagnostics2.apiCtmVacuum,
  apiHooksGet: apiDiagnostics2.apiHooksGet,
  apiHooksPost: apiDiagnostics2.apiHooksPost,
  apiOtelStatus: apiDiagnostics2.apiOtelStatus,
  apiOtelPromptDismiss: apiDiagnostics2.apiOtelPromptDismiss,
  apiOtelPlanInstall: apiDiagnostics2.apiOtelPlanInstall,
  apiOtelInstall: apiDiagnostics2.apiOtelInstall,
  apiOtelUninstall: apiDiagnostics2.apiOtelUninstall,
  dbModule: S.dbModule,
  apiGetProjects: recentSession.apiGetProjects,
  apiPathSuggest: recentSession.apiPathSuggest,
  apiPathStatus: recentSession.apiPathStatus,
  apiGetRules: recentSession.apiGetRules,
  apiPutRules: recentSession.apiPutRules,
  apiListRules: recentSession.apiListRules,
  apiDeleteHook: refreshSession.apiDeleteHook,
  apiRestartCtm: restartGuard.apiRestartCtm, restartGuardSnapshot: restartGuard._restartGuardSnapshot,
  proxyPreflight: () => S.oauthProxySupervisor.proxyPreflight(), // The live model-proxy verdict
  wss: S.wss,
  clientBuildDiagnosticDetails: S.clientBuildDiagnosticDetails,
  attachedSessionIds: pdbOwner.attachedSessionIds,
  isLocalhost: authorizeWs.isLocalhost,
  isLocalOrVerifiedOwner: (req) => S._microsoftOwnerServer?.isLocalOrVerifiedOwner(req) === true,
  _runCtmDbWorkerOp: runCtm._runCtmDbWorkerOp,
  _clearConversationFreshnessDebt: pdbOwner._clearConversationFreshnessDebt,
  requestTargetedConversationImport: notifyConversation.requestTargetedConversationImport,
  requestConversationImport: notifyConversation.requestConversationImport,
});
S.miscopsApi.register();

// Four small modules -- coding-CLI provider
// OAuth login broker, auto-approver debug, Memda self-healing repair, and
// codex session-store stats/prune. See each module's header for why it's a
// standalone file instead of an extension of an existing one.
S.providersApi = require('../../lib/api/providers');
S.providersApi.configure({ providerLoginBroker: S.providerLoginBroker, readJsonRequestBody: handleMemda.readJsonRequestBody });
S.providersApi.register();
S.approverApi = require('../../lib/api/approver');
S.approverApi.configure({ approverDebugRings: S.approverDebugRings, autoApprovalBuffers: S.autoApprovalBuffers, _approverState: S._approverState, dbModule: S.dbModule });
S.approverApi.register();
S.memdaRepairApi = require('../../lib/api/memda-repair');
S.memdaRepairApi.configure({ memdaRepair: S.memdaRepair });
S.memdaRepairApi.register();
S.codexStoreApi = require('../../lib/api/codex-store');
S.codexStoreApi.configure({
  computeCodexSessionStoreStats: S.computeCodexSessionStoreStats,
  pruneCodexSession: S.pruneCodexSession,
  sendJsonResponse: handleMemda.sendJsonResponse,
  errorSink: S.errorSink,
  readJsonRequestBody: handleMemda.readJsonRequestBody,
});
S.codexStoreApi.register();
S.healthApi = require('../../lib/api/health');
S.healthApi.configure({
  currentInstanceEnvelope: apiInstance._currentInstanceEnvelope,
  getStartedAt: () => S._ctmStartTime,
  now: Date.now,
  dbModule: S.dbModule,
  getStorageBackends: () => S._effectiveStorageBackends,
  errorSink: S.errorSink,
  getErrorRuntimeRollup: () => S._errorSinkRuntimeRollup?.getStatus(),
  headlessWorker: S.headlessWorker,
  getCoopScheduler: () => S._coopScheduler,
});
S.healthApi.register();
// One process-wide runtime.
S._nativeSubagentRuntime = require('../../lib/native-subagent-runtime').createNativeSubagentRuntime({
  getSession: (id) => S.sessions.get(id), listSessions: () => S.sessions.entries(),
  detectAgentType: require('../../lib/agent-capabilities').detectAgentType,
  runReadPoolOp: (op, payload) => runCtm._runReadPoolOp(op, payload), getDbPath: () => S.dbModule.getDbPath(),
  clearStore: require('../../lib/status-background-store').createStore({ dir: path.join(require('../../lib/data-dir').getDataDir(), 'native-subagent-clears') }),
  retainMs: require('../../lib/session-create/delegate-worker').AUTO_CLEAR_AFTER_MS,
  // No new flag: a native sub-agent's
  // wait honours the SAME per-project `.ctm.json` `worker.retainMs` the CTM worker path resolves --
  // through the delegate-worker module's ONE reader (`_retainMsForSession`), never a second parser.
  retainMsForLead: (leadId) => require('../../lib/session-create/delegate-worker')._retainMsForSession({ getSession: S.getSession, findProjectConfig: (cwd) => require('../../lib/project-config').findProjectConfig(cwd) }, leadId),
  bootAtMs: S._ctmStartTime, onChanged: () => heartbeatToken.broadcastSessionList(false, { reason: 'native-subagent-changed' }),
  recordDiagnostic: (id, kind, payload) => wsOutbound.recordSessionDiagnostic(id, kind, payload),
  // The union of every open socket's review tabs, so a native item the owner
  // has open in the reader stays listed past its expiry. Same `ws.reviewing` set lib/ws/lifecycle.js
  // writes; `S.wss` is built earlier in the ladder (server/init/07).
  getReviewKeys: () => { const keys = new Set(); if (S.wss) for (const ws of S.wss.clients) { if (ws.readyState === 1 && ws.reviewing instanceof Set) for (const key of ws.reviewing) keys.add(key); } return keys; },
});
S.ingressApi = require('../../lib/api/ingress');
S.ingressApi.configure({
  sendLivez: refreshSession._sendLivez,
  sendReadyz: refreshSession._sendReadyz,
  isLocalhost: authorizeWs.isLocalhost,
  telemetryReceiver: S.telemetryReceiver,
  observeNativeSubagentHook: (route, payload) => S._nativeSubagentRuntime && S._nativeSubagentRuntime.observeClaudeHook(route, payload),
  observeHookCwd: pactiveSession._observeHookCwd,
  observeWorkspaceActivity: pactiveSession._observeWorkspaceActivity,
  dbModule: S.dbModule,
  delegateWorker: S.delegateWorker,
  recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic, agentMemoryApi: require('../../lib/agent-memory-bootstrap').configureForServer({ S, broadcastAnalysis, wsOutbound, // The ONE live Situation notice, resolved LAZILY through this getter. Eager construction here would install the process-wide compact-boundary listener (lib/situation-notice.js#_subscribeCompaction, which requires lib/runtime-context-truth) during the boot ladder and build the singleton for a process that may never serve a hook; the getter defers both to the first memory-hook request. It resolves the SAME instance the Claude path gets: noticesFor keys the singleton on the dbModule OBJECT, and lib/api/ingress.js passes the same S.dbModule.
    situationNotices: () => require('../../lib/situation-notice').noticesFor({ dbModule: S.dbModule }) }), programPark: require('../../lib/program/park-wiring').buildProgramParkDeps(S, { runReadPoolOp: (op, payload, options) => runCtm._runReadPoolOp(op, payload, options) }), // Configured+registered by the helper, injected here (never re-registered by ingress.register()); park deps ride this same configure line
});
S.ingressApi.register();
{ const __split_t = require('../../lib/microsoft-owner-server'); S.createMicrosoftOwnerServer = __split_t.createMicrosoftOwnerServer; }
S._microsoftOwnerServer = S.createMicrosoftOwnerServer({
  envFlags: require('../../lib/env-flags'),
  dbModule: S.dbModule,
  instanceIdentityAccess: S._instanceIdentityAccess,
  runReadPoolOp: runCtm._runReadPoolOp,
  runDbOwnerOp: runCtm._runCtmDbWorkerOp,
  legacyAuthenticate: authorizeWs._legacyAuthContextForRequest,
  isLocalhost: authorizeWs.isLocalhost,
  now: Date.now,
  readJsonRequestBody: handleMemda.readJsonRequestBody,
  sendJsonResponse: handleMemda.sendJsonResponse,
  errorSink: S.errorSink,
  publicAuthClientKey: (req) => req?.socket?.remoteAddress || '',
  purgeOwnerTickets: S._purgeWsAuthTicketsForOwnerSessionIds,
  authRateLimiter: S.authRateLimiter,
  rateLimitDecision: authorizeWs._rateLimitDecision,
  shouldRecordIpAuthFailure: S.shouldRecordIpAuthFailure,
  auditAuthDecision: authorizeWs._auditAuthDecision,
  wsSend: wsOutbound._wsSend,
  audit: require('../../lib/owner-auth-audit').createOwnerLifecycleAudit(authorizeWs._auditAuthDecision),
});
S._microsoftOwnerRuntime = S._microsoftOwnerServer.runtime;
// handleRemoteApi, _sendRemoteTerminalSubmission,
// _selectRemoteTerminalChoiceBody and _observeRemoteSubmission moved VERBATIM to lib/api/remote-sessions.js.
// Per-function deps, the require/getter rationale and the two rule 1 escape hatches live in that header.
S.remoteSessionsApi = require('../../lib/api/remote-sessions');
// The phone's
// terminal-size BORROW. Created HERE -- before the three configure() calls that consume it (the
// relay's screen-input table below, the geometry authority handler at `_endGeometryBorrow`, and the
// desktop-input wrapper on wsInputApi) -- so one composition site owns the wiring and
// server/parts/38-handle-client.js reaches it as `S.geometryBorrow`, the same seam every other
// cross-part call in that file uses. It never touches the geometry lease.
S.geometryBorrow = require('../../lib/session-geometry-borrow').createGeometryBorrow({
  // Both the borrow write and the restore go through the file's ONE PTY+mirror writer, late-bound so
  // a test that replaces the module export still drives the live one. The `site` is forwarded
  // verbatim: tests/geometry-diagnostic-rows.test.js fails any call to this writer that does
  // not name its caller, and the borrow's two writes name 'geometry-borrow' / 'geometry-borrow-restore'.
  applyPtyResize: (session, sessionId, cols, rows, opts) => handleClient._applyPrimaryPtyResize(
    session, sessionId, cols, rows, { site: (opts && opts.site) || 'geometry-borrow' },
  ),
  now: () => Date.now(),
  // The TTL timer is unref'd, so a held borrow never keeps the process (or a test runner)
  // alive on its own.
  /* deadline-exempt: the 30 s borrow TTL is a standalone deadline owned by lib/session-geometry-borrow.js, not an inner bounded wait derived from a caller budget */
  setTimer: (fn, ms) => { const t = setTimeout(fn, ms); if (t && typeof t.unref === 'function') t.unref(); return t; },
  clearTimer: (t) => clearTimeout(t),
  recordDiagnostic: (...a) => wsOutbound.recordSessionDiagnostic(...a),
});
// A session that exits ends its borrow with NOTHING to put back -- the PTY is gone, so a
// restore would be a write to a dead fd. The TTL timer is the backstop for the teardown paths that
// destroy a session without emitting this event (see the module header).
S.sessionEvents.on('session:exited', ({ id }) => {
  const sessionId = String(id || '');
  const session = sessionId ? S.getSession(sessionId) : null;
  if (session) S.geometryBorrow.end(session, sessionId, 'session-exit');
});
S.remoteSessionsApi.configure({
  QRCode, REMOTE_SUBMISSION_FINAL_STATUSES: S.REMOTE_SUBMISSION_FINAL_STATUSES, REMOTE_SUBMISSION_OBSERVE_DELAYS_MS: S.REMOTE_SUBMISSION_OBSERVE_DELAYS_MS, REMOTE_TERMINAL_ENTER_RETRY_MIN_ELAPSED_MS, REMOTE_TERMINAL_SUBMIT_DELAY_MS, REMOTE_TERMINAL_SUBMIT_SETTLE_MAX_MS, REMOTE_TERMINAL_SUBMIT_SETTLE_QUIET_MS, SELECT_CHOICE_FRAME_GAP_MS, _activateDeferredSession: recordRuntime._activateDeferredSession, _cancelMemdaSessionTurn: pactiveSession._cancelMemdaSessionTurn, _createRemoteSubmissionRecord: remoteTerminal._createRemoteSubmissionRecord, _getHeadlessRows: getHeadless._getHeadlessRows,
  _getHeadlessTextRead: getHeadless._getHeadlessTextRead, _getHeadlessViewportRead: getHeadless._getHeadlessViewportRead, _healRemoteSubmissionRows: remoteTerminal._healRemoteSubmissionRows,
  // The two server seams a screen input
  // needs — the viewport read and the tail flush. Late-bound lambdas (the module export is looked up
  // per call), so a test that replaces `getHeadless._getHeadlessScreen` or
  // `terminalTail._scheduleTerminalTailFlush` still drives the handler through this ONE composition
  // site; lib/ may not import server/ (lint/dependency-rules.json).
  _getHeadlessScreen: (...a) => getHeadless._getHeadlessScreen(...a),
  // The borrow instance the relay's `session.screen_geometry` handler drives
  // (lib/api/remote-screen-input.js#screenGeometry). Composed above, so the handler reaches it
  // through the same `_deps` table as the two screen seams -- never a module singleton.
  geometryBorrow: S.geometryBorrow,
  _scheduleTerminalTailFlush: (...a) => terminalTail._scheduleTerminalTailFlush(...a),
  // Resolve the images a submission names and plan their in-place path pastes, or refuse the whole
  // submission when one cannot be placed -- the prompt carries no picture the agent could use, so a
  // silent label drop is not acceptable. Late-bound lambda like the seams above so a test that
  // replaces the module export still drives the handler through this one composition site.
  submissionImagePlan: (...a) => terminalTail._submissionImagePlanForSession(...a),
  // The per-session `agentRequiresReadyPrompt` question, so the screen
  // input's live classifier asks the SAME rule (server/parts/14-record-runtime.js) the tail path asks —
  // a late-bound lambda like the two seams above, so a test may replace the module export.
  _remoteTerminalRequiresReadyPrompt: (...a) => recordRuntime._remoteTerminalRequiresReadyPrompt(...a),_injectSessionInterrupt: remoteTerminal._injectSessionInterrupt, _instanceIdentityAccess: S._instanceIdentityAccess, _isLiveTerminalSession: remoteTerminal._isLiveTerminalSession, _isMemdaChatThreadId: recordRuntime._isMemdaChatThreadId, _isMemdaModelConfigurableSession: smartRouting2._isMemdaModelConfigurableSession, _isWebPromptSubmission: remoteTerminal._isWebPromptSubmission, _mainDbCensus: S._mainDbCensus, _markQueueAutosendDirty: remoteTerminal._markQueueAutosendDirty, _queueAutosendReasonAllowed: (reason) => S.CTM_QUEUE_AUTOSEND_ENABLED && remoteTerminal._queueAutosendReasonAllowed(reason), /* The autosend switch is part of `server_autosend`'s truth -- with CTM_QUEUE_AUTOSEND=0 (S.CTM_QUEUE_AUTOSEND_ENABLED, server/init/06.js) _markQueueAutosendDirty marks nothing dirty, so no reason may answer true; same shape as the markDirty lambda below */ _persistMemdaSessionModelPreference: smartRouting2._persistMemdaSessionModelPreference,
  _providerActivelyGenerating: waitState._providerActivelyGenerating, _readPromptSubmissionByMessageId: remoteTerminal._readPromptSubmissionByMessageId, _recordRuntimeInputAcceptedForSession: recordRuntime._recordRuntimeInputAcceptedForSession, _recordRuntimeInputResultForSession: recordRuntime._recordRuntimeInputResultForSession, _remoteCommandRuntime: S._remoteCommandRuntime, _remoteHostedPairingReady: runtimeDev._remoteHostedPairingReady, _remoteRelayBootInstance: S._remoteRelayBootInstance, _remoteRelayStatusPayload: runtimeDev._remoteRelayStatusPayload, _remoteSessionSummary: runtimeDev._remoteSessionSummary, _remoteSubmissionDurablePromptMatch: remoteTerminal._remoteSubmissionDurablePromptMatch, _remoteSubmissionObservationCurrent: remoteTerminal._remoteSubmissionObservationCurrent, _remoteSubmissionPublic: remoteTerminal._remoteSubmissionPublic,
  _remoteTerminalSubmissionBlocker: recordRuntime._remoteTerminalSubmissionBlocker, _remoteTerminalSubmissionText: remoteTerminal._remoteTerminalSubmissionText, _remoteTerminalSubmissionWritePayload: remoteTerminal._remoteTerminalSubmissionWritePayload, _respondToRemoteApproval: remoteTerminal._respondToRemoteApproval, _resumeChoiceClickRepair: remoteTerminal._resumeChoiceClickRepair, _runtimeInputBaseForSession: recordRuntime._runtimeInputBaseForSession, _runtimeInputFailureResultForError: recordRuntime._runtimeInputFailureResultForError, _scheduleRemoteSubmissionObservation: remoteTerminal._scheduleRemoteSubmissionObservation, _selectRemoteTerminalChoice: remoteTerminal._selectRemoteTerminalChoice, _selectResumePromptChoice: remoteTerminal._selectResumePromptChoice, _sendRemoteJson: remoteTerminal._sendRemoteJson, _sendRemoteMemdaThreadMessage: recordRuntime._sendRemoteMemdaThreadMessage,
  _snapshotOutputMarker: cachedSnapshot._snapshotOutputMarker, _storeRemoteSubmissionStatus: remoteTerminal._storeRemoteSubmissionStatus, _terminalProcessGeneration: waitState._terminalProcessGeneration, _waitForTerminalRenderSettle: remoteTerminal._waitForTerminalRenderSettle, _memdaModelSelectionForActiveSession: pactiveSession._memdaModelSelectionForActiveSession, _writeLockBusyApiError: getMemda._writeLockBusyApiError, closeWsForDeviceIds: stateSync.closeWsForDeviceIds, dbModule: S.dbModule, emitHumanSubmit: S.emitHumanSubmit, handleInput: imageDelivery.handleInput, handleMemdaMessage: readStored.handleMemdaMessage, mobileAuthStore: S.mobileAuthStore,
  promptSubmissionContract: S.promptSubmissionContract, readMobileJsonBody: S.readMobileJsonBody, recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic,
  // The OWNER-ROUTING choke point — a
  // phone command (and its status read) for a session a BOX owns is answered by that box, through the
  // one module lib/phone-owner-route.js (never a per-verb proxy).
  phoneOwnerRoute: require('../../lib/phone-owner-route'), remoteRelayProtocol: S.remoteRelayProtocol, remoteRelayStore: S.remoteRelayStore, remoteSubmissionObserver: S.remoteSubmissionObserver, remoteTerminalTarget: S.remoteTerminalTarget, requestOrigin: S.requestOrigin, rootDeliveryRuntime: S.rootDeliveryRuntime, rootTerminalInputGateway: S.rootTerminalInputGateway, sessions: S.sessions, stripAnsi: terminalTail.stripAnsi,
  submissionAck: S.submissionAck, telemetry: S.telemetry, terminalChoice: S.terminalChoice, terminalComposerState: S.terminalComposerState, memdaClient: S.memdaClient, isAcpSession: S.isAcpSession, deliverAcpSubmission: (args) => { const live = S.sessions.get(args.sessionId); return live ? S.dshPromptLane.deliverAcp(live, args) : { ok: false, error: 'session_not_found' }; }, // The ACP prompt lane the desktop already drives (`deliverTerminal` @ createRootPromptFlow), reached by sessionId so the phone's sendSessionMessage can use it too.
  get _ownerRecovery() { return S._ownerRecovery; },
});
S.accessApi = require('../../lib/api/access');
{ const __split_t = require('../../lib/domain-split-health-probe'); S.runDomainSplitHealthProbe = __split_t.runDomainSplitHealthProbe; }
S.accessApi.configure({
  runtimeEventBuffer: () => S._runtimeEventBuffer, // POST /api/phone/return-receipt writes its row through the one runtime-event buffer (lib/runtime-event-buffer.js), never raw SQL; the same buffer db_integrity_check uses.
  getStorageShadowStatsPayload: handleMemda.getStorageShadowStatsPayload,
  sendJsonResponse: handleMemda.sendJsonResponse,
  runDomainSplitHealthProbe: S.runDomainSplitHealthProbe,
  getDbPath: () => S.dbModule.getDbPath(),
  getBackupDir: () => S.dbModule.getBackupDir(),
  createWsAuthTicket: authorizeWs._createWsAuthTicket,
  getTokenFromCookie: authorizeWs.getTokenFromCookie,
  tokenCookie: S.tokenCookie,
  requestIsHttpsForMobileAuth: S.requestIsHttpsForMobileAuth,
  publicAuthContext: S.publicAuthContext,
  instanceManifestPayload: apiInstance.instanceManifestPayload,
  phoneAccessHealthPayload: runtimeDev._phoneAccessHealthPayload,
  phoneAccessAdminHealthPayload: runtimeDev._phoneAccessAdminHealthPayload,
  listHttpAuthRules: S.listHttpAuthRules,
  listWsAuthRules: S.listWsAuthRules,
  handleMobileAuthApi: S.handleMobileAuthApi,
  mobileAuthContext: (req) => ({
    db: S.dbModule.getDb(),
    auth: req.ctmAuth,
    readStore: runCtm._readMobileAuthStore,
    validatePairingOrigin: stateSync._validatePairingOriginHealth,
    connectedDeviceIds: stateSync.connectedDeviceIdsSnapshot,
    // ROTATION/REVOCATION CLOSES EVERY PEER TYPE. This door serves the same
    // five revocation calls lib/mobile-auth-api.js makes (revoke-all, device PATCH/DELETE, revoke-self,
    // duplicate-token cleanup), so it attaches the SAME closure server/parts/11-authorize-ws.js's own
    // `handleMobileAuthApi` call uses: the device door's own by-id closure first (it purges the
    // outstanding WS tickets), then the ONE credential sweep over every authenticated socket — the
    // phone's device token AND each peer type the revocation invalidated.
    onDeviceRevoked: authorizeWs.onDeviceRevokedClosure(stateSync.closeWsForDeviceIds),
  }),
  handleMobilePushApi: S.handleMobilePushApi,
  mobilePushContext: (req) => ({
    db: S.dbModule.getDb(),
    auth: req.ctmAuth,
    dispatcher: S.mobileNotifications,
  }),
  handleRemoteApi: S.remoteSessionsApi.handleRemoteApi,
  endApiDispatchError: getMemda._endApiDispatchError,
});
S.accessApi.register();
// The access-methods routes:
// the access-methods surface — the READ descriptor AND the four WRITE routes.
// Registered here (not server/init/13.js, which sits AT the 1,500-line file-size cap) beside the other
// lib/api registrations. Every route is machine-routed (?machine= / X-CTM-Machine) through
// lib/remote-machine-proxy.js, whose PROXIED_ROUTES lists the same five rows; `S` supplies the
// descriptor readers and `sendJsonResponse` the JSON writer, mirroring this file's
// `S.xApi.configure({...}); S.xApi.register()`.
{
  const __am = require('../../lib/api/access-methods');
  const __amLib = require('../../lib/access-methods');
  const __amApplyLib = require('../../lib/access-methods-apply');
  const __amForwardsLib = require('../../lib/access-methods-forwards');
  const __amRouter = require('../../lib/api-router');
  // The write side, wired with the REAL homes. The dev-tunnel seam is the two
  // lib/microsoft-dev-tunnel-setup functions lib/api/setup-network.js drives with the same
  // `{configDir, port}` options (its start/stop routes at lib/api/setup-network.js:377/:563); the
  // ssh-forward adapter is createForwardsAdapter; the relay toggle is the in-process plugin adapter
  // (dispatchPluginRoute accepts a synthetic in-process request). `prefs` is the access-methods
  // store (server/init/06.js), so `lan_listener`/`mdns` own their own ledger rows.
  const devTunnel = {
    start: () => S.applyMicrosoftDevTunnelSetup({}, { configDir: S.CONFIG_DIR, port: S.PORT }),
    stop: () => S.stopMicrosoftDevTunnel({ configDir: S.CONFIG_DIR, port: S.PORT }),
  };
  const accessMethodsApply = __amApplyLib.createAccessMethodsApply({
    prefs: S.accessMethodPrefs,
    machineSelf: S.machineSelfStore || require('../../lib/machine-self'),
    writeEnvTransportConfig: S.writeEnvTransportConfig,
    devTunnel,
    relay: __amApplyLib.createInProcessPluginAdapter({ dispatchPluginRoute: __amRouter.dispatchPluginRoute }),
    forwards: __amForwardsLib.createForwardsAdapter({}),
    buildAccessMethods: () => __amLib.buildAccessMethods(__amLib.createDefaultAccessMethodDeps(S)),
  });
  // A self-revert armed before a restart survives it — re-arm every pending revert now, for
  // the time remaining (lib/access-methods-apply.js `rearmPendingReverts`).
  accessMethodsApply.rearmPendingReverts();
  S.accessMethodsApi = __am;
  __am.configure({
    S,
    sendJsonResponse: handleMemda.sendJsonResponse,
    readJsonRequestBody: handleMemda.readJsonRequestBody,
    remoteMachineProxy: require('../../lib/remote-machine-proxy'),
    accessMethodsApply,
  });
  __am.register();
}
S.permissionsApi = require('../../lib/api/permissions');
S.permissionsApi.configure({
  buildPermissionBridgeDoctor: S._buildPermissionBridgeDoctorWithRuntimeEvidence,
  // handleDecline writes the box-local DECLINE through this service. Lazy, because
  // `S.permissionsService` is created in server/parts/50-api-capabilities.js (required before this
  // file) and the accessor keeps the read at request time, same as the sibling routes.
  permissionsService: () => S.permissionsService,
  isLocalOrVerifiedOwner: (req) => S._microsoftOwnerServer?.isLocalOrVerifiedOwner(req) === true,
  sendJsonResponse: handleMemda.sendJsonResponse,
  readJsonRequestBody: handleMemda.readJsonRequestBody,
  getSession: S.getSession,
  sessionOwnerDecisionAsync: apiInstance._sessionOwnerDecisionAsync,
  ownerDecisionInvalidRequest: apiInstance._ownerDecisionInvalidRequest,
  emitOwnerMismatchDiagnostic: apiInstance._emitOwnerMismatchDiagnostic,
  permissionResolutionCoordinator: S.permissionResolutionCoordinator,
  resolveMemdaApprovalLifecycle: S.resolveMemdaApprovalLifecycle,
  dbModule: S.dbModule,
  runtimeApprovals: S.runtimeApprovals,
  broadcastMemdaPermissionReceipt: pactiveSession._broadcastMemdaPermissionReceipt,
  controlSnapshot: S._controlSnapshot,
  evaluateMemdaActionPlan: S.evaluateMemdaActionPlan,
  approvalAgent: S.approvalAgent,
  actionCommand: S.actionCommand,
  applyMemdaPlanRollout: S.applyMemdaPlanRollout,
  broadcastDataChanged: sessionPayload.broadcastDataChanged,
  now: Date.now,
  findLiveSessionByAnyId: broadcastAnalysis.findLiveSessionByAnyId,
  approvalHook: S.approvalHook,
  resolveClaudeApprovalHookResponse: S.resolveClaudeApprovalHookResponse,
  env: process.env,
  observeSessionCwd: pactiveSession._observeSessionCwd,
  markServerSessionHookActivity: markServer._markServerSessionHookActivity,
  parkHookApproval: waitState._parkHookApproval,
  recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic,
  approvalSelfAdapt: S.approvalSelfAdapt,
  logError: (...args) => console.error(...args),
  logWarn: (...args) => console.warn(...args),
  logInfo: (...args) => console.log(...args),
});
S.permissionsApi.register();
S.staticApi = require('../../lib/api/static');
S.staticApi.configure({
  setup: S.setup,
  documentReview: S.documentReview,
  resolveStaticAssetBytes: authorizeWs._resolveStaticAssetBytes,
  // Async resolver for a path the boot snapshot does not retain.
  resolveLazyStaticAsset: (requestAssetPath) => S._bootStaticAssets.resolveAsset(requestAssetPath),
  classicStaticCapture: require('../../lib/classic-static-capture').createClassicStaticCapture({
    publicRoot: path.join(S.__dirname, 'public'),
    boot: S._bootStaticAssets,
    liveReload: S.INSTANCE_TAG !== 'primary' && S.CTM_STATIC_LIVE_RELOAD_ENABLED,
  }),
  pathModule: path,
  mimeTypes: S.MIME_TYPES,
  resolveStaticResponseHead: S.resolveStaticResponseHead,
  // The validator identity is the overlay-aware boot identity (S._staticAssetIdentity,
  // server/init/01.js) — with no overlay it is S._bootStaticAssets.identity verbatim.
  staticIdentity: S._staticAssetIdentity,
  staticLiveReload: S.INSTANCE_TAG !== 'primary' && S.CTM_STATIC_LIVE_RELOAD_ENABLED,
  // overlay-first, so every consumer of the boot lookup (the classic-entry marker check and
  // the live-reload bootEntry comparison) agrees with _resolveStaticAssetBytes about which bytes
  // this path serves.
  bootStaticAsset: (requestAssetPath) => S._overlayStaticAssets?.get(requestAssetPath)
    || S._bootStaticAssets.get(requestAssetPath),
  crypto,
  applySecurityHeaders: S.applySecurityHeaders,
  guardDesktopEntry: (req, res, url) => S._microsoftOwnerRuntime.guardDesktopEntry(req, res, url),
  desktopTemplateConfig: () => ({
    agentUiFlags: S.resolveAgentUiFlags(process.env),
    lifecycleFlags: { prewarm: S._lifecycleConfig.prewarm },
    inputLatencyTelemetry: S._typingInteractionTelemetryEnabled,
    renderTest: !!S.serverConfig.get('CTM_TEST_DIAGNOSTICS'),
    codexDraftScan: process.env.CTM_CODEX_DRAFT_SCAN !== '0',
    codexDraftScanMs: Math.max(50, Number(process.env.CTM_CODEX_DRAFT_SCAN_MS) || 250),
    backgroundOutputLane: process.env.CTM_BACKGROUND_OUTPUT_LANE !== '0',
    statusStripBudget: process.env.CTM_STATUS_STRIP_BUDGET !== '0',
    memdaPlainStatusCopy: process.env.CTM_MEMDA_PLAIN_STATUS_COPY !== '0',
    memdaActivityRenderDedup: process.env.CTM_MEMDA_ACTIVITY_RENDER_DEDUP !== '0',
    memdaActivityHeaderCopy: process.env.CTM_MEMDA_ACTIVITY_HEADER_COPY !== '0',
    memdaLiveNarrationBubble: process.env.CTM_MEMDA_LIVE_NARRATION_BUBBLE !== '0',
    reviewEmptyNotTerminal: process.env.CTM_REVIEW_EMPTY_NOT_TERMINAL !== '0',
    codingAgentWorkflowRoutingEnabled: S.resolveWorkflowRoutingPolicy(process.env).codingAgents,
  }),
});
S.staticApi.register();
S.sessionStreamApi = require('../../lib/api/session-stream');
S.sessionStreamApi.configure({
  serverConfig: S.serverConfig,
  getSession: S.getSession,
  getSessionStream: () => S._sessionStream,
  getSessionCapture: () => S._sessionCapture,
  sendJsonResponse: handleMemda.sendJsonResponse,
  readJsonRequestBody: handleMemda.readJsonRequestBody,
  realpath: fsp.realpath,
  runReadPoolOp: runCtm._runReadPoolOp,
  dbModule: S.dbModule,
  sessionDiagnostics: S.sessionDiagnostics,
  sessionGeometryDiagnosticSnapshot: wsOutbound._sessionGeometryDiagnosticSnapshot,
  resolveSessionTimelineIdentity: apiSession._resolveSessionTimelineIdentity,
  hotSummaryForSession: apiSession._hotSummaryForSession,
  fetchSessionConversationMetaOffThread: apiSession2._fetchSessionConversationMetaOffThread,
  fetchSessionSummaryPageOffThread: apiSession2._fetchSessionSummaryPageOffThread,
  publicTimelineIdentity: apiSession._publicTimelineIdentity,
  warn: (message) => console.warn(message),
});
S.sessionStreamApi.register();

require('../../lib/server-api-model-bridge-wiring').wireServerApiModelBridge({
  S, handleMemda, getMemda, sessionPayload, wsOutbound, pdbOwner, runCtm,
  waitState, apiInstance, recordLifecycle, startDeferred, markServer,
  completeRestore, getHeadless, terminalTail,
  getConversationMigrationControlDir: () => {
    const dataDir = require('../../lib/data-dir').getDataDir();
    return path.resolve(process.env.CTM_CONVERSATION_MIGRATION_CONTROL_DIR
      || path.join(dataDir, '.conversation-storage-v2'));
  },
});
S.sessionMessagesApi = require('../../lib/api/session-messages');
S.sessionsApi = require('../../lib/api/sessions');
S.attachGeometry = require('../../lib/terminal-attach-geometry');
S.sessionAttachApi = require('../../lib/api/session-attach');
// GitHub session selection:
// the GitHub session-selector composition root and the EXISTING mirror-session forwarder it hands
// to the two selector routes. Both are plain modules here; the factory itself is inert.
const githubSessionWiring = require('../../lib/github-session-wiring');
const githubSessionForward = require('../../lib/remote-session-forward');
// The phone-auth routes + the coordinator pull loop (lib/api/phone-auth.js);
// booted here, after 13.js configured population + hub-role, because 13.js is at its line cap.
S.phoneAuthPull = require('../../lib/api/phone-auth').bootPhoneAuth(S, handleMemda);
S.populationConfiguration.configure({ afterChanged: () => { S.phoneAuthPull?.tick().catch(() => { /* expected: the next 60 s tick retries */ }); } });


// The Memda history-serving cluster (handleMemdaHistoryRequest,
// _sendMemdaSessionHistory, _sendMemdaHistoryReply, _sendMemdaHistoryErrorFrame,
// _memdaHistoryPayload, _memdaHistoryKeyRange, _memdaHistoryForSessionUi,
// _noteMemdaHistoryCursorExpired, _noteMemdaHistoryCatchUp) -- see the module header.
S.memdaHistoryServe = require('../../lib/memda-history-serve');

// The Codex-rollout-history render/compose cluster (_codexRowCandidateIds,
// _sessionHasFocusedViewer, requestRowCursorRepublish, _codexRowHistoryBase,
// _matchingPublishedCodexRollout, _transcriptHistoryProvider, _codexRolloutHistoryActive,
// _codexHistoryRenderCacheEntry, _codexHistoryRenderNull, _codexHistoryRenderInputForBase,
// _runCodexHistoryRenderQueue, _requestCodexHistoryRender, _scheduleCodexHistoryRender,
// _composeCodexRolloutResp) -- see the module header.
S.codexRolloutHistory = require('../../lib/codex-rollout-history');

// The terminal-input-prepared cluster (_handleInputPrepared,
// _wakeDeferredOnInput, _runtimeInputMetadataForDeferredMessage,
// _recordAcceptedInteractiveInputForAnalysis) -- see the module header.
S.terminalInputPrepared = require('../../lib/terminal-input-prepared'); S.ownerHold = require('../../lib/owner-hold').createOwnerHold(); require('../../lib/session-create/human-input-events').humanInputEvents.on('humanSubmit', (id) => S.ownerHold.release(id, 'human_submit')); // The ONE owner-hold instance. The hold is set by lib/terminal-input-prepared.js from the raw input path; the owner's own submit releases it, on the existing humanSubmit bus (lib/session-create/human-input-events.js) -- appended to the terminal-input-prepared line so the file's split-plan statement ranges still pair (no new statement).
S.rootPromptFlow = S.createRootPromptFlow({
  commandRuntime: S._remoteCommandRuntime,
  getDb: () => S.dbModule.getDb(),
  getInstanceId: () => S._instanceIdentityAccess.getCachedInstanceId(),
  runReadPoolOp: (op, payload, options) => runCtm._runReadPoolOp(op, payload, options),
  captureTerminalTarget: (sessionId) => {
    const session = S.sessions.get(sessionId);
    return session ? S.remoteTerminalTarget.captureRemoteTerminalTarget(
      sessionId, session, S.sessions, waitState._terminalProcessGeneration,
    ) : null;
  },
  createSubmissionRecord: (...args) => remoteTerminal._createRemoteSubmissionRecord(...args),
  runtimeInputBase: (...args) => recordRuntime._runtimeInputBaseForSession(...args),
  recordRuntimeAccepted: (...args) => recordRuntime._recordRuntimeInputAcceptedForSession(...args),
  preflight: S.dshPromptLane.wrapPreflight((sessionId, session, text) => recordRuntime._remoteTerminalSubmissionBlocker(sessionId, session, Date.now(), { text })),
  buildWritePayload: (session, text) => remoteTerminal._remoteTerminalSubmissionWritePayload(session, text),
  // The ACP prompt seam — a dsh session is driven by dshPromptLane; every other session reaches the PTY deliverer unchanged.
  deliverTerminal: S.dshPromptLane.wrapDeliver(({ auth, permit, sessionId, text, parentReceiptId, source, attachments }) =>
    S.remoteSessionsApi._sendRemoteTerminalSubmission({ ctmAuth: auth }, sessionId, text, {
      messageId: parentReceiptId,
      runtimeInputId: `web:${parentReceiptId}`,
      messageType: 'web.submit_prompt',
      source,
      action: 'submit-prompt',
      body: { attachments },
      runtimeInputPreRecorded: true,
      remoteSubmissionPreRecorded: true,
      confirmDelivery: true,
      rootDeliveryPermit: permit,
    })),
  storeStatus: (...args) => remoteTerminal._storeRemoteSubmissionStatus(...args),
  // The replay branch's read-only durable-turn check, wired to the same
  // provider-transcript matcher the delivery observer uses (_remoteSubmissionDurablePromptMatch
  // delegates to S._remoteSubmissionDurability.match, initialised in server/init/06). One-shot,
  // lifetime-free: it grants no delivery authority and writes nothing itself.
  confirmDurablePrompt: (sessionId, text, options) => S._remoteSubmissionDurability.match(sessionId, text, { ...options, timestampToleranceMs: 120000 }),
  markUnresolved: (databaseHandle, row, details) => S.remoteRelayStore.updateRemoteSubmission(
    databaseHandle, row.message_id, {
      status: 'needs_attention',
      result: { ...(row.result && typeof row.result === 'object' ? row.result : {}), ...details },
    }, Date.now(),
  ),
  sendWsJson: (ws, frame) => terminalTail._sendWsJsonBounded(ws, frame),
  reportDiagnostic: ({ phase, code, sessionId, clientMessageId, returnedRecordConfirmed, canonicalRecordConfirmed,
    recordFieldsMatch, errorKind, sourceFile, sourceLine, nativeHandleOpen, nativeHandleClosed, failureClass }) =>
    wsOutbound.recordSessionDiagnostic('__host__', 'root-prompt-flow-suppressed-failure', {
      phase, code, sessionId, clientMessageId, returnedRecordConfirmed, canonicalRecordConfirmed, recordFieldsMatch,
      errorKind, sourceFile, sourceLine, nativeHandleOpen, nativeHandleClosed, failureClass,
    }),
  markDirty: (sessionId, reason) => {
    if (S.CTM_QUEUE_AUTOSEND_ENABLED && sessionId && remoteTerminal._queueAutosendReasonAllowed(reason)) {
      S._queueAutosendDirtySessions.add(sessionId);
    }
  },
  maxPromptBytes: S.CTM_SUBMIT_PROMPT_MAX_BYTES,
});
// The session-messages module's configure() seam -- declared here, after
// every dep it reads has been initialized (same TDZ-safe placement as sessionsApi.configure()
// below). Mutable module state is injected as getters, never copied.
S.sessionMessagesApi.configure({
  CTM_PROMPT_INDEX_RESOLVE_IN_WORKER: S.CTM_PROMPT_INDEX_RESOLVE_IN_WORKER, CTM_RECENT_SERIALIZE_CACHE_ENABLED: S.CTM_RECENT_SERIALIZE_CACHE_ENABLED, CTM_SEARCH_SEMANTIC_MIN_LEXICAL_RESULTS: S.CTM_SEARCH_SEMANTIC_MIN_LEXICAL_RESULTS,
  HOSTNAME: S.HOSTNAME, LARGE_SESSION_TAIL_READ_BYTES: S.LARGE_SESSION_TAIL_READ_BYTES, SESSION_ID_RE, SessionSearchUtils: S.SessionSearchUtils, _RECENT_SERIALIZE_CACHE_TTL_MS: S._RECENT_SERIALIZE_CACHE_TTL_MS,
  _RECENT_SESSIONS_CACHE_TTL: S._RECENT_SESSIONS_CACHE_TTL, _RESPONSE_CONTRACT_RANGE_METRICS: S._RESPONSE_CONTRACT_RANGE_METRICS, _RESPONSE_CONTRACT_STATUS: S._RESPONSE_CONTRACT_STATUS,
  _RESPONSE_HISTORY_TIMING: S._RESPONSE_HISTORY_TIMING, _analysisFtsSearchRows: sessionSearch._analysisFtsSearchRows, _apiAgentSessionsFromDbRow: recentSession._apiAgentSessionsFromDbRow,
  _applySessionMessageExclusionsFromRows: loadCursor._applySessionMessageExclusionsFromRows, _buildConversationPageV4OffThread: apiSession2._buildConversationPageV4OffThread, _buildSearchSessionMap: recentSession._buildSearchSessionMap,
  _buildSessionMessagesPageResponseFromRowsOffThread: apiSession2._buildSessionMessagesPageResponseFromRowsOffThread, _canonicalSearchSessionId: recentSession._canonicalSearchSessionId,
  _catchUpTranscriptStoreForSession: apiSession._catchUpTranscriptStoreForSession, _computeUserPromptIndexOffThread: apiSession2._computeUserPromptIndexOffThread, _controlSnapshot: S._controlSnapshot, _convFailSoftEnabled: apiSession2._convFailSoftEnabled,
  _dedupeRecentSessionsByCanonicalId: recentSession._dedupeRecentSessionsByCanonicalId, _dedupeSearchRows: sessionSearch._dedupeSearchRows, _emptySessionSearchResponse: sessionSearch._emptySessionSearchResponse, _focusConversationRecovery: getHeadless._focusConversationRecovery,
  _getCachedStarredSessionIds: scheduleRecent._getCachedStarredSessionIds, _groupMessageResults: sessionSearch._groupMessageResults, _inRestoreStorm: scheduleRecent._inRestoreStorm, _isProviderChildAgentRow: recentSession._isProviderChildAgentRow,
  _isProviderChildSessionRow: recentSession._isProviderChildSessionRow, _kickUiRowMissImport: apiSession2._kickUiRowMissImport, _likeSearchMetadata: sessionSearch._likeSearchMetadata, _loadPersistedRecentSessionsCache: scheduleRecent._loadPersistedRecentSessionsCache,
  _loadSearchCorpusSessions: sessionSearch._loadSearchCorpusSessions, _loadSessionMessageExclusionsOffThread: loadCursor._loadSessionMessageExclusionsOffThread, _mainTranscriptReads: S._mainTranscriptReads, _mergeSearchSources: sessionSearch._mergeSearchSources,
  _mergeSessionMessagesWithStreamTail: apiSession._mergeSessionMessagesWithStreamTail, _messageIndexPromptSourceIds: apiSession2._messageIndexPromptSourceIds, _peekSessionMessageExclusionsMemo: loadCursor._peekSessionMessageExclusionsMemo,
  _perfTracker: S._perfTracker, _primaryApiAgentSession: recentSession._primaryApiAgentSession, _promptRowsFreshness: apiSession2._promptRowsFreshness, _promptSummaryFromMessages: apiSession2._promptSummaryFromMessages,
  _queueConversationCatchUpIfNeeded: loadCursor._queueConversationCatchUpIfNeeded, _readSessionCatalogOffThread: scheduleRecent._readSessionCatalogOffThread, _readSessionCatalogProviderOffThread: require('../../lib/session-catalog-provider-read').createSessionCatalogProviderReader({ runReadPoolOp: (op, payload, options) => runCtm._runReadPoolOp(op, payload, options), getDbPath: () => S.dbModule.getDbPath() }), _recentSessionActivityMs: recentSession._recentSessionActivityMs,
  _recentSessionFromDbRow: recentSession._recentSessionFromDbRow, get _recentSessionRowsMapCache() { return S._recentSessionRowsMapCache; },
  get _recentSessionsCache() { return S._recentSessionsCache; },
  get _recentSessionsCacheTime() { return S._recentSessionsCacheTime; },
  get _recentSessionsPersistLoaded() { return S._recentSessionsPersistLoaded; },
  set _recentSessionsPersistLoaded(value) { S._recentSessionsPersistLoaded = value; },
  get _recentSessionsSerializedCache() { return S._recentSessionsSerializedCache; },
  set _recentSessionsSerializedCache(value) { S._recentSessionsSerializedCache = value; },
  _recentTranscriptPathsForRows: recentSession._recentTranscriptPathsForRows, _resolveAllSessionFilesOffThread: loadMessages._resolveAllSessionFilesOffThread, _resolveCanonicalRowSources: loadCursor._resolveCanonicalRowSources,
  _scheduleRecentSessionsFullRescan: scheduleRecent._scheduleRecentSessionsFullRescan, _scheduleRecentSessionsRebuild: scheduleRecent._scheduleRecentSessionsRebuild, _scoreTranscriptEventFtsRows: sessionSearch._scoreTranscriptEventFtsRows,
  _searchResultTitleFields: sessionSearch._searchResultTitleFields, _searchSessionFtsCorpusOffThread: sessionSearch._searchSessionFtsCorpusOffThread, _semanticSessionSearch: sessionSearch._semanticSessionSearch, _sessionCatalogForSearch: scheduleRecent._sessionCatalogForSearch,
  _sessionHasCodexMessageSource: loadCursor._sessionHasCodexMessageSource, _sessionMessageRowsHwmOffThread: apiSession2._sessionMessageRowsHwmOffThread, _sessionMessagesForegroundBreaker: S._sessionMessagesForegroundBreaker,
  _sessionReferenceSearch: sessionSearch._sessionReferenceSearch, _sessionRowsFreshnessForSource: loadCursor._sessionRowsFreshnessForSource, _sessionSearchPlan: sessionSearch._sessionSearchPlan, _shouldIncludeDbOnlyRecentSession: recentSession._shouldIncludeDbOnlyRecentSession,
  _skippedSessionSearchSemanticStatus: sessionSearch._skippedSessionSearchSemanticStatus, _sourceWithStreamTail: apiSession._sourceWithStreamTail, _standupStatusText: psmartRouting._standupStatusText,
  get _starredIdsCacheAt() { return S._starredIdsCacheAt; }, _memdaHistoryHttpCorrelationFromUrl: S._memdaHistoryHttpCorrelationFromUrl, callClaudeAsync: broadcastAnalysis.callClaudeAsync, callBackgroundLlm: broadcastAnalysis.callClaudeAsync, runReadPoolOp: (op, payload, options) => runCtm._runReadPoolOp(op, payload, options),
  cleanFirstMessage: S.cleanFirstMessage, dbModule: S.dbModule, dbRowAgentSessionIds: recentSession.dbRowAgentSessionIds, getSession: S.getSession, isCtmInternalSession: recentSession.isCtmInternalSession, isHumanPromptCandidate: S.isHumanPromptCandidate,
  maxUserMsgCount: sessionSearch.maxUserMsgCount, persistTitleStatus: broadcastAnalysis.persistTitleStatus, promptIdentityKey: S.promptIdentityKey, remoteMachineCatalog: S.remoteMachineCatalog, requestConversationImport: notifyConversation.requestConversationImport,
  sessionEmpty: S.sessionEmpty, streamEventToMessage: S.streamEventToMessage, titleGenerationFailureInfo: broadcastAnalysis.titleGenerationFailureInfo,
});

// The two attach/geometry module configure() seams -- declared here,
// after every dep they read has been initialized (same TDZ-safe placement as
// sessionsApi.configure() below). Mutable module state is injected as getters, never
// copied; no moved body assigns server.js state.
S.attachGeometry.configure({
  CTM_FLOW_CONTROL_ENABLED: S.CTM_FLOW_CONTROL_ENABLED, CTM_FRESH_PROCESS_ADOPT_ENABLED: S.CTM_FRESH_PROCESS_ADOPT_ENABLED, CTM_FRESH_PROCESS_ADOPT_MS: S.CTM_FRESH_PROCESS_ADOPT_MS,
  CTM_GRID_PROVENANCE: S.CTM_GRID_PROVENANCE, CTM_INTERACTIVE_SERIALIZE_TIMEOUT_MS: S.CTM_INTERACTIVE_SERIALIZE_TIMEOUT_MS, GeometryClaimValidationError: S.GeometryClaimValidationError,
  MIRROR_BACKGROUND_ROWS: S.MIRROR_BACKGROUND_ROWS, RENDER_CHURN_FLASH_THRESHOLD, RENDER_CHURN_WINDOW_MS,
  TERMINAL_BOOTSTRAP_ABSOLUTE_LIFETIME_MS, _applyActivationArchiveTopup: S._applyActivationArchiveTopup, _applyPrimaryPtyResize: handleClient._applyPrimaryPtyResize,
  _armTerminalBootstrapGateDeadline: imageDelivery._armTerminalBootstrapGateDeadline, _broadcastViewerRoles: executeGeometry._broadcastViewerRoles, _cacheSerializedSnapshot: cachedSnapshot._cacheSerializedSnapshot,
  _claimGeometryFocus: executeGeometry._claimGeometryFocus, _clearRowsFlapDebounce: handleClient._clearRowsFlapDebounce, _clearTerminalBootstrapGate: imageDelivery._clearTerminalBootstrapGate,
  _coalesceSnapshotSynchronizedFrames: cachedSnapshot._coalesceSnapshotSynchronizedFrames, _codexRolloutHistoryActive: S.codexRolloutHistory._codexRolloutHistoryActive, _composeCodexRolloutResp: S.codexRolloutHistory._composeCodexRolloutResp,
  _deferPrimaryPtyResizeIfStreaming: handleClient._deferPrimaryPtyResizeIfStreaming, _detachTerminalBootstrapSocket: imageDelivery._detachTerminalBootstrapSocket, _ensureScrollbackTailCache: cachedSnapshot._ensureScrollbackTailCache,
  _flowPruneStalePausers: imageDelivery._flowPruneStalePausers, _geometryLease: S._geometryLease, _hydrateRuntimeGoalProjectionForSocket: terminalTail._hydrateRuntimeGoalProjectionForSocket, _impliedView: stateSync._impliedView,
  _lifecycleClientKind: broadcastAnalysis._lifecycleClientKind, _markCtmUiRefreshActivitySuppression: completeRestore._markCtmUiRefreshActivitySuppression, _maybeAutoStartDeferredRestore: cachedSnapshot._maybeAutoStartDeferredRestore,
  _maybeDebounceRowsFlapResize: handleClient._maybeDebounceRowsFlapResize, _noteInteractiveSerializeDone: cachedSnapshot._noteInteractiveSerializeDone, _noteInteractiveSerializeStart: cachedSnapshot._noteInteractiveSerializeStart,
  _postWorkerClientDetached: wsOutbound._postWorkerClientDetached, _prefetchActivationArchiveTopup: S._prefetchActivationArchiveTopup, _providerIdFromCmd: completeRestore._providerIdFromCmd,
  _pushSecondarySnapshots: executeGeometry._pushSecondarySnapshots, _recordClientAttachDiagnostic: handleClient._recordClientAttachDiagnostic, _recordGridProvenanceDiagnostic: phandleKill._recordGridProvenanceDiagnostic,
  _recordRenderChurn: phandleKill._recordRenderChurn, _recordViewerDims: imageDelivery._recordViewerDims, _replayRestoreWakeVerdict: S._replayRestoreWakeVerdict, _reportWorkerIpc: wsOutbound._reportWorkerIpc,
  _resolveRestoredHeadlessRequestGrid: restoreIdentity._resolveRestoredHeadlessRequestGrid, _restoreFailureWirePayload: startDeferred._restoreFailureWirePayload,
  _restoreMirrorToPtyGridAfterSerialize: restoreIdentity._restoreMirrorToPtyGridAfterSerialize, _restoreWindowPending: S._restoreWindowPending, _resumeLifecycleWireState: resumeLifecycle._resumeLifecycleWireState,
  _retainRestoreAwaitingSocket: S._retainRestoreAwaitingSocket, _sendRuntimeWorkStateToSocket: terminalTail._sendRuntimeWorkStateToSocket, _sendTerminalBootstrapFailed: imageDelivery._sendTerminalBootstrapFailed,
  _sendTerminalGeometryFenceAck: phandleKill._sendTerminalGeometryFenceAck, _serveCachedSnapshotOnSerializeTimeout: cachedSnapshot._serveCachedSnapshotOnSerializeTimeout, _sessionHasViewer: stateSync._sessionHasViewer,
  _snapshotOutputMarker: cachedSnapshot._snapshotOutputMarker, _startDeferredRestoreSession: startDeferred._startDeferredRestoreSession, _subscribeStateSyncClient: wsOutbound._subscribeStateSyncClient,
  _terminalBootstrapGatesFor: cachedSnapshot._terminalBootstrapGatesFor, _terminalProcessGeneration: waitState._terminalProcessGeneration, _viewerArbitration: S._viewerArbitration,
  _wsClientAsset: handleClient._wsClientAsset, _wsSend: wsOutbound._wsSend, buildPtyResizeAppliedDetail: S.buildPtyResizeAppliedDetail,
  cachedSnapshotMatchesAuthority: cachedSnapshot.cachedSnapshotMatchesAuthority, classifyInboundGrid: S.classifyInboundGrid, composeTerminalBootstrapResult: S.composeTerminalBootstrapResult,
  headlessWorker: S.headlessWorker, isSubscribed: pdbOwner.isSubscribed, isMemdaLikeSession: S.isMemdaLikeSession, looksLikeXtermDefault: S.looksLikeXtermDefault, mayDrivePtyResize: S.mayDrivePtyResize,
  normalizeSnapshotScrollbackRows: S.normalizeSnapshotScrollbackRows, parseTerminalBootstrapRequest: S.parseTerminalBootstrapRequest, recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic,
  sanitizeGeometryResize: S.sanitizeGeometryResize, sendCachedSnapshot: cachedSnapshot.sendCachedSnapshot, sendDeferredRestoreStatus: cachedSnapshot.sendDeferredRestoreStatus,
  sendTerminalSessionUnavailableSnapshot: cachedSnapshot.sendTerminalSessionUnavailableSnapshot, sessionEvents: S.sessionEvents, sessions: S.sessions, truncateBootstrapAnsi: S.truncateBootstrapAnsi,
  validateGeometryFence: S.validateGeometryFence,
});
S.sessionAttachApi.configure({
  CTM_FLUSH_BYTE_CAP: S.CTM_FLUSH_BYTE_CAP, OUTPUT_FLUSH_BULK_INPUT_MAX_BYTES: S.OUTPUT_FLUSH_BULK_INPUT_MAX_BYTES, OUTPUT_FLUSH_MAX_BYTES: S.OUTPUT_FLUSH_MAX_BYTES, PORT: S.PORT,
  PROJECT_ENTRY_RE, MEMDA_PORT: S.MEMDA_PORT, WorkerTurnCounter: S.WorkerTurnCounter, _answerPtyDeviceQueries: recordLifecycle._answerPtyDeviceQueries,
  _appendScrollbackOnDbOwner: getHeadless._appendScrollbackOnDbOwner, _clearRestoreInterruption: completeRestore._clearRestoreInterruption, _clearScrollbackOnDbOwner: getHeadless._clearScrollbackOnDbOwner,
  _codingSessionGenerationRuntime: S._codingSessionGenerationRuntime, _destroySession: getHeadless._destroySession, _ensureSessionOutputGapWatchdog: wsOutbound._ensureSessionOutputGapWatchdog,
  _executeGeometryRevokeGraceForSession: executeGeometry._executeGeometryRevokeGraceForSession, _executionLocalityEnv: getHeadless._executionLocalityEnv, _forceFlowResume: imageDelivery._forceFlowResume,
  _hasBufferedBusyStatusPtyEvidence: completeRestore._hasBufferedBusyStatusPtyEvidence, _isActivePtyChunk: completeRestore._isActivePtyChunk, _isBusyStatusPtyChunk: completeRestore._isBusyStatusPtyChunk,
  _isPtyUserInputEchoActivitySuppressed: completeRestore._isPtyUserInputEchoActivitySuppressed, _isServerWaitingForInput: completeRestore._isServerWaitingForInput,
  get _isShuttingDown() { return S._isShuttingDown; }, _isStatusOnlyPtyChunk: completeRestore._isStatusOnlyPtyChunk, _mainTranscriptReads: S._mainTranscriptReads,
  _markHeartbeatDirty: heartbeatToken._markHeartbeatDirty, _markProviderBusyStatusEvidence: completeRestore._markProviderBusyStatusEvidence, _markServerSessionResumedFromPty: waitState._markServerSessionResumedFromPty,
  _markServerSessionTurnClosed: markServer._markServerSessionTurnClosed, _markServerSessionTurnEvidence: markServer._markServerSessionTurnEvidence, _noteTerminalBell: waitState._noteTerminalBell,
  _parseSessionMetaBatchOffThread: scheduleRecent._parseSessionMetaBatchOffThread, _perfWrap: S._perfWrap, _prependMemdaBinToSessionPath: getHeadless._prependMemdaBinToSessionPath, _providerIdFromCmd: completeRestore._providerIdFromCmd,
  _recordPtyChunkStatus: S._recordPtyChunkStatus, _retireStartupTaskOnDbOwner: getHeadless._retireStartupTaskOnDbOwner, _samplePtyDetectionData: completeRestore._samplePtyDetectionData,
  _scheduleSecondaryPush: executeGeometry._scheduleSecondaryPush, _sessionHostOwnsLiveHeadless: getHeadless._sessionHostOwnsLiveHeadless, _spawnSessionPty: getHeadless._spawnSessionPty, _stampSpawnAgentBundle: stateSync._stampSpawnAgentBundle,
  _stripPtyOutputReplies: recordLifecycle._stripPtyOutputReplies, _suppressCtmUiRefreshActivity: completeRestore._suppressCtmUiRefreshActivity, _useSessionHostProcessForPty: getHeadless._useSessionHostProcessForPty,
  _wheelRttSampler: S._wheelRttSampler, _wsSend: wsOutbound._wsSend, agentSessionKernel: S.agentSessionKernel, applyAgentBundleToSpawn: S.applyAgentBundleToSpawn,
  applyClaudeRestoreBakDecision: S.applyClaudeRestoreBakDecision, applyLaunchEffortOverride: S.applyLaunchEffortOverride, applyLaunchModelPin: S.applyLaunchModelPin,
  broadcastSessionList: heartbeatToken.broadcastSessionList, buildClaudeRendererLaunchEnv: S.buildClaudeRendererLaunchEnv, buildTelemetryEnv: S.buildTelemetryEnv, checkAutoApproval: S.checkAutoApproval,
  checkIdleNotify: S.idleNotify.checkIdleNotify, cleanAutoApprovalBuffer: S.cleanAutoApprovalBuffer, cleanIdleNotify: waitState.cleanIdleNotify, createBoundedFlushScheduler: S.createBoundedFlushScheduler,
  createSessionWithStartupTaskWithRetry: pdbOwner.createSessionWithStartupTaskWithRetry, crypto, dbModule: S.dbModule, delegateWorker: S.delegateWorker,
  ensureMemdaMcpForAgentSession: S.ensureMemdaMcpForAgentSession, formatWorkerTerminalOutput: S.formatWorkerTerminalOutput, handleCreatePrepared: apiResume.handleCreatePrepared, headlessWorker: S.headlessWorker,
  oauthProxySupervisor: S.oauthProxySupervisor, path, planCappedOutputAppend: S.planCappedOutputAppend, ptyRuntimeActivityDecision: S.ptyRuntimeActivityDecision, queueEngine: S.queueEngine,
  recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic, resolveAgentCliCommand: handleMemda.resolveAgentCliCommand, resolveSpawnBundleForSession: S.resolveSpawnBundleForSession, restoreRuntime: S.restoreRuntime,
  sanitizeAnthropicAuth: S.sanitizeAnthropicAuth, sanitizeInheritedAgentEnv: S.sanitizeInheritedAgentEnv, serverConfig: S.serverConfig, sessionDiagnostics: S.sessionDiagnostics, sessionEvents: S.sessionEvents,
  sessionInputAuthority: S.sessionInputAuthority, sessionPolicy: S.sessionPolicy, sessions: S.sessions, setupQueueForSession: terminalTail.setupQueueForSession, splitMirrorAndBrowserChunks: S.splitMirrorAndBrowserChunks,
  getSession: S.getSession,
  terminalOutputFlushDelay: S.terminalOutputFlushDelay, treeHex: S.treeHex,
});

// The Memda row-history module's configure() seam -- declared here, BEFORE the
// first configure call that references one of the four moved names (memdaHistoryServe.configure at
// _memdaHistoryForReview/_memdaRowHistoryForCtmId and memdaTurnApi.configure at
// _appendMemdaUserRowAtSubmit/_memdaProgressTranscriptPart), because those objects read
// memdaRowHistory.<name> by value (TDZ). Every dep below is initialized by this line.
// _memdaHistoryMigrationRuntime is a server.js `let` reassigned during boot, so it is the ONE
// GETTER; no moved body assigns server.js state, so there is no get/set pair.
S.memdaRowHistory.configure({
  CTM_SESSION_ROWS_ENABLED: S.CTM_SESSION_ROWS_ENABLED,
  _fetchSessionMessagesArrayOffThread: apiSession2._fetchSessionMessagesArrayOffThread, _fetchMemdaHistoryMetaOffThread: apiSession2._fetchMemdaHistoryMetaOffThread,
  _handleMemdaProjectionReadResult: resolveMemda._handleMemdaProjectionReadResult, _loadMemdaHistoryOffThread: resolveMemda._loadMemdaHistoryOffThread, _noteMemdaHistoryReadMiss: apiSession2._noteMemdaHistoryReadMiss,
  _notifyConversationUpdated: notifyConversation._notifyConversationUpdated, _offthreadRead: scheduleRecent._offthreadRead, _resolveMemdaHistorySource: resolveMemda._resolveMemdaHistorySource, _runCtmDbWorkerOp: runCtm._runCtmDbWorkerOp,
  _scheduleMemdaSessionRowsCatchUp: resolveMemda._scheduleMemdaSessionRowsCatchUp, _memdaHistoryWindowBreaker: S._memdaHistoryWindowBreaker, _memdaSessionRowsFreshness: resolveMemda._memdaSessionRowsFreshness,
  catchUpKind: S.catchUpKind, classifyReadPoolMiss: S.classifyReadPoolMiss, dbModule: S.dbModule, errorSink: S.errorSink, isRenderableMemdaHistoryWindow: S.isRenderableMemdaHistoryWindow,
  recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic, redactSecrets: S.redactSecrets, rowCursorRegistry: S.rowCursorRegistry, memdaConversationCacheFreshness: S.memdaConversationCacheFreshness,
  memdaTranscript: S.memdaTranscript,
  get _memdaHistoryMigrationRuntime() { return S._memdaHistoryMigrationRuntime; },
});

// The Memda history-serving module's configure() seam -- declared here,
// after every dep it reads has been initialized (same TDZ-safe placement as the seams
// above and sessionsApi.configure() below). No moved body assigns server.js state
// so every dep is a by-value reference: the two per-session Maps, the
// admission counters and the sessions map are mutated in place, never rebound.
S.memdaHistoryServe.configure({
  _capToolCallsForDisplay: resolveMemda._capToolCallsForDisplay, _hydrateRuntimeGoalProjectionForSocket: terminalTail._hydrateRuntimeGoalProjectionForSocket, _perfTracker: S._perfTracker,
  _publicTimelineIdentity: apiSession._publicTimelineIdentity, _resetMemdaHistoryCatchUpEpisode: resolveMemda._resetMemdaHistoryCatchUpEpisode,
  _resolveSessionTimelineIdentity: apiSession._resolveSessionTimelineIdentity, _resolveMemdaHistorySource: resolveMemda._resolveMemdaHistorySource,
  _resolveMemdaHistorySourceOffThread: resolveMemda._resolveMemdaHistorySourceOffThread, _scheduleMemdaProjectionRepair: runCtm._scheduleMemdaProjectionRepair,
  _scheduleMemdaSessionRowsCatchUp: resolveMemda._scheduleMemdaSessionRowsCatchUp, _sendRuntimeWorkStateToSocket: terminalTail._sendRuntimeWorkStateToSocket,
  _subscribeStateSyncClient: wsOutbound._subscribeStateSyncClient, _memdaHistoryCatchUpEpisodes: S._memdaHistoryCatchUpEpisodes, _memdaHistoryCorrelationFields: S._memdaHistoryCorrelationFields,
  _memdaHistoryCursorExpiredDiagnosticAt: S._memdaHistoryCursorExpiredDiagnosticAt, _memdaHistoryForReview: S.memdaRowHistory._memdaHistoryForReview,
  _memdaOpenTurnActivityForNewestPage: resolveMemda._memdaOpenTurnActivityForNewestPage, _memdaPromptEntriesForSessionUi: resolveMemda._memdaPromptEntriesForSessionUi,
  _memdaRowHistoryForCtmId: S.memdaRowHistory._memdaRowHistoryForCtmId, _memdaSessionRowsFreshness: resolveMemda._memdaSessionRowsFreshness, _WS_ADMISSION_COUNTER_KEY: S._WS_ADMISSION_COUNTER_KEY,
  _wsSend: wsOutbound._wsSend, _wsSolicitedReplyCounters: S._wsSolicitedReplyCounters, ADMISSION_RESULTS: S.ADMISSION_RESULTS, createHistoryLaneBudget: S.createHistoryLaneBudget,
  CTM_CONV_ORDER_AUTHORITY_ENABLED: S.CTM_CONV_ORDER_AUTHORITY_ENABLED, CTM_WS_SOLICITED_REPLY_INTERACTIVE_ENABLED: S.CTM_WS_SOLICITED_REPLY_INTERACTIVE_ENABLED, errorSink: S.errorSink,
  isMemdaLikeSession: S.isMemdaLikeSession, normalizeMemdaDisplayContent: S.normalizeMemdaDisplayContent, publicHistoryMessage: S.publicHistoryMessage,
  recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic, sessionEvents: S.sessionEvents, sessions: S.sessions, subscribeMemdaHistoryRequestClient: S.subscribeMemdaHistoryRequestClient,
  MEMDA_HISTORY_SERIALIZE_MAX_MESSAGES: S.MEMDA_HISTORY_SERIALIZE_MAX_MESSAGES,
});


// The Codex-rollout-history render/compose module's configure() seam --
// declared here, after every dep it reads has been initialized (same TDZ-safe placement
// as the seams above). _testHistoryRenderNullsRemaining is the ONE server.js
// binding a moved body writes, so it is injected as a getter/setter pair (like
// lib/api/session-messages.js); _codexHistoryCursorRepairAt is a const Map
// mutated in place, so it is passed by value like the history-serving module's per-session Maps.
S.codexRolloutHistory.configure({
  CODEX_HISTORY_EFFECTIVE_RENDERER_VERSION: S.CODEX_HISTORY_EFFECTIVE_RENDERER_VERSION, CODEX_HISTORY_ROWS_STALE_ALARM_MS: S.CODEX_HISTORY_ROWS_STALE_ALARM_MS,
  CODEX_ROLLOUT_DURABLE_STALE_RENDER_MS: S.CODEX_ROLLOUT_DURABLE_STALE_RENDER_MS, CODEX_ROLLOUT_HISTORY_MAX_LINES: S.CODEX_ROLLOUT_HISTORY_MAX_LINES,
  CODEX_ROLLOUT_HISTORY_REFLOW_MAX_LINES: S.CODEX_ROLLOUT_HISTORY_REFLOW_MAX_LINES, CODEX_ROLLOUT_HISTORY_TAIL_MAX_MSGS: S.CODEX_ROLLOUT_HISTORY_TAIL_MAX_MSGS,
  CODEX_ROLLOUT_HISTORY_TAIL_SEED_MSGS: S.CODEX_ROLLOUT_HISTORY_TAIL_SEED_MSGS, CTM_CODEX_ROLLOUT_HISTORY_ENABLED: S.CTM_CODEX_ROLLOUT_HISTORY_ENABLED,
  CTM_READPOOL_INTERACTIVE_LANE_ENABLED: S.CTM_READPOOL_INTERACTIVE_LANE_ENABLED, CTM_SEAM_CONTENT_TRIM_ENABLED: S.CTM_SEAM_CONTENT_TRIM_ENABLED,
  CTM_SNAPSHOT_SHALLOW_GUARD_ENABLED: S.CTM_SNAPSHOT_SHALLOW_GUARD_ENABLED, RESUME_PRIORITY_LANE_ENABLED: S.RESUME_PRIORITY_LANE_ENABLED,
  RESUME_REPLAY_DEDUP_ENABLED: S.RESUME_REPLAY_DEDUP_ENABLED, _SESSION_MESSAGES_READPOOL_TIMEOUT_MS: S._SESSION_MESSAGES_READPOOL_TIMEOUT_MS,
  _buildCodexComposedMemoKey: S._buildCodexComposedMemoKey, _canReuseDurableHistoryRender: S._canReuseDurableHistoryRender, _codexHistoryCursorRepairAt: S._codexHistoryCursorRepairAt,
  _codexViewportLooksSettled: S._codexViewportLooksSettled, _composeCodexHistorySnapshot: S._composeCodexHistorySnapshot, _decideCodexComposedMemoReuse: S._decideCodexComposedMemoReuse,
  _hashCodexComposeViewport: S._hashCodexComposeViewport, _mirrorGridLinesForCompose: getHeadless._mirrorGridLinesForCompose, _observeCodexHistoryStaleRows: S._observeCodexHistoryStaleRows,
  _offthreadRead: scheduleRecent._offthreadRead, _rolloutRenderBreaker: S._rolloutRenderBreaker, _scheduleSecondaryPush: executeGeometry._scheduleSecondaryPush, _selectCodexHistoryLineCap: S._selectCodexHistoryLineCap,
  _shouldSuppressMidTurnRestore: S._shouldSuppressMidTurnRestore, _snapshotSessionScrollbackToFile: getHeadless._snapshotSessionScrollbackToFile, dbModule: S.dbModule, detectAgentType: S.detectAgentType,
  normalizeSnapshotScrollbackRows: S.normalizeSnapshotScrollbackRows, recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic, requestTargetedConversationImport: notifyConversation.requestTargetedConversationImport,
  sessions: S.sessions,
  get _testHistoryRenderNullsRemaining() { return S._testHistoryRenderNullsRemaining; },
  set _testHistoryRenderNullsRemaining(value) { S._testHistoryRenderNullsRemaining = value; },
});

// The terminal-input-prepared module's configure() seam -- declared here,
// after every dep it reads has been initialized (same TDZ-safe placement as the
// seams above). _lastUserInteractiveInputAt is the ONE server.js binding a moved body WRITES
// (_recordAcceptedInteractiveInputForAnalysis), so it is injected as a getter/setter pair
// (as the seams above do); _ownerRecovery is a `let` reassigned once during boot, so
// it is injected as a getter too. Every other dep is a by-value reference.
S.terminalInputPrepared.configure({
  CODEX_BULK_INPUT_REDRAW_COALESCE_MS: S.CODEX_BULK_INPUT_REDRAW_COALESCE_MS, CODEX_BULK_INPUT_REDRAW_WINDOW_MS, CTM_CLASSIFY_TAIL_BOUND: S.CTM_CLASSIFY_TAIL_BOUND,
  INPUT_READY_GATE_ENABLED: S.INPUT_READY_GATE_ENABLED, STATUS_EVIDENCE: S.STATUS_EVIDENCE, _analysisWorkerCoordinator: S._analysisWorkerCoordinator, _approverState: S._approverState,
  _clearManualApprovalReview: S._clearManualApprovalReview, _clearRestoreInterruption: completeRestore._clearRestoreInterruption, _clearTerminalInputEchoSuppression: completeRestore._clearTerminalInputEchoSuppression,
  _codexComposerBulkInputData: handleMemda._codexComposerBulkInputData, _emitOwnerMismatchDiagnostic: apiInstance._emitOwnerMismatchDiagnostic, _impliedView: stateSync._impliedView,
  _inputMayResolveWaiting: completeRestore._inputMayResolveWaiting, _isServerWaitingForInput: completeRestore._isServerWaitingForInput,
  _lifecycleClientKind: broadcastAnalysis._lifecycleClientKind, _markMeaningfulActivity: broadcastAnalysis._markMeaningfulActivity, _markServerSessionTurnOpen: markServer._markServerSessionTurnOpen,
  _markSessionUserPromptInput: completeRestore._markSessionUserPromptInput, _markTerminalNonResolvingInputEcho: completeRestore._markTerminalNonResolvingInputEcho, _maybeHandoffPrimaryOnInteract: executeGeometry._maybeHandoffPrimaryOnInteract,
  _ownerDecisionInvalidRequest: apiInstance._ownerDecisionInvalidRequest, _prepareRestoreReplaySuppressionForInput: restoreIdentity._prepareRestoreReplaySuppressionForInput,
  _recordInputAbortKeyDiagnostic: wsOutbound._recordInputAbortKeyDiagnostic, _recordRuntimeInputAcceptedForSession: recordRuntime._recordRuntimeInputAcceptedForSession,
  _recordRuntimeInputOutcome: imageDelivery._recordRuntimeInputOutcome, _recordRuntimeInputResultForSession: recordRuntime._recordRuntimeInputResultForSession, _recordStatusEvidence: S._recordStatusEvidence,
  _resendBlockedByParkQueue: imageDelivery._resendBlockedByParkQueue, _resumePromptNavigationDigits: imageDelivery._resumePromptNavigationDigits, _runtimeAdapterForSession: recordRuntime._runtimeAdapterForSession,
  _runtimeAgentSessionIdForSession: recordRuntime._runtimeAgentSessionIdForSession, _runtimeInputBaseForSession: recordRuntime._runtimeInputBaseForSession, _scheduleDeferredRestoreStart: S._scheduleDeferredRestoreStart,
  _sendWsJsonBounded: terminalTail._sendWsJsonBounded, _serverRawTerminalInputDecision: imageDelivery._serverRawTerminalInputDecision, _sessionOwnerDecision: apiInstance._sessionOwnerDecision,
  _standupIsBlockingWaitingReason: markServer._standupIsBlockingWaitingReason, _standupWaitingReason: markServer._standupWaitingReason, _terminalInputEchoTextFromInput: completeRestore._terminalInputEchoTextFromInput,
  _terminalProcessGeneration: waitState._terminalProcessGeneration, _updateCodexComposerInputState: handleMemda._updateCodexComposerInputState, _writeInputWithEchoTracking: resumeLifecycle._writeInputWithEchoTracking,
  _writeLifecyclePty: recordLifecycle._writeLifecyclePty, agentSessionKernel: S.agentSessionKernel, approvalAgent: S.approvalAgent, approvalSelfAdapt: S.approvalSelfAdapt, approverDebugRings: S.approverDebugRings,
  autoApprovalBuffers: S.autoApprovalBuffers, dbModule: S.dbModule, detectAgentType: S.detectAgentType, emitHumanSubmit: S.emitHumanSubmit, enqueueDeferredInput: S.enqueueDeferredInput,
  evaluateResumeGateInput: S.evaluateResumeGateInput, idleNotifyState: S.idleNotifyState, isPureMouseReportInput: S.isPureMouseReportInput, classifyHostBoundReply: S.classifyHostBoundReply, promptSubmissionContract: S.promptSubmissionContract,
  recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic, remoteTerminalTarget: S.remoteTerminalTarget, restoreRuntime: S.restoreRuntime, resumePolicyForAttempt: S.resumePolicyForAttempt,
  runtimeInputPhaseCache: S.runtimeInputPhaseCache, sessionInputAuthority: S.sessionInputAuthority, sessions: S.sessions, shouldWakeDeferredOnRawInput: S.shouldWakeDeferredOnRawInput,
  terminalFirstPromptInputMatches: S.terminalFirstPromptInputMatches, terminalInputAdmissionFacts: S.terminalInputAdmissionFacts, ownerHold: S.ownerHold, statusLedgerVerdict: S._statusLedgerVerdict, // The ONE hold instance and the canonical open-turn reader (never the private ledger field)
  get _lastUserInteractiveInputAt() { return S._lastUserInteractiveInputAt; },
  set _lastUserInteractiveInputAt(value) { S._lastUserInteractiveInputAt = value; },
  get _ownerRecovery() { return S._ownerRecovery; },
});

// The idle-notify module's configure() seam -- declared here, after every dep it
// reads has been initialized (same TDZ-safe placement as the seams above).
// _sessionCapture is a server.js `let` reassigned during boot, so it is injected as a getter
// (as the seams above do); no moved body writes a server.js binding, so there is no
// get/set pair. Every other dep is a by-value reference.
S.idleNotify.configure({
  IDLE_NOTIFY_DELAY_MS, IDLE_PROMPT_PATTERNS: S.IDLE_PROMPT_PATTERNS, STATUS_EVIDENCE: S.STATUS_EVIDENCE, _clearServerWaitingForInput: completeRestore._clearServerWaitingForInput,
  _composerMayClose: S._composerMayClose, _deriveApprovalBannerLabel: waitState._deriveApprovalBannerLabel, _getHeadlessViewportRead: getHeadless._getHeadlessViewportRead, _isActivePtyChunk: completeRestore._isActivePtyChunk,
  _isStatusOnlyPtyChunk: completeRestore._isStatusOnlyPtyChunk, _markBackgroundAgentsEvidence: markServer._markBackgroundAgentsEvidence, _markServerSessionTurnClosed: markServer._markServerSessionTurnClosed,
  _markServerSessionTurnEvidence: markServer._markServerSessionTurnEvidence, _markTerminalLifecycleChanged: cachedSnapshot._markTerminalLifecycleChanged, _providerActivelyGenerating: waitState._providerActivelyGenerating,
  _providerGenerationGateState: waitState._providerGenerationGateState, _providerIdFromCmd: completeRestore._providerIdFromCmd, _providerRunningHoldMsForSession: markServer._providerRunningHoldMsForSession,
  _providerTurnFinishedDetection: providerWaiting._providerTurnFinishedDetection, _providerWaitingInputDetection: providerWaiting._providerWaitingInputDetection, _recheckHeadlessApprovalPrompt: getHeadless._recheckHeadlessApprovalPrompt,
  _recordWaitCleared: S._recordWaitCleared, _selectionCardFpForSession: markServer._selectionCardFpForSession, _serverObservedTimeMs: markServer._serverObservedTimeMs, _statusBindings: S._statusBindings,
  _suppressCtmUiRefreshActivity: completeRestore._suppressCtmUiRefreshActivity, _suppressionReplay: S._suppressionReplay, _wordsMayUnstickWait: markServer._wordsMayUnstickWait, approvalAgent: S.approvalAgent,
  autoApprovalBuffers: S.autoApprovalBuffers, broadcastToAll: waitState.broadcastToAll, dispatchMobileNotification: dispatchMobile.dispatchMobileNotification, idleNotifyState: S.idleNotifyState,
  isSessionAtLivePrompt: S.isSessionAtLivePrompt, mobileNotifications: S.mobileNotifications, reconcileSessionWaitState: waitState.reconcileSessionWaitState, recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic,
  restoreRuntime: S.restoreRuntime, sessionPolicy: S.sessionPolicy, statusRuntime: S.statusRuntime, stripAnsi: terminalTail.stripAnsi, telemetryReceiver: S.telemetryReceiver, terminalChoice: S.terminalChoice,
  get _sessionCapture() { return S._sessionCapture; },
});

// The session-park module's configure() seam -- declared here, after every dep
// it reads has been initialized (same TDZ-safe placement as the seams
// above). _restoreInProgress and _restoreCompletedAt are server.js `let`s reassigned during
// boot/restore, so they are injected as getters; _lastLifecycleRelief and
// _lifecycleOrphanEvents are the two bindings a moved body WRITES (parkSession's park-followup
// callback and _auditParkedProcessGroup), so each is a get/set pair. Every other dep is a
// by-value reference.
S.sessionPark.configure({
  SESSION_TRANSCRIPT_TRASH_ROOT: S.SESSION_TRANSCRIPT_TRASH_ROOT, _RESTORE_STORM_GRACE_MS: S._RESTORE_STORM_GRACE_MS, _applyPersistedSnapshotToPlaceholder: recordLifecycle._applyPersistedSnapshotToPlaceholder,
  _broadcastLifecyclePressureStatus: recordLifecycle._broadcastLifecyclePressureStatus, _codingSessionModelRuntime: S._codingSessionModelRuntime, _connectedLifecycleClientCount: recordLifecycle._connectedLifecycleClientCount,
  _createDeferredRestoreSession: prestoreTask._createDeferredRestoreSession, _destroySession: getHeadless._destroySession, _dropDeferredRuntimeInputs: imageDelivery._dropDeferredRuntimeInputs, _getHeadlessRows: getHeadless._getHeadlessRows,
  _heartbeatTokenPath: heartbeatToken._heartbeatTokenPath, _lifecycleConfig: S._lifecycleConfig, _lifecycleDiagnostics: S._lifecycleDiagnostics, _lifecycleJournalGate: recordLifecycle._lifecycleJournalGate,
  _lifecycleJournalHost: recordLifecycle._lifecycleJournalHost, _lifecycleOrphanGroups: S._lifecycleOrphanGroups, _lifecyclePressure: S._lifecyclePressure, _lifecycleResumeTarget: recordLifecycle._lifecycleResumeTarget,
  _lifecycleVisibilityGrace: S._lifecycleVisibilityGrace, _liveLifecycleSessions: recordLifecycle._liveLifecycleSessions, _mainTranscriptReads: S._mainTranscriptReads,
  _promoteDeferredRuntimeInputs: imageDelivery._promoteDeferredRuntimeInputs, _readScrollbackSnapshotForRestoreAsync: restoreIdentity._readScrollbackSnapshotForRestoreAsync, _sampleLifecycleResources: stateSync._sampleLifecycleResources,
  _scheduleDeferredRestoreStart: S._scheduleDeferredRestoreStart, _sessionLifecycleView: recordLifecycle._sessionLifecycleView, _sessionResourceSampler: S._sessionResourceSampler,
  _signalLifecycleProcessGroup: recordLifecycle._signalLifecycleProcessGroup, _snapshotSessionScrollbackToFile: getHeadless._snapshotSessionScrollbackToFile, _waitForLifecycleExit: recordLifecycle._waitForLifecycleExit,
  _writeLifecyclePty: recordLifecycle._writeLifecyclePty, _wsSend: wsOutbound._wsSend, agentSessionKernel: S.agentSessionKernel, armParkFollowup: S.armParkFollowup, broadcastSessionList: heartbeatToken.broadcastSessionList,
  broadcastToSession: terminalTail.broadcastToSession, canResumeAgent: S.canResumeAgent, cleanAutoApprovalBuffer: S.cleanAutoApprovalBuffer, cleanIdleNotify: waitState.cleanIdleNotify, copyWorkerMarkers: S.copyWorkerMarkers,
  createParkAttemptRecorder: S.createParkAttemptRecorder, dbModule: S.dbModule, detectAgentType: S.detectAgentType, drainDeferredInputs: S.drainDeferredInputs, errorSink: S.errorSink,
  evaluateManualPark: S.evaluateManualPark, evaluatePark: S.evaluatePark, getResumeSpec: S.getResumeSpec, getSession: S.getSession, matchesSessionModelParkPrecondition: S.matchesSessionModelParkPrecondition,
  // The switch's own status edge, poked at the park. Lazy (the switch
  // service is created by a later init shard), defensive (a boot without it is a no-op) and it never
  // throws into the park: see lib/session-park.js#parkSession.
  notifyLeadModelSwitch: (sessionId) => { try { S.leadModelSwitch?.notifyStatus?.(sessionId); } catch { /* expected: the switch service is optional here and must never break a park */ } },
  parkedSessionMessage: S.parkedSessionMessage, readComposerDraft: S.readComposerDraft, readRestoreFileFingerprint: S.readRestoreFileFingerprint, recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic,
  restoreRuntime: S.restoreRuntime, resumeTranscriptPaths: S.resumeTranscriptPaths, sendDeferredRestoreStatus: cachedSnapshot.sendDeferredRestoreStatus, sessionDiagnostics: S.sessionDiagnostics,
  sessionInputAuthority: S.sessionInputAuthority, sessionPolicy: S.sessionPolicy, sessions: S.sessions,
  get _lastLifecycleRelief() { return S._lastLifecycleRelief; },
  set _lastLifecycleRelief(value) { S._lastLifecycleRelief = value; },
  get _lifecycleOrphanEvents() { return S._lifecycleOrphanEvents; },
  set _lifecycleOrphanEvents(value) { S._lifecycleOrphanEvents = value; },
  get _restoreInProgress() { return S._restoreInProgress; },
  get _restoreCompletedAt() { return S._restoreCompletedAt; },
});

// The terminal draft-operation module's configure() seam -- declared here, after
// every dep it reads has been initialized (same TDZ-safe placement as the
// seams above). _mediaStore, _imageWriteProofs and imageDeliveryReconciler are server.js `let`s
// reassigned during boot/restore (the reconciler is constructed near the bottom of this file), so
// each is injected as a getter; no moved body ASSIGNS a server.js binding, so there
// is no get/set pair here. Every other dep is a by-value reference.
// The shared sender reads live server dependencies at each use, including after awaits.
S.imageDraftAttemptDelivery.configure({
  get _runCtmDbWorkerOp() { return runCtm._runCtmDbWorkerOp; },
  get _ownerRecovery() { return S._ownerRecovery; },
  get getSession() { return S.getSession; },
  get terminalDraftOperation() { return S.terminalDraftOperation; },
  get providerPathReferenceText() { return S.providerPathReferenceText; },
  get providerPathPastePayload() { return S.providerPathPastePayload; },
  get restoreRuntime() { return S.restoreRuntime; },
  get recordSessionDiagnostic() { return wsOutbound.recordSessionDiagnostic; },
  get _attachmentTimeline() { return S._attachmentTimeline; },
  get _awaitRawInputSettle() { return S._awaitRawInputSettle; },
  get _writeLifecyclePty() { return recordLifecycle._writeLifecyclePty; },
  get _markMeaningfulActivity() { return broadcastAnalysis._markMeaningfulActivity; },
  get _scheduleDeferredRestoreStart() { return S._scheduleDeferredRestoreStart; },
  get Buffer() { return Buffer; },
  get _imageWriteProofs() { return S._imageWriteProofs; },
  get _sessionHostOwnsLivePty() { return getHeadless._sessionHostOwnsLivePty; },
  get _imageDeliveryAckWindowMs() { return imageDelivery._imageDeliveryAckWindowMs; },
  get _imageWriteFailureReason() { return imageDelivery._imageWriteFailureReason; },
  get Date() { return Date; },
});

S.terminalDraftOperation.configure({
  MUTATING_DRAFT_OPS: S.MUTATING_DRAFT_OPS, _assertTerminalDraftOwnerAsync: apiInstance._assertTerminalDraftOwnerAsync, _attachmentTimeline: S._attachmentTimeline,
  _draftPublicationAuthorityAdmits: imageDelivery._draftPublicationAuthorityAdmits, _legacyDraftCancellationRecovery: S._legacyDraftCancellationRecovery, _mediaWriteBehindEnabled: S._mediaWriteBehindEnabled,
  _notePurgedDraftsInMediaStore: S._notePurgedDraftsInMediaStore, _prepareMediaStore: checkpointWal._prepareMediaStore, _publishDraftSnapshot: imageDelivery._publishDraftSnapshot,
  _releaseDraftPublicationOwnership: imageDelivery._releaseDraftPublicationOwnership, _runCtmDbWorkerOp: runCtm._runCtmDbWorkerOp, dbModule: S.dbModule, draftReceiptPublication: S.draftReceiptPublication, fs,
  recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic, runLegacyDraftRequestCancellation: S.runLegacyDraftRequestCancellation, sanitizeTerminalImageDiagnostic: S.sanitizeTerminalImageDiagnostic,
  submittedAttachmentReference: S.submittedAttachmentReference,
  get _mediaStore() { return S._mediaStore; },
  get _imageWriteProofs() { return S._imageWriteProofs; },
  get imageDeliveryReconciler() { return S.imageDeliveryReconciler; },
});

// The conversation-freshness diagnostics module's configure() seam -- declared here,
// after every dep it reads has been initialized (same TDZ-safe placement as the
// seams above). _coopScheduler, _ctmDbWorker, _jsonlWatcher and
// _conversationPermanentStaleCount are server.js `let`s reassigned during boot, so each is injected
// as a getter; no moved body ASSIGNS a server.js binding, so there is no get/set pair
// here. _conversationPermanentStale (a `const` Map) and every other dep is a by-value reference.
S.conversationFreshnessDiagnostics.configure({
  _conversationFreshnessDebtSnapshot: pdbOwner._conversationFreshnessDebtSnapshot, _resolveCanonicalRowSources: loadCursor._resolveCanonicalRowSources, _sessionMessageRowsHwm: notifyConversation._sessionMessageRowsHwm,
  _sessionRowsFreshnessForSource: loadCursor._sessionRowsFreshnessForSource, crypto, dbModule: S.dbModule, getConversationImportConvergenceStats: S.getConversationImportConvergenceStats,
  historySourceSupport: S.historySourceSupport, listSelfLinkedConversationPartitions: S.listSelfLinkedConversationPartitions, path, providerAdapterKind: S.providerAdapterKind,
  _conversationPermanentStale: S._conversationPermanentStale,
  get _coopScheduler() { return S._coopScheduler; },
  get _ctmDbWorker() { return S._ctmDbWorker; },
  get _jsonlWatcher() { return S._jsonlWatcher; },
  get _conversationPermanentStaleCount() { return S._conversationPermanentStaleCount; },
});

S.sessionsApi.configure({
  _perfWrap: S._perfWrap,
  apiRecentSessions: apiSession.apiRecentSessions,
  apiSmartRoutingSessions: psmartRouting.apiSmartRoutingSessions,
  apiSmartRoutingRoute: psmartRouting.apiSmartRoutingRoute,
  apiSessionAttentionDismiss: apiSession.apiSessionAttentionDismiss,
  apiSessionStandup: markServer.apiSessionStandup,
  apiStandupSearch: apiSession.apiStandupSearch,
  apiSessionsGitStatus: psmartRouting.apiSessionsGitStatus,
  apiSessionPromptVersion: apiSession2.apiSessionPromptVersion,
  apiSessionPrompts: apiSession2.apiSessionPrompts,
  apiSessionMessageContent: apiSession2.apiSessionMessageContent,
  apiSessionMessages: S.sessionMessagesApi.apiSessionMessages,
  apiSessionRuntimeDiagnostics: apiSession.apiSessionRuntimeDiagnostics,
  apiSessionScrollbackArchive: apiSession.apiSessionScrollbackArchive,
  apiSessionHistoryWindow: apiSession2.apiSessionHistoryWindow,
  apiSessionPaintedRows: apiSession2.apiSessionPaintedRows,
  apiSessionExport: loadCursor.apiSessionExport,
  apiDeleteSession: loadMessages.apiDeleteSession,
  apiTruncateSession: loadMessages.apiTruncateSession,
  apiSessionStar: loadMessages.apiSessionStar,
  apiCleanEmptySessions: sessionSearch.apiCleanEmptySessions,
  _runReadPoolOp: runCtm._runReadPoolOp,
  dbModule: S.dbModule,
  serverConfig: S.serverConfig,
  runSessionIntegrityOnDbOwner: checkpointWal.runSessionIntegrityOnDbOwner,
  apiSessionSearch: sessionSearch.apiSessionSearch,
  apiSessionSearchStatus: sessionSearch._apiSessionSearchStatus,
  apiAiSearch: broadcastAnalysis.apiAiSearch,
  apiAnalyzeSessions: broadcastAnalysis.apiAnalyzeSessions,
  apiGetAnalysis: broadcastAnalysis.apiGetAnalysis,
  apiGenerateTitles: S.sessionMessagesApi.apiGenerateTitles,
  apiRenameSession: broadcastAnalysis.apiRenameSession,
  apiResumeCwd: apiResume.apiResumeCwd,
  apiBestOfLaunch: handleMemda.apiBestOfLaunch,
  apiBestOfList: handleMemda.apiBestOfList,
  apiBestOfGroup: handleMemda.apiBestOfGroup,
  sendJsonResponse: handleMemda.sendJsonResponse,
  apiSessionWorkspace: papiCapabilities.apiSessionWorkspace,
  apiResumeSession: apiResume.apiResumeSession,
  apiResumeDeferredSessions: apiResume.apiResumeDeferredSessions,
  apiSessionPark: apiInstance.apiSessionPark,
  apiSessionPin: apiInstance.apiSessionPin,
  apiSessionWake: apiInstance.apiSessionWake,
  apiSessionRevive: apiInstance.apiSessionRevive,
  apiAttachSession: S.sessionAttachApi.apiAttachSession,
  getSession: S.getSession,
  fs,
  hostedWorkspaceBindings: S.hostedWorkspaceBindings,
  recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic,
  _injectSessionInterrupt: remoteTerminal._injectSessionInterrupt,
  readJsonRequestBody: handleMemda.readJsonRequestBody,
  resolveWorkflowRoutingPolicy: S.resolveWorkflowRoutingPolicy,
  ctmWorkflowRouting: S.ctmWorkflowRouting,
  setupQueueForSession: terminalTail.setupQueueForSession,
  queueEngine: S.queueEngine,
  requestMemdaData: getMemda.requestMemdaData,
  submitPromptToSession: remoteTerminal.submitPromptToSession,
  submitRootPromptHttp: (req, url, sessionId, options) => S.rootPromptFlow.submitHttp(req, url, sessionId, options),
  captureRootPromptHttpScope: (req, url, response) => S.rootPromptFlow.captureHttpScope(req, url, response),
  delegateWorker: S.delegateWorker,
  oauthProxySupervisor: S.oauthProxySupervisor,
  leadModelSwitch: S.leadModelSwitch,
  nativeSubagentRuntime: () => S._nativeSubagentRuntime,
  nativeReviewCursorSecret: S._TRANSCRIPT_HISTORY_CURSOR_SECRET.toString('hex'),
  // The session-groups API reads these three through the
  // sessions deps bag. `closeSession` is the SAME owner close lib/api/session-cleanup.js gets — the
  // `{type:'kill'}` frame entry (`handleKillAsync(ws, msg)`), which is what reaches the program close
  // rule; the broadcast pair is what every sibling session write fires (see 44-session-payload.js:446).
  closeSession: phandleKill.handleKillAsync,
  broadcastSessionList: heartbeatToken.broadcastSessionList,
  broadcastDataChanged: sessionPayload.broadcastDataChanged,
  // The SAME cache bust apiSessionStar fires after it writes a star
  // (server/parts/23-load-messages.js) — a group join that clears a member's Recent star reads the same
  // cached list in apiRecentSessions, so it busts it too rather than showing a stale star until TTL.
  invalidateStarredIdsCache: scheduleRecent._invalidateStarredIdsCache,
  // Delegate override-basis gate: the owner-words
  // reader, bound here so the sessions cluster never requires lib/api/session-asks (test-reach hub ceiling).
  ownerEvidence: (...args) => require('../../lib/api/programs').productionOwnerEvidence(...args),
});
// GitHub session selection:
// the GitHub session-selector composition root. ONE call, ONE service: the launch path
// (init/10.js's lazy `() => S.githubSessionService`, lib/session-create/prepared.js and
// server/parts/55-set-deferred.js) and these two routes must share the same instance, and
// `S.githubSessionService` must exist before any restored launch activation or client admission
// reads it. Every dependency is the trusted server object (minted instance identity, the existing
// host role, the EXISTING delegate-worker parent resolver, the trusted environment) -- there is no
// hostname, CTM_INSTANCE_ID or claimed-owner fallback, and the factory performs no native module
// load, file write or authentication. The orphan sweep runs off the DB-owner prep promise, so it
// never blocks startup and its failure is a bounded diagnostic rather than a silent success.
S.githubSessionWiring = githubSessionWiring.configureGithubSessions({
  dbModule: githubSessionWiring.snapshotSettingsDbModule(S.dbModule, S._controlSnapshot), // settings reads off the request-guarded main DB
  getSession: S.getSession,
  resolveParentCtmSessionId: S.delegateWorker.resolveParentCtmSessionId,
  getMachineId: () => S._instanceIdentityAccess.getCachedInstanceId(),
  env: process.env,
  instanceRole: S._instanceRole,
  readJsonRequestBody: handleMemda.readJsonRequestBody,
  sendJsonResponse: handleMemda.sendJsonResponse,
  runtimeEnv: process.env,
  forwardSession: githubSessionForward.maybeForwardSessionRequest,
  report: (event, detail) => wsOutbound.recordSessionDiagnostic('__host__', event, detail),
});
S.githubSessionService = S.githubSessionWiring.service;
S.githubSessionWiring.register();
// The PRIMARY-only boot
// step that marks the live CTM/Memda data dirs (`.memda-live-data`) and installs the shared
// preload at ~/.memda/bin/live-data-shield/, so every agent shell can `--require` it. Only the
// primary writes (isPrimaryProcess): a dev instance, a test server and a linked worktree all
// return { primary: false } with no writes. Never throws -- a failure is one bounded diagnostic
// and boot continues with whatever succeeded. Placed here, after the instance identity is minted.
S._liveDataProtection = require('../../lib/live-data-boot').ensureLiveDataProtection({
  ctmDataDir: S.CONFIG_DIR,
  memdaDataDir: S.serverConfig.MEMDA_DATA_DIR || S.CONFIG_DIR,
  instanceId: S._instanceIdentityAccess.getCachedInstanceId() || '',
  report: (event, detail) => wsOutbound.recordSessionDiagnostic('__host__', event, detail),
});
runCtm._prepareDbOwnerAndArm().then(
  () => S.githubSessionWiring.reconcileAtBoot(),
  // The boot path reports a DB-owner failure itself (B1 boot-wedge rule); there is nothing to
  // sweep against an owner that never became ready, and re-reporting it here would be noise.
  () => {},
);
// The repo-local config
// trust list (`trusted_repo_roots`) is a MAIN-THREAD setting read, so wire the trust module to the
// published control snapshot — the same reader the `programs` API module below is configured with.
// Without this the module has no reader and reads nothing, i.e. NOTHING would be trusted (a trusted
// repo's `.ctm.json` cmd/args/env could never apply). The read is per-call, so a revocation applies
// to the very next spawn/dispatch; a read that throws stays "nothing is trusted".
require('../../lib/trusted-repos').configureFromControlSnapshot(S._controlSnapshot);
// The trusted-root facts SWR memo's PRODUCTION
// refresh dispatcher — the read-pool `trustedRootFacts` op — and the boot prewarm of the roots already
// stored, so the first printable key of a session does no fs walk on the main thread. Both off-thread
// and fire-and-forget: with no pool (or before it is up) the memo simply stays cold and the first read
// computes once on main. `trusted-repos` reads the roots through the control snapshot wired just
// above — never a second settings path.
{
  const trustedRepos = require('../../lib/trusted-repos');
  trustedRepos.configureRootFactsRefresh({
    refresh: (reals) => require('../../lib/read-pool-client')
      .requestOnActiveReadPool('trustedRootFacts', { reals })
      .then((result) => (result && result.facts) || {}),
  });
  const snapshot = S._controlSnapshot;
  const storedRoots = snapshot && typeof snapshot.getSetting === 'function'
    ? snapshot.getSetting(trustedRepos.SETTING_KEY, []) : [];
  trustedRepos.prewarmRootFacts(storedRoots);
}
S.sessionsApi.register(); require('../../lib/api/outcome-facts').configure({ dbModule: S.dbModule, sendJsonResponse: handleMemda.sendJsonResponse }).register(); require('../../lib/api/session-cleanup').configure({ listSessions: require('../../server-state').listSessions, getSession: S.getSession, viewFor: recordLifecycle._sessionLifecycleView, verdictFor: S._statusLedgerVerdict, closeSession: phandleKill.handleKillAsync, recoveryAdmission: () => S._ownerRecovery.admissionResult(), presentationFor: require('../../lib/session-cleanup-presentation').createCleanupPresentation({ workspaceRuntime: S._workspaceTrackingRuntime, projectTracking: S.projectSessionWorkspaceTracking, presentTracking: require('../../public/js/session-workspace-tracking').present, normalizeAgentType: S.normalizeAgentType, detectAgentType: S.detectAgentType, getOwnerMachine: () => ({ id: S._instanceIdentityAccess.getCachedInstanceId(), name: S.machineSelfStore.current().displayName || S.HOSTNAME }) }), readJsonRequestBody: handleMemda.readJsonRequestBody, sendJsonResponse: handleMemda.sendJsonResponse }).register(); require('../../lib/api/programs').configure({ dbModule: S.dbModule, broadcastSessionList: heartbeatToken.broadcastSessionList, getSetting: (key, defaultValue) => S._controlSnapshot.getSetting(key, defaultValue), readJsonRequestBody: handleMemda.readJsonRequestBody, sendJsonResponse: handleMemda.sendJsonResponse, getSession: S.getSession, wakeSession: recordLifecycle._wakeLifecycleSession, wakeSessionDetailed: recordLifecycle._wakeLifecycleSessionDetailed, resumeBlockOf: fireResume.getSessionResumeBlocked, createSession: (msg) => apiResume.handleCreatePrepared(null, msg), submitPrompt: ({ sessionId, text, clientMessageId }) => S.remoteSessionsApi._sendRemoteTerminalSubmission({ ctmAuth: {} }, sessionId, text, { messageId: clientMessageId, source: 'program-lane', action: 'submit-prompt' }), recordBriefSubmission: ({ sessionId, text, mode, messageId }) => remoteTerminal._createRemoteSubmissionRecord(sessionId, text, { messageId, messageType: 'session.send_message', status: 'launched_with_prompt', source: 'program-lane', reason: 'launched_with_prompt', messageText: mode === 'file' ? 'CTM launched this session with a pointer to its lane brief.' : 'CTM launched this session with its lane brief as the launch prompt.' }), writeLeadRoute: (row) => S.dbModule.setSessionLeadRoute(row), watchBriefDelivery: require('../../lib/program/lane-brief-ack').laneBriefDeliveryFor(S, { storeStatus: remoteTerminal._storeRemoteSubmissionStatus, recordDiagnostic: wsOutbound.recordSessionDiagnostic }).watchBriefDelivery, createWorktree: ({ repoRoot, name }) => runCtm._runWorktreeWorkerOp('createWorktree', { cwd: repoRoot, name, options: { namespace: 'claude' } }, { timeoutMs: 180000 }), laneFolderRoot: require('path').join(S.CONFIG_DIR, 'program-lanes'), hostSample: () => (S._hostStats && typeof S._hostStats.latest === 'function' ? S._hostStats.latest() : null), renameSession: ({ sessionId, title, source }) => getHeadless._persistSessionRenameOnDbOwner(sessionId, sessionId, title, source), parkSession: S.sessionPark.parkSession, closeLaneRuntime: phandleKill.closeLaneRuntime, resumeLaneRuntime: apiResume.resumeLaneRuntime, resumeEmRuntime: apiResume.resumeEmRuntime, sessionStatusFor: (id) => { const s = S.getSession(id); return require('../../lib/program/lane-silence').sessionStatusWord(s ? S._statusLedgerVerdict(s, Date.now()) : null, s); }, relaunchDeadLead: (id) => stateSync.relaunchDeadLeadSession(id), lastActivityAt: require('../../lib/program/watchdog-wiring').createProductionLastActivityAt(S), writeLifecyclePty: (session, data, source) => recordLifecycle._writeLifecyclePty(session, data, source), scheduleWaitEvaluation: (session, reason) => S._statusBindings.scheduleWaitEvaluation(session, reason), readDialog: async (sessionId) => { const session = S.getSession(sessionId); if (!session || session._exited || session._intentionalKill) return { ok: false }; const obs = S._statusBindings.currentWaitViewport(session, await S._statusBindings.readWaitViewport(session, getHeadless._getHeadlessViewportText, session)); if (obs.read !== 'ok') return { ok: false }; const providerId = session._providerId || completeRestore._providerIdFromCmd(session.cmd || ''); let composerVisible = false; try { composerVisible = !!S.getStateDetector(providerId)?.detectReadyComposer?.(obs.text); } catch { composerVisible = false; /* REPORT: a detector that throws reads as "no composer", never as a dialog */ } const lastPty = Number(session.lastPtyActivity) || 0; return { ok: true, text: obs.text, composerVisible, recognisedKind: null, quietMs: lastPty ? Date.now() - lastPty : Infinity }; }, ...require('../../lib/program/economy-wiring').buildEconomyDeps(S), ...require('../../lib/program/lane-placement-wiring').buildRemoteLaneDeps(S) }).register(); require('../../lib/program/events-wiring').startProgramEvents(S, { wakeSession: recordLifecycle._wakeLifecycleSession, wakeSessionDetailed: recordLifecycle._wakeLifecycleSessionDetailed, broadcastToAll: waitState.broadcastToAll, dispatchMobileNotification: dispatchMobile.dispatchMobileNotification, mobileNotifications: S.mobileNotifications, readViewportText: getHeadless._getHeadlessViewportText, providerIdFromCmd: completeRestore._providerIdFromCmd }); // Super Agent routes + program event drain, same line so the split plan's statement ranges still fit; the three owner-facing deliveries the reminder tick needs, threaded through this same statement (see lib/program/events-wiring.js#startProgramEvents)

// The program lane's
// runtime pair, published on `S` for the modules that may not import `server/**` — the programs API
// takes both through its configure() table above, and lib/program/watchdog-wiring.js reads
// `closeLaneRuntime` off `S` exactly as it reads `S.sessionPark` (server/init/01.js). One function
// instance for `lane_end`, the watchdog's follow-through and the × close alike.
S.closeLaneRuntime = phandleKill.closeLaneRuntime;
S.resumeLaneRuntime = apiResume.resumeLaneRuntime;

// Coding-CLI skills:
// coding-CLI skill installer routes -- self-contained (no server.js deps to
// thread through; lib/api/skills.js talks directly to
// lib/coding-cli-skill-installer.js), so no configure() call is needed here,
// unlike the other lib/api/*.js modules above.
S.skillsApi = require('../../lib/api/skills');
S.skillsApi.register({ isPrimary: () => S.isPrimaryInstance({ configDir: S.CONFIG_DIR }) });

// The delegate
// route's createWorkerSession() calls the SAME internal create path every other session
// uses (handleCreatePrepared -> handleCreate) via this thin injected reference -- never a
// duplicate of handleCreate itself (frozen function, lint/file-size.config.json).
S.delegateWorker.configure({
  getDataDir: () => require('../../lib/data-dir').getDataDir(),
  oauthProxyPort: () => S.oauthProxySupervisor.DEFAULT_PORT,
  findProjectConfig: (cwd) => require('../../lib/project-config').findProjectConfig(cwd),
  listProviders: () => S.oauthProxySupervisor.listWorkerRoutes(),
  oauthProxySupervisor: S.oauthProxySupervisor,
  createSession: (msg) => apiResume.handleCreatePrepared(null, msg),
  getSession: S.getSession,
  bootRestoreSettled: () => S._restoreCompletedAt > 0 && S._restoreInProgress !== true, // No "lost" verdict before adoption ends
  dbModule: S.dbModule,
  restoreTranscript: fireResume._restoreTranscriptFromArchive,
  resolveAgentModelsOffThread: (items) => scheduleRecent._resolveAgentModelsOffThread(items), // lead-posture reads, off-thread only
  // The ONE hide primitive -- _hideWorker (delegate-worker.js)
  // calls this at a retirement timer's fire time with {deleteSession:true}, which is _destroySession's
  // ALREADY-EXISTING "remove from the live map + sidebar, never touch ctm_sessions/agent_sessions/
  // the transcript/the report" contract. Never a new deletion path of its own.
  destroySession: (id, reason, opts) => getHeadless._destroySession(id, reason, opts),
  retireStartupTask: (id, label) => getHeadless._retireStartupTaskOnDbOwner(id, label), isOpenByOwner: stateSync.isOpenByOwner, // The automatic-hide open guard (_hideWorker)
  broadcastSessionList: heartbeatToken.broadcastSessionList,
  publishWorkerEvent: S.createWorkerEventPublisher({
    recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic, getClients: () => S.wss.clients, isSubscribed: pdbOwner.isSubscribed, send: wsOutbound._wsSend,
  }),
  // Worker attention:
  // the attention sink the progress guard forwards the observer's first `denied` event to. EVERY
  // member is a CALL-TIME getter -- `S.dbModule`, `S.getSession` through
  // createLocalSubmit(S) and the waiter registry must be resolved when a fact actually fires,
  // never captured at configure time (lane-close lesson: `S.fn` is published later
  // in init than this statement).
  workerAttention: require('../../lib/session-create/worker-attention').createWorkerAttention({
    getWorkerRow: (ctmId) => S.dbModule.getWorkerSession(ctmId),
    updateWorkerRow: (ctmId, patch) => S.dbModule.updateWorkerSession(ctmId, patch),
    leadWakeMode: (parentCtmId) => require('../../lib/session-create/lead-wake').leadWakeMode(parentCtmId, { getSession: S.getSession, dbModule: S.dbModule }),
    submitToLead: (args) => require('../../lib/program/events-wiring').createLocalSubmit(S)(args),
    wakeWaiters: (ctmId) => require('../../lib/session-create/worker-observability').notifyWorkerAttention(ctmId),
    // A REFUSED hook-mode
    // submit (the lead is parked, e.g. `session_not_live`) hands the fact to the SAME worker-notice
    // queue the terminal backstop already drains and wakes for -- no new watcher, no new timer.
    queueForLead: (fact) => require('../../lib/session-create/worker-notices').enqueueAttention(fact),
    // Resolved at CALL time, like every other member here. `report_waiting`
    // fires off a turn-end `result`, so the sink must know whether the report is newer than this
    // generation and whether the worker has already exited.
    // Async on purpose: this runs on the worker stream's listener, so no sync fs on the main thread.
    reportState: async (ctmId) => {
      const row = S.dbModule.getWorkerSession(ctmId);
      const terminalPath = require('../../lib/session-create/worker-ledger')
        .terminalPathForSession({ getDataDir: () => require('../../lib/data-dir').getDataDir() }, ctmId);
      const [report, terminal] = await Promise.allSettled([
        row && row.report_path ? fs.promises.stat(row.report_path) : Promise.reject(new Error('no report_path')),
        fs.promises.access(terminalPath),
      ]);
      // expected: a rejected stat is a report not written yet; a rejected access is no sentinel yet.
      return { reportMtimeMs: report.status === 'fulfilled' ? report.value.mtimeMs : null, terminalExists: terminal.status === 'fulfilled' };
    },
  }),
});

// THE TERMINAL BACKSTOP. The worker-watch hook is the fast path, but it is a CHILD of the lead's Claude
// CLI: a park / relaunch / crash SIGTERMs the lead's process group and kills the watcher before it can
// deliver a notice. CTM owns the queued
// "Delegated worker … stopped" notice (lib/session-create/worker-notices.js), so on a 15 s tick it
// delivers any notice still undelivered after 30 s straight into a live, idle, non-parked lead
// through the SAME sink worker attention uses -- no new watcher, no new preset row.
// Level-triggered, not edge-triggered: a CTM restart (queue rebuilt by rebuildFromDb), a park or a
// lost watcher all converge on the next tick, so a missed wake is delayed, never lost.
// Every member is a CALL-TIME getter, exactly like workerAttention above: `S.dbModule`,
// `S.getSession` through createLocalSubmit(S), and `S.delegateWorker` are all published later in init
// than this statement.
S.workerTerminalBackstop = require('../../lib/session-create/worker-terminal-backstop').createTerminalBackstop({
  notices: require('../../lib/session-create/worker-notices'),
  getSession: (id) => S.getSession(id),
  submitToLead: (args) => require('../../lib/program/events-wiring').createLocalSubmit(S)(args),
  markDelivered: (lead, workerId, generation) => require('../../lib/session-create/worker-watch')
    .markDeliveredByRead(require('../../lib/data-dir').getDataDir(), lead, workerId, generation),
  dbModule: () => S.dbModule,
  delegateWorker: () => S.delegateWorker,
  stateDir: () => require('../../lib/data-dir').getDataDir(),
  // The TWO assets the
  // program drain already uses for exactly this job -- the ONE liveness classifier (live/parked/
  // deferred/blocked/absent, with the resume-block reader that makes `blocked` the quarantined verdict
  // instead of `deferred`) and the ONE wake primitive (`{ok, state|reason, block?}`). Both call-time
  // arrows, like every member above: the sweep runs 15 s after boot, never at wiring time, and nothing
  // here may capture the module surface before init has published it. Without them the backstop is
  // main's (a parked lead's notice waits for a human prompt) -- which is the fallback, not the goal.
  livenessOf: (session) => require('../../lib/program/lane-liveness').laneLiveness(session, { resumeBlockOf: fireResume.getSessionResumeBlocked }),
  wakeSession: (id, opts) => recordLifecycle._wakeLifecycleSessionDetailed(id, opts),
  recordDiagnostic: wsOutbound.recordSessionDiagnostic,
});
S._perfTracker.namedInterval(
  'timer:worker-terminal-backstop',
  () => S.workerTerminalBackstop.sweep(),
  require('../../lib/session-create/worker-terminal-backstop').TERMINAL_BACKSTOP_TICK_MS,
);

// First _wsMessageHandler slice, moved to lib/ws/misc.js (registered
// via registerWsHandlers, dispatched at the top of the switch). configure()
// called here for the same TDZ reason as worktreesApi.configure() above.
S.wsMiscApi.configure({
  handleClientInfo: handleClient.handleClientInfo,
  handleClientThemeReport: handleClient.handleClientThemeReport,
  handleClientErrorRollup: handleClient.handleClientErrorRollup,
  handleClientDiag: handleClient.handleClientDiag, handleSurfaceDigestProbe: require('../../lib/surface-digest-probe').createSurfaceDigestProbeHandler({ getSession: require('../../server-state').getSession, headlessWorker: S.headlessWorker, recordDiagnostic: wsOutbound.recordSessionDiagnostic }), // The box half of the browser's whole-surface probe — appended to this line, not a new one (server/ is split; see lib/ws/misc.js)
  handleRename: pactiveSession.handleRename,
  handleUpdateSessionCwd: pactiveSession.handleUpdateSessionCwd,
  handleList: pactiveSession.handleList,
  sessions: S.sessions, getWsClients: () => (S.wss ? S.wss.clients : []), recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic, terminateSupersededSocket: (target) => S._attributedTerminate(target, { initiator: 'relay-superseded', clientId: target.clientId, beacon: S._wsCloseBeacon }), // Relay supersede (appended to this line, not a new one: server/ is split — see lib/ws/misc.js)
  dbModule: S.dbModule,
  normalizeAgentType: S.normalizeAgentType,
  detectAgentType: S.detectAgentType,
  getAgentSurfaceIds: S.getAgentSurfaceIds,
  broadcastSessionList: heartbeatToken.broadcastSessionList,
});
S.wsMiscApi.register();

S.sessionGeometryAuthorityHandler.configure({
  _applyForcedClaimConvergence: handleClient._applyForcedClaimConvergence, _applyPrimaryPtyResize: handleClient._applyPrimaryPtyResize, _broadcastViewerRoles: executeGeometry._broadcastViewerRoles,
  _cancelGeometryRevokeGrace: executeGeometry._cancelGeometryRevokeGrace, _claimGeometryFocus: executeGeometry._claimGeometryFocus, _clearRowsFlapDebounce: handleClient._clearRowsFlapDebounce,
  _commitGeometryLease: S._commitGeometryLease,
  // A claim with an INTERACTION intent means a human just used the desktop
  // terminal, so the handler ends the phone's borrow before the claim is arbitrated. Optional by
  // design (NOT in the handler's REQUIRED_DEPS), so this is a plain extra key.
  _endGeometryBorrow: (session, sessionId, reason) => S.geometryBorrow.end(session, sessionId, reason),
  _restoreWindowPending: S._restoreWindowPending, _retainRestoreAwaitingSocket: S._retainRestoreAwaitingSocket, // Hold a claim that races the restore window
  _executeGeometryRevokeGrace: executeGeometry._executeGeometryRevokeGrace, _geometryDepartGraceUntil: S._geometryDepartGraceUntil,
  _geometryFocusClaimedAt: S._geometryFocusClaimedAt, _geometryFocusClient: S._geometryFocusClient, _geometryLease: S._geometryLease,
  _geometryRevokeGraceTracker: S._geometryRevokeGraceTracker, _lifecycleClientKind: broadcastAnalysis._lifecycleClientKind, _providerIdFromCmd: completeRestore._providerIdFromCmd,
  _ptyOutputInFlight: handleClient._ptyOutputInFlight, _recordTerminalGeometryClaimDiagnostic: wsOutbound._recordTerminalGeometryClaimDiagnostic, _recordViewerDims: imageDelivery._recordViewerDims,
  _scheduleDeferredRestoreStart: S._scheduleDeferredRestoreStart, _scheduleGeometryFocusClaim: executeGeometry._scheduleGeometryFocusClaim, _scheduleSecondaryPush: executeGeometry._scheduleSecondaryPush,
  _sendTerminalGeometryClaimAckV2: executeGeometry._sendTerminalGeometryClaimAckV2, _sessionHasEligibleGeometryCandidate: imageDelivery._sessionHasEligibleGeometryCandidate, _viewerDimensions: S._viewerDimensions,
  CTM_FRESH_PROCESS_ADOPT_ENABLED: S.CTM_FRESH_PROCESS_ADOPT_ENABLED, CTM_FRESH_PROCESS_ADOPT_MS: S.CTM_FRESH_PROCESS_ADOPT_MS,
  CTM_QUEUED_GRID_COMMIT_ESCALATE_ENABLED: S.CTM_QUEUED_GRID_COMMIT_ESCALATE_ENABLED,
  CTM_TERMINAL_GEOMETRY_CLAIM_V2_ENABLED: S.CTM_TERMINAL_GEOMETRY_CLAIM_V2_ENABLED, GEOMETRY_OWNER_MIN_HOLD_MS,
  getSession: S.getSession, isSubscribed: pdbOwner.isSubscribed, recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic, isSecondaryViewer: imageDelivery._isSecondaryViewer,
});
S.wsGeometryClaimApi.register();

// `_handleMemdaMessageWithTranscriptLease` (a large single function) now lives
// in lib/memda/turn.js. Everything it used to close over from this file is
// listed here explicitly — 45 top-level functions, 9 already-computed
// module-scope values, and the three root-layer singletons lib/ may not import
// (dbModule, queueEngine, sessions). configure() throws at boot if any is
// missing, so a wiring slip fails here rather than a thousand lines deep in a
// user's turn. Same TDZ-safe placement as wsMiscApi.configure() above.
S.memdaTurnApi.configure({
  _acceptMemdaSubmissionEnvelope: readStored._acceptMemdaSubmissionEnvelope, _appendMemdaPart: waitState._appendMemdaPart, _appendMemdaTransportNotice: waitState._appendMemdaTransportNotice,
  _appendMemdaTurnTerminal: waitState._appendMemdaTurnTerminal, _appendMemdaUserRowAtSubmit: S.memdaRowHistory._appendMemdaUserRowAtSubmit, _broadcastRuntimeWorkState: terminalTail._broadcastRuntimeWorkState,
  _broadcastMemdaSubmissionStatus: readStored._broadcastMemdaSubmissionStatus, _cacheMemdaSessionConversation: resolveMemda._cacheMemdaSessionConversation, _clearMemdaSessionWaiting: waitState._clearMemdaSessionWaiting,
  _confirmMemdaSubmissionDelivery: readStored._confirmMemdaSubmissionDelivery, _createMemdaCancelledError: resumeLifecycle._createMemdaCancelledError, _detachOwnerMutation: pdbOwner._detachOwnerMutation,
  _friendlyMemdaReadyFailure: resolveMemda._friendlyMemdaReadyFailure, _handleMemdaSmartRoutingManagerTurn: smartRouting2._handleMemdaSmartRoutingManagerTurn,
  _hydrateMemdaSessionModelPreference: smartRouting2._hydrateMemdaSessionModelPreference, _isMemdaTransportFailure: waitState._isMemdaTransportFailure, _isMemdaTurnCancelled: resumeLifecycle._isMemdaTurnCancelled,
  _loadMemdaTurnContextOffThread: resolveMemda._loadMemdaTurnContextOffThread, _markMeaningfulActivity: broadcastAnalysis._markMeaningfulActivity, _markServerSessionTurnClosed: markServer._markServerSessionTurnClosed,
  _markServerSessionTurnOpen: markServer._markServerSessionTurnOpen, _normalizeMemdaClientContextMessages: resolveMemda._normalizeMemdaClientContextMessages,
  _persistMemdaSessionOffThread: resolveMemda._persistMemdaSessionOffThread, _recordRuntimeInputResultForSession: recordRuntime._recordRuntimeInputResultForSession,
  _recordMemdaTranscriptAppend: waitState._recordMemdaTranscriptAppend, _recordMemdaUsageSnapshotRuntimeTruth: indexModel._recordMemdaUsageSnapshotRuntimeTruth,
  _refreshRuntimeGoalProjectionForSession: pdbOwner._refreshRuntimeGoalProjectionForSession, _rejectMemdaSubmission: readStored._rejectMemdaSubmission,
  _resolveMemdaTurnAttachments: terminalTail._resolveMemdaTurnAttachments, resolveMemdaDefaultModelSelectionFromOwner: getMemda.resolveMemdaDefaultModelSelectionFromOwner, _runtimeInputBaseForSession: recordRuntime._runtimeInputBaseForSession, _sendMemdaSubmissionStatus: readStored._sendMemdaSubmissionStatus,
  _setMemdaSessionWaiting: waitState._setMemdaSessionWaiting, _shortMemdaReadyError: resolveMemda._shortMemdaReadyError, _smartRoutingIntentForMessage: smartRouting2._smartRoutingIntentForMessage,
  _syncMemdaDurableRowsAfterTurn: resolveMemda._syncMemdaDurableRowsAfterTurn, _wakeMemdaQueueSoon: terminalTail._wakeMemdaQueueSoon, _memdaLiveFrameOrderStamp: waitState._memdaLiveFrameOrderStamp,
  _memdaModelPayload: smartRouting2._memdaModelPayload, _memdaProgressTranscriptPart: S.memdaRowHistory._memdaProgressTranscriptPart, _wsSend: wsOutbound._wsSend, broadcastSessionList: heartbeatToken.broadcastSessionList,
  errorSink: S.errorSink, normalizeMemdaClientModelSelection: smartRouting2.normalizeMemdaClientModelSelection, recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic, setupQueueForSession: terminalTail.setupQueueForSession,
  CTM_HISTORY_DEFERRED_QUEUE: S.CTM_HISTORY_DEFERRED_QUEUE, CTM_SUBMIT_ACK_TRUTH: S.CTM_SUBMIT_ACK_TRUTH, MEMDA_ACTIVITY_RECENCY_ENABLED: S.MEMDA_ACTIVITY_RECENCY_ENABLED,
  MEMDA_CHAT_READY_RETRY_DELAYS_MS: S.MEMDA_CHAT_READY_RETRY_DELAYS_MS, MEMDA_TRANSPORT_LOST_SUMMARY, _clearMemdaParkedPermissions: S._clearMemdaParkedPermissions,
  _memdaClearOnCloseEnabled: S._memdaClearOnCloseEnabled, _memdaPermissionExpiryPushEnabled: S._memdaPermissionExpiryPushEnabled, runtimeWorkRegistry: S.runtimeWorkRegistry,
  dbModule: S.dbModule, queueEngine: S.queueEngine, getSession: S.getSession, _observeMemdaWorkspaceActivity: pactiveSession._observeMemdaWorkspaceActivity,
});

// lifecycle-cluster _wsMessageHandler slice, moved to
// lib/ws/lifecycle.js (registered via registerWsHandlers, dispatched at the
// top of the switch). configure() called here for the same TDZ reason as
// wsMiscApi.configure() above — the referenced top-level functions/consts
// are hoisted `function` declarations or module-scope `const`s assigned
// earlier in load order, but this call site keeps the dependency list
// explicit and auditable rather than relying on closures.
S.wsLifecycleApi.configure({
  handleKill: phandleKill.handleKill, handleAuthorityVerdictAck: executeGeometry._handleAuthorityVerdictAck, // the authority-verdict ack
  sessionOwnerDecision: apiInstance._sessionOwnerDecision,
  ownerDecisionInvalidRequest: apiInstance._ownerDecisionInvalidRequest,
  emitOwnerMismatchDiagnostic: apiInstance._emitOwnerMismatchDiagnostic,
  parkLifecyclePressureReliefVictim: recordLifecycle._parkLifecyclePressureReliefVictim,
  parkSession: S.sessionPark.parkSession,
  broadcastLifecyclePressureStatus: recordLifecycle._broadcastLifecyclePressureStatus,
  persistSessionLifecycle: broadcastAnalysis._persistSessionLifecycle,
  broadcastSessionList: heartbeatToken.broadcastSessionList,
  wakeLifecycleSession: recordLifecycle._wakeLifecycleSession,
  lifecycleClientKind: broadcastAnalysis._lifecycleClientKind,
  lifecycleConfig: S._lifecycleConfig,
  startDeferredRestoreSession: startDeferred._startDeferredRestoreSession,
  maybeAutoNudgeStalledTurn: markServer._maybeAutoNudgeStalledTurn,
  recordLifecycleWakeTuiPainted: recordLifecycle._recordLifecycleWakeTuiPainted,
  // The lifecycle group: 'subscribe', 'unsubscribe',
  // 'subscribe-stream', 'set-visible'. Verbatim by name, same convention as
  // wsStateSyncApi.configure() below.
  _subscribeStateSyncClient: wsOutbound._subscribeStateSyncClient, _runtimeWorkSnapshotForSession: terminalTail._runtimeWorkSnapshotForSession, _notifyStateSyncClientDetached: wsOutbound._notifyStateSyncClientDetached,
  _clearKeyframeFloorTimers: wsOutbound._clearKeyframeFloorTimers,
  _forgetViewer: imageDelivery._forgetViewer, _handoffGeometryFocusAfterDeparture: executeGeometry._handoffGeometryFocusAfterDeparture, _viewerArbitration: S._viewerArbitration, _broadcastViewerRoles: executeGeometry._broadcastViewerRoles,
  _flowOnViewerChange: imageDelivery._flowOnViewerChange, normalizeSnapshotScrollbackRows: S.normalizeSnapshotScrollbackRows, _snapshotOutputMarker: cachedSnapshot._snapshotOutputMarker,
  _codexRolloutHistoryActive: S.codexRolloutHistory._codexRolloutHistoryActive, headlessWorker: S.headlessWorker, _liveRolloutSnapshotComposeDecision: S._liveRolloutSnapshotComposeDecision,
  _composeCodexRolloutResp: S.codexRolloutHistory._composeCodexRolloutResp, _cacheSerializedSnapshot: cachedSnapshot._cacheSerializedSnapshot, recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic, _sessionStream: S._sessionStream,
  _sendWsJsonBounded: terminalTail._sendWsJsonBounded,
  _ensureCodexThreadLinkOffThread: loadMessages._ensureCodexThreadLinkOffThread, _sessionCapture: S._sessionCapture, _canonicalAgentWebEventAtIngress: stateSync._canonicalAgentWebEventAtIngress,
  agentSessionKernel: S.agentSessionKernel, _streamEventWsPayload: stateSync._streamEventWsPayload, _markStreamBehind: terminalTail._markStreamBehind, _stateSyncClientLedger: S._stateSyncClientLedger,
  _lifecycleVisibilityObserved: S._lifecycleVisibilityObserved, _lifecycleVisibilityGrace: S._lifecycleVisibilityGrace,
  _cancelGeometryRevokeGrace: executeGeometry._cancelGeometryRevokeGrace, _revokeTerminalGeometryOwnerForIneligibleViewer: executeGeometry._revokeTerminalGeometryOwnerForIneligibleViewer,
  _markLifecycleFocus: broadcastAnalysis._markLifecycleFocus, _claimGeometryFocus: executeGeometry._claimGeometryFocus,
  _pushViewingToWorker: stateSync._pushViewingToWorker,
  replayParkedGeometryClaim: S.sessionGeometryAuthorityHandler.replayParkedGeometryClaim,
  // The unified `_refreshSerializedSnapshotCache` reads this
  // flag from the deps it is handed, so NOT passing it here left the
  // stale-grid embargo `undefined` -- i.e. OFF in production -- for every
  // coalescer entry the unsubscribe pre-cache created. Same value the state-sync
  // side is given below.
  CTM_STALE_GRID_EMBARGO_ENABLED: S.CTM_STALE_GRID_EMBARGO_ENABLED, isSecondaryViewer: imageDelivery._isSecondaryViewer, notifyViewerRole: executeGeometry._notifyViewerRole, dbModule: S.dbModule, workerRetention: S.delegateWorker, onReviewKeysChanged: (gained, lost) => S._nativeSubagentRuntime && S._nativeSubagentRuntime.onReviewKeysChanged(gained, lost), // Role-on-attach: rationale + why this sits after the pinned marker are in lib/ws/lifecycle.js; dbModule+workerRetention let handleView validate reviewIds and stamp the owner-open fact; onReviewKeysChanged rebuilds a lead's native list when the reader opens/closes one of its tabs
  // A wake for a restore-window-pending id is held on the SAME verdict module the terminal
  // bootstrap consults (server/init/11.js); kept after the pinned marker above (source-pin b1-frame-viewport-lifecycle-configure).
  restoreWindowPending: (id) => S._restoreWindowPending(id),
  retainRestoreWake: (id, ws, opts) => S._restoreWindowVerdict.retainRestoreWake(id, ws, opts),
  // Readiness ledger + hostId lookup + revive action, so a
  // pre-cache-created coalescer entry records its hard-deadline miss too.
  hostHealth: S.hostHealth, sessionHostManager: S.sessionHostManager, _reviveUnresponsiveHost: S._reviveUnresponsiveHost,
});
S.wsLifecycleApi.register();

// The state-sync family ('ack', 'nack',
// 'frame-receipt', 'keyframe-req', 'snapshot') moved to
// lib/ws/state-sync.js. Verbatim move -- every dependency name below is
// identical to the case bodies' original server.js identifier, so this is
// a straight closure-to-configure() rewire, not a rename. Same TDZ-safe
// placement as wsLifecycleApi.configure() above.
S.wsStateSyncApi.configure({
  recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic, FRAME_PROTOCOL_V2: S.FRAME_PROTOCOL_V2, _stateSyncClientLedger: S._stateSyncClientLedger, _noteTypingInteraction: wsOutbound._noteTypingInteraction,
  headlessWorker: S.headlessWorker, _reportWorkerIpc: wsOutbound._reportWorkerIpc, admitV2ContentRecovery: S.admitV2ContentRecovery,
  markV2ContentRecoveryConsumed: S.markV2ContentRecoveryConsumed, _requestKeyframeGrant: wsOutbound._requestKeyframeGrant, _pushSecondarySnapshots: executeGeometry._pushSecondarySnapshots,
  geometry: { recordDimensions: imageDelivery._recordViewerDims, dimensions: S._viewerDimensions },
  frameReceiptResizeDecision: S.frameReceiptResizeDecision,
  _subscribeStateSyncClient: wsOutbound._subscribeStateSyncClient, _noteKeyframeReqDropped: wsOutbound._noteKeyframeReqDropped, _impliedView: stateSync._impliedView, isV2ContentRecoveryConsumed: S.isV2ContentRecoveryConsumed,
  normalizeSnapshotScrollbackRows: S.normalizeSnapshotScrollbackRows, sendTerminalSessionUnavailableSnapshot: cachedSnapshot.sendTerminalSessionUnavailableSnapshot, isMemdaLikeSession: S.isMemdaLikeSession,
  _sendMemdaSessionHistory: S.memdaHistoryServe._sendMemdaSessionHistory,
  _sendMemdaHistoryErrorFrame: S.memdaHistoryServe._sendMemdaHistoryErrorFrame, _wsSend: wsOutbound._wsSend,
  _maybeAutoStartDeferredRestore: cachedSnapshot._maybeAutoStartDeferredRestore, sendDeferredRestoreStatus: cachedSnapshot.sendDeferredRestoreStatus, CTM_PREWARM_INTERACTIVE_GATE: S.CTM_PREWARM_INTERACTIVE_GATE,
  _interactiveSerializePending: cachedSnapshot._interactiveSerializePending, _resolveRestoredHeadlessRequestGrid: restoreIdentity._resolveRestoredHeadlessRequestGrid, decideServeGrid: S.decideServeGrid,
  CTM_STALE_GRID_EMBARGO_ENABLED: S.CTM_STALE_GRID_EMBARGO_ENABLED, _admitStaleGridServe: wsOutbound._admitStaleGridServe, _sendRestoredScrollbackSnapshotFile: restoreIdentity._sendRestoredScrollbackSnapshotFile,
  _ensureScrollbackTailCache: cachedSnapshot._ensureScrollbackTailCache, cachedSnapshotMatchesAuthority: cachedSnapshot.cachedSnapshotMatchesAuthority, _serializedSnapshotIsBlank: terminalTail._serializedSnapshotIsBlank,
  sendCachedSnapshot: cachedSnapshot.sendCachedSnapshot, _snapshotOutputMarker: cachedSnapshot._snapshotOutputMarker, _codexRolloutHistoryActive: S.codexRolloutHistory._codexRolloutHistoryActive,
  _liveRolloutSnapshotComposeDecision: S._liveRolloutSnapshotComposeDecision, _composeCodexRolloutResp: S.codexRolloutHistory._composeCodexRolloutResp,
  _cacheSerializedSnapshot: cachedSnapshot._cacheSerializedSnapshot, _wsClientAsset: handleClient._wsClientAsset, _coalesceSnapshotSynchronizedFrames: cachedSnapshot._coalesceSnapshotSynchronizedFrames,
  _restoreMirrorToPtyGridAfterSerialize: restoreIdentity._restoreMirrorToPtyGridAfterSerialize, _observeSessionRuntimePaint: wsOutbound._observeSessionRuntimePaint,
  // Readiness
  // ledger + hostId lookup + the revive action, threaded in the same
  // verbatim-by-name convention as every other collaborator above.
  hostHealth: S.hostHealth, sessionHostManager: S.sessionHostManager, _reviveUnresponsiveHost: S._reviveUnresponsiveHost,
});
S.wsStateSyncApi.register();

// A DESKTOP terminal keystroke ends the phone's borrow -- a human is at the
// terminal now, so the width it is showing is no longer the phone's to hold. Wrapped HERE, at the one
// composition site that registers the WS `input` verb (lib/ws/input.js), and NOT in the file's own
// `handleInput`: the phone's HTTP screen/submit path reaches handleInput through the remoteSessionsApi
// table above, so it never passes through this wrapper. A non-socket caller (an HTTP stub, a test)
// carries no `send`, and is skipped rather than gating on the borrow.
function _endGeometryBorrowOnDesktopInput(ws, msg) {
  if (typeof ws?.send !== 'function') return;
  const sessionId = String(msg?.id || '');
  if (!sessionId) return;
  const session = S.getSession(sessionId);
  if (session) S.geometryBorrow.end(session, sessionId, 'desktop-input');
}

// The input family: 'input', 'interrupt-session',
// 'submit-prompt', 'resume-prompt-select',
// 'revalidate-recovered-prompt', 'resume-retry', 'attach-image',
// 'attach-image-reference', 'image-deliver-now' moved to lib/ws/input.js.
// Same TDZ-safe placement and verbatim-by-name convention as
// wsStateSyncApi.configure() above.
S.wsInputApi.configure({
  // Wrapped, not replaced -- the borrow is ended for the session the frame names, then the
  // write proceeds exactly as before (see _endGeometryBorrowOnDesktopInput above).
  handleInput: (ws, msg) => { _endGeometryBorrowOnDesktopInput(ws, msg); return imageDelivery.handleInput(ws, msg); },
  handleResumeRetry: imageDelivery.handleResumeRetry, handleAttachImage: imageDelivery.handleAttachImage, handleAttachImageReference: imageDelivery.handleAttachImageReference,
  handleImageDeliverNow: imageDelivery.handleImageDeliverNow, _injectSessionInterrupt: remoteTerminal._injectSessionInterrupt, submitPromptToSession: remoteTerminal.submitPromptToSession, _sendWsJsonBounded: terminalTail._sendWsJsonBounded,
  _selectResumePromptChoice: remoteTerminal._selectResumePromptChoice, RECOVERED_PROMPT_RESCUE_ENABLED: S.RECOVERED_PROMPT_RESCUE_ENABLED,
  _resumeLifecycleCoordinator: S._resumeLifecycleCoordinator, recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic,
});
S.wsInputApi.register();

// The terminal-attach group: the attach/
// activation/reconnect/resize cluster moved to lib/ws/terminal-attach.js.
// Same TDZ-safe placement and verbatim-by-name convention as
// wsInputApi.configure() above.
S.wsTerminalAttachApi.configure({
  handleCreatePrepared: apiResume.handleCreatePrepared, CTM_WAKE_MANIFEST_ENABLED: S.CTM_WAKE_MANIFEST_ENABLED, _subscribeStateSyncClient: wsOutbound._subscribeStateSyncClient, _scheduleWakeManifest: wsOutbound._scheduleWakeManifest,
  handleAttach: S.attachGeometry.handleAttach, handleSessionInventory: imageDelivery.handleSessionInventory,
  handleTerminalBootstrap: S.attachGeometry.handleTerminalBootstrap, handleTerminalBootstrapAck: imageDelivery.handleTerminalBootstrapAck,
  headlessWorker: S.headlessWorker, _runtimeApprovalExecutor: S._runtimeApprovalExecutor,
  _reportWorkerIpc: wsOutbound._reportWorkerIpc,
  _approvalAttentionFrame: S._approvalAttentionFrame, _clearApprovalAttentionForRequest: S._clearApprovalAttentionForRequest,
  handleResize: S.attachGeometry.handleResize, handleReflow: S.attachGeometry.handleReflow, handleReconcile: phandleKill.handleReconcile, handleFlow: imageDelivery.handleFlow, handleSecondarySnapshotRetry: handleClient.handleSecondarySnapshotRetry, handleDetach: imageDelivery.handleDetach,
  _subscribeTerminalTail: terminalTail._subscribeTerminalTail, _unsubscribeTerminalTail: terminalTail._unsubscribeTerminalTail, _ensureCodexThreadLinkOffThread: loadMessages._ensureCodexThreadLinkOffThread, remoteCreateDeps: { recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic }, errorSink: S.errorSink,
});
S.wsTerminalAttachApi.register();

// The memda-control group: the Memda message/
// history/permission/model-preference cluster moved to
// lib/ws/memda-control.js. This is the LAST group of the move -- the legacy
// `switch (msg.type)` in _wsMessageHandler is now fully deleted;
// wsRouter.dispatchWs() is the only dispatch. Same TDZ-safe placement and
// verbatim-by-name convention as wsInputApi.configure() above.
S.wsMemdaControlApi.configure({
  handleMemdaMessage: readStored.handleMemdaMessage, recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic,
  _scheduleMemdaProjectionRepair: runCtm._scheduleMemdaProjectionRepair, memdaHistoryRepairMetrics: S.memdaHistoryRepairMetrics,
  handleMemdaHistoryRequest: S.memdaHistoryServe.handleMemdaHistoryRequest,
  _sendMemdaHistoryReply: S.memdaHistoryServe._sendMemdaHistoryReply,
  handleMemdaCancel: pactiveSession.handleMemdaCancel, handleMemdaPermissionResponse: pactiveSession.handleMemdaPermissionResponse, _persistMemdaSessionModelPreference: smartRouting2._persistMemdaSessionModelPreference,
});
S.wsMemdaControlApi.register();

// --- Auto Title Generation + Session ID Healer ---
// Bodies moved to server/boot.js (createBootJobs) — see the shim
// wired near the update-checker above (`_bootJobs`, `readPackageVersion` require site).
// `runAutoTitleGeneration` / `healStartupTaskSessionIds` are the `const`s bound there.

// Listener retry / soft-degrade policy lives in lib/server-listeners.js so it
// can be unit-tested without binding real ports. Behavior summary:
//   - EADDRINUSE: fast linear-backoff retry up to MAX_LISTEN_ATTEMPTS (handles
//     "previous process hasn't released the port yet").
//   - EADDRNOTAVAIL / EINVAL: bind interface not currently present (e.g.
//     Tailscale logged out). The matching loopback listener — added by
//     buildCtmListenerConfigs when CTM_HOST is non-loopback — keeps serving,
//     and a slow background retry re-binds the missing-interface listener when
//     the interface returns. So signing back into Tailscale restores remote
//     access without restarting CTM.
//   - Any other error: that listener is permanently failed for this run.
// Fatal exit only when no listener is bound AND no retry is pending.
S._listenerSlowRetryMs = Math.max(
  5_000,
  Number(process.env.CTM_LISTENER_SLOW_RETRY_MS) || 30_000
);
S._listenerCoordinator = S.createListenerRetryCoordinator({
  listeners: S._listenerServers,
  logger: console,
  slowRetryMs: S._listenerSlowRetryMs,
});

// B1: the old chain here was
// `_prepareDbOwnerAndArm().then(async () => { ...; return
// _listenerCoordinator.start(); }).catch(() => { process.exitCode = 1 })` —
// a single rejection ANYWHERE in that chain (e.g. a runBootRepairs
// worker-request timeout) permanently skipped listener activation, with no
// retry, and process.exitCode is inert while anything keeps the event loop
// alive (the db-owner worker thread did).
//
// _prepareDbOwnerAndArm() itself is awaited plain, unconditionally
// fail-closed — the anti-goal here is explicit: "do not serve traffic before
// the DB is actually usable." Identity setup, configureOwnerMutations, the
// store-mutation bridges, and write enforcement are genuinely load-bearing
// for correctness, so a failure there must still abort boot (the watchdog is
// the backstop for that case). The ONLY tolerated failure inside it is
// runBootRepairs specifically — see the try/catch around that one call.
//
// The remaining steps below ARE individually guarded via
// runGuardedBootSequence (lib/server-listeners.js), because none of them —
// media-store prep, analysis-cache migration — is load-bearing for
// correctness either, so a failure in one must never re-skip listener
// activation. Kill switch (default ON in source): CTM_BOOT_DEGRADED_LISTEN
// !== '0'; set to '0' to restore the old fail-closed behavior for these too.

apiDiagnostics2._bootAndArmListener().catch((error) => {
  console.error('[db-owner] startup failed before listener activation:', error.message);
  process.exitCode = 1;
});

// Boot sequence runs once on the FIRST listener that successfully binds —
// not exclusively on the primary. This is what lets CTM keep starting cleanly
// when the primary interface (e.g. Tailscale IP) isn't currently available:
// the loopback listener binds, the boot sequence runs against it, and the
// retry coordinator brings the primary up later in the background.
S._bootSequenceStarted = false;
S._transcriptFtsBackfillTimer = null;
S._transcriptFtsBackfillCursor = 0;
S._TRANSCRIPT_FTS_BACKFILL_INTERVAL_MS = Math.max(250, Math.min(60_000,
  Number(process.env.CTM_TRANSCRIPT_FTS_BACKFILL_INTERVAL_MS) || 1_000));
S._TRANSCRIPT_FTS_BACKFILL_START_DELAY_MS = Math.max(0, Math.min(5 * 60_000,
  Number(process.env.CTM_TRANSCRIPT_FTS_BACKFILL_START_DELAY_MS) || 30_000));

S._notifyListenerReadyAndInitializeMicrosoftOwner = () => S._microsoftOwnerServer.notifyListenerReady(S.sdNotify);

// The owner-ask lane — this machine's
// owner-ask outbox, the hub store and GET /api/owner-asks. Runs after init/13.js configured
// S.hubBridgeAccess; the body is lib/api/owner-asks.js bootOwnerAsks (DI: lib may not require server/).
require('../../lib/api/owner-asks').bootOwnerAsks(S, { waitState, wsOutbound, handleMemda });
// A pushed pairing-queue change pokes every browser.
require('../../lib/phone-pairing-hub').setBrowserBroadcast((frame) => waitState.broadcastToAll(frame));

// Fire the boot sequence on whichever listener becomes ready first. The
// function is idempotent (_bootSequenceStarted guard), so subscribing on
// every listener is safe — only the first 'listening' actually runs the body.
for (const listener of S._listenerServers) {
  listener.server.on('listening', runBoot._runBootSequence);
}
