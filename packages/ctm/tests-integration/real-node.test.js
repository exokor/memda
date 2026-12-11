'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { resolveRealNode, isBundleExec } = require('../lib/real-node');

test('isBundleExec flags .app/Contents/MacOS paths', () => {
  assert.equal(isBundleExec('/Users/example-x/.memda/bundles/Memda.app/Contents/MacOS/Memda'), true);
  assert.equal(isBundleExec('/opt/homebrew/bin/node'), false);
  assert.equal(isBundleExec(''), false);
  assert.equal(isBundleExec(null), false);
});

test('non-bundle execPath resolves to itself', () => {
  assert.equal(resolveRealNode('/opt/homebrew/bin/node'), '/opt/homebrew/bin/node');
  // The real process.execPath in a test runner is never a bundle clone.
  assert.equal(resolveRealNode(), process.execPath);
});

// On win32 the pinned runtime the
// supervisor started (process.execPath) is the answer. There is no .app bundle and no codesign, so
// the POSIX de-bundle candidate list is never consulted. Reached from Linux via { platform: 'win32' }.
test('win32 resolves the pinned runtime exec and never a POSIX candidate path', () => {
  const win = 'C:\\Program Files\\nodejs\\node.exe';
  assert.equal(resolveRealNode(win, { platform: 'win32' }), win);

  // A bundle-shaped path is returned as-is on win32: no codesign probe, no POSIX candidate fallback.
  const bundleShaped = '/Applications/X.app/Contents/MacOS/X';
  assert.equal(resolveRealNode(bundleShaped, { platform: 'win32' }), bundleShaped);

  // With no explicit execPath, the current process's exec is the pinned runtime.
  assert.equal(resolveRealNode(undefined, { platform: 'win32' }), process.execPath);
});

test('bundle execPath prefers the node-origin sidecar', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'realnode-'));
  try {
    const macos = path.join(root, 'bundles', 'Memda.app', 'Contents', 'MacOS');
    fs.mkdirSync(macos, { recursive: true });
    const bundleExec = path.join(macos, 'Memda');
    fs.writeFileSync(bundleExec, '');
    // Sidecar lives at <bundleRoot>/node-origin and points at the real (existing) node.
    fs.writeFileSync(path.join(root, 'bundles', 'node-origin'), process.execPath + '\n');
    assert.equal(resolveRealNode(bundleExec), process.execPath);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('bundle execPath falls back to CTM_REAL_NODE when no sidecar', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'realnode-'));
  const prev = process.env.CTM_REAL_NODE;
  try {
    const macos = path.join(root, 'X.app', 'Contents', 'MacOS');
    fs.mkdirSync(macos, { recursive: true });
    const bundleExec = path.join(macos, 'X');
    fs.writeFileSync(bundleExec, '');
    process.env.CTM_REAL_NODE = process.execPath;
    assert.equal(resolveRealNode(bundleExec), process.execPath);
  } finally {
    if (prev === undefined) delete process.env.CTM_REAL_NODE;
    else process.env.CTM_REAL_NODE = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('never returns a bundle path as the resolved real node', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'realnode-'));
  try {
    const macos = path.join(root, 'X.app', 'Contents', 'MacOS');
    fs.mkdirSync(macos, { recursive: true });
    const bundleExec = path.join(macos, 'X');
    fs.writeFileSync(bundleExec, '');
    // A sidecar pointing back at a bundle path must be rejected.
    fs.writeFileSync(path.join(root, 'node-origin'), bundleExec + '\n');
    const resolved = resolveRealNode(bundleExec);
    assert.equal(isBundleExec(resolved), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('KEEPS a Developer-ID/notarized bundle exec (Team ID) — so the branded TCC identity flows through', () => {
  // A bundle exec carrying a stable Team Identifier is trust-cached (no exec storm) AND branded,
  // so it must NOT be de-bundled to "node" — that is what lets the Screen Recording grant attribute
  // to the branded app ("Memda").
  const bundleExec = '/Users/example-x/.memda/bundles/Memda.app/Contents/MacOS/Memda';
  assert.equal(resolveRealNode(bundleExec, { teamIdOf: () => 'EXAMPLE5678' }), bundleExec);
});

test('still de-bundles a SELF-SIGNED bundle exec (no Team ID) to avoid the AUTH_EXEC storm', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'realnode-'));
  try {
    const macos = path.join(root, 'X.app', 'Contents', 'MacOS');
    fs.mkdirSync(macos, { recursive: true });
    const bundleExec = path.join(macos, 'X');
    fs.writeFileSync(bundleExec, '');
    fs.writeFileSync(path.join(root, 'node-origin'), process.execPath + '\n');
    // Empty Team ID ⇒ self-signed ⇒ de-bundle (as before).
    assert.equal(resolveRealNode(bundleExec, { teamIdOf: () => '' }), process.execPath);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
