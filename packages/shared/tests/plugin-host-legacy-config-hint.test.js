'use strict';

// A box whose plugin list sits only in the LEGACY brand's config file
// (`<home>/<legacy homeDirName>/config.json`) loads 0 plugins today with no word about it.
//
//   With `<legacy homeDirName>/config.json` listing one plugin and NO `.memda/config.json`, the load path
//          loads 0 plugins AND emits exactly one warning naming `legacy_config_ignored` and BOTH
//          paths. The hint is a WARNING ONLY: the legacy list is never read into the load (so the
//          fixture plugin is never required).
//   With `MEMDA_PLUGINS_CONFIG` set the legacy file is not consulted at all.
//
// Everything is hermetic: one scratch home per test, the env/config path is passed in, and the host is
// reset between tests. The legacy directory name is read from the brand table, never spelt here.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const host = require('../plugin-host');
// The brand table's own legacy home directory name (packages/installer/lib/brand.js `LEGACY`), so the
// test never introduces a second literal for it.
const { LEGACY } = require('create-memda/lib/brand.js');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-host-legacy-config-')));
let n = 0;

beforeEach(() => host.resetPluginHost());
after(() => {
  host.resetPluginHost();
  delete globalThis.__legacyConfigProbe;
  fs.rmSync(root, { recursive: true, force: true });
});

/** A fresh scratch home with its own subdirectory, so no test sees another's config. */
function scratchHome() {
  n += 1;
  const home = path.join(root, `home-${n}`);
  fs.mkdirSync(home, { recursive: true });
  return home;
}

/** A minimal valid fixture plugin (the shape packages/shared/tests/plugin-host.test.js builds). */
function writePlugin(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: path.basename(dir), version: '1.0.0', main: 'index.js', memda: { apiVersion: 1 } }));
  fs.writeFileSync(path.join(dir, 'index.js'), "module.exports = { id: 'legacy-fixture', apiVersion: 1, activate() { globalThis.__legacyConfigProbe = 'loaded'; } };\n");
  return dir;
}

const currentConfig = (home) => path.join(home, '.memda', 'config.json');
const legacyConfig = (home) => path.join(home, LEGACY.homeDirName, 'config.json');

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
}

/** The load path with a logger that records every warning line, for one scratch home. */
function load(home, env = {}) {
  const warnings = [];
  const logger = { log() {}, warn: (...a) => warnings.push(a.join(' ')), error() {} };
  const status = host.loadPlugins({ host: 'test', env, home, logger, repoRoot: home, force: true });
  delete globalThis.__legacyConfigProbe;
  return { status, warnings };
}

test('only a legacy config lists a plugin -> 0 loaded and exactly one legacy_config_ignored warning naming both paths', () => {
  const home = scratchHome();
  const plugin = writePlugin(path.join(home, 'legacy-plugin'));
  writeJson(legacyConfig(home), { plugins: [plugin] });

  const { status, warnings } = load(home);

  assert.deepEqual(status.plugins, [], 'the legacy plugin list must NOT be read into the load');
  assert.equal(globalThis.__legacyConfigProbe, undefined, 'the legacy plugin entry file ran');
  assert.equal(warnings.length, 1, `expected exactly one warning, got ${JSON.stringify(warnings)}`);
  assert.match(warnings[0], /legacy_config_ignored/);
  assert.ok(warnings[0].includes(legacyConfig(home)), `the warning does not name ${legacyConfig(home)}: ${warnings[0]}`);
  assert.ok(warnings[0].includes(currentConfig(home)), `the warning does not name ${currentConfig(home)}: ${warnings[0]}`);
  assert.equal(status.diagnostics.filter((d) => /legacy_config_ignored/.test(d.message)).length, 1, JSON.stringify(status.diagnostics));
});

test('a current config that lists the plugin wins and logs no hint', () => {
  const home = scratchHome();
  const current = writePlugin(path.join(home, 'current-plugin'));
  writeJson(currentConfig(home), { plugins: [current] });
  writeJson(legacyConfig(home), { plugins: [writePlugin(path.join(home, 'legacy-plugin'))] });

  const { status, warnings } = load(home);

  assert.deepEqual(status.plugins.map((p) => p.status), ['active']);
  assert.deepEqual(warnings.filter((w) => /legacy_config_ignored/.test(w)), []);
});

test('MEMDA_PLUGINS_CONFIG set -> the legacy file is not consulted', () => {
  const home = scratchHome();
  writeJson(legacyConfig(home), { plugins: [writePlugin(path.join(home, 'legacy-plugin'))] });

  const { status, warnings } = load(home, { MEMDA_PLUGINS_CONFIG: path.join(home, 'explicit.json') });

  assert.deepEqual(status.plugins, []);
  assert.deepEqual(warnings.filter((w) => /legacy_config_ignored/.test(w)), []);
});

