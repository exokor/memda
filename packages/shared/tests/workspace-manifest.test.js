'use strict';

// Unit test for the machine's ONE workspace manifest reader (packages/shared/workspace-manifest.js).
//
// Tier: unit — pure JSON parsing plus a couple of scratch directories under os.tmpdir() (never
// inside the tree). No child process, no server, no real ~/.memda.

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const manifest = require('../workspace-manifest');
const { parseManifestText, parseManifestEntries, validateWorkspace, readWorkspace, declaresPrivatePolicy, WorkspaceManifestError, canonicalPath } = manifest;

const tmpDirs = [];
function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
process.on('exit', () => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      /* expected: best-effort scratch cleanup (a busy handle on a slow filesystem) */
    }
  }
});

const HOME = '/home/example';

describe('parseManifestText', () => {
  test('an old `{ path, push }` entry reads exactly as before (push defaults ON)', () => {
    const repos = parseManifestText(JSON.stringify({ repos: [{ path: '/ws/core-repo' }, { path: '/ws/plugin-repo', push: false }] }), {
      file: 'fleet-sync.json', home: HOME,
    });
    assert.deepEqual(repos.map((repo) => repo.path), ['/ws/core-repo', '/ws/plugin-repo']);
    assert.deepEqual(repos.map((repo) => repo.push), [true, false]);
    assert.deepEqual(repos.map((repo) => repo.id), ['core-repo', 'plugin-repo']);
  });

  test('`~` expands; a relative path is refused by name', () => {
    const repos = parseManifestText(JSON.stringify({ repos: [{ path: '~/ws/core-repo' }] }), { file: 'fleet-sync.json', home: HOME });
    assert.strictEqual(repos[0].resolvedPath, path.join(HOME, 'ws/core-repo'));
    assert.strictEqual(repos[0].path, '~/ws/core-repo', 'the path as written is kept for the report');

    assert.throws(
      () => parseManifestText(JSON.stringify({ repos: [{ path: 'ws/core-repo' }] }), { file: 'fleet-sync.json', home: HOME }),
      (error) => error instanceof WorkspaceManifestError && error.code === 'fleet_config_relative_path',
    );
  });

  test('every optional key round-trips; role and trust are validated', () => {
    const repos = parseManifestText(JSON.stringify({
      repos: [{
        path: '/ws/core-repo', id: 'core', url: 'file:///srv/core.git', branch: 'main', role: 'core',
        hooks: 'bash tools/install-hooks.sh', policy: 'bash install-policy.sh',
        profiles: ['profiles/a.txt', 'profiles/b.txt'], profileCommand: 'bash apply.sh {profile}',
        expectPlugins: ['acme-plugin'], trust: 'owner',
      }],
    }), { file: 'fleet-sync.json', home: HOME });
    assert.deepEqual(repos[0], {
      path: '/ws/core-repo',
      resolvedPath: '/ws/core-repo',
      id: 'core',
      url: 'file:///srv/core.git',
      branch: 'main',
      role: 'core',
      push: true,
      hooks: 'bash tools/install-hooks.sh',
      policy: 'bash install-policy.sh',
      profiles: ['profiles/a.txt', 'profiles/b.txt'],
      profileCommand: 'bash apply.sh {profile}',
      expectPlugins: ['acme-plugin'],
      trust: 'owner',
      source: 'shared',
    });

    const badRole = { repos: [{ path: '/ws/x', role: 'boss' }] };
    assert.throws(() => parseManifestText(JSON.stringify(badRole), { file: 'f', home: HOME }), (e) => e.code === 'fleet_config_invalid');
    const badTrust = { repos: [{ path: '/ws/x', trust: 'maybe' }] };
    assert.throws(() => parseManifestText(JSON.stringify(badTrust), { file: 'f', home: HOME }), (e) => e.code === 'fleet_config_invalid');
  });

  test('a file that is not JSON, or has no repos array, is fleet_config_invalid', () => {
    assert.throws(() => parseManifestText('{ not json', { file: 'f', home: HOME }), (e) => e.code === 'fleet_config_invalid');
    assert.throws(() => parseManifestText(JSON.stringify({ repos: 'nope' }), { file: 'f', home: HOME }), (e) => e.code === 'fleet_config_invalid');
    assert.throws(() => parseManifestText(JSON.stringify({ repos: [] }), { file: 'f', home: HOME, source: 'shared' }), (e) => e.code === 'fleet_config_invalid');
  });
});

