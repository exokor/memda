'use strict';

// The durable record of a REVERSE JOIN — an outbound-only box M asking a coordinator C to join its
// pool, which the owner then approves on C.
//
// WHY A NEW TABLE. Every existing join path has C dial M (`lib/api/machine-directory-pairing.js`
// POST <box>/api/machine-pairing/join). An outbound-only M accepts no inbound dial, so the direction
// flips: M dials C, C mints a short-lived single-use request, the owner approves it on C, and M polls
// once for the grant. That request must outlive a coordinator restart and must be spendable
// exactly once, so it is a row, not module state.
//
// WHY AN ENSURE-ONLY MODULE (no ladder step). The CTM migration ladder is frozen (packages/shared/
// release-schema.json) and this ships exactly the way v95-pool-credentials.js / v97-program-followups.js
// do: the DDL lives in lib/migrations/** — the sanctioned home for DDL outside the runner
// (lint/ddl-outside-runner.config.json) — and it is registered in the boot ensures catalog
// (db/parts/05-migrate-to.js, label `machine-pairing-requests`), so a live boot creates it eagerly.
//
// GUARDED DDL THROUGHOUT. `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS` make a re-run
// (a restored snapshot, a partially upgraded file, or a database that already took this step) write
// nothing.
//
// DOMAIN. `machine_pairing_requests` belongs on the CORE handle — it is a coordinator-local pairing
// ledger with no per-domain column — so it is classified 'core' in lib/db-domain-tables.js and listed
// in lib/db-schema-source-files.js (Gate 2a-full of tests/domain-tagging-gate.test.js reads that list).
//
// COLUMNS (all of the fields, plus the decision/consume bookkeeping the state machine needs):
//   id            'mpair_' + 32 lowercase hex (minted by lib/machine-pairing-requests-store.js#randomId)
//   name          the requester's label for itself (<= 80 chars), shown on the owner card
//   member_key    the requester's base64 SPKI public key (the key its later signed calls are proved by)
//   instance_id   the requester's instance id (<= 160 chars) — what approving registers in the roster
//   compare_code  6 digits the owner compares on both screens (the card's "code <compare>")
//   secret_hash   sha256-hex of the 32-byte poll secret; the plaintext is NEVER stored
//   remote_ip     the source address, for the 5-per-10-minute request bucket
//   created_at    ms epoch the request was minted
//   expires_at    ms epoch the request dies (created_at + 10 minutes)
//   approved_at   ms epoch the owner approved (null while pending)
//   denied_at     ms epoch the owner denied (null while pending)
//   consumed_at   ms epoch the grant was handed out (null until the ONE poll that yields it)
//   dismissed_at  ms epoch the owner dismissed the CARD (dismiss != deny; state is unchanged)
//   decision_by   the principal that approved/denied, for the audit trail
const MACHINE_PAIRING_REQUESTS_DDL = Object.freeze([
  `CREATE TABLE IF NOT EXISTS machine_pairing_requests (
    id            TEXT PRIMARY KEY,
    name          TEXT NOT NULL,
    member_key    TEXT NOT NULL,
    instance_id   TEXT NOT NULL,
    compare_code  TEXT NOT NULL,
    secret_hash   TEXT NOT NULL,
    remote_ip     TEXT NOT NULL DEFAULT '',
    created_at    INTEGER NOT NULL,
    expires_at    INTEGER NOT NULL,
    approved_at   INTEGER,
    denied_at     INTEGER,
    consumed_at   INTEGER,
    dismissed_at  INTEGER,
    decision_by   TEXT
  )`,
  'CREATE INDEX IF NOT EXISTS idx_machine_pairing_requests_source ON machine_pairing_requests (remote_ip, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_machine_pairing_requests_state ON machine_pairing_requests (expires_at, approved_at, denied_at)',
]);

/**
 * Create the reverse-join ledger if it does not exist. Every statement is `IF NOT EXISTS`, so a second
 * boot is a byte-for-byte no-op.
 *
 * @param {{getDb: () => object}} deps the boot ensures catalog passes a getter for the 'core' handle
 */
function ensureMachinePairingRequestsSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('ensureMachinePairingRequestsSchema: getDb is required');
  const db = getDb();
  if (!db || typeof db.exec !== 'function') throw new TypeError('ensureMachinePairingRequestsSchema: getDb must return a db handle');
  for (const statement of MACHINE_PAIRING_REQUESTS_DDL) db.exec(statement);
}

module.exports = { ensureMachinePairingRequestsSchema, MACHINE_PAIRING_REQUESTS_DDL };
