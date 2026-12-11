'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const db = require('../db');
const { PG_HANDLERS: sharedPgHandlers } = require('@memda/shared/storage/pg-backend');
const { PG_HANDLERS: memdaPgHandlers } = require('@memda/shared/storage/pg-backend');
const tempDb = require('../tests/helpers/temp-db');

function columns(handle) {
  return handle.prepare('PRAGMA table_info(approval_decisions)').all().map(row => row.name);
}

test('approval audit revisions survive a genuine pre-column upgrade and stale CAS', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-approval-audit-upgrade-'));
  const dbPath = path.join(dir, "task-manager.db");
  t.after(() => {
    try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });

  tempDb.cloneDb(path.dirname(dbPath), { name: path.basename(dbPath), dbModule: db });
  const originalDigest = 'a'.repeat(32);
  const originalId = db.addApprovalDecision({
    sessionId: 'audit-session', permissionContextId: 'audit-prompt', decision: 'escalated',
    decidedBy: 'blocklist', reasonCode: 'policy_review', actionHash: originalDigest,
    policyRevision: 'b'.repeat(64), analysisRevision: 'fixture-parser',
  });
  const telemetry = db.dbFor('approval_decisions');
  const storedActionHash = telemetry.prepare('SELECT action_hash FROM approval_decisions WHERE id = ?').get(originalId).action_hash;
  assert.match(storedActionHash, /^[a-f0-9]{64}$/);
  telemetry.prepare('ALTER TABLE approval_decisions DROP COLUMN policy_revision').run();
  telemetry.prepare('ALTER TABLE approval_decisions DROP COLUMN analysis_revision').run();
  assert.equal(columns(telemetry).includes('policy_revision'), false);
  assert.equal(columns(telemetry).includes('analysis_revision'), false);
  db.closeDb({ checkpointMode: 'NONE' });

  db.initDb(dbPath);
  const upgraded = db.dbFor('approval_decisions');
  assert.equal(columns(upgraded).includes('policy_revision'), true);
  assert.equal(columns(upgraded).includes('analysis_revision'), true);
  const preserved = upgraded.prepare('SELECT action_hash,policy_revision,analysis_revision FROM approval_decisions WHERE id = ?').get(originalId);
  assert.deepEqual(preserved, { action_hash: storedActionHash, policy_revision: '', analysis_revision: '' });

  const newId = db.addApprovalDecision({
    sessionId: 'audit-session', permissionContextId: 'new-prompt', decision: 'escalated',
    decidedBy: 'policy', reasonCode: 'policy_review', actionHash: originalDigest,
    policyRevision: 'c'.repeat(64), analysisRevision: 'new-parser',
  });
  assert.deepEqual(upgraded.prepare('SELECT policy_revision,analysis_revision FROM approval_decisions WHERE id = ?').get(newId), {
    policy_revision: 'c'.repeat(64), analysis_revision: 'new-parser',
  });

  for (const reasonCode of ['policy_ask', 'policy_deny']) {
    const id = db.addApprovalDecision({
      sessionId: 'audit-session', permissionContextId: `${reasonCode}-prompt`, decision: 'escalated',
      decidedBy: 'policy', reasonCode, actionHash: reasonCode,
    });
    assert.equal(upgraded.prepare('SELECT reason_code FROM approval_decisions WHERE id = ?').get(id).reason_code, reasonCode);
  }

  for (const [label, handlers] of [['shared', sharedPgHandlers], ['memda mirror', memdaPgHandlers]]) {
    for (const reasonCode of ['policy_ask', 'policy_deny']) {
      const calls = [];
      await handlers.addApprovalDecision({
        async query(sql, params) {
          calls.push({ sql, params });
          return { rows: [{ id: 1 }] };
        },
      }, [{ sessionId: 'audit-session', reasonCode }]);
      assert.ok(calls[0].params.includes(reasonCode), `${label} must persist ${reasonCode}`);
    }
  }

  assert.equal(db.expireStaleHeldApprovalDecision({
    decisionId: newId, sessionId: 'wrong-session', permissionContextId: 'new-prompt', actionHash: originalDigest,
  }).changed, 0);
  assert.deepEqual(db.expireStaleHeldApprovalDecision({
    decisionId: newId, sessionId: 'audit-session', permissionContextId: 'new-prompt', actionHash: originalDigest,
  }), { ok: true, code: 'expired', changed: 1 });
  assert.deepEqual(db.expireStaleHeldApprovalDecision({
    decisionId: newId, sessionId: 'audit-session', permissionContextId: 'new-prompt', actionHash: originalDigest,
  }), { ok: false, code: 'stale', changed: 0 });
  assert.deepEqual(upgraded.prepare('SELECT decision,decided_by,reason_code,action_hash,policy_revision,analysis_revision FROM approval_decisions WHERE id = ?').get(newId), {
    decision: 'expired', decided_by: 'policy', reason_code: 'policy_review', action_hash: storedActionHash,
    policy_revision: 'c'.repeat(64), analysis_revision: 'new-parser',
  });
});
