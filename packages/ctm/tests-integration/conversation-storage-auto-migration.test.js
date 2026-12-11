'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const Database = require('better-sqlite3');
const {
  runAutomaticConversationMigration,
  readAutomaticConversationMigrationStatus,
  markFreshAutomaticConversationMigrationComplete,
  ctmLadderProvenanceGate,
  CONVERSATION_PROVENANCE_LADDER_VERSION,
  JOURNAL_FILE,
} = require('../bin/conversation-storage-auto-migration-lib');
const migration = require('../../../tools/conversation-storage-v2-migration');
const { execFileSync } = require('node:child_process');
const ctmStore = require('../lib/conversation-store-v2');
const memdaProjection = require('@memda/agent/memory/conversation-projection-v2');
const { commitProviderAppend, messagesToDurableItems } = require('../lib/conversation-provider-adapters');
const { memdaHistoryForReview } = require('../lib/memda-ctm-history');
const { createPhaseProfile } = require('../lib/phase-profile');
const { migrateToV25 } = require('../lib/migrations/v25-conversation-provenance');

// createLegacyDatabases() is fully deterministic (fixed rows,
// fixed timestamps, no randomness) and was previously rebuilt from scratch — three fresh
// better-sqlite3 files with real DDL/WAL checkpoints — on every one of this file's ~35 call
// sites. Build it ONCE per process into a template dir, then fs.cpSync the bytes per test;
// each test still gets its own independent files (a plain recursive copy, new inodes), so
// inode/identity-sensitive tests are unaffected.
let _legacyTemplateDir = null;
function ensureLegacyDatabaseTemplate() {
  if (_legacyTemplateDir) return _legacyTemplateDir;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-legacy-db-template-'));
  buildLegacyDatabasesRaw(dir);
  _legacyTemplateDir = dir;
  process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ } });
  return dir;
}

// Every CTM database this file hands the migration service stands for a real one,
// and a real one has been through db.js's ladder: the service defers until the
// ladder has stamped the provenance version (see the boot-order tests at the end
// of this file).
function stampLadderProvenanceVersion(ctmPath, version = CONVERSATION_PROVENANCE_LADDER_VERSION) {
  const db = new Database(ctmPath);
  db.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);');
  db.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run('schema_version', String(version));
  db.close();
}

function createLegacyDatabases(root) {
  const templateDir = ensureLegacyDatabaseTemplate();
  fs.cpSync(path.join(templateDir, 'ctm'), path.join(root, 'ctm'), { recursive: true });
  fs.cpSync(path.join(templateDir, 'memda'), path.join(root, 'memda'), { recursive: true });
  return {
    ctmPath: path.join(root, 'ctm', 'task-manager.db'),
    corePath: path.join(root, 'ctm', 'core.db'),
    telemetryPath: path.join(root, 'ctm', 'telemetry.db'),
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
  // The boot-order gate in runAutomaticConversationMigration reads the ladder version
  // db.js stamps here: a real legacy CTM database has always been through the ladder,
  // and this service only runs after the ladder has taken it to the provenance shape.
  ctm.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);");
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
  return { ctmPath, corePath, telemetryPath, memdaPath };
}

test('actual service-entry preflight accepts v43 legacy rows before the server callback and preserves canonical lifetime', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-v43-lifetime-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  stampLadderProvenanceVersion(ctmPath, 43);
  const seed = new Database(ctmPath);
  let canonicalBefore, contentBefore, cursorBefore, outboxBefore;
  try {
    ctmStore.ensureConversationStoreV2(seed);
    ctmStore.commitConversationBatchV2(seed, {
      items: [{ stableKey: 'boot-existing-canonical-item', sessionId: 'boot-existing-canonical',
        turnId: 'boot-existing-turn', kind: 'user_prompt', provenance: 'human',
        text: 'Preserve canonical boot text.', provider: 'claude', model: null,
        createdAtMs: 1000, positionKey: '0001' }],
      cursor: { sourceId: 'claude:boot-existing-canonical', provider: 'claude',
        sourceFingerprint: 'boot-canonical-source', byteOffset: 10, sourceSize: 10, parserVersion: 2 }, nowMs: 2000,
    });
    seed.exec(`ALTER TABLE conversation_session_generation_v2 DROP COLUMN history_lifetime_id;
      CREATE TABLE session_conversations (ctm_session_id TEXT PRIMARY KEY,messages TEXT NOT NULL,model_provider TEXT,model_id TEXT);`);
    seed.prepare('INSERT INTO session_conversations VALUES (?,?,?,?)').run('boot-legacy-blob',
      JSON.stringify([{ role: 'user', text: 'Preserve boot blob prompt.', timestamp: '2026-10-11T00:00:00Z' }]), 'anthropic', 'claude-sonnet');
    canonicalBefore = seed.prepare('SELECT * FROM conversation_session_generation_v2 WHERE session_id=?').get('boot-existing-canonical');
    contentBefore = ctmStore.readConversationItemsV2(seed, { sessionId: 'boot-existing-canonical' });
    cursorBefore = ctmStore.getConversationCursorV2(seed, { sourceId: 'claude:boot-existing-canonical', provider: 'claude' });
    outboxBefore = seed.prepare('SELECT * FROM conversation_projection_outbox_v2 WHERE session_id=?').all('boot-existing-canonical');
    seed.pragma('wal_checkpoint(TRUNCATE)');
  } finally { seed.close(); }
  const options = { ctmDbPath: ctmPath, memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'), backupDir: path.join(root, 'backups') };
  let callbackRan = false, lifetimes;
  const inspectMigrated = () => {
    const migrated = new Database(ctmPath, { readonly: true, fileMustExist: true });
    try {
      assert.equal(migrated.prepare("SELECT value FROM settings WHERE key='schema_version'").get().value, '43');
      assert.equal(migrated.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('session_message_rows','session_conversations')").get().n, 0);
      assert.deepEqual(ctmStore.readConversationItemsV2(migrated, { sessionId: 's1' }).map(row => row.text), ['Visible prompt', 'Visible final']);
      assert.deepEqual(ctmStore.readConversationItemsV2(migrated, { sessionId: 'boot-legacy-blob' }).map(row => row.text), ['Preserve boot blob prompt.']);
      const { history_lifetime_id, ...canonical } = migrated.prepare('SELECT * FROM conversation_session_generation_v2 WHERE session_id=?').get('boot-existing-canonical');
      assert.match(history_lifetime_id, /^[0-9a-f]{32}$/);
      assert.deepEqual(canonical, canonicalBefore);
      assert.deepEqual(ctmStore.readConversationItemsV2(migrated, { sessionId: 'boot-existing-canonical' }), contentBefore);
      assert.deepEqual(ctmStore.getConversationCursorV2(migrated, { sourceId: 'claude:boot-existing-canonical', provider: 'claude' }), cursorBefore);
      assert.deepEqual(migrated.prepare('SELECT * FROM conversation_projection_outbox_v2 WHERE session_id=?').all('boot-existing-canonical'), outboxBefore);
      const observed = migrated.prepare('SELECT session_id,generation,history_lifetime_id FROM conversation_session_generation_v2 ORDER BY session_id').all();
      assert.equal(observed.length, 3);
      for (const row of observed) assert.match(row.history_lifetime_id, /^[0-9a-f]{32}$/);
      assert.equal(new Set(observed.map(row => row.history_lifetime_id)).size, 3);
      if (lifetimes) assert.deepEqual(observed, lifetimes); else lifetimes = observed;
      assert.deepEqual(migrated.pragma('integrity_check'), [{ integrity_check: 'ok' }]);
    } finally { migrated.close(); }
  };
  const { runConversationStorageServiceEntry } = require('../bin/conversation-storage-service-entry-lib');
  const result = runConversationStorageServiceEntry({ env: { CTM_DATA_DIR: path.dirname(ctmPath), MEMDA_DATA_DIR: path.dirname(memdaPath) },
    homedir: root, migrationOptions: options, startServer() { inspectMigrated(); callbackRan = true; } });
  assert.equal(callbackRan, true, 'actual migration completes before the server callback');
  assert.equal(result.state, 'complete');
  assert.equal(result.databases.ctm.verification.ok, true);
  assert.equal(result.cleanBackups.ctm.verified, true);
  assert.equal(readAutomaticConversationMigrationStatus({ controlDir: options.controlDir }).state, 'complete');
  const replay = runAutomaticConversationMigration(options);
  assert.equal(replay.skipped, 'already_complete');
  inspectMigrated();
});

test('automatic migration does not vacuum each database again for its clean backup', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-single-vacuum-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  const originalCreateCleanDatabaseCopy = migration.createCleanDatabaseCopy;
  migration.createCleanDatabaseCopy = () => {
    throw new Error('duplicate clean-backup vacuum invoked');
  };
  t.after(() => { migration.createCleanDatabaseCopy = originalCreateCleanDatabaseCopy; });

  const result = runAutomaticConversationMigration({
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
  });

  assert.equal(result.state, 'complete');
  assert.equal(result.cleanBackups.ctm.verified, true);
  assert.equal(result.cleanBackups.memda.verified, true);
});

test('automatic migration completes, erases legacy bytes, reports storage, and becomes a no-write fast path', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-migration-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  const controlDir = path.join(root, 'control');
  const backupDir = path.join(root, 'backups');
  const canaries = ['AUTO_TOOL_CANARY', 'AUTO_AMBIGUOUS_CANARY', 'AUTO_RUNTIME_CANARY', 'AUTO_REASONING_CANARY',
    'AUTO_ATTACHMENT_CANARY', 'AUTO_MEMDA_TOOL_CANARY', 'AUTO_MEMDA_RESULT_CANARY'];

  const result = runAutomaticConversationMigration({
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir,
    backupDir,
    canaries,
    batchLimit: 1,
  });
  assert.equal(result.state, 'complete');
  assert.equal(result.databases.ctm.verification.ok, true);
  assert.equal(result.databases.memda.verification.ok, true);
  assert.equal(result.databases.ctm_core.verification.ok, true);
  assert.equal(result.databases.ctm_telemetry.verification.ok, true);
  assert.equal(result.databases.ctm.accepted, 2);
  assert.equal(result.databases.ctm.rejected, 1);
  assert.equal(result.databases.ctm.ambiguous, 1);
  assert.ok(result.recoveryArtifacts.length >= 1);
  assert.equal(fs.statSync(controlDir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(backupDir).mode & 0o777, 0o700);
  const recoveryRoot = path.join(controlDir, 'conversation-recovery-artifacts');
  assert.equal(fs.statSync(recoveryRoot).mode & 0o777, 0o700);
  const recoveryPayload = fs.readdirSync(recoveryRoot)
    .filter((name) => name.endsWith('.jsonl.gz'))
    .map((name) => zlib.gunzipSync(fs.readFileSync(path.join(recoveryRoot, name))).toString('utf8'))
    .join('\n');
  assert.match(recoveryPayload, /AUTO_TOOL_CANARY/);
  assert.match(recoveryPayload, /AUTO_AMBIGUOUS_CANARY/);
  for (const name of fs.readdirSync(recoveryRoot)) {
    assert.equal(fs.statSync(path.join(recoveryRoot, name)).mode & 0o777, 0o600);
  }
  assert.ok(result.databases.ctm.beforeBytes > 0);
  assert.ok(result.databases.ctm.afterBytes > 0);
  assert.equal(result.databases.ctm.reclaimedBytes,
    Math.max(0, result.databases.ctm.beforeBytes - result.databases.ctm.afterBytes));
  assert.ok(result.cleanBackups.ctm.verified);
  assert.ok(result.cleanBackups.memda.verified);
  assert.ok(result.cleanBackups.ctm_core.verified);
  assert.ok(result.cleanBackups.ctm_telemetry.verified);
  assert.equal(migration.scanFileForCanaries(ctmPath, canaries).length, 0);
  assert.equal(migration.scanFileForCanaries(memdaPath, canaries).length, 0);
  assert.equal(migration.scanFileForCanaries(path.join(path.dirname(ctmPath), 'core.db'), canaries).length, 0);
  assert.equal(migration.scanFileForCanaries(path.join(path.dirname(ctmPath), 'telemetry.db'), canaries).length, 0);
  assert.equal(migration.scanFileForCanaries(result.cleanBackups.ctm.path, canaries).length, 0);
  assert.equal(migration.scanFileForCanaries(result.cleanBackups.memda.path, canaries).length, 0);

  const migrated = new Database(ctmPath, { readonly: true, fileMustExist: true });
  try {
    assert.equal(migrated.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='session_message_rows'").get().n, 0);
    assert.deepEqual(ctmStore.readConversationItemsV2(migrated, { sessionId: 's1' }).map((item) => item.text), [
      'Visible prompt',
      'Visible final',
    ]);
  } finally { migrated.close(); }

  const status = readAutomaticConversationMigrationStatus({ controlDir });
  assert.equal(status.state, 'complete');
  assert.equal(status.active, false);
  const postBootCore = new Database(path.join(path.dirname(ctmPath), 'core.db'));
  postBootCore.prepare('INSERT INTO ctm_runtime_input_envelopes(id) VALUES (?)').run(2);
  postBootCore.close();
  const postBootMemda = new Database(memdaPath);
  postBootMemda.prepare('INSERT INTO runtime_events(id) VALUES (?)').run('payload-free-status');
  postBootMemda.close();
  const beforeMtime = fs.statSync(ctmPath).mtimeMs;
  const second = runAutomaticConversationMigration({ ctmDbPath: ctmPath, memdaDbPath: memdaPath, controlDir, backupDir, canaries });
  assert.equal(second.skipped, 'already_complete');
  assert.equal(fs.statSync(ctmPath).mtimeMs, beforeMtime);
});

test('a production Memda v2 commit keeps the completed migration a zero-write restart fast path', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-production-commit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  const options = {
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
  };
  const first = runAutomaticConversationMigration(options);
  const sqlite = new Database(ctmPath);
  const db = {
    commitConversationBatchV2(batch) { return ctmStore.commitConversationBatchV2(sqlite, batch); },
  };
  const sessionId = 'production-memda-commit';
  const messages = memdaHistoryForReview([{
    // The Memda entry reader stamps this at ingest; a hand-built
    // projection fixture states it directly.
    role: 'user', provenance: 'human', content: 'Keep the restart migration complete',
    timestamp: '2026-08-15T19:30:00.000Z', uuid: 'production-user-row',
  }]);
  const committed = await commitProviderAppend(db, {
    sourceId: `memda:${sessionId}`, provider: 'memda',
    canonicalSessionId: sessionId, parserVersion: 1,
    observedHwm: { messageCount: 1 }, messages,
  });
  assert.equal(committed.rowsInserted, 1);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM conversation_text_items_v2 WHERE session_id=?").get(sessionId).n, 1);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='session_message_rows'").get().n, 0);
  sqlite.pragma('wal_checkpoint(TRUNCATE)');
  sqlite.close();

  // Production writes must also land in Memda's own database (a real chat_messages
  // insert through the fixture's Memda schema), not only CTM's, so the already_complete
  // fast path is proven for both databases the completed marker covers.
  const memdaDb = new Database(memdaPath);
  memdaDb.prepare(`INSERT INTO chat_messages (id,role,content,session_id,model_id,created_at)
    VALUES (?,?,?,?,?,?)`).run(
    'production-memda-row', 'user', 'Keep the restart migration complete',
    sessionId, null, '2026-08-15T19:30:00.000Z',
  );
  memdaDb.pragma('wal_checkpoint(TRUNCATE)');
  memdaDb.close();

  const oldTime = new Date('2020-08-15T19:30:00.000Z');
  fs.utimesSync(ctmPath, oldTime, oldTime);
  fs.utimesSync(memdaPath, oldTime, oldTime);
  const beforeBackups = fs.readdirSync(options.backupDir).sort();

  // With `migration` injected as a spy wrapper around the real module, the
  // already_complete fast path must never invoke shadowCtmToMemda -- that boot-path
  // shadow sweep is exactly the 3.6 GB re-run this change removes.
  let shadowCalls = 0;
  const originalShadowCtmToMemda = migration.shadowCtmToMemda;
  migration.shadowCtmToMemda = (...args) => {
    shadowCalls += 1;
    return originalShadowCtmToMemda(...args);
  };
  t.after(() => { migration.shadowCtmToMemda = originalShadowCtmToMemda; });

  const second = runAutomaticConversationMigration(options);
  assert.equal(second.skipped, 'already_complete');
  assert.equal(second.migrationId, first.migrationId);
  assert.equal(shadowCalls, 0);
  assert.equal(fs.statSync(ctmPath).mtimeMs, oldTime.getTime());
  assert.equal(fs.statSync(memdaPath).mtimeMs, oldTime.getTime());
  assert.deepEqual(fs.readdirSync(options.backupDir).sort(), beforeBackups);
});

