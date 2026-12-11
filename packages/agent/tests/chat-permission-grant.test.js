'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { StreamProcessor } = require('../coding/stream-processor');
const { PermissionService, clearPendingPermissions, WAIT_FOR_REPLY } = require('../coding/permission-service');
const { validateExecutionGrant } = require('../coding/execution-grant');
const { expectedPermissionIntent } = require('@memda/shared/permission-intent');
const { waitFor } = require('../../../tools/wait-for');
// CLAUDE.md test-hygiene rule: never set process.env at module top level -- set
// in before(), restore in after(). MEMDA_UNLISTED_SANDBOX_FIRST is read lazily
// inside coding/permission-service.js's evaluation path (not at require time
// above), so deferring the write past the requires above changes nothing.
let originalSandboxFirst;
test.before(() => {
  originalSandboxFirst = process.env.MEMDA_UNLISTED_SANDBOX_FIRST;
  process.env.MEMDA_UNLISTED_SANDBOX_FIRST = '0';
});

function allowOnce(service, request) {
  if (request.schemaVersion !== 2) return service.reply({ requestId: request.id, reply: 'allow_once' });
  return service.reply({
    requestId: request.id,
    schemaVersion: 2,
    resolutionId: `resolution-${request.id}`,
    expected: expectedPermissionIntent(request.intent),
    decision: 'allow',
    mode: 'once',
  });
}

test.afterEach(() => {
  clearPendingPermissions();
  delete process.env.MEMDA_APPROVAL_GRANT_ALL_LANES;
});

test.after(() => {
  if (originalSandboxFirst === undefined) delete process.env.MEMDA_UNLISTED_SANDBOX_FIRST;
  else process.env.MEMDA_UNLISTED_SANDBOX_FIRST = originalSandboxFirst;
});

test('chat-lane approval mints and forwards an exact-input execution grant', async () => {
  const command = 'custom-safe-command --version';
  const permissionService = new PermissionService({
    timeoutMs: WAIT_FOR_REPLY,
    evaluatePermission: async () => ({
      decision: 'ask',
      source: 'rules',
      class: 'unlisted_ask',
      reason: 'approval required',
      matchedRule: { permission: 'bash', pattern: 'custom-safe-command *', action: 'ask' },
    }),
  });
  let executionContext;
  const processor = new StreamProcessor({
    provider: {
      type: 'fake',
      async *chatStream() {
        yield { type: 'tool_call', data: { id: 'grant-call', name: 'run_shell', input: { command } } };
        yield { type: 'finish', data: { stopReason: 'tool_use' } };
      },
    },
    permissionService,
    toolExecutor: async (_call, context) => {
      executionContext = context;
      return { stdout: 'ok' };
    },
  });

  const turn = processor.runTurn({
    sessionId: 'chat-grant', cwd: '/tmp/chat-grant', messages: [],
    tools: [{ name: 'run_shell', input_schema: { type: 'object' } }],
  });
  const pending = await waitFor(
    () => permissionService.list({ sessionId: 'chat-grant' })[0],
    { intervalMs: 5, label: 'chat-grant permission to park' },
  ).catch(() => undefined); /* expected: assert.ok below reports the park failure */
  assert.ok(pending, 'chat tool should park');
  const resolution = allowOnce(permissionService, pending);
  assert.equal(resolution?.ok ?? resolution, true);
  await turn;

  assert.ok(executionContext?.executionGrant, 'approved chat execution must carry a grant');
  assert.equal(validateExecutionGrant(executionContext.executionGrant, {
    tool: 'run_shell',
    input: { command },
    cwd: '/tmp/chat-grant',
    projectRoot: '/tmp/chat-grant',
  }), true);
});

test('grant-all-lanes flag off restores the legacy grantless chat dispatch', async () => {
  process.env.MEMDA_APPROVAL_GRANT_ALL_LANES = '0';
  const permissionService = new PermissionService({
    timeoutMs: WAIT_FOR_REPLY,
    evaluatePermission: async () => ({
      decision: 'ask',
      source: 'rules',
      class: 'unlisted_ask',
      reason: 'approval required',
      matchedRule: { permission: 'bash', pattern: 'custom-safe-command *', action: 'ask' },
    }),
  });
  let executionContext;
  const processor = new StreamProcessor({
    provider: {
      type: 'fake',
      async *chatStream() {
        yield { type: 'tool_call', data: { id: 'legacy-call', name: 'run_shell', input: { command: 'custom-safe-command' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use' } };
      },
    },
    permissionService,
    toolExecutor: async (_call, context) => { executionContext = context; return { stdout: 'ok' }; },
  });
  const turn = processor.runTurn({
    sessionId: 'chat-legacy', cwd: '/tmp/chat-legacy', messages: [],
    tools: [{ name: 'run_shell', input_schema: { type: 'object' } }],
  });
  const pending = await waitFor(
    () => permissionService.list({ sessionId: 'chat-legacy' })[0],
    { intervalMs: 5, label: 'chat-legacy permission to park' },
  );
  const resolution = allowOnce(permissionService, pending);
  assert.equal(resolution?.ok ?? resolution, true);
  await turn;
  assert.equal(executionContext.executionGrant, null);
});
