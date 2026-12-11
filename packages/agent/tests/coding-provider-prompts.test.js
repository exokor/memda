'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { providerPromptFamily, selectPromptFiles, buildPromptBundle } = require('../coding/prompt-bundle');
const { buildAgentSystemPrompt } = require('../coding-prompts');

test('providerPromptFamily maps providers and models to adaptation families', () => {
  assert.equal(providerPromptFamily({ provider: 'deepseek', model: 'deepseek-v4-pro' }), 'deepseek');
  assert.equal(providerPromptFamily({ provider: 'openai', model: 'gpt-5.2' }), 'gpt');
  assert.equal(providerPromptFamily({ provider: '', model: 'o3-mini' }), 'gpt');
  assert.equal(providerPromptFamily({ provider: 'google', model: 'gemini-3-pro' }), 'gemini');
  assert.equal(providerPromptFamily({ provider: 'ollama', model: 'qwen3:32b' }), 'local');
  assert.equal(providerPromptFamily({ provider: 'mlx', model: 'gemma4:e4b' }), 'local');
  assert.equal(providerPromptFamily({ provider: 'anthropic', model: 'claude-sonnet-4-6' }), 'anthropic');
});

test('selectPromptFiles appends the family file after base (and plan)', () => {
  // Claude now gets an adaptation file like every other family.
  assert.deepEqual(selectPromptFiles({ provider: 'anthropic', model: 'claude-opus-5' }), ['base.txt', 'anthropic.txt']);
  // Regression guard — the anthropic branch must not shadow gpt.
  assert.deepEqual(selectPromptFiles({ provider: 'openai', model: 'gpt-5.2' }), ['base.txt', 'gpt.txt']);
  assert.deepEqual(
    selectPromptFiles({ mode: 'plan', provider: 'deepseek', model: 'deepseek-v4-pro' }),
    ['base.txt', 'plan.txt', 'deepseek.txt']
  );
  // plan mode still inserts plan.txt before the family file for anthropic too.
  assert.deepEqual(
    selectPromptFiles({ mode: 'plan', provider: 'anthropic', model: 'claude-opus-5' }),
    ['base.txt', 'plan.txt', 'anthropic.txt']
  );
  // No other family's resolution changed by adding the anthropic branch.
  assert.deepEqual(selectPromptFiles({ provider: 'google', model: 'gemini-3-pro' }), ['base.txt', 'gemini.txt']);
  assert.deepEqual(selectPromptFiles({ provider: 'ollama', model: 'qwen3:32b' }), ['base.txt', 'local.txt']);

  // Regression guard on ordering: a Claude model served through an
  // openai-compatible gateway (normalizeProviderType() in llm/client.js and
  // llm/routing-policy.js maps `openai-compatible*` provider rows to type
  // 'openai') must still resolve to the anthropic family, not gpt.
  assert.deepEqual(
    selectPromptFiles({ provider: 'openai', model: 'claude-opus-5' }),
    ['base.txt', 'anthropic.txt']
  );
});

test('family blocks land in the rendered bundle', () => {
  const gpt = buildPromptBundle({ body: 'BODY', provider: 'openai', model: 'gpt-5.2' });
  assert.match(gpt, /GPT-family adaptation/);
  assert.match(gpt, /Never truncate code with placeholders/);

  const local = buildPromptBundle({ body: 'BODY', provider: 'ollama', model: 'llama4:70b' });
  assert.match(local, /Local-model adaptation/);
  assert.match(local, /ONE tool call at a time/);

  // Claude now gets its own family block, same as every other family.
  const claude = buildPromptBundle({ body: 'BODY', provider: 'anthropic', model: 'claude-sonnet-4-6' });
  assert.match(claude, /Anthropic-family adaptation/);
  assert.match(claude, /Ladder discipline/);
});

test('buildAgentSystemPrompt threads provider/model through to the family block', () => {
  const prompt = buildAgentSystemPrompt({
    resolvedCwd: '/tmp/project',
    projectInfo: null,
    projectSkills: [],
    taskFileHints: [],
    mode: 'build',
    provider: 'deepseek',
    model: 'deepseek-v4-pro',
    runtimeContext: { userTask: 'fix the bug', memoryToolsAvailable: false },
  });
  assert.match(prompt, /DeepSeek mode reminder/);
  assert.match(prompt, /never as DSML/);
});

test('family blocks are deterministic (prompt-cache prefix stability)', () => {
  const args = { body: 'BODY', provider: 'openai', model: 'gpt-5.2' };
  assert.equal(buildPromptBundle({ ...args }), buildPromptBundle({ ...args }));
});
