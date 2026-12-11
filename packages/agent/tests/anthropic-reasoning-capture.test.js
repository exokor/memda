'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAnthropicProvider, normalizeAnthropicStream } = require('../llm/anthropic');
const { streamFromChat } = require('../coding/stream-processor');
const { assistantMessageFromResponse } = require('../coding/model-message');
const { toWireMessages } = require('../llm/message-guard');

async function eventsFor(content, capture) {
  const old = process.env.MEMDA_REASONING_CAPTURE;
  process.env.MEMDA_REASONING_CAPTURE = capture;
  try {
    const provider = createAnthropicProvider({
      apiKey: 'test',
      _client: { messages: { create: async () => ({
        id: 'msg-1', model: 'claude-test', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 }, content,
      }) } },
    });
    const tools = [...new Set(content
      .filter((block) => block?.type === 'tool_use' && typeof block.name === 'string' && block.name)
      .map((block) => block.name))]
      .map((name) => ({ name, description: `Fixture tool ${name}`, input_schema: { type: 'object' } }));
    const out = [];
    for await (const event of streamFromChat(provider, {
      model: 'claude-test', messages: [{ role: 'user', content: 'test' }], tools,
    })) out.push(event);
    return out;
  } finally {
    if (old === undefined) delete process.env.MEMDA_REASONING_CAPTURE;
    else process.env.MEMDA_REASONING_CAPTURE = old;
  }
}

test('blocking Anthropic thinking is synthesized before text', async () => {
  const events = await eventsFor([
    { type: 'thinking', thinking: 'private reasoning' },
    { type: 'text', text: 'public answer' },
  ], '1');
  assert.deepEqual(events.map((event) => event.type), ['reasoning_delta', 'text_delta', 'finish']);
  assert.equal(events[0].data.text, 'private reasoning');
  assert.equal(events[0].visibility, 'raw');
  assert.equal(events[0].data.visibility, 'raw');
  assert.equal(events[0].sectionId, events[0].data.sectionId);
});

test('redacted thinking emits only a marker and never provider content', async () => {
  const events = await eventsFor([
    { type: 'redacted_thinking', data: 'must-not-leak' },
    { type: 'text', text: 'answer' },
  ], '1');
  assert.equal(events[0].type, 'reasoning_state');
  assert.equal(events[0].visibility, 'redacted');
  assert.equal(events[0].data.visibility, 'redacted');
  assert.equal(events[0].data.text, '');
  assert.equal(events[0].data.redacted, true);
  assert.doesNotMatch(JSON.stringify(events.filter((event) => event.type === 'reasoning_delta')), /must-not-leak/);
});

test('reasoning capture kill switch suppresses thinking and redacted markers', async () => {
  const events = await eventsFor([
    { type: 'thinking', thinking: 'hidden' },
    { type: 'redacted_thinking', data: 'secret' },
    { type: 'text', text: 'answer' },
  ], '0');
  assert.deepEqual(events.map((event) => event.type), ['text_delta', 'finish']);
});

test('blocking Anthropic responses preserve signed native blocks for same-provider replay', async () => {
  const nativeContent = [
    { type: 'thinking', thinking: 'private reasoning', signature: 'signed-reasoning' },
    { type: 'text', text: 'I will inspect it.' },
    { type: 'tool_use', id: 'tool-1', name: 'read_file', input: { path: 'README.md' } },
  ];
  const events = await eventsFor(nativeContent, '1');
  const response = events.at(-1).data.response;

  assert.equal(response.providerHistory.provider, 'anthropic');
  assert.equal(response.providerHistory.schemaVersion, 1);
  assert.equal(typeof response.providerHistory.codecVersion, 'string');
  assert.deepEqual(response.providerHistory.content, nativeContent);
  assert.deepEqual(response.providerHistory.diagnostics, []);

  const message = assistantMessageFromResponse(response);
  assert.equal(message._memdaProviderHistory.provider, 'anthropic');
  assert.equal(message._memdaProviderHistory.schemaVersion, 1);
  assert.equal(message._memdaProviderHistory.codecVersion, response.providerHistory.codecVersion);
  assert.deepEqual(message._memdaProviderHistory.diagnostics, []);
  assert.deepEqual(toWireMessages([message], { provider: 'anthropic' }), [{
    role: 'assistant',
    content: nativeContent,
  }]);
});

test('streaming Anthropic responses reconstruct thinking signatures and ordered native blocks', async () => {
  async function* rawEvents() {
    yield {
      type: 'message_start',
      message: { id: 'msg-stream', model: 'claude-test', usage: { input_tokens: 2 } },
    };
    yield {
      type: 'content_block_start', index: 0,
      content_block: { type: 'thinking', thinking: '', signature: '' },
    };
    yield { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'step one' } };
    yield { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'signed-stream' } };
    yield { type: 'content_block_stop', index: 0 };
    yield { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } };
    yield { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'answer' } };
    yield { type: 'content_block_stop', index: 1 };
    yield {
      type: 'content_block_start', index: 2,
      content_block: { type: 'tool_use', id: 'tool-stream', name: 'run_shell', input: {} },
    };
    yield { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"command":"pwd"}' } };
    yield { type: 'content_block_stop', index: 2 };
    yield { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 7 } };
    yield { type: 'message_stop' };
  }

  const events = [];
  for await (const event of normalizeAnthropicStream(rawEvents(), { model: 'claude-test', startedAt: Date.now() })) {
    events.push(event);
  }

  const artifact = events.at(-1).data.response.providerHistory;
  assert.equal(artifact.provider, 'anthropic');
  assert.equal(artifact.schemaVersion, 1);
  assert.equal(typeof artifact.codecVersion, 'string');
  assert.deepEqual(artifact.content, [
    { type: 'thinking', thinking: 'step one', signature: 'signed-stream' },
    { type: 'text', text: 'answer' },
    { type: 'tool_use', id: 'tool-stream', name: 'run_shell', input: { command: 'pwd' } },
  ]);
  assert.deepEqual(artifact.diagnostics, []);
});

