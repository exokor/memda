'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {
  _clearRealpathCache,
  resolveSessionWorkspaceBinding,
  resolveSessionWorkspaceBindingAsync,
} = require('../lib/session-workspace-binding');

function canonicalPath(value) {
  const input = String(value);
  if (input.startsWith('/missing/')) throw new Error(`ENOENT: ${input}`);
  return input.replace(/^\/links\//, '/physical/');
}

test('async workspace binding resolution matches sync precedence without sync filesystem calls', async () => {
  const originalRealpath = fs.promises.realpath;
  const originalRealpathSync = fs.realpathSync;
  let syncCalls = 0;
  try {
    fs.realpathSync = value => {
      syncCalls += 1;
      return canonicalPath(value);
    };
    fs.promises.realpath = async value => canonicalPath(value);

    const fixtures = [
      {
        name: 'current runtime overrides stale identity',
        session: {
          cwd: '/links/repo/.claude/worktrees/stale/src', branch: 'feature-stale',
          _runtimeWorkContext: {
            cwd: '/links/repo/.claude/worktrees/current/src',
            worktreePath: '/links/repo/.claude/worktrees/current', branch: 'feature-current',
          },
        },
        options: {
          worktrees: [
            { path: '/links/repo/.claude/worktrees/stale', branch: 'feature-stale' },
            { path: '/links/repo/.claude/worktrees/current', branch: 'feature-current' },
          ],
          identity: { ctm: { cwd: '/links/repo/.claude/worktrees/stale', git_branch: 'feature-stale' } },
        },
      },
      {
        name: 'multiple conflicting identity and worktree candidates',
        session: { cwd: '/links/repo/.claude/worktrees/runtime/src', branch: 'feature-runtime' },
        options: {
          worktrees: [
            { path: '/links/repo/.claude/worktrees/runtime', branch: 'feature-runtime' },
            { path: '/links/repo/.claude/worktrees/identity-a', branch: 'feature-a' },
            { path: '/links/repo/.claude/worktrees/identity-b', branch: 'feature-b' },
          ],
          identity: {
            ctm: { project_path: '/links/repo/.claude/worktrees/identity-a', git_branch: 'feature-a' },
            agents: [{ project_path: '/links/repo/.claude/worktrees/identity-b', git_branch: 'feature-b' }],
          },
        },
      },
      {
        name: 'symlink canonicalization preserves longest prefix worktree match',
        session: { cwd: '/links/repo/.claude/worktrees/feature/nested/src', branch: 'feature' },
        options: {
          worktrees: [
            { path: '/links/repo/.claude/worktrees', branch: 'main', state: 'primary' },
            { path: '/links/repo/.claude/worktrees/feature', branch: 'feature' },
          ],
        },
      },
      {
        name: 'missing canonical paths fall back to normalized prefix matching',
        session: { cwd: '/missing/repo/.claude/worktrees/fallback/src', branch: 'feature-fallback' },
        options: {
          worktrees: [{ path: '/missing/repo/.claude/worktrees/fallback', branch: 'feature-fallback' }],
        },
      },
    ];

    for (const fixture of fixtures) {
      fs.realpathSync = value => {
        syncCalls += 1;
        return canonicalPath(value);
      };
      _clearRealpathCache();
      const expected = resolveSessionWorkspaceBinding(fixture.session, fixture.options);
      _clearRealpathCache();
      syncCalls = 0;
      fs.realpathSync = () => {
        syncCalls += 1;
        throw new Error('sync realpath is forbidden in async binding resolution');
      };
      const actual = await resolveSessionWorkspaceBindingAsync(fixture.session, {
        ...fixture.options,
        canonicalPathCache: new Map(),
      });
      assert.deepEqual(actual, expected, fixture.name);
      assert.equal(syncCalls, 0, `${fixture.name}: async resolver must not call fs.realpathSync`);
    }
  } finally {
    fs.promises.realpath = originalRealpath;
    fs.realpathSync = originalRealpathSync;
    _clearRealpathCache();
  }
});
