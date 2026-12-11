'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// CARRIED SESSION IDs: the migrator never rewrites one -- not the id, not the transcript FILE NAME
// built from it, and not a kv key or path cell that names it.
//
// A coding session's id is `<brand prefix><bare id>` (packages/shared/session-id.js). It is an identity
// referenced OUTSIDE the databases (hub/pool sync map keys, session resource links, worker-report
// paths) and the transcript file under the sessions dir is NAMED after it
// (packages/ctm/lib/memda-transcript.js:14-16 `sessionPath(root, id) = <root>/<id>.jsonl`,
// :648-652 the reader probes both spellings), so a data move must carry the id the session was
// minted with. The public build reads BOTH prefixes; only NEW sessions get the current one.
//
// The defect this file pins: the file walk maps
// EVERY path segment through maps.mapName (packages/installer/lib/migrate/files.js:342-343, :361, :412 and the
// archiveDst at :57), so a transcript named `<prefix><uuid>.jsonl` arrives as
// `<current-prefix><uuid>.jsonl` while the id COLUMNS that name it (`ctm_sessions.id`,
// `agent_sessions.agent_session_id`, ... class `semantic`) keep the carried spelling, and an
// `agent_sessions.jsonl_path` cell (class `path`, which rewrites only the home-dir prefix) then
// points at a name that no longer exists. The stored session path must resolve to the carried
// transcript after migration, so the file name and the id columns cannot diverge.
//
// What this file proves, under the EXPORT brand pair (the run an exported build performs):
//   * the FILE NAMES are carried: `<prefix><uuid>.jsonl`, `<prefix><uuid>.jsonl.bak` and the
//     `<prefix><agent-kind>-<uuid>.jsonl` form reach the target byte-identical, at every depth the
//     manifest transforms (`sessions/*.jsonl`, `data/sessions/*/*.jsonl`);
//   * a non-id brand name in the SAME directory still moves (the negative control): `<brand>-history`
//     is a name the rename owns, exactly as `.memda` is;
//   * the id FIELD inside the transcript is carried, while the identifier fields the transform DOES
//     own (the brand object key, its `schema` tag, the version/provder tags) still move;
//   * a `path` cell naming the transcript keeps its basename, has its home-dir prefix rewritten, and
//     RESOLVES to the file the run wrote -- the run's verify step is ok and reports no mismatch;
//   * in tools (legacy === current) every one of these is a no-op: same name in, same name out.
//
// Every brand spelling here is DERIVED from brand.js (LEGACY.identityPrefix, LEGACY.spellings,
// renameSpelling), so the oss export's renamed twin runs the same assertions and no brand literal is
// pinned in this file. The uuids are invented.
//
// Safety: the fixture is SYNTHETIC, built under fs.mkdtempSync(os.tmpdir()) and asserted to be there
// before the first write. No real data home (~/.memda, ~/.memda, ~/.local/state/ctm-memda,
// ~/.cache/ctm-memda*), no ~/.claude, no ~/.codex, no service, no port and no network.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const { readManifest, verifyFiles } = require('../lib/migrate/files-manifest');
const { createMaps, makeMaps } = require('../lib/migrate/maps');
const { verifyDb } = require('../lib/migrate/verify');
const { CURRENT, LEGACY, renameSpelling } = require('../lib/brand');
const { stoppedCheckout } = require('./helpers');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const COLUMNS = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8'));
const FILE_CLASSES = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'file-classes.json'), 'utf8'));

// The NON-identity brand pair (the export's), the way tests/migrate-brand-read-classes.test.js:57-61
// builds it: brand.js CURRENT with the export's spellings.
const EXPORT_SPELLINGS = ['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda'];
const EXPORT_CURRENT = { ...CURRENT, spellings: EXPORT_SPELLINGS };
const BRAND = { legacy: LEGACY, current: EXPORT_CURRENT };
const cur = (value) => renameSpelling(value, LEGACY.spellings, EXPORT_SPELLINGS);
const maps = () => createMaps({ legacy: LEGACY, current: EXPORT_CURRENT });

