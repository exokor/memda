'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  InputQueue,
  drainInputQueueIntoMessages,
  injectInputItemsIntoMessages,
  steeringReminderText,
} = require('../coding/input-queue');

test('InputQueue wraps steering text as a system reminder and preserves stop items', async () => {
  const queue = new InputQueue({ now: () => 123 });
  queue.push({ text: 'please also run tests', source: 'user' });
  queue.push({ source: 'stop', text: 'stop' });

  const messages = [];
  const result = await drainInputQueueIntoMessages(queue, messages, {});

  assert.equal(result.injected, 1);
  assert.equal(result.stopRequested, true);
  assert.equal(queue.hasPending, false);
  assert.equal(messages[0].role, 'user');
  assert.match(messages[0].content, /<system-reminder>/);
  assert.match(messages[0].content, /please also run tests/);
});

test('steeringReminderText is stable', () => {
  assert.equal(
    steeringReminderText({ text: 'new requirement' }),
    '<system-reminder>The user sent the following message while you were working. Address it and continue with your tasks:\nnew requirement\n</system-reminder>'
  );
});

test('InputQueue notifies live consumers and drains only the requested source', () => {
  const queue = new InputQueue({ now: () => 456 });
  const seen = [];
  const unsubscribe = queue.onPush((item) => seen.push(item));
  queue.push({ text: 'queue me', source: 'user' });
  queue.push({ text: 'correct this', source: 'interject', clientMessageId: 'q-1' });
  unsubscribe();
  queue.push({ text: 'later', source: 'user' });

  assert.deepEqual(seen.map((item) => item.text), ['queue me', 'correct this']);
  assert.deepEqual(queue.drainSource('interject').map((item) => item.clientMessageId), ['q-1']);
  assert.deepEqual(queue.drain().map((item) => item.text), ['queue me', 'later']);
});

test('InputQueue accepts each durable interaction delivery exactly once', () => {
  const queue = new InputQueue({ now: () => 789 });
  const first = queue.push({ text: 'rubric text', source: 'user_paste', deliveryId: 'interaction:int-1:1' });
  const replay = queue.push({ text: 'rubric text', source: 'user_paste', deliveryId: 'interaction:int-1:1' });
  assert.equal(first.deliveryId, 'interaction:int-1:1');
  assert.equal(replay, null);
  assert.equal(queue.size, 1);
  queue.drain();
  assert.equal(queue.push({ text: 'rubric text', source: 'user_paste', deliveryId: 'interaction:int-1:1' }), null);
});

test('InputQueue revision advances on accepted mutations but not deduped replays', () => {
  const queue = new InputQueue({ now: () => 789 });
  assert.equal(queue.revision, 0);
  queue.push({ text: 'first', deliveryId: 'delivery-1' });
  assert.equal(queue.revision, 1);
  queue.push({ text: 'first', deliveryId: 'delivery-1' });
  assert.equal(queue.revision, 1);
  queue.drain();
  assert.equal(queue.revision, 2);
  queue.clear();
  assert.equal(queue.revision, 3);
});

test('injectInputItemsIntoMessages applies the prompt hook before injecting a correction', async () => {
  const messages = [];
  const result = await injectInputItemsIntoMessages([
    { text: 'old instruction', source: 'interject', queuedAt: 99 },
  ], messages, {
    sessionId: 's-hook',
    hooks: {
      async run(name, input) {
        assert.equal(name, 'user_prompt_submit');
        assert.equal(input.source, 'interject');
        return { decision: 'allow', updatedInput: 'new instruction' };
      },
    },
  });

  assert.equal(result.injected, 1);
  assert.match(messages[0].content, /new instruction/);
  assert.doesNotMatch(messages[0].content, /old instruction/);
});
