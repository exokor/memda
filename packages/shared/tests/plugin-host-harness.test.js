'use strict';

// The additive `api.harness` namespace — expected plugins, backend selectors and
// `applyBackendSelections`. Everything below uses MADE-UP names (`acme-market`, `wsx-plugin`, a
// backend selector `wsx_backend` with values `old`/`new`, a CLI `wsxcli`); core names no real
// backend, CLI, company, marketplace or plugin.

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const host = require('../plugin-host');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-host-harness-'));
const silent = { log() {}, warn() {}, error() {} };

function writePlugin(name, body) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', main: 'index.js', memda: { apiVersion: 1 } }));
  fs.writeFileSync(path.join(dir, 'index.js'), body);
  return dir;
}

function loadCaptured(name, body, opts = {}) {
  const dir = writePlugin(name, body);
  host.resetPluginHost();
  const status = host.loadPlugins({
    host: 'test',
    env: { MEMDA_PLUGINS: dir, ...(opts.env || {}) },
    home: tmp,
    logger: silent,
    repoRoot: tmp,
  });
  return { dir, status, api: globalThis.__pluginHostTestCaptured };
}

beforeEach(() => host.resetPluginHost());
after(() => {
  host.resetPluginHost();
  delete globalThis.__pluginHostTestCaptured;
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ── api.harness.addExpectedPlugin ──────────────────────────────────────────────────────────────

test('addExpectedPlugin registers the declared entry (default enabled) and listHarnessPlugins reads it back', () => {
  const { api } = loadCaptured('exp-ok', `module.exports = { id: 'wsx-plugin', apiVersion: 1, activate(api) {
    api.harness.addExpectedPlugin({ host: 'claude', marketplace: { name: 'acme-market', source: 'https://example.invalid/acme-market' }, plugin: 'wsx' });
  } };`);
  void api;
  assert.deepEqual(host.listHarnessPlugins(), [
    { host: 'claude', marketplace: { name: 'acme-market', source: 'https://example.invalid/acme-market' }, plugin: 'wsx', enabled: true, pluginId: 'wsx-plugin' },
  ]);
});

test('addExpectedPlugin keeps load order across plugins and honours enabled:false', () => {
  const a = writePlugin('exp-a', `module.exports = { id: 'wsx-plugin', apiVersion: 1, activate(api) {
    api.harness.addExpectedPlugin({ host: 'codex', marketplace: { name: 'acme-market', source: 'acme/market' }, plugin: 'wsx-one' });
  } };`);
  const b = writePlugin('exp-b', `module.exports = { id: 'other-plugin', apiVersion: 1, activate(api) {
    api.harness.addExpectedPlugin({ host: 'claude', marketplace: { name: 'acme-market', source: 'acme/market' }, plugin: 'wsx-two', enabled: false });
  } };`);
  host.resetPluginHost();
  const status = host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: `${a}${path.delimiter}${b}` }, home: tmp, logger: silent, repoRoot: tmp });
  assert.deepEqual(status.plugins.map((p) => p.id), ['wsx-plugin', 'other-plugin']);
  assert.deepEqual(host.listHarnessPlugins().map((e) => [e.plugin, e.enabled, e.pluginId]), [
    ['wsx-one', true, 'wsx-plugin'],
    ['wsx-two', false, 'other-plugin'],
  ]);
});

test('addExpectedPlugin refuses a bad host, name, source or enabled', () => {
  const { api } = loadCaptured('exp-bad', `module.exports = { id: 'wsx-plugin', apiVersion: 1, activate(api) { globalThis.__pluginHostTestCaptured = api; } };`);
  const base = { host: 'claude', marketplace: { name: 'acme-market', source: 'acme/market' }, plugin: 'wsx' };
  assert.throws(() => api.harness.addExpectedPlugin({ ...base, host: 'vscode' }), /host must be one of claude, codex/);
  assert.throws(() => api.harness.addExpectedPlugin({ ...base, plugin: 'WSX' }), /invalid plugin "WSX"/);
  assert.throws(() => api.harness.addExpectedPlugin({ ...base, plugin: '-bad' }), /invalid plugin/);
  assert.throws(() => api.harness.addExpectedPlugin({ ...base, marketplace: { name: 'ACME', source: 'x' } }), /invalid marketplace\.name/);
  assert.throws(() => api.harness.addExpectedPlugin({ ...base, marketplace: { name: 'acme-market', source: '' } }), /marketplace\.source must be a non-empty string/);
  assert.throws(() => api.harness.addExpectedPlugin({ ...base, marketplace: { name: 'acme-market', source: 'https://user:pass@example.invalid/m' } }), /must not carry URL userinfo/);
  assert.throws(() => api.harness.addExpectedPlugin({ ...base, enabled: 'yes' }), /enabled must be a boolean/);
  // Nothing registered by the refusals above.
  assert.deepEqual(host.listHarnessPlugins(), []);
});

