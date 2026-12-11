'use strict';

// Client-side gap test.
//
// A synthesized env.serial gap on a session's message stream must trigger
// EXACTLY ONE resync request per gap episode (5s single-episode latch)
// -- not one per gapped message. Uses a controllable
// `now()` (no real timers) to exercise the latch boundary deterministically.

const assert = require('node:assert/strict');
const test = require('node:test');

const protocol = require('../public/js/protocol');

function stamped(type, serial, extra = {}) {
  return { type, id: 'session-1', env: { v: 1, epoch: 0, serial }, ...extra };
}

test('a serial gap requests exactly one resync per episode (burst of gapped messages)', () => {
  let clock = 0;
  const decoder = protocol.createProtocolDecoder({ now: () => clock });

  // 1, 2, 3 in order -- no gap.
  assert.equal(decoder.decodeAndValidate(stamped('created', 1), 'session-1').gap, false);
  assert.equal(decoder.decodeAndValidate(stamped('created', 2), 'session-1').gap, false);
  assert.equal(decoder.decodeAndValidate(stamped('created', 3), 'session-1').gap, false);

  // Jump straight to 7 -- a gap (missed 4,5,6).
  const first = decoder.decodeAndValidate(stamped('created', 7), 'session-1');
  assert.equal(first.gap, true);
  assert.equal(decoder.shouldRequestResync('session-1'), true, 'first gap in the episode opens it and requests a resync');

  // Two more gapped messages arrive within the SAME episode (still < 5s later).
  clock += 1000;
  const second = decoder.decodeAndValidate(stamped('created', 12), 'session-1');
  assert.equal(second.gap, true);
  assert.equal(decoder.shouldRequestResync('session-1'), false, 'still inside the 5s latch -- no second resync');

  clock += 1000;
  const third = decoder.decodeAndValidate(stamped('created', 20), 'session-1');
  assert.equal(third.gap, true);
  assert.equal(decoder.shouldRequestResync('session-1'), false, 'still inside the 5s latch -- no third resync');

  assert.equal(decoder.counters.gapsDetected, 3, 'all three gaps were detected...');
  assert.equal(decoder.counters.resyncsRequested, 1, '...but only one resync was actually requested for the episode');
});

test('a new gap AFTER the 5s latch expires opens a second episode', () => {
  let clock = 0;
  const decoder = protocol.createProtocolDecoder({ now: () => clock });
  decoder.decodeAndValidate(stamped('created', 1), 'session-1');
  decoder.decodeAndValidate(stamped('created', 5), 'session-1'); // gap
  assert.equal(decoder.shouldRequestResync('session-1'), true);

  clock += protocol.GAP_EPISODE_LATCH_MS + 1;
  decoder.decodeAndValidate(stamped('created', 9), 'session-1'); // another gap
  assert.equal(decoder.shouldRequestResync('session-1'), true, 'the latch expired -- a fresh gap opens a new episode');
  assert.equal(decoder.counters.resyncsRequested, 2);
});

test('gap tracking is per-session -- two sessions do not interfere', () => {
  const decoder = protocol.createProtocolDecoder({ now: () => 0 });
  decoder.decodeAndValidate(stamped('created', 1), 'session-A');
  decoder.decodeAndValidate(stamped('created', 1), 'session-B');
  const gapA = decoder.decodeAndValidate(stamped('created', 5), 'session-A');
  const okB = decoder.decodeAndValidate(stamped('created', 2), 'session-B');
  assert.equal(gapA.gap, true);
  assert.equal(okB.gap, false, 'session-B stayed in-order and must not be flagged by session-A gap');
});

test('frame/terminal-dirty traffic never triggers gap detection (exempt, no env expected)', () => {
  const decoder = protocol.createProtocolDecoder({ now: () => 0 });
  assert.equal(protocol.isExempt('frame'), true);
  assert.equal(protocol.isExempt('terminal-dirty'), true);
  // decodeAndValidate would treat a frame as ok:true/exempt, but the real
  // dispatch point (public/index.html) never even calls it for frame types
  // -- see the isExempt guard at the _dispatchWebSocketMessage call site.
  const result = decoder.decodeAndValidate({ type: 'frame', id: 's', seq: 99 }, 's');
  assert.equal(result.accept, true);
  assert.equal(result.gap, false);
});

test('a malformed registered message warns and stays accepted without a retired drop counter', () => {
  const warnings = [];
  const decoder = protocol.createProtocolDecoder({ warn: (message) => warnings.push(message) });
  const result = decoder.decodeAndValidate({ type: 'terminal-geometry-claim-v2', id: 'session-1' }, 'session-1');

  assert.equal(result.accept, true);
  assert.equal(result.validation.mode, 'warn');
  assert.equal(decoder.counters.warned, 1);
  assert.equal('strictDropped' in decoder.counters, false, 'the retired counter is not exposed');
  assert.equal(warnings.length, 1);
});
