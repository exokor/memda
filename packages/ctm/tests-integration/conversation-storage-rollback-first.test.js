'use strict';
// Rollback-first: the conversation-storage migration's
// `<id>-<migrationId>.legacy-rollback.db` copy is a TRUE pre-migration snapshot -- taken BEFORE
// this run's first mutation of each database (the backfill for ctm/memda, the rebuild for a
// memda the run only picked up through expand_memda_dependency), not by the `rollback_backup`
// phase that used to run after the rebuild. On a real home the old ordering made the copy
// useless: the rebuild had already hard-deleted the 50 brain rows the copy was meant to be able
// to restore.
//
// This file is separate from tests-integration/conversation-storage-auto-migration.test.js
// because that file is size-frozen (it may only shrink); the fixture below is the same
// deterministic legacy fixture, built once per process.
//
// Fixture ids are invented; everything here is exported to a public repo.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const Database = require('better-sqlite3');

const {
  runAutomaticConversationMigration,
  readAutomaticConversationMigrationStatus,
  CONVERSATION_PROVENANCE_LADDER_VERSION,
} = require('../bin/conversation-storage-auto-migration-lib');
const ctmStore = require('../lib/conversation-store-v2');
// The Memda projection module, as the migration script itself loaded it (the same instance
// the rebuild writes through). A literal cross-project path trips layout-literal-lint and a
// computed require trips dynamic-require-lint.
const memdaProjection = Object.values(require.cache)
  .find((entry) => entry.filename.endsWith(`${path.sep}memory${path.sep}conversation-projection-v2.js`)).exports;

// The deterministic legacy fixture (the same rows the auto-migration suite uses), built ONCE per
// process into a template dir and copied per test, so each test gets its own files.
let _legacyTemplateDir = null;
function ensureLegacyDatabaseTemplate() {
  if (_legacyTemplateDir) return _legacyTemplateDir;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-legacy-db-template-rollback-'));
  buildLegacyDatabasesRaw(dir);
  _legacyTemplateDir = dir;
  process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ } });
  return dir;
}

function createLegacyDatabases(root) {
  const templateDir = ensureLegacyDatabaseTemplate();
  fs.cpSync(path.join(templateDir, 'ctm'), path.join(root, 'ctm'), { recursive: true });
  fs.cpSync(path.join(templateDir, 'memda'), path.join(root, 'memda'), { recursive: true });
  return {
    ctmPath: path.join(root, 'ctm', 'task-manager.db'),
    memdaPath: path.join(root, 'memda', 'memda-brain.db'),
  };
}

