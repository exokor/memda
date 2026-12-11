'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('migration 42 proactively backfills turn, attempt, and event-only source aliases', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-source-alias-migration-'));
  const script = String.raw`
    const path = require('node:path');
    const Database = require('better-sqlite3');
    process.env.MEMDA_DATA_DIR = ${JSON.stringify(dataDir)};
    process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
    const brain = require('./brain');
    const dbPath = path.join(process.env.MEMDA_DATA_DIR, 'brain.db');
    brain.initDb(dbPath);
    const session = brain.createConversationSession({ id: 'backfill-session' });
    const turn = brain.appendConversationTurn({
      session_id: session.id, prompt: 'legacy prompt', source_message_id: 'legacy-user'
    });
    const attempt = brain.appendRunAttempt({
      session_id: session.id, turn_id: turn.id, status: 'completed', response: 'legacy answer',
      source_message_id: 'legacy-assistant'
    });
    const db = brain.getDb();
    db.prepare('DELETE FROM conversation_item_sources WHERE session_id = ?').run(session.id);
    db.prepare("UPDATE conversation_turns SET source_message_id = NULL WHERE id = ?").run(turn.id);
    db.prepare("UPDATE conversation_events SET source_key = 'chat-message:event-user' WHERE entity_type = 'turn' AND entity_id = ?").run(turn.id);
    db.pragma('user_version = 41');
    brain.closeDb();
    brain.initDb(dbPath);
    const rows = brain.getDb().prepare(
      'SELECT source_message_id, item_type, item_id, payload_hash FROM conversation_item_sources WHERE session_id = ? ORDER BY source_message_id'
    ).all(session.id);
    process.stdout.write(JSON.stringify({ rows, turnId: turn.id, attemptId: attempt.id }));
    brain.closeDb();
  `;
  try {
    const result = spawnSync(process.execPath, ['-e', script], {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, MEMDA_DATA_DIR: dataDir, MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM: '1' },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.deepEqual(parsed.rows.map((row) => row.source_message_id), ['event-user', 'legacy-assistant']);
    assert.deepEqual(parsed.rows.map((row) => row.item_type), ['turn', 'attempt']);
    assert.deepEqual(parsed.rows.map((row) => row.item_id), [parsed.turnId, parsed.attemptId]);
    assert.ok(parsed.rows.every((row) => row.payload_hash === '' || /^[a-f0-9]{64}$/.test(row.payload_hash)));
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
