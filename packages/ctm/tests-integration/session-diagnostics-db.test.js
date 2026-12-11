'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const dbModule = require('../db');
const tempDb = require('../tests/helpers/temp-db');

test('session diagnostics persist in the CTM database', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-session-diagnostics-db-'));
  const dbPath = path.join(tmp, "task-manager.db");
  try {
    tempDb.cloneDb(path.dirname(dbPath), { name: path.basename(dbPath), dbModule: dbModule });

    const entry = dbModule.addSessionDiagnostic('ctm-1', 'codex-state-rollout-blocked', {
      reason: 'state_db_corrupt',
      long: 'x'.repeat(800),
    });
    assert.ok(entry.id);

    const rows = dbModule.listSessionDiagnostics('ctm-1');
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].event, 'codex-state-rollout-blocked');
    assert.strictEqual(rows[0].reason, 'state_db_corrupt');
    assert.ok(rows[0].long.endsWith('...'));

    dbModule.closeDb();
    dbModule.initDb(dbPath);
    const restored = dbModule.listSessionDiagnostics('ctm-1');
    assert.strictEqual(restored.length, 1);
    assert.strictEqual(restored[0].event, 'codex-state-rollout-blocked');
  } finally {
    try { dbModule.closeDb(); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