// The brand vocabulary, all DERIVED (never a literal): the session-id prefix (`memda-`), the bare
// brand (`memda`) and this build's own current-side spellings of them (`memda-` / `memda`).
const PREFIX = LEGACY.identityPrefix;
const BARE = LEGACY.spellings.find((spelling) => /^[a-z]+$/.test(spelling));
const SLUG = LEGACY.stateDirId;
const CURRENT_PREFIX = cur(PREFIX);
const CURRENT_BARE = cur(BARE);

// Invented uuids: the two fs-path-free session ids the fixture names its transcripts with.
const UUID_A = '00000000-0000-4000-8000-000000000001';
const UUID_B = '00000000-0000-4000-8000-000000000002';
// The agent-kind form (`<prefix>claude-<uuid>`): the second session-id shape, with no in-tree
// minter -- the id carries the agent that ran it.
const AGENT_KIND = 'claude';

// The transcript names: the carried ones (what the fix must hold) and the negative control (a brand
// name that is NOT a session id -- `.<brand>`, `<brand>-history` and friends must still be renamed).
const CARRIED_JSONL = `${PREFIX}${UUID_A}.jsonl`;
const CARRIED_BAK = `${PREFIX}${UUID_B}.jsonl.bak`;
const CARRIED_AGENT = `${PREFIX}${AGENT_KIND}-${UUID_A}.jsonl`;
const CARRIED_NAMES = [CARRIED_JSONL, CARRIED_BAK, CARRIED_AGENT];
const NON_ID_JSONL = `${BARE}-history.jsonl`;
const NON_ID_DIR = `${BARE}-history`;

// The id FIELD inside a transcript, and the identifier fields the transform DOES own (the brand
// object key, its schema tag, and the version/provider tags -- files.js transformSessionMetaJsonl).
const TRANSCRIPT_VERSION = `${BARE}-jsonl-v1`;
const TRANSCRIPT_SCHEMA = `${LEGACY.spellings[8]}-session-v1`;
const transcriptLine = (sessionId) => JSON.stringify({
  type: 'session_meta',
  sessionId,
  provider: SLUG,
  version: TRANSCRIPT_VERSION,
  agentKind: '',
  [SLUG]: { schema: TRANSCRIPT_SCHEMA, channel: 'ctm', projectSlug: 'example-project' },
}) + '\n';

// ── the maps: one rule, in one place ────────────────────────────────────────────────────────────

