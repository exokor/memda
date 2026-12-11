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
const chatUpstream = require('../lib/model-proxy/chat-upstream');
const { ResponsesSseTelemetry, MAX_FRAME_CHARS: MAX_RESPONSES_FRAME_CHARS } = require('../lib/model-proxy/responses-sse-telemetry');
const { SseEventParser } = require('../lib/model-proxy/sse-event-parser');
const { normalizeUpstreamOutcome, SAFE_MESSAGES } = require('../lib/model-proxy/upstream-outcome');
// the pure collaboration codec -- readable agent messages, declaration collection
// and the one translated function-call constructor.
const codec = require('../lib/model-proxy/collaboration-codec');
// Unique wire names for flattened namespace members (Bedrock duplicate-name 400).
const toolWireNames = require('../lib/model-proxy/tool-wire-names');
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
// ── Collaboration codec (readable delegation) ─────────────────
//
// The shapes below are the real captured ones:
// the V2 `collaboration` namespace plus
// a readable `agent_message` envelope, a task whose payload part is
// `encrypted_content`, and V1 `multi_agent_v1`. The probe captures themselves are
// not fixture files here -- these are the same structures, self-contained.

const NEW_TASK_TEXT = 'Message Type: NEW_TASK\nTask name: /root/probe_worker\nSender: /root\nPayload:\nReply with exactly the number 51.';
const FOLLOWUP_TEXT = 'Message Type: FOLLOW_UP\nTask name: /root/probe_worker\nSender: /root\nPayload:\nNow double it.';
const FINAL_ANSWER_TEXT = 'Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/probe_worker\nPayload:\n51';
const COLLAB_FUNCTIONS = {
  spawn_agent: { type: 'function', name: 'spawn_agent', description: 'Spawns an agent', parameters: { type: 'object', properties: {} } },
  send_message: { type: 'function', name: 'send_message', description: 'Sends a message', parameters: { type: 'object', properties: {} } },
  followup_task: { type: 'function', name: 'followup_task', description: 'Follow-up task', parameters: { type: 'object', properties: {} } },
  wait_agent: { type: 'function', name: 'wait_agent', description: 'Waits for an agent', parameters: { type: 'object', properties: {} } },
};
const COLLAB_NAMESPACE_TOOL = {
  type: 'namespace',
  name: 'collaboration',
  description: 'Tools for spawning and managing sub-agents.',
  tools: Object.values(COLLAB_FUNCTIONS),
};
const V1_NAMESPACE_TOOL = {
  type: 'namespace',
  name: 'multi_agent_v1',
  description: '',
  tools: [
    { type: 'function', name: 'spawn_agent', description: 'v1 spawn', parameters: { type: 'object', properties: {} } },
    { type: 'function', name: 'wait_agent', description: 'v1 wait', parameters: { type: 'object', properties: {} } },
  ],
};
function agentMessageItem(text, { author = '/root', recipient = '/root/probe_worker', id = 'amsg_1' } = {}) {
  return { type: 'agent_message', id, author, recipient, content: [{ type: 'input_text', text }] };
}
function userTurn(text) {
  return { type: 'message', role: 'user', content: [{ type: 'input_text', text }] };
}
function chatToolCallJson(name, args) {
  return {
    id: 'chatcmpl-collab',
    choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', tool_calls: [
      { id: 'call_1', type: 'function', function: { name, arguments: args } },
    ] } }],
    usage: { prompt_tokens: 3, completion_tokens: 2 },
  };
}
function sseDataOf(frame) {
  return JSON.parse(frame.match(/^data: (.*)$/m)[1]);
}
// ── streaming: Responses SSE event sequence ─────────────────────────

