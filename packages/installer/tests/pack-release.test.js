'use strict';

// The thin installer's archive producer (bin/pack-release.js): it packs, bakes the identity into a
// private staging copy and writes a handoff, and it never publishes. The unit cases inject a fake npm
// runner; one case spawns the real `npm pack --offline --ignore-scripts` on a copy of packages/installer.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { pack, USAGE, PACKAGE_NAME } = require('../bin/pack-release');
const { VENDOR_DIR, findCheckoutRoot } = require('../lib/package-closure');
const { tmpDir } = require('./helpers');

const IDENTITY = { tag: 'v1.2.3', commit: 'a'.repeat(40), tarballSha256: 'b'.repeat(64), repoUrl: 'https://github.com/example/memda' };
// The package name and this package's own bin-directory name come from the module under test (its
// exported name, and its resolved path), so the fixture spells no layout literal of its own -- the
// export renames both the package and the repo-root bin directory (tools/layout-literal-lint.js).
const NAME = PACKAGE_NAME;
const BIN_DIR = path.basename(path.dirname(require.resolve('../bin/pack-release')));
const VERSION = '9.9.9';
const TARBALL = `${NAME}-${VERSION}.tgz`;
const HANDOFF = `${NAME}-${VERSION}.handoff.json`;
const FILES = ['bin/', 'lib/', 'README.md'];

const identityArgv = (out, extra = []) => ['--tag', IDENTITY.tag, '--commit', IDENTITY.commit, '--sha256', IDENTITY.tarballSha256, '--repo', IDENTITY.repoUrl, '--out', out, ...extra];

// A minimal stand-in for the thin installer package: package.json + README.md + bin/ + lib/, with an
// UNBAKED lib/release-identity.json, exactly a source checkout's shape.
function makePackage(t, { name = NAME, files = FILES } = {}) {
  const dir = path.join(tmpDir(t), 'package');
  fs.mkdirSync(path.join(dir, BIN_DIR), { recursive: true });
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify({ name, version: VERSION, files }, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'README.md'), '# thin installer\n');
  fs.writeFileSync(path.join(dir, BIN_DIR, `${NAME}.js`), '#!/usr/bin/env node\n');
  fs.writeFileSync(path.join(dir, 'lib', 'release-identity.json'), `${JSON.stringify({ tag: null, commit: null, tarballSha256: null, repoUrl: null }, null, 2)}\n`);
  return dir;
}

// An injected npm runner that behaves like `npm pack --json`: it writes a deterministic tarball into
// --pack-destination and reports the filename, the entry list and the sha512 integrity of those bytes.
function fakeNpm({ bytes = 'deterministic-archive-bytes', files = ['package.json', 'README.md', 'bin/create-memda.js', 'lib/release-identity.js', 'lib/release-identity.json'], calls } = {}) {
  return (call) => {
    if (calls) calls.push(call);
    const outArg = call.args.indexOf('--pack-destination');
    const out = call.args[outArg + 1];
    const manifest = JSON.parse(fs.readFileSync(path.join(call.cwd, 'package.json'), 'utf8'));
    const filename = `${manifest.name}-${manifest.version}.tgz`;
    const body = Buffer.from(bytes);
    fs.writeFileSync(path.join(out, filename), body);
    const integrity = `sha512-${crypto.createHash('sha512').update(body).digest('base64')}`;
    const stdout = JSON.stringify([{ id: `${manifest.name}@${manifest.version}`, name: manifest.name, version: manifest.version, filename, integrity, entryCount: files.length, files: files.map((p) => ({ path: p })) }]);
    return { status: 0, stdout, stderr: '' };
  };
}

const mode = (file) => fs.statSync(file).mode & 0o777;

