'use strict';
const S = require('../state');
const Database = require('better-sqlite3');
const fs = require('fs');
const os = require('os');
const path = require('path');


function tmpDbPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-migration-test-${++S.testDbCounter}-`));
  return path.join(dir, 'task-manager.db');
}

function cleanup(dbPath) {
  try { fs.rmSync(path.dirname(dbPath), { recursive: true, force: true }); } catch {}
}

/**
 * Create a v0 DB with the old schema (pre-migration).
 * Mimics what a 0.9.9 DB looks like.
 */
function createV0Db(dbPath, { sessions = [], startupTasks = [], sessionTitles = [], sessionIndex = [] } = {}) {
  const d = new Database(dbPath);
  d.pragma('journal_mode = WAL');
  d.pragma('foreign_keys = ON');

  d.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT DEFAULT (datetime('now')))`);

  d.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, agent_session_id TEXT DEFAULT '', provider TEXT DEFAULT 'claude',
      project_entry TEXT DEFAULT '', project_path TEXT DEFAULT '', cwd TEXT DEFAULT '',
      title TEXT DEFAULT '', user_renamed INTEGER DEFAULT 0, first_message TEXT DEFAULT '',
      starred INTEGER DEFAULT 0, jsonl_path TEXT DEFAULT '', file_size INTEGER DEFAULT 0,
      modified_at TEXT DEFAULT '', hostname TEXT DEFAULT '', model TEXT DEFAULT '',
      git_branch TEXT DEFAULT '', user_msg_count INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
    )
  `);

  d.exec(`CREATE TABLE session_index (ctm_session_id TEXT PRIMARY KEY, agent_session_id TEXT, project_entry TEXT, project_path TEXT, cwd TEXT, label TEXT, first_message TEXT, jsonl_path TEXT, file_size INTEGER, modified_at TEXT, hostname TEXT, updated_at TEXT)`);
  d.exec(`CREATE TABLE session_titles (session_id TEXT PRIMARY KEY, title TEXT, user_renamed INTEGER DEFAULT 0)`);

  d.exec(`CREATE TABLE startup_tasks (session_id TEXT PRIMARY KEY, label TEXT, cmd TEXT, args TEXT DEFAULT '[]', cwd TEXT, created_at TEXT DEFAULT (datetime('now')), model_id TEXT, type TEXT DEFAULT 'pty', chat_session_id TEXT, claude_session_id TEXT, claude_project_dir TEXT, worktree_path TEXT, branch TEXT)`);
  d.exec(`CREATE TABLE scrollback_log (session_id TEXT NOT NULL, chunk_seq INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (session_id, chunk_seq))`);
  d.exec(`CREATE TABLE session_conversations (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL UNIQUE, project_path TEXT, messages TEXT DEFAULT '[]', user_msg_count INTEGER, assistant_msg_count INTEGER, title TEXT, first_message TEXT, git_branch TEXT, file_size INTEGER, session_created_at TEXT, imported_at TEXT DEFAULT (datetime('now')), hostname TEXT, model_provider TEXT, model_id TEXT)`);
  d.exec(`CREATE TABLE session_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, message_index INTEGER NOT NULL, role TEXT, content TEXT, created_at TEXT, UNIQUE(session_id, message_index))`);
  d.exec(`CREATE TABLE session_analyses (session_id TEXT PRIMARY KEY, project TEXT, title TEXT, category TEXT, topics TEXT, skills_used TEXT, complexity TEXT, summary TEXT, pattern TEXT, first_message TEXT, session_modified_at TEXT, analyzed_at TEXT, token_count INTEGER, message_count INTEGER, prompt_efficiency TEXT)`);
  d.exec(`CREATE TABLE prompt_queues (session_id TEXT PRIMARY KEY, mode TEXT, status TEXT, current_index INTEGER, idle_timeout_ms INTEGER, items TEXT, created_at TEXT, updated_at TEXT)`);
  d.exec(`CREATE TABLE prompt_executions (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, message_text TEXT, message_index INTEGER, role TEXT, tool_uses TEXT, image_refs TEXT, project_path TEXT, cwd TEXT, source TEXT, outcome TEXT, outcome_notes TEXT, executed_at TEXT, created_at TEXT, UNIQUE(session_id, message_index))`);

  const insSess = d.prepare('INSERT INTO sessions (id, agent_session_id, title, user_renamed, starred, project_path, cwd, jsonl_path, file_size, first_message, model) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (const s of sessions) insSess.run(...s);

  const insSt = d.prepare('INSERT INTO startup_tasks (session_id, label, cmd, cwd, claude_session_id, claude_project_dir) VALUES (?, ?, ?, ?, ?, ?)');
  for (const t of startupTasks) insSt.run(...t);

  const insTitle = d.prepare('INSERT INTO session_titles (session_id, title, user_renamed) VALUES (?, ?, ?)');
  for (const t of sessionTitles) insTitle.run(...t);

  const insIdx = d.prepare('INSERT INTO session_index (ctm_session_id, agent_session_id) VALUES (?, ?)');
  for (const i of sessionIndex) insIdx.run(...i);

  d.close();
}
exports.tmpDbPath = tmpDbPath;
exports.cleanup = cleanup;
exports.createV0Db = createV0Db;
