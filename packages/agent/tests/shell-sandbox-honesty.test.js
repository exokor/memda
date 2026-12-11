'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const shellSandbox = require('../coding/shell-sandbox');
const { PermissionService, clearPendingPermissions } = require('../coding/permission-service');
const { runShell } = require('../tools/local-tools');

test.afterEach(() => {
  clearPendingPermissions();
  shellSandbox.clearBackendProbeCache?.();
  delete process.env.MEMDA_SANDBOX_HONESTY;
});

test('failed backend probes retry on the next request and successful probes are cached', () => {
  let calls = 0;
  const probeBackend = () => {
    calls += 1;
    return calls > 1;
  };
  assert.equal(shellSandbox.backendExecutable('seatbelt', { now: () => 10, probeBackend }), false);
  assert.equal(shellSandbox.backendExecutable('seatbelt', { now: () => 11, probeBackend }), true);
  assert.equal(shellSandbox.backendExecutable('seatbelt', { now: () => 12, probeBackend }), true);
  assert.equal(calls, 2, 'failure retries immediately; success is cached');
});

test('headless sandbox allow declares containment as an execution precondition', async () => {
  const originalAvailable = shellSandbox.sandboxAvailable;
  shellSandbox.sandboxAvailable = () => true;
  try {
    const service = new PermissionService({
      timeoutMs: 0,
      evaluatePermission: async () => ({
        decision: 'ask', source: 'rules', class: 'unlisted_ask', reason: 'unknown command',
      }),
    });
    const result = await service.authorize({
      sessionId: 'sandbox-honesty',
      tool: 'run_shell',
      input: { command: 'custom-safe-command' },
      cwd: '/tmp',
      projectRoot: '/tmp',
      headless: true,
    });
    assert.equal(result.decision, 'allow');
    assert.equal(result.source, 'sandbox');
    assert.equal(result.requireContainment, true);
  } finally {
    shellSandbox.sandboxAvailable = originalAvailable;
  }
});

test('sandbox-honesty flag off restores the legacy uncontained decision', async () => {
  process.env.MEMDA_SANDBOX_HONESTY = '0';
  const originalAvailable = shellSandbox.sandboxAvailable;
  shellSandbox.sandboxAvailable = () => true;
  try {
    const service = new PermissionService({
      timeoutMs: 0,
      evaluatePermission: async () => ({ decision: 'ask', source: 'rules', class: 'unlisted_ask', reason: 'unknown command' }),
    });
    const result = await service.authorize({
      sessionId: 'sandbox-legacy', tool: 'run_shell', input: { command: 'custom-safe-command' },
      cwd: '/tmp', projectRoot: '/tmp', headless: true,
    });
    assert.equal(result.source, 'sandbox');
    assert.equal(result.requireContainment, false);
  } finally {
    shellSandbox.sandboxAvailable = originalAvailable;
  }
});

test('runner never executes bare when required containment becomes unavailable', async () => {
  const originalAvailable = shellSandbox.sandboxAvailable;
  shellSandbox.sandboxAvailable = () => false;
  let executions = 0;
  try {
    await assert.rejects(
      runShell({
        command: 'echo should-not-run',
        cwd: '/tmp',
        requireContainment: true,
        runtime: {
          execWithForceKill: async () => {
            executions += 1;
            return { stdout: 'unsafe' };
          },
        },
      }),
      (error) => error.code === 'MEMDA_SHELL_CONTAINMENT_UNAVAILABLE'
        && error.class === 'unlisted_ask'
        && Array.isArray(error.approval_options),
    );
    assert.equal(executions, 0);
  } finally {
    shellSandbox.sandboxAvailable = originalAvailable;
  }
});
