'use strict'; const { finalizationTerminalFields } = require('./memda-finalization-result'); const { isPartRecordType } = require('@memda/shared/transcript-record-type');

// Pure helpers behind the single truthful `turn_terminal` part every Memda coding
// run must end with. Kept side-effect-free (no fs/db/broadcast) so the exit-path,
// watchdog, and boot-sweep decisions are unit-testable without server.js's runtime
// graph. server.js wires these into `_appendMemdaPart`/broadcast/session state;
// lib/memda-ctm-history.js consumes the normalized shape in projection.

// Keep in sync with the shared contract.
const TURN_TERMINAL_STATUSES = new Set([
  'completed',
  'attempt_finished',
  'stopped_user',
  'stopped_early',
  'blocked',
  'canceled',
  'failed',
  'interrupted_infra',
]);
// Vocabulary table: which terminal statuses belong to the
// "needs you" family (sidebar phase should NOT go back to idle/green).
const NEEDS_YOU_STATUSES = new Set(['stopped_user', 'stopped_early', 'blocked', 'failed', 'interrupted_infra']);
const INTERNAL_GUARD_CODES = new Set([
  'MEMDA_FOREGROUND_CONTRACT',
  'MEMDA_FOREGROUND_BUDGET',
  'MEMDA_FOREGROUND_LEDGER_INVALID',
  'CTM_DB_OWNER_COOPERATIVE_CAPABILITY_REQUIRED',
  'CTM_LOAD_PRESSURE_DEFERRED',
]);
function isMemdaTurnCancelled({ cancelRequested = false, infraAbort = null, error = null } = {}) {
  if (infraAbort) return false;
  if (cancelRequested) return true;
  const message = String(error?.message || error || '');
  return error?.name === 'AbortError'
    || message === 'Cancelled'
    || /abort|aborted|cancelled|canceled/i.test(message);
}

// MEMDA_STREAM_STALL / MEMDA_STREAM_IDLE / MEMDA_REQUEST_DEADLINE used to be
// listed here. They are raised by OUR OWN watchdogs — they observe that the provider
// went quiet, which is not by itself evidence the provider misbehaved. On their own
// they made a local timeout read as an upstream failure (source: 'provider') with no
// providerError payload behind it. Removed from this predicate so a bare deadline code
// no longer counts as provider evidence.
//
// Note the deliberate boundary: when one of those codes arrives WITH a decorated
// providerError (provider-error.js forces them to type 'timeout' and decorates them),
// the caller below still attributes to 'provider' — there we do have evidence about
// the wait, and blaming Memda after the provider sat silent is worse in the other
// direction. See the pin at memda-turn-terminal.test.js:190-197.
function isProviderErrorCode(code) {
  const normalized = cleanStr(code, 200).toUpperCase();
  return normalized.startsWith('AI_PROVIDER_')
    || normalized.startsWith('PROVIDER_')
    || normalized.startsWith('ANTHROPIC_')
    || normalized.startsWith('OPENAI_')
    || normalized.startsWith('GOOGLE_');
}
function cleanStr(value, max = 2000) {
  return String(value == null ? '' : value).trim().slice(0, Math.max(0, max));
}

function normalizeRequestValidation(value, providerError = {}) {
  const src = value && typeof value === 'object' ? value : {};
  const provider = cleanStr(src.provider || providerError.provider, 120);
  const modelFamily = cleanStr(src.modelFamily || src.model_family || providerError.modelFamily || providerError.model_family, 160);
  const code = cleanStr(src.code || src.channelCode || src.channel_code || providerError.channelCode || providerError.code, 160);
  const diagnosticId = cleanStr(src.diagnosticId || src.diagnostic_id || providerError.diagnosticId || providerError.diagnostic_id, 160);
  const out = {};
  if (provider) out.provider = provider;
  if (modelFamily) out.modelFamily = modelFamily;
  if (code) out.code = code;
  if (diagnosticId) out.diagnosticId = diagnosticId;
  if (typeof src.repairAttempted === 'boolean') out.repairAttempted = src.repairAttempted;
  else if (typeof src.repair_attempted === 'boolean') out.repairAttempted = src.repair_attempted;
  else if (typeof providerError.repairAttempted === 'boolean') out.repairAttempted = providerError.repairAttempted;
  if (typeof src.providerCalled === 'boolean') out.providerCalled = src.providerCalled;
  else if (typeof src.provider_called === 'boolean') out.providerCalled = src.provider_called;
  else if (typeof providerError.providerCalled === 'boolean') out.providerCalled = providerError.providerCalled;
  if (typeof src.toolExecutionAllowed === 'boolean') out.toolExecutionAllowed = src.toolExecutionAllowed;
  else if (typeof src.tool_execution_allowed === 'boolean') out.toolExecutionAllowed = src.tool_execution_allowed;
  else if (typeof providerError.toolExecutionAllowed === 'boolean') out.toolExecutionAllowed = providerError.toolExecutionAllowed;
  return Object.keys(out).length ? out : null;
}

