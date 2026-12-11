'use strict';

// Unit tests for the stable-identity daemon-node resolver (tools/ensure-stable-node.js). The
// resolver is dependency-injected so we can exercise every branch without macOS / network /
// codesign. It PREFERS a Developer-ID-signed BRANDED bundle (both grant-persisting AND shown
// as "Coding Task Manager"/"Memda", not "node"), signing BOTH daemon bundles, and only falls back
// to the bare notarized node on a machine WITHOUT a Developer ID: a branded bundle keeps the
// daemon's macOS permission grants attached across signing changes.

const assert = require('node:assert');
const test = require('node:test');

const { resolveStableNode, bundleAppDir } = require('../../../tools/ensure-stable-node.js');

const noop = () => {};
const CTM_EXEC = '/Users/example-x/.memda/bundles/Coding Task Manager.app/Contents/MacOS/Coding Task Manager';
const MEMDA_EXEC = '/Users/example-x/.memda/bundles/Memda.app/Contents/MacOS/Memda';
const NOTARIZED = '/Users/example-x/.memda/notarized-node/bin/node';

function mkCw(over = {}) {
  return {
    NOTARIZED_NODE_VERSION: '25.2.1',
    ctmBundleExec: () => CTM_EXEC,
    memdaBundleExec: () => MEMDA_EXEC,
    nodeReportsVersion: () => true,
    ensureNotarizedDaemonNode: () => NOTARIZED,
    ...over,
  };
}

function mkCodesign(over = {}) {
  return {
    developerIdIdentityHash: () => 'AFD51546692607295E1ADE8A9DA9FAF20870046A',
    devIdSignBundle: () => ({ signed: true, identity: 'developer-id' }),
    localCodeSignTeamId: () => 'EXAMPLE5678',
    ...over,
  };
}

function base(over = {}) {
  return {
    platform: 'darwin',
    env: {},
    pin: '25.2.1',
    cw: mkCw(),
    codesign: mkCodesign(),
    existsSync: () => true,
    log: noop,
    ...over,
  };
}

test('bundleAppDir: exec → .app directory', () => {
  assert.equal(bundleAppDir(CTM_EXEC), '/Users/example-x/.memda/bundles/Coding Task Manager.app');
  assert.equal(bundleAppDir(MEMDA_EXEC), '/Users/example-x/.memda/bundles/Memda.app');
});

test('non-darwin → empty, no provisioning', () => {
  assert.equal(resolveStableNode(base({ platform: 'linux' })), '');
});

test('Developer ID present → Dev-ID-sign BOTH bundles, return the CTM exec (branded + stable)', () => {
  const signed = [];
  const codesign = mkCodesign({
    devIdSignBundle: (appDir, id) => { signed.push({ appDir, id }); return { signed: true, identity: 'developer-id' }; },
  });
  let downloadCalled = false;
  const cw = mkCw({ ensureNotarizedDaemonNode: () => { downloadCalled = true; return NOTARIZED; } });
  const r = resolveStableNode(base({ cw, codesign }));
  assert.equal(r, CTM_EXEC, 'returns the CTM bundle exec for the CTM daemon');
  assert.deepEqual(signed, [
    { appDir: '/Users/example-x/.memda/bundles/Coding Task Manager.app', id: 'com.memda.ctm' },
    { appDir: '/Users/example-x/.memda/bundles/Memda.app', id: 'com.memda.agent' },
  ], 'signs both daemon bundles with their bundle IDs');
  assert.equal(downloadCalled, false, 'does NOT download the bare notarized node when the bundle wins');
});

test('Developer ID present but bundles ABI-mismatch the pin → skip signing, fall back to notarized', () => {
  let signCalled = false;
  const cw = mkCw({ nodeReportsVersion: () => false }); // both bundles fail the version gate
  const codesign = mkCodesign({ devIdSignBundle: () => { signCalled = true; return { signed: true }; } });
  const r = resolveStableNode(base({ cw, codesign }));
  assert.equal(signCalled, false, 'no bundle is signed when neither matches the pin');
  assert.equal(r, NOTARIZED, 'falls back to the notarized node');
});

