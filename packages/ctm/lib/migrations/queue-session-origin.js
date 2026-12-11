'use strict';

const TABLE = 'session_queue_origin';
const COLUMNS = Object.freeze(['ctm_session_id', 'root_ctm_session_id', 'parent_ctm_session_id',
  'birth_generation', 'owner_instance_id', 'source_kind', 'evidence_sha256', 'created_at']);

function ensureQueueOriginSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS session_queue_origin (
    ctm_session_id TEXT PRIMARY KEY REFERENCES ctm_sessions(id) ON DELETE CASCADE,
    root_ctm_session_id TEXT NOT NULL,
    parent_ctm_session_id TEXT NOT NULL DEFAULT '',
    birth_generation INTEGER NOT NULL CHECK(birth_generation >= 0),
    owner_instance_id TEXT NOT NULL,
    source_kind TEXT NOT NULL CHECK(source_kind IN ('automatic', 'delegated', 'retained')),
    evidence_sha256 TEXT NOT NULL,
    created_at TEXT NOT NULL
  ); CREATE INDEX IF NOT EXISTS session_queue_origin_root ON session_queue_origin(root_ctm_session_id)`);
  const columns = db.prepare('PRAGMA table_info(session_queue_origin)').all();
  const fk = db.prepare('PRAGMA foreign_key_list(session_queue_origin)').all();
  const ddl = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(TABLE)?.sql || '';
  const compact = ddl.replace(/\s+/g, '').toLowerCase();
  if (columns.length !== COLUMNS.length || columns.some((row, i) => row.name !== COLUMNS[i])
      || columns[0].pk !== 1
      || columns.some((row, i) => row.type !== (i === 3 ? 'INTEGER' : 'TEXT') || row.notnull !== (i ? 1 : 0))
      || fk.length !== 1 || fk[0].table !== 'ctm_sessions' || fk[0].from !== 'ctm_session_id'
      || fk[0].to !== 'id' || fk[0].on_delete !== 'CASCADE'
      || !compact.includes('check(birth_generation>=0)')
      || !compact.includes("check(source_kindin('automatic','delegated','retained'))")) {
    throw Object.assign(new Error('Queue origin schema does not match its contract.'), {
      code: 'queue_origin_schema_invalid',
    });
  }
  return true;
}

function migrateQueueSessionOrigin({ getDb, setSchemaVersion, nextVersion }) {
  if (!Number.isSafeInteger(nextVersion) || nextVersion < 1) throw new TypeError('nextVersion is required');
  ensureQueueOriginSchema(getDb());
  setSchemaVersion(nextVersion);
}

module.exports = { TABLE, COLUMNS, ensureQueueOriginSchema, migrateQueueSessionOrigin };
