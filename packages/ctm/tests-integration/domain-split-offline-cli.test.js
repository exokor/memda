'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const Database = require('better-sqlite3');
const { resolveDomainDbPath } = require('../lib/domain-db-paths');

test('offline CLI sweep repairs a sibling without requiring enrollment state', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-offline-sweep-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const siblingPath = resolveDomainDbPath('core', dbPath, {
    splitEnabled: true,
    flipped: true,
  });
  const base = new Database(dbPath);
  const sibling = new Database(siblingPath);
  try {
    base.exec('CREATE TABLE ctm_device_tokens (id TEXT PRIMARY KEY)');
    sibling.exec(`
      CREATE TABLE ctm_device_tokens (id TEXT PRIMARY KEY);
      INSERT INTO ctm_device_tokens (id) VALUES ('stale');
    `);
  } finally {
    sibling.close();
    base.close();
  }

  try {
    const cliPath = path.join(__dirname, '..', 'bin', 'run-domain-split-migration.js');
    const result = spawnSync(process.execPath, [
      cliPath,
      '--domain', 'core',
      '--db', dbPath,
      '--sweep-base-resident',
    ], {
      encoding: 'utf8', timeout: 20_000,
      // NODE_OPTIONS rides tests/env-guard.js into this spawned child; its own
      // "[test-env-guard] cleared inherited primary env: ..." stdout line would otherwise
      // corrupt the pure-JSON stdout this test parses.
      env: { ...process.env, CTM_TEST_ENV_GUARD_QUIET: '1' },
    });

    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
    const report = JSON.parse(result.stdout);
    assert.strictEqual(report.action, 'sweep-base-resident');
    assert.deepStrictEqual(report.result.dropped, [
      { table: 'ctm_device_tokens', rows: 1 },
    ]);

    const verify = new Database(siblingPath, { readonly: true });
    try {
      assert.strictEqual(
        verify.prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='ctm_device_tokens'",
        ).get(),
        undefined,
      );
    } finally {
      verify.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('offline CLI sweep does not create a missing sibling file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-offline-sweep-missing-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const siblingPath = resolveDomainDbPath('core', dbPath, {
    splitEnabled: true,
    flipped: true,
  });
  const base = new Database(dbPath);
  base.exec('CREATE TABLE ctm_device_tokens (id TEXT PRIMARY KEY)');
  base.close();

  try {
    const cliPath = path.join(__dirname, '..', 'bin', 'run-domain-split-migration.js');
    const result = spawnSync(process.execPath, [
      cliPath,
      '--domain', 'core',
      '--db', dbPath,
      '--sweep-base-resident',
    ], {
      encoding: 'utf8', timeout: 20_000,
      // NODE_OPTIONS rides tests/env-guard.js into this spawned child; its own
      // "[test-env-guard] cleared inherited primary env: ..." stdout line would otherwise
      // corrupt the pure-JSON stdout this test parses.
      env: { ...process.env, CTM_TEST_ENV_GUARD_QUIET: '1' },
    });

    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
    assert.strictEqual(JSON.parse(result.stdout).reason, 'sibling file does not exist');
    assert.strictEqual(fs.existsSync(siblingPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
