'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The source layout:
// the migrator must resolve the legacy install's source layout — the brain is wherever the
// legacy service's env says (`MEMDA_DATA_DIR=<home>/live-data`), not the
// assumption <home>/data.
//
// Every fixture is SYNTHETIC and built under fs.mkdtempSync(os.tmpdir()): no real data home
// (~/.memda, ~/.memda, ~/.local/state/ctm-memda, ~/.cache/ctm-memda*) is opened, listed, copied or
// written, and no env var is set at module top level. The brain is a tiny SQLite DB the test creates
// with known rows.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const {
  resolveSourceLayout, defaultServiceEnvPaths, parseUnit, parsePlist, parseDotenv,
} = require('../lib/migrate/layout-source');
const { planFiles, applyFiles } = require('../lib/migrate/files');
const { createMaps } = require('../lib/migrate/maps');
const { CURRENT, LEGACY } = require('../lib/brand');
// The retired spelling the brand maps onto the legacy brain-dir env name (read from brand.js, so the
// export keeps it the LEGACY install's name).
const RETIRED_BRAIN_ENV = Object.keys(LEGACY.retiredEnvNames).find((key) => LEGACY.retiredEnvNames[key] === LEGACY.brainDataDirEnv);

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const FILE_CLASSES = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'file-classes.json'), 'utf8'));

const BRAIN_FILE = LEGACY.brainDbFile;
const IDENTITY_FILE = LEGACY.brainIdentityFile;
// The manifest's own simple brain table (two `plain` columns, checked against column-classes.json),
// so a fixture brain is census-clean: no unclassified table, no column, no brand cell.
const FIXTURE_TABLE = 'brain_local_seq';
const FIXTURE_ROWS = [{ id: 'brain', next_seq: 7 }, { id: 'other', next_seq: 9 }];

const write = (file, content, mode = 0o644) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
};

const mkTmp = (t, prefix) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // SAFETY (assertion-level): a fixture root is always under os.tmpdir().
  assert.ok(dir.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${dir}`);
  return dir;
};

// A tiny, census-clean SQLite "brain": the manifest's own table shape, two rows, nothing else.
function writeBrain(file, rows = FIXTURE_ROWS) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE "${FIXTURE_TABLE}" (id TEXT, next_seq INTEGER)`);
  const insert = db.prepare(`INSERT INTO "${FIXTURE_TABLE}" (id, next_seq) VALUES (?, ?)`);
  for (const row of rows) insert.run(row.id, row.next_seq);
  db.close();
  return fs.statSync(file).size;
}

function countBrainRows(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(`SELECT COUNT(*) AS n FROM "${FIXTURE_TABLE}"`).get().n;
  } finally {
    db.close();
  }
}

