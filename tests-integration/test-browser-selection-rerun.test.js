'use strict';
// The rerun verdict line carries a pair-health suffix from the render harness's probe.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { pairHealthSuffix } = require('../tools/test-browser-selection-rerun');

const FILE = 'tests/rendering/b.spec.js';
function outcomeDir(t, doc, sub = 'shard-2/some-case') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pair-health-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  if (doc) { fs.mkdirSync(path.join(root, sub), { recursive: true }); fs.writeFileSync(path.join(root, sub, 'pair-health.json'), JSON.stringify(doc)); }
  return root;
}

test('fake Memda dead -> fake-memda-dead@case N', (t) => {
  const root = outcomeDir(t, { fakeMemda: { alive: false, pgidState: 'absent' }, ctm: { alive: true }, caseIndex: 2, title: 'x', file: FILE });
  assert.equal(pairHealthSuffix([root], FILE), ' pair-health: fake-memda-dead@case 2');
});
test('CTM dead -> ctm-dead@case N', (t) => {
  const root = outcomeDir(t, { fakeMemda: { alive: true, pgidState: 'alive' }, ctm: { alive: false }, caseIndex: 5, title: 'x', file: FILE });
  assert.equal(pairHealthSuffix([root], FILE), ' pair-health: ctm-dead@case 5');
});
test('both alive -> ok', (t) => {
  const root = outcomeDir(t, { fakeMemda: { alive: true, pgidState: 'alive' }, ctm: { alive: true }, caseIndex: 1, title: 'x', file: FILE });
  assert.equal(pairHealthSuffix([root], FILE), ' pair-health: ok');
});
test('no file, other spec file, or rerun-dir file -> unchanged line', (t) => {
  assert.equal(pairHealthSuffix([outcomeDir(t, null)], FILE), '');
  const other = outcomeDir(t, { fakeMemda: { alive: false }, ctm: { alive: false }, caseIndex: 1, file: 'tests/rendering/zzz.spec.js' });
  assert.equal(pairHealthSuffix([other], FILE), '');
  const rerun = outcomeDir(t, { fakeMemda: { alive: false }, ctm: { alive: false }, caseIndex: 1, file: FILE }, 'rerun/case');
  assert.equal(pairHealthSuffix([rerun, undefined, '/nonexistent-dir'], FILE), '');
});

test('rerun verdict lines use matching rerun health and explicitly label original health', async (t) => {
  const { rerunFailedFilesOnce } = require('../tools/test-browser-selection-rerun');
  const root = outcomeDir(t, { fakeMemda: { alive: false, pgidState: 'absent' }, ctm: { alive: true }, caseIndex: 2, title: 'x', file: FILE });
  const out = []; const err = [];
  const outcomes = [{ rerunnable: true, outputDir: root, failedByFile: new Map([[FILE, [{ id: 'i1', name: 'chip › shows', status: 'failed', error: 'boom' }]]]), summary: { observedCases: [] } }];
  const classified = { verdict: 'fail', rerunnable: true, failures: [{ file: FILE, id: 'i1', name: 'chip › shows' }], summary: { observedCases: [], coverage: { complete: true } }, coverage: { complete: true, errors: [] } };
  const rerunRoot = outcomeDir(t, { fakeMemda: { alive: true, pgidState: 'alive' }, ctm: { alive: true }, caseIndex: 16, title: 'x', file: FILE }, 'case');
  await rerunFailedFilesOnce({ outcomes, projectRoot: root, runOne: async () => ({ record: { outputDir: rerunRoot }, classified }), write: (s) => out.push(s), writeErr: (s) => err.push(s), env: {} });
  const line = out.join('').split('\n').find((l) => /VERDICT: FAIL \(rerun:/.test(l));
  assert.ok(line, out.join(''));
  assert.match(line, /failed again: chip › shows\) rerun pair-health: ok original pair-health: fake-memda-dead@case 2$/);
});

// The installed-package CONTENT fingerprint utility. These cases exercise the real
// filesystem through throwaway temp roots (never the repo, never an installed tree) with actual
// small package files and a bounded hash callback, so a nested runtime-file change is provably
// visible even when package.json/version/CLI bytes are unchanged.
// ---------------------------------------------------------------------------------------------
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const {
  fingerprintInstalledPlaywright,
  INSTALLED_PLAYWRIGHT_PACKAGES,
  FINGERPRINT_LIMITS,
} = require('../tools/browser-runtime-fingerprint');
const { projectDirs } = require('../tools/lib-repo-layout');

