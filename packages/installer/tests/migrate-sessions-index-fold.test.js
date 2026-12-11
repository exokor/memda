'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// TWO INDEXED CLASH COPIES COLLIDE ON A PATH-KEYED TABLE
// (packages/installer/lib/migrate/engine.js `foldClashRows`).
//
// `task-manager.db transcript_files.jsonl_path` is the table's PRIMARY KEY
// (packages/ctm/lib/transcript-store/parts/01-ensure-transcript.js:254), and
// `transcript_byte_backfill_ranges.jsonl_path` is another (:311); `transcript_events.jsonl_path`
// (:280) and `conversation_import_source_stats.jsonl_path` (:332) CARRY the same column. When a clash
// group is classified IDENTICAL or LINE-PREFIX (sessions-consolidate.js) and such a table holds a row
// for MORE THAN ONE copy of the group, both rows rewrite to the ONE consolidated name and SQLite
// refuses the whole run with `UNIQUE constraint failed`.
//
// What this file pins, read off the run's own result and the target databases:
//
//   (1) AN IDENTICAL PAIR, BOTH INDEXED -> ONE ROW. The row whose OLD path is the carried copy (for
//       identical twins: the first in source order) is kept; the other is FOLDED (deleted), counted.
//   (2) A PREFIX PAIR, BOTH INDEXED -> THE LONGER COPY'S ROW. Its events are intact -- no event of the
//       carried copy is lost, and the events left under the consolidated name are exactly its own.
//   (3) A CHILD TABLE KEYED BY `(jsonl_path, ...)` folds the same way, and the KEPT row is the carried
//       copy's (its own offsets survive).
//   (4) A PREFIX PAIR WITH ONLY THE SHORTER COPY INDEXED IS NOT A COLLISION: the row is REWRITTEN to
//       the consolidated name (`rewritten_shorter`), its offset stays below the carried file's size.
//   (5) TWO ROWS THAT NAME DIFFERENT HISTORIES REFUSE (exit 1): a differing identity column
//       (agent_session_id) is never folded, and the refusal names the table, the count and the group's
//       directory names only -- never a row and never a file.
//   (6) THE COUNT LINE, printed always: `sessions index rows: folded=<n> rewritten_shorter=<n>
//       refused=<n>`, all zeros on a clash-free run.
//   (7) A DIVERGENT GROUP (two copies that are neither identical nor one a prefix of the other) reaches
// the engine too. Its two rows name two different histories, so folding one would delete
//       a session: instead the engine MOVES the non-carried row onto its ARCHIVED copy's own path
//       (`<target>/legacy-archive/sessions-clash/<dir tag>/<name>`, counted `redir=`). Neither row is
//       deleted and the run does not refuse.
//
// Safety: the fixtures are SYNTHETIC, under `fs.mkdtempSync(os.tmpdir())` and asserted to be there
// before the first write. No real data home, no ~/.claude, no ~/.codex, no service, no port, no
// network. Every id is INVENTED and every name is DERIVED from brand.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate, formatMigrate } = require('../lib/migrate');
const { createMaps } = require('../lib/migrate/maps');
const { migrateDb, MigrateRefusal } = require('../lib/migrate/engine');
const { CURRENT, LEGACY } = require('../lib/brand');
const { stoppedCheckout } = require('./helpers');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const COLUMNS = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8'));
const FILE_CLASSES = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'file-classes.json'), 'utf8'));

const PREFIX = LEGACY.identityPrefix;
const SESSIONS_DIR_NAME = 'sessions';
const LIVE_DATA_DIR_NAME = 'live-data';
const DATA_DIR_NAME = 'data';
const TM_DB = 'task-manager.db';

