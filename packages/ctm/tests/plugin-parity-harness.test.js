'use strict';

// @test-inputs: ../lib/plugin-parity/expected.js ../lib/plugin-parity/drift.js ../lib/plugin-parity/collector.js
//   ../lib/plugin-parity/report.js ../lib/plugin-parity/reconcile.js ../lib/plugin-parity/harness-install.js

// (harness parity) — the pool's HARNESS plugins (the marketplace plugins a Claude Code or Codex
// install loads) kept in step across the pool.
//
//   A v1 expected value reconciles `hosts.ctm` exactly as before, and reads as an EMPTY harness
//          set (no real harness config is ever consulted for a v1 value)
//   Install engine: a MISSING entry runs `marketplace add` then `install`; a present entry runs
//          nothing; a marketplace the box already knows runs `install` only; a missing CLI / a failed
//          add / a failed install each classify to one code
//   The box report carries `plugins.harness.{claude,codex}`; the collector carries the per-box
//          harness drift per peer
//   No fixture names a real company, marketplace or plugin (neutral `acme-market`/`wsx-*`)
//   Nothing here ever uninstalls, and no spawned argv is a `login`/`auth` verb
//   union  the effective harness set is the register ∪ the plugin-contributed list, register wins
//
// Tier: UNIT. Everything is injected — the harness install engine, the harness inventory reader and the
// contributed-harness list are fakes, so no child process, no socket and no real `~/.claude`/`~/.codex`.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const expected = require('../lib/plugin-parity/expected');
const drift = require('../lib/plugin-parity/drift');
const { createPluginCollector } = require('../lib/plugin-parity/collector');
const report = require('../lib/plugin-parity/report');
const { reconcile } = require('../lib/plugin-parity/reconcile');
const install = require('../lib/plugin-parity/harness-install');

// ── fixtures (synthetic only) ─────────────────────────────────────────────────────────────

const SOURCE_A = 'https://example.invalid/acme-market.git';
const SOURCE_B = 'https://example.invalid/other-market.git';
const CLI = { claude: 'claude', codex: 'codex' };

function harnessEntry(plugin, marketplace = 'acme-market', source = SOURCE_A, extra = {}) {
  return { marketplace: { name: marketplace, source }, plugin, enabled: true, ...extra };
}

function harnessRecord(plugin, marketplace = 'acme-market', extra = {}) {
  return { id: `${plugin}@${marketplace}`, plugin, marketplace, version: null, enabled: true, source: 'registry', ...extra };
}

function inventory(host, plugins) {
  return { host, bootedAt: 1, plugins };
}

function ctmRecord(id, over = {}) {
  return { id, name: id, version: '1.0.0', commit: null, dirty: false, status: 'active', source: 'npm', ...over };
}

/** A v2 expected value; `harness` is `{ claude?: [...], codex?: [...] }`. */
function expectedV2({ ctm = [], harness = {}, strictExtras = false } = {}) {
  return {
    v: 2,
    plugins: ctm,
    setBy: 'owner',
    setAt: 1,
    strictExtras,
    harness: { claude: harness.claude || [], codex: harness.codex || [] },
  };
}

function boxReport(displayName, { ctm = [], harness } = {}) {
  const plugins = { ctm: inventory('ctm', ctm), memda: inventory('memda', ctm), configHash: 'h' };
  if (harness !== undefined) plugins.harness = { claude: [], codex: [], ...harness };
  return { instanceId: `m-${displayName}`, displayName, plugins };
}

/** A fake harness inventory reader: `{ claude: [...], codex: [...] }`, recording the hosts asked for. */
function fakeHarnessReader(map = {}) {
  const seen = [];
  const reader = (host) => { seen.push(host); return map[host] || []; };
  reader.seen = seen;
  return reader;
}

/** A fake harness install engine: records every `installHarness` call; never spawns. */
function fakeHarnessEngine(result = { status: 'installed' }) {
  const calls = [];
  return {
    calls,
    async installHarness(args) {
      calls.push(args);
      return typeof result === 'function' ? result(args) : result;
    },
  };
}

/** A stub CTM install engine (not exercised when the CTM half has no missing entries). */
function stubCtmEngine() {
  return { readManifest: () => ({ schema: 2, plugins: [] }), writeManifest() {}, syncConfig() {}, installOne: () => ({ status: 'installed' }) };
}

