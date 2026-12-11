'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { resolveMemdaApprovalLifecycle } = require('../lib/memda-permission-reply');

test('in-chat replies close approval_decisions and runtime_approvals', async () => {
  const calls = [];
  const db = {
    async getPendingEscalations(sessionId) {
      calls.push(['list', sessionId]);
      return [{ id: 42, memda_request_id: 'perm_123', decision: 'escalated' }];
    },
    async resolveApprovalDecision(id, decision) { calls.push(['resolve-row', id, decision]); },
  };
  const runtimeApprovals = {
    approvalStatusFromDecision(decision, fallback) {
      return decision === 'deny' ? 'denied' : fallback;
    },
    async recordRuntimeApprovalResolved(_db, approvalId, patch) {
      calls.push(['resolve-runtime', approvalId, patch.status, patch.decision]);
    },
  };
  const result = await resolveMemdaApprovalLifecycle({
    db, runtimeApprovals, permId: 'perm_123', sessionId: 'session-1', decision: 'allow_once',
  });
  assert.equal(result.rowResolved, true);
  assert.equal(result.runtimeResolved, true);
  assert.deepEqual(calls, [
    ['list', 'session-1'],
    ['resolve-row', 42, 'approved'],
    ['resolve-runtime', 'memda:perm_123', 'approved', 'allow_once'],
  ]);
});

test('timeout closes approval rows as expired, never approved', async () => {
  const calls = [];
  const result = await resolveMemdaApprovalLifecycle({
    db: {
      async getPendingEscalations() { return [{ id: 43, memda_request_id: 'perm_timeout' }]; },
      async resolveApprovalDecision(id, status) { calls.push(['row', id, status]); },
    },
    runtimeApprovals: {
      approvalStatusFromDecision(decision, fallback) {
        return decision === 'timeout' ? 'expired' : fallback;
      },
      async recordRuntimeApprovalResolved(_db, id, patch) { calls.push(['runtime', id, patch.status]); },
    },
    permId: 'perm_timeout',
    sessionId: 'session-1',
    decision: 'timeout',
  });
  assert.equal(result.rowResolved, true);
  assert.equal(result.runtimeResolved, true);
  assert.deepEqual(calls, [
    ['row', 43, 'expired'],
    ['runtime', 'memda:perm_timeout', 'expired'],
  ]);
});

test('telemetry route does not create duplicate approval rows', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'permissions.js'), 'utf8');
  const start = source.indexOf('function handleRecord');
  const end = source.indexOf('\nfunction handleWarnings', start);
  assert.ok(start >= 0 && end > start);
  const route = source.slice(start, end);
  assert.doesNotMatch(route, /addApprovalDecision/);
  assert.match(route, /addPermissionLog/);
  assert.match(route, /resolveMemdaApprovalLifecycle/);
});

test('lifecycle persistence is observability and never throws into control flow', async () => {
  const result = await resolveMemdaApprovalLifecycle({
    db: {
      async getPendingEscalations() { throw new Error('db unavailable'); },
    },
    runtimeApprovals: {
      async recordRuntimeApprovalResolved() { throw new Error('runtime unavailable'); },
    },
    permId: 'perm_failure', sessionId: 'session-1', decision: 'deny', report: () => {},
  });
  assert.equal(result.rowResolved, false);
  assert.equal(result.runtimeResolved, false);
  assert.equal(result.errors.length, 2);
});

test('all canonical Memda approval lifecycle call sites persist runtime approval state', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.doesNotMatch(
    source,
    /resolveMemdaApprovalLifecycle\(\{\s*\n\s*db:\s*null,/,
    'db:null silently leaves ctm_runtime_approvals pending after authority is terminal',
  );
});

test('orphan reconciliation expires authority first, then converges runtime task and turn projections', () => {
  // Slice 2: moved to server/approvals.js (strangler-fig) — this
  // source-reading target moved with it. A later hand-split: the reconciler and the
  // bridge doctor it is sliced against now live in server/approvals-reconcile.js.
  const source = fs.readFileSync(path.join(__dirname, '..', 'server', 'approvals-reconcile.js'), 'utf8');
  const start = source.indexOf('async function _reconcileOrphanedMemdaPermissions');
  const end = source.indexOf('async function _buildPermissionBridgeDoctorWithRuntimeEvidence', start);
  assert.ok(start >= 0 && end > start, 'orphan reconciler body not found');
  const body = source.slice(start, end);
  assert.ok(
    body.indexOf('closeMemdaPermissionsForClosedRun') < body.indexOf('resolveMemdaApprovalLifecycle'),
    'the authority row must expire before lifecycle lookup so it cannot be re-resolved as approved',
  );
  assert.match(body, /row\.runtime_turn_id \|\| row\.turn_id/);
  assert.match(body, /retireTurnWithoutHydration/);
  assert.match(body, /completeRuntimeTurnRecord/);
});

test('Memda registration preserves the runtime turn identity in the canonical approval mirror', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'permissions.js'), 'utf8');
  const start = source.indexOf('function handleRegister');
  const end = source.indexOf('\nfunction handleApprovalHook', start);
  assert.ok(start >= 0 && end > start, 'Memda registration route not found');
  const route = source.slice(start, end);
  assert.match(
    route,
    /recordRuntimeApprovalRequested\(_deps\.dbModule, \{[\s\S]*?turnId:\s*String\(data\.runtime_turn_id \|\| data\.turn_id \|\| ''\)/,
    'runtime approvals without runtime turn identity cannot be retired reliably',
  );
});

test('periodic reconciliation repairs terminal authority/runtime mirror split-brain', () => {
  // Slice 2: server.js's setInterval now just arms
  // _approvals.runMemdaPermissionReconcileTick(...) each tick (server/approvals.js);
  // that function's own body is what actually chains the two recovery paths — this
  // source-reading target moved with it.
  const source = fs.readFileSync(path.join(__dirname, '..', 'server', 'approvals.js'), 'utf8');
  const start = source.indexOf('async function runMemdaPermissionReconcileTick');
  const end = source.indexOf('  return {', start);
  assert.ok(start >= 0 && end > start, 'permission reconcile tick not found');
  assert.match(
    source.slice(start, end),
    /_reconcileTerminalMemdaRuntimeApprovalMirrors/,
    'terminal authority rows must converge pending runtime approval/task/turn mirrors',
  );
});
