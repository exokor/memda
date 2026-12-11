'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  activeSessionQuiescence,
  activeSyncWorktreePolicy,
  normalizeLiveStatus,
} = require('../lib/worktree-active-sync');

test('active sync policy allows idle behind-only worktrees with untracked-only files', () => {
  const idle = activeSessionQuiescence('idle');
  const wt = {
    branch: 'feature-a',
    state: 'behind',
    ahead: 0,
    behind: 2,
    dirtyFiles: 1,
    trackedDirtyFiles: 0,
    untrackedFiles: 1,
    isGhost: false,
    isMain: false,
  };

  assert.deepStrictEqual(activeSyncWorktreePolicy(wt, idle, { strategy: 'merge' }), {
    ok: true,
    status: 'idle',
    reason: 'Active session is idle and tracked files are clean; sync can proceed with confirmation.',
  });
});

test('active sync policy blocks running, waiting, dirty, diverged, and rebase cases', () => {
  const base = {
    branch: 'feature-a',
    state: 'behind',
    ahead: 0,
    behind: 1,
    dirtyFiles: 0,
    isGhost: false,
    isMain: false,
  };

  assert.strictEqual(activeSessionQuiescence('busy').ok, false);
  assert.strictEqual(activeSessionQuiescence('resuming').status, 'resuming');
  assert.strictEqual(activeSessionQuiescence('resuming').ok, false);
  assert.strictEqual(activeSessionQuiescence('waiting-for-input').status, 'waiting_input');
  assert.match(activeSyncWorktreePolicy(base, activeSessionQuiescence('running')).reason, /become idle/);
  assert.match(activeSyncWorktreePolicy({ ...base, dirtyFiles: 1, trackedDirtyFiles: 1 }, activeSessionQuiescence('idle')).reason, /tracked dirty/);
  assert.match(activeSyncWorktreePolicy({ ...base, state: 'diverged', ahead: 1 }, activeSessionQuiescence('idle')).reason, /diverged/);
  assert.match(activeSyncWorktreePolicy(base, activeSessionQuiescence('idle'), { strategy: 'rebase' }).reason, /rebase/);
  assert.strictEqual(normalizeLiveStatus('busy'), 'running');
  assert.strictEqual(normalizeLiveStatus('restore-starting'), 'resuming');
});
