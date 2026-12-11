'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The plugin host's own home state, classified by generic name.
//
// Core classifies the plugin HOST's own home state by generic name — file-classes.json `home` gains
// `secrets`, `plugins` and `config.json` — and a plugin declares its OWN extra home files in
// its package.json `memda.migrate.home`. This file covers the collection half
// (packages/installer/lib/migrate/plugin-classes.js), the merge half (index.js: core wins, refusals push) and
// the two together, through the real `runMigrate`.
//
// The fixtures are neutral (a `demo` plugin and a `demo-dev-key` file): no vendor name and no
// key-shaped literal belongs in a core file (plugins/voice/tests/core-agnostic.test.js scans core).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { collectPluginClasses, mergePluginRows, defaultOwnCheckout } = require('../lib/migrate/plugin-classes');
const { runMigrate } = require('../lib/migrate');
const { planFiles, actionKind } = require('../lib/migrate/files');
const { createMaps } = require('../lib/migrate/maps');
const { LEGACY, CURRENT } = require('../lib/brand');
const manifestCheck = require('@memda/shared/plugin-host/manifest-check');

const HOME = LEGACY.homeDirName; // the source home dir; in tools the brand pair is the identity
const KEY = 'demo-dev-key';
const KEY_BYTES = 'demo_dev_0000000000000000000000000000\n';

// The migrator's OWN checkout's `plugins/` is the LOWEST-precedence declaration source (a plugin-host
// extension) and it is read by default, so a synthetic home would otherwise pick up the real repo's
// own plugin declarations. The assertions below pin the SOURCE HOME (and `--legacy-source`) alone, so
// they pass `OWN_OFF`; the own-checkout behavior has its own tests further down.
const OWN_OFF = Object.freeze({ ownCheckout: null });

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(file, content, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
  return file;
}

// One fake legacy install: <base>/alice/.memda (the source home, with an empty data/ dir) and
// <base>/bob (the new HOME). Nothing else is seeded, so a run that classifies every entry it finds
// is a run that never refuses.
function sourceFixture(t) {
  const base = tmpDir(t, 'migrate-plugin-classes-');
  const fromHome = path.join(base, 'alice');
  const toHome = path.join(base, 'bob');
  const srcRoot = path.join(fromHome, HOME);
  fs.mkdirSync(path.join(srcRoot, 'data'), { recursive: true });
  fs.mkdirSync(toHome, { recursive: true });
  return { base, fromHome, toHome, srcRoot, targetRoot: path.join(toHome, CURRENT.homeDirName) };
}

// Install one plugin the way the host leaves it: a package under the source home's plugins dir, and
// the manifest row that names it (packages/shared/plugin-install/index.js pluginPaths). `migrate` is the
// package.json `memda.migrate` block (undefined = a plugin that declares nothing).
function installPlugin(srcRoot, { name = 'demo-plugin', id = 'demo', migrate, spec = name } = {}) {
  const dir = path.join(srcRoot, 'plugins', 'node_modules', name);
  const memda = { apiVersion: 1, id, ...(migrate === undefined ? {} : { migrate }) };
  write(path.join(dir, 'package.json'), `${JSON.stringify({ name, version: '1.0.0', memda }, null, 2)}\n`);
  const manifest = path.join(srcRoot, 'plugins', 'memda-plugins.json');
  const plugins = fs.existsSync(manifest) ? JSON.parse(fs.readFileSync(manifest, 'utf8')).plugins : [];
  plugins.push({ name, spec });
  write(manifest, `${JSON.stringify({ schema: 1, plugins }, null, 2)}\n`);
}

// ── The host's own state is classified generically, and a secret keeps its mode ────────────

