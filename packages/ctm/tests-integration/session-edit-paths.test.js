'use strict';
// @test-inputs: ../lib/session-edit-paths.js ../lib/migrations/v62-session-edit-paths.js ../lib/delete-ctm-session-saga.js

// The lead's edit-path store. Three obligations:
//   * the writer is idempotent, ensure-on-write and repo-relative (relative to the session cwd,
//     absolute only when the path cannot be named relative to it — the honest value);
//   * the reader is a half-open window (sinceTs, untilTs] so a caller passes terminal_at directly;
//   * retention rides the SAME core sweep every other session-scoped core row uses
//     (lib/delete-ctm-session-saga.js CORE_CLEANUP_TABLES), so deleting the CTM session removes
//     these rows too.
//
// A real (isolated temp) sqlite handle, never the live db: the saga's steps are `db.transaction()`
// closures, so a stub cannot stand in for them.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { listEditPathsAfter, relPathFor } = require('../lib/session-edit-paths');
const { createSessionEditPathsStore } = require('../lib/storage/session-edit-paths-store');
// The owner-side writer, driven here on the test's own handle (production reaches it only through
// db.js's DB_OWNER_MUTATION_ACTIONS.recordSessionEditPath).
const recordEditPath = (db, input) => createSessionEditPathsStore({ getCoreDb: () => db }).record(input);
const { ensureSessionEditPathsSchema } = require('../lib/migrations/v62-session-edit-paths');
const { deleteCoreDomainRows, runDeleteCtmSessionSaga, CORE_CLEANUP_TABLES } = require('../lib/delete-ctm-session-saga');

