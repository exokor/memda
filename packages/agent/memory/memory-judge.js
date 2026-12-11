'use strict';

// The sampled offline memory judge. CTM records one row per memory injection and this
// machine can read a page (`memory/ctm-context-client`'s `listInjections`) plus the turn's own text
// (`getInjectionTurn`); nothing there says whether the facts SHOWN were relevant or used — only a
// reader of the text can, and this module is that reader. The daily
// cap is OFF by default — the run's own time budget is the only bound left (see DAILY_CAP below).
//
// THREE RULES ABOVE ALL.
//   1. RESTART-SAFE BY CONSTRUCTION. Sampling is a hash of the receipt id and already-judged
//      receipts are skipped, so a retried run never double-writes (the verdict table's PRIMARY KEY
//      (receipt_id, note_id, judge) is the belt).
//   2. NEVER JUDGE ON PARTIAL EVIDENCE. Every shown note must resolve in the LOCAL brain by id (one
//      miss skips the whole injection, `notes_unavailable`); an unreadable turn is `turn_unavailable`
//      and a malformed answer after one re-ask is `parse_error`. All three write nothing.
//   3. THE WRITE GOES THROUGH THE BRAIN'S ONE WRITE SEAM. `write` defaults to `loops/brain-write.js`'s
//      `brainWrite('recordMemoryJudgments', { rows, pruneBeforeMs })` — the same owner-routed path
//      every job uses — so the job never opens its own sqlite handle; the 365-day retention rides
//      that call (`pruneBeforeMs`), never a second writer.

const crypto = require('node:crypto');

// The single-row `knowledge` read below is a brain storage API (brain.getKnowledge) reached
// through the shared storage-layer read, so raw `knowledge` SQL stays out of this file
// (tests/knowledge-read-bounds.test.js).
const createMemoryReviewNoteReads = require('@memda/shared/memory-review-note-reads');

// The relevance vocabulary lives in its own
// LEAF module (`memory-relevance-rubric.js`, no requires) so the pre-injection verifier can share the
// judge's label text WITHOUT requiring this module (which sits in the repo's largest require cycle). The
// judge re-exports both names below, so no caller of `memory-judge` changes.
const { RELEVANCE_LABELS, RELEVANCE_DEFINITIONS } = require('./memory-relevance-rubric');
// The definitive turn-gone set (a `turn_not_found` read is final): a hub-clean leaf so a repeated run
// skips a dead receipt instead of re-asking CTM for it every run across the 48 h window.
const turnGone = require('./judge-turn-gone');
// The judge card grades the
// SAME text the agent received — the recall projection rendered by the one briefing renderer. No second
// text builder.
const { noteProjectionForRow } = require('../brain/agent-memory-recall');
const { deliveredNoteText } = require('../context/agent-memory-briefing');

const TASK = 'memory-judge';
const FEATURE = 'memory-judge';
// CONSECUTIVE failed agentic batches that stop the run's agentic work (`skipped.agentic_circuit`).
const AGENTIC_CIRCUIT_BREAKER = 2;
// The CROSS-FAMILY judge task — its own `model_defaults` row names a model from
// a DIFFERENT family than the `judge` role, so the same-family judge's leniency is measurable
// (18/30 exact agreement, every disagreement lenient). Mapped in llm/model-roles.js TASK_ROLE for the
// label only; the row is what decides.
const CROSS_TASK = 'memory-judge-cross';
const CHECKPOINT = 'memory-judge';
// A rubric change MUST bump this: the report groups by it and the contract test asserts every row
// carries it (the judge contract test).
// v2 appends the explicit OUTPUT CONTRACT — with only "Answer with the JSON object only." the
// model invented its own shapes and `parseAnswer` rejected them. v3 judges a TURN once — the notes card is the arm-blind
// POOLED union of the turn's note ids (`buildTurnCard`, no rank/score), `needed` is written on every
// receipt's `note_id=''` row and `needed_first` is the separate note-free need call.
// v4 grades the DELIVERED text —
// the card's note text is `deliveredNoteText` of the recall projection the agent received, not the raw
// row. Starts a new measurement window.
const RUBRIC_VERSION = 4;
// The pooled card depth — the SAME cap packages/agent/eval/memory-replay/freeze.js `POOL_DEPTH` uses.
const POOL_DEPTH = 10;
// EVERY settled injection is judged, so there is no reason to sample and no
// comparison group is needed (memory/memory-planner.js PLANNER_HOLDOUT_RATE = 0). The coin stays — it
// keeps the arm deterministic and restart-safe; at rate 1 its comparison answers true for every id.
const SAMPLE_RATE = 1;
// Judged injections per UTC day. The cap is REMOVED while the judge
// is being fixed, so this is the DEFAULT only: the run budget is the only bound left on one run.
// `runMemoryJudge` still takes an optional finite positive `dailyCap` (tests use it) — the mid-page stop,
// `skipped.cap` and `judged_today` mechanism is unchanged. Nothing writes THIS value into JSON.
const DAILY_CAP = Infinity;
// The reply must exist before a turn can be judged.
const MIN_AGE_MS = 30 * 60 * 1000;
// The three text bounds (prompt 4,000 / reply 6,000 / note 2,000 — the shared
// MAX_ASSERTION cap brain/agent-memory-recall.js:78 already uses for a note body).
const BOUNDS = Object.freeze({ prompt: 4000, reply: 6000, note: 2000 });
// memory_judgments retention, pruned by this job's own write path.
const RETENTION_DAYS = 365;
const PAGE_LIMIT = 200;
const MAX_PAGES = 50;
const MAX_TOKENS = 800;
const TIMEOUT_MS = 60000;
const ELIGIBLE_OUTCOMES = Object.freeze(['delivered', 'withheld']);
// The clients a turn can be
// read back for — the SAME set CTM's turn reader declares (packages/ctm/lib/memory-injection-turn.js
// `READABLE_CLIENTS`, whose own comment calls these "the clients that have a turn reader"). It is
// re-declared, not imported: this project never reaches across the workspace boundary at run time.
// A row whose client is not in this set has no transcript join and stays `unjoinable`.
const READABLE_CLIENTS = Object.freeze(['claude', 'codex']);
// RELEVANCE_LABELS is imported from the shared leaf above (re-exported below for callers).
const USAGE_LABELS = Object.freeze(['used', 'ignored', 'contradicted', 'unclear']);
const NEEDED_LABELS = Object.freeze(['yes', 'no', 'unclear']);
const DAY_MS = 24 * 60 * 60 * 1000;
// The parse-failure instrumentation bounds (at most PARSE_SAMPLE_LIMIT samples, each at most
// PARSE_SAMPLE_HEAD_CHARS of the failing reply). Instrumentation only: the rubric, `parseAnswer` and the
// labels are untouched.
const PARSE_SAMPLE_LIMIT = 3;
const PARSE_SAMPLE_HEAD_CHARS = 300;
// The turn-failure instrumentation bounds, mirroring the parse ones. Every failure is counted by
// its error's short CLASS in `turn_reasons` (a code or first token, capped at TURN_REASON_MAX_CHARS) with
// at most TURN_SAMPLE_LIMIT samples `{receipt_id, error}`. Instrumentation only: `readTurn` unchanged.
const TURN_SAMPLE_LIMIT = 3;
const TURN_REASON_MAX_CHARS = 60;
// How far back a walk may start. The job runs every 6 h, so 48 h covers several missed
// runs; CTM applies `at_ms >= sinceMs` with the checkpoint cursor (see runMemoryJudge).
const LOOKBACK_MS = 2 * DAY_MS;

// ── the run budget ("the judge works inside a time budget and saves as it goes") ─────────────────
// The judge makes ONE model call per eligible injection, serially, at up to TIMEOUT_MS apiece (a bad
// answer earns one re-ask). The scheduler kills a worker job at its worker timeout (lib/scheduler.js:1701)
// and this job's descriptor carried none, so it inherited the 120 s default and the first turn-reading,
// judge-everything run was killed mid-run, throwing away every verdict in `pendingRows` and saving no
// checkpoint. The descriptor now names its own worker timeout (memory-jobs.js
// `MEMORY_JUDGE_WORKER_TIMEOUT_MS`) and the run derives a budget SMALLER than it, so a run always
// returns, flushes and saves before the scheduler or runtime db-process pool can kill it; the margin
// covers one full model call plus the final flush + checkpoint write + worker envelope.
const MEMORY_JUDGE_WORKER_TIMEOUT_MS = 20 * 60 * 1000; // 20 min — the descriptor's workerTimeoutMs
const MEMORY_JUDGE_BUDGET_MARGIN_MS = 90 * 1000; // one full 60 s model call plus the write

/** The run budget for a given worker request timeout — the ONE place the two are related. */
function memoryJudgeBudgetMs(workerTimeoutMs = MEMORY_JUDGE_WORKER_TIMEOUT_MS) {
  const total = Number(workerTimeoutMs);
  const safe = Number.isFinite(total) && total > 0 ? Math.trunc(total) : MEMORY_JUDGE_WORKER_TIMEOUT_MS;
  return Math.max(1, safe - MEMORY_JUDGE_BUDGET_MARGIN_MS);
}
const MEMORY_JUDGE_BUDGET_MS = memoryJudgeBudgetMs();

// The relevance
// label DEFINITIONS are the shared constant imported from `memory-relevance-rubric.js` above, so the
// judge's rubric and the pre-injection verifier's prompt can never disagree about what a label means. The
// clause is embedded in RUBRIC byte for byte — RUBRIC (sha256-pinned by tests/memory-verifier.test.js)
// and the judge's output are unchanged.

