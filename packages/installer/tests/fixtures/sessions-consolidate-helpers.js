'use strict';

// Shared helpers for the two `migrate --sessions-consolidate` test files
// (migrate-sessions-consolidate.test.js and migrate-sessions-consolidate-clashes.test.js).
//
// Nothing here is a test itself. This module is the synthetic hub-shaped legacy home (`fixture`), the
// apply-run options (`applyOptions`) and the small readers/values the tests share. Every name is
// DERIVED from brand.js (LEGACY/CURRENT, renameSpelling) and every id is INVENTED: no brand literal,
// home path or real session id appears here. Safety: the fixtures are SYNTHETIC, under
// fs.mkdtempSync(os.tmpdir()) and asserted to be there before the first write; no real data home
// (~/.memda, ~/.memda, ~/.local/state/ctm-memda, ~/.cache/ctm-memda*), no ~/.claude, no ~/.codex, no
// service, no port and no network is touched.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { createMaps } = require('../../lib/migrate/maps');
const {
  CLASH_ARCHIVE_DIR, SESSIONS_DIR_NAME, LIVE_DATA_DIR_NAME, DATA_DIR_NAME,
} = require('../../lib/migrate/sessions-consolidate');
const { CURRENT, LEGACY, renameSpelling } = require('../../lib/brand');
const { stoppedCheckout } = require('../helpers');

// The landing gate's own processes carry a hermetic MEMDA_DATA_DIR pin (its data home), and the
// installer phase runs plain `node --test` with that env. Both files pin the NO-PIN computation, so
// this module (loaded by both) drops every sessions-dir pin it inherited before any run reads them.
for (const name of ['MEMDA_SESSIONS_DIR', 'MEMDA_DEV_DIR', LEGACY.brainDataDirEnv, CURRENT.brainDataDirEnv]) {
  delete process.env[name];
}

const MIGRATE_DIR = path.join(__dirname, '..', '..', 'lib', 'migrate');
const COLUMNS = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8'));
const FILE_CLASSES = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'file-classes.json'), 'utf8'));

// The export's brand pair, built the way the other migrate tests build it (the spellings brand.js's
// own rename table maps onto).
const EXPORT_SPELLINGS = ['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda'];
const EXPORT_CURRENT = { ...CURRENT, spellings: EXPORT_SPELLINGS };
const BRANDS = [
  { label: 'tools', brand: { legacy: LEGACY, current: CURRENT } },
  { label: 'export', brand: { legacy: LEGACY, current: EXPORT_CURRENT } },
];
const cur = (value) => renameSpelling(value, LEGACY.spellings, EXPORT_SPELLINGS);
// The brand's own spelling of the slug (`memda` in tools, `memda` in the export): what the transform
// writes into a transcript's `provider`/`version` tags and what the project-entry directory is named.
const slugOf = (brand) => renameSpelling(LEGACY.stateDirId, LEGACY.spellings, brand.current.spellings);

const PREFIX = LEGACY.identityPrefix;
const SLUG = LEGACY.stateDirId;
const PROJECT_ENTRY = `__${SLUG}__`;

