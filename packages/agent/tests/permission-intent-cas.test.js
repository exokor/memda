'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { PermissionService, clearPendingPermissions } = require('../coding/permission-service');

function askV2(service, onPermissionAsked) {
  return service.ask({
    sessionId: 'memda-session',
    permission: 'bash',
    pattern: 'rm *',
    tool: 'run_shell',
    permissionContextId: 'context-1',
    timeoutMs: -1,
    onPermissionAsked,
    metadata: {
      permissionSchemaVersion: 2,
      ctmSessionId: 'ctm-session',
      turnId: 'turn-1',
      toolCallId: 'tool-call-1',
      actionHash: `sha256:${'a'.repeat(64)}`,
      planHash: `sha256:${'b'.repeat(64)}`,
      decisionId: 'apd_11111111-1111-4111-8111-111111111111',
      approvalOptions: ['allow_once', 'deny'],
      command: 'rm scratch.txt',
      projectRoot: '/tmp/project',
    },
  });
}

function replyFor(entry, overrides = {}) {
  return {
    requestId: entry.id,
    schemaVersion: 2,
    resolutionId: 'res_22222222-2222-4222-8222-222222222222',
    expected: entry.intent,
    decision: 'allow',
    mode: 'once',
    returnOutcome: true,
    ...overrides,
  };
}

test.afterEach(() => clearPendingPermissions());

test('PermissionService rejects wrong immutable intent before side effects', async () => {
  let entry;
  let persistCalls = 0;
  const service = new PermissionService({
    rulesStore: {
      persistAlwaysRule() { persistCalls += 1; return {}; },
      findAlways() { return null; },
    },
  });
  const pending = askV2(service, (value) => { entry = value; });
  await new Promise((resolve) => setImmediate(resolve));
  const outcome = service.reply(replyFor(entry, {
    expected: { ...entry.intent, toolCallId: 'stale-call' },
    mode: 'always_project',
  }));
  assert.deepEqual(outcome, { ok: false, code: 'permission_intent_mismatch', field: 'toolCallId' });
  assert.equal(persistCalls, 0);
  assert.equal(service.pending.has(entry.id), true);
  service.clear();
  await pending;
});

test('PermissionService makes exact retries idempotent and conflicting replies lose', async () => {
  let entry;
  const service = new PermissionService();
  const pending = askV2(service, (value) => { entry = value; });
  await new Promise((resolve) => setImmediate(resolve));
  const first = service.reply(replyFor(entry));
  assert.equal(first.code, 'permission_resolved');
  assert.equal((await pending).decision, 'allow');

  const duplicate = service.reply(replyFor(entry));
  assert.equal(duplicate.code, 'permission_duplicate');
  assert.equal(duplicate.duplicate, true);

  const conflict = service.reply(replyFor(entry, {
    resolutionId: 'res_33333333-3333-4333-8333-333333333333',
    decision: 'deny',
  }));
  assert.deepEqual(conflict, { ok: false, code: 'permission_already_resolved' });
});
