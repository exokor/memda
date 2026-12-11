'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// ONE SESSIONS DIRECTORY: the migrated home keeps its transcripts in ONE directory, and every stored
// path follows the file.
//
// The measured defect this change closes: a real legacy home keeps transcripts in THREE
// directories -- `<home>/sessions` (the only one CTM's `defaultSessionsDir` computes with no pin),
// `<home>/live-data/sessions` (the split layout's pin) and `<home>/data/sessions` (the agent's own
// root) -- and the migrator carried each one WHERE IT WAS. The new install sets no pin, so the
// transcripts under the two latter directories were invisible to the user's session list after the
// switch (`packages/installer/lib/migrate/sessions-consolidate.js` has the full reading).
//
// What THIS file pins (the move and the stored paths; the clash classes and the `.jsonl.bak` twin rule
// live in `migrate-sessions-consolidate.test.js`, on the shared fixture in
// `fixtures/sessions-consolidate-helpers.js`):
//
//   (1) THE MOVE. Every regular file under `<home>/live-data/sessions/**` and `<home>/data/sessions/**`
//       is carried to `<target home>/sessions/<its relative path>` (the relative subpath is kept: the
//       per-project `<slug>/<id>.jsonl` family survives), with the class it has today -- a `*.jsonl`
//       name through the `session-meta-jsonl` transform, every other name as a byte copy. Deep files
//       included (depth 2 and 3), in BOTH layouts (flat: the data dir is `<home>/data`; split: the
//       legacy unit pins `CTM_DATA_DIR`/`MEMDA_DATA_DIR` to `<home>/live-data`) and in both brand
//       pairs (tools' identity pair and the export's `memda` -> `memda`). The depth gap under
//       `<home>/sessions` -- whose manifest glob `sessions/*.jsonl` is the single-directory form and
//       therefore never claimed a `*.jsonl` below its top level -- is closed too.
//   (2) THE OLD DIRECTORIES COME OUT EMPTY. Nothing of the family is left under the target's
//       `live-data/sessions` or `data/sessions` (the directories themselves may exist: the copy class
//       recreates the tree it was handed), and a non-transcript `live-data/` file is untouched.
//   (3) THE STORED PATHS FOLLOW. Both `path`-class columns that name a transcript (`core.db
//       agent_sessions.jsonl_path`, `task-manager.db transcript_files.jsonl_path`) and a path cell
//       that names the directory (`core.db ctm_sessions.project_path`) are rewritten to the moved
//       destination, and the file they name EXISTS. The verifier accepts them (no false refusal) and
//       still refuses a residual cell that names the old directory.
//   (4) THE GUARD. The carried-path guard judges a remapped cell against the MOVED file (checked, not
//       missing), and the run summary carries the `sessions clashes:` measurement line plus the
//       `sessions consolidated:` line.
//
// Every name is DERIVED from brand.js (LEGACY/CURRENT, renameSpelling) and every id is INVENTED: no
// brand literal, home path or real session id appears here. Safety: the fixtures are SYNTHETIC, under
// fs.mkdtempSync(os.tmpdir()) and asserted to be there before the first write; no real data home
// (~/.memda, ~/.memda, ~/.local/state/ctm-memda, ~/.cache/ctm-memda*), no ~/.claude, no ~/.codex, no
// service, no port and no network is touched.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate, formatMigrate } = require('../lib/migrate');
const { verifyDataDir } = require('../lib/migrate/verify');
const { createMaps } = require('../lib/migrate/maps');
const {
  planSessionsConsolidation, formatSessionsConsolidated, sessionsPathPairs, sessionsSourceCandidates,
  SESSIONS_DIR_NAME, LIVE_DATA_DIR_NAME, DATA_DIR_NAME,
} = require('../lib/migrate/sessions-consolidate');
const { CURRENT, LEGACY } = require('../lib/brand');
const {
  fixture, applyOptions, targetRoot, targetSessionsDir, movedRel, readColumn, jsonlUnder, renamedColumns,
  lineOf, slugOf, U, PREFIX, SLUG, PROJECT_ENTRY, HOME_DIR_NAME, BRANDS, CLASH_ARCHIVE_DIR,
} = require('./fixtures/sessions-consolidate-helpers');

// ── (1)+(2) the move, in both layouts and both brand pairs ────────────────────────────────────────

