'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brainModulePath = require.resolve('../brain');
const cleanup = [];

function freshBrain() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-purge-backup-'));
  cleanup.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  process.env.MEMDA_DATA_DIR = dataDir;
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  delete require.cache[brainModulePath];
  const brain = require('../brain');
  brain.initDb(path.join(dataDir, 'brain.db'));
  brain.setBackupDir(path.join(dataDir, 'backups'), { persist: false });
  return { brain, dataDir };
}

afterEach(() => {
  try { require('../brain').closeDb(true); } catch {}
  delete require.cache[brainModulePath];
  delete process.env.MEMDA_DATA_DIR;
  delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  for (const dispose of cleanup.splice(0)) dispose();
});

test('Memda local backup owner deletes exact old versions and restore-verifies a clean baseline', async () => {
  const { brain } = freshBrain();
  brain.createConversationSession({ id: 'backup-session' });
  brain.appendConversationTurn({
    session_id: 'backup-session',
    prompt: 'backup secret',
    source_key: 'chat-message:backup-secret-source',
    source_message_id: 'backup-secret-source',
  });
  const closure = brain.resolvePromptFamilyClosure({
    sessionId: 'backup-session',
    sourceMessageId: 'backup-secret-source',
  });

  await brain.createBackup('pre-purge');
  const oldVersions = brain.listPromptPurgeBackupVersions();
  assert.equal(oldVersions.length, 1);
  assert.equal(
    brain.restoreAndVerifyPromptPurgeBackupAbsent(oldVersions[0], closure).absent,
    false,
    'a pre-purge backup must prove that it still contains the target',
  );

  assert.deepEqual(brain.deletePromptPurgeBackupVersion(oldVersions[0]), { deleted: true });
  assert.deepEqual(brain.listPromptPurgeBackupVersions(), []);
  brain.fencePromptFamily(closure, { expectedGenerations: closure.generations });
  brain.purgePromptFamily(closure, { expectedGenerations: closure.generations });

  const baseline = await brain.createPromptPurgeBackupBaseline('job-1');
  assert.equal(brain.restoreAndVerifyPromptPurgeBackupAbsent(baseline, closure).absent, true);
  assert.throws(
    () => brain.deletePromptPurgeBackupVersion({ ...baseline, versionId: 'stale-version' }),
    (error) => error.code === 'backup_version_changed',
  );
});

test('Memda backup owner fails closed for cloud-synced directories with hidden version history', () => {
  const { brain, dataDir } = freshBrain();
  brain.setBackupDir(path.join(dataDir, 'CloudStorage', 'backups'), { persist: false });
  assert.throws(
    () => brain.listPromptPurgeBackupVersions(),
    (error) => error.code === 'backup_versions_unverified',
  );
});
