'use strict';

// @test-inputs: ../lib/best-of-attempts.js ../lib/approval-hook.js

// `freshAgentArgs` strips CTM's OWN injected `--settings` (the approval hook) from a best-of attempt's
// argv, so the fresh attempt is not born already governed by the SOURCE session's hook. 2026-11-30: the
// hook moved from a `type: 'http'` entry to a `type: 'command'` client, so this reader must recognise
// the new shape — and still recognise the old one, because a source session spawned before the change
// can still be running with it.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { freshAgentArgs } = require('../lib/best-of-attempts');
const h = require('../lib/approval-hook');

test('the current command hook is stripped from a claude source argv', () => {
  const settings = h.buildClaudeHookSettings(3456, { token: 'source-token' });
  const args = freshAgentArgs('claude', ['--settings', settings, '--model', 'opus'], { approvalHookToken: 'source-token' });
  assert.deepEqual(args, ['--model', 'opus']);
});

test('a source hook with a DIFFERENT token is not CTM-for-this-session and is kept', () => {
  const settings = h.buildClaudeHookSettings(3456, { token: 'other-token' });
  const args = freshAgentArgs('claude', ['--settings', settings, '--model', 'opus'], { approvalHookToken: 'source-token' });
  assert.deepEqual(args, ['--settings', settings, '--model', 'opus']);
});

test('the legacy http hook shape is still recognised (a session running from before the change)', () => {
  const legacy = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{
    type: 'http',
    url: 'http://127.0.0.1:3456/api/approval/hook',
    headers: { Authorization: 'Bearer source-token' },
  }] }] } });
  const args = freshAgentArgs('claude', ['--settings', legacy, '--model', 'opus'], { approvalHookToken: 'source-token' });
  assert.deepEqual(args, ['--model', 'opus']);
});

test('an unrelated --settings payload (the caller\'s own) is never stripped', () => {
  const own = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'bash /usr/local/bin/mine.sh' }] }] } });
  const args = freshAgentArgs('claude', ['--settings', own, '--model', 'opus'], { approvalHookToken: 'source-token' });
  assert.deepEqual(args, ['--settings', own, '--model', 'opus']);
});

test('a non-claude provider keeps the hook payload (its own argv model)', () => {
  const settings = h.buildClaudeHookSettings(3456, { token: 'source-token' });
  const args = freshAgentArgs('codex', ['--settings', settings, '--thread', 'abc'], { approvalHookToken: 'source-token' });
  assert.deepEqual(args, ['--settings', settings]);
});
