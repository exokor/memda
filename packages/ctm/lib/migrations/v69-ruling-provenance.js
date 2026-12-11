'use strict';

// The six provenance columns a design rule needs so every line that shows it names the speaker, the
// listener, the filer's own context and whoever withdrew it (and why).
//
// WHY AN ENSURE-ONLY MODULE (no ladder step). The CTM migration ladder is frozen at v61
// (packages/shared/release-schema.json `domains.ctm.versions`), and this change ships its columns exactly the
// way v63-machine-self-outbound-only.js, v64-program-store.js, v66-program-peer.js,
// v67-session-ask-machines.js and v68-program-watch-machine.js do: the DDL lives in lib/migrations/**
// — the sanctioned home for DDL outside the runner (lint/ddl-outside-runner.config.json) — and the
// program store reaches it on its first use through lib/storage/program-store.js#ensureProgramStore.
// Nothing calls this module at boot; a database that never files a ruling never grows these columns.
//
// SIX COLUMNS, NOT A REWRITE. v64-program-store.js owns the `program_rulings` CREATE TABLE, and
// `CREATE TABLE IF NOT EXISTS` cannot widen a table that already exists, so each column is reconciled
// by name:
//
//   filed_by_session: the session that FILED the ruling, stamped from the runtime bearer
//     (lib/api/programs/parts/02-handle-post.js#callerSessionIdOf), never from the request body. The
//     legacy `said_in_session` column keeps its name for compatibility and is written with the SAME
//     value; this one is the field every reader uses.
//   filed_by_line: the filer's rendered identity (lib/program/sender-identity.js#line) at
//     FILE time, so the ruling line can say who the owner was talking to. NULL = not recorded (a row
//     written before provenance was recorded, or a caller with no identity resolver wired).
//   context: the filer's OWN words (20..400 chars) saying what the owner was
//     answering or deciding. Required at the door; rendered as the filer's words, never the owner's.
//   revoked_by_session: the session that withdrew the ruling (callerSessionIdOf), never a claim.
//   revoked_by_line: the withdrawer's rendered identity at revoke time.
//   revoke_reason: why it was withdrawn, clipped to 400 chars by the store op.
//
// A row written before this change reads exactly as it did: every column is NULL, which the renderers
// print as `not recorded (filed before provenance)` / `a session not recorded`.
//
// DOMAIN. `program_rulings` is classified 'core' in lib/db-domain-tables.js (v64's header: the hub's
// program state sits beside the ctm_sessions rows it names), so one core handle serves the whole
// feature. Nothing here creates a table; the file is listed in lib/db-schema-source-files.js beside
// v64/v66/v67/v68 for the same reason those are — the schema source list is an explicit, reviewable
// list.
//
// Idempotent by construction: each statement is a guarded ALTER (its own PRAGMA read), so a re-run (a
// restored snapshot, a partially upgraded file, or a database that already took this step) writes
// nothing.

// Ordered so a failure leaves an obvious half-applied state rather than a silent one.
const ENSURE_ONLY_RULING_COLUMNS = Object.freeze([
  ['filed_by_session', 'TEXT'],
  ['filed_by_line', 'TEXT'],
  ['context', 'TEXT'],
  ['revoked_by_session', 'TEXT'],
  ['revoked_by_line', 'TEXT'],
  ['revoke_reason', 'TEXT'],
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
 * The idempotent schema ensure. The only caller is lib/storage/program-store.js#ensureProgramStore,
 * once per db handle and strictly AFTER v64's DDL (`program_rulings` must exist first).
 * @param {{getDb: () => object}} deps
 * @returns {object} the handle it ensured
 */
function ensureRulingProvenanceSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  // v64 owns the table; a database that has never filed a ruling has nothing to alter, and the next
  // ensure after v64's DDL adds the columns.
  if (!_tableExists(db, 'program_rulings')) return db;
  for (const [column, ddl] of ENSURE_ONLY_RULING_COLUMNS) {
    if (!_tableHasColumn(db, 'program_rulings', column)) {
      db.exec(`ALTER TABLE program_rulings ADD COLUMN ${column} ${ddl}`);
    }
  }
  return db;
}

/** Once per handle: the store calls this, never a hot path. Idempotent. */
function ensureRulingProvenance(db) {
  if (!db || _ensured.has(db)) return db;
  ensureRulingProvenanceSchema({ getDb: () => db });
  _ensured.add(db);
  return db;
}

module.exports = {
  ensureRulingProvenanceSchema,
  ensureRulingProvenance,
  ENSURE_ONLY_RULING_COLUMNS,
};
