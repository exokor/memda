'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createRuntimeApprovalExecutor } = require('../lib/runtime-approval-executor');

function harness(overrides = {}) {
  const calls = [];
  const promptId = 'a'.repeat(32);
  const sessionId = 'session-1';
  const approvalId = `shadow:${sessionId}:${promptId}`;
  let status = 'pending';
  const executor = createRuntimeApprovalExecutor({
    getSession: () => ({ id: sessionId }),
    isLiveSession: () => true,
    listPendingApprovals: () => status === 'pending'
      ? [{ approvalId, ctmSessionId: sessionId, status }]
      : [],
    getApproval: () => ({ approvalId, ctmSessionId: sessionId, status }),
    isHookPending: () => false,
    resolveHook: () => false,
    resolveProvider: () => ({ ok: true, providerId: 'codex' }),
    getSnapshot: async () => 'provider viewport',
    executeProviderInteraction: async (input) => {
      calls.push(['execute', input]);
      return { verified: true, status: 'verified-resolved' };
    },
    resolveRuntimeApproval: async (id, input) => {
      calls.push(['resolve', { id, input }]);
      status = input.status;
      return { record: { approvalId: id, status } };
    },
    onVerified: (input) => calls.push(['verified', input]),
    ...overrides,
  });
  return { executor, calls, promptId, sessionId, approvalId };
}

test('live runtime approval executes exact prompt before resolving durable state', async () => {
  const { executor, calls, promptId, sessionId, approvalId } = harness();
  const result = await executor.execute({ sessionId, approvalId, decision: 'allow', source: 'desktop-web' });
  assert.equal(result.ok, true);
  assert.equal(calls[0][0], 'execute');
  assert.equal(calls[0][1].expectedPromptId, promptId);
  assert.equal(calls[0][1].optionScope, 'once');
  assert.equal(calls[1][0], 'resolve');
  assert.equal(calls[1][1].id, approvalId);
  assert.equal(calls[2][0], 'verified');
});

test('stale, forged, unavailable, and unverified approvals perform no durable resolution', async () => {
  for (const [name, overrides, approvalId] of [
    ['stale', { listPendingApprovals: () => [] }, 'shadow:session-1:' + 'a'.repeat(32)],
    ['unbound row', { listPendingApprovals: () => [{ approvalId: 'shadow:session-1:' + 'a'.repeat(32), status: 'pending' }] }, 'shadow:session-1:' + 'a'.repeat(32)],
    ['statusless row', { listPendingApprovals: () => [{ approvalId: 'shadow:session-1:' + 'a'.repeat(32), ctmSessionId: 'session-1' }] }, 'shadow:session-1:' + 'a'.repeat(32)],
    ['forged', {}, 'shadow:another-session:' + 'a'.repeat(32)],
    ['provider unavailable', { resolveProvider: () => ({ ok: false, reasonCode: 'session_provider_unknown' }) }, 'shadow:session-1:' + 'a'.repeat(32)],
    ['unverified', { executeProviderInteraction: async () => ({ verified: false, status: 'still-waiting' }) }, 'shadow:session-1:' + 'a'.repeat(32)],
  ]) {
    const { executor, calls } = harness(overrides);
    const result = await executor.execute({ sessionId: 'session-1', approvalId, decision: 'allow' });
    assert.equal(result.ok, false, name);
    assert.equal(calls.some(([kind]) => kind === 'resolve'), false, name);
  }
});

test('recovered approval revalidation failure stops before snapshot or provider write', async () => {
  const calls = [];
  const { executor, approvalId, sessionId } = harness({
    authorizePendingInteraction: async (input) => {
      calls.push(['authorize', input]);
      return { ok: false, reasonCode: 'stale_output_generation' };
    },
    getSnapshot: async () => {
      calls.push(['snapshot']);
      return 'must not be read';
    },
    executeProviderInteraction: async () => {
      calls.push(['execute']);
      return { verified: true };
    },
    resolveRuntimeApproval: async () => {
      calls.push(['resolve']);
      return { record: {} };
    },
  });

  const result = await executor.execute({ sessionId, approvalId, decision: 'allow' });

  assert.deepEqual(result, { ok: false, state: 'unverified', error: 'stale_output_generation' });
  assert.deepEqual(calls.map(([kind]) => kind), ['authorize']);
});

test('hook approval resolves the exact parked request before its runtime row', async () => {
  const calls = [];
  const executor = createRuntimeApprovalExecutor({
    getSession: () => ({ id: 'session-1' }),
    isLiveSession: () => true,
    listPendingApprovals: () => [{ approvalId: 'hook:request-1', status: 'pending' }],
    isHookPending: () => true,
    resolveHook: (...args) => { calls.push(['hook', args]); return true; },
    resolveRuntimeApproval: async (...args) => { calls.push(['resolve', args]); return { record: {} }; },
  });
  const result = await executor.execute({
    sessionId: 'session-1', approvalId: 'hook:request-1', decision: 'deny', source: 'desktop-web',
  });
  assert.equal(result.ok, true);
  assert.equal(result.durable, true);
  assert.deepEqual(calls.map(([kind]) => kind), ['hook', 'resolve']);
  assert.equal(calls[0][1][1], 'deny');
});