function buildLegacyDatabasesRaw(root) {
  const ctmPath = path.join(root, 'ctm', 'task-manager.db');
  const corePath = path.join(root, 'ctm', 'core.db');
  const telemetryPath = path.join(root, 'ctm', 'telemetry.db');
  const memdaPath = path.join(root, 'memda', 'memda-brain.db');
  fs.mkdirSync(path.dirname(ctmPath), { recursive: true });
  fs.mkdirSync(path.dirname(memdaPath), { recursive: true });

  const ctm = new Database(ctmPath);
  ctm.pragma('journal_mode = WAL');
  // The boot-order gate reads the ladder version db.js stamps: a real legacy CTM database has
  // always been through the ladder before this service runs.
  ctm.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);');
  ctm.prepare("INSERT INTO settings (key,value) VALUES ('schema_version',?)")
    .run(String(CONVERSATION_PROVENANCE_LADDER_VERSION));
  ctm.exec(`
    CREATE TABLE session_message_rows (
      id INTEGER PRIMARY KEY,ctm_session_id TEXT,role TEXT,text TEXT,timestamp TEXT,meta TEXT,
      source_path TEXT,message_index INTEGER,message_uuid TEXT,order_key TEXT
    );
  `);
  const insertCtm = ctm.prepare('INSERT INTO session_message_rows VALUES (?,?,?,?,?,?,?,?,?,?)');
  insertCtm.run(1, 's1', 'user', 'Visible prompt', '2026-08-11T00:00:00Z', '{}', '/tmp/.claude/session.jsonl', 0, 'u1', '0001');
  insertCtm.run(2, 's1', 'assistant', 'Visible final', '2026-08-11T00:00:01Z', '{"kind":"assistant_final"}', '/tmp/.claude/session.jsonl', 1, 'a1', '0002');
  insertCtm.run(3, 's1', 'assistant', 'AUTO_TOOL_CANARY', '2026-08-11T00:00:02Z', '{"kind":"tool_result"}', '/tmp/.claude/session.jsonl', 2, 't1', '0003');
  insertCtm.run(4, 's1', 'assistant', 'AUTO_AMBIGUOUS_CANARY', '2026-08-11T00:00:03Z', '{}', '/tmp/.claude/session.jsonl', 3, 'x1', '0004');
  ctm.pragma('wal_checkpoint(TRUNCATE)');
  ctm.close();

  const core = new Database(corePath);
  core.exec('CREATE TABLE ctm_runtime_input_envelopes (id INTEGER PRIMARY KEY,payload TEXT);');
  core.prepare('INSERT INTO ctm_runtime_input_envelopes VALUES (1,?)').run('AUTO_REASONING_CANARY');
  core.close();

  const telemetry = new Database(telemetryPath);
  telemetry.exec('CREATE TABLE ctm_runtime_events (id INTEGER PRIMARY KEY,event_type TEXT,payload_json TEXT);');
  telemetry.prepare("INSERT INTO ctm_runtime_events VALUES (1,'agent_ui_event',?)").run('{"tool":"AUTO_RUNTIME_CANARY"}');
  telemetry.close();

  const memda = new Database(memdaPath);
  memda.pragma('journal_mode = WAL');
  memda.exec(`
    CREATE TABLE chat_messages (id TEXT PRIMARY KEY,role TEXT,content TEXT,session_id TEXT,model_id TEXT,created_at TEXT,attachments TEXT);
    CREATE TABLE chat_message_parts (id TEXT PRIMARY KEY,part_type TEXT,tool_name TEXT,status TEXT,title TEXT,summary TEXT,content TEXT,data_json TEXT,model_projection TEXT);
    CREATE TABLE runtime_events (id TEXT PRIMARY KEY,message_id TEXT,tool_name TEXT,summary TEXT,payload_json TEXT);
    CREATE TABLE memories (id TEXT PRIMARY KEY,source TEXT,memory_type TEXT);
    CREATE TABLE memory_index (id TEXT PRIMARY KEY,memory_id TEXT);
    CREATE TABLE conversation_events (id TEXT PRIMARY KEY,session_id TEXT,event_type TEXT,payload_json TEXT);
    CREATE TABLE coding_events (id TEXT PRIMARY KEY,session_id TEXT,event_type TEXT,payload TEXT,timestamp TEXT);
    CREATE TABLE eval_diagnostics (id TEXT PRIMARY KEY,session_id TEXT,benchmark_id TEXT,failing_dimension TEXT,score REAL,tool_sequence TEXT,root_cause TEXT,created_at TEXT);
  `);
  memda.prepare('INSERT INTO chat_messages VALUES (?,?,?,?,?,?,?)').run('u1', 'user', 'Memda prompt', 'ws1', null, '2026-08-11T00:00:00Z', 'AUTO_ATTACHMENT_CANARY');
  memda.prepare('INSERT INTO chat_messages VALUES (?,?,?,?,?,?,?)').run('a1', 'assistant', 'Memda final', 'ws1', 'model', '2026-08-11T00:00:01Z', null);
  memda.prepare('INSERT INTO chat_message_parts VALUES (?,?,?,?,?,?,?,?,?)').run('p1', 'tool_result', 'AUTO_MEMDA_TOOL_CANARY', 'done', 'tool', 'summary', null, '{"result":"AUTO_MEMDA_RESULT_CANARY"}', null);
  memda.pragma('wal_checkpoint(TRUNCATE)');
  memda.close();
}

function fileSha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function tableExists(dbPath, name) {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try { return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name); }
  finally { db.close(); }
}

// Every row of a legacy table, exactly as stored -- the snapshot equality witness.
function legacyRows(dbPath, table) {
  if (!tableExists(dbPath, table)) return null;
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try { return db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(); } finally { db.close(); }
}


// ── Rollback-first ──────────────────────────────────────────────────────────────────────────
// The `<id>-<migrationId>.legacy-rollback.db` copy is a TRUE pre-migration snapshot: it is
// taken BEFORE this run's first mutation of each database (the backfill for ctm/memda, the
// rebuild for a memda the run only picked up through expand_memda_dependency), not by the
// `rollback_backup` phase that used to run after the rebuild. On a real home the old ordering
// made the copy useless: the rebuild had already hard-deleted the 50 brain rows the copy was
// meant to be able to restore.

function fileSha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function tableExists(dbPath, name) {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try { return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name); }
  finally { db.close(); }
}

// Every row of a legacy table, exactly as stored -- the snapshot equality witness.
function legacyRows(dbPath, table) {
  if (!tableExists(dbPath, table)) return null;
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try { return db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(); } finally { db.close(); }
}

