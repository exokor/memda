'use strict';

// The session-summary index —
// `idx_memories_session_summary`'s OWN predicate with the `source IN (...)` term removed.
//
//   memories(subject, timestamp DESC) WHERE archived_at IS NULL
//                                             AND memory_type IN ('coding_journal',
//                                                 'coding_journal_segment', 'agent_diary')
//
// WHY THE `source` TERM GOES. The session-summary reader binds its source list as PARAMETERS and
// pins the index with `INDEXED BY` (a hard requirement — without it SQLite is free to choose
// another plan). SQLite's partial-index implication check is TEXTUAL, so a bound source compared
// against a literal index term is a hard `no query solution`: the index is unusable exactly when
// the reader needs it. Dropping the literal term leaves a predicate that is still a superset of
// every bound value the reader passes, so the index is implied again. `memory_type`'s literal
// list stays — no reader binds it, so it keeps its filtering value.
//
// WHY THIS DDL LIVES IN ITS OWN MODULE. It needs one home that is neither the reader
// (brain/memories.js) nor the frozen parent: brain/migrations.js's ladder literal and
// brain/schema.js's createTables() are line-frozen (lint/file-size.config.json frozenFunctions),
// so this is the same shape brain/task-routing-schema.js and
// brain/agent-memory-integrity-schema.js use: ONE DDL function, TWO callers, deliberately.
//
//   MIGRATIONS[113]  for an existing brain walking the ladder. Declared by its owning module —
//                    brain/migrations.js composes this object into its own `const MIGRATIONS = {`
//                    literal instead of reflowing the step into the line-frozen file.
//   the column-guarded `['memories', 'archived_at', ...]` index row in brain/schema.js's
//                    createTables() for a brand-new database, which runs `baseline + stamp` and
//                    never replays a migration body. That row is edited in the same change, so the
//                    fresh and the upgraded predicate cannot drift.
//
// NO brain/schema-ensures.js ENTRY IS NEEDED, unlike the ALTER-based owner modules
// (task-routing-schema, mcp-usage-schema). Those need an `ensures` entry because the fresh path
// never replays a migration body and createTables() cannot add a column the baseline lacks. Here
// the fresh path IS the baseline index row above, and createTables() runs unconditionally on every
// boot (initDb → createTables, before the ladder). So the fresh path is already covered, and a
// second, richer lexical trigger would only be a second place to drift.
//
// DROP then CREATE, deliberately. SQLite cannot alter an index in place, and
// `CREATE INDEX IF NOT EXISTS` will NOT replace one of the same name — a pre-113 brain keeps the
// literal `source` term unless the old index is dropped first. The pair is idempotent by
// inspection: a second run rebuilds byte-identical text, and the runner's invariant-repair path
// may re-run the step at any time.

function ensureSessionSummaryIndexSchema(db) {
  if (!db || typeof db.exec !== 'function') {
    throw new TypeError('session-summary index schema requires a SQLite database handle');
  }
  db.exec(`
    DROP INDEX IF EXISTS idx_memories_session_summary;
    CREATE INDEX IF NOT EXISTS idx_memories_session_summary
      ON memories(subject, timestamp DESC)
      WHERE archived_at IS NULL
        AND memory_type IN ('coding_journal', 'coding_journal_segment', 'agent_diary');
  `);
}

// The ladder registration this module owns: migration 113 (the tail after 112's task-routing
// ALTERs). Same shape as task-routing-schema.js's own MIGRATIONS literal.
const MIGRATIONS = {
  113: ensureSessionSummaryIndexSchema,
};

// NO SCHEMA_INVARIANTS ROW, deliberately. An invariant names a COLUMN (the runner's belt probes
// `SELECT <column> FROM <table> LIMIT 0`), never an index: SQLite cannot SELECT from an index
// name, so an index invariant could never verify and would re-run migration 113 on every boot.
// The predicate this step owns is only readable from sqlite_master, which the belt does not probe
// — the same rule brain/task-routing-schema.js states for its own rows.

module.exports = { ensureSessionSummaryIndexSchema, MIGRATIONS };
