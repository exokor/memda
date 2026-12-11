'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildProviderMessagesForChat } = require('../chat/provider-messages');
const { UNANSWERED_TURN_MARKER } = require('../conversation/unanswered-turn-marker');

test('buildProviderMessagesForChat appends the accepted current turn when persisted history is stale', () => {
  const messages = buildProviderMessagesForChat({
    historyMessages: [],
    currentMessage: 'why can I not resume this session?',
    provider: 'anthropic',
    model: 'claude-opus-4-7',
  });

  assert.deepEqual(messages, [
    { role: 'user', content: 'why can I not resume this session?' },
  ]);
});

test('buildProviderMessagesForChat does not duplicate an already-loaded current turn', () => {
  const messages = buildProviderMessagesForChat({
    historyMessages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi' },
      { role: 'user', content: 'current prompt' },
    ],
    currentMessage: 'current prompt',
  });

  assert.deepEqual(messages, [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hi' },
    { role: 'user', content: 'current prompt' },
  ]);
});

test('buildProviderMessagesForChat hydrates attachments onto the current user turn', () => {
  const messages = buildProviderMessagesForChat({
    historyMessages: [],
    currentMessage: '[Image #1] why can I not resume Memda coding sessions?',
    attachmentBlocks: [{
      type: 'image',
      source: {
        type: 'base64',
        media_type: 'image/png',
        data: 'iVBORw0KGgo=',
      },
    }],
  });

  assert.equal(messages.length, 1);
  assert.equal(messages[0].role, 'user');
  assert.deepEqual(messages[0].content, [
    { type: 'text', text: '[Image #1] why can I not resume Memda coding sessions?' },
    {
      type: 'image',
      source: {
        type: 'base64',
        media_type: 'image/png',
        data: 'iVBORw0KGgo=',
      },
    },
  ]);
});

test('buildProviderMessagesForChat preserves existing content-block turns', () => {
  const messages = buildProviderMessagesForChat({
    historyMessages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'describe this' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'abc' } },
        ],
      },
    ],
    currentMessage: 'next prompt',
  });

  assert.deepEqual(messages, [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'describe this' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'abc' } },
      ],
    },
    { role: 'assistant', content: UNANSWERED_TURN_MARKER },
    { role: 'user', content: 'next prompt' },
  ]);
});

test('buildProviderMessagesForChat projects active branch before appending current turn', () => {
  const messages = buildProviderMessagesForChat({
    historyMessages: [
      { id: 'u1', role: 'user', content: 'root', parent_uuid: null },
      { id: 'a1', role: 'assistant', content: 'branch A', parent_uuid: 'u1' },
      { id: 'u2', role: 'user', content: 'branch B fork', parent_uuid: 'u1' },
    ],
    parentUuid: 'a1',
    currentMessage: 'continue A',
  });

  assert.deepEqual(messages.map((m) => m.content), ['root', 'branch A', 'continue A']);
});

test('buildProviderMessagesForChat synthesizes interrupted tool results', () => {
  const messages = buildProviderMessagesForChat({
    historyMessages: [
      { role: 'user', content: 'inspect' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tool-1', name: 'read_file', input: { file_path: 'a.js' } }] },
    ],
    currentMessage: 'continue',
  });

  const serialized = JSON.stringify(messages);
  assert.match(serialized, /tool_result/);
  assert.match(serialized, /result lost — interrupted or compacted/);
});

test('buildProviderMessagesForChat fails locally before an empty provider request', () => {
  assert.throws(
    () => buildProviderMessagesForChat({
      historyMessages: [{ role: 'system', content: 'not sent to providers' }],
      currentMessage: '',
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
    }),
    (err) => {
      assert.equal(err.code, 'MEMDA_EMPTY_PROVIDER_MESSAGES');
      assert.equal(err.providerError.type, 'request_invariant');
      assert.equal(err.providerError.provider, 'deepseek');
      return true;
    }
  );
});