// One isolated core-shaped file per test; closed and removed in the `finally`.
function withCoreDb(fn, { withSessionTable = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-edit-paths-'));
  let db = null;
  try {
    db = new Database(path.join(dir, 'core.db'));
    if (withSessionTable) db.exec("CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, title TEXT DEFAULT '')");
    return fn(db);
  } finally {
    try { if (db) db.close(); } catch { /* expected: a fixture handle is closed exactly once */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function rowsOf(db) {
  return db.prepare('SELECT ctm_session_id, prompt_id, ts, rel_path FROM session_edit_paths ORDER BY ts, rel_path').all();
}

test('recordEditPath is ensure-on-write, deduped and repo-relative', () => {
  withCoreDb((db) => {
    // No ensureSessionEditPathsSchema call: the writer must create its own table. The hook hands
    // the writer the tool call's ABSOLUTE file_path, so that is what these calls carry.
    recordEditPath(db, { ctmSessionId: 'lead-1', promptId: 'p1', ts: 100, filePath: '/repo/lib/a.js', cwd: '/repo' });
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='session_edit_paths'").get().n, 1);
    // Same (session, ts, path) twice = one row (INSERT OR IGNORE on the primary key).
    recordEditPath(db, { ctmSessionId: 'lead-1', promptId: 'p1', ts: 100, filePath: '/repo/lib/a.js', cwd: '/repo' });
    recordEditPath(db, { ctmSessionId: 'lead-1', promptId: 'p2', ts: 101, filePath: '/repo/lib/b.js', cwd: '/repo' });
    // Different session, same ts+path: a distinct row.
    recordEditPath(db, { ctmSessionId: 'lead-2', promptId: 'p1', ts: 100, filePath: '/repo/lib/a.js', cwd: '/repo' });
    assert.deepEqual(rowsOf(db), [
      { ctm_session_id: 'lead-1', prompt_id: 'p1', ts: 100, rel_path: 'lib/a.js' },
      { ctm_session_id: 'lead-2', prompt_id: 'p1', ts: 100, rel_path: 'lib/a.js' },
      { ctm_session_id: 'lead-1', prompt_id: 'p2', ts: 101, rel_path: 'lib/b.js' },
    ]);
  });
});

test('recordEditPath refuses a call with no session id or no path', () => {
  withCoreDb((db) => {
    assert.equal(recordEditPath(db, { ts: 1, filePath: 'lib/a.js' }), 0);
    assert.equal(recordEditPath(db, { ctmSessionId: 'lead-1', ts: 1 }), 0);
    assert.equal(recordEditPath(null, { ctmSessionId: 'lead-1', ts: 1, filePath: 'lib/a.js' }), 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='session_edit_paths'").get().n, 0,
      'a refused call never even creates the table');
  });
});

test('relPathFor names a path relative to cwd, and falls back to the absolute path outside it', () => {
  assert.equal(relPathFor('/repo/lib/a.js', '/repo'), 'lib/a.js');
  assert.equal(relPathFor('/repo/lib/a.js', '/repo/'), 'lib/a.js', 'a trailing separator on cwd is normalized away');
  assert.equal(relPathFor('/elsewhere/lib/a.js', '/repo'), '/elsewhere/lib/a.js');
  assert.equal(relPathFor('/repo/lib/a.js', ''), '/repo/lib/a.js');
  assert.equal(relPathFor('/repo', '/repo'), '/repo', 'cwd itself is not a nameable relative path');
});

test('listEditPathsAfter is a half-open window (sinceTs, untilTs] in ts order', () => {
  withCoreDb((db) => {
    for (const ts of [100, 200, 300]) {
      recordEditPath(db, { ctmSessionId: 'lead-1', promptId: `p${ts}`, ts, filePath: `/repo/lib/${ts}.js`, cwd: '/repo' });
    }
    // sinceTs is exclusive: terminal_at lands at 200, so only 300 is "edits after terminal".
    assert.deepEqual(listEditPathsAfter(db, { ctmSessionId: 'lead-1', sinceTs: 200 }), [
      { ts: 300, rel_path: 'lib/300.js', prompt_id: 'p300' },
    ]);
    // untilTs is inclusive.
    assert.deepEqual(listEditPathsAfter(db, { ctmSessionId: 'lead-1', sinceTs: 100, untilTs: 200 }), [
      { ts: 200, rel_path: 'lib/200.js', prompt_id: 'p200' },
    ]);
    // Two paths at the SAME ts come back path-ordered (the index is (ctm_session_id, ts)).
    recordEditPath(db, { ctmSessionId: 'lead-1', promptId: 'pz', ts: 400, filePath: '/repo/lib/z.js', cwd: '/repo' });
    recordEditPath(db, { ctmSessionId: 'lead-1', promptId: 'pa', ts: 400, filePath: '/repo/lib/a.js', cwd: '/repo' });
    assert.deepEqual(listEditPathsAfter(db, { ctmSessionId: 'lead-1', sinceTs: 300 }).map((r) => r.rel_path), ['lib/a.js', 'lib/z.js']);
    // Another session's rows are never returned.
    assert.deepEqual(listEditPathsAfter(db, { ctmSessionId: 'nobody', sinceTs: 0 }), []);
  });
});

test('the migration ensure is idempotent (a second call on the same file is a no-op)', () => {
  withCoreDb((db) => {
    ensureSessionEditPathsSchema({ getDb: () => db });
    ensureSessionEditPathsSchema({ getDb: () => db });
    recordEditPath(db, { ctmSessionId: 'lead-1', promptId: 'p1', ts: 100, filePath: '/repo/lib/a.js', cwd: '/repo' });
    assert.equal(rowsOf(db).length, 1);
    assert.throws(() => ensureSessionEditPathsSchema({}), /getDb is required/);
  });
});

test('retiring a CTM session sweeps its session_edit_paths rows (and only its own)', () => {
  withCoreDb((db) => {
    db.prepare('INSERT INTO ctm_sessions (id) VALUES (?)').run('lead-1');
    db.prepare('INSERT INTO ctm_sessions (id) VALUES (?)').run('lead-2');
    ensureSessionEditPathsSchema({ getDb: () => db });
    recordEditPath(db, { ctmSessionId: 'lead-1', promptId: 'p1', ts: 100, filePath: '/repo/lib/a.js', cwd: '/repo' });
    recordEditPath(db, { ctmSessionId: 'lead-1', promptId: 'p1', ts: 200, filePath: '/repo/lib/b.js', cwd: '/repo' });
    recordEditPath(db, { ctmSessionId: 'lead-2', promptId: 'p1', ts: 150, filePath: '/repo/lib/c.js', cwd: '/repo' });

    // The wiring itself: the saga's core list is what db.js's flag-off path consumes too, so a
    // table missing from it survives every delete path.
    assert.equal(CORE_CLEANUP_TABLES.some(([table]) => table === 'session_edit_paths'), true);

    deleteCoreDomainRows(db, 'lead-1', ['lead-1']);
    assert.deepEqual(rowsOf(db).map((r) => [r.ctm_session_id, r.rel_path]), [['lead-2', 'lib/c.js']]);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ctm_sessions WHERE id = ?').get('lead-1').n, 0);
  });
});

test('the full saga (core step) removes them too, through runDeleteCtmSessionSaga', () => {
  // Degenerate single-file fixture: the saga documents that all three handles may be the SAME
  // handle, and the firehose/telemetry steps are existence-guarded.
  withCoreDb((db) => {
    db.prepare('INSERT INTO ctm_sessions (id) VALUES (?)').run('lead-1');
    ensureSessionEditPathsSchema({ getDb: () => db });
    recordEditPath(db, { ctmSessionId: 'lead-1', promptId: 'p1', ts: 100, filePath: '/repo/lib/a.js', cwd: '/repo' });

    const jsonlPaths = runDeleteCtmSessionSaga({ core: db, firehose: db, telemetry: db, ctmSessionId: 'lead-1' });
    assert.deepEqual(jsonlPaths, []);
    assert.deepEqual(rowsOf(db), []);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ctm_sessions WHERE id = ?').get('lead-1').n, 0);
  });
});
