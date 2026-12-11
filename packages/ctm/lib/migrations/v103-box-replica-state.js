'use strict';

// The coordinator's
// per-(box, db) replica ledger — one row per replica slot recording the last pass's position and
// outcome. This is the "how fresh is box X" answer: all times are integer ms (box `snapshot_at_ms`
// and coordinator `applied_at_ms`), never a TEXT datetime (the "1969" bug was written to kill).
//
// SHAPE — ENSURE-ONLY, no ladder step (exactly the choice v102-box-identity.js, v101-access-method-prefs.js
// and v63-machine-self-outbound-only.js made). The ladder is full at 1..64 (packages/shared/release-contract.js
// copyVersions), so a new table is added on first use: the machines-registry ensure pass
// (db/parts/06-current-hosted.js `_ensureMachineRegistrySchema`) runs this guard on every boot, beside the
// v102 identity guard, so a fresh `db.initDb()` carries the table exactly as a migrated install does.
// SQLite has no `CREATE TABLE IF NOT EXISTS` hazard here — one idempotent statement — and a handle whose
// object is already present is remembered (WeakSet) so the guard runs once per connection, not per call.
//
// ONE writer: the receiver client (lib/box-replica-receiver-client.js) upserts one row per finished pass on
// the CORE handle; readers read it back. Created on every machine — harmless and empty off the
// coordinator, and one code path is one thing to test.

// verbatim: the coordinator's replica ledger, keyed by (box_uuid, db_name).
const BOX_DB_REPLICA_STATE_DDL = `CREATE TABLE IF NOT EXISTS box_db_replica_state (
  box_uuid        TEXT NOT NULL,
  db_name         TEXT NOT NULL,
  db_uuid         TEXT NOT NULL,
  generation      INTEGER NOT NULL,
  snapshot_sha    TEXT NOT NULL,
  page_count      INTEGER NOT NULL,
  page_size       INTEGER NOT NULL,
  snapshot_at_ms  INTEGER NOT NULL,
  applied_at_ms   INTEGER NOT NULL,
  pages_sent      INTEGER NOT NULL,
  bytes_sent      INTEGER NOT NULL,
  outcome         TEXT NOT NULL CHECK (outcome IN ('applied','unchanged','refused','failed')),
  error_code      TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (box_uuid, db_name)
)`;

function _tableExists(db, table) {
  try {
    return !!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  } catch {
    return false; // expected: a handle that cannot read sqlite_master (pre-boot) has nothing to add
  }
}

const _boxReplicaStateEnsured = new WeakSet();

/** Create `box_db_replica_state` if absent. Idempotent; returns 1 when this call created the table. */
function ensureBoxReplicaStateTable(db) {
  if (!db || _boxReplicaStateEnsured.has(db)) return 0;
  let created = 0;
  try {
    if (!_tableExists(db, 'box_db_replica_state')) created = 1;
    db.exec(BOX_DB_REPLICA_STATE_DDL);
  } catch {
    return 0; // expected: a handle that cannot write DDL (pre-boot) has nothing to create
  }
  _boxReplicaStateEnsured.add(db);
  return created;
}

/** The guard as one call, for the boot ensures catalog. Idempotent; never throws. */
function ensureBoxReplicaStateSchema({ getDb } = {}) {
  const db = typeof getDb === 'function' ? getDb() : null;
  if (!db) return 0;
  try {
    return ensureBoxReplicaStateTable(db);
  } catch {
    return 0; // expected: an unreadable/unwritable handle has nothing to create; boot continues
  }
}

module.exports = {
  ensureBoxReplicaStateTable,
  ensureBoxReplicaStateSchema,
  BOX_DB_REPLICA_STATE_DDL,
};