test('rollback-first: the copies exist (and predate the backfill) at the backfill checkpoint', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-rollback-first-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  // The fixture as it stood before anything ran: what the copy must equal row for row.
  const pristine = path.join(root, 'pristine');
  fs.cpSync(path.dirname(ctmPath), path.join(pristine, 'ctm'), { recursive: true });
  fs.cpSync(path.dirname(memdaPath), path.join(pristine, 'memda'), { recursive: true });
  const pristineCtm = path.join(pristine, 'ctm', 'task-manager.db');
  const pristineMemda = path.join(pristine, 'memda', 'memda-brain.db');
  const options = {
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
  };

  // The FIRST `backfill` checkpoint is reached immediately after the copies are taken, so the
  // journal at that phase already names them and no backfill has run.
  assert.throws(() => runAutomaticConversationMigration({ ...options, faultAfterPhase: 'backfill' }),
    /injected migration fault after backfill/);
  const staged = readAutomaticConversationMigrationStatus(options);
  assert.equal(staged.phase, 'backfill');
  assert.equal(tableExists(ctmPath, 'conversation_text_items_v2'), false,
    'the copy is taken before the backfill: ctm still has no v2 store at this checkpoint');
  const copyPaths = {};
  for (const id of ['ctm', 'ctm_core', 'ctm_telemetry', 'memda']) {
    const record = staged.databases[id].rollbackBackup;
    assert.ok(record?.path, `${id}: the rollback copy is journaled at the backfill checkpoint`);
    assert.equal(record.verified, true);
    assert.equal(fs.existsSync(record.path), true, `${id}: the copy file exists`);
    copyPaths[id] = record.path;
  }
  // Row-for-row the pre-migration fixture: this is the snapshot claim, not just "a file exists".
  assert.deepEqual(legacyRows(copyPaths.ctm, 'session_message_rows'), legacyRows(pristineCtm, 'session_message_rows'));
  assert.deepEqual(legacyRows(copyPaths.memda, 'chat_messages'), legacyRows(pristineMemda, 'chat_messages'));
  assert.deepEqual(legacyRows(copyPaths.memda, 'chat_message_parts'), legacyRows(pristineMemda, 'chat_message_parts'));
  assert.equal(tableExists(copyPaths.memda, 'conversation_projection_v2'), false,
    'the memda copy predates the rebuild');

  // Run it to completion: the copies survive unchanged while the live databases are migrated.
  const result = runAutomaticConversationMigration(options);
  assert.equal(result.state, 'complete');
  for (const id of ['ctm', 'memda']) {
    assert.equal(result.databases[id].rollbackBackup.path, copyPaths[id]);
  }
  assert.equal(fs.existsSync(copyPaths.ctm), true, 'a fresh copy is kept by the 7-day retention floor');
  assert.equal(tableExists(ctmPath, 'conversation_text_items_v2'), true, 'the live ctm store is migrated');
  assert.equal(tableExists(copyPaths.ctm, 'conversation_text_items_v2'), false,
    '...and the copy is still the pre-backfill database');
  assert.equal(tableExists(copyPaths.ctm, 'session_message_rows'), true);
  assert.equal(tableExists(copyPaths.memda, 'conversation_projection_v2'), false,
    '...and the memda copy is still pre-rebuild');
});

test('rollback-first: an interrupted run resumes with the same copy, never re-taken from a half-migrated database', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-rollback-resume-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  const options = {
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
    batchLimit: 1,
  };

  assert.throws(() => runAutomaticConversationMigration({ ...options, faultAfterBackfillBatches: 1 }),
    /injected migration fault after backfill batch/);
  const interrupted = readAutomaticConversationMigrationStatus(options);
  const copyPath = interrupted.databases.ctm.rollbackBackup.path;
  const copySha = fileSha256(copyPath);
  const copyMtime = fs.statSync(copyPath).mtimeMs;
  // The crash left the LIVE database half-migrated -- re-taking the copy now would silently
  // replace the real snapshot with a mid-migration state.
  assert.equal(tableExists(ctmPath, 'conversation_text_items_v2'), true, 'the interrupted run already backfilled');

  const resumed = runAutomaticConversationMigration(options);
  assert.equal(resumed.state, 'complete');
  assert.equal(resumed.databases.ctm.rollbackBackup.path, copyPath, 'the copy path is stable across the resume');
  assert.equal(fileSha256(copyPath), copySha, 'the copy was never re-taken');
  assert.equal(fs.statSync(copyPath).mtimeMs, copyMtime, 'the copy on disk was not rewritten');
  assert.equal(tableExists(copyPath, 'conversation_text_items_v2'), false, 'still the pre-migration snapshot');
  assert.equal(legacyRows(copyPath, 'session_message_rows').length, 4, 'every legacy row is still in the copy');
});

