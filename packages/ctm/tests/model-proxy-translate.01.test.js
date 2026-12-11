'use strict';
// Translation fixture suite for both client faces. Assertions are on the exact
// upstream chat/completions body and the exact SSE event sequence, using
// invented fixtures under tests/fixtures/model-proxy/ (the captured originals were removed by the privacy scrub).
//
// Pure unit-level: no real network/port binding here (the query-string-routing /
// unknown-path-404 dispatcher scenario needs a real listening proxy, so it lives
// separately in tests-e2e/model-proxy-routing.test.js).

const { describe, it } = require('node:test');
const { EventEmitter } = require('node:events');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const chatUpstream = require('../lib/model-proxy/chat-upstream');
const localTokenCount = require('../lib/model-proxy/local-token-count');
const routesMod = require('../lib/model-proxy/routes');
const {
  CODEX_HISTORICAL_TOOLS_FILTER_RECEIPT,
  normalizeHistoricalAdditionalTools,
} = require('../lib/model-proxy/historical-tool-declarations');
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
describe('historical AdditionalTools handoff normalizer', () => {
  it('keeps the original body identity outside trusted routed Codex lead scope', () => {
    const suspicious = { type: 'additional_tools', role: 'not inspected', tools: 'SYNTHETIC_PRIVATE_SCHEMA' };
    const cases = [
      [false, { tools: [], input: [suspicious] }],
      [true, { input: [suspicious] }],
      [true, { tools: [], input: null }],
      [true, { tools: [], input: [{ type: 'message' }] }],
    ];
    for (const [trustedRoutedCodexLead, body] of cases) {
      const result = normalizeHistoricalAdditionalTools(body, { trustedRoutedCodexLead });
      assert.deepEqual(result, { ok: true, body, removedCount: 0 });
      assert.equal(result.body, body);
    }
    assert.equal(CODEX_HISTORICAL_TOOLS_FILTER_RECEIPT, 'ctm-proxy-historical-tools-v1');
  });

  it('removes validated historical declarations while preserving the rest of the body', () => {
    const user = { type: 'message', content: [{ type: 'input_text', text: 'hello' }] };
    const functionCall = { type: 'function_call', name: 'ordinary' };
    const firstTools = [{ type: 'function', name: 'SYNTHETIC_PRIVATE_SCHEMA', parameters: { type: 'object' } }];
    const secondTools = [];
    const body = { model: 'codex', tools: [{ type: 'function', name: 'top' }], input: [user,
      { type: 'additional_tools', id: 'hist_1', role: 'developer', tools: firstTools }, functionCall,
      { type: 'additional_tools', role: 'developer', tools: secondTools }] };
    const originalInput = body.input.slice();
    const result = normalizeHistoricalAdditionalTools(body, { trustedRoutedCodexLead: true });
    assert.equal(result.ok, true);
    assert.equal(result.removedCount, 2);
    assert.notEqual(result.body, body);
    assert.deepEqual(result.body.input, [user, functionCall]);
    assert.equal(result.body.input[0], user);
    assert.equal(result.body.input[1], functionCall);
    assert.equal(result.body.tools, body.tools);
    assert.deepEqual(body.input, originalInput);
    assert.equal(JSON.stringify(result).includes('SYNTHETIC_PRIVATE_SCHEMA'), false);
  });

  it('refuses malformed AdditionalTools items with a fixed, non-echoing error', () => {
    const sentinel = 'SYNTHETIC_PRIVATE_SCHEMA';
    const malformed = [
      { type: 'additional_tools', role: sentinel, tools: [] },
      { type: 'additional_tools', role: 'developer', tools: sentinel },
      { type: 'additional_tools', id: '', role: 'developer', tools: [] },
      { type: 'additional_tools', id: 9, role: 'developer', tools: [] },
      { type: 'additional_tools', role: 'developer', tools: [], extra: sentinel },
    ];
    for (const item of malformed) {
      const result = normalizeHistoricalAdditionalTools({ tools: [], input: [item] }, { trustedRoutedCodexLead: true });
      assert.deepEqual(result, { ok: false, reason: 'historical_tool_declaration_invalid' });
      assert.equal(JSON.stringify(result).includes(sentinel), false);
    }
  });
});
// ── System hoist (Anthropic Messages) ─────────────────────────────

describe('system hoist — Anthropic Messages', () => {
  it('hoists top-level system; an in-message role:"system" entry AFTER the first user message is emitted in place as a user message', () => {
    const body = loadFixture('claude-messages-request-1.json');
    // Sanity on the fixture itself. This fixture's
    // in-message role:"system" entry comes AFTER the leading user message -- the
    // exact "Claude Code per-turn <system-reminder>" shape the system-hoist amendment targets.
    const inMessageSystem = body.messages.filter((m) => m.role === 'system');
    assert.equal(inMessageSystem.length, 1, 'fixture must carry an in-message role:"system" entry');
    assert.equal(body.messages[0].role, 'user');
    assert.equal(body.messages[1].role, 'system');

    const { chatBody } = chatUpstream.anthropicMessagesToChat(body, makeRoute());
    const systemMessages = chatBody.messages.filter((m) => m.role === 'system');
    assert.equal(systemMessages.length, 1, 'exactly one leading system message');
    assert.equal(chatBody.messages[0].role, 'system');
    // The leading system message is top-level system ONLY -- the mid-conversation
    // role:"system" entry no longer hoists into it.
    const topLevelText = body.system.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
    assert.equal(systemMessages[0].content, topLevelText);

    // The in-message system entry is emitted in place as a user message, verbatim
    // text, immediately after the leading user message it followed in the input.
    const inMessageText = Array.isArray(inMessageSystem[0].content)
      ? inMessageSystem[0].content.filter((b) => b.type === 'text').map((b) => b.text).join('\n')
      : inMessageSystem[0].content;
    assert.equal(chatBody.messages[1].role, 'user');
    assert.equal(chatBody.messages[2].role, 'user');
    assert.equal(chatBody.messages[2].content, inMessageText);
  });

  it('a leading role:"system" entry (before any user/assistant message) still hoists', () => {
    const body = {
      model: 'x',
      system: 'top-level-system',
      messages: [
        { role: 'system', content: 'leading-system-entry' },
        { role: 'user', content: 'hi' },
      ],
    };
    const { chatBody } = chatUpstream.anthropicMessagesToChat(body, makeRoute());
    assert.equal(chatBody.messages[0].role, 'system');
    assert.equal(chatBody.messages[0].content, 'top-level-system\n\nleading-system-entry');
    assert.equal(chatBody.messages.filter((m) => m.role === 'system').length, 1);
    assert.deepEqual(chatBody.messages.slice(1), [{ role: 'user', content: 'hi' }]);
  });
});
// ── Prefix stability + ordering ──

