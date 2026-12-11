'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// CARRIED PATHS: what the migrator does with a stored path that belongs to ANOTHER machine's home, and
// the verify-step guard that makes an orphaned transcript a refusal.
//
// Two questions this file answers, each with its own test:
//
//   (1) FOREIGN-MACHINE PATHS. A synced box keeps the transcript paths its own Mac wrote (`core.db`
//       `agent_sessions.jsonl_path`, `task-manager.db` `transcript_files.jsonl_path` -- both declared
//       `path` in packages/installer/lib/migrate/column-classes.json, and see column-classes.reasons.json for
//       `task-manager.db/transcript_files.jsonl_path`: "path-bearing; ... path.resolve()d by its
//       reader"). This machine cannot know that the OTHER home migrated, so the value must be held BYTE
//       FOR BYTE: the path map (maps.js `mapPath`, verify.js's own mirror in `makeBrandTools`) rewrites
//       only the run's OWN home pair (`<fromHome>/<legacy home dir>` and `~/<legacy home dir>`), at a
//       path boundary, so a foreign home is not touched -- proven here for both tables, and proven to
//       AGREE with the verifier (which re-derives the cell with its own copy: a disagreement would be
//       reported as a value mismatch and the run would refuse).
//
//   (2) THE CARRIED-PATH GUARD (carried-paths.js). After the file step: every `path` cell under the
//       source home must name a file the target holds under that name (`carried_path_missing`, naming
//       table.column and a COUNT), a cell outside the source home is counted `foreign` and never
//       checked, a cell whose file was not in the SOURCE either is counted `absent_in_source`, and a
//       source file whose NAME carries a carried session id must be in the target under that name
//       (`carried_name_missing`).
//
//   (3) THE `skipped_in_plan` BREAKDOWN. A non-zero bucket is EXPLAINED, not only counted: one
//       `carried_paths skipped_in_plan by_dir: <dir>=<n> ... (uncovered)=<n> (link)=<n>` line names the
//       skip-CLASS DIRECTORY each counted cell sits under (`codex`, `session-hosts`: a plan entry name
//       relative to its area home, never a file name and never a stored value), plus the two buckets no
//       directory names -- `(uncovered)` (no plan entry covers the path) and `(link)` (reached only
//       through a link the walk never descends). The same counts ride `--json` as `skippedByDir`, and
//       BOTH are absent at zero. The stored value the row keeps is pinned too: a `path` cell under a
//       skip-class directory is rewritten to the NEW home, i.e. it names a file the target does not
//       hold -- the row is not silently pointing at the old home, and only the count line says so.
//
// Every name is DERIVED from brand.js (LEGACY/CURRENT, renameSpelling), so no brand literal appears
// here and the same file is true in the oss export. The uuids and the foreign homes are INVENTED.
//
// Safety: the fixture is SYNTHETIC, under fs.mkdtempSync(os.tmpdir()) and asserted to be there before
// the first write. No real data home, no ~/.claude, no ~/.codex, no service, no port, no network.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate, formatMigrate } = require('../lib/migrate');
const { runVerifyFilesStep, readManifest, writeManifestFile, manifestPath } = require('../lib/migrate/files-manifest');
const { planFiles } = require('../lib/migrate/files');
const { createMaps } = require('../lib/migrate/maps');
const { checkCarriedPaths, formatCarriedPaths } = require('../lib/migrate/carried-paths');
const { CURRENT, LEGACY, renameSpelling } = require('../lib/brand');
const { stoppedCheckout } = require('./helpers');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const COLUMNS = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8'));
const FILE_CLASSES = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'file-classes.json'), 'utf8'));

const EXPORT_SPELLINGS = ['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda'];
const EXPORT_CURRENT = { ...CURRENT, spellings: EXPORT_SPELLINGS };
const BRAND = { legacy: LEGACY, current: EXPORT_CURRENT };
const cur = (value) => renameSpelling(value, LEGACY.spellings, EXPORT_SPELLINGS);
// The run's maps carry the run's own homes, so `mapPath`/`mapBrandPath` exist here exactly as they
// do in the run (index.js createMaps).
const mapsFor = (f) => createMaps({ legacy: LEGACY, current: EXPORT_CURRENT, fromHome: f.machineHome, toHome: f.toHome });

const PREFIX = LEGACY.identityPrefix;
const BARE = LEGACY.spellings.find((spelling) => /^[a-z]+$/.test(spelling));
const SLUG = LEGACY.stateDirId;

// Invented uuids (never a real session id).
const UUID_A = '00000000-0000-4000-8000-000000000001';
const UUID_B = '00000000-0000-4000-8000-000000000002';
const UUID_C = '00000000-0000-4000-8000-000000000003';
const UUID_D = '00000000-0000-4000-8000-000000000004';
const UUID_E = '00000000-0000-4000-8000-000000000005';
const UUID_F = '00000000-0000-4000-8000-000000000006';
const UUID_G = '00000000-0000-4000-8000-000000000007';
// INVENTED foreign homes: a macOS box and a synced work folder. Neither is this machine's home, so
// neither value may be touched -- and neither path is ever stat'ed (the guard does not reach out of
// the run's own homes).
const FOREIGN_MAC_HOME = '/Users/example-user';
const FOREIGN_SYNC_HOME = '/Users/example-user/Sync/work';
const foreignPath = (home, uuid) => `${home}/${LEGACY.homeDirName}/live-data/sessions/${PREFIX}${uuid}.jsonl`;

// The manifest as the export renames it: every db/table/column KEY goes through maps.mapName (a class
// VALUE names no brand), exactly as the export transform rewrites the file's own text.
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
  const renameDb = (src) => Object.fromEntries(Object.entries(src || {}).map(([db, entries]) => [
    m.mapName(db),
    Object.fromEntries(Object.entries(entries).map(([name, reason]) => [m.mapName(name), reason])),
  ]));
  return {
    ...COLUMNS,
    ignoreTables: (COLUMNS.ignoreTables || []).map((glob) => m.mapName(glob)),
    runtimeTables: (COLUMNS.runtimeTables || []).map((glob) => m.mapName(glob)),
    residueTables: renameDb(COLUMNS.residueTables),
    residueColumns: renameDb(COLUMNS.residueColumns),
    dbs,
  };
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

