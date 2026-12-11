'use strict';

// Regression: the routing-notice banner lost its "why" in the STEADY STATE.
// Once the primary is health-marked 'down', default-fallback's activeChain() skips
// it entirely, so the fallback loop never re-throws and fires onFallback with
// error===undefined. _notifyDefaultFallback must then recover the reason from the
// primary's stored health.lastError instead of emitting an empty detail.

const { test } = require('node:test');
const assert = require('node:assert');

const health = require('../llm/health').default;
const client = require('../llm/client');

function uid(prefix) {
  // No Math.random/Date.now needed — counter keeps ids unique within the run.
  uid._n = (uid._n || 0) + 1;
  return `${prefix}-${uid._n}`;
}

test('health-skip fallback recovers detail from the primary stored lastError', () => {
  const fromId = uid('deepseek-down');
  // Seed a failure so the provider has a stored lastError (the reason it's down).
  health.trackCall(fromId, false, { message: '400 status code (no body)', status: 400 });

  health.clearRoutingNotice();
  // error===undefined mimics the steady-state skip path (primary never re-attempted).
  client._notifyDefaultFallback(
    { id: fromId, type: 'deepseek', label: 'deepseek' },
    { id: uid('ai21'), type: 'ai21', label: 'AI21 via Portkey' },
    undefined,
  );

  const notice = health.getRoutingNotice();
  assert.ok(notice, 'a routing notice should be recorded');
  assert.equal(notice.kind, 'fallback');
  assert.match(notice.detail, /400/, 'detail should surface the stored HTTP status');
  assert.match(notice.detail, /no body/, 'detail should carry the provider message');
  health.clearRoutingNotice();
});

test('inline error still takes precedence over stored health error', () => {
  const fromId = uid('deepseek-inline');
  health.trackCall(fromId, false, { message: 'stale stored error', status: 500 });

  health.clearRoutingNotice();
  client._notifyDefaultFallback(
    { id: fromId, type: 'deepseek', label: 'deepseek' },
    { id: uid('ai21'), type: 'ai21', label: 'AI21' },
    { message: 'fresh inline 404 not_found_error', status: 404 },
  );

  const notice = health.getRoutingNotice();
  assert.match(notice.detail, /404|not_found/, 'inline error should win');
  assert.doesNotMatch(notice.detail, /stale stored/, 'should not use stored error when inline present');
  health.clearRoutingNotice();
});

test('no stored error and no inline error yields empty detail (no crash)', () => {
  const fromId = uid('never-seen');
  health.clearRoutingNotice();
  client._notifyDefaultFallback(
    { id: fromId, type: 'deepseek', label: 'deepseek' },
    { id: uid('ai21'), type: 'ai21', label: 'AI21' },
    undefined,
  );
  const notice = health.getRoutingNotice();
  assert.ok(notice, 'a notice should still be recorded');
  assert.equal(notice.detail, '', 'detail is empty when there is nothing to surface');
  health.clearRoutingNotice();
});

test('resetDefaultClient clears stale routing notice along with cached client', () => {
  health.recordRoutingNotice({
    kind: 'fallback',
    severity: 'warning',
    from: { id: uid('deepseek-stale'), type: 'deepseek', label: 'deepseek' },
    to: { id: uid('ollama'), type: 'ollama', label: 'Ollama' },
    message: 'Default provider "deepseek" is unreachable — answering via "Ollama" until it recovers.',
  });
  assert.ok(health.getRoutingNotice(), 'test setup should have a stale routing notice');

  client.resetDefaultClient();

  assert.equal(health.getRoutingNotice(), null);
});