// ── api.harness.registerBackendSelector + applyBackendSelections ────────────────────────────────

let selSeq = 0;
function selectorPlugin(body) {
  selSeq += 1;
  // A UNIQUE directory per call: `require` caches a plugin module by resolved path, so reusing one
  // name would hand a later test the first test's cached `activate`.
  return loadCaptured(`sel-${selSeq}`, `module.exports = { id: 'wsx-plugin', apiVersion: 1, activate(api) { globalThis.__pluginHostTestCaptured = api; ${body} } };`);
}

test('registerBackendSelector keys by <pluginId>.<id> and listBackendSelectors reads the shape back', () => {
  const { api } = selectorPlugin(`api.harness.registerBackendSelector({ id: 'wsx_backend', label: 'WSX backend', values: ['old', 'new'], apply: () => ({ status: 'applied' }) });`);
  assert.deepEqual(host.listBackendSelectors(), [
    { key: 'wsx-plugin.wsx_backend', label: 'WSX backend', values: ['old', 'new'], pluginId: 'wsx-plugin' },
  ]);
  // The registry key is what applyBackendSelections looks up.
  return host.applyBackendSelections({ 'wsx-plugin.wsx_backend': 'new' }, { now: 'T' }).then((rows) => {
    assert.deepEqual(rows, [{ key: 'wsx-plugin.wsx_backend', value: 'new', status: 'applied' }]);
    void api;
  });
});

test('registerBackendSelector refuses a bad id, label, values or apply', () => {
  const { api } = selectorPlugin('');
  const ok = { id: 'wsx_backend', label: 'WSX backend', values: ['old'], apply: () => ({ status: 'applied' }) };
  assert.throws(() => api.harness.registerBackendSelector({ ...ok, id: 'Bad-ID' }), /invalid backend selector id/);
  assert.throws(() => api.harness.registerBackendSelector({ ...ok, id: 'has.dot' }), /invalid backend selector id/);
  assert.throws(() => api.harness.registerBackendSelector({ ...ok, label: '' }), /label must be a non-empty string/);
  assert.throws(() => api.harness.registerBackendSelector({ ...ok, values: [] }), /values must be a non-empty array of strings/);
  assert.throws(() => api.harness.registerBackendSelector({ ...ok, values: ['old', 7] }), /values must be a non-empty array of strings/);
  assert.throws(() => api.harness.registerBackendSelector({ ...ok, apply: 'nope' }), /apply must be a function/);
  // A duplicate <pluginId>.<id> is refused too.
  api.harness.registerBackendSelector(ok);
  assert.throws(() => api.harness.registerBackendSelector(ok), /already registered/);
});

test('applyBackendSelections: an empty map applies nothing', async () => {
  selectorPlugin(`api.harness.registerBackendSelector({ id: 'wsx_backend', label: 'b', values: ['old', 'new'], apply: () => ({ status: 'applied' }) });`);
  assert.deepEqual(await host.applyBackendSelections({}), []);
  assert.deepEqual(await host.applyBackendSelections(undefined), []);
});

