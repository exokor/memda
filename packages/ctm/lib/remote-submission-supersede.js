'use strict';

// At most ONE undelivered auto-resendable copy of
// a message per (session, device, text hash) — a new row supersedes older `blocked`, auto-drivable
// copies of the same key, so the phone's re-minted ids cannot become a burst of rows. Mirrors
// S.CTM_QUEUE_AUTOSEND_ALLOWED_REASONS (server/init/06.js), unreadable from lib;
// tests/queue-autosend-truth.test.js pins the two sets equal.
//
// Split out of lib/remote-relay-store.js (the store had grown past its frozen line
// ceiling): the responsibility lives here, the store still prepares the statement and still runs it
// inside the SAME insert transaction, so "two copies can never both be live" is unchanged.
const SUPERSEDABLE_BLOCKED_REASONS = Object.freeze(['session_input_in_flight', 'resume-blocked', 'slash_command_mid_turn', 'provider_not_ready', 'terminal_input_pty_unavailable', 'terminal_input_transport_unavailable', 'lead_model_switching']);
const SUPERSEDABLE_REASON_PARAMS = SUPERSEDABLE_BLOCKED_REASONS.map(() => '?').join(',');

// `json_valid(result_json)` GATES the `json_extract` beside it. A row
// written by an older/broken build (or hand-repaired on the box) can hold malformed JSON, and
// `json_extract` on that raises `malformed JSON` — aborting the WHOLE transaction, i.e. the NEW
// submission the owner just sent would be lost to a corrupt old row. Such a row is simply not
// superseded. The gate is a CASE, not a bare `AND json_valid(...)`: SQLite promises no left-to-right
// short-circuit across WHERE terms, and the bare form was measured still reaching the extract
// (tests/queue-autosend-truth.test.js, "F5"). A CASE with no match yields NULL, and `NULL IN (...)`
// is never true.
const SUPERSEDE_OLDER_COPIES_SQL = `UPDATE ctm_remote_submissions SET status = 'superseded', result_json = json_set(result_json, '$.supersededBy', ?), updated_at = ? WHERE session_id = ? AND device_id = ? AND text_hash = ? AND status = 'blocked' AND message_id <> ? AND (CASE WHEN json_valid(result_json) THEN json_extract(result_json, '$.reason') END) IN (${SUPERSEDABLE_REASON_PARAMS})`;

/**
 * Run the supersede half of the insert transaction: every older `blocked`, auto-drivable copy of the
 * same (session, device, text hash) becomes `superseded`, tagged with the id that replaced it.
 */
function runSupersedeOlderCopies(statement, key = {}) {
  statement.run(key.messageId, key.atMs, key.sessionId, key.deviceId, key.textHash, key.messageId, ...SUPERSEDABLE_BLOCKED_REASONS);
}

const SUPERSEDED_STATUS = 'superseded';

/** Is this row terminal-superseded? */
function isSupersededRow(existing) {
  return String((existing && existing.status) || '') === SUPERSEDED_STATUS;
}

/**
 * `superseded` is ABSORBING. A superseded row is terminal, so a later
 * write — a stale phone poll, a retry that raced the supersede, a status echo for a copy the drain
 * already replaced — may never move it to another status: `blocked` again would put a SECOND live
 * auto-resendable copy of one message back in the drain's feed, which is exactly what the supersede removed.
 * Its result is terminal too (it carries the refusal it arrived with + `supersededBy`), so a later
 * write cannot rewrite that story either. Every other field keeps the store's historical
 * "patch wins, else existing" shape.
 */
function nextSubmissionWrite(existing, patch = {}) {
  const isSuperseded = isSupersededRow(existing);
  return {
    status: isSuperseded ? SUPERSEDED_STATUS : String(patch.status || existing.status),
    result: isSuperseded || patch.result == null ? (existing.result || {}) : patch.result,
    attempts: patch.attempts == null ? existing.attempts : Math.max(0, Number(patch.attempts || 0) || 0),
    accepted_at: patch.acceptedAt || patch.accepted_at || existing.accepted_at || null,
    expires_at: patch.expiresAt || patch.expires_at || existing.expires_at || null,
    last_error: patch.lastError || patch.last_error || existing.last_error || '',
  };
}

module.exports = {
  SUPERSEDABLE_BLOCKED_REASONS,
  SUPERSEDABLE_REASON_PARAMS,
  SUPERSEDE_OLDER_COPIES_SQL,
  SUPERSEDED_STATUS,
  runSupersedeOlderCopies,
  isSupersededRow,
  nextSubmissionWrite,
};
