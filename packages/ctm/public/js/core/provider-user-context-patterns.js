//@provides: ProviderUserContextPatterns, PROVIDER_GENERATED_USER_CONTEXT_PATTERNS, TURN_ABORTED_PATTERN
//
// Gap 2 (follow-up): ONE
// source for the provider-injected `role=user` context patterns.
//
// The list used to live twice: lib/provider-user-context.js (the server's `_cleanUserText` lane) and
// public/m/app.js, whose hand copy had drifted — it lacked the three continuation/compaction rows and
// carried a LOOSER `[Image: source:` row, so the phone showed a continuation or compaction preamble as
// the owner's own prompt. Both sides now read this module: the server `require`s it, and the phone
// reads the browser global it publishes (public/m/index.html loads it before app.js).
//
// Pure, no DOM, no I/O — the array is the frozen server list VERBATIM (same order, same flags). The
// `<turn_aborted>` whole-text marker is separate because it is not a prefix pattern: it must match the
// WHOLE text (`^…$`), so a row of prose that merely mentions the tag is not provider context.
//
// Dual-mode, exactly like its siblings (public/js/core/message-origin.js, session-update-runs.js): the
// declarations below become browser globals through the tail, and the same names go out through
// `module.exports` for the node tests and the server.
(function () {
  'use strict';

  const PROVIDER_GENERATED_USER_CONTEXT_PATTERNS = Object.freeze([
    /^<environment_context>/i,
    /^<permissions instructions>/i,
    /^<collaboration_mode>/i,
    /^<skills_instructions>/i,
    /^<plugins_instructions>/i,
    /^<task-notification>/i,
    /^<skill>\s*<name>/i,
    /^# AGENTS\.md instructions for\b/i,
    /^Base directory for this skill:\s+/i,
    /^This session is being continued from a previous conversation\b/i,
    /^Continue from where you left off\b/i,
    /^Compacted\b/i,
    /^\[Image:\s*source:\s*(?:"[^"]+"|'[^']+'|[^\]]+)\]$/i,
    /^\[Image:\s*original\s+\d+(?:\.\d+)?x\d+(?:\.\d+)?,\s*displayed at\s+\d+(?:\.\d+)?x\d+(?:\.\d+)?\.\s*Multiply coordinates by\s+[0-9.]+\s+to map to original image\.?\]$/i,
    /^\[Request interrupted by user(?: for tool use)?\]$/i,
  ]);

  /** The harness's `<turn_aborted>…</turn_aborted>` marker — provider context only when it is the WHOLE text. */
  const TURN_ABORTED_PATTERN = /^<turn_aborted>\s*[\s\S]*?<\/turn_aborted>\s*$/i;

  // The published handle: the global the phone reads, and the same object under `module.exports` for the
  // server (lib/provider-user-context.js requires it) and the node tests.
  const ProviderUserContextPatterns = Object.freeze({
    PROVIDER_GENERATED_USER_CONTEXT_PATTERNS,
    TURN_ABORTED_PATTERN,
  });
  if (typeof window !== 'undefined') window.ProviderUserContextPatterns = ProviderUserContextPatterns;
  if (typeof module !== 'undefined' && module.exports) module.exports = ProviderUserContextPatterns;
})();
