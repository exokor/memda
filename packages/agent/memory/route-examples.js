'use strict';

// Turn the owner's OWN past turns into labelled
// examples for the kNN router and its replay eval.
//
// The whole point of this module: a turn is labelled by WHAT HAPPENED IN IT, never by its
// words. No regex in this file is ever applied to prompt text — the label comes from the ledger's
// own outcome columns (`sink_calls`, `edit_paths`, `tools_json`) and from a FROZEN table of
// tool-name patterns (`TOOL_FAMILIES`), which are protocol facts about tools, not cues about users.
// A prompt's text is used for exactly three non-labelling things: as the stored `content` (first
// 2,000 chars), for the `containsPii` gate (structured personal data never enters the store), and
// for the `lang` measurement axis (CJK share > 30%, never a routing rule).
//
// Precedence (first match wins):
//   owner_prose = a sink call (sink_calls > 0) OR a `memda_writing_pack|check|record` tool call
//   code        = >= 1 session_edit_paths row for the turn (edit_paths > 0)
//   schedule    = a tool in the calendar family
//   people      = a tool in the people family
//   research    = a tool in the research family
//   none        = no tool calls at all
//   null        = tool calls that match no family -> NOT an example
//
// The row written is a `memories` row (source 'memda-router', memory_type 'route_example'):
// the existing embedding backfill and brain-sync pick it up for free, so the router
// reads its neighbours back with `embeddings.searchSimilarMemories(queryVector, limit,
// { source: 'memda-router' })`.
//
// Handles are INJECTED and the caller owns opening/closing them: `ctmDb` is CTM's conversation
// store (opened read-only), `brainDb` is the brain. The run job's `deps` seam mirrors
// memory/voice-feedback.js' (`openCtmDb`, `brainDb`/`openBrain`, `kvStore`, `sinceMs`, `limit`).
//
// `../brain` is required LAZILY (below), never at module load — same rule as
// memory/router-calibration.js. brain.js refuses to load in a process whose role owns the brain by
// another route (packages/shared/sqlite-owner-guard.js), and this module is on the load graph of callers that
// must not open it (memory/writing-pairs.js' job registration, the read-only eval CLI). Only the two
// functions that actually need the brain (`defaultKvStore`, the job's `openBrain` default) touch it.

const crypto = require('node:crypto');

const { deterministicMemoryId } = require('../brain/deterministic-id');
const envFlags = require('../lib/env-flags');
const { containsPii } = require('../lib/exemplar-text');
const ctmSessionContext = require('./ctm-session-context');

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

// One bounded line per reason, per PROCESS (the turn-route-ledger.js:103-107 pattern). Every
// `catch` below degrades this job to a smaller answer — an empty turn list, no prompt join, no
// checkpoint, no CTM handle — so without a line a wrong-path/wrong-arg bug would be invisible. Only
// the error CLASS rides it, never the message (a message can carry a path or prompt text). An
// ABSENCE that does not throw (a store with no `turn_routes` table reads as `false`, a kv row that is
// simply missing) stays quiet: only a real throw logs.
const _loggedReasons = new Set();
function logCatchOnce(reason, error) {
  if (_loggedReasons.has(reason)) return;
  _loggedReasons.add(reason);
  const cls = error && (error.code || error.name) ? String(error.code || error.name).slice(0, 40) : 'Error';
  console.error(`[route-examples] catch (reason=${reason} class=${cls})`);
}

const ROUTE_SOURCE = 'memda-router';
const ROUTE_EXAMPLE_TYPE = 'route_example';
// "Labels are versioned (label_rules: 1)" — the version of the labelling rules, stored on
// every row so a future rule change is visible in the data instead of silently rewriting history.
const LABEL_RULES_VERSION = 1;

