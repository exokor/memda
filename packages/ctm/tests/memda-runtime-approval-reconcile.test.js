'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  reconcileTerminalMemdaRuntimeApprovalMirrors,
} = require('../lib/memda-runtime-approval-reconcile');

test('terminal Memda authority repairs a pending runtime approval, task, and turn mirror', async () => {
  const calls = [];
  const db = {
    async listPendingMemdaRuntimeApprovals() {
      return [{
        approvalId: 'memda:perm_stale',
        ctmSessionId: 'session-1',
        turnId: '',
        metadata: { approvalDecisionRowId: 42, requestId: 'perm_stale' },
      }];
    },
    async getApprovalDecisionsByIds(ids) {
      assert.deepEqual(ids, [42]);
      return [{
        id: 42,
        session_id: 'session-1',
        memda_request_id: 'perm_stale',
        decision: 'expired',
        runtime_turn_id: 'umsg-runtime-1',
      }];
    },
  };
  const result = await reconcileTerminalMemdaRuntimeApprovalMirrors({
    db,
    runtimeApprovals: {
      async recordRuntimeApprovalResolved(_db, approvalId, patch) {
        calls.push(['approval', approvalId, patch.status, patch.decision]);
        return { record: { approvalId, status: patch.status } };
      },
    },
    async retireTurn({ sessionId, turnId, status }) {
      calls.push(['tasks', sessionId, turnId, status]);
    },
    async completeTurn({ ctmSessionId, turnId, status }) {
      calls.push(['turn', ctmSessionId, turnId, status]);
    },
    broadcast(sessionId) { calls.push(['broadcast', sessionId]); },
  });

  assert.deepEqual(result, { examined: 1, repaired: 1, skipped: 0, errors: [] });
  assert.deepEqual(calls, [
    ['approval', 'memda:perm_stale', 'expired', 'expired'],
    ['tasks', 'session-1', 'umsg-runtime-1', 'stopped'],
    ['turn', 'session-1', 'umsg-runtime-1', 'stopped'],
    ['broadcast', 'session-1'],
  ]);
});

test('an authority row that is still escalated leaves the live runtime mirror alone', async () => {
  let touched = false;
  const result = await reconcileTerminalMemdaRuntimeApprovalMirrors({
    db: {
      listPendingMemdaRuntimeApprovals() {
        return [{
          approvalId: 'memda:perm_live',
          ctmSessionId: 'session-live',
          metadata: { approvalDecisionRowId: 7 },
        }];
      },
      getApprovalDecisionsByIds() {
        return [{ id: 7, decision: 'escalated', runtime_turn_id: 'umsg-live' }];
      },
    },
    runtimeApprovals: { recordRuntimeApprovalResolved() { touched = true; } },
    retireTurn() { touched = true; },
    completeTurn() { touched = true; },
  });
  assert.equal(touched, false);
  assert.deepEqual(result, { examined: 1, repaired: 0, skipped: 1, errors: [] });
});

test('authority decisions preserve approved and denied outcomes when repairing mirrors', async () => {
  const statuses = [];
  await reconcileTerminalMemdaRuntimeApprovalMirrors({
    db: {
      listPendingMemdaRuntimeApprovals() {
        return [
          { approvalId: 'memda:perm_yes', ctmSessionId: 's', metadata: { approvalDecisionRowId: 1 } },
          { approvalId: 'memda:perm_no', ctmSessionId: 's', metadata: { approvalDecisionRowId: 2 } },
        ];
      },
      getApprovalDecisionsByIds() {
        return [
          { id: 1, decision: 'approved' },
          { id: 2, decision: 'denied' },
        ];
      },
    },
    runtimeApprovals: {
      recordRuntimeApprovalResolved(_db, _id, patch) {
        statuses.push([patch.status, patch.decision]);
        return { record: {} };
      },
    },
  });
  assert.deepEqual(statuses, [['approved', 'approved'], ['denied', 'denied']]);
});