// INVENTED uuids (never a real session id), one per seeded transcript.
const U = Array.from({ length: 6 }, (_, index) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`);
const lineOf = (id) => JSON.stringify({
  type: 'session_meta', provider: LEGACY.stateDirId, version: `${LEGACY.stateDirId}-jsonl-v1`, sessionId: id,
  agentKind: '', cwd: '', label: '',
}) + '\n';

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

// The manifest's own column list for one table, as all-TEXT DDL with `pk` as the PRIMARY KEY -- the
// shape `ddlFor` uses in the sibling migrate tests. The columns are the manifest's, so the engine
// classifies exactly the ones the product's schema has.
const ddlFor = (dbKey, table, pk) => {
  const columns = Object.keys(COLUMNS.dbs[dbKey].tables[table]);
  assert.ok(columns.includes(pk), `${table}.${pk} is not a manifest column`);
  return `CREATE TABLE "${table}" (${columns.map((name) => (name === pk ? `"${name}" TEXT PRIMARY KEY` : `"${name}" TEXT`)).join(', ')})`;
};

// `transcript_events` as the product declares it (packages/ctm/lib/transcript-store/parts/
// 01-ensure-transcript.js:268): an AUTOINCREMENT id, `jsonl_path` merely carried, and the
// UNIQUE(agent_session_id, event_hash) that makes a duplicate event impossible.
function transcriptEventsDdl() {
  const columns = Object.keys(COLUMNS.dbs[TM_DB].tables.transcript_events);
  const body = columns.map((name) => {
    if (name === 'id') return '"id" INTEGER PRIMARY KEY AUTOINCREMENT';
    if (name === 'jsonl_path') return '"jsonl_path" TEXT NOT NULL';
    if (name === 'event_hash') return '"event_hash" TEXT NOT NULL';
    if (name === 'agent_session_id') return '"agent_session_id" TEXT NOT NULL';
    return `"${name}" TEXT`;
  });
  return `CREATE TABLE "transcript_events" (${body.join(', ')}, UNIQUE("agent_session_id", "event_hash"))`;
}

// The synthetic probe table: `jsonl_path` is in a unique key, but NOT ALONE -- the key is
// (jsonl_path, ctm_session_id). Two source rows whose ctm_session_id is the same therefore collide
// once their paths are rewritten onto one consolidated name, and the run must REFUSE by name rather
// than delete one of them (the fold predicate, verify.js `isSoleUniqueKey`).
const PROBE_TABLE = 'sessions_fold_probe';
const PROBE_DDL = `CREATE TABLE "${PROBE_TABLE}" (
  "jsonl_path" TEXT NOT NULL,
  "ctm_session_id" TEXT NOT NULL,
  "note" TEXT,
  UNIQUE("jsonl_path", "ctm_session_id")
)`;
// The probe table's manifest declaration: `jsonl_path` is a path class (so the engine rewrites it),
// the other two are `semantic` (carried verbatim, so only the path changes).
const PROBE_COLUMNS = { jsonl_path: 'path', ctm_session_id: 'semantic', note: 'semantic' };

const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
};

const insertRow = (db, table, row) => {
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
    .run(...columns.map((c) => row[c]));
};

// ── the fixture ───────────────────────────────────────────────────────────────────────────────────
//
//   <base>/example-home/<LEGACY home dir>                the legacy home (--from)
//   .../sessions, .../live-data/sessions, .../data/sessions   the three transcript directories
//   <base>/example-target                                the new HOME (--home)
//
// The flat layout (the unit pins `CTM_DATA_DIR=<home>/data`), so the databases are where the file
// plan's own data area already looks and this file measures the INDEX fold and nothing else.
// `task-manager.db` is seeded with `transcript_files`, `transcript_byte_backfill_ranges`,
// `transcript_events` and `conversation_import_source_stats` and NO rows: each test inserts exactly the
// rows its class needs (`f.mutate`), then runs the migrator.
//
// `core` adds `<home>/data/core.db` with `agent_sessions` / `ctm_sessions`, and `probe` adds the
// synthetic `sessions_fold_probe` (a COMPOSITE unique key that CONTAINS the path column) to
// `task-manager.db`. Both are off by default, so the tests that do not need them see the schema they
// always did. `applyOptions` declares each in the manifest it hands the run.
function fixture(t, { core = false, probe = false } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-sessions-index-fold-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.ok(base.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${base}`);

  // Hermetic TMPDIR (the same hardening migrate-identity-report.test.js carries). The run's
  // stale-staging sweep PROBES THE SYSTEM TEMP DIR with the real fs (`staleCandidates()`,
  // run-staging.js: "The system temp dir is PROBED with the real fs, not the caller's seam") and
  // REFUSES a `.migrate-stage-*` candidate it cannot prove stale. Under the runner several test files
  // share one TMPDIR, so another file's dry run is a candidate here: a `mkdtemp` root is brief but its
  // owner marker lands only just after it, and until it does the name carries no pid either -- exactly
  // the "cannot prove ... is stale" refusal, which fails a run that has nothing to do with it. This
  // fixture's own temp dir keeps every candidate the sweep can find this run's own (set here, restored
  // in `t.after`, never at module top level). It also stops this file leaking stage roots for others.
  const privateTmp = path.join(base, 'tmp');
  fs.mkdirSync(privateTmp, { recursive: true });
  const savedTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = privateTmp;
  t.after(() => {
    if (savedTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = savedTmpdir;
  });

  const machineHome = path.join(base, 'example-home');
  const sourceRoot = path.join(machineHome, LEGACY.homeDirName);
  const toHome = path.join(base, 'example-target');
  const dataDir = path.join(sourceRoot, DATA_DIR_NAME);
  const sessionsDir = path.join(sourceRoot, SESSIONS_DIR_NAME);
  const liveSessions = path.join(sourceRoot, LIVE_DATA_DIR_NAME, SESSIONS_DIR_NAME);
  const dataSessions = path.join(dataDir, SESSIONS_DIR_NAME);
  fs.mkdirSync(toHome, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(liveSessions, { recursive: true });
  fs.mkdirSync(dataSessions, { recursive: true });

  const unitPath = path.join(machineHome, '.config', 'systemd', 'user', LEGACY.serviceUnit);
  write(unitPath, [
    '[Unit]', 'Description=legacy ctm', '', '[Service]',
    `Environment=HOME=${machineHome}`,
    `Environment=CTM_DATA_DIR=${dataDir}`,
    `Environment=${LEGACY.brainDataDirEnv}=${dataDir}`,
    'Restart=on-failure', '', '[Install]', 'WantedBy=default.target', '',
  ].join('\n'));

  // The legacy brain and its identity file: a hub has both, and the brain is a `db` entry of its own.
  const brain = new DatabaseSync(path.join(dataDir, LEGACY.brainDbFile));
  brain.exec('CREATE TABLE "brain_local_seq" (id TEXT, next_seq INTEGER)');
  brain.prepare('INSERT INTO "brain_local_seq" (id, next_seq) VALUES (?, ?)').run('brain', 7);
  brain.close();
  write(path.join(dataDir, LEGACY.brainIdentityFile), `${JSON.stringify({ instanceId: `${PREFIX}example-box-0001`, createdAt: '2026-01-01T00:00:00Z' })}\n`);
  write(path.join(dataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');

  const tmPath = path.join(dataDir, TM_DB);
  const tm = new DatabaseSync(tmPath);
  tm.exec(ddlFor(TM_DB, 'transcript_files', 'jsonl_path'));
  tm.exec(ddlFor(TM_DB, 'transcript_byte_backfill_ranges', 'jsonl_path'));
  tm.exec(ddlFor(TM_DB, 'conversation_import_source_stats', 'source_id'));
  tm.exec(transcriptEventsDdl());
  // A path column inside a COMPOSITE unique key: the engine may NOT fold it (the fold predicate asks
  // for a column that is ALONE a unique key), so a rewrite that collides refuses through
  // `column_constraint` instead of deleting a row.
  if (probe) tm.exec(PROBE_DDL);
  tm.close();

  const corePath = path.join(dataDir, 'core.db');
  if (core) {
    const db = new DatabaseSync(corePath);
    db.exec(ddlFor('core.db', 'agent_sessions', 'agent_session_id'));
    db.exec(ddlFor('core.db', 'ctm_sessions', 'id'));
    db.close();
  }

  return {
    base, machineHome, sourceRoot, toHome, dataDir, unitPath, sessionsDir, liveSessions, dataSessions, tmPath, corePath, probe,
    mutate(fn) {
      const db = new DatabaseSync(tmPath);
      try { fn(db, insertRow); } finally { db.close(); }
    },
    mutateCore(fn) {
      const db = new DatabaseSync(corePath);
      try { fn(db, insertRow); } finally { db.close(); }
    },
  };
}

const targetRoot = (f) => path.join(f.toHome, CURRENT.homeDirName);
const targetSessionsDir = (f) => path.join(targetRoot(f), SESSIONS_DIR_NAME);
const targetDb = (f) => path.join(targetRoot(f), DATA_DIR_NAME, TM_DB);

function supervisorStoppedExec(file, args = []) {
  if (file === 'launchctl' && args[0] === 'print') return { status: 1, stdout: '', stderr: '' };
  if (file === 'systemctl' && args.includes('is-active')) return { status: 0, stdout: 'inactive\n', stderr: '' };
  return { status: 0, stdout: '', stderr: '' };
}

// The run's manifest: the committed one, plus the probe table's declaration when the fixture created
// it (a manifest entry for an absent table is harmless, but declaring it only where it exists keeps
// every other test's run byte-for-byte what it was).
function manifestFor(f, m) {
  const columns = renamedColumns(m);
  if (f.probe) columns.dbs[m.mapName(TM_DB)].tables[m.mapName(PROBE_TABLE)] = PROBE_COLUMNS;
  return columns;
}

function applyOptions(f) {
  const brand = { legacy: LEGACY, current: CURRENT };
  const m = createMaps({ legacy: brand.legacy, current: brand.current, fromHome: f.machineHome, toHome: f.toHome });
  return {
    from: f.sourceRoot,
    home: f.toHome,
    verb: 'apply',
    homedir: f.toHome,
    brand,
    unitPath: f.unitPath,
    manifests: { columns: manifestFor(f, m), files: renamedFiles(m) },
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
  };
}

const readRows = (dbPath, table, columns = '*') => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(`SELECT ${columns} FROM "${table}" ORDER BY rowid`).all();
  } finally {
    db.close();
  }
};

const transcriptRow = (jsonlPath, { agentSessionId, ctmSessionId = agentSessionId, provider = LEGACY.stateDirId, offset = 0 } = {}) => ({
  jsonl_path: jsonlPath, agent_session_id: agentSessionId, ctm_session_id: ctmSessionId, provider, offset,
});

const eventRow = (jsonlPath, { agentSessionId, seq, hash }) => ({
  ctm_session_id: agentSessionId, agent_session_id: agentSessionId, provider: LEGACY.stateDirId,
  jsonl_path: jsonlPath, seq, role: 'user', timestamp: '2026-01-01T00:00:00Z', content: `event-${seq}`,
  byte_start: seq * 10, byte_end: (seq + 1) * 10, event_hash: hash, metadata_json: '{}',
});

// ── (1) an identical pair, both indexed: one row ──────────────────────────────────────────────────

test('an identical pair with both copies indexed folds to one row, and the kept row is the carried copy\'s', async (t) => {
  const name = `${PREFIX}${U[0]}.jsonl`;
  const body = lineOf(`${PREFIX}${U[0]}`);
  const f = fixture(t);
  const top = write(path.join(f.sessionsDir, name), body);
  const live = write(path.join(f.liveSessions, name), body);
  f.mutate((db, insert) => {
    insert(db, 'transcript_files', transcriptRow(top, { agentSessionId: `${PREFIX}${U[0]}`, offset: 40 }));
    insert(db, 'transcript_files', transcriptRow(live, { agentSessionId: `${PREFIX}${U[0]}`, offset: 40 }));
  });

  const result = await runMigrate(applyOptions(f));
  assert.notEqual(result.exitCode, 3, `an internal error: ${result.error && result.error.message}`);
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.files.sessions.identical, 1, 'the pair is classified identical');

  // ONE row, under the consolidated name, holding the CARRIED copy's own fields. For identical twins
  // the carried copy is the first in source order, i.e. `<home>/sessions/<name>`.
  const rows = readRows(targetDb(f), 'transcript_files');
  assert.equal(rows.length, 1, `one row survives (saw ${JSON.stringify(rows.map((r) => r.jsonl_path))})`);
  assert.equal(rows[0].jsonl_path, path.join(targetSessionsDir(f), name));
  assert.equal(rows[0].agent_session_id, `${PREFIX}${U[0]}`);
  assert.equal(fs.existsSync(rows[0].jsonl_path), true, 'the kept row names a file that exists');
  assert.deepEqual(result.sessionsIndexRows, { folded: 1, rewrittenShorter: 0, refused: 0, redir: 0 });
  assert.match(formatMigrate(result), /^ {2}sessions index rows: folded=1 rewritten_shorter=0 refused=0$/m);
});

