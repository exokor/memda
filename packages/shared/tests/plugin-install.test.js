'use strict';

// The install engine packs a plugin and checks the PACKED manifest before anything lands in
// <pluginsDir>/node_modules — the same `checkManifest()` the host runs when it loads the plugin (so
// a plugin is refused here with the host's own code and message), plus the self-containedness
// problems the host does not own. The cases below cover both rule sets.
//
// Everything here is hermetic: the fake npm writes real tarballs and the tests that
// use the real npm pack only a local directory, so neither needs the network.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const engine = require('../plugin-install');
const host = require('../plugin-host');
const manifestCheck = require('../plugin-host/manifest-check');
const hostSettings = require('../plugin-host/settings');

const CLI = path.join(__dirname, '..', 'plugin-install', 'cli.js');

function tmpDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-install-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function layoutFor(base) {
  const root = path.join(base, 'inst');
  return { root, pluginsDir: path.join(root, 'plugins'), source: path.join(root, 'source') };
}

// A plugin fixture: package.json + the entry the packed manifest points at.
function writeFixture(dir, name, pkg = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', main: 'index.js', memda: { apiVersion: 1 }, ...pkg }));
  fs.writeFileSync(path.join(dir, 'index.js'), `module.exports = { id: ${JSON.stringify(name)}, apiVersion: 1, activate() {} };\n`);
  return dir;
}

// "byte-for-byte unchanged": every path under `dir` with a digest of its contents.
function listing(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  const walk = (at) => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) { out.push(`${path.relative(dir, full)}/`); walk(full); }
      else out.push(`${path.relative(dir, full)} ${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')}`);
    }
  };
  walk(dir);
  return out;
}

const digest = (algo, text) => crypto.createHash(algo).update(text).digest(algo === 'sha512' ? 'base64' : 'hex');

