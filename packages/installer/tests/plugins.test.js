'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const L = require('../lib/layout');
const P = require('../lib/plugins');
const S = require('../lib/service');
// The ENGINE itself, for the test-only helpers the installer no longer re-exports (it ships only
// what production code imports; `packages/installer/package.json` `files` keeps no test in the package).
const E = require('@memda/shared/plugin-install');
const { runDoctor } = require('../lib/doctor');
const lifecycle = require('../lib/lifecycle');
const { uninstall } = lifecycle;
// This tree ships an UNBAKED release identity, so a network install/update names one explicitly.
const withIdentity = (opts) => ({ ...opts, flags: { ref: TEST_TAG, commit: TEST_COMMIT, ...(opts && opts.flags) } });
const install = (deps, opts) => lifecycle.install(deps, withIdentity(opts));
const update = (deps, opts) => lifecycle.update(deps, withIdentity(opts));
const { main } = require('../bin/create-memda');

// A tools-layout source tree — the plugin host at packages/shared/plugin-host with NO
// packages/ view at all, i.e. what a tools developer (not an installed checkout) actually has.
// The old probe only looked under packages/shared/plugin-host and returned silently here.
// The shared directory's name comes from the layout table (tools/layout-literal-lint.js), never a literal.
const SHARED_DIR = require('../../../tools/lib-repo-layout.js').projectDirs()['shared-storage'];
// The shared directory's own NAME (`shared` in both layouts): the installer's fixed probe paths are
// <source>/<name>/... (tools tree) and <source>/packages/<name>/... (packaged tree), whichever layout
// this test itself runs in -- in the export SHARED_DIR is already packages/shared.
const SHARED_NAME = path.basename(SHARED_DIR);

// The nearest ancestor of this test that holds the CORE (the layout table's shared directory).
function repoRootWithCore() {
  for (let dir = path.resolve(__dirname); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, SHARED_DIR, 'plugin-host', 'cli.js'))) return dir;
  }
  throw new Error('no core above ' + __dirname);
}

// The nearest ancestor of this test that holds the plugin host. An installed checkout (and the
// exported repo) uses packages/shared/plugin-host; the tools source tree uses packages/shared/plugin-host,
// so there the check gets a view directory whose packages/shared links to it.
function repoSourceWithPackagesLayout(scratch) {
  for (let dir = path.resolve(__dirname); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'packages', 'shared', 'plugin-host', 'cli.js'))) return dir;
    if (fs.existsSync(path.join(dir, 'shared', 'plugin-host', 'cli.js'))) {
      const view = path.join(scratch, 'source-view');
      fs.mkdirSync(path.join(view, 'packages'), { recursive: true });
      fs.symlinkSync(path.join(dir, 'shared'), path.join(view, 'packages', SHARED_NAME), 'dir');
      return view;
    }
  }
  throw new Error('no plugin host above ' + __dirname);
}

function repoSourceWithToolsLayout(scratch) {
  const view = path.join(scratch, 'tools-source-view');
  fs.mkdirSync(view, { recursive: true });
  // The TOOLS layout in whatever tree this runs: a top-level packages/shared/ linking to this core's shared
  // directory (packages/shared once exported), never a packages/ view.
  fs.symlinkSync(path.join(repoRootWithCore(), SHARED_DIR), path.join(view, SHARED_NAME), 'dir');
  return view;
}

// A source with the CORE but no plugin host: the doctor probe has to report a missing host.
function repoSourceWithEngineOnly(scratch) {
  const view = path.join(scratch, 'engine-only-view');
  const shared = path.join(view, SHARED_DIR);
  fs.mkdirSync(shared, { recursive: true });
  fs.symlinkSync(path.join(repoRootWithCore(), SHARED_DIR, 'plugin-install'), path.join(shared, 'plugin-install'), 'dir');
  return view;
}

// Give a directory the core this installer installs into: the repo's own packages/shared/, engine included.
// (`layout.source` is where a real install clones/copies the checkout, so it is what the installer's
// engine resolution reads -- see lib/plugins.js.)
function linkCoreInto(dir) {
  const link = path.join(dir, SHARED_DIR);
  // SHARED_DIR is packages/shared in the exported layout: its parent has to exist too.
  fs.mkdirSync(path.dirname(link), { recursive: true });
  if (!fs.existsSync(link)) fs.symlinkSync(path.join(repoRootWithCore(), SHARED_DIR), link, 'dir');
  return dir;
}
const { fakeDeps, tmpDir, TEST_TAG, TEST_COMMIT } = require('./helpers');

const REPO = 'https://github.com/example/memda';

function writeFixture(dir, name, { apiVersion = 1, cleanup, main = 'index.js', settings } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const memda = { apiVersion, ...(cleanup === undefined ? {} : { cleanup }), ...(settings === undefined ? {} : { settings }) };
  const exports = cleanup === undefined
    ? `module.exports = { id: ${JSON.stringify(name)}, apiVersion: ${apiVersion}, activate() {} };`
    : `module.exports = { id: ${JSON.stringify(name)}, apiVersion: ${apiVersion}, activate() {}, prepareRemoval: async () => ({ ok: true }) };`;
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', main, memda }));
  fs.writeFileSync(path.join(dir, 'index.js'), `${exports}\n`);
  return dir;
}

