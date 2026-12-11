'use strict';

// The VOLATILE, bounded, token-redacted presentation buffer
// for ONE open GitHub login flow.
//
// Contract:
//   * Per open flow, never persisted, never reconstructed from durable flow metadata.
//   * Bounded FIRST 16 KiB of TOTAL RAW bytes across BOTH output streams — not a rolling tail, so
//     the earliest instruction text (the one the human must read) is what survives a chatty child.
//     The cap is on the RAW bytes RECEIVED (the approved product limit), never on a private slack
//     window: nothing past the first 16 KiB is ever captured, so nothing past it can be published.
//   * Redacted BEFORE every publication. The redactor accounts for a chunk that splits a token
//     PREFIX (`ghp_`, ...) or a token BODY across two reads: an unclassified tail is withheld from
//     publication until it is provably not (the start of) a secret. No first-chunk partial secret.
//   * Plain text only. The ONLY link literal this module will ever surface is
//     `https://github.com/login/device`; nothing here parses HTML or turns text into links.
//   * `close(flowId)` DROPS the buffer, so after the flow is terminal the route reports
//     `presentation_unavailable` rather than rebuilding prompt text from anything persisted.
//
// No module-import I/O, no clock, no logging, no child process.

// The approved product cap: the FIRST 16 KiB of raw bytes received across BOTH output streams.
// It bounds BOTH what is captured and what is published — there is deliberately no larger private
// accumulation window, because any slack would let a caller read bytes the product said it would not.
const MAX_PRESENTATION_BYTES = 16 * 1024;
const RAW_CAP_BYTES = MAX_PRESENTATION_BYTES;
const REDACTED = '[redacted]';