// The stand-in for npm, built the same way the installer's tests build theirs: `npm pack` writes a
// real tarball and prints the JSON array npm prints; `npm install <tarball>` unpacks it into
// node_modules. The integrity is a real digest of the packed package.json, so it is stable while a
// spec is unchanged — which is what `update` compares — and moves when the fixture does.
function fakeNpm(t, layout) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-install-fake-npm-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  // Keyed by tarball FILE NAME: the engine moves the tarball into `plugins/.store/` before it hands
  // it to `npm install`, so the path npm sees is not the path `npm pack` wrote into.
  const packed = new Map();
  const installs = [];
  const packs = [];
  const versions = new Map();

  const pack = (dest, spec) => {
    // `bad:*` stands in for a spec npm cannot reach (a dead registry, a moved git tag), and a local
    // path that is gone is the same failure.
    if (spec.startsWith('bad:')) return null;
    const isDir = fs.existsSync(path.join(spec, 'package.json'));
    if (!isDir && path.isAbsolute(spec)) return null;
    const pkg = isDir
      ? JSON.parse(fs.readFileSync(path.join(spec, 'package.json'), 'utf8'))
      : { name: spec.replace(/#.*$/, '').replace(/^.*\//, ''), version: versions.get(spec) || '1.0.0', memda: { apiVersion: 1 } };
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
    // The engine now resolves the host config through `defaultConfigPath({env, home})` — the file
    // the plugin host reads. The installer sets MEMDA_PLUGINS_CONFIG to the root's own file, so the
    // fake deps state it too and the existing `<pluginsDir>/config.json` assertions keep describing
    // the host file. (A caller that sets neither gets `<home>/.memda/config.json`.)
    env: { MEMDA_PLUGINS_CONFIG: path.join(layout.pluginsDir, 'config.json') },
    cwd: work,
    home: path.join(work, 'home'),
    execPath: process.execPath,
    now: () => 0,
    log: () => {},
    warn: () => {},
    run: (cmd, args, opts = {}) => {
      if (cmd === 'npm' && args[0] === 'pack') {
        packs.push([...args]);
        const info = pack(args[args.indexOf('--pack-destination') + 1], args[1]);
        if (!info) return { status: 1, stdout: '', stderr: `npm error could not pack ${args[1]}\n` };
        return { status: 0, stdout: JSON.stringify([info]), stderr: '' };
      }
      if (cmd === 'tar') {
        const r = childProcess.spawnSync(cmd, args, { encoding: 'utf8', ...opts });
        return { status: r.error ? 127 : r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
      }
      return { status: 0, stdout: '' };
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
        // npm records a path RELATIVE to the project (`file:.store/<file>.tgz`), which is why the
        // tarball has to still be there: nothing else can resolve it.
        project.dependencies[info.name] = `file:${path.relative(prefix, spec)}`;
        const dest = path.join(prefix, 'node_modules', info.name);
        fs.mkdirSync(dest, { recursive: true });
        fs.writeFileSync(path.join(dest, 'package.json'), JSON.stringify(info.pkg));
      }
      fs.writeFileSync(pkgFile, JSON.stringify(project));
      return { status: 0 };
    },
  };
  return { deps, installs, packs };
}

function setup(t) {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  const fake = fakeNpm(t, layout);
  return { base, layout, ...fake };
}

test('a plugin targeting a newer apiVersion is refused with the host\'s code and message, and nothing is unpacked', (t) => {
  const s = setup(t);
  const fixture = writeFixture(path.join(s.base, 'too-new'), 'too-new', { memda: { apiVersion: 2 } });
  const nodeModules = path.join(s.layout.pluginsDir, 'node_modules');
  const before = listing(nodeModules);
  const results = engine.addPlugins(s.deps, { layout: s.layout, specs: [fixture], cwd: s.base });
  const [entry] = results;
  // The host's own rule, run on the packed manifest: same code, same message, no translation.
  const host = manifestCheck.checkManifest({ memda: { apiVersion: 2 } }, { features: manifestCheck.HOST_FEATURES });
  assert.equal(host.ok, false);
  assert.equal(host.code, 'plugin_api_version_too_new');
  assert.equal(entry.status, 'failed');
  assert.equal(entry.code, host.code);
  assert.equal(entry.error, host.message);
  assert.deepEqual(listing(nodeModules), before, 'node_modules changed for a plugin that was refused');
  assert.deepEqual(s.installs, [], 'npm install ran for a refused plugin');
  // ... and the tarball it packed is gone too: a refusal keeps nothing.
  assert.deepEqual(listing(path.join(s.layout.pluginsDir, '.store')), [], 'a refused plugin left its tarball in the store');
});

test('a plugin with a file: dependency is refused plugin_not_installable, and npm install is never called', (t) => {
  const s = setup(t);
  const fixture = writeFixture(path.join(s.base, 'not-portable'), 'not-portable', {
    dependencies: { left: 'file:../x' },
    optionalDependencies: { right: 'link:../y' },
  });
  const results = engine.addPlugins(s.deps, { layout: s.layout, specs: [fixture], cwd: s.base });
  const [entry] = results;
  assert.equal(entry.status, 'failed');
  assert.equal(entry.code, 'plugin_not_installable');
  assert.match(entry.error, /dependencies\.left is a local path \(file:\.\.\/x\)/);
  assert.match(entry.error, /optionalDependencies\.right is a local path \(link:\.\.\/y\)/);
  assert.deepEqual(s.installs, [], 'npm install ran for a plugin that is not self-contained');
  assert.equal(fs.existsSync(path.join(s.layout.pluginsDir, 'node_modules')), false);
  assert.deepEqual(listing(path.join(s.layout.pluginsDir, '.store')), [], 'a refused plugin left its tarball in the store');
});

test('a file: dependency that IS bundled is not refused — the tarball carries it', (t) => {
  const s = setup(t);
  // `bundleDependencies` is npm's own statement that the dependency is copied INTO the tarball, so
  // the install resolves no local path and `add` must not refuse what `pack` just built.
  const bundled = writeFixture(path.join(s.base, 'bundled'), 'bundled-dependency-plugin', {
    dependencies: { left: 'file:../x' },
    bundleDependencies: ['left'],
  });
  // The legacy alias and the `true` (bundle everything) form say the same thing.
  const legacy = writeFixture(path.join(s.base, 'legacy'), 'legacy-bundled-plugin', {
    dependencies: { right: 'file:../y' },
    bundledDependencies: ['right'],
  });
  const everything = writeFixture(path.join(s.base, 'everything'), 'bundles-everything-plugin', {
    dependencies: { both: 'file:../z' },
    bundleDependencies: true,
  });
  const results = engine.addPlugins(s.deps, { layout: s.layout, specs: [bundled, legacy, everything], cwd: s.base });
  assert.deepEqual(results.map((e) => [e.name, e.status]), [
    ['bundled-dependency-plugin', 'installed'],
    ['legacy-bundled-plugin', 'installed'],
    ['bundles-everything-plugin', 'installed'],
  ]);
  // ...while a dependency that is NOT in the list is still the self-containedness problem.
  const escaping = writeFixture(path.join(s.base, 'escaping'), 'escaping-plugin', {
    dependencies: { left: 'file:../x', other: 'file:../w' },
    bundleDependencies: ['left'],
  });
  const [refused] = engine.addPlugins(s.deps, { layout: s.layout, specs: [escaping], cwd: s.base });
  assert.equal(refused.status, 'failed');
  assert.equal(refused.code, 'plugin_not_installable');
  assert.match(refused.error, /dependencies\.other is a local path \(file:\.\.\/w\)/);
  assert.ok(!refused.error.includes('dependencies.left'), 'a bundled dependency was reported as a problem');
});

test('a successful add records the version and integrity npm pack reported, and a schema-2 manifest', (t) => {
  const s = setup(t);
  const fixture = writeFixture(path.join(s.base, 'good'), 'good-plugin');
  const results = engine.addPlugins(s.deps, { layout: s.layout, specs: [fixture], cwd: s.base });
  const [entry] = results;
  const reported = JSON.parse(JSON.stringify(JSON.parse(s.deps.run('npm', ['pack', fixture, '--json', '--pack-destination', path.join(s.base, 'again')]).stdout)[0]));
  assert.deepEqual([entry.name, entry.status], ['good-plugin', 'installed']);
  assert.equal(entry.version, reported.version);
  assert.equal(entry.integrity, reported.integrity);
  assert.equal(entry.apiVersion, 1);
  assert.equal(entry.at, new Date(0).toISOString());
  assert.equal(entry.changedAt, entry.at, 'a first install is a content change');
  // the package really is installed from the packed tarball, and recorded in the manifest as schema 2
  assert.ok(fs.existsSync(path.join(s.layout.pluginsDir, 'node_modules', 'good-plugin', 'package.json')));
  assert.equal(path.basename(s.installs[0][1]), reported.filename);
  const manifest = JSON.parse(fs.readFileSync(path.join(s.layout.pluginsDir, 'memda-plugins.json'), 'utf8'));
  assert.equal(manifest.schema, 2);
  assert.equal(manifest.plugins[0].version, reported.version);
  assert.equal(manifest.plugins[0].integrity, reported.integrity);
  // The entry names the durable copy it owns in the store, and that file is really there.
  assert.equal(manifest.plugins[0].tarball, '.store/good-plugin-1.0.0.tgz');
  assert.ok(fs.existsSync(path.join(s.layout.pluginsDir, manifest.plugins[0].tarball)));
});

test('update of an unchanged spec reports it under `unchanged` and runs no npm install', (t) => {
  const s = setup(t);
  const fixture = writeFixture(path.join(s.base, 'stable'), 'stable-plugin');
  const first = engine.addPlugins(s.deps, { layout: s.layout, specs: [fixture], cwd: s.base });
  const installsAfterAdd = s.installs.length;
  assert.deepEqual(first.map((e) => e.status), ['installed']);

  const entries = engine.updatePlugins(s.deps, { layout: s.layout });
  const summary = engine.updateSummary(entries, first);
  assert.deepEqual(summary, { updated: [], unchanged: ['stable-plugin'], failed: [] });
  assert.equal(s.installs.length, installsAfterAdd, 'npm install ran for a plugin whose integrity is unchanged');
  assert.deepEqual(entries.map((e) => [e.name, e.integrity]), [['stable-plugin', first[0].integrity]]);

  // ... and a spec whose content moved is a different integrity: it IS installed, and reported as updated.
  fs.writeFileSync(path.join(fixture, 'package.json'), JSON.stringify({ name: 'stable-plugin', version: '2.0.0', main: 'index.js', memda: { apiVersion: 1 } }));
  const changed = engine.updatePlugins(s.deps, { layout: s.layout });
  assert.deepEqual(engine.updateSummary(changed, entries), { updated: [{ name: 'stable-plugin', from: '1.0.0', to: '2.0.0' }], unchanged: [], failed: [] });
  assert.equal(s.installs.length, installsAfterAdd + 1);
});

test('a plugin that is not installable at all is recorded with a code, and the run keeps going', (t) => {
  const s = setup(t);
  const good = writeFixture(path.join(s.base, 'good'), 'keeps-going');
  const results = engine.addPlugins(s.deps, { layout: s.layout, specs: ['bad:unreachable', good], cwd: s.base });
  assert.deepEqual(results.map((r) => [r.name, r.status]), [[null, 'failed'], ['keeps-going', 'installed']]);
  assert.equal(results[0].code, 'plugin_pack_failed');
  assert.match(results[0].error, /npm pack bad:unreachable exited with 1/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.layout.pluginsDir, 'config.json'), 'utf8')).plugins, ['keeps-going']);
});