function isRequestInvariantProviderError(providerError = {}, reason = '') {
  return String(reason || '') === 'request_validation_failed'
    || String(providerError.type || providerError.channel || '') === 'request_invariant'
    || Boolean(providerError.requestValidation || providerError.request_validation);
}

function needsYouForTerminalStatus(status) {
  return NEEDS_YOU_STATUSES.has(status);
}

// A remediation lands in a DURABLE record that later renders as a clickable
// button, which is precisely the shape that made the open-redirect real:
// persisted data is trusted longer and more widely than the response it arrived
// in. Keep only a same-origin path or an explicit https URL — the renderer still
// applies its own host allowlist on top (message-renderer's _safeRemediationUrl),
// so this is the outer of two gates, not the only one.
// Both fields are also interpolated into buildResumeContext's `[System: ...]`
// marker, so newlines are collapsed: a multi-line label would otherwise let a
// remediation break out of the single-line directive it is quoted inside.
function normalizeRemediation(value) {
  if (!value || typeof value !== 'object') return null;
  const label = cleanStr(value.label, 120).replace(/\s+/g, ' ');
  const rawUrl = cleanStr(value.url, 500).replace(/\s+/g, '');
  if (!label || !rawUrl) return null;
  const sameOriginPath = rawUrl.startsWith('/') && !rawUrl.startsWith('//');
  if (!sameOriginPath && !/^https:\/\//i.test(rawUrl)) return null;
  return { label, url: rawUrl };
}

// The terminal record must not assert a cause it doesn't know. Before
// this map, EVERY stopped_early record hardcoded source: 'cap' regardless of
// reason — a completion-audit stop or a review-gate stop got reported as if a
// budget/step cap had been hit, which is simply false. Keyed
// by the orchestrator's stoppedEarlyReason vocabulary (coding-orchestrator.js
// capStopReasons + finalization gate names + finalization_error). An unknown
// or unmapped reason defaults to 'gate' — never 'cap' — because asserting a
// cap was hit is a specific, falsifiable claim we should only make when we
// actually know it's true.
const STOPPED_EARLY_SOURCE_BY_REASON = Object.freeze({
  max_turns: 'cap', step_ceiling: 'cap', deadline: 'cap', deadline_wrapup: 'cap', timeout: 'cap', output_cap: 'cap',
  no_progress_guard: 'progress', no_progress_redrive: 'progress',
  completion_audit: 'audit',
  verification_failed: 'gate', verification_evidence_unusable: 'gate', ownership: 'gate', acceptance: 'gate', review: 'gate',
  finalization_error: 'internal', finalization_failed: 'internal',
});

function sourceForStoppedEarly(reason = '') {
  return STOPPED_EARLY_SOURCE_BY_REASON[String(reason || '')] || 'gate';
}

// Normalizes any candidate terminal payload (from a live write OR a durable jsonl
// read) into the exact shared-contract shape. Unknown/missing status defaults to
// 'failed' rather than silently accepting garbage — a terminal part with no
// recognizable status is closer to a failure than a success.
function normalizeTurnTerminalData(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const status = TURN_TERMINAL_STATUSES.has(src.status) ? src.status : 'failed';
  const remediation = normalizeRemediation(src.providerError && src.providerError.remediation);
  const srcProviderError = src.providerError && typeof src.providerError === 'object' ? src.providerError : null;
  const requestInvariant = isRequestInvariantProviderError(srcProviderError || {}, src.reason);
  const requestValidation = requestInvariant
    ? normalizeRequestValidation(srcProviderError?.requestValidation || srcProviderError?.request_validation || src.requestValidation, srcProviderError || {})
    : null;
  const finalAnswerAuthorIn = src.finalAnswerAuthor;
  const out = {
    status,
    reason: cleanStr(src.reason, 200),
    source: cleanStr(src.source, 40) || 'internal',
    message: requestInvariant
      ? 'Memda stopped before sending an invalid provider request.'
      : cleanStr(src.message, 2000),
    // Failure-truth fields carried
    // through from classifyMemdaTurnOutcome/buildMemdaSuccessTerminalData —
    // persisted unconditionally (like reason/status above) rather than
    // gated, so a durable part predating this field simply carries the
    // empty/null/false default instead of omitting the key.
    failureDetail: cleanStr(src.failureDetail, 2048),
    finalAnswerAuthor: finalAnswerAuthorIn === 'model' || finalAnswerAuthorIn === 'harness'
      ? finalAnswerAuthorIn
      : null,
    hasAnswer: src.hasAnswer === true,
    providerError: srcProviderError
      ? (requestInvariant
        ? {
          type: 'request_invariant',
          ...(requestValidation ? { requestValidation } : {}),
        }
        : {
          channelCode: cleanStr(src.providerError.channelCode, 120),
          userMessage: cleanStr(src.providerError.userMessage, 2000),
          rawShort: cleanStr(src.providerError.rawShort || src.providerError.rawMessage, 300),
          // Cross-run half. Memda's deriveResumeHandle already decides
          // "re-sending could work" (retryable) vs "re-sending can never work,
          // here is the real blocker" (remediation) — and this normalizer used to
          // drop BOTH at the CTM boundary, exactly like the fixes that dropped providerError
          // and unfinishedTodos. Without them the durable record cannot
          // tell a later run which of the two it is, so every failed turn resumed
          // as an undifferentiated "it failed". Only an EXPLICIT boolean is carried:
          // absent stays absent rather than becoming a fabricated `false`.
          ...(typeof src.providerError.retryable === 'boolean'
            ? { retryable: src.providerError.retryable }
            : {}),
          ...(remediation ? { remediation } : {}),
        })
      : null,
  };
  if (src.retryAttempt !== undefined && src.retryAttempt !== null && Number.isFinite(Number(src.retryAttempt))) {
    out.retryAttempt = Number(src.retryAttempt);
  }
  if (src.lastActivityAt) out.lastActivityAt = cleanStr(src.lastActivityAt, 60);
  if (src.detectedBy) out.detectedBy = cleanStr(src.detectedBy, 40);
  if (src.turnId) out.turnId = cleanStr(src.turnId, 200);
  if (src.path) out.path = cleanStr(src.path, 40);
  if (src.note && !requestInvariant) out.note = cleanStr(src.note, 2000);
  // Follow-through: additive only — carries the orchestrator's three-state
  // outcome ('verified' | 'delivered_unverified' | 'incomplete') across the
  // CTM boundary if a caller supplies it. Never derived here.
  if (src.outcome) out.outcome = cleanStr(src.outcome, 40);
  // Fix (server.js:51605-51608): unfinishedTodos was produced by the
  // orchestrator (stoppedEvent.unfinishedTodos) but dropped at the CTM
  // boundary, so the UI could never tell "3 items left" from "none" (the
  // exact defect behind buildStoppedEarlyNotice's false "Remaining:" claim
  // in the production case). Capped at 5 entries x 200 chars.
  if (Array.isArray(src.unfinishedTodos) && !requestInvariant) {
    out.unfinishedTodos = src.unfinishedTodos
      .slice(0, 5)
      .map((todo) => cleanStr(typeof todo === 'string' ? todo : (todo?.content || todo?.text || ''), 200))
      .filter(Boolean);
  }
  Object.assign(out, finalizationTerminalFields(src.finalizationResult, out.unfinishedTodos));
  return out;
}

// The "exactly one turn_terminal per turn" guard. Pure: caller supplies the
// last-written turn id for this session (session-scoped in-memory state) and the
// id of the turn it wants to close now. A new turn always gets a new turnId, so
// this needs no explicit reset between turns — only a duplicate write for the
// SAME turn is rejected.
function resolveTurnTerminalWrite({ lastWrittenTurnId = '', turnId = '', data = {} } = {}) {
  const key = cleanStr(turnId, 200);
  if (key && key === cleanStr(lastWrittenTurnId, 200)) {
    return { write: false, turnId: key, part: null };
  }
  return {
    write: true,
    turnId: key,
    part: normalizeTurnTerminalData({ ...data, turnId: key || data.turnId }),
  };
}

// Maps a CTM memda-turn exit path to the status vocabulary.
// `path` is one of 'success' | 'cancelled' | 'error'. `stoppedEarly`, when present
// on a 'success' path, carries { reason, message } from the orchestrator's
// `run.stopped_early` / `needs_you` progress event — without it a
// stopped-early run would otherwise collapse into whatever the generic
// completion-status bucket says (historically 'completed' or 'failed' depending
// on code path).
function classifyMemdaTurnOutcome({
  path = 'success',
  completionStatus = '',
  completionReason = '',
  completionProviderError = null,
  completionHasAnswer = false,
  // The raw failure-truth fields
  // deriveCodingOutcome's failed branch attaches to `completion` on the
  // memda side (coding-run-controller.js). Threaded through here so the
  // 'failed'/'blocked' branch below can both persist them and pick a
  // truthful message when there's no providerError.userMessage.
  completionFailureDetail = '',
  completionFinalAnswerAuthor = null,
  stoppedEarly = null,
  err = null,
} = {}) {
  if (path === 'cancelled') {
    return {
      status: 'stopped_user',
      reason: 'user_stop',
      source: 'user',
      message: 'You stopped this run. Nothing is running now.',
      providerError: null,
    };
  }
  if (path === 'error') {
    const code = cleanStr((err && err.code) || 'internal_error', 200);
    const internalGuard = INTERNAL_GUARD_CODES.has(code);
    const providerError = (err && err.providerError) || null;
    // Deliberately NOT gated on isLocalDeadlineCode(). A local deadline code with
    // a decorated providerError attached means we DO have evidence about the wait
    // (provider-error.js forces these to type 'timeout' and decorates them), and
    // "the provider did not answer before the timeout" is a fair thing to tell the
    // user. Forcing those to 'internal' was tried and reverted: it makes the card
    // read as Memda's own fault after the provider sat silent, which is worse in
    // the other direction, and it contradicts the long-standing expectation pinned
    // at memda-turn-terminal.test.js:190-197. The job is to stop a local fault
    // setting sticky provider-suppression state (see llm/health.js), not to relabel
    // a display attribution that already has evidence behind it. The narrow fix is
    // in isProviderErrorCode: a bare deadline code with NO providerError no longer
    // counts as provider evidence on its own.
    const source = providerError || isProviderErrorCode(code) ? 'provider' : 'internal';
    return {
      status: 'failed',
      reason: internalGuard ? 'internal_guard' : code,
      source,
      message: internalGuard
        ? `Memda stopped this turn itself (internal guard: ${code}). This is not a model or API-key problem. Retry the turn.`
        : cleanStr((err && err.message) || (source === 'provider' ? 'Memda provider request failed' : 'Memda stopped this turn because of an internal error'), 2000),
      providerError,
    };
  }
  if (stoppedEarly) {
    const reason = cleanStr(stoppedEarly.reason || 'stopped_early', 200);
    return {
      status: 'stopped_early',
      reason,
      source: sourceForStoppedEarly(reason),
      message: cleanStr(stoppedEarly.message || 'Stopped early — needs you. Nothing is running now.', 2000),
      providerError: null,
      unfinishedTodos: Array.isArray(stoppedEarly.unfinishedTodos) ? stoppedEarly.unfinishedTodos : [],
    };
  }
  if (completionStatus === 'failed' || completionStatus === 'blocked') {
    // The outcome's providerError (when the orchestrator had
    // remote evidence — e.g. a 400 the model server rejected the request
    // with) rides through here instead of being discarded. Matches the
    // path === 'error' convention above: pass the raw providerError through
    // and let normalizeTurnTerminalData (the durable-write boundary) do the
    // actual sanitizing/URL-gating — this classifier never persists it raw.
    const pe = completionProviderError || null;
    // "…without a usable answer" must only be said when there is no answer.
    // A turn can produce a complete answer while the goal
    // does not satisfy its contract, and the user would be told the answer did not
    // exist. Goal completion and answer production are different facts; this
    // branch reports the first without denying the second.
    // Message priority is now (1) providerError.userMessage,
    // (2) the outcome's own failureDetail (the model/harness's specific
    // account of what went wrong, capped to 200 chars for display — the
    // full detail is still persisted separately below), (3) the two
    // existing hasAnswer-gated generic strings, kept byte-identical.
    const failureDetailForMessage = cleanStr(completionFailureDetail, 200);
    const message = pe?.userMessage
      || failureDetailForMessage
      || (completionHasAnswer
        ? 'Memda answered, but did not finish the goal. Its answer is above; the goal is still open.'
        : 'Memda finished without a usable answer.');
    return {
      status: 'failed',
      reason: cleanStr(completionReason || 'agent_runtime_failed', 200),
      source: pe ? 'provider' : 'internal',
      message,
      providerError: pe,
      failureDetail: completionFailureDetail || '',
      finalAnswerAuthor: completionFinalAnswerAuthor || null,
      hasAnswer: completionHasAnswer === true,
    };
  }
  return { status: 'completed', reason: '', source: 'internal', message: 'Completed.', providerError: null };
}

// Replaces the old hardcoded 'Completed.' literal +
// the two-outcome if/else special case below it. Every non-empty runOutcome
// this record can carry gets its OWN honest copy — an unknown/unmapped
// outcome degrades to the empty-string entry ('Completed.') rather than
// throwing, so a run from before this map existed (or a future outcome value
// this map hasn't caught up to yet) still renders something, just not a
// falsely specific claim. Exported so tests can assert against it directly
// instead of duplicating the literal strings.
const COMPLETED_MESSAGE_BY_OUTCOME = Object.freeze({
  verified: 'Completed — verified.',
  delivered_unverified: 'Completed — not independently verified.',
  partial_answer: 'Completed with gaps — see Unsolved / Blocked.',
  // A repeat ask that ended with zero fresh evidence this run
  // (coding-run-controller.js's deriveCodingOutcome) — the model restated a
  // prior conclusion rather than re-verifying it. Same honest copy either way
  // this classification is spelled (status 'answered_from_context', or the
  // orchestrator's own 'unverified_replay' outcome for the redrive-then-still-
  // dry path), so the two are never rendered as two different stories.
  answered_from_context: 'Answered from prior context — no new evidence this turn.',
  unverified_replay: 'Answered from prior context — no new evidence this turn.',
  '': 'Completed.',
});

function buildMemdaSuccessTerminalData(result = {}, { stoppedEarly = null, goalProjection = null } = {}) {
  if (goalProjection && String(goalProjection.status || '').toLowerCase() === 'active') {
    const attemptNumber = Number(goalProjection.attempt?.number || 0);
    return {
      status: 'attempt_finished',
      reason: 'goal_continues',
      source: 'goal_controller',
      message: `Attempt${attemptNumber ? ` ${attemptNumber}` : ''} finished — the goal continues.`,
      providerError: null,
      outcome: typeof result.runOutcome === 'string' ? result.runOutcome : '',
      path: result.terminalPath || '',
      note: result.terminalNote || '',
    };
  }
  const completion = result.completion || result.outcome || {};
  const status = String(completion.status || '').toLowerCase();
  const completionHasAnswer = completion.hasAnswer === true, explicitlyMissingAnswer = completion.hasAnswer === false || result.hasAnswer === false;
  const nominallySuccessfulMissingAnswer = explicitlyMissingAnswer && completion.success !== false && status !== 'failed' && status !== 'blocked' && result.terminalPath !== 'result_payload_degraded';
  const completionStatus = nominallySuccessfulMissingAnswer || result.terminalPath === 'result_payload_degraded' || completion.success === false
    ? 'failed'
    : (status === 'blocked'
    ? 'blocked'
    : (status === 'failed'
      ? 'failed'
      : (status === 'read_only_answer'
        ? 'read_only'
        : (status === 'completed_no_changes' ? 'no_change' : 'completed'))));
  const runOutcome = typeof result.runOutcome === 'string' ? result.runOutcome : '';
  const terminal = {
    ...classifyMemdaTurnOutcome({
      path: 'success',
      completionStatus,
      completionReason: nominallySuccessfulMissingAnswer ? 'agent_finished_without_answer' : (completion.reason || ''),
      completionProviderError: completion.providerError || null,
      completionHasAnswer,
      completionFailureDetail: completion.failureDetail || '',
      completionFinalAnswerAuthor: completion.finalAnswerAuthor || null,
      stoppedEarly,
    }),
    outcome: runOutcome,
    path: result.terminalPath || '',
    note: result.terminalNote || '',
  };
  // MEMDA_TERMINAL_MESSAGE_TRUTH: every non-empty
  // outcome gets its own copy, not just the two special-cased below it.
  if (process.env.MEMDA_TERMINAL_MESSAGE_TRUTH !== '0') {
    if (terminal.status === 'completed') {
      terminal.message = Object.prototype.hasOwnProperty.call(COMPLETED_MESSAGE_BY_OUTCOME, runOutcome)
        ? COMPLETED_MESSAGE_BY_OUTCOME[runOutcome]
        : COMPLETED_MESSAGE_BY_OUTCOME[''];
    }
  } else if (terminal.status === 'completed' && runOutcome === 'delivered_unverified') {
    terminal.message = 'Completed — not independently verified.';
  } else if (terminal.status === 'completed' && runOutcome === 'partial_answer') {
    terminal.message = 'Completed with gaps — see Unsolved / Blocked.';
  }
  return terminal;
}

// Turn watchdog. Pure selection over an in-memory snapshot (no DB/fs reads —
// see server.js's history of main-loop freezes). `snapshot` items are
// { id, active, lastPartAt, startedAt } where `active` mirrors
// `!!session.abortController`, `lastPartAt` is the epoch ms of the last
// appended/broadcast Memda part, and startedAt covers zero-part turns.
function selectQuietMemdaTurns(snapshot, { now = Date.now(), quietMs = 300000 } = {}) {
  const list = Array.isArray(snapshot) ? snapshot : [];
  const out = [];
  for (const item of list) {
    if (!item || item.active !== true) continue;
    if (['draining_to_park', 'awaiting_permission', 'forwarding_permission'].includes(String(item.executionPhase || ''))) continue;
    const lastAt = Number(item.lastPartAt || item.startedAt || 0);
    if (!lastAt) continue;
    if (now - lastAt >= quietMs) out.push(item.id);
  }
  return out;
}

// A Memda turn parked on a permission while the caller's live-status heartbeat
// timed out refreshing `_memdaPendingPermissionProjection`'s snapshot. With no
// projection, the caller (server.js's `_memdaTurnWatchdogTick`) read
// `executionPhase: 'running'` and the exemption above failed OPEN — the
// watchdog killed a healthy, parked run. selectQuietMemdaTurns itself stays
// unchanged: it correctly trusts the caller's phase. These two pure
// helpers fix the CALLER's phase decision so it's evidence-backed and fails
// CLOSED: a session may only be killed on affirmative evidence nothing is
// parked; absence of evidence (a stale or never-succeeded permission-snapshot
// refresh) is never permission to kill.
//
// Default quiet threshold (7min): must strictly dominate the orchestrator's
// 300s per-step timeout — kept here, not duplicated as a bare literal in
// server.js, so a threshold change can't silently rot a test fixture that
// still assumes 420000.
const MEMDA_TURN_QUIET_MS_DEFAULT = 420000;

// Worst-case bound on how stale a memda session's `_memdaPendingPermissionSnapshot`
// can be. server.js's live-status heartbeat batches refreshes through a dirty
// queue that guarantees every session gets a refresh *attempt* at least once per
// this interval (its `CTM_HEARTBEAT_FULL_RECONCILE_MS`-driven full reconcile),
// even if never individually marked dirty. Exported so server.js sources its
// heartbeat's full-reconcile cadence from this same constant (one interval, two
// consumers, so they can't drift apart) and so the test can derive the
// same threshold rather than hard-coding it.
const MEMDA_PERMISSION_PROJECTION_REFRESH_MS_DEFAULT = 60000;

// `refreshedAt` must be stamped ONLY on a successful refresh (never on a
// failed/timed-out one) so a broken refresh leaves the prior stamp in place
// and this reads stale — fail closed.
function isMemdaPermissionSnapshotFresh({
  refreshedAt,
  now = Date.now(),
  refreshIntervalMs = MEMDA_PERMISSION_PROJECTION_REFRESH_MS_DEFAULT,
} = {}) {
  const stamp = Number(refreshedAt || 0);
  if (!stamp) return false; // never successfully refreshed — no evidence, fail closed
  return (now - stamp) < 2 * Math.max(1, Number(refreshIntervalMs) || MEMDA_PERMISSION_PROJECTION_REFRESH_MS_DEFAULT);
}

// Three sources, consulted in order, ANY of which parks the turn. This is the
// pure decision behind server.js's `_memdaTurnWatchdogTick` executionPhase —
// kept here so it's unit-testable without server.js's runtime graph (server.js
// has no module.exports and binds live listeners at require time).
//
// `refreshExpected` (server.js: `wss.clients.size > 0`, read once per tick by
// the caller — NOT per session, to keep this helper pure) gates the staleness
// source specifically. `_runLiveStatusHeartbeat` early-returns with zero WS
// clients and never calls the refresh at all, so with no browser attached
// `refreshedAt` is legitimately never stamped — that means "nobody asked",
// not "the read pool is down", and must not read as unavailable evidence.
// Without this gate, every live Memda turn parks forever the moment no
// browser is attached (a normal, common state for a coding turn), fully
// disarming the watchdog and resurrecting the exact "green Running forever,
// no terminal record" death class the doc's anti-goals require kept. The
// other two sources (the live in-memory projection and the in-memory
// escalation-id set) stay unconditional — they cost nothing and are exact for
// the live process regardless of whether a browser is attached.
function resolveMemdaTurnExecutionPhase({
  projectionSaysParked = false,
  snapshotFresh = true,
  pendingEscalationRowsExist = false,
  refreshExpected = true,
} = {}) {
  const staleAndExpected = !!refreshExpected && snapshotFresh === false;
  const parked = !!projectionSaysParked || staleAndExpected || !!pendingEscalationRowsExist;
  return parked ? 'awaiting_permission' : 'running';
}

// The exact predicate server.js's `emitMemdaProgress` uses to decide
// whether a memda-progress event is liveness evidence worth bumping
// `_memdaLastPartAt` for. Pulled out as a pure one-liner so the contract
// ("which event types count as a park-is-liveness signal") is pinned by a
// unit test without requiring server.js (which has no module.exports and
// binds live listeners at require time).
function memdaLivenessBumpForProgressEvent(eventType) {
  return eventType === 'permission_request' || eventType === 'permission_resolved';
}

// Boot sweep. Pure decision over a bounded list of already-parsed jsonl
// entries (server.js supplies these off the main thread — see
// _readJsonlTail's {entries} shape, reused verbatim). Mirrors the same
// open-turn semantics lib/memda-ctm-history.js's fold uses (a 'user' entry opens
// a turn; an 'assistant' entry or any terminal boundary part — including a
// PRIOR turn_terminal — closes it), so a second sweep over a jsonl that now
// contains the sweep's own appended turn_terminal part is naturally idempotent.
function detectOpenMemdaTurn(entries) {
  const list = Array.isArray(entries) ? entries : [];
  let openTurnId = '';
  let lastActivityAt = '';
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.timestamp) lastActivityAt = entry.timestamp;
    if (entry.type === 'user') {
      openTurnId = entry.uuid || String(entry.timestamp || '');
      continue;
    }
    if (entry.type === 'assistant') {
      openTurnId = '';
      continue;
    }
    const boundaryType = isPartRecordType(entry.type) ? entry.partType : entry.type;
    if (boundaryType === 'cancelled'
      || boundaryType === 'error'
      || boundaryType === 'runtime_error'
      || boundaryType === 'aborted'
      || boundaryType === 'turn_terminal') {
      openTurnId = '';
    }
  }
  return openTurnId
    ? { open: true, turnId: openTurnId, lastActivityAt }
    : { open: false, turnId: '', lastActivityAt: '' };
}

