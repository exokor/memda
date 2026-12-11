'use strict';

// Shared fixture for the mcp-server integration suites: seed a CTM task-manager.db with a
// single codex session (ctm_sessions/agent_sessions/session_* tables plus the v2
// conversation store) so the MCP context tools have a realistic source to read. Loading
// this module never touches the live brain or a real CTM port; callers pass a temp dir.
// The caller passes the REAL CTM conversation store (packages/ctm/lib/conversation-store-v2)
// it already requires, so this helper spells no project directory and adds no computed require.
const path = require('path');
const Database = require('better-sqlite3');

function seedCtmContextDb(baseDir, { commitConversationBatchV2, ensureConversationStoreV2 }) {
  const dbPath = path.join(baseDir, 'task-manager.db');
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
    CREATE TABLE session_message_rows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ctm_session_id TEXT NOT NULL,
      message_index INTEGER NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      timestamp TEXT DEFAULT '',
      meta TEXT DEFAULT '{}',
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
  db.prepare('INSERT INTO ctm_sessions (id, provider, project_path, cwd, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('ctm-r', 'codex', '/repo', '/repo', 'Parser bug repair', '2026-04-30 11:00:00', '2026-04-30 11:10:00');
  db.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, project_path, first_message, modified_at, model, git_branch) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('agent-r', 'ctm-r', 'codex', '/repo', 'Fix parser regression', '2026-04-30 11:09:00', 'gpt', 'bug/parser');
  const messages = [
    { role: 'user', timestamp: '2026-04-30T11:00:00.000Z', content: 'Fix parser regression from the previous session.' },
    { role: 'assistant', timestamp: '2026-04-30T11:01:00.000Z', content: 'The parser bug came from stale cached session rows.' },
  ];
  db.prepare(`
    INSERT INTO session_conversations
      (ctm_session_id, project_path, messages, user_msg_count, assistant_msg_count, title, first_message, git_branch, session_created_at, imported_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('agent-r', '/repo', JSON.stringify(messages), 1, 1, 'Parser bug repair', 'Fix parser regression', 'bug/parser', '2026-04-30 11:00:00', '2026-04-30 11:02:00');
  const insertMsg = db.prepare('INSERT INTO session_messages (ctm_session_id, message_index, role, content, created_at) VALUES (?, ?, ?, ?, ?)');
  const insertFts = db.prepare('INSERT INTO session_messages_fts(rowid, content) VALUES (?, ?)');
  const insertRow = db.prepare('INSERT INTO session_message_rows (ctm_session_id, message_index, role, text, timestamp, meta, message_uuid, parser_version) VALUES (?, ?, ?, ?, ?, ?, ?, 1)');
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    const info = insertMsg.run('agent-r', i, msg.role, msg.content, msg.timestamp);
    insertFts.run(info.lastInsertRowid, msg.content);
    insertRow.run('agent-r', i, msg.role, msg.content, msg.timestamp, JSON.stringify(msg), `agent-r:${i}`);
  }
  ensureConversationStoreV2(db);
  commitConversationBatchV2(db, {
    items: messages.map((msg, index) => ({
      stableKey: `mcp-server-${index}`,
      sessionId: 'ctm-r',
      turnId: 'mcp-server-turn',
      kind: msg.role === 'user' ? 'user_prompt' : 'assistant_final',
      provenance: msg.role === 'user' ? 'human' : '',
      text: msg.content,
      provider: 'codex',
      model: msg.role === 'assistant' ? 'gpt' : null,
      createdAtMs: Date.parse(msg.timestamp),
      positionKey: String(index).padStart(8, '0'),
    })),
    cursor: {
      sourceId: 'codex:ctm-r', provider: 'codex', sourceFingerprint: 'mcp-server-seed',
      byteOffset: messages.length, sourceSize: messages.length, parserVersion: 2,
    },
  });
  db.close();
  return dbPath;
}

module.exports = { seedCtmContextDb };
