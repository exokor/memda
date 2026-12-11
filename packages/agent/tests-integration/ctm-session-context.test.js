'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const {
  addMemorySummariesToContextPack,
  backfillCtmSessionMessages,
  buildContextPack,
  getCtmDbHealth,
  getCtmSessionContext,
  renderContextMarkdown,
  searchCtmSessions,
} = require('../memory/ctm-session-context');
const { estimateTokens } = require('../context/token-counter');
// The FINAL model-facing projection contracts, registered here so the
// coverage needs no new `.test.js` entry (see the helper's own header).
const { registerMemoryModelProjectionContracts } = require('./helpers/memory-model-projection-contracts');
const {
  commitConversationBatchV2,
  ensureConversationStoreV2,
} = require('@memda/ctm/lib/conversation-store-v2');

function makeDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ctm-context-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE ctm_sessions (
      id TEXT PRIMARY KEY,
      provider TEXT DEFAULT 'claude',
      project_path TEXT DEFAULT '',
      cwd TEXT DEFAULT '',
      title TEXT DEFAULT '',
      user_renamed INTEGER DEFAULT 0,
      starred INTEGER DEFAULT 0,
      created_at TEXT DEFAULT '',
      updated_at TEXT DEFAULT ''
    );
    CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY,
      ctm_session_id TEXT,
      provider TEXT DEFAULT 'claude',
      project_path TEXT DEFAULT '',
      jsonl_path TEXT DEFAULT '',
      first_message TEXT DEFAULT '',
      file_size INTEGER DEFAULT 0,
      modified_at TEXT DEFAULT '',
      hostname TEXT DEFAULT '',
      model TEXT DEFAULT '',
      git_branch TEXT DEFAULT '',
      user_msg_count INTEGER DEFAULT 0,
      slug TEXT DEFAULT '',
      created_at TEXT DEFAULT '',
      updated_at TEXT DEFAULT ''
    );
    CREATE TABLE session_conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ctm_session_id TEXT NOT NULL UNIQUE,
      project_path TEXT,
      messages TEXT NOT NULL DEFAULT '[]',
      user_msg_count INTEGER DEFAULT 0,
      assistant_msg_count INTEGER DEFAULT 0,
      title TEXT,
      first_message TEXT,
      git_branch TEXT,
      file_size INTEGER DEFAULT 0,
      session_created_at TEXT,
      imported_at TEXT DEFAULT ''
    );
    CREATE TABLE session_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ctm_session_id TEXT NOT NULL,
      message_index INTEGER NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT,
      UNIQUE(ctm_session_id, message_index)
    );
    CREATE VIRTUAL TABLE session_messages_fts USING fts5(
      content,
      content='', contentless_delete=1, tokenize='porter unicode61'
    );
  `);
  ensureConversationStoreV2(db);
  return { db, dbPath, dir };
}

function seedSession(db, { messageIndex = true, v2 = true } = {}) {
  db.prepare(`
    INSERT INTO ctm_sessions (id, provider, project_path, cwd, title, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    'ctm-1',
    'claude',
    '/repo',
    '/repo',
    'OAuth callback fix',
    '2026-04-30 10:00:00',
    '2026-04-30 10:20:00',
  );
  db.prepare(`
    INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, project_path, first_message, modified_at, model, git_branch)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'agent-1',
    'ctm-1',
    'claude',
    '/repo',
    'Fix the OAuth callback bug',
    '2026-04-30 10:19:00',
    'opus',
    'bug/oauth',
  );

  const messages = [
    { role: 'user', timestamp: '2026-04-30T10:00:00.000Z', content: 'Fix the OAuth callback bug in the CTM login flow.' },
    { role: 'assistant', timestamp: '2026-04-30T10:01:00.000Z', content: 'I found the callback route and added state validation.' },
    { role: 'assistant', timestamp: '2026-04-30T10:01:05.000Z', content: 'I found the callback route and added state validation.' },
    { role: 'user', timestamp: '2026-04-30T10:02:00.000Z', content: 'Also check if this was attempted before.' },
  ];
  db.prepare(`
    INSERT INTO session_conversations
      (ctm_session_id, project_path, messages, user_msg_count, assistant_msg_count, title, first_message, git_branch, session_created_at, imported_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'agent-1',
    '/repo',
    JSON.stringify(messages),
    2,
    2,
    'OAuth callback fix',
    'Fix the OAuth callback bug',
    'bug/oauth',
    '2026-04-30 10:00:00',
    '2026-04-30 10:03:00',
  );

  if (messageIndex) {
    const insertMsg = db.prepare(`
      INSERT INTO session_messages (ctm_session_id, message_index, role, content, created_at)
      VALUES (?, ?, ?, ?, ?)
    `);
    const insertFts = db.prepare('INSERT INTO session_messages_fts(rowid, content) VALUES (?, ?)');
    for (let i = 0; i < messages.length; i += 1) {
      const msg = messages[i];
      const info = insertMsg.run('agent-1', i, msg.role, msg.content, msg.timestamp);
      insertFts.run(info.lastInsertRowid, msg.content);
    }
  }
  if (v2) {
    commitConversationBatchV2(db, {
      items: messages.map((msg, index) => ({
        stableKey: `seed-${index}`,
        sessionId: 'ctm-1',
        turnId: `turn-${Math.floor(index / 2)}`,
        kind: msg.role === 'user' ? 'user_prompt' : 'assistant_final',
        provenance: msg.role === 'user' ? 'human' : '',
        text: msg.content,
        provider: 'claude',
        model: msg.role === 'assistant' ? 'opus' : null,
        createdAtMs: Date.parse(msg.timestamp),
        positionKey: String(index).padStart(8, '0'),
      })),
      cursor: {
        sourceId: 'claude:ctm-1', provider: 'claude', sourceFingerprint: 'seed-v2',
        byteOffset: messages.length, sourceSize: messages.length, parserVersion: 1,
      },
    });
  }
}

