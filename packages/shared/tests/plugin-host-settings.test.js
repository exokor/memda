'use strict';

// The host state an operator can write, on the host side —
//
//   A package in `pluginsDisabled` is reported `disabled`, and its entry file is NEVER
//          required (a real `require` spy: the fixture entry throws, so a require would be visible
//          both in the spy and as a `failed` row);
//   `api.config.get()` returns the declared `default`s under the stored values, never a key
//          declared `secret: true`;
//   `api.secrets.get()` reads `<home>/secrets/plugins/<id>.json` (0600 in a 0700 dir), and a
//          file readable by group/others is refused with a `plugin_secret_insecure_mode` diagnostic;
//   `getStatus().bootedAt` is set once — a later load does not move it.
//
// Everything is hermetic: fixtures and the host config live in a temp directory, no test touches
// `process.env` (the env/config path is passed in), and the host is reset between tests.

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const host = require('../plugin-host');
const settings = require('../plugin-host/settings');

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-host-settings-')));
const silent = { log() {}, warn() {}, error() {} };
const CONFIG = path.join(tmp, 'config.json');
const SECRET_VALUE = 'sk-fixture-secret-do-not-echo';

beforeEach(() => {
  host.resetPluginHost();
  fs.rmSync(CONFIG, { force: true });
});

after(() => {
  host.resetPluginHost();
  delete globalThis.__settingsProbe;
  fs.rmSync(tmp, { recursive: true, force: true });
});

// A fixture plugin: package.json (+ its `memda` manifest) and the entry it declares.
function writePlugin(dirName, pkg, body) {
  const dir = path.join(tmp, dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: dirName, version: '1.0.0', main: 'index.js', memda: { apiVersion: 1 }, ...pkg }));
  fs.writeFileSync(path.join(dir, 'index.js'), body);
  return dir;
}

const load = (dir) => host.loadPlugins({
  host: 'test',
  env: { MEMDA_PLUGINS: dir, MEMDA_PLUGINS_CONFIG: CONFIG },
  home: tmp,
  logger: silent,
  repoRoot: tmp,
  force: true,
});

/** Replace the module system's `require` for the duration of `fn`, and report every request it saw. */
function spyOnRequire(fn) {
  const original = Module.prototype.require;
  const requests = [];
  Module.prototype.require = function spy(request, ...rest) {
    requests.push(String(request));
    return original.call(this, request, ...rest);
  };
  try {
    return { status: fn(), requests };
  } finally {
    Module.prototype.require = original;
  }
}

test('a package named in pluginsDisabled is reported `disabled` and its entry file is never required', () => {
  // The directory is NOT the package name, so a match proves the check reads the package.json `name`.
  const dir = writePlugin('boom-dir', { name: 'fixture-boom' },
    "globalThis.__settingsProbe = 'required';\nthrow new Error('this plugin must never be loaded');\n");
  fs.writeFileSync(CONFIG, JSON.stringify({ pluginsDisabled: ['fixture-boom'] }));

  const { status, requests } = spyOnRequire(() => load(dir));

  assert.deepEqual(status.plugins.map((p) => [p.id, p.name, p.status]), [['boom-dir', 'fixture-boom', 'disabled']]);
  assert.equal(status.plugins[0].error, undefined, 'a disabled plugin must not carry a load failure');
  assert.deepEqual(requests.filter((r) => r.includes('boom-dir')), [], 'the disabled plugin module was required');
  assert.equal(globalThis.__settingsProbe, undefined, 'the disabled plugin entry file ran');
  assert.ok(status.diagnostics.some((d) => /is disabled/.test(d.message)), 'no diagnostic names the disabled plugin');
  delete globalThis.__settingsProbe;
});

test('a pluginsDisabled list naming another package does not stop the load', () => {
  const dir = writePlugin('loads-dir', { name: 'fixture-loads' }, "module.exports = { id: 'loads', apiVersion: 1, activate() {} };");
  fs.writeFileSync(CONFIG, JSON.stringify({ pluginsDisabled: ['some-other-plugin'] }));

  const { status, requests } = spyOnRequire(() => load(dir));

  assert.deepEqual(status.plugins.map((p) => p.status), ['active']);
  assert.deepEqual(requests.filter((r) => r.includes('loads-dir')), [path.join(dir, 'index.js')]);
});

