'use strict';

const crypto = require('node:crypto');
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  ANTHROPIC_TOOL_NAME_PATTERN,
  createAnthropicToolNameCodec,
} = require('../llm/tool-name-codec');

function expectedAlias(name) {
  const digest = crypto.createHash('sha256').update(name, 'utf8').digest('hex').slice(0, 16);
  const stem = String(name)
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 105) || 'tool';
  return `memda_${stem}_${digest}`;
}

function tool(name) {
  return { name, description: `Tool ${name}`, input_schema: { type: 'object' } };
}

test('valid Anthropic tool names remain byte-identical and inputs are immutable', () => {
  const tools = [tool('read_file'), tool('Search-2')];
  const messages = [{
    role: 'assistant',
    content: [{ type: 'tool_use', id: 'tool-1', name: 'read_file', input: { path: 'README.md' } }],
  }];
  const beforeTools = structuredClone(tools);
  const beforeMessages = structuredClone(messages);

  const codec = createAnthropicToolNameCodec({ tools, messages });
  const encodedTools = codec.encodeTools(tools);
  const encodedMessages = codec.encodeMessages(messages);

  assert.deepEqual(encodedTools.map((item) => item.name), ['read_file', 'Search-2']);
  assert.equal(encodedMessages[0].content[0].name, 'read_file');
  assert.deepEqual(tools, beforeTools);
  assert.deepEqual(messages, beforeMessages);
  assert.notStrictEqual(encodedTools, tools);
  assert.notStrictEqual(encodedTools[0], tools[0]);
  assert.notStrictEqual(encodedMessages[0], messages[0]);
  assert.notStrictEqual(encodedMessages[0].content[0], messages[0].content[0]);
});

test('invalid internal names receive deterministic provider-valid aliases shared by definitions and history', () => {
  const internalName = 'browser.attachExternal';
  const tools = [tool(internalName)];
  const messages = [{
    role: 'assistant',
    content: [{ type: 'tool_use', id: 'tool-1', name: internalName, input: { tab: 3 } }],
  }];

  const first = createAnthropicToolNameCodec({ tools, messages });
  const second = createAnthropicToolNameCodec({ tools: [...tools].reverse(), messages });
  const wireName = first.encodeTools(tools)[0].name;

  assert.equal(wireName, expectedAlias(internalName));
  assert.match(wireName, ANTHROPIC_TOOL_NAME_PATTERN);
  assert.equal(first.encodeMessages(messages)[0].content[0].name, wireName);
  assert.equal(second.encodeTools(tools)[0].name, wireName, 'alias must not depend on catalog order');
  assert.deepEqual(first.aliases, [{ internalName, wireName, advertised: true }]);
  assert.ok(Object.isFrozen(first.aliases));
  assert.ok(Object.isFrozen(first.aliases[0]));
});

test('Unicode, whitespace, and oversized internal names always encode within the Anthropic grammar', () => {
  const names = ['浏览器.连接', 'two words', `browser.${'x'.repeat(240)}`];
  const codec = createAnthropicToolNameCodec({ tools: names.map(tool), messages: [] });
  const encoded = codec.encodeTools(names.map(tool));

  assert.equal(encoded.length, names.length);
  for (const item of encoded) {
    assert.match(item.name, ANTHROPIC_TOOL_NAME_PATTERN);
    assert.ok(item.name.length <= 128);
  }
});

test('response decoding restores only currently advertised canonical tool names', () => {
  const advertised = 'browser.attachExternal';
  const historicalOnly = 'browser.readText';
  const codec = createAnthropicToolNameCodec({
    tools: [tool(advertised)],
    messages: [{
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'old-call', name: historicalOnly, input: {} }],
    }],
  });
  const advertisedWire = codec.encodeTools([tool(advertised)])[0].name;
  const historicalWire = codec.encodeMessages([{
    role: 'assistant',
    content: [{ type: 'tool_use', id: 'old-call', name: historicalOnly, input: {} }],
  }])[0].content[0].name;
  const response = [{ type: 'tool_use', id: 'new-call', name: advertisedWire, input: { tab: 4 } }];
  const before = structuredClone(response);

  assert.deepEqual(codec.decodeResponseContent(response), [
    { type: 'tool_use', id: 'new-call', name: advertised, input: { tab: 4 } },
  ]);
  assert.deepEqual(response, before);
  assert.throws(
    () => codec.decodeResponseName(historicalWire),
    (error) => error.code === 'MEMDA_PROVIDER_TOOL_NAME_INVARIANT'
      && error.providerError?.type === 'request_invariant'
      && error.providerError?.responseInvariant === true
      && error.providerError?.providerCalled === true
      && error.providerError?.toolExecutionAllowed === false,
  );
  assert.throws(
    () => codec.decodeResponseName('undeclared_wire_tool'),
    (error) => error.providerError?.responseInvariant === true
      && error.providerError?.retryAllowed === false,
  );
});

test('empty, non-string, and duplicate advertised names fail before provider I/O', () => {
  for (const tools of [
    [tool('')],
    [{ name: 42, input_schema: { type: 'object' } }],
    [tool('read_file'), tool('read_file')],
  ]) {
    assert.throws(
      () => createAnthropicToolNameCodec({ tools, messages: [] }),
      (error) => error.code === 'MEMDA_PROVIDER_TOOL_NAME_INVARIANT'
        && error.providerError?.type === 'request_invariant'
        && error.providerError?.providerCalled === false
        && error.providerError?.toolExecutionAllowed === false
        && error.providerError?.retryAllowed === false,
    );
  }
});

test('a generated alias collision with an existing valid name fails closed', () => {
  const invalidName = 'browser.attachExternal';
  const collision = expectedAlias(invalidName);

  assert.match(collision, ANTHROPIC_TOOL_NAME_PATTERN);
  assert.throws(
    () => createAnthropicToolNameCodec({
      tools: [tool(invalidName), tool(collision)],
      messages: [],
    }),
    (error) => error.code === 'MEMDA_PROVIDER_TOOL_NAME_INVARIANT'
      && error.providerError?.requestValidation?.code === 'ANTHROPIC_TOOL_NAME_COLLISION',
  );
});