// ── (2) a prefix pair, both indexed: the longer copy's row, events intact ─────────────────────────

test('a prefix pair with both copies indexed keeps the longer copy\'s row and leaves its events intact', async (t) => {
  const name = `${PREFIX}${U[1]}.jsonl`;
  const short = lineOf(`${PREFIX}${U[1]}`);
  const long = `${short}${lineOf(`${PREFIX}${U[1]}`)}`;
  const f = fixture(t);
  const top = write(path.join(f.sessionsDir, name), short);   // the older stub: archived
  const live = write(path.join(f.liveSessions, name), long);  // the longer copy: carried
  f.mutate((db, insert) => {
    insert(db, 'transcript_files', transcriptRow(top, { agentSessionId: `${PREFIX}${U[1]}`, offset: 10 }));
    insert(db, 'transcript_files', transcriptRow(live, { agentSessionId: `${PREFIX}${U[1]}`, offset: 200 }));
    // The carried copy's own events, in the child table.
    insert(db, 'transcript_events', eventRow(live, { agentSessionId: `${PREFIX}${U[1]}`, seq: 0, hash: 'h0' }));
    insert(db, 'transcript_events', eventRow(live, { agentSessionId: `${PREFIX}${U[1]}`, seq: 1, hash: 'h1' }));
  });

  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.files.sessions.prefix, 1, 'the pair is classified line-prefix');

  // The KEPT row is the longer copy's: its own offset came through, not the stub's.
  const rows = readRows(targetDb(f), 'transcript_files');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].jsonl_path, path.join(targetSessionsDir(f), name), 'the kept row is the carried copy\'s');
  assert.equal(Number(rows[0].offset), 200, 'the kept row carries the longer copy\'s own offset');
  // The carried file is the LONGER copy: both of its records are there (the stub has one). Compared by
  // RECORD, not by bytes: the `session-meta-jsonl` transform re-tags `provider`/`version` with the
  // current brand, so in the export layout the bytes differ from the source's on purpose.
  const carried = fs.readFileSync(rows[0].jsonl_path, 'utf8').split('\n').filter(Boolean);
  assert.equal(carried.length, 2, 'the carried file holds both records of the longer copy');
  for (const line of carried) assert.equal(JSON.parse(line).sessionId, `${PREFIX}${U[1]}`);

  // Its events are INTACT: same count, same order, same hashes, all naming the carried file.
  const events = readRows(targetDb(f), 'transcript_events', 'seq, event_hash, jsonl_path, agent_session_id');
  assert.deepEqual(events.map((e) => [Number(e.seq), e.event_hash, e.jsonl_path, e.agent_session_id]), [
    [0, 'h0', rows[0].jsonl_path, `${PREFIX}${U[1]}`],
    [1, 'h1', rows[0].jsonl_path, `${PREFIX}${U[1]}`],
  ], 'exactly the carried row\'s events, nothing lost and nothing invented');
  assert.deepEqual(result.sessionsIndexRows, { folded: 1, rewrittenShorter: 0, refused: 0, redir: 0 });
});

