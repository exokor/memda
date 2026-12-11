'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { resolveSessionWorkspaceBindingAsync } = require('../lib/session-workspace-binding');

test('async workspace bindings share canonical paths across a refresh without sync realpath', async () => {
  const originalRealpath = fs.promises.realpath;
  const originalRealpathSync = fs.realpathSync;
  let asyncCalls = 0;
  let syncCalls = 0;
  fs.promises.realpath = async (value) => {
    asyncCalls += 1;
    return String(value).replace('/links/', '/physical/');
  };
  fs.realpathSync = () => {
    syncCalls += 1;
    throw new Error('sync realpath is forbidden in async binding refresh');
  };
  try {
    const worktrees = [
      { path: '/links/a', branch: 'feature-a' },
      { path: '/links/b', branch: 'feature-b' },
    ];
    const canonicalPathCache = new Map();
    const sessions = [
      { cwd: '/links/a/one', branch: 'feature-a' },
      { cwd: '/links/a/two', branch: 'feature-a' },
      { cwd: '/links/b/three', branch: 'feature-b' },
    ];
    const bindings = await Promise.all(sessions.map(session => resolveSessionWorkspaceBindingAsync(session, {
      worktrees, canonicalPathCache,
    })));

    assert.deepEqual(bindings.map(binding => binding.worktreePath), ['/links/a', '/links/a', '/links/b']);
    assert.equal(syncCalls, 0);
    assert.equal(asyncCalls, 5, 'two shared worktrees plus three distinct session paths');
  } finally {
    fs.promises.realpath = originalRealpath;
    fs.realpathSync = originalRealpathSync;
  }
});
