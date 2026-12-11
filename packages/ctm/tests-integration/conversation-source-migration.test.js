'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dbModule = require('../db');
const {
  MIGRATION_KEY,
  runConversationSourceMigration,
} = require('../lib/migrations/v14-conversation-source-kernel');
const {
  getConversationSource,
  reconcileConversationLogMember,
} = require('../lib/conversation-source-registry');

function tempDb(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  const dbPath = path.join(dir, 'task-manager.db');
  dbModule.initDb(dbPath);
  return { dir, dbPath, db: dbModule.getDb() };
}

function closeAndRemove(dir) {
  try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch {}
  fs.rmSync(dir, { recursive: true, force: true });
}

function seedTranscript(db, values) {
  db.prepare(`
    INSERT INTO transcript_files
      (jsonl_path, agent_session_id, ctm_session_id, provider, dev, ino,
       size, mtime_ms, offset, partial_line, parser_version)
    VALUES (?, ?, ?, ?, '1', ?, ?, 100, ?, '', 7)
  `).run(values.path, values.agentId, values.ctmId, values.provider, values.ino, values.size, values.offset);
}

test('automatic provider enrollment resumes from its durable cursor after restart', () => {
  const fixture = tempDb('ctm-source-migration-resume-');
  try {
    fixture.db.prepare('DELETE FROM conversation_migration_state WHERE provider=?').run(MIGRATION_KEY);
    seedTranscript(fixture.db, {
      path: '/tmp/a-session.jsonl', agentId: 'agent-a', ctmId: 'ctm-a', provider: 'claude', ino: '11', size: 20, offset: 20,
    });
    seedTranscript(fixture.db, {
      path: '/tmp/b-session.jsonl', agentId: 'agent-b', ctmId: 'ctm-b', provider: 'codex', ino: '12', size: 30, offset: 30,
    });

    const first = runConversationSourceMigration(fixture.db, { limit: 1 });
    assert.equal(first.complete, false);
    assert.equal(first.phase, 'enroll');
    assert.equal(first.accepted, 1);
    const checkpoint = fixture.db.prepare('SELECT phase, cursor FROM conversation_migration_state WHERE provider=?').get(MIGRATION_KEY);
    assert.deepEqual(checkpoint, { phase: 'enroll', cursor: '/tmp/a-session.jsonl' });

    dbModule.closeDb({ checkpointMode: 'NONE' });
    dbModule.initDb(fixture.dbPath);
    fixture.db = dbModule.getDb();
    let result;
    do { result = runConversationSourceMigration(fixture.db, { limit: 1 }); } while (!result.complete);

    assert.deepEqual(
      fixture.db.prepare('SELECT source_id, provider, adapter_kind FROM conversation_sources ORDER BY source_id').all(),
      [
        { source_id: 'claude:agent-a', provider: 'claude', adapter_kind: 'compound-log' },
        { source_id: 'codex:agent-b', provider: 'codex', adapter_kind: 'append-log' },
      ],
    );
    assert.ok(fixture.db.prepare('SELECT completed_at FROM conversation_migration_state WHERE provider=?').get(MIGRATION_KEY).completed_at);
    assert.deepEqual(
      fixture.db.prepare('SELECT member_id, fingerprint, byte_cursor FROM conversation_source_members ORDER BY member_id').all(),
      [
        { member_id: 'a-session.jsonl', fingerprint: '', byte_cursor: 20 },
        { member_id: 'b-session.jsonl', fingerprint: '', byte_cursor: 30 },
      ],
      'upgrade preserves cursors without guessing a fingerprint from another identity domain',
    );
    const adopted = reconcileConversationLogMember(fixture.db, 'claude:agent-a', {
      memberId: 'a-session.jsonl', role: 'active', fingerprint: 'runtime-prefix-content-hash',
    });
    assert.equal(adopted.generation, 1, 'the first live fingerprint adoption is not a rewrite');
    assert.equal(getConversationSource(fixture.db, 'claude:agent-a').sourceVersion, 0);
  } finally {
    closeAndRemove(fixture.dir);
  }
});

test('migration preserves ambiguous rows and never guesses an unsupported provider adapter', () => {
  const fixture = tempDb('ctm-source-migration-ambiguous-');
  try {
    fixture.db.prepare('DELETE FROM conversation_migration_state WHERE provider=?').run(MIGRATION_KEY);
    seedTranscript(fixture.db, {
      path: '/tmp/gemini-session.jsonl', agentId: 'gemini-a', ctmId: 'ctm-gemini', provider: 'gemini', ino: '21', size: 10, offset: 10,
    });
    // This test used to also INSERT a row into session_message_rows here and re-read it
    // by message_uuid afterward, to prove this migration (legacy jsonl_path -> conversation_
    // sources registration) never mangles pre-existing legacy message content when it skips
    // an ambiguous/unsupported provider. session_message_rows was retired by migration v23
    // (packages/shared/conversation-storage-v2-contract.js), so there is no legacy row store left
    // for this migration to leave untouched and the assertion is moot. The load-bearing property
    // below (never guesses an unsupported
    // provider adapter) is unaffected and still real.
    let result;
    do { result = runConversationSourceMigration(fixture.db, { limit: 1 }); } while (!result.complete);

    assert.equal(fixture.db.prepare("SELECT COUNT(*) AS n FROM conversation_sources WHERE provider='gemini'").get().n, 0);
  } finally {
    closeAndRemove(fixture.dir);
  }
});

test('migration kill switch pauses work without dropping its durable checkpoint', () => {
  const fixture = tempDb('ctm-source-migration-paused-');
  const original = process.env.CTM_CONVERSATION_MIGRATION;
  try {
    fixture.db.prepare('DELETE FROM conversation_migration_state WHERE provider=?').run(MIGRATION_KEY);
    seedTranscript(fixture.db, {
      path: '/tmp/paused-session.jsonl', agentId: 'paused-a', ctmId: 'ctm-paused', provider: 'codex', ino: '31', size: 10, offset: 10,
    });
    process.env.CTM_CONVERSATION_MIGRATION = '0';
    assert.deepEqual(runConversationSourceMigration(fixture.db), {
      complete: false, paused: true, phase: 'paused', scanned: 0, accepted: 0,
    });
    assert.equal(fixture.db.prepare('SELECT COUNT(*) AS n FROM conversation_sources').get().n, 0);

    process.env.CTM_CONVERSATION_MIGRATION = '1';
    assert.equal(runConversationSourceMigration(fixture.db, { limit: 10 }).accepted, 1);
  } finally {
    if (original == null) delete process.env.CTM_CONVERSATION_MIGRATION;
    else process.env.CTM_CONVERSATION_MIGRATION = original;
    closeAndRemove(fixture.dir);
  }
});
