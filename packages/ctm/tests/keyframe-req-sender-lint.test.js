'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { analyze, collectSources } = require('../bin/keyframe-req-sender-lint');

test('the current tree admits exactly one keyframe-req sender', () => {
  const sources = collectSources();
  const result = analyze(sources);
  assert.deepEqual(result.violations, []);
  assert.ok(result.ok);
  // The sender itself (_requestStateSyncKeyframe's priority-bypass branch and its ordinary
  // discipline 'send' branch) still exists -- this is not a vacuous pass.
  assert.ok(result.allowedCount >= 1);
});

test('a second raw keyframe-req sender outside the admitted file fails', () => {
  const sources = new Map([
    ['public/js/terminal/runtime-16.js', "send({ type: 'keyframe-req', id });"],
    ['public/index.html', "send({ type: 'keyframe-req', id, claimVisible: true });"],
  ]);
  const result = analyze(sources);
  assert.equal(result.ok, false);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].file, 'public/index.html');
  assert.equal(result.violations[0].count, 1);
});

test('a commented-out raw sender does not trip the lint', () => {
  const sources = new Map([
    ['public/index.html', "// send({ type: 'keyframe-req', id });"],
  ]);
  const result = analyze(sources);
  assert.equal(result.ok, true);
  assert.deepEqual(result.violations, []);
});

test('the sender file may contain more than one literal call site', () => {
  const sources = new Map([
    [
      'public/js/terminal/runtime-16.js',
      "send({ type: 'keyframe-req', id, priority: true });\n"
      + "send({ type: 'keyframe-req', id, requestToken: '' });",
    ],
  ]);
  const result = analyze(sources);
  assert.equal(result.ok, true);
  assert.equal(result.allowedCount, 2);
});
