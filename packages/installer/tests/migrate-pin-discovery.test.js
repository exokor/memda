'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// FIND THE PINNED MEMDA DATA DIR THE WAY THE RUNNING BUILD DOES.
//
// The finding this file pins: on a real hub the CTM service unit sets NEITHER `CTM_DATA_DIR` NOR
// `MEMDA_DATA_DIR`, yet `<home>/live-data` is the Memda data dir in use. The pin does not come from
// the unit, so a discovery that reads only the unit env and the process env sees NOTHING -- the
// the pinned-dir handling never runs, and the whole live-data tree is carried to
// `<target>/live-data/`, where the new build never reads it (a data-unreachable outcome).
//
// The rule that does produce it (packages/installer/lib/migrate/layout-source.js `spawnRuleDataDir`, and its
// header for the file:line citations):
//   1. CTM's Memda supervisor passes `MEMDA_LIVE_DATA_DIR=<home>/live-data` to the daemon it spawns
//      (packages/ctm/lib/memda-supervisor.js:2075; `memdaLiveDataDir()` :753-759 answers
//      `<os.homedir()>/.memda/live-data` for a primary and `<configDir>/live-data` otherwise) -- a
//      SPAWN ENV, never written to the unit;
//   2. Memda's own served-brain rule then reads its data dir OUT of that variable when no
//      `MEMDA_DATA_DIR` is set (packages/agent/lib/live-data-role-guard.js:125-139; the dir itself comes from
//      packages/agent/lib/health/parts/02-brain-query.js:471-475), gated on `<live-data>/instance-id.json`
//      being there ("a daemon is really serving it"); CTM's own brain-path reader defaults to the same
//      `<home>/.memda/live-data` (packages/ctm/server/parts/04-handle-memda.js — see
//      `_defaultMemdaBrainPath`).
//
// So the RULE ORDER is: unit env -> process env -> spawn rule (proven by a marker file inside
// `<home>/live-data`) -> `<home>/data`. The migrator now applies that order and REPORTS where each pin
// came from: `  data dirs: ctm=<home-relative dir> (<source>) memda=<home-relative dir> (<source>)`.
//
// Safety: every fixture is SYNTHETIC, under `fs.mkdtempSync(os.tmpdir())` and asserted to be there
// before the first write. No real data home (~/.memda, ~/.memda, ~/.local/state/ctm-memda,
// ~/.cache/ctm-memda*), no ~/.claude, no ~/.codex, no service, no port, no network. Every id is
// INVENTED and every name is DERIVED from brand.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runMigrate, formatMigrate } = require('../lib/migrate');
const { createMaps } = require('../lib/migrate/maps');
const { resolveSourceLayout, formatDataDirPins, spawnRuleDataDir } = require('../lib/migrate/layout-source');
const { censusDataDir } = require('../lib/migrate/census');
const { pinnedDirsOf } = require('../lib/migrate/pinned-dir-adopt');
const { CURRENT, LEGACY } = require('../lib/brand');
const { stoppedCheckout } = require('./helpers');
const {
  buildPinnedAdoptHome, addPathCell, readPathCells, readTelemetry, targetRoot, dataDirOf, LIVE_DATA_DIR_NAME, DATA_DIR_NAME,
} = require('./helpers/pinned-adopt-fixture');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const FILE_CLASSES = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'file-classes.json'), 'utf8'));
const COLUMN_CLASSES = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8'));

// The export's brand pair, built the way the other migrate tests build it.
const EXPORT_SPELLINGS = ['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda'];
const EXPORT_CURRENT = { ...CURRENT, spellings: EXPORT_SPELLINGS };
const BRANDS = [
  { label: 'tools', brand: { legacy: LEGACY, current: CURRENT } },
  { label: 'export', brand: { legacy: LEGACY, current: EXPORT_CURRENT } },
];

