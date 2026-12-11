'use strict';

// Non-behavioural LEDGERS never re-key a static unit
// test. The `asset` manifest row (tools/test-input-digest.js's componentAssetDigest)
// is PER COMPONENT, so one ledger's bytes used to sit in every digest of that
// component; over the last 60 main commits the churn included
// packages/ctm/tests/quarantine.json and
// packages/ctm/lib/main-thread-lint-exemptions.json.
//
// Changing tests/quarantine.json or a `*-exemptions.json` does not change
// any test's digest; changing a fixture under tests/fixtures/ or (served scope)
// public/index.html still does.
//
// The component asset digest is recomputed here (never by re-reading file content)
// exactly as digestForTest consumes it -- the `['asset', component, digest]`
// manifest row is the ONLY path by which an asset file reaches a test's digest.
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const { componentAssetDigest, isComponentAssetPath } = require('../tools/test-input-digest');
const { projectDirs } = require('../tools/lib-repo-layout');

// The layout table spells the project directory, never a literal (layout-literal-lint).
const CTM = projectDirs(path.resolve(__dirname, '..')).ctm;

function blobs(entries) {
  return new Map(Object.entries(entries));
}

// One component's tracked files: two non-behavioural ledgers, one fixture, one
// served asset, one JS file (never an asset row).
const BASE = {
  [`${CTM}/tests/quarantine.json`]: 'a'.repeat(40),
  [`${CTM}/tests/test-groups.json`]: '0'.repeat(40),
  [`${CTM}/lib/main-thread-lint-exemptions.json`]: 'b'.repeat(40),
  [`${CTM}/tests/fixtures/sample.json`]: 'c'.repeat(40),
  [`${CTM}/public/index.html`]: 'd'.repeat(40),
  [`${CTM}/lib/server.js`]: 'e'.repeat(40),
};

function digestWith(rel, sha, scope) {
  return componentAssetDigest('.', CTM, { blobShaOf: blobs({ ...BASE, [rel]: sha }), scope });
}

for (const scope of ['served', 'static']) {
  test(`the ${scope} scope: quarantine.json and *-exemptions.json/*-baseline*.json are never asset rows`, () => {
    const baseline = componentAssetDigest('.', CTM, { blobShaOf: blobs(BASE), scope });

    // Excluded in BOTH scopes: their churn must not re-key a single test.
    assert.equal(digestWith(`${CTM}/tests/quarantine.json`, 'z'.repeat(40), scope), baseline,
      'a quarantine.json edit must not change the component asset digest');
    assert.equal(digestWith(`${CTM}/lib/main-thread-lint-exemptions.json`, 'z'.repeat(40), scope), baseline,
      'a *-exemptions.json edit must not change the component asset digest');
    for (const rel of ['lint/file-size-baseline.json', `${CTM}/lint/function-size-baseline.json`, `${CTM}/lib/thing-baseline-v2.json`]) {
      assert.equal(isComponentAssetPath(rel, scope), false, `${rel} is a non-behavioural ledger`);
    }

    // Fixtures stay in the digest: a test that reads one is keyed on its content.
    assert.notEqual(digestWith(`${CTM}/tests/fixtures/sample.json`, 'z'.repeat(40), scope), baseline,
      'a fixture edit must still change the component asset digest');

    // served assets stay in the digest; 'static' excludes public/ (unchanged rule).
    if (scope === 'served') {
      assert.notEqual(digestWith(`${CTM}/public/index.html`, 'z'.repeat(40), scope), baseline,
        "a served asset edit changes the 'served' digest");
    } else {
      assert.equal(digestWith(`${CTM}/public/index.html`, 'z'.repeat(40), scope), baseline,
        "'static' already excluded public/");
    }
    // test-groups.json is NOT a ledger: it is planner input, so it stays.
    assert.notEqual(digestWith(`${CTM}/tests/test-groups.json`, 'z'.repeat(40), scope), baseline,
      'test-groups.json is planner input and stays in the digest');
  });
}

test('the exclusion is a path rule for ledgers, not a blanket tests/ or json exclusion', () => {
  assert.equal(isComponentAssetPath(`${CTM}/tests/quarantine.json`, 'served'), false);
  assert.equal(isComponentAssetPath(`${CTM}/tests/quarantine.json`, 'static'), false);
  assert.equal(isComponentAssetPath('tests/quarantine.json', 'served'), false);
  assert.equal(isComponentAssetPath(`${CTM}/lib/main-thread-lint-exemptions.json`, 'served'), false);
  assert.equal(isComponentAssetPath(`${CTM}/lint/test-timing-baseline.json`, 'static'), false);
  // Kept: fixtures, fixtures named "baseline", and the quarantine SCHEMA (only the
  // ledger file itself is non-behavioural).
  assert.equal(isComponentAssetPath(`${CTM}/tests/fixtures/sample.json`, 'served'), true);
  assert.equal(isComponentAssetPath(`${CTM}/tests/fixtures/baseline.json`, 'served'), true,
    'a fixture that happens to sit in a fixtures/ directory stays: only *-baseline/-exemptions ledgers are excluded');
  assert.equal(isComponentAssetPath(`${CTM}/tests/quarantine-schema.json`, 'served'), true);
});
