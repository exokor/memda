'use strict';

// The injection-ledger READ
// — the SQL, the two schema probes and the typed verdict vocabulary — as a LEAF module.
//
// WHY A LEAF. The read is used on BOTH threads: inside the read-pool worker (as the body of the
// declared op `readMemoryInjections`) and inline in a process that never started a pool
// (lib/api/agent-memory-injections.js#readLedger). Keeping one copy is what stops the two paths from
// drifting — but it must not be kept by requiring lib/read-pool-extension-ops.js from the route
// module: that module carries the OTHER ops (`readOwnerEvidence` -> lib/owner-evidence-rows.js ->
// lib/program/* -> bin/*), so a require of it pulls that whole closure into every module that reaches
// a route through lib/agent-memory-bootstrap.js, and the test-reach ratchet counts a hub per file in
// it. This module requires nothing but `node:path`, so either thread may load it and nothing heavy
// comes along. lib/read-pool-extension-ops.js re-exports `readMemoryInjectionsFromDb` for the op
// dispatcher and its existing callers.
//
// An unreadable ledger is an ERROR, never an empty page: `memory_injections` is
// created by migration v76 and lives on the always-base-resident `firehose` handle, so "no handle" or
// "no such table on this handle" is a FAULT. The caller answers 503 `{error:'ledger_unavailable',
// reason, db_file}` — `no_handle` / `no_table` / `read_failed` — and `db_file` is the handle's
// BASENAME only: never a directory, never SQL text, never row content. A readable table with no rows
// is still `{status:'ok', rows:[]}`: that is a real answer, not a fault.
//
// The `kind:'row'`
// read — the turn route's own read — ALSO answers `in_context_ids`: the note ids the turn's session was
// ALREADY handed in its current, uncompacted context. They are computed HERE, inside the SAME off-thread
// op call, so the turn route makes no main-DB read on the serving thread (lib/main-db-census.js refuses
// one inside the request zone) and still leaves the request thread exactly once.
//
// TWO DATABASES, NOT ONE (the production topology — the reason this read takes a SECOND handle).
// `ctm_runtime_events` is classified TELEMETRY (lib/db-domain-tables.js:363) and physically lives in
// `<dataDir>/telemetry.db`; the injection ledger (`memory_injections`) is classified FIREHOSE and stays
// in `<dataDir>/task-manager.db`. They are DIFFERENT files. Reading runtime events on the ledger handle
// therefore answers `no such table: ctm_runtime_events` in production and would make every turn report
// `runtime_events_unavailable` with no credit ever recorded. The caller (the read-pool worker, or the
// route's pool-less inline read) resolves the runtime-events handle for the turn's session and passes it
// as `runtimeEventsDb`; THIS op reads the ledger from `db` and the compaction bound from `runtimeEventsDb`.
// A `runtimeEventsDb` of null (no handle was reachable) is the closed `runtime_events_unavailable`, never
// a guess and never a throw.
//
// The two reads are the turn's own: the newest `context_compacted`/`compact_boundary` of the row's session
// STRICTLY before the row's `at_ms` (one indexed `idx_ctm_runtime_events_session_type` DESC LIMIT 1 seek
// per event type, the same shape db.latestRuntimeEventOfTypes uses), then the delivered `inject` note ids
// of that session with `at_ms` in `[compaction, at_ms)`, most recent first, deduped, capped at 10. A read
// failure is a CLOSED code beside an empty list, never a throw: an absent/unreadable runtime-events
// handle/table is `runtime_events_unavailable`, a failing ledger window query is `ledger_unavailable`.

const path = require('node:path');

// The in-context bound (the spec's own cap, narrower than the wire's 64), the two closed
// failure codes, and the compaction event types. Held HERE, beside the query that applies them.
const MAX_IN_CONTEXT_IDS = 10;
const IN_CONTEXT_RUNTIME_UNAVAILABLE = 'runtime_events_unavailable';
const IN_CONTEXT_LEDGER_UNAVAILABLE = 'ledger_unavailable';
const COMPACTION_EVENT_TYPES = Object.freeze(['context_compacted', 'compact_boundary']);
// The delivered-id scan bound: a row holds at most MAX_NOTES (20) ids, so 200 newest rows is always
// enough to collect 10 distinct ones — the walk stops the moment it has them (the store's own bound).
const DELIVERED_SCAN_ROWS = 200;

// The exact column list of a ledger row: named explicitly (never SELECT *) so a future column cannot
// reach the wire by accident. lib/api/agent-memory-injections.js#toWireRow maps exactly these.
//
// The two PLAN-telemetry
// columns v76's ledger did not carry (v85's `ALTER TABLE memory_injections ADD COLUMN`) are
// appended to the canonical list. `plan_outcome` is the planner's closed verdict and
// `planner_ms` its bounded measurement; both are NULL for a row written before the feature.
const MEMORY_INJECTIONS_BASE_COLUMNS = `receipt_id, session_id, prompt_id, client, arm, outcome, carrier_stage, job_kind,
        note_ids_json, ranks_json, scores_json, notice_chars, elapsed_ms, holdout_u, at_ms, updated_at_ms`;
