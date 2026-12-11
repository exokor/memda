'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { activationOriginForSource, BACKGROUND_ACTIVATION_SOURCES } = require('../lib/activation-origin');

test('background activation sources classify as background', () => {
  for (const source of BACKGROUND_ACTIVATION_SOURCES) {
    assert.equal(activationOriginForSource(source), 'background', `${source} must be background`);
  }
});

test('direct user-driven sources classify as user-click', () => {
  for (const source of ['input', 'attach', 'remote-activate', 'queued-input']) {
    assert.equal(activationOriginForSource(source), 'user-click', `${source} must be user-click`);
  }
});

test('unknown/empty sources default to user-click (never silently deprioritized)', () => {
  assert.equal(activationOriginForSource(''), 'user-click');
  assert.equal(activationOriginForSource(undefined), 'user-click');
  assert.equal(activationOriginForSource('totally-unknown-source'), 'user-click');
});

test('is case/whitespace sensitive to the exact enum values (no fuzzy matching)', () => {
  assert.equal(activationOriginForSource(' auto-resume '), 'background', 'trims whitespace');
  assert.equal(activationOriginForSource('Auto-Resume'), 'user-click', 'does not case-fold');
});
