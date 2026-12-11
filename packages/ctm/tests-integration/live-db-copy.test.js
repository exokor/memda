'use strict';

const { afterEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const tempDb = require('../tests/helpers/temp-db');

// These module-path variables were
// invisible to the static require graph -- literal specifiers below resolve
// to the exact same files, no behaviour change.

let cleanupFns = [];

function mkDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-live-copy-'));
  cleanupFns.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function loadFreshDb(dataDir) {
  try { require('../db.js').closeDb({ checkpointMode: 'NONE' }); } catch {}
  delete require.cache[require.resolve('../db.js')];
  process.env.CTM_DATA_DIR = dataDir;
  return require('../db.js');
}

function quickCheck(dbPath) {
  const d = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const rows = d.pragma('quick_check');
    return String(Object.values(rows[0] || {})[0] || '');
  } finally {
    d.close();
  }
}

afterEach(() => {
  try { require('../db.js').closeDb({ checkpointMode: 'NONE' }); } catch {}
  delete require.cache[require.resolve('../db.js')];
  delete process.env.CTM_DATA_DIR;
  for (const fn of cleanupFns.splice(0)) fn();
});

test('copyLiveDatabaseTo copies a live CTM DB through SQLite backup', async () => {
  const dataDir = mkDataDir();
  const copyDir = mkDataDir();
  const db = loadFreshDb(dataDir);
  const dbPath = path.join(dataDir, "task-manager.db");
  const copyPath = path.join(copyDir, 'task-manager.db');
  tempDb.cloneDb(path.dirname(dbPath), { name: path.basename(dbPath), dbModule: db });
  db.setSetting('live-copy-test', { ok: true });

  await assert.rejects(
    () => db.copyLiveDatabaseTo(dbPath),
    /destination must differ/
  );

  const result = await db.copyLiveDatabaseTo(copyPath);
  assert.equal(result.path, copyPath);
  assert.ok(result.size > 0);
  assert.equal(quickCheck(copyPath), 'ok');

  const copied = new Database(copyPath, { readonly: true, fileMustExist: true });
  try {
    const row = copied.prepare('SELECT value FROM settings WHERE key = ?').get('live-copy-test');
    assert.deepEqual(JSON.parse(row.value), { ok: true });
  } finally {
    copied.close();
  }
});
