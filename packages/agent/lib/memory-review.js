'use strict';

// The
// `--review` mode of the memory-usage report — the developer's on-demand review loop.
//
// It lives in this SIBLING module rather than in bin/memory-usage-report.js for the same reason
// lib/memory-report-health.js and lib/memory-report-effectiveness.js do: the report
// file keeps a thin call site and its `renderText` (a ratcheted function, lint:file-size) does not
// grow. The report parses `--review`, performs the ONE CTM ledger read and the ONE replication read
// here, and prints what this module returns.
//
// Three things, in the order the review prints them:
//   1. checks   Silent-failure checks, first lines of the output, per machine: (a) automatic recall
//                attempted in the last 24 h but nothing delivered; (b) member reads in the last 24 h
//                that returned 0 notes from every member; (c) replication stalled; (d) the
//                `memory-judge` loop has not run in 24 h. A check NEVER prints PASS without traffic
//                in its window — no traffic is `NO-DATA`.
//   2. deltas   Week over week (last 7 days vs the 7 before), from existing day/time-bucketed rows
//                only. Each metric is `{current, previous, change}`; a MISSING source is
//                `{current:null, previous:null, change:null, unavailable:<reason>}` — never 0.
//   3. outliers Ids and counts only, never text: the noisiest notes, the never-returned
//                eligible notes, the receipts the agent should read through the turn route, and the
//                non-ok automatic-recall outcomes.
//
// READ-ONLY. The brain is opened by the caller with better-sqlite3 `{readonly:true}` and
// this module only issues plain SELECTs through that handle; the CTM side is one loopback GET of the
// injection ledger. Nothing here writes a database, and nothing here carries memory CONTENT — every
// value printed is an id already stored in a ledger, or a count (the privacy meta-test seeds
// marker text and finds it in no field).
//
// The ledgers are machine-local: this report never dials another machine; the `memory-review`
// skill fans out over the pool with hub_exec and merges.

const fs = require('node:fs');

const { precisionOf, utilizationOf } = require('./memory-report-effectiveness');
// The never-returned `knowledge` reads below live in the storage layer and are injected with
// this module's own handle — tests/knowledge-read-bounds.test.js keeps raw `knowledge` SQL out of lib/.
const createMemoryReviewNoteReads = require('@memda/shared/memory-review-note-reads');

const NOT_RECORDED = 'not recorded';
const DAY_MS = 86400000;
const RECALL_TOOL = 'memda_memory_recall';
const AUTO_SURFACE = 'automatic';
// The recall corpus the coverage/never-returned question is about — the two extraction methods the
// `exposure` and `store_health` sections already count, so the three cannot drift.
const RECALL_EXTRACTION_METHODS = Object.freeze(['agent-memory', 'memory-file']);
// The `explicit_reads` tool family (bin/memory-usage-report.js MEMORY_READ_TOOLS), plus the automatic
// recall tool: "the recall tools" the delta counts calls by outcome for.
const DEFAULT_READ_TOOLS = Object.freeze([
  RECALL_TOOL,
  'search_memories',
  'memda_lookup_context',
  'memda_context_hint',
  'ask_memda',
  'entity_search',
  'knowledge_query',
  'knowledge_timeline',
  'memda_user_profile',
  'memda_writing_pack',
  'memda_memory_read',
  'memda_search_sessions',
  'memda_get_session',
]);

// The CTM injection ledger route (`memory_injections`) — the SAME
// route lib/memory-report-health.js pages for `injection_cost`.
const INJECTIONS_PATH = '/api/agent-memory/injections';
const INJECTIONS_PAGE_LIMIT = 200;
const INJECTIONS_MAX_PAGES = 50;
// One short read of a LOCAL service; a refused connection answers immediately and a hung one is
// abandoned well inside a human's patience for a report.
const CTM_READ_TIMEOUT_MS = 1500;
// The loop whose checkpoint check (d) reads (memory/memory-judge.js CHECKPOINT).
const JUDGE_CHECKPOINT = 'memory-judge';
const JUDGE_TABLE = 'memory_judgments';
const NOISY_LIMIT = 10;
const UTILITY_PROPOSAL_LIMIT = 10;
// The utility pass's two code defaults, repeated here rather than imported —
// dependency-lint's `shared-memda` ladder lets `packages/agent/lib` import only `packages/shared/**` and
// `packages/agent/lib/**`, and `memory/claim-utility.js` is a memda-level module. The arithmetic itself is
// NOT repeated: it arrives through the one injected seam `deps.claimUtility` (see `utilityBlock`).
const UTILITY_MIN_JUDGED = 10;
const UTILITY_RETIRE_UPPER_BOUND = 0.5;
const NEVER_RETURNED_LIMIT = 10;
const RECEIPT_LIMIT = 20;
// The planner silent-failure floor and
// share. A machine below the floor is simply not judged ("too few runs"), and the fallback vocabulary
// itself is NEVER copied here — it arrives through the `deps.plannerFallbackOutcomes` seam (see
// `checkPlannerFallback`), so `memory/memory-planner.js`'s Set keeps its one owner.
const PLANNER_FALLBACK_MIN_RUNS = 5;
const PLANNER_FALLBACK_SHARE = 0.9;

// The checks, in render order.
const CHECKS = Object.freeze(['auto_recall_useful', 'member_reads', 'replication', 'judge_ran', 'planner_fallback']);

// --- small helpers ------------------------------------------------------------------------------

/** The UTC day (YYYY-MM-DD) `ms` falls in — the report's own day budget. */
function utcDay(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

/** A finite number, else null. Never a falsy 0 standing in for "no data". */
function numOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** A ledger value as a string; null/undefined become '' (the stores' own empty-value convention). */
function str(value) {
  return value === null || value === undefined ? '' : String(value);
}

/**
 * Nearest-rank percentile over `values` (unsorted ok). An EMPTY set is `null` — never 0, which would
 * read as "the value was zero". Same definition lib/memory-report-health.js exports.
 */
function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

/** The report's own table probe (bin/memory-usage-report.js), used when no `deps.tableExists`. */
function defaultTableExists(db, name) {
  const row = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  return Boolean(row);
}

/** The report's own read-only opener, used when no `deps.openReadonly` was injected. */
function defaultOpenReadonly(dbPath) {
  const Database = require('better-sqlite3');
  return new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 0 });
}

