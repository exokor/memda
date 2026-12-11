'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// A `path` cell under an ARCHIVED directory names the ARCHIVE DESTINATION.
//
// The disagreement this file pins (diagnosed, measured): the engine rewrites every `path`-classed cell
// with `maps.mapPath` (engine.js), which is aliases -> the sessions move -> the pinned-dir move -> the
// brand home pair. For a source path under an entry the FILE PLAN ARCHIVED (`data/agent-bundles`, an
// `archive` class in file-classes.json) the brand pair alone produced `<target>/data/agent-bundles/...`,
// while the plan had carried those bytes to `<target>/legacy-archive/data/agent-bundles/...`
// (files.js `archiveDst`). The carried-path guard already judged such a cell at the archive destination
// (carried-paths.js), so the run shipped a cell naming a path nothing is at -- a DEAD CELL, which is
// exactly what a migrated path must never be: a path cell must resolve to the file it names.
//
// The rule now: the path rewrite CONSULTS THE RUN'S FILE PLAN. One `{ rel, dstRel }` descriptor per
// `archive` entry (index.js `archivePathDescriptors`, off `files.archivePaths`) drives BOTH sides --
// the run's map (`maps.setArchivePaths`) and the verifier's own re-derivation
// (`verify-pairs.js`/`verify.js`, which share no map code). A cell under a directory the plan
// did NOT archive keeps the brand home rewrite byte for byte.
//
// Every name is DERIVED from brand.js (LEGACY/CURRENT) or invented; the fixture is SYNTHETIC, under
// `fs.mkdtempSync(os.tmpdir())` and asserted to be there before the first write. No real data home, no
// ~/.claude, no ~/.codex, no service, no port, no network.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate, formatMigrate } = require('../lib/migrate');
const { planFiles } = require('../lib/migrate/files');
const { createMaps } = require('../lib/migrate/maps');
const { checkCarriedPaths } = require('../lib/migrate/carried-paths');
const { makeVerifyPathMap } = require('../lib/migrate/verify-pairs');
const { sessionsPathPairs } = require('../lib/migrate/sessions-consolidate');
const { CURRENT, LEGACY } = require('../lib/brand');
const { stoppedCheckout } = require('./helpers');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const COLUMNS = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8'));
const FILE_CLASSES = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'file-classes.json'), 'utf8'));

const BRAND = { legacy: LEGACY, current: CURRENT };
const PREFIX = LEGACY.identityPrefix;
const SLUG = LEGACY.stateDirId;
const ARCHIVE_DIR_NAME = 'legacy-archive';
// The archived top-level name (file-classes.json classifies it `archive`) and an INVENTED bundle tree.
const ARCHIVED_NAME = 'agent-bundles';
const INVENTED_TREE = 'example-tree';
// The carried copy class this fixture uses for a cell that must NOT change (a `copy` entry: the file is
// at `<target>/data/scrollback/...` under the brand home pair alone).
const CARRIED_NAME = 'scrollback';

const UUID_A = '00000000-0000-4000-8000-00000000000a';
const UUID_B = '00000000-0000-4000-8000-00000000000b';

const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
};