describe('prefix stability and ordering', () => {
  it('appending a tool turn + a mid-conversation system reminder never rewrites the already-translated prefix, and the leading system message stays byte-identical', () => {
    const body1 = {
      model: 'x',
      system: 'top-level-system',
      messages: [{ role: 'user', content: 'brief' }],
    };
    const { chatBody: chat1 } = chatUpstream.anthropicMessagesToChat(body1, makeRoute());

    const body2 = {
      model: 'x',
      system: 'top-level-system',
      messages: [
        ...body1.messages,
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'ls' } }],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }],
        },
        { role: 'system', content: '<total_tokens>1000 tokens left</total_tokens>' },
      ],
    };
    const { chatBody: chat2 } = chatUpstream.anthropicMessagesToChat(body2, makeRoute());

    assert.deepEqual(chat2.messages.slice(0, chat1.messages.length), chat1.messages);
    assert.equal(JSON.stringify(chat2.messages.slice(0, chat1.messages.length)), JSON.stringify(chat1.messages));
    assert.equal(JSON.stringify(chat2.messages[0]), JSON.stringify(chat1.messages[0]));
  });

  it('ordering preserved -- [user, system-reminder, assistant tool_use, user tool_result, system-reminder] maps to exactly [system, user, user, assistant, tool, user]', () => {
    const body = {
      model: 'x',
      system: 'top-level-system',
      messages: [
        { role: 'user', content: 'brief' },
        { role: 'system', content: '<system-reminder>first</system-reminder>' },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'ls' } }],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }],
        },
        { role: 'system', content: '<total_tokens>999 tokens left</total_tokens>' },
      ],
    };
    const { chatBody } = chatUpstream.anthropicMessagesToChat(body, makeRoute());
    assert.deepEqual(chatBody.messages.map((m) => m.role), ['system', 'user', 'user', 'assistant', 'tool', 'user']);
    assert.equal(chatBody.messages[1].content, 'brief');
    assert.equal(chatBody.messages[2].content, '<system-reminder>first</system-reminder>');
    assert.equal(chatBody.messages[5].content, '<total_tokens>999 tokens left</total_tokens>');
  });
});
// ── tool_use / tool_result (Anthropic Messages) ───────────────

describe('tool_use / tool_result — Anthropic Messages', () => {
  it('maps assistant tool_use to tool_calls and user tool_result to role:tool keyed by tool_use_id', () => {
    const body = loadFixture('claude-messages-request-2.json');
    const { chatBody } = chatUpstream.anthropicMessagesToChat(body, makeRoute());

    const assistantWithTools = chatBody.messages.find((m) => m.role === 'assistant' && m.tool_calls);
    assert.ok(assistantWithTools, 'an assistant message with tool_calls exists');
    assert.equal(assistantWithTools.tool_calls.length, 2);
    for (const tc of assistantWithTools.tool_calls) {
      assert.equal(tc.type, 'function');
      assert.equal(typeof tc.function.name, 'string');
      assert.doesNotThrow(() => JSON.parse(tc.function.arguments));
    }
    // thinking block on that assistant turn must be dropped: no leaked
    // 'thinking' field/text anywhere in the translated content (this turn has
    // no text blocks alongside the tool_use blocks, so content is null).
    assert.equal(assistantWithTools.content, null);

    const toolMessages = chatBody.messages.filter((m) => m.role === 'tool');
    assert.equal(toolMessages.length, 2);
    const rawToolResults = body.messages
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .filter((b) => b && b.type === 'tool_result');
    assert.equal(toolMessages[0].tool_call_id, rawToolResults[0].tool_use_id);
    assert.equal(toolMessages[1].tool_call_id, rawToolResults[1].tool_use_id);
    for (const tm of toolMessages) {
      assert.ok(typeof tm.content === 'string' && tm.content.length > 0);
    }
  });

  it('empty tool_result content becomes "(no output)"', () => {
    const body = {
      model: 'x',
      messages: [
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'true' } }],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: '' }] },
      ],
    };
    const { chatBody } = chatUpstream.anthropicMessagesToChat(body, makeRoute());
    const tool = chatBody.messages.find((m) => m.role === 'tool');
    assert.equal(tool.content, '(no output)');
  });

  it('text blocks before/after a tool_result become separate user messages, order preserved', () => {
    const body = {
      model: 'x',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: {} }] },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'before' },
            { type: 'tool_result', tool_use_id: 'tu_1', content: 'result-text' },
            { type: 'text', text: 'after' },
          ],
        },
      ],
    };
    const { chatBody } = chatUpstream.anthropicMessagesToChat(body, makeRoute());
    const roles = chatBody.messages.map((m) => m.role);
    assert.deepEqual(roles, ['user', 'assistant', 'user', 'tool', 'user']);
    assert.equal(chatBody.messages[2].content, 'before');
    assert.equal(chatBody.messages[3].content, 'result-text');
    assert.equal(chatBody.messages[4].content, 'after');
  });
});
// ── User text join ──────────────────────────────────────────────────

