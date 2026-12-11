'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createBestOfAttemptService, freshAgentArgs, classifyAttemptRuntime } = require('../lib/best-of-attempts');

function tempStatePath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-best-of-'));
  return { dir, statePath: path.join(dir, 'best-of-attempts.json') };
}

function makeHarness(overrides = {}) {
  const temp = tempStatePath();
  const launched = [];
  const removed = [];
  const service = createBestOfAttemptService({
    statePath: temp.statePath,
    createId: (() => { let next = 0; return (prefix) => `${prefix}-${++next}`; })(),
    now: (() => { let now = 1_700_000_000_000; return () => ++now; })(),
    launchAttempt: async (spec) => {
      launched.push(spec);
      return {
        sessionId: `session-${spec.index}`,
        cwd: `/tmp/worktree-${spec.index}`,
        worktreePath: `/tmp/worktree-${spec.index}`,
        branch: `best-of-${spec.index}`,
        baseSha: 'abc123',
      };
    },
    removeAttempt: async (attempt) => { removed.push(attempt.sessionId); },
    inspectAttempt: async (attempt) => ({
      status: 'ready',
      diff: `diff --git a/file-${attempt.index}.js b/file-${attempt.index}.js\n+changed\n`,
      files: [{ path: `file-${attempt.index}.js`, additions: 1, deletions: 0 }],
    }),
    ...overrides,
  });
  return { ...temp, service, launched, removed };
}

test('validates a bounded attempt count, prompt, source session, and base ref', async (t) => {
  const h = makeHarness();
  t.after(() => fs.rmSync(h.dir, { recursive: true, force: true }));
  for (const input of [
    { sourceSessionId: 's', prompt: '', count: 2, baseRef: 'HEAD' },
    { sourceSessionId: '', prompt: 'fix it', count: 2, baseRef: 'HEAD' },
    { sourceSessionId: 's', prompt: 'fix it', count: 1, baseRef: 'HEAD' },
    { sourceSessionId: 's', prompt: 'fix it', count: 5, baseRef: 'HEAD' },
    { sourceSessionId: 's', prompt: 'fix it', count: 2, baseRef: '--output=/tmp/x' },
  ]) await assert.rejects(h.service.launch(input), (error) => error && error.code === 'BEST_OF_INVALID_INPUT');
  assert.equal(h.launched.length, 0);
});

test('launches all attempts concurrently with one prompt and immutable base', async (t) => {
  const h = makeHarness({
    launchAttempt: (spec) => new Promise((resolve) => {
      spec.resolve = () => resolve({
        sessionId: `session-${spec.index}`, cwd: `/tmp/wt-${spec.index}`,
        worktreePath: `/tmp/wt-${spec.index}`, branch: `branch-${spec.index}`, baseSha: 'same-sha',
      });
      h.launched.push(spec);
      if (h.launched.length === 3) {
        for (const pending of h.launched) pending.resolve();
      }
    }),
  });
  t.after(() => fs.rmSync(h.dir, { recursive: true, force: true }));
  const group = await h.service.launch({
    sourceSessionId: 'source-1', prompt: 'Implement the feature', count: 3,
    baseRef: 'main', baseSha: 'same-sha', requestId: 'request-1',
  });
  assert.equal(group.status, 'running');
  assert.equal(group.attempts.length, 3);
  assert.deepEqual(h.launched.map((item) => item.prompt), ['Implement the feature', 'Implement the feature', 'Implement the feature']);
  assert.deepEqual(h.launched.map((item) => item.baseSha), ['same-sha', 'same-sha', 'same-sha']);
});

test('deduplicates launch retries by source session and request id', async (t) => {
  const h = makeHarness();
  t.after(() => fs.rmSync(h.dir, { recursive: true, force: true }));
  const input = { sourceSessionId: 'source-1', prompt: 'Try it', count: 2, baseRef: 'HEAD', requestId: 'stable-id' };
  const first = await h.service.launch(input);
  const second = await h.service.launch(input);
  assert.equal(second.id, first.id);
  assert.equal(h.launched.length, 2);
});

test('rejects reuse of an idempotency key for a different comparison', async (t) => {
  const h = makeHarness();
  t.after(() => fs.rmSync(h.dir, { recursive: true, force: true }));
  await h.service.launch({
    sourceSessionId: 'source-1', prompt: 'First prompt', count: 2,
    baseRef: 'HEAD', baseSha: 'abc123', requestId: 'stable-id',
  });
  await assert.rejects(
    h.service.launch({
      sourceSessionId: 'source-1', prompt: 'Different prompt', count: 2,
      baseRef: 'HEAD', baseSha: 'abc123', requestId: 'stable-id',
    }),
    (error) => error && error.code === 'BEST_OF_IDEMPOTENCY_CONFLICT' && error.statusCode === 409,
  );
  assert.equal(h.launched.length, 2);
});

