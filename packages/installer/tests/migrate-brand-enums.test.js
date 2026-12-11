'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// Brand-token ENUMS and brand-bearing DDL (the first-boot fix for a migrated home):
//
//   (a) ENUM cells that hold the product identity (`provider`, `origin`, `runner`) are stored enums the
//       current build writes and matches, never prose, so they are classed `tag`: the brand spelling is
//       renamed exactly as code is renamed (packages/shared/conversation-admission.js:71-72 normalizes the
//       product spelling to itself and :174 drops anything else as `unknown_provider`), and every other
//       value is untouched by that same map.
//   (b) DDL that spells the brand as a quoted LITERAL -- an enum column's CHECK, a DEFAULT, a trigger
//       body, a view -- is not reachable by a column class (a class rewrites cells) and VACUUM INTO
//       copies the schema verbatim, so the engine rebuilds those objects on the TARGET copy with the
//       token mapped (maps.mapDdlLiterals). A table is rebuilt row for row (new, copy rows, drop the old
//       one -- its indexes and triggers are collected first and recreated -- rename, row count proven
//       equal); an index/trigger/view is dropped and recreated from its own SQL. Nothing else in the DDL
//       is touched, and verify.js accepts exactly these rewrites.
//
//       The rule is the VALUE rule (one function, shared by the engine and the verifier): a quoted
//       literal is rewritten exactly when the value map rewrites it, so the COMPOSITE literals the
//       product itself spells -- '<legacy>-coding' in a partial index predicate, the dotted
//       '<legacy>.chat' in a DEFAULT -- move with the cells of the columns they name. An exact-token
//       rule used to leave them behind while their `tag` cells were converted.
//
// Driven the way tests/migrate-engine.test.js drives the engine -- a real `migrateDb` and a real
// `verifyDb` over a synthetic DB -- with the NON-identity brand pair the oss export produces (the pair
// tests/migrate-env-adoption.test.js:234 builds). In tools the pair is the identity and the whole change
// is a no-op, so the non-identity pair is the only thing that proves it; the last test pins the no-op.
//
// Every value and name is DERIVED from ../lib/brand.js (LEGACY.spellings, renameSpelling) or read from
// the manifest (COLUMNS), so no tools-tree brand literal is pinned here and the oss export's renamed
// twin runs the same assertions.
//
// Safety: the fixture is SYNTHETIC, built under fs.mkdtempSync(os.tmpdir()) and asserted to be there
// before the first write. No real data home (~/.memda, ~/.memda, ~/.local/state/ctm-memda,
// ~/.cache/ctm-memda*), no service and no network is touched.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { migrateDb, planDb } = require('../lib/migrate/engine');
const { verifyDb } = require('../lib/migrate/verify');
const { createMaps, makeDdlLiteralMap } = require('../lib/migrate/maps');
const { CURRENT, LEGACY, renameSpelling } = require('../lib/brand');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const COLUMNS = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8'));
const REASONS = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.reasons.json'), 'utf8'));

// The NON-identity brand pair (the export's, built as tests/migrate-env-adoption.test.js:234 builds it).
const EXPORT_SPELLINGS = ['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda'];
const EXPORT_CURRENT = { ...CURRENT, spellings: EXPORT_SPELLINGS };
const exportSpelling = (value) => renameSpelling(value, LEGACY.spellings, EXPORT_SPELLINGS);
const BRAND = { legacy: LEGACY, current: EXPORT_CURRENT };

