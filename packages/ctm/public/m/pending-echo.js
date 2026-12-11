//@provides: CTMSentEcho
//
// The phone's "Sent from phone" echo row
// (app.js remoteSubmissionNeedsPromptEcho) must clear on EVIDENCE, not only on a timer, and must never draw
// below a newer turn. Two pure rules live here — kept OUT of public/m/app.js, which sits at its frozen size
// ceiling — so the node test can drive every case without a browser:
//
//   trimDanglingAttachmentToken(text): the server's text_preview is a 240-char, whitespace-collapsed
//       slice (lib/remote-relay-store.js:314-316) and can end MID-TOKEN inside the
//       `[Image #N: "…"]` / `[File #N: "…"]` refs the composer writes into the sent text — an image
//       placeholder is expanded where it sits, and a file's ref is appended after a blank line.
//       normalizeTimelineCompareText only rewrites a COMPLETE token, so the fragment
//       survived and normalizedTimelineTextMatches missed. This drops a trailing UNTERMINATED token;
//       a complete one is left for the existing stripper (public/js/message-renderer/init/01.js).
//   echoSuperseded(submission, { userPromptTurns, submissions }): true once a newer REAL user prompt
//       turn (kind `user_prompt` — isHumanPromptTurn; not a role-'user' context_note — with
//       timestampMs >= acceptedAt) or a newer same-session durable_user_message_seen submission proves
//       the agent's input queue drained past this prompt.
//
// Dual-mode exactly like public/m/send-outcome.js: a browser global for the phone shell (index.html loads
// this before app.js) and `module.exports` for the node tests. No new flag, no provider check — the rules
// key only on status, timestamps, the session id and the attachment-token grammar the composer itself
// writes into the sent text.

(function attachSentEcho(root) {
  'use strict';

  // The unterminated attachment-token grammar. END-OF-STRING only — a token that closes with
  // `]` is a COMPLETE token and belongs to normalizeTimelineCompareText's own stripper.
  const DANGLING_ATTACHMENT_RE = /\s*\[(?:Image|File) #\d+(?::[^\]]*)?$/i;

  /** Remove a trailing UNTERMINATED `[Image #N…` / `[File #N…` fragment (and the whitespace before it). */
  function trimDanglingAttachmentToken(text) {
    return String(text == null ? '' : text).replace(DANGLING_ATTACHMENT_RE, '');
  }

  function sessionKey(value) {
    return String(value == null ? '' : value);
  }

  /** Is this loaded window item a REAL human prompt turn? The phone serves non-prompt rows as
   *  role 'user' too — `context_note` covers task notifications, [CTM] notices, peer relays and
   *  compaction summaries (packages/shared/conversation-provenance.js userRowKind) — so role alone is not enough.
   *  The row kind is the projected top-level `kind` (`_v2RowToMessage` / `_storedHistoryMessage`), with
   *  `data.kind` as the fallback a normalization spread can carry. FAIL SAFE: no kind ⇒ NOT a prompt turn. */
  function isHumanPromptTurn(item) {
    if (!item) return false;
    const kind = String(item.kind || (item.data && item.data.kind) || '');
    return kind === 'user_prompt';
  }

  /** True once the phone has real evidence the queue drained past this echo — never merely by age. */
  function echoSuperseded(submission, opts) {
    if (!submission) return false;
    const options = opts || {};
    const acceptedAt = Number(submission.acceptedAt || 0) || 0;
    // (i) a loaded user prompt turn at or after the echo's acceptedAt (a turn exactly at acceptedAt counts).
    if (acceptedAt > 0) {
      const turns = Array.isArray(options.userPromptTurns) ? options.userPromptTurns : [];
      if (turns.some((turn) => Number(turn && turn.timestampMs || 0) >= acceptedAt)) return true;
    }
    // (ii) ANOTHER submission for the SAME session, accepted later, already durable.
    const submissionId = String(submission.messageId || '');
    const others = Array.isArray(options.submissions) ? options.submissions : [];
    return others.some((other) => other
      && other !== submission
      && (submissionId === '' || String(other.messageId || '') !== submissionId)
      && sessionKey(other.sessionId) === sessionKey(submission.sessionId)
      && String(other.status || '') === 'durable_user_message_seen'
      && (Number(other.acceptedAt || 0) || 0) > acceptedAt);
  }

  const api = Object.freeze({ DANGLING_ATTACHMENT_RE, trimDanglingAttachmentToken, isHumanPromptTurn, echoSuperseded });
  root.CTMSentEcho = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
