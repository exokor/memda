'use strict';

// Migration 57 heals databases
// whose conversation_context_snapshots.messages_json was physically dropped by
// migration 52's now-retired fresh-only branch. Every DB created while that
// branch was live (i.e. essentially every real fresh install before this change)
// is in this class — such a DB has no messages_json column
// (`SELECT count(*) FROM pragma_table_info('conversation_context_snapshots')
// WHERE name='messages_json'` returns 0).
//
// _appendRunAttempt's INSERT names messages_json unconditionally (with a
// literal '[]' placeholder — never real content, storage minimization is
// unaffected). Without migration 57, opening one of these DBs and writing a
// run attempt with context_messages set throws "no such column: messages_json".
//
// Never touches ~/.memda/data or ports 3456/3457.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

let brain;
let dataDirForBackups;

test.before(() => {
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  dataDirForBackups = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mig57-datadir-'));
  process.env.MEMDA_DATA_DIR = dataDirForBackups;
  brain = require('../brain.js');
});

test.after(() => {
  delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  delete process.env.MEMDA_DATA_DIR;
  try { fs.rmSync(dataDirForBackups, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
});

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function scrubbedFixtureDbPath() {
  const dir = tmpDir('memda-mig57-fixture-');
  const dbPath = path.join(dir, 'brain.db');
  // Build a normal fresh DB first (gets messages_json from baseline), then
  // simulate a real pre-consolidation install: drop the column migration 52's retired
  // fresh-branch used to drop, and rewind user_version to 56 (as if this DB
  // had never run migration 57 — the shape this fix targets).
  brain.initDb(dbPath);
  brain.closeDb(true);
  const raw = new Database(dbPath);
  try {
    raw.prepare('ALTER TABLE conversation_context_snapshots DROP COLUMN messages_json').run();
    raw.pragma('user_version = 56');
  } finally {
    raw.close();
  }
  return { dir, dbPath };
}

test('migration 57 restores messages_json (with the \'[]\' default) on a DB scrubbed by the retired migration-52 fresh-branch', () => {
  const { dir, dbPath } = scrubbedFixtureDbPath();
  try {
    const before = new Database(dbPath, { readonly: true });
    const hasColumnBefore = before.prepare("PRAGMA table_info(conversation_context_snapshots)").all()
      .some((r) => r.name === 'messages_json');
    before.close();
    assert.equal(hasColumnBefore, false, 'fixture sanity check: column must be genuinely absent before reopen');

    brain.initDb(dbPath); // triggers ensureSchema's forward pass -> migration 57

    const cols = brain.getDb().prepare("PRAGMA table_info(conversation_context_snapshots)").all();
    const messagesJsonCol = cols.find((c) => c.name === 'messages_json');
    assert.ok(messagesJsonCol, 'messages_json must be restored by migration 57');
    assert.equal(messagesJsonCol.notnull, 1, 'restored column must be NOT NULL');
    assert.equal(messagesJsonCol.dflt_value, "'[]'", "restored column's default must be '[]'");
    assert.equal(
      brain.getDb().pragma('user_version', { simple: true }),
      brain.SCHEMA_VERSION,
      'ordinary boot must advance user_version to SCHEMA_VERSION (57)'
    );

    // (ii) the run-attempt write path succeeds end-to-end (this is exactly the
    // code path that used to throw "no such column: messages_json" on a DB in
    // this shape).
    const session = brain.createConversationSession({ id: 'mig57-session' });
    const turn = brain.appendConversationTurn({ session_id: session.id, prompt: 'does this write succeed' });
    const attempt = brain.appendRunAttempt({
      session_id: session.id,
      turn_id: turn.id,
      status: 'completed',
      response: 'yes',
      context_messages: [{ role: 'user', content: 'does this write succeed' }],
    });
    assert.ok(attempt.context_snapshot_id, 'appendRunAttempt must have created a context snapshot');
    const snapshotRow = brain.getDb()
      .prepare('SELECT messages_json FROM conversation_context_snapshots WHERE id = ?')
      .get(attempt.context_snapshot_id);
    assert.equal(snapshotRow.messages_json, '[]', 'messages_json is always the placeholder, never real content');
  } finally {
    try { brain.closeDb(true); } catch { /* expected: best-effort teardown */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Also directly exercises the exact INSERT shape from _appendRunAttempt against
// a raw handle, independent of the app-layer function, for a tighter regression
// signal if that INSERT's column list ever drifts.
test('a prepared INSERT naming messages_json unconditionally succeeds after migration 57 heals a scrubbed DB', () => {
  const { dir, dbPath } = scrubbedFixtureDbPath();
  try {
    brain.initDb(dbPath); // heals via migration 57
    const d = brain.getDb();
    const session = brain.createConversationSession({ id: 'mig57-raw-session' });
    const turn = brain.appendConversationTurn({ session_id: session.id, prompt: 'raw insert probe' });
    assert.doesNotThrow(() => {
      d.prepare(`INSERT INTO conversation_context_snapshots
        (id, session_id, turn_id, attempt_id, messages_json, token_count, context_window, context_generation)
        VALUES ('mig57-raw-snap', ?, ?, 'mig57-raw-attempt', '[]', NULL, NULL, 1)`
      ).run(session.id, turn.id);
    });
  } finally {
    try { brain.closeDb(true); } catch { /* expected: best-effort teardown */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
