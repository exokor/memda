'use strict';

// The semantic outcome ledger, `mcp_tool_outcomes`.
//
// `mcp_tool_usage` (migration 89) answers "how often was this tool called, and how often
// did the RPC fail". It cannot answer "did the domain answer usefully" — a refusal, an
// empty recall and a timeout all look like one successful protocol call. This
// table is the second, independent dimension: one row per
// (day, tool, client, surface, outcome, reason).
//
// ONE DDL function, TWO callers, deliberately: migration 108 (an existing brain walking
// the ladder) and the runner's `ensures` entry in brain/schema-ensures.js (a brand-new
// database runs `baseline + stamp` and never replays a migration body). Both call
// ensureMcpToolOutcomesSchema, so the fresh and upgraded shapes cannot drift.
//
// Kept out of brain/migrations.js because that file is line-frozen (lint/file-size.config
// frozenFunctions) and out of brain/schema.js's createTables() for the same reason; this
// is the same shape brain/helper-rules-schema.js and brain/model-usage-schema.js use.
//
// Idempotent by inspection: one `CREATE TABLE IF NOT EXISTS`, no data statement.

function ensureMcpToolOutcomesSchema(db) {
  if (!db || typeof db.exec !== 'function') {
    throw new TypeError('mcp tool outcomes schema requires a SQLite database handle');
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_tool_outcomes (
      day TEXT NOT NULL, tool TEXT NOT NULL, client TEXT NOT NULL,
      surface TEXT NOT NULL, outcome TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '',
      calls INTEGER NOT NULL DEFAULT 0, total_ms INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, tool, client, surface, outcome, reason)
    );
  `);
}

// The DURABLE per-member memory-read ledger, `memory_read_member_outcomes`.
//
// `mcp_tool_usage`/`mcp_tool_outcomes` count the CALLS this box served. They cannot answer
// "which pool member answered, how, and how long did its leg take" — a fan-out member that
// was refused (`internal_caller_proof_required`) or timed out, and a home read-through that
// never arrived, lived only in process memory (lib/population-readthrough.js noteFanoutOutcome
// / noteReadthroughOutcome), leaving no durable trace at all. This
// table is that trace: one day-bucketed row per
// (day, operation, member, role, outcome, code).
//
// Same ONE-DDL-function/two-callers shape as migration 108 above: migration 111 (an existing
// brain walking the ladder) and the runner's `ensures` entry in brain/schema-ensures.js (a
// brand-new database runs `baseline + stamp` and never replays a migration body).
//
// Idempotent by inspection: one `CREATE TABLE IF NOT EXISTS`, no data statement.

function ensureMemoryReadMemberOutcomesSchema(db) {
  if (!db || typeof db.exec !== 'function') {
    throw new TypeError('memory read member outcomes schema requires a SQLite database handle');
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_read_member_outcomes (
      day TEXT NOT NULL, operation TEXT NOT NULL, member TEXT NOT NULL, role TEXT NOT NULL,
      outcome TEXT NOT NULL, code TEXT NOT NULL DEFAULT '',
      calls INTEGER NOT NULL DEFAULT 0, total_ms INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, operation, member, role, outcome, code)
    );
  `);
}

