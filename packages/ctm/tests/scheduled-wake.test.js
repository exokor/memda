'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  parseScheduledWake,
  hasPendingScheduledWake,
  RESUME_GRACE_MS,
} = require('../lib/scheduled-wake');

const T0 = 1_000_000_000_000;

test('parseScheduledWake reads and clamps delaySeconds from a ScheduleWakeup block', () => {
  const blocks = [
    { type: 'text', text: 'ok' },
    { type: 'tool_use', name: 'ScheduleWakeup', id: 'x', input: { delaySeconds: 1500, reason: 'scheduled check' } },
  ];
  const sw = parseScheduledWake(blocks, T0);
  assert.deepEqual(sw, { at: T0 + 1500 * 1000, reason: 'scheduled check', rowAt: T0 });
});

test('parseScheduledWake clamps to [60,3600] and last block wins', () => {
  assert.equal(parseScheduledWake([{ type: 'tool_use', name: 'ScheduleWakeup', input: { delaySeconds: 99999 } }], T0).at, T0 + 3600 * 1000);
  assert.equal(parseScheduledWake([{ type: 'tool_use', name: 'ScheduleWakeup', input: { delaySeconds: 5 } }], T0).at, T0 + 60 * 1000);
  const two = parseScheduledWake([
    { type: 'tool_use', name: 'ScheduleWakeup', input: { delaySeconds: 100 } },
    { type: 'tool_use', name: 'ScheduleWakeup', input: { delaySeconds: 200 } },
  ], T0);
  assert.equal(two.at, T0 + 200 * 1000);
});

test('parseScheduledWake returns null when absent or malformed', () => {
  assert.equal(parseScheduledWake([{ type: 'tool_use', name: 'Read', input: {} }], T0), null);
  assert.equal(parseScheduledWake([{ type: 'tool_use', name: 'ScheduleWakeup', input: {} }], T0), null);
  assert.equal(parseScheduledWake([{ type: 'tool_use', name: 'ScheduleWakeup', input: { delaySeconds: 0 } }], T0), null);
  assert.equal(parseScheduledWake('nope', T0), null);
  assert.equal(parseScheduledWake([{ type: 'tool_use', name: 'ScheduleWakeup', input: { delaySeconds: 100 } }], 0), null);
});

test('hasPendingScheduledWake is true inside the window, false after wake+grace', () => {
  const sw = { at: T0 + 1500 * 1000, reason: 'x', rowAt: T0 };
  assert.equal(hasPendingScheduledWake(sw, { now: T0 + 60 * 1000 }), true);           // mid-gap
  assert.equal(hasPendingScheduledWake(sw, { now: sw.at + RESUME_GRACE_MS - 1 }), true);
  assert.equal(hasPendingScheduledWake(sw, { now: sw.at + RESUME_GRACE_MS + 1 }), false); // lapsed → not hidden
});

test('hasPendingScheduledWake is false when a human submitted a prompt after scheduling', () => {
  const sw = { at: T0 + 1500 * 1000, reason: 'x', rowAt: T0 };
  assert.equal(hasPendingScheduledWake(sw, { now: T0 + 60 * 1000, lastUserPromptInputAt: T0 + 30 * 1000 }), false);
  assert.equal(hasPendingScheduledWake(sw, { now: T0 + 60 * 1000, lastUserPromptInputAt: T0 - 30 * 1000 }), true);
});

test('hasPendingScheduledWake is false for null/garbage', () => {
  assert.equal(hasPendingScheduledWake(null, { now: T0 }), false);
  assert.equal(hasPendingScheduledWake({ at: NaN, rowAt: T0 }, { now: T0 }), false);
});
