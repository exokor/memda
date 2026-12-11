'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createAnthropicProvider } = require('../llm/anthropic');
const { classifyProviderError } = require('../llm/provider-error');

const recordedEvents = [
  {
    type: 'message_start',
    message: {
      id: 'msg_1',
      model: 'claude-opus-4-8',
      usage: { input_tokens: 10, cache_read_input_tokens: 4, cache_creation_input_tokens: 2 },
    },
  },
  { type: 'ping' },
  { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'reason' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'answer' } },
  { type: 'content_block_stop', index: 1 },
  { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'tool_1', name: 'read_file', input: {} } },
  { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"file_path":"README.md"}' } },
  { type: 'content_block_stop', index: 2 },
  { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 7 } },
  { type: 'message_stop' },
];

const READ_FILE_TOOL = {
  name: 'read_file',
  description: 'Read a file.',
  input_schema: { type: 'object' },
};

async function collect(iterable) {
  const out = [];
  for await (const event of iterable) out.push(event);
  return out;
}

function assertNormalized(events) {
  assert.deepEqual(events.map((event) => event.type), [
    'stream_open',
    'stream_ping',
    'reasoning_delta',
    'text_delta',
    'tool_input_delta',
    'tool_call',
    'finish',
  ]);
  assert.equal(events.find((event) => event.type === 'reasoning_delta').data.text, 'reason');
  assert.equal(events.find((event) => event.type === 'text_delta').data.text, 'answer');
  assert.deepEqual(events.find((event) => event.type === 'tool_call').data, {
    id: 'tool_1',
    name: 'read_file',
    input: { file_path: 'README.md' },
  });
  const finish = events.at(-1);
  assert.equal(finish.data.stopReason, 'tool_use');
  assert.deepEqual(finish.data.usage, {
    input: 16,
    output: 7,
    cacheRead: 4,
    cacheWrite: 2,
  });
}

function normalizedResponseFromEvents(events) {
  const text = events
    .filter((event) => event.type === 'text_delta')
    .map((event) => event.data.text)
    .join('');
  const toolCalls = events
    .filter((event) => event.type === 'tool_call')
    .map((event) => event.data);
  const finish = events.find((event) => event.type === 'finish');
  return {
    content: text || null,
    toolCalls,
    stopReason: finish?.data?.stopReason,
    usage: finish?.data?.usage,
    model: finish?.data?.model,
    provider: finish?.data?.provider,
  };
}

test('Anthropic SDK streaming emits normalized events before completion', async () => {
  let release;
  let request;
  const completed = new Promise((resolve) => { release = resolve; });
  const provider = createAnthropicProvider({
    apiKey: 'test-key',
    _client: {
      messages: {
        stream(opts) {
          request = opts;
          return {
            async *[Symbol.asyncIterator]() {
              yield recordedEvents[0];
              await completed;
              for (const event of recordedEvents.slice(1)) yield event;
            },
          };
        },
      },
    },
  });

  const iterator = provider.chatStream({
    model: 'claude-opus-5',
    messages: [{ role: 'user', content: 'work' }],
    tools: [READ_FILE_TOOL],
    reasoningEffort: 'xhigh',
  })[Symbol.asyncIterator]();
  const first = await iterator.next();
  assert.equal(first.value.type, 'stream_open', 'first native event arrives before provider completion');
  assert.equal(request.model, 'claude-opus-5');
  assert.deepEqual(request.thinking, { type: 'adaptive', display: 'summarized' });
  assert.deepEqual(request.output_config, { effort: 'xhigh' });
  release();
  const tail = [];
  for (;;) {
    const next = await iterator.next();
    if (next.done) break;
    tail.push(next.value);
  }
  assertNormalized([first.value, ...tail]);
});