test('the real npm packs a local fixture directory (no network) and the engine records what it reported', (t) => {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  const fixture = writeFixture(path.join(base, 'real'), 'real-packed');
  const real = (cmd, args, opts = {}) => {
    const r = childProcess.spawnSync(cmd, args, { encoding: 'utf8', timeout: 60_000, ...opts });
    return { status: r.error ? 127 : r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
  };
  let installRan = 0;
  const deps = {
    fs, env: {}, cwd: base, home: base, execPath: process.execPath, now: () => 0, log: () => {}, warn: () => {},
    run: real,
    runLive: (cmd, args, opts = {}) => { installRan += 1; return { status: childProcess.spawnSync(cmd, args, { stdio: 'pipe', ...opts }).status }; },
  };
  const [entry] = engine.addPlugins(deps, { layout, specs: [fixture], cwd: base });
  assert.equal(entry.status, 'installed', entry.error);
  const again = path.join(base, 'again');
  fs.mkdirSync(again, { recursive: true });
  const packed = JSON.parse(real('npm', ['pack', fixture, '--json', '--pack-destination', again]).stdout)[0];
  assert.equal(entry.version, packed.version);
  assert.equal(entry.integrity, packed.integrity, 'the manifest must record the integrity npm reported');
  assert.ok(fs.existsSync(path.join(layout.pluginsDir, 'node_modules', 'real-packed', 'package.json')));
  assert.equal(installRan, 1);
  // The tarball the install came from is KEPT (the project's package.json resolves it) and the
  // per-call pack dir is gone: the store holds exactly the file this entry owns.
  assert.equal(entry.tarball, '.store/real-packed-1.0.0.tgz');
  assert.deepEqual(fs.readdirSync(path.join(layout.pluginsDir, '.store')), ['real-packed-1.0.0.tgz']);
  // An unchanged spec is not repacked-and-reinstalled, and it does not leave a second store file:
  // the real npm reports the same integrity.
  const before = installRan;
  engine.updatePlugins(deps, { layout });
  assert.equal(installRan, before, 'update installed a plugin whose real tarball integrity had not changed');
  assert.deepEqual(fs.readdirSync(path.join(layout.pluginsDir, '.store')), ['real-packed-1.0.0.tgz'], 'an unchanged update wrote a new store file');
});

test('the store holds exactly the tarball each record owns (refusal, failure, update, removal)', (t) => {
  const s = setup(t);
  const store = path.join(s.layout.pluginsDir, '.store');
  const listing = () => (fs.existsSync(store) ? fs.readdirSync(store).sort() : []);

  // A refusal packs (it has to, to read the manifest) and then keeps nothing.
  const tooNew = writeFixture(path.join(s.base, 'too-new'), 'refused-plugin', { memda: { apiVersion: 2 } });
  const [refused] = engine.addPlugins(s.deps, { layout: s.layout, specs: [tooNew], cwd: s.base });
  assert.equal(refused.code, 'plugin_api_version_too_new');
  assert.deepEqual(listing(), [], 'a refused plugin left its tarball in the store');

  // A failed `npm install` does not leave the tarball it just stored behind either.
  const flaky = writeFixture(path.join(s.base, 'flaky'), 'flaky-plugin');
  const live = s.deps.runLive;
  s.deps.runLive = (cmd, args, opts) => (cmd === 'npm' && args[0] === 'install' ? { status: 1 } : live(cmd, args, opts));
  const [failed] = engine.addPlugins(s.deps, { layout: s.layout, specs: [flaky], cwd: s.base });
  s.deps.runLive = live;
  assert.equal(failed.status, 'failed');
  assert.deepEqual(listing(), [], 'a failed install left its tarball in the store');
  // (The record stays behind and `update` retries it, so retire the spec itself: a later pack of it
  // would succeed and store a tarball of its own.)
  fs.rmSync(flaky, { recursive: true, force: true });

  // A successful add keeps one file, and the version bump that supersedes it deletes the old one.
  const good = writeFixture(path.join(s.base, 'good'), 'kept-plugin');
  engine.addPlugins(s.deps, { layout: s.layout, specs: [good], cwd: s.base });
  assert.deepEqual(listing(), ['kept-plugin-1.0.0.tgz']);
  fs.writeFileSync(path.join(good, 'package.json'), JSON.stringify({ name: 'kept-plugin', version: '2.0.0', main: 'index.js', memda: { apiVersion: 1 } }));
  engine.updatePlugins(s.deps, { layout: s.layout });
  assert.deepEqual(listing(), ['kept-plugin-2.0.0.tgz'], 'the superseded tarball was left behind');

  // Removing one record deletes the file it owned -- and nothing else in the store.
  const other = writeFixture(path.join(s.base, 'other'), 'other-plugin');
  engine.addPlugins(s.deps, { layout: s.layout, specs: [other], cwd: s.base });
  assert.deepEqual(listing(), ['kept-plugin-2.0.0.tgz', 'other-plugin-1.0.0.tgz']);
  engine.removePlugin(s.deps, { layout: s.layout, target: 'kept-plugin' });
  assert.deepEqual(listing(), ['other-plugin-1.0.0.tgz']);
});

test('the tarball an install came from is kept, so the project installs again with a cold npm cache', (t) => {
  // The real npm, a local fixture directory (no network) -- and a throwaway cache that is DELETED
  // before the re-install below. A tarball that only survived because npm had it cached is not a
  // tarball the project can use: with node_modules gone and the cache cold, the file in .store is
  // the only thing left that can satisfy `npm install`.
  const base = tmpDir(t);
  const layout = layoutFor(base);
  const cache = path.join(base, 'npm-cache');
  const env = { ...process.env, npm_config_cache: cache };
  const spawn = (cmd, args, opts = {}, stdio) => {
    const r = childProcess.spawnSync(cmd, args, { encoding: 'utf8', timeout: 120_000, env, ...opts, ...(stdio ? { stdio } : {}) });
    return { status: r.error ? 127 : r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
  };
  const deps = {
    fs, env, cwd: base, home: base, execPath: process.execPath, now: () => 0, log: () => {}, warn: () => {},
    run: (cmd, args, opts) => spawn(cmd, args, opts),
    runLive: (cmd, args, opts) => spawn(cmd, args, opts, 'pipe'),
  };
  const fixture = writeFixture(path.join(base, 'durable'), 'durable-plugin');
  const [entry] = engine.addPlugins(deps, { layout, specs: [fixture], cwd: base });
  assert.equal(entry.status, 'installed', entry.error);

  // What the project depends on is a FILE, at a path that is there.
  const project = JSON.parse(fs.readFileSync(path.join(layout.pluginsDir, 'package.json'), 'utf8'));
  const recorded = project.dependencies['durable-plugin'];
  assert.equal(recorded, 'file:.store/durable-plugin-1.0.0.tgz');
  const linked = path.join(layout.pluginsDir, recorded.replace(/^file:/, ''));
  assert.equal(linked, path.join(layout.pluginsDir, '.store', 'durable-plugin-1.0.0.tgz'));
  assert.ok(fs.existsSync(linked), `${recorded} is not on disk`);

  fs.rmSync(cache, { recursive: true, force: true });
  fs.rmSync(path.join(layout.pluginsDir, 'node_modules'), { recursive: true, force: true });
  const again = spawn('npm', ['install', '--no-audit', '--no-fund'], { cwd: layout.pluginsDir });
  assert.equal(again.status, 0, again.stderr);
  assert.ok(
    fs.existsSync(path.join(layout.pluginsDir, 'node_modules', 'durable-plugin', 'package.json')),
    'the project could not re-install from the tarball the manifest points at',
  );
});

test('the CLI reports a refusal with the host code on stderr and exits 1, and exits 2 on a usage error', (t) => {
  // End-to-end through the real CLI and the real npm (a local fixture only, so no network). The
  // child's stdout is captured, so the engine's own reporter can never corrupt this file's TAP.
  const base = tmpDir(t);
  const root = path.join(base, 'inst');
  const tooNew = writeFixture(path.join(base, 'too-new'), 'cli-too-new', { memda: { apiVersion: 2 } });
  const run = (args) => childProcess.spawnSync(process.execPath, [CLI, ...args, '--root', root], { encoding: 'utf8', env: { ...process.env, MEMDA_PLUGINS_CONFIG: path.join(root, 'plugins', 'config.json'), MEMDA_PLUGINS_PATH: path.join(root, 'plugins') } });

  const refused = run(['add', tooNew]);
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /plugin_api_version_too_new/);
  assert.match(refused.stderr, /newer than this host supports/);
  assert.equal(fs.existsSync(path.join(root, 'plugins', 'node_modules')), false);

  const good = writeFixture(path.join(base, 'good'), 'cli-good');
  const added = run(['add', good]);
  assert.equal(added.status, 0, added.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'plugins', 'memda-plugins.json'), 'utf8')).schema, 2);

  const listed = run(['list']);
  assert.equal(listed.status, 0);
  assert.match(listed.stdout, /installed\s+cli-good/);

  const json = run(['list', '--json']);
  assert.equal(json.status, 0);
  // The refused plugin stays in the manifest as a failed record (doctor shows it, `update` retries it).
  assert.deepEqual(JSON.parse(json.stdout).results.map((e) => [e.name, e.status]), [['cli-too-new', 'failed'], ['cli-good', 'installed']]);

  assert.equal(run([]).status, 2, 'no command is a usage error');
  assert.equal(run(['remove', 'a', 'b']).status, 2, 'two targets is a usage error');
});