describe('streaming — Responses SSE event sequence', () => {
  it('emits response.created, output_item.added, output_text.delta, function_call_arguments.delta/done, output_item.done, response.completed, in order', () => {
    const transformer = new chatUpstream.ChatDeltaToResponsesSse({ model: 'codex-x', route: makeRoute() });
    const allFrames = [];
    const push = (chunk) => allFrames.push(...transformer.onChunk(chunk));

    push({ choices: [{ delta: { content: 'Hi' } }] });
    push({
      choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'exec_command', arguments: '' } }] } }],
    });
    push({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"cmd":"ls"}' } }] } }] });
    push({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 2 } });
    // response.completed only comes from end() now (never from onChunk).
    allFrames.push(...transformer.end());

    const events = allFrames.map((f) => f.match(/^event: (\S+)/m)[1]);
    assert.deepEqual(events, [
      'response.created',
      'response.output_item.added', // message
      'response.output_text.delta',
      'response.output_item.added', // function_call
      'response.function_call_arguments.delta',
      'response.output_item.done', // message closed
      'response.function_call_arguments.done',
      'response.output_item.done', // function_call closed
      'response.completed',
    ]);

    // response.completed's response.output[] must carry the
    // FULL aggregated turn (message + function_call with complete arguments), not
    // an empty array. A real codex exec silently ended the turn without ever
    // invoking the tool when this was empty -- it reads the completed snapshot,
    // not the incremental events, for what to act on.
    const dataOf = (frame) => JSON.parse(frame.match(/^data: (.*)$/m)[1]);
    const completedFrame = allFrames[allFrames.length - 1];
    const completedData = dataOf(completedFrame);
    assert.equal(completedData.response.status, 'completed');
    const outputTypes = completedData.response.output.map((o) => o.type);
    assert.deepEqual(outputTypes, ['message', 'function_call']);
    assert.equal(completedData.response.output[0].content[0].text, 'Hi');
    assert.equal(completedData.response.output[1].name, 'exec_command');
    assert.equal(completedData.response.output[1].call_id, 'call_1');
    assert.equal(completedData.response.output[1].arguments, '{"cmd":"ls"}');

    const messageDoneFrame = allFrames[5];
    assert.equal(dataOf(messageDoneFrame).item.content[0].text, 'Hi');
    const toolDoneFrame = allFrames[7];
    assert.equal(dataOf(toolDoneFrame).item.arguments, '{"cmd":"ls"}');
  });

  it('reports a missing finish_reason as an error without response.completed', () => {
    const transformer = new chatUpstream.ChatDeltaToResponsesSse({ model: 'codex-x', route: makeRoute() });
    const frames = [
      ...transformer.onChunk({ choices: [{ delta: { content: 'partial' } }] }),
      ...transformer.end(),
    ];
    const events = frames.map((frame) => frame.match(/^event: (\S+)/m)[1]);
    assert.deepEqual(events, ['response.created', 'response.output_item.added', 'response.output_text.delta', 'response.failed']);
    assert.equal(events.includes('response.completed'), false);
    const failed = JSON.parse(frames.at(-1).match(/^data: (.*)$/m)[1]);
    assert.equal(failed.response.status, 'failed');
    assert.equal(typeof failed.response.error.type, 'string');
    assert.equal(typeof failed.response.error.code, 'string');
  });

  it('provider failure after a partial tool call emits failure without completing that tool', () => {
    const transformer = new chatUpstream.ChatDeltaToResponsesSse({ model: 'codex-x', route: makeRoute() });
    const frames = [
      ...transformer.onChunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_partial', function: { name: 'exec_command', arguments: '{' } }] } }] }),
      ...transformer.fail(normalizeUpstreamOutcome({ body: { error: { code: 'server_is_overloaded', message: 'private' } } })),
    ];
    const events = frames.map((frame) => frame.match(/^event: (\S+)/m)[1]);
    assert.equal(events.at(-1), 'response.failed');
    assert.equal(events.includes('response.output_item.done'), false);
    assert.equal(events.includes('response.completed'), false);
    assert.equal(frames.at(-1).includes('private'), false);
  });
});
describe('collaboration codec — readable agent messages', () => {
  it('a V1 turn is unchanged while V2 initial/follow-up/final messages survive in order with attribution', () => {
    const v1 = chatUpstream.responsesToChat({
      model: 'x',
      tools: [V1_NAMESPACE_TOOL],
      input: [userTurn('go'), agentMessageItem(FINAL_ANSWER_TEXT, { author: '/root/probe_worker', recipient: '/root' })],
    }, makeRoute());
    assert.equal(v1.error, undefined);
    const v1Texts = v1.chatBody.messages.filter((m) => m.role === 'user').map((m) => m.content);
    assert.deepEqual(v1Texts, ['go', FINAL_ANSWER_TEXT]);

    const v2 = chatUpstream.responsesToChat({
      model: 'x',
      tools: [COLLAB_NAMESPACE_TOOL],
      input: [
        userTurn('go'),
        agentMessageItem(NEW_TASK_TEXT),
        agentMessageItem(FOLLOWUP_TEXT, { id: 'amsg_2' }),
        agentMessageItem(FINAL_ANSWER_TEXT, { author: '/root/probe_worker', recipient: '/root', id: 'amsg_3' }),
      ],
    }, makeRoute());
    assert.equal(v2.error, undefined);
    assert.deepEqual(
      v2.chatBody.messages.filter((m) => m.role === 'user').map((m) => m.content),
      ['go', NEW_TASK_TEXT, FOLLOWUP_TEXT, FINAL_ANSWER_TEXT],
    );
    // Attribution is preserved byte-exactly and never duplicated by the codec
    // (exactly one "Message Type:" envelope per message) ...
    assert.equal(NEW_TASK_TEXT.split('Message Type:').length, 2);
    for (const text of [NEW_TASK_TEXT, FINAL_ANSWER_TEXT]) {
      assert.equal(text.includes('Task name: /root'), true);
      assert.equal(text.includes('Sender: /root'), true);
    }
    // ... and agent content is never promoted into system instructions.
    assert.equal(v2.chatBody.messages.some((m) => m.role === 'system'), false);
  });

  it('flushes the assistant run before the agent message, so one model step stays one assistant message', () => {
    const { chatBody } = chatUpstream.responsesToChat({
      model: 'x',
      input: [
        userTurn('go'),
        { type: 'reasoning', id: 'rs_1', summary: [], content: [{ type: 'reasoning_text', text: 'think' }] },
        { type: 'function_call', call_id: 'c1', name: 'wait_agent', arguments: '{"timeout_ms":20000}' },
        agentMessageItem(FINAL_ANSWER_TEXT, { author: '/root/probe_worker', recipient: '/root' }),
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'after' }] },
      ],
    }, makeRoute({ reasoningField: 'reasoning_content' }));
    assert.deepEqual(chatBody.messages.map((m) => m.role), ['user', 'assistant', 'user', 'assistant']);
    assert.equal(chatBody.messages[1].reasoning_content, 'think');
    assert.equal(chatBody.messages[1].tool_calls[0].function.name, 'wait_agent');
    assert.equal(chatBody.messages[2].content, FINAL_ANSWER_TEXT);
    assert.equal(chatBody.messages[3].content, 'after');
  });

  it('an unwrapped agent message gets deterministic JSON author/recipient metadata, never a system instruction', () => {
    const { chatBody } = chatUpstream.responsesToChat({
      model: 'x',
      input: [agentMessageItem('bare agent text', { author: '/root', recipient: '/root/worker' })],
    }, makeRoute());
    assert.deepEqual(chatBody.messages, [
      { role: 'user', content: '{"agent_message":{"author":"/root","recipient":"/root/worker"}}\nbare agent text' },
    ]);
  });

  it('refuses opaque, unknown, malformed and empty task content before any upstream request, with no payload in the error', () => {
    const cases = [
      // the payload part is ciphertext, and it is never reinterpreted as
      // plaintext however readable it looks.
      ['unsupported_history', [{
        type: 'agent_message', id: 'amsg_1', author: '/root', recipient: '/root/probe_worker',
        content: [
          { type: 'input_text', text: 'Message Type: NEW_TASK\nTask name: /root/probe_worker\nSender: /root\nPayload:\n' },
          { type: 'encrypted_content', encrypted_content: 'TASK_PAYLOAD_SENTINEL' },
        ],
      }]],
      ['unsupported_history', [{ type: 'agent_message', author: '/root', content: [{ type: 'input_text', text: 'header', encrypted_content: '' }] }]],
      ['unsupported_collaboration_item', [{ type: 'agent_message', author: '/root', content: [{ type: 'output_text', text: 'TASK_PAYLOAD_SENTINEL' }] }]],
      ['unsupported_collaboration_item', [{ type: 'agent_message', author: '/root', content: [] }]],
      ['unsupported_collaboration_item', [{ type: 'agent_message', author: '/root', content: [{ type: 'input_text', text: '   \n ' }] }]],
      // A RECOGNIZED attribution envelope whose Payload tail is empty carries no
      // task at all -- the header alone must not be forwarded as one.
      ['unsupported_collaboration_item', [{ type: 'agent_message', author: '/root', recipient: '/root/child', content: [{ type: 'input_text', text: 'Message Type: NEW_TASK\nTask name: /root/child\nSender: /root\nPayload:\n' }] }]],
      ['unsupported_collaboration_item', [{ type: 'agent_message', author: '/root', content: [{ type: 'input_text', text: 'Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/child\nPayload:\n  \n' }] }]],
      ['unsupported_collaboration_item', [{ type: 'agent_message', author: '/root', content: ['TASK_PAYLOAD_SENTINEL'] }]],
      ['invalid_collaboration_metadata', [{ type: 'agent_message', author: 7, content: [{ type: 'input_text', text: 'hi' }] }]],
    ];
    for (const [code, input] of cases) {
      const result = chatUpstream.responsesToChat({ model: 'x', input }, makeRoute());
      assert.equal(result.error.status, 400, `expected a refusal for ${code}`);
      assert.equal(result.error.body.error.type, 'invalid_request_error');
      assert.equal(result.error.body.error.code, code);
      assert.equal(typeof result.error.body.error.itemIndex, 'number');
      assert.equal(typeof result.error.body.error.field, 'string');
      assert.equal(typeof result.error.body.error.itemType, 'string');
      assert.equal(result.chatBody, undefined, 'a refused input never produces an upstream body');
      assert.equal(JSON.stringify(result.error).includes('TASK_PAYLOAD_SENTINEL'), false);
    }
  });

  it('codec: validateCollaborationInput reports the protocol mode and agentMessageToChat is a pure function', () => {
    assert.equal(codec.validateCollaborationInput({ input: [userTurn('hi')] }).value.mode, 'none');
    assert.equal(codec.validateCollaborationInput({ tools: [V1_NAMESPACE_TOOL], input: [] }).value.mode, 'codex-v1');
    assert.equal(codec.validateCollaborationInput({ tools: [COLLAB_NAMESPACE_TOOL], input: [] }).value.mode, 'codex-v2');
    assert.equal(codec.validateCollaborationInput({ input: [agentMessageItem(NEW_TASK_TEXT)] }).value.mode, 'unknown');

    const item = agentMessageItem(NEW_TASK_TEXT);
    const before = JSON.stringify(item);
    assert.deepEqual(codec.agentMessageToChat(item, 0), { ok: true, value: { role: 'user', content: NEW_TASK_TEXT } });
    assert.equal(JSON.stringify(item), before, 'the codec must not mutate its input');
    assert.deepEqual(codec.validateCollaborationInput({ input: 'hi' }).value.items, [userTurn('hi')]);
    assert.deepEqual(codec.validateCollaborationInput(null).value.items, []);
  });

  it('an empty Payload tail refuses while nonempty task and reply text stay byte-exact', () => {
    const empty = chatUpstream.responsesToChat({
      model: 'x',
      input: [{ type: 'agent_message', author: '/root', recipient: '/root/child', content: [{ type: 'input_text', text: 'Message Type: NEW_TASK\nTask name: /root/child\nSender: /root\nPayload:\n' }] }],
    }, makeRoute());
    assert.equal(empty.error.status, 400);
    assert.equal(empty.error.body.error.code, 'unsupported_collaboration_item');
    assert.equal(empty.error.body.error.field, 'text');
    assert.equal(empty.error.body.error.itemType, 'agent_message');

    // A multi-part message (header part + payload part, the ciphertext-payload shape with plaintext
    // parts) concatenates with no separator and keeps the envelope byte-exact.
    const parts = chatUpstream.responsesToChat({
      model: 'x',
      input: [{ type: 'agent_message', author: '/root', recipient: '/root/probe_worker', content: [
        { type: 'input_text', text: 'Message Type: NEW_TASK\nTask name: /root/probe_worker\nSender: /root\nPayload:\n' },
        { type: 'input_text', text: 'Reply with exactly the number 51.' },
      ] }],
    }, makeRoute());
    assert.deepEqual(parts.chatBody.messages, [{ role: 'user', content: NEW_TASK_TEXT }]);
  });

  it('refusals carry fixed labels only — a private sentinel name/type/role is never echoed', () => {
    const sentinel = 'SYNTHETIC_PRIVATE_SENTINEL';
    const fn = (name) => ({ type: 'function', name, parameters: { type: 'object' } });
    const cases = [
      ['collision-member-name', {
        tools: [
          { type: 'namespace', name: 'collaboration', tools: [fn(sentinel)] },
          { type: 'namespace', name: 'other', tools: [fn(sentinel)] },
        ],
        input: [userTurn('go')],
      }],
      ['collision-namespace-name', {
        tools: [
          { type: 'namespace', name: 'collaboration', tools: [] },
          { type: 'namespace', name: 'collaboration', description: sentinel, tools: [] },
        ],
        input: [userTurn('go')],
      }],
      ['opaque-unknown-item-type', { input: [{ type: sentinel, encrypted_content: sentinel }] }],
      ['unknown-item-type-with-args', { input: [{ type: sentinel, encrypted_function_args: sentinel }] }],
      ['additional-tools-role', { input: [{ type: 'additional_tools', role: sentinel, tools: [fn('synthetic')] }] }],
      ['malformed-args-metadata', { input: [{ type: 'function_call', call_id: 'c1', name: sentinel, encrypted_function_args: sentinel }] }],
    ];
    for (const [label, body] of cases) {
      const result = chatUpstream.responsesToChat({ model: 'x', ...body }, makeRoute());
      assert.equal(result.error.status, 400, label);
      assert.equal(JSON.stringify(result.error).includes(sentinel), false, `${label} must not echo provider text`);
      assert.equal(codec.DIAGNOSTIC_FIELDS.includes(result.error.body.error.field), true, `${label}: field ${result.error.body.error.field}`);
      assert.equal(codec.REPORTED_ITEM_TYPES.includes(result.error.body.error.itemType), true, `${label}: itemType ${result.error.body.error.itemType}`);
      assert.equal(result.chatBody, undefined);
    }
    const unknownType = chatUpstream.responsesToChat({ model: 'x', input: [{ type: sentinel, encrypted_content: sentinel }] }, makeRoute());
    assert.equal(unknownType.error.body.error.itemType, 'unknown');
    const collision = chatUpstream.responsesToChat({ model: 'x', tools: [
      { type: 'namespace', name: 'collaboration', tools: [fn(sentinel)] },
      { type: 'namespace', name: 'other', tools: [fn(sentinel)] },
    ], input: [userTurn('go')] }, makeRoute());
    assert.equal(collision.error.body.error.code, 'ambiguous_tool_namespace');
    assert.equal(collision.error.body.error.field, 'tools');
  });

  it('an additional_tools container is trusted only as a developer item', () => {
    const declaration = { type: 'function', name: 'synthetic_tool', parameters: { type: 'object' } };
    for (const role of ['user', 'system', 'assistant', '', null, undefined, 7]) {
      const result = chatUpstream.responsesToChat({
        model: 'x',
        input: [{ type: 'additional_tools', role, tools: [declaration] }, userTurn('go')],
      }, makeRoute());
      assert.equal(result.error.status, 400, `role ${JSON.stringify(role)} must refuse`);
      assert.equal(result.error.body.error.code, 'unsupported_collaboration_item');
      assert.equal(result.error.body.error.field, 'role');
      assert.equal(result.error.body.error.itemType, 'additional_tools');
    }
    const accepted = chatUpstream.responsesToChat({
      model: 'x',
      input: [{ type: 'additional_tools', role: 'developer', tools: [declaration] }, userTurn('go')],
    }, makeRoute());
    assert.deepEqual(accepted.chatBody.tools.map((t) => t.function.name), ['synthetic_tool']);
  });
});
describe('collaboration call marker — four output surfaces', () => {
  const ROUTE = makeRoute();
  const ARGS = '{"task_name":"probe_worker"}';
  const toolsFor = (tools) => ({ model: 'x', tools, input: [userTurn('go')] });

  it('the nonstream output marks exactly the three collaboration operations', () => {
    const { toolNamespaceMap } = chatUpstream.responsesToChat(toolsFor([COLLAB_NAMESPACE_TOOL]), ROUTE);
    for (const name of ['spawn_agent', 'send_message', 'followup_task']) {
      const resp = chatUpstream.chatResponseToResponses(chatToolCallJson(name, ARGS), { model: 'codex-x', route: ROUTE, toolNamespaceMap });
      const fc = resp.output.find((item) => item.type === 'function_call');
      assert.equal(fc.name, name);
      assert.equal(fc.namespace, 'collaboration');
      assert.equal(fc.call_id, 'call_1');
      assert.equal(fc.arguments, ARGS);
      assert.equal(fc.status, 'completed');
      assert.deepEqual(fc.encrypted_function_args, [], `${name} must be marked readable plaintext`);
    }
    // A namespace member that is NOT a collaboration operation stays untouched.
    const wait = chatUpstream.chatResponseToResponses(chatToolCallJson('wait_agent', '{}'), { model: 'codex-x', route: ROUTE, toolNamespaceMap });
    const waitFc = wait.output.find((item) => item.type === 'function_call');
    assert.equal('encrypted_function_args' in waitFc, false);
    assert.equal(waitFc.namespace, 'collaboration');
  });

  it('a V1 (multi_agent_v1) call, an ordinary call and a custom tool call never get the marker', () => {
    const v1 = chatUpstream.responsesToChat(toolsFor([V1_NAMESPACE_TOOL]), ROUTE);
    const v1Resp = chatUpstream.chatResponseToResponses(chatToolCallJson('spawn_agent', ARGS), { model: 'codex-x', route: ROUTE, toolNamespaceMap: v1.toolNamespaceMap });
    const v1Fc = v1Resp.output.find((item) => item.type === 'function_call');
    assert.equal(v1Fc.namespace, 'multi_agent_v1');
    assert.equal('encrypted_function_args' in v1Fc, false, 'V1 is a different wire contract and stays byte-unchanged');

    const plain = chatUpstream.responsesToChat({ model: 'x', input: [userTurn('go')], tools: [{ type: 'function', name: 'spawn_agent', parameters: { type: 'object' } }] }, ROUTE);
    const plainResp = chatUpstream.chatResponseToResponses(chatToolCallJson('spawn_agent', ARGS), { model: 'codex-x', route: ROUTE, toolNamespaceMap: plain.toolNamespaceMap });
    const plainFc = plainResp.output.find((item) => item.type === 'function_call');
    assert.equal('namespace' in plainFc, false);
    assert.equal('encrypted_function_args' in plainFc, false, 'no namespace means no collaboration call');
  });

  it('the streaming added/done/completed surfaces agree on identity and the marker across fragmented arguments', () => {
    const { toolNamespaceMap, customToolNames } = chatUpstream.responsesToChat(toolsFor([COLLAB_NAMESPACE_TOOL]), ROUTE);
    const transformer = new chatUpstream.ChatDeltaToResponsesSse({ model: 'codex-x', route: ROUTE, toolNamespaceMap, customToolNames });
    const frames = [];
    frames.push(...transformer.onChunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'spawn_agent', arguments: '{"task' } }] } }] }));
    frames.push(...transformer.onChunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '_name":"probe' } }] } }] }));
    frames.push(...transformer.onChunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '_worker"}' } }] } }] }));
    frames.push(...transformer.onChunk({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 2, completion_tokens: 1 } }));
    frames.push(...transformer.end());

    const added = sseDataOf(frames.find((f) => f.includes('response.output_item.added'))).item;
    const done = sseDataOf(frames.find((f) => f.includes('response.output_item.done'))).item;
    const completed = sseDataOf(frames.at(-1)).response.output.filter((item) => item.type === 'function_call');
    assert.equal(completed.length, 1, 'the completed snapshot carries exactly one function_call item');

    for (const item of [added, done, completed[0]]) {
      assert.equal(item.name, 'spawn_agent');
      assert.equal(item.namespace, 'collaboration');
      assert.equal(item.call_id, 'call_1');
      assert.deepEqual(item.encrypted_function_args, []);
    }
    assert.equal(added.status, 'in_progress');
    assert.equal(added.arguments, '');
    assert.equal(done.status, 'completed');
    assert.equal(done.id, added.id);
    assert.equal(completed[0].id, added.id);
    assert.equal(done.arguments, ARGS);
    assert.equal(completed[0].arguments, ARGS);

    // The fragmented argument deltas keep their exact order and content.
    assert.deepEqual(
      frames.filter((f) => f.includes('function_call_arguments.delta')).map((f) => sseDataOf(f).delta),
      ['{"task', '_name":"probe', '_worker"}'],
    );
  });

  it('the streaming surfaces of an unrelated namespace with the same member name carry no marker', () => {
    const { toolNamespaceMap } = chatUpstream.responsesToChat(toolsFor([V1_NAMESPACE_TOOL]), ROUTE);
    const transformer = new chatUpstream.ChatDeltaToResponsesSse({ model: 'codex-x', route: ROUTE, toolNamespaceMap });
    const frames = [
      ...transformer.onChunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_v1', function: { name: 'spawn_agent', arguments: ARGS } }] } }] }),
      ...transformer.onChunk({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: {} }),
      ...transformer.end(),
    ];
    const items = frames.filter((f) => f.includes('output_item.added') || f.includes('output_item.done')).map((f) => sseDataOf(f).item);
    items.push(...sseDataOf(frames.at(-1)).response.output.filter((item) => item.type === 'function_call'));
    assert.equal(items.length, 3);
    for (const item of items) {
      assert.equal(item.namespace, 'multi_agent_v1');
      assert.equal('encrypted_function_args' in item, false);
    }
  });

  it('makeTranslatedFunctionCall is the single constructor: the marker is namespace-exact', () => {
    const fields = { id: 'fc_1', callId: 'call_1', name: 'spawn_agent', arguments: ARGS, status: 'completed' };
    assert.deepEqual(codec.makeTranslatedFunctionCall({ ...fields, namespace: 'collaboration' }), {
      type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'spawn_agent', arguments: ARGS, status: 'completed',
      namespace: 'collaboration', encrypted_function_args: [],
    });
    // Each of the three operations, and only these three, in the exact namespace.
    for (const name of codec.COLLABORATION_OPERATIONS) {
      assert.deepEqual(codec.makeTranslatedFunctionCall({ ...fields, name, namespace: 'collaboration' }).encrypted_function_args, []);
    }
    for (const [name, namespace] of [
      ['wait_agent', 'collaboration'], ['spawn_agent', 'multi_agent_v1'], ['spawn_agent', 'collaboration_v2'],
      ['spawn_agent', ''], ['spawn_agent', undefined], ['spawn_agent', null],
    ]) {
      const item = codec.makeTranslatedFunctionCall({ ...fields, name, namespace });
      assert.equal('encrypted_function_args' in item, false, `${namespace}/${name} must stay unchanged`);
      assert.equal('namespace' in item, typeof namespace === 'string' && namespace.length > 0);
    }
  });
});
describe('collaboration declarations and metadata', () => {
  const PLAIN_EXEC = { type: 'function', name: 'exec_command', description: 'Runs a command', parameters: { type: 'object', properties: {} } };

  it('declarations from a developer additional_tools item survive and equivalent duplicates deduplicate', () => {
    const { chatBody, toolNamespaceMap, customToolNames } = chatUpstream.responsesToChat({
      model: 'x',
      tools: [COLLAB_NAMESPACE_TOOL, PLAIN_EXEC],
      input: [
        { type: 'additional_tools', id: 'at_1', role: 'developer', tools: [COLLAB_NAMESPACE_TOOL, PLAIN_EXEC, {
          type: 'custom', name: 'apply_patch', description: 'Apply a patch',
        }] },
        userTurn('go'),
      ],
    }, makeRoute());
    assert.deepEqual(chatBody.tools.map((t) => t.function.name), ['spawn_agent', 'send_message', 'followup_task', 'wait_agent', 'exec_command', 'apply_patch']);
    assert.equal(toolNamespaceMap.spawn_agent, 'collaboration');
    assert.equal(customToolNames.has('apply_patch'), true);

    // An additional_tools-only body declares its tools instead of silently
    // dropping them (the pre-fix behaviour: zero tools, no error).
    const additionalOnly = chatUpstream.responsesToChat({
      model: 'x',
      input: [{ type: 'additional_tools', role: 'developer', tools: [COLLAB_NAMESPACE_TOOL] }, userTurn('go')],
    }, makeRoute());
    assert.deepEqual(additionalOnly.chatBody.tools.map((t) => t.function.name), ['spawn_agent', 'send_message', 'followup_task', 'wait_agent']);
    assert.equal(additionalOnly.toolNamespaceMap.spawn_agent, 'collaboration');
    // A declaration-only item is invisible to the chat wire and must not split a
    // model step into two assistant messages.
    assert.deepEqual(additionalOnly.chatBody.messages, [{ role: 'user', content: 'go' }]);
  });

  it('a flattening collision on a collaboration member refuses as ambiguous_tool_namespace', () => {
    const otherNamespace = {
      type: 'namespace', name: 'collaboration_helpers', description: '',
      tools: [{ type: 'function', name: 'spawn_agent', description: 'different', parameters: { type: 'object', properties: {} } }],
    };
    const result = chatUpstream.responsesToChat({
      model: 'x', tools: [COLLAB_NAMESPACE_TOOL],
      input: [{ type: 'additional_tools', role: 'developer', tools: [otherNamespace] }, userTurn('go')],
    }, makeRoute());
    assert.equal(result.error.status, 400);
    assert.equal(result.error.body.error.code, 'ambiguous_tool_namespace');
    // The diagnostic never carries the colliding name itself (fixed label only).
    assert.equal(result.error.body.error.field, 'tools');
    assert.equal(JSON.stringify(result.error).includes('spawn_agent'), false);
    assert.equal(result.error.body.error.itemType, 'additional_tools');
    assert.equal(result.chatBody, undefined);
  });

  it('two protocols claiming the same member name, and a malformed collaboration container, both refuse', () => {
    const bothProtocols = chatUpstream.responsesToChat({
      model: 'x', tools: [COLLAB_NAMESPACE_TOOL, V1_NAMESPACE_TOOL], input: [userTurn('go')],
    }, makeRoute());
    assert.equal(bothProtocols.error.body.error.code, 'ambiguous_tool_namespace');

    const malformedContainer = chatUpstream.responsesToChat({
      model: 'x', tools: [{ type: 'namespace', name: 'collaboration', tools: 'not-an-array' }], input: [userTurn('go')],
    }, makeRoute());
    assert.equal(malformedContainer.error.body.error.code, 'unsupported_collaboration_item');
    assert.equal(malformedContainer.error.body.error.field, 'tools');

    const malformedAdditionalTools = chatUpstream.responsesToChat({
      model: 'x', input: [{ type: 'additional_tools', role: 'developer', tools: { secret: 'TASK_PAYLOAD_SENTINEL' } }, userTurn('go')],
    }, makeRoute());
    assert.equal(malformedAdditionalTools.error.status, 400);
    assert.equal(malformedAdditionalTools.error.body.error.code, 'unsupported_collaboration_item');
    assert.equal(JSON.stringify(malformedAdditionalTools.error).includes('TASK_PAYLOAD_SENTINEL'), false);
  });

  it('does not reject unrelated hosted namespaces that flatten to the same member name, and emits them under distinct qualified wire names', () => {
    const ns = (name, member) => ({ type: 'namespace', name, description: '', tools: [{ type: 'function', name: member, parameters: { type: 'object', properties: {} } }] });
    const { chatBody, error, toolWireNames } = chatUpstream.responsesToChat({
      model: 'x',
      tools: [ns('mcp__ext_1', 'tool_1'), ns('mcp__ext_2', 'tool_1'), { type: 'web_search', external_web_access: false }],
      input: [userTurn('go')],
    }, makeRoute());
    assert.equal(error, undefined);
    // Fix: no more duplicate names (Bedrock rejected "The tool tool_1 is already
    // defined"); each unrelated namespace keeps its own qualified wire name.
    assert.deepEqual(chatBody.tools.map((t) => t.function.name), ['mcp__ext_1__tool_1', 'mcp__ext_2__tool_1']);
    assert.deepEqual(toolWireNames, {
      mcp__ext_1__tool_1: { name: 'tool_1', namespace: 'mcp__ext_1' },
      mcp__ext_2__tool_1: { name: 'tool_1', namespace: 'mcp__ext_2' },
    });
  });

  it('encrypted_function_args null/[] replays unchanged while nonempty or malformed metadata refuses instead of coercing to {}', () => {
    for (const metadata of [undefined, null, []]) {
      const result = chatUpstream.responsesToChat({
        model: 'x',
        input: [userTurn('go'), {
          type: 'function_call', call_id: 'call_1', name: 'spawn_agent', namespace: 'collaboration',
          arguments: '{"task_name":"probe_worker"}', encrypted_function_args: metadata,
        }],
      }, makeRoute());
      assert.equal(result.error, undefined, `metadata ${JSON.stringify(metadata)} is not ciphertext by itself`);
      const call = result.chatBody.messages.find((m) => m.tool_calls).tool_calls[0];
      assert.equal(call.function.arguments, '{"task_name":"probe_worker"}');
      assert.equal(call.function.name, 'spawn_agent');
    }
    const nonempty = chatUpstream.responsesToChat({
      model: 'x',
      input: [{ type: 'function_call', call_id: 'call_1', name: 'spawn_agent', encrypted_function_args: [{ any: 'opaque' }] }],
    }, makeRoute());
    assert.equal(nonempty.error.status, 400);
    assert.equal(nonempty.error.body.error.code, 'unsupported_history');
    assert.equal(nonempty.error.body.error.field, 'encrypted_function_args');

    for (const malformed of ['SYNTHETIC_OPAQUE', 7, true, { opaque: true }]) {
      const result = chatUpstream.responsesToChat({
        model: 'x',
        input: [{ type: 'function_call', call_id: 'call_1', name: 'spawn_agent', encrypted_function_args: malformed }],
      }, makeRoute());
      assert.equal(result.error.status, 400, `malformed ${JSON.stringify(malformed)} must refuse`);
      assert.equal(result.error.body.error.code, 'invalid_collaboration_metadata');
      assert.equal(result.error.body.error.field, 'encrypted_function_args');
      assert.equal(result.chatBody, undefined, 'a malformed call never falls back to an empty argument object');
      assert.equal(JSON.stringify(result.error).includes('SYNTHETIC_OPAQUE'), false);
    }
  });
});
describe('provider outcome and SSE parser contracts', () => {
  it('normalizes provider error classes to safe string fields and preserves numeric status separately', () => {
    const outcome = normalizeUpstreamOutcome({
      status: 404,
      body: { error: { code: 404, message: 'SECRET token and private prompt' } },
    });
    // A 404 is its own kind now, so the verdict names "this route does not
    // serve this model id" instead of "the request is invalid".
    assert.equal(outcome.kind, 'model_not_found');
    assert.equal(outcome.upstreamStatus, 404);
    assert.equal(outcome.upstreamCode, '404');
    assert.equal(outcome.error.code, 'model_not_found');
    assert.equal(outcome.retryable, false);
    assert.equal(typeof outcome.error.type, 'string');
    assert.equal(typeof outcome.error.code, 'string');
    assert.equal(typeof outcome.error.message, 'string');
    assert.equal(JSON.stringify(outcome).includes('SECRET'), false);
  });

  it('parses BOM, comments, multiline data and CRLF split across UTF-8 chunks', () => {
    const parser = new SseEventParser();
    const bytes = Buffer.from('\uFEFF: keepalive\r\nevent: message\r\ndata: {"choices":[\r\ndata: {"delta":{"content":"雪"}}]}\r\n\r\n', 'utf8');
    const utf8Split = bytes.indexOf(Buffer.from('雪')) + 1;
    const crlfSplit = bytes.indexOf(Buffer.from('\r\n')) + 1;
    const boundaries = [...new Set([0, crlfSplit, utf8Split, utf8Split + 1, bytes.length])].sort((a, b) => a - b);
    const events = [];
    for (let index = 1; index < boundaries.length; index++) {
      events.push(...parser.push(bytes.subarray(boundaries[index - 1], boundaries[index])));
    }
    assert.deepEqual(events, [{ event: 'message', data: { choices: [{ delta: { content: '雪' } }] } }]);
    assert.deepEqual(parser.end(), []);
  });

  it('accepts null usage on choice chunks and object usage on the final empty-choices chunk', () => {
    const parser = new SseEventParser();
    const events = parser.push([
      'data: {"choices":[{"delta":{"content":"hello"}}],"usage":null}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":null}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\n',
    ].join(''));
    assert.deepEqual(events.map((event) => event.data), [
      { choices: [{ delta: { content: 'hello' } }], usage: null },
      { choices: [{ delta: {}, finish_reason: 'stop' }], usage: null },
      { choices: [], usage: { prompt_tokens: 3, completion_tokens: 2 } },
    ]);
    assert.deepEqual(parser.end(), []);

    for (const usage of ['bad', []]) {
      const malformed = new SseEventParser().push(`data: ${JSON.stringify({ choices: [], usage })}\n\n`);
      assert.equal(malformed[0].parserCode, 'invalid_sse_shape');
    }
  });

  it('dispatches a complete blank-line boundary ended by CR at EOF, while rejecting a single data line', () => {
    const complete = new SseEventParser();
    const pushed = complete.push('data: {"choices":[{"delta":{"content":"x"}}]}\r\r');
    const ended = complete.end();
    assert.deepEqual([...pushed, ...ended], [
      { event: 'message', data: { choices: [{ delta: { content: 'x' } }] } },
    ]);

    const unterminated = new SseEventParser();
    unterminated.push('data: {"choices":[{"delta":{"content":"x"}}]}');
    assert.equal(unterminated.end()[0].parserCode, 'unterminated_sse_event');
  });

  it('signals malformed, oversized, and unterminated frames as failures', () => {
    const malformed = new SseEventParser();
    const malformedEvents = malformed.push('data: {not-json}\n\n');
    assert.equal(malformedEvents[0].parserCode, 'malformed_sse_json');
    assert.equal(malformed.push('data: {"choices":[]}\n\n').length, 0, 'a malformed frame is terminal');

    const oversized = new SseEventParser({ maxEventBytes: 32 });
    assert.equal(oversized.push(`data: ${'x'.repeat(80)}\n\n`)[0].parserCode, 'oversized_sse_event');

    const unterminated = new SseEventParser();
    unterminated.push('data: {"choices":[]}');
    assert.equal(unterminated.end()[0].parserCode, 'unterminated_sse_event');
  });

  it('accepts a large network chunk containing multiple individually bounded events', () => {
    const parser = new SseEventParser();
    const event = `data: ${JSON.stringify({ choices: [{ delta: { content: 'x'.repeat(600_000) } }] })}\n\n`;
    const events = parser.push(Buffer.from(event + event));
    assert.equal(events.length, 2);
    assert.equal(events.every((item) => item.data.choices[0].delta.content.length === 600_000), true);
  });

  it('rejects malformed decoded shapes before later valid events can complete the turn', () => {
    const parser = new SseEventParser();
    const malformed = parser.push('data: {"unexpected":"shape"}\n\n');
    assert.equal(malformed[0].parserCode, 'invalid_sse_shape');
    assert.equal(parser.push('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n').length, 0);
  });

  it('keeps unknown server errors retryable even when the provider returned HTTP 200', () => {
    const outcome = normalizeUpstreamOutcome({ body: { error: { code: 'vendor_internal', message: 'private' } }, status: 200 });
    assert.equal(outcome.kind, 'server_error');
    assert.equal(outcome.error.code, 'server_error');
    assert.equal(outcome.retryable, true);
    assert.equal(JSON.stringify(outcome).includes('private'), false);
  });

  it('maps provider failures to Anthropic native error envelopes and event:error frames', () => {
    const body = { error: { code: 'server_is_overloaded', message: 'private provider detail' } };
    const nonstream = chatUpstream.chatResponseToAnthropic(body, { model: 'm', route: makeRoute() });
    assert.deepEqual(nonstream, { type: 'error', error: { type: 'overloaded_error', message: 'The provider is temporarily overloaded.' } });

    const transformer = new chatUpstream.ChatDeltaToAnthropicSse({ model: 'm', route: makeRoute() });
    const frames = [
      ...transformer.onChunk({ choices: [{ delta: { content: 'partial' } }] }),
      ...transformer.fail(normalizeUpstreamOutcome({ body })),
    ];
    assert.equal(frames.at(-1).match(/^event: (\S+)/m)[1], 'error');
    const error = JSON.parse(frames.at(-1).match(/^data: (.+)$/m)[1]);
    assert.equal(error.error.type, 'overloaded_error');
    assert.equal(frames.at(-1).includes('private provider detail'), false);
    assert.equal(frames.some((frame) => frame.includes('message_stop')), false);
  });

  it('recognizes native SSE error events and the done sentinel', () => {
    const parser = new SseEventParser();
    const events = parser.push('event: error\ndata: {"error":{"code":"rate_limit_exceeded","message":"private"}}\n\n');
    assert.equal(events[0].failure.kind, 'rate_limit_exceeded');
    assert.equal(JSON.stringify(events[0]).includes('private'), false);
    const done = new SseEventParser().push('data: [DONE]\n\n');
    assert.deepEqual(done, [{ done: true, event: 'message' }]);
    const duplicateTerminal = new SseEventParser();
    duplicateTerminal.push('data: [DONE]\n\n');
    assert.equal(duplicateTerminal.push('data: [DONE]\n\n')[0].parserCode, 'event_after_done');
  });
});
// ── reasoning out on the Responses face ──────────────────────

