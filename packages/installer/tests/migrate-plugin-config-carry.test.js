'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The legacy home's `config.json` — the plugin HOST's own config — lists a plugin directory
// under `<H>/<legacy dir>/plugins/p` in its top-level `plugins` array. The file step used to classify
// the home-root `config.json` as `copy` (lib/migrate/file-classes.json `home["config.json"]`), so it
// was carried BYTE FOR BYTE and kept the absolute LEGACY path; once the legacy directory moved aside
// the host resolved nothing and loaded 0 plugins -- the failure mode the former `todo` marker recorded:
//
//   the byte-copied config.json keeps the legacy absolute path <H>/<legacy dir>/plugins/p, so after
//   that directory moves aside the host cannot resolve it.
//
// The manifest now classes it `{ "transform": "plugin-host-config-json" }`, a transform that maps ONLY
// the `plugins` array's string entries through mapPath: an absolute directory under the legacy home
// moves into the new home; a package name, a relative path, an absolute path outside the home and a
// non-string entry are kept verbatim; every other key rides byte for byte.
//
// The fixture is SYNTHETIC, under `tmpDir()`; no real home, no service, no port, no network. Every
// brand name comes from lib/brand.js, never a literal. In this tree brand.js LEGACY and CURRENT are
// equal field for field (the export is what separates `.memda` from `.memda`), so the fixture puts the
// legacy install and the target HOME in two DISTINCT directories; the brand-parameterized scenarios run
// under both the identity (tools) and the export's memda -> memda pair, injected.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { runMigrate } = require('../lib/migrate');
const { CURRENT, LEGACY } = require('../lib/brand');
const { transformers } = require('../lib/migrate/files');
const mapsModule = require('../lib/migrate/maps');
const host = require('@memda/shared/plugin-host');
const { tmpDir, stoppedCheckout } = require('./helpers');

const PORT = 4599;
const TRANSFORM = 'plugin-host-config-json';

// brand.js CURRENT as the export leaves it (the export's renameText: Memda x5,
// MEMDA x3, memda x4, position-aligned with LEGACY.spellings).
const EXPORT_CURRENT = Object.freeze({
  homeDirName: '.memda',
  spellings: Object.freeze(['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda']),
  brainDbFile: 'memda-brain.db',
  brainIdentityFile: 'memda-brain-identity.json',
  identityPrefix: 'memda-',
});

// The two brand pairs the brand-parameterized scenarios run under: the identity (tools) and the
// export's memda -> memda map, injected.
const PAIRS = [
  { label: 'tools', brand: { legacy: LEGACY, current: CURRENT } },
  { label: 'export', brand: { legacy: LEGACY, current: EXPORT_CURRENT } },
];

const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

const silent = { log() {}, warn() {}, error() {} };

// A minimal, valid plugin directory the host can resolve: the package.json its manifest reader wants
// and an entry module exporting the shape `loadPlugins` activates.
function writePlugin(dir) {
  write(path.join(dir, 'package.json'), JSON.stringify({ name: 'carry-fixture', version: '1.0.0', main: 'index.js', memda: { apiVersion: 1 } }));
  write(path.join(dir, 'index.js'), "module.exports = { id: 'carry-fixture', apiVersion: 1, activate() {} };\n");
}

