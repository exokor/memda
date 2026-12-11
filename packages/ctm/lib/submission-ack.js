'use strict';

const { humanTurnIdForMessage } = require('./conversation-provider-adapters');
const { classifyUserProvenance } = require('@memda/shared/conversation-provenance');

const CTM_SUBMIT_ACK_TRUTH = process.env.CTM_SUBMIT_ACK_TRUTH !== '0';
const CTM_CONV_TAIL_TRUTH = process.env.CTM_CONV_TAIL_TRUTH !== '0';
const CLIENT_SUBMISSION_INACTIVITY_MS = 20_000;
const REMOTE_SUBMISSION_OBSERVE_DELAYS_MS = Object.freeze([250, 750, 1500, 3000, 6000, 10_000, 16_000]);

// The turn id the v2 text store gives a Memda human prompt, from the importer's own inputs (provider
// 'memda', session id, prompt uuid, the provenance the transcript projection stamps): it equals the `uuid`
// the history read later serves for that row. '' for a non-human prompt or a missing uuid.
function memdaStoredTurnIdForPrompt(sessionId, promptUuid, text) {
  const uuid = String(promptUuid || '').trim();
  if (!uuid) return '';
  const { provenance } = classifyUserProvenance({ provider: 'memda', text: typeof text === 'string' ? text : '' });
  return humanTurnIdForMessage('memda', sessionId, { role: 'user', uuid, provenance });
}

function memdaSubmissionStatusFrame(sessionId, clientMessageId, status, details = {}) {
  return {
    type: 'submit-prompt-status',
    id: String(sessionId || ''),
    clientMessageId: String(clientMessageId || ''),
    status: String(status || 'accepted'),
    reason: String(details.reason || ''),
    message: String(details.message || ''),
    signal: String(details.signal || ''),
    retryable: details.retryable === true,
    queued: details.queued === true,
    lane: 'memda',
    ...(details.turnId ? { turnId: String(details.turnId) } : {}),
  };
}

function replayStatusForEnvelopeResult(result) {
  const normalized = String(result || '').toLowerCase();
  // 'confirmed' is strictly further along than 'delivered' — the provider has already
  // echoed the turn back — so it reports the same terminal 'sent' status to the client.
  if (normalized === 'delivered' || normalized === 'confirmed') return 'sent';
  if (normalized === 'rejected' || normalized === 'cancelled') return 'failed';
  if (normalized === 'deferred') return 'blocked';
  return 'accepted';
}

// ctm_runtime_input_envelopes has no
// text_hash column (payload-minimized by design — see db.js runtimeKernelCoreSchemaSql).
// `existingEnvelope.text_hash`/`metadata.text_hash` were therefore ALWAYS '' — every callsite
// passed a real incoming hash, so `existingTextHash !== incomingTextHash` was always true and
// every memda resubmission classified as `idempotency_conflict`, permanently. The caller already
// looks the envelope up BY its fixed input_id (`memda:<clientMessageId>`, identity-scoped per
// clientMessageId) before calling this — finding a row at all IS the identity match; no text
// hash is needed or available to confirm it further. Classify purely on the envelope's `result`:
// delivered/confirmed is a real duplicate (replay the old status back to the client instead of
// re-submitting); anything else (pending/accepted/received/deferred/rejected/cancelled/orphaned)
// is safe to retry.
function _classifyDuplicateSubmissionLegacy(existingEnvelope, incomingTextHash) {
  const metadata = existingEnvelope.metadata && typeof existingEnvelope.metadata === 'object'
    ? existingEnvelope.metadata
    : {};
  const existingTextHash = String(existingEnvelope.text_hash || metadata.text_hash || '');
  if (!existingTextHash || existingTextHash !== String(incomingTextHash || '')) {
    return { action: 'conflict', reason: 'idempotency_conflict' };
  }
  if (String(existingEnvelope.result || '').toLowerCase() === 'deferred') {
    return { action: 'proceed', reason: 'deferred_retry' };
  }
  if (['received', 'accepted'].includes(String(existingEnvelope.result || '').toLowerCase())
    && String(existingEnvelope.result_reason || existingEnvelope.resultReason || '') === 'orphaned_by_restart') {
    return { action: 'proceed', reason: 'orphaned_retry' };
  }
  return {
    action: 'replay',
    replayStatus: replayStatusForEnvelopeResult(existingEnvelope.result),
    reason: 'duplicate_replay',
  };
}