const CTX = { layout: { root: '/tmp/none', pluginsDir: '/tmp/none/plugins' }, deps: { fs: require('node:fs') } };

// ── the install engine ───────────────────────────────────────────────────────────

/** A fake spawn: `handlers` maps `"<cmd> <args joined>"` to a result or a function; records every call. */
function fakeSpawn(handlers = {}) {
  const calls = [];
  const run = async (cmd, args) => {
    calls.push([cmd, ...args]);
    const key = [cmd, ...args].join(' ');
    const handler = handlers[key];
    if (typeof handler === 'function') return handler(cmd, args);
    if (handler !== undefined) return handler;
    return { code: 0, stdout: '', stderr: '', missing: false };
  };
  run.calls = calls;
  return run;
}

describe('the harness install engine runs exactly the missing verbs', () => {
  test('claude: an unknown marketplace runs marketplace add then install, in that order', async () => {
    const run = fakeSpawn({ 'claude plugin marketplace list --json': { code: 0, stdout: '[]' } });
    const engine = install.createHarnessInstaller({ run });
    const result = await engine.installHarness({ host: 'claude', marketplace: { name: 'acme-market', source: SOURCE_A }, plugin: 'wsx-plugin', enabled: true });

    assert.equal(result.status, 'installed');
    assert.deepEqual(run.calls, [
      ['claude', 'plugin', 'marketplace', 'list', '--json'],
      ['claude', 'plugin', 'marketplace', 'add', SOURCE_A],
      ['claude', 'plugin', 'install', 'wsx-plugin@acme-market'],
    ]);
  });

  test('claude: a marketplace the box already knows runs install ONLY', async () => {
    const run = fakeSpawn({ 'claude plugin marketplace list --json': { code: 0, stdout: JSON.stringify([{ name: 'acme-market' }]) } });
    const engine = install.createHarnessInstaller({ run });
    const result = await engine.installHarness({ host: 'claude', marketplace: { name: 'acme-market', source: SOURCE_A }, plugin: 'wsx-plugin', enabled: true });

    assert.equal(result.status, 'installed');
    assert.deepEqual(run.calls, [
      ['claude', 'plugin', 'marketplace', 'list', '--json'],
      ['claude', 'plugin', 'install', 'wsx-plugin@acme-market'],
    ]);
  });

  test('codex: the verbs are `plugin marketplace add` then `plugin add`', async () => {
    const run = fakeSpawn({ 'codex plugin marketplace list': { code: 0, stdout: 'MARKETPLACE  ROOT\n' } });
    const engine = install.createHarnessInstaller({ run });
    const result = await engine.installHarness({ host: 'codex', marketplace: { name: 'acme-market', source: SOURCE_A }, plugin: 'wsx-plugin', enabled: true });

    assert.equal(result.status, 'installed');
    assert.deepEqual(run.calls, [
      ['codex', 'plugin', 'marketplace', 'list'],
      ['codex', 'plugin', 'marketplace', 'add', SOURCE_A],
      ['codex', 'plugin', 'add', 'wsx-plugin@acme-market'],
    ]);
  });

  test('a missing CLI classifies as cli_missing and never runs the later verbs', async () => {
    const run = fakeSpawn({ 'claude plugin marketplace list --json': { code: null, stdout: '', stderr: 'not found', missing: true } });
    const engine = install.createHarnessInstaller({ run });
    const result = await engine.installHarness({ host: 'claude', marketplace: { name: 'acme-market', source: SOURCE_A }, plugin: 'wsx-plugin', enabled: true });

    assert.equal(result.status, 'failed');
    assert.equal(result.code, 'cli_missing');
    assert.deepEqual(run.calls, [['claude', 'plugin', 'marketplace', 'list', '--json']]);
  });

  test('a failed marketplace add classifies as marketplace_add_failed and never installs', async () => {
    const run = fakeSpawn({
      'claude plugin marketplace list --json': { code: 0, stdout: '[]' },
      [`claude plugin marketplace add ${SOURCE_A}`]: { code: 1, stdout: '', stderr: 'nope' },
    });
    const engine = install.createHarnessInstaller({ run });
    const result = await engine.installHarness({ host: 'claude', marketplace: { name: 'acme-market', source: SOURCE_A }, plugin: 'wsx-plugin', enabled: true });

    assert.equal(result.status, 'failed');
    assert.equal(result.code, 'marketplace_add_failed');
    assert.equal(run.calls.length, 2, 'the install verb never ran');
  });

  test('a failed install classifies as plugin_install_failed', async () => {
    const run = fakeSpawn({
      'claude plugin marketplace list --json': { code: 0, stdout: JSON.stringify([{ name: 'acme-market' }]) },
      'claude plugin install wsx-plugin@acme-market': { code: 1, stdout: '', stderr: 'boom' },
    });
    const engine = install.createHarnessInstaller({ run });
    const result = await engine.installHarness({ host: 'claude', marketplace: { name: 'acme-market', source: SOURCE_A }, plugin: 'wsx-plugin', enabled: true });
    assert.equal(result.code, 'plugin_install_failed');
  });

  test('an unknown host or a malformed entry is refused without spawning anything', async () => {
    const run = fakeSpawn();
    const engine = install.createHarnessInstaller({ run });
    assert.equal((await engine.installHarness({ host: 'gemini', marketplace: { name: 'acme-market', source: SOURCE_A }, plugin: 'wsx-plugin' })).code, 'harness_host_unknown');
    assert.equal((await engine.installHarness({ host: 'claude', marketplace: { name: '', source: SOURCE_A }, plugin: 'wsx-plugin' })).code, 'harness_entry_invalid');
    assert.deepEqual(run.calls, []);
  });

  test('no spawned verb is ever login/auth/logout, and no uninstall verb exists', async () => {
    const run = fakeSpawn({ 'claude plugin marketplace list --json': { code: 0, stdout: '[]' } });
    const engine = install.createHarnessInstaller({ run });
    await engine.installHarness({ host: 'claude', marketplace: { name: 'acme-market', source: SOURCE_A }, plugin: 'wsx-plugin', enabled: true });
    await engine.installHarness({ host: 'codex', marketplace: { name: 'acme-market', source: SOURCE_A }, plugin: 'wsx-core', enabled: true });

    for (const argv of run.calls) {
      const flat = argv.join(' ').toLowerCase();
      assert.ok(!/\b(login|auth|logout|uninstall|remove)\b/.test(flat), `argv must not be a login/auth/uninstall verb: ${flat}`);
    }
    assert.equal(typeof engine.uninstallHarness, 'undefined', 'the engine has no uninstall surface');
  });

  test('parseMarketplaceNames reads the claude JSON list and the codex table', () => {
    assert.deepEqual(install.parseMarketplaceNames('claude', JSON.stringify([{ name: 'acme-market' }, { name: 'other-market' }])), ['acme-market', 'other-market']);
    assert.deepEqual(install.parseMarketplaceNames('claude', ''), []);
    assert.equal(install.parseMarketplaceNames('claude', 'not json').error, 'marketplace_list_unparsable');
    assert.deepEqual(install.parseMarketplaceNames('codex', 'MARKETPLACE  ROOT\nacme-market  /tmp/acme\nother-market  /tmp/other\n'), ['acme-market', 'other-market']);
  });

  test('installArgs copies the ctm-plugin verbs (claude install / codex add)', () => {
    assert.deepEqual(install.installArgs('claude', 'wsx-plugin@acme-market'), ['plugin', 'install', 'wsx-plugin@acme-market']);
    assert.deepEqual(install.installArgs('codex', 'wsx-plugin@acme-market'), ['plugin', 'add', 'wsx-plugin@acme-market']);
  });
});