/** Open `source` strictly read-only; a missing/unreadable file is a fixed reason, never a throw. */
function openBrain(source, openReadonly) {
  if (typeof source !== 'string' || source === '') return { db: null, owned: false, reason: 'missing' };
  let stat = null;
  try {
    stat = fs.statSync(source);
  } catch {
    stat = null; // expected: an absent path is simply a missing database, reported not thrown
  }
  if (!stat || !stat.isFile() || stat.size === 0) return { db: null, owned: false, reason: 'missing' };
  try {
    return { db: openReadonly(source), owned: true };
  } catch {
    return { db: null, owned: false, reason: 'open_failed' }; // expected: an unreadable file is reported, never fatal
  }
}

/** `{ id, status, detail }` — the one shape a check line has. */
function check(id, status, detail) {
  return { id, status, detail };
}

/**
 * The delta of one metric. `change` is `current - previous` when BOTH sides are numbers, else
 * null. A MISSING SOURCE never reaches here — its group carries `unavailable` instead.
 */
function delta(current, previous) {
  const c = numOrNull(current);
  const p = numOrNull(previous);
  return { current: c, previous: p, change: c === null || p === null ? null : c - p };
}

/** The delta a MISSING source yields: null on both sides, with the reason — never 0. */
function unavailableDelta(reason) {
  return { current: null, previous: null, change: null, unavailable: reason };
}

// --- checks ------------------------------------------------------------------------------

/** The 24 h automatic-recall counters from the brain's own `mcp_tool_outcomes`, or null if absent. */
function recallTotals24(ctx, day24) {
  if (!ctx.db || !ctx.tableExists(ctx.db, 'mcp_tool_outcomes')) return null;
  const row = ctx.db.prepare(`
    SELECT COALESCE(SUM(calls), 0) AS calls,
           COALESCE(SUM(CASE WHEN outcome = 'ok' THEN calls ELSE 0 END), 0) AS ok
      FROM mcp_tool_outcomes
     WHERE tool = ? AND surface = ? AND day >= ?
  `).get(RECALL_TOOL, AUTO_SURFACE, day24);
  return { calls: Number(row && row.calls) || 0, ok: Number(row && row.ok) || 0 };
}

/** The 24 h CTM attempt SAMPLE from telemetry — only consulted when the brain ledger is absent. */
function ctmAttempts24(ctx, nowMs) {
  const opened = openBrain(ctx.telemetryDb, ctx.openReadonly);
  if (!opened.db) return null;
  try {
    if (!ctx.tableExists(opened.db, 'session_diagnostics')) return null;
    const since = new Date(nowMs - DAY_MS).toISOString();
    const row = opened.db.prepare(`
      SELECT COUNT(*) AS n FROM session_diagnostics
       WHERE event = 'agent-memory-attempt' AND created_at >= ?
    `).get(since);
    return Number(row && row.n) || 0;
  } catch {
    // expected: a telemetry file that cannot be queried has no sample to contribute — the check falls
    // back to NO-DATA rather than inventing a zero
    return null;
  } finally {
    if (opened.owned) {
      try {
        opened.db.close();
      } catch {
        // expected: the read is finished; a handle that will not close has nothing left to release
      }
    }
  }
}

/** Delivered notes in the last 24 h from the CTM injection ledger, or `{reason}` when unreadable. */
function deliveredNotes24(injections, nowMs) {
  if (!injections || injections.ok !== true) {
    return { reason: (injections && injections.reason) || 'missing' };
  }
  const from = nowMs - DAY_MS;
  let notes = 0;
  let rows = 0;
  for (const row of injections.rows || []) {
    if (numOrNull(row && row.at_ms) === null || row.at_ms < from) continue;
    if (str(row.outcome) !== 'delivered') continue;
    rows += 1;
    notes += Array.isArray(row.note_ids) ? row.note_ids.length : 0;
  }
  return { notes, rows };
}

/** (a) Automatic recall ran in 24 h but delivered nothing → FAIL; no attempts at all → NO-DATA. */
function checkAutoRecallUseful(ctx) {
  const day24 = utcDay(ctx.nowMs - DAY_MS);
  const recall = recallTotals24(ctx, day24);
  const sample = recall ? null : ctmAttempts24(ctx, ctx.nowMs);
  const attempts = recall ? recall.calls : sample;
  if (!Number.isFinite(attempts) || attempts === 0) {
    return check('auto_recall_useful', 'NO-DATA', `automatic recall attempts=${attempts === null ? 'unknown' : attempts} in 24h`);
  }
  const ledger = deliveredNotes24(ctx.injections, ctx.nowMs);
  if (ledger.rows !== undefined) {
    if (ledger.rows === 0 || ledger.notes === 0) {
      return check('auto_recall_useful', 'FAIL', `attempts=${attempts} delivered_notes=${ledger.notes} delivered_rows=${ledger.rows}`);
    }
    return check('auto_recall_useful', 'PASS', `attempts=${attempts} delivered_notes=${ledger.notes} delivered_rows=${ledger.rows}`);
  }
  // The ledger could not be read: the brain's own outcome counter is the only evidence left. An `ok`
  // recall is the one outcome that can have delivered notes, so ok=0 is a failure the same way.
  if (recall) {
    const detail = `attempts=${attempts} ok=${recall.ok} delivered_notes=unknown (ctm ledger ${ledger.reason})`;
    return check('auto_recall_useful', recall.ok === 0 ? 'FAIL' : 'PASS', detail);
  }
  return check('auto_recall_useful', 'NO-DATA', `attempts=${attempts} but neither the ctm ledger nor recall outcomes could be read`);
}

