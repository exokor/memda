'use strict';
const fs = require('node:fs');
const path = require('node:path');
const leaf = require('./memory-uptake');
// CTM's OWN bounded transcript primitives — the locate/fold machinery the production turn reader uses.
// `packages/agent/lib` may require `packages/ctm/**`: the `shared-memda` ladder (`tools/dependency-lint.js`)
// names only the `shared` / `packages/agent/lib` / `memda` layers, and both files are routed `oss`, so the edge
// has exactly the shape `lib/mcp-gateway-generation.js` already uses. Nothing here spells a transcript
// ROOT literal: the path arrives from CTM's own `transcript_files` row.
const {
  statTranscript, readTranscriptRange, createTranscriptReadStream,
} = require('@memda/ctm/lib/transcript-source');
const {
  foldTurn, locateTurnStart, lineStartForOffset, isToolResultEntry,
  MAX_TRANSCRIPT_BYTES, SEARCH_CHUNK_BYTES, MAX_SEARCH_BYTES,
} = require('@memda/ctm/lib/memory-injection-turn');

// The `uptake` section of the standing memory-usage report — DID A DELIVERED MEMORY RECORD
// CHANGE WHAT THE AGENT THEN DID?
//
// WHY IT IS ITS OWN MODULE. `renderText` / `main` in `bin/memory-usage-report.js` are budgeted
// functions (tools/file-size-lint.js's oss function-size view), so the section's reads, aggregation and
// printer live here, exactly like `lib/memory-report-health.js` / `lib/memory-report-effectiveness.js`.
//
// IT SHARES THE INSTRUMENT. The generic, private-data-free half (token classes, the unit token sets,
// the uptake predicate, the pull predicate, the strata, the deterministic draw, the Wilson /
// two-proportion rates and the per-arm summary) is `lib/memory-uptake.js` (oss) — the ONE module every
// consumer shares, so no two consumers can disagree about what uptake is.
// That leaf takes its two primitives (the PRNG, the Wilson interval) INJECTED, so this module takes them
// from `deps` too and binds them ONCE, through `createInstrument`.
//
// THE DEPS SEAM, AND WHY IT EXISTS. This file is `oss` and lives in `packages/agent/lib`, and two ratchets decide
// what it may import: `tools/dependency-lint.js`'s `shared-memda` ladder (only `packages/shared/**` and
// `packages/agent/lib/**`) and the export isolation ratchet (a relative require may not resolve to a file
// that is routed out of the public tree). So the
// memda-LEVEL helpers arrive through `deps`, exactly like `lib/memory-review.js`'s `deps.claimUtility`:
//   deps.mulberry32, deps.wilsonInterval, deps.wilsonZ              the instrument primitives
//   deps.noteProjectionForRow, deps.deliveredNoteText               the renderer
//   deps.derivedNoteFromRow                                        the note BODY of a native row
//   deps.ledgerRowToWire, deps.createLocalTurnReader               the sanctioned local readers
// `bin/memory-usage-report.js` supplies all of them.
//
// READ-ONLY, ALWAYS. Both databases arrive as ALREADY-OPEN read-only handles (`bin/memory-usage-report.js`
// opens them through its own sanctioned openers); `readNote` supplies the raw `knowledge` row, so no
// raw knowledge-table SQL is added to lib/ (tests/knowledge-read-bounds.test.js). The one local file read is
// the note project's own `MEMORY.md` (the `in_index` stratum), through `fs.readFileSync`. Nothing here
// writes, and nothing here holds prompt, reply or note text in its output — ids print as 6-char heads at
// most.
//
// OBSERVATIONAL. The shadow arm is a non-randomised control (the randomised holdout was
// dropped by a later product decision), so the section is labelled `observational: true` and the text
// printer says so. No "memory helped" claim is made from it.

const {
  ARMS, ARM_TREATMENT, ARM_CONTROL, MAX_UNITS, DAY_MS,
  TURN_SOURCE_FULL, TURN_SOURCE_REPLY_ONLY, TURN_SOURCE_UNREADABLE,
  MEMORY_FILE_EXTRACTION, VERDICTS, VERDICT_UNKNOWN, AGE_BUCKETS, INDEX_VALUES, YES_NO,
  noteKind, stratumOf, sortUnits, measureUnitUptake, isMemoryPullCall,
  round4, verdictBucket, summaryCut, ageBucketOf, utcDay, floorStatus,
} = leaf;

/** The judge rubric version at/above which a delivered row may enter the agreement table. */
const AGREEMENT_MIN_RUBRIC = 4;
/** The judge verdict a row must carry to count as "the judge said it was used". */
const JUDGE_USED = 'used';
/** The `MEMORY.md` index Claude Code loads beside a project's notes. */
const CLAUDE_INDEX = 'MEMORY.md';
/**
 * The most distinct TURNS one section build reads. A turn read folds a provider transcript (~100 ms), so
 * this — not `maxUnits` — is the section's cost bound; a week-long window carries far more turns than
 * this, and the report is meant to run in seconds. It is reported as `sampled.turns_read/turns_total`.
 */
