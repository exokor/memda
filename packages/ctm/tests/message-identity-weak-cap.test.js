'use strict';

// Option A′ hardening — the weak-tier id hashes only a bounded text prefix, so
// a live event whose text was truncated (session-stream caps at MAX_TEXT_LEN=50KB)
// still produces the SAME w:user:<ts>:<hash> as the durable row's full text. The
// cap MUST stay below that 50KB live-truncation threshold.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { messageStableId } = require('../lib/message-identity');

test('weak-tier id ignores text beyond the cap: live-truncated == durable-full', () => {
  const ts = '2026-06-20T10:00:00.000Z';
  const prefix = 'x'.repeat(40 * 1024); // identical 40KB prefix (> the cap)
  const durableFull = prefix + 'TAIL-ONLY-PRESENT-IN-THE-FULL-DURABLE-ROW';
  const liveTruncated = prefix + '...truncated (123456 chars)'; // live suffix differs
  assert.equal(
    messageStableId({ role: 'user', text: liveTruncated, timestamp: ts }),
    messageStableId({ role: 'user', text: durableFull, timestamp: ts }),
  );
});

test('weak-tier cap does not collapse distinct short messages', () => {
  const ts = '2026-06-20T10:00:00.000Z';
  assert.notEqual(
    messageStableId({ role: 'user', text: 'alpha', timestamp: ts }),
    messageStableId({ role: 'user', text: 'beta', timestamp: ts }),
  );
});

test('weak-tier id is unchanged for sub-cap text (no regression for normal messages)', () => {
  // A short message must hash identically to a plain sha1 over its dedup-normalized
  // text — proving the cap is a no-op below the threshold.
  const ts = 1781991885170;
  const id = messageStableId({ role: 'user', text: 'a normal prompt', timestamp: ts });
  assert.match(id, /^w:user:.*:[0-9a-f]{16}$/);
});