test('the happy path writes an immutable tarball and a handoff whose digests recompute', (t) => {
  const pkg = makePackage(t);
  const out = tmpDir(t);
  const sourceIdentity = path.join(pkg, 'lib', 'release-identity.json');
  const sourceBefore = fs.readFileSync(sourceIdentity);

  const lines = [];
  const result = pack({ argv: identityArgv(out, ['--package-dir', pkg]), runNpm: fakeNpm(), log: (line) => lines.push(line) });
  assert.equal(result.code, 0, result.message);

  const tarball = path.join(out, TARBALL);
  const handoffPath = path.join(out, HANDOFF);
  // Both artifacts are immutable once produced.
  assert.equal(mode(tarball), 0o444);
  assert.equal(mode(handoffPath), 0o444);

  const bytes = fs.readFileSync(tarball);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const sha512 = crypto.createHash('sha512').update(bytes).digest('hex');
  const integrity = `sha512-${crypto.createHash('sha512').update(bytes).digest('base64')}`;

  const handoff = JSON.parse(fs.readFileSync(handoffPath, 'utf8'));
  assert.equal(handoff.schema, 'thin-installer-handoff/2');
  assert.deepEqual(handoff.vendored, [], 'a package with no outside-package require vendors nothing');
  assert.deepEqual(handoff.package, { name: NAME, version: VERSION });
  assert.equal(handoff.tarball, tarball);
  assert.equal(handoff.sha256, sha256);
  assert.equal(handoff.sha512, sha512);
  assert.equal(handoff.integrity, integrity);
  assert.equal(handoff.producedBy, 'bin/pack-release.js');
  assert.deepEqual(handoff.entries, ['README.md', 'bin/create-memda.js', 'lib/release-identity.js', 'lib/release-identity.json', 'package.json']);
  assert.equal(handoff.entryCount, 5);
  assert.deepEqual(handoff.identity, IDENTITY);
  assert.equal(result.sha256, sha256);

  // The staging copy is kept as the handoff's packageDir, and it carries the BAKED identity. It is
  // owner-only (mkdtempSync's 0700): the producer never widens it with a separate mode call.
  assert.ok(fs.statSync(handoff.packageDir).isDirectory());
  assert.equal(mode(handoff.packageDir), 0o700);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(handoff.packageDir, 'lib', 'release-identity.json'), 'utf8')), IDENTITY);
  t.after(() => fs.rmSync(handoff.packageDir, { recursive: true, force: true })); // the producer keeps it; the test does not

  // The source package directory is never written.
  assert.deepEqual(fs.readFileSync(sourceIdentity), sourceBefore);

  // stdout names the handoff and its sha256 (the bake helper's own line precedes them).
  assert.deepEqual(lines.slice(-2), [`handoff: ${handoffPath}`, `sha256: ${sha256}`]);
});

test('an invalid identity is refused with an empty --out and no npm run', (t) => {
  const out = tmpDir(t);
  const calls = [];
  const cases = [
    [['--tag', 'v1', '--commit', IDENTITY.commit, '--sha256', IDENTITY.tarballSha256], /--repo must be an https repository URL/],
    [['--tag', 'v1', '--commit', 'not-a-sha', '--sha256', IDENTITY.tarballSha256, '--repo', IDENTITY.repoUrl], /--commit must be the 40-hex/],
    [['--tag', 'v1', '--commit', IDENTITY.commit, '--sha256', 'abc', '--repo', IDENTITY.repoUrl], /--sha256 must be the 64-hex/],
    [['--tag', '../evil', '--commit', IDENTITY.commit, '--sha256', IDENTITY.tarballSha256, '--repo', IDENTITY.repoUrl], /--tag must be a git tag name/],
  ];
  for (const [identityArgs, match] of cases) {
    const result = pack({ argv: [...identityArgs, '--out', out], runNpm: fakeNpm({ calls }) });
    assert.equal(result.code, 1, identityArgs.join(' '));
    assert.match(result.message, match, identityArgs.join(' '));
  }
  assert.deepEqual(calls, [], 'npm is never run for an invalid identity');
  assert.deepEqual(fs.readdirSync(out), [], 'nothing is written to --out');
});

test('an existing tarball refuses the pack and is left untouched', (t) => {
  const pkg = makePackage(t);
  const out = tmpDir(t);
  const sentinel = Buffer.from('an archive that is already here');
  fs.writeFileSync(path.join(out, TARBALL), sentinel);
  const result = pack({ argv: identityArgv(out, ['--package-dir', pkg]), runNpm: fakeNpm() });
  assert.equal(result.code, 1);
  assert.match(result.message, /already exists .*never overwrite/);
  assert.deepEqual(fs.readFileSync(path.join(out, TARBALL)), sentinel);
  assert.deepEqual(fs.readdirSync(out), [TARBALL], 'no handoff is written');
});

test('an existing handoff refuses the pack and writes no tarball', (t) => {
  const pkg = makePackage(t);
  const out = tmpDir(t);
  fs.writeFileSync(path.join(out, HANDOFF), '{}\n');
  const result = pack({ argv: identityArgv(out, ['--package-dir', pkg]), runNpm: fakeNpm() });
  assert.equal(result.code, 1);
  assert.match(result.message, /never overwrite a handoff/);
  assert.deepEqual(fs.readdirSync(out), [HANDOFF]);
});