const MAX_TURNS = 250;
/** The transcript table a ledger `session_id` resolves through (CTM's own base database). */
const TRANSCRIPT_TABLE = 'transcript_files';
/** The largest `IN (…)` chunk these reads build (SQLite's variable ceiling is far above this). */
const ID_CHUNK = 400;

// ── small pure helpers ───────────────────────────────────────────────────────────────────────────

// The `yes`/`no` vocabulary the strata are keyed by: a measured boolean flag is mapped to its cell
// NAME here, once, so a stratum cell can never be a keyed-with-`true` hole that silently drops units.
const YES = YES_NO[0];
const NO = YES_NO[1];

/** Map a measured flag onto the stratum vocabulary (`yes` / `no`). */
function yesNo(flag) {
  return flag ? YES : NO;
}

/** The first six characters of an opaque id — enough to correlate a row without carrying the whole id. */
function head(id) {
  return String(id || '').slice(0, 6);
}

/** Parse a `metadata_json` string into an object, or `{}` (never throws). */
function parseJsonObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    // expected: a non-JSON metadata_json carries no fields — callers fall back to their own defaults
    return {};
  }
}

/**
 * The note's stored BODY — the native row-only builder (`deps.derivedNoteFromRow`) for a `memory-file`
 * row, else the stored agent-memory envelope's `body`. Pure; `''` when the row carries none.
 *
 * @param {object} row
 * @param {{derivedNoteFromRow?:Function}} deps
 * @returns {string}
 */
function noteBodyOf(row, deps) {
  const metadata = parseJsonObject(row && row.metadata_json);
  if (row && row.extraction_method === MEMORY_FILE_EXTRACTION) {
    if (typeof (deps && deps.derivedNoteFromRow) !== 'function') return '';
    return String(deps.derivedNoteFromRow(row, metadata, { scope: null }).body || '');
  }
  if (typeof metadata.body === 'string') return metadata.body;
  const am = metadata.agent_memory && typeof metadata.agent_memory === 'object' ? metadata.agent_memory : {};
  return typeof am.body === 'string' ? am.body : '';
}

/** The note's SUMMARY — the native row's `description`, else the agent-memory envelope's `summary`. */
function summaryOf(row) {
  const metadata = parseJsonObject(row && row.metadata_json);
  if (row && row.extraction_method === MEMORY_FILE_EXTRACTION) return String(metadata.description || '');
  const am = metadata.agent_memory && typeof metadata.agent_memory === 'object' ? metadata.agent_memory : {};
  return String(am.summary || metadata.summary || '');
}

/**
 * Whether the row declares itself truncated. The flag is the ONLY source of this fact: the change made the
 * stored body bound EQUAL the 64 KiB raw-file bound (`brain/agent-memory-native.js` BODY_MAX = RAW_MAX), so
 * a whole 9,000-char note (`body_truncated: false`) is a document, not a cut one — a fixed length fallback
 * here mislabelled exactly the longest notes it un-hid. The module keeps its dependency rules (it may not
 * require `brain/`), so BODY_MAX is never imported; the row's OWN declaration is authoritative.
 */
function wasTruncated(row) {
  return parseJsonObject(row && row.metadata_json).body_truncated === true;
}

/**
 * THE DEFAULT RENDERER — exactly what the agent saw: the note projected from the row
 * (`deps.noteProjectionForRow`) then rendered (`deps.deliveredNoteText`), the SAME two calls the other
 * consumer makes. It is a SEAM (`uptakeSection({ renderRecord })`) so the instrument meta-test can pass a mutant
 * renderer and prove the measurement rides the rendered text.
 *
 * @param {object} row
 * @param {{noteProjectionForRow?:Function, deliveredNoteText?:Function}} deps
 * @returns {string}
 */
function defaultRenderRecord(row, deps) {
  if (typeof (deps && deps.noteProjectionForRow) !== 'function') return '';
  if (typeof deps.deliveredNoteText !== 'function') return '';
  const projection = deps.noteProjectionForRow(row);
  return projection ? deps.deliveredNoteText(projection) : '';
}

/**
 * The `in_index` stratum: does the note's memory-file stem appear in the `MEMORY.md` of the SAME
 * project memory directory the note was imported from? A read-only FILE read; `unknown` when the row is
 * not a native memory-file row, carries no file path, or that `MEMORY.md` is not on this machine.
 *
 * @param {object} row
 * @returns {'yes'|'no'|'unknown'}
 */
function inIndexOf(row) {
  if (!row || row.extraction_method !== MEMORY_FILE_EXTRACTION) return 'unknown';
  const file = parseJsonObject(row.metadata_json).file;
  if (typeof file !== 'string' || !file) return 'unknown';
  let text = null;
  try {
    text = fs.readFileSync(path.join(path.dirname(file), CLAUDE_INDEX), 'utf8');
  } catch {
    text = null; // REPORT: the index is not on this machine — the stratum is unknown, never a false `no`
  }
  if (text === null) return 'unknown';
  const stem = path.basename(file).replace(/\.md$/i, '');
  return text.includes(stem) ? 'yes' : 'no';
}

// ── the local action reader (the turn's reply + tool-call inputs) ─────────────────────────────────

/**
 * A scanner for the shared `foldTurn` state machine that collects, for the ONE turn whose `promptId`
 * the state names, every assistant text block and every `tool_use` input. It mirrors
 * `memory-injection-turn.js`'s own phase transitions exactly (search -> turn -> done), so the boundary
 * it stops at is the production reader's boundary.
 */