const MEMORY_INJECTIONS_PLAN_COLUMNS = 'plan_outcome, planner_ms';
// A PRE-v85 database (the columns absent) must still answer: the two plan fields then read as NULL in
// the SAME positions, so the wire shape never changes with the schema version ("a pre-v85 DB
// still lists"). The reader picks between this and MEMORY_INJECTIONS_PLAN_COLUMNS from a PRAGMA probe.
const MEMORY_INJECTIONS_LEGACY_PLAN_COLUMNS = 'NULL AS plan_outcome, NULL AS planner_ms';
// The RETRIEVAL-provenance column v87 adds
// (`ALTER TABLE memory_injections ADD COLUMN provenance_json TEXT`, idempotence reader: it already
// exposes `ranks`, so it exposes this too). The same rule as the plan pair: a PRE-v87 database reads it
// as a typed NULL in the SAME position, so the wire shape never changes with the schema version and the
// reader never branches on the column's presence. The value is the SAME parallel array the store wrote —
// one bounded {leg, query_index, query_rank} per note id, aligned index-for-index with `note_ids_json`.
const MEMORY_INJECTIONS_PROVENANCE_COLUMNS = 'provenance_json';
const MEMORY_INJECTIONS_LEGACY_PROVENANCE_COLUMNS = 'NULL AS provenance_json';
// The telemetry fragment per handle: the caller may page many times, so the probe is cached on the
// handle object itself (a WeakMap, so a closed handle is collectable). `undefined` = not probed yet.
const _telemetryColumnsByHandle = new WeakMap();

/**
 * The telemetry-column fragment for THIS handle — the real plan/provenance columns on a v85/v87
 * database, or typed NULLs on an older one. Throws only when the PROBE itself fails, which the caller
 * reports as `read_failed` (never as an empty page): a schema that cannot be read is a fault, the same
 * rule the table probe in readMemoryInjectionsFromDb applies.
 */
function memoryInjectionsTelemetryColumns(db) {
  const cached = _telemetryColumnsByHandle.get(db);
  if (typeof cached === 'string') return cached;
  const names = new Set(db.prepare('PRAGMA table_info(memory_injections)').all().map((row) => row && row.name));
  const plan = names.has('plan_outcome') && names.has('planner_ms')
    ? MEMORY_INJECTIONS_PLAN_COLUMNS
    : MEMORY_INJECTIONS_LEGACY_PLAN_COLUMNS;
  const provenance = names.has('provenance_json')
    ? MEMORY_INJECTIONS_PROVENANCE_COLUMNS
    : MEMORY_INJECTIONS_LEGACY_PROVENANCE_COLUMNS;
  const fragment = `${plan}, ${provenance}`;
  _telemetryColumnsByHandle.set(db, fragment);
  return fragment;
}

/** The full SELECT list for one handle: the v76 columns plus whatever telemetry shape this schema has. */
function memoryInjectionsSelectList(db) {
  return `${MEMORY_INJECTIONS_BASE_COLUMNS}, ${memoryInjectionsTelemetryColumns(db)}`;
}
// The reader's own page bounds (lib/api/agent-memory-injections.js DEFAULT_LIMIT / MAX_LIMIT): the op
// re-applies them so a caller cannot widen the page past the declared maxRows.
const MEMORY_INJECTIONS_DEFAULT_LIMIT = 100;
const MEMORY_INJECTIONS_MAX_LIMIT = 200;

/** The page size, CLAMPED to 1..200 (default 100) — the same rule clampLimit applies on the request side. */
function memoryInjectionsLimit(raw) {
  if (raw === null || raw === undefined || raw === '') return MEMORY_INJECTIONS_DEFAULT_LIMIT;
  const n = Number(raw);
  if (!Number.isFinite(n)) return MEMORY_INJECTIONS_DEFAULT_LIMIT;
  return Math.min(Math.max(Math.trunc(n), 1), MEMORY_INJECTIONS_MAX_LIMIT);
}

/** The ledger file's BASENAME only (never a directory), or '' when the payload names no file. */
function memoryInjectionsFileBase(rawPath) {
  try {
    return rawPath ? path.basename(String(rawPath)) : '';
  } catch {
    // expected: a path value that is not a string has no basename to report
    return '';
  }
}

