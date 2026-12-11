'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The per-DB migration engine (packages/installer/lib/migrate/engine.js). Fixture DBs live in a temp
// dir; the export brand pair (migrate-maps.test.js's EXPORT_CURRENT) is injected through
// createMaps({ current }) so the memda -> memda maps are exercised without an export run.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const maps = require('../lib/migrate/maps');
const { CURRENT: REAL_CURRENT, LEGACY: REAL_LEGACY } = require('../lib/brand');
const { RELAY_ORIGINS } = require('../lib/legacy-names');
const { planDb, migrateDb, MigrateRefusal } = require('../lib/migrate/engine');
const { verifyDb } = require('../lib/migrate/verify');
const { tmpDir } = require('./helpers');

// brand.js CURRENT as the oss export rewrites it (positionally aligned with LEGACY.spellings).
const EXPORT_CURRENT = Object.freeze({
  homeDirName: '.memda',
  spellings: Object.freeze(['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda']),
  brainDbFile: 'memda-brain.db',
  brainIdentityFile: 'memda-brain-identity.json',
  identityPrefix: 'memda-',
});

// The legacy brand data every kept fixture below is BUILT from (brand.js LEGACY and the one legacy
// module), so no kept fixture re-spells the old brand: `L_SPELL[0]` the capitalised-dash form, `[5]`
// the all-caps dashed form, `[6]` the all-caps underscore form, `[7]` the all-caps bare form, `[8]`
// the lower dashed form, `[9]` the lower underscore form, `[11]` the lower bare form; `L_HOME` the
// legacy home dir; `L_SRV` the legacy mcp server name; `L_TAGS` the legacy session-agent kinds;
// `L_GET`/`L_SEARCH`/`L_ASK` the legacy mcp tool tokens; `L_CUR` the current bare spelling and
// `lCur()` the legacy -> current token map.
const L_SPELL = REAL_LEGACY.spellings;
const L_HOME = REAL_LEGACY.homeDirName;
const L_SRV = REAL_LEGACY.mcpServerName;
const L_TAGS = REAL_LEGACY.sessionAgentKinds;
const lTool = (suffix) => REAL_LEGACY.mcpToolNames.find((name) => name.endsWith(suffix));
const L_GET = lTool('get_session');
const L_SEARCH = lTool('search_sessions');
const L_ASK = lTool(`ask_${L_SPELL[11]}`);
const L_CUR = EXPORT_CURRENT.spellings[11];
const lCur = (name) => name.replace(L_SPELL[11], L_CUR);

// export: keep-begin
// The legacy fixtures every run reads and maps, built from the brand data above. Held through the
// export's rename, so the injected legacy -> current pair is exercised in both trees.
const L = Object.freeze({
  url: `${L_SPELL[11]}_url`,
  idx: `idx_t_${L_SPELL[11]}_x`,
  trg: `trg_t_${L_SPELL[11]}`,
  home: L_HOME,
  prefix: `${L_SPELL[11]}-`,
  tag: L_TAGS[0],
  ident: `${L_SPELL[11]}-box-ad9210`,
  diary: `${L_SPELL[11]}-diary`,
  sem: `a ${L_SPELL[11]} diary entry`,
  secret: `secret-${L_SPELL[11]}-token`,
  brand: L_SPELL[11],
  // Every legacy DEFAULT relay origin the tools build has persisted in
  // ctm_remote_instances.relay_url / .mobile_url (packages/ctm/lib/remote-relay-store.js):
  // the current tenant origin plus the rev-1 hosted pair, read from the one legacy module. Kept, so
  // the class is exercised against legacy values in the export too (a renamed value would match
  // nothing).
  relayDefaults: [...RELAY_ORIGINS],
  relayCustom: 'https://relay.example.com',
});
// export: keep-end

const FROM = '/Users/example-alice';
const TO = '/Users/example-bob';
const expMaps = () => maps.createMaps({ current: EXPORT_CURRENT, fromHome: FROM, toHome: TO });

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const dirState = (dir) => fs.readdirSync(dir).sort().map((n) => `${n} ${sha256(path.join(dir, n))}`);
const rows = (db, sql, ...args) => db.prepare(sql).all(...args).map((r) => ({ ...r }));
const openRo = (p) => new DatabaseSync(p, { readOnly: true });

