'use strict';

// `devOverrides` in the host config load first, shadow an installed/config copy of the same
// id, and carry the dev copy's git revision and the installed copy's pin.

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const host = require('../plugin-host');

const silent = { log() {}, warn() {}, error() {} };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-dev-override-'));
const EMPTY_REPO = path.join(tmp, 'no-repo');

function writePlugin(dir, { name, id, tool }) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', main: 'index.js', memda: { apiVersion: 1, id } }));
  fs.writeFileSync(path.join(dir, 'index.js'),
    `module.exports = { id: ${JSON.stringify(id)}, apiVersion: 1, activate(api) { api.tools.register({ name: ${JSON.stringify(tool)}, handler: async () => ${JSON.stringify(tool)} }); } };\n`);
  return dir;
}

// A standard layout: <plugins>/node_modules/acme-plugin is the installed copy, <dev>/acme-plugin the
// checkout, <plugins>/config.json the one config file, <plugins>/memda-plugins.json the install record.
const layout = {
  home: path.join(tmp, 'home'),
  pluginsDir: path.join(tmp, 'plugins'),
  dev: path.join(tmp, 'dev', 'acme-plugin'),
  config: path.join(tmp, 'plugins', 'config.json'),
};

function setupLayout() {
  fs.rmSync(layout.home, { recursive: true, force: true });
  fs.mkdirSync(layout.home, { recursive: true });
  fs.rmSync(layout.pluginsDir, { recursive: true, force: true });
  fs.rmSync(layout.dev, { recursive: true, force: true });
  writePlugin(path.join(layout.pluginsDir, 'node_modules', 'acme-plugin'), { name: 'acme-plugin', id: 'acme', tool: 'installed_tool' });
  writePlugin(layout.dev, { name: 'acme-plugin', id: 'acme', tool: 'dev_tool' });
  fs.writeFileSync(path.join(layout.pluginsDir, 'memda-plugins.json'), JSON.stringify({
    schema: 2,
    plugins: [{ spec: 'acme-plugin', name: 'acme-plugin', version: '1.0.0', integrity: 'sha512-fixture', apiVersion: 1, status: 'installed' }],
  }));
}

function writeConfig(value) {
  fs.writeFileSync(layout.config, typeof value === 'string' ? value : JSON.stringify(value));
}

function load() {
  return host.loadPlugins({ force: true, host: 'test', env: { MEMDA_PLUGINS_CONFIG: layout.config }, home: layout.home, logger: silent, repoRoot: EMPTY_REPO });
}

const codeOf = (code) => host.getDiagnostics().filter((d) => d.code === code);
const real = (p) => fs.realpathSync(p);