test('a complete marker accepts populated v2 cutover staging and transcript cursor state', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-postboot-v2-runtime-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  const options = {
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
  };
  const first = runAutomaticConversationMigration(options);
  const db = new Database(ctmPath);
  db.exec(`
    CREATE TABLE conversation_session_cutover_v2 (
      session_id TEXT PRIMARY KEY,
      state TEXT NOT NULL,
      import_checkpoint_json TEXT NOT NULL
    );
    CREATE TABLE conversation_import_stage_v2 (
      session_id TEXT NOT NULL,
      import_generation INTEGER NOT NULL,
      stable_key TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN (
        'user_prompt','assistant_final','assistant_progress_summary','assistant_context_summary'
      )),
      text TEXT NOT NULL CHECK (length(text) > 0),
      PRIMARY KEY (session_id,import_generation,stable_key)
    );
    CREATE TABLE transcript_files (
      jsonl_path TEXT PRIMARY KEY,
      offset INTEGER NOT NULL DEFAULT 0,
      partial_line TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'ok'
    );
    INSERT INTO conversation_session_cutover_v2
      VALUES ('runtime-session','migrating','{"version":1,"consumedBytes":42}');
    INSERT INTO conversation_import_stage_v2
      VALUES ('runtime-session',1,'visible-key','assistant_final','Visible staged answer');
    INSERT INTO transcript_files
      VALUES ('provider-source',42,'bounded-partial-line','ok');
  `);
  db.close();

  const stableMtime = fs.statSync(ctmPath).mtimeMs;
  const second = runAutomaticConversationMigration(options);
  assert.equal(second.skipped, 'already_complete');
  assert.equal(second.migrationId, first.migrationId);
  assert.equal(fs.statSync(ctmPath).mtimeMs, stableMtime);
});

test('automatic migration refuses a live exclusive lock without mutating databases', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-lock-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  const controlDir = path.join(root, 'control');
  fs.mkdirSync(controlDir, { recursive: true });
  fs.writeFileSync(path.join(controlDir, 'conversation-storage-v2.lock'), JSON.stringify({ pid: process.pid }));
  const digest = fs.readFileSync(ctmPath);

  assert.throws(() => runAutomaticConversationMigration({ ctmDbPath: ctmPath, memdaDbPath: memdaPath, controlDir }), (error) => {
    assert.equal(error.code, 'conversation_migration_locked');
    return true;
  });
  assert.deepEqual(fs.readFileSync(ctmPath), digest);
});

test('automatic migration recovers a stale lock whose pid has been reused', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-stale-lock-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  const controlDir = path.join(root, 'control');
  fs.mkdirSync(controlDir, { recursive: true });
  fs.writeFileSync(path.join(controlDir, 'conversation-storage-v2.lock'), JSON.stringify({
    pid: process.pid,
    startedAt: new Date(Date.now() - (48 * 60 * 60 * 1000)).toISOString(),
  }));

  const result = runAutomaticConversationMigration({
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir,
    backupDir: path.join(root, 'backups'),
  });
  assert.equal(result.state, 'complete');
});

test('automatic migration never steals an old lock from a different live process', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-old-live-lock-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  const controlDir = path.join(root, 'control');
  fs.mkdirSync(controlDir, { recursive: true });
  fs.writeFileSync(path.join(controlDir, 'conversation-storage-v2.lock'), JSON.stringify({
    pid: process.ppid,
    startedAt: new Date(Date.now() - (48 * 60 * 60 * 1000)).toISOString(),
  }));

  assert.throws(
    () => runAutomaticConversationMigration({ ctmDbPath: ctmPath, memdaDbPath: memdaPath, controlDir }),
    (error) => error.code === 'conversation_migration_locked',
  );
});

test('automatic migration refuses a database owned by another writer before mutation', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-db-owner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  const blocker = new Database(ctmPath);
  t.after(() => { try { blocker.exec('ROLLBACK'); } catch {} try { blocker.close(); } catch {} });
  blocker.pragma('busy_timeout = 0');
  blocker.exec('BEGIN IMMEDIATE');
  const before = fs.statSync(ctmPath).size;

  assert.throws(() => runAutomaticConversationMigration({
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
  }), (error) => {
    assert.equal(error.code, 'conversation_migration_database_busy');
    return true;
  });
  assert.equal(fs.statSync(ctmPath).size, before);
});

test('automatic migration refuses insufficient disk headroom before mutation', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-disk-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  const before = fs.readFileSync(ctmPath);

  assert.throws(() => runAutomaticConversationMigration({
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
    availableDiskBytes() { return 1; },
  }), (error) => {
    assert.equal(error.code, 'conversation_migration_insufficient_disk');
    assert.ok(error.requiredBytes > error.availableBytes);
    return true;
  });
  assert.deepEqual(fs.readFileSync(ctmPath), before);
});

test('automatic migration resumes backfill from the journal cursor', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-resume-cursor-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  const options = {
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
    batchLimit: 1,
  };

  assert.throws(() => runAutomaticConversationMigration({
    ...options,
    faultAfterBackfillBatches: 1,
  }), /injected migration fault after backfill batch/);
  const interrupted = readAutomaticConversationMigrationStatus(options);
  assert.equal(interrupted.databases.ctm.cursor, 1);

  const batches = [];
  const result = runAutomaticConversationMigration({
    ...options,
    onBackfillBatch(batch) { batches.push(batch); },
  });
  assert.equal(result.state, 'complete');
  const firstCtmBatch = batches.find((batch) => batch.database === 'ctm');
  assert.equal(firstCtmBatch.afterCursor, 1);
});