// INVENTED uuids (never a real session id), one per seeded transcript.
const U = Array.from({ length: 14 }, (_, index) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`);

const HOME_DIR_NAME = 'data';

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
  return { ...COLUMNS, dbs };
}

function renamedFiles(m) {
  const rename = (names) => Object.fromEntries(Object.entries(names || {}).map(([name, action]) => [m.mapName(name), action]));
  return {
    schema: FILE_CLASSES.schema,
    home: rename(FILE_CLASSES.home),
    data: rename(FILE_CLASSES.data),
    // The nested table is a PATH table: its keys are source-relative paths, not brand tokens, so it is
    // carried as it is (exactly as the other migrate tests carry it).
    nested: FILE_CLASSES.nested,
    patterns: (FILE_CLASSES.patterns || []).map((pattern) => ({ ...pattern, match: m.mapName(pattern.match) })),
  };
}

const ddlFor = (dbKey, table, pk) => {
  const columns = Object.keys(COLUMNS.dbs[dbKey].tables[table]);
  assert.ok(columns.includes(pk), `${table}.${pk} is not a manifest column`);
  return `CREATE TABLE "${table}" (${columns.map((name) => (name === pk ? `"${name}" TEXT PRIMARY KEY` : `"${name}" TEXT`)).join(', ')})`;
};

const transcriptLine = (sessionId, brand = LEGACY) => JSON.stringify({
  type: 'session_meta', provider: LEGACY.stateDirId, version: `${LEGACY.stateDirId}-jsonl-v1`, sessionId,
  agentKind: '', cwd: '', label: '',
}) + '\n';

const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
};

// ── the fixture: a hub-shaped legacy home ─────────────────────────────────────────────────────────
//
//   <base>/example-home/<LEGACY home dir>                     the legacy home (--from)
//   .../sessions, .../live-data/sessions, .../data/sessions    the three transcript directories
//   <base>/example-target                                      the new HOME (--home)
//
// `layout` picks where the legacy install kept its DATA (the unit's own pin, no `.env` carries one):
//   * 'flat'  -- the default: `<home>/data` (the unit names it, which is the default anyway);
//   * 'split' -- `<home>/live-data` (what the real installs pinned, the split layout).
// The three transcript directories are seeded in BOTH layouts: a hub home holds files in all three
// whatever the pin said (that is what the measurement found).
function fixture(t, { layout = 'flat', seeds = null, dbInDataDir = false } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-sessions-consolidate-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.ok(base.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${base}`);

  const machineHome = path.join(base, 'example-home');
  const sourceRoot = path.join(machineHome, LEGACY.homeDirName);
  const toHome = path.join(base, 'example-target');
  const dataDir = layout === 'split' ? path.join(sourceRoot, LIVE_DATA_DIR_NAME) : path.join(sourceRoot, HOME_DIR_NAME);
  // The two databases sit in the file plan's DATA AREA (`<home>/data`) in BOTH layouts: that is where
  // the walk classifies them (file-classes.json `data`), so both layouts exercise the same engine path
  // and their cells are the ones this change rewrites. The layout axis moves the BRAIN's data dir (and
  // the unit's pin) -- the one thing the legacy service definition decides. `dbInDataDir` seeds them in
  // the LAYOUT's data dir instead (the pinned `<home>/live-data` of a split install): that shape is what
  // the split-layout DB test measures.
  const dbDir = dbInDataDir ? dataDir : path.join(sourceRoot, HOME_DIR_NAME);
  const sessionsDir = path.join(sourceRoot, SESSIONS_DIR_NAME);
  const liveSessions = path.join(sourceRoot, LIVE_DATA_DIR_NAME, SESSIONS_DIR_NAME);
  const dataSessions = path.join(sourceRoot, HOME_DIR_NAME, SESSIONS_DIR_NAME);
  fs.mkdirSync(toHome, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(liveSessions, { recursive: true });
  fs.mkdirSync(dataSessions, { recursive: true });

  // The legacy service definition: HOME plus the data-dir pin, and NO sessions-dir key (the hub shape).
  const unitPath = path.join(machineHome, '.config', 'systemd', 'user', LEGACY.serviceUnit);
  write(unitPath, [
    '[Unit]', 'Description=legacy ctm', '', '[Service]',
    `Environment=HOME=${machineHome}`,
    `Environment=CTM_DATA_DIR=${dataDir}`,
    `Environment=${LEGACY.brainDataDirEnv}=${dataDir}`,
    'Restart=on-failure', '', '[Install]', 'WantedBy=default.target', '',
  ].join('\n'));

  // The transcripts, one file per (directory × form × depth). Legacy-prefixed and bare names, the
  // project-entry directory the brand owns, a `.jsonl.bak` (carried as a copy) and a non-transcript.
  const files = {
    top: write(path.join(sessionsDir, `${PREFIX}${U[0]}.jsonl`), transcriptLine(`${PREFIX}${U[0]}`)),
    topBare: write(path.join(sessionsDir, `${U[1]}.jsonl`), transcriptLine(U[1])),
    deep2: write(path.join(sessionsDir, 'proj-a', `${U[2]}.jsonl`), transcriptLine(U[2])),
    deep3: write(path.join(sessionsDir, 'proj-a', 'deep', `${U[3]}.jsonl`), transcriptLine(U[3])),
    projectEntry: write(path.join(sessionsDir, PROJECT_ENTRY, `${U[4]}.jsonl`), transcriptLine(U[4])),
    keptText: write(path.join(sessionsDir, 'proj-a', 'note.txt'), 'owner text\n'),
    liveTop: write(path.join(liveSessions, `${PREFIX}${U[5]}.jsonl`), transcriptLine(`${PREFIX}${U[5]}`)),
    liveDeep2: write(path.join(liveSessions, 'proj-l', `${U[6]}.jsonl`), transcriptLine(U[6])),
    liveDeep3: write(path.join(liveSessions, 'proj-l', 'deep', `${U[7]}.jsonl`), transcriptLine(U[7])),
    liveBak: write(path.join(liveSessions, `${U[8]}.jsonl.bak`), transcriptLine(U[8])),
    liveOther: write(path.join(sourceRoot, LIVE_DATA_DIR_NAME, 'other.txt'), 'not a transcript\n'),
    dataTop: write(path.join(dataSessions, `${PREFIX}${U[9]}.jsonl`), transcriptLine(`${PREFIX}${U[9]}`)),
    dataDeep2: write(path.join(dataSessions, 'proj-d', `${U[10]}.jsonl`), transcriptLine(U[10])),
    dataDeep3: write(path.join(dataSessions, 'proj-d', 'deep', `${U[11]}.jsonl`), transcriptLine(U[11])),
    dataNotes: write(path.join(dataSessions, 'notes.txt'), 'carried bytes\n'),
  };
  // A test that needs a CLASH seeds the extra copies itself (`seeds`) and hands back the files whose
  // `jsonl_path` cells it wants seeded, so one fixture covers all three classes.
  const extra = typeof seeds === 'function' ? (seeds({ files, sessionsDir, liveSessions, dataSessions, sourceRoot, write, transcriptLine }) || []) : [];

  // The legacy brain and its identity file, in the layout's own data dir: a real hub has both, and the
  // split layout's pinned data dir is the only place the run reads them from. The brain is a tiny,
  // census-clean SQLite file (the manifest's own two `plain` columns).
  const brain = new DatabaseSync(path.join(dataDir, LEGACY.brainDbFile));
  brain.exec('CREATE TABLE "brain_local_seq" (id TEXT, next_seq INTEGER)');
  brain.prepare('INSERT INTO "brain_local_seq" (id, next_seq) VALUES (?, ?)').run('brain', 7);
  brain.close();
  write(path.join(dataDir, LEGACY.brainIdentityFile), `${JSON.stringify({ instanceId: `${PREFIX}example-box-0001`, createdAt: '2026-01-01T00:00:00Z' })}\n`);

  // An --apply refuses an assumed default, so the legacy home declares its telemetry settings.
  // NO data-dir and NO sessions-dir key is in this file (the hub shape: the pin lives in the unit).
  write(path.join(dataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');

  // The two databases, in the layout's own data dir, holding a path cell per directory (the covered
  // family) plus a path cell naming the directory itself (`ctm_sessions.project_path`).
  const core = new DatabaseSync(path.join(dbDir, 'core.db'));
  core.exec(ddlFor('core.db', 'agent_sessions', 'agent_session_id'));
  core.exec(ddlFor('core.db', 'ctm_sessions', 'id'));
  const insertAgent = core.prepare('INSERT INTO "agent_sessions" ("agent_session_id", "ctm_session_id", "jsonl_path") VALUES (?, ?, ?)');
  const insertSession = core.prepare('INSERT INTO "ctm_sessions" ("id", "provider", "project_path") VALUES (?, ?, ?)');
  const covered = [files.liveTop, files.liveDeep2, files.liveDeep3, files.dataTop, files.dataDeep2, files.dataDeep3];
  covered.forEach((file, index) => insertAgent.run(`${PREFIX}${U[index + 5]}`, U[index + 5], file));
  extra.forEach((file, index) => insertAgent.run(`${PREFIX}${U[12]}${index}`, `extra-${index}`, file));
  insertSession.run(U[0], LEGACY.stateDirId, path.join(sessionsDir, 'proj-a'));
  insertSession.run(U[1], LEGACY.stateDirId, path.join(liveSessions, 'proj-l'));
  insertSession.run(U[2], LEGACY.stateDirId, path.join(dataSessions, 'proj-d'));
  core.close();

  const tm = new DatabaseSync(path.join(dbDir, 'task-manager.db'));
  tm.exec(ddlFor('task-manager.db', 'transcript_files', 'jsonl_path'));
  const insertTranscript = tm.prepare('INSERT INTO "transcript_files" ("jsonl_path", "agent_session_id") VALUES (?, ?)');
  covered.forEach((file, index) => insertTranscript.run(file, `${PREFIX}${U[index + 5]}`));
  extra.forEach((file, index) => insertTranscript.run(file, `${PREFIX}${U[12]}${index}`));
  tm.close();

  return {
    base, machineHome, sourceRoot, toHome, dataDir, dbDir, unitPath,
    sessionsDir, liveSessions, dataSessions, files, covered, extra,
  };
}

// The target of a migrated file: `<target home>/<current home dir>/<rel under the legacy home>`.
const targetRoot = (f) => path.join(f.toHome, CURRENT.homeDirName);
const targetSessionsDir = (f) => path.join(targetRoot(f), SESSIONS_DIR_NAME);
const movedRel = (f, file) => path.relative(f.sourceRoot, file).split(path.sep).join('/');

function supervisorStoppedExec(file, args = []) {
  if (file === 'launchctl' && args[0] === 'print') return { status: 1, stdout: '', stderr: '' };
  if (file === 'systemctl' && args.includes('is-active')) return { status: 0, stdout: 'inactive\n', stderr: '' };
  return { status: 0, stdout: '', stderr: '' };
}

function applyOptions(f, { brand = BRANDS[0].brand, extra = {} } = {}) {
  const m = createMaps({ legacy: brand.legacy, current: brand.current, fromHome: f.machineHome, toHome: f.toHome });
  return {
    from: f.sourceRoot,
    home: f.toHome,
    verb: 'apply',
    homedir: f.toHome,
    brand,
    unitPath: f.unitPath,
    manifests: { columns: renamedColumns(m), files: renamedFiles(m) },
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

// The twin-restore counts, as the run reports them: they ride the file step's own `applied` stats
// (index.js `sessionsBakStage`), which is also where the run summary reads them from
// (`formatSessionsConsolidated`), and which a RESUMED run restores from the journal. A dry run never
// reaches the apply step, so it has none -- read as zeros, exactly as the summary prints them.
const bakCounts = (result) => {
  const applied = (result && result.files && result.files.applied) || {};
  return { restored: applied.bakRestored || 0, ambiguous: applied.bakAmbiguous || 0 };
};

const readColumn = (dbPath, table, column) => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(`SELECT "${column}" AS v FROM "${table}" ORDER BY rowid`).all().map((row) => row.v);
  } finally {
    db.close();
  }
};

const jsonlUnder = (dir) => {
  let names;
  try { names = fs.readdirSync(dir, { recursive: true }); } catch { return null; } // HANDLE: an absent directory holds none
  return names.filter((name) => String(name).endsWith('.jsonl')).sort();
};

// A clash fixture: a source file and its twin, one on each side, and the archive a shorter copy lands in.
const lineOf = (id) => transcriptLine(id);
const archiveOf = (f, tag, rel) => path.join(targetRoot(f), 'legacy-archive', CLASH_ARCHIVE_DIR, tag, ...rel.split('/'));

// The spelling the id resolver MINTS when no plain log exists anywhere (`packages/shared/session-id.js:165`
// `mintSessionId`: the CURRENT prefix) and its probe order (the CARRIED legacy prefix first, `:92`). The
// two coincide in tools and part in the export, so no expectation below may assume either spelling.
const resolvedId = (bare) => `${CURRENT.identityPrefix}${bare}`;
const probeOrder = () => [...new Set([LEGACY.identityPrefix, CURRENT.identityPrefix])];

// A transcript line tagged with the CURRENT brand's spellings, which the `session-meta-jsonl` transform
// leaves byte-identical in BOTH layouts (`transcriptLine` above writes the LEGACY tags, which that
// transform re-tags -- a byte comparison of such a file is about the transform, not about this step).
const currentTaggedLine = (sessionId) => `${JSON.stringify({
  type: 'session_meta', provider: slugOf(BRANDS[0].brand), version: `${slugOf(BRANDS[0].brand)}-jsonl-v1`, sessionId, agentKind: '', cwd: '', label: '',
})}\n`;

module.exports = {
  fixture,
  applyOptions,
  write,
  transcriptLine,
  ddlFor,
  renamedColumns,
  renamedFiles,
  targetRoot,
  targetSessionsDir,
  movedRel,
  readColumn,
  jsonlUnder,
  bakCounts,
  supervisorStoppedExec,
  lineOf,
  archiveOf,
  resolvedId,
  probeOrder,
  currentTaggedLine,
  slugOf,
  cur,
  COLUMNS,
  FILE_CLASSES,
  MIGRATE_DIR,
  BRANDS,
  EXPORT_SPELLINGS,
  EXPORT_CURRENT,
  PREFIX,
  SLUG,
  PROJECT_ENTRY,
  U,
  HOME_DIR_NAME,
  DATA_DIR_NAME,
  LIVE_DATA_DIR_NAME,
  SESSIONS_DIR_NAME,
  CLASH_ARCHIVE_DIR,
};
