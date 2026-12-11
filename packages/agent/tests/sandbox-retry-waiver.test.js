'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { validateExecutionGrant } = require('../coding/execution-grant');
const { ToolExecutionController } = require('../coding/tool-execution-controller');

test('sandbox retry approval survives worker serialization and widens execution', async () => {
  let calls = 0;
  const cwd = '/tmp/grant-retry';
  const controller = new ToolExecutionController({
    cwd, projectRoot: cwd, sessionId: 'retry-portable',
    permissionService: {
      async authorize(request) {
        return request.tool === 'sandbox_retry'
          ? { decision: 'allow', source: 'user', sandboxAction: 'retry_unsandboxed', permissionContextId: 'retry-1' }
          : { decision: 'allow', source: 'test', permissionContextId: 'initial-1' };
      },
    },
    toolRegistry: {
      async execute(name, input, context) {
        calls += 1;
        if (calls === 1) return {
          error: 'sandbox blocked',
          sandbox_denial: {
            backend: 'seatbelt', blocked_path: '/outside/cache/file', writable_roots: [cwd],
            approval_options: [{ action: 'retry_unsandboxed', label: 'Retry unsandboxed' }],
          },
        };
        const clonedGrant = JSON.parse(JSON.stringify(context.executionGrant));
        const allowed = validateExecutionGrant(clonedGrant, { tool: name, input, cwd, projectRoot: cwd });
        return allowed ? { stdout: 'executed' } : { error: 'Not in allowlist: custom-tool' };
      },
    },
  });

  const result = await controller.execute({
    id: 'retry-call', name: 'run_shell', input: { command: 'custom-tool --write' },
  }, { confineWrites: true });

  assert.equal(calls, 2);
  assert.equal(result.ok, true, result.result?.error);
  assert.equal(result.result.stdout, 'executed');
});