// ── (3) a child table keyed by (jsonl_path, …) folds the same way ─────────────────────────────────

test('a child table keyed by jsonl_path folds the shorter copy\'s row and keeps the carried one', async (t) => {
  const name = `${PREFIX}${U[2]}.jsonl`;
  const short = lineOf(`${PREFIX}${U[2]}`);
  const long = `${short}${lineOf(`${PREFIX}${U[2]}`)}`;
  const f = fixture(t);
  const top = write(path.join(f.sessionsDir, name), short);
  const live = write(path.join(f.liveSessions, name), long);
  const rangeRow = (jsonlPath, { nextOffset, endOffset }) => ({
    jsonl_path: jsonlPath, source_id: `${LEGACY.stateDirId}-source-a`, ctm_session_id: `${PREFIX}${U[2]}`,
    agent_session_id: `${PREFIX}${U[2]}`, provider: LEGACY.stateDirId, start_offset: 0, end_offset: endOffset,
    next_offset: nextOffset, partial_line: '', reset_reason: '', status: 'pending', last_error: '',
  });
  f.mutate((db, insert) => {
    insert(db, 'transcript_files', transcriptRow(top, { agentSessionId: `${PREFIX}${U[2]}`, offset: 10 }));
    insert(db, 'transcript_files', transcriptRow(live, { agentSessionId: `${PREFIX}${U[2]}`, offset: 200 }));
    insert(db, 'transcript_byte_backfill_ranges', rangeRow(top, { nextOffset: 10, endOffset: 10 }));
    insert(db, 'transcript_byte_backfill_ranges', rangeRow(live, { nextOffset: 200, endOffset: 200 }));
  });

  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));

  const ranges = readRows(targetDb(f), 'transcript_byte_backfill_ranges', 'jsonl_path, next_offset, agent_session_id');
  assert.equal(ranges.length, 1, 'the shorter copy\'s range row is folded away');
  assert.equal(ranges[0].jsonl_path, path.join(targetSessionsDir(f), name));
  assert.equal(Number(ranges[0].next_offset), 200, 'the kept range is the carried copy\'s own progress');
  assert.equal(ranges[0].agent_session_id, `${PREFIX}${U[2]}`);
  // One folded row in each of the two tables that held both copies.
  assert.deepEqual(result.sessionsIndexRows, { folded: 2, rewrittenShorter: 0, refused: 0, redir: 0 });
});

