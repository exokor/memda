'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  workspaceIdentityFromCompact,
} = require('../lib/session-workspace-identity-snapshot');

test('workspaceIdentityFromCompact publishes only resolver fields', () => {
  assert.deepEqual(workspaceIdentityFromCompact({
    ctmSessionId: 'ctm-1',
    ctmCwd: '/repo',
    ctmProjectPath: '/repo',
    ctmProvider: 'codex',
    primaryAgentSessionId: 'agent-new',
    primaryProjectPath: '/repo/.claude/worktrees/new',
    primaryProvider: 'codex',
    agentWorkspaces: [
      { projectPath: '/repo/.claude/worktrees/new', gitBranch: 'feature/new' },
      { projectPath: '/repo/.claude/worktrees/old', gitBranch: 'feature/old' },
      { projectPath: '/repo/.claude/worktrees/new', gitBranch: 'feature/new' },
    ],
  }), {
    ctm: {
      id: 'ctm-1',
      cwd: '/repo',
      project_path: '/repo',
      provider: 'codex',
    },
    agents: [
      { agent_session_id: 'agent-new', project_path: '/repo/.claude/worktrees/new', provider: 'codex', git_branch: 'feature/new' },
      { agent_session_id: '', project_path: '/repo/.claude/worktrees/old', provider: '', git_branch: 'feature/old' },
    ],
  });
});

test('workspaceIdentityFromCompact preserves an explicit missing identity', () => {
  assert.equal(workspaceIdentityFromCompact(null), null);
});
