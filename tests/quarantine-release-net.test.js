'use strict';

// The pure net-survival filter the quarantine release fence's RANGE walk uses (fix-forward, r147h):
// a row a commit removes is not a release when the same row is present again in that ledger at the
// range tip. Identity is (file, test), exactly what the guard's removals compare with. The integration
// shapes (real git repos) live in tests-integration/quarantine-release-guard.test.js; this file pins the
// pure decision, including its edge shapes.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { survivingRemovals } = require('../tools/lib/quarantine-release-net');

const A = { file: 'tests/a.test.js', test: '(file)', owner: 'x', expires: '2026-12-31' };
const B = { file: 'tests/b.test.js', test: 'case one', owner: 'y' };
const keyOf = (entry) => `${entry && entry.file}\t${entry && entry.test}`;

test('a removed row present at the tip is dropped; one absent at the tip is kept', () => {
  const present = new Set([keyOf(B)]);
  assert.deepEqual(survivingRemovals([A, B], present, keyOf), [A], 'A is back at the tip, B is not');
});

test('the identity ignores every field except file and test', () => {
  const edited = { file: A.file, test: A.test, owner: 'someone', expires: '2027-06-01', note: 'edited' };
  assert.deepEqual(survivingRemovals([A], new Set([keyOf(edited)]), keyOf), [],
    'a restored row differs only in formatting/fields and is still the same quarantine');
  // ...but a different test name in the same file is a different quarantine, so it is not filtered.
  const renamed = { file: A.file, test: 'another case', owner: A.owner };
  assert.deepEqual(survivingRemovals([A], new Set([keyOf(renamed)]), keyOf), [A]);
});

test('an empty removal set stays empty (and a non-array is treated as empty)', () => {
  assert.deepEqual(survivingRemovals([], new Set([keyOf(A)]), keyOf), []);
  assert.deepEqual(survivingRemovals(undefined, new Set(), keyOf), []);
  assert.deepEqual(survivingRemovals(null, null, keyOf), []);
});

test('an empty tip (presentKeys empty or omitted) keeps every removal', () => {
  assert.deepEqual(survivingRemovals([A, B], new Set(), keyOf), [A, B]);
  assert.deepEqual(survivingRemovals([A], [], keyOf), [A], 'an array of keys is accepted too');
});

test('the default key matches the guard\'s file+test identity when none is handed in', () => {
  assert.deepEqual(survivingRemovals([A], new Set(['tests/a.test.js\t(file)'])), []);
  // A row missing file or test can never match a key and is kept (never silently dropped).
  assert.deepEqual(survivingRemovals([{ owner: 'x' }], new Set(['\t'])).length, 1);
});
