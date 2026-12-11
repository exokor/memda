'use strict';

// v28 — review_repos: a
// persisted admission snapshot for the CTM Review Hub project list, replacing the old
// server.js transcript-walk cache. Moved here from db.js's create-only DDL lane because db.js and its frozen _runMigrationsInner are both at their file-size ceiling —
// new tables belong in the versioned ladder, not a create-only guard inside that function.
// Idempotent: CREATE TABLE/INDEX IF NOT EXISTS, safe to re-run. Never ALTERed afterward — a
// schema change here would need a new migration + a fresh table per the global
// constraints (no ALTER TABLE on review_repos).

function ensureReviewReposSchema(db) {
  if (!db || typeof db.exec !== 'function') throw new TypeError('sqlite db is required');
  db.exec(`
    CREATE TABLE IF NOT EXISTS review_repos (
      path TEXT PRIMARY KEY, kind TEXT NOT NULL, repo_root TEXT NOT NULL, git_dir TEXT NOT NULL,
      source TEXT NOT NULL, admitted INTEGER NOT NULL DEFAULT 1, reject_reason TEXT NOT NULL DEFAULT '',
      first_seen TEXT NOT NULL DEFAULT (datetime('now')), last_seen TEXT NOT NULL DEFAULT (datetime('now')),
      last_session_at TEXT NOT NULL DEFAULT '', status_key TEXT NOT NULL DEFAULT '',
      status_json TEXT NOT NULL DEFAULT '{}', status_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_review_repos_root ON review_repos(repo_root, admitted);
  `);
}

function migrateToV28({ getDb, setSchemaVersion, log = console } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  if (typeof setSchemaVersion !== 'function') throw new TypeError('setSchemaVersion is required');
  ensureReviewReposSchema(getDb());
  setSchemaVersion(28);
  log.log('[db] Schema migrated to v28 (review_repos registry table)');
}

module.exports = { ensureReviewReposSchema, migrateToV28 };
