'use strict';

// The three install-engine behaviours that are NOT about packing a
// tarball but about WHERE the engine writes and WHAT it refuses before it writes:
//
//   * `link <dir>` binds a checkout to its id in the host config's `devOverrides` (via
//     `realpath`), runs the host's OWN `checkManifest()` on the directory, and never touches
//     `memda-plugins.json`; `unlink <id>` removes exactly that key (an unknown id is a refusal).
//   * `add` refuses a git spec that is not pinned to a tag or a commit sha
//     (`git_spec_unpinned`) BEFORE npm runs, so nothing is packed, installed or recorded. The pin is
//     proved against a local bare repository over `file://`, so no test here touches the network.
//   * One config file: `add`/`link`/`unlink` write the file the plugin HOST reads
//     (`defaultConfigPath`), merge a leftover `<root>/plugins/config.json` once, and leave it in place.
//
// Hermetic: every directory is a temp dir, every HOME is a scratch dir under it, and the npm/tar/git
// children are fakes or local, so nothing here reads the real `~/.memda`, the network, or a registry.
// The two CLIs are exercised by spawning them (no static require), so they are declared inputs:
// @test-inputs: ../plugin-install/cli.js ../plugin-host/cli.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const engine = require('../plugin-install');
const gitPin = require('../plugin-install/git-pin');

const CLI = path.join(__dirname, '..', 'plugin-install', 'cli.js');
const HOST_CLI = path.join(__dirname, '..', 'plugin-host', 'cli.js');

function tmpDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-install-link-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function layoutFor(base) {
  const root = path.join(base, 'inst');
  return { root, pluginsDir: path.join(root, 'plugins'), source: path.join(root, 'source') };
}

function writePluginDir(dir, pkg = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'acme-plugin', version: '1.0.0', main: 'index.js', memda: { apiVersion: 1 }, ...pkg }, null, 2),
  );
  fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = { apiVersion: 1, activate() {} };\n');
  return dir;
}

const digest = (algo, text) => crypto.createHash(algo).update(text).digest(algo === 'sha512' ? 'base64' : 'hex');

// ── deps ────────────────────────────────────────────────────────────────────────────────────────
//
// `linkDeps` needs no npm at all (link/unlink are pure config edits); `fakeNpm` is the stand-in for
// `add` — `npm pack` writes a real tarball and `npm install` unpacks it into node_modules, exactly
// the shape packages/shared/tests/plugin-install.test.js uses. `home`/`env` are caller-controlled so a
// test can prove the one-config-file rule with neither the real HOME nor a real config var.

function linkDeps(t, base, { env = {}, home } = {}) {
  const scratch = home || path.join(base, 'home');
  const logs = [];
  const warnings = [];
  const deps = {
    fs,
    env,
    cwd: base,
    home: scratch,
    execPath: process.execPath,
    now: () => 0,
    log: (m) => logs.push(String(m)),
    warn: (m) => warnings.push(String(m)),
    run: () => ({ status: 0, stdout: '', stderr: '' }),
    runLive: () => ({ status: 0 }),
  };
  return { deps, scratch, logs, warnings };
}

