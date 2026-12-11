'use strict';

// The machine-pool schema, in one migration because every piece of it lands with the same
// reader (lib/host-stats.js today; the pairing/self tables likewise).
//
//   host_samples — the box owns its own 24 h time series (one row per 60 s tick;
//                                 ≤1440 rows/machine). No hub-side samples table exists.
//   machine_self — this machine's OWN user settings (display name, favorite,
//                                 hidden). Exactly one row, id = 1.
//   machine_pairing_offers — the RFC 8628-shaped code a joining member redeems. The plaintext
//                                 code is never stored, only its hash.
//   machines.urls_json — the member's dialable URLs in dial order.
//
// Rev 2 deliberately has NO peer_credentials table: one shared pool secret lives in
// machine-pool.json, never in the DB.
//
// The shape follows v55-agent-origin-backfill.js: a narrow dependency object, idempotent SQL, and
// the version stamp LAST so a failure leaves the ladder where it was. ALTER TABLE has no
// `IF NOT EXISTS` in SQLite, so the column add is guarded by its own PRAGMA read — which also
// makes a re-run (a restored snapshot, a partially upgraded file) a no-op rather than an error.

const TABLES_DDL = `
  CREATE TABLE IF NOT EXISTS host_samples (
    at INTEGER PRIMARY KEY,
    sample_json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS machine_self (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    display_name TEXT NOT NULL DEFAULT '',
    favorite INTEGER NOT NULL DEFAULT 0,
    hidden INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS machine_pairing_offers (
    id TEXT PRIMARY KEY,
    code_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    redeemed_at INTEGER,
    redeemed_by TEXT
  );
`;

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

function migrateToV56({ getDb, setSchemaVersion, log = console } = {}) {
  if (typeof getDb !== 'function' || typeof setSchemaVersion !== 'function') throw new TypeError('migration dependencies are required');
  const db = getDb();
  db.exec(TABLES_DDL);
  // Existing databases get the column by ALTER; db.js's machines CREATE literal carries the
  // same column for a fresh file, and the two must stay in the same ordinal position.
  let altered = 0;
  if (_tableExists(db, 'machines') && !_tableHasColumn(db, 'machines', 'urls_json')) {
    db.exec("ALTER TABLE machines ADD COLUMN urls_json TEXT NOT NULL DEFAULT '[]'");
    altered = 1;
  }
  setSchemaVersion(56);
  log.log(`[db] Schema migrated to v56 (host samples + machine pool): ${altered} column(s) added`);
}

module.exports = { migrateToV56 };
