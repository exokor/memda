'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const {
  ensureTranscriptTables,
  ingestJsonlFile,
  listPendingConversationUpdates,
  markConversationUpdatePublished,
  markConversationUpdateUnresolvable,
} = require('../lib/transcript-store');

function line(text, timestamp) {
  return JSON.stringify({
    type: 'user',
    uuid: `uuid-${text}`,
    timestamp,
    message: { role: 'user', content: text },
  }) + '\n';
}

test('row commit durably coalesces publication debt and survives database reopen', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-conversation-outbox-'));
  const dbPath = path.join(dir, 'db.sqlite');
  const file = path.join(dir, 'source.jsonl');
  fs.writeFileSync(file, line('first', '2026-07-14T01:00:00.000Z'));
  let db = new Database(dbPath);
  db.exec(`
    CREATE TABLE agent_sessions (agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT);
    CREATE TABLE session_message_rows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ctm_session_id TEXT NOT NULL,
      message_index INTEGER NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      timestamp TEXT DEFAULT '',
      meta TEXT DEFAULT '{}',
      source_id TEXT DEFAULT '', source_path TEXT DEFAULT '', source_provider TEXT DEFAULT '',
      source_seq INTEGER DEFAULT 0, byte_start INTEGER DEFAULT 0, byte_end INTEGER DEFAULT 0,
      event_hash TEXT DEFAULT '', message_uuid TEXT DEFAULT '', parent_uuid TEXT DEFAULT '',
      parser_version INTEGER DEFAULT 0,
      UNIQUE(ctm_session_id, message_index)
    );
    CREATE UNIQUE INDEX idx_test_outbox_uuid ON session_message_rows(ctm_session_id, message_uuid)
      WHERE message_uuid != '';
  `);
  db.prepare('INSERT INTO agent_sessions VALUES (?, ?)').run('source-a', 'owner-a');
  ensureTranscriptTables(db, { skipFtsBackfill: true });

  ingestJsonlFile(db, {
    filePath: file, agentSessionId: 'source-a', ctmSessionId: 'source-a', provider: 'claude',
  });
  let pending = listPendingConversationUpdates(db);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].ctmSessionId, 'owner-a');
  assert.ok(pending[0].latestRowHwm > 0);
  const firstHwm = pending[0].latestRowHwm;

  fs.appendFileSync(file, line('second', '2026-07-14T01:00:01.000Z'));
  ingestJsonlFile(db, {
    filePath: file, agentSessionId: 'source-a', ctmSessionId: 'source-a', provider: 'claude',
  });
  pending = listPendingConversationUpdates(db);
  assert.equal(pending.length, 1, 'bursts coalesce to one obligation per owner');
  assert.ok(pending[0].latestRowHwm > firstHwm);
  const committedHwm = pending[0].latestRowHwm;
  db.close();

  db = new Database(dbPath);
  pending = listPendingConversationUpdates(db);
  assert.equal(pending.length, 1, 'unpublished debt survives process restart');
  assert.equal(markConversationUpdatePublished(db, 'owner-a', firstHwm), false,
    'an older fan-out acknowledgement cannot clear newer debt');
  assert.equal(listPendingConversationUpdates(db).length, 1);
  assert.equal(markConversationUpdatePublished(db, 'owner-a', committedHwm), true);
  assert.equal(listPendingConversationUpdates(db).length, 0);
  const row = db.prepare('SELECT published_at, attempts FROM conversation_update_outbox WHERE ctm_session_id = ?').get('owner-a');
  assert.ok(row.published_at);
  assert.equal(row.attempts, 1);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an unresolvable publication is durably dead-lettered only after the retry budget', () => {
  const db = new Database(':memory:');
  ensureTranscriptTables(db, { skipFtsBackfill: true });
  db.prepare(`
    INSERT INTO conversation_update_outbox
      (ctm_session_id, latest_row_hwm, latest_message_index, reason)
    VALUES ('missing-owner', 42, 4, 'test')
  `).run();

  assert.deepEqual(
    markConversationUpdateUnresolvable(db, 'missing-owner', 42, 3),
    { updated: true, deadLettered: false, attempts: 1 },
  );
  assert.equal(listPendingConversationUpdates(db).length, 1);
  assert.deepEqual(
    markConversationUpdateUnresolvable(db, 'missing-owner', 42, 3),
    { updated: true, deadLettered: false, attempts: 2 },
  );
  assert.deepEqual(
    markConversationUpdateUnresolvable(db, 'missing-owner', 42, 3),
    { updated: true, deadLettered: true, attempts: 3 },
  );
  assert.equal(listPendingConversationUpdates(db).length, 0);
  const row = db.prepare(`
    SELECT published_at, attempts
      FROM conversation_update_outbox
     WHERE ctm_session_id='missing-owner'
  `).get();
  assert.ok(row.published_at);
  assert.equal(row.attempts, 3);
  db.close();
});
