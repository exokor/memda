'use strict';

// The transcript JOIN behind
// `GET /api/agent-memory/injections/:receipt_id/turn`.
//
// The injection ledger (lib/storage/memory-injections-store.js) deliberately stores NO text — only ids,
// counts, closed codes and times. To judge whether a delivered notice helped, Memda needs the TEXT of the
// turn the receipt names: the prompt the ledger row was recorded for, the agent's reply, and the next
// prompt of that turn. This module reads exactly those three strings out of the provider transcript,
// bounded, and nothing else — plus
// `context_tail`, the current-session tail the live hook would have sent the planner, read over the bytes
// BEFORE the prompt line. Because this reader runs on CTM's HTTP thread, that read is ASYNC: the window
// `[promptOffset - 2 MiB, promptOffset)` is fetched with the reader's own async `readRange` and folded by
// the PURE lib/memory-context-tail.js#contextTailFromText (no sync read on the request thread, and no
// second parser — the hook's walker and this fold share the same line helpers and rules).
//
// VERIFIED TRANSCRIPT FACTS (from a probe of real Claude Code transcripts):
//   * ONLY the user prompt entry and its tool_result user entries carry `"promptId"`; assistant entries do
//     NOT. The hook's `prompt_id`/turn key equals that `promptId`.
//   * prompt_text = the text of the FIRST `type:"user"` entry whose `promptId` equals the requested id and
//     whose content is the prompt itself (never a tool_result).
//   * the turn ENDS at the next `type:"user"` entry whose `promptId` DIFFERS and is not a tool_result of
//     this turn; reply_text = the text blocks of the LAST `type:"assistant"` entry before that boundary.
//   * next_prompt_text = the text of that next differing-promptId user prompt entry ('' when the turn is
//     the last one in the file).
//
// READING. The file is read through lib/transcript-source.js — CTM's ONE sanctioned transcript reader (so a
// plain file, an archived frame member, a trashed original and a Codex `.zst` sibling all resolve
// identically, and this file holds no `fs` call of its own). A transcript no larger than the read cap is
// streamed from byte 0 with `createTranscriptReadStream`, line by line, stopped at the boundary.
//
// A transcript LARGER than the read cap (MAX_TRANSCRIPT_BYTES, 64 MiB) is no longer read from byte
// 0. `statTranscript` gives its logical size; the turn's first entry is then located by searching BACKWARD
// from EOF for the byte needle `"promptId":"<id>"` in SEARCH_CHUNK_BYTES pieces (`readTranscriptRange`
// serves each piece, so an archived source reads identically). Chunks are overlapped by the needle length
// minus one so a needle straddling a boundary is still seen, and the scan continues past a hit until the
// previous turn's DIFFERENT `"promptId"` is reached or BOF — so the offset kept is the turn's EARLIEST
// occurrence, the prompt entry itself, never a later tool_result carrying the same id. The fold then streams
// from that entry's line start with the same read cap measured from there. The search is bounded by
// MAX_SEARCH_BYTES: a needle a file larger than that budget never yields is `turn_beyond_scan`, DISTINCT
// from the `turn_not_found` of a file fully searched without it. Malformed lines are skipped, never fatal,
// and no buffer larger than one search chunk, one bounded line window or the fold's own high-water mark is
// ever held.
//
// The module is PURE in the sense the route needs: it opens no database, reads no env, and touches nothing
// besides the transcript it was handed. It returns a discriminated result, never throws.

const { StringDecoder } = require('node:string_decoder');
const { createTranscriptReadStream, statTranscript, readTranscriptRange } = require('./transcript-source');
// The current-session CONTEXT
// TAIL the turn answer carries is built from the PURE fold + line helpers in the LEAF module
// ./memory-context-tail — the SAME helpers the live hook's walker (bin/claude-hook.js#memoryContextTail)
// uses, so the reader and the hook can never drift. The leaf is pure and require-free: importing the
// hook instead would both pull its whole dependency graph into every test that reaches the reader
// (test-reach-lint hubFilesOver25Pct) and put a sync read on CTM's request thread (main-thread-lint).
const { contextTailFromText, MEMORY_CONTEXT_TAIL_MAX_BYTES } = require('./memory-context-tail');

