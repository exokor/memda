'use strict';

// Shared guard for regex operations over RAW provider transcript text — text read
// straight from a JSONL line (jsonl-conversation-parser.js, transcript-store.js,
// session-history.js) or a raw session_message_rows column (session-image-refs.js,
// session-image-ref-repair.js), BEFORE it has passed through the row-store's
// per-field byte bound (lib/inline-row-bounds.js resolveMaxInlineBytes/overflowPreview,
// applied only once a message becomes a bounded row/response field).
//
// Root cause (read-pool worker OOM during a cold-boot restore storm): a single
// giant pasted/tool-output turn let several small,
// innocuous-looking regexes — `<system-reminder>` stripping, `[Image #N]` token
// detection/extraction, provider-context classification — run directly over the
// FULL unbounded text. V8 must FLATTEN a string to a contiguous buffer before any
// RegExp op can run over it (String::SlowFlatten); for text that arrived as a
// concatenated/joined (ConsString) value — `parts.join('\n')`, `head + tail`, the
// row/JSONL-assembly code throughout this pipeline builds text exactly this way —
// that flatten is a single ~text-sized allocation. On a multi-hundred-MB message that one
// allocation alone blew the read-pool worker's old-gen heap cap ("Reached heap
// limit") — reproduced for a global `.replace()` (Builtins_StringPrototypeReplace
// -> RegExpReplace -> SlowFlatten), a global `.match()` (Builtins_StringPrototypeMatch
// -> RegExpMatchFast -> SlowFlatten, and a
// short ANCHORED `.test()` (Builtins_RegExpPrototypeTest -> SlowFlatten) — flattening
// happens before the engine even starts matching, so pattern complexity does not
// matter; only the SCANNED string's length does.
//
// IMPORTANT: `String.prototype.slice()` is NOT a safe way to bound a ConsString —
// slicing across the join boundary forces the SAME SlowFlatten as running the regex
// directly (`.slice(0, 256KB)` on a multi-hundred-MB ConsString OOMs identically to
// `.match()` on the whole thing). `.length` is the only string operation guaranteed
// cheap for any V8 string representation (ConsString stores its total length
// directly, no flatten). So the guard below does NOT slice: above the cap it skips
// the regex entirely rather than trying to hand the engine a "small" substring.
//
// Every pattern this guards matches content that is always emitted near the START
// of a message (a provider-injected wrapper/prefix, or an early inline token) —
// never scattered deep inside a multi-hundred-MB body — so skipping the regex only
// on the pathological giant-message case (never on any realistic message, where
// behavior is byte-identical) is a safe, documented degradation: a giant message
// simply keeps its raw wrapper text / loses a cosmetic label / is classified as
// ordinary content instead of provider-synthetic. None of that is a correctness
// hazard; a process-ending OOM was.

const { resolveMaxInlineBytes } = require('./inline-row-bounds');

const BOUND_ENABLED = process.env.CTM_BOUND_TEXT_REGEX_SCAN !== '0';

const SCAN_CAP_CHARS = Math.max(4096, Number(process.env.CTM_TEXT_REGEX_SCAN_CAP_BYTES) || resolveMaxInlineBytes());

// `.length` is the ONLY string operation guaranteed cheap for every V8 string
// representation (a ConsString stores its total length directly — no flatten).
// `.includes()`, `.indexOf()`, `.startsWith()`, `.trim()`, and every RegExp op
// (`.test()`/`.match()`/`.replace()`) all forced the SAME SlowFlatten crash in
// reproduction, so callers that need to inspect a raw, possibly-giant text value
// with MULTIPLE such operations should check this FIRST and skip the whole
// inspection block (not just guard each op individually) when it's true.
function isOverScanCap(text) {
  if (!BOUND_ENABLED) return false;
  return String(text ?? '').length > SCAN_CAP_CHARS;
}

// `.replace(pattern, replacement)` for a GLOBAL `pattern`. Below SCAN_CAP_CHARS this
// is byte-identical to `text.replace(pattern, replacement)`. Above it, the regex is
// skipped entirely and the ORIGINAL text is returned unchanged (see file header for
// why: no slice/substring can be taken safely either).
function boundedGlobalReplace(text, pattern, replacement) {
  const raw = String(text ?? '');
  if (!BOUND_ENABLED || raw.length <= SCAN_CAP_CHARS) return raw.replace(pattern, replacement);
  return raw;
}

// `.match(pattern)` for a GLOBAL `pattern`, skipped (returns null) above
// SCAN_CAP_CHARS. Used only for cosmetic / best-effort extraction (e.g. distinct
// `[Image #N]` labels for thumbnail captions) where a missed match past the cap
// safely falls back to a default at the call site — never for a correctness-load-
// bearing check.
function boundedMatch(text, pattern) {
  const raw = String(text ?? '');
  if (!BOUND_ENABLED || raw.length <= SCAN_CAP_CHARS) return raw.match(pattern);
  return null;
}

// `pattern.test(text)`, skipped (returns false) above SCAN_CAP_CHARS. The safe
// failure mode for every caller here is "treat it as ordinary content" (never
// suppressed, never mis-classified as synthetic/provider-only), not a correctness
// hazard.
function boundedTest(text, pattern) {
  const raw = String(text ?? '');
  if (!BOUND_ENABLED || raw.length <= SCAN_CAP_CHARS) return pattern.test(raw);
  return false;
}

// `.trim()` is ALSO a full-string scan (leading/trailing whitespace search) that
// forces the same SlowFlatten on a ConsString as a regex op — every caller in this
// pipeline chains a `.trim()` right after a bounded regex call, so it needs the
// exact same guard. Skipped (returns the text unchanged) above SCAN_CAP_CHARS: a
// giant message keeping incidental leading/trailing whitespace is cosmetic, never
// a correctness hazard.
function boundedTrim(text) {
  const raw = String(text ?? '');
  if (!BOUND_ENABLED || raw.length <= SCAN_CAP_CHARS) return raw.trim();
  return raw;
}

module.exports = {
  SCAN_CAP_CHARS,
  isOverScanCap,
  boundedGlobalReplace,
  boundedMatch,
  boundedTest,
  boundedTrim,
};