describe('reasoning out — Responses stream', () => {
  it('a streamed reasoning_content becomes a reasoning item ordered first with reasoning_text content', () => {
    const transformer = new chatUpstream.ChatDeltaToResponsesSse({ model: 'codex-x', route: makeRoute({ reasoningField: 'reasoning_content' }) });
    const frames = [];
    frames.push(...transformer.onChunk({ choices: [{ delta: { reasoning_content: 'let me think' } }] }));
    frames.push(...transformer.onChunk({ choices: [{ delta: { content: 'answer' } }] }));
    frames.push(...transformer.onChunk({ choices: [{ delta: {}, finish_reason: 'stop' }] }));
    frames.push(...transformer.end());

    const completed = JSON.parse(frames.at(-1).match(/^data: (.*)$/m)[1]);
    assert.equal(completed.response.output[0].type, 'reasoning');
    assert.equal(completed.response.output[0].content[0].type, 'reasoning_text');
    assert.equal(completed.response.output[0].content[0].text, 'let me think');
    assert.equal(completed.response.output[1].type, 'message');
    assert.equal('encrypted_content' in completed.response.output[0], false);

    // The reasoning item closes with output_item.done BEFORE the message.
    const addedIdx = frames.findIndex((f) => f.includes('"type":"reasoning"'));
    const messageAddedIdx = frames.findIndex((f) => f.includes('response.output_item.added') && f.includes('"type":"message"'));
    assert.ok(addedIdx !== -1 && addedIdx < messageAddedIdx);
  });

  it('the detect list picks up reasoning_content on a route with no configured field', () => {
    const transformer = new chatUpstream.ChatDeltaToResponsesSse({ model: 'codex-x', route: makeRoute({ reasoningField: null }) });
    const frames = [];
    frames.push(...transformer.onChunk({ choices: [{ delta: { reasoning_content: 'detected' } }] }));
    frames.push(...transformer.onChunk({ choices: [{ delta: {}, finish_reason: 'stop' }] }));
    frames.push(...transformer.end());
    const completed = JSON.parse(frames.at(-1).match(/^data: (.*)$/m)[1]);
    assert.equal(completed.response.output[0].content[0].text, 'detected');
  });

  it('non-stream: reads reasoning via effectiveRoute field (reasoning_content)', () => {
    const resp = chatUpstream.chatResponseToResponses(
      { choices: [{ finish_reason: 'stop', message: { reasoning_content: 'planned', content: 'done' } }], usage: {} },
      { model: 'x', route: makeRoute({ reasoningField: 'reasoning_content' }) },
    );
    assert.equal(resp.output[0].type, 'reasoning');
    assert.equal(resp.output[0].content[0].text, 'planned');
    assert.equal(resp.output[1].content[0].text, 'done');
  });
});
// ── Truthful stop on the Responses face ───────────────────────

