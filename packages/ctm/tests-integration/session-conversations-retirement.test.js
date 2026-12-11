'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { runRetirementMigration, retirementStatus } = require('../lib/migrations/dc-legacy-row-store-upgrade');

function makeDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-retire-conv-'));
  return { dir, dbPath: path.join(dir, 'task-manager.db') };
}

function tableExists(db, table) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
}

// v23: legacy blobs land in the conversation v2 store, never in the retired session_message_rows.
function canonicalTexts(db, sessionIds) {
  const ph = sessionIds.map(() => '?').join(',');
  return db.prepare(`
    SELECT i.session_id, i.text
      FROM conversation_text_items_v2 i
      JOIN conversation_item_placement_v2 p ON p.session_id = i.session_id AND p.stable_key = i.stable_key
     WHERE i.session_id IN (${ph}) AND p.visible = 1
     ORDER BY i.session_id, p.position_key
  `).all(...sessionIds).map((row) => row.text);
}

test('raw retirement entrypoint admits a new legacy session on v43 generation DDL without stamping44', t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const store = require('../lib/conversation-store-v2');
  store.ensureConversationStoreV2(db);
  store.commitConversationBatchV2(db, {
    items: [{ stableKey: 'retirement-existing-item', sessionId: 'retirement-existing',
      turnId: 'retirement-existing-turn', kind: 'user_prompt', provenance: 'human',
      text: 'Existing retirement canonical text.', provider: 'claude', model: null,
      createdAtMs: 1000, positionKey: '0001' }],
    cursor: { sourceId: 'claude:retirement-existing', provider: 'claude', sourceFingerprint: 'retirement-existing-source',
      byteOffset: 10, sourceSize: 10, parserVersion: 2 }, nowMs: 2000,
  });
  db.exec(`ALTER TABLE conversation_session_generation_v2 DROP COLUMN history_lifetime_id;
    CREATE TABLE settings (key TEXT PRIMARY KEY,value TEXT,updated_at TEXT);
    INSERT INTO settings VALUES ('schema_version','43','fixture');
    CREATE TABLE session_conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,ctm_session_id TEXT NOT NULL UNIQUE,
      messages TEXT NOT NULL DEFAULT '[]',model_provider TEXT,model_id TEXT,
      imported_at TEXT DEFAULT CURRENT_TIMESTAMP
    );`);
  assert.deepEqual(db.prepare('PRAGMA table_info(conversation_session_generation_v2)').all().map(row => row.name),
    ['session_id', 'generation', 'source_id', 'source_fingerprint', 'parser_version', 'updated_at_ms']);
  const originalBlob = JSON.stringify([
    { role: 'user', text: 'New retirement prompt.', timestamp: '2026-10-11T00:00:00Z' },
    { role: 'assistant', text: 'New retirement final.', timestamp: '2026-10-11T00:00:01Z' },
  ]);
  db.prepare('INSERT INTO session_conversations (ctm_session_id,messages,model_provider,model_id) VALUES (?,?,?,?)')
    .run('retirement-new-session', originalBlob, 'anthropic', 'claude-sonnet');
  const generationBefore = db.prepare('SELECT * FROM conversation_session_generation_v2 WHERE session_id=?').get('retirement-existing');
  const textBefore = db.prepare('SELECT * FROM conversation_text_items_v2 WHERE session_id=?').all('retirement-existing');
  const cursorBefore = store.getConversationCursorV2(db, { sourceId: 'claude:retirement-existing', provider: 'claude' });
  const outboxBefore = db.prepare('SELECT * FROM conversation_projection_outbox_v2 WHERE session_id=?').all('retirement-existing');
  runRetirementMigration(db, { dryRun: true, mode: 'none', batchSize: 10, maxBatches: 1 });
  assert.equal(db.prepare('PRAGMA table_info(conversation_session_generation_v2)').all().some(row => row.name === 'history_lifetime_id'), false);
  assert.equal(db.prepare('SELECT messages FROM session_conversations WHERE ctm_session_id=?').get('retirement-new-session').messages, originalBlob);
  assert.deepEqual(db.prepare('SELECT * FROM conversation_text_items_v2 WHERE session_id=?').all('retirement-existing'), textBefore);
  const result = runRetirementMigration(db, { mode: 'none', batchSize: 10, maxBatches: 1 });
  const legacyAfter = db.prepare('SELECT messages,retirement_error FROM session_conversations WHERE ctm_session_id=?').get('retirement-new-session');
  const { history_lifetime_id, ...generationAfter } = db.prepare('SELECT * FROM conversation_session_generation_v2 WHERE session_id=?').get('retirement-existing');
  assert.deepEqual(generationAfter, generationBefore);
  assert.deepEqual(db.prepare('SELECT * FROM conversation_text_items_v2 WHERE session_id=?').all('retirement-existing'), textBefore);
  assert.deepEqual(store.getConversationCursorV2(db, { sourceId: 'claude:retirement-existing', provider: 'claude' }), cursorBefore);
  assert.deepEqual(db.prepare('SELECT * FROM conversation_projection_outbox_v2 WHERE session_id=?').all('retirement-existing'), outboxBefore);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key='schema_version'").get().value, '43');
  assert.equal(result.ok, true);
  assert.equal(result.migrated.failed, 0);
  assert.equal(result.migrated.inserted, 2);
  assert.equal(result.migrated.remaining, 0);
  assert.deepEqual(canonicalTexts(db, ['retirement-new-session']), ['New retirement prompt.', 'New retirement final.']);
  assert.equal(legacyAfter.messages, '[]', 'clear the admitted blob only after its canonical rows are durable');
  assert.equal(legacyAfter.retirement_error, '');
  assert.match(history_lifetime_id, /^[0-9a-f]{32}$/);
  const lifetimes = db.prepare('SELECT * FROM conversation_session_generation_v2 ORDER BY session_id').all();
  assert.equal(lifetimes.length, 2);
  for (const row of lifetimes) assert.match(row.history_lifetime_id, /^[0-9a-f]{32}$/);
  assert.notEqual(lifetimes[0].history_lifetime_id, lifetimes[1].history_lifetime_id);
  const replay = runRetirementMigration(db, { mode: 'none', batchSize: 10, maxBatches: 1 });
  assert.equal(replay.migrated.failed, 0);
  assert.equal(replay.migrated.inserted, 0);
  assert.equal(replay.migrated.remaining, 0);
  assert.deepEqual(db.prepare('SELECT * FROM conversation_session_generation_v2 ORDER BY session_id').all(), lifetimes);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key='schema_version'").get().value, '43');
});