function renamedColumns(m) {
  const dbs = {};
  for (const [file, entry] of Object.entries(JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8')).dbs)) {
    const tables = {};
    for (const [table, decl] of Object.entries(entry.tables)) {
      if (decl === 'derived') { tables[m.mapName(table)] = decl; continue; }
      const columns = {};
      for (const [column, cls] of Object.entries(decl)) columns[m.mapName(column)] = cls;
      tables[m.mapName(table)] = columns;
    }
    dbs[m.mapName(file)] = { tables };
  }
  return JSON.parse(JSON.stringify({
    schema: 1,
    ignoreTables: [], runtimeTables: [], residueTables: {}, residueColumns: {}, kvValueJson: {}, dbs,
  }));
}

function renamedFiles(m) {
  const rename = (names) => Object.fromEntries(Object.entries(names || {}).map(([name, action]) => [m.mapName(name), action]));
  return {
    schema: FILE_CLASSES.schema,
    home: rename(FILE_CLASSES.home),
    data: rename(FILE_CLASSES.data),
    nested: FILE_CLASSES.nested,
    patterns: (FILE_CLASSES.patterns || []).map((pattern) => ({ ...pattern, match: m.mapName(pattern.match) })),
  };
}

function fixture(t, { pin = 'spawn-rule', brand = BRANDS[0].brand, markers = 'both', telemetryTwin = true } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-pin-discovery-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.ok(base.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${base}`);
  return buildPinnedAdoptHome(base, { brand, pin, markers, telemetryTwin });
}

function supervisorStoppedExec(file, args = []) {
  if (file === 'launchctl' && args[0] === 'print') return { status: 1, stdout: '', stderr: '' };
  if (file === 'systemctl' && args.includes('is-active')) return { status: 0, stdout: 'inactive\n', stderr: '' };
  return { status: 0, stdout: '', stderr: '' };
}

function applyOptions(f, { brand = BRANDS[0].brand, extra = {} } = {}) {
  const m = createMaps({ legacy: brand.legacy, current: brand.current, fromHome: f.machineHome, toHome: f.toHome });
  const manifests = brand === BRANDS[0].brand
    ? { files: FILE_CLASSES }
    : { columns: renamedColumns(m), files: renamedFiles(m) };
  return {
    from: f.sourceRoot,
    home: f.toHome,
    verb: 'apply',
    homedir: f.toHome,
    brand,
    unitPath: f.unitPath,
    manifests,
    integrations: {
      planIntegrations: () => ({ items: [], refusals: [] }),
      applyIntegrations: () => ({ applied: [], backedUp: [] }),
      finalizeIntegrations: () => ({ removed: [] }),
      rollbackIntegrations: () => ({ restored: [] }),
    },
    service: { startService: async () => ({ running: true, pid: 4242 }), stopService: async () => ({ stopped: true }) },
    exec: supervisorStoppedExec,
    log: () => {},
    ...stoppedCheckout(path.dirname(f.toHome)),
    ...extra,
  };
}

const exists = (file) => fs.existsSync(file);
// Every regular FILE under a directory (recursively), home-relative and sorted: "what came across".
function relativeFiles(dir) {
  if (!exists(dir)) return [];
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath || entry.path, entry.name)).split(path.sep).join('/'))
    .sort();
}

const pinLine = (summary) => summary.split('\n').find((text) => text.startsWith('  data dirs: ')) || null;

// ── 1. the pin DISCOVERY itself: the spawn rule, the unit pin, and the default ──────────────────────

for (const { label, brand } of BRANDS) {
  test(`a unit with NO pin, whose live-data dir carries a marker, resolves memda=live-data (spawn-rule) (${label} brand)`, async (t) => {
    const f = fixture(t, { pin: 'spawn-rule', brand });
    // The unit exists and carries HOME only: no CTM_DATA_DIR, no MEMDA_DATA_DIR -- the hub's shape.
    const unitText = fs.readFileSync(f.unitPath, 'utf8');
    assert.equal(/DATA_DIR=/.test(unitText), false, `the fixture unit pins nothing: ${unitText}`);

    // The rule, as a question about the legacy home's FILES: the served marker (and the live-data
    // protection marker) inside `<home>/live-data`.
    assert.ok(exists(f.files.servedMarker), 'the served marker is in the pinned dir');
    assert.ok(exists(f.files.liveMarker), 'the live-data protection marker is in the pinned dir');
    const spawn = spawnRuleDataDir({ root: f.sourceRoot, fsImpl: fs });
    assert.equal(spawn && spawn.dir, f.pinnedDir, 'the spawn rule names <home>/live-data');
    assert.equal(spawn.marker, `${LIVE_DATA_DIR_NAME}/instance-id.json`, 'and names the marker it read');

    // resolveSourceLayout (the run's own entry point, with no unit env at all) reports the pin.
    const layout = resolveSourceLayout({ sourceRoot: f.sourceRoot, home: f.machineHome, fsImpl: fs, unitPath: f.unitPath, brand });
    assert.equal(layout.ok, true, layout.refusals.join('\n'));
    assert.equal(layout.pin.brain.dir, f.pinnedDir);
    assert.equal(layout.pin.brain.source, 'spawn-rule');
    assert.equal(layout.pin.ctm.dir, f.defaultDir);
    assert.equal(layout.pin.ctm.source, 'default');
    assert.equal(layout.brainDir, f.pinnedDir, 'the resolved brain dir IS the pinned dir');
  });

  test(`a unit pin still wins where the product's precedence says it does (${label} brand)`, async (t) => {
    const f = fixture(t, { pin: 'memda-only', brand });
    const layout = resolveSourceLayout({ sourceRoot: f.sourceRoot, home: f.machineHome, fsImpl: fs, unitPath: f.unitPath, brand });
    assert.equal(layout.ok, true, layout.refusals.join('\n'));
    assert.equal(layout.pin.brain.dir, f.pinnedDir);
    assert.equal(layout.pin.brain.source, 'unit', 'the SERVICE DEFINITION named it, so the unit pin is the answer');
    // The spawn rule is not even consulted: the unit's own env is the first source in the order.
    assert.equal(layout.pin.ctm.source, 'default');
  });

  test(`no pin anywhere resolves both dirs to data (default) and changes nothing (${label} brand)`, async (t) => {
    const f = fixture(t, { pin: 'none', brand });
    const layout = resolveSourceLayout({ sourceRoot: f.sourceRoot, home: f.machineHome, fsImpl: fs, unitPath: f.unitPath, brand });
    assert.equal(layout.ok, true, layout.refusals.join('\n'));
    assert.equal(layout.pin.brain.dir, f.defaultDir);
    assert.equal(layout.pin.brain.source, 'default');
    assert.equal(layout.pin.ctm.source, 'default');
    assert.equal(layout.brainDir, f.defaultDir);
    // Nothing the spawn rule could read: no marker in a `live-data/` dir (there is none at all).
    assert.equal(spawnRuleDataDir({ root: f.sourceRoot, fsImpl: fs }), null);
  });
}

