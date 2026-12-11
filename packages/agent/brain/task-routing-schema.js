'use strict';

// The task-routing schema — one additive column on each of the two records the routing work
// extends, and nothing else.
//
//   jobs.placement: the job's OWN declaration of where its input lives
//                            (`host` = runs where its own dispatch conditions pass here,
//                            `home` = must run on the derivation home). NULL is the
//                            pre-declaration row, which lib/derivation-home.js and
//                            jobs/job-runner.js treat exactly as today — a declaration is never inferred from a
//                            job's name or kind, only from the skill's frontmatter or the
//                            owner (generic: data declares, code reads).
//   slack_cursors.gaps_json: the lane's unread-range record (`[{from_ts, to_ts, cursor}]`,
//                            newest-first), the crash-safe bridge between a walk that ended above
//                            its window bottom and the next walk that owes that range. NULL is
//                            the PRE-UPGRADE row — the one-time repair in slack/inbound/lanes.js
//                            keys on exactly that, so it can never run twice.
//
// WHY BOTH COLUMNS HERE, IN THEIR OWN MODULE. Both are additive columns on records that already
// exist (jobs = migration 91, slack_cursors = migration 94) and both are read by a store that is
// NOT this file (brain/job-store.js, brain/slack-cursor-store.js): the DDL needs one home that is
// neither the store nor an unrelated job's seed function. brain/migrations.js's own literal and
// brain/schema.js's createTables() are line-frozen (lint/file-size.config.json frozenFunctions), so
// this is the same shape brain/agent-memory-integrity-schema.js and brain/mcp-usage-schema.js use:
// ONE DDL function, TWO callers, deliberately.
//
//   MIGRATIONS[112]            for an existing brain walking the ladder.
//   the runner's `ensures` entry `task-routing-schema` in brain/schema-ensures.js
//                              for a brand-new database, which runs `baseline + stamp` and never
//                              replays a migration body.
//
// Both call ensureTaskRoutingSchema, so the fresh and the upgraded shape cannot drift.
//
// NO DEFAULT, deliberately. `gaps_json TEXT` nullable with no default is what makes "NULL = this
// row predates the column" a real, one-shot signal; a DEFAULT '[]' would silently mark every
// historical row as "already gap-checked" and the repair could never see the hole it exists to
// close. `placement TEXT` is likewise nullable so a pre-declaration job keeps behaving as today
// (rather than acquiring a declaration nobody made).
//
// Idempotent by inspection: each ALTER is guarded by a PRAGMA column probe AND a sqlite_master
// table probe, so a partial/hand-built fixture that never had the table is left alone rather than
// throwing "no such table". SQLite has no `ADD COLUMN IF NOT EXISTS`, so the probe is the only
// idempotent form available.

function _hasTable(db, table) {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1").get(table);
  } catch {
    return false;
  }
}

function _hasColumn(db, table, column) {
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
  } catch {
    return false;
  }
}

function ensureTaskRoutingSchema(db) {
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') {
    throw new TypeError('task-routing schema requires a SQLite database handle');
  }
  // The job's own input-locality declaration. Additive and nullable — a row written before
  // the declaration existed keeps reading as "no declaration", which is what pins it.
  if (_hasTable(db, 'jobs') && !_hasColumn(db, 'jobs', 'placement')) {
    db.exec('ALTER TABLE jobs ADD COLUMN placement TEXT');
  }
  // The lane's unread-range record. Additive and nullable — NULL is the pre-upgrade signal
  // the one-time sent-lane repair keys on (see the header).
  if (_hasTable(db, 'slack_cursors') && !_hasColumn(db, 'slack_cursors', 'gaps_json')) {
    db.exec('ALTER TABLE slack_cursors ADD COLUMN gaps_json TEXT');
  }
}

// The ladder registration this module owns: migration 112 (the tail after 111's
// memory_read_member_outcomes). brain/migrations.js composes this object into its own
// `const MIGRATIONS = {` literal, so the new version is declared by its owning module instead of
// being reflowed into the line-frozen parent file.
const MIGRATIONS = {
  112: ensureTaskRoutingSchema,
};

// The verify-the-actual-state belt rows this module owns. Each names a COLUMN (never an index —
// SQLite cannot SELECT from an index name, so such an invariant could never verify and would
// re-run migration 112 on every boot).
const SCHEMA_INVARIANTS = [
  { migration: 112, table: 'jobs', column: 'placement' },
  { migration: 112, table: 'slack_cursors', column: 'gaps_json' },
];

module.exports = { ensureTaskRoutingSchema, MIGRATIONS, SCHEMA_INVARIANTS };
