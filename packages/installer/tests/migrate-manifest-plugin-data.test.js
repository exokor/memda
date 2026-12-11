// @test-inputs: ../lib/migrate/files.js ../lib/migrate/maps.js ../lib/migrate/plugin-classes.js ../lib/brand.js ../lib/migrate/file-classes.json
'use strict';

// Manifest coverage: the entries the model trainer, the coexistence script and the plugin
// host write — data/training, data/plugins, home training/, training-coexistence.json,
// .training-coexistence-stopped, and the extra home file the installed demo plugin declares in its
// own package.json (`memda.migrate.home["demo-dev-key"]`). A fake HOME carries one of
// each (fake contents only), and the plan must classify all six with the action the manifest — or the
// plugin's declaration — gives them, so a real run stops refusing them. The same tree is then
// applied: the training and plugin trees must land byte-for-byte, the declared key file must keep its
// 0600 source mode, and the runtime stop marker must NOT be carried over. Finally the config-json
// transform must path-map a user-set `pluginConfig.demo.keyFile` (the demo plugin's own default key
// path, written as a home path).
//
// The plugin's legacy key file is the one entry core no longer names: the migrator deletes its row from
// file-classes.json and the plugin declares it instead, so this file reads the declaration back with
// plugin-classes.js and merges it the way index.js does (core wins). No vendor name appears here —
// the fixture is a neutral `demo` plugin — because plugins/voice/tests/core-agnostic.test.js scans
// every core file for exactly that.
//
// The manifest is keyed by CURRENT names, so the brand pair is injected here the way
// migrate-files.test.js does it: `createMaps` with the export pair. In tools the real pair is the
// identity, which is the only way to exercise the legacy -> current map without an export run.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { planFiles, applyFiles, actionKind, transformers } = require('../lib/migrate/files');
const { mergePluginRows } = require('../lib/migrate/plugin-classes');
const { createMaps } = require('../lib/migrate/maps');
const { LEGACY } = require('../lib/brand');

const MANIFEST_PATH = path.join(__dirname, '..', 'lib', 'migrate', 'file-classes.json');

// packages/installer/lib/brand.js CURRENT as the export leaves it: the brand rename rewrites every
// spelling of the old name in place, position-aligned with LEGACY.spellings.
const EXPORT_CURRENT = Object.freeze({
  homeDirName: '.memda',
  spellings: Object.freeze(['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda']),
  brainDbFile: 'memda-brain.db',
  brainIdentityFile: 'memda-brain-identity.json',
  identityPrefix: 'memda-',
});

// Derived from brand.js, never written as a literal: this file is NOT on the export's keep-block list,
// so a bare legacy spelling here would survive the export rename as brand residue.
// brand.js LEGACY is kept verbatim in both trees, so the fixture writes the legacy home in both.
const HOME = LEGACY.homeDirName;
const PLUGIN_ID = 'demo-plugin';

const DECLARED_KEY = 'demo-dev-key'; // declared by the demo plugin, never by core
const TILDE_KEY = `~/${HOME}/${DECLARED_KEY}`;
const KEY_BYTES = 'demo_dev_example0000000000000000000000\n';
const STAMP = '2026-11-01T00-00-00-000Z';
const CONFIG_JSON = 'config.json';

// The manifest as the export renames it: every key and pattern glob goes through mapName, the same way
// the export rewrites the file's own text. In the source tree that rename is the identity.
function manifestFor(maps) {
  const raw = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const rename = (table) => Object.fromEntries(Object.entries(table).map(([key, value]) => [maps.mapName(key), value]));
  return {
    schema: raw.schema,
    home: rename(raw.home),
    data: rename(raw.data),
    patterns: raw.patterns.map((p) => ({ ...p, match: maps.mapName(p.match) })),
  };
}

// The classes index.js plans with: the committed manifest, plus the home entries the SOURCE install's
// plugins declare — merged by the very function index.js calls (plugin-classes.js `mergePluginRows`,
// a core row always winning, so a declaration can never reclassify a name core owns).
function classesFor(root, maps) {
  return mergePluginRows({ files: manifestFor(maps) }, root).files;
}

