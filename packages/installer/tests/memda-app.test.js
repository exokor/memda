'use strict';

// Memda.app shell — the build/sign/config module and the launcher source (packages/installer/lib/memda-app.js).
// Every dependency (execFile/fs/platform/home) is injected, so nothing here touches a real
// ~/Applications, a real keychain or a real code-signing identity.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const M = require('../lib/memda-app.js');

const MACOS_DIR = path.join(__dirname, '..', 'lib', 'macos');

// lib/memda-app.js is macOS-only: every entry point throws InstallError('memda_app_darwin_only')
// on any other platform. `platform` is an injected dependency like execFile/fs/home, so the darwin
// behaviour is exercised here with it pinned to 'darwin' (the suite therefore runs on Linux too,
// where the module's real on-host platform is not darwin).
const DARWIN = { platform: 'darwin' };

function tmpDir(t, prefix = 'memda-app-unit-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A copy of the real lib/macos/ sources the tests may edit without touching the checkout.
function copySources(t) {
  const dir = tmpDir(t, 'memda-app-src-');
  for (const name of M.SOURCE_FILES) fs.copyFileSync(path.join(MACOS_DIR, name), path.join(dir, name));
  return dir;
}

test('defaultBundlePath / defaultLaunchConfigPath', () => {
  const home = '/Users/someone';
  assert.equal(M.defaultBundlePath(home, DARWIN), path.join(home, 'Applications', 'Memda.app'));
  assert.equal(M.defaultLaunchConfigPath(home, DARWIN), path.join(home, 'Library', 'Application Support', 'Memda', 'launch.json'));
});

test('non-darwin throws InstallError(memda_app_darwin_only)', async () => {
  assert.throws(() => M.defaultBundlePath('/h', { platform: 'linux' }), /memda_app_darwin_only/);
  assert.throws(() => M.defaultLaunchConfigPath('/h', { platform: 'win32' }), /memda_app_darwin_only/);
  assert.throws(() => M.computeSourceHash({ platform: 'linux', version: '1' }), /memda_app_darwin_only/);
  assert.throws(() => M.writeLaunchConfig({ platform: 'linux', path: '/x', node: '/n', entry: '/e', cwd: '/c' }), /memda_app_darwin_only/);
  await assert.rejects(M.chooseSigningTier({ platform: 'linux' }), /memda_app_darwin_only/);
  await assert.rejects(M.buildMemdaApp({ platform: 'linux', bundlePath: '/x', version: '1' }), /memda_app_darwin_only/);
  await assert.rejects(M.ensureMemdaApp({ platform: 'linux', bundlePath: '/x', version: '1' }), /memda_app_darwin_only/);
  await assert.rejects(M.designatedRequirement({ platform: 'linux', bundlePath: '/x' }), /memda_app_darwin_only/);
});

test('chooseSigningTier: Developer ID (1) > Memda Local Signing (2) > ad-hoc (3)', async () => {
  const security = (stdout) => async (file, args) => {
    assert.equal(file, 'security');
    assert.deepEqual(args, ['find-identity', '-v', '-p', 'codesigning']);
    return { stdout };
  };
  const DEV_ID = 'A1B2C3D4E5F60718293A4B5C6D7E8F9012345ABC';
  const devLine = `  1) ${DEV_ID} "Developer ID Application: Someone (TEAMID)"\n`;
  const localLine = '  1) 0123456789ABCDEF "Memda Local Signing"\n     1 valid identities found\n';

  // A Developer ID Application identity is the strongest: tier 1 with its 40-hex SHA-1 hash, which is
  // what `codesign --sign` takes unambiguously.
  assert.deepEqual(await M.chooseSigningTier({ ...DARWIN, execFile: security(devLine) }), { tier: 1, identity: DEV_ID });
  // Both listed: the Developer ID still wins (this case used to be asserted as ad-hoc).
  assert.deepEqual(await M.chooseSigningTier({ ...DARWIN, execFile: security(`${devLine}${localLine}`) }), { tier: 1, identity: DEV_ID });
  // Only the local identity: tier 2, unchanged.
  assert.deepEqual(await M.chooseSigningTier({ ...DARWIN, execFile: security(localLine) }), { tier: 2, identity: 'Memda Local Signing' });

  const empty = async () => ({ stdout: '     0 valid identities found\n' });
  assert.deepEqual(await M.chooseSigningTier({ ...DARWIN, execFile: empty }), { tier: 3, identity: '-' });

  // A line that merely mentions "Developer ID Application" without a 40-hex hash is not an identity.
  const malformed = async () => ({ stdout: '  1) AAAA "Developer ID Application: Someone (TEAMID)"\n' });
  assert.deepEqual(await M.chooseSigningTier({ ...DARWIN, execFile: malformed }), { tier: 3, identity: '-' });

  // A failing `security` (no tool/keychain) reads as tier 3, never an error.
  const failing = async () => { const e = new Error('boom'); e.stdout = ''; throw e; };
  assert.deepEqual(await M.chooseSigningTier({ ...DARWIN, execFile: failing }), { tier: 3, identity: '-' });
});

test('writeLaunchConfig: atomic 0600 file in a 0700 parent, JSON shape', (t) => {
  const home = tmpDir(t);
  const configPath = M.defaultLaunchConfigPath(home, DARWIN);
  const ret = M.writeLaunchConfig({ ...DARWIN, path: configPath, node: '/opt/node', entry: '/opt/entry.js', cwd: '/opt/work', env: { CTM_PORT: '3456' }, fs });
  assert.equal(ret, configPath);
  assert.equal(fs.statSync(configPath).mode & 0o777, 0o600, 'config file is 0600');
  assert.equal(fs.statSync(path.dirname(configPath)).mode & 0o777, 0o700, 'parent dir is 0700');
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')), {
    node: '/opt/node', entry: '/opt/entry.js', cwd: '/opt/work', env: { CTM_PORT: '3456' },
  });
  // Defaults env to {} rather than omitting it.
  const bare = path.join(home, 'bare', 'launch.json');
  M.writeLaunchConfig({ ...DARWIN, path: bare, node: '/n', entry: '/e', cwd: '/c', fs });
  assert.deepEqual(JSON.parse(fs.readFileSync(bare, 'utf8')).env, {});
});

