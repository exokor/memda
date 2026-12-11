'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const Restore = require('../public/js/terminal-restore-state');

test('activation overlay is shown only when no local restore source exists', () => {
  assert.equal(Restore.shouldShowInitialOverlay({
    hasTerminal: true,
    canRestoreExitedText: false,
    hasCachedSnapshot: false,
    shouldRestoreSavedText: false,
  }), true);
  assert.equal(Restore.shouldShowInitialOverlay({
    hasTerminal: true,
    canRestoreExitedText: false,
    hasCachedSnapshot: true,
    shouldRestoreSavedText: false,
  }), false);
});

test('activation restore decision prefers saved text over cached snapshots', () => {
  const decision = Restore.activationRestoreDecision({
    canRestoreExitedText: false,
    shouldRestoreSavedText: true,
    hasCachedSnapshot: true,
    cachedSnapshotDimsMatch: true,
  });
  assert.equal(decision.state, Restore.STATES.RESTORE_SAVED);
  assert.equal(decision.reason, 'snapshot-shorter-than-saved');
});

test('dimension-mismatched cached snapshots wait for fresh server snapshot', () => {
  const decision = Restore.activationRestoreDecision({
    canRestoreExitedText: false,
    shouldRestoreSavedText: false,
    hasCachedSnapshot: true,
    cachedSnapshotDimsMatch: false,
  });
  assert.equal(decision.state, Restore.STATES.WAIT_FRESH_SNAPSHOT);
  assert.equal(decision.action, 'show-loading-overlay');
});

test('activation request decision keeps snapshot authoritative and clears stale queue', () => {
  assert.deepEqual(Restore.activationRequestDecision({ needsAttach: true }), {
    state: Restore.STATES.ATTACHING,
    messageType: 'attach',
    clearStaleQueue: true,
    reason: 'needs-attach',
  });
  assert.deepEqual(Restore.activationRequestDecision({ needsAttach: false }), {
    state: Restore.STATES.SNAPSHOT_REQUESTED,
    messageType: 'snapshot',
    clearStaleQueue: true,
    reason: 'refresh-snapshot',
  });
  assert.deepEqual(Restore.activationRequestDecision({ needsAttach: false, hasReusableHotTerminal: true }), {
    state: Restore.STATES.REUSE_HOT_TERMINAL,
    messageType: null,
    clearStaleQueue: false,
    reason: 'reuse-hot-terminal',
  });
  assert.deepEqual(Restore.activationRequestDecision({ needsAttach: true, hasReusableHotTerminal: true }), {
    state: Restore.STATES.ATTACHING,
    messageType: 'attach',
    clearStaleQueue: true,
    reason: 'needs-attach',
  });
  assert.deepEqual(Restore.activationRequestDecision({ needsAttach: true, isExited: true }), {
    state: Restore.STATES.REUSE_HOT_TERMINAL,
    messageType: null,
    clearStaleQueue: false,
    reason: 'exited-local-terminal',
  });
});

test('view state epoch tuples compare restore readiness inputs', () => {
  const view = Restore.createViewState({
    contentEpoch: 2,
    layoutEpoch: 1,
    rendererEpoch: 3,
    attachEpoch: 4,
    restoreEpoch: 5,
    phase: Restore.PHASES.READY,
  });
  const tuple = Restore.epochTuple(view);
  assert.deepEqual(tuple, {
    contentEpoch: 2,
    layoutEpoch: 1,
    rendererEpoch: 3,
    attachEpoch: 4,
    restoreEpoch: 5,
  });
  assert.equal(Restore.tuplesEqual(tuple, { ...tuple }), true);
  assert.equal(Restore.tuplesEqual(tuple, { ...tuple, restoreEpoch: 6 }), false);
});

test('request phases distinguish attach from snapshot-style restores', () => {
  assert.equal(Restore.requestPhase('attach'), Restore.PHASES.ATTACH_REQUESTED);
  assert.equal(Restore.requestPhase('snapshot'), Restore.PHASES.SNAPSHOT_REQUESTED);
  assert.equal(Restore.requestPhase('reflow'), Restore.PHASES.SNAPSHOT_REQUESTED);
});