/** (b) Member reads in 24 h that returned 0 notes from EVERY member → FAIL; no reads → NO-DATA. */
function checkMemberReads(ctx) {
  const day24 = utcDay(ctx.nowMs - DAY_MS);
  if (!ctx.db || !ctx.tableExists(ctx.db, 'memory_read_member_outcomes')) {
    return check('member_reads', 'NO-DATA', 'memory_read_member_outcomes unavailable in 24h');
  }
  const rows = ctx.db.prepare(`
    SELECT outcome, COALESCE(SUM(calls), 0) AS calls
      FROM memory_read_member_outcomes
     WHERE day >= ?
     GROUP BY outcome
  `).all(day24);
  let reads = 0;
  let ok = 0;
  const byOutcome = {};
  for (const row of rows) {
    const calls = Number(row.calls) || 0;
    reads += calls;
    byOutcome[row.outcome] = calls;
    if (row.outcome === 'ok') ok += calls;
  }
  if (reads === 0) return check('member_reads', 'NO-DATA', 'member reads=0 in 24h');
  const detail = `reads=${reads} ok=${ok} by_outcome=${JSON.stringify(byOutcome)}`;
  // "Every member returned 0 notes" == no successful read anywhere in the window (an `ok` read is
  // the only outcome that carries notes back).
  return check('member_reads', ok === 0 ? 'FAIL' : 'PASS', detail);
}

/** (c) Replication stalled → FAIL; CTM unreachable → NO-DATA. */
function checkReplication(ctx) {
  const read = ctx.ctm && typeof ctx.ctm === 'object' ? ctx.ctm : null;
  if (!read || read.ok !== true) {
    return check('replication', 'NO-DATA', `ctm replication ${(read && read.reason) || 'missing'}`);
  }
  const stalled = Array.isArray(read.stalled) ? read.stalled : [];
  return check('replication', stalled.length > 0 ? 'FAIL' : 'PASS', `stalled=${stalled.length}`);
}

/** (d) The `memory-judge` loop has not run in 24 h → FAIL; no checkpoint ever → NO-DATA. */
function checkJudgeRan(ctx) {
  const flagNote = 'flag MEMDA_MEMORY_JUDGE not readable from the report; the daemon owns it';
  if (!ctx.db || !ctx.tableExists(ctx.db, 'loop_checkpoints')) {
    return check('judge_ran', 'NO-DATA', `loop_checkpoints unavailable (${flagNote})`);
  }
  const row = ctx.db.prepare('SELECT last_run_at FROM loop_checkpoints WHERE loop_name = ?').get(JUDGE_CHECKPOINT);
  if (!row || !row.last_run_at) return check('judge_ran', 'NO-DATA', `no ${JUDGE_CHECKPOINT} checkpoint ever (${flagNote})`);
  const atMs = Date.parse(row.last_run_at);
  if (!Number.isFinite(atMs)) return check('judge_ran', 'NO-DATA', `unparsable last_run_at=${row.last_run_at} (${flagNote})`);
  const ageH = Math.round(((ctx.nowMs - atMs) / 3600000) * 10) / 10;
  const detail = `last_run_at=${row.last_run_at} age_h=${ageH} (${flagNote})`;
  return check('judge_ran', ctx.nowMs - atMs > DAY_MS ? 'FAIL' : 'PASS', detail);
}

/**
 * (e) the planner ran at least
 * `PLANNER_FALLBACK_MIN_RUNS` times in the last 24 h and `PLANNER_FALLBACK_SHARE` or more of those
 * outcomes are fallbacks → the machine's automatic memory delivers nothing → FAIL. Fewer runs, or a
 * lower share, is PASS; no runs at all is NO-DATA. Only COUNTS are reported — never a query, a plan or
 * a note.
 *
 * The fallback vocabulary arrives through `deps.plannerFallbackOutcomes`; this module must NOT import
 * `memory/memory-planner.js` (dependency-lint's `shared-memda` ladder lets `packages/agent/lib` import only
 * `packages/shared/**` and `packages/agent/lib/**`), so its `FALLBACK_ABSTAIN_OUTCOMES` Set is passed in by bin/ — the
 * ONE owner of that list — exactly like `claimUtility`. Without the seam the check cannot judge a share
 * and is NO-DATA rather than a guess.
 */
function checkPlannerFallback(ctx) {
  const outcomes = ctx.deps ? ctx.deps.plannerFallbackOutcomes : null;
  if (!outcomes || typeof outcomes.has !== 'function') {
    return check('planner_fallback', 'NO-DATA', 'planner fallback vocabulary not provided by the caller');
  }
  if (!ctx.injections || ctx.injections.ok !== true) {
    return check('planner_fallback', 'NO-DATA', `ctm injection ledger ${(ctx.injections && ctx.injections.reason) || 'missing'}`);
  }
  const from = ctx.nowMs - DAY_MS;
  let runs = 0;
  let fallback = 0;
  for (const row of Array.isArray(ctx.injections.rows) ? ctx.injections.rows : []) {
    const at = numOrNull(row && row.at_ms);
    if (at === null || at < from) continue;
    // A null `plan_outcome` means no planner was consulted on that turn (a legacy/explicit caller, or a
    // planner-off turn), so it is not a run — the same distinction the recall result itself makes.
    const outcome = row && row.plan_outcome == null ? '' : str(row.plan_outcome);
    if (outcome === '') continue;
    runs += 1;
    if (outcomes.has(outcome)) fallback += 1;
  }
  if (runs === 0) return check('planner_fallback', 'NO-DATA', 'planner runs=0 in 24h');
  const share = fallback / runs;
  const detail = `runs=${runs} fallback=${fallback} share=${share.toFixed(3)}`;
  const failed = runs >= PLANNER_FALLBACK_MIN_RUNS && share >= PLANNER_FALLBACK_SHARE;
  // `counts` is the machine-readable half of `detail`: bin/memory-usage-report.js turns it into the
  // one runtime event (`fallback N/M`) without ever parsing this string.
  return { ...check('planner_fallback', failed ? 'FAIL' : 'PASS', detail), counts: { runs, fallback } };
}