const ROUTE_EXAMPLES_JOB = 'route-examples';
const CHECKPOINT_KEY = 'route-examples:since_ms';
// A first run catches up 120 days (the declared window), never an unbounded history walk.
const DEFAULT_WINDOW_MS = 120 * DAY_MS;
// The prompt text is matched to its turn by TIME, because the ledger's prompt_id is CTM's own
// prompt identity and the transcript store keys on its own item ids: a user_prompt item within this
// window on either side of the turn is that turn's prompt.
const PROMPT_MATCH_WINDOW_MS = 120 * 1000;
// One route example carries one prompt, truncated (the shared contract).
const CONTENT_MAX_CHARS = 2000;
// A 'none' turn is only an example when it is a real instruction, not a nod ("ok", "do it").
const MIN_NONE_WORDS = 3;
// The turn scan, and the prompt scan that feeds its time join.
const ROW_LIMIT = 5000;
const PROMPT_SCAN_LIMIT = 20000;

// 30 min: off the boot/readiness path, staggered against the voice jobs' 15/20/25-min delays.
const START_DELAY_MS = 30 * 60 * 1000;

const WHITESPACE_RUN_RE = /\s+/g;
// Non-global, because a `g` regex used with `.test()` carries `lastIndex` between calls.
const WHITESPACE_CHAR_RE = /\s/;
// CJK, the same four scripts lib/exemplar-text.js measures with: a measurement axis only.
const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CJK_SHARE_THRESHOLD = 0.3;
// The writing tools treated as a prose outcome. "Ends with", so an MCP prefix is tolerated.
const WRITING_TOOL_RE = /memda_writing_(?:pack|check|record)$/;

/**
 * The tool families, keyed by the LABEL they produce and fixed in the precedence order
 * states (schedule before people before research). These are protocol facts about tool NAMES —
 * which server a tool belongs to — never cues read from a prompt, and never per-user.
 */
const TOOL_FAMILIES = Object.freeze({
  // The calendar family: MCP calendar servers and memda's own calendar tools.
  schedule: Object.freeze([/calendar/i]),
  people: Object.freeze([/(^|__)(entity_search|entity_graph|list_people|memda_user_profile)$/]),
  research: Object.freeze([
    /(^|__)(WebSearch|WebFetch|web_search|web_fetch|search_memories|ask_memda|knowledge_query|memda_lookup_context|memda_memory_recall|memda_search_sessions|memda_get_session)$/,
  ]),
});

/** The families in precedence order — the key order of the frozen table above. */
const FAMILY_PRECEDENCE = Object.freeze(Object.keys(TOOL_FAMILIES));

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');
}

// The idempotency key of one example: same turn, same row, on every machine and every run.
function sourceIdForExample(sessionId, promptId) {
  return sha256Hex(['route-example', String(sessionId ?? ''), String(promptId ?? '')].join('\u0000'));
}

