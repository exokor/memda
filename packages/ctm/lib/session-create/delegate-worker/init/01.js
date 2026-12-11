'use strict';
const S = require('../state');
const readWorker = require('../parts/01-read-worker');
const retireWorker = require('../parts/02-retire-worker');
// Cycle break (dependency-lint): part 01 reaches part 02 through state bound here, after both parts load,
// instead of requiring it back (02 already requires 01).
S.retireWorkerOnExit = retireWorker.retireWorkerOnExit; S._retainMsForSession = retireWorker._retainMsForSession;
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;



// createWorkerSession is the one place a worker's cmd/args/env is decided
// and its identity is stamped -- POST /api/sessions/delegate (lib/api/sessions.js) is a thin
// HTTP wrapper around it.
//
// calls the SAME internal create path every other session uses
// (deps.createSession -> server.js's handleCreatePrepared(null, msg) -> handleCreate), never
// duplicating or growing handleCreate itself (frozen function, lint/file-size.config.json).





{ const __split_t = require('../../../create/resolve-launch-params'); S.resolveWorkerLaunchParams = __split_t.resolveWorkerLaunchParams; S.DEFAULT_CLAUDE_ALLOWED_TOOLS = __split_t.DEFAULT_CLAUDE_ALLOWED_TOOLS; S.claudeCliVersion = __split_t.claudeCliVersion; }
S.projectConfig = require('../../../project-config');
{ const __split_t = require('../../../env-flags'); S.boolFlag = __split_t.boolFlag; }
{ const __split_t = require('../../worker-mcp-servers'); S.resolveNamedMcpServers = __split_t.resolveNamedMcpServers; }
{ const __split_t = require('../../../codex-thread-ownership'); S.classifyCodexThreadOwner = __split_t.classifyCodexThreadOwner; }
{ const __split_t = require('../../../worker-failure-classify'); S.classifyFailure = __split_t.classifyFailure; }
{ const __split_t = require('../../clamped-timer'); S.armAt = __split_t.armAt; }
S.admission = require('../../../worker-admission');
{ const __split_t = require('../../worker-admission-exit'); S.createWorkerAdmissionExit = __split_t.createWorkerAdmissionExit; }
{ const __split_t = require('../../worker-continuation'); S.createWorkerContinuation = __split_t.createWorkerContinuation; S.validCallerToolUseId = __split_t.validCallerToolUseId; }
{ const __split_t = require('../../worker-observability'); S.createWorkerObservability = __split_t.createWorkerObservability; S.safeToolCounts = __split_t.safeToolCounts; S.progressForGeneration = __split_t.progressForGeneration; S.baselineChanged = __split_t.baselineChanged; S.statusProgress = __split_t.statusProgress; S.currentGenerationReceipts = __split_t.currentGenerationReceipts; S.currentReceiptState = __split_t.currentReceiptState; S.computeExitFailure = __split_t.computeExitFailure; S.boundedWorkerText = __split_t.boundedWorkerText; S.isColdDeferredSession = __split_t.isColdDeferredSession; S.workerProcessExited = __split_t.workerProcessExited; S.isWorkerProcessRunning = __split_t.isWorkerProcessRunning; S.recordSessionExit = __split_t.recordSessionExit; S.workerHideLogLine = __split_t.workerHideLogLine; S.probeCachedFileState = __split_t.probeCachedFileState; S.THROTTLED_WINDOW_MS = __split_t.THROTTLED_WINDOW_MS; S.EVENT_RECEIPT_LIMIT = __split_t.EVENT_RECEIPT_LIMIT; S.WORKER_REPORT_TEXT_CAP_BYTES = __split_t.WORKER_REPORT_TEXT_CAP_BYTES; }
{ const __split_t = require('../../../session-class'); S.killSessionProcess = __split_t.killSessionProcess; } // worker-session-tree the one kill authority
{ const __split_t = require('../../worker-brief'); S.loadWorkerBrief = __split_t.loadWorkerBrief; S.validateWorkerCwd = __split_t.validateWorkerCwd; S.validateBriefPath = __split_t.validateBriefPath; S.validateBriefRealpathInsideCwd = __split_t.validateBriefRealpathInsideCwd; S.renderedBriefPathForSession = __split_t.renderedBriefPathForSession; S.renderedBriefWithBudget = __split_t.renderedBriefWithBudget; S.parseOwnedPaths = __split_t.ownedPaths; S.findScopeOverlap = __split_t.findScopeOverlap; }
{ const __split_t = require('../../worker-launch-sandbox'); S.checkCallerAuthority = __split_t.checkCallerAuthority; }
{ const __split_t = require('../../../program/membership'); S.programWorkerTitleFor = __split_t.programWorkerTitleFor; } // 
// The Codex-sandbox-home predicate, shared with the CTM boot log and the
// tools/dev.sh banner -- one predicate, three readers.
{ const __split_t = require('../../../codex-sandbox-home'); S.assessCodexSandboxHome = __split_t.assessCodexSandboxHome; }
{ const __split_t = require('../../../create/worker-role-profile'); S.normalizeWorkerRequest = __split_t.normalizeWorkerRequest; }
S.workerBudgetSetup = require('../../worker-budget-setup'), S.workerLedger = require('../../worker-ledger'); { const __split_t = require('../../../model-proxy/request-budget'); S.workerContextCounters = __split_t.workerContextCounters; } // Display-only context-counter fallback
{ const __split_t = require('../../worker-boot-retire'); S.createBootRetire = __split_t.createBootRetire; }
{ const __split_t = require('../../worker-exec-profile'); S.resolveExecutionProfile = __split_t.resolveExecutionProfile; S.policyFromValues = __split_t.policyFromValues; S.cliMaxTurns = __split_t.cliMaxTurns; }
S.workerCapabilitySelection = require('../../worker-capability-selection');
// The one catalog decision/writer, shared with the resume path.
{ const __split_t = require('../../../codex-worker-model-catalog'); S.writeRoutedCodexCatalogIfNeeded = __split_t.writeRoutedCodexCatalogIfNeeded; }