test('applyBackendSelections: a registered key with a valid value calls apply once with the value and ctx', async () => {
  const calls = [];
  selectorPlugin(`api.harness.registerBackendSelector({ id: 'wsx_backend', label: 'b', values: ['old', 'new'], apply: (value, ctx) => { globalThis.__wsxCalls.push([value, ctx.now, ctx.key, ctx.pluginId]); return { status: 'not_installed', detail: 'no wsxcli' }; } });`);
  globalThis.__wsxCalls = calls;
  const rows = await host.applyBackendSelections({ 'wsx-plugin.wsx_backend': 'old' }, { now: 'T0' });
  delete globalThis.__wsxCalls;
  assert.deepEqual(calls, [['old', 'T0', 'wsx-plugin.wsx_backend', 'wsx-plugin']]);
  assert.deepEqual(rows, [{ key: 'wsx-plugin.wsx_backend', value: 'old', status: 'not_installed', detail: 'no wsxcli' }]);
});

test('applyBackendSelections: an unknown selector and an invalid value are skipped, never applied', async () => {
  let applied = 0;
  selectorPlugin(`api.harness.registerBackendSelector({ id: 'wsx_backend', label: 'b', values: ['old', 'new'], apply: () => { globalThis.__wsxApplied = (globalThis.__wsxApplied || 0) + 1; return { status: 'applied' }; } });`);
  globalThis.__wsxApplied = 0;
  const rows = await host.applyBackendSelections({
    'wsx-plugin.wsx_backend': 'ancient',
    'other-plugin.wsx_backend': 'old',
  });
  applied = globalThis.__wsxApplied;
  delete globalThis.__wsxApplied;
  assert.equal(applied, 0, 'neither row applied');
  assert.deepEqual(rows, [
    { key: 'wsx-plugin.wsx_backend', value: 'ancient', status: 'skipped', reason: 'invalid_value' },
    { key: 'other-plugin.wsx_backend', value: 'old', status: 'skipped', reason: 'unknown_selector' },
  ]);
});

test('applyBackendSelections: a throwing apply or a bad return becomes status error (never rejects)', async () => {
  selectorPlugin(`
    api.harness.registerBackendSelector({ id: 'throws', label: 'b', values: ['old'], apply: () => { throw new Error('boom'); } });
    api.harness.registerBackendSelector({ id: 'bad', label: 'b', values: ['old'], apply: () => null });
  `);
  const rows = await host.applyBackendSelections({ 'wsx-plugin.throws': 'old', 'wsx-plugin.bad': 'old' });
  assert.deepEqual(rows, [
    { key: 'wsx-plugin.throws', value: 'old', status: 'error', detail: 'boom' },
    { key: 'wsx-plugin.bad', value: 'old', status: 'error', detail: 'apply() returned an unexpected result' },
  ]);
});

test('applyBackendSelections: only the CHANGED key is applied when a caller passes the changed subset', async () => {
  // The adapter computes the changed subset; here we prove the runner applies exactly what it is given.
  selectorPlugin(`api.harness.registerBackendSelector({ id: 'wsx_backend', label: 'b', values: ['old', 'new'], apply: () => ({ status: 'applied' }) });`);
  const rows = await host.applyBackendSelections({ 'wsx-plugin.wsx_backend': 'new' });
  assert.deepEqual(rows, [{ key: 'wsx-plugin.wsx_backend', value: 'new', status: 'applied' }]);
});

// ── api.harness.registerReadinessProbe validation ───────────────────────────────────────────────

test('registerReadinessProbe stores the probe (default exitMap/timeout) and listReadinessProbes reads it', () => {
  const { api } = loadCaptured('probe-ok', `module.exports = { id: 'wsx-plugin', apiVersion: 1, activate(api) {
    api.harness.registerReadinessProbe({ id: 'wsx_ready', label: 'WSX ready', command: 'wsxcli', args: ['auth-status'] });
  } };`);
  void api;
  assert.deepEqual(host.listReadinessProbes(), [
    {
      key: 'wsx-plugin.wsx_ready',
      id: 'wsx_ready',
      label: 'WSX ready',
      command: 'wsxcli',
      args: ['auth-status'],
      exitMap: { 0: 'authenticated', 1: 'not_authenticated', 3: 'unverified' },
      timeoutMs: 20000,
      pluginId: 'wsx-plugin',
    },
  ]);
});

