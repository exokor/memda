'use strict';

// One atomic-write implementation for native Windows support. This is a SOURCE CENSUS (unit tier): it reads the other
// files' text and asserts each named function reaches the single implementation in
// packages/shared/platform/fs-replace.js. It never spawns a process and never writes.
//
// Directories come from the repo-layout module, never from a literal path this tree spells (an
// export can move `packages/ctm/` or `bin/`, so a literal would go red in the destination).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const { projectDirs } = require('../../../tools/lib-repo-layout.js');
const { binDirName } = require('@memda/shared/repo-root.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const DIRS = projectDirs(REPO_ROOT);
const SHARED = DIRS['shared-storage'];
const CTM = DIRS.ctm;
const BIN = binDirName(__dirname);
// The agent project's directory, found by one of its own files so no literal spelling is needed
// (the export moves it to `packages/agent/`).
const MEMDA = Object.values(DIRS).find((dir) => fs.existsSync(path.join(REPO_ROOT, dir, 'coding/turn-result-store.js')));
// The installer's own directory, found the same way -- never DIRS.installer: the export merges this
// tree's separate `installer` project into its `create-memda` one (same destination directory, a
// different project id, possibly itself brand-renamed), so no single DIRS key spells it in every
// tree the test runs in.
const INSTALLER = Object.values(DIRS).find((dir) => fs.existsSync(path.join(REPO_ROOT, dir, 'lib/service-unit.js')));

function at(dir, ...rest) {
  return path.join(REPO_ROOT, dir, ...rest);
}

function read(file, ...rest) {
  return fs.readFileSync(at(file, ...rest), 'utf8');
}

// The text of `function <name>(...) { ... }` (brace-matched), or null when it is not a declaration.
function functionBody(source, name) {
  const start = source.search(new RegExp(`function\\s+${name}\\s*\\(`));
  if (start === -1) return null;
  const open = source.indexOf('{', start);
  if (open === -1) return null;
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  return null;
}

const SEAM = at(SHARED, 'platform/fs-replace.js');

// A few converted copies below live in a file that one destination does not carry AT ALL -- not a
// layout rename but a whole file left out of that export: the release tooling and the audit harness
// stay with the maintainer checkout. `shouldCheck` still goes by actual
// existence, never by name alone: an entry on this list that IS carried here still gets the full
// check, and a file that goes missing for any OTHER reason still fails loudly (the allowlist only
// forgives the specific absences this tree already knows about, so a real regression elsewhere
// cannot silently read as "not carried").
const MAY_BE_ABSENT = new Set([
  'release-baseline.js',
  'audit/build-session-index.js',
]);
function shouldCheck(dir, file) {
  return fs.existsSync(at(dir, file)) || !MAY_BE_ABSENT.has(file);
}

// Every converted copy, with the name it keeps. Each must reach writeFileAtomic/writeFileAtomicSync
// (the seam).
const DELEGATING = [
  { dir: CTM, file: 'lib/tailscale-cert-lifecycle.js', name: 'atomicWriteFile' },
  { dir: CTM, file: 'bin/conversation-storage-auto-migration-lib.js', name: '_atomicWriteJson' },
  { dir: CTM, file: 'lib/storage-migration.js', name: 'atomicWriteJson' },
  { dir: MEMDA, file: 'coding/turn-result-store.js', name: 'atomicWrite' },
  { dir: MEMDA, file: 'lib/mcp-gateway-migrate/parts/01-is-gateway.js', name: '_atomicWriteFile' },
  { dir: MEMDA, file: 'bin/agent-memory-audit.js', name: 'writeAtomicPrivate' },
  { dir: INSTALLER, file: 'lib/service-unit.js', name: 'writeAtomic' },
  { dir: INSTALLER, file: 'lib/cutover/aux-units.js', name: 'writeAtomic' },
  { dir: BIN, file: 'release-baseline.js', name: 'writeFileAtomically' },
  { dir: BIN, file: 'audit/build-session-index.js', name: 'writeAtomic' },
];

// Copies that are NOT a temp-file+rename idiom (or whose extra behaviour cannot survive delegation).
// Each is deliberate, with its reason.
const UNDELEGATED = [
  {
    dir: BIN,
    file: 'deflake-log-sanitize.js',
    name: 'writeFileAtomic',
    reason: 'Delegating does NOT keep its own tests passing, so it is left as-is (reported). The '
      + 'deflake snapshot fixture copies this script ALONE into a fixture tree whose only source is its '
      + 'own script directory (the CTM run-test-suite-args fixture, too, through the shared bin-closure '
      + 'helper, which never walks outside the script directory), so a platform-seam require makes the '
      + 'frozen snapshot unloadable ("Cannot find module" at the require line, eaten by the deflake '
      + 'sanitizer), red-flagging the root deflake, gate-plan and parity integration suites as well. '
      + 'Converting it is correct product work but needs those fixtures taught to copy the seam first; '
      + 'none of those files is owned by this task.',
  },
  {
    dir: CTM,
    file: 'lib/agent-hooks-prune.js',
    name: 'writeFileAtomic',
    reason: 'Delegating does not keep its own tests passing, so it is left as a copy (reported). The '
      + 'seam renames through the callback form fs.rename; this file renamed through fs.promises.rename, '
      + 'and its integration test injects the rename failure by replacing fs.promises.rename, so with '
      + 'delegation the injection stops intercepting and the assertion sees no rejection. The required '
      + 'one-line test change (not owned by this task) is to stub fs.rename instead of fs.promises.rename.',
  },
  {
    dir: CTM,
    file: 'lib/media-journal.js',
    name: 'atomicWrite',
    reason: 'Same shape as agent-hooks-prune: it renamed through fs.promises.rename, and the media-store '
      + 'integration test holds the journal cursor write open by replacing fs.promises.rename, so '
      + 'delegation stops the hold and the wait times out. The required change (not owned by this task) '
      + 'is to stub fs.rename in that test. Left as a copy here so every converted file keeps its tests '
      + 'passing; converting it is correct product work once the test is re-pointed.',
  },
  {
    dir: MEMDA,
    file: 'lib/client-config-lock/parts/03-observe-sidecar.js',
    name: 'atomicWriteFileSync',
    reason: 'Not a temp+rename writer at all: it captures/replaces/closes through the client-config '
      + 'lock (captureClientConfigFile().replace()), which is what makes it atomic. Delegating to a '
      + 'plain tmp+rename would drop the lock and the close-observation, changing behaviour.',
  },
];

test('every converted copy reaches the one implementation in packages/shared/platform/fs-replace.js', () => {
  for (const { dir, file, name, calls = 'writeFileAtomic' } of DELEGATING) {
    if (!shouldCheck(dir, file)) continue; // not carried in this destination (see MAY_BE_ABSENT)
    const source = read(dir, file);
    assert.match(source, new RegExp(`function\\s+${name}\\s*\\(`), `${file} still defines ${name}`);
    assert.match(source, new RegExp(`\\b${calls}(Sync)?\\(`), `${file}'s ${name} must reach ${calls}(Sync)`);
  }
});

test('each converted copy names the one implementation it delegates to', () => {
  for (const { dir, file, names = 'platform/fs-replace.js' } of DELEGATING) {
    if (!shouldCheck(dir, file)) continue; // not carried in this destination (see MAY_BE_ABSENT)
    const source = read(dir, file);
    assert.ok(source.includes(names), `${file} must name ${names} (the one implementation)`);
  }
});

test('no converted wrapper still renames directly in its own body', () => {
  for (const { dir, file, name } of DELEGATING) {
    if (!shouldCheck(dir, file)) continue; // not carried in this destination (see MAY_BE_ABSENT)
    const body = functionBody(read(dir, file), name);
    assert.ok(body, `${file} defines ${name}`);
    assert.doesNotMatch(body, /\.rename(Sync)?\(/, `${file}'s ${name} must not rename directly any more`);
  }
});

test('fs-replace.js is the one implementation and calls renameReplace/renameReplaceSync', () => {
  const source = fs.readFileSync(SEAM, 'utf8');
  assert.match(source, /function\s+writeFileAtomic\s*\(/, 'writeFileAtomic is defined');
  assert.match(source, /function\s+writeFileAtomicSync\s*\(/, 'writeFileAtomicSync is defined');
  assert.match(source, /\brenameReplace\(/, 'writeFileAtomic goes through renameReplace');
  assert.match(source, /\brenameReplaceSync\(/, 'writeFileAtomicSync goes through renameReplaceSync');
  assert.match(source, /\bsyncDir\(/, 'writeFileAtomic fsyncs the directory');
  assert.match(source, /\bsyncDirSync\(/, 'writeFileAtomicSync fsyncs the directory');
});

test('an undelegated copy is listed explicitly with a reason', () => {
  for (const entry of UNDELEGATED) {
    assert.ok(fs.existsSync(at(entry.dir, entry.file)), `${entry.file} still exists`);
    assert.match(read(entry.dir, entry.file), new RegExp(`function\\s+${entry.name}\\s*\\(`), `${entry.file} defines ${entry.name}`);
    assert.ok(entry.reason.length > 40, `${entry.file} carries a real reason`);
  }
  assert.ok(UNDELEGATED.length >= 1);
});

test('this census is unit tier and spawns nothing', () => {
  const source = fs.readFileSync(__filename, 'utf8');
  assert.doesNotMatch(source, /require\(['"]node:child_process['"]\)/);
  assert.doesNotMatch(source, /\bspawn(Sync)?\(/);
});
