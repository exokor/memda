'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const {
  noteInteractiveActivationStart,
  noteInteractiveActivationEnd,
  activeInteractiveActivationCount,
  hasActiveInteractiveActivation,
  shouldPauseDrainForInteractiveActivation,
  _resetForTest,
} = require('../lib/resume-admission');

test('shouldPauseDrainForInteractiveActivation: pure predicate on an explicit count', () => {
  assert.equal(shouldPauseDrainForInteractiveActivation(0), false);
  assert.equal(shouldPauseDrainForInteractiveActivation(1), true);
  assert.equal(shouldPauseDrainForInteractiveActivation(5), true);
  assert.equal(shouldPauseDrainForInteractiveActivation(undefined), false);
  assert.equal(shouldPauseDrainForInteractiveActivation(-1), false, 'never negative-true');
});

test('start/end bump a module-level counter; hasActiveInteractiveActivation tracks it', () => {
  _resetForTest();
  assert.equal(hasActiveInteractiveActivation(), false);
  noteInteractiveActivationStart();
  assert.equal(activeInteractiveActivationCount(), 1);
  assert.equal(hasActiveInteractiveActivation(), true);
  noteInteractiveActivationStart(); // a second concurrent interactive activation
  assert.equal(activeInteractiveActivationCount(), 2);
  noteInteractiveActivationEnd();
  assert.equal(activeInteractiveActivationCount(), 1);
  assert.equal(hasActiveInteractiveActivation(), true, 'still one in flight');
  noteInteractiveActivationEnd();
  assert.equal(activeInteractiveActivationCount(), 0);
  assert.equal(hasActiveInteractiveActivation(), false);
});

test('noteInteractiveActivationEnd never goes negative (an unmatched end is a no-op floor)', () => {
  _resetForTest();
  noteInteractiveActivationEnd();
  noteInteractiveActivationEnd();
  assert.equal(activeInteractiveActivationCount(), 0);
  assert.equal(hasActiveInteractiveActivation(), false);
});