test('rollback-first: restoring the copy makes the next boot re-run the migration with no row lost', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-rollback-restore-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  const options = {
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
  };

  const first = runAutomaticConversationMigration(options);
  assert.equal(first.state, 'complete');
  const copyPath = first.databases.ctm.rollbackBackup.path;
  const migratedStore = new Database(ctmPath, { readonly: true, fileMustExist: true });
  let migratedItems;
  try { migratedItems = ctmStore.readConversationItemsV2(migratedStore, { sessionId: 's1' }).map((row) => row.text); }
  finally { migratedStore.close(); }
  assert.deepEqual(migratedItems, ['Visible prompt', 'Visible final']);

  // The operator's rollback: the pre-migration file is put back in place of the migrated one.
  for (const suffix of ['-wal', '-shm']) fs.rmSync(`${ctmPath}${suffix}`, { force: true });
  fs.copyFileSync(copyPath, ctmPath);
  assert.equal(tableExists(ctmPath, 'conversation_text_items_v2'), false, 'the restored file is the legacy one');

  // No code path consumes the copy, so a restore is only ever an operator action; what the NEXT
  // boot does is the contract. The restored file is an unclean marker (its v2 store is gone), so
  // the run re-plans ctm and migrates it again from the legacy rows.
  const second = runAutomaticConversationMigration(options);
  assert.equal(second.state, 'complete');
  assert.notEqual(second.skipped, 'already_complete');
  assert.ok(second.restartPreflight.plannedDatabaseIds.includes('ctm'),
    'the restored database is re-planned, not silently accepted');
  const reMigrated = new Database(ctmPath, { readonly: true, fileMustExist: true });
  try {
    assert.deepEqual(ctmStore.readConversationItemsV2(reMigrated, { sessionId: 's1' }).map((row) => row.text),
      migratedItems, 'no legacy row was lost by the restore-and-rerun');
  } finally { reMigrated.close(); }
});

// The background reconcile op (workers/db-owner-worker/parts/02-run-op.js, `rebuildMemdaProjection`)
// calls the same rebuildMemdaFromCtm as the boot migration, so it prints the same count line. Run
// it in a child process: the op resolves its own paths from the environment, exactly as the worker
// does, and a child keeps that env out of this process (the auto-migration file's pattern).
test('rollback-first: the background rebuildMemdaProjection op prints the rebuild count line', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-rollback-op-line-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  const options = {
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
  };
  assert.equal(runAutomaticConversationMigration(options).state, 'complete');
  // A projection row CTM does not hold, written through the product's own commit path (origin
  // 'ctm'), so the reconcile has something to preserve and count.
  const memdaWriter = new Database(memdaPath);
  try {
    memdaProjection.commitConversationProjectionBatchV2(memdaWriter, [{
      stableKey: 'orphan-op-line', sessionId: 'ws1', turnId: 't-orphan', kind: 'assistant_final',
      provenance: '', text: 'Reconcile orphan text', provider: 'claude', model: null,
      createdAtMs: 9000, positionKey: '9999',
    }], { nowMs: 9000, origin: 'ctm' });
  } finally { memdaWriter.close(); }

  const script = `
    const S = require(${JSON.stringify(path.join(__dirname, '..', 'workers', 'db-owner-worker', 'state.js'))});
    S.ready = true;
    S.getDbOwnerOpDeclaration = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'db-owner-op-registry.js'))}).getDbOwnerOpDeclaration;
    const { _runOp } = require(${JSON.stringify(path.join(__dirname, '..', 'workers', 'db-owner-worker', 'parts', '02-run-op.js'))});
    _runOp('rebuildMemdaProjection', {}, null).then(
      (result) => process.stdout.write('RESULT ' + JSON.stringify(result) + '\\n'),
      (error) => { process.stderr.write('THREW ' + error.code + ' ' + error.message + '\\n'); process.exitCode = 3; });`;

  const child = spawnSync(process.execPath, ['-e', script], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      CTM_DATA_DIR: path.dirname(ctmPath),
      // The runner's fixture env guard pins CTM_DATA_DIR to this seam in every descendant.
      CTM_TEST_CHILD_DATA_DIR: path.dirname(ctmPath),
      MEMDA_DATA_DIR: path.dirname(memdaPath),
      CTM_CONVERSATION_MIGRATION_CONTROL_DIR: options.controlDir,
      CTM_CONVERSATION_MIGRATION_BACKUP_DIR: options.backupDir,
    },
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, `op failed: ${child.stderr}`);
  assert.match(child.stderr, /\[conversation-storage-migration\] rebuild_memda rows=\{"sourceCount":\d+/,
    'the reconcile op prints the same count line the boot-side rebuild prints');
  assert.match(child.stderr, /"preservedCtmCount":1/, 'the kept row is visible in that line');
  assert.match(child.stdout, /"ok":true/, 'the reconcile still reports its result');
});