test('a source home holding secrets, plugins and config.json migrates with exit 0', async (t) => {
  const f = sourceFixture(t);
  write(path.join(f.srcRoot, 'secrets', 'plugins', 'demo.json'), '{"apiKey":"held by the host"}\n', 0o600);
  installPlugin(f.srcRoot); // no migrate declaration: the host's own layout is core's business
  write(path.join(f.srcRoot, 'config.json'), `${JSON.stringify({ pluginsDisabled: [], pluginConfig: { demo: { owner: 'hub' } } }, null, 2)}\n`);

  const result = await runMigrate({ from: f.srcRoot, home: f.toHome, log: () => {} });
  assert.equal(result.exitCode, 0, `a plugin-using home must migrate: ${JSON.stringify(result.refusals)}`);
  assert.deepEqual(result.refusals, []);
  assert.equal(result.files.unclassified, 0, 'every home entry is classified');

  const secret = path.join(f.targetRoot, 'secrets', 'plugins', 'demo.json');
  assert.equal(fs.readFileSync(secret, 'utf8'), '{"apiKey":"held by the host"}\n', 'the secret bytes are copied as is');
  assert.equal(fs.statSync(secret).mode & 0o777, 0o600, 'the copy keeps the source 0600 mode');
  assert.equal(fs.readFileSync(path.join(f.targetRoot, 'config.json'), 'utf8'),
    fs.readFileSync(path.join(f.srcRoot, 'config.json'), 'utf8'), 'the host config is carried over byte for byte');
  assert.ok(fs.existsSync(path.join(f.targetRoot, 'plugins', 'memda-plugins.json')), 'the plugin manifest rides the plugins dir');
});

// ── A declared home file is copied; an UNDECLARED one still refuses ────────────────────────

test('a plugin-declared home file is copied with its source mode', async (t) => {
  const f = sourceFixture(t);
  installPlugin(f.srcRoot, { migrate: { home: { [KEY]: { action: 'copy', reason: 'legacy hand-placed key file' } } } });
  write(path.join(f.srcRoot, KEY), KEY_BYTES, 0o600);

  const result = await runMigrate({ from: f.srcRoot, home: f.toHome, log: () => {} });
  assert.equal(result.exitCode, 0, `the declaration classifies the file: ${JSON.stringify(result.refusals)}`);
  const copied = path.join(f.targetRoot, KEY);
  assert.equal(fs.readFileSync(copied, 'utf8'), KEY_BYTES, 'the bytes are copied as is');
  assert.equal(fs.statSync(copied).mode & 0o777, 0o600, 'the copy keeps the source mode');
});

test('meta: the merge itself is what classifies the file — without the declaration the run refuses', async (t) => {
  const f = sourceFixture(t);
  installPlugin(f.srcRoot); // the same install, no declaration
  write(path.join(f.srcRoot, KEY), KEY_BYTES, 0o600);

  const result = await runMigrate({ from: f.srcRoot, home: f.toHome, log: () => {} });
  assert.equal(result.exitCode, 1, 'an undeclared home entry is a refusal');
  assert.deepEqual(result.refusals, [`unclassified home entry ${KEY}`]);
  assert.equal(fs.existsSync(path.join(f.targetRoot, KEY)), false, 'a refused run writes nothing');
});

// ── Core wins, in either area; two plugins that disagree refuse ────────────────────────────

test('a declaration naming a core home entry is ignored (the core row wins)', async (t) => {
  const f = sourceFixture(t);
  installPlugin(f.srcRoot, { migrate: { home: { logs: { action: 'copy' } } } });
  write(path.join(f.srcRoot, 'logs', 'ctm.log'), 'skip me\n');

  const result = await runMigrate({ from: f.srcRoot, home: f.toHome, log: () => {} });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(fs.existsSync(path.join(f.targetRoot, 'logs')), false,
    'the core `logs` row (skip) wins over the plugin declaration (copy)');
});

test('a declaration naming a core DATA entry is ignored too (never reaches the manifest)', async (t) => {
  const f = sourceFixture(t);
  installPlugin(f.srcRoot, { migrate: { home: { 'core.db': { action: 'copy' } } } });
  write(path.join(f.srcRoot, 'core.db'), 'not a database\n');

  const result = await runMigrate({ from: f.srcRoot, home: f.toHome, log: () => {} });
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.refusals, ['unclassified home entry core.db'],
    'the core data row wins, so the declaration classifies nothing');
});