// ── The host state the engine writes ──────────
//
// The disable list, the declared settings and the per-plugin secrets, all as PURE FILE EDITS on the
// files the plugin host reads (`<pluginsDir>/config.json`, `<pluginsDir>/secrets/plugins/<id>.json`),
// so every one of them works with the service stopped — which is the recovery path for a plugin that
// crashes boot.

const SECRET = 'sk-fixture-secret-never-echo';
const CLI_SECRET = 'omi_dev_cli_fixture_never_echo';

// A settings schema covering every refusal: type, enum, pattern, bounds, secret.
const SETTINGS_SCHEMA = {
  owner: { type: 'string', title: 'Machine', default: 'hub' },
  enabled: { type: 'boolean', title: 'Sync', default: true },
  tickMs: { type: 'number', title: 'Tick', default: 60000, minimum: 1000, maximum: 3600000 },
  mode: { type: 'string', title: 'Mode', enum: ['pull', 'push'] },
  omiKey: { type: 'string', title: 'Demo key', secret: true, pattern: '^omi_dev_' },
};

// Install a fixture that declares settings, through the engine (the fake npm), and return its name.
function installSettingsPlugin(s, name) {
  const fixture = writeFixture(path.join(s.base, name), name, { memda: { apiVersion: 1, settings: SETTINGS_SCHEMA } });
  const [entry] = engine.addPlugins(s.deps, { layout: s.layout, specs: [fixture], cwd: s.base });
  assert.equal(entry.status, 'installed', entry.error);
  return name;
}

