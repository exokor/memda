'use strict';

// A REUSABLE FIXTURE, for the pinned-data-directory adoption.
//
// It builds the REALISTIC legacy shape the brief names: a machine home whose service unit pins
// `MEMDA_DATA_DIR=<home>/live-data` (the pin the real installs carry), optionally `CTM_DATA_DIR` too,
// with a DUAL-WRITER `telemetry.db` and `sync-inbox/` under the pinned dir AND `<home>/data`, at least
// one DIVERGENT file per family shape, a `skip`-class family the `data` manifest would drop, an
// unclassified invented name, and a pid/lock name the liveness rule archives.
//
// SAFETY: the caller passes a base directory it owns (a test always passes `fs.mkdtempSync` under
// `os.tmpdir()` and asserts it is there before the first write). Nothing here reads, lists or writes a
// real data home, and every id is INVENTED. No `node:test` dependency, so the lead's own switch-gate
// proof can reuse it directly: `buildPinnedAdoptHome(base, { brand, pin })`.
//
// Layout (relative to `base`):
//   example-home/.<legacy home dir>/            the legacy HOME (`--from` is the home or its data dir)
//   example-home/.<legacy home dir>/live-data/  the PINNED dir the unit names
//   example-home/.<legacy home dir>/data/       the default data dir (its twin files live here)
//   example-target/                             the new HOME (`--home`)

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { CURRENT, LEGACY } = require('../../lib/brand');

// The column manifest, read as the migrator reads it: the fixture's SQLite files carry the manifest's
// own tables, so the census is clean and no test needs a column manifest of its own.
const COLUMN_CLASSES = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'lib', 'migrate', 'column-classes.json'), 'utf8'));

const DATA_DIR_NAME = 'data';
const LIVE_DATA_DIR_NAME = 'live-data';
const SESSIONS_DIR_NAME = 'sessions';

// INVENTED ids (never a real session id, host or owner).
const U = Object.freeze({
  agent: '00000000-0000-4000-8000-0000000000a1',
  ctm: '00000000-0000-4000-8000-0000000000a2',
});

const write = (file, content, mode = 0o644) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
  return file;
};

// The manifest's own `telemetry.db` table the fixture's rows live in: a CENSUS-CLEAN table built from
// column-classes.json (every column declared), so the run neither refuses an unclassified table nor
// needs a column manifest of its own. One row per value, in `id`, so a test can prove WHICH copy is
// active and that the archived twin still opens and holds its own rows.
const TELEMETRY_TABLE = 'analysis_runs';
// a second CENSUS-CLEAN manifest table of the same database, whose `path` column the manifest
// classes `path` -- so a cell naming a legacy home path is exactly what the engine has to REWRITE. A
// database that arrives at the destination with this cell still spelling the source path is the
// byte-copy failure this fixture exists to make visible.
const PATH_TABLE = 'review_repos';
const PATH_COLUMN = 'path';
function writeTelemetry(file, rows, { pathCell = null } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const columns = Object.keys(COLUMN_CLASSES.dbs['telemetry.db'].tables[TELEMETRY_TABLE]);
  const db = new DatabaseSync(file);
  try {
    db.exec(`CREATE TABLE "${TELEMETRY_TABLE}" (${columns.map((name) => `"${name}" TEXT`).join(', ')})`);
    const insert = db.prepare(`INSERT INTO "${TELEMETRY_TABLE}" ("id", "sessions_analyzed") VALUES (?, ?)`);
    for (const row of rows) insert.run(row, '1');
    if (pathCell !== null) {
      const pathColumns = Object.keys(COLUMN_CLASSES.dbs['telemetry.db'].tables[PATH_TABLE]);
      db.exec(`CREATE TABLE "${PATH_TABLE}" (${pathColumns.map((name) => `"${name}" TEXT`).join(', ')})`);
      db.prepare(`INSERT INTO "${PATH_TABLE}" ("${PATH_COLUMN}") VALUES (?)`).run(pathCell);
    }
  } finally {
    db.close();
  }
  return file;
}