S.EFFORT_VALUES = new Set(['low', 'medium', 'high', 'xhigh']);

// the proxy route readiness helpers
// (resolveRoute/waitForProxyHealth/pushRoutesIfNeeded/probeUpstream) and DelegateError now live in
// proxy-route-readiness.js, shared with the lead launch path (lib/session-create/lead-route-launch.js).
// delegate-worker builds ONE readiness instance from its own deps and reuses it; DelegateError is
// re-exported below so existing imports from this module keep working. DEFAULT_TOKEN_TTL_MS stays
// here (worker-only).
{ const __split_t = require('../../proxy-route-readiness'); S.createProxyRouteReadiness = __split_t.createProxyRouteReadiness; S.DelegateError = __split_t.DelegateError; S.setLeadRouteReadiness = __split_t.setLeadRouteReadiness; S.DEFAULT_ROUTE_ALIAS = __split_t.DEFAULT_ROUTE_ALIAS; S.DEFAULT_MODEL = __split_t.DEFAULT_MODEL; S.READINESS_BUDGET_MS = __split_t.READINESS_BUDGET_MS; }
// the task card's one
// re-check, shared verbatim with the resume path (worker-continuation.js). Pure shape check --
// called BEFORE any token/row/process so a malformed card launches nothing.
{ const __split_t = require('../../task-card'); S.checkTaskCard = __split_t.checkTaskCard; }
S.DEFAULT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000 + 10 * 60 * 1000; // session lifetime + 10 min

// the ONE citation counter
// shared with packages/agent/lib/helper-rules/label.js so the counter and the labeller cannot drift.
{ const __split_t = require('@memda/shared/report-citations'); S.countReportCitations = __split_t.countReportCitations; }

// Only generated UUIDs are accepted before report paths are constructed, preventing encoded
// path traversal through GET /api/sessions/:id/worker-status?include_report=1.


// The statuses whose payload carries a citation count; every other status reports null/null
// because no text has been selected yet.
S.WORKER_TERMINAL_STATUSES = new Set(['report_ready', 'exited', 'failed']);

S._deps = null;

// Built from this module's own deps getter, so a lead launch reuses the exact configured
// readiness instance (getLeadRouteReadiness()). Created eagerly (getDeps is only invoked at call
// time) so the singleton exists before configure(), matching the readiness module's contract.
S._readiness = S.createProxyRouteReadiness({ getDeps: readWorker._requireDeps });