// A caller-side hash callback in the same shape the production caller supplies: bounded 64 KiB
// chunked reads, opened O_NOFOLLOW, with an fd identity recheck. It deliberately does NOT come from
// browser-retry-qualification.js, so this file proves the utility works with an injected callback.
function boundedHashFile(file, { chunkBytes = 64 * 1024 } = {}) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const before = fs.fstatSync(fd);
    const hash = crypto.createHash('sha256');
    const buffer = Buffer.alloc(chunkBytes);
    let position = 0;
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, position);
      if (read <= 0) break;
      hash.update(buffer.subarray(0, read));
      position += read;
    }
    const after = fs.fstatSync(fd);
    if (after.ino !== before.ino || after.dev !== before.dev || after.size !== before.size) throw new Error(`drift: ${file}`);
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

const PKG_FIXTURE = {
  playwright: { 'package.json': { name: 'playwright', version: '1.59.1' }, 'index.js': 'module.exports = "playwright";\n', 'lib/runner.js': 'exports.run = () => 1;\n', 'docs/guide.md': '# guide\n' },
  'playwright-core': { 'package.json': { name: 'playwright-core', version: '1.59.1' }, 'index.js': 'module.exports = "core";\n' },
  '@playwright/test': { 'package.json': { name: '@playwright/test', version: '1.59.1' }, 'cli.js': '#!/usr/bin/env node\nconsole.log("cli");\n' },
};

