'use strict';

// The two session-group tables plus
// the member-lookup index, exactly as the DDL below spells them.
//
// WHY AN ENSURE-ONLY MODULE (no ladder step). The CTM migration ladder is frozen at v61
// (packages/shared/release-schema.json `domains.ctm.versions`); this table pair ships the way v64/v66/v67/v68/v70/v71
// do — the DDL lives in lib/migrations/** (the sanctioned home for DDL outside the runner,
// lint/ddl-outside-runner.config.json) and is reached on first use by
// lib/storage/session-group-store.js#createSessionGroupStore. Nothing calls this module at boot; a
// database that never opens a session group never grows these tables.
//
// ONLY `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS`, so a re-run (a restored snapshot, a
// partially upgraded file, or a database that already took this step) writes nothing.
//
// DOMAIN. Both tables are classified 'core' in lib/db-domain-tables.js — a group names ctm_sessions rows
// and is read on the same request path as the session list — so one core handle serves the whole feature,
// which is the handle the store is given. The entries in lib/db-domain-tables.js are required by
// tests/domain-tagging-gate.test.js, which reads lib/db-schema-source-files.js; both files are listed
// there beside v64/v66/v67/v68 for the same reason those are: the schema source list is an explicit,
// reviewable list.
//
// REPLICATION-READY BY CONSTRUCTION. No foreign keys, and `session_group_members.group_id` is
// NULLABLE: leaving a group writes `group_id = NULL` + a fresh `hlc`, it never DELETEs the row (the row
// is the per-replica tombstone that stops a replayed add from resurrecting the membership). A group whose
// member count reaches 0 is tombstoned through `deleted`/`deleted_hlc` rather than removed, and a later
// member write whose `hlc` sorts above `deleted_hlc` makes it live again — see
// lib/session-group-merge.js, which is the only merge authority.

// Ordered so a failure leaves an obvious half-applied state rather than a silent one. The CREATE INDEX is
// listed after the CREATE TABLE it names.
const SESSION_GROUPS_DDL = Object.freeze([
  `CREATE TABLE IF NOT EXISTS session_groups (
    id           TEXT PRIMARY KEY,
    name         TEXT NOT NULL,
    name_hlc     TEXT NOT NULL,
    pinned       INTEGER NOT NULL DEFAULT 0,
    pinned_hlc   TEXT NOT NULL,
    deleted      INTEGER NOT NULL DEFAULT 0,
    deleted_hlc  TEXT NOT NULL,
    created_at   TEXT NOT NULL,
    created_by   TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS session_group_members (
    machine         TEXT NOT NULL,
    ctm_session_id  TEXT NOT NULL,
    group_id        TEXT,
    position        INTEGER NOT NULL DEFAULT 0,
    hlc             TEXT NOT NULL,
    PRIMARY KEY (machine, ctm_session_id)
  )`,
  'CREATE INDEX IF NOT EXISTS idx_session_group_members_group ON session_group_members(group_id, position)',
]);

const _ensured = new WeakSet();

/**
 * The idempotent schema ensure. The only caller is
 * lib/storage/session-group-store.js#createSessionGroupStore.
 * @param {{getDb: () => object}} deps
 * @returns {object} the handle it ensured
 */
function ensureSessionGroupsSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  for (const sql of SESSION_GROUPS_DDL) db.exec(sql);
  return db;
}

/** Once per handle: the store calls this, never a hot path. Idempotent. */
function ensureSessionGroups(db) {
  if (!db || _ensured.has(db)) return db;
  ensureSessionGroupsSchema({ getDb: () => db });
  _ensured.add(db);
  return db;
}

module.exports = {
  ensureSessionGroupsSchema,
  ensureSessionGroups,
  SESSION_GROUPS_DDL,
};