S._resolveRoute = S._readiness.resolveRoute;
S._waitForProxyHealth = S._readiness.waitForProxyHealth;
S._pushRoutesIfNeeded = S._readiness.pushRoutesIfNeeded;
S._probeUpstream = S._readiness.probeUpstream;

S.workerObservability = S.createWorkerObservability({
  getDeps: readWorker._requireDeps,
  readWorkerRuntime: readWorker._readWorkerRuntime,
  getBaseStatus: readWorker.getWorkerStatus,
});

S.workerContinuation = S.createWorkerContinuation({
  getDeps: readWorker._requireDeps,
  admission: S.admission,
  helpers: {
    validSessionId: (id) => SESSION_ID_RE.test(id),
    resolveWorkerLaunchParams: S.resolveWorkerLaunchParams,
    // The review profile's read-only-shell decision, re-derived
    // on resume by the SAME function the cold launch uses -- one decision function, no copy.
    reviewShellFor: readWorker._reviewShellFor,
    resolveParent: readWorker.resolveParentCtmSessionId,
    resolveRoute: S._resolveRoute,
    waitForProxyHealth: S._waitForProxyHealth,
    pushRoutesIfNeeded: S._pushRoutesIfNeeded,
    probeUpstream: S._probeUpstream,
    resolveNamedMcpServers: S.resolveNamedMcpServers,
    reportPathForSession: readWorker._reportPathForSession,
    lastMessagePathForSession: readWorker._lastMessagePathForSession,
    cancelRetirement: retireWorker.cancelRetirement,
    retireWorkerLater: retireWorker.retireWorkerLater,
    readinessBudgetMs: S.READINESS_BUDGET_MS,
    tokenTtlMs: S.DEFAULT_TOKEN_TTL_MS,
    captureWorkerProgress: S.workerObservability.captureProgressSafely,
    recordWorkerEvent: S.workerObservability.publishWorkerEvent,
  },
});

// Request field -> `.ctm.json` `worker.*` -> default. Turn/budget limits: worker-exec-profile.js.
S._resolveWorkerOptions = require('../../worker-creation-policy').resolveWorkerOptions;

// GET /api/sessions/:id/worker-status.
//
// /api/sessions/:id/worker-status.
//
// status is derived from the worker's own event stream (the
// session._workerTurnCounter feeds -- lib/worker-turn-counter.js)
// never from a TUI test-command heuristic (`testing` is dead: it matches only one provider's
// transcript shape, so it can report `starting / turns 0` for a worker that is really running and
// miss the real terminal failure). Truth table, highest precedence first
//   report_ready (report file present)
//   > failed      (terminal error, or a non-zero exit without a terminal-ok signal)
//   > exited      (terminal ok, or exit 0, no report)
//   > throttled   (a throttle signal within the last 60s, process alive)
//   > working     (>= 1 activity event, alive)
//   > starting

// the one
// post-finish wait constant, replacing the old 4 h default retain window: a finished worker
// folds at once and clears itself an hour after its lead has read it
// (the wait counts from `terminal_at`, and a read holds it back only when the read lands after
// that window -- see _computeHideAtMs). `.ctm.json` `worker.retainMs` still overrides it per
// project (`_resolveRetainMs`). The user can still clear rows early with "Clear N finished"
// (POST /api/sessions/workers/retire). no new flag/env var -- a plain source value, only
// overridable via the existing per-project config file.
S.AUTO_CLEAR_AFTER_MS = 60 * 60 * 1000; // 1h

S._computeExitFailure = S.computeExitFailure;
S.workerAdmissionExit = S.createWorkerAdmissionExit({ admission: S.admission, computeExitFailure: S.computeExitFailure, getSupervisor: () => S._deps && S._deps.oauthProxySupervisor });
{ const __split_t = S.workerAdmissionExit; S.releaseAdmissionOnExit = __split_t.releaseAdmissionOnExit; S._resetIgnoredConfigWarningsForTest = __split_t.resetIgnoredConfigWarningsForTest; }

// Lifecycle the ONE place a retirement
// timer is armed -- replaces any earlier timer for this worker, persists hide_at to
// worker_sessions,
// then arms via armAt (clamped-timer.js). `now` is a function for fake-timer tests.
S._retentionTimers = new Map(); // ctm_session_id -> Timeout
// ctm_session_id -> consecutive failed hide attempts (destroySession threw) in this process.
S._hideFailures = new Map();
S._retentionReasons = new Map(); // ctm_session_id -> '' | 'user' | 'lead-close' | 'auto-clear' (log `told=`)
// Ids whose automatic hide is currently deferred because the owner has the worker
// open in a review tab -- one log line per deferral episode, cleared when the hide proceeds.
S._openHideDeferrals = new Set();


