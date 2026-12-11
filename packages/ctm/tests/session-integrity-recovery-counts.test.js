'use strict';
// Recovery must count what it actually changed.
//
// The legacy `missing_file` recovery branch zeroes agent_sessions.file_size with a scoped
// UPDATE. Historically `result.fixed++` ran unconditionally, so a scan whose UPDATE matched
// 0 rows still reported "fixed". On a real hub that hid the second writer: recovery reported
// a nonzero fixed count, then jsonl-reconciliation restored the same values shortly after. These tests
// pin the honest count: fixed only when info.changes > 0, skipped (with a `No-op for …`
// action) otherwise.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { recoverMismatches } = require('../session-integrity');

function makeDb(tmpDir) {
  const db = new Database(path.join(tmpDir, 'recovery-counts.db'));
  db.exec(`
    CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY,
      ctm_session_id TEXT,
      file_size INTEGER DEFAULT 0,
      modified_at TEXT DEFAULT '',
      jsonl_path TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);
  return db;
}

// A legacy missing_file issue: agent_session_id == ctm_session_id (no distinct expected file),
// so recovery takes the "clear file_size" branch rather than the orphan-delete branch.
function legacyMissingFileIssue(sessionId) {
  return {
    type: 'missing_file',
    severity: 'warning',
    sessionId,
    suggestion: 'file missing',
    details: { expected_file_id: sessionId },
  };
}

// A random hex id keeps the memda live-transcript probe from matching a real transcript on disk.
function freshId(tag) {
  return `${tag}-${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`;
}

test('missing_file recovery on a non-matching row counts skipped, not fixed', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-recovery-counts-'));
  const db = makeDb(tmpDir);
  try {
    const sid = freshId('nomatch');
    const result = recoverMismatches(db, [legacyMissingFileIssue(sid)], () => [], {});

    assert.equal(result.fixed, 0, 'no row matched, so nothing was fixed');
    assert.equal(result.skipped, 1, 'the no-op is counted as skipped');
    assert.ok(
      result.actions.some(a => a.startsWith('No-op for')),
      `expected a No-op action, got: ${JSON.stringify(result.actions)}`
    );
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('missing_file recovery on a matching row clears file_size and counts fixed', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-recovery-counts-'));
  const db = makeDb(tmpDir);
  try {
    const sid = freshId('match');
    db.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, file_size, modified_at) VALUES (?, ?, ?, ?)')
      .run(sid, sid, 3644, '2026-01-01T00:00:00.000Z');

    const result = recoverMismatches(db, [legacyMissingFileIssue(sid)], () => [], {});

    assert.equal(result.fixed, 1, 'a matched UPDATE is one fix');
    assert.equal(result.skipped, 0, 'nothing was skipped');
    const row = db.prepare('SELECT file_size FROM agent_sessions WHERE agent_session_id = ?').get(sid);
    assert.equal(row.file_size, 0, 'file_size was cleared');
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