test('automatic row-store upgrade worker backfills rows and drops the retired table', () => {
  const { dir, dbPath } = makeDb();
  const script = path.join(__dirname, '..', 'bin', 'run-row-store-upgrade.js');
  const messages = [
    { role: 'user', text: 'legacy prompt', timestamp: '2026-06-30T01:00:00.000Z' },
    { role: 'assistant', text: 'legacy answer', timestamp: '2026-06-30T01:00:01.000Z' },
  ];

  try {
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE ctm_sessions (
        id TEXT PRIMARY KEY,
        provider TEXT DEFAULT '',
        project_path TEXT DEFAULT '',
        cwd TEXT DEFAULT '',
        title TEXT DEFAULT '',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE agent_sessions (
        agent_session_id TEXT PRIMARY KEY,
        ctm_session_id TEXT,
        provider TEXT DEFAULT '',
        model_provider TEXT DEFAULT '',
        provider_resume_id TEXT DEFAULT '',
        project_path TEXT DEFAULT '',
        jsonl_path TEXT DEFAULT '',
        title TEXT DEFAULT '',
        first_message TEXT DEFAULT '',
        last_user_content TEXT DEFAULT '',
        first_assistant_text TEXT DEFAULT '',
        rename_name TEXT DEFAULT '',
        file_size INTEGER DEFAULT 0,
        import_parser_version INTEGER DEFAULT 0,
        compact_bak_size INTEGER DEFAULT 0,
        tokens_total INTEGER,
        tokens_ctx INTEGER,
        tokens_window INTEGER,
        tokens_exact INTEGER DEFAULT 0,
        tokens_breakdown TEXT,
        tokens_updated_at TEXT,
        modified_at TEXT DEFAULT '',
        hostname TEXT DEFAULT '',
        model TEXT DEFAULT '',
        git_branch TEXT DEFAULT '',
        user_msg_count INTEGER DEFAULT 0,
        slug TEXT DEFAULT '',
        thread_source TEXT DEFAULT '',
        parent_agent_session_id TEXT DEFAULT '',
        agent_nickname TEXT DEFAULT '',
        agent_role TEXT DEFAULT '',
        forked_from_desktop_uuid TEXT DEFAULT '',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE session_conversations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ctm_session_id TEXT NOT NULL UNIQUE,
        project_path TEXT,
        title TEXT,
        first_message TEXT,
        last_user_content TEXT,
        first_assistant_text TEXT,
        rename_name TEXT,
        git_branch TEXT,
        file_size INTEGER DEFAULT 0,
        session_created_at TEXT,
        model_provider TEXT,
        model_id TEXT,
        import_parser_version INTEGER DEFAULT 0,
        compact_bak_size INTEGER DEFAULT 0,
        tokens_total INTEGER,
        tokens_ctx INTEGER,
        tokens_window INTEGER,
        tokens_exact INTEGER DEFAULT 0,
        tokens_breakdown TEXT,
        tokens_updated_at TEXT,
        user_msg_count INTEGER DEFAULT 0,
        messages TEXT NOT NULL DEFAULT '[]',
        imported_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
    `);
    db.prepare(`
      INSERT INTO session_conversations (
        ctm_session_id, project_path, title, first_message, last_user_content,
        first_assistant_text, rename_name, git_branch, file_size, session_created_at,
        model_provider, model_id, import_parser_version, compact_bak_size,
        tokens_total, tokens_ctx, tokens_window, tokens_exact, tokens_breakdown,
        tokens_updated_at, user_msg_count, messages
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'legacy-session',
      '/tmp/legacy-project',
      'Legacy title',
      'legacy prompt',
      'legacy prompt',
      'legacy answer',
      'Renamed Legacy',
      'main',
      12345,
      '2026-06-30T00:59:00.000Z',
      'anthropic',
      'claude-test',
      7,
      42,
      100,
      10,
      200000,
      1,
      '{"input":90,"output":10}',
      '2026-06-30T01:00:02.000Z',
      1,
      JSON.stringify(messages)
    );
    const store = require('../lib/conversation-store-v2');
    store.ensureConversationStoreV2(db);
    store.commitConversationBatchV2(db, { items: [{ stableKey: 'retirement-child-existing-item', sessionId: 'retirement-child-existing',
      turnId: 'existing-turn', kind: 'user_prompt', provenance: 'human', text: 'Existing child canonical text.',
      provider: 'claude', model: null, createdAtMs: 1000, positionKey: '0001' }],
    cursor: { sourceId: 'claude:retirement-child-existing', provider: 'claude', sourceFingerprint: 'child-existing-source',
      byteOffset: 10, sourceSize: 10, parserVersion: 2 }, nowMs: 2000 });
    db.exec(`ALTER TABLE conversation_session_generation_v2 DROP COLUMN history_lifetime_id;
      CREATE TABLE settings (key TEXT PRIMARY KEY,value TEXT,updated_at TEXT);
      INSERT INTO settings VALUES ('schema_version','43','fixture');`);
    const canonicalBefore = db.prepare('SELECT * FROM conversation_session_generation_v2 WHERE session_id=?').get('retirement-child-existing');
    db.close();

    // NODE_OPTIONS rides tests/env-guard.js into this spawned child; its own
    // "[test-env-guard] cleared inherited primary env: ..." stdout line would otherwise
    // corrupt the pure-JSON stdout this test parses.
    const first = JSON.parse(execFileSync(process.execPath, [script, '--db', dbPath], {
      encoding: 'utf8', env: { ...process.env, CTM_TEST_ENV_GUARD_QUIET: '1' },
    }));
    assert.equal(first.ok, true);
    assert.equal(first.migrated.inserted, 2);
    assert.equal(first.migrated.failed, 0);
    assert.equal(first.migrated.remaining, 0);

    const afterBackfill = new Database(dbPath);
    assert.equal(canonicalTexts(afterBackfill, ['legacy-session']).length, 2);
    assert.deepEqual(canonicalTexts(afterBackfill, ['retirement-child-existing']), ['Existing child canonical text.']);
    const { history_lifetime_id, ...canonical } = afterBackfill.prepare('SELECT * FROM conversation_session_generation_v2 WHERE session_id=?').get('retirement-child-existing');
    assert.match(history_lifetime_id, /^[0-9a-f]{32}$/);
    assert.deepEqual(canonical, canonicalBefore);
    const migratedId = afterBackfill.prepare('SELECT history_lifetime_id FROM conversation_session_generation_v2 WHERE session_id=?').get('legacy-session').history_lifetime_id;
    assert.match(migratedId, /^[0-9a-f]{32}$/);
    assert.notEqual(migratedId, history_lifetime_id);
    assert.equal(afterBackfill.prepare("SELECT value FROM settings WHERE key='schema_version'").get().value, '43');
    assert.equal(
      afterBackfill.prepare('SELECT messages FROM session_conversations WHERE ctm_session_id = ?').get('legacy-session').messages,
      '[]',
      'blob is cleared after rows are durable'
    );
    afterBackfill.close();

    const dropped = JSON.parse(execFileSync(process.execPath, [script, '--db', dbPath, '--drop'], {
      encoding: 'utf8', env: { ...process.env, CTM_TEST_ENV_GUARD_QUIET: '1' },
    }));
    assert.equal(dropped.ok, true);
    assert.equal(dropped.retired.retired, true);
    assert.equal(dropped.retired.mode, 'drop');

    const finalDb = new Database(dbPath);
    assert.equal(tableExists(finalDb, 'session_conversations'), false);
    assert.equal(canonicalTexts(finalDb, ['legacy-session']).join('\n'), 'legacy prompt\nlegacy answer');
    assert.deepEqual(
      finalDb.prepare('SELECT project_path, title, provider FROM ctm_sessions WHERE id = ?').get('legacy-session'),
      { project_path: '/tmp/legacy-project', title: 'Legacy title', provider: 'anthropic' },
      'legacy metadata is moved to ctm_sessions before drop'
    );
    assert.deepEqual(
      finalDb.prepare('SELECT model_provider, model, tokens_total, tokens_ctx, tokens_window, tokens_exact, user_msg_count FROM agent_sessions WHERE agent_session_id = ?').get('legacy-session'),
      {
        model_provider: 'anthropic',
        model: 'claude-test',
        tokens_total: 100,
        tokens_ctx: 10,
        tokens_window: 200000,
        tokens_exact: 1,
        user_msg_count: 1,
      },
      'legacy model/token metadata is moved to agent_sessions before drop'
    );
    assert.equal(
      finalDb.prepare("SELECT value FROM settings WHERE key = 'session_conversations.retired'").get()?.value,
      '1',
      'retirement marker prevents startup from recreating the table'
    );
    finalDb.close();

    const savedEnv = { ...process.env };
    try {
      process.env.HOME = dir;
      process.env.CTM_DATA_DIR = dir;
      process.env.MEMDA_DATA_DIR = dir;
      const ctmDb = require('../db');
      ctmDb.initDb(dbPath);
      assert.equal(tableExists(ctmDb.getDb(), 'session_conversations'), false, 'initDb keeps retired table absent');
      ctmDb.closeDb({ checkpointMode: 'NONE' });
    } finally {
      process.env = savedEnv;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('automatic retirement migrator is bounded and resumable until it drops the table', () => {
  const { dir, dbPath } = makeDb();
  const messagesA = [
    { role: 'user', text: 'a prompt', timestamp: '2026-06-30T01:00:00.000Z' },
    { role: 'assistant', text: 'a answer', timestamp: '2026-06-30T01:00:01.000Z' },
  ];
  const messagesB = [
    { role: 'user', text: 'b prompt', timestamp: '2026-06-30T01:00:02.000Z' },
  ];

  try {
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE session_conversations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL UNIQUE,
        messages TEXT NOT NULL DEFAULT '[]',
        imported_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
    `);
    db.prepare('INSERT INTO session_conversations (session_id, messages) VALUES (?, ?)')
      .run('legacy-a', JSON.stringify(messagesA));
    db.prepare('INSERT INTO session_conversations (session_id, messages) VALUES (?, ?)')
      .run('legacy-b', JSON.stringify(messagesB));

    const first = runRetirementMigration(db, { mode: 'drop', batchSize: 1, maxBatches: 1 });
    assert.equal(first.ok, true);
    assert.equal(first.migrated.sessions, 1);
    assert.equal(first.status.tableExists, true);
    assert.equal(first.status.remaining, 1);
    assert.equal(first.status.migratable, 1);

    const second = runRetirementMigration(db, { mode: 'drop', batchSize: 1, maxBatches: 1 });
    assert.equal(second.ok, true);
    assert.equal(second.retired.retired, true);
    assert.equal(tableExists(db, 'session_conversations'), false);
    assert.equal(canonicalTexts(db, ['legacy-a', 'legacy-b']).length, 3);
    assert.equal(retirementStatus(db).retired, true);
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('automatic retirement quarantines malformed legacy blobs and still migrates valid rows', () => {
  const { dir, dbPath } = makeDb();
  try {
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE session_conversations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ctm_session_id TEXT NOT NULL UNIQUE,
        messages TEXT NOT NULL DEFAULT '[]',
        imported_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
    `);
    db.prepare('INSERT INTO session_conversations (ctm_session_id, messages) VALUES (?, ?)')
      .run('bad-legacy', '[{"role":"user","text":');
    db.prepare('INSERT INTO session_conversations (ctm_session_id, messages) VALUES (?, ?)')
      .run('good-legacy', JSON.stringify([{ role: 'user', text: 'survives' }]));

    const result = runRetirementMigration(db, { mode: 'drop', batchSize: 10, maxBatches: 10 });
    assert.equal(result.ok, true);
    assert.equal(result.retired.retired, false);
    assert.equal(result.status.tableExists, true);
    assert.equal(result.status.remaining, 1);
    assert.equal(result.status.migratable, 0);
    assert.deepEqual(canonicalTexts(db, ['good-legacy']), ['survives']);
    assert.match(
      db.prepare('SELECT retirement_error FROM session_conversations WHERE ctm_session_id = ?').get('bad-legacy').retirement_error,
      /^json_parse:/
    );
    assert.equal(
      db.prepare("SELECT value FROM settings WHERE key = 'session_conversations.retirement.status'").get()?.value,
      'blocked'
    );
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
