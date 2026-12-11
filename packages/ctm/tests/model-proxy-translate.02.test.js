'use strict';
// Translation fixture suite for both client faces. Assertions are on the exact
// upstream chat/completions body and the exact SSE event sequence, using
// invented fixtures under tests/fixtures/model-proxy/ (the captured originals were removed by the privacy scrub).
//
// Pure unit-level: no real network/port binding here (the query-string-routing /
// unknown-path-404 dispatcher scenario needs a real listening proxy, so it lives
// separately in tests-e2e/model-proxy-routing.test.js).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const chatUpstream = require('../lib/model-proxy/chat-upstream');
const routesMod = require('../lib/model-proxy/routes');
// The pure collaboration codec -- readable agent messages, declaration collection
// and the one translated function-call constructor.
const codec = require('../lib/model-proxy/collaboration-codec');
// The telemetry log line, which lives behind the proxy entrypoint, is unit-asserted.
const proxy = require('../oauth-proxy');
const FIXTURES = path.join(__dirname, 'fixtures', 'model-proxy');
function loadFixture(name) {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8'));
}
function makeRoute(overrides) {
  return Object.assign(
    {
      alias: 'test-route',
      upstreamApis: ['openai-chat'],
      baseUrl: 'http://127.0.0.1:1/v1',
      headers: {},
      caPem: null,
      maxOutputTokens: 16384,
      reasoningField: 'reasoning',
      reasoningParams: {
        low: { reasoning_effort: 'low' },
        medium: { reasoning_effort: 'medium' },
        xhigh: { reasoning_effort: 'xhigh' },
        off: {},
      },
    },
    overrides,
  );
}
// ── Chat response -> Anthropic Messages response ────────────────────

describe('chat response -> Anthropic Messages', () => {
  it('maps reasoning/content/tool_calls/finish_reason/usage', () => {
    const chatJson = {
      id: 'chatcmpl-1',
      model: 'm',
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            reasoning: 'thinking out loud',
            content: 'here is the answer',
            tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'Bash', arguments: '{"command":"ls"}' } }],
          },
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    };
    const anthropic = chatUpstream.chatResponseToAnthropic(chatJson, { model: 'claude-x', route: makeRoute() });
    assert.equal(anthropic.role, 'assistant');
    assert.equal(anthropic.stop_reason, 'tool_use');
    // Usage is now Anthropic-shaped via chatUsageToAnthropic (cache
    // fields always present, netted out of input_tokens when cached).
    assert.deepEqual(anthropic.usage, {
      input_tokens: 10,
      output_tokens: 5,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    });
    assert.equal(anthropic.content[0].type, 'thinking');
    assert.equal(anthropic.content[0].thinking, 'thinking out loud');
    assert.equal(anthropic.content[1].type, 'text');
    assert.equal(anthropic.content[1].text, 'here is the answer');
    assert.equal(anthropic.content[2].type, 'tool_use');
    assert.equal(anthropic.content[2].name, 'Bash');
    assert.deepEqual(anthropic.content[2].input, { command: 'ls' });
  });

  it('maps finish_reason stop -> end_turn and length -> max_tokens', () => {
    const make = (finish_reason) => ({ choices: [{ finish_reason, message: { content: 'x' } }], usage: {} });
    assert.equal(chatUpstream.chatResponseToAnthropic(make('stop'), {}).stop_reason, 'end_turn');
    assert.equal(chatUpstream.chatResponseToAnthropic(make('length'), {}).stop_reason, 'max_tokens');
  });
});
// ── streaming: Anthropic SSE event sequence ─────────────────────────

describe('streaming — Anthropic Messages SSE event sequence', () => {
  it('emits message_start, content_block_start/delta/stop per block, message_delta, message_stop, in order', () => {
    const transformer = new chatUpstream.ChatDeltaToAnthropicSse({ model: 'claude-x', route: makeRoute() });
    const allFrames = [];
    const push = (chunk) => allFrames.push(...transformer.onChunk(chunk));

    push({ choices: [{ delta: { role: 'assistant' } }] });
    push({ choices: [{ delta: { content: 'Hello' } }] });
    push({ choices: [{ delta: { content: ' world' } }] });
    push({
      choices: [
        {
          delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'Bash', arguments: '' } }] },
        },
      ],
    });
    push({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"cmd":"ls"}' } }] } }] });
    push({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 3, completion_tokens: 7 } });
    // message_delta/message_stop only come from end() now (never from
    // onChunk), so a trailing usage-only chunk can still be recorded first.
    allFrames.push(...transformer.end());

    const events = allFrames.map((f) => f.match(/^event: (\S+)/m)[1]);
    assert.deepEqual(events, [
      'message_start',
      'content_block_start', // text block index 0
      'content_block_delta', // "Hello"
      'content_block_delta', // " world"
      'content_block_stop', // close text block (switching to tool_use)
      'content_block_start', // tool_use block index 1
      'content_block_delta', // input_json_delta
      'content_block_stop', // close tool_use block at finish
      'message_delta',
      'message_stop',
    ]);

    const dataOf = (frame) => JSON.parse(frame.match(/^data: (.*)$/m)[1]);
    const messageDeltaFrame = allFrames[events.lastIndexOf('message_delta')];
    const messageDeltaData = dataOf(messageDeltaFrame);
    assert.equal(messageDeltaData.delta.stop_reason, 'tool_use');
    assert.deepEqual(messageDeltaData.usage, {
      input_tokens: 3,
      output_tokens: 7,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    });

    const firstDelta = dataOf(allFrames[2]);
    assert.equal(firstDelta.delta.type, 'text_delta');
    assert.equal(firstDelta.delta.text, 'Hello');
  });
});
// ── Unconfigured reasoning field detection + delta-key telemetry ──

