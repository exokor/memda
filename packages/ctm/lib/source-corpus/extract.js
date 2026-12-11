'use strict';

// Pure block extractor: one transcript
// entry in, its blocks out. It mirrors the field access of the existing parser
// (lib/jsonl-conversation-parser/parts/01-functions.js:162-306 for Claude,
// lib/session-history.js codexStructuredMessageFromEntry/codexMessageFromEntry for Codex) so the two
// agree on small samples, but it never calls the parser and keeps no state.
//
// Block kinds:
//   tool_result  { kind, callId, text, at }        the text a tool returned (a source candidate)
//   tool_call    { kind, callId, name, inputText, at }  a tool invocation the model made
//   model_text   { kind, text, at }                assistant prose the model wrote
//   owner_turn   { kind, text, at }                the owner's own plain prompt. Emitted ONLY
//                                                  when the caller passes `{ ownerTurns: true }` and
//                                                  the ONE origin predicate rates the row the owner's
//                                                  own, so the default extraction is byte-for-byte
//                                                  unchanged.

// The ONE origin predicate (public/js/core/message-origin.js) decides
// whether a user row is the owner's own prompt or a CTM delivery / harness injection stored as a plain
// user row. Owner passages are premises that vouch for claims, so a CTM delivery or a harness-injected
// row must never count as the owner's words. Required exactly as lib/session-prompt-index.js:18 does —
// the module publishes `module.exports` and several lib modules already require it.
const { isOwnerPrompt } = require('../../public/js/core/message-origin');

// Mirrors lib/session-history.js's strip of Codex's exec/custom tool envelope. Two observed shapes,
// each beginning with two recognised header lines; normal output that merely starts with one such line
// is left untouched.
const CODEX_ENVELOPE_HEADER = /^(Chunk ID:\s|Exit code:\s*-?\d|Wall time:\s|Process exited with code\b|Process running with session ID\b|Original token count:\s|Output:\s*$)/;

function unwrapCodexChunkedToolOutput(text) {
  const s = String(text == null ? '' : text);
  const lines = s.split('\n').map((line) => line.replace(/\r$/, ''));
  if (!CODEX_ENVELOPE_HEADER.test(lines[0] || '') || !CODEX_ENVELOPE_HEADER.test(lines[1] || '')) return null;
  const kept = lines.filter((line) => {
    if (/^Chunk ID:\s/.test(line)) return false;
    if (/^Wall time:\s/.test(line)) return false;
    if (/^Original token count:\s/.test(line)) return false;
    if (/^Output:\s*$/.test(line)) return false;
    if (/^Process running with session ID\b/.test(line)) return false;
    if (/^Process exited with code\s*-?\d+\s*$/.test(line)) return false;
    if (/^Exit code:\s*-?\d+\s*$/.test(line)) return false;
    return true;
  });
  return { output: kept.join('\n').replace(/^\n+/, '').replace(/\n+$/, '') };
}

/** Claude content array -> text (mirrors _jsonlContentText: text/input_text blocks, images as placeholders). */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  let imageCount = 0;
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if ((block.type === 'text' || block.type === 'input_text') && block.text) parts.push(block.text);
    else if (block.type === 'image' || block.type === 'input_image' || block.type === 'image_ref') parts.push(`[Image #${++imageCount}]`);
  }
  return parts.join('\n');
}

/** Codex assistant content -> text (mirrors codexAssistantText: output_text first, then any text block). */
function codexAssistantText(content) {
  if (!Array.isArray(content)) return '';
  const outputText = content
    .filter((block) => block && block.type === 'output_text' && block.text)
    .map((block) => block.text)
    .join('\n')
    .trim();
  if (outputText) return outputText;
  return content
    .filter((block) => block && (block.type === 'text' || block.type === 'input_text') && block.text)
    .map((block) => block.text)
    .join('\n')
    .trim();
}

/** Every string reachable in a value, depth-first in key order — the tool-input text a model authored. */
function stringValues(value, out = []) {
  if (typeof value === 'string') { out.push(value); return out; }
  if (Array.isArray(value)) { for (const item of value) stringValues(item, out); return out; }
  if (value && typeof value === 'object') { for (const key of Object.keys(value)) stringValues(value[key], out); return out; }
  return out;
}

function inputTextOf(input) {
  if (typeof input === 'string') {
    const parsed = tryParseJson(input);
    if (parsed === undefined) return input;
    return stringValues(parsed).join('\n');
  }
  return stringValues(input).join('\n');
}

