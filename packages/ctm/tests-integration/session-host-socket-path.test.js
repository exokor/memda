'use strict';

// SOCKPATH: a unix-domain socket path is capped by sun_path -- 104 bytes on
// macOS, 108 on Linux. The two control-socket
// paths lib/session-host-manager.js builds (dedicated + pool) can exceed that cap when
// CTM_DATA_DIR is deep; listen() then fails EINVAL, the host dies, and the session's process
// group is SIGTERM'd with no actionable client-visible error. This is a
// pure unit test over lib/host-registry.js's resolveHostSocketPath +
// unlinkSocketIfWithinRegistry -- no server/host spawn.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  hostRegistryDir,
  socketFallbackRoot,
  resolveHostSocketPath,
  unlinkSocketIfWithinRegistry,
  SUN_PATH_LIMIT,
} = require('../lib/host-registry');

function tmpDataDir(suffix = 'ctm-sockpath-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), suffix));
}

test('resolveHostSocketPath returns the SAME path as today under a short dataDir (regression guard)', () => {
  // A deliberately SHORT synthetic dataDir -- not mkdtemp'd, since a real
  // temp dir's prefix (os.tmpdir() + a descriptive mkdtemp suffix) can
  // itself already approach the sun_path budget on macOS. The point of this
  // test is "normal, short installs are untouched," so keep the fixture
  // short on purpose; the fallback-triggering path is covered separately
  // below with a deliberately deep fixture.
  const dataDir = '/tmp/ctm-sp';
  const basename = 'session-abc-boot1.sock';
  const resolved = resolveHostSocketPath(dataDir, basename);
  assert.equal(resolved.path, path.join(hostRegistryDir(dataDir), basename));
  assert.equal(resolved.fallback, false);
  assert.equal(resolved.reason, null);
});

