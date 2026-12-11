'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  applyProviderCompatibility,
  codingCapability,
  isReasoningModel,
  modelRejectsIsErrorField,
  stripIsErrorFields,
  usesMaxCompletionTokens,
} = require('../coding/provider-compat');
const { transformRequest } = require('../coding/provider-transform');

test('provider compatibility strips Kimi is_error fields from tool history', () => {
  const messages = [{
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: 'tc-1', content: 'failed', is_error: true }],
  }];

  const result = applyProviderCompatibility({ provider: 'openai', model: 'kimi-k2', messages }, {
    provider: 'openai',
    model: 'kimi-k2',
  });

  assert.equal(modelRejectsIsErrorField('kimi-k2'), true);
  assert.equal(result.request.messages[0].content[0].is_error, undefined);
  assert.match(result.warnings[0], /Stripped/);
});

test('provider compatibility maps GPT-5 max token field and strips reasoning tuning params', () => {
  const result = applyProviderCompatibility({
    provider: 'openai',
    model: 'gpt-5.5',
    messages: [{ role: 'user', content: 'hi' }],
    maxTokens: 1000,
    temperature: 0.7,
    top_p: 0.9,
  });

  assert.equal(isReasoningModel('gpt-5.5'), true);
  assert.equal(usesMaxCompletionTokens('gpt-5.5'), true);
  assert.equal(result.request.max_completion_tokens, 1000);
  assert.equal(result.request.temperature, undefined);
  assert.equal(result.request.top_p, undefined);
});

test('provider compatibility strips Anthropic sampling params for Claude 4.7+ models', () => {
  const result = applyProviderCompatibility({
    provider: 'anthropic',
    model: '@anthropic/claude-opus-4-7@default',
    messages: [{ role: 'user', content: 'hi' }],
    temperature: 0,
    top_p: 0.8,
    topK: 5,
  });

  assert.equal(result.request.temperature, undefined);
  assert.equal(result.request.top_p, undefined);
  assert.equal(result.request.topK, undefined);
  assert.match(result.warnings.join('\n'), /unsupported Anthropic model parameter/);
});

test('provider compatibility keeps Anthropic sampling params for models that still accept them', () => {
  const result = applyProviderCompatibility({
    provider: 'anthropic',
    model: 'claude-opus-4-6',
    messages: [{ role: 'user', content: 'hi' }],
    temperature: 0.2,
  });

  assert.equal(result.request.temperature, 0.2);
});

test('transformRequest applies compatibility without exposing provider-only fields', () => {
  const req = transformRequest({
    provider: { type: 'openai' },
    model: 'gpt-5.5',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    maxTokens: 42,
    temperature: 1,
  });

  assert.equal(req.max_completion_tokens, 42);
  assert.equal(req.temperature, undefined);
  assert.equal(req.compatibility, undefined);
});

test('provider compatibility preserves runtime tool executors while cloning schemas', () => {
  const execute = async () => ({ ok: true });
  const req = transformRequest({
    provider: { type: 'openai' },
    model: 'gpt-test',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{
      name: 'read_file',
      input_schema: { type: 'object', properties: { file_path: { type: 'string' } } },
      execute,
    }],
  });

  assert.equal(req.tools[0].execute, execute);
  assert.notEqual(req.tools[0].parameters, req.tools[0].input_schema);
});

test('codingCapability filters non-coding models', () => {
  assert.equal(codingCapability({ id: 'sora-2', supportsTools: false }).coding, false);
  assert.equal(codingCapability({ id: 'deepseek-v4-pro', supportsTools: true, streaming: true }, { enabled: true }).coding, true);
});

test('stripIsErrorFields returns number of stripped fields', () => {
  const messages = [{ content: [{ is_error: true }, { nested: { is_error: false } }] }];
  assert.equal(stripIsErrorFields(messages), 2);
  assert.equal(messages[0].content[0].is_error, undefined);
  assert.equal(messages[0].content[1].nested.is_error, undefined);
});
