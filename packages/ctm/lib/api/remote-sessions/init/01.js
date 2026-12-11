'use strict';
const S = require('../state');
const functions1 = require('../parts/01-functions');
const functions2 = require('../parts/02-functions');



// Four remote-session handlers move out of server.js VERBATIM --
// handleRemoteApi, _sendRemoteTerminalSubmission, _selectRemoteTerminalChoiceBody and
// _observeRemoteSubmission. Each body is identical to server.js's declaration except for the
// `_deps.` prefix on every identifier that used to resolve to a server.js top-level binding
// proven by
//   node tools/move-only-check.js --from HEAD:packages/ctm/server.js \
//     --to packages/ctm/lib/api/remote-sessions.js \
//     --names handleRemoteApi,_sendRemoteTerminalSubmission,_selectRemoteTerminalChoiceBody,_observeRemoteSubmission
//
// This module registers NO routes. The /api/remote/ prefix stays dispatched by
// lib/api/access.js (`_deps.handleRemoteApi`); server.js now points that key at this module's
// export instead of its own (deleted) declaration. Callers left in server.js reach the moved
// functions through this module's exports.
//
// Injected deps, per function:
//   handleRemoteApi (53): QRCode, REMOTE_TERMINAL_SUBMIT_DELAY_MS, REMOTE_TERMINAL_SUBMIT_SETTLE_MAX_MS, REMOTE_TERMINAL_SUBMIT_SETTLE_QUIET_MS, _activateDeferredSession, _cancelMemdaSessionTurn, _createRemoteSubmissionRecord, _getHeadlessRows, _healRemoteSubmissionRows, _injectSessionInterrupt, _isLiveTerminalSession, _isMemdaChatThreadId, _isMemdaModelConfigurableSession, _mainDbCensus, _persistMemdaSessionModelPreference, _recordRuntimeInputAcceptedForSession, _recordRuntimeInputResultForSession, _remoteCommandRuntime, _remoteHostedPairingReady, _remoteRelayBootInstance, _remoteRelayStatusPayload, _remoteSessionSummary, _remoteSubmissionPublic, _respondToRemoteApproval, _runtimeInputBaseForSession, _selectRemoteTerminalChoice, _selectResumePromptChoice, _sendRemoteJson, _sendRemoteMemdaThreadMessage, _snapshotOutputMarker, _storeRemoteSubmissionStatus, _waitForTerminalRenderSettle, _memdaModelSelectionForActiveSession, _writeLockBusyApiError, closeWsForDeviceIds, dbModule, deliverAcpSubmission, emitHumanSubmit, handleInput, handleMemdaMessage, isAcpSession, mobileAuthStore, phoneOwnerRoute, readMobileJsonBody, recordSessionDiagnostic, remoteRelayProtocol, remoteRelayStore, remoteSubmissionObserver, requestOrigin, sessions, terminalComposerState, memdaClient.
//   _sendRemoteTerminalSubmission (33): REMOTE_TERMINAL_SUBMIT_DELAY_MS, REMOTE_TERMINAL_SUBMIT_SETTLE_MAX_MS, REMOTE_TERMINAL_SUBMIT_SETTLE_QUIET_MS, _createRemoteSubmissionRecord, _getHeadlessViewportRead, _instanceIdentityAccess, _isLiveTerminalSession, _markQueueAutosendDirty, _ownerRecovery, _providerActivelyGenerating, _recordRuntimeInputAcceptedForSession, _recordRuntimeInputResultForSession, _remoteTerminalSubmissionBlocker, _remoteTerminalSubmissionText, _remoteTerminalSubmissionWritePayload, _runtimeInputBaseForSession, _runtimeInputFailureResultForError, _scheduleRemoteSubmissionObservation, _snapshotOutputMarker, _storeRemoteSubmissionStatus, _terminalProcessGeneration, _waitForTerminalRenderSettle, dbModule, handleInput, promptSubmissionContract, recordSessionDiagnostic, remoteRelayStore, remoteTerminalTarget, rootDeliveryRuntime, rootTerminalInputGateway, sessions, stripAnsi, telemetry.
//   _selectRemoteTerminalChoiceBody (12): SELECT_CHOICE_FRAME_GAP_MS, _getHeadlessTextRead, _isLiveTerminalSession, _recordRuntimeInputAcceptedForSession, _recordRuntimeInputResultForSession, _resumeChoiceClickRepair, _runtimeInputBaseForSession, _waitForTerminalRenderSettle, handleInput, recordSessionDiagnostic, sessions, terminalChoice.
//   _observeRemoteSubmission (17): REMOTE_SUBMISSION_FINAL_STATUSES, REMOTE_SUBMISSION_OBSERVE_DELAYS_MS, REMOTE_TERMINAL_ENTER_RETRY_MIN_ELAPSED_MS, _getHeadlessRows, _isLiveTerminalSession, _isWebPromptSubmission, _readPromptSubmissionByMessageId, _remoteSubmissionDurablePromptMatch, _remoteSubmissionObservationCurrent, _scheduleRemoteSubmissionObservation, _snapshotOutputMarker, _storeRemoteSubmissionStatus, handleInput, recordSessionDiagnostic, remoteSubmissionObserver, sessions, submissionAck.
//
// Mutability: the only dep that is `let` in server.js and reassigned there is
// _ownerRecovery (declared server.js:674, assigned server.js:7922), so server.js injects it as a
// GETTER. Every other dep is an immutable `const`/function declaration and is passed by value.
// No moved body assigns to any server.js top-level binding (checked mechanically).
//
// Two injection notes:
//   1. handleRemoteApi's one inline `require('./lib/env-flags')` is the ONE non-verbatim line: it
//      becomes this module's own static `require('../env-flags')` (same file, path relative to
//      lib/api/). Injecting server.js's `require` instead is a loader-value transfer the public
//      runtime closure guard refuses, so move-only-check reports exactly this one difference.
//   2. A dep in SHORTHAND object-property position cannot carry the prefix without changing
//      Property.shorthand, which move-only-check compares. handleInput is bound at
//      module scope and assigned in configure() instead.
//
// handleRemoteApi's `sendSessionMessage`
// is no longer byte-identical to server.js's declaration -- a LIVE ACP (DeepSeek Harness) session
// has no ptyProcess, so the phone's reply was refused `session_not_live` at this door. The door now
// admits it and hands the prompt to the SAME lane the desktop uses (`dshPromptLane.wrapDeliver` ->
// `deliverAcp`), injected as `deliverAcpSubmission({sessionId, text, parentReceiptId, source,
// attachments})`; `isAcpSession` (lib/session-transport.js) is the predicate. The phone's message id
// becomes the receipt/submission id, so the lane's own storeStatus (_storeRemoteSubmissionStatus)
// updates the row the phone polls. A non-live ACP session (no `_acpProcess`, or exited) keeps the
// existing `session_not_live` / deferred-activate answers, and a PTY session is untouched.

S._deps = null;
S.handleInput = null;

{ const __split_t = require('../../../prompt-image-path-refs'); S.extractHostImagePathRefs = __split_t.extractHostImagePathRefs; }
S.__module.exports = {
  configure: functions1.configure,
  handleRemoteApi: functions1.handleRemoteApi,
  _sendRemoteTerminalSubmission: functions1._sendRemoteTerminalSubmission,
  _selectRemoteTerminalChoiceBody: functions2._selectRemoteTerminalChoiceBody,
  _observeRemoteSubmission: functions2._observeRemoteSubmission,
  _recordPhonePromptImageRefs: functions1._recordPhonePromptImageRefs, // Exported so the send-path tests can drive the recorder directly
};