test('two plugins declaring one name with different actions produce a named refusal', (t) => {
  const f = sourceFixture(t);
  installPlugin(f.srcRoot, { name: 'alpha-plugin', id: 'alpha', migrate: { home: { [KEY]: { action: 'copy' } } } });
  installPlugin(f.srcRoot, { name: 'beta-plugin', id: 'beta', migrate: { home: { [KEY]: { action: 'skip' } } } });

  const classes = collectPluginClasses({ srcHome: f.srcRoot });
  assert.deepEqual(classes.refusals,
    [`migrate_conflict: plugin beta declares home entry ${KEY} skip, but plugin alpha declares copy`]);
  assert.equal(KEY in classes.home, false, 'a disputed name is never a silent pick');
});

test('two plugins declaring one name with the SAME action is not a conflict', (t) => {
  const f = sourceFixture(t);
  installPlugin(f.srcRoot, { name: 'alpha-plugin', id: 'alpha', migrate: { home: { [KEY]: { action: 'copy' } } } });
  installPlugin(f.srcRoot, { name: 'beta-plugin', id: 'beta', migrate: { home: { [KEY]: { action: 'copy' } } } });

  const classes = collectPluginClasses({ srcHome: f.srcRoot, ...OWN_OFF });
  assert.deepEqual(classes.refusals, []);
  assert.deepEqual(classes.home, { [KEY]: 'copy' });
  assert.equal(classes.reasons[KEY].plugin, 'alpha', 'the first declaration is the one recorded');
  assert.equal(classes.reasons[KEY].source, 'manifest', 'the reason records which source declared it');
});

// ── the reader itself: both layouts, in-tree specs, invalid entries, never a throw ───────────────

test('collectPluginClasses reads both host layouts and an in-tree plugin dir', (t) => {
  const f = sourceFixture(t);
  const inTree = tmpDir(t, 'migrate-in-tree-plugin-');
  write(path.join(inTree, 'package.json'), `${JSON.stringify({
    name: 'in-tree-plugin',
    memda: { apiVersion: 1, id: 'in-tree', migrate: { home: { 'in-tree-key': { action: 'skip' } } } },
  }, null, 2)}\n`);
  // the installer-wired layout: <srcHome>/plugins/memda-plugins.json (manifest rows under node_modules)
  installPlugin(f.srcRoot, { migrate: { home: { [KEY]: { action: 'copy', reason: 'a declared reason' } } } });
  // the default layout: <srcHome>/memda-plugins.json, plus a row whose spec names an in-tree dir
  write(path.join(f.srcRoot, 'memda-plugins.json'), `${JSON.stringify({
    schema: 1, plugins: [{ name: 'in-tree-plugin', spec: `file:${inTree}` }],
  }, null, 2)}\n`);

  const classes = collectPluginClasses({ srcHome: f.srcRoot, ...OWN_OFF });
  assert.deepEqual(classes.refusals, []);
  assert.deepEqual(classes.home, { [KEY]: 'copy', 'in-tree-key': 'skip' });
  assert.deepEqual(classes.reasons[KEY], { why: 'a declared reason', plugin: 'demo', source: 'manifest' });
  assert.equal(classes.reasons['in-tree-key'].plugin, 'in-tree');
});

