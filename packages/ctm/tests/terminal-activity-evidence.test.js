'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  isUiRefreshActivitySource,
  ptyRuntimeActivityDecision,
  shouldRecordProviderBusyStatusEvidence,
} = require('../lib/terminal-activity-evidence');

test('ui refresh busy-status frames are not provider activity evidence', () => {
  assert.equal(isUiRefreshActivitySource('pty-ui-refresh'), true);
  assert.equal(isUiRefreshActivitySource('attached-pty-ui-refresh'), true);
  assert.equal(isUiRefreshActivitySource('pty'), false);

  assert.equal(shouldRecordProviderBusyStatusEvidence('pty-ui-refresh'), false);
  assert.equal(shouldRecordProviderBusyStatusEvidence('attached-pty-ui-refresh'), false);
  assert.equal(shouldRecordProviderBusyStatusEvidence('pty'), true);
});

test('PTY runtime activity rejects idle redraws, restore repaint, and waiting status noise', () => {
  assert.deepEqual(ptyRuntimeActivityDecision({
    activeChunk: false,
  }), { activityChunk: false, runtimeActivityChunk: false });
  assert.deepEqual(ptyRuntimeActivityDecision({
    activeChunk: true,
    restoreActivitySuppressed: true,
  }), { activityChunk: true, runtimeActivityChunk: false });
  assert.deepEqual(ptyRuntimeActivityDecision({
    activeChunk: true,
    statusOnlyChunk: true,
    waitingForInput: true,
    busyStatusChunk: false,
  }), { activityChunk: false, runtimeActivityChunk: false });
  assert.deepEqual(ptyRuntimeActivityDecision({
    activeChunk: true,
    suppressedUiRefreshChunk: true,
  }), { activityChunk: false, runtimeActivityChunk: false });
  assert.deepEqual(ptyRuntimeActivityDecision({
    activeChunk: true,
    suppressedInputEchoChunk: true,
  }), { activityChunk: false, runtimeActivityChunk: false });
});

test('PTY runtime activity admits genuine provider output and busy waiting-status output', () => {
  assert.deepEqual(ptyRuntimeActivityDecision({
    activeChunk: true,
  }), { activityChunk: true, runtimeActivityChunk: true });
  assert.deepEqual(ptyRuntimeActivityDecision({
    activeChunk: true,
    statusOnlyChunk: true,
    waitingForInput: true,
    busyStatusChunk: true,
  }), { activityChunk: true, runtimeActivityChunk: true });
});
