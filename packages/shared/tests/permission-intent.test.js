'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createPermissionIntent,
  comparePermissionIntentExpected,
  normalizePermissionReply,
} = require('../permission-intent');

function intentInput(overrides = {}) {
  return {
    requestId: 'perm_11111111-1111-4111-8111-111111111111',
    permissionContextId: 'context-1',
    ctmSessionId: 'ctm-session-1',
    memdaSessionId: 'memda-session-1',
    turnId: 'turn-1',
    toolCallId: 'tool-call-1',
    tool: 'run_shell',
    actionHash: `sha256:${'a'.repeat(64)}`,
    planHash: `sha256:${'b'.repeat(64)}`,
    decisionId: 'apd_22222222-2222-4222-8222-222222222222',
    approvalOptions: ['allow_once', 'deny'],
    createdAtMs: 1_000,
    expiresAtMs: null,
    revision: 1,
    ...overrides,
  };
}

test('PermissionIntentV2 has a stable hash over every immutable identity field', () => {
  const first = createPermissionIntent(intentInput());
  const second = createPermissionIntent(intentInput());
  assert.equal(first.intentHash, second.intentHash);
  assert.match(first.intentHash, /^sha256:[a-f0-9]{64}$/);
  assert.notEqual(createPermissionIntent(intentInput({ turnId: 'turn-2' })).intentHash, first.intentHash);
  assert.notEqual(createPermissionIntent(intentInput({ revision: 2 })).intentHash, first.intentHash);
});

test('PermissionIntentV2 compares all reply preconditions and reports a stable field', () => {
  const intent = createPermissionIntent(intentInput());
  const expected = {
    intentHash: intent.intentHash,
    revision: intent.revision,
    permissionContextId: intent.permissionContextId,
    ctmSessionId: intent.ctmSessionId,
    memdaSessionId: intent.memdaSessionId,
    turnId: intent.turnId,
    toolCallId: intent.toolCallId,
    actionHash: intent.actionHash,
    planHash: intent.planHash,
  };
  assert.deepEqual(comparePermissionIntentExpected(intent, expected), { matches: true, field: '' });
  assert.deepEqual(comparePermissionIntentExpected(intent, { ...expected, toolCallId: 'stale' }), {
    matches: false,
    field: 'toolCallId',
  });
});

test('permission reply normalization binds one idempotency key to one decision', () => {
  const intent = createPermissionIntent(intentInput());
  const reply = normalizePermissionReply({
    schemaVersion: 2,
    resolutionId: 'res_33333333-3333-4333-8333-333333333333',
    expected: intent,
    decision: 'allow',
    mode: 'once',
    message: '',
    sandboxAction: '',
  });
  assert.equal(reply.expected.intentHash, intent.intentHash);
  assert.equal(reply.decision, 'allow');
  assert.throws(() => normalizePermissionReply({ ...reply, mode: 'always_root' }), /invalid permission reply/i);
});