// The rubric (the closed labels). A rubric change bumps RUBRIC_VERSION.
// The tail states the OUTPUT CONTRACT and one example. The label lists are built from the
// exported label arrays, so the spelled shape can never drift from `parseAnswer`'s vocabulary.
const RUBRIC = 'You grade whether remembered notes shown to a coding agent were relevant to the user\'s '
  + 'prompt and whether the agent\'s reply used them. Input: the PROMPT, the NOTES shown (id, rank, '
  + 'text), the agent\'s final REPLY, and the user\'s NEXT PROMPT. For each note: '
  + RELEVANCE_DEFINITIONS
  + ' usage = '
  + 'used (the reply follows, applies or cites what the note says), ignored (no sign of it), '
  + 'contradicted (the reply does the opposite), unclear. needed = did this prompt need ANY remembered '
  + 'context (yes/no/unclear). Judge only from the text given. '
  + 'Output exactly one JSON object with this shape and nothing else: '
  + `{"needed":"${NEEDED_LABELS.join('|')}","notes":[{"id":"<note id exactly as shown>",`
  + `"relevance":"${RELEVANCE_LABELS.join('|')}","usage":"${USAGE_LABELS.join('|')}"}]} `
  + 'Include every shown note id exactly once, in the "notes" array. "needed" is about the prompt as a '
  + 'whole, not per note.';

// The need question, byte for byte (tests/memory-judge-turn.test.js pins its sha256). It
// asks only whether context from EARLIER sessions the agent did NOT already have was needed — the
// current-session tail and general/repository knowledge are explicitly excluded. A change here MUST
// bump RUBRIC_VERSION (the retest guard).
const NEED_RUBRIC = 'You decide whether a coding agent needed context from EARLIER sessions, which it did not already have, to answer the user\'s PROMPT well.\n'
  + 'Earlier-session context means facts only a memory of prior, separate sessions could supply: an earlier decision or owner rule, a stated\n'
  + 'preference, a prior attempt at the same bug, the status of work done in another session, or facts established there.\n'
  + 'It does NOT include: what is in the prompt itself; anything the agent already has in its CURRENT session (earlier turns of this same\n'
  + 'conversation, work it is in the middle of, notes already shown to it); what it can read from the repository or live tools; general knowledge.\n'
  + 'RECENT CONTEXT, when present, shows the end of the agent\'s current session just before the prompt: whatever it shows, the agent already has.\n'
  + 'A follow-up, a continuation ("go on", "do it", "what about X" about something just discussed), or an automated task or tool notification\n'
  + 'refers to the current session: answer no unless it also clearly depends on a separate earlier session.\n'
  + 'Use the agent\'s REPLY and the user\'s NEXT PROMPT as evidence: a reply that recalls or lacks earlier-session facts, or a next prompt that\n'
  + 'corrects something such facts would have prevented. needed = yes when earlier-session context the agent lacked was required or would\n'
  + 'clearly have changed the reply; no otherwise; unclear when you cannot tell.\n'
  + 'Judge only from the text given. Output exactly one JSON object and nothing else: {"needed":"yes|no|unclear"}';
// Call parameters: the need answer is one short object, so its own token ceiling is small.
const NEED_MAX_TOKENS = 200;

/** 'YYYY-MM-DD' UTC — the same day key the brain's own ledgers write. */
function utcDay(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * The deterministic coin: the first 8 hex digits of sha256(receiptId) as a uint32, over 2^32,
 * below SAMPLE_RATE. A pure function of the id, so a retried hook for the same injection lands in the
 * same arm and the decision is auditable after the fact.
 *
 * At SAMPLE_RATE = 1 the answer is true for EVERY id — a sha256 fraction is a uint32 over 2^32,
 * so it lies in [0, 1) and is always below 1, including the id that hashes to 0.
 */
function sampled(receiptId) {
  const id = receiptId === null || receiptId === undefined ? '' : String(receiptId);
  const hex = crypto.createHash('sha256').update(id).digest('hex').slice(0, 8);
  return parseInt(hex, 16) / 2 ** 32 < SAMPLE_RATE;
}

/** One bounded string: null/undefined ⇒ '', never longer than `max`. */
function clip(value, max) {
  const text = value === null || value === undefined ? '' : String(value);
  return text.length > max ? text.slice(0, max) : text;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The detail the scheduler's `last_error` carries for an unreadable ledger: the client's own
 * `error` code, plus CTM's `reason` / `db_file` when the client surfaces them (CTM answers
 * `503 {error:'ledger_unavailable', reason, db_file}`). Bounded to 120 chars — a closed code, a
 * basename and nothing else: never SQL text, never row content.
 */
function readFailureDetail(answer) {
  const parts = [answer && answer.error ? String(answer.error) : 'ctm_api_unavailable'];
  if (answer && answer.reason) parts.push(String(answer.reason));
  if (answer && answer.db_file) parts.push(String(answer.db_file));
  return clip(parts.join(' '), 120) || 'ctm_api_unavailable';
}

/** The reply's own text, whichever shape the injected `complete` returned. */
function replyText(reply) {
  if (typeof reply === 'string') return reply;
  if (isObject(reply) && typeof reply.content === 'string') return reply.content;
  return '';
}

/** Strip ONE ```/```json fence, the same one-fence rule lib/helper-rules/grade.js uses. */
function stripFence(text) {
  const trimmed = String(text === null || text === undefined ? '' : text).trim();
  const match = /^```[a-zA-Z]*\s*\n([\s\S]*?)\n?```$/.exec(trimmed);
  return match ? match[1].trim() : trimmed;
}

/**
 * Parse and VALIDATE one answer against the shown note ids. Strict: the object must carry a
 * `needed` label and a `notes` array whose id set is EXACTLY the shown set (a missing id and an
 * unknown id are both malformed), with every label from the closed vocabulary.
 *
 * @returns {{ok:true, needed:string, notes:Array<{id:string,relevance:string,usage:string}>} | {ok:false, missing:string[], reason:string}}
 */
function parseAnswer(raw, shownIds) {
  const text = stripFence(replyText(raw));
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, missing: [], reason: 'not_json' };
  }
  if (!isObject(parsed)) return { ok: false, missing: [], reason: 'not_object' };
  const needed = typeof parsed.needed === 'string' ? parsed.needed : '';
  if (!NEEDED_LABELS.includes(needed)) return { ok: false, missing: [], reason: 'bad_needed' };
  if (!Array.isArray(parsed.notes)) return { ok: false, missing: [], reason: 'notes_not_array' };
  const wanted = new Set(shownIds.map(String));
  const seen = new Set();
  const notes = [];
  for (const entry of parsed.notes) {
    if (!isObject(entry)) return { ok: false, missing: [], reason: 'note_not_object' };
    const id = typeof entry.id === 'string' ? entry.id : '';
    if (!wanted.has(id)) return { ok: false, missing: [], reason: `unknown_id:${id}` };
    if (seen.has(id)) return { ok: false, missing: [], reason: `duplicate_id:${id}` };
    if (!RELEVANCE_LABELS.includes(entry.relevance)) return { ok: false, missing: [], reason: `bad_relevance:${id}` };
    if (!USAGE_LABELS.includes(entry.usage)) return { ok: false, missing: [], reason: `bad_usage:${id}` };
    seen.add(id);
    notes.push({ id, relevance: entry.relevance, usage: entry.usage });
  }
  const missing = [...wanted].filter((id) => !seen.has(id));
  if (missing.length) return { ok: false, missing, reason: 'missing_ids' };
  return { ok: true, needed, notes };
}

// ── the local-brain note projection ──────────────────────────────────────────────────────────────
// A note id in the injection row is a LOCAL `knowledge` row id. The projection is the one
// brain/agent-memory-recall.js `_projection` renders (subject/predicate/object plus the stored
// summary/body), bounded by BOUNDS.note — never truncated mid-way silently, the caller sees the
// bound applied. A row that is absent is a hard skip for the whole injection (rule 2 above).
function noteTextFromRow(row) {
  let metadata = {};
  if (typeof row.metadata_json === 'string' && row.metadata_json) {
    try {
      const parsed = JSON.parse(row.metadata_json);
      if (isObject(parsed)) metadata = parsed;
    } catch {
      // expected: a row whose metadata_json is not JSON has no summary/body to add — the
      // subject/predicate/object fields below are still the note's own assertion text
      metadata = {};
    }
  }
  const agentMemory = isObject(metadata.agent_memory) ? metadata.agent_memory : {};
  const parts = [
    row.subject, row.predicate, row.object,
    typeof metadata.summary === 'string' ? metadata.summary : (typeof agentMemory.summary === 'string' ? agentMemory.summary : ''),
    typeof metadata.body === 'string' ? metadata.body : (typeof agentMemory.body === 'string' ? agentMemory.body : ''),
  ].map((part) => (typeof part === 'string' ? part.trim() : '')).filter(Boolean);
  return clip(parts.join(' — '), BOUNDS.note);
}

// The text the judge card shows for one stored row — the DELIVERED text of the recall
// projection the agent received (`noteProjectionForRow` -> `deliveredNoteText`), clipped to BOUNDS.note.
// Fail-safe: a row the projection cannot build (or that renders no record) keeps the row text above, so
// a projection gap never drops a note and nothing new is recorded for it.
function noteTextForJudge(row) {
  const projection = noteProjectionForRow(row);
  const delivered = projection ? deliveredNoteText(projection) : '';
  return delivered ? clip(delivered, BOUNDS.note) : noteTextFromRow(row);
}

function readNotes(brain, noteIds) {
  // Read the row through the brain's storage API. The daemon passes the brain module, whose
  // `getKnowledge(id)` is the canonical single-row read (SELECT * on the knowledge table by id); the
  // `memory-judge-review` CLI passes a `{ getDb }`-only handle, so it uses the same shared-layer read
  // (packages/shared/memory-review-note-reads.js) rather than inline SQL. Both return the same row shape
  // (metadata_json left unparsed for `noteTextFromRow`).
  const getById = typeof brain.getKnowledge === 'function'
    ? (id) => brain.getKnowledge(id)
    : createMemoryReviewNoteReads({ getDb: () => brain.getDb() }).knowledgeNoteById;
  const notes = [];
  for (const id of noteIds) {
    let row = null;
    try {
      row = getById(String(id)) || null;
    } catch {
      // REPORT: an unreadable store is a missing note — the injection is skipped rather than judged
      // on partial evidence (rule 2)
      row = null;
    }
    if (!row) return { ok: false, missing: String(id) };
    notes.push({ id: String(id), text: noteTextForJudge(row) });
  }
  return { ok: true, notes };
}

