'use strict';

// A managed runtime refused to verify (MANAGED_RUNTIME_INVALID, phase
// `probe`) because the stored `selectionSha256` hashed `st_dev`, and the APFS Data volume's device number
// moved from 16777233 to 16777232 while every byte, inode and timestamp stayed the same. These tests pin:
// * new captures record a DEVICE-FREE digest;
// * a legacy (device-bound) receipt still verifies, with or without device renumbering;
// * anything other than renumbered devices -- a replaced inode, a device outside its block -- refuses.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const provenance = require('../packages/shared/runtime-provenance.js');
const managedRuntime = require('../packages/shared/managed-runtime.js');

let world;
let selected;

test.before(() => {
  world = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-device-drift-'));
  fs.mkdirSync(path.join(world, 'bin'));
  selected = path.join(world, 'bin', 'node');
  fs.symlinkSync(process.execPath, selected);
});

test.after(() => {
  if (world) fs.rmSync(world, { recursive: true, force: true });
});

/** An INDEPENDENT oracle for the legacy (create-memda <= 0.10.3) device-bound projection, so the test
 * never derives its expectation from the module under test. `devOf` rewrites each observed device. */
function legacyDigest(selectedPath, { devOf = (dev) => dev, inoOf = (ino) => ino } = {}) {
  const chain = new Map();
  const walk = (input) => {
    let current = path.parse(input).root;
    for (const component of input.slice(current.length).split(path.sep).filter(Boolean)) {
      current = path.join(current, component);
      if (chain.has(current)) continue;
      const stat = fs.lstatSync(current);
      const entry = { path: current, dev: devOf(stat.dev, current), ino: stat.ino, mode: stat.mode };
      chain.set(current, entry);
      if (stat.isSymbolicLink()) {
        entry.link = fs.readlinkSync(current);
        walk(path.resolve(path.dirname(current), entry.link));
      }
    }
  };
  const resolved = path.resolve(selectedPath);
  const execPath = fs.realpathSync(resolved);
  walk(resolved);
  walk(execPath);
  const stat = fs.statSync(execPath);
  const binary = {
    dev: devOf(stat.dev, execPath), ino: inoOf(stat.ino), size: stat.size, mode: stat.mode,
    mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs,
  };
  return crypto.createHash('sha256').update(JSON.stringify({
    selectedPath: resolved,
    execPath,
    chain: [...chain.values()].sort((a, b) => a.path.localeCompare(b.path)),
    binary,
  })).digest('hex');
}

/** A capture record whose stored selection digest is `selectionSha256`, as an old receipt held it. */
function storedCapture(selectionSha256) {
  return { ...provenance.probeRuntime(selected), selectionSha256 };
}

/** Run `body` while fs reports the device of every path under `prefix` as `mapDev(dev)`. */
function withRemappedDevices(prefix, mapDev, body) {
  const remap = (stat, target) => {
    if (typeof target !== 'string' || !path.resolve(target).startsWith(prefix)) return stat;
    const copy = Object.assign(Object.create(Object.getPrototypeOf(stat)), stat);
    copy.dev = mapDev(stat.dev);
    return copy;
  };
  const { lstatSync } = fs;
  fs.lstatSync = (target, ...rest) => remap(lstatSync(target, ...rest), target);
  try { return body(); } finally { fs.lstatSync = lstatSync; }
}

test('a new capture records a device-free digest that a device renumbering does not change', () => {
  const plain = provenance.captureExecutableSelection(selected).selectionSha256;
  assert.notEqual(plain, legacyDigest(selected), 'the recorded digest is no longer the device-bound projection');
  const renumbered = withRemappedDevices(world, (dev) => dev + 7,
    () => provenance.captureExecutableSelection(selected).selectionSha256);
  assert.equal(renumbered, plain);
});

test('a legacy device-bound receipt on unchanged devices still verifies on every path', async () => {
  const legacy = legacyDigest(selected);
  const runtime = storedCapture(legacy);
  assert.deepEqual(provenance.revalidateRuntime(runtime), runtime);
  assert.deepEqual(await provenance.revalidateRuntimeAsync(runtime), runtime);
  assert.deepEqual(provenance.probeRuntime(selected, { expectedSelectionSha256: legacy }), runtime);
  assert.deepEqual(await provenance.probeRuntimeAsync(selected, { expectedSelectionSha256: legacy }), runtime);
  assert.equal(provenance.captureExecutableSelection(selected, { expectedSelectionSha256: legacy }).selectionSha256, legacy);
});

