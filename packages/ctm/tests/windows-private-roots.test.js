'use strict';

// Owner-only storage, CTM's half:
// the boot call's source order and the two sites
// that used to set NTFS's read-only attribute on a file their own code later replaces or deletes
// `lib/agent-bundle/store.js` and `lib/safe-upload-stage.js`.
//
// Every win32 branch is driven through the seam's own `{ platform: 'win32' }` + an injected `fs`:
// no PowerShell, no icacls and no Windows host is involved.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const store = require('../lib/agent-bundle/store');
const { stageUploadFiles } = require('../lib/safe-upload-stage');
const { computeTreeHash } = require('../lib/agent-bundle/build');

// Resolves a require() specifier found in product source text to the real file it targets, without
// ever calling require()/require.resolve() on a computed argument (a dynamic-require-lint site) --
// the specifier is resolved by hand against the filesystem instead. A relative specifier resolves
// against the file that contains it; a workspace specifier (`<name>/...`) resolves against the
// shared project's own directory, with `<name>` read from its package.json (never spelled 'shared'
// or '@memda/shared' here) so this matches the OSS export's cross-package-require rewrite
// (packages/shared/ -> @<scope>/shared) and the tools tree (no scope) identically. Returns null, never a
// guess, for anything else -- an unresolved specifier always fails the caller's equality check
// against the seam's own realpath.
function resolveSeamSpecifier(fromFile, spec, repoRoot, sharedDir) {
  let base;
  if (spec.startsWith('./') || spec.startsWith('../')) {
    base = path.resolve(path.dirname(fromFile), spec);
  } else {
    const sharedPkgName = JSON.parse(fs.readFileSync(path.join(repoRoot, sharedDir, 'package.json'), 'utf8')).name;
    if (spec === sharedPkgName) base = path.join(repoRoot, sharedDir);
    else if (spec.startsWith(`${sharedPkgName}/`)) base = path.join(repoRoot, sharedDir, spec.slice(sharedPkgName.length + 1));
    else return null;
  }
  for (const candidate of [base, `${base}.js`, path.join(base, 'index.js')]) {
    try { return fs.realpathSync(candidate); } catch { /* try the next suffix */ }
  }
  return null;
}

const PEER = 'hub-laptop-1';

let tmpRoot;

