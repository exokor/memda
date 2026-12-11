'use strict';

// Usage-ledger v9 migration integration test. The v8 -> v9 step widens
// `usage_files.provider` to admit the dsh provider. SQLite
// cannot ALTER a CHECK, so lib/usage-ledger/schema.js REBUILDS the table, and this file is the
// proof that a REAL v8 file survives that rebuild:
//
//   1. a v8 usage.db with claude AND codex rows (seeded by the current writer, then DEVOLVED to
//      the v8 shape exactly the way tests/usage-ledger-read.test.js devolves a v3 file -- the
//      v1 DDL is frozen, so the only difference between v8 and v9 is the provider CHECK);
//   2. that file migrates on open: user_version 8 -> 9;
//   3. every row and every column survives, and `usage_calls.source_file_id` still points at the
//      same usage_files row (the copy is by position and `file_id` is an INTEGER PRIMARY KEY);
//   4. 'dsh' is accepted and 'bogus' is still refused by SQLite itself;
//   5. a second open writes nothing (idempotence is decided by the SCHEMA, never the counter).
//
// Synthetic data only: no real session ids, transcript content, emails or paths.
// Everything lives under os.tmpdir() and is closed/removed in after().

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { openUsageLedger } = require('../lib/usage-ledger/store');
const { USAGE_LEDGER_SCHEMA_VERSION } = require('../lib/usage-ledger/schema');

const TMP_DIRS = [];
const STORES = [];
const RAW_DBS = [];

function makeDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_DIRS.push(dir);
  return dir;
}

function openStore(dbPath) {
  const store = openUsageLedger(dbPath);
  STORES.push(store);
  return store;
}

// A raw (non-store) handle, for building the legacy fixture and for the CHECK REFUSAL case that
// must come from SQLite, not from a JavaScript guard above it.
function openRaw(dbPath) {
  const db = new Database(dbPath);
  RAW_DBS.push(db);
  return db;
}

