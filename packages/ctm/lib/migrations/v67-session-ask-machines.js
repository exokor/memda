'use strict';

// The two machine columns the remote ask needs on `session_asks`.
//
// WHY AN ENSURE-ONLY MODULE (no ladder step). The CTM migration ladder is frozen at v61
// (packages/shared/release-schema.json `domains.ctm.versions`), and this change ships its columns exactly the
// way v63-machine-self-outbound-only.js, v64-program-store.js and v66-program-peer.js do: the DDL
// lives in lib/migrations/** — the sanctioned home for DDL outside the runner
// (lint/ddl-outside-runner.config.json) — and the program store reaches it on its first use through
// lib/storage/program-store.js#ensureProgramStore. Nothing calls this module at boot; a database that
// never runs an ask never grows these columns.
//
// TWO COLUMNS, NOT A REWRITE. v64-program-store.js owns the `session_asks` CREATE TABLE, and
// `CREATE TABLE IF NOT EXISTS` cannot widen a table that already exists, so the two columns are
// reconciled by name:
//
//   from_machine_instance_id: on the TARGET machine's row this is the ORIGIN (the machine
//     the asker runs on), taken from the relay-attested `callCtx.machineInstanceId`. A target settle
//     that sees it set knows the asker is NOT here and sends the verdict home instead of enqueuing a
//     local `session.reply` (lib/program/session-asks.js#replyAsk). NULL = local, i.e. every row
//     written before this change reads exactly as it did.
//   to_machine_instance_id: on the ORIGIN's SHADOW row this is the machine the real ask was
//     sent to (bound by lib/storage/program-store.js#sessionAskBindRemote once the target answers with
//     its own instance id). The origin's `ask.settle` op accepts a verdict only when the attested
//     source machine equals this value, so one machine can never settle another's ask. NULL/'' = local
//     or not-yet-bound.
//
// DOMAIN. `session_asks` is classified 'core' in lib/db-domain-tables.js (v64's header: the hub's
// program state sits beside the ctm_sessions rows it names), so one core handle serves the whole
// feature. Nothing here creates a table; the file is listed in lib/db-schema-source-files.js beside
// v64/v66 for the same reason those are — the schema source list is an explicit, reviewable list.
//
// Idempotent by construction: every statement is a guarded ALTER (its own PRAGMA read), so a re-run (a
// restored snapshot, a partially upgraded file, or a database that already took this step) writes
// nothing.

// Ordered so a failure leaves an obvious half-applied state rather than a silent one.
const ENSURE_ONLY_ASK_COLUMNS = Object.freeze([
  ['from_machine_instance_id', 'TEXT'],
  ['to_machine_instance_id', 'TEXT'],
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
 * once per db handle and strictly AFTER v64's DDL (`session_asks` must exist first).
 * @param {{getDb: () => object}} deps
 * @returns {object} the handle it ensured
 */
function ensureSessionAskMachinesSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  // v64 owns the table; a database that has never run an ask has nothing to alter, and the next ensure
  // after v64's DDL adds the columns.
  if (!_tableExists(db, 'session_asks')) return db;
  for (const [column, ddl] of ENSURE_ONLY_ASK_COLUMNS) {
    if (!_tableHasColumn(db, 'session_asks', column)) {
      db.exec(`ALTER TABLE session_asks ADD COLUMN ${column} ${ddl}`);
    }
  }
  return db;
}

/** Once per handle: the store calls this, never a hot path. Idempotent. */
function ensureSessionAskMachines(db) {
  if (!db || _ensured.has(db)) return db;
  ensureSessionAskMachinesSchema({ getDb: () => db });
  _ensured.add(db);
  return db;
}

module.exports = {
  ensureSessionAskMachinesSchema,
  ensureSessionAskMachines,
  ENSURE_ONLY_ASK_COLUMNS,
};
