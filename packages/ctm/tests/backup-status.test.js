'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildHostedBackupStatus } = require('../lib/backup-status');

test('backup status marks old latest snapshot stale and reports restore drill fixit', () => {
  const nowMs = Date.parse('2026-07-08T12:00:00Z');
  const status = buildHostedBackupStatus({
    env: { CTM_BACKUP_ENABLED: '1' },
    backupDir: '',
    backups: [{
      name: 'backup-old.db',
      size: 100,
      createdAt: '2026-07-07T00:00:00Z',
    }],
    nowMs,
  });

  assert.equal(status.status, 'stale');
  assert.equal(status.ok, false);
  assert.equal(status.latest.stale, true);
  assert.ok(status.warnings.includes('backup_latest_stale'));
  assert.ok(status.warnings.includes('restore_drill_not_recorded'));
  assert.match(status.restoreDrill.fixit, /ctm-restore-drill/);
});
