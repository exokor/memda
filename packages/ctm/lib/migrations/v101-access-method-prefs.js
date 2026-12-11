'use strict';

// The per-box access-method
// preference table and the change ledger that backs Undo.
//
// `access_method_prefs` holds the owner's on/off choice for each switchable access method. An
// ABSENT row means "today's rule", so no box changes behaviour until the owner sets a preference.
// Only the LAN listener (`lan_listener`) and the mDNS advertisement (`mdns`) read it at
// runtime (lib/lan-pairing-window.js, server/init/06.js); every other method keeps its own home.
//
// `access_method_changes` is one row per applied change (from_json -> to_json). A rollback
// replays from_json through the same adapter and records a NEW row whose `reverts` names the change
// it undoes; `revert_deadline` / `confirmed_at` / `reverted_at` carry the apply-with-rollback state.
//
// WHY AN ENSURE-ONLY MODULE (no ladder step). The CTM migration ladder is frozen (packages/shared/
// release-schema.json), so this ships exactly the way v98-machine-pairing-requests.js does: the DDL
// lives in lib/migrations/** (the sanctioned home for DDL outside the runner), it is registered in the
// boot ensures catalog (db/parts/05-migrate-to.js, label `access-method-prefs`), and the store
// (lib/access-method-prefs.js) also runs it on first use, so a store-only caller still grows the tables.
//
// GUARDED DDL THROUGHOUT: every statement is `IF NOT EXISTS`, so a second run writes nothing.
//
// DOMAIN: both tables are per-box settings on the CORE handle ('core' in lib/db-domain-tables.js) and
// this file is a SCHEMA_SOURCE_FILE (lib/db-schema-source-files.js).
const ACCESS_METHOD_PREFS_DDL = Object.freeze([
  `CREATE TABLE IF NOT EXISTS access_method_prefs (
    method      TEXT PRIMARY KEY,
    enabled     INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS access_method_changes (
    id               TEXT PRIMARY KEY,
    at               INTEGER NOT NULL,
    by               TEXT,
    method           TEXT NOT NULL,
    from_json        TEXT,
    to_json          TEXT,
    revert_deadline  INTEGER,
    confirmed_at     INTEGER,
    reverted_at      INTEGER,
    reverts          TEXT
  )`,
  'CREATE INDEX IF NOT EXISTS idx_access_method_changes_method_at ON access_method_changes (method, at)',
]);

/**
 * Create both tables and the ledger index if they do not exist. Byte-for-byte no-op on a second run.
 *
 * @param {{getDb: () => object}} deps the boot ensures catalog passes a getter for the 'core' handle
 */
function ensureAccessMethodPrefsSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('ensureAccessMethodPrefsSchema: getDb is required');
  const db = getDb();
  if (!db || typeof db.exec !== 'function') throw new TypeError('ensureAccessMethodPrefsSchema: getDb must return a db handle');
  for (const statement of ACCESS_METHOD_PREFS_DDL) db.exec(statement);
}

module.exports = { ensureAccessMethodPrefsSchema, ACCESS_METHOD_PREFS_DDL };