describe('truthful stop — Responses', () => {
  const terminal = (finish) => {
    const transformer = new chatUpstream.ChatDeltaToResponsesSse({ model: 'codex-x', route: makeRoute() });
    transformer.onChunk({ choices: [{ delta: { content: 'x' } }] });
    transformer.onChunk({ choices: [{ delta: {}, finish_reason: finish }] });
    const frames = transformer.end();
    const last = frames.at(-1);
    return { event: last.match(/^event: (\S+)/m)[1], data: JSON.parse(last.match(/^data: (.*)$/m)[1]) };
  };

  it('stream length -> response.incomplete with reason max_output_tokens', () => {
    const { event, data } = terminal('length');
    assert.equal(event, 'response.incomplete');
    assert.equal(data.response.status, 'incomplete');
    assert.deepEqual(data.response.incomplete_details, { reason: 'max_output_tokens' });
  });

  it('content_filter -> response.incomplete with reason content_filter', () => {
    const { event, data } = terminal('content_filter');
    assert.equal(event, 'response.incomplete');
    assert.equal(data.response.incomplete_details.reason, 'content_filter');
  });

  it('stop and tool_calls -> response.completed', () => {
    assert.equal(terminal('stop').event, 'response.completed');
    assert.equal(terminal('tool_calls').event, 'response.completed');
  });

  it('telemetry: the emitted incomplete frames map to stop=max_tokens via ResponsesSseTelemetry', () => {
    // The telemetry stop is derived by the existing
    // responses-sse-telemetry.js mapping (status:'incomplete' + reason
    // 'max_output_tokens' -> 'max_tokens'); feed the transformer's OWN frames
    // through the observer exactly as responses-face.js does.
    const transformer = new chatUpstream.ChatDeltaToResponsesSse({ model: 'codex-x', route: makeRoute() });
    const frames = [];
    frames.push(...transformer.onChunk({ choices: [{ delta: { content: 'x' } }] }));
    frames.push(...transformer.onChunk({ choices: [{ delta: {}, finish_reason: 'length' }] }));
    frames.push(...transformer.end());
    const observer = new ResponsesSseTelemetry();
    for (const f of frames) observer.push(f);
    const telemetry = {};
    observer.applyTo(telemetry);
    assert.equal(telemetry.stop, 'max_tokens');
    assert.equal(telemetry.streamIntegrity, 'complete');
  });

  it('non-stream: length/content_filter map to incomplete, stop/tool_calls to completed', () => {
    const nonstream = (finish) => chatUpstream.chatResponseToResponses(
      { choices: [{ finish_reason: finish, message: { content: 'x' } }], usage: {} }, { model: 'x', route: makeRoute() },
    );
    assert.equal(nonstream('length').status, 'incomplete');
    assert.deepEqual(nonstream('length').incomplete_details, { reason: 'max_output_tokens' });
    assert.equal(nonstream('content_filter').status, 'incomplete');
    assert.equal(nonstream('stop').status, 'completed');
    assert.equal(nonstream('tool_calls').status, 'completed');
    assert.equal(nonstream(undefined).status, 'failed');
  });
});
// ── The fold invariant over 500 seeded random histories ──────