// A synthetic legacy install:
//   <base>/alice/.memda            the legacy home (--from)
//   <base>/alice/.memda/data       the legacy data dir
//   <base>/alice/.memda/live-data  the brain dir the service env points at
//   <base>/bob                     the new HOME (--home)
// `brain` = 'live-data' | 'data' | 'both' | 'none' decides where a NON-EMPTY brain is written;
// an empty (0-byte) brain is always written at data/ unless `emptyDataBrain` is false.
function fixture(t, { brain = 'live-data', emptyDataBrain = true, identity = true, unit = true } = {}) {
  const base = mkTmp(t, 'migrate-layout-');
  const fromHome = path.join(base, 'alice');
  const toHome = path.join(base, 'bob');
  const sourceRoot = path.join(fromHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  const liveData = path.join(sourceRoot, 'live-data');
  fs.mkdirSync(toHome, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(liveData, { recursive: true });

  const liveBrain = path.join(liveData, BRAIN_FILE);
  const dataBrain = path.join(dataDir, BRAIN_FILE);
  let brainBytes = 0;
  if (brain === 'live-data' || brain === 'both') brainBytes = writeBrain(liveBrain);
  if (brain === 'data' || brain === 'both') brainBytes = writeBrain(dataBrain);
  if (emptyDataBrain && brain !== 'data' && brain !== 'both') fs.writeFileSync(dataBrain, '');
  if (identity) write(path.join(liveData, IDENTITY_FILE), `${JSON.stringify({ instanceId: `${LEGACY.identityPrefix}fixture`, createdAt: '2026-01-01T00:00:00Z' })}\n`);
  write(path.join(liveData, 'recordings', 'clip.bin'), 'recording-bytes');

  const unitPath = path.join(base, LEGACY.serviceUnit);
  const serviceEnv = path.join(base, 'repo.env');
  write(serviceEnv, `# the repo .env the legacy unit loads\n${LEGACY.brainDataDirEnv}=${liveData}\n`);
  if (unit) {
    write(unitPath, [
      '[Unit]',
      'Description=legacy ctm',
      '',
      '[Service]',
      `EnvironmentFile=-${serviceEnv}`,
      'Restart=on-failure',
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n'));
  }
  const maps = createMaps({ legacy: LEGACY, current: CURRENT, fromHome, toHome });
  return { base, fromHome, toHome, sourceRoot, dataDir, liveData, liveBrain, dataBrain, unitPath, serviceEnv, brainBytes, maps };
}

// The target of a migrated DB: the CURRENT name under <home>/<current home>/data.
function targetDb(toHome, name) {
  return path.join(toHome, CURRENT.homeDirName, 'data', createMaps().mapName(name));
}

test('the unit env sends the brain dir to live-data, and the live brain is migrated', (t) => {
  const f = fixture(t);
  const layout = resolveSourceLayout({ sourceRoot: f.sourceRoot, unitPath: f.unitPath, home: f.fromHome });
  assert.equal(layout.ok, true, layout.refusals.join('\n'));
  assert.equal(layout.dataDir, f.dataDir);
  assert.equal(layout.brainDir, f.liveData);
  assert.equal(layout.brainPath, f.liveBrain);
  assert.ok(['unit', 'unit-env-file'].includes(layout.source), `unexpected source ${layout.source}`);
  assert.deepEqual(layout.carried, [f.dataBrain], 'the 0-byte data-dir leftover is carried, not migrated');

  // Plan-only first: the brain is an explicit `db` entry wherever it lives.
  const plan = planFiles({
    fromHome: f.fromHome,
    toHome: f.toHome,
    classes: FILE_CLASSES,
    maps: f.maps,
    brain: { path: layout.brainPath, identityPath: layout.identityPath, carried: layout.carried },
  });
  const brainEntries = plan.entries.filter((entry) => entry.name === BRAIN_FILE);
  assert.equal(brainEntries.length, 2, 'the migrated brain and the carried leftover are two entries');
  const migratedEntry = brainEntries.find((entry) => entry.src === f.liveBrain);
  assert.equal(migratedEntry.action, 'db');
  const carriedEntry = brainEntries.find((entry) => entry.src === f.dataBrain);
  assert.equal(carriedEntry.action, 'archive', 'the 0-byte candidate is archived, not engine-migrated');
  assert.ok(carriedEntry.dst.includes(`${path.sep}legacy-archive${path.sep}`), `the carried candidate lands under legacy-archive/: ${carriedEntry.dst}`);
});

test('the run migrates the live-data brain, verify passes and the row count matches', async (t) => {
  const f = fixture(t);
  const result = await runMigrate({ from: f.sourceRoot, home: f.toHome, unitPath: f.unitPath, log: () => {} });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.source.brainPath, f.liveBrain);
  assert.equal(result.verify.ok, true);

  const dst = targetDb(f.toHome, BRAIN_FILE);
  assert.equal(fs.existsSync(dst), true, `the brain was not migrated to ${dst}`);
  assert.equal(countBrainRows(dst), FIXTURE_ROWS.length);
  // The real brain is never ALSO byte-copied unconverted beside the carried dir.
  const dstRoot = path.join(f.toHome, CURRENT.homeDirName);
  assert.equal(fs.existsSync(path.join(dstRoot, 'live-data', LEGACY.brainDbFile)), false);
  assert.equal(fs.existsSync(path.join(dstRoot, 'live-data', `${LEGACY.brainDbFile}-wal`)), false);
  // the rest of live-data is ADOPTED into `<target>/data/<rel>` (the pinned dir's own files
  // used to land under `<target>/live-data/`, where nothing in the new build looks), and the identity
  // file is transformed from the BRAIN dir, not read from the data dir.
  assert.equal(fs.existsSync(path.join(dstRoot, 'data', 'recordings', 'clip.bin')), true);
  assert.equal(fs.existsSync(path.join(dstRoot, 'data', createMaps().mapName(IDENTITY_FILE))), true, 'the identity file arrives under its CURRENT-brand name');
});

test('a 0-byte data-dir brain is not a brain — the live-data one is picked and reported carried', async (t) => {
  const f = fixture(t);
  assert.equal(fs.statSync(f.dataBrain).size, 0);
  const result = await runMigrate({ from: f.sourceRoot, home: f.toHome, unitPath: f.unitPath, log: () => {} });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.source.brainPath, f.liveBrain, 'the 0-byte candidate must not be chosen');
  assert.equal(result.brainCarried.length, 1);
  assert.equal(result.brainCarried[0].src, f.dataBrain);
  assert.equal(result.brainCarried[0].reason, 'carried, not migrated');
  // The migrated brain holds the fixture rows — the carried 0-byte file never overwrote it.
  assert.equal(countBrainRows(targetDb(f.toHome, BRAIN_FILE)), FIXTURE_ROWS.length);
  assert.equal(fs.existsSync(result.brainCarried[0].dst), true, 'the carried file is carried somewhere');
  assert.notEqual(result.brainCarried[0].dst, targetDb(f.toHome, BRAIN_FILE));
});

// ---------------------------------------------------------------------------------------------
// NO service env at all (finding the second site): `<home>/data/<brain>` is a 0-byte leftover and
// the REAL brain sits in `<home>/live-data/<brain>`, the dir the legacy service reads whenever its own
// env says so. `resolveLegacyLayout` only reads THIS machine's service definition when the source root
// is inside the run's HOME, and a home need not have a unit/plist/env file at all — so this shape
// reaches the resolver with no env, and live-data must be a candidate in its own right (it is not a
// path any env source has to declare for the migrator to look there).
// ---------------------------------------------------------------------------------------------

test('with no service env, the 0-byte data-dir leftover is not the brain — live-data is, resolvedFrom live-data', async (t) => {
  const f = fixture(t, { unit: false });
  const layout = resolveSourceLayout({ sourceRoot: f.sourceRoot, home: f.fromHome });
  assert.equal(layout.ok, true, layout.refusals.join('\n'));
  assert.equal(layout.brainPath, f.liveBrain, 'the real live-data brain, not the 0-byte data-dir leftover');
  assert.equal(layout.source, 'live-data');
  assert.equal(layout.brainDir, f.liveData, 'the brain dir follows the brain');
  assert.equal(layout.identityPath, path.join(f.liveData, IDENTITY_FILE), 'identity is read from the brain dir');
  assert.deepEqual(layout.carried, [f.dataBrain], 'the 0-byte leftover is carried, never migrated');

  // The plan: the live-data brain is an explicit `db` entry wherever it lives, and the leftover is
  // archived — never byte-copied into live-data/ unconverted (the defect this pins).
  const plan = planFiles({
    fromHome: f.fromHome,
    toHome: f.toHome,
    classes: FILE_CLASSES,
    maps: f.maps,
    brain: { path: layout.brainPath, identityPath: layout.identityPath, carried: layout.carried },
  });
  const migratedEntry = plan.entries.find((entry) => entry.src === f.liveBrain);
  assert.equal(migratedEntry.action, 'db');
  const carriedEntry = plan.entries.find((entry) => entry.src === f.dataBrain);
  assert.equal(carriedEntry.action, 'archive', 'the 0-byte candidate is archived, not engine-migrated');

  // The run itself: the live-data brain is migrated as a database (its rows arrive), the leftover is
  // carried, and live-data/ is never byte-copied over it.
  const result = await runMigrate({ from: f.sourceRoot, home: f.toHome, log: () => {} });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.source.brainPath, f.liveBrain);
  assert.equal(result.source.resolvedFrom, 'live-data');
  assert.deepEqual(result.source.carried, [f.dataBrain]);
  assert.equal(countBrainRows(targetDb(f.toHome, BRAIN_FILE)), FIXTURE_ROWS.length);
  const dstRoot = path.join(f.toHome, CURRENT.homeDirName);
  assert.equal(fs.existsSync(path.join(dstRoot, 'live-data', BRAIN_FILE)), false, 'the real brain is not ALSO byte-copied unconverted');
  assert.equal(fs.existsSync(path.join(dstRoot, 'live-data', `${BRAIN_FILE}-wal`)), false);
  assert.equal(fs.existsSync(path.join(dstRoot, 'data', 'recordings', 'clip.bin')), true, 'the rest of live-data is adopted into the data dir');
  assert.equal(fs.existsSync(path.join(dstRoot, 'data', createMaps().mapName(IDENTITY_FILE))), true, 'the identity file is transformed');
  assert.equal(result.brainCarried.length, 1);
  assert.equal(result.brainCarried[0].src, f.dataBrain);

  // An explicit --brain-source still never migrates a 0-byte file: a candidate that is not non-empty
  // is not a brain, whatever names it.
  const empty = resolveSourceLayout({ sourceRoot: f.sourceRoot, home: f.fromHome, brainSource: f.dataBrain });
  assert.equal(empty.ok, false);
  assert.match(empty.refusals.join('\n'), /is not a brain/);
});

test('a service env that names live-data resolves the same brain (env wins, same result)', async (t) => {
  const f = fixture(t, { unit: false });
  const layout = resolveSourceLayout({ sourceRoot: f.sourceRoot, envFiles: [f.serviceEnv], home: f.fromHome });
  assert.equal(layout.ok, true, layout.refusals.join('\n'));
  assert.equal(layout.brainDir, f.liveData);
  assert.equal(layout.brainPath, f.liveBrain, 'the same file the no-env resolution finds');
  assert.equal(layout.source, 'env-file', 'the env is what named the dir');
  assert.deepEqual(layout.carried, [f.dataBrain]);

  const result = await runMigrate({ from: f.sourceRoot, home: f.toHome, envFiles: [f.serviceEnv], log: () => {} });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.source.brainPath, f.liveBrain);
  assert.equal(result.source.resolvedFrom, 'env-file');
  assert.equal(countBrainRows(targetDb(f.toHome, BRAIN_FILE)), FIXTURE_ROWS.length);
  const dstRoot = path.join(f.toHome, CURRENT.homeDirName);
  assert.equal(fs.existsSync(path.join(dstRoot, 'live-data', BRAIN_FILE)), false);
});

