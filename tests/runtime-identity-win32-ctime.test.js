'use strict';

// Native Windows retest: re-running the installer failed at
// `plist-generation` with `runtime executable binary or selection changed`
// (`packages/installer/lib/runtime-provenance.js:810`) although `node.exe`'s bytes and path were identical.
// The persisted `selectionSha256` hashed `ctimeMs`, and NTFS `ctime` is not a content or replacement
// signal: a per-user `icacls` recipe (and any ACL write, ownership change or real-time scanner)
// rewrites `ctime` on the file and on every descendant while every byte stays the same. A single
// `icacls` on `%USERPROFILE%\.memda\runtimes` bumps `node.exe`'s `ctimeMs` and
// nothing else.
//
// These tests pin the fix, which is scoped to `win32` only:
// * A win32 identity whose ONLY change is `ctimeMs` revalidates;
// * The same ctime-only change on POSIX still fails, and the POSIX projection still carries
// `ctimeMs` at its original position, so every existing POSIX digest stays byte-for-byte
// (POSIX digest bytes are unchanged against a fixed fixture);
// * The PRE-change projection (which hashed `ctimeMs` on every platform) was ctime-sensitive,
// i.e. the win32 case failed before this fix -- reconstructed here as an oracle, and
// demonstrated against the unmodified module in `a scratch dir`.
//
// The platform is injected (`platform: 'win32'` / `'linux'`) so no Windows host is needed and no real
// ACL write ever happens.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const provenance = require('../packages/shared/runtime-provenance.js');

const FIXTURE_BYTES = 'runtime-identity fixture\n';

let world;
let exe;

test.before(() => {
  world = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-runtime-ctime-'));
  exe = path.join(world, 'node');
  fs.writeFileSync(exe, FIXTURE_BYTES);
  fs.chmodSync(exe, 0o755);
});

test.after(() => {
  if (world) fs.rmSync(world, { recursive: true, force: true });
});

// ── an INDEPENDENT oracle ──────────────────────────────────────────────────────────────────────
// The expectation never comes from the module under test. `deviceFreeDigest` is the frozen
// `device-free-v2` serialization; `oracleDigest` rebuilds a real selection through it for a platform.

function deviceFreeDigest({ selectedPath, execPath, chain, binary }) {
  const sortedChain = [...chain].sort((a, b) => a.path.localeCompare(b.path)).map(({ dev, ...rest }) => rest);
  const { dev, ...binaryRest } = binary;
  return crypto.createHash('sha256').update(JSON.stringify({
    projection: 'device-free-v2', selectedPath, execPath, chain: sortedChain, binary: binaryRest,
  })).digest('hex');
}

/** The frozen identity SHAPE per platform: POSIX carries `ctimeMs` immediately after `mtimeMs`; win32
 * omits it because an ACL write is not a change to the file being selected. */
function identityOf(stat, platform) {
  const identity = { dev: stat.dev, ino: stat.ino, size: stat.size, mode: stat.mode, mtimeMs: stat.mtimeMs };
  if (platform !== 'win32') identity.ctimeMs = stat.ctimeMs;
  return identity;
}

function chainOf(selectedPath, execPath) {
  const chain = new Map();
  const walk = (input) => {
    let current = path.parse(input).root;
    for (const component of input.slice(current.length).split(path.sep).filter(Boolean)) {
      current = path.join(current, component);
      if (chain.has(current)) continue;
      const stat = fs.lstatSync(current);
      chain.set(current, { path: current, dev: stat.dev, ino: stat.ino, mode: stat.mode });
      if (stat.isSymbolicLink()) walk(path.resolve(path.dirname(current), fs.readlinkSync(current)));
    }
  };
  walk(selectedPath);
  walk(execPath);
  return [...chain.values()];
}

function oracleDigest(selectedPath, platform) {
  const resolved = path.resolve(selectedPath);
  const execPath = fs.realpathSync(resolved);
  return deviceFreeDigest({
    selectedPath: resolved,
    execPath,
    chain: chainOf(resolved, execPath),
    binary: identityOf(fs.statSync(execPath), platform),
  });
}

/** Move ONLY `ctimeMs` on the fixture. A mode write updates `ctime` even when the mode value is
 * unchanged, and a hard link/unlink pair is the second metadata-only write that touches nothing else.
 * Returns the stat pair, or null when this filesystem offered no ctime-only write at all. */
function bumpCtimeOnly(target) {
  const before = fs.statSync(target);
  const writes = [
    () => fs.chmodSync(target, before.mode & 0o7777),
    () => { fs.linkSync(target, `${target}.ctime-probe`); fs.unlinkSync(`${target}.ctime-probe`); },
  ];
  for (const write of writes) {
    try { write(); } catch { continue; }
    const after = fs.statSync(target);
    if (after.ctimeMs === before.ctimeMs) continue;
    assert.equal(after.mtimeMs, before.mtimeMs, 'the ctime-only probe must not move mtime');
    assert.equal(after.size, before.size, 'the ctime-only probe must not change size');
    assert.equal(after.ino, before.ino, 'the ctime-only probe must not replace the inode');
    assert.equal(after.mode, before.mode, 'the ctime-only probe must not change mode');
    return { before, after };
  }
  return null;
}