// Rehydrates the newest durable terminal boundary from either raw JSONL entries
// or the projected messages returned by readMemdaCtmHistory.
function findLastMemdaTurnTerminal(entries) {
  const list = Array.isArray(entries) ? entries : [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const entry = list[index];
    if (!entry || typeof entry !== 'object') continue;
    const candidate = isPartRecordType(entry.type) && entry.partType === 'turn_terminal'
      ? entry.data
      : entry.metadata?.terminal;
    if (!candidate || typeof candidate !== 'object') continue;
    const terminal = normalizeTurnTerminalData(candidate);
    if (terminal.turnId) return terminal;
  }
  return null;
}

// Follow-up (copy rules) — resumeOfTurnId →
// interruption context for a resumed "continue" turn. Pure so the
// match/mismatch/absent-stash decision is unit-testable without server.js's
// session object. Copy follows: (1) what happened, (2) nothing is running
// now, (3) what to do — reusing the `[System: …]` inline-directive convention
// already used throughout coding-orchestrator.js/chat.js for model-directed
// (not user-visible) notes.
function memdaResumeReasonPhrase(part) {
  if (part.status === 'failed' && part.providerError && part.providerError.userMessage) {
    return part.providerError.userMessage;
  }
  if (part.message) return part.message;
  switch (part.status) {
    case 'stopped_user': return 'you stopped the run';
    case 'stopped_early': return `it stopped early (${part.reason || 'a limit was reached'})`;
    case 'interrupted_infra': return 'Memda went quiet and the run was closed automatically';
    case 'failed': return part.reason ? `it failed (${part.reason})` : 'it failed';
    default: return 'it was interrupted';
  }
}

