'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { HookRegistry, foldVerdicts, normalizeHookVerdict } = require('../coding/hooks/registry');

test('HookRegistry orders handlers, chains updatedInput, and short-circuits blocks', async () => {
  const registry = new HookRegistry();
  registry.use('pre_tool', async () => ({ updatedInput: { command: 'echo first' } }), { priority: 1 });
  registry.use('pre_tool', async () => ({ decision: 'block', reason: 'nope' }), { priority: 0 });
  registry.use('pre_tool', async () => ({ updatedInput: { command: 'never' } }), { priority: -1 });

  const verdict = await registry.run('pre_tool', { tool: 'run_shell' });
  assert.equal(verdict.decision, 'block');
  assert.equal(verdict.reason, 'nope');
});

test('normalizeHookVerdict and foldVerdicts keep additional context', () => {
  const left = normalizeHookVerdict({ additionalContext: 'A' });
  const right = normalizeHookVerdict({ updatedInput: { value: 1 }, additionalContext: ['B'] });
  const folded = foldVerdicts(left, right);
  assert.equal(folded.decision, 'allow');
  assert.deepEqual(folded.updatedInput, { value: 1 });
  assert.deepEqual(folded.additionalContext, ['A', 'B']);
});

test('HookRegistry skips timed-out handlers open', async () => {
  const registry = new HookRegistry();
  registry.use('event', () => new Promise(() => {}), { timeoutMs: 5 });
  const verdict = await registry.run('event', {});
  assert.equal(verdict.decision, 'allow');
});
