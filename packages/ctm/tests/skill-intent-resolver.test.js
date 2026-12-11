'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const resolver = require('../lib/skill-intent-resolver');

test('skill intent resolver selects a real finish skill instead of commit-message helper', () => {
  const result = resolver.resolveSkillIntentFromSkills([
    {
      name: 'writing-commit-messages',
      description: 'Use when creating git commits, writing commit messages, or reviewing commit message quality.',
      source: 'codex-user',
      agents: ['codex', 'memda'],
      frequency: 100,
    },
    {
      name: 'safe-review-commit',
      description: 'Review local git changes, commit them, and merge the branch into main.',
      source: 'codex-user',
      agents: ['codex', 'memda'],
      frequency: 4,
    },
  ], {
    intent: 'finish_and_merge',
    agent: 'codex',
  });

  assert.equal(result.skill.name, 'safe-review-commit');
  assert.equal(result.skill.prefix, '$');
  const messageOnly = result.candidates.find((item) => item.name === 'writing-commit-messages');
  assert.ok(messageOnly);
  assert.equal(messageOnly.eligible, false);
  assert.ok(messageOnly.negative.includes('message_only'));
});

test('skill intent resolver does not require a tl-commit skill', () => {
  const result = resolver.resolveSkillIntentFromSkills([
    {
      name: 'finishing-a-development-branch',
      description: 'Use when implementation is complete and you need to integrate the work with structured options for merge, PR, or cleanup.',
      source: 'codex-user',
      agents: ['codex', 'memda'],
    },
  ], {
    intent: 'finish_and_merge',
    agent: 'codex',
  });

  assert.equal(result.skill.name, 'finishing-a-development-branch');
  assert.equal(result.skill.prefix, '$');
  assert.ok(result.skill.capabilities.includes('git.branch.finish'));
});

test('skill intent resolver chooses Claude slash invocation for Claude-compatible skills', () => {
  const result = resolver.resolveSkillIntentFromSkills([
    {
      name: 'safe-review-commit',
      description: 'Review local git changes, commit them, and merge the branch into main.',
      source: 'claude-user',
      agents: ['claude', 'memda'],
    },
  ], {
    intent: 'finish_and_merge',
    agent: 'claude',
  });

  assert.equal(result.skill.name, 'safe-review-commit');
  assert.equal(result.skill.prefix, '/');
});

test('skill intent resolver uses source dialect for Memda visible skills', () => {
  const codex = resolver.resolveSkillIntentFromSkills([
    {
      name: 'finish-codex',
      description: 'Review local git changes, commit them, and merge the branch into main.',
      source: 'codex-user',
      agents: ['codex', 'memda'],
    },
  ], {
    intent: 'finish_and_merge',
    agent: 'memda',
  });
  const claude = resolver.resolveSkillIntentFromSkills([
    {
      name: 'finish-claude',
      description: 'Review local git changes, commit them, and merge the branch into main.',
      source: 'claude-user',
      agents: ['claude', 'memda'],
    },
  ], {
    intent: 'finish_and_merge',
    agent: 'memda',
  });

  assert.equal(codex.skill.prefix, '$');
  assert.equal(claude.skill.prefix, '/');
});

test('skill intent resolver keeps PR creation separate from finish-and-merge', () => {
  const result = resolver.resolveSkillIntentFromSkills([
    {
      name: 'safe-review-commit',
      description: 'Review local git changes, commit them, and merge the branch into main.',
      source: 'codex-user',
      agents: ['codex', 'memda'],
    },
    {
      name: 'create-pr',
      description: 'Review local git worktree changes and create a GitHub pull request.',
      source: 'codex-user',
      agents: ['codex', 'memda'],
    },
  ], {
    intent: 'create_pr',
    agent: 'codex',
  });

  assert.equal(result.skill.name, 'create-pr');
});
