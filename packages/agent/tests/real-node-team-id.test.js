'use strict';

// Unit tests for packages/agent/lib/real-node.js `_resolveRealNode` — the pure decision behind the Memda
// MCP `command` / child-spawn node. A Developer-ID-signed (Team ID present) bundle exec is KEPT
// (branded "Memda" in TCC prompts + trust-cached, no exec-storm); a SELF-SIGNED bundle exec is
// de-bundled to a real node (avoids the AUTH_EXEC storm, where macOS TCC repeatedly prompts to
// control another app).

const assert = require('node:assert');
const test = require('node:test');

const { _resolveRealNode, isBundleExec } = require('../lib/real-node.js');

const BUNDLE = '/Users/example-x/.memda/bundles/Memda.app/Contents/MacOS/Memda';
const HOMEBREW = '/opt/homebrew/bin/node';

function deps(over = {}) {
  return {
    execPath: BUNDLE,
    teamIdOf: () => 'EXAMPLEID1',
    existsSync: (p) => p === HOMEBREW,
    readOrigin: () => '',
    realNode: () => '',
    env: {},
    ...over,
  };
}

test('non-bundle execPath → returned as-is (already a real node)', () => {
  assert.equal(_resolveRealNode(deps({ execPath: HOMEBREW })), HOMEBREW);
});

test('Developer-ID-signed bundle exec (Team ID present) → KEPT (branded + trust-cached)', () => {
  assert.equal(_resolveRealNode(deps({ teamIdOf: () => 'EXAMPLEID1' })), BUNDLE);
});

test('self-signed bundle exec (no Team ID) → de-bundled to a real node', () => {
  assert.equal(_resolveRealNode(deps({ teamIdOf: () => '' })), HOMEBREW);
});

test('self-signed bundle → prefers node-origin when it exists', () => {
  const ORIGIN = '/Users/example-x/.nvm/versions/node/v25.2.1/bin/node';
  const r = _resolveRealNode(deps({
    teamIdOf: () => '',
    readOrigin: () => ORIGIN,
    existsSync: (p) => p === ORIGIN || p === HOMEBREW,
  }));
  assert.equal(r, ORIGIN);
});

test('self-signed bundle → honors CTM_REAL_NODE before the hardcoded fallbacks', () => {
  const ENVNODE = '/custom/node';
  const r = _resolveRealNode(deps({
    teamIdOf: () => '',
    env: { CTM_REAL_NODE: ENVNODE },
    existsSync: (p) => p === ENVNODE || p === HOMEBREW,
  }));
  assert.equal(r, ENVNODE);
});

test('self-signed bundle, no real candidate exists → falls back to the (bundle) execPath', () => {
  const r = _resolveRealNode(deps({ teamIdOf: () => '', existsSync: () => false }));
  assert.equal(r, BUNDLE);
});

test('a de-bundle candidate that is itself a bundle exec is skipped', () => {
  const OTHER_BUNDLE = '/Users/example-x/.memda/bundles/OtherApp.app/Contents/MacOS/OtherApp';
  assert.ok(isBundleExec(OTHER_BUNDLE));
  const r = _resolveRealNode(deps({
    teamIdOf: () => '',
    readOrigin: () => OTHER_BUNDLE,        // a bundle path must not be chosen as the "real" node
    existsSync: (p) => p === OTHER_BUNDLE || p === HOMEBREW,
  }));
  assert.equal(r, HOMEBREW);
});
