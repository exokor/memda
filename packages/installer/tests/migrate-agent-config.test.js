'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');
// @test-inputs: ../lib/migrate/agent-config.js

// The agent's canonical config file (agent-config.js): the owner's own settings, which live in the
// install's CHECKOUT -- `<tree>/memda/memda-config.json`, or the release-slot alias into
// `<installRoot>/.state/config/` -- and therefore outside the legacy HOME the file step walks.
//
// These tests build fake installs in a temp dir (never a real ~/.memda, an existing home, or a real
// repo's own memda-config.json) and run the carry BOTH through the whole migrator and through the
// module's own plan/apply pair. The export brand pair is injected the way tests/migrate-cli.test.js
// and tests/migrate-pinned-defaults.test.js do, so the memda -> memda map of every key and string
// value is exercised in tools as well as after the export renamed this file's text.
//
// What the export does to the two spellings this file cannot check in tools (it needs the export
// itself): `TARGET_AGENT_DIR` is a bare path-map source root in an array literal, which the export's
// path-literal pass rewrites to `['packages/agent']`
// (the export routing registry's pathMap + the export path-literal pass rule 1f), and the file name
// comes from brand.js's spelling lists, which the export renames to `memda-config.json`. The test
// `the two config names come from brand.js's spelling lists` pins the tools side of that.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { runMigrate, formatMigrate } = require('../lib/migrate');
const { createMaps } = require('../lib/migrate/maps');
const {
  LEGACY_CONFIG_NAME, CURRENT_CONFIG_NAME, TARGET_AGENT_DIR, planAgentConfig, agentConfigSummary,
  applyAgentConfig,
} = require('../lib/migrate/agent-config');
const { CURRENT, LEGACY } = require('../lib/brand');
const { tmpDir } = require('./helpers');

// brand.js CURRENT as the oss export leaves it (the export transform's renameText: Memda x5,
// MEMDA x3, memda x4, position-aligned with LEGACY.spellings).
const EXPORT_CURRENT = Object.freeze({
  homeDirName: '.memda',
  spellings: Object.freeze(['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda']),
  brainDbFile: 'memda-brain.db',
  brainIdentityFile: 'memda-brain-identity.json',
  identityPrefix: 'memda-',
});

// The two brand pairs every scenario runs under: the identity (tools, where brand.js CURRENT equals
// LEGACY) and the export's memda -> memda map, injected.
const PAIRS = [
  { label: 'tools', brand: { legacy: LEGACY, current: CURRENT } },
  { label: 'export', brand: { legacy: LEGACY, current: EXPORT_CURRENT } },
];

// The legacy install's own product directory (`packages/agent/`), taken from brand.js so it stays the legacy
// spelling in both trees: the tree being read is a LEGACY checkout, whose files spell it the legacy
// way in every build, so a literal here would stop matching once the export renamed this file's text.
const LEGACY_PRODUCT_DIR = LEGACY.spellings[8];
// The legacy install home the migrator is pointed at, and the target home.
const HOME_NAME = LEGACY.homeDirName;

const write = (file, content, mode = 0o644) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
};

// The legacy config, with one brand-spelled key, one brand-spelled string value, a plain value and a
// nested array: multi-line and two-space indented, the shape the agent writes.
const CONFIG = Object.freeze({
  memdaTraining: {
    enabled: true,
    label: 'Memda shadow training',
    dirs: ['/var/tmp/memda-training', 'plain'],
  },
  plain: 42,
  note: 'a plain value',
});
const configText = (value = CONFIG) => `${JSON.stringify(value, null, 2)}\n`;

// The same content with every key and string value through the run's map -- what the target must hold.
function mappedConfig(brand, value = CONFIG) {
  const maps = createMaps({ legacy: brand.legacy, current: brand.current });
  const walk = (node) => {
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      const out = {};
      for (const [key, child] of Object.entries(node)) out[maps.mapName(key)] = walk(child);
      return out;
    }
    return typeof node === 'string' ? maps.mapValue(node) : node;
  };
  return configText(walk(value));
}

// A fake legacy install: <base>/alice/.memda (home entries + data/) and <base>/bob as the new HOME.
// Only entries file-classes.json classifies are written, so the file step never refuses the fixture.
function fixture(t) {
  const base = tmpDir(t, 'migrate-agent-config-');
  const fromHome = path.join(base, 'alice');
  const toHome = path.join(base, 'bob');
  const sourceRoot = path.join(fromHome, HOME_NAME);
  const dataDir = path.join(sourceRoot, 'data');
  fs.mkdirSync(toHome, { recursive: true });
  write(path.join(dataDir, 'vapid.json'), '{ "publicKey": "PUB", "privateKey": "PRIV" }\n');
  write(path.join(dataDir, 'config.json'), '{\n  "port": 3456\n}\n');
  write(path.join(sourceRoot, 'live-data', 'state.json'), '{ "ok": true }\n');
  return { base, from: sourceRoot, home: toHome, sourceRoot, dataDir };
}