/** The turn's `tools_json` as a name -> count object; anything unparsable is "no tool calls". */
function toolCallsOf(row) {
  const raw = row ? row.tools_json : null;
  if (raw && typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(String(raw ?? '{}'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {}; // expected: a malformed tools_json blob records no tool names to label from
  }
}

/** The writing tools counted as a prose outcome, in name order. */
function writingToolsOf(toolNames) {
  return toolNames.filter((name) => WRITING_TOOL_RE.test(name)).sort();
}

/** The families this turn's tool calls fall in, in precedence order. */
function familiesOf(toolNames) {
  return FAMILY_PRECEDENCE.filter((family) => toolNames.some((name) => TOOL_FAMILIES[family].some((re) => re.test(name))));
}

/**
 * Label one ledger turn by what happened in it. Prompt text is never consulted.
 *
 * @param {{tools_json?:*, sink_calls?:*, edit_paths?:*}} row one `turn_routes` row
 * @returns {'owner_prose'|'code'|'schedule'|'people'|'research'|'none'|null} null = not an example
 */
function labelTurn(row) {
  const tools = toolCallsOf(row);
  const toolNames = Object.keys(tools);
  const sinks = Number(row?.sink_calls) > 0;
  if (sinks || writingToolsOf(toolNames).length > 0) return 'owner_prose';
  if (Number(row?.edit_paths) > 0) return 'code';
  if (toolNames.length === 0) return 'none';
  const families = familiesOf(toolNames);
  return families.length ? families[0] : null;
}

/** Whitespace words — a length floor, not a cue: it is applied after the label is already known. */
function wordCount(text) {
  const trimmed = String(text ?? '').trim();
  return trimmed ? trimmed.split(WHITESPACE_RUN_RE).length : 0;
}

/** The share of non-space characters that are CJK (0 when there are none). */
function cjkShare(text) {
  let nonSpace = 0;
  let cjk = 0;
  for (const ch of String(text ?? '')) {
    if (WHITESPACE_CHAR_RE.test(ch)) continue;
    nonSpace += 1;
    if (CJK_CHAR_RE.test(ch)) cjk += 1;
  }
  return nonSpace ? cjk / nonSpace : 0;
}

/** The `lang` measurement axis of the shared contract — never a routing rule. */
function langOf(text) {
  return cjkShare(text) > CJK_SHARE_THRESHOLD ? 'cjk' : 'other';
}

function isoFromMs(atMs) {
  return new Date(Number.isFinite(atMs) ? atMs : 0).toISOString();
}

// One example's metadata, in the shared contract's key order (the JSON text is compared to decide
// whether an existing row needs an update, so the order has to be deterministic).
function exampleMetadata({ row, label, toolNames, text }) {
  return {
    label,
    label_rules: LABEL_RULES_VERSION,
    evidence: {
      sink_calls: Number(row?.sink_calls) || 0,
      writing_tools: writingToolsOf(toolNames),
      edit_paths: Number(row?.edit_paths) || 0,
      families: familiesOf(toolNames),
    },
    session_ref: `ctm:${String(row?.session_id ?? '')}`,
    v1: {
      family: row?.v1_family == null ? null : String(row.v1_family),
      author: row?.v1_author == null ? null : String(row.v1_author),
    },
    lang: langOf(text),
  };
}

// --- the read side -------------------------------------------------------------------------------

/** The owner turns in the window, oldest first, newest `limit` at most. */
function readOwnerTurns(ctmDb, sinceMs, limit) {
  const cap = Math.max(0, Math.floor(Number(limit) || 0));
  if (!cap) return [];
  try {
    return ctmDb.prepare(
      `SELECT session_id, prompt_id, at_ms, session_role, v1_family, v1_author, tools_json, sink_calls, edit_paths
         FROM turn_routes
        WHERE session_role = 'owner' AND at_ms >= ?
        ORDER BY at_ms ASC, prompt_id ASC LIMIT ?`,
    ).all(Number(sinceMs) || 0, cap);
  } catch (error) {
    // REPORT: a throwing turn_routes read is not "this host has no ledger" — it is a defect, and
    // it would otherwise be indistinguishable from a quiet store.
    logCatchOnce('owner_turns_read_failed', error);
    return [];
  }
}

/**
 * The `user_prompt` items the turns can be joined to, grouped by session and time-ordered. The
 * window is the turns' own time span (plus {@link PROMPT_MATCH_WINDOW_MS} on both sides), so the
 * scan is bounded by the turns being labelled, not by the transcript's history.
 *
 * @returns {Map<string, Array<{item_id:*, text:string, created_at_ms:number}>>}
 */
function readPromptItems(ctmDb, turns, nowMs) {
  const times = turns.map((row) => Number(row.at_ms)).filter((value) => Number.isFinite(value));
  if (!times.length) return new Map();
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const lower = Math.min(...times) - PROMPT_MATCH_WINDOW_MS;
  const upper = Math.max(now, ...times) + PROMPT_MATCH_WINDOW_MS;
  let items = [];
  try {
    items = ctmDb.prepare(
      `SELECT item_id, session_id, text, created_at_ms FROM conversation_text_items_v2
        WHERE kind = 'user_prompt' AND created_at_ms >= ? AND created_at_ms <= ?
        ORDER BY session_id ASC, created_at_ms ASC, item_id ASC LIMIT ?`,
    ).all(lower, upper, PROMPT_SCAN_LIMIT);
  } catch (error) {
    // REPORT: a failing prompt scan marks every turn unmatched — a defect worth one line.
    logCatchOnce('prompt_items_read_failed', error);
    return new Map();
  }
  const bySession = new Map();
  for (const item of items) {
    const key = String(item.session_id);
    if (!bySession.has(key)) bySession.set(key, []);
    bySession.get(key).push(item);
  }
  return bySession;
}

/** The session's `user_prompt` item closest to the turn in time (null when none is within the window). */
function nearestPromptForTurn(bySession, turn) {
  const items = bySession.get(String(turn.session_id));
  if (!items || !items.length) return null;
  const at = Number(turn.at_ms);
  let best = null;
  for (const item of items) {
    const diff = Math.abs(Number(item.created_at_ms) - at);
    if (!Number.isFinite(diff) || diff > PROMPT_MATCH_WINDOW_MS) continue;
    if (!best || diff < best.diff) best = { diff, item };
  }
  return best ? best.item : null;
}

// --- the write side ------------------------------------------------------------------------------

/**
 * Store one example through the injected handle (the same id rule the brain's own insertMemory
 * uses, memory/accepted-finals.js' `writeExemplar` precedent): the id is DETERMINISTIC
 * (`deterministicMemoryId(source, sourceId)`), so two writers derive the same primary key and
 * `INSERT OR IGNORE` keeps the first — convergence comes from that id rule, NOT from a uniqueness
 * constraint (`idx_memories_source` is a plain index on (source, source_id), brain/schema.js). A row
 * that already exists is refreshed IN PLACE when its metadata changed — a re-labelled turn is an
 * update, never a second row.
 *
 * @returns {'inserted'|'updated'|'current'}
 */
function writeExample(brainDb, { row, item, text, label }) {
  const toolNames = Object.keys(toolCallsOf(row));
  // The ledger's prompt_id is the turn's canonical identity (it is NOT NULL there); the transcript
  // item is only the faster fallback for a store whose ledger predates that column.
  const promptId = row.prompt_id === null || row.prompt_id === undefined || row.prompt_id === ''
    ? item.item_id
    : row.prompt_id;
  const sourceId = sourceIdForExample(row.session_id, promptId);
  const content = String(text).slice(0, CONTENT_MAX_CHARS);
  const metadata = JSON.stringify(exampleMetadata({ row, label, toolNames, text }));
  const existing = brainDb.prepare('SELECT id, metadata FROM memories WHERE source = ? AND source_id = ?')
    .get(ROUTE_SOURCE, sourceId);
  if (existing) {
    if (String(existing.metadata ?? '') === metadata) return 'current';
    brainDb.prepare('UPDATE memories SET metadata = ? WHERE id = ?').run(metadata, String(existing.id));
    return 'updated';
  }
  const atMs = Number(row.at_ms);
  brainDb.prepare(
    `INSERT OR IGNORE INTO memories
       (id, source, source_id, memory_type, direction, content, metadata, timestamp, occurred_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    deterministicMemoryId(ROUTE_SOURCE, sourceId),
    ROUTE_SOURCE,
    sourceId,
    ROUTE_EXAMPLE_TYPE,
    'outbound',
    content,
    metadata,
    isoFromMs(atMs),
    Number.isFinite(atMs) ? atMs : null,
  );
  return 'inserted';
}

/**
 * Turn the ledger's owner turns into labelled examples in the brain.
 *
 * @param {{ctmDb?:object, brainDb?:object, sinceMs?:number, nowMs?:number, limit?:number}} args
 * @returns {{read:number, written:number, updated:number, unmatched:number, pii_skipped:number,
 *   by_label:Object<string,number>}} `by_label` counts the examples this run considered per label
 *   (inserted, refreshed in place, or already current); a turn with no label, an unjoined turn and a
 *   PII-carrying prompt are counted by `read`/`unmatched`/`pii_skipped`, never in `by_label`.
 */
function buildRouteExamples({ ctmDb, brainDb, sinceMs = 0, nowMs = Date.now(), limit = ROW_LIMIT } = {}) {
  const counts = { read: 0, written: 0, updated: 0, unmatched: 0, pii_skipped: 0, by_label: {} };
  if (!ctmDb || typeof ctmDb.prepare !== 'function') return counts;
  if (!brainDb || typeof brainDb.prepare !== 'function') return counts;

  const turns = readOwnerTurns(ctmDb, sinceMs, limit);
  counts.read = turns.length;
  if (!turns.length) return counts;

  const bySession = readPromptItems(ctmDb, turns, nowMs);
  for (const turn of turns) {
    const label = labelTurn(turn);
    if (!label) continue; // tool calls in no known family: not an example (a last resort)
    const item = nearestPromptForTurn(bySession, turn);
    if (!item) {
      counts.unmatched += 1;
      continue;
    }
    const text = String(item.text ?? '');
    if (label === 'none' && wordCount(text) < MIN_NONE_WORDS) continue; // a nod is not a route example
    if (containsPii(text)) {
      counts.pii_skipped += 1;
      continue;
    }
    const outcome = writeExample(brainDb, { row: turn, item, text, label });
    counts.by_label[label] = (counts.by_label[label] || 0) + 1;
    if (outcome === 'inserted') counts.written += 1;
    else if (outcome === 'updated') counts.updated += 1;
  }
  return counts;
}

// --- checkpoint + job (placement 'host': the input is THIS node's CTM store) -----------------------

/** The run's `sinceMs`: the last completed run, or one window back on a fresh install. */
function readCheckpoint({ kvStore, nowMs = Date.now(), windowMs = DEFAULT_WINDOW_MS } = {}) {
  let stored = null;
  try {
    stored = kvStore.getKv(CHECKPOINT_KEY);
  } catch (error) {
    // REPORT: a throwing kv read falls back to a full window — logged once, because a broken kv
    // reader would otherwise silently re-walk 120 days on every run.
    logCatchOnce('checkpoint_read_failed', error);
    stored = null;
  }
  const value = Number(stored);
  return Number.isFinite(value) && value > 0 ? value : Number(nowMs) - Number(windowMs);
}

/** Stamp the checkpoint after a completed run (a write that fails is logged, never fatal). */
function writeCheckpoint(kvStore, atMs) {
  try {
    kvStore.setKv(CHECKPOINT_KEY, String(Number(atMs)));
  } catch (err) {
    console.warn(`[route-examples] checkpoint write failed: ${err && err.message ? err.message : err}`);
  }
}

/** The brain's own kv, exactly as memory/voice-feedback.js reads its checkpoint, loaded on first use. */
function defaultKvStore() {
  const brain = require('../brain');
  return {
    getKv: (key) => brain.getKv(key),
    setKv: (key, value) => brain.setKv(key, value),
  };
}

/** True when this CTM store carries the ledger at all. */
function hasTurnRoutes(ctmDb) {
  try {
    // A store WITHOUT the table answers `undefined` here — an absence, not a throw, and quiet.
    return !!ctmDb.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = 'turn_routes'").get();
  } catch (error) {
    // REPORT: a handle that cannot answer sqlite_master is a broken handle (the caller then reads
    // it as 'no_ledger'). Logged once so the two are not the same silent outcome.
    logCatchOnce('turn_routes_probe_failed', error);
    return false;
  }
}

/**
 * One run of the daily job. Opens THIS node's CTM store read-only (its input is the local
 * transcript), reads the owner turns, joins each to its prompt text, and writes/refreshes the
 * labelled examples. The CTM handle is closed in `finally`.
 *
 * @param {{nowMs?:number, log?:object, deps?:object}} args `deps` is the test seam:
 *   `{ openCtmDb, brainDb, openBrain, kvStore, sinceMs, limit }`.
 * @returns {Promise<object>} the {@link buildRouteExamples} counts plus `skipped`
 *   ('no_ctm' | 'no_ledger' | 'no_brain' | null).
 */
async function runRouteExamplesJob({ nowMs = Date.now(), log = console, deps = {} } = {}) {
  const empty = { read: 0, written: 0, updated: 0, unmatched: 0, pii_skipped: 0, by_label: {}, skipped: null };
  const openBrain = deps.openBrain || (() => require('../brain').ensureDb()); // lazy — see the header
  let brainDb = deps.brainDb || null;
  if (!brainDb) {
    try {
      brainDb = openBrain();
    } catch (error) {
      // REPORT: the job still reports 'no_brain' (an absent brain is expected on a non-owner host),
      // but a THROWING open is a defect — one line, error class only, keeps the two distinguishable.
      logCatchOnce('brain_open_failed', error);
      brainDb = null;
    }
  }
  if (!brainDb) return { ...empty, skipped: 'no_brain' };

  const openCtm = deps.openCtmDb || (() => ctmSessionContext.openCtmDb({
    dbPath: ctmSessionContext.resolveCtmDbPath(), readonly: true,
  }));
  let ctm = null;
  try {
    ctm = openCtm();
  } catch (error) {
    // REPORT: the skip stays 'no_ctm' (the job must not fail on a host without a store), but the
    // ERROR CLASS is logged once — a missing file and a broken path resolver were the same silent
    // outcome before this line.
    logCatchOnce('ctm_open_failed', error);
    ctm = null;
  }
  const ctmDb = ctm && ctm.db ? ctm.db : null;
  if (!ctmDb) return { ...empty, skipped: 'no_ctm' };

  try {
    if (!hasTurnRoutes(ctmDb)) return { ...empty, skipped: 'no_ledger' };
    const kvStore = deps.kvStore || defaultKvStore();
    const sinceMs = Number.isFinite(Number(deps.sinceMs))
      ? Number(deps.sinceMs)
      : readCheckpoint({ kvStore, nowMs });
    const counts = buildRouteExamples({
      ctmDb,
      brainDb,
      sinceMs,
      nowMs,
      limit: Number.isFinite(Number(deps.limit)) ? Number(deps.limit) : ROW_LIMIT,
    });
    writeCheckpoint(kvStore, nowMs);
    log.log(`[memda] Route examples: ${counts.read} owner turn(s), ${counts.written} written, `
      + `${counts.updated} updated, ${counts.unmatched} unmatched, ${counts.pii_skipped} pii-skipped`);
    return { ...counts, skipped: null };
  } finally {
    try {
      if (ctm && typeof ctm.close === 'function') ctm.close();
    } catch (error) {
      // REPORT: a close that throws is reported (the run's own answer is already decided above).
      logCatchOnce('ctm_close_failed', error);
    }
  }
}

/**
 * The scheduler descriptor. Placement is 'host': its input is THIS node's CTM store, so
 * every node with one runs it against its own transcript. Registration belongs to the caller —
 * this module only exports the descriptor.
 *
 * @param {{log?:object, deps?:object}} opts `deps.runRouteExamples` is the lazy seam.
 */
function routeExamplesJobDescriptor({ log = console, deps = {} } = {}) {
  const run = deps.runRouteExamples || ((args) => require('./route-examples').runRouteExamplesJob(args));
  return {
    name: ROUTE_EXAMPLES_JOB,
    placement: 'host',
    networkClass: 'local', // a local read plus local brain rows — no model call and no network
    run: () => {
      if (!envFlags.boolFlag('MEMDA_ROUTE_EXAMPLES', true)) return { skipped: 'flag_off' };
      return run({ log, deps });
    },
    intervalMs: DAY_MS,
    pool: 'io',
    lane: 2,
    priority: 8,
    restartCatchupPolicy: 'defer',
    startDelayMs: START_DELAY_MS,
  };
}

module.exports = {
  ROUTE_SOURCE,
  ROUTE_EXAMPLE_TYPE,
  LABEL_RULES_VERSION,
  ROUTE_EXAMPLES_JOB,
  CHECKPOINT_KEY,
  DEFAULT_WINDOW_MS,
  PROMPT_MATCH_WINDOW_MS,
  CONTENT_MAX_CHARS,
  MIN_NONE_WORDS,
  ROW_LIMIT,
  START_DELAY_MS,
  TOOL_FAMILIES,
  FAMILY_PRECEDENCE,
  WRITING_TOOL_RE,
  sourceIdForExample,
  labelTurn,
  langOf,
  wordCount,
  buildRouteExamples,
  readCheckpoint,
  writeCheckpoint,
  hasTurnRoutes,
  runRouteExamplesJob,
  routeExamplesJobDescriptor,
};