test('a package that is not the thin installer is refused', (t) => {
  const out = tmpDir(t);
  const wrongName = pack({ argv: identityArgv(out, ['--package-dir', makePackage(t, { name: 'not-the-thin-installer' })]), runNpm: fakeNpm() });
  assert.equal(wrongName.code, 1);
  assert.match(wrongName.message, /thin installer/);

  const wrongFiles = pack({ argv: identityArgv(out, ['--package-dir', makePackage(t, { files: ['bin/', 'lib/'] })]), runNpm: fakeNpm() });
  assert.equal(wrongFiles.code, 1);
  assert.match(wrongFiles.message, /"files" must be exactly/);
  assert.deepEqual(fs.readdirSync(out), []);
});

test('usage problems exit 2', (t) => {
  const out = tmpDir(t);
  const cases = [
    [identityArgv('x').slice(0, -2), /--out is required/],
    [['--bogus'], /unknown option/],
    [['--tag', ''], /needs a value/],
  ];
  for (const [argv, match] of cases) {
    const result = pack({ argv, runNpm: fakeNpm() });
    assert.equal(result.code, 2, argv.join(' '));
    assert.match(result.message, match);
    assert.ok(result.message.includes(USAGE), 'the usage message is repeated');
  }
  assert.equal(pack({ argv: ['--help'], runNpm: fakeNpm() }).code, 0);
  assert.equal(pack({ argv: ['--help'], runNpm: fakeNpm() }).message, USAGE);

  // A --out that is not an existing directory is a refusal, not usage.
  const missing = pack({ argv: identityArgv(path.join(out, 'nope')), runNpm: fakeNpm() });
  assert.equal(missing.code, 1);
  assert.match(missing.message, /--out must be an existing directory/);
});

// Extract a tarball and require EVERY module it ships, the way an installed package does: from an
// unpacked directory with no sibling checkout and no node_modules. Returns { ok, failures }.
function loadEveryPackedModule(t, tarball) {
  const dir = tmpDir(t);
  const extracted = path.join(dir, 'unpacked');
  fs.mkdirSync(extracted, { recursive: true });
  const untar = spawnSync('tar', ['-xzf', tarball, '-C', extracted], { stdio: 'ignore' });
  if (untar.error || untar.status !== 0) return { ok: false, failures: [], message: 'tar could not extract the tarball' };
  const pkgRoot = path.join(extracted, 'package');
  const report = path.join(dir, 'report.json');
  const script = [
    "const fs = require('node:fs'); const path = require('node:path');",
    'const root = process.argv[1]; const out = process.argv[2]; const failures = [];',
    'const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name);',
    "  if (e.isDirectory()) walk(p); else if (p.endsWith('.js') || p.endsWith('.cjs')) { try { require(p); } catch (err) { failures.push([path.relative(root, p), err.code || '', String(err.message).split('\\n')[0]]); } } } };",
    'walk(root); fs.writeFileSync(out, JSON.stringify(failures));',
  ].join('\n');
  // A module that runs its CLI on require (bin/run-tools.js) may set a non-zero exit code, so only
  // the report file decides.
  spawnSync(process.execPath, ['-e', script, pkgRoot, report], { stdio: ['ignore', 'ignore', 'inherit'] });
  try {
    return { ok: true, pkgRoot, failures: JSON.parse(fs.readFileSync(report, 'utf8')) };
  } catch (error) {
    return { ok: false, pkgRoot, failures: [], message: `the module walk wrote no report (${error.message})` };
  }
}

