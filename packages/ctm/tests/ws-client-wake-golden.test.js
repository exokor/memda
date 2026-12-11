'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { buildWakeGolden } = require('../bin/generate-ws-client-wake-golden');
const { dispatchWakeMemda, WAKE_MEMDA_TYPES } = require('../public/js/ws/wake-digest-dispatch');

const INDEX_PATH = path.join(__dirname, '..', 'public', 'index.html');
const GOLDEN_PATH = path.join(__dirname, '..', 'lint', 'ws-client-wake-golden.json');

test('wake digest inventory is deterministic and preserves its independent replay contract', () => {
  const source = fs.readFileSync(INDEX_PATH, 'utf8');
  const first = buildWakeGolden(source);
  const second = buildWakeGolden(source);
  assert.deepEqual(first, second);
  assert.equal(first.context, 'wake-digest');
  assert.equal(first.unknownBehavior, 'ignore');
  assert.equal(first.replayPolicy, 'deferred-digest');
  assert.equal(first.union.length, 18);
  assert.equal(first.switch.length, 9);
  assert.equal(first.module.length, 9);
  assert.deepEqual(first.overlap, []);
  assert.equal(new Set(first.union).size, first.union.length);
  for (const type of ['conversation-updated', 'stream-status', 'memda-user', 'memda-response', 'memda-error']) {
    assert.equal(first.union.includes(type), true, `wake inventory must include ${type}`);
  }
});

test('checked-in wake-digest golden matches the generated replay inventory', () => {
  const source = fs.readFileSync(INDEX_PATH, 'utf8');
  const checkedIn = JSON.parse(fs.readFileSync(GOLDEN_PATH, 'utf8'));
  assert.deepEqual(buildWakeGolden(source), checkedIn);
});

test('live and wake policies remain intentionally different', () => {
  const source = fs.readFileSync(INDEX_PATH, 'utf8');
  const live = require('../bin/generate-ws-client-live-golden').buildLiveGolden(source);
  const wake = buildWakeGolden(source);
  assert.notEqual(live.unknownBehavior, wake.unknownBehavior);
  assert.notEqual(live.replayPolicy, wake.replayPolicy);
});

test('sanctioned golden wrapper owns wake regeneration', () => {
  const script = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'tools', 'regen-golden.sh'), 'utf8');
  assert.match(script, /ws-client-wake-golden/);
  assert.match(script, /generate-ws-client-wake-golden\.js/);
  assert.match(script, /ws-client-wake-golden\.json/);
});

test('wake dispatcher is replay-safe, optional, and ignores unknown messages', () => {
  const calls = [];
  const ctx = {
    callMemda: (method, msg) => calls.push([method, msg.type, msg.error]),
    showResumeContextDowngraded: (msg) => calls.push(['resume-context', msg.type]),
  };
  assert.equal(dispatchWakeMemda(ctx, { type: 'memda-response' }), true);
  const error = { type: 'memda-error', error: 'missing ANTHROPIC_API_KEY' };
  assert.equal(dispatchWakeMemda(ctx, error), true);
  assert.equal(error.error, 'missing ANTHROPIC_API_KEY', 'wake replay never rewrites durable error payloads');
  assert.equal(dispatchWakeMemda(ctx, { type: 'not-memda' }), false);
  assert.deepEqual(calls, [
    ['handleResponse', 'memda-response', undefined],
    ['handleError', 'memda-error', 'missing ANTHROPIC_API_KEY'],
  ]);
  assert.equal(WAKE_MEMDA_TYPES.length, 9);
});

test('index invokes the wake dispatcher through its own context before wake fallthrough', () => {
  const source = fs.readFileSync(INDEX_PATH, 'utf8');
  const contextAt = source.indexOf('const _wakeMemdaDispatchContext');
  const applyAt = source.indexOf('function _applyWakeDigestEvent');
  assert.ok(contextAt >= 0 && contextAt < applyAt && applyAt - contextAt < 600,
    'wake context must live in the same module scope immediately beside _applyWakeDigestEvent');
  assert.match(source, /CtmWsWakeDigestDispatch\.dispatchWakeMemda\(_wakeMemdaDispatchContext, msg\)/);
});