function makeActionScan(acc) {
  return function scan(line, state) {
    const text = line.trim();
    if (!text) return;
    let entry = null;
    try {
      entry = JSON.parse(text);
    } catch {
      return; // expected: a malformed/truncated JSONL record is skipped — one bad line never fails the read
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;
    if (entry.type === 'user') {
      const toolResult = isToolResultEntry(entry);
      const promptId = typeof entry.promptId === 'string' ? entry.promptId : '';
      if (state.phase === 'search') {
        if (promptId && promptId === state.promptId && !toolResult) state.phase = 'turn';
        return;
      }
      if (toolResult) return;
      if (promptId !== state.promptId) state.phase = 'done';
      return;
    }
    if (entry.type !== 'assistant' || state.phase !== 'turn') return;
    const content = entry && entry.message ? entry.message.content : undefined;
    if (typeof content === 'string') { acc.text.push(content); return; }
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text' && typeof block.text === 'string') acc.text.push(block.text);
      else if (block.type === 'tool_use') acc.tools.push({ name: block.name || '', input: block.input === undefined ? null : block.input });
    }
  };
}

/** Resolve a ledger `session_id` to its provider transcript path, read-only, or ''. */
function resolveTranscriptPath(ctmDb, sessionId) {
  if (!ctmDb || !sessionId) return '';
  try {
    const found = ctmDb.prepare(`SELECT jsonl_path FROM ${TRANSCRIPT_TABLE} WHERE agent_session_id = ? OR ctm_session_id = ? LIMIT 1`)
      .get(String(sessionId), String(sessionId));
    return found && found.jsonl_path ? String(found.jsonl_path) : '';
  } catch {
    return ''; // REPORT: no transcript_files table -> transcript_unavailable
  }
}

/**
 * Read the ACTION text of ONE turn: every assistant text block plus every tool-call input, bounded by
 * the production reader's own locate/fold primitives and stopped at the turn's boundary. Never throws;
 * returns `{ ok, reason, tools, text }` where `ok:false` means the action text could not be read.
 */
async function readTurnActions({ transcriptPath, promptId } = {}) {
  const acc = { tools: [], text: [] };
  const turnKey = String(promptId || '');
  if (!transcriptPath || !turnKey) return { ok: false, reason: 'turn_not_found', ...acc };
  const state = { promptId: turnKey, phase: 'search' };
  try {
    const stat = await statTranscript(transcriptPath, {});
    if (!stat || !stat.exists) return { ok: false, reason: 'transcript_unavailable', ...acc };
    const size = Math.max(0, Number(stat.size) || 0);
    let start = 0;
    if (size > MAX_TRANSCRIPT_BYTES) {
      const located = await locateTurnStart({
        filePath: transcriptPath, turnKey, size,
        chunkBytes: SEARCH_CHUNK_BYTES, maxSearchBytes: MAX_SEARCH_BYTES, readRange: readTranscriptRange,
      });
      if (located.kind !== 'found') {
        return { ok: false, reason: located.kind === 'not_found' ? 'turn_not_found' : 'turn_beyond_scan', ...acc };
      }
      start = await lineStartForOffset(transcriptPath, located.hitOffset, readTranscriptRange);
    }
    await foldTurn({
      filePath: transcriptPath, start, cap: MAX_TRANSCRIPT_BYTES, state,
      openStream: createTranscriptReadStream, scan: makeActionScan(acc),
    });
  } catch {
    return { ok: false, reason: 'transcript_unavailable', ...acc };
  }
  if (state.phase === 'search') return { ok: false, reason: 'turn_not_found', ...acc };
  return { ok: true, reason: null, ...acc };
}

/** The serialised action text of a turn: its assistant prose plus its tool-call inputs as JSON. */
function actionTextOf({ text = [], tools = [] } = {}) {
  return [Array.isArray(text) ? text.join('\n') : '', JSON.stringify(Array.isArray(tools) ? tools : [])].join('\n');
}

// ── the population ───────────────────────────────────────────────────────────────────────────────

/** The ledger rows of the window, mapped to the CTM wire shape through the injected mapper. */
function readLedgerRows(ctmDb, sinceMs, untilMs, deps) {
  const rows = ctmDb.prepare('SELECT * FROM memory_injections WHERE at_ms >= ? AND at_ms < ? ORDER BY at_ms ASC')
    .all(sinceMs, untilMs);
  return rows.map((row) => deps.ledgerRowToWire(row));
}

/**
 * Build the section's population: every TREATMENT (`inject`/`delivered`) and CONTROL
 * (`shadow`/`selected`) ledger row in the window, each of its note ids resolved to a projectable note,
 * as `(row, note)` units carrying the rendered record text and the note body the measurement needs.
 * Read-only throughout. `readNote(id)` supplies a raw `knowledge` row — the caller keeps that SQL, so
 * no raw knowledge-table read is added to lib/ (see tests/knowledge-read-bounds.test.js).
 *
 * @returns {{ units:Array<object>, skips:object }}
 */