describe('user text blocks joined by \\n', () => {
  it('joins multiple text blocks in one user message with \\n', () => {
    const body = {
      model: 'x',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'line1' }, { type: 'text', text: 'line2' }] }],
    };
    const { chatBody } = chatUpstream.anthropicMessagesToChat(body, makeRoute());
    assert.equal(chatBody.messages[0].content, 'line1\nline2');
  });
});
describe('reasoning history replay — on by default', () => {
  const route = () => makeRoute({ reasoningReplay: 'text', reasoningField: 'reasoning_content' });

  it('concatenates thinking in block order without changing visible text, tools, or input', () => {
    const body = {
      model: 'x',
      messages: [{ role: 'assistant', content: [
        { type: 'thinking', thinking: '  first\n' },
        { type: 'text', text: 'visible' },
        { type: 'thinking', thinking: '\tsecond  ', signature: '' },
        { type: 'tool_use', id: 'call-1', name: 'f', input: { ok: true } },
      ] }],
    };
    const before = structuredClone(body);
    const { chatBody } = chatUpstream.anthropicMessagesToChat(body, route());
    assert.equal(chatBody.messages[0].reasoning_content, '  first\n\tsecond  ');
    assert.equal(chatBody.messages[0].content, 'visible');
    assert.equal(chatBody.messages[0].tool_calls[0].id, 'call-1');
    assert.deepEqual(body, before);
  });

  // With NO reasoning_replay set, an unsigned thinking block still replays
  // into the reasoning field on the merged assistant message.
  it('replays an unsigned thinking block when reasoning_replay is unset', () => {
    const body = { model: 'x', messages: [{ role: 'assistant', content: [
      { type: 'thinking', thinking: 'prior plan' },
      { type: 'text', text: 'visible' },
    ] }] };
    const routeNoReplay = makeRoute({ reasoningField: 'reasoning_content' });
    assert.equal(Object.hasOwn(routeNoReplay, 'reasoningReplay'), false);
    const { chatBody } = chatUpstream.anthropicMessagesToChat(body, routeNoReplay);
    assert.equal(chatBody.messages[0].reasoning_content, 'prior plan');
    assert.equal(chatBody.messages[0].content, 'visible');
  });

  // Signed thinking and redacted_thinking are DROPPED (no 400) under the new
  // default, so a mixed-model history degrades to "no prior reasoning".
  it('drops signed thinking and redacted_thinking without a 400', () => {
    const base = { model: 'x', messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'private', signature: 'sig' }] }] };
    const signed = chatUpstream.anthropicMessagesToChat(base, route());
    assert.equal(signed.error, undefined);
    assert.equal(Object.hasOwn(signed.chatBody.messages[0], 'reasoning_content'), false);

    for (const block of [{ type: 'thinking', thinking: 4 }, { type: 'thinking', signature: 'sig' },
      { type: 'thinking', thinking: 'text', signature: null }, { type: 'thinking', thinking: 'text', signature: 0 },
      { type: 'redacted_thinking', data: 'PRIVATE_BLOB_SENTINEL' }]) {
      const result = chatUpstream.anthropicMessagesToChat({ ...base, messages: [{ role: 'assistant', content: [block] }] }, route());
      assert.equal(result.error, undefined, JSON.stringify(block));
      assert.equal(JSON.stringify(result.chatBody).includes('PRIVATE_BLOB_SENTINEL'), false);
    }
    // An unsigned thinking block in the same history still replays.
    const mixed = chatUpstream.anthropicMessagesToChat({ model: 'x', messages: [{ role: 'assistant', content: [
      { type: 'thinking', thinking: 'kept', signature: '' }, { type: 'thinking', thinking: 'dropped', signature: 'sig' },
    ] }] }, route());
    assert.equal(mixed.chatBody.messages[0].reasoning_content, 'kept');
  });

  // Regression: a route whose capability carries reasoning_field:null means
  // "detect". Replay is on by default, so the safety check must test the field
  // replay will WRITE, not the raw null -- otherwise every such
  // request 400s. Both a null value and an absent key must work.
  it('an unsigned thinking block replays on a null reasoningField route without a 400', () => {
    const body = { model: 'x', messages: [{ role: 'assistant', content: [
      { type: 'thinking', thinking: 'plan' }, { type: 'text', text: 'visible' },
    ] }] };
    const nullField = chatUpstream.anthropicMessagesToChat(body, makeRoute({ reasoningField: null }));
    assert.equal(nullField.error, undefined);
    assert.equal(nullField.chatBody.messages[0].reasoning_content, 'plan');
    assert.equal(nullField.chatBody.messages[0].content, 'visible');

    const absentKey = makeRoute();
    delete absentKey.reasoningField;
    const absent = chatUpstream.anthropicMessagesToChat(body, absentKey);
    assert.equal(absent.error, undefined);
    assert.equal(absent.chatBody.messages[0].reasoning_content, 'plan');
  });

  it('rejects protected reasoning-field aliases instead of overwriting visible Chat fields', () => {
    const body = { model: 'x', messages: [{ role: 'assistant', content: [
      { type: 'text', text: 'VISIBLE_SENTINEL' }, { type: 'thinking', thinking: 'PRIVATE_SENTINEL' },
    ] }] };
    const result = chatUpstream.anthropicMessagesToChat(body, makeRoute({ reasoningReplay: 'text', reasoningField: 'content' }));
    assert.equal(result.error.status, 400);
    assert.equal(JSON.stringify(result.error.body).includes('PRIVATE_SENTINEL'), false);
    assert.equal(JSON.stringify(result.error.body).includes('VISIBLE_SENTINEL'), false);
  });
});
describe('exact configured profile effort mapping', () => {
  it('prefers explicit high/xhigh mappings while retaining the legacy high alias when absent', () => {
    const profileRoute = makeRoute({ reasoningParams: {
      low: { reasoning_effort: 'low' }, medium: {}, high: { reasoning_effort: 'high' },
      xhigh: { reasoning_effort: 'max' }, off: {},
    } });
    const requested = (effort, route) => chatUpstream.anthropicMessagesToChat({ model: 'x', messages: [{ role: 'user', content: 'hi' }], output_config: { effort } }, route).chatBody;
    assert.equal(requested('high', profileRoute).reasoning_effort, 'high');
    assert.equal(requested('xhigh', profileRoute).reasoning_effort, 'max');
    assert.equal(requested('high', makeRoute()).reasoning_effort, 'medium');
  });

  it('rejects configured reasoning parameters that can overwrite protected request fields', () => {
    for (const key of ['model', 'messages', 'tools', 'tool_choice', 'max_tokens', 'stream', 'stream_options', 'input', 'instructions']) {
      assert.throws(() => routesMod.buildRoute({
        id: `protected-${key}`, upstream_apis: ['openai-chat'], base_url: 'http://127.0.0.1:1/v1', headers: {},
        reasoning_params: { low: {}, medium: {}, xhigh: {}, off: { [key]: 'replacement' } },
      }), (err) => err && err.code === 'route_contract_invalid');
    }
  });
});
describe('local token counter queue lifecycle', () => {
  const profile = {
    format: 'huggingface-json-v1', tokenizer_sha256: 'a'.repeat(64), config_sha256: 'b'.repeat(64),
    template_sha256: 'c'.repeat(64), calibration_sha256: 'd'.repeat(64), max_input_bytes: 262144,
    max_messages: 128, max_tools: 16, extra_tokens: 3, parameters: { reasoning_effort: 'high', clear_thinking: true },
  };
  const capability = { count_tokens_mode: 'local-estimate', count_tokenizer: profile, reasoning_field: 'reasoning_content' };

  class FakeWorker extends EventEmitter {
    static instances = [];
    static onCreate = null;
    constructor() {
      super();
      this.posts = [];
      this.terminated = false;
      FakeWorker.instances.push(this);
      if (FakeWorker.onCreate) FakeWorker.onCreate(this);
    }
    unref() {}
    postMessage(message) { this.posts.push(message); }
    terminate() { this.terminated = true; return Promise.resolve(0); }
  }

  it('bounds the waiting queue and settles active and queued requests on close', async () => {
    FakeWorker.instances = [];
    const counter = localTokenCount.createLocalTokenCounter({ WorkerImpl: FakeWorker });
    const requests = [counter.count({ messages: [] }, capability)];
    for (let index = 0; index < 8; index += 1) requests.push(counter.count({ messages: [] }, capability));
    const overflow = counter.count({ messages: [] }, capability);
    await assert.rejects(overflow, (error) => error.status === 503 && error.code === 'queue_full');
    const settled = Promise.allSettled(requests);
    await counter.close();
    const outcomes = await settled;
    assert.equal(outcomes.length, 9);
    assert.ok(outcomes.every((item) => item.status === 'rejected' && item.reason.status === 503));
    assert.equal(FakeWorker.instances[0].terminated, true);
  });

  it('turns a deadline into a bounded timeout and sanitizes worker failures', async () => {
    FakeWorker.instances = [];
    let fireDeadline;
    const counter = localTokenCount.createLocalTokenCounter({ WorkerImpl: FakeWorker, deadlineMs: 1234,
      setTimer(callback, delay) { assert.equal(delay, 1234); fireDeadline = callback; return 1; }, clearTimer() {} });
    const timedOut = counter.count({ messages: [] }, capability);
    fireDeadline();
    await assert.rejects(timedOut, (error) => error.code === 'timeout' && error.status === 503);
    await counter.close();

    const failedCounter = localTokenCount.createLocalTokenCounter({ WorkerImpl: FakeWorker });
    const failed = failedCounter.count({ messages: [] }, capability);
    FakeWorker.instances.at(-1).emit('error', new Error('private input text'));
    await assert.rejects(failed, (error) => error.status === 502 && !error.message.includes('private input text'));
    await failedCounter.close();
  });

  it('ignores a retired worker error after timeout while replacement work is active', async () => {
    FakeWorker.instances = [];
    FakeWorker.onCreate = null;
    const timers = [];
    const counter = localTokenCount.createLocalTokenCounter({ WorkerImpl: FakeWorker, deadlineMs: 1234,
      setTimer(callback) { timers.push(callback); return timers.length; }, clearTimer() {} });
    const timedOut = counter.count({ messages: [] }, capability);
    const retired = FakeWorker.instances[0];
    timers[0]();
    await assert.rejects(timedOut, (error) => error.code === 'timeout' && error.status === 503);
    const replacementCreated = new Promise((resolve) => { FakeWorker.onCreate = resolve; });
    const replacementRequest = counter.count({ messages: [] }, capability);
    const replacement = await replacementCreated;
    FakeWorker.onCreate = null;
    retired.emit('error', new Error('late retired worker error'));
    replacement.emit('message', { id: replacement.posts[0].id, ok: true, inputTokens: 7 });
    assert.deepEqual(await replacementRequest, { input_tokens: 10 });
    await counter.close();
  });

  it('fails closed and settles queued work when worker termination is rejected', async () => {
    FakeWorker.instances = [];
    FakeWorker.onCreate = null;
    const timers = [];
    const counter = localTokenCount.createLocalTokenCounter({ WorkerImpl: FakeWorker, deadlineMs: 1234,
      setTimer(callback) { timers.push(callback); return timers.length; }, clearTimer() {} });
    const timedOut = counter.count({ messages: [] }, capability);
    const retired = FakeWorker.instances[0];
    retired.terminate = () => Promise.reject(new Error('termination failure'));
    timers[0]();
    const queued = counter.count({ messages: [] }, capability);
    retired.emit('error', new Error('late retired worker error'));
    await assert.rejects(timedOut, (error) => error.code === 'timeout' && error.status === 503);
    await assert.rejects(queued, (error) => error.status === 503);
    assert.equal(FakeWorker.instances.length, 1);
    await assert.rejects(counter.count({ messages: [] }, capability), (error) => error.status === 503);
    await counter.close();
  });

  it('bounds waiters while retiring and creates no replacement before termination resolves', async () => {
    FakeWorker.instances = [];
    FakeWorker.onCreate = null;
    const timers = [];
    const counter = localTokenCount.createLocalTokenCounter({ WorkerImpl: FakeWorker, deadlineMs: 1234,
      setTimer(callback) { timers.push(callback); return timers.length; }, clearTimer() {} });
    const timedOut = counter.count({ messages: [] }, capability);
    const retiringWorker = FakeWorker.instances[0];
    let finishTermination;
    let terminateStarted;
    const terminationStarted = new Promise((resolve) => { terminateStarted = resolve; });
    retiringWorker.terminate = () => new Promise((resolve) => { finishTermination = resolve; terminateStarted(); });
    timers[0]();
    await assert.rejects(timedOut, (error) => error.code === 'timeout' && error.status === 503);
    await terminationStarted;

    const queued = [];
    for (let index = 0; index < 8; index += 1) queued.push(counter.count({ messages: [] }, capability));
    let overflowRejected = false;
    const overflow = counter.count({ messages: [] }, capability).catch((error) => {
      overflowRejected = error.code === 'queue_full' && error.status === 503;
    });
    await Promise.resolve();
    assert.equal(overflowRejected, true);
    assert.equal(FakeWorker.instances.length, 1);

    let replacementCreated;
    const replacementReady = new Promise((resolve) => { replacementCreated = resolve; });
    FakeWorker.onCreate = replacementCreated;
    finishTermination(0);
    const replacement = await replacementReady;
    FakeWorker.onCreate = null;
    assert.equal(FakeWorker.instances.length, 2);
    const settled = Promise.allSettled(queued);
    await counter.close();
    assert.ok((await settled).every((result) => result.status === 'rejected' && result.reason.status === 503));
    await overflow;
  });

  it('waits for in-flight retirement during close and keeps the counter closed when termination fails', async () => {
    FakeWorker.instances = [];
    FakeWorker.onCreate = null;
    const timers = [];
    const counter = localTokenCount.createLocalTokenCounter({ WorkerImpl: FakeWorker, deadlineMs: 1234,
      setTimer(callback) { timers.push(callback); return timers.length; }, clearTimer() {} });
    const timedOut = counter.count({ messages: [] }, capability);
    const retiringWorker = FakeWorker.instances[0];
    let rejectTermination;
    let terminateStarted;
    const terminationStarted = new Promise((resolve) => { terminateStarted = resolve; });
    retiringWorker.terminate = () => new Promise((resolve, reject) => { rejectTermination = reject; terminateStarted(); });
    timers[0]();
    await assert.rejects(timedOut, (error) => error.status === 503);
    await terminationStarted;

    let closeSettled = false;
    const closing = counter.close().then((result) => { closeSettled = true; return result; });
    await Promise.resolve();
    const closeWaitedForRetirement = !closeSettled;
    rejectTermination(new Error('termination failure'));
    const closedCleanly = await closing;
    assert.equal(closeWaitedForRetirement, true);
    assert.equal(closedCleanly, false);
    assert.equal(FakeWorker.instances.length, 1);
    const unavailable = counter.count({ messages: [] }, capability).catch((error) => error.status);
    assert.equal(await unavailable, 503);
  });

  it('rejects malformed worker counts and unsafe profile-extra addition as sanitized backend errors', async () => {
    for (const inputTokens of [-1, 1.5, Number.MAX_SAFE_INTEGER, Infinity, 'private text']) {
      FakeWorker.instances = [];
      const counter = localTokenCount.createLocalTokenCounter({ WorkerImpl: FakeWorker });
      const request = counter.count({ messages: [] }, capability);
      const worker = FakeWorker.instances[0];
      worker.emit('message', { id: worker.posts[0].id, ok: true, inputTokens });
      await assert.rejects(request, (error) => error.status === 502 && !error.message.includes('private text'));
      await counter.close();
    }
  });
});
// ── Tools / tool_choice (Anthropic Messages) ────────────────────────

