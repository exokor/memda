'use strict';

const { afterEach, describe, test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const storage = require('../lib/storage-migration');

const tmpRoots = [];

function tmpDir(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-storage-${name}-`));
  tmpRoots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('storage migration planning', () => {
  test('distinguishes online backup-only changes from live database moves', () => {
    const plan = storage.buildStorageMigrationPlan({
      services: {
        ctm: { backup_dir: '/tmp/next-ctm-backups' },
        memda: { backup_dir: '/tmp/next-memda-backups' },
      },
    }, {
      env: { CTM_STORAGE_CONTROL_DIR: tmpDir('control') },
      ctmCurrent: {
        data_dir: '/tmp/current-ctm',
        db_path: '/tmp/current-ctm/task-manager.db',
        backup_dir: '/tmp/current-ctm/backups',
      },
      memdaCurrent: {
        data_dir: '/tmp/current-memda',
        db_path: '/tmp/current-memda/memda-brain.db',
        backup_dir: '/tmp/current-memda/backups',
      },
    });

    assert.equal(plan.requires_restart, false);
    assert.equal(plan.backup_dir_change_count, 2);
    assert.deepEqual(plan.steps, ['move_backup_snapshots']);
    assert.equal(plan.services.ctm.data_dir_changed, false);
    assert.equal(plan.services.ctm.backup_dir_changed, true);
  });

  test('live database moves produce a supervised restart plan for each changed service', () => {
    const ctmTarget = tmpDir('ctm-data');
    const memdaTarget = tmpDir('memda-data');
    const plan = storage.buildStorageMigrationPlan({
      services: {
        ctm: { data_dir: ctmTarget, backup_dir: path.join(ctmTarget, 'backups') },
        memda: { data_dir: memdaTarget, backup_dir: path.join(memdaTarget, 'backups') },
      },
    }, {
      env: { CTM_STORAGE_CONTROL_DIR: tmpDir('control') },
      ctmCurrent: {
        data_dir: '/tmp/current-ctm',
        db_path: '/tmp/current-ctm/task-manager.db',
        backup_dir: '/tmp/current-ctm/backups',
      },
      memdaCurrent: {
        data_dir: '/tmp/current-memda',
        db_path: '/tmp/current-memda/memda-brain.db',
        backup_dir: '/tmp/current-memda/backups',
      },
    });

    assert.equal(plan.requires_restart, true);
    assert.equal(plan.data_dir_change_count, 2);
    assert.ok(plan.steps.includes('stop_ctm'));
    assert.ok(plan.steps.includes('verify_sqlite_images'));
    assert.ok(plan.steps.includes('restart_memda'));
    assert.equal(plan.services.ctm.target_db_path, path.join(ctmTarget, 'task-manager.db'));
    assert.equal(plan.services.memda.target_db_path, path.join(memdaTarget, 'memda-brain.db'));
  });
});

describe('storage migration startup guard', () => {
  test('blocks while a live supervisor owns a fresh lock', () => {
    const controlDir = tmpDir('guard');
    const env = { CTM_STORAGE_CONTROL_DIR: controlDir };
    const paths = storage.migrationPaths(env);
    storage.atomicWriteJson(paths.lockPath, {
      id: 'migration-1',
      pid: process.pid,
      state: 'running',
      started_at: new Date().toISOString(),
      heartbeat_at: new Date().toISOString(),
    });

    const guard = storage.startupGuard('CTM', env);
    assert.equal(guard.ok, false);
    assert.equal(guard.active, true);
  });

  test('allows the supervisor-owned restart phase without treating it as stale', () => {
    const controlDir = tmpDir('guard-allow');
    const env = { CTM_STORAGE_CONTROL_DIR: controlDir };
    const paths = storage.migrationPaths(env);
    storage.atomicWriteJson(paths.lockPath, {
      id: 'migration-2',
      pid: process.pid,
      state: 'restart_ctm',
      allow_start: true,
      started_at: new Date().toISOString(),
      heartbeat_at: new Date().toISOString(),
    });

    const guard = storage.startupGuard('CTM', env);
    assert.equal(guard.ok, true);
    assert.equal(guard.active, false);
    assert.equal(guard.stale, false);
  });

  test('fails open for stale dead locks', () => {
    const controlDir = tmpDir('guard-stale');
    const env = { CTM_STORAGE_CONTROL_DIR: controlDir };
    const paths = storage.migrationPaths(env);
    storage.atomicWriteJson(paths.lockPath, {
      id: 'migration-3',
      pid: 99999999,
      state: 'running',
      started_at: '2020-01-01T00:00:00.000Z',
      heartbeat_at: '2020-01-01T00:00:00.000Z',
    });

    const guard = storage.startupGuard('CTM', env);
    assert.equal(guard.ok, true);
    assert.equal(guard.stale, true);
  });
});

describe('storage migration supervisor', () => {
  test('dry-run writes a completed journal without stopping services', () => {
    const controlDir = tmpDir('supervisor-control');
    const ctmTarget = tmpDir('supervisor-ctm-target');
    const memdaTarget = tmpDir('supervisor-memda-target');
    const plan = storage.buildStorageMigrationPlan({
      services: {
        ctm: { data_dir: ctmTarget, backup_dir: path.join(ctmTarget, 'backups') },
        memda: { data_dir: memdaTarget, backup_dir: path.join(memdaTarget, 'backups') },
      },
    }, {
      env: { CTM_STORAGE_CONTROL_DIR: controlDir },
      ctmCurrent: {
        data_dir: '/tmp/current-ctm',
        db_path: '/tmp/current-ctm/task-manager.db',
        backup_dir: '/tmp/current-ctm/backups',
      },
      memdaCurrent: {
        data_dir: '/tmp/current-memda',
        db_path: '/tmp/current-memda/memda-brain.db',
        backup_dir: '/tmp/current-memda/backups',
      },
    });
    const written = storage.writeMigrationPlan(plan, { CTM_STORAGE_CONTROL_DIR: controlDir });

    execFileSync(process.execPath, [
      path.join(__dirname, '..', 'bin', 'storage-migration-supervisor.js'),
      '--journal',
      written.journal_path,
      '--dry-run',
    ], {
      cwd: path.join(__dirname, '..', '..', '..'),
      env: { ...process.env, CTM_STORAGE_CONTROL_DIR: controlDir },
      stdio: 'pipe',
    });

    const journal = storage.safeReadJson(written.journal_path);
    const active = storage.readActiveMigration({ CTM_STORAGE_CONTROL_DIR: controlDir });
    assert.equal(journal.state, 'completed');
    assert.equal(journal.dry_run, true);
    assert.equal(active.active, false);
    assert.equal(active.terminal, true);
  });
});