// ── the effective set: register ∪ contributed (union + conflict rule) ────────────────────────────

describe('the effective harness set is the register ∪ the contributed list, register wins', () => {
  test('a v1 value reads as an empty harness set for both hosts', () => {
    assert.deepEqual(expected.effectiveHarness({ v: 1, plugins: [] }, () => []), { claude: [], codex: [] });
    assert.deepEqual(expected.effectiveHarness(null, () => []), { claude: [], codex: [] });
  });

  test('a contributed entry is unioned in; the register entry wins on the same id', () => {
    const value = expectedV2({ harness: { claude: [harnessEntry('wsx-plugin', 'acme-market', SOURCE_A)] } });
    const contributed = () => [
      { host: 'claude', marketplace: { name: 'acme-market', source: SOURCE_B }, plugin: 'wsx-plugin', enabled: false },
      { host: 'claude', marketplace: { name: 'other-market', source: SOURCE_B }, plugin: 'wsx-core', enabled: true },
    ];
    const set = expected.effectiveHarness(value, contributed);
    assert.deepEqual(set.claude.map((entry) => `${entry.plugin}@${entry.marketplace.name}`), ['wsx-core@other-market', 'wsx-plugin@acme-market']);
    const conflict = set.claude.find((entry) => entry.plugin === 'wsx-plugin');
    assert.equal(conflict.marketplace.source, SOURCE_A, 'the register source wins over the contributed one');
    assert.equal(conflict.enabled, true, 'the register enabled flag wins');
  });

  test('a hostile contributed list (throws / wrong shapes) contributes nothing, never throws', () => {
    assert.deepEqual(expected.effectiveHarness(expectedV2(), () => { throw new Error('boom'); }), { claude: [], codex: [] });
    assert.deepEqual(expected.effectiveHarness(expectedV2(), () => [null, { host: 'nope' }, { host: 'claude', plugin: 'x' }]), { claude: [], codex: [] });
  });

  test('defaultListHarnessPlugins is safe when the plugin host has no harness registry', () => {
    assert.deepEqual(expected.defaultListHarnessPlugins(), []);
  });
});