test('Portkey SSE streaming normalizes the same event contract and disables hidden fetch retries', async () => {
  let fetchCalls = 0;
  let requestInit;
  const sse = recordedEvents.map((event) => `event: ${event.type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`).join('');
  const provider = createAnthropicProvider({
    apiKey: 'test-key',
    baseUrl: 'https://gateway.example.test',
    customHeaders: { 'x-portkey-api-key': 'test-portkey-key' },
    _fetch: async (_url, init) => {
      fetchCalls += 1;
      requestInit = init;
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });

  const events = await collect(provider.chatStream({
    model: 'claude-opus-4-8',
    messages: [{ role: 'user', content: 'work' }],
    tools: [READ_FILE_TOOL],
  }));

  assert.equal(fetchCalls, 1);
  assert.equal(JSON.parse(requestInit.body).stream, true);
  assertNormalized(events);
});

test('blocking and streaming Anthropic paths normalize the same completed response', async () => {
  const raw = {
    id: 'msg_1',
    model: 'claude-opus-4-8',
    content: [
      { type: 'text', text: 'answer' },
      { type: 'tool_use', id: 'tool_1', name: 'read_file', input: { file_path: 'README.md' } },
    ],
    stop_reason: 'tool_use',
    usage: {
      input_tokens: 10,
      output_tokens: 7,
      cache_read_input_tokens: 4,
      cache_creation_input_tokens: 2,
    },
  };
  const provider = createAnthropicProvider({
    apiKey: 'test-key',
    _client: {
      messages: {
        async create() { return raw; },
        stream() {
          return {
            async *[Symbol.asyncIterator]() {
              for (const event of recordedEvents) yield event;
            },
          };
        },
      },
    },
  });
  const request = {
    model: 'claude-opus-4-8',
    messages: [{ role: 'user', content: 'work' }],
    tools: [READ_FILE_TOOL],
  };
  const blocking = await provider.chat(request);
  const streaming = normalizedResponseFromEvents(await collect(provider.chatStream(request)));
  assert.deepEqual(streaming, {
    content: blocking.content,
    toolCalls: blocking.toolCalls,
    stopReason: blocking.stopReason,
    usage: blocking.usage,
    model: blocking.model,
    provider: blocking.provider,
  });
});

test('MEMDA_PROVIDER_STREAMING=0 removes the native stream capability', () => {
  const previous = process.env.MEMDA_PROVIDER_STREAMING;
  process.env.MEMDA_PROVIDER_STREAMING = '0';
  try {
    const provider = createAnthropicProvider({
      apiKey: 'test-key',
      _client: { messages: { create: async () => ({ content: [] }) } },
    });
    assert.equal(provider.capabilities.streaming, false);
    assert.equal(provider.chatStream, undefined);
  } finally {
    if (previous == null) delete process.env.MEMDA_PROVIDER_STREAMING;
    else process.env.MEMDA_PROVIDER_STREAMING = previous;
  }
});

test('Portkey streaming preserves the OAuth beta header', async () => {
  let requestInit;
  const provider = createAnthropicProvider({
    apiKey: 'test-key',
    baseUrl: 'https://gateway.example.test',
    customHeaders: {
      'x-portkey-api-key': 'test-portkey-key',
      authorization: 'Bearer sk-ant-oat01-test',
    },
    _fetch: async (_url, init) => {
      requestInit = init;
      return new Response(
        `data: ${JSON.stringify(recordedEvents[0])}\n\ndata: ${JSON.stringify(recordedEvents.at(-1))}\n\n`,
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    },
  });
  await collect(provider.chatStream({
    model: 'claude-opus-4-8',
    messages: [{ role: 'user', content: 'work' }],
  }));
  assert.match(requestInit.headers['anthropic-beta'], /oauth-2025-04-20/);
});

test('Anthropic stream error events reject with structured provider evidence', async () => {
  const provider = createAnthropicProvider({
    apiKey: 'test-key',
    _client: {
      messages: {
        stream() {
          return {
            async *[Symbol.asyncIterator]() {
              yield {
                type: 'error',
                error: { type: 'overloaded_error', message: 'Overloaded' },
              };
            },
          };
        },
      },
    },
  });
  await assert.rejects(
    collect(provider.chatStream({
      model: 'claude-opus-4-8',
      messages: [{ role: 'user', content: 'work' }],
    })),
    (error) => error.code === 'overloaded_error' && /Overloaded/.test(error.message),
  );
});

// The SSE `error` frame's structured body must survive as
// carried data (`error.error` / `error.responseBody`), not be flattened into
// prose. This payload has NO entry in PROVIDER_ERROR_SIGNATURES (the table
// has exactly one seeded signature: MODEL_REQUIRES_DATA_RETENTION) — its
// message text alone ("The requested resource could not be located.")
// contains none of classifyType's model-unavailable keywords. Only the
// structured `type: 'not_found_error'` field carries that information, and it
// only reaches the raw-text classifier if the adapter preserves the
// structured body instead of discarding it. This is the gap: it did not
// exist for the signature-matched entitlement case, which already
// classified correctly on message text alone.
test('stream error frame preserves the structured body (not just prose) for a NO-signature payload', async () => {
  const provider = createAnthropicProvider({
    apiKey: 'test-key',
    _client: {
      messages: {
        stream() {
          return {
            async *[Symbol.asyncIterator]() {
              yield {
                type: 'error',
                error: { type: 'not_found_error', message: 'The requested resource could not be located.' },
              };
            },
          };
        },
      },
    },
  });

  let caught;
  await assert.rejects(
    collect(provider.chatStream({
      model: 'claude-opus-4-8',
      messages: [{ role: 'user', content: 'work' }],
    })),
    (error) => { caught = error; return true; },
  );

  // The raw structured payload rides on a carried field, not on the
  // thrown error's primary message.
  assert.equal(caught.message, 'The requested resource could not be located.');
  assert.equal(caught.code, 'not_found_error');

  // The structured body is recoverable from the thrown error.
  assert.equal(caught.error?.type, 'not_found_error');
  assert.equal(caught.responseBody?.type, 'not_found_error');

  // The load-bearing assertion: with the structured body preserved,
  // classifyProviderError recovers 'model_unavailable' via the structural
  // `not_found_error` type (buildRawMessage pulls it out of `caught.error`,
  // no signature involved — PROVIDER_ERROR_SIGNATURES has no entry that
  // matches this message). Deleting `error.error`/`error.responseBody` below
  // reproduces the pre-fix adapter output and must NOT classify the same
  // way — that is what proves this change is load-bearing, not inert.
  const withStructure = classifyProviderError(caught, { provider: 'anthropic' });
  assert.equal(withStructure.type, 'model_unavailable');
  assert.equal(withStructure.signatureCode, '', 'must not be signature-matched — this proves the gap is NOT the entitlement case');

  const flattened = new Error(caught.message);
  flattened.code = caught.code;
  flattened.status = caught.status;
  const withoutStructure = classifyProviderError(flattened, { provider: 'anthropic' });
  assert.notEqual(withoutStructure.type, 'model_unavailable', 'the flattened shape must NOT recover the structural type');
});

test('Anthropic streaming retries one sampling-parameter rejection before output', async () => {
  let calls = 0;
  const requests = [];
  const provider = createAnthropicProvider({
    apiKey: 'test-key',
    _client: {
      messages: {
        stream(request) {
          calls += 1;
          requests.push(request);
          if (calls === 1) {
            const error = new Error('structured unsupported parameter');
            error.status = 400;
            error.providerError = {
              signatureCode: 'UNSUPPORTED_PARAMETER',
              parameter: 'temperature',
            };
            throw error;
          }
          return {
            async *[Symbol.asyncIterator]() {
              yield recordedEvents[0];
              yield recordedEvents.at(-1);
            },
          };
        },
      },
    },
  });

  const events = await collect(provider.chatStream({
    model: 'claude-opus-4-6',
    messages: [{ role: 'user', content: 'work' }],
    temperature: 0.3,
  }));

  assert.equal(calls, 2);
  assert.equal(requests[0].temperature, 0.3);
  assert.equal(requests[1].temperature, undefined);
  assert.equal(events[0].type, 'stream_open');
  assert.equal(events.at(-1).type, 'finish');
});

test('Anthropic streaming never retries generic sampling-parameter prose', async () => {
  let calls = 0;
  const provider = createAnthropicProvider({
    apiKey: 'test-key',
    _client: {
      messages: {
        stream() {
          calls += 1;
          throw Object.assign(new Error('temperature and top_p are unsupported'), { status: 400 });
        },
      },
    },
  });

  await assert.rejects(collect(provider.chatStream({
    model: 'claude-opus-4-6',
    messages: [{ role: 'user', content: 'work' }],
    temperature: 0.3,
  })), /temperature and top_p/);
  assert.equal(calls, 1);
});

test('Anthropic streaming never retries after provider output starts', async () => {
  let calls = 0;
  const provider = createAnthropicProvider({
    apiKey: 'test-key',
    _client: {
      messages: {
        stream() {
          calls += 1;
          return {
            async *[Symbol.asyncIterator]() {
              yield recordedEvents[0];
              throw new Error('`temperature` is deprecated for this model');
            },
          };
        },
      },
    },
  });

  await assert.rejects(
    collect(provider.chatStream({
      model: 'claude-opus-4-6',
      messages: [{ role: 'user', content: 'work' }],
      temperature: 0.3,
    })),
    /temperature.*deprecated/i,
  );
  assert.equal(calls, 1);
});

// Portkey requests carry the usage feature and role.
async function sentHeaders(customHeaders, context) {
  const { withUsageContext } = require('../llm/usage-accounting');
  let init;
  const provider = createAnthropicProvider({
    apiKey: 'test-key',
    baseUrl: 'https://gateway.example.test/v1',
    customHeaders,
    _fetch: async (_url, i) => {
      init = i;
      return new Response(JSON.stringify({ id: 'm', model: 'claude-opus-4-8', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  const run = () => provider.chat({ model: 'claude-opus-4-8', messages: [{ role: 'user', content: 'hi' }] });
  await (context ? withUsageContext(context, run) : run());
  return init.headers;
}

test('Portkey request carries stored metadata plus feature and role', async () => {
  const headers = await sentHeaders({ 'x-portkey-api-key': 'pk-test-0000', 'x-portkey-metadata': '{"env":"prod"}' }, { feature: 'knowledge-extraction', role: 'background' });
  assert.deepEqual(JSON.parse(headers['x-portkey-metadata']), { env: 'prod', feature: 'knowledge-extraction', role: 'background' });
});

test('a non-Portkey config gets no x-portkey-metadata header', async () => {
  const { withUsageContext } = require('../llm/usage-accounting');
  let init;
  const provider = createAnthropicProvider({
    apiKey: 'test-key',
    baseUrl: 'https://upstream.example.test',
    _fetch: async (_u, i) => { init = i; return new Response('{}', { status: 200 }); },
    _client: { messages: { create: async (_p, opts) => { init = { headers: opts?.headers || {} }; return { id: 'm', model: 'x', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }; } } },
  });
  await withUsageContext({ feature: 'knowledge-extraction', role: 'background' }, () => provider.chat({ model: 'claude-opus-4-8', messages: [{ role: 'user', content: 'hi' }] }));
  assert.equal(Object.keys(init.headers || {}).some((k) => k.toLowerCase() === 'x-portkey-metadata'), false);
});

test('the provider customHeaders object is not mutated', async () => {
  const custom = { 'x-portkey-api-key': 'pk-test-0000', 'x-portkey-metadata': '{"env":"prod"}' };
  const before = JSON.parse(JSON.stringify(custom));
  await sentHeaders(custom, { feature: 'think', role: 'background' });
  assert.deepEqual(custom, before);
});
