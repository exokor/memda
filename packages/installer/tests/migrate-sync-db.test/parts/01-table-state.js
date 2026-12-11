'use strict';
const S = require('../state');
const fs = require('node:fs');
const path = require('node:path');
const ADDITIVE_DDL = `
  CREATE TABLE items (id INTEGER PRIMARY KEY, memda_url TEXT, tag TEXT, body TEXT);
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
`;
const REPLACED_DDL = `
  CREATE TABLE x (id INTEGER PRIMARY KEY, a TEXT, b TEXT);
  CREATE INDEX x_a ON x(a);
  CREATE TRIGGER x_au AFTER UPDATE ON x BEGIN SELECT new.id; END;
  CREATE TABLE y (id INTEGER PRIMARY KEY, note TEXT);
  CREATE TABLE z (rid INTEGER PRIMARY KEY, x_id INTEGER REFERENCES x(id) ON DELETE CASCADE, note TEXT);
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
`;



// A table's rows as stable JSON strings, sorted, over its DECLARED columns. The implicit rowid is
// carried only for a rowid-alias table (where it is the declared INTEGER PRIMARY KEY and thus stable);
// for any other table VACUUM may renumber it, so it is not part of the logical state.
function tableState(file) {
  const db = S.openRo(file);
  const out = {};
  try {
    for (const entry of db.prepare('PRAGMA table_list').all()) {
      if (entry.name.startsWith('sqlite_') || entry.type === 'shadow' || entry.type === 'virtual') continue;
      const cols = db.prepare(`PRAGMA table_xinfo(${S.q(entry.name)})`).all().filter((c) => c.hidden === 0);
      const alias = !entry.wr && cols.length === 1 && cols[0].pk === 1 && String(cols[0].type || '').trim().toUpperCase() === 'INTEGER';
      const sql = alias ? `SELECT rowid AS __rowid, * FROM ${S.q(entry.name)}` : `SELECT * FROM ${S.q(entry.name)}`;
      out[entry.name] = S.rows(db, sql).map((r) => JSON.stringify(r)).sort();
    }
  } finally {
    db.close();
  }
  return out;
}

// The logical state of one external-content FTS5 table: the rowids each token matches.
function ftsMatches(file, table, tokens) {
  const db = S.openRo(file);
  const out = {};
  try {
    for (const token of tokens) out[token] = S.rows(db, `SELECT rowid FROM ${S.q(table)} WHERE ${S.q(table)} MATCH ?`, `"${token}"`).map((r) => r.rowid).sort();
  } finally {
    db.close();
  }
  return out;
}

// `tableState` INCLUDING the virtual and shadow tables -- the FTS5 index itself. A defect lived
// in the SHADOW rows (`*_data`'s structural blocks, `*_idx`), which `tableState` deliberately skips, so
// the proof that T_{n+1} equals a fresh full run has to look at them.
function deepState(file) {
  const db = S.openRo(file);
  const out = {};
  try {
    for (const entry of db.prepare('PRAGMA table_list').all()) {
      if (entry.name.startsWith('sqlite_')) continue;
      const cols = db.prepare(`PRAGMA table_xinfo(${S.q(entry.name)})`).all().filter((c) => c.hidden === 0);
      const alias = !entry.wr && cols.length === 1 && cols[0].pk === 1 && String(cols[0].type || '').trim().toUpperCase() === 'INTEGER';
      const sql = alias ? `SELECT rowid AS __rowid, * FROM ${S.q(entry.name)}` : `SELECT * FROM ${S.q(entry.name)}`;
      out[entry.name] = S.rows(db, sql).map((r) => JSON.stringify(r)).sort();
    }
  } finally {
    db.close();
  }
  return out;
}

function integrityOf(file) {
  const db = S.openRo(file);
  try {
    return db.prepare('PRAGMA integrity_check').all().map((r) => r.integrity_check);
  } finally {
    db.close();
  }
}