// ── the v2 validator ─────────────────────────────────────────────────────────────────────────────

describe('validateExpected: v2 accepts harness entries and refuses a bad one with one code', () => {
  test('a v2 value normalises to the sorted harness lists', () => {
    const result = expected.validateExpected(expectedV2({ harness: { claude: [harnessEntry('wsx-plugin')] } }));
    assert.equal(result.ok, true);
    assert.equal(result.value.v, 2);
    assert.deepEqual(result.value.harness, {
      claude: [{ marketplace: { name: 'acme-market', source: SOURCE_A }, plugin: 'wsx-plugin', enabled: true }],
      codex: [],
    });
  });

  test('a marketplace source with URL userinfo is spec_has_credentials', () => {
    const result = expected.validateExpected(expectedV2({ harness: { claude: [harnessEntry('wsx-plugin', 'acme-market', 'https://user:pass@example.invalid/acme.git')] } }));
    assert.deepEqual(result, { ok: false, code: 'spec_has_credentials', field: 'harness.claude[0].marketplace.source' });
  });

  test('a duplicate id and a bad plugin name each name their field', () => {
    const dup = expected.validateExpected(expectedV2({ harness: { claude: [harnessEntry('wsx-plugin'), harnessEntry('wsx-plugin')] } }));
    assert.equal(dup.code, 'duplicate_id');
    const bad = expected.validateExpected(expectedV2({ harness: { claude: [{ marketplace: { name: 'acme-market', source: SOURCE_A }, plugin: 'Bad Name' }] } }));
    assert.deepEqual(bad, { ok: false, code: 'entry_invalid', field: 'harness.claude[0].plugin' });
  });

  test('a v1 value carries NO harness key in its normalised output', () => {
    const result = expected.validateExpected({ v: 1, plugins: [], setBy: 'o', setAt: 1, strictExtras: false });
    assert.equal(result.ok, true);
    assert.equal(Object.prototype.hasOwnProperty.call(result.value, 'harness'), false);
  });
});

// ── adopt: buildExpectedFromReport carries the harness inventory ─────────────────────────────────

describe('buildExpectedFromReport adopts the box harness inventory', () => {
  test('a report with a harness block builds a v2 value that validates', () => {
    const report8 = boxReport('box-a', {
      ctm: [ctmRecord('wsx-ctm', { version: '1.0.0' })],
      harness: { claude: [harnessRecord('wsx-plugin', 'acme-market', { version: '1.2.3', source: SOURCE_A })] },
    });
    const value = expected.buildExpectedFromReport(report8, { setBy: 'owner', now: 7 });
    assert.equal(value.v, 2);
    assert.equal(value.setAt, 7);
    assert.deepEqual(value.harness.claude, [{ marketplace: { name: 'acme-market', source: SOURCE_A }, plugin: 'wsx-plugin', enabled: true, version: '1.2.3' }]);
    const check = expected.validateExpected(value, { run: () => ({ status: 1 }) });
    assert.equal(check.ok, true, 'an adopted value is always a valid expected set');
  });

  test('a report with no harness block keeps the v1 shape (no harness key)', () => {
    const value = expected.buildExpectedFromReport(boxReport('box-a', { ctm: [ctmRecord('wsx-ctm')] }), { setBy: 'owner', now: 1 });
    assert.equal(value.v, 1);
    assert.equal(Object.prototype.hasOwnProperty.call(value, 'harness'), false);
  });
});