/** A JSON array column, or [] — a row whose JSON an operator truncated reads as "no notes here". */
function parseNoteIdsJson(raw) {
  try {
    const parsed = JSON.parse(String(raw == null ? '[]' : raw));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    // expected: a truncated/edited JSON column reads as an empty id list
    return [];
  }
}

/**
 * The newest `context_compacted`/`compact_boundary` of `sessionId` at `created_at_ms <
 * beforeMs`, or 0. One indexed (`idx_ctm_runtime_events_session_type`) DESC LIMIT 1 seek per event
 * type — the same shape, and the same O(1) cost, as db.latestRuntimeEventOfTypes. Reads `runtimeEventsDb`
 * (the TELEMETRY file), NOT the ledger handle; an absent table (or any failing seek) PROPAGATES, so the
 * caller answers its closed `runtime_events_unavailable`.
 */
function latestCompactionBeforeMs(runtimeEventsDb, sessionId, beforeMs) {
  let best = 0;
  for (const eventType of COMPACTION_EVENT_TYPES) {
    const row = runtimeEventsDb.prepare(
      'SELECT created_at_ms FROM ctm_runtime_events WHERE ctm_session_id = ? AND event_type = ? AND created_at_ms < ? ORDER BY created_at_ms DESC, id DESC LIMIT 1',
    ).get(sessionId, eventType, beforeMs);
    const at = row ? Number(row.created_at_ms) : 0;
    if (Number.isFinite(at) && at > best) best = at;
  }
  return best;
}

/**
 * The DISTINCT delivered `inject` note ids of `sessionId` with `at_ms` in `[fromMs, toMs)`,
 * most recently delivered first, at most MAX_IN_CONTEXT_IDS. This is the SAME predicate
 * lib/storage/memory-injections-store.js#listDeliveredNoteIds applies (its `until_ms` variant); the
 * parity test in tests-integration/memory-injections-store.test.js pins the two together so they cannot
 * drift. A failing query PROPAGATES, so the caller answers its closed `ledger_unavailable`.
 */
function deliveredNoteIdsInWindow(db, sessionId, fromMs, toMs) {
  const rows = db.prepare(
    "SELECT note_ids_json FROM memory_injections WHERE session_id = ? AND arm = 'inject' AND outcome = 'delivered' AND at_ms >= ? AND at_ms < ? ORDER BY at_ms DESC, receipt_id DESC LIMIT ?",
  ).all(sessionId, fromMs, toMs, DELIVERED_SCAN_ROWS);
  const seen = new Set();
  const ids = [];
  for (const row of rows) {
    for (const noteId of parseNoteIdsJson(row.note_ids_json)) {
      if (typeof noteId !== 'string' || !noteId || seen.has(noteId)) continue;
      seen.add(noteId);
      ids.push(noteId);
      if (ids.length >= MAX_IN_CONTEXT_IDS) return ids;
    }
  }
  return ids;
}

/**
 * The in-context set for one already-read turn row, and its ONE closed failure code. Never
 * throws: the two reads settle independently (`runtime_events_unavailable` for the compaction bound,
 * `ledger_unavailable` for the delivered window), and either failure leaves `ids: []` — the turn still
 * serves. `ledgerDb` holds `memory_injections`; `runtimeEventsDb` holds `ctm_runtime_events` (a DIFFERENT
 * file in production — telemetry.db). A row that names no session / no `at_ms`, or a window with nothing
 * in it, is `{ids: [], code: null}` (nothing failed).
 */
function readInContextForTurn(ledgerDb, runtimeEventsDb, row) {
  const sessionId = String((row && row.session_id) == null ? '' : row.session_id).trim();
  const atMs = Number(row && row.at_ms);
  if (!sessionId || !Number.isFinite(atMs) || atMs <= 0) return { ids: [], code: null };
  if (!runtimeEventsDb || typeof runtimeEventsDb.prepare !== 'function') {
    // No handle for the runtime-events file at all: the compaction bound is unknown, so no id can be
    // claimed as already in context. The closed code, never a wrong-ledger read and never a throw.
    return { ids: [], code: IN_CONTEXT_RUNTIME_UNAVAILABLE };
  }
  let sinceMs = 0;
  try {
    const raw = Number(latestCompactionBeforeMs(runtimeEventsDb, sessionId, atMs));
    sinceMs = Number.isFinite(raw) && raw > 0 ? raw : 0;
  } catch {
    // REPORT: the closed code IS the report — an absent/unreadable runtime-events table, never a throw
    return { ids: [], code: IN_CONTEXT_RUNTIME_UNAVAILABLE };
  }
  try {
    return { ids: deliveredNoteIdsInWindow(ledgerDb, sessionId, sinceMs, atMs), code: null };
  } catch {
    // REPORT: the closed code IS the report — an unreadable ledger window never fails the turn
    return { ids: [], code: IN_CONTEXT_LEDGER_UNAVAILABLE };
  }
}

