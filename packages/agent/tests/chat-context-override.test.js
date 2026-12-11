'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { normalizeContextMessagesForChat } = require('../chat/context-messages');

test('normalizeContextMessagesForChat uses the active branch and appends current user once', () => {
  const messages = normalizeContextMessagesForChat([
    { role: 'user', content: 'original prompt' },
    { role: 'assistant', content: 'original answer' },
    { role: 'user', content: 'edited prompt' },
  ], 'edited prompt');

  assert.deepEqual(messages, [
    { role: 'user', content: 'original prompt' },
    { role: 'assistant', content: 'original answer' },
    { role: 'user', content: 'edited prompt' },
  ]);
});

test('normalizeContextMessagesForChat filters non-chat records and adds missing current turn', () => {
  const messages = normalizeContextMessagesForChat([
    { role: 'system', content: 'runtime warning' },
    { role: 'user', content: 'visible prompt' },
    { role: 'assistant', text: 'visible answer' },
  ], 'next prompt');

  assert.deepEqual(messages, [
    { role: 'user', content: 'visible prompt' },
    { role: 'assistant', content: 'visible answer' },
    { role: 'user', content: 'next prompt' },
  ]);
});