// ── drift per box + the collector per peer ───────────────────────────────────────────────

describe('the drift and the collector carry the harness facts per box', () => {
  test('a box missing a harness entry is drift, with the missing row on the right host', () => {
    const box = drift.computeBoxDrift(
      expectedV2({ harness: { claude: [harnessEntry('wsx-plugin')], codex: [harnessEntry('wsx-core')] } }),
      boxReport('box-a', { harness: { claude: [] } }),
      { listHarnessPlugins: () => [] },
    );
    assert.equal(box.status, 'drift');
    assert.deepEqual(box.harness.claude.missing.map((row) => row.id), ['wsx-plugin@acme-market']);
    assert.deepEqual(box.harness.codex.missing.map((row) => row.id), ['wsx-core@acme-market']);
  });

  test('a present-but-disabled entry is disabled drift; a version mismatch is version drift', () => {
    const value = expectedV2({
      harness: {
        claude: [harnessEntry('wsx-plugin', 'acme-market', SOURCE_A, { version: '1.0.0' }), harnessEntry('wsx-core', 'acme-market', SOURCE_A, { version: '9.9.9' })],
      },
    });
    const box = drift.computeBoxDrift(value, boxReport('box-a', {
      harness: { claude: [harnessRecord('wsx-plugin', 'acme-market', { enabled: false }), harnessRecord('wsx-core', 'acme-market', { version: '0.0.1' })] },
    }), { listHarnessPlugins: () => [] });
    assert.deepEqual(box.harness.claude.disabled.map((row) => row.id), ['wsx-plugin@acme-market']);
    assert.deepEqual(box.harness.claude.version, [{ id: 'wsx-core@acme-market', expected: '9.9.9', actual: '0.0.1' }]);
  });

  test('an extra harness entry is reported, never removed', () => {
    const box = drift.computeBoxDrift(expectedV2({ harness: { claude: [] } }), boxReport('box-a', { harness: { claude: [harnessRecord('wsx-extra')] } }), { listHarnessPlugins: () => [] });
    assert.deepEqual(box.harness.claude.extra.map((row) => row.id), ['wsx-extra@acme-market']);
  });

  test('the collector fans the harness drift out per peer and folds it into the pool key', async () => {
    const value = expectedV2({ harness: { claude: [harnessEntry('wsx-plugin')] } });
    const collector = createPluginCollector({
      selfInstanceId: 'm-box-a',
      listMachines: () => [{ instanceId: 'm-box-a' }, { instanceId: 'm-box-b' }],
      readExpected: () => ({ value, rev: 3 }),
      runSelf: async () => boxReport('box-a', { harness: { claude: [harnessRecord('wsx-plugin')] } }),
      callPeer: async () => boxReport('box-b', { harness: { claude: [] } }),
      listHarnessPlugins: () => [],
      peerTimeoutMs: 50,
    });

    const view = await collector.collect({});
    const byMachine = Object.fromEntries(view.boxes.map((box) => [box.machineId, box]));
    assert.equal(byMachine['m-box-a'].status, 'parity');
    assert.equal(byMachine['m-box-b'].status, 'drift');
    assert.deepEqual(byMachine['m-box-b'].harness.claude.missing.map((row) => row.id), ['wsx-plugin@acme-market']);
    assert.equal(view.key.length, 64);
  });

  test('a contributed harness entry drifts a box even with an empty register', () => {
    const box = drift.computeBoxDrift(expectedV2(), boxReport('box-a', { harness: { codex: [] } }), {
      listHarnessPlugins: () => [{ host: 'codex', marketplace: { name: 'acme-market', source: SOURCE_A }, plugin: 'wsx-core', enabled: true }],
    });
    assert.equal(box.status, 'drift');
    assert.deepEqual(box.harness.codex.missing.map((row) => row.id), ['wsx-core@acme-market']);
  });
});

