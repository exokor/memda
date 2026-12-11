'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createApplyActiveApprovalMutation, createExpireStaleHeldApprovalDecision, createSupersedeHeldApprovalDecision } = require('../lib/approval-held-decision-store');
const { OP_META } = require('@memda/shared/storage/contract');
const { PG_HANDLERS } = require('@memda/shared/storage/pg-backend');
const { createPgApprovalAssessmentHandlers } = require('@memda/shared/storage/pg-approval-assessments');

const ROOT = path.resolve(__dirname, '..', '..', '..');

test('held-review supersession is exact-row, prompt-bound, non-Memda, and attribution-preserving in every backend', async () => {
  const emitted = [];
  assert.equal(typeof createPgApprovalAssessmentHandlers, 'function');
  const handlers = PG_HANDLERS;
  const pool = { query: async (sql, params) => {
    emitted.push({ sql, params });
    return { rowCount: 1 };
  } };
  await handlers.supersedeHeldApprovalDecision(pool, [{ decisionId: 1, replacementDecisionId: 2, sessionId: 's', permissionContextId: 'p' }]);
  await handlers.expireStaleHeldApprovalDecision(pool, [{ decisionId: 1, sessionId: 's', permissionContextId: 'p', actionHash: 'a' }]);
  for (const { sql } of emitted) {
    assert.match(sql, /decision = 'expired'/);
    assert.match(sql, /session_id/);
    assert.match(sql, /permission_context_id/);
    assert.match(sql, /decision = 'escalated'/);
    assert.match(sql, /memda_request_id/);
    assert.doesNotMatch(sql, /decided_by\s*=/, 'must preserve initial attribution');
  }
  assert.equal(emitted[1].params[3], 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb');
});

test('SQLite helper expires only an exact same-owner replacement and preserves attribution/revisions', () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE approval_decisions (
    id INTEGER PRIMARY KEY, session_id TEXT, permission_context_id TEXT, action_hash TEXT,
    decision TEXT, decided_by TEXT, reason_code TEXT, policy_revision TEXT, analysis_revision TEXT,
    memda_request_id TEXT DEFAULT ''
  )`);
  const insert = db.prepare('INSERT INTO approval_decisions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  insert.run(1, 's1', 'p1', 'h1', 'escalated', 'blocklist', 'policy_review', 'r1', 'a1', '');
  const supersede = createSupersedeHeldApprovalDecision(() => db);
  assert.equal(supersede({ decisionId: 1, replacementDecisionId: 99, sessionId: 's1', permissionContextId: 'p1' }).ok, false);
  insert.run(2, 's2', 'p1', 'h1', 'escalated', 'blocklist', 'policy_review', 'r2', 'a2', '');
  assert.equal(supersede({ decisionId: 1, replacementDecisionId: 2, sessionId: 's1', permissionContextId: 'p1' }).ok, false);
  insert.run(3, 's1', 'p1', 'other', 'escalated', 'blocklist', 'policy_review', 'r2', 'a2', '');
  assert.equal(supersede({ decisionId: 1, replacementDecisionId: 3, sessionId: 's1', permissionContextId: 'p1' }).ok, false);
  insert.run(4, 's1', 'p1', 'h1', 'escalated', 'policy', 'policy_review', 'r2', 'a2', 'memda-1');
  assert.equal(supersede({ decisionId: 1, replacementDecisionId: 4, sessionId: 's1', permissionContextId: 'p1' }).ok, false);
  insert.run(5, 's1', 'p1', 'h1', 'escalated', 'policy', 'policy_review', 'r2', 'a2', '');
  assert.equal(supersede({ decisionId: 1, replacementDecisionId: 5, sessionId: 's1', permissionContextId: 'p1' }).ok, true);
  assert.deepEqual(db.prepare('SELECT decision,decided_by,reason_code,policy_revision,analysis_revision FROM approval_decisions WHERE id=1').get(), {
    decision: 'expired', decided_by: 'blocklist', reason_code: 'policy_review', policy_revision: 'r1', analysis_revision: 'a1',
  });
  db.close();
});

test('active overlay expiry forgets only exact returned row ids', () => {
  const active = new Map([[1, { session_id: 's', memda_request_id: 'w1' }], [2, { session_id: 's', memda_request_id: '' }]]);
  const forgotten = [];
  const apply = createApplyActiveApprovalMutation({ activeContexts: active, remember() {}, forget: id => forgotten.push(id) });
  apply('expireOpenMemdaPermissions', [{ sessionId: 's' }], { ok: true, rows: [{ id: 1 }] });
  assert.deepEqual(forgotten, [1]);
});

test('the exact supersession mutation is registered as a telemetry DB-owner write', () => {
  const domains = fs.readFileSync(path.join(ROOT, 'packages/ctm/lib/db-domains.js'), 'utf8');
  const registry = fs.readFileSync(path.join(ROOT, 'packages/ctm/lib/db-owner-op-registry.js'), 'utf8');
  assert.deepEqual(OP_META.addApprovalDecision, { kind: 'write', equality: 'exact', domain: 'telemetry' });
  assert.deepEqual(OP_META.resolveApprovalDecision, { kind: 'write', equality: 'exact', domain: 'telemetry' });
  assert.deepEqual(OP_META.supersedeHeldApprovalDecision, { kind: 'write', equality: 'exact', domain: 'telemetry' });
  assert.deepEqual(OP_META.expireStaleHeldApprovalDecision, { kind: 'write', equality: 'exact', domain: 'telemetry' });
  assert.match(domains, /'supersedeHeldApprovalDecision'/);
  assert.match(registry, /'supersedeHeldApprovalDecision'/);
  assert.match(registry, /'expireStaleHeldApprovalDecision'/);
});

test('stale held expiry exact-CAS preserves metadata and rejects repeat/provider/non-escalated rows', () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE approval_decisions (id INTEGER PRIMARY KEY, session_id TEXT, permission_context_id TEXT, action_hash TEXT, decision TEXT, decided_by TEXT, reason_code TEXT, policy_revision TEXT, analysis_revision TEXT, memda_request_id TEXT DEFAULT '')`);
  const add = db.prepare('INSERT INTO approval_decisions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  add.run(1, 's', 'p', 'h', 'escalated', 'policy', 'policy_review', 'r', 'a', '');
  add.run(2, 's', 'p', 'h', 'escalated', 'policy', 'policy_review', 'r', 'a', 'memda');
  add.run(3, 's', 'p', 'h', 'approved', 'user', 'user_review', 'r2', 'a2', '');
  const expire = createExpireStaleHeldApprovalDecision(() => db);
  assert.equal(expire({ decisionId: 1, sessionId: 's', permissionContextId: 'p', actionHash: 'wrong' }).changed, 0);
  assert.equal(expire({ decisionId: 2, sessionId: 's', permissionContextId: 'p', actionHash: 'h' }).changed, 0);
  assert.equal(expire({ decisionId: 3, sessionId: 's', permissionContextId: 'p', actionHash: 'h' }).changed, 0);
  assert.deepEqual(expire({ decisionId: 1, sessionId: 's', permissionContextId: 'p', actionHash: 'h' }), { ok: true, code: 'expired', changed: 1 });
  assert.deepEqual(expire({ decisionId: 1, sessionId: 's', permissionContextId: 'p', actionHash: 'h' }), { ok: false, code: 'stale', changed: 0 });
  assert.deepEqual(db.prepare('SELECT decision,decided_by,reason_code,policy_revision,analysis_revision FROM approval_decisions WHERE id=1').get(), { decision: 'expired', decided_by: 'policy', reason_code: 'policy_review', policy_revision: 'r', analysis_revision: 'a' });
  db.close();
});