test('registerReadinessProbe refuses a login command or argument with harness_probe_login_refused', () => {
  const { api } = loadCaptured('probe-login', `module.exports = { id: 'wsx-plugin', apiVersion: 1, activate(api) { globalThis.__pluginHostTestCaptured = api; } };`);
  const isRefusal = (error) => error instanceof TypeError && error.code === 'harness_probe_login_refused';
  const base = { id: 'wsx_ready', label: 'WSX ready', command: 'wsxcli' };
  assert.throws(() => api.harness.registerReadinessProbe({ ...base, args: ['login'] }), isRefusal);
  assert.throws(() => api.harness.registerReadinessProbe({ ...base, args: ['auth', 'login'] }), isRefusal);
  assert.throws(() => api.harness.registerReadinessProbe({ ...base, command: 'wsxcli-login' }), isRefusal);
  assert.throws(() => api.harness.registerReadinessProbe({ ...base, command: 'auth' }), isRefusal);
  assert.throws(() => api.harness.registerReadinessProbe({ ...base, args: ['--reauth'] }), isRefusal);
  assert.throws(() => api.harness.registerReadinessProbe({ ...base, args: ['sign-in'] }), isRefusal);
  // `auth-status` is allowed (the guard is not a blanket `auth` block).
  api.harness.registerReadinessProbe({ ...base, args: ['auth-status'] });
  assert.equal(host.listReadinessProbes().length, 1);
});

test('registerReadinessProbe refuses a bad command, args, exitMap or timeout', () => {
  const { api } = loadCaptured('probe-bad', `module.exports = { id: 'wsx-plugin', apiVersion: 1, activate(api) { globalThis.__pluginHostTestCaptured = api; } };`);
  const ok = { id: 'wsx_ready', label: 'WSX ready', command: 'wsxcli' };
  assert.throws(() => api.harness.registerReadinessProbe({ ...ok, command: 'wsx cli' }), /invalid readiness probe command/);
  assert.throws(() => api.harness.registerReadinessProbe({ ...ok, command: './wsxcli' }), /invalid readiness probe command/);
  assert.throws(() => api.harness.registerReadinessProbe({ ...ok, args: 'auth-status' }), /args must be an array of strings/);
  assert.throws(() => api.harness.registerReadinessProbe({ ...ok, args: [1] }), /args must be an array of strings/);
  assert.throws(() => api.harness.registerReadinessProbe({ ...ok, exitMap: [] }), /exitMap must be an object/);
  assert.throws(() => api.harness.registerReadinessProbe({ ...ok, exitMap: { x: 'authenticated' } }), /exitMap key "x"/);
  assert.throws(() => api.harness.registerReadinessProbe({ ...ok, timeoutMs: 0 }), /timeoutMs must be an integer > 0/);
  // An absolute path is a valid command.
  api.harness.registerReadinessProbe({ ...ok, command: '/usr/local/bin/wsxcli' });
  assert.equal(host.listReadinessProbes().length, 1);
});

// ── reset clears the three registries ──────────────────────────────────────────────────────────

test('resetPluginHost clears all three harness registries', () => {
  selectorPlugin(`
    api.harness.addExpectedPlugin({ host: 'claude', marketplace: { name: 'acme-market', source: 'acme/market' }, plugin: 'wsx' });
    api.harness.registerBackendSelector({ id: 'wsx_backend', label: 'b', values: ['old'], apply: () => ({ status: 'applied' }) });
    api.harness.registerReadinessProbe({ id: 'wsx_ready', label: 'WSX ready', command: 'wsxcli' });
  `);
  assert.equal(host.listHarnessPlugins().length, 1);
  assert.equal(host.listBackendSelectors().length, 1);
  assert.equal(host.listReadinessProbes().length, 1);
  host.resetPluginHost();
  assert.deepEqual(host.listHarnessPlugins(), []);
  assert.deepEqual(host.listBackendSelectors(), []);
  assert.deepEqual(host.listReadinessProbes(), []);
});

test('the host advertises the harness.v1 feature', () => {
  assert.ok(host.getStatus().features.includes('harness.v1'));
  assert.ok(host.HOST_API_FEATURES.includes('harness.v1'));
});