// Replaces npm with a hermetic stand-in, for the two calls the engine makes (pack first, then
// install from the tarball):
//
//   npm pack <spec> --json --pack-destination <dir>
//       writes a REAL tarball holding package/package.json (and the fixture's entry) and prints the
//       JSON array npm prints -- `bad:*` and a local path that is gone fail, as an unreachable spec
//       would. So the engine's `tar -xzf <tarball> -O package/package.json` reads a real archive.
//   npm install --prefix P --no-audit --no-fund <tarball>
//       unpacks that tarball into P/node_modules/<name> (npm would), and records the dependency.
//
// The reported integrity is a real sha512 over the packed package.json, so it is stable while a spec
// is unchanged -- which is exactly what `update` compares -- and changes as soon as the fixture does.
// `npm uninstall` behaves as before. `packs` records every pack, so a test can see that `update`
// considered a spec without installing it.
function withFakeNpm(deps, installs, packs, versions = new Map()) {
  // Keyed by tarball FILE NAME: the engine moves the tarball into `plugins/.store/` before it
  // installs it, so the path npm is handed is not the path `npm pack` wrote into.
  const packed = new Map(); // tarball file name -> { name, pkg, dir }
  const pack = (dest, spec) => {
    if (spec.startsWith('bad:') || (path.isAbsolute(spec) && !fs.existsSync(spec))) return null;
    const dir = fs.existsSync(path.join(spec, 'package.json')) ? spec : null;
    const pkg = dir
      ? JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
      : { name: spec.replace(/#.*$/, '').replace(/^.*\//, ''), version: versions.get(spec) || '1.0.0', memda: { apiVersion: 1 } };
    if (!pkg || !pkg.name) return null;
    const stage = path.join(dest, 'package');
    fs.mkdirSync(stage, { recursive: true });
    const text = JSON.stringify(pkg);
    fs.writeFileSync(path.join(stage, 'package.json'), text);
    if (dir) {
      for (const file of ['index.js']) {
        if (fs.existsSync(path.join(dir, file))) fs.copyFileSync(path.join(dir, file), path.join(stage, file));
      }
    }
    // npm's tarball name for @scope/pkg is scope-pkg-<version>.tgz.
    const filename = `${pkg.name.replace(/^@/, '').replace(/\//g, '-')}-${pkg.version}.tgz`;
    const tarball = path.join(dest, filename);
    const tar = childProcess.spawnSync('tar', ['-czf', tarball, '-C', dest, 'package'], { encoding: 'utf8' });
    if (tar.status !== 0) throw new Error(`fake npm: tar failed (${tar.stderr})`);
    packed.set(filename, { name: pkg.name, pkg, dir });
    return {
      id: `${pkg.name}@${pkg.version}`, name: pkg.name, version: pkg.version, size: fs.statSync(tarball).size,
      unpackedSize: 0, filename,
      integrity: `sha512-${crypto.createHash('sha512').update(text).digest('base64')}`,
      shasum: crypto.createHash('sha1').update(text).digest('hex'),
      files: [], entryCount: 1, bundled: [],
    };
  };
  const innerRun = deps.run;
  deps.run = (cmd, args, opts = {}) => {
    if (cmd === 'npm' && args[0] === 'pack') {
      const spec = args[1];
      packs.push(['pack', spec]);
      const info = pack(args[args.indexOf('--pack-destination') + 1], spec);
      if (!info) return { status: 1, stdout: '', stderr: `npm error could not pack ${spec}\n` };
      return { status: 0, stdout: JSON.stringify([info]), stderr: '' };
    }
    if (cmd === 'tar') {
      const r = childProcess.spawnSync(cmd, args, { encoding: 'utf8', ...opts });
      return { status: r.error ? 127 : r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
    }
    return innerRun(cmd, args, opts);
  };
  const innerLive = deps.runLive;
  deps.runLive = (cmd, args, opts = {}) => {
    if (cmd === 'npm' && (args[0] === 'install' || args[0] === 'uninstall')) {
      const prefix = args[args.indexOf('--prefix') + 1];
      const spec = args[args.length - 1];
      installs.push([args[0], spec]);
      const pkgFile = path.join(prefix, 'package.json');
      const project = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
      project.dependencies = project.dependencies || {};
      if (args[0] === 'uninstall') {
        delete project.dependencies[spec];
        fs.rmSync(path.join(prefix, 'node_modules', spec), { recursive: true, force: true });
      } else {
        const info = packed.get(path.basename(spec));
        if (!info) return { status: 1 }; // npm cannot install what was never packed
        project.dependencies[info.name] = spec;
        const dest = path.join(prefix, 'node_modules', info.name);
        fs.mkdirSync(dest, { recursive: true });
        fs.writeFileSync(path.join(dest, 'package.json'), JSON.stringify(info.pkg));
        if (info.dir) {
          for (const file of ['index.js']) {
            if (fs.existsSync(path.join(info.dir, file))) fs.copyFileSync(path.join(info.dir, file), path.join(dest, file));
          }
        } else {
          fs.writeFileSync(path.join(dest, 'index.js'), 'module.exports = { id: "x", apiVersion: 1 };\n');
        }
      }
      fs.writeFileSync(pkgFile, JSON.stringify(project));
      return { status: 0 };
    }
    return innerLive(cmd, args, opts);
  };
}

function setup(t, flags = {}) {
  const base = tmpDir(t);
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const layout = L.resolveLayout({ flags: { dir: path.join(base, 'inst'), ...flags }, env: {}, home, cwd: base });
  const f = fakeDeps();
  f.deps.env = { MEMDA_REPO_URL: REPO };
  f.deps.cwd = base;
  const installs = [];
  const packs = [];
  const versions = new Map();
  withFakeNpm(f.deps, installs, packs, versions);
  // The install's source/ is a checkout of the CORE, engine included -- the installer loads the engine
  // FROM there (lib/plugins.js), it no longer carries one. A real clone/copy brings packages/shared/ along; the
  // fake one writes a bare package.json, so put the core in the acquired source as it is unpacked.
  const innerLive = f.deps.runLive;
  f.deps.runLive = (cmd, args, opts = {}) => {
    const r = innerLive(cmd, args, opts);
    if (cmd === 'git' && args[0] === 'clone') linkCoreInto(args[args.length - 1]);
    if (cmd === 'npm' && args[0] === 'ci') linkCoreInto(opts.cwd);
    return r;
  };
  return { base, home, layout, installs, packs, versions, ...f };
}

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

test('install --plugin puts plugins in <root>/plugins, records the resolved name and the spec, and writes the host config', async (t) => {
  const s = setup(t);
  const a = writeFixture(path.join(s.base, 'src', 'plug-a'), 'acme-a');
  const r = await install(s.deps, { layout: s.layout, flags: { repo: REPO, plugins: [a, 'some-registry-plugin@^2'] }, repoUrl: REPO });
  assert.deepEqual(r.plugins.map((p) => [p.name, p.status]), [['acme-a', 'installed'], ['some-registry-plugin@^2', 'installed']]);
  const pluginsDir = path.join(s.layout.root, 'plugins');
  assert.equal(s.layout.pluginsDir, pluginsDir);
  assert.equal(s.layout.pluginsDir.startsWith(s.layout.source), false, 'outside source/');
  const manifest = readJson(path.join(pluginsDir, 'memda-plugins.json'));
  assert.equal(manifest.plugins[0].spec, a);
  assert.equal(manifest.plugins[0].name, 'acme-a');
  assert.deepEqual(readJson(path.join(pluginsDir, 'config.json')).plugins, ['acme-a', 'some-registry-plugin@^2']);
  assert.ok(fs.existsSync(path.join(pluginsDir, 'package.json')));
  assert.equal(fs.existsSync(path.join(s.layout.dataDir, 'config.json')), false, "CTM's own <data>/config.json is never written by the installer");
});

test('a relative local path spec is made absolute against the caller cwd before npm runs elsewhere', async (t) => {
  const s = setup(t);
  writeFixture(path.join(s.base, 'rel', 'p'), 'rel-plug');
  await install(s.deps, { layout: s.layout, flags: { repo: REPO, plugins: ['./rel/p'] }, repoUrl: REPO });
  // The spec is resolved to an absolute path and PACKED first; npm then installs that tarball.
  assert.deepEqual(s.packs, [['pack', path.join(s.base, 'rel', 'p')]]);
  assert.equal(s.installs.length, 1);
  assert.equal(s.installs[0][0], 'install');
  assert.equal(path.basename(s.installs[0][1]), 'rel-plug-1.0.0.tgz', 'installed from the tarball npm pack produced');
  // That tarball lives on in plugins/.store -- npm writes this path into package.json and
  // resolves it on every later run, so it is not a staging file to clean up.
  assert.equal(path.dirname(s.installs[0][1]), path.join(s.layout.pluginsDir, '.store'), 'installed from the durable copy in plugins/.store');
  assert.ok(fs.existsSync(s.installs[0][1]), 'the tarball the project depends on was deleted');
  assert.equal(readJson(path.join(s.layout.pluginsDir, 'memda-plugins.json')).plugins[0].tarball, '.store/rel-plug-1.0.0.tgz');
  assert.equal(E.normalizeSpec('git+https://h.invalid/o/r.git#v1.2'), 'git+https://h.invalid/o/r.git#v1.2');
  assert.equal(E.normalizeSpec('@scope/name'), '@scope/name');
  assert.equal(E.normalizeSpec('file:./x', { cwd: '/w', home: '/h' }), 'file:/w/x');
  assert.equal(E.normalizeSpec('~/x', { cwd: '/w', home: '/h' }), '/h/x');
});

test('a failing plugin warns, never fails the core install, and is recorded for doctor and update', async (t) => {
  const s = setup(t);
  const warnings = [];
  s.deps.warn = (m) => warnings.push(m);
  const ok = writeFixture(path.join(s.base, 'good'), 'good-plug');
  const r = await install(s.deps, { layout: s.layout, flags: { repo: REPO, plugins: ['bad:nope', ok] }, repoUrl: REPO });
  assert.equal(L.readMarker(s.layout).status, 'installed', 'core install succeeded');
  assert.deepEqual(r.plugins.map((p) => p.status), ['failed', 'installed']);
  assert.match(warnings.join('\n'), /plugin bad:nope was not installed/);
  assert.deepEqual(readJson(path.join(s.layout.pluginsDir, 'config.json')).plugins, ['good-plug'], 'the failed one is not in the host config');
  // doctor reports it (warn, not fail)
  const checks = await runDoctor(s.deps, { layout: s.layout, port: 7600, repoUrl: REPO });
  const pl = checks.filter((c) => c.id === 'plugins');
  assert.ok(pl.some((c) => c.level === 'warn' && /bad:nope failed to install/.test(c.message)));
  assert.ok(!checks.some((c) => c.level === 'fail'));
});

test('a plugin step that throws unexpectedly (broken manifest) still leaves the core install in place', async (t) => {
  const s = setup(t);
  const warnings = [];
  s.deps.warn = (m) => warnings.push(m);
  const orig = s.deps.runLive;
  s.deps.runLive = (cmd, args, opts) => {
    const r = orig(cmd, args, opts);
    if (cmd === 'npm' && args[0] === 'ci') { fs.mkdirSync(s.layout.pluginsDir, { recursive: true }); fs.writeFileSync(path.join(s.layout.pluginsDir, 'memda-plugins.json'), '{nope'); }
    return r;
  };
  const r = await install(s.deps, { layout: s.layout, flags: { repo: REPO, plugins: ['x'] }, repoUrl: REPO });
  assert.equal(L.readMarker(s.layout).status, 'installed');
  assert.deepEqual(r.plugins, []);
  assert.match(warnings.join('\n'), /plugins were not installed: .*not valid JSON/);
});

test('update replaces source/ but keeps plugins/, then re-runs npm against the recorded specs', async (t) => {
  const s = setup(t);
  const a = writeFixture(path.join(s.base, 'a'), 'plug-a');
  await install(s.deps, { layout: s.layout, flags: { repo: REPO, plugins: [a, 'bad:later'] }, repoUrl: REPO });
  // hand-added entry in the host config must survive
  const cfgFile = path.join(s.layout.pluginsDir, 'config.json');
  const cfg = readJson(cfgFile);
  cfg.plugins.unshift('/my/own/plugin');
  fs.writeFileSync(cfgFile, JSON.stringify(cfg));
  fs.writeFileSync(path.join(s.layout.pluginsDir, 'sentinel.txt'), 'keep');
  s.installs.length = 0;
  s.packs.length = 0;
  const marker = L.readMarker(s.layout);
  const orig = s.deps.runLive;
  s.deps.runLive = (cmd, args, o) => { if (cmd === 'git' && args[0] === 'fetch') return { status: 0 }; return orig(cmd, args, o); };
  L.writeMarker(s.layout, { ...marker, method: 'git', ref: 'main' });
  const res = await update(s.deps, { layout: s.layout, flags: {} });
  assert.equal(fs.readFileSync(path.join(s.layout.pluginsDir, 'sentinel.txt'), 'utf8'), 'keep');
  // Every recorded spec is re-PACKED (a failed one is retried), but an entry whose packed
  // integrity is the recorded one is already current and is never npm-installed again.
  assert.deepEqual(s.packs, [['pack', a], ['pack', 'bad:later']], 'every recorded spec is re-packed, failed ones retried');
  assert.deepEqual(s.installs, [], 'nothing was installed: one spec was unchanged, the other never packed');
  assert.deepEqual(res.plugins.map((p) => p.status), ['installed', 'failed']);
  assert.deepEqual(readJson(cfgFile).plugins, ['/my/own/plugin', 'plug-a']);
});

test('update with a tarball/local source swap leaves plugins/ alone and a plugin failure does not fail update', async (t) => {
  const s = setup(t);
  const src = path.join(s.base, 'checkout');
  fs.mkdirSync(src);
  fs.writeFileSync(path.join(src, 'package.json'), '{"engines":{"node":">=24.22.0"}}');
  const a = writeFixture(path.join(s.base, 'a'), 'plug-a');
  const warnings = [];
  s.deps.warn = (m) => warnings.push(m);
  // local method: copyLocalCheckout uses `git ls-files`/cp through deps.run; fake it as a plain copy
  const run = s.deps.run;
  s.deps.run = (cmd, args, opts) => {
    if (cmd === 'git' && args.includes('ls-files')) return { status: 0, stdout: 'package.json\0' };
    return run(cmd, args, opts);
  };
  await install(s.deps, { layout: s.layout, flags: { source: src, plugins: [a] }, repoUrl: '' });
  const marker = L.readMarker(s.layout);
  assert.equal(marker.method, 'local');
  fs.rmSync(a, { recursive: true, force: true }); // the plugin's spec disappears: updating it must only warn
  const res = await update(s.deps, { layout: s.layout, flags: { source: src } });
  assert.ok(fs.existsSync(path.join(s.layout.pluginsDir, 'node_modules', 'plug-a')), 'the previous copy stays');
  assert.deepEqual(res.plugins.map((p) => p.status), ['installed'], 'a failed re-install keeps the previous installed record');
  assert.ok(res.plugins[0].lastUpdateError);
  assert.deepEqual(readJson(path.join(s.layout.pluginsDir, 'config.json')).plugins, ['plug-a'], 'still loaded by the host');
  assert.match(warnings.join('\n'), /plugin .* was not installed/);
  assert.equal(L.readMarker(s.layout).status, 'installed');
});

test('every plugin verb runs in the INSTALLED core engine, one child process per command', async (t) => {
  const s = setup(t);
  const dir = s.layout.root;
  const a = writeFixture(path.join(s.base, 'a'), 'plug-a', {
    settings: { owner: { type: 'string', title: 'Machine', default: 'hub' }, demoKey: { type: 'string', title: 'Demo key', secret: true } },
  });
  await install(s.deps, { layout: s.layout, flags: { repo: REPO, plugins: [a] }, repoUrl: REPO });
  const engineCandidates = [
    path.join(s.layout.source, SHARED_NAME, 'plugin-install', 'cli.js'),
    path.join(s.layout.source, 'packages', SHARED_NAME, 'plugin-install', 'cli.js'),
  ];
  const engineCli = engineCandidates.find((candidate) => fs.existsSync(candidate));

  // The spawn contract: this package is plumbing only. The command is handed to the engine CLI of
  // the core this install acquired, with the plugin home in the environment the service uses,
  // and `add` prints the trust line BEFORE the child that installs anything starts.
  const order = [];
  const spawns = [];
  s.deps.env = { MEMDA_REPO_URL: REPO, KEEP: '1' };
  s.deps.warn = (m) => order.push(`warn:${m}`);
  s.deps.runLive = (cmd, args, opts = {}) => { order.push(`run:${cmd}`); spawns.push({ cmd, args, opts }); return { status: 7 }; };
  assert.equal(await main(['plugin', 'add', a, '--dir', dir], s.deps), 7, 'the child exit code is this command exit code');
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].cmd, s.deps.execPath);
  assert.deepEqual(spawns[0].args, [engineCli, 'add', a, '--root', dir, '--yes']);
  // An explicit script approval reaches the engine as its own flag; `--yes` never implies it.
  assert.equal(await main(['plugin', 'add', a, '--dir', dir, '--allow-scripts', 'plug@1.0.0'], s.deps), 7);
  assert.deepEqual(spawns[1].args, [engineCli, 'add', a, '--root', dir, '--yes', '--allow-scripts', 'plug@1.0.0']);
  spawns.length = 1; order.length = 2;
  assert.deepEqual(order, [`warn:${P.TRUST_WARNING}`, `run:${s.deps.execPath}`], 'the trust warning is printed before anything runs');
  assert.deepEqual(spawns[0].opts.env, {
    MEMDA_REPO_URL: REPO, KEEP: '1',
    MEMDA_PLUGINS_CONFIG: path.join(dir, 'plugins', 'config.json'),
    MEMDA_PLUGINS_PATH: path.join(dir, 'plugins'),
  });
  // The caller's cwd is inherited (a relative <spec> is the USER's path, not the install root's),
  // and the installer's own flags never reach the engine.
  assert.equal(spawns[0].opts.cwd, undefined);
  assert.ok(!spawns[0].args.includes('--dir') && !spawns[0].args.includes('--port'));

  assert.equal(await main(['plugin', 'list', '--dir', dir, '--json'], s.deps), 7);
  assert.deepEqual(spawns[1].args, [engineCli, 'list', '--root', dir, '--json'], '--json is the engine CLI flag; --yes is an add acknowledgement');
  assert.equal(await main(['plugin', 'bogus', '--dir', dir], s.deps), 2, 'an unknown verb is a usage error here, before any child');
  assert.equal(spawns.length, 2, 'a usage error spawned nothing');

  // The real child (real node, the installed core's engine; no npm is involved in these verbs), so
  // the verbs are proven end to end on one root — the same files `create-memda start` will read.
  s.deps.execPath = process.execPath;
  s.deps.env = { PATH: process.env.PATH, HOME: s.base };
  s.deps.runLive = (cmd, args, opts = {}) => {
    const r = childProcess.spawnSync(cmd, args, { encoding: 'utf8', ...opts });
    if (r.stdout) s.deps.log(r.stdout.trimEnd());
    if (r.stderr) s.deps.warn(r.stderr.trimEnd());
    return { status: r.error ? 127 : r.status };
  };
  s.calls.logs.length = 0;
  assert.equal(await main(['plugin', 'list', '--dir', dir], s.deps), 0);
  assert.match(s.calls.logs.join('\n'), /installed\s+plug-a/);

  assert.equal(await main(['plugin', 'disable', 'plug-a', '--dir', dir], s.deps), 0, 'disable works with no service running');
  assert.deepEqual(readJson(path.join(dir, 'plugins', 'config.json')).pluginsDisabled, ['plug-a']);
  assert.equal(await main(['plugin', 'enable', 'plug-a', '--dir', dir], s.deps), 0);
  assert.deepEqual(readJson(path.join(dir, 'plugins', 'config.json')).pluginsDisabled, []);

  s.calls.logs.length = 0;
  assert.equal(await main(['plugin', 'settings', 'plug-a', 'demoKey=demo_dev_thin', 'owner=box', '--dir', dir], s.deps), 0);
  assert.match(s.calls.logs.join('\n'), /demoKey: set/);
  assert.match(s.calls.logs.join('\n'), /owner: "box"/);
  const secretsFile = path.join(dir, 'plugins', 'secrets', 'plugins', 'plug-a.json');
  assert.equal(fs.statSync(secretsFile).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(secretsFile, 'utf8')), { demoKey: 'demo_dev_thin' });
  assert.equal(await main(['plugin', 'settings', 'plug-a', 'nope=x', '--dir', dir], s.deps), 1, 'an undeclared setting is refused by the engine');

  assert.equal(await main(['plugin', 'remove', 'plug-a', '--dir', dir], s.deps), 0);
  assert.deepEqual(readJson(path.join(dir, 'plugins', 'config.json')).plugins, []);
  assert.equal(await main(['plugin', 'remove', 'nope', '--dir', dir], s.deps), 1);
  assert.equal(await main(['plugin', 'list', '--dir', path.join(s.base, 'none')], s.deps), 1, 'not an install');
});