test('only 0-byte brains refuse (exit 1), naming every candidate and its size', async (t) => {
  const f = fixture(t, { unit: false });
  write(f.liveBrain, ''); // the live-data candidate is a 0-byte leftover too
  const layout = resolveSourceLayout({ sourceRoot: f.sourceRoot, home: f.fromHome });
  assert.equal(layout.ok, false);
  assert.equal(layout.refusals.length, 1);
  assert.match(layout.refusals[0], /no non-empty brain/);
  assert.match(layout.refusals[0], /--brain-source/);
  assert.equal(layout.brainPath, null, 'nothing is chosen');
  assert.ok(layout.candidates.length >= 2, JSON.stringify(layout.candidates));
  for (const candidate of layout.candidates) {
    assert.ok(layout.refusals[0].includes(candidate.path), `names the candidate ${candidate.path}: ${layout.refusals[0]}`);
  }
  for (const file of [f.dataBrain, f.liveBrain]) {
    assert.ok(layout.refusals[0].includes(`${file} (0 bytes)`), `names ${file} with its size: ${layout.refusals[0]}`);
  }

  const result = await runMigrate({ from: f.sourceRoot, home: f.toHome, log: () => {} });
  assert.equal(result.exitCode, 1, 'a 0-byte-only home is refused, never migrated');
  assert.match(result.refusals.join('\n'), /no non-empty brain/);
  assert.equal(fs.existsSync(path.join(f.toHome, CURRENT.homeDirName)), false, 'a refusal writes nothing');

  // --brain-source cannot rescue it by naming a 0-byte candidate either: the same "not a brain".
  const named = resolveSourceLayout({ sourceRoot: f.sourceRoot, home: f.fromHome, brainSource: f.dataBrain });
  assert.equal(named.ok, false);
  assert.match(named.refusals.join('\n'), /--brain-source .* is not a brain/);
});

