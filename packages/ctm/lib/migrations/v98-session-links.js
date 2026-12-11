'use strict';

// v98: the SESSION LINKS ledger — ONE row per (caller, target, kind) recording who spawned
// or drove whom, by which door, on this machine. It is the recorded fact the ownership rule rests
// on: "ownership is a recorded fact, not an inference". A session that spawned another by a raw
// loopback WebSocket is one `spawn` row here rather than an invisible side effect.
//
// ENSURE-ONLY, LIKE v91/v92/v93 (the CTM numbered ladder is frozen at v64, packages/shared/release-schema.json):
// this module's caller is the boot ensures catalog
// (db/parts/05-migrate-to.js#_bootEnsuresCatalog, label `session-links`), on the flip-aware CORE
// handle `session_links` is classified 'core' on (lib/db-domain-tables.js). Nothing here references
// another table (the caller/target are opaque session ids, not FKs — a link may name a session that
// has already exited), so idempotence needs no create-order: one `CREATE TABLE IF NOT EXISTS` + one
// `CREATE INDEX IF NOT EXISTS`, so a second boot is a byte-for-byte no-op.
//
// THE DDL IS WRITTEN OUT IN FULL. The two CHECK sets keep the vocabularies closed to the values
// lib/session-links.js#recordSessionLink validates in JS (kind spawn|drive, via ws_create|ws_input|
// lane_create|queue_send|session_ask), so a hand-written row can never widen them. `caller_ctm_session_id`
// is '' (not NULL) when the peer could not be attributed (never guessed), and `attribution`
// keeps the resolved method ('door' | 'proc' | 'socket-table' | 'none').

// ONE literal (never concatenated): tests/migrate-column-classes.test.js's guards read DDL text out of
// a migration file, and this DDL text is the whole contract — copied exactly.
const SESSION_LINKS_DDL = `
CREATE TABLE IF NOT EXISTS session_links (
  caller_ctm_session_id TEXT NOT NULL,
  target_ctm_session_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('spawn','drive')),
  via  TEXT NOT NULL CHECK (via IN ('ws_create','ws_input','lane_create','queue_send','session_ask')),
  machine_id TEXT NOT NULL DEFAULT '',
  attribution TEXT NOT NULL DEFAULT '',
  count INTEGER NOT NULL DEFAULT 1,
  first_at TEXT NOT NULL, last_at TEXT NOT NULL,
  PRIMARY KEY (caller_ctm_session_id, target_ctm_session_id, kind)
);
CREATE INDEX IF NOT EXISTS idx_session_links_target ON session_links(target_ctm_session_id);`;

/**
 * Ensure `session_links` and its target index exist on the caller's handle. Idempotent: the
 * `CREATE TABLE IF NOT EXISTS` and `CREATE INDEX IF NOT EXISTS` are no-ops on a second call.
 *
 * @param {{getDb:() => import('better-sqlite3').Database}} deps the boot ensures catalog's getDb seam
 * @returns {import('better-sqlite3').Database} the handle the DDL ran on
 */
function ensureSessionLinksSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  db.exec(SESSION_LINKS_DDL);
  return db;
}

module.exports = {
  ensureSessionLinksSchema,
  SESSION_LINKS_DDL,
};
