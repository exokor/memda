'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { estimateMessagesTokens } = require('../context/token-counter');
const { buildInitialCodingMessages, buildTurnContext } = require('../conversation/turn-context');

function textMessage(id, parent_uuid, role, content) {
  return { id, parent_uuid, role, content };
}

// The chat context token budget (Math.floor(window *
// 0.6), same formula as chat/phases/prepare-conversation-turn.js:162) is
// driven by whatever the one resolver returns — a model whose only fact is
// 1000000 budgets 1000000 * 0.6 with source 'model-facts'; an unknown model
// budgets the resolver's own floor (200000 * 0.6), recorded as 'floor', never
// a silent 200000 guess indistinguishable from a verified window.
// A minimal fake brain (the same DI param resolveModelFacts/resolveCompactionWindow
// themselves accept) — no real DB, hermetic unit test. Real-DB coverage of the
// resolver's own precedence lives in tests/model-facts.test.js.
test('chat context token budget derives from the one resolver, with its source recorded', () => {
  const { resolveContextWindowWithSource } = require('../context/compactor');
  const { FLOOR_CONTEXT_WINDOW } = require('../lib/model-facts');
  const fakeBrain = {
    getModelFacts: (id) => (id === 'claude-fable-5-1' ? { context_window: 1000000, source: 'seed' } : null),
    getModelRegistryEntry: () => null,
  };

  const known = resolveContextWindowWithSource(null, { model: 'claude-fable-5-1', provider: 'anthropic', brain: fakeBrain });
  assert.equal(known.tokens, 1000000);
  assert.equal(known.source, 'model-facts');
  assert.equal(Math.floor(known.tokens * 0.6), 600000);

  const unknown = resolveContextWindowWithSource(null, { model: 'totally-unknown-model', provider: 'anthropic', brain: fakeBrain });
  assert.equal(unknown.tokens, FLOOR_CONTEXT_WINDOW);
  assert.equal(unknown.verified, false);
  assert.equal(unknown.source, 'floor');
});

test('chat turn context bounds a long active path by tokens rather than message count', () => {
  const history = [];
  let parent = null;
  for (let index = 0; index < 90; index += 1) {
    const userId = `u-${index}`;
    const assistantId = `a-${index}`;
    history.push(textMessage(userId, parent, 'user', `Question ${index}: ${'context '.repeat(35)}`));
    history.push(textMessage(assistantId, userId, 'assistant', `Answer ${index}: ${'evidence '.repeat(35)}`));
    parent = assistantId;
  }

  const context = buildTurnContext({
    mode: 'chat',
    persistedMessages: history,
    currentMessage: 'Current request must always be present.',
    parentUuid: parent,
    currentMessageId: 'current-user',
    contextTokenBudget: 650,
  });

  assert.equal(context.validation.tokenBudget, 650);
  assert.equal(context.validation.currentTurnPinned, true);
  assert.ok(context.validation.truncated, 'the long branch is projected to the token budget');
  assert.ok(
    estimateMessagesTokens(context.providerMessages) <= 650,
    `provider context should be token bounded; got ${estimateMessagesTokens(context.providerMessages)}`,
  );
  assert.equal(context.providerMessages.at(-1).role, 'user');
  assert.match(String(context.providerMessages.at(-1).content), /Current request must always be present/);
  assert.ok(context.providerMessages.length < 60, 'selection is not the former 60-message cap');
});

test('chat turn context preserves active branch tool exchanges as complete pairs', () => {
  const messages = [
    textMessage('root', null, 'user', 'start'),
    textMessage('a-root', 'root', 'assistant', 'I will inspect the project.'),
    textMessage('old-branch', 'a-root', 'user', 'take the deprecated path'),
    textMessage('old-answer', 'old-branch', 'assistant', 'deprecated answer'),
    {
      id: 'tool-call',
      parent_uuid: 'a-root',
      role: 'assistant',
      content: [
        { type: 'text', text: 'Inspecting the active branch.' },
        { type: 'tool_use', id: 'tool-1', name: 'read_file', input: { path: 'active.js' } },
      ],
    },
    {
      id: 'tool-result',
      parent_uuid: 'tool-call',
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'active branch result' }],
    },
    textMessage('active-answer', 'tool-result', 'assistant', 'The active path is ready.'),
  ];

  const context = buildTurnContext({
    mode: 'chat',
    persistedMessages: messages,
    currentMessage: 'Continue from the active path.',
    parentUuid: 'active-answer',
    currentMessageId: 'active-current',
    contextTokenBudget: 1_000,
  });

  const serialized = JSON.stringify(context.providerMessages);
  assert.doesNotMatch(serialized, /deprecated/);
  assert.match(serialized, /tool-1/);
  assert.match(serialized, /active branch result/);
  assert.equal(context.validation.toolPairsIntact, true);
  assert.equal(context.branch.parentUuid, 'active-answer');
  assert.equal(context.branch.currentMessageId, 'active-current');
  assert.equal(context.validation.currentTurnCount, 1);
  assert.equal(context.validation.currentTurnPinned, true);
  assert.equal(context.providerMessages.at(-1).role, 'user');
  assert.match(String(context.providerMessages.at(-1).content), /Continue from the active path/);
});