test('ensureMemdaApp: skips the rebuild when the hash matches and verify passes', async (t) => {
  const home = tmpDir(t);
  const src = copySources(t);
  const bundlePath = M.defaultBundlePath(home, DARWIN);
  const version = '1.2.3';
  fs.mkdirSync(path.join(bundlePath, 'Contents', 'Resources'), { recursive: true });
  fs.writeFileSync(M.sourceHashPath(bundlePath), `${M.computeSourceHash({ ...DARWIN, sourceDir: src, version })}\n`);

  const calls = [];
  const execFile = async (file, args) => { calls.push([file, ...args]); return { stdout: '', stderr: '' }; };
  const result = await M.ensureMemdaApp({ ...DARWIN, bundlePath, home, version, sourceDir: src, execFile, fs });
  assert.deepEqual(result, { bundlePath, rebuilt: false });
  // The identity lookup (yielding no identity -> ad-hoc) then the seal verify; no build ran.
  assert.deepEqual(calls, [
    ['security', 'find-identity', '-v', '-p', 'codesigning'],
    ['codesign', '--verify', '--strict', bundlePath],
  ], 'only the identity lookup and a verify ran');
  // The pre-seeded marker survived untouched.
  assert.ok(fs.existsSync(M.sourceHashPath(bundlePath)));
});

test('ensureMemdaApp: rebuilds when launcher.c bytes change', async (t) => {
  const home = tmpDir(t);
  const src = copySources(t);
  const bundlePath = M.defaultBundlePath(home, DARWIN);
  const version = '1.2.3';
  fs.mkdirSync(path.join(bundlePath, 'Contents', 'Resources'), { recursive: true });
  fs.writeFileSync(M.sourceHashPath(bundlePath), `${M.computeSourceHash({ ...DARWIN, sourceDir: src, version })}\n`);

  const calls = [];
  const execFile = async (file, args) => { calls.push([file, ...args]); return { stdout: '', stderr: '' }; };
  fs.appendFileSync(path.join(src, 'launcher.c'), '\n/* changed after the first build */\n');
  const result = await M.ensureMemdaApp({ ...DARWIN, bundlePath, home, version, sourceDir: src, execFile, fs });
  assert.equal(result.rebuilt, true);
  assert.equal(result.tier, 3);
  assert.equal(result.bundlePath, bundlePath);
  // It really built: cc + swiftc + the two codesign calls + verify ran, in inside-out order.
  const files = calls.map((c) => c[0]);
  assert.ok(files.includes('cc'), 'cc ran');
  assert.ok(files.includes('swiftc'), 'swiftc ran');
  const identifierOf = (c) => c[c.indexOf('--identifier') + 1];
  const helperSign = calls.findIndex((c) => c[0] === 'codesign' && identifierOf(c) === 'com.memda.app.perm');
  const bundleSign = calls.findIndex((c) => c[0] === 'codesign' && identifierOf(c) === 'com.memda.app');
  assert.ok(helperSign !== -1 && bundleSign !== -1 && helperSign < bundleSign, 'helper signed before bundle');
  // The refreshed marker now matches the changed sources.
  assert.equal(fs.readFileSync(M.sourceHashPath(bundlePath), 'utf8').trim(), M.computeSourceHash({ ...DARWIN, sourceDir: src, version }));
});