describe('meta — fold invariant over 500 seeded random Responses histories', () => {
  // Deterministic PRNG (mulberry32) -- no Math.random, so a failure is reproducible.
  function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // Hosted / dropped types that legitimately vanish: the fold must never
  // silently lose any OTHER item.
  const DROPPED = new Set(['local_shell_call', 'web_search_call', 'tool_search_call', 'mcp_call', 'mcp_list_tools']);

  it('never emits two adjacent assistant messages; every tool id is in the preceding assistant; no non-dropped item is lost', () => {
    for (let seed = 1; seed <= 500; seed++) {
      const rnd = mulberry32(seed);
      const pick = () => Math.floor(rnd() * 6);
      const items = [];
      const expectedTexts = [];
      const expectedReasoning = [];
      const expectedCalls = [];
      const n = 1 + Math.floor(rnd() * 20);
      for (let i = 0; i < n; i++) {
        switch (pick()) {
          case 0: // assistant message
            items.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `t${seed}_${i}` }] });
            expectedTexts.push(`t${seed}_${i}`);
            break;
          case 1: // reasoning
            if (rnd() < 0.5) {
              items.push({ type: 'reasoning', id: `rs_${i}`, summary: [], content: [{ type: 'reasoning_text', text: `r${seed}_${i}` }] });
              expectedReasoning.push(`r${seed}_${i}`);
            }
            break;
          case 2: // function_call (+ its output sometimes)
            items.push({ type: 'function_call', call_id: `fc_${seed}_${i}`, name: 'exec_command', arguments: '{}' });
            expectedCalls.push(`fc_${seed}_${i}`);
            if (rnd() < 0.7) items.push({ type: 'function_call_output', call_id: `fc_${seed}_${i}`, output: `o${i}` });
            break;
          case 3: // custom_tool_call (+ its output sometimes)
            items.push({ type: 'custom_tool_call', call_id: `ctc_${seed}_${i}`, name: 'apply_patch', input: `p${i}` });
            expectedCalls.push(`ctc_${seed}_${i}`);
            if (rnd() < 0.7) items.push({ type: 'custom_tool_call_output', call_id: `ctc_${seed}_${i}`, output: `co${i}` });
            break;
          case 4: // user message
            items.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: `u${i}` }] });
            break;
          default: { // a dropped hosted item
            const type = [...DROPPED][Math.floor(rnd() * DROPPED.length)];
            items.push({ type, id: `drop_${i}` });
            break;
          }
        }
      }

      const { chatBody } = chatUpstream.responsesToChat({ model: 'x', input: items }, makeRoute());

      // No two adjacent assistant messages.
      for (let i = 1; i < chatBody.messages.length; i++) {
        if (chatBody.messages[i].role === 'assistant' && chatBody.messages[i - 1].role === 'assistant') {
          assert.fail(`seed ${seed}: adjacent assistant messages at ${i - 1},${i}: ${JSON.stringify(chatBody.messages)}`);
        }
      }
      // Every tool message's id appears in the immediately preceding assistant's tool_calls.
      for (let i = 0; i < chatBody.messages.length; i++) {
        const m = chatBody.messages[i];
        if (m.role !== 'tool') continue;
        const prev = chatBody.messages[i - 1];
        assert.ok(prev && prev.role === 'assistant' && Array.isArray(prev.tool_calls), `seed ${seed}: tool ${m.tool_call_id} not preceded by assistant tool_calls`);
        assert.ok(prev.tool_calls.some((tc) => tc.id === m.tool_call_id), `seed ${seed}: tool ${m.tool_call_id} missing from preceding assistant`);
      }
      // No non-dropped item is lost: every generated call id and every assistant
      // text / reasoning text survives somewhere in the chat body.
      const flat = JSON.stringify(chatBody);
      for (const id of expectedCalls) assert.ok(flat.includes(id), `seed ${seed}: call ${id} lost`);
      for (const t of expectedTexts) assert.ok(flat.includes(t), `seed ${seed}: text ${t} lost`);
      for (const r of expectedReasoning) assert.ok(flat.includes(r), `seed ${seed}: reasoning ${r} lost`);
      assert.equal(flat.includes('opaque'), false, `seed ${seed}: encrypted_content leaked into the chat body`);
    }
  });
});
// ── chatUsageToAnthropic + usage-truth streaming contract ────────