function classifyDuplicateSubmission(existingEnvelope, incomingTextHash) {
  if (!existingEnvelope) return { action: 'proceed' };
  // CTM_CONV_TAIL_TRUTH='0' preserves the earlier text-hash path exactly (including its
  // "always conflict" defect) for callers that still pass incomingTextHash.
  if (!CTM_CONV_TAIL_TRUTH) return _classifyDuplicateSubmissionLegacy(existingEnvelope, incomingTextHash);
  const result = String(existingEnvelope.result || '').toLowerCase();
  if (result === 'delivered' || result === 'confirmed') {
    return { action: 'replay', replayStatus: replayStatusForEnvelopeResult(result), reason: 'duplicate_replay' };
  }
  if (result === 'orphaned') {
    return { action: 'proceed', reason: 'orphaned_retry' };
  }
  return { action: 'proceed', reason: result ? `${result}_retry` : 'retry' };
}

function queuedMemdaRuntimeInputId(item, fallbackInputId = '') {
  const metadata = item?.metadata && typeof item.metadata === 'object' ? item.metadata : {};
  const clientMessageId = String(
    item?.clientMessageId || item?.client_message_id || metadata.clientMessageId || item?.id || '',
  ).trim();
  if (clientMessageId) return `memda:${clientMessageId}`;
  return String(fallbackInputId || '');
}

// A caller
// already joined to another in-process owner must not re-enter admission just because
// the stored decision still says proceed. Process readiness decides whether re-entry
// is permitted; the recorded phase decides the reply. Neither outcome certifies a SQL
// commit, a provider no-post boundary or cancellation authority.
function classifyInFlightSubmissionDecision(storedDecision, readiness) {
  // Sent/conflict/read-error decisions are strictly further along than any local
  // readiness observation and are returned untouched.
  if (!storedDecision || storedDecision.action !== 'proceed') return storedDecision;
  // Only a claim given up before its readiness checkpoint preserves the ordinary retry policy.
  if (readiness === 'released_unready') return storedDecision;
  // Unknown readiness supplies neither acceptance nor release authority.
  if (readiness !== 'owner_ready') return { action: 'error', reason: 'dedup_unavailable' };
  // Exact machine codes from the classifier's own inputs; never a display message,
  // a suffix parse or a blanket proceed->accepted. Any other phase (pending,
  // received, orphaned, missing, future) is a reconciliation-unavailable error.
  switch (storedDecision.reason) {
    case 'accepted_retry':
      return { action: 'replay', replayStatus: 'accepted', reason: 'duplicate_replay' };
    case 'rejected_retry':
    case 'cancelled_retry':
      return { action: 'replay', replayStatus: 'failed', reason: 'duplicate_replay' };
    case 'deferred_retry':
      return { action: 'replay', replayStatus: 'blocked', reason: 'duplicate_replay', retryable: true };
    default:
      return { action: 'error', reason: 'dedup_unavailable' };
  }
}

// The pure stored-response presentation lives here (the frame module), not in
// server.js -- server.js is at its line ceiling and must not be compressed. None of
// these messages claim rollback, undo, provider liveness or a safe effect repetition.
const STORED_SUBMISSION_REPLAY_MESSAGES = Object.freeze({
  sent: 'Sent (already delivered)',
  accepted: 'Already accepted - still confirming...',
  failed: 'The original submission has a recorded unsuccessful outcome. This replay did not start another attempt.',
  blocked: 'The original submission is recorded as deferred. This replay did not start another attempt.',
});
const STORED_SUBMISSION_UNAVAILABLE_MESSAGE =
  'CTM cannot yet reconcile the original request. This replay has not started an additional attempt.';
const STORED_SUBMISSION_CONFLICT_MESSAGE =
  'This submission id was already used for different prompt text.';