function collectUnits({ ledgerRows, readNote, sinceMs, untilMs, renderRecord, deps }) {
  const rows = (Array.isArray(ledgerRows) ? ledgerRows : [])
    .filter((row) => row && Number(row.at_ms) >= sinceMs && Number(row.at_ms) < untilMs)
    .sort((a, b) => (Number(a.at_ms) || 0) - (Number(b.at_ms) || 0));
  const skips = { other_arm_or_outcome: 0, no_note_ids: 0, note_missing: 0, not_projectable: 0 };
  const noteCache = new Map();
  const units = [];
  for (const row of rows) {
    const arm = leaf.armOf(row);
    if (!arm) { skips.other_arm_or_outcome += 1; continue; }
    const ids = Array.isArray(row.note_ids) ? row.note_ids.map(String).filter(Boolean) : [];
    if (!ids.length) { skips.no_note_ids += 1; continue; }
    for (const id of ids) {
      if (!noteCache.has(id)) {
        let noteRow = null;
        try {
          noteRow = readNote(id) || null;
        } catch {
          noteRow = null; // REPORT: an unreadable store is a missing note — the unit is skipped, never guessed
        }
        noteCache.set(id, noteRow);
      }
      const noteRow = noteCache.get(id);
      if (!noteRow) { skips.note_missing += 1; continue; }
      const recordText = renderRecord(noteRow);
      if (typeof recordText !== 'string' || !recordText) { skips.not_projectable += 1; continue; }
      units.push({
        receiptId: String(row.receipt_id || ''),
        noteId: id,
        sessionId: String(row.session_id || ''),
        promptId: String(row.prompt_id || ''),
        client: String(row.client || ''),
        atMs: Number(row.at_ms) || 0,
        arm,
        kind: noteKind(noteRow),
        recordText,
        bodyText: noteBodyOf(noteRow, deps),
        summaryText: summaryOf(noteRow),
        truncated: wasTruncated(noteRow),
        inIndex: inIndexOf(noteRow),
        ageBucket: ageBucketOf(noteRow.first_seen, Number(row.at_ms) || 0),
      });
    }
  }
  return { units, skips };
}

// ── the judge + recall reads ─────────────────────────────────────────────────────────────────────

/** The latest judge verdict per `(receipt, note)` for the window's receipts, as a map. */
function loadJudgments(brainDb, receipts) {
  const out = new Map();
  const list = [...new Set((Array.isArray(receipts) ? receipts : []).filter(Boolean))];
  for (let i = 0; i < list.length; i += ID_CHUNK) {
    const chunk = list.slice(i, i + ID_CHUNK);
    const ph = chunk.map(() => '?').join(',');
    try {
      const rows = brainDb.prepare(
        `SELECT receipt_id, note_id, relevance, usage, rubric_version FROM memory_judgments
         WHERE judge = 'model' AND receipt_id IN (${ph})`,
      ).all(...chunk);
      for (const row of rows) {
        if (!row || !row.receipt_id) continue;
        out.set(`${row.receipt_id}\u0000${row.note_id}`, {
          relevance: typeof row.relevance === 'string' ? row.relevance : null,
          usage: typeof row.usage === 'string' ? row.usage : null,
          rubric_version: Number(row.rubric_version) || 0,
        });
      }
    } catch {
      // REPORT: no memory_judgments table -> no verdicts; every TREATMENT unit reads as `unknown`
      break;
    }
  }
  return out;
}

/** Automatic `memda_memory_recall` calls per UTC day in the window (the "always declines" input). */
function loadAutomaticRecalls(brainDb, sinceMs, untilMs) {
  const out = [];
  try {
    const rows = brainDb.prepare(
      `SELECT day, SUM(calls) AS calls FROM mcp_tool_outcomes
       WHERE tool = 'memda_memory_recall' AND surface = 'automatic' AND day >= ? AND day <= ?
       GROUP BY day ORDER BY day ASC`,
    ).all(utcDay(sinceMs), utcDay(untilMs));
    for (const row of rows) out.push({ day: String(row.day), calls: Number(row.calls) || 0 });
  } catch {
    return []; // REPORT: no mcp_tool_outcomes table -> the recall rule cannot fire (reported as 0)
  }
  return out;
}

// ── the measurement ─────────────────────────────────────────────────────────────────────────────

/**
 * Measure ONE unit from its already-read turn and action fold: build the token sets from the RENDERED
 * record text and record the uptake, the pull flag and the turn source. A unit with no readable turn is
 * returned with `readable:false` and its own reason — counted, never dropped.
 */