test('a core with no engine CLI is refused here, never resolved through this package', async (t) => {
  const s = setup(t);
  const dir = s.layout.root;
  await install(s.deps, { layout: s.layout, flags: { repo: REPO }, repoUrl: REPO });
  // A core old enough to predate the engine: the acquired source is there, its engine is not.
  fs.rmSync(path.join(s.layout.source, SHARED_DIR), { recursive: true, force: true });
  const spawns = [];
  const warnings = [];
  s.deps.runLive = (cmd, args) => { spawns.push([cmd, ...args]); return { status: 0 }; };
  s.deps.warn = (m) => warnings.push(m);
  assert.equal(await main(['plugin', 'list', '--dir', dir], s.deps), 1);
  assert.deepEqual(spawns, [], 'nothing was spawned without an engine');
  assert.equal(await main(['plugin', 'add', 'github:x/y#v1', '--dir', dir], s.deps), 1);
  assert.deepEqual(spawns, []);
});

test('the service env points the plugin host at <root>/plugins (config + bare-name search path)', async (t) => {
  const s = setup(t);
  const env = S.buildServiceEnv({ PATH: '/usr/bin', MEMDA_PLUGINS_CONFIG: '/inherited', MEMDA_PLUGINS_PATH: '/inherited', MEMDA_PLUGINS: '/inherited' }, s.layout, 7600, '/n');
  assert.equal(env.MEMDA_PLUGINS_CONFIG, path.join(s.layout.root, 'plugins', 'config.json'));
  assert.equal(env.MEMDA_PLUGINS_PATH, path.join(s.layout.root, 'plugins'));
  assert.equal(env.MEMDA_PLUGINS, undefined);
  assert.notEqual(path.dirname(env.MEMDA_PLUGINS_CONFIG), s.layout.dataDir);
});

