'use strict';

// The ONE read-boundary presentation
// layer for Memda v2 rows. Stored `conversation_text_items_v2.text` carries producer-internal
// label prefixes (`lib/structured-capture.js` `reasoningMessage`, `lib/memda-jsonl-reasoning-
// fold.js` `_terminalNotice`) that exist so admission can recognize/replay a row's kind — the
// CLIENT should never have to parse them itself (it used to, via
// `MEMDA_V2_TERMINAL_NOTICE_RE` in public/js/memda-session-runtime-helpers.js). Strip once,
// here, on every read path; NEVER rewrite the stored row, NEVER bump
// MEMDA_SESSION_CACHE_PARSER_VERSION for this — it is presentation, not a stored-shape change.

const MEMDA_REASONING_LABEL_RE = /^\[Reasoning(?: \((encrypted)\))?\](?:\n([\s\S]*))?$/;
const MEMDA_REDACTED_BODY = 'Reasoning redacted';
const MEMDA_TERMINAL_NOTICE_RE = /^\[Memda ([\w-]+)\](?:\s([\s\S]*))?$/;

/**
 * Pure. Presentation fields for one v2 row `{kind, text}`. Never throws; unknown kinds (and any
 * reasoning text that does not start with the label) pass through untouched.
 * @returns {{ text: string, metadata: object }} metadata is `{}` when nothing applies.
 */
function presentV2Row(row) {
  const kind = row && row.kind;
  const text = row && row.text != null ? String(row.text) : '';

  if (kind === 'assistant_reasoning') {
    const match = MEMDA_REASONING_LABEL_RE.exec(text);
    if (match) {
      const encrypted = match[1] === 'encrypted';
      const body = match[2] != null ? match[2] : '';
      if (encrypted) {
        return { text: '', metadata: { reasoning: { redacted: true, encrypted: true } } };
      }
      if (body === MEMDA_REDACTED_BODY) {
        return { text: '', metadata: { reasoning: { redacted: true } } };
      }
      if (body === '') {
        return { text: '', metadata: { reasoning: { redacted: true } } };
      }
      return { text: body, metadata: { reasoning: { redacted: false } } };
    }
    return { text, metadata: {} };
  }

  if (kind === 'reasoning_hidden') {
    return { text: '', metadata: { reasoning: { redacted: true } } };
  }

  if (kind === 'assistant_progress_summary') {
    const match = MEMDA_TERMINAL_NOTICE_RE.exec(text);
    if (match) {
      const status = match[1];
      const message = match[2] != null ? match[2] : '';
      return { text: message, metadata: { terminal: { status, message } } };
    }
    return { text, metadata: {} };
  }

  return { text, metadata: {} };
}

/**
 * Pure over an ordered array of mapped messages (each has `kind`, `turnId`, `metadata.turnId`).
 * Mutates and returns the SAME array reference (read-time owner derivation): a row whose
 * `turn_id === 'setup'` and which is positioned AFTER the first human `user_prompt` in the
 * ordered array gets `metadata.turnId` set to the nearest preceding `user_prompt`'s turn id and
 * `metadata.turnIdDerived = true`. Rows before the first prompt, and non-'setup' rows, are left
 * untouched. Call with the array in ascending position order (before any newest-first reversal)
 * — a page window that does not contain the owning prompt leaves the row as 'setup'.
 */
function deriveSetupOwners(messages) {
  const list = Array.isArray(messages) ? messages : [];
  let currentPromptTurnId = null;
  for (const message of list) {
    if (!message || typeof message !== 'object') continue;
    if (message.kind === 'user_prompt') {
      currentPromptTurnId = message.turnId;
      continue;
    }
    if (message.turnId === 'setup' && currentPromptTurnId != null) {
      message.turnId = currentPromptTurnId;
      message.metadata = { ...message.metadata, turnId: currentPromptTurnId, turnIdDerived: true };
    }
  }
  return list;
}

module.exports = {
  presentV2Row,
  deriveSetupOwners,
  MEMDA_REASONING_LABEL_RE,
  MEMDA_REDACTED_BODY,
  MEMDA_TERMINAL_NOTICE_RE,
};
