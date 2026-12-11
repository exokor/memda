'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadSqliteDriver } = require('../lib/sqlite-driver');
const { queryBroadcastPayloadRows } = require('../lib/broadcast-payload-query');

const Database = loadSqliteDriver({ source: 'broadcast-payload-query-test' });

function createDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE agent_sessions (
      ctm_session_id TEXT,
      agent_session_id TEXT,
      jsonl_path TEXT,
      file_size INTEGER,
      modified_at TEXT,
      updated_at TEXT,
      created_at TEXT,
      provider TEXT
    )
    ;
    CREATE TABLE session_surface_preferences (
      ctm_session_id TEXT PRIMARY KEY,
      agent_type TEXT,
      surface TEXT,
      source TEXT,
      created_at TEXT,
      updated_at TEXT
    )
  `);
  const insert = db.prepare(`
    INSERT INTO agent_sessions (
      ctm_session_id, agent_session_id, jsonl_path, file_size,
      modified_at, updated_at, created_at, provider
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insert.run('ctm-a', 'agent-old', '/old.jsonl', 10, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'codex');
  insert.run('ctm-a', 'agent-new', '/new.jsonl', 20, '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z', 'codex');
  insert.run('ctm-b', 'agent-b', '/b.jsonl', 30, '2026-01-03T00:00:00Z', '2026-01-03T00:00:00Z', '2026-01-03T00:00:00Z', 'claude');
  db.prepare(`INSERT INTO session_surface_preferences
    (ctm_session_id, agent_type, surface, source) VALUES (?, ?, ?, ?)`)
    .run('ctm-a', 'codex', 'conv', 'user');
  return db;
}

test('broadcast payload query returns only requested rows in cache-compatible order', () => {
  const db = createDb();
  try {
    const result = queryBroadcastPayloadRows(db, {
      fileIds: ['ctm-a', 'agent-b', 'ctm-a', ''],
      ctmIds: ['ctm-a'],
    });
    assert.deepEqual(result.fileRows.map((row) => row.jsonl_path), ['/b.jsonl', '/new.jsonl', '/old.jsonl']);
    assert.deepEqual(result.agentRows.map((row) => row.agent_session_id), ['agent-new', 'agent-old']);
    assert.deepEqual(result.surfacePreferenceRows.map((row) => row.surface), ['conv']);
  } finally {
    db.close();
  }
});

test('broadcast payload query skips SQL entirely for empty inputs', () => {
  let prepared = 0;
  const result = queryBroadcastPayloadRows({
    prepare() { prepared += 1; throw new Error('unexpected SQL'); },
  });
  assert.deepEqual(result, { fileRows: [], agentRows: [], surfacePreferenceRows: [] });
  assert.equal(prepared, 0);
});