test('with no service env: two non-empty brains refuse, and --brain-source may pick the live-data one', async (t) => {
  const f = fixture(t, { brain: 'both', unit: false });
  const two = resolveSourceLayout({ sourceRoot: f.sourceRoot, home: f.fromHome });
  assert.equal(two.ok, false);
  assert.equal(two.refusals.length, 1);
  assert.match(two.refusals[0], /two non-empty brains/);
  assert.ok(two.refusals[0].includes(f.dataBrain), 'names the data-dir brain');
  assert.ok(two.refusals[0].includes(f.liveBrain), 'names the live-data brain');
  assert.equal(two.brainPath, null, 'the migrator still chooses neither');

  // The live-data path is a candidate, so --brain-source accepts it (it used to be refused).
  const chosen = resolveSourceLayout({ sourceRoot: f.sourceRoot, home: f.fromHome, brainSource: f.liveBrain });
  assert.equal(chosen.ok, true, chosen.refusals.join('\n'));
  assert.equal(chosen.brainPath, f.liveBrain);
  assert.equal(chosen.source, 'brain-source');
  assert.equal(chosen.brainDir, f.liveData);
  assert.deepEqual(chosen.carried, [f.dataBrain], 'the unchosen brain is carried, not converted');

  const applied = await runMigrate({ from: f.sourceRoot, home: f.toHome, brainSource: f.liveBrain, log: () => {} });
  assert.equal(applied.exitCode, 0, applied.refusals.join('\n'));
  assert.equal(applied.source.brainPath, f.liveBrain);
  assert.equal(countBrainRows(targetDb(f.toHome, BRAIN_FILE)), FIXTURE_ROWS.length, 'the chosen brain was migrated');
  const dstRoot = path.join(f.toHome, CURRENT.homeDirName);
  assert.equal(fs.existsSync(path.join(dstRoot, 'live-data', BRAIN_FILE)), false, 'the chosen brain is not ALSO byte-copied');
  assert.equal(fs.existsSync(path.join(dstRoot, 'legacy-archive', 'data', createMaps().mapName(BRAIN_FILE))), true, 'the unchosen one is archived');
});

test('a home with NO brain file anywhere keeps the default resolution (never a refusal)', async (t) => {
  const f = fixture(t, { brain: 'none', emptyDataBrain: false, identity: false, unit: false });
  const layout = resolveSourceLayout({ sourceRoot: f.sourceRoot, home: f.fromHome });
  assert.equal(layout.ok, true, layout.refusals.join('\n'));
  assert.equal(layout.brainPath, f.dataBrain, 'the path is still named, as before');
  assert.equal(layout.source, 'default');
  assert.deepEqual(layout.carried, []);
  assert.equal(layout.candidates.some((item) => item.exists), false, 'nothing is there at all');

  const result = await runMigrate({ from: f.sourceRoot, home: f.toHome, dryRun: true, log: () => {} });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.source.brainPath, f.dataBrain);
  assert.equal(result.source.resolvedFrom, 'default');
});

test('a brain dir with no identity file plans no identity transform, and the apply still succeeds', async (t) => {
  const f = fixture(t, { identity: false });
  const layout = resolveSourceLayout({ sourceRoot: f.sourceRoot, unitPath: f.unitPath, home: f.fromHome });
  assert.equal(layout.ok, true, layout.refusals.join('\n'));
  assert.equal(layout.identityPath, null, 'no identity file in the brain dir resolves to null, never a phantom path');
  const result = await runMigrate({ from: f.sourceRoot, home: f.toHome, unitPath: f.unitPath, log: () => {} });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(countBrainRows(targetDb(f.toHome, BRAIN_FILE)), FIXTURE_ROWS.length);
});

test('two non-empty brains refuse (exit 1) naming both, and --brain-source resolves it', async (t) => {
  const f = fixture(t, { brain: 'both' });
  const twoBrains = resolveSourceLayout({ sourceRoot: f.sourceRoot, unitPath: f.unitPath, home: f.fromHome });
  assert.equal(twoBrains.ok, false);
  assert.equal(twoBrains.refusals.length, 1);
  assert.match(twoBrains.refusals[0], /two non-empty brains/);
  assert.ok(twoBrains.refusals[0].includes(f.dataBrain), 'names the data-dir brain');
  assert.ok(twoBrains.refusals[0].includes(f.liveBrain), 'names the live-data brain');
  // It names each candidate's size and modified time, and which one the service env points at,
  // and still chooses neither (brainPath stays null).
  const [dataPart, livePart] = [f.dataBrain, f.liveBrain].map((p) => {
    const at = twoBrains.refusals[0].indexOf(`${p} (`);
    return twoBrains.refusals[0].slice(at, twoBrains.refusals[0].indexOf(')', at) + 1);
  });
  for (const [part, file] of [[dataPart, f.dataBrain], [livePart, f.liveBrain]]) {
    assert.ok(part.includes(`${fs.statSync(file).size} bytes`), `size for ${file}: ${part}`);
    assert.ok(part.includes(`modified ${new Date(fs.statSync(file).mtimeMs).toISOString()}`), `mtime for ${file}: ${part}`);
  }
  assert.match(livePart, new RegExp(`${LEGACY.brainDataDirEnv} in unit(-env-file)? \\S+ points here`), livePart);
  assert.ok(!dataPart.includes('points here'), dataPart);
  assert.match(twoBrains.refusals[0], /does not choose/);
  assert.equal(twoBrains.brainPath, null);

  const refused = await runMigrate({ from: f.sourceRoot, home: f.toHome, unitPath: f.unitPath, log: () => {} });
  assert.equal(refused.exitCode, 1);
  assert.match(refused.refusals.join('\n'), /two non-empty brains/);

  const chosen = resolveSourceLayout({ sourceRoot: f.sourceRoot, unitPath: f.unitPath, brainSource: f.dataBrain, home: f.fromHome });
  assert.equal(chosen.ok, true, chosen.refusals.join('\n'));
  assert.equal(chosen.brainPath, f.dataBrain);
  assert.equal(chosen.source, 'brain-source');
  assert.deepEqual(chosen.carried, [f.liveBrain], 'the unchosen brain is carried, not converted');

  const applied = await runMigrate({ from: f.sourceRoot, home: f.toHome, unitPath: f.unitPath, brainSource: f.dataBrain, log: () => {} });
  assert.equal(applied.exitCode, 0, applied.refusals.join('\n'));
  assert.equal(applied.source.brainPath, f.dataBrain);
  assert.equal(countBrainRows(targetDb(f.toHome, BRAIN_FILE)), FIXTURE_ROWS.length);

  // A --brain-source naming nothing that is a candidate is a refusal, never a silent fallback.
  const bad = resolveSourceLayout({ sourceRoot: f.sourceRoot, unitPath: f.unitPath, brainSource: path.join(f.base, 'nope.db'), home: f.fromHome });
  assert.equal(bad.ok, false);
  assert.match(bad.refusals.join('\n'), /not one of the brain candidates/);
});