// ── (4) a prefix pair with only the shorter copy indexed: a rewrite, not a fold ───────────────────

test('a prefix pair with only the shorter copy indexed rewrites the row onto the carried file', async (t) => {
  const name = `${PREFIX}${U[3]}.jsonl`;
  const short = lineOf(`${PREFIX}${U[3]}`);
  const long = `${short}${lineOf(`${PREFIX}${U[3]}`)}`;
  const f = fixture(t);
  const top = write(path.join(f.sessionsDir, name), short);
  write(path.join(f.liveSessions, name), long);
  f.mutate((db, insert) => {
    // ONLY the shorter copy is indexed: no collision, and its offset is still below the carried file.
    insert(db, 'transcript_files', transcriptRow(top, { agentSessionId: `${PREFIX}${U[3]}`, offset: 10 }));
  });

  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.files.sessions.prefix, 1);

  const rows = readRows(targetDb(f), 'transcript_files');
  assert.equal(rows.length, 1, 'the row is carried forward, never dropped');
  assert.equal(rows[0].jsonl_path, path.join(targetSessionsDir(f), name), 'rewritten onto the consolidated name');
  assert.equal(Number(rows[0].offset), 10, 'its offset is untouched');
  assert.equal(fs.statSync(rows[0].jsonl_path).size > 10, true, 'its offset is still inside the carried file');
  assert.deepEqual(result.sessionsIndexRows, { folded: 0, rewrittenShorter: 1, refused: 0, redir: 0 });
  assert.match(formatMigrate(result), /^ {2}sessions index rows: folded=0 rewritten_shorter=1 refused=0$/m);
});

// ── (5) two different histories under one name refuse ─────────────────────────────────────────────

