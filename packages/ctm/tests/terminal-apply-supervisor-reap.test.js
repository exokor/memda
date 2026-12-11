'use strict';

// Delivery-path reset (final pass): the frame-token API (begin/isCurrent/settle/
// reapStale/guardCompletion), the frame-admission queue (offer/completeQueue/retireQueue/
// queueSnapshot/noteExternalBytes), and the candidate/disposeCandidate machinery they alone fed
// are all deleted from terminal-apply-supervisor.js -- none had a production producer left
// (begin()/offer() had zero callers, so `candidate` never became non-null and
// disposeCandidate's only reader, reset()'s discard-on-reset branch, was already a guaranteed
// no-op). reset() -- the DEGRADED self-heal exit, still a live non-frame supervisor user
// (index.html's terminal-bootstrap call site) -- is kept and re-tested against its current
// (simpler) shape.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTerminalApplySupervisor } = require('../public/js/terminal-apply-supervisor');

test('reset() always advances the generation, drops the mutation queue, and returns idle', () => {
  const supervisor = createTerminalApplySupervisor();
  const result = supervisor.reset({ reason: 'degraded' });
  assert.deepEqual(result, { state: 'idle', generation: 2, reason: 'degraded' });
  const snap = supervisor.snapshot();
  assert.equal(snap.state, 'idle');
  assert.equal(snap.generation, 2);
  assert.equal(snap.candidatePresent, false);
  assert.equal(snap.currentAgeMs, 0);
  assert.equal(snap.candidateAgeMs, 0);
});

test('reset() advances past a caller-requested generation that is not actually higher', () => {
  const supervisor = createTerminalApplySupervisor({ initialGeneration: 5 });
  const result = supervisor.reset({ reason: 'degraded', generation: 1 });
  assert.equal(result.generation, 6);
});

test('reset() advances to a caller-requested generation that IS higher', () => {
  const supervisor = createTerminalApplySupervisor({ initialGeneration: 5 });
  const result = supervisor.reset({ reason: 'degraded', generation: 9 });
  assert.equal(result.generation, 9);
});

test('snapshot() reports the frame-token fields as their permanent post-reset values', () => {
  const supervisor = createTerminalApplySupervisor();
  const snap = supervisor.snapshot();
  assert.equal(snap.seq, 0);
  assert.equal(snap.currentAgeMs, 0);
  assert.equal(snap.currentRecovery, false);
});

test('the supervisor no longer exposes the deleted frame-token API or frame-admission queue', () => {
  const supervisor = createTerminalApplySupervisor();
  for (const name of [
    'begin', 'isCurrent', 'settle', 'reapStale', 'guardCompletion', 'offer',
    'completeQueue', 'retireQueue', 'queueSnapshot', 'noteExternalBytes',
  ]) {
    assert.equal(typeof supervisor[name], 'undefined', `${name} must not be exported`);
  }
});
