'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// ADOPT A PINNED DATA DIRECTORY (packages/installer/lib/migrate/pinned-dir-adopt.js).
//
// A legacy service unit pins `MEMDA_DATA_DIR=<home>/live-data` (the realistic shape) and sometimes
// `CTM_DATA_DIR=<home>/live-data` too. The NEW install sets no pin, so both services read
// `<target home>/data` -- and everything the pinned dir held arrived under `<target>/live-data/`, where
// nothing looks. This file pins the fix, all of it read off the run's own result object and target tree:
//
//   (1) CARRIED: every family under the pinned dir lands under `<target>/data/<its relative path>`, and
//       NO FILE is left under `<target>/live-data/` (only the directories the copy class recreates).
//   (2) TWINS: the `<home>/data` twin of the same destination is classified -- identical (one copy),
//       line-prefix (the longer carried, the shorter archived), divergent (both kept: the pinned copy
//       ACTIVE at `<target>/data/<rel>`, the twin archived under `legacy-archive/data-clash/data/`; in
//       the dual-writer `sync-inbox/` family the twin stays BESIDE it as `<name>.from-data`). NOTHING
//       refuses over a divergent pair.
//   (3) THE SKIP/LIVENESS SPLIT: a `skip`-class family (perf-incidents/) and a name nobody classified
//       are CARRIED; a name whose manifest skip reason is process LIVENESS (a pid, lock or socket) is
//       ARCHIVED under `<target>/legacy-archive/live-data/`, never dropped and never live in the new
//       data dir.
//   (4) THE COUNTS: one `live-data <family>: ...` line per family plus the summary line, counts only.
//   (5) THE GUARD: a file the plan does not account for refuses the run with a COUNT only (exercised
//       through the run's own test seam, never by breaking the code).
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
const { DatabaseSync } = require('node:sqlite');

const { runMigrate, formatMigrate } = require('../lib/migrate');
const { createMaps } = require('../lib/migrate/maps');
const { sessionsPathPairs } = require('../lib/migrate/sessions-consolidate');
const { CURRENT, LEGACY } = require('../lib/brand');
const { stoppedCheckout } = require('./helpers');
const {
  buildPinnedAdoptHome, readTelemetry, targetRoot, dataDirOf, archiveOf, DATA_DIR_NAME, LIVE_DATA_DIR_NAME, U,
} = require('./helpers/pinned-adopt-fixture');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const FILE_CLASSES = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'file-classes.json'), 'utf8'));

// The export's brand pair, built the way the other migrate tests build it.
const EXPORT_SPELLINGS = ['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda'];
const EXPORT_CURRENT = { ...CURRENT, spellings: EXPORT_SPELLINGS };
const BRANDS = [
  { label: 'tools', brand: { legacy: LEGACY, current: CURRENT } },
  { label: 'export', brand: { legacy: LEGACY, current: EXPORT_CURRENT } },
];
const PINS = ['memda-only', 'both'];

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

function fixture(t, { pin = 'memda-only', brand = BRANDS[0].brand } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-pinned-adopt-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.ok(base.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${base}`);
  return buildPinnedAdoptHome(base, { brand, pin });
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
const read = (file) => fs.readFileSync(file, 'utf8');
// Every regular FILE under a directory (recursively): the "is anything left behind" question.
function filesUnder(dir) {
  if (!exists(dir)) return [];
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => String(path.join(entry.parentPath || entry.path, entry.name)));
}
const familyLine = (summary, family) => {
  const line = summary.split('\n').find((text) => text.startsWith(`  live-data ${family}: `));
  assert.ok(line, `a per-family line for ${family}: ${JSON.stringify(summary.split('\n').filter((text) => text.includes('live-data')))}`);
  return line;
};
const summaryLine = (summary) => {
  const line = summary.split('\n').find((text) => text.startsWith('  live-data adopted: '));
  assert.ok(line, 'the summary line is printed');
  return line;
};

// ── (1)+(2) the realistic shape, both pin shapes × both brand pairs ────────────────────────────────

for (const pin of PINS) {
  for (const { label, brand } of BRANDS) {
    test(`the pinned dir is adopted into <target>/data and nothing is left under <target>/live-data (${pin} pin, ${label} brand)`, async (t) => {
      const f = fixture(t, { pin, brand });
      const result = await runMigrate(applyOptions(f, { brand }));
      assert.notEqual(result.exitCode, 3, `an internal error: ${result.error && result.error.message}`);
      assert.equal(result.exitCode, 0, result.refusals.join('\n'));
      assert.equal(result.verify.ok, true, JSON.stringify(result.refusals));

      // The manifest's `copy` families arrive under `<target>/data/`, byte for byte.
      for (const rel of ['chat-attachments/a.txt', 'run-artifacts/r1.json', 'usage-journals/usage-1.sqlite']) {
        const landed = path.join(dataDirOf(f), rel);
        assert.ok(exists(landed), `${rel} is carried into <target>/data`);
      }
      assert.equal(read(path.join(dataDirOf(f), 'chat-attachments', 'a.txt')), 'pinned attachment\n');
      // The divergent `run-artifacts/r1.json` pair keeps the PINNED copy ACTIVE.
      assert.equal(read(path.join(dataDirOf(f), 'run-artifacts', 'r1.json')), '{"pinned":1}\n');
      // A family with no twin is carried whole.
      assert.equal(read(path.join(dataDirOf(f), 'transcript-archive', 'shard.bin')), 'shard bytes\n');

      // ... and NOTHING is left under `<target>/live-data/`: no file of any family, only directories.
      assert.deepEqual(filesUnder(path.join(targetRoot(f), LIVE_DATA_DIR_NAME)), [], 'no file is left under <target>/live-data/');
      assert.equal(exists(path.join(targetRoot(f), LIVE_DATA_DIR_NAME, 'run-artifacts', 'r1.json')), false);

      // The counts line is printed with the family counts and the summary.
      const summary = formatMigrate(result);
      assert.match(familyLine(summary, 'run-artifacts'), /carried=1 identical=0 prefix=0 divergent=1 archived=1/);
      assert.match(summaryLine(summary), /^ {2}live-data adopted: carried=\d+ identical=1 prefix=1 replaced=\d+ divergent=\d+$/);
      // Counts only, never a file name or a row value.
      assert.equal(summary.includes('r1.json'), false, 'no file name is printed');
      assert.equal(summary.includes(U.agent), false, 'no row value is printed');
      // The liveness exception is REPORTED (the exact names are in the report too).
      assert.equal(result.files.pinnedDirAdopt.liveness.length, 1);
      assert.match(result.files.pinnedDirAdopt.liveness[0], /\.pid$/);
    });
  }
}

// ── (2) the CTM pin: the CTM-only families arrive too ──────────────────────────────────────────────

for (const { label, brand } of BRANDS) {
  test(`a CTM_DATA_DIR pin adopts the same dir (${label} brand)`, async (t) => {
    const f = fixture(t, { pin: 'ctm', brand });
    const result = await runMigrate(applyOptions(f, { brand }));
    assert.equal(result.exitCode, 0, result.refusals.join('\n'));
    for (const rel of ['worker-reports/report.txt', 'scrollback/host-1.bin', 'model-profiles/lead.json']) {
      assert.ok(exists(path.join(dataDirOf(f), rel)), `${rel} is carried into <target>/data`);
    }
    assert.deepEqual(filesUnder(path.join(targetRoot(f), LIVE_DATA_DIR_NAME)), []);
  });
}

// ── (3) the pair classes: identical, prefix, divergent-replaced ─────────────────────────────────────

for (const { label, brand } of BRANDS) {
  test(`identical, line-prefix and divergent pairs all keep their bytes (${label} brand)`, async (t) => {
    const f = fixture(t, { brand });
    const result = await runMigrate(applyOptions(f, { brand }));
    assert.equal(result.exitCode, 0, result.refusals.join('\n'));

    // IDENTICAL: one copy, the pinned one, and no archive of the twin.
    assert.equal(read(path.join(dataDirOf(f), 'session-images', 'same.txt')), 'identical bytes\n');
    assert.equal(exists(path.join(archiveOf(f), 'data-clash', DATA_DIR_NAME, 'session-images', 'same.txt')), false, 'an identical twin is not archived');

    // LINE-PREFIX: the pinned copy is the LONGER one, so it is carried and the twin (a stub) is
    // archived byte for byte.
    const carried = path.join(dataDirOf(f), 'worker-reports', 'report.txt');
    assert.equal(read(carried), 'line one\nline two\nline three\n');
    const archivedStub = path.join(archiveOf(f), 'data-clash', DATA_DIR_NAME, 'worker-reports', 'report.txt');
    assert.ok(exists(archivedStub), 'the shorter (stub) copy is archived');
    assert.equal(read(archivedStub), 'line one\n', 'archived byte for byte');

    // DIVERGENT: the pinned copy is ACTIVE at the destination, the twin is archived, never dropped.
    assert.equal(read(path.join(dataDirOf(f), 'run-artifacts', 'r1.json')), '{"pinned":1}\n');
    const archivedTwin = path.join(archiveOf(f), 'data-clash', DATA_DIR_NAME, 'run-artifacts', 'r1.json');
    assert.ok(exists(archivedTwin), 'the divergent twin is archived');
    assert.equal(read(archivedTwin), '{"data":1}\n', 'archived byte for byte');
    assert.equal(read(path.join(f.defaultDir, 'run-artifacts', 'r1.json')), '{"data":1}\n', 'the source twin is untouched');

    const summary = formatMigrate(result);
    assert.match(familyLine(summary, 'session-images'), /carried=1 identical=1 prefix=0 divergent=0 archived=0/);
    assert.match(familyLine(summary, 'worker-reports'), /carried=1 identical=0 prefix=1 divergent=0 archived=1/);
    assert.match(familyLine(summary, 'run-artifacts'), /carried=1 identical=0 prefix=0 divergent=1 archived=1/);
    // A family with no twin is a plain carry, and is not on the divergent list.
    assert.match(familyLine(summary, 'transcript-archive'), /carried=1 identical=0 prefix=0 divergent=0 archived=0/);
  });
}

// ── (4) the telemetry.db pair: the pinned copy is active, the twin is readable in the archive ───────

for (const { label, brand } of BRANDS) {
  test(`a dual-writer telemetry.db keeps the pinned copy active and archives the twin's rows (${label} brand)`, async (t) => {
    const f = fixture(t, { brand });
    const result = await runMigrate(applyOptions(f, { brand }));
    assert.equal(result.exitCode, 0, result.refusals.join('\n'));

    // The ACTIVE copy is the pinned one (its rows), migrated as a `db` entry into `<target>/data/`.
    const active = path.join(dataDirOf(f), 'telemetry.db');
    assert.ok(exists(active), 'the pinned telemetry.db is migrated into <target>/data');
    assert.deepEqual(readTelemetry(active), ['pinned-1', 'pinned-2'], 'the pinned copy is the active one');

    // The `<home>/data` twin's rows are READABLE from the archive path: byte for byte, still SQLite.
    const archived = path.join(archiveOf(f), 'data-clash', DATA_DIR_NAME, 'telemetry.db');
    assert.ok(exists(archived), `the twin is archived at ${archived}`);
    assert.deepEqual(readTelemetry(archived), ['data-1'], "the archived twin still opens and holds the data/ copy's rows");

    // No refusal line at all, and the pair is on the count lines.
    assert.deepEqual(result.files.pinnedDirAdopt.refusals, []);
    const summary = formatMigrate(result);
    assert.match(familyLine(summary, 'telemetry.db'), /carried=1 identical=0 prefix=0 divergent=1 archived=1/);
  });
}