test('two rows for one consolidated name that name different histories refuse, with no row data printed', async (t) => {
  const name = `${PREFIX}${U[4]}.jsonl`;
  const body = lineOf(`${PREFIX}${U[4]}`);
  const f = fixture(t);
  const top = write(path.join(f.sessionsDir, name), body);
  const live = write(path.join(f.liveSessions, name), body);
  f.mutate((db, insert) => {
    // Identical BYTES (the pair is classified identical), but the two rows name different histories:
    // folding one would silently discard the other's session.
    insert(db, 'transcript_files', transcriptRow(top, { agentSessionId: `${PREFIX}${U[4]}`, offset: 10 }));
    insert(db, 'transcript_files', transcriptRow(live, { agentSessionId: `${PREFIX}${U[5]}`, offset: 10 }));
  });

  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 1, 'two histories under one name is a refusal, not a fold');

  const line = result.refusals.find((item) => item.includes('differ from the carried copy'));
  assert.ok(line, `the refusal names the table and the directories: ${JSON.stringify(result.refusals)}`);
  assert.match(line, /^refusing task-manager\.db: transcript_files: 1 row\(s\) for one consolidated transcript under live-data\/sessions, sessions differ from the carried copy's row$/);
  // NEVER a row: neither a file name nor a session id appears in the refusal or the summary.
  for (const text of [line, formatMigrate(result)]) {
    assert.equal(text.includes('.jsonl'), false, 'no file name');
    assert.equal(text.includes(U[4]), false, 'no session id');
    assert.equal(text.includes(U[5]), false, 'no session id');
  }
  assert.equal(result.sessionsIndexRows.refused, 1);
  assert.equal(result.sessionsIndexRows.folded, 0, 'nothing was folded: the run refused');
  // Nothing was written under the target.
  assert.equal(fs.existsSync(targetDb(f)), false, 'no migrated database');
  assert.equal(fs.existsSync(path.join(targetRoot(f), SESSIONS_DIR_NAME)), false, 'no sessions tree');
});

// ── (6) the count line, all zeros on a clash-free run ─────────────────────────────────────────────

test('the index-rows line is printed with all zeros on a clash-free run', async (t) => {
  const f = fixture(t);
  write(path.join(f.sessionsDir, `${PREFIX}${U[0]}.jsonl`), lineOf(`${PREFIX}${U[0]}`));
  write(path.join(f.liveSessions, `${PREFIX}${U[1]}.jsonl`), lineOf(`${PREFIX}${U[1]}`));
  f.mutate((db, insert) => {
    insert(db, 'transcript_files', transcriptRow(path.join(f.sessionsDir, `${PREFIX}${U[0]}.jsonl`), { agentSessionId: `${PREFIX}${U[0]}` }));
  });

  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.deepEqual(result.files.sessions, {
    moved: 1, fromLiveData: 1, fromData: 0, identical: 0, prefix: 0, divergent: 0, archived: 0, divergentPaths: [], divergentByDir: [], refusals: [],
  });
  assert.deepEqual(result.sessionsIndexRows, { folded: 0, rewrittenShorter: 0, refused: 0, redir: 0 });
  assert.match(formatMigrate(result), /^ {2}sessions clashes: identical=0 prefix=0 divergent=0$/m);
  assert.match(formatMigrate(result), /^ {2}sessions index rows: folded=0 rewritten_shorter=0 refused=0$/m);
  // A dry run, which never reaches the engine, reports the same zeros.
  const dry = await runMigrate({ ...applyOptions(f), dryRun: true });
  assert.equal(dry.exitCode, 0, dry.refusals.join('\n'));
  assert.deepEqual(dry.sessionsIndexRows, { folded: 0, rewrittenShorter: 0, refused: 0, redir: 0 });
});

// ── (7) a table that CARRIES the path keeps every copy's rows (the correction) ────────────────────
//
// `transcript_events` keys its rows by `id` with UNIQUE(agent_session_id, event_hash)
// (01-ensure-transcript.js:276-291) and `conversation_import_source_stats` by `source_id` (:329-332):
// in neither does a path rewrite collide, so NO row may be folded. Both copies' rows are carried onto
// the one consolidated name.

