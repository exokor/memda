(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.StreamGuards = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  // A single very large Memda tool-result record streamed into a live turn killed every
  // subscribed browser tab within seconds. The render path a live part reaches (marked.parse +
  // DOMPurify.sanitize + recursive markdown cleanup for narration/reasoning, or a
  // JSON.parse/JSON.stringify pretty-print for tool output) re-runs on the WHOLE
  // accumulated string on every incoming delta — an O(n^2) cost as the string
  // grows across many deltas. clampStreamPart bounds what a single streamed part can
  // push through that path. The full text is never discarded — callers are expected
  // to keep the original around for an explicit, user-initiated "show full" expand
  // (kill switch: window.CTM_STREAM_PART_CLAMP, default ON — mirrors
  // window.CTM_PAINT_HEAL_ESCALATION's `!== false` style).

  const DEFAULT_MAX_RENDER_BYTES = 65536; // 64KB — comfortably above real prose/prompts/user input.

  function byteLength(text) {
    const str = text == null ? '' : String(text);
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str).length;
    // Fallback for runtimes with no TextEncoder (older Node in tests): an
    // escape()-based approximation of UTF-8 byte length.
    try { return unescape(encodeURIComponent(str)).length; } catch { return str.length; }
  }

  function formatBytes(bytes) {
    const n = Math.max(0, Number(bytes) || 0);
    if (n < 1024) return n + ' B';
    return (n / 1024).toFixed(1) + ' KB';
  }

  // Finds the largest index <= maxBytes that does not split a multi-byte UTF-8
  // sequence — i.e. every byte in bytes[0, end) forms complete codepoints. This
  // is what keeps the cut UTF-8/surrogate-pair safe: a naive `str.slice(0, n)`
  // on code units can split an astral character's surrogate pair and corrupt
  // the render; cutting whole UTF-8 sequences from the encoded bytes cannot.
  function _truncateUtf8Boundary(bytes, maxBytes) {
    let end = Math.max(0, Math.min(bytes.length, maxBytes));
    // A UTF-8 continuation byte matches 10xxxxxx (0x80-0xBF). Back off until
    // `end` lands on a lead byte (ASCII or a multi-byte sequence start).
    while (end > 0 && (bytes[end] & 0xC0) === 0x80) end -= 1;
    return end;
  }

  // clampStreamPart(text, { maxRenderBytes }) -> { text, clamped, originalBytes }
  // Over-cap content is truncated at a UTF-8-safe boundary with a trailing marker
  // line; originalBytes always reports the true UTF-8 byte length of the input so
  // callers can size a "Show full output (N KB)" affordance. Never throws.
  function clampStreamPart(text, options) {
    const opts = options || {};
    const maxRenderBytes = Math.max(1024, Math.floor(Number(opts.maxRenderBytes) || DEFAULT_MAX_RENDER_BYTES));
    const raw = text == null ? '' : String(text);
    if (typeof TextEncoder === 'undefined' || typeof TextDecoder === 'undefined') {
      // No encoder/decoder available — fail open rather than risk a bad cut.
      return { text: raw, clamped: false, originalBytes: raw.length };
    }
    const bytes = new TextEncoder().encode(raw);
    const originalBytes = bytes.length;
    if (originalBytes <= maxRenderBytes) return { text: raw, clamped: false, originalBytes };
    const end = _truncateUtf8Boundary(bytes, maxRenderBytes);
    const shown = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, end));
    const marker = '\n\n…[clamped: showing ' + formatBytes(end) + ' of ' + formatBytes(originalBytes)
      + ' — click "Show full output" to expand]';
    return { text: shown + marker, clamped: true, originalBytes };
  }

  return { clampStreamPart, byteLength, formatBytes };
});