describe('tools / tool_choice — Anthropic Messages', () => {
  it('maps input_schema -> function.parameters using the fixture tools', () => {
    const body = loadFixture('claude-messages-request-1.json');
    const { chatBody } = chatUpstream.anthropicMessagesToChat(body, makeRoute());
    assert.ok(Array.isArray(chatBody.tools) && chatBody.tools.length === body.tools.length);
    for (let i = 0; i < body.tools.length; i++) {
      assert.equal(chatBody.tools[i].type, 'function');
      assert.equal(chatBody.tools[i].function.name, body.tools[i].name);
      assert.deepEqual(chatBody.tools[i].function.parameters, body.tools[i].input_schema);
    }
  });

  it('tool_choice any -> required; tool -> nested function form', () => {
    const base = { model: 'x', messages: [{ role: 'user', content: 'hi' }], tools: [{ name: 'Bash', input_schema: {} }] };
    const anyChoice = chatUpstream.anthropicMessagesToChat(
      { ...base, tool_choice: { type: 'any' } },
      makeRoute(),
    ).chatBody;
    assert.equal(anyChoice.tool_choice, 'required');
    const toolChoice = chatUpstream.anthropicMessagesToChat(
      { ...base, tool_choice: { type: 'tool', name: 'Bash' } },
      makeRoute(),
    ).chatBody;
    assert.deepEqual(toolChoice.tool_choice, { type: 'function', function: { name: 'Bash' } });
  });

  // `none` is a real Anthropic tool_choice value and used to fall through the else-branch into
  // 'auto', which turned CTM's bounded final request into "you may call tools" on every
  // chat-translated route.
  it('tool_choice none -> none (never the auto fallthrough), and auto/unknown stay auto', () => {
    const base = { model: 'x', messages: [{ role: 'user', content: 'hi' }], tools: [{ name: 'Bash', input_schema: {} }] };
    for (const [choice, expected] of [
      [{ type: 'none' }, 'none'],
      [{ type: 'auto' }, 'auto'],
      [{ type: 'something-new' }, 'auto'],
      [{ type: 'none', name: 'Bash' }, 'none'],
    ]) {
      const { chatBody } = chatUpstream.anthropicMessagesToChat({ ...base, tool_choice: choice }, makeRoute());
      assert.equal(chatBody.tool_choice, expected, JSON.stringify(choice));
    }
  });

  it('a finalized Anthropic request reaches the chat upstream with the report instruction and no tool call', () => {
    const { applyWorkerFinalization, FINALIZATION_INSTRUCTION } = require('../lib/model-proxy/worker-finalization');
    const body = { model: 'x', max_tokens: 4096, tool_choice: { type: 'auto' }, tools: [{ name: 'Bash', input_schema: {} }],
      messages: [{ role: 'user', content: 'do the task' }] };
    // Finalization takes the face's NAME -- worker-finalization is a pure leaf that
    // never resolves a face module (production passes the name for the face it dispatched).
    const { chatBody } = chatUpstream.anthropicMessagesToChat(applyWorkerFinalization(body, 'anthropic'), makeRoute());
    assert.equal(chatBody.tool_choice, 'none');
    assert.equal(chatBody.tools.length, 1, 'the tool definitions survive finalization');
    assert.equal(chatBody.tools[0].function.name, 'Bash');
    assert.equal(chatBody.messages.at(-1).role, 'user');
    assert.equal(chatBody.messages.at(-1).content, FINALIZATION_INSTRUCTION);
  });

  it('the Responses -> chat translator already preserves the string tool_choice none', () => {
    const body = { model: 'x', input: 'do the task', tool_choice: 'none', tools: [{ type: 'function', name: 'Bash', parameters: {} }] };
    const { chatBody } = chatUpstream.responsesToChat(body, makeRoute());
    assert.equal(chatBody.tool_choice, 'none');
    const { applyWorkerFinalization } = require('../lib/model-proxy/worker-finalization');
    const { chatBody: finalized } = chatUpstream.responsesToChat(applyWorkerFinalization(body, 'responses'), makeRoute());
    assert.equal(finalized.tool_choice, 'none');
  });

  // The instruction itself
  // has to say the tools are gone, that the evidence is already in the conversation, and that an
  // unstarted task is reported as unstarted -- a nearly-spent allowance alone read as "keep working".
  // Asserted through the helper's own output (both faces), never against the source text.
  it('the final instruction announces the last response, no tools, in-conversation evidence only, and an unstarted task', () => {
    const { applyWorkerFinalization } = require('../lib/model-proxy/worker-finalization');
    const body = { model: 'x', max_tokens: 4096, tool_choice: { type: 'auto' }, tools: [{ name: 'Bash', input_schema: {} }],
      messages: [{ role: 'user', content: 'do the task' }] };
    const anthropicInstruction = applyWorkerFinalization(body, 'anthropic').messages.at(-1).content[0].text;
    const responsesInstruction = applyWorkerFinalization({ model: 'x', input: 'do the task' }, 'responses').input.at(-1).content[0].text;
    assert.equal(responsesInstruction, anthropicInstruction, 'both faces carry the same instruction');
    const instruction = anthropicInstruction;

    assert.match(instruction, /final response for this session/i, 'says this is the last response');
    assert.match(instruction, /no further tools are available/i, 'says no tools remain');
    assert.match(instruction, /Do not call or propose a tool call/i, 'forbids calling or proposing tools');
    assert.match(instruction, /read a brief or file/i, 'forbids reading a brief or file');
    assert.match(instruction, /edit/i, 'forbids editing');
    assert.match(instruction, /run checks/i, 'forbids running checks');
    assert.match(instruction, /start new work/i, 'forbids starting more work');
    assert.match(instruction, /only the evidence already present in this conversation/i, 'restricts the answer to evidence already available');
    assert.match(instruction, /never started, or the brief was not read, say so explicitly/i, 'requires an unstarted or unread-brief task to be reported as such');
    assert.match(instruction, /files you changed/i, 'asks for the changed files');
    assert.match(instruction, /checks\/evidence you ran and what they printed/i, 'asks for the checks and their output');
    assert.match(instruction, /failures, and what is still unfinished/i, 'asks for failures and unfinished work');
    assert.match(instruction, /Do not claim completion without evidence/i, 'forbids an unevidenced completion claim');
    assert.doesNotMatch(instruction, /DSML/, 'stays generic: no markup parsing or provider-specific wording');
  });

  // The final
  // answer is delivered by the STATUS READER (it prefers runtime_json.finalText / the Codex
  // last-message over an older report file once the generation finalized), so the instruction
  // must tell the worker its answer replaces the file -- otherwise the worker has to guess.
  it('the final instruction says the answer replaces any earlier report file', () => {
    const { applyWorkerFinalization } = require('../lib/model-proxy/worker-finalization');
    const body = { model: 'x', max_tokens: 4096, tool_choice: { type: 'auto' }, tools: [{ name: 'Bash', input_schema: {} }],
      messages: [{ role: 'user', content: 'do the task' }] };
    const instruction = applyWorkerFinalization(body, 'anthropic').messages.at(-1).content[0].text;
    assert.match(instruction, /Any report file you wrote earlier is not updated after this point and your lead receives this answer in its place/,
      'names the report file the answer supersedes');
    assert.match(instruction, /restate everything the lead needs and correct anything in that file that is no longer true/,
      'asks for a full restatement');
    // ...and it lands immediately before the closing "no unevidenced completion" sentence.
    assert.match(instruction, /no longer true\. Do not claim completion without evidence\.$/,
      'the new sentence sits just before the last one');
  });
});
// ── Translation gaps become visible ─────────────────────────────────────

