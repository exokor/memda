'use strict';

// The stored-choice columns on `model_defaults` — the record that says which model a task uses.
//
//   identity_id  TEXT NULL              the model IDENTITY a stored choice is written against
//                                       (`acme/widget`), not a vendor model name. NULL is the
//                                       pre-upgrade row: a legacy `model_registry_id` pin names a
//                                       ROUTE, and this column is back-filled from
//                                       model_identity_map for exactly those rows (below), so the
//                                       one writer that already existed keeps its meaning.
//   route_mode   TEXT NOT NULL          'pinned' = today's fixed registry id (the DEFAULT, so every
//                DEFAULT 'pinned'       historical row keeps behaving as it did);
//                                       'auto'   = the ONE engine (llm/model-choice.js
//                                       resolveModelChoice) picks the route each time the row is
//                                       read, under the purpose llm/model-choice.js
//                                       purposeForDefaultTask() derives from the task name.
//
// WHY THIS DDL LIVES IN ITS OWN MODULE. Both columns are additive on a record that already exists
// (model_defaults, brain/schema.js createTables) and are read by a store that is NOT this file
// (llm/model-roles.js resolveRoleModel, http/model-task-default-route.js). brain/migrations.js's
// ladder literal and brain/schema.js's createTables() are line-frozen
// (lint/file-size.config.json frozenFunctions), so this is the same shape
// brain/task-routing-schema.js and brain/agent-memory-integrity-schema.js use: ONE DDL function,
// TWO callers, deliberately.
//
//   MIGRATIONS[114]            for an existing brain walking the ladder.
//   the runner's `ensures` entry `model-defaults-choice-schema` in brain/schema-ensures.js
//                              for a brand-new database, which runs `baseline + stamp` and never
//                              replays a migration body.
//
// Both call ensureModelDefaultsChoiceSchema, so the fresh and the upgraded shape cannot drift.
//
// THE BACK-FILL, AND WHY IT IS GUARDED THIS WAY. A legacy row names a registry id; the identity is
// what routing actually needs (llm/route-rank.js ranks identities). model_identity_map is keyed by
// registry_id (PRIMARY KEY), so the correlated subquery answers exactly one identity or none:
//
//   * `identity_id IS NULL`     never rewrites a choice somebody already made — including a row an
//                               'auto' write left with a NULL registry id, which the next clause
//                               skips anyway.
//   * `model_registry_id IS NOT NULL`  an 'auto' row names no registry id, so it is never a
//                               back-fill candidate (its identity came from the caller).
//   * `EXISTS (...)`            a registry id with no mapping row stays NULL rather than acquiring
//                               an invented identity. NULL is the honest "not mapped yet" and is
//                               what the readers treat as "no identity for this row".
//
// Idempotent by inspection: each ALTER is guarded by a PRAGMA column probe, and the back-fill only
// ever fills a NULL it did not fill last time. SQLite has no `ADD COLUMN IF NOT EXISTS`, so the
// probe is the only idempotent form available; the runner's invariant-repair path may re-run this
// step at any time.

function _hasColumn(db, table, column) {
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
  } catch {
    return false;
  }
}

function ensureModelDefaultsChoiceSchema(db) {
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') {
    throw new TypeError('model-defaults choice schema requires a SQLite database handle');
  }
  // The identity the stored choice is written against. Additive and nullable — a row written
  // before the picker existed keeps reading as "no identity", which is what the readers key on.
  if (!_hasColumn(db, 'model_defaults', 'identity_id')) {
    db.exec('ALTER TABLE model_defaults ADD COLUMN identity_id TEXT NULL');
  }
  // 'pinned' is the DEFAULT, so every pre-114 row is today's fixed-registry-id behaviour
  // without a data migration; only a row the picker explicitly set to 'auto' resolves through the
  // engine.
  if (!_hasColumn(db, 'model_defaults', 'route_mode')) {
    db.exec("ALTER TABLE model_defaults ADD COLUMN route_mode TEXT NOT NULL DEFAULT 'pinned'");
  }
  // The back-fill (see the header): mapped legacy pins gain their identity, unmapped ones stay NULL.
  db.exec(`
    UPDATE model_defaults
       SET identity_id = (SELECT m.identity_id FROM model_identity_map m
                           WHERE m.registry_id = model_defaults.model_registry_id LIMIT 1)
     WHERE identity_id IS NULL
       AND model_registry_id IS NOT NULL
       AND EXISTS (SELECT 1 FROM model_identity_map m
                    WHERE m.registry_id = model_defaults.model_registry_id)
  `);
}