// The engine's brand stamp writes `brain_metadata.storage_brand.updated_at` with `datetime('now')`, so
// two renders of the SAME snapshot can differ in that one cell at a second boundary (run.js
// `normalizeBrandMarkers` pins it the same way before its own proof). Pinning it keeps the equality
// assertion about the delta, not about the wall clock.
function pinBrandMarker(file) {
  const db = S.tuned(new S.DatabaseSync(file));
  try {
    const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'brain_metadata'").get();
    if (has) db.prepare("UPDATE brain_metadata SET updated_at = '1970-01-01T00:00:00Z' WHERE key = 'storage_brand'").run();
  } finally {
    db.close();
  }
}

// ------------------------------------------------------------------------------------------------
// fixture builder
// ------------------------------------------------------------------------------------------------

// One synthetic source snapshot covering every shape: a rowid-alias table with a classed
// path column, a WITHOUT ROWID table with a classed PK, a PK table with an unclassed key, an unkeyed
// table, a parent/child pair with ON DELETE CASCADE, a table with an AFTER UPDATE trigger that writes
// nothing, an external-content FTS5 table with its sync triggers, and settings.
function buildSnapshot(file, data) {
  fs.rmSync(file, { force: true });
  const db = S.tuned(new S.DatabaseSync(file));
  db.exec(`
    CREATE TABLE items (id INTEGER PRIMARY KEY, memda_url TEXT, tag TEXT, body TEXT);
    CREATE TABLE wr (slug TEXT PRIMARY KEY, tag TEXT, note TEXT) WITHOUT ROWID;
    CREATE TABLE pk (k TEXT PRIMARY KEY, tag TEXT, n INTEGER);
    CREATE TABLE nokey (x TEXT, y TEXT);
    CREATE TABLE par (id TEXT PRIMARY KEY, tag TEXT);
    CREATE TABLE ch (rid INTEGER PRIMARY KEY, pid TEXT REFERENCES par(id) ON DELETE CASCADE, note TEXT);
    CREATE TABLE audit (id INTEGER PRIMARY KEY, items_id INTEGER, note TEXT);
    CREATE TRIGGER items_au AFTER UPDATE ON items BEGIN SELECT new.id; END;
    CREATE TABLE mem (id INTEGER PRIMARY KEY, body TEXT);
    CREATE VIRTUAL TABLE mem_fts USING fts5(body, content='mem', content_rowid='id');
    CREATE TRIGGER mem_ai AFTER INSERT ON mem BEGIN INSERT INTO mem_fts(rowid, body) VALUES (new.id, new.body); END;
    CREATE TRIGGER mem_ad AFTER DELETE ON mem BEGIN INSERT INTO mem_fts(mem_fts, rowid, body) VALUES('delete', old.id, old.body); END;
    CREATE TRIGGER mem_au AFTER UPDATE ON mem BEGIN INSERT INTO mem_fts(mem_fts, rowid, body) VALUES('delete', old.id, old.body); INSERT INTO mem_fts(rowid, body) VALUES (new.id, new.body); END;
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
  `);
  const put = (table, cols, values) => {
    const stmt = db.prepare(`INSERT INTO ${S.q(table)} (${cols.map(S.q).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`);
    for (const row of values) stmt.run(...row);
  };
  put('items', ['id', 'memda_url', 'tag', 'body'], data.items);
  put('wr', ['slug', 'tag', 'note'], data.wr);
  put('pk', ['k', 'tag', 'n'], data.pk);
  put('nokey', ['x', 'y'], data.nokey);
  put('par', ['id', 'tag'], data.par);
  put('ch', ['rid', 'pid', 'note'], data.ch);
  put('audit', ['id', 'items_id', 'note'], data.audit);
  put('mem', ['id', 'body'], data.mem);
  for (const [id, body] of data.mem) db.prepare('INSERT INTO mem_fts(rowid, body) VALUES (?, ?)').run(id, body);
  put('settings', ['key', 'value'], data.settings);
  db.close();
  return file;
}