test('a resolved data dir (or brain dir) outside --from refuses', (t) => {
  const f = fixture(t);
  const outside = path.join(f.base, 'elsewhere');
  fs.mkdirSync(outside, { recursive: true });
  const envFile = path.join(f.base, 'outside.env');
  write(envFile, `CTM_DATA_DIR=${outside}\n${LEGACY.brainDataDirEnv}=${outside}\n`);
  const layout = resolveSourceLayout({ sourceRoot: f.sourceRoot, envFiles: [envFile], home: f.fromHome });
  assert.equal(layout.ok, false);
  assert.equal(layout.refusals.length, 2);
  assert.match(layout.refusals.join('\n'), /outside --from/);
});

test('the run refuses (exit 1) on a service env that resolves outside --from', async (t) => {
  const f = fixture(t);
  const outside = path.join(f.base, 'elsewhere');
  fs.mkdirSync(outside, { recursive: true });
  write(f.serviceEnv, `${LEGACY.brainDataDirEnv}=${outside}\n`);
  const result = await runMigrate({ from: f.sourceRoot, home: f.toHome, unitPath: f.unitPath, log: () => {} });
  assert.equal(result.exitCode, 1);
  assert.match(result.refusals.join('\n'), /outside --from/);
  assert.equal(fs.existsSync(path.join(f.toHome, CURRENT.homeDirName)), false, 'a refusal writes nothing');
});

test('a home with NO override plans exactly as before (data dir, and no extra entries)', async (t) => {
  const f = fixture(t, { brain: 'data', emptyDataBrain: false, identity: false, unit: false });
  const layout = resolveSourceLayout({ sourceRoot: f.sourceRoot, home: f.fromHome });
  assert.equal(layout.ok, true, layout.refusals.join('\n'));
  assert.equal(layout.dataDir, f.dataDir, 'the default data dir');
  assert.equal(layout.brainDir, layout.dataDir, 'the default brain dir IS the data dir');
  assert.equal(layout.brainPath, f.dataBrain);
  assert.equal(layout.source, 'default');
  assert.deepEqual(layout.carried, []);
  // Only the files that exist: the resolver also looks for a CURRENT-brand brain name in the legacy
  // home (a half-renamed install), which in the export is a second, absent candidate.
  assert.deepEqual(layout.candidates.filter((c) => c.exists).map((c) => c.path), [f.dataBrain]);

  // Golden-free equality against the CURRENT planner: the call without `brain` and the
  // call (the resolved layout) produce the same plan, entry for entry.
  const before = planFiles({ fromHome: f.fromHome, toHome: f.toHome, classes: FILE_CLASSES, maps: f.maps });
  const after = planFiles({
    fromHome: f.fromHome,
    toHome: f.toHome,
    classes: FILE_CLASSES,
    maps: f.maps,
    brain: { path: layout.brainPath, identityPath: layout.identityPath, carried: layout.carried },
  });
  const project = (plan) => JSON.parse(JSON.stringify({
    srcRoot: plan.srcRoot, dstRoot: plan.dstRoot, entries: plan.entries, unclassified: plan.unclassified, ok: plan.ok,
  }));
  assert.deepEqual(project(after), project(before));
  const brainEntry = before.entries.find((entry) => entry.name === BRAIN_FILE);
  assert.equal(brainEntry.action, 'db', 'the brain is still routed to the engine by its normal class');
  assert.equal(brainEntry.src, f.dataBrain);
  assert.deepEqual(after.brainCarried, []);

  // And the run itself: the plan output names the default brain and carries nothing.
  const result = await runMigrate({ from: f.sourceRoot, home: f.toHome, dryRun: true, log: () => {} });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.source.brainPath, f.dataBrain);
  assert.deepEqual(result.brainCarried, []);
  assert.equal(result.verify, undefined, 'a dry run verifies nothing (it writes nothing)');
});

