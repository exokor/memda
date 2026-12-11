'use strict';

// v83: the
// two SIGNED-PROVENANCE columns the v81 `ctm_prompt_provenance` table did not carry:
//
//   * chain_verified — 1 when the delivered prompt's per-hop signature chain (lib/prompt-origin-sign.js
//     `verifyOriginChain`) verified against the pinned member keys, else 0. The read surfaces DERIVE
//     `attestation:'signed'` from it; the stored `attestation` column is never widened (v81's CHECK
//     admits only local/direct/relayed/none and an ensure-only migration cannot change it in place).
//   * verify_code — the refusal code when a verify was attempted and failed (`unknown_key`, `bad_sig`,
//     `chain`, `binding`, `stale`, `replay`, `malformed`), else NULL. A short, fixed-vocabulary string:
//     no key material, no prompt text, no session id beyond what the row already carries.
//
// NUMBERING (report). The CTM numbered ladder is FROZEN at v64 for this release line
// (packages/shared/release-schema.json `domains.ctm.versions`), so — exactly like v65..v82 — this module is
// ENSURE-ONLY: its caller is the boot ensures catalog (db/parts/05-migrate-to.js
// `_bootEnsuresCatalog()`), on the flip-aware core handle, ORDERED AFTER the v81 entry that creates the
// table. Idempotence is by construction: each column is added only when `PRAGMA table_info` does not
// already name it, so a re-run writes nothing.
//
// The v81 table lives in the core domain (lib/db-domain-tables.js), beside the ctm_sessions identity,
// so both columns are added on that same handle (lib/domain-split-migration.js copies the table by
// rowid; ordinary columns copy with it).

// `ALTER TABLE ... ADD COLUMN` has no `IF NOT EXISTS` in SQLite, so the ensure reads the live column
// set first. One statement per column, each guarded, so a database that already took the step is left
// byte-for-byte alone.
const SIGNED_COLUMNS = Object.freeze([
  {
    name: 'chain_verified',
    ddl: 'ALTER TABLE ctm_prompt_provenance ADD COLUMN chain_verified INTEGER NOT NULL DEFAULT 0 CHECK (chain_verified IN (0,1))',
  },
  {
    name: 'verify_code',
    ddl: 'ALTER TABLE ctm_prompt_provenance ADD COLUMN verify_code TEXT',
  },
]);

function _hasColumn(db, table, column) {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all();
  return rows.some((row) => row && row.name === column);
}

/**
 * The idempotent schema ensure over a LIVE handle. Adds each SIGNED_COLUMNS column to
 * `ctm_prompt_provenance` only when the table exists and does not already carry it.
 *
 * @param {import('better-sqlite3').Database} db
 * @returns {import('better-sqlite3').Database} the same handle
 */
function ensurePromptProvenanceSignedColumns(db) {
  if (!db || typeof db.prepare !== 'function') throw new TypeError('a database handle is required');
  // No table yet (a caller outside the catalog): nothing to widen. v81 owns creation; this module
  // never creates the table itself (an ensure-only step leaves a fresh install's DDL to v81).
  const exists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ctm_prompt_provenance'").get();
  if (!exists) return db;
  for (const column of SIGNED_COLUMNS) {
    if (_hasColumn(db, 'ctm_prompt_provenance', column.name)) continue;
    db.exec(column.ddl);
  }
  return db;
}

/**
 * The boot-ensures-catalog form: called AFTER the v81 entry, so on a fresh database the table is
 * created first and this pass is what adds the two columns.
 *
 * @param {{getDb: () => import('better-sqlite3').Database}} deps
 */
function ensurePromptProvenanceSignedSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  return ensurePromptProvenanceSignedColumns(getDb());
}

module.exports = { ensurePromptProvenanceSignedSchema, ensurePromptProvenanceSignedColumns, SIGNED_COLUMNS };
