'use strict';

// Remote-lane placement: the BOX's
// report-delivery buffer — one row per `program.call` a TL forwarded while its home was unreachable.
//
// SHAPE — ENSURE-ONLY, no ladder step (exactly the choice v101-access-method-prefs.js, v102-box-identity.js
// and v103-program-launch.js made). The CTM migration ladder is frozen (packages/shared/release-schema.json
// `domains.ctm.versions`), so this schema is not a ladder step: nothing calls this module at boot, and a
// machine that never forwards a report to an unreachable home never grows the table. The box's forward path
// (lib/storage/program-forward-outbox-store.js#ensureForwardOutboxStore, called on first use) runs the same
// guard, and a handle whose object is already present is remembered (WeakSet) so the guard runs once per
// connection, not per call.
//
// DDL HOME. This file is under lib/migrations/** — the sanctioned home for DDL outside the runner
// (lint/ddl-outside-runner.config.json) — and it is a SCHEMA_SOURCE_FILE (lib/db-schema-source-files.js),
// so domain-tagging-gate's Gate 2a-full sees `program_forward_outbox` and the two lists agree.
//
// WHAT THE TABLE IS FOR ("Reports never get lost on the box"). A TL report forwarded over
// `program.call` while the home is unreachable is written here, keyed by its `delivery_id`, and answered
// `{ok:true, queued:true}`. A later drain re-sends it with the SAME `delivery_id`, so the home's
// `program_inbox` dedupes it and the report lands exactly once. It is a delivery BUFFER, never a local
// fallback store: the home remains the only writer of reports, and the row is deleted the moment the home
// answers `ok:true`.
//
// Idempotent by construction: the CREATE TABLE is IF NOT EXISTS, so a re-run (a restored snapshot, a
// partially upgraded file, or a database that already took this ensure) writes nothing.

/** The forward-outbox table. Verbatim from the store's DDL. */
const PROGRAM_FORWARD_OUTBOX_DDL = `
    -- One row per report forwarded to an unreachable home. The PK IS the idempotency key
    -- (the same delivery_id the home's program_inbox dedupes on), so a drain re-sends the ORIGINAL
    -- request and the home answers its stored result instead of appending a second report.
    CREATE TABLE IF NOT EXISTS program_forward_outbox (
      delivery_id       TEXT PRIMARY KEY,
      home_instance_id  TEXT NOT NULL,
      method            TEXT NOT NULL,
      path              TEXT NOT NULL,
      body_json         TEXT NOT NULL,
      caller_session_id TEXT NOT NULL,
      attempt_count     INTEGER NOT NULL DEFAULT 0,
      next_retry_at_ms  INTEGER NOT NULL,
      created_at_ms     INTEGER NOT NULL
    );
`;

/** The handle a caller handed in: a `{getDb}` deps object, a getter function, or the handle itself. */
function _resolveDb(input) {
  if (input && typeof input.getDb === 'function') return input.getDb();
  if (typeof input === 'function') return input();
  return input;
}

const _ensured = new WeakSet();

/**
 * The idempotent schema ensure for `program_forward_outbox`.
 * @param {object|{getDb: Function}} dbOrDeps the core handle, or a `{getDb}` deps object
 * @returns {object} the handle it ensured
 */
function ensureProgramForwardOutboxSchema(dbOrDeps) {
  const db = _resolveDb(dbOrDeps);
  if (!db || typeof db.exec !== 'function') throw new TypeError('ensureProgramForwardOutboxSchema: a database handle is required');
  if (_ensured.has(db)) return db;
  db.exec(PROGRAM_FORWARD_OUTBOX_DDL);
  _ensured.add(db);
  return db;
}

module.exports = {
  ensureProgramForwardOutboxSchema,
  PROGRAM_FORWARD_OUTBOX_DDL,
};