/**
 * The one injection-ledger read, and the 503 vocabulary it returns. The
 * `sqlite_master` probe runs HERE, on `db`, so a handle that refuses the probe is `read_failed` — a
 * fault — and never `no_table`, which stays the honest answer only when the probe RAN and found
 * nothing. `rows`/`row` are the raw columns (text-free: ids, counts, closed codes, times).
 *
 * @param {object} db a ledger handle holding `memory_injections` (the worker's read-only routed handle,
 *   or the pool-less process's own)
 * @param {{kind?:'page'|'row', dbPath?:string, sinceMs?:number, limit?:number,
 *   afterAtMs?:number|null, afterReceiptId?:string|null, receiptId?:string}} payload
 * @param {object|null} [runtimeEventsDb] the handle holding `ctm_runtime_events` (TELEMETRY /
 *   telemetry.db in production — a DIFFERENT file from the ledger). Only the `kind:'row'` read uses it.
 *   Absent/null ⇒ the closed `runtime_events_unavailable` beside an empty `in_context_ids`.
 * @returns {{status:'ok'|'no_handle'|'no_table'|'read_failed', db_file:string, rows?:object[], row?:object|null}}
 */
function readMemoryInjectionsFromDb(db, payload = {}, runtimeEventsDb = null) {
  const db_file = memoryInjectionsFileBase(payload && payload.dbPath);
  if (!db || typeof db.prepare !== 'function') return { status: 'no_handle', db_file };
  let present = null;
  try {
    present = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_injections'").get();
  } catch {
    // REPORT: the handle refused the probe — a fault, so the caller answers read_failed, never no_table
    return { status: 'read_failed', db_file };
  }
  if (!present) return { status: 'no_table', db_file };
  if (payload.kind === 'row') {
    let row = null;
    try {
      row = db.prepare(`SELECT ${memoryInjectionsSelectList(db)} FROM memory_injections WHERE receipt_id = ? LIMIT 1`)
        .get(String(payload.receiptId || '')) || null;
    } catch {
      // REPORT: a SELECT (or the schema probe above it) that throws is an unreadable ledger, never
      // "no such receipt"
      return { status: 'read_failed', db_file };
    }
    // A readable ledger naming NO row is `ok` with `row: null` and NO in-context fields: there is no
    // turn to credit, and the caller answers 404. Keeping this reply byte-identical to the earlier
    // shape is deliberate — the in-context credit exists only where a row does.
    if (!row) return { status: 'ok', db_file, row: null };
    // The in-context credit rides the SAME reply as the row — no second off-thread frame. The
    // compaction bound is read from `runtimeEventsDb` (telemetry.db), the delivered window from `db`.
    const inContext = readInContextForTurn(db, runtimeEventsDb, row);
    return { status: 'ok', db_file, row, in_context_ids: inContext.ids, in_context_error: inContext.code };
  }
  const limit = memoryInjectionsLimit(payload.limit);
  const since = Number.isInteger(payload.sinceMs) && payload.sinceMs >= 0 ? payload.sinceMs : 0;
  const afterRaw = payload.afterAtMs === null || payload.afterAtMs === undefined ? null : Number(payload.afterAtMs);
  const after = afterRaw !== null && Number.isFinite(afterRaw) && afterRaw >= 0 ? afterRaw : null;
  let rows = null;
  try {
    const columns = memoryInjectionsSelectList(db);
    rows = after === null
      ? db.prepare(`SELECT ${columns} FROM memory_injections WHERE at_ms >= ? ORDER BY at_ms ASC, receipt_id ASC LIMIT ?`)
        .all(since, limit)
      : db.prepare(`SELECT ${columns} FROM memory_injections WHERE at_ms >= ? AND (at_ms > ? OR (at_ms = ? AND receipt_id > ?)) ORDER BY at_ms ASC, receipt_id ASC LIMIT ?`)
        .all(since, after, after, String(payload.afterReceiptId || ''), limit);
  } catch {
    // REPORT: a SELECT (or the schema probe above it) that throws is an unreadable ledger, never an
    // empty page
    return { status: 'read_failed', db_file };
  }
  return { status: 'ok', db_file, rows: Array.isArray(rows) ? rows : [] };
}

module.exports = {
  readMemoryInjectionsFromDb,
  memoryInjectionsLimit,
  MEMORY_INJECTIONS_DEFAULT_LIMIT,
  MEMORY_INJECTIONS_MAX_LIMIT,
  // The in-context bound and the two closed failure codes (the turn route and its tests read
  // them from here, so the op is the one owner of the vocabulary).
  MAX_IN_CONTEXT_IDS,
  IN_CONTEXT_RUNTIME_UNAVAILABLE,
  IN_CONTEXT_LEDGER_UNAVAILABLE,
};