// ── (5) sync-inbox: a divergent dual-writer pair keeps BOTH, and the list names the path ────────────

for (const { label, brand } of BRANDS) {
  test(`a divergent sync-inbox pair keeps both copies under the clash name (${label} brand)`, async (t) => {
    const f = fixture(t, { brand });
    // `--staging-dir` is a directory the run may stage in and never removes, so the list the operator
    // is pointed at is still there when the run is over.
    const staging = fs.mkdirSync(path.join(f.base, 'run-staging'), { recursive: true });
    const result = await runMigrate(applyOptions(f, { brand, extra: { stagingDir: staging } }));
    assert.equal(result.exitCode, 0, result.refusals.join('\n'));

    const pinned = path.join(dataDirOf(f), 'sync-inbox', 'join-1.json');
    const twin = path.join(dataDirOf(f), 'sync-inbox', 'join-1.json.from-data');
    assert.equal(read(pinned), '{"side":"pinned"}\n', 'the pinned copy keeps its own name');
    assert.equal(read(twin), '{"side":"data"}\n', 'the data/ copy is kept beside it, under a clash name recording its source');

    // The clashing relative path is on the 0600 divergent list in the run's private staging root,
    // exactly as for transcripts.
    const listPath = result.files.pinnedDirAdopt.listPath;
    assert.ok(listPath && exists(listPath), `the divergent list exists: ${listPath}`);
    assert.equal(fs.statSync(listPath).mode & 0o777, 0o600, 'the list is 0600');
    // Every divergent pair of this run is listed (the sync-inbox one and the two general ones),
    // sorted; counts only ride the summary.
    assert.deepEqual(read(listPath).split('\n').filter(Boolean), ['run-artifacts/r1.json', 'sync-inbox/join-1.json', 'telemetry.db']);
    assert.equal(result.files.pinnedDirAdopt.diverted, 3);

    const summary = formatMigrate(result);
    assert.match(familyLine(summary, 'sync-inbox'), /carried=2 identical=0 prefix=0 divergent=1 archived=0/);
    // Counts only: the list's own path is a staging path, never a file name from the home.
    assert.equal(summary.includes('join-1.json'), false, 'no file name is printed');
  });
}

// ── (3) the skip/liveness split ────────────────────────────────────────────────────────────────────

for (const { label, brand } of BRANDS) {
  test(`a skip-class family and an unclassified name are carried; a pid name is archived (${label} brand)`, async (t) => {
    const f = fixture(t, { brand });
    const result = await runMigrate(applyOptions(f, { brand }));
    assert.equal(result.exitCode, 0, result.refusals.join('\n'));

    // A `skip`-class family under the `data` manifest is CARRIED here (no data loss).
    assert.equal(read(path.join(dataDirOf(f), 'perf-incidents', 'incident-1.jsonl')), '{"ms":1}\n');
    // A name NOBODY classified is carried too.
    assert.equal(read(path.join(dataDirOf(f), 'invented-family', 'nobody-listed.bin')), 'invented bytes\n');
    // The brain's write-audit log: carried to the file the new build appends to, AND archived.
    assert.ok(exists(path.join(dataDirOf(f), 'brain-wal.jsonl')), 'brain-wal.jsonl is carried to <target>/data');
    assert.ok(exists(path.join(archiveOf(f), LIVE_DATA_DIR_NAME, 'brain-wal.jsonl')), 'and an archived copy is kept');

    // The pid/lock name is ARCHIVED, not carried: a stale pid must never become a live file in the new
    // data dir. It is not dropped either.
    const pidName = `${LEGACY.stateDirId}.pid`;
    const mappedPid = createMaps({ legacy: brand.legacy, current: brand.current }).mapName(pidName);
    assert.equal(exists(path.join(dataDirOf(f), mappedPid)), false, 'the pid file is NOT carried into <target>/data');
    assert.equal(read(path.join(archiveOf(f), LIVE_DATA_DIR_NAME, mappedPid)), '4242\n', 'the pid file is archived byte for byte');
    assert.deepEqual(result.files.pinnedDirAdopt.liveness, [`${LIVE_DATA_DIR_NAME}/${pidName}`]);

    const summary = formatMigrate(result);
    assert.match(familyLine(summary, 'perf-incidents'), /carried=1 /);
    assert.match(familyLine(summary, 'invented-family'), /carried=1 /);
    assert.match(familyLine(summary, pidName), /carried=0 identical=0 prefix=0 divergent=0 archived=1/);
  });
}

// ── (5) the guard: an unplanned file refuses with a COUNT only ──────────────────────────────────────

for (const { label, brand } of BRANDS) {
  test(`a file the plan does not account for refuses the run, with the count only (${label} brand)`, async (t) => {
    const f = fixture(t, { brand });
    // The TEST SEAM (never a broken plan): the run's own `adoptSeam.unaccount` drops one carried file
    // from the accounting, so the guard sees a file no decision covers.
    const dropped = path.join(f.pinnedDir, 'run-artifacts', 'r1.json');
    const result = await runMigrate(applyOptions(f, { brand, extra: { adoptSeam: { unaccount: [dropped] } } }));
    assert.equal(result.exitCode, 1, 'an unaccounted file refuses the run');
    const line = result.refusals.find((item) => item.includes('not accounted for'));
    assert.ok(line, `the guard refuses: ${JSON.stringify(result.refusals)}`);
    assert.match(line, /^refusing: 1 file\(s\) under the pinned data directory are not accounted for by the plan$/);
    // The count ONLY: no file name, no directory path.
    for (const text of ['r1.json', f.machineHome, f.sourceRoot, f.pinnedDir]) {
      assert.equal(line.includes(text), false, `the refusal names no path: ${line}`);
    }
    assert.match(formatMigrate(result), /^migrate: refused \(exit 1\)/m);
    assert.equal(exists(path.join(targetRoot(f), DATA_DIR_NAME)), false, 'a refusal writes nothing');
  });
}

// ── an unpinned (flat) home has no pinned dir to adopt: no behaviour change ─────────────────────────

for (const { label, brand } of BRANDS) {
  test(`an unpinned home adopts nothing and prints the line with zeros (${label} brand)`, async (t) => {
    const f = fixture(t, { pin: 'none', brand });
    const result = await runMigrate(applyOptions(f, { brand }));
    assert.equal(result.exitCode, 0, result.refusals.join('\n'));
    assert.match(summaryLine(formatMigrate(result)), /^ {2}live-data adopted: carried=0 identical=0 prefix=0 replaced=0 divergent=0$/);
    // `<home>/live-data` was not pinned, so the manifest's own class still decides: it is copied.
    assert.equal(read(path.join(targetRoot(f), LIVE_DATA_DIR_NAME, 'chat-attachments', 'a.txt')), 'pinned attachment\n');
  });
}

// ── CORRECTION, item 1: a claimed file never hides its siblings ─────────────────────────────