// A legacy checkout (`--legacy-source` takes it): the product directory, a package.json (what makes it
// recognizable) and, unless `config` is null, its own agent config.
function legacyTree(base, { config = configText() } = {}) {
  const dir = path.join(base, 'legacy-repo');
  write(path.join(dir, LEGACY_PRODUCT_DIR, 'package.json'), '{ "name": "legacy" }\n');
  if (config !== null) write(path.join(dir, LEGACY_PRODUCT_DIR, LEGACY_CONFIG_NAME), config);
  return dir;
}

// Where the target build's agent reads its config, spelled the way the migrator does: the target root,
// the checkout directory, the agent package directory and the CURRENT config name.
const targetRootOf = (home, brand) => path.join(home, brand.current.homeDirName);
const targetFileOf = (home, brand, name = CURRENT_CONFIG_NAME) =>
  path.join(targetRootOf(home, brand), 'source', ...TARGET_AGENT_DIR, name);

async function migrate(t, home, brand, extra = {}) {
  const result = await runMigrate({ from: home.from, home: home.home, brand, log: () => {}, ...extra });
  assert.equal(result.exitCode, 0, `the run must succeed: ${JSON.stringify(result.refusals)}`);
  return result;
}

test('the two config names and the target agent directory are the brand tables\' own spellings', () => {
  // The legacy tree keeps the legacy spelling in every build; the current side is brand.js's CURRENT.
  assert.equal(LEGACY_CONFIG_NAME, `${LEGACY.spellings[8]}${'-config.json'}`);
  assert.equal(CURRENT_CONFIG_NAME, `${CURRENT.spellings[8]}${'-config.json'}`);
  // The plan's own name is the legacy name through the run's map -- the two agree by construction.
  assert.equal(createMaps({ legacy: LEGACY, current: CURRENT }).mapName(LEGACY_CONFIG_NAME), CURRENT_CONFIG_NAME);
  // The target agent directory is this tree's own agent project directory, not a brand spelling: `memda`
  // here, `packages/agent` once the export's path map has moved it (see the file header).
  const { projectDirs } = require('../../../tools/lib-repo-layout');
  assert.equal(path.join(...TARGET_AGENT_DIR), projectDirs()['memda']);
});

