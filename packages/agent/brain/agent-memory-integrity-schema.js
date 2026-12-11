'use strict';

// The Memda v110 integrity schema — two honest-unknown provenance columns on the projection plus
// the non-unique assertion-fingerprint index on `knowledge`.
//
// RENUMBERED 109 -> 110 in the integration merge: main had already landed migration 109 for the
// GitHub connected-accounts `connections.kind` rebuild (brain/github-connection-schema.js), and the
// two features are composed side by side in brain/migrations.js rather than one discarding the
// other. GitHub keeps 109; this module owns the tail at 110.
//
// WHY COLUMNS, NOT A COPY. The projection feed is where a canonical item's provenance must survive
// (design: "origin survives quotation"). Today the projection carries text and nothing about
// where it came from, so a consumer cannot even tell that an authority envelope existed. The two
// columns default to the EMPTY/honest-unknown value: migrating does NOT backfill owner authority to
// historical rows (design: "Legacy/adopted/unproved generations do not acquire owner authority
// merely by upgrading"). The projection write is what fills them.
//
// WHY A NON-UNIQUE EXPRESSION INDEX. `knowledge_agent_assertion` is the lookup behind exact
// assertion equivalence (by design). It is deliberately NOT UNIQUE: a replica applies whatever the
// origin wrote, and a global uniqueness constraint would REJECT a replica write of a row that is a
// legitimate cross-owner duplicate — turning a merge into a failed write. Duplicates stay real rows,
// auditable, which is the honest contract.
//
// ONE DDL FUNCTION, TWO CALLERS, deliberately (the mcp-usage-schema pattern): migration 110 for an
// existing brain walking the ladder, and the runner's `ensures` entry in brain/schema-ensures.js for
// a brand-new database, which runs `baseline + stamp` and never replays a migration body. Both call
// ensureAgentMemoryIntegritySchema, so the fresh and upgraded shapes cannot drift.
//
// Kept out of brain/migrations.js's own literal and out of brain/schema.js's createTables() because
// both are line-frozen (lint/file-size.config.json frozenFunctions); this is the same shape
// brain/helper-rules-schema.js and brain/mcp-usage-schema.js use.
//
// Idempotent by inspection: each ALTER is guarded by a PRAGMA column probe, and the index is
// CREATE INDEX IF NOT EXISTS behind its own prerequisite probe (the table AND the metadata_json column
// it reads), so a database missing that column is left for its v54 invariant to report rather than
// throwing a secondary expression-index error here.

function _hasColumn(db, table, column) {
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
  } catch {
    return false;
  }
}

function _hasTable(db, table) {
  try {
    return !!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  } catch {
    return false;
  }
}

function ensureAgentMemoryIntegritySchema(db) {
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') {
    throw new TypeError('agent-memory integrity schema requires a SQLite database handle');
  }
  if (_hasTable(db, 'conversation_projection_v2')) {
    if (!_hasColumn(db, 'conversation_projection_v2', 'provenance')) {
      db.exec("ALTER TABLE conversation_projection_v2 ADD COLUMN provenance TEXT NOT NULL DEFAULT ''");
    }
    if (!_hasColumn(db, 'conversation_projection_v2', 'authority_json')) {
      db.exec("ALTER TABLE conversation_projection_v2 ADD COLUMN authority_json TEXT NOT NULL DEFAULT '{}'");
    }
  }
  // The expression index READS metadata_json, so it may only be created when that column exists. A
  // database whose knowledge table lost the column (the desync the v54 schema invariant reports) is
  // already broken, and CREATE INDEX here would throw a SECONDARY "no such column" error that masks the
  // real missing-column verdict — the v54 invariant/non-recovery path must own that report. This is a
  // prerequisite guard, not a swallowed failure: on a normal knowledge table the index is still created.
  if (_hasTable(db, 'knowledge') && _hasColumn(db, 'knowledge', 'metadata_json')) {
    db.exec(`
      CREATE INDEX IF NOT EXISTS knowledge_agent_assertion ON knowledge
        (json_extract(metadata_json, '$.agent_memory.assertion_fingerprint'), status)
        WHERE extraction_method = 'agent-memory' AND json_valid(metadata_json);
    `);
  }
}

// The ladder registration this module owns: migration 110 only (authored as 109; main's github step owns 109). brain/migrations.js composes this
// object into its own `const MIGRATIONS = {` literal, so the new version is declared by its owning
// module instead of being reflowed into the frozen file.
const MIGRATIONS = {
  110: ensureAgentMemoryIntegritySchema,
};

// The verify-the-actual-state belt rows this module owns. Each names a COLUMN (never an index —
// SQLite cannot SELECT from an index name, so such an invariant could never verify and would re-run
// migration 110 on every boot).
const SCHEMA_INVARIANTS = [
  { migration: 110, table: 'conversation_projection_v2', column: 'provenance' },
  { migration: 110, table: 'conversation_projection_v2', column: 'authority_json' },
];

module.exports = { ensureAgentMemoryIntegritySchema, MIGRATIONS, SCHEMA_INVARIANTS };
