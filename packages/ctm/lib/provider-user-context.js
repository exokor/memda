'use strict';

// Provider CLIs sometimes persist operational context as `role=user` so it is
// available to the model. These rows are not human-authored prompts and should
// not be projected into CTM timelines, prompt history, or message search.
//
// SUPERSEDED for every stored/paged path by packages/shared/conversation-provenance.js
// ingest, the page reader and the prompt
// index all classify through classifyUserProvenance now. The live emit lane moved
// onto provenance too
// What remains here serves the
// REMAINING caller, lib/session-stream.js's _cleanUserText (DB last_user_content
// and history-summary turn inputs), whose drop-set is tuned to the
// sidebar and whose rows never reach the durable store. That lane (and this file
// with it) is the last caller; it goes when those inputs move onto provenance.
const { boundedTest, boundedTrim, isOverScanCap } = require('./regex-scan-bound');
// the ONE
// paste recogniser (public/js/pasted-content.js).
const { soleBody } = require('../public/js/pasted-content.js');

// Gap 2: the
// ONE pattern list now lives in the shared dual-mode module — the phone read a stale hand copy of it
// (public/m/app.js lacked the continuation/compaction rows), so the server and the phone read the
// SAME array instead of two that can drift. The module also carries the whole-text `<turn_aborted>`
// marker, which is not a prefix pattern and so was never part of this list.
const {
  PROVIDER_GENERATED_USER_CONTEXT_PATTERNS,
  TURN_ABORTED_PATTERN,
} = require('../public/js/core/provider-user-context-patterns.js');

// P0 read-pool OOM fix: these were unbounded `.test()` calls over the FULL raw
// message text — a single giant message let a `.test()` flatten+scan the
// whole string and blow the read-pool worker's heap cap (V8 must flatten a string
// before ANY RegExp op can run over it, regardless of pattern complexity — see
// lib/regex-scan-bound.js). Every pattern here matches a provider-injected marker
// that only ever appears at the very START of the text, so a bounded scan is a
// no-op for every realistic message; on a giant one it safely falls through to
// "not provider-generated context" (shown as ordinary content), never the reverse.
function isProviderGeneratedUserContextText(text) {
  // trim() is ALSO a full-string scan that forces the same OOM-prone flatten as a
  // regex on a giant ConsString — bounded (boundedTrim) for the same reason as the
  // test() calls below.
  const cleaned = boundedTrim(text);
  if (!cleaned) return false;
  if (boundedTest(cleaned, TURN_ABORTED_PATTERN)) return true;
  if (PROVIDER_GENERATED_USER_CONTEXT_PATTERNS.some((pattern) => boundedTest(cleaned, pattern))) return true;
  // Claude Code stores a multi-line PTY write as ONE paste block, so a row whose
  // whole prompt is that block is the envelope and its SOLE BODY is what these patterns must see
  // (an anchored `^<environment_context>` behind the wrapper's opener otherwise reads as ordinary
  // content). Skipped above the scan cap: the unwrap is a whole-string regex pass, exactly the
  // flatten the bounded calls above exist to avoid; the giant-message degradation stays "shown as
  // ordinary content", never a mis-classification of the user's words.
  if (isOverScanCap(cleaned)) return false;
  const body = soleBody(cleaned);
  return body !== null && PROVIDER_GENERATED_USER_CONTEXT_PATTERNS.some((pattern) => boundedTest(body, pattern));
}

module.exports = {
  PROVIDER_GENERATED_USER_CONTEXT_PATTERNS,
  isProviderGeneratedUserContextText,
};