test('the value/name map holds a carried session id and still renames every non-id brand name', () => {
  const m = maps();
  const held = [
    CARRIED_JSONL,
    CARRIED_BAK,
    CARRIED_AGENT,
    `${PREFIX}${UUID_A}`,
    // The per-session names the product builds elsewhere: `<id>.scrollback.json`
    // (packages/ctm/lib/scrollback-snapshot-store.js:113), `<id>.md` / `<id>.last.md`
    // (lib/session-create/delegate-worker/parts/01-read-worker.js:90,105) and the per-session DIR
    // (`session-images/<id>`, lib/session-image-ref-reader.js:24) -- the id IS the token in each.
    `${PREFIX}${UUID_A}.scrollback.json`,
    `${PREFIX}${UUID_A}.md`,
    `${PREFIX}${UUID_A}.jsonl.bak`,
  ];
  for (const value of held) {
    assert.equal(m.mapValue(value), value, `${value} must be carried as is`);
    assert.equal(m.mapName(value), value, `${value} must be carried as is`);
  }
  // A name that EMBEDS an id after a separator is held too ("is, OR CONTAINS"): a file named after a
  // session belongs to that session, and this machine cannot know the machine the value came from has
  // not already migrated it. The left boundary is `(?<![A-Za-z0-9])`, so `-`, `_`, `.` and `/` all
  // start a held token, while a token that merely LOOKS like one still moves.
  for (const name of [
    `session-image-${PREFIX}${UUID_A}.png`,
    `rewind-${PREFIX}${UUID_A}.jsonl`,
    `snapshot.${PREFIX}${UUID_A}.json`,
    `${'x'}_${PREFIX}${UUID_A}`,
  ]) {
    assert.equal(m.mapValue(name), name, `${name} contains an id and must be carried as is`);
  }
  // The negative controls the widen must NOT swallow: a name that merely starts with the brand, or
  // holds a token that runs on past the UUID, is still renamed.
  assert.equal(m.mapValue(`${PREFIX}${UUID_A}suffix`), `${CURRENT_PREFIX}${UUID_A}suffix`);
  // The id inside a longer value is held while the rest of the value is mapped: a whole path (the
  // home dir token still moves), a JSON body, a directory segment.
  const currentHomeDir = m.mapName(LEGACY.homeDirName);
  assert.notEqual(currentHomeDir, LEGACY.homeDirName, 'the export pair must rename the home dir token');
  assert.equal(
    m.mapValue(`/Users/example-alice/${LEGACY.homeDirName}/data/sessions/${CARRIED_JSONL}`),
    `/Users/example-alice/${currentHomeDir}/data/sessions/${CARRIED_JSONL}`,
  );
  assert.equal(
    m.mapValue(`{"cwd":"/Users/example-alice/${LEGACY.homeDirName}/data","sessionId":"${PREFIX}${UUID_A}"}`),
    `{"cwd":"/Users/example-alice/${currentHomeDir}/data","sessionId":"${PREFIX}${UUID_A}"}`,
  );
  // A component that merely CONTAINS the brand is not an id and still moves with the rename.
  for (const value of [LEGACY.homeDirName, `${BARE}-history.jsonl`, `${BARE}-brain.db`, `${BARE}-daemon`, `${BARE}-box-ad9210`, `${BARE}-${AGENT_KIND}-${'desktop-index'}.json`, `${BARE}-jsonl-v1`]) {
    assert.equal(m.mapValue(value), cur(value), `${value} must be renamed`);
  }
  // The pre-existing KEEP spans are untouched by this rule (they are not session ids either).
  for (const value of [`${BARE}-oss-run`, `${BARE}-oss`, `${BARE}-private`, 'zorbonaut']) {
    assert.equal(m.mapValue(value), value, `${value} is held by the KEEP spans, not by the id rule`);
  }
  // `hasLegacyBrand` follows the same rule: a held id is not brand residue, a brand name is.
  assert.equal(m.hasLegacyBrand(CARRIED_JSONL), false);
  assert.equal(m.hasLegacyBrand(`${BARE}-history.jsonl`), true);
  // The token boundary holds in both directions: neither a longer id nor a longer name is swallowed.
  assert.equal(m.mapValue(`x${PREFIX}${UUID_A}`), `x${CURRENT_PREFIX}${UUID_A}`, 'a prefix attached to a longer token is not an id');
  assert.equal(m.mapValue(`${PREFIX}${UUID_A}suffix`), `${CURRENT_PREFIX}${UUID_A}suffix`, 'a suffix attached to the uuid is not an id');
  assert.equal(m.mapValue(`${PREFIX}${'not-a-uuid'}.jsonl`), `${CURRENT_PREFIX}${'not-a-uuid'}.jsonl`, 'a name that is not a uuid is not an id');
  // A kv key that IS an id keeps its spelling; a key whose leading token is a key NAME still moves.
  assert.equal(m.mapKvKey(`${PREFIX}${UUID_A}`), `${PREFIX}${UUID_A}`);
  assert.equal(m.mapKvKey(`${BARE}_session_head`), `${CURRENT_BARE}_session_head`);
});