before(() => { tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-windows-private-roots-')); });

// The store's own dirs are 0555 and its staged files 0400 by design, so a plain rm -r cannot unlink
// inside them: restore the owner's write bit on each directory (parent before its children, since
// unlinking a child needs write on the parent) and then remove the tree.
function forceRm(target) {
  if (!fs.existsSync(target)) return;
  try { fs.chmodSync(target, 0o700); } catch { /* expected: best-effort cleanup of a fixture */ }
  for (const dirent of fs.readdirSync(target, { withFileTypes: true })) {
    const child = path.join(target, dirent.name);
    if (dirent.isDirectory()) forceRm(child);
    else { try { fs.rmSync(child, { force: true }); } catch { /* expected: best-effort cleanup of a fixture */ } }
  }
  fs.rmSync(target, { recursive: true, force: true });
}

after(() => { forceRm(tmpRoot); });

function dataDir(name) {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// A chmod spy that still applies the mode (so the resulting on-disk mode can be asserted too).
function chmodSpy() {
  const calls = [];
  return {
    calls,
    fs: { chmodSync: (target, mode) => { calls.push([target, mode]); fs.chmodSync(target, mode); } },
  };
}

const mode = (target) => fs.statSync(target).mode & 0o777;

// --- The boot call is the entry's first statement, before any store or state module loads ----

test('server.js calls verifyBootRoots before its first store/state module load', () => {
  const serverPath = path.join(__dirname, '..', 'server.js');
  const source = fs.readFileSync(serverPath, 'utf8');
  const call = source.search(/verifyBootRoots\s*\(/);
  assert.ok(call > -1, 'the entry calls verifyBootRoots');
  assert.match(source.slice(call, call + 200), /verifyBootRoots\(\{/);
  // The require() immediately before the call must resolve to the secure-fs seam -- never a
  // literal 'packages/shared/platform/secure-fs' spelling: the export's cross-package-require codemod
  // rewrites the REAL require to `@memda/shared/platform/secure-fs`, a spelling a hardcoded
  // regex here can't track (and the export's separate generic path-literal rewriter, seeing the
  // same bare fragment sitting in a plain string rather than a require() call, would instead
  // produce `packages/shared/platform/secure-fs` -- a third, mutually incompatible spelling).
  // Same double-rewrite-collision fix as windows-command-shell.test.js's SEAM_REQUIRE_RE and
  // windows-control-endpoint.test.js's shellRequire / capabilities-seam checks: resolve the
  // actual require() specifier through Node's own resolution instead of hardcoding a spelling.
  const { projectDirs } = require('../../../tools/lib-repo-layout.js');
  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  const sharedDir = projectDirs(repoRoot)['shared-storage'];
  const secureFsSeam = fs.realpathSync(path.join(repoRoot, sharedDir, 'platform', 'secure-fs.js'));
  const preludeMatch = source.slice(Math.max(0, call - 80), call).match(/require\(\s*['"]([^'"]+)['"]\s*\)\.$/);
  assert.ok(preludeMatch, "verifyBootRoots must be called directly off a require(...)'s result");
  assert.equal(resolveSeamSpecifier(serverPath, preludeMatch[1], repoRoot, sharedDir), secureFsSeam, 'the require() immediately before verifyBootRoots must be the secure-fs seam');
  // Only real module loads count: the split-owner prelude's `require.resolve(...)` probes are not loads.
  const loads = [...source.matchAll(/require\s*\(\s*['"]([^'"]+)['"]/g)]
    .map((match) => ({ spec: match[1], index: match.index }));
  const firstState = loads.find(({ spec }) => /(?:^|\/)(?:state|db|brain|store|data-dir)(?:$|[/.-])/.test(spec));
  assert.ok(firstState, 'the entry loads a store or state module at all');
  assert.ok(call < firstState.index, `verifyBootRoots must run before the first store/state load (${firstState.spec})`);
  // The call's own require of the secure-fs seam is the only load before it: nothing else runs
  // first. Resolve each candidate's specifier (never compare it to a hardcoded literal) to decide.
  const before = loads.filter(({ index, spec }) => {
    if (index >= call) return false;
    const resolved = resolveSeamSpecifier(serverPath, spec, repoRoot, sharedDir);
    return resolved !== secureFsSeam; // null (unresolvable) also fails -- never a pass
  });
  assert.deepEqual(before, [], 'nothing at all is required before the boot verification');
});

// --- The blob write's 0444 ---------------------------------------------------------------

test('putBlob does not stamp a read-only mode on win32, and does on posix', async () => {
  const buffer = Buffer.from('blob bytes');
  const hex = crypto.createHash('sha256').update(buffer).digest('hex');

  const win = chmodSpy();
  const winDir = dataDir('put-blob-win');
  assert.deepEqual(await store.putBlob(winDir, hex, buffer, { platform: 'win32', fs: win.fs }), { stored: true });
  assert.deepEqual(win.calls, [], 'NTFS keeps the blob writable: no read-only attribute is set');
  assert.equal(mode(path.join(store.storeRoot(winDir), 'blobs', hex.slice(0, 2), hex)), 0o600);

  const posix = chmodSpy();
  const posixDir = dataDir('put-blob-posix');
  await store.putBlob(posixDir, hex, buffer, { platform: 'linux', fs: posix.fs });
  assert.equal(posix.calls.length, 1);
  assert.equal(posix.calls[0][1], 0o444);
  assert.equal(mode(path.join(store.storeRoot(posixDir), 'blobs', hex.slice(0, 2), hex)), 0o444);
});

// --- The materialized tree's entry files --------------------------------------------------

function comparePaths(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function makeBundle(files) {
  const entries = [];
  const blobs = new Map();
  for (const file of files) {
    const buffer = Buffer.from(file.content);
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    entries.push({ path: file.path, mode: file.mode == null ? 0o444 : file.mode, sha256, size: buffer.length });
    if (!blobs.has(sha256)) blobs.set(sha256, buffer);
  }
  entries.sort((a, b) => comparePaths(a.path, b.path));
  return { manifest: { schema: 1, entries: entries.map((entry) => ({ ...entry })), items: [], heldBack: [] }, treeHash: computeTreeHash(entries), blobs };
}

async function putBundleBlobs(dir, bundle) {
  for (const [sha256, buffer] of bundle.blobs) await store.putBlob(dir, sha256, buffer);
}

test('materializing a tree never stamps an entry 0444 on win32, and does on posix', async () => {
  const bundle = makeBundle([{ path: 'plugins/memda-run/index.js', content: '#!/usr/bin/env node\n' }]);

  const winDir = dataDir('manifest-win');
  await putBundleBlobs(winDir, bundle);
  const win = chmodSpy();
  await store.putManifest(winDir, bundle.treeHash, bundle.manifest, { peerInstanceId: PEER, platform: 'win32', fs: win.fs });
  assert.deepEqual(
    win.calls.filter(([, value]) => value === 0o444),
    [],
    'a read-only entry file cannot be replaced by the next install on NTFS',
  );

  const posixDir = dataDir('manifest-posix');
  await putBundleBlobs(posixDir, bundle);
  const posix = chmodSpy();
  await store.putManifest(posixDir, bundle.treeHash, bundle.manifest, { peerInstanceId: PEER, platform: 'linux', fs: posix.fs });
  assert.ok(posix.calls.some(([, value]) => value === 0o444), 'posix still locks the entry files 0444');
});

// --- The staged browser upload's 0400 -----------------------------------------------------

async function stageOne(platform) {
  const root = dataDir(`upload-root-${platform}`);
  const source = path.join(root, 'note.txt');
  fs.writeFileSync(source, 'hello upload');
  const spy = chmodSpy();
  const staged = await stageUploadFiles({
    paths: [source],
    roots: [root],
    stageDir: path.join(tmpRoot, `stage-${platform}`),
    platform,
    fs: spy.fs,
  });
  return { staged, spy };
}

test('a staged upload is 0600 (not read-only) on win32 and 0400 on posix', async () => {
  const win = await stageOne('win32');
  assert.deepEqual(win.spy.calls, [], 'the staged file is left replaceable on NTFS');
  assert.equal(mode(win.staged.paths[0]), 0o600);
  await win.staged.cleanup();

  const posix = await stageOne('linux');
  assert.equal(posix.spy.calls.length, 1);
  assert.deepEqual(posix.spy.calls[0], [posix.staged.paths[0], 0o400]);
  assert.equal(mode(posix.staged.paths[0]), 0o400);
  await posix.staged.cleanup();
});

// ---------------------------------------------------------------------------------------------
// Conversion sites. The project's test folders sit at their file-count
// ceilings, so the win32 branches of the three converted modules are driven from here. Each one runs on Linux through
// `{ platform: 'win32' }` plus an injected fs -- no Windows host, no PowerShell, no elevation.
// ---------------------------------------------------------------------------------------------

const nodeFs = require('node:fs');
const ctmPlugin = require('../lib/ctm-plugin');
const envFilePath = require('../lib/env-file-path');

// A recording wrapper over the real node:fs: the effect still happens on disk, and every call is
// captured, so the branch taken can be asserted rather than inferred.
const RECORDED_FS_CALLS = ['symlinkSync', 'linkSync', 'copyFileSync', 'unlinkSync', 'rmdirSync', 'rmSync', 'renameSync'];
function recordingFs(overrides = {}) {
  const calls = [];
  const wrapped = {};
  for (const name of RECORDED_FS_CALLS) {
    wrapped[name] = (...args) => { calls.push([name, ...args]); return nodeFs[name](...args); };
  }
  for (const [name, fn] of Object.entries(overrides)) {
    wrapped[name] = (...args) => { calls.push([name, ...args]); return fn(...args); };
  }
  const fsProxy = new Proxy(nodeFs, { get: (target, prop) => (prop in wrapped ? wrapped[prop] : target[prop]) });
  return { calls, fs: fsProxy, names: () => calls.map((call) => call[0]) };
}

test('the ctm-plugin Codex marketplace entry is a real directory on win32 and a directory symlink on posix', async () => {
  const treeDir = path.join(tmpRoot, 's61-tree');
  nodeFs.mkdirSync(treeDir, { recursive: true });
  nodeFs.writeFileSync(path.join(treeDir, 'plugin.json'), '{"name":"ctm"}\n');

  const win = recordingFs();
  await ctmPlugin.writeCodexMarketplace({
    dataDir: path.join(tmpRoot, 's61-codex-win'), tree: { codexPluginDir: treeDir }, platform: 'win32', fs: win.fs,
  });
  // Windows refuses an agent CLI traversal of a standard user's junction (untrusted mount
  // point), so the entry Codex reads is a copy of the tree, never a link.
  assert.equal(win.calls.filter((call) => call[0] === 'symlinkSync').length, 0);
  const copied = [];
  const walk = (dir) => { for (const ent of nodeFs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, ent.name); if (ent.isSymbolicLink()) continue; if (ent.isDirectory()) walk(p); else if (ent.name === 'plugin.json') copied.push(p); } };
  walk(path.join(tmpRoot, 's61-codex-win'));
  assert.equal(copied.length, 1, 'the tree was copied into the marketplace as a real directory');
  assert.equal(nodeFs.readFileSync(copied[0], 'utf8'), '{"name":"ctm"}\n');

  const posix = recordingFs();
  await ctmPlugin.writeCodexMarketplace({
    dataDir: path.join(tmpRoot, 's61-codex-posix'), tree: { codexPluginDir: treeDir }, platform: 'linux', fs: posix.fs,
  });
  assert.deepEqual(posix.calls.filter((call) => call[0] === 'symlinkSync').map((call) => [call[1], call[3]]), [[treeDir, 'dir']]);
});

test('a copied tree re-links a directory as a junction and a file as a hard link on win32', async () => {
  const treeDir = path.join(tmpRoot, 's61-copy-tree');
  nodeFs.mkdirSync(path.join(treeDir, 'nested'), { recursive: true });
  nodeFs.writeFileSync(path.join(treeDir, 'nested', 'file.js'), 'module.exports = 1;\n');
  nodeFs.symlinkSync('nested', path.join(treeDir, 'dir-link'), 'dir');
  nodeFs.symlinkSync(path.join('nested', 'file.js'), path.join(treeDir, 'file-link'));

  const win = recordingFs();
  await ctmPlugin.writeClaudeMarketplace({
    dataDir: path.join(tmpRoot, 's61-claude-win'), tree: { sha12: 'deadbeef', claudePluginDir: treeDir }, platform: 'win32', fs: win.fs,
  });
  assert.equal(win.calls.filter((call) => call[0] === 'symlinkSync' && call[3] === 'junction').length, 1, 'the directory link is a junction');
  assert.ok(win.names().includes('linkSync') || win.names().includes('copyFileSync'), 'the file link is a hard link or a copy');
  assert.ok(!win.names().includes('linkFile'), 'never a raw linkFile spelling');

  const posix = recordingFs();
  await ctmPlugin.writeClaudeMarketplace({
    dataDir: path.join(tmpRoot, 's61-claude-posix'), tree: { sha12: 'deadbeef', claudePluginDir: treeDir }, platform: 'linux', fs: posix.fs,
  });
  assert.deepEqual(
    posix.calls.filter((call) => call[0] === 'symlinkSync').map((call) => [call[1], call[3]]).sort(),
    [['nested', 'dir'], [path.join('nested', 'file.js'), undefined]].sort(),
    'posix keeps the verbatim relative link text',
  );
});

test('the win32 env resolver returns the path directly and creates no compatibility link', () => {
  const dirPath = path.join(tmpRoot, 's65');
  nodeFs.mkdirSync(dirPath, { recursive: true });
  const envPath = path.join(dirPath, '.env');
  nodeFs.writeFileSync(envPath, 'A=1\n');

  const realSymlink = nodeFs.symlinkSync;
  const calls = [];
  nodeFs.symlinkSync = (...args) => { calls.push(args); return realSymlink(...args); };
  try {
    assert.equal(envFilePath.resolveWritableEnvFilePath(envPath, { platform: 'win32' }), nodeFs.realpathSync(envPath));
    assert.equal(envFilePath.resolveEnvFilePath({ env: { CTM_SKIP_DOTENV: '1' }, repoRoot: dirPath, dataDir: dirPath, platform: 'win32' }), nodeFs.realpathSync(envPath));
  } finally {
    nodeFs.symlinkSync = realSymlink;
  }
  assert.deepEqual(calls, [], 'the win32 resolver creates no link');
});

test('migrate is refused on win32 with UNAVAILABLE_ON_PLATFORM and a non-zero exit', async () => {
  const { main } = require('create-memda/bin/create-memda');
  const warned = [];
  const code = await main(['migrate', '--from', 'C:\\old-home', '--home', 'C:\\new-home'], {
    platform: 'win32', env: {}, log: () => {}, warn: (line) => warned.push(String(line)),
  });
  assert.notEqual(code, 0);
  assert.match(warned.join('\n'), /UNAVAILABLE_ON_PLATFORM/);

  const logged = [];
  const jsonCode = await main(['migrate', '--from', 'C:\\old-home', '--json'], {
    platform: 'win32', env: {}, log: (line) => logged.push(String(line)), warn: () => {},
  });
  assert.equal(jsonCode, 1);
  assert.deepEqual(JSON.parse(logged.join('\n')), { ok: false, code: 'UNAVAILABLE_ON_PLATFORM', feature: 'migrate', platform: 'win32' });
});

// A managed installation keeps ONE shared config leaf,
// `<install>/.state/config/.env`, and on win32 its compatibility names are NOT links (a file symlink
// needs Developer Mode or elevation), so the POSIX literal/pointer chain has nothing to walk. Before
// this fix the win32 resolver returned the caller's chosen path unchanged, so a runtime write through
// a release-local name REPLACED that name, and the next update -- which stages from the shared leaf --
// silently dropped settings written at runtime. The fix resolves every managed spelling to the ONE
// shared leaf; a non-managed layout still returns the caller's own chosen path.
test('a managed installation .env resolves to the shared leaf on win32 and a write through it lands in .state/config/.env', () => {
  const install = path.join(tmpRoot, 'w32-managed-install');
  const sharedLeaf = path.join(install, '.state', 'config', '.env');
  nodeFs.mkdirSync(path.join(install, '.state', 'config'), { recursive: true });
  nodeFs.mkdirSync(path.join(install, 'releases', 'build-a'), { recursive: true });
  nodeFs.mkdirSync(path.join(install, '.staging', 'stage-a'), { recursive: true });
  nodeFs.writeFileSync(sharedLeaf, 'CTM_PORT=4567\n');
  // The win32 compatibility names are bound by the REAL object (a hard link), never a file symlink.
  const releaseLeaf = path.join(install, 'releases', 'build-a', '.env');
  nodeFs.linkSync(sharedLeaf, releaseLeaf);
  nodeFs.linkSync(sharedLeaf, path.join(install, '.env'));
  // `current` is the JSON pointer SET on win32 (there is no junction view), and the resolver recognises
  // the name lexically, so no `current` directory needs to exist for its `.env` to resolve.
  nodeFs.writeFileSync(path.join(install, 'pointers.json'),
    `${JSON.stringify({ schema: 1, current: path.join('releases', 'build-a'), previous: null }, null, 2)}\n`);

  const expected = nodeFs.realpathSync(sharedLeaf);
  const spellings = [
    path.join(install, '.env'),
    path.join(install, 'current', '.env'),
    releaseLeaf,
    path.join(install, '.staging', 'stage-a', '.env'),
  ];
  for (const spelling of spellings) {
    assert.equal(envFilePath.resolveWritableEnvFilePath(spelling, { platform: 'win32' }), expected, spelling);
  }

  // A runtime write through the resolver lands in the ONE shared leaf ...
  const resolved = envFilePath.resolveWritableEnvFilePath(releaseLeaf, { platform: 'win32' });
  nodeFs.writeFileSync(resolved, 'CTM_PORT=9999\nMEMDA_OWNER_NAME="Example Owner"\n');
  assert.match(nodeFs.readFileSync(sharedLeaf, 'utf8'), /CTM_PORT=9999/);

  // ... the legacy root REGULAR `.env` (the adoption intermediate) still stays the caller's own file ...
  const legacy = path.join(tmpRoot, 'w32-legacy-root');
  nodeFs.mkdirSync(path.join(legacy, '.state', 'config'), { recursive: true });
  nodeFs.mkdirSync(path.join(legacy, 'releases'), { recursive: true });
  const legacyEnv = path.join(legacy, '.env');
  nodeFs.writeFileSync(legacyEnv, 'LEGACY=1\n');
  assert.equal(envFilePath.resolveWritableEnvFilePath(legacyEnv, { platform: 'win32' }), nodeFs.realpathSync(legacyEnv));

  // ... and a NON-managed layout keeps the caller's own chosen path on both platforms.
  const flat = path.join(tmpRoot, 'w32-flat');
  nodeFs.mkdirSync(flat, { recursive: true });
  const flatEnv = path.join(flat, '.env');
  nodeFs.writeFileSync(flatEnv, 'FLAT=1\n');
  for (const platform of ['win32', 'linux']) {
    assert.equal(envFilePath.resolveWritableEnvFilePath(flatEnv, { platform }), nodeFs.realpathSync(flatEnv), platform);
  }
});

// Two win32 resolutions the alias-spelling test above does not cover.
//   (1) A rename-replace of the shared leaf leaves every HARD-LINKED alias name pointing at the OLD
//       inode (a hard link carries no literal to follow), so a reader that opened the alias NAME would
//       read stale bytes. The resolver returns the LEAF path, so a reader through it reads the NEW value.
//   (2) A ROOT REGULAR `.env` that has DIVERGED from an existing leaf (the pre-fix runtime write) heals
//       to the leaf; only a genuinely ABSENT leaf keeps the caller's own file (the legacy case).
test('the win32 resolver reads the rename-replaced leaf and heals a diverged root .env', () => {
  const install = path.join(tmpRoot, 'w32-drifted-install');
  const sharedLeaf = path.join(install, '.state', 'config', '.env');
  nodeFs.mkdirSync(path.join(install, '.state', 'config'), { recursive: true });
  nodeFs.mkdirSync(path.join(install, 'releases', 'build-a'), { recursive: true });
  nodeFs.writeFileSync(sharedLeaf, 'CTM_PORT=1111\n');
  const aliasName = path.join(install, '.env');
  nodeFs.linkSync(sharedLeaf, aliasName); // the win32 compatibility name: a hard link, not a symlink

  // A writer replaces the LEAF atomically (tmp + rename), exactly like `writeEnvFileAtomic`/`atomic-write`.
  const tmp = path.join(path.dirname(sharedLeaf), '.env.tmp-w32b');
  nodeFs.writeFileSync(tmp, 'CTM_PORT=9999\n');
  nodeFs.renameSync(tmp, sharedLeaf);
  // The alias NAME is now stale (still the old inode); the resolver must return the leaf, and reading it
  // must yield the NEW value -- this is the drift the CTM runtime would otherwise read through.
  assert.equal(nodeFs.readFileSync(aliasName, 'utf8'), 'CTM_PORT=1111\n', 'the hard-linked alias name is stale by construction');
  const resolved = envFilePath.resolveWritableEnvFilePath(aliasName, { platform: 'win32' });
  assert.equal(resolved, nodeFs.realpathSync(sharedLeaf));
  assert.equal(nodeFs.readFileSync(resolved, 'utf8'), 'CTM_PORT=9999\n', 'a reader through the resolver reads the new value');

  // (2) A diverged ROOT regular `.env` on an installation whose leaf EXISTS resolves to the leaf.
  const diverged = path.join(tmpRoot, 'w32-diverged-root');
  nodeFs.mkdirSync(path.join(diverged, 'releases'), { recursive: true });
  nodeFs.mkdirSync(path.join(diverged, '.state', 'config'), { recursive: true });
  const divergedLeaf = path.join(diverged, '.state', 'config', '.env');
  nodeFs.writeFileSync(divergedLeaf, 'CTM_PORT=4567\n');
  const divergedRoot = path.join(diverged, '.env');
  nodeFs.writeFileSync(divergedRoot, 'CTM_PORT=1111\n');
  assert.notEqual(nodeFs.statSync(divergedRoot).ino, nodeFs.statSync(divergedLeaf).ino, 'the fixture must diverge');
  assert.equal(envFilePath.resolveWritableEnvFilePath(divergedRoot, { platform: 'win32' }), nodeFs.realpathSync(divergedLeaf));

  // The same installation WITHOUT the leaf keeps the caller's own file (the adoption intermediate).
  const noLeaf = path.join(tmpRoot, 'w32-no-leaf-install');
  nodeFs.mkdirSync(path.join(noLeaf, 'releases'), { recursive: true });
  nodeFs.mkdirSync(path.join(noLeaf, '.state', 'config'), { recursive: true });
  const ownEnv = path.join(noLeaf, '.env');
  nodeFs.writeFileSync(ownEnv, 'CTM_PORT=2222\n');
  assert.equal(envFilePath.resolveWritableEnvFilePath(ownEnv, { platform: 'win32' }), nodeFs.realpathSync(ownEnv));
});