describe('reasoning field detection — GLM reasoning_content streams as thinking', () => {
  const reasonChunks = () => ([
    { choices: [{ delta: { reasoning_content: 'a' } }] },
    { choices: [{ delta: { reasoning_content: 'b' } }] },
    { choices: [{ delta: { content: 'x' } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
  ]);

  const parseFrames = (frames) => {
    const events = frames.map((f) => f.match(/^event: (\S+)/m)[1]);
    const dataOf = (frame) => JSON.parse(frame.match(/^data: (.*)$/m)[1]);
    return { events, dataOf };
  };

  const framesOf = (route, chunks) => {
    const transformer = new chatUpstream.ChatDeltaToAnthropicSse({ model: 'claude-x', route });
    const allFrames = [];
    for (const c of chunks) allFrames.push(...transformer.onChunk(c));
    allFrames.push(...transformer.end());
    return { transformer, allFrames };
  };

  it('reasoningField null detects reasoning_content and emits a thinking block before text', () => {
    const { transformer, allFrames } = framesOf(makeRoute({ reasoningField: null }), reasonChunks());
    const { events, dataOf } = parseFrames(allFrames);
    assert.deepEqual(events, [
      'message_start',
      'content_block_start', // thinking block index 0
      'content_block_delta', // thinking_delta 'a'
      'content_block_delta', // thinking_delta 'b'
      'content_block_stop', // close thinking (switching to text)
      'content_block_start', // text block index 1
      'content_block_delta', // text_delta 'x'
      'content_block_stop', // close text at end()
      'message_delta',
      'message_stop',
    ]);
    const startData = dataOf(allFrames[events.indexOf('content_block_start')]);
    assert.equal(startData.content_block.type, 'thinking');
    const deltas = events.map((e, i) => (e === 'content_block_delta' ? dataOf(allFrames[i]).delta : null)).filter(Boolean);
    assert.deepEqual(deltas.map((d) => [d.type, d.thinking ?? d.text]), [
      ['thinking_delta', 'a'],
      ['thinking_delta', 'b'],
      ['text_delta', 'x'],
    ]);
    // Thinking never counts as visible text.
    assert.equal(transformer.visibleTextBytes, 1);
    // delta-key telemetry inventory.
    assert.deepEqual(transformer.deltaKeys, ['content', 'reasoning_content']);
  });

  it('a route without the reasoningField key detects the reasoning field', () => {
    const route = makeRoute();
    delete route.reasoningField;
    const chunks = ([
      { choices: [{ delta: { reasoning: 'a' } }] },
      { choices: [{ delta: { reasoning: 'b' } }] },
      { choices: [{ delta: { content: 'x' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]);
    const { transformer, allFrames } = framesOf(route, chunks);
    const { events, dataOf } = parseFrames(allFrames);
    assert.deepEqual(events, [
      'message_start',
      'content_block_start', // thinking
      'content_block_delta', // thinking_delta 'a'
      'content_block_delta', // thinking_delta 'b'
      'content_block_stop',
      'content_block_start', // text
      'content_block_delta', // text_delta 'x'
      'content_block_stop',
      'message_delta',
      'message_stop',
    ]);
    const startData = dataOf(allFrames[events.indexOf('content_block_start')]);
    assert.equal(startData.content_block.type, 'thinking');
    const deltas = events.map((e, i) => (e === 'content_block_delta' ? dataOf(allFrames[i]).delta : null)).filter(Boolean);
    assert.deepEqual(deltas.map((d) => [d.type, d.thinking ?? d.text]), [
      ['thinking_delta', 'a'],
      ['thinking_delta', 'b'],
      ['text_delta', 'x'],
    ]);
    assert.equal(transformer.visibleTextBytes, 1);
    assert.deepEqual(transformer.deltaKeys, ['content', 'reasoning']);
  });

  // buildRoute must NOT force reasoningField:'reasoning' on a route with
  // no configured field -- that made reasoningFieldsFor skip the detect list, so
  // DeepSeek/GLM's streamed `reasoning_content` was dropped on BOTH faces.
  it('a null reasoningField (buildRoute default) detects reasoning_content on the Anthropic AND Responses streams', () => {
    const route = routesMod.buildRoute({
      id: 'f2', type: 'openai-compatible', base_url: 'http://127.0.0.1:1/v1',
      upstream_apis: ['openai-chat'], headers: {}, reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
    });
    assert.equal(route.reasoningField, null, 'buildRoute leaves an unconfigured field as null (detect)');
    const chunks = () => ([
      { choices: [{ delta: { reasoning_content: 'rc' } }] },
      { choices: [{ delta: { content: 'x' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]);

    // Anthropic stream: a thinking block carries the detected reasoning_content.
    const anthropic = new chatUpstream.ChatDeltaToAnthropicSse({ model: 'claude-x', route });
    const aFrames = [];
    for (const c of chunks()) aFrames.push(...anthropic.onChunk(c));
    aFrames.push(...anthropic.end());
    const aData = aFrames.map((f) => JSON.parse(f.match(/^data: (.*)$/m)[1]));
    const thinkingStart = aData.find((d) => d.type === 'content_block_start' && d.content_block.type === 'thinking');
    assert.ok(thinkingStart, 'an Anthropic thinking block is opened from the detected reasoning_content');

    // Responses stream: a reasoning item ordered first with the detected text.
    const responses = new chatUpstream.ChatDeltaToResponsesSse({ model: 'codex-x', route });
    const rFrames = [];
    for (const c of chunks()) rFrames.push(...responses.onChunk(c));
    rFrames.push(...responses.end());
    const completed = JSON.parse(rFrames.at(-1).match(/^data: (.*)$/m)[1]);
    assert.equal(completed.response.output[0].type, 'reasoning');
    assert.equal(completed.response.output[0].content[0].text, 'rc');
  });

  it('a route configured as reasoning reads only that field', () => {
    const { allFrames } = framesOf(makeRoute({ reasoningField: 'reasoning' }), [
      { choices: [{ delta: { reasoning_content: 'must not appear' } }] },
      { choices: [{ delta: { reasoning: 'kept' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]);
    const { events, dataOf } = parseFrames(allFrames);
    const thinkingDeltas = events.map((e, i) => (e === 'content_block_delta' ? dataOf(allFrames[i]).delta : null))
      .filter((d) => d && d.type === 'thinking_delta');
    assert.deepEqual(thinkingDeltas.map((d) => d.thinking), ['kept']);
  });

  it('a configured reasoningField wins over the detected candidates', () => {
    const { allFrames } = framesOf(makeRoute({ reasoningField: 'reasoning' }), [
      { choices: [{ delta: { reasoning_content: 'should be dropped' } }] },
      { choices: [{ delta: { reasoning: 'kept' } }] },
      { choices: [{ delta: { content: 'x' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]);
    const { events, dataOf } = parseFrames(allFrames);
    // No thinking block at all: the first delta only has reasoning_content.
    const blockTypes = events.map((e, i) => (e === 'content_block_start' ? dataOf(allFrames[i]).content_block.type : null)).filter(Boolean);
    assert.deepEqual(blockTypes, ['thinking', 'text']);
    const deltas = events.map((e, i) => (e === 'content_block_delta' ? dataOf(allFrames[i]).delta : null)).filter(Boolean);
    assert.deepEqual(deltas.map((d) => [d.type, d.thinking ?? d.text]), [
      ['thinking_delta', 'kept'],
      ['text_delta', 'x'],
    ]);
  });

  it('chatResponseToAnthropic detects reasoning_content on a reasoningField:null route', () => {
    const anthropic = chatUpstream.chatResponseToAnthropic(
      { choices: [{ message: { reasoning_content: 'r', content: 'x' }, finish_reason: 'stop' }] },
      { route: makeRoute({ reasoningField: null }) },
    );
    assert.deepEqual(anthropic.content[0], { type: 'thinking', thinking: 'r' });
    assert.deepEqual(anthropic.content[1], { type: 'text', text: 'x' });
  });

  it('_logProxyRequest appends delta_keys= only for the streaming chat face', (t) => {
    const logMock = t.mock.method(console, 'log', () => {});
    try {
      proxy._logProxyRequest('glm', 'glm-5.3', {
        face: 'anthropic', stream: 1, status: 200, tools: 0, effort: '-',
        startedAt: Date.now(), firstByteAt: Date.now(), stop: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 2 },
        deltaKeys: ['content', 'reasoning_content'],
      });
      const withKeys = logMock.mock.calls[logMock.mock.callCount() - 1].arguments[0];
      assert.ok(withKeys.endsWith('delta_keys=content,reasoning_content'), withKeys);

      proxy._logProxyRequest('glm', 'glm-5.3', {
        face: 'anthropic', stream: 0, status: 200, tools: 0, effort: '-',
        startedAt: Date.now(), stop: 'end_turn', usage: {},
      });
      const withoutKeys = logMock.mock.calls[logMock.mock.callCount() - 1].arguments[0];
      assert.equal(withoutKeys.includes('delta_keys='), false, withoutKeys);

      // Empty set (a stream that never carried a choices[0].delta) logs '-'.
      proxy._logProxyRequest('glm', 'glm-5.3', {
        face: 'anthropic', stream: 1, status: 200, tools: 0, effort: '-',
        startedAt: Date.now(), stop: 'end_turn', usage: {},
        deltaKeys: [],
      });
      const emptyKeys = logMock.mock.calls[logMock.mock.callCount() - 1].arguments[0];
      assert.ok(emptyKeys.endsWith('delta_keys=-'), emptyKeys);
    } finally {
      logMock.mock.restore();
    }
  });

  it('caps: the delta-key inventory is bounded at 16 keys and 32 chars per key', () => {
    const transformer = new chatUpstream.ChatDeltaToAnthropicSse({ model: 'claude-x', route: makeRoute({ reasoningField: null }) });
    const many = {};
    for (let i = 0; i < 40; i++) many[`k${i}`.padEnd(40, 'x')] = 'v';
    transformer.onChunk({ choices: [{ delta: many, content: 't' }] });
    assert.ok(transformer.deltaKeys.length <= 16, transformer.deltaKeys.join(','));
    assert.ok(transformer.deltaKeys.every((k) => k.length <= 32));
  });
});
// ── Responses face: system hoist from the captured Codex fixture ────

describe('system hoist — Responses', () => {
  it('hoists instructions plus a LEADING developer item; a developer item after the first user item is emitted in place', () => {
    const body = loadFixture('codex-responses-request-1.trimmed.json');
    // Sanity on the fixture: item 0 is a leading developer item, item 1 is the
    // first user item, item 2 is a developer item AFTER it.
    assert.equal(body.input[0].role, 'developer');
    assert.equal(body.input[1].role, 'user');
    assert.equal(body.input[2].role, 'developer');

    const { chatBody } = chatUpstream.responsesToChat(body, makeRoute());
    const systemMessages = chatBody.messages.filter((m) => m.role === 'system');
    assert.equal(systemMessages.length, 1);
    assert.equal(chatBody.messages[0].role, 'system');
    assert.ok(systemMessages[0].content.startsWith(body.instructions.slice(0, 50)));

    // item 2 (developer, after the first user item) must NOT be in the hoisted
    // system message -- it is emitted in place as a user message instead. (Both
    // item 0 and item 2 share the fixture's redacted placeholder text, so assert
    // on message shape/position rather than substring search, which item 0's
    // own hoisted text would satisfy.)
    const item2Text = body.input[2].content.map((c) => c.text || '').join('\n');
    const roles = chatBody.messages.map((m) => m.role);
    // ['system'(top-level+leading developer), 'user'(item1), 'user'(item2, in place), 'user'(item3)]
    assert.deepEqual(roles, ['system', 'user', 'user', 'user']);
    assert.equal(chatBody.messages[2].content, item2Text);
  });

  it('a leading developer item (before any user/assistant item) still hoists', () => {
    const body = {
      model: 'x',
      instructions: 'top-level-instructions',
      input: [
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'leading-developer' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
      ],
    };
    const { chatBody } = chatUpstream.responsesToChat(body, makeRoute());
    assert.equal(chatBody.messages[0].role, 'system');
    assert.equal(chatBody.messages[0].content, 'top-level-instructions\n\nleading-developer');
    assert.equal(chatBody.messages.filter((m) => m.role === 'system').length, 1);
    assert.deepEqual(chatBody.messages.slice(1), [{ role: 'user', content: 'hi' }]);
  });

  // A codex client sent `"input":"Say OK."`
  // (a plain string, valid per the Responses API spec) and it reached vLLM as an
  // empty conversation -- "Cannot apply chat template to an empty conversation".
  it('a plain string `input` maps to exactly one user message, never an empty conversation', () => {
    const body = { model: 'x', input: 'Say OK.' };
    const { chatBody } = chatUpstream.responsesToChat(body, makeRoute());
    const userMessages = chatBody.messages.filter((m) => m.role === 'user');
    assert.equal(userMessages.length, 1);
    assert.equal(userMessages[0].content, 'Say OK.');
    assert.ok(chatBody.messages.length > 0, 'must never produce an empty conversation');
  });

  it('store:true or previous_response_id is rejected with 400 unsupported_parameter', () => {
    const base = { model: 'x', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }] };
    const r1 = chatUpstream.responsesToChat({ ...base, store: true }, makeRoute());
    assert.equal(r1.error.status, 400);
    assert.equal(r1.error.body.error.code, 'unsupported_parameter');
    const r2 = chatUpstream.responsesToChat({ ...base, previous_response_id: 'resp_abc' }, makeRoute());
    assert.equal(r2.error.status, 400);
    assert.equal(r2.error.body.error.code, 'unsupported_parameter');
  });

  it('the captured Codex fixture itself sends store:false and no previous_response_id (documented in fixtures/README.md)', () => {
    const body = loadFixture('codex-responses-request-1.trimmed.json');
    assert.equal(body.store, false);
    assert.equal('previous_response_id' in body, false);
  });
});
describe('function_call / function_call_output — Responses', () => {
  // An invented turn-2 body (tests/fixtures/model-proxy/codex-responses-request-2.trimmed.json)
  // carrying the function_call + function_call_output pair (`exec_command` with `{"cmd":"ls"}`)
  // that the Responses face must fold into a chat tool call and a role:tool message.
  it('maps a function_call -> tool_calls and function_call_output -> role:tool keyed by call_id', () => {
    const body = loadFixture('codex-responses-request-2.trimmed.json');
    const rawFunctionCall = body.input.find((i) => i.type === 'function_call');
    const rawFunctionCallOutput = body.input.find((i) => i.type === 'function_call_output');
    assert.ok(rawFunctionCall, 'fixture must carry a function_call item');
    assert.ok(rawFunctionCallOutput, 'fixture must carry a function_call_output item');

    const { chatBody } = chatUpstream.responsesToChat(body, makeRoute());
    const assistantToolCall = chatBody.messages.find((m) => m.tool_calls);
    assert.ok(assistantToolCall);
    assert.equal(assistantToolCall.tool_calls[0].function.name, rawFunctionCall.name);
    assert.equal(assistantToolCall.tool_calls[0].function.arguments, rawFunctionCall.arguments);
    assert.equal(assistantToolCall.tool_calls[0].id, rawFunctionCall.call_id);
    const toolMsg = chatBody.messages.find((m) => m.role === 'tool');
    assert.equal(toolMsg.tool_call_id, rawFunctionCallOutput.call_id);
    assert.equal(toolMsg.content, rawFunctionCallOutput.output);
  });

  // This replaces an earlier pin that asserted reasoning input items are dropped: a
  // reasoning item is now REPLAYED into the folded assistant message's reasoning
  // field, not dropped. The pin is updated in place, not deleted silently.
  it('a reasoning input item is replayed into the assistant reasoning field', () => {
    const body = {
      model: 'x',
      input: [
        { type: 'reasoning', id: 'rs_1', summary: [], content: [{ type: 'reasoning_text', text: 'hidden' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
      ],
    };
    const { chatBody } = chatUpstream.responsesToChat(body, makeRoute({ reasoningField: 'reasoning_content' }));
    assert.equal(chatBody.messages.some((m) => JSON.stringify(m).includes('hidden')), true);
    // The reasoning item is folded with the following assistant text (there is
    // none here), so it contributes the reasoning field on an assistant message.
    const assistant = chatBody.messages.find((m) => m.role === 'assistant');
    assert.equal(assistant.reasoning_content, 'hidden');
    assert.equal(assistant.content, null);
  });

  // custom_tool_call / custom_tool_call_output history round-trips. A
  // custom_tool_call becomes a normal tool_calls entry carrying {input}; its
  // output becomes a role:tool message keyed by call_id.
  it('history custom_tool_call + output -> assistant tool_calls + tool message', () => {
    const body = {
      model: 'x',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'edit it' }] },
        { type: 'custom_tool_call', call_id: 'ctc_1', name: 'apply_patch', input: '*** Begin Patch\n*** End Patch' },
        { type: 'custom_tool_call_output', call_id: 'ctc_1', output: 'Done!' },
      ],
    };
    const { chatBody } = chatUpstream.responsesToChat(body, makeRoute());
    const assistant = chatBody.messages.find((m) => m.tool_calls);
    assert.equal(assistant.tool_calls[0].id, 'ctc_1');
    assert.equal(assistant.tool_calls[0].function.name, 'apply_patch');
    assert.equal(assistant.tool_calls[0].function.arguments, JSON.stringify({ input: '*** Begin Patch\n*** End Patch' }));
    const toolMsg = chatBody.messages.find((m) => m.role === 'tool');
    assert.equal(toolMsg.tool_call_id, 'ctc_1');
    assert.equal(toolMsg.content, 'Done!');
  });

  // A run of reasoning + assistant text + 2 function_calls folds into ONE
  // assistant message with content, reasoning_content and both tool calls.
  it('[reasoning, message, function_call, function_call] -> one assistant message', () => {
    const body = {
      model: 'x',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] },
        { type: 'reasoning', id: 'rs_1', summary: [], content: [{ type: 'reasoning_text', text: 'think' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'text' }] },
        { type: 'function_call', call_id: 'c1', name: 'a', arguments: '{"x":1}' },
        { type: 'function_call', call_id: 'c2', name: 'b', arguments: '{"y":2}' },
      ],
    };
    const { chatBody } = chatUpstream.responsesToChat(body, makeRoute({ reasoningField: 'reasoning_content' }));
    const assistants = chatBody.messages.filter((m) => m.role === 'assistant');
    assert.equal(assistants.length, 1);
    assert.equal(assistants[0].content, 'text');
    assert.equal(assistants[0].reasoning_content, 'think');
    assert.deepEqual(assistants[0].tool_calls.map((t) => t.id), ['c1', 'c2']);
  });

  // A lead switch across Codex encrypted history:
  // a REASONING item's own top-level `encrypted_content` is droppable (the proxy
  // keeps the plaintext and removes only the ciphertext field); EVERY other
  // carrier -- item references, compaction items, message/agent_message content
  // parts, nonempty/malformed `encrypted_function_args` -- stays fail-closed.
  it('reasoning ciphertext is droppable, every other opaque carrier is still refused', () => {
    const SENTINEL = 'OPAQUE_STATE_SENTINEL';
    const refused = [
      ['unsupported_history', [{ type: 'compaction', id: 'compact_1' }]],
      ['unsupported_history', [{ type: 'item_reference', id: 'opaque_1' }]],
      // ciphertext on a MESSAGE content part
      ['unsupported_history', [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi', encrypted_content: SENTINEL }] }]],
      // ciphertext on an agent_message content part
      ['unsupported_history', [{ type: 'agent_message', author: '/root', content: [{ type: 'input_text', text: 'hi', encrypted_content: SENTINEL }] }]],
      // ciphertext on a reasoning item's CONTENT PART
      ['unsupported_history', [{ type: 'reasoning', id: 'rs_1', content: [{ type: 'reasoning_text', text: 'hi', encrypted_content: SENTINEL }] }]],
      // nonempty encrypted_function_args on a reasoning item
      ['unsupported_history', [{ type: 'reasoning', id: 'rs_1', encrypted_function_args: ['sig_1'] }]],
      // ... and even alongside droppable ciphertext: the args refusal wins
      ['unsupported_history', [{ type: 'reasoning', id: 'rs_1', encrypted_content: SENTINEL, encrypted_function_args: ['sig_1'] }]],
      // malformed (non-array, non-null) encrypted_function_args on a reasoning item
      ['invalid_collaboration_metadata', [{ type: 'reasoning', id: 'rs_1', encrypted_function_args: SENTINEL }]],
    ];
    for (const [code, input] of refused) {
      const result = chatUpstream.responsesToChat({ model: 'x', input }, makeRoute());
      assert.equal(result.error.status, 400, `${JSON.stringify(input)} must still refuse`);
      assert.equal(result.error.body.error.code, code);
      assert.equal(JSON.stringify(result.error).includes(SENTINEL), false);
    }
    for (const encryptedContent of ['', [], {}, 7]) {
      const result = chatUpstream.responsesToChat({ model: 'x', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi', encrypted_content: encryptedContent }] }] }, makeRoute());
      assert.equal(result.error.status, 400, `non-null encrypted_content ${JSON.stringify(encryptedContent)} remains opaque on a message part`);
      assert.equal(result.error.body.error.code, 'unsupported_history');
    }
    // The SAME non-null values on a REASONING item are dropped instead.
    for (const encryptedContent of ['', [], {}, 7]) {
      const result = chatUpstream.responsesToChat({ model: 'x', input: [{ type: 'reasoning', encrypted_content: encryptedContent }] }, makeRoute());
      assert.equal(result.error, undefined, `reasoning ciphertext ${JSON.stringify(encryptedContent)} must be droppable`);
      // a ciphertext-only reasoning item folds to nothing -- never `{role:'assistant',content:null}`
      assert.deepEqual(result.chatBody.messages, []);
    }
    // The count counts ITEMS, not requests.
    const twoDrops = codec.validateCollaborationInput({ input: [
      { type: 'reasoning', encrypted_content: 'FOREIGN_1' },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
      { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'kept' }], encrypted_content: 'FOREIGN_2' },
    ] });
    assert.equal(twoDrops.ok, true);
    assert.equal(twoDrops.value.droppedReasoningCiphertext, 2);
    assert.deepEqual(twoDrops.value.items.map((item) => item.type), ['reasoning', 'message', 'reasoning']);
  });

  // The reasoning text survives the strip, exactly as the explicit-null
  // case above does; the count is reported by the codec's success value.
  it('reasoning ciphertext + readable reasoning_text keeps the text and counts 1 drop', () => {
    const body = {
      model: 'x',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'inspect' }] },
        { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'The clear reasoning remains available.' }], encrypted_content: 'FOREIGN_REASONING_CIPHERTEXT' },
      ],
    };
    const result = chatUpstream.responsesToChat(body, makeRoute({ reasoningField: 'reasoning_content' }));
    assert.equal(result.error, undefined);
    const assistant = result.chatBody.messages.find((message) => message.role === 'assistant');
    assert.equal(assistant.reasoning_content, 'The clear reasoning remains available.');
    assert.equal(JSON.stringify(result.chatBody).includes('FOREIGN_REASONING_CIPHERTEXT'), false);

    const preflight = codec.validateCollaborationInput(body);
    assert.equal(preflight.ok, true);
    assert.equal(preflight.value.droppedReasoningCiphertext, 1);
    assert.equal(JSON.stringify(preflight.value).includes('FOREIGN_REASONING_CIPHERTEXT'), false);
    // the caller's body is never mutated: the copy loses the key, the original keeps it
    assert.equal(preflight.value.items[1].encrypted_content, undefined);
    assert.equal(body.input[1].encrypted_content, 'FOREIGN_REASONING_CIPHERTEXT');
  });

  // ciphertext-only reasoning (summary: []) -- request proceeds, exactly one
  // drop, exactly one log line, and no empty assistant message on the chat wire.
  it('ciphertext-only reasoning is dropped silently with one counted log line', () => {
    const body = {
      model: 'x',
      input: [
        { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'FOREIGN_REASONING_CIPHERTEXT' },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] },
      ],
    };
    let stderr = '';
    const originalWrite = process.stderr.write;
    process.stderr.write = (chunk) => { stderr += String(chunk); return true; };
    let result;
    try {
      result = chatUpstream.responsesToChat(body, makeRoute());
    } finally {
      process.stderr.write = originalWrite;
    }
    assert.equal(result.error, undefined);
    assert.deepEqual(result.chatBody.messages, [{ role: 'user', content: 'go' }]);
    assert.equal(stderr, '[model-proxy] dropped 1 foreign reasoning ciphertext item(s)\n');
    assert.equal(codec.validateCollaborationInput(body).value.droppedReasoningCiphertext, 1);
  });

  // No drop, no log line.
  it('a request with nothing droppable writes no log line and counts 0', () => {
    let stderr = '';
    const originalWrite = process.stderr.write;
    process.stderr.write = (chunk) => { stderr += String(chunk); return true; };
    let result;
    try {
      result = chatUpstream.responsesToChat({ model: 'x', input: [{ type: 'reasoning', content: [{ type: 'reasoning_text', text: 'think' }], encrypted_content: null }] }, makeRoute());
    } finally {
      process.stderr.write = originalWrite;
    }
    assert.equal(result.error, undefined);
    assert.equal(stderr, '');
    assert.equal(codec.validateCollaborationInput({ input: [{ type: 'reasoning', content: [{ type: 'reasoning_text', text: 'think' }], encrypted_content: null }] }).value.droppedReasoningCiphertext, 0);
  });

  it('explicit null encrypted fields replay clear reasoning and preserve tool-call/output pairing', () => {
    const result = chatUpstream.responsesToChat({
      model: 'x',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'inspect' }] },
        { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'The clear reasoning remains available.' }], encrypted_content: null },
        { type: 'function_call', call_id: 'call_nullable_1', name: 'exec_command', arguments: '{"cmd":"pwd"}' },
        { type: 'function_call_output', call_id: 'call_nullable_1', output: '/repo' },
      ],
    }, makeRoute({ reasoningField: 'reasoning_content' }));
    assert.equal(result.error, undefined);
    const assistant = result.chatBody.messages.find((message) => message.role === 'assistant');
    const toolOutput = result.chatBody.messages.find((message) => message.role === 'tool');
    assert.equal(assistant.reasoning_content, 'The clear reasoning remains available.');
    assert.equal(assistant.tool_calls[0].id, 'call_nullable_1');
    assert.equal(assistant.tool_calls[0].function.name, 'exec_command');
    assert.equal(assistant.tool_calls[0].function.arguments, '{"cmd":"pwd"}');
    assert.equal(toolOutput.tool_call_id, 'call_nullable_1');
    assert.equal(toolOutput.content, '/repo');
  });
});
describe('tools — Responses', () => {
  it('maps top-level {type,name,parameters} to the nested function form, using the captured fixture', () => {
    const body = loadFixture('codex-responses-request-1.trimmed.json');
    const { chatBody } = chatUpstream.responsesToChat(body, makeRoute());
    assert.ok(Array.isArray(chatBody.tools) && chatBody.tools.length === body.tools.length);
    for (let i = 0; i < body.tools.length; i++) {
      assert.equal(chatBody.tools[i].type, 'function');
      assert.equal(chatBody.tools[i].function.name, body.tools[i].name);
    }
  });

  // The untrimmed fixture carries more than 20 top-level tools() — plain
  // `type:"function"` entries, `type:"namespace"` entries (each grouping an MCP
  // server's member functions, e.g. mcp__memda), and one
  // `{type:"web_search", external_web_access:false}` with no `name` at all. The
  // pre-fix mapping turned every top-level entry into a chat function 1:1, so
  // namespaces became nameless/misnamed functions and web_search became a function
  // with `name: undefined` -- vLLM's strict tool schema rejected the whole request
  // with "tools[N].function.name: Field required". This is the regression test for
  // that.
  it('flattens namespace tools to their members and drops non-function tools, using the untrimmed fixture', () => {
    const body = loadFixture('codex-responses-request-1.json');
    const rawTools = body.tools;
    assert.ok(rawTools.length > 20, 'sanity: the fixture must still carry its full tool list');

    const functionTools = rawTools.filter((t) => t.type === 'function');
    const namespaceTools = rawTools.filter((t) => t.type === 'namespace');
    const otherTools = rawTools.filter((t) => t.type !== 'function' && t.type !== 'namespace');
    assert.ok(namespaceTools.length > 0, 'sanity: the real fixture must still carry namespace tools');
    assert.ok(otherTools.length > 0, 'sanity: the real fixture must still carry a non-function tool (web_search)');

    const expectedCount = functionTools.length + namespaceTools.reduce((sum, ns) => sum + (Array.isArray(ns.tools) ? ns.tools.length : 0), 0);

    const { chatBody, toolNamespaceMap } = chatUpstream.responsesToChat(body, makeRoute());

    assert.equal(chatBody.tools.length, expectedCount);
    for (const tool of chatBody.tools) {
      assert.equal(tool.type, 'function');
      assert.equal(typeof tool.function.name, 'string');
      assert.ok(tool.function.name.length > 0, 'every emitted tool must have a non-empty string name');
    }
    // No namespace name (e.g. "multi_agent_v1", "mcp__memda") ever appears as an
    // emitted tool name -- only its members do.
    const namespaceNames = new Set(namespaceTools.map((ns) => ns.name));
    for (const tool of chatBody.tools) {
      assert.equal(namespaceNames.has(tool.function.name), false, `namespace name "${tool.function.name}" must not be emitted as a tool`);
    }
    // web_search (and any other non-function/namespace tool) must not appear.
    assert.equal(chatBody.tools.some((t) => t.function.name === 'web_search'), false);

    // Member -> namespace map kept for a possible future reverse mapping (it
    // passes the bare name straight through today, unchanged).
    const oneNamespace = namespaceTools[0];
    const oneMember = oneNamespace.tools[0];
    assert.equal(toolNamespaceMap[oneMember.name], oneNamespace.name);
  });
});
describe('limits — Responses', () => {
  it('caps max_output_tokens by route.maxOutputTokens', () => {
    const body = { model: 'x', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }], max_output_tokens: 99999 };
    const { chatBody } = chatUpstream.responsesToChat(body, makeRoute({ maxOutputTokens: 2048 }));
    assert.equal(chatBody.max_tokens, 2048);
  });
});
describe('Codex exact capability settings for Chat translation', () => {
  it('uses the selected model’s output cap and effort map without borrowing another model’s settings', () => {
    const route = routesMod.buildRoute({
      id: 'shared', upstream_apis: ['openai-chat'], base_url: 'http://127.0.0.1:1/v1', headers: {},
      max_output_tokens: 8192, reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
      worker_capabilities: [
        { model_id: 'codex/native', harness: 'codex-cli', state: 'production', revision: 1,
          expires_at: '2099-01-01T00:00:00Z', generation_protocol: 'openai-responses', count_tokens_mode: 'upstream',
          max_output_tokens: null, reasoning_field: null, effort_params: null },
        { model_id: 'codex/chat', harness: 'codex-cli', state: 'conformant', revision: 1,
          expires_at: '2099-01-01T00:00:00Z', generation_protocol: 'openai-chat', count_tokens_mode: 'upstream',
          max_output_tokens: 2048, reasoning_field: 'reasoning_content',
          effort_params: { low: { reasoning_effort: 'chat-low' }, medium: { reasoning_effort: 'chat-medium' }, xhigh: { reasoning_effort: 'chat-xhigh' }, off: {} } },
      ],
    });
    const selected = routesMod.selectUpstream(route, 'responses', 'codex/chat');
    const effectiveRoute = { ...route, maxOutputTokens: selected.capability.max_output_tokens, reasoningField: selected.capability.reasoning_field, reasoningParams: selected.capability.effort_params };
    const translated = chatUpstream.responsesToChat({ model: 'codex/chat', input: 'hello', max_output_tokens: 7000, reasoning: { effort: 'medium' } }, effectiveRoute);
    assert.equal(translated.chatBody.max_tokens, 2048);
    assert.equal(translated.chatBody.reasoning_effort, 'chat-medium');
    const native = routesMod.selectUpstream(route, 'responses', 'codex/native');
    assert.equal(native.mode, 'passthrough');
    assert.equal(route.maxOutputTokens, 8192);
    assert.deepEqual(route.reasoningParams.medium, {});
  });

  // An effort that is an EXACT key in the capability's effort_params
  // wins over EFFORT_ALIAS, exactly as on the Anthropic path -- `high` sends the
  // configured `high` fragment, not the `medium` alias.
  it('an exact configured effort key wins over the alias on the Responses path', () => {
    const route = makeRoute({ reasoningParams: {
      low: { reasoning_effort: 'low' }, medium: { reasoning_effort: 'medium' }, high: { reasoning_effort: 'high' },
      xhigh: { reasoning_effort: 'xhigh' }, off: {},
    } });
    const high = chatUpstream.responsesToChat({ model: 'x', input: 'hi', reasoning: { effort: 'high' } }, route);
    assert.equal(high.chatBody.reasoning_effort, 'high');
    // Absent the exact key, the alias still maps high -> medium.
    const aliased = chatUpstream.responsesToChat({ model: 'x', input: 'hi', reasoning: { effort: 'high' } }, makeRoute());
    assert.equal(aliased.chatBody.reasoning_effort, 'medium');
  });
});
// ── Custom tools on the chat wire ───────────────────────────────────────