// The synthetic legacy install: two databases, each holding one transcript path UNDER the source home
// (carried, must exist afterwards), one FOREIGN-machine path (held byte for byte) and one path whose
// file is not in the source at all (counted, never refused).
function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-carried-paths-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.ok(base.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${base}`);

  const machineHome = path.join(base, 'example-home');
  const sourceRoot = path.join(machineHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  // The shape a real box stores: `<source home>/<legacy home dir>/live-data/sessions/<id>.jsonl`.
  const sessionsDir = path.join(sourceRoot, 'live-data', 'sessions');
  const toHome = path.join(base, 'example-target');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(toHome, { recursive: true });

  const line = (sessionId) => `${JSON.stringify({ type: 'session_meta', provider: SLUG, version: `${BARE}-jsonl-v1`, sessionId, agentKind: '' })}\n`;
  // `notes.jsonl` names no session id (so only the PATH guard can be the thing that notices it), and
  // `<prefix><uuid>.jsonl` is a carried name (the NAME guard's own case).
  const notes = path.join(sessionsDir, 'notes.jsonl');
  const carriedA = path.join(sessionsDir, `${PREFIX}${UUID_A}.jsonl`);
  const carriedB = path.join(sessionsDir, `${PREFIX}${UUID_B}.jsonl`);
  fs.writeFileSync(notes, line('notes'));
  fs.writeFileSync(carriedA, line(`${PREFIX}${UUID_A}`));
  fs.writeFileSync(carriedB, line(`${PREFIX}${UUID_B}`));
  // An --apply refuses an assumed default.
  fs.writeFileSync(path.join(dataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');

  const core = new DatabaseSync(path.join(dataDir, 'core.db'));
  core.exec(ddlFor('core.db', 'agent_sessions', 'agent_session_id'));
  const insertSession = core.prepare('INSERT INTO "agent_sessions" ("agent_session_id", "jsonl_path") VALUES (?, ?)');
  insertSession.run(`${PREFIX}${UUID_A}`, notes);                          // under the source home, carried
  insertSession.run(`${PREFIX}${UUID_C}`, foreignPath(FOREIGN_MAC_HOME, UUID_C)); // another machine's home
  insertSession.run(`${PREFIX}${UUID_D}`, path.join(sessionsDir, 'gone.jsonl'));  // not in the source either
  core.close();

  const tm = new DatabaseSync(path.join(dataDir, 'task-manager.db'));
  tm.exec(ddlFor('task-manager.db', 'transcript_files', 'jsonl_path'));
  const insertTranscript = tm.prepare('INSERT INTO "transcript_files" ("jsonl_path") VALUES (?)');
  insertTranscript.run(carriedA);                                          // under the source home, carried
  insertTranscript.run(foreignPath(FOREIGN_SYNC_HOME, UUID_D));            // a synced work folder
  tm.close();

  return { base, machineHome, sourceRoot, dataDir, sessionsDir, toHome, notes, carriedA, carriedB };
}

// The target path of an under-home source path: the home dir part moves with the run, the last segment
// does not.
// The carried transcripts are consolidated into the ONE sessions dir every resolver computes with no pin
// (`<target home>/sessions`, sessions-consolidate.js), whichever source directory held them.
const targetSessionsDir = (f) => path.join(targetRoot(f), mapsFor(f).mapName('sessions'));

function supervisorStoppedExec(file, args = []) {
  if (file === 'launchctl' && args[0] === 'print') return { status: 1, stdout: '', stderr: '' };
  if (file === 'systemctl' && args.includes('is-active')) return { status: 0, stdout: 'inactive\n', stderr: '' };
  return { status: 0, stdout: '', stderr: '' };
}

const targetRoot = (f) => path.join(f.toHome, CURRENT.homeDirName);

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

// The guard's input, built exactly as index.js builds it for the verify-files step.
function guardInput(f, filePlan) {
  const m = mapsFor(f);
  const targetDataDir = path.join(targetRoot(f), 'data');
  return {
    fromHome: f.machineHome,
    toHome: f.toHome,
    brand: BRAND,
    classes: renamedColumns(m),
    fileEntries: filePlan.entries,
    dbs: [
      { file: 'core.db', target: m.mapName('core.db'), dstPath: path.join(targetDataDir, m.mapName('core.db')) },
      { file: 'task-manager.db', target: m.mapName('task-manager.db'), dstPath: path.join(targetDataDir, m.mapName('task-manager.db')) },
    ],
  };
}

// ── (1) the foreign-machine path: held byte for byte, in both path-class tables ───────────────────

test('a stored path outside the source home is held byte for byte, in both path-class tables', async (t) => {
  const f = fixture(t);
  const m = mapsFor(f);
  // The two named columns are `path`-class in the manifest (no declaration was needed): cite
  // packages/installer/lib/migrate/column-classes.json and column-classes.reasons.json for
  // `task-manager.db/transcript_files.jsonl_path`.
  assert.equal(COLUMNS.dbs['core.db'].tables.agent_sessions.jsonl_path, 'path');
  assert.equal(COLUMNS.dbs['task-manager.db'].tables.transcript_files.jsonl_path, 'path');

  // The path map itself, before any run: the foreign home is not a prefix of the run's own pair, so
  // nothing in the value moves -- and neither the brand dir name nor the basename is touched.
  for (const value of [foreignPath(FOREIGN_MAC_HOME, UUID_C), foreignPath(FOREIGN_SYNC_HOME, UUID_D)]) {
    assert.equal(m.mapPath(value), value, 'a foreign home path is held byte for byte');
    assert.equal(m.mapBrandPath(value), value, 'and the brand pair alone leaves it alone too');
  }
  // The negative control: a path under the RUN's home DOES move (home dir renamed, basename kept).
  const under = path.join(f.sessionsDir, `${PREFIX}${UUID_A}.jsonl`);
  assert.equal(m.mapPath(under), path.join(targetSessionsDir(f), `${PREFIX}${UUID_A}.jsonl`));

  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.verify.ok, true, JSON.stringify(result.refusals));

  // The migrated cells: the under-home ones moved with the home and RESOLVE; the foreign ones are the
  // same bytes they came in as (this machine cannot know the other machine migrated).
  const core = path.join(targetRoot(f), 'data', m.mapName('core.db'));
  const tm = path.join(targetRoot(f), 'data', m.mapName('task-manager.db'));
  const corePaths = readColumn(core, 'agent_sessions', 'jsonl_path');
  // The M ac-shaped value the box really stores: `<source home>/<legacy home dir>/live-data/sessions/…`
  // arrives as `<target home>/<current home dir>/sessions/…` (consolidated) -- dir part moved, last segment
  // unchanged -- and the file it names OPENS and still holds the carried id.
  assert.equal(corePaths[0], path.join(targetSessionsDir(f), 'notes.jsonl'), 'an under-home path moves with the home');
  const notesFd = fs.openSync(corePaths[0], 'r');
  try {
    assert.equal(JSON.parse(fs.readFileSync(notesFd, 'utf8').split('\n')[0]).sessionId, 'notes', 'the file the cell names opens and is the transcript');
  } finally {
    fs.closeSync(notesFd);
  }
  assert.equal(corePaths[1], foreignPath(FOREIGN_MAC_HOME, UUID_C), 'the foreign home value is byte-identical');
  assert.equal(corePaths[2], path.join(targetSessionsDir(f), 'gone.jsonl'), 'a cell whose file is gone still moves with the home');
  const tmPaths = readColumn(tm, 'transcript_files', 'jsonl_path');
  assert.equal(tmPaths[0], path.join(targetSessionsDir(f), `${PREFIX}${UUID_A}.jsonl`), 'the second path-class table moves the same way');
  const carriedFd = fs.openSync(tmPaths[0], 'r');
  try {
    assert.equal(JSON.parse(fs.readFileSync(carriedFd, 'utf8').split('\n')[0]).sessionId, `${PREFIX}${UUID_A}`, 'the carried id is inside the file the cell names');
  } finally {
    fs.closeSync(carriedFd);
  }
  assert.equal(tmPaths[1], foreignPath(FOREIGN_SYNC_HOME, UUID_D), 'the synced-folder value is byte-identical');

  // The guard's own count line, verbatim: the two under-home cells were checked, the two foreign ones
  // were counted and NOT looked at, and the cell whose file was never in the source counts apart.
  assert.deepEqual(result.filesVerify.carriedPaths, { checked: 2, foreign: 2, missing: 0, absentInSource: 1, skippedInPlan: 0 });
  assert.deepEqual(formatCarriedPaths(result), [
    '  carried_paths checked=2 foreign=2 missing=0 absent_in_source=1 skipped_in_plan=0 archived=0',
    '  sessions clashes: identical=0 prefix=0 divergent=0',
    '  sessions index rows: folded=0 rewritten_shorter=0 refused=0',
    // The twin-restore counts ride the same block (this home has no `.jsonl.bak` twin at all).
    '  sessions bak restored=0 ambiguous=0',
    '  sessions consolidated: moved=3 from live-data/sessions=3 data/sessions=0',
  ]);
  assert.match(formatMigrate(result), /carried_paths checked=2 foreign=2 missing=0 absent_in_source=1 skipped_in_plan=0 archived=0/);
  // ZERO case: no `skippedByDir` on the counts object and NO `by_dir` line; the four lines after the
  // count line are the sessions consolidation's (its clash, index-rows and bak lines are always printed).
  assert.equal(Object.prototype.hasOwnProperty.call(result.filesVerify.carriedPaths, 'skippedByDir'), false);
  assert.equal(formatCarriedPaths(result).length, 5);
  assert.equal(formatMigrate(result).includes('by_dir'), false);
});

// ── (2) the guard: a deleted transcript is a refusal, not an orphan ───────────────────────────────

test('the guard refuses a migrated path cell whose target file is gone (carried_path_missing)', async (t) => {
  const f = fixture(t);
  const m = mapsFor(f);
  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  const filePlan = planFiles({ fromHome: f.machineHome, toHome: f.toHome, classes: renamedFiles(m), maps: m });

  // A fresh, healthy target verifies ok (the step is read-only, so this is the same check the run did).
  const clean = runVerifyFilesStep({ targetRoot: targetRoot(f), srcRoot: f.sourceRoot, maps: m, carriedPaths: guardInput(f, filePlan) });
  assert.equal(clean.ok, true, JSON.stringify(clean.mismatches));
  assert.deepEqual(clean.carriedPaths, { checked: 2, foreign: 2, missing: 0, absentInSource: 1, skippedInPlan: 0 });

  // Delete the file the under-home cell names (a name carrying no session id, so this is the PATH
  // guard alone): the step must refuse, name the COLUMN and a COUNT, and never print the path.
  fs.rmSync(path.join(targetSessionsDir(f), 'notes.jsonl'));
  const broken = runVerifyFilesStep({ targetRoot: targetRoot(f), srcRoot: f.sourceRoot, maps: m, carriedPaths: guardInput(f, filePlan) });
  assert.equal(broken.ok, false, 'a migrated path cell naming nothing must fail verify-files');
  const refusal = broken.mismatches.find((line) => line.includes('carried_path_missing'));
  assert.ok(refusal, broken.mismatches.join('\n'));
  assert.match(refusal, /^carried_path_missing: 1 migrated path cell\(s\) .*\(agent_sessions\.jsonl_path\)$/);
  assert.equal(refusal.includes('notes.jsonl'), false, 'a refusal names the column, never the path');
  assert.deepEqual(broken.carriedPaths, { checked: 1, foreign: 2, missing: 1, absentInSource: 1, skippedInPlan: 0 });
});

test('the guard refuses a source file whose carried session-id name is not in the target', async (t) => {
  const f = fixture(t);
  const m = mapsFor(f);
  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  const filePlan = planFiles({ fromHome: f.machineHome, toHome: f.toHome, classes: renamedFiles(m), maps: m });

  // `<prefix><uuid>.jsonl` carries an id and NOTHING points at it from a database: only the NAME guard
  // can notice its loss.
  fs.rmSync(path.join(targetSessionsDir(f), `${PREFIX}${UUID_B}.jsonl`));
  const broken = runVerifyFilesStep({ targetRoot: targetRoot(f), srcRoot: f.sourceRoot, maps: m, carriedPaths: guardInput(f, filePlan) });
  assert.equal(broken.ok, false);
  const refusal = broken.mismatches.find((line) => line.includes('carried_name_missing'));
  assert.ok(refusal, broken.mismatches.join('\n'));
  assert.match(refusal, /^carried_name_missing: 1 source file name\(s\)/);
  // The path cells are untouched by this case: the count line keeps them apart from the name.
  assert.deepEqual(broken.carriedPaths, { checked: 2, foreign: 2, missing: 1, absentInSource: 1, skippedInPlan: 0 });
});

test('the guard is what catches the pre-fix orphan: the renamed file, with a manifest that agrees', async (t) => {
  // The synthetic starting state: the file step renamed the transcript to the current prefix while the
  // CELL kept the carried basename -- so the manifest agrees with the renamed file and `verifyFiles`
  // alone is satisfied. The guard is the only check that notices; this is why it is not redundant with
  // verify-files.
  const f = fixture(t);
  const m = mapsFor(f);
  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  const filePlan = planFiles({ fromHome: f.machineHome, toHome: f.toHome, classes: renamedFiles(m), maps: m });
  const stepArgs = { targetRoot: targetRoot(f), srcRoot: f.sourceRoot, maps: m };

  const carried = `${PREFIX}${UUID_A}.jsonl`;
  const renamed = `${cur(PREFIX)}${UUID_A}.jsonl`;
  assert.notEqual(renamed, carried, 'the export pair must rename this name');
  fs.renameSync(path.join(targetSessionsDir(f), carried), path.join(targetSessionsDir(f), renamed));
  const manifest = readManifest(targetRoot(f));
  for (const entry of manifest.entries) entry.rel = entry.rel.split('/').map((segment) => (segment === carried ? renamed : segment)).join('/');
  writeManifestFile(manifestPath(targetRoot(f)), manifest);

  // verify-files ALONE: green. The manifest names the file that is there, and the transform re-derives
  // from the source bytes, so nothing in the file step disagrees with itself.
  const withoutGuard = runVerifyFilesStep(stepArgs);
  assert.equal(withoutGuard.ok, true, JSON.stringify(withoutGuard.mismatches));
  assert.deepEqual(withoutGuard.mismatches, []);

  // WITH the guard: the cell still names the carried file (the `path` map never touches a basename),
  // so the run refuses instead of orphaning the transcript.
  const withGuard = runVerifyFilesStep({ ...stepArgs, carriedPaths: guardInput(f, filePlan) });
  assert.equal(withGuard.ok, false);
  assert.ok(withGuard.mismatches.some((line) => line.includes('carried_path_missing')), withGuard.mismatches.join('\n'));
  assert.ok(withGuard.mismatches.some((line) => line.includes('carried_name_missing')), withGuard.mismatches.join('\n'));
  // The cell is the `path` cell that names it, so the cell was not rewritten: only the file moved.
  assert.equal(fs.existsSync(path.join(targetSessionsDir(f), carried)), false);
});

test('a path cell naming a file the plan deliberately skips is counted, never refused', async (t) => {
  // `data/codex` is a `skip`-class directory of the source home (packages/installer/lib/migrate/file-classes.json):
  // the walk never carries it, so a cell naming a file inside it must not orphan the run. The guard
  // holds the run only to what the run itself set out to carry (`skipped_in_plan`), which is what keeps
  // dev-tooling state out of the refusal list.
  const f = fixture(t);
  const m = mapsFor(f);
  const codexDir = path.join(f.dataDir, 'codex');
  fs.mkdirSync(codexDir, { recursive: true });
  const skippedFile = path.join(codexDir, `${PREFIX}${UUID_E}.jsonl`);
  fs.writeFileSync(skippedFile, '{}\n');
  const db = new DatabaseSync(path.join(f.dataDir, 'core.db'));
  try {
    db.prepare('INSERT INTO "agent_sessions" ("agent_session_id", "jsonl_path") VALUES (?, ?)').run(`${PREFIX}${UUID_E}`, skippedFile);
  } finally {
    db.close();
  }
  assert.equal(COLUMNS.dbs['core.db'].tables.agent_sessions.jsonl_path, 'path');
  // The plan really does skip it (the guard is not merely guessing), and the run does not carry it.
  const filePlan = planFiles({ fromHome: f.machineHome, toHome: f.toHome, classes: renamedFiles(m), maps: m });
  const skipEntry = filePlan.entries.find((entry) => path.resolve(entry.src) === path.resolve(codexDir));
  assert.ok(skipEntry, `the plan holds the skip entry (saw ${filePlan.entries.map((e) => e.src).join(', ')})`);
  assert.equal(skipEntry.action, 'skip');

  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(fs.existsSync(path.join(targetRoot(f), 'data', m.mapName('codex'))), false, 'a skip-class directory is not carried');
  // Counted apart, and never a refusal: the other four buckets are exactly what they were, and the one
  // skipped cell is attributed to the directory it sits under (`codex`), never to its file name.
  assert.deepEqual(result.filesVerify.carriedPaths, {
    checked: 2,
    foreign: 2,
    missing: 0,
    absentInSource: 1,
    skippedInPlan: 1,
    skippedByDir: { codex: 1, '(uncovered)': 0, '(link)': 0 },
  });
  assert.match(formatMigrate(result), /carried_paths checked=2 foreign=2 missing=0 absent_in_source=1 skipped_in_plan=1 archived=0/);
  assert.match(formatMigrate(result), /carried_paths skipped_in_plan by_dir: codex=1 \(uncovered\)=0 \(link\)=0/);
  assert.equal(formatMigrate(result).includes(`${PREFIX}${UUID_E}.jsonl`), false, 'the line names no file');
});

test('the guard counts a foreign path cell and never refuses it, whatever the target holds', () => {
  // Unit-level: a target database whose ONLY path cell is a foreign home. Nothing under the run's own
  // home exists at all, so a guard that stat'ed foreign values or refused them would show up here.
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-carried-foreign-')));
  try {
    assert.ok(base.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${base}`);
    const fromHome = path.join(base, 'example-home');
    const toHome = path.join(base, 'example-target');
    const dstPath = path.join(base, 'core.db');
    const db = new DatabaseSync(dstPath);
    db.exec('CREATE TABLE "agent_sessions" ("agent_session_id" TEXT PRIMARY KEY, "jsonl_path" TEXT)');
    db.prepare('INSERT INTO "agent_sessions" ("agent_session_id", "jsonl_path") VALUES (?, ?)')
      .run(`${PREFIX}${UUID_C}`, foreignPath(FOREIGN_MAC_HOME, UUID_C));
    db.close();
    const classes = { dbs: { 'core.db': { tables: { agent_sessions: { agent_session_id: 'semantic', jsonl_path: 'path' } } } } };
    const outcome = checkCarriedPaths({
      fromHome,
      toHome,
      brand: BRAND,
      classes,
      dbs: [{ file: 'core.db', target: 'core.db', dstPath }],
      fileEntries: [],
      // The stat call is the thing under test: the guard must never reach a foreign path, so a
      // filesystem that throws on any lookup proves it did not.
      fs: { ...fs, existsSync: () => { throw new Error('the guard stat\'ed a foreign path'); } },
    });
    assert.equal(outcome.ok, true, JSON.stringify(outcome.refusals));
    assert.deepEqual(outcome.refusals, []);
    assert.deepEqual(outcome.counts, { checked: 0, foreign: 1, missing: 0, absentInSource: 0, skippedInPlan: 0 });
    assert.equal(outcome.code, null);
    assert.equal(outcome.line, 'carried_paths checked=0 foreign=1 missing=0 absent_in_source=0 skipped_in_plan=0 archived=0');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// ── (3) `skipped_in_plan` explained: the by-directory breakdown ───────────────────────────────────
