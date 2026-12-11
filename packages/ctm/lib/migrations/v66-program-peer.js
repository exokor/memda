'use strict';

// The two-sided membership tables, plus the two columns the adopt SAGA needs on program_lanes.
//
// WHY AN ENSURE-ONLY MODULE (no ladder step). The CTM migration ladder is frozen at v61
// (packages/shared/release-schema.json `domains.ctm.versions`), and this change ships its tables exactly the
// way v63-machine-self-outbound-only.js and v64-program-store.js do: the DDL lives in
// lib/migrations/** — the sanctioned home for DDL outside the runner
// (lint/ddl-outside-runner.config.json) — and the program store reaches it on its first use through
// lib/storage/program-store.js#ensureProgramStore. Nothing calls this module at boot; a database that
// never runs a program never grows a peer table.
//
// DOMAIN. Both tables are classified 'core' in lib/db-domain-tables.js: a claim names a LOCAL
// ctm_sessions row and its home machine, and the inbox sits beside the program_events rows it
// dedupes, so one core handle serves the whole feature. The table names are therefore declared here
// and this file is a SCHEMA_SOURCE_FILE (lib/db-schema-source-files.js) — domain-tagging-gate's
// Gate 2a-full requires the two lists to agree in both directions.
//
// WHAT EACH TABLE IS FOR.
//   program_member_claims: the MEMBER machine's own record, one row per LOCAL session that is
//     a TL of a program homed on ANOTHER machine. Written only by the member machine, read by
//     lib/program/membership.js#programContextFor, lib/program/payload-program.js and the guards, so
//     the push/SendMessage/title doors keep working while the home is unreachable. A claim never
//     answers a home-side door (the home has its ordinary program_members row).
//   program_inbox: one row per APPLIED cross-machine delivery, keyed by
//     `<sender instanceId>:<kind>:<source row id>` and inserted in the SAME transaction as the effect
//     it caused, so a resend with the same id is answered from `result_json` instead of re-applying.
//     Rows older than 30 days are swept by the reconciler; a resend never outlives the
//     compensation window, so the inbox is a dedupe window, not a log.
//
// TWO COLUMNS, NOT A REWRITE. `CREATE TABLE IF NOT EXISTS` cannot add a column to a table that
// already exists, so program_lanes is reconciled by name: join_state (saga state, DEFAULT
// 'active' so every lane written before this change reads as a live lane) and member_revision (one
// integer per lane — bumped by the home when the label, charter repos, slug or ended state change).
// Both adds are guarded by their own PRAGMA read and are remembered per handle (WeakSet), exactly
// like v63's single-column ensure.
//
// Idempotent by construction: every statement is IF NOT EXISTS (or a guarded ALTER), so a re-run (a
// restored snapshot, a partially upgraded file, or a database that already took this step) writes
// nothing.

const PROGRAM_PEER_DDL = `
    -- The member machine's claim. ctm_session_id is a LOCAL session; home_instance_id is the
    -- pool instanceId of the EM's machine (a peer is its pool instanceId, never a hostname).
    -- member_revision mirrors the HOME's program_lanes.member_revision at the moment the claim was
    -- written, so the digest can answer "yours is newer, here is the delta".
    CREATE TABLE IF NOT EXISTS program_member_claims (
      ctm_session_id     TEXT PRIMARY KEY,
      home_instance_id   TEXT NOT NULL,
      program_id         TEXT NOT NULL,
      ticket_id          TEXT NOT NULL,
      role               TEXT NOT NULL CHECK (role IN ('tl')),
      label              TEXT NOT NULL,
      lane_slug          TEXT NOT NULL,
      charter_repos_json TEXT NOT NULL DEFAULT '[]',
      member_revision    INTEGER NOT NULL,
      state              TEXT NOT NULL CHECK (state IN ('active','released')),
      joined_at_ms       INTEGER NOT NULL,
      updated_at_ms      INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS program_member_claims_program ON program_member_claims(program_id, state);
    CREATE INDEX IF NOT EXISTS program_member_claims_home ON program_member_claims(home_instance_id);

    -- One row per applied cross-machine delivery. The PK IS the idempotency key, so the
    -- INSERT fails (and the caller answers from result_json) for a delivery already applied.
    CREATE TABLE IF NOT EXISTS program_inbox (
      delivery_id     TEXT PRIMARY KEY,
      kind            TEXT NOT NULL,
      result_json     TEXT NOT NULL,
      applied_at_ms   INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS program_inbox_applied ON program_inbox(applied_at_ms);
`;