test('the identity file is read from the BRAIN dir, not the data dir', (t) => {
  const f = fixture(t, { brain: 'live-data', identity: false });
  // Only the brain dir carries the identity file; the data dir has none (the real installs' shape).
  write(path.join(f.liveData, IDENTITY_FILE), `${JSON.stringify({ instanceId: `${LEGACY.identityPrefix}fixture` })}\n`);
  const layout = resolveSourceLayout({ sourceRoot: f.sourceRoot, unitPath: f.unitPath, home: f.fromHome });
  assert.equal(layout.identityPath, path.join(f.liveData, IDENTITY_FILE));

  const plan = planFiles({
    fromHome: f.fromHome,
    toHome: f.toHome,
    classes: FILE_CLASSES,
    maps: f.maps,
    brain: { path: layout.brainPath, identityPath: layout.identityPath, carried: layout.carried },
  });
  const identityEntries = plan.entries.filter((entry) => entry.name === IDENTITY_FILE);
  assert.equal(identityEntries.length, 1, 'planned once, from the brain dir');
  assert.deepEqual(identityEntries[0].action, { transform: 'brain-identity-json' });
  assert.equal(identityEntries[0].src, path.join(f.liveData, IDENTITY_FILE));
  assert.equal(identityEntries[0].dst, path.join(f.toHome, CURRENT.homeDirName, 'data', f.maps.mapName(IDENTITY_FILE)));
});

test('files: the engine-migrated brain set is excluded from the live-data byte copy', (t) => {
  const f = fixture(t, { brain: 'live-data' });
  write(`${f.liveBrain}-wal`, 'wal-bytes');
  const layout = resolveSourceLayout({ sourceRoot: f.sourceRoot, unitPath: f.unitPath, home: f.fromHome });
  const plan = planFiles({
    fromHome: f.fromHome,
    toHome: f.toHome,
    classes: FILE_CLASSES,
    maps: f.maps,
    brain: { path: layout.brainPath, identityPath: layout.identityPath, carried: layout.carried },
  });
  assert.equal(plan.excludes.has(f.liveBrain), true);
  assert.equal(plan.excludes.has(`${f.liveBrain}-wal`), true);
  assert.equal(plan.excludes.has(`${f.liveBrain}-shm`), true);
  applyFiles(plan, { maps: f.maps });
  const dstRoot = path.join(f.toHome, CURRENT.homeDirName);
  assert.equal(fs.existsSync(path.join(dstRoot, 'live-data', BRAIN_FILE)), false);
  assert.equal(fs.existsSync(path.join(dstRoot, 'live-data', `${BRAIN_FILE}-wal`)), false);
  // No data pin is handed to this planFiles call, so the adoption has no pinned dir to read and
  // the rest of live-data keeps its manifest class (copy) -- the test above covers the adopted shape.
  assert.equal(fs.existsSync(path.join(dstRoot, 'live-data', 'recordings', 'clip.bin')), true);
});

test('--brain-source is only for migrate', () => {
  const { parseArgs, UsageError } = require('../lib/args');
  const parsed = parseArgs(['migrate', '--from', '/tmp/x', '--brain-source', '/tmp/x/data/memda-brain.db']);
  assert.equal(parsed.flags.brainSource, '/tmp/x/data/memda-brain.db');
  assert.throws(() => parseArgs(['install', '--brain-source', '/tmp/x']), UsageError);
});

test('the unit / plist / dotenv readers', () => {
  const unit = parseUnit([
    '[Service]',
    'Environment="MEMDA_DATA_DIR=~/x y" CTM_DATA_DIR=~/z',
    'EnvironmentFile=-%h/repo.env',
    '# Environment=IGNORED=1',
  ].join('\n'), '/srv/fixture-home');
  assert.deepEqual(unit.assignments, [
    { key: 'MEMDA_DATA_DIR', value: '~/x y' },
    { key: 'CTM_DATA_DIR', value: '~/z' },
  ]);
  assert.deepEqual(unit.envFiles, [{ path: '/srv/fixture-home/repo.env', optional: true }]);

  const plist = parsePlist([
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<dict>',
    '<key>Label</key><string>com.memda.server</string>',
    '<key>EnvironmentVariables</key>',
    '<dict><key>MEMDA_DATA_DIR</key><string>/srv/fixture-home/.memda/live-data</string></dict>',
    '</dict>',
  ].join('\n'));
  assert.deepEqual(plist, [{ key: 'MEMDA_DATA_DIR', value: '/srv/fixture-home/.memda/live-data' }]);

  assert.deepEqual(parseDotenv('export MEMDA_DATA_DIR="/a/b"\nCTM_DATA_DIR=/c # comment\nnot a line\n'), [
    { key: 'MEMDA_DATA_DIR', value: '/a/b' },
    { key: 'CTM_DATA_DIR', value: '/c' },
  ]);
});