/** The judging card: the prompt, the notes shown (id, rank, text), the reply and the next prompt. */
function buildCard({ prompt, reply, nextPrompt, notes }) {
  const lines = [];
  lines.push('PROMPT:');
  lines.push(clip(prompt, BOUNDS.prompt) || '(empty)');
  lines.push('');
  lines.push('NOTES:');
  if (!notes.length) lines.push('(none)');
  for (const note of notes) {
    const rank = note.rank === null || note.rank === undefined ? '' : ` rank=${note.rank}`;
    const score = note.score === null || note.score === undefined ? '' : ` score=${note.score}`;
    lines.push(`- id=${note.id}${rank}${score}`);
    lines.push(`  ${note.text || '(empty)'}`);
  }
  lines.push('');
  lines.push('REPLY:');
  lines.push(clip(reply, BOUNDS.reply) || '(empty)');
  lines.push('');
  lines.push('NEXT PROMPT:');
  lines.push(clip(nextPrompt, BOUNDS.prompt) || '(none)');
  return lines.join('\n');
}

// ── The turn-level judge ─────────────────────────────────────────────────────────────
// A turn is (session_id, prompt_id). Its notes are pooled once, arm-blind, and its need is
// asked once on a note-free card. Every receipt of the turn carries the SAME needed/needed_first
// on its `note_id=''` row; the notes keep their own receipt's arm/rank/score but the one pooled label.

/** The turn key — `session_id + '\u0000' + prompt_id` (a NUL can never appear in either). */
function turnKeyOf(row) {
  const sessionId = row && typeof row.session_id === 'string' ? row.session_id : '';
  const promptId = row && typeof row.prompt_id === 'string' ? row.prompt_id : '';
  return `${sessionId}\u0000${promptId}`;
}

/**
 * Group ledger rows by turn. Rows without a `prompt_id` are not grouped (`eligibleRow` refuses
 * them anyway). Insertion order is preserved within a group by the caller's read order.
 *
 * @returns {Map<string, object[]>}
 */
function groupTurns(rows) {
  const groups = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row.prompt_id !== 'string' || !row.prompt_id) continue;
    const key = turnKeyOf(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups;
}

/** The newest receipt time of a turn group — the walk judges groups by it, oldest-first. */
function newestAtMs(group) {
  let newest = 0;
  for (const row of Array.isArray(group) ? group : []) {
    const at = Number(row && row.at_ms);
    if (Number.isFinite(at) && at > newest) newest = at;
  }
  return newest;
}

/** The hash position of one note on the turn's card — independent of arm and of read order. */
function poolPosition(promptId, noteId) {
  return crypto.createHash('sha256').update(`${promptId}\u0000${noteId}`).digest('hex');
}

/**
 * The pooled, deduped, capped, hash-ordered note ids of one turn — the union of every receipt's
 * `note_ids`, ordered by `sha256(prompt_id + '\0' + note_id)` hex ascending, capped at POOL_DEPTH.
 *
 * @returns {string[]}
 */
function poolTurnNotes(turnRows, promptId) {
  const pid = typeof promptId === 'string' ? promptId : '';
  const seen = new Set();
  for (const row of Array.isArray(turnRows) ? turnRows : []) {
    const ids = Array.isArray(row && row.note_ids) ? row.note_ids : [];
    for (const raw of ids) {
      if (raw === null || raw === undefined) continue;
      const id = String(raw);
      if (id) seen.add(id);
    }
  }
  const ordered = [...seen].sort((a, b) => {
    const ka = poolPosition(pid, a);
    const kb = poolPosition(pid, b);
    if (ka < kb) return -1;
    if (ka > kb) return 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  return ordered.slice(0, POOL_DEPTH);
}

/**
 * The pooled, arm-blind notes card — PROMPT / NOTES (id + text ONLY; never `rank=` or `score=`) /
 * REPLY / NEXT PROMPT. Same bounds and `clip` as `buildCard`.
 */
function buildTurnCard({ prompt, reply, nextPrompt, notes }) {
  const lines = [];
  lines.push('PROMPT:');
  lines.push(clip(prompt, BOUNDS.prompt) || '(empty)');
  lines.push('');
  lines.push('NOTES:');
  if (!notes.length) lines.push('(none)');
  for (const note of notes) {
    lines.push(`- id=${note.id}`);
    lines.push(`  ${note.text || '(empty)'}`);
  }
  lines.push('');
  lines.push('REPLY:');
  lines.push(clip(reply, BOUNDS.reply) || '(empty)');
  lines.push('');
  lines.push('NEXT PROMPT:');
  lines.push(clip(nextPrompt, BOUNDS.prompt) || '(none)');
  return lines.join('\n');
}

/**
 * The note-free need card — an optional RECENT CONTEXT section (the end of the agent's
 * current session), then PROMPT / REPLY / NEXT PROMPT; no NOTES section. A missing or empty
 * `contextTail` omits the RECENT CONTEXT section entirely.
 */
function buildNeedCard({ contextTail = '', prompt, reply, nextPrompt }) {
  const lines = [];
  const tail = clip(contextTail, BOUNDS.prompt);
  if (tail) {
    lines.push("RECENT CONTEXT (end of the agent's current session, before the prompt):");
    lines.push(tail);
    lines.push('');
  }
  lines.push('PROMPT:');
  lines.push(clip(prompt, BOUNDS.prompt) || '(empty)');
  lines.push('');
  lines.push('REPLY:');
  lines.push(clip(reply, BOUNDS.reply) || '(empty)');
  lines.push('');
  lines.push('NEXT PROMPT:');
  lines.push(clip(nextPrompt, BOUNDS.prompt) || '(none)');
  return lines.join('\n');
}

/** `JSON.parse`, or `undefined` for anything that is not JSON (the caller reports the parse failure). */
function tryParseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    // expected: a non-JSON answer is not a need answer — the caller records the parse failure
    return undefined;
  }
}

/**
 * Parse and validate the need answer. Strict, mirroring `parseAnswer`: the whole answer, its
 * one-fence body, or its outermost `{..}` must be an object whose `needed` is one of NEEDED_LABELS.
 *
 * @returns {{ok:true, needed:string} | {ok:false, reason:'parse_error'|'bad_needed'}}
 */
function parseNeedAnswer(raw) {
  const text = stripFence(replyText(raw));
  let parsed = tryParseJson(text);
  if (parsed === undefined) {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start !== -1 && end > start) parsed = tryParseJson(text.slice(start, end + 1));
  }
  if (parsed === undefined) return { ok: false, reason: 'parse_error' };
  if (!isObject(parsed)) return { ok: false, reason: 'parse_error' };
  if (!NEEDED_LABELS.includes(parsed.needed)) return { ok: false, reason: 'bad_needed' };
  return { ok: true, needed: parsed.needed };
}

/** The re-ask text — names the parse error and restates the one-object shape (mirrors `reAskMessage`). */
function reAskNeedMessage(reason) {
  return `Your answer did not parse (${reason}). Reply with exactly one JSON object of the form `
    + `{"needed":"${NEEDED_LABELS.join('|')}"} and nothing else.`;
}

/**
 * One bounded re-ask for the need answer — the same rule `askJudge` uses (an empty first reply
 * earns no re-ask; any other bad answer is re-sent once with the raw reply and the parse error).
 *
 * @returns {{ok:true, needed:string} | {ok:false, reason:string, lastReplyText:string}}
 */
async function askNeed(askModel, baseMessages) {
  const first = await askModel(baseMessages);
  const firstText = replyText(first);
  const parsed = parseNeedAnswer(firstText);
  if (parsed.ok) return parsed;
  if (!firstText.trim()) return { ok: false, reason: 'empty', lastReplyText: firstText };
  const retried = await askModel([
    ...baseMessages,
    { role: 'assistant', content: firstText },
    { role: 'user', content: reAskNeedMessage(parsed.reason) },
  ]);
  const retriedText = replyText(retried);
  const second = parseNeedAnswer(retriedText);
  return second.ok ? second : { ok: false, reason: second.reason, lastReplyText: retriedText };
}

/**
 * The prior rubric-3 turn labels for a late receipt, or null. One SELECT on `memory_judgments`
 * by (session_id, prompt_id, judge='model', note_id='', rubric_version=3) LIMIT 1. Never throws.
 * A DECISION reader — no `judge_method` filter by design (the label is about the turn, not the judge).
 */
function turnLabelsOf(brain, sessionId, promptId) {
  try {
    const row = brain.getDb()
      .prepare(`SELECT needed, needed_first FROM memory_judgments
        WHERE session_id = ? AND prompt_id = ? AND judge = 'model' AND note_id = '' AND rubric_version = 3
        LIMIT 1`)
      .get(String(sessionId), String(promptId));
    if (!row) return null;
    return { needed: row.needed === undefined ? null : row.needed, needed_first: row.needed_first === undefined ? null : row.needed_first };
  } catch {
    // REPORT: a brain without the verdict table (or its rubric-3 columns) has no prior turn labels —
    // the turn is judged fresh, never failed
    return null;
  }
}

/** One receipt's audit columns (shared by its `note_id=''` row and its note rows). */
function receiptColumns(row) {
  return {
    receipt_id: String(row.receipt_id),
    judge: 'model',
    arm: row.arm === 'shadow' ? 'shadow' : 'inject',
    job_kind: typeof row.job_kind === 'string' && row.job_kind ? row.job_kind : null,
    session_id: typeof row.session_id === 'string' ? row.session_id : '',
    prompt_id: typeof row.prompt_id === 'string' ? row.prompt_id : '',
    injected_at_ms: Number(row.at_ms) || 0,
  };
}