test('collectPluginClasses refuses an invalid declaration, and never throws on a missing file', (t) => {
  const f = sourceFixture(t);
  installPlugin(f.srcRoot, {
    name: 'bad-plugin',
    id: 'bad',
    migrate: {
      home: {
        'a/b': { action: 'copy' }, // a name is one path segment
        data: { action: 'copy' }, // the data area's own root
        '..': { action: 'copy' }, // not a name at all
        'db-name': { action: 'db' }, // core semantics, not a plugin's to ask for
        'rename-name': { action: 'rename' },
        'long-reason': { action: 'copy', reason: 'x'.repeat(301) },
        'unknown-key': { action: 'copy', mode: '0644' },
        [KEY]: { action: 'copy' }, // the one good row
      },
    },
  });

  const classes = collectPluginClasses({ srcHome: f.srcRoot, ...OWN_OFF });
  assert.deepEqual(classes.home, { [KEY]: 'copy' }, 'only the valid declaration is taken');
  assert.deepEqual(classes.refusals, [
    'plugin bad declares an invalid migrate entry ..',
    'plugin bad declares an invalid migrate entry a/b',
    'plugin bad declares an invalid migrate entry data',
    'plugin bad declares an invalid migrate entry db-name',
    'plugin bad declares an invalid migrate entry long-reason',
    'plugin bad declares an invalid migrate entry rename-name',
    'plugin bad declares an invalid migrate entry unknown-key',
  ]);

  // a home with no manifest, and no argument at all: no throw, no declaration
  assert.deepEqual(collectPluginClasses({ srcHome: path.join(f.base, 'nobody'), ...OWN_OFF }), { home: {}, dbs: {}, reasons: {}, refusals: [] });
  assert.deepEqual(collectPluginClasses(), { home: {}, dbs: {}, reasons: {}, refusals: [] });
  const truncated = sourceFixture(t);
  write(path.join(truncated.srcRoot, 'memda-plugins.json'), 'not json at all\n');
  write(path.join(truncated.srcRoot, 'plugins', 'memda-plugins.json'), '[');
  assert.deepEqual(collectPluginClasses({ srcHome: truncated.srcRoot, ...OWN_OFF }), { home: {}, dbs: {}, reasons: {}, refusals: [] });
});

// ── the merge half on its own (mergePluginRows — what index.js:800 calls) ─────────────────────────

test('mergePluginRows: the manifest classes come back with the declared rows merged in, and nothing mutated', (t) => {
  const f = sourceFixture(t);
  installPlugin(f.srcRoot, { migrate: { home: { [KEY]: { action: 'copy', reason: 'a declared reason' } } } });
  const manifests = { columns: { db: {} }, files: { home: { logs: 'skip', training: 'copy' }, data: { 'core.db': 'db' }, patterns: [] } };
  const before = JSON.stringify(manifests);

  const merged = mergePluginRows(manifests, f.srcRoot, OWN_OFF);
  assert.deepEqual(merged.columns, { db: {} }, 'the column classes are handed back untouched');
  assert.deepEqual(merged.files.home, { logs: 'skip', training: 'copy', [KEY]: 'copy' }, 'the declaration joins the home table');
  assert.deepEqual(merged.files.data, { 'core.db': 'db' }, 'the data table is carried over as it was');
  assert.deepEqual(merged.files.patterns, []);
  assert.deepEqual(merged.refusals, [], 'a valid declaration is not a refusal');
  assert.equal(JSON.stringify(manifests), before, 'the caller\'s manifests object is never mutated');

  // the returned home is a copy too: a caller's later edit cannot reach back into the manifest
  merged.files.home.added = 'copy';
  assert.equal('added' in manifests.files.home, false);
});

test('mergePluginRows: a declaration naming a core name is dropped in either area, and is not a refusal', (t) => {
  const f = sourceFixture(t);
  installPlugin(f.srcRoot, { migrate: { home: { logs: { action: 'copy' }, 'core.db': { action: 'copy' }, [KEY]: { action: 'skip' } } } });
  const manifests = { columns: {}, files: { home: { logs: 'skip' }, data: { 'core.db': 'db' } } };

  const merged = mergePluginRows(manifests, f.srcRoot);
  assert.equal(merged.files.home.logs, 'skip', 'the core home row wins over the declaration');
  assert.equal('core.db' in merged.files.home, false, 'a data-area core name never becomes a home row');
  assert.equal(merged.files.home[KEY], 'skip', 'a name core does not classify is taken as declared');
  assert.deepEqual(merged.refusals, [], 'an overridden declaration is ignored silently — the entry keeps its core class');
});

