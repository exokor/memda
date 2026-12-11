#!/usr/bin/env node
'use strict';

// A READ-ONLY, per-machine memory-usage report.
//
// This began as a set of ad-hoc sqlite3 probes. This is
// those probes as ONE Node CLI, so the study re-runs on any pool machine — locally, or on
// another machine — without hand-written SQL:
//
//   node packages/agent/bin/memory-usage-report.js [--since YYYY-MM-DD] [--json] [--brain <path>] [--telemetry <path>]
//   node packages/agent/bin/memory-usage-report.js --review [--json] [--brain <path>] [--ctm <url>]
//
// `--review` REPLACES the normal report: lib/memory-review.js's
// silent-failure checks, week-over-week deltas and id-only outliers, printed instead of the sections
// below. Everything here is still read-only; the normal report is unchanged.
//
// READ-ONLY, ALWAYS. Every database is opened with better-sqlite3
// {readonly:true, fileMustExist:true} — the bin/agent-memory-audit.js pattern — and no PRAGMA
// is ever run, so nothing checkpoints, truncates or upgrades the file it reads. A missing
// database, a missing table, or a failing query degrades exactly ONE section to
// {unavailable:'<reason>'}; it is never a throw, and never a write. Exit 0 covers every
// degraded section (a `--since` malformed value is the only usage error, exit 2).
//
// Output contains counts, the tool/operation/member/client/instance ids already stored in
// those tables, and outcome codes. It NEVER contains memory content — no note text, no
// subject/object, no query, no prompt.
//
// Sections (`--json` prints one object with exactly these eight keys):
//   1 identity          brain path, brain_local_identity.instance_id, memories/knowledge counts
//   2 importer          loop_checkpoints per native adapter: last pass, items seen, skip counts
//   3 automatic_recall  mcp_tool_outcomes: memda_memory_recall on surface 'automatic'
//   4 explicit_reads    mcp_tool_outcomes: surface 'explicit' for the memory-read tools
//   5 member_outcomes   memory_read_member_outcomes (migration 111; absent on an older brain)
//   6 replica_position  brain_vv
//   7 recall_stores     knowledge by extraction_method/status/policy_version, and memory-file
//                       active rows by brain_row_clock.origin_instance_id
//   8 ctm_attempts      CTM telemetry.db session_diagnostics event='agent-memory-attempt'
//
// Database discovery (first candidate that exists with a non-zero size; a relative path is
// resolved from the process cwd, exactly like every other bin/ tool):
//   brain:     --brain      | <live data dir>/<BRAIN_DB_FILENAME> | <data dir>/<BRAIN_DB_FILENAME>
//   telemetry: --telemetry  | <data dir>/telemetry.db           | <live data dir>/telemetry.db
// The two directories come from the existing resolvers (lib/boot-preflight.js's
// defaultLiveDataDir, lib/ctm-data-dir.js's resolveCtmDataDir) rather than a literal layout,
// and the brain FILENAME comes from lib/live-data-role-guard.js's BRAIN_DB_FILENAME — the same
// constant memda's own host openers use, so a rename cannot leave this report behind.

const fs = require('node:fs');
const path = require('node:path');

const { defaultLiveDataDir } = require('../lib/boot-preflight');
const { resolveCtmDataDir } = require('../lib/ctm-data-dir');
const { BRAIN_DB_FILENAME } = require('../lib/live-data-role-guard');
const { ctmBaseUrl } = require('../lib/ctm-endpoint');
// The
// `store_health` and `injection_cost` sections live in their own module so this file stays far below the
// 1,500-line cap. This report only registers, calls and prints them; the helpers it owns (`tableExists`,
// `eligibleNotes`, `pctOf`) are passed in so the two sections cannot drift from what `exposure` prints.
const health = require('../lib/memory-report-health');
// The
// `effectiveness` section — what the sampled offline judge (memory/memory-judge.js) said about the
// notes injections showed — lives in its own module for the same reason as `health` above.
const effectiveness = require('../lib/memory-report-effectiveness');
// The fact-graph usage section: what the extracted knowledge facts COST and how much they are USED
// — active facts by extraction method, facts confirmed more than once, recall events/distinct facts/
// SUM(used) over 30 days by surface, extraction calls and tokens over 30 days, and facts added per day
// over 14 days. Assembled and printed by its own module, like `health` above; the three `knowledge`
// reads stay HERE because tests/knowledge-read-bounds.test.js confines raw `FROM knowledge` SQL to
// bin/ (and brain/), and the module is handed their rows.
const factGraph = require('../lib/memory-report-fact-graph');
// The developer's on-demand `--review` mode — silent-failure checks, week-over-week deltas and
// id-only outliers — lives in its own module so `renderText` (a ratcheted function) and `main` do not
// grow. This file only parses `--review`, performs the two CTM reads it shares with the normal report
// and prints what the module returns.
const review = require('../lib/memory-review');
// The review's `utility` block needs the judge-ledger reader itself —
// memory/claim-utility.js's `claimUtility`, whose decided/relevant/Wilson rules this report must not
// re-implement. lib/memory-review.js cannot import it (dependency-lint's `shared-memda` ladder allows
// `packages/agent/lib` only `packages/shared/**` and `packages/agent/lib/**`), so bin/ — which may import memda-level modules —
// passes it IN through the review's existing `deps` seam, exactly like `openReadonly` / `tableExists`.
const { claimUtility } = require('../memory/claim-utility');
// The fallback vocabulary's ONE owner; bin/ hands the Set to lib/memory-review.js's seam.
const { FALLBACK_ABSTAIN_OUTCOMES } = require('../memory/memory-planner');
// The `plan_telemetry`
// section — CTM's injection ledger grouped by the planner's own outcome — lives in its own module
// for the same reason as `health` above: `renderText` is a budgeted function (tools/file-size-lint.js's
// oss function-size export view, 200 own-lines) and this file has already lifted one printer out.
const planSectionModule = require('./memory-usage-plan-section');
// The MEMORY.md index-hygiene tool owns the check logic; a `bin/` may require a sibling
// `bin/`, so this file wires its two pure exports into the `check` the health module injects. A missing
// `MEMORY.md` throws out of `readIndexAndTopics` → the health module's `index_missing`.
const hygiene = require('./memory-index-hygiene');
const checkHygiene = (dir, opts = {}) => hygiene.checkIndex({ ...hygiene.readIndexAndTopics(dir), now: opts.now });
// The `uptake` section — DID A DELIVERED MEMORY RECORD CHANGE WHAT THE AGENT THEN DID? — lives in
// its own module for the same reason as `health` / `effectiveness` above (renderText is a budgeted
// function). Its generic half is `lib/memory-uptake.js`, the SAME module the personal study harness
// re-exports, so the two cannot disagree about what uptake is.
//
// The module is `oss` and lives in `packages/agent/lib`, so dependency-lint's `shared-memda` ladder forbids it
// importing memda-level modules. `bin/` may, so this file — exactly like the `claimUtility` seam below —
// hands the section the helpers it cannot reach itself: the always-on instrument primitives (the PRNG;
// the Wilson interval and its z), the renderer (`noteProjectionForRow` / `deliveredNoteText`, the
// seam) and the native body builder. The `knowledge` read stays HERE too (tests/knowledge-read-bounds
// confines raw `FROM knowledge` SQL to bin/ and brain/), and is passed in as the section's `readNote`.
const uptakeReport = require('../lib/memory-report-uptake');

const EXIT = { ok: 0, usage: 2 };
const SINCE_WINDOW_DAYS = 7;
const TELEMETRY_DB_FILENAME = 'telemetry.db';
// CTM's base database — the firehose domain (`packages/ctm/lib/domain-db-paths.js`: firehose
// stays in place), which holds the `memory_injections` ledger the `plan_telemetry` section reads
// read-only, opened through `openCtmDb` (tests/db-access-boundaries.test.js) under the helper's own name.
const { CTM_DB_FILENAME: CTM_LEDGER_DB_FILENAME, openCtmDb, offlineCliReadEnv } = require('../memory/ctm-session-context');
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const USAGE = 'usage: node packages/agent/bin/memory-usage-report.js [--since YYYY-MM-DD] [--json] [--review] [--brain <path>] [--telemetry <path>] [--injections <path>] [--ctm <base url>] [--memory-dir <path>]';