// The enum columns this change classes `tag` (each was `semantic`: a byte copy, which left the legacy
// token where this build writes and matches its own).
const TAG_COLUMNS = [
  'memda-brain.db/conversation_projection_v2.provider',
  'memda-brain.db/conversation_projection_origins_v2.origin',
  'memda-brain.db/routing_workflow_nodes.runner',
  'task-manager.db/conversation_text_items_v2.provider',
  'task-manager.db/source_archive_manifest.provider',
  'core.db/session_model_preferences.agent_type',
  // The same identity vocabulary in the other two DBs the census covered (telemetry.db): an adapter /
  // session-agent enum, exactly like the memda-brain.db/memories.source and core.db agent_type rows
  // already classed `tag`.
  'telemetry.db/ctm_runtime_events.adapter',
  'telemetry.db/smart_routing_summaries.agent_type',
  // the same identity vocabulary in the DBs the domain split moved, and the siblings of the
  // columns above (a `tag` rewrites a cell only when it EXACTLY equals a brand spelling, so classing a
  // pure enum column is safe even with no brand cell in a snapshot).
  'telemetry.db/ctm_runtime_events.provider',
  'task-manager.db/conversation_sources.provider',
  'memda-brain.db/routing_workflow_node_runs.runner',
  'telemetry.db/usage_observations.owner',
  'telemetry.db/usage_observations.source',
  'telemetry.db/usage_tariff_snapshots.owner',
];
// The tables the fixture builds, per source DB file. Every column is the manifest's own declaration, so
// a class decision in column-classes.json is what the run uses -- nothing is re-declared here.
const FIXTURE_TABLES = {
  'memda-brain.db': {
    conversation_projection_v2: [
      ['k1', `prose about ${LEGACY.spellings[11]} that is not a token`, LEGACY.spellings[11]],
      ['k2', 'other prose', 'claude'],
      ['k3', 'third', LEGACY.spellings[8]],
    ],
    conversation_projection_origins_v2: [['k1', LEGACY.spellings[11]], ['k2', 'ctm'], ['k3', LEGACY.spellings[11]]],
    routing_workflow_nodes: [['w1', 'n1', LEGACY.spellings[11]]],
  },
  'task-manager.db': {
    conversation_text_items_v2: [
      ['i1', `owner text mentioning ${LEGACY.spellings[11]}`, LEGACY.spellings[11]],
      ['i2', 'plain owner text', 'codex'],
    ],
    source_archive_manifest: [['/example/transcripts/a.jsonl', LEGACY.spellings[11]]],
  },
  'core.db': {
    session_model_preferences: [['s1', LEGACY.spellings[8]]],
  },
};
const TEXT_CELL = { table: 'conversation_text_items_v2', column: 'text', pk: 'item_id' };

// The brain's brand-COMPOSITE schema literals -- the shape a real migrated home REFUSED on. The
// product spells the brand inside its own composite literals and boots with `CREATE INDEX IF NOT
// EXISTS`, so a migrated index whose predicate kept the legacy token would survive boot and match
// nothing the product writes; `model_usage_ledger`'s DEFAULT source is the same value, one level
// down in a column definition. Both are DERIVED from brand.js (the dotted and the bare spelling),
// never pinned, so the export's renamed twin builds its own.
const BARE = LEGACY.spellings[11];
const DASHED = LEGACY.spellings[8];
const CODING_SOURCE = `${BARE}-coding`;
const DIARY_SOURCE = `${BARE}-diary`;
const CONSOLIDATION_SOURCE = `${BARE}-consolidation`;
const CHAT_SOURCE = `${DASHED}.chat`;

// One manifest-declared brain table as fixture DDL: `id` is the primary key, every other column is
// TEXT (the manifest CLASS is what the run reads, and a type is not part of the fixture's claim).
// `defaults` names the columns that must carry a DDL literal.
function fixtureTableSql(table, defaults = {}) {
  const columns = Object.keys(COLUMNS.dbs['memda-brain.db'].tables[table]);
  const rest = columns.filter((name) => name !== 'id');
  const decls = rest.map((name) => (defaults[name] === undefined ? `${name} TEXT` : `${name} TEXT NOT NULL DEFAULT '${defaults[name]}'`));
  return `CREATE TABLE ${table} (id TEXT PRIMARY KEY, ${decls.join(', ')})`;
}

// The two brand-composite objects of the brain fixture, in the manifest's own column order.
function compositeDdl() {
  return [
    fixtureTableSql('memories'),
    fixtureTableSql('model_usage_ledger', { source: CHAT_SOURCE }),
    `CREATE INDEX idx_memories_project_journal ON memories(source_channel, timestamp DESC)
       WHERE archived_at IS NULL AND source = '${CODING_SOURCE}' AND memory_type = 'coding_journal'`,
    `CREATE INDEX idx_memories_stale_unrecalled ON memories(COALESCE(last_accessed, timestamp) ASC, id ASC)
       WHERE archived_at IS NULL
         AND ((source = '${CODING_SOURCE}' AND memory_type = 'coding_journal')
           OR (source = '${DIARY_SOURCE}' AND memory_type = 'agent_diary'))`,
    `CREATE INDEX idx_memories_project_summary ON memories(source_channel)
       WHERE archived_at IS NULL AND source = '${CONSOLIDATION_SOURCE}' AND memory_type = 'project_memory_summary'`,
  ];
}