// The three text bounds the route contract fixes: a longer string is CUT and flagged, never
// refused and never silently dropped.
const DEFAULT_BOUNDS = Object.freeze({ prompt: 4000, reply: 6000, next_prompt: 4000 });
// The read cap (64 MiB). A fold that has not reached the next turn's boundary inside this budget is
// reported as turn_not_found: the reader never buffers or scans an unbounded file.
const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;
// Per-line carry bound. A single JSONL record is normally far smaller; a line larger than this is skipped
// outright rather than buffered (a malformed/hostile record must not grow this reader's memory).
const MAX_LINE_CHARS = 4 * 1024 * 1024;
// The backward-search step: the window size used to walk from EOF toward BOF looking for the
// turn's `"promptId":"<id>"` byte needle. Never JSON-parsed, and never larger than MAX_SEARCH_BYTES.
const SEARCH_CHUNK_BYTES = 4 * 1024 * 1024;
// The whole backward-search budget (512 MiB). WHY 512 MiB: the long-lived Claude transcripts this
// exists for can run to hundreds of MiB, so this covers the largest with room to grow while keeping the search's
// total I/O bounded. It is >= MAX_TRANSCRIPT_BYTES, so a file the fast path would read whole can never be
// refused by the search budget; and a needle a >512 MiB file never yields is reported as `turn_beyond_scan`
// rather than mislabelled `turn_not_found`.
const MAX_SEARCH_BYTES = 512 * 1024 * 1024;
// The fold's stream high-water mark. Chunking the fold bounds the memory it transiently holds; with the
// production cap this keeps today's 1 MiB chunking, and a smaller injected cap is still walked chunk by
// chunk instead of being jumped over by one over-cap read.
const STREAM_HIGH_WATER_MARK = 1 << 20;
// The byte needle every matching entry carries (`entry.promptId` is a top-level string; assistant entries
// carry none). PROMPT_ID_PREFIX also detects the PREVIOUS turn's prompt while scanning backward.
const PROMPT_ID_PREFIX = '"promptId":"';
// The client → reader registry (`TURN_READERS`, and the `READABLE_CLIENTS` derived from it)
// lives in lib/memory-injection-turn-codex.js, NOT here: the Codex reader requires THIS module's search
// helper, so a registry here that named the Codex reader would be a require cycle. The route imports it
// from there; the turn route joins a row by the row's CLIENT, never by the transcript path.
const QUOTE = 0x22;
const NEWLINE = 0x0a;

/** A non-empty string, or ''. */
function str(value) {
  return typeof value === 'string' ? value : '';
}

/**
 * The text blocks of one transcript entry, joined by newlines.
 *
 * `message.content` is a string for a plain prompt and an array of blocks for everything else; only
 * `type:'text'` blocks carry displayable text (a `tool_use`/`tool_result`/`thinking` block is not the
 * turn's prose). A missing/unknown shape reads as '' — never as `String(undefined)`.
 */
function entryText(entry) {
  const content = entry && entry.message ? entry.message.content : undefined;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
}

/** True when the entry is a tool_result carrier rather than a user prompt. */
function isToolResultEntry(entry) {
  const content = entry && entry.message ? entry.message.content : undefined;
  if (Array.isArray(content)) {
    return content.some((block) => block && typeof block === 'object' && block.type === 'tool_result');
  }
  return false;
}

/** The provider turn key an entry names, or ''. Only user entries carry one. */
function entryPromptId(entry) {
  return typeof entry.promptId === 'string' ? entry.promptId : '';
}

/** Cut `text` to `max` chars, recording the cut in `truncated`. */
function boundText(text, max, flagKey, truncated) {
  if (typeof text !== 'string') return '';
  if (text.length <= max) return text;
  truncated[flagKey] = true;
  return text.slice(0, max);
}

/** The mutable scan state threaded through one line at a time. */
function newScanState(promptId) {
  return {
    promptId,
    phase: 'search', // 'search' -> 'turn' -> 'done'
    promptText: '',
    replyText: '',
    nextPromptText: '',
  };
}

/**
 * Fold ONE transcript line into the scan state. Malformed JSON, an empty line and a non-object record are
 * skipped (never fatal); the shapes below are the only ones that can move the state machine.
 */
