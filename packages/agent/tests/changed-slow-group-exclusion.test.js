'use strict';

// --changed excludes a file in the
// spawns-server/real-timers groups whose last-recorded duration exceeds 60s,
// unless --full -- fixes the measured 819s memda-changed phase.

const assert = require('node:assert/strict');
const test = require('node:test');

const { excludeSlowGroupedFiles, SLOW_CHANGED_GROUP_THRESHOLD_MS } = require('./run-changed.js');

const GROUPS_CONFIG = {
  groups: { 'real-timers': { maxConcurrent: 2 } },
  membership: { 'tests/scheduler.test.js': ['real-timers'] },
};

test('keeps a real-timers file regardless of recorded duration', () => {
  const timings = { 'tests/scheduler.test.js': { durationMs: SLOW_CHANGED_GROUP_THRESHOLD_MS + 1000 } };
  const { kept, excluded } = excludeSlowGroupedFiles(['tests/scheduler.test.js'], { groupsConfig: GROUPS_CONFIG, timings });
  assert.deepEqual(kept, ['tests/scheduler.test.js']);
  assert.deepEqual(excluded, []);
});

test('keeps a real-timers file under the threshold', () => {
  const timings = { 'tests/scheduler.test.js': { durationMs: 500 } };
  const { kept, excluded } = excludeSlowGroupedFiles(['tests/scheduler.test.js'], { groupsConfig: GROUPS_CONFIG, timings });
  assert.deepEqual(kept, ['tests/scheduler.test.js']);
  assert.deepEqual(excluded, []);
});

test('--full bypasses the exclusion', () => {
  const timings = { 'tests/scheduler.test.js': { durationMs: 999_999 } };
  const { kept, excluded } = excludeSlowGroupedFiles(['tests/scheduler.test.js'], { full: true, groupsConfig: GROUPS_CONFIG, timings });
  assert.deepEqual(kept, ['tests/scheduler.test.js']);
  assert.deepEqual(excluded, []);
});
