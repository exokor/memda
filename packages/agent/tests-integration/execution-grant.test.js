'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  issueExecutionGrant,
  validateExecutionGrant,
  consumeExecutionGrant,
  getExecutionGrantStats,
  resetExecutionGrantStats,
} = require('../coding/execution-grant');
const { clearPendingPermissions } = require('../coding/permission-service');
const { ToolRegistry } = require('../coding/tool-registry');
const { ToolExecutionController } = require('../coding/tool-execution-controller');
const localTools = require('../tools/local-tools');

test('rollback-only portable-grant flag warns loudly at process startup', () => {
  const modulePath = require.resolve('../coding/execution-grant');
  const child = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(modulePath)}).ensureExecutionGrantSecret()`], {
    encoding: 'utf8',
    env: { ...process.env, MEMDA_EXEC_GRANT_PORTABLE: '0', MEMDA_EXEC_GRANT_SECRET: '' },
  });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stderr, /rollback-only.*invalidate approvals/i);
});

test('execution grants are signed, portable, and bound to the exact tool input and workspace', () => {
  const scope = {
    tool: 'run_shell',
    input: { command: 'custom-command --flag', cwd: '/tmp/workspace' },
    cwd: '/tmp/workspace',
    projectRoot: '/tmp/workspace',
  };
  const grant = issueExecutionGrant(scope, { permissionContextId: 'perm-1' });

  assert.equal(validateExecutionGrant(grant, scope), true);
  assert.equal(validateExecutionGrant(grant, {
    ...scope,
    input: { ...scope.input, command: 'custom-command --different' },
  }), false);
  assert.equal(validateExecutionGrant(grant, { ...scope, projectRoot: '/tmp/other' }), false);
  assert.equal(validateExecutionGrant({ ...grant }, scope), true);
  assert.equal(validateExecutionGrant({ ...grant, sig: `${grant.sig[0] === '0' ? '1' : '0'}${grant.sig.slice(1)}` }, scope), false);
});

test('execution grants bind decision and plan identity and can be consumed only once', () => {
  resetExecutionGrantStats();
  const scope = {
    tool: 'run_shell',
    input: { command: 'custom-command --flag', cwd: '/tmp/workspace' },
    cwd: '/tmp/workspace',
    projectRoot: '/tmp/workspace',
  };
  const metadata = { decisionId: 'apd-1', planHash: 'plan-1', permissionContextId: 'perm-1' };
  const grant = issueExecutionGrant(scope, metadata);
  assert.equal(grant.decisionId, 'apd-1');
  assert.equal(grant.planHash, 'plan-1');
  assert.deepEqual(consumeExecutionGrant(grant, scope, metadata), { valid: true, reason: '' });
  assert.deepEqual(consumeExecutionGrant(grant, scope, metadata), { valid: false, reason: 'grant_consumed' });

  const other = issueExecutionGrant(scope, metadata);
  assert.equal(consumeExecutionGrant(other, scope, { ...metadata, planHash: 'changed' }).reason, 'grant_mismatch');
  assert.deepEqual(getExecutionGrantStats(), {
    issued: 2,
    consumed: 1,
    rejected: 2,
    replayRejected: 1,
    runnerDivergence: 1,
  });
});

test('an approved unlisted executable grant crosses the controller-to-runner boundary exactly once', async () => {
  clearPendingPermissions();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'execution-grant-shell-'));
  const helper = path.join(tmp, 'unlisted-helper');
  fs.writeFileSync(helper, '#!/bin/sh\nprintf approved-command\n', { mode: 0o700 });
  const lifecycle = [];
  const permission = {
    decision: 'allow',
    source: 'test',
    permissionContextId: 'perm-controller-runner',
    decisionId: 'decision-controller-runner',
    planHash: 'plan-controller-runner',
  };
  const registry = {
    async execute(name, input, ctx) {
      const scope = { tool: name, input, cwd: tmp, projectRoot: tmp };
      assert.equal(validateExecutionGrant(ctx.executionGrant, scope), true);
      assert.deepEqual(consumeExecutionGrant(ctx.executionGrant, scope, permission), { valid: true, reason: '' });
      await ctx.onExecutionGrantEvent({
        type: 'grant_consumed',
        grantId: ctx.executionGrant.grantId,
        decisionId: ctx.executionGrant.decisionId,
        planHash: ctx.executionGrant.planHash,
      });
      await ctx.onExecutionGrantEvent({
        type: 'spawn_started',
        grantId: ctx.executionGrant.grantId,
        decisionId: ctx.executionGrant.decisionId,
        planHash: ctx.executionGrant.planHash,
      });
      await ctx.onExecutionGrantEvent({
        type: 'terminal_result',
        grantId: ctx.executionGrant.grantId,
        decisionId: ctx.executionGrant.decisionId,
        planHash: ctx.executionGrant.planHash,
      });
      return { stdout: 'approved-command' };
    },
  };
  const controller = new ToolExecutionController({
    cwd: tmp,
    projectRoot: tmp,
    sessionId: 'grant-shell',
    toolRegistry: registry,
    permissionService: { authorize: async () => permission },
    lifecycleHooks: { emit: async (type, payload) => lifecycle.push({ type, ...payload }) },
  });

  try {
    const execution = controller.execute({
      id: 'grant-shell-call',
      name: 'run_shell',
      input: { command: helper },
    }, { confineWrites: false });
    const result = await execution;

    assert.equal(result.ok, true, result.result?.error);
    assert.equal(result.result.stdout, 'approved-command');
    const grantLifecycle = lifecycle.filter((event) => ['grant_issued', 'grant_consumed', 'spawn_started', 'terminal_result'].includes(event.type));
    assert.deepEqual(grantLifecycle.map((event) => event.type), [
      'grant_issued', 'grant_consumed', 'spawn_started', 'terminal_result',
    ]);
    assert.equal(new Set(grantLifecycle.map((event) => event.grantId)).size, 1);
    assert.equal(new Set(grantLifecycle.map((event) => event.decisionId)).size, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('an allow response cannot grant a destructive command', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'execution-grant-deny-'));
  const registry = new ToolRegistry({ localTools });
  const controller = new ToolExecutionController({
    cwd: tmp,
    projectRoot: tmp,
    sessionId: 'grant-deny',
    toolRegistry: registry,
    permissionService: {
      authorize: async () => ({ decision: 'allow', source: 'test-double', permissionContextId: 'bad-allow' }),
    },
  });

  try {
    const result = await controller.execute({
      id: 'grant-deny-call',
      name: 'run_shell',
      input: { command: 'sudo echo should-not-run' },
    });

    assert.equal(result.ok, false);
    assert.match(result.result.error, /sudo|destructive/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
