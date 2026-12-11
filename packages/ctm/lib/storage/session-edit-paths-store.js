'use strict';

// The
// session_edit_paths writer. Lives in lib/storage/ (an approved owner-execution zone) because the
// INSERT runs ONLY inside the DB-owner worker: db.js binds `record` as the DB_OWNER_MUTATION_ACTIONS
// entry `recordSessionEditPath`, so the serving process (lib/api/ingress.js, the Claude PostToolUse
// hook) calls `dbModule.recordSessionEditPath(...)` and never holds a write handle itself.
// The table is ensure-only (lib/migrations/v62-session-edit-paths.js, no ladder step), created the
// first time a row is recorded on a given handle.
const { ensureSessionEditPathsSchema } = require('../migrations/v62-session-edit-paths');
const { relPathFor } = require('../session-edit-paths');

function createSessionEditPathsStore({ getCoreDb, flushWal = () => {} }) {
  if (typeof getCoreDb !== 'function') throw new TypeError('getCoreDb is required');
  // Once per handle object, not once per row: a hook fires on every edit, and a DDL exec per call
  // would be a needless write-lock acquisition. A re-opened / re-routed handle is ensured again.
  const ensured = new WeakSet();
  function ensureOnce(db) {
    if (ensured.has(db)) return;
    ensureSessionEditPathsSchema({ getDb: () => db });
    ensured.add(db);
  }
  /**
   * Record one lead edit path. INSERT OR IGNORE: a replayed PostToolUse (same session, ts, path)
   * is a no-op. `rel_path` is relative to cwd; outside cwd / no cwd stores the absolute path.
   * @returns {number} rows written (0 or 1)
   */
  function record({ ctmSessionId, promptId = '', ts, filePath, cwd } = {}) {
    const id = String(ctmSessionId || '').trim();
    if (!id || !filePath) return 0;
    const db = getCoreDb();
    if (!db || typeof db.prepare !== 'function') return 0;
    ensureOnce(db);
    const at = Number.isFinite(Number(ts)) ? Math.trunc(Number(ts)) : Date.now();
    const changes = db.prepare('INSERT OR IGNORE INTO session_edit_paths (ctm_session_id, prompt_id, ts, rel_path) VALUES (?, ?, ?, ?)')
      .run(id, String(promptId == null ? '' : promptId), at, relPathFor(filePath, cwd)).changes || 0;
    if (changes) flushWal();
    return changes;
  }
  return { record };
}

module.exports = { createSessionEditPathsStore };
