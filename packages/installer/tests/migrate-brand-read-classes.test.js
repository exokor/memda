'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// Brand-READ columns: cells the export's rename turns into values the migrated install can no longer
// find, because the reader decides by a brand-spelled LITERAL that the export renames WITH the code.
// Three column families, each proven end to end through a real `runMigrate({verb:'apply'})`:
//
//   (1) `slug-prefix` — a `<brand>:<id>` id the code mints and matches by that literal. The runtime
//       approval mirror (`core.db/ctm_runtime_approvals.approval_id`, minted
//       packages/ctm/lib/memda-permission-reply.js:260, matched by
//       packages/ctm/db/parts/09-parse-runtime.js:900-904 `LIKE '<brand>:%'` and by
//       lib/memda-runtime-approval-reconcile.js:23-24 `startsWith('<brand>:')`) and the durable input
//       envelope (`core.db/ctm_runtime_input_envelopes.input_id`, minted
//       lib/memda/turn/parts/02-handle-memda.js:59,82,348-349 and looked up + namespace-classified by
//       workers/read-pool-worker/parts/02-parse-json.js:477-482,537-541) were classed `semantic`, so a
//       carried legacy id stayed invisible to the renamed reader. `memda-brain.db/memories.source_id`
//       gets the same rule defensively (no live brand reader today; the map is a no-op on every other
//       value).
//   (2) `kv-key` — a `kv_store` KEY whose LEADING brand token is a key-name token the code reads back
//       by literal (`memda_provider`, `memda_model`, `memda_model_<provider>`, `memda_owner_name`,
//       `memda_session_head:<sid>`, `memda_model_registry_id`, `memda_conversation_collapse`:
//       packages/agent/agent.js:90-92,552, packages/agent/http/setup-api.js:143, packages/agent/http/chat-api.js:1062,1077,
//       packages/agent/brain/models.js:466-467, packages/agent/lib/api-read-operations.js:400-401,
//       packages/agent/brain/migrations.js:2075, packages/agent/dispatch/collapse-policy.js:22). Only the leading token
//       may move: everything after it is the key's own data (a carried `<sid>`, a scope key), and a key
//       that merely CONTAINS the brand is owner data. A rewrite that would land on a key the table
//       already holds REFUSES, naming the key, and never overwrites one of the two rows.
//
// What this file pins, per class: the manifest declaration + its reason; a real apply that makes the
// migrated cell hold what the RENAMED reader looks for (the CURRENT spelling, derived from brand.js,
// never a literal); byte-identical non-matching values; the named collision refusal; and `migrate
// readopt` on the result as a no-op. Every brand spelling is DERIVED from brand.js's LEGACY/CURRENT
// pair past the manifest's own keys, so the oss export's renamed twin runs the same assertions and no
// tools-tree literal is pinned here.
//
// Safety: the fixture is SYNTHETIC, built under fs.mkdtempSync(os.tmpdir()) and asserted to be there
// before the first write. No real data home (~/.memda, ~/.memda, ~/.local/state/ctm-memda,
// ~/.cache/ctm-memda*), no service, no network, no port.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const { readoptDataDir } = require('../lib/migrate/readopt');
const { createMaps, makeKvKeyMap } = require('../lib/migrate/maps');
const { CURRENT, LEGACY, renameSpelling } = require('../lib/brand');
const { stoppedCheckout } = require('./helpers');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const COLUMNS = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8'));
const REASONS = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.reasons.json'), 'utf8'));
const FILE_CLASSES = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'file-classes.json'), 'utf8'));

// The NON-identity brand pair (the export's, built as tests/migrate-env-adoption.test.js:234 builds it).
const EXPORT_SPELLINGS = ['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda'];
const EXPORT_CURRENT = { ...CURRENT, spellings: EXPORT_SPELLINGS };
const BRAND = { legacy: LEGACY, current: EXPORT_CURRENT };
const exportSpelling = (value) => renameSpelling(value, LEGACY.spellings, EXPORT_SPELLINGS);