// Builds the rich resume marker from a stashed/normalized turn_terminal part.
// Returns null for a missing/invalid part so callers fall back to the generic
// marker below.
function buildResumeContext(terminalPart) {
  if (!terminalPart || typeof terminalPart !== 'object') return null;
  // Most reason phrases are sentence fragments ("you stopped the run") but a
  // providerError userMessage is full prose that already ends in a full stop,
  // so the template's own period doubled it ("...in Setup..").
  const reasonPhrase = memdaResumeReasonPhrase(terminalPart).replace(/\s*\.+$/, '');
  // Cross-run half: a resumed run starts a brand-new agent loop, so the only
  // thing it knows about the failure is this marker. Telling it merely THAT the
  // turn failed invites the one useless move — re-running the identical request
  // against a blocker no amount of retrying clears (MODEL_REQUIRES_DATA_RETENTION
  // is the case that opened this whole chain). When the classifier knows which it
  // is, say so, and hand over the remediation rather than making the model guess.
  const providerError = terminalPart.providerError || null;
  let guidance = '';
  if (providerError && providerError.retryable === false) {
    const remediationText = providerError.remediation && providerError.remediation.label
      ? ` The fix is outside this conversation: ${providerError.remediation.label} (${providerError.remediation.url}).`
      : '';
    guidance = ` Re-sending the same request will fail the same way, so do not simply retry it.${remediationText}`
      + ' Tell the user what has to change, and continue with anything that does not depend on it.';
  } else if (providerError && providerError.retryable === true) {
    guidance = ' That failure was transient, so the work itself is not blocked — pick it back up.';
  }
  return `[System: The previous turn was interrupted: ${reasonPhrase}. Nothing is running now.${guidance} `
    + `Continue from where it left off; re-verify the last step before building on it.]`;
}