// Put ONE home-path cell into an existing fixture database (the shape: a pinned database whose
// `path` column names a file under the pinned dir). Kept separate from `writeTelemetry` so a test can
// name a path that only exists from inside the built home.
function addPathCell(file, value) {
  const pathColumns = Object.keys(COLUMN_CLASSES.dbs['telemetry.db'].tables[PATH_TABLE]);
  const db = new DatabaseSync(file);
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS "${PATH_TABLE}" (${pathColumns.map((name) => `"${name}" TEXT`).join(', ')})`);
    db.prepare(`INSERT INTO "${PATH_TABLE}" ("${PATH_COLUMN}") VALUES (?)`).run(value);
  } finally {
    db.close();
  }
  return file;
}

// The `path` cells of a `review_repos` table, in row order (read back by a test that wants to see WHERE
// the migrated database says its files are).
function readPathCells(file, column = PATH_COLUMN) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(`SELECT "${column}" AS v FROM "${PATH_TABLE}" ORDER BY rowid`).all().map((row) => row.v);
  } finally {
    db.close();
  }
}

function readTelemetry(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(`SELECT "id" AS id FROM "${TELEMETRY_TABLE}" ORDER BY rowid`).all().map((row) => row.id);
  } finally {
    db.close();
  }
}

/**
 * Build one synthetic pinned-data-directory home.
 *
 * @param {string} base an existing directory the caller owns (a test's tmpdir)
 * @param {{ brand?: { legacy: object, current: object }, pin?: 'both'|'memda-only'|'ctm'|'none'|'spawn-rule',
 *   markers?: 'served'|'live'|'both', homeName?: string, telemetryTwin?: boolean, pathCell?: string }} [options] `pin` names which env key the unit
 *   carries, or `'spawn-rule'` for the shape: the unit carries NO data-dir pin at all, and the
 *   legacy home's own FILES prove the pin instead -- `<home>/live-data` holds the served marker
 *   (`instance-id.json`, packages/agent/lib/live-data-role-guard.js:125-139) and/or the live-data protection
 *   marker (`.memda-live-data`, packages/ctm/lib/live-data-boot.js), the two files CTM's
 *   Memda spawn rule (`memda-supervisor.js:2075` + `memdaLiveDataDir()` :753-759) acts on.
 *   `markers` picks which one(s) `'spawn-rule'` writes; the default is both.
 * @returns {{ base, machineHome, sourceRoot, toHome, pinnedDir, defaultDir, sessionsDir, unitPath,
 *   brand, files: object, absolute: object }}
 */
function buildPinnedAdoptHome(base, { brand = { legacy: LEGACY, current: CURRENT }, pin = 'memda-only', brainIn = null, homeName, markers = 'both', telemetryTwin = true, pathCell = null } = {}) {
  const legacy = brand.legacy || LEGACY;
  const machineHome = homeName || path.join(base, 'example-home');
  const sourceRoot = path.join(machineHome, legacy.homeDirName);
  const toHome = path.join(base, 'example-target');
  const pinnedDir = path.join(sourceRoot, LIVE_DATA_DIR_NAME);
  const defaultDir = path.join(sourceRoot, DATA_DIR_NAME);
  const sessionsDir = path.join(sourceRoot, SESSIONS_DIR_NAME);
  for (const dir of [toHome, pinnedDir, defaultDir, sessionsDir]) fs.mkdirSync(dir, { recursive: true });

  // The legacy service definition: HOME, and the data-dir pin(s) this shape carries.
  const unitPath = path.join(machineHome, '.config', 'systemd', 'user', legacy.serviceUnit);
  const environment = [`Environment=HOME=${machineHome}`];
  if (pin === 'both' || pin === 'ctm') environment.push(`Environment=CTM_DATA_DIR=${pinnedDir}`);
  if (pin === 'both' || pin === 'memda-only') environment.push(`Environment=${legacy.brainDataDirEnv}=${pinnedDir}`);
  write(unitPath, ['[Unit]', 'Description=legacy ctm', '', '[Service]', ...environment, 'Restart=on-failure', '', '[Install]', 'WantedBy=default.target', ''].join('\n'));

  // A transcript the runs' databases name (the sessions consolidation's own family, left in place).
  const transcript = write(path.join(sessionsDir, `${legacy.identityPrefix}${U.agent}.jsonl`), `${JSON.stringify({ type: 'session_meta', provider: legacy.stateDirId, version: `${legacy.stateDirId}-jsonl-v1`, sessionId: `${legacy.identityPrefix}${U.agent}`, agentKind: '', cwd: '', label: '' })}\n`);

  // The pinned dir: a family per shape the brief names, plus the two DUAL-WRITER families whose twins
  // exist under `<home>/data` as well.
  const files = {
    // carried, no twin: the manifest's own `copy` families.
    chatAttachment: write(path.join(pinnedDir, 'chat-attachments', 'a.txt'), 'pinned attachment\n'),
    usageJournal: write(path.join(pinnedDir, 'usage-journals', 'usage-1.sqlite'), 'not really sqlite\n'),
    // carried, no twin: a `skip`-class family and a name no manifest classifies at all.
    perfIncident: write(path.join(pinnedDir, 'perf-incidents', 'incident-1.jsonl'), '{"ms":1}\n'),
    invented: write(path.join(pinnedDir, 'invented-family', 'nobody-listed.bin'), 'invented bytes\n'),
    brainWal: write(path.join(pinnedDir, 'brain-wal.jsonl'), '{"ts":"2026-01-01T00:00:00.000Z","op":"write"}\n'),
    // ARCHIVED, not carried: a pid/lock name (the liveness rule). The NAME is the LEGACY spelling --
    // the source is a legacy install, so the file on disk is `<legacy state id>.pid`, whatever brand the
    // run migrates to.
    pid: write(path.join(pinnedDir, `${legacy.stateDirId}.pid`), '4242\n'),
    // The DUAL-WRITER pair: divergent, kept on both sides.
    syncInboxPinned: write(path.join(pinnedDir, 'sync-inbox', 'join-1.json'), '{"side":"pinned"}\n'),
    // The DIVERGENT general pair (the family the brief names: `run-artifacts/`), and a plain
    // carried family with no twin at all.
    divergentPinned: write(path.join(pinnedDir, 'run-artifacts', 'r1.json'), '{"pinned":1}\n'),
    carriedSolo: write(path.join(pinnedDir, 'transcript-archive', 'shard.bin'), 'shard bytes\n'),
    // The IDENTICAL pair and the LINE-PREFIX pair.
    identicalPinned: write(path.join(pinnedDir, 'session-images', 'same.txt'), 'identical bytes\n'),
    prefixPinned: write(path.join(pinnedDir, 'worker-reports', 'report.txt'), 'line one\nline two\nline three\n'),
    // The pinned DIRECTORIES the manifest also classifies (both pins): scrollback, model-profiles.
    scrollback: write(path.join(pinnedDir, 'scrollback', 'host-1.bin'), 'scrollback bytes\n'),
    modelProfile: write(path.join(pinnedDir, 'model-profiles', 'lead.json'), '{"model":"fixture"}\n'),
  };
  const absolute = {};

  // the pin that lives in the FILES rather than in the unit. CTM's Memda supervisor passes
  // `<home>/live-data` to the daemon it spawns as MEMDA_LIVE_DATA_DIR (memda-supervisor.js:2075,
  // `memdaLiveDataDir()` :753-759), and Memda's own served-brain rule then resolves its data dir out
  // of it when no `MEMDA_DATA_DIR` is set (packages/agent/lib/live-data-role-guard.js:125-139 with
  // packages/agent/lib/health/parts/02-brain-query.js:471-475). The legacy home proves it with a marker INSIDE
  // that directory: the served marker, the live-data protection marker, or both.
  if (pin === 'spawn-rule') {
    const id = `${legacy.identityPrefix}example-box-0001`;
    if (markers === 'served' || markers === 'both') {
      files.servedMarker = write(path.join(pinnedDir, 'instance-id.json'), `${JSON.stringify({ instanceId: id, createdAt: '2026-01-01T00:00:00Z' })}\n`);
    }
    if (markers === 'live' || markers === 'both') {
      files.liveMarker = write(path.join(pinnedDir, `${legacy.homeDirName}-live-data`), `${JSON.stringify({ instanceId: id, role: 'memda-data' })}\n`);
    }
  }

  // The `<home>/data` twins.
  absolute.dataSyncInbox = write(path.join(defaultDir, 'sync-inbox', 'join-1.json'), '{"side":"data"}\n');
  absolute.dataDivergent = write(path.join(defaultDir, 'run-artifacts', 'r1.json'), '{"data":1}\n');
  absolute.dataIdentical = write(path.join(defaultDir, 'session-images', 'same.txt'), 'identical bytes\n');
  absolute.dataPrefix = write(path.join(defaultDir, 'worker-reports', 'report.txt'), 'line one\n');
  files.syncInboxData = absolute.dataSyncInbox;

  // The DUAL-WRITER database: a NON-EMPTY `telemetry.db` on both sides with different rows.
  // `telemetryTwin: false` leaves the pinned dir's copy with NO `<home>/data` twin, and
  // `pathCell` puts a home-path cell in it -- the shape a byte copy would carry out unrewritten.
  files.telemetryPinned = writeTelemetry(path.join(pinnedDir, 'telemetry.db'), ['pinned-1', 'pinned-2'], { pathCell });
  files.telemetryData = telemetryTwin ? writeTelemetry(path.join(defaultDir, 'telemetry.db'), ['data-1']) : null;

  // The legacy brain and its identity file. Where they live decides which directory the LAYOUT resolves
  // as the brain dir: in the pinned dir for every pinned shape, in the default data dir for a home whose
  // service definition names nothing (so no directory resolves to live-data at all).
  const brainDir = (brainIn || (pin === 'none' ? 'data' : 'pinned')) === 'data' ? defaultDir : pinnedDir;
  const brain = new DatabaseSync(path.join(brainDir, legacy.brainDbFile));
  try {
    brain.exec('CREATE TABLE "brain_local_seq" (id TEXT, next_seq INTEGER)');
    brain.prepare('INSERT INTO "brain_local_seq" (id, next_seq) VALUES (?, ?)').run('brain', 7);
  } finally {
    brain.close();
  }
  write(path.join(brainDir, legacy.brainIdentityFile), `${JSON.stringify({ instanceId: `${legacy.identityPrefix}example-box-0001`, createdAt: '2026-01-01T00:00:00Z' })}\n`);
  // An --apply refuses an assumed default, so the legacy home declares its telemetry settings IN
  // THE RESOLVED DATA DIR (the pin names it in every shape but the MEMDA-only one, where the resolved
  // data dir is `<home>/data`).
  const resolvedDataDir = pin === 'both' || pin === 'ctm' ? pinnedDir : defaultDir;
  write(path.join(resolvedDataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');

  return {
    base,
    brand,
    machineHome,
    sourceRoot,
    toHome,
    pinnedDir,
    defaultDir,
    sessionsDir,
    unitPath,
    transcript,
    files,
    absolute,
    U,
  };
}

// The target root of a built home, and the two destinations the adoption writes into.
const targetRoot = (f) => path.join(f.toHome, (f.brand && f.brand.current ? f.brand.current : CURRENT).homeDirName);
const dataDirOf = (f) => path.join(targetRoot(f), DATA_DIR_NAME);
const archiveOf = (f) => path.join(targetRoot(f), 'legacy-archive');

module.exports = {
  buildPinnedAdoptHome,
  writeTelemetry,
  addPathCell,
  readPathCells,
  PATH_TABLE,
  PATH_COLUMN,
  readTelemetry,
  targetRoot,
  dataDirOf,
  archiveOf,
  DATA_DIR_NAME,
  LIVE_DATA_DIR_NAME,
  SESSIONS_DIR_NAME,
  U,
};
