'use strict';

// Retained member observations. Ensure-only schema: no migration-ladder/version change.
const PEER_HOST_HISTORY_WINDOW_MS = 24 * 60 * 60 * 1000;
const PEER_HOST_HISTORY_MAX_SAMPLES = 1440;
const DDL = [
  `CREATE TABLE IF NOT EXISTS peer_host_samples (
    machine_id TEXT NOT NULL, at INTEGER NOT NULL, sample_json TEXT NOT NULL,
    PRIMARY KEY (machine_id, at))`,
  'CREATE INDEX IF NOT EXISTS idx_peer_host_samples_at ON peer_host_samples (at)',
  `CREATE TABLE IF NOT EXISTS peer_host_history (
    machine_id TEXT PRIMARY KEY, checked_at INTEGER NOT NULL)`,
];
const ensured = new WeakSet();

function ensurePeerHostHistorySchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb must be a function');
  const db = getDb();
  if (!db || typeof db.exec !== 'function') throw new TypeError('database handle needs exec()');
  if (ensured.has(db)) return db;
  for (const statement of DDL) db.exec(statement);
  ensured.add(db);
  return db;
}

module.exports = { ensurePeerHostHistorySchema, PEER_HOST_HISTORY_WINDOW_MS, PEER_HOST_HISTORY_MAX_SAMPLES };
