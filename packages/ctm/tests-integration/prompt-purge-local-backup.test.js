'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { messagesToDurableItems } = require('../lib/conversation-provider-adapters');
const tempDb = require('../tests/helpers/temp-db');

const dbModulePath = require.resolve('../db');
const cleanup = [];

function freshDb() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-purge-backup-'));
  cleanup.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  process.env.CTM_DATA_DIR = dataDir;
  delete require.cache[dbModulePath];
  const db = require('../db');
  tempDb.cloneDb(dataDir, { name: "task-manager.db", dbModule: db });
  db.setBackupDir(path.join(dataDir, 'backups'), { persist: false });
  return { db, dataDir };
}

afterEach(() => {
  try { require('../db').closeDb({ checkpointMode: 'NONE' }); } catch {}
  delete require.cache[dbModulePath];
  delete process.env.CTM_DATA_DIR;
  for (const dispose of cleanup.splice(0)) dispose();
});

test('CTM local backup owner deletes exact old versions and restore-verifies a clean baseline', async () => {
  const { db } = freshDb();
  const sourceMessageId = 'backup-secret-source';
  const closure = {
    sourceMessageIds: [sourceMessageId],
    turns: [],
    attempts: [],
    sessions: [],
    ctmSessionIds: ['ctm-backup'],
  };
  const sourceId = 'test:ctm-backup';
  const [item] = messagesToDurableItems([{
    role: 'user', provenance: 'human', text: 'backup secret', uuid: sourceMessageId,
  }], {
    provider: 'claude',
    canonicalSessionId: 'ctm-backup',
    sourceId,
  });
  db.commitConversationBatchV2({
    items: [item],
    cursor: {
      sourceId,
      provider: 'claude',
      sourceFingerprint: 'backup-secret',
      byteOffset: 1,
      sourceSize: 1,
      parserVersion: 1,
    },
  });

  db.getDb().exec(`CREATE TABLE IF NOT EXISTS smart_routing_summaries (
    ctm_session_id TEXT PRIMARY KEY,
    summary TEXT NOT NULL DEFAULT ''
  )`);
  db.getDb().prepare(`INSERT OR REPLACE INTO smart_routing_summaries
    (ctm_session_id,summary) VALUES ('ctm-backup','backup secret')`).run();

  db.createBackupSync('pre-purge');
  const oldVersions = await db.listPromptPurgeBackupVersions();
  assert.equal(oldVersions.length, 1);
  const prePurgeVerification = await db.restoreAndVerifyPromptPurgeBackupAbsent(
    oldVersions[0], closure,
  );
  assert.equal(
    prePurgeVerification.absent,
    false,
    'a pre-purge backup must prove that it still contains the target',
  );
  assert.equal(prePurgeVerification.hits.smartRoutingSummaries, 1);

  assert.deepEqual(await db.deletePromptPurgeBackupVersion(oldVersions[0]), { deleted: true });
  assert.deepEqual(await db.listPromptPurgeBackupVersions(), []);
  db.getDb().transaction(() => {
    db.getDb().prepare('DELETE FROM conversation_projection_outbox_v2 WHERE stable_key=?')
      .run(item.stableKey);
    db.getDb().prepare('DELETE FROM conversation_item_placement_v2 WHERE stable_key=?')
      .run(item.stableKey);
    db.getDb().prepare('DELETE FROM conversation_text_items_v2 WHERE stable_key=?')
      .run(item.stableKey);
    db.getDb().prepare('DELETE FROM smart_routing_summaries WHERE ctm_session_id=?')
      .run('ctm-backup');
  })();

  const baseline = await db.createPromptPurgeBackupBaseline('job-1');
  assert.equal((await db.restoreAndVerifyPromptPurgeBackupAbsent(baseline, closure)).absent, true);
  await assert.rejects(
    db.deletePromptPurgeBackupVersion({ ...baseline, versionId: 'stale-version' }),
    (error) => error.code === 'backup_version_changed',
  );
});

test('CTM backup owner fails closed for cloud-synced directories with hidden version history', async () => {
  const { db, dataDir } = freshDb();
  db.setBackupDir(path.join(dataDir, 'Dropbox', 'backups'), { persist: false });
  await assert.rejects(
    db.listPromptPurgeBackupVersions(),
    (error) => error.code === 'backup_versions_unverified',
  );
});