// ── 2. the marker is the evidence: either spelling proves it, a bare live-data/ dir does not ────────

for (const markers of ['served', 'live']) {
  test(`the ${markers} marker alone proves the spawn rule`, async (t) => {
    const f = fixture(t, { pin: 'spawn-rule', markers });
    const spawn = spawnRuleDataDir({ root: f.sourceRoot, fsImpl: fs });
    assert.ok(spawn, `the ${markers} marker is enough`);
    assert.equal(spawn.dir, f.pinnedDir);
  });
}

// ── 2b. the protection marker's NAME follows the run's brand, not a module-load constant ─────
//
// The live-data protection marker is `<the LEGACY brand's home dir name>-live-data`. A brand pair whose
// legacy home dir name differs from brand.js LEGACY (the exported product's) writes a differently named
// marker, so the spawn rule has to spell it from the INJECTED brand. A frozen constant reads the wrong
// name, misses the marker and loses the pin -- the whole live-data tree is then carried to `<target>/live-data`.

// The export's shape, in the one field the marker name reads.
const DIFFERENT_LEGACY_BRAND = Object.freeze({
  legacy: Object.freeze({ ...LEGACY, homeDirName: `${LEGACY.homeDirName}-legacy` }),
  current: CURRENT,
});

test('the spawn rule reads the protection marker under the INJECTED brand\'s legacy home dir name', async (t) => {
  const f = fixture(t, { pin: 'spawn-rule', brand: DIFFERENT_LEGACY_BRAND, markers: 'live' });
  assert.ok(exists(f.files.liveMarker), 'the brand-legacy protection marker is in the pinned dir');
  assert.equal(path.basename(f.files.liveMarker), `${DIFFERENT_LEGACY_BRAND.legacy.homeDirName}-live-data`);

  // The run's own brand finds its own marker.
  const spawn = spawnRuleDataDir({ root: f.sourceRoot, brand: DIFFERENT_LEGACY_BRAND, fsImpl: fs });
  assert.ok(spawn, 'the injected brand finds the protection marker it really wrote');
  assert.equal(spawn.dir, f.pinnedDir);
  assert.equal(spawn.marker, `${LIVE_DATA_DIR_NAME}/${DIFFERENT_LEGACY_BRAND.legacy.homeDirName}-live-data`);

  // And the run's own entry point reports the pin rather than falling back to `<home>/data`.
  const layout = resolveSourceLayout({ sourceRoot: f.sourceRoot, home: f.machineHome, fsImpl: fs, unitPath: f.unitPath, brand: DIFFERENT_LEGACY_BRAND });
  assert.equal(layout.ok, true, layout.refusals.join('\n'));
  assert.equal(layout.pin.brain.source, 'spawn-rule');
  assert.equal(layout.brainDir, f.pinnedDir, 'the brand-legacy marker resolves the pinned dir');
});

