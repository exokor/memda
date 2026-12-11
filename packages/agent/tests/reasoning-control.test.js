'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  resolveReasoningControl,
  intersectReasoningControls,
  validateReasoningEffort,
  resolveCodingReasoningEffort,
  providerReasoningParams,
  parseClaudeModel,
} = require('../llm/reasoning-control');

function anthropicValues(modelId) {
  return resolveReasoningControl({ providerType: 'anthropic', modelId })
    .values.map(item => item.value);
}

test('OpenAI exposes model-specific levels while preserving provider default', () => {
  const control = resolveReasoningControl({ providerType: 'openai', modelId: 'gpt-5.3-codex' });
  assert.equal(control.mode, 'levels');
  assert.equal(control.default_value, null);
  assert.equal(control.default_label, 'Model default');
  assert.deepEqual(control.values.map(item => item.value), ['low', 'medium', 'high', 'xhigh']);
  assert.equal(validateReasoningEffort(control, null), null);
  assert.equal(validateReasoningEffort(control, 'high'), 'high');
  assert.throws(() => validateReasoningEffort(control, 'max'), /not supported/i);
});

test('explicit overrides translate to provider-native request fields and null stays omitted', () => {
  assert.deepEqual(providerReasoningParams('openai', null), {});
  assert.deepEqual(providerReasoningParams('openai', 'high'), { reasoning_effort: 'high' });
  assert.deepEqual(providerReasoningParams('anthropic', 'high'), {
    thinking: { type: 'adaptive', display: 'summarized' },
    output_config: { effort: 'high' },
  });
  assert.deepEqual(providerReasoningParams('anthropic', 'off'), {});
  assert.deepEqual(providerReasoningParams('google', 'medium'), {
    thinkingConfig: { thinkingLevel: 'MEDIUM' },
  });
  assert.deepEqual(providerReasoningParams('moonshot', 'off'), { thinking: 'disabled' });
  // Zai's wire shape is an object (see packages/agent/llm/zai.js), unlike moonshot's string.
  assert.deepEqual(providerReasoningParams('zai', 'low'), { thinking: { type: 'enabled' } });
  assert.deepEqual(providerReasoningParams('zai', 'off'), { thinking: { type: 'disabled' } });
});

test('Anthropic and Gemini expose documented model defaults without making them overrides', () => {
  const claude = resolveReasoningControl({ providerType: 'anthropic', modelId: 'claude-opus-4-8' });
  assert.equal(claude.default_value, null);
  assert.equal(claude.native_default, 'high');
  assert.equal(claude.coding_default_value, 'medium');
  assert.equal(claude.coding_default_label, 'Coding default (Medium)');
  assert.deepEqual(claude.values.map(item => item.value), ['off', 'low', 'medium', 'high', 'xhigh', 'max']);

  const gemini = resolveReasoningControl({ providerType: 'google', modelId: 'gemini-3.1-pro-preview' });
  assert.equal(gemini.native_default, 'high');
  assert.deepEqual(gemini.values.map(item => item.value), ['low', 'medium', 'high']);
});

test('Claude effort matrix matches the published per-model support table', () => {
  const FULL = ['off', 'low', 'medium', 'high', 'xhigh', 'max'];
  const NO_XHIGH = ['off', 'low', 'medium', 'high', 'max'];

  // Claude 5 generation: every family carries the full ladder.
  assert.deepEqual(anthropicValues('claude-opus-5'), FULL);
  assert.deepEqual(anthropicValues('claude-sonnet-5'), FULL);
  assert.deepEqual(anthropicValues('claude-fable-5'), FULL);
  assert.deepEqual(anthropicValues('claude-mythos-5'), FULL);

  // Claude 4.x: xhigh exists on Opus 4.7+ only; 4.6 pair stops at max.
  assert.deepEqual(anthropicValues('claude-opus-4-7'), FULL);
  assert.deepEqual(anthropicValues('claude-opus-4-6'), NO_XHIGH);
  assert.deepEqual(anthropicValues('claude-sonnet-4-6'), NO_XHIGH);

  // Pre-4.6 models (incl. Opus 4.5 — effort only via budget_tokens thinking,
  // a request shape providerReasoningParams does not emit) stay fixed.
  for (const modelId of [
    'claude-opus-4-5', 'claude-opus-4-5-20251101', 'claude-sonnet-4-5',
    'claude-haiku-4-5', 'claude-haiku-4-5-20251001',
    'claude-opus-4-1-20250805', 'claude-3-5-sonnet-20241022', 'claude-2.1',
  ]) {
    const control = resolveReasoningControl({ providerType: 'anthropic', modelId });
    assert.equal(control.mode, 'fixed', `${modelId} should be fixed`);
    assert.equal(control.override_supported, false, `${modelId} should not support overrides`);
  }
});

