'use strict';

// Pure unit
// tests for `ConversationRefusalLogger` (lib/conversation-read-protocol.js), the rate limiter
// behind the `[conv-serve] refused reason=<reason> session=<id8>` log line emitted from
// apiSessionMessages's pending-envelope sites. Modeled on the existing
// `HistoryRepairDeferralLogger` shape (lib/memda-history-repair-policy.js:140,
// tests/memda-history-repair-policy.test.js) but keyed on (sessionId, reason) instead of a
// single string, and generalized (no memda-specific coupling — a fresh instance here, never
// the shared memda singleton).

const assert = require('node:assert/strict');
const test = require('node:test');

const { ConversationRefusalLogger } = require('../lib/conversation-read-protocol');

test('first occurrence of a (session, reason) pair always logs', () => {
  const logger = new ConversationRefusalLogger({ intervalMs: 60_000 });
  assert.equal(logger.shouldLog('session-a', 'canonical_reader_unavailable', 1_000), true);
});

test('a repeat of the same (session, reason) within the interval is suppressed', () => {
  const logger = new ConversationRefusalLogger({ intervalMs: 5 * 60_000 });
  assert.equal(logger.shouldLog('session-a', 'canonical_reader_unavailable', 1_000), true);
  assert.equal(logger.shouldLog('session-a', 'canonical_reader_unavailable', 1_000 + 60_000), false);
});

test('a repeat after the interval elapses logs again', () => {
  const logger = new ConversationRefusalLogger({ intervalMs: 5 * 60_000 });
  // `now: 0` would be coerced to Date.now() by the `Number(now) || Date.now()` fallback (0 is
  // falsy) — use a non-zero start time so this test exercises the interval math, not that
  // fallback.
  assert.equal(logger.shouldLog('session-a', 'canonical_reader_unavailable', 1), true);
  assert.equal(logger.shouldLog('session-a', 'canonical_reader_unavailable', 1 + 5 * 60_000 + 1), true);
});

test('different reasons for the same session are independently rate-limited', () => {
  const logger = new ConversationRefusalLogger({ intervalMs: 5 * 60_000 });
  assert.equal(logger.shouldLog('session-a', 'canonical_reader_unavailable', 1_000), true);
  assert.equal(logger.shouldLog('session-a', 'canonical_rows_not_ready', 1_000), true);
});

test('different sessions with the same reason are independently rate-limited', () => {
  const logger = new ConversationRefusalLogger({ intervalMs: 5 * 60_000 });
  assert.equal(logger.shouldLog('session-a', 'canonical_reader_unavailable', 1_000), true);
  assert.equal(logger.shouldLog('session-b', 'canonical_reader_unavailable', 1_000), true);
});

test('a missing sessionId or reason never logs', () => {
  const logger = new ConversationRefusalLogger();
  assert.equal(logger.shouldLog('', 'canonical_reader_unavailable'), false);
  assert.equal(logger.shouldLog('session-a', ''), false);
});

test('the entry map is bounded by maxEntries (floor 16, mirroring HistoryRepairDeferralLogger)', () => {
  const logger = new ConversationRefusalLogger({ intervalMs: 60_000, maxEntries: 4 });
  assert.equal(logger.maxEntries, 16, 'maxEntries must be floored at 16, same as HistoryRepairDeferralLogger');
  for (let i = 0; i < 40; i += 1) {
    logger.shouldLog(`session-${i}`, 'canonical_reader_unavailable', i + 1);
  }
  assert.ok(logger.loggedAt.size <= 16, `expected loggedAt to stay <= 16, got ${logger.loggedAt.size}`);
});