function memdaStoredSubmissionResponse(decision, source) {
  const action = decision && typeof decision === 'object' ? decision.action : '';
  if (
    action === 'replay'
    && Object.prototype.hasOwnProperty.call(STORED_SUBMISSION_REPLAY_MESSAGES, String(decision.replayStatus || ''))
  ) {
    const status = String(decision.replayStatus || '');
    return {
      status,
      details: {
        reason: decision.reason,
        message: STORED_SUBMISSION_REPLAY_MESSAGES[status],
        signal: status === 'sent' ? 'durable_row' : '',
        source,
        retryable: status === 'blocked',
      },
      result: { ok: true, deduplicated: true },
    };
  }
  // Conflict keeps its own message; everything else (read error, unreadable phase,
  // an unknown replay status) is reconciliation-unavailable and stays retryable.
  const conflict = action === 'conflict';
  const reason = conflict ? decision.reason : 'dedup_unavailable';
  return {
    status: 'blocked',
    details: {
      reason,
      message: conflict ? STORED_SUBMISSION_CONFLICT_MESSAGE : STORED_SUBMISSION_UNAVAILABLE_MESSAGE,
      signal: '',
      source,
      retryable: !conflict,
    },
    result: { ok: false, code: reason },
  };
}

function createInFlightSubmissionRegistry() {
  const records = new Map();

  function begin(key, textHash) {
    const cleanKey = String(key || '');
    const cleanHash = String(textHash || '');
    const existing = records.get(cleanKey);
    if (existing) {
      if (existing.textHash !== cleanHash) return { owner: false, conflict: true };
      return { owner: false, conflict: false, ready: existing.ready };
    }
    let resolveReady;
    const token = Symbol(cleanKey);
    const ready = new Promise(resolve => { resolveReady = resolve; });
    records.set(cleanKey, { textHash: cleanHash, token, ready, resolveReady, resolved: false });
    return { owner: true, conflict: false, token, ready };
  }

  function markReady(key, token) {
    const record = records.get(String(key || ''));
    if (!record || record.token !== token || record.resolved) return false;
    record.resolved = true;
    record.resolveReady('owner_ready');
    return true;
  }

  function finish(key, token) {
    const cleanKey = String(key || '');
    const record = records.get(cleanKey);
    if (!record || record.token !== token) return false;
    // A claim released before its readiness checkpoint is the ONLY readiness that
    // permits the caller's ordinary retry policy. A claim already settled as
    // owner_ready keeps that first settlement (Promise single-assignment); this
    // deletes its own record and nothing else.
    if (!record.resolved) {
      record.resolved = true;
      record.resolveReady('released_unready');
    }
    records.delete(cleanKey);
    return true;
  }

  return { begin, finish, markReady, size: () => records.size };
}

function markerEvidence(options = {}) {
  if (options.sessionAlive === false) {
    return { accepted: false, reason: 'session_exited_during_observation' };
  }
  const beforeEnterMarker = String(options.beforeEnterMarker || '');
  const markerBefore = String(options.markerBefore || options.beforeMarker || '');
  const markerNow = String(options.markerNow || '');
  if (beforeEnterMarker && markerNow && beforeEnterMarker !== markerNow) {
    return { accepted: true, reason: 'terminal_output_advanced_after_enter' };
  }
  if (!options.promptStillVisible && markerBefore && markerNow && markerBefore !== markerNow) {
    return { accepted: true, reason: 'terminal_output_advanced_after_submit' };
  }
  return { accepted: false, reason: '' };
}

