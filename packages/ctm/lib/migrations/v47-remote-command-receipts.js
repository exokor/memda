'use strict';

const REMOTE_COMMAND_RECEIPTS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS ctm_remote_command_receipts (
    receipt_id TEXT PRIMARY KEY,
    namespace_hash TEXT NOT NULL,
    command_id TEXT NOT NULL,
    instance_id TEXT NOT NULL,
    action TEXT NOT NULL,
    session_id TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    claim_nonce TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('reserved', 'completed', 'unknown')),
    result_json TEXT,
    reason TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (namespace_hash, command_id)
  );
`;

function migrateToV47({ getDb, setSchemaVersion, log = console } = {}) {
  if (typeof getDb !== 'function' || typeof setSchemaVersion !== 'function') {
    throw new TypeError('migration dependencies are required');
  }
  const db = getDb();
  if (!db || typeof db.exec !== 'function' || typeof db.transaction !== 'function') {
    throw new TypeError('migration database handle is required');
  }
  db.transaction(() => {
    db.exec(REMOTE_COMMAND_RECEIPTS_SCHEMA);
    setSchemaVersion(47);
  }).immediate();
  log.log('[db] Schema migrated to v47 (remote command receipts)');
}

module.exports = { migrateToV47 };
