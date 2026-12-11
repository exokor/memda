'use strict';

// The trust tier an `add` records and enforces. The tier is the operator's
// statement about how far they will rely on the artifact, so it is enforced BEFORE the artifact lands
// (`pinned` needs a resolved integrity; `verified` only audits a registry spec) and AFTER it lands
// (`verified` runs `npm audit signatures`, and a failure rolls the files back). Every entry records
// its tier, so `list`/`doctor` show the same promise and a later `update` re-applies it.
//
// Hermetic: the fake npm writes real tarballs, `npm audit signatures` is INJECTED (`deps.runAudit`), and
// nothing reads the real HOME, the network or a registry. The CLI is spawned for its usage contract:
// @test-inputs: ../plugin-install/cli.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const engine = require('../plugin-install');
const { TRUST_TIERS, DEFAULT_TRUST, normalizeTrust, isRegistrySpec } = require('../plugin-install/trust');

const CLI = path.join(__dirname, '..', 'plugin-install', 'cli.js');

function tmpDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-install-trust-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function layoutFor(base) {
  const root = path.join(base, 'inst');
  return { root, pluginsDir: path.join(root, 'plugins'), source: path.join(root, 'source') };
}

function writeFixture(dir, name, pkg = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', main: 'index.js', memda: { apiVersion: 1 }, ...pkg }));
  fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = { apiVersion: 1, activate() {} };\n');
  return dir;
}

const digest = (algo, text) => crypto.createHash(algo).update(text).digest(algo === 'sha512' ? 'base64' : 'hex');