// The legacy spellings the fixture is built from, taken from brand.js (never restated): the bare
// lowercase brand (`memda`), its dash form (`memda`) and the slug the ids are minted with
// (`LEGACY.stateDirId`).
const BARE = LEGACY.spellings.find((spelling) => /^[a-z]+$/.test(spelling));
const DASHED = LEGACY.spellings.find((spelling) => /^[a-z]+-[a-z]+$/.test(spelling));
const SLUG = LEGACY.stateDirId;

// The columns this change classes, keyed the way the manifest is (CURRENT names).
const SLUG_PREFIX_COLUMNS = [
  'core.db/ctm_runtime_approvals.approval_id',
  'core.db/ctm_runtime_input_envelopes.input_id',
  `${CURRENT.brainDbFile}/memories.source_id`,
];
const KV_KEY_COLUMN = `${CURRENT.brainDbFile}/kv_store.key`;

// The fixture's tables: each is built with EXACTLY the manifest's own columns (an unclassified source
// column refuses the run, so the manifest is the fixture's shape), all TEXT, the named column as the
// primary key -- the same shape a real install has for these two runtime tables
// (packages/ctm/db/parts/04-runtime-kernel.js:196,234) and for `kv_store`
// (packages/agent/brain/schema.js:134).
const FIXTURE_TABLES = {
  'core.db': {
    ctm_runtime_approvals: 'approval_id',
    ctm_runtime_input_envelopes: 'input_id',
  },
  [CURRENT.brainDbFile]: {
    memories: 'id',
    kv_store: 'key',
  },
};

// The id rows: a minted legacy id, a non-brand id, and an id whose TAIL carries its own `:` (the
// class touches only the leading prefix, so the tail must survive byte for byte).
const APPROVAL_IDS = [`${SLUG}:perm-1`, `${SLUG}:perm-2`, 'hook:req-1', `${SLUG}:example:turn`];
const INPUT_IDS = [`${SLUG}:msg-1`, 'web:msg-2', `${SLUG}:example:turn`];
const MEMORY_SOURCES = [['m1', `${SLUG}:session-1`], ['m2', 'coding-journal:abc'], ['m3', `${SLUG}:example:session`]];

// The kv keys and what the class must do with each. `keep` is the key a migration must carry exactly:
// a key with no brand token, one that merely CONTAINS the brand, a brand token after a `:` (a carried
// value the code passes through, never a literal it renames) and a KEEP span at the start (maps.js
// KEEP, the brand's own private-build key).
function kvRows() {
  return [
    // the code-built keys: the LEADING brand token is a key name
    [`${BARE}_provider`, 'anthropic', `${exportSpelling(BARE)}_provider`],
    [`${BARE}_model`, 'example-model', `${exportSpelling(BARE)}_model`],
    [`${BARE}_model_${'openai'}`, 'gpt-example', `${exportSpelling(BARE)}_model_${'openai'}`],
    [`${BARE}_owner_name`, 'Example Owner', `${exportSpelling(BARE)}_owner_name`],
    [`${BARE}_session_head:${DASHED}-11111111`, 'head-uuid', `${exportSpelling(BARE)}_session_head:${DASHED}-11111111`],
    [`${DASHED}_conversation_collapse`, '1', `${exportSpelling(DASHED)}_conversation_collapse`],
    // nothing to rename: a key with no brand token, a brand token that is not a key NAME, an identity row
    ['brain_instance_identity', '{}', 'brain_instance_identity'],
    ['coding:boundaries:' + `${DASHED}-22222222`, '[]', 'coding:boundaries:' + `${DASHED}-22222222`],
    [`owner_${BARE}_setting`, 'owner value', `owner_${BARE}_setting`],
    [`${BARE}-private:state`, 'held', `${BARE}-private:state`],
  ];
}

