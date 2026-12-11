'use strict';

// The stable
// box identity — one `box_uuid` per physical box, plus the coordinator's map from every instance id a
// box has ever used to that uuid.
//
// SHAPE — ENSURE-ONLY, no ladder step (exactly the choice v63-machine-self-outbound-only.js and
// v101-access-method-prefs.js made). The release contract requires the ctm ladder versions to ascend
// from 1 with no gap (packages/shared/release-contract.js copyVersions; the ladder is full at 1..64),
// so the column and the table are added on first use instead: the boot ensures catalog
// (db/parts/05-migrate-to.js) runs `ensureBoxIdentitySchema` on every boot, and lib/box-identity.js
// re-runs the same two guards from its own entry points so a caller can never touch a column the boot
// has not created. SQLite has no `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, so the column add is
// guarded by its own PRAGMA read, and a handle whose objects are already present is remembered
// (WeakSet) so the guard runs once per connection, not per call.
//
// TWO objects, one migration:
//   * `machine_self.box_uuid` — TEXT NOT NULL DEFAULT ''. Every machine has one machine_self row
//     (id = 1); the uuid is minted ONCE on first boot (lib/box-identity.js `ensureBoxUuid`). It is
//     never derived from a hostname, an instance id or a fingerprint, and never re-minted — it is a
//     fact, not a derivation.
//   * `pool_box_ids` — the coordinator's instance_id → box_uuid map, exactly as specified. Its
//     `source` CHECK admits only the three provenances it names: 'declared' (the member's own
//     authenticated link), 'alias_proof' (a machine_id_aliases proof), 'owner' (the owner's
//     confirmation). Created on every machine — harmless and empty off the coordinator, and one code
//     path is one thing to test.

// verbatim: the box's own stable identity column on the one-row machine_self table.
const MACHINE_SELF_BOX_UUID_DDL = "ALTER TABLE machine_self ADD COLUMN box_uuid TEXT NOT NULL DEFAULT ''";
// verbatim: the coordinator's instance-id → box_uuid map.
const POOL_BOX_IDS_DDL = `CREATE TABLE IF NOT EXISTS pool_box_ids (
  instance_id   TEXT PRIMARY KEY,
  box_uuid      TEXT NOT NULL,
  source        TEXT NOT NULL CHECK (source IN ('declared','alias_proof','owner')),
  proven_at_ms  INTEGER NOT NULL
)`;

function _tableExists(db, table) {
  try {
    return !!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  } catch {
    return false; // expected: a handle that cannot read sqlite_master (pre-boot) has nothing to add
  }
}

function _tableHasColumn(db, table, column) {
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
  } catch {
    return false; // expected: no such table on an old/partial database -> nothing to alter
  }
}

const _machineSelfEnsured = new WeakSet();
const _poolBoxIdsEnsured = new WeakSet();

/**
 * Add `machine_self.box_uuid` if the table exists and lacks it. Idempotent; returns 1 when it
 * altered. Not remembered for a handle with no machine_self yet — v56 may create the table later.
 */
function ensureMachineSelfBoxUuid(db) {
  if (!db || _machineSelfEnsured.has(db)) return 0;
  if (!_tableExists(db, 'machine_self')) return 0;
  let altered = 0;
  if (!_tableHasColumn(db, 'machine_self', 'box_uuid')) {
    db.exec(MACHINE_SELF_BOX_UUID_DDL);
    altered = 1;
  }
  _machineSelfEnsured.add(db);
  return altered;
}

/** Create `pool_box_ids` if absent. Idempotent; returns 1 when this call created the table. */
function ensurePoolBoxIdsTable(db) {
  if (!db || _poolBoxIdsEnsured.has(db)) return 0;
  let created = 0;
  if (!_tableExists(db, 'pool_box_ids')) created = 1;
  try {
    db.exec(POOL_BOX_IDS_DDL);
  } catch {
    return 0; // expected: a handle that cannot write DDL (pre-boot) has nothing to create
  }
  _poolBoxIdsEnsured.add(db);
  return created;
}

/** The two guards as one call, for the boot ensures catalog. Idempotent; never throws. */
function ensureBoxIdentitySchema({ getDb } = {}) {
  const db = typeof getDb === 'function' ? getDb() : null;
  if (!db) return 0;
  return ensureMachineSelfBoxUuid(db) + ensurePoolBoxIdsTable(db);
}

module.exports = {
  ensureMachineSelfBoxUuid,
  ensurePoolBoxIdsTable,
  ensureBoxIdentitySchema,
  MACHINE_SELF_BOX_UUID_DDL,
  POOL_BOX_IDS_DDL,
};