function measureUnit({ unit, turn, actions }) {
  const common = {
    // `noteId` rides with the row: `by_verdict` and `judge_agreement` key the judge's own rows on
    // `(receipt, note)` — a unit row without its note id can only ever read as un-judged.
    receipt: unit.receiptId, noteId: unit.noteId, arm: unit.arm, kind: unit.kind,
    stratum: stratumOf(unit), atMs: unit.atMs,
    inIndex: unit.inIndex, summaryCut: yesNo(summaryCut(unit.summaryText)),
    truncated: yesNo(unit.truncated), ageBucket: unit.ageBucket,
  };
  if (!turn || turn.error || typeof turn.prompt_text !== 'string') {
    return {
      ...common,
      readable: false, turn_source: TURN_SOURCE_UNREADABLE, unreadable_reason: (turn && turn.error) || 'no_turn',
      r_hit: false, b_hit: false, r_count: 0, b_count: 0, pull_memory: false,
    };
  }
  const hasActions = Boolean(actions && actions.ok === true);
  const actionText = hasActions ? actionTextOf(actions) : String(turn.reply_text || '');
  const measured = measureUnitUptake({
    recordText: unit.recordText, bodyText: unit.bodyText, promptText: turn.prompt_text, actionText,
  });
  return {
    ...common,
    readable: true,
    turn_source: hasActions ? TURN_SOURCE_FULL : TURN_SOURCE_REPLY_ONLY,
    ...measured,
    pull_memory: hasActions
      ? actions.tools.some((call) => isMemoryPullCall(call && call.name, call && call.input))
      : false,
  };
}

/** The turn reader (injected, or the production local reader over the SAME ledger file), plus cleanup. */
function createReadContext(ctmDb, deps, readTurn) {
  if (typeof readTurn === 'function') return { read: readTurn, close: null };
  if (typeof deps.createLocalTurnReader !== 'function') {
    return { read: async () => ({ turn: { error: 'reader_unavailable' }, actions: null }), close: null };
  }
  const reader = deps.createLocalTurnReader({ ledgerPath: ctmDb.name });
  return {
    read: async (unit) => {
      const turn = await reader.getInjectionTurn({ receiptId: unit.receiptId });
      const actions = await readTurnActions({
        transcriptPath: resolveTranscriptPath(ctmDb, unit.sessionId), promptId: unit.promptId,
      });
      return { turn, actions };
    },
    close: () => reader.close(),
  };
}

/** Measure every selected unit, caching one turn/action read per receipt. */
async function measureAll({ selected, ctx }) {
  const cache = new Map();
  const rows = [];
  for (const unit of selected) {
    if (!cache.has(unit.receiptId)) {
      let read = null;
      try {
        read = await ctx.read(unit);
      } catch {
        read = { turn: { error: 'reader_threw' }, actions: null }; // REPORT: a throwing reader is an unreadable turn
      }
      cache.set(unit.receiptId, read || {});
    }
    const read = cache.get(unit.receiptId);
    rows.push(measureUnit({ unit, turn: read.turn, actions: read.actions }));
  }
  return rows;
}

// ── aggregation ──────────────────────────────────────────────────────────────────────────────────

/**
 * ONE Wilson result on the SECTION's one scale. The shared leaf's `wilsonRate` returns `ci` as PERCENT
 * (its other caller prints that pair and its test pins it), while `rate` is a fraction. The
 * conversion happens HERE, at the section boundary and nowhere else, so every `ci` the section publishes
 * can be read against the `rate` beside it. (`round4` keeps the 4 dp the rest of the section uses.)
 */
function fractionCi(wilson) {
  if (!wilson || !wilson.ci) return wilson;
  return { ...wilson, ci: { lo: round4(wilson.ci.lo / 100), hi: round4(wilson.ci.hi / 100) } };
}

/** One arm's public shape: counts and the R-/B-uptake rates with Wilson CIs over its READABLE units. */
function armBlock(rows, arm, instrument) {
  const summary = instrument.armSummary(rows, arm);
  return {
    n: summary.n,
    readable: summary.readable,
    unreadable: summary.unreadable,
    r_uptake: fractionCi(summary.r_uptake),
    b_uptake: fractionCi(summary.b_uptake),
  };
}

/** A `{n, r_uptake}` cell of a stratum (the rate over that cell's READABLE units). */
function cell(rows, instrument) {
  const readable = rows.filter((row) => row.readable === true);
  return {
    n: rows.length,
    r_uptake: fractionCi(instrument.wilsonRate(readable.filter((row) => row.r_hit === true).length, readable.length)),
  };
}

/** The `by_stratum` block: every stratum cell of the TREATMENT arm, each a `{n, r_uptake}`. */
function byStratum(treatment, instrument) {
  const of = (predicate) => cell(treatment.filter(predicate), instrument);
  const index = {};
  for (const value of INDEX_VALUES) index[value] = of((row) => row.inIndex === value);
  const summary = {};
  for (const value of YES_NO) summary[value] = of((row) => row.summaryCut === value);
  const truncated = {};
  for (const value of YES_NO) truncated[value] = of((row) => row.truncated === value);
  const ages = {};
  for (const bucket of AGE_BUCKETS) ages[bucket] = of((row) => row.ageBucket === bucket);
  return { in_index: index, summary_cut: summary, was_truncated: truncated, age_bucket: ages };
}

/** The `by_verdict` block: the TREATMENT arm split by the judge's latest relevance bucket. */
function byVerdict(treatment, judgments, instrument) {
  const out = {};
  for (const bucket of [...VERDICTS, VERDICT_UNKNOWN]) {
    const rows = treatment.filter((row) => {
      const judged = judgments.get(`${row.receipt}\u0000${row.noteId}`) || {};
      return verdictBucket({ verdict: judged.relevance }) === bucket;
    });
    out[bucket] = cell(rows, instrument);
  }
  return out;
}