describe('image placeholder — Anthropic Messages → chat', () => {
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

  it('a user content run [text, image, text] keeps order and shows the omitted marker at the image position', () => {
    const body = {
      model: 'x',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'look:' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
          { type: 'text', text: 'what is it?' },
        ],
      }],
    };
    const { chatBody } = chatUpstream.anthropicMessagesToChat(body, makeRoute());
    assert.equal(chatBody.messages.length, 1);
    assert.equal(chatBody.messages[0].role, 'user');
    assert.equal(
      chatBody.messages[0].content,
      'look:\n' + chatUpstream.IMAGE_OMITTED_TEXT + '\nwhat is it?',
    );
  });

  it('tool_result content [image] yields the marker, and [text, image] yields "a\\n" + marker', () => {
    const imageOnly = {
      model: 'x',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'Read', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }] }] },
      ],
    };
    const imageOnlyChat = chatUpstream.anthropicMessagesToChat(imageOnly, makeRoute()).chatBody;
    const toolOnly = imageOnlyChat.messages.find((m) => m.role === 'tool');
    assert.equal(toolOnly.content, chatUpstream.IMAGE_OMITTED_TEXT);
    assert.notEqual(toolOnly.content, '(no output)');

    const withText = {
      model: 'x',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'Read', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: [
          { type: 'text', text: 'a' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
        ] }] },
      ],
    };
    const withTextChat = chatUpstream.anthropicMessagesToChat(withText, makeRoute()).chatBody;
    const toolMixed = withTextChat.messages.find((m) => m.role === 'tool');
    assert.equal(toolMixed.content, 'a\n' + chatUpstream.IMAGE_OMITTED_TEXT);
  });

  it('a Responses input_image part produces chat text containing the marker', () => {
    const body = {
      model: 'x',
      input: [{
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'look:' },
          { type: 'input_image', image_url: 'data:image/png;base64,' + PNG },
        ],
      }],
    };
    const { chatBody } = chatUpstream.responsesToChat(body, makeRoute());
    const user = chatBody.messages.find((m) => m.role === 'user');
    assert.ok(user, 'one user message exists');
    assert.ok(user.content.includes(chatUpstream.IMAGE_OMITTED_TEXT), 'chat text carries the omitted marker');
  });
});
describe('server tools removed — Anthropic Messages → chat', () => {
  it('a server tool is dropped; only the client tool survives with its schema', () => {
    const bashSchema = { type: 'object', properties: { command: { type: 'string' } } };
    const body = {
      model: 'x',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [
        { type: 'web_search_20250305', name: 'web_search', max_uses: 5 },
        { name: 'Bash', description: 'd', input_schema: bashSchema },
      ],
    };
    const { chatBody } = chatUpstream.anthropicMessagesToChat(body, makeRoute());
    assert.ok(Array.isArray(chatBody.tools), 'tools survives');
    assert.equal(chatBody.tools.length, 1);
    assert.equal(chatBody.tools[0].function.name, 'Bash');
    assert.deepEqual(chatBody.tools[0].function.parameters, bashSchema);
  });

  it('with a client tool kept, a tool_choice naming a dropped server tool becomes "auto"', () => {
    const body = {
      model: 'x',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [
        { type: 'web_search_20250305', name: 'web_search', max_uses: 5 },
        { name: 'Bash', input_schema: { type: 'object', properties: {} } },
      ],
      tool_choice: { type: 'tool', name: 'web_search' },
    };
    const { chatBody } = chatUpstream.anthropicMessagesToChat(body, makeRoute());
    assert.equal(chatBody.tools.length, 1);
    assert.equal(chatBody.tool_choice, 'auto');
  });

  // This reverses the old "no tools" guarantee.
  // An all-server-tool request used to translate to neither tools nor tool_choice,
  // which a chat upstream answered from its own memory -- and Claude Code showed
  // the fabrication as a successful search (observed live).
  it('a set whose only tools are dropped server tools is refused', () => {
    const body = {
      model: 'x',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'web_search_20250305', name: 'web_search' }],
      tool_choice: { type: 'any' },
    };
    const translated = chatUpstream.anthropicMessagesToChat(body, makeRoute());
    assert.equal(translated.chatBody, undefined, 'no chat body reaches the upstream');
    assert.equal(translated.error.status, 400);
    assert.equal(translated.error.body.error.type, 'invalid_request_error');
    assert.ok(translated.error.body.error.message.startsWith('server_tool_unsupported:'), 'message is the refusal');
    assert.ok(translated.error.body.error.message.includes('web_search'), 'refusal names the dropped server tool');
  });

  it('the exact measured WebSearch nested request is refused identically', () => {
    const body = {
      model: 'x',
      messages: [{ role: 'user', content: 'Perform a web search for the query: x' }],
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 8 }],
      tool_choice: { type: 'auto' },
    };
    const translated = chatUpstream.anthropicMessagesToChat(body, makeRoute());
    assert.equal(translated.chatBody, undefined);
    assert.equal(translated.error.status, 400);
    assert.equal(translated.error.body.type, 'error');
    assert.equal(translated.error.body.error.type, 'invalid_request_error');
    assert.ok(translated.error.body.error.message.startsWith('server_tool_unsupported:'));
    assert.ok(translated.error.body.error.message.includes('web_search'));
  });

  it('a request with no tools key or tools: [] translates exactly as before (no tools, no tool_choice, no error)', () => {
    for (const tools of [undefined, []]) {
      const body = { model: 'x', messages: [{ role: 'user', content: 'hi' }] };
      if (tools !== undefined) body.tools = tools;
      const translated = chatUpstream.anthropicMessagesToChat(body, makeRoute());
      assert.equal(translated.error, undefined, 'tools-less request is not refused');
      assert.ok(translated.chatBody, 'a chat body is produced');
      assert.equal('tools' in translated.chatBody, false);
      assert.equal('tool_choice' in translated.chatBody, false);
    }
  });
});
describe('pinned guarantees — empty text blocks and message ids', () => {
  it('no empty text block is emitted — non-stream "" content and a stream "" delta', () => {
    const chatJson = { id: 'cmpl_1', model: 'x', choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'stop' }] };
    const msg = chatUpstream.chatResponseToAnthropic(chatJson, { model: 'x', route: makeRoute() });
    assert.equal(msg.content.some((b) => b.type === 'text'), false, 'non-stream: no empty text block');

    const sse = new chatUpstream.ChatDeltaToAnthropicSse({ model: 'x', route: makeRoute() });
    const frames = sse.onChunk({ choices: [{ delta: { content: '' } }] });
    assert.equal(frames.some((f) => f.includes('content_block_start') && f.includes('"type":"text"')), false,
      'stream: a "" delta opens no text block');
  });

  it('Anthropic message ids start with msg_ in both non-stream and stream', () => {
    const chatJson = { id: 'cmpl_2', model: 'x', choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }] };
    const msg = chatUpstream.chatResponseToAnthropic(chatJson, { model: 'x', route: makeRoute() });
    assert.ok(msg.id.startsWith('msg_'), `non-stream id starts with msg_ (got ${msg.id})`);

    const sse = new chatUpstream.ChatDeltaToAnthropicSse({ model: 'x', route: makeRoute() });
    const frames = sse.onChunk({ choices: [{ delta: { content: 'hi' } }] });
    const start = frames.find((f) => f.includes('message_start'));
    assert.ok(start, 'message_start emitted');
    assert.ok(start.includes('"id":"msg_'), 'stream message_start id starts with msg_');
  });
});
// ── Limits (Anthropic Messages) ─────────────────────────────────────