/**
 * Read the evidence and judge ONE turn group. Returns every row to write, or null
 * after recording a typed skip — never judged on partial evidence, never a partial write (rule 2).
 *
 * Calls: the pooled notes card (`askJudge`) when the pool is non-empty, the need card unless
 * `turnLabelsOf` already answered for this turn (a late receipt copies the stored labels), and
 * — one more `buildTurnCard` call over the turn's in-context credit ids when `turn.in_context_ids`
 * is non-empty. A failed credit call writes no credit rows and counts `skipped.in_context_error`; it never
 * discards the turn's ledger and need rows. A non-empty `turn.in_context_error` (CTM could not compute the
 * set) makes NO call and writes NO rows, and is counted in the SAME `skipped.in_context_error` bucket.
 *
 * @param {{turnRows:object[], brain:object, ctmClient:object, askModel:Function, judgeModel:string,
 *          judgedAt:string, skipped:object}} deps  `turnRows` are the turn's PENDING receipts (the
 *          eligible, not-yet-judged ones).
 * @returns {Promise<object[]|null>}
 */
async function buildTurnVerdict({ turnRows, brain, ctmClient, askModel, judgeModel, judgedAt, skipped, localReader = null, goneRef = null }) {
  const rows = Array.isArray(turnRows) ? turnRows.filter(Boolean) : [];
  if (!rows.length) return null;
  const first = rows[0];
  const receiptId = first.receipt_id;
  const promptId = typeof first.prompt_id === 'string' ? first.prompt_id : '';
  const sessionId = typeof first.session_id === 'string' ? first.session_id : '';

  // The turn text, read ONCE from the turn's first receipt; `context_tail` when the route answers it.
  if (goneRef && turnGone.isGone(goneRef.current, receiptId)) { skipped.turn_gone += 1; return null; }
  const turn = await readTurn(ctmClient, first, localReader);
  if (!turn || turn.error) {
    const err = (turn && turn.error) || 'ctm_api_unavailable';
    if (goneRef && turnGone.isTurnNotFound(err)) goneRef.current = turnGone.noteMiss(goneRef.current, receiptId, Date.parse(judgedAt));
    skipped.turn_unavailable += 1;
    recordTurnSource(skipped, 'unavailable');
    recordTurnFailure(skipped, { error: err, receiptId });
    return null;
  }
  recordTurnSource(skipped, turn.turn_source);
  const contextTail = typeof turn.context_tail === 'string' ? turn.context_tail : '';

  // The IN-CONTEXT credit set — the note ids CTM computed from recorded facts (ledger
  // deliveries since the newest compaction event) that the agent already had in its current uncompacted
  // context. Drop any id this turn already SHOWS on one of its receipts (a note shown this turn is judged
  // on the turn card anyway, and the verdict key is (receipt_id, note_id)), then dedupe and cap at
  // POOL_DEPTH. No model decides the set; the judge only labels what CTM recorded.
  const shownThisTurn = new Set();
  for (const row of rows) {
    for (const raw of (Array.isArray(row.note_ids) ? row.note_ids : [])) {
      if (raw === null || raw === undefined) continue;
      const id = String(raw);
      if (id) shownThisTurn.add(id);
    }
  }
  const inContextIds = [];
  const seenCredit = new Set();
  for (const raw of (Array.isArray(turn.in_context_ids) ? turn.in_context_ids : [])) {
    if (raw === null || raw === undefined) continue;
    const id = String(raw);
    if (!id || shownThisTurn.has(id) || seenCredit.has(id)) continue;
    seenCredit.add(id);
    inContextIds.push(id);
    if (inContextIds.length >= POOL_DEPTH) break;
  }

  const pooledIds = poolTurnNotes(rows, promptId);
  const pooled = readNotes(brain, pooledIds);
  if (!pooled.ok) { skipped.notes_unavailable += 1; return null; }

  const priorLabels = turnLabelsOf(brain, sessionId, promptId);

  // The pooled, arm-blind notes card — one call, one label per pooled note id.
  let pooledNeeded = null;
  let pooledLabels = [];
  if (pooledIds.length) {
    const card = buildTurnCard({
      prompt: turn.prompt_text, reply: turn.reply_text, nextPrompt: turn.next_prompt_text, notes: pooled.notes,
    });
    let answer;
    try {
      answer = await askJudge(askModel, [{ role: 'user', content: card }], pooledIds);
    } catch (error) {
      // REPORT: a provider failure is an unparsed sample — nothing written, the run continues.
      // The class is `provider_error` and the sample leads with the pinned row's own message.
      skipped.parse_error += 1;
      const fallbackMessage = error && error.message ? error.message : 'provider_error';
      const rowMessage = error && error.rowError && error.rowError.message ? error.rowError.message : null;
      recordParseFailure(skipped, {
        reason: 'provider_error',
        receiptId,
        replyHead: rowMessage ? `${rowMessage} (fallback: ${fallbackMessage})` : fallbackMessage,
      });
      return null;
    }
    if (!answer.ok) {
      skipped.parse_error += 1;
      recordParseFailure(skipped, { reason: answer.reason, receiptId, replyHead: answer.lastReplyText });
      return null;
    }
    pooledNeeded = answer.needed;
    pooledLabels = answer.notes;
  }

  // The need-first call, unless a prior rubric-3 row already answered for this turn.
  let needed = pooledNeeded;
  let neededFirst;
  if (priorLabels) {
    needed = priorLabels.needed;
    neededFirst = priorLabels.needed_first;
  } else {
    const needCard = buildNeedCard({
      contextTail, prompt: turn.prompt_text, reply: turn.reply_text, nextPrompt: turn.next_prompt_text,
    });
    let needAnswer;
    try {
      needAnswer = await askNeed(
        (messages) => askModel(messages, { system: NEED_RUBRIC, maxTokens: NEED_MAX_TOKENS }),
        [{ role: 'user', content: needCard }],
      );
    } catch (error) {
      // REPORT: a provider failure on the need call is the same unparsed sample as above.
      skipped.parse_error += 1;
      const fallbackMessage = error && error.message ? error.message : 'provider_error';
      const rowMessage = error && error.rowError && error.rowError.message ? error.rowError.message : null;
      recordParseFailure(skipped, {
        reason: 'provider_error',
        receiptId,
        replyHead: rowMessage ? `${rowMessage} (fallback: ${fallbackMessage})` : fallbackMessage,
      });
      return null;
    }
    if (!needAnswer.ok) {
      skipped.parse_error += 1;
      recordParseFailure(skipped, { reason: needAnswer.reason, receiptId, replyHead: needAnswer.lastReplyText });
      return null;
    }
    neededFirst = needAnswer.needed;
  }

  // The IN-CONTEXT credit card — ONE more call, the SAME `buildTurnCard` shape over
  // the credit notes (id + text only, arm-blind, NEVER mixed into the turn's notes card), its own
  // `askJudge` and the same RUBRIC. A failed call, an unparseable answer or a missing note writes NO
  // credit rows and counts `skipped.in_context_error`; the turn's ledger and need rows above are already
  // decided and are written either way (credit is additive evidence, never a reason to drop the turn).
  let creditLabels = [];
  const inContextError = turn.in_context_error;
  if (inContextError !== undefined && inContextError !== null && String(inContextError) !== '') {
    // REPORT: CTM could not compute the in-context set (a non-empty `in_context_error`). There is nothing
    // to label, so this makes NO call and writes NO credit rows; the failure is counted in the SAME
    // `in_context_error` skip bucket as a failed credit call, so a failing CTM read is visible in the run
    // summary instead of silently reading as "no in-context notes".
    skipped.in_context_error += 1;
  } else if (inContextIds.length) {
    const creditNotes = readNotes(brain, inContextIds);
    let creditAnswer = null;
    if (creditNotes.ok) {
      const creditCard = buildTurnCard({
        prompt: turn.prompt_text, reply: turn.reply_text, nextPrompt: turn.next_prompt_text, notes: creditNotes.notes,
      });
      try {
        creditAnswer = await askJudge(askModel, [{ role: 'user', content: creditCard }], inContextIds);
      } catch {
        // REPORT: a provider failure on the credit card writes no credit rows — the turn's own rows are
        // unaffected (credit is additive evidence). The counter below is the reason class, never
        // `parse_error`, so every existing counter is unchanged.
        creditAnswer = null;
      }
    }
    if (creditAnswer && creditAnswer.ok) creditLabels = creditAnswer.notes;
    else skipped.in_context_error += 1;
  }

  const labelById = new Map(pooledLabels.map((entry) => [entry.id, entry]));
  const out = [];
  for (const row of rows) {
    const base = receiptColumns(row);
    out.push({
      ...base, judge_model: judgeModel, rubric_version: RUBRIC_VERSION, judged_at: judgedAt,
      note_id: '', relevance: null, usage: null, needed, needed_first: neededFirst,
      owner_correction: null, rank: null, score: null, pool_source: null, judge_method: 'single',
    });
    const noteIds = Array.isArray(row.note_ids) ? row.note_ids.map(String) : [];
    const ranks = Array.isArray(row.ranks) ? row.ranks : [];
    const scores = Array.isArray(row.scores) ? row.scores : [];
    for (let index = 0; index < noteIds.length; index += 1) {
      const label = labelById.get(noteIds[index]);
      out.push({
        ...base, judge_model: judgeModel, rubric_version: RUBRIC_VERSION, judged_at: judgedAt,
        note_id: noteIds[index],
        relevance: label ? label.relevance : null,
        usage: label ? label.usage : null,
        needed: null, needed_first: null, owner_correction: null,
        rank: Number.isFinite(Number(ranks[index])) ? Number(ranks[index]) : null,
        score: Number.isFinite(Number(scores[index])) ? Number(scores[index]) : null,
        pool_source: 'ledger', judge_method: 'single',
      });
    }
  }
  // One credit row per in-context note, on the turn's FIRST receipt, carrying that
  // receipt's arm and the credit card's relevance/usage. `needed`/`needed_first`/`rank`/`score` are null
  // (the credit notes were delivered earlier, not ranked this turn) and `pool_source` is 'in_context'.
  if (creditLabels.length) {
    const creditBase = receiptColumns(first);
    for (const label of creditLabels) {
      out.push({
        ...creditBase, judge_model: judgeModel, rubric_version: RUBRIC_VERSION, judged_at: judgedAt,
        note_id: label.id, relevance: label.relevance, usage: label.usage,
        needed: null, needed_first: null, owner_correction: null, rank: null, score: null,
        pool_source: 'in_context', judge_method: 'single',
      });
    }
  }
  return out;
}

