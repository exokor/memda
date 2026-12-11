'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { classifyResumeViewport } = require('../lib/resume-viewport-classifier');
const { getStateDetector } = require('../workers/state-detectors');

const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'resume-interstitial');
const FIXTURES = ['caret', 'angle', 'boxed'];

function loadFixture(name) {
  return fs.readFileSync(path.join(FIXTURE_DIR, `interstitial-${name}.txt`), 'utf8');
}

// Each fixture, under both the native and bare provider ids, classifies as
// a live structured choice prompt with the correct option shape and a stable
// fingerprint (regression pin — a change to the fingerprint formula should be
// deliberate, not incidental).
for (const fixture of FIXTURES) {
  for (const providerId of ['claude-code', 'claude']) {
    test(`resume interstitial (${fixture}) classifies as choice via providerId=${providerId}`, () => {
      const result = classifyResumeViewport({
        providerId,
        viewportText: loadFixture(fixture),
        seedProvenance: 'live',
      });
      assert.equal(result.kind, 'waiting');
      assert.equal(result.reason, 'choice');
      assert.equal(result.prompt.canSelectStructurally, true);
      assert.equal(result.prompt.options.length, 3);
      assert.equal(result.prompt.fingerprint, 'bddffe68');
    });
  }
}

// The bare `claude` alias resolves to the same detector as `claude-code`.
test('getStateDetector("claude") aliases the claude-code detector', () => {
  const detector = getStateDetector('claude');
  assert.equal(typeof detector.detectWaitingInput, 'function');
  const result = detector.detectWaitingInput(loadFixture('caret'));
  assert.deepEqual(result, { reason: 'choice' });
});

// False-positive guards.
test('numbered prose list with no selection cursor and no confirm footer is not waiting', () => {
  const detector = getStateDetector('claude-code');
  const prose = [
    'Here is a quick plan:',
    '',
    '1. first thing',
    '2. second thing',
    '',
    'Let me know if that looks right.',
  ].join('\n');
  assert.equal(detector.detectWaitingInput(prose), null);
});

test('seed-only provenance never promotes the caret fixture to waiting', () => {
  const result = classifyResumeViewport({
    providerId: 'claude-code',
    viewportText: loadFixture('caret'),
    seedProvenance: 'seed-only',
  });
  assert.notEqual(result.kind, 'waiting');
});

test('a yes/no approval menu still classifies as approval, not demoted to choice', () => {
  const detector = getStateDetector('claude-code');
  const approval = [
    'Do you want to proceed?',
    '',
    '❯ 1. Yes',
    '  2. No',
    '',
    'Enter to confirm · Esc to cancel',
  ].join('\n');
  const result = detector.detectWaitingInput(approval);
  assert.deepEqual(result, { reason: 'approval' });
});

// The `›` (angle) selector glyph: fails before the fix (glyph class did not include
// it), passes after.
test('angle (›) selector glyph is recognized directly by detectWaitingInput', () => {
  const detector = getStateDetector('claude-code');
  const result = detector.detectWaitingInput(loadFixture('angle'));
  assert.deepEqual(result, { reason: 'choice' });
});