test('mergePluginRows: two plugins disagreeing about one name ride out as a refusal, and the name is not merged', (t) => {
  const f = sourceFixture(t);
  installPlugin(f.srcRoot, { name: 'alpha-plugin', id: 'alpha', migrate: { home: { [KEY]: { action: 'copy' } } } });
  installPlugin(f.srcRoot, { name: 'beta-plugin', id: 'beta', migrate: { home: { [KEY]: { action: 'skip' } } } });

  const merged = mergePluginRows({ columns: {}, files: { home: {}, data: {} } }, f.srcRoot);
  assert.deepEqual(merged.refusals, [`migrate_conflict: plugin beta declares home entry ${KEY} skip, but plugin alpha declares copy`]);
  assert.equal(KEY in merged.files.home, false, 'a disputed name is never a silent pick');
});

test('mergePluginRows: a home with nothing declared is the manifest classes, unchanged', (t) => {
  const f = sourceFixture(t);
  const manifests = { columns: { db: {} }, files: { home: { logs: 'skip' }, data: {} } };
  const merged = mergePluginRows(manifests, f.srcRoot, OWN_OFF);
  assert.deepEqual(merged.files.home, { logs: 'skip' });
  assert.deepEqual(merged.refusals, []);
  // no srcHome at all (nor a manifests.files.data): still no throw, still the manifest's own classes
  assert.deepEqual(mergePluginRows({ columns: {}, files: { home: {} } }), { columns: {}, files: { home: {} }, dbs: {}, refusals: [] });
});

// ── extension: the migrator's OWN checkout declares a hand-placed plugin home file ───────
//
// The case the census refusal names: a plugin the operator USES but never installed (its manifest row
// is absent) and a run with NO `--legacy-source`. Nothing in the home declares the plugin's own home
// file, so the migrator falls back to the declarations shipped in ITS OWN checkout (`<checkout>/plugins/
// <dir>/package.json`) — the lowest-precedence source, resolved from the module's own `__dirname`.

// One synthetic "own checkout": `<root>/plugins/<name>/package.json`, the layout the tools repo ships.
// The migrator reads it as DATA, exactly like a manifest row or a `--legacy-source` package.
function ownCheckout(t, { name = 'demo-plugin', id = 'demo', migrate } = {}) {
  const root = tmpDir(t, 'migrate-own-checkout-');
  const memda = { apiVersion: 1, id, ...(migrate === undefined ? {} : { migrate }) };
  write(path.join(root, 'plugins', name, 'package.json'), `${JSON.stringify({ name, version: '1.0.0', memda }, null, 2)}\n`);
  return root;
}

// The home entries the migrator's OWN checkout declares, read as data out of each package.json (core
// never spells a plugin's name, so the test derives them the same way the reader does).
function ownDeclaredHome() {
  const root = path.join(defaultOwnCheckout(), 'plugins');
  const out = {};
  let dirs = [];
  try {
    dirs = fs.readdirSync(root);
  } catch {
    return out; // HANDLE: a checkout that ships no plugins/ declares nothing
  }
  for (const dir of dirs) {
    let pkg;
    try {
      pkg = JSON.parse(fs.readFileSync(path.join(root, dir, 'package.json'), 'utf8'));
    } catch {
      continue; // HANDLE: a directory with no readable package.json declares nothing
    }
    const home = pkg && pkg.memda && pkg.memda.migrate && pkg.memda.migrate.home;
    if (home && typeof home === 'object' && !Array.isArray(home)) Object.assign(out, home);
  }
  return out;
}