after(() => {
  for (const store of STORES) {
    try {
      store.close();
    } catch {
      /* expected: a test may already have closed it to prove re-open behaviour */
    }
  }
  for (const db of RAW_DBS) {
    try {
      db.close();
    } catch {
      /* expected: a test may already have closed it */
    }
  }
  for (const dir of TMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function callRow(over = {}) {
  return {
    call_key: 'k', provider: 'claude', session_id: 'sid', agent_id: '', prompt_id: null,
    ts: 1000, model: 'claude-opus-4-6', input: 10, output: 5, cache_read: 0,
    cache_write_5m: 0, cache_write_1h: 0, reasoning: 0, output_final: 1, basis: 'record',
    request_id: null, line_offset: 0, ...over,
  };
}

function checkpoint(parserVersion, over = {}) {
  return {
    head_sha256: 'head', read_offset: 100, size_seen: 100, mtime_ms: 1234,
    parser_version: parserVersion, state_json: null, skipped_lines_delta: 0, status: 'current', error: null,
    ...over,
  };
}

const CLAUDE_FILE = { source_path: '/data/projects/p/11111111-2222-3333-4444-555555555555.jsonl', provider: 'claude', session_id: 'sid-claude', agent_id: '' };
const CODEX_FILE = { source_path: '/data/codex/sessions/rollout-2026-10-30-x.jsonl', provider: 'codex', session_id: 'sid-codex', agent_id: '' };

// The whole row, as SQLite stored it (file_id included, so a copy that shifted an id is caught).
const FILE_DUMP = `SELECT file_id, source_path, provider, session_id, agent_id, head_sha256, read_offset,
                          size_seen, mtime_ms, parser_version, state_json, skipped_lines, status, error
                     FROM usage_files ORDER BY file_id`;

const CALL_DUMP = `SELECT call_key, provider, session_id, agent_id, ts, model, input, output,
                          source_file_id, line_offset, request_id
                     FROM usage_calls ORDER BY call_key`;

const fileSql = (db) => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'usage_files'").get().sql;

// A REAL v8 usage.db: seed with the CURRENT writer (the only supported way to write this schema),
// then devolve the provider CHECK back to its v1 text and stamp user_version = 8. The rebuild below
// is the inverse of schema.js's v9 step -- only the CHECK differs, so the fixture is a genuine v8
// file rather than a hand-written DDL transcription that could drift from v1.
function devolveToV8(dbPath) {
  const raw = openRaw(dbPath);
  const v9 = fileSql(raw);
  const v8 = v9.split("'claude','codex','dsh'").join("'claude','codex'");
  assert.notEqual(v8, v9, 'the live schema must admit dsh for this devolution to mean anything');
  // Capture the explicit indexes BEFORE the rename: ALTER TABLE RENAME rewrites the index's own
  // text to the staging name, and DROP TABLE takes the index with it (schema.js does the same).
  const indexes = raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'usage_files' AND sql IS NOT NULL").all();
  const staging = 'usage_files__v8';
  raw.exec(`ALTER TABLE usage_files RENAME TO ${staging}`);
  raw.exec(v8);
  raw.exec(`INSERT INTO usage_files SELECT * FROM ${staging}`);
  raw.exec(`DROP TABLE ${staging}`);
  for (const index of indexes) raw.exec(index.sql);
  raw.pragma('user_version = 8');
  assert.equal(raw.pragma('user_version', { simple: true }), 8);
  assert.ok(!fileSql(raw).includes("'dsh'"), 'the fixture predates the dsh provider');
  return raw;
}

// ---------------------------------------------------------------------------
// the v8 -> v9 migration
// ---------------------------------------------------------------------------

test('a v8 usage.db with claude + codex rows migrates to v9 with every row intact', () => {
  const dir = makeDir('usage-ledger-v9-migrate-');
  const dbPath = path.join(dir, 'usage.db');

  // --- 1. a genuine v8 file, with facts from BOTH pre-existing providers ---------------
  const seedStore = openStore(dbPath);
  seedStore.upsertBatch({
    file: CLAUDE_FILE,
    calls: [
      callRow({ call_key: 'claude:sid-claude::msg_1', session_id: 'sid-claude', input: 100, output: 40, request_id: 'req-1' }),
      callRow({ call_key: 'claude:sid-claude::msg_2', session_id: 'sid-claude', input: 7, output: 3 }),
    ],
    checkpoint: checkpoint(8),
  });
  seedStore.upsertBatch({
    file: CODEX_FILE,
    calls: [callRow({ call_key: 'codex:sid-codex:0', provider: 'codex', session_id: 'sid-codex', model: 'gpt-5-codex', input: 20, output: 9 })],
    checkpoint: checkpoint(8),
  });
  seedStore.close();
  const raw = devolveToV8(dbPath);
  const filesBefore = raw.prepare(FILE_DUMP).all();
  const callsBefore = raw.prepare(CALL_DUMP).all();
  assert.equal(filesBefore.length, 2);
  assert.equal(callsBefore.length, 3);
  raw.close();

  // --- 2. open through the writer: the ladder runs v9 -------------------------------
  const store = openStore(dbPath);
  const db = store.db;
  assert.equal(USAGE_LEDGER_SCHEMA_VERSION, 9);
  assert.equal(db.pragma('user_version', { simple: true }), 9, 'the migration ran and stamped v9');
  const migratedSql = fileSql(db);
  assert.ok(migratedSql.includes("'claude','codex','dsh')"), 'the provider CHECK admits dsh');
  assert.ok(!migratedSql.includes('bogus'), 'and nothing else was widened in');
  // The rebuild is a rename + recreate: no staging table may survive it.
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE '%__v9%'").get().n, 0);
  // The v1 index (and anything else the table carried) came back with it.
  const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'usage_files'").all().map((row) => row.name);
  assert.ok(indexes.includes('usage_files_session'), `usage_files_session was recreated (${indexes.join(', ')})`);

  // --- 3. every row survived, column for column, with its id -------------------------
  assert.deepEqual(db.prepare(FILE_DUMP).all(), filesBefore, 'usage_files rows are byte-for-byte the same');
  assert.deepEqual(db.prepare(CALL_DUMP).all(), callsBefore, 'the calls still point at the same file_id');
  const claudeFile = db.prepare('SELECT * FROM usage_files WHERE source_path = ?').get(CLAUDE_FILE.source_path);
  assert.equal(claudeFile.provider, 'claude');
  assert.equal(claudeFile.read_offset, 100);
  assert.equal(claudeFile.status, 'current');
  assert.equal(
    db.prepare('SELECT count(*) AS n FROM usage_calls WHERE source_file_id = ?').get(claudeFile.file_id).n,
    2,
    'the foreign key by position kept both claude calls on their own file',
  );

  // --- 4. dsh is accepted (through the store) and bogus is refused (by SQLite) --------
  const dshPath = path.join(dir, 'dsh-usage', 'ctm-dsh-1.jsonl');
  const written = store.upsertBatch({
    file: { source_path: dshPath, provider: 'dsh', session_id: 'ctm-dsh-1', agent_id: '' },
    calls: [callRow({
      call_key: 'dsh:req-dsh-1', provider: 'dsh', session_id: 'ctm-dsh-1',
      model: 'deepseek-v4p1-flash', input: 111, output: 22, cache_read: 33, cache_write_5m: 44,
      request_id: 'req-dsh-1',
    })],
    checkpoint: checkpoint(8, { status: 'current' }),
  });
  assert.equal(written.callsWritten, 1);
  assert.equal(db.prepare('SELECT provider FROM usage_files WHERE source_path = ?').get(dshPath).provider, 'dsh');
  assert.equal(db.prepare('SELECT session_id FROM usage_calls WHERE call_key = ?').get('dsh:req-dsh-1').session_id, 'ctm-dsh-1');
  // The refusal must come from the CHECK constraint itself, not from a JavaScript guard: a raw
  // INSERT is the only way to prove the schema is what rejects it.
  assert.throws(
    () => db.prepare(`INSERT INTO usage_files (source_path, provider, session_id, agent_id, parser_version, updated_at)
                       VALUES ('/data/dsh-usage/bogus.jsonl', 'bogus', 'x', '', 8, 1)`).run(),
    /CHECK/i,
    'a provider outside the three named ones is still refused',
  );
  assert.throws(
    () => db.prepare(`INSERT INTO usage_files (source_path, provider, session_id, agent_id, parser_version, updated_at)
                       VALUES ('/data/dsh-usage/missing.jsonl', NULL, 'x', '', 8, 1)`).run(),
    /NOT NULL|CHECK/i,
    'the column stays NOT NULL across the rebuild',
  );

  // --- 5. a second open writes nothing ---------------------------------------------
  const afterMigration = {
    version: db.pragma('user_version', { simple: true }),
    sql: fileSql(db),
    files: db.prepare(FILE_DUMP).all(),
    calls: db.prepare(CALL_DUMP).all(),
    revision: db.prepare("SELECT value FROM usage_ledger_meta WHERE key = 'revision'").get()?.value ?? null,
  };
  store.close();
  const reopened = openStore(dbPath);
  const second = reopened.db;
  assert.equal(second.pragma('user_version', { simple: true }), 9);
  assert.equal(fileSql(second), afterMigration.sql, 'the table DDL is untouched by a re-run');
  assert.deepEqual(second.prepare(FILE_DUMP).all(), afterMigration.files, 'no row was rewritten');
  assert.deepEqual(second.prepare(CALL_DUMP).all(), afterMigration.calls, 'no call was rewritten');
  assert.equal(second.prepare("SELECT value FROM usage_ledger_meta WHERE key = 'revision'").get()?.value ?? null, afterMigration.revision);
  assert.equal(second.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE '%__v9%' OR name LIKE '%__v8%'").get().n, 0, 'no staging table is left behind');
  // The dsh row the FIRST open wrote is still exactly the row the second open reads (its file_id
  // proves the rebuild did not renumber rows).
  assert.equal(second.prepare('SELECT file_id FROM usage_files WHERE source_path = ?').get(dshPath).file_id, written.fileId);
});