test('Claude id parsing survives gateway prefixes, date suffixes, and future versions', () => {
  // Gateway/route spellings of the same model resolve identically.
  const FULL = ['off', 'low', 'medium', 'high', 'xhigh', 'max'];
  assert.deepEqual(anthropicValues('us.anthropic.claude-opus-5'), FULL);
  assert.deepEqual(anthropicValues('anthropic/claude-opus-4-8'), FULL);
  assert.deepEqual(anthropicValues('claude-opus-4-5@20251101'), []);

  // A trailing 8-digit date must not be read as a minor version.
  assert.deepEqual(parseClaudeModel('claude-opus-5-20260115'), { family: 'opus', major: 5, minor: 0 });
  assert.deepEqual(parseClaudeModel('claude-haiku-4-5-20251001'), { family: 'haiku', major: 4, minor: 5 });
  assert.deepEqual(parseClaudeModel('claude-3-5-sonnet-20241022'), { family: 'sonnet', major: 3, minor: 5 });
  assert.equal(parseClaudeModel('claude-mythos-preview'), null);
  assert.equal(parseClaudeModel('gpt-5.3-codex'), null);

  // Future generations inherit the full ladder without a code change.
  assert.deepEqual(anthropicValues('claude-opus-6'), FULL);
  assert.deepEqual(anthropicValues('claude-sonnet-5-5'), FULL);
  assert.deepEqual(anthropicValues('claude-haiku-5'), FULL);
});

test('coding sessions resolve a deliberate medium default while preserving explicit off', () => {
  const claude = resolveReasoningControl({ providerType: 'anthropic', modelId: 'claude-opus-4-8' });
  assert.equal(resolveCodingReasoningEffort(claude, null), 'medium');
  assert.equal(resolveCodingReasoningEffort(claude, 'off'), 'off');

  const kimi = resolveReasoningControl({ providerType: 'moonshot', modelId: 'kimi-k2.6' });
  assert.equal(resolveCodingReasoningEffort(kimi, null), 'on');

  const fixed = resolveReasoningControl({ providerType: 'anthropic', modelId: 'claude-3-haiku' });
  assert.equal(resolveCodingReasoningEffort(fixed, null), null);
});

test('binary thinking models and fixed models do not masquerade as level controls', () => {
  const kimi = resolveReasoningControl({ providerType: 'moonshot', modelId: 'kimi-k2.6' });
  assert.equal(kimi.mode, 'binary');
  assert.equal(kimi.native_default, 'on');
  assert.deepEqual(kimi.values.map(item => item.value), ['off', 'on']);

  const fixed = resolveReasoningControl({ providerType: 'anthropic', modelId: 'claude-3-haiku' });
  assert.equal(fixed.mode, 'fixed');
  assert.deepEqual(fixed.values, []);
  assert.throws(() => validateReasoningEffort(fixed, 'high'), /does not support/i);
});

test('gpt-5.4+ tool-turn family carries tool_turn_effort=none and an honest note', () => {
  const family = resolveReasoningControl({ providerType: 'openai', modelId: 'gpt-5.6-sol' });
  assert.equal(family.tool_turn_effort, 'none');
  assert.match(family.note, /effort none/);
  assert.deepEqual(family.values.map(item => item.value), ['low', 'medium', 'high', 'xhigh']);

  const nonFamily = resolveReasoningControl({ providerType: 'openai', modelId: 'gpt-5.3-codex' });
  assert.equal(nonFamily.tool_turn_effort, undefined);
  assert.doesNotMatch(nonFamily.note, /effort none/);
});

test('the tool-turn family regex is byte-identical between packages/shared/reasoning-control.js and openai.js', () => {
  const shared = require('@memda/shared/reasoning-control');
  const { TOOL_TURN_REJECTS_REASONING_RE: sharedRe } = shared;
  const { TOOL_TURN_REJECTS_REASONING_RE: adapterRe } = require('../llm/openai');
  assert.ok(sharedRe instanceof RegExp);
  assert.ok(adapterRe instanceof RegExp);
  assert.equal(sharedRe.source, adapterRe.source);
  assert.equal(sharedRe.flags, adapterRe.flags);
});

test('route intersection keeps only overrides supported by every eligible route', () => {
  const direct = resolveReasoningControl({ providerType: 'openai', modelId: 'gpt-5.3-codex' });
  const gateway = { ...direct, values: direct.values.filter(item => item.value !== 'xhigh') };
  const combined = intersectReasoningControls([direct, gateway]);
  assert.deepEqual(combined.values.map(item => item.value), ['low', 'medium', 'high']);
  assert.equal(combined.route_coverage, 'all');

  const fixed = resolveReasoningControl({ providerType: 'mlx', modelId: 'local-model' });
  const unavailable = intersectReasoningControls([direct, fixed]);
  assert.equal(unavailable.mode, 'fixed');
  assert.deepEqual(unavailable.values, []);
});

test('tool_turn_effort survives intersection when every eligible route agrees', () => {
  const family = resolveReasoningControl({ providerType: 'openai', modelId: 'gpt-5.6-sol' });
  const familyGateway = resolveReasoningControl({ providerType: 'openai', modelId: 'gpt-5.4' });
  const combined = intersectReasoningControls([family, familyGateway]);
  assert.equal(combined.tool_turn_effort, 'none');

  const nonFamily = resolveReasoningControl({ providerType: 'openai', modelId: 'gpt-5.3-codex' });
  const mixed = intersectReasoningControls([family, nonFamily]);
  assert.equal(mixed.tool_turn_effort, undefined);
});
