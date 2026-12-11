'use strict';
const S = require('../state');
const pconfigure = require('../parts/01-configure');
const handleMemda = require('../parts/02-handle-memda');



// Seam 1 — `_handleMemdaMessageWithTranscriptLease`
// (server.js:57265-58442, 1,178 lines) moved here VERBATIM. This is the body of
// a Memda chat turn once `handleMemdaMessage` has already taken the transcript
// mutation lease: envelope acceptance, smart-routing, model/reasoning
// resolution, the streaming turn against memda-client, transcript append,
// terminal classification and the durable-row sync afterwards.
//
// Only the *inner* half moved. `handleMemdaMessage` stays in server.js because
// five non-WS call sites reach it directly (the HTTP relay at :18434, the
// queue drain, the review path, the restore path and the WS
// `case 'memda-message'`); this function had exactly ONE caller, the
// `withTranscriptMutation(session, 'send', ...)` wrapper inside it. server.js
// keeps NO copy of the body and no delegator — the single call site now calls
// through this module.
//
// Not registered on lib/ws-router.js: the WS type `memda-message` is owned by
// `handleMemdaMessage`, which did not move, so there is no switch case for this
// seam to delete. Registering the type here would strand the five direct
// callers and trip tests/ws-router-parity.test.js's dual-presence rule.
//
// The body is byte-identical to the pre-move source except for the four lines
// noted below. Every identifier it used to
// close over from server.js scope is now either required directly below (pure
// lib/ modules) or destructured out of the explicit injected surface at the top
// of the handler (server.js functions, computed flag values, and the three
// root-layer singletons lib/ is not allowed to import). No timers live in this
// body. The no-pin default model comes from Memda (injected owner resolver), never the env.
//
// Two deliberate, behaviour-preserving edits to the body, both required by rules
// this file is newly subject to as a lib/ module:
//   - the two `sessions.get(...)` reads became `getSession(...)`, server-state.js's
//     accessor (literally `sessions.get(id)`), because CLAUDE.md's extraction-seam
//     rule and lint/session-access.config.json forbid touching the raw session map
//     outside server-state.js. Plain getSession, not requireSession: both call
//     sites have always branched on undefined rather than thrown. Same rewire
//     lib/ws/misc.js made.
//   - the two `catch {}` around JSON.parse of an error-response body carry an
//     explicit `expected:` disposition now, per the every-catch-gets-a-disposition
//     rule; they keep the new file's silent-catch ceiling at 0 rather than
//     ratcheting a fresh allowance into the ledger.

// --- pure lib/ modules: required directly (lib -> lib is inside the ladder) ---
S.serverConfig = require('../../../server-config');
S.smartRoutingManager = require('../../../smart-routing-manager');
S.runtimeApprovals = require('../../../runtime-approval-recorder');
S.runtimeRegistry = require('../../../runtime-registry');
S.memdaClient = require('../../../memda-client');
{ const __split_t = require('../../ws-broadcast'); S.broadcastWsFrameToSession = __split_t.broadcastWsFrameToSession; }
S.memdaTranscript = require('../../../memda-transcript');
S.remoteRelayStore = require('../../../remote-relay-store');
S.memdaHistoryRepairMetrics = require('../../../memda-history-repair-metrics');
{ const __split_t = require('../../../memda-runtime-turn-identity'); S.resolveMemdaRuntimeTurnId = __split_t.resolveMemdaRuntimeTurnId; }
{ const __split_t = require('../../../queue-send-admission'); S.deferQueueSend = __split_t.deferQueueSend; }
{ const __split_t = require('../../../runtime-turn-completion'); S.completeRuntimeTurnRecord = __split_t.completeRuntimeTurnRecord; }
{ const __split_t = require('../../../memda-turn-result-recovery'); S.beginMemdaTurnObservation = __split_t.beginMemdaTurnObservation; S.observeMemdaSessionTurnEvent = __split_t.observeMemdaSessionTurnEvent; S.clearMemdaTurnObservation = __split_t.clearMemdaTurnObservation; S.resolveMemdaTurnResult = __split_t.resolveMemdaTurnResult; }
{ const __split_t = require('../../../memda-turn-terminal'); S.classifyMemdaTurnOutcome = __split_t.classifyMemdaTurnOutcome; S.buildMemdaSuccessTerminalData = __split_t.buildMemdaSuccessTerminalData; S.memdaLivenessBumpForProgressEvent = __split_t.memdaLivenessBumpForProgressEvent; S.resolveMemdaResumeContext = __split_t.resolveMemdaResumeContext; }
{ const __split_t = require('../../../memda-goal-projection'); S.runtimeTurnProjectionForGoal = __split_t.runtimeTurnProjectionForGoal; }
{ const __split_t = require('../../../memda-ledger-bridge'); S.enqueueConversationEditBridge = __split_t.enqueueConversationEditBridge; }
{ const __split_t = require('../../../submission-ack'); S.memdaStoredTurnIdForPrompt = __split_t.memdaStoredTurnIdForPrompt; }
{ const __split_t = require('../../../memda-ready-retry'); S.createMemdaUnavailableError = __split_t.createMemdaUnavailableError; S.isRetriableMemdaReadyError = __split_t.isRetriableMemdaReadyError; S.retryMemdaReadyRequest = __split_t.retryMemdaReadyRequest; }
{ const __split_t = require('../../../memda-session-context'); S.resolveMemdaChatContext = __split_t.resolveMemdaChatContext; }
{ const __split_t = require('../../../memda-permission-reply'); S.resolveMemdaApprovalLifecycle = __split_t.resolveMemdaApprovalLifecycle; }
{ const __split_t = require('../../../memda-permission-expiry-push'); S.closeMemdaPermissionsForClosedRun = __split_t.closeMemdaPermissionsForClosedRun; }
{ const __split_t = require('../../../memda-ctm-history'); S.applyMemdaToolEvent = __split_t.applyMemdaToolEvent; S.cliFallbackToolToFlatEvent = __split_t.cliFallbackToolToFlatEvent; S.cloneToolCalls = __split_t.cloneToolCalls; S.projectMemdaBranchMessages = __split_t.projectMemdaBranchMessages; }
{ const __split_t = require('../../../memda-conversation-delete'); S.materializeConversationSource = __split_t.materializeConversationSource; }
{ const __split_t = require('../../../memda-external-actions'); S.auditExternalActionReply = __split_t.auditExternalActionReply; S.buildCurrentTurnExternalActionApprovalsForMessage = __split_t.buildCurrentTurnExternalActionApprovalsForMessage; S.buildExternalActionApprovalsForMessage = __split_t.buildExternalActionApprovalsForMessage; S.extractLatestPendingExternalActions = __split_t.extractLatestPendingExternalActions; }
{ const __split_t = require('@memda/shared/reasoning-control'); S.resolveReasoningControl = __split_t.resolveReasoningControl; S.validateReasoningEffort = __split_t.validateReasoningEffort; S.resolveCodingReasoningEffort = __split_t.resolveCodingReasoningEffort; }
{ const __split_t = require('../../../memda-turn-presentation'); S.createWaitingForModelEvent = __split_t.createWaitingForModelEvent; }
{ const __split_t = require('../../../memda-turn-ledger-transcript'); S.projectCanonicalTurnEvent = __split_t.projectCanonicalTurnEvent; }