describe('custom tools — Responses -> chat', () => {
  const customTool = {
    type: 'custom',
    name: 'apply_patch',
    description: 'Apply a patch',
    format: { type: 'grammar', syntax: 'lark', definition: 'start: begin_patch' },
  };

  it('a {type:custom} tool becomes a single-input function with the grammar sentence', () => {
    const body = { model: 'x', input: 'hi', tools: [customTool] };
    const { chatBody, customToolNames } = chatUpstream.responsesToChat(body, makeRoute());
    assert.equal(chatBody.tools.length, 1);
    const fn = chatBody.tools[0].function;
    assert.equal(chatBody.tools[0].type, 'function');
    assert.equal(fn.name, 'apply_patch');
    assert.ok(fn.description.startsWith('Apply a patch'));
    assert.ok(fn.description.includes('lark grammar'));
    assert.ok(fn.description.includes('start: begin_patch'));
    assert.deepEqual(fn.parameters.required, ['input']);
    assert.equal(fn.parameters.properties.input.type, 'string');
    assert.ok(customToolNames instanceof Set);
    assert.equal(customToolNames.has('apply_patch'), true);
  });

  it('the no-format variant omits the grammar sentence', () => {
    const body = { model: 'x', input: 'hi', tools: [{ type: 'custom', name: 'apply_patch', description: 'Apply a patch' }] };
    const { chatBody } = chatUpstream.responsesToChat(body, makeRoute());
    assert.equal(chatBody.tools[0].function.description, 'Apply a patch');
  });

  it('hosted tools stay dropped even alongside a custom tool', () => {
    const body = { model: 'x', input: 'hi', tools: [customTool, { type: 'web_search' }, { type: 'tool_search' }, { type: 'local_shell' }] };
    const { chatBody, customToolNames } = chatUpstream.responsesToChat(body, makeRoute());
    assert.equal(chatBody.tools.length, 1);
    assert.equal(chatBody.tools[0].function.name, 'apply_patch');
    assert.deepEqual([...customToolNames], ['apply_patch']);
  });

  it('a streamed custom tool call yields exactly one custom_tool_call with decoded input and no arguments.delta', () => {
    const transformer = new chatUpstream.ChatDeltaToResponsesSse({
      model: 'codex-x', route: makeRoute(), customToolNames: new Set(['apply_patch']),
    });
    // Two argument fragments that together form {"input":"<patch>"}.
    const argChunk1 = '{"input":"*** Begin Patch';
    const argChunk2 = '\\n*** End Patch"}';
    const call = (over) => ({ choices: [{ delta: { tool_calls: [{ index: 0, ...over }] } }] });
    const frames = [];
    frames.push(...transformer.onChunk(call({ id: 'ctc_1', function: { name: 'apply_patch', arguments: '' } })));
    frames.push(...transformer.onChunk(call({ function: { arguments: argChunk1 } })));
    frames.push(...transformer.onChunk(call({ function: { arguments: argChunk2 } })));
    frames.push(...transformer.onChunk({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }));
    frames.push(...transformer.end());

    assert.equal(frames.some((f) => f.includes('response.function_call_arguments.delta')), false);
    const dataOf = (f) => JSON.parse(f.match(/^data: (.*)$/m)[1]);
    const done = frames.map(dataOf).filter((d) => d.item && d.item.type === 'custom_tool_call' && d.item.status === 'completed');
    assert.equal(done.length, 1);
    assert.equal(done[0].item.input, '*** Begin Patch\n*** End Patch');
    assert.equal(done[0].item.name, 'apply_patch');
    const completed = dataOf(frames.at(-1));
    const customItems = completed.response.output.filter((o) => o.type === 'custom_tool_call');
    assert.equal(customItems.length, 1);
    assert.equal(customItems[0].input, '*** Begin Patch\n*** End Patch');
  });

  it('malformed args yield the raw string as input (no repair)', () => {
    const transformed = chatUpstream.chatResponseToResponses(
      { choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{ id: 'c1', function: { name: 'apply_patch', arguments: 'not json at all' } }] } }], usage: {} },
      { model: 'x', route: makeRoute(), customToolNames: new Set(['apply_patch']) },
    );
    const item = transformed.output.find((o) => o.type === 'custom_tool_call');
    assert.equal(item.input, 'not json at all');
  });

  it('the non-stream path gives the same custom_tool_call result as the stream', () => {
    const transformed = chatUpstream.chatResponseToResponses(
      { choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{ id: 'ctc_1', function: { name: 'apply_patch', arguments: '{"input":"PATCH"}' } }] } }], usage: {} },
      { model: 'x', route: makeRoute(), customToolNames: new Set(['apply_patch']) },
    );
    const item = transformed.output.find((o) => o.type === 'custom_tool_call');
    assert.equal(item.input, 'PATCH');
    assert.equal(item.call_id, 'ctc_1');
    assert.equal(transformed.output.some((o) => o.type === 'function_call'), false);
  });

  it('a non-custom tool call is still emitted as function_call', () => {
    const transformed = chatUpstream.chatResponseToResponses(
      { choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{ id: 'c1', function: { name: 'exec_command', arguments: '{}' } }] } }], usage: {} },
      { model: 'x', route: makeRoute(), customToolNames: new Set(['apply_patch']) },
    );
    assert.equal(transformed.output.some((o) => o.type === 'function_call'), true);
  });
});
// ── Chat response -> Responses response ─────────────────────────────