function homes(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-manifest-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return { base, fromHome: path.join(base, 'alice'), toHome: path.join(base, 'bob') };
}

// One temp legacy home holding the six entries (and nothing else): the trainer's output tree, the
// coexistence config + its runtime stop marker, the demo plugin's declared key file, and the plugin
// host's data root with a plugin's store inside it (a neutral plugin id; the data root is per-plugin
// and generic).
function seed(fromHome) {
  const root = path.join(fromHome, HOME);
  const write = (rel, content, mode = 0o644) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, { mode });
    return file;
  };

  write(`training/gemma-e4b-tooluse/${STAMP}/dataset/train.jsonl`, '{"messages":[]}\n');
  write(`training/gemma-e4b-tooluse/${STAMP}/adapters/adapter.safetensors`, 'weights\n');
  write('training-coexistence.json', `${JSON.stringify({ stopApps: ['ExampleApp'], minFreeGb: 8 }, null, 2)}\n`);
  write('.training-coexistence-stopped', 'ExampleApp\n');
  write(DECLARED_KEY, KEY_BYTES, 0o600);

  write('data/training/harvested/2026-11-01.jsonl', '{"sample":"one"}\n');
  write('data/training/training-2026-11-01-00-00-00.jsonl', '{"export":true}\n');
  write('data/training/models/gemma-e4b-tooluse-v1/adapter.bin', 'model\n');
  // Plugin state that is NOT a database (no SQLite header): a real nested database is snapshotted
  // by the db classes instead, and this test is about the byte-for-byte carry of plain plugin files.
  write('data/plugins/example-plugin/store.db', 'plugin state, not a database (no SQLite header)\n');
  write('data/plugins/example-plugin/notes.txt', 'notes\n');

  // The installed demo plugin: the manifest row the host writes, and the package.json that declares
  // the one home file core no longer names.
  write('plugins/memda-plugins.json', `${JSON.stringify({ schema: 1, plugins: [{ name: PLUGIN_ID, spec: PLUGIN_ID }] }, null, 2)}\n`);
  write(`plugins/node_modules/${PLUGIN_ID}/package.json`, `${JSON.stringify({
    name: PLUGIN_ID,
    version: '1.0.0',
    memda: {
      apiVersion: 1,
      id: 'demo',
      migrate: { home: { [DECLARED_KEY]: { action: 'copy', reason: 'a legacy hand-placed key file (0600)' } } },
    },
  }, null, 2)}\n`);

  // the demo plugin's config block as config.json keeps it: a home path the brand map must move
  write(`data/${CONFIG_JSON}`, `${JSON.stringify({
    pluginConfig: {
      demo: { owner: 'hub', enabled: true, keyFile: TILDE_KEY },
    },
  }, null, 2)}\n`, 0o600);

  return { root, data: path.join(root, 'data') };
}

test('the trainer, coexistence and plugin entries are classified, each with its manifest action', (t) => {
  const { fromHome, toHome } = homes(t);
  const { root } = seed(fromHome);
  const maps = createMaps({ fromHome, toHome }); // tools: the brand pair is the identity
  const plan = planFiles({ fromHome, toHome, classes: classesFor(root, maps), maps });

  assert.equal(plan.ok, true, `unclassified: ${JSON.stringify(plan.unclassified)}`);
  assert.deepEqual(plan.unclassified, []);

  const kind = (area, name) => {
    const entry = plan.entries.find((e) => e.area === area && e.name === name);
    assert.ok(entry, `${area}/${name} is in the plan`);
    return actionKind(entry.action);
  };

  assert.equal(kind('data', 'training'), 'copy', 'the harvest/export/model-run tree is carried over');
  assert.equal(kind('data', 'plugins'), 'copy', 'the plugin host data root is carried over');
  assert.equal(kind('home', 'training'), 'copy', 'the trainer output tree is carried over');
  assert.equal(kind('home', 'training-coexistence.json'), 'copy', 'the coexistence config is carried over');
  assert.equal(kind('home', '.training-coexistence-stopped'), 'skip', 'the runtime stop marker is not');
  assert.equal(kind('home', DECLARED_KEY), 'copy', 'the plugin-declared key file is carried over');
});