describe('chatUsageToAnthropic', () => {
  it('nets cached tokens out of input_tokens and surfaces them as cache_read_input_tokens', () => {
    assert.deepEqual(
      chatUpstream.chatUsageToAnthropic({ prompt_tokens: 100, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 60 } }),
      { input_tokens: 40, output_tokens: 7, cache_read_input_tokens: 60, cache_creation_input_tokens: 0 },
    );
  });

  it('defaults every field to 0 for missing/undefined usage', () => {
    assert.deepEqual(chatUsageToAnthropicDefault(), { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
  });

  function chatUsageToAnthropicDefault() {
    return chatUpstream.chatUsageToAnthropic(undefined);
  }

  it('never lets prompt_tokens - cached go negative', () => {
    const usage = chatUpstream.chatUsageToAnthropic({ prompt_tokens: 10, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 999 } });
    assert.equal(usage.input_tokens, 0);
  });
});
describe('ChatDeltaToAnthropicSse usage-only chunk + end() idempotency', () => {
  it('records usage from a trailing usage-only chunk (choices: []) that arrives after finish_reason', () => {
    const transformer = new chatUpstream.ChatDeltaToAnthropicSse({ model: 'claude-x', route: makeRoute() });
    transformer.onChunk({ choices: [{ delta: { content: 'hi' } }] });
    transformer.onChunk({ choices: [{ delta: {}, finish_reason: 'stop' }] });
    // no message_delta/message_stop yet -- onChunk never emits them.
    transformer.onChunk({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 60 } } });
    assert.deepEqual(transformer.usage, { input_tokens: 40, output_tokens: 7, cache_read_input_tokens: 60, cache_creation_input_tokens: 0 });
    assert.equal(transformer.stopReason, 'end_turn');
  });

  it('onChunk never emits message_delta/message_stop; end() emits them exactly once and is idempotent', () => {
    const transformer = new chatUpstream.ChatDeltaToAnthropicSse({ model: 'claude-x', route: makeRoute() });
    const frames = [];
    frames.push(...transformer.onChunk({ choices: [{ delta: { content: 'hi' } }] }));
    frames.push(...transformer.onChunk({ choices: [{ delta: {}, finish_reason: 'stop' }] }));
    assert.ok(!frames.some((f) => f.includes('message_delta') || f.includes('message_stop')));

    const endFrames = transformer.end();
    const events = endFrames.map((f) => f.match(/^event: (\S+)/m)[1]);
    assert.deepEqual(events, ['content_block_stop', 'message_delta', 'message_stop']);

    assert.deepEqual(transformer.end(), []); // idempotent
  });

  it('a stream with no finish_reason gets an error event and no fabricated Anthropic stop_reason', () => {
    const transformer = new chatUpstream.ChatDeltaToAnthropicSse({ model: 'claude-x', route: makeRoute() });
    transformer.onChunk({ choices: [{ delta: { content: 'hi' } }] });
    const endFrames = transformer.end();
    const events = endFrames.map((f) => f.match(/^event: (\S+)/m)[1]);
    assert.deepEqual(events, ['content_block_stop', 'error']);
    assert.equal(endFrames.some((frame) => frame.includes('"stop_reason"')), false);
  });

  it('does not count a tool call when the stream did not reach its terminal frame', () => {
    const transformer = new chatUpstream.ChatDeltaToAnthropicSse({ model: 'claude-x', route: makeRoute() });
    transformer.onChunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'Bash', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] });
    transformer.end({ interrupted: true });
    assert.equal(transformer.completedToolCalls, 0);
  });

  it('maps length to max_tokens and records incomplete tool calls and visible text bytes without content', () => {
    const transformer = new chatUpstream.ChatDeltaToAnthropicSse({ model: 'x', route: makeRoute() });
    transformer.onChunk({ choices: [{ delta: { content: 'visible π', tool_calls: [{ index: 0, id: 'call', function: { name: 'tool', arguments: '{"ok":' } }] } }] });
    transformer.onChunk({ choices: [{ delta: {}, finish_reason: 'length' }] });
    transformer.end();
    assert.equal(transformer.stopReason, 'max_tokens');
    assert.equal(transformer.completedToolCalls, 0);
    assert.equal(transformer.visibleTextBytes, Buffer.byteLength('visible π'));
    assert.equal(JSON.stringify({ calls: transformer.completedToolCalls, bytes: transformer.visibleTextBytes }).includes('visible'), false);
    const message = chatUpstream.chatResponseToAnthropic({ choices: [{ message: {}, finish_reason: 'length' }] }, { model: 'x', route: makeRoute() });
    assert.equal(message.stop_reason, 'max_tokens');
  });
});

