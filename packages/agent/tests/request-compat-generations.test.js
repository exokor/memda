'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  anthropicModelRejectsSamplingParams,
  isAllowlistedAnthropicSamplingCompatibilityError,
  stripAnthropicUnsupportedParams,
} = require('../llm/request-compat');
const { parseClaudeModel, claudeAtLeast } = require('@memda/shared/reasoning-control');

const CASES = [
  ['claude-opus-4-6', false],
  ['claude-sonnet-4-6', false],
  ['claude-opus-4-7', true],
  ['anthropic/claude-opus-4-8', true],
  ['us.anthropic.claude-sonnet-5', true],
  ['claude-haiku-5-20260731', true],
  ['claude-fable-5', true],
  ['claude-opus-6', true],
];

test('sampling compatibility follows the shared Claude generation parser', () => {
  for (const [model, expected] of CASES) {
    const parsed = parseClaudeModel(model);
    assert.equal(
      anthropicModelRejectsSamplingParams(model),
      expected,
      model,
    );
    assert.equal(Boolean(parsed && claudeAtLeast(parsed, 4, 7)), expected, `${model} parity`);
  }
});

test('Claude 5 strips every unsupported sampling alias', () => {
  const result = stripAnthropicUnsupportedParams({
    model: 'claude-opus-5',
    temperature: 0.2,
    top_p: 0.8,
    topP: 0.7,
    top_k: 20,
    topK: 10,
    messages: [],
  });
  assert.deepEqual(result.request, { model: 'claude-opus-5', messages: [] });
  assert.deepEqual(result.warnings[0].keys, ['temperature', 'top_p', 'topP', 'top_k', 'topK']);
});

test('sampling compatibility requires exact provider, model, code, and parameter fields', () => {
  const structured = {
    providerError: {
      signatureCode: 'UNSUPPORTED_PARAMETER',
      parameter: 'temperature',
    },
  };
  assert.equal(isAllowlistedAnthropicSamplingCompatibilityError(structured, {
    provider: 'anthropic', model: 'claude-opus-4-6',
  }), true);
  assert.equal(isAllowlistedAnthropicSamplingCompatibilityError({
    ...structured,
    message: 'temperature and top_p are unsupported',
    providerError: { type: 'provider_rejected', status: 400 },
  }, { provider: 'anthropic', model: 'claude-opus-4-6' }), false,
  'free text never authorizes compatibility repair');
  assert.equal(isAllowlistedAnthropicSamplingCompatibilityError(structured, {
    provider: 'anthropic', model: 'mystery-model',
  }), false);
  assert.equal(isAllowlistedAnthropicSamplingCompatibilityError(structured, {
    provider: 'openai', model: 'claude-opus-4-6',
  }), false);
  assert.equal(isAllowlistedAnthropicSamplingCompatibilityError({
    providerError: { signatureCode: 'UNSUPPORTED_PARAMETER', parameter: 'system' },
  }, { provider: 'anthropic', model: 'claude-opus-4-6' }), false);
});