// --- injected surface: everything the moved body used to close over from
// server.js. Ordered exactly as the destructure at the top of the handler. ---
S.REQUIRED_DEPS = Object.freeze([
  '_acceptMemdaSubmissionEnvelope',
  '_appendMemdaPart',
  '_appendMemdaTransportNotice',
  '_appendMemdaTurnTerminal',
  '_appendMemdaUserRowAtSubmit',
  '_broadcastRuntimeWorkState',
  '_broadcastMemdaSubmissionStatus',
  '_cacheMemdaSessionConversation',
  '_clearMemdaSessionWaiting',
  '_confirmMemdaSubmissionDelivery',
  '_createMemdaCancelledError',
  '_detachOwnerMutation',
  '_friendlyMemdaReadyFailure',
  '_handleMemdaSmartRoutingManagerTurn',
  '_hydrateMemdaSessionModelPreference',
  '_isMemdaTransportFailure',
  '_isMemdaTurnCancelled',
  '_loadMemdaTurnContextOffThread',
  '_markMeaningfulActivity',
  '_markServerSessionTurnClosed',
  '_markServerSessionTurnOpen',
  '_normalizeMemdaClientContextMessages',
  '_persistMemdaSessionOffThread',
  '_recordRuntimeInputResultForSession',
  '_recordMemdaTranscriptAppend',
  '_recordMemdaUsageSnapshotRuntimeTruth',
  '_refreshRuntimeGoalProjectionForSession',
  '_rejectMemdaSubmission',
  '_resolveMemdaTurnAttachments',
  'resolveMemdaDefaultModelSelectionFromOwner',
  '_runtimeInputBaseForSession',
  '_sendMemdaSubmissionStatus',
  '_setMemdaSessionWaiting',
  '_shortMemdaReadyError',
  '_smartRoutingIntentForMessage',
  '_syncMemdaDurableRowsAfterTurn',
  '_wakeMemdaQueueSoon',
  '_memdaLiveFrameOrderStamp',
  '_memdaModelPayload',
  '_memdaProgressTranscriptPart',
  '_wsSend',
  'broadcastSessionList',
  'errorSink',
  'normalizeMemdaClientModelSelection',
  'recordSessionDiagnostic',
  'setupQueueForSession',
  'CTM_HISTORY_DEFERRED_QUEUE',
  'CTM_SUBMIT_ACK_TRUTH',
  'MEMDA_ACTIVITY_RECENCY_ENABLED',
  'MEMDA_CHAT_READY_RETRY_DELAYS_MS',
  'MEMDA_TRANSPORT_LOST_SUMMARY',
  '_clearMemdaParkedPermissions',
  '_memdaClearOnCloseEnabled',
  '_memdaPermissionExpiryPushEnabled',
  'runtimeWorkRegistry',
  'dbModule',
  'queueEngine',
  'getSession',
  '_observeMemdaWorkspaceActivity',
]);

S._deps = null;

S.__module.exports = { configure: pconfigure.configure, handleMemdaMessageWithTranscriptLease: handleMemda.handleMemdaMessageWithTranscriptLease, REQUIRED_DEPS: S.REQUIRED_DEPS };