beforeEach(() => {
  host.resetPluginHost();
  setupLayout();
});
after(() => {
  host.resetPluginHost();
  delete globalThis.__pluginShadowProbe;
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('a dev override wins over the installed copy, names the loser, and reports sha/dirty/pin', () => {
  writeConfig({ plugins: ['acme-plugin'], devOverrides: { acme: layout.dev } });
  const status = load();

  assert.deepEqual(status.plugins.map((p) => [p.id, p.source, p.status]), [['acme', 'dev', 'active']]);
  const [row] = status.plugins;
  assert.ok(Object.prototype.hasOwnProperty.call(row, 'sha'), 'a dev row carries sha');
  assert.ok(Object.prototype.hasOwnProperty.call(row, 'dirty'), 'a dev row carries dirty');
  assert.equal(row.sha, null, 'a directory that is not a git checkout reports no revision');
  assert.equal(row.dirty, null);

  const [override] = codeOf('plugin_dev_override');
  assert.equal(override.level, 'info');
  assert.equal(override.id, 'acme');
  assert.equal(override.dir, layout.dev);
  assert.deepEqual(override.pinned, { version: '1.0.0', integrity: 'sha512-fixture' }, 'the pin comes from memda-plugins.json');
  assert.equal(override.source, 'dev');

  const [shadowed] = codeOf('plugin_shadowed');
  assert.equal(shadowed.level, 'info');
  assert.equal(shadowed.id, 'acme');
  assert.deepEqual(shadowed.winner, { path: real(path.join(layout.dev, 'index.js')), source: 'dev' });
  assert.deepEqual(shadowed.loser, { path: real(path.join(layout.pluginsDir, 'node_modules', 'acme-plugin', 'index.js')), source: 'config' });

  // Only the dev copy's registrations survive; the shadowed module was never required.
  assert.deepEqual(host.listTools().map((t) => [t.name, t.pluginId]), [['dev_tool', 'acme']]);
});

test('removing the override loads the installed copy and leaves memda-plugins.json untouched', () => {
  const manifest = path.join(layout.pluginsDir, 'memda-plugins.json');
  const before = fs.readFileSync(manifest, 'utf8');

  writeConfig({ plugins: ['acme-plugin'], devOverrides: { acme: layout.dev } });
  assert.deepEqual(load().plugins.map((p) => p.source), ['dev']);

  writeConfig({ plugins: ['acme-plugin'] });
  const status = load();
  assert.deepEqual(status.plugins.map((p) => [p.id, p.source, p.status]), [['acme', 'config', 'active']]);
  assert.equal(status.plugins[0].sha, undefined, 'a non-dev row has no revision fields');
  assert.deepEqual(host.listTools().map((t) => t.name), ['installed_tool']);
  assert.deepEqual(codeOf('plugin_dev_override'), []);
  assert.deepEqual(codeOf('plugin_shadowed'), []);
  assert.equal(fs.readFileSync(manifest, 'utf8'), before, 'the install record is byte-identical');
});

test('a dev override for an id with nothing installed loads, with a null pin and no shadow', () => {
  const solo = path.join(tmp, 'solo-dev');
  writePlugin(solo, { name: 'solo-plugin', id: 'solo', tool: 'solo_tool' });
  writeConfig({ plugins: [], devOverrides: { solo } });
  const status = load();
  assert.deepEqual(status.plugins.map((p) => [p.id, p.source, p.status]), [['solo', 'dev', 'active']]);
  assert.equal(codeOf('plugin_dev_override')[0].pinned, null);
  assert.deepEqual(codeOf('plugin_shadowed'), []);
  assert.deepEqual(host.listTools().map((t) => t.name), ['solo_tool']);
});

test('a missing override directory warns and the installed copy loads instead', () => {
  const missing = path.join(tmp, 'not-checked-out');
  writeConfig({ plugins: ['acme-plugin'], devOverrides: { acme: missing } });
  const status = load();

  const [diag] = codeOf('plugin_dev_override_missing');
  assert.equal(diag.level, 'warn');
  assert.deepEqual([diag.id, diag.dir, diag.source], ['acme', missing, 'dev']);
  assert.deepEqual(status.plugins.map((p) => [p.id, p.source, p.status]), [['acme', 'config', 'active']]);
  assert.deepEqual(host.listTools().map((t) => t.name), ['installed_tool']);
});

test('an override directory that is not a plugin is reported missing, and nothing loads for that id', () => {
  const bogus = path.join(tmp, 'bogus-dev');
  fs.mkdirSync(bogus, { recursive: true });
  writeConfig({ plugins: [], devOverrides: { bogus: bogus } });
  const status = load();
  assert.deepEqual(status.plugins, []);
  const [diag] = codeOf('plugin_dev_override_missing');
  assert.equal(diag.id, 'bogus');
  assert.equal(diag.dir, bogus);
});

test('a non-string dev override value is ignored with a warning, never a load failure', () => {
  writeConfig({ plugins: ['acme-plugin'], devOverrides: { acme: 42, other: null } });
  const status = load();
  assert.equal(status.plugins[0].status, 'active'); // the installed copy still loads
  assert.equal(codeOf('plugin_dev_override').length, 0);
  const warnings = host.getDiagnostics().filter((d) => /ignoring non-string dev override/.test(d.message));
  assert.deepEqual(warnings.map((d) => d.source), ['dev', 'dev']);
});

test('a second copy of an active id is skipped before its code runs, with its source named', () => {
  const other = path.join(tmp, 'other-acme');
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(other, 'package.json'), JSON.stringify({ name: 'acme-plugin', version: '2.0.0', main: 'index.js', memda: { apiVersion: 1, id: 'acme' } }));
  globalThis.__pluginShadowProbe = undefined;
  fs.writeFileSync(path.join(other, 'index.js'), `globalThis.__pluginShadowProbe = 'required';
    module.exports = { id: 'acme', apiVersion: 1, activate(api) { api.tools.register({ name: 'other_tool', handler: async () => 1 }); } };\n`);

  writeConfig({ plugins: ['acme-plugin'] });
  const status = host.loadPlugins({
    force: true, host: 'test', logger: silent, home: layout.home, repoRoot: EMPTY_REPO,
    env: { MEMDA_PLUGINS_CONFIG: layout.config, MEMDA_PLUGINS: other },
  });

  assert.deepEqual(status.plugins.map((p) => [p.id, p.source, p.status]), [['acme', 'config', 'active']], 'exactly one copy loads');
  const [shadowed] = codeOf('plugin_shadowed');
  assert.deepEqual(shadowed.winner, { path: real(path.join(layout.pluginsDir, 'node_modules', 'acme-plugin', 'index.js')), source: 'config' });
  assert.deepEqual(shadowed.loser, { path: real(path.join(other, 'index.js')), source: 'env' });
  assert.equal(globalThis.__pluginShadowProbe, undefined, 'the shadowed module is never required');
  assert.deepEqual(host.listTools().map((t) => t.name), ['installed_tool']);
  assert.deepEqual(host.getDiagnostics().filter((d) => d.level === 'error'), []);
});

test('readGitRevision reports the checkout the override points at', (t) => {
  const repo = path.join(tmp, 'git-dev', 'acme-plugin');
  writePlugin(repo, { name: 'acme-plugin', id: 'acme', tool: 'dev_tool' });
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
  } catch {
    t.skip('git is not installed');
    return;
  }
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });
  git('init');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  git('add', '-A');
  git('commit', '-m', 'fixture');
  const sha = git('rev-parse', 'HEAD').toString().trim();

  writeConfig({ plugins: ['acme-plugin'], devOverrides: { acme: repo } });
  const clean = load();
  assert.equal(clean.plugins[0].source, 'dev');
  assert.equal(clean.plugins[0].sha, sha);
  assert.equal(clean.plugins[0].dirty, false);

  fs.appendFileSync(path.join(repo, 'index.js'), '// dirty\n');
  const dirty = load();
  assert.equal(dirty.plugins[0].sha, sha);
  assert.equal(dirty.plugins[0].dirty, true);
});