test('the real npm pack vendors the runtime closure and every packed module loads without a checkout', (t) => {
  const probe = spawnSync('npm', ['--version'], { stdio: 'ignore' });
  if (probe.error || probe.status !== 0) {
    t.skip('npm is not on PATH');
    return;
  }
  // The real package, packed in place: pack-release never writes its source, and the closure resolves
  // against this checkout. It needs a git checkout to prove the vendored inputs are tracked.
  const installerDir = path.resolve(__dirname, '..');
  const checkoutRoot = findCheckoutRoot(installerDir, fs);
  if (!checkoutRoot || spawnSync('git', ['-C', checkoutRoot, 'rev-parse', '--git-dir'], { stdio: 'ignore' }).status !== 0) {
    t.skip('the installer is not inside a git checkout');
    return;
  }
  const sourceIdentity = path.join(installerDir, 'lib', 'release-identity.json');
  const sourceBefore = fs.readFileSync(sourceIdentity);
  const out = tmpDir(t);

  const result = pack({ argv: identityArgv(out, ['--package-dir', installerDir]) });
  assert.equal(result.code, 0, result.message);

  const manifest = JSON.parse(fs.readFileSync(path.join(installerDir, 'package.json'), 'utf8'));
  const tarball = path.join(out, `${manifest.name}-${manifest.version}.tgz`);
  const handoffPath = path.join(out, `${manifest.name}-${manifest.version}.handoff.json`);
  assert.equal(mode(tarball), 0o444);
  assert.equal(mode(handoffPath), 0o444);

  const bytes = fs.readFileSync(tarball);
  assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), result.handoff.sha256);
  assert.equal(`sha512-${crypto.createHash('sha512').update(bytes).digest('base64')}`, result.handoff.integrity);
  assert.deepEqual(result.handoff.identity, IDENTITY);
  assert.ok(result.handoff.entries.includes('bin/pack-release.js'));
  assert.deepEqual(manifest.files, FILES, 'the SOURCE manifest keeps its files list');

  // The handoff records every vendored file, sorted, with the digest of its PACKED bytes and its
  // checkout source path (a vendored file may itself be rewritten, so the digest is the staged one).
  assert.ok(result.handoff.vendored.length > 0, "the installer's outside-package requires are vendored");
  const paths = result.handoff.vendored.map((item) => item.path);
  assert.deepEqual(paths, [...paths].sort());
  for (const item of result.handoff.vendored) {
    assert.ok(item.path.startsWith(`${VENDOR_DIR}/`), item.path);
    const staged = path.join(result.handoff.packageDir, ...item.path.split('/'));
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(staged)).digest('hex'), item.sha256);
    assert.ok(result.handoff.entries.includes(item.path), `${item.path} is packed`);
    const rel = path.relative(checkoutRoot, item.source);
    assert.ok(rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel), `${item.source} is inside the checkout`);
  }
  assert.deepEqual(fs.readFileSync(sourceIdentity), sourceBefore, 'the source copy is untouched');

  // The point of the whole exercise: every module in the packed tarball loads with no checkout, and
  // the tarball's own manifest packs the vendor tree.
  const loaded = loadEveryPackedModule(t, tarball);
  assert.equal(loaded.ok, true, loaded.message);
  assert.deepEqual(loaded.failures, [], 'no module fails to load from the installed tarball');
  const packedManifest = JSON.parse(fs.readFileSync(path.join(loaded.pkgRoot, 'package.json'), 'utf8'));
  assert.deepEqual(packedManifest.files, [...FILES, `${VENDOR_DIR}/`], 'only the STAGED manifest gains vendor/');
  t.after(() => fs.rmSync(result.handoff.packageDir, { recursive: true, force: true }));
});

test('a package whose closure cannot be resolved is refused, naming file:line and reason', (t) => {
  const pkg = makePackage(t);
  fs.writeFileSync(path.join(pkg, 'lib', 'broken.js'), "module.exports = require('../../not-there/x.js');\n");
  const out = tmpDir(t);
  const calls = [];
  const result = pack({ argv: identityArgv(out, ['--package-dir', pkg]), runNpm: fakeNpm({ calls }) });
  assert.equal(result.code, 1);
  assert.match(result.message, /does not carry its own runtime closure/);
  assert.match(result.message, /lib\/broken\.js:1 require\("\.\.\/\.\.\/not-there\/x\.js"\)/);
  assert.deepEqual(calls, [], 'npm is never run for a refused closure');
  assert.deepEqual(fs.readdirSync(out), [], 'a refusal writes nothing to --out');
});

// The fake runner above stands in for npm's JSON contract; this pins the shape the real one reports so
// the parse path cannot silently drift (the entry fields the producer reads).
test('npm pack --json reports the fields the producer reads', (t) => {
  const probe = spawnSync('npm', ['--version'], { stdio: 'ignore' });
  if (probe.error || probe.status !== 0) {
    t.skip('npm is not on PATH');
    return;
  }
  const pkg = path.join(tmpDir(t), 'min-pkg');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), `${JSON.stringify({ name: NAME, version: VERSION }, null, 2)}\n`);
  fs.writeFileSync(path.join(pkg, 'README.md'), '# min\n');
  const out = tmpDir(t);
  const run = spawnSync('npm', ['pack', '--offline', '--ignore-scripts', '--json', '--pack-destination', out], { cwd: pkg, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, npm_config_offline: 'true' } });
  assert.equal(run.status, 0);
  const [entry] = JSON.parse(run.stdout.toString());
  assert.equal(entry.filename, TARBALL);
  assert.match(entry.integrity, /^sha512-[A-Za-z0-9+/]+=*$/);
  assert.equal(entry.entryCount, entry.files.length);
  assert.ok(entry.files.every((file) => typeof file.path === 'string'));
});
