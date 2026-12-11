'use strict';
const S = require('../state');
const getConversation = require('../parts/01-get-conversation');
const programLane = require('../parts/02-program-lane');
// Cycle break (dependency-lint / round3 memda-scc-size): parts reach 01-get-conversation through state bound here, after
// every part loads, instead of requiring it back.
S.resolveApiBaseUrl = getConversation.resolveApiBaseUrl;




S.ctmSessionContext = require('../../ctm-session-context');




S.apiFailureUntil = 0;
S.lastApiFailure = null;

// The conversation change feed. API only: there is
// no direct-DB fallback (Memda never opens task-manager.db), so every failure is a
// { ok: false, reason } result. A 503 { deferred: true } resolves to
// { ok: false, deferred: true, retry: true } so the subscriber can report ctm_deferred.
S._feedUnavailable = () => ({ ok: false, source: 'ctm-api', authority: 'ctm', reason: 'ctm_api_required' });

// Follows the paged worker projection to its end and merges by_provider across
// pages. A complete list or an error: never a partial list as success.



// (lead-aware wait): one CTM wait call is capped at 240 s so the response headers
// always land inside Node's global-fetch headersTimeout (300 s) -- the observed failure was
// a 540 s wait rejecting with "fetch failed" (UND_ERR_HEADERS_TIMEOUT) because CTM sends
// nothing until it wakes. _splitCtmWait re-issues while the result is woke_on 'timeout' and
// wait time remains, and returns the last result with waited_ms summed across the calls.


// The three modes CTM's wait routes accept (packages/ctm/lib/api/sessions.js
// parseWatchMode). 'on' is CTM's own default, so it is never sent; an unrecognized value is
// dropped rather than forwarded to a 400 watch_invalid.
S.WATCH_MODES = Object.freeze({ on: 'on', silent: 'silent', off: 'off' });

// GET /api/sessions/delegate/admission. Returns packages/ctm/lib/worker-
// admission.js's snapshot() verbatim -- { [alias]: { recent_throttles, throttled_until,
// quota_held, reason, refusals, last_refusal_at } } -- mcp-server.js's memda_list_worker_routes handler merges
// health:'throttled' onto the matching route from this. Same auth env order as every other
// _ctmDelegateCall in this file (no separate auth path for a read-only admission read).
//
// One CTM request per 5 s window, shared by concurrent callers, failures
// included (a failed call rethrows the same error until the window ends). `options.now` is
// the injectable clock; resetApiState() clears the cache.

S.admissionCache = null;

// GET /api/sessions/github-account?agent_session_id= — the GitHub account selector PERSISTED for one
// caller's session. Same authenticated helper as every other CTM call
// (`_ctmDelegateCall` -> resolveApiBaseUrl + the runtime bearer): no host argument, no model override,
// no second transport and no retry loop.
//
// The caller identity rides as `agent_session_id` and CTM resolves it against its own session map; a
// SUPPLIED unknown identity answers with a typed refusal, never another (or default) session's
// account. The answer is relayed verbatim: a structured non-2xx body is a FIRST-CLASS result the tool
// layer classifies into `account_required` / `context_unavailable`, and only a transport failure
// throws. Nothing is cached — the binding decides which account a session reads with, so it is asked
// on every call.



// The HTTP leash for one wait slice. CTM sends no bytes until the ask settles or its own 10-minute cap
// expires, and Node's global-fetch headersTimeout is 300 s (the observed worker-wait failure was a
// `fetch failed` / UND_ERR_HEADERS_TIMEOUT), so one call is capped at 240 s and re-issued while the
// ask is still open — the same split `_splitCtmWait` uses for memda_worker_wait.


// GET /api/agent-memory/repositories — the registered-repository list
// the import loop proves a native note against before it stamps it. Same authenticated helper and the
// same bounded timeout style as `agentMemoryScope` beside it (`_ctmDelegateCall` -> resolveApiBaseUrl
// + the runtime bearer): no host argument, no model override, no second transport and no retry loop.
//
// A transport failure or a structured non-2xx refusal THROWS (a typed error carrying its `code`) and is
// NEVER flattened into an empty list: "could not ask CTM" must not read as "nothing is registered",
// which would unstamp every note on the machine.
async function agentMemoryRepositories(options = {}) {
  const env = options.env || process.env;
  try {
    return await programLane._ctmDelegateCall('/api/agent-memory/repositories', {
      timeoutMs: options.timeoutMs ?? 1000,
      env,
    });
  } catch (err) {
    // RETHROW: always typed. A transport failure (no resolvable base URL, an aborted/timeout fetch) is
    // normally code-less, so it gets this call's own fixed code; a CTM refusal keeps CTM's own code.
    if (err && err.code) throw err;
    const failure = new Error('ctm_repositories_unavailable');
    failure.code = 'ctm_repositories_unavailable';
    failure.cause = err;
    throw failure;
  }
}