test('an identity brand pair (legacy === current, the tools layout) makes the whole rule a no-op', () => {
  // The pair is built explicitly rather than taken from brand.js: this file is exported, and in the
  // export tree brand.js's own pair IS the rename, so only an identity pair pins the tools answer.
  const identity = createMaps({ legacy: LEGACY, current: { ...CURRENT, spellings: LEGACY.spellings } });
  for (const name of [...CARRIED_NAMES, NON_ID_JSONL, LEGACY.homeDirName]) {
    assert.equal(identity.mapName(name), name, name);
    assert.equal(identity.mapValue(name), name, name);
  }
});

// ── the file step and the whole run, under the export pair ──────────────────────────────────────

function manifestClass(key) {
  const [db, rest] = key.split('/');
  const dot = rest.lastIndexOf('.');
  return COLUMNS.dbs[db].tables[rest.slice(0, dot)][rest.slice(dot + 1)];
}

// The committed column manifest as the export renames it: every db, table and column KEY goes through
// maps.mapName, exactly as the export transform rewrites the file's text (a class VALUE names
// no brand). The committed file is keyed by CURRENT names, so with the tools pair this is the identity.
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

// The committed FILE manifest as the export renames it (top-level names and pattern literals only).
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

function fixtureDdl(dbKey, table, pk) {
  const columns = Object.keys(COLUMNS.dbs[dbKey].tables[table]);
  assert.ok(columns.includes(pk), `${table}.${pk} is not a manifest column`);
  return `CREATE TABLE "${table}" (${columns.map((name) => (name === pk ? `"${name}" TEXT PRIMARY KEY` : `"${name}" TEXT`)).join(', ')})`;
}

