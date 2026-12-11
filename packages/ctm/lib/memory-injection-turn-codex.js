'use strict';

// The Codex rollout JOIN
// behind `GET /api/agent-memory/injections/:receipt_id/turn`, for the ledger rows whose client is
// `codex`. Design rule: the same behaviour for Claude and Codex — a Codex injection is
// measured, not refused.
//
// A Codex ledger row's `prompt_id` is Codex's `turn_id` (lib/turn-route-ledger.js#turnKeyOf), and a
// Codex rollout (JSONL; envelope `{timestamp, type, payload}`) carries that turn id on `turn_context`,
// `event_msg` `task_started`, the `response_item` `message` records of the turn, and
// `event_msg` `task_complete`. The Claude reader's needle (`"promptId":"`) does not exist here, so this
// module locates the turn with the needle `"turn_id":"<id>"` — through the SAME bounded, chunked
// backward search (lib/memory-injection-turn.js#locateTurnStart, which takes the needle prefix as a
// parameter) and the SAME fold cap and line limits.
//
// THE THREE STRINGS are the Claude reader's, with Codex sources:
//   * prompt_text     — the turn's HUMAN user prompt: a `response_item` `message` role `user` record,
//                       classified by the SAME provenance helper lib/codex-message-entry.js#codexMessageFromEntry
//                       uses, so `<environment_context>`, `# AGENTS.md …` instructions, a CTM peer
//                       delivery and the `<memda-memory …>` developer notice are never the prompt.
//   * reply_text      — the turn's assistant `final_answer` message text, else
//                       `task_complete.last_agent_message`.
//   * next_prompt_text — the next DIFFERENT turn's human user prompt, or '' for the last turn.
//
// The `<memda-memory trust="untrusted" source="memda">` notice is a `response_item` `message` role
// `developer` record; it carries no turn id, is not a user/assistant record, and is therefore never
// returned by anything below.
//
// PURE in the sense the route needs, exactly like the Claude reader: it opens no database, reads no env,
// touches nothing besides the transcript it was handed, and returns a discriminated result — never throws.

const {
  readInjectionTurn, locateTurnStart, lineStartForOffset, foldTurn, boundText, str,
  DEFAULT_BOUNDS, MAX_TRANSCRIPT_BYTES, MAX_LINE_CHARS, SEARCH_CHUNK_BYTES, MAX_SEARCH_BYTES,
} = require('./memory-injection-turn');
const { codexMessageFromEntry } = require('./codex-message-entry');
const { createTranscriptReadStream, statTranscript, readTranscriptRange } = require('./transcript-source');
const { isOwnerPrompt } = require('../public/js/core/message-origin');

// The client → reader registry the turn route dispatches on. The route joins a ledger row
// by the row's CLIENT — the client that produced the turn — never by the transcript path: a Codex
// rollout need not live under `~/.codex/sessions/` when CODEX_HOME / CTM_CODEX_SESSIONS_DIR point
// elsewhere (lib/codex-paths.js). It lives HERE, not in lib/memory-injection-turn.js, because this
// module already requires that one for its search helper: a registry there that named this reader
// would be a require cycle. `READABLE_CLIENTS` is derived from the map so the set the route refuses
// on and the readers it dispatches to can never drift (it is the same set memda re-declares in
// memory/memory-judge.js, lib/memory-report-health.js and bin/memory-retrieval-replay.js).
const TURN_READERS = Object.freeze({
  claude: readInjectionTurn,
  codex: readCodexInjectionTurn,
});
const READABLE_CLIENTS = Object.freeze(Object.keys(TURN_READERS));

// The byte needle prefix every turn-id-bearing Codex record carries. It matches `"turn_id":"<id>"` at
// any depth (turn_context/task_started/task_complete name it at `payload.turn_id`; a `response_item`
// message may name it at `payload.turn_id` too). It never matches `"root_turn_id":"…"`, whose preceding
// byte is `_`, not `"`.
const TURN_ID_PREFIX = '"turn_id":"';

/** The turn id a rollout record names, or '' (`payload` first: that is where Codex writes it). */
function turnIdOf(entry) {
  const payload = entry && entry.payload;
  const fromPayload = payload && typeof payload.turn_id === 'string' ? payload.turn_id : '';
  if (fromPayload) return fromPayload;
  return typeof entry.turn_id === 'string' ? entry.turn_id : '';
}