function tryParseJson(text) {
  try { return JSON.parse(text); } catch { return undefined; }
}

function claudeBlocks(entry, options) {
  const at = typeof entry.timestamp === 'string' ? entry.timestamp : '';
  if (entry.type === 'assistant' && entry.message && entry.message.role === 'assistant') {
    const content = entry.message.content;
    if (!Array.isArray(content)) return [];
    const out = [];
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text' && block.text) out.push({ kind: 'model_text', text: block.text, at });
      else if (block.type === 'tool_use') out.push({ kind: 'tool_call', callId: block.id, name: block.name, inputText: inputTextOf(block.input), at });
    }
    return out;
  }
  if (entry.type === 'user' && entry.message && entry.message.role === 'user') {
    const content = entry.message.content;
    const resultBlocks = Array.isArray(content)
      ? content.filter((block) => block && typeof block === 'object' && block.type === 'tool_result')
      : [];
    if (resultBlocks.length === 0) {
      // A plain user text entry is the owner's own prompt — but ONLY the owner's. The ONE origin
      // predicate rejects a CTM delivery / peer note stored as a plain user row, and a
      // harness-injected meta row (`entry.isMeta`) is never the owner's words. Emitted only when the
      // caller asks, and never when the entry carries a tool_result (that is pasted tool output,
      // `resultBlocks.length > 0` above).
      if (!options || !options.ownerTurns) return [];
      if (entry.isMeta === true) return [];
      const text = contentText(content);
      return text && isOwnerPrompt({ role: 'user', text }) ? [{ kind: 'owner_turn', text, at }] : [];
    }
    const tur = resultBlocks.length === 1 && entry.toolUseResult && typeof entry.toolUseResult === 'object' ? entry.toolUseResult : null;
    return resultBlocks.map((block) => {
      const blockText = typeof block.content === 'string' ? block.content : contentText(block.content);
      return {
        kind: 'tool_result',
        callId: block.tool_use_id,
        text: blockText || (tur && typeof tur.stdout === 'string' ? tur.stdout : ''),
        at,
      };
    });
  }
  return [];
}

function codexBlocks(entry, options) {
  if (!entry || entry.type !== 'response_item' || !entry.payload || typeof entry.payload !== 'object') return [];
  const p = entry.payload;
  const at = typeof entry.timestamp === 'string' ? entry.timestamp : '';
  if (p.type === 'message' && p.role === 'assistant') {
    const text = codexAssistantText(p.content);
    return text ? [{ kind: 'model_text', text, at }] : [];
  }
  if (p.type === 'message' && p.role === 'user') {
    // A Codex plain user message is the owner's own prompt only when the ONE origin predicate
    // agrees; emitted only when the caller asks.
    if (!options || !options.ownerTurns) return [];
    const text = contentText(p.content);
    return text && isOwnerPrompt({ role: 'user', text }) ? [{ kind: 'owner_turn', text, at }] : [];
  }
  if (p.type === 'function_call') {
    return [{ kind: 'tool_call', callId: p.call_id, name: String(p.name || '').trim() || 'tool', inputText: inputTextOf(p.arguments), at }];
  }
  if (p.type === 'custom_tool_call') {
    return [{ kind: 'tool_call', callId: p.call_id, name: String(p.name || '').trim() || 'tool', inputText: inputTextOf(p.input), at }];
  }
  if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
    let outputText = typeof p.output === 'string' ? p.output : (p.output != null ? JSON.stringify(p.output) : '');
    if (outputText.startsWith('{')) {
      const parsed = tryParseJson(outputText);
      if (parsed && typeof parsed === 'object' && typeof parsed.output === 'string') outputText = parsed.output;
    } else {
      const unwrapped = unwrapCodexChunkedToolOutput(outputText);
      if (unwrapped) outputText = unwrapped.output;
    }
    return [{ kind: 'tool_result', callId: p.call_id, text: outputText, at }];
  }
  return [];
}

/** One transcript entry -> its blocks. Claude and Codex shapes. Pure; unknown shapes yield [].
 *  `options.ownerTurns` additionally yields `owner_turn` blocks for plain user prompts. */
function extractBlocks(entry, provider, options) {
  if (!entry || typeof entry !== 'object') return [];
  return provider === 'codex' ? codexBlocks(entry, options) : claudeBlocks(entry, options);
}

module.exports = { extractBlocks, contentText, codexAssistantText, inputTextOf, unwrapCodexChunkedToolOutput };
