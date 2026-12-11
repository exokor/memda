'use strict';

// The conversation TAIL — the last few user/assistant text turns — so the planner can read a
// follow-up such as "fix this properly". The tail is read BACKWARDS in fixed chunks, stopping as soon
// as MEMORY_CONTEXT_TURNS text turns are found (or the file start, or the MEMORY_CONTEXT_TAIL_MAX_BYTES
// bound): a fixed 64 KiB window missed the turns on most real transcripts, while
// 2 MiB missed none.
//
// This module holds ONLY PURE
// code — the constants, the per-line turn helpers and `contextTailFromText`, a fold over an in-memory
// WINDOW of transcript text. It requires NOTHING and touches NO `fs`: it is reached from CTM's HTTP
// route, and main-thread-lint (rightly) refuses a synchronous read there. The two callers are:
//   * bin/claude-hook.js — a SHORT-LIVED process off CTM's event loop — keeps the SYNC chunked file
//     walker `memoryContextTail(path, { fs })` and uses `memoryTurnText` + the constants from here, so
//     its output is byte-identical to before the split.
//   * lib/memory-injection-turn.js — CTM's REQUEST path — reads the bytes before the prompt line with
//     its own ASYNC `readRange` and folds them with `contextTailFromText` (no sync read on the thread).

const MEMORY_CONTEXT_CHUNK_BYTES = 65536;       // one readSync chunk
const MEMORY_CONTEXT_TAIL_MAX_BYTES = 2097152;  // 2 MiB: the measured 0%-miss bound
const MEMORY_CONTEXT_TURNS = 3;                 // user/assistant text turns kept (the measured setting)
const MEMORY_CONTEXT_MAX_CHARS = 4000;          // total, newest kept on overflow (the measured setting)

// The label of a kept entry: only the two conversational roles the planner reasons over.
function memoryTurnRole(entry) {
  if (entry.type === 'user' || entry.type === 'assistant') return entry.type;
  const role = entry.message && entry.message.role;
  return role === 'user' || role === 'assistant' ? role : '';
}

// A cheap pre-JSON.parse filter. The big transcript lines are tool_result / tool_use payloads, which
// carry no text turn; a line can only carry one if it names a `text` block, or is a user turn that is
// not a tool result (a plain string-content prompt). A role-only line falls back to `message.role`.
function memoryLineMayCarryText(line) {
  if (line.includes('"type":"text"')) return true;
  if (line.includes('"type":"tool_result"')) return false;
  if (line.includes('"type":"user"') || line.includes('"type":"assistant"')) return true;
  return line.includes('"role":"user"') || line.includes('"role":"assistant"');
}

// "USER: <text>" for one transcript line, or '' when the line is not a user/assistant turn that
// carries TEXT. A tool_use / tool_result block has no `type: 'text'` block, so it is excluded (and,
// for the common case, filtered out BEFORE the expensive parse); a non-JSON, truncated or binary line
// is skipped, never thrown on.
function memoryTurnText(line) {
  if (!line || !memoryLineMayCarryText(line)) return '';
  let entry;
  try { entry = JSON.parse(line); } catch { return ''; /* expected: a truncated/garbage line is skipped */ }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return '';
  const role = memoryTurnRole(entry);
  if (!role) return '';
  const content = entry.message && entry.message.content;
  let text = '';
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .filter((block) => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n');
  }
  if (!text.trim()) return '';
  return `${role === 'user' ? 'USER' : 'ASSISTANT'}: ${text}`;
}

/**
 * The conversation tail for a WINDOW of transcript text that ENDS just before the prompt line — the
 * PURE, file-free equivalent of running the hook's walker (bin/claude-hook.js#memoryContextTail) over a
 * file whose last MEMORY_CONTEXT_TAIL_MAX_BYTES bytes are exactly `text`.
 *
 * The window's lines are walked NEWEST-first and up to `turns` USER/ASSISTANT TEXT turns are collected,
 * then joined newest-last and capped at `maxChars` (NEWEST kept) — the same rules the hook's walker
 * applies, so the two never drift.
 *
 * `cutAtStart` (default false): the caller cut `text` at `windowStart = promptOffset - TAIL_MAX_BYTES`
 * with `windowStart > 0`, so its FIRST line is a PARTIAL record whose head is in the bytes before the
 * window — it is dropped, exactly as the chunked walker drops the leading partial line of a chunk that
 * does not begin at byte 0. Pass `false` when the window begins at byte 0 (the first line is whole).
 *
 * Returns the tail, or `''` when the window carries no user/assistant text turn. The file-level failure
 * cases (a missing/unreadable transcript) belong to the walker, which answers `undefined`; this pure
 * fold has no such state. Never throws.
 *
 * @param {string} text
 * @param {{turns?: number, maxChars?: number, cutAtStart?: boolean}} [opts]
 * @returns {string}
 */
function contextTailFromText(text, { turns = MEMORY_CONTEXT_TURNS, maxChars = MEMORY_CONTEXT_MAX_CHARS, cutAtStart = false } = {}) {
  if (typeof text !== 'string' || !text) return '';
  const limit = Number.isFinite(turns) && turns > 0 ? Math.floor(turns) : MEMORY_CONTEXT_TURNS;
  const cap = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : MEMORY_CONTEXT_MAX_CHARS;
  const lines = text.split('\n');
  const first = cutAtStart && lines.length > 1 ? 1 : 0; // drop the partial leading line of a mid-file cut
  const kept = [];
  for (let i = lines.length - 1; i >= first && kept.length < limit; i -= 1) {
    const turn = memoryTurnText(lines[i]);
    if (turn) kept.push(turn);
  }
  if (!kept.length) return '';
  let joined = kept.reverse().join('\n');
  if (joined.length > cap) joined = joined.slice(joined.length - cap);
  return joined || '';
}

module.exports = {
  memoryTurnText,
  memoryTurnRole,
  memoryLineMayCarryText,
  contextTailFromText,
  MEMORY_CONTEXT_CHUNK_BYTES,
  MEMORY_CONTEXT_TAIL_MAX_BYTES,
  MEMORY_CONTEXT_TURNS,
  MEMORY_CONTEXT_MAX_CHARS,
};
