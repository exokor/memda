'use strict';

// Codex declares a command that is still running in the background in its own session log (the rollout JSONL):
//   start: a tool output record naming the unified-exec session id ("Process running with session ID N" in the output
//          header, or a code-mode chunk object with a numeric session_id and no exit_code);
//   end:   an item_completed CommandExecution (or the older exec_command_end) record carrying process_id.
// This module is pure text/byte handling; the session-status runtime applies the ops to the ledger.

const BASELINE_TAIL_BYTES = 4 * 1024 * 1024;
const MAX_READ_BYTES = 8 * 1024 * 1024;

const HEADER_RE = /^Process running with session ID (\d+)$/m;
const DIGITS_RE = /^\d+$/;

function outputTexts(output) {
  if (typeof output === 'string') return [output];
  if (!Array.isArray(output)) return [];
  const texts = [];
  for (const item of output) {
    if (typeof item === 'string') texts.push(item);
    else if (item && typeof item.text === 'string') texts.push(item.text);
  }
  return texts;
}

// The header is the text before the first line that is exactly `Output:`; no such line means no header.
function headerOf(text) {
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l.replace(/\r$/, '') === 'Output:');
  return at < 0 ? '' : lines.slice(0, at).join('\n');
}

function addFromText(text) {
  const t = text.trim();
  if (t.startsWith('{"chunk_id"')) {
    let obj = null;
    try { obj = JSON.parse(t); } catch { /* expected: a truncated chunk object falls through to the header check */ }
    if (obj && typeof obj === 'object') {
      return Number.isInteger(obj.session_id) && obj.exit_code === undefined ? String(obj.session_id) : null;
    }
  }
  const m = HEADER_RE.exec(headerOf(text));
  return m ? m[1] : null;
}

function opsOfRecord(rec) {
  const payload = rec && rec.payload;
  if (!payload || typeof payload !== 'object') return [];
  if (rec.type === 'response_item' && (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output')) {
    const ops = [];
    for (const text of outputTexts(payload.output)) {
      const sessionId = addFromText(text);
      if (sessionId) ops.push({ op: 'add', sessionId });
    }
    return ops;
  }
  if (rec.type === 'event_msg') {
    if (payload.type === 'item_completed' && payload.item && payload.item.type === 'CommandExecution') {
      const id = payload.item.process_id;
      return typeof id === 'string' && DIGITS_RE.test(id) ? [{ op: 'remove', sessionId: id }] : [];
    }
    if (payload.type === 'exec_command_end') {
      const id = payload.process_id;
      const s = typeof id === 'number' && Number.isInteger(id) ? String(id) : id;
      return typeof s === 'string' && DIGITS_RE.test(s) ? [{ op: 'remove', sessionId: s }] : [];
    }
  }
  return [];
}

function scanRolloutText(text) {
  const ops = [];
  if (typeof text !== 'string' || !text) return ops;
  for (const line of text.split('\n')) {
    if (!line) continue;
    if (!(line.includes('session_id') || line.includes('Process running with session ID') || line.includes('CommandExecution') || line.includes('exec_command_end'))) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; /* expected: a non-JSON line is not a record */ }
    for (const op of opsOfRecord(rec)) ops.push(op);
  }
  return ops;
}

// Reads bytes [start, end) through the injected readRange(p, start, endExclusive) -> Promise<Buffer> and returns the complete
// lines in them: `text` ends at the last newline in the range and `consumed` is the byte count through it (0 when the range
// holds no newline). Decoding happens on the byte slice that ends at the newline, so a multi-byte character is never split.
async function readAppended(filePath, start, end, readRange) {
  if (end - start <= 0) return { text: '', consumed: 0 };
  const buf = await readRange(filePath, start, end);
  const last = buf.lastIndexOf(0x0a);
  if (last < 0) return { text: '', consumed: 0 };
  return { text: buf.subarray(0, last + 1).toString('utf8'), consumed: last + 1 };
}

module.exports = { scanRolloutText, readAppended, BASELINE_TAIL_BYTES, MAX_READ_BYTES };