test('the identity brand is unchanged -- the default reads the LEGACY-named marker, and only that', async (t) => {
  const f = fixture(t, { pin: 'spawn-rule', brand: BRANDS[0].brand, markers: 'live' });
  // No brand argument: brand.js LEGACY/CURRENT is the default and behaves exactly as before.
  const spawn = spawnRuleDataDir({ root: f.sourceRoot, fsImpl: fs });
  assert.ok(spawn, 'the identity default still finds the LEGACY-named marker');
  assert.equal(spawn.dir, f.pinnedDir);
  assert.equal(spawn.marker, `${LIVE_DATA_DIR_NAME}/${LEGACY.homeDirName}-live-data`);
  // The brand-sensitivity is real in both directions: the identity default does NOT read a marker
  // spelled for another brand, so the fix cannot regress the tools run.
  assert.equal(spawnRuleDataDir({ root: f.sourceRoot, brand: DIFFERENT_LEGACY_BRAND, fsImpl: fs }), null,
    'a brand-legacy name is not the identity name');
});

test('a live-data/ dir with NO marker is not the spawn rule', async (t) => {
  const f = fixture(t, { pin: 'none' });
  fs.mkdirSync(path.join(f.sourceRoot, LIVE_DATA_DIR_NAME), { recursive: true });
  fs.writeFileSync(path.join(f.sourceRoot, LIVE_DATA_DIR_NAME, 'unrelated.bin'), 'bytes\n');
  assert.equal(spawnRuleDataDir({ root: f.sourceRoot, fsImpl: fs }), null, 'nothing proves a daemon ever served it');
  const layout = resolveSourceLayout({ sourceRoot: f.sourceRoot, home: f.machineHome, fsImpl: fs, unitPath: f.unitPath });
  // The brain is under `<home>/data` in this shape, so the answer is the default and NOT spawn-rule.
  assert.equal(layout.pin.brain.source, 'default');
});

// ── 3. a full apply on the realistic shape adopts live-data into <target>/data ───────────────────────
//
// The acceptance test the brief names: the SPAWN-RULE shape must behave EXACTLY as a unit pin does.

