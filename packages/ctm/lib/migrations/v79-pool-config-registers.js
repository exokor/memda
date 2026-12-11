'use strict';

// The pool-config
// REGISTER table — exactly ONE row per pool key per machine (16 keys), each holding the
// last-writer-wins value, its HLC `rev`, its origin instance, the machine's own override and the
// servability status that travels back to the hub.
//
// WHY A NEW TABLE (and not a column on `settings`). A register is not a setting: it carries a rev,
// an origin and a status that must survive independently of the value, and the DDL below fixes its shape. One
// row per key keeps each key's conflict resolution local to itself (two machines editing
// different keys never erase each other), instead of one JSON document on `settings`.
//
// WHY AN ENSURE-ONLY MODULE (no ladder step). The CTM migration ladder is frozen at v64 for this
// release line (packages/shared/release-schema.json `domains.ctm.versions`), and `assertMigrationRegistry`
// refuses a registry key with no canonical version — the same reason v62..v78 are ensure-only. So the
// DDL lives here, lib/migrations/** is the sanctioned home for DDL outside the runner
// (lint/ddl-outside-runner.config.json), and lib/pool-config.js calls this on its first tick. A
// machine whose pool never runs never grows the table.
//
// DOMAIN. `pool_config_registers` is classified 'core' in lib/db-domain-tables.js, exactly like the
// `settings` rows it sits beside (the file this table is written to via dbFor('pool_config_registers')).
//
// Idempotent by construction: `CREATE TABLE IF NOT EXISTS`, so a re-run (a restored snapshot, a
// partially upgraded file, or a database that already took this step) writes nothing.

const POOL_CONFIG_REGISTERS_DDL = `
    CREATE TABLE IF NOT EXISTS pool_config_registers (
      key                TEXT PRIMARY KEY,
      value_json         TEXT,
      store_json         TEXT,                       -- The normalized value the STORE read back right after this machine last wrote or captured it; the capture compare baseline, kept apart from value_json so a store that reads back a differently-normalized value (the delegate GET fills its display field) is not captured as a local edit and ping-ponged forever
      rev                INTEGER NOT NULL DEFAULT 0,
      origin_instance_id TEXT NOT NULL DEFAULT '',
      override           INTEGER NOT NULL DEFAULT 0,
      override_json      TEXT,
      status             TEXT NOT NULL DEFAULT 'unknown'
                           CHECK (status IN ('unknown','served','pending','unservable','override')),
      status_code        TEXT NOT NULL DEFAULT '',
      status_detail      TEXT NOT NULL DEFAULT '',
      updated_at         TEXT NOT NULL DEFAULT (datetime('now'))
    );
`;

// The idempotent schema ensure. The ONLY caller is lib/pool-config.js, once per db handle. A getDb
// that is missing is a programming error and throws (never a silent no-op that would leave the table
// uncreated and every later register write failing).
function ensurePoolConfigRegistersSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  db.exec(POOL_CONFIG_REGISTERS_DDL);
  return db;
}

module.exports = {
  ensurePoolConfigRegistersSchema,
  POOL_CONFIG_REGISTERS_DDL,
};
