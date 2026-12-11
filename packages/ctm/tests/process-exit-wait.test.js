'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { waitForProcessExit } = require('../lib/process-exit-wait');

test('waitForProcessExit observes exit without sleeping past the deadline', async () => {
  let checks = 0;
  let now = 1000;
  const exited = await waitForProcessExit(42, {
    isAlive: () => ++checks < 3,
    now: () => now,
    sleep: async (ms) => { now += ms; },
    timeoutMs: 500,
    pollMs: 50,
  });
  assert.equal(exited, true);
  assert.equal(checks, 3);
});

test('waitForProcessExit returns false at its bound for a permanently live pid', async () => {
  let now = 1000;
  const exited = await waitForProcessExit(42, {
    isAlive: () => true,
    now: () => now,
    sleep: async (ms) => { now += ms; },
    timeoutMs: 120,
    pollMs: 50,
  });
  assert.equal(exited, false);
  assert.ok(now >= 1120);
});
