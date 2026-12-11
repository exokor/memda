'use strict';

const { afterEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tempDb = require('../tests/helpers/temp-db');
const { waitFor } = require('../../../tools/wait-for');

// DB_PATH was a variable, invisible to
// the static require graph -- literal specifier resolves to the same file.
let cleanup = [];
let savedEnv;

function freshDb(env = {}) {
  try { require('../db.js').closeDb({ checkpointMode: 'NONE' }); } catch {}
  delete require.cache[require.resolve('../db.js')];
  savedEnv = { ...process.env };
  Object.assign(process.env, env);
  return require('../db.js');
}

afterEach(() => {
  try { require('../db.js').closeDb({ checkpointMode: 'NONE' }); } catch {}
  delete require.cache[require.resolve('../db.js')];
  if (savedEnv) process.env = savedEnv;
  savedEnv = null;
  for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

test('dev DB open refuses the primary data directory unless explicitly allowed', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-primary-guard-'));
  cleanup.push(home);
  const primary = path.join(home, '.memda', 'data');
  const db = freshDb({ HOME: home, DEV_CTM_PORT: '4999' });

  assert.throws(
    // Asserts initDb refuses to open the primary DB in dev.
    () => db.initDb(path.join(primary, 'task-manager.db')),
    (error) => error && error.code === 'CTM_PRIMARY_DB_REFUSED_IN_DEV',
  );
});

test('CTM_ALLOW_PRIMARY_DB explicitly permits a dev DB open', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-primary-guard-'));
  cleanup.push(home);
  const primary = path.join(home, '.memda', 'data');
  const db = freshDb({ HOME: home, DEV_CTM_PORT: '4999', CTM_ALLOW_PRIMARY_DB: '1' });

  // Asserts initDb permits the primary DB once CTM_ALLOW_PRIMARY_DB is set.
  assert.doesNotThrow(() => db.initDb(path.join(primary, 'task-manager.db')));
});

test('dev DB open also refuses an explicitly configured primary data directory', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-primary-config-'));
  cleanup.push(root);
  const primary = path.join(root, 'configured-primary');
  const db = freshDb({
    HOME: path.join(root, 'home'),
    DEV_CTM_PORT: '4999',
    CTM_PRIMARY_DATA_DIR: primary,
  });

  assert.throws(
    () => db.connectDb(path.join(primary, 'task-manager.db')),
    (error) => error && error.code === 'CTM_PRIMARY_DB_REFUSED_IN_DEV',
  );
  assert.equal(fs.existsSync(primary), false, 'refusal happens before any primary-path writes');
});

test('daily backup without an external runner records a production skip', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-backup-skip-'));
  cleanup.push(dataDir);
  const db = freshDb({ CTM_DATA_DIR: dataDir });
  tempDb.cloneDb(dataDir, { name: "task-manager.db", dbModule: db });
  db.setBackupRunner(null);

  const before = db.getBackupRunnerStats();
  db.startDailyBackup();
  const after = await waitFor(() => {
    const stats = db.getBackupRunnerStats();
    return stats.skippedNoRunner === before.skippedNoRunner + 1
      && stats.lastSkipReason === 'runner_unavailable'
      && stats;
  }, { label: 'daily backup no-runner skip' });

  assert.equal(after.skippedNoRunner, before.skippedNoRunner + 1);
  assert.equal(after.lastSkipReason, 'runner_unavailable');
});

test('prompt-execution lookup index remains declared for existing databases', () => {
  const { REQUIRED_INDEXES } = require('../lib/schema-indexes');
  const index = REQUIRED_INDEXES.find((entry) => entry.name === 'idx_pe_executed');
  assert.ok(index, 'prompt-execution lookup index must be declared');
  assert.match(index.sql, /prompt_executions\(executed_at\)/);
});
