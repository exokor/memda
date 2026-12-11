'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SnapshotService } = require('../coding/snapshot-service');
const { coarseTurnDiff } = require('../coding/turn-diff-budget');

// Step-finish diff budget = clamp(3 x step-start captureMs, 250, 2000), one
// shared budget for the exact diff and the coarse fallback. No real time:
// a fake clock and a fake side-git store.
function makeWorld({ captureMs, steps = [] }) {
  let t = 1_000;
  const clock = () => t;
  const calls = { turnDiff: [], list: [] };
  const sideGit = {
    async captureWorktree() {
      t += captureMs;
      return { commit: 'c0', repoDir: '/x', reused: false, excludedPaths: [] };
    },
    async captureTurnDiff(opts) {
      calls.turnDiff.push(opts);
      const step = steps.shift() || {};
      t += step.advance || 0;
      if (step.throws) throw Object.assign(new Error('turn diff timed out'), { code: step.throws });
      return { patch: '', elapsedMs: step.advance || 0, excludedPaths: [] };
    },
    async listChangedPaths(opts) {
      calls.list.push(opts);
      const step = steps.shift() || {};
      if (step.throws) throw Object.assign(new Error('list failed'), { code: step.throws });
      return ['a.js'];
    },
  };
  const service = new SnapshotService({
    cwd: process.cwd(),
    snapshot: { summary: async () => ({ files: [], totalAdditions: 0, totalDeletions: 0, diffs: [] }) },
    sideGitSnapshot: sideGit,
    worktreeSnapshots: true,
    clock,
  });
  return { service, calls };
}

for (const [captureMs, expected] of [[10, 250], [100, 300], [5000, 2000]]) {
  test(`step-finish budget for captureMs=${captureMs} is ${expected}`, async () => {
    const { service, calls } = makeWorld({ captureMs });
    await service.captureStepStart({ sessionId: 's' });
    await service.captureStepFinish({ sessionId: 's' });
    assert.equal(calls.turnDiff[0].timeoutMs, expected);
  });
}

test('coarse fallback gets the remaining shared budget, floored at the minimum', async () => {
  const { service, calls } = makeWorld({ captureMs: 200, steps: [{ advance: 150, throws: 'TURN_DIFF_TIMEOUT' }] });
  await service.captureStepStart({ sessionId: 's' });
  const finish = await service.captureStepFinish({ sessionId: 's' });
  assert.equal(calls.turnDiff[0].timeoutMs, 600);
  assert.equal(calls.list[0].timeoutMs, 450);
  assert.equal(finish.turnDiff.elapsedMs, 150);
  assert.equal(finish.turnDiff.reason, 'TURN_DIFF_TIMEOUT');
  assert.deepEqual(finish.turnDiff.filePaths, ['a.js']);

  const spent = makeWorld({ captureMs: 10, steps: [{ advance: 900, throws: 'TURN_DIFF_TIMEOUT' }] });
  await spent.service.captureStepStart({ sessionId: 's' });
  await spent.service.captureStepFinish({ sessionId: 's' });
  assert.equal(spent.calls.list[0].timeoutMs, 250);
});

test('a failed path listing is carried as pathsError, not swallowed', async () => {
  const { service } = makeWorld({
    captureMs: 10,
    steps: [{ advance: 5, throws: 'TURN_DIFF_TIMEOUT' }, { throws: 'ETIMEDOUT' }],
  });
  await service.captureStepStart({ sessionId: 's' });
  const finish = await service.captureStepFinish({ sessionId: 's' });
  assert.equal(finish.turnDiff.pathsError, 'ETIMEDOUT');
  assert.equal(finish.turnDiff.coarse, true);
  assert.deepEqual(finish.turnDiff.filePaths, []);
});

test('failed path listing retains captured paths in the workspace-relative diff format', async () => {
  const finish = await coarseTurnDiff({
    cwd: '/workspace',
    sideGitSnapshot: {
      async listChangedPaths() { throw Object.assign(new Error('list failed'), { code: 'ETIMEDOUT' }); },
    },
    boundary: {
      worktree: { commit: 'c0', excludedPaths: ['large.bin'] },
      capturedFiles: ['/workspace/b.js', '/workspace/a.js', '/workspace/a.js',
        '/workspace/large.bin', '/outside/file.js', '/workspace'],
    },
    error: Object.assign(new Error('diff failed'), { code: 'TURN_DIFF_TIMEOUT' }),
    budgetMs: 250,
    elapsedMs: () => 300,
  });
  assert.deepEqual(finish.filePaths, ['a.js', 'b.js']);
  assert.equal(finish.pathsError, 'ETIMEDOUT');
  assert.equal(finish.coarse, true);
});