// Write one fixture tree (node_modules/<name>/...) under a fresh temp root and return { root, resolvePackage }.
function packageFixture(t, packages = PKG_FIXTURE) {
  // realpathSync so the fixture root matches the CANONICAL package root the utility reports (on
  // macOS os.tmpdir() is under /var -> /private/var); injected-callback path comparisons rely on it.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fingerprint-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, files] of Object.entries(packages)) {
    const dir = path.join(root, 'node_modules', name);
    fs.mkdirSync(dir, { recursive: true });
    for (const [rel, content] of Object.entries(files)) {
      const target = path.join(dir, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`);
    }
  }
  return { root, resolvePackage: (name) => path.join(root, 'node_modules', name, 'package.json') };
}

function writeFixtureFile(root, name, rel, content) {
  const target = path.join(root, 'node_modules', name, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`);
}

function fingerprint(fixture, extra = {}) {
  return fingerprintInstalledPlaywright({ projectRoot: fixture.root, hashFile: boundedHashFile, resolvePackage: fixture.resolvePackage, ...extra });
}

test('identical bytes in two checkout roots yield the same portable fingerprint with no checkout metadata', (t) => {
  const a = packageFixture(t);
  const b = packageFixture(t);
  const first = fingerprint(a);
  const second = fingerprint(b);

  assert.equal(first.schema, 1);
  assert.deepEqual(first.packages.map((p) => p.name), ['playwright', 'playwright-core', '@playwright/test']);
  assert.deepEqual(first, second, 'the identity must not depend on the checkout path');
  // No absolute path, no temp/checkout root, no traversal token may leak into the identity.
  const serialized = JSON.stringify(first);
  assert.equal(serialized.includes(a.root), false);
  assert.equal(serialized.includes(b.root), false);
  assert.equal(/[A-Za-z]:\\|\/Users\/|\/private\/|\/tmp\//.test(serialized), false);
  for (const pkg of first.packages) {
    for (const file of pkg.files) {
      assert.equal(file.path.startsWith('/'), false, file.path);
      assert.equal(file.path.includes('\\'), false, file.path);
      assert.equal(file.path.split('/').includes('..'), false, file.path);
      assert.match(file.sha256, /^[a-f0-9]{64}$/);
    }
    // Broad contents: docs/data and the manifest itself are included, not just package.json.
    if (pkg.name === 'playwright') {
      assert.ok(pkg.files.some((f) => f.path === 'docs/guide.md'));
      assert.ok(pkg.files.some((f) => f.path === 'package.json'));
      assert.ok(pkg.files.some((f) => f.path === 'lib/runner.js'));
      assert.deepEqual(pkg.files.map((f) => f.path), pkg.files.map((f) => f.path).slice().sort());
    }
  }
});

test('mutating a nested runtime file with package.json/CLI bytes unchanged changes the fingerprint', (t) => {
  const fixture = packageFixture(t);
  const before = fingerprint(fixture);
  const manifestBefore = fs.readFileSync(path.join(fixture.root, 'node_modules/playwright/package.json'), 'utf8');
  const cliBefore = fs.readFileSync(path.join(fixture.root, 'node_modules/@playwright/test/cli.js'), 'utf8');

  writeFixtureFile(fixture.root, 'playwright', 'lib/runner.js', 'exports.run = () => 2; // version-only metadata is blind to this\n');

  const after = fingerprint(fixture);
  assert.equal(fs.readFileSync(path.join(fixture.root, 'node_modules/playwright/package.json'), 'utf8'), manifestBefore);
  assert.equal(fs.readFileSync(path.join(fixture.root, 'node_modules/@playwright/test/cli.js'), 'utf8'), cliBefore);
  assert.notDeepEqual(after, before);
  const runnerBefore = before.packages.find((p) => p.name === 'playwright').files.find((f) => f.path === 'lib/runner.js').sha256;
  const runnerAfter = after.packages.find((p) => p.name === 'playwright').files.find((f) => f.path === 'lib/runner.js').sha256;
  assert.notEqual(runnerBefore, runnerAfter);
  assert.equal(after.packages.find((p) => p.name === 'playwright').files.find((f) => f.path === 'package.json').sha256,
    before.packages.find((p) => p.name === 'playwright').files.find((f) => f.path === 'package.json').sha256);
});

test('the packages are resolved in the exact fixed order, not in resolver order', (t) => {
  const fixture = packageFixture(t);
  const calls = [];
  const result = fingerprintInstalledPlaywright({
    projectRoot: fixture.root,
    hashFile: boundedHashFile,
    resolvePackage: (name) => { calls.push(name); return fixture.resolvePackage(name); },
  });
  assert.deepEqual(calls, [...INSTALLED_PLAYWRIGHT_PACKAGES]);
  assert.deepEqual(result.packages.map((p) => p.name), [...INSTALLED_PLAYWRIGHT_PACKAGES]);
});

test('missing, unreadable, malformed or misnamed package roots refuse instead of returning a partial identity', (t) => {
  const fixture = packageFixture(t);
  const base = { projectRoot: fixture.root, hashFile: boundedHashFile };
  const expectThrow = (resolvePackage, pattern) => assert.throws(() => fingerprintInstalledPlaywright({ ...base, resolvePackage }), pattern);

  expectThrow(() => { throw Object.assign(new Error('cannot find module'), { code: 'MODULE_NOT_FOUND' }); }, /could not be resolved/);
  expectThrow(() => null, /must return an absolute package\.json path/);
  expectThrow(() => 'relative/package.json', /non-absolute/);
  expectThrow(() => path.join(fixture.root, 'node_modules/playwright/index.js'), /did not return a package\.json path/);
  expectThrow(() => path.join(fixture.root, 'node_modules/absent/package.json'), /missing or unreadable/);

  // A manifest that is not valid JSON, or that declares a different package name, is a malformed root.
  writeFixtureFile(fixture.root, 'playwright', 'package.json', '{not json');
  expectThrow((name) => fixture.resolvePackage(name), /malformed JSON/);
  writeFixtureFile(fixture.root, 'playwright', 'package.json', { name: 'not-playwright', version: '1.59.1' });
  expectThrow((name) => fixture.resolvePackage(name), /declares name/);
  writeFixtureFile(fixture.root, 'playwright', 'package.json', ['not', 'an', 'object']);
  expectThrow((name) => fixture.resolvePackage(name), /not a JSON object/);

  // A package directory whose only regular file is its manifest still contributes that manifest as
  // CONTENT (no zero-file/empty success), and an otherwise-empty subdirectory is simply traversal,
  // never an error.
  const sparse = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sparse-')));
  t.after(() => fs.rmSync(sparse, { recursive: true, force: true }));
  fs.mkdirSync(path.join(sparse, 'node_modules/@playwright/test/only-dir'), { recursive: true });
  writeFixtureFile(sparse, 'playwright', 'index.js', 'x\n');
  writeFixtureFile(sparse, 'playwright-core', 'index.js', 'y\n');
  for (const name of ['playwright', 'playwright-core', '@playwright/test']) {
    fs.writeFileSync(path.join(sparse, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: '1.59.1' }));
  }
  const sparseResult = fingerprintInstalledPlaywright({
    projectRoot: sparse,
    hashFile: boundedHashFile,
    resolvePackage: (name) => path.join(sparse, 'node_modules', name, 'package.json'),
  });
  const sparseTest = sparseResult.packages.find((p) => p.name === '@playwright/test');
  assert.deepEqual(sparseTest.files.map((f) => f.path), ['package.json']);
  assert.match(sparseTest.files[0].sha256, /^[a-f0-9]{64}$/);
});

test('an invalid or drifting hash callback digest refuses', (t) => {
  const fixture = packageFixture(t);
  const base = { projectRoot: fixture.root, resolvePackage: fixture.resolvePackage };
  const expectThrow = (hashFile, pattern) => assert.throws(() => fingerprintInstalledPlaywright({ ...base, hashFile }), pattern);

  expectThrow(undefined, /hashFile callback is required/);
  expectThrow('not-a-function', /hashFile callback is required/);
  expectThrow(() => null, /not 64 lowercase hex/);
  expectThrow(() => 'A'.repeat(64), /not 64 lowercase hex/);
  expectThrow(() => 'a'.repeat(63), /not 64 lowercase hex/);
  expectThrow(() => 'z'.repeat(64), /not 64 lowercase hex/);
  expectThrow(() => { throw new Error('read failed mid-file'); }, /could not be hashed/);

  // an absent file the callback is asked for is a refusal, not an empty digest
  expectThrow((file) => { if (file.endsWith('guide.md')) throw Object.assign(new Error('gone'), { code: 'ENOENT' }); return boundedHashFile(file); }, /could not be hashed/);
});

test('nested symlink entries inside the canonical package root are refused', (t) => {
  const fixture = packageFixture(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'secret.js'), 'module.exports = "outside";\n');

  // A file symlink, a directory symlink and a symlink that escapes the canonical package root.
  // Each link is removed with unlinkSync, which removes the LINK itself and never its target --
  // rmSync on a directory symlink recurses into the target and trips ERR_FS_EISDIR.
  const fileLink = path.join(fixture.root, 'node_modules/playwright/escape.js');
  fs.symlinkSync(path.join(outside, 'secret.js'), fileLink);
  assert.throws(() => fingerprint(fixture), /symlink entry: escape\.js/);
  fs.unlinkSync(fileLink);

  const dirLink = path.join(fixture.root, 'node_modules/playwright/lib/linked');
  fs.symlinkSync(outside, dirLink);
  assert.throws(() => fingerprint(fixture), /symlink entry: lib\/linked/);
  fs.unlinkSync(dirLink);
  // unlinkSync removed only the link; the escape target it pointed at is untouched.
  assert.equal(fs.existsSync(path.join(outside, 'secret.js')), true);

  const escapeLink = path.join(fixture.root, 'node_modules/playwright/docs/alias');
  fs.symlinkSync(path.join(fixture.root, 'node_modules/playwright/lib'), escapeLink);
  assert.throws(() => fingerprint(fixture), /symlink entry: docs\/alias/);
  fs.unlinkSync(escapeLink);
});