/** True when the record is the turn's assistant `final_answer` message (the reply's own source). */
function isFinalAnswerMessage(entry) {
  const payload = entry && entry.payload;
  if (!payload || entry.type !== 'response_item' || payload.type !== 'message') return false;
  if (payload.role !== 'assistant') return false;
  return String(payload.phase || '').trim().toLowerCase() === 'final_answer';
}

/** True when the record is the turn's `task_complete` event (the reply's fallback source). */
function isTaskCompleteEvent(entry) {
  const payload = entry && entry.payload;
  return Boolean(payload) && entry.type === 'event_msg' && payload.type === 'task_complete';
}

/** The mutable scan state threaded through one rollout line at a time. */
function newScanState(turnId) {
  return {
    turnId,
    phase: 'search', // 'search' -> 'turn' -> 'next' -> 'done'
    inTurn: false, // this turn's own segment has opened (a record named `turnId`)
    promptText: '',
    finalAnswerText: '',
    taskCompleteText: '',
    nextPromptText: '',
  };
}

/**
 * Fold ONE rollout line into the scan state. Malformed JSON, an empty line and a non-object record are
 * skipped (never fatal), exactly as in the Claude reader.
 *
 * `phase` follows the turn's own segment: `search` walks records until this turn's segment opens, `turn`
 * collects its prompt and reply, and the FIRST record naming a DIFFERENT turn id opens `next`, where the
 * first human user prompt of that next turn is `next_prompt_text` and ends the scan.
 */
function scanCodexLine(line, state) {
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
  if (state.phase === 'done') return;

  const turnId = turnIdOf(entry);
  if (state.phase === 'search') {
    // Walk forward until THIS turn's segment opens. Another turn's records (and the records that name
    // no turn id, e.g. the `<memda-memory …>` developer notice) are not this turn's.
    if (turnId === state.turnId) state.inTurn = true;
    else if (turnId || !state.inTurn) return;
  } else if (turnId && turnId !== state.turnId) {
    // Inside the turn, the first record naming another turn opens the NEXT turn's segment. A record
    // that names no turn id stays in the segment it appears in (Codex versions that omit it on
    // `response_item` messages).
    state.phase = 'next';
  }

  if (state.phase === 'next') {
    const next = codexMessageFromEntry(entry);
    if (next && next.provenance === 'human' && isOwnerPrompt(next)) {
      state.nextPromptText = next.text;
      state.phase = 'done';
    }
    return;
  }

  // The reply's fallback: `task_complete.last_agent_message`. Checked before codexMessageFromEntry,
  // which returns null for an event record.
  if (isTaskCompleteEvent(entry)) {
    const message = str(entry.payload.last_agent_message);
    if (message) state.taskCompleteText = message;
    return;
  }

  const msg = codexMessageFromEntry(entry);
  if (!msg) return;
  // The turn's human prompt is asked of the ONE owner-prompt classifier (public/js/core/message-origin.js
  // isOwnerPrompt) on top of the rollout's own provenance: a non-human user record
  // (`<environment_context>`, AGENTS.md, a peer delivery) is context, never the prompt.
  if (msg.provenance === 'human' && isOwnerPrompt(msg)) {
    if (state.phase === 'search') {
      state.promptText = msg.text;
      state.phase = 'turn';
    }
    return;
  }
  if (msg.role === 'assistant' && state.phase === 'turn' && isFinalAnswerMessage(entry)) {
    // Overwritten on every final_answer record, so the value kept is the LAST one (the Claude rule).
    state.finalAnswerText = msg.text;
  }
}

/**
 * Read the turn a Codex ledger row names out of its session rollout.
 *
 * The result shape is EXACTLY `readInjectionTurn`'s (lib/memory-injection-turn.js) — the route and the
 * judge cannot tell which reader answered.
 *
 * @param {{transcriptPath: string, turnId: string, bounds?: {prompt?: number, reply?: number,
 *   next_prompt?: number}, maxBytes?: number, searchChunkBytes?: number, maxSearchBytes?: number,
 *   openStream?: Function, statSource?: Function, readRange?: Function}} input
 * @returns {Promise<{ok: true, prompt_text: string, reply_text: string, next_prompt_text: string,
 *   context_tail: string, truncated: {prompt: boolean, reply: boolean, next_prompt: boolean}}
 *   | {ok: false, reason: 'transcript_unavailable' | 'turn_not_found' | 'turn_beyond_scan'}>}
 */