// A small home holding ONE family of two files: `run-artifacts/claimed.json` (an earlier mechanism
// plans it) and `run-artifacts/sibling.json` (nobody else does). The guard used to treat the whole
// name as "already planned" because of the single nested entry, so the sibling fell through to the
// parent `live-data` copy -- where the new build never reads -- and the guard counted it accounted.
function claimedSiblingHome(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-pinned-claimed-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.ok(base.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${base}`);
  const machineHome = path.join(base, 'example-home');
  const sourceRoot = path.join(machineHome, LEGACY.homeDirName);
  const pinnedDir = path.join(sourceRoot, LIVE_DATA_DIR_NAME);
  const toHome = path.join(base, 'example-target');
  fs.mkdirSync(path.join(pinnedDir, 'run-artifacts'), { recursive: true });
  fs.mkdirSync(toHome, { recursive: true });
  const claimed = path.join(pinnedDir, 'run-artifacts', 'claimed.json');
  const sibling = path.join(pinnedDir, 'run-artifacts', 'sibling.json');
  fs.writeFileSync(claimed, '{"claimed":1}\n');
  fs.writeFileSync(sibling, '{"sibling":1}\n');
  return { base, machineHome, sourceRoot, pinnedDir, toHome, claimed, sibling };
}

test('a claimed file does not hide its siblings: they are adopted like any unclaimed file', (t) => {
  const { planPinnedDirAdoption } = require('../lib/migrate/pinned-dir-adopt');
  const home = claimedSiblingHome(t);
  const maps = createMaps({ legacy: LEGACY, current: CURRENT, fromHome: home.machineHome, toHome: home.toHome });
  const dstRoot = path.join(home.toHome, CURRENT.homeDirName);
  // The plan so far: ONE nested manifest entry, naming exactly one file of the family.
  const entries = [{
    area: 'data',
    name: 'run-artifacts/claimed.json',
    src: home.claimed,
    dst: path.join(dstRoot, DATA_DIR_NAME, 'run-artifacts', 'claimed.json'),
    action: 'copy',
    nested: `${LIVE_DATA_DIR_NAME}/run-artifacts/claimed.json`,
  }];
  const plan = planPinnedDirAdoption({ pinnedDirs: [home.pinnedDir], srcRoot: home.sourceRoot, dstRoot, classes: FILE_CLASSES, maps, entries });

  assert.deepEqual(plan.refusals, [], 'nothing refuses');
  assert.equal(plan.unaccounted, 0, 'both files are accounted for');
  // The SIBLING is carried to `<target>/data/<family>/`, where the new build reads it.
  const carried = plan.entries.filter((entry) => entry.src === home.sibling);
  assert.equal(carried.length, 1, 'the sibling is adopted');
  assert.equal(carried[0].dst, path.join(dstRoot, DATA_DIR_NAME, 'run-artifacts', 'sibling.json'));
  // The CLAIMED file is not carried a second time by this step: its own entry (the nested manifest
  // entry above) is the one that writes it.
  assert.deepEqual(plan.entries.filter((entry) => entry.src === home.claimed), [], 'the claimed file is not carried twice');
  // Only part of the family was adopted, so no family-level pair is emitted -- a per-FILE pair is.
  assert.deepEqual(plan.paths, { families: [], files: ['run-artifacts/sibling.json'] });
});

test('the guard still refuses when a claimed name holds a file no decision covers', (t) => {
  const { planPinnedDirAdoption } = require('../lib/migrate/pinned-dir-adopt');
  const home = claimedSiblingHome(t);
  const maps = createMaps({ legacy: LEGACY, current: CURRENT, fromHome: home.machineHome, toHome: home.toHome });
  const dstRoot = path.join(home.toHome, CURRENT.homeDirName);
  const entries = [{
    area: 'data',
    name: 'run-artifacts/claimed.json',
    src: home.claimed,
    dst: path.join(dstRoot, DATA_DIR_NAME, 'run-artifacts', 'claimed.json'),
    action: 'copy',
  }];
  // The run's own TEST SEAM (`adoptSeam.unaccount`): the sibling is dropped from the accounting, which
  // is what a plan that forgot it looks like. The name has ONE claimed file and the guard must still
  // hold the OTHER one to account -- before the correction the whole name was excused by that one entry.
  const plan = planPinnedDirAdoption({
    pinnedDirs: [home.pinnedDir], srcRoot: home.sourceRoot, dstRoot, classes: FILE_CLASSES, maps, entries,
    seam: { unaccount: [home.sibling] },
  });
  assert.equal(plan.unaccounted, 1, 'exactly the uncovered sibling is unaccounted for');
  assert.deepEqual(plan.refusals, ['refusing: 1 file(s) under the pinned data directory are not accounted for by the plan']);
  // The count ONLY: no file name, no directory path.
  for (const text of ['sibling.json', 'claimed.json', home.machineHome, home.pinnedDir]) {
    assert.equal(plan.refusals[0].includes(text), false, `the refusal names no path: ${plan.refusals[0]}`);
  }
});

// ── CORRECTION, item 2: the path pair follows the adoption ──────────────────────────────────

test('a flat home keeps the pre-adoption rewrite for a stray live-data path', (t) => {
  const { planFiles } = require('../lib/migrate/files');
  const f = fixture(t, { pin: 'none' });
  const maps = createMaps({ legacy: LEGACY, current: CURRENT, fromHome: f.machineHome, toHome: f.toHome });
  const plan = planFiles({ fromHome: f.machineHome, toHome: f.toHome, classes: FILE_CLASSES, maps, dataDir: f.defaultDir, brainDir: null });
  maps.setPinnedPaths(plan.pinnedDirAdopt.paths);
  assert.deepEqual(plan.pinnedDirAdopt.paths, { families: [], files: [] }, 'a flat home adopts nothing');
  // The exact target string: the brand home pair alone, exactly as before.
  const source = path.join(f.pinnedDir, 'chat-attachments', 'a.txt');
  assert.equal(maps.mapPath(source), path.join(targetRoot(f), LIVE_DATA_DIR_NAME, 'chat-attachments', 'a.txt'));
  assert.equal(maps.mapPath(`~/${LEGACY.homeDirName}/${LIVE_DATA_DIR_NAME}/chat-attachments/a.txt`), `~/${CURRENT.homeDirName}/${LIVE_DATA_DIR_NAME}/chat-attachments/a.txt`);
});

test('a pinned home keeps the pre-adoption rewrite for the manifest-archived names and adopts the rest', (t) => {
  const { planFiles } = require('../lib/migrate/files');
  const f = fixture(t);
  // `live-data/backups` is the home manifest's own `archive` class (file-classes.json `nested`): it is
  // carried, but NOT into `<target>/data`, so its cells keep the brand home rewrite.
  fs.mkdirSync(path.join(f.pinnedDir, 'backups'), { recursive: true });
  fs.writeFileSync(path.join(f.pinnedDir, 'backups', 'b.db'), 'backup bytes\n');
  const maps = createMaps({ legacy: LEGACY, current: CURRENT, fromHome: f.machineHome, toHome: f.toHome });
  const plan = planFiles({ fromHome: f.machineHome, toHome: f.toHome, classes: FILE_CLASSES, maps, dataDir: f.defaultDir, brainDir: f.pinnedDir });
  assert.equal(plan.ok, true, JSON.stringify(plan.pinnedDirAdopt.refusals));
  maps.setPinnedPaths(plan.pinnedDirAdopt.paths);

  const target = targetRoot(f);
  const source = (rel) => path.join(f.pinnedDir, ...rel.split('/'));
  // (a) NOT adopted into data/: the manifest's archive class keeps the brand home rewrite, byte for byte.
  assert.equal(maps.mapPath(source('backups/b.db')), path.join(target, LIVE_DATA_DIR_NAME, 'backups', 'b.db'));
  assert.equal(plan.pinnedDirAdopt.paths.families.includes('backups'), false);
  assert.equal(plan.pinnedDirAdopt.paths.files.some((rel) => rel.startsWith('backups/')), false);
  // (b) ADOPTED into data/: the whole `run-artifacts` family is one family-level pair.
  assert.ok(plan.pinnedDirAdopt.paths.families.includes('run-artifacts'), JSON.stringify(plan.pinnedDirAdopt.paths));
  assert.equal(maps.mapPath(source('run-artifacts/r1.json')), path.join(target, DATA_DIR_NAME, 'run-artifacts', 'r1.json'));
  assert.equal(maps.mapPath(`~/${LEGACY.homeDirName}/${LIVE_DATA_DIR_NAME}/run-artifacts/r1.json`), `~/${CURRENT.homeDirName}/${DATA_DIR_NAME}/run-artifacts/r1.json`);
  // A nested file of the family moves with it, and a name that merely STARTS with the family does not.
  assert.equal(maps.mapPath(source('run-artifacts/deep/x.bin')), path.join(target, DATA_DIR_NAME, 'run-artifacts', 'deep', 'x.bin'));
  assert.equal(maps.mapPath(source('run-artifacts-other/x.bin')), path.join(target, LIVE_DATA_DIR_NAME, 'run-artifacts-other', 'x.bin'));
  // The liveness name is archived, never adopted: no pair for it either.
  assert.equal(plan.pinnedDirAdopt.paths.files.some((rel) => rel.endsWith('.pid')), false);
  // The sessions move still wins over the pinned pairs (applied first), as it did before.
  assert.equal(maps.mapPath(source('sessions/project/a.jsonl')), path.join(target, 'sessions', 'project', 'a.jsonl'));
});

test('an adopted pinned path is rewritten to <target>/data and satisfies the carried-path guard', async (t) => {
  const f = fixture(t);
  // A stored `path` cell naming the PINNED file (`core.db` `agent_sessions.jsonl_path` is a manifest
  // `path` column). The run must both rewrite it to the adopted location and satisfy the guard there.
  const corePath = path.join(f.defaultDir, 'core.db');
  const columns = Object.keys(JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8')).dbs['core.db'].tables.agent_sessions);
  const core = new DatabaseSync(corePath);
  try {
    core.exec(`CREATE TABLE "agent_sessions" (${columns.map((name) => `"${name}" TEXT`).join(', ')})`);
    const insert = core.prepare('INSERT INTO "agent_sessions" ("agent_session_id", "jsonl_path") VALUES (?, ?)');
    insert.run('synthetic-row-1', f.files.divergentPinned);
    insert.run('synthetic-row-2', f.files.chatAttachment);
  } finally {
    core.close();
  }
  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.verify.ok, true, JSON.stringify(result.refusals));
  assert.equal(result.filesVerify.ok, true, JSON.stringify(result.filesVerify));

  // The exact target strings the engine wrote into the migrated cells.
  const migrated = new DatabaseSync(path.join(dataDirOf(f), 'core.db'), { readOnly: true });
  let cells;
  try {
    cells = migrated.prepare('SELECT "jsonl_path" AS v FROM "agent_sessions" ORDER BY rowid').all().map((row) => row.v);
  } finally {
    migrated.close();
  }
  assert.deepEqual(cells, [
    path.join(dataDirOf(f), 'run-artifacts', 'r1.json'),
    path.join(dataDirOf(f), 'chat-attachments', 'a.txt'),
  ]);
  // ... and the guard agrees the files it names are really there: the adopted `chat-attachments/a.txt`
  // is CHECKED at the adopted location, and nothing is missing. (The `run-artifacts/r1.json` cell is
  // counted `archived`: its `<home>/data` twin was archived under `legacy-archive/data-clash/data/`,
  // and the guard judges the stored path there -- it never refuses, which is the point.)
  assert.equal(result.filesVerify.carriedPaths.missing, 0, JSON.stringify(result.filesVerify.carriedPaths));
  assert.ok(result.filesVerify.carriedPaths.checked >= 1, JSON.stringify(result.filesVerify.carriedPaths));
});

// ── the pinned path map is ONE matcher, not one RegExp per adopted file ────────────────────
//
// The pinned pairs used to be one `pathRe(<root>/<rel>)` PER adopted family/file, applied sequentially
// longest-source-first. A split-layout home's `paths.files` holds thousands of entries, so every
// path-class cell compiled AND ran thousands of DISTINCT RegExps; V8 tiers each to native code, and
// compiling one per path can exhaust V8's code space (`RegExpCompiler::Assemble`). The matcher now
// compiles O(1) RegExps however many entries the group holds. These tests pin
// the two properties that matter: the output is BYTE-IDENTICAL to the old sequential loop, and the
// RegExp count does not grow with the entry count.

// The OLD per-entry builder, kept verbatim here as the reference the new matcher must equal.
const refPathRe = (prefix) => new RegExp(`${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=/|$|[^A-Za-z0-9._-])`, 'g');
const refApplyPairs = (text, pairs) => { let t = text; for (const [re, to] of pairs) t = t.replace(re, () => to); return t; };
function refPinnedPairs({ fromHome, toHome, legacy, current, paths, mapName }) {
  const map = typeof mapName === 'function' ? mapName : (n) => n;
  const trim = (p) => String(p).replace(/\/+$/, '');
  const sourceRoot = `${trim(fromHome)}/${legacy.homeDirName}/${LIVE_DATA_DIR_NAME}`;
  const targetRoot = `${trim(toHome)}/${current.homeDirName}/${DATA_DIR_NAME}`;
  const pairsFor = (rel) => {
    const mapped = String(rel).split('/').map((seg) => map(seg)).join('/');
    return [
      [refPathRe(`${sourceRoot}/${rel}`), `${targetRoot}/${mapped}`],
      [refPathRe(`~/${legacy.homeDirName}/${LIVE_DATA_DIR_NAME}/${rel}`), `~/${current.homeDirName}/${DATA_DIR_NAME}/${mapped}`],
    ];
  };
  const pairs = [];
  for (const family of paths.families || []) pairs.push(...pairsFor(family));
  for (const file of paths.files || []) pairs.push(...pairsFor(file));
  return pairs.sort((a, b) => b[0].source.length - a[0].source.length);
}
const refSessionsPairs = (fromHome, toHome, legacy, current) => sessionsPathPairs({ fromHome, toHome, legacy, current });
const refBrandPairs = (fromHome, toHome, legacy, current) => {
  const trim = (p) => String(p).replace(/\/+$/, '');
  return [
    [refPathRe(`${trim(fromHome)}/${legacy.homeDirName}`), `${trim(toHome)}/${current.homeDirName}`],
    [refPathRe(`~/${legacy.homeDirName}`), `~/${current.homeDirName}`],
  ];
};

// Wrap the RegExp constructor for the duration of `fn` and count what the map builds.
// Restored in `finally`, so a failing assertion never leaves the global patched.
function countRegexes(fn) {
  const Native = global.RegExp;
  let count = 0;
  function Counting(...args) { count += 1; return new Native(...args); }
  Counting.prototype = Native.prototype;
  global.RegExp = Counting;
  try { return { value: fn(), count }; } finally { global.RegExp = Native; }
}

test('the pinned map is byte-identical to the OLD sequential per-entry pairs', () => {
  const pinnedPaths = {
    families: ['run-artifacts'],
    // A nested entry under a family, an entry that is a PREFIX of another (`x` vs `x-archive`), a `$` in
    // a path and a name that merely starts with a family name (`run-artifacts-other`).
    files: ['run-artifacts/deep/x.bin', 'x', 'x-archive/y', 'run-artifacts-other/z', 'money/a$b/c.txt'],
  };
  const HOMES = [
    { fromHome: path.join('/home', 'example'), toHome: path.join('/home', 'example-target') },
    { fromHome: path.join('/home', 'example'), toHome: path.join('/home', 'example') }, // fromHome == toHome
  ];
  const cases = [];
  for (const { fromHome } of HOMES) {
    const H = path.join(fromHome, LEGACY.homeDirName);
    const tilde = `~/${LEGACY.homeDirName}`;
    cases.push(
      path.join(H, LIVE_DATA_DIR_NAME, 'run-artifacts', 'r1.json'),
      path.join(H, LIVE_DATA_DIR_NAME, 'run-artifacts', 'deep', 'x.bin'),
      path.join(H, LIVE_DATA_DIR_NAME, 'run-artifacts-other', 'z'),
      path.join(H, LIVE_DATA_DIR_NAME, 'x'),
      path.join(H, LIVE_DATA_DIR_NAME, 'x', 'child'),
      path.join(H, LIVE_DATA_DIR_NAME, 'x-archive', 'y'),
      path.join(H, LIVE_DATA_DIR_NAME, 'xarch', 'y'),
      path.join(H, LIVE_DATA_DIR_NAME, 'money', 'a$b', 'c.txt'),
      path.join(H, LIVE_DATA_DIR_NAME, 'sessions', 'project', 'a.jsonl'),
      `${tilde}/${LIVE_DATA_DIR_NAME}/run-artifacts/deep/x.bin`,
      `pre${H}/${LIVE_DATA_DIR_NAME}/run-artifacts/z`,
      `${H}/${LIVE_DATA_DIR_NAME}/run-artifacts/a ${H}/${LIVE_DATA_DIR_NAME}/x-archive/b`,
      JSON.stringify({ a: path.join(H, LIVE_DATA_DIR_NAME, 'run-artifacts', 'r1.json'), b: [`${tilde}/${LIVE_DATA_DIR_NAME}/x`, path.join(H, LIVE_DATA_DIR_NAME, 'money', 'a$b', 'c.txt')] }),
    );
  }
  cases.push('no path here at all'); // nothing to rewrite -> copied verbatim

  for (const { label, brand } of BRANDS) {
    for (const { fromHome, toHome } of HOMES) {
      const m = createMaps({ legacy: brand.legacy, current: brand.current, fromHome, toHome });
      m.setPinnedPaths(pinnedPaths);
      const ref = (text) => refApplyPairs(
        refApplyPairs(text, refSessionsPairs(fromHome, toHome, brand.legacy, brand.current)),
        [...refPinnedPairs({ fromHome, toHome, legacy: brand.legacy, current: brand.current, paths: pinnedPaths, mapName: m.mapName }), ...refBrandPairs(fromHome, toHome, brand.legacy, brand.current)],
      );
      for (const text of cases) {
        assert.equal(m.mapPath(text), ref(text), `mapPath(${JSON.stringify(text)}) [${label}, fromHome==toHome:${fromHome === toHome}]`);
        assert.equal(m.mapBrandPath(text), ref(text), `mapBrandPath(${JSON.stringify(text)}) [${label}]`);
      }
    }
  }
  // The `$` in a path is copied literally, never read as a replacement pattern (`$$` stays `$$`).
  const m = createMaps({ legacy: LEGACY, current: CURRENT, fromHome: path.join('/home', 'example'), toHome: path.join('/home', 'example-target') });
  m.setPinnedPaths(pinnedPaths);
  assert.equal(m.mapPath(path.join('/home', 'example', LEGACY.homeDirName, LIVE_DATA_DIR_NAME, 'money', 'a$b', 'c.txt')),
    path.join('/home', 'example-target', CURRENT.homeDirName, DATA_DIR_NAME, 'money', 'a$b', 'c.txt'));
});

test('the pinned map builds O(1) regexes however many adopted files there are, and maps 50k cells fast', () => {
  const N = 5000;
  const fromHome = path.join('/home', 'example');
  const toHome = path.join('/home', 'example-target');
  const allFiles = Array.from({ length: N }, (_, i) => `run-artifacts/deep/n${i}/x.bin`);
  const build = (count) => countRegexes(() => {
    const m = createMaps({ legacy: LEGACY, current: CURRENT, fromHome, toHome });
    m.setPinnedPaths({ families: ['run-artifacts'], files: allFiles.slice(0, count) });
    return m;
  });
  const small = build(25);
  const large = build(N);
  // The count is the map's fixed RegExps only: it does not move with the entry count.
  assert.equal(large.count, small.count, `regex count grew with entries: ${small.count} -> ${large.count}`);
  assert.ok(large.count < 200, `the map still compiles ${large.count} RegExps`);
  // One entry really did land at the adopted destination (the map is not a no-op).
  const one = path.join(fromHome, LEGACY.homeDirName, LIVE_DATA_DIR_NAME, 'run-artifacts', 'deep', `n${N - 1}`, 'x.bin');
  assert.equal(large.value.mapPath(one), path.join(toHome, CURRENT.homeDirName, DATA_DIR_NAME, 'run-artifacts', 'deep', `n${N - 1}`, 'x.bin'));

  const cells = [];
  for (let i = 0; i < 50000; i += 1) cells.push(path.join(fromHome, LEGACY.homeDirName, LIVE_DATA_DIR_NAME, 'run-artifacts', 'deep', `n${i % N}`, 'x.bin'));
  const started = process.hrtime.bigint();
  let sink = 0;
  for (const cell of cells) sink += large.value.mapPath(cell).length;
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(sink > 0);
  assert.ok(ms < 20000, `mapping ${cells.length} cells took ${ms.toFixed(0)} ms`);
});

// ── the plan-level unit: the counts, the liveness set and the pair classification ────────────────────

test('the plan reports the per-family counts, the totals and the liveness names', (t) => {
  const { planFiles } = require('../lib/migrate/files');
  const { planPinnedDirAdoption, isLivenessName } = require('../lib/migrate/pinned-dir-adopt');
  const f = fixture(t);
  const maps = createMaps({ legacy: LEGACY, current: CURRENT, fromHome: f.machineHome, toHome: f.toHome });
  const plan = planFiles({ fromHome: f.machineHome, toHome: f.toHome, classes: FILE_CLASSES, maps, dataDir: f.defaultDir, brainDir: f.pinnedDir });
  assert.equal(plan.ok, true, JSON.stringify(plan.pinnedDirAdopt.refusals));
  const adopt = plan.pinnedDirAdopt;
  assert.equal(adopt.families['chat-attachments'].carried, 1);
  assert.equal(adopt.families['session-images'].identical, 1);
  assert.equal(adopt.families['worker-reports'].prefix, 1);
  assert.equal(adopt.families['run-artifacts'].divergent, 1);
  assert.equal(adopt.families['run-artifacts'].replaced, 1);
  // Three divergent pairs here: the general `run-artifacts` twin (archived, `replaced`), the
  // dual-writer `sync-inbox` twin (kept beside it) and `telemetry.db`, which this plan (whose pin names
  // the DEFAULT data dir, so `pinnedDataDirPlan` does not run) resolves through the same walk.
  assert.equal(adopt.totals.divergent, 3);
  assert.equal(adopt.totals.replaced, adopt.families['run-artifacts'].replaced + adopt.families['telemetry.db'].replaced);
  assert.equal(adopt.families['sync-inbox'].replaced, 0, 'a sync-inbox twin is kept, not replaced');
  assert.equal(adopt.liveness.length, 1);

  // The liveness predicate is read from the manifest's own reason table, not a hand list: the four
  // named data entries and the four `data` patterns whose reason is process liveness.
  for (const name of ['.memda-live-data', `${LEGACY.stateDirId}.pid`, 'session-hosts', 'worker-watch', 'anything.pid', 'a.sock', 'x.lock', 'db.write-lock']) {
    assert.equal(isLivenessName(name, FILE_CLASSES, maps), true, `${name} takes the liveness exception`);
  }
  for (const name of ['run-artifacts', 'perf-incidents', 'brain-wal.jsonl', 'recovery.log', 'clean-shutdown.marker', 'invented-family']) {
    assert.equal(isLivenessName(name, FILE_CLASSES, maps), false, `${name} does NOT take the liveness exception`);
  }
  // The walk is derived from the directory: the counts add up to the regular files of the pinned dir.
  const regular = (dir, out = []) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const child = path.join(dir, entry.name);
    return entry.isDirectory() ? regular(child, out) : [child];
  });
  const total = regular(f.pinnedDir).length;
  const counted = ['carried', 'archived'].reduce((sum, field) => sum + adopt.totals[field], 0);
  assert.ok(counted >= total, `${counted} file decisions for ${total} regular files`);
  void planPinnedDirAdoption;
});

// ── (6) a file that ARRIVES while the plan runs is not a broken plan ───────────────────────
//
// A real home ran the seed pass with the service up, so files existed in the pinned
// dir that the walk had not seen. The guard now separates the two by BIRTH time: a file born at or after
// the walk started arrived DURING the plan (`arrivedDuringPlan`) and rides the next incremental pass;
// anything older is a real hole and still refuses. Both kinds are listed for the operator, tagged, in
// the run's staging root (0600), counts only in the summary.

for (const { label, brand } of BRANDS) {
  test(`a file that appears in the pinned dir while the plan runs is not refused, and is listed (${label} brand)`, async (t) => {
    const f = fixture(t, { brand });
    const staging = fs.mkdirSync(path.join(f.base, 'run-staging'), { recursive: true });
    // The TEST SEAM (`adoptSeam.between`): a real file, with a real birth time, created between the
    // adoption walk and the guard -- exactly the live-source case, with no sleep.
    const result = await runMigrate(applyOptions(f, {
      brand,
      extra: {
        stagingDir: staging,
        adoptSeam: { between: (dirs) => { fs.writeFileSync(path.join(dirs[0], 'run-artifacts', 'live-1.json'), '{"live":1}\n'); } },
      },
    }));
    assert.notEqual(result.exitCode, 3, `an internal error: ${result.error && result.error.message}`);
    assert.equal(result.exitCode, 0, `a live arrival is not a broken plan: ${result.refusals.join('\n')}`);
    // The list names the arrival, tagged, and is owner-only; the run summary never prints a path.
    const listPath = path.join(staging, 'pinned-dir-unaccounted.txt');
    assert.ok(exists(listPath), `the operator's list is written: ${listPath}`);
    assert.equal(read(listPath), `arrivedDuringPlan ${LIVE_DATA_DIR_NAME}/run-artifacts/live-1.json\n`);
    assert.equal(fs.statSync(listPath).mode & 0o777, 0o600, 'the list is 0600');
    assert.equal(formatMigrate(result).includes('live-1.json'), false, 'no file name in the summary');

    // The seam file is NOT carried by this run (it was not in the plan): the next pass picks it up.
    assert.equal(exists(path.join(dataDirOf(f), 'run-artifacts', 'live-1.json')), false, 'the arrival is not carried by this plan');
    assert.equal(read(path.join(f.pinnedDir, 'run-artifacts', 'live-1.json')), '{"live":1}\n', 'the source file is untouched');

    // the run's own result carries the guard counts and the list path, so `--json` agrees with
    // the operator's summary (the sync run's receipt reads exactly these fields off the same object).
    assert.equal(result.files.pinnedDirAdopt.arrivedDuringPlan, 1, JSON.stringify(result.files.pinnedDirAdopt));
    assert.equal(result.files.pinnedDirAdopt.unaccounted, 0);
    assert.equal(result.files.pinnedDirAdopt.sidecarsDuringPlan, 0);
    assert.equal(result.files.pinnedDirAdopt.unaccountedListPath, listPath);
  });
}

