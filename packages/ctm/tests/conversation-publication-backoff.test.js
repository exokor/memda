'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createConversationPublicationBackoff } = require('../lib/conversation-publication-backoff');

test('R3-C2 publisher backs off exponentially while degraded and probes within two seconds of recovery', () => {
  const backoff = createConversationPublicationBackoff({ random: () => 0, baseMs: 1000, maxMs: 30_000 });
  assert.equal(backoff.observeDegraded(true, 0).transition, 'degraded');
  assert.equal(backoff.canAttempt(999), false);
  assert.equal(backoff.canAttempt(1000), false, 'a degraded worker is never probed by publication work');
  assert.equal(backoff.observeDegraded(false, 10_000).transition, 'recovered');
  assert.equal(backoff.canAttempt(10_000), true);
});

test('R3-C2 publisher issues at most six failed attempts in the first minute', () => {
  const backoff = createConversationPublicationBackoff({ random: () => 0, baseMs: 1000, maxMs: 30_000 });
  let now = 0;
  let attempts = 0;
  while (now < 60_000) {
    if (backoff.canAttempt(now)) {
      attempts += 1;
      backoff.recordFailure(now);
    }
    now += 100;
  }
  assert.ok(attempts <= 6, `attempts=${attempts}`);
  assert.equal(backoff.getStatus().maxDelayMs, 30_000);
});

test('R3-C2 publication backoff honors the configured maximum delay', () => {
  const previous = process.env.CTM_CONVERSATION_PUBLICATION_BACKOFF_MAX_MS;
  process.env.CTM_CONVERSATION_PUBLICATION_BACKOFF_MAX_MS = '4000';
  try {
    const backoff = createConversationPublicationBackoff({ random: () => 0 });
    for (let i = 0; i < 10; i += 1) backoff.recordFailure(0);
    assert.equal(backoff.getStatus().lastDelayMs, 4000);
    assert.equal(backoff.getStatus().maxDelayMs, 4000);
  } finally {
    if (previous === undefined) delete process.env.CTM_CONVERSATION_PUBLICATION_BACKOFF_MAX_MS;
    else process.env.CTM_CONVERSATION_PUBLICATION_BACKOFF_MAX_MS = previous;
  }
});