function buildChecks(ctx) {
  return [
    checkAutoRecallUseful(ctx),
    checkMemberReads(ctx),
    checkReplication(ctx),
    checkJudgeRan(ctx),
    checkPlannerFallback(ctx),
  ];
}

// --- deltas ------------------------------------------------------------------------------

/** `mcp_tool_outcomes`: calls by outcome for the recall tools, last 7 days vs the 7 before. */
function recallCallsDelta(ctx, day7, day14) {
  if (!ctx.db || !ctx.tableExists(ctx.db, 'mcp_tool_outcomes')) return { unavailable: 'table_missing' };
  const tools = ctx.memoryReadTools;
  const placeholders = tools.map(() => '?').join(', ');
  const window = (from, to) => ctx.db.prepare(`
    SELECT outcome, COALESCE(SUM(calls), 0) AS calls
      FROM mcp_tool_outcomes
     WHERE tool IN (${placeholders}) AND day >= ?${to ? ' AND day < ?' : ''}
     GROUP BY outcome
  `).all(...tools, from, ...(to ? [to] : []));
  const toMap = (rows) => Object.fromEntries(rows.map((row) => [str(row.outcome), Number(row.calls) || 0]));
  const current = toMap(window(day7, null));
  const previous = toMap(window(day14, day7));
  const outcomes = [...new Set([...Object.keys(current), ...Object.keys(previous)])].sort();
  const byOutcome = {};
  for (const outcome of outcomes) byOutcome[outcome] = delta(current[outcome] || 0, previous[outcome] || 0);
  const sum = (map) => Object.values(map).reduce((total, value) => total + value, 0);
  return { by_outcome: byOutcome, total: delta(sum(current), sum(previous)) };
}

/** `memory_note_exposure`: returned total and distinct notes, last 7 days vs the 7 before. */
function exposureDelta(ctx, day7, day14) {
  if (!ctx.db || !ctx.tableExists(ctx.db, 'memory_note_exposure')) return { unavailable: NOT_RECORDED };
  const window = (from, to) => ctx.db.prepare(`
    SELECT COUNT(DISTINCT note_id) AS notes, COALESCE(SUM(returned), 0) AS returned
      FROM memory_note_exposure
     WHERE day >= ?${to ? ' AND day < ?' : ''}
  `).get(from, ...(to ? [to] : []));
  const current = window(day7, null);
  const previous = window(day14, day7);
  return {
    returned: delta(current.returned, previous.returned),
    distinct_notes: delta(current.notes, previous.notes),
  };
}

/** `memory_read_member_outcomes`: reads and zero-note reads, last 7 days vs the 7 before. */
function memberOutcomesDelta(ctx, day7, day14) {
  if (!ctx.db || !ctx.tableExists(ctx.db, 'memory_read_member_outcomes')) return { unavailable: 'table_missing' };
  const window = (from, to) => ctx.db.prepare(`
    SELECT COALESCE(SUM(calls), 0) AS reads,
           COALESCE(SUM(CASE WHEN outcome = 'empty' THEN calls ELSE 0 END), 0) AS zero_note
      FROM memory_read_member_outcomes
     WHERE day >= ?${to ? ' AND day < ?' : ''}
  `).get(from, ...(to ? [to] : []));
  const current = window(day7, null);
  const previous = window(day14, day7);
  return {
    reads: delta(current.reads, previous.reads),
    zero_note_reads: delta(current.zero_note, previous.zero_note),
  };
}

// The judging METHOD. `judge_method` arrives with migration 122; a pre-122 NULL
// reads as the legacy single-call method. The rate blocks below split agentic from single, never pool.
/** Does the verdict table carry the `judge_method` column? Never throws. */
function hasJudgeMethodColumn(db) {
  try {
    return db.prepare('PRAGMA table_info(memory_judgments)').all().some((col) => String(col.name) === 'judge_method');
  } catch {
    // REPORT: an absent table is reported by the caller's own probe — no method column here.
    return false;
  }
}

/** One verdict's method, with a pre-122 NULL read as the legacy single-call method. */
function methodOf(row) {
  const value = row && row.judge_method;
  return value === null || value === undefined || value === '' ? 'single' : String(value);
}

/** The judge window split BY METHOD — one entry per method, 7 d vs the 7 before (never pooled). */
function judgeMethodDelta(ctx, since7Ms, since14Ms) {
  if (!ctx.db || !ctx.tableExists(ctx.db, JUDGE_TABLE)) return { unavailable: 'table_missing', methods: [] };
  if (!hasJudgeMethodColumn(ctx.db)) return { methods: [] };
  const read = (fromMs, toMs) => ctx.db.prepare(`
    SELECT relevance, usage, judge_method FROM memory_judgments
     WHERE judge = 'model' AND note_id != '' AND injected_at_ms >= ? AND injected_at_ms < ?
  `).all(fromMs, toMs);
  const current = read(since7Ms, ctx.nowMs + 1);
  const previous = read(since14Ms, since7Ms);
  const methods = [...new Set([...current, ...previous].map(methodOf))].sort();
  return {
    methods: methods.map((method) => {
      const cur = current.filter((row) => methodOf(row) === method);
      const prev = previous.filter((row) => methodOf(row) === method);
      return {
        judge_method: method,
        shown_notes: cur.length,
        precision_at_shown: delta(precisionOf(cur), precisionOf(prev)),
        utilization: delta(utilizationOf(cur), utilizationOf(prev)),
      };
    }),
  };
}

/** One `memory_judgments` window: judged receipts plus the note verdicts the ratios are computed on. */
function judgeWindow(db, fromMs, toMs) {
  const notes = db.prepare(`
    SELECT relevance, usage FROM memory_judgments
     WHERE judge = 'model' AND note_id != '' AND injected_at_ms >= ? AND injected_at_ms < ?
  `).all(fromMs, toMs);
  const row = db.prepare(`
    SELECT COUNT(DISTINCT receipt_id) AS n FROM memory_judgments
     WHERE judge = 'model' AND injected_at_ms >= ? AND injected_at_ms < ?
  `).get(fromMs, toMs);
  return { judged: Number(row && row.n) || 0, notes };
}