// Used when resumeOfTurnId is present but the server has no stashed terminal
// info to validate it against (e.g. a watchdog/boot-sweep close on a session
// object that no longer holds the in-memory stash after a restart) — a
// generic nudge beats treating "continue" as a bare word.
const GENERIC_MEMDA_RESUME_CONTEXT = '[System: The previous turn was interrupted. Nothing is running now. '
  + 'Continue from where it left off; re-verify the last step before building on it.]';

// The match/mismatch/absent-stash decision behind the "Resume run" button.
// `resumeOfTurnId` is client-supplied and MUST be validated against
// server-side state before it can steer the model. Three outcomes:
//   - no stash known at all  → 'generic' (can't validate; degrade gracefully)
//   - stash known, mismatch  → 'none' plus an honest visible downgrade
//   - stash known, match     → 'stashed' (rich context) or 'generic' (turnId
//     tracked but the full part wasn't stashed)
function resolveMemdaResumeContext({
  resumeOfTurnId = '',
  lastTerminalTurnId = '',
  lastTerminalPart = null,
} = {}) {
  const turnId = cleanStr(resumeOfTurnId, 200);
  if (!turnId) return { inject: false, mode: 'none', context: null };
  const stashedTurnId = lastTerminalPart && lastTerminalPart.turnId
    ? cleanStr(lastTerminalPart.turnId, 200)
    : cleanStr(lastTerminalTurnId, 200);
  if (!stashedTurnId) {
    return { inject: true, mode: 'generic', context: GENERIC_MEMDA_RESUME_CONTEXT };
  }
  if (stashedTurnId !== turnId) {
    return {
      inject: false,
      mode: 'none',
      context: null,
      downgraded: true,
      reason: 'turn-mismatch',
    };
  }
  if (lastTerminalPart) {
    return { inject: true, mode: 'stashed', context: buildResumeContext(lastTerminalPart) };
  }
  return { inject: true, mode: 'generic', context: GENERIC_MEMDA_RESUME_CONTEXT };
}

module.exports = {
  TURN_TERMINAL_STATUSES,
  NEEDS_YOU_STATUSES,
  needsYouForTerminalStatus,
  STOPPED_EARLY_SOURCE_BY_REASON,
  sourceForStoppedEarly,
  COMPLETED_MESSAGE_BY_OUTCOME,
  normalizeTurnTerminalData,
  resolveTurnTerminalWrite,
  classifyMemdaTurnOutcome,
  buildMemdaSuccessTerminalData,
  selectQuietMemdaTurns,
  MEMDA_TURN_QUIET_MS_DEFAULT,
  MEMDA_PERMISSION_PROJECTION_REFRESH_MS_DEFAULT,
  isMemdaPermissionSnapshotFresh,
  resolveMemdaTurnExecutionPhase,
  memdaLivenessBumpForProgressEvent,
  detectOpenMemdaTurn,
  findLastMemdaTurnTerminal,
  buildResumeContext,
  resolveMemdaResumeContext,
  isMemdaTurnCancelled,
  GENERIC_MEMDA_RESUME_CONTEXT,
};