// The fake npm (the shape packages/shared/tests/plugin-install.test.js uses). `noIntegrity` makes
// `npm pack` report neither `integrity` nor `shasum`, which is the unpinnable case: a pinned install has
// nothing to pin to.
function trustDeps(t, layout, { noIntegrity = false, env = {}, home } = {}) {
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-install-trust-npm-')));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const packed = new Map();
  const installs = [];

  const pack = (dest, spec) => {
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
    const info = { id: `${pkg.name}@${pkg.version}`, name: pkg.name, version: pkg.version, filename, size: 1, unpackedSize: 0, files: [], entryCount: 1, bundled: [] };
    if (!noIntegrity) {
      info.integrity = `sha512-${digest('sha512', text)}`;
      info.shasum = digest('sha1', text);
    }
    return info;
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
      if (cmd === 'tar') {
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

const manifestOf = (layout) => JSON.parse(fs.readFileSync(engine.pluginPaths(layout).manifest, 'utf8'));

// ── `pinned` (the default) needs a resolved integrity ─────────────────────────────────────

test('a pinned install that resolves no integrity is refused trust_integrity_missing, nothing installed', (t) => {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  const { deps } = trustDeps(t, layout, { noIntegrity: true });
  const fixture = writeFixture(path.join(base, 'acme'), 'acme-plugin');

  const [entry] = engine.addPlugins(deps, { layout, specs: [fixture], cwd: base });

  assert.equal(entry.status, 'failed');
  assert.equal(entry.code, 'trust_integrity_missing');
  assert.match(entry.error, /integrity hash/);
  assert.equal(fs.existsSync(path.join(layout.pluginsDir, 'node_modules', 'acme-plugin')), false, 'a refused package was installed');
  assert.deepEqual(storeListing(layout), [], 'a refused package left its tarball in the store');
  assert.equal(manifestOf(layout).plugins[0].status, 'failed', 'the record must show the failed promise');
});

test('the default tier is pinned; an invalid --trust value is trust_invalid and writes nothing', (t) => {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  const { deps } = trustDeps(t, layout, { noIntegrity: true });
  const fixture = writeFixture(path.join(base, 'acme'), 'acme-plugin');
  assert.equal(DEFAULT_TRUST, 'pinned');
  assert.deepEqual(TRUST_TIERS, ['owner', 'pinned', 'verified']);

  assert.throws(
    () => engine.addPlugins(deps, { layout, specs: [fixture], cwd: base, trust: 'nonsense' }),
    (e) => e.code === 'trust_invalid' && /trust tier must be one of owner, pinned, verified/.test(e.message),
  );
  assert.equal(fs.existsSync(engine.pluginPaths(layout).manifest), false, 'an invalid tier wrote the manifest');

  // The same explicit `pinned` is the default: it refuses the integrity-less artifact too.
  const [explicit] = engine.addPlugins(deps, { layout, specs: [fixture], cwd: base, trust: 'pinned' });
  assert.equal(explicit.code, 'trust_integrity_missing');
});

test('--trust owner skips the integrity rule and records the owner tier', (t) => {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  const { deps } = trustDeps(t, layout, { noIntegrity: true });
  const fixture = writeFixture(path.join(base, 'acme'), 'acme-plugin');

  const [entry] = engine.addPlugins(deps, { layout, specs: [fixture], cwd: base, trust: 'owner' });

  assert.equal(entry.status, 'installed', entry.error);
  assert.equal(entry.trust, 'owner');
  assert.equal(entry.integrity, null, 'owner accepts an artifact with no integrity');
  assert.equal(manifestOf(layout).plugins[0].trust, 'owner');
});

test('a normal install records trust pinned in the manifest, and `list` shows the tier', (t) => {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  const { deps } = trustDeps(t, layout);
  const fixture = writeFixture(path.join(base, 'acme'), 'acme-plugin');

  const [entry] = engine.addPlugins(deps, { layout, specs: [fixture], cwd: base });

  assert.equal(entry.status, 'installed', entry.error);
  assert.equal(entry.trust, 'pinned');
  assert.equal(manifestOf(layout).plugins[0].trust, 'pinned');
  assert.match(engine.formatPluginList(engine.listPlugins(layout, fs)), /\[trust: pinned\]/);
  // A legacy entry with no recorded tier is shown as the pinned default.
  assert.match(engine.formatPluginList([{ status: 'installed', name: 'legacy', spec: 'legacy' }]), /\[trust: pinned\]/);
});

// ── `verified` runs npm audit signatures and rolls back on failure ────────────────────────

test('--trust verified with a failing `npm audit signatures` is refused with npm output and rolled back', (t) => {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  const { deps } = trustDeps(t, layout);
  deps.runAudit = (cmd, args, opts) => {
    assert.equal(cmd, 'npm');
    assert.deepEqual(args, ['audit', 'signatures']);
    assert.equal(opts.cwd, layout.pluginsDir, 'the audit must run in the plugins project');
    return { status: 1, stdout: 'npm error audit signatures failed: bad signature for acme-plugin\n', stderr: '' };
  };

  const [entry] = engine.addPlugins(deps, { layout, specs: ['acme-plugin'], cwd: base, trust: 'verified' });

  assert.equal(entry.status, 'failed');
  assert.equal(entry.code, 'trust_signatures_failed');
  assert.match(entry.error, /bad signature for acme-plugin/, "npm's own output must be in the refusal");
  assert.equal(fs.existsSync(path.join(layout.pluginsDir, 'node_modules', 'acme-plugin')), false, 'the refused package was left installed');
  assert.deepEqual(storeListing(layout), [], 'the store kept the refused tarball');
  assert.equal(manifestOf(layout).plugins[0].status, 'failed');
  // The project dependency npm recorded for the install is gone too.
  const project = JSON.parse(fs.readFileSync(path.join(layout.pluginsDir, 'package.json'), 'utf8'));
  assert.equal(Object.prototype.hasOwnProperty.call(project.dependencies || {}, 'acme-plugin'), false);
});

test('--trust verified installs, records the tier, and audits exactly once', (t) => {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  const { deps } = trustDeps(t, layout);
  let audits = 0;
  deps.runAudit = () => { audits += 1; return { status: 0, stdout: 'verified 1 package', stderr: '' }; };

  const [entry] = engine.addPlugins(deps, { layout, specs: ['acme-plugin'], cwd: base, trust: 'verified' });

  assert.equal(entry.status, 'installed', entry.error);
  assert.equal(entry.trust, 'verified');
  assert.equal(audits, 1);
  assert.equal(manifestOf(layout).plugins[0].trust, 'verified');
  assert.match(engine.formatPluginList(engine.listPlugins(layout, fs)), /\[trust: verified\]/);
});

test('--trust verified refuses a non-registry spec before anything is installed', (t) => {
  const layouts = {};
  const base = tmpDir(t);
  layouts.pluginsDir = path.join(base, 'inst', 'plugins');
  const { deps } = trustDeps(t, layouts);
  const fixture = writeFixture(path.join(base, 'local'), 'acme-plugin');

  const [entry] = engine.addPlugins(deps, { layout: layouts, specs: [fixture], cwd: base, trust: 'verified' });

  assert.equal(entry.status, 'failed');
  assert.equal(entry.code, 'trust_verified_registry_only');
  assert.match(entry.error, /not a registry spec/);
  assert.equal(fs.existsSync(path.join(layouts.pluginsDir, 'node_modules')), false, 'a non-registry spec was installed for `verified`');
});

test('`verified` is registry-only and `_normalizeTrust` accepts each tier and the default', () => {
  assert.equal(isRegistrySpec('acme-plugin'), true);
  assert.equal(isRegistrySpec('@acme/plugin@^1.2.0'), true);
  assert.equal(isRegistrySpec('git+https://example.invalid/plugin-repo.git#v1.0.0'), false);
  assert.equal(isRegistrySpec('file:../acme'), false);
  assert.equal(isRegistrySpec('/abs/acme'), false);
  assert.equal(isRegistrySpec('acme-plugin.tgz'), false);

  assert.deepEqual(normalizeTrust(undefined), { ok: true, trust: 'pinned' });
  for (const tier of TRUST_TIERS) assert.deepEqual(normalizeTrust(tier), { ok: true, trust: tier });
  assert.equal(normalizeTrust('nope').ok, false);
});

// ── schema tolerance, `doctor`, and the CLI usage contract ──────────────────────────────────────

test('the schema-2 reader tolerates an entry that carries a trust field (and unknown ones)', (t) => {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  fs.mkdirSync(layout.pluginsDir, { recursive: true });
  fs.writeFileSync(
    engine.pluginPaths(layout).manifest,
    JSON.stringify({ schema: 2, plugins: [{ spec: 'acme-plugin', name: 'acme-plugin', status: 'installed', trust: 'owner', futureField: { a: 1 } }] }),
  );

  const [entry] = engine.readManifest(layout, fs).plugins;

  assert.equal(entry.trust, 'owner', 'the reader dropped the trust field');
  assert.deepEqual(entry.futureField, { a: 1 }, 'the reader dropped an unknown field');
});

test('pluginChecks reports the recorded tier beside the host status', (t) => {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  const hostCli = path.join(layout.source, 'packages', 'shared', 'plugin-host', 'cli.js');
  fs.mkdirSync(path.dirname(hostCli), { recursive: true });
  fs.writeFileSync(hostCli, '// stub host CLI\n');
  fs.mkdirSync(layout.pluginsDir, { recursive: true });
  fs.writeFileSync(
    engine.pluginPaths(layout).manifest,
    JSON.stringify({ schema: 2, plugins: [{ spec: 'acme-plugin', name: 'acme-plugin', status: 'installed', trust: 'verified' }] }),
  );

  const deps = {
    fs, env: {}, cwd: base, execPath: process.execPath, now: () => 0, log() {}, warn() {},
    run: () => ({ status: 0, stdout: JSON.stringify({ plugins: [{ id: 'acme-plugin', name: 'acme-plugin', status: 'active', version: '1.0.0' }] }), stderr: '' }),
  };
  const checks = engine.pluginChecks(deps, layout);
  const row = checks.find((c) => c.message.includes('acme-plugin'));
  assert.ok(row, `no acme-plugin row: ${JSON.stringify(checks)}`);
  assert.match(row.message, /\[trust: verified\]/);
});

test('the CLI accepts --trust only for add, only a known tier, and not without a value', () => {
  const { parseArgv } = require('../plugin-install/cli');

  assert.equal(parseArgv(['add', 'x', '--trust', 'verified', '--root', 'r']).trust, 'verified');
  assert.equal(parseArgv(['add', 'x', '--trust=owner', '--root', 'r']).trust, 'owner');
  assert.equal(parseArgv(['add', 'x', '--root', 'r']).trust, null);

  assert.match(parseArgv(['add', 'x', '--trust', 'bogus', '--root', 'r']).error, /--trust must be one of owner, pinned, verified/);
  assert.match(parseArgv(['add', 'x', '--trust', '--root', 'r']).error, /--trust needs a tier/);
  assert.match(parseArgv(['add', 'x', '--trust=', '--root', 'r']).error, /--trust needs a tier/);
  assert.match(parseArgv(['list', '--trust', 'owner', '--root', 'r']).error, /--trust is only for add/);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-install-trust-cli-'));
  assert.equal(childProcess.spawnSync(process.execPath, [CLI, 'add', 'acme-plugin', '--trust', 'bogus', '--root', root], { encoding: 'utf8' }).status, 2);
  const help = childProcess.spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stderr, /--trust <tier>\s+add only: owner \| pinned \| verified/);
});
