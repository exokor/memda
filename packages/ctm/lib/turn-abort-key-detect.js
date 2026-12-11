'use strict';

// Classifies raw PTY input bytes so callers can attribute the two control
// bytes that can silently abort a running agent turn: a bare ESC (Claude Code
// / Codex both treat a lone \x1b as "cancel the current turn") and Ctrl-C
// (SIGINT-style interrupt inside the TUI). This exists because CTM writes
// client input straight to the PTY with no record of what was sent — when a
// turn dies to an unexplained escape byte, there was previously no way to
// tell whether a human pressed Esc, or some internal writer (auto-approver,
// remote-relay cancel, stale keystroke replay, ...) fired it.
//
// Deliberately narrow: this must NEVER match escape-PREFIXED sequences.
// Arrow keys (\x1b[A), mouse reports (\x1b[<0;1;1M), bracketed paste
// (\x1b[200~...\x1b[201~), and any other CSI/SS3/OSC sequence all start with
// \x1b but are high-frequency, harmless terminal input — logging those would
// spam the diagnostics ring/DB and would defeat the point of a rare, high
// signal event. Only an EXACT single-byte payload counts.
//
// Also deliberately never returns/echoes the payload itself for anything
// else: this module's return value is a fixed enum-like label ('escape' |
// 'ctrl-c' | null), never the raw input, so callers can log it without any
// risk of leaking typed text or pasted content into diagnostics.

const ESCAPE = '\x1b';
const CTRL_C = '\x03';

/**
 * @param {*} data raw input payload as received from the client/relay.
 * @returns {'escape'|'ctrl-c'|null} the abort-key label, or null when `data`
 *   is anything else (including any escape-prefixed multi-byte sequence).
 */
function classifyTurnAbortKey(data) {
  if (data === ESCAPE) return 'escape';
  if (data === CTRL_C) return 'ctrl-c';
  return null;
}

/**
 * Per-session coalescing so a held key / auto-repeat burst of the same abort
 * key can't spam the diagnostics DB — the classifier check itself is O(1)
 * (two string equality checks) and safe on every keystroke, but recording an
 * entry for every repeat of a held Ctrl-C would still bloat the bounded
 * ring/durable batch with duplicates carrying no new signal. `state` is a
 * plain mutable object owned by the caller (e.g. stashed on the session as
 * `session._abortKeyDiagAt`) so there is no separate map to leak/clean up —
 * it lives and dies with the session.
 *
 * @param {Object} state mutable per-session bag, keyed by abort-key label.
 * @param {'escape'|'ctrl-c'} key
 * @param {number} now Date.now()-style timestamp.
 * @param {number} [windowMs=500] coalescing window.
 * @returns {boolean} true if the caller should record now (and this call
 *   already stamped `state[key] = now`), false if it was coalesced.
 */
function shouldRecordTurnAbortKey(state, key, now, windowMs = 500) {
  if (!state || !key) return false;
  const lastAt = state[key] || 0;
  if (lastAt && (now - lastAt) < windowMs) return false;
  state[key] = now;
  return true;
}

module.exports = {
  classifyTurnAbortKey,
  shouldRecordTurnAbortKey,
};