function renamedColumns(m) {
  const dbs = {};
  for (const [file, entry] of Object.entries(COLUMNS.dbs)) {
    const tables = {};
    for (const [table, decl] of Object.entries(entry.tables)) {
      if (decl === 'derived') { tables[m.mapName(table)] = decl; continue; }
      const columns = {};
      for (const [column, cls] of Object.entries(decl)) columns[m.mapName(column)] = cls;
      tables[m.mapName(table)] = columns;
    }
    dbs[m.mapName(file)] = { tables };
  }
  return { ...COLUMNS, dbs };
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

const ddlFor = (dbKey, table, pk) => {
  const columns = Object.keys(COLUMNS.dbs[dbKey].tables[table]);
  assert.ok(columns.includes(pk), `${table}.${pk} is not a manifest column`);
  return `CREATE TABLE "${table}" (${columns.map((name) => (name === pk ? `"${name}" TEXT PRIMARY KEY` : `"${name}" TEXT`)).join(', ')})`;
};

// The synthetic legacy home: an ARCHIVED tree (`data/agent-bundles/trees/<invented>/ws/proj`, with a
// file in it and one directory level that exists on its own), a carried `copy` tree beside it, and a
// `core.db` whose `path` columns name both.
function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-archive-paths-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.ok(base.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${base}`);

  const machineHome = path.join(base, 'example-home');
  const sourceRoot = path.join(machineHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  const toHome = path.join(base, 'example-target');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(toHome, { recursive: true });

  // The archived tree: a directory whose NAME is an `archive` class entry in file-classes.json.
  const bundleDir = path.join(dataDir, ARCHIVED_NAME, 'trees', INVENTED_TREE, 'ws');
  const projectDir = path.join(bundleDir, 'proj');
  const bundleFile = write(path.join(projectDir, 'index.js'), 'export default 0;\n');
  // A carried copy-class tree: the file the run really moves to `<target>/data/...`.
  const carriedFile = write(path.join(dataDir, CARRIED_NAME, 's1.txt'), 'scroll\n');
  // An --apply refuses an assumed default, so the legacy home declares its telemetry settings.
  write(path.join(dataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');

  const core = new DatabaseSync(path.join(dataDir, 'core.db'));
  core.exec(ddlFor('core.db', 'agent_sessions', 'agent_session_id'));
  core.exec(ddlFor('core.db', 'ctm_sessions', 'id'));
  // One row per class this change can move: BOTH `path`-classed columns the manifest declares for
  // `core.db` are pinned here, so a change that missed one of them would show up as a failure.
  core.prepare('INSERT INTO "agent_sessions" ("agent_session_id", "project_path", "jsonl_path") VALUES (?, ?, ?)')
    .run(`${PREFIX}${UUID_A}`, projectDir, carriedFile);
  core.prepare('INSERT INTO "ctm_sessions" ("id", "provider", "project_path", "cwd") VALUES (?, ?, ?, ?)')
    .run(UUID_B, SLUG, projectDir, projectDir);
  core.close();

  return { base, machineHome, sourceRoot, dataDir, toHome, projectDir, bundleDir, bundleFile, carriedFile };
}

const targetRoot = (f) => path.join(f.toHome, CURRENT.homeDirName);
const mapsFor = (f) => createMaps({ legacy: LEGACY, current: CURRENT, fromHome: f.machineHome, toHome: f.toHome });

function supervisorStoppedExec(file, args = []) {
  if (file === 'launchctl' && args[0] === 'print') return { status: 1, stdout: '', stderr: '' };
  if (file === 'systemctl' && args.includes('is-active')) return { status: 0, stdout: 'inactive\n', stderr: '' };
  return { status: 0, stdout: '', stderr: '' };
}

function applyOptions(f) {
  const m = mapsFor(f);
  return {
    from: f.sourceRoot,
    home: f.toHome,
    verb: 'apply',
    homedir: f.toHome,
    brand: BRAND,
    manifests: { columns: renamedColumns(m), files: renamedFiles(m) },
    integrations: {
      planIntegrations: () => ({ items: [], refusals: [] }),
      applyIntegrations: () => ({ applied: [], backedUp: [] }),
      finalizeIntegrations: () => ({ removed: [] }),
    },
    service: { startService: async () => ({ running: true, pid: 4242 }), stopService: async () => ({ stopped: true }) },
    exec: supervisorStoppedExec,
    log: () => {},
    ...stoppedCheckout(path.dirname(f.toHome)),
  };
}

const readColumn = (dbPath, table, column) => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(`SELECT "${column}" AS v FROM "${table}" ORDER BY rowid`).all().map((row) => row.v);
  } finally {
    db.close();
  }
};

test('the manifest classifies the archived name the fixture uses (the test says why it is an archive)', () => {
  assert.equal(FILE_CLASSES.data[ARCHIVED_NAME], 'archive', `${ARCHIVED_NAME} must be an archive-class entry`);
  assert.equal(FILE_CLASSES.data[CARRIED_NAME], 'copy', `${CARRIED_NAME} must stay a plain copy`);
});

test('a path cell under an archived directory names the archive destination, and the file is there', async (t) => {
  const f = fixture(t);
  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.verify.ok, true, JSON.stringify(result.refusals));

  // The descriptor the run installed is the plan's own archive move (never a literal restated here).
  const archiveEntry = result.files.archivePaths.find((item) => item.rel === `data/${ARCHIVED_NAME}`);
  assert.ok(archiveEntry, `the plan archived data/${ARCHIVED_NAME}: ${JSON.stringify(result.files.archivePaths)}`);
  assert.equal(archiveEntry.dstRel, path.posix.join(ARCHIVE_DIR_NAME, 'data', ARCHIVED_NAME));

  const archivedProject = path.join(targetRoot(f), ARCHIVE_DIR_NAME, 'data', ARCHIVED_NAME, 'trees', INVENTED_TREE, 'ws', 'proj');
  const core = path.join(targetRoot(f), 'data', 'core.db');
  // BOTH `path`-classed columns that named the archived tree moved to the archive destination.
  assert.deepEqual(readColumn(core, 'agent_sessions', 'project_path'), [archivedProject]);
  assert.deepEqual(readColumn(core, 'ctm_sessions', 'project_path'), [archivedProject]);
  assert.deepEqual(readColumn(core, 'ctm_sessions', 'cwd'), [archivedProject]);
  // ... and the directory really exists there (a `path` cell that names nothing is the defect).
  assert.equal(fs.statSync(archivedProject).isDirectory(), true, 'the archive destination exists after apply');
  assert.equal(fs.readFileSync(path.join(archivedProject, 'index.js'), 'utf8'), 'export default 0;\n');
  // The SOURCE-shaped rewrite the engine used before names nothing: that is the dead cell this
  // change removes. (It is not written anywhere either -- the archive class never writes there.)
  const sourceShaped = path.join(targetRoot(f), 'data', ARCHIVED_NAME, 'trees', INVENTED_TREE, 'ws', 'proj');
  assert.equal(fs.existsSync(sourceShaped), false, 'the pre-adoption rewrite names a path nothing is at');

  // Nothing file-shaped reaches the output (counts and column names only).
  const printed = formatMigrate(result);
  for (const name of ['index.js', 's1.txt', INVENTED_TREE]) assert.equal(printed.includes(name), false, `the summary leaked ${name}`);
});

test('the carried-path guard counts the archive-destination cell `archived`, never refusing', async (t) => {
  const f = fixture(t);
  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.filesVerify.ok, true, JSON.stringify(result.filesVerify));
  // Three cells now name the archive destination and are judged THERE (present -> `archived`); the
  // carried copy-class file is checked normally.
  assert.equal(result.filesVerify.carriedPaths.archived >= 3, true, JSON.stringify(result.filesVerify.carriedPaths));
  assert.equal(result.filesVerify.carriedPaths.missing, 0, JSON.stringify(result.filesVerify.carriedPaths));
  assert.equal(result.filesVerify.carriedPaths.checked >= 1, true, JSON.stringify(result.filesVerify.carriedPaths));

  // The guard run directly, on the SAME plan: an archive-destination value is not an orphan, and a value
  // whose archive file is NOT there still refuses (the rule did not become "anything under the archive
  // area is fine").
  const m = mapsFor(f);
  const filePlan = planFiles({ fromHome: f.machineHome, toHome: f.toHome, classes: renamedFiles(m), maps: m });
  const targetDataDir = path.join(targetRoot(f), 'data');
  const outcome = checkCarriedPaths({
    fromHome: f.machineHome,
    toHome: f.toHome,
    brand: BRAND,
    classes: renamedColumns(m),
    fileEntries: filePlan.entries,
    dbs: [{ file: 'core.db', target: 'core.db', dstPath: path.join(targetDataDir, 'core.db') }],
  });
  assert.equal(outcome.ok, true, JSON.stringify(outcome.refusals));
  assert.equal(outcome.counts.missing, 0, JSON.stringify(outcome.counts));
  assert.equal(outcome.counts.archived >= 3, true, JSON.stringify(outcome.counts));

  // The same cell, pointed at a path the archive does NOT hold: a refusal, not a pass.
  const broken = new DatabaseSync(path.join(targetDataDir, 'core.db'));
  const orphan = path.join(targetRoot(f), ARCHIVE_DIR_NAME, 'data', ARCHIVED_NAME, 'trees', INVENTED_TREE, 'ws', 'nothing-here');
  broken.prepare('UPDATE "agent_sessions" SET "project_path" = ?').run(orphan);
  broken.close();
  // The SOURCE held that file (it appeared after the copy): a cell whose source never held it is a
  // dangling path, counted `absent_in_source` instead (carried-paths.js), so it must exist here.
  const entry = filePlan.entries.find((e) => e.action === 'archive' && e.dst && orphan.startsWith(`${path.resolve(e.dst)}${path.sep}`));
  assert.ok(entry, 'the orphan lies under a planned archive entry');
  const orphanSource = path.join(path.resolve(entry.src), path.relative(path.resolve(entry.dst), orphan));
  fs.mkdirSync(path.dirname(orphanSource), { recursive: true });
  fs.writeFileSync(orphanSource, 'x\n');
  const after = checkCarriedPaths({
    fromHome: f.machineHome,
    toHome: f.toHome,
    brand: BRAND,
    classes: renamedColumns(m),
    fileEntries: filePlan.entries,
    dbs: [{ file: 'core.db', target: 'core.db', dstPath: path.join(targetDataDir, 'core.db') }],
  });
  assert.equal(after.ok, false, 'an archive cell whose file is gone must still refuse');
  assert.equal(after.counts.missing >= 1, true, JSON.stringify(after.counts));
});

test('a path cell NOT under an archive entry keeps today\'s rewrite, byte for byte', async (t) => {
  const f = fixture(t);
  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));

  const core = path.join(targetRoot(f), 'data', 'core.db');
  // `jsonl_path` names `<source home>/<legacy home dir>/data/scrollback/s1.txt`, a `copy` entry: the
  // brand home pair alone produced exactly this string before pass 6, and still does.
  assert.deepEqual(readColumn(core, 'agent_sessions', 'jsonl_path'), [path.join(targetRoot(f), 'data', CARRIED_NAME, 's1.txt')]);
  assert.equal(fs.readFileSync(path.join(targetRoot(f), 'data', CARRIED_NAME, 's1.txt'), 'utf8'), 'scroll\n');
});

test('the run map and the verifier re-derive the same archive pairs from the same descriptors', async (t) => {
  const f = fixture(t);
  const m = mapsFor(f);
  const archivePaths = [{ rel: path.posix.join('data', ARCHIVED_NAME), dstRel: path.posix.join(ARCHIVE_DIR_NAME, 'data', ARCHIVED_NAME) }];
  const source = path.join(f.sourceRoot, 'data', ARCHIVED_NAME, 'trees', INVENTED_TREE, 'ws', 'proj');
  const expected = path.join(targetRoot(f), ARCHIVE_DIR_NAME, 'data', ARCHIVED_NAME, 'trees', INVENTED_TREE, 'ws', 'proj');

  // (a) the run's own map, installed from the plan result (`maps.setArchivePaths`).
  m.setArchivePaths(archivePaths);
  assert.equal(m.mapPath(source), expected, 'the absolute spelling');
  assert.equal(m.mapPath(path.join('~', LEGACY.homeDirName, 'data', ARCHIVED_NAME, 'trees', INVENTED_TREE, 'ws', 'proj')),
    path.join('~', CURRENT.homeDirName, ARCHIVE_DIR_NAME, 'data', ARCHIVED_NAME, 'trees', INVENTED_TREE, 'ws', 'proj'),
    'the ~ spelling');
  assert.equal(m.mapBrandPath(source), expected, 'the brand map carries the same pairs');

  // (b) the verifier's own copy, built from the SAME data and sharing no code with maps.js.
  const verifyMap = makeVerifyPathMap({
    legacy: LEGACY, current: CURRENT, fromHome: f.machineHome, toHome: f.toHome, archivePaths, mapName: m.mapName,
  });
  assert.equal(verifyMap(source), expected, 'the verifier expects the archive destination the run wrote');

  // (c) A value that merely STARTS with the entry name is not the entry (the pair matches at a path
  // boundary), so it keeps the brand home rewrite -- on both sides, identically.
  const sibling = path.join(f.sourceRoot, 'data', `${ARCHIVED_NAME}-archive`, 'x.txt');
  const siblingExpected = path.join(targetRoot(f), 'data', `${ARCHIVED_NAME}-archive`, 'x.txt');
  assert.equal(m.mapPath(sibling), siblingExpected);
  assert.equal(verifyMap(sibling), siblingExpected);

  // (d) A caller that never installs archive paths keeps the pre-adoption behaviour: the brand pair alone.
  const bare = createMaps({ legacy: LEGACY, current: CURRENT, fromHome: f.machineHome, toHome: f.toHome });
  assert.equal(bare.mapPath(source), path.join(targetRoot(f), 'data', ARCHIVED_NAME, 'trees', INVENTED_TREE, 'ws', 'proj'));
});

test('a nested archive entry wins over the entry that holds it (longest source first)', () => {
  const fromHome = path.join('/home', 'example');
  const toHome = path.join('/home', 'example-target');
  const m = createMaps({ legacy: LEGACY, current: CURRENT, fromHome, toHome });
  const rel = path.posix.join('data', ARCHIVED_NAME);
  const nested = path.posix.join(rel, 'trees');
  m.setArchivePaths([
    { rel, dstRel: path.posix.join(ARCHIVE_DIR_NAME, rel) },
    { rel: nested, dstRel: path.posix.join(ARCHIVE_DIR_NAME, 'elsewhere', 'trees') },
  ]);
  const srcRoot = path.join(fromHome, LEGACY.homeDirName);
  // The nested entry is applied first (its source is longer), so its own destination wins...
  assert.equal(m.mapPath(path.join(srcRoot, 'data', ARCHIVED_NAME, 'trees', 't', 'x')),
    path.join(toHome, CURRENT.homeDirName, ARCHIVE_DIR_NAME, 'elsewhere', 'trees', 't', 'x'));
  // ... while a path outside it falls through to the entry that holds it.
  assert.equal(m.mapPath(path.join(srcRoot, 'data', ARCHIVED_NAME, 'blobs', 'b')),
    path.join(toHome, CURRENT.homeDirName, ARCHIVE_DIR_NAME, 'data', ARCHIVED_NAME, 'blobs', 'b'));
});

// ── the archive group and the verifier's copy are ONE matcher each ─────────────────────────
//
// The archive (and pinned) pairs used to be one `pathRe(<root>/<rel>)` PER descriptor, applied
// sequentially longest-source-first -- thousands of DISTINCT RegExps per path-class cell on a real
// split-layout home, each tiered to native code, which exhausted V8's regex code space (`RegExpCompiler
// ::Assemble`) and killed the plan with the heap only ~751 MB. Both sides (the run's map and the
// verifier's own re-derivation, which shares no code) now compile O(1) RegExps for a whole
// group. These tests pin (a) byte-identical output vs the old sequential loop and (b) the O(1) count.

// The OLD per-entry builders, kept verbatim here as the reference the new matchers must equal.
const refPathRe = (prefix) => new RegExp(`${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=/|$|[^A-Za-z0-9._-])`, 'g');
const refTrim = (p) => String(p).replace(/\/+$/, '');
const refApplyPairs = (text, pairs) => { let t = text; for (const [re, to] of pairs) t = t.replace(re, () => to); return t; };
function refPinnedPairs({ fromHome, toHome, legacy, current, paths, mapName }) {
  const map = typeof mapName === 'function' ? mapName : (n) => n;
  const sourceRoot = `${refTrim(fromHome)}/${legacy.homeDirName}/live-data`;
  const targetRoot = `${refTrim(toHome)}/${current.homeDirName}/data`;
  const pairsFor = (rel) => {
    const mapped = String(rel).split('/').map((seg) => map(seg)).join('/');
    return [
      [refPathRe(`${sourceRoot}/${rel}`), `${targetRoot}/${mapped}`],
      [refPathRe(`~/${legacy.homeDirName}/live-data/${rel}`), `~/${current.homeDirName}/data/${mapped}`],
    ];
  };
  const pairs = [];
  for (const family of paths.families || []) pairs.push(...pairsFor(family));
  for (const file of paths.files || []) pairs.push(...pairsFor(file));
  return pairs.sort((a, b) => b[0].source.length - a[0].source.length);
}
function refArchivePairs({ fromHome, toHome, legacy, current, paths }) {
  const pairs = [];
  for (const item of paths || []) {
    const rel = item && typeof item.rel === 'string' ? item.rel : '';
    const dstRel = item && typeof item.dstRel === 'string' ? item.dstRel : '';
    if (!rel || !dstRel) continue;
    pairs.push([refPathRe(`${refTrim(fromHome)}/${legacy.homeDirName}/${rel}`), `${refTrim(toHome)}/${current.homeDirName}/${dstRel}`]);
    pairs.push([refPathRe(`~/${legacy.homeDirName}/${rel}`), `~/${current.homeDirName}/${dstRel}`]);
  }
  return pairs.sort((a, b) => b[0].source.length - a[0].source.length);
}
const refBrandPairs = (fromHome, toHome, legacy, current) => [
  [refPathRe(`${refTrim(fromHome)}/${legacy.homeDirName}`), `${refTrim(toHome)}/${current.homeDirName}`],
  [refPathRe(`~/${legacy.homeDirName}`), `~/${current.homeDirName}`],
];

// Wrap the RegExp constructor for the duration of `fn` and count what the map/verifier builds. Restored
// in `finally`, so a failing assertion never leaves the global patched.
function countRegexes(fn) {
  const Native = global.RegExp;
  let count = 0;
  function Counting(...args) { count += 1; return new Native(...args); }
  Counting.prototype = Native.prototype;
  global.RegExp = Counting;
  try { return { value: fn(), count }; } finally { global.RegExp = Native; }
}

test('the archive map and the verifier\'s own copy equal the OLD sequential per-entry pairs', () => {
  const pinnedPaths = { families: ['run-artifacts'], files: ['run-artifacts/deep/x.bin', 'x', 'x-archive/y'] };
  const archivePaths = [
    // A nested entry (`data/agent-bundles/trees`) under the entry that holds it (`data/agent-bundles`),
    // an entry that is a PREFIX of another (`agent-bundles` vs `agent-bundles-archive`) and a `$` path.
    { rel: path.posix.join('data', ARCHIVED_NAME), dstRel: path.posix.join(ARCHIVE_DIR_NAME, 'data', ARCHIVED_NAME) },
    { rel: path.posix.join('data', ARCHIVED_NAME, 'trees'), dstRel: path.posix.join(ARCHIVE_DIR_NAME, 'elsewhere', 'trees') },
    { rel: path.posix.join('data', `${ARCHIVED_NAME}-archive`), dstRel: path.posix.join(ARCHIVE_DIR_NAME, 'data', `${ARCHIVED_NAME}-archive`) },
    { rel: path.posix.join('data', 'money$a'), dstRel: path.posix.join(ARCHIVE_DIR_NAME, 'data', 'money$a') },
  ];
  const HOMES = [
    { fromHome: path.join('/home', 'example'), toHome: path.join('/home', 'example-target') },
    { fromHome: path.join('/home', 'example'), toHome: path.join('/home', 'example') }, // fromHome == toHome
  ];
  const cases = [];
  for (const { fromHome } of HOMES) {
    const H = path.join(fromHome, LEGACY.homeDirName);
    const tilde = `~/${LEGACY.homeDirName}`;
    cases.push(
      path.join(H, 'data', ARCHIVED_NAME, 'trees', INVENTED_TREE, 'ws', 'proj'),
      path.join(H, 'data', ARCHIVED_NAME, 'blobs', 'b'),
      path.join(H, 'data', `${ARCHIVED_NAME}-archive`, 'x.txt'),
      path.join(H, 'data', 'money$a', 'f'),
      path.join(H, 'live-data', 'run-artifacts', 'deep', 'x.bin'),
      path.join(H, 'live-data', 'x-archive', 'y'),
      path.join(H, 'sessions', 'project', 'a.jsonl'),
      `${tilde}/data/${ARCHIVED_NAME}/trees/t/x`,
      `pre${H}/data/${ARCHIVED_NAME}/z`,
      `${H}/data/${ARCHIVED_NAME}/a ${H}/data/${ARCHIVED_NAME}/trees/b`,
      JSON.stringify({ a: path.join(H, 'data', ARCHIVED_NAME, 'trees', 't'), b: [`${tilde}/data/money$a/f`] }),
    );
  }
  cases.push('nothing to map here');

  for (const { fromHome, toHome } of HOMES) {
    const m = createMaps({ legacy: LEGACY, current: CURRENT, fromHome, toHome });
    m.setPinnedPaths(pinnedPaths);
    m.setArchivePaths(archivePaths);
    const ref = (text) => refApplyPairs(text, [
      ...sessionsPathPairs({ fromHome, toHome, legacy: LEGACY, current: CURRENT }),
      ...refPinnedPairs({ fromHome, toHome, legacy: LEGACY, current: CURRENT, paths: pinnedPaths, mapName: m.mapName }),
      ...refArchivePairs({ fromHome, toHome, legacy: LEGACY, current: CURRENT, paths: archivePaths }),
      ...refBrandPairs(fromHome, toHome, LEGACY, CURRENT),
    ]);
    // The verifier's own copy, built from the SAME data (it shares no code with maps.js).
    const verifyMap = makeVerifyPathMap({ legacy: LEGACY, current: CURRENT, fromHome, toHome, paths: pinnedPaths, archivePaths, mapName: m.mapName });
    for (const text of cases) {
      const want = ref(text);
      assert.equal(m.mapPath(text), want, `run map(${JSON.stringify(text)}) [fromHome==toHome:${fromHome === toHome}]`);
      assert.equal(m.mapBrandPath(text), want, `brand map(${JSON.stringify(text)})`);
      assert.equal(verifyMap(text), want, `verifier map(${JSON.stringify(text)})`);
    }
  }
});

test('the archive map and the verifier build O(1) regexes for 5000 descriptors, and map 50k cells fast', () => {
  const N = 5000;
  const fromHome = path.join('/home', 'example');
  const toHome = path.join('/home', 'example-target');
  const all = Array.from({ length: N }, (_, i) => ({ rel: path.posix.join('data', `pkg-${i}`), dstRel: path.posix.join(ARCHIVE_DIR_NAME, 'data', `pkg-${i}`) }));
  const build = (count) => countRegexes(() => {
    const m = createMaps({ legacy: LEGACY, current: CURRENT, fromHome, toHome });
    m.setArchivePaths(all.slice(0, count));
    return m;
  });
  const small = build(25);
  const large = build(N);
  assert.equal(large.count, small.count, `the run map's regex count grew with descriptors: ${small.count} -> ${large.count}`);
  assert.ok(large.count < 200, `the run map still compiles ${large.count} RegExps`);

  // The verifier's own matcher is O(1) too (its own code, its own count).
  const verifyCount = countRegexes(() => makeVerifyPathMap({ legacy: LEGACY, current: CURRENT, fromHome, toHome, archivePaths: all }));
  assert.ok(verifyCount.count < 200, `the verifier still compiles ${verifyCount.count} RegExps`);
  const verifyCountSmall = countRegexes(() => makeVerifyPathMap({ legacy: LEGACY, current: CURRENT, fromHome, toHome, archivePaths: all.slice(0, 25) }));
  assert.equal(verifyCount.count, verifyCountSmall.count, 'the verifier\'s regex count does not grow with descriptors');

  // The matcher is not a no-op: a descriptor's own path lands at its archive destination.
  const one = path.join(fromHome, LEGACY.homeDirName, 'data', `pkg-${N - 1}`, 'blobs', 'b');
  assert.equal(large.value.mapPath(one), path.join(toHome, CURRENT.homeDirName, ARCHIVE_DIR_NAME, 'data', `pkg-${N - 1}`, 'blobs', 'b'));

  const cells = [];
  for (let i = 0; i < 50000; i += 1) cells.push(path.join(fromHome, LEGACY.homeDirName, 'data', `pkg-${i % N}`, 'blobs', 'b'));
  const started = process.hrtime.bigint();
  let sink = 0;
  for (const cell of cells) sink += large.value.mapPath(cell).length;
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(sink > 0);
  assert.ok(ms < 20000, `mapping ${cells.length} cells took ${ms.toFixed(0)} ms`);
});