test('uninstall removes plugins/ with the rest of what the installer created', async (t) => {
  const s = setup(t);
  const a = writeFixture(path.join(s.base, 'a'), 'plug-a');
  await install(s.deps, { layout: s.layout, flags: { repo: REPO, plugins: [a] }, repoUrl: REPO });
  await uninstall(s.deps, { layout: s.layout, flags: { yes: true } });
  assert.equal(fs.existsSync(s.layout.pluginsDir), false);
});

test('doctor asks the real plugin host what it loaded, with the installer env (real npm + real host)', async (t) => {
  // The one test that runs real npm (local-path fixtures only, so no network) and the real plugin-host CLI.
  const base = tmpDir(t);
  const layout = L.resolveLayout({ flags: { dir: path.join(base, 'inst') }, env: {}, home: base, cwd: base });
  linkCoreInto(layout.source);
  const good = writeFixture(path.join(base, 'good'), 'real-good');
  const tooNew = writeFixture(path.join(base, 'new'), 'real-new', { apiVersion: 99 });
  // The engine runs the host's rule on the PACKED package.json, which has no module export, so this
  // fixture passes the install-time check and only the host (which does require the module) refuses
  // it. That keeps this test able to check BOTH sides through one real host.
  const mismatch = writeFixture(path.join(base, 'mismatch'), 'real-mismatch');
  fs.writeFileSync(path.join(mismatch, 'index.js'), 'module.exports = { id: "real-mismatch", apiVersion: 2, activate() {} };\n');
  const { deps } = fakeDeps();
  deps.env = { PATH: process.env.PATH, HOME: base };
  deps.execPath = process.execPath;
  deps.run = (cmd, args, opts = {}) => {
    const r = childProcess.spawnSync(cmd, args, { encoding: 'utf8', timeout: 60_000, ...opts });
    return { status: r.error ? 127 : r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
  };
  deps.runLive = (cmd, args, opts = {}) => {
    const r = childProcess.spawnSync(cmd, args, { stdio: 'pipe', env: { ...process.env, HOME: base }, ...opts });
    return { status: r.error ? 127 : r.status };
  };
  deps.log = () => {};
  deps.warn = () => {};
  const results = P.addPlugins(deps, { layout, specs: [good, tooNew, mismatch], cwd: base });
  // A plugin targeting a newer API version than this host is refused BEFORE it is
  // installed, with the host's own code and message, and its files never reach node_modules.
  const refused = results[1];
  assert.equal(refused.status, 'failed');
  assert.equal(refused.code, 'plugin_api_version_too_new');
  assert.match(refused.error, /targets apiVersion 99, which is newer than this host supports \(up to 1\)/);
  assert.equal(fs.existsSync(path.join(layout.pluginsDir, 'node_modules', 'real-new')), false, 'a refused plugin was unpacked anyway');
  assert.deepEqual(results.map((r) => r.status), ['installed', 'failed', 'installed']);
  assert.deepEqual(readJson(path.join(layout.pluginsDir, 'config.json')).plugins, ['real-good', 'real-mismatch']);
  // the real source tree is this repo: an installed checkout has packages/shared/plugin-host
  // (memda-oss layout); in tools, whose plugin host is packages/shared/plugin-host, give the check that
  // layout through a symlinked view
  layout.source = repoSourceWithPackagesLayout(base);
  const checks = P.pluginChecks(deps, layout);
  assert.ok(checks.some((c) => c.level === 'ok' && /real-good: active/.test(c.message)), JSON.stringify(checks));
  assert.ok(
    checks.some((c) => c.level === 'warn' && /real-mismatch: failed.*module exports apiVersion 2 but package.json memda.apiVersion is 1/.test(c.message)),
    JSON.stringify(checks),
  );
});

test('doctor finds the plugin host in a tools layout (packages/shared/plugin-host, no packages/)', async (t) => {
  const s = setup(t);
  linkCoreInto(s.layout.source); // no install ran here, so put the core in the source by hand
  P.addPlugins(s.deps, { layout: s.layout, specs: ['github:x/y#v1'] });
  s.layout.source = repoSourceWithToolsLayout(s.base);
  assert.equal(fs.existsSync(path.join(s.layout.source, 'packages')), false, 'fixture must have no packages/ view');
  const inner = s.deps.run;
  const ran = [];
  s.deps.run = (cmd, args, opts) => {
    ran.push(args);
    if (Array.isArray(args) && args[1] === 'status') {
      return { status: 0, stdout: JSON.stringify({ plugins: [{ id: 'tools-plug', status: 'active', version: '1.2.3' }] }) };
    }
    return inner(cmd, args, opts);
  };
  const checks = P.pluginChecks(s.deps, s.layout);
  const statusCall = ran.find((args) => args[1] === 'status');
  assert.ok(statusCall, 'the plugin host was never asked for status');
  assert.equal(statusCall[0], path.join(s.layout.source, SHARED_NAME, 'plugin-host', 'cli.js'), 'probed the tools-layout path');
  assert.ok(checks.some((c) => c.level === 'ok' && /tools-plug 1\.2\.3: active/.test(c.message)), JSON.stringify(checks));
});

test('with no plugin host cli.js, doctor warns once and names both tried paths', async (t) => {
  const s = setup(t);
  linkCoreInto(s.layout.source); // the record is written through the engine, which the core provides
  P.addPlugins(s.deps, { layout: s.layout, specs: ['github:x/y#v1'] });
  // A core WITH the engine (so the installer itself works) but no plugin host to ask.
  s.layout.source = repoSourceWithEngineOnly(s.base);
  const checks = P.pluginChecks(s.deps, s.layout);
  const warns = checks.filter((c) => c.level === 'warn' && /could not find the plugin host to ask what it loaded/.test(c.message));
  assert.equal(warns.length, 1, JSON.stringify(checks));
  // The doctor's two probe paths are fixed (tools packages/shared/, packaged packages/shared/) in any layout.
  assert.ok(warns[0].hint.includes(path.join(s.layout.source, SHARED_NAME, 'plugin-host', 'cli.js')), warns[0].hint);
  assert.ok(warns[0].hint.includes(path.join(s.layout.source, 'packages', SHARED_NAME, 'plugin-host', 'cli.js')), warns[0].hint);
});

test('a core with no plugin engine is reported, never resolved through this package', async (t) => {
  const s = setup(t);
  // A core old enough to predate the engine: source/ exists but holds no plugin-install/.
  const bare = path.join(s.base, 'bare-source');
  fs.mkdirSync(bare, { recursive: true });
  s.layout.source = bare;
  // The engine's candidates are fixed (lib/plugins.js ENGINE_IN_CORE): the tools tree's packages/shared/ and the
  // packaged tree's packages/shared/, whichever layout this test itself runs in.
  const expected = new RegExp(
    `^the installed core at ${bare.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} has no plugin engine `
      + `\\(looked for ${path.join(bare, SHARED_NAME, 'plugin-install', 'index.js').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} `
      + `and ${path.join(bare, 'packages', SHARED_NAME, 'plugin-install', 'index.js').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\); run create-memda update$`,
  );
  // The engine came from the installed core, so there is nothing in this package to fall back to.
  for (const call of [
    () => P.addPlugins(s.deps, { layout: s.layout, specs: ['github:x/y#v1'] }),
    () => P.updatePlugins(s.deps, { layout: s.layout }),
    () => P.removePlugin(s.deps, { layout: s.layout, name: 'anything' }),
    () => P.listPlugins(s.layout),
  ]) {
    let thrown = null;
    try { call(); } catch (e) { thrown = e; }
    assert.ok(thrown, 'the command refused to run without an engine');
    assert.ok(thrown instanceof L.InstallError, `installer InstallError, got ${thrown && thrown.name}`);
    assert.equal(thrown.code, 'plugin_engine_missing');
    assert.match(thrown.message, expected);
  }
  assert.deepEqual(s.installs, [], 'nothing was installed without an engine');
  // doctor reports, never throws: one warn, the same message and next step.
  const checks = P.pluginChecks(s.deps, s.layout);
  assert.equal(checks.length, 1, JSON.stringify(checks));
  assert.equal(checks[0].level, 'warn');
  assert.match(checks[0].message, expected);
});

test('a failed update of an already-installed plugin keeps it loaded (previous record + lastUpdateError); a never-installed one stays out', async (t) => {
  const s = setup(t);
  const warnings = [];
  s.deps.warn = (m) => warnings.push(m);
  const cfgFile = path.join(s.layout.pluginsDir, 'config.json');
  linkCoreInto(s.layout.source); // no install ran here, so put the core in the source by hand
  P.addPlugins(s.deps, { layout: s.layout, specs: ['github:x/flip#v1'] });
  assert.deepEqual(readJson(cfgFile).plugins, ['flip']);
  // npm now fails for everything (and one never-installed spec is recorded alongside)
  P.addPlugins(s.deps, { layout: s.layout, specs: ['bad:never'] });
  const npm = s.deps.runLive;
  s.deps.runLive = (cmd, args, opts) => (cmd === 'npm' && args[0] === 'install' ? { status: 1 } : npm(cmd, args, opts));
  // An update only runs npm install when the packed integrity differs from the recorded one, so
  // simulate the tag moving (`github:x/flip#v1` now resolves to 2.0.0) to reach the failing install.
  s.versions.set('github:x/flip#v1', '2.0.0');
  const results = P.updatePlugins(s.deps, { layout: s.layout });
  const flip = results.find((e) => e.name === 'flip');
  assert.equal(flip.status, 'installed', 'previous installed record kept');
  assert.match(flip.lastUpdateError, /npm install flip exited with 1/);
  assert.deepEqual(readJson(cfgFile).plugins, ['flip'], 'still in the host config; the never-installed spec is not');
  assert.ok(fs.existsSync(path.join(s.layout.pluginsDir, 'node_modules', 'flip', 'package.json')));
  assert.match(P.formatPluginList(P.listPlugins(s.layout)), /installed {2}flip .*update failed; previous version still active/);
  const checks = P.pluginChecks(s.deps, s.layout);
  assert.ok(checks.some((c) => c.level === 'warn' && /plugin flip: update failed; previous version still active/.test(c.message)));
  // a later successful update clears the note
  s.deps.runLive = npm;
  const again = P.updatePlugins(s.deps, { layout: s.layout });
  assert.equal(again.find((e) => e.name === 'flip').lastUpdateError, undefined);
});

// ---------------------------------------------------------------------------
// Safe removal of a plugin that owns runtime state
// ---------------------------------------------------------------------------
//
// A plugin that owns a service declares `memda.cleanup: true` in its installed
// package.json and exports `prepareRemoval({dataDir, execPath})`. `plugin
// remove` runs that export in a short, separate Node process (never an
// in-process require) and refuses the removal -- keeping the manifest, the host
// config and the npm files -- until it exits 0. A plugin that declares nothing
// is removed exactly as before.

// Install a fixture through the real install path: the fake npm brings the
// package's own package.json (and entry) into node_modules, so `installOne`
// records `cleanupRequired` from what the package actually declares.
function installPlugin(s, name, opts = {}) {
  const spec = writeFixture(path.join(s.base, name), name, opts);
  assert.equal(firstStatus(P.addPlugins(s.deps, { layout: s.layout, specs: [spec], cwd: s.base })), 'installed');
  const entry = path.join(s.layout.pluginsDir, 'node_modules', name, opts.main || 'index.js');
  return { spec, entry };
}

function firstStatus(results) {
  return results[0] && results[0].status;
}

// Tamper with what npm left behind (a record whose files moved or are unusable).
function installFixture(s, name, { cleanup, main = 'index.js', contents } = {}) {
  const dir = path.join(s.layout.pluginsDir, 'node_modules', name);
  fs.mkdirSync(dir, { recursive: true });
  const memda = cleanup === undefined ? { apiVersion: 1 } : { apiVersion: 1, cleanup };
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', main, memda }));
  fs.writeFileSync(
    path.join(dir, 'index.js'),
    contents || 'module.exports = { id: "x", apiVersion: 1, prepareRemoval: async () => ({ ok: true }) };\n',
  );
  return path.join(dir, main);
}

// A manifest written by hand, for the records a current install would never
// produce (a legacy entry, a tampered name).
function writeManifest(s, plugins) {
  fs.writeFileSync(path.join(s.layout.pluginsDir, 'memda-plugins.json'), JSON.stringify({ schema: 1, plugins }));
}

// The cleanup process is replaced by a lookup table keyed by the entry path it
// was handed; the recorded call is the evidence that the driver ran separately,
// with the documented payload, and nothing in-process.
function withFakeCleanup(deps, behaviors) {
  const calls = [];
  const inner = deps.run;
  deps.run = (cmd, args, opts = {}) => {
    if (Array.isArray(args) && args[0] === '-e' && args[1] === E.CLEANUP_DRIVER) {
      const entry = args[2];
      calls.push({ cmd, entry, payload: JSON.parse(args[3]), cwd: opts.cwd });
      const behavior = behaviors.get(entry) || { status: 0, stdout: '{"ok":true}\n' };
      return { status: behavior.status, stdout: behavior.stdout || '', stderr: behavior.stderr || '' };
    }
    return inner(cmd, args, opts);
  };
  return calls;
}

test('plugin remove runs the installed prepareRemoval out of process, then uninstalls', async (t) => {
  const s = setup(t);
  const dir = s.layout.root;
  assert.equal(await main(['install', dir, '--port', '7600', '--ref', TEST_TAG, '--commit', TEST_COMMIT], s.deps), 0);
  const { entry } = installPlugin(s, 'plug-clean', { cleanup: true });
  assert.equal(P.listPlugins(s.layout)[0].cleanupRequired, true, 'the install did not record the cleanup declaration');
  assert.equal(entry, path.join(s.layout.pluginsDir, 'node_modules', 'plug-clean', 'index.js'));

  const calls = withFakeCleanup(s.deps, new Map([[entry, { status: 0, stdout: '{"ok":true,"stopped":true}\n' }]]));
  const removed = P.removePlugin(s.deps, { layout: s.layout, target: 'plug-clean' });

  assert.equal(calls.length, 1, 'the cleanup process did not run exactly once');
  assert.equal(calls[0].cmd, s.deps.execPath, 'cleanup did not run under the pinned Node');
  assert.equal(calls[0].entry, entry, 'cleanup was not pointed at the installed entry');
  assert.deepEqual(calls[0].payload, { dataDir: s.layout.dataDir, execPath: s.deps.execPath });
  assert.equal(calls[0].cwd, s.layout.pluginsDir);
  assert.deepEqual(removed.cleanup, { ok: true, stopped: true });

  assert.deepEqual(P.listPlugins(s.layout).map((e) => e.name), [], 'the manifest still lists the removed plugin');
  assert.deepEqual(readJson(path.join(dir, 'plugins', 'config.json')).plugins, []);
  assert.ok(s.installs.some(([verb, name]) => verb === 'uninstall' && name === 'plug-clean'), 'npm uninstall was not run');
  assert.equal(fs.existsSync(path.join(s.layout.pluginsDir, 'node_modules', 'plug-clean')), false);
  // The tarball the record owned goes with it (npm dropped the dependency), and nothing else does.
  assert.equal(fs.existsSync(path.join(s.layout.pluginsDir, '.store', 'plug-clean-1.0.0.tgz')), false, 'the removed plugin tarball was left in the store');
});

test('a declared cleanup that fails refuses the removal and keeps manifest, config and npm files', async (t) => {
  const s = setup(t);
  const dir = s.layout.root;
  assert.equal(await main(['install', dir, '--port', '7600', '--ref', TEST_TAG, '--commit', TEST_COMMIT], s.deps), 0);
  const { entry } = installPlugin(s, 'plug-stuck', { cleanup: true });

  // Exit 4 is how the driver reports "the plugin said it could not clean up";
  // exit 3 is "memda.cleanup is declared but nothing is exported".
  const calls = withFakeCleanup(
    s.deps,
    new Map([[entry, { status: 4, stderr: 'warning: extra output\nservice still running (pid 4242)\n' }]]),
  );

  assert.throws(
    () => P.removePlugin(s.deps, { layout: s.layout, target: 'plug-stuck' }),
    (err) => {
      assert.equal(err.code, 'plugin_cleanup_needed');
      assert.match(err.message, /plugin plug-stuck needs cleanup before it can be removed: service still running \(pid 4242\)/);
      assert.match(err.message, /plugin remove plug-stuck/);
      return true;
    },
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(P.listPlugins(s.layout).map((e) => e.name), ['plug-stuck'], 'the manifest dropped a plugin that was never cleaned up');
  assert.deepEqual(readJson(path.join(dir, 'plugins', 'config.json')).plugins, ['plug-stuck'], 'the host config dropped it');
  assert.ok(fs.existsSync(path.join(s.layout.pluginsDir, 'node_modules', 'plug-stuck', 'package.json')), 'the npm files were removed');
  assert.ok(!s.installs.some(([verb]) => verb === 'uninstall'), 'npm uninstall ran despite the cleanup failure');
  // A refused removal keeps the record AND the tarball it owns -- the package.json dependency
  // still names it, so deleting it here would break that project's next install.
  assert.ok(fs.existsSync(path.join(s.layout.pluginsDir, '.store', 'plug-stuck-1.0.0.tgz')), 'a refused removal deleted the plugin tarball');

  // The CLI reports it as a failed command, not a silent success. It runs the verb in
  // the installed core's engine CLI, so the refusal reaches the caller as THAT child's exit code
  // (the spawn contract itself is pinned in the test above); a child that refused exits non-zero.
  const cliRuns = [];
  const cliLive = s.deps.runLive;
  s.deps.runLive = (cmd, args, opts = {}) => { cliRuns.push({ cmd, args, opts }); return { status: 1 }; };
  assert.equal(await main(['plugin', 'remove', 'plug-stuck', '--dir', dir], s.deps), 1);
  assert.equal(cliRuns.length, 1, 'the CLI is plumbing: one child, and its exit code is the command exit code');
  s.deps.runLive = cliLive;

  // A declared cleanup with no export fails closed, the same way.
  const noExport = withFakeCleanup(s.deps, new Map([[entry, { status: 3, stderr: 'the installed plugin exports no prepareRemoval\n' }]]));
  assert.throws(() => P.removePlugin(s.deps, { layout: s.layout, target: 'plug-stuck' }), /exports no prepareRemoval/);
  assert.equal(noExport.length, 1);

  // A hook that exits 0 but reports {ok:false} is not "done" either.
  const reported = withFakeCleanup(
    s.deps,
    new Map([[entry, { status: 0, stdout: '{"ok":false,"error":"tunnel still open"}\n' }]]),
  );
  assert.throws(
    () => P.removePlugin(s.deps, { layout: s.layout, target: 'plug-stuck' }),
    /tunnel still open/,
  );
  assert.equal(reported.length, 1);
  assert.deepEqual(P.listPlugins(s.layout).map((e) => e.name), ['plug-stuck']);
  assert.ok(fs.existsSync(path.join(s.layout.pluginsDir, 'node_modules', 'plug-stuck', 'package.json')));

  // An update in between still works and never runs cleanup: update is not removal.
  const beforeUpdate = reported.length;
  P.updatePlugins(s.deps, { layout: s.layout });
  assert.equal(reported.length, beforeUpdate, 'update ran the removal cleanup');
  assert.deepEqual(P.listPlugins(s.layout).map((e) => e.name), ['plug-stuck']);
  assert.equal(P.listPlugins(s.layout)[0].cleanupRequired, true, 'an update dropped the cleanup declaration');

  // A SUCCESSFUL update whose fresh metadata no longer declares cleanup keeps the
  // record too: only a completed removal clears it, never a version bump.
  fs.writeFileSync(
    path.join(s.base, 'plug-stuck', 'package.json'),
    JSON.stringify({ name: 'plug-stuck', version: '2.0.0', main: 'index.js', memda: { apiVersion: 1 } }),
  );
  P.updatePlugins(s.deps, { layout: s.layout });
  assert.equal(E.resolveInstalledPlugin(s.layout, 'plug-stuck').cleanup, false, 'the fixture still declares cleanup');
  assert.equal(P.listPlugins(s.layout)[0].cleanupRequired, true, 'a successful update dropped the cleanup declaration');

  // ... and a FAILED update keeps the previous record with its declaration. A fresh upstream
  // revision (3.0.0) is what makes the update install at all: an unchanged integrity skips npm.
  fs.writeFileSync(
    path.join(s.base, 'plug-stuck', 'package.json'),
    JSON.stringify({ name: 'plug-stuck', version: '3.0.0', main: 'index.js', memda: { apiVersion: 1 } }),
  );
  const live = s.deps.runLive;
  s.deps.runLive = (cmd, args, opts) => (cmd === 'npm' && args[0] === 'install' ? { status: 1 } : live(cmd, args, opts));
  const failedUpdate = P.updatePlugins(s.deps, { layout: s.layout });
  s.deps.runLive = live;
  assert.equal(failedUpdate[0].status, 'installed', 'the previous copy was not kept');
  assert.equal(failedUpdate[0].cleanupRequired, true, 'a failed update dropped the cleanup declaration');
  assert.equal(P.listPlugins(s.layout)[0].cleanupRequired, true);

  // UNREADABLE fresh metadata is the same answer as "no declaration": kept.
  fs.writeFileSync(path.join(s.layout.pluginsDir, 'node_modules', 'plug-stuck', 'package.json'), '{not json');
  assert.equal(E.installedCleanupDeclared(s.layout, 'plug-stuck'), null);
  P.updatePlugins(s.deps, { layout: s.layout });
  assert.equal(P.listPlugins(s.layout)[0].cleanupRequired, true, 'unreadable metadata dropped the cleanup declaration');
});

test('a declared cleanup whose files are gone is refused, while a legacy record is removed as before', async (t) => {
  const s = setup(t);
  const dir = s.layout.root;
  assert.equal(await main(['install', dir, '--port', '7600', '--ref', TEST_TAG, '--commit', TEST_COMMIT], s.deps), 0);

  // 1. Declared at install time, files missing now: we cannot run the hook, so we
  //    cannot claim the service is gone. Refuse and keep the record.
  installPlugin(s, 'plug-declared', { cleanup: true });
  assert.equal(P.listPlugins(s.layout)[0].cleanupRequired, true);
  fs.rmSync(path.join(s.layout.pluginsDir, 'node_modules', 'plug-declared'), { recursive: true, force: true });
  const missingCalls = withFakeCleanup(s.deps, new Map());
  assert.throws(
    () => P.removePlugin(s.deps, { layout: s.layout, target: 'plug-declared' }),
    (err) => {
      assert.equal(err.code, 'plugin_cleanup_needed');
      assert.match(err.message, /is not installed/);
      assert.match(err.message, /recorded as requiring cleanup/);
      return true;
    },
  );
  assert.equal(missingCalls.length, 0, 'a hook that cannot exist was still invoked');
  assert.deepEqual(P.listPlugins(s.layout).map((e) => e.name), ['plug-declared'], 'the record was dropped');
  assert.deepEqual(readJson(path.join(dir, 'plugins', 'config.json')).plugins, ['plug-declared'], 'the host config dropped it');

  // 2. A name a manifest can only get by hand is refused whatever the record
  //    says -- with the cleanup flag and without it -- before any path join,
  //    any npm call and any hook. That is the only way it can never reach
  //    `npm uninstall <name>` as an operand.
  writeManifest(s, [
    { spec: 'x', name: '../../../etc', status: 'installed', at: '2026-11-07T00:00:00.000Z', cleanupRequired: true },
    { spec: 'y', name: '../legacy-escape', status: 'installed', at: '2026-11-07T00:00:00.000Z' },
    { spec: 'z', name: '@bad/../name', status: 'installed', at: '2026-11-07T00:00:00.000Z' },
  ]);
  const traversal = withFakeCleanup(s.deps, new Map());
  const uninstallsBefore = s.installs.length;
  for (const target of ['../../../etc', '../legacy-escape', '@bad/../name']) {
    assert.throws(
      () => P.removePlugin(s.deps, { layout: s.layout, target }),
      (err) => {
        assert.equal(err.code, 'plugin_record_invalid', target);
        assert.match(err.message, /is not a valid package name/);
        return true;
      },
      target,
    );
  }
  assert.equal(traversal.length, 0, 'an invalid name reached the cleanup process');
  assert.equal(s.installs.length, uninstallsBefore, 'an invalid name reached npm');
  assert.deepEqual(P.listPlugins(s.layout).map((e) => e.name), ['../../../etc', '../legacy-escape', '@bad/../name'], 'an invalid record was dropped');
  assert.equal(E.resolveInstalledPlugin(s.layout, '../legacy-escape').ok, false);

  // ... and the valid record alongside them is untouched.
  writeManifest(s, [
    { spec: 'x', name: 'plug-declared', status: 'installed', at: '2026-11-07T00:00:00.000Z' },
  ]);
  assert.deepEqual(P.listPlugins(s.layout).map((e) => e.name), ['plug-declared']);

  // 3. A legacy record (no flag) whose files are gone is still removable, and so
  //    is a legacy record whose installed metadata is unreadable: unrecorded
  //    means nothing is known to be running, so nothing is refused.
  writeManifest(s, [
    { spec: '/somewhere/plug-legacy', name: 'plug-legacy', status: 'installed', at: '2026-11-07T00:00:00.000Z' },
    { spec: '/somewhere/plug-odd', name: 'plug-odd', status: 'installed', at: '2026-11-07T00:00:00.000Z' },
  ]);
  fs.mkdirSync(path.join(s.layout.pluginsDir, 'node_modules', 'plug-odd'), { recursive: true });
  fs.writeFileSync(path.join(s.layout.pluginsDir, 'node_modules', 'plug-odd', 'package.json'), '{not json');
  assert.equal(P.removePlugin(s.deps, { layout: s.layout, target: 'plug-legacy' }).name, 'plug-legacy');
  assert.equal(P.removePlugin(s.deps, { layout: s.layout, target: 'plug-odd' }).name, 'plug-odd');
  assert.deepEqual(P.listPlugins(s.layout), []);
});

test('a plugin that declares no cleanup, or an unusable record, is handled without a vendor branch', async (t) => {
  const s = setup(t);
  const dir = s.layout.root;
  assert.equal(await main(['install', dir, '--port', '7600', '--ref', TEST_TAG, '--commit', TEST_COMMIT], s.deps), 0);

  // 1. No declaration: removal is exactly what it was before this change.
  installPlugin(s, 'plug-plain', {});
  const [plainRecord] = P.listPlugins(s.layout);
  assert.equal(plainRecord.cleanupRequired, undefined, 'a non-participating plugin was recorded as participating');
  const calls = withFakeCleanup(s.deps, new Map());
  assert.equal(P.removePlugin(s.deps, { layout: s.layout, target: 'plug-plain' }).cleanup, undefined);
  assert.equal(calls.length, 0, 'a plugin with no cleanup declaration ran a cleanup process');
  assert.ok(s.installs.some(([verb, name]) => verb === 'uninstall' && name === 'plug-plain'));

  // 2. Declared, but the entry escapes its OWN package (while staying inside
  //    <root>/plugins): the record is broken, not an instruction to run another
  //    package's code.
  const escape = installPlugin(s, 'plug-escape', { cleanup: true, main: '../plug-plain/index.js' });
  assert.equal(escape.entry, path.join(s.layout.pluginsDir, 'node_modules', 'plug-plain', 'index.js'));
  assert.ok(escape.entry.startsWith(path.join(s.layout.pluginsDir, 'node_modules')), 'fixture escaped the plugins dir, not just its package');
  const escapeCalls = withFakeCleanup(s.deps, new Map());
  assert.throws(
    () => P.removePlugin(s.deps, { layout: s.layout, target: 'plug-escape' }),
    /points its entry outside its own package/,
  );
  assert.equal(escapeCalls.length, 0, 'an entry outside its own package was executed');
  assert.deepEqual(P.listPlugins(s.layout).map((e) => e.name).sort(), ['plug-escape'], 'an unusable record lost its files');
  assert.ok(fs.existsSync(path.join(s.layout.pluginsDir, 'node_modules', 'plug-escape', 'package.json')));
  assert.equal(E.resolveInstalledPlugin(s.layout, '../../../etc').ok, false);

  // 3. Declared, inside its own package, but the entry file is missing.
  writeManifest(s, [
    { spec: 'z', name: 'plug-nofile', status: 'installed', at: '2026-11-07T00:00:00.000Z', cleanupRequired: true },
  ]);
  fs.mkdirSync(path.join(s.layout.pluginsDir, 'node_modules', 'plug-nofile'), { recursive: true });
  fs.writeFileSync(
    path.join(s.layout.pluginsDir, 'node_modules', 'plug-nofile', 'package.json'),
    JSON.stringify({ name: 'plug-nofile', main: 'index.js', memda: { cleanup: true } }),
  );
  assert.equal(E.resolveInstalledPlugin(s.layout, 'plug-nofile').ok, false);
  assert.match(E.resolveInstalledPlugin(s.layout, 'plug-nofile').error, /has no entry file/);
  assert.throws(() => P.removePlugin(s.deps, { layout: s.layout, target: 'plug-nofile' }), /has no entry file/);

  // 4. The manifest flag wins over what the installed metadata happens to say:
  //    a package that stopped declaring cleanup is still asked to clean up.
  const flagged = installPlugin(s, 'plug-flagged', { cleanup: true });
  fs.writeFileSync(
    path.join(s.layout.pluginsDir, 'node_modules', 'plug-flagged', 'package.json'),
    JSON.stringify({ name: 'plug-flagged', version: '2.0.0', main: 'index.js', memda: { apiVersion: 1 } }),
  );
  assert.equal(E.resolveInstalledPlugin(s.layout, 'plug-flagged').cleanup, false);
  const flagCalls = withFakeCleanup(s.deps, new Map([[flagged.entry, { status: 4, stderr: 'service still running\n' }]]));
  assert.throws(() => P.removePlugin(s.deps, { layout: s.layout, target: 'plug-flagged' }), /service still running/);
  assert.equal(flagCalls.length, 1, 'the recorded declaration did not drive the cleanup');
});

test('doctor points at the restart and the version decision, not just the symptom', async (t) => {
  const s = setup(t);
  const dir = s.layout.root;
  assert.equal(await main(['install', dir, '--port', '7600', '--ref', TEST_TAG, '--commit', TEST_COMMIT], s.deps), 0);
  P.addPlugins(s.deps, { layout: s.layout, specs: ['github:x/y#v1'] });
  // The probe is the plugin host's own `status` command; the fake `run` answers
  // it with the one state this test is about: a plugin the host refuses.
  s.layout.source = repoSourceWithPackagesLayout(s.base);
  const inner = s.deps.run;
  s.deps.run = (cmd, args, opts) => {
    if (Array.isArray(args) && args[1] === 'status') {
      return {
        status: 0,
        stdout: JSON.stringify({ plugins: [{ id: 'plug-x', status: 'failed', error: 'requires api 99 (this host supports 1)' }] }),
      };
    }
    return inner(cmd, args, opts);
  };
  const checks = P.pluginChecks(s.deps, s.layout);
  const warn = checks.find((c) => c.level === 'warn' && /plugin plug-x/.test(c.message));
  assert.ok(warn, JSON.stringify(checks));
  assert.match(warn.message, /failed \(requires api 99/);
  assert.match(warn.hint, /restart the CTM service and reload open app pages/);
  assert.match(warn.hint, /unsupported feature or API version/);
});