function fakeNpm(t, layout, { env = {}, home, spawnGit = false } = {}) {
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-install-link-npm-')));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const packed = new Map();
  const installs = [];

  const pack = (dest, spec) => {
    if (spec.startsWith('bad:')) return null;
    const isDir = fs.existsSync(path.join(spec, 'package.json'));
    if (!isDir && path.isAbsolute(spec)) return null;
    const pkg = isDir
      ? JSON.parse(fs.readFileSync(path.join(spec, 'package.json'), 'utf8'))
      : { name: spec.replace(/#.*$/, '').replace(/\.git$/, '').replace(/^.*\//, ''), version: '1.0.0', memda: { apiVersion: 1 } };
    const stage = path.join(dest, 'package');
    fs.mkdirSync(stage, { recursive: true });
    const text = JSON.stringify(pkg);
    fs.writeFileSync(path.join(stage, 'package.json'), text);
    if (isDir && fs.existsSync(path.join(spec, 'index.js'))) fs.copyFileSync(path.join(spec, 'index.js'), path.join(stage, 'index.js'));
    const filename = `${pkg.name.replace(/^@/, '').replace(/\//g, '-')}-${pkg.version}.tgz`;
    const tarball = path.join(dest, filename);
    const tar = childProcess.spawnSync('tar', ['-czf', tarball, '-C', dest, 'package'], { encoding: 'utf8' });
    assert.equal(tar.status, 0, `fake npm: tar failed (${tar.stderr})`);
    packed.set(filename, { name: pkg.name, pkg });
    return {
      id: `${pkg.name}@${pkg.version}`, name: pkg.name, version: pkg.version, filename,
      size: fs.statSync(tarball).size, unpackedSize: 0, files: [], entryCount: 1, bundled: [],
      integrity: `sha512-${digest('sha512', text)}`, shasum: digest('sha1', text),
    };
  };

  const deps = {
    fs,
    env: { ...env },
    cwd: work,
    home: home || path.join(work, 'home'),
    execPath: process.execPath,
    now: () => 0,
    log: () => {},
    warn: () => {},
    run: (cmd, args, opts = {}) => {
      if (cmd === 'npm' && args[0] === 'pack') {
        const info = pack(args[args.indexOf('--pack-destination') + 1], args[1]);
        if (!info) return { status: 1, stdout: '', stderr: `npm error could not pack ${args[1]}\n` };
        return { status: 0, stdout: JSON.stringify([info]), stderr: '' };
      }
      if (cmd === 'tar' || (cmd === 'git' && spawnGit)) {
        const r = childProcess.spawnSync(cmd, args, { encoding: 'utf8', ...opts });
        return { status: r.error ? 127 : r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    },
    runLive: (cmd, args) => {
      const prefix = args[args.indexOf('--prefix') + 1];
      const spec = args[args.length - 1];
      installs.push([args[0], spec]);
      const pkgFile = path.join(prefix, 'package.json');
      const project = fs.existsSync(pkgFile) ? JSON.parse(fs.readFileSync(pkgFile, 'utf8')) : {};
      project.dependencies = project.dependencies || {};
      if (args[0] === 'uninstall') {
        delete project.dependencies[spec];
        fs.rmSync(path.join(prefix, 'node_modules', spec), { recursive: true, force: true });
      } else {
        const info = packed.get(path.basename(spec));
        if (!info) return { status: 1 };
        project.dependencies[info.name] = `file:${path.relative(prefix, spec)}`;
        const dest = path.join(prefix, 'node_modules', info.name);
        fs.mkdirSync(dest, { recursive: true });
        fs.writeFileSync(path.join(dest, 'package.json'), JSON.stringify(info.pkg));
      }
      fs.writeFileSync(pkgFile, JSON.stringify(project));
      return { status: 0 };
    },
  };
  return { deps, installs, work };
}

function storeListing(layout) {
  const dir = path.join(layout.pluginsDir, '.store');
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
}

function assertNothingWritten(layout, deps) {
  const p = engine.pluginPaths(layout);
  assert.equal(fs.existsSync(p.manifest), false, 'a manifest was written');
  assert.equal(fs.existsSync(path.join(layout.pluginsDir, 'node_modules')), false, 'node_modules was written');
  assert.equal(fs.existsSync(path.join(layout.pluginsDir, '.store')), false, 'a tarball was stored');
  if (deps) assert.equal(fs.existsSync(engine.hostConfigPath(deps)), false, 'the host config was written');
}

// ── Dev link/unlink ───────────────────────────────────────────────────────────────────────

test('link records devOverrides[id] = realpath(dir) and leaves memda-plugins.json byte-identical', (t) => {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  const { deps } = linkDeps(t, base);
  const configFile = engine.hostConfigPath(deps);
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  const configText = `${JSON.stringify({ plugins: ['other-plugin'], pluginsDisabled: ['other-plugin'], pluginCatalogs: ['/tmp/x.json'] }, null, 2)}\n`;
  fs.writeFileSync(configFile, configText);

  const manifestFile = engine.pluginPaths(layout).manifest;
  fs.mkdirSync(layout.pluginsDir, { recursive: true });
  const manifestText = `${JSON.stringify({ schema: 2, plugins: [{ spec: 'git+https://example.invalid/plugin-repo.git#v1.0.0', name: 'acme-plugin', version: '1.0.0', integrity: 'sha512-x', status: 'installed' }] }, null, 2)}\n`;
  fs.writeFileSync(manifestFile, manifestText);

  // The link target is a SYMLINK: the engine must store the realpath, not the alias the caller typed.
  const realDir = writePluginDir(path.join(base, 'plugin-repo'), { name: 'memda-plugin-acme', memda: { apiVersion: 1, id: 'acme-plugin' } });
  const alias = path.join(base, 'alias');
  fs.symlinkSync(realDir, alias);

  const result = engine.linkPlugin(deps, { layout, dir: alias });

  assert.equal(result.id, 'acme-plugin');
  assert.equal(result.dir, fs.realpathSync(realDir));
  assert.equal(result.configPath, configFile);
  assert.equal(result.restartRequired, true);

  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.equal(config.devOverrides['acme-plugin'], fs.realpathSync(realDir), 'the override is not the realpath');
  assert.deepEqual(config.plugins, ['other-plugin'], 'the plugins list was rewritten');
  assert.deepEqual(config.pluginsDisabled, ['other-plugin'], 'pluginsDisabled was rewritten');
  assert.deepEqual(config.pluginCatalogs, ['/tmp/x.json'], 'pluginCatalogs was rewritten');
  assert.equal(fs.readFileSync(manifestFile, 'utf8'), manifestText, 'memda-plugins.json was touched');
  assert.deepEqual(storeListing(layout), [], 'link touched the store');
});

test('unlink removes only the dev override and restores the prior config content', (t) => {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  const { deps } = linkDeps(t, base);
  const configFile = engine.hostConfigPath(deps);
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  const configText = `${JSON.stringify({ plugins: ['other-plugin'], pluginConfig: { other: { on: true } } }, null, 2)}\n`;
  fs.writeFileSync(configFile, configText);
  const dir = writePluginDir(path.join(base, 'plugin-repo'), { name: 'memda-plugin-acme', memda: { apiVersion: 1, id: 'acme-plugin' } });

  engine.linkPlugin(deps, { layout, dir });
  assert.ok(JSON.parse(fs.readFileSync(configFile, 'utf8')).devOverrides['acme-plugin']);

  const result = engine.unlinkPlugin(deps, { layout, id: 'acme-plugin' });

  assert.equal(result.id, 'acme-plugin');
  assert.equal(result.configPath, configFile);
  assert.equal(result.restartRequired, true);
  assert.equal(fs.readFileSync(configFile, 'utf8'), configText, 'unlink did not restore the prior file byte-for-byte');
  assert.equal(Object.prototype.hasOwnProperty.call(JSON.parse(fs.readFileSync(configFile, 'utf8')), 'devOverrides'), false);
  // The manifest was never involved.
  assert.equal(fs.existsSync(engine.pluginPaths(layout).manifest), false);
});

test('unlink of an unknown id is refused dev_override_not_found and writes nothing', (t) => {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  const { deps } = linkDeps(t, base);
  const configFile = engine.hostConfigPath(deps);
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  const configText = `${JSON.stringify({ plugins: [], devOverrides: { other: '/somewhere' } }, null, 2)}\n`;
  fs.writeFileSync(configFile, configText);

  assert.throws(() => engine.unlinkPlugin(deps, { layout, id: 'ghost' }), (e) => e.code === 'dev_override_not_found');
  assert.equal(fs.readFileSync(configFile, 'utf8'), configText, 'a refused unlink rewrote the config');
});

test('probe: two dev links coexist, and unlinking one leaves the other under devOverrides', (t) => {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  const { deps } = linkDeps(t, base);
  const one = writePluginDir(path.join(base, 'one'), { name: 'acme-one', memda: { apiVersion: 1, id: 'one' } });
  const two = writePluginDir(path.join(base, 'two'), { name: 'acme-two', memda: { apiVersion: 1, id: 'two' } });

  engine.linkPlugin(deps, { layout, dir: one });
  engine.linkPlugin(deps, { layout, dir: two });
  const both = JSON.parse(fs.readFileSync(engine.hostConfigPath(deps), 'utf8'));
  assert.deepEqual(Object.keys(both.devOverrides).sort(), ['one', 'two']);

  engine.unlinkPlugin(deps, { layout, id: 'one' });
  const after = JSON.parse(fs.readFileSync(engine.hostConfigPath(deps), 'utf8'));
  assert.deepEqual(after.devOverrides, { two });
});

test('link refuses a missing dir, an unreadable manifest, an incompatible one and a nameless one — writing nothing', (t) => {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  const { deps } = linkDeps(t, base);
  const configFile = engine.hostConfigPath(deps);

  assert.throws(() => engine.linkPlugin(deps, { layout, dir: path.join(base, 'gone') }), (e) => e.code === 'plugin_dir_missing');

  const noPkg = path.join(base, 'no-pkg');
  fs.mkdirSync(noPkg);
  assert.throws(() => engine.linkPlugin(deps, { layout, dir: noPkg }), (e) => e.code === 'plugin_manifest_unreadable');

  // A package.json that parses but is not an object (an array) is not a plugin manifest either.
  const arrayPkg = path.join(base, 'array-pkg');
  fs.mkdirSync(arrayPkg);
  fs.writeFileSync(path.join(arrayPkg, 'package.json'), '[]');
  assert.throws(() => engine.linkPlugin(deps, { layout, dir: arrayPkg }), (e) => e.code === 'plugin_manifest_unreadable');

  // The host's OWN rule: a directory the loader would refuse is never linked (same code the host uses).
  const tooNew = writePluginDir(path.join(base, 'too-new'), { name: 'acme-plugin', memda: { apiVersion: 2 } });
  assert.throws(() => engine.linkPlugin(deps, { layout, dir: tooNew }), (e) => e.code === 'plugin_api_version_too_new');

  // apiVersion 1 but no id and no package name: there is no key to write.
  const nameless = writePluginDir(path.join(base, 'nameless'), { name: undefined, memda: { apiVersion: 1 } });
  assert.throws(() => engine.linkPlugin(deps, { layout, dir: nameless }), (e) => e.code === 'plugin_id_missing');

  assert.equal(fs.existsSync(configFile), false, 'a refusal wrote the host config');
});

test('the link key is memda.id when declared, else the package name', (t) => {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  const { deps } = linkDeps(t, base);

  engine.linkPlugin(deps, { layout, dir: writePluginDir(path.join(base, 'declared'), { name: 'memda-plugin-acme', memda: { apiVersion: 1, id: 'acme-plugin' } }) });
  engine.linkPlugin(deps, { layout, dir: writePluginDir(path.join(base, 'plain'), { name: 'acme-plain', memda: { apiVersion: 1 } }) });

  const config = JSON.parse(fs.readFileSync(engine.hostConfigPath(deps), 'utf8'));
  assert.deepEqual(Object.keys(config.devOverrides).sort(), ['acme-plain', 'acme-plugin']);
});

// ── One config file — the one the host reads ──────────────────────────────────────────────

test('add with no MEMDA_PLUGINS_CONFIG writes the file the plugin host prints for `config-path`', (t) => {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  const scratch = path.join(base, 'home');
  const { deps } = fakeNpm(t, layout, { env: {}, home: scratch });
  const fixture = writePluginDir(path.join(base, 'plugin-repo'), { name: 'acme-plugin' });

  const [entry] = engine.addPlugins(deps, { layout, specs: [fixture], cwd: base });
  assert.equal(entry.status, 'installed', entry.error);

  const hostConfig = path.join(scratch, '.memda', 'config.json');
  assert.equal(engine.hostConfigPath(deps), hostConfig);
  assert.ok(fs.existsSync(hostConfig), 'add did not write the host config');
  assert.deepEqual(JSON.parse(fs.readFileSync(hostConfig, 'utf8')).plugins, ['acme-plugin']);

  // The host's own CLI resolves the SAME file from the same scratch HOME.
  const r = childProcess.spawnSync(process.execPath, [HOST_CLI, 'config-path'], {
    encoding: 'utf8',
    env: { ...process.env, HOME: scratch, MEMDA_PLUGINS_CONFIG: '' },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), hostConfig);
  assert.deepEqual(JSON.parse(fs.readFileSync(r.stdout.trim(), 'utf8')).plugins, ['acme-plugin']);

  // ...and no legacy in-root config was created.
  assert.equal(fs.existsSync(path.join(layout.pluginsDir, 'config.json')), false);
});

test('a leftover <root>/plugins/config.json is merged once, deduped, and left in place', (t) => {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  const { deps, logs } = linkDeps(t, base);
  fs.mkdirSync(layout.pluginsDir, { recursive: true });
  const legacy = path.join(layout.pluginsDir, 'config.json');
  fs.writeFileSync(legacy, JSON.stringify({ plugins: ['legacy-plugin', 'acme-plugin'] }));
  const hostConfig = engine.hostConfigPath(deps);
  fs.mkdirSync(path.dirname(hostConfig), { recursive: true });
  // The host config already lists acme-plugin: the merge must not duplicate it.
  fs.writeFileSync(hostConfig, JSON.stringify({ plugins: ['acme-plugin'] }));

  engine.linkPlugin(deps, { layout, dir: writePluginDir(path.join(base, 'plugin-repo'), { name: 'acme-plugin' }) });

  const config = JSON.parse(fs.readFileSync(hostConfig, 'utf8'));
  assert.deepEqual(config.plugins, ['acme-plugin', 'legacy-plugin'], 'the legacy names were not merged with dedup');
  assert.ok(config.devOverrides['acme-plugin']);
  assert.ok(fs.existsSync(legacy), 'the legacy config was deleted');
  assert.ok(logs.some((line) => /merged 1 plugin entry/.test(line)), `no one-line merge note: ${JSON.stringify(logs)}`);
});

test('the CLI links and unlinks through the host config, and refuses an unknown id', (t) => {
  const base = tmpDir(t);
  const root = path.join(base, 'inst');
  const scratch = path.join(base, 'home');
  const env = { ...process.env, HOME: scratch, MEMDA_PLUGINS_CONFIG: '', MEMDA_PLUGINS_PATH: path.join(root, 'plugins') };
  const run = (args) => childProcess.spawnSync(process.execPath, [CLI, ...args, '--root', root], { encoding: 'utf8', env });
  const dir = writePluginDir(path.join(base, 'plugin-repo'), { name: 'memda-plugin-acme', memda: { apiVersion: 1, id: 'acme-plugin' } });

  const linked = run(['link', dir]);
  assert.equal(linked.status, 0, linked.stderr);
  assert.match(linked.stdout, /Linked acme-plugin/);
  assert.match(linked.stdout, /restart/);

  const configFile = path.join(scratch, '.memda', 'config.json');
  assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).devOverrides['acme-plugin'], dir);

  const unlinked = run(['unlink', 'acme-plugin']);
  assert.equal(unlinked.status, 0, unlinked.stderr);
  assert.equal(Object.prototype.hasOwnProperty.call(JSON.parse(fs.readFileSync(configFile, 'utf8')), 'devOverrides'), false);

  const unknown = run(['unlink', 'ghost']);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /dev_override_not_found/);

  assert.equal(run(['link']).status, 2, 'link needs exactly one directory');
  assert.equal(run(['unlink', 'a', 'b']).status, 2, 'unlink takes exactly one id');
});

// ── A git spec must be pinned ─────────────────────────────────────────────────────────────

function git(args, cwd, extraEnv = {}) {
  const r = childProcess.spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
      ...extraEnv,
    },
  });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout;
}

