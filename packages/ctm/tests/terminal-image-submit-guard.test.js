'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { decide, CONFIRM_WINDOW_MS } = require('../public/js/terminal-image-submit-guard');

test('submit guard passes immediately when no image is unresolved', () => {
  assert.deepEqual(decide({ pendingCount: 0, now: 100 }), { action: 'continue', armedUntil: 0 });
});

test('submit guard blocks first Enter and authorizes discard only on a second Enter within 5s', () => {
  const first = decide({ pendingCount: 2, now: 1000 });
  assert.deepEqual(first, { action: 'block', armedUntil: 1000 + CONFIRM_WINDOW_MS, pendingCount: 2 });
  assert.deepEqual(decide({ pendingCount: 2, now: 5000, armedUntil: first.armedUntil }), {
    action: 'discard-and-send', armedUntil: 0, pendingCount: 2,
  });
  assert.equal(decide({ pendingCount: 2, now: 7000, armedUntil: first.armedUntil }).action, 'block');
});