for (const { label, brand } of BRANDS) {
  test(`a full apply adopts the spawn-rule live-data into <target>/data exactly as a unit pin does (${label} brand)`, async (t) => {
    const spawnRule = fixture(t, { pin: 'spawn-rule', brand });
    const unitPinned = buildPinnedAdoptHome(
      fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-pin-discovery-unit-'))),
      { brand, pin: 'memda-only' },
    );
    t.after(() => fs.rmSync(unitPinned.base, { recursive: true, force: true }));

    const fromRule = await runMigrate(applyOptions(spawnRule, { brand }));
    const fromUnit = await runMigrate(applyOptions(unitPinned, { brand }));
    assert.notEqual(fromRule.exitCode, 3, `an internal error: ${fromRule.error && fromRule.error.message}`);
    assert.equal(fromRule.exitCode, 0, fromRule.refusals.join('\n'));
    assert.equal(fromUnit.exitCode, 0, fromUnit.refusals.join('\n'));
    assert.equal(fromRule.verify.ok, true, JSON.stringify(fromRule.refusals));

    // The pinned families land under `<target>/data/`, and NOTHING is left under `<target>/live-data/`.
    for (const rel of ['chat-attachments/a.txt', 'run-artifacts/r1.json', 'usage-journals/usage-1.sqlite']) {
      assert.ok(exists(path.join(dataDirOf(spawnRule), rel)), `${rel} is carried into <target>/data`);
    }
    assert.equal(fs.readFileSync(path.join(dataDirOf(spawnRule), 'run-artifacts', 'r1.json'), 'utf8'), '{"pinned":1}\n');
    assert.deepEqual(
      relativeFiles(path.join(targetRoot(spawnRule), LIVE_DATA_DIR_NAME)).filter((rel) => !rel.startsWith('legacy-archive')),
      [],
      'no file is left under <target>/live-data/',
    );

    // EXACTLY as a unit pin: the same set of files under `<target>/data`, minus the marker files the
    // spawn-rule home carries and the unit-pinned home does not (they are ARCHIVED, never carried live).
    const ruleFiles = relativeFiles(dataDirOf(spawnRule));
    const unitFiles = relativeFiles(dataDirOf(unitPinned));
    // The SAME tree a unit pin produces. The served marker (`instance-id.json`) is the one file the
    // spawn-rule home carries that a unit-pinned home need not: the manifest's own `instance-id.json`
    // rule TRANSFORMS it into the identity file the new build reads beside the brain, so it belongs at
    // `<target>/data/instance-id.json` -- never under `<target>/live-data/`. Nothing else may differ in
    // either direction.
    assert.deepEqual(ruleFiles.filter((rel) => rel !== 'instance-id.json' && !unitFiles.includes(rel)), [], 'nothing beyond the identity file is extra');
    assert.deepEqual(unitFiles.filter((rel) => !ruleFiles.includes(rel)), [], 'nothing a unit pin carries is missing');
    assert.ok(exists(path.join(dataDirOf(spawnRule), 'instance-id.json')), 'the identity file lands beside the brain');
    // The live-data PROTECTION marker is accounted for, not dropped and not live: the manifest's
    // liveness rule ARCHIVES it under `<target>/legacy-archive/live-data/<its mapped name>`.
    assert.equal(ruleFiles.includes(`${brand.legacy.homeDirName}-live-data`), false, 'the protection marker is not live in the new data dir');
    const markerArchive = path.join(targetRoot(spawnRule), 'legacy-archive', LIVE_DATA_DIR_NAME);
    const archivedMarkers = relativeFiles(markerArchive).filter((rel) => rel.endsWith('-live-data'));
    assert.equal(archivedMarkers.length, 1, `the protection marker is archived under ${markerArchive}: ${JSON.stringify(relativeFiles(markerArchive))}`);
    assert.equal(fromRule.files.pinnedDirAdopt.totals.carried > 0, true, 'the adoption ran');

    // The run SUMMARY says where the pin came from, in the report's own words, home-relative only.
    const summary = formatMigrate(fromRule);
    const line = pinLine(summary);
    assert.ok(line, `the data dirs line is printed:\n${summary}`);
    assert.equal(line, `  data dirs: ctm=${DATA_DIR_NAME} (default) memda=${LIVE_DATA_DIR_NAME} (spawn-rule)`);
    assert.equal(line.includes(spawnRule.sourceRoot), false, 'no absolute path is printed');
    assert.equal(/\s\/[^ ]/.test(line), false, 'no absolute path is printed');
  });
}

// ── 3b. PARITY with the product's own rule (read as TEXT, never required) ──────────────────────────
//
// The installer ships dependency-free and must not run a product checkout's module graph at test time
// (layout-source.js's own rule), so the rule is MIRRORED, not required -- and this check is what keeps
// the mirror honest: it reads the product files the header cites and asserts the two SPELLINGS the
// mirror depends on (the served marker's name, and the live-data directory the spawn rule names) are
// still the product's own. The paths are built from brand.js (`LEGACY.spellings[8]` is the legacy
// product directory, exactly as pinned-defaults.js builds its own), so the export re-spells nothing
// here. A tree without the product beside it (the export) SKIPS loudly rather than passing quietly.

