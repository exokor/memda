'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  classifySqlitePathRisk,
  enforceSqliteStoragePolicy,
  resetSqliteStoragePolicyWarnings,
  sqliteStoragePolicyMode,
} = require('@memda/shared/sqlite-storage-policy');

test('classifies CloudStorage and Dropbox SQLite paths as live-WAL risk', () => {
  const cloud = classifySqlitePathRisk(path.join('/Users/example-test/Library/CloudStorage/Dropbox-work/project', 'task-manager.db'));
  assert.equal(cloud.risky, true);
  assert.equal(cloud.reason, 'cloud_sync_sqlite_wal');
  assert.equal(cloud.provider, 'dropbox');

  const directDropbox = classifySqlitePathRisk(path.join('/Users/example-test/Dropbox/work/claude', 'memda-brain.db'));
  assert.equal(directDropbox.risky, true);
  assert.equal(directDropbox.provider, 'dropbox');
});

test('leaves ordinary local SQLite paths unblocked', () => {
  const local = classifySqlitePathRisk(path.join('/Users/example-test/.memda/data', 'memda-brain.db'));
  assert.equal(local.risky, false);
  assert.equal(local.reason, '');
});

test('enforces error mode while allowing explicit override', () => {
  resetSqliteStoragePolicyWarnings();
  const dbPath = path.join('/Users/example-test/Dropbox/work/claude/task-manager', 'memda-brain.db');

  assert.equal(sqliteStoragePolicyMode({
    prefix: 'MEMDA',
    env: { MEMDA_SQLITE_STORAGE_POLICY: 'error' },
  }), 'error');

  assert.throws(() => enforceSqliteStoragePolicy(dbPath, {
    prefix: 'MEMDA',
    env: { MEMDA_SQLITE_STORAGE_POLICY: 'error' },
    label: 'test db',
  }), /unsafe for a live SQLite WAL database/);

  const allowed = enforceSqliteStoragePolicy(dbPath, {
    prefix: 'MEMDA',
    env: {
      MEMDA_SQLITE_STORAGE_POLICY: 'error',
      MEMDA_ALLOW_UNSAFE_CLOUD_SQLITE: '1',
    },
    label: 'test db',
  });
  assert.equal(allowed.risky, true);
  assert.equal(allowed.mode, 'off');
  assert.equal(allowed.blocked, false);
});

test('Memda brain installs a shared SQLite write lock', () => {
  const brainSource = fs.readFileSync(path.join(__dirname, '..', 'brain.js'), 'utf8');
  assert.match(brainSource, /shared[\\/]+sqlite-write-lock/);
  assert.match(brainSource, /installSqliteWriteLock/);
});