describe('chat response -> Responses', () => {
  it('maps content/tool_calls/reasoning/usage into output[]', () => {
    const chatJson = {
      id: 'chatcmpl-2',
      model: 'm',
      choices: [
        {
          finish_reason: 'stop',
          message: { role: 'assistant', content: 'done', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'exec_command', arguments: '{}' } }] },
        },
      ],
      usage: { prompt_tokens: 4, completion_tokens: 2 },
    };
    const resp = chatUpstream.chatResponseToResponses(chatJson, { model: 'codex-x', route: makeRoute() });
    assert.equal(resp.object, 'response');
    assert.equal(resp.status, 'completed');
    const types = resp.output.map((o) => o.type);
    assert.deepEqual(types, ['message', 'function_call']);
    assert.equal(resp.output[0].content[0].text, 'done');
    assert.equal(resp.output[1].name, 'exec_command');
    // Usage now carries input_tokens_details.cached_tokens (Responses shape).
    // output_tokens_details.reasoning_tokens is 0 (this usage has no
    // completion_tokens_details); the non-stream success builder emits it too.
    assert.deepEqual(resp.usage, {
      input_tokens: 4,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 2,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 6,
    });
  });

  // Empirically confirmed live against a real codex exec (5
  // candidate forms tried against Codex's own router; see fixtures/README.md for
  // the exact stderr evidence) -- Codex's router accepts a namespace member call
  // ONLY as the bare `name` plus a separate `namespace` field on the
  // function_call item. Bare name alone, "ns.member", "ns/member", and
  // "ns__member" were all rejected ("unsupported call: ...").
  it('a namespace-member tool_call round-trips into bare name + namespace field (the form Codex accepted)', () => {
    const responsesBody = loadFixture('codex-responses-request-1.json');
    const { toolNamespaceMap } = chatUpstream.responsesToChat(responsesBody, makeRoute());
    assert.equal(toolNamespaceMap['search_memories'], 'mcp__memda');

    const chatJson = {
      id: 'chatcmpl-3',
      model: 'm',
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            tool_calls: [{ id: 'call_ns_1', type: 'function', function: { name: 'search_memories', arguments: '{"query":"x"}' } }],
          },
        },
      ],
      usage: {},
    };
    const resp = chatUpstream.chatResponseToResponses(chatJson, { model: 'codex-x', route: makeRoute(), toolNamespaceMap });
    const fc = resp.output.find((o) => o.type === 'function_call');
    assert.equal(fc.name, 'search_memories');
    assert.equal(fc.namespace, 'mcp__memda');

    // A non-namespaced tool call carries no `namespace` field at all (not even
    // `namespace: undefined` leaking into the JSON).
    const plainChatJson = {
      choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{ id: 'call_2', function: { name: 'exec_command', arguments: '{}' } }] } }],
      usage: {},
    };
    const plainResp = chatUpstream.chatResponseToResponses(plainChatJson, { model: 'x', route: makeRoute(), toolNamespaceMap });
    const plainFc = plainResp.output.find((o) => o.type === 'function_call');
    assert.equal('namespace' in plainFc, false);
  });

  it('streaming: a namespace-member tool_call carries the namespace field on output_item.added/.done and the final response.completed output[]', () => {
    const responsesBody = loadFixture('codex-responses-request-1.json');
    const { toolNamespaceMap } = chatUpstream.responsesToChat(responsesBody, makeRoute());

    const transformer = new chatUpstream.ChatDeltaToResponsesSse({ model: 'codex-x', route: makeRoute(), toolNamespaceMap });
    const allFrames = [];
    const push = (chunk) => allFrames.push(...transformer.onChunk(chunk));
    push({
      choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_ns_2', function: { name: 'search_memories', arguments: '' } }] } }],
    });
    push({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"query":"x"}' } }] } }] });
    push({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: {} });
    // response.completed only comes from end() now (never from onChunk).
    allFrames.push(...transformer.end());

    const dataOf = (frame) => JSON.parse(frame.match(/^data: (.*)$/m)[1]);
    const addedFrame = allFrames.find((f) => f.includes('response.output_item.added'));
    assert.equal(dataOf(addedFrame).item.namespace, 'mcp__memda');
    const doneFrame = allFrames.find((f) => f.includes('response.output_item.done'));
    assert.equal(dataOf(doneFrame).item.namespace, 'mcp__memda');
    const completedFrame = allFrames[allFrames.length - 1];
    const fc = dataOf(completedFrame).response.output.find((o) => o.type === 'function_call');
    assert.equal(fc.namespace, 'mcp__memda');
    assert.equal(fc.name, 'search_memories');
  });
});
