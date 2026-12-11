'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { publicHistoryMessage } = require('../lib/memda-history-public-payload');

test('keeps context row geometry while withholding exact provider input', () => {
  const source = {
    role: 'system',
    content: 'Provider context snapshot',
    metadata: {
      contextSnapshot: {
        snapshotId: 'ctx-public',
        token_count: 42000,
        messages: [{ role: 'user', content: 'private provider input' }],
      },
    },
  };

  const publicMessage = publicHistoryMessage(source);
  assert.equal(publicMessage.metadata.contextSnapshot.snapshotId, 'ctx-public');
  assert.equal(publicMessage.metadata.contextSnapshot.token_count, 42000);
  assert.equal(Object.hasOwn(publicMessage.metadata.contextSnapshot, 'messages'), false);
  assert.equal(source.metadata.contextSnapshot.messages[0].content, 'private provider input');
});

test('returns ordinary history rows without cloning them', () => {
  const source = { role: 'assistant', content: 'Done' };
  assert.strictEqual(publicHistoryMessage(source), source);
});

test('withholds malformed provider input shapes as a privacy boundary', () => {
  const row = {
    metadata: { contextSnapshot: { snapshotId: 'ctx-malformed', messages: { unexpected: 'private' } } },
  };
  const output = publicHistoryMessage(row);
  assert.equal(Object.prototype.hasOwnProperty.call(output.metadata.contextSnapshot, 'messages'), false);
});