test('a stale complete marker cannot hide a restored legacy database', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-restored-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, corePath, telemetryPath, memdaPath } = createLegacyDatabases(root);
  const options = {
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
    canaries: ['RESTORED_TOOL_CANARY'],
  };
  const first = runAutomaticConversationMigration(options);
  const untouchedTime = new Date('2020-01-02T03:04:05.000Z');
  for (const cleanPath of [corePath, telemetryPath, memdaPath]) {
    fs.utimesSync(cleanPath, untouchedTime, untouchedTime);
  }

  const restored = new Database(ctmPath);
  restored.exec(`CREATE TABLE session_message_rows (
    id INTEGER PRIMARY KEY,ctm_session_id TEXT,role TEXT,text TEXT,timestamp TEXT,meta TEXT,
    source_path TEXT,source_provider TEXT,message_index INTEGER,message_uuid TEXT,order_key TEXT,
    kind TEXT,content_overflow INTEGER
  )`);
  const insertRestored = restored.prepare(`INSERT INTO session_message_rows
    (ctm_session_id,role,text,timestamp,meta,source_path,source_provider,message_index,message_uuid,kind,content_overflow)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  insertRestored.run(
    'restored', 'user', 'Restored safe prompt', '2026-08-11T00:00:00Z',
    '{}', '/tmp/.cursor/restored.jsonl', 'cursor', 0, 'restored-user', 'conversation', 0,
  );
  insertRestored.run(
    'restored', 'assistant', 'RESTORED_TOOL_CANARY', '2026-08-11T00:00:01Z',
    '{"kind":"tool_result"}', '/tmp/restored.jsonl', 'cursor', 1, 'restored-tool', 'runtime_diagnostic', 0,
  );
  restored.close();

  const second = runAutomaticConversationMigration(options);
  assert.equal(second.state, 'complete');
  assert.notEqual(second.migrationId, first.migrationId);
  assert.notEqual(second.skipped, 'already_complete');
  assert.deepEqual(second.restartPreflight, {
    schemaVersion: 1,
    reason: 'completed_marker_invalid',
    plannedDatabaseIds: ['ctm', 'memda'],
    databases: {
      ctm: {
        clean: false,
        reasonCodes: ['prohibited_rows', 'prohibited_schema'],
        violations: [
          // The marker inspection probes with EXISTS...LIMIT 1, not COUNT(*),
          // so a genuine violation's row count is bounded to 1 here regardless of how
          // many rows actually exist -- exact counts remain in verifyDatabase's output
          // during the planned re-run this triggers.
          { code: 'prohibited_rows', objectId: 'session_message_rows', count: 1 },
          { code: 'prohibited_schema', objectId: 'session_message_rows', count: 1 },
        ],
      },
      ctm_core: { clean: true, reasonCodes: [], violations: [] },
      ctm_telemetry: { clean: true, reasonCodes: [], violations: [] },
      memda: { clean: true, reasonCodes: [], violations: [] },
    },
  });
  assert.deepEqual(readAutomaticConversationMigrationStatus({ controlDir: options.controlDir }).restartPreflight,
    second.restartPreflight, 'the pre-mutation plan must survive in the journal');
  // A genuine RERUN_CLASS violation (prohibited_rows/prohibited_schema here) must
  // still plan and complete a re-run -- and that re-run must still mark the migration
  // irreversible before purging, exactly as the very first migration did.
  assert.ok(first.irreversibleAt);
  assert.ok(second.irreversibleAt, 'a genuine marker-invalid re-run must still reach the irreversible purge checkpoint');
  for (const cleanPath of [corePath, telemetryPath]) {
    assert.equal(fs.statSync(cleanPath).mtimeMs, untouchedTime.getTime(),
      `${path.basename(cleanPath)} must not be rewritten for CTM-only dirtiness`);
  }
  assert.equal(migration.scanFileForCanaries(ctmPath, ['RESTORED_TOOL_CANARY']).length, 0);
  const cleaned = new Database(ctmPath, { readonly: true, fileMustExist: true });
  try {
    assert.equal(cleaned.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='session_message_rows'").get().n, 0);
    assert.equal(cleaned.prepare(`SELECT COUNT(*) AS n FROM conversation_text_items_v2
      WHERE session_id='restored' AND kind='user_prompt' AND text='Restored safe prompt'`).get().n, 1);
  } finally { cleaned.close(); }
});

// Rebased from "an in-place restored
// clean v2 CTM database invalidates completion and rebuilds Memda": this used to pin the
// completed-marker's boot-path shadow -- CTM's generation evidence was byte-identical to what
// was stamped (identity intact), but Memda's projection had already diverged (a stale
// CTM-origin row), and the strict comparator's authorityChanged path ran shadowCtmToMemda on
// every boot to catch it. That boot-path shadow is now deleted: with identity intact, a
// diverged projection is no longer detected at boot (that reconciliation is
// pendingReconcile) -- the fast path stays already_complete and shadowCtmToMemda is never
// called.
test('with CTM identity intact, a diverged Memda projection stays already_complete and never runs the boot-path shadow', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-clean-generation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  const options = {
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
  };
  const first = runAutomaticConversationMigration(options);
  const cleanA = path.join(root, 'clean-a.db');
  fs.copyFileSync(ctmPath, cleanA);

  const ctm = new Database(ctmPath);
  const extraText = 'newer clean generation only';
  const items = messagesToDurableItems([{
    role: 'user',
    // Admission needs the ingest verdict; this fixture prompt is a human's.
    provenance: 'human',
    text: extraText,
    uuid: 'clean-generation-extra',
    timestamp: '2026-09-13T12:00:00Z',
  }], {
    provider: 'claude',
    canonicalSessionId: 'clean-generation-session',
    sourceId: 'claude:clean-generation-session',
  });
  ctmStore.commitConversationBatchV2(ctm, {
    items,
    cursor: {
      sourceId: 'claude:clean-generation-session',
      provider: 'claude',
      sourceFingerprint: 'clean-generation-b',
      byteOffset: 1,
      sourceSize: 1,
      parserVersion: 1,
    },
  });
  ctm.close();
  const ctmRead = new Database(ctmPath, { readonly: true });
  const memda = new Database(memdaPath);
  try {
    migration.rebuildMemdaFromCtm(ctmRead, memda);
  } finally {
    ctmRead.close();
    memda.close();
  }

  const newerMemda = new Database(memdaPath, { readonly: true });
  try {
    assert.equal(newerMemda.prepare(
      'SELECT COUNT(*) AS n FROM conversation_projection_v2 WHERE text=?',
    ).get(extraText).n, 1);
  } finally {
    newerMemda.close();
  }

  // Restore the older clean snapshot over the live file without replacing the inode.
  // CTM's generation evidence (dev/ino, non-regressing counter and schema cookie) matches
  // the original completed marker exactly -- identity intact -- while Memda's projection
  // still carries the newer, now-stale CTM-origin row.
  fs.copyFileSync(cleanA, ctmPath);

  let shadowCalls = 0;
  const originalShadowCtmToMemda = migration.shadowCtmToMemda;
  migration.shadowCtmToMemda = (...args) => {
    shadowCalls += 1;
    return originalShadowCtmToMemda(...args);
  };
  t.after(() => { migration.shadowCtmToMemda = originalShadowCtmToMemda; });

  const second = runAutomaticConversationMigration(options);

  assert.equal(second.skipped, 'already_complete');
  assert.equal(second.migrationId, first.migrationId);
  assert.equal(shadowCalls, 0);
  const restoredCtm = new Database(ctmPath, { readonly: true });
  const staleMemda = new Database(memdaPath, { readonly: true });
  try {
    assert.equal(restoredCtm.prepare(
      'SELECT COUNT(*) AS n FROM conversation_text_items_v2 WHERE text=?',
    ).get(extraText).n, 0, 'the restore rolled CTM back to before the extra commit');
    // The stale projection row survives undetected -- this divergence is
    // pendingReconcile, not a boot-time concern.
    assert.equal(staleMemda.prepare(
      'SELECT COUNT(*) AS n FROM conversation_projection_v2 WHERE text=?',
    ).get(extraText).n, 1);
  } finally {
    restoredCtm.close();
    staleMemda.close();
  }
});

// This test pins the db-owner
// shutdown contract: identity is dev/ino, not just content. A byte-identical Memda
// file swapped in under a different inode (the same operation an atomic `cp` + `mv` restore
// performs) still fails the completed-marker's identity check even though every byte and the
// change counter match -- detection is unchanged. What changed is the consequence:
// this alone is no longer a purge trigger, only a re-bind, because a database-identity
// change is exactly the mechanism that made purgeCtmLegacy re-run against a repaired-file
// swap of telemetry.db and wipe live control-table rows.
test('a byte-identical Memda file under a different inode still fails identity, but now re-binds instead of purging', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-memda-inode-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  const options = {
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
  };
  const first = runAutomaticConversationMigration(options);
  const beforeIno = fs.statSync(memdaPath).ino;
  const beforeGeneration = first.databaseGenerations.memda;

  const swapPath = `${memdaPath}.swap`;
  fs.copyFileSync(memdaPath, swapPath);
  fs.renameSync(swapPath, memdaPath);
  assert.notEqual(fs.statSync(memdaPath).ino, beforeIno, 'the rename must land a new inode');

  // The identity detection itself still fires -- only the consequence changed.
  const { inspectCompletedMarkerSpec } = require('../bin/conversation-storage-generation-evidence');
  const inspected = inspectCompletedMarkerSpec({ id: 'memda', kind: 'memda', path: memdaPath }, beforeGeneration, true);
  assert.deepEqual(inspected.reasonCodes, ['database_generation_changed']);

  const purgeCalls = [];
  const originalPurgeMemdaLegacy = migration.purgeMemdaLegacy;
  migration.purgeMemdaLegacy = (...args) => { purgeCalls.push(args); return originalPurgeMemdaLegacy(...args); };
  t.after(() => { migration.purgeMemdaLegacy = originalPurgeMemdaLegacy; });

  const second = runAutomaticConversationMigration(options);
  assert.notEqual(second.skipped, 'already_complete');
  assert.equal(second.skipped, 'generation_rebound');
  assert.equal(second.migrationId, first.migrationId, 'an identity-only change must not start a new migration/purge run');
  assert.equal(second.restartPreflight, null, 'no rerun plan is created for an identity-only re-bind');
  assert.equal(purgeCalls.length, 0, 'purgeMemdaLegacy must not run for an identity-only re-bind');
  const rebound = readAutomaticConversationMigrationStatus({ controlDir: options.controlDir });
  assert.notEqual(rebound.databaseGenerations.memda.ino, beforeGeneration.ino, 'the journal must re-bind to the new inode');
});

// This case also pins the db-owner
// shutdown contract: non-regression, not just identity. A same-inode file whose
// SQLite header change counter has moved BACKWARD from the stamped value (e.g. a raw
// byte-level restore of an older generation over the live inode) still fails the
// non-regression check -- detection is unchanged. The consequence is now a re-bind, not a
// purge, for the same reason as the inode-swap case above.
test('a same-inode file whose change counter regresses still fails non-regression, but now re-binds instead of purging', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-memda-rewind-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  const options = {
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
  };
  const first = runAutomaticConversationMigration(options);
  const beforeIno = fs.statSync(memdaPath).ino;
  const beforeGeneration = first.databaseGenerations.memda;

  const header = Buffer.alloc(4);
  const readFd = fs.openSync(memdaPath, 'r');
  try { fs.readSync(readFd, header, 0, header.length, 24); } finally { fs.closeSync(readFd); }
  const rewound = Buffer.alloc(4);
  rewound.writeUInt32BE(Math.max(0, header.readUInt32BE(0) - 1), 0);
  const writeFd = fs.openSync(memdaPath, 'r+');
  try { fs.writeSync(writeFd, rewound, 0, rewound.length, 24); } finally { fs.closeSync(writeFd); }
  assert.equal(fs.statSync(memdaPath).ino, beforeIno, 'the counter edit must not change the inode');

  const { inspectCompletedMarkerSpec } = require('../bin/conversation-storage-generation-evidence');
  const inspected = inspectCompletedMarkerSpec({ id: 'memda', kind: 'memda', path: memdaPath }, beforeGeneration, true);
  assert.deepEqual(inspected.reasonCodes, ['database_generation_changed']);

  const purgeCalls = [];
  const originalPurgeMemdaLegacy = migration.purgeMemdaLegacy;
  migration.purgeMemdaLegacy = (...args) => { purgeCalls.push(args); return originalPurgeMemdaLegacy(...args); };
  t.after(() => { migration.purgeMemdaLegacy = originalPurgeMemdaLegacy; });

  const second = runAutomaticConversationMigration(options);
  assert.notEqual(second.skipped, 'already_complete');
  assert.equal(second.skipped, 'generation_rebound');
  assert.equal(second.migrationId, first.migrationId, 'an identity-only change must not start a new migration/purge run');
  assert.equal(second.restartPreflight, null, 'no rerun plan is created for an identity-only re-bind');
  assert.equal(purgeCalls.length, 0, 'purgeMemdaLegacy must not run for an identity-only re-bind');
});

// An identity-only change (a repaired-file swap:
// same content, new dev/ino) must never enter purgeCtmLegacy at all, so control-table rows a
// live server wrote after migration completed (permission_log, approval_decisions,
// approval_observations, ctm_runtime_approvals) survive untouched, and the journal records
// the rebind (skipped:'generation_rebound', same migrationId, no restartPreflight).
test('a CTM database-identity change alone re-binds and never touches control-table rows', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-rebind-ctm-'));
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

  // Seed the six control tables the way ordinary post-migration CTM runtime traffic would.
  // Column names deliberately avoid every name in _prohibitedColumns('ctm') for these
  // tables (e.g. NOT tool_name/decision/source_event_id/metadata_json/text/payload) --
  // those are the columns the migration's own column-drop pass still removes, so a
  // real live-traffic row would never carry them either.
  const ctm = new Database(ctmPath);
  ctm.exec(`
    CREATE TABLE IF NOT EXISTS permission_log (id INTEGER PRIMARY KEY, session_id TEXT, action_taken TEXT);
    CREATE TABLE IF NOT EXISTS approval_decisions (id INTEGER PRIMARY KEY, session_id TEXT, outcome TEXT);
    CREATE TABLE IF NOT EXISTS approval_observations (id INTEGER PRIMARY KEY, session_id TEXT, outcome TEXT);
    CREATE TABLE IF NOT EXISTS ctm_runtime_approvals (id INTEGER PRIMARY KEY, approval_ref TEXT, outcome TEXT);
    CREATE TABLE IF NOT EXISTS ctm_runtime_input_envelopes (id INTEGER PRIMARY KEY, envelope_ref TEXT);
    CREATE TABLE IF NOT EXISTS ctm_runtime_route_snapshots (id INTEGER PRIMARY KEY, route_ref TEXT);
  `);
  ctm.prepare('INSERT INTO permission_log (session_id,action_taken) VALUES (?,?)').run('s1', 'allow');
  ctm.prepare('INSERT INTO approval_decisions (session_id,outcome) VALUES (?,?)').run('s1', 'allow');
  ctm.prepare('INSERT INTO approval_observations (session_id,outcome) VALUES (?,?)').run('s1', 'allow');
  ctm.prepare('INSERT INTO ctm_runtime_approvals (approval_ref,outcome) VALUES (?,?)').run('evt1', 'allow');
  ctm.prepare('INSERT INTO ctm_runtime_input_envelopes (envelope_ref) VALUES (?)').run('env1');
  ctm.prepare('INSERT INTO ctm_runtime_route_snapshots (route_ref) VALUES (?)').run('route1');
  ctm.close();

  const controlTables = [
    'permission_log', 'approval_decisions', 'approval_observations',
    'ctm_runtime_approvals', 'ctm_runtime_input_envelopes', 'ctm_runtime_route_snapshots',
  ];
  const countRows = (table) => {
    const db = new Database(ctmPath, { readonly: true });
    try { return db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n; }
    finally { db.close(); }
  };
  const before = Object.fromEntries(controlTables.map((table) => [table, countRows(table)]));
  assert.ok(Object.values(before).every((count) => count === 1), 'every seeded control table must start with exactly one row');

  const beforeIno = fs.statSync(ctmPath).ino;
  const swapPath = `${ctmPath}.swap`;
  fs.copyFileSync(ctmPath, swapPath);
  fs.renameSync(swapPath, ctmPath);
  assert.notEqual(fs.statSync(ctmPath).ino, beforeIno, 'the swap must land a new inode');

  const purgeCalls = [];
  const originalPurgeCtmLegacy = migration.purgeCtmLegacy;
  migration.purgeCtmLegacy = (...args) => { purgeCalls.push(args); return originalPurgeCtmLegacy(...args); };
  t.after(() => { migration.purgeCtmLegacy = originalPurgeCtmLegacy; });

  const second = runAutomaticConversationMigration(options);
  assert.equal(second.skipped, 'generation_rebound');
  assert.equal(second.migrationId, first.migrationId, 'no new migration/purge run for an identity-only change');
  assert.equal(second.restartPreflight, null);
  assert.equal(purgeCalls.length, 0, 'purgeCtmLegacy must never run for an identity-only re-bind');
  assert.equal(second.phase, 'complete');

  for (const table of controlTables) {
    assert.equal(countRows(table), before[table], `${table} rows must be untouched by a rebind`);
  }
});

// A restored legacy file (a `session_conversations`
// blob table, the pre-row npx schema) swapped in under a new inode still carries its own
// RERUN_CLASS reason (prohibited_tables) alongside the identity change, so it still triggers
// a full re-run and purge -- REBIND_CLASS never suppresses a genuine RERUN_CLASS reason.
test('a restored legacy file on a new inode still re-runs and purges', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-legacy-inode-'));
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

  // Build the replacement file at a separate path (so the swap below lands a new inode),
  // carrying a legacy session_conversations blob table with rows.
  const legacyPath = `${ctmPath}.legacy-swap`;
  fs.copyFileSync(ctmPath, legacyPath);
  const legacyDb = new Database(legacyPath);
  legacyDb.exec(`CREATE TABLE session_conversations (
    ctm_session_id TEXT PRIMARY KEY, model_provider TEXT, model_id TEXT, messages TEXT
  )`);
  legacyDb.prepare('INSERT INTO session_conversations VALUES (?,?,?,?)').run(
    'legacy-session', 'anthropic', 'claude-sonnet',
    JSON.stringify([
      { role: 'user', text: 'Restored legacy prompt', uuid: 'legacy-u1', timestamp: '2026-09-01T00:00:00Z' },
      { role: 'assistant', text: 'Restored legacy final', uuid: 'legacy-a1', timestamp: '2026-09-01T00:00:01Z' },
    ]),
  );
  legacyDb.close();

  const beforeIno = fs.statSync(ctmPath).ino;
  fs.renameSync(legacyPath, ctmPath);
  assert.notEqual(fs.statSync(ctmPath).ino, beforeIno, 'the swap must land a new inode');

  const second = runAutomaticConversationMigration(options);
  assert.equal(second.state, 'complete');
  assert.notEqual(second.skipped, 'already_complete');
  assert.notEqual(second.skipped, 'generation_rebound');
  assert.notEqual(second.migrationId, first.migrationId, 'a genuine RERUN_CLASS reason must still start a new migration run');
  assert.ok(second.restartPreflight, 'a restored legacy file must still plan a re-run');
  // The completed-marker inspection tolerates an EMPTY legacy table shell (a live server may
  // recreate one), so a restored legacy file is caught by its ROWS, not by table presence --
  // matching the existing "stale complete marker" test above.
  assert.ok(second.restartPreflight.databases.ctm.reasonCodes.includes('prohibited_rows'),
    'the restored legacy table rows must still be nameable as a RERUN_CLASS reason');
  assert.ok(second.restartPreflight.databases.ctm.reasonCodes.includes('database_generation_changed'),
    'the identity change is still detected alongside the genuine legacy-content reason');
  assert.ok(second.irreversibleAt, 'a genuine RERUN_CLASS re-run must still reach the irreversible purge checkpoint');

  const cleaned = new Database(ctmPath, { readonly: true, fileMustExist: true });
  try {
    assert.equal(cleaned.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_conversations'",
    ).get(), undefined, 'the restored legacy table must still be dropped by the purge');
  } finally { cleaned.close(); }
});

// retire_rollback only deletes a `.legacy-rollback.db`
// copy once it is at least ROLLBACK_RETENTION_MS (7 days) old. Faulting the injected fault
// right at the retire_rollback checkpoint (after the checkpoint write, before the retire loop
// runs) lets the test age the file in place and then resume into the same retire loop.
function _retireRollbackScenario(t, ageDays) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `conversation-auto-rollback-retention-${ageDays}d-`));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  const options = {
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
    faultAfterPhase: 'retire_rollback',
  };
  assert.throws(() => runAutomaticConversationMigration(options), /injected migration fault/);
  const failed = readAutomaticConversationMigrationStatus(options);
  const rollbackPath = failed.databases.ctm.rollbackBackup.path;
  assert.equal(fs.existsSync(rollbackPath), true, 'the rollback copy must exist before retire runs');
  const integrityDb = new Database(rollbackPath, { readonly: true, fileMustExist: true });
  try { assert.equal(integrityDb.pragma('integrity_check', { simple: true }), 'ok'); }
  finally { integrityDb.close(); }

  const agedTime = new Date(Date.now() - (ageDays * 24 * 60 * 60 * 1000));
  fs.utimesSync(rollbackPath, agedTime, agedTime);
  const resumed = runAutomaticConversationMigration({ ...options, faultAfterPhase: '' });
  assert.equal(resumed.state, 'complete');
  return { rollbackPath, resumed };
}

test('a 6-day-old rollback backup is kept', (t) => {
  const { rollbackPath, resumed } = _retireRollbackScenario(t, 6);
  assert.equal(fs.existsSync(rollbackPath), true, 'a 6-day-old rollback copy must be kept');
  assert.equal(resumed.databases.ctm.rollbackRetired, false);
});

test('an 8-day-old rollback backup is retired at the next run', (t) => {
  const { rollbackPath, resumed } = _retireRollbackScenario(t, 8);
  assert.equal(fs.existsSync(rollbackPath), false, 'an 8-day-old rollback copy must be retired');
  assert.equal(resumed.databases.ctm.rollbackRetired, true);
});

// The run's OWN retire pass can never expire the
// copy it just made -- there it is seconds old, so the retention floor always keeps it. The
// expiry therefore belongs to a LATER boot, and it has to happen on EVERY boot outcome or a
// completed migration leaves its rollback copies on disk forever. This is that boot: the
// already_complete fast path, which never reaches the retire_rollback checkpoint at all.
test('a later already_complete boot retires an expired rollback copy and keeps a younger one', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-rollback-boot-sweep-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  const options = {
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
  };
  assert.equal(runAutomaticConversationMigration(options).state, 'complete');

  const expired = path.join(options.backupDir, 'ctm-00000000-0000-4000-8000-000000000001.legacy-rollback.db');
  const young = path.join(options.backupDir, 'memda-00000000-0000-4000-8000-000000000002.legacy-rollback.db');
  const cleanBackup = path.join(options.backupDir, 'ctm-00000000-0000-4000-8000-000000000003.clean.db');
  for (const file of [expired, young, cleanBackup]) fs.writeFileSync(file, 'copy');
  const daysAgo = (days) => new Date(Date.now() - (days * 24 * 60 * 60 * 1000));
  fs.utimesSync(expired, daysAgo(8), daysAgo(8));
  fs.utimesSync(young, daysAgo(6), daysAgo(6));
  fs.utimesSync(cleanBackup, daysAgo(30), daysAgo(30));

  const second = runAutomaticConversationMigration(options);
  assert.equal(second.skipped, 'already_complete');
  assert.equal(fs.existsSync(expired), false, 'an 8-day-old rollback copy must be retired on a later boot');
  assert.equal(fs.existsSync(young), true, 'a 6-day-old rollback copy must be kept');
  assert.equal(fs.existsSync(cleanBackup), true, 'the sweep must never touch a .clean.db backup');
});

// The purge report that used to be discarded is
// now (a) stored verbatim in the journal at databases[id].purgeReport and (b) logged, as
// table->count, once per purged database, even when a database has nothing to purge.
test('the purge report is journaled verbatim and logged per database, including zero-row purges', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-purge-log-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, corePath, telemetryPath, memdaPath } = createLegacyDatabases(root);
  const options = {
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
  };

  const ctmPurgeReturns = [];
  const originalPurgeCtmLegacy = migration.purgeCtmLegacy;
  migration.purgeCtmLegacy = (db, purgeOptions) => {
    const report = originalPurgeCtmLegacy(db, purgeOptions);
    ctmPurgeReturns.push({ dbName: db.name, report });
    return report;
  };
  let memdaPurgeReturn = null;
  const originalPurgeMemdaLegacy = migration.purgeMemdaLegacy;
  migration.purgeMemdaLegacy = (db) => {
    memdaPurgeReturn = originalPurgeMemdaLegacy(db);
    return memdaPurgeReturn;
  };
  t.after(() => {
    migration.purgeCtmLegacy = originalPurgeCtmLegacy;
    migration.purgeMemdaLegacy = originalPurgeMemdaLegacy;
  });

  const stderrLines = [];
  const originalWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, ...rest) => {
    stderrLines.push(String(chunk));
    return originalWrite(chunk, ...rest);
  };
  let result;
  try {
    result = runAutomaticConversationMigration(options);
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.equal(result.state, 'complete');

  const findReport = (dbPath) => ctmPurgeReturns.find(
    (entry) => path.resolve(entry.dbName) === path.resolve(dbPath),
  )?.report;
  assert.deepEqual(result.databases.ctm.purgeReport, findReport(ctmPath));
  assert.deepEqual(result.databases.ctm_core.purgeReport, findReport(corePath));
  assert.deepEqual(result.databases.ctm_telemetry.purgeReport, findReport(telemetryPath));
  assert.deepEqual(result.databases.memda.purgeReport, memdaPurgeReturn);

  const purgeLines = stderrLines.filter((line) => line.startsWith('[conversation-storage-migration] purge db='));
  assert.equal(purgeLines.length, 4, 'one purge line per purged database (ctm, ctm_core, ctm_telemetry, memda)');
  for (const id of ['ctm', 'ctm_core', 'ctm_telemetry', 'memda']) {
    const line = purgeLines.find((candidate) => candidate.includes(`db=${id} `));
    assert.ok(line, `missing purge log line for ${id}`);
    const rowsJson = line.slice(line.indexOf('rows=') + 'rows='.length).trim();
    const rows = JSON.parse(rowsJson);
    assert.ok(Object.keys(rows).length > 0, `${id} purge line must list at least one table count`);
    for (const value of Object.values(rows)) assert.equal(typeof value, 'number');
  }
  // ctm_core/ctm_telemetry have no rows in any PURGE_ROW_TABLES table -- their purge line
  // must still be written with every count at zero ("a purge that deleted zero rows
  // everywhere still prints the line").
  const coreLine = purgeLines.find((candidate) => candidate.includes('db=ctm_core '));
  const coreRows = JSON.parse(coreLine.slice(coreLine.indexOf('rows=') + 'rows='.length).trim());
  assert.ok(Object.values(coreRows).every((count) => count === 0), 'ctm_core has nothing to purge, but must still log a rows= line');
});

// Older journals have
// no per-database schemaVersion. sameDatabaseGeneration's `expected.schemaVersion ===
// undefined` branch must keep honouring them instead of treating the missing field as a
// regression.
test('a legacy journal without schemaVersion in its databaseGenerations is still honoured', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-legacy-journal-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  const controlDir = path.join(root, 'control');
  const options = { ctmDbPath: ctmPath, memdaDbPath: memdaPath, controlDir, backupDir: path.join(root, 'backups') };
  runAutomaticConversationMigration(options);

  const journalPath = path.join(controlDir, JOURNAL_FILE);
  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  for (const generation of Object.values(journal.databaseGenerations)) {
    delete generation.schemaVersion;
  }
  fs.writeFileSync(journalPath, JSON.stringify(journal));

  const second = runAutomaticConversationMigration(options);
  assert.equal(second.skipped, 'already_complete');
});