// The per-note exposure
// ledger — one row per (day, surface, note_id, proof), written by lib/mcp-usage.js's 60 s flush
// through brain/mcp-usage-store.js. WITHOUT ROWID because every read of it is a primary-key range
// scan (a day window, or one note) and there is no surrogate key anyone needs; the table is
// deliberately machine-local telemetry and appears in no replication / brain-sync list.
function ensureMemoryNoteExposureSchema(db) {
  if (!db || typeof db.exec !== 'function') {
    throw new TypeError('memory note exposure schema requires a SQLite database handle');
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_note_exposure (
      day TEXT NOT NULL, surface TEXT NOT NULL, note_id TEXT NOT NULL, proof TEXT NOT NULL,
      returned INTEGER NOT NULL DEFAULT 0, repeat_returned INTEGER NOT NULL DEFAULT 0,
      last_returned_at TEXT NOT NULL,
      PRIMARY KEY (day, surface, note_id, proof)
    ) WITHOUT ROWID;
  `);
}

// The
// judge's verdict ledger — one row per (injection, note, judge) plus one per-injection row
// (`note_id = ''`) carrying `needed`, written by memory/memory-judge.js through the brain's owner
// write path. WITHOUT ROWID because every read of it is a primary-key range scan or one
// `injected_at_ms` window (the `effectiveness` report section); machine-local like the three
// ledgers above — it appears in no replication / brain-sync list (pruned at 365 days by the
// judge's own write path, not by brain-retention).
function ensureMemoryJudgmentsSchema(db) {
  if (!db || typeof db.exec !== 'function') {
    throw new TypeError('memory judgments schema requires a SQLite database handle');
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_judgments (
      receipt_id       TEXT NOT NULL,
      note_id          TEXT NOT NULL,
      judge            TEXT NOT NULL CHECK (judge IN ('model','owner')),
      relevance        TEXT CHECK (relevance IN ('relevant','partial','irrelevant','stale_or_wrong')),
      usage            TEXT CHECK (usage IN ('used','ignored','contradicted','unclear')),
      needed           TEXT CHECK (needed IN ('yes','no','unclear')),
      owner_correction TEXT CHECK (owner_correction IN ('yes','no','unclear')),
      arm              TEXT NOT NULL CHECK (arm IN ('inject','shadow')),
      rank             INTEGER,
      score            REAL,
      job_kind         TEXT,
      judge_model      TEXT,
      rubric_version   INTEGER NOT NULL,
      session_id       TEXT NOT NULL,
      prompt_id        TEXT NOT NULL,
      injected_at_ms   INTEGER NOT NULL,
      judged_at        TEXT NOT NULL,
      PRIMARY KEY (receipt_id, note_id, judge)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_memory_judgments_at ON memory_judgments(injected_at_ms);
  `);
}

// The
// turn-level NEED columns on the judge's verdict ledger, `memory_judgments` (migration 115).
//
// `needed` (115) is the POOLED card's answer, asked once per receipt. A turn often has two receipts —
// its injected notes and its withheld (shadow) notes — whose pooled cards disagree (62.5 % agreement
// over 56 turns), so the go/no-go report's coverage denominator was note-conditioned and OR-ed the two
// labels. `needed_first` is the note-free label: one separate call per turn on a card with no
// notes, written on that turn's `note_id = ''` row only (NULL elsewhere, and NULL on rubric < 3).
// `pool_source` records where the judged note came from: NULL/'ledger' = a ledger note of this
// receipt, 'in_context' = an in-context credit note the session already carried.
//
// TWO callers, deliberately (same shape as 115/116 above): migration 121 (an existing brain walking
// the ladder) and the runner's `ensures` entry in brain/schema-ensures.js (a brand-new database runs
// `baseline + stamp` and never replays a migration body, so without the ensures entry a fresh install
// would carry neither column). Both call ensureMemoryJudgmentsTurnColumns, so the fresh and the
// upgraded shape cannot drift.
//
// Idempotent by inspection: SQLite has no `ADD COLUMN IF NOT EXISTS`, so the step is guarded by a
// sqlite_master table probe AND a PRAGMA column probe — a re-run (the runner's invariant-repair path
// may re-run this step at any boot, and the ensures entry runs on every boot) changes nothing, and a
// partial/hand-built fixture that never had the ledger is left alone rather than throwing
// "no such table" (the same guard migration 112, brain/task-routing-schema.js, uses). The
// column-level CHECK rides the ADD COLUMN; NULL stays allowed for both columns.

function _hasTable(db, table) {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1").get(table);
  } catch {
    return false;
  }
}