test('production discovery reads THIS machine’s service definition only for a home inside HOME', async (t) => {
  const f = fixture(t);
  // The fixture HOME is f.base; the default unit/plist paths under it are the discovery's own rule.
  write(path.join(f.base, '.config', 'systemd', 'user', LEGACY.serviceUnit), `[Service]\nEnvironmentFile=${f.serviceEnv}\n`);
  write(path.join(f.base, 'Library', 'LaunchAgents', `${LEGACY.serviceLabel}.plist`),
    `<?xml version="1.0"?>\n<dict><key>EnvironmentVariables</key><dict><key>${LEGACY.brainDataDirEnv}</key><string>${f.liveData}</string></dict></dict>`);
  assert.deepEqual(defaultServiceEnvPaths({ home: f.base, platform: 'linux' }), {
    unitPath: path.join(f.base, '.config', 'systemd', 'user', LEGACY.serviceUnit),
    plistPath: null,
  });
  assert.deepEqual(defaultServiceEnvPaths({ home: f.base, platform: 'darwin' }), {
    unitPath: null,
    plistPath: path.join(f.base, 'Library', 'LaunchAgents', `${LEGACY.serviceLabel}.plist`),
  });
  assert.deepEqual(defaultServiceEnvPaths({ home: path.join(f.base, 'nohome'), platform: 'linux' }), { unitPath: null, plistPath: null });

  // `--from` inside the run's HOME: the unit is discovered and the brain dir comes from it. The
  // platform is pinned to linux, exactly as migrate-quiesce.test.js pins it, so "which service
  // definition does this machine have" is the same answer on every host (`unit-env-file` below);
  // darwin's own discovery shape is pinned by the defaultServiceEnvPaths calls just above.
  const insideRun = await runMigrate({ from: f.sourceRoot, home: f.toHome, homedir: f.base, platform: 'linux', dryRun: true, log: () => {} });
  assert.equal(insideRun.exitCode, 0, insideRun.refusals.join('\n'));
  assert.equal(insideRun.source.brainPath, f.liveBrain);
  assert.equal(insideRun.source.resolvedFrom, 'unit-env-file');
  assert.deepEqual(insideRun.source.envSources.map((source) => source.kind), ['unit', 'unit-env-file']);

  // A fixture home outside the run's HOME: nothing of this machine's service env is read at all.
  // (`envSources` is the assertion of record here — the discovery gate is what this test is about.)
  // The brain is still the live-data one: `<home>/live-data/<brain>` is a candidate in its own right
  // so the 0-byte `data/<brain>` leftover is not chosen even with NO env to say so.
  const outsideRun = await runMigrate({ from: f.sourceRoot, home: f.toHome, homedir: path.join(f.base, 'nohome'), platform: 'linux', dryRun: true, log: () => {} });
  assert.equal(outsideRun.exitCode, 0, outsideRun.refusals.join('\n'));
  assert.equal(outsideRun.source.brainPath, f.liveBrain);
  assert.equal(outsideRun.source.brainDir, f.liveData);
  assert.equal(outsideRun.source.resolvedFrom, 'live-data');
  assert.deepEqual(outsideRun.source.envSources, []);
});

test('a retired MEMDA_DATA_DIR env name resolves the brain dir through the brand map', (t) => {
  const f = fixture(t, { unit: false });
  const envFile = path.join(f.base, 'retired.env');
  write(envFile, `${RETIRED_BRAIN_ENV}=${f.liveData}\n`);
  const layout = resolveSourceLayout({ sourceRoot: f.sourceRoot, envFiles: [envFile], home: f.fromHome });
  assert.equal(layout.ok, true, layout.refusals.join('\n'));
  assert.equal(layout.brainDir, f.liveData);
  assert.equal(layout.brainPath, f.liveBrain);
});

// ---------------------------------------------------------------------------------------------
// The resolution ORDER, source by source: the legacy service definition
// (unit/plist), then the repo `.env` under --legacy-source, then `<sourceRoot>/data/.env`, then the
// default `<sourceRoot>/data`. First hit per key wins, and every file read is reported in envSources.
// ---------------------------------------------------------------------------------------------

test('order: a unit-less, plist-less home resolves the brain dir from <legacySource>/.env', (t) => {
  const f = fixture(t, { unit: false });
  write(path.join(f.base, '.env'), `# the legacy checkout's own env\n${LEGACY.brainDataDirEnv}=${f.liveData}\n`);
  const layout = resolveSourceLayout({ sourceRoot: f.sourceRoot, legacySource: f.base, home: f.fromHome });
  assert.equal(layout.ok, true, layout.refusals.join('\n'));
  assert.equal(layout.brainDir, f.liveData, 'the repo .env is second source');
  assert.equal(layout.brainPath, f.liveBrain);
  assert.equal(layout.source, 'repo-env');
  assert.deepEqual(layout.envSources.map((entry) => entry.kind), ['repo-env']);
  assert.deepEqual(layout.envSources[0].keys, [LEGACY.brainDataDirEnv]);
});

test('order: a unit value beats a <legacySource>/.env value for the same key', (t) => {
  const f = fixture(t);
  const repoData = path.join(f.sourceRoot, 'repo-data');
  fs.mkdirSync(repoData, { recursive: true });
  write(path.join(f.base, '.env'), `${LEGACY.brainDataDirEnv}=${repoData}\n`);
  const layout = resolveSourceLayout({ sourceRoot: f.sourceRoot, unitPath: f.unitPath, legacySource: f.base, home: f.fromHome });
  assert.equal(layout.ok, true, layout.refusals.join('\n'));
  assert.equal(layout.brainDir, f.liveData, 'the service definition is read first, so its value wins');
  assert.equal(layout.source, 'unit-env-file');
  // Read in order: the unit, the env file it names, then the repo .env — each reported once.
  assert.deepEqual(layout.envSources.map((entry) => entry.kind), ['unit', 'unit-env-file', 'repo-env']);
});

test('order: <sourceRoot>/data/.env is used when nothing earlier sets the key', (t) => {
  const f = fixture(t, { unit: false });
  write(path.join(f.dataDir, '.env'), `${LEGACY.brainDataDirEnv}=${f.liveData}\n`);
  const layout = resolveSourceLayout({ sourceRoot: f.sourceRoot, home: f.fromHome });
  assert.equal(layout.ok, true, layout.refusals.join('\n'));
  assert.equal(layout.brainDir, f.liveData, 'the legacy home data/.env is read');
  assert.equal(layout.brainPath, f.liveBrain);
  assert.equal(layout.source, 'data-env');
  assert.deepEqual(layout.envSources.map((entry) => entry.kind), ['data-env']);
});