const hostConfig = (layout) => JSON.parse(fs.readFileSync(path.join(layout.pluginsDir, 'config.json'), 'utf8'));

test('setEnabled edits only pluginsDisabled, is idempotent, and needs no service', (t) => {
  const s = setup(t);
  const fixture = writeFixture(path.join(s.base, 'switch'), 'switch-plugin');
  engine.addPlugins(s.deps, { layout: s.layout, specs: [fixture], cwd: s.base });
  const before = hostConfig(s.layout);

  assert.deepEqual(engine.setEnabled(s.deps, { layout: s.layout, name: 'switch-plugin', enabled: false }), {
    name: 'switch-plugin', enabled: false, restartRequired: true,
  });
  const off = hostConfig(s.layout);
  assert.deepEqual(off.pluginsDisabled, ['switch-plugin']);
  assert.deepEqual(off.plugins, before.plugins, 'the enabled list was rewritten');

  engine.setEnabled(s.deps, { layout: s.layout, name: 'switch-plugin', enabled: false });
  assert.deepEqual(hostConfig(s.layout).pluginsDisabled, ['switch-plugin'], 'a second disable duplicated the entry');

  engine.setEnabled(s.deps, { layout: s.layout, name: 'switch-plugin', enabled: true });
  assert.deepEqual(hostConfig(s.layout).pluginsDisabled, []);

  assert.throws(
    () => engine.setEnabled(s.deps, { layout: s.layout, name: '../../etc/passwd', enabled: false }),
    /is not a package name/,
  );
});

test('getSettings reports a secret as `{ set }` and never its value; an unknown id is plugin_not_found', (t) => {
  const s = setup(t);
  const name = installSettingsPlugin(s, 'settings-plugin');

  const empty = engine.getSettings(s.deps, { layout: s.layout, id: name });
  assert.deepEqual(empty.values, { omiKey: { set: false } }, 'an unset secret is not reported as a value');

  assert.deepEqual(
    engine.setSettings(s.deps, { layout: s.layout, id: name, values: { omiKey: 'omi_dev_abc', owner: 'box-a' } }),
    { saved: ['omiKey', 'owner'], restartRequired: false },
  );

  const out = engine.getSettings(s.deps, { layout: s.layout, id: name });
  assert.deepEqual(out.values, { omiKey: { set: true }, owner: 'box-a' });
  assert.ok(!JSON.stringify(out).includes('omi_dev_abc'), 'getSettings echoed the secret value');
  assert.equal(out.schema.omiKey.secret, true);

  // The secret is in the 0600 file the HOST reads, and nowhere else — one home, both sides.
  const file = path.join(s.layout.pluginsDir, 'secrets', 'plugins', `${name}.json`);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(hostSettings.readSecrets(name, { home: s.layout.pluginsDir }), { omiKey: 'omi_dev_abc' });
  assert.ok(!JSON.stringify(hostConfig(s.layout)).includes('omi_dev_abc'), 'the secret reached the host config');

  assert.throws(
    () => engine.getSettings(s.deps, { layout: s.layout, id: 'not-installed' }),
    (e) => e.code === 'plugin_not_found',
  );
});

test('setSettings refuses an unknown key or a bad value, naming the key, and leaves nothing behind', (t) => {
  const s = setup(t);
  const name = installSettingsPlugin(s, 'validated-plugin');
  const refuses = (values, pattern) => assert.throws(
    () => engine.setSettings(s.deps, { layout: s.layout, id: name, values }),
    (e) => e.code === 'settings_invalid' && pattern.test(e.message),
  );

  refuses({ nope: 'x' }, /"nope" is not a declared setting/);
  refuses({ enabled: 'yes' }, /"enabled" must be a boolean/);
  refuses({ tickMs: 10 }, /"tickMs" must be at least 1000/);
  refuses({ tickMs: 4000000 }, /"tickMs" must be at most 3600000/);
  refuses({ mode: 'sideways' }, /"mode" must be one of "pull", "push"/);
  refuses({ omiKey: SECRET }, /"omiKey" must match \^omi_dev_/);
  assert.deepEqual(engine.getSettings(s.deps, { layout: s.layout, id: name }).values, { omiKey: { set: false } }, 'a refused write was partly applied');

  assert.deepEqual(
    engine.setSettings(s.deps, { layout: s.layout, id: name, values: { enabled: false, mode: 'push', tickMs: 5000 } }),
    { saved: ['enabled', 'mode', 'tickMs'], restartRequired: false },
  );
  assert.deepEqual(hostConfig(s.layout).pluginConfig[name], { enabled: false, mode: 'push', tickMs: 5000 });

  // `null` deletes exactly the key it names — in the config, and (when it was the last one) the file.
  engine.setSettings(s.deps, { layout: s.layout, id: name, values: { mode: null } });
  assert.deepEqual(hostConfig(s.layout).pluginConfig[name], { enabled: false, tickMs: 5000 });

  engine.setSettings(s.deps, { layout: s.layout, id: name, values: { omiKey: 'omi_dev_gone' } });
  const file = path.join(s.layout.pluginsDir, 'secrets', 'plugins', `${name}.json`);
  assert.ok(fs.existsSync(file));
  engine.setSettings(s.deps, { layout: s.layout, id: name, values: { omiKey: null } });
  assert.equal(fs.existsSync(file), false, 'an unset secret left its file behind');
});