const PRODUCT_DIR = path.join(__dirname, '..', '..', LEGACY.spellings[8]);
const PRODUCT_FILES = [
  ['lib/live-data-role-guard.js', 'the served-brain rule (resolveServedBrainDbPath)'],
  ['lib/health/parts/02-brain-query.js', 'the live-data dir resolver (resolveLiveDataDir)'],
  ['brain.js', "the daemon's own DATA_DIR"],
];
const PRODUCT_ROOT_PRESENT = fs.existsSync(path.join(PRODUCT_DIR, 'package.json'));

for (const [rel, what] of PRODUCT_FILES) {
  test(`the mirror still names what the product names: ${what}`, { skip: PRODUCT_ROOT_PRESENT ? false : 'no product tree beside the installer' }, () => {
    const text = fs.readFileSync(path.join(PRODUCT_DIR, rel), 'utf8');
    switch (rel) {
      case 'lib/live-data-role-guard.js':
        // The SERVED marker: the file the product opens `<live-data>/memda-brain.db` only when it is
        // there is the one this run reads (SERVED_MARKER_NAME).
        assert.match(text, /instance-id\.json/, 'the served marker is still instance-id.json');
        assert.match(text, /MEMDA_DATA_DIR/, 'the env name the rule reads first is still MEMDA_DATA_DIR');
        break;
      case 'lib/health/parts/02-brain-query.js':
        // The DIR: `MEMDA_LIVE_DATA_DIR`, else `<home>/<legacy home dir>/live-data`.
        assert.match(text, /MEMDA_LIVE_DATA_DIR/, 'the spawn-env name is still MEMDA_LIVE_DATA_DIR');
        assert.match(text, /'live-data'/, 'the directory name is still live-data');
        break;
      default:
        // The daemon's default is `<home>/data` -- the fallback the rule order ends on.
        assert.match(text, /MEMDA_DATA_DIR/, "the daemon still resolves MEMDA_DATA_DIR");
        assert.match(text, /'data'/, 'and still falls back to the data dir');
        break;
    }
  });
}

// ── 4. the line is printed on every resolved run (the unit pin and the default), home-relative ─────

for (const { label, brand } of BRANDS) {
  test(`the data dirs line is printed on every outcome, with no absolute path (${label} brand)`, async (t) => {
    const pinned = fixture(t, { pin: 'memda-only', brand });
    const pinnedResult = await runMigrate(applyOptions(pinned, { brand }));
    assert.equal(pinLine(formatMigrate(pinnedResult)), `  data dirs: ctm=${DATA_DIR_NAME} (default) memda=${LIVE_DATA_DIR_NAME} (unit)`);

    const flat = fixture(t, { pin: 'none', brand });
    const flatResult = await runMigrate(applyOptions(flat, { brand }));
    assert.equal(pinLine(formatMigrate(flatResult)), `  data dirs: ctm=${DATA_DIR_NAME} (default) memda=${DATA_DIR_NAME} (default)`);

    // …and the formatter itself is pure and home-relative (no path ever leaks through it): a dir
    // outside the legacy home is named by its basename, and no pin block means no line at all.
    const home = fixture(t, { pin: 'none', brand });
    assert.deepEqual(formatDataDirPins(home.sourceRoot, null), [], 'no pin block, no line');
    assert.deepEqual(
      formatDataDirPins(home.sourceRoot, { ctm: { dir: path.join(home.sourceRoot, DATA_DIR_NAME), source: 'default' }, brain: { dir: '/elsewhere/absolute', source: 'unit' } }),
      [`  data dirs: ctm=${DATA_DIR_NAME} (default) memda=absolute (unit)`],
      'a dir outside the home is named by its basename, never an absolute path',
    );
  });
}


// ── 5. THE PINNED DIR'S OWN DATABASE IS MIGRATED, NOT BYTE-COPIED ───────
//
// The no-loss rule also means "adopted properly": a database the new build reads must arrive as a
// MIGRATED database -- its path cells rewritten to the target home -- and never as a byte copy under a
// directory nothing reads. `pinnedDataDirPlan` therefore runs for EVERY pinned dir (`dataDir` AND
// `brainDir`, deduplicated, the default `<home>/data` skipped), exactly like the adoption walk's
// `adoptDirs`; before this, a Memda-only pin left `live-data/telemetry.db` to the adoption walk, which
// carried it byte for byte.