test('an unsupported special entry (FIFO) is refused', (t) => {
  const fixture = packageFixture(t);
  const fifo = path.join(fixture.root, 'node_modules/playwright/pipe');
  const made = spawnSync('mkfifo', [fifo], { encoding: 'utf8' });
  if (made.error) {
    // ONLY a genuinely absent mkfifo binary is an explicit skip. Any other spawn error
    // (EACCES/EPERM/...) is a real failure, never a silent pass.
    assert.equal(made.error.code, 'ENOENT', `mkfifo could not be spawned: ${made.error.message}`);
    t.skip('mkfifo binary unavailable on this host (ENOENT) -- FIFO refusal is unmeasured here');
    return;
  }
  assert.equal(made.status, 0, `mkfifo exited ${made.status}: ${made.stderr}`);
  assert.throws(() => fingerprint(fixture), /unsupported entry type: pipe/);
});

test('an installation root symlink is canonicalized and accepted; a non-directory root refuses', (t) => {
  const real = fs.mkdtempSync(path.join(os.tmpdir(), 'real-'));
  t.after(() => fs.rmSync(real, { recursive: true, force: true }));
  for (const [name, files] of Object.entries(PKG_FIXTURE)) {
    for (const [rel, content] of Object.entries(files)) writeFixtureFile(real, name, rel, content);
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'linkroot-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  // The package DIRECTORY itself is reached through a symlink (npm/pnpm-style link). Scoped names
  // need their parent (node_modules/@playwright) created first.
  for (const name of Object.keys(PKG_FIXTURE)) {
    const link = path.join(root, 'node_modules', name);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(path.join(real, 'node_modules', name), link);
  }

  const viaLink = fingerprintInstalledPlaywright({
    projectRoot: root,
    hashFile: boundedHashFile,
    resolvePackage: (name) => path.join(root, 'node_modules', name, 'package.json'),
  });
  const viaReal = fingerprintInstalledPlaywright({
    projectRoot: real,
    hashFile: boundedHashFile,
    resolvePackage: (name) => path.join(real, 'node_modules', name, 'package.json'),
  });
  assert.deepEqual(viaLink, viaReal);
});

test('hashing a later package cannot invalidate an already-hashed package', (t) => {
  const fixture = packageFixture(t);
  const early = path.join(fixture.root, 'node_modules/playwright/lib/runner.js');
  const later = path.join(fixture.root, 'node_modules/@playwright/test/package.json');
  let earlySeen = false;
  let replaced = false;
  assert.throws(() => fingerprint(fixture, { hashFile(file) {
    const digest = boundedHashFile(file);
    if (file === early) earlySeen = true;
    if (file === later) {
      assert.equal(earlySeen, true);
      fs.writeFileSync(early, 'changed runtime from a later package\n');
      replaced = true;
    }
    return digest;
  } }), /changed during traversal/);
  assert.equal(replaced, true, 'the controlled rewrite must actually occur');
});

test('deterministic callbacks that change the tree during traversal are refused', (t) => {
  // Insertion: a NEW entry added to a package directory is refused, deterministically, because the
  // hashFile callback injects it into @playwright/test's own directory on that package's first file.
  const inserted = packageFixture(t);
  let insertedOnce = false;
  const testDirPrefix = `${path.sep}@playwright/test${path.sep}`;
  assert.throws(() => fingerprintInstalledPlaywright({
    projectRoot: inserted.root,
    resolvePackage: inserted.resolvePackage,
    hashFile: (file) => {
      if (!insertedOnce && file.includes(testDirPrefix)) {
        insertedOnce = true;
        writeFixtureFile(inserted.root, '@playwright/test', 'injected.js', 'injected\n');
      }
      return boundedHashFile(file);
    },
  }), /entries changed during traversal|changed during traversal/);
  assert.equal(insertedOnce, true, 'the injection must have fired');

  // Replacement: a directory swapped for a different directory (new inode) while it is being walked
  // is refused. The callback fires on that directory's own file, so it is deterministic.
  const replaced = packageFixture(t);
  writeFixtureFile(replaced.root, 'playwright', 'docs/replacement/data.txt', 'original\n');
  const replacementDir = path.join(replaced.root, 'node_modules/playwright/docs/replacement');
  const holdDir = path.join(replaced.root, 'hold/replacement-keep');
  fs.mkdirSync(holdDir, { recursive: true });
  fs.writeFileSync(path.join(holdDir, 'data.txt'), 'replacement\n');
  let replacedOnce = false;
  assert.throws(() => fingerprintInstalledPlaywright({
    projectRoot: replaced.root,
    resolvePackage: replaced.resolvePackage,
    hashFile: (file) => {
      const digest = boundedHashFile(file);
      if (!replacedOnce && file === path.join(replacementDir, 'data.txt')) {
        replacedOnce = true;
        fs.renameSync(replacementDir, `${replacementDir}-old`);
        fs.renameSync(holdDir, replacementDir);
      }
      return digest;
    },
  }), /changed during traversal|entries changed during traversal/);
  assert.equal(replacedOnce, true, 'the replacement must have fired');
  assert.equal(fs.existsSync(holdDir), false, 'the held directory was moved into place');

  // Late FILE replacement: while hashing a later sibling, an ALREADY-HASHED member is rewritten in
  // place (same directory, same name -- only its bytes/length/timestamps change). A per-subtree check
  // at the moment that file was walked cannot see this; the final pass over the recorded file
  // identities must refuse it. Sorted depth-first order guarantees aaa.txt is hashed before zzz.js.
  const lateFile = packageFixture(t);
  writeFixtureFile(lateFile.root, 'playwright', 'docs/aaa.txt', 'senior-content\n');
  writeFixtureFile(lateFile.root, 'playwright', 'docs/zzz.js', 'junior-content\n');
  const earlyFile = path.join(lateFile.root, 'node_modules/playwright/docs/aaa.txt');
  const laterFile = path.join(lateFile.root, 'node_modules/playwright/docs/zzz.js');
  const hashed = new Set();
  let fileReplacedOnce = false;
  assert.throws(() => fingerprintInstalledPlaywright({
    projectRoot: lateFile.root,
    resolvePackage: lateFile.resolvePackage,
    hashFile: (file) => {
      const digest = boundedHashFile(file);
      hashed.add(file);
      if (!fileReplacedOnce && file === laterFile) {
        fileReplacedOnce = true;
        assert.equal(hashed.has(earlyFile), true, 'docs/aaa.txt must already be hashed');
        fs.writeFileSync(earlyFile, 'replaced-with-longer-content\n');
      }
      return digest;
    },
  }), /file changed during traversal: docs\/aaa\.txt/);
  assert.equal(fileReplacedOnce, true, 'the late file replacement must have fired');

  // Late DIRECTORY replacement, distinct permutation: the swap is triggered by a LATER-sorted
  // sibling's callback (playwright/package.json, which sorts after docs/, index.js and lib/), so the
  // whole docs/replacement subtree was ALREADY WALKED AND HASHED when the swap fires. A per-subtree
  // check at the end of that subtree's own traversal cannot see a callback that runs later; the
  // package-wide final pass must. Setup uses the correct FOUR-arg writeFixtureFile, so the callback
  // target really exists as the regular file docs/replacement/data.txt.
  const lateDir = packageFixture(t);
  writeFixtureFile(lateDir.root, 'playwright', 'docs/replacement/data.txt', 'original\n');
  const lateReplacementDir = path.join(lateDir.root, 'node_modules/playwright/docs/replacement');
  const lateHoldDir = path.join(lateDir.root, 'hold/late-replacement');
  fs.mkdirSync(lateHoldDir, { recursive: true });
  fs.writeFileSync(path.join(lateHoldDir, 'data.txt'), 'replacement\n');
  const playwrightManifest = path.join(lateDir.root, 'node_modules/playwright/package.json');
  const replacementMember = path.join(lateReplacementDir, 'data.txt');
  const originalMemberDigest = crypto.createHash('sha256').update('original\n').digest('hex');
  const lateHashed = new Map();
  let lateDirSwappedOnce = false;
  assert.throws(() => fingerprintInstalledPlaywright({
    projectRoot: lateDir.root,
    resolvePackage: lateDir.resolvePackage,
    hashFile: (file) => {
      const digest = boundedHashFile(file);
      lateHashed.set(file, digest);
      if (!lateDirSwappedOnce && file === playwrightManifest) {
        lateDirSwappedOnce = true;
        // Signal: the already-walked member was hashed with its ORIGINAL bytes before the swap, so the
        // refusal cannot be attributed to the replacement bytes reaching the digest.
        assert.equal(lateHashed.get(replacementMember), originalMemberDigest, 'docs/replacement/data.txt hashed with original bytes before the late swap');
        fs.renameSync(lateReplacementDir, path.join(lateDir.root, 'hold/original-replacement'));
        fs.renameSync(lateHoldDir, lateReplacementDir);
      }
      return digest;
    },
  }), /directory changed during traversal|directory entries changed during traversal/);
  assert.equal(lateDirSwappedOnce, true, 'the late directory swap must have fired');
  assert.equal(fs.existsSync(path.join(lateDir.root, 'hold/original-replacement/data.txt')), true, 'the original directory was moved aside, not deleted');
});

test('file, directory and depth working-set limits refuse through real fixtures', (t) => {
  const fixture = packageFixture(t);
  writeFixtureFile(fixture.root, 'playwright', 'a.txt', 'a\n');
  writeFixtureFile(fixture.root, 'playwright', 'b.txt', 'b\n');
  writeFixtureFile(fixture.root, 'playwright', 'c.txt', 'c\n');
  writeFixtureFile(fixture.root, 'playwright', 'lib/deep/nested.txt', 'nested\n');

  assert.throws(() => fingerprint(fixture, { limits: { maxFiles: 2 } }), /exceeds the file limit \(2\)/);
  assert.throws(() => fingerprint(fixture, { limits: { maxDirs: 1 } }), /exceeds the directory limit \(1\)/);
  assert.throws(() => fingerprint(fixture, { limits: { maxDepth: 1 } }), /exceeds the depth limit \(1\)/);

  // A limits object may only shrink the fixed contract, never widen or invent a bound.
  assert.throws(() => fingerprint(fixture, { limits: { maxFiles: FINGERPRINT_LIMITS.maxFiles + 1 } }), /may only shrink/);
  assert.throws(() => fingerprint(fixture, { limits: { maxFiles: 0 } }), /positive integer/);
  assert.throws(() => fingerprint(fixture, { limits: { nope: 1 } }), /unknown limit/);
  assert.throws(() => fingerprint(fixture, { limits: [] }), /limits must be an object/);

  // The contract values themselves are the documented fixed bounds.
  assert.deepEqual({ ...FINGERPRINT_LIMITS }, { maxFiles: 20000, maxDirs: 20000, maxDepth: 64 });
  assert.deepEqual([...INSTALLED_PLAYWRIGHT_PACKAGES], ['playwright', 'playwright-core', '@playwright/test']);
});

// The render rerun's persisted/current reach check (semantic input ownership) must
// accept a phase-aware plan and must compare the FULL obligation identity, not merely the phase
// names. The ledger store is seeded through the real lib builders (no invented row format) and is
// always redirected into the fixture, never the machine-level store.
const { rerunFailedFilesOnce } = require('../tools/test-browser-selection-rerun');
const flakyLedgerLib = require('../tools/flaky-ledger-lib');
// The CTM project's directory in THIS tree, off the layout table -- never spelled here, so a
// legacy checkout's own name comes from the one legacy source: the plan, its obligations and the
// ledger store are all keyed by it.
const REPO_ROOT = path.resolve(__dirname, '..');
const CTM_DIR = projectDirs(REPO_ROOT).ctm;

const RERUN_FILE = 'tests/rendering/b.spec.js';
const RERUN_CASE = 'chip shows';
const RERUN_OBLIGATION = { file: `${CTM_DIR}/lint/file-size-freeze.json`, contractId: 'ctm-file-size-freeze-ledger', phase: 'ctm-lint', kind: 'lint' };

function browserPlan({ version = 2, phaseObligations } = {}) {
  const plan = {
    version,
    snapshot: { base: 'a'.repeat(40), target: 'HEAD', mode: 'worktree', includes: ['committed', 'staged', 'unstaged', 'untracked'] },
    changes: [],
    dispositions: [{ file: `${CTM_DIR}/${RERUN_FILE}`, project: 'browser', disposition: 'run', reasons: [] }],
    uncertainty: [],
  };
  if (phaseObligations) plan.phaseObligations = phaseObligations;
  return plan;
}

async function runRerunWithPlan(t, { declared, current }) {
  const baseDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'browser-plan-reach-')));
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
  const projectRoot = path.join(baseDir, CTM_DIR);
  fs.mkdirSync(projectRoot, { recursive: true });
  const storePath = path.join(projectRoot, 'flake-events.jsonl');
  flakyLedgerLib.appendFlakeEvents(flakyLedgerLib.buildLedgerRecords(
    [{ file: RERUN_FILE, test: RERUN_CASE, at: new Date().toISOString(), attempt: 1, concurrency: 1, tier: 'render', disposition: 'run', failureText: 'boom' }],
    { project: 'ctm', runId: 'prior-run-1', worktree: projectRoot },
  ), { storePath });
  assert.equal(flakyLedgerLib.checkRecurrence(storePath, `${RERUN_FILE}::${RERUN_CASE}`, { project: 'ctm' }).count, 1, 'fixture seeds exactly one prior flake event');

  const planPath = path.join(baseDir, 'persisted-plan.json');
  fs.writeFileSync(planPath, JSON.stringify(declared));
  const out = [];
  const result = await rerunFailedFilesOnce({
    outcomes: [{ rerunnable: true, failedByFile: new Map([[RERUN_FILE, [{ id: 'i1', name: RERUN_CASE, status: 'failed', error: 'boom' }]]]), summary: { observedCases: [] } }],
    runOne: async () => ({
      record: { outputDir: projectRoot },
      classified: {
        verdict: 'pass', rerunnable: true, failures: [],
        summary: { observedCases: [{ file: RERUN_FILE, id: 'i1', name: RERUN_CASE, status: 'passed' }], coverage: { complete: true, errors: [] } },
        coverage: { complete: true, errors: [] },
      },
    }),
    projectRoot,
    planPath,
    // This tree's rerun tool derives the repository root as dirname(dirname(projectRoot)) -- its CTM
    // project directory is `packages/ctm`, two segments below the root -- so the fixture answers with
    // the same root (a one-dirname fixture matches the tools checkout, where the directory is one
    // segment deep, and fails the tool's own equality check here).
    readPlanContext: async () => ({ root: fs.realpathSync(path.dirname(path.dirname(projectRoot))), plan: current }),
    env: { CTM_TEST_FLAKY_LEDGER_PATH: 'flake-events.jsonl' },
    write: (s) => out.push(s),
    writeErr: (s) => out.push(s),
  });
  return { result, out };
}