// The explicit FOLLOW marker on `model_defaults` (migration 118).
//
//   follows_task  TEXT NULL   NULL = this row is its own choice. 'chat' = this row is a stored COPY
//                             of the `chat` row, kept in step by brain/model-defaults-follow.js
//                             inside the leader write's own transaction. The ONLY allowed
//                             relation is FOLLOWABLE = { coding: 'chat' } — never inferred from
//                             equal values, because a copy without a marker cannot be told apart
//                             from an explicit pick.
//
// WHY A MARKER COLUMN AT ALL. An earlier change deleted the read-time `memda_provider` +
// KV-model fallback that accidentally made coding follow chat, and made a blank role row refuse
// with ROLE_UNSET (llm/model-roles.js:178-182). The relation the UI had been claiming ("Same as
// Chat") therefore had to become a STORED one: this column records the intent, and the three value
// columns hold the copy the pool replicates per key.
//
// THE BACK-FILL, one transaction, two statements:
//
//   * the ALTER is PRAGMA-guarded (SQLite has no `ADD COLUMN IF NOT EXISTS`), so re-running this
//     step — the runner's invariant-repair path may do that at any boot — changes nothing.
//   * a coding row that is blank on all three value columns (registry NULL, identity NULL, marker
//     NULL) becomes a follower with chat's three columns copied. A row holding an explicit choice
//     is never touched: an 'auto' coding row carries an identity, a pinned one a registry id.
//   * a MISSING coding row is inserted the same way — but only when a chat row exists to copy from.
//     That guard is load-bearing: this function is also a fresh-install `ensures` entry
//     (brain/schema-ensures.js), which runs on a brand-new database BEFORE the setup wizard seeds
//     the three role rows. Without it, a fresh install would get a blank coding follower that
//     brain/setup-role-defaults.js's INSERT-only seed would then skip, leaving coding unset forever
//     — exactly the defect this migration exists to close.
//
// This is deliberately a SEPARATE function from ensureModelDefaultsChoiceSchema (114): 114 is
// already a live, applied step and its body is snapshotted by tests, while 118 is purely additive
// and must be reachable on its own from the invariant-repair path.
function ensureModelDefaultsFollowSchema(db) {
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') {
    throw new TypeError('model-defaults follow schema requires a SQLite database handle');
  }
  if (!_hasColumn(db, 'model_defaults', 'follows_task')) {
    db.exec('ALTER TABLE model_defaults ADD COLUMN follows_task TEXT NULL');
  }
  // Statement 1: a brain with a chat row and no coding row at all gains a follower that
  // names chat's current choice.
  db.exec(`
    INSERT INTO model_defaults (task_type, model_registry_id, strategy, quorum_size, updated_at, identity_id, route_mode, follows_task)
    SELECT 'coding', c.model_registry_id, 'single', 1, datetime('now'), c.identity_id, COALESCE(c.route_mode, 'pinned'), 'chat'
      FROM model_defaults c
     WHERE c.task_type = 'chat'
       AND NOT EXISTS (SELECT 1 FROM model_defaults WHERE task_type = 'coding')
  `);
  // Statement 2: today's blank coding row becomes a follower holding chat's columns. Only a
  // row that is blank on all three value columns is touched, so an explicit pick survives.
  db.exec(`
    UPDATE model_defaults
       SET follows_task = 'chat',
           model_registry_id = (SELECT c.model_registry_id FROM model_defaults c WHERE c.task_type = 'chat'),
           identity_id       = (SELECT c.identity_id       FROM model_defaults c WHERE c.task_type = 'chat'),
           route_mode        = COALESCE((SELECT c.route_mode FROM model_defaults c WHERE c.task_type = 'chat'), 'pinned'),
           updated_at        = datetime('now')
     WHERE task_type = 'coding'
       AND model_registry_id IS NULL
       AND identity_id IS NULL
       AND follows_task IS NULL
  `);
}