// The token prefixes. Ordered longest-first so the alternation prefers `github_pat_`.
const TOKEN_PREFIXES = Object.freeze(['github_pat_', 'ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_']);
const TOKEN_PREFIX_RE = new RegExp(TOKEN_PREFIXES.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
const MAX_PREFIX_LEN = TOKEN_PREFIXES.reduce((max, p) => Math.max(max, p.length), 0);

// The one link literal a login prompt may carry.
const DEVICE_LOGIN_URL = 'https://github.com/login/device';

/** True when `suffix` is a non-empty proper prefix of a token prefix (a possibly-split secret). */
function isPartialTokenPrefix(suffix) {
  if (!suffix) return false;
  return TOKEN_PREFIXES.some((prefix) => prefix.length > suffix.length && prefix.startsWith(suffix));
}

/**
 * Redact token-like runs from `text`.
 *
 * @param {string} text
 * @param {boolean} streaming true while the child is still writing — a token run that reaches the
 *   very end of the received text, or a trailing partial prefix, is WITHHELD (returned in
 *   `withheldFrom`) instead of published, because more of the secret may still be in flight.
 * @returns {{text: string, withheldFrom: (number|null)}} `text` is the publishable prefix.
 */
function redactGithubPresentation(text, streaming) {
  const source = typeof text === 'string' ? text : '';
  let published = '';
  let cursor = 0;
  let withheldFrom = null;
  TOKEN_PREFIX_RE.lastIndex = 0;
  let match;
  while ((match = TOKEN_PREFIX_RE.exec(source)) !== null) {
    const prefixStart = match.index;
    const bodyStart = prefixStart + match[0].length;
    const bodyMatch = /^[A-Za-z0-9_]*/.exec(source.slice(bodyStart));
    const bodyEnd = bodyStart + (bodyMatch ? bodyMatch[0].length : 0);
    if (streaming && bodyEnd === source.length) {
      // The secret may still be streaming: publish everything BEFORE it (the human's instructions
      // and the device URL must stay viewable after every chunk) and withhold from the prefix on.
      published += source.slice(cursor, prefixStart);
      withheldFrom = prefixStart;
      break;
    }
    published += source.slice(cursor, prefixStart) + REDACTED;
    cursor = bodyEnd;
    TOKEN_PREFIX_RE.lastIndex = bodyEnd;
  }

  if (withheldFrom === null) {
    published += source.slice(cursor);
    if (streaming) {
      // A chunk may end inside a token PREFIX (`gh`, `github_pa`, ...). Hold back just those bytes.
      const tailLimit = Math.min(MAX_PREFIX_LEN - 1, published.length);
      for (let length = tailLimit; length >= 1; length -= 1) {
        const suffix = published.slice(published.length - length);
        if (isPartialTokenPrefix(suffix)) {
          published = published.slice(0, published.length - length);
          break;
        }
      }
    }
  }
  return { text: published, withheldFrom };
}

/** Truncate to at most `maxBytes` UTF-8 bytes without splitting a multi-byte character. */
function truncateUtf8(value, maxBytes) {
  const text = typeof value === 'string' ? value : '';
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return text;
  let end = maxBytes;
  // 0b10xxxxxx is a UTF-8 continuation byte: never start the slice inside one.
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;
  return buffer.subarray(0, end).toString('utf8');
}

/**
 * Decode a byte buffer for DISPLAY, excluding a trailing INCOMPLETE UTF-8 sequence.
 *
 * A `0xE2 0x82` tail (the first two bytes of `€`, split across two stream chunks) decodes as a
 * replacement character, which is not what the child wrote. The bytes stay in the buffer, so the
 * NEXT chunk completes the character and it displays correctly; only an unconsummated tail is
 * hidden, and only from the display — never from the received-byte budget.
 */
function decodeCompleteUtf8(buffer) {
  if (buffer.length === 0) return '';
  let index = buffer.length - 1;
  let continuations = 0;
  while (index >= 0 && continuations < 3 && (buffer[index] & 0xc0) === 0x80) {
    index -= 1;
    continuations += 1;
  }
  if (index < 0) return buffer.toString('utf8');
  const lead = buffer[index];
  const expected = (lead & 0x80) === 0 ? 1
    : (lead & 0xe0) === 0xc0 ? 2
      : (lead & 0xf0) === 0xe0 ? 3
        : (lead & 0xf8) === 0xf0 ? 4
          : 1;
  const actual = buffer.length - index;
  return actual >= expected ? buffer.toString('utf8') : buffer.subarray(0, index).toString('utf8');
}

/**
 * Build the redactor + bounded buffer used by one login flow.
 *
 * The buffer holds the FIRST `rawCapBytes` of RECEIVED bytes, in RAW BYTES across BOTH streams, and
 * the budget is consumed by what was received — never given back by a display-side trim. A chunk
 * that arrives after the cap is dropped even if an earlier chunk ended mid-codepoint, so nothing
 * received past the first 16 KiB can ever become publishable. Input is a string or a Buffer; the
 * accumulated bytes are bounded by the cap and never copied unboundedly (subarray views only).
 *
 * @param {{maxBytes?: number, rawCapBytes?: number}} [options]
 * @returns {{publish: (raw: (string|Buffer|Uint8Array), opts?: {streaming?: boolean})
 *            => {text: string, links: string[], truncated: boolean}}}
 */
function createGithubPresentationRedactor({ maxBytes = MAX_PRESENTATION_BYTES, rawCapBytes = RAW_CAP_BYTES } = {}) {
  const kept = [];
  let keptBytes = 0;
  let sealed = false;

  function capture(input) {
    if (input == null) return;
    let chunk;
    if (typeof input === 'string') {
      if (input === '') return;
      chunk = Buffer.from(input, 'utf8');
    } else if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
      if (input.length === 0) return;
      chunk = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    } else {
      return; // only a string or raw bytes are presentation input
    }
    if (sealed) return; // RECEIVED after the cap: never buffered, never publishable
    const remaining = rawCapBytes - keptBytes;
    if (chunk.length <= remaining) {
      // A bounded COPY (at most the 16 KiB cap, once per flow): the caller's buffer may be reused.
      kept.push(Buffer.from(chunk));
      keptBytes += chunk.length;
      return;
    }
    // The chunk crosses the cap: keep the byte slice that fits (a VIEW, no copy) and seal. The
    // trailing partial codepoint stays in the buffer on purpose, so the display decoder hides it
    // until — and only until — the next chunk completes it.
    sealed = true;
    if (remaining > 0) {
      kept.push(Buffer.from(chunk.subarray(0, remaining)));
      keptBytes += remaining;
    }
  }

  function publish(input, { streaming = true } = {}) {
    capture(input);
    const raw = keptBytes === 0 ? '' : decodeCompleteUtf8(Buffer.concat(kept, keptBytes));
    const { text } = redactGithubPresentation(raw, streaming);
    const bounded = truncateUtf8(text, maxBytes);
    return {
      text: bounded,
      links: bounded.includes(DEVICE_LOGIN_URL) ? [DEVICE_LOGIN_URL] : [],
      truncated: bounded.length !== text.length || sealed,
    };
  }

  return { publish };
}

/**
 * The volatile per-open-flow store. `open` seeds a buffer, `append` feeds one stream chunk,
 * `read` publishes the CURRENT bounded view, and `close` DROPS it (terminal flows keep no
 * presentation at all, so nothing can be reconstructed from durable state).
 */
function createGithubPresentationStore({ clock = () => Date.now() } = {}) {
  const buffers = new Map();

  function open(flowId) {
    if (typeof flowId !== 'string' || flowId === '') return null;
    const redactor = createGithubPresentationRedactor();
    buffers.set(flowId, redactor);
    return redactor;
  }

  function has(flowId) {
    return buffers.has(flowId);
  }

  function append(flowId, chunk) {
    const redactor = buffers.get(flowId);
    if (!redactor) return null;
    return redactor.publish(chunk, { streaming: true });
  }

  function read(flowId) {
    const redactor = buffers.get(flowId);
    if (!redactor) return null;
    return { ...redactor.publish('', { streaming: true }), readAt: clock() };
  }

  function close(flowId) {
    return buffers.delete(flowId);
  }

  function size() {
    return buffers.size;
  }

  return { open, append, read, close, has, size };
}

module.exports = {
  createGithubPresentationStore,
  createGithubPresentationRedactor,
  redactGithubPresentation,
  truncateUtf8,
  decodeCompleteUtf8,
  isPartialTokenPrefix,
  MAX_PRESENTATION_BYTES,
  RAW_CAP_BYTES,
  DEVICE_LOGIN_URL,
  TOKEN_PREFIXES,
  REDACTED,
};