test('apply copies the training and plugin trees byte-for-byte, keeps the key mode, drops the stop marker', (t) => {
  const { fromHome, toHome } = homes(t);
  const { root } = seed(fromHome);
  const maps = createMaps({ current: EXPORT_CURRENT, fromHome, toHome });
  const plan = planFiles({ fromHome, toHome, classes: classesFor(root, maps), maps });
  assert.equal(plan.ok, true, `unclassified: ${JSON.stringify(plan.unclassified)}`);

  applyFiles(plan, { maps });
  const dstRoot = path.join(toHome, EXPORT_CURRENT.homeDirName);

  for (const rel of [
    'data/training/harvested/2026-11-01.jsonl',
    'data/training/training-2026-11-01-00-00-00.jsonl',
    'data/training/models/gemma-e4b-tooluse-v1/adapter.bin',
    'data/plugins/example-plugin/store.db',
    'data/plugins/example-plugin/notes.txt',
    `training/gemma-e4b-tooluse/${STAMP}/dataset/train.jsonl`,
    'training-coexistence.json',
  ]) {
    const from = path.join(root, rel);
    const to = path.join(dstRoot, rel);
    assert.ok(fs.existsSync(to), `${rel} lands in the target home`);
    assert.ok(fs.readFileSync(to).equals(fs.readFileSync(from)), `${rel} is byte-equal to its source`);
  }

  // the declared key file is a secret: bytes and the 0600 source mode both survive
  const key = path.join(dstRoot, DECLARED_KEY);
  assert.equal(fs.existsSync(key), true, `${DECLARED_KEY} is carried over`);
  assert.equal(fs.readFileSync(key, 'utf8'), KEY_BYTES);
  assert.equal(fs.statSync(key).mode & 0o777, 0o600, 'the copy keeps the source mode');

  // a stale stop marker would make the new install restart apps this run never stopped
  assert.equal(fs.existsSync(path.join(dstRoot, '.training-coexistence-stopped')), false);
});

test('the config-json transform path-maps a user-set pluginConfig.demo.keyFile', (t) => {
  const { fromHome, toHome } = homes(t);
  const { root, data } = seed(fromHome);
  const maps = createMaps({ current: EXPORT_CURRENT, fromHome, toHome });
  const plan = planFiles({ fromHome, toHome, classes: classesFor(root, maps), maps });
  assert.equal(plan.ok, true, `unclassified: ${JSON.stringify(plan.unclassified)}`);
  applyFiles(plan, { maps });

  const written = fs.readFileSync(path.join(toHome, EXPORT_CURRENT.homeDirName, 'data', CONFIG_JSON), 'utf8');
  const parsed = JSON.parse(written);
  assert.equal(parsed.pluginConfig.demo.keyFile, `~/${EXPORT_CURRENT.homeDirName}/${DECLARED_KEY}`,
    'the key path moves to the target home dir');
  assert.deepEqual(parsed.pluginConfig.demo, {
    owner: 'hub', enabled: true, keyFile: `~/${EXPORT_CURRENT.homeDirName}/${DECLARED_KEY}`,
  });
  // key order and every non-path value are untouched (the transform rewrites, never reorders)
  assert.deepEqual(Object.keys(parsed), ['pluginConfig']);

  // the same block via the transformer alone: the map, not the copy path, is what moved the value
  const direct = transformers['config-json'](fs.readFileSync(path.join(data, CONFIG_JSON), 'utf8'), maps);
  assert.equal(JSON.parse(direct).pluginConfig.demo.keyFile, `~/${EXPORT_CURRENT.homeDirName}/${DECLARED_KEY}`);
});
