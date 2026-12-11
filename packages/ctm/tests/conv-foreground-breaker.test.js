'use strict';

// The foreground
// apiSessionMessages HWM read gets its OWN dedicated breaker (`_sessionMessagesForegroundBreaker`,
// degradeAfter:3, cooldownMs:15000) so a background/batch caller tripping the shared
// `_sessionMessagesPageBreaker` can never make the pixel a human is staring at open too, and a
// foreground storm can't degrade background timeline-summary/array callers.
//
// Two things to prove:
//  1. Breaker ISOLATION: recording failures on one breaker instance never opens another.
//  2. The foreground breaker itself: opens after 3 failures, probes again after the 15s cooldown.
//     createReadPoolBreaker is pure/clock-injected (isOpen(now)/recordFailure(now)) -- no fake
//     timers needed.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { createReadPoolBreaker } = require('../lib/readpool-breaker');

test('server.js wires a dedicated foreground breaker (degradeAfter:3, cooldownMs:15000), separate from the background page breaker', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.match(
    source,
    /const _sessionMessagesForegroundBreaker = createReadPoolBreaker\(\{ degradeAfter: 3, cooldownMs: 15000 \}\);/,
    'foreground breaker must exist with the exact thresholds',
  );
  // The foreground row-page builder (both call sites live inside apiSessionMessages) rides
  // the foreground breaker, not the shared background one.
  const buildFn = source.slice(
    source.indexOf('async function _buildSessionMessagesPageResponseFromRowsOffThread('),
    source.indexOf('\n\n// Contract v4 (turn-paged)'),
  );
  assert.match(buildFn, /breaker: _sessionMessagesForegroundBreaker/);
  assert.doesNotMatch(buildFn, /breaker: _sessionMessagesPageBreaker/);
  // Background/array/timeline-summary callers explicitly keep the shared breaker.
  const arrayFn = source.slice(
    source.indexOf('async function _fetchSessionMessagesArrayOffThread('),
    source.indexOf('\n\nasync function _fetchSessionConversationMetaOffThread('),
  );
  assert.match(arrayFn, /breaker: _sessionMessagesPageBreaker/);
});

test('createReadPoolBreaker instances are independent: failures on one never open another', () => {
  const backgroundBreaker = createReadPoolBreaker({ degradeAfter: 3, cooldownMs: 15000 });
  const foregroundBreaker = createReadPoolBreaker({ degradeAfter: 3, cooldownMs: 15000 });
  let now = 1000;
  // 2 failures on the background breaker (below its own degradeAfter, and irrelevant to the
  // foreground instance either way).
  backgroundBreaker.recordFailure(now); now += 10;
  backgroundBreaker.recordFailure(now); now += 10;
  assert.equal(backgroundBreaker.isOpen(now), false, 'background breaker: 2 failures must not open (degradeAfter 3)');
  assert.equal(foregroundBreaker.isOpen(now), false, 'foreground breaker must be untouched by background failures');

  // Now drive the foreground breaker to 3 failures: it opens, the background breaker stays shut.
  foregroundBreaker.recordFailure(now); now += 10;
  foregroundBreaker.recordFailure(now); now += 10;
  assert.equal(foregroundBreaker.isOpen(now), false, 'foreground breaker: 2 failures must not open yet');
  foregroundBreaker.recordFailure(now);
  assert.equal(foregroundBreaker.isOpen(now), true, 'foreground breaker: 3rd failure opens it');
  assert.equal(backgroundBreaker.isOpen(now), false, 'a foreground open must never leak into the background breaker');

  // Probe after the 15s cooldown: still open just before, closed (probeable) at/after.
  assert.equal(foregroundBreaker.isOpen(now + 14999), true, 'must still be open 1ms before cooldown elapses');
  assert.equal(foregroundBreaker.isOpen(now + 15000), false, 'must be probeable once the 15s cooldown elapses');
});

// Extract & exercise _sessionMessageRowsHwmOffThread directly: this is the function that
// actually receives the injected `breaker` option from apiSessionMessages (the "HWM reads"
// half). Verifies the short-circuit-when-open contract and that success/failure route to
// recordSuccess/recordFailure on WHICHEVER breaker instance was passed in -- proving isolation
// end-to-end, not just at the constant-wiring level above.
function loadHwmFn(overrides = {}) {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = source.indexOf('async function _sessionMessageRowsHwmOffThread(');
  const end = source.indexOf('\n\n// Deferred-response store', start);
  const sandbox = {
    _sessionMessageRowsHwm: () => ({ rowCount: 0, sourceAuthority: '' }),
    _runReadPoolOp: async () => { throw new Error('read-pool-op not stubbed'); },
    dbModule: { getDbPath: () => '/tmp/test.db' },
    _SESSION_MESSAGES_READPOOL_TIMEOUT_MS: 15000,
    rowCursorRegistry: { publish() {} },
    Date,
    String,
    Number,
    Math,
    Error,
    ...overrides,
  };
  vm.runInNewContext(`${source.slice(start, end)}\nthis.fn = _sessionMessageRowsHwmOffThread;`, sandbox);
  return sandbox.fn;
}

test('HWM read: an open breaker short-circuits without calling the read pool', async () => {
  const breaker = createReadPoolBreaker({ degradeAfter: 1, cooldownMs: 15000 });
  breaker.recordFailure(Date.now());
  assert.equal(breaker.isOpen(Date.now()), true);
  let poolCalled = false;
  const fn = loadHwmFn({
    _runReadPoolOp: async () => { poolCalled = true; return {}; },
  });
  await assert.rejects(
    () => fn('src-a', 'ctm-a', { breaker }),
    /circuit breaker open/,
  );
  assert.equal(poolCalled, false, 'must never reach the read pool while the breaker is open');
});

test('HWM read: failure records on the PASSED breaker only, leaving a sibling breaker untouched', async () => {
  const passedBreaker = createReadPoolBreaker({ degradeAfter: 3, cooldownMs: 15000 });
  const siblingBreaker = createReadPoolBreaker({ degradeAfter: 3, cooldownMs: 15000 });
  const fn = loadHwmFn({
    _runReadPoolOp: async () => { throw new Error('hwm read failed'); },
  });
  await assert.rejects(() => fn('src-a', 'ctm-a', { breaker: passedBreaker }), /hwm read failed/);
  assert.equal(passedBreaker.getState().failures, 1);
  assert.equal(siblingBreaker.getState().failures, 0, 'a failure on one breaker must never bleed into another');
});

test('HWM read: success records via recordSuccess on the passed breaker', async () => {
  const breaker = createReadPoolBreaker({ degradeAfter: 1, cooldownMs: 15000 });
  breaker.recordFailure(Date.now() - 100000); // stale failure, cooldown long elapsed
  const fn = loadHwmFn({
    _runReadPoolOp: async () => ({ rowCount: 5, maxRowId: 5, maxMessageIndex: 4, rowMaxTimestamp: 't', projectionEpoch: 1, sourceAuthority: 'x' }),
  });
  const result = await fn('src-a', 'ctm-a', { breaker });
  assert.equal(result.rowCount, 5);
  assert.equal(breaker.getState().failures, 0, 'success must reset the breaker failure count');
});
