'use strict';
// The one decoder that turns
// a Claude Code PostToolUse `tool_response` into the TEXT THE TOOL PRINTED.
//
// Why this exists. Claude Code hands a PostToolUse hook a `tool_response` whose shape depends on the
// tool: a string, an array of content blocks, or — for Bash — a structured object
// `{stdout, stderr, interrupted, isImage, …}`. The landing rewake watcher used to run that object
// through `JSON.stringify` and then apply job-id regexes to the result; RFC 8259 escapes every
// line feed to the two characters `\n` and every quotation mark to `\"` inside a JSON string, so
// `\bjob (01…)\b` found no word boundary after the letter `n` and `"jobId"\s*:\s*"…"` never saw an
// unescaped quote. Three regexes broke three ways and a Bash submit could arm no watcher.
//
// The fix is to decode, never re-serialize: collect the string leaves in a deterministic order and
// join them with real newlines. Pure and dependency-free, never throws, bounded in depth and size.

const MAX_TEXT_CHARS = 262144;
const MAX_DEPTH = 6;
// The keys that carry a tool's human-readable output, in the order the hook objects use them:
// Bash puts the receipt in stdout and the shell note in stderr; MCP content blocks use `content`.
const PRIORITY_KEYS = Object.freeze(['stdout', 'stderr', 'content', 'text']);

function addPart(value, out) {
  if (value) out.push(value);
}

// A content block inside an array response: its own text, or `block.text`, or `block.content`.
function collectBlock(block, depth, seen, out) {
  if (typeof block === 'string') {
    addPart(block, out);
    return;
  }
  if (block === null || typeof block !== 'object') return;
  if (depth >= MAX_DEPTH) return;
  if (Array.isArray(block)) {
    collectValue(block, depth, seen, out);
    return;
  }
  if (seen.has(block)) return;
  seen.add(block);
  if (typeof block.text === 'string') {
    addPart(block.text, out);
    return;
  }
  if (Object.prototype.hasOwnProperty.call(block, 'content')) collectValue(block.content, depth + 1, seen, out);
}

// A structured tool response: the priority keys first (stdout, stderr, content, text), then every
// other own key, in Object.keys order, that holds a string or a nested structure.
function collectObject(object, depth, seen, out) {
  const keys = Object.keys(object);
  const handled = new Set();
  for (const key of PRIORITY_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(object, key)) continue;
    handled.add(key);
    collectValue(object[key], depth + 1, seen, out);
  }
  for (const key of keys) {
    if (handled.has(key)) continue;
    const value = object[key];
    if (typeof value === 'string' || (value !== null && typeof value === 'object')) {
      collectValue(value, depth + 1, seen, out);
    }
  }
}

// The single entry point for every shape. Depth and a seen-set bound recursion (a cyclic or very
// deeply nested response contributes what it can reach and then stops).
function collectValue(value, depth, seen, out) {
  if (typeof value === 'string') {
    addPart(value, out);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  if (depth >= MAX_DEPTH) return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const block of value) collectBlock(block, depth + 1, seen, out);
    return;
  }
  collectObject(value, depth + 1, seen, out);
}

/**
 * The text a tool printed, from Claude Code's PostToolUse `tool_response` (a string, a content-block
 * array, or a structured object such as Bash's `{stdout, stderr, interrupted, isImage}`). Never
 * throws; null, undefined, numbers and booleans yield `''`. Non-empty parts are joined with a real
 * newline; the result is truncated to MAX_TEXT_CHARS.
 */
function toolResponseText(value) {
  const out = [];
  collectValue(value, 0, new WeakSet(), out);
  const text = out.join('\n');
  return text.length > MAX_TEXT_CHARS ? text.slice(0, MAX_TEXT_CHARS) : text;
}

module.exports = { toolResponseText, MAX_TEXT_CHARS, MAX_DEPTH };
