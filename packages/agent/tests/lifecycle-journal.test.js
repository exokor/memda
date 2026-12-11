'use strict';

// An `exit_kind: 'external_signal'` record is
// today's plain checks (nonzero code, present signal) would otherwise call
// "clean, silent" — see lib/lifecycle-journal.js's isNonCleanPredecessor().

const test = require('node:test');
const assert = require('node:assert/strict');

const { isNonCleanPredecessor, describeRestartReason } = require('../lib/lifecycle-journal');

test('exit_kind:external_signal is non-clean even with exit_code:0 and signal:null', () => {
  const record = {
    event: 'exit', exit_code: 0, signal: null,
    exit_kind: 'external_signal', signal_received: 'SIGTERM',
    pid: 1234, uptime_s: 42,
  };
  assert.equal(isNonCleanPredecessor(record), true);
  const breadcrumb = describeRestartReason(record);
  assert.match(breadcrumb, /stopped by external SIGTERM/);
  assert.match(breadcrumb, /1234/);
  assert.match(breadcrumb, /42s/);
});

test('a plain exit 0 record with no exit_kind stays clean/silent', () => {
  const record = { event: 'exit', exit_code: 0, signal: null, pid: 1234, uptime_s: 42 };
  assert.equal(isNonCleanPredecessor(record), false);
  assert.equal(describeRestartReason(record), null);
});

test('a nonzero-code or signaled exit without exit_kind is still non-clean (unchanged behaviour)', () => {
  assert.equal(isNonCleanPredecessor({ event: 'exit', exit_code: 1, signal: null }), true);
  assert.equal(isNonCleanPredecessor({ event: 'exit', exit_code: 0, signal: 'SIGKILL' }), true);
});

test('a kill record is still non-clean (unchanged behaviour)', () => {
  assert.equal(isNonCleanPredecessor({ event: 'kill' }), true);
});