test('tables that merely carry the path keep every copy\'s rows: events and import stats are never folded', async (t) => {
  const name = `${PREFIX}${U[0]}.jsonl`;
  const body = lineOf(`${PREFIX}${U[0]}`);
  const f = fixture(t);
  const top = write(path.join(f.sessionsDir, name), body);
  const live = write(path.join(f.liveSessions, name), body);
  const statRow = (jsonlPath, sourceId) => ({
    source_id: sourceId, ctm_session_id: `${PREFIX}${U[0]}`, jsonl_path: jsonlPath, cursor_offset: 12,
    file_size: body.length, bytes_read: 12, rows_committed: 1, cycle_ms: 3, cursor_resets: 0,
    last_reset_reason: '', low_progress: 0,
  });
  f.mutate((db, insert) => {
    // (a) the foldable table: both copies indexed -> one row after the run.
    insert(db, 'transcript_files', transcriptRow(top, { agentSessionId: `${PREFIX}${U[0]}` }));
    insert(db, 'transcript_files', transcriptRow(live, { agentSessionId: `${PREFIX}${U[0]}` }));
    // (b) the child table: a DISTINCT event_hash per copy, so BOTH rows can exist under the real
    // UNIQUE(agent_session_id, event_hash), and the same agent_session_id so the identity check would
    // have folded them had the column been foldable.
    insert(db, 'transcript_events', eventRow(top, { agentSessionId: `${PREFIX}${U[0]}`, seq: 0, hash: 'top-0' }));
    insert(db, 'transcript_events', eventRow(live, { agentSessionId: `${PREFIX}${U[0]}`, seq: 0, hash: 'live-0' }));
    // (c) the import cursor table, keyed by source_id.
    insert(db, 'conversation_import_source_stats', statRow(top, 'fold-source-a'));
    insert(db, 'conversation_import_source_stats', statRow(live, 'fold-source-b'));
  });
  const before = {
    events: readRows(f.tmPath, 'transcript_events').length,
    stats: readRows(f.tmPath, 'conversation_import_source_stats').length,
  };

  const result = await runMigrate(applyOptions(f));
  assert.notEqual(result.exitCode, 3, `an internal error: ${result.error && result.error.message}`);
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  const consolidated = path.join(targetSessionsDir(f), name);

  // Only the foldable table loses a row, and only one.
  assert.equal(readRows(targetDb(f), 'transcript_files').length, 1, 'transcript_files is folded to one row');
  assert.deepEqual(result.sessionsIndexRows, { folded: 1, rewrittenShorter: 0, refused: 0, redir: 0 });

  // Every event of BOTH copies survives, each naming the consolidated file: nothing is lost.
  const events = readRows(targetDb(f), 'transcript_events', 'event_hash, jsonl_path, agent_session_id');
  assert.equal(events.length, before.events, `the event count is unchanged (was ${before.events})`);
  assert.deepEqual(events.map((e) => e.event_hash).sort(), ['live-0', 'top-0'], 'exactly the two seeded events');
  for (const event of events) {
    assert.equal(event.jsonl_path, consolidated, 'every event names the consolidated file');
    assert.equal(event.agent_session_id, `${PREFIX}${U[0]}`);
  }

  // Both import cursors survive too, rewritten onto the same file.
  const stats = readRows(targetDb(f), 'conversation_import_source_stats', 'source_id, jsonl_path, cursor_offset');
  assert.equal(stats.length, before.stats, `the import-stat count is unchanged (was ${before.stats})`);
  for (const stat of stats) assert.equal(stat.jsonl_path, consolidated, 'every import cursor names the consolidated file');
  assert.deepEqual(stats.map((s) => s.source_id).sort(), ['fold-source-a', 'fold-source-b']);
});

// ── (8) a whole session record is never deleted (core.db agent_sessions) ──────────────────────────

test('core.db agent_sessions keeps both session records, both naming the consolidated file', async (t) => {
  const name = `${PREFIX}${U[2]}.jsonl`;
  const body = lineOf(`${PREFIX}${U[2]}`);
  const f = fixture(t, { core: true });
  const top = write(path.join(f.sessionsDir, name), body);
  const live = write(path.join(f.liveSessions, name), body);
  f.mutateCore((db, insert) => {
    // Two DIFFERENT sessions that happen to point at the two identical copies. `agent_sessions` keys
    // by `agent_session_id`, so a path rewrite cannot collide, and folding either row would delete a
    // session the user still has.
    insert(db, 'agent_sessions', { agent_session_id: `${PREFIX}${U[2]}`, ctm_session_id: U[3], jsonl_path: top });
    insert(db, 'agent_sessions', { agent_session_id: `${PREFIX}${U[3]}`, ctm_session_id: U[4], jsonl_path: live });
  });

  const result = await runMigrate(applyOptions(f));
  assert.notEqual(result.exitCode, 3, `an internal error: ${result.error && result.error.message}`);
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  const consolidated = path.join(targetSessionsDir(f), name);

  const rows = readRows(path.join(targetRoot(f), DATA_DIR_NAME, 'core.db'), 'agent_sessions', 'agent_session_id, jsonl_path');
  assert.equal(rows.length, 2, 'both session records survive');
  for (const row of rows) assert.equal(row.jsonl_path, consolidated, 'both name the consolidated file');
  assert.deepEqual(rows.map((r) => r.agent_session_id).sort(), [`${PREFIX}${U[2]}`, `${PREFIX}${U[3]}`].sort());
  // Nothing was folded anywhere: only `transcript_files`-shaped keys are foldable, and none was seeded.
  assert.deepEqual(result.sessionsIndexRows, { folded: 0, rewrittenShorter: 0, refused: 0, redir: 0 });
});

// ── (9) a path column inside a COMPOSITE unique key refuses, and deletes nothing ──────────────────