// The layout resolution and the env adoption read ONE effective env
// (layout-source.js `readEffectiveEnv`), so the systemd rule reaches both — and the layout's own
// answer still names the source it came from.
test('a unit EnvironmentFile= beats the unit\'s own Environment=, for the layout and for the effective env', (t) => {
  const f = fixture(t);
  write(f.serviceEnv, `${LEGACY.brainDataDirEnv}=${f.liveData}\n`);
  write(f.unitPath, [
    '[Service]',
    `Environment=${LEGACY.brainDataDirEnv}=${f.dataDir}`,
    `EnvironmentFile=${f.serviceEnv}`,
    '',
  ].join('\n'));
  const layout = resolveSourceLayout({ sourceRoot: f.sourceRoot, unitPath: f.unitPath, home: f.fromHome });
  assert.equal(layout.ok, true, layout.refusals.join('\n'));
  assert.equal(layout.brainDir, f.liveData, 'systemd applies EnvironmentFile= after Environment=');
  assert.equal(layout.source, 'unit-env-file');
  const adopted = layout.env.find((entry) => entry.canonical === LEGACY.brainDataDirEnv);
  assert.equal(adopted.value, f.liveData);
  assert.equal(adopted.kind, 'unit-env-file');
  assert.equal(adopted.key, LEGACY.brainDataDirEnv);
});

test('order: a repo-env value beats a <sourceRoot>/data/.env value for the same key', (t) => {
  const f = fixture(t, { unit: false });
  // `<sourceRoot>/data/.env` would send the brain dir to the default data dir; the repo .env, read
  // first, sends it to live-data — the read order is what decides, not the file's own content.
  write(path.join(f.dataDir, '.env'), `${LEGACY.brainDataDirEnv}=${f.dataDir}\n`);
  write(path.join(f.base, '.env'), `${LEGACY.brainDataDirEnv}=${f.liveData}\n`);
  const layout = resolveSourceLayout({ sourceRoot: f.sourceRoot, legacySource: f.base, home: f.fromHome });
  assert.equal(layout.ok, true, layout.refusals.join('\n'));
  assert.equal(layout.brainDir, f.liveData);
  assert.equal(layout.source, 'repo-env');
  assert.deepEqual(layout.envSources.map((entry) => entry.kind), ['repo-env', 'data-env']);
});

test('an unchosen NESTED brain (and its -wal) is archived, never byte-copied into live-data/', async (t) => {
  const f = fixture(t, { brain: 'both' });
  write(`${f.liveBrain}-wal`, 'wal-bytes');
  const result = await runMigrate({ from: f.sourceRoot, home: f.toHome, unitPath: f.unitPath, brainSource: f.dataBrain, log: () => {} });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.source.brainPath, f.dataBrain);
  const dstRoot = path.join(f.toHome, CURRENT.homeDirName);
  const mapped = createMaps().mapName(BRAIN_FILE);
  assert.equal(fs.existsSync(path.join(dstRoot, 'live-data', BRAIN_FILE)), false, 'the unchosen brain is not in the live-data copy');
  assert.equal(fs.existsSync(path.join(dstRoot, 'live-data', `${BRAIN_FILE}-wal`)), false, 'nor its -wal');
  assert.equal(fs.existsSync(path.join(dstRoot, 'legacy-archive', 'live-data', mapped)), true, 'it is archived');
  assert.equal(fs.existsSync(path.join(dstRoot, 'legacy-archive', 'live-data', `${mapped}-wal`)), true, 'with its -wal');
  const { readManifest } = require('../lib/migrate/files-manifest');
  const manifest = readManifest(dstRoot);
  const archived = manifest.entries.filter((entry) => entry.action === 'archive' && entry.rel.startsWith('legacy-archive/live-data/'));
  assert.equal(archived.length, 2, JSON.stringify(archived.map((entry) => entry.rel)));
  assert.equal(countBrainRows(targetDb(f.toHome, BRAIN_FILE)), FIXTURE_ROWS.length, 'the chosen brain was migrated');
});

test('a target .env CREATED by env adoption is in the files manifest, and verify-files catches its truncation', async (t) => {
  const f = fixture(t);
  fs.appendFileSync(f.serviceEnv, 'MEMDA_MODEL=fixture-model\n');
  const result = await runMigrate({ from: f.sourceRoot, home: f.toHome, unitPath: f.unitPath, log: () => {} });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.ok(result.envAdopted.some((item) => /MODEL$/.test(item.key)), JSON.stringify(result.envAdopted));
  const dstRoot = path.join(f.toHome, CURRENT.homeDirName);
  const { readManifest, verifyFiles } = require('../lib/migrate/files-manifest');
  const manifest = readManifest(dstRoot);
  const envEntry = manifest.entries.find((entry) => entry.rel === 'data/.env');
  assert.ok(envEntry, 'the created .env is recorded');
  assert.equal(envEntry.modified, 'env-adoption');
  assert.equal(result.filesVerify && result.filesVerify.ok, true, JSON.stringify(result.filesVerify));
  fs.truncateSync(path.join(dstRoot, 'data', '.env'), 3);
  const after = verifyFiles({ targetRoot: dstRoot, manifest });
  assert.equal(after.ok, false);
  assert.ok(after.mismatches.some((line) => line.startsWith('data/.env:')), after.mismatches.join('\n'));
});