// The synthetic legacy install:
//   <base>/example-home/<LEGACY.homeDirName>            the legacy home (--from)
//   <base>/example-home/<LEGACY.homeDirName>/data       core.db (+ the legacy .env)
//   <base>/example-home/<LEGACY.homeDirName>/sessions   the transcript dir (home.sessions + nested glob)
//   <base>/example-target                               the new HOME (--home)
function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-carried-session-names-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  // SAFETY (assertion-level): a fixture root is always under os.tmpdir().
  assert.ok(base.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${base}`);

  const machineHome = path.join(base, 'example-home');
  const sourceRoot = path.join(machineHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  const sessionsDir = path.join(sourceRoot, 'sessions');
  const nestedSessionsDir = path.join(dataDir, 'sessions', 'example-project');
  const toHome = path.join(base, 'example-target');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(nestedSessionsDir, { recursive: true });
  fs.mkdirSync(toHome, { recursive: true });

  // The transcript files: the two carried forms, the carried `.jsonl.bak`, and the non-id brand name
  // the rename still owns. Each carries the id FIELD the run must not touch.
  const files = {
    jsonl: path.join(sessionsDir, CARRIED_JSONL),
    bak: path.join(sessionsDir, CARRIED_BAK),
    agent: path.join(sessionsDir, CARRIED_AGENT),
    nonId: path.join(sessionsDir, NON_ID_JSONL),
    nested: path.join(nestedSessionsDir, CARRIED_JSONL),
  };
  fs.writeFileSync(files.jsonl, transcriptLine(`${PREFIX}${UUID_A}`));
  fs.writeFileSync(files.bak, transcriptLine(`${PREFIX}${UUID_B}`));
  fs.writeFileSync(files.agent, transcriptLine(`${PREFIX}${AGENT_KIND}-${UUID_A}`));
  fs.writeFileSync(files.nonId, transcriptLine(`${PREFIX}${'not-a-uuid'}`));
  fs.writeFileSync(files.nested, transcriptLine(`${PREFIX}${UUID_A}`));
  // The per-session directory the brand's own project-entry label owns (`__<slug>__`): it MOVES.
  fs.mkdirSync(path.join(sessionsDir, `__${SLUG}__`), { recursive: true });
  fs.writeFileSync(path.join(sessionsDir, `__${SLUG}__`, CARRIED_JSONL), transcriptLine(`${PREFIX}${UUID_A}`));

  // The legacy default-changed settings: an --apply refuses an assumed default.
  fs.writeFileSync(path.join(dataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');

  // core.db: only the table this test reads, built with EXACTLY the manifest's own columns (an
  // unclassified source column refuses the run, so the manifest is the fixture's shape). The
  // transcript path cell is class `path`; the id columns are class `semantic`.
  const core = new DatabaseSync(path.join(dataDir, 'core.db'));
  core.exec(fixtureDdl('core.db', 'agent_sessions', 'agent_session_id'));
  core.prepare('INSERT INTO "agent_sessions" ("agent_session_id", "ctm_session_id", "jsonl_path") VALUES (?, ?, ?)')
    .run(`${PREFIX}${UUID_A}`, UUID_A, files.jsonl);
  core.close();

  return { base, machineHome, sourceRoot, dataDir, sessionsDir, nestedSessionsDir, toHome, files };
}

// A full apply with every system seam faked, and the EXPORT brand pair + the manifest as the
// export renames it, so the run under test is the one an exported build performs.
function supervisorStoppedExec(file, args = []) {
  if (file === 'launchctl' && args[0] === 'print') return { status: 1, stdout: '', stderr: '' };
  if (file === 'systemctl' && args.includes('is-active')) return { status: 0, stdout: 'inactive\n', stderr: '' };
  return { status: 0, stdout: '', stderr: '' };
}

function applyOptions(f, extra = {}) {
  const m = maps();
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
      rollbackIntegrations: () => ({ restored: [] }),
    },
    service: { startService: async () => ({ running: true, pid: 4242 }), stopService: async () => ({ stopped: true }) },
    exec: supervisorStoppedExec,
    log: () => {},
    ...stoppedCheckout(path.dirname(f.toHome)),
    ...extra,
  };
}

const targetRoot = (f) => path.join(f.toHome, CURRENT.homeDirName);
const targetSessionsDir = (f) => path.join(targetRoot(f), maps().mapName('sessions'));
const readColumn = (dbPath, table, column) => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(`SELECT "${column}" AS v FROM "${table}"`).all().map((row) => row.v);
  } finally {
    db.close();
  }
};

test('a real apply (the export pair) carries every carried name and still renames a non-id brand name', async (t) => {
  const f = fixture(t);
  const result = await runMigrate(applyOptions(f));
  assert.notEqual(result.exitCode, 3, `an internal error: ${result.error && result.error.message}`);
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.verify.ok, true, JSON.stringify(result.refusals));
  assert.equal(result.verify.mismatches, 0);

  // (1) the FILE NAMES: every carried name is in the target, byte-identical, and its renamed twin is
  // NOT (the defect put `<current-prefix><uuid>.jsonl` there instead).
  const inSessions = fs.readdirSync(targetSessionsDir(f)).sort();
  for (const name of CARRIED_NAMES) {
    assert.ok(inSessions.includes(name), `${name} must be carried into ${targetSessionsDir(f)} (saw ${inSessions.join(', ')})`);
    assert.equal(fs.existsSync(path.join(targetSessionsDir(f), `${CURRENT_PREFIX}${name.slice(PREFIX.length)}`)), false,
      `${name} must not arrive under the current prefix`);
  }
  // The nested form (`data/sessions/<projectSlug>/<id>.jsonl`) is carried too -- consolidated into the
  // one sessions dir, the project subpath kept.
  const nestedDir = path.join(targetSessionsDir(f), 'example-project');
  assert.ok(fs.readdirSync(nestedDir).includes(CARRIED_JSONL), `the nested transcript must be carried: ${nestedDir}`);

  // (2) the NEGATIVE CONTROL: a brand name that is not a session id still moves, in the same
  // directory -- and so does a brand-named directory the rename owns (`__<slug>__`).
  assert.equal(inSessions.includes(NON_ID_JSONL), false, `${NON_ID_JSONL} must have been renamed`);
  assert.ok(inSessions.includes(cur(NON_ID_JSONL)), `the renamed twin of ${NON_ID_JSONL} must exist (saw ${inSessions.join(', ')})`);
  assert.ok(inSessions.includes(`__${cur(SLUG)}__`), `the project-entry dir must move with the brand (saw ${inSessions.join(', ')})`);
  assert.equal(fs.existsSync(path.join(targetSessionsDir(f), `__${SLUG}__`)), false, 'the legacy project-entry dir name must be gone');
  assert.ok(fs.existsSync(path.join(targetSessionsDir(f), `__${cur(SLUG)}__`, CARRIED_JSONL)), 'its contents are carried as they are');

  // (3) the ID FIELD: the transcript's own `sessionId` is carried, while the identifier fields the
  // transform owns (the brand object key, its schema tag, the version/provider tags) still move.
  const line = JSON.parse(fs.readFileSync(path.join(targetSessionsDir(f), CARRIED_JSONL), 'utf8').split('\n')[0]);
  assert.equal(line.sessionId, `${PREFIX}${UUID_A}`, 'the id field is carried byte for byte');
  assert.equal(line.provider, cur(SLUG), 'the provider tag moves with the brand');
  assert.equal(line.version, cur(TRANSCRIPT_VERSION), 'the version tag moves with the brand');
  assert.equal(line[cur(SLUG)].schema, cur(TRANSCRIPT_SCHEMA), 'the schema tag moves with the brand');
  assert.equal(Object.prototype.hasOwnProperty.call(line, SLUG), false, 'the legacy brand object key is gone');

  // (4) the PATH CELL: class `path` rewrites the home-dir prefix and never the basename, and the
  // migrated value RESOLVES to the file the run wrote (the whole point of holding the name).
  assert.equal(manifestClass('core.db/agent_sessions.jsonl_path'), 'path');
  assert.equal(manifestClass('core.db/agent_sessions.agent_session_id'), 'semantic');
  const dbPath = path.join(targetRoot(f), 'data', maps().mapName('core.db'));
  const paths = readColumn(dbPath, 'agent_sessions', 'jsonl_path');
  assert.equal(paths.length, 1);
  assert.equal(path.basename(paths[0]), CARRIED_JSONL, 'the basename is carried');
  assert.equal(path.dirname(paths[0]), targetSessionsDir(f), 'the dir part is rewritten under the new home');
  assert.equal(paths[0].startsWith(f.sourceRoot), false, 'no legacy home path survives');
  assert.ok(fs.existsSync(paths[0]), `the migrated path cell must resolve: ${paths[0]}`);
  assert.deepEqual(readColumn(dbPath, 'agent_sessions', 'agent_session_id'), [`${PREFIX}${UUID_A}`], 'an id column is copied as is');

  // (5) every carried name is in the files manifest under the name it was written with.
  const manifest = readManifest(targetRoot(f));
  assert.ok(manifest, 'the run must record a files manifest');
  const rels = new Set(manifest.entries.map((entry) => entry.rel));
  for (const name of CARRIED_NAMES) {
    assert.ok(rels.has(`${maps().mapName('sessions')}/${name}`), `${name} must be a manifest entry (saw ${[...rels].join(', ')})`);
  }
  const filesVerify = verifyFiles({
    targetRoot: targetRoot(f),
    srcRoot: f.sourceRoot,
    manifest,
    maps: maps(),
    transform: require('../lib/migrate/files').runTransformer,
  });
  assert.equal(filesVerify.ok, true, JSON.stringify(filesVerify.mismatches));
});

test('the run under this tree\'s own brand pair carries the same names', async (t) => {
  // No manifests or brand injected: the run uses brand.js's own pair, which is the identity in tools
  // and the rename in the export tree. Either way the carried names must survive and the run pass.
  const f = fixture(t);
  const treeMaps = makeMaps();
  const result = await runMigrate({
    from: f.sourceRoot,
    home: f.toHome,
    verb: 'apply',
    homedir: f.toHome,
    manifests: { columns: COLUMNS, files: FILE_CLASSES },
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
  });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  const dir = path.join(f.toHome, CURRENT.homeDirName, 'sessions');
  const names = fs.readdirSync(dir).sort();
  for (const name of CARRIED_NAMES) {
    // A carried name is the same string in and out, whatever this tree's pair is.
    assert.equal(treeMaps.mapName(name), name, `${name} must be held by this tree's own pair`);
    assert.ok(names.includes(name), `${name} must be in the target (saw ${names.join(', ')})`);
  }
  // The non-id brand name still moves with this tree's pair (the identity in tools, the rename in the
  // export), and the id FIELD inside the transcript is never touched by the transform.
  assert.equal(names.includes(NON_ID_JSONL), treeMaps.mapName(NON_ID_JSONL) === NON_ID_JSONL, `saw ${names.join(', ')}`);
  assert.ok(names.includes(treeMaps.mapName(NON_ID_JSONL)), `${NON_ID_JSONL} must be at ${treeMaps.mapName(NON_ID_JSONL)} (saw ${names.join(', ')})`);
  const line = JSON.parse(fs.readFileSync(path.join(dir, CARRIED_JSONL), 'utf8').split('\n')[0]);
  assert.equal(line.sessionId, `${PREFIX}${UUID_A}`);
});

