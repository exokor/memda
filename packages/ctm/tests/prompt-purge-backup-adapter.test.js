'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPromptPurgeBackupAdapter } = require('../lib/prompt-purge-backup-adapter');

function versionedBackend(initialVersions = []) {
  let versions = initialVersions.map((item) => ({ ...item }));
  const deleted = [];
  let restoredClosure = null;
  return {
    id: 'fixture-backup',
    async enumerateVersions() { return versions.map((item) => ({ ...item })); },
    async deleteVersion(version) {
      deleted.push(`${version.key}:${version.versionId}`);
      versions = versions.filter((item) => item.key !== version.key || item.versionId !== version.versionId);
    },
    async createBaseline() {
      const baseline = { key: 'clean.db', versionId: 'baseline-1' };
      versions.push(baseline);
      return baseline;
    },
    async restoreAndVerifyAbsent({ closure }) {
      restoredClosure = closure;
      return { absent: true, quickCheck: true };
    },
    deleted,
    get restoredClosure() { return restoredClosure; },
  };
}

test('backup adapter removes every version and delete marker before a verified clean baseline', async () => {
  const backend = versionedBackend([
    { key: 'ctm.db', versionId: 'v1' },
    { key: 'ctm.db', versionId: 'v2' },
    { key: 'ctm.db', versionId: 'marker', deleteMarker: true },
    { key: 'media.tar', versionId: 'm1' },
  ]);
  const adapter = createPromptPurgeBackupAdapter({ backends: [backend] });
  const capabilities = await adapter.capabilities();
  assert.deepEqual(capabilities, {
    supported: true,
    allVersionsEnumerable: true,
    immutable: false,
    noCopies: false,
    resetVerified: true,
  });

  const closure = { sourceMessageIds: ['source-1'], attachments: [{ id: 'image-1' }] };
  const purged = await adapter.purge({ closure, jobId: 'job-1' });
  assert.equal(purged.reset, true);
  assert.deepEqual(backend.deleted.sort(), [
    'ctm.db:marker', 'ctm.db:v1', 'ctm.db:v2', 'media.tar:m1',
  ]);
  assert.equal(backend.restoredClosure, null, 'baseline must not exist before physical sanitization');
  const baseline = await adapter.baseline({ closure, jobId: 'job-1' });
  assert.equal(baseline.verified, true);
  assert.equal(backend.restoredClosure, closure);
  assert.deepEqual(await backend.enumerateVersions(), [{ key: 'clean.db', versionId: 'baseline-1' }]);
  assert.deepEqual(await adapter.verify({ jobId: 'job-1' }), { absent: true });
});

test('immutable or legally held backup versions fail before any version is deleted', async () => {
  const backend = versionedBackend([
    { key: 'ctm.db', versionId: 'v1', objectLock: true },
    { key: 'ctm.db', versionId: 'v2' },
  ]);
  const adapter = createPromptPurgeBackupAdapter({ backends: [backend] });
  const capabilities = await adapter.capabilities();
  assert.equal(capabilities.supported, true);
  assert.equal(capabilities.immutable, true);
  assert.equal(capabilities.resetVerified, false);
  await assert.rejects(adapter.purge({ closure: {}, jobId: 'job-locked' }), (error) => (
    error.code === 'backup_retention_locked'
  ));
  assert.deepEqual(backend.deleted, []);
});

test('unknown backup implementations fail closed instead of accepting an env assertion', async () => {
  const adapter = createPromptPurgeBackupAdapter({ backends: [{ id: 'unknown' }] });
  const capabilities = await adapter.capabilities();
  assert.equal(capabilities.supported, false);
  assert.equal(capabilities.allVersionsEnumerable, false);
  await assert.rejects(adapter.purge({ closure: {}, jobId: 'job-unknown' }), (error) => (
    error.code === 'backup_versions_unverified'
  ));
});

test('an empty backend list is accepted only when the runtime explicitly qualified no backups', async () => {
  const blocked = createPromptPurgeBackupAdapter();
  assert.equal((await blocked.capabilities()).supported, false);
  const qualified = createPromptPurgeBackupAdapter({ allowNoBackups: true });
  assert.deepEqual(await qualified.capabilities(), {
    supported: true,
    allVersionsEnumerable: true,
    immutable: false,
    noCopies: true,
    resetVerified: true,
  });
  await qualified.purge({ closure: {}, jobId: 'none' });
  assert.equal((await qualified.baseline({ closure: {}, jobId: 'none' })).verified, true);
  assert.deepEqual(await qualified.verify({ jobId: 'none' }), { absent: true });
});

test('backup reset resumes after process loss with either no baseline or an unverified baseline', async (t) => {
  for (const crashPoint of ['after-reset', 'after-baseline']) {
    await t.test(crashPoint, async () => {
      const backend = versionedBackend([
        { key: 'ctm.db', versionId: 'old-1' },
        { key: 'ctm.db', versionId: 'old-marker', deleteMarker: true },
      ]);
      const closure = { sourceMessageIds: ['source-1'] };
      const interrupted = createPromptPurgeBackupAdapter({ backends: [backend] });
      await interrupted.purge({ closure, jobId: 'job-restart' });
      if (crashPoint === 'after-baseline') {
        await interrupted.baseline({ closure, jobId: 'job-restart' });
      }

      const restarted = createPromptPurgeBackupAdapter({ backends: [backend] });
      await restarted.purge({ closure, jobId: 'job-restart' });
      assert.equal((await restarted.baseline({ closure, jobId: 'job-restart' })).verified, true);
      assert.deepEqual(await restarted.verify({ jobId: 'job-restart' }), { absent: true });
      assert.deepEqual(await backend.enumerateVersions(), [{ key: 'clean.db', versionId: 'baseline-1' }]);
      assert.ok(backend.deleted.includes('ctm.db:old-1'));
      assert.ok(backend.deleted.includes('ctm.db:old-marker'));
      if (crashPoint === 'after-baseline') assert.ok(backend.deleted.includes('clean.db:baseline-1'));
    });
  }
});