test('restart diagnostics preserve the exact pre-mutation content-bearing table count', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-restart-evidence-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  const options = {
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
  };
  const first = runAutomaticConversationMigration(options);
  const db = new Database(ctmPath);
  db.exec(`CREATE TABLE conversation_projection_staging (
    id INTEGER PRIMARY KEY,
    payload TEXT
  );
  INSERT INTO conversation_projection_staging(payload) VALUES ('bounded fixture')`);
  db.close();

  const second = runAutomaticConversationMigration(options);

  assert.equal(second.state, 'complete');
  assert.notEqual(second.migrationId, first.migrationId);
  assert.deepEqual(second.restartPreflight.databases.ctm, {
    clean: false,
    reasonCodes: ['prohibited_rows'],
    violations: [
      { code: 'prohibited_rows', objectId: 'conversation_projection_staging', count: 1 },
    ],
  });
  assert.deepEqual(readAutomaticConversationMigrationStatus(options).restartPreflight,
    second.restartPreflight, 'exact inspection evidence must survive destructive cleanup');
});

test('a Memda-only violation does not rewrite clean CTM databases', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-memda-only-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, corePath, telemetryPath, memdaPath } = createLegacyDatabases(root);
  const options = {
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
    canaries: ['MEMDA_ONLY_TOOL_CANARY'],
  };
  runAutomaticConversationMigration(options);
  const untouchedTime = new Date('2020-02-03T04:05:06.000Z');
  for (const cleanPath of [ctmPath, corePath, telemetryPath]) {
    fs.utimesSync(cleanPath, untouchedTime, untouchedTime);
  }
  const memda = new Database(memdaPath);
  memda.prepare(`INSERT INTO chat_message_parts
    (id,part_type,content) VALUES (?,?,?)`).run(
    'restored-tool', 'tool_result', 'MEMDA_ONLY_TOOL_CANARY',
  );
  memda.close();

  const result = runAutomaticConversationMigration(options);

  assert.deepEqual(result.restartPreflight.plannedDatabaseIds, ['memda']);
  for (const cleanPath of [ctmPath, corePath, telemetryPath]) {
    assert.equal(fs.statSync(cleanPath).mtimeMs, untouchedTime.getTime(),
      `${path.basename(cleanPath)} must not be rewritten for Memda-only dirtiness`);
  }
  assert.equal(migration.scanFileForCanaries(memdaPath, ['MEMDA_ONLY_TOOL_CANARY']).length, 0);
});

test('a CTM rerun expands to Memda when canonical projection equivalence is not proven', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-memda-dependency-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  const options = {
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
  };
  runAutomaticConversationMigration(options);
  const ctm = new Database(ctmPath);
  ctm.exec(`CREATE TABLE session_message_rows (
    id INTEGER PRIMARY KEY,ctm_session_id TEXT,role TEXT,text TEXT,timestamp TEXT,meta TEXT,
    source_path TEXT,message_index INTEGER,message_uuid TEXT,order_key TEXT,
    kind TEXT,content_overflow INTEGER
  )`);
  ctm.prepare(`INSERT INTO session_message_rows
    (ctm_session_id,message_index,role,text,kind,content_overflow)
    VALUES ('unsafe-session',0,'tool','unsafe tool payload','tool_result',0)`).run();
  ctm.close();
  const memda = new Database(memdaPath);
  const removed = memda.prepare(`SELECT stable_key FROM conversation_projection_origins_v2
    WHERE origin='ctm' ORDER BY stable_key LIMIT 1`).get();
  assert.ok(removed?.stable_key);
  memda.prepare('DELETE FROM conversation_projection_v2 WHERE stable_key=?').run(removed.stable_key);
  memda.close();

  const result = runAutomaticConversationMigration(options);

  assert.deepEqual(result.restartPreflight.plannedDatabaseIds, ['ctm', 'memda']);
  const verify = new Database(memdaPath, { readonly: true, fileMustExist: true });
  try {
    assert.equal(verify.prepare(`SELECT COUNT(*) AS n FROM conversation_projection_v2
      WHERE stable_key=?`).get(removed.stable_key).n, 1);
  } finally { verify.close(); }
});

