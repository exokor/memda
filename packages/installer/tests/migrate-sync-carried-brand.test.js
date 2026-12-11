'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// `migrate --sync` under a NON-IDENTITY brand
// pair -- the export's legacy `memda` -> current `memda`, whose home DIRECTORY NAME and brain file name
// differ. The sync verb writes its target under `--stage` (`<stage>/target/<current home dir>`), but every
// path cell the engine rewrote (maps.js) names the FINAL home (`<HOME>/<current home dir>`), which does
// not exist until the switch. The carried-path guard (carried-paths.js) resolves a cell's target
// file and stats it; reading the final home there refused `carried_path_missing (agent_sessions.jsonl_path)`
// for the seed run, a catch-up run and `--sync --final` alike.
//
// The guard is handed the run's own ABSOLUTE target paths (`dbs[].dstPath`, under `<stage>/target/...`),
// so it now reads the tree the run actually wrote (carried-paths.js `physicalTargetHome`); a plain
// `--apply` has the two roots equal and is unchanged. A path whose bytes are missing from the stage still
// refuses.
//
// Its own file: migrate-sync-run.test.js is already near the 60 s per-file budget, so this case must not
// grow it.
//
// Safety: a SYNTHETIC legacy home under fs.mkdtempSync(os.tmpdir()), asserted there before the first
// write. No real data home, no ~/.claude, no ~/.codex, no service, no port, no network.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const { runVerifyFilesStep } = require('../lib/migrate/files-manifest');
const { planFiles } = require('../lib/migrate/files');
const { createMaps } = require('../lib/migrate/maps');
const { CURRENT, LEGACY, renameSpelling } = require('../lib/brand');
const { stoppedCheckout } = require('./helpers');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const COLUMNS = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8'));
const FILE_CLASSES = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'file-classes.json'), 'utf8'));

// brand.js CURRENT as the OSS export rewrites it: the home directory name and the brain file name differ
// from LEGACY's (that difference is the whole point), and the spellings are the export's position-aligned
// substitution (brand.js CURRENT_SPELLINGS). Built as a spread so the derived fields survive.
const EXPORT_SPELLINGS = ['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda'];
const EXPORT_CURRENT = Object.freeze({
  ...CURRENT,
  homeDirName: '.memda',
  spellings: Object.freeze(EXPORT_SPELLINGS),
  brainDbFile: 'memda-brain.db',
  brainIdentityFile: 'memda-brain-identity.json',
  identityPrefix: renameSpelling(LEGACY.identityPrefix, LEGACY.spellings, EXPORT_SPELLINGS),
});
const BRAND = { legacy: LEGACY, current: EXPORT_CURRENT };

const PREFIX = LEGACY.identityPrefix;
const BARE = LEGACY.spellings.find((spelling) => /^[a-z]+$/.test(spelling));
// Invented uuids (never a real session id).
const UUID_A = '00000000-0000-4000-8000-000000000001';
const UUID_B = '00000000-0000-4000-8000-000000000002';

const mapsFor = (f) => createMaps({ legacy: LEGACY, current: EXPORT_CURRENT, fromHome: f.fromHome, toHome: f.toHome });
// The tree the sync verb writes (the switch will rename it onto `finalRoot`), and the FINAL home.
const stagedRoot = (f) => path.join(f.stage, 'target', EXPORT_CURRENT.homeDirName);
const finalRoot = (f) => path.join(f.toHome, EXPORT_CURRENT.homeDirName);

// The manifest as the export renames it: every db/table/column KEY goes through maps.mapName (a class
// VALUE names no brand). Mirrors migrate-carried-paths.test.js so the run sees the export's own manifest.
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