test('removing a plugin deletes its secrets file and its settings section', (t) => {
  const s = setup(t);
  const name = installSettingsPlugin(s, 'doomed-plugin');
  engine.setSettings(s.deps, { layout: s.layout, id: name, values: { omiKey: 'omi_dev_bye', owner: 'hub' } });
  const file = path.join(s.layout.pluginsDir, 'secrets', 'plugins', `${name}.json`);
  assert.ok(fs.existsSync(file));

  engine.removePlugin(s.deps, { layout: s.layout, target: name });

  assert.equal(fs.existsSync(file), false, 'the secret file survived the removal');
  assert.equal(Object.prototype.hasOwnProperty.call(hostConfig(s.layout).pluginConfig || {}, name), false, 'the settings section survived the removal');
});

test('the CLI enables, disables and writes settings without ever printing a secret', (t) => {
  // End-to-end through the real CLI and the real npm (a local fixture, so no network).
  const base = tmpDir(t);
  const root = path.join(base, 'inst');
  const fixture = writeFixture(path.join(base, 'cli-settings'), 'cli-settings', { memda: { apiVersion: 1, settings: SETTINGS_SCHEMA } });
  const run = (args) => childProcess.spawnSync(process.execPath, [CLI, ...args, '--root', root], { encoding: 'utf8', env: { ...process.env, MEMDA_PLUGINS_CONFIG: path.join(root, 'plugins', 'config.json'), MEMDA_PLUGINS_PATH: path.join(root, 'plugins') } });

  assert.equal(run(['add', fixture]).status, 0);
  assert.equal(run(['disable', 'cli-settings']).status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'plugins', 'config.json'), 'utf8')).pluginsDisabled, ['cli-settings']);
  assert.equal(run(['enable', 'cli-settings']).status, 0);

  const wrote = run(['settings', 'cli-settings', `omiKey=${CLI_SECRET}`, 'owner=box']);
  assert.equal(wrote.status, 0, wrote.stderr);
  assert.match(wrote.stdout, /omiKey: set/);
  assert.match(wrote.stdout, /owner: "box"/);

  const shown = run(['settings', 'cli-settings']);
  assert.equal(shown.status, 0);
  assert.match(shown.stdout, /omiKey: set/);
  assert.match(shown.stdout, /owner: "box"/);

  const json = run(['settings', 'cli-settings', '--json']);
  assert.equal(json.status, 0);
  assert.deepEqual(JSON.parse(json.stdout).results[0].settings.omiKey, { set: true });

  // Nothing the CLI printed — human or --json — ever contains the value that was stored.
  const stored = JSON.parse(fs.readFileSync(path.join(root, 'plugins', 'secrets', 'plugins', 'cli-settings.json'), 'utf8')).omiKey;
  for (const output of [wrote, shown, json]) {
    assert.ok(!output.stdout.includes(stored) && !output.stderr.includes(stored), `the CLI echoed the secret: ${output.stdout}`);
  }

  assert.equal(run(['settings', 'cli-settings', 'omiKey=']).status, 0, 'an empty value deletes the key');
  assert.equal(fs.existsSync(path.join(root, 'plugins', 'secrets', 'plugins', 'cli-settings.json')), false);
  assert.equal(run(['settings', 'cli-settings', 'nonsense']).status, 2, 'a bare word is a usage error');
  assert.equal(run(['enable']).status, 2, 'enable needs a name');
});

// ── One plugin, two names, ONE file ───────────────────────────────────────────
//
// `memda.id` is optional; the engine resolves a plugin's id from it, falling back to the package
// name, and takes EITHER the id or the package name as the argument of settings/enable/disable/
// remove. The host keys api.config/api.secrets by the module's exported id, so "which name did the
// operator type" must not change the file that is written or read.

