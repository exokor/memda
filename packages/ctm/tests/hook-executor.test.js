'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert');
const { runHook, buildHookEnv, DEFAULT_TIMEOUT_MS } = require('../lib/hook-executor');

describe('hook-executor.buildHookEnv', () => {
  test('emits CTM_* primary + CCMANAGER_* aliases', () => {
    const env = buildHookEnv({
      oldState: 'idle',
      newState: 'busy',
      sessionId: 'abc-123',
      providerId: 'claude-code',
      worktreePath: '/work/p',
      worktreeBranch: 'feature/foo',
      tabTitle: 'my tab',
    });
    assert.strictEqual(env.CTM_OLD_STATE, 'idle');
    assert.strictEqual(env.CTM_NEW_STATE, 'busy');
    assert.strictEqual(env.CTM_SESSION_ID, 'abc-123');
    assert.strictEqual(env.CTM_PROVIDER, 'claude-code');
    assert.strictEqual(env.CTM_WORKTREE_PATH, '/work/p');
    assert.strictEqual(env.CTM_WORKTREE_BRANCH, 'feature/foo');
    assert.strictEqual(env.CTM_TAB_TITLE, 'my tab');
    // aliases mirror primaries
    assert.strictEqual(env.CCMANAGER_OLD_STATE, 'idle');
    assert.strictEqual(env.CCMANAGER_NEW_STATE, 'busy');
    assert.strictEqual(env.CCMANAGER_SESSION_ID, 'abc-123');
    assert.strictEqual(env.CCMANAGER_WORKTREE_PATH, '/work/p');
    assert.strictEqual(env.CCMANAGER_WORKTREE_BRANCH, 'feature/foo');
  });

  test('missing fields become empty strings, never undefined', () => {
    const env = buildHookEnv({ newState: 'idle' });
    assert.strictEqual(env.CTM_OLD_STATE, '');
    assert.strictEqual(env.CTM_NEW_STATE, 'idle');
    assert.strictEqual(env.CTM_SESSION_ID, '');
    assert.strictEqual(env.CCMANAGER_OLD_STATE, '');
  });
});

describe('hook-executor.runHook', () => {
  test('ok command returns ok=true + stdout', async () => {
    const r = await runHook({ command: 'echo hello' });
    assert.strictEqual(r.ok, true);
    assert.match(r.stdout, /hello/);
    assert.strictEqual(r.exitCode, 0);
  });

  test('primary-only launchd env is not passed to the hook child', async () => {
    const prev = { m: process.env.CTM_MANAGED_BY_LAUNCHD, l: process.env.CTM_LAUNCHD_LABEL };
    process.env.CTM_MANAGED_BY_LAUNCHD = '1';
    process.env.CTM_LAUNCHD_LABEL = 'com.memda.server';
    try {
      const r = await runHook({ command: 'echo "M=[$CTM_MANAGED_BY_LAUNCHD] L=[$CTM_LAUNCHD_LABEL]"' });
      assert.match(r.stdout, /M=\[\] L=\[\]/);
    } finally {
      if (prev.m === undefined) delete process.env.CTM_MANAGED_BY_LAUNCHD; else process.env.CTM_MANAGED_BY_LAUNCHD = prev.m;
      if (prev.l === undefined) delete process.env.CTM_LAUNCHD_LABEL; else process.env.CTM_LAUNCHD_LABEL = prev.l;
    }
  });

  test('non-zero exit code surfaces ok=false + error', async () => {
    const r = await runHook({ command: 'exit 7' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.exitCode, 7);
    assert.match(r.error, /exit 7/);
  });

  test('env vars from caller appear in child', async () => {
    const r = await runHook({
      command: 'echo CTM=$CTM_NEW_STATE SESSION=$CTM_SESSION_ID',
      env: { CTM_NEW_STATE: 'busy', CTM_SESSION_ID: 'xyz' },
    });
    assert.strictEqual(r.ok, true);
    assert.match(r.stdout, /CTM=busy SESSION=xyz/);
  });

  test('timeout kills long-running command', async () => {
    const r = await runHook({ command: 'sleep 5', timeoutMs: 120 });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.timedOut, true);
    assert.match(r.error, /timeout/);
  });

  test('empty command short-circuits', async () => {
    const r = await runHook({ command: '' });
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /empty/);
  });

  test('DEFAULT_TIMEOUT_MS is 10 seconds', () => {
    assert.strictEqual(DEFAULT_TIMEOUT_MS, 10_000);
  });
});