function scanLine(line, state) {
  const text = line.trim();
  if (!text) return;
  let entry = null;
  try {
    entry = JSON.parse(text);
  } catch {
    // expected: a malformed/truncated JSONL record is skipped — one bad line never fails the read
    return;
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;

  if (entry.type === 'user') {
    const toolResult = isToolResultEntry(entry);
    const promptId = entryPromptId(entry);
    if (state.phase === 'search') {
      // The prompt entry itself: a user entry naming THIS turn whose content is the prompt.
      if (promptId && promptId === state.promptId && !toolResult) {
        state.promptText = entryText(entry);
        state.phase = 'turn';
      }
      return;
    }
    // Inside the turn: its own tool_result entries carry the same promptId and are skipped; the first
    // NON-tool-result user entry naming a DIFFERENT prompt is the boundary (the next turn's prompt).
    if (toolResult) return;
    if (promptId !== state.promptId) {
      state.nextPromptText = entryText(entry);
      state.phase = 'done';
    }
    return;
  }

  if (entry.type === 'assistant' && state.phase === 'turn') {
    // Overwritten on every assistant entry, so the value left at the boundary is the LAST one.
    state.replyText = entryText(entry);
  }
}

/**
 * Stream the transcript from `start` and fold it into `state` until the turn's boundary (`done`) or the
 * `cap` bytes measured FROM `start` are passed. Returns nothing; the caller reads `state`. A stream that
 * cannot be opened or read throws (the caller maps that to `transcript_unavailable`).
 */
async function foldTurn({ filePath, start, cap, state, openStream, scan = scanLine }) {
  const decoder = new StringDecoder('utf8');
  let carry = '';
  let bytes = 0;
  let overCap = false;
  let stream = null;
  try {
    // `highWaterMark` is clamped to the cap so a small injected cap is still exercised chunk by chunk
    // (production: min(64 MiB, 1 MiB) = 1 MiB, exactly today's default).
    stream = openStream(filePath, { start, highWaterMark: Math.min(cap, STREAM_HIGH_WATER_MARK) });
    for await (const chunk of stream) {
      bytes += chunk.length;
      if (bytes > cap) {
        overCap = true;
        break;
      }
      carry += decoder.write(chunk);
      let index = carry.indexOf('\n');
      while (index >= 0) {
        scan(carry.slice(0, index), state);
        carry = carry.slice(index + 1);
        if (state.phase === 'done') break;
        index = carry.indexOf('\n');
      }
      if (state.phase === 'done') break;
      if (carry.length > MAX_LINE_CHARS) carry = ''; // an oversized partial line is dropped, never buffered
    }
    // A trailing record with no final newline still counts, but only when the read completed.
    if (!overCap && state.phase !== 'done') {
      carry += decoder.end();
      if (carry) scan(carry, state);
    }
  } finally {
    // A stream we stopped early (boundary reached or the cap hit) is released here; a fully-consumed
    // stream is already closed and `destroy()` on it is a no-op.
    try { if (stream && typeof stream.destroy === 'function') stream.destroy(); }
    catch {
      // expected: releasing an already-ended stream must not change the answer this read produced
    }
  }
}

/**
 * Locate the byte offset of the turn's FIRST transcript entry by searching BACKWARD from EOF for the
 * exact byte needle `<prefix><turnKey>"`. Chunks of at most `chunkBytes` are read with `readRange`
 * (so a plain file and an archived one read identically), overlapped by the needle length minus one.
 *
 * The turn's prompt entry is the EARLIEST occurrence that belongs to it — later occurrences are its own
 * tool_result entries — so the scan keeps going past a hit until a DIFFERENT `<prefix>` id appears at a
 * lower offset (the previous turn) or BOF. The whole search reads at most `maxSearchBytes`.
 *
 * `prefix` is the caller's own turn-key field name, defaulting to the Claude reader's
 * `"promptId":"` (so every existing Claude call is byte-identical); a Codex caller passes the rollout
 * reader's `"turn_id":"`.
 *
 * @returns {Promise<{kind: 'found', hitOffset: number} | {kind: 'not_found'} | {kind: 'beyond_scan'}>}
 */
async function locateTurnStart({ filePath, turnKey, prefix = PROMPT_ID_PREFIX, size, chunkBytes, maxSearchBytes, readRange }) {
  const needle = Buffer.from(`${prefix}${turnKey}"`, 'utf8');
  const prefixBytes = Buffer.from(prefix, 'utf8');
  const overlap = needle.length - 1;
  const window = Math.max(1, Math.floor(chunkBytes) || SEARCH_CHUNK_BYTES);
  const budget = Number.isFinite(maxSearchBytes) && maxSearchBytes > 0 ? Math.floor(maxSearchBytes) : MAX_SEARCH_BYTES;
  let end = size; // exclusive top of the next window; windows partition [0, size)
  let scanned = 0;
  let earliest = -1;
  while (end > 0) {
    const want = Math.min(window, budget - scanned);
    if (want <= 0) return { kind: 'beyond_scan' }; // bytes remain unread: say so, never `turn_not_found`
    const start = Math.max(0, end - want);
    // The extra `overlap` bytes above `end` complete a needle whose start sits just below the boundary;
    // occurrences starting at or above `end` belong to the window above and are skipped.
    const buf = await readRange(filePath, start, Math.min(size, end + overlap));
    scanned += buf.length;
    let other = -1;
    for (let i = buf.indexOf(prefixBytes, 0); i >= 0; i = buf.indexOf(prefixBytes, i + 1)) {
      const abs = start + i;
      if (abs >= end) break; // already covered by the window above
      const idStart = i + prefixBytes.length;
      const idEnd = buf.indexOf(QUOTE, idStart);
      const id = idEnd < 0 ? buf.toString('utf8', idStart) : buf.toString('utf8', idStart, idEnd);
      if (id === turnKey) {
        if (earliest < 0 || abs < earliest) earliest = abs;
      } else if (other < 0 || abs < other) {
        other = abs;
      }
    }
    if (earliest >= 0 && other >= 0 && other < earliest) return { kind: 'found', hitOffset: earliest };
    end = start;
  }
  return earliest >= 0 ? { kind: 'found', hitOffset: earliest } : { kind: 'not_found' };
}

/**
 * The start of the line carrying `hitOffset`: the last newline before it, found inside a window of at most
 * MAX_LINE_CHARS bytes (a line longer than that is not a record this reader reads anyway, so its window
 * start is returned and the fold skips the malformed first line).
 */
async function lineStartForOffset(filePath, hitOffset, readRange) {
  const windowStart = Math.max(0, hitOffset - MAX_LINE_CHARS);
  if (windowStart >= hitOffset) return hitOffset;
  const buf = await readRange(filePath, windowStart, hitOffset);
  const nl = buf.lastIndexOf(NEWLINE);
  return nl < 0 ? windowStart : windowStart + nl + 1;
}

/**
 * The current-session CONTEXT TAIL: the same last-`MEMORY_CONTEXT_TURNS` text-turn tail the
 * live Claude hook sends the memory planner (bin/claude-hook.js#memoryContextTail, TURNS=3 / MAX_CHARS=4000
 * / TAIL_MAX_BYTES=2 MiB), over the transcript bytes BEFORE the prompt line.
 *
 * `promptOffset` is the prompt line's byte offset. The window `[max(0, promptOffset - 2 MiB), promptOffset)`
 * is fetched with the reader's own ASYNC `readRange` (so a plain file and an archived source read
 * identically, and CTM's event loop is never blocked) and folded by the pure `contextTailFromText`. When
 * the window starts above byte 0 it was cut mid-file, so its leading partial line is dropped
 * (`cutAtStart`), exactly as the hook's chunked walker does.
 *
 * Returns a Promise of '' when the offset is 0, the tail is empty, or anything fails: a tail read never
 * errors the turn (the judge's card simply omits RECENT CONTEXT).
 *
 * @returns {Promise<string>}
 */
async function contextTailBefore(filePath, promptOffset, readRange, maxTailBytes = MEMORY_CONTEXT_TAIL_MAX_BYTES) {
  if (!(promptOffset > 0)) return '';
  const windowStart = Math.max(0, promptOffset - maxTailBytes);
  try {
    const buf = await readRange(filePath, windowStart, promptOffset);
    const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf ?? '');
    return contextTailFromText(text, { cutAtStart: windowStart > 0 });
  } catch {
    /* expected: an unreadable/truncated window leaves the tail empty — the turn still answers */
    return '';
  }
}

