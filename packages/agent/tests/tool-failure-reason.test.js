'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ToolExecutionController } = require('../coding/tool-execution-controller');

test('tool_failed lifecycle payload mirrors the actual execution error in reason', async () => {
  const events = [];
  const controller = new ToolExecutionController({
    cwd: process.cwd(), projectRoot: process.cwd(), sessionId: 'reason-test',
    toolRegistry: { execute: async () => ({ error: 'fixture failed' }) },
    permissionService: { authorize: async () => ({ decision: 'allow' }) },
    lifecycleHooks: { emit: async (type, payload) => events.push({ type, payload }) },
  });
  await controller.execute({ id: 'tc-1', name: 'fixture_tool', input: {} });
  const failed = events.find((event) => event.type === 'tool_failed');
  assert.ok(failed);
  assert.equal(failed.payload.error, 'fixture failed');
  assert.equal(failed.payload.reason, 'fixture failed');
});

test('structured shell denial survives the durable tool_failed event', async () => {
  const events = [];
  const controller = new ToolExecutionController({
    cwd: '/tmp', projectRoot: '/tmp', sessionId: 'deny-test',
    toolRegistry: { execute: async () => ({
      error: 'Not in allowlist: gws', code: 'MEMDA_SHELL_UNLISTED_DENIED',
      askReason: 'gws is not in the built-in allowlist', command_head: 'gws',
      approval_options: [{ action: 'allow_once', label: 'Allow once' }], needs_attention: true,
    }) },
    permissionService: { authorize: async () => ({ decision: 'allow' }) },
    lifecycleHooks: { emit: async (type, payload) => events.push({ type, payload }) },
  });
  await controller.execute({ id: 'tc-deny', name: 'run_shell', input: { command: 'gws sheets' } });
  const failed = events.find((event) => event.type === 'tool_failed');
  assert.equal(failed.payload.code, 'MEMDA_SHELL_UNLISTED_DENIED');
  assert.equal(failed.payload.command_head, 'gws');
  assert.equal(failed.payload.needs_attention, true);
  assert.equal(failed.payload.approval_options[0].action, 'allow_once');
});
