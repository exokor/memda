'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const Database = require('better-sqlite3');

function freshDb(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  process.env.CTM_DATA_DIR = dir;
  delete require.cache[require.resolve('../db.js')];
  const db = require('../db.js');
  db.initDb();
  return { dir, db };
}

function cleanup(dir, db) {
  try { db.closeDb(); } catch {}
  fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.CTM_DATA_DIR;
  delete require.cache[require.resolve('../db.js')];
}

test('createBackupSync fails closed on checkpoint and creates a readable backup', () => {
  const { dir, db } = freshDb('ctm-backup-safe-');
  try {
    db.upsertSession('ctm-backup-1', {
      agentSessionId: 'agent-backup-1',
      projectPath: '/workspace',
      title: 'Backed up',
    });

    const result = db.createBackupSync('race-test');
    assert.ok(result.backupName.includes('race-test'));
    assert.ok(fs.existsSync(result.backupPath));

    // Once the split has flipped, ctm_sessions physically lives in core.db, not the base
    // file — a backup is a SET (the split-aware
    // backup companions), and result.backupPath is only the base member. Check the
    // 'core' member of the set (result.domainFiles) when one was produced; fall back to
    // the base backup itself pre-split, when there is no sibling to check.
    const coreMember = (result.domainFiles || []).find((name) => name.startsWith('core-'));
    const sourcePath = coreMember ? path.join(path.dirname(result.backupPath), coreMember) : result.backupPath;
    const backupDbPath = path.join(dir, 'backup-copy.db');
    fs.writeFileSync(backupDbPath, zlib.gunzipSync(fs.readFileSync(sourcePath)));
    const backup = new Database(backupDbPath, { readonly: true, fileMustExist: true });
    try {
      const row = backup.prepare('SELECT title FROM ctm_sessions WHERE id = ?').get('ctm-backup-1');
      assert.strictEqual(row.title, 'Backed up');
    } finally {
      backup.close();
    }
  } finally {
    cleanup(dir, db);
  }
});
