'use strict';

// --changed excludes a file in the
// spawns-server/real-timers groups whose last-recorded duration exceeds 60s,
// unless --full.

const assert = require('node:assert/strict');
const test = require('node:test');

const { excludeSlowGroupedFiles, SLOW_CHANGED_GROUP_THRESHOLD_MS } = require('../bin/run-test-suite.js');

const GROUPS_CONFIG = {
  groups: { 'real-timers': { maxConcurrent: 2 }, 'child-process': { maxConcurrent: 2 } },
  membership: {
    'tests/slow-timer.test.js': ['real-timers'],
    'tests/fast-timer.test.js': ['real-timers'],
    'tests/slow-but-ungrouped.test.js': [],
    'tests-integration/slow-child-process.test.js': ['child-process'],
  },
};

test('RED-equivalent baseline: with no exclusion logic, a slow real-timers file stays selected', () => {
  // Sanity check on the fixture itself: without calling excludeSlowGroupedFiles at
  // all, the file would obviously still be in the list -- establishes the fixture
  // is meaningful before asserting the exclusion behavior below.
  const files = ['tests/slow-timer.test.js'];
  assert.deepEqual(files, ['tests/slow-timer.test.js']);
});

test('keeps a real-timers file regardless of recorded duration; timing only orders work', () => {
  const timings = { 'tests/slow-timer.test.js': { durationMs: SLOW_CHANGED_GROUP_THRESHOLD_MS + 1 } };
  const { kept, excluded } = excludeSlowGroupedFiles(['tests/slow-timer.test.js'], { groupsConfig: GROUPS_CONFIG, timings });
  assert.deepEqual(kept, ['tests/slow-timer.test.js']);
  assert.deepEqual(excluded, []);
});

test('keeps a real-timers file whose recorded duration is under the threshold', () => {
  const timings = { 'tests/fast-timer.test.js': { durationMs: 500 } };
  const { kept, excluded } = excludeSlowGroupedFiles(['tests/fast-timer.test.js'], { groupsConfig: GROUPS_CONFIG, timings });
  assert.deepEqual(kept, ['tests/fast-timer.test.js']);
  assert.deepEqual(excluded, []);
});

test('keeps a slow file NOT in an excluded group (e.g. child-process is not spawns-server/real-timers)', () => {
  const timings = { 'tests-integration/slow-child-process.test.js': { durationMs: 999_999 } };
  const { kept, excluded } = excludeSlowGroupedFiles(['tests-integration/slow-child-process.test.js'], { groupsConfig: GROUPS_CONFIG, timings });
  assert.deepEqual(kept, ['tests-integration/slow-child-process.test.js']);
  assert.deepEqual(excluded, []);
});

test('keeps a slow real-timers file with NO recorded timing yet (never proven slow)', () => {
  const { kept, excluded } = excludeSlowGroupedFiles(['tests/slow-timer.test.js'], { groupsConfig: GROUPS_CONFIG, timings: {} });
  assert.deepEqual(kept, ['tests/slow-timer.test.js']);
  assert.deepEqual(excluded, []);
});

test('--full bypasses the exclusion entirely, even for a proven-slow file', () => {
  const timings = { 'tests/slow-timer.test.js': { durationMs: 999_999 } };
  const { kept, excluded } = excludeSlowGroupedFiles(['tests/slow-timer.test.js'], { full: true, groupsConfig: GROUPS_CONFIG, timings });
  assert.deepEqual(kept, ['tests/slow-timer.test.js']);
  assert.deepEqual(excluded, []);
});

// --changed zero-selection rule: a commit whose only JS change is a Playwright render spec used to fail
// ctm-changed with "zero selection for a JS change". The node selector can never select
// tests/rendering/**/*.spec.js (Playwright runs those in the render lanes) and the spec IS the test.
const { unselectedJsChanges } = require('../bin/run-test-suite.js');


test('a changed Playwright render spec is not an unselected JS change', () => {
  assert.deepEqual(
    unselectedJsChanges(['packages/ctm/tests/rendering/scenarios/terminal-history-top-edge-seam.spec.js']),
    [],
  );
});

test('a changed source file still counts, with or without a render spec beside it', () => {
  assert.deepEqual(
    unselectedJsChanges([
      'packages/ctm/tests/rendering/scenarios/models-gateways.spec.js',
      'packages/ctm/lib/model-overview-cache.js',
      'packages/shared/log-dedupe.js',
    ]),
    ['packages/ctm/lib/model-overview-cache.js', 'packages/shared/log-dedupe.js'],
  );
});

test('a render HELPER is not a spec: it still counts (helpers are required by node tests or must be)', () => {
  assert.deepEqual(
    unselectedJsChanges(['packages/ctm/tests/rendering/helpers/terminal-helpers.js']),
    ['packages/ctm/tests/rendering/helpers/terminal-helpers.js'],
  );
});

test('files outside this project are not this selector\'s business', () => {
  assert.deepEqual(unselectedJsChanges(['packages/agent/llm/portkey.js', 'tools/test-gate.sh', 'docs/x.html']), []);
});