test('api.config.get() returns declared defaults under the stored values, and never a declared secret', () => {
  const dir = writePlugin('cfg-dir', {
    name: 'fixture-cfg',
    memda: {
      apiVersion: 1,
      settings: {
        owner: { type: 'string', title: 'Machine', default: 'hub' },
        enabled: { type: 'boolean', title: 'Sync from demo', default: true },
        demoKey: { type: 'string', title: 'Demo key', secret: true },
      },
    },
  }, "module.exports = { id: 'cfg', apiVersion: 1, activate(api) { globalThis.__settingsProbe = api.config.get(); } };");
  fs.writeFileSync(CONFIG, JSON.stringify({
    // `demoKey` here is the back-compat case: a stored value under a DECLARED secret is never returned
    // (its real home is the 0600 file), while an undeclared key keeps working.
    pluginConfig: { cfg: { owner: 'box-a', demoKey: SECRET_VALUE, legacyPin: 7 } },
  }));

  const status = load(dir);

  assert.deepEqual(status.plugins.map((p) => p.status), ['active']);
  assert.deepEqual(globalThis.__settingsProbe, { owner: 'box-a', enabled: true, legacyPin: 7 });
  assert.equal(Object.isFrozen(globalThis.__settingsProbe), true);
  assert.ok(!JSON.stringify(status).includes(SECRET_VALUE), 'getStatus() leaked a declared secret');
  delete globalThis.__settingsProbe;
});

test('api.secrets.get() reads the 0600 file that writeSecrets created in a 0700 dir', () => {
  const dir = writePlugin('sec-dir', {
    name: 'fixture-sec',
    memda: { apiVersion: 1, settings: { demoKey: { type: 'string', title: 'Demo key', secret: true } } },
  }, "module.exports = { id: 'sec', apiVersion: 1, activate(api) { globalThis.__settingsProbe = api.secrets.get('demoKey'); } };");
  fs.writeFileSync(CONFIG, JSON.stringify({}));

  settings.writeSecrets('sec', { demoKey: SECRET_VALUE }, { home: tmp });
  const file = path.join(tmp, 'secrets', 'plugins', 'sec.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'the secret file is not 0600');
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700, 'the secrets directory is not 0700');

  const status = load(dir);

  assert.deepEqual(status.plugins.map((p) => p.status), ['active']);
  assert.equal(globalThis.__settingsProbe, SECRET_VALUE);
  assert.ok(!JSON.stringify(status.diagnostics).includes(SECRET_VALUE), 'a diagnostic leaked the secret');
  delete globalThis.__settingsProbe;
});

test('a secret file readable by group or others is refused with plugin_secret_insecure_mode', () => {
  const dir = writePlugin('insecure-dir', {
    name: 'fixture-insecure',
    memda: { apiVersion: 1, settings: { demoKey: { type: 'string', title: 'Demo key', secret: true } } },
  }, "module.exports = { id: 'insecure', apiVersion: 1, activate(api) { globalThis.__settingsProbe = api.secrets.get('demoKey'); } };");
  fs.writeFileSync(CONFIG, JSON.stringify({}));

  settings.writeSecrets('insecure', { demoKey: SECRET_VALUE }, { home: tmp });
  const file = path.join(tmp, 'secrets', 'plugins', 'insecure.json');
  fs.chmodSync(file, 0o644);

  const status = load(dir);

  assert.equal(globalThis.__settingsProbe, undefined, 'a world-readable secret file was read anyway');
  const diagnostic = status.diagnostics.find((d) => d.code === 'plugin_secret_insecure_mode');
  assert.ok(diagnostic, `no plugin_secret_insecure_mode diagnostic: ${JSON.stringify(status.diagnostics)}`);
  assert.equal(diagnostic.level, 'warn');
  assert.ok(!JSON.stringify(status).includes(SECRET_VALUE), 'the refusal echoed the secret value');
  delete globalThis.__settingsProbe;
});

