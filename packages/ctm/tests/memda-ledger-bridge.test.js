'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { waitFor } = require('../../../tools/wait-for');
const { enqueueConversationEditBridge } = require('../lib/memda-ledger-bridge');

test('edit bridge returns immediately and appends the canonical sibling off-thread', async () => {
  const calls = [];
  let release;
  const waiting = new Promise((resolve) => { release = resolve; });
  const queued = enqueueConversationEditBridge({
    conversationSessionId: 'conversation-1',
    prompt: 'Edited prompt',
    sourceMessageId: 'user-edited',
    editOfSourceMessageId: 'user-original',
    attachments: [{ name: 'note.txt' }],
    requestJson: async (path, options) => {
      calls.push([path, options]);
      await waiting;
      return { status: 200, json: { data: { id: 'turn-edited' } } };
    },
  });
  assert.equal(queued.enqueued, true);
  let completed = false;
  queued.completion.then(() => { completed = true; });
  // No deadline of its own: the wait ends on the injected requestJson
  // call or on this file's hang guard.
  await waitFor(() => calls.length > 0, { intervalMs: 5, label: 'requestJson invoked' });
  assert.equal(calls.length, 1);
  assert.equal(completed, false, 'the append remains pending until its request resolves');
  assert.deepEqual(calls[0], [
    '/api/memda/conversations/conversation-1/turns/append',
    {
      method: 'POST',
      body: {
        materializer: 'ctm',
        prompt: 'Edited prompt',
        source_message_id: 'user-edited',
        edit_of_source_message_id: 'user-original',
        attachments: [{ name: 'note.txt' }],
      },
    },
  ]);
  release();
  assert.equal((await queued.completion).id, 'turn-edited');
  assert.equal(completed, true);
});

test('edit bridge materializes prior history once when the edited source is missing', async () => {
  let appends = 0;
  let materializations = 0;
  const queued = enqueueConversationEditBridge({
    conversationSessionId: 'conversation-2',
    prompt: 'Edited prompt',
    sourceMessageId: 'user-edited',
    editOfSourceMessageId: 'user-original',
    materializePriorHistory: async () => { materializations += 1; },
    requestJson: async () => {
      appends += 1;
      if (appends === 1) {
        return { status: 409, json: { code: 'canonical_source_not_materialized' } };
      }
      return { status: 200, json: { data: { id: 'turn-edited' } } };
    },
  });

  assert.equal((await queued.completion).id, 'turn-edited');
  assert.equal(materializations, 1);
  assert.equal(appends, 2);
});