test('ensureMemdaApp: rebuilds when the bundle is missing', async (t) => {
  const home = tmpDir(t);
  const src = copySources(t);
  const bundlePath = M.defaultBundlePath(home, DARWIN);
  const execFile = async () => ({ stdout: '', stderr: '' });
  const result = await M.ensureMemdaApp({ ...DARWIN, bundlePath, home, version: '1.0.0', sourceDir: src, execFile, fs });
  assert.equal(result.rebuilt, true);
  assert.ok(fs.existsSync(M.sourceHashPath(bundlePath)));
});

test('ensureMemdaApp: rebuilds when codesign --verify fails even though the hash matches', async (t) => {
  const home = tmpDir(t);
  const src = copySources(t);
  const bundlePath = M.defaultBundlePath(home, DARWIN);
  const version = '1.0.0';
  fs.mkdirSync(path.join(bundlePath, 'Contents', 'Resources'), { recursive: true });
  fs.writeFileSync(M.sourceHashPath(bundlePath), `${M.computeSourceHash({ ...DARWIN, sourceDir: src, version })}\n`);
  let verified = false;
  const execFile = async (file, args) => {
    // The first verify (ensureMemdaApp's own) fails; the rebuild's verify (after the seal was
    // recomputed from the matching hash) then succeeds.
    if (file === 'codesign' && args[0] === '--verify' && !verified) { verified = true; throw new Error('bad seal'); }
    return { stdout: '', stderr: '' };
  };
  const result = await M.ensureMemdaApp({ ...DARWIN, bundlePath, home, version, sourceDir: src, execFile, fs });
  assert.equal(result.rebuilt, true);
  assert.ok(verified, 'it attempted the verify before rebuilding');
});

test('computeSourceHash: ad-hoc keeps the pre-identity formula, so an existing ad-hoc bundle is not rebuilt (and its TCC grants survive)', (t) => {
  const src = copySources(t);
  const version = '1.2.3';
  const crypto = require('node:crypto');
  const legacy = crypto.createHash('sha256');
  for (const name of ['launcher.c', 'memda-perm.swift', 'Info.plist', 'memda.entitlements']) legacy.update(fs.readFileSync(path.join(src, name)));
  legacy.update(Buffer.from(version, 'utf8'));
  assert.equal(M.computeSourceHash({ ...DARWIN, sourceDir: src, version }), legacy.digest('hex'));
  assert.equal(M.computeSourceHash({ ...DARWIN, sourceDir: src, version, identity: '-' }), M.computeSourceHash({ ...DARWIN, sourceDir: src, version }));
  assert.notEqual(M.computeSourceHash({ ...DARWIN, sourceDir: src, version, identity: 'Memda Local Signing' }), M.computeSourceHash({ ...DARWIN, sourceDir: src, version }));
});

test('ensureMemdaApp: a change of signing identity rebuilds the bundle', async (t) => {
  const home = tmpDir(t);
  const src = copySources(t);
  const bundlePath = M.defaultBundlePath(home, DARWIN);
  const version = '1.2.3';
  const DEV_ID = 'A1B2C3D4E5F60718293A4B5C6D7E8F9012345ABC';
  // A bundle already sealed for the local self-signed identity (tier 2).
  fs.mkdirSync(path.join(bundlePath, 'Contents', 'Resources'), { recursive: true });
  fs.writeFileSync(M.sourceHashPath(bundlePath), `${M.computeSourceHash({ ...DARWIN, sourceDir: src, version, identity: 'Memda Local Signing' })}\n`);

  const calls = [];
  const execFile = async (file, args) => {
    calls.push([file, ...args]);
    if (file === 'security') return { stdout: `  1) ${DEV_ID} "Developer ID Application: Someone (TEAMID)"\n` };
    return { stdout: '', stderr: '' };
  };

  // Same sources, but a Developer ID is now available. The identity is part of the fingerprint, so the
  // recorded marker no longer matches: it must rebuild and sign with the Developer ID's SHA-1.
  const result = await M.ensureMemdaApp({ ...DARWIN, bundlePath, home, version, sourceDir: src, execFile, fs });
  assert.equal(result.rebuilt, true, 'identity change forces a rebuild');
  assert.equal(result.tier, 1);
  const signs = calls.filter((c) => c[0] === 'codesign' && c.includes('--sign'));
  assert.equal(signs.length, 2, 'helper and bundle were both signed');
  for (const c of signs) assert.equal(c[c.indexOf('--sign') + 1], DEV_ID, 'signed with the Developer ID hash');
  // The refreshed marker fingerprints the new identity, so a repeat run is a no-op.
  assert.equal(fs.readFileSync(M.sourceHashPath(bundlePath), 'utf8').trim(), M.computeSourceHash({ ...DARWIN, sourceDir: src, version, identity: DEV_ID }));
  calls.length = 0;
  const again = await M.ensureMemdaApp({ ...DARWIN, bundlePath, home, version, sourceDir: src, execFile, fs });
  assert.equal(again.rebuilt, false);
});