//
// Two REAL skip-class data directories, taken from the plan's own manifest (asserted below, never a
// literal borrowed from the code): the walk never carries them, so a `path` cell naming a file inside
// one is counted, never refused. Neither name carries a brand token, so it is the same in the oss
// export.
const SKIP_DIR_A = 'codex';
const SKIP_DIR_B = 'session-hosts';
// A file inside one skip-class directory, under the SOURCE data dir.
function skipCellFile(f, dir, uuid) {
  const file = path.join(f.dataDir, dir, `${PREFIX}${uuid}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{}\n');
  return file;
}

// `fixture()` plus two skip-class cells: one file under each directory, each named by a `path` cell.
function fixtureWithSkippedCells(t) {
  const f = fixture(t);
  assert.equal(FILE_CLASSES.data[SKIP_DIR_A], 'skip', `${SKIP_DIR_A} must be a skip-class data dir`);
  assert.equal(FILE_CLASSES.data[SKIP_DIR_B], 'skip', `${SKIP_DIR_B} must be a skip-class data dir`);
  const a = skipCellFile(f, SKIP_DIR_A, UUID_E);
  const b = skipCellFile(f, SKIP_DIR_B, UUID_F);
  const db = new DatabaseSync(path.join(f.dataDir, 'core.db'));
  try {
    const insert = db.prepare('INSERT INTO "agent_sessions" ("agent_session_id", "jsonl_path") VALUES (?, ?)');
    insert.run(`${PREFIX}${UUID_E}`, a);
    insert.run(`${PREFIX}${UUID_F}`, b);
  } finally {
    db.close();
  }
  return { ...f, skipA: a, skipB: b };
}

// A target database holding exactly the given `agent_sessions.jsonl_path` values, and the column
// manifest the guard reads it through. The values are TARGET-side spellings (what the engine wrote).
const PATH_CLASSES = { dbs: { 'core.db': { tables: { agent_sessions: { agent_session_id: 'semantic', jsonl_path: 'path' } } } } };
function targetCellDb(baseName, f, values) {
  const dstPath = path.join(f.base, baseName);
  const db = new DatabaseSync(dstPath);
  try {
    db.exec('CREATE TABLE "agent_sessions" ("agent_session_id" TEXT PRIMARY KEY, "jsonl_path" TEXT)');
    const insert = db.prepare('INSERT INTO "agent_sessions" ("agent_session_id", "jsonl_path") VALUES (?, ?)');
    values.forEach((value, index) => insert.run(`${PREFIX}00000000-0000-4000-8000-00000000010${index}`, value));
  } finally {
    db.close();
  }
  return dstPath;
}

test('the breakdown names the skip-class directory a counted cell sits under, never the file', async (t) => {
  const f = fixtureWithSkippedCells(t);
  const m = mapsFor(f);
  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.verify.ok, true, JSON.stringify(result.refusals));

  // The counts, verbatim: the two skip-class cells join the bucket, and the by-directory shape rides
  // the SAME object into `--json`. Directory names only; the two synthetic buckets close the object.
  assert.deepEqual(result.filesVerify.carriedPaths, {
    checked: 2,
    foreign: 2,
    missing: 0,
    absentInSource: 1,
    skippedInPlan: 2,
    skippedByDir: { [SKIP_DIR_A]: 1, [SKIP_DIR_B]: 1, '(uncovered)': 0, '(link)': 0 },
  });
  assert.deepEqual(formatCarriedPaths(result), [
    '  carried_paths checked=2 foreign=2 missing=0 absent_in_source=1 skipped_in_plan=2 archived=0',
    `  carried_paths skipped_in_plan by_dir: ${SKIP_DIR_A}=1 ${SKIP_DIR_B}=1 (uncovered)=0 (link)=0`,
    '  sessions clashes: identical=0 prefix=0 divergent=0',
    '  sessions index rows: folded=0 rewritten_shorter=0 refused=0',
    '  sessions bak restored=0 ambiguous=0',
    '  sessions consolidated: moved=3 from live-data/sessions=3 data/sessions=0',
  ]);
  assert.match(formatMigrate(result), new RegExp(`carried_paths skipped_in_plan by_dir: ${SKIP_DIR_A}=1 ${SKIP_DIR_B}=1 \\(uncovered\\)=0 \\(link\\)=0`));

  // STORED VALUE AFTER APPLY: the cell was rewritten to the NEW home, so it names a file the target
  // does not hold. The row is NOT held pointing at the old home -- the count line is the only thing
  // that says so, which is exactly why it is broken down by directory.
  const core = path.join(targetRoot(f), 'data', m.mapName('core.db'));
  const stored = readColumn(core, 'agent_sessions', 'jsonl_path');
  const expected = (dir, uuid) => path.join(targetRoot(f), 'data', dir, `${PREFIX}${uuid}.jsonl`);
  assert.equal(stored[3], expected(SKIP_DIR_A, UUID_E), 'the codex cell moved to the new home');
  assert.equal(stored[4], expected(SKIP_DIR_B, UUID_F), 'the session-hosts cell moved too');
  assert.equal(fs.existsSync(stored[3]), false, 'a skip-class row names nothing in the target');
  assert.equal(fs.existsSync(path.join(targetRoot(f), 'data', SKIP_DIR_A)), false, 'the directory was never carried');

  // Nothing file-shaped reaches the output: no invented file name, and nothing of the stored value
  // (the by-directory line, and the JSON that carries it, name directories only).
  const printed = formatMigrate(result);
  const asJson = JSON.stringify(result.filesVerify.carriedPaths);
  const byDirLines = formatCarriedPaths(result).join('\n');
  for (const name of [`${PREFIX}${UUID_E}.jsonl`, `${PREFIX}${UUID_F}.jsonl`]) {
    assert.equal(printed.includes(name), false, `the summary leaked ${name}`);
    assert.equal(asJson.includes(name), false, `--json leaked ${name}`);
    assert.equal(byDirLines.includes(name), false, `the by_dir line leaked ${name}`);
  }
  assert.equal(byDirLines.includes(f.dataDir), false, 'the by_dir line names no source path');
  assert.equal(asJson.includes(f.dataDir), false, '--json names no source path');
});

test('a cell no plan entry covers, and one reached only through a link, are counted apart', (t) => {
  const f = fixture(t);
  // One file NO plan entry covers (its directory is in no class table), and one reachable ONLY through
  // a symlinked directory inside a copied tree -- the walk copies the link and never descends it.
  const uncovered = skipCellFile(f, 'no-class-dir', UUID_G);
  const linkDir = path.join(f.dataDir, 'live-data', 'link');
  fs.mkdirSync(path.dirname(linkDir), { recursive: true });
  fs.symlinkSync(path.join(f.dataDir, SKIP_DIR_A), linkDir);
  const throughLink = path.join(linkDir, `${PREFIX}${UUID_E}.jsonl`);
  fs.mkdirSync(path.join(f.dataDir, SKIP_DIR_A), { recursive: true });
  fs.writeFileSync(path.join(f.dataDir, SKIP_DIR_A, `${PREFIX}${UUID_E}.jsonl`), '{}\n');
  assert.equal(fs.existsSync(uncovered), true);
  assert.equal(fs.existsSync(throughLink), true, 'the file is reachable through the link in the SOURCE');

  // The TARGET-side spellings (what the engine wrote): the same names under the new home.
  const targetValue = (rel) => path.join(targetRoot(f), rel);
  const dstPath = targetCellDb('link-core.db', f, [
    targetValue(path.posix.join('data', 'no-class-dir', `${PREFIX}${UUID_G}.jsonl`)),
    targetValue(path.posix.join('data', 'live-data', 'link', `${PREFIX}${UUID_E}.jsonl`)),
  ]);
  const outcome = checkCarriedPaths({
    fromHome: f.machineHome,
    toHome: f.toHome,
    brand: BRAND,
    classes: PATH_CLASSES,
    dbs: [{ file: 'core.db', target: 'core.db', dstPath }],
    // A PARTIAL plan: the copied tree and the one skip-class directory only. A path no entry covers is
    // `(uncovered)` -- the guard is held only to what the plan actually says.
    fileEntries: [
      { src: path.join(f.dataDir, 'live-data'), action: 'copy' },
      { src: path.join(f.dataDir, SKIP_DIR_A), action: 'skip' },
    ],
  });
  assert.equal(outcome.ok, true, JSON.stringify(outcome.refusals));
  assert.deepEqual(outcome.counts, {
    checked: 0,
    foreign: 0,
    missing: 0,
    absentInSource: 0,
    skippedInPlan: 2,
    skippedByDir: { '(uncovered)': 1, '(link)': 1 },
  });
  assert.equal(outcome.line, 'carried_paths checked=0 foreign=0 missing=0 absent_in_source=0 skipped_in_plan=2 archived=0');
  assert.deepEqual(formatCarriedPaths({ filesVerify: { carriedPaths: outcome.counts } }), [
    '  carried_paths checked=0 foreign=0 missing=0 absent_in_source=0 skipped_in_plan=2 archived=0',
    '  carried_paths skipped_in_plan by_dir: (uncovered)=1 (link)=1',
  ]);
});

test('the same breakdown holds in the tools layout (the identity brand pair)', (t) => {
  // The tools build's brand pair is the identity (brand.js), so the same cells are planned, counted and
  // broken down with no map in between -- the export pair is the other twin of this assertion.
  const f = fixture(t);
  const brand = { legacy: LEGACY, current: CURRENT };
  const a = skipCellFile(f, SKIP_DIR_A, UUID_E);
  const b = skipCellFile(f, SKIP_DIR_B, UUID_F);
  const uncovered = skipCellFile(f, 'no-class-dir', UUID_G);
  const targetValue = (rel) => path.join(targetRoot(f), rel);
  const dstPath = targetCellDb('tools-core.db', f, [
    targetValue(path.posix.join('data', SKIP_DIR_A, path.basename(a))),
    targetValue(path.posix.join('data', SKIP_DIR_B, path.basename(b))),
    targetValue(path.posix.join('data', 'no-class-dir', path.basename(uncovered))),
  ]);
  const outcome = checkCarriedPaths({
    fromHome: f.machineHome,
    toHome: f.toHome,
    brand,
    classes: PATH_CLASSES,
    dbs: [{ file: 'core.db', target: 'core.db', dstPath }],
    fileEntries: [
      { src: path.join(f.dataDir, SKIP_DIR_A), action: 'skip' },
      { src: path.join(f.dataDir, SKIP_DIR_B), action: 'skip' },
    ],
  });
  assert.equal(outcome.ok, true, JSON.stringify(outcome.refusals));
  assert.deepEqual(outcome.counts, {
    checked: 0,
    foreign: 0,
    missing: 0,
    absentInSource: 0,
    skippedInPlan: 3,
    skippedByDir: { [SKIP_DIR_A]: 1, [SKIP_DIR_B]: 1, '(uncovered)': 1, '(link)': 0 },
  });
  assert.deepEqual(formatCarriedPaths({ filesVerify: { carriedPaths: outcome.counts } }), [
    '  carried_paths checked=0 foreign=0 missing=0 absent_in_source=0 skipped_in_plan=3 archived=0',
    `  carried_paths skipped_in_plan by_dir: ${SKIP_DIR_A}=1 ${SKIP_DIR_B}=1 (uncovered)=1 (link)=0`,
  ]);
});

// ── (4) `archive` and `rebuild` entries are NOT judged at the same relative path ──────────────────
//
// Agent working dirs live under `<data>/agent-bundles/trees/...` and `data/agent-bundles` is an
// `ARCHIVE` entry: the run carries it to `<target>/legacy-archive/...`, so a `path` cell
// naming a file inside it is NOT an orphan -- it has to be judged AT THE ARCHIVE DESTINATION. And
// `data/ctm-plugin` is a `REBUILD` entry: the install builds its own, so a cell under it is skipped,
// never refused. Both classes are real (file-classes.json), and the names carry no brand token.

// The archived home of one entry: the entry's own plan `dst` (files.js sets it to
// `<target>/legacy-archive/<source-relative path>`, brand-mapped segment by segment; the walk below it
// is verbatim). The test reads it off the plan rather than restating the literal.
test('a cell under an `archive` entry is checked at the archive destination, never refused', async (t) => {
  const f = fixture(t);
  const m = mapsFor(f);
  // The two entries this section needs, straight from the manifest (never a literal guess).
  assert.equal(FILE_CLASSES.data['agent-bundles'], 'archive', 'agent-bundles must be an archive entry');
  assert.equal(FILE_CLASSES.data['ctm-plugin'], 'rebuild', 'ctm-plugin must be a rebuild entry');

  // An agent working dir under the archive entry, with ONE named file inside it, and a file under the
  // rebuild entry.
  const workDir = path.join(f.dataDir, 'agent-bundles', 'trees', 'example-tree', 'src');
  fs.mkdirSync(workDir, { recursive: true });
  const archivedFile = path.join(workDir, 'index.js');
  fs.writeFileSync(archivedFile, 'export default 0;\n');
  const rebuiltFile = path.join(f.dataDir, 'ctm-plugin', 'plugin.js');
  fs.mkdirSync(path.dirname(rebuiltFile), { recursive: true });
  fs.writeFileSync(rebuiltFile, 'module.exports = 0;\n');

  const db = new DatabaseSync(path.join(f.dataDir, 'core.db'));
  try {
    const insert = db.prepare('INSERT INTO "agent_sessions" ("agent_session_id", "jsonl_path") VALUES (?, ?)');
    insert.run(`${PREFIX}${UUID_E}`, archivedFile);   // under the `archive` entry
    insert.run(`${PREFIX}${UUID_F}`, rebuiltFile);    // under the `rebuild` entry
  } finally {
    db.close();
  }

  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.verify.ok, true, JSON.stringify(result.refusals));

  // The counts: the archive cell is its own bucket, the rebuild cell joins `skipped_in_plan`, and
  // NOTHING is missing.
  assert.deepEqual(result.filesVerify.carriedPaths, {
    checked: 2,
    foreign: 2,
    missing: 0,
    absentInSource: 1,
    skippedInPlan: 1,
    archived: 1,
    skippedByDir: { 'ctm-plugin': 1, '(uncovered)': 0, '(link)': 0 },
  });
  assert.deepEqual(formatCarriedPaths(result), [
    '  carried_paths checked=2 foreign=2 missing=0 absent_in_source=1 skipped_in_plan=1 archived=1',
    '  carried_paths skipped_in_plan by_dir: ctm-plugin=1 (uncovered)=0 (link)=0',
    '  sessions clashes: identical=0 prefix=0 divergent=0',
    '  sessions index rows: folded=0 rewritten_shorter=0 refused=0',
    '  sessions bak restored=0 ambiguous=0',
    '  sessions consolidated: moved=3 from live-data/sessions=3 data/sessions=0',
  ]);
  assert.match(formatMigrate(result), /carried_paths checked=2 foreign=2 missing=0 absent_in_source=1 skipped_in_plan=1 archived=1/);

  // WHERE THE ARCHIVED FILE IS: the entry's plan `dst` (read off the plan, never restated), with the
  // cell's own sub-path below the entry root appended verbatim.
  const plan = planFiles({ fromHome: f.machineHome, toHome: f.toHome, classes: renamedFiles(m), maps: m });
  const archiveEntry = plan.entries.find((entry) => path.resolve(entry.src) === path.resolve(f.dataDir, 'agent-bundles'));
  assert.ok(archiveEntry, 'the plan holds the agent-bundles archive entry');
  assert.equal(archiveEntry.action, 'archive');
  const landed = path.join(archiveEntry.dst, path.relative(archiveEntry.src, archivedFile));
  assert.equal(fs.existsSync(landed), true, 'the archived file is at the archive destination');
  assert.equal(fs.readFileSync(landed, 'utf8'), 'export default 0;\n');

  // THE STORED VALUE AFTER APPLY (item 5): the cell names the ARCHIVE DESTINATION the plan wrote the
  // bytes to -- `<target>/legacy-archive/data/agent-bundles/...` -- so the migrated row names a file
  // that EXISTS. Rewriting it with the brand home pair alone (`<target>/data/agent-bundles/...`) would
  // leave a dead cell, naming a path where nothing is.
  const core = path.join(targetRoot(f), 'data', m.mapName('core.db'));
  const stored = readColumn(core, 'agent_sessions', 'jsonl_path');
  const newHomePath = (dir, basename) => path.join(targetRoot(f), 'data', dir, basename);
  assert.equal(stored[3], landed, 'the archive-class cell names the archive destination');
  assert.equal(fs.existsSync(stored[3]), true, 'so the migrated cell resolves');
  // A cell under an entry the plan did NOT archive keeps today's rewrite, dead or not: `data/ctm-plugin`
  // is a REBUILD entry (the install builds its own), so its file is genuinely not carried.
  assert.equal(stored[4], newHomePath('ctm-plugin', 'plugin.js'));
  assert.equal(fs.existsSync(stored[4]), false, 'a rebuild-class row names nothing either');
  assert.equal(fs.existsSync(path.join(targetRoot(f), 'data', 'ctm-plugin')), false, 'the rebuild dir is not written');

  // Nothing file-shaped reaches the output.
  const printed = formatMigrate(result);
  for (const name of ['index.js', 'plugin.js']) assert.equal(printed.includes(name), false, `the summary leaked ${name}`);
  assert.equal(JSON.stringify(result.filesVerify.carriedPaths).includes('index.js'), false);
});

// ── (5) an ARCHIVE cell whose SOURCE file was already gone is counted, never refused ──────────────
//
// A home-class `archive` entry (`experiments`, file-classes.json) is rewritten by PREFIX whether or not
// its file existed: maps.js `setArchivePaths` moves such a cell to
// `<target home>/legacy-archive/<source-relative path>`. A home can hold DANGLING cwd/project paths
// under `experiments` (old `<home>/experiments/<name>` dirs deleted before the copy), so the
// target gets an archive DESTINATION for a file the source never held either. The guard must count it
// `absent_in_source` -- exactly as it does for every other class -- and never refuse it as `missing`.
test('an archive cell whose source file was already gone is counted, never refused', (t) => {
  const f = fixture(t);
  const m = mapsFor(f);
  assert.equal(FILE_CLASSES.home.experiments, 'archive', 'experiments must be an archive home entry');
  // The entry's own roots (files.js sets `dst` to `<target home>/legacy-archive/<source-relative path>`,
  // brand-mapped segment by segment); the walk below it is verbatim, exactly as the engine wrote the cell.
  const experimentsSrc = path.join(f.sourceRoot, 'experiments');
  const dstDir = path.join(targetRoot(f), m.mapName('legacy-archive'), m.mapName('experiments'));
  const rel = path.posix.join('example-experiment', 'sub', 'notes.jsonl');
  const archiveEntry = { src: experimentsSrc, dst: dstDir, action: 'archive' };
  const archiveValue = path.join(dstDir, ...rel.split('/'));

  // (a) The SOURCE file was gone BEFORE the copy: neither the source nor the archive destination exists.
  const dstPathA = targetCellDb('archive-absent.db', f, [archiveValue]);
  const outcome = checkCarriedPaths({
    fromHome: f.machineHome,
    toHome: f.toHome,
    brand: BRAND,
    classes: PATH_CLASSES,
    dbs: [{ file: 'core.db', target: 'core.db', dstPath: dstPathA }],
    fileEntries: [archiveEntry],
  });
  assert.equal(outcome.ok, true, JSON.stringify(outcome.refusals));
  assert.deepEqual(outcome.refusals, []);
  assert.equal(outcome.code, null);
  assert.equal(outcome.counts.missing, 0, 'a cell whose source was gone is not refused');
  assert.equal(outcome.counts.absentInSource, 1, 'it is counted absent_in_source');
  assert.equal(outcome.counts.archived || 0, 0, 'it is NOT counted archived');
  assert.equal(outcome.line, 'carried_paths checked=0 foreign=0 missing=0 absent_in_source=1 skipped_in_plan=0 archived=0');

  // (b) The SOURCE file DOES exist but the archive destination is missing: still a real refusal.
  fs.mkdirSync(path.dirname(path.join(experimentsSrc, ...rel.split('/'))), { recursive: true });
  fs.writeFileSync(path.join(experimentsSrc, ...rel.split('/')), '{}\n');
  const dstPathB = targetCellDb('archive-missing.db', f, [archiveValue]);
  const refused = checkCarriedPaths({
    fromHome: f.machineHome,
    toHome: f.toHome,
    brand: BRAND,
    classes: PATH_CLASSES,
    dbs: [{ file: 'core.db', target: 'core.db', dstPath: dstPathB }],
    fileEntries: [archiveEntry],
  });
  assert.equal(refused.ok, false, 'a source file that existed but did not land still refuses');
  assert.equal(refused.code, 'carried_path_missing');
  assert.equal(refused.counts.missing, 1);
  assert.equal(refused.counts.absentInSource, 0);
  assert.match(refused.refusals.join('\n'), /carried_path_missing: 1 migrated path cell\(s\)/);
});

// ── (6) a file created AFTER the file census is counted, never refused (`appearedAfterCensus`) ─────
//
// A live service writes files into a carried directory WHILE the pass runs (the content-addressed
// transcript archive: `<data>/transcript-archive/<kind>/<xx>/<sha>.zst`), so a DB row reaches the
// snapshot but the copy pass never saw the file. The run's own files manifest records what it copied;
// a source path the manifest never recorded was created AFTER the file census. Refusing it would orphan
// a sound run: the next sync pass carries the newer file,
// and at the switch the source is quiesced, so nothing appears after the census.
test('a carried cell whose source appeared after the file census is counted, never refused', (t) => {
  const f = fixture(t);
  // A carried directory (a `copy` plan entry) holding ONE file that appears AFTER the census, named by
  // a path cell. Nothing is written at the target-side spelling: the copy never saw the file.
  const lateDir = path.join(f.sourceRoot, 'late-dir');
  fs.mkdirSync(lateDir, { recursive: true });
  const lateFile = path.join(lateDir, 'late-notes.jsonl');
  fs.writeFileSync(lateFile, '{}\n');
  const value = path.join(targetRoot(f), 'late-dir', 'late-notes.jsonl');
  const dstPath = targetCellDb('late-core.db', f, [value]);
  const base = {
    fromHome: f.machineHome,
    toHome: f.toHome,
    brand: BRAND,
    classes: PATH_CLASSES,
    dbs: [{ file: 'core.db', target: 'core.db', dstPath }],
    fileEntries: [{ src: lateDir, action: 'copy' }],
  };

  // The instant the file was born, off the filesystem itself, so the two census stamps below are fixed
  // numbers relative to it (a whole second either side -- no reliance on mtime granularity).
  const bornMs = fs.statSync(lateFile).mtimeMs;
  const censusBefore = bornMs - 1000; // a census taken BEFORE the file existed
  const censusAfter = bornMs + 1000; // a census taken AFTER the file was already there

  // (a) The manifest never recorded the source, and the census predates the file: counted
  // `appeared_after_census`, no refusal, and the line gains the new field at its very END (only when
  // non-zero, so the clean-run line is unchanged).
  const appeared = checkCarriedPaths({ ...base, carriedSources: new Set(), censusAt: censusBefore });
  assert.equal(appeared.ok, true, JSON.stringify(appeared.refusals));
  assert.deepEqual(appeared.refusals, []);
  assert.equal(appeared.code, null);
  assert.deepEqual(appeared.counts, { checked: 0, foreign: 0, missing: 0, absentInSource: 0, skippedInPlan: 0, appearedAfterCensus: 1 });
  assert.equal(appeared.line, 'carried_paths checked=0 foreign=0 missing=0 absent_in_source=0 skipped_in_plan=0 archived=0 appeared_after_census=1');

  // (b) The manifest DID record the source (a real carry whose target went missing): still refuses,
  // whatever the clock says.
  const held = checkCarriedPaths({ ...base, carriedSources: new Set([lateFile]), censusAt: censusBefore });
  assert.equal(held.ok, false, 'a source the manifest recorded is a real orphan');
  assert.equal(held.code, 'carried_path_missing');
  assert.equal(held.counts.missing, 1);
  assert.equal(held.counts.appearedAfterCensus || 0, 0);
  // The refusal still names column and count only -- the line keeps its pre-existing shape at zero.
  assert.equal(held.line, 'carried_paths checked=0 foreign=0 missing=1 absent_in_source=0 skipped_in_plan=0 archived=0');
  assert.equal(held.refusals.join('\n').includes('late-notes.jsonl'), false);

  // (c) No `carriedSources` at all (older callers, the existing tests): today's rule, byte for byte.
  const today = checkCarriedPaths({ ...base, censusAt: censusBefore });
  assert.equal(today.ok, false);
  assert.equal(today.counts.missing, 1);
  assert.equal(today.counts.appearedAfterCensus || 0, 0);

  // (e) The census was taken AFTER the file was already on disk: the walk could have seen it, so it is
  // a real orphan -- the copy wrote it under a different name and the run must refuse. A copy entry
  // records no `src`, so the manifest set alone cannot tell this apart from (a); the TIME does.
  const orphan = checkCarriedPaths({ ...base, carriedSources: new Set(), censusAt: censusAfter });
  assert.equal(orphan.ok, false, 'a source the census could have seen is an orphan, never excused');
  assert.equal(orphan.code, 'carried_path_missing');
  assert.equal(orphan.counts.missing, 1);
  assert.equal(orphan.counts.appearedAfterCensus || 0, 0);
  assert.equal(orphan.line, 'carried_paths checked=0 foreign=0 missing=1 absent_in_source=0 skipped_in_plan=0 archived=0');

  // (f) A manifest set with no clock to compare against: no census, no excuse -- refuses. (Also a
  // non-finite stamp, and a source the stat cannot read: each refuses rather than passing silently.)
  const noClock = checkCarriedPaths({ ...base, carriedSources: new Set() });
  assert.equal(noClock.ok, false, 'a manifest set without a census stamp cannot excuse a missing target');
  assert.equal(noClock.counts.missing, 1);
  assert.equal(noClock.counts.appearedAfterCensus || 0, 0);
  const nanClock = checkCarriedPaths({ ...base, carriedSources: new Set(), censusAt: Number.NaN });
  assert.equal(nanClock.ok, false);
  assert.equal(nanClock.counts.missing, 1);
  const unreadable = checkCarriedPaths({ ...base, fs: { ...fs, statSync: () => { throw new Error('EACCES'); } }, carriedSources: new Set(), censusAt: censusBefore });
  assert.equal(unreadable.ok, false, 'a source that cannot be stat-ed is not excused');
  assert.equal(unreadable.counts.missing, 1);

  // Unlisted shapes: a Set holding a DIFFERENT source does not excuse this one, and a non-Set value is
  // not the census signal at all (the guard reads only a real `Set`, as `files-manifest.js` passes it).
  const other = checkCarriedPaths({ ...base, carriedSources: new Set([path.join(f.sourceRoot, 'other', 'file.jsonl')]), censusAt: censusBefore });
  assert.equal(other.ok, true);
  assert.equal(other.counts.appearedAfterCensus, 1);
  const notASet = checkCarriedPaths({ ...base, carriedSources: [lateFile], censusAt: censusBefore });
  assert.equal(notASet.ok, false, 'only a Set is the manifest signal');
  assert.equal(notASet.counts.appearedAfterCensus || 0, 0);

  // The ARCHIVE branch never reaches the new input: a cell carried to its archive destination is still
  // `archived` (not diverted into `appeared_after_census`), even with a Set in hand.
  const archiveSrc = path.join(f.sourceRoot, 'experiments');
  // The archive area's own name as the run brands it, read off the maps (never a literal).
  const archiveDst = path.join(targetRoot(f), mapsFor(f).mapName('legacy-archive'), 'experiments');
  const archiveFile = path.join(archiveDst, 'proj', 'notes.jsonl');
  fs.mkdirSync(path.dirname(path.join(archiveSrc, 'proj', 'notes.jsonl')), { recursive: true });
  fs.writeFileSync(path.join(archiveSrc, 'proj', 'notes.jsonl'), '{}\n');
  fs.mkdirSync(path.dirname(archiveFile), { recursive: true });
  fs.writeFileSync(archiveFile, '{}\n');
  const archiveDb = targetCellDb('archive-set.db', f, [archiveFile]);
  const archived = checkCarriedPaths({
    fromHome: f.machineHome,
    toHome: f.toHome,
    brand: BRAND,
    classes: PATH_CLASSES,
    dbs: [{ file: 'core.db', target: 'core.db', dstPath: archiveDb }],
    fileEntries: [{ src: archiveSrc, dst: archiveDst, action: 'archive' }],
    carriedSources: new Set(),
  });
  assert.equal(archived.ok, true, JSON.stringify(archived.refusals));
  assert.equal(archived.counts.archived, 1);
  assert.equal(archived.counts.appearedAfterCensus || 0, 0);
});

test('runVerifyFilesStep passes the manifest-recorded sources so an after-census file is counted', async (t) => {
  const f = fixture(t);
  const m = mapsFor(f);
  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  // The census this run took: the plan is computed BEFORE the late file exists, so the plan covers it
  // only through the carried directory, and the run's manifest records it not at all.
  const filePlan = planFiles({ fromHome: f.machineHome, toHome: f.toHome, classes: renamedFiles(m), maps: m });
  const lateName = 'late-notes.jsonl';
  const lateSource = path.join(f.sessionsDir, lateName);
  fs.writeFileSync(lateSource, '{}\n');
  // Stamp it a whole second after the census the plan took (no reliance on mtime granularity): the file
  // was born while the pass ran, so the guard must count it, not refuse it.
  const lateStamp = (filePlan.censusAt + 1000) / 1000;
  fs.utimesSync(lateSource, lateStamp, lateStamp);
  const value = path.join(targetSessionsDir(f), lateName);
  assert.equal(fs.existsSync(value), false, 'nothing was carried to the target-side name');
  const dstPath = targetCellDb('late-step.db', f, [value]);
  const classes = { dbs: { 'late.db': { tables: { agent_sessions: { agent_session_id: 'semantic', jsonl_path: 'path' } } } } };
  const outcome = runVerifyFilesStep({
    targetRoot: targetRoot(f),
    srcRoot: f.sourceRoot,
    maps: m,
    carriedPaths: {
      fromHome: f.machineHome,
      toHome: f.toHome,
      brand: BRAND,
      classes,
      fileEntries: filePlan.entries,
      censusAt: filePlan.censusAt,
      dbs: [{ file: 'late.db', target: 'late.db', dstPath }],
    },
  });
  // The step read the manifest once and built the source set from it: the unrecorded late file is
  // counted, and the run does NOT refuse -- which is the whole point of the change.
  assert.equal(outcome.ok, true, JSON.stringify(outcome.mismatches));
  assert.equal(outcome.carriedPaths.appearedAfterCensus, 1);
  assert.equal(outcome.carriedPaths.missing, 0);

  // No manifest at all (nothing the run recorded): the new input is NULL, never an empty Set, so the
  // guard keeps today's rule and the missing target still refuses. The manifest-less mismatch is
  // verifyFiles' own, so the refusal is checked on the guard's counts.
  const noManifest = runVerifyFilesStep({
    targetRoot: path.join(f.base, 'no-manifest-target'),
    srcRoot: f.sourceRoot,
    maps: m,
    carriedPaths: {
      fromHome: f.machineHome,
      toHome: f.toHome,
      brand: BRAND,
      classes,
      fileEntries: filePlan.entries,
      dbs: [{ file: 'late.db', target: 'late.db', dstPath }],
    },
  });
  assert.equal(noManifest.ok, false);
  assert.match(noManifest.mismatches.join('\n'), /no files-manifest\.json/);
  assert.equal(noManifest.carriedPaths.missing, 1);
  assert.equal(noManifest.carriedPaths.appearedAfterCensus || 0, 0);
});

// A COPY-action manifest entry records only the target-relative `rel`, never a `src` (files.js
// `recordCopy`), so the guard's `carriedSources` cannot hold it. That must NOT turn a vanished carried
// copy into a silent pass: verify-files names the manifest entry whose target is gone, and the run
// still refuses. This is the "a source path that IS in the manifest still refuses" side of the rule,
// read on the manifest the run really wrote rather than a hand-built one.
test('a COPY-action target that went missing still fails the run, though the guard counts it', async (t) => {
  const f = fixture(t);
  const m = mapsFor(f);
  // A content-addressed shard under the carried `transcript-archive` dir (a `copy` class), planned and
  // copied like the rest of that tree.
  const shardRel = path.posix.join('data', 'transcript-archive', 'claude', 'ab', `${'ab'.repeat(32)}.zst`);
  const shardSrc = path.join(f.sourceRoot, ...shardRel.split('/'));
  fs.mkdirSync(path.dirname(shardSrc), { recursive: true });
  fs.writeFileSync(shardSrc, 'zst-bytes\n');
  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  const filePlan = planFiles({ fromHome: f.machineHome, toHome: f.toHome, classes: renamedFiles(m), maps: m });
  // The shard was written BEFORE this census; stamp it a second after, as the live service that wrote it
  // mid-pass would, so this test keeps reading the "guard counts it, yet verify-files still refuses" side.
  const shardStamp = (filePlan.censusAt + 1000) / 1000;
  fs.utimesSync(shardSrc, shardStamp, shardStamp);

  const manifest = readManifest(targetRoot(f));
  const entry = manifest.entries.find((e) => e.rel === shardRel);
  assert.ok(entry, `the copy pass recorded the shard (saw ${manifest.entries.map((e) => e.rel).join(', ')})`);
  assert.equal(entry.action, 'copy');
  assert.equal(typeof entry.src, 'undefined', 'a copy entry records no `src`');

  // The carried copy is gone from the target after the run (a target that went missing).
  const shardTarget = path.join(targetRoot(f), ...shardRel.split('/'));
  fs.rmSync(shardTarget);
  // A migrated row names it: the guard counts it `appeared_after_census` (its source is in no manifest
  // entry's `src`)...
  const dstPath = targetCellDb('copy-core.db', f, [shardTarget]);
  const classes = { dbs: { 'copy.db': { tables: { agent_sessions: { agent_session_id: 'semantic', jsonl_path: 'path' } } } } };
  const outcome = runVerifyFilesStep({
    targetRoot: targetRoot(f),
    srcRoot: f.sourceRoot,
    maps: m,
    carriedPaths: {
      fromHome: f.machineHome,
      toHome: f.toHome,
      brand: BRAND,
      classes,
      fileEntries: filePlan.entries,
      censusAt: filePlan.censusAt,
      dbs: [{ file: 'copy.db', target: 'copy.db', dstPath }],
    },
  });
  // ...and the run STILL refuses, because verify-files names the manifest entry whose target is gone.
  assert.equal(outcome.ok, false, 'a copy entry whose target vanished must still fail the run');
  assert.equal(outcome.carriedPaths.appearedAfterCensus, 1);
  assert.match(outcome.mismatches.join('\n'), /transcript-archive.*: missing from the target/);
});