function manifestClass(key) {
  const [db, rest] = key.split('/');
  const dot = rest.lastIndexOf('.');
  return COLUMNS.dbs[db].tables[rest.slice(0, dot)][rest.slice(dot + 1)];
}

// The committed column manifest as the EXPORT renames it: every db, table and column KEY goes through
// maps.mapName, exactly as the export rewrites the file's text (the class VALUES
// name no brand). The committed file is keyed by CURRENT names, so with the tools pair this is the
// identity.
function renamedColumns(maps) {
  const dbs = {};
  for (const [file, entry] of Object.entries(COLUMNS.dbs)) {
    const tables = {};
    for (const [table, decl] of Object.entries(entry.tables)) {
      if (decl === 'derived') { tables[maps.mapName(table)] = decl; continue; }
      const columns = {};
      for (const [column, cls] of Object.entries(decl)) columns[maps.mapName(column)] = cls;
      tables[maps.mapName(table)] = columns;
    }
    dbs[maps.mapName(file)] = { tables };
  }
  const renameDb = (src) => Object.fromEntries(Object.entries(src || {}).map(([db, entries]) => [
    maps.mapName(db),
    Object.fromEntries(Object.entries(entries).map(([name, reason]) => [maps.mapName(name), reason])),
  ]));
  return {
    ...COLUMNS,
    ignoreTables: (COLUMNS.ignoreTables || []).map((glob) => maps.mapName(glob)),
    runtimeTables: (COLUMNS.runtimeTables || []).map((glob) => maps.mapName(glob)),
    residueTables: renameDb(COLUMNS.residueTables),
    residueColumns: renameDb(COLUMNS.residueColumns),
    dbs,
  };
}

// The committed FILE manifest as the export renames it: every top-level name and pattern goes through
// maps.mapName (the same rename transform.js applies to the file). The brain's own file name is the one
// entry that matters here: it is the CURRENT name in the export, so the source's legacy name resolves.
function renamedFiles(maps) {
  const rename = (names) => Object.fromEntries(Object.entries(names || {}).map(([name, action]) => [maps.mapName(name), action]));
  return {
    schema: FILE_CLASSES.schema,
    home: rename(FILE_CLASSES.home),
    data: rename(FILE_CLASSES.data),
    nested: FILE_CLASSES.nested,
    patterns: (FILE_CLASSES.patterns || []).map((pattern) => ({ ...pattern, match: maps.mapName(pattern.match) })),
  };
}

function fixtureDdl(dbKey, table, pk) {
  const columns = Object.keys(COLUMNS.dbs[dbKey].tables[table]);
  assert.ok(columns.includes(pk), `${table}.${pk} is not a manifest column`);
  return `CREATE TABLE "${table}" (${columns.map((name) => (name === pk ? `"${name}" TEXT PRIMARY KEY` : `"${name}" TEXT`)).join(', ')})`;
}

function insertOne(db, table, column, values) {
  const statement = db.prepare(`INSERT INTO "${table}" ("${column}") VALUES (?)`);
  for (const value of values) statement.run(value);
}

function insertPairs(db, table, columns, rows) {
  const names = columns.map((c) => `"${c}"`).join(', ');
  const statement = db.prepare(`INSERT INTO "${table}" (${names}) VALUES (${columns.map(() => '?').join(', ')})`);
  for (const row of rows) statement.run(...row);
}

