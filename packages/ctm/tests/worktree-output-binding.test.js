'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  findWorktreeMentionInOutput,
} = require('../lib/worktree-output-binding');
const { normalizeWorkspaceActivity } = require('../lib/workspace-activity-adapter');

test('typed tool paths select destinations, generic cwd never substitutes, and cwd change uses new_cwd', () => {
  const body = { session_id: 'provider', tool_use_id: 'tool', cwd: '/launch',
    tool_input: { file_path: '/worktree/file.js' } };
  assert.equal(normalizeWorkspaceActivity('claude', 'PostToolUse', body).path, '/worktree/file.js');
  assert.equal(normalizeWorkspaceActivity('claude', 'PreToolUse', body), null);
  assert.equal(normalizeWorkspaceActivity('claude', 'PostToolUse', { ...body, tool_input: {} }), null);
  const change = normalizeWorkspaceActivity('claude', 'CwdChanged', {
    session_id: 'provider', cwd: '/launch', new_cwd: '/next', tool_input: { cwd: '' },
  });
  assert.equal(change.path, '/next');
  assert.equal(change.phase, 'context-changed');
});

// The miner answers ONE question: of the repo's KNOWN worktree paths, which one
// does this session's visible output most-recently mention? It is a substring
// search for known paths (never an open-ended extraction), so only a real
// registered worktree can ever match — false positives are impossible.

test('returns null when no known worktree path appears', () => {
  const out = findWorktreeMentionInOutput({
    text: 'just some normal terminal output, git status on main\n',
    worktreePaths: ['/Users/example-j/ws/project/.claude/worktrees/feature-x'],
  });
  assert.strictEqual(out, null);
});

test('finds a worktree path mentioned in output', () => {
  const wt = '/Users/example-j/ws/project/.claude/worktrees/demo-feature';
  const out = findWorktreeMentionInOutput({
    text: `Implemented on worktree ${wt}.\nCommit created:\n`,
    worktreePaths: [wt],
  });
  assert.strictEqual(out, wt);
});

test('matches the worktree path even when ANSI/SGR styling surrounds it', () => {
  const wt = '/Users/example-j/ws/project/.claude/worktrees/demo-feature';
  // Codex styles the surrounding command; the path itself has no internal spaces.
  const text = `\x1b[2mRan\x1b[0m git -C \x1b[36m${wt}\x1b[0m status --short\n`;
  const out = findWorktreeMentionInOutput({ text, worktreePaths: [wt] });
  assert.strictEqual(out, wt);
});

test('Codex CUF-for-spaces around the path does not break the match', () => {
  const wt = '/Users/example-j/ws/project/.memda/worktrees/some-task';
  // Codex emits cursor-forward (\x1b[1C) instead of literal spaces; after strip the
  // tokens butt together, but the path (no internal spaces) stays intact.
  const text = `git\x1b[1C-C\x1b[1C${wt}\x1b[1Cstatus\n`;
  const out = findWorktreeMentionInOutput({ text, worktreePaths: [wt] });
  assert.strictEqual(out, wt);
});

test('when multiple known worktrees appear, the LAST mention wins', () => {
  const a = '/Users/example-j/ws/project/.claude/worktrees/old-task';
  const b = '/Users/example-j/ws/project/.claude/worktrees/new-task';
  const text = `cd ${a}\n... work ...\nthen git -C ${b} commit\n`;
  const out = findWorktreeMentionInOutput({ text, worktreePaths: [a, b] });
  assert.strictEqual(out, b);
});

test('accepts scrollback as an array of rows (joined internally)', () => {
  const wt = '/Users/example-j/ws/project/.claude/worktrees/demo-feature';
  const out = findWorktreeMentionInOutput({
    text: ['line one', `Implemented on worktree ${wt}.`, 'line three'],
    worktreePaths: [wt],
  });
  assert.strictEqual(out, wt);
});

test('empty / missing inputs are safe and return null', () => {
  assert.strictEqual(findWorktreeMentionInOutput({ text: '', worktreePaths: ['/a/b'] }), null);
  assert.strictEqual(findWorktreeMentionInOutput({ text: 'x', worktreePaths: [] }), null);
  assert.strictEqual(findWorktreeMentionInOutput({}), null);
  assert.strictEqual(findWorktreeMentionInOutput(null), null);
});

test('does not match a path that is only a prefix of a known worktree', () => {
  // The session mentions the parent worktrees dir but not a real worktree path.
  const wt = '/Users/example-j/ws/project/.claude/worktrees/demo-feature';
  const out = findWorktreeMentionInOutput({
    text: 'ls /Users/example-j/ws/project/.claude/worktrees/\n',
    worktreePaths: [wt],
  });
  assert.strictEqual(out, null);
});