// ── win32 identity revalidation ─────────────────────────────────────────────────────────────
test('a win32 identity whose only change is ctimeMs revalidates', (t) => {
  const recorded = provenance.captureExecutable(exe, { platform: 'win32' });
 // `bumpCtimeOnly` itself asserts that mtime, size, inode and mode are untouched: the ONLY moved
 // field is the one NTFS cannot use as a content signal.
  if (bumpCtimeOnly(exe) === null) {
    t.skip('this filesystem offered no ctime-only metadata write');
    return;
  }

  const revalidated = provenance.revalidateRuntime(recorded, { platform: 'win32' });
  assert.deepEqual(revalidated, recorded);
  assert.equal(provenance.captureExecutable(exe, { platform: 'win32' }).selectionSha256, recorded.selectionSha256,
    'the win32 selection digest must be ctime-insensitive');
});

test('the win32 projection omits ctimeMs and equals the oracle', () => {
  assert.equal(
    provenance.captureExecutable(exe, { platform: 'win32' }).selectionSha256,
    oracleDigest(exe, 'win32'),
  );
});

// ── POSIX stays ctime-sensitive ─────────────────────────────────────────────────────────────
test('the same ctime-only change on POSIX still fails', (t) => {
  const recorded = provenance.captureExecutable(exe, { platform: 'linux' });
  if (bumpCtimeOnly(exe) === null) {
    t.skip('this filesystem offered no ctime-only metadata write');
    return;
  }
  assert.throws(
    () => provenance.revalidateRuntime(recorded, { platform: 'linux' }),
    /runtime executable (binary or )?selection changed/,
  );
  assert.notEqual(provenance.captureExecutable(exe, { platform: 'linux' }).selectionSha256, recorded.selectionSha256,
    'the POSIX selection digest must remain ctime-sensitive');
});

test('the POSIX projection keeps ctimeMs (frozen fixture bytes)', () => {
 // A fully synthetic fixture, so these two digests are literal constants of the frozen projection:
 // the POSIX identity carries `ctimeMs` at its original position, the win32 identity does not.
 // (The two literals are the projection's own bytes for THIS fixture path; they move with it, so a
 // rename of the synthetic path — every brand-bearing literal in the export did — moves them too.)
  const chain = [{ path: '/opt/memda/bin/node', ino: 4242, mode: 33261 }];
  const head = { selectedPath: '/opt/memda/bin/node', execPath: '/opt/memda/bin/node', chain };
  const shared = { dev: 16777233, ino: 844424930811255, size: 93882184, mode: 33261, mtimeMs: 1700000000000.5 };
  assert.equal(
    deviceFreeDigest({ ...head, binary: { ...shared, ctimeMs: 1795264806325.885 } }),
    '6bbf6abf1ca997ea6b99eb3c3e0342b65c79114038ddebfb27623924ef2d2c5f',
  );
  assert.equal(
    deviceFreeDigest({ ...head, binary: { ...shared } }),
    'a2aba26c089dba4724edf824961d865c35521bab256c2562a4ce113df3ae2fd9',
  );
 // …and the module produces exactly the POSIX one for a real selection (so the literal above is the
 // module's own projection, not just this oracle's).
  assert.equal(provenance.captureExecutable(exe, { platform: 'linux' }).selectionSha256, oracleDigest(exe, 'linux'));
});

// ── the pre-change (buggy) projection ───────────────────────────────────────────────────────
test('the PRE-change win32 projection was ctime-sensitive (the bug this fixes)', (t) => {
  const before = fs.statSync(exe);
  if (bumpCtimeOnly(exe) === null) {
    t.skip('this filesystem offered no ctime-only metadata write');
    return;
  }
  const after = fs.statSync(exe);
 // `platform: 'linux'` reconstructs the PRE-change projection on every platform, win32 included: the
 // old code carried `ctimeMs` unconditionally, so the literal same file produced two different digests
 // across an ACL write and `revalidateRuntime` refused. The fixed win32 projection does not move.
  const chainBefore = chainOf(path.resolve(exe), fs.realpathSync(exe));
  const oldProjectionBefore = deviceFreeDigest({
    selectedPath: path.resolve(exe), execPath: fs.realpathSync(exe), chain: chainBefore, binary: identityOf(before, 'linux'),
  });
  const oldProjectionAfter = deviceFreeDigest({
    selectedPath: path.resolve(exe), execPath: fs.realpathSync(exe), chain: chainOf(path.resolve(exe), fs.realpathSync(exe)),
    binary: identityOf(after, 'linux'),
  });
  assert.notEqual(oldProjectionBefore, oldProjectionAfter, 'the pre-change projection must move on ctime alone');
  assert.equal(
    deviceFreeDigest({
      selectedPath: path.resolve(exe), execPath: fs.realpathSync(exe), chain: chainBefore, binary: identityOf(before, 'win32'),
    }),
    deviceFreeDigest({
      selectedPath: path.resolve(exe), execPath: fs.realpathSync(exe), chain: chainOf(path.resolve(exe), fs.realpathSync(exe)),
      binary: identityOf(after, 'win32'),
    }),
    'the fixed win32 projection must not move on ctime alone',
  );
});