// The SCREEN-CHANGE rung of
// the submission ladder. A `/`-prefixed text is taken by the provider's OWN command surface, which
// makes no transcript turn, so the durable-row and busy-stamp rungs can never confirm it — and the
// byte-marker rung is true for any repaint, including one that merely echoed the text back. The one
// honest, provider-agnostic fact that the terminal TOOK the command is: the viewport CHANGED after
// Enter (the fingerprint the pre-submit read captured vs the one on screen now) while the text is no
// longer sitting at the composer. It matches no command name, provider or screen phrase; the caller
// supplies the same provider-agnostic `/` prefix test the submit gate already uses
// (`command_deferred_until_idle`, server/parts/14-record-runtime.js).
//
// THE COMPOSER GUARD is the caller's own ❯-aware tri-state read
// (`remoteSubmissionObserver.terminalSubmittedPromptState(rows, text) === 'composer'`, passed in as
// `composerStillHoldingText`), NOT the legacy `›`/`>`-only `activePromptVisible` the idle ladder's
// other rungs use: that reader does not know Claude Code 2.x's `❯` composer, so on the provider this
// rung exists for it reports "the text is gone" while the text is still sitting in the input box —
// which let CTM's own keystroke echo satisfy the rung. `!rowsKnown` is refused for the same reason: a
// rung that cannot place the text cannot answer its one question.
//
// THE GEOMETRY GUARD: the fingerprint folds `cols x rows` and the scrollback/tail lengths into its
// hash (lib/terminal-fingerprint.js), so a resize or a scrollback drift alone flips it. The caller
// carries the pre-submit viewport size (`beforeSubmitCols`/`beforeSubmitRows`, from the same read as
// `beforeSubmitFingerprint`); a screen read that comes back at a different size is not evidence the
// terminal took the command, and is refused.
//
// WHY A PRE-TYPING BASELINE IS ENOUGH (no post-typing read is needed): the only thing CTM's own write
// sequence adds to the screen is the typed text itself, and while that text is at the composer the
// rung refuses (the composer guard above) — so CTM's echo can never BE the difference this rung
// accepts on, and any difference that survives a CLEARED composer was made by the terminal after
// Enter. The residual (a provider whose composer line this reader does not recognise at all, or one
// that clears its composer without consuming the command) is documented as a limitation rather than
// papered over here.
//
// It lives beside `markerEvidence` — and takes its viewport read as a caller dep — rather than inline
// in the observer, so that every harness which evaluates the observer body in a fixed-name vm sandbox
// (they all bind `submissionAck`) can reach it: a module-level helper in the parts file itself would
// be an undefined identifier there (the same constraint the note on the guarded module-level
// call in lib/api/remote-sessions/parts/01-functions.js records).
//
// Returns `{ accepted, stale, details }`:
//   accepted: true — the fingerprint moved at the same geometry while the composer is clear: the
//                    caller stores `details` as the terminal acceptance (reason `screen_changed`),
//   stale: true    — the observation was retired while the screen was read: the caller records its
//                    own skip and stops,
//   both false     — not this rung's evidence: a non-slash send, a canonical web prompt, no
//                    fingerprint/geometry captured before the text was typed, unknown rows, the text
//                    still at the composer, an observation younger than `minElapsedMs`, a screen read
//                    that came back at a different size, or a caller with no screen reader to give
//                    (`readScreen` undefined = absence of evidence, never evidence, so an
//                    uninstrumented sandbox falls through the ladder unchanged).
const SCREEN_CHANGED_MIN_ELAPSED_MS = 2000;
const SCREEN_CHANGED_READ_MS = 700;
async function screenChangedAcceptance(options = {}) {
  const {
    isSlashCommand = false,
    canonicalPrivateWeb = false,
    beforeSubmitFingerprint = '',
    beforeSubmitCols = 0,
    beforeSubmitRows = 0,
    rowsKnown = false,
    // Fail-closed default: an unstated composer verdict means "the text may still be there".
    composerStillHoldingText = true,
    elapsedMs = 0,
    minElapsedMs = SCREEN_CHANGED_MIN_ELAPSED_MS,
    sessionId = '',
    readScreen,
    readScreenMs = SCREEN_CHANGED_READ_MS,
    isCurrent,
    attempt,
    submissionLabel = 'phone reply',
    submissionSource = 'remote-api',
  } = options;
  const noEvidence = { accepted: false, stale: false, details: null };
  const fingerprintBefore = String(beforeSubmitFingerprint || '');
  const colsBefore = Number(beforeSubmitCols) || 0;
  const rowsBefore = Number(beforeSubmitRows) || 0;
  if (!isSlashCommand || canonicalPrivateWeb || !fingerprintBefore || !(colsBefore > 0) || !(rowsBefore > 0)) {
    return noEvidence;
  }
  if (!rowsKnown || composerStillHoldingText) return noEvidence;
  if (!(elapsedMs >= minElapsedMs) || typeof readScreen !== 'function') return noEvidence;
  let screenNow = null;
  try { screenNow = await readScreen(sessionId, readScreenMs); }
  catch { screenNow = null; } // expected: a failed screen read is not evidence
  if (typeof isCurrent === 'function' && !isCurrent()) {
    return { accepted: false, stale: true, details: null };
  }
  // Same geometry, or no evidence: a resize/scrollback drift is not acceptance.
  if ((Number(screenNow?.cols) || 0) !== colsBefore || (Number(screenNow?.rows) || 0) !== rowsBefore) return noEvidence;
  const fingerprintNow = String(screenNow?.fingerprint || '');
  if (!fingerprintNow || fingerprintNow === fingerprintBefore) return noEvidence;
  return {
    accepted: true,
    stale: false,
    details: {
      reason: 'screen_changed',
      message: `The terminal screen changed after CTM pressed Enter for this ${submissionLabel}.`,
      attempts: attempt,
      source: submissionSource,
      evidenceSource: 'screen',
    },
  };
}

