'use strict';

// @test-inputs: ../lib/pool-config-adapters.js ../lib/pool-config-registry.js ../../shared/plugin-host/index.js

// The POOL-SIDE half of the additive `api.harness` backend selections — the
// `pool.harness.backend_selections` register and its `harnessBackendSelections` adapter (validate the
// value, write the CTM setting, then apply ONLY the CHANGED keys through `@memda/shared/plugin-host`).
//
// Everything here uses MADE-UP names (`wsx-plugin`, a selector `wsx_backend` with values `old`/`new`);
// core names no real backend, CLI, company, marketplace or plugin.
//
// Tier: UNIT. In-process only: a Map-backed settings store, the REAL adapters and the REAL plugin host
// loading a synthetic plugin directory under the OS temp root. No port, no server, no real CLI.

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createAdapters, lastBackendSelectionResult } = require('../lib/pool-config-adapters');
const registry = require('../lib/pool-config-registry');
const host = require('@memda/shared/plugin-host');

const KEY = 'pool.harness.backend_selections';
const SETTING = 'harness_backend_selections';
const ENTRY = { adapter: 'harnessBackendSelections', arg: SETTING, key: KEY };
const SELECTOR = 'wsx-plugin.wsx_backend';
const silent = { log() {}, warn() {}, error() {} };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-harness-backend-'));

// The CTM settings store the adapter reads/writes — the same three methods the ctmSetting adapter uses.
function makeSettings() {
  const map = new Map();
  return {
    map,
    getSetting(name, fallback) { return map.has(name) ? map.get(name) : fallback; },
    setSetting(name, value) { map.set(name, value); },
    deleteSetting(name) { map.delete(name); },
  };
}

// A synthetic plugin that registers ONE backend selector; its `apply` records every call into
// `globalThis.__hbCalls` so a test can prove how many times (and with which value) it ran. A UNIQUE
// directory per call, because `require` caches a plugin module by resolved path.
let seq = 0;
function loadSelectorPlugin({ id = 'wsx_backend', values = ['old', 'new'], applyBody = 'return { status: \'applied\' };' } = {}) {
  seq += 1;
  const dir = path.join(tmp, `hb-${seq}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'wsx-plugin', version: '1.0.0', main: 'index.js', memda: { apiVersion: 1 } }));
  fs.writeFileSync(path.join(dir, 'index.js'), `module.exports = { id: 'wsx-plugin', apiVersion: 1, activate(api) {
    api.harness.registerBackendSelector({
      id: ${JSON.stringify(id)},
      label: 'WSX backend',
      values: ${JSON.stringify(values)},
      apply(value, ctx) { globalThis.__hbCalls.push([value, ctx.now, ctx.key]); ${applyBody} },
    });
  } };`);
  host.resetPluginHost();
  host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: dir }, home: tmp, logger: silent, repoRoot: tmp });
}

beforeEach(() => {
  host.resetPluginHost();
  globalThis.__hbCalls = [];
});
after(() => {
  host.resetPluginHost();
  delete globalThis.__hbCalls;
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ── the register entry ─────────────────────────────────────────────────────────────────────────────

test('the registry declares pool.harness.backend_selections on harnessBackendSelections, scope pool, override:false', () => {
  const entry = registry.poolKeys().find((row) => row.key === KEY);
  assert.ok(entry, 'the register is declared');
  assert.deepEqual(entry, {
    key: KEY, scope: 'pool', adapter: 'harnessBackendSelections', arg: SETTING, policyRef: 'lib/pool-config-adapters.js:440', override: false,
  });
});

test('an unset register reads as "nothing flips" and treats the value as {} when the owner has written nothing', async () => {
  const settings = makeSettings();
  const adapters = createAdapters({ db: settings });
  assert.equal(await adapters.read(ENTRY), null, 'no row = unset (never a non-empty default)');
  // Applying the empty map writes the empty object and applies NOTHING.
  await adapters.apply(ENTRY, {});
  assert.deepEqual(settings.getSetting(SETTING), {});
  assert.deepEqual(globalThis.__hbCalls, [], 'no selector was applied');
  assert.deepEqual(await adapters.read(ENTRY), {});
});

// ── value validation ───────────────────────────────────────────────────────────────────────────────

test('the adapter refuses a non-object or a non-string value with a 4xx invalid_value refusal, writing nothing', async () => {
  const settings = makeSettings();
  const adapters = createAdapters({ db: settings });
  const isRefusal = (error) => error.status === 400 && error.upstream && error.upstream.code === 'invalid_value';
  for (const bad of ['wsx', 7, null, ['a'], { 'wsx-plugin.wsx_backend': 7 }, { 'wsx-plugin.wsx_backend': null }]) {
    await assert.rejects(() => adapters.apply(ENTRY, bad), isRefusal, `value ${JSON.stringify(bad)} is refused`);
  }
  assert.equal(settings.map.has(SETTING), false, 'a refused value never reached the store');
});

// ── apply calls the runner with only the CHANGED keys ───────────────────────────────────────────────

test('apply writes the CTM setting and runs only the changed keys through applyBackendSelections', async () => {
  loadSelectorPlugin();
  const settings = makeSettings();
  const adapters = createAdapters({ db: settings });

  await adapters.apply(ENTRY, { [SELECTOR]: 'new' });
  assert.deepEqual(settings.getSetting(SETTING), { [SELECTOR]: 'new' }, 'the whole map is stored');
  assert.equal(globalThis.__hbCalls.length, 1);
  assert.deepEqual(globalThis.__hbCalls[0].slice(0, 1), ['new']);
  assert.equal(globalThis.__hbCalls[0][2], SELECTOR);
  assert.deepEqual(lastBackendSelectionResult(), [{ key: SELECTOR, value: 'new', status: 'applied' }]);
});

test('a re-send of the SAME map applies nothing; changing one key applies only that key', async () => {
  // ONE host registering BOTH selectors, so the diff spans two keys.
  seq += 1;
  const dir = path.join(tmp, `hb-multi-${seq}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'wsx-plugin', version: '1.0.0', main: 'index.js', memda: { apiVersion: 1 } }));
  fs.writeFileSync(path.join(dir, 'index.js'), `module.exports = { id: 'wsx-plugin', apiVersion: 1, activate(api) {
    api.harness.registerBackendSelector({ id: 'wsx_backend', label: 'b', values: ['old', 'new'], apply(value, ctx) { globalThis.__hbCalls.push([value, ctx.key]); return { status: 'applied' }; } });
    api.harness.registerBackendSelector({ id: 'wsx_other', label: 'b', values: ['old', 'new'], apply(value, ctx) { globalThis.__hbCalls.push([value, ctx.key]); return { status: 'applied' }; } });
  } };`);
  host.resetPluginHost();
  host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: dir }, home: tmp, logger: silent, repoRoot: tmp });

  const settings = makeSettings();
  const adapters = createAdapters({ db: settings });
  await adapters.apply(ENTRY, { 'wsx-plugin.wsx_backend': 'old', 'wsx-plugin.wsx_other': 'old' });
  assert.deepEqual(globalThis.__hbCalls.map((c) => c[1]).sort(), ['wsx-plugin.wsx_backend', 'wsx-plugin.wsx_other'], 'both keys applied on the first write');

  globalThis.__hbCalls = [];
  await adapters.apply(ENTRY, { 'wsx-plugin.wsx_backend': 'old', 'wsx-plugin.wsx_other': 'old' });
  assert.deepEqual(globalThis.__hbCalls, [], 'an idempotent re-send applies nothing');

  await adapters.apply(ENTRY, { 'wsx-plugin.wsx_backend': 'new', 'wsx-plugin.wsx_other': 'old' });
  assert.deepEqual(globalThis.__hbCalls, [['new', 'wsx-plugin.wsx_backend']], 'only the changed key is applied');
});