/** `memory_judgments`: judged, precision@shown, utilization, last 7 days vs the 7 before. */
function judgeDelta(ctx, since7Ms, since14Ms) {
  if (!ctx.db || !ctx.tableExists(ctx.db, JUDGE_TABLE)) return { unavailable: 'table_missing' };
  const current = judgeWindow(ctx.db, since7Ms, ctx.nowMs + 1);
  const previous = judgeWindow(ctx.db, since14Ms, since7Ms);
  return {
    judged: delta(current.judged, previous.judged),
    precision_at_shown: delta(precisionOf(current.notes), precisionOf(previous.notes)),
    utilization: delta(utilizationOf(current.notes), utilizationOf(previous.notes)),
  };
}

/** The CTM injection ledger: injections, delivered, notes-per-injection p50 — window vs window. */
function injectionsDelta(injections, since7Ms, since14Ms) {
  if (!injections) return { unavailable: 'missing' };
  if (injections.ok !== true) return { unavailable: injections.reason || 'unreachable' };
  const rows = Array.isArray(injections.rows) ? injections.rows : [];
  const stat = (fromMs, toMs) => {
    const inWindow = rows.filter((row) => {
      const at = numOrNull(row && row.at_ms);
      return at !== null && at >= fromMs && at < toMs;
    });
    return {
      injections: inWindow.length,
      delivered: inWindow.filter((row) => str(row.outcome) === 'delivered').length,
      notes_p50: percentile(inWindow.map((row) => (Array.isArray(row.note_ids) ? row.note_ids.length : 0)), 50),
    };
  };
  const current = stat(since7Ms, Number.POSITIVE_INFINITY);
  const previous = stat(since14Ms, since7Ms);
  return {
    injections: delta(current.injections, previous.injections),
    delivered: delta(current.delivered, previous.delivered),
    notes_per_injection_p50: delta(current.notes_p50, previous.notes_p50),
  };
}

function buildDeltas(ctx) {
  const day7 = utcDay(ctx.nowMs - 7 * DAY_MS);
  const day14 = utcDay(ctx.nowMs - 14 * DAY_MS);
  const since7Ms = ctx.nowMs - 7 * DAY_MS;
  const since14Ms = ctx.nowMs - 14 * DAY_MS;
  return {
    windows: {
      current_since: day7,
      previous_since: day14,
      previous_until: day7,
    },
    recall_calls: recallCallsDelta(ctx, day7, day14),
    exposure: exposureDelta(ctx, day7, day14),
    member_outcomes: memberOutcomesDelta(ctx, day7, day14),
    injections: injectionsDelta(ctx.injections, since7Ms, since14Ms),
    judge: judgeDelta(ctx, since7Ms, since14Ms),
    // The same window split by judging method, so agentic is never pooled with single-call.
    judge_by_method: judgeMethodDelta(ctx, since7Ms, since14Ms),
  };
}

// --- outliers ----------------------------------------------------------------------------

/** Notes most often judged `irrelevant` in 7 d: id, irrelevant count and shown count (no text). */
function noisyNotes(ctx, since7Ms) {
  if (!ctx.db || !ctx.tableExists(ctx.db, JUDGE_TABLE)) return { unavailable: 'table_missing', rows: [], count: 0 };
  const rows = ctx.db.prepare(`
    SELECT note_id,
           SUM(CASE WHEN relevance = 'irrelevant' THEN 1 ELSE 0 END) AS irrelevant,
           COUNT(*) AS shown
      FROM memory_judgments
     WHERE judge = 'model' AND note_id != '' AND injected_at_ms >= ?
     GROUP BY note_id
    HAVING irrelevant > 0
     ORDER BY irrelevant DESC, note_id ASC
     LIMIT ?
  `).all(since7Ms, NOISY_LIMIT).map((row) => ({
    note_id: str(row.note_id),
    count: Number(row.irrelevant) || 0,
    shown: Number(row.shown) || 0,
  }));
  return { rows, count: rows.length };
}

/** The noisy-note outliers split BY METHOD (id, method, irrelevant count, shown count). */
function noisyNotesByMethod(ctx, since7Ms) {
  if (!ctx.db || !ctx.tableExists(ctx.db, JUDGE_TABLE) || !hasJudgeMethodColumn(ctx.db)) {
    return { unavailable: 'table_missing', rows: [], count: 0 };
  }
  const rows = ctx.db.prepare(`
    SELECT note_id, judge_method,
           SUM(CASE WHEN relevance = 'irrelevant' THEN 1 ELSE 0 END) AS irrelevant,
           COUNT(*) AS shown
      FROM memory_judgments
     WHERE judge = 'model' AND note_id != '' AND injected_at_ms >= ?
     GROUP BY note_id, judge_method
    HAVING irrelevant > 0
     ORDER BY irrelevant DESC, note_id ASC, judge_method ASC
     LIMIT ?
  `).all(since7Ms, NOISY_LIMIT).map((row) => ({
    note_id: str(row.note_id),
    judge_method: methodOf(row),
    count: Number(row.irrelevant) || 0,
    shown: Number(row.shown) || 0,
  }));
  return { rows, count: rows.length };
}

/**
 * What the utility pass makes of the judge ledger — how many notes it re-scores,
 * how many have lost their case (`upper < RETIRE_UPPER_BOUND`), and which of those are the owner's to
 * decide rather than the loop's to withdraw (an imported file note, a canonical note, a writing rule).
 * Ids and counts only, never note text.
 *
 * The ledger RULES (decided/relevant, the owner-over-model replacement, the `first_seen` floor, the
 * Wilson bounds) are `memory/claim-utility.js`'s and are reached through `deps.claimUtility` — the
 * caller that may import memda-level modules passes
 * `require('../memory/claim-utility').claimUtility`. This module cannot import it: dependency-lint's
 * `shared-memda` ladder allows `packages/agent/lib` only `packages/shared/**` and `packages/agent/lib/**`, and a
 * `../memory/...` edge here would be a new counted violation. Everything else — the per-note
 * `agent_memory` classification — uses the storage-layer reader this module already injects
 * (`packages/shared/memory-review-note-reads.js`), so no `knowledge` SQL is added to lib/.
 */