test('buildMemdaApp: requires bundlePath and version', async () => {
  await assert.rejects(M.buildMemdaApp({ ...DARWIN, version: '1' }), /memda_app_bundle_path_required/);
  await assert.rejects(M.buildMemdaApp({ ...DARWIN, bundlePath: '/x' }), /memda_app_version_required/);
});

test('buildMemdaApp: substitutes __VERSION__ into Info.plist', async (t) => {
  const home = tmpDir(t);
  const src = copySources(t);
  const bundlePath = M.defaultBundlePath(home, DARWIN);
  const execFile = async () => ({ stdout: '', stderr: '' });
  await M.buildMemdaApp({ ...DARWIN, bundlePath, version: '7.7.7', sourceDir: src, execFile, fs });
  const info = fs.readFileSync(path.join(bundlePath, 'Contents', 'Info.plist'), 'utf8');
  assert.match(info, /<string>7\.7\.7<\/string>/);
  assert.ok(!info.includes('__VERSION__'), 'no template placeholder remains');
});

test('designatedRequirement: parses both the ad-hoc and the plain forms', async () => {
  const adhoc = async () => ({ stdout: '# designated => cdhash H"ABCDEF"\n', stderr: 'Executable=/x\n' });
  assert.equal(await M.designatedRequirement({ ...DARWIN, bundlePath: '/x', execFile: adhoc }), 'cdhash H"ABCDEF"');

  const plain = async () => ({ stdout: '', stderr: 'designated => identifier "com.memda.app" and anchor apple generic\n' });
  assert.equal(await M.designatedRequirement({ ...DARWIN, bundlePath: '/x', execFile: plain }), 'identifier "com.memda.app" and anchor apple generic');

  const rejecting = async () => { const e = new Error('nope'); e.stdout = ''; e.stderr = 'Executable=/x\n'; throw e; };
  assert.equal(await M.designatedRequirement({ ...DARWIN, bundlePath: '/x', execFile: rejecting }), null);
});

// ACCEPTANCE: the builder only ever LOOKS identities up. No `security` argument literal may
// be one of the mutating verbs that would create, import or trust an identity/keychain. (Matching the
// quoted literal, not a bare substring, keeps prose like "imports" in a comment from tripping it.)
test('memda-app.js runs no identity/keychain-mutating security verb', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'memda-app.js'), 'utf8');
  for (const verb of ['create-keychain', 'add-trusted-cert', 'unlock-keychain', 'delete-keychain', 'import']) {
    assert.ok(!source.includes(`'${verb}'`) && !source.includes(`"${verb}"`), `memda-app.js must not run security ${verb}`);
  }
  assert.ok(source.includes("'find-identity'"), 'memda-app.js looks identities up (find-identity)');
});

// ACCEPTANCE: launcher.c must not contain any forbidden responsible-process token (string check).
test('launcher.c contains none of the forbidden exec/disclaim tokens', () => {
  const source = fs.readFileSync(path.join(MACOS_DIR, 'launcher.c'), 'utf8');
  for (const token of ['execv', 'execve', 'execvp', 'POSIX_SPAWN_SETEXEC', 'responsibility_spawnattrs_setdisclaim']) {
    assert.ok(!source.includes(token), `launcher.c must not contain ${token}`);
  }
  assert.ok(source.includes('posix_spawn'), 'launcher.c spawns (never execs)');
  assert.ok(source.includes('config:') || source.includes('CONFIG_PREFIX'), 'launcher.c emits the config: reason line');
});

// The launcher sources ship inside the package: they live under lib/, which is on the `files` list.
test('package.json ships the launcher sources through lib/', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.ok(pkg.files.includes('lib/'), 'lib/ ships so lib/memda-app.js can build the bundle');
  for (const name of M.SOURCE_FILES) {
    assert.ok(fs.existsSync(path.join(MACOS_DIR, name)), `the source ${name} is present under lib/macos/`);
  }
});