for (const layout of ['flat', 'split']) {
  for (const { label, brand } of BRANDS) {
    test(`the carried transcripts are consolidated into <home>/sessions (${layout} layout, ${label} brand)`, async (t) => {
      const f = fixture(t, { layout });
      const result = await runMigrate(applyOptions(f, { brand }));
      assert.notEqual(result.exitCode, 3, `an internal error: ${result.error && result.error.message}`);
      assert.equal(result.exitCode, 0, result.refusals.join('\n'));
      assert.equal(result.verify.ok, true, JSON.stringify(result.refusals));

      // (1) every moved source file is at <target home>/sessions/<its relative path under its sessions
      // dir>, with the transform applied: the record's identifier fields move with the brand.
      const moved = {
        [path.join(SESSIONS_DIR_NAME, `${PREFIX}${U[5]}.jsonl`)]: f.files.liveTop,
        [path.join(SESSIONS_DIR_NAME, 'proj-l', `${U[6]}.jsonl`)]: f.files.liveDeep2,
        [path.join(SESSIONS_DIR_NAME, 'proj-l', 'deep', `${U[7]}.jsonl`)]: f.files.liveDeep3,
        [path.join(SESSIONS_DIR_NAME, `${U[8]}.jsonl.bak`)]: f.files.liveBak,
        [path.join(SESSIONS_DIR_NAME, `${PREFIX}${U[9]}.jsonl`)]: f.files.dataTop,
        [path.join(SESSIONS_DIR_NAME, 'proj-d', `${U[10]}.jsonl`)]: f.files.dataDeep2,
        [path.join(SESSIONS_DIR_NAME, 'proj-d', 'deep', `${U[11]}.jsonl`)]: f.files.dataDeep3,
        [path.join(SESSIONS_DIR_NAME, 'notes.txt')]: f.files.dataNotes,
      };
      for (const [rel, source] of Object.entries(moved)) {
        const landed = path.join(targetRoot(f), rel);
        assert.ok(fs.existsSync(landed), `${movedRel(f, source)} -> ${rel} (missing)`);
        if (rel.endsWith('.jsonl')) {
          const first = JSON.parse(fs.readFileSync(landed, 'utf8').split('\n')[0]);
          assert.equal(first.provider, slugOf(brand), `${rel} carries the current provider tag`);
          assert.equal(first.version, `${slugOf(brand)}-jsonl-v1`, `${rel} carries the current version tag`);
          assert.equal(first.sessionId, JSON.parse(fs.readFileSync(source, 'utf8').split('\n')[0]).sessionId, `${rel} keeps the id field`);
        } else {
          assert.equal(fs.readFileSync(landed, 'utf8'), fs.readFileSync(source, 'utf8'), `${rel} is a byte copy`);
        }
        assert.equal(fs.existsSync(source), true, 'the source file is only read');
      }
      assert.equal(fs.readFileSync(path.join(targetRoot(f), SESSIONS_DIR_NAME, 'notes.txt'), 'utf8'), 'carried bytes\n');

      // The family's other two directories hold no transcript any more (they may exist: the copy class
      // recreates the tree it was handed, minus the files this step claimed).
      for (const dir of [LIVE_DATA_DIR_NAME, DATA_DIR_NAME]) {
        assert.deepEqual(jsonlUnder(path.join(targetRoot(f), dir, SESSIONS_DIR_NAME)) || [], [], `${dir}/sessions holds no *.jsonl`);
      }
      // ... and a non-transcript `live-data/` file: with the pin naming `<home>/live-data` (split) it is
      // ADOPTED into `<target>/data/` byte for byte (nothing is left under `<target>/live-data/`
      // where the new build never looks); with no pin onto live-data (flat) it keeps its copy class and
      // its old place, exactly as before.
      const otherDst = layout === 'split'
        ? path.join(targetRoot(f), DATA_DIR_NAME, 'other.txt')
        : path.join(targetRoot(f), LIVE_DATA_DIR_NAME, 'other.txt');
      assert.equal(fs.readFileSync(otherDst, 'utf8'), 'not a transcript\n');

      // The depth gap: `<home>/sessions` below its top level is transformed too (it rode the parent's
      // copy before this change) -- including the brand's own project-entry directory, whose NAME moves
      // with the brand exactly as it does inside a copied directory.
      const projectEntryDst = path.join(targetSessionsDir(f), PROJECT_ENTRY.replace(SLUG, slugOf(brand)), `${U[4]}.jsonl`);
      const depthGap = [
        [path.join(f.sessionsDir, 'proj-a', `${U[2]}.jsonl`), path.join(targetSessionsDir(f), 'proj-a', `${U[2]}.jsonl`)],
        [path.join(f.sessionsDir, 'proj-a', 'deep', `${U[3]}.jsonl`), path.join(targetSessionsDir(f), 'proj-a', 'deep', `${U[3]}.jsonl`)],
        [path.join(f.sessionsDir, PROJECT_ENTRY, `${U[4]}.jsonl`), projectEntryDst],
      ];
      for (const [source, landed] of depthGap) {
        assert.ok(fs.existsSync(landed), `${movedRel(f, source)} is carried at the target sessions dir`);
        const line = JSON.parse(fs.readFileSync(landed, 'utf8').split('\n')[0]);
        assert.equal(line.provider, slugOf(brand), `${movedRel(f, source)} is transformed`);
        assert.equal(fs.existsSync(source), true, 'the source file is only read');
      }
      // A non-transcript file of `<home>/sessions` keeps riding the directory copy, in place.
      assert.equal(fs.readFileSync(path.join(targetSessionsDir(f), 'proj-a', 'note.txt'), 'utf8'), 'owner text\n');

      // (3) the stored paths follow the files, in both databases and both path cells.
      const core = path.join(targetRoot(f), HOME_DIR_NAME, 'core.db');
      const tm = path.join(targetRoot(f), HOME_DIR_NAME, 'task-manager.db');
      const agentPaths = readColumn(core, 'agent_sessions', 'jsonl_path');
      const transcriptPaths = readColumn(tm, 'transcript_files', 'jsonl_path');
      assert.deepEqual(agentPaths, transcriptPaths, 'both path columns agree, row for row');
      for (const [index, value] of agentPaths.entries()) {
        assert.ok(!value.startsWith(f.sourceRoot), 'no legacy path survives');
        assert.ok(value.startsWith(`${targetSessionsDir(f)}${path.sep}`), `the cell names a file under the consolidated dir: ${value}`);
        assert.ok(fs.existsSync(value), `the migrated cell must resolve: ${value}`);
        // The file the cell names is the MOVED transcript: it holds the same session id as the source
        // file and the transform has been applied to it.
        const at = JSON.parse(fs.readFileSync(value, 'utf8').split('\n')[0]);
        const from = JSON.parse(fs.readFileSync(f.covered[index], 'utf8').split('\n')[0]);
        assert.equal(at.sessionId, from.sessionId, `the cell names the same session: ${value}`);
        assert.equal(at.provider, slugOf(brand), `the cell names the transformed file: ${value}`);
        assert.notEqual(value, f.covered[index], 'the cell names the moved path, not the old one');
      }
      const projects = readColumn(core, 'ctm_sessions', 'project_path').sort();
      assert.deepEqual(projects, [
        path.join(targetSessionsDir(f), 'proj-a'),
        path.join(targetSessionsDir(f), 'proj-d'),
        path.join(targetSessionsDir(f), 'proj-l'),
      ].sort(), 'a path cell naming the directory itself is consolidated too');
      for (const dir of projects) assert.ok(fs.statSync(dir).isDirectory(), `the project dir exists: ${dir}`);

      // (4) the two summary lines and the guard's count line, verbatim (counts and directory names
      // only, never a file name). The clash line is printed on a clean run too, zeros included.
      assert.deepEqual(result.files.sessions, {
        moved: 8, fromLiveData: 4, fromData: 4, identical: 0, prefix: 0, divergent: 0, archived: 0, divergentPaths: [], divergentByDir: [], refusals: [],
      });
      assert.deepEqual(formatSessionsConsolidated(result), [
        '  sessions clashes: identical=0 prefix=0 divergent=0',
        '  sessions index rows: folded=0 rewritten_shorter=0 refused=0',
        // The fixture's own `<U[8]>.jsonl.bak` (content, no plain log) is restored at apply.
        '  sessions bak restored=1 ambiguous=0',
        '  sessions consolidated: moved=8 from live-data/sessions=4 data/sessions=4',
      ]);
      assert.match(formatMigrate(result), /^ {2}sessions clashes: identical=0 prefix=0 divergent=0$/m);
      assert.match(formatMigrate(result), /^ {2}sessions index rows: folded=0 rewritten_shorter=0 refused=0$/m);
      assert.match(formatMigrate(result), /^ {2}sessions bak restored=1 ambiguous=0$/m);
      assert.match(formatMigrate(result), /^ {2}sessions consolidated: moved=8 from live-data\/sessions=4 data\/sessions=4$/m);
      assert.deepEqual(result.filesVerify.carriedPaths, { checked: 15, foreign: 0, missing: 0, absentInSource: 0, skippedInPlan: 0 });
      assert.match(formatMigrate(result), /carried_paths checked=15 foreign=0 missing=0 absent_in_source=0 skipped_in_plan=0 archived=0/);
      // Nothing was archived for a clash this home does not have.
      assert.equal(fs.existsSync(path.join(targetRoot(f), 'legacy-archive', CLASH_ARCHIVE_DIR)), false);

      // `<home>/sessions` IS what the product computes with no pin. packages/shared/memda-sessions-dir.js:13-27
      // `defaultSessionsDir` with MEMDA_SESSIONS_DIR, MEMDA_DEV_DIR and MEMDA_DATA_DIR all unset falls
      // through to `path.join(os.homedir(), '.memda', 'sessions')` (:27) -- the target HOME's own
      // `<current home dir>/sessions`. Restated here (the installer test cannot require the product
      // tree in the export layout) and pinned against the run's own target.
      assert.equal(targetSessionsDir(f), path.join(f.toHome, CURRENT.homeDirName, SESSIONS_DIR_NAME), 'the target dir is the no-pin computed one');
      assert.equal(path.basename(targetSessionsDir(f)), 'sessions');
      const pins = ['MEMDA_SESSIONS_DIR', 'MEMDA_DEV_DIR', LEGACY.brainDataDirEnv].filter((name) => process.env[name]);
      assert.deepEqual(pins, [], 'no sessions-dir pin is set in the test environment');
    });
  }
}

