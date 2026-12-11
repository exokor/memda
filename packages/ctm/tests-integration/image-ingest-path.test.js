'use strict';

// Guards the terminal image-reference-paste stabilization endpoint
// (`POST /api/images/ingest-path`). The endpoint copies a local image file
// (e.g. a macOS screenshot temp path) into the served images dir so CTM can
// forward a STABLE path to the provider instead of the ephemeral, fs-leaking
// /var/folders/.../TemporaryItems/...png temp path that flashed in the composer.

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const { _ingestPathFromInput, _ingestSourceAllowed } = require('../api-prompts');

test('_ingestPathFromInput decodes file:// URLs and accepts absolute paths', () => {
  assert.equal(
    _ingestPathFromInput('file:///tmp/TemporaryItems/NSIRD_x.png'),
    path.resolve('/tmp/TemporaryItems/NSIRD_x.png')
  );
  // URL-encoded spaces in screenshot names must decode.
  assert.equal(
    _ingestPathFromInput('file:///tmp/Temporary%20Items/Screen%20Shot.png'),
    path.resolve('/tmp/Temporary Items/Screen Shot.png')
  );
  assert.equal(
    _ingestPathFromInput('/Users/example-x/Pictures/a.png'),
    path.resolve('/Users/example-x/Pictures/a.png')
  );
  // Relative paths and non-file URLs are rejected.
  assert.equal(_ingestPathFromInput('relative/a.png'), '');
  assert.equal(_ingestPathFromInput('https://example.com/a.png'), '');
  assert.equal(_ingestPathFromInput(''), '');
  assert.equal(_ingestPathFromInput(null), '');
});

test('_ingestSourceAllowed confines sources to temp/home roots', () => {
  // Contract: callers pass a realpath-resolved path, and _ingestSourceAllowed
  // realpath-resolves each allowed root, so the comparison is symlink-stable on
  // macOS (where /tmp -> /private/tmp and /var/folders -> /private/var/folders).
  // Build candidates from the realpath of each allowed root.
  const tmpReal = fs.realpathSync(os.tmpdir());
  assert.equal(_ingestSourceAllowed(path.join(tmpReal, 'TemporaryItems', 'x.png')), true);
  const homeReal = fs.realpathSync(process.env.HOME || os.homedir());
  assert.equal(_ingestSourceAllowed(path.join(homeReal, 'Desktop', 'shot.png')), true);

  // Arbitrary system paths must be refused — this localhost endpoint must not
  // be coaxable into copying sensitive files into the served images dir.
  assert.equal(_ingestSourceAllowed('/etc/hosts.png'), false);
  assert.equal(_ingestSourceAllowed('/usr/local/bin/codex.png'), false);
  // Path-traversal escape from an allowed root must not slip through.
  assert.equal(_ingestSourceAllowed('/tmp/../etc/passwd.png'), false);
});

test('symlink inside an allowed root cannot smuggle an out-of-root target', () => {
  // Regression for the symlink-bypass path-traversal: a `.png` symlink that
  // LIVES inside an allowed temp root but TARGETS a sensitive system file. A
  // string-only containment check (the pre-fix behavior) would wrongly allow it
  // because the symlink's own path is inside the root; the fix resolves symlinks
  // (realpath) before the allowlist check so the real target is what's judged.
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ingest-symlink-'));
  try {
    const link = path.join(dir, 'evil.png');
    fs.symlinkSync('/etc/passwd', link);

    // The symlink's OWN path is inside an allowed root — proves the string-only
    // check (passing the unresolved path) would have let it through.
    assert.equal(_ingestSourceAllowed(link), true);

    // But the handler resolves symlinks first; the REAL target is outside every
    // allowed root, so the realpath-based check refuses it. This is the bypass
    // the fix closes (the handler also rejects symlinks outright via lstat).
    const real = fs.realpathSync(link);
    assert.equal(_ingestSourceAllowed(real), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
