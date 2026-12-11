'use strict';

// Codex tool transport occasionally serializes its typed content blocks into a
// string.  Recognize only this narrow shape; arbitrary JSON remains output.
const MAX_TYPED_TRANSPORT_CHARS = 128 * 1024;
const MAX_TYPED_TRANSPORT_DEPTH = 8;

function hasOnlyKeys(value, keys) {
  return Object.keys(value).every(key => keys.has(key));
}
function integer(value) { return Number.isFinite(value) && Number.isInteger(value); }
function bridge(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const running = integer(value.session_id) && value.session_id > 0;
  const exit = value.exit_code;
  const exitValid = integer(exit) || (running && (exit == null));
  return typeof value.chunk_id === 'string' && Number.isFinite(value.wall_time_seconds)
    && typeof value.output === 'string' && exitValid
    && (!Object.hasOwn(value, 'original_token_count') || (integer(value.original_token_count) && value.original_token_count >= 0))
    && (!Object.hasOwn(value, 'session_id') || running)
    && hasOnlyKeys(value, new Set(['chunk_id', 'wall_time_seconds', 'exit_code', 'output', 'original_token_count', 'session_id']));
}

function unwrap(value, depth) {
  if (depth > MAX_TYPED_TRANSPORT_DEPTH) {
    const error = new Error('typed tool transport nesting exceeds limit');
    error.code = 'CTM_CODEX_TYPED_TRANSPORT_DEPTH_LIMIT'; error.retryable = true; throw error;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || (trimmed[0] !== '[' && trimmed[0] !== '{') || trimmed.length > MAX_TYPED_TRANSPORT_CHARS) return null;
  let parsed;
  try { parsed = JSON.parse(trimmed); } catch { return null; }
  if (Array.isArray(parsed)) {
    if (!parsed.length || !parsed.every(block => block && typeof block === 'object'
      && block.type === 'input_text' && typeof block.text === 'string'
      && hasOnlyKeys(block, new Set(['type', 'text'])))) return null;
    const nested = parsed.map(block => unwrap(block.text, depth + 1));
    const text = nested.map((item, index) => item ? item.text : parsed[index].text).join('\n');
    return { text };
  }
  // This is the exact result envelope emitted by the local tool bridge. Its
  // allowed scalar metadata is intentionally ignored in favor of `output`.
  if (bridge(parsed)) {
    return { text: parsed.output };
  }
  return null;
}

function normalizeVisibleToolOutput(value) {
  const output = typeof value === 'string' ? value : '';
  const unwrapped = unwrap(output, 0);
  // A bridge's output is literal user-visible content, including any text that
  // happens to resemble transport headers.
  const text = unwrapped ? unwrapped.text : output;
  return { text, changed: text !== output };
}

module.exports = { MAX_TYPED_TRANSPORT_CHARS, normalizeVisibleToolOutput };
