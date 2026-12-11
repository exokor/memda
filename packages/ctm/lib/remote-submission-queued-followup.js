'use strict';

// A `queued_by_agent` row is an
// ACKNOWLEDGEMENT that the prompt reached the agent's input queue — NOT a terminal fact. On the real
// session the Claude Code transcript wrote the identical text later, while the row sat at
// `queued_by_agent` forever (it is in S.REMOTE_SUBMISSION_FINAL_STATUSES, root-prompt-flow's
// TERMINAL_STATUSES, and web rows are skipped by the read-path heal), so the phone's "Sent from
// phone" echo never cleared.
//
// This module is the DURABLE-ONLY follow-up: a bounded retry of the transcript match until the prompt
// is on the record (or the horizon passes). It is generic
// and it NEVER types into the terminal, calls handleInput, or
// retries Enter: promotion moves the row to `durable_user_message_seen` and nothing else.
//
// Pure: every side effect (row read, full-text read, transcript match, status store, diagnostic,
// clock) is injected by the caller (server/parts/13-remote-terminal.js), so the whole decision table
// is unit-testable with no timers, no DB and no terminal.

const QUEUED_FOLLOWUP_DELAYS_MS = Object.freeze([5000, 10000, 20000, 30000]);
const QUEUED_FOLLOWUP_STEADY_MS = 60000;
// == public/m/app.js REMOTE_SUBMISSION_PROMPT_ECHO_MAX_AGE_MS. The parity test in
// tests/remote-submission-queued-followup.test.js reads the phone constant out of the app source, so
// the client backstop and the server horizon cannot drift apart silently.
const QUEUED_FOLLOWUP_HORIZON_MS = 30 * 60 * 1000;
const QUEUED_PROMOTABLE_STATUSES = Object.freeze(new Set(['queued_by_agent']));

/**
 * Next delay (ms) for follow-up attempt n (0-based), or null once `acceptedAtMs + QUEUED_FOLLOWUP_HORIZON_MS`
 * has passed. Attempts 0..3 use QUEUED_FOLLOWUP_DELAYS_MS, then every attempt is QUEUED_FOLLOWUP_STEADY_MS;
 * at most 33 attempts fit inside the horizon.
 */
function nextFollowupDelayMs(attempt, acceptedAtMs, nowMs) {
  const n = Number(attempt);
  if (!Number.isInteger(n) || n < 0) return null;
  const accepted = Number(acceptedAtMs);
  const now = Number(nowMs);
  if (!Number.isFinite(accepted) || accepted <= 0) return null;
  if (!Number.isFinite(now)) return null;
  if (now - accepted > QUEUED_FOLLOWUP_HORIZON_MS) return null;
  return n < QUEUED_FOLLOWUP_DELAYS_MS.length ? QUEUED_FOLLOWUP_DELAYS_MS[n] : QUEUED_FOLLOWUP_STEADY_MS;
}

/**
 * One follow-up step. deps: { readRow(messageId), readFullText(messageId), match(sessionId, text, opts),
 *   store(sessionId, messageId, status, details), recordDiagnostic(sessionId, kind, payload), now() }.
 *
 * Returns 'promoted' | 'not_yet' | 'expired' | 'row_moved' | 'session_gone'.
 *  - 'session_gone' — no row for the id (the session/row is gone); nothing is written.
 *  - 'row_moved'    — the row is in a status that is not promotable; the follow-up is done.
 *  - 'expired'      — past the horizon with no match: one diagnostic, no write, no reschedule.
 *  - 'not_yet'      — still promotable, no match yet; the caller reschedules.
 *  - 'promoted'     — the FULL text (or, only if the full-text row is missing, the 240-char preview)
 *                     matched a transcript turn; the row is written to durable_user_message_seen.
 *
 * The row is read AGAIN immediately before the write. The full-text read and the
 * transcript match are both awaited, and the store is last-writer-wins — in that window another writer
 * (a failure path, a supersede, the provider's own status) can move the row, and promoting a row that
 * already settled would rewrite a story the phone has already been told. A row that is no longer
 * promotable is therefore left exactly as it is.
 */
async function runQueuedFollowupStep(target, deps = {}) {
  const sessionId = String((target && target.sessionId) || '');
  const messageId = String((target && target.messageId) || '');
  const row = await deps.readRow(messageId);
  if (!row) return 'session_gone';
  if (!QUEUED_PROMOTABLE_STATUSES.has(String(row.status || ''))) return 'row_moved';

  const acceptedAtMs = Number(row.accepted_at || row.created_at || 0) || 0;
  const nowMs = Number(deps.now());
  if (Number.isFinite(nowMs) && acceptedAtMs > 0 && nowMs - acceptedAtMs > QUEUED_FOLLOWUP_HORIZON_MS) {
    deps.recordDiagnostic(sessionId, 'remote-submission-queued-followup-expired', {
      messageId,
      acceptedAtMs,
      nowMs,
      attempts: row.attempts,
    });
    return 'expired';
  }

  // match on the full stored text; the lossy 240-char preview is only a fallback for a row whose
  // text row is already gone (pruned after 7 days, which is longer than the 30-minute horizon).
  const fullText = await deps.readFullText(messageId);
  const text = (typeof fullText === 'string' && fullText.trim()) ? fullText : String(row.text_preview || '');
  if (!text) return 'not_yet';

  const match = await deps.match(sessionId, text, {
    minTimestampMs: Number(row.created_at || 0) || 0,
    timestampToleranceMs: 120000,
  });
  if (!match || !match.matched) return 'not_yet';

  // Re-read immediately before the write — the row may have moved while the full-text
  // read and the match were in flight, and deps.store is last-writer-wins.
  const currentRow = await deps.readRow(messageId);
  if (!currentRow || !QUEUED_PROMOTABLE_STATUSES.has(String(currentRow.status || ''))) return 'row_moved';

  await deps.store(sessionId, messageId, 'durable_user_message_seen', {
    reason: 'queued_prompt_transcript_match',
    message: 'The agent transcript now contains this prompt.',
    evidenceSource: match.evidenceSource || 'message-index',
    source: (row.result && row.result.source) || 'remote-api',
    attempts: row.attempts,
  });
  return 'promoted';
}

module.exports = {
  QUEUED_FOLLOWUP_DELAYS_MS,
  QUEUED_FOLLOWUP_STEADY_MS,
  QUEUED_FOLLOWUP_HORIZON_MS,
  QUEUED_PROMOTABLE_STATUSES,
  nextFollowupDelayMs,
  runQueuedFollowupStep,
};
