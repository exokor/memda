'use strict';

// Pure/unit coverage of the transient-page retry ladder — 1s -> 2s -> 4s -> 8s -> cap 10s,
// max(retryAfterMs, ladder), reset on a non-transient page, the 30s escalation flag, and the
// load/abuse bound: continuous transient results over 60s must stay bounded to a handful of
// retries (never a tight/recurring poll).

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { loadFrontendModule } = require('./helpers/frontend-source');

const STREAM_VIEW_PATH = path.join(__dirname, '..', 'public', 'js', 'stream-view.js');

let SV;
test.before(() => {
  SV = loadFrontendModule('js/stream-view.js');
});

test('ladder sequence is 1s, 2s, 4s, 8s, then capped at 10s forever', () => {
  assert.equal(SV._conversationTransientRetryDelay(0, 0), 1000);
  assert.equal(SV._conversationTransientRetryDelay(1, 0), 2000);
  assert.equal(SV._conversationTransientRetryDelay(2, 0), 4000);
  assert.equal(SV._conversationTransientRetryDelay(3, 0), 8000);
  assert.equal(SV._conversationTransientRetryDelay(4, 0), 10000);
  assert.equal(SV._conversationTransientRetryDelay(9, 0), 10000);
  assert.equal(SV._conversationTransientRetryDelay(100, 0), 10000);
});

test('delay is max(retryAfterMs, ladder) at every step', () => {
  assert.equal(SV._conversationTransientRetryDelay(0, 1500), 1500, 'retryAfterMs beats a smaller ladder step');
  assert.equal(SV._conversationTransientRetryDelay(0, 500), 1000, 'ladder step beats a smaller retryAfterMs');
  assert.equal(SV._conversationTransientRetryDelay(4, 12000), 12000, 'retryAfterMs can exceed the 10s cap');
});

test('per-session streak advances the ladder attempt-by-attempt and resets on a non-transient page', () => {
  const sessionId = 'ladder-reset-' + Math.random();
  SV._resetConversationTransientRetry(sessionId);
  const t0 = 1_000_000;
  const first = SV._nextConversationTransientRetryState(sessionId, { now: t0 });
  assert.equal(first.attempt, 0);
  assert.equal(first.delayMs, 1000);
  const second = SV._nextConversationTransientRetryState(sessionId, { now: t0 + 1000 });
  assert.equal(second.attempt, 1);
  assert.equal(second.delayMs, 2000);

  // A non-transient page arrives -> the streak resets.
  SV._resetConversationTransientRetry(sessionId);
  const afterReset = SV._nextConversationTransientRetryState(sessionId, { now: t0 + 5000 });
  assert.equal(afterReset.attempt, 0, 'a fresh streak must start back at attempt 0 after reset');
  assert.equal(afterReset.delayMs, 1000);
});

test('escalation flag flips once the streak has refused for >= 30s, independent of attempt count', () => {
  const sessionId = 'ladder-escalate-' + Math.random();
  SV._resetConversationTransientRetry(sessionId);
  const t0 = 2_000_000;
  const early = SV._nextConversationTransientRetryState(sessionId, { now: t0 });
  assert.equal(early.escalate, false);
  const stillEarly = SV._nextConversationTransientRetryState(sessionId, { now: t0 + 29_000 });
  assert.equal(stillEarly.escalate, false);
  const escalated = SV._nextConversationTransientRetryState(sessionId, { now: t0 + 30_000 });
  assert.equal(escalated.escalate, true, 'a streak that has refused for >= 30s must escalate the copy');
});

test('60s of continuous transient results stays bounded to a handful of retries', () => {
  const sessionId = 'ladder-bound-' + Math.random();
  SV._resetConversationTransientRetry(sessionId);
  let now = 0;
  let retries = 0;
  while (now < 60_000 && retries < 100) {
    const { delayMs } = SV._nextConversationTransientRetryState(sessionId, { now });
    now += delayMs;
    retries += 1;
  }
  assert.ok(retries <= 9, `expected <= 9 retries inside a continuous 60s transient window, got ${retries}`);
  assert.ok(retries >= 6, `expected the ladder to still be actively retrying by 60s, got ${retries}`);
});

test('the arm function owns a single setTimeout per session, replacing any prior timer', () => {
  const src = fs.readFileSync(STREAM_VIEW_PATH, 'utf8');
  const fnMatch = src.match(/function _armConversationTransientRetry\(sessionId, convView, delayMs\)\s*\{[\s\S]*?\n}\n/);
  assert.ok(fnMatch, 'expected to find _armConversationTransientRetry() in stream-view.js');
  const setTimeoutCalls = fnMatch[0].match(/setTimeout\(/g) || [];
  assert.equal(setTimeoutCalls.length, 1, 'expected exactly one setTimeout per arm — no recurring/duplicate timer');
  assert.match(
    fnMatch[0],
    /if \(existing\.timer\) clearTimeout\(existing\.timer\);/,
    'arming a new retry must clear any prior timer for the same session first',
  );
});
