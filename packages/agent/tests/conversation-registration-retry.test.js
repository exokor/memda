'use strict';

// From the memda-conv-order-authority design,
// deliverable 4: a transient brain failure while registering a conversation session/turn must
// retry with backoff instead of being silently permanent.

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const {
  scheduleConversationRegistrationRetry,
  conversationRegistrationRetryStats,
  _resetConversationRegistrationRetryForTest,
} = require('../lib/conversation-registration-retry');
const { waitFor } = require('../../../tools/wait-for');

beforeEach(() => {
  _resetConversationRegistrationRetryForTest();
});

test('retries and succeeds on a transient failure, then stops', async () => {
  let attempts = 0;
  await new Promise((resolve) => {
    scheduleConversationRegistrationRetry({
      sessionId: 's-retry-success',
      baseDelayMs: 1,
      maxDelayMs: 5,
      register: async () => {
        attempts += 1;
        if (attempts < 2) throw new Error('transient brain failure');
        resolve();
      },
    });
  });
  assert.equal(attempts, 2, 'must succeed on the second attempt');
  // Wait for the success branch's bookkeeping (pending.delete/stats increment) to land.
  // No deadline: the wait ends when the state the assertions below read is reached, and the
  // tier hang guard bounds a genuinely stuck retry.
  await waitFor(() => conversationRegistrationRetryStats().pending === 0, {
    intervalMs: 1, label: 'registration retry bookkeeping to settle',
  });
  const stats = conversationRegistrationRetryStats();
  assert.equal(stats.pending, 0, 'a succeeded retry must not stay pending');
  assert.equal(stats.totalSucceeded, 1);
});

test('gives up after maxAttempts and surfaces the exhaustion in stats', async () => {
  let attempts = 0;
  await new Promise((resolve) => {
    const originalConsoleError = console.error;
    console.error = (...args) => {
      if (String(args[0] || '').includes('EXHAUSTED')) resolve();
      originalConsoleError(...args);
    };
    scheduleConversationRegistrationRetry({
      sessionId: 's-retry-exhausted',
      maxAttempts: 2,
      baseDelayMs: 1,
      maxDelayMs: 2,
      register: async () => { attempts += 1; throw new Error('always fails'); },
    });
  });
  assert.equal(attempts, 2, 'must stop after maxAttempts');
  const stats = conversationRegistrationRetryStats();
  assert.equal(stats.pending, 0);
  assert.equal(stats.totalGaveUp, 1);
});

test('does not double-schedule the same sessionId while a retry is already pending', () => {
  let calls = 0;
  scheduleConversationRegistrationRetry({
    sessionId: 's-dedup',
    baseDelayMs: 10_000, // long enough it never actually fires during this test
    register: async () => { calls += 1; },
  });
  scheduleConversationRegistrationRetry({
    sessionId: 's-dedup',
    baseDelayMs: 10_000,
    register: async () => { calls += 1; },
  });
  const stats = conversationRegistrationRetryStats();
  assert.equal(stats.pending, 1, 'a second schedule for the same session must be a no-op');
  assert.equal(stats.totalScheduled, 1);
});
