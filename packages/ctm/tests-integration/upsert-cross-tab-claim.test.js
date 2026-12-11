// Regression test: upsertSession rejects cross-tab claims.
// Simulates the mass-spawn race where two CTM tabs try to claim the same JSONL file.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const tempDb = require('../tests/helpers/temp-db');

test('upsertSession rejects cross-tab agent_session_id claim', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-upsert-cross-'));
  process.env.CTM_DATA_DIR = dir;
  // Fresh require so the DB module picks up the env var
  delete require.cache[require.resolve('../db.js')];
  const db = require('../db.js');

  try {
    tempDb.cloneDb(dir, { dbModule: db });

    // Tab A successfully claims agent_session X
    db.upsertSession('tab-a-0000-0000-0000-000000000001', {
      agentSessionId: 'agent-x-0000-0000-0000-000000000001',
      projectPath: '/workspace',
      title: 'Tab A',
    });

    // Tab B tries to claim the SAME agent_session X → should throw E_CROSS_TAB_CLAIM
    assert.throws(
      () => db.upsertSession('tab-b-0000-0000-0000-000000000001', {
        agentSessionId: 'agent-x-0000-0000-0000-000000000001',
        projectPath: '/workspace',
        title: 'Tab B',
      }),
      (err) => {
        assert.strictEqual(err.code, 'E_CROSS_TAB_CLAIM');
        assert.strictEqual(err.existingCtmSessionId, 'tab-a-0000-0000-0000-000000000001');
        assert.strictEqual(err.attemptedCtmSessionId, 'tab-b-0000-0000-0000-000000000001');
        return true;
      },
    );

    // DB should be unchanged — X still mapped to A
    const d = db.getDb();
    const row = db.dbFor('agent_sessions').prepare('SELECT ctm_session_id FROM agent_sessions WHERE agent_session_id = ?')
      .get('agent-x-0000-0000-0000-000000000001');
    assert.strictEqual(row.ctm_session_id, 'tab-a-0000-0000-0000-000000000001');
  } finally {
    try { db.closeDb(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.CTM_DATA_DIR;
  }
});

test('upsertSession allows re-upsert by the same tab', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-upsert-same-'));
  process.env.CTM_DATA_DIR = dir;
  delete require.cache[require.resolve('../db.js')];
  const db = require('../db.js');

  try {
    tempDb.cloneDb(dir, { dbModule: db });

    // Tab A claims agent_session X
    db.upsertSession('tab-a-0000-0000-0000-000000000002', {
      agentSessionId: 'agent-x-0000-0000-0000-000000000002',
      projectPath: '/workspace',
      title: 'Tab A',
    });
    // Same tab A upserts again — should succeed (idempotent)
    db.upsertSession('tab-a-0000-0000-0000-000000000002', {
      agentSessionId: 'agent-x-0000-0000-0000-000000000002',
      projectPath: '/workspace',
      title: 'Tab A',
      fileSize: 1024,
    });
    const d = db.getDb();
    const row = db.dbFor('agent_sessions').prepare('SELECT ctm_session_id, file_size FROM agent_sessions WHERE agent_session_id = ?')
      .get('agent-x-0000-0000-0000-000000000002');
    assert.strictEqual(row.ctm_session_id, 'tab-a-0000-0000-0000-000000000002');
    assert.strictEqual(row.file_size, 1024);
  } finally {
    try { db.closeDb(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.CTM_DATA_DIR;
  }
});

test('upsertSession with allowReclaim: true overrides the guard', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-upsert-reclaim-'));
  process.env.CTM_DATA_DIR = dir;
  delete require.cache[require.resolve('../db.js')];
  const db = require('../db.js');

  try {
    tempDb.cloneDb(dir, { dbModule: db });

    db.upsertSession('tab-a-0000-0000-0000-000000000003', {
      agentSessionId: 'agent-x-0000-0000-0000-000000000003',
      projectPath: '/workspace',
    });
    // Repair tool: explicitly opt into reassignment
    db.upsertSession('tab-b-0000-0000-0000-000000000003', {
      agentSessionId: 'agent-x-0000-0000-0000-000000000003',
      projectPath: '/workspace',
    }, { allowReclaim: true });

    const d = db.getDb();
    const row = db.dbFor('agent_sessions').prepare('SELECT ctm_session_id FROM agent_sessions WHERE agent_session_id = ?')
      .get('agent-x-0000-0000-0000-000000000003');
    assert.strictEqual(row.ctm_session_id, 'tab-b-0000-0000-0000-000000000003');
  } finally {
    try { db.closeDb(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.CTM_DATA_DIR;
  }
});

// The transcript watcher indexes an unowned Claude transcript as its OWN stub row
// (ctm id == agent id). A tab that then resumes that transcript must win the claim -- refusing it left
// the tab with no startup_tasks row (createSessionWithStartupTask is one transaction), so it vanished
// on the next restart. The stub is retired by the same claim.
test('a resuming tab reclaims the watcher stub (ctm id == agent id) and the atomic startup row lands', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-upsert-stub-'));
  process.env.CTM_DATA_DIR = dir;
  delete require.cache[require.resolve('../db.js')];
  const db = require('../db.js');
  const agentId = 'stub-0000-0000-0000-000000000004';
  const tabId = 'tab-c-0000-0000-0000-000000000004';
  try {
    tempDb.cloneDb(dir, { dbModule: db });
    db.upsertSession(agentId, { agentSessionId: agentId, projectPath: '/workspace', title: 'indexed transcript' });
    db.createSessionWithStartupTask({
      sessionId: tabId, label: 'resume', cmd: 'claude', args: ['--resume', agentId], cwd: '/workspace',
      sessionData: { agentSessionId: agentId, provider: 'claude', projectPath: '/workspace' },
    });
    const core = db.dbFor('agent_sessions');
    assert.strictEqual(core.prepare('SELECT ctm_session_id FROM agent_sessions WHERE agent_session_id = ?').get(agentId).ctm_session_id, tabId);
    assert.ok(db.getStartupTask(tabId), 'the resuming tab has its startup_tasks row (restorable)');
    assert.strictEqual(db.dbFor('ctm_sessions').prepare('SELECT id FROM ctm_sessions WHERE id = ?').get(agentId), undefined,
      'the index stub is retired by the claim');
    assert.strictEqual(db.dbFor('ctm_sessions').prepare('SELECT title FROM ctm_sessions WHERE id = ?').get(tabId).title, 'indexed transcript',
      'the stub title carries over to the claiming tab');
  } finally {
    try { db.closeDb(); } catch { /* expected: idempotent teardown */ }
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.CTM_DATA_DIR;
  }
});

test('a stub id that was opened as a live tab (running startup task) still refuses a second claim', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-upsert-livestub-'));
  process.env.CTM_DATA_DIR = dir;
  delete require.cache[require.resolve('../db.js')];
  const db = require('../db.js');
  const agentId = 'live-0000-0000-0000-000000000005';
  try {
    tempDb.cloneDb(dir, { dbModule: db });
    db.createSessionWithStartupTask({
      sessionId: agentId, label: 'live', cmd: 'claude', args: [], cwd: '/workspace',
      sessionData: { agentSessionId: agentId, provider: 'claude', projectPath: '/workspace' },
    });
    assert.throws(() => db.upsertSession('tab-d-0000-0000-0000-000000000005', { agentSessionId: agentId, projectPath: '/workspace' }),
      (err) => err.code === 'E_CROSS_TAB_CLAIM');
  } finally {
    try { db.closeDb(); } catch { /* expected: idempotent teardown */ }
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.CTM_DATA_DIR;
  }
});