/**
 * The `judge_agreement` 2×2: over DELIVERED units whose judge row carries
 * `rubric_version >= AGREEMENT_MIN_RUBRIC`, count the four cells of {model-free uptake} × {judge = used}.
 */
function judgeAgreement(treatment, judgments) {
  const cells = { both_used: 0, uptake_only: 0, judge_only: 0, neither: 0, n: 0 };
  for (const row of treatment) {
    const judged = judgments.get(`${row.receipt}\u0000${row.noteId}`);
    if (!judged || judged.rubric_version < AGREEMENT_MIN_RUBRIC) continue;
    cells.n += 1;
    const uptake = row.readable === true && row.r_hit === true;
    const judgeUsed = judged.usage === JUDGE_USED;
    if (uptake && judgeUsed) cells.both_used += 1;
    else if (uptake) cells.uptake_only += 1;
    else if (judgeUsed) cells.judge_only += 1;
    else cells.neither += 1;
  }
  return cells;
}

/** The explicit-pull tallies per arm: distinct turns, and the turns that carried a pull. */
function pullBlock(rows, arm) {
  const list = rows.filter((row) => row.arm === arm);
  const turns = new Set(list.map((row) => String(row.receipt || '')));
  const pulled = new Set(list.filter((row) => row.pull_memory === true).map((row) => String(row.receipt || '')));
  return { turns: turns.size, turns_with_pull: pulled.size };
}

/** One arm's unit count, READABLE count and R-hit count over a row list — the diff's own denominators. */
function armCounts(rows, arm) {
  const list = (Array.isArray(rows) ? rows : []).filter((row) => row && row.arm === arm);
  const readable = list.filter((row) => row.readable === true);
  return { n: list.length, readable: readable.length, hit: readable.filter((row) => row.r_hit === true).length };
}

/**
 * The R-uptake difference over PAIRED UTC days ONLY. Pooling days where the
 * control arm is ABSENT with days where both arms exist is a Simpson-type era confound: where the shadow
 * (control) arm came into being partway through the window, the early days carry treatment units and
 * NO control units, and a pooled diff inherits their different regime — over a short window that
 * flips the headline's sign. This restricts the diff — and ONLY the diff — to days where BOTH arms carry
 * at least one unit; `arms.*` stays the whole-window total, unchanged. An empty paired set is an explicit
 * null diff (`{diff:null, se:null, lo:null, hi:null, paired_days:0, …}`), never a 0 that reads as "no
 * difference". `treatment_n` / `control_n` are the UNITS each arm contributes on the paired days.
 *
 * @param {Array<object>} rows  the measured per-unit rows (`arm`, `readable`, `r_hit`, `atMs`)
 * @param {{twoProportionDiff:Function}} instrument  the leaf instrument
 * @returns {{diff:number|null, se:number|null, lo:number|null, hi:number|null,
 *            paired_days:number, treatment_n:number, control_n:number}}
 */
function pairedDiff(rows, instrument) {
  const list = Array.isArray(rows) ? rows : [];
  const perDay = new Map();
  for (const row of list) {
    const day = utcDay(row.atMs);
    if (!perDay.has(day)) perDay.set(day, { t: 0, c: 0 });
    if (row.arm === ARM_TREATMENT) perDay.get(day).t += 1;
    else if (row.arm === ARM_CONTROL) perDay.get(day).c += 1;
  }
  const paired = new Set(
    [...perDay.entries()].filter(([, count]) => count.t > 0 && count.c > 0).map(([day]) => day),
  );
  const pairedRows = list.filter((row) => paired.has(utcDay(row.atMs)));
  const t = armCounts(pairedRows, ARM_TREATMENT);
  const c = armCounts(pairedRows, ARM_CONTROL);
  const d = instrument.twoProportionDiff(t.hit, t.readable, c.hit, c.readable);
  return {
    diff: round4(d.diff), se: round4(d.se), lo: round4(d.lo), hi: round4(d.hi),
    paired_days: paired.size, treatment_n: t.n, control_n: c.n,
  };
}

/** The per-UTC-day arm rates the floor reads (and the report prints). */
function dailyBlocks(rows, sinceMs, untilMs) {
  const days = [];
  for (let at = Math.floor(sinceMs / DAY_MS) * DAY_MS; at < untilMs; at += DAY_MS) days.push(utcDay(at));
  const byDay = (arm) => {
    const out = new Map();
    for (const row of rows.filter((r) => r.arm === arm)) {
      const day = utcDay(row.atMs);
      if (!out.has(day)) out.set(day, []);
      out.get(day).push(row);
    }
    return out;
  };
  const rateOf = (list) => {
    const readable = (list || []).filter((row) => row.readable === true);
    if (!readable.length) return null;
    return readable.filter((row) => row.r_hit === true).length / readable.length;
  };
  const t = byDay(ARM_TREATMENT);
  const c = byDay(ARM_CONTROL);
  return days.map((day) => ({
    day,
    treatment: { n: (t.get(day) || []).length, r_rate: rateOf(t.get(day)) },
    control: { n: (c.get(day) || []).length, r_rate: rateOf(c.get(day)) },
  }));
}

// ── the section ──────────────────────────────────────────────────────────────────────────────────

