'use strict';
// The app's mouse-tracking mode and encoding are SURFACE STATE, carried on
// `frame.surface.mouse` on every keyframe AND every delta, so any client holding a current frame
// holds the current mouse mode -- no client has to have been listening at the moment the mode
// changed (which is precisely what the out-of-band `tui-mode` message cannot promise).
//
// And a mouse-mode flip must NOT bump `surface.epoch` or force a keyframe. Mouse mode is
// carried on the surface but is deliberately not part of surface IDENTITY: it is not geometry and
// it invalidates no rendered row. Forcing a keyframe per toggle would manufacture the keyframe
// storm this behaviour exists to avoid.
//
// These tests assert on the EMITTED frame object (what a browser would receive), not on
// frameAuthority() directly, so a later emitter refactor that builds the payload somewhere else
// only passes if it still carries the fields.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFrameEmitter } = require('../lib/state-sync/frame-emitter');

const CLIENT = { clientId: 'viewer', socketGeneration: 1 };

function grid(overrides) {
  return {
    cols: 10,
    rows: 2,
    baseRow: 0,
    rowAnsi: ['a', 'b'],
    bufferType: 'normal',
    cursor: { row: 1, col: 1, visible: true },
    ...(overrides || {}),
  };
}

function harness(initialGrid) {
  const sent = [];
  let t = 1000;
  let current = initialGrid;
  const em = createFrameEmitter({
    send: (id, msg) => sent.push(msg),
    extractGrid: () => current,
    now: () => t,
    frameOpts: { minIntervalMs: 16, maxIntervalMs: 50 },
  });
  return {
    em,
    sent,
    setGrid: (next) => { current = next; },
    advance: (ms) => { t += ms; },
    attach() {
      assert.equal(em.noteClientAttached('s', CLIENT.clientId, { socketGeneration: CLIENT.socketGeneration }), true);
      return sent[sent.length - 1];
    },
    push() {
      this.advance(100);
      assert.equal(em.onMirrorUpdated('s', { bypassRate: true }), true);
      const frame = sent[sent.length - 1];
      em.onAck('s', frame.seq, CLIENT);
      return frame;
    },
  };
}

test('the keyframe a newly attached client receives carries the mirror`s mouse state', () => {
  const h = harness(grid({ mouseTracking: 'vt200', mouseEncoding: 'sgr' }));
  const keyframe = h.attach();
  assert.equal(keyframe.kind, 'keyframe');
  assert.deepEqual(keyframe.surface.mouse, { tracking: 'vt200', encoding: 'sgr' });
});

test('EVERY delta carries surface.mouse too, not just the keyframe', () => {
  const h = harness(grid({ mouseTracking: 'any', mouseEncoding: 'sgr' }));
  const keyframe = h.attach();
  h.em.onAck('s', keyframe.seq, CLIENT);
  for (let i = 0; i < 4; i += 1) {
    h.setGrid(grid({ mouseTracking: 'any', mouseEncoding: 'sgr', rowAnsi: [`row-${i}`, 'b'] }));
    const delta = h.push();
    assert.equal(delta.kind, 'delta', 'these must be deltas, or the test proves nothing about deltas');
    assert.deepEqual(delta.surface.mouse, { tracking: 'any', encoding: 'sgr' }, `delta ${i}`);
  }
});

test('a mirror with no mouse still states so explicitly -- absence of a field is never the signal', () => {
  const h = harness(grid());
  const keyframe = h.attach();
  assert.deepEqual(keyframe.surface.mouse, { tracking: 'none', encoding: 'x10' },
    'a grid with no mouse fields defaults at the use site, exactly as bufferType does');
});

test('flipping the mirror`s mouse mode between frames leaves surface.epoch unchanged and forces no keyframe', () => {
  const h = harness(grid({ mouseTracking: 'none', mouseEncoding: 'x10' }));
  const keyframe = h.attach();
  h.em.onAck('s', keyframe.seq, CLIENT);
  const epoch = keyframe.surface.epoch;

  h.setGrid(grid({ mouseTracking: 'vt200', mouseEncoding: 'sgr', rowAnsi: ['a2', 'b'] }));
  const on = h.push();
  assert.deepEqual(on.surface.mouse, { tracking: 'vt200', encoding: 'sgr' });
  assert.equal(on.surface.epoch, epoch, 'a mouse-mode flip is not a surface identity change');
  assert.equal(on.kind, 'delta', 'and it does not force a keyframe (no keyframe storm)');
  assert.equal(on.keyframe, false);

  h.setGrid(grid({ mouseTracking: 'none', mouseEncoding: 'sgr', rowAnsi: ['a3', 'b'] }));
  const off = h.push();
  assert.deepEqual(off.surface.mouse, { tracking: 'none', encoding: 'sgr' },
    'flipping back is reported as faithfully as flipping on');
  assert.equal(off.surface.epoch, epoch);
  assert.equal(off.kind, 'delta');
});

test('control: a bufferType flip DOES still bump surface.epoch (identity was not widened or narrowed)', () => {
  const h = harness(grid({ mouseTracking: 'none', mouseEncoding: 'x10' }));
  const keyframe = h.attach();
  h.em.onAck('s', keyframe.seq, CLIENT);
  const epoch = keyframe.surface.epoch;
  h.setGrid(grid({ bufferType: 'alternate', mouseTracking: 'any', mouseEncoding: 'sgr', rowAnsi: ['alt', 'b'] }));
  const flipped = h.push();
  assert.equal(flipped.surface.epoch, epoch + 1, 'geometry/buffer identity still owns the epoch');
  assert.deepEqual(flipped.surface.mouse, { tracking: 'any', encoding: 'sgr' });
});

test('an unrecognized tracking or encoding value from a future mirror folds onto the fail-closed default', () => {
  const h = harness(grid({ mouseTracking: 'telepathy', mouseEncoding: 'morse' }));
  const keyframe = h.attach();
  assert.deepEqual(keyframe.surface.mouse, { tracking: 'none', encoding: 'x10' },
    'the emitted frame must always be a value the validator accepts (the validator fails closed)');
});

// The relay is the third link in the chain and has its own history: server.js once rebuilt the
// relayed frame from a named-field allowlist and silently dropped `scrollbackElidedCount` that way.
// The worker->main->client hop must therefore copy `surface` WHOLESALE, not field by field, or a
// surface field added here never reaches a browser. The v2 rebuild inside
// validateV2Authority is covered behaviourally in tests/state-sync-frame-protocol.test.js; this
// pins the one link that has no seam a unit test can reach.
test('the server.js frame relay copies surface wholesale, so a new surface field cannot be dropped in transit', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const relay = source.slice(source.indexOf("if (msg.type === 'frame') {"));
  const frameLiteral = relay.slice(relay.indexOf('const frame = {'), relay.indexOf('const commonFrameV1'));
  assert.match(frameLiteral, /\n\s*surface: msg\.surface,/,
    'a field-by-field surface rebuild here is how scrollbackElidedCount was once lost');
});