for (const { label, brand } of PAIRS) {
  const maps = createMaps({ legacy: brand.legacy, current: brand.current });
  const TARGET_NAME = maps.mapName(LEGACY_CONFIG_NAME);

  test(`[${label}] the legacy checkout's own config is written into the target's agent package, mapped, and otherwise equal`, async (t) => {
    const home = fixture(t);
    const source = legacyTree(home.base);
    const result = await migrate(t, home, brand, { legacySource: source });

    const target = targetFileOf(home.home, brand, TARGET_NAME);
    assert.equal(fs.readFileSync(target, 'utf8'), mappedConfig(brand));
    // The plan says where it came from and where it went; the content itself never enters the result.
    assert.equal(result.agentConfig.carried, true);
    assert.equal(result.agentConfig.kept, false);
    assert.equal(result.agentConfig.name, TARGET_NAME);
    assert.equal(result.agentConfig.legacy.tree, source);
    assert.equal(result.agentConfig.legacy.via, 'flag');
    assert.equal(result.agentConfig.legacy.file, path.join(source, LEGACY_PRODUCT_DIR, LEGACY_CONFIG_NAME));
    assert.equal(result.agentConfig.target.file, target);
    assert.equal(result.agentConfigWritten.action, 'written');
    assert.equal(result.agentConfigWritten.file, target);
    assert.equal(Object.prototype.hasOwnProperty.call(result.agentConfig, 'content'), false);
    assert.deepEqual(result.agentConfigNotes, []);
    assert.match(formatMigrate(result), new RegExp(`agent config: ${TARGET_NAME} -> .*\\[written\\]`));
  });

  test(`[${label}] the slot alias is followed: a config that is a symlink into .state/config is carried`, async (t) => {
    const home = fixture(t);
    const source = legacyTree(home.base, { config: null });
    const installRoot = path.join(home.base, 'legacy-install');
    const shared = path.join(installRoot, '.state', 'config', LEGACY_CONFIG_NAME);
    write(shared, configText());
    fs.mkdirSync(path.join(source, LEGACY_PRODUCT_DIR), { recursive: true });
    fs.symlinkSync(shared, path.join(source, LEGACY_PRODUCT_DIR, LEGACY_CONFIG_NAME));

    const result = await migrate(t, home, brand, { legacySource: source });
    assert.equal(fs.readFileSync(targetFileOf(home.home, brand, TARGET_NAME), 'utf8'), mappedConfig(brand));
    assert.equal(result.agentConfigWritten.action, 'written');
  });

  test(`[${label}] an existing target config is kept byte-identical and the result says so`, async (t) => {
    const home = fixture(t);
    const source = legacyTree(home.base);
    const targetRoot = targetRootOf(home.home, brand);
    const target = targetFileOf(home.home, brand, TARGET_NAME);
    const existing = '{\n  "owner": "kept"\n}\n';
    write(target, existing);

    const plan = planAgentConfig({
      legacySource: source, sourceRoot: home.sourceRoot, fromHome: path.dirname(home.sourceRoot),
      fromDataDir: home.dataDir, targetRoot, maps, brand, fs,
    });
    assert.equal(plan.carried, true);
    assert.equal(plan.kept, true);
    assert.equal(plan.content, null);
    assert.ok(plan.notes.some((note) => /already has .*left untouched/.test(note)), plan.notes.join(' | '));

    const carried = applyAgentConfig(plan, { fs });
    assert.equal(carried.action, 'kept existing');
    assert.equal(fs.readFileSync(target, 'utf8'), existing);

    // And the target's own file is not even planned over a second time: the module's summary says so.
    assert.equal(agentConfigSummary(plan).kept, true);
  });

  test(`[${label}] no legacy checkout at all is a loud note, writes nothing, and never fails the run`, async (t) => {
    const home = fixture(t);
    const result = await migrate(t, home, brand);

    assert.equal(fs.existsSync(path.join(targetRootOf(home.home, brand), 'source', ...TARGET_AGENT_DIR)), false);
    assert.equal(result.agentConfig.carried, false);
    assert.equal(result.agentConfigWritten.action, 'not carried');
    assert.ok(result.agentConfigNotes.some((note) => /--legacy-source/.test(note)), result.agentConfigNotes.join(' | '));
    assert.deepEqual(result.refusals, []);
    const summary = formatMigrate(result);
    assert.match(summary, /agent config: .*\[not carried\]/);
    assert.match(summary, /! agent config: .*--legacy-source/);
  });

  test(`[${label}] a checkout with no config file is a note, writes nothing, and never fails the run`, async (t) => {
    const home = fixture(t);
    const source = legacyTree(home.base, { config: null });
    const result = await migrate(t, home, brand, { legacySource: source });

    assert.equal(fs.existsSync(targetFileOf(home.home, brand, TARGET_NAME)), false);
    assert.equal(result.agentConfig.carried, false);
    assert.equal(result.agentConfigWritten.action, 'not carried');
    assert.ok(result.agentConfigNotes.some((note) => /carries no .*config\.json/.test(note)), result.agentConfigNotes.join(' | '));
    assert.deepEqual(result.refusals, []);
    assert.match(formatMigrate(result), /\[not carried\]/);
  });

  test(`[${label}] a dry run reports what it would write and writes nothing`, async (t) => {
    const home = fixture(t);
    const source = legacyTree(home.base);
    const result = await migrate(t, home, brand, { legacySource: source, dryRun: true });

    assert.equal(fs.existsSync(path.join(targetRootOf(home.home, brand), 'source')), false);
    assert.equal(result.agentConfig.carried, true);
    assert.equal(result.agentConfigWritten, null);
    assert.equal(result.agentConfig.action, null);
    assert.match(formatMigrate(result), /\[dry run: not written\]/);
  });

  test(`[${label}] a config that is not JSON is a note, writes nothing, and never fails the run`, async (t) => {
    const home = fixture(t);
    const source = legacyTree(home.base, { config: '{ this is not json\n' });
    const result = await migrate(t, home, brand, { legacySource: source });

    assert.equal(fs.existsSync(targetFileOf(home.home, brand, TARGET_NAME)), false);
    assert.equal(result.agentConfig.carried, false);
    assert.ok(result.agentConfigNotes.some((note) => /not valid JSON/.test(note)), result.agentConfigNotes.join(' | '));
    assert.deepEqual(result.refusals, []);
  });
}

test('the plan carries the legacy bytes verbatim when the brand pair is the identity', async (t) => {
  const home = fixture(t);
  const source = legacyTree(home.base);
  const plan = planAgentConfig({
    legacySource: source,
    sourceRoot: home.sourceRoot,
    fromHome: path.dirname(home.sourceRoot),
    fromDataDir: home.dataDir,
    targetRoot: targetRootOf(home.home, { current: CURRENT }),
    maps: createMaps({ legacy: LEGACY, current: CURRENT }),
    brand: { legacy: LEGACY, current: CURRENT },
    fs,
  });
  // Not merely "an equal object": the same bytes, including the file's own indentation and newline.
  assert.equal(plan.content, configText());
  assert.equal(plan.content, fs.readFileSync(path.join(source, LEGACY_PRODUCT_DIR, LEGACY_CONFIG_NAME), 'utf8'));
});
