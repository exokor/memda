'use strict';

// The three indexes that
// take the two recall statements off a full scan.
//
//   ix_knowledge_agent_scope    statement 1 (`_standingGuidanceIds`), the first disjunct — the scope-verified
//                               agent-memory branch. CANNOT be partial: that disjunct's text carries no
//                               `extraction_method` term to imply a partial predicate.
//   ix_knowledge_type           statement 1, the second disjunct — the memory-file USER/FEEDBACK branch. Partial
//                               ONLY on `extraction_method = 'memory-file'`, a term INSIDE that disjunct:
//                               inside SQLite's OR-optimisation the implication check is branch-local, so
//                               the predicate may name only that term.
//   ix_knowledge_mf_source_id   statement 2 (`nativeOverrideFor`) — both partial terms appear literally in
//                               its WHERE, so the planner can imply the partial predicate. Unchanged.
//
// WHY THE COVERED EXPRESSIONS ARE WRAPPED IN CASE. SQLite evaluates every expression of an index on
// EVERY INSERT/UPDATE, so a bare `json_extract(metadata_json, …)` makes a write whose `metadata_json` is
// a non-JSON string fail with `SQLITE_ERROR: malformed JSON`. That is a write contract this repo does not
// have and does not want: malformed metadata is TOLERATED (stored, then skipped by every reader that
// guards with `json_valid`), which `tests-integration/knowledge-write-contract.test.js` pins
// ("malformed metadata is skipped, never crashes, and is never read as a note"). Wrapping each covered
// expression in `CASE WHEN json_valid(metadata_json) THEN json_extract(...) END` makes the index value
// NULL for malformed JSON instead of raising — `json_valid` is evaluated first and the CASE short-circuits
// — so a bad row gets a NULL index entry and the write SUCCEEDS. NULL is equally safe: the CASE yields
// NULL, never an error. No row's visibility changes: the reader's own `json_valid(k.metadata_json)`
// conjunct (a global term of `scope.sql`) is untouched, and on valid JSON the CASE returns exactly what
// the bare `json_extract` returned.
//
// WHY AN EXPRESSION AND NOT A PARTIAL PREDICATE: a partial predicate may name only terms the query
// spells literally, and inside SQLite's OR-optimisation the implication check is BRANCH-LOCAL — so
// `json_valid(metadata_json)` cannot be added to `ix_knowledge_type`'s predicate, and a
// `json_valid`-predicated variant was measured to lose `MULTI-INDEX OR` outright. The CASE
// is what keeps write safety and index usability at the same time.
//
// THE QUERY MUST SPELL THE IDENTICAL CASE TEXT. An expression index is matched by parsed-expression
// equality, so `brain/agent-memory-recall.js#_standingGuidanceIds` spells the first disjunct's `scope.kind` term and the second disjunct's
// `$.type` term with this same `CASE WHEN json_valid(k.metadata_json) THEN json_extract(...) END` text
// (the `k.` alias aside). Re-wrapping either side silently drops the index; the integration test pins the
// plan of the CAPTURED production statement, so that drift fails loudly rather than slowly.
//
// MEASURED on a production-sized snapshot copy: statement 1 plans `MULTI-INDEX OR` over both of them for all four
// identity shapes (local+binding, local+portable, remote+portable, cold start) in all three stat
// configurations (sqlite_stat1 as found, after `ANALYZE knowledge`, and with knowledge's stat1 rows
// deleted); randomised identities/windows/exclusion lists planned `MULTI-INDEX OR` in every case
// with 0 result mismatches against the same statement with no index at all; the median latency fell
// sharply. Creating the three indexes is cheap. (On ~2k-row
// SYNTHETIC fixtures the planner's choice is cost-based and can move; the integration test therefore pins
// the index NAMES the plan must contain, never a fixed plan prefix.)
//
// TWO CALLERS, deliberately (the migration-110 pattern, brain/agent-memory-integrity-schema.js): the
// ladder step for an existing brain (MIGRATIONS[120]) and the fresh-install `ensures` list
// (brain/schema-ensures.js), because a brand-new database runs `baseline + stamp` and never replays a
// migration body. One DDL function, so the two paths cannot drift.
//
// NO brain/migration-invariants.js ROW, deliberately (the session-summary-index-schema.js rule): an
// invariant names a COLUMN — the runner probes `SELECT <column> FROM <table> LIMIT 0` — and SQLite
// cannot SELECT from an index name, so an index invariant could never verify and would re-run migration
// 120 on every boot.

// PRAGMA table_info returns no rows (it never throws) for a missing table, so this one probe covers
// both "no knowledge table" and "knowledge lost metadata_json".
function _knowledgeHasMetadataJson(db) {
  return db.prepare('PRAGMA table_info(knowledge)').all().some((row) => row.name === 'metadata_json');
}

function ensureKnowledgeRecallIndexes(db) {
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') {
    throw new TypeError('knowledge recall index schema requires a SQLite database handle');
  }
  // Every index below READS metadata_json, so it may only be created when that column exists — the
  // same prerequisite guard as migration 110's knowledge_agent_assertion
  // (brain/agent-memory-integrity-schema.js). A knowledge table that lost the column (the desync the
  // v54 schema invariant reports) is already broken, and CREATE INDEX here would throw a SECONDARY
  // "no such column" error from the boot ensures list that crashes initDb and masks the real
  // missing-column verdict; the v54 invariant/non-recovery path must own that report
  // (tests-integration/brain-migration-halt.test.js NON-RECOVERY). Not a swallowed failure: on a normal
  // knowledge table every index is still created.
  if (!_knowledgeHasMetadataJson(db)) return;
  db.exec(`
    CREATE INDEX IF NOT EXISTS ix_knowledge_agent_scope
      ON knowledge((CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json,'$.agent_memory.scope.kind') END),
                   (CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json,'$.agent_memory.scope.id') END));
    CREATE INDEX IF NOT EXISTS ix_knowledge_type
      ON knowledge((CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json,'$.type') END))
      WHERE extraction_method = 'memory-file';
    CREATE INDEX IF NOT EXISTS ix_knowledge_mf_source_id
      ON knowledge(json_extract(metadata_json,'$.source_id'))
      WHERE extraction_method = 'memory-file' AND json_valid(metadata_json);
  `);
}

// The ladder registration this module owns: migration 120 (the tail after 119's judge follower row).
// brain/migrations.js composes this object into its own `const MIGRATIONS = {` literal, so the new
// version is declared by its owning module instead of being reflowed into the line-frozen parent file.
const MIGRATIONS = {
  120: ensureKnowledgeRecallIndexes,
};

module.exports = { ensureKnowledgeRecallIndexes, MIGRATIONS };