test('resolveHostSocketPath falls back to a short path under the designated root when the intended path blows the sun_path limit', () => {
  // Build a dataDir deep enough that session-hosts/<uuid>-<bootslug>.sock
  // exceeds SUN_PATH_LIMIT regardless of platform.
  const root = tmpDataDir();
  const deepSegment = 'x'.repeat(40);
  const dataDir = path.join(root, deepSegment, deepSegment, deepSegment);
  const basename = `${'1234abcd-1234-4abc-8abc-1234567890ab'}-bootslug1.sock`;
  const intended = path.join(hostRegistryDir(dataDir), basename);
  assert.ok(Buffer.byteLength(intended) > SUN_PATH_LIMIT - 1, 'test setup must actually exceed the limit');

  let resolved;
  try {
    resolved = resolveHostSocketPath(dataDir, basename);
    assert.equal(resolved.fallback, true);
    assert.ok(resolved.reason, 'fallback must record a reason');
    assert.ok(Buffer.byteLength(resolved.path) <= SUN_PATH_LIMIT - 1, 'fallback path must itself be within the limit');
    const fallbackRoot = path.resolve(socketFallbackRoot()) + path.sep;
    assert.ok(path.resolve(resolved.path).startsWith(fallbackRoot), 'fallback path must live under the designated fallback root');
    assert.ok(resolved.path.endsWith('.sock'), 'fallback path must keep the .sock suffix');

    // Stable across repeated calls for the same input.
    const again = resolveHostSocketPath(dataDir, basename);
    assert.equal(again.path, resolved.path);
    assert.equal(again.fallback, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    if (resolved) fs.rmSync(resolved.path, { force: true });
  }
});

test('resolveHostSocketPath uses Buffer.byteLength, not .length, for the limit check (multibyte paths)', () => {
  // A run of multibyte characters where .length (UTF-16 code units) would
  // under-count the actual byte length sun_path cares about.
  const root = tmpDataDir();
  const multibyte = '中文'.repeat(30); // each char is 3 bytes in UTF-8, 1 UTF-16 code unit
  const dataDir = path.join(root, multibyte);
  const basename = 'session-x-boot1.sock';
  const intended = path.join(hostRegistryDir(dataDir), basename);

  // Sanity: this path is short by .length semantics alone but long in bytes.
  assert.ok(Buffer.byteLength(intended) > intended.length, 'multibyte fixture must actually diverge from .length');

  let resolved;
  try {
    resolved = resolveHostSocketPath(dataDir, basename);
    const expectFallback = Buffer.byteLength(intended) > SUN_PATH_LIMIT - 1;
    assert.equal(resolved.fallback, expectFallback);
    if (expectFallback) {
      assert.ok(Buffer.byteLength(resolved.path) <= SUN_PATH_LIMIT - 1);
    } else {
      assert.equal(resolved.path, intended);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    if (resolved?.fallback) fs.rmSync(resolved.path, { force: true });
  }
});

test('unlinkSocketIfWithinRegistry still refuses arbitrary outside paths', async () => {
  const dataDir = tmpDataDir();
  try {
    assert.equal(await unlinkSocketIfWithinRegistry(dataDir, '/etc/passwd'), false);
    assert.equal(await unlinkSocketIfWithinRegistry(dataDir, '/tmp/evil.sock'), false);
    assert.equal(
      await unlinkSocketIfWithinRegistry(dataDir, path.join(hostRegistryDir(dataDir), '..', 'escaped.sock')),
      false
    );
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('unlinkSocketIfWithinRegistry now accepts a path inside the designated fallback root', async () => {
  const dataDir = tmpDataDir();
  try {
    const fallbackDir = socketFallbackRoot();
    fs.mkdirSync(fallbackDir, { recursive: true, mode: 0o700 });
    const fallbackSocket = path.join(fallbackDir, 'unlink-guard-test-fixture.sock');
    fs.writeFileSync(fallbackSocket, '');
    const removed = await unlinkSocketIfWithinRegistry(dataDir, fallbackSocket);
    assert.equal(removed, true);
    assert.equal(fs.existsSync(fallbackSocket), false);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// Reviewer hardening: the fallback root lives in a SHARED tmp dir, so its permissions must be
// verified rather than trusted — otherwise a PTY control socket could end up in a directory
// another local user pre-created (the 0700 rule exists to prevent that exposure).
//
// What is testable here without a second uid: a pre-existing, over-permissive root that WE own is
// repaired to 0700 before any socket path is handed out. The companion guard — refusing a root
// owned by a DIFFERENT user, where chmod cannot repair it — is asserted by inspection of
// ensureDirSync's uid check in lib/host-registry.js, since simulating foreign ownership would
// require running as another user. Stated plainly rather than faked with a mock.
test('SOCKPATH hardening: a pre-existing over-permissive fallback root is repaired to 0700', () => {
  const os = require('node:os');
  const fsMod = require('node:fs');
  const pathMod = require('node:path');
  const registry = require('../lib/host-registry');

  const root = registry.socketFallbackRoot();
  const existed = fsMod.existsSync(root);
  const priorMode = existed ? (fsMod.statSync(root).mode & 0o777) : null;
  fsMod.mkdirSync(root, { recursive: true, mode: 0o700 });
  fsMod.chmodSync(root, 0o777);
  try {
    const deepDataDir = pathMod.join(os.tmpdir(), 'x'.repeat(90));
    const resolved = registry.resolveHostSocketPath(deepDataDir, 'some-session-boot.sock');
    assert.equal(resolved.fallback, true, 'a 90-char-deep dataDir must exceed sun_path and fall back');
    assert.ok(resolved.path.startsWith(root + pathMod.sep), 'fallback socket must live in the designated root');
    assert.equal(fsMod.statSync(root).mode & 0o777, 0o700,
      'the fallback root must be repaired to 0700 before any socket path is handed out');
  } finally {
    if (existed && priorMode != null) fsMod.chmodSync(root, priorMode);
    else fsMod.rmSync(root, { recursive: true, force: true });
  }
});

test('SOCKPATH hardening: ensureDirSync refuses a foreign-owned fallback root (source pin)', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'lib', 'host-registry.js'), 'utf8');
  assert.match(src, /st\.uid !== process\.getuid\?\.\(\)/,
    'the fallback root must verify ownership, not just best-effort chmod');
  assert.match(src, /refusing socket fallback dir not owned by this user/,
    'a foreign-owned fallback root must be refused loudly');
});