test('a valid phase-aware plan is accepted by the render rerun reach check', async (t) => {
  const { result } = await runRerunWithPlan(t, {
    declared: browserPlan({ phaseObligations: [RERUN_OBLIGATION] }),
    current: browserPlan({ phaseObligations: [RERUN_OBLIGATION] }),
  });
  assert.equal(result.summary.planValidation.complete, true, result.summary.planValidation.reason);
  assert.equal(result.summary.dispositions[RERUN_FILE], 'run', 'the accepted plan grants the file its reach disposition');
});

test('a changed obligation identity fails the persisted/current comparison', async (t) => {
  const changedFile = await runRerunWithPlan(t, {
    declared: browserPlan({ phaseObligations: [RERUN_OBLIGATION] }),
    current: browserPlan({ phaseObligations: [{ ...RERUN_OBLIGATION, file: `${CTM_DIR}/lint/other-freeze.json` }] }),
  });
  assert.equal(changedFile.result.summary.planValidation.complete, false, 'the same phase name on a different file must not match');
  assert.equal(changedFile.result.summary.dispositions[RERUN_FILE], null, 'a mismatched plan grants no reach disposition');
  assert.equal(changedFile.result.verdicts[RERUN_FILE], 'fail');

  const changedContract = await runRerunWithPlan(t, {
    declared: browserPlan({ phaseObligations: [RERUN_OBLIGATION] }),
    current: browserPlan({ phaseObligations: [{ ...RERUN_OBLIGATION, contractId: 'ctm-other-freeze-ledger' }] }),
  });
  assert.equal(changedContract.result.summary.planValidation.complete, false, 'the same phase name from a different contract must not match');

  // Phase-only drift: the same file and the same contract under a different <name>-lint.
  const changedPhase = await runRerunWithPlan(t, {
    declared: browserPlan({ phaseObligations: [RERUN_OBLIGATION] }),
    current: browserPlan({ phaseObligations: [{ ...RERUN_OBLIGATION, phase: 'memda-lint' }] }),
  });
  assert.equal(changedPhase.result.summary.planValidation.complete, false, 'the same file and contract under a different phase must not match');
  assert.equal(changedPhase.result.summary.dispositions[RERUN_FILE], null, 'a phase-only drift grants no reach disposition');
});

test('a reserved version-1 obligation and a malformed version-2 obligation both fail closed', async (t) => {
  const reserved = await runRerunWithPlan(t, {
    declared: browserPlan({ version: 1, phaseObligations: [RERUN_OBLIGATION] }),
    current: browserPlan({ version: 1, phaseObligations: [RERUN_OBLIGATION] }),
  });
  assert.equal(reserved.result.summary.planValidation.complete, false, 'version 1 must not carry phaseObligations');

  const malformed = await runRerunWithPlan(t, {
    declared: browserPlan({ phaseObligations: [{ ...RERUN_OBLIGATION, kind: 'build' }] }),
    current: browserPlan({ phaseObligations: [{ ...RERUN_OBLIGATION, kind: 'build' }] }),
  });
  assert.equal(malformed.result.summary.planValidation.complete, false, 'a malformed obligation must not pass reach validation');
});