// shadowDatabase(ctm) is a full
// iterate of the whole ctm database. A memda-only planned re-run must never pay for it;
// shadowCtmToMemda still runs either way since it verifies the memda rebuild against ctm.
test('a memda-only planned re-run never calls shadowDatabase', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-memda-planned-rerun-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  const options = {
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
  };
  runAutomaticConversationMigration(options);
  const memda = new Database(memdaPath);
  memda.prepare(`INSERT INTO chat_message_parts
    (id,part_type,content) VALUES (?,?,?)`).run(
    'memda-planned-rerun-tool', 'tool_result', 'MEMDA_PLANNED_RERUN_CANARY',
  );
  memda.close();

  const originalShadowDatabase = migration.shadowDatabase;
  let shadowDatabaseCalls = 0;
  migration.shadowDatabase = (...args) => {
    shadowDatabaseCalls += 1;
    return originalShadowDatabase(...args);
  };
  t.after(() => { migration.shadowDatabase = originalShadowDatabase; });

  const result = runAutomaticConversationMigration(options);

  assert.deepEqual(result.restartPreflight.plannedDatabaseIds, ['memda']);
  assert.equal(result.state, 'complete');
  assert.equal(shadowDatabaseCalls, 0);
});

test('a ctm-planned re-run calls shadowDatabase exactly once', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-ctm-planned-rerun-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  const options = {
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
  };
  runAutomaticConversationMigration(options);
  const ctm = new Database(ctmPath);
  ctm.exec(`CREATE TABLE session_message_rows (
    id INTEGER PRIMARY KEY,ctm_session_id TEXT,role TEXT,text TEXT,timestamp TEXT,meta TEXT,
    source_path TEXT,message_index INTEGER,message_uuid TEXT,order_key TEXT,
    kind TEXT,content_overflow INTEGER
  )`);
  ctm.prepare(`INSERT INTO session_message_rows
    (ctm_session_id,message_index,role,text,kind,content_overflow)
    VALUES ('ctm-planned-rerun-session',0,'tool','unsafe tool payload','tool_result',0)`).run();
  ctm.close();

  const originalShadowDatabase = migration.shadowDatabase;
  let shadowDatabaseCalls = 0;
  migration.shadowDatabase = (...args) => {
    shadowDatabaseCalls += 1;
    return originalShadowDatabase(...args);
  };
  t.after(() => { migration.shadowDatabase = originalShadowDatabase; });

  const result = runAutomaticConversationMigration(options);

  assert.ok(result.restartPreflight.plannedDatabaseIds.includes('ctm'));
  assert.equal(result.state, 'complete');
  assert.equal(shadowDatabaseCalls, 1);
});

test('a core-only legacy column does not rewrite CTM, telemetry, or Memda', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-core-only-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, corePath, telemetryPath, memdaPath } = createLegacyDatabases(root);
  const options = {
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
  };
  runAutomaticConversationMigration(options);
  const untouchedTime = new Date('2020-03-04T05:06:07.000Z');
  for (const cleanPath of [ctmPath, telemetryPath, memdaPath]) {
    fs.utimesSync(cleanPath, untouchedTime, untouchedTime);
  }
  const core = new Database(corePath);
  core.exec("ALTER TABLE ctm_runtime_input_envelopes ADD COLUMN payload TEXT; UPDATE ctm_runtime_input_envelopes SET payload='private';");
  core.close();
  const originalShadowCtmToMemda = migration.shadowCtmToMemda;
  migration.shadowCtmToMemda = () => {
    throw new Error('unplanned CTM to Memda shadow scan invoked');
  };
  t.after(() => { migration.shadowCtmToMemda = originalShadowCtmToMemda; });

  const result = runAutomaticConversationMigration(options);

  assert.deepEqual(result.restartPreflight.plannedDatabaseIds, ['ctm_core']);
  for (const cleanPath of [ctmPath, telemetryPath, memdaPath]) {
    assert.equal(fs.statSync(cleanPath).mtimeMs, untouchedTime.getTime(),
      `${path.basename(cleanPath)} must not be rewritten for core-only dirtiness`);
  }
  const verify = new Database(corePath, { readonly: true, fileMustExist: true });
  try {
    assert.equal(verify.prepare('PRAGMA table_info(ctm_runtime_input_envelopes)').all()
      .some((column) => column.name === 'payload'), false);
  } finally { verify.close(); }
});

// The run RECORDS what it used to unlink; only a later boot,
// ROLLBACK_RETENTION_MS past that run's completion, expires exactly the journaled ones.
test('a migration boot keeps every recognized legacy backup and only a later expired boot retires the journaled ones', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-retire-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  const ctmLegacyDir = path.join(path.dirname(ctmPath), 'backups');
  const memdaLegacyDir = path.join(root, 'memda-legacy-backups');
  for (const dir of [ctmLegacyDir, memdaLegacyDir]) fs.mkdirSync(dir, { recursive: true });
  const oldCtm = path.join(ctmLegacyDir, 'task-manager-2026-08-01.db');
  const oldCore = path.join(ctmLegacyDir, 'core-2026-08-01.db.gz');
  const oldTelemetry = path.join(ctmLegacyDir, 'telemetry-2026-08-01.db.gz');
  const oldMemda = path.join(memdaLegacyDir, 'memda-brain-2026-08-01.db');
  const unrelated = path.join(ctmLegacyDir, 'personal.db');
  const planted = [[oldCtm, 'OLD_CTM_CANARY'], [oldCore, 'OLD_CORE_CANARY'], [oldTelemetry, 'OLD_TELEMETRY_CANARY'], [oldMemda, 'OLD_MEMDA_CANARY'], [unrelated, 'KEEP_ME']];
  for (const [file, content] of planted) fs.writeFileSync(file, content);
  const options = {
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'clean-backups'),
    legacyBackupDirs: { ctm: ctmLegacyDir, memda: memdaLegacyDir },
  };
  const result = runAutomaticConversationMigration(options);
  assert.deepEqual(result.retiredLegacyBackups, [], 'the boot that runs the migration unlinks nothing');
  assert.deepEqual((result.legacyBackups?.pending || []).map((e) => e.path), [oldCtm, oldCore, oldTelemetry].sort(), 'the run journals the candidates it kept');
  const at = (days) => ({ ...options, now: Date.parse(result.completedAt) + (days * 24 * 60 * 60 * 1000) });
  assert.equal(runAutomaticConversationMigration(at(6)).skipped, 'already_complete');
  for (const file of planted.map(([plantedFile]) => plantedFile)) assert.equal(fs.existsSync(file), true, file);
  assert.equal(runAutomaticConversationMigration(at(8)).skipped, 'already_complete');
  for (const file of [oldCtm, oldCore, oldTelemetry]) assert.equal(fs.existsSync(file), false, file);
  assert.equal(fs.existsSync(oldMemda), true, 'external custom backup roots are never scanned');
  assert.equal(fs.readFileSync(unrelated, 'utf8'), 'KEEP_ME');
});

// retire_rollback was changed to only remove a
// `.legacy-rollback.db` copy once it is ROLLBACK_RETENTION_MS old, so a freshly created
// backup (age ~0) is never eligible for removal and the injected cleanup denial below would
// never fire. Age the rollback copy past the retention window first (same fault-then-resume
// technique as the rollback-retention tests above) so retire_rollback actually attempts the
// removal this test exercises.
test('cleanup failures do not brick boot and are retried on the next clean start', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-cleanup-debt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  const options = {
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
    faultAfterPhase: 'retire_rollback',
  };
  assert.throws(() => runAutomaticConversationMigration(options), /injected migration fault/);
  const staged = readAutomaticConversationMigrationStatus(options);
  const rollbackPath = staged.databases.ctm.rollbackBackup.path;
  const eightDaysAgo = new Date(Date.now() - (8 * 24 * 60 * 60 * 1000));
  fs.utimesSync(rollbackPath, eightDaysAgo, eightDaysAgo);

  // Every rollback removal in this run is denied, not just the first: the boot-time expiry
  // sweep (bin/conversation-storage-rollback-retention.js) now also attempts this already-aged
  // copy at the start of the run, so a one-shot latch would be spent there and the retire pass
  // this test exercises would succeed.
  const first = runAutomaticConversationMigration({
    ...options,
    faultAfterPhase: '',
    removeFile(filePath) {
      if (filePath.endsWith('.legacy-rollback.db')) {
        const error = new Error('injected cleanup denial');
        error.code = 'EACCES';
        throw error;
      }
      fs.unlinkSync(filePath);
    },
  });
  assert.equal(first.state, 'complete');
  assert.equal(first.cleanupPending.length, 1);
  assert.equal(fs.existsSync(first.cleanupPending[0].path), true);

  const second = runAutomaticConversationMigration(options);
  assert.equal(second.skipped, 'already_complete');
  assert.deepEqual(second.cleanupPending, []);
});

test('automatic migration CLI resolves standard data directories and emits completion status', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const seeded = createLegacyDatabases(root);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.renameSync(seeded.ctmPath, path.join(dataDir, 'task-manager.db'));
  fs.renameSync(seeded.memdaPath, path.join(dataDir, 'memda-brain.db'));
  const script = path.join(__dirname, '..', 'bin', 'conversation-storage-auto-migration.js');

  const stdout = execFileSync(process.execPath, [script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      // Hermetic: the CLI's migrationSkipResult() short-circuits to {state:'skipped'} on
      // CTM_CONVERSATION_V2_AUTO_MIGRATION=0 or a non-sqlite backend. Those are legitimate
      // operator settings on a host shell (either flag may be set there) and
      // must not leak into this fixture through the process.env spread above.
      CTM_CONVERSATION_V2_AUTO_MIGRATION: '1',
      CTM_DB_BACKEND: 'sqlite',
      MEMDA_DB_BACKEND: 'sqlite',
      CTM_DATA_DIR: dataDir,
      MEMDA_DATA_DIR: dataDir,
      CTM_CONVERSATION_MIGRATION_CONTROL_DIR: path.join(root, 'control'),
      CTM_CONVERSATION_MIGRATION_BACKUP_DIR: path.join(root, 'backups'),
      // NODE_OPTIONS rides tests/env-guard.js into this spawned child. Two of its effects
      // must be neutralized: (1) its own "[test-env-guard] cleared inherited primary env: ..."
      // stdout line would corrupt the pure-JSON stdout this test parses -- CTM_TEST_ENV_GUARD_QUIET
      // silences it; (2) it unconditionally REPLACES CTM_DATA_DIR/MEMDA_DATA_DIR with a fresh
      // mkdtemp'd dir of its own unless CTM_TEST_CHILD_DATA_DIR opts out -- without that, the CLI
      // never sees the dataDir this test just seeded and reports skipped:'no_databases'.
      CTM_TEST_ENV_GUARD_QUIET: '1',
      CTM_TEST_CHILD_DATA_DIR: dataDir,
    },
  });
  const result = JSON.parse(stdout);
  assert.equal(result.state, 'complete');
  assert.equal(result.active, false);
});

test('automatic migration upgrades the pre-row npx blob schema without retaining tool payloads', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-old-npx-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ctmPath = path.join(root, 'task-manager.db');
  const db = new Database(ctmPath);
  db.exec(`CREATE TABLE session_conversations (
    ctm_session_id TEXT PRIMARY KEY,
    messages TEXT NOT NULL,
    model_provider TEXT,
    model_id TEXT
  )`);
  db.prepare('INSERT INTO session_conversations VALUES (?,?,?,?)').run(
    'legacy-npx',
    JSON.stringify([
      { role: 'user', text: 'Preserve npx prompt' },
      { role: 'assistant', text: 'Preserve npx final' },
      { role: 'user', content: [{ type: 'tool_result', content: 'OLD_NPX_TOOL_CANARY' }] },
    ]),
    'anthropic',
    'claude-sonnet',
  );
  db.close();
  stampLadderProvenanceVersion(ctmPath);

  const result = runAutomaticConversationMigration({
    ctmDbPath: ctmPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
    canaries: ['OLD_NPX_TOOL_CANARY'],
    batchLimit: 1,
  });
  assert.equal(result.state, 'complete');
  assert.equal(result.databases.ctm.accepted, 2);
  assert.equal(result.databases.ctm.rejected, 1);
  const migrated = new Database(ctmPath, { readonly: true, fileMustExist: true });
  try {
    assert.deepEqual(ctmStore.readConversationItemsV2(migrated, { sessionId: 'legacy-npx' })
      .map((item) => item.text), ['Preserve npx prompt', 'Preserve npx final']);
    assert.equal(migrated.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_conversations'").get(), undefined);
  } finally { migrated.close(); }
  assert.equal(migration.scanFileForCanaries(ctmPath, ['OLD_NPX_TOOL_CANARY']).length, 0);
});

test('automatic migration resumes forward after the irreversible purge checkpoint', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-resume-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  const options = {
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
    faultAfterPhase: 'purge',
  };
  assert.throws(() => runAutomaticConversationMigration(options), /injected migration fault/);
  const failed = readAutomaticConversationMigrationStatus(options);
  assert.ok(failed.irreversibleAt);
  assert.equal(failed.state, 'failed');

  const resumed = runAutomaticConversationMigration({ ...options, faultAfterPhase: '' });
  assert.equal(resumed.state, 'complete');
  assert.equal(resumed.databases.ctm.verification.ok, true);
  assert.equal(resumed.databases.memda.verification.ok, true);
});