// ── the pinned data dir (the split layout) ────────────────────────────────────────────────────────
//
// With the legacy unit pinning `CTM_DATA_DIR=<home>/live-data`,
// are the databases the pin put there migrated by the DB step with their path cells rewritten, or only
// byte-snapshotted by the file plan? A database the pin put under `<home>/live-data` is now planned as
// its own `db` entry (files.js `pinnedDataDirPlan`, told the layout's data dir by index.js), excluded
// from the parent `live-data` copy, so the engine migrates it to `<target>/data/<mapped name>` like any
// other and its `jsonl_path` cell is rewritten onto the consolidated transcript. Both layouts and both
// brand pairs, so a flat home (where the pin names the default `<home>/data`) is unchanged.

for (const layout of ['flat', 'split']) {
  for (const { label, brand } of BRANDS) {
    test(`a database in the layout's data dir has its jsonl_path cell consolidated (${layout} layout, ${label} brand)`, async (t) => {
      const f = fixture(t, { layout, dbInDataDir: true });
      // SAFETY: the fixture is under os.tmpdir(), and the pinned dir is the fixture's own live-data.
      assert.equal(f.dbDir, f.dataDir, 'the databases are seeded in the layout data dir');
      const result = await runMigrate(applyOptions(f, { brand }));
      assert.equal(result.exitCode, 0, result.refusals.join('\n'));
      assert.equal(result.verify.ok, true, JSON.stringify(result.refusals));

      // The consolidated transcript is where it should be.
      const expected = path.join(targetSessionsDir(f), `${PREFIX}${U[5]}.jsonl`);
      assert.equal(fs.existsSync(expected), true, 'the transcript is consolidated into <target home>/sessions');

      // BOTH databases are MIGRATED into `<target home>/data` under their current names, and their cells
      // name the consolidated path -- never a legacy source path.
      const core = path.join(targetRoot(f), HOME_DIR_NAME, 'core.db');
      const tm = path.join(targetRoot(f), HOME_DIR_NAME, 'task-manager.db');
      for (const file of [core, tm]) assert.ok(fs.existsSync(file), `the run migrated ${path.basename(file)}`);
      const cells = [...readColumn(core, 'agent_sessions', 'jsonl_path'), ...readColumn(tm, 'transcript_files', 'jsonl_path')];
      assert.ok(cells.length > 0, 'the migrated databases hold rows');
      assert.ok(cells.includes(expected), `a migrated cell names the consolidated path (saw ${JSON.stringify(cells)})`);
      for (const value of cells) {
        assert.equal(value.startsWith(f.sourceRoot), false, `no migrated cell names the legacy home: ${value}`);
        assert.ok(fs.existsSync(value), `every migrated cell resolves: ${value}`);
        assert.ok(value.startsWith(`${targetSessionsDir(f)}${path.sep}`), `the cell names a file under the consolidated dir: ${value}`);
      }
      // NOTHING is byte-snapshotted beside them: no copy of either database under `<target>/live-data`.
      for (const name of ['core.db', 'task-manager.db']) {
        assert.equal(fs.existsSync(path.join(targetRoot(f), LIVE_DATA_DIR_NAME, name)), false, `no byte snapshot of ${name} under <target>/${LIVE_DATA_DIR_NAME}`);
      }
    });
  }
}