function utilityBlock(ctx) {
  const empty = {
    rescored: 0, below_retire_bound: 0, proposals: [], count: 0,
  };
  if (!ctx.db || !ctx.tableExists(ctx.db, JUDGE_TABLE)) {
    return { unavailable: 'table_missing', ...empty };
  }
  // This pass re-scores a NOTE from the union of its verdicts — a note-level aggregate that is
  // deliberately method-agnostic (a note judged by either method has still been judged).
  const claimUtility = ctx.deps && typeof ctx.deps.claimUtility === 'function' ? ctx.deps.claimUtility : null;
  if (!claimUtility) return { unavailable: NOT_RECORDED, ...empty };
  try {
    const judged = ctx.db.prepare(`
      SELECT note_id, COUNT(*) AS rows
        FROM memory_judgments
       WHERE relevance IS NOT NULL AND note_id != ''
       GROUP BY note_id
      HAVING rows >= ?
    `).all(UTILITY_MIN_JUDGED).map((row) => str(row.note_id));
    if (!judged.length) return empty;

    const utility = claimUtility(ctx.db, { noteIds: judged });
    const reads = createMemoryReviewNoteReads({ getDb: () => ctx.db });
    let rescored = 0;
    let belowRetireBound = 0;
    const proposals = [];
    for (const [noteId, score] of utility) {
      if (!score || score.decided < UTILITY_MIN_JUDGED) continue;
      const row = reads.knowledgeNoteById(noteId);
      let overlay = null;
      try {
        overlay = row && row.metadata_json ? JSON.parse(row.metadata_json).agent_memory : null;
      } catch {
        overlay = null; // expected: a row whose metadata_json is not JSON carries no agent_memory
      }
      const origin = overlay && typeof overlay.origin === 'string' ? overlay.origin : null;
      const type = overlay && typeof overlay.type === 'string' ? overlay.type : null;
      if (origin !== 'stated') rescored += 1;
      if (!(score.upper < UTILITY_RETIRE_UPPER_BOUND)) continue;
      belowRetireBound += 1;
      // A claim is the loop's to withdraw (learned) or to stand down (stated) — never a proposal.
      if (type === 'claim') continue;
      proposals.push({
        note_id: noteId, decided: score.decided, relevant: score.relevant, upper: score.upper,
      });
    }
    proposals.sort((a, b) => (a.upper - b.upper) || (a.note_id < b.note_id ? -1 : 1));
    const limited = proposals.slice(0, UTILITY_PROPOSAL_LIMIT);
    return { rescored, below_retire_bound: belowRetireBound, proposals: limited, count: limited.length };
  } catch {
    // expected: a ledger this report cannot join is reported as 'not recorded', never a throw
    return { unavailable: NOT_RECORDED, ...empty };
  }
}

/** Eligible recall notes never returned in the exposure window: count + up to 10 ids. */
function neverReturned(ctx, day7) {
  if (!ctx.db || !ctx.tableExists(ctx.db, 'knowledge') || !ctx.tableExists(ctx.db, 'memory_note_exposure')) {
    return { unavailable: NOT_RECORDED, count: 0, note_ids: [] };
  }
  try {
    // The raw `knowledge` SQL lives in the storage layer (packages/shared/memory-review-note-reads.js)
    // and is injected with this module's own handle — tests/knowledge-read-bounds.test.js keeps raw
    // `knowledge` SQL out of lib/. Same SQL, same bindings, same rows out.
    const reads = createMemoryReviewNoteReads({ getDb: () => ctx.db });
    const ids = reads.neverReturnedIds(day7, NEVER_RETURNED_LIMIT).map((id) => str(id));
    return { count: reads.neverReturnedCount(day7), note_ids: ids };
  } catch {
    // expected: a knowledge/exposure schema this report cannot join is reported as 'not recorded'
    return { unavailable: NOT_RECORDED, count: 0, note_ids: [] };
  }
}

/**
 * Up to 20 receipt ids for the agent to read through the turn route, ordered: receipts with
 * ≥1 `stale_or_wrong` relevance or `contradicted` usage first, then receipts whose every shown note
 * was irrelevant (an abstention violation), then the most recently judged.
 */
function reviewReceipts(ctx, since7Ms) {
  if (!ctx.db || !ctx.tableExists(ctx.db, JUDGE_TABLE)) {
    return { unavailable: 'table_missing', receipt_ids: [], count: 0 };
  }
  const rows = ctx.db.prepare(`
    SELECT receipt_id, note_id, relevance, usage, injected_at_ms${hasJudgeMethodColumn(ctx.db) ? ', judge_method' : ''}
      FROM memory_judgments
     WHERE judge = 'model' AND injected_at_ms >= ?
  `).all(since7Ms);
  // The receipts split by method, so a review can read the agentic judge's receipts on their own.
  const byMethod = {};
  for (const row of rows) { const method = methodOf(row); byMethod[method] = (byMethod[method] || 0) + 1; }
  const byReceipt = new Map();
  for (const row of rows) {
    const key = str(row.receipt_id);
    if (!byReceipt.has(key)) byReceipt.set(key, { receipt_id: key, notes: [], maxAt: 0 });
    const entry = byReceipt.get(key);
    if (numOrNull(row.injected_at_ms) !== null) entry.maxAt = Math.max(entry.maxAt, Number(row.injected_at_ms));
    if (str(row.note_id) !== '') entry.notes.push({ relevance: row.relevance, usage: row.usage });
  }
  const graded = [...byReceipt.values()].map((entry) => {
    const hasBad = entry.notes.some((note) => note.relevance === 'stale_or_wrong' || note.usage === 'contradicted');
    const allIrrelevant = entry.notes.length > 0 && entry.notes.every((note) => note.relevance === 'irrelevant');
    return { receipt_id: entry.receipt_id, maxAt: entry.maxAt, tier: hasBad ? 0 : (allIrrelevant ? 1 : 2) };
  });
  graded.sort((a, b) => (a.tier - b.tier) || (b.maxAt - a.maxAt) || (a.receipt_id < b.receipt_id ? -1 : 1));
  const receiptIds = graded.slice(0, RECEIPT_LIMIT).map((entry) => entry.receipt_id);
  return { receipt_ids: receiptIds, count: receiptIds.length, total: graded.length };
}