test('a path column inside a composite unique key is not folded: the collision refuses through column_constraint', async (t) => {
  const name = `${PREFIX}${U[4]}.jsonl`;
  const body = lineOf(`${PREFIX}${U[4]}`);
  const f = fixture(t, { probe: true });
  assert.equal(f.probe, true, 'the probe table was created');
  const top = write(path.join(f.sessionsDir, name), body);
  const live = write(path.join(f.liveSessions, name), body);
  f.mutate((db, insert) => {
    // The unique key is (jsonl_path, ctm_session_id): the two rows differ only by their path, so the
    // rewrite onto ONE consolidated name collides.
    insert(db, PROBE_TABLE, { jsonl_path: top, ctm_session_id: 'probe-session', note: 'top' });
    insert(db, PROBE_TABLE, { jsonl_path: live, ctm_session_id: 'probe-session', note: 'live' });
  });

  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 1, 'a composite-key collision is the engine\'s named refusal');
  const refusal = result.refusals.join('\n');
  assert.match(refusal, /task-manager\.db/, refusal);
  assert.match(refusal, new RegExp(`${PROBE_TABLE}\\.jsonl_path`), refusal);
  assert.match(refusal, /UNIQUE constraint failed/, refusal);
  // NOTHING was deleted: the source still holds both probe rows, and the target left no database.
  assert.equal(readRows(f.tmPath, PROBE_TABLE).length, 2, 'the source keeps both rows');
  assert.equal(fs.existsSync(targetDb(f)), false, 'the refused run left no migrated database');

  // ... and the refusal IS `column_constraint`: the engine's own code, read off the MigrateRefusal.
  const m = createMaps({ legacy: LEGACY, current: CURRENT, fromHome: f.machineHome, toHome: f.toHome });
  const out = path.join(f.base, 'probe-out');
  fs.mkdirSync(out, { recursive: true });
  let error = null;
  try {
    migrateDb({ srcPath: f.tmPath, dstPath: path.join(out, TM_DB), dbFile: TM_DB, classes: manifestFor(f, m), maps: m });
  } catch (thrown) {
    error = thrown;
  }
  assert.ok(error instanceof MigrateRefusal, `expected a MigrateRefusal, got ${error && error.stack}`);
  assert.equal(error.code, 'column_constraint');
  assert.equal(error.details.table, PROBE_TABLE);
  assert.equal(error.details.column, 'jsonl_path');
  // The direct call folded nothing either: the source is untouched.
  assert.equal(readRows(f.tmPath, PROBE_TABLE).length, 2, 'still both rows after the direct call');
});

// ── (10) a divergent pair keeps BOTH rows: the loser's row is MOVED onto its archived copy ─────────
//
// Two copies that are neither identical nor one a prefix of the other name two
// different histories. `transcript_files.jsonl_path` is a PRIMARY KEY, so folding either row would
// delete a session; the engine MOVES the non-carried row onto the archived copy's own path instead. The
// run does not refuse and no row is lost.

test('a divergent pair keeps both index rows, the loser\'s pointing at its archived copy', async (t) => {
  const name = `${PREFIX}${U[3]}.jsonl`;
  // Equal-length bodies that differ after the meta line: neither is a prefix of the other (divergent),
  // and the sizes tie, so the carried copy is the first in source order -- `<home>/sessions/<name>`.
  const top = `${lineOf(`${PREFIX}${U[3]}`)}{"type":"user","side":"a"}\n`;
  const live = `${lineOf(`${PREFIX}${U[3]}`)}{"type":"user","side":"b"}\n`;
  assert.equal(top.length, live.length, 'the fixture relies on a size tie');
  const f = fixture(t);
  const topPath = write(path.join(f.sessionsDir, name), top);
  const livePath = write(path.join(f.liveSessions, name), live);
  f.mutate((db, insert) => {
    insert(db, 'transcript_files', transcriptRow(topPath, { agentSessionId: `${PREFIX}${U[3]}` }));
    insert(db, 'transcript_files', transcriptRow(livePath, { agentSessionId: `${PREFIX}${U[3]}` }));
  });

  const result = await runMigrate(applyOptions(f));
  assert.notEqual(result.exitCode, 3, `an internal error: ${result.error && result.error.message}`);
  assert.equal(result.exitCode, 0, `a divergent pair no longer refuses: ${result.refusals.join('\n')}`);
  assert.equal(result.files.sessions.divergent, 1, 'the pair is classified divergent');
  assert.deepEqual(result.files.sessions.divergentPaths, [name]);

  // The carried copy is `<home>/sessions/<name>` (the size tie keeps the first in source order): its
  // copy sits at the consolidated name, and the loser (`live-data/sessions`) is beside it, under the
  // archive tree, byte for byte (the archive class never transforms).
  const carried = path.join(targetSessionsDir(f), name);
  const archived = path.join(targetRoot(f), 'legacy-archive', 'sessions-clash', `${LIVE_DATA_DIR_NAME}-${SESSIONS_DIR_NAME}`, name);
  assert.equal(fs.readFileSync(archived, 'utf8'), live, 'the loser is archived byte for byte');
  assert.equal(fs.existsSync(carried), true, 'the carried copy is written under the consolidated name');

  // BOTH rows survive, each naming a file that exists: the carried row keeps the consolidated name and
  // the loser's row points at the archived file. Nothing is deleted and the two never share a path.
  const rows = readRows(targetDb(f), 'transcript_files', 'jsonl_path, agent_session_id');
  assert.deepEqual(rows.map((row) => row.jsonl_path).sort(), [archived, carried].sort(),
    'one row per history, no row deleted and no two rows sharing a path');
  for (const row of rows) {
    assert.equal(row.agent_session_id, `${PREFIX}${U[3]}`);
    assert.equal(fs.existsSync(row.jsonl_path), true, `the row names a file that exists: ${row.jsonl_path}`);
  }
  assert.deepEqual(result.sessionsIndexRows, { folded: 0, rewrittenShorter: 0, refused: 0, redir: 1 });
});