// The manifest: keyed by CURRENT table/column names (only `memda_url` -> `memda_url` renames). The FTS5
// virtual table and its shadow tables are "derived" (as migrate-engine.test.js marks them), read from the
// snapshot so the shadow names are the real ones.
function manifest(dbPath) {
  const classes = {
    schema: 1,
    dbs: {
      'app.db': {
        tables: {
          items: { id: 'plain', memda_url: 'path', tag: 'tag', body: 'plain' },
          wr: { slug: 'tag', tag: 'tag', note: 'plain' },
          pk: { k: 'plain', tag: 'tag', n: 'plain' },
          nokey: { x: 'plain', y: 'plain' },
          par: { id: 'plain', tag: 'plain' },
          ch: { rid: 'plain', pid: 'plain', note: 'plain' },
          audit: { id: 'plain', items_id: 'plain', note: 'plain' },
          mem: { id: 'plain', body: 'tag' },
          settings: { key: 'plain', value: 'plain' },
        },
      },
    },
  };
  if (dbPath) {
    const db = S.openRo(dbPath);
    for (const r of db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'").all()) {
      if (/^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(r.sql || '') || /_fts_/.test(r.name)) classes.dbs['app.db'].tables[r.name] = 'derived';
    }
    db.close();
  }
  return classes;
}

// ------------------------------------------------------------------------------------------------
// correction 1 -- the delete is DRIVEN FROM THE DELTA: T is reached through its index, never scanned.
// ------------------------------------------------------------------------------------------------

// A pair of files whose declared columns differ in ONE row, compared over SQLite so a 1M-row table
// need not become 1M JS strings.
function sqlDiff(aPath, bPath, table, cols) {
  const db = S.openRo(aPath);
  try {
    db.exec(`ATTACH DATABASE '${String(bPath).replace(/'/g, "''")}' AS b`);
    const list = cols.map(S.q).join(', ');
    return {
      onlyA: Number(db.prepare(`SELECT count(*) AS n FROM (SELECT ${list} FROM main.${S.q(table)} EXCEPT SELECT ${list} FROM b.${S.q(table)})`).get().n),
      onlyB: Number(db.prepare(`SELECT count(*) AS n FROM (SELECT ${list} FROM b.${S.q(table)} EXCEPT SELECT ${list} FROM main.${S.q(table)})`).get().n),
    };
  } finally {
    db.close();
  }
}

// ------------------------------------------------------------------------------------------------
// correction -- a VIRTUAL table's state in T must equal the full engine's.
// ------------------------------------------------------------------------------------------------

// The REAL-SHAPED home's brain (tests/fixtures/synthetic-home.js buildBrain): `memories` (classed),
// the self-content FTS5 shape `CREATE VIRTUAL TABLE memories_fts USING fts5(content)` -- no `content=`,
// so the engine never rebuilds it and its shadow rows are the index -- and the two `embedding_*`
// runtime stand-ins of the same shape. The manifest is the shipped one (`readManifests().columns`), the
// brand pair the repo's own (LEGACY/CURRENT), so this is the exact schema the integration test runs.
function brainRun(dir, f) {
  const dbFile = path.basename(f.brainPath);
  const classes = S.readManifests().columns;
  const brandMaps = S.maps.createMaps({ current: S.CURRENT, fromHome: f.fromHome, toHome: f.toHome });
  const snap = (dst) => {
    fs.rmSync(dst, { force: true }); // VACUUM INTO refuses an existing output file
    const db = new S.DatabaseSync(f.brainPath);
    try { db.prepare('VACUUM INTO ?').run(dst); } finally { db.close(); }
    return dst;
  };
  const s0 = snap(path.join(dir, 's0.db'));
  const s1 = snap(path.join(dir, 's1.db'));
  const Tn = path.join(dir, 'tn.db');
  S.migrateDb({ srcPath: s0, dstPath: Tn, dbFile, classes, maps: brandMaps });
  const staging = path.join(dir, 'stage');
  fs.mkdirSync(staging, { recursive: true });
  return {
    dbFile, classes, brandMaps, s0, s1, Tn, staging,
    sync: (extra = {}) => S.syncDb({ oldSnap: s0, newSnap: s1, targetDb: Tn, dbFile, classes, maps: brandMaps, stagingDir: staging, ...extra }),
    resnap: () => snap(s1),
  };
}

