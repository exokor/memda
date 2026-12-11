'use strict';

// A selected GitHub owner launch no longer exports CTM_DATA_DIR into the agent env. It
// exports
// only the one read-only file the owned helper needs, CTM_GITHUB_IDENTITY_FILE. An explicit absolute
// value wins; anything else keeps the data-dir-derived path, so non-agent callers are unchanged.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { instanceIdentityPath } = require('../github/runtime');

test('instanceIdentityPath honours an absolute CTM_GITHUB_IDENTITY_FILE', () => {
  assert.equal(instanceIdentityPath({ CTM_GITHUB_IDENTITY_FILE: '/abs/x.json' }), '/abs/x.json');
});

test('instanceIdentityPath falls back to the data dir for relative, empty or blank values', () => {
  for (const value of ['relative/x.json', '', '   ']) {
    assert.equal(
      instanceIdentityPath({ CTM_GITHUB_IDENTITY_FILE: value, CTM_DATA_DIR: '/data' }),
      path.join('/data', 'instance-id.json'),
      `CTM_GITHUB_IDENTITY_FILE=${JSON.stringify(value)}`,
    );
  }
});
