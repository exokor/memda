'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createApprovalAttentionRuntime } = require('../lib/approval-attention-runtime');

function createHarness(overrides = {}) {
  const session = { id: 'session-1' };
  const sessions = new Map([[session.id, session]]);
  const attention = [];
  const sessionFrames = [];
  const diagnostics = [];
  const persisted = [];
  const closed = [];
  const lifecycle = [];
  const runtime = createApprovalAttentionRuntime({
    getSession: id => sessions.get(id),
    sequenceBase: () => 9_000,
    providerPromptActionEnabled: true,
    markServerSessionTurnClosed: (...args) => closed.push(args),
    recordSessionDiagnostic: (...args) => diagnostics.push(args),
    broadcastAttention: frame => attention.push(frame),
    recordRuntimeApprovalRequested: input => {
      persisted.push(input);
      return { record: { approvalId: input.approvalId } };
    },
    markTerminalLifecycleChanged: (...args) => lifecycle.push(args),
    broadcastToSession: (...args) => sessionFrames.push(args),
    now: () => 12_345,
    ...overrides,
  });
  return { runtime, session, attention, sessionFrames, diagnostics, persisted, closed, lifecycle };
}

test('publish and exact-request clear own one monotonic client projection', () => {
  const { runtime, attention } = createHarness();
  const first = runtime.publish('session-1', {
    kind: 'recovered', state: 'verified', actionSurface: 'recovery',
    requestId: 'approval-1', actionable: true,
  }, 'verified');
  assert.equal(first.seq, 9_001);
  assert.equal(first.state.actionable, true);
  assert.equal(attention.length, 1);

  const repeated = runtime.publish('session-1', first.state, 'duplicate');
  assert.equal(repeated.seq, first.seq);
  assert.equal(attention.length, 1, 'semantic duplicates never churn sequence or broadcast');
  assert.deepEqual(runtime.clearForRequest('session-1', 'wrong-id'), repeated);

  const cleared = runtime.clearForRequest('session-1', 'approval-1', 'resolved');
  assert.deepEqual(cleared, { seq: 9_002, state: null });
  assert.equal(attention.at(-1).reason, 'resolved');
});

// clearDeliveryBlocked clears a live delivery_blocked frame
// unconditionally (no requestId needed — the caller already knows the prompt
// is gone), and is a no-op for every other kind (never steals a pending_review
// / recovered chip's clear).
test('clearDeliveryBlocked clears only a live delivery_blocked frame', () => {
  const { runtime, attention } = createHarness();
  const published = runtime.publish('session-1', {
    kind: 'delivery_blocked', state: 'waiting', actionSurface: 'pending',
    reasonCode: 'host_contract_mismatch', requestId: 'approval-db-1',
    actionable: true, actions: ['approve_now', 'retry', 'pause_auto'],
  }, 'delivery-blocked:host_contract_mismatch');
  assert.equal(published.state.kind, 'delivery_blocked');
  assert.equal(attention.length, 1);

  const cleared = runtime.clearDeliveryBlocked('session-1', 'prompt-gone');
  assert.equal(cleared.state, null);
  assert.equal(attention.length, 2);
  assert.equal(attention.at(-1).reason, 'prompt-gone');

  // A second clear is idempotent — no further broadcast.
  const clearedAgain = runtime.clearDeliveryBlocked('session-1', 'prompt-gone');
  assert.deepEqual(clearedAgain, cleared);
  assert.equal(attention.length, 2);
});

test('clearDeliveryBlocked never clears a pending_review or recovered chip', () => {
  const { runtime, attention } = createHarness();
  runtime.publish('session-1', {
    kind: 'pending_review', state: 'waiting', actionSurface: 'pending',
    requestId: 'approval-pr-1', actionable: false,
  }, 'escalated');
  assert.equal(attention.length, 1);

  const result = runtime.clearDeliveryBlocked('session-1', 'unrelated');
  assert.equal(result.state.kind, 'pending_review');
  assert.equal(attention.length, 1, 'no clearing broadcast for a non-delivery_blocked kind');
});

test('verified recovered prompts become actionable only after exact durable persistence', async () => {
  let resolvePersistence;
  const persistence = new Promise(resolve => { resolvePersistence = resolve; });
  const harness = createHarness({ recordRuntimeApprovalRequested: input => {
    harness.persisted.push(input);
    return persistence;
  } });
  const projection = {
    schemaVersion: 1,
    state: 'VERIFIED_PENDING',
    providerId: 'codex',
    promptKind: 'approval.shell',
    promptId: 'prompt-1',
    interactionId: 'interaction-1',
    evidenceSource: 'live_pty',
    resumeGeneration: 2,
    processGeneration: 3,
    activationEpoch: 4,
    outputGeneration: 5,
    recoveredFrameSeq: 6,
    expiresAtMs: 20_000,
  };

  harness.runtime.recordRecoveredPromptProjection(harness.session, projection);
  assert.equal(harness.session._waitingForInputAt, 12_345);
  assert.equal(harness.attention.at(-1).state.state, 'revalidating');
  assert.equal(harness.attention.at(-1).state.actionable, false);
  assert.equal(harness.persisted[0].approvalId, 'shadow:session-1:prompt-1');
  assert.equal(harness.persisted[0].metadata.liveConfirmed, true);
  assert.equal(harness.closed.length, 1);
  assert.equal(harness.diagnostics.length, 1);
  assert.equal(harness.lifecycle.length, 1);
  assert.deepEqual(harness.sessionFrames.map(row => row[2].type), [
    'recovered-prompt-rescue', 'waiting-for-input',
  ]);

  resolvePersistence({ record: { approvalId: 'shadow:session-1:prompt-1' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(harness.attention.at(-1).state.state, 'verified');
  assert.equal(harness.attention.at(-1).state.actionable, true);
  assert.equal(harness.attention.at(-1).state.reasonCode, '');
});

test('disabled provider actions preserve recovery visibility but fail closed', () => {
  const harness = createHarness({ providerPromptActionEnabled: false });
  harness.runtime.recordRecoveredPromptProjection(harness.session, {
    state: 'VERIFIED_PENDING', providerId: 'codex', promptId: 'prompt-1',
    interactionId: 'interaction-1', evidenceSource: 'live_pty',
  });
  const rescue = harness.sessionFrames.find(row => row[2].type === 'recovered-prompt-rescue')[2].rescue;
  assert.equal(rescue.state, 'LOCKED_UNVERIFIED');
  assert.equal(rescue.reasonCode, 'provider_prompt_action_disabled');
  assert.equal(rescue.interactionId, null);
  assert.equal(harness.attention[0].state.actionable, false);
});