test('the field report: a legacy receipt recorded one device number higher verifies after the renumbering', async () => {
 // The receipt was written when the volume was 16777233; it is 16777232 now.
  const legacy = legacyDigest(selected, { devOf: (dev) => dev + 1 });
  assert.notEqual(legacy, legacyDigest(selected));
  const runtime = storedCapture(legacy);
  assert.deepEqual(provenance.revalidateRuntime(runtime), runtime);
  assert.deepEqual(await provenance.revalidateRuntimeAsync(runtime), runtime);
  const fresh = provenance.probeRuntime(selected, { expectedSelectionSha256: legacy });
  for (const key of provenance.CAPTURE_KEYS) assert.equal(fresh[key], runtime[key], key);
  assert.equal(provenance.captureExecutableSelection(selected, { expectedSelectionSha256: legacy }).selectionSha256, legacy);
});

test('two distinct devices may each be renumbered within their own block', () => {
 // Make the fixture's own components a second device, then record each device at another number.
  withRemappedDevices(world, (dev) => dev + 256 * 40, () => {
    const legacy = legacyDigest(selected, {
      devOf: (dev, target) => (path.resolve(target).startsWith(world) ? dev + 3 : dev + 1),
    });
    const reported = provenance.captureExecutableSelection(selected, { expectedSelectionSha256: legacy }).selectionSha256;
    assert.equal(reported, legacy);
  });
});

test('a replaced executable (different inode) still refuses even when only devices look renumbered', () => {
  const legacy = legacyDigest(selected, { devOf: (dev) => dev + 1, inoOf: (ino) => ino + 1 });
  const runtime = storedCapture(legacy);
  assert.throws(() => provenance.revalidateRuntime(runtime), /binary or selection changed/u);
  const fresh = provenance.captureExecutableSelection(selected, { expectedSelectionSha256: legacy });
  assert.notEqual(fresh.selectionSha256, legacy);
});

test('a device number outside its 256-number block is not treated as a renumbering', () => {
  const legacy = legacyDigest(selected, { devOf: (dev) => dev + 256 });
  assert.throws(() => provenance.revalidateRuntime(storedCapture(legacy)), /binary or selection changed/u);
});

test('a malformed stored selection digest is refused, never searched', () => {
  assert.throws(() => provenance.captureExecutableSelection(selected, { expectedSelectionSha256: 'not-a-digest' }),
    /expected selection digest is invalid/u);
});

test('the managed-runtime verifier hands the stored digest to its probe', () => {
  const calls = [];
  const probe = (target, options) => { calls.push([target, options]); throw new Error('stop after the call'); };
  const context = { capture: { selectedPath: selected, selectionSha256: 'c'.repeat(64) } };
  assert.throws(() => managedRuntime.verifyManagedRuntimeContextSync(context, { probe }));
 // A non-branded context is refused before any probe; the seam contract is pinned by the source instead.
  assert.equal(calls.length, 0);
  const source = fs.readFileSync(path.join(__dirname, '..', 'packages', 'shared', 'managed-runtime.js'), 'utf8');
  assert.match(source, /probe\(ownDataValue\(context\.capture, 'selectedPath'\), expectedSelectionOf\(context\)\)/u);
});

// The synchronous capture used to read the whole runtime binary (`fs.readFileSync(fd)`) on every
// install, so the installer held large dead ArrayBuffers while CTM and Memda booted. It now hashes in
// bounded chunks through the held descriptor, like the async twin: the same digest, and never a
// whole-file read.
test('the synchronous capture hashes the binary in chunks and matches the whole-file digest', async () => {
  const expected = crypto.createHash('sha256').update(fs.readFileSync(fs.realpathSync(process.execPath))).digest('hex');
  const realReadFileSync = fs.readFileSync;
  let wholeFileReads = 0;
  fs.readFileSync = (...args) => { wholeFileReads += 1; return realReadFileSync(...args); };
  let captured;
  try { captured = provenance.captureExecutable(selected); } finally { fs.readFileSync = realReadFileSync; }
  assert.equal(captured.binarySha256, expected);
  assert.equal(wholeFileReads, 0, 'the binary is never read whole');
  const asyncCaptured = await provenance.captureExecutableAsync(selected);
  assert.equal(asyncCaptured.binarySha256, captured.binarySha256);
  assert.equal(asyncCaptured.selectionSha256, captured.selectionSha256);
});