function buildAdditive(file, { extra = null, upgrade = null, rows = S.ADDITIVE_ROWS } = {}) {
  fs.rmSync(file, { force: true });
  const db = S.tuned(new S.DatabaseSync(file));
  try {
    db.exec(ADDITIVE_DDL);
    const ins = db.prepare('INSERT INTO items (id, memda_url, tag, body) VALUES (?, ?, ?, ?)');
    for (const row of rows) ins.run(...row);
    db.prepare("INSERT INTO settings VALUES ('storage_brand', 'memda')").run();
    if (extra) db.exec(extra);
    if (upgrade) db.exec(upgrade);
  } finally {
    db.close();
  }
  return file;
}

// The manifest for ADDITIVE_DDL. Keys are CURRENT names (so `memda_url`), plus whatever an upgrade adds:
// a manifest may declare a table a given snapshot does not carry yet.
function additiveClasses(extraTables = {}) {
  return {
    schema: 1,
    dbs: {
      'app.db': {
        tables: {
          items: { id: 'plain', memda_url: 'path', tag: 'tag', body: 'plain' },
          settings: { key: 'plain', value: 'plain' },
          ...extraTables,
        },
      },
    },
  };
}

// Every schema object that carries DDL, as `type:name:sql` -- the sqlite_master comparison asks
// for (sqlite_* internals, whose sql is NULL, are not objects a render creates).
function masterState(file) {
  const db = S.openRo(file);
  try {
    return db.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name")
      .all().map((r) => `${r.type}:${r.name}:${r.sql}`).sort();
  } finally {
    db.close();
  }
}

// Row counts per declared table -- the second half of the equality proof (design: sqlite_master AND row
// counts).
function rowCounts(file) {
  const db = S.openRo(file);
  const out = {};
  try {
    for (const r of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()) {
      out[r.name] = Number(db.prepare(`SELECT count(*) AS n FROM ${S.q(r.name)}`).get().n);
    }
  } finally {
    db.close();
  }
  return out;
}

function buildReplaced(file, { ddl = REPLACED_DDL, upgrade = null } = {}) {
  fs.rmSync(file, { force: true });
  const db = S.tuned(new S.DatabaseSync(file));
  try {
    db.exec(ddl);
    const ins = (table, cols, list) => {
      const stmt = db.prepare(`INSERT INTO ${S.q(table)} (${cols.map(S.q).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`);
      for (const row of list) stmt.run(...row);
    };
    ins('x', ['id', 'a', 'b'], [[1, 'a1', 'b1'], [2, 'a2', 'b2']]);
    ins('y', ['id', 'note'], [[1, 'y1'], [2, 'y2']]);
    ins('z', ['rid', 'x_id', 'note'], [[10, 1, 'z1'], [11, 2, 'z2']]);
    db.prepare("INSERT INTO settings VALUES ('storage_brand', 'memda')").run();
    if (upgrade) db.exec(upgrade);
  } finally {
    db.close();
  }
  return file;
}
exports.tableState = tableState;
exports.ftsMatches = ftsMatches;
exports.deepState = deepState;
exports.integrityOf = integrityOf;
exports.pinBrandMarker = pinBrandMarker;
exports.buildSnapshot = buildSnapshot;
exports.manifest = manifest;
exports.sqlDiff = sqlDiff;
exports.brainRun = brainRun;
exports.buildAdditive = buildAdditive;
exports.additiveClasses = additiveClasses;
exports.masterState = masterState;
exports.rowCounts = rowCounts;
exports.buildReplaced = buildReplaced;
