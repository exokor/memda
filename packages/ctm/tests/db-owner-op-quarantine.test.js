'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDbOwnerOpQuarantine } = require('../lib/db-owner-op-quarantine');

test('same-op consecutive deadlines enter cooldown, then allow probation', () => {
  let now = 1000;
  const quarantine = createDbOwnerOpQuarantine({ now: () => now, cooldownMs: 5000 });

  assert.equal(quarantine.recordDeadline('import'), null);
  assert.deepEqual(quarantine.admit('import'), {
    allowed: true, probation: false, retryAfterMs: 0,
  });
  assert.equal(quarantine.recordDeadline('import').until, 6000);
  assert.deepEqual(quarantine.admit('import'), {
    allowed: false, probation: false, retryAfterMs: 5000,
  });

  now = 6000;
  assert.deepEqual(quarantine.admit('import'), {
    allowed: true, probation: true, retryAfterMs: 0,
  });
  assert.equal(quarantine.snapshot().quarantinedOps.length, 0);
});

test('a healthy completion clears the deadline streak', () => {
  const quarantine = createDbOwnerOpQuarantine();
  quarantine.recordDeadline('import');
  quarantine.recordSuccess('import');
  assert.equal(quarantine.recordDeadline('import'), null);
  assert.equal(quarantine.snapshot().quarantineCount, 0);
});

test('a different failure breaks same-op deadline consecutiveness', () => {
  const quarantine = createDbOwnerOpQuarantine();
  quarantine.recordDeadline('import');
  quarantine.recordOtherFailure();
  assert.equal(quarantine.recordDeadline('import'), null);
});

test('quarantine isolates one source and tracks rotating victims', () => {
  let now = 1000;
  const quarantine = createDbOwnerOpQuarantine({
    now: () => now,
    cooldownMs: 5000,
    wedgeWindowMs: 120000,
    wedgeLimit: 3,
  });
  quarantine.recordDeadline('applyTranscriptDelta', 'file-a');
  assert.ok(quarantine.recordDeadline('applyTranscriptDelta', 'file-a').until > now);
  assert.equal(quarantine.admit('applyTranscriptDelta', 'file-a').allowed, false);
  assert.equal(quarantine.admit('applyTranscriptDelta', 'file-b').allowed, true);

  now += 1;
  quarantine.recordDeadline('importConversationSources', 'file-b');
  const third = quarantine.recordDeadline('catchUpTranscriptFiles', 'file-c');
  assert.equal(third.wedgeSuspect, true);
  assert.equal(quarantine.snapshot().windowDeadlineCount, 4);
});