describe('limits — Anthropic Messages', () => {
  it('caps max_tokens by route.maxOutputTokens and ignores thinking/metadata/cache_control', () => {
    const body = {
      model: 'x',
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 99999,
      thinking: { type: 'enabled', budget_tokens: 1000 },
      metadata: { user_id: 'abc' },
    };
    const { chatBody } = chatUpstream.anthropicMessagesToChat(body, makeRoute({ maxOutputTokens: 4096 }));
    assert.equal(chatBody.max_tokens, 4096);
    assert.equal('thinking' in chatBody, false);
    assert.equal('metadata' in chatBody, false);
  });
});
// stream_options.include_usage is what makes vLLM send the trailing
// usage-only chunk at all -- without it Claude Code saw 0/0 tokens on every turn.
describe('stream_options.include_usage', () => {
  it('anthropicMessagesToChat: present and true only when stream:true', () => {
    const streaming = chatUpstream.anthropicMessagesToChat({ model: 'x', messages: [{ role: 'user', content: 'hi' }], stream: true }, makeRoute());
    assert.deepEqual(streaming.chatBody.stream_options, { include_usage: true });

    const nonStreaming = chatUpstream.anthropicMessagesToChat({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }, makeRoute());
    assert.equal('stream_options' in nonStreaming.chatBody, false);
  });

  it('responsesToChat: present and true only when stream:true', () => {
    const streaming = chatUpstream.responsesToChat({ model: 'x', input: 'hi', stream: true }, makeRoute());
    assert.deepEqual(streaming.chatBody.stream_options, { include_usage: true });

    const nonStreaming = chatUpstream.responsesToChat({ model: 'x', input: 'hi' }, makeRoute());
    assert.equal('stream_options' in nonStreaming.chatBody, false);
  });
});
// ── Effort defaults and route building ──────────────────────────────────
// normalizeEffortDefault() and buildRoute() reading providerRow.max_output_tokens/
// reasoning_field/reasoning_effort_default.