/** Non-ok automatic-recall outcomes in 7 d, counted by outcome/reason. */
function recallFailures(ctx, day7) {
  if (!ctx.db || !ctx.tableExists(ctx.db, 'mcp_tool_outcomes')) return { unavailable: 'table_missing', rows: [], total: 0 };
  const rows = ctx.db.prepare(`
    SELECT outcome, reason, COALESCE(SUM(calls), 0) AS calls
      FROM mcp_tool_outcomes
     WHERE tool = ? AND surface = ? AND outcome != 'ok' AND day >= ?
     GROUP BY outcome, reason
     ORDER BY calls DESC, outcome, reason
  `).all(RECALL_TOOL, AUTO_SURFACE, day7).map((row) => ({
    outcome: str(row.outcome),
    reason: str(row.reason),
    count: Number(row.calls) || 0,
  }));
  return { rows, total: rows.reduce((sum, row) => sum + row.count, 0) };
}

function buildOutliers(ctx) {
  const day7 = utcDay(ctx.nowMs - 7 * DAY_MS);
  const since7Ms = ctx.nowMs - 7 * DAY_MS;
  return {
    noisy_notes: noisyNotes(ctx, since7Ms),
    // The same outliers split by judging method, never pooled.
    noisy_notes_by_method: noisyNotesByMethod(ctx, since7Ms),
    utility: utilityBlock(ctx),
    never_returned: neverReturned(ctx, day7),
    review_receipts: reviewReceipts(ctx, since7Ms),
    recall_failures: recallFailures(ctx, day7),
  };
}

// --- CTM ledger read ----------------------------------------------------------------------------

/**
 * The ONE read of CTM's injection ledger, paged to the end (or 50 pages, whichever comes first).
 * Never throws: `{ok:true, rows}` or `{ok:false, reason, rows:[]}` with a fixed reason (`missing`,
 * `unsupported`, `unreachable`, `http_error`, `bad_body`). `fetchImpl` is injectable so a test drives
 * it with its own server (or none at all).
 */
async function readInjectionRows({
  baseUrl = null, fetchImpl = null, sinceMs = 0, timeoutMs = CTM_READ_TIMEOUT_MS,
} = {}) {
  const base = typeof baseUrl === 'string' && baseUrl ? baseUrl.replace(/\/+$/, '') : null;
  if (!base) return { ok: false, reason: 'missing', rows: [] };
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') return { ok: false, reason: 'unsupported', rows: [] };

  const rows = [];
  let cursor = null;
  for (let page = 0; page < INJECTIONS_MAX_PAGES; page += 1) {
    const params = new URLSearchParams({ since_ms: String(sinceMs), limit: String(INJECTIONS_PAGE_LIMIT) });
    if (cursor) params.set('cursor', cursor);
    const signal = AbortSignal.timeout(Math.max(1, Number(timeoutMs) || CTM_READ_TIMEOUT_MS));
    let response;
    try {
      response = await doFetch(`${base}${INJECTIONS_PATH}?${params.toString()}`, {
        headers: { Accept: 'application/json' },
        signal,
      });
    } catch {
      // expected: CTM unreachable / timed out — the ledger is unavailable, never a silent zero
      return { ok: false, reason: 'unreachable', rows: [] };
    }
    const status = response && typeof response.status === 'number' ? response.status : null;
    if (status !== 200) return { ok: false, reason: 'http_error', rows: [] };
    let parsed = null;
    try {
      parsed = JSON.parse(await response.text());
    } catch {
      return { ok: false, reason: 'bad_body', rows: [] }; // expected: a non-JSON body is a bounded reason, never a throw
    }
    const pageRows = parsed && Array.isArray(parsed.rows) ? parsed.rows : [];
    for (const row of pageRows) rows.push(row);
    const next = parsed && typeof parsed.next_cursor === 'string' && parsed.next_cursor ? parsed.next_cursor : null;
    if (!next) break;
    cursor = next;
  }
  return { ok: true, rows };
}

// --- assembly -----------------------------------------------------------------------------------

/** The machine identity, from the report's own `identitySection` source (`brain_local_identity`). */
function machineOf(ctx) {
  if (!ctx.db || !ctx.tableExists(ctx.db, 'brain_local_identity')) return '';
  const row = ctx.db.prepare('SELECT instance_id FROM brain_local_identity WHERE id = 1').get();
  return str(row && row.instance_id);
}

/**
 * Build the whole review object: `{machine, generated_at, checks, deltas, outliers}`.
 *
 * `brainDb` / `telemetryDb` are path strings; `ctm` is the report's `readCtmReplication()` result and
 * `injections` its `readInjectionRows()` result (the caller performs the network reads, so this stays
 * synchronous). `deps` carries the report's OWN `openReadonly` / `tableExists` / `memoryReadTools` so
 * nothing here drifts from what the normal report reads. A missing brain degrades every piece to its
 * `NO-DATA` / `unavailable` form — this never throws.
 */