// Lifecycle ("hide = _destroySession(deleteSession:true)"): fires when a
// retirement timer expires. is exact -- this removes the session from the live map and
// the sidebar ONLY (deps.destroySession === server.js's _destroySession); it must never
// unlink a transcript, never call DELETE /api/session, never delete the ctm_sessions row,
// the worker_sessions row, or the report file. carry-over: a worker torn down without
// a PTY exit event never reported its ending to admission -- releaseAdmissionOnExit is idempotent
// per session (guarded by session._admissionReleased), so calling it again here either closes
// that gap (so a 429 ending still counts) or is a harmless no-op when the normal PTY-exit path already released it.
// Hide must never destroy
// a worker whose PROCESS is still alive -- a report can be `report_ready` (or a stream can
// report `failed`) while the CLI itself is still running. `session._exitCode == null` is
// the same liveness signal getWorkerStatus's `alive` already uses. When the process is
// still alive this refuses to act, re-arms +60s (never stacking; retireWorkerLater already
// replaces any existing timer for this id) and logs exactly once per session so a worker
// that never exits doesn't spam the log every 60s forever.


// the ceiling for markWorkerTerminal's transient-lock retry backoff. The write lock is held by the db-owner core
// writer's transactions, so
// the retry has NO attempt ceiling -- it re-arms until the stamp lands or the row is already
// terminal / hidden / gone -- and the geometric backoff stops growing here.


// Lifecycle the ONE call every PTY-exit branch makes -- derives the worker's terminal
// status/failure the way a status poll would (getWorkerStatus) and stamps it via markWorkerTerminal; a non-terminal
// status is a no-op (fails closed).
S._TERMINAL_STATUSES = new Set(['report_ready', 'exited', 'failed']);

// The boot-path retirement
// lives in worker-boot-retire.js, a factory over this module's own surfaces (getWorkerStatus,
// markWorkerTerminal, classifyFailure, killSessionProcess, _readWorkerRuntime,
// workerBudgetSetup.failureForGeneration, and the db's getWorkerSession) so there is no
// circular require. Re-exported under the same names server.js and the tests already call;
// a worker's boot stamp records its real outcome when durable evidence exists (a report file,
// or the journal's budget stop), and `ctm_restarted` means exactly "no durable evidence of
// an outcome". Full rationale: worker-boot-retire.js + the...
S.bootRetire = S.createBootRetire({
  getWorkerStatus: readWorker.getWorkerStatus,
  markWorkerTerminal: retireWorker.markWorkerTerminal,
  classifyFailure: S.classifyFailure,
  killSessionProcess: S.killSessionProcess,
  readWorkerRuntime: readWorker._readWorkerRuntime, attachProgressGuard: (s, o) => require('../../worker-progress-guard').attachProgressGuard(s, { ...o, deps: readWorker._requireDeps() }), readLaunchRecipe: readWorker._readWorkerLaunchRecipe,
  failureForGeneration: S.workerBudgetSetup.failureForGeneration,
  getWorkerSession: (ctmSessionId) => readWorker._requireDeps().dbModule.getWorkerSession(ctmSessionId), probeLive: async (id, gen) => { const r = await readWorker._requireDeps().oauthProxySupervisor.getWorkerBudget(id, gen); return !!(r && r.live === true); },
});
S.retireLostWorker = S.bootRetire.retireLostWorker, S.retireSurvivingWorker = S.bootRetire.retireSurvivingWorker, S.releaseWorkerCredential = S.bootRetire.releaseWorkerCredential;