// ── the dry run ───────────────────────────────────────────────────────────────────────────────────

test('a dry run plans the same moves and writes nothing under the target', async (t) => {
  const f = fixture(t);
  const result = await runMigrate(applyOptions(f, { extra: { dryRun: true } }));
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.dryRun, true);
  assert.deepEqual(result.files.sessions, {
    moved: 8, fromLiveData: 4, fromData: 4, identical: 0, prefix: 0, divergent: 0, archived: 0, divergentPaths: [], divergentByDir: [], refusals: [],
  });
  assert.match(formatMigrate(result), /^ {2}sessions consolidated: moved=8 from live-data\/sessions=4 data\/sessions=4$/m);
  assert.equal(fs.existsSync(path.join(targetRoot(f), SESSIONS_DIR_NAME)), false, 'a dry run writes no sessions tree');
  assert.equal(fs.existsSync(path.join(targetRoot(f), HOME_DIR_NAME, 'core.db')), false, 'a dry run writes no database');
});

// ── the verifier: the remap is accepted, a residual old-directory cell is not ─────────────────────

test('the verifier accepts the consolidated cells and still catches a residual old-directory value', async (t) => {
  const f = fixture(t);
  const apply = applyOptions(f);
  const result = await runMigrate(apply);
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.verify.ok, true, JSON.stringify(result.refusals));

  const m = createMaps({ legacy: LEGACY, current: CURRENT, fromHome: f.machineHome, toHome: f.toHome });
  const verifyArgs = {
    fromDataDir: f.dataDir,
    toDataDir: path.join(targetRoot(f), HOME_DIR_NAME),
    fromHome: f.machineHome,
    toHome: f.toHome,
    classes: renamedColumns(m),
    brand: { legacy: LEGACY, current: CURRENT },
    fs,
  };
  // A target the run wrote verifies clean: the verifier's own path map makes the same move.
  assert.equal(verifyDataDir(verifyArgs).ok, true, JSON.stringify(verifyDataDir(verifyArgs).dbs.map((db) => db.mismatches)));

  // The residual: a cell still naming the OLD directory (what a missed rewrite looks like) is a
  // mismatch, not a pass -- the migrated value must be the consolidated one, and the file it names
  // must exist.
  const core = path.join(verifyArgs.toDataDir, 'core.db');
  const db = new DatabaseSync(core);
  const first = db.prepare('SELECT jsonl_path AS v FROM agent_sessions ORDER BY rowid LIMIT 1').get().v;
  db.prepare('UPDATE agent_sessions SET jsonl_path = ? WHERE jsonl_path = ?')
    .run(path.join(targetRoot(f), LIVE_DATA_DIR_NAME, SESSIONS_DIR_NAME, path.basename(first)), first);
  db.close();
  const after = verifyDataDir(verifyArgs);
  assert.equal(after.ok, false, 'a residual old-directory value must be refused');
  assert.ok(after.dbs.some((entry) => entry.mismatches.some((line) => line.column === 'jsonl_path')), JSON.stringify(after.dbs.map((e) => e.mismatches)).slice(0, 400));
});