// ── the verifier's own copy of the rule (it never requires maps.js) ─────────────────────

test('verify expects the held session-id spelling and rejects a target that renamed it', (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-carried-verify-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.ok(base.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${base}`);

  const fromHome = path.join(base, 'example-home');
  const toHome = path.join(base, 'example-target');
  // `session` is a `tag` cell holding the session id; `meta` is a json column whose `$.sessionId`
  // leaf is a tag and whose OTHER leaves are `rest: refuse` -- so a session id left outside the
  // manifest's json paths must NOT be refused (it is carried on purpose), while any other brand leaf
  // still is. The pk is a plain value, so a wrong id in the target is reported as a value mismatch.
  const spec = { schema: 1, dbs: { 'core.db': { tables: { transcripts: { id: 'plain', session: 'tag', meta: { class: 'json', paths: { '$.sessionId': 'tag' }, rest: 'refuse' } } } } } };
  const mk = (file, sessionId) => {
    const db = new DatabaseSync(file);
    try {
      db.exec('CREATE TABLE "transcripts" ("id" TEXT PRIMARY KEY, "session" TEXT, "meta" TEXT)');
      db.prepare('INSERT INTO "transcripts" ("id", "session", "meta") VALUES (?, ?, ?)')
        .run('row-1', sessionId, JSON.stringify({ sessionId, carried: sessionId }));
    } finally {
      db.close();
    }
  };
  const srcPath = path.join(base, 'core.db');
  mk(srcPath, `${PREFIX}${UUID_A}`);

  // The migrated copy that HELD the id (what this change makes the migrator do) verifies ok.
  const heldPath = path.join(base, 'core.held.db');
  mk(heldPath, `${PREFIX}${UUID_A}`);
  const held = verifyDb({ srcPath, dstPath: heldPath, dbFile: 'core.db', classes: spec, brand: BRAND, fromHome, toHome });
  assert.deepEqual(held.mismatches, [], 'a held session id must verify');
  assert.equal(held.ok, true);

  // A target that RENAMED the id is the defect verify exists to catch: both the tag cell and the
  // selected json leaf are reported (the unselected leaf stays held, so nothing is refused).
  const renamedPath = path.join(base, 'core.renamed.db');
  mk(renamedPath, `${CURRENT_PREFIX}${UUID_A}`);
  const renamed = verifyDb({ srcPath, dstPath: renamedPath, dbFile: 'core.db', classes: spec, brand: BRAND, fromHome, toHome });
  assert.equal(renamed.ok, false, 'a renamed session id must be a mismatch');
  assert.deepEqual([...new Set(renamed.mismatches.map((entry) => entry.column))].sort(), ['meta', 'session'], JSON.stringify(renamed.mismatches));
});