// ── readPinnedFor reads memda-plugins.json itself (no require of plugin-install) ──────────────
// The reader is exported by the part, so it can be driven directly over each record shape the
// install engine writes (schema 1 and 2) plus every unreadable case.
const { readPinnedFor } = require('../plugin-host/index/parts/01-plugin-error');

function pinLayout(name) {
  const dir = path.join(tmp, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return { dir, config: path.join(dir, 'config.json') };
}

test('readPinnedFor: a schema-2 record pins by name, matching the plugin id through the installed package.json', () => {
  const { dir, config } = pinLayout('pin-schema2');
  writePlugin(path.join(dir, 'node_modules', 'acme-plugin'), { name: 'acme-plugin', id: 'acme', tool: 't' });
  fs.writeFileSync(path.join(dir, 'memda-plugins.json'), JSON.stringify({
    schema: 2,
    plugins: [{ spec: 'acme-plugin', name: 'acme-plugin', version: '1.0.0', integrity: 'sha512-fixture', apiVersion: 1, status: 'installed' }],
  }));

  assert.deepEqual(readPinnedFor('acme', config), { version: '1.0.0', integrity: 'sha512-fixture' });
  assert.equal(readPinnedFor('other', config), null);
});

test('readPinnedFor: a schema-1 record falls back to the installed package version, and a name-less record matches by spec', () => {
  const { dir, config } = pinLayout('pin-schema1');
  writePlugin(path.join(dir, 'node_modules', 'acme-plugin'), { name: 'acme-plugin', id: 'acme', tool: 't' });
  fs.writeFileSync(path.join(dir, 'memda-plugins.json'), JSON.stringify({ schema: 1, plugins: [{ spec: 'acme-plugin', name: 'acme-plugin' }] }));

  // A schema-1 entry carries no version/integrity: the installed package.json supplies the version.
  assert.deepEqual(readPinnedFor('acme', config), { version: '1.0.0', integrity: null });

  // With no `name` the id can only match the spec itself; with no install there is no version to pin.
  fs.writeFileSync(path.join(dir, 'memda-plugins.json'), JSON.stringify({ schema: 1, plugins: [{ spec: 'acme' }] }));
  assert.deepEqual(readPinnedFor('acme', config), { version: null, integrity: null });

  // A record whose install is gone cannot be mapped from the id to the package name at all: the
  // installed package.json is the only thing that carries `memda.id`, so nothing is pinned (this is
  // also why the file read is the whole job — no install engine call is needed to say "not installed").
  fs.rmSync(path.join(dir, 'node_modules'), { recursive: true, force: true });
  fs.writeFileSync(path.join(dir, 'memda-plugins.json'), JSON.stringify({ schema: 2, plugins: [{ spec: 'acme-plugin', name: 'acme-plugin', version: '1.0.0' }] }));
  assert.equal(readPinnedFor('acme', config), null);
  assert.deepEqual(readPinnedFor('acme-plugin', config), { version: '1.0.0', integrity: null });
});

test('readPinnedFor: an absent or invalid record is "not pinned", never a throw', () => {
  const { dir, config } = pinLayout('pin-unreadable');
  assert.equal(readPinnedFor('acme', config), null, 'absent memda-plugins.json');

  fs.writeFileSync(path.join(dir, 'memda-plugins.json'), '{ not json');
  assert.equal(readPinnedFor('acme', config), null, 'invalid JSON');

  fs.writeFileSync(path.join(dir, 'memda-plugins.json'), JSON.stringify({ schema: 2 }));
  assert.equal(readPinnedFor('acme', config), null, 'no plugins array');

  fs.writeFileSync(path.join(dir, 'memda-plugins.json'), JSON.stringify({ schema: 2, plugins: [null, 'x', { name: 42 }] }));
  assert.equal(readPinnedFor('acme', config), null, 'entries that are not objects');

  fs.rmSync(path.join(dir, 'memda-plugins.json'), { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, 'memda-plugins.json'), { recursive: true });
  assert.equal(readPinnedFor('acme', config), null, 'a directory where the record belongs');
});