// A local bare repo (a tag `v1.0.0`, a branch, and a commit sha) reached over `file://` — no network.
function initBareRepo(t, base) {
  const src = path.join(base, 'plugin-repo-src');
  fs.mkdirSync(src, { recursive: true });
  git(['init', '-q'], src);
  fs.writeFileSync(path.join(src, 'package.json'), JSON.stringify({ name: 'plugin-repo', version: '1.0.0', main: 'index.js', memda: { apiVersion: 1 } }));
  fs.writeFileSync(path.join(src, 'index.js'), 'module.exports = { apiVersion: 1 };\n');
  git(['add', '.'], src);
  git(['commit', '-q', '-m', 'fixture'], src);
  git(['tag', 'v1.0.0'], src);
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], src).trim();
  const sha = git(['rev-parse', 'HEAD'], src).trim();
  const bare = path.join(base, 'plugin-repo.git');
  git(['clone', '-q', '--bare', src, bare], base);
  return { src, bare, branch, sha };
}

test('a git spec with no ref, or with a branch ref, is refused git_spec_unpinned and nothing is written', (t) => {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  const { deps } = fakeNpm(t, layout, { env: {}, spawnGit: true });
  const repo = initBareRepo(t, base);
  const url = `git+file://${repo.bare}`;

  for (const spec of [url, `${url}#${repo.branch}`]) {
    assert.throws(
      () => engine.addPlugins(deps, { layout, specs: [spec], cwd: base }),
      (e) => e.code === 'git_spec_unpinned' && /pin a release tag or a commit sha/.test(e.message),
      `spec ${spec} was not refused`,
    );
    assertNothingWritten(layout, deps);
  }
});