// ── the model seam ───────────────────────────────────────────────────────────────────────────────

/** The default `complete`: the ONE role-routed completion (llm/model-roles.js `completeForRole`). */
function defaultComplete(args, brain) {
  const { completeForRole } = require('../llm/model-roles');
  return completeForRole({ ...args, brain });
}

/**
 * The re-ask message — it NAMES the parse error, REPEATS the shape (the same one the rubric
 * states, its label lists built from the exported arrays) and LISTS the shown note ids. The old text
 * ("Reply with the JSON object only. Parse error: <reason>") said nothing about the right shape, so a
 * model that invented its own shape simply invented it again.
 */
function reAskMessage(reason, shownIds) {
  const ids = shownIds.map(String).join(', ');
  return `Your answer did not parse (${reason}). Reply with exactly one JSON object of the form `
    + `{"needed":"${NEEDED_LABELS.join('|')}","notes":[{"id":"<note id exactly as shown>",`
    + `"relevance":"${RELEVANCE_LABELS.join('|')}","usage":"${USAGE_LABELS.join('|')}"}]} `
    + `covering these ids: ${ids || '(none)'}`;
}

/**
 * One bounded re-ask, the same shape as lib/helper-rules/grade.js `_askGrader`: an empty first reply
 * earns NO re-ask (the provider rejects it locally), any other bad answer is re-sent once with the
 * raw reply and the parse error on the wire.
 *
 * A failure also carries `lastReplyText`, the LAST reply text the seam returned (the re-ask's
 * when one happened, else the first) — the raw text `buildVerdict` samples into the checkpoint so the
 * lead can see the shape of a bad answer. The success shape is unchanged.
 *
 * The re-ask message restates the output contract and lists the shown ids (see `reAskMessage`).
 *
 * @returns {{ok:true, needed:string, notes:Array} | {ok:false, reason:string, lastReplyText:string}}
 */
async function askJudge(askModel, baseMessages, shownIds) {
  const first = await askModel(baseMessages);
  const firstText = replyText(first);
  const parsed = parseAnswer(firstText, shownIds);
  if (parsed.ok) return parsed;
  if (!firstText.trim()) return { ok: false, reason: 'empty', lastReplyText: firstText };
  const retried = await askModel([
    ...baseMessages,
    { role: 'assistant', content: firstText },
    { role: 'user', content: reAskMessage(parsed.reason, shownIds) },
  ]);
  const retriedText = replyText(retried);
  const second = parseAnswer(retriedText, shownIds);
  return second.ok ? second : { ok: false, reason: second.reason, lastReplyText: retriedText };
}

// ── checkpoint ───────────────────────────────────────────────────────────────────────────────────

function readCheckpoint(brain) {
  let row = null;
  try {
    row = brain.getCheckpoint(CHECKPOINT);
  } catch {
    // REPORT: a brain with no loop_checkpoints (a bare fixture) simply has no cursor yet
    row = null;
  }
  const empty = { cursor: null, day: utcDay(Date.now()), judged_today: 0, skipped: emptySkips(), gone: {} };
  if (!row) return empty;
  let metadata = row.metadata;
  if (typeof metadata === 'string') {
    try {
      metadata = JSON.parse(metadata);
    } catch {
      // expected: an unparsable checkpoint is no checkpoint — the walk restarts from the cursor-less
      // head and the already-judged guard keeps it idempotent
      metadata = null;
    }
  }
  if (!isObject(metadata)) return empty;
  return {
    cursor: typeof metadata.cursor === 'string' && metadata.cursor ? metadata.cursor : null,
    day: typeof metadata.day === 'string' && metadata.day ? metadata.day : empty.day,
    judged_today: Number.isFinite(Number(metadata.judged_today)) ? Number(metadata.judged_today) : 0,
    skipped: isObject(metadata.skipped) ? { ...emptySkips(), ...metadata.skipped } : emptySkips(),
    // The persisted turn-gone set (judge-turn-gone.js): a plain `{receipt_id: {first, misses, last}}`.
    gone: turnGone.serialize(metadata.gone),
  };
}

function emptySkips() {
  return {
    unjoinable: 0,
    sampled_out: 0,
    notes_unavailable: 0,
    turn_unavailable: 0,
    // The receipt's turn is DEFINITIVELY gone (`turn_not_found` on two runs) — skipped before `readTurn`,
    // so it is counted here and NEVER in `turn_unavailable`/`turn_source` (judge-turn-gone.js).
    turn_gone: 0,
    parse_error: 0,
    cap: 0,
    budget: 0,
    // The in-context credit card could not be labelled (a provider throw, an
    // unparseable answer, or a credit note missing from the local brain). No credit rows are written and
    // the turn's own ledger/need rows are UNAFFECTED — every counter above stays exactly as it was.
    in_context_error: 0,
    // WHY a judged answer failed to parse, one count per reason CLASS — `parseAnswer`/
    // `askJudge`'s reason with the `:<id>` suffix stripped (`unknown_id:abc` ⇒ `unknown_id`), and
    // `provider_error` for a seam throw. Kept alongside `parse_error` (which stays the raw total).
    parse_reasons: {},
    // Up to PARSE_SAMPLE_LIMIT samples of the failures this run, `{reason, receipt_id,
    // reply_head}` — local-brain checkpoint detail only, never logged elsewhere.
    parse_samples: [],
    // WHY a turn could not be read, one count per error CLASS (mirrors `parse_reasons`).
    turn_reasons: {},
    // Up to TURN_SAMPLE_LIMIT samples of the turn failures this run, `{receipt_id, error}` —
    // local-brain checkpoint detail only, never logged elsewhere.
    turn_samples: [],
    // Turns read by SOURCE this run — the HTTP API, the local read-only fallback, or neither
    // (a turn that could not be read at all). Same lifetime as every counter above.
    turn_source: { api: 0, local: 0, unavailable: 0 },
    // The agentic judge's own counters for the DELIVERED (inject-arm) notes.
    // `agentic_failed` counts NOTES in a batch that failed (a parse miss, a timeout, a throw) — those
    // receipts write nothing and the next tick retries them; never a single-call fallback.
    // `agentic_circuit` counts NOTES deferred after AGENTIC_CIRCUIT_BREAKER consecutive failed batches.
    // `agentic_deferred` counts NOTES left over because the run hit its batch cap or its time budget.
    agentic_failed: 0,
    agentic_circuit: 0,
    agentic_deferred: 0,
  };
}

/** The reason CLASS — an id-bearing reason (`unknown_id:abc`) reduced to its class. */
function parseReasonClass(reason) {
  const text = typeof reason === 'string' && reason ? reason : 'unknown';
  const colon = text.indexOf(':');
  return colon === -1 ? text : text.slice(0, colon);
}

/**
 * The turn-failure CLASS — the error value reduced to a short class. An HTTP-ish code
 * (`ctm_api_http_503`, what `ctm-context-client#getInjectionTurn` returns for a non-2xx) is kept
 * whole; any other message keeps its FIRST token (so a multi-word transport message and a bare code
 * like `turn_not_found` / `ECONNREFUSED` land in one bucket each). Capped at TURN_REASON_MAX_CHARS.
 */
function turnReasonClass(error) {
  const text = typeof error === 'string' && error ? error : 'unknown';
  const token = /^ctm_api_http_\d+$/.test(text) ? text : text.split(/\s+/)[0];
  return clip(token, TURN_REASON_MAX_CHARS);
}

/**
 * Record ONE turn failure — the error CLASS in `turn_reasons` (counted beside the unchanged
 * `turn_unavailable`), and a bounded sample in `turn_samples` while there is room. Purely
 * instrumentation: nothing is written to the verdict table and the run continues.
 */
/**
 * Count a turn read by SOURCE — `api` (the HTTP API answered), `local` (the API refused for a
 * cooldown/request failure and the local reader answered), or `unavailable` (neither). Anything that
 * is not `api`/`local` is `unavailable`, so the three buckets always sum to the turns attempted.
 */
function recordTurnSource(skipped, source) {
  if (!skipped.turn_source) skipped.turn_source = { api: 0, local: 0, unavailable: 0 };
  skipped.turn_source[source === 'local' || source === 'api' ? source : 'unavailable'] += 1;
}

function recordTurnFailure(skipped, { error, receiptId }) {
  const className = turnReasonClass(error);
  skipped.turn_reasons[className] = (skipped.turn_reasons[className] || 0) + 1;
  if (skipped.turn_samples.length < TURN_SAMPLE_LIMIT) {
    skipped.turn_samples.push({
      receipt_id: receiptId === null || receiptId === undefined ? '' : String(receiptId),
      error: clip(error, PARSE_SAMPLE_HEAD_CHARS),
    });
  }
}

/**
 * Record ONE parse failure — the reason CLASS in `parse_reasons` (counted beside the unchanged
 * `parse_error`), and a bounded sample in `parse_samples` while there is room. Purely instrumentation:
 * nothing is written to the verdict table and the run continues.
 */
