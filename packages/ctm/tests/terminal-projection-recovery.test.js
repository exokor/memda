'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Recovery = require('../public/js/terminal-projection-recovery');

// Delivery-path reset: the
// 'rebuild-projection' rung (a detached-candidate rebuild, public/js/terminal-presentation-
// integration.js's former rebuild()) is deleted -- nothing has consumed a rebuilt candidate's
// promotion since _applyDetachedProjectionRecoveryFrame was deleted, so a rebuild attempt was a
// guaranteed dead end that could still allocate a detached xterm. What used to route to
// 'rebuild-projection' (terminal_apply_gap, the never-produced xterm_parse_stall, and every
// repeat sighting once rebuildAttempts >= 1) now falls through to 'diagnostic' (report only, no
// action) -- the other two rungs (keyframe, recreate-renderer) are unchanged.

test('recovery decision chooses the narrowest effective rung', () => {
  assert.deepEqual(Recovery.recoveryDecision({ reason: 'output_transport_stall' }), { action: 'keyframe' });
  assert.deepEqual(Recovery.recoveryDecision({ reason: 'xterm_render_stall' }), { action: 'recreate-renderer' });
  assert.deepEqual(Recovery.recoveryDecision({ reason: 'renderer_loss' }), { action: 'recreate-renderer' });
  assert.deepEqual(Recovery.recoveryDecision({ reason: 'terminal_apply_gap' }), { action: 'diagnostic' });
  assert.deepEqual(Recovery.recoveryDecision({ reason: 'xterm_parse_stall' }), { action: 'diagnostic' });
  assert.deepEqual(Recovery.recoveryDecision({ reason: 'unknown-reason' }), { action: 'diagnostic' });
  assert.deepEqual(Recovery.recoveryDecision({}), { action: 'diagnostic' });
});

test('presentation recovery requires two consecutive sightings of the same reason', () => {
  const first = Recovery.confirmRecovery(null, 'xterm_parse_stall', 2);
  assert.deepEqual(first, { confirmed: false, state: { reason: 'xterm_parse_stall', count: 1 } });
  const second = Recovery.confirmRecovery(first.state, 'xterm_parse_stall', 2);
  assert.deepEqual(second, { confirmed: true, state: { reason: 'xterm_parse_stall', count: 2 } });
  assert.deepEqual(Recovery.confirmRecovery(second.state, 'renderer_loss', 2), {
    confirmed: false, state: { reason: 'renderer_loss', count: 1 },
  });
});

test('recoveryDecision() no longer exposes candidateReapDecision (deleted with the rebuild candidate)', () => {
  assert.equal(Recovery.candidateReapDecision, undefined);
});
