'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const PromptOutbox = require('../public/js/prompt-outbox');

test('repeated reloads retain all unacknowledged ids and remove each only after durable evidence', () => {
  const values = new Map();
  const storage = { getItem: key => values.get(key) || null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
  let current = PromptOutbox.createPromptOutbox({ storage, createId: () => 'a' });
  current.append('session', 'a', [], { clientMessageId: 'a' });
  current.append('session', 'b', [], { clientMessageId: 'b' });
  for (let i = 0; i < 20; i += 1) current = PromptOutbox.createPromptOutbox({ storage });
  assert.deepEqual(current.listPending('session').map(row => row.clientMessageId), ['a', 'b']);
  current.ack('session', 'a', {
    status: 'sent', signal: 'durable_row', reason: 'durable_user_message_appended',
  });
  assert.deepEqual(current.listPending('session').map(row => row.clientMessageId), ['b']);
});
