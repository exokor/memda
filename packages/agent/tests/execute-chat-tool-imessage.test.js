'use strict';

// The chat-lane imessage_search /
// imessage_read_chat tool defs exist, are read-admitted by the external-action
// gateway like slack_search, and dispatch to lib/imessage-read.js -- never to
// a send path. There is no imessage_send tool.

const test = require('node:test');
const assert = require('node:assert/strict');

const { executeChatToolPhase } = require('../chat/phases/execute-chat-tool');
const { reviewExternalActionGateway } = require('../external-action-gateway');
const imessageRead = require('../lib/imessage-read');

function baseCtx(overrides = {}) {
  return {
    normalizeToolCall: (call) => call,
    reviewExternalActionGateway,
    reviewExternalAction: () => ({ admitted: true }),
    isExternalActionTool: () => false,
    chatTools: [],
    opts: {},
    effectiveCwd: null,
    ASSISTANT_SAFE_ALLOW_TOOLS: new Set(),
    sessionId: 'test-session',
    routingMessage: '',
    message: '',
    ...overrides,
  };
}

test('imessage_search and imessage_read_chat tool defs exist next to slack_search; no imessage_send', () => {
  const source = require('node:fs').readFileSync(
    require('node:path').join(__dirname, '..', 'chat', 'phases', 'prepare-run.js'),
    'utf8',
  );
  assert.match(source, /name: 'imessage_search'/);
  assert.match(source, /name: 'imessage_read_chat'/);
  assert.doesNotMatch(source, /imessage_send/);
});

test('imessage_search dispatches to lib/imessage-read.searchIMessages', async () => {
  const calls = [];
  const original = imessageRead.searchIMessages;
  imessageRead.searchIMessages = async (input) => { calls.push(input); return { query: input.query, messages: [] }; };
  try {
    const result = await executeChatToolPhase(baseCtx(), 'imessage_search', { query: 'dinner plans' });
    assert.deepEqual(calls, [{ query: 'dinner plans' }]);
    assert.deepEqual(result, { query: 'dinner plans', messages: [] });
  } finally {
    imessageRead.searchIMessages = original;
  }
});

test('imessage_read_chat dispatches to lib/imessage-read.readIMessageChat', async () => {
  const calls = [];
  const original = imessageRead.readIMessageChat;
  imessageRead.readIMessageChat = async (input) => { calls.push(input); return { chat: input.chat, messages: [], next_cursor: null }; };
  try {
    const result = await executeChatToolPhase(baseCtx(), 'imessage_read_chat', { chat: 'Alex' });
    assert.deepEqual(calls, [{ chat: 'Alex' }]);
    assert.deepEqual(result, { chat: 'Alex', messages: [], next_cursor: null });
  } finally {
    imessageRead.readIMessageChat = original;
  }
});

test('imessage_search is admitted (not blocked) by the external-action gateway, same as slack_search', () => {
  const search = reviewExternalActionGateway({ toolName: 'imessage_search', input: { query: 'x' } });
  const readChat = reviewExternalActionGateway({ toolName: 'imessage_read_chat', input: { chat: 'x' } });
  assert.equal(search.admitted, true);
  assert.equal(readChat.admitted, true);
});