describe('normalizeEffortDefault', () => {
  it('null/undefined/"" -> medium', () => {
    assert.equal(routesMod.normalizeEffortDefault(null), 'medium');
    assert.equal(routesMod.normalizeEffortDefault(undefined), 'medium');
    assert.equal(routesMod.normalizeEffortDefault(''), 'medium');
  });
  it('"off"/false -> off', () => {
    assert.equal(routesMod.normalizeEffortDefault('off'), 'off');
    assert.equal(routesMod.normalizeEffortDefault(false), 'off');
  });
  it('a recognized level passes through unchanged', () => {
    assert.equal(routesMod.normalizeEffortDefault('low'), 'low');
    assert.equal(routesMod.normalizeEffortDefault('medium'), 'medium');
    assert.equal(routesMod.normalizeEffortDefault('xhigh'), 'xhigh');
  });
  it('an unrecognized value falls back to medium (fail safe, never propagate a typo)', () => {
    assert.equal(routesMod.normalizeEffortDefault('bogus'), 'medium');
    assert.equal(routesMod.normalizeEffortDefault(true), 'medium');
  });
});
describe('buildRoute reads max_output_tokens/reasoning_field/reasoning_effort_default', () => {
  const emptyReasoningParams = { low: {}, medium: {}, xhigh: {}, off: {} };
  it('a fully-specified row produces the exact route fields', () => {
    const route = routesMod.buildRoute({
      id: 'r1', type: 'openai-compatible', base_url: 'http://127.0.0.1:1/v1',
      upstream_apis: ['openai-chat'], headers: {}, reasoning_params: emptyReasoningParams,
      max_output_tokens: 4096, reasoning_field: 'reasoning_content', reasoning_effort_default: 'low',
    });
    assert.equal(route.maxOutputTokens, 4096);
    assert.equal(route.reasoningField, 'reasoning_content');
    assert.equal(route.reasoningEffortDefault, 'low');
  });
  it('an absent row falls back to the module defaults, including a null reasoningField (detect)', () => {
    const route = routesMod.buildRoute({
      id: 'r2', type: 'openai-compatible', base_url: 'http://127.0.0.1:1/v1',
      upstream_apis: ['openai-chat'], headers: {}, reasoning_params: emptyReasoningParams,
    });
    assert.equal(route.maxOutputTokens, routesMod.DEFAULT_MAX_OUTPUT_TOKENS);
    // No configured field -> null = "detect", never a forced 'reasoning'.
    assert.equal(route.reasoningField, null);
    assert.equal(route.reasoningEffortDefault, 'medium');
  });
});
// ── Effort forwarding ───────────────────────────────────────────────────
// Claude Code's output_config.effort / Responses' reasoning.effort maps onto
// chat/completions reasoning_effort via mapEffort()/EFFORT_ALIAS.