function recordParseFailure(skipped, { reason, receiptId, replyHead }) {
  const className = parseReasonClass(reason);
  skipped.parse_reasons[className] = (skipped.parse_reasons[className] || 0) + 1;
  if (skipped.parse_samples.length < PARSE_SAMPLE_LIMIT) {
    skipped.parse_samples.push({
      reason: className,
      receipt_id: receiptId === null || receiptId === undefined ? '' : String(receiptId),
      reply_head: clip(replyHead, PARSE_SAMPLE_HEAD_CHARS),
    });
  }
}

/**
 * The default write: the brain's ONE sanctioned write path (loops/brain-write.js `brainWrite`),
 * routed to the owner when this process does not hold the brain read-write. `rows` are the whole
 * run's verdicts in one call and `pruneBeforeMs` is the 365-day retention, applied by the same
 * statement batch so no second writer ever touches the table.
 */
function defaultWrite(payload) {
  return require('../loops/brain-write').brainWrite('recordMemoryJudgments', payload);
}

// ── the agentic judge (delivered/inject-arm notes) ──────────────────────────────
// The offline-validated read-only agent loop judges the DELIVERED arm; shadow-arm receipts keep today's
// single-call `buildTurnVerdict` path. The mechanics live in `memory-judge-agentic.js` and reach back in
// through the injected `deps` below.

/** Lazily reach the agentic module (a load-time require would cycle back into this file). */
function agenticModule() {
  return require('./memory-judge-agentic');
}

/** The readers/helpers `memory-judge-agentic.js` drives, injected so the module owns no cycle.
 *  `localReader` is bound into `readTurn` so the agentic pass gets the same API-first fallback. */
function agenticDeps(localReader = null) {
  return {
    readTurn: (client, row) => readTurn(client, row, localReader),
    poolTurnNotes, readNotes, turnLabelsOf, askNeed, buildNeedCard, turnKeyOf, receiptColumns,
    recordTurnFailure, recordParseFailure, recordTurnSource, rubricVersion: RUBRIC_VERSION,
    needRubric: NEED_RUBRIC, needMaxTokens: NEED_MAX_TOKENS,
    // The turn-gone leaf, so the agentic path skips a dead receipt with the SAME rule as the single path.
    isGone: turnGone.isGone, isTurnNotFound: turnGone.isTurnNotFound, noteMiss: turnGone.noteMiss,
  };
}

/** Resolve the agentic seam ONCE (every part injectable): the batch judge, loop, temp dir, batch bounds,
 * the ONE ledger writer. `enabled: false` keeps the whole run on the single-call path. */
function resolveAgenticSeams(agentic) {
  const seam = isObject(agentic) ? agentic : {};
  const mod = agenticModule();
  return {
    enabled: seam.enabled !== false,
    judgeBatch: typeof seam.judgeBatch === 'function' ? seam.judgeBatch : (deps) => mod.judgeBatch(deps),
    runAgentLoop: typeof seam.runAgentLoop === 'function' ? seam.runAgentLoop : null,
    tmpdir: typeof seam.tmpdir === 'string' ? seam.tmpdir : null,
    batchSize: Number.isInteger(seam.batchSize) && seam.batchSize > 0 ? seam.batchSize : mod.AGENTIC_BATCH_SIZE,
    maxBatches: Number.isInteger(seam.maxBatches) && seam.maxBatches > 0 ? seam.maxBatches : mod.AGENTIC_MAX_BATCHES_PER_RUN,
    // ONE ledger seam per batch: the brain's ONE write path, which applies `estimateModelUsageCost`.
    recordUsage: typeof seam.recordUsage === 'function'
      ? seam.recordUsage
      : (row) => require('../loops/brain-write').brainWrite('recordModelUsage', row),
  };
}

// ── the run ──────────────────────────────────────────────────────────────────────────────────────

/**
 * One judge run.
 *
 * @param {object} deps
 * @param {object} deps.brain   the brain handle (reads through it; writes through `write`)
 * @param {object} [deps.ctm]   the CTM read client (memory/ctm-context-client); defaulted lazily
 * @param {Function} [deps.complete] the model seam, `(args) => reply`; defaults to `completeForRole`
 * @param {Function} [deps.write] the brain write seam, `(payload) => Promise`; defaults to `brainWrite`
 * @param {number} [deps.now]   "now" in epoch ms (tests pin it)
 * @param {Function} [deps.clock] the elapsed-time source, `() => epoch ms`; defaults to `Date.now`.
 *   The budget below is measured against THIS, so a test drives the deadline with a fake clock and
 *   never sleeps.
 * @param {number} [deps.budgetMs] the run's own time budget; a missing/invalid value falls back to
 *   `memoryJudgeBudgetMs()` (the descriptor's worker timeout minus the margin).
 * @param {number} [deps.dailyCap] the run's judged-injections-per-UTC-day cap. A finite positive
 *   number is used (tests drive the mid-page stop with it); anything else — absent, 0, negative,
 *   NaN, Infinity — falls back to `DAILY_CAP` (`Infinity` by default).
 * @returns {Promise<{scanned:number, eligible:number, judged:number, skipped:object, cursor:string|null}>}
 */
