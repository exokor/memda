'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  createActionEnvelope,
  createDecisionPlan,
  validateDecisionBinding,
} = require('@memda/shared/permission-kernel');

test('Memda file and MCP inputs participate in the action binding', () => {
  const edit = createActionEnvelope({
    provider: 'memda',
    tool: 'edit_file',
    cwd: '/workspace/project',
    projectRoot: '/workspace/project',
    files: [{ path: '/workspace/project/src/a.js', access: 'write' }],
    input: { path: '/workspace/project/src/a.js', old: 'a', replacement: 'b' },
  });
  const plan = createDecisionPlan({ envelope: edit, decision: 'allow' });
  const changed = createActionEnvelope({
    provider: 'memda',
    tool: 'edit_file',
    cwd: '/workspace/project',
    projectRoot: '/workspace/project',
    files: [{ path: '/workspace/project/src/b.js', access: 'write' }],
    input: { path: '/workspace/project/src/b.js', old: 'a', replacement: 'b' },
  });

  assert.equal(validateDecisionBinding(plan, changed).valid, false);

  const mcpA = createActionEnvelope({
    provider: 'memda',
    tool: 'mcp_call',
    mcp: { server: 'github', tool: 'create_issue' },
    input: { arguments: { title: 'A' } },
  });
  const mcpB = createActionEnvelope({
    provider: 'memda',
    tool: 'mcp_call',
    mcp: { server: 'github', tool: 'create_issue' },
    input: { arguments: { title: 'B' } },
  });
  assert.notEqual(mcpA.actionHash, mcpB.actionHash);
});

test('Memda cwd and network targets participate in the action binding', () => {
  const first = createActionEnvelope({
    provider: 'memda',
    tool: 'browser_screenshot',
    cwd: '/workspace/project-a',
    projectRoot: '/workspace/project-a',
    networkTargets: ['https://example.com/a'],
    input: { url: 'https://example.com/a' },
  });
  const changedCwd = createActionEnvelope({
    provider: 'memda',
    tool: 'browser_screenshot',
    cwd: '/workspace/project-b',
    projectRoot: '/workspace/project-b',
    networkTargets: ['https://example.com/a'],
    input: { url: 'https://example.com/a' },
  });
  const changedTarget = createActionEnvelope({
    provider: 'memda',
    tool: 'browser_screenshot',
    cwd: '/workspace/project-a',
    projectRoot: '/workspace/project-a',
    networkTargets: ['https://example.com/b'],
    input: { url: 'https://example.com/b' },
  });

  assert.notEqual(first.actionHash, changedCwd.actionHash);
  assert.notEqual(first.actionHash, changedTarget.actionHash);
});