for (const pin of ['spawn-rule', 'memda-only']) {
  for (const { label, brand } of BRANDS) {
    test(`the pinned dir's own telemetry.db is MIGRATED with its path cell rewritten (${pin} pin, ${label} brand)`, async (t) => {
      // NO `<home>/data` twin, so nothing but the pinned dir holds this database.
      const f = fixture(t, { pin, brand, telemetryTwin: false });
      const pinnedCell = path.join(f.pinnedDir, 'run-artifacts', 'x');
      addPathCell(path.join(f.pinnedDir, 'telemetry.db'), pinnedCell);
      assert.equal(exists(path.join(f.defaultDir, 'telemetry.db')), false, 'the fixture has no data-dir twin');

      const result = await runMigrate(applyOptions(f, { brand }));
      assert.notEqual(result.exitCode, 3, `an internal error: ${result.error && result.error.message}`);
      assert.equal(result.exitCode, 0, result.refusals.join('\n'));
      assert.equal(result.verify.ok, true, JSON.stringify(result.refusals));

      // (1) it arrives as a DATABASE under `<target>/data`, with the pinned copy's rows...
      const landed = path.join(dataDirOf(f), 'telemetry.db');
      assert.ok(exists(landed), 'the pinned telemetry.db is migrated into <target>/data');
      assert.deepEqual(readTelemetry(landed), ['pinned-1', 'pinned-2'], 'the pinned rows are the ones migrated');

      // (2) ... and its path cell REWRITTEN to the target home (a byte copy would still spell the source).
      const expected = path.join(targetRoot(f), DATA_DIR_NAME, 'run-artifacts', 'x');
      assert.deepEqual(readPathCells(landed), [expected], 'the path cell names the target home');
      assert.equal(result.dbs.some((db) => db.file === 'telemetry.db'), true, 'result.dbs names it: it was migrated, not snapshotted');

      // (3) ... and NO byte copy of it exists anywhere under the target (the old failure mode: the
      // same bytes under `<target>/live-data/`, or under the archive, unrewritten).
      assert.deepEqual(relativeFiles(targetRoot(f)).filter((rel) => rel.endsWith('telemetry.db')), [DATA_DIR_NAME + '/telemetry.db']);

      // (4) the census, the engine and the result still AGREE: every database the census reads off the
      // layout's dirs (the pinned dir AND the default data dir) is one `result.dbs` names.
      const m = createMaps({ legacy: brand.legacy, current: brand.current, fromHome: f.machineHome, toHome: f.toHome });
      const classes = brand === BRANDS[0].brand ? COLUMN_CLASSES : renamedColumns(m);
      const census = censusDataDir({ dataDir: f.defaultDir, classes, brand, pinnedDirs: [f.pinnedDir] });
      assert.equal(census.ok, true, 'the census is clean');
      const censused = census.dbs.filter((db) => db.tables > 0).map((db) => db.dbFile);
      assert.ok(censused.includes('telemetry.db'), `the census read the pinned database: ${JSON.stringify(censused)}`);
      const migrated = new Set(result.dbs.map((item) => item.file));
      for (const name of censused) assert.ok(migrated.has(name), `result.dbs names the censused database ${name}: ${JSON.stringify([...migrated])}`);
    });
  }
}

test('the pinned db plan runs for every pinned dir, deduplicated and never for the default data dir', async (t) => {
  const f = fixture(t, { pin: 'spawn-rule' });
  assert.deepEqual(
    pinnedDirsOf({ dataDir: f.defaultDir, brainDir: f.pinnedDir, srcRoot: f.sourceRoot }),
    [f.pinnedDir],
    'the default data dir is skipped, the pinned one kept',
  );
  assert.deepEqual(
    pinnedDirsOf({ dataDir: f.pinnedDir, brainDir: f.pinnedDir, srcRoot: f.sourceRoot }),
    [f.pinnedDir],
    'a dir pinned by both sides is planned ONCE',
  );
  assert.deepEqual(pinnedDirsOf({ dataDir: f.defaultDir, brainDir: f.defaultDir, srcRoot: f.sourceRoot }), [], 'nothing pinned, nothing planned');
  assert.equal(exists(f.defaultDir), true);
});