// A synthetic legacy install whose `core.db.agent_sessions.jsonl_path` cells point at REAL transcripts
// under the source home (`<source home>/live-data/sessions/...`, the ONE-SESSIONS-DIRECTORY move's own
// source). One name carries a session id (`<prefix><uuid>.jsonl`, the NAME guard's case) and one does not
// (`notes.jsonl`, so only the PATH guard can notice it).
function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-sync-carried-brand-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.ok(base.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${base}`);

  const fromHome = path.join(base, 'example-home');
  const sourceRoot = path.join(fromHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  const sessionsDir = path.join(sourceRoot, 'live-data', 'sessions');
  const toHome = path.join(base, 'example-target');
  const stage = path.join(base, 'stage');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(toHome, { recursive: true });

  const line = (sessionId) => `${JSON.stringify({ type: 'session_meta', provider: LEGACY.stateDirId, version: `${BARE}-jsonl-v1`, sessionId, agentKind: '' })}\n`;
  const notes = path.join(sessionsDir, 'notes.jsonl');
  const carried = path.join(sessionsDir, `${PREFIX}${UUID_A}.jsonl`);
  fs.writeFileSync(notes, line('notes'));
  fs.writeFileSync(carried, line(`${PREFIX}${UUID_A}`));
  // The plan refuses an assumed default, so the source carries its own `.env`.
  fs.writeFileSync(path.join(dataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');

  const core = new DatabaseSync(path.join(dataDir, 'core.db'));
  try {
    core.exec(ddlFor('core.db', 'agent_sessions', 'agent_session_id'));
    const insert = core.prepare('INSERT INTO "agent_sessions" ("agent_session_id", "jsonl_path") VALUES (?, ?)');
    insert.run(`${PREFIX}${UUID_A}`, carried); // a real file under the source home, carried
    insert.run(`${PREFIX}${UUID_B}`, notes);   // another real carried file, its name holds no session id
  } finally {
    core.close();
  }

  return { base, fromHome, sourceRoot, dataDir, sessionsDir, toHome, stage, notes, carried };
}

function syncOpts(f, extra = {}) {
  return {
    verb: 'sync',
    from: f.sourceRoot,
    stage: f.stage,
    homedir: f.toHome,
    brand: BRAND,
    manifests: { columns: renamedColumns(mapsFor(f)), files: renamedFiles(mapsFor(f)) },
    platform: 'linux',
    sandbox: true,
    minFreeGb: 0,
    log: () => {},
    ...extra,
  };
}

// The guard's input built exactly as index.js builds it for the verify-files step, with `dbs[].dstPath`
// under whatever `dataDir` is handed in (the staged tree, or the final home -- the bug's own shape).
function guardInput(f, dataDir) {
  const m = mapsFor(f);
  const filePlan = planFiles({ fromHome: f.fromHome, toHome: f.toHome, classes: renamedFiles(m), maps: m, brand: BRAND });
  return {
    fromHome: f.fromHome,
    toHome: f.toHome,
    brand: BRAND,
    classes: renamedColumns(m),
    fileEntries: filePlan.entries,
    dbs: [{ file: 'core.db', target: m.mapName('core.db'), dstPath: path.join(dataDir, m.mapName('core.db')) }],
  };
}

// A run that leaves the process (apply / apply --from-staged) needs the seams injected, exactly as the
// other apply tests do; nothing here reaches the network or a real service.
function applyOptions(f, extra = {}) {
  return {
    from: f.sourceRoot,
    home: f.toHome,
    verb: 'apply',
    homedir: f.toHome,
    brand: BRAND,
    manifests: { columns: renamedColumns(mapsFor(f)), files: renamedFiles(mapsFor(f)) },
    integrations: {
      planIntegrations: () => ({ items: [], refusals: [] }),
      applyIntegrations: () => ({ applied: [], backedUp: [] }),
      finalizeIntegrations: () => ({ removed: [] }),
    },
    service: { startService: async () => ({ running: true, pid: 4242 }), stopService: async () => ({ stopped: true }) },
    exec: () => ({ status: 0, stdout: '', stderr: '' }),
    platform: 'linux',
    sandbox: true,
    log: () => {},
    ...stoppedCheckout(f.base),
    ...extra,
  };
}

test('a --sync seed run migrates a renamed-brand home: the guard reads the STAGED copy, not the final home', async (t) => {
  const f = fixture(t);
  const r = await runMigrate(syncOpts(f));
  assert.equal(r.exitCode, 0, `the seed run must pass, not refuse:\n${r.refusals.join('\n')}`);
  assert.ok(r.sync && r.sync.state, JSON.stringify(r.sync && r.sync.state));
  assert.equal(r.sync.state.runs, 1);

  // The run wrote ONLY under --stage: the final home does not exist, so the guard can only have passed by
  // reading the staged tree.
  assert.equal(fs.existsSync(finalRoot(f)), false, `${finalRoot(f)} must not exist after --sync`);
  assert.ok(fs.existsSync(stagedRoot(f)), `the staged target exists at ${stagedRoot(f)}`);
  // The carried transcript landed under the staged home's own sessions/ dir (the ONE-SESSIONS-DIRECTORY move).
  assert.ok(fs.existsSync(path.join(stagedRoot(f), 'sessions', 'notes.jsonl')), 'the carried transcript is in the staged tree');

  // The guard, run over the staged target, counts the two under-home cells as CHECKED (it opened the
  // staged bytes) -- never as absent_in_source and never missing.
  const m = mapsFor(f);
  const clean = runVerifyFilesStep({
    targetRoot: stagedRoot(f), srcRoot: f.sourceRoot, maps: m,
    carriedPaths: guardInput(f, path.join(stagedRoot(f), 'data')),
  });
  assert.equal(clean.ok, true, JSON.stringify(clean.mismatches));
  assert.equal(clean.carriedPaths.missing, 0);
  assert.equal(clean.carriedPaths.absentInSource, 0, 'the source files exist, so nothing may be counted absent_in_source');
  assert.equal(clean.carriedPaths.checked, 2, 'both under-home cells name a file the staged tree holds');
});

test('a catch-up --sync and a --sync --final pass both succeed under the renamed brand', async (t) => {
  const f = fixture(t);
  const seed = await runMigrate(syncOpts(f));
  assert.equal(seed.exitCode, 0, `seed:\n${seed.refusals.join('\n')}`);

  // A catch-up run (source unchanged): the incremental path still writes nothing into the final home.
  const again = await runMigrate(syncOpts(f));
  assert.equal(again.exitCode, 0, `catch-up:\n${again.refusals.join('\n')}`);
  assert.equal(again.sync.state.runs, 2);

  // The quiesced pass reads the stopped source in place (immutable=1) and refuses only on a live write.
  const fin = await runMigrate(syncOpts(f, { final: true }));
  assert.equal(fin.exitCode, 0, `--final:\n${fin.refusals.join('\n')}`);
  assert.equal(fs.existsSync(finalRoot(f)), false, 'even --final writes only under --stage');
  assert.ok(fs.existsSync(path.join(stagedRoot(f), 'sessions', 'notes.jsonl')), 'the staged tree is intact after --final');
});

test('the guard still refuses when a carried file is missing from the STAGE (never weakened)', async (t) => {
  const f = fixture(t);
  const seed = await runMigrate(syncOpts(f));
  assert.equal(seed.exitCode, 0, `seed:\n${seed.refusals.join('\n')}`);

  // Delete the carried transcript on the STAGED side only: the source is untouched, so the incremental
  // file step does NOT re-copy it, and the next --sync must refuse rather than advance.
  fs.rmSync(path.join(stagedRoot(f), 'sessions', 'notes.jsonl'));
  const broken = await runMigrate(syncOpts(f));
  assert.notEqual(broken.exitCode, 0, 'a missing staged carried file must refuse the run');
  const refusal = broken.refusals.find((line) => line.includes('carried_path_missing'));
  assert.ok(refusal, broken.refusals.join('\n'));
  assert.match(refusal, /carried_path_missing: 1 migrated path cell\(s\) .*\(agent_sessions\.jsonl_path\)$/);
});

test('a plain --apply under the renamed brand is unchanged: its target IS the final home', async (t) => {
  const f = fixture(t);
  const r = await runMigrate(applyOptions(f));
  assert.equal(r.exitCode, 0, r.refusals.join('\n'));
  // A plain apply writes straight into `<HOME>/<current home dir>`; the guard's final home and the run's
  // target are one, so `atPhysicalHome` is the identity and nothing about this run changes.
  assert.ok(fs.existsSync(path.join(finalRoot(f), 'sessions', 'notes.jsonl')), 'the transcript is in the final home');

  const m = mapsFor(f);
  const clean = runVerifyFilesStep({
    targetRoot: finalRoot(f), srcRoot: f.sourceRoot, maps: m,
    carriedPaths: guardInput(f, path.join(finalRoot(f), 'data')),
  });
  assert.equal(clean.ok, true, JSON.stringify(clean.mismatches));
  assert.equal(clean.carriedPaths.checked, 2);
  assert.equal(clean.carriedPaths.missing, 0);
});

test('--apply --from-staged verifies the STAGE and then renames it onto the final home', async (t) => {
  const f = fixture(t);
  const seed = await runMigrate(syncOpts(f));
  assert.equal(seed.exitCode, 0, `seed:\n${seed.refusals.join('\n')}`);
  assert.equal(fs.existsSync(finalRoot(f)), false, 'nothing at the final home before the switch');

  // The switch: verify-dbs/verify-files run over `<stage>/target/<home>` (the guard's staged
  // location) and only then is that tree renamed onto `<HOME>/<home>`.
  const sw = await runMigrate(applyOptions(f, { fromStaged: f.stage }));
  assert.equal(sw.exitCode, 0, sw.refusals.join('\n'));
  assert.equal(fs.existsSync(path.join(finalRoot(f), 'sessions', 'notes.jsonl')), true, 'the tree was renamed into the home');
  assert.equal(fs.existsSync(stagedRoot(f)), false, 'the stage no longer holds the target');
});