// The two
// terminal-TAIL rungs of the observer's IDLE acceptance ladder, in one named place and in the order
// the ladder has always evaluated them — the agent progress line on screen (>= 500 ms in) and then
// the byte-marker advance (>= 2000 ms in). Both are "the terminal tail moved after Enter" and both
// report `evidenceSource: 'terminal-tail'`; neither is evidence on the mid-turn path, where the
// agent's own streaming moves the tail anyway, which is why the caller keeps them on the idle branch.
// Behaviour is the ladder's own: same conditions, same stored fields, first match wins.
// Returns `{ status, details }` for the first rung that fires, or null when neither did.
function terminalTailAcceptance(options = {}) {
  const {
    legacyDetail = {},
    markerAcceptance = {},
    elapsedMs = 0,
    attempt,
    submissionLabel = 'phone reply',
    submissionSource = 'remote-api',
  } = options;
  if (legacyDetail.agentProgressAfterPrompt && elapsedMs >= 500) {
    return {
      status: 'response_started',
      details: {
        reason: 'terminal_progress_after_prompt',
        message: `The terminal shows agent progress after the ${submissionLabel}.`,
        attempts: attempt,
        source: submissionSource,
        evidenceSource: 'terminal-tail',
      },
    };
  }
  if (markerAcceptance.accepted && elapsedMs >= 2000) {
    return {
      status: 'accepted_by_terminal',
      details: {
        reason: markerAcceptance.reason,
        message: `The terminal advanced after CTM pressed Enter for this ${submissionLabel}.`,
        attempts: attempt,
        source: submissionSource,
        evidenceSource: 'terminal-tail',
      },
    };
  }
  return null;
}

function redactSubmissionPreview(value) {
  if (Array.isArray(value)) return value.map(redactSubmissionPreview);
  if (!value || typeof value !== 'object') return value;
  const redacted = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === 'text_preview' || key === 'textPreview'
      || key === 'prompt_preview' || key === 'promptPreview') continue;
    redacted[key] = redactSubmissionPreview(child);
  }
  return redacted;
}

module.exports = {
  CLIENT_SUBMISSION_INACTIVITY_MS,
  CTM_SUBMIT_ACK_TRUTH,
  REMOTE_SUBMISSION_OBSERVE_DELAYS_MS,
  classifyDuplicateSubmission,
  classifyInFlightSubmissionDecision,
  createInFlightSubmissionRegistry,
  markerEvidence,
  queuedMemdaRuntimeInputId,
  redactSubmissionPreview,
  replayStatusForEnvelopeResult,
  screenChangedAcceptance,
  terminalTailAcceptance,
  memdaSubmissionStatusFrame,
  memdaStoredSubmissionResponse,
  memdaStoredTurnIdForPrompt,
};