test('hook authority remains usable when runtime projection persistence is unavailable', async () => {
  const calls = [];
  const executor = createRuntimeApprovalExecutor({
    getSession: () => ({ id: 'session-1' }),
    isLiveSession: () => true,
    listPendingApprovals: () => [],
    isHookPending: () => true,
    resolveHook: () => { calls.push('hook'); return true; },
    resolveRuntimeApproval: async () => null,
  });
  const result = await executor.execute({
    sessionId: 'session-1', approvalId: 'hook:request-1', decision: 'allow', source: 'desktop-web',
  });
  assert.deepEqual(result, { ok: true, state: 'resolved', decision: 'allow', viaHook: true, durable: false });
  assert.deepEqual(calls, ['hook']);
});

test('unknown decision values fail closed', async () => {
  const { executor, calls, approvalId } = harness();
  const result = await executor.execute({ sessionId: 'session-1', approvalId, decision: 'surprise' });
  assert.deepEqual(result, { ok: false, state: 'invalid', error: 'invalid_approval_decision' });
  assert.deepEqual(calls, []);
});

test('concurrent duplicate decisions execute the provider exactly once', async () => {
  let release;
  let status = 'pending';
  let executions = 0;
  const executor = createRuntimeApprovalExecutor({
    getSession: () => ({ id: 'session-1' }),
    isLiveSession: () => true,
    listPendingApprovals: () => status === 'pending'
      ? [{ approvalId: 'shadow:session-1:' + 'a'.repeat(32), ctmSessionId: 'session-1', status }]
      : [],
    getApproval: () => ({
      approvalId: 'shadow:session-1:' + 'a'.repeat(32), ctmSessionId: 'session-1', status,
    }),
    isHookPending: () => false,
    resolveProvider: () => ({ ok: true, providerId: 'codex' }),
    getSnapshot: async () => 'provider viewport',
    executeProviderInteraction: async () => {
      executions += 1;
      await new Promise(resolve => { release = resolve; });
      return { verified: true, status: 'resolved' };
    },
    resolveRuntimeApproval: async (_id, input) => {
      status = input.status;
      return { record: { status } };
    },
  });
  const input = { sessionId: 'session-1', approvalId: 'shadow:session-1:' + 'a'.repeat(32), decision: 'allow' };
  const first = executor.execute(input);
  const second = executor.execute(input);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(executions, 1);
  release();
  const [one, two] = await Promise.all([first, second]);
  assert.equal(one.ok, true);
  assert.deepEqual(two, { ok: true, state: 'already_resolved', decision: 'allow' });
  assert.equal(executions, 1);
});

test('unsupported occurrence ids are pending but explicitly non-actionable', async () => {
  const occurrenceId = 'shadow:1788040908153:42:' + 'a'.repeat(32);
  const { executor } = harness({
    listPendingApprovals: () => [{
      approvalId: occurrenceId, ctmSessionId: 'session-1', status: 'pending',
    }],
    getApproval: () => ({
      approvalId: occurrenceId, ctmSessionId: 'session-1', status: 'pending',
    }),
  });
  const result = await executor.execute({
    sessionId: 'session-1', approvalId: occurrenceId, decision: 'allow',
  });
  assert.deepEqual(result, {
    ok: false, state: 'unverified', error: 'approval_id_not_actionable',
  });
});

test('non-pending durable rows classify expired, unknown, and decision conflicts', async () => {
  const approvalId = 'shadow:session-1:' + 'a'.repeat(32);
  for (const [status, decision, expected] of [
    ['expired', 'allow', { ok: false, state: 'expired', error: 'approval_gone' }],
    ['approved', 'allow', { ok: true, state: 'already_resolved', decision: 'allow' }],
    ['approved', 'deny', {
      ok: false, state: 'already_resolved', decision: 'allow', error: 'approval_decision_conflict',
    }],
  ]) {
    const { executor } = harness({
      listPendingApprovals: () => [],
      getApproval: () => ({ approvalId, ctmSessionId: 'session-1', status }),
    });
    assert.deepEqual(await executor.execute({ sessionId: 'session-1', approvalId, decision }), expected);
  }

  const { executor } = harness({ listPendingApprovals: () => [], getApproval: () => null });
  assert.deepEqual(await executor.execute({ sessionId: 'session-1', approvalId, decision: 'allow' }), {
    ok: false, state: 'unknown', error: 'approval_unknown',
  });
});