test('the adoption plan returns the arrival count and the unaccounted list path, and holds the OLD file to account', async (t) => {
  const { planPinnedDirAdoption } = require('../lib/migrate/pinned-dir-adopt');
  const f = fixture(t);
  const maps = createMaps({ legacy: LEGACY, current: CURRENT, fromHome: f.machineHome, toHome: f.toHome });
  const staging = fs.mkdirSync(path.join(f.base, 'stage'), { recursive: true });
  const plan = planPinnedDirAdoption({
    pinnedDirs: [f.pinnedDir],
    srcRoot: f.sourceRoot,
    dstRoot: targetRoot(f),
    classes: FILE_CLASSES,
    maps,
    stagingDir: staging,
    // Both kinds at once: a NEW file (the live source) and an OLD one the plan does not account for. The
    // start instant is pinned to the epoch so the arrival is proven by the file being unaccounted, never by
    // the filesystem's birth-time granularity (a second-truncated btime would flake this test).
    seam: {
      startMs: 1,
      between: (dirs) => fs.writeFileSync(path.join(dirs[0], 'run-artifacts', 'live-1.json'), '{"live":1}\n'),
      unaccount: [f.files.divergentPinned],
    },
  });
  // Only the OLD file refuses; the arrival is counted, not refused.
  assert.equal(plan.arrivedDuringPlan, 1, 'the arrival is counted');
  assert.equal(plan.unaccounted, 1, 'exactly the pre-existing uncovered file is unaccounted for');
  assert.deepEqual(plan.refusals, ['refusing: 1 file(s) under the pinned data directory are not accounted for by the plan']);
  // The list carries BOTH kinds, each tagged, in walk order (the names sort as `live-1.json`, `r1.json`).
  assert.equal(plan.unaccountedListPath, path.join(staging, 'pinned-dir-unaccounted.txt'));
  assert.equal(read(plan.unaccountedListPath), [
    `arrivedDuringPlan ${LIVE_DATA_DIR_NAME}/run-artifacts/live-1.json`,
    `unaccounted ${LIVE_DATA_DIR_NAME}/run-artifacts/r1.json`,
    '',
  ].join('\n'));
  assert.equal(fs.statSync(plan.unaccountedListPath).mode & 0o777, 0o600, 'the list is 0600');
});