test('a git spec pinned to a tag, and one pinned to a commit sha, are accepted', (t) => {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  const { deps } = fakeNpm(t, layout, { env: {}, spawnGit: true });
  const repo = initBareRepo(t, base);
  const url = `git+file://${repo.bare}`;

  const [byTag] = engine.addPlugins(deps, { layout, specs: [`${url}#v1.0.0`], cwd: base });
  assert.equal(byTag.status, 'installed', byTag.error);
  assert.equal(byTag.name, 'plugin-repo');
  assert.equal(byTag.trust, 'pinned');

  const [bySha] = engine.addPlugins(deps, { layout, specs: [`${url}#${repo.sha}`], cwd: base });
  assert.equal(bySha.status, 'installed', bySha.error);
  assert.equal(bySha.name, 'plugin-repo');
  assert.match(bySha.spec, new RegExp(`#${repo.sha}$`));

  // One package (`plugin-repo`) installed from two pinned specs: the manifest keeps ONE record, the
  // later spec (name is what `upsert` matches on), and it is a pinned install.
  const manifest = JSON.parse(fs.readFileSync(engine.pluginPaths(layout).manifest, 'utf8'));
  assert.deepEqual(manifest.plugins.map((e) => [e.name, e.status, e.trust]), [['plugin-repo', 'installed', 'pinned']]);
});

