'use strict';

// @test-inputs: ../tools/test-gate.sh ../tools/check-private-data.js ../packages/ctm/lib/landing/admission-privacy.js

// The private-corpus fingerprint check (`corpus-fp`) must be in EVERY `--checks` list the
// privacy surfaces spell, not only the commit hook's. Registration lives in the
// engine and the check is a no-op when no corpus is installed (an absent corpus leaves the check clean
// with no finding and no error), so adding it everywhere is behaviour-preserving for a box with no
// corpus — this file pins the two lists a root-level test can reach through the tree's own layout
// resolvers, and `packages/ctm/tests/landing-admission-privacy.test.js` pins the third
// (`PRIVACY_CHECKS`, which must equal the gate's, so the admission can never judge less than the
// verifier). The commit hook's own list (tools/pre-commit-hook.sh) is pinned by
// tests-integration/pre-commit-external-guard-required.test.js, so it is not repeated here.
//
// Paths are resolved through packages/shared/repo-root.js (`binScript`), never spelled as a literal
// layout name: the OSS export renames this tree's bin directory, so a literal would go red in the
// destination (tools/layout-literal-lint.js, tools/repo-root-join-lint.js). Every value is derived
// from source text / module exports at run time; no owner-authored text and no real check name is a
// fixture.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');

const { binScript } = require('../packages/shared/repo-root.js');

/** Every comma-separated check-id list a source text spells after `--checks `. */
function checksLists(text) {
  return [...text.matchAll(/--checks\s+([A-Za-z0-9,_-]+)/g)].map((match) => match[1]);
}

/** Assert `list` carries corpus-fp immediately after hashed-terms. */
function assertCarriesCorpusFp(list, label) {
  const ids = list.split(',');
  assert.ok(ids.includes('hashed-terms'), `hashed-terms missing from ${label}: ${list}`);
  assert.ok(ids.includes('corpus-fp'), `corpus-fp missing from ${label}: ${list}`);
  assert.equal(ids[ids.indexOf('hashed-terms') + 1], 'corpus-fp', `corpus-fp must follow hashed-terms in ${label}: ${list}`);
}

test('the gate privacy phase --checks list carries corpus-fp', () => {
  const text = fs.readFileSync(binScript('test-gate.sh', __dirname), 'utf8');
  const lists = checksLists(text).filter((list) => list.includes('names,terms'));
  assert.ok(lists.length >= 1, `expected the gate's privacy phase --checks list, found ${lists.length}`);
  for (const list of lists) assertCarriesCorpusFp(list, 'the gate --checks list');
});

test('the check-private-data wrapper default CHECKS carries corpus-fp', () => {
  // A `..`-relative specifier is what the export rewrites, so this require is export-safe (the
  // `test-gate.sh` read above goes through `binScript` because a `path.join(__dirname, '..', 'tools', …)`
  // is exactly the literal repo-root join repo-root-join-lint refuses).
  const { CHECKS } = require('../tools/check-private-data');
  assertCarriesCorpusFp(CHECKS, 'check-private-data CHECKS');
});