async function runMemoryJudge({
  brain, ctm = null, complete = null, write = null, now = Date.now(), clock = null, budgetMs = null,
  dailyCap = null, agentic = null, localReader = null, createLocalReader = null, ledgerPath = null,
} = {}) {
  if (!brain || typeof brain.getDb !== 'function') throw new TypeError('runMemoryJudge requires a brain handle');
  const ctmClient = ctm || require('./ctm-context-client');
  // The run deadline. `clock` is the injected elapsed-time source (defaults to the wall clock);
  // `budgetMs` is the descriptor-derived budget. A missing/invalid budget uses the ONE derivation, so
  // the in-process and worker paths cannot drift.
  const clockFn = typeof clock === 'function' ? clock : Date.now;
  const requestedBudget = Number(budgetMs);
  const runBudgetMs = Number.isFinite(requestedBudget) && requestedBudget > 0
    ? Math.trunc(requestedBudget)
    : memoryJudgeBudgetMs();
  // The run's daily cap. `DAILY_CAP` is `Infinity` by default (the owner removed the cap);
  // a caller may pass a finite positive `dailyCap` to exercise the stop. ONE resolution,
  // so the walk below and any future caller cannot drift.
  const requestedCap = Number(dailyCap);
  const runDailyCap = Number.isFinite(requestedCap) && requestedCap > 0 ? requestedCap : DAILY_CAP;
  // ONE model seam: the injected `complete` when a test hands one in, else the role-routed
  // `completeForRole` (llm/model-roles.js) — the call that also writes the `model_usage_ledger` row
  // with `feature='memory-judge'`.
  const completeSeam = typeof complete === 'function' ? complete : (args) => defaultComplete(args, brain);
  // `opts` lets the need call override the system rubric and token ceiling (NEED_RUBRIC, 200).
  const askModel = (messages, opts = {}) => completeSeam({
    task: TASK, feature: FEATURE, temperature: 0, maxTokens: MAX_TOKENS, timeoutMs: TIMEOUT_MS,
    system: RUBRIC, messages, ...opts,
  });
  const writeRows = write || defaultWrite;
  // The agentic seam for DELIVERED (inject-arm) notes, resolved ONCE (see `resolveAgenticSeams`).
  const ag = resolveAgenticSeams(agentic);
  // The run's local read-only turn reader, used ONLY when the HTTP API refuses for a cooldown (rule 1); a
  // caller-injected reader wins, else the caller's factory builds one on the FIRST fallback (neither -> unavailable).
  let localImpl = null;
  const localGet = (a) => (localImpl = localImpl || createLocalReader({ ledgerPath })).getInjectionTurn(a);
  const turnReader = localReader || (typeof createLocalReader === 'function' ? { getInjectionTurn: localGet, close: () => { if (localImpl) localImpl.close(); } } : null);

  const checkpoint = readCheckpoint(brain);
  const day = utcDay(now);
  // The UTC day rollover resets the daily counter. The checkpoint no longer bounds
  // the READ — the whole lookback window is re-read every run and `alreadyJudged` is the idempotence
  // rule — so the checkpoint is kept for the day counter only.
  let judgedToday = checkpoint.day === day ? checkpoint.judged_today : 0;
  const skipped = emptySkips();
  // The run's turn-gone set, threaded through the builders by reference (`noteMiss` returns a NEW set) and
  // saved (pruned) with the checkpoint below, so a later run skips a dead receipt without a read.
  const goneRef = { current: checkpoint.gone };
  const judgeModel = roleModel(brain);
  const judgedAt = new Date(now).toISOString();
  const pruneBeforeMs = now - RETENTION_DAYS * DAY_MS;

  let scanned = 0;
  let eligible = 0;
  let judged = 0;
  let resumeCursor = null;
  const pendingRows = [];

  // Read the WHOLE lookback window (every page up to MAX_PAGES) into memory BEFORE judging, so a
  // turn whose sibling receipts straddle a page boundary is still one group. The read starts from the
  // head (`cursor: null`), never from a checkpoint cursor — the window is cheap (~300 rows / 48 h) and
  // the per-receipt `alreadyJudged` guard keeps re-reads idempotent.
  const sinceMs = now - LOOKBACK_MS;
  const runStartedAt = clockFn();
  const allRows = [];
  let pageCursor = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const answer = await ctmClient.listInjections({ sinceMs, cursor: pageCursor, limit: PAGE_LIMIT });
    const rows = Array.isArray(answer && answer.rows) ? answer.rows : [];
    // A CTM that cannot be read at all is NOT "nothing to judge": reporting zeros would look exactly
    // like a quiet day (the silent-failure rule), so the refusal is raised and the scheduler's own
    // failure alert carries it. Nothing has been judged yet, so nothing is written.
    if (answer && answer.error) {
      const err = new Error(`memory-judge: CTM injections unreadable (${readFailureDetail(answer)})`);
      err.code = 'MEMDA_MEMORY_JUDGE_CTM_UNAVAILABLE';
      throw err;
    }
    scanned += rows.length;
    allRows.push(...rows);
    pageCursor = answer && typeof answer.next_cursor === 'string' && answer.next_cursor ? answer.next_cursor : null;
    if (!pageCursor) break;
  }

  // Group by turn, then judge groups OLDEST-FIRST (by the newest receipt's time). A group is
  // judged only when every receipt passes `eligibleRow` (or is already judged) and its newest receipt
  // is older than MIN_AGE_MS; the per-receipt `alreadyJudged` guard skips the ones already written.
  const groups = groupTurns(allRows);
  const ordered = [...groups.values()].sort((a, b) => newestAtMs(a) - newestAtMs(b));
  // The inject-arm RECEIPTS collected for the agentic batches. A group is SPLIT by arm — the
  // delivered (non-shadow) receipts ride the agentic pass and its shadow sibling stays on today's
  // single-call path, so the agentic judge actually sees live traffic. Nearly every delivered
  // inject turn carries a `<receipt>#shadow` sibling in the same group, so the old all-or-nothing
  // rule ("mixed-arm groups are rare") sent almost every live turn down the single-call path instead.
  const agenticTurns = [];
  for (const group of ordered) {
    let blocked = false;
    const pending = [];
    for (const row of group) {
      const verdict = eligibleRow(row, now, brain);
      if (verdict === 'unjoinable') { skipped.unjoinable += 1; blocked = true; continue; }
      if (verdict === 'sampled_out') { skipped.sampled_out += 1; blocked = true; continue; }
      if (verdict === 'judged') continue;
      pending.push(row);
    }
    if (blocked || !pending.length) continue;
    if (!(newestAtMs(group) <= now - MIN_AGE_MS)) continue;
    eligible += pending.length;
    // SPLIT the group by arm. The delivered (inject-arm) receipts go to the agentic pass; the
    // shadow receipt(s) keep the single-call path below, which handles per-receipt arms. With agentic OFF
    // nothing is collected and the whole group is judged single-call exactly as it was before.
    const turnRows = ag.enabled ? pending.filter((row) => row.arm === 'shadow') : pending;
    if (ag.enabled) {
      const injectRows = pending.filter((row) => row.arm !== 'shadow');
      if (injectRows.length) agenticTurns.push(injectRows);
      // An all-inject group is fully owned by the agentic pass (its own cap/budget/deferral live inside
      // the module), so it never reaches the single-call walk below.
      if (!turnRows.length) continue;
    }
    // The cap is OFF by default (`runDailyCap` is `Infinity`, so this never fires) and is
    // only reachable when a caller passed a finite positive `dailyCap`. The mechanism is unchanged.
    if (judgedToday >= runDailyCap) { skipped.cap += 1; break; }
    // Stop the walk the SAME way the cap does once the run budget is spent; the verdicts judged
    // so far are written below and the next run re-reads the window (`alreadyJudged` skips them).
    if (clockFn() - runStartedAt >= runBudgetMs) { skipped.budget += 1; break; }
    const built = await buildTurnVerdict({
      turnRows, brain, ctmClient, askModel, judgeModel, judgedAt, skipped, localReader: turnReader, goneRef,
    });
    if (!built) continue;
    pendingRows.push(...built);
    judged += turnRows.length;
    judgedToday += turnRows.length;
  }

  // Label the collected inject turns through the agentic pass (batches of <=11, oldest-first). A
  // failed batch writes nothing (retried next tick), the circuit breaker bounds consecutive failures, and
  // the batch cap / run budget defer the rest — all inside the module.
  if (ag.enabled && agenticTurns.length) {
    const pass = await agenticModule().runAgenticPass({
      turns: agenticTurns, deps: agenticDeps(turnReader), brain, ctmClient, askModel, judgeModel, judgedAt, skipped,
      goneRef, judgeBatch: ag.judgeBatch, recordUsage: ag.recordUsage, runAgentLoop: ag.runAgentLoop,
      tmpdir: ag.tmpdir, clock: clockFn, batchSize: ag.batchSize, maxBatches: ag.maxBatches,
      circuitBreaker: AGENTIC_CIRCUIT_BREAKER, runStartedAt, budgetMs: runBudgetMs,
      dailyCap: runDailyCap, judgedToday,
    });
    pendingRows.push(...pass.rows);
    judged += pass.judgedCount;
    judgedToday = pass.judgedToday;
  }

  if (pendingRows.length) await writeRows({ rows: pendingRows, pruneBeforeMs });
  // Release the local reader's read-only handle (a no-op when it was never opened).
  if (turnReader && typeof turnReader.close === 'function') turnReader.close();
  // Bound the turn-gone set before it is stored: drop entries past the lookback and cap at MAX_GONE.
  const gone = turnGone.prune(goneRef.current, now, { lookbackMs: LOOKBACK_MS, cap: turnGone.MAX_GONE });
  await saveCheckpoint(brain, { cursor: resumeCursor, day, judgedToday, skipped, gone });

  // Report the cross-family judge's own readiness on every run — a recorded SKIP
  // (`model_unset` / `follows_other_task`) until the owner sets the task's row, and NO provider call
  // either way (resolution only reads a stored row). The run itself stays same-family; the cross pass
  // is driven by the go/no-go report, which shares this resolver.
  return { scanned, eligible, judged, skipped, cursor: resumeCursor, cross: resolveCrossJudgeModel(brain) };
}

/** The role-resolved judge model id, stored on every row. Never throws. */
function roleModel(brain) {
  try {
    const resolved = require('../llm/model-roles').resolveRoleModel(brain, { task: TASK });
    return resolved && typeof resolved.model === 'string' && resolved.model ? resolved.model : null;
  } catch {
    // REPORT: an unreadable registry still judges — the row simply carries no resolved model id
    return null;
  }
}

// ── the cross-family judge ─────────────────────────────────────────────────

/**
 * Resolve the CROSS-FAMILY judge model from its OWN `model_defaults` row (`task_type='memory-judge-cross'`)
 * — NEVER from the `judge` role. On a fresh box the row is unset (or created as a follower of another
 * task by the follow mechanism), so the answer is a recorded SKIP and the caller makes NO provider
 * request: no cross model is named, and only the owner's own pick counts. This is the ONE place
 * that decides it, so the report and any future call site cannot drift. Never throws.
 *
 * @returns {{model:string|null, skipped:string|null, followsTask:string|null}}
 *   `skipped` is null when a cross model is set; otherwise 'model_unset' or 'follows_other_task'.
 */
function resolveCrossJudgeModel(brain) {
  try {
    // A non-enumerable seam (llm/model-roles.js): the TASK-row-only resolver, no role fallback.
    const { resolveTaskRowModel } = require('../llm/model-roles');
    const resolved = resolveTaskRowModel(brain, CROSS_TASK);
    const followsTask = resolved && resolved.followsTask ? String(resolved.followsTask) : null;
    // A row that still follows ANOTHER task is not this task's own pick — even if it carries a model
    // (the follow mechanism denormalizes), it is a skip, so the owner's own row is the only thing that
    // turns the cross judge on.
    if (followsTask) return { model: null, skipped: 'follows_other_task', followsTask };
    if (!resolved || resolved.source !== 'task' || !resolved.model) {
      return { model: null, skipped: 'model_unset', followsTask };
    }
    return { model: resolved.model, skipped: null, followsTask: null };
  } catch {
    // REPORT: an unreadable registry is an UNSET cross task — a skip, never a same-family fallback
    return { model: null, skipped: 'model_unset', followsTask: null };
  }
}

/**
 * The ONE model seam the cross pass uses, mirroring `runMemoryJudge`'s own `askModel` closure but
 * on the cross task — so a caller (the go/no-go report) never re-derives the rubric wiring. `complete`
 * is the same seam shape `runMemoryJudge` takes.
 */
function crossAskModel(completeSeam) {
  return (messages) => completeSeam({
    task: CROSS_TASK, feature: CROSS_TASK, temperature: 0, maxTokens: MAX_TOKENS, timeoutMs: TIMEOUT_MS,
    system: RUBRIC, messages,
  });
}

/**
 * Classify one CTM row before any text is read.
 *
 * The HOLDOUT arm is judged too. A `arm='shadow'` row is the holdout's R
 * picks (written as `<receipt>#shadow`, `outcome='selected'`), never delivered — so it is
 * eligible on its OWN terms (`outcome='selected'`, `arm='shadow'`) rather than the inject outcomes,
 * and `buildVerdict` builds its card from the shadow row's own `note_ids` (the R ids). Judging the
 * holdout on the same prompt is what lets the go/no-go compare planned vs holdout on one traffic mix.
 *
 * @returns {'unjoinable'|'sampled_out'|'judged'|'eligible'}
 */
function eligibleRow(row, now, brain) {
  const client = Boolean(row) && READABLE_CLIENTS.includes(row.client);
  const promptId = row && typeof row.prompt_id === 'string' ? row.prompt_id : '';
  const outcome = row && typeof row.outcome === 'string' ? row.outcome : '';
  const shadow = Boolean(row && row.arm === 'shadow');
  const atMs = Number(row && row.at_ms);
  if (!client || !promptId) return 'unjoinable';
  if (shadow) {
    if (outcome !== 'selected') return 'unjoinable';
  } else if (!ELIGIBLE_OUTCOMES.includes(outcome)) {
    return 'unjoinable';
  }
  if (!Number.isFinite(atMs) || atMs > now - MIN_AGE_MS) return 'unjoinable';
  if (!sampled(row.receipt_id)) return 'sampled_out';
  if (alreadyJudged(brain, row.receipt_id)) return 'judged';
  return 'eligible';
}

/** Rule 1: a receipt this table already holds a model verdict for is never judged twice.
 * A DECISION guard — method-agnostic by design, so a receipt judged by either method stays judged. */