/** Group the units by receipt, in sorted order — a turn is read whole, never half. */
function receiptGroups(units) {
  const groups = new Map();
  for (const unit of sortUnits(units)) {
    if (!groups.has(unit.receiptId)) groups.set(unit.receiptId, []);
    groups.get(unit.receiptId).push(unit);
  }
  return [...groups.values()];
}

/**
 * The measured selection, under TWO deterministic caps, in order: at most `maxUnits` units (the brief's
 * `maxUnits`) and at most `maxTurns` distinct turns (a turn read folds a provider transcript, ~100 ms,
 * so the section's one expensive operation is bounded on its own axis). A cap that does not bite leaves
 * the population whole; one that does draws the SAME deterministic stratified sample the leaf provides, so
 * the selection depends only on the units and the seed. Whole receipts are kept together.
 */
function selectUnits(units, { maxUnits = MAX_UNITS, maxTurns = MAX_TURNS } = {}, instrument) {
  const all = sortUnits(units);
  let groups = receiptGroups(all);
  const turnsTotal = groups.length;
  if (groups.length > maxTurns) {
    const draw = instrument.stratifiedDraw(
      groups.map((group) => ({ ...group[0], units: group })),
      { rate: maxTurns / groups.length, seed: leaf.UPTAKE_SEED },
    );
    groups = draw.selected.map((group) => group.units);
  }
  let picked = groups.flat();
  if (picked.length > maxUnits) {
    picked = instrument.stratifiedDraw(picked, { rate: maxUnits / picked.length, seed: leaf.UPTAKE_SEED }).selected;
  }
  const selected = sortUnits(picked);
  return {
    selected,
    units_total: all.length,
    turns_total: turnsTotal,
    turns_read: new Set(selected.map((unit) => unit.receiptId)).size,
  };
}

/**
 * Build the `uptake` section over the window. Reads the CTM ledger (`ctmDb`) and the brain (`brainDb`)
 * read-only; every turn is read through the production local reader (or an injected `readTurn`) and every
 * record through `renderRecord` (default: the renderer `deps` supplies).
 *
 * @param {{ ctmDb:object, brainDb:object, sinceMs:number, untilMs:number, deps:object,
 *           renderRecord?:Function, readTurn?:Function, readNote?:Function, maxUnits?:number }} input
 * @returns {Promise<object>}
 */
async function uptakeSection({
  ctmDb, brainDb, sinceMs, untilMs, deps, renderRecord, readTurn, readNote,
  maxUnits = MAX_UNITS, maxTurns = MAX_TURNS,
} = {}) {
  if (!ctmDb || !brainDb) return { unavailable: 'missing' };
  if (!deps || typeof deps !== 'object') return { unavailable: 'deps_missing' };
  if (typeof readNote !== 'function') return { unavailable: 'read_note_missing' };
  const instrument = leaf.createInstrument({
    mulberry32: deps.mulberry32, wilsonInterval: deps.wilsonInterval, wilsonZ: deps.wilsonZ,
  });
  const render = typeof renderRecord === 'function' ? renderRecord : (row) => defaultRenderRecord(row, deps);
  const ctx = createReadContext(ctmDb, deps, readTurn);
  let rows;
  let sampled;
  try {
    const ledgerRows = readLedgerRows(ctmDb, sinceMs, untilMs, deps);
    const { units } = collectUnits({ ledgerRows, readNote, sinceMs, untilMs, renderRecord: render, deps });
    const picked = selectUnits(units, { maxUnits, maxTurns }, instrument);
    sampled = {
      units_total: picked.units_total, units_used: picked.selected.length,
      turns_total: picked.turns_total, turns_read: picked.turns_read,
    };
    rows = await measureAll({ selected: picked.selected, ctx });
  } finally {
    if (ctx.close) { try { ctx.close(); } catch { /* expected: teardown of an already-closed handle */ } }
  }
  const treatment = rows.filter((row) => row.arm === ARM_TREATMENT);
  const control = rows.filter((row) => row.arm === ARM_CONTROL);
  const judgments = loadJudgments(brainDb, treatment.map((row) => row.receipt));
  const recalls = loadAutomaticRecalls(brainDb, sinceMs, untilMs);
  const days = dailyBlocks(rows, sinceMs, untilMs);
  return {
    window: { since: new Date(sinceMs).toISOString(), until: new Date(untilMs).toISOString() },
    observational: true,
    arms: {
      [ARM_TREATMENT]: armBlock(rows, ARM_TREATMENT, instrument),
      [ARM_CONTROL]: armBlock(rows, ARM_CONTROL, instrument),
    },
    // The headline difference is over PAIRED days only — `arms.*` above stays the whole-window total.
    diff_r_treatment_minus_control: pairedDiff(rows, instrument),
    by_verdict: byVerdict(treatment, judgments, instrument),
    by_stratum: byStratum(treatment, instrument),
    judge_agreement: judgeAgreement(treatment, judgments),
    pull: { [ARM_TREATMENT]: pullBlock(rows, ARM_TREATMENT), [ARM_CONTROL]: pullBlock(rows, ARM_CONTROL) },
    daily: days,
    floor: floorStatus({ days, recalls }),
    sampled,
  };
}

// ── the text printer ─────────────────────────────────────────────────────────────────────────────