// ── the module's own seams, in isolation ──────────────────────────────────────────────────────────

test('the path pairs and the guard candidates name the moved directories, never a file', () => {
  const fromHome = path.join('/home', 'example');
  const toHome = path.join('/home', 'example-target');
  const pairs = sessionsPathPairs({ fromHome, toHome, legacy: LEGACY, current: CURRENT });
  assert.equal(pairs.length, 4, 'two directories x the absolute and the ~ spelling');
  const apply = (text) => {
    let out = text;
    for (const [re, to] of pairs) out = out.replace(re, to);
    return out;
  };
  const srcRoot = path.join(fromHome, LEGACY.homeDirName);
  const dstRoot = path.join(toHome, CURRENT.homeDirName);
  assert.equal(apply(path.join(srcRoot, LIVE_DATA_DIR_NAME, SESSIONS_DIR_NAME, 'a', 'b.jsonl')), path.join(dstRoot, SESSIONS_DIR_NAME, 'a', 'b.jsonl'));
  assert.equal(apply(path.join(srcRoot, DATA_DIR_NAME, SESSIONS_DIR_NAME, 'a.jsonl')), path.join(dstRoot, SESSIONS_DIR_NAME, 'a.jsonl'));
  // A directory whose name merely STARTS with the family name is not a match (path boundary): these
  // pairs alone leave it as it is.
  const archive = path.join(srcRoot, LIVE_DATA_DIR_NAME, 'sessions-archive', 'a.jsonl');
  assert.equal(apply(archive), archive);
  // `<home>/sessions` is not one of the pairs either: it keeps today's mapping.
  const kept = path.join(srcRoot, SESSIONS_DIR_NAME, 'a.jsonl');
  assert.equal(apply(kept), kept);

  // The guard's candidates: a target-side `sessions/` path has one per source directory, natural first.
  const candidates = sessionsSourceCandidates(srcRoot, `/${SESSIONS_DIR_NAME}/a/b.jsonl`);
  assert.deepEqual(candidates, [
    path.join(srcRoot, SESSIONS_DIR_NAME, 'a', 'b.jsonl'),
    path.join(srcRoot, LIVE_DATA_DIR_NAME, SESSIONS_DIR_NAME, 'a', 'b.jsonl'),
    path.join(srcRoot, DATA_DIR_NAME, SESSIONS_DIR_NAME, 'a', 'b.jsonl'),
  ]);
  assert.equal(sessionsSourceCandidates(srcRoot, `/${LIVE_DATA_DIR_NAME}/${SESSIONS_DIR_NAME}/a.jsonl`), null);
});