test('getStatus().bootedAt is set once — a later load keeps the first timestamp', () => {
  const dir = writePlugin('boot-dir', { name: 'fixture-boot' }, "module.exports = { id: 'boot', apiVersion: 1, activate() {} };");
  fs.writeFileSync(CONFIG, JSON.stringify({}));

  const first = load(dir);
  assert.equal(typeof first.bootedAt, 'string');
  assert.ok(Number.isFinite(Date.parse(first.bootedAt)), `bootedAt is not an ISO instant: ${first.bootedAt}`);

  const second = load(dir); // force: a reload must not move the process's boot instant
  assert.equal(second.bootedAt, first.bootedAt, 'bootedAt moved on a later loadPlugins');
  assert.equal(host.getStatus().bootedAt, first.bootedAt);
});

// ── the settings.js helpers, on their own ───────────────────────────────────────────────────────

test('readDisabled: non-string entries are ignored, with a warning the caller can act on', () => {
  const file = path.join(tmp, 'disabled-config.json');
  fs.writeFileSync(file, JSON.stringify({ pluginsDisabled: ['good-one', 7, null, '', '  ', { name: 'x' }] }));
  const reported = [];
  const names = settings.readDisabled({ configPath: file, report: (d) => reported.push(d) });

  assert.deepEqual([...names], ['good-one']);
  assert.equal(names.warnings.length, 5, JSON.stringify(names.warnings));
  assert.ok(names.warnings.every((w) => w.level === 'warn' && w.code === 'plugin_disabled_entry_invalid'));
  assert.deepEqual(reported, names.warnings);
  assert.equal(Object.keys(names).length, 0, 'the warnings array must not become an enumerable entry');
});

test('readDisabled: a missing config file is an empty list and no warning', () => {
  const names = settings.readDisabled({ configPath: path.join(tmp, 'not-there.json') });
  assert.deepEqual([...names], []);
  assert.deepEqual(names.warnings, []);
});

test('pluginHome: the directory holding the host config file (env, else <home>/.memda)', () => {
  assert.equal(settings.pluginHome({ env: { MEMDA_PLUGINS_CONFIG: '/srv/app/plugins/config.json' } }), '/srv/app/plugins');
  assert.equal(settings.pluginHome({ env: {}, home: '/home/someone' }), path.join('/home/someone', '.memda'));
});

test('secretsFile: a bare plugin id only — nothing that could escape the secrets directory', () => {
  assert.equal(settings.secretsFile('voice', { home: '/h' }), path.join('/h', 'secrets', 'plugins', 'voice.json'));
  for (const bad of ['../escape', 'a/b', '', '.', 'ok/../..', 'x y']) {
    assert.equal(settings.secretsFile(bad, { home: '/h' }), null, `${JSON.stringify(bad)} was accepted`);
  }
  assert.equal(settings.secretsFile('voice', {}), null, 'no home means no path');
});

test('writeSecrets: a null value deletes its key, and an empty result deletes the file', () => {
  const file = settings.secretsFile('writer', { home: tmp });
  settings.writeSecrets('writer', { a: '1', b: '2' }, { home: tmp });
  assert.deepEqual(settings.readSecrets('writer', { home: tmp }), { a: '1', b: '2' });

  settings.writeSecrets('writer', { b: null }, { home: tmp });
  assert.deepEqual(settings.readSecrets('writer', { home: tmp }), { a: '1' });

  settings.writeSecrets('writer', { a: null }, { home: tmp });
  assert.equal(fs.existsSync(file), false, 'an emptied secret file was left behind');
  assert.deepEqual(settings.readSecrets('writer', { home: tmp }), {});
  assert.ok(Object.isFrozen(settings.readSecrets('writer', { home: tmp })));
});

test('mergedConfig: declared defaults, stored values on top, secret keys never included', () => {
  const schema = {
    owner: { type: 'string', title: 'owner', default: 'hub' },
    enabled: { type: 'boolean', title: 'enabled', default: true },
    demoKey: { type: 'string', title: 'key', secret: true },
  };
  const merged = settings.mergedConfig('cfg', schema, { owner: 'box-a', demoKey: 'nope', extra: 1 });

  assert.deepEqual(merged, { owner: 'box-a', enabled: true, extra: 1 });
  assert.equal(Object.isFrozen(merged), true);
  assert.deepEqual(settings.mergedConfig('cfg', undefined, undefined), {});
});