// The rows those two tables carry: `memories.source` is the very value the indexes predicate on, and
// the ledger's source is the value its DEFAULT names -- the cells the `tag` class converts.
const COMPOSITE_ROWS = {
  memories: [
    { id: 'm1', source: CODING_SOURCE, memory_type: 'coding_journal', timestamp: 1, content: 'journal one' },
    { id: 'm2', source: DIARY_SOURCE, memory_type: 'agent_diary', timestamp: 2, content: 'diary one' },
    { id: 'm3', source: CONSOLIDATION_SOURCE, memory_type: 'project_memory_summary', timestamp: 3, content: 'summary one' },
    { id: 'm4', source: 'claude-code-jsonl', memory_type: 'coding_session_exchange', timestamp: 4, content: 'retired source' },
  ],
  model_usage_ledger: [
    { id: 'r1', source: CHAT_SOURCE, request_id: 'req-1' },
    { id: 'l2', source: CHAT_SOURCE, request_id: 'req-2' },
  ],
};

// Insert named rows (the composite tables have too many columns for FIXTURE_TABLES' positional form).
function insertRows(db, table, rows) {
  for (const row of rows) {
    const columns = Object.keys(row);
    db.prepare(`INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(',')}) VALUES (${columns.map(() => '?').join(',')})`)
      .run(...columns.map((c) => row[c]));
  }
}

// The manifest declarations of the fixture's own tables, keyed by the name the run looks a file up as
// (maps.mapName), exactly as the run's own manifest is keyed -- the class values are the committed ones.
function manifestClasses(dbFile, maps) {
  const tables = {};
  const own = Object.keys(FIXTURE_TABLES[dbFile]);
  // The composite tables are fixture-only (their rows are named, not positional), so they are declared
  // here rather than through FIXTURE_TABLES.
  const declared = dbFile === 'memda-brain.db' ? [...own, ...Object.keys(COMPOSITE_ROWS)] : own;
  for (const table of declared) tables[table] = COLUMNS.dbs[dbFile].tables[table];
  return { dbs: { [maps.mapName(dbFile)]: { tables } } };
}

// The legacy DDL, spelled the way the tools tree spells it: every literal comes from brand.js, so the
// export's twin fixture spells its own. One object per shape the migration must carry: a CHECK on an
// enum column, a DEFAULT, a trigger body and a view.
function legacyDdl(dbFile) {
  const bare = LEGACY.spellings[11];
  if (dbFile === 'memda-brain.db') {
    return [
      `CREATE TABLE conversation_projection_v2 (stable_key TEXT PRIMARY KEY, text TEXT DEFAULT '', provider TEXT NOT NULL DEFAULT '')`,
      `CREATE TABLE conversation_projection_origins_v2 (
         stable_key TEXT PRIMARY KEY,
         origin TEXT NOT NULL CHECK (origin IN ('ctm','${bare}')),
         FOREIGN KEY(stable_key) REFERENCES conversation_projection_v2(stable_key) ON DELETE CASCADE
       ) WITHOUT ROWID`,
      `CREATE TABLE routing_workflow_nodes (
         workflow_id TEXT NOT NULL, node_id TEXT NOT NULL, runner TEXT DEFAULT '${bare}',
         PRIMARY KEY (workflow_id, node_id)
       )`,
      `CREATE INDEX routing_workflow_nodes_runner ON routing_workflow_nodes(runner)`,
      `CREATE TRIGGER routing_workflow_nodes_runner_default AFTER INSERT ON routing_workflow_nodes
         WHEN new.runner = ''
         BEGIN
           UPDATE routing_workflow_nodes SET runner = '${bare}' WHERE workflow_id = new.workflow_id AND node_id = new.node_id;
         END`,
      // The brand-COMPOSITE objects: a table DEFAULT and three partial index predicates.
      ...compositeDdl(),
    ];
  }
  if (dbFile === 'task-manager.db') {
    return [
      `CREATE TABLE conversation_text_items_v2 (item_id TEXT PRIMARY KEY, text TEXT DEFAULT '', provider TEXT NOT NULL DEFAULT '')`,
      `CREATE TABLE source_archive_manifest (source_path TEXT PRIMARY KEY, provider TEXT NOT NULL CHECK (provider IN ('claude','codex','${bare}')))`,
      `CREATE VIEW source_archive_providers AS SELECT source_path FROM source_archive_manifest WHERE provider = '${bare}'`,
      `CREATE TRIGGER conversation_text_items_v2_default AFTER INSERT ON conversation_text_items_v2
         WHEN new.provider = ''
         BEGIN
           UPDATE conversation_text_items_v2 SET provider = '${bare}' WHERE item_id = new.item_id;
         END`,
    ];
  }
  return [`CREATE TABLE session_model_preferences (ctm_session_id TEXT PRIMARY KEY, agent_type TEXT NOT NULL DEFAULT '${bare}')`];
}