function ensureMemoryJudgmentsTurnColumns(db) {
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') {
    throw new TypeError('memory judgments turn columns schema requires a SQLite database handle');
  }
  // On every real path the table exists: migration 115 created it, and the boot `ensures` entry
  // directly above this one (schema-ensures.js 'memory-judgments-schema') creates it on a fresh install.
  if (!_hasTable(db, 'memory_judgments')) return;
  const columns = new Set(db.prepare('PRAGMA table_info(memory_judgments)').all().map((row) => row.name));
  if (!columns.has('needed_first')) {
    db.exec("ALTER TABLE memory_judgments ADD COLUMN needed_first TEXT CHECK (needed_first IN ('yes','no','unclear'))");
  }
  if (!columns.has('pool_source')) {
    db.exec("ALTER TABLE memory_judgments ADD COLUMN pool_source TEXT CHECK (pool_source IN ('ledger','in_context'))");
  }
}

// The `judge_method` column on the judge's verdict ledger, `memory_judgments` (migration 122).
//
// The ledger's `judge` column (migration 115) is CHECK-constrained to ('model','owner') and stays
// untouched — widening its CHECK would mean a table rebuild — so the METHOD that produced a verdict
// rides a NEW nullable column instead: 'single' = today's one-call judge, 'agentic' = the agentic
// judge (inject-arm, delivered notes only). NULL = a legacy row, written before this column existed,
// which was the single-call judge. Rate readers split by method so the two are never pooled.
//
// TWO callers, deliberately (same shape as 115/116/121 above): migration 122 (an existing brain
// walking the ladder) and the runner's `ensures` entry in brain/schema-ensures.js (a brand-new
// database runs `baseline + stamp` and never replays a migration body, so without the ensures entry a
// fresh install would carry no column). Both call ensureMemoryJudgmentsJudgeMethodColumn, so the fresh
// and the upgraded shape cannot drift.
//
// Idempotent by inspection: SQLite has no `ADD COLUMN IF NOT EXISTS`, so the step is guarded by a
// sqlite_master table probe AND a PRAGMA column probe — a re-run (the runner's invariant-repair path
// may re-run this step at any boot, and the ensures entry runs on every boot) changes nothing, and a
// partial/hand-built fixture that never had the ledger is left alone rather than throwing
// "no such table" (the same guard migration 112, brain/task-routing-schema.js, uses). The
// column-level CHECK rides the ADD COLUMN; NULL stays allowed.
function ensureMemoryJudgmentsJudgeMethodColumn(db) {
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') {
    throw new TypeError('memory judgments judge_method schema requires a SQLite database handle');
  }
  // On every real path the table exists: migration 115 created it, and the boot `ensures` entry
  // 'memory-judgments-schema' (schema-ensures.js) creates it on a fresh install.
  if (!_hasTable(db, 'memory_judgments')) return;
  const columns = new Set(db.prepare('PRAGMA table_info(memory_judgments)').all().map((row) => row.name));
  if (!columns.has('judge_method')) {
    db.exec("ALTER TABLE memory_judgments ADD COLUMN judge_method TEXT CHECK (judge_method IN ('single','agentic'))");
  }
}

