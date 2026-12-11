'use strict';

// `agent_sessions.origin_instance_id` is write-once at insert time, so rows
// written before the column existed carry a blank origin forever — and a resume-blocked card then
// cannot tell "created here, file deleted" from "created on the other machine". This is one UPDATE
// against the single identity row this database has (CTM is one-instance-per-database: instance_identity
// holds the id of the machine the file belongs to), and it is deliberately conservative:
//   * no instance_identity row (or no agent_sessions.origin_instance_id column yet) -> change nothing;
//   * already-stamped rows are never touched, so a re-run touches 0 rows and no origin is ever rewritten;
//   * clone/lineage nuance is left alone: this only fills a BLANK, which is strictly "unknown" today.
const IDENTITY_SQL = 'SELECT instance_id FROM instance_identity ORDER BY created_at LIMIT 1';
const BACKFILL_SQL = "UPDATE agent_sessions SET origin_instance_id = ? WHERE COALESCE(origin_instance_id, '') = ''";

function _tableHasColumn(db, table, column) {
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
  } catch {
    return false; // expected: no such table on an old/partial database -> nothing to backfill
  }
}

// The identity table is CORE like agent_sessions, but the ladder may hand us a caller whose handle
// covers only one of them: `getIdentityDb` is optional and defaults to the agent_sessions handle.
function _firstInstanceId(db) {
  try {
    const row = db.prepare(IDENTITY_SQL).get();
    return String(row?.instance_id || '').trim();
  } catch {
    return ''; // expected: pre-identity database -> no origin to stamp
  }
}

function migrateToV55({ getDb, getIdentityDb, setSchemaVersion, log = console } = {}) {
  if (typeof getDb !== 'function' || typeof setSchemaVersion !== 'function') throw new TypeError('migration dependencies are required');
  const db = getDb();
  const identityDb = typeof getIdentityDb === 'function' ? getIdentityDb() : db;
  let touched = 0;
  if (_tableHasColumn(db, 'agent_sessions', 'origin_instance_id')) {
    const instanceId = _firstInstanceId(identityDb);
    if (instanceId) touched = db.prepare(BACKFILL_SQL).run(instanceId).changes || 0;
  }
  setSchemaVersion(55);
  log.log(`[db] Schema migrated to v55 (agent-session origin backfill): ${touched} row(s) stamped`);
}

module.exports = { migrateToV55 };