// ── the plan, without a staging dir ───────────────────────────────────────────────────────────────
//
// The plan classifies same-destination names at plan time; the clash CLASSES are pinned in the sibling
// file. This case pins that the plan runs and reports without a staging dir (`listPath` stays in
// memory) and that the clean tree plans every destination once.

test('the plan classifies without a staging dir too, and reports the list in memory', (t) => {
  const name = `${U[12]}.jsonl`;
  const f = fixture(t, {
    seeds: ({ sessionsDir, liveSessions, write: w }) => {
      w(path.join(sessionsDir, name), lineOf(name));
      w(path.join(liveSessions, name), lineOf('other-history'));
      return [];
    },
  });
  const maps = createMaps({ legacy: LEGACY, current: CURRENT, fromHome: f.machineHome, toHome: f.toHome });
  const plan = planSessionsConsolidation({ srcRoot: f.sourceRoot, dstRoot: targetRoot(f), maps });
  assert.equal(plan.summary.divergent, 1);
  assert.deepEqual(plan.summary.divergentPaths, [name], 'the list stays in memory for a caller with no staging dir');
  assert.equal(plan.summary.listPath, undefined);
  assert.deepEqual(plan.refusals, [], 'a divergent clash merges (longest carried, the rest archived): no refusal');
  // The clean tree's own plan (no clash) keeps every destination unique.
  const f2 = fixture(t);
  const maps2 = createMaps({ legacy: LEGACY, current: CURRENT, fromHome: f2.machineHome, toHome: f2.toHome });
  const plan2 = planSessionsConsolidation({ srcRoot: f2.sourceRoot, dstRoot: targetRoot(f2), maps: maps2 });
  assert.equal(plan2.summary.divergent, 0);
  const dests = plan2.entries.map((entry) => path.join('sessions', entry.name)).sort();
  assert.equal(new Set(dests).size, dests.length, 'no destination is planned twice');
  // The `*.jsonl.bak` (a non-`*.jsonl` name of the family) is carried, as a copy.
  assert.ok(plan2.entries.some((entry) => entry.name === `${U[8]}.jsonl.bak` && entry.action === 'copy'), 'the .bak rides as a copy');
});