test('arrivedAfter: a missing file is not an arrival, and an older file is not one either', async (t) => {
  const { arrivedAfter } = require('../lib/migrate/pinned-dir-adopt');
  const f = fixture(t);
  // The failure path of the added call: a file that vanished between the walk and the stat is NOT read
  // as an arrival (the safe side is the refusal).
  assert.equal(arrivedAfter(path.join(f.base, 'not-there'), 0), false, 'an unstattable path is not an arrival');
  // A file that already existed before the walk started is older than it, whatever the filesystem
  // reports for a birth time.
  const old = f.files.chatAttachment;
  assert.equal(arrivedAfter(old, Date.now() + 60_000), false, 'a file born before the walk is not an arrival');
  assert.equal(arrivedAfter(old, 0), true, 'the same file IS at or after a start of zero');
});

test('arrivedAfter: a birth time a coarse-clock tick behind the start is still an arrival', () => {
  const { arrivedAfter, FS_CLOCK_SLACK_MS } = require('../lib/migrate/pinned-dir-adopt');
  const startMs = 1_000_000;
  const statAt = (birthtimeMs) => ({ statSync: () => ({ birthtimeMs, ctimeMs: birthtimeMs }) });
  // The kernel stamped the file from its coarse clock, 4 ms behind the Date.now() that took the start.
  assert.equal(arrivedAfter('/x', startMs, statAt(startMs - 4)), true, 'a one-tick lag is an arrival, not a hole');
  assert.equal(arrivedAfter('/x', startMs, statAt(startMs - FS_CLOCK_SLACK_MS)), true, 'the slack bound is inclusive');
  assert.equal(arrivedAfter('/x', startMs, statAt(startMs - FS_CLOCK_SLACK_MS - 1)), false, 'older than the slack is a hole');
});