/**
 * A rate as `hit/n pct% [lo,hi]`, or an em dash on an empty denominator. The section carries `ci` on the
 * `rate` scale (a fraction — see `fractionCi`), and this printer renders BOTH the point estimate and the
 * interval as percent, so the bracket can never be read as a fraction against the `%` beside it.
 */
function rateText(rate) {
  if (!rate || rate.rate === null) return '—';
  // `ci` is on the `rate` scale (a fraction — see `fractionCi`); the bracket is printed as percent to
  // match the `%` beside it.
  const ci = rate.ci ? `[${(rate.ci.lo * 100).toFixed(1)},${(rate.ci.hi * 100).toFixed(1)}]` : '—';
  return `${rate.hit}/${rate.n} ${(rate.rate * 100).toFixed(1)}% ${ci}`;
}

/**
 * A rate DIFFERENCE in percentage POINTS, signed (e.g. `+75.0`, `-10.0`), or an em dash on a null. Every
 * other number this printer renders as `%` is a RATE; a difference of two rates shares the percent scale
 * but is a difference, so it is spelled `pts` — mixing a fraction (`0.75`) into a line whose neighbours read
 * `75.0%` is exactly the unit confusion this printer guards against. The section's JSON keeps `diff`/`lo`/`hi` as
 * FRACTIONS (`fractionCi`/`round4`); the conversion happens here, once, only for the text line.
 */
function pointsText(value) {
  if (value === null || value === undefined) return '—';
  return `${value >= 0 ? '+' : ''}${(value * 100).toFixed(1)}`;
}

/**
 * The `uptake` block for `renderText`. OBSERVATIONAL and, when the floor fires, the ALARM line comes
 * FIRST in the section. Counts and rates only — never a note, prompt or reply text.
 */
function renderUptake(section, { NOT_RECORDED, formatTable }) {
  if (!section || section.unavailable) {
    return [`  unavailable: ${section && section.unavailable ? section.unavailable : NOT_RECORDED}`];
  }
  const out = [];
  if (section.floor && section.floor.alarm) out.push(`  ALARM: uptake floor — ${section.floor.reason}`);
  out.push(`  observational: ${section.observational === true} (shadow control — not randomised; no causal claim)`);
  out.push(`  window: ${section.window.since} .. ${section.window.until}`);
  out.push(`  sampled: ${section.sampled.units_used}/${section.sampled.units_total} units from ${section.sampled.turns_read}/${section.sampled.turns_total} turns`);
  out.push(formatTable(['arm', 'n', 'readable', 'unreadable', 'R-uptake', 'B-uptake'],
    ARMS.map((arm) => {
      const a = section.arms[arm];
      return [arm, a.n, a.readable, a.unreadable, rateText(a.r_uptake), rateText(a.b_uptake)];
    })));
  const d = section.diff_r_treatment_minus_control;
  // The difference is over PAIRED days only (see `pairedDiff`); name the count so a small paired set
  // cannot be read as a whole-window result, and say so plainly when there is no paired day at all. The
  // difference and its interval print in PERCENTAGE POINTS (`pointsText`) — the same scale as the `%`
  // rates beside them, never the raw fraction the JSON carries.
  out.push(d.paired_days > 0
    ? `  R-uptake difference (treatment - control): ${d.diff === null ? '—' : `${pointsText(d.diff)} pts`} 95% CI [${pointsText(d.lo)}, ${pointsText(d.hi)}] over ${d.paired_days} paired days (unpooled two-proportion)`
    : '  R-uptake difference (treatment - control): no paired days (control arm absent)');
  // `n` is the verdict's unit COUNT and the rate beside it is over its READABLE units, so the two are
  // printed apart (`relevant=13 1/13 7.7% [1.4,33.3]`) rather than as one ambiguous `13/1/13` run.
  out.push(`  by verdict: ${Object.entries(section.by_verdict).map(([k, v]) => `${k}=${v.n} ${rateText(v.r_uptake)}`).join(' ')}`);
  out.push(`  judge agreement (rubric>=${AGREEMENT_MIN_RUBRIC}): ${JSON.stringify(section.judge_agreement)}`);
  out.push(`  pull turns: treatment=${section.pull.treatment.turns_with_pull}/${section.pull.treatment.turns} control=${section.pull.control.turns_with_pull}/${section.pull.control.turns}`);
  out.push(`  floor: status=${section.floor.status} alarm=${section.floor.alarm}${section.floor.reason ? ` reason=${section.floor.reason}` : ''}`);
  return out;
}

module.exports = {
  AGREEMENT_MIN_RUBRIC, JUDGE_USED, CLAUDE_INDEX, TRANSCRIPT_TABLE, ID_CHUNK,
  MAX_TURNS,
  head, parseJsonObject, noteBodyOf, summaryOf, wasTruncated, defaultRenderRecord, inIndexOf,
  makeActionScan, resolveTranscriptPath, readTurnActions, actionTextOf,
  readLedgerRows, collectUnits, loadJudgments, loadAutomaticRecalls, measureUnit, measureAll,
  createReadContext, receiptGroups, selectUnits, armBlock, cell, byStratum, byVerdict, judgeAgreement,
  pullBlock, dailyBlocks, armCounts, pairedDiff, uptakeSection, renderUptake, rateText, pointsText,
};