test('`settings <pkg>` and `settings <id>` write the same file, which the plugin reads via api.secrets.get', (t) => {
  const s = setup(t);
  const name = 'memda-plugin-voice';
  const fixture = writeFixture(path.join(s.base, name), name, { memda: { apiVersion: 1, id: 'voice', settings: SETTINGS_SCHEMA } });
  // The module exports the DECLARED id — the name the host keys api.config/api.secrets with.
  fs.writeFileSync(path.join(fixture, 'index.js'), `module.exports = { id: 'voice', apiVersion: 1, activate(api) {
    globalThis.__pluginInstallD10 = { omiKey: api.secrets.get('omiKey'), owner: api.config.get().owner };
  } };\n`);
  t.after(() => { delete globalThis.__pluginInstallD10; });

  const [entry] = engine.addPlugins(s.deps, { layout: s.layout, specs: [fixture], cwd: s.base });
  assert.equal(entry.status, 'installed', entry.error);
  assert.equal(entry.name, name, 'the manifest records the PACKAGE name');

  const secretFile = path.join(s.layout.pluginsDir, 'secrets', 'plugins', 'voice.json');
  const byId = engine.setSettings(s.deps, { layout: s.layout, id: 'voice', values: { omiKey: 'omi_dev_by_id', owner: 'hub' } });
  assert.deepEqual(byId, { saved: ['omiKey', 'owner'], restartRequired: false });
  assert.equal(fs.statSync(secretFile).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(secretFile, 'utf8').includes('omi_dev_by_id'), true);
  assert.equal(hostConfig(s.layout).pluginConfig.voice.owner, 'hub', 'the non-secret value is keyed by the resolved id');
  assert.equal(fs.existsSync(path.join(s.layout.pluginsDir, 'secrets', 'plugins', `${name}.json`)), false, 'the package name became a second secrets file');

  // The package name reaches the SAME id, the same schema and the same file: the two spellings are
  // indistinguishable to every reader (getSettings stays at `{ schema, values }`).
  const shown = engine.getSettings(s.deps, { layout: s.layout, id: name });
  assert.deepEqual(shown.values, { omiKey: { set: true }, owner: 'hub' });
  assert.deepEqual(shown.schema, engine.getSettings(s.deps, { layout: s.layout, id: 'voice' }).schema);
  assert.deepEqual(
    engine.setSettings(s.deps, { layout: s.layout, id: name, values: { omiKey: 'omi_dev_by_name' } }).saved,
    ['omiKey'],
  );
  assert.deepEqual(
    fs.readdirSync(path.join(s.layout.pluginsDir, 'secrets', 'plugins')),
    ['voice.json'],
    'exactly one secrets file exists, whichever name the operator typed',
  );
  assert.match(fs.readFileSync(secretFile, 'utf8'), /omi_dev_by_name/);
  assert.equal(engine.getSettings(s.deps, { layout: s.layout, id: 'voice' }).values.omiKey.set, true);

  // The plugin itself, loaded by the REAL host, reads the very same file through api.secrets.get() —
  // MEMDA_PLUGINS_CONFIG is the config file the engine wrote, so the host resolves the INSTALLED
  // copy (`node_modules/<pkg>/`) and `<config dir>/secrets/plugins/<id>.json`, one home for both
  // sides. The fake npm records the dependency without unpacking the entry (the check only needs the
  // record), so the installed copy is completed here the way a real `npm install` would.
  fs.copyFileSync(path.join(fixture, 'index.js'), path.join(s.layout.pluginsDir, 'node_modules', name, 'index.js'));
  host.resetPluginHost();
  const status = host.loadPlugins({
    host: 'test', env: { MEMDA_PLUGINS_CONFIG: path.join(s.layout.pluginsDir, 'config.json') }, home: s.base, logger: { log() {}, warn() {}, error() {} }, repoRoot: s.base, force: true,
  });
  assert.deepEqual(status.plugins.map((p) => [p.id, p.status]), [['voice', 'active']]);
  assert.ok(status.plugins[0].path.startsWith(path.join(s.layout.pluginsDir, 'node_modules')), status.plugins[0].path);
  assert.deepEqual(globalThis.__pluginInstallD10, { omiKey: 'omi_dev_by_name', owner: 'hub' });
  host.resetPluginHost();

  // enable/disable take either name too, and always record the PACKAGE name (the loader checks
  // this list before require(), when a module id does not exist yet).
  assert.deepEqual(engine.setEnabled(s.deps, { layout: s.layout, name: 'voice', enabled: false }), { name, enabled: false, restartRequired: true });
  assert.deepEqual(hostConfig(s.layout).pluginsDisabled, [name]);
  assert.deepEqual(engine.setEnabled(s.deps, { layout: s.layout, name, enabled: true }).name, name);

  // ...and so does remove, which takes the secrets file and the settings section with it.
  const removed = engine.removePlugin(s.deps, { layout: s.layout, target: 'voice' });
  assert.equal(removed.name, name);
  assert.equal(fs.existsSync(secretFile), false, 'the secret survived a removal by id');
  assert.equal(Object.prototype.hasOwnProperty.call(hostConfig(s.layout).pluginConfig || {}, 'voice'), false);
  assert.deepEqual(engine.listPlugins(s.layout, fs), []);
});

// regression: removing BY PACKAGE NAME has to resolve the declared id BEFORE `npm uninstall`
// deletes the package, or the id-keyed state (the secret file and `pluginConfig[<id>]`) is orphaned.
// The engine used to read the installed package.json AFTER the uninstall, so the resolved id was
// never read and `<pkg>` and `<id>` left different files behind — the exact "which name did the
// operator type" split the loader exists to prevent.
test('removing by PACKAGE NAME deletes the state keyed by the declared id, not just the package name', (t) => {
  const s = setup(t);
  const name = 'memda-plugin-voice-remove-by-name';
  const fixture = writeFixture(path.join(s.base, name), name, { memda: { apiVersion: 1, id: 'voice', settings: SETTINGS_SCHEMA } });

  const [entry] = engine.addPlugins(s.deps, { layout: s.layout, specs: [fixture], cwd: s.base });
  assert.equal(entry.status, 'installed', entry.error);
  assert.equal(entry.name, name, 'the manifest records the PACKAGE name');

  engine.setSettings(s.deps, { layout: s.layout, id: 'voice', values: { omiKey: 'omi_dev_remove_by_name', owner: 'hub' } });
  const secretFile = path.join(s.layout.pluginsDir, 'secrets', 'plugins', 'voice.json');
  assert.ok(fs.existsSync(secretFile), 'the secret was not written under the declared id');
  assert.equal(hostConfig(s.layout).pluginConfig.voice.owner, 'hub');
  // The installed package is gone once the engine runs `npm uninstall <pkg>`, which is exactly why the
  // id has to be resolved first.
  assert.ok(fs.existsSync(path.join(s.layout.pluginsDir, 'node_modules', name, 'package.json')));

  const removed = engine.removePlugin(s.deps, { layout: s.layout, target: name });
  assert.equal(removed.name, name);

  assert.equal(fs.existsSync(secretFile), false, 'the id-keyed secret file survived a removal by package name');
  assert.equal(
    Object.prototype.hasOwnProperty.call(hostConfig(s.layout).pluginConfig || {}, 'voice'),
    false,
    'the id-keyed settings section survived a removal by package name',
  );
  assert.deepEqual(fs.existsSync(path.join(s.layout.pluginsDir, 'secrets', 'plugins')) ? fs.readdirSync(path.join(s.layout.pluginsDir, 'secrets', 'plugins')) : [], []);
  assert.deepEqual(engine.listPlugins(s.layout, fs), []);
});