// A synthetic legacy home holding the four fixture tables. `kvKeys` names the kv_store rows, so the
// collision case builds the same fixture with both spellings of one key present.
function fixture(t, { kvKeys = kvRows().map(([key, value]) => [key, value]) } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-brand-read-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  // SAFETY (assertion-level): a fixture root is always under os.tmpdir().
  assert.ok(base.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${base}`);
  const sourceHome = path.join(base, 'example-home');
  const sourceRoot = path.join(sourceHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  const toHome = path.join(base, 'example-target');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(toHome, { recursive: true });
  // The legacy default-changed settings, stated explicitly: an --apply refuses an assumed default
  // These are read-only inputs to the run under test.
  fs.writeFileSync(path.join(dataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');

  const core = new DatabaseSync(path.join(dataDir, 'core.db'));
  for (const [table, pk] of Object.entries(FIXTURE_TABLES['core.db'])) core.exec(fixtureDdl('core.db', table, pk));
  insertOne(core, 'ctm_runtime_approvals', 'approval_id', APPROVAL_IDS);
  insertOne(core, 'ctm_runtime_input_envelopes', 'input_id', INPUT_IDS);
  core.close();

  const brain = new DatabaseSync(path.join(dataDir, LEGACY.brainDbFile));
  for (const [table, pk] of Object.entries(FIXTURE_TABLES[CURRENT.brainDbFile])) brain.exec(fixtureDdl(CURRENT.brainDbFile, table, pk));
  insertPairs(brain, 'memories', ['id', 'source_id'], MEMORY_SOURCES);
  insertPairs(brain, 'kv_store', ['key', 'value'], kvKeys);
  brain.close();

  return { base, sourceHome, sourceRoot, dataDir, toHome };
}

// A full apply with every system seam faked, and the EXPORT brand pair + the manifest as the
// export renames it, so the run under test is the one an exported build performs. `homedir` is the
// fixture's HOME: outside --sandbox an --apply may only run against the real HOME, and the fixture
// HOME is the injected stand-in. The quiesce step's down-check reads the supervisor through the same
// exec seam, so the fixture models a STOPPED job (migrate-digest-cap.test.js's own supervisorStoppedExec).
function supervisorStoppedExec(file, args = []) {
  if (file === 'launchctl' && args[0] === 'print') return { status: 1, stdout: '', stderr: '' };
  if (file === 'systemctl' && args.includes('is-active')) return { status: 0, stdout: 'inactive\n', stderr: '' };
  return { status: 0, stdout: '', stderr: '' };
}

function runMaps() {
  return createMaps({ legacy: LEGACY, current: EXPORT_CURRENT });
}

function applyOptions(f, extra = {}) {
  return {
    from: f.sourceRoot,
    home: f.toHome,
    verb: 'apply',
    homedir: f.toHome,
    brand: BRAND,
    manifests: { columns: renamedColumns(runMaps()), files: renamedFiles(runMaps()) },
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

const targetDataDir = (f) => path.join(f.toHome, CURRENT.homeDirName, 'data');
const targetDb = (f, name) => path.join(targetDataDir(f), runMaps().mapName(name));

function readColumn(dbPath, table, column) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(`SELECT "${column}" AS v FROM "${table}"`).all().map((row) => row.v);
  } finally {
    db.close();
  }
}

test('the manifest classes the brand-read ids `slug-prefix` and the kv key `kv-key`, each with a reason citing a reader', () => {
  for (const key of SLUG_PREFIX_COLUMNS) {
    assert.equal(manifestClass(key), 'slug-prefix', `${key} must be classed slug-prefix`);
    assert.equal(typeof REASONS[key], 'string', `${key} has no reason row`);
    assert.match(REASONS[key], /\.js:\d+/, `${key} reason must cite a file:line`);
  }
  assert.equal(manifestClass(KV_KEY_COLUMN), 'kv-key', `${KV_KEY_COLUMN} must be classed kv-key`);
  assert.equal(typeof REASONS[KV_KEY_COLUMN], 'string', `${KV_KEY_COLUMN} has no reason row`);
  assert.match(REASONS[KV_KEY_COLUMN], /\.js:\d+/, `${KV_KEY_COLUMN} reason must cite a file:line`);

  // Nothing else moved: `kv_store.value` stays a byte copy (its one brand-bearing value, the identity
  // row's JSON, is re-stamped by identity-carry.js, never by a column map), the branch/prose columns
  // this change must NOT touch stay `semantic` -- a repository named `<brand>-oss` is a NAME, not an
  // id, and is copied verbatim -- and the conversation-source ids keep the class they had.
  assert.equal(manifestClass(`${CURRENT.brainDbFile}/kv_store.value`), 'semantic');
  assert.equal(manifestClass('core.db/agent_sessions.git_branch'), 'semantic');
  assert.equal(manifestClass('task-manager.db/conversation_sources.source_id'), 'slug-prefix');
});

test('the `kv-key` rule rewrites only a LEADING brand name token, derived from the brand pair', () => {
  const map = makeKvKeyMap(LEGACY, EXPORT_CURRENT);
  const bare = exportSpelling(BARE);
  const dashed = exportSpelling(DASHED);
  // A leading key-name token, in all three separator forms the code uses.
  assert.equal(map(`${BARE}_provider`), `${bare}_provider`);
  assert.equal(map(`${BARE}-provider`), `${bare}-provider`);
  assert.equal(map(`${BARE}:provider`), `${bare}:provider`);
  assert.equal(map(`${DASHED}_conversation_collapse`), `${dashed}_conversation_collapse`);
  // Everything else is data: a later occurrence, a token after a `:`, a KEEP span, no brand at all.
  assert.equal(map(`owner_${BARE}_setting`), `owner_${BARE}_setting`);
  assert.equal(map(`${BARE}_session_head:${DASHED}-id`), `${bare}_session_head:${DASHED}-id`);
  assert.equal(map(`${BARE}-private:state`), `${BARE}-private:state`);
  assert.equal(map('brain_instance_identity'), 'brain_instance_identity');
  // The default factory is brand.js's OWN pair: the identity in tools, the rename in the exported
  // tree (where brand.js's CURRENT is the exported spelling), so the expectation is derived too.
  assert.equal(makeKvKeyMap()(`${BARE}_provider`), `${renameSpelling(BARE, LEGACY.spellings, CURRENT.spellings)}_provider`);
});

test('a repository or branch name shaped like the brand is never touched by the new classes', () => {
  // Caveat: `<brand>-oss` / `<brand>-private` is a REPO/BRANCH name, not an id. The two
  // new classes must leave it byte-identical -- the KEEP span at the start (maps.js KEEP) holds it,
  // and a colon-separated tail is the key's own data -- and neither class is applied to a branch or
  // path column at all (the manifest ratchet above proves `agent_sessions.git_branch` stays `semantic`).
  const maps = runMaps();
  for (const value of [`${BARE}-oss`, `${BARE}-private`, `${BARE}-oss-run`]) {
    assert.equal(maps.mapKvKey(value), value, `${value} must be carried as is`);
    assert.equal(maps.mapKvKey(`${value}:state`), `${value}:state`, `${value}:state must be carried as is`);
    assert.equal(maps.mapSlugPrefix(value), value, `${value} must be carried as is`);
  }
});

test('a real apply (the export brand pair) rewrites the ids and the kv keys exactly where the renamed reader looks', async (t) => {
  const f = fixture(t);
  const result = await runMigrate(applyOptions(f));
  assert.notEqual(result.exitCode, 3, `an internal error: ${result.error && result.error.message}`);
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.verify.ok, true, JSON.stringify(result.refusals));
  assert.equal(result.verify.mismatches, 0);

  // (1) slug-prefix: the migrated id carries the CURRENT slug -- the literal the exported reader
  // matches -- and its tail (its own `:` included) is the source's, byte for byte.
  const newSlug = exportSpelling(SLUG);
  assert.deepEqual(
    readColumn(targetDb(f, 'core.db'), 'ctm_runtime_approvals', 'approval_id').sort(),
    [`${newSlug}:perm-1`, `${newSlug}:perm-2`, 'hook:req-1', `${newSlug}:example:turn`].sort(),
  );
  assert.deepEqual(
    readColumn(targetDb(f, 'core.db'), 'ctm_runtime_input_envelopes', 'input_id').sort(),
    [`${newSlug}:msg-1`, 'web:msg-2', `${newSlug}:example:turn`].sort(),
  );
  const brainDb = targetDb(f, LEGACY.brainDbFile);
  const memorySources = new Map(
    new DatabaseSync(brainDb, { readOnly: true }).prepare('SELECT id AS k, source_id AS v FROM memories').all().map((row) => [row.k, row.v]),
  );
  assert.equal(memorySources.get('m1'), `${newSlug}:session-1`);
  assert.equal(memorySources.get('m3'), `${newSlug}:example:session`);
  assert.equal(memorySources.get('m2'), 'coding-journal:abc', 'a value that does not start with the brand slug is copied verbatim');

  // (2) kv-key: exactly the leading key-name token moves; every other byte -- a carried session id, a
  // `:`-separated value, an owner key, a held KEEP span -- is byte-identical.
  const migratedKeys = new Set(readColumn(brainDb, 'kv_store', 'key'));
  const expectedKeys = new Set(kvRows().map(([, , expected]) => expected));
  assert.deepEqual([...migratedKeys].sort(), [...expectedKeys].sort());
  for (const [source, , expected] of kvRows()) {
    assert.equal(migratedKeys.has(expected), true, `${source} -> ${expected} is missing`);
    if (source === expected) assert.equal(migratedKeys.has(source), true, `${source} must be carried as is`);
    else assert.equal(migratedKeys.has(source), false, `the legacy spelling ${source} must be gone`);
  }
});

test('a kv key collision refuses naming the key, and never overwrites a row', async (t) => {
  // Both spellings of one key present: the rewrite would land on the row that already holds this
  // build's spelling, so the run refuses up front and nothing is written.
  const collision = `${exportSpelling(BARE)}_provider`;
  const f = fixture(t, { kvKeys: [[`${BARE}_provider`, 'legacy value'], [collision, 'current value']] });

  const result = await runMigrate(applyOptions(f));

  assert.notEqual(result.exitCode, 3, `an internal error: ${result.error && result.error.message}`);
  assert.equal(result.exitCode, 1, JSON.stringify(result.refusals));
  assert.equal(result.ok, false);
  const refusal = result.refusals.join('\n');
  assert.match(refusal, /kv key collision/, refusal);
  assert.match(refusal, new RegExp(`kv_store\\.key`), refusal);
  assert.ok(refusal.includes(`"${collision}"`), `the refusal must name the key: ${refusal}`);
  // The target database is not left behind: the partial copy is removed with the refusal.
  assert.equal(fs.existsSync(targetDb(f, LEGACY.brainDbFile)), false);
  // The source is untouched: both rows are still there, neither overwritten.
  assert.deepEqual(
    readColumn(path.join(f.dataDir, LEGACY.brainDbFile), 'kv_store', 'key').sort(),
    [`${BARE}_provider`, collision].sort(),
  );
});

test('migrate readopt over the migrated directory is a no-op', async (t) => {
  const f = fixture(t);
  const applied = await runMigrate(applyOptions(f));
  assert.equal(applied.exitCode, 0, applied.refusals.join('\n'));

  const readopt = await readoptDataDir({
    dataDir: targetDataDir(f),
    brand: BRAND,
    classes: renamedColumns(runMaps()),
    dryRun: false,
    isAlive: () => false,
    log: () => {},
    fs,
  });

  assert.equal(readopt.ok, true, JSON.stringify(readopt.refusals));
  assert.equal(readopt.exitCode, 0, JSON.stringify(readopt.refusals));
  assert.ok(readopt.dbs.length >= 2, JSON.stringify(readopt.dbs.map((db) => db.file)));
  for (const db of readopt.dbs) {
    assert.equal(db.unchanged, true, `${db.file} was not a no-op: ${JSON.stringify(db.cellsByColumn)}`);
    assert.equal(db.cells, 0, `${db.file} rewrote ${db.cells} cell(s)`);
  }
});