test('supersession accepts an approved same-prompt replacement and leaves replacement unchanged', () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE approval_decisions (id INTEGER PRIMARY KEY, session_id TEXT, permission_context_id TEXT, action_hash TEXT, decision TEXT, decided_by TEXT, reason_code TEXT, policy_revision TEXT, analysis_revision TEXT, memda_request_id TEXT DEFAULT '')`);
  const add = db.prepare('INSERT INTO approval_decisions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  add.run(1, 's', 'p', 'h', 'escalated', 'policy', 'policy_review', 'r1', 'a1', '');
  add.run(2, 's', 'other-prompt', 'h', 'approved', 'user', 'user_review', 'r2', 'a2', '');
  const supersede = createSupersedeHeldApprovalDecision(() => db);
  assert.equal(supersede({ decisionId: 1, replacementDecisionId: 2, sessionId: 's', permissionContextId: 'p' }).changed, 0);
  add.run(3, 's', 'p', 'h', 'approved', 'user', 'user_review', 'r3', 'a3', '');
  assert.deepEqual(supersede({ decisionId: 1, replacementDecisionId: 3, sessionId: 's', permissionContextId: 'p' }), { ok: true, code: 'superseded', changed: 1 });
  assert.deepEqual(supersede({ decisionId: 1, replacementDecisionId: 3, sessionId: 's', permissionContextId: 'p' }), { ok: false, code: 'stale', changed: 0 });
  assert.deepEqual(db.prepare('SELECT decision,decided_by,reason_code,policy_revision,analysis_revision FROM approval_decisions WHERE id=3').get(), { decision: 'approved', decided_by: 'user', reason_code: 'user_review', policy_revision: 'r3', analysis_revision: 'a3' });
  db.close();
});