// The minimal home a run needs to complete, mirroring tests/migrate-agent-config.test.js's fixture.
function writeHomeScaffold(legacyRoot) {
  write(path.join(legacyRoot, 'data', 'vapid.json'), '{ "publicKey": "PUB", "privateKey": "PRIV" }\n');
  write(path.join(legacyRoot, 'data', 'config.json'), '{\n  "port": 3456\n}\n');
  write(path.join(legacyRoot, 'data', '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');
  write(path.join(legacyRoot, 'live-data', 'state.json'), '{ "ok": true }\n');
}

// The legacy install lives at `<base>/source-home/<legacy dir>` and the target HOME at
// `<base>/target-home` — TWO distinct directories, so a path under the source maps into the target in
// either brand (in tools brand.js LEGACY.homeDirName === CURRENT.homeDirName, so the brand alone cannot
// tell the two homes apart). An absolute path under `base` (a SIBLING of `source-home`) is genuinely
// outside the legacy home and never maps.
function fixture(t, brand) {
  const base = tmpDir(t, 'migrate-plugin-config-carry-');
  const sourceHome = path.join(base, 'source-home');
  const targetHome = path.join(base, 'target-home');
  const legacyRoot = path.join(sourceHome, brand.legacy.homeDirName);
  fs.mkdirSync(targetHome, { recursive: true });
  return { base, sourceHome, targetHome, legacyRoot, stage: path.join(base, 'stage') };
}

const carriedConfig = (f, brand) => path.join(f.targetHome, brand.current.homeDirName, 'config.json');
const newHomePlugin = (f, brand, name) => path.join(f.targetHome, brand.current.homeDirName, 'plugins', name);

// A real apply with every system seam injected (nothing is spawned or started), mirroring
// tests/migrate-from-staged-identity.test.js.
const applyOptions = (f, brand, extra = {}) => ({
  from: f.legacyRoot,
  home: f.targetHome,
  brand,
  verb: 'apply',
  homedir: f.targetHome,
  platform: 'linux',
  port: PORT,
  integrations: {
    planIntegrations: () => ({ items: [], refusals: [] }),
    applyIntegrations: () => ({ applied: [], backedUp: [] }),
    finalizeIntegrations: () => ({ removed: [] }),
    rollbackIntegrations: () => ({ restored: [] }),
  },
  service: { startService: async () => ({ running: true, pid: 4242 }), stopService: async () => ({ stopped: true }) },
  exec: (file, args = []) => (args.includes('is-active') ? { status: 0, stdout: 'inactive\n', stderr: '' } : { status: 0, stdout: '', stderr: '' }),
  log: () => {},
  ...stoppedCheckout(f.base),
  ...extra,
});

async function stageThenApply(f, brand, extra = {}) {
  const synced = await runMigrate({
    verb: 'sync', from: f.legacyRoot, brand, stage: f.stage, homedir: f.targetHome, platform: 'linux', sandbox: true, minFreeGb: 0, log: () => {},
  });
  assert.equal(synced.exitCode, 0, `stage run: ${JSON.stringify(synced.refusals)}`);
  return runMigrate(applyOptions(f, brand, { fromStaged: f.stage, ...extra }));
}

// The host is tools-branded (packages/shared/plugin-host reads `<home>/.memda`), so a load is meaningful only
// under the identity pair, where the carried config lands in the directory the host opens.
const loadPlugins = (f) => {
  host.resetPluginHost();
  return host.loadPlugins({ host: 'test', env: { HOME: f.targetHome }, home: f.targetHome, logger: silent, repoRoot: f.targetHome, force: true });
};

// ---- the migrated home loads the plugin its carried config names ---------------------------------

test('the migrated home loads the plugin its carried config names', async (t) => {
  const brand = { legacy: LEGACY, current: CURRENT };
  const f = fixture(t, brand);
  const pluginDir = path.join(f.legacyRoot, 'plugins', 'p');
  writePlugin(pluginDir);
  write(path.join(f.legacyRoot, 'config.json'), `${JSON.stringify({ plugins: [pluginDir] }, null, 2)}\n`);
  writeHomeScaffold(f.legacyRoot);

  const result = await runMigrate(applyOptions(f, brand));
  assert.equal(result.exitCode, 0, `the run must succeed: ${JSON.stringify(result.refusals)}`);

  assert.equal(fs.existsSync(carriedConfig(f, brand)), true, 'the home-root config.json is carried by the run');
  const parsed = JSON.parse(fs.readFileSync(carriedConfig(f, brand), 'utf8'));
  assert.deepEqual(parsed.plugins, [newHomePlugin(f, brand, 'p')], 'the carried plugin path names the NEW home');
  assert.equal(fs.existsSync(path.join(newHomePlugin(f, brand, 'p'), 'index.js')), true, 'the plugin bytes land in the new home');

  fs.renameSync(f.legacyRoot, `${f.legacyRoot}-aside`);
  const status = loadPlugins(f);
  assert.deepEqual(status.plugins.map((p) => p.status), ['active'], `carried config: ${fs.readFileSync(carriedConfig(f, brand), 'utf8')}`);
});

test('a --stage then --from-staged apply carries the mapped plugin path just the same', async (t) => {
  const brand = { legacy: LEGACY, current: CURRENT };
  const f = fixture(t, brand);
  const pluginDir = path.join(f.legacyRoot, 'plugins', 'p');
  writePlugin(pluginDir);
  write(path.join(f.legacyRoot, 'config.json'), `${JSON.stringify({ plugins: [pluginDir] }, null, 2)}\n`);
  writeHomeScaffold(f.legacyRoot);

  const result = await stageThenApply(f, brand);
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.ok(result.fromStaged && result.fromStaged.renamed, 'the stage was promoted by rename');

  const parsed = JSON.parse(fs.readFileSync(carriedConfig(f, brand), 'utf8'));
  assert.deepEqual(parsed.plugins, [newHomePlugin(f, brand, 'p')]);
  assert.equal(parsed.plugins[0].includes(f.stage), false, 'the carried path never names the stage');

  fs.renameSync(f.legacyRoot, `${f.legacyRoot}-aside`);
  const status = loadPlugins(f);
  assert.deepEqual(status.plugins.map((p) => p.status), ['active']);
});

// ---- only in-home absolute paths move; everything else is verbatim (both brand pairs) -----------

for (const { label, brand } of PAIRS) {
  test(`[${label}] the transform moves an in-home plugin path and keeps every other entry verbatim`, async (t) => {
    const f = fixture(t, brand);
    const homePlugin = path.join(f.legacyRoot, 'plugins', 'p');
    const outsidePlugin = path.join(f.base, 'outside', 'p'); // absolute, but outside the home
    writePlugin(homePlugin);
    writePlugin(outsidePlugin);
    const relativeEntry = './plugins/rel';
    const packageEntry = 'carry-fixture';
    const nonString = { name: 'not-a-spec' };
    write(path.join(f.legacyRoot, 'config.json'), `${JSON.stringify({
      plugins: [homePlugin, outsidePlugin, relativeEntry, packageEntry, nonString],
      pluginsDisabled: [packageEntry],
    }, null, 2)}\n`);
    writeHomeScaffold(f.legacyRoot);

    const result = await runMigrate(applyOptions(f, brand));
    assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));

    const parsed = JSON.parse(fs.readFileSync(carriedConfig(f, brand), 'utf8'));
    assert.deepEqual(parsed.plugins, [newHomePlugin(f, brand, 'p'), outsidePlugin, relativeEntry, packageEntry, nonString]);
    assert.deepEqual(parsed.pluginsDisabled, [packageEntry], 'a non-plugins key rides byte for byte');

    // The same rule through the transformer alone, with no copy path in the way.
    const maps = mapsModule.createMaps({ legacy: brand.legacy, current: brand.current, fromHome: f.sourceHome, toHome: f.targetHome });
    const direct = JSON.parse(transformers[TRANSFORM](fs.readFileSync(carriedConfig(f, brand), 'utf8'), maps));
    assert.deepEqual(direct.plugins, parsed.plugins, 'a second run of the transform over its own output changes nothing');
  });

  // ---- a second apply is a byte no-op ----------------------------------------------------------

  test(`[${label}] a second apply leaves the carried config byte-identical`, async (t) => {
    const f = fixture(t, brand);
    const pluginDir = path.join(f.legacyRoot, 'plugins', 'p');
    writePlugin(pluginDir);
    write(path.join(f.legacyRoot, 'config.json'), `${JSON.stringify({ plugins: [pluginDir, 'carry-fixture', './rel'], pluginsDisabled: [] }, null, 2)}\n`);
    writeHomeScaffold(f.legacyRoot);

    const first = await runMigrate(applyOptions(f, brand));
    assert.equal(first.exitCode, 0, JSON.stringify(first.refusals));
    const afterFirst = fs.readFileSync(carriedConfig(f, brand));

    const second = await runMigrate(applyOptions(f, brand));
    assert.equal(second.exitCode, 0, JSON.stringify(second.refusals));
    assert.ok(fs.readFileSync(carriedConfig(f, brand)).equals(afterFirst), 'the second run rewrites the same bytes');

    // And the transform itself is idempotent: applying it to its own output changes nothing.
    const maps = mapsModule.createMaps({ legacy: brand.legacy, current: brand.current, fromHome: f.sourceHome, toHome: f.targetHome });
    const text = afterFirst.toString('utf8');
    assert.equal(transformers[TRANSFORM](text, maps), text, 'applying the transform to its own output is a byte no-op');
  });
}