function alreadyJudged(brain, receiptId) {
  try {
    const row = brain.getDb()
      .prepare("SELECT 1 AS present FROM memory_judgments WHERE receipt_id = ? AND judge = 'model' LIMIT 1")
      .get(String(receiptId));
    return Boolean(row);
  } catch {
    // REPORT: a brain whose verdict table is absent (a fixture that has not run migration 115) has
    // judged nothing — the insert below is what creates the need for the table
    return false;
  }
}

/**
 * Read the evidence and judge ONE injection. Returns the rows to write, or null after recording the
 * typed skip (never judged on partial evidence, never a partial write).
 */
async function buildVerdict({ row, brain, ctmClient, askModel, judgeModel, judgedAt, skipped, localReader = null, goneRef = null }) {
  const noteIds = Array.isArray(row.note_ids) ? row.note_ids.map(String) : [];
  const ranks = Array.isArray(row.ranks) ? row.ranks : [];
  const scores = Array.isArray(row.scores) ? row.scores : [];
  const notes = readNotes(brain, noteIds);
  if (!notes.ok) { skipped.notes_unavailable += 1; return null; }

  if (goneRef && turnGone.isGone(goneRef.current, row.receipt_id)) { skipped.turn_gone += 1; return null; }
  const turn = await readTurn(ctmClient, row, localReader);
  if (!turn || turn.error) {
    const err = (turn && turn.error) || 'ctm_api_unavailable';
    if (goneRef && turnGone.isTurnNotFound(err)) goneRef.current = turnGone.noteMiss(goneRef.current, row.receipt_id, Date.parse(judgedAt));
    skipped.turn_unavailable += 1;
    recordTurnSource(skipped, 'unavailable');
    // Record WHY the turn was unavailable (its error class) and a bounded sample — the total
    // `turn_unavailable` is unchanged; this only says what the errors were.
    recordTurnFailure(skipped, { error: err, receiptId: row.receipt_id });
    return null;
  }
  recordTurnSource(skipped, turn.turn_source);

  const shown = notes.notes.map((note, index) => ({
    ...note,
    rank: Number.isFinite(Number(ranks[index])) ? Number(ranks[index]) : null,
    score: Number.isFinite(Number(scores[index])) ? Number(scores[index]) : null,
  }));
  const card = buildCard({ prompt: turn.prompt_text, reply: turn.reply_text, nextPrompt: turn.next_prompt_text, notes: shown });
  const baseMessages = [{ role: 'user', content: card }];
  let answer;
  try {
    answer = await askJudge(askModel, baseMessages, shown.map((note) => note.id));
  } catch (error) {
    // REPORT: a provider failure is an unparsed sample — nothing is written, and the run continues.
    // Record its reason CLASS (`provider_error`) and the throw's own message as the sample.
    // When the throw carried `rowError` (completeForRole's pinned row failed and the fallback
    // also threw), the sample leads with the pinned row's message and keeps the fallback's own message
    // in parentheses — so a "401 Invalid bearer token" that is really "claude CLI not found" is legible.
    // The reason class stays `provider_error`; `recordParseFailure` bounds the sample as before.
    skipped.parse_error += 1;
    const fallbackMessage = error && error.message ? error.message : 'provider_error';
    const rowMessage = error && error.rowError && error.rowError.message ? error.rowError.message : null;
    recordParseFailure(skipped, {
      reason: 'provider_error',
      receiptId: row.receipt_id,
      replyHead: rowMessage ? `${rowMessage} (fallback: ${fallbackMessage})` : fallbackMessage,
    });
    return null;
  }
  if (!answer.ok) {
    // Record WHY the answer was rejected (the class), plus the last reply text as the sample.
    skipped.parse_error += 1;
    recordParseFailure(skipped, {
      reason: answer.reason,
      receiptId: row.receipt_id,
      replyHead: answer.lastReplyText,
    });
    return null;
  }

  const shared = {
    receipt_id: String(row.receipt_id),
    judge: 'model',
    arm: row.arm === 'shadow' ? 'shadow' : 'inject',
    job_kind: typeof row.job_kind === 'string' && row.job_kind ? row.job_kind : null,
    judge_model: judgeModel,
    rubric_version: RUBRIC_VERSION,
    session_id: typeof row.session_id === 'string' ? row.session_id : '',
    prompt_id: typeof row.prompt_id === 'string' ? row.prompt_id : '',
    injected_at_ms: Number(row.at_ms) || 0,
    judged_at: judgedAt,
  };
  const rows = [{
    ...shared, note_id: '', relevance: null, usage: null, needed: answer.needed,
    owner_correction: null, rank: null, score: null,
  }];
  for (const note of shown) {
    const label = answer.notes.find((entry) => entry.id === note.id);
    rows.push({
      ...shared, note_id: note.id, relevance: label.relevance, usage: label.usage, needed: null,
      owner_correction: null, rank: note.rank, score: note.score,
    });
  }
  return rows;
}

/** The API refusals that mean "CTM is busy", not "no such turn" — the ONLY reasons a local read
 *  is attempted (rule 1: API first). */
const LOCAL_FALLBACK_REASONS = Object.freeze(['api_cooldown', 'api_request_failed']);

/**
 * The turn's text, or `{error}` (the client's own refusal shape). Never throws for a refusal.
 * API first; only a cooldown/request failure falls back to the read-only `localReader`, and a
 * failed local read keeps the ORIGINAL API reason. The returned turn carries `turn_source`.
 */
async function readTurn(ctmClient, row, localReader = null) {
  let apiError = 'ctm_api_unavailable';
  try {
    const turn = await ctmClient.getInjectionTurn({ receiptId: row.receipt_id });
    if (turn && typeof turn === 'object' && !turn.error) return { ...turn, turn_source: 'api' };
    apiError = (turn && turn.error) || 'ctm_api_unavailable';
  } catch (error) {
    // REPORT: a transport throw is the same value the client returns for a refusal
    apiError = (error && error.message) || 'ctm_api_unavailable';
  }
  if (localReader && LOCAL_FALLBACK_REASONS.includes(turnReasonClass(apiError))) {
    let local = null;
    try {
      local = await localReader.getInjectionTurn({ receiptId: row.receipt_id });
    } catch {
      local = null; // REPORT: a local throw is a local refusal — the turn stays unavailable, never retried
    }
    if (local && typeof local === 'object' && !local.error) return { ...local, turn_source: 'local' };
  }
  return { error: apiError };
}

async function saveCheckpoint(brain, { cursor, day, judgedToday, skipped, gone = null }) {
  const payload = { metadata: JSON.stringify({ cursor: cursor || null, day, judged_today: judgedToday, skipped, gone: turnGone.serialize(gone) }) };
  try {
    const { brainWrite } = require('../loops/brain-write');
    await brainWrite('upsertCheckpoint', CHECKPOINT, payload);
  } catch (error) {
    // REPORT: a checkpoint that cannot be saved costs a re-scan next run (the already-judged guard
    // keeps it idempotent), never a failed judgment batch already written above
    if (error && error.code === 'MEMDA_BRAIN_WRITE_UNAVAILABLE') return;
    throw error;
  }
}

module.exports = {
  TASK,
  FEATURE,
  CROSS_TASK,
  CHECKPOINT,
  RUBRIC_VERSION,
  // The pooled card depth and the need question (sha256-pinned by the unit test).
  POOL_DEPTH,
  NEED_RUBRIC,
  SAMPLE_RATE,
  DAILY_CAP,
  LOOKBACK_MS,
  MIN_AGE_MS,
  // The run's own time budget — the worker timeout, its margin, and the ONE derivation.
  MEMORY_JUDGE_WORKER_TIMEOUT_MS,
  MEMORY_JUDGE_BUDGET_MARGIN_MS,
  MEMORY_JUDGE_BUDGET_MS,
  memoryJudgeBudgetMs,
  BOUNDS,
  // The parse-failure instrumentation bounds (exported so tests name them, never re-spell them).
  PARSE_SAMPLE_LIMIT,
  PARSE_SAMPLE_HEAD_CHARS,
  // The turn-failure instrumentation bounds and the re-ask text (exported so tests name them).
  TURN_SAMPLE_LIMIT,
  TURN_REASON_MAX_CHARS,
  RETENTION_DAYS,
  RUBRIC,
  RELEVANCE_DEFINITIONS,
  RELEVANCE_LABELS,
  USAGE_LABELS,
  NEEDED_LABELS,
  utcDay,
  sampled,
  parseAnswer,
  reAskMessage,
  // The ONE empty skip-counter shape (`parse_reasons`/`parse_samples`/`turn_reasons`/
  // `turn_samples` included). Exported so a caller that drives `buildVerdict` itself — the go/no-go
  // cross pass — seeds the SAME object `recordParseFailure`/`recordTurnFailure` write, instead of an
  // ad-hoc literal that makes them throw.
  emptySkips,
  turnReasonClass,
  // The by-source turn counters and the API refusals that trigger the local fallback.
  recordTurnSource,
  LOCAL_FALLBACK_REASONS,
  noteTextFromRow,
  // The delivered-text row helper the card builder uses — exported so the delivered-text
  // equality test reads the SAME function the card does.
  noteTextForJudge,
  readNotes,
  buildCard,
  // The turn-level judge's pure helpers, the prior-labels read and the turn verdict builder.
  groupTurns,
  poolTurnNotes,
  buildTurnCard,
  buildNeedCard,
  parseNeedAnswer,
  turnLabelsOf,
  buildTurnVerdict,
  // The agentic judge's circuit-breaker bound and the two accessors its pass is reached through.
  AGENTIC_CIRCUIT_BREAKER,
  agenticModule,
  agenticDeps,
  runMemoryJudge,
  // The cross-family judge's resolution + seams, shared with the go/no-go report so the two
  // cannot drift (the report never re-derives the rubric wiring or the skip rule).
  resolveCrossJudgeModel,
  crossAskModel,
  eligibleRow,
  buildVerdict,
  readTurn,
  // The clients a turn can be read back for (exported so tests name the set, never re-spell it).
  READABLE_CLIENTS,
};