// type, name, tbl_name, whitespace-collapsed sql. Identifier quoting is not semantic, and SQLite's
// ALTER TABLE ... RENAME COLUMN stores the new name quoted (`"memda_url"`), so the comparison drops
// the double quotes as well; every other byte of the stored DDL must match the fresh schema.
function schemaRows(p) {
  const db = openRo(p);
  const out = rows(db, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
    .map((r) => ({ type: r.type, name: r.name, tbl_name: r.tbl_name, sql: (r.sql || '').replace(/\s+/g, ' ').replace(/"/g, '').trim() }));
  db.close();
  return out;
}

// The stored DDL of one object exactly as SQLite holds it (a VACUUM INTO copy keeps it byte for byte).
const objectSqlOf = (db, name) => (db.prepare('SELECT sql FROM sqlite_master WHERE name = ?').get(name) || {}).sql;

// A manifest built from the fixture's real table list: FTS5 virtual tables and their shadow tables
// are "derived"; every other table's columns come from the caller's per-table map.
function manifest(dbFile, dbPath, tableColumns) {
  const db = openRo(dbPath);
  const tables = {};
  for (const r of rows(db, "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")) {
    if (/^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(r.sql) || /_fts_/.test(r.name)) tables[r.name] = 'derived';
    else tables[r.name] = structuredClone(tableColumns[r.name]);
  }
  db.close();
  return { schema: 1, dbs: { [dbFile]: { tables } } };
}

function buildMain(dir) {
  const p = path.join(dir, 'app.db');
  const db = new DatabaseSync(p);
  db.exec(`
    CREATE TABLE t (
      id INTEGER PRIMARY KEY,
      ${L.url} TEXT,
      tag TEXT,
      ident TEXT,
      sem TEXT,
      sec TEXT,
      num INTEGER,
      doc TEXT
    );
    CREATE INDEX ${L.idx} ON t(${L.url});
    CREATE TRIGGER ${L.trg} AFTER UPDATE ON t BEGIN SELECT 1; END;
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
  `);
  db.prepare('INSERT INTO t VALUES (?,?,?,?,?,?,?,?)').run(
    1, `${FROM}/${L.home}/img.png`, L.tag, L.ident,
    L.sem, L.secret, 42,
    `{"cwd":"${FROM}/${L.home}/x","a":[{"source":"${L.diary}"}]}`,
  );
  db.prepare('INSERT INTO t VALUES (?,?,?,?,?,?,?,?)').run(
    2, '/opt/other/img.png', 'plain', 'plain-id', 'plain text', 'plain secret', 7, '{"n":1}',
  );
  db.prepare("INSERT INTO settings VALUES ('theme','dark','2026-01-01')").run();
  db.prepare(`INSERT INTO settings VALUES ('storage_brand','${L.brand}','2026-01-01')`).run();
  db.close();
  return p;
}

const MAIN_COLUMNS = {
  t: {
    id: 'plain',
    memda_url: 'path',
    tag: 'tag',
    ident: 'identity',
    sem: 'semantic',
    sec: 'secret',
    num: 'plain',
    doc: { class: 'json', paths: { '$.cwd': 'path', '$..source': 'tag' }, rest: 'semantic' },
  },
  settings: { key: 'plain', value: 'plain', updated_at: 'plain' },
};

// The manifest is keyed by CURRENT names: the source column is memda_url, its manifest key memda_url.
const mainClasses = (srcPath) => manifest('app.db', srcPath, MAIN_COLUMNS);
// In tools the CURRENT spelling is the legacy one, so the same source column's manifest key is its
// own name (the map is the identity, the manifest keys are not).
const toolsColumns = () => {
  const t = { ...MAIN_COLUMNS.t };
  delete t.memda_url;
  return { t: { ...t, memda_url: 'path' }, settings: MAIN_COLUMNS.settings };
};

test('the migrated schema equals a fresh current-name schema', (t) => {
  const dir = tmpDir(t);
  const srcPath = buildMain(dir);
  const dstPath = path.join(dir, 'out.db');
  const fresh = path.join(dir, 'fresh.db');
  const freshDb = new DatabaseSync(fresh);
  freshDb.exec(`
    CREATE TABLE t (
      id INTEGER PRIMARY KEY,
      memda_url TEXT,
      tag TEXT,
      ident TEXT,
      sem TEXT,
      sec TEXT,
      num INTEGER,
      doc TEXT
    );
    CREATE INDEX idx_t_memda_x ON t(memda_url);
    CREATE TRIGGER trg_t_memda AFTER UPDATE ON t BEGIN SELECT 1; END;
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
  `);
  freshDb.close();

  const result = migrateDb({ srcPath, dstPath, dbFile: 'app.db', classes: mainClasses(srcPath), maps: expMaps() });
  assert.deepEqual(result.renames.columns, [['t', L.url, 'memda_url']]);
  assert.deepEqual(result.renames.indexes, [[L.idx, 'idx_t_memda_x']]);
  assert.deepEqual(result.renames.triggers, [[L.trg, 'trg_t_memda']]);
  assert.deepEqual(schemaRows(dstPath), schemaRows(fresh));
});

test('classed columns change, semantic/secret/plain are byte-identical, integrity ok', (t) => {
  const dir = tmpDir(t);
  const srcPath = buildMain(dir);
  const dstPath = path.join(dir, 'out.db');
  const result = migrateDb({ srcPath, dstPath, dbFile: 'app.db', classes: mainClasses(srcPath), maps: expMaps() });

  const db = openRo(dstPath);
  const row = rows(db, 'SELECT * FROM t WHERE id = 1')[0];
  const other = rows(db, 'SELECT * FROM t WHERE id = 2')[0];
  assert.equal(row.memda_url, `${TO}/.memda/img.png`);
  assert.equal(row.tag, 'memda-coding');
  assert.equal(row.ident, 'memda-box-ad9210');
  assert.equal(row.doc, `{"cwd":"${TO}/.memda/x","a":[{"source":"memda-diary"}]}`);
  assert.equal(row.sem, L.sem); // semantic: byte copy
  assert.equal(row.sec, L.secret); // secret: byte copy
  assert.equal(row.num, 42); // plain
  assert.equal(other.memda_url, '/opt/other/img.png');
  assert.equal(other.tag, 'plain');
  assert.equal(other.ident, 'plain-id');
  assert.deepEqual(rows(db, "SELECT value FROM settings WHERE key = 'storage_brand'"), [{ value: 'memda' }]);
  assert.deepEqual(rows(db, 'PRAGMA integrity_check'), [{ integrity_check: 'ok' }]);
  db.close();
  assert.equal(result.integrity, 'ok');
  assert.equal(result.foreignKeyViolations, 0);
  assert.deepEqual(result.tables.t, { rows: 2 });
});

test('legacy-default: the legacy default relay origins migrate to "", a custom URL is byte-identical', (t) => {
  const dir = tmpDir(t);
  const srcPath = path.join(dir, 'relay.db');
  const db = new DatabaseSync(srcPath);
  db.exec('CREATE TABLE inst (id INTEGER PRIMARY KEY, relay_url TEXT, mobile_url TEXT)');
  const insert = db.prepare('INSERT INTO inst VALUES (?,?,?)');
  const [tenant, hosted, mobile] = L.relayDefaults;
  // Every legacy default, with and without a trailing slash, on either column (the two columns have
  // shared the same defaults since the mobile surface moved onto the tenant origin); then the values
  // that must survive: a custom URL (with and without a trailing slash) and a default origin with a
  // path, which is a custom URL too. '' and NULL are already "no relay".
  const source = [
    [1, tenant, tenant],
    [2, `${tenant}/`, `${tenant}/`],
    [3, hosted, mobile],
    [4, `${mobile}/`, `${hosted}/`],
    [5, L.relayCustom, L.relayCustom],
    [6, `${L.relayCustom}/`, `${tenant}/m`],
    [7, '', ''],
    [8, null, null],
  ];
  for (const row of source) insert.run(...row);
  db.close();

  // The class is one map, brand-pair independent: the legacy origins are a fixed fact of the tools
  // build and the export holds the literals (so it is the same map in tools and under expMaps()).
  assert.equal(maps.mapLegacyDefault(tenant), '');
  assert.equal(maps.mapLegacyDefault(`${mobile}/`), '');
  assert.equal(maps.mapLegacyDefault(L.relayCustom), L.relayCustom);
  assert.equal(expMaps().mapLegacyDefault(hosted), '');
  assert.equal(expMaps().mapLegacyDefault(`${L.relayCustom}/`), `${L.relayCustom}/`);
  assert.equal(expMaps().mapLegacyDefault(`${tenant}/m`), `${tenant}/m`);

  const classes = {
    schema: 1,
    dbs: { 'relay.db': { tables: { inst: { id: 'plain', relay_url: 'legacy-default', mobile_url: 'legacy-default' } } } },
  };
  // One changed cell per legacy default per column: rows 1-4, nothing else.
  const planned = { inst: { relay_url: 4, mobile_url: 4 } };
  const before = dirState(dir);
  assert.deepEqual(planDb({ srcPath, dbFile: 'relay.db', classes, maps: expMaps() }).changes, planned);
  assert.deepEqual(dirState(dir), before);

  const dstPath = path.join(dir, 'relay.out');
  const result = migrateDb({ srcPath, dstPath, dbFile: 'relay.db', classes, maps: expMaps() });
  assert.deepEqual(result.changes, planned);
  assert.deepEqual(result.unclassified, []);
  const out = openRo(dstPath);
  assert.deepEqual(rows(out, 'SELECT id, relay_url, mobile_url FROM inst ORDER BY id'), [
    { id: 1, relay_url: '', mobile_url: '' },
    { id: 2, relay_url: '', mobile_url: '' },
    { id: 3, relay_url: '', mobile_url: '' },
    { id: 4, relay_url: '', mobile_url: '' },
    { id: 5, relay_url: L.relayCustom, mobile_url: L.relayCustom },
    { id: 6, relay_url: `${L.relayCustom}/`, mobile_url: `${tenant}/m` },
    { id: 7, relay_url: '', mobile_url: '' },
    { id: 8, relay_url: null, mobile_url: null },
  ]);
  out.close();
});

test('an FTS5 external-content table over a tag column is rebuilt', (t) => {
  const dir = tmpDir(t);
  const srcPath = path.join(dir, 'fts.db');
  const db = new DatabaseSync(srcPath);
  db.exec(`
    CREATE TABLE mem (id INTEGER PRIMARY KEY, body TEXT);
    CREATE VIRTUAL TABLE mem_fts USING fts5(body, content='mem', content_rowid='id');
  `);
  db.prepare(`INSERT INTO mem VALUES (1, '${L.diary} hello')`).run();
  db.prepare(`INSERT INTO mem_fts(rowid, body) VALUES (1, '${L.diary} hello')`).run();
  db.close();
  const classes = manifest('fts.db', srcPath, { mem: { id: 'plain', body: 'tag' } });
  const dstPath = path.join(dir, 'fts.out');
  const result = migrateDb({ srcPath, dstPath, dbFile: 'fts.db', classes, maps: expMaps() });

  assert.deepEqual(result.ftsRebuilt, ['mem_fts']);
  const out = openRo(dstPath);
  assert.deepEqual(rows(out, 'SELECT * FROM mem WHERE body = ?', 'memda-diary hello').length, 1);
  assert.deepEqual(rows(out, "SELECT rowid FROM mem_fts WHERE mem_fts MATCH '\"memda-diary\"'"), [{ rowid: 1 }]);
  assert.deepEqual(rows(out, `SELECT count(*) AS n FROM mem_fts WHERE mem_fts MATCH '"${L.diary}"'`), [{ n: 0 }]);
  out.close();
});

test('an unclassified column refuses and writes nothing', (t) => {
  const dir = tmpDir(t);
  const srcPath = buildMain(dir);
  const dstPath = path.join(dir, 'out.db');
  const classes = mainClasses(srcPath);
  delete classes.dbs['app.db'].tables.t.num;

  const before = dirState(dir);
  const plan = planDb({ srcPath, dbFile: 'app.db', classes, maps: expMaps() });
  assert.deepEqual(plan.unclassified, [{ table: 't', column: 'num' }]);
  assert.deepEqual(plan.refusals, ['unclassified column t.num']);
  assert.throws(
    () => migrateDb({ srcPath, dstPath, dbFile: 'app.db', classes, maps: expMaps() }),
    (e) => e instanceof MigrateRefusal && e.code === 'unclassified',
  );
  assert.equal(fs.existsSync(dstPath), false);
  assert.equal(fs.existsSync(`${dstPath}.partial`), false);
  assert.deepEqual(dirState(dir), before);
});

test('a json column with rest:refuse refuses on a legacy leaf outside its paths', (t) => {
  const dir = tmpDir(t);
  const srcPath = path.join(dir, 'json.db');
  const db = new DatabaseSync(srcPath);
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, doc TEXT)');
  db.prepare('INSERT INTO t VALUES (?, ?)').run(1, `{"cwd":"${FROM}/${L.home}/x","source":"${L.diary}"}`);
  db.close();
  const classes = {
    schema: 1,
    dbs: { 'json.db': { tables: { t: { id: 'plain', doc: { class: 'json', paths: { '$.cwd': 'path' }, rest: 'refuse' } } } } },
  };
  const dstPath = path.join(dir, 'out.db');
  const plan = planDb({ srcPath, dbFile: 'json.db', classes, maps: expMaps() });
  assert.deepEqual(plan.jsonRefusals.map((r) => [r.table, r.column, r.rowid, r.path]), [['t', 'doc', 1, '/source']]);
  assert.throws(
    () => migrateDb({ srcPath, dstPath, dbFile: 'json.db', classes, maps: expMaps() }),
    (e) => e instanceof MigrateRefusal && e.code === 'json_brand_leaf',
  );
  assert.equal(fs.existsSync(dstPath), false);
  assert.equal(fs.existsSync(`${dstPath}.partial`), false);
});

test('the source file and its -wal are unchanged after migrateDb', (t) => {
  const dir = tmpDir(t);
  const srcPath = buildMain(dir);
  const sources = (d) => fs.readdirSync(d).filter((n) => !n.startsWith('out.')).sort();
  const before = { db: sha256(srcPath), files: sources(dir) };
  migrateDb({ srcPath, dstPath: path.join(dir, 'out.db'), dbFile: 'app.db', classes: mainClasses(srcPath), maps: expMaps() });
  assert.equal(sha256(srcPath), before.db);
  assert.deepEqual(sources(dir), before.files);
});

test('planDb writes nothing and its changes equal what migrateDb changed', (t) => {
  const dir = tmpDir(t);
  const srcPath = buildMain(dir);
  const classes = mainClasses(srcPath);
  const before = dirState(dir);
  const plan = planDb({ srcPath, dbFile: 'app.db', classes, maps: expMaps() });
  assert.deepEqual(dirState(dir), before);
  // changes is keyed by the SOURCE names (the plan describes the source it read).
  assert.deepEqual(plan.changes, { t: { [L.url]: 1, tag: 1, ident: 1, doc: 1 } });

  const dstPath = path.join(dir, 'out.db');
  migrateDb({ srcPath, dstPath, dbFile: 'app.db', classes, maps: expMaps() });
  const src = openRo(srcPath);
  const dst = openRo(dstPath);
  const srcRows = rows(src, 'SELECT * FROM t ORDER BY id');
  const dstRows = rows(dst, 'SELECT * FROM t ORDER BY id');
  src.close();
  dst.close();
  for (const [column, count] of Object.entries(plan.changes.t)) {
    const target = expMaps().mapName(column);
    const changed = srcRows.filter((r, i) => r[column] !== dstRows[i][target]).length;
    assert.equal(changed, count, `${column}: ${changed} changed vs plan ${count}`);
  }
});

test('a WAL source with un-checkpointed rows migrates completely and the source dir is untouched', (t) => {
  const dir = tmpDir(t);
  const live = path.join(dir, 'live.db');
  const open = new DatabaseSync(live);
  open.exec('PRAGMA journal_mode=WAL');
  open.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, tag TEXT)');
  for (let i = 1; i <= 50; i += 1) open.prepare('INSERT INTO t VALUES (?,?)').run(i, `${L.prefix}x`);
  // The fixture keeps the frames that are still only in the -wal (a crash, not a clean close), in a
  // dir of its own so the listing proves nothing was written beside the source (no -shm).
  const srcDir = path.join(dir, 'src');
  fs.mkdirSync(srcDir);
  const srcPath = path.join(srcDir, 'wal.db');
  fs.copyFileSync(live, srcPath);
  fs.copyFileSync(`${live}-wal`, `${srcPath}-wal`);
  open.close();
  assert.ok(fs.existsSync(`${srcPath}-wal`), 'fixture must have a -wal');
  const before = fs.readdirSync(srcDir).sort();

  const classes = { schema: 1, dbs: { 'wal.db': { tables: { t: { id: 'plain', tag: 'tag' } } } } };
  const plan = planDb({ srcPath, dbFile: 'wal.db', classes, maps: expMaps() });
  assert.deepEqual(plan.changes, { t: { tag: 50 } });
  assert.deepEqual(fs.readdirSync(srcDir).sort(), before);

  const dstPath = path.join(dir, 'out.db');
  const result = migrateDb({ srcPath, dstPath, dbFile: 'wal.db', classes, maps: expMaps() });
  assert.deepEqual(fs.readdirSync(srcDir).sort(), before);
  assert.equal(fs.existsSync(`${dstPath}.src`), false);

  const out = openRo(dstPath);
  assert.deepEqual(rows(out, "SELECT count(*) AS n FROM t WHERE tag = 'memda-x'"), [{ n: 50 }]);
  out.close();
  assert.deepEqual(result.tables.t, { rows: 50 });
});

// The --sync path hands
// migrateDb a srcPath that is ALREADY a private snapshot under the stage's own `base.next/` (this run) or
// `base/` (the previous pass), so the second whole copy `stageSource` would make is skipped and the source
// is read READ-ONLY in place. The migrated database is the same either way, no `<dst>.src` is left behind,
// and no copy of the source is made at all (the plan also reads the snapshot in place).
test('privateSnapshot: migrateDb reads its own snapshot in place and produces the same database', (t) => {
  const dir = tmpDir(t);
  const srcPath = buildMain(dir);
  const classes = mainClasses(srcPath);

  // A fixture standing in for `<stage>/base.next/app.db`: a private copy the run already made.
  const ownSnapshot = path.join(dir, 'base.next', 'app.db');
  fs.mkdirSync(path.dirname(ownSnapshot), { recursive: true });
  fs.copyFileSync(srcPath, ownSnapshot);

  const copies = t.mock.method(fs, 'copyFileSync');
  const copiesOfSnapshot = () => copies.mock.calls.filter((c) => String(c.arguments[0]) === ownSnapshot).length;

  const plainDst = path.join(dir, 'out-plain.db');
  const plain = migrateDb({ srcPath: ownSnapshot, dstPath: plainDst, dbFile: 'app.db', classes, maps: expMaps() });
  const plainCopies = copiesOfSnapshot();

  const privateDst = path.join(dir, 'out-private.db');
  const privat = migrateDb({ srcPath: ownSnapshot, dstPath: privateDst, dbFile: 'app.db', classes, maps: expMaps(), privateSnapshot: true });
  const privateCopies = copiesOfSnapshot() - plainCopies;

  assert.equal(plainCopies, 2, 'without privateSnapshot the source is copied for the plan AND for the render');
  assert.equal(privateCopies, 0, 'privateSnapshot copies nothing: the plan and the render both read the snapshot in place');

  // The same migrated database: same tables and row counts, same stored schema, same rows.
  assert.deepEqual(privat.tables, plain.tables, 'same tables and row counts');
  assert.deepEqual(schemaRows(privateDst), schemaRows(plainDst), 'same schema');
  const privateDb = openRo(privateDst);
  const plainDb = openRo(plainDst);
  try {
    const sql = 'SELECT id, tag, num FROM t ORDER BY id';
    assert.deepEqual(rows(privateDb, sql), rows(plainDb, sql), 'same rows');
  } finally {
    privateDb.close();
    plainDb.close();
  }
  // No `<dst>.src` staging dir is left behind, and the run's own snapshot is left as it was.
  assert.equal(fs.existsSync(`${privateDst}.src`), false);
  assert.equal(fs.existsSync(`${plainDst}.src`), false);
  assert.equal(fs.existsSync(ownSnapshot), true, 'reading the private snapshot consumes nothing');
});

test('planDb removes the staging dir it was given and never writes beside the source', (t) => {
  const dir = tmpDir(t);
  const srcPath = buildMain(dir);
  const staging = path.join(dir, 'stage');
  const before = fs.readdirSync(dir).sort();
  planDb({ srcPath, dbFile: 'app.db', classes: mainClasses(srcPath), maps: expMaps(), stagingDir: staging });
  assert.deepEqual(fs.readdirSync(dir).sort(), before); // the staging dir is gone again
  assert.equal(fs.existsSync(staging), false);
});

test('in tools (real brand.js) every table keeps the source rows', (t) => {
  const dir = tmpDir(t);
  const srcPath = buildMain(dir);
  const dstPath = path.join(dir, 'out.db');
  // The pair this tree's brand.js really is. In tools CURRENT equals LEGACY, so it is the identity:
  // the manifest keys are the source's own names and every row comes out byte-identical. The oss
  // export renames CURRENT, so there the same pair is memda -> memda: the manifest is CURRENT-keyed
  // and the destination carries the mapped names and brand cells. Assert this tree's truth.
  const sameBrand = REAL_CURRENT.homeDirName === REAL_LEGACY.homeDirName;
  const real = maps.createMaps({ fromHome: '/Users/example-alice', toHome: '/Users/example-alice' });
  migrateDb({
    srcPath,
    dstPath,
    dbFile: 'app.db',
    classes: sameBrand ? manifest('app.db', srcPath, toolsColumns()) : mainClasses(srcPath),
    maps: real,
  });

  const src = openRo(srcPath);
  const dst = openRo(dstPath);
  if (sameBrand) {
    const tables = rows(src, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => r.name);
    for (const name of tables) {
      assert.deepEqual(rows(dst, `SELECT * FROM "${name}" ORDER BY rowid`), rows(src, `SELECT * FROM "${name}" ORDER BY rowid`), name);
    }
  } else {
    // memda -> memda: `t`'s brand column name moves and its tag/identity/path/json cells are mapped,
    // while its semantic/secret/plain cells are carried byte for byte; `settings` keeps its keys and
    // carries the CURRENT brand marker the engine stamps (the whole-table expectations).
    assert.deepEqual(rows(dst, 'SELECT * FROM t ORDER BY id'), [
      {
        id: 1,
        memda_url: `${FROM}/.memda/img.png`,
        tag: 'memda-coding',
        ident: 'memda-box-ad9210',
        sem: L.sem,
        sec: L.secret,
        num: 42,
        doc: `{"cwd":"${FROM}/.memda/x","a":[{"source":"memda-diary"}]}`,
      },
      { id: 2, memda_url: '/opt/other/img.png', tag: 'plain', ident: 'plain-id', sem: 'plain text', sec: 'plain secret', num: 7, doc: '{"n":1}' },
    ]);
    assert.deepEqual(rows(dst, "SELECT value FROM settings WHERE key = 'storage_brand'"), [{ value: 'memda' }]);
  }
  src.close();
  dst.close();
});

test('a WITHOUT ROWID table migrates in primary-key order; a manifest column the source lacks is reported', (t) => {
  const dir = tmpDir(t);
  const srcPath = path.join(dir, 'wr.db');
  const db = new DatabaseSync(srcPath);
  db.exec('CREATE TABLE wr (id TEXT PRIMARY KEY, tag TEXT) WITHOUT ROWID');
  const insert = db.prepare('INSERT INTO wr VALUES (?,?)');
  db.exec('BEGIN');
  for (let i = 0; i < 12000; i += 1) insert.run(String(i).padStart(6, '0'), `${L.prefix}x`);
  db.exec('COMMIT');
  db.close();

  const classes = { schema: 1, dbs: { 'wr.db': { tables: { wr: { id: 'plain', tag: 'tag', removed_at: 'plain' } } } } };
  const dstPath = path.join(dir, 'wr.out');
  const result = migrateDb({ srcPath, dstPath, dbFile: 'wr.db', classes, maps: expMaps() });
  assert.deepEqual(result.missing, [{ table: 'wr', column: 'removed_at' }]);
  assert.deepEqual(result.changes, { wr: { tag: 12000 } });
  const out = openRo(dstPath);
  assert.deepEqual(rows(out, "SELECT count(*) AS n FROM wr WHERE tag = 'memda-x'"), [{ n: 12000 }]);
  assert.deepEqual(rows(out, 'SELECT count(*) AS n FROM wr'), [{ n: 12000 }]);
  out.close();
});

// PRAGMA table_list on a finished file: `wr`/`strict` are SQLite's own answer, and the option order of
// the stored DDL is not ours to predict (`) WITHOUT ROWID, STRICT` is one spelling of two).
const tableFlags = (p, table) => {
  const db = openRo(p);
  const row = db.prepare('PRAGMA table_list').all().find((r) => r.name === table);
  db.close();
  return row ? { type: row.type, wr: row.wr, strict: row.strict } : null;
};

test('a table declared ") WITHOUT ROWID, STRICT" migrates by primary key and stays both', (t) => {
  const dir = tmpDir(t);
  const srcPath = path.join(dir, 'strict-wr.db');
  const db = new DatabaseSync(srcPath);
  // The option order that defeated a DDL regex: the parentheses close before the options start.
  db.exec('CREATE TABLE t (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID, STRICT');
  const insert = db.prepare('INSERT INTO t VALUES (?,?)');
  for (const k of ['a', 'b', 'c']) insert.run(k, `${L.prefix}${k}`);
  db.close();

  const classes = { schema: 1, dbs: { 'strict-wr.db': { tables: { t: { k: 'plain', v: 'tag' } } } } };
  const dstPath = path.join(dir, 'strict-wr.out');
  const result = migrateDb({ srcPath, dstPath, dbFile: 'strict-wr.db', classes, maps: expMaps() });

  assert.deepEqual(result.changes, { t: { v: 3 } });
  assert.deepEqual(result.tables.t, { rows: 3 });
  assert.deepEqual(tableFlags(dstPath, 't'), { type: 'table', wr: 1, strict: 1 });
  const out = openRo(dstPath);
  assert.deepEqual(rows(out, 'SELECT k, v FROM t ORDER BY k'), [
    { k: 'a', v: 'memda-a' }, { k: 'b', v: 'memda-b' }, { k: 'c', v: 'memda-c' },
  ]);
  out.close();
});

// The `task-manager.db/conversation_ingest_cursor_v2` shape: a STRICT WITHOUT ROWID table whose PRIMARY
// KEY is itself a REWRITTEN class (`source_id` is `slug-prefix`) and which carries a second rewritten
// column (`provider` is `tag`). A rowid is a stable handle, but a WITHOUT ROWID table's address IS its
// primary key: once the pass rewrites `source_id`, the old key addresses no row, and the `provider`
// UPDATE that follows it inside the same row changed ZERO rows -- silently (no error, `changes` is a
// plan-time count on the SOURCE side, so nothing noticed). The legacy tag survived into the target and
// verify-dbs refused (one line per rewritten cell).
test('a WITHOUT ROWID row keeps every rewrite when its own PRIMARY KEY is rewritten', (t) => {
  const dir = tmpDir(t);
  const srcPath = path.join(dir, 'wrpk.db');
  const db = new DatabaseSync(srcPath);
  db.exec('CREATE TABLE cur (source_id TEXT PRIMARY KEY, provider TEXT NOT NULL, byte_offset INTEGER NOT NULL) WITHOUT ROWID, STRICT');
  const insert = db.prepare('INSERT INTO cur VALUES (?,?,?)');
  // Three rows whose key the `slug-prefix` class rewrites (`<legacy>:` -> `<current>:`), and one whose
  // key is not prefixed at all (that row's `provider` was always rewritten -- only the key-rewritten
  // rows lost their second write).
  for (let i = 0; i < 3; i += 1) insert.run(`${L.brand}:src-${i}`, L.brand, i);
  insert.run('plain:src', L.brand, 9);
  db.close();

  const classes = { schema: 1, dbs: { 'wrpk.db': { tables: { cur: { source_id: 'slug-prefix', provider: 'tag', byte_offset: 'plain' } } } } };
  const dstPath = path.join(dir, 'wrpk.out');
  const result = migrateDb({ srcPath, dstPath, dbFile: 'wrpk.db', classes, maps: expMaps() });
  // The plan counts the cells that WANT rewriting (source-side scan), so these numbers hold either way.
  assert.deepEqual(result.changes, { cur: { source_id: 3, provider: 4 } });

  const out = openRo(dstPath);
  assert.deepEqual(rows(out, 'SELECT source_id, provider, byte_offset FROM cur ORDER BY source_id'), [
    { source_id: 'memda:src-0', provider: 'memda', byte_offset: 0 },
    { source_id: 'memda:src-1', provider: 'memda', byte_offset: 1 },
    { source_id: 'memda:src-2', provider: 'memda', byte_offset: 2 },
    { source_id: 'plain:src', provider: 'memda', byte_offset: 9 },
  ]);
  out.close();

  // And the verifier agrees: this is the refusal, reproduced at engine scale.
  const verified = verifyDb({ srcPath, dstPath, dbFile: 'wrpk.db', classes, brand: { legacy: REAL_LEGACY, current: EXPORT_CURRENT }, fromHome: FROM, toHome: TO });
  assert.deepEqual(verified.mismatches, []);
  assert.strictEqual(verified.ok, true);
});

test('a STRICT rowid table migrates by rowid and stays strict', (t) => {
  const dir = tmpDir(t);
  const srcPath = path.join(dir, 'strict.db');
  const db = new DatabaseSync(srcPath);
  db.exec('CREATE TABLE s (id INTEGER PRIMARY KEY, tag TEXT) STRICT');
  db.prepare('INSERT INTO s VALUES (?,?)').run(1, L.tag);
  db.close();

  const classes = { schema: 1, dbs: { 'strict.db': { tables: { s: { id: 'plain', tag: 'tag' } } } } };
  const dstPath = path.join(dir, 'strict.out');
  const result = migrateDb({ srcPath, dstPath, dbFile: 'strict.db', classes, maps: expMaps() });

  assert.deepEqual(result.tables.s, { rows: 1 });
  assert.deepEqual(result.ftsSkipped, []);
  assert.deepEqual(tableFlags(dstPath, 's'), { type: 'table', wr: 0, strict: 1 });
  const out = openRo(dstPath);
  assert.deepEqual(rows(out, 'SELECT id, tag FROM s'), [{ id: 1, tag: 'memda-coding' }]);
  out.close();
});

test('ignoreTables: a matching table is refused by nothing and carried over untouched', (t) => {
  const dir = tmpDir(t);
  const srcPath = path.join(dir, 'ig.db');
  const db = new DatabaseSync(srcPath);
  db.exec(`
    CREATE TABLE live (id INTEGER PRIMARY KEY, tag TEXT);
    CREATE TABLE _retired__split (id INTEGER PRIMARY KEY, ${L.url} TEXT);
  `);
  db.prepare('INSERT INTO live VALUES (?,?)').run(1, L.tag);
  db.prepare('INSERT INTO _retired__split VALUES (?,?)').run(1, `${FROM}/${L.home}/old`);
  db.close();

  const classes = {
    schema: 1,
    ignoreTables: ['_retired__*'],
    dbs: { 'ig.db': { tables: { live: { id: 'plain', tag: 'tag' } } } },
  };
  const dstPath = path.join(dir, 'ig.out');
  const plan = planDb({ srcPath, dbFile: 'ig.db', classes, maps: expMaps() });
  // Without the glob this table has no manifest entry (an unclassified-table refusal) and its legacy
  // column name would be renamed; with it, the plan neither refuses nor renames.
  assert.deepEqual(plan.unclassified, []);
  assert.deepEqual(plan.refusals, []);
  assert.deepEqual(plan.ignored, ['_retired__split']);
  assert.deepEqual(plan.renames.columns, []);

  const result = migrateDb({ srcPath, dstPath, dbFile: 'ig.db', classes, maps: expMaps() });
  assert.deepEqual(result.ignored, ['_retired__split']);
  assert.deepEqual(result.changes, { live: { tag: 1 } });
  assert.deepEqual(result.tables._retired__split, { rows: 1 });
  const src = openRo(srcPath);
  const dst = openRo(dstPath);
  for (const table of ['_retired__split']) {
    assert.deepEqual(rows(dst, `SELECT * FROM "${table}"`), rows(src, `SELECT * FROM "${table}"`), table);
    assert.equal(objectSqlOf(dst, table), objectSqlOf(src, table), `${table} DDL`);
  }
  assert.deepEqual(rows(dst, 'SELECT id, tag FROM live'), [{ id: 1, tag: 'memda-coding' }]);
  src.close();
  dst.close();
});

test('an FTS5 table whose content= table is gone is skipped, not rebuilt', (t) => {
  const dir = tmpDir(t);
  const srcPath = path.join(dir, 'fts-gone.db');
  const db = new DatabaseSync(srcPath);
  db.exec(`
    CREATE TABLE keep (id INTEGER PRIMARY KEY, body TEXT);
    CREATE VIRTUAL TABLE keep_fts USING fts5(body, content='keep', content_rowid='id');
    CREATE VIRTUAL TABLE gone_fts USING fts5(body, content='gone', content_rowid='id');
  `);
  db.prepare(`INSERT INTO keep VALUES (1, '${L.diary} hello')`).run();
  db.prepare(`INSERT INTO keep_fts(rowid, body) VALUES (1, '${L.diary} hello')`).run();
  db.close();

  const classes = manifest('fts-gone.db', srcPath, { keep: { id: 'plain', body: 'tag' } });
  const dstPath = path.join(dir, 'fts-gone.out');
  const result = migrateDb({ srcPath, dstPath, dbFile: 'fts-gone.db', classes, maps: expMaps() });

  assert.deepEqual(result.ftsSkipped, ['gone_fts']);
  assert.deepEqual(result.ftsRebuilt, ['keep_fts']);
  assert.deepEqual(result.tables.gone_fts, { rows: null });
  const out = openRo(dstPath);
  assert.deepEqual(rows(out, "SELECT rowid FROM keep_fts WHERE keep_fts MATCH '\"memda-diary\"'"), [{ rowid: 1 }]);
  out.close();
});

// export: keep-begin
// (b'): the EXACT legacy MCP tool tokens an `mcp-tokens` column rewrites, and the text that must
// survive verbatim (a non-brand tool, a versioned name, a URL, and a bare server name in prose). Every
// line is BUILT from the brand data above; held through the export's rename, so the legacy -> current
// rewrite is exercised in both trees.
const MCP_SRC = [
  `resume with ${L_GET} then ${L_ASK}`,
  `call mcp__${L_SRV}__${L_GET} directly`,
  `and mcp__${L_SRV}__search_memories too`,
  `and mcp__${L_SPELL[9]}__${L_GET} too`,
  'a non-brand search_memories is left',
  `a versioned ${L_GET}_v2 is left`,
  `see https://example.com/docs/${L_SEARCH} for the url`,
  `the ${L_SRV} server is offline`,
].join('\n');
const MCP_DST = [
  `resume with ${lCur(L_GET)} then ${lCur(L_ASK)}`,
  `call mcp__${L_CUR}__${lCur(L_GET)} directly`,
  `and mcp__${L_CUR}__search_memories too`,
  `and mcp__${L_CUR}__${lCur(L_GET)} too`,
  'a non-brand search_memories is left',
  `a versioned ${L_GET}_v2 is left`,
  `see https://example.com/docs/${L_SEARCH} for the url`,
  `the ${L_SRV} server is offline`,
].join('\n');
// One legacy token per moved column family, so the class is proved on a memory, a skill, a job and a
// saved prompt (moved all four); the qualified form proves the server part is rewritten too.
const MCP_SKILL_SRC = `run ${L_SEARCH} for context`;
const MCP_SKILL_DST = `run ${lCur(L_SEARCH)} for context`;
const MCP_JOB_SRC = 'nothing legacy in this job';
const MCP_PROMPT_SRC = `call mcp__${L_SRV}__${L_GET}`;
const MCP_PROMPT_DST = `call mcp__${L_CUR}__${lCur(L_GET)}`;
// export: keep-end

function buildMcp(dir) {
  const p = path.join(dir, 'mcp.db');
  const db = new DatabaseSync(p);
  db.exec(`
    CREATE TABLE memories (id INTEGER PRIMARY KEY, content TEXT);
    CREATE TABLE skills (id INTEGER PRIMARY KEY, prompt_template TEXT);
    CREATE TABLE jobs (id INTEGER PRIMARY KEY, prompt TEXT);
    CREATE TABLE prompts (id INTEGER PRIMARY KEY, content TEXT);
  `);
  db.prepare('INSERT INTO memories VALUES (?, ?)').run(1, MCP_SRC);
  db.prepare('INSERT INTO skills VALUES (?, ?)').run(1, MCP_SKILL_SRC);
  db.prepare('INSERT INTO jobs VALUES (?, ?)').run(1, MCP_JOB_SRC);
  db.prepare('INSERT INTO prompts VALUES (?, ?)').run(1, MCP_PROMPT_SRC);
  db.close();
  return p;
}

const MCP_CLASSES = () => ({
  schema: 1,
  dbs: {
    'mcp.db': {
      tables: {
        memories: { id: 'plain', content: 'mcp-tokens' },
        skills: { id: 'plain', prompt_template: 'mcp-tokens' },
        jobs: { id: 'plain', prompt: 'mcp-tokens' },
        prompts: { id: 'plain', content: 'mcp-tokens' },
      },
    },
  },
});

test("(b'): mcp-tokens rewrites the exact legacy tool tokens and reports the rest", (t) => {
  const dir = tmpDir(t);
  const srcPath = buildMcp(dir);
  const dstPath = path.join(dir, 'mcp.out');
  const zero = { rewritten: { qualified: 0, bare: 0 }, unrewritten: { partial: 0, 'url-or-path': 0, 'bare-server-name': 0 } };

  const plan = planDb({ srcPath, dbFile: 'mcp.db', classes: MCP_CLASSES(), maps: expMaps() });
  // The per-column change count flows through plan.changes like any other class; jobs.prompt holds no
  // token, so it is absent here (nothing changed) but still listed in the report below.
  assert.deepEqual(plan.changes, { skills: { prompt_template: 1 }, memories: { content: 1 }, prompts: { content: 1 } });
  // Every mcp-tokens column EXAMINED is listed with explicit counts: the lineage of what was rewritten
  // and what was deliberately left (the three reported-but-unrewritten classes, and an all-zero column).
  // memories.content holds THREE qualified tokens: two in the original hyphen-form fixture and one
  // normalized-form cell (the server name with every character outside [A-Za-z0-9_] replaced by `_`)
  // added here, each counted as a rewritten qualified occurrence (2 + 1 = 3).
  assert.deepEqual(plan.mcpTokens, {
    'memories.content': { rewritten: { qualified: 3, bare: 2 }, unrewritten: { partial: 1, 'url-or-path': 1, 'bare-server-name': 1 } },
    'skills.prompt_template': { rewritten: { qualified: 0, bare: 1 }, unrewritten: { partial: 0, 'url-or-path': 0, 'bare-server-name': 0 } },
    'jobs.prompt': zero,
    'prompts.content': { rewritten: { qualified: 1, bare: 0 }, unrewritten: { partial: 0, 'url-or-path': 0, 'bare-server-name': 0 } },
  });

  migrateDb({ srcPath, dstPath, dbFile: 'mcp.db', classes: MCP_CLASSES(), maps: expMaps() });
  const out = openRo(dstPath);
  assert.equal(rows(out, 'SELECT content FROM memories WHERE id = 1')[0].content, MCP_DST);
  assert.equal(rows(out, 'SELECT prompt_template FROM skills WHERE id = 1')[0].prompt_template, MCP_SKILL_DST);
  assert.equal(rows(out, 'SELECT prompt FROM jobs WHERE id = 1')[0].prompt, MCP_JOB_SRC);
  assert.equal(rows(out, 'SELECT content FROM prompts WHERE id = 1')[0].content, MCP_PROMPT_DST);
  out.close();
});

// The brain's real capture-trigger shape (packages/agent/brain/brain-sync-v2-schema.js:99-142): a write to a
// watched column stamps brain_row_clock and bumps brain_local_seq/brain_vv, and does so only while
// the connection has NO table named brain_sync_applying. `memories` is the table copied here, with
// the memories-only host-local exclusion of its WHEN clause (HOST_LOCAL_MEMORY_SOURCES is the single
// literal 'skill_reference'), so the trigger text is the generator's own.
const SKIP_WHEN = "NOT EXISTS (SELECT 1 FROM pragma_table_list WHERE name = 'brain_sync_applying')";
const MEMORY_WATCH = ['content', 'content_raw', 'subject', 'metadata', 'importance', 'archived_at'];

function captureTriggers(table, watch) {
  const hostLocal = (row) => ` AND ${row}.source NOT IN ('skill_reference')`;
  const body = (row, deleted) => `
      INSERT INTO brain_local_seq (id, next_seq) VALUES (1, 1)
      ON CONFLICT(id) DO UPDATE SET next_seq = next_seq + 1;
      INSERT INTO brain_row_clock (table_name, row_id, updated_at, origin_instance_id, origin_seq, deleted)
      VALUES ('${table}', ${row}, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
              COALESCE((SELECT instance_id FROM brain_local_identity WHERE id = 1), ''),
              (SELECT next_seq FROM brain_local_seq WHERE id = 1), ${deleted})
      ON CONFLICT(table_name, row_id) DO UPDATE SET
        updated_at = excluded.updated_at,
        origin_instance_id = excluded.origin_instance_id,
        origin_seq = excluded.origin_seq,
        deleted = excluded.deleted;
      INSERT INTO brain_vv (origin_instance_id, max_seq)
      VALUES (COALESCE((SELECT instance_id FROM brain_local_identity WHERE id = 1), ''),
              (SELECT next_seq FROM brain_local_seq WHERE id = 1))
      ON CONFLICT(origin_instance_id) DO UPDATE SET max_seq = MAX(max_seq, excluded.max_seq);`;
  const live = body('new.id', '0');
  const watchList = watch.map((c) => `"${c}"`).join(', ');
  return `
    CREATE TRIGGER brain_outbox_${table}_ai AFTER INSERT ON ${table}
    WHEN ${SKIP_WHEN}${hostLocal('NEW')}
    BEGIN${live}
    END;
    CREATE TRIGGER brain_outbox_${table}_au AFTER UPDATE OF ${watchList} ON ${table}
    WHEN ${SKIP_WHEN}${hostLocal('NEW')}
    BEGIN${live}
    END;
    CREATE TRIGGER brain_outbox_${table}_ad AFTER DELETE ON ${table}
    WHEN ${SKIP_WHEN}${hostLocal('OLD')}
    BEGIN${body('old.id', '1')}
    END;
  `;
}

// The four sync bookkeeping tables as the real brain declares them (brain/schema.js:1408 +
// brain-sync-v2-schema.js:29-45); their columns are copied verbatim, never rewritten.
const BRAIN_CLOCK_TABLES = {
  brain_row_clock: { table_name: 'plain', row_id: 'plain', updated_at: 'plain', origin_instance_id: 'plain', origin_seq: 'plain', deleted: 'plain' },
  brain_local_seq: { id: 'plain', next_seq: 'plain' },
  brain_vv: { origin_instance_id: 'plain', max_seq: 'plain' },
  brain_local_identity: { id: 'plain', instance_id: 'plain' },
};

const BRAIN_COLUMNS = {
  memories: {
    id: 'plain', content: 'tag', content_raw: 'plain', subject: 'plain', metadata: 'plain',
    importance: 'plain', archived_at: 'plain', source: 'plain',
  },
  ...BRAIN_CLOCK_TABLES,
};

function buildBrain(dir) {
  const p = path.join(dir, 'brain.db');
  const db = new DatabaseSync(p);
  db.exec(`
    CREATE TABLE memories (
      id INTEGER PRIMARY KEY, content TEXT, content_raw TEXT, subject TEXT, metadata TEXT,
      importance REAL, archived_at TEXT, source TEXT
    );
    CREATE TABLE brain_row_clock (
      table_name TEXT NOT NULL, row_id TEXT NOT NULL, updated_at TEXT NOT NULL,
      origin_instance_id TEXT NOT NULL DEFAULT '', origin_seq INTEGER NOT NULL DEFAULT 0,
      deleted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (table_name, row_id)
    );
    CREATE TABLE brain_local_identity (id INTEGER PRIMARY KEY CHECK (id = 1), instance_id TEXT NOT NULL);
    CREATE TABLE brain_local_seq (id INTEGER PRIMARY KEY CHECK (id = 1), next_seq INTEGER NOT NULL);
    CREATE TABLE brain_vv (origin_instance_id TEXT PRIMARY KEY, max_seq INTEGER NOT NULL);
    ${captureTriggers('memories', MEMORY_WATCH)}
  `);
  db.prepare('INSERT INTO brain_local_identity VALUES (1, ?)').run(L.ident);
  const insert = db.prepare('INSERT INTO memories VALUES (?,?,?,?,?,?,?,?)');
  insert.run(1, L.tag, 'raw', 'subject', '{}', 0.5, null, 'conversation');
  insert.run(2, 'plain memory', 'raw', 'subject', '{}', 0.5, null, 'conversation');
  // The rows above fired the fixture's own triggers (this connection holds no sentinel), so the
  // pre-existing clock rows are seeded last, over whatever those triggers wrote.
  db.prepare('INSERT INTO brain_local_seq VALUES (1, 7) ON CONFLICT(id) DO UPDATE SET next_seq = 7').run();
  db.prepare('INSERT INTO brain_vv VALUES (?, 7) ON CONFLICT(origin_instance_id) DO UPDATE SET max_seq = 7').run(L.ident);
  const seedClock = db.prepare(`INSERT INTO brain_row_clock VALUES (?,?,?,?,?,?)
    ON CONFLICT(table_name, row_id) DO UPDATE SET updated_at = excluded.updated_at,
      origin_instance_id = excluded.origin_instance_id, origin_seq = excluded.origin_seq, deleted = excluded.deleted`);
  seedClock.run('memories', '1', '2026-01-01T00:00:00.000Z', L.ident, 7, 0);
  seedClock.run('memories', '2', '2026-01-02T00:00:00.000Z', L.ident, 2, 0);
  db.close();
  return p;
}

const clocksOf = (p) => {
  const db = openRo(p);
  const out = {};
  for (const table of Object.keys(BRAIN_CLOCK_TABLES)) out[table] = rows(db, `SELECT * FROM ${table} ORDER BY rowid`);
  db.close();
  return out;
};

test('a migration does not re-stamp the brain sync clocks of the rows it rewrites', (t) => {
  const dir = tmpDir(t);
  const srcPath = buildBrain(dir);
  const dstPath = path.join(dir, 'brain.out');

  // Control: the fixture's triggers are live — one UNGUARDED rewrite of a watched column on a copy
  // moves the clock. So the assertions below prove the sentinel, not a trigger that never fired.
  const probePath = path.join(dir, 'probe.db');
  fs.copyFileSync(srcPath, probePath);
  const probe = new DatabaseSync(probePath);
  probe.prepare('UPDATE memories SET content = ? WHERE id = 1').run('probe');
  assert.deepEqual(rows(probe, 'SELECT next_seq FROM brain_local_seq WHERE id = 1'), [{ next_seq: 8 }]);
  probe.close();

  const srcClocks = clocksOf(srcPath);
  assert.deepEqual(srcClocks.brain_row_clock, [
    { table_name: 'memories', row_id: '1', updated_at: '2026-01-01T00:00:00.000Z', origin_instance_id: L.ident, origin_seq: 7, deleted: 0 },
    { table_name: 'memories', row_id: '2', updated_at: '2026-01-02T00:00:00.000Z', origin_instance_id: L.ident, origin_seq: 2, deleted: 0 },
  ]);
  assert.deepEqual(srcClocks.brain_local_seq, [{ id: 1, next_seq: 7 }]);
  assert.deepEqual(srcClocks.brain_vv, [{ origin_instance_id: L.ident, max_seq: 7 }]);

  const result = migrateDb({ srcPath, dstPath, dbFile: 'brain.db', classes: manifest('brain.db', srcPath, BRAIN_COLUMNS), maps: expMaps() });

  const dst = openRo(dstPath);
  // The cell the migration came for is rewritten...
  assert.deepEqual(rows(dst, 'SELECT content, source FROM memories ORDER BY id'), [
    { content: 'memda-coding', source: 'conversation' },
    { content: 'plain memory', source: 'conversation' },
  ]);
  // ...and the sync bookkeeping carries over byte for byte, row clock included.
  assert.deepEqual(clocksOf(dstPath), srcClocks);
  // The sentinel was TEMP: nothing of it is left in the finished file.
  assert.deepEqual(rows(dst, "SELECT name, type FROM pragma_table_list WHERE name = 'brain_sync_applying'"), []);
  dst.close();
  assert.deepEqual(result.changes, { memories: { content: 1 } });
});

test('timing note: 200,000 tagged rows', (t) => {
  const dir = tmpDir(t);
  const srcPath = path.join(dir, 'big.db');
  const db = new DatabaseSync(srcPath);
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, tag TEXT)');
  const insert = db.prepare('INSERT INTO t VALUES (?,?)');
  db.exec('BEGIN');
  for (let i = 1; i <= 200000; i += 1) insert.run(i, `${L.prefix}tag-${i}`);
  db.exec('COMMIT');
  db.close();

  const dstPath = path.join(dir, 'big.out');
  const started = process.hrtime.bigint();
  migrateDb({
    srcPath, dstPath, dbFile: 'big.db', maps: expMaps(),
    classes: { schema: 1, dbs: { 'big.db': { tables: { t: { id: 'plain', tag: 'tag' } } } } },
  });
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  const out = openRo(dstPath);
  assert.deepEqual(rows(out, "SELECT count(*) AS n FROM t WHERE tag LIKE 'memda-tag-%'"), [{ n: 200000 }]);
  out.close();
  t.diagnostic(`200,000 rows: ${elapsedMs.toFixed(0)} ms elapsed, maxRSS ${(process.resourceUsage().maxRSS / 1024).toFixed(1)} MiB`);
});

// A CTM permission rule names the MCP server in structured form; after the rename the legacy spelling
// would match nothing, so an always-allow rule would silently stop applying (cut-over census finding).
// Every form CTM parses (packages/ctm/lib/permission-match.js:14-22) plus the permission globs;
// a rule for another server and a non-MCP rule stay as written. The legacy spellings come from brand.js
// LEGACY at runtime (never a literal here: the export also moves layout paths, and `<server>/` reads as one).
const RULE_SERVER = REAL_LEGACY.mcpServerName;
const RULE_SERVER_NORM = RULE_SERVER.replace(/[^A-Za-z0-9_]/g, '_');
const RULE_TOOL = REAL_LEGACY.mcpToolNames.find((name) => name.endsWith('_get_session'));
const RULE_SRC = [`MCP(${RULE_SERVER})`, `MCP(${RULE_SERVER}/${RULE_TOOL})`, `MCP(${RULE_SERVER}/*)`, `MCP(${RULE_SERVER}:readonly)`, `mcp__${RULE_SERVER}__*`, `mcp__${RULE_SERVER_NORM}__*`, 'MCP(other-server/*)', 'Bash(npm test:*)'];
const RULE_DST = ['MCP(memda)', 'MCP(memda/memda_get_session)', 'MCP(memda/*)', 'MCP(memda:readonly)', 'mcp__memda__*', 'mcp__memda__*', 'MCP(other-server/*)', 'Bash(npm test:*)'];

test('perm_rules.rule follows the MCP server rename; charter repo roots follow a --path-alias; verify agrees', (t) => {
  const dir = tmpDir(t);
  const real = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'lib', 'migrate', 'column-classes.json'), 'utf8')).dbs['core.db'].tables;
  const pick = ['perm_rules', 'programs', 'program_member_claims'];
  const classes = { schema: 1, dbs: { 'core.db': { tables: Object.fromEntries(pick.map((name) => [name, real[name]])) } } };
  assert.equal(real.perm_rules.rule, 'mcp-tokens');
  const srcPath = path.join(dir, 'core.db');
  const db = new DatabaseSync(srcPath);
  for (const name of pick) db.exec(`CREATE TABLE ${name} (${Object.keys(real[name]).map((c) => `"${c}" TEXT`).join(', ')})`);
  RULE_SRC.forEach((rule, i) => db.prepare('INSERT INTO perm_rules (id, rule) VALUES (?, ?)').run(String(i), rule));
  const oldRepo = `${FROM}/src/project`;
  const newRepo = `${FROM}/src/other-repo`;
  db.prepare('INSERT INTO programs (id, charter_json) VALUES (?, ?)').run('p1', JSON.stringify({ goal_md: `work in ${oldRepo}`, repos: [{ root: oldRepo, name: 'project' }] }));
  db.prepare('INSERT INTO program_member_claims (ctm_session_id, charter_repos_json) VALUES (?, ?)').run('s1', JSON.stringify([oldRepo]));
  db.close();

  const pathAliases = [{ from: oldRepo, to: newRepo }];
  const m = maps.createMaps({ current: EXPORT_CURRENT, fromHome: FROM, toHome: FROM, pathAliases });
  const dstPath = path.join(dir, 'core.out');
  migrateDb({ srcPath, dstPath, dbFile: 'core.db', classes, maps: m });
  const out = openRo(dstPath);
  try {
    assert.deepEqual(rows(out, 'SELECT rule FROM perm_rules ORDER BY CAST(id AS INTEGER)').map((r) => r.rule), RULE_DST);
    const charter = JSON.parse(rows(out, 'SELECT charter_json FROM programs')[0].charter_json);
    assert.equal(charter.repos[0].root, newRepo, 'the charter repo root follows the alias');
    assert.equal(charter.goal_md, `work in ${oldRepo}`, 'the goal text is user history, copied as written');
    assert.deepEqual(JSON.parse(rows(out, 'SELECT charter_repos_json FROM program_member_claims')[0].charter_repos_json), [newRepo]);
  } finally {
    out.close();
  }
  const verified = verifyDb({ srcPath, dstPath, dbFile: 'core.db', classes, brand: { legacy: REAL_LEGACY, current: EXPORT_CURRENT }, fromHome: FROM, toHome: FROM, pathAliases });
  assert.equal(verified.ok, true, JSON.stringify(verified.mismatches));
});

