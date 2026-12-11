'use strict';

// Remote-lane placement: the BOX
// side of a remote lane create — the launch RECEIPT (the durable "did I already launch this ticket?")
// and the one column that tells a launched claim from an adopted one.
//
// SHAPE — ENSURE-ONLY, no ladder step (exactly the choice v66-program-peer.js, v101-access-method-prefs.js
// and v102-box-identity.js made). The CTM migration ladder is frozen (packages/shared/release-schema.json
// `domains.ctm.versions`), so this schema is not a ladder step: nothing calls this module at boot, and a
// machine that never receives a `program.lane_launch` never grows the table. The box's launch path
// (lib/storage/program-launch-store.js#ensureProgramLaunchStore, called on first use by the two box-side
// store ops) runs the same guards. SQLite has no `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, so the column
// add is guarded by its own PRAGMA read, and a handle whose objects are already present is remembered
// (WeakSet) so the guard runs once per connection, not per call.
//
// DDL HOME. This file is under lib/migrations/** — the sanctioned home for DDL outside the runner
// (lint/ddl-outside-runner.config.json) — and it is a SCHEMA_SOURCE_FILE (lib/db-schema-source-files.js),
// so domain-tagging-gate's Gate 2a-full sees `program_launch_receipts` and the two lists agree.
//
// TWO objects, one migration:
//   * `program_launch_receipts` — one row per `program.lane_launch` ticket this box has seen. The PK IS
//     the idempotency key (the home's `delivery_id` is `'launch:' + ticket_id`), so a resend reads the
//     stored `result_json` instead of cutting a second worktree. Three states, written in three places by
//     lib/storage/program-launch-store.js: `in_progress` (before the workspace step, so a concurrent
//     duplicate is answered rather than raced), `launched` (in the SAME transaction as the claim), and
//     `refused` (a failure after the workspace step, so a resend returns the same refusal).
//   * `program_member_claims.origin` — TEXT NOT NULL DEFAULT 'joined', so every claim written before this
//     change reads as an adopted one and the launch path's own claim reads 'launched' ("the box's
//     'launched here' list"). `CREATE TABLE IF NOT EXISTS` cannot widen a table, so the column is
//     reconciled by name with a guarded ALTER, exactly like v66's two lane columns.
//
// Idempotent by construction: every statement is IF NOT EXISTS (or a guarded ALTER), so a re-run (a
// restored snapshot, a partially upgraded file, or a database that already took this step) writes nothing.
//
// ORDERING — v66 FIRST. The `origin` column lives on v66-program-peer.js's `program_member_claims`, and
// this module may be the FIRST program schema a BOX ever runs: a machine whose first program op is a
// `program.lane_launch` never went through lib/storage/program-store.js#ensureProgramStore. So the
// guarded ALTER is preceded by v66's own schema ensure, in its SCHEMA form (`ensureProgramPeerSchema`,
// every statement IF NOT EXISTS) rather than its once-per-handle form (`ensureProgramPeer`, which would
// poison v66's WeakSet and suppress the program_lanes/programs ALTERs the later v64-first ensure still
// owes). A database that has not run v64 yet simply gets the claim tables early — v66's own guards skip
// the tables it does not own — and the next full ensure adds the rest.

const { ensureProgramPeerSchema } = require('./v66-program-peer');

/** The receipt table and its home/state index. Verbatim from the store's DDL. */
const PROGRAM_LAUNCH_DDL = `
    -- One row per program.lane_launch ticket this box has seen. The PK IS the idempotency
    -- key, so a resend reads the stored result_json instead of re-launching. The state column is the
    -- three-step machine above; result_json is the EXACT receipt object the home applies (or the refusal).
    CREATE TABLE IF NOT EXISTS program_launch_receipts (
      ticket_id        TEXT PRIMARY KEY,
      home_instance_id TEXT NOT NULL,
      state            TEXT NOT NULL CHECK (state IN ('in_progress','launched','refused')),
      result_json      TEXT NOT NULL,
      created_at       TEXT NOT NULL,
      updated_at       TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS program_launch_receipts_home ON program_launch_receipts(home_instance_id, state);
`;

// The claim's ORIGIN. Ordered first-and-only: a future column appends here, never edits a row.
const ENSURE_ONLY_CLAIM_COLUMNS = Object.freeze([
  ['origin', "TEXT NOT NULL DEFAULT 'joined'"],
]);

/** The guarded-ALTER preconditions. Both read the handle, never write, and a handle that cannot answer
 *  (pre-boot, a partial database) reads as "nothing to alter" rather than throwing on the call path. */
function _tableExists(db, table) {
  try {
    return !!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  } catch {
    return false; // expected: a handle that cannot read sqlite_master (pre-boot) has nothing to alter
  }
}

function _tableHasColumn(db, table, column) {
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
  } catch {
    return false; // expected: no such table on an old/partial database -> nothing to alter
  }
}

/** The handle a caller handed in: a `{getDb}` deps object (v101/v102 style) or the handle itself. */
function _resolveDb(input) {
  if (input && typeof input.getDb === 'function') return input.getDb();
  if (typeof input === 'function') return input();
  return input;
}

const _ensured = new WeakSet();

/**
 * The idempotent schema ensure: the receipt table, then the claim's ensure-only `origin` column.
 * @param {object|{getDb: Function}} dbOrDeps the core handle, or a `{getDb}` deps object
 * @returns {object} the handle it ensured
 */
function ensureProgramLaunchSchema(dbOrDeps) {
  const db = _resolveDb(dbOrDeps);
  if (!db || typeof db.exec !== 'function') throw new TypeError('ensureProgramLaunchSchema: a database handle is required');
  if (_ensured.has(db)) return db;
  db.exec(PROGRAM_LAUNCH_DDL);
  // v66 owns `program_member_claims`, and this box has possibly never run another program op — so run
  // v66's schema ensure first (see the header on why the SCHEMA form, not the once-per-handle form),
  // then reconcile the `origin` column onto the table it just guaranteed.
  ensureProgramPeerSchema({ getDb: () => db });
  if (_tableExists(db, 'program_member_claims')) {
    for (const [column, ddl] of ENSURE_ONLY_CLAIM_COLUMNS) {
      if (!_tableHasColumn(db, 'program_member_claims', column)) {
        db.exec(`ALTER TABLE program_member_claims ADD COLUMN ${column} ${ddl}`);
      }
    }
  }
  _ensured.add(db);
  return db;
}

module.exports = {
  ensureProgramLaunchSchema,
  PROGRAM_LAUNCH_DDL,
  ENSURE_ONLY_CLAIM_COLUMNS,
};