test('a hand-placed plugin file plans `copy` from the migrator\'s own checkout (no manifest, no --legacy-source)', (t) => {
  const f = sourceFixture(t);
  const own = ownCheckout(t, { migrate: { home: { 'own-dev-key': { action: 'copy', reason: 'hand-placed key the plugin still reads' } } } });
  // the source home has NO plugin manifest at all — the hand-placed case
  write(path.join(f.srcRoot, 'own-dev-key'), 'demo_own_0000000000000000000000000000\n', 0o600);

  const classes = collectPluginClasses({ srcHome: f.srcRoot, ownCheckout: own });
  assert.deepEqual(classes.refusals, []);
  assert.deepEqual(classes.home, { 'own-dev-key': 'copy' });
  assert.equal(classes.reasons['own-dev-key'].source, 'own', 'the reason records the own checkout as the source');

  // The plan index.js builds from `mergePluginRows`: the own declaration classifies the file, so the
  // run does not refuse it (before this fallback it was `unclassified home entry own-dev-key`).
  const merged = mergePluginRows({ columns: {}, files: { home: {} } }, f.srcRoot, { ownCheckout: own });
  const maps = createMaps({ fromHome: f.fromHome, toHome: f.toHome });
  const plan = planFiles({ fromHome: f.fromHome, toHome: f.toHome, classes: merged.files, maps });
  assert.deepEqual(plan.unclassified, []);
  const entry = plan.entries.find((e) => e.name === 'own-dev-key');
  assert.ok(entry, 'the declared file is planned');
  assert.equal(actionKind(entry.action), 'copy');
});

test('the manifest and an explicit --legacy-source win over the migrator\'s own checkout', (t) => {
  const f = sourceFixture(t);
  const NAME = 'own-dev-key';
  const own = ownCheckout(t, { name: 'own-plugin', id: 'own', migrate: { home: { [NAME]: { action: 'copy' } } } });
  // the source home INSTALLS a plugin that classes the same name differently (top tier)
  installPlugin(f.srcRoot, { name: 'manifest-plugin', id: 'manifest', migrate: { home: { [NAME]: { action: 'skip' } } } });

  const fromManifest = collectPluginClasses({ srcHome: f.srcRoot, ownCheckout: own });
  assert.equal(fromManifest.home[NAME], 'skip', 'the manifest (top tier) wins');
  assert.equal(fromManifest.reasons[NAME].source, 'manifest');
  assert.deepEqual(fromManifest.refusals, [], 'a lower-precedence declaration is dropped silently, never a conflict');

  // an explicit --legacy-source is top tier too: it wins over the own checkout
  const legacy = ownCheckout(t, { name: 'legacy-plugin', id: 'legacy', migrate: { home: { [NAME]: { action: 'skip' } } } });
  const fromLegacy = collectPluginClasses({ srcHome: path.join(f.base, 'nohome'), ownCheckout: own, legacySource: legacy });
  assert.equal(fromLegacy.home[NAME], 'skip', 'the explicit --legacy-source wins over own (which declares copy)');
  assert.equal(fromLegacy.reasons[NAME].source, 'legacy');
  assert.deepEqual(fromLegacy.refusals, []);
});

test('two plugins in the migrator\'s own checkout that disagree still refuse (same tier)', (t) => {
  const f = sourceFixture(t);
  const root = tmpDir(t, 'migrate-own-two-');
  const pkg = (name, id, action) => write(path.join(root, 'plugins', name, 'package.json'),
    `${JSON.stringify({ name, memda: { apiVersion: 1, id, migrate: { home: { 'own-dev-key': { action } } } } })}\n`);
  pkg('alpha-plugin', 'alpha', 'copy');
  pkg('beta-plugin', 'beta', 'skip');

  const classes = collectPluginClasses({ srcHome: f.srcRoot, ownCheckout: root });
  assert.deepEqual(classes.refusals,
    ['migrate_conflict: plugin beta declares home entry own-dev-key skip, but plugin alpha declares copy']);
  assert.equal('own-dev-key' in classes.home, false, 'a disputed name is never a silent pick');
});

test('an own checkout with no plugins/ declares nothing (the thin-installer pack)', (t) => {
  const f = sourceFixture(t);
  const empty = tmpDir(t, 'migrate-own-empty-');
  write(path.join(f.srcRoot, 'own-dev-key'), 'demo_own_0000000000000000000000000000\n', 0o600);

  const classes = collectPluginClasses({ srcHome: f.srcRoot, ownCheckout: empty });
  assert.deepEqual(classes.home, {}, 'an absent plugins/ declares nothing, never throws');
  assert.deepEqual(classes.refusals, []);
  // ... and the name is then a plain refusal, exactly as before this fallback existed
  const merged = mergePluginRows({ columns: {}, files: { home: {} } }, f.srcRoot, { ownCheckout: empty });
  const maps = createMaps({ fromHome: f.fromHome, toHome: f.toHome });
  const plan = planFiles({ fromHome: f.fromHome, toHome: f.toHome, classes: merged.files, maps });
  assert.ok(plan.unclassified.some((item) => item.name === 'own-dev-key'));
});

