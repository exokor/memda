'use strict';

// review_repos accessors: moved out of db.js — both db.js and its
// frozen _runMigrationsInner function are at their file-size ceiling, so new db.js-owned
// surface (the v28 migration's table + these four accessors) lives in its own files instead.
// `createReviewReposStore(getDomainDb)` takes db.js's own `getDomainDb` (or the db-owner-client
// passthrough server.js already uses) so these run against the same 'telemetry' domain handle
// review_comments/code_reviews use — same idiom, just relocated.

function createReviewReposStore(getDomainDb) {
  if (typeof getDomainDb !== 'function') throw new TypeError('createReviewReposStore requires getDomainDb');

  function listReviewRepos() {
    return getDomainDb('telemetry').prepare('SELECT * FROM review_repos ORDER BY last_session_at DESC').all();
  }

  function upsertReviewRepo(row) {
    const params = {
      path: row.path,
      kind: row.kind,
      repo_root: row.repo_root,
      git_dir: row.git_dir,
      source: row.source,
      admitted: row.admitted ? 1 : 0,
      reject_reason: row.reject_reason || '',
      first_seen: row.first_seen || new Date().toISOString(),
      last_seen: row.last_seen || new Date().toISOString(),
      last_session_at: row.last_session_at || '',
      status_key: row.status_key || '',
      status_json: row.status_json || '{}',
      status_at: Number(row.status_at) || 0,
    };
    getDomainDb('telemetry').prepare(`
      INSERT INTO review_repos (path, kind, repo_root, git_dir, source, admitted, reject_reason, first_seen, last_seen, last_session_at, status_key, status_json, status_at)
      VALUES (@path, @kind, @repo_root, @git_dir, @source, @admitted, @reject_reason, @first_seen, @last_seen, @last_session_at, @status_key, @status_json, @status_at)
      ON CONFLICT(path) DO UPDATE SET
        kind = excluded.kind, repo_root = excluded.repo_root, git_dir = excluded.git_dir,
        source = excluded.source, admitted = excluded.admitted, reject_reason = excluded.reject_reason,
        last_seen = excluded.last_seen, last_session_at = excluded.last_session_at,
        status_key = excluded.status_key, status_json = excluded.status_json, status_at = excluded.status_at
    `).run(params);
  }

  function deleteReviewRepo(reviewRepoPath) {
    getDomainDb('telemetry').prepare('DELETE FROM review_repos WHERE path = ?').run(reviewRepoPath);
  }

  function updateReviewRepoStatus(reviewRepoPath, { status_key, status_json, status_at }) {
    getDomainDb('telemetry').prepare('UPDATE review_repos SET status_key = ?, status_json = ?, status_at = ? WHERE path = ?')
      .run(status_key || '', status_json || '{}', Number(status_at) || 0, reviewRepoPath);
  }

  return { listReviewRepos, upsertReviewRepo, deleteReviewRepo, updateReviewRepoStatus };
}

module.exports = { createReviewReposStore };