// A rehearsal refused on six columns an old install still carries on a table
// this build creates without them. They are declared LEGACY_COLUMNS (tools/migrate-column-classes.js) and
// carried: the ids as written, the project dirs mapped like any path. Spellings from brand.js at runtime.
test('legacy columns an old install still carries are classified and carried; the dirs map as paths; verify agrees', (t) => {
  const dir = tmpDir(t);
  const real = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'lib', 'migrate', 'column-classes.json'), 'utf8')).dbs['core.db'].tables;
  for (const name of ['claude_session_id', 'claude_project_dir', 'agent_session_id', 'agent_project_dir', 'tmux_session']) {
    assert.ok(real.startup_tasks[name], `startup_tasks.${name} is declared`);
  }
  assert.equal(real.ctm_runtime_input_envelopes.result_reason, 'semantic');
  const classes = { schema: 1, dbs: { 'core.db': { tables: { startup_tasks: real.startup_tasks, ctm_runtime_input_envelopes: real.ctm_runtime_input_envelopes } } } };
  const srcPath = path.join(dir, 'core.db');
  const db = new DatabaseSync(srcPath);
  for (const name of ['startup_tasks', 'ctm_runtime_input_envelopes']) {
    db.exec(`CREATE TABLE ${name} (${Object.keys(real[name]).map((c) => `"${c}" TEXT`).join(', ')})`);
  }
  const oldDir = `${FROM}/${REAL_LEGACY.homeDirName}/projects/example`;
  db.prepare('INSERT INTO startup_tasks (ctm_session_id, claude_session_id, claude_project_dir, agent_session_id, agent_project_dir, tmux_session) VALUES (?, ?, ?, ?, ?, ?)')
    .run('s1', 'legacy-agent-id', oldDir, 'agent-id', oldDir, 'example-tmux');
  db.prepare('INSERT INTO ctm_runtime_input_envelopes (input_id, result_reason) VALUES (?, ?)').run('i1', 'delivered');
  db.close();

  const m = maps.createMaps({ current: EXPORT_CURRENT, fromHome: FROM, toHome: TO });
  const dstPath = path.join(dir, 'core.out');
  migrateDb({ srcPath, dstPath, dbFile: 'core.db', classes, maps: m });
  const out = openRo(dstPath);
  try {
    const row = rows(out, 'SELECT * FROM startup_tasks')[0];
    const newDir = `${TO}/${EXPORT_CURRENT.homeDirName}/projects/example`;
    assert.deepEqual([row.claude_session_id, row.agent_session_id, row.tmux_session], ['legacy-agent-id', 'agent-id', 'example-tmux']);
    assert.deepEqual([row.claude_project_dir, row.agent_project_dir], [newDir, newDir]);
    assert.equal(rows(out, 'SELECT result_reason FROM ctm_runtime_input_envelopes')[0].result_reason, 'delivered');
  } finally {
    out.close();
  }
  const verified = verifyDb({ srcPath, dstPath, dbFile: 'core.db', classes, brand: { legacy: REAL_LEGACY, current: EXPORT_CURRENT }, fromHome: FROM, toHome: TO });
  assert.equal(verified.ok, true, JSON.stringify(verified.mismatches));
});

// The first-boot dedupe and the superseded_by pointer clears live in migrate-engine-boot-dedupe.test.js.