function buildReview({ brainDb = null, telemetryDb = null, ctm = null, injections = null, now = new Date(), deps = {} } = {}) {
  const nowMs = now instanceof Date ? now.getTime() : (Number(now) || Date.now());
  const tableExists = typeof deps.tableExists === 'function' ? deps.tableExists : defaultTableExists;
  const openReadonly = typeof deps.openReadonly === 'function' ? deps.openReadonly : defaultOpenReadonly;
  const memoryReadTools = [...new Set([RECALL_TOOL, ...(Array.isArray(deps.memoryReadTools) ? deps.memoryReadTools : [])])];

  const opened = openBrain(brainDb, openReadonly);
  const review = {
    machine: '',
    generated_at: new Date(nowMs).toISOString(),
    checks: [],
    deltas: {},
    outliers: {},
  };
  try {
    const ctx = {
      db: opened.db, telemetryDb, openReadonly, injections, ctm, nowMs, tableExists, memoryReadTools, deps,
    };
    review.machine = machineOf(ctx);
    review.checks = buildChecks(ctx);
    review.deltas = buildDeltas(ctx);
    review.outliers = buildOutliers(ctx);
  } finally {
    if (opened.owned && opened.db) {
      try {
        opened.db.close();
      } catch {
        // expected: the read is finished; a handle that will not close has nothing left to release
      }
    }
  }
  return review;
}

// --- text rendering -----------------------------------------------------------------------------

/** One delta line: `current -> previous (change X)`, or `unavailable (reason)`. */
function renderDelta(prefix, d) {
  if (d && d.unavailable) return `  ${prefix}: unavailable (${d.unavailable})`;
  return `  ${prefix}: ${d.current} -> ${d.previous} (change ${d.change})`;
}

function renderDeltas(deltas) {
  const out = [];
  for (const [group, value] of Object.entries(deltas)) {
    if (group === 'windows') {
      out.push(`  windows: current_since=${value.current_since} previous=${value.previous_since}..${value.previous_until}`);
      continue;
    }
    if (group === 'judge_by_method') {
      for (const row of value.methods || []) out.push(renderDelta(`${group}.${row.judge_method}`, row.precision_at_shown));
      continue;
    }
    if (value && value.unavailable) {
      out.push(renderDelta(group, value));
      continue;
    }
    for (const [metric, d] of Object.entries(value || {})) {
      if (metric === 'by_outcome' && d && typeof d === 'object') {
        for (const [outcome, inner] of Object.entries(d)) out.push(renderDelta(`${group}.by_outcome.${outcome}`, inner));
      } else if (d && typeof d === 'object') {
        out.push(renderDelta(`${group}.${metric}`, d));
      }
    }
  }
  return out;
}

function renderOutliers(outliers) {
  const out = [];
  const noisy = outliers.noisy_notes || {};
  out.push(`  noisy_notes: ${noisy.count || 0}${noisy.unavailable ? ` (${noisy.unavailable})` : ''}`);
  for (const row of noisy.rows || []) out.push(`    ${row.note_id} count=${row.count} shown=${row.shown}`);
  for (const row of (outliers.noisy_notes_by_method || {}).rows || []) {
    out.push(`    [${row.judge_method}] ${row.note_id} count=${row.count} shown=${row.shown}`);
  }

  const utility = outliers.utility || {};
  out.push(`  utility: rescored=${utility.rescored || 0} below_retire_bound=${utility.below_retire_bound || 0}`
    + `${utility.unavailable ? ` (${utility.unavailable})` : ''}`);
  for (const row of utility.proposals || []) {
    out.push(`    retire_proposal ${row.note_id} decided=${row.decided} relevant=${row.relevant} upper=${Number(row.upper).toFixed(3)}`);
  }

  const never = outliers.never_returned || {};
  out.push(`  never_returned: ${never.count || 0}${never.unavailable ? ` (${never.unavailable})` : ''}`);
  for (const id of never.note_ids || []) out.push(`    ${id}`);

  const receipts = outliers.review_receipts || {};
  out.push(`  review_receipts: ${receipts.count || 0} of ${receipts.total === undefined ? NOT_RECORDED : receipts.total}`
    + `${receipts.unavailable ? ` (${receipts.unavailable})` : ''}`);

  const failures = outliers.recall_failures || {};
  out.push(`  recall_failures: ${failures.total || 0}${failures.unavailable ? ` (${failures.unavailable})` : ''}`);
  for (const row of failures.rows || []) out.push(`    ${row.outcome}/${row.reason}: ${row.count}`);
  return out;
}

/** The `--review` text output: checks block, then deltas, then outliers. */
function renderReview(review) {
  const out = [];
  out.push(`machine: ${review.machine || NOT_RECORDED}`);
  out.push(`generated_at: ${review.generated_at}`);
  out.push('checks:');
  for (const entry of review.checks || []) out.push(`${entry.status}  ${entry.id}  ${entry.detail}`);
  out.push('deltas:');
  out.push(...renderDeltas(review.deltas || {}));
  out.push('outliers:');
  out.push(...renderOutliers(review.outliers || {}));
  return out.join('\n');
}

module.exports = {
  NOT_RECORDED,
  CHECKS,
  RECALL_TOOL,
  DEFAULT_READ_TOOLS,
  INJECTIONS_PATH,
  JUDGE_CHECKPOINT,
  JUDGE_TABLE,
  NOISY_LIMIT,
  NEVER_RETURNED_LIMIT,
  RECEIPT_LIMIT,
  // The utility block's two thresholds. They are COPIES of memory/claim-utility.js's
  // MIN_JUDGED / RETIRE_UPPER_BOUND (this module cannot import that file — see `utilityBlock`'s note),
  // exported so a test can pin the copy against the source of truth and they can never drift.
  UTILITY_MIN_JUDGED,
  UTILITY_RETIRE_UPPER_BOUND,
  // The planner silent-failure floor and share, exported so a test pins them.
  PLANNER_FALLBACK_MIN_RUNS,
  PLANNER_FALLBACK_SHARE,
  checkPlannerFallback,
  percentile,
  delta,
  unavailableDelta,
  readInjectionRows,
  buildChecks,
  buildDeltas,
  buildOutliers,
  buildReview,
  renderReview,
};
