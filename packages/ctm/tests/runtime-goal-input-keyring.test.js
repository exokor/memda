'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRuntimeGoalInputKeyring, runtimeGoalInputKeyringFromEnv } = require('../lib/runtime-goal-input-keyring');

test('wait input keyring is independent of API auth rotation and retains versioned historical keys', () => {
  const oldKey = Buffer.alloc(32, 1).toString('base64');
  const newKey = Buffer.alloc(32, 2).toString('base64');
  const first = runtimeGoalInputKeyringFromEnv({
    CTM_TOKEN: 'auth-token-before',
    CTM_RUNTIME_GOAL_INPUT_ACTIVE_KID: '2026-08-a',
    CTM_RUNTIME_GOAL_INPUT_KEYS: JSON.stringify({ '2026-08-a': oldKey }),
  });
  const envelope = first.protect({ text: 'sensitive answer' }, 'goal-1');
  const rotated = runtimeGoalInputKeyringFromEnv({
    CTM_TOKEN: 'auth-token-after',
    CTM_RUNTIME_GOAL_INPUT_ACTIVE_KID: '2026-08-b',
    CTM_RUNTIME_GOAL_INPUT_KEYS: JSON.stringify({ '2026-08-a': oldKey, '2026-08-b': newKey }),
  });
  assert.equal(envelope.kid, '2026-08-a');
  assert.equal(rotated.reveal(envelope, 'goal-1').text, 'sensitive answer');
  assert.equal(rotated.protect({ text: 'next' }, 'goal-1').kid, '2026-08-b');
});

test('explicit legacy key reads kid-less envelopes while missing keys fail with typed recovery', () => {
  const legacy = Buffer.alloc(32, 3);
  const writer = createRuntimeGoalInputKeyring({ activeKid: 'legacy-source', keys: { 'legacy-source': legacy } });
  const envelope = writer.protect({ text: 'legacy answer' }, 'goal-legacy');
  delete envelope.kid;
  const reader = createRuntimeGoalInputKeyring({ legacyKey: legacy });
  assert.equal(reader.reveal(envelope, 'goal-legacy').text, 'legacy answer');
  assert.throws(() => createRuntimeGoalInputKeyring().reveal(envelope, 'goal-legacy'), (error) => {
    assert.equal(error.code, 'GOAL_INPUT_KEY_UNAVAILABLE');
    assert.equal(error.details.recoveryAction, 'restore_runtime_goal_input_keyring');
    return true;
  });
});