test('the DEFAULT own root is the migrator\'s own checkout, and its declarations are read', (t) => {
  const f = sourceFixture(t);
  // the module's own `../../..` is the checkout root (`<repo>/installer/lib/migrate` -> `<repo>`);
  // the test sits at `<repo>/installer/tests`, so two levels up is the same root.
  assert.equal(defaultOwnCheckout(), path.resolve(__dirname, '..', '..', '..'));
  const declared = ownDeclaredHome();
  const classes = collectPluginClasses({ srcHome: f.srcRoot });
  for (const [name, entry] of Object.entries(declared)) {
    assert.equal(classes.home[name], entry.action, `${name} is classed from the default own checkout`);
    assert.equal(classes.reasons[name].source, 'own');
  }
});

test('the reader and manifest-check state one rule: they accept and refuse the same declarations', () => {
  // The migrator may require only node: builtins and its siblings, so the rule is written twice
  // (packages/installer/lib/migrate/plugin-classes.js, packages/shared/plugin-host/manifest-check.js). This pins them
  // together: for one table of declarations, the reader refuses exactly the entries the host
  // validator rejects.
  //
  // Adds one declaration the reader accepts and the host validator does not yet
  // know: `{ action: "db", classes: "<manifest>" }` (the migrator's plugin-classes.js). It is NOT in
  // the table below, because the host rule lives in packages/shared/plugin-host/manifest-check.js, which this
  // package does not own; the migration reader is the one that has to be ahead of the host here (an
  // install migrating BEFORE its plugin is upgraded still has to be able to read the declaration).
  // `{ action: 'db' }` with no manifest stays refused by both, which is what the table pins.
  const CASES = [
    { name: 'ok-default-layout', entry: { action: 'copy' }, valid: true },
    { name: 'ok-skip-with-reason', entry: { action: 'skip', reason: 'demo' }, valid: true },
    { name: 'bad-action-db', entry: { action: 'db' }, valid: false },
    { name: 'bad-action-rename', entry: { action: 'rename' }, valid: false },
    { name: 'bad-action-missing', entry: {}, valid: false },
    { name: 'bad-value-string', entry: 'copy', valid: false },
    { name: 'bad-reason-type', entry: { action: 'copy', reason: 7 }, valid: false },
    { name: 'bad-reason-length', entry: { action: 'copy', reason: 'x'.repeat(301) }, valid: false },
    { name: 'bad-unknown-key', entry: { action: 'copy', transform: 'dotenv' }, valid: false },
  ];
  for (const item of CASES) {
    const f = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-plugin-rule-'));
    try {
      const srcRoot = path.join(f, HOME);
      write(path.join(srcRoot, 'plugins', 'node_modules', 'demo-plugin', 'package.json'), `${JSON.stringify({
        name: 'demo-plugin', memda: { apiVersion: 1, id: 'demo', migrate: { home: { [KEY]: item.entry } } },
      })}\n`);
      write(path.join(srcRoot, 'plugins', 'memda-plugins.json'), `${JSON.stringify({ schema: 1, plugins: [{ name: 'demo-plugin' }] })}\n`);
      const readerRefused = collectPluginClasses({ srcHome: srcRoot }).refusals.length === 1;
      const hostRejected = manifestCheck.validateMigrateSchema({ home: { [KEY]: item.entry } }).length === 1;
      assert.equal(readerRefused, hostRejected, `${item.name}: the reader and the manifest validator agree`);
      assert.equal(readerRefused, !item.valid, `${item.name}: the table says so`);
    } finally {
      fs.rmSync(f, { recursive: true, force: true });
    }
  }
});