// The ladder registration this module owns: migrations 108, 111, 115, 116, 121 and 122. brain/migrations.js
// composes this object into its own `const MIGRATIONS = {` literal, so each new version is
// declared by its owning module instead of being reflowed into the frozen file.
//
// Registers `ensureMemoryNoteExposureSchema` as migration 116, NOT 114: an earlier
// commit registered `ensureModelDefaultsChoiceSchema` (brain/model-defaults-choice-schema.js)
// as 114, which brain/migrations.js spreads LAST, and another commit independently registered
// this function as 114 too — so this file's 114 was shadowed and unreachable from the ladder. 115
// is the memory-judgments ledger (below), which a live brain at user_version 115 has already
// applied, so 116 rather than a renumber is the only non-destructive tail. The manifest bump in all
// two release-schema copies (packages/shared/, packages/installer/lib/ -- the former byte-identical
// packages/agent/shared/ twin was removed) moves with it, since the
// release contract validates this object's key set against them at construction time: registering
// 116 without that bump makes `require('brain')` throw `[release-contract] memda: registry does not
// cover the canonical 116-version ladder (1..116): unexpected 116`.
//
// Registers `ensureMemoryJudgmentsSchema` as migration 115 by the same rule: the
// ladder line, the invariant row below, the runner `ensures` entry (brain/schema-ensures.js) and
// the three release-schema copies all move together.
// Registers `ensureMemoryJudgmentsTurnColumns` as migration 121 — the next free number
// on this base (120 is the tail, brain/knowledge-recall-index-schema.js:97) — by the same rule as
// 115/116: the ladder line, the invariant row below, the runner `ensures` entry (brain/schema-ensures.js)
// and the two release-schema copies (packages/shared/, packages/installer/lib/) all move together. `assertMigrationRegistry`
// runs at module construction, so 121 without the manifest bump throws
// `[release-contract] memda: registry does not cover the canonical 120-version ladder (1..120): unexpected 121`.
// Registers `ensureMemoryJudgmentsJudgeMethodColumn` as migration 122 — the next free number on
// this base (121 is the tail above) — by the same rule as 115/116/121: the ladder line, the invariant
// row below, the runner `ensures` entry (brain/schema-ensures.js) and the two release-schema copies
// (packages/shared/, packages/installer/lib/) all move together. `assertMigrationRegistry` runs at module
// construction, so 122 without the manifest bump throws
// `[release-contract] memda: registry does not cover the canonical 121-version ladder (1..121): unexpected 122`.
const MIGRATIONS = {
  108: ensureMcpToolOutcomesSchema,
  111: ensureMemoryReadMemberOutcomesSchema,
  115: ensureMemoryJudgmentsSchema,
  116: ensureMemoryNoteExposureSchema,
  121: ensureMemoryJudgmentsTurnColumns,
  122: ensureMemoryJudgmentsJudgeMethodColumn,
};

// The verify-the-actual-state belt rows this module owns. `day` is each table's PK head,
// created by the same migration — an invariant naming an INDEX would never verify (SQLite
// cannot SELECT from an index name) and would re-run the migration on every boot.
//
// A row here must land in the SAME commit as its `MIGRATIONS` entry: an invariant whose migration is
// absent from the ladder can never be satisfied, so the runner would re-run the whole ladder on every
// boot — which is why the row lands with its ladder line above, never before it.
const SCHEMA_INVARIANTS = [
  { migration: 108, table: 'mcp_tool_outcomes', column: 'day' },
  { migration: 111, table: 'memory_read_member_outcomes', column: 'day' },
  { migration: 115, table: 'memory_judgments', column: 'receipt_id' },
  { migration: 116, table: 'memory_note_exposure', column: 'day' },
  // Migration 121's two new columns — each is a COLUMN created by that migration, so a lost
  // ALTER (the Dropbox-sync desync this array exists for) is detected and migration 121 re-run.
  // Re-running is a no-op once both columns are back (the PRAGMA-guarded ADD COLUMNs), so naming
  // either is safe. One row per column, like migration 110/114 above.
  { migration: 121, table: 'memory_judgments', column: 'needed_first' },
  { migration: 121, table: 'memory_judgments', column: 'pool_source' },
  // Migration 122's `judge_method` column — a COLUMN created by that migration, so a lost
  // ALTER (the Dropbox-sync desync this array exists for) is detected and migration 122 re-run.
  // Re-running is a no-op once the column is back (the PRAGMA-guarded ADD COLUMN), so naming it is
  // safe. One row per column, like migration 121 above.
  { migration: 122, table: 'memory_judgments', column: 'judge_method' },
];

module.exports = {
  ensureMcpToolOutcomesSchema,
  ensureMemoryReadMemberOutcomesSchema,
  ensureMemoryNoteExposureSchema,
  ensureMemoryJudgmentsSchema,
  ensureMemoryJudgmentsTurnColumns,
  ensureMemoryJudgmentsJudgeMethodColumn,
  MIGRATIONS,
  SCHEMA_INVARIANTS,
};
