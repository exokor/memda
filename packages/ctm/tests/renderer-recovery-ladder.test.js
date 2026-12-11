'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createWebglSteward, PROBATION_LOSS_THRESHOLD, PROBATION_LOSS_WINDOW_MS, PROBATION_MS } = require('../public/js/webgl-steward');

test('renderer-local WebGL loss enters bounded probation without changing the terminal core', () => {
  let now = 0;
  const steward = createWebglSteward({ now: () => now });
  steward.focus('terminal-1', () => ({ dispose() {} }));
  steward.contextLost('terminal-1');
  now = 1;
  steward.contextLost('terminal-1');
  assert.equal(PROBATION_LOSS_THRESHOLD, 2);
  assert.equal(PROBATION_LOSS_WINDOW_MS, 10 * 60 * 1000);
  assert.equal(steward.isOnProbation('terminal-1'), true);
  now += PROBATION_MS;
  assert.equal(steward.isOnProbation('terminal-1'), false);
});
