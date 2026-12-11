'use strict';
// A completed term.write() callback is evidence that the
// write ATTEMPT finished, not that the viewport actually changed. onRendered previously reset the
// liveness-watchdog escalation counter and the absolute frame-drought clock on every completed
// write, so a frame that painted nothing counted as "productive" and disarmed liveness evidence.
//
// frameRenderedProductive is the pure decision function onRendered now gates those two resets on.
// This file proves the frame-productivity signal itself; recovery is projection-local.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { frameRenderedProductive } = require('../public/js/state-sync-client');

test('a frame that writes zero bytes is reported unchanged (cheap path)', () => {
  assert.equal(frameRenderedProductive({ data: '' }), false);
  assert.equal(frameRenderedProductive({}), false);
  assert.equal(frameRenderedProductive({ data: undefined }), false);
});

test('a frame that writes bytes is reported changed (cheap path, matches today)', () => {
  assert.equal(frameRenderedProductive({ data: '\x1b[2;1Hhello' }), true);
  assert.equal(frameRenderedProductive({ data: '\x1b[3;1H' }), true); // bare cursor placement still counts
});

test('bounded fingerprint path reports changed only when the sample actually differs', () => {
  assert.equal(frameRenderedProductive({
    sampled: true,
    beforeFingerprint: 'same\n',
    afterFingerprint: 'same\n',
  }), false);
  assert.equal(frameRenderedProductive({
    sampled: true,
    beforeFingerprint: 'old content\n',
    afterFingerprint: 'new content\n',
  }), true);
});

test('false-negative-safe: a missing/unreadable fingerprint reports unchanged, never changed', () => {
  assert.equal(frameRenderedProductive({ sampled: true, beforeFingerprint: null, afterFingerprint: null }), false);
  assert.equal(frameRenderedProductive({ sampled: true, beforeFingerprint: 'x\n', afterFingerprint: null }), false);
  assert.equal(frameRenderedProductive({ sampled: true, beforeFingerprint: undefined, afterFingerprint: undefined }), false);
});