// ── Lifecycle-script consent ─────────────────────────────────────────────
//
// `npm pack` of a git/directory spec runs the package's `prepare` and `npm install` runs
// preinstall/install/postinstall of the plugin AND of every dependency — third-party code, with no
// consent step. Both calls therefore ALWAYS run with `--ignore-scripts`, the entry records what npm
// would have run, and the scripts run only through `npm rebuild <name>@<version>` for an identity the
// caller approved (`allowScripts`) or a previous entry recorded for the SAME identity. The real-npm
// half is covered in packages/shared/tests-integration/plugin-install-script-consent.test.js; these are
// the engine's own contract with the fake npm, so the ARGUMENTS and the recorded entry are pinned.

test('npm pack and npm install always run with --ignore-scripts, and the declared scripts are recorded unapproved', (t) => {
  const s = setup(t);
  const warnings = [];
  s.deps.warn = (message) => warnings.push(String(message));
  const live = [];
  const realLive = s.deps.runLive;
  s.deps.runLive = (cmd, args, opts) => {
    live.push([cmd, ...args]);
    return realLive(cmd, args, opts);
  };
  const fixture = writeFixture(path.join(s.base, 'scripted'), 'scripted-plugin', {
    scripts: { preinstall: 'node ./pre.js', postinstall: 'node ./build.js' },
  });

  const [entry] = engine.addPlugins(s.deps, { layout: s.layout, specs: [fixture], cwd: s.base });

  assert.equal(entry.status, 'installed', entry.error);
  assert.deepEqual(entry.scripts, { preinstall: 'node ./pre.js', postinstall: 'node ./build.js' }, 'the entry records the script TEXT');
  assert.equal(entry.scriptsApproved, false, 'a plugin with install scripts is unapproved until an identity is approved');
  assert.equal(Object.prototype.hasOwnProperty.call(entry, 'scriptsApprovedFor'), false, 'nothing was approved, so nothing is recorded as approved');
  assert.equal(live.some((call) => call[1] === 'rebuild'), false, 'npm rebuild ran without an approval');
  for (const args of s.packs) assert.ok(args.includes('--ignore-scripts'), `npm pack ran without --ignore-scripts: ${args.join(' ')}`);
  for (const call of live.filter((c) => c[1] === 'install')) assert.ok(call.includes('--ignore-scripts'), `npm install ran without --ignore-scripts: ${call.join(' ')}`);
  const warning = warnings.find((line) => line.includes('scripted-plugin@1.0.0'));
  assert.ok(warning, `the warning must name the identity to approve: ${JSON.stringify(warnings)}`);
  assert.match(warning, /--allow-scripts scripted-plugin@1\.0\.0/);
  // A plugin with no install scripts records nothing new (the manifest stays schema-2 compatible).
  const plain = writeFixture(path.join(s.base, 'plain'), 'plain-plugin');
  const [quiet] = engine.addPlugins(s.deps, { layout: s.layout, specs: [plain], cwd: s.base });
  assert.equal(quiet.status, 'installed', quiet.error);
  assert.equal(Object.prototype.hasOwnProperty.call(quiet, 'scripts'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(quiet, 'scriptsApproved'), false);
});

test('an approved identity is rebuilt by <name>@<version>, and a version bump needs a new approval', (t) => {
  const s = setup(t);
  const rebuilds = [];
  const realLive = s.deps.runLive;
  s.deps.runLive = (cmd, args, opts) => {
    if (cmd === 'npm' && args[0] === 'rebuild') {
      rebuilds.push([...args]);
      return { status: 0 };
    }
    return realLive(cmd, args, opts);
  };
  const fixture = writeFixture(path.join(s.base, 'scripted'), 'scripted-plugin', { scripts: { postinstall: 'node ./build.js' } });

  const [first] = engine.addPlugins(s.deps, { layout: s.layout, specs: [fixture], cwd: s.base, allowScripts: ['scripted-plugin@1.0.0'] });
  assert.equal(first.status, 'installed', first.error);
  assert.equal(first.scriptsApproved, true);
  assert.deepEqual(first.scriptsApprovedFor, ['scripted-plugin@1.0.0']);
  assert.deepEqual(rebuilds, [['rebuild', 'scripted-plugin@1.0.0', '--prefix', s.layout.pluginsDir]], 'exactly that identity, inside the plugins dir');

  // The manifest is what makes `update` re-apply the approval, so it has to carry it.
  const manifest = JSON.parse(fs.readFileSync(path.join(s.layout.pluginsDir, 'memda-plugins.json'), 'utf8'));
  assert.equal(manifest.plugins[0].scriptsApproved, true);
  assert.deepEqual(manifest.plugins[0].scriptsApprovedFor, ['scripted-plugin@1.0.0']);

  // A BUMPED version is a different identity: the recorded approval does not carry, and a fresh one does.
  fs.writeFileSync(path.join(fixture, 'package.json'), JSON.stringify({ name: 'scripted-plugin', version: '2.0.0', main: 'index.js', memda: { apiVersion: 1 }, scripts: { postinstall: 'node ./build.js' } }));
  const [bumped] = engine.updatePlugins(s.deps, { layout: s.layout });
  assert.equal(bumped.status, 'installed', bumped.error);
  assert.equal(bumped.version, '2.0.0');
  assert.equal(bumped.scriptsApproved, false, 'a version change inherited the old approval');
  assert.equal(Object.prototype.hasOwnProperty.call(bumped, 'scriptsApprovedFor'), false, 'the stale 1.0.0 identity is dropped, not carried');

  const [reapproved] = engine.updatePlugins(s.deps, { layout: s.layout, allowScripts: ['scripted-plugin@2.0.0'] });
  assert.equal(reapproved.scriptsApproved, true, 'approving the new identity did not run its scripts');
  assert.deepEqual(reapproved.scriptsApprovedFor, ['scripted-plugin@2.0.0']);
  assert.deepEqual(rebuilds[rebuilds.length - 1], ['rebuild', 'scripted-plugin@2.0.0', '--prefix', s.layout.pluginsDir]);
});
