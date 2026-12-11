'use strict';

// Pure presentation helpers for the MODEL-facing context pack. No I/O, no DB, no clock, no
// mutable state: `memory/ctm-session-context.js` is the only caller, and the pack filter and the
// markdown renderer share these exact predicates so the two can never disagree.

// The ONE details reference the paged read stamps on a proved omission stub
// (memory/session-context-page.js). Only this literal makes a stub a notice.
const OMITTED_DETAILS = 'canonical_provider_transcript';

// Label ONLY an exact known analysis/excerpt type HISTORICAL. An ordinary `session_memory`
// hand-off and a journal/diary state stay unlabelled — the state is the current head, not history.
const HISTORICAL_SUMMARY_TYPES = Object.freeze(['session_analysis']);

/**
 * Does this envelope carry model-facing text? An empty `reasoning_hidden` envelope IS its durable
 * truth (archive data, never pack budget), so absent or whitespace-only content is not model-facing.
 */
function hasModelFacingContent(message) {
  return typeof message?.content === 'string' && message.content.trim().length > 0;
}

/** A count is real only as a NON-NEGATIVE SAFE INTEGER — never coerced, never NaN/Infinity/unsafe. */
function safeByteCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Render ONE fixed, bounded notice for a PROVED paged-read omission stub, else null. `raw_bytes` is an
 * exact count; `raw_bytes_at_least` (the row-limited turn stub) is a floor. Whichever field the stub
 * carries must be a real safe non-negative integer, so a hostile stub (`null`, negative, NaN,
 * Infinity, fractional, string, boolean, > 2^53-1) can never become model-facing text — an invalid
 * stub stays filtered and archive-only. The notice itself carries only the bounded count and the fixed
 * details reference: never an object stringify, an `omission_reason`/`payload.reason`, exception text
 * or a filesystem path.
 */
function omissionNotice(message) {
  const payload = message?.omitted === true ? message.payload : null;
  if (payload?.available !== false || payload.details_available_from !== OMITTED_DETAILS) return null;
  if (payload.raw_bytes !== undefined) {
    const bytes = safeByteCount(payload.raw_bytes);
    return bytes === null ? null : `[omitted: ${bytes} bytes; details_available_from=${OMITTED_DETAILS}]`;
  }
  const atLeast = safeByteCount(payload.raw_bytes_at_least);
  return atLeast === null ? null : `[omitted: >=${atLeast} bytes; details_available_from=${OMITTED_DETAILS}]`;
}

/** Is this summary row an exact known analysis/excerpt type (historical evidence, not the current head)? */
function isHistoricalSummary(item) {
  return HISTORICAL_SUMMARY_TYPES.includes(String(item?.summary_type || item?.memory_type || '').trim());
}

module.exports = { hasModelFacingContent, omissionNotice, isHistoricalSummary };
