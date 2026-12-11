'use strict';

// @test-inputs: ../lib/landing/attribute.js ../lib/program/batch-verdict.js

// The shared culprit attribution, moved verbatim out of lib/program/batch-verdict.js. Pure — no
// repository, no process, no port, no queue.
//
// Tier: unit. The fixture is built in the exact shape `selectionRows` accepts (read
// lib/landing/attribute.js: selectionRows/pathsByTest): an array of `{ file, reasons[] }` rows, where
// a reason carries its changed path in `via` (`tools/test-plan.js:594` `{ manifest, via: file }`). The
// real `tools/test-plan.js --json` plan object is tests/fixtures/program-batch-selection.json, exercised
// by tests/program-batch-verdict.test.js through the re-export asserted at the bottom of this file.

const assert = require('node:assert/strict');
const test = require('node:test');

const { attribute } = require('../lib/landing/attribute');
const batchVerdict = require('../lib/program/batch-verdict');

const T1 = 'proj/tests/program-batch.test.js';
const T2 = 'proj/tests/landing-queue.test.js';
const LINT_ROW = 'proj/tests/landing-gate-telemetry.test.js';
const UNPLANNED = 'proj/tests/never-planned.test.js';

// Three dispositions in the planner's own shape: two `run` rows whose `via` paths select them (T2's
// row was selected by two different changed files), and one row whose only reason is a fallback
// (a lint/slow-lane selection with NO path — it can never be attributed).
const SELECTION = [
  {
    file: T1,
    project: 'ctm',
    disposition: 'run',
    reasons: [{ manifest: 'ctm-unit', via: 'proj/lib/program/batch.js', depth: 0, read: true }],
  },
  {
    file: T2,
    project: 'ctm',
    disposition: 'run',
    reasons: [
      { manifest: 'ctm-unit', via: 'proj/lib/landing/queue.js', depth: 0, read: true },
      { manifest: 'ctm-unit', via: 'proj/lib/api/programs.js', depth: 1, read: true },
    ],
  },
  {
    file: LINT_ROW,
    project: 'ctm',
    disposition: 'scheduled-broad-lane',
    reasons: [{ fallback: 'scheduled-broad-lane', uncertaintyRef: 'u-1' }],
  },
];

test('one culprit: the single member whose changed path selected the failing test', () => {
  const members = [
    { ticketId: 'a', paths: ['proj/lib/landing/queue.js'] },
    { ticketId: 'b', paths: ['proj/lib/program/batch.js'] },
  ];
  assert.deepEqual(attribute(SELECTION, [T1], members), ['b']);
});

test('two culprits: every member in the failing test\'s `via` set is implicated, sorted', () => {
  const members = [
    { ticketId: 'c', paths: ['proj/lib/landing/queue.js'] },
    { ticketId: 'a', paths: ['proj/lib/api/programs.js'] },
    { ticketId: 'z', paths: ['proj/lib/landing/hold.js'] },
  ];
  // Both a and c selected T2, so no single member is the culprit — the caller falls back; z touched
  // nothing in T2's `via` set and stays out of it.
  assert.deepEqual(attribute(SELECTION, [T2], members), ['a', 'c']);
});

test('a failing file the plan cannot explain answers [] (never a partial guess)', () => {
  const members = [{ ticketId: 'b', paths: ['proj/lib/program/batch.js'] }];
  // (1) a file no row names at all.
  assert.deepEqual(attribute(SELECTION, [UNPLANNED], members), []);
  // (2) a LINT-ONLY failure: the row exists but its only reason carries no `via` path.
  assert.deepEqual(attribute(SELECTION, [LINT_ROW], members), []);
  // (3) one unexplained file makes the WHOLE attribution unusable, even beside an explainable one.
  assert.deepEqual(attribute(SELECTION, [T1, LINT_ROW], members), []);
});

test('an empty failing list answers []', () => {
  const members = [{ ticketId: 'b', paths: ['proj/lib/program/batch.js'] }];
  assert.deepEqual(attribute(SELECTION, [], members), []);
  assert.deepEqual(attribute(SELECTION, null, members), []);
});

test('a member that owns the failing test file itself is implicated', () => {
  // The member CHANGED the test that failed, so it owns the failure even though no other changed file
  // selected it.
  assert.deepEqual(attribute(SELECTION, [T1], [{ ticketId: 'b', paths: [T1] }]), ['b']);
});

test('the landing job member shape `{ id, paths }` works like the program\'s `{ ticketId, paths }`', () => {
  assert.deepEqual(attribute(SELECTION, [T1], [{ id: 'job-9', paths: ['proj/lib/program/batch.js'] }]), ['job-9']);
  // A landing job whose `git diff --name-only` ran inside its own project directory (a shorter path).
  assert.deepEqual(attribute(SELECTION, [T1], [{ id: 'job-9', paths: ['lib/program/batch.js'] }]), ['job-9']);
  // An id-less member is dropped, and a batch with no usable member is ambiguous.
  assert.deepEqual(attribute(SELECTION, [T1], [{ paths: ['proj/lib/program/batch.js'] }]), []);
  assert.deepEqual(attribute(SELECTION, [T1], []), []);
  // The program's `ticket_id` alias still works.
  assert.deepEqual(attribute(SELECTION, [T1], [{ ticket_id: 'b', paths: ['proj/lib/program/batch.js'] }]), ['b']);
});

test('shapes that carry no test -> path mapping answer []', () => {
  const members = [{ ticketId: 'b', paths: ['proj/lib/program/batch.js'] }];
  // The gate's own logs/<id>.selection.json: counts and phase verdicts, no test -> path mapping.
  const gateReceipt = {
    contract: 1, verdict: 'FAIL', mode: 'changed', planBase: 'HEAD',
    files: { contract: 2, unit: 3, required: 12, covered: 10, missing: 2, selected: 12 },
    phases: [], phaseObligations: [],
  };
  assert.deepEqual(attribute(gateReceipt, [T1], members), []);
  assert.deepEqual(attribute(null, [T1], members), []);
});

test('batch-verdict.js re-exports the very same function (no caller changes)', () => {
  assert.equal(batchVerdict.attribute, attribute);
  assert.deepEqual(batchVerdict.attribute(SELECTION, [T1], [{ ticketId: 'b', paths: ['proj/lib/program/batch.js'] }]), ['b']);
});