// ── a session FILE name is an identity, kept verbatim under a brand-changing pair ─────────────────
//
// The measured defect (a live home, `migrate --sync --sandbox`): the stage target held
// `<target>/sessions/<current prefix>claude-compact-live-verify-1.jsonl` -- the FILE name brand-renamed
// -- while its siblings (`<name>.append-lock.sqlite`, `<name>.cursor.json`) kept their legacy-prefixed
// names and the stored cell (`conversation_session_cutover_v2.source_path`) still named the legacy
// spelling, so the carried-path guard refused `carried_path_missing` on every pass and at the switch.
// The brand map keeps a real `<prefix><uuid>` session id (maps.js KEEP) but rewrites a non-uuid name
// such as `<prefix>claude-...-1.jsonl`; a session file's name is an identity the product and the DB
// cells look up, so the move keeps it (sessions-consolidate.js `sessionsDestination`).
test('a session file whose name is not a uuid id keeps that name under a brand-changing pair', async (t) => {
  const brand = BRANDS.find(({ label }) => label === 'export').brand;
  const file = `${PREFIX}claude-some-test-1.jsonl`; // NON-uuid: the brand map rewrites this name
  const lock = `${file}.append-lock.sqlite`;
  const cursor = `${file}.cursor.json`;
  const f = fixture(t, {
    seeds: ({ liveSessions, write: w, transcriptLine: line }) => {
      w(path.join(liveSessions, lock), 'lock\n');
      w(path.join(liveSessions, cursor), '{"cursor":0}\n');
      // The row names the transcript in both path columns, and the record carries the non-uuid id: what
      // the product looks up is the FILE NAME, not a brand spelling.
      return [w(path.join(liveSessions, file), line(`${PREFIX}claude-some-test-1`))];
    },
  });
  const result = await runMigrate(applyOptions(f, { brand }));
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.verify.ok, true, JSON.stringify(result.refusals));

  // The name the brand map WOULD spell, and the name the target must hold: they differ, and the target
  // must hold the SOURCE spelling.
  const m = createMaps({ legacy: brand.legacy, current: brand.current, fromHome: f.machineHome, toHome: f.toHome });
  const renamed = m.mapName(file);
  assert.notEqual(renamed, file, 'this fixture must exercise a name the brand map rewrites');

  const landed = path.join(targetSessionsDir(f), file);
  assert.ok(fs.existsSync(landed), `the transcript keeps its own name: ${file}`);
  assert.equal(fs.existsSync(path.join(targetSessionsDir(f), renamed)), false, 'the brand-renamed name is never written');
  // The siblings keep their names too: the whole family is an identity, not a brand spelling.
  assert.ok(fs.existsSync(path.join(targetSessionsDir(f), lock)), 'the append-lock sibling keeps its name');
  assert.ok(fs.existsSync(path.join(targetSessionsDir(f), cursor)), 'the cursor sibling keeps its name');

  // The stored cell resolves to the carried file -- this is what the guard refused before the fix.
  const values = readColumn(path.join(targetRoot(f), HOME_DIR_NAME, 'core.db'), 'agent_sessions', 'jsonl_path');
  const named = values.filter((value) => path.basename(value) === file);
  assert.deepEqual(named, [landed], `a migrated cell names the carried transcript verbatim (${values.join(', ')})`);
  assert.equal(result.filesVerify.carriedPaths.missing, 0, 'the guard does not refuse the carried transcript');

  // A uuid-id file is unchanged: the kept `<prefix><uuid>.jsonl` name is the same before and after.
  assert.ok(fs.existsSync(path.join(targetSessionsDir(f), `${PREFIX}${U[5]}.jsonl`)), 'a uuid-id file keeps its name');
});

// The same rule for the one sessions dir the step does NOT move (`<home>/sessions`): files.js plans its
// top-level `*.jsonl` itself (nestedPlan's single-directory glob), which must keep the name too.
test('a top-level <home>/sessions file whose name is not a uuid id keeps that name under a brand-changing pair', async (t) => {
  const brand = BRANDS.find(({ label }) => label === 'export').brand;
  const file = `${PREFIX}claude-some-test-2.jsonl`;
  const f = fixture(t, {
    seeds: ({ sessionsDir, write: w, transcriptLine: line }) => [w(path.join(sessionsDir, file), line(`${PREFIX}claude-some-test-2`))],
  });
  const result = await runMigrate(applyOptions(f, { brand }));
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  const m = createMaps({ legacy: brand.legacy, current: brand.current, fromHome: f.machineHome, toHome: f.toHome });
  assert.notEqual(m.mapName(file), file, 'this fixture must exercise a name the brand map rewrites');
  assert.ok(fs.existsSync(path.join(targetSessionsDir(f), file)), `the transcript keeps its own name: ${file}`);
  assert.equal(fs.existsSync(path.join(targetSessionsDir(f), m.mapName(file))), false, 'the brand-renamed name is never written');
  assert.equal(result.filesVerify.carriedPaths.missing, 0, 'the guard does not refuse the carried transcript');
});