// The report sections, in render order. A test asserts the JSON object carries exactly these keys
// (plus `since` / `generated_at`), and asserts renderText prints one header per name.
const SECTIONS = Object.freeze([
  'identity',
  'importer',
  'automatic_recall',
  'explicit_reads',
  'member_outcomes',
  // What recall RETURNED — which notes, how concentrated, how often one of them
  // repeats inside a session, split by the proof that admitted it.
  'exposure',
  'replica_position',
  'recall_stores',
  'ctm_attempts',
  // How the portable repository identity is resolving on this machine.
  'registration',
  // Whether this machine recorded its own proof on each active native memory-file note,
  // split by whether the note originated here or replicated in.
  'stamps',
  // The replication directions that have stalled, beside this machine's own
  // version vector.
  'replication',
  // The health of the recall store on this machine — coverage, concentration,
  // staleness, supersession, open contradictions and untrusted-only provenance.
  'store_health',
  // The auto-memory index's own hygiene — does MEMORY.md exceed the loader's
  // 25 KB / 200-line read limit, how many recent entries sit after the cut, how many index lines are
  // stale against their topic file. Read from the memory dir (`--memory-dir`) by the health module.
  'index_hygiene',
  // What each memory injection cost — rows by arm/outcome/client, characters and
  // estimated tokens, latency and notes per injection, read from CTM's injection ledger.
  'injection_cost',
  // What the sampled offline judge said about the notes those injections showed —
  // precision@shown, precision by rank, abstention violation, the needed=no share, utilization,
  // misled, the same per job_kind, and judge↔owner agreement (Cohen's κ) when ≥30 owner labels exist.
  'effectiveness',
  // The fact graph's cost and use — the extracted facts' active counts by method, confirmation,
  // 30-day recall and extraction-ledger usage, and the 14-day add rate.
  'fact_graph',
  // The retrieval planner's own telemetry — CTM's injection ledger grouped by
  // `plan_outcome` (counts and p50/p95 `planner_ms`), and the 10% holdout's arm split. Read
  // read-only from CTM's base database by its own module.
  'plan_telemetry',
  // Did a delivered memory record change what the agent then did — the
  // model-free R-/B-uptake of the delivered arm against the observational shadow control, with Wilson
  // CIs, the judge-agreement 2x2, the four strata and the floor alarm.
  'uptake',
]);

// CTM records one `agent-memory-scope` diagnostic per answered scope call, and adds
// the portable resolution's FIXED reason to it (null when an id was produced). That is the persisted
// record of "did an id resolve here, and if not why" — no path, remote or label rides it.
const SCOPE_DIAGNOSTIC_EVENT = 'agent-memory-scope';
// The status resource exposes the stalled directions on (packages/ctm/lib/population-data*).
const CTM_STATUS_PATH = '/api/population/status';
// One short read of a LOCAL service: a refused connection answers immediately, and a hung one is
// abandoned well inside a human's patience for a report.
const CTM_READ_TIMEOUT_MS = 1500;

// The native memory-file adapters whose import pass this report summarises. Their per-pass
// checkpoint rows (`ingest:<adapter>` in loop_checkpoints) carry the counts loops/ingest.js writes.
const NATIVE_IMPORT_ADAPTERS = Object.freeze(['claude-memory', 'codex-memory']);
const NOT_RECORDED = 'not recorded';

// The memory-read tools named for the `explicit_reads` section. Coding-session
// context tools (memda_search_sessions / memda_get_session) are in the same family and are
// counted here on purpose: the report lists them beside the population reads.
const MEMORY_READ_TOOLS = Object.freeze([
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

class UsageError extends Error {}

// --- paths -----------------------------------------------------------------------------------

/** The UTC day `days` before `now`, as YYYY-MM-DD (the default --since window). */
function utcDayBefore(now, days) {
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  day.setUTCDate(day.getUTCDate() - days);
  return day.toISOString().slice(0, 10);
}

function defaultSince(now = new Date()) {
  return utcDayBefore(now, SINCE_WINDOW_DAYS);
}

function firstExisting(candidates) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    let stat = null;
    try {
      stat = fs.statSync(candidate);
    } catch {
      stat = null; // expected: an absent candidate is simply skipped — the next one may exist
    }
    if (stat && stat.isFile() && stat.size > 0) return candidate;
  }
  return null;
}

/**
 * The brain/telemetry paths this run will read: the explicit flag when given (as-is, so a
 * caller can hand it a fixture path), otherwise the first discovered candidate, otherwise
 * null (which every section reports as `unavailable: 'missing'`).
 *
 * `injections` is CTM's own base database (`--injections`, or CTM's data dir), read read-only for the
 * `plan_telemetry` section — the same local-file discovery `--brain` / `--telemetry` use.
 */
function resolvePaths({ brain = null, telemetry = null, injections = null, env = process.env } = {}) {
  const liveDataDir = defaultLiveDataDir(env);
  const dataDir = resolveCtmDataDir(env);
  return {
    brain: brain || firstExisting([
      path.join(liveDataDir, BRAIN_DB_FILENAME),
      path.join(dataDir, BRAIN_DB_FILENAME),
    ]),
    telemetry: telemetry || firstExisting([
      path.join(dataDir, TELEMETRY_DB_FILENAME),
      path.join(liveDataDir, TELEMETRY_DB_FILENAME),
    ]),
    injections: injections || firstExisting([
      path.join(dataDir, CTM_LEDGER_DB_FILENAME),
      path.join(liveDataDir, CTM_LEDGER_DB_FILENAME),
    ]),
  };
}

// --- read-only database access ---------------------------------------------------------------

/** Open an existing SQLite file strictly read-only. A missing file throws (fileMustExist). */
function openReadonly(dbPath) {
  const Database = require('better-sqlite3');
  return new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 0 });
}

/** CTM's base database, read-only through the one sanctioned opener (null when it is not there). */
function openCtmLedger(dbPath) {
  return openCtmDb({ dbPath, readonly: true, busyTimeoutMs: 0, env: offlineCliReadEnv() }).db;
}

function tableExists(db, name) {
  try {
    const row = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
    return Boolean(row);
  } catch {
    return false; // expected: an unreadable schema has no such table — the caller reports it absent
  }
}

function countRows(db, sql) {
  const row = db.prepare(sql).get();
  return row ? Number(row.n) || 0 : 0;
}

/**
 * Open `source` (a path string, or an already-open handle a test handed in) and run `build`.
 * The handle this function opened is always closed; one a caller owns never is. A failure
 * degrades the ONE section to `{unavailable: <reason>}` — this function never throws.
 */