async function readCodexInjectionTurn({
  transcriptPath, turnId, bounds,
  maxBytes = MAX_TRANSCRIPT_BYTES,
  searchChunkBytes = SEARCH_CHUNK_BYTES,
  maxSearchBytes = MAX_SEARCH_BYTES,
  openStream = createTranscriptReadStream,
  statSource = statTranscript,
  readRange = readTranscriptRange,
} = {}) {
  const filePath = str(transcriptPath);
  const turnKey = str(turnId);
  if (!filePath || !turnKey) return { ok: false, reason: 'turn_not_found' };
  const limits = {
    prompt: Number.isFinite(bounds?.prompt) ? bounds.prompt : DEFAULT_BOUNDS.prompt,
    reply: Number.isFinite(bounds?.reply) ? bounds.reply : DEFAULT_BOUNDS.reply,
    next_prompt: Number.isFinite(bounds?.next_prompt) ? bounds.next_prompt : DEFAULT_BOUNDS.next_prompt,
  };
  const cap = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : MAX_TRANSCRIPT_BYTES;

  const state = newScanState(turnKey);
  let start = 0;
  try {
    const stat = await statSource(filePath, {});
    if (!stat || !stat.exists) return { ok: false, reason: 'transcript_unavailable' };
    const size = Math.max(0, Number(stat.size) || 0);
    if (size > cap) {
      // The turn may sit past the read cap: locate its first turn-id record backward from EOF, then
      // fold from that record's line start. A needle the bounded scan never reaches is
      // `turn_beyond_scan`; a needle absent from a file the scan covered entirely stays `turn_not_found`.
      const located = await locateTurnStart({
        filePath, turnKey, prefix: TURN_ID_PREFIX, size, chunkBytes: searchChunkBytes, maxSearchBytes, readRange,
      });
      if (located.kind === 'not_found') return { ok: false, reason: 'turn_not_found' };
      if (located.kind === 'beyond_scan') return { ok: false, reason: 'turn_beyond_scan' };
      start = await lineStartForOffset(filePath, located.hitOffset, readRange);
    }
    await foldTurn({ filePath, start, cap, state, openStream, scan: scanCodexLine });
  } catch {
    // expected: a rollout the reader cannot resolve/stat/read is `transcript_unavailable`, never a throw
    return { ok: false, reason: 'transcript_unavailable' };
  }

  // No human prompt was reached — the turn-id records exist but no human user message did, or the fold
  // hit the cap first. Either way the turn this row names is not readable here: `turn_not_found`, the
  // same answer the Claude reader gives for a row whose prompt entry it never reached.
  if (!state.promptText) return { ok: false, reason: 'turn_not_found' };
  const truncated = { prompt: false, reply: false, next_prompt: false };
  return {
    ok: true,
    prompt_text: boundText(state.promptText, limits.prompt, 'prompt', truncated),
    reply_text: boundText(state.finalAnswerText || state.taskCompleteText, limits.reply, 'reply', truncated),
    next_prompt_text: boundText(state.nextPromptText, limits.next_prompt, 'next_prompt', truncated),
    // Codex rolls out its own context; the Claude context tail is not computed here, so the
    // field is present-but-empty (the route and the judge see the same shape from both readers).
    context_tail: '',
    truncated,
  };
}

module.exports = {
  readCodexInjectionTurn,
  // The registry the route dispatches on, and the readable-client set derived from it.
  TURN_READERS,
  READABLE_CLIENTS,
  TURN_ID_PREFIX,
  MAX_TRANSCRIPT_BYTES,
  MAX_LINE_CHARS,
  // Exported for this module's own test: the rollout record predicates the state machine is built on.
  turnIdOf,
  isFinalAnswerMessage,
  isTaskCompleteEvent,
};
