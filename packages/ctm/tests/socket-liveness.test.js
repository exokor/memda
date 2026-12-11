'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { reaperDecision, MISSED_PONG_TERMINATE_THRESHOLD } = require('../lib/socket-liveness');

// The 30s heartbeat reaper terminates only after 2 CONSECUTIVE missed pongs (flag ON); a
// pong in between resets the counter; flag OFF reproduces the single-miss terminate exactly,
// regardless of the counter's current value.

test('one missed pong does not terminate while the flag is on', () => {
  const result = reaperDecision({ isAlive: false, missedPongs: 0, flagEnabled: true });
  assert.equal(result.terminate, false);
  assert.equal(result.missedPongs, 1);
});

test('a pong in between resets the miss counter to zero', () => {
  const result = reaperDecision({ isAlive: true, missedPongs: 1, flagEnabled: true });
  assert.equal(result.terminate, false);
  assert.equal(result.missedPongs, 0);
});

test('two consecutive missed pongs terminate', () => {
  const first = reaperDecision({ isAlive: false, missedPongs: 0, flagEnabled: true });
  assert.equal(first.terminate, false);
  const second = reaperDecision({ isAlive: false, missedPongs: first.missedPongs, flagEnabled: true });
  assert.equal(second.terminate, true);
  assert.equal(second.missedPongs, MISSED_PONG_TERMINATE_THRESHOLD);
});

test('flag off restores single-miss terminate regardless of counter state', () => {
  const result = reaperDecision({ isAlive: false, missedPongs: 0, flagEnabled: false });
  assert.equal(result.terminate, true);
});

test('missedPongs defaults to 0 for garbage input', () => {
  const result = reaperDecision({ isAlive: false, missedPongs: 'nope', flagEnabled: true });
  assert.equal(result.missedPongs, 1);
});