function withSource(source, label, build, open = openReadonly) {
  const opened = openSource(source, open);
  if (!opened.db) return { unavailable: opened.reason };
  try {
    return build(opened.db);
  } catch (error) {
    // REPORT: a degraded section is loud on stderr and still a countable report on stdout.
    process.stderr.write(`memory-usage-report: ${label} unavailable (${error && error.message})\n`);
    return { unavailable: 'query_failed' };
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

function openSource(source, open = openReadonly) {
  if (source === null || source === undefined) return { db: null, owned: false, reason: 'missing' };
  if (typeof source === 'object' && typeof source.prepare === 'function') return { db: source, owned: false };
  let stat = null;
  try {
    stat = fs.statSync(source);
  } catch {
    stat = null; // expected: a path that cannot be stat'ed is a missing database, reported not thrown
  }
  if (!stat || !stat.isFile() || stat.size === 0) return { db: null, owned: false, reason: 'missing' };
  try {
    const db = open(source);
    return db ? { db, owned: true } : { db: null, owned: false, reason: 'missing' };
  } catch {
    return { db: null, owned: false, reason: 'open_failed' }; // expected: an unreadable file is reported, never fatal
  }
}

function sourceLabel(source) {
  if (typeof source === 'string') return source;
  if (source && typeof source.name === 'string') return source.name;
  return null;
}

// --- sections --------------------------------------------------------------------------------

function identitySection(db, brainPath) {
  return {
    brain_path: brainPath,
    instance_id: tableExists(db, 'brain_local_identity')
      ? String((db.prepare('SELECT instance_id FROM brain_local_identity WHERE id = 1').get() || {}).instance_id || '')
      : '',
    memories: tableExists(db, 'memories') ? countRows(db, 'SELECT COUNT(*) AS n FROM memories') : null,
    knowledge: tableExists(db, 'knowledge') ? countRows(db, 'SELECT COUNT(*) AS n FROM knowledge') : null,
  };
}

function avgMs(calls, totalMs) {
  return calls > 0 ? Math.round(Number(totalMs) / calls) : 0;
}

// A finite number or null. null means "the checkpoint did not record this" and renders as
// 'not recorded' — never as 0, which would be a false claim that a pass saw nothing.
function recordedNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Per native adapter, its last pass time and skip counts, read from that adapter's
 * `ingest:<adapter>` checkpoint row. A missing row or a missing key is `null` (rendered as
 * 'not recorded'), never 0. Reads only ids/counts already stored in loop_checkpoints — no content.
 */
function importerSection(db) {
  if (!tableExists(db, 'loop_checkpoints')) return { unavailable: 'table_missing' };
  const statement = db.prepare('SELECT last_run_at, metadata FROM loop_checkpoints WHERE loop_name = ?');
  const rows = NATIVE_IMPORT_ADAPTERS.map((adapter) => {
    const row = statement.get(`ingest:${adapter}`) || null;
    let metadata = {};
    if (row && row.metadata) {
      try {
        const parsed = JSON.parse(row.metadata);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) metadata = parsed;
      } catch {
        metadata = {}; // expected: unparsable metadata means no counts to report
      }
    }
    const byCode = metadata.unreadable_by_code;
    return {
      adapter,
      last_pass_at: row && row.last_run_at ? row.last_run_at : null,
      items_seen: recordedNumber(metadata.memories_seen),
      unreadable_total: recordedNumber(metadata.unreadable_total),
      unreadable_by_code: byCode && typeof byCode === 'object' && !Array.isArray(byCode) ? byCode : null,
      error_code: typeof metadata.error_code === 'string' ? metadata.error_code : null,
    };
  });
  return { rows };
}

function automaticRecallSection(db, since) {
  if (!tableExists(db, 'mcp_tool_outcomes')) return { unavailable: 'table_missing' };
  const rows = db.prepare(`
    SELECT day,
           outcome,
           reason,
           COALESCE(SUM(calls), 0) AS calls,
           COALESCE(SUM(total_ms), 0) AS total_ms
      FROM mcp_tool_outcomes
     WHERE tool = 'memda_memory_recall' AND surface = 'automatic' AND day >= ?
     GROUP BY day, outcome, reason
     ORDER BY day, calls DESC, outcome, reason
  `).all(since).map((row) => ({
    day: row.day,
    outcome: row.outcome,
    reason: row.reason,
    calls: Number(row.calls) || 0,
    avg_ms: avgMs(row.calls, row.total_ms),
  }));
  const byOutcome = {};
  let calls = 0;
  for (const row of rows) {
    calls += row.calls;
    byOutcome[row.outcome] = (byOutcome[row.outcome] || 0) + row.calls;
  }
  const ok = byOutcome.ok || 0;
  return {
    rows,
    // The count of record for how often automatic recall ran and what it answered. It is
    // the SERVER's own counter (`mcp_tool_outcomes`, written by the process that served the call), which
    // is why the CTM attempt rows below are labelled a sample rather than a total.
    totals_source: 'mcp_tool_outcomes',
    totals: {
      calls,
      by_outcome: byOutcome,
      ok,
      ok_pct: calls > 0 ? Math.round((ok * 1000) / calls) / 10 : 0,
    },
  };
}

function explicitReadsSection(db, since) {
  if (!tableExists(db, 'mcp_tool_outcomes')) return { unavailable: 'table_missing' };
  const placeholders = MEMORY_READ_TOOLS.map(() => '?').join(', ');
  // The supervisor's readiness probe is not usage. It was measured at
  // ~17,000 calls a day per machine (packages/ctm/lib/memda-supervisor.js tags them
  // client=supervisor), and letting it into the totals made every explicit-read number an artifact of
  // the probe's cadence. Its calls are split out of `rows`/`total_calls` here and reported on their
  // own line by renderText — counted, never silently dropped.
  const grouped = db.prepare(`
    SELECT tool,
           outcome,
           reason,
           COALESCE(SUM(CASE WHEN client = 'supervisor' THEN 0 ELSE calls END), 0) AS calls,
           COALESCE(SUM(CASE WHEN client = 'supervisor' THEN 0 ELSE total_ms END), 0) AS total_ms,
           COALESCE(SUM(CASE WHEN client = 'supervisor' THEN calls ELSE 0 END), 0) AS supervisor_calls
      FROM mcp_tool_outcomes
     WHERE surface = 'explicit' AND tool IN (${placeholders}) AND day >= ?
     GROUP BY tool, outcome, reason
     ORDER BY calls DESC, tool, outcome, reason
  `).all(...MEMORY_READ_TOOLS, since);
  const rows = [];
  const supervisorTools = new Set();
  let totalCalls = 0;
  let supervisorCalls = 0;
  for (const row of grouped) {
    const supervisor = Number(row.supervisor_calls) || 0;
    supervisorCalls += supervisor;
    if (supervisor > 0) supervisorTools.add(row.tool);
    const calls = Number(row.calls) || 0;
    // A row whose calls are ALL the supervisor's is not this section's row at all; it is printed on
    // the supervisor line below instead of as a zero-call tool row.
    if (calls <= 0) continue;
    rows.push({
      tool: row.tool,
      outcome: row.outcome,
      reason: row.reason,
      calls,
      avg_ms: avgMs(calls, row.total_ms),
    });
    totalCalls += calls;
  }
  return {
    rows,
    total_calls: totalCalls,
    supervisor: { calls: supervisorCalls, tools: [...supervisorTools].sort() },
  };
}

// The report groups this ledger by (operation, member, role, outcome, code) and names no day
// window — unlike `automatic_recall`/`ctm_attempts`, whose `day`/`created_at` bounds this report
// states explicitly. The ledger is young (migration 111), so the whole table is the report;
// a row's `day` is still carried by the table itself.
function memberOutcomesSection(db, since) {
  if (!tableExists(db, 'memory_read_member_outcomes')) return { unavailable: 'table_missing' };
  const rows = db.prepare(`
    SELECT operation,
           member,
           role,
           outcome,
           code,
           COALESCE(SUM(calls), 0) AS calls,
           COALESCE(SUM(total_ms), 0) AS total_ms
      FROM memory_read_member_outcomes
     WHERE day >= ?
     GROUP BY operation, member, role, outcome, code
     ORDER BY calls DESC, operation, member, role, outcome, code
  `).all(since).map((row) => ({
    operation: row.operation,
    member: row.member,
    role: row.role,
    outcome: row.outcome,
    code: row.code,
    calls: Number(row.calls) || 0,
    avg_ms: avgMs(row.calls, row.total_ms),
  }));
  return { rows, total_calls: rows.reduce((sum, row) => sum + row.calls, 0) };
}

function replicaPositionSection(db) {
  if (!tableExists(db, 'brain_vv')) return { unavailable: 'table_missing' };
  const rows = db.prepare('SELECT origin_instance_id, max_seq FROM brain_vv ORDER BY origin_instance_id')
    .all()
    .map((row) => ({ origin_instance_id: row.origin_instance_id, max_seq: Number(row.max_seq) || 0 }));
  return { rows };
}

function recallStoresSection(db) {
  if (!tableExists(db, 'knowledge')) return { unavailable: 'table_missing' };
  const knowledge = db.prepare(`
    SELECT k.extraction_method AS extraction_method,
           k.status AS status,
           json_extract(k.metadata_json, '$.agent_memory.policy_version') AS policy_version,
           COUNT(*) AS n,
           MAX(k.last_confirmed) AS last_confirmed
      FROM knowledge k
     WHERE k.extraction_method IN ('agent-memory', 'memory-file')
     GROUP BY 1, 2, 3
     ORDER BY n DESC, extraction_method, status, policy_version
  `).all().map((row) => ({
    extraction_method: row.extraction_method,
    status: row.status,
    policy_version: row.policy_version === null || row.policy_version === undefined ? null : Number(row.policy_version),
    count: Number(row.n) || 0,
    last_confirmed: row.last_confirmed,
  }));
  const section = {
    knowledge: { rows: knowledge, total: knowledge.reduce((sum, row) => sum + row.count, 0) },
  };
  // brain_row_clock records the ORIGIN of each replicated row, so this is
  // the only place that answers "whose memory-file note is this?". An older brain without the
  // clock table still gets its knowledge rows — the sub-table is the only thing withheld.
  if (!tableExists(db, 'brain_row_clock')) {
    section.memory_file_origins = { unavailable: 'table_missing' };
    return section;
  }
  const origins = db.prepare(`
    SELECT c.origin_instance_id AS origin_instance_id,
           COUNT(*) AS n,
           MAX(k.last_confirmed) AS last_confirmed
      FROM knowledge k
      LEFT JOIN brain_row_clock c ON c.table_name = 'knowledge' AND c.row_id = k.id
     WHERE k.extraction_method = 'memory-file' AND k.status = 'active'
     GROUP BY 1
     ORDER BY n DESC, origin_instance_id
  `).all().map((row) => ({
    origin_instance_id: row.origin_instance_id === null || row.origin_instance_id === undefined ? '' : String(row.origin_instance_id),
    count: Number(row.n) || 0,
    last_confirmed: row.last_confirmed,
  }));
  section.memory_file_origins = { rows: origins, total: origins.reduce((sum, row) => sum + row.count, 0) };
  return section;
}

// What recall RETURNED — the
// note-level counterpart of `automatic_recall`, which counts CALLS. Every number here comes from
// `memory_note_exposure` (migration 116) alone, and the table is YOUNGER than this report, so a brain
// that has never recorded an exposure says `not recorded` — never 0, which would read as "recall
// returned nothing". The `since` window is the exposure table's own UTC `day`.
const EXPOSURE_TOP_NOTES = 10;

// A percentage with one decimal, in the house style of `ok_pct` above; 0 when there is no denominator.
function pctOf(part, whole) {
  return whole > 0 ? Math.round((part * 1000) / whole) / 10 : 0;
}

function exposureSection(db, since) {
  if (!tableExists(db, 'memory_note_exposure')) return { unavailable: NOT_RECORDED };
  const totalsRow = db.prepare(`
    SELECT COUNT(DISTINCT note_id) AS notes,
           COALESCE(SUM(returned), 0) AS returned,
           COALESCE(SUM(repeat_returned), 0) AS repeat_returned
      FROM memory_note_exposure
     WHERE day >= ?
  `).get(since);
  const notes = Number(totalsRow && totalsRow.notes) || 0;
  const returned = Number(totalsRow && totalsRow.returned) || 0;
  const repeatReturned = Number(totalsRow && totalsRow.repeat_returned) || 0;
  const top = db.prepare(`
    SELECT note_id,
           COALESCE(SUM(returned), 0) AS returned,
           COALESCE(SUM(repeat_returned), 0) AS repeat_returned
      FROM memory_note_exposure
     WHERE day >= ?
     GROUP BY note_id
     ORDER BY returned DESC, note_id ASC
     LIMIT ?
  `).all(since, EXPOSURE_TOP_NOTES).map((row) => ({
    note_id: row.note_id,
    returned: Number(row.returned) || 0,
    repeat_returned: Number(row.repeat_returned) || 0,
  }));
  const topReturned = top.reduce((sum, row) => sum + row.returned, 0);
  const byProof = db.prepare(`
    SELECT proof,
           COUNT(DISTINCT note_id) AS notes,
           COALESCE(SUM(returned), 0) AS returned,
           COALESCE(SUM(repeat_returned), 0) AS repeat_returned
      FROM memory_note_exposure
     WHERE day >= ?
     GROUP BY proof
     ORDER BY returned DESC, proof ASC
  `).all(since).map((row) => {
    const proofReturned = Number(row.returned) || 0;
    const proofRepeats = Number(row.repeat_returned) || 0;
    return {
      proof: row.proof,
      notes: Number(row.notes) || 0,
      returned: proofReturned,
      repeat_returned: proofRepeats,
      repeat_pct: pctOf(proofRepeats, proofReturned),
    };
  });
  return {
    source: 'memory_note_exposure',
    since,
    totals: { notes, returned, repeat_returned: repeatReturned, repeat_pct: pctOf(repeatReturned, returned) },
    // Concentration question: of every note handed back in this window, how much did the ten
    // busiest notes account for? A high share is a ranking problem, not a volume problem.
    top: { limit: EXPOSURE_TOP_NOTES, notes: top.length, returned: topReturned, share_pct: pctOf(topReturned, returned) },
    top_notes: top,
    by_proof: byProof,
    // Coverage question, on the SAME corpus `recall_stores` counts (the two recall extraction
    // methods): active notes that recall never returned inside this window. A missing `knowledge` table
    // withholds this one sub-metric rather than zeroing it.
    eligible: eligibleNotes(db, since),
  };
}

function eligibleNotes(db, since) {
  if (!tableExists(db, 'knowledge')) return { unavailable: NOT_RECORDED };
  const active = `
    FROM knowledge k
   WHERE k.status = 'active' AND k.extraction_method IN ('agent-memory', 'memory-file')`;
  const count = (where, params) => {
    const row = db.prepare(`SELECT COUNT(*) AS n ${where}`).get(...params);
    return Number(row && row.n) || 0;
  };
  const eligible = count(active, []);
  const neverReturned = count(
    `${active} AND k.id NOT IN (SELECT note_id FROM memory_note_exposure WHERE day >= ?)`,
    [since],
  );
  return { active: eligible, never_returned: neverReturned, never_returned_pct: pctOf(neverReturned, eligible) };
}

function ctmAttemptsSection(db, since) {
  if (!tableExists(db, 'session_diagnostics')) return { unavailable: 'table_missing' };
  const rows = db.prepare(`
    SELECT json_extract(details_json, '$.status') AS status,
           json_extract(details_json, '$.reason') AS reason,
           json_extract(details_json, '$.client') AS client,
           COUNT(*) AS n,
           AVG(CAST(json_extract(details_json, '$.elapsed_ms') AS REAL)) AS avg_ms
      FROM session_diagnostics
     WHERE event = 'agent-memory-attempt' AND created_at >= ?
     GROUP BY 1, 2, 3
     ORDER BY n DESC, status, reason, client
  `).all(since).map((row) => ({
    status: row.status,
    reason: row.reason,
    client: row.client,
    count: Number(row.n) || 0,
    avg_elapsed_ms: row.avg_ms === null || row.avg_ms === undefined ? null : Math.round(Number(row.avg_ms)),
  }));
  const degraded = db.prepare(`
    SELECT json_extract(details_json, '$.backend_codes') AS backend_codes,
           json_extract(details_json, '$.observation.omission_counts') AS omission_counts,
           COUNT(*) AS n
      FROM session_diagnostics
     WHERE event = 'agent-memory-attempt' AND created_at >= ?
       AND json_extract(details_json, '$.status') = 'degraded'
     GROUP BY 1, 2
     ORDER BY n DESC
  `).all(since).map((row) => ({
    backend_codes: row.backend_codes,
    omission_counts: row.omission_counts,
    count: Number(row.n) || 0,
  }));
  // These are CTM's per-prompt ATTEMPT rows — a diagnostic SAMPLE, one row per prompt
  // CTM chose to record — NOT the count of record for how often recall ran. The count of record is
  // `automatic_recall`, read from `mcp_tool_outcomes` (migration 108) in the one process that served
  // the call; `sample: true` says so in the data as well as in the render.
  return { rows, degraded, total: rows.reduce((sum, row) => sum + row.count, 0), sample: true };
}

// --- Registration ----------------------------------------------------------------

/**
 * Resolved lookups against unresolved lookups, per reason, on THIS machine.
 *
 * Where the numbers come from. CTM resolves the portable repository id per scope call and records one
 * `agent-memory-scope` diagnostic per answered call, carrying the FIXED reason beside its verdict
 * (`null` = an id was produced). This report reads databases, not CTM's memory, so it counts those
 * PERSISTED verdicts inside the window rather than the in-process since-boot counters that ride the
 * scope ANSWER (packages/ctm/lib/api/agent-memory.js). A verdict row that carries no portable
 * reason at all — written before, or by an answer that had no registration in play — is neither
 * resolved nor unresolved and is left out; when NO row carries one, the honest answer is
 * 'not recorded', never 0.
 */
function registrationSection(db, since) {
  if (!tableExists(db, 'session_diagnostics')) return { unavailable: 'table_missing' };
  const rows = db.prepare(`
    SELECT json_extract(details_json, '$.memory_repository_reason') AS reason, COUNT(*) AS n
      FROM session_diagnostics
     WHERE event = ?
       AND json_type(details_json, '$.memory_repository_reason') IS NOT NULL
       AND substr(COALESCE(created_at, ''), 1, 10) >= ?
     GROUP BY 1
     ORDER BY n DESC, 1
  `).all(SCOPE_DIAGNOSTIC_EVENT, since);
  if (!rows.length) return { unavailable: NOT_RECORDED };
  let resolved = 0;
  let total = 0;
  const unregistered = {};
  for (const row of rows) {
    const count = Number(row.n) || 0;
    total += count;
    // A JSON null (an id WAS produced) is the resolved bucket; a fixed code is the reason bucket.
    if (row.reason === null || row.reason === undefined) {
      resolved += count;
      continue;
    }
    const reason = String(row.reason);
    unregistered[reason] = (unregistered[reason] || 0) + count;
  }
  return { source: 'ctm-scope-diagnostics', since, resolved, unregistered, total };
}

// --- Native proof stamps ------------------------------------------------------------

// The stamp writes two halves into `knowledge.metadata_json`, read through json_type so a
// row that carries only one of them counts as unstamped — exactly the shape the writer refuses to
// leave behind (packages/agent/adapters/memory-file-knowledge.js).
const NATIVE_PROOF_ID = "$.native_proof.memory_repository_id";
const NATIVE_PROOF_REVISION = "$.native_proof.revision";

/**
 * Of the ACTIVE native memory-file notes THIS machine carries, how many have had the
 * local proof stamped on them (`metadata_json.native_proof` = the repository + the revision the
 * validator just hashed), and how many have not — split by whether the row originated here or
 * replicated in from another machine.
 *
 * Only the origin machine can ever prove a native note (the file lives here), so a foreign row is
 * expected to stay unstamped here and the split is what makes that legible rather than alarming. The
 * origin comes from `brain_row_clock` (the same predicate the recall path and the writer use: an
 * empty origin, or this machine's own instance id, is local). When the brain has no clock table — or
 * no local identity to compare against — the split cannot be answered and says so instead of
 * reporting every row as local; the stamped/unstamped totals stand on their own.
 */
function stampsSection(db) {
  if (!tableExists(db, 'knowledge')) return { unavailable: 'table_missing' };
  const hasOrigin = tableExists(db, 'brain_row_clock') && tableExists(db, 'brain_local_identity');
  const originExpr = hasOrigin
    ? `CASE WHEN COALESCE(c.origin_instance_id, '') = ''
                 OR c.origin_instance_id = (SELECT instance_id FROM brain_local_identity WHERE id = 1)
            THEN 'local' ELSE 'foreign' END`
    : `'${NOT_RECORDED}'`;
  const join = hasOrigin
    ? "LEFT JOIN brain_row_clock c ON c.table_name = 'knowledge' AND c.row_id = k.id"
    : '';
  const rows = db.prepare(`
    SELECT ${originExpr} AS origin,
           CASE WHEN json_type(k.metadata_json, '${NATIVE_PROOF_ID}') IS NOT NULL
                     AND json_type(k.metadata_json, '${NATIVE_PROOF_REVISION}') IS NOT NULL
                THEN 1 ELSE 0 END AS stamped,
           COUNT(*) AS n,
           MAX(k.last_confirmed) AS last_confirmed
      FROM knowledge k
      ${join}
     WHERE k.extraction_method = 'memory-file' AND k.status = 'active'
     GROUP BY 1, 2
     ORDER BY 1, 2 DESC
  `).all().map((row) => ({
    origin: String(row.origin),
    stamped: Number(row.stamped) === 1,
    count: Number(row.n) || 0,
    last_confirmed: row.last_confirmed,
  }));
  let stamped = 0;
  let total = 0;
  for (const row of rows) {
    total += row.count;
    if (row.stamped) stamped += row.count;
  }
  return {
    source: 'brain-native-proof',
    rows,
    total,
    stamped,
    unstamped: total - stamped,
    // 'not recorded' when the local/foreign split could not be answered (no clock / no identity).
    origin: hasOrigin ? 'recorded' : NOT_RECORDED,
  };
}

// --- Replication -----------------------------------------------------------------

// The closed set of fields a stalled direction is read for, and nothing else: a direction is named by
// its path / peer / domain, and the last observation by code and cause. Lengths are bounded so a
// hostile payload cannot grow the report.
const STALLED_FIELDS = Object.freeze([
  ['path', 'path'],
  ['peer', 'peer'],
  ['domain', 'domain'],
  ['last_ok_at', 'lastOkAt'],
  ['last_code', 'lastCode'],
  ['last_cause', 'lastCause'],
]);
const MAX_STALLED_FIELD_LEN = 120;

function boundedStalledDirection(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  for (const [key, from] of STALLED_FIELDS) {
    const value = raw[from];
    out[key] = typeof value === 'string' && value ? value.slice(0, MAX_STALLED_FIELD_LEN) : null;
  }
  return out;
}

/**
 * The replication directions CTM reports as stalled, beside THIS machine's own version
 * vector (the highest sequence it holds from each origin — the local half of every direction, read
 * from the local brain). One short read of the local CTM; when CTM cannot be read, or answers
 * something this report does not understand, the stalled list is 'not recorded' and the local
 * versions still print.
 */
function replicationSection(db, ctm) {
  const local = replicaPositionSection(db);
  const read = ctm && typeof ctm === 'object' ? ctm : null;
  const stalled = read && read.ok === true && Array.isArray(read.stalled)
    ? { rows: read.stalled }
    : { unavailable: (read && read.reason) || 'missing' };
  return {
    source: `ctm:${CTM_STATUS_PATH}`,
    stalled,
    local_version_vector: Array.isArray(local.rows) ? { rows: local.rows } : { unavailable: local.unavailable || 'table_missing' },
  };
}

/**
 * The ONE read of CTM's replication status. Never throws: `{ok:true, stalled:[...]}` or
 * `{ok:false, reason}` with a fixed reason (`missing`, `unsupported`, `unreachable`, `http_error`,
 * `bad_body`, `not_recorded`). `fetchImpl` is injectable so a test drives it with no server at all.
 *
 * The deadline is `AbortSignal.timeout` -- no `setTimeout` site of our own (the same reason
 * lib/hub-bridge-peer.js arms its dial that way): the read is abandoned at the deadline, never waited on.
 */
async function readCtmReplication({ baseUrl = null, fetchImpl = null, timeoutMs = CTM_READ_TIMEOUT_MS } = {}) {
  const base = typeof baseUrl === 'string' && baseUrl ? baseUrl.replace(/\/+$/, '') : null;
  if (!base) return { ok: false, reason: 'missing' };
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') return { ok: false, reason: 'unsupported' };
  const signal = AbortSignal.timeout(Math.max(1, Number(timeoutMs) || CTM_READ_TIMEOUT_MS));
  try {
    const response = await doFetch(`${base}${CTM_STATUS_PATH}`, {
      headers: { Accept: 'application/json' },
      signal,
    });
    const status = response && typeof response.status === 'number' ? response.status : null;
    if (status !== 200) return { ok: false, reason: 'http_error' };
    let parsed = null;
    try {
      parsed = JSON.parse(await response.text());
    } catch {
      return { ok: false, reason: 'bad_body' }; // expected: a non-JSON body is reported, never fatal
    }
    const replication = parsed && typeof parsed === 'object' ? parsed.replication : null;
    if (!replication || typeof replication !== 'object') return { ok: false, reason: NOT_RECORDED };
    const stalled = (Array.isArray(replication.stalled) ? replication.stalled : [])
      .map(boundedStalledDirection)
      .filter(Boolean);
    return { ok: true, stalled };
  } catch {
    // expected: CTM unreachable / timed out — the report says 'not recorded' and keeps its other sections
    return { ok: false, reason: 'unreachable' };
  }
}

// --- Fact graph --------------------------------------------------------------------------

/**
 * The three `knowledge` reads the `fact_graph` section needs, kept in THIS file because
 * tests/knowledge-read-bounds.test.js confines raw `FROM knowledge` SQL to bin/ (and brain/). The
 * result rows are handed to lib/memory-report-fact-graph.js, which owns the assembly, the day math and
 * the two other tables' queries.
 *
 * `available: false` (no `knowledge` table at all) is the ONLY degradation: the section still answers
 * zeros and empty arrays, exactly as an empty table does for the counts. `windows` comes from the
 * module so this WHERE bound and the printed 14-day series cannot drift apart.
 *
 * `knowledge` carries no `created_at`; `first_seen` IS its creation instant (insertKnowledge writes the
 * same instant into `first_seen` and `last_confirmed` — brain/memory-surface-store.js), so the day
 * bucket is `substr(first_seen, 1, 10)`, which is the UTC day of that ISO instant.
 */
function factGraphKnowledgeReads(db, windows) {
  if (!tableExists(db, 'knowledge')) return { available: false };
  const total = db.prepare(`
    SELECT COUNT(*) AS n FROM knowledge WHERE status = 'active' AND times_confirmed > 1
  `).get();
  return {
    available: true,
    activeByMethod: db.prepare(`
      SELECT extraction_method AS extraction_method, COUNT(*) AS n
        FROM knowledge
       WHERE status = 'active'
       GROUP BY 1
       ORDER BY n DESC, extraction_method
    `).all(),
    confirmedMoreThanOnce: total ? total.n : 0,
    addedByDay: db.prepare(`
      SELECT substr(first_seen, 1, 10) AS day, COUNT(*) AS added
        FROM knowledge
       WHERE substr(first_seen, 1, 10) >= ?
       GROUP BY 1
    `).all(windows.addedStartDay),
  };
}

// --- The uptake section ----------------------------------------------------------------

/** The widest unit sample one uptake build measures (`maxUnits`). */
const UPTAKE_MAX_UNITS = 3000;
/** The most distinct turns one uptake build reads — the section's cost bound (see the module). */
const UPTAKE_MAX_TURNS = uptakeReport.MAX_TURNS;

/**
 * The memda-level helpers the `oss` section module may not import for itself (dependency-lint's
 * `shared-memda` ladder). Required LAZILY, exactly like the review's `claimUtility`: this file is loaded
 * by every report test, and none of these should be pulled in unless a section actually builds.
 */
function uptakeDeps() {
  const gonogo = require('./memory-retrieval-gonogo');
  const { mulberry32 } = require('../memory/cluster-bootstrap');
  const { wilsonInterval, WILSON_Z } = require('../memory/wilson-interval');
  const recall = require('../brain/agent-memory-recall');
  const briefing = require('../context/agent-memory-briefing');
  const native = require('../brain/agent-memory-native');
  return {
    mulberry32,
    wilsonInterval,
    wilsonZ: WILSON_Z,
    noteProjectionForRow: recall.noteProjectionForRow,
    deliveredNoteText: briefing.deliveredNoteText,
    derivedNoteFromRow: native.derivedNoteFromRow,
    ledgerRowToWire: gonogo.ledgerRowToWire,
    createLocalTurnReader: gonogo.createLocalTurnReader,
  };
}

/** The `readNote` the section takes: the raw `knowledge` row, read where that SQL is allowed to live. */
function uptakeNoteReader(brainDb) {
  const statement = brainDb.prepare('SELECT * FROM knowledge WHERE id = ?');
  return (id) => statement.get(String(id)) || null;
}

/** One raw `knowledge` row by id on an open read-only handle, for the offline eval studies (raw SQL stays in bin/). */
function readKnowledgeRow(brainDb, id) {
  return uptakeNoteReader(brainDb)(id);
}

/**
 * Build the `uptake` section over `since`..`generatedAt`. CTM's ledger (`injections`) and the brain are
 * opened READ-ONLY through this file's own openers and closed again. Never throws: a missing or
 * unreadable side degrades the one section to `{unavailable: <reason>}`, like every other section.
 *
 * @param {{ injections?:string|object, brainDb?:string|object, since:string, generatedAt?:Date,
 *           maxUnits?:number, maxTurns?:number, readTurn?:Function, renderRecord?:Function }} input
 * @returns {Promise<object>}
 */
async function buildUptakeSection({
  injections = null, brainDb: brainSource = null, since, generatedAt = new Date(),
  maxUnits = UPTAKE_MAX_UNITS, maxTurns = UPTAKE_MAX_TURNS, readTurn, renderRecord, deps = null,
} = {}) {
  const ctm = openSource(injections, openCtmLedger);
  const brain = openSource(brainSource, openReadonly);
  try {
    if (!ctm.db || !brain.db) return { unavailable: 'missing' };
    return await uptakeReport.uptakeSection({
      ctmDb: ctm.db,
      brainDb: brain.db,
      sinceMs: Date.parse(`${since}T00:00:00Z`),
      untilMs: generatedAt.getTime(),
      readNote: uptakeNoteReader(brain.db),
      readTurn,
      renderRecord,
      maxUnits,
      maxTurns,
      deps: deps || uptakeDeps(),
    });
  } catch (error) {
    // REPORT: a degraded section is loud on stderr and still a countable report on stdout.
    process.stderr.write(`memory-usage-report: uptake unavailable (${error && error.message})\n`);
    return { unavailable: 'query_failed' };
  } finally {
    for (const opened of [ctm, brain]) {
      if (opened.owned && opened.db) {
        try {
          opened.db.close();
        } catch {
          // expected: the read is finished; a handle that will not close has nothing left to release
        }
      }
    }
  }
}

/**
 * Build the whole report. `brainDb` / `telemetryDb` are path strings (or an already-open
 * read-only handle a test supplied); `since` is a YYYY-MM-DD UTC day. Never throws for a
 * missing database, a missing table or a failing query — each degrades to
 * `{unavailable: <reason>}`, where the reason is one of `missing`, `open_failed`,
 * `table_missing` or `query_failed`.
 *
 * `ctm` is the result of `readCtmReplication()` and `injectionCost` the result of
 * `readInjectionCost()` (the caller performs the network reads, so this function stays synchronous);
 * omitted/`null` means the CTM side was not read at all and `injection_cost` degrades to
 * `{unavailable: 'missing'}` — the same shape every other section takes with no source.
 *
 * `injections` is CTM's own base database (a path, or an already-open handle a test supplied), read
 * read-only by the `plan_telemetry` section; `null` degrades that section to
 * `{unavailable: 'missing'}` like any other section with no source.
 *
 * `uptake` is the section, already built by `buildUptakeSection` (its turn reads are async, so the
 * caller — `main`, or a test — performs them and passes the result IN, exactly like `injectionCost`);
 * omitted/`null` means it was not built and degrades to `{unavailable: 'missing'}`.
 */
function buildReport({
  brainDb = null, telemetryDb = null, injections = null, since = defaultSince(), generatedAt = new Date(),
  ctm = null, injectionCost = null, uptake = null, memoryDir = null,
} = {}) {
  const brainPath = sourceLabel(brainDb);
  return {
    since,
    generated_at: generatedAt.toISOString(),
    identity: withSource(brainDb, 'identity', (db) => identitySection(db, brainPath)),
    importer: withSource(brainDb, 'importer', importerSection),
    automatic_recall: withSource(brainDb, 'automatic_recall', (db) => automaticRecallSection(db, since)),
    explicit_reads: withSource(brainDb, 'explicit_reads', (db) => explicitReadsSection(db, since)),
    member_outcomes: withSource(brainDb, 'member_outcomes', (db) => memberOutcomesSection(db, since)),
    exposure: withSource(brainDb, 'exposure', (db) => exposureSection(db, since)),
    replica_position: withSource(brainDb, 'replica_position', replicaPositionSection),
    recall_stores: withSource(brainDb, 'recall_stores', recallStoresSection),
    ctm_attempts: withSource(telemetryDb, 'ctm_attempts', (db) => ctmAttemptsSection(db, since)),
    registration: withSource(telemetryDb, 'registration', (db) => registrationSection(db, since)),
    stamps: withSource(brainDb, 'stamps', stampsSection),
    replication: withSource(brainDb, 'replication', (db) => replicationSection(db, ctm)),
    // The store-health section, built by the health module through the SAME read-only
    // handle and the SAME `eligibleNotes` / `pctOf` / `tableExists` helpers `exposure` uses.
    store_health: withSource(brainDb, 'store_health', (db) => health.storeHealthSection(db, since, {
      tableExists, eligibleNotes, pctOf, nowMs: generatedAt.getTime(),
    })),
    // The index-hygiene finding over `--memory-dir`; no dir/index is `{unavailable: …}`.
    index_hygiene: health.indexHygieneSection(memoryDir, { now: generatedAt, check: checkHygiene }),
    // The injection-cost section was read by the caller's ONE paged CTM read; not read at
    // all means `{unavailable: 'missing'}`, exactly like a null database for every other section.
    injection_cost: injectionCost || { unavailable: 'missing' },
    // The effectiveness section, built by its own module through the SAME read-only
    // handle and the SAME `tableExists` probe every other brain section uses. A brain that has not run
    // migration 115 degrades to `{unavailable: 'table_missing'}` — never to zeros.
    effectiveness: withSource(brainDb, 'effectiveness', (db) => effectiveness.effectivenessSection(db, since, { tableExists })),
    // The fact-graph section, assembled by its own module from the three `knowledge` reads above
    // and its OWN reads of `knowledge_recall` / `model_usage_ledger`. `generatedAt` is the injectable
    // "now"; the 30-day and 14-day windows are derived from it, never from the `--since` flag.
    fact_graph: withSource(brainDb, 'fact_graph', (db) => {
      const windows = factGraph.factGraphWindows(generatedAt.getTime());
      return factGraph.factGraphSection(db, {
        tableExists, windows, facts: factGraphKnowledgeReads(db, windows),
      });
    }),
    // The planner-telemetry section — CTM's `memory_injections` ledger read read-only
    // through CTM's own base database. A run with no ledger path degrades to `{unavailable: 'missing'}`
    // like every other section; its query and printer live in `./memory-usage-plan-section`.
    plan_telemetry: withSource(injections, 'plan_telemetry', (db) => planSectionModule.planSection(db, { tableExists }), openCtmLedger),
    // The uptake section, built by its own module through the SAME CTM base database and
    // the SAME read-only opener `plan_telemetry` uses. Its turn reads are async, so `main` builds it
    // BEFORE this call and passes the result in — like `injection_cost` above, not read at all means
    // `{unavailable: 'missing'}`.
    uptake: uptake || { unavailable: 'missing' },
  };
}

// --- text rendering --------------------------------------------------------------------------

function formatTable(headers, rows) {
  const cells = rows.map((row) => row.map((value) => (value === null || value === undefined ? '' : String(value))));
  const widths = headers.map((header, index) => cells.reduce((width, row) => Math.max(width, row[index].length), header.length));
  const render = (row) => row
    .map((value, index) => String(value === null || value === undefined ? '' : value).padEnd(widths[index]))
    .join('  ')
    .replace(/ +$/, '');
  return [render(headers), ...cells.map(render)].join('\n');
}

/** Aligned text tables, one `## <section>` header per key in SECTIONS. */
function renderText(report) {
  const out = [];
  const header = (name) => out.push(`## ${name}`);
  const degraded = (section) => out.push(`  unavailable: ${section.unavailable}`);

  header('identity');
  if (report.identity.unavailable) degraded(report.identity);
  else {
    out.push(formatTable(['field', 'value'], [
      ['brain_path', report.identity.brain_path],
      ['instance_id', report.identity.instance_id],
      ['memories', report.identity.memories],
      ['knowledge', report.identity.knowledge],
    ]));
  }

  header('importer');
  if (report.importer.unavailable) degraded(report.importer);
  else renderImporter(out, report.importer, { NOT_RECORDED, formatTable });

  header('automatic_recall');
  if (report.automatic_recall.unavailable) degraded(report.automatic_recall);
  else {
    const section = report.automatic_recall;
    out.push(`  since ${report.since}`);
    out.push(formatTable(['day', 'outcome', 'reason', 'calls', 'avg_ms'],
      section.rows.map((row) => [row.day, row.outcome, row.reason, row.calls, row.avg_ms])));
    out.push(`  totals: calls=${section.totals.calls} ok=${section.totals.ok} ok_pct=${section.totals.ok_pct}`);
    out.push(`  totals_source: ${section.totals_source}`);
  }

  header('explicit_reads');
  if (report.explicit_reads.unavailable) degraded(report.explicit_reads);
  else {
    const section = report.explicit_reads;
    out.push(formatTable(['tool', 'outcome', 'reason', 'calls', 'avg_ms'],
      section.rows.map((row) => [row.tool, row.outcome, row.reason, row.calls, row.avg_ms])));
    out.push(`  total_calls: ${section.total_calls}`);
    // The supervisor's own probe traffic, on its own line and never inside the totals above.
    const supervisor = section.supervisor || { calls: 0, tools: [] };
    out.push(`  supervisor (excluded): calls=${supervisor.calls}${supervisor.tools.length ? ` tools=${supervisor.tools.join(',')}` : ''}`);
  }

  header('member_outcomes');
  if (report.member_outcomes.unavailable) degraded(report.member_outcomes);
  else {
    const section = report.member_outcomes;
    out.push(formatTable(['operation', 'member', 'role', 'outcome', 'code', 'calls', 'avg_ms'],
      section.rows.map((row) => [row.operation, row.member, row.role, row.outcome, row.code, row.calls, row.avg_ms])));
    out.push(`  total_calls: ${section.total_calls}`);
  }

  header('exposure');
  if (report.exposure.unavailable) degraded(report.exposure);
  else {
    const section = report.exposure;
    out.push(`  since ${section.since}`);
    out.push(`  notes returned at least once: ${section.totals.notes}`);
    out.push(`  returns: ${section.totals.returned} repeat_returned=${section.totals.repeat_returned} repeat_pct=${section.totals.repeat_pct}`);
    out.push(`  top ${section.top.limit} notes: ${section.top.notes} notes, ${section.top.returned} returns, share_pct=${section.top.share_pct}`);
    out.push(formatTable(['note_id', 'returned', 'repeat_returned'],
      section.top_notes.map((row) => [row.note_id, row.returned, row.repeat_returned])));
    out.push('  by proof:');
    out.push(formatTable(['proof', 'notes', 'returned', 'repeat_returned', 'repeat_pct'],
      section.by_proof.map((row) => [row.proof, row.notes, row.returned, row.repeat_returned, row.repeat_pct])));
    if (section.eligible.unavailable) out.push(`  eligible unavailable: ${section.eligible.unavailable}`);
    else {
      out.push(`  active eligible notes: ${section.eligible.active} never_returned=${section.eligible.never_returned} never_returned_pct=${section.eligible.never_returned_pct}`);
    }
  }

  header('replica_position');
  if (report.replica_position.unavailable) degraded(report.replica_position);
  else {
    out.push(formatTable(['origin_instance_id', 'max_seq'],
      report.replica_position.rows.map((row) => [row.origin_instance_id, row.max_seq])));
  }

  header('recall_stores');
  if (report.recall_stores.unavailable) degraded(report.recall_stores);
  else {
    const section = report.recall_stores;
    out.push(formatTable(['extraction_method', 'status', 'policy_version', 'count', 'last_confirmed'],
      section.knowledge.rows.map((row) => [row.extraction_method, row.status, row.policy_version, row.count, row.last_confirmed])));
    out.push(`  knowledge total: ${section.knowledge.total}`);
    if (section.memory_file_origins.unavailable) out.push(`  memory_file_origins unavailable: ${section.memory_file_origins.unavailable}`);
    else {
      out.push('  memory_file_origins:');
      out.push(formatTable(['origin_instance_id', 'count', 'last_confirmed'],
        section.memory_file_origins.rows.map((row) => [row.origin_instance_id, row.count, row.last_confirmed])));
      out.push(`  memory_file total: ${section.memory_file_origins.total}`);
    }
  }

  header('ctm_attempts');
  if (report.ctm_attempts.unavailable) degraded(report.ctm_attempts);
  else {
    const section = report.ctm_attempts;
    out.push(formatTable(['status', 'reason', 'client', 'count', 'avg_elapsed_ms'],
      section.rows.map((row) => [row.status, row.reason, row.client, row.count, row.avg_elapsed_ms])));
    out.push(`  total: ${section.total}`);
    // Say out loud that these are a SAMPLE — the recall totals above come from
    // `mcp_tool_outcomes`, not from here.
    out.push('  sample: true (one row per prompt CTM recorded; recall totals come from automatic_recall / mcp_tool_outcomes)');
    out.push('  degraded:');
    out.push(formatTable(['backend_codes', 'omission_counts', 'count'],
      section.degraded.map((row) => [row.backend_codes, row.omission_counts, row.count])));
  }

  header('registration');
  if (report.registration.unavailable) degraded(report.registration);
  else {
    const section = report.registration;
    out.push(`  since ${section.since} (${section.source})`);
    out.push(`  resolved: ${section.resolved}`);
    const reasons = Object.entries(section.unregistered);
    out.push(`  unregistered: ${reasons.length ? reasons.map(([reason, count]) => `${reason}=${count}`).join(', ') : NOT_RECORDED}`);
    out.push(`  total: ${section.total}`);
  }

  header('stamps');
  if (report.stamps.unavailable) degraded(report.stamps);
  else {
    const section = report.stamps;
    out.push(`  origin split: ${section.origin}`);
    out.push(formatTable(['origin', 'proof', 'count', 'last_confirmed'],
      section.rows.map((row) => [row.origin, row.stamped ? 'stamped' : 'unstamped', row.count, row.last_confirmed])));
    out.push(`  total: ${section.total} (stamped=${section.stamped} unstamped=${section.unstamped})`);
  }

  header('replication');
  if (report.replication.unavailable) degraded(report.replication);
  else {
    const section = report.replication;
    if (section.stalled.unavailable) out.push(`  stalled: ${NOT_RECORDED} (${section.stalled.unavailable})`);
    else {
      out.push(`  stalled (${section.source}):`);
      out.push(formatTable(['path', 'peer', 'domain', 'last_ok_at', 'last_code', 'last_cause'],
        section.stalled.rows.map((row) => [row.path, row.peer, row.domain, row.last_ok_at, row.last_code, row.last_cause])));
      out.push(`  stalled total: ${section.stalled.rows.length}`);
    }
    if (section.local_version_vector.unavailable) {
      out.push(`  local_version_vector: ${NOT_RECORDED} (${section.local_version_vector.unavailable})`);
    } else {
      out.push('  local_version_vector:');
      out.push(formatTable(['origin_instance_id', 'max_seq'],
        section.local_version_vector.rows.map((row) => [row.origin_instance_id, row.max_seq])));
    }
  }

  // The store-health block, printed by lib/memory-report-health.js (lifted out so this
  // file stays under its 1,500-line cap — the same pattern as injection_cost below).
  header('store_health');
  out.push(...health.renderStoreHealth(report.store_health, { NOT_RECORDED }));

  // The auto-memory index-hygiene finding, printed next to store_health.
  header('index_hygiene');
  out.push(...health.renderIndexHygiene(report.index_hygiene));

  // The injection-cost block, printed by its own module-scope function so renderText stays
  // inside its own-line budget; percentiles render as p50/p95 and the token line stays labelled an
  // estimate. Output is byte-identical to the inline block it replaces.
  header('injection_cost');
  out.push(...renderInjectionCost(report.injection_cost, { NOT_RECORDED, formatTable }));

  // The effectiveness printer lives in lib/memory-report-effectiveness.js (extracted so
  // renderText returns under its lint:file-size own-line budget); output is unchanged.
  header('effectiveness');
  out.push(...effectiveness.renderEffectiveness(report.effectiveness, { NOT_RECORDED, formatTable }));

  // The fact-graph block, printed by its own module (renderText is a ratcheted function).
  header('fact_graph');
  out.push(...factGraph.renderFactGraph(report.fact_graph, { formatTable }));

  // The plan-telemetry block, printed by its own module (renderText is a budgeted function).
  header('plan_telemetry');
  out.push(...planSectionModule.renderPlanSection(report.plan_telemetry, { NOT_RECORDED, formatTable }));

  // The uptake block, printed by its own module — observational label first, and the floor
  // ALARM line ahead of everything else in the section when it fires.
  header('uptake');
  out.push(...uptakeReport.renderUptake(report.uptake, { NOT_RECORDED, formatTable }));
  return out.join('\n');
}

// The `injection_cost` printer, lifted to module scope for the same reason as `renderImporter` below and
// lib/memory-report-effectiveness.js's renderEffectiveness: renderText is a budgeted function
// (lint/file-size.config.json `frozenFunctions` + tools/file-size-lint.js's oss function-size export view),
// and a self-contained printer belongs beside the section it prints. It needed three
// renderText lines for `plan_telemetry`, so this block moved out to pay for them. Output is
// byte-identical to the inline block it replaces.
function renderInjectionCost(section, { NOT_RECORDED, formatTable }) {
  if (section.unavailable) return [`  unavailable: ${section.unavailable}`];
  const out = [];
  const pair = (percentile) => (percentile === null || percentile === undefined
    ? NOT_RECORDED
    : `${percentile.p50}/${percentile.p95}`);
  out.push(`  source ${section.source} (rows=${section.rows_total} pages=${section.pages}${section.truncated ? ' truncated=true' : ''})`);
  out.push(`  unjoinable: ${section.unjoinable} unconfirmed: ${section.unconfirmed}`);
  out.push(`  notice_chars p50/p95: ${pair(section.notice_chars)}`);
  out.push(`  est_tokens p50/p95: ${pair(section.est_tokens)} (estimate: ${section.est_tokens.estimate})`);
  out.push(`  elapsed_ms p50/p95: ${pair(section.elapsed_ms)}`);
  out.push(`  notes_per_injection p50/p95: ${pair(section.notes_per_injection)}`);
  out.push('  rows by arm/outcome/client:');
  out.push(formatTable(['arm', 'outcome', 'client', 'count'],
    section.rows_by.rows.map((row) => [row.arm, row.outcome, row.client, row.count])));
  return out;
}

// The `importer` section's printer, lifted to module scope for the same reason as
// lib/memory-report-effectiveness.js's renderEffectiveness: renderText is a ratcheted function
// (lint/file-size.config.json `frozenFunctions` + the oss function-size export view), and a
// self-contained printer with its own local helper (codeMap) belongs beside the module it prints.
// Output is byte-identical to the inline block it replaces.
function renderImporter(out, section, { NOT_RECORDED, formatTable }) {
  const notRecorded = (value) => (value === null || value === undefined ? NOT_RECORDED : value);
  const codeMap = (value) => {
    if (value === null || value === undefined) return NOT_RECORDED;
    const entries = Object.entries(value);
    return entries.length ? entries.map(([code, count]) => `${code}=${count}`).join(', ') : NOT_RECORDED;
  };
  out.push(formatTable(['adapter', 'last_pass_at', 'items_seen', 'unreadable_total', 'unreadable_by_code', 'error_code'],
    section.rows.map((row) => [
      row.adapter, notRecorded(row.last_pass_at), notRecorded(row.items_seen),
      notRecorded(row.unreadable_total), codeMap(row.unreadable_by_code), notRecorded(row.error_code),
    ])));
}

// --- CLI -------------------------------------------------------------------------------------

function parseArgv(argv) {
  const opts = { since: null, json: false, review: false, brain: null, telemetry: null, injections: null, ctm: null, memoryDir: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') opts.json = true;
    else if (arg === '--review') opts.review = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--since' || arg === '--brain' || arg === '--telemetry' || arg === '--injections' || arg === '--ctm' || arg === '--memory-dir') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value`);
      index += 1;
      if (arg === '--since') {
        if (!DATE_RE.test(value)) throw new UsageError(`--since must be a YYYY-MM-DD UTC day (got ${value})`);
        opts.since = value;
      } else if (arg === '--brain') opts.brain = value;
      else if (arg === '--ctm') opts.ctm = value;
      else if (arg === '--injections') opts.injections = value;
      else if (arg === '--memory-dir') opts.memoryDir = value;
      else opts.telemetry = value;
    } else {
      throw new UsageError(`unknown argument: ${arg}`);
    }
  }
  opts.since = opts.since || defaultSince();
  return opts;
}