test('a legacy config listing 0 plugins logs no hint', () => {
  const home = scratchHome();
  writeJson(legacyConfig(home), { plugins: [] });

  const { status, warnings } = load(home);

  assert.deepEqual(status.plugins, []);
  assert.deepEqual(warnings.filter((w) => /legacy_config_ignored/.test(w)), []);
});

test('an unparseable legacy config logs no hint and never throws', () => {
  const home = scratchHome();
  writeJson(legacyConfig(home), '{ this is not json');

  const { status, warnings } = load(home);

  assert.deepEqual(status.plugins, []);
  assert.deepEqual(warnings.filter((w) => /legacy_config_ignored/.test(w)), []);
});

// ── Shapes beyond the four the brief lists ────────────────────────────────────────────────────────
// The brief's sample is `.memda` lists a plugin / MEMDA_PLUGINS_CONFIG set / legacy lists 0 / legacy
// unparseable. These are the neighbours, chosen where the rule could plausibly be wrong: a current
// file that exists but is EMPTY, non-string legacy entries, a legacy path that is a directory, a
// whitespace-only entry, and the two call-level failure paths (a throwing logger, a missing `home`).

test('a current config that exists but lists 0 plugins still hints the legacy list is stranded', () => {
  const home = scratchHome();
  writeJson(currentConfig(home), { plugins: [] });
  writeJson(legacyConfig(home), { plugins: [writePlugin(path.join(home, 'legacy-plugin'))] });

  const { warnings } = load(home);

  assert.equal(warnings.filter((w) => /legacy_config_ignored/.test(w)).length, 1, JSON.stringify(warnings));
});

test('non-string legacy entries strand no plugin and log no hint', () => {
  const home = scratchHome();
  writeJson(legacyConfig(home), { plugins: [{ id: 'voice' }, 7, '', '   '] });

  const { status, warnings } = load(home);

  assert.deepEqual(status.plugins, []);
  assert.deepEqual(warnings.filter((w) => /legacy_config_ignored/.test(w)), []);
});

test('a legacy config path that is a directory logs no hint and never throws', () => {
  const home = scratchHome();
  fs.mkdirSync(legacyConfig(home), { recursive: true });

  const { status, warnings } = load(home);

  assert.deepEqual(status.plugins, []);
  assert.deepEqual(warnings.filter((w) => /legacy_config_ignored/.test(w)), []);
});

test('an empty-string MEMDA_PLUGINS_CONFIG is not "set" (the host resolves the default path)', () => {
  const home = scratchHome();
  writeJson(legacyConfig(home), { plugins: [writePlugin(path.join(home, 'legacy-plugin'))] });

  const { warnings } = load(home, { MEMDA_PLUGINS_CONFIG: '' });

  assert.equal(warnings.filter((w) => /legacy_config_ignored/.test(w)).length, 1, JSON.stringify(warnings));
});

test('legacyConfigHint() reports the same rule callable on its own, and a throwing logger cannot break the load', () => {
  const home = scratchHome();
  const plugin = writePlugin(path.join(home, 'legacy-plugin'));
  writeJson(legacyConfig(home), { plugins: [plugin, plugin] });

  const hint = host.legacyConfigHint({ env: {}, home });
  assert.deepEqual(Object.keys(hint).sort(), ['currentPath', 'legacyPath', 'legacyPlugins']);
  assert.equal(hint.legacyPlugins, 2, 'both entries are counted');
  assert.equal(hint.legacyPath, legacyConfig(home));
  assert.equal(hint.currentPath, currentConfig(home));

  const status = host.loadPlugins({
    host: 'test',
    env: {},
    home,

    logger: { log() {}, warn() { throw new Error('logger is broken'); }, error() {} },
    repoRoot: home,
    force: true,
  });
  assert.deepEqual(status.plugins, [], 'a broken logger must not turn the hint into a core failure');
  assert.equal(status.diagnostics.filter((d) => /legacy_config_ignored/.test(d.message)).length, 1);
});

test('the recorded logger is per-load state: resetPluginHost() clears it back to console', () => {
  const home = scratchHome();
  writeJson(legacyConfig(home), { plugins: [writePlugin(path.join(home, 'legacy-plugin'))] });

  const stale = [];
  host.loadPlugins({
    host: 'test', env: {}, home, repoRoot: home, force: true,
    logger: { log() {}, warn: (...a) => stale.push(a.join(' ')), error() {} },
  });
  assert.equal(stale.length, 1, 'the load logged through the caller logger');

  host.resetPluginHost();

  // No logger is recorded now, so the same rule reaches `console` rather than the finished load's
  // logger — a direct `readConfiguredPlugins` call (the CLI, tests) must not write to a dead stream.
  const original = console.warn;
  const captured = [];
  console.warn = (...a) => captured.push(a.join(' '));
  try {
    host.readConfiguredPlugins({ env: {}, home });
  } finally {
    console.warn = original;
  }
  assert.equal(captured.filter((w) => /legacy_config_ignored/.test(w)).length, 1, JSON.stringify(captured));
  assert.equal(stale.length, 1, 'the reset load did not log through the previous load\'s logger');
});

