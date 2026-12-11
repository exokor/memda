'use strict';

// v35: preserve the safe worker launch recipe and observed provider runtime after the
// in-memory process session is hidden. The worker identity table is a boot ensure, so it
// may not exist yet on a fresh database; _ensureWorkerSessionsTable adds these columns
// after the ladder in that case. Existing tables are upgraded here.
function migrateToV35({ getDb, setSchemaVersion } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  if (typeof setSchemaVersion !== 'function') throw new TypeError('setSchemaVersion is required');
  const db = getDb();
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='worker_sessions'").get();
  if (table) {
    const columns = new Set(db.prepare('PRAGMA table_info(worker_sessions)').all().map((column) => column.name));
    if (!columns.has('launch_json')) db.exec("ALTER TABLE worker_sessions ADD COLUMN launch_json TEXT NOT NULL DEFAULT ''");
    if (!columns.has('runtime_json')) db.exec("ALTER TABLE worker_sessions ADD COLUMN runtime_json TEXT NOT NULL DEFAULT ''");
    if (!columns.has('generation')) db.exec('ALTER TABLE worker_sessions ADD COLUMN generation INTEGER NOT NULL DEFAULT 1');
    if (columns.has('route_alias') && columns.has('terminal_at')) db.exec('CREATE INDEX IF NOT EXISTS worker_sessions_route_terminal ON worker_sessions(route_alias, terminal_at DESC)');
  }
  setSchemaVersion(35);
  console.log('[db] Schema migrated to v35 (delegated worker launch/runtime metadata)');
}

module.exports = { migrateToV35 };
