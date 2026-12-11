'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createImageDeliveryReconciler } = require('../lib/image-delivery-reconciler');

test('starved-observer storm never fails or duplicates five concurrent image writes', async () => {
  let now = 0;
  const drafts = new Map(Array.from({ length: 5 }, (_, index) => {
    const id = `a${index + 1}`;
    return [id, { attachmentId: id, sessionId: 'storm', state: 'ready', revision: 1 }];
  }));
  const writes = new Map();
  const outcomes = [];
  let probeCount = 0;
  const reconciler = createImageDeliveryReconciler({
    listDrafts: async () => [...drafts.values()],
    beginDelivery: async ({ attachmentId, attemptId }) => {
      const draft = drafts.get(attachmentId);
      writes.set(attachmentId, (writes.get(attachmentId) || 0) + 1);
      draft.state = 'delivery_pending';
      draft.deliveryAttemptId = attemptId;
      return draft;
    },
    completeDelivery: async ({ attachmentId, outcome }) => {
      drafts.get(attachmentId).state = outcome;
      outcomes.push(outcome);
      return drafts.get(attachmentId);
    },
    composerProbe: async () => {
      probeCount += 1;
      if (![...drafts.values()].some(draft => draft.state === 'delivery_pending')) {
        return { known: true, missing: false, timedOut: false, mutationSeq: 100, composerActive: true, composerTokens: [], bufferTokens: [] };
      }
      if (probeCount % 5 === 0) return { known: false, missing: true, timedOut: false, mutationSeq: 0, composerTokens: [], bufferTokens: [] };
      if (probeCount % 3 === 0) return { known: false, missing: false, timedOut: true, mutationSeq: 0, composerTokens: [], bufferTokens: [] };
      return { known: true, missing: false, timedOut: false, mutationSeq: 100, composerActive: true, composerTokens: [], bufferTokens: [] };
    },
    readinessSignals: () => ({ providerWorking: false }),
    now: () => now,
    reconcileMs: 1000,
    setInterval: () => 0,
    clearInterval: () => {},
  });

  await reconciler.nudge('storm');
  for (now = 5000; now <= 600_000; now += 5000) {
    // eslint-disable-next-line no-await-in-loop -- deterministic fake-clock reconciliation
    await reconciler._tickSessionForTest('storm');
  }

  assert.equal(outcomes.includes('failed'), false);
  assert.equal([...drafts.values()].every(draft => draft.state === 'unconfirmed'), true);
  assert.equal([...writes.values()].every(count => count === 1), true);
  assert.equal(writes.size, 5);
  reconciler.stop();
});
