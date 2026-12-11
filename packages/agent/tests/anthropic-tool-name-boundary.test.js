'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { CODING_TOOLS } = require('../coding-orchestrator');
const { createBrowserToolDefinitions } = require('../coding/browser/browser-tools');
const { createAnthropicProvider } = require('../llm/anthropic');
const { ANTHROPIC_TOOL_NAME_PATTERN } = require('../llm/tool-name-codec');

function productionCatalog() {
  return [...CODING_TOOLS, ...createBrowserToolDefinitions({ client: {} })]
    .map((item) => ({
      name: item.name,
      description: item.description,
      input_schema: structuredClone(item.input_schema),
    }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

async function collectWithFailure(iterable) {
  const events = [];
  let failure = null;
  try {
    for await (const event of iterable) events.push(event);
  } catch (error) {
    failure = error;
  }
  return { events, failure };
}

test('blocking Anthropic request encodes the exact production catalog and decodes the response', async () => {
  const tools = productionCatalog();
  assert.equal(tools.length, 41, 'fixture must stay pinned to the production tool catalog');
  const messages = [
    {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'old-browser-call', name: 'browser.attachExternal', input: { tab: 2 } }],
    },
    {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'old-browser-call', content: 'attached' }],
    },
    { role: 'user', content: 'Try the rubric again.' },
  ];
  const beforeTools = structuredClone(tools);
  const beforeMessages = structuredClone(messages);
  let providerCalls = 0;
  let wireRequest;
  const provider = createAnthropicProvider({
    apiKey: 'test-key',
    _client: {
      messages: {
        async create(request) {
          providerCalls += 1;
          wireRequest = request;
          // Respond with an ADVERTISED tool. The codec fails closed on a tool
          // name it never advertised, which is the correct contract — the model
          // must not be able to invoke something outside the catalog.
          return {
            id: 'msg-browser',
            model: request.model,
            content: [{
              type: 'tool_use',
              id: 'new-browser-call',
              name: request.tools.find((item) => item.description === beforeTools
                .find((source) => source.name === 'browser_attach_external').description).name,
              input: { tab: 3 },
            }],
            stop_reason: 'tool_use',
            usage: { input_tokens: 10, output_tokens: 2 },
          };
        },
      },
    },
  });

  const result = await provider.chat({ model: 'claude-opus-5', tools, messages });

  assert.equal(providerCalls, 1);
  assert.equal(wireRequest.tools.length, 41);
  for (const definition of wireRequest.tools) assert.match(definition.name, ANTHROPIC_TOOL_NAME_PATTERN);

  // The catalog must need NO aliasing at all. A tool registered as `browser.<op>`
  // would lean on the boundary alias as the only thing standing between an illegal
  // name and the wire. Registering legal names is the fix; the alias is the net.
  for (const definition of wireRequest.tools) {
    const source = beforeTools.find((item) => item.description === definition.description);
    assert.equal(definition.name, source.name,
      `production tool "${source.name}" had to be rewritten to reach the provider`);
  }

  // A non-conformant name surviving in message HISTORY is still aliased and
  // decoded round-trip — old transcripts outlive a rename.
  const legacyWireName = wireRequest.messages[0].content[0].name;
  assert.notEqual(legacyWireName, 'browser.attachExternal');
  assert.match(legacyWireName, ANTHROPIC_TOOL_NAME_PATTERN);
  assert.equal(result.toolCalls[0].name, 'browser_attach_external');
  assert.equal(result.providerHistory.content[0].name, 'browser_attach_external');
  assert.deepEqual(tools, beforeTools);
  assert.deepEqual(messages, beforeMessages);
});

test('gate: no production coding tool name requires a provider alias', () => {
  const offenders = productionCatalog()
    .map((tool, index) => ({ index, name: tool.name }))
    .filter((tool) => !ANTHROPIC_TOOL_NAME_PATTERN.test(tool.name));
  assert.deepEqual(offenders, [],
    'a tool name that violates the provider constraint must be fixed at its registration');
});

