'use strict';

// Guards the interactive-vs-automated run-deadline decision. The bug: interactive
// coding sessions were killed by a 5-minute wall-clock deadline (and a 5-minute
// permission auto-deny), so a session waiting on a user approval "reached a timeout
// and stopped". Interactive runs must have NO deadline (0); only headless/automated
// runs keep the 300s safety cap. An explicit timeoutMs always wins.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  resolveRunTimeoutMs,
  resolveCodingDeadlinePolicy,
  createSuspensionAwareTimer,
} = require('../coding-orchestrator');

test('resolveRunTimeoutMs: interactive run (no flags) has no wall-clock deadline', () => {
  assert.equal(resolveRunTimeoutMs({}), 0);
  assert.equal(resolveRunTimeoutMs({ interactive: true }), 0);
});

test('resolveRunTimeoutMs: headless / benchmark runs keep the 300s safety cap', () => {
  assert.equal(resolveRunTimeoutMs({ headless: true }), 300000);
  assert.equal(resolveRunTimeoutMs({ benchmark: true }), 300000);
  assert.equal(resolveRunTimeoutMs({ headless: true, benchmark: true }), 300000);
});

test('resolveRunTimeoutMs: an explicit timeoutMs always wins', () => {
  assert.equal(resolveRunTimeoutMs({ timeoutMs: 5000 }), 5000);
  assert.equal(resolveRunTimeoutMs({ timeoutMs: 5000, headless: true }), 5000);
  assert.equal(resolveRunTimeoutMs({ timeoutMs: 90000, benchmark: true }), 90000);
});

test('coding deadlines consume active time unless explicitly administrative', () => {
  assert.equal(resolveCodingDeadlinePolicy({ timeoutMs: 5000 }), 'active');
  assert.equal(resolveCodingDeadlinePolicy({ timeoutMs: 5000, deadlinePolicy: 'wall' }), 'wall');
  assert.equal(resolveCodingDeadlinePolicy({ timeoutMs: 5000, deadlineIsHard: true }), 'wall');
});

test('wrap-up timer does not consume permission-park time', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  let listener = null;
  let paused = false;
  const budget = {
    snapshot: () => ({ paused }),
    subscribe(fn) { listener = fn; fn({ paused }); return () => { listener = null; }; },
  };
  let fired = 0;
  const timer = createSuspensionAwareTimer({
    delayMs: 55,
    timeoutBudget: budget,
    callback: () => { fired += 1; },
  });
  t.mock.timers.tick(25);
  paused = true;
  listener({ paused: true });
  t.mock.timers.tick(70);
  assert.equal(fired, 0);
  paused = false;
  listener({ paused: false });
  t.mock.timers.tick(40);
  assert.equal(fired, 1);
  timer.dispose();
});
