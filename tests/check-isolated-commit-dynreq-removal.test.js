'use strict';

// dynamic-requires ledger removal companion (companion to
// tests/check-isolated-commit-raf-companion.test.js's rAF baseline case). The dynamic-require lint
// fails closed on any live undeclared site, so deleting a declared site's file deadlocked the isolation rule until
// a removal-only ledger diff -- every removed row's file itself staged-deleted this same commit --
// could ride with ANY co-staged file (not just the files the ledger still declares), covering the
// multi-file removal that also has to touch a registry, a per-project lint config, and a test.

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  checkIsolatedCommit,
  isCompanionRatchet,
  ratchetCompanionScope,
  DYNAMIC_REQUIRES_LEDGER,
} = require('../tools/check-isolated-commit');

function dynReqRow(file, extra = {}) {
  return { file, line: 0, kind: 'argument', ...extra };
}
function dynReqDoc(rows) {
  return JSON.stringify({ version: 1, sites: rows }, null, 2);
}
// `readStaged`/`readParent` resolve the LEDGER's own doc for its own path (every other file reads
// as absent from both -- content is never consulted for them). `isStagedDeletion` is the same
// injectable predicate `detectSplitCommit` already uses (`options.isStagedDeletion`), here reporting
// which of the co-staged paths this commit deletes.
function dynReqOptions({ stagedRows, headRows, deleted = [] }) {
  const deletedSet = new Set(deleted);
  return {
    readStaged: (rel) => (rel === DYNAMIC_REQUIRES_LEDGER ? dynReqDoc(stagedRows) : null),
    readParent: (ref, rel) => (ref === 'HEAD' && rel === DYNAMIC_REQUIRES_LEDGER ? dynReqDoc(headRows) : null),
    isStagedDeletion: (rel) => deletedSet.has(rel),
  };
}

const REMOVED = 'pkg/removed-module.js';
const HEAD_ROWS = [dynReqRow('pkg/a.js'), dynReqRow(REMOVED), dynReqRow('pkg/z.js')];
const STAGED_ROWS_REMOVAL_ONLY = [dynReqRow('pkg/a.js'), dynReqRow('pkg/z.js')];

test('dynreq companion: removal-only diff + the removed row\'s file deleted rides with any co-staged file', () => {
  const files = [DYNAMIC_REQUIRES_LEDGER, REMOVED, 'pkg/unrelated-code.js', 'release/ownership-registry.json'];
  const options = dynReqOptions({
    stagedRows: STAGED_ROWS_REMOVAL_ONLY,
    headRows: HEAD_ROWS,
    deleted: [REMOVED], // the removed row's file is itself a staged deletion in this commit.
  });
  assert.equal(isCompanionRatchet(DYNAMIC_REQUIRES_LEDGER, files, options), true);
  const result = checkIsolatedCommit(files, options);
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(result.offenders, []);
});

test('dynreq companion: removal-only diff but the removed row\'s file is NOT deleted is refused (old message)', () => {
  const files = [DYNAMIC_REQUIRES_LEDGER, REMOVED, 'pkg/unrelated-code.js', 'release/ownership-registry.json'];
  const options = dynReqOptions({
    stagedRows: STAGED_ROWS_REMOVAL_ONLY,
    headRows: HEAD_ROWS,
    deleted: [], // REMOVED is still present in the staged index -- not a deletion.
  });
  assert.equal(isCompanionRatchet(DYNAMIC_REQUIRES_LEDGER, files, options), false);
  const result = checkIsolatedCommit(files, options);
  assert.equal(result.ok, false);
  assert.deepEqual(result.offenders, ['pkg/unrelated-code.js', 'release/ownership-registry.json']);
  assert.match(result.reason, /also staged \(not allowed\)/);
});

test('dynreq companion: an added or edited row alongside a deletion admits nothing beyond declared files', () => {
  const files = [DYNAMIC_REQUIRES_LEDGER, REMOVED, 'pkg/unrelated-code.js'];
  const addedRowCases = {
    added: [...STAGED_ROWS_REMOVAL_ONLY, dynReqRow('pkg/new-site.js')],
    edited: [dynReqRow('pkg/a.js'), { ...dynReqRow('pkg/z.js'), note: 'changed' }],
    reordered: [dynReqRow('pkg/z.js'), dynReqRow('pkg/a.js')],
  };
  for (const [name, stagedRows] of Object.entries(addedRowCases)) {
    const options = dynReqOptions({ stagedRows, headRows: HEAD_ROWS, deleted: [REMOVED] });
    const scope = ratchetCompanionScope(DYNAMIC_REQUIRES_LEDGER, files, options);
    assert.equal(scope.has('pkg/unrelated-code.js'), false, name);
    const result = checkIsolatedCommit(files, options);
    assert.equal(result.ok, false, `${name}: ${result.reason}`);
    assert.deepEqual(result.offenders, ['pkg/unrelated-code.js'], name);
  }
});

test('dynreq companion: the existing declared-files ride-along still rides (regression)', () => {
  const declaredFile = 'bin/some-dynamic-require-site.js';
  const stagedRows = [dynReqRow(declaredFile)];
  const headRows = [];
  const files = [DYNAMIC_REQUIRES_LEDGER, declaredFile];
  const options = dynReqOptions({ stagedRows, headRows, deleted: [] });
  assert.equal(isCompanionRatchet(DYNAMIC_REQUIRES_LEDGER, files, options), true);
  const result = checkIsolatedCommit(files, options);
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(result.offenders, []);
});