test('searchCtmSessions serves cached CTM session messages and dedupes same content', () => {
  const { db, dir } = makeDb();
  try {
    seedSession(db);
    const result = searchCtmSessions({ query: 'OAuth callback state validation', limit: 10, db });
    assert.equal(result.ok, true);
    assert.equal(result.source, 'ctm-db');
    assert.ok(result.results.length >= 1);
    assert.equal(result.results[0].session_id, 'ctm-1');
    assert.equal(result.results[0].agent_session_id, 'agent-1');
    assert.match(result.results[0].snippet, /callback/i);

    const validationMatches = result.results.filter((item) => /state validation/i.test(item.snippet));
    assert.equal(validationMatches.length, 1);
    assert.ok(validationMatches[0].provenance?.length >= 2);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CTM memory search and context use v2 exclusively when the clean-room store exists', () => {
  const { db, dir } = makeDb();
  try {
    seedSession(db, { v2: false });
    commitConversationBatchV2(db, {
      items: [
        {
          stableKey: 'v2-user', sessionId: 'ctm-1', turnId: 'turn-v2',
          kind: 'user_prompt', provenance: 'human', text: 'VISIBLE_V2_PROMPT', provider: 'claude', model: null,
          createdAtMs: 1_000, positionKey: '0001',
        },
        {
          stableKey: 'v2-final', sessionId: 'ctm-1', turnId: 'turn-v2',
          kind: 'assistant_final', text: 'VISIBLE_V2_FINAL', provider: 'claude', model: 'opus',
          createdAtMs: 2_000, positionKey: '0002',
        },
      ],
      cursor: {
        sourceId: 'claude:ctm-1', provider: 'claude', sourceFingerprint: 'v2-fp',
        byteOffset: 2, sourceSize: 2, parserVersion: 1,
      },
    });
    db.prepare(`
      INSERT INTO session_messages(ctm_session_id,message_index,role,content,created_at)
      VALUES ('ctm-1',99,'system','LEGACY_TOOL_CONTEXT_CANARY','')
    `).run();

    const search = searchCtmSessions({ query: 'VISIBLE_V2_FINAL', db });
    assert.equal(search.results.some((row) => String(row.snippet).includes('VISIBLE_V2_FINAL')), true);
    assert.equal(searchCtmSessions({ query: 'LEGACY_TOOL_CONTEXT_CANARY', db }).results.length, 0);

    const context = getCtmSessionContext({
      session_id: 'ctm-1', db, include_raw: true, payload_byte_limit: 4096,
    });
    assert.deepEqual(context.messages.map((message) => [message.role, message.content]), [
      ['user', 'VISIBLE_V2_PROMPT'],
      ['assistant', 'VISIBLE_V2_FINAL'],
    ]);
    assert.equal(JSON.stringify(context).includes('LEGACY_TOOL_CONTEXT_CANARY'), false);
    assert.equal(JSON.stringify(context).includes('tool_calls'), false);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ctm session context reports schema read failures distinctly from missing tables', () => {
  const brokenDb = {
    prepare() {
      throw new Error('disk I/O error');
    },
  };

  const search = searchCtmSessions({ query: 'blank tab', db: brokenDb });
  assert.equal(search.ok, false);
  assert.equal(search.reason, 'ctm_db_schema_read_failed');
  assert.match(search.error, /disk I\/O error/);

  const health = getCtmDbHealth({ db: brokenDb });
  assert.equal(health.ok, false);
  assert.equal(health.reason, 'ctm_db_schema_read_failed');
  assert.match(health.error, /disk I\/O error/);
});

test('CTM health derives the v2 external-content FTS count from its base table', () => {
  const { db, dir } = makeDb();
  try {
    commitConversationBatchV2(db, {
      items: [{
        stableKey: 'health-one', sessionId: 'ctm-health', turnId: 'turn-health',
        kind: 'user_prompt', provenance: 'human', text: 'one', provider: 'claude', model: null,
        createdAtMs: 1, positionKey: '0001',
      }],
      cursor: {
        sourceId: 'health', provider: 'claude', sourceFingerprint: 'health-fp',
        byteOffset: 1, sourceSize: 1, parserVersion: 1,
      },
    });
    const originalPrepare = db.prepare.bind(db);
    const sql = [];
    db.prepare = (statement) => {
      sql.push(String(statement));
      return originalPrepare(statement);
    };
    const health = getCtmDbHealth({ db });
    assert.equal(health.table_counts.conversation_text_items_v2, 1);
    assert.equal(health.table_counts.conversation_text_fts_v2, 1);
    assert.equal(sql.some((statement) => /COUNT\(\*\).*conversation_text_fts_v2/i.test(statement)), false);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ctm db health reports locked databases as a typed degraded state', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ctm-locked-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const setupDb = new Database(dbPath);
  setupDb.pragma('journal_mode = DELETE');
  setupDb.exec(`
    CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, title TEXT DEFAULT '');
  `);
  setupDb.close();

  const locker = new Database(dbPath);
  locker.pragma('busy_timeout = 0');
  locker.exec('BEGIN EXCLUSIVE');

  try {
    // No shrunk busy budget. Dropping `busyTimeoutMs` uses the production
    // default `busyTimeoutMs = 2500` (memory/ctm-session-context.js:80, applied
    // to `pragma busy_timeout` at :88-89) — longer than the 20 ms literal. The
    // competitor cannot win either way: the exclusive lock above is released
    // only in this block's `finally`, so SQLITE_BUSY is the only outcome.
    const health = getCtmDbHealth({ dbPath, fallback: false, env: {} });
    assert.equal(health.ok, false);
    assert.equal(health.reason, 'ctm_db_locked');
    assert.match(health.error, /locked|busy/i);
  } finally {
    try { locker.exec('ROLLBACK'); } catch {}
    locker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ctm session context refuses direct SQLite fallback inside CTM process role', () => {
  const result = getCtmDbHealth({
    env: {
      CTM_PROCESS_ROLE: 'ctm-server',
      HOME: os.tmpdir(),
    },
    fallback: false,
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'ctm_db_direct_read_blocked');
  assert.match(result.error, /pass the CTM-owned db handle/i);
});

test('ctm session context accepts CTM-owned db handles inside CTM process role', () => {
  const fakeDb = {
    prepare(sql) {
      assert.match(sql, /sqlite_master/);
      return { all: () => [] };
    },
  };

  const result = getCtmDbHealth({
    db: fakeDb,
    env: {
      CTM_PROCESS_ROLE: 'ctm-server',
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'ctm_session_tables_missing');
});

test('ctm db health falls back from an unhealthy configured DB to the Memda cache candidate', () => {
  const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ctm-bad-'));
  const badPath = path.join(badDir, 'task-manager.db');
  const badDb = new Database(badPath);
  badDb.exec('CREATE TABLE unrelated (id TEXT PRIMARY KEY)');
  badDb.close();

  const { db, dir } = makeDb();
  try {
    const health = getCtmDbHealth({
      env: {
        CTM_DB_PATH: badPath,
        MEMDA_DEV_DIR: dir,
        HOME: path.join(dir, 'home'),
      },
    });
    assert.equal(health.ok, true);
    assert.equal(health.active_source, 'memda-dev-db');
    assert.equal(health.fallback_used, true);
    assert.equal(health.attempts[0].reason, 'ctm_session_tables_missing');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(badDir, { recursive: true, force: true });
  }
});

test('searchCtmSessions ignores legacy rows and searches v2 FTS', () => {
  const { db, dir } = makeDb();
  try {
    seedSession(db, { messageIndex: false });
    addMessageRows(db, 'agent-1', [
      { role: 'user', text: 'Fix the OAuth callback bug in the CTM login flow.', timestamp: '2026-04-30T10:00:00.000Z' },
      { role: 'assistant', text: 'I found the callback route and added state validation.', timestamp: '2026-04-30T10:01:00.000Z' },
    ]);
    const result = searchCtmSessions({ query: 'state validation', limit: 10, db });
    assert.equal(result.ok, true);
    assert.ok(result.results.length >= 1);
    assert.equal(result.results[0].session_id, 'ctm-1');
    assert.equal(result.results[0].source_table, 'conversation_text_fts_v2');
    assert.match(result.results[0].snippet, /state validation/i);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('backfillCtmSessionMessages reports the retired rebuild path', () => {
  const { db, dir } = makeDb();
  try {
    seedSession(db, { messageIndex: false });
    const dryRun = backfillCtmSessionMessages({ db, dry_run: true, limit: 10 });
    assert.equal(dryRun.ok, true);
    assert.equal(dryRun.planned_sessions, 0);
    assert.equal(dryRun.reason, 'retired_use_ctm_session_conversations_retirement');

    const write = backfillCtmSessionMessages({ db, limit: 10, allow_write: true });
    assert.equal(write.ok, true);
    assert.equal(write.planned_sessions, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM session_messages').get().count, 0);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('getCtmSessionContext maps CTM IDs to bounded cached agent conversation pages', () => {
  const { db, dir } = makeDb();
  try {
    seedSession(db);
    addMessageRows(db, 'agent-1', [
      { role: 'user', text: 'Fix the OAuth callback bug in the CTM login flow.', timestamp: '2026-04-30T10:00:00.000Z' },
      { role: 'assistant', text: 'I found the callback route and added state validation.', timestamp: '2026-04-30T10:01:00.000Z' },
      { role: 'user', text: 'Also check if this was attempted before.', timestamp: '2026-04-30T10:02:00.000Z' },
    ]);
    const result = getCtmSessionContext({ session_id: 'ctm-1', limit: 0, db });
    assert.equal(result.ok, true);
    assert.equal(result.source, 'ctm-db');
    assert.equal(result.transfer.full_context_supported, false);
    assert.equal(result.transfer.unbounded_reads_deprecated, true);
    assert.equal(result.transfer.jsonl_fallback_used, false);
    assert.equal(result.sessions.length, 1);
    assert.equal(result.sessions[0].session_id, 'ctm-1');
    assert.ok(result.sessions[0].conversation_ids.includes('ctm-1'));
    assert.equal(result.total_count, 3);
    assert.equal(result.messages.length, 3);
    assert.equal(result.messages[0].role, 'user');
    assert.match(result.messages.map((msg) => msg.content).join('\n'), /attempted before/);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// When CTM has written the faithful per-message rows, Memda reads them (not the retired blob)
// with the same shape and no re-embedding. A DB with no rows reports the context as unavailable.
function addMessageRows(db, conversationId, messages) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_message_rows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ctm_session_id TEXT NOT NULL,
      message_index INTEGER NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      timestamp TEXT,
      meta TEXT,
      source_id TEXT DEFAULT '',
      source_path TEXT DEFAULT '',
      source_provider TEXT DEFAULT '',
      source_seq INTEGER DEFAULT 0,
      byte_start INTEGER DEFAULT 0,
      byte_end INTEGER DEFAULT 0,
      event_hash TEXT DEFAULT '',
      message_uuid TEXT DEFAULT '',
      parent_uuid TEXT DEFAULT '',
      parser_version INTEGER DEFAULT 0,
      UNIQUE(ctm_session_id, message_index)
    );
  `);
  const ins = db.prepare('INSERT INTO session_message_rows (ctm_session_id, message_index, role, text, timestamp, meta) VALUES (?, ?, ?, ?, ?, ?)');
  messages.forEach((m, i) => ins.run(conversationId, i, m.role, m.text != null ? m.text : (m.content || ''), m.timestamp || '', JSON.stringify(m)));
}

test('getCtmSessionContext ignores legacy message rows when v2 is present', () => {
  const { db, dir } = makeDb();
  try {
    seedSession(db);
    // Rows hold DISTINCT content from the blob, proving the rows are the source (not the blob).
    addMessageRows(db, 'agent-1', [
      { role: 'user', text: 'ROW-SOURCED prompt about retries', timestamp: '2026-04-30T10:00:00.000Z' },
      { role: 'assistant', text: 'ROW-SOURCED answer with tool calls', timestamp: '2026-04-30T10:01:00.000Z' },
    ]);
    const result = getCtmSessionContext({ session_id: 'ctm-1', limit: 0, db });
    assert.equal(result.ok, true);
    assert.equal(result.transfer.served_from, 'conversation_text_items_v2');
    assert.equal(result.messages.length, 3);
    assert.doesNotMatch(result.messages.map((m) => m.content).join('\n'), /ROW-SOURCED/);
    assert.match(result.messages.map((m) => m.content).join('\n'), /attempted before/);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('getCtmSessionContext reports missing rows when no row store exists', () => {
  const { db, dir } = makeDb();
  try {
    seedSession(db, { v2: false });
    const result = getCtmSessionContext({ session_id: 'ctm-1', limit: 0, db });
    assert.equal(result.transfer.served_from, 'conversation_text_items_v2_missing');
    assert.equal(result.messages.length, 0);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('getCtmSessionContext makes legacy full reads bounded and cursor-continuable', () => {
  const { db, dir } = makeDb();
  try {
    db.prepare(`
      INSERT INTO ctm_sessions (id,provider,project_path,cwd,title,created_at,updated_at)
      VALUES ('ctm-bounded','claude','/repo','/repo','Bounded','2026-01-01','2026-01-01')
    `).run();
    const items = [];
    for (let turn = 0; turn < 40; turn += 1) {
      for (let index = 0; index < 2; index += 1) {
        items.push({
          stableKey: `bounded-${turn}-${index}`,
          sessionId: 'ctm-bounded',
          turnId: `turn-${turn}`,
          kind: index === 0 ? 'user_prompt' : 'assistant_final',
          provenance: index === 0 ? 'human' : '',
          text: `turn ${turn} ${index === 0 ? 'question' : 'answer'}`,
          provider: 'claude',
          model: index === 0 ? null : 'opus',
          createdAtMs: 10_000 + (turn * 2) + index,
          positionKey: String((turn * 2) + index).padStart(8, '0'),
        });
      }
    }
    commitConversationBatchV2(db, {
      items,
      cursor: {
        sourceId: 'claude:ctm-bounded', provider: 'claude', sourceFingerprint: 'bounded',
        byteOffset: items.length, sourceSize: items.length, parserVersion: 2,
      },
    });

    const first = getCtmSessionContext({
      session_id: 'ctm-bounded', limit: 0, db,
      cursor_secret: 'bounded-test-secret', byte_limit: 64 * 1024,
    });
    assert.equal(first.ok, true);
    assert.equal(first.messages.length, 40);
    assert.equal(first.has_more, true);
    assert.equal(typeof first.next_cursor, 'string');
    assert.equal(first.transfer.full_context_supported, false);
    assert.equal(first.transfer.unbounded_reads_deprecated, true);

    const second = getCtmSessionContext({
      session_id: 'ctm-bounded', cursor: first.next_cursor, db,
      cursor_secret: 'bounded-test-secret', byte_limit: 64 * 1024,
    });
    assert.equal(second.ok, true);
    assert.equal(second.messages.length, 40);
    assert.equal(second.has_more, false);
    assert.equal(new Set([...first.messages, ...second.messages].map((row) => row.stable_key)).size, 80);
    assert.ok(first.messages.every((row) => Number(row.order_key) >= 40));
    assert.ok(second.messages.every((row) => Number(row.order_key) < 40));

    const lowBudget = getCtmSessionContext({
      session_id: 'ctm-bounded', turn_limit: 20, db,
      cursor_secret: 'bounded-test-secret', byte_limit: 4096,
    });
    assert.equal(lowBudget.ok, true);
    assert.ok(lowBudget.messages.length > 0);
    assert.equal(lowBudget.has_more, true);
    assert.ok(lowBudget.encoded_bytes <= 4096);
    assert.equal(Buffer.byteLength(JSON.stringify(lowBudget), 'utf8'), lowBudget.encoded_bytes);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('getCtmSessionContext requires an explicit payload budget for include_raw', () => {
  const { db, dir } = makeDb();
  try {
    seedSession(db);
    const rejected = getCtmSessionContext({ session_id: 'ctm-1', include_raw: true, db });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.reason, 'payload_byte_limit_required');
    assert.deepEqual(rejected.messages, []);

    const bounded = getCtmSessionContext({
      session_id: 'ctm-1', include_raw: true, payload_byte_limit: 4096, db,
    });
    assert.equal(bounded.ok, true);
    assert.equal(bounded.transfer.raw_payloads_persisted, false);
    assert.equal(bounded.transfer.payload_byte_limit, 4096);
    assert.equal(JSON.stringify(bounded).includes('tool_calls'), false);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildContextPack selects sessions by task query and trims to a prompt-friendly pack', () => {
  const { db, dir } = makeDb();
  try {
    seedSession(db);
    const pack = buildContextPack({
      task: 'continue the OAuth callback bug fix',
      limit: 3,
      token_budget: 500,
      db,
    });
    assert.equal(pack.ok, true);
    assert.equal(pack.selected_session_ids[0], 'ctm-1');
    assert.equal(pack.transfer.served_from, 'conversation_text_items_v2');
    assert.match(pack.text, /Memda Session Context/);
    assert.match(pack.text, /OAuth callback/);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildContextPack spends its budget on curated summaries before raw rows', () => {
  const { db, dir } = makeDb();
  try {
    seedSession(db);
    addMessageRows(db, 'agent-1', [
      { role: 'user', text: `RAW-TRANSCRIPT ${'x'.repeat(5000)}`, timestamp: '2026-04-30T10:00:00.000Z' },
    ]);
    db.exec(`
      CREATE TABLE session_analyses (
        ctm_session_id TEXT PRIMARY KEY, project TEXT, title TEXT, category TEXT,
        topics TEXT, skills_used TEXT, complexity TEXT, summary TEXT, pattern TEXT,
        first_message TEXT, session_modified_at TEXT, analyzed_at TEXT,
        token_count INTEGER, message_count INTEGER, prompt_efficiency TEXT
      );
    `);
    db.prepare(`INSERT INTO session_analyses
      (ctm_session_id, title, summary, analyzed_at, topics, skills_used, prompt_efficiency)
      VALUES (?, ?, ?, ?, '[]', '[]', '{}')`)
      .run('ctm-1', 'OAuth outcome', 'Outcome-aware CTM analysis summary.', '2026-04-30T10:21:00.000Z');

    const pack = buildContextPack({
      session_ids: ['ctm-1'],
      token_budget: 180,
      db,
      memory_summaries: [
        { memory_type: 'coding_journal', session_id: 'agent-1', timestamp: '2026-04-30T10:20:00.000Z', content: 'Journal: state validation shipped.' },
        { memory_type: 'agent_diary', session_id: 'agent-1', timestamp: '2026-04-30T10:19:00.000Z', content: 'Diary: preserve nonce rationale.' },
      ],
    });

    // The LATEST authoritative state per lineage renders AHEAD of the historical
    // excerpts (the token trimmer protects the head), and an independent row with no `source` is
    // never collapsed away — the diary used to be lost here.
    assert.deepEqual(pack.summaries.map((item) => item.summary_type), ['coding_journal', 'agent_diary', 'session_analysis']);
    assert.ok(pack.text.indexOf('## Prior Session Summaries') < pack.text.indexOf('## Messages'));
    assert.match(pack.text, /Outcome-aware CTM analysis summary/);
    // The analysis excerpt is presented as HISTORICAL evidence, never as the current head.
    assert.match(pack.text, /^### historical \| session_analysis \| ctm-1 \| 2026-04-30T10:21:00\.000Z$/m);
    assert.match(pack.text, /state validation shipped/);
    assert.doesNotMatch(pack.text, /RAW-TRANSCRIPT/, 'raw rows yield after curated summaries exhaust the budget');
    assert.equal(pack.transfer.truncated, true);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('context pack enforces small token budgets on adversarial rows and merged summaries', () => {
  const { db, dir } = makeDb();
  try {
    seedSession(db);
    const adversarial = '!@#$%^&*(){}[] 5e55efc0-5e55-4359-83af-25bacb2127fb const{x=>x}; '.repeat(200);
    addMessageRows(db, 'ctm-1', [
      { role: 'user', text: adversarial, timestamp: '2026-04-30T10:00:00.000Z' },
    ]);
    const pack = buildContextPack({
      session_ids: ['ctm-1'], token_budget: 16, mode: 'full', db,
    });
    assert.ok(estimateTokens(pack.text) <= 16, `base pack used ${estimateTokens(pack.text)} tokens`);

    const merged = addMemorySummariesToContextPack(pack, [{
      memory_type: 'coding_journal', session_id: 'ctm-1', content: adversarial,
    }], { token_budget: 16, mode: 'full' });
    assert.ok(estimateTokens(merged.text) <= 16, `merged pack used ${estimateTokens(merged.text)} tokens`);
    assert.match(merged.text, /^# Memda Session Context/);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =============================================================================================
// A session whose
// ingest cursors are ONLY `peer-sync:<origin>:<session>` rows was replicated here from `<origin>`, so
// the reader labels it `replica_origin` and the shared pool
// (packages/ctm/lib/session-context-locator.js) serves this machine's copy only when
// `<origin>` is unreachable.
// =============================================================================================

/** One session's items committed under an explicitly chosen ingest cursor. */
function seedSessionItems(db, sessionId, text, cursorSourceId) {
  db.prepare(`
    INSERT OR REPLACE INTO ctm_sessions (id, provider, project_path, cwd, title, created_at, updated_at)
    VALUES (?, 'claude', '/repo', '/repo', ?, '2026-05-01 10:00:00', '2026-05-01 10:05:00')
  `).run(sessionId, `title ${sessionId}`);
  commitConversationBatchV2(db, {
    items: [
      {
        stableKey: `${sessionId}-a`, sessionId, turnId: `turn-${sessionId}`, kind: 'user_prompt',
        provenance: 'human', text, provider: 'claude', model: null,
        createdAtMs: 1_000, positionKey: '0001',
      },
      {
        stableKey: `${sessionId}-b`, sessionId, turnId: `turn-${sessionId}`, kind: 'assistant_final',
        text: `${text} — answered`, provider: 'claude', model: 'opus',
        createdAtMs: 2_000, positionKey: '0002',
      },
    ],
    cursor: {
      sourceId: cursorSourceId, provider: 'claude', sourceFingerprint: `fp-${sessionId}`,
      byteOffset: 2, sourceSize: 2, parserVersion: 1,
    },
  });
}

/** A second cursor row, exactly as lib/conversation-sync.js:262-268 writes it. */
function addCursorRow(db, sourceId) {
  db.prepare(`
    INSERT OR REPLACE INTO conversation_ingest_cursor_v2
      (source_id, provider, source_fingerprint, byte_offset, source_size, parser_version, accepted_digest, updated_at_ms)
    VALUES (?, 'claude', 'peer-sync', 2, 2, 1, x'00', 1)
  `).run(sourceId);
}

test('reader: replica_origin names the origin machine for peer-sync-only cursors', () => {
  const { db, dir } = makeDb();
  try {
    // Replicated from hub-1: the ONLY cursor is the synthetic peer-sync row.
    seedSessionItems(db, 'ctm-replica', 'replicaprobe alpha from the peer machine', 'peer-sync:hub-1:ctm-replica');
    // Ingested here (claude cursor) — and ALSO carried as a peer copy: the local cursor wins.
    seedSessionItems(db, 'ctm-own', 'ownprobe alpha from this machine', 'claude:ctm-own');
    addCursorRow(db, 'peer-sync:hub-1:ctm-own');

    const replica = getCtmSessionContext({ session_id: 'ctm-replica', limit: 0, db });
    assert.equal(replica.sessions.length, 1);
    assert.equal(replica.sessions[0].replica_origin, 'hub-1', 'sessions[] names the origin machine');
    const replicaSearch = searchCtmSessions({ query: 'replicaprobe alpha', db });
    assert.ok(replicaSearch.results.length >= 1);
    assert.deepEqual([...new Set(replicaSearch.results.map((row) => row.session_id))], ['ctm-replica']);
    assert.deepEqual([...new Set(replicaSearch.results.map((row) => row.replica_origin))], ['hub-1'],
      'search rows name the origin machine');

    // A non-peer cursor proves this machine ingested the session itself, whatever else is present.
    assert.equal(getCtmSessionContext({ session_id: 'ctm-own', limit: 0, db }).sessions[0].replica_origin, '');
    assert.equal(searchCtmSessions({ query: 'ownprobe alpha', db }).results[0].replica_origin, '');

    // The state of every machine today: no cursor table at all ⇒ ''.
    db.exec('DROP TABLE conversation_ingest_cursor_v2');
    assert.equal(getCtmSessionContext({ session_id: 'ctm-replica', limit: 0, db }).sessions[0].replica_origin, '');
    assert.equal(searchCtmSessions({ query: 'replicaprobe alpha', db }).results[0].replica_origin, '');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reader: ONE cursor read per call, whatever the number of sessions or rows', () => {
  const { db, dir } = makeDb();
  try {
    seedSessionItems(db, 'ctm-replica', 'onequeryprobe alpha', 'peer-sync:hub-1:ctm-replica');
    addCursorRow(db, 'claude:ctm-replica-2');
    const originalPrepare = db.prepare.bind(db);
    const cursorReads = [];
    db.prepare = (statement) => {
      if (/FROM\s+conversation_ingest_cursor_v2/i.test(String(statement))) cursorReads.push(String(statement));
      return originalPrepare(statement);
    };
    getCtmSessionContext({ session_id: 'ctm-replica', limit: 0, db });
    searchCtmSessions({ query: 'onequeryprobe alpha', db });
    assert.equal(cursorReads.length, 2, 'one cursor read for the context call, one for the search call');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =============================================================================================
// CTM discovery is TASK STATE, and the state summary has to survive a bounded pack.
// =============================================================================================

test('session discovery keeps only durable conversational kinds before the rank limit', () => {
  const { db, dir } = makeDb();
  try {
    seedSession(db, { v2: false });
    const items = [];
    let position = 0;
    const push = (kind, text, provenance = '') => {
      position += 1;
      items.push({
        stableKey: `discov-${position}`, sessionId: 'ctm-1', turnId: `turn-${position}`, kind,
        provenance, text, provider: 'claude', model: null, createdAtMs: position * 1000,
        positionKey: String(position).padStart(8, '0'),
      });
    };
    // 30 non-durable rows that match the query hard, ranked ahead of the conversational rows.
    for (let index = 0; index < 30; index += 1) push('context_note', `discovprobe context note ${index}`, 'skill_load');
    for (let index = 0; index < 5; index += 1) push('assistant_reasoning', `discovprobe reasoning ${index}`);
    push('user_prompt', 'discovprobe user asks the real thing', 'human');
    push('assistant_final', 'discovprobe final answer');
    commitConversationBatchV2(db, {
      items,
      cursor: {
        sourceId: 'claude:ctm-1', provider: 'claude', sourceFingerprint: 'discov-discovery',
        byteOffset: items.length, sourceSize: items.length, parserVersion: 1,
      },
    });

    const result = searchCtmSessions({ query: 'discovprobe', limit: 5, db });
    assert.equal(result.ok, true);
    const kinds = result.results.map((item) => item.role);
    assert.ok(result.results.length >= 1, 'the durable rows are found');
    assert.ok(result.results.some((item) => /user asks the real thing/.test(item.snippet)), 'user_prompt survives');
    assert.ok(result.results.some((item) => /final answer/.test(item.snippet)), 'assistant_final survives');
    assert.equal(result.results.some((item) => /context note|reasoning/.test(item.snippet)), false,
      'context notes / reasoning / skill envelopes are never discovery state');
    assert.ok(kinds.every((role) => role === 'user' || role === 'assistant'));
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the latest state summary survives a bounded pack, ahead of the historical excerpts', () => {
  const { db, dir } = makeDb();
  try {
    seedSession(db);
    db.exec(`
      CREATE TABLE session_analyses (
        ctm_session_id TEXT PRIMARY KEY, project TEXT, title TEXT, category TEXT,
        topics TEXT, skills_used TEXT, complexity TEXT, summary TEXT, pattern TEXT,
        first_message TEXT, session_modified_at TEXT, analyzed_at TEXT,
        token_count INTEGER, message_count INTEGER, prompt_efficiency TEXT
      );
    `);
    db.prepare(`INSERT INTO session_analyses
      (ctm_session_id, title, summary, analyzed_at, topics, skills_used, prompt_efficiency)
      VALUES (?, ?, ?, ?, '[]', '[]', '{}')`)
      .run('ctm-1', 'Historical outcome', 'Historical analysis excerpt that is dropped under pressure.', '2026-04-30T10:00:00.000Z');

    const pack = buildContextPack({
      session_ids: ['ctm-1'],
      token_budget: 150,
      db,
      memory_summaries: [
        { memory_type: 'coding_journal', session_id: 'agent-1', source: 'memda-coding', agent: 'codex', cwd: '/repo', branch: 'main', timestamp: '2026-04-30T10:30:00.000Z', content: 'Journal: the newest state of the work.' },
        { memory_type: 'agent_diary', session_id: 'agent-1', source: 'memda-diary', agent: 'codex', cwd: '/repo', branch: 'main', timestamp: '2026-04-30T10:20:00.000Z', content: 'Diary: an earlier state of the same lineage.' },
        // A legitimately SELECTED distinct lineage: same selected CTM session, different agent/cwd/
        // branch. The alias filter is never weakened — a row for an unselected session stays refused.
        { memory_type: 'coding_journal', session_id: 'agent-1', source: 'memda-coding', agent: 'claude', cwd: '/other', branch: 'feature', timestamp: '2026-04-30T10:10:00.000Z', content: 'Journal: a different lineage is a different state.' },
      ],
    });

    assert.equal(pack.ok, true);
    const types = pack.summaries.map((item) => item.summary_type);
    // The three lineage states come first, NEWEST first, and the historical analysis never displaces
    // one of them (it may itself be dropped by the bound — it is the excerpt, not the state).
    assert.deepEqual(types.slice(0, 3), ['coding_journal', 'agent_diary', 'coding_journal']);
    assert.ok(types.lastIndexOf('session_analysis') === -1 || types.lastIndexOf('session_analysis') === types.length - 1);
    assert.match(pack.text, /the newest state of the work/);
    assert.match(pack.text, /an earlier state of the same lineage/);
    assert.match(pack.text, /a different lineage is a different state/);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =============================================================================================
// The audited case:
// ONE proved logical session came back as a completed provider-id diary AND an older blocked CTM-id
// hand-off, both as current heads. CTM's own bundle resolution (ctm_sessions.id <->
// agent_sessions.agent_session_id, below) proves the ids belong together; the pack must canonicalize
// through THAT map — never titles/cwd similarity — and the MCP-side add-on merge must apply the same
// map after the pack crossed CTM HTTP -> Memda MCP as JSON.
// =============================================================================================

const DIARY_LINEAGE = Object.freeze({
  memory_type: 'agent_diary', source: 'memda-diary', agent: 'codex', cwd: '/repo', branch: 'main',
});
const blockedDiary = () => ({
  ...DIARY_LINEAGE, session_id: 'ctm-1', timestamp: '2026-04-30T10:00:00.000Z',
  content: 'Blocked: waiting on the callback owner.',
});
const completedDiary = () => ({
  ...DIARY_LINEAGE, session_id: 'agent-1', timestamp: '2026-04-30T11:00:00.000Z',
  content: 'Completed: callback fix shipped.',
});
// Journal/diary STATE rows — an analysis/excerpt is never a head.
const STATE_TYPES = new Set(['agent_diary', 'coding_journal']);
const stateHeads = (pack) => pack.summaries.filter((item) => STATE_TYPES.has(item.summary_type));

test('a completed provider-id state replaces the older CTM-id hand-off of the SAME proved lineage', () => {
  const { db, dir } = makeDb();
  try {
    seedSession(db);
    const pack = buildContextPack({
      session_ids: ['ctm-1'],
      token_budget: 4000,
      db,
      memory_summaries: [blockedDiary(), completedDiary()],
    });
    assert.equal(pack.ok, true);
    // CTM proved exactly these ids for this bundle, so the pack carries that map...
    assert.deepEqual(pack.session_aliases, {
      version: 1, pairs: [['agent-1', 'ctm-1'], ['ctm-1', 'ctm-1']], reason: null,
    });
    // ...and the merge used it: ONE lineage, ONE current head.
    assert.equal(stateHeads(pack).length, 1);
    assert.equal(stateHeads(pack)[0].content, 'Completed: callback fix shipped.');
    assert.equal(stateHeads(pack)[0].session_id, 'agent-1', 'identity is used for grouping only');
    assert.match(pack.text, /Completed: callback fix shipped/);
    assert.doesNotMatch(pack.text, /Blocked: waiting on the callback owner/);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the proved map survives JSON across CTM HTTP -> Memda MCP for the add-on merge', () => {
  const { db, dir } = makeDb();
  try {
    seedSession(db);
    // The pack as the MCP process receives it: plain JSON, no in-process state to lean on.
    const first = JSON.parse(JSON.stringify(buildContextPack({
      session_ids: ['ctm-1'], token_budget: 4000, db, memory_summaries: [completedDiary()],
    })));
    assert.deepEqual(first.session_aliases, {
      version: 1, pairs: [['agent-1', 'ctm-1'], ['ctm-1', 'ctm-1']], reason: null,
    });
    const merged = addMemorySummariesToContextPack(first, [blockedDiary()]);
    assert.equal(stateHeads(merged).length, 1, 'a WeakMap-only map would have lost the identity here');
    assert.equal(stateHeads(merged)[0].content, 'Completed: callback fix shipped.');

    // The REVERSE existing/incoming order answers identically.
    const second = JSON.parse(JSON.stringify(buildContextPack({
      session_ids: ['ctm-1'], token_budget: 4000, db, memory_summaries: [blockedDiary()],
    })));
    const mergedSecond = addMemorySummariesToContextPack(second, [completedDiary()]);
    assert.equal(stateHeads(mergedSecond).length, 1);
    assert.equal(stateHeads(mergedSecond)[0].content, 'Completed: callback fix shipped.');

    // A pack from a CTM that never sent the field keeps the earlier behavior exactly.
    const legacy = JSON.parse(JSON.stringify(second));
    delete legacy.session_aliases;
    assert.equal(stateHeads(addMemorySummariesToContextPack(legacy, [completedDiary()])).length, 2,
      'without a proved map the two sessions stay two lineages');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('canonicalization never collapses a differing source/agent/cwd/branch', () => {
  const { db, dir } = makeDb();
  try {
    seedSession(db);
    const variant = (overrides) => ({
      ...DIARY_LINEAGE, session_id: 'agent-1', timestamp: '2026-04-30T12:00:00.000Z',
      content: 'variant', ...overrides,
    });
    const pack = buildContextPack({
      session_ids: ['ctm-1'],
      token_budget: 8000,
      db,
      memory_summaries: [
        blockedDiary(),
        completedDiary(),
        variant({ content: 'other agent', agent: 'claude' }),
        variant({ content: 'other cwd', cwd: '/other' }),
        variant({ content: 'other branch', branch: 'feature' }),
        variant({ content: 'other source', memory_type: 'coding_journal', source: 'memda-coding' }),
      ],
    });
    assert.deepEqual(
      stateHeads(pack).map((item) => item.content).sort(),
      ['Completed: callback fix shipped.', 'other agent', 'other branch', 'other cwd', 'other source'],
      'only the shared lineage folds; every other dimension stays a distinct current state',
    );
    assert.equal(pack.summaries.some((item) => item.content === 'Blocked: waiting on the callback owner.'), false);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a caller-supplied session_aliases argument is NOT part of the input contract', () => {
  const { db, dir } = makeDb();
  try {
    seedSession(db);
    const pack = buildContextPack({
      session_ids: ['ctm-1'],
      token_budget: 4000,
      db,
      // A hostile argument that would FORBID the fold if it were ever read as authority.
      session_aliases: { version: 1, pairs: [], reason: 'alias_conflict' },
      memory_summaries: [blockedDiary(), completedDiary()],
    });
    assert.equal(stateHeads(pack).length, 1, 'the proved CTM map decided, not the tool argument');
    assert.deepEqual(pack.session_aliases, {
      version: 1, pairs: [['agent-1', 'ctm-1'], ['ctm-1', 'ctm-1']], reason: null,
    });
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =============================================================================================
// An empty hidden-reasoning envelope is ARCHIVAL data (the durable truth of
// `reasoning_hidden` is "nothing to show"), so it must not spend model-facing budget or render a
// header with no body. The raw paged read keeps the row, its count and its cursor semantics.
// =============================================================================================

test('an empty hidden envelope is dropped from the model pack but kept by the paged read', () => {
  const { db, dir } = makeDb();
  try {
    db.prepare(`
      INSERT INTO ctm_sessions (id,provider,project_path,cwd,title,created_at,updated_at)
      VALUES ('ctm-hidden','claude','/repo','/repo','Hidden','2026-05-01','2026-05-01')
    `).run();
    const items = [
      { stableKey: 'hidden-0', sessionId: 'ctm-hidden', turnId: 'turn-hidden', kind: 'reasoning_hidden', text: '', provenance: '', provider: 'claude', model: null, createdAtMs: 1_000, positionKey: '00000001' },
      { stableKey: 'hidden-1', sessionId: 'ctm-hidden', turnId: 'turn-hidden', kind: 'user_prompt', text: 'HIDDENPROBE the real question', provenance: 'human', provider: 'claude', model: null, createdAtMs: 2_000, positionKey: '00000002' },
      { stableKey: 'hidden-2', sessionId: 'ctm-hidden', turnId: 'turn-hidden', kind: 'assistant_final', text: 'HIDDENPROBE the real answer', provenance: '', provider: 'claude', model: 'opus', createdAtMs: 3_000, positionKey: '00000003' },
    ];
    commitConversationBatchV2(db, {
      items,
      cursor: {
        sourceId: 'claude:ctm-hidden', provider: 'claude', sourceFingerprint: 'hidden-fixture',
        byteOffset: items.length, sourceSize: items.length, parserVersion: 1,
      },
    });

    // The RAW paged read is unchanged: the hidden row is present, counted, and cursored.
    const raw = getCtmSessionContext({ session_id: 'ctm-hidden', limit: 0, db });
    assert.equal(raw.ok, true);
    assert.equal(raw.messages.length, 3);
    assert.equal(raw.count, 3);
    assert.equal(raw.total_count, 3);
    assert.equal(raw.messages.filter((message) => message.kind === 'reasoning_hidden' && message.content === '').length, 1);

    // The MODEL-facing pack drops it: no empty header, and the budget is spent on real content.
    const pack = buildContextPack({ session_ids: ['ctm-hidden'], token_budget: 120, db });
    assert.equal(pack.ok, true);
    assert.equal(pack.messages.length, 2);
    assert.equal(pack.messages.some((message) => !message.content.trim()), false);
    assert.match(pack.text, /HIDDENPROBE the real question/);
    assert.match(pack.text, /HIDDENPROBE the real answer/);
    const lines = pack.text.split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      if (!lines[index].startsWith('### ')) continue;
      assert.ok(String(lines[index + 1] || '').trim().length > 0, `rendered header without a body: ${lines[index]}`);
    }

    // Direct formatting of a RAW context obeys the same rule (it is the pack projection and the
    // renderer that filter — the raw rows above are untouched).
    const rendered = renderContextMarkdown({
      messages: [{ role: 'assistant', session_id: 'ctm-hidden', content: '   ' }],
    });
    assert.doesNotMatch(rendered, /### assistant/);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =============================================================================================
// An OVERSIZED turn is a known missing-data notice (`rowToEnvelope` NULLs the text past
// the inline byte budget), not empty hidden reasoning. It must stay in the model pack and render as
// exactly ONE bounded, fixed-format notice — while a truly empty hidden envelope stays absent.
// =============================================================================================

test('an oversized turn keeps one bounded omission notice in the pack, an empty hidden row does not', () => {
  const { db, dir } = makeDb();
  try {
    db.prepare(`
      INSERT INTO ctm_sessions (id,provider,project_path,cwd,title,created_at,updated_at)
      VALUES ('ctm-omit','claude','/repo','/repo','Oversized','2026-05-02','2026-05-02')
    `).run();
    const huge = `OMITPROBE ${'y'.repeat(300 * 1024)}`;
    const items = [
      { stableKey: 'omit-0', sessionId: 'ctm-omit', turnId: 'turn-omit', kind: 'user_prompt', text: huge, provenance: 'human', provider: 'claude', model: null, createdAtMs: 1_000, positionKey: '00000001' },
      { stableKey: 'omit-1', sessionId: 'ctm-omit', turnId: 'turn-omit', kind: 'reasoning_hidden', text: '', provenance: '', provider: 'claude', model: null, createdAtMs: 2_000, positionKey: '00000002' },
      { stableKey: 'omit-2', sessionId: 'ctm-omit', turnId: 'turn-omit', kind: 'assistant_final', text: 'OMITPROBE the real answer', provenance: '', provider: 'claude', model: 'opus', createdAtMs: 3_000, positionKey: '00000003' },
    ];
    commitConversationBatchV2(db, {
      items,
      cursor: {
        sourceId: 'claude:ctm-omit', provider: 'claude', sourceFingerprint: 'omit-fixture',
        byteOffset: items.length, sourceSize: items.length, parserVersion: 1,
      },
    });

    // The RAW paged read is unchanged: the oversized row is a stub, the hidden row keeps its row/semantics.
    const raw = getCtmSessionContext({ session_id: 'ctm-omit', limit: 0, db });
    assert.equal(raw.ok, true);
    assert.equal(raw.messages.length, 3);
    assert.equal(raw.count, 3);
    assert.equal(raw.messages.filter((message) => message.omitted === true).length, 1);
    assert.equal(raw.messages.filter((message) => message.kind === 'reasoning_hidden' && message.content === '').length, 1);

    const pack = buildContextPack({ session_ids: ['ctm-omit'], token_budget: 4000, db });
    assert.equal(pack.ok, true);
    // The proved omission stub survives selection/counting; the empty hidden row does not.
    assert.equal(pack.messages.filter((message) => message.omitted === true).length, 1, 'the omission stub is preserved');
    assert.equal(pack.messages.some((message) => typeof message.content === 'string' && !message.content.trim()), false);
    // Exactly ONE bounded, fixed-format notice — never the raw body, a reason string, an object dump or a path.
    assert.equal(
      (pack.text.match(/\[omitted: \d+ bytes; details_available_from=canonical_provider_transcript\]/g) || []).length,
      1,
      'exactly one bounded notice',
    );
    assert.doesNotMatch(pack.text, /OMITPROBE y/);
    assert.doesNotMatch(pack.text, /omission_reason|not_persisted_in_ctm|envelope_exceeds_byte_budget/);
    assert.match(pack.text, /OMITPROBE the real answer/);
    // No rendered header is left without a body line.
    const lines = pack.text.split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      if (!lines[index].startsWith('### ')) continue;
      assert.ok(String(lines[index + 1] || '').trim().length > 0, `rendered header without a body: ${lines[index]}`);
    }
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =============================================================================================
// The historical label is a CLOSED predicate over exact known analysis/excerpt types.
// An ordinary session_memory hand-off and a journal/diary state are retained but never labelled
// historical (the state IS the current head).
// =============================================================================================

test('only an exact known analysis type is labelled historical', () => {
  const rendered = renderContextMarkdown({
    summaries: [
      { summary_type: 'session_analysis', session_id: 's1', timestamp: '2026-01-01T00:00:00.000Z', content: 'ANALYSISPROBE excerpt' },
      { summary_type: 'session_memory', session_id: 's1', timestamp: '2026-01-02T00:00:00.000Z', content: 'MEMORYPROBE hand-off' },
      { summary_type: 'coding_journal', session_id: 's1', timestamp: '2026-01-03T00:00:00.000Z', content: 'JOURNALPROBE state' },
      { summary_type: 'agent_diary', session_id: 's1', timestamp: '2026-01-04T00:00:00.000Z', content: 'DIARYPROBE state' },
    ],
  });
  assert.match(rendered, /^### historical \| session_analysis \| s1 \| 2026-01-01T00:00:00\.000Z$/m);
  assert.match(rendered, /^### session_memory \| s1 \| 2026-01-02T00:00:00\.000Z$/m);
  assert.match(rendered, /^### coding_journal \| s1 \| 2026-01-03T00:00:00\.000Z$/m);
  assert.match(rendered, /^### agent_diary \| s1 \| 2026-01-04T00:00:00\.000Z$/m);
  assert.equal((rendered.match(/historical \|/g) || []).length, 1, 'only the analysis type is historical');
  assert.match(rendered, /ANALYSISPROBE excerpt/);
  assert.match(rendered, /MEMORYPROBE hand-off/);
});

test('an ordinary session_memory hand-off survives the pack unlabelled as historical', () => {
  const { db, dir } = makeDb();
  try {
    seedSession(db);
    const pack = buildContextPack({
      session_ids: ['ctm-1'],
      token_budget: 4000,
      db,
      memory_summaries: [
        { memory_type: 'session_memory', session_id: 'agent-1', timestamp: '2026-04-30T10:30:00.000Z', content: 'MEMORYPROBE ordinary hand-off' },
      ],
    });
    assert.equal(pack.ok, true);
    assert.match(pack.text, /MEMORYPROBE ordinary hand-off/);
    assert.match(pack.text, /^### session_memory \| agent-1 \| 2026-04-30T10:30:00\.000Z$/m);
    assert.doesNotMatch(pack.text, /historical \| session_memory/);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The FINAL model-facing projection of the finished pack — the closed
// whitelist and the byte envelope. The cases live in the helper so no new `.test.js` is created.
registerMemoryModelProjectionContracts({ test, assert });