/**
 * Read the turn a ledger row names out of its session transcript.
 *
 * @param {{transcriptPath: string, promptId: string, bounds?: {prompt?: number, reply?: number,
 *   next_prompt?: number}, maxBytes?: number, searchChunkBytes?: number, maxSearchBytes?: number,
 *   openStream?: Function, statSource?: Function, readRange?: Function}} input
 * @returns {Promise<{ok: true, prompt_text: string, reply_text: string, next_prompt_text: string,
 *   context_tail: string, truncated: {prompt: boolean, reply: boolean, next_prompt: boolean}}
 *   | {ok: false, reason: 'transcript_unavailable' | 'turn_not_found' | 'turn_beyond_scan'}>}
 */
async function readInjectionTurn({
  transcriptPath, promptId, bounds,
  maxBytes = MAX_TRANSCRIPT_BYTES,
  searchChunkBytes = SEARCH_CHUNK_BYTES,
  maxSearchBytes = MAX_SEARCH_BYTES,
  openStream = createTranscriptReadStream,
  statSource = statTranscript,
  readRange = readTranscriptRange,
} = {}) {
  const filePath = str(transcriptPath);
  const turnKey = str(promptId);
  if (!filePath || !turnKey) return { ok: false, reason: 'turn_not_found' };
  const limits = {
    prompt: Number.isFinite(bounds?.prompt) ? bounds.prompt : DEFAULT_BOUNDS.prompt,
    reply: Number.isFinite(bounds?.reply) ? bounds.reply : DEFAULT_BOUNDS.reply,
    next_prompt: Number.isFinite(bounds?.next_prompt) ? bounds.next_prompt : DEFAULT_BOUNDS.next_prompt,
  };
  const cap = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : MAX_TRANSCRIPT_BYTES;

  const state = newScanState(turnKey);
  let start = 0;
  // The prompt line's byte offset: the CONTEXT TAIL is read over the bytes BEFORE it, so it never
  // carries the prompt line or anything after it. On the >cap path this is the fold's own start; on the
  // fast path the prompt line is located separately (the fold below still streams from byte 0, unchanged)
  // so the tail ends before the prompt line either way. 0 means "no tail" (the prompt is the first line,
  // or the turn was not located) — the fold's own answer is unaffected.
  let promptOffset = 0;
  try {
    const stat = await statSource(filePath, {});
    if (!stat || !stat.exists) return { ok: false, reason: 'transcript_unavailable' };
    const size = Math.max(0, Number(stat.size) || 0);
    if (size > cap) {
      // The turn may sit past the read cap: locate its first entry backward from EOF, then fold from
      // there. A needle the bounded scan never reaches is `turn_beyond_scan`; a needle absent from a
      // file the scan covered entirely stays `turn_not_found`.
      const located = await locateTurnStart({ filePath, turnKey, size, chunkBytes: searchChunkBytes, maxSearchBytes, readRange });
      if (located.kind === 'not_found') return { ok: false, reason: 'turn_not_found' };
      if (located.kind === 'beyond_scan') return { ok: false, reason: 'turn_beyond_scan' };
      start = await lineStartForOffset(filePath, located.hitOffset, readRange);
      promptOffset = start;
    } else {
      // Fast path (fits the cap): the prompt line is located purely to bound the context tail; a miss
      // simply leaves the tail empty.
      const located = await locateTurnStart({ filePath, turnKey, size, chunkBytes: searchChunkBytes, maxSearchBytes, readRange });
      if (located.kind === 'found') promptOffset = await lineStartForOffset(filePath, located.hitOffset, readRange);
    }
    await foldTurn({ filePath, start, cap, state, openStream });
  } catch {
    // expected: a transcript the reader cannot resolve/stat/read is `transcript_unavailable`, never a throw
    return { ok: false, reason: 'transcript_unavailable' };
  }

  // Still `search` after the fold means the prompt entry was never reached. Today's behaviour is kept:
  // `turn_not_found`, which is what a fold from `start` that hits the cap before the turn's own first
  // entry (a first line longer than the cap) produces.
  if (state.phase === 'search') return { ok: false, reason: 'turn_not_found' };
  const truncated = { prompt: false, reply: false, next_prompt: false };
  return {
    ok: true,
    prompt_text: boundText(state.promptText, limits.prompt, 'prompt', truncated),
    reply_text: boundText(state.replyText, limits.reply, 'reply', truncated),
    next_prompt_text: boundText(state.nextPromptText, limits.next_prompt, 'next_prompt', truncated),
    // The current-session tail the live hook would have sent the planner, ending before the
    // prompt line ('' when empty or unreadable — never an error; the turn still answers).
    context_tail: await contextTailBefore(filePath, promptOffset, readRange),
    truncated,
  };
}

module.exports = {
  readInjectionTurn,
  DEFAULT_BOUNDS,
  MAX_TRANSCRIPT_BYTES,
  MAX_LINE_CHARS,
  SEARCH_CHUNK_BYTES,
  MAX_SEARCH_BYTES,
  // Exported for the module's own test: the two shape readers the state machine is built on.
  entryText,
  isToolResultEntry,
  // The bounded read primitives, shared with lib/memory-injection-turn-codex.js so the
  // Codex reader locates and folds a rollout with the SAME chunked backward search, caps and line
  // limits as this one — never a second implementation.
  locateTurnStart,
  lineStartForOffset,
  foldTurn,
  boundText,
  str,
};
