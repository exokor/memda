'use strict';

// Memda's Messages probe must name the SAME FDA identity the grant is
// charged to. On a box whose Memda runs inside Memda.app, macOS charges the .app, not the
// `~/.memda/notarized-node/bin/node` exec running inside it. `inspectIMessage` therefore takes an
// injected `opts.identityPath` (CTM hands in the permissions-service identity), defaulting to the
// launcher-exported `MEMDA_APP_BUNDLE` through the package's env-flags seam; an unset/empty value
// keeps today's execPath resolution byte-for-byte.
//
// Regression: the probe used to name the wrong identity (the exec, not the app). This test pins
// the `identityPath` contract.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const { getLiveCapabilities } = require('../runtime/live-capabilities');

// The minimum caller surface getLiveCapabilities needs: no real Slack/GWS/brain, an injected fs so
// the Messages probe reads EPERM off the fixture rather than the host, and a fixed clock.
function baseOpts(overrides = {}) {
  return {
    now: () => '2026-12-05T00:00:00.000Z',
    platform: 'darwin',
    slackMcp: { loadToken: () => null },
    gwsSetup: { isGwsInstalled: () => false, getClientCredentials: () => null, getGwsProfiles: () => [], listAccounts: () => [] },
    imessageDbPath: '/fixture/chat.db',
    fs: {
      existsSync: () => true,
      statSync: () => ({ size: 1024 }),
      accessSync: () => { const err = new Error('permission denied'); err.code = 'EPERM'; throw err; },
      constants: fs.constants,
    },
    brain: { getCheckpoint: () => null },
    ...overrides,
  };
}

function imessageFor(opts) {
  return getLiveCapabilities(opts).capabilities.imessage;
}

test('an injected identityPath makes the Messages probe name that app bundle', () => {
  const imessage = imessageFor(baseOpts({ identityPath: '/x/Memda.app' }));
  assert.equal(imessage.fullDiskAccess, false);
  assert.equal(imessage.fdaTarget.path, '/x/Memda.app');
  assert.equal(imessage.fdaTarget.kind, 'app');
  assert.equal(imessage.fdaTarget.displayName, 'Memda');
  assert.ok(imessage.note.includes('/x/Memda.app'), `note must name the app: ${imessage.note}`);
});

test('with no identityPath the probe falls back to MEMDA_APP_BUNDLE through the env seam', () => {
  const prev = process.env.MEMDA_APP_BUNDLE;
  process.env.MEMDA_APP_BUNDLE = '/Applications/Memda.app';
  try {
    const imessage = imessageFor(baseOpts());
    assert.equal(imessage.fdaTarget.path, '/Applications/Memda.app');
    assert.equal(imessage.fdaTarget.kind, 'app');
    assert.equal(imessage.fdaTarget.displayName, 'Memda');
  } finally {
    if (prev === undefined) delete process.env.MEMDA_APP_BUNDLE; else process.env.MEMDA_APP_BUNDLE = prev;
  }
});

test('an empty env value keeps today’s execPath resolution (no bundle)', () => {
  const prev = process.env.MEMDA_APP_BUNDLE;
  delete process.env.MEMDA_APP_BUNDLE;
  try {
    const execPath = '/h/.memda/notarized-node/bin/node';
    const imessage = imessageFor(baseOpts({ execPath, fdaDeps: { realpathSync: (p) => p, existsSync: () => true } }));
    assert.equal(imessage.fdaTarget.path, execPath);
    assert.equal(imessage.fdaTarget.kind, 'binary');
    assert.equal(imessage.fdaTarget.displayName, 'node');
  } finally {
    if (prev === undefined) delete process.env.MEMDA_APP_BUNDLE; else process.env.MEMDA_APP_BUNDLE = prev;
  }
});

test('an explicit empty identityPath falls through to the exec path, never an empty app target', () => {
  const execPath = '/h/.memda/notarized-node/bin/node';
  const imessage = imessageFor(baseOpts({ identityPath: '', execPath, fdaDeps: { realpathSync: (p) => p, existsSync: () => true } }));
  assert.equal(imessage.fdaTarget.kind, 'binary');
  assert.equal(imessage.fdaTarget.path, execPath);
});
