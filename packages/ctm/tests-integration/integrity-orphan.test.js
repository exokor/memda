// Regression test: session-integrity healer must DELETE orphan agent_sessions
// rows (where the JSONL file no longer exists) rather than only clearing
// file_size=0. Previously, the stale DB mapping kept triggering --resume
// crash loops because the attach/restart paths still used the missing ID.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const Database = require('better-sqlite3');
const { runIntegrityCheck } = require('../session-integrity.js');

test('healer deletes orphan agent_session row when JSONL is missing', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-integrity-orphan-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const db = new Database(dbPath);

  try {
    db.exec(`
      CREATE TABLE ctm_sessions (
        id TEXT PRIMARY KEY, provider TEXT DEFAULT 'claude',
        project_path TEXT DEFAULT '', cwd TEXT DEFAULT '', title TEXT DEFAULT '',
        user_renamed INTEGER DEFAULT 0, starred INTEGER DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
      );
      CREATE TABLE agent_sessions (
        agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT,
        provider TEXT DEFAULT 'claude', project_path TEXT DEFAULT '',
        jsonl_path TEXT DEFAULT '', first_message TEXT DEFAULT '',
        file_size INTEGER DEFAULT 0, modified_at TEXT DEFAULT '',
        hostname TEXT DEFAULT '', model TEXT DEFAULT '', git_branch TEXT DEFAULT '',
        user_msg_count INTEGER DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
      );
      -- The guard fails closed without the text store; an empty store proves the orphan is a true ghost.
      CREATE TABLE conversation_text_items_v2 (session_id TEXT NOT NULL);
    `);

    const ctmId = 'ctm-aaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const healthyAgentId = 'hlth-aaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const orphanAgentId = 'orph-aaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

    db.prepare("INSERT INTO ctm_sessions (id, project_path) VALUES (?, ?)").run(ctmId, '/tmp/test-proj');
    db.prepare("INSERT INTO agent_sessions (agent_session_id, ctm_session_id, file_size) VALUES (?, ?, 0)")
      .run(healthyAgentId, ctmId);
    db.prepare("INSERT INTO agent_sessions (agent_session_id, ctm_session_id, file_size) VALUES (?, ?, 236)")
      .run(orphanAgentId, ctmId);

    const getAllSessionFiles = () => [];
    runIntegrityCheck({ db, getAllSessionFiles, autoFix: true });

    const remaining = db.prepare("SELECT agent_session_id FROM agent_sessions WHERE ctm_session_id = ?").all(ctmId);
    const ids = remaining.map(r => r.agent_session_id);

    assert.ok(!ids.includes(orphanAgentId), 'orphan row should be deleted');
    assert.ok(ids.includes(healthyAgentId), 'healthy sibling row should be preserved');
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