describe('mapEffort / EFFORT_ALIAS', () => {
  const ALIAS_TABLE = [
    ['low', 'low'],
    ['medium', 'medium'],
    ['high', 'medium'],
    ['xhigh', 'xhigh'],
    ['max', 'xhigh'],
    ['minimal', 'low'],
  ];

  for (const [input, expected] of ALIAS_TABLE) {
    it(`EFFORT_ALIAS/mapEffort: "${input}" -> "${expected}" (route default irrelevant)`, () => {
      assert.equal(chatUpstream.EFFORT_ALIAS[input], expected);
      // Route default is deliberately different from expected, to prove the
      // alias -- not the route default -- wins when effortIn is recognized.
      assert.equal(chatUpstream.mapEffort(input, makeRoute({ reasoningEffortDefault: 'off' })), expected);
    });
  }

  it('absent effort falls back to route.reasoningEffortDefault', () => {
    assert.equal(chatUpstream.mapEffort(undefined, makeRoute({ reasoningEffortDefault: 'low' })), 'low');
  });

  it('route.reasoningEffortDefault "off" -> null (reasoning_effort omitted)', () => {
    assert.equal(chatUpstream.mapEffort(undefined, makeRoute({ reasoningEffortDefault: 'off' })), null);
  });

  it('route without reasoningEffortDefault at all -> "medium"', () => {
    assert.equal(chatUpstream.mapEffort(undefined, makeRoute()), 'medium');
    assert.equal(chatUpstream.mapEffort(undefined, undefined), 'medium');
  });

  it('an unrecognized value ("turbo") falls back to route default, never propagated verbatim', () => {
    assert.equal(chatUpstream.mapEffort('turbo', makeRoute({ reasoningEffortDefault: 'low' })), 'low');
    assert.equal(chatUpstream.mapEffort('turbo', makeRoute({ reasoningEffortDefault: 'off' })), null);
  });

  it('anthropicMessagesToChat: output_config.effort maps to chatBody.reasoning_effort', () => {
    const base = { model: 'x', messages: [{ role: 'user', content: 'hi' }] };
    for (const [input, expected] of ALIAS_TABLE) {
      const { chatBody } = chatUpstream.anthropicMessagesToChat(
        { ...base, output_config: { effort: input } },
        makeRoute({ reasoningEffortDefault: 'off' }),
      );
      assert.equal(chatBody.reasoning_effort, expected, `input "${input}"`);
    }
    // Absent output_config -> route default.
    const { chatBody: absent } = chatUpstream.anthropicMessagesToChat(base, makeRoute({ reasoningEffortDefault: 'low' }));
    assert.equal(absent.reasoning_effort, 'low');
    // Route default 'off' -> reasoning_effort key absent entirely.
    const { chatBody: off } = chatUpstream.anthropicMessagesToChat(base, makeRoute({ reasoningEffortDefault: 'off' }));
    assert.equal('reasoning_effort' in off, false);
    // Route without the field at all -> 'medium'.
    const { chatBody: noField } = chatUpstream.anthropicMessagesToChat(base, makeRoute());
    assert.equal(noField.reasoning_effort, 'medium');
    // Unknown value -> route default.
    const { chatBody: unknown } = chatUpstream.anthropicMessagesToChat(
      { ...base, output_config: { effort: 'turbo' } },
      makeRoute({ reasoningEffortDefault: 'low' }),
    );
    assert.equal(unknown.reasoning_effort, 'low');
  });

  it('responsesToChat: reasoning.effort maps to chatBody.reasoning_effort', () => {
    const base = { model: 'x', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }] };
    for (const [input, expected] of ALIAS_TABLE) {
      const { chatBody } = chatUpstream.responsesToChat(
        { ...base, reasoning: { effort: input } },
        makeRoute({ reasoningEffortDefault: 'off' }),
      );
      assert.equal(chatBody.reasoning_effort, expected, `input "${input}"`);
    }
    const { chatBody: low } = chatUpstream.responsesToChat({ ...base, reasoning: { effort: 'low' } }, makeRoute());
    assert.equal(low.reasoning_effort, 'low');
    const { chatBody: absent } = chatUpstream.responsesToChat(base, makeRoute({ reasoningEffortDefault: 'low' }));
    assert.equal(absent.reasoning_effort, 'low');
    const { chatBody: off } = chatUpstream.responsesToChat(base, makeRoute({ reasoningEffortDefault: 'off' }));
    assert.equal('reasoning_effort' in off, false);
    const { chatBody: noField } = chatUpstream.responsesToChat(base, makeRoute());
    assert.equal(noField.reasoning_effort, 'medium');
    const { chatBody: unknown } = chatUpstream.responsesToChat(
      { ...base, reasoning: { effort: 'turbo' } },
      makeRoute({ reasoningEffortDefault: 'low' }),
    );
    assert.equal(unknown.reasoning_effort, 'low');
  });
});
// ── count_tokens ─────────────────────────────────────────────────────

describe('count_tokens', () => {
  it('returns ceil(bytes/4) of system+messages+tools', () => {
    const body = { system: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [] };
    const result = chatUpstream.anthropicCountTokens(body);
    const bytes = Buffer.byteLength(JSON.stringify(body.system) + JSON.stringify(body.messages) + JSON.stringify(body.tools), 'utf8');
    assert.equal(result.input_tokens, Math.ceil(bytes / 4));
  });
});
