'use strict';

// The explicit, owner-set, per-machine flag
// "this machine accepts no inbound connections from other machines or the internet".
//
// WHY AN EXPLICIT COLUMN AND NOT A DERIVED RULE. The hub bridge once hid every `hub_*` tool
// whenever a box's status said `poolMembers === 0` — which is what every hub-reached box reports
// — so every hub-reached session lost the tools. A machine's role must never be inferred from
// topology, so the marker is explicit rather than derived.
//
// SHAPE — ENSURE-ONLY, no ladder step (the same choice as v62-session-edit-paths.js). The release
// contract requires the ctm ladder versions to ascend with no gap (packages/shared/release-contract.js
// copyVersions: "index 61 holds 63, expected 62" was observed when this was tried as ladder step
// 63, and 62 is taken by the ensure-only v62 file), so the column is added on first use instead:
// db.js getMachineSelf/setMachineSelf call ensureMachineSelfOutboundOnly(handle) before touching
// the row. SQLite has no `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, so the add is guarded by its
// own PRAGMA read, and a handle that already has the column is remembered (WeakSet) so the guard
// runs once per connection, not per call.
//
// The column is a plain INTEGER 0/1 defaulting to 0, exactly like machine_self.favorite / hidden.
// It blocks nothing by itself — it is a fact the owner writes through the existing
// POST /api/machine-self (admin + step-up 'remote'; loopback passes) and that UIs/tools read back
// through lib/machine-self.js and the instance manifest's `executionHost.outboundOnly`.

const OUTBOUND_ONLY_DDL = 'ALTER TABLE machine_self ADD COLUMN outbound_only INTEGER NOT NULL DEFAULT 0';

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

/** Add machine_self.outbound_only if the table exists and lacks it. Idempotent; returns 1 when it altered. */
function ensureMachineSelfOutboundOnly(db) {
  if (!db || _ensured.has(db)) return 0;
  if (!_tableExists(db, 'machine_self')) return 0; // not remembered: v56 may create the table later
  let altered = 0;
  if (!_tableHasColumn(db, 'machine_self', 'outbound_only')) {
    db.exec(OUTBOUND_ONLY_DDL);
    altered = 1;
  }
  _ensured.add(db);
  return altered;
}

module.exports = { ensureMachineSelfOutboundOnly, OUTBOUND_ONLY_DDL };