test('malformed Anthropic tool catalog fails locally with zero provider calls', async () => {
  let providerCalls = 0;
  const provider = createAnthropicProvider({
    apiKey: 'test-key',
    _client: { messages: { async create() { providerCalls += 1; return { content: [] }; } } },
  });

  await assert.rejects(
    provider.chat({
      model: 'claude-opus-5',
      messages: [{ role: 'user', content: 'work' }],
      tools: [{ name: 42, description: 'invalid', input_schema: { type: 'object' } }],
    }),
    (error) => error.code === 'MEMDA_PROVIDER_TOOL_NAME_INVARIANT'
      && error.providerError?.providerCalled === false,
  );
  assert.equal(providerCalls, 0);
});

test('streaming Anthropic request decodes the provider alias before executable tool events and replay capture', async () => {
  const tools = [{
    name: 'browser.attachExternal',
    description: 'Attach a browser tab.',
    input_schema: { type: 'object', properties: { tab: { type: 'integer' } } },
  }];
  let wireName;
  const provider = createAnthropicProvider({
    apiKey: 'test-key',
    _client: {
      messages: {
        stream(request) {
          wireName = request.tools[0].name;
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: 'message_start', message: { id: 'msg-stream', model: request.model, usage: {} } };
              yield { type: 'content_block_start', index: 0, content_block: {
                type: 'tool_use', id: 'browser-call', name: wireName, input: {},
              } };
              yield { type: 'content_block_delta', index: 0, delta: {
                type: 'input_json_delta', partial_json: '{"tab":7}',
              } };
              yield { type: 'content_block_stop', index: 0 };
              yield { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 1 } };
              yield { type: 'message_stop' };
            },
          };
        },
      },
    },
  });

  const events = [];
  for await (const event of provider.chatStream({
    model: 'claude-opus-5',
    messages: [{ role: 'user', content: 'attach it' }],
    tools,
  })) events.push(event);

  assert.match(wireName, ANTHROPIC_TOOL_NAME_PATTERN);
  assert.notEqual(wireName, 'browser.attachExternal');
  assert.equal(events.find((event) => event.type === 'tool_call').data.name, 'browser.attachExternal');
  assert.equal(events.find((event) => event.type === 'finish')
    .data.response.providerHistory.content[0].name, 'browser.attachExternal');
});

test('unknown streaming provider alias fails before emitting an executable tool event', async () => {
  const provider = createAnthropicProvider({
    apiKey: 'test-key',
    _client: {
      messages: {
        stream(request) {
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: 'message_start', message: { id: 'msg-unknown', model: request.model, usage: {} } };
              yield { type: 'content_block_start', index: 0, content_block: {
                type: 'tool_use', id: 'unknown-call', name: 'undeclared_wire_tool', input: {},
              } };
              yield { type: 'content_block_stop', index: 0 };
            },
          };
        },
      },
    },
  });

  const result = await collectWithFailure(provider.chatStream({
    model: 'claude-opus-5',
    messages: [{ role: 'user', content: 'work' }],
    tools: [{ name: 'read_file', description: 'Read', input_schema: { type: 'object' } }],
  }));

  assert.ok(result.failure);
  assert.equal(result.failure.code, 'MEMDA_PROVIDER_TOOL_NAME_INVARIANT');
  assert.equal(result.failure.providerError?.responseInvariant, true);
  assert.equal(result.failure.providerError?.toolExecutionAllowed, false);
  assert.equal(result.events.some((event) => event.type === 'tool_call'), false);
});

test('stream finalization cannot persist a wire alias when content_block_stop is missing', async () => {
  const provider = createAnthropicProvider({
    apiKey: 'test-key',
    _client: {
      messages: {
        stream(request) {
          const wireName = request.tools[0].name;
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: 'message_start', message: { id: 'msg-incomplete', model: request.model, usage: {} } };
              yield { type: 'content_block_start', index: 0, content_block: {
                type: 'tool_use', id: 'incomplete-call', name: wireName, input: { tab: 9 },
              } };
              yield { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 1 } };
              yield { type: 'message_stop' };
            },
          };
        },
      },
    },
  });

  const result = await collectWithFailure(provider.chatStream({
    model: 'claude-opus-5',
    messages: [{ role: 'user', content: 'attach it' }],
    tools: [{
      name: 'browser.attachExternal',
      description: 'Attach a browser tab.',
      input_schema: { type: 'object' },
    }],
  }));

  assert.equal(result.failure, null);
  assert.equal(result.events.some((event) => event.type === 'tool_call'), false);
  assert.equal(result.events.find((event) => event.type === 'finish')
    .data.response.providerHistory.content[0].name, 'browser.attachExternal');
});