// ── (7) a live SQLite journal under the pinned dir is folded into its snapshot ─────────────
//
// The pinned dir holds LIVE SQLite journals (`usage-journals/u.sqlite` in WAL mode, with `-wal`/`-shm`
// beside it and a writer still open -- Memda was running during the seed pass). The adoption walks the
// directory file BY FILE, where copyDir's own directory walk has no sidecar skip: an adopted
// `x.sqlite-wal` / `x.sqlite-shm` used to be byte-copied BESIDE the snapshotted `x.sqlite`, and the
// next read of that target then "recovered" the mismatched pair, which made verify-files refuse the run
// ("data/usage-journals/u.sqlite-shm: sha256 does not match the manifest"). A copy-class SQLite
// file is never byte-copied, it is SNAPSHOTTED, and the sidecar is PART of that snapshot.

for (const { label, brand } of BRANDS) {
  test(`a live SQLite journal under the pinned dir is folded into its snapshot, never carried (${label} brand)`, async (t) => {
    const f = fixture(t, { brand });
    // A live WAL database with committed rows and its writer STILL OPEN, so a `-wal` and a `-shm` exist
    // beside it when the run plans and copies the tree.
    const src = path.join(f.pinnedDir, 'usage-journals', 'u.sqlite');
    fs.rmSync(src, { force: true });
    const writer = new DatabaseSync(src);
    t.after(() => writer.close());
    writer.exec('PRAGMA journal_mode=WAL');
    writer.exec('CREATE TABLE rows_seen (id INTEGER PRIMARY KEY, v TEXT)');
    writer.exec("INSERT INTO rows_seen (v) VALUES ('committed-1'), ('committed-2')");
    assert.ok(exists(`${src}-wal`) && exists(`${src}-shm`), 'the live writer left a -wal and a -shm beside the database');

    const result = await runMigrate(applyOptions(f, { brand }));
    assert.notEqual(result.exitCode, 3, `an internal error: ${result.error && result.error.message}`);
    assert.equal(result.exitCode, 0, result.refusals.join('\n'));
    assert.equal(result.verify.ok, true, JSON.stringify(result.refusals));

    // The database arrived as ONE consistent file: it opens, holds every committed row, and is integral.
    const landed = path.join(dataDirOf(f), 'usage-journals', 'u.sqlite');
    assert.ok(exists(landed), 'the pinned database is carried into <target>/data');
    const db = new DatabaseSync(landed, { readOnly: true });
    let rows;
    let integrity;
    try {
      rows = db.prepare('SELECT v FROM rows_seen ORDER BY id').all().map((row) => row.v);
      integrity = db.prepare('PRAGMA integrity_check').all().map((row) => row.integrity_check);
    } finally {
      db.close();
    }
    assert.deepEqual(rows, ['committed-1', 'committed-2'], 'every committed row reached the snapshot');
    assert.deepEqual(integrity, ['ok'], 'the snapshot is integral');
    // ... and NO sidecar sits beside it: the snapshot already folded the log in.
    assert.equal(exists(`${landed}-wal`), false, 'no -wal is carried beside the snapshotted database');
    assert.equal(exists(`${landed}-shm`), false, 'no -shm is carried beside the snapshotted database');

    // The sidecars the walk folded in are COUNTED (counts only, never a name): the family's counter and
    // the run's own totals carry them, and the summary prints no file name.
    const summary = formatMigrate(result);
    assert.equal(result.files.pinnedDirAdopt.families['usage-journals'].sidecars, 2, JSON.stringify(result.files.pinnedDirAdopt.families));
    assert.equal(result.files.pinnedDirAdopt.totals.sidecars, 2, JSON.stringify(result.files.pinnedDirAdopt.totals));
    assert.equal(summary.includes('u.sqlite-wal'), false, 'no sidecar name is printed');
  });
}

// ── (7) the guard's sidecar rule -- a live log is not a new arrival ────────────────────────
//
// The guard re-walks the pinned dir AFTER the plan. A `-wal`/`-shm` born beside a database the plan
// ALREADY accounted for is that database's live log, not a new arrival (it is tagged `sidecar` and
// counted, never refused). A database that appears WHOLE during the plan -- its `*.sqlite` plus its
// sidecars -- is an arrival in all three files, never half-carried.

test('a sidecar born during the plan beside an accounted database is a sidecar, and a whole new database is arrivals', (t) => {
  const { planPinnedDirAdoption } = require('../lib/migrate/pinned-dir-adopt');
  const f = fixture(t);
  const maps = createMaps({ legacy: LEGACY, current: CURRENT, fromHome: f.machineHome, toHome: f.toHome });
  const staging = fs.mkdirSync(path.join(f.base, 'stage'), { recursive: true });

  // (a) A database the plan DOES account for, with no sidecar at plan time.
  const accounted = path.join(f.pinnedDir, 'run-artifacts', 'accounted.sqlite');
  const accountedDb = new DatabaseSync(accounted);
  accountedDb.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
  accountedDb.close();
  assert.ok(fs.readFileSync(accounted).subarray(0, 16).toString('latin1') === 'SQLite format 3\u0000', 'the fixture really wrote a SQLite database');

  // (b) A database that appears WHOLE while the plan runs: its writer stays OPEN, so its sidecars exist.
  const arrived = path.join(f.pinnedDir, 'run-artifacts', 'new.sqlite');
  let arrivedWriter = null;
  t.after(() => { if (arrivedWriter) arrivedWriter.close(); });

  const plan = planPinnedDirAdoption({
    pinnedDirs: [f.pinnedDir],
    srcRoot: f.sourceRoot,
    dstRoot: targetRoot(f),
    classes: FILE_CLASSES,
    maps,
    stagingDir: staging,
    seam: {
      // Pin the start instant to the epoch: the seam's own files are the only unaccounted ones, so what is
      // classified here never depends on the filesystem's birth-time granularity.
      startMs: 1,
      between: (dirs) => {
        // (a) the live log of the accounted database appears after the walk.
        fs.writeFileSync(`${accounted}-wal`, 'wal bytes\n');
        fs.writeFileSync(`${accounted}-shm`, 'shm bytes\n');
        // (b) a whole new database (with a real -wal/-shm) appears after the walk.
        arrivedWriter = new DatabaseSync(arrived);
        arrivedWriter.exec('PRAGMA journal_mode=WAL');
        arrivedWriter.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
        arrivedWriter.exec('INSERT INTO t (id) VALUES (1)');
        void dirs;
      },
    },
  });

  // Nothing is refused: neither the live log of a decided database nor a whole new database is a hole.
  assert.deepEqual(plan.refusals, [], JSON.stringify(plan.refusals));
  assert.equal(plan.unaccounted, 0, 'no file is a hole');
  // (a) the two sidecars of the accounted database are counted as sidecars, not arrivals.
  assert.equal(plan.sidecarsDuringPlan, 2, 'the accounted database\'s two sidecars are sidecars');
  // (b) the whole new database counts as THREE arrivals: the base and both of its sidecars.
  assert.equal(plan.arrivedDuringPlan, 3, 'the whole new database and its two sidecars are arrivals');
  // The operator's list tags each kind, in walk order (names sorted within the directory).
  const list = read(plan.unaccountedListPath).split('\n').filter(Boolean);
  assert.deepEqual(list, [
    `sidecar ${LIVE_DATA_DIR_NAME}/run-artifacts/accounted.sqlite-shm`,
    `sidecar ${LIVE_DATA_DIR_NAME}/run-artifacts/accounted.sqlite-wal`,
    `arrivedDuringPlan ${LIVE_DATA_DIR_NAME}/run-artifacts/new.sqlite`,
    `arrivedDuringPlan ${LIVE_DATA_DIR_NAME}/run-artifacts/new.sqlite-shm`,
    `arrivedDuringPlan ${LIVE_DATA_DIR_NAME}/run-artifacts/new.sqlite-wal`,
  ], JSON.stringify(list));
  // Nothing that arrived WHOLE was half-carried: no entry names the new database or its sidecars, and
  // the accounted database's own entry is exactly one.
  const newEntries = plan.entries.filter((entry) => String(entry.src).includes('new.sqlite'));
  assert.deepEqual(newEntries, [], 'the whole new database is not carried by this plan');
  assert.equal(plan.entries.filter((entry) => path.resolve(entry.src) === path.resolve(accounted)).length, 1, 'the accounted database is carried once');
});

// ── (7) the carve-out -- an ARCHIVED base keeps its log ---------------------------------
//
// The sidecar rule above is for a base the walk SNAPSHOTS. A base the walk ARCHIVES is byte-copied (an
// archive is exact bytes, never a snapshot), so its log is not folded into anything: the sidecar must be
// carried into the archive, beside the base, exactly as the archive class's own directory copy does. The
// reachable shape is the shorter copy of a byte-prefix pair, whose `<home>/data` twin is longer.