test('a resumed marker-invalid migration keeps its planned database subset', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-resume-subset-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  const options = {
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
  };
  // core.db/telemetry.db appear only after the first migration completed, so the completed
  // journal has no ctm_core/ctm_telemetry entries (the shape observed on the dev fixture).
  for (const name of ['core.db', 'telemetry.db']) fs.rmSync(path.join(path.dirname(ctmPath), name), { force: true });
  assert.equal(runAutomaticConversationMigration(options).state, 'complete');
  for (const name of ['core.db', 'telemetry.db']) {
    const extra = new Database(path.join(path.dirname(ctmPath), name));
    extra.exec('CREATE TABLE probe_only (id INTEGER PRIMARY KEY)');
    extra.close();
  }

  // Make the completed marker invalid for ctm only (restored legacy table with rows).
  const restored = new Database(ctmPath);
  restored.exec(`CREATE TABLE session_message_rows (
    id INTEGER PRIMARY KEY,ctm_session_id TEXT,role TEXT,text TEXT,timestamp TEXT,meta TEXT,
    source_path TEXT,source_provider TEXT,message_index INTEGER,message_uuid TEXT,order_key TEXT,
    kind TEXT,content_overflow INTEGER
  )`);
  restored.prepare(`INSERT INTO session_message_rows
    (ctm_session_id,role,text,timestamp,meta,source_path,source_provider,message_index,message_uuid,kind,content_overflow)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
    'restored', 'user', 'Restored safe prompt', '2026-08-11T00:00:00Z',
    '{}', '/tmp/.cursor/restored.jsonl', 'cursor', 0, 'restored-user', 'conversation', 0,
  );
  restored.close();

  assert.throws(() => runAutomaticConversationMigration({ ...options, faultAfterPhase: 'purge' }),
    /injected migration fault/);
  const failed = readAutomaticConversationMigrationStatus(options);
  assert.equal(failed.state, 'failed');
  assert.ok(failed.irreversibleAt);
  assert.ok(failed.restartPreflight.plannedDatabaseIds.includes('ctm'));
  assert.ok(!failed.restartPreflight.plannedDatabaseIds.includes('ctm_core'));

  const resumed = runAutomaticConversationMigration({ ...options, faultAfterPhase: '' });
  assert.equal(resumed.state, 'complete');
  assert.deepEqual(resumed.restartPreflight.plannedDatabaseIds, failed.restartPreflight.plannedDatabaseIds);
  assert.equal(resumed.databases.ctm_core, undefined, 'ctm_core was never planned');
  assert.equal(typeof resumed.databases.ctm.purgeReport, 'object');
});

test('forward recovery verifies and reuses completed clean backups', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-clean-reuse-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  const options = {
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
    faultAfterPhase: 'retire_rollback',
  };
  assert.throws(() => runAutomaticConversationMigration(options), /injected migration fault/);
  const failed = readAutomaticConversationMigrationStatus(options);
  const cleanPath = failed.cleanBackups.ctm.path;
  const cleanMtime = fs.statSync(cleanPath).mtimeMs;

  const resumed = runAutomaticConversationMigration({ ...options, faultAfterPhase: '' });
  assert.equal(resumed.state, 'complete');
  assert.equal(fs.statSync(cleanPath).mtimeMs, cleanMtime);
});

test('automatic migration marks already-clean v2 databases complete without rewriting them', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-clean-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ctmPath = path.join(root, 'task-manager.db');
  const memdaPath = path.join(root, 'memda-brain.db');
  const ctm = new Database(ctmPath);
  ctmStore.ensureConversationStoreV2(ctm);
  ctm.close();
  stampLadderProvenanceVersion(ctmPath);
  const memda = new Database(memdaPath);
  memdaProjection.ensureConversationProjectionV2(memda);
  memda.close();
  const ctmMtime = fs.statSync(ctmPath).mtimeMs;
  const memdaMtime = fs.statSync(memdaPath).mtimeMs;

  const result = runAutomaticConversationMigration({
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
  });
  assert.equal(result.state, 'complete');
  assert.equal(result.skipped, 'already_clean');
  assert.equal(fs.statSync(ctmPath).mtimeMs, ctmMtime);
  assert.equal(fs.statSync(memdaPath).mtimeMs, memdaMtime);
});

// A repeat boot whose journal
// already says complete and clean must cost O(schema), never O(rows) -- 200k chat_messages
// rows + 100k conversation_text_items_v2 rows must not move the statement budget or bring
// back a COUNT(*)/stream/VACUUM/integrity_check on the marker-inspection path.
test('boot budget: a clean repeat boot never runs an O(rows) statement over 200k/100k rows', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-boot-budget-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ctmPath = path.join(root, 'ctm', 'task-manager.db');
  const memdaPath = path.join(root, 'memda', 'memda-brain.db');
  fs.mkdirSync(path.dirname(ctmPath), { recursive: true });
  fs.mkdirSync(path.dirname(memdaPath), { recursive: true });

  const ctm = new Database(ctmPath);
  ctmStore.ensureConversationStoreV2(ctm);
  const insertCtmItem = ctm.prepare(`INSERT INTO conversation_text_items_v2
    (stable_key,session_id,turn_id,kind,text,content_hash,provider,created_at_ms)
    VALUES (?,?,?,?,?,?,?,?)`);
  ctm.transaction(() => {
    for (let index = 0; index < 100_000; index += 1) {
      insertCtmItem.run(
        `boot-budget-ctm-${index}`, `session-${index % 5000}`, `turn-${index}`,
        'assistant_final', `Synthetic boot-budget text ${index}`,
        Buffer.from(`hash-${index}`), 'memda', Date.now(),
      );
    }
  })();
  ctm.close();
  stampLadderProvenanceVersion(ctmPath);

  const memda = new Database(memdaPath);
  memda.exec(`CREATE TABLE chat_messages (
    id TEXT PRIMARY KEY, role TEXT, content TEXT, session_id TEXT, model_id TEXT, created_at TEXT
  );`);
  memdaProjection.ensureConversationProjectionV2(memda);
  const insertChatMessage = memda.prepare(`INSERT INTO chat_messages
    (id,role,content,session_id,model_id,created_at) VALUES (?,?,?,?,?,?)`);
  const nowIso = new Date().toISOString();
  memda.transaction(() => {
    for (let index = 0; index < 200_000; index += 1) {
      insertChatMessage.run(
        `boot-budget-memda-${index}`, index % 2 === 0 ? 'user' : 'assistant',
        `Synthetic boot-budget message ${index}`, `session-${index % 5000}`, 'model-a', nowIso,
      );
    }
  })();
  memda.close();

  const options = {
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
  };
  markFreshAutomaticConversationMigrationComplete(options);

  const statements = [];
  const originalPrepare = Database.prototype.prepare;
  Database.prototype.prepare = function patchedPrepare(sql, ...rest) {
    statements.push(String(sql));
    return originalPrepare.call(this, sql, ...rest);
  };
  t.after(() => { Database.prototype.prepare = originalPrepare; });
  const profile = createPhaseProfile('conversation-storage-migration');

  const result = runAutomaticConversationMigration({ ...options, profile });
  Database.prototype.prepare = originalPrepare;

  assert.equal(result.state, 'complete');
  assert.equal(result.skipped, 'already_complete');
  const forbidden = /COUNT\(\*\)|SELECT stable_key|VACUUM|integrity_check/i;
  const offending = statements.filter((sql) => forbidden.test(sql));
  assert.deepEqual(offending, [], 'the clean boot path must never run an O(rows) statement');
  assert.ok(statements.length <= 120,
    `expected <=120 statements on the clean boot path, got ${statements.length}`);
  assert.match(profile.summary(), /^\[conversation-storage-migration\] phases total=\d+ms/);
});

// ---------------------------------------------------------------------------
// Boot order: the CTM migration ladder owns the provenance column.
//
// bin/ctm-service-entry.js:30-35 runs this whole service and only then calls
// `startServer()`, which is what requires ../server and therefore db.js's
// ladder. So on a database still at a pre-provenance ladder version, this
// service is looking at a `conversation_text_items_v2` with no `provenance`
// column, and rebuildMemdaFromCtm's select
// (tools/conversation-storage-v2-migration.js, `t.provenance`) dies with
// `SQLITE_ERROR: no such column: t.provenance`, taking the boot down with it.
// That is what killed a /ctm-dev instance booted from a copy of the live
// primary databases.
//
// The contract is an ORDER gate, not a conditional select: defer with a logged
// reason, let the server boot, let the ladder stamp the version, migrate next
// boot.
// ---------------------------------------------------------------------------

const PRE_V25_STORE_DDL = `
  CREATE TABLE conversation_text_items_v2 (
    item_id INTEGER PRIMARY KEY,
    stable_key TEXT NOT NULL UNIQUE,
    session_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN (
      'user_prompt','assistant_final','assistant_progress_summary','assistant_context_summary')),
    text TEXT NOT NULL CHECK (length(text) > 0),
    content_hash BLOB NOT NULL,
    provider TEXT NOT NULL,
    model TEXT,
    source_event_digest TEXT NOT NULL DEFAULT '',
    provider_message_digest TEXT NOT NULL DEFAULT '',
    created_at_ms INTEGER NOT NULL,
    content_version INTEGER NOT NULL DEFAULT 1,
    updated_at_ms INTEGER,
    UNIQUE (session_id, stable_key)
  ) STRICT;
  CREATE TABLE conversation_item_placement_v2 (
    session_id TEXT NOT NULL,
    stable_key TEXT NOT NULL,
    position_key TEXT NOT NULL,
    visible INTEGER NOT NULL DEFAULT 1 CHECK (visible IN (0, 1)),
    PRIMARY KEY (session_id, stable_key),
    UNIQUE (session_id, position_key),
    FOREIGN KEY (session_id, stable_key)
      REFERENCES conversation_text_items_v2(session_id, stable_key) ON DELETE CASCADE
  ) WITHOUT ROWID, STRICT;
`;

function seedPreV25CtmStore(ctmPath, ladderVersion) {
  const db = new Database(ctmPath);
  db.exec(PRE_V25_STORE_DDL);
  db.prepare("UPDATE settings SET value=? WHERE key='schema_version'").run(String(ladderVersion));
  db.prepare(`INSERT INTO conversation_text_items_v2
    (stable_key,session_id,turn_id,kind,text,content_hash,provider,created_at_ms)
    VALUES (?,?,?,?,?,?,?,?)`)
    .run('sk-pre-v25', 's1', 't1', 'user_prompt', 'Pre-v25 prompt', Buffer.from('h'), 'claude', 1_760_000_000_000);
  db.prepare('INSERT INTO conversation_item_placement_v2 (session_id,stable_key,position_key) VALUES (?,?,?)')
    .run('s1', 'sk-pre-v25', '0001');
  db.close();
}

test('conversation-storage migration defers while the ladder is below the provenance version', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-ladder-gate-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  seedPreV25CtmStore(ctmPath, CONVERSATION_PROVENANCE_LADDER_VERSION - 1);

  const result = runAutomaticConversationMigration({
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
  });

  // Before the gate this call threw `SQLITE_ERROR: no such column: t.provenance`
  // out of rebuildMemdaFromCtm and killed the boot.
  assert.equal(result.state, 'skipped');
  assert.equal(result.active, false);
  assert.equal(result.skipped, 'ladder_below_provenance_version');
  assert.equal(result.ladderVersion, CONVERSATION_PROVENANCE_LADDER_VERSION - 1);
  assert.equal(result.requiredLadderVersion, CONVERSATION_PROVENANCE_LADDER_VERSION);
  // A deferral must leave no completion marker behind: the next boot, after the
  // ladder has run, has to do the real work.
  assert.equal(fs.existsSync(path.join(root, 'control', JOURNAL_FILE)), false);
});

test('raw legacy bootstrap below v25 migrates when no canonical or staging payload exists', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-raw-bootstrap-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  stampLadderProvenanceVersion(ctmPath, 0);

  const result = runAutomaticConversationMigration({
    ctmDbPath: ctmPath, memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'), backupDir: path.join(root, 'backups'),
  });

  assert.equal(result.state, 'complete');
  const ctm = new Database(ctmPath, { readonly: true });
  assert.equal(ctm.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_message_rows'").get(), undefined);
  assert.equal(ctm.prepare("SELECT count(*) AS n FROM conversation_text_items_v2 WHERE text IN ('Visible prompt','Visible final')").get().n, 2);
  assert.equal(ctm.prepare("SELECT provenance FROM conversation_text_items_v2 WHERE text='Visible prompt'").get().provenance, 'human');
  assert.equal(ctm.prepare("SELECT count(*) AS n FROM conversation_text_items_v2 WHERE text IN ('AUTO_TOOL_CANARY','AUTO_AMBIGUOUS_CANARY')").get().n, 0);
  ctm.close();
});

test('raw bootstrap gate admits metadata 22 after a failed boot only with empty current stores', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-ladder-recovery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath } = createLegacyDatabases(root);
  stampLadderProvenanceVersion(ctmPath, 22);
  const db = new Database(ctmPath);
  ctmStore.ensureConversationStoreV2(db);
  db.close();
  assert.equal(ctmLadderProvenanceGate(ctmPath), null);
});

test('raw bootstrap gate defers populated or pre-provenance canonical/staging stores', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-ladder-negative-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath } = createLegacyDatabases(root);
  stampLadderProvenanceVersion(ctmPath, 24);
  const db = new Database(ctmPath);
  db.exec('CREATE TABLE conversation_text_items_v2 (item_id INTEGER PRIMARY KEY, provenance TEXT);');
  db.prepare('INSERT INTO conversation_text_items_v2 (provenance) VALUES (?)').run('human');
  db.close();
  assert.equal(ctmLadderProvenanceGate(ctmPath).skipped, 'ladder_below_provenance_version');

  const partialRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-ladder-partial-'));
  t.after(() => fs.rmSync(partialRoot, { recursive: true, force: true }));
  const partial = createLegacyDatabases(partialRoot);
  stampLadderProvenanceVersion(partial.ctmPath, 24);
  const partialDb = new Database(partial.ctmPath);
  partialDb.exec('CREATE TABLE conversation_text_items_v2 (item_id INTEGER PRIMARY KEY, provenance TEXT);');
  partialDb.close();
  assert.equal(ctmLadderProvenanceGate(partial.ctmPath).skipped, 'ladder_below_provenance_version');

  const preRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-ladder-preprovenance-'));
  t.after(() => fs.rmSync(preRoot, { recursive: true, force: true }));
  const pre = createLegacyDatabases(preRoot);
  stampLadderProvenanceVersion(pre.ctmPath, 24);
  seedPreV25CtmStore(pre.ctmPath, 24);
  assert.equal(ctmLadderProvenanceGate(pre.ctmPath).skipped, 'ladder_below_provenance_version');

  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-ladder-stage-'));
  t.after(() => fs.rmSync(stageRoot, { recursive: true, force: true }));
  const stage = createLegacyDatabases(stageRoot);
  stampLadderProvenanceVersion(stage.ctmPath, 24);
  const stageDb = new Database(stage.ctmPath);
  stageDb.exec('CREATE TABLE conversation_import_stage_v2 (id INTEGER PRIMARY KEY, provenance TEXT);');
  stageDb.prepare('INSERT INTO conversation_import_stage_v2 (provenance) VALUES (?)').run('human');
  stageDb.close();
  assert.equal(ctmLadderProvenanceGate(stage.ctmPath).skipped, 'ladder_below_provenance_version');
});

test('conversation-storage migration runs once the ladder has stamped the provenance version', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-ladder-gate-ok-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  seedPreV25CtmStore(ctmPath, CONVERSATION_PROVENANCE_LADDER_VERSION - 1);
  // Exactly what db.js's ladder does during the boot the gate deferred: the real
  // v25 migration, which rebuilds the items table WITH provenance and stamps the
  // version. (A bare ALTER ... DEFAULT '' would leave rows Memda's projection
  // rejects as invalid_provenance -- that is why the ladder owns this column.)
  const ladder = new Database(ctmPath);
  migrateToV25({
    getDb: () => ladder,
    setSchemaVersion: (version) => ladder
      .prepare("UPDATE settings SET value=? WHERE key='schema_version'").run(String(version)),
    log: { log() {}, warn() {}, error() {} },
  });
  ladder.close();
  const stamped = new Database(ctmPath, { readonly: true });
  assert.equal(
    stamped.prepare("SELECT value FROM settings WHERE key='schema_version'").get().value,
    String(CONVERSATION_PROVENANCE_LADDER_VERSION),
  );
  stamped.close();

  const result = runAutomaticConversationMigration({
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
  });

  assert.equal(result.state, 'complete');
  assert.notEqual(result.skipped, 'ladder_below_provenance_version');
});

test('the ladder gate reads the version db.js stamps, and a never-laddered database reads as 0', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-ladder-probe-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dbPath = path.join(root, 'task-manager.db');
  const db = new Database(dbPath);
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);');
  db.close();

  const noRow = ctmLadderProvenanceGate(dbPath);
  assert.equal(noRow.skipped, 'ladder_below_provenance_version');
  assert.equal(noRow.ladderVersion, 0);

  const stamp = new Database(dbPath);
  stamp.prepare('INSERT INTO settings (key,value) VALUES (?,?)')
    .run('schema_version', String(CONVERSATION_PROVENANCE_LADDER_VERSION));
  stamp.close();
  assert.equal(ctmLadderProvenanceGate(dbPath), null);
});

// A pre-existing FK
// violation outside the purge's mutation surface -- the live brain's 16,061 historical
// knowledge.superseded_by pointers at hard-deleted rows -- must not abort the
// automatic conversation-storage migration. It completes, reports the violation on
// stderr once per (table, parent) group, and journals the counts under
// databases[id].preexistingForeignKeys (Memda's migration 88 repairs them at boot).
test('preexisting fk violations outside the purge scope complete the migration, log, and journal', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-preexisting-fk-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);

  // The brain-shaped knowledge table with the real self-referencing FK, carrying
  // dangling pointers the way the live brain got them (written while FKs were OFF).
  const memda = new Database(memdaPath);
  try {
    memda.pragma('foreign_keys = ON');
    memda.exec(`CREATE TABLE knowledge (
      id TEXT PRIMARY KEY,
      subject TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      valid_to TEXT,
      superseded_by TEXT REFERENCES knowledge(id)
    )`);
    memda.pragma('foreign_keys = OFF');
    const insert = memda.prepare('INSERT INTO knowledge (id, superseded_by) VALUES (?, ?)');
    insert.run('k-1', 'deleted-1');
    insert.run('k-2', 'deleted-2');
    insert.run('k-3', 'deleted-3');
    memda.pragma('foreign_keys = ON');
    memda.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    memda.close();
  }

  const stderrLines = [];
  const originalWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, ...rest) => {
    stderrLines.push(String(chunk));
    return originalWrite(chunk, ...rest);
  };
  let result;
  try {
    result = runAutomaticConversationMigration({
      ctmDbPath: ctmPath,
      memdaDbPath: memdaPath,
      controlDir: path.join(root, 'control'),
      backupDir: path.join(root, 'backups'),
    });
  } finally {
    process.stderr.write = originalWrite;
  }

  // The migration completes (pre-fix: exit 78 conversation_migration_purge_failed).
  assert.equal(result.state, 'complete');
  // One stderr line per (table, parent) group, carrying the count.
  const fkLines = stderrLines.filter((line) => line.includes('preexisting fk violations'));
  assert.equal(fkLines.length, 1, `exactly one preexisting-fk line expected, got: ${fkLines}`);
  assert.ok(fkLines[0].includes('db=memda '), fkLines[0]);
  assert.ok(fkLines[0].includes('knowledge→knowledge 3'), fkLines[0]);
  assert.ok(fkLines[0].includes('(not touched by the purge)'), fkLines[0]);
  // The journal carries the same groups under the memda database entry.
  assert.deepEqual(result.databases.memda.preexistingForeignKeys, [
    { table: 'knowledge', parent: 'knowledge', count: 3 },
  ]);
  // No other database reports any group.
  for (const [id, entry] of Object.entries(result.databases)) {
    if (id !== 'memda') assert.equal(entry.preexistingForeignKeys, undefined);
  }
});

// ---------------------------------------------------------------------------
// Memda owner liveness against a REAL
// owner process -- an idle connection and a live write transaction, the two shapes
// the old BEGIN IMMEDIATE probe could not tell from "offline".
//
// The child body lives HERE rather than in a second file: `node --test` auto-runs the
// tests registered in any file it loads, so forking __filename would re-run this whole
// file inside the child (verified). The source is written at run time into a scratch
// file inside the test's own temp dir; every module path it needs arrives as argv, so
// nothing outside the temp dir is ever loaded from the scratch directory.
//
// Every child is signalled by pid only, and only a child this file forked.
// ---------------------------------------------------------------------------

const OWNER_TAG = 'mig-integration-owner';
const FOREIGN_TAG = 'mig-integration-foreign';
const OWNER_IDENTITY_RECORD_BYTES = 1024;
const { _assertDatabasesOffline, _databaseSpecs } = require('../bin/conversation-storage-auto-migration-lib');
const { waitFor } = require('../../../tools/wait-for');

const OWNER_CHILD_SOURCE = [
  "'use strict';",
  "const fs = require('node:fs');",
  'const Database = require(process.argv[2]);',
  'const { processTitle } = require(process.argv[3]);',
  'const config = JSON.parse(process.argv[4]);',
  'const db = new Database(config.dbPath);',
  "db.pragma('busy_timeout = 0');",
  'if (config.transaction) {',
  "  db.exec('BEGIN IMMEDIATE');",
  '  if (config.insertSql) db.prepare(config.insertSql).run(...config.insertArgs);',
  '}',
  'const record = Buffer.alloc(config.recordBytes, 0x20);',
  "record.write(JSON.stringify({ protocol: 2, pid: process.pid, label: 'mig-owner-child' }));",
  'fs.writeFileSync(config.lockPath, record);',
  'fs.writeFileSync(config.pidPath, String(process.pid));',
  'process.title = processTitle(config.kind, config.instanceTag);',
  'let closing = false;',
  'function shutdown() {',
  '  if (closing) return;',
  '  closing = true;',
  '  try { fs.writeFileSync(config.exitPath, String(Date.now())); } catch (error) { /* the parent is gone */ }',
  '  try { db.close(); } catch (error) { /* a killed connection rolls back */ }',
  '  process.exit(0);',
  '}',
  "process.on('SIGTERM', shutdown);",
  "process.on('SIGINT', shutdown);",
  "fs.writeFileSync(config.readyPath, 'ready');",
  'setInterval(() => {}, 1000);',
].join('\n');

// "Is this pid still running?" -- the same notion the module under test uses, and the reason
// it needs two probes: kill(pid,0) is TRUE for a zombie, and the boot migration blocks this
// process's event loop for its entire duration, so libuv can never reap a child this test
// process spawned (measured: kill(pid,0) says alive while `ps -o stat=` says "Z" for the whole
// blocked window). A zombie has exited; only the kernel's unusable pid record remains.
function isPidRunning(pid) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
  try {
    return !require('node:child_process')
      .execFileSync('ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8' })
      .trim().startsWith('Z');
  } catch {
    return false; // no ps row: the pid is gone
  }
}

// A real process holding the fixture memda database open, with the write-lock identity
// record, the instance pid file and a Memda process title a real supervisor would give
// its own daemon. `transaction: true` additionally holds an uncommitted write.
async function startMemdaOwnerChild(t, { scratchDir, dbPath, configDir, instanceTag, transaction = false, kind = 'memda' }) {
  fs.mkdirSync(configDir, { recursive: true });
  const id = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const scriptPath = path.join(scratchDir, `memda-owner-child-${id}.js`);
  fs.writeFileSync(scriptPath, OWNER_CHILD_SOURCE);
  const paths = {
    lockPath: `${dbPath}.write-lock`,
    pidPath: path.join(configDir, 'memda.pid'),
    readyPath: path.join(scratchDir, `memda-owner-ready-${id}`),
    exitPath: path.join(scratchDir, `memda-owner-exit-${id}`),
  };
  const child = require('node:child_process').spawn(process.execPath, [
    scriptPath,
    require.resolve('better-sqlite3'),
    path.join(__dirname, '..', 'lib', 'process-title.js'),
    JSON.stringify({
      dbPath, ...paths, recordBytes: OWNER_IDENTITY_RECORD_BYTES, instanceTag, kind, transaction,
      insertSql: transaction ? 'INSERT INTO chat_message_parts (id,part_type,content) VALUES (?,?,?)' : null,
      insertArgs: transaction ? [`mig-owner-txn-${id}`, 'tool_result', 'MIGRATION_OWNER_TXN_CANARY'] : [],
    }),
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  const output = { stdout: '', stderr: '' };
  child.stdout.on('data', (chunk) => { output.stdout += String(chunk); });
  child.stderr.on('data', (chunk) => { output.stderr += String(chunk); });
  t.after(() => {
    if (isPidRunning(child.pid)) {
      try { child.kill('SIGKILL'); } catch { /* already reaped */ }
    }
  });
  await waitFor(() => {
    if (fs.existsSync(paths.readyPath)) return true;
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`owner child ${child.pid} exited before ready: ${JSON.stringify(output)}`);
    }
    return false;
  }, { intervalMs: 25, label: `memda owner child ${child.pid} readiness` });
  return {
    child,
    pid: child.pid,
    ...paths,
    output,
    exitRecordedAt() {
      return fs.existsSync(paths.exitPath) ? Number(fs.readFileSync(paths.exitPath, 'utf8')) : null;
    },
  };
}

function dirtyMemdaOnly(memdaPath) {
  const memda = new Database(memdaPath);
  try {
    memda.prepare('INSERT INTO chat_message_parts (id,part_type,content) VALUES (?,?,?)')
      .run('mig-memda-only-tool', 'tool_result', 'MIGRATION_MEMDA_ONLY_CANARY');
  } finally { memda.close(); }
}

function dirtyCtmOnly(ctmPath) {
  const ctm = new Database(ctmPath);
  try {
    ctm.exec(`CREATE TABLE session_message_rows (
      id INTEGER PRIMARY KEY,ctm_session_id TEXT,role TEXT,text TEXT,timestamp TEXT,meta TEXT,
      source_path TEXT,message_index INTEGER,message_uuid TEXT,order_key TEXT,
      kind TEXT,content_overflow INTEGER
    )`);
    ctm.prepare(`INSERT INTO session_message_rows
      (ctm_session_id,message_index,role,text,kind,content_overflow)
      VALUES ('mig-ctm-only',0,'tool','unsafe migration tool payload','tool_result',0)`).run();
  } finally { ctm.close(); }
}

function readMemdaRowCount(memdaPath, sql, ...args) {
  const db = new Database(memdaPath, { readonly: true, fileMustExist: true });
  try { return db.prepare(sql).get(...args).n; } finally { db.close(); }
}

// A completed migration, then a memda-only violation: the next boot plans ['memda'] only,
// which is the plan that reaches the owner stop at the preflight call site.
function memdaOnlyRerunFixture(root) {
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  const options = {
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
    canaries: ['MIGRATION_MEMDA_ONLY_CANARY'],
  };
  runAutomaticConversationMigration(options);
  dirtyMemdaOnly(memdaPath);
  return { ctmPath, memdaPath, options };
}

// Ordering: the owner is alive with an IDLE connection -- the exact shape that passed
// the old transaction probe. The witness is the JOURNAL, not a clock: the fault is injected at
// the 'inventory' checkpoint, which the run reaches only after the owner stop and before any
// memda write (inventory -> backfill -> rebuild_memda -> purge), and that journal already says
// preflight.memdaOwner.stopped === true while the canary is still in the file.
test('a live IDLE Memda owner is stopped before the memda re-run writes anything', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-owner-idle-order-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { memdaPath, options } = memdaOnlyRerunFixture(root);
  const configDir = path.join(root, 'data');

  const owner = await startMemdaOwnerChild(t, { scratchDir: root, dbPath: memdaPath, configDir, instanceTag: OWNER_TAG });
  assert.equal(isPidRunning(owner.pid), true, 'the owner is a real live process');
  assert.equal(fs.readFileSync(owner.lockPath, 'utf8').trim(),
    JSON.stringify({ protocol: 2, pid: owner.pid, label: 'mig-owner-child' }),
    'the identity record is the 1,024-byte space-padded write-lock record');
  assert.equal(fs.statSync(owner.lockPath).size, OWNER_IDENTITY_RECORD_BYTES);

  // BEFORE-FIX EVIDENCE: the transaction probe alone cannot see an idle live owner,
  // which is how a re-run came to purge a database a live Memda was still using.
  const memdaSpec = _databaseSpecs(options).find((spec) => spec.id === 'memda');
  assert.doesNotThrow(() => _assertDatabasesOffline([memdaSpec]),
    'an idle live owner passes BEGIN IMMEDIATE, so liveness cannot come from the probe');

  assert.throws(() => runAutomaticConversationMigration({
    ...options, memdaOwner: { configDir, instanceTag: OWNER_TAG }, faultAfterPhase: 'inventory',
  }), /injected migration fault after inventory/);

  const journal = readAutomaticConversationMigrationStatus(options);
  assert.equal(journal.phase, 'inventory');
  assert.deepEqual(journal.restartPreflight.plannedDatabaseIds, ['memda']);
  assert.equal(journal.preflight.memdaOwner.stopped, true, 'the stop is journaled before the first memda write');
  assert.equal(journal.preflight.memdaOwner.signal, 'SIGTERM');
  assert.equal(journal.preflight.memdaOwner.pid, owner.pid);
  assert.equal(isPidRunning(owner.pid), false, 'the owner is gone at a checkpoint that precedes every memda write');
  assert.ok(owner.exitRecordedAt() !== null, 'the child recorded its own exit time in its SIGTERM handler');
  assert.equal(migration.scanFileForCanaries(memdaPath, ['MIGRATION_MEMDA_ONLY_CANARY']).length, 1,
    'nothing has been purged yet at the inventory checkpoint');
});

// Same idle owner, one uninterrupted run: it completes, it reports the
// stop, and the owner is provably gone by the time the first memda write happens.
test('the memda re-run completes with the idle owner stopped before its first write', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-owner-idle-done-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { memdaPath, options } = memdaOnlyRerunFixture(root);
  const configDir = path.join(root, 'data');

  const owner = await startMemdaOwnerChild(t, { scratchDir: root, dbPath: memdaPath, configDir, instanceTag: OWNER_TAG });
  assert.equal(isPidRunning(owner.pid), true);

  let childAliveAtFirstMemdaWrite = null;
  const originalBackfillMemdaChat = migration.backfillMemdaChat;
  migration.backfillMemdaChat = (...args) => {
    if (childAliveAtFirstMemdaWrite === null) childAliveAtFirstMemdaWrite = isPidRunning(owner.pid);
    return originalBackfillMemdaChat(...args);
  };
  t.after(() => { migration.backfillMemdaChat = originalBackfillMemdaChat; });

  const result = runAutomaticConversationMigration({
    ...options, memdaOwner: { configDir, instanceTag: OWNER_TAG },
  });

  assert.equal(result.state, 'complete');
  assert.deepEqual(result.restartPreflight.plannedDatabaseIds, ['memda']);
  // Stated before the shape assertions on purpose: this is the claim (the purge must not
  // run under a live owner) and it is what the pre-fix code failed.
  assert.equal(childAliveAtFirstMemdaWrite, false, 'the owner died before the first memda write');
  assert.equal(result.preflight.memdaOwner.stopped, true);
  assert.equal(result.preflight.memdaOwner.signal, 'SIGTERM');
  assert.equal(result.preflight.memdaOwner.pid, owner.pid);
  assert.equal(isPidRunning(owner.pid), false);
  assert.ok(owner.exitRecordedAt() !== null, 'the child ran its own shutdown path');
  assert.equal(migration.scanFileForCanaries(memdaPath, ['MIGRATION_MEMDA_ONLY_CANARY']).length, 0);
  const verify = new Database(memdaPath, { readonly: true, fileMustExist: true });
  try {
    assert.equal(migration.verifyDatabase(verify, { kind: 'memda' }).ok, true, 'memda inspects clean after the re-run');
  } finally { verify.close(); }
});

// Same owner, now MID-TRANSACTION -- the shape that threw
// conversation_migration_database_busy (exit 78) forever. The stop happens first, so the
// probe and the re-run both proceed; completion is itself the proof that no memda write
// was attempted while the holder was alive (busy_timeout is 0, so it would have thrown).
test('a Memda owner holding an open write transaction is stopped, not an exit-78 loop', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-owner-txn-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { memdaPath, options } = memdaOnlyRerunFixture(root);
  const configDir = path.join(root, 'data');

  const owner = await startMemdaOwnerChild(t, {
    scratchDir: root, dbPath: memdaPath, configDir, instanceTag: OWNER_TAG, transaction: true,
  });
  assert.equal(isPidRunning(owner.pid), true);

  // BEFORE-FIX EVIDENCE: with the owner mid-transaction the probe throws, which the
  // boot maps to exit 78 -- the restart loop described here.
  const memdaSpec = _databaseSpecs(options).find((spec) => spec.id === 'memda');
  assert.throws(() => _assertDatabasesOffline([memdaSpec]), (error) => {
    assert.equal(error.code, 'conversation_migration_database_busy');
    return true;
  }, 'a mid-transaction owner makes the probe throw conversation_migration_database_busy');

  const result = runAutomaticConversationMigration({
    ...options, memdaOwner: { configDir, instanceTag: OWNER_TAG },
  });

  assert.equal(result.state, 'complete');
  assert.equal(result.preflight.memdaOwner.stopped, true);
  assert.equal(result.preflight.memdaOwner.signal, 'SIGTERM');
  assert.equal(result.preflight.memdaOwner.pid, owner.pid);
  assert.equal(isPidRunning(owner.pid), false);
  assert.equal(migration.scanFileForCanaries(memdaPath, ['MIGRATION_MEMDA_ONLY_CANARY']).length, 0);
  assert.equal(migration.scanFileForCanaries(memdaPath, ['MIGRATION_OWNER_TXN_CANARY']).length, 0,
    'the uncommitted owner row was rolled back by the stop, not migrated');
});

// A live write-lock holder that is NOT this tag's Memda is never
// signalled, and the boot stays fail-closed exactly as before.
test('a live foreign write-lock holder is never signalled and stays fail-closed', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-owner-foreign-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath, options } = memdaOnlyRerunFixture(root);
  const configDir = path.join(root, 'data');

  const owner = await startMemdaOwnerChild(t, {
    scratchDir: root, dbPath: memdaPath, configDir, instanceTag: FOREIGN_TAG, transaction: true,
  });
  const ctmBefore = fs.readFileSync(ctmPath);
  const memdaBefore = fs.readFileSync(memdaPath);

  assert.throws(() => runAutomaticConversationMigration({
    ...options,
    // The helper's own grace windows, shrunk so the fail-closed path does not cost 2 s.
    memdaOwner: { configDir, instanceTag: OWNER_TAG, lockReleaseWaitMs: 200, pollMs: 20 },
  }), (error) => {
    assert.equal(error.code, 'conversation_migration_database_busy');
    assert.equal(error.database, 'memda');
    assert.equal(error.ownerPid, owner.pid);
    return true;
  });

  assert.equal(isPidRunning(owner.pid), true, 'a foreign holder is never signalled');
  assert.equal(owner.exitRecordedAt(), null, 'the foreign child was never asked to shut down');
  assert.deepEqual(fs.readFileSync(ctmPath), ctmBefore, 'ctm is byte-identical after the refusal');
  assert.deepEqual(fs.readFileSync(memdaPath), memdaBefore, 'memda is byte-identical after the refusal');
});

// A CTM-only planned re-run must not touch, probe or signal memda at all --
// not even when a live writer is holding it.
test('a CTM-only re-run neither signals the memda owner nor rewrites memda', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-owner-ctm-only-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, corePath, telemetryPath, memdaPath } = createLegacyDatabases(root);
  const configDir = path.join(root, 'data');
  const options = {
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
  };
  runAutomaticConversationMigration(options);
  dirtyCtmOnly(ctmPath);
  const memdaBefore = fs.readFileSync(memdaPath);

  const owner = await startMemdaOwnerChild(t, {
    scratchDir: root, dbPath: memdaPath, configDir, instanceTag: OWNER_TAG, transaction: true,
  });

  const result = runAutomaticConversationMigration({
    ...options,
    // Passed on purpose: the plan, not the presence of the option, decides whether the
    // owner is touched at all.
    memdaOwner: { configDir, instanceTag: OWNER_TAG },
  });

  assert.equal(result.state, 'complete');
  assert.deepEqual(result.restartPreflight.plannedDatabaseIds, ['ctm']);
  assert.equal(result.preflight.memdaOwner, undefined, 'a CTM-only run never probes the memda owner');
  assert.equal(isPidRunning(owner.pid), true, 'the memda owner was never signalled');
  assert.equal(owner.exitRecordedAt(), null);
  assert.deepEqual(fs.readFileSync(memdaPath), memdaBefore, 'memda is byte-identical');
  assert.equal(migration.scanFileForCanaries(memdaPath, ['MIGRATION_OWNER_TXN_CANARY']).length, 0,
    'the owner row is still uncommitted inside its own transaction');
  const ctm = new Database(ctmPath, { readonly: true, fileMustExist: true });
  try {
    assert.equal(ctm.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='session_message_rows'").get().n, 0,
      'the CTM re-run still ran');
  } finally { ctm.close(); }
  for (const cleanPath of [corePath, telemetryPath]) {
    assert.ok(fs.existsSync(cleanPath));
  }
});

// A CTM re-run that EXPANDS to memda adds memda after the preflight probe, so the
// owner must be proven stopped there too -- and the journal must show it at that checkpoint.
test('a CTM re-run that expands to memda stops the owned daemon before expand_memda_dependency', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-auto-owner-expand-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = createLegacyDatabases(root);
  const configDir = path.join(root, 'data');
  const options = {
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
  };
  runAutomaticConversationMigration(options);
  // Same fixture as "a CTM rerun expands to Memda ...": CTM dirt plus a memda projection
  // that no longer matches canonical, so plannedDatabaseIds starts as ['ctm'].
  dirtyCtmOnly(ctmPath);
  const memdaWriter = new Database(memdaPath);
  let removedKey;
  try {
    removedKey = memdaWriter.prepare(`SELECT stable_key FROM conversation_projection_origins_v2
      WHERE origin='ctm' ORDER BY stable_key LIMIT 1`).get().stable_key;
    memdaWriter.prepare('DELETE FROM conversation_projection_v2 WHERE stable_key=?').run(removedKey);
  } finally { memdaWriter.close(); }
  assert.ok(removedKey);

  const owner = await startMemdaOwnerChild(t, { scratchDir: root, dbPath: memdaPath, configDir, instanceTag: OWNER_TAG });
  const memdaOwner = { configDir, instanceTag: OWNER_TAG, lockReleaseWaitMs: 200, pollMs: 20 };

  assert.throws(() => runAutomaticConversationMigration({ ...options, memdaOwner, faultAfterPhase: 'expand_memda_dependency' }),
    /injected migration fault after expand_memda_dependency/);

  const journal = readAutomaticConversationMigrationStatus(options);
  assert.equal(journal.phase, 'expand_memda_dependency');
  assert.deepEqual(journal.restartPreflight.plannedDatabaseIds, ['ctm', 'memda'],
    'the expansion is recorded in the same checkpoint');
  assert.equal(journal.preflight.memdaOwner.stopped, true,
    'the owner stop is recorded at (and before) expand_memda_dependency, i.e. before rebuild_memda');
  assert.equal(journal.preflight.memdaOwner.signal, 'SIGTERM');
  assert.equal(journal.preflight.memdaOwner.pid, owner.pid);
  assert.equal(isPidRunning(owner.pid), false);
  assert.equal(readMemdaRowCount(memdaPath,
    'SELECT COUNT(*) AS n FROM conversation_projection_v2 WHERE stable_key=?', removedKey), 0,
    'the rebuild has not run yet at the expansion checkpoint');

  const result = runAutomaticConversationMigration({ ...options, memdaOwner });
  assert.equal(result.state, 'complete');
  assert.deepEqual(result.restartPreflight.plannedDatabaseIds, ['ctm', 'memda']);
  assert.equal(readMemdaRowCount(memdaPath,
    'SELECT COUNT(*) AS n FROM conversation_projection_v2 WHERE stable_key=?', removedKey), 1,
    'the resumed run rebuilt the projection');
});