test('mismatched client context falls back to persisted parent ancestry and pins the current turn once', () => {
  const persistedMessages = [
    textMessage('root', null, 'user', 'start'),
    textMessage('root-answer', 'root', 'assistant', 'root answer'),
    textMessage('old-user', 'root-answer', 'user', 'old branch'),
    textMessage('old-answer', 'old-user', 'assistant', 'old branch answer'),
    textMessage('active-user', 'root-answer', 'user', 'active branch'),
    textMessage('active-answer', 'active-user', 'assistant', 'active branch answer'),
    textMessage('current-user', 'active-answer', 'user', 'Continue the active branch.'),
  ];
  const staleClientContext = [
    textMessage('root', null, 'user', 'start'),
    textMessage('root-answer', 'root', 'assistant', 'root answer'),
    textMessage('stale-current', 'old-answer', 'user', 'Continue the active branch.'),
  ];

  const context = buildTurnContext({
    mode: 'chat',
    contextMessages: staleClientContext,
    persistedMessages,
    currentMessage: 'Continue the active branch.',
    parentUuid: 'active-answer',
    currentMessageId: 'current-user',
    contextTokenBudget: 1_000,
  });

  const serialized = JSON.stringify(context.providerMessages);
  assert.equal(context.branch.source, 'persisted');
  assert.equal(context.validation.clientContext.valid, false);
  assert.equal(context.validation.clientContext.reason, 'current_message_id_missing');
  assert.match(serialized, /active branch answer/);
  assert.doesNotMatch(serialized, /old branch answer/);
  assert.equal(context.validation.currentTurnCount, 1);
  assert.equal(context.providerMessages.at(-1).role, 'user');
  assert.equal(context.providerMessages.at(-1).content, 'Continue the active branch.');
});

test('matching client context is preferred only when its current id and parent match', () => {
  const clientContext = [
    textMessage('root', null, 'user', 'start'),
    textMessage('answer', 'root', 'assistant', 'client branch answer'),
    textMessage('current', 'answer', 'user', 'continue'),
  ];
  const persistedMessages = [
    textMessage('root', null, 'user', 'start'),
    textMessage('answer', 'root', 'assistant', 'persisted answer'),
    textMessage('current', 'answer', 'user', 'continue'),
  ];

  const context = buildTurnContext({
    mode: 'chat',
    contextMessages: clientContext,
    persistedMessages,
    currentMessage: 'continue',
    parentUuid: 'answer',
    currentMessageId: 'current',
  });

  assert.equal(context.branch.source, 'client');
  assert.equal(context.validation.clientContext.valid, true);
  assert.match(JSON.stringify(context.providerMessages), /client branch answer/);
  assert.doesNotMatch(JSON.stringify(context.providerMessages), /persisted answer/);
});

test('explicit root branch projection excludes older sibling designs', () => {
  const messages = [
    textMessage('old-root', null, 'user', 'review the old email design'),
    textMessage('old-answer', 'old-root', 'assistant', 'old email proposal'),
    textMessage('new-root', null, 'user', 'review the UX editor design'),
  ];

  const context = buildTurnContext({
    mode: 'coding',
    contextMessages: messages,
    persistedMessages: messages,
    currentMessage: 'review the UX editor design',
    parentUuid: null,
    currentMessageId: 'new-root',
    projectionRequested: true,
  });

  const serialized = JSON.stringify(context.providerMessages);
  assert.match(serialized, /UX editor design/);
  assert.doesNotMatch(serialized, /old email/);
  assert.equal(context.branch.projected, true);
});

test('trusted coding context keeps its complete prior tool trail before the current prompt', () => {
  const messages = buildInitialCodingMessages({
    prompt: 'Apply the approved change.',
    contextMessages: [
      { role: 'user', content: 'Inspect the project.' },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'coding-read', name: 'read_file', input: { path: 'README.md' } }],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'coding-read', content: 'existing project context' }],
      },
      { role: 'assistant', content: 'The plan is ready.' },
    ],
  });

  const serialized = JSON.stringify(messages);
  assert.match(serialized, /coding-read/);
  assert.match(serialized, /existing project context/);
  assert.match(serialized, /The plan is ready/);
  assert.equal(messages.at(-1).role, 'user');
  assert.equal(messages.at(-1).content, 'Apply the approved change.');
});

test('TurnContextBuilder exposes artifact identity from the raw active branch', () => {
  const context = buildTurnContext({
    mode: 'chat',
    persistedMessages: [
      textMessage('u1', null, 'user', 'draft a reply'),
      textMessage('a1', 'u1', 'assistant', 'Hi Jordan,\n\nThanks for the thoughtful note. I can make Thursday work.\n\nBest,\nAlex'),
      textMessage('u2', 'a1', 'user', 'same draft but warmer'),
    ],
    parentUuid: 'a1',
    currentMessageId: 'u2',
    currentMessage: 'same draft but warmer',
  });

  assert.equal(context.artifactContext.mode, 'style_adjustment');
  assert.equal(context.artifactContext.sourceMessageId, 'a1');
  assert.equal(context.artifactContext.artifactId, 'artifact-a1');
});