test('a sidecar of an ARCHIVED base is carried into the archive with it, never folded', (t) => {
  const { planPinnedDirAdoption } = require('../lib/migrate/pinned-dir-adopt');
  const f = fixture(t);
  const maps = createMaps({ legacy: LEGACY, current: CURRENT, fromHome: f.machineHome, toHome: f.toHome });
  const staging = fs.mkdirSync(path.join(f.base, 'stage'), { recursive: true });

  // The pinned database, with a live writer so a `-wal` and a `-shm` sit beside it.
  const base = path.join(f.pinnedDir, 'run-artifacts', 'arc.sqlite');
  fs.rmSync(base, { force: true });
  const writer = new DatabaseSync(base);
  t.after(() => writer.close());
  writer.exec('PRAGMA journal_mode=WAL');
  writer.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
  writer.exec('INSERT INTO t (id) VALUES (1)');
  assert.ok(exists(`${base}-wal`) && exists(`${base}-shm`), 'the live writer left a -wal and a -shm beside the database');
  // Its `<home>/data` twin is the SAME bytes plus a newline and a tail, so the pinned copy is the SHORTER
  // of a LINE-PREFIX pair -- the walk archives it rather than carrying it.
  const twin = path.join(f.defaultDir, 'run-artifacts', 'arc.sqlite');
  fs.mkdirSync(path.dirname(twin), { recursive: true });
  fs.writeFileSync(twin, Buffer.concat([fs.readFileSync(base), Buffer.from('\n'), Buffer.alloc(4096, 7)]));

  const plan = planPinnedDirAdoption({
    pinnedDirs: [f.pinnedDir], srcRoot: f.sourceRoot, dstRoot: targetRoot(f),
    classes: FILE_CLASSES, maps, stagingDir: staging,
  });

  assert.deepEqual(plan.refusals, [], JSON.stringify(plan.refusals));
  assert.equal(plan.unaccounted, 0, 'the sidecars of the archived base are accounted for, not holes');
  const archived = plan.entries.filter((entry) => entry.action === 'archive' && String(entry.src).includes('arc.sqlite'));
  // The base and BOTH of its sidecars ride the archive, byte-for-byte, in ONE directory.
  assert.deepEqual(archived.map((entry) => path.basename(entry.src)).sort(), ['arc.sqlite', 'arc.sqlite-shm', 'arc.sqlite-wal']);
  assert.equal(new Set(archived.map((entry) => path.dirname(entry.dst))).size, 1, 'the sidecars sit beside the archived base');
  // Each archive entry names its own source (the exact bytes), and the walk counted the two sidecars.
  for (const suffix of ['', '-wal', '-shm']) {
    const entry = archived.find((candidate) => path.basename(candidate.src) === `arc.sqlite${suffix}`);
    assert.equal(path.resolve(entry.src), path.resolve(`${base}${suffix}`), `the archive names arc.sqlite${suffix}`);
  }
  assert.equal(plan.families.get('run-artifacts').sidecars, 2, JSON.stringify([...plan.families]));
});

test('sidecarBasePath / isSqliteSidecar: a non-sidecar name, and a sidecar whose base is missing or not a database', (t) => {
  const { sidecarBasePath, isSqliteSidecar, DATABASE_SIDECAR_SUFFIXES } = require('../lib/migrate/pinned-dir-adopt');
  const f = fixture(t);
  assert.deepEqual([...DATABASE_SIDECAR_SUFFIXES], ['-wal', '-shm', '-journal'], 'the one spelling of the suffix set');
  // The failure path: an ordinary name has no base, and a `-wal` with no file of that name beside it is
  // not a sidecar (its base is missing).
  assert.equal(sidecarBasePath(path.join(f.pinnedDir, 'run-artifacts', 'r1.json')), null);
  assert.equal(sidecarBasePath(`${path.join(f.pinnedDir, 'run-artifacts', 'r1.json')}-wal`), path.join(f.pinnedDir, 'run-artifacts', 'r1.json'));
  assert.equal(isSqliteSidecar(path.join(f.pinnedDir, 'run-artifacts', 'r1.json')), false, 'a non-sidecar name is not a sidecar');
  assert.equal(isSqliteSidecar(path.join(f.pinnedDir, 'run-artifacts', 'absent.sqlite-wal')), false, 'a sidecar whose base is missing is not a sidecar');
  // The other failure path: a `-wal` whose base exists but is NOT a SQLite database (the fixture's
  // `usage-1.sqlite` is plain text) is an ordinary file, so it is carried, never folded.
  const decoy = path.join(f.pinnedDir, 'usage-journals', 'usage-1.sqlite');
  assert.equal(isSqliteSidecar(`${decoy}-wal`), false, 'a sidecar beside a non-database is not a sidecar');
  // And the positive case: a real database with a sidecar beside it IS one.
  const real = path.join(f.pinnedDir, 'run-artifacts', 'real.sqlite');
  const db = new DatabaseSync(real);
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
  db.close();
  fs.writeFileSync(`${real}-journal`, 'j\n');
  assert.equal(sidecarBasePath(`${real}-journal`), real);
  assert.equal(isSqliteSidecar(`${real}-journal`), true, 'a real database with a -journal beside it is a sidecar');
});

// ── the claimed-file INDEX must equal the OLD per-file scan, on every shape ───────────────
//
// The walk asks "is this file already claimed by an earlier plan entry?" once per pinned file. The old
// answer scanned EVERY plan entry (cost = pinned files x plan entries); the new one indexes the resolved
// entry srcs ONCE and walks the file's own ancestors-or-self, stopping at its top-level name. The two
// must agree for every shape: a FILE entry, a DIRECTORY entry, an entry EQUAL to the name root, an entry
// OUTSIDE the pinned dir, an entry under a SIBLING name, a nested entry under a BRAND-RENAMED name, a
// nested RENAMED directory entry with a file entry inside it, an ANCESTOR directory that is itself a
// planned entry above another, a directory whose name starts with `..`, and a `<home>/data` twin entry
// the walk RE-POINTS mid-run (the index is kept live for that case). The plan's own test seam
// (`claimedFileScan`) forces the old scan, so comparing the FULL plans -- and the mutated input arrays --
// proves the index is not a behaviour change.