// THE BRAND-DIRECTORY CELL (a live home, a brand-changing pack): the transcript archive lays its
// files out by provider slug (`data/transcript-archive/<slug>/<xx>/<sha>.zst`), and the file step renames
// the brand's own provider dir with the brand (files/parts/02-is-inside.js `childName`). The path cell
// naming such a file kept the legacy segment and named a file the target does not hold, so the
// carried-path guard refused `carried_path_missing` on every pass and at the switch. The cell now moves
// with the directory (maps.js `brandDirStage`), the verifier accepts it, and the guard checks it.
test('a cell under a brand-named directory the file step renames follows the renamed directory', async (t) => {
  const brand = BRANDS.find(({ label }) => label === 'export').brand;
  const sha = 'ab'.repeat(32);
  const rel = ['transcript-archive', LEGACY.stateDirId, sha.slice(0, 2), `${sha}.zst`];
  const f = fixture(t, {
    seeds: ({ sourceRoot, write: w }) => [w(path.join(sourceRoot, HOME_DIR_NAME, ...rel), 'compressed-bytes\n')],
  });
  const result = await runMigrate(applyOptions(f, { brand }));
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.verify.ok, true, JSON.stringify(result.refusals));
  const m = createMaps({ legacy: brand.legacy, current: brand.current, fromHome: f.machineHome, toHome: f.toHome });
  const renamedDir = m.mapName(LEGACY.stateDirId);
  assert.notEqual(renamedDir, LEGACY.stateDirId, 'this fixture must exercise a renamed brand directory');
  const landed = path.join(targetRoot(f), HOME_DIR_NAME, 'transcript-archive', renamedDir, sha.slice(0, 2), `${sha}.zst`);
  assert.ok(fs.existsSync(landed), 'the archive file sits under the renamed provider directory');
  const values = readColumn(path.join(targetRoot(f), HOME_DIR_NAME, 'core.db'), 'agent_sessions', 'jsonl_path');
  const named = values.filter((value) => path.basename(value) === `${sha}.zst`);
  assert.deepEqual(named, [landed], `the cell follows the renamed directory (${named.join(', ')})`);
  assert.equal(result.filesVerify.carriedPaths.missing, 0, 'the guard does not refuse the cell');
});

// THE RENAMED-FILE CELL: a brand-spelled name that is NOT an agent session (here a `sessions/*.jsonl`
// whose transform renames it with the brand, files.js nestedPlan `maps.mapName(match)`) still moves on
// disk, so a cell naming it must move with it: index.js `archivePathDescriptors` installs every renamed
// written plan entry into the path map (and the verifier's copy), and the guard reads it back.
test('a cell naming a file the plan renames with the brand follows the renamed file', async (t) => {
  const brand = BRANDS.find(({ label }) => label === 'export').brand;
  const file = `${PREFIX}history-notes.jsonl`; // not `<prefix>claude-*`: the plan renames it
  const f = fixture(t, {
    seeds: ({ sessionsDir, write: w, transcriptLine: line }) => [w(path.join(sessionsDir, file), line('history-notes'))],
  });
  const result = await runMigrate(applyOptions(f, { brand }));
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.verify.ok, true, JSON.stringify(result.refusals));
  const m = createMaps({ legacy: brand.legacy, current: brand.current, fromHome: f.machineHome, toHome: f.toHome });
  const renamed = m.mapName(file);
  assert.notEqual(renamed, file, 'this fixture must exercise a name the brand map rewrites');
  const landed = path.join(targetSessionsDir(f), renamed);
  assert.ok(fs.existsSync(landed), 'the file moved with the brand');
  const values = readColumn(path.join(targetRoot(f), HOME_DIR_NAME, 'core.db'), 'agent_sessions', 'jsonl_path');
  const named = values.filter((value) => path.basename(value) === renamed || path.basename(value) === file);
  assert.deepEqual(named, [landed], `the cell follows the renamed file (${named.join(', ')})`);
  assert.equal(result.filesVerify.carriedPaths.missing, 0, 'the guard does not refuse the cell');
  assert.ok(result.filesVerify.carriedPaths.checked > 0, 'the guard checked cells');
});