// Migration 119: the fourth role `judge` follows `background`, the same stored-relation mechanism migration 118
// introduced for coding -> chat (see the header above and brain/model-defaults-follow.js).
//
// One statement: when a `background` row exists and NO `judge` row does, insert a judge row copying
// background's three columns (model_registry_id, identity_id, route_mode) and marking it
// follows_task='background'. The `NOT EXISTS` guard is load-bearing and makes the step idempotent:
// a rerun (the runner's invariant-repair path may do that at any boot) inserts nothing, and an
// existing judge row — the owner's own pick, whether it follows or not — is NEVER touched or
// rewritten. A brain with no background row inserts nothing, exactly like migration 118 statement 1
// requires a chat row to copy from; brain/setup-role-defaults.js's INSERT-only seed then writes the
// judge row (with follows_task='background') on a fresh install.
//
// No new COLUMN is added, so there is no ALTER and nothing for STRIP/parity to compare — this is
// purely additive data that the follower fan-out (brain/model-defaults-follow.js copyToFollowers)
// keeps in step from then on.
function ensureModelDefaultsJudgeSchema(db) {
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') {
    throw new TypeError('model-defaults judge schema requires a SQLite database handle');
  }
  db.exec(`
    INSERT INTO model_defaults (task_type, model_registry_id, identity_id, route_mode, strategy, quorum_size, updated_at, follows_task)
    SELECT 'judge', b.model_registry_id, b.identity_id, b.route_mode, 'single', 1, datetime('now'), 'background'
      FROM model_defaults b
     WHERE b.task_type = 'background'
       AND NOT EXISTS (SELECT 1 FROM model_defaults WHERE task_type = 'judge')
  `);
}

// The ladder registration this module owns: migration 114 (the tail after 113's session-summary
// index), migration 118 (the follow marker + back-fill) and migration 119 (the judge follower row).
// brain/migrations.js composes this object into its own `const MIGRATIONS = {` literal, so the new
// version is declared by its owning module instead of being reflowed into the line-frozen parent file.
const MIGRATIONS = {
  114: ensureModelDefaultsChoiceSchema,
  118: ensureModelDefaultsFollowSchema,
  119: ensureModelDefaultsJudgeSchema,
};

// The verify-the-actual-state belt rows this module owns. Each names a COLUMN (never an index —
// SQLite cannot SELECT from an index name, so such an invariant could never verify and would
// re-run its migration on every boot). Migration 119 has NO row here, deliberately: it adds no
// column or index, only an idempotent data INSERT guarded on an existing `background` row (the same
// reasoning session-summary-index-schema.js records for its index-only step). Its ladder step stays
// in MIGRATIONS[119] for the upgrade walk.
const SCHEMA_INVARIANTS = [
  { migration: 114, table: 'model_defaults', column: 'identity_id' },
  { migration: 114, table: 'model_defaults', column: 'route_mode' },
  { migration: 118, table: 'model_defaults', column: 'follows_task' },
];

module.exports = { ensureModelDefaultsChoiceSchema, ensureModelDefaultsFollowSchema, ensureModelDefaultsJudgeSchema, MIGRATIONS, SCHEMA_INVARIANTS };