test('streaming Anthropic capture omits signature-only empty thinking before tool replay', async () => {
  async function* rawEvents() {
    yield {
      type: 'message_start',
      message: { id: 'msg-empty-thinking', model: 'claude-test' },
    };
    yield {
      type: 'content_block_start', index: 0,
      content_block: { type: 'thinking', thinking: '', signature: '' },
    };
    yield {
      type: 'content_block_delta', index: 0,
      delta: { type: 'signature_delta', signature: 'signature-without-thinking' },
    };
    yield { type: 'content_block_stop', index: 0 };
    yield {
      type: 'content_block_start', index: 1,
      content_block: { type: 'tool_use', id: 'tool-1', name: 'run_shell', input: {} },
    };
    yield {
      type: 'content_block_delta', index: 1,
      delta: { type: 'input_json_delta', partial_json: '{"command":"pwd"}' },
    };
    yield { type: 'content_block_stop', index: 1 };
    yield { type: 'message_delta', delta: { stop_reason: 'tool_use' } };
    yield { type: 'message_stop' };
  }

  const events = [];
  for await (const event of normalizeAnthropicStream(rawEvents(), { model: 'claude-test' })) {
    events.push(event);
  }

  assert.deepEqual(events.at(-1).data.response.providerHistory.content, [
    { type: 'tool_use', id: 'tool-1', name: 'run_shell', input: { command: 'pwd' } },
  ]);
  assert.deepEqual(events.at(-1).data.response.providerHistory.diagnostics, [
    { code: 'anthropic.empty_thinking', count: 1 },
  ]);
});

test('redacted Anthropic thinking remains replayable without becoming display reasoning', async () => {
  const events = await eventsFor([
    { type: 'redacted_thinking', data: 'opaque-provider-state' },
    { type: 'text', text: 'answer' },
  ], '1');

  const artifact = events.at(-1).data.response.providerHistory;
  assert.equal(artifact.provider, 'anthropic');
  assert.equal(artifact.schemaVersion, 1);
  assert.equal(typeof artifact.codecVersion, 'string');
  assert.deepEqual(artifact.content, [
    { type: 'redacted_thinking', data: 'opaque-provider-state' },
    { type: 'text', text: 'answer' },
  ]);
  assert.deepEqual(artifact.diagnostics, []);
  assert.doesNotMatch(
    JSON.stringify(events.filter((event) => event.type === 'reasoning_delta')),
    /opaque-provider-state/,
  );
});

test('blocking Anthropic capture rejects a malformed raw action before returning provider history', async () => {
  let upstreamCalls = 0;
  const provider = createAnthropicProvider({
    apiKey: 'test',
    _client: { messages: { create: async () => {
      upstreamCalls += 1;
      return {
        id: 'msg-malformed', model: 'claude-test', stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: '', name: 'run_shell', input: [] }],
      };
    } } },
  });

  await assert.rejects(
    () => provider.chat({
      model: 'claude-test',
      messages: [{ role: 'user', content: 'test' }],
      tools: [{ name: 'run_shell', description: 'Run shell', input_schema: { type: 'object' } }],
    }),
    (error) => error.code === 'MEMDA_REPLAY_REQUEST_INVARIANT'
      && error.providerError?.type === 'request_invariant'
      && error.replayInvariant?.code === 'ANTHROPIC_TOOL_USE_ID_REQUIRED',
  );
  assert.equal(upstreamCalls, 1, 'the invalid response is rejected at capture, before persistence');
});

test('streaming Anthropic capture rejects a malformed raw action at finish', async () => {
  async function* rawEvents() {
    yield { type: 'message_start', message: { id: 'msg-malformed-stream', model: 'claude-test' } };
    yield {
      type: 'content_block_start', index: 0,
      content_block: { type: 'tool_use', id: '', name: 'run_shell', input: [] },
    };
    yield { type: 'content_block_stop', index: 0 };
    yield { type: 'message_stop' };
  }

  await assert.rejects(
    async () => {
      for await (const _event of normalizeAnthropicStream(rawEvents(), { model: 'claude-test' })) {
        // Drain through message_stop so capture validation runs.
      }
    },
    (error) => error.code === 'MEMDA_REPLAY_REQUEST_INVARIANT'
      && error.replayInvariant?.code === 'ANTHROPIC_TOOL_USE_ID_REQUIRED',
  );
});