S.__module.exports = {
  resolveApiBaseUrl: getConversation.resolveApiBaseUrl,
  // The one authenticated transport, exported for the ordinary corpus client (memory/source-corpus-client.js).
  apiFirst: getConversation.apiFirst,
  getHealth: getConversation.getHealth,
  searchSessions: getConversation.searchSessions,
  getSessionContext: getConversation.getSessionContext,
  getRemoteAccessStatus: getConversation.getRemoteAccessStatus,
  getActiveCodingSessionIds: getConversation.getActiveCodingSessionIds,
  buildContextPack: getConversation.buildContextPack,
  backfillMessageIndex: getConversation.backfillMessageIndex,
  getConversationChanges: getConversation.getConversationChanges,
  getConversationItems: getConversation.getConversationItems,
  listInjections: getConversation.listInjections,
  getInjectionTurn: getConversation.getInjectionTurn,
  ackConversationChanges: getConversation.ackConversationChanges,
  listWorkerRoutes: programLane.listWorkerRoutes,
  modelAvailability: programLane.modelAvailability,
  expandWorkerRegistry: programLane.expandWorkerRegistry,
  fetchWorkerRegistry: programLane.fetchWorkerRegistry,
  delegateWorker: programLane.delegateWorker,
  delegateAdmission: programLane.delegateAdmission,
  delegateParent: programLane.delegateParent,
  agentMemoryScope: programLane.agentMemoryScope,
  // The registered-repository list, beside the scope call it is read with.
  agentMemoryRepositories,
  getGithubSessionBinding: programLane.getGithubSessionBinding,
  workerStatus: programLane.workerStatus,
  fetchWorkerOutcomeFacts: programLane.fetchWorkerOutcomeFacts,
  waitForWorkers: programLane.waitForWorkers,
  landingStatus: programLane.landingStatus,
  landingSubmit: programLane.landingSubmit,
  landingOwnerMerge: programLane.landingOwnerMerge,
  programGrantRequest: programLane.programGrantRequest,
  programGrantCheck: programLane.programGrantCheck,
  programGrantConsume: programLane.programGrantConsume,
  programGrantRevoke: programLane.programGrantRevoke,
  programPublicationHoldGet: programLane.programPublicationHoldGet,
  programPublicationHoldSet: programLane.programPublicationHoldSet,
  programStart: programLane.programStart,
  programBoard: programLane.programBoard,
  // The read-only usage-limit episode read the memda_program_usage_limit tool joins
  // against the program's lanes.
  usageLimitEpisodes: programLane.usageLimitEpisodes,
  programLaneCreate: programLane.programLaneCreate,
  // The routing fold's batched cell-move post — one call per fold, resolved by
  // memory/routing-rules.js#defaultCellMoveNotifier.
  postLeadPolicyCellMoves: programLane.postLeadPolicyCellMoves,
  programStaffingSet: programLane.programStaffingSet,
  programReport: programLane.programReport,
  programLaneMessage: programLane.programLaneMessage,
  // The EM's answer door — settles the lane's open question rows.
  programLaneAnswer: programLane.programLaneAnswer,
  // The EM's approval door beside the answer door it is modelled on.
  programLaneApproval: programLane.programLaneApproval,
  // The EM's hub-access door — decides a lane's
  // hub ask only on the owner's own words naming the machine (or the ask's #ref).
  programLaneHubAccess: programLane.programLaneHubAccess,
  // The EM's key door — the keystroke that answers a lane blocked on a dialog.
  programLaneKey: programLane.programLaneKey,
  programLaneEnd: programLane.programLaneEnd,
// The EM's follow-up door — file/settle/list the program's
  // "pending next" items, beside the lane doors it is modelled on.
  programFollowup: programLane.programFollowup,
  programLaneResume: programLane.programLaneResume,
  // The per-program lane SUGGESTION, beside the lane doors it governs.
  programLaneSuggestion: programLane.programLaneSuggestion,
  // The program's own end door.
  programEnd: programLane.programEnd,
  programLaneModel: programLane.programLaneModel,
  programTrial: programLane.programTrial,
  // The arm-B lane lead's checkpoint door.
  checkpointReview: programLane.checkpointReview,
  programRulingAdd: programLane.programRulingAdd,
  programRulingRevoke: programLane.programRulingRevoke,
  programAdopt: programLane.programAdopt,
  programHandin: programLane.programHandin,
  programBatchClose: programLane.programBatchClose,
  programBatchStatus: programLane.programBatchStatus,
  // The /sa watch list.
  programWatch: programLane.programWatch,
  programUnwatch: programLane.programUnwatch,
  // The three owner-question doors.
  ownerQuestionOpen: programLane.ownerQuestionOpen,
  ownerQuestionClose: programLane.ownerQuestionClose,
  ownerQuestionsMine: programLane.ownerQuestionsMine,
// The ask-status read — where an owner ask
  // stands, and (with waitMs) the decision; the transport the memda_owner_ask_status tool reuses.
  ownerAskStatus: programLane.ownerAskStatus,
  // The session ask/reply doors.
  sessionAskCreate: programLane.sessionAskCreate,
  sessionAskReply: programLane.sessionAskReply,
  sessionAskList: programLane.sessionAskList,
  sessionAskWait: programLane.sessionAskWait,
  resumeWorker: programLane.resumeWorker,
  stopWorker: programLane.stopWorker,
  resetApiState: programLane.resetApiState,
};