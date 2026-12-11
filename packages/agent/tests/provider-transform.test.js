'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizeMessagesForProvider,
  normalizeToolsForProvider,
  normalizeResponse,
  transformRequest,
} = require('../coding/provider-transform');
const { assertProviderMessages, assertToolPairing } = require('../llm/message-guard');

test('canonical tool history remains strict-guard valid for every OpenAI-style provider', () => {
  const history = [
    { role: 'user', content: 'read x' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'call_read', name: 'read_file', input: { path: 'x' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_read', content: 'contents' }] },
  ];
  const original = structuredClone(history);
  for (const provider of ['openai', 'deepseek', 'moonshot', 'zai', 'lmstudio', 'ollama', 'mlx']) {
    const request = transformRequest({ provider: { type: provider }, model: 'test-model', messages: history, tools: [] });
    assert.doesNotThrow(() => assertProviderMessages(request.messages, { provider, model: 'test-model' }), provider);
    assert.doesNotThrow(() => assertToolPairing(request.messages, { provider, strict: true }), provider);
    assert.equal(request.messages[2].role, 'user', provider);
    assert.equal(request.messages[2].content[0].tool_use_id, 'call_read', provider);
  }
  assert.deepEqual(history, original);
});

test('provider transform fills empty OpenAI-style messages while preserving canonical tool results', () => {
  const messages = normalizeMessagesForProvider([
    { role: 'user', content: '' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'tc-1', name: 'read_file', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc-1', content: 'ok' }] },
  ], { provider: 'deepseek' });

  assert.equal(messages[0].content, '[empty]');
  assert.equal(messages[2].role, 'user');
  assert.deepEqual(messages[2].content, [{ type: 'tool_result', tool_use_id: 'tc-1', content: 'ok' }]);
});

test('provider transform preserves real DeepSeek assistant reasoning without fabricating blanks', () => {
  const messages = normalizeMessagesForProvider([
    { role: 'user', content: 'inspect files' },
    {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'I need the file list first.' },
        { type: 'tool_use', id: 'tc-1', name: 'glob', input: { pattern: '**/*' } },
      ],
    },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc-1', content: 'index.html' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Next step.' }] },
  ], { provider: 'deepseek' });

  assert.equal(messages[1].content[0].type, 'reasoning');
  assert.equal(messages[1].content[0].text, 'I need the file list first.');
  assert.deepEqual(messages[3].content, [{ type: 'text', text: 'Next step.' }]);
});

test('provider transform never merges distinct provider-native replay turns', () => {
  const messages = normalizeMessagesForProvider([
    {
      role: 'assistant',
      content: 'first',
      _memdaProviderHistory: {
        provider: 'anthropic',
        content: [{ type: 'thinking', thinking: 'one', signature: 'sig-one' }, { type: 'text', text: 'first' }],
      },
    },
    {
      role: 'assistant',
      content: 'second',
      _memdaProviderHistory: {
        provider: 'anthropic',
        content: [{ type: 'thinking', thinking: 'two', signature: 'sig-two' }, { type: 'text', text: 'second' }],
      },
    },
  ], { provider: 'anthropic' });

  assert.equal(messages.length, 2);
  assert.equal(messages[0]._memdaProviderHistory.content[0].signature, 'sig-one');
  assert.equal(messages[1]._memdaProviderHistory.content[0].signature, 'sig-two');
});

test('provider transform preserves OpenAI-style assistant tool calls without blank reasoning', () => {
  const messages = normalizeMessagesForProvider([
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'tc-1', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
    },
  ], { provider: 'deepseek' });

  assert.deepEqual(messages[0].tool_calls, [{ id: 'tc-1', type: 'function', function: { name: 'read_file', arguments: '{}' } }]);
  assert.equal(messages[0].content, '');
});

test('provider transform maps tool schemas for Anthropic and OpenAI-compatible providers', () => {
  const tool = { name: 'x', description: 'test', parameters: { type: 'object', properties: {} } };
  const anthropic = normalizeToolsForProvider([tool], { provider: 'anthropic' });
  assert.equal(anthropic[0].input_schema.type, 'object');
  assert.equal(anthropic[0].parameters, undefined);

  const openai = normalizeToolsForProvider([{ name: 'y', input_schema: { type: 'object', properties: {} } }], { provider: 'openai' });
  assert.equal(openai[0].parameters.type, 'object');

  const moonshot = normalizeToolsForProvider([{ name: 'z', input_schema: { type: 'object', properties: {} } }], { provider: 'moonshot' });
  assert.equal(moonshot[0].parameters.type, 'object');
});

test('provider transform inserts synthetic no-op tool for empty OpenAI-style tool lists', () => {
  const tools = normalizeToolsForProvider([], { provider: 'deepseek', allowSyntheticNoop: true });
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, 'noop');
  assert.equal(tools[0]._synthetic, true);

  assert.deepEqual(normalizeToolsForProvider([], { provider: 'deepseek' }), []);
});

test('provider transform treats Moonshot/Kimi as OpenAI-compatible', () => {
  const messages = normalizeMessagesForProvider([
    { role: 'user', content: '' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'tc-1', name: 'read_file', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc-1', content: 'ok' }] },
  ], { provider: 'moonshot' });

  assert.equal(messages[0].content, '[empty]');
  assert.equal(messages[2].role, 'user');
  assert.equal(messages[2].content[0].type, 'tool_result');
});

test('normalizeResponse standardizes provider metadata and tool call shape', () => {
  const response = normalizeResponse({
    content: 'done',
    toolCalls: [{ toolCallId: 'abc', tool: 'read_file', arguments: { file_path: 'a' } }],
  }, { provider: { type: 'deepseek' }, model: 'deepseek-v4-pro' });

  assert.equal(response.provider, 'deepseek');
  assert.equal(response.model, 'deepseek-v4-pro');
  assert.equal(response.toolCalls[0].id, 'abc');
  assert.equal(response.toolCalls[0].name, 'read_file');
});

test('transformRequest returns provider-ready messages and tools', () => {
  const req = transformRequest({
    provider: { type: 'openai' },
    model: 'gpt-test',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 'read_file', input_schema: { type: 'object', properties: {} } }],
  });

  assert.equal(req.provider, 'openai');
  assert.equal(req.messages[0].content, 'hi');
  assert.equal(req.tools[0].parameters.type, 'object');
});

test('transformRequest only adds synthetic no-op after tool history', () => {
  const withoutHistory = transformRequest({
    provider: { type: 'openai' },
    model: 'gpt-test',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
  });
  assert.deepEqual(withoutHistory.tools, []);

  const withHistory = transformRequest({
    provider: { type: 'openai' },
    model: 'gpt-test',
    messages: [
      { role: 'assistant', content: '', tool_calls: [{ id: 'tc-1', function: { name: 'x', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'tc-1', content: 'ok' },
    ],
    tools: [],
  });
  assert.equal(withHistory.tools[0].name, 'noop');
});