function indexEquivalenceHome(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-pinned-index-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.ok(base.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${base}`);
  const machineHome = path.join(base, 'example-home');
  const sourceRoot = path.join(machineHome, LEGACY.homeDirName);
  const pinnedDir = path.join(sourceRoot, LIVE_DATA_DIR_NAME);
  const defaultDir = path.join(sourceRoot, DATA_DIR_NAME);
  const toHome = path.join(base, 'example-target');
  fs.mkdirSync(toHome, { recursive: true });
  const write = (rel, body = `${rel}\n`) => {
    const file = path.join(pinnedDir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    return file;
  };
  // A directory named with LEGACY's own brand spelling: under the export brand pair `maps.mapName`
  // renames the segment (`Memda-store` -> `Memda-store`), so a renamed name is exercised too.
  const brandDir = 'Memda-store';
  const files = {
    fileEntryClaimed: write('file-entry/f1.txt'),
    fileEntryFree: write('file-entry/f2.txt'),
    dirEntryFree: write('dir-entry/d1.txt'),
    dirEntryClaimed: write('dir-entry/sub/d2.txt'),
    rootEntryClaimed1: write('root-entry/r1.txt'),
    rootEntryClaimed2: write('root-entry/r2.txt'),
    outsideFree: write('outside/o1.txt'),
    siblingFree: write('sibling/s1.txt'),
    twinRepointed: write('twin/t1.txt', 'same bytes\n'),
    adoptedFree: write('adopted/a1.txt'),
    brandNestedClaimed: write(`${brandDir}/pinned-brand.txt`),
    brandFree: write(`${brandDir}/free-brand.txt`),
    brandNestedFileClaimed: write(`${brandDir}/sub/nested.txt`),
    ancestorGrand: write('ancestor-entry/child/grand.txt'),
    dotsCacheClaimed: write('..cache/c1.txt'),
  };
  // The `<home>/data` twin the walk RE-POINTS at `carryPinned` (its plan entry keeps the destination the
  // twin already had). Identical bytes, so the relation is the simple one.
  const twin = path.join(defaultDir, 'twin', 't1.txt');
  fs.mkdirSync(path.dirname(twin), { recursive: true });
  fs.writeFileSync(twin, 'same bytes\n');
  // A fresh plan-so-far per run: the walk MUTATES the entry it re-points, so the two runs must not share
  // one array.
  const entriesFactory = () => [
    { area: 'data', name: 'file-entry/f1.txt', src: files.fileEntryClaimed, dst: '/unused/f1', action: 'copy' },
    { area: 'data', name: 'dir-entry/sub', src: path.join(pinnedDir, 'dir-entry', 'sub'), dst: '/unused/sub', action: 'copy' },
    { area: 'data', name: 'root-entry', src: path.join(pinnedDir, 'root-entry'), dst: '/unused/root', action: 'copy' },
    { area: 'data', name: 'outside/o1.txt', src: path.join(machineHome, 'elsewhere', 'y.txt'), dst: '/unused/o', action: 'copy' },
    { area: 'data', name: 'sibling-other/z.txt', src: path.join(pinnedDir, 'sibling-other', 'z.txt'), dst: '/unused/z', action: 'copy' },
    { area: 'data', name: 'twin/t1.txt', src: twin, dst: '/unused/twin', action: 'copy' },
    // A nested entry UNDER the brand-renamed name (a file entry) ...
    { area: 'data', name: `${brandDir}/pinned-brand.txt`, src: files.brandNestedClaimed, dst: '/unused/pb', action: 'copy' },
    // ... a nested RENAMED DIRECTORY entry, and a FILE entry inside that same directory ...
    { area: 'data', name: `${brandDir}/sub`, src: path.join(pinnedDir, brandDir, 'sub'), dst: '/unused/bs', action: 'copy' },
    { area: 'data', name: `${brandDir}/sub/nested.txt`, src: files.brandNestedFileClaimed, dst: '/unused/bn', action: 'copy' },
    // ... an ANCESTOR directory that is itself a planned entry ABOVE another planned entry ...
    { area: 'data', name: 'ancestor-entry', src: path.join(pinnedDir, 'ancestor-entry'), dst: '/unused/ae', action: 'copy' },
    { area: 'data', name: 'ancestor-entry/child', src: path.join(pinnedDir, 'ancestor-entry', 'child'), dst: '/unused/aec', action: 'copy' },
    // ... and a directory whose name STARTS WITH `..`.
    { area: 'data', name: '..cache', src: path.join(pinnedDir, '..cache'), dst: '/unused/dc', action: 'copy' },
  ];
  return { base, machineHome, sourceRoot, pinnedDir, defaultDir, toHome, files, twin, brandDir, entriesFactory };
}

test('the claimed-file index agrees with the old per-file scan on every entry shape', (t) => {
  const { planPinnedDirAdoption, createClaimIndex } = require('../lib/migrate/pinned-dir-adopt');
  const home = indexEquivalenceHome(t);

  // Normalize the plan to plain arrays in INSERTION ORDER, so `deepStrictEqual` checks order too: a
  // Set/Map whose iteration order drifted between the two runs must fail here.
  const ordered = (plan) => ({
    entries: plan.entries,
    excludes: [...plan.excludes],
    families: [...plan.families].map(([name, counters]) => [name, { ...counters }]),
    totals: plan.totals,
    livenessNames: plan.livenessNames,
    accounted: [...plan.accounted],
    unaccounted: plan.unaccounted,
    arrivedDuringPlan: plan.arrivedDuringPlan,
    sidecarsDuringPlan: plan.sidecarsDuringPlan,
    divertedPaths: plan.divertedPaths,
    listPath: plan.listPath,
    unaccountedListPath: plan.unaccountedListPath,
    refusals: plan.refusals,
    paths: plan.paths,
  });

  // Both brand pairs, because the rename (mapName) is what a brand-renamed name exercises.
  for (const { label, brand } of BRANDS) {
    const maps = createMaps({ legacy: brand.legacy, current: brand.current, fromHome: home.machineHome, toHome: home.toHome });
    const dstRoot = path.join(home.toHome, brand.current.homeDirName);
    const run = (entries, seam) => planPinnedDirAdoption({
      pinnedDirs: [home.pinnedDir], srcRoot: home.sourceRoot, dstRoot, classes: FILE_CLASSES, maps, entries, ...(seam ? { seam } : {}),
    });

    const entriesIndexed = home.entriesFactory();
    const entriesScanned = home.entriesFactory();
    const indexed = run(entriesIndexed, null);
    const scanned = run(entriesScanned, { claimedFileScan: true });

    // (a) The FULL output is identical INCLUDING ORDER ...
    assert.deepStrictEqual(ordered(indexed), ordered(scanned), `[${label}] the index and the old scan produce the same ordered plan`);
    // ... and so are the INPUT `entries` arrays the walk mutates (the twin re-point).
    assert.deepStrictEqual(entriesIndexed, entriesScanned, `[${label}] both runs mutate the plan entries the same way`);

    // The twin entry was RE-POINTED identically (the live-index case).
    const repointed = (list) => list.filter((entry) => entry.adoptedFrom === path.resolve(home.twin));
    assert.equal(repointed(entriesIndexed).length, 1, `[${label}] the twin entry was re-pointed once`);
    assert.equal(path.resolve(repointed(entriesIndexed)[0].src), path.resolve(home.files.twinRepointed), `[${label}] the twin entry now names the pinned file`);

    // The renamed name really rides the index: the free file under the brand-renamed directory is carried
    // to `<target>/data/<mapName(dir)>/...`.
    const brandFreeCarried = indexed.entries.find((entry) => path.resolve(entry.src) === path.resolve(home.files.brandFree));
    assert.ok(brandFreeCarried, `[${label}] the free file under the brand-renamed name is carried`);
    assert.equal(brandFreeCarried.dst, path.join(dstRoot, DATA_DIR_NAME, maps.mapName(home.brandDir), 'free-brand.txt'), `[${label}] the renamed segment is mapped`);

    // The predicate really discriminates -- this is not two no-op plans: the carried files are exactly the
    // unclaimed ones.
    const carried = new Set(indexed.entries.filter((entry) => entry.action === 'copy').map((entry) => path.resolve(entry.src)));
    const expectations = [
      [home.files.fileEntryClaimed, true], [home.files.fileEntryFree, false],
      [home.files.dirEntryFree, false], [home.files.dirEntryClaimed, true],
      [home.files.rootEntryClaimed1, true], [home.files.rootEntryClaimed2, true],
      [home.files.outsideFree, false], [home.files.siblingFree, false], [home.files.adoptedFree, false],
      [home.files.brandNestedClaimed, true], [home.files.brandFree, false], [home.files.brandNestedFileClaimed, true],
      [home.files.ancestorGrand, true], [home.files.dotsCacheClaimed, true],
    ];
    for (const [file, claimed] of expectations) {
      assert.equal(carried.has(path.resolve(file)), !claimed, `[${label}] ${path.relative(home.pinnedDir, file)} claimed=${claimed}`);
    }
    assert.deepEqual(indexed.refusals, [], `[${label}] nothing is refused`);
  }

  // (b) the `..`-led segment name: the exported index builder and its own scan seam answer IDENTICALLY
  // (the lead's re-check on the hit). A plain ancestor walk without that re-check would let a `..`-led
  // entry answer differently from the scan.
  const directEntries = home.entriesFactory();
  const indexedClaim = createClaimIndex(directEntries, { scan: false });
  const scannedClaim = createClaimIndex(directEntries, { scan: true });
  const dotsRoot = path.join(home.pinnedDir, '..cache');
  for (const file of [path.join(dotsRoot, 'c1.txt'), path.join(dotsRoot, 'deep', 'x.txt'), path.join(home.pinnedDir, 'adopted', 'a1.txt')]) {
    assert.equal(indexedClaim.claimedFile(file, dotsRoot), scannedClaim.claimedFile(file, dotsRoot), `..cache agrees on ${file}`);
  }
  assert.equal(indexedClaim.claimedFile(path.join(dotsRoot, 'c1.txt'), dotsRoot), true, 'the ..cache entry claims its file');

  // The FALLBACK path (a file NOT inside the name root) is unreachable through planPinnedDirAdoption, but
  // the exported builder can be driven straight at it: it runs the old scan, which enforces root
  // membership FIRST, so such a file is never claimed -- and the index seam answers identically.
  const foreign = path.join(home.pinnedDir, 'dir-entry');
  assert.equal(indexedClaim.claimedFile(home.files.fileEntryClaimed, foreign), false, 'a file outside the given root is never claimed by it');
  assert.equal(scannedClaim.claimedFile(home.files.fileEntryClaimed, foreign), false, 'the scan agrees on the same file');
  assert.equal(indexedClaim.claimedFile(home.files.adoptedFree, dotsRoot), false, 'the fallback claims nothing for an unclaimed file outside the root');
});

// ── SCALE -- the walk is linear, not pinned-files x plan-entries ───────────────────────────
//
// The old `claimedFile` re-scanned the whole plan for every pinned file: on a real split home with a
// `<home>/live-data` pin that was ~21 minutes of pure CPU per migrate pass. This builds the measured
// shape -- 6000 pinned files and a 6000-entry plan -- and demands the walk finish well inside the
// old quadratic's floor. The OLD code took ~50 s on this host for exactly this fixture (see the report);
// the indexed walk is sub-second, so a 5 s bound is generous but still far below the old behaviour.

test('a 6000-file split home with a 6000-entry plan plans in well under the old quadratic time', (t) => {
  const { planPinnedDirAdoption } = require('../lib/migrate/pinned-dir-adopt');
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-pinned-scale-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.ok(base.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${base}`);
  const machineHome = path.join(base, 'example-home');
  const sourceRoot = path.join(machineHome, LEGACY.homeDirName);
  const pinnedDir = path.join(sourceRoot, LIVE_DATA_DIR_NAME);
  const toHome = path.join(base, 'example-target');
  fs.mkdirSync(toHome, { recursive: true });

  const FAMILIES = 200;
  const PER_FAMILY = 30;
  const entries = [];
  for (let family = 0; family < FAMILIES; family += 1) {
    const dir = path.join(pinnedDir, `fam-${family}`);
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < PER_FAMILY; i += 1) {
      const file = path.join(dir, `file-${i}.dat`);
      fs.writeFileSync(file, `${family}-${i}\n`);
      // The plan-so-far names EVERY pinned file (the nested-manifest-entry shape), so the walk takes the
      // claimed path for all of them.
      entries.push({ area: 'data', name: `fam-${family}/file-${i}.dat`, src: file, dst: path.join(toHome, 'data', `fam-${family}`, `file-${i}.dat`), action: 'copy' });
    }
  }
  assert.equal(entries.length, FAMILIES * PER_FAMILY, 'a 6000-entry plan');

  const maps = createMaps({ legacy: LEGACY, current: CURRENT, fromHome: machineHome, toHome });
  const dstRoot = path.join(toHome, CURRENT.homeDirName);
  const started = process.hrtime.bigint();
  const plan = planPinnedDirAdoption({ pinnedDirs: [pinnedDir], srcRoot: sourceRoot, dstRoot, classes: FILE_CLASSES, maps, entries });
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  // The old code took ~50 s on this host for this fixture; the indexed walk is sub-second.
  assert.ok(ms < 5000, `planning ${entries.length} files x ${entries.length} entries took ${ms.toFixed(0)} ms`);
  assert.equal(plan.unaccounted, 0, 'every claimed file is accounted for');
});