test('the runner result keeps every status the runner can return (applied / not_installed / error)', async () => {
  seq += 1;
  const dir = path.join(tmp, `hb-status-${seq}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'wsx-plugin', version: '1.0.0', main: 'index.js', memda: { apiVersion: 1 } }));
  fs.writeFileSync(path.join(dir, 'index.js'), `module.exports = { id: 'wsx-plugin', apiVersion: 1, activate(api) {
    api.harness.registerBackendSelector({ id: 'wsx_applied', label: 'b', values: ['new'], apply() { return { status: 'applied' }; } });
    api.harness.registerBackendSelector({ id: 'wsx_missing', label: 'b', values: ['new'], apply() { return { status: 'not_installed', detail: 'no wsxcli' }; } });
    api.harness.registerBackendSelector({ id: 'wsx_boom', label: 'b', values: ['new'], apply() { throw new Error('boom'); } });
  } };`);
  host.resetPluginHost();
  host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: dir }, home: tmp, logger: silent, repoRoot: tmp });

  const adapters = createAdapters({ db: makeSettings() });
  await adapters.apply(ENTRY, { 'wsx-plugin.wsx_applied': 'new', 'wsx-plugin.wsx_missing': 'new', 'wsx-plugin.wsx_boom': 'new' });
  assert.deepEqual(lastBackendSelectionResult(), [
    { key: 'wsx-plugin.wsx_applied', value: 'new', status: 'applied' },
    { key: 'wsx-plugin.wsx_missing', value: 'new', status: 'not_installed', detail: 'no wsxcli' },
    { key: 'wsx-plugin.wsx_boom', value: 'new', status: 'error', detail: 'boom' },
  ]);
});

test('clear removes the stored setting (a pool-wide clear by the owner)', async () => {
  const settings = makeSettings();
  const adapters = createAdapters({ db: settings });
  await adapters.apply(ENTRY, {});
  assert.ok(settings.map.has(SETTING));
  await adapters.clear(ENTRY);
  assert.equal(settings.map.has(SETTING), false);
  assert.equal(await adapters.read(ENTRY), null);
});