// ── Unique wire names for flattened namespace members ────────────────────
//
// Regression for the Codex 0.172 first-turn 400: hosted namespaces whose members
// share a bare name (`_fetch`, `_search`, ...) used to flatten to DUPLICATE chat
// tool names, which AWS Bedrock rejects ("The tool _fetch is already defined at
// toolConfig.tools.226"). lib/model-proxy/tool-wire-names.js qualifies the
// colliding members so every emitted name is unique, and the response/history
// surfaces translate the qualified name back to the original bare name+namespace.
describe('unique wire names — flattening collisions (Bedrock already-defined 400)', () => {
  const member = (name, description) => ({ type: 'function', name, description, parameters: { type: 'object', properties: {} } });
  const nsTool = (name, members) => ({ type: 'namespace', name, description: '', tools: members });

  it('qualifies colliding namespace members while a top-level function keeps the bare name', () => {
    const { chatBody, toolNamespaceMap, toolWireNames: wire, error } = chatUpstream.responsesToChat({
      model: 'x',
      tools: [
        { type: 'function', name: '_fetch', description: 'top', parameters: { type: 'object', properties: {} } },
        nsTool('mcp__a', [member('_fetch', 'a')]),
        nsTool('mcp__b', [member('_fetch', 'b')]),
      ],
      input: [userTurn('go')],
    }, makeRoute());
    assert.equal(error, undefined);
    const names = chatBody.tools.map((t) => t.function.name);
    assert.deepEqual(names, ['_fetch', 'mcp__a_fetch', 'mcp__b_fetch']);
    assert.equal(new Set(names).size, names.length, 'every emitted tool name is unique');
    assert.equal(toolNamespaceMap._fetch, undefined, 'a qualified member is not in the bare-name map');
    assert.deepEqual(wire, {
      mcp__a_fetch: { name: '_fetch', namespace: 'mcp__a' },
      mcp__b_fetch: { name: '_fetch', namespace: 'mcp__b' },
    });
  });

  it('leaves a collision-free request byte-identical (bare names, empty wire map)', () => {
    const tools = [nsTool('mcp__memda', [member('search_memories', 'sm'), member('ask_memda', 'aw')])];
    const { chatBody, toolNamespaceMap, toolWireNames: wire } = chatUpstream.responsesToChat({
      model: 'x', tools, input: [userTurn('go')],
    }, makeRoute());
    assert.deepEqual(chatBody.tools, [
      { type: 'function', function: { name: 'search_memories', description: 'sm', parameters: { type: 'object', properties: {} } } },
      { type: 'function', function: { name: 'ask_memda', description: 'aw', parameters: { type: 'object', properties: {} } } },
    ]);
    assert.deepEqual(toolNamespaceMap, { search_memories: 'mcp__memda', ask_memda: 'mcp__memda' });
    assert.deepEqual(wire, {});
  });

  it('qualifies with `namespace + member` when the member starts with `_`, else `namespace + "__" + member`', () => {
    const plan = toolWireNames.planToolWireNames([
      nsTool('mcp__a', [member('_fetch', 'a')]),
      nsTool('mcp__a__other', [member('_fetch', 'b')]),
      nsTool('ns1', [member('fetch', 'c')]),
      nsTool('ns2', [member('fetch', 'd')]),
    ]);
    const byDeclDescription = plan.entries.map((e) => ({ w: e.wireName, d: e.decl.description }));
    assert.deepEqual(byDeclDescription, [
      { w: 'mcp__a_fetch', d: 'a' },
      { w: 'mcp__a__other_fetch', d: 'b' },
      { w: 'ns1__fetch', d: 'c' },
      { w: 'ns2__fetch', d: 'd' },
    ]);
  });

  it('drops a byte-equivalent duplicate member inside one namespace (no duplicate declaration, no collision)', () => {
    const plan = toolWireNames.planToolWireNames([
      nsTool('mcp__a', [member('_fetch', 'a'), member('_fetch', 'a')]),
    ]);
    assert.deepEqual(plan.entries.map((e) => e.wireName), ['_fetch']);
    assert.deepEqual(plan.toolNamespaceMap, { _fetch: 'mcp__a' });
    assert.deepEqual(plan.toolWireNames, {});
  });

  it('falls back to the 55-char + sha256 prefix form for a qualified name over 64 chars, and stays unique', () => {
    const longNs = `mcp__${'x'.repeat(90)}`;
    const { chatBody, toolWireNames: wire } = chatUpstream.responsesToChat({
      model: 'x',
      tools: [nsTool(longNs, [member('_fetch', 'a')]), nsTool('mcp__other', [member('_fetch', 'b')])],
      input: [userTurn('go')],
    }, makeRoute());
    const names = chatBody.tools.map((t) => t.function.name);
    assert.equal(names.length, 2);
    for (const n of names) {
      assert.ok(n.length <= 64, `${n} must be <= 64 chars`);
      assert.match(n, /^[A-Za-z0-9_-]{1,64}$/);
    }
    assert.equal(new Set(names).size, 2, 'hashed names stay unique');
    // The hashed name is deterministic: first 55 chars of the qualified name + '_' + 8 hex.
    const hash = require('node:crypto').createHash('sha256').update(`${longNs}\0_fetch`, 'utf8').digest('hex').slice(0, 8);
    assert.equal(names[0], `${toolWireNames.qualifiedWireName(longNs, '_fetch').slice(0, 55)}_${hash}`);
    assert.equal(wire[names[0]].name, '_fetch');
    assert.equal(wire[names[0]].namespace, longNs);
  });

  it('non-stream: a call named with a qualified wire name comes back as the bare name + namespace', () => {
    const { toolNamespaceMap, toolWireNames: wire } = chatUpstream.responsesToChat({
      model: 'x',
      tools: [
        { type: 'function', name: '_fetch', description: 'top', parameters: { type: 'object', properties: {} } },
        nsTool('mcp__a', [member('_fetch', 'a')]),
        nsTool('mcp__b', [member('_fetch', 'b')]),
      ],
      input: [userTurn('go')],
    }, makeRoute());
    const json = { id: 'c1', choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', tool_calls: [
      { id: 'call_a', type: 'function', function: { name: 'mcp__a_fetch', arguments: '{"q":1}' } },
      { id: 'call_b', type: 'function', function: { name: 'mcp__b_fetch', arguments: '{}' } },
      { id: 'call_top', type: 'function', function: { name: '_fetch', arguments: '{}' } },
    ] } }], usage: {} };
    const resp = chatUpstream.chatResponseToResponses(json, { model: 'x', route: makeRoute(), toolNamespaceMap, toolWireNames: wire });
    const calls = resp.output.filter((item) => item.type === 'function_call');
    assert.deepEqual(calls.map((c) => ({ id: c.call_id, name: c.name, ns: c.namespace })),
      [{ id: 'call_a', name: '_fetch', ns: 'mcp__a' }, { id: 'call_b', name: '_fetch', ns: 'mcp__b' }, { id: 'call_top', name: '_fetch', ns: undefined }]);
  });

  it('streaming: the added/done/completed surfaces translate the qualified wire name to bare name + namespace', () => {
    const { toolNamespaceMap, toolWireNames: wire } = chatUpstream.responsesToChat({
      model: 'x',
      tools: [nsTool('mcp__a', [member('_fetch', 'a')]), nsTool('mcp__b', [member('_fetch', 'b')])],
      input: [userTurn('go')],
    }, makeRoute());
    const transformer = new chatUpstream.ChatDeltaToResponsesSse({ model: 'x', route: makeRoute(), toolNamespaceMap, toolWireNames: wire });
    const frames = [
      ...transformer.onChunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_b', function: { name: 'mcp__b_fetch', arguments: '{}' } }] } }] }),
      ...transformer.onChunk({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: {} }),
      ...transformer.end(),
    ];
    const added = sseDataOf(frames.find((f) => f.includes('response.output_item.added'))).item;
    const done = sseDataOf(frames.find((f) => f.includes('response.output_item.done'))).item;
    const completed = sseDataOf(frames.at(-1)).response.output.filter((item) => item.type === 'function_call');
    assert.equal(completed.length, 1);
    for (const item of [added, done, completed[0]]) {
      assert.equal(item.name, '_fetch');
      assert.equal(item.namespace, 'mcp__b');
      assert.equal(item.call_id, 'call_b');
    }
  });

  it('history replay: a qualified member replays in tool_calls under the qualified name and still pairs by call_id', () => {
    const { chatBody } = chatUpstream.responsesToChat({
      model: 'x',
      tools: [nsTool('mcp__b', [member('_fetch', 'b')]), nsTool('mcp__a', [member('_fetch', 'a')])],
      input: [
        { type: 'function_call', call_id: 'call_b', name: '_fetch', namespace: 'mcp__b', arguments: '{"q":1}' },
        { type: 'function_call_output', call_id: 'call_b', output: 'ok' },
      ],
    }, makeRoute());
    const assistant = chatBody.messages.find((m) => m.tool_calls);
    assert.equal(assistant.tool_calls[0].function.name, 'mcp__b_fetch');
    assert.equal(assistant.tool_calls[0].id, 'call_b');
    const output = chatBody.messages.find((m) => m.role === 'tool');
    assert.equal(output.tool_call_id, 'call_b');
    assert.equal(output.content, 'ok');
  });

  it('unit: tool-wire-names is pure and deterministic, and keeps names inside the charset ceiling', () => {
    const decls = [
      { type: 'namespace', name: 'mcp__a', tools: [member('_fetch', 'a')] },
      { type: 'namespace', name: 'mcp__b', tools: [member('_fetch', 'b')] },
      { type: 'function', name: '_fetch', description: 'top', parameters: { type: 'object', properties: {} } },
    ];
    const a = toolWireNames.planToolWireNames(decls);
    const b = toolWireNames.planToolWireNames(decls);
    assert.deepEqual(a, b, 'same input -> same plan');
    assert.equal(toolWireNames.sanitizeWireName('a.b/c d'), 'a_b_c_d');
    assert.equal(toolWireNames.qualifiedWireName('mcp__a', '_fetch'), 'mcp__a_fetch');
    assert.equal(toolWireNames.qualifiedWireName('mcp__a', 'fetch'), 'mcp__a__fetch');
    assert.match(toolWireNames.hashedWireName('ns', 'member'), /^[A-Za-z0-9_-]{1,64}$/);
    assert.deepEqual(a.entries.map((e) => e.wireName), ['mcp__a_fetch', 'mcp__b_fetch', '_fetch']);
  });
});