async function main(argv = process.argv.slice(2), io = { out: process.stdout, err: process.stderr }, deps = {}) {
  let opts;
  try {
    opts = parseArgv(argv);
  } catch (error) {
    // expected: a malformed flag is a usage error, never a partial run
    io.err.write(`${error.message}\n${USAGE}\n`);
    return EXIT.usage;
  }
  if (opts.help) {
    io.out.write(`${USAGE}\n`);
    return EXIT.ok;
  }
  const paths = resolvePaths({ brain: opts.brain, telemetry: opts.telemetry, injections: opts.injections });
  // `--review` REPLACES the normal report. It shares the normal report's ONE CTM
  // replication read and adds ONE paged read of the injection ledger over a 14-day window (the
  // week-over-week span needs); both never throw, so the review always answers.
  if (opts.review) {
    const nowMs = deps.nowMs || Date.now();
    const ctm = await readCtmReplication({
      baseUrl: opts.ctm || ctmBaseUrl(),
      fetchImpl: deps.fetchImpl || null,
      timeoutMs: deps.ctmTimeoutMs,
    });
    const injections = await review.readInjectionRows({
      baseUrl: opts.ctm || ctmBaseUrl(),
      fetchImpl: deps.fetchImpl || null,
      sinceMs: nowMs - 14 * 24 * 60 * 60 * 1000,
      timeoutMs: deps.ctmTimeoutMs,
    });
    const reviewReport = review.buildReview({
      brainDb: paths.brain, telemetryDb: paths.telemetry, ctm, injections, now: new Date(nowMs),
      deps: {
        openReadonly, tableExists, memoryReadTools: MEMORY_READ_TOOLS, claimUtility,
        plannerFallbackOutcomes: FALLBACK_ABSTAIN_OUTCOMES,
      },
    });
    // A `planner_fallback` FAIL is ALSO named in Memda's runtime ledger (counts only), so
    // the failure survives the report that found it. Best-effort and never fatal — see the helper.
    recordPlannerFallbackEvent(reviewReport, deps.brainWrite || null);
    io.out.write(opts.json ? `${JSON.stringify(reviewReport, null, 2)}\n` : `${review.renderReview(reviewReport)}\n`);
    return EXIT.ok;
  }
  // One short read of the LOCAL CTM for the replication section. It never throws: an
  // unreachable CTM is 'not recorded' and every other section still answers.
  const ctm = await readCtmReplication({
    baseUrl: opts.ctm || ctmBaseUrl(),
    fetchImpl: deps.fetchImpl || null,
    timeoutMs: deps.ctmTimeoutMs,
  });
  // The injection-cost section's OWN paged CTM read. `--since` is a UTC day; the ledger is
  // keyed by epoch ms, so the window start is that day's 00:00:00Z. Never throws; an unreachable CTM is
  // `{unavailable}` and every other section still answers.
  const injectionCost = await health.readInjectionCost({
    baseUrl: opts.ctm || ctmBaseUrl(),
    fetchImpl: deps.fetchImpl || null,
    sinceMs: Date.parse(`${opts.since}T00:00:00Z`),
    nowMs: deps.nowMs || Date.now(),
    timeoutMs: deps.ctmTimeoutMs,
  });
  // The uptake section's own read of CTM's base ledger and the brain — its turn reads are
  // async, so it is built first and handed to `buildReport` beside the injection-cost section. It never
  // throws: no ledger, no brain or any read failure degrades the ONE section and every other still answers.
  const uptake = await buildUptakeSection({
    injections: paths.injections, brainDb: paths.brain, since: opts.since,
    generatedAt: new Date(deps.nowMs || Date.now()),
  });
  const report = buildReport({
    brainDb: paths.brain, telemetryDb: paths.telemetry, injections: paths.injections,
    since: opts.since, ctm, injectionCost, uptake, memoryDir: opts.memoryDir,
  });
  io.out.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : `${renderText(report)}\n`);
  return EXIT.ok;
}