const DB_FILES = Object.keys(FIXTURE_TABLES);

// One source DB per fixture file, built under a temp root asserted to be inside os.tmpdir().
function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-brand-enums-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  // SAFETY (assertion-level): a fixture root is always under os.tmpdir().
  assert.ok(base.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${base}`);
  const sourceHome = path.join(base, 'example-home');
  const sourceRoot = path.join(sourceHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  const toHome = path.join(base, 'example-target');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(toHome, { recursive: true });

  for (const file of DB_FILES) {
    const db = new DatabaseSync(path.join(dataDir, file));
    for (const statement of legacyDdl(file)) db.exec(statement);
    for (const [table, rows] of Object.entries(FIXTURE_TABLES[file])) {
      const columns = db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all().map((c) => c.name);
      const insert = db.prepare(`INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(',')}) VALUES (${columns.map(() => '?').join(',')})`);
      for (const row of rows) insert.run(...row);
    }
    if (file === 'memda-brain.db') {
      for (const [table, rows] of Object.entries(COMPOSITE_ROWS)) insertRows(db, table, rows);
    }
    db.close();
  }
  return { base, sourceHome, sourceRoot, dataDir, toHome };
}

const srcPath = (f, file) => path.join(f.dataDir, file);
const dstPath = (f, maps, file) => path.join(f.toHome, maps.mapName(file));
const mapsFor = (f) => createMaps({ legacy: LEGACY, current: EXPORT_CURRENT, fromHome: f.sourceRoot, toHome: f.toHome });

function withDb(dbPath, fn) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

const rowsOf = (dbPath, sql, ...args) => withDb(dbPath, (db) => db.prepare(sql).all(...args));
const objectSql = (dbPath, type, name) => withDb(dbPath, (db) => {
  const row = db.prepare('SELECT sql FROM sqlite_master WHERE type = ? AND name = ?').get(type, name);
  return row ? row.sql : null;
});
const countRows = (dbPath, table) => withDb(dbPath, (db) => db.prepare(`SELECT count(*) AS n FROM "${table}"`).get().n);

test('the manifest classes the brand-token enum columns `tag`, each with a reason citing its writer', () => {
  for (const key of TAG_COLUMNS) {
    assert.equal(manifestClass(key), 'tag', `${key} must be classed tag (a stored identity enum)`);
    assert.equal(typeof REASONS[key], 'string', `${key} has no reason row`);
    assert.match(REASONS[key], /\.js:\d+/, `${key} reason must cite the writer file:line`);
  }
  // Nothing prose was touched: an owner text column keeps its class.
  assert.equal(manifestClass(`${CURRENT.brainDbFile}/memories.content`), 'mcp-tokens');
  assert.equal(manifestClass('task-manager.db/conversation_text_items_v2.text'), 'semantic');
});

function manifestClass(key) {
  const [db, rest] = key.split('/');
  const dot = rest.lastIndexOf('.');
  return COLUMNS.dbs[db].tables[rest.slice(0, dot)][rest.slice(dot + 1)];
}

test('the DDL literal map rewrites every literal the value rule rewrites -- composites included', () => {
  const bare = LEGACY.spellings[11];
  const { mapDdlLiterals, hasLegacyDdlLiteral } = makeDdlLiteralMap(LEGACY, EXPORT_CURRENT);
  const mapped = exportSpelling(bare);
  // An exact token inside CHECK / DEFAULT / a trigger body is mapped.
  assert.equal(mapDdlLiterals(`CHECK (origin IN ('ctm','${bare}'))`), `CHECK (origin IN ('ctm','${mapped}'))`);
  assert.equal(mapDdlLiterals(`runner TEXT DEFAULT '${bare}'`), `runner TEXT DEFAULT '${mapped}'`);
  // Every spelling the pair knows is read, and a doubled quote is not the end of a literal.
  assert.equal(mapDdlLiterals(`DEFAULT '${LEGACY.spellings[8]}'`), `DEFAULT '${mapped}'`);
  assert.equal(mapDdlLiterals(`DEFAULT 'it''s ${bare}'`), `DEFAULT 'it''s ${mapped}'`);
  // The COMPOSITE literals the product itself spells carry the brand as a token, and the rule is the
  // value rule: a literal the value map rewrites is rewritten.
  assert.equal(mapDdlLiterals(`DEFAULT '${LEGACY.spellings[8]}.chat'`), `DEFAULT '${mapped}.chat'`);
  assert.equal(mapDdlLiterals(`WHERE source = '${bare}-coding'`), `WHERE source = '${mapped}-coding'`);
  assert.equal(
    mapDdlLiterals(`source IN ('${bare}-coding','${bare}-diary','${bare}-jsonl')`),
    `source IN ('${mapped}-coding','${mapped}-diary','${mapped}-jsonl')`,
  );
  // A spelling the value map HOLDS (its KEEP spans) is a value the code owns: never touched.
  assert.equal(mapDdlLiterals(`DEFAULT '${bare}-oss-run'`), `DEFAULT '${bare}-oss-run'`);
  assert.equal(mapDdlLiterals(`DEFAULT ''`), `DEFAULT ''`);
  // Only quoted literals move: an object name and the SQL around them are copied as they are.
  assert.equal(
    mapDdlLiterals(`CREATE INDEX ${bare}-coding_idx ON t(x) WHERE y = '${bare}-coding'`),
    `CREATE INDEX ${bare}-coding_idx ON t(x) WHERE y = '${mapped}-coding'`,
  );
  // The predicate the engine plans with (and the identity pair maps nothing).
  assert.equal(hasLegacyDdlLiteral(`DEFAULT '${bare}'`), true);
  assert.equal(hasLegacyDdlLiteral(`WHERE source = '${bare}-coding'`), true);
  assert.equal(hasLegacyDdlLiteral(`DEFAULT '${bare}-oss-run'`), false);
  assert.equal(hasLegacyDdlLiteral(`DEFAULT 'codex'`), false);
  // The identity pair is SPELLED OUT -- the same brand on both sides. brand.js's default pair is
  // LEGACY -> CURRENT, which is the export's RENAME (it maps nothing only in tools, where the two
  // are equal), so "the map is the identity" has to be built rather than assumed.
  const identityToken = CURRENT.spellings[11];
  const identity = makeDdlLiteralMap(CURRENT, CURRENT);
  assert.equal(identity.hasLegacyDdlLiteral(`DEFAULT '${identityToken}'`), false, 'the identity pair rewrites nothing');
  assert.equal(identity.hasLegacyDdlLiteral(`WHERE source = '${identityToken}-coding'`), false);
  assert.equal(identity.mapDdlLiterals(`DEFAULT '${identityToken}'`), `DEFAULT '${identityToken}'`);
});

test('a real migrateDb + verifyDb (the export brand pair): enum cells and brand-bearing DDL reach the new brand', (t) => {
  const f = fixture(t);
  const maps = mapsFor(f);
  const mapped = exportSpelling(LEGACY.spellings[11]);

  for (const file of DB_FILES) {
    const result = migrateDb({ srcPath: srcPath(f, file), dstPath: dstPath(f, maps, file), dbFile: file, classes: manifestClasses(file, maps), maps });
    assert.equal(result.integrity, 'ok', `${file}: integrity`);
    assert.deepEqual(result.unclassified, [], `${file}: unclassified`);
  }

  // (a) every enum cell holds this build's token; every other value is copied as is.
  const dst = (file) => dstPath(f, maps, file);
  const origins = rowsOf(dst('memda-brain.db'), 'SELECT stable_key, origin FROM conversation_projection_origins_v2');
  assert.deepEqual(new Map(origins.map((r) => [r.stable_key, r.origin])), new Map([['k1', mapped], ['k2', 'ctm'], ['k3', mapped]]));
  const providers = rowsOf(dst('memda-brain.db'), 'SELECT stable_key, provider FROM conversation_projection_v2');
  assert.deepEqual(new Map(providers.map((r) => [r.stable_key, r.provider])), new Map([['k1', mapped], ['k2', 'claude'], ['k3', mapped]]));
  // node:sqlite hands back null-prototype rows: compare them as plain objects.
  assert.deepEqual(
    rowsOf(dst('memda-brain.db'), 'SELECT workflow_id, runner FROM routing_workflow_nodes').map((r) => ({ ...r })),
    [{ workflow_id: 'w1', runner: mapped }],
  );
  assert.deepEqual(
    rowsOf(dst('core.db'), 'SELECT ctm_session_id, agent_type FROM session_model_preferences').map((r) => ({ ...r })),
    [{ ctm_session_id: 's1', agent_type: mapped }],
  );

  // (b) the DDL of the rebuilt table holds this build's token and the legacy one is gone.
  const originSql = objectSql(dst('memda-brain.db'), 'table', 'conversation_projection_origins_v2');
  assert.ok(originSql.includes(`'${mapped}'`), `the CHECK must name the current token:\n${originSql}`);
  assert.ok(!originSql.includes(`'${LEGACY.spellings[11]}'`), `the CHECK still names the legacy token:\n${originSql}`);
  const runnerSql = objectSql(dst('memda-brain.db'), 'table', 'routing_workflow_nodes');
  assert.ok(runnerSql.includes(`DEFAULT '${mapped}'`), `the runner DEFAULT must be the current token:\n${runnerSql}`);
  const manifestSql = objectSql(dst('task-manager.db'), 'table', 'source_archive_manifest');
  assert.ok(manifestSql.includes(`'${mapped}'`) && !manifestSql.includes(`'${LEGACY.spellings[11]}'`), `the provider CHECK must be current:\n${manifestSql}`);
  const prefsSql = objectSql(dst('core.db'), 'table', 'session_model_preferences');
  assert.ok(prefsSql.includes(`DEFAULT '${mapped}'`), `the agent_type DEFAULT must be the current token:\n${prefsSql}`);
  // The recreated (not rebuilt) objects carry it too.
  const triggerSql = objectSql(dst('memda-brain.db'), 'trigger', 'routing_workflow_nodes_runner_default');
  assert.ok(triggerSql.includes(`'${mapped}'`) && !triggerSql.includes(`'${LEGACY.spellings[11]}'`), `the trigger body must be current:\n${triggerSql}`);
  const viewSql = objectSql(dst('task-manager.db'), 'view', 'source_archive_providers');
  assert.ok(viewSql.includes(`'${mapped}'`) && !viewSql.includes(`'${LEGACY.spellings[11]}'`), `the view must be current:\n${viewSql}`);
  // The rebuilt table kept its index and its other options.
  assert.ok(objectSql(dst('memda-brain.db'), 'index', 'routing_workflow_nodes_runner'), 'the index was recreated');
  assert.match(originSql, /WITHOUT ROWID/, 'the table options survived the rebuild');

  // The CHECK is now a live constraint: it takes this build's token and refuses the legacy one.
  const ctm = new DatabaseSync(dst('task-manager.db'));
  try {
    ctm.prepare('INSERT INTO source_archive_manifest (source_path, provider) VALUES (?, ?)').run('/example/transcripts/b.jsonl', mapped);
    assert.throws(
      () => ctm.prepare('INSERT INTO source_archive_manifest (source_path, provider) VALUES (?, ?)').run('/example/transcripts/c.jsonl', LEGACY.spellings[11]),
      /constraint failed/i,
      'the migrated CHECK must refuse the legacy token',
    );
    // The recreated trigger runs with the current token.
    ctm.prepare("INSERT INTO conversation_text_items_v2 (item_id, text, provider) VALUES ('i3', 'text', '')").run();
    assert.equal(ctm.prepare("SELECT provider FROM conversation_text_items_v2 WHERE item_id = 'i3'").get().provider, mapped);
    ctm.prepare("DELETE FROM conversation_text_items_v2 WHERE item_id = 'i3'").run();
    ctm.prepare("DELETE FROM source_archive_manifest WHERE source_path = '/example/transcripts/b.jsonl'").run();
  } finally {
    ctm.close();
  }

  // (c) the source rows are all still there, and an owner text column is byte-identical.
  for (const file of DB_FILES) {
    for (const [table, rows] of Object.entries(FIXTURE_TABLES[file])) {
      assert.equal(countRows(dst(file), table), rows.length, `${file}/${table} lost or gained rows`);
    }
  }
  const texts = new Map(rowsOf(dst('task-manager.db'), `SELECT ${TEXT_CELL.pk}, ${TEXT_CELL.column} FROM ${TEXT_CELL.table}`)
    .map((row) => [row[TEXT_CELL.pk], row[TEXT_CELL.column]]));
  for (const [pk, text] of FIXTURE_TABLES['task-manager.db'][TEXT_CELL.table].map((row) => [row[0], row[1]])) {
    assert.equal(texts.get(pk), text, `owner text ${pk} was rewritten`);
  }
  assert.ok([...texts.values()].some((text) => text.includes(LEGACY.spellings[11])), 'the owner text still names the legacy brand');

  // (d) the verifier accepts the migrated DBs, including exactly the DDL this step rewrote.
  for (const file of DB_FILES) {
    const verdict = verifyDb({
      srcPath: srcPath(f, file),
      dstPath: dst(file),
      dbFile: maps.mapName(file),
      classes: manifestClasses(file, maps),
      brand: BRAND,
      fromHome: f.sourceRoot,
      toHome: f.toHome,
    });
    assert.equal(verdict.ok, true, `${file}: ${JSON.stringify(verdict.mismatches)} ${JSON.stringify(verdict.ddl.mismatches)}`);
    assert.equal(verdict.ddl.ok, true, `${file} ddl: ${JSON.stringify(verdict.ddl.mismatches)}`);
    assert.ok(verdict.ddl.objects.length > 0, `${file}: the DDL objects must be compared`);
  }

  // (e) the plan named the objects the DDL step rewrites -- object names and types only.
  const planned = planDb({ srcPath: srcPath(f, 'memda-brain.db'), dbFile: 'memda-brain.db', classes: manifestClasses('memda-brain.db', maps), maps })
    .ddl.map((o) => `${o.type}:${o.name}`);
  assert.ok(planned.includes('table:conversation_projection_origins_v2'), JSON.stringify(planned));
  assert.ok(planned.includes('trigger:routing_workflow_nodes_runner_default'), JSON.stringify(planned));
});

// The regression this pins: the engine's DDL literal rule used to require a literal EXACTLY equal to a
// legacy spelling, while the verifier mapped every literal through the value rule. A migrated home
// therefore kept `source = '<legacy>-coding'` in its partial indexes (and the dotted DEFAULT on
// model_usage_ledger) while the CELLS of those columns were converted -- the index matched nothing the
// product writes, so the migrated DDL disagreed with its own verifier.
test('a real migrateDb + verifyDb: the brand-COMPOSITE DDL literals reach the current brand too', (t) => {
  const f = fixture(t);
  const maps = mapsFor(f);
  const brain = 'memda-brain.db';
  const classes = manifestClasses(brain, maps);
  const src = srcPath(f, brain);
  const dst = dstPath(f, maps, brain);
  const mapped = exportSpelling;
  assert.notEqual(mapped(CODING_SOURCE), CODING_SOURCE, 'the fixture needs a non-identity pair');

  const result = migrateDb({ srcPath: src, dstPath: dst, dbFile: brain, classes, maps });
  assert.equal(result.integrity, 'ok');
  assert.deepEqual(result.unclassified, []);

  // (a) every brand-composite object was rebuilt, and its SQL carries the CURRENT spelling.
  const granted = {
    idx_memories_project_journal: [mapped(CODING_SOURCE)],
    idx_memories_stale_unrecalled: [mapped(CODING_SOURCE), mapped(DIARY_SOURCE)],
    idx_memories_project_summary: [mapped(CONSOLIDATION_SOURCE)],
  };
  for (const [name, tokens] of Object.entries(granted)) {
    const sql = objectSql(dst, 'index', name);
    assert.ok(sql, `${name} is missing from the migrated brain`);
    for (const token of tokens) assert.ok(sql.includes(`'${token}'`), `${name} must predicate on '${token}':\n${sql}`);
  }
  const ledgerSql = objectSql(dst, 'table', 'model_usage_ledger');
  assert.ok(ledgerSql.includes(`DEFAULT '${mapped(CHAT_SOURCE)}'`), `the ledger DEFAULT must be current:\n${ledgerSql}`);

  // No legacy spelling survived ANY schema object: an object the new rule reached is compared, and a
  // stale predicate would be exactly the defect.
  const stale = rowsOf(dst, 'SELECT type, name, sql FROM sqlite_master').filter((row) => row.sql && row.sql.includes(`'${BARE}-`));
  assert.deepEqual(stale.map((row) => `${row.type}:${row.name}`), [], 'the migrated schema still carries a legacy composite literal');

  // (b) the CELLS moved with the predicates (the `tag` class), so the migrated index matches the rows.
  assert.deepEqual(
    rowsOf(dst, 'SELECT id, source FROM memories ORDER BY id').map((row) => ({ ...row })),
    [
      { id: 'm1', source: mapped(CODING_SOURCE) },
      { id: 'm2', source: mapped(DIARY_SOURCE) },
      { id: 'm3', source: mapped(CONSOLIDATION_SOURCE) },
      { id: 'm4', source: 'claude-code-jsonl' },
    ],
  );
  assert.deepEqual(
    rowsOf(dst, 'SELECT id, source FROM model_usage_ledger ORDER BY id').map((row) => ({ ...row })),
    [{ id: 'l2', source: mapped(CHAT_SOURCE) }, { id: 'r1', source: mapped(CHAT_SOURCE) }],
  );
  assert.equal(countRows(dst, 'memories'), 4, 'the rebuilt/rewritten table kept its rows');
  assert.equal(countRows(dst, 'model_usage_ledger'), 2, 'the rebuilt ledger kept its rows');
  // INDEXED BY is the proof the predicate and the index agree: SQLite refuses a partial index the
  // query's WHERE does not imply, so the CURRENT predicate must be servable and the LEGACY one must not.
  const query = (source) => `SELECT id FROM memories INDEXED BY idx_memories_project_journal
    WHERE archived_at IS NULL AND source = '${source}' AND memory_type = 'coding_journal'`;
  assert.deepEqual(
    withDb(dst, (db) => db.prepare(query(mapped(CODING_SOURCE))).all().map((row) => row.id)),
    ['m1'],
    'the migrated partial index must serve the current predicate',
  );
  assert.throws(
    () => withDb(dst, (db) => db.prepare(query(CODING_SOURCE)).all()),
    /query solution/i,
    'the migrated partial index must NOT be reachable by the legacy predicate',
  );

  // (c) the verifier accepts the migrated brain, DDL half included -- the half that refused the real
  // home -- and names the objects the new rule rewrote.
  const verdict = verifyDb({ srcPath: src, dstPath: dst, dbFile: maps.mapName(brain), classes, brand: BRAND, fromHome: f.sourceRoot, toHome: f.toHome });
  assert.equal(verdict.ok, true, JSON.stringify(verdict.mismatches));
  assert.equal(verdict.ddl.ok, true, JSON.stringify(verdict.ddl.mismatches));
  assert.deepEqual(verdict.ddl.mismatches, []);
  const rewritten = result.ddlRewritten.map((o) => `${o.type}:${o.name}`);
  for (const object of ['index:idx_memories_project_journal', 'index:idx_memories_stale_unrecalled', 'index:idx_memories_project_summary', 'table:model_usage_ledger']) {
    assert.ok(rewritten.includes(object), `${object} was not rewritten: ${JSON.stringify(rewritten)}`);
  }
});

test('the identity pair (the same brand on both sides) is a no-op: no cell and no DDL token moves', (t) => {
  const f = fixture(t);
  // The identity pair is named explicitly: createMaps' DEFAULT pair is LEGACY -> CURRENT, i.e. the
  // export's rename, which is the identity only in tools.
  const maps = createMaps({ legacy: CURRENT, current: CURRENT, fromHome: f.sourceRoot, toHome: f.toHome });
  for (const file of DB_FILES) {
    const result = migrateDb({ srcPath: srcPath(f, file), dstPath: path.join(f.toHome, file), dbFile: file, classes: manifestClasses(file, maps), maps });
    assert.equal(result.ddlRewritten.length, 0, `${file}: the identity pair rewrites no DDL`);
  }
  const sql = objectSql(path.join(f.toHome, 'memda-brain.db'), 'table', 'conversation_projection_origins_v2');
  assert.ok(sql.includes(`'${LEGACY.spellings[11]}'`), `the identity pair leaves the token as it is:\n${sql}`);
});