test('Developer ID present but signing yields no Team ID → fall back to notarized', () => {
  const codesign = mkCodesign({ localCodeSignTeamId: () => '' }); // sign "succeeds" but no team landed
  assert.equal(resolveStableNode(base({ codesign })), NOTARIZED);
});

test('Dev ID present, re-sign fails this run, but CTM bundle ALREADY branded on disk → use the bundle (not anonymous node)', () => {
  // Signing may not land a team this run while the bundle is already Developer-ID-signed on disk
  // (valid + version-matched). Prefer it so the marker stays branded and the daemon keeps matching
  // the ".app" grant.
  let downloadCalled = false;
  const cw = mkCw({ ensureNotarizedDaemonNode: () => { downloadCalled = true; return NOTARIZED; } });
  const codesign = mkCodesign({
    devIdSignBundle: () => ({ signed: false }), // re-sign no-ops this run
    localCodeSignTeamId: (exec) => (exec === CTM_EXEC ? 'EXAMPLE5678' : ''), // but disk is already branded
  });
  assert.equal(resolveStableNode(base({ cw, codesign })), CTM_EXEC);
  assert.equal(downloadCalled, false, 'does NOT fall back to the anonymous notarized node');
});

test('Dev ID present, re-sign fails AND bundle ABI-mismatches pin → no branded fallback → notarized', () => {
  // Guard: the on-disk-branded preference must still respect the version (ABI) gate.
  const cw = mkCw({ nodeReportsVersion: () => false });
  const codesign = mkCodesign({
    devIdSignBundle: () => ({ signed: false }),
    localCodeSignTeamId: () => 'EXAMPLE5678',
  });
  assert.equal(resolveStableNode(base({ cw, codesign })), NOTARIZED);
});

test('no Developer ID → bare notarized node (version matches pin)', () => {
  const codesign = mkCodesign({ developerIdIdentityHash: () => '' });
  assert.equal(resolveStableNode(base({ codesign })), NOTARIZED);
});

test('no Developer ID + MEMDA_NO_NOTARIZED_NODE=1 → empty (launcher uses pinned node)', () => {
  const codesign = mkCodesign({ developerIdIdentityHash: () => '' });
  assert.equal(resolveStableNode(base({ codesign, env: { MEMDA_NO_NOTARIZED_NODE: '1' } })), '');
});

test('no Developer ID + notarized version != pin → empty (ABI gate)', () => {
  const codesign = mkCodesign({ developerIdIdentityHash: () => '' });
  assert.equal(resolveStableNode(base({ codesign, pin: '24.9.0' })), '');
});

test('Developer ID present, bundle missing → no targets, fall back to notarized', () => {
  // existsSync false → both bundles filtered out → notarized fallback.
  assert.equal(resolveStableNode(base({ existsSync: () => false })), NOTARIZED);
});

test('Developer ID present, only Memda matches the pin → CTM unsigned → fall back to notarized', () => {
  const cw = mkCw({ nodeReportsVersion: (exec) => exec === MEMDA_EXEC });
  const signed = [];
  const codesign = mkCodesign({ devIdSignBundle: (_appDir, id) => { signed.push(id); return { signed: true }; } });
  const r = resolveStableNode(base({ cw, codesign }));
  assert.deepEqual(signed, ['com.memda.agent'], 'only the matching Memda bundle is signed');
  assert.equal(r, NOTARIZED, 'CTM exec was not stabilized → notarized fallback for the CTM daemon');
});

test('notarized provisioning throws (no Dev ID) → fail-open empty', () => {
  const codesign = mkCodesign({ developerIdIdentityHash: () => '' });
  const cw = mkCw({ ensureNotarizedDaemonNode: () => { throw new Error('network down'); } });
  assert.equal(resolveStableNode(base({ cw, codesign })), '');
});
