'use strict';

// The real-life approvals table — the durable record behind the ONE exception
// path the "no real-life examples" standing rule allows. One row per owner-approved example.
//
// SHAPE — ENSURE-ONLY, no ladder step (exactly the choice v101-access-method-prefs.js,
// v102-box-identity.js, v103-program-launch.js and v105-program-forward-outbox.js made). The CTM
// migration ladder is frozen (packages/shared/release-schema.json `domains.ctm.versions`), so this schema
// is not a ladder step: nothing calls this module at boot, and a machine that never mints an approval
// never grows the table. The thin store lib/real-life/approvals-store.js calls this module on first use,
// and a handle whose table is already present is remembered (WeakSet) so the guard runs once per
// connection, not per call.
//
// DDL HOME. This file is under lib/migrations/** — the sanctioned home for DDL outside the runner
// (lint/ddl-outside-runner.config.json) — and it is a SCHEMA_SOURCE_FILE (lib/db-schema-source-files.js),
// so domain-tagging-gate's Gate 2a-full sees `real_life_approvals` and the two lists agree.
//
// WHAT THE TABLE IS FOR. An approval is minted ONLY by CTM (lib/real-life/approvals-route.js), on one of
// two bases the CHECK enforces: `owner_words` (the owner's own human-typed words naming the file or the
// value) or `ruling` (an active program ruling whose verbatim text names the file or the value). It stores
// the caller-stamped session (`requested_by_session`), never one the caller named itself. `owner_words` is
// the ONE sensitive column and is never returned by a read route.
//
// Idempotent by construction: the CREATE TABLE is IF NOT EXISTS, and the partial UNIQUE INDEX makes the
// active (repo_root, path, family, value_sha256) key unique, so a database that already took this ensure
// writes nothing.

/** The approvals table and its active-key unique index. */
const REAL_LIFE_APPROVALS_DDL = `
    -- one row per owner-approved real-life example. The partial unique index is the idempotency
    -- key: an ACTIVE (repo_root, path, family, value_sha256) can exist once, so an identical re-request
    -- reads the existing row instead of minting a second one, while a revoked row frees the key.
    CREATE TABLE IF NOT EXISTS real_life_approvals (
      id                  TEXT PRIMARY KEY,
      repo_root           TEXT NOT NULL,
      path                TEXT NOT NULL,
      family              TEXT NOT NULL,
      value_sha256        TEXT NOT NULL,
      basis               TEXT NOT NULL CHECK (basis IN ('owner_words','ruling')),
      basis_ref           TEXT,
      owner_words         TEXT NOT NULL,
      requested_by_session TEXT NOT NULL,
      created_at          TEXT NOT NULL,
      revoked_at          TEXT,
      revoked_by_session  TEXT,
      revoke_reason       TEXT
    );

    CREATE UNIQUE INDEX IF NOT EXISTS real_life_approvals_key
      ON real_life_approvals(repo_root, path, family, value_sha256) WHERE revoked_at IS NULL;
`;

/** The handle a caller handed in: a `{getDb}` deps object, a getter function, or the handle itself. */
function _resolveDb(input) {
  if (input && typeof input.getDb === 'function') return input.getDb();
  if (typeof input === 'function') return input();
  return input;
}

const _ensured = new WeakSet();

/**
 * The idempotent schema ensure for `real_life_approvals`.
 * @param {object|{getDb: Function}} dbOrDeps the core handle, or a `{getDb}` deps object
 * @returns {object} the handle it ensured
 */
function ensureRealLifeApprovalsSchema(dbOrDeps) {
  const db = _resolveDb(dbOrDeps);
  if (!db || typeof db.exec !== 'function') throw new TypeError('ensureRealLifeApprovalsSchema: a database handle is required');
  if (_ensured.has(db)) return db;
  db.exec(REAL_LIFE_APPROVALS_DDL);
  _ensured.add(db);
  return db;
}

module.exports = {
  ensureRealLifeApprovalsSchema,
  REAL_LIFE_APPROVALS_DDL,
};
