'use strict';

const DEFAULT_MAX_INLINE_BYTES = 256 * 1024;
const MIN_MAX_INLINE_BYTES = 16 * 1024;
const OVERFLOW_MARKER = '\n\n[... content omitted; load full content to view ...]\n\n';

function resolveMaxInlineBytes(env = process.env) {
  const configured = env.CTM_TRANSCRIPT_MAX_INLINE_ROW_BYTES
    ?? env.CTM_TRANSCRIPT_INLINE_ROW_MAX_BYTES;
  if (String(configured ?? '').trim() === '0') return 0;
  const parsed = Number(configured);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.max(MIN_MAX_INLINE_BYTES, parsed)
    : DEFAULT_MAX_INLINE_BYTES;
}

// A single oversized row (a very large paste/tool-output landing as ONE
// session_message_rows value) used to blow the read-pool worker heap right here —
// `Buffer.from(value, 'utf8')` unconditionally copies the ENTIRE string just to compute
// a preview that only ever keeps ~maxBytes of it. Repro: workers/read-pool-worker.js
// getSessionMessagesArray → lib/session-messages-page.js messageRowToObject →
// overflowPreview → truncateUtf8 on such a row FATAL'd with "Reached heap limit" inside
// node::Buffer::CreateUnsafeArrayBuffer even though the op's own byte-bound guard
// (lib/read-pool-output-bound.js) would have rejected the row — the crash happens while
// BUILDING the row object, before that guard runs.
//
// Fix: slice the JS STRING (cheap — V8 sliced-strings don't copy) down to a
// small character clamp BEFORE handing it to Buffer.from, so the UTF-8 encode
// is bounded by maxBytes, not by the source string's size. A UTF-16 code unit
// encodes to AT LEAST 1 UTF-8 byte (ASCII is the minimum-bytes-per-char case),
// so `maxBytes + UTF8_CLAMP_SLACK` characters always contains at least
// `maxBytes` bytes once encoded — the clamp can only ever return MORE bytes
// than needed (then truncated down below, identical to the old behavior), never
// fewer. Output is byte-for-byte identical to the old implementation for every
// input; only the OOM-prone full-string copy is removed.
const UTF8_CLAMP_SLACK = 8;

function truncateUtf8(value, maxBytes) {
  const str = String(value || '');
  const clampChars = Math.max(0, maxBytes) + UTF8_CLAMP_SLACK;
  const clamped = str.length > clampChars ? str.slice(0, clampChars) : str;
  const source = Buffer.from(clamped, 'utf8');
  // Reachable only when clamped === str: whenever str was actually clamped
  // (str.length > clampChars), the minimum 1-byte-per-char UTF-8 encoding of
  // `clampChars` (== maxBytes + slack) characters always exceeds maxBytes, so
  // this branch can only fire on the untouched (non-clamped) path.
  if (source.length <= maxBytes) return str;
  let end = Math.max(0, maxBytes);
  while (end > 0 && (source[end] & 0xc0) === 0x80) end -= 1;
  return source.subarray(0, end).toString('utf8');
}

function truncateUtf8Tail(value, maxBytes) {
  const str = String(value || '');
  const clampChars = Math.max(0, maxBytes) + UTF8_CLAMP_SLACK;
  const clamped = str.length > clampChars ? str.slice(-clampChars) : str;
  const source = Buffer.from(clamped, 'utf8');
  if (source.length <= maxBytes) return str;
  let start = Math.max(0, source.length - maxBytes);
  while (start < source.length && (source[start] & 0xc0) === 0x80) start += 1;
  return source.subarray(start).toString('utf8');
}

function overflowPreview(value, maxBytes) {
  const markerBytes = Buffer.byteLength(OVERFLOW_MARKER, 'utf8');
  if (maxBytes <= markerBytes) return truncateUtf8(value, maxBytes);
  const payloadBytes = maxBytes - markerBytes;
  const headBytes = Math.ceil(payloadBytes / 2);
  const tailBytes = Math.floor(payloadBytes / 2);
  return `${truncateUtf8(value, headBytes)}${OVERFLOW_MARKER}${truncateUtf8Tail(value, tailBytes)}`;
}

function boundRecoverableMutation(mutation, maxBytes = DEFAULT_MAX_INLINE_BYTES) {
  const text = String(mutation?.text || '');
  const bytes = Buffer.byteLength(text, 'utf8');
  const position = mutation?.sourcePosition || {};
  const recoverable = String(position.locator || '')
    && Number(position.byteEnd || 0) > Number(position.byteStart || 0);
  if (maxBytes <= 0 || bytes <= maxBytes || !recoverable) return { mutation, overflow: null };
  const overflow = {
    locator: String(position.locator),
    byteStart: Number(position.byteStart || 0),
    byteEnd: Number(position.byteEnd || 0),
    originalBytes: bytes,
  };
  return {
    mutation: {
      ...mutation,
      text: overflowPreview(text, maxBytes),
      renderObject: null,
      structuredMeta: {
        ...((mutation.structuredMeta && typeof mutation.structuredMeta === 'object')
          ? mutation.structuredMeta : {}),
        ctmOverflow: overflow,
      },
    },
    overflow,
  };
}

module.exports = {
  DEFAULT_MAX_INLINE_BYTES,
  MIN_MAX_INLINE_BYTES,
  OVERFLOW_MARKER,
  resolveMaxInlineBytes,
  truncateUtf8,
  truncateUtf8Tail,
  overflowPreview,
  boundRecoverableMutation,
};