describe('parseManifestEntries (lenient, for the walk)', () => {
  test('a malformed entry becomes an `error` row; the rest of the list survives', () => {
    const entries = parseManifestEntries(JSON.stringify({ repos: [{ path: 'ws/relative' }, { path: '/ws/ok' }, { path: '' }] }), { file: 'f', home: HOME });
    assert.equal(entries.length, 3);
    assert.equal(entries[0].error.code, 'fleet_config_relative_path');
    assert.equal(entries[0].error.path, 'ws/relative');
    assert.equal(entries[1].path, '/ws/ok');
    assert.equal(entries[2].error.code, 'fleet_config_invalid');
  });
});

describe('validateWorkspace', () => {
  const repo = (p, extra = {}) => ({ path: p, resolvedPath: path.resolve(p), id: path.basename(p), role: undefined, ...extra });

  test('at most one core, and it must be first', () => {
    assert.doesNotThrow(() => validateWorkspace([repo('/ws/core', { role: 'core' }), repo('/ws/plugin')]));
    assert.throws(() => validateWorkspace([repo('/ws/plugin'), repo('/ws/core', { role: 'core' })]), (e) => e.code === 'fleet_config_invalid');
    assert.throws(() => validateWorkspace([repo('/ws/a', { role: 'core' }), repo('/ws/b', { role: 'core' })]), (e) => e.code === 'fleet_config_invalid');
  });

  test('a path listed twice is refused by default, but a caller may relax it', () => {
    const twice = [repo('/ws/a'), repo('/ws/a')];
    assert.throws(() => validateWorkspace(twice), (e) => e.code === 'fleet_config_invalid');
    assert.doesNotThrow(() => validateWorkspace(twice, { uniquePaths: false, uniqueIds: false }));
  });

  test('two spellings of ONE directory are the same path (macOS /var -> /private/var)', () => {
    const real = mkTmp('wm-real-');
    const link = path.join(mkTmp('wm-link-'), 'link');
    fs.symlinkSync(real, link, 'dir');
    assert.strictEqual(canonicalPath(link), canonicalPath(real));
    assert.throws(
      () => validateWorkspace([
        { path: real, resolvedPath: real, id: 'a' },
        { path: link, resolvedPath: link, id: 'b' },
      ]),
      (e) => e.code === 'fleet_config_invalid',
    );
  });
});

describe('readWorkspace (both files, appended)', () => {
  test('absent files declare no workspace', () => {
    const dataDir = mkTmp('wm-data-');
    assert.deepEqual(readWorkspace({ dataDir, home: HOME }), { present: false, files: [], repos: [] });
  });

  test('the local addendum is APPENDED; a path repeated across files is refused', () => {
    const dataDir = mkTmp('wm-data-');
    fs.writeFileSync(path.join(dataDir, 'fleet-sync.json'), JSON.stringify({ repos: [{ path: '/ws/core', role: 'core' }] }));
    fs.writeFileSync(path.join(dataDir, 'fleet-sync.local.json'), JSON.stringify({ repos: [{ path: '/ws/plugin' }] }));
    const workspace = readWorkspace({ dataDir, home: HOME });
    assert.strictEqual(workspace.present, true);
    assert.deepEqual(workspace.repos.map((repo) => repo.path), ['/ws/core', '/ws/plugin']);
    assert.deepEqual(workspace.repos.map((repo) => repo.source), ['shared', 'local']);

    fs.writeFileSync(path.join(dataDir, 'fleet-sync.local.json'), JSON.stringify({ repos: [{ path: '/ws/core' }] }));
    assert.throws(() => readWorkspace({ dataDir, home: HOME }), (e) => e.code === 'fleet_config_invalid');
  });

  test('a local-only file is a workspace too', () => {
    const dataDir = mkTmp('wm-data-');
    fs.writeFileSync(path.join(dataDir, 'fleet-sync.local.json'), JSON.stringify({ repos: [{ path: '/ws/only-local' }] }));
    const workspace = readWorkspace({ dataDir, home: HOME });
    assert.strictEqual(workspace.present, true);
    assert.deepEqual(workspace.repos.map((repo) => repo.path), ['/ws/only-local']);
  });

  test('an unreadable file is a named refusal, never a silent "absent"', () => {
    const dataDir = mkTmp('wm-data-');
    fs.mkdirSync(path.join(dataDir, 'fleet-sync.json')); // a DIRECTORY where a file belongs
    assert.throws(() => readWorkspace({ dataDir, home: HOME }), (e) => e.code === 'fleet_config_unreadable');
  });
});

describe('declaresPrivatePolicy', () => {
  test('declaresPrivatePolicy is true only when some entry carries a `policy` command', () => {
    const workspace = { repos: [{ path: '/ws/core', policy: 'bash install-policy.sh' }, { path: '/ws/plugin' }] };
    assert.strictEqual(declaresPrivatePolicy(workspace), true);
    assert.strictEqual(declaresPrivatePolicy({ repos: [{ path: '/ws/core' }] }), false);
    assert.strictEqual(declaresPrivatePolicy(null), false);
  });
});