test('rolls back every successful attempt when any parallel launch fails', async (t) => {
  const h = makeHarness({
    launchAttempt: async (spec) => {
      if (spec.index === 2) throw Object.assign(new Error('spawn failed'), { code: 'SPAWN_FAILED' });
      return { sessionId: `session-${spec.index}`, cwd: `/tmp/wt-${spec.index}`, worktreePath: `/tmp/wt-${spec.index}`, branch: `b-${spec.index}`, baseSha: 'sha' };
    },
  });
  t.after(() => fs.rmSync(h.dir, { recursive: true, force: true }));
  await assert.rejects(
    h.service.launch({ sourceSessionId: 'source-1', prompt: 'Try it', count: 3, baseRef: 'HEAD' }),
    (error) => error && error.code === 'BEST_OF_LAUNCH_FAILED',
  );
  assert.deepEqual(h.removed.sort(), ['session-1', 'session-3']);
  const groups = await h.service.list({ sourceSessionId: 'source-1' });
  assert.equal(groups[0].status, 'failed');
  assert.equal(groups[0].attempts.every((attempt) => attempt.status === 'rolled_back' || attempt.status === 'failed'), true);
});

test('rolls back every materialized attempt when launchers disagree on the immutable base', async (t) => {
  const h = makeHarness({
    launchAttempt: async (spec) => ({
      sessionId: `session-${spec.index}`,
      cwd: `/tmp/wt-${spec.index}`,
      worktreePath: `/tmp/wt-${spec.index}`,
      branch: `b-${spec.index}`,
      baseSha: spec.index === 2 ? 'different-sha' : 'same-sha',
    }),
  });
  t.after(() => fs.rmSync(h.dir, { recursive: true, force: true }));
  await assert.rejects(
    h.service.launch({
      sourceSessionId: 'source-1', prompt: 'Try it', count: 2,
      baseRef: 'HEAD', baseSha: 'same-sha',
    }),
    (error) => error && error.code === 'BEST_OF_BASE_MISMATCH',
  );
  assert.deepEqual(h.removed.sort(), ['session-1', 'session-2']);
});

test('persists groups across service restarts without relaunching attempts', async (t) => {
  const h = makeHarness();
  t.after(() => fs.rmSync(h.dir, { recursive: true, force: true }));
  const group = await h.service.launch({ sourceSessionId: 'source-1', prompt: 'Persist me', count: 2, baseRef: 'HEAD' });
  const restored = createBestOfAttemptService({
    statePath: h.statePath,
    launchAttempt: async () => { throw new Error('must not relaunch'); },
    removeAttempt: async () => {}, inspectAttempt: async () => ({}),
  });
  assert.deepEqual(await restored.get(group.id), group);
});

test('refresh bounds diff bytes and file rows while retaining truncation metadata', async (t) => {
  const h = makeHarness({
    maxDiffBytes: 64,
    maxFiles: 2,
    inspectAttempt: async () => ({
      status: 'ready', diff: 'x'.repeat(200),
      files: [1, 2, 3, 4].map((n) => ({ path: `file-${n}.js`, additions: n, deletions: 0 })),
    }),
  });
  t.after(() => fs.rmSync(h.dir, { recursive: true, force: true }));
  const launched = await h.service.launch({ sourceSessionId: 'source-1', prompt: 'Compare', count: 2, baseRef: 'HEAD' });
  const group = await h.service.refresh(launched.id);
  for (const attempt of group.attempts) {
    assert.ok(Buffer.byteLength(attempt.diff.text) <= 64);
    assert.equal(attempt.diff.truncated, true);
    assert.equal(attempt.files.length, 2);
    assert.equal(attempt.filesTruncated, true);
  }
  assert.equal(group.status, 'ready');
});

test('winner selection is explicit, non-destructive, validated, and durable', async (t) => {
  const h = makeHarness();
  t.after(() => fs.rmSync(h.dir, { recursive: true, force: true }));
  const launched = await h.service.launch({ sourceSessionId: 'source-1', prompt: 'Pick', count: 2, baseRef: 'HEAD' });
  await h.service.refresh(launched.id);
  await assert.rejects(h.service.pick(launched.id, 'missing'), (error) => error && error.code === 'BEST_OF_ATTEMPT_NOT_FOUND');
  const selected = await h.service.pick(launched.id, launched.attempts[1].id);
  assert.equal(selected.status, 'selected');
  assert.equal(selected.selectedAttemptId, launched.attempts[1].id);
  assert.equal(selected.attempts[0].status, 'ready');
  assert.equal(selected.attempts[1].status, 'selected');
  assert.equal(h.removed.length, 0, 'pick must never delete losing worktrees');
  const restored = createBestOfAttemptService({ statePath: h.statePath, launchAttempt: async () => {}, removeAttempt: async () => {}, inspectAttempt: async () => ({}) });
  assert.equal((await restored.get(launched.id)).selectedAttemptId, launched.attempts[1].id);
});