// ── the box report ───────────────────────────────────────────────────────────────────────

describe('the box report carries plugins.harness', () => {
  test('the report names both harness hosts, read through the injected seam', async () => {
    const seen = [];
    const out = await report.collectLocalPluginReport({
      pluginHost: { pluginInventory: () => inventory('ctm', []) },
      fetchMemdaInventory: async () => inventory('memda', []),
      readPins: () => [],
      readConfigSpecs: () => [],
      readHarnessInventory: (host) => { seen.push(host); return host === 'claude' ? [harnessRecord('wsx-plugin')] : []; },
      readHarnessReadiness: () => [],
    });
    assert.deepEqual(seen, ['claude', 'codex']);
    assert.deepEqual(out.plugins.harness, { claude: [harnessRecord('wsx-plugin')], codex: [], readiness: [] });
    assert.deepEqual(out.errors, {});
  });

  test('plugins.harness.readiness rides along from the injected cached reader', async () => {
    const probe = { key: 'wsx-cli', label: 'wsx-cli ready', state: 'ready', reason: 'exit_0', checkedAt: 'T' };
    const out = await report.collectLocalPluginReport({
      pluginHost: { pluginInventory: () => inventory('ctm', []) },
      fetchMemdaInventory: async () => inventory('memda', []),
      readPins: () => [],
      readConfigSpecs: () => [],
      readHarnessInventory: () => [],
      readHarnessReadiness: () => [probe],
    });
    assert.deepEqual(out.plugins.harness.readiness, [probe]);
    assert.deepEqual(out.errors, {});
  });

  test('a readiness reader that throws degrades to [] + plugins_harness_readiness', async () => {
    const out = await report.collectLocalPluginReport({
      pluginHost: { pluginInventory: () => inventory('ctm', []) },
      fetchMemdaInventory: async () => inventory('memda', []),
      readPins: () => [],
      readConfigSpecs: () => [],
      readHarnessInventory: () => [],
      readHarnessReadiness: () => { throw Object.assign(new Error('nope'), { code: 'harness_readiness_unreadable' }); },
    });
    assert.deepEqual(out.plugins.harness.readiness, []);
    assert.equal(out.errors.plugins_harness_readiness, 'harness_readiness_unreadable');
  });
});

// ── reconcile (install missing, never uninstall) ───────────────────────────────────