test('probe: github:, git@ and full-ref spellings resolve and accept a listed tag', () => {
  const seen = [];
  const run = (cmd, args) => {
    seen.push([cmd, args]);
    return { status: 0, stdout: 'abc123\trefs/tags/v1.0.0\n', stderr: '' };
  };

  assert.deepEqual(gitPin.checkGitPin({ run, cwd: '/' }, 'github:acme/plugin-repo#v1.0.0'), { ok: true, ref: 'v1.0.0', kind: 'tag' });
  assert.equal(seen[0][1][2], 'https://github.com/acme/plugin-repo.git');

  assert.deepEqual(gitPin.checkGitPin({ run, cwd: '/' }, 'git@example.invalid:acme/plugin-repo.git#v1.0.0'), { ok: true, ref: 'v1.0.0', kind: 'tag' });
  assert.equal(seen[1][1][2], 'git@example.invalid:acme/plugin-repo.git');

  // A full ref and a sha are both git's own names for a pinned commit, whatever the protocol.
  assert.deepEqual(gitPin.checkGitPin({ run, cwd: '/' }, 'git+https://example.invalid/plugin-repo.git#refs/tags/v1.0.0'), { ok: true, ref: 'refs/tags/v1.0.0', kind: 'tag' });
  assert.deepEqual(gitPin.checkGitPin({ run, cwd: '/' }, 'git+ssh://git@example.invalid/plugin-repo.git#0123456789abcdef0123456789abcdef01234567'), { ok: true, ref: '0123456789abcdef0123456789abcdef01234567', kind: 'sha' });
  assert.deepEqual(gitPin.checkGitPin({ run, cwd: '/' }, 'github:acme/plugin-repo#0123456'), { ok: true, ref: '0123456', kind: 'sha' });
});

test('a ref that is not a tag, and an unlistable remote, are both git_spec_unpinned', () => {
  const notATag = gitPin.checkGitPin(
    { run: () => ({ status: 0, stdout: 'abc\trefs/tags/v2.0.0\n', stderr: '' }), cwd: '/' },
    'git+https://example.invalid/plugin-repo.git#main',
  );
  assert.equal(notATag.ok, false);
  assert.equal(notATag.code, 'git_spec_unpinned');
  assert.match(notATag.message, /is not a tag of https:\/\/example\.invalid\/plugin-repo\.git/);

  const unreachable = gitPin.checkGitPin(
    { run: () => ({ status: 128, stdout: '', stderr: 'fatal: repository not found\n' }), cwd: '/' },
    'git+https://example.invalid/plugin-repo.git#v1.0.0',
  );
  assert.equal(unreachable.ok, false);
  assert.equal(unreachable.code, 'git_spec_unpinned');
  assert.match(unreachable.message, /could not be checked/);
  assert.match(unreachable.message, /repository not found/);
});