test('parallel attempts always start fresh while preserving unrelated provider flags', () => {
  assert.deepEqual(freshAgentArgs('claude', ['--model', 'opus', '--resume', 'old-id', '--continue']), ['--model', 'opus']);
  assert.deepEqual(freshAgentArgs('claude', ['--fork-session', '--model', 'opus', '-r', 'old-id']), ['--model', 'opus']);
  assert.deepEqual(freshAgentArgs('claude', ['--resume=old-id', '--session-id=old-id', '--model', 'opus']), ['--model', 'opus']);
  assert.deepEqual(
    freshAgentArgs('codex', ['-c', 'mcp_servers.example.enabled=false', '--sandbox', 'workspace-write', 'resume', 'thread-id']),
    ['-c', 'mcp_servers.example.enabled=false', '--sandbox', 'workspace-write'],
  );
  assert.deepEqual(freshAgentArgs('gemini', ['--session', 'session-id', '--model', 'pro']), ['--model', 'pro']);
  assert.deepEqual(freshAgentArgs('opencode', ['--continue', '--model', 'sonnet']), ['--model', 'sonnet']);
  assert.deepEqual(freshAgentArgs('cursor', ['--resume', 'chat-id', '--force']), ['--force']);
  assert.deepEqual(freshAgentArgs('cursor', ['--resume', '--force']), ['--force']);
});

test('fresh Claude attempts replace only the source session CTM approval hook', () => {
  const sourceHook = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{
    type: 'http',
    url: 'http://127.0.0.1:3456/api/approval/hook',
    headers: { Authorization: 'Bearer source-token' },
  }] }] } });
  const userSettings = JSON.stringify({ permissions: { allow: ['Read'] } });
  assert.deepEqual(
    freshAgentArgs('claude', ['--settings', sourceHook, '--model', 'opus'], { approvalHookToken: 'source-token' }),
    ['--model', 'opus'],
  );
  assert.deepEqual(
    freshAgentArgs('claude', ['--settings', userSettings, '--model', 'opus'], { approvalHookToken: 'source-token' }),
    ['--settings', userSettings, '--model', 'opus'],
  );
});

test('runtime status cannot report ready while the shared prompt is still queued', () => {
  assert.deepEqual(classifyAttemptRuntime({
    live: true, hasOpenTurn: false, queue: { status: 'running', items: [{ status: 'pending' }] },
  }), { status: 'running', error: '' });
  assert.deepEqual(classifyAttemptRuntime({
    live: true, hasOpenTurn: false, queue: { status: 'paused', error: 'agent exited' },
  }), { status: 'unavailable', error: 'agent exited' });
  assert.deepEqual(classifyAttemptRuntime({
    live: true, hasOpenTurn: false, queue: { status: 'done', items: [{ status: 'sent' }] },
  }), { status: 'ready', error: '' });
  assert.deepEqual(classifyAttemptRuntime({
    live: false, hasOpenTurn: false, queue: { status: 'running', items: [{ status: 'pending' }] },
  }), { status: 'unavailable', error: 'Coding session exited before its queued prompt completed' });
});

test('a prompt-operand attempt is running until its first turn has been seen', () => {
  // Positional best-of launch: no queue lane, no open turn, and no turn ever observed yet.
  assert.deepEqual(classifyAttemptRuntime({
    live: true, hasOpenTurn: false, everTurn: false, queue: null,
  }), { status: 'running', error: '' });
  // The agent's first turn opened at least once -> the launch is done starting.
  assert.deepEqual(classifyAttemptRuntime({
    live: true, hasOpenTurn: false, everTurn: true, queue: null,
  }), { status: 'ready', error: '' });
  // Callers that never pass everTurn keep today's behaviour (back-compat).
  assert.deepEqual(classifyAttemptRuntime({
    live: true, hasOpenTurn: false, queue: null,
  }), { status: 'ready', error: '' });
  assert.deepEqual(classifyAttemptRuntime({
    live: true, hasOpenTurn: false, queue: undefined,
  }), { status: 'ready', error: '' });
  // A queue-lane session is unaffected by everTurn.
  assert.deepEqual(classifyAttemptRuntime({
    live: true, hasOpenTurn: false, everTurn: false, queue: { status: 'done', items: [{ status: 'sent' }] },
  }), { status: 'ready', error: '' });
  // A dead session is still completed, never running.
  assert.deepEqual(classifyAttemptRuntime({
    live: false, hasOpenTurn: false, everTurn: false, queue: null,
  }), { status: 'completed', error: '' });
});
