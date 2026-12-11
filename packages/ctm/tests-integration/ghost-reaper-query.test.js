'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadSqliteDriver } = require('../lib/sqlite-driver');
const { queryGhostReaperCandidates } = require('../lib/ghost-reaper-query');

test('ghost reaper query keyset-pages rows and performs file probes off-main', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ghost-query-'));
  const present = path.join(dir, 'present.jsonl');
  fs.writeFileSync(present, '{}\n');
  const Database = loadSqliteDriver({ source: 'ghost-reaper-query-test' });
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE agent_sessions (
        agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, provider TEXT, jsonl_path TEXT
      );
      CREATE TABLE conversation_text_items_v2 (session_id TEXT NOT NULL);
    `);
    const insert = db.prepare('INSERT INTO agent_sessions VALUES (?, ?, ?, ?)');
    insert.run('agent-0', 'ctm-0', 'codex', present);
    insert.run('agent-1', 'ctm-1', 'codex', path.join(dir, 'missing-1.jsonl'));
    insert.run('agent-2', 'ctm-2', 'codex', path.join(dir, 'missing-2.jsonl'));

    const first = queryGhostReaperCandidates(db, { limit: 2 });
    assert.equal(first.checked, 2);
    assert.deepEqual(first.agentIds, ['agent-1']);
    assert.equal(first.agentCursor, 'agent-1');
    assert.equal(first.partial, true);

    const second = queryGhostReaperCandidates(db, { limit: 2, agentCursor: first.agentCursor });
    assert.equal(second.checked, 1);
    assert.deepEqual(second.agentIds, ['agent-2']);
    assert.equal(second.agentCursor, '');
    assert.equal(second.partial, false);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