if (require.main === module) {
  main().then((code) => {
    process.exitCode = code;
  }, () => {
    // expected: an unexpected failure is still a report-shaped exit, never a stack trace on stdout
    process.exitCode = EXIT.usage;
  });
}

/** The ONE event a `planner_fallback` FAIL writes — machine + counts, `fallback N/M`, no
 * query/plan/note — or null when the review's check neither exists nor FAILed (PASS and NO-DATA: none). */
function plannerFallbackEvent(reviewReport) {
  const entry = (reviewReport && reviewReport.checks ? reviewReport.checks : []).find((row) => row.id === 'planner_fallback');
  if (!entry || entry.status !== 'FAIL' || !entry.counts) return null;
  return { source: 'memda.memory-review', event_type: 'planner_fallback', channel: reviewReport.machine || null,
    status: `fallback ${entry.counts.fallback}/${entry.counts.runs}` };
}

// REPORT disposition (AGENTS.md §"silent catch"): one fixed reason and a bounded code (the error's own
// `code` first, then its class — the planner's own convention), never its message.
function _reportPlannerFallbackWriteFailure(error) {
  console.error(`[memory-review] catch (reason=planner_fallback_event_failed class=${(error && (error.code || error.name)) || typeof error})`);
}

/** Append that event through the house brain-write seam. Best-effort, never fatal: the report
 * is otherwise read-only, so a process with no writable brain reports the failure out of band and still
 * prints. Resolution AND write sit in the one guard — `loops/brain-write` requires brain.js, whose
 * load-time owner guard throws under `CTM_PROCESS_ROLE`, and that must degrade, never escape. */
function recordPlannerFallbackEvent(reviewReport, brainWrite = null) {
  const event = plannerFallbackEvent(reviewReport);
  if (!event) return null;
  try {
    const write = brainWrite || require('../loops/brain-write').brainWrite;
    Promise.resolve(write('appendRuntimeEvent', event)).catch(_reportPlannerFallbackWriteFailure);
  } catch (error) {
    _reportPlannerFallbackWriteFailure(error);
  }
  return event;
}

module.exports = {
  readKnowledgeRow,
  EXIT,
  SECTIONS,
  MEMORY_READ_TOOLS,
  NATIVE_IMPORT_ADAPTERS,
  USAGE,
  importerSection,
  registrationSection,
  replicationSection,
  readCtmReplication,
  buildReport,
  buildUptakeSection,
  renderText,
  resolvePaths,
  openReadonly,
  defaultSince,
  parseArgv,
  // The event builder/append, exported so a test drives its FAIL and failed-append paths.
  plannerFallbackEvent,
  recordPlannerFallbackEvent,
  main,
};