describe('reconcile installs the missing harness entries and nothing else', () => {
  test('a missing entry calls installHarness once; a present entry calls nothing', async () => {
    const engine = fakeHarnessEngine();
    const missing = await reconcile({
      ...CTX,
      expected: expectedV2({ harness: { claude: [harnessEntry('wsx-plugin')] } }),
      inventory: inventory('ctm', []),
      engine: stubCtmEngine(),
      harnessEngine: engine,
      readHarnessInventory: fakeHarnessReader({ claude: [] }),
      listHarnessPlugins: () => [],
    });
    assert.equal(engine.calls.length, 1);
    assert.deepEqual(engine.calls[0], { host: 'claude', marketplace: { name: 'acme-market', source: SOURCE_A }, plugin: 'wsx-plugin', enabled: true });
    assert.deepEqual(missing.harnessInstalled, [{ id: 'wsx-plugin@acme-market', host: 'claude' }]);
    assert.deepEqual(missing.harnessFailed, []);
    assert.equal(missing.pendingRestart, false, 'a harness install loads in the harness CLI, not this CTM process');

    const present = fakeHarnessEngine();
    const summary = await reconcile({
      ...CTX,
      expected: expectedV2({ harness: { claude: [harnessEntry('wsx-plugin')] } }),
      inventory: inventory('ctm', []),
      engine: stubCtmEngine(),
      harnessEngine: present,
      readHarnessInventory: fakeHarnessReader({ claude: [harnessRecord('wsx-plugin')] }),
      listHarnessPlugins: () => [],
    });
    assert.equal(present.calls.length, 0, 'a present entry is no work');
    assert.deepEqual(summary.harnessInstalled, []);
  });

  test('a disabled or version-mismatched entry is reported, never "installed"', async () => {
    const engine = fakeHarnessEngine();
    const summary = await reconcile({
      ...CTX,
      expected: expectedV2({
        harness: { claude: [harnessEntry('wsx-plugin', 'acme-market', SOURCE_A, { version: '1.0.0' }), harnessEntry('wsx-core')] },
      }),
      inventory: inventory('ctm', []),
      engine: stubCtmEngine(),
      harnessEngine: engine,
      readHarnessInventory: fakeHarnessReader({ claude: [harnessRecord('wsx-plugin', 'acme-market', { enabled: false, version: '2.0.0' })] }),
      listHarnessPlugins: () => [],
    });
    // `wsx-plugin` is present (disabled + version drift), so no install; `wsx-core` is missing.
    assert.deepEqual(engine.calls.map((call) => call.plugin), ['wsx-core']);
    assert.deepEqual(summary.harnessInstalled.map((row) => row.id), ['wsx-core@acme-market']);
  });

  test('SAFETY: a plugin-contributed entry is NOT installed on a boot/register pass, but its drift still shows', async () => {
    const contributed = [{ host: 'codex', marketplace: { name: 'acme-market', source: SOURCE_A }, plugin: 'wsx-core', enabled: true }];
    for (const trigger of ['boot', 'register']) {
      const engine = fakeHarnessEngine();
      const summary = await reconcile({
        ...CTX,
        expected: expectedV2(),
        inventory: inventory('ctm', []),
        engine: stubCtmEngine(),
        harnessEngine: engine,
        readHarnessInventory: fakeHarnessReader({ codex: [] }),
        listHarnessPlugins: () => contributed,
        trigger,
      });
      assert.equal(engine.calls.length, 0, `an unattended ${trigger} pass never installs a contributed entry`);
      assert.deepEqual(summary.harnessInstalled, []);
      assert.deepEqual(summary.harnessFailed, []);
    }
    // The drift is still visible (what the report / collector carry): the box is missing the entry.
    const box = drift.computeBoxDrift(expectedV2(), boxReport('box-a', { harness: { codex: [] } }), { listHarnessPlugins: () => contributed });
    assert.equal(box.status, 'drift');
    assert.deepEqual(box.harness.codex.missing.map((row) => row.id), ['wsx-core@acme-market']);
  });

  test('SAFETY: the owner Fix DOES install a plugin-contributed entry', async () => {
    const engine = fakeHarnessEngine();
    const summary = await reconcile({
      ...CTX,
      expected: expectedV2(),
      inventory: inventory('ctm', []),
      engine: stubCtmEngine(),
      harnessEngine: engine,
      readHarnessInventory: fakeHarnessReader({ codex: [] }),
      listHarnessPlugins: () => [{ host: 'codex', marketplace: { name: 'acme-market', source: SOURCE_A }, plugin: 'wsx-core', enabled: true }],
      trigger: 'fix',
    });
    assert.deepEqual(engine.calls.map((call) => call.plugin), ['wsx-core']);
    assert.deepEqual(summary.harnessInstalled, [{ id: 'wsx-core@acme-market', host: 'codex' }]);
  });

  test('SAFETY: a register-written entry installs on every trigger, including boot', async () => {
    for (const trigger of ['boot', 'register', 'fix']) {
      const engine = fakeHarnessEngine();
      await reconcile({
        ...CTX,
        expected: expectedV2({ harness: { claude: [harnessEntry('wsx-plugin')] } }),
        inventory: inventory('ctm', []),
        engine: stubCtmEngine(),
        harnessEngine: engine,
        readHarnessInventory: fakeHarnessReader({ claude: [] }),
        // A same-id CONTRIBUTED row must not downgrade the register row to "contributed": the register
        // entry wins the union, so it still installs on an unattended trigger.
        listHarnessPlugins: () => [{ host: 'claude', marketplace: { name: 'acme-market', source: SOURCE_A }, plugin: 'wsx-plugin', enabled: true }],
        trigger,
      });
      assert.deepEqual(engine.calls.map((call) => call.plugin), ['wsx-plugin'], `a register entry installs on ${trigger}`);
    }
  });

  test('on a conflict the register entry (and its source) wins, and it installs once', async () => {
    const engine = fakeHarnessEngine();
    await reconcile({
      ...CTX,
      expected: expectedV2({ harness: { claude: [harnessEntry('wsx-plugin', 'acme-market', SOURCE_A)] } }),
      inventory: inventory('ctm', []),
      engine: stubCtmEngine(),
      harnessEngine: engine,
      readHarnessInventory: fakeHarnessReader({ claude: [] }),
      listHarnessPlugins: () => [{ host: 'claude', marketplace: { name: 'acme-market', source: SOURCE_B }, plugin: 'wsx-plugin', enabled: true }],
    });
    assert.equal(engine.calls.length, 1);
    assert.equal(engine.calls[0].marketplace.source, SOURCE_A);
  });

  test('a v1 value never reads the harness config and does no harness work', async () => {
    const engine = fakeHarnessEngine();
    const reader = fakeHarnessReader({ claude: [harnessRecord('wsx-plugin')] });
    const summary = await reconcile({
      ...CTX,
      expected: { v: 1, plugins: [], setBy: 'owner', setAt: 1, strictExtras: false },
      inventory: inventory('ctm', []),
      engine: stubCtmEngine(),
      harnessEngine: engine,
      readHarnessInventory: reader,
      listHarnessPlugins: () => [],
    });
    assert.deepEqual(reader.seen, [], 'a v1 value reads no real harness config');
    assert.equal(engine.calls.length, 0);
    assert.deepEqual(summary.harnessInstalled, []);
  });

  test('strictExtras never reaches the harness engine (no uninstall of a harness extra)', async () => {
    const engine = fakeHarnessEngine();
    const added = [];
    const summary = await reconcile({
      ...CTX,
      expected: expectedV2({ harness: { claude: [harnessEntry('wsx-plugin')] }, strictExtras: true }),
      inventory: inventory('ctm', []),
      engine: stubCtmEngine(),
      harnessEngine: engine,
      readHarnessInventory: fakeHarnessReader({ claude: [harnessRecord('wsx-plugin'), harnessRecord('wsx-extra')] }),
      listHarnessPlugins: () => [],
      disabledList: { add: (ids) => { added.push(...ids); } },
    });
    assert.equal(engine.calls.length, 0, 'the present entry installs nothing');
    assert.deepEqual(added, [], 'a harness extra is never disabled through the CTM disabled list');
    assert.deepEqual(summary.harnessInstalled, []);
  });

  test('a harness engine that refuses is recorded per entry, never thrown', async () => {
    const engine = fakeHarnessEngine({ status: 'failed', code: 'cli_missing' });
    const summary = await reconcile({
      ...CTX,
      expected: expectedV2({ harness: { claude: [harnessEntry('wsx-plugin')] } }),
      inventory: inventory('ctm', []),
      engine: stubCtmEngine(),
      harnessEngine: engine,
      readHarnessInventory: fakeHarnessReader({ claude: [] }),
      listHarnessPlugins: () => [],
    });
    assert.deepEqual(summary.harnessFailed, [{ id: 'wsx-plugin@acme-market', host: 'claude', code: 'cli_missing' }]);
  });

  test('with no harness engine injected-but-unavailable, each missing entry is harness_engine_unavailable', async () => {
    const summary = await reconcile({
      ...CTX,
      expected: expectedV2({ harness: { claude: [harnessEntry('wsx-plugin')] } }),
      inventory: inventory('ctm', []),
      engine: stubCtmEngine(),
      harnessEngine: {},
      readHarnessInventory: fakeHarnessReader({ claude: [] }),
      listHarnessPlugins: () => [],
    });
    assert.equal(summary.harnessFailed[0].code, 'harness_engine_unavailable');
  });

  test('a harness inventory reader that throws reads as "nothing installed" for that host', async () => {
    const engine = fakeHarnessEngine();
    await reconcile({
      ...CTX,
      expected: expectedV2({ harness: { claude: [harnessEntry('wsx-plugin')] } }),
      inventory: inventory('ctm', []),
      engine: stubCtmEngine(),
      harnessEngine: engine,
      readHarnessInventory: () => { throw Object.assign(new Error('unreadable'), { code: 'harness_inventory_unreadable' }); },
      listHarnessPlugins: () => [],
    });
    assert.deepEqual(engine.calls.map((call) => call.plugin), ['wsx-plugin']);
  });
});