S.__module.exports = {
  configure: readWorker.configure, _terminalJournalSettled: S.workerLedger.terminalJournalSettled,
  resumeWorkerSession: S.workerContinuation.resumeWorkerSession,
  stopWorkerSession: (id, opts) => require('../../worker-stop').stopWorkerSession(id, opts, readWorker._requireDeps(), { resolveParent: readWorker.resolveParentCtmSessionId, repairExitedWorkerRow: retireWorker.repairExitedWorkerRow }),
  probeWorkerRoute: S.workerContinuation.probeWorkerRoute,
  restoreQuotaHoldsAtBoot: S.workerContinuation.restoreQuotaHoldsAtBoot,
  markAgentConsumed: S.workerContinuation.markAgentConsumed,
  retireSurvivingWorker: S.retireSurvivingWorker, retireLostWorker: S.retireLostWorker, releaseWorkerCredential: S.releaseWorkerCredential,
  createWorkerSession: readWorker.createWorkerSession,
  getWorkerStatus: readWorker.getWorkerStatus,
  getWorkerStatusWithProgress: S.workerObservability.getWorkerStatusWithProgress,
  scheduleWorkerObservation: S.workerObservability.scheduleWorkerObservation,
  resolveParentCtmSessionId: readWorker.resolveParentCtmSessionId,
  // Lifecycle the two PTY-exit branches call this with
  // { terminal: session._workerTurnCounter?.terminal, exitCode } to get the SAME failure
  // object getWorkerStatus would report, then pass it to worker-admission.js's onWorkerEnd.
  _computeExitFailure: S._computeExitFailure,
  releaseAdmissionOnExit: S.releaseAdmissionOnExit,
  _resetIgnoredConfigWarningsForTest: S._resetIgnoredConfigWarningsForTest,
  // Lifecycle retention -- retireWorkerLater/markConsumed/
  // markAcknowledged/markWorkerTerminal/retireWorkerOnExit/reloadRetirementsAtBoot are the
  // one writer's retention surface; lib/api/sessions.js calls markConsumed/markAcknowledged,
  // server.js + response.js call retireWorkerOnExit, server.js's boot restore
  // hook calls reloadRetirementsAtBoot.
  retireWorkerLater: retireWorker.retireWorkerLater,
  cancelRetirement: retireWorker.cancelRetirement,
  // The one re-arm entry (a null result cancels the timer and clears hide_at); the
  // read signal + failed-row predicate it and the reviewIds owner-open stamp share.
  rearmRetention: retireWorker.rearmRetention,
  leadReadAtMs: retireWorker.leadReadAtMs,
  isFailedRow: retireWorker.isFailedRow,
  markConsumed: retireWorker.markConsumed,
  markAcknowledged: retireWorker.markAcknowledged,
  markWorkerTerminal: retireWorker.markWorkerTerminal,
  retireWorkerOnExit: retireWorker.retireWorkerOnExit,
  // The idempotent read repair both lead-facing readers call before answering.
  repairExitedWorkerRow: retireWorker.repairExitedWorkerRow,
 // the one exit writer, reachable the same
  // way releaseWorkerCredential/retireWorkerOnExit are by the two PTY-exit handlers (server.js's
  // adopted path and lib/session-create/response.js's create path).
  recordSessionExit: S.recordSessionExit,
  reloadRetirementsAtBoot: retireWorker.reloadRetirementsAtBoot,
  listPendingRetirements: retireWorker.listPendingRetirements,
  _resetRetentionTimersForTest: retireWorker._resetRetentionTimersForTest,
  DelegateError: S.DelegateError,
  DEFAULT_ROUTE_ALIAS: S.DEFAULT_ROUTE_ALIAS,
  DEFAULT_MODEL: S.DEFAULT_MODEL,
  DEFAULT_TOKEN_TTL_MS: S.DEFAULT_TOKEN_TTL_MS,
  AUTO_CLEAR_AFTER_MS: S.AUTO_CLEAR_AFTER_MS,
  // The ONE per-session `.ctm.json` `worker.retainMs` resolver. The native sub-agent
  // runtime reads it per lead (server/init/14.js) so both retention paths share a single reader.
  _retainMsForSession: retireWorker._retainMsForSession,
  _internals: { _resolveRoute: S._resolveRoute, _waitForProxyHealth: S._waitForProxyHealth, _pushRoutesIfNeeded: S._pushRoutesIfNeeded, _probeUpstream: S._probeUpstream, _assertValidSessionId: readWorker._assertValidSessionId, _reportPathForSession: readWorker._reportPathForSession, _checkWorkerIdentity: readWorker._checkWorkerIdentity, _computeHideAtMs: retireWorker._computeHideAtMs, _resolveRetainMs: retireWorker._resolveRetainMs, _retainMsForSession: retireWorker._retainMsForSession },
};