// The two columns the adopt saga needs on the HOME's program_lanes row. Ordered —
// join_state first — so a failure leaves an obvious half-applied state rather than a silent one.
const ENSURE_ONLY_LANE_COLUMNS = Object.freeze([
  ['join_state', "TEXT NOT NULL DEFAULT 'active' CHECK (join_state IN ('joining','active','join_failed'))"],
  ['member_revision', 'INTEGER NOT NULL DEFAULT 1'],
]);

// One
// durable resolution on the PROGRAM row — `{"at","by":"em","outcome","reason"}`. Nullable and
// unconstrained on purpose: `programs.state` already carries the CHECK ('active','paused','ended'),
// so a second CHECK here would only make an old row harder to read. Same ensure-only path as the two
// lane columns above (guarded ALTER, remembered per handle, no ladder step); the column is added for
// a database whose `programs` table already exists, because `CREATE TABLE IF NOT EXISTS` cannot
// widen it.
const ENSURE_ONLY_PROGRAM_COLUMNS = Object.freeze([
  ['ended_json', 'TEXT'],
]);

// The step LABEL a
// pending grant may carry — the number the EM showed the owner, so a go that names step numbers binds
// only those proposals. Nullable and unconstrained: NULL is the ordinary unlabelled proposal, and v64
// owns program_grants' CREATE TABLE, so a database that already ran a program gains the column here.
// The same guarded-ALTER path as the two arrays above (remembered per handle, no ladder step).
// The two
// clocks a grant row now carries — the requested ACTIVE duration (`ttl_ms`, started at approval)
// and the row's own PENDING window deadline (`pending_until`, = created_at + 24 h) — plus the
// reason a pending row has not attested yet (`pending_reason`). All three nullable: NULL is
// a legacy row, whose clocks fall back to the columns that already exist (no backfill).
const ENSURE_ONLY_GRANT_COLUMNS = Object.freeze([
  ['label', 'TEXT'],
  ['ttl_ms', 'INTEGER'],
  ['pending_until', 'TEXT'],
  ['pending_reason', 'TEXT'],
]);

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

const _ensured = new WeakSet();

/**
 * The idempotent schema ensure. The ONLY caller is lib/storage/program-store.js, once per db handle.
 * @param {{getDb: () => object}} deps
 * @returns {object} the handle it ensured
 */
function ensureProgramPeerSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  db.exec(PROGRAM_PEER_DDL);
  // The lanes columns: only when program_lanes exists (`CREATE TABLE IF NOT EXISTS` above does not
  // create it — v64 owns that table, and this module must not pre-empt it). A database that has not
  // run a program yet simply has nothing to alter; the next ensure after v64's DDL adds them.
  if (_tableExists(db, 'program_lanes')) {
    for (const [column, ddl] of ENSURE_ONLY_LANE_COLUMNS) {
      if (!_tableHasColumn(db, 'program_lanes', column)) {
        db.exec(`ALTER TABLE program_lanes ADD COLUMN ${column} ${ddl}`);
      }
    }
  }
  // The same reconcile for the program row. v64 owns the `programs` table, so an old
  // database that already ran a program gains `ended_json` here — and a database that has never run
  // one is left alone (the next ensure after v64's DDL adds it).
  if (_tableExists(db, 'programs')) {
    for (const [column, ddl] of ENSURE_ONLY_PROGRAM_COLUMNS) {
      if (!_tableHasColumn(db, 'programs', column)) {
        db.exec(`ALTER TABLE programs ADD COLUMN ${column} ${ddl}`);
      }
    }
  }
  // The proposal label, the same reconcile for the GRANT row. v64 owns the CREATE
  // TABLE, so an old database gains `label` here — and a database that has never run a program is left
  // alone.
  if (_tableExists(db, 'program_grants')) {
    for (const [column, ddl] of ENSURE_ONLY_GRANT_COLUMNS) {
      if (!_tableHasColumn(db, 'program_grants', column)) {
        db.exec(`ALTER TABLE program_grants ADD COLUMN ${column} ${ddl}`);
      }
    }
  }
  return db;
}

/** Once per handle: the store calls this, never a hot path. Idempotent. */
function ensureProgramPeer(db) {
  if (!db || _ensured.has(db)) return db;
  ensureProgramPeerSchema({ getDb: () => db });
  _ensured.add(db);
  return db;
}

module.exports = {
  ensureProgramPeerSchema,
  ensureProgramPeer,
  PROGRAM_PEER_DDL,
  ENSURE_ONLY_LANE_COLUMNS,
  ENSURE_ONLY_PROGRAM_COLUMNS,
  ENSURE_ONLY_GRANT_COLUMNS,
};
