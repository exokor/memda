'use strict';
const S = require('../state');
const ptableState = require('../parts/01-table-state');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ADDITIVE_DDL = `
  CREATE TABLE items (id INTEGER PRIMARY KEY, memda_url TEXT, tag TEXT, body TEXT);
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
`;
const REPLACED_UPGRADE = `
  ALTER TABLE x ADD COLUMN c INTEGER;
  ALTER TABLE x ADD COLUMN d TEXT;
  ALTER TABLE x ADD COLUMN e TEXT DEFAULT 'w';
  UPDATE x SET a = 'a1-changed' WHERE id = 1;
  INSERT INTO x (id, a, b, c, d, e) VALUES (3, 'a3', 'b3', 30, 'd3', 'e3');
  UPDATE y SET note = 'y1-changed' WHERE id = 1;
  INSERT INTO y (id, note) VALUES (3, 'y3');
`;



S.test('an upgrade that only ADDS an index travels as a delta, and T equals a fresh full render', (t) => {
  const dir = S.tmpDir(t, 'sync-additive-a-');
  const classes = ptableState.additiveClasses();
  const S0 = ptableState.buildAdditive(path.join(dir, 's0.db'), { extra: 'CREATE INDEX items_body ON items(body);' });
  const S1 = ptableState.buildAdditive(path.join(dir, 's1.db'), {
    extra: 'CREATE INDEX items_body ON items(body);',
    upgrade: "CREATE INDEX items_tag ON items(tag); UPDATE items SET tag = 'memda-updated' WHERE id = 2; INSERT INTO items (id, memda_url, tag, body) VALUES (4, '/opt/d.png', 'memda-new', 'four');",
  });

  // The page delta: a differing signature whose only difference is the ADDED index must NOT fall back,
  // and its candidates must still cover the rows that moved.
  const work = path.join(dir, 'page');
  S.buildArtifacts(S0, { workDir: work });
  const delta = S.changedRows({ oldSnap: S0, oldArtifacts: S.readArtifacts(S0), newFile: S1, refuseWal: true, workDir: work });
  assert.equal(delta.mode, 'page', `an additive change must stay a page delta, got ${delta.mode}/${delta.reason}`);
  assert.deepEqual(delta.schema, { additive: true, tablesAdded: 0, tablesReplaced: [], indexesAdded: 1, indexesDropped: 0, triggersAdded: 0, triggersDropped: 0, viewsAdded: 0, viewsDropped: 0 });
  const cand = delta.tables.get('items');
  assert.ok(cand && cand.kind === 'rowid', 'items must have a rowid candidate list');
  assert.ok(cand.candNew.includes(2n), 'the updated row is a candidate');
  assert.ok(cand.candNew.includes(4n), 'the inserted row is a candidate');

  const T = path.join(dir, 'tn.db');
  S.migrateDb({ srcPath: S0, dstPath: T, dbFile: 'app.db', classes, maps: S.expMaps() });
  const staging = path.join(dir, 'stage');
  fs.mkdirSync(staging, { recursive: true });
  const r = S.syncDb({ oldSnap: S0, newSnap: S1, targetDb: T, dbFile: 'app.db', classes, maps: S.expMaps(), stagingDir: staging, candidates: delta.tables });
  assert.equal(r.mode, 'incremental', `an additive change must stay incremental, got ${r.mode}/${r.reason}`);
  assert.deepEqual(r.schema, { additive: true, applied: { tablesAdded: 0, tablesReplaced: 0, indexesAdded: 1, indexesDropped: 0, triggersAdded: 0, triggersDropped: 0, viewsAdded: 0, viewsDropped: 0 }, tablesReplaced: [] });
  assert.ok(S.hasObject(T, 'index', 'items_tag'), 'T must carry the added index under its own spelling');
  assert.deepEqual(ptableState.integrityOf(T), ['ok'], 'the keyed verify is green');

  const full = path.join(dir, 'full.db');
  S.migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes, maps: S.expMaps() });
  ptableState.pinBrandMarker(T);
  ptableState.pinBrandMarker(full);
  assert.deepEqual(ptableState.masterState(T), ptableState.masterState(full), 'T sqlite_master equals a fresh full render of S1');
  assert.deepEqual(ptableState.rowCounts(T), ptableState.rowCounts(full), 'T row counts equal a fresh full render of S1');
  assert.deepEqual(ptableState.tableState(T), ptableState.tableState(full));
  t.diagnostic(`mode=${r.mode} pagesChanged=${delta.pagesChanged} schema=${JSON.stringify(r.schema)}`);
});

S.test('a dropped index, an added trigger and an added table with rows all travel as a delta', (t) => {
  const dir = S.tmpDir(t, 'sync-additive-b-');
  const classes = ptableState.additiveClasses({ notes: { id: 'plain', body: 'tag' } });
  const S0 = ptableState.buildAdditive(path.join(dir, 's0.db'), { extra: 'CREATE INDEX items_body ON items(body);' });
  const S1 = ptableState.buildAdditive(path.join(dir, 's1.db'), {
    upgrade: `
      CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);
      INSERT INTO notes (id, body) VALUES (1, 'memda-note one'), (2, 'plain note two');
      CREATE TRIGGER settings_au AFTER UPDATE ON settings BEGIN SELECT new.key; END;
    `,
  });

  const work = path.join(dir, 'page');
  S.buildArtifacts(S0, { workDir: work });
  const delta = S.changedRows({ oldSnap: S0, oldArtifacts: S.readArtifacts(S0), newFile: S1, refuseWal: true, workDir: work });
  assert.equal(delta.mode, 'page', `an additive change must stay a page delta, got ${delta.mode}/${delta.reason}`);
  assert.deepEqual(delta.schema, { additive: true, tablesAdded: 1, tablesReplaced: [], indexesAdded: 0, indexesDropped: 1, triggersAdded: 1, triggersDropped: 0, viewsAdded: 0, viewsDropped: 0 });
  assert.deepEqual(delta.tables.get('notes'), { kind: 'whole' }, 'an added table travels WHOLE (every row is new)');

  const T = path.join(dir, 'tn.db');
  S.migrateDb({ srcPath: S0, dstPath: T, dbFile: 'app.db', classes, maps: S.expMaps() });
  const staging = path.join(dir, 'stage');
  fs.mkdirSync(staging, { recursive: true });
  const r = S.syncDb({ oldSnap: S0, newSnap: S1, targetDb: T, dbFile: 'app.db', classes, maps: S.expMaps(), stagingDir: staging, candidates: delta.tables });
  assert.equal(r.mode, 'incremental', `an additive change must stay incremental, got ${r.mode}/${r.reason}`);
  assert.deepEqual(r.schema, { additive: true, applied: { tablesAdded: 1, tablesReplaced: 0, indexesAdded: 0, indexesDropped: 1, triggersAdded: 1, triggersDropped: 0, viewsAdded: 0, viewsDropped: 0 }, tablesReplaced: [] });

  assert.ok(S.hasObject(T, 'table', 'notes'), 'T must carry the added table');
  assert.ok(S.hasObject(T, 'trigger', 'settings_au'), 'T must carry the added trigger');
  assert.equal(S.hasObject(T, 'index', 'items_body'), false, 'T must have dropped the removed index');
  const db = S.openRo(T);
  try {
    // `notes.body` is classed `tag`, so the brand token maps on the way to T (`memda-note one` ->
    // `memda-note one`) exactly as it does for any other row: the added table's rows arrive MAPPED.
    assert.deepEqual(S.rows(db, 'SELECT id, body FROM notes ORDER BY id').map((x) => [x.id, x.body]), [[1, 'memda-note one'], [2, 'plain note two']], "the added table's rows all arrive");
  } finally {
    db.close();
  }
  // The deferred INTEGRITY proof covers every table this pass created or indexed.
  assert.ok(r.checks.integrityDeferred.includes('notes'), 'the added table is in integrityDeferred');
  assert.ok(r.checks.integrityDeferred.includes('settings'), "the added trigger's table is in integrityDeferred");
  assert.deepEqual(ptableState.integrityOf(T), ['ok']);

  const full = path.join(dir, 'full.db');
  S.migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes, maps: S.expMaps() });
  ptableState.pinBrandMarker(T);
  ptableState.pinBrandMarker(full);
  assert.deepEqual(ptableState.masterState(T), ptableState.masterState(full), 'T sqlite_master equals a fresh full render of S1');
  assert.deepEqual(ptableState.rowCounts(T), ptableState.rowCounts(full), 'T row counts equal a fresh full render of S1');
  t.diagnostic(`mode=${r.mode} deferred=${JSON.stringify(r.checks.integrityDeferred)}`);
});

S.test('a changed table DDL, a dropped table and moved rootpages still fall back with a named reason', (t) => {
  const dir = S.tmpDir(t, 'sync-additive-c-');
  const classes = ptableState.additiveClasses();

  // (1) ALTER TABLE ADD COLUMN on a WITHOUT ROWID table: its DDL changed, and a whole-table rebuild
  // cannot carry it (no physical rowid to refill by), so the reason stays the generic schema_changed.
  // (ADD COLUMN on an ORDINARY rowid table is now a REPLACED table -- so the unchanged
  // fallback case names a table this path really cannot rebuild whole.)
  {
    const mk = (name, ddl) => {
      const f = path.join(dir, name);
      fs.rmSync(f, { force: true });
      const db = S.tuned(new S.DatabaseSync(f));
      try { db.exec(ddl); } finally { db.close(); }
      return f;
    };
    const wrClasses = { schema: 1, dbs: { 'app.db': { tables: { wr: { k: 'plain', v: 'plain', extra: 'plain' }, settings: { key: 'plain', value: 'plain' } } } } };
    const S0 = mk('c1-s0.db', "CREATE TABLE wr (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID; CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT); INSERT INTO wr VALUES ('a', 'v1');");
    const S1 = mk('c1-s1.db', "CREATE TABLE wr (k TEXT PRIMARY KEY, v TEXT, extra TEXT) WITHOUT ROWID; CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT); INSERT INTO wr VALUES ('a', 'v1', 'e1');");
    assert.equal(S.schemaDiff(S0, S1, true).reason, 'schema_changed', 'a WITHOUT ROWID table DDL change is schema_changed');
    const T = path.join(dir, 'c1-tn.db');
    S.migrateDb({ srcPath: S0, dstPath: T, dbFile: 'app.db', classes: wrClasses, maps: S.expMaps() });
    const staging = path.join(dir, 'c1-stage');
    fs.mkdirSync(staging, { recursive: true });
    const r = S.syncDb({ oldSnap: S0, newSnap: S1, targetDb: T, dbFile: 'app.db', classes: wrClasses, maps: S.expMaps(), stagingDir: staging });
    assert.equal(r.mode, 'full');
    assert.equal(r.reason, 'schema_changed');
  }

  // (2) a dropped table.
  {
    const S0 = ptableState.buildAdditive(path.join(dir, 'c2-s0.db'), {});
    const S1 = ptableState.buildAdditive(path.join(dir, 'c2-s1.db'), {});
    { const db = S.tuned(new S.DatabaseSync(S1)); db.exec('DROP TABLE items'); db.close(); }
    assert.equal(S.schemaDiff(S0, S1, true).reason, 'table_dropped', 'a dropped table is table_dropped');
    const T = path.join(dir, 'c2-tn.db');
    S.migrateDb({ srcPath: S0, dstPath: T, dbFile: 'app.db', classes, maps: S.expMaps() });
    const staging = path.join(dir, 'c2-stage');
    fs.mkdirSync(staging, { recursive: true });
    const r = S.syncDb({ oldSnap: S0, newSnap: S1, targetDb: T, dbFile: 'app.db', classes, maps: S.expMaps(), stagingDir: staging });
    assert.equal(r.mode, 'full');
    assert.equal(r.reason, 'table_dropped');
  }

  // (3) moved rootpages: S1 is built with a throwaway table created FIRST and dropped after, so `items`
  // and `settings` get different rootpages than S0's. The page delta compares page OWNERSHIP by
  // rootpage, so an additive index on top of moved rootpages is NOT comparable.
  {
    const S0 = ptableState.buildAdditive(path.join(dir, 'c3-s0.db'), {});
    const S1 = path.join(dir, 'c3-s1.db');
    fs.rmSync(S1, { force: true });
    const db = S.tuned(new S.DatabaseSync(S1));
    try {
      db.exec('CREATE TABLE pad (x INTEGER)');
      db.exec(ADDITIVE_DDL);
      db.exec('DROP TABLE pad');
      const ins = db.prepare('INSERT INTO items (id, memda_url, tag, body) VALUES (?, ?, ?, ?)');
      for (const row of S.ADDITIVE_ROWS) ins.run(...row);
      db.prepare("INSERT INTO settings VALUES ('storage_brand', 'memda')").run();
      db.exec('CREATE INDEX items_tag ON items(tag);'); // so the signature really differs
    } finally {
      db.close();
    }
    assert.equal(S.schemaDiff(S0, S1, true).reason, 'rootpage_moved', 'moved rootpages are rootpage_moved');
    const T = path.join(dir, 'c3-tn.db');
    S.migrateDb({ srcPath: S0, dstPath: T, dbFile: 'app.db', classes, maps: S.expMaps() });
    const staging = path.join(dir, 'c3-stage');
    fs.mkdirSync(staging, { recursive: true });
    const r = S.syncDb({ oldSnap: S0, newSnap: S1, targetDb: T, dbFile: 'app.db', classes, maps: S.expMaps(), stagingDir: staging });
    assert.equal(r.mode, 'full');
    assert.equal(r.reason, 'rootpage_moved');
  }
});

S.test('a brand-tokened added index name lands in T with the current spelling', (t) => {
  const dir = S.tmpDir(t, 'sync-additive-d-');
  // The TABLE is brand-tokened too (`memda_items` -> `memda_items`), so the added index has to land as
  // `memda_items_tag` on `memda_items`. The apply copies the DDL out of D (already engine-transformed),
  // so it cannot drift from what a full render writes.
  const classes = { schema: 1, dbs: { 'app.db': { tables: { memda_items: { id: 'plain', tag: 'tag', body: 'plain' } } } } };
  const build = (file, upgrade = null) => {
    fs.rmSync(file, { force: true });
    const db = S.tuned(new S.DatabaseSync(file));
    try {
      db.exec(`CREATE TABLE ${S.L}_items (id INTEGER PRIMARY KEY, tag TEXT, body TEXT)`);
      const ins = db.prepare(`INSERT INTO ${S.L}_items (id, tag, body) VALUES (?, ?, ?)`);
      for (let i = 1; i <= 3; i += 1) ins.run(i, i % 2 ? `${S.L}-tag` : 'plain', `b${i}`);
      if (upgrade) db.exec(upgrade);
    } finally {
      db.close();
    }
    return file;
  };
  const S0 = build(path.join(dir, 's0.db'));
  const S1 = build(path.join(dir, 's1.db'), `CREATE INDEX ${S.L}_items_tag ON ${S.L}_items(tag); UPDATE ${S.L}_items SET tag = '${S.L}-changed' WHERE id = 2;`);

  const T = path.join(dir, 'tn.db');
  S.migrateDb({ srcPath: S0, dstPath: T, dbFile: 'app.db', classes, maps: S.expMaps() });
  assert.ok(S.hasObject(T, 'index', 'memda_items_tag') === false, 'S0 has no such index yet');
  const staging = path.join(dir, 'stage');
  fs.mkdirSync(staging, { recursive: true });
  const r = S.syncDb({ oldSnap: S0, newSnap: S1, targetDb: T, dbFile: 'app.db', classes, maps: S.expMaps(), stagingDir: staging });
  assert.equal(r.mode, 'incremental', `${r.mode}/${r.reason}`);
  assert.deepEqual(r.schema.applied.indexesAdded, 1);
  assert.ok(S.hasObject(T, 'index', 'memda_items_tag'), 'the added index lands under the CURRENT spelling');
  assert.equal(S.hasObject(T, 'index', `${S.L}_items_tag`), false, 'and never under the LEGACY spelling');

  const full = path.join(dir, 'full.db');
  S.migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes, maps: S.expMaps() });
  ptableState.pinBrandMarker(T);
  ptableState.pinBrandMarker(full);
  assert.deepEqual(ptableState.masterState(T), ptableState.masterState(full), 'T sqlite_master equals a fresh full render of S1');
  assert.deepEqual(ptableState.rowCounts(T), ptableState.rowCounts(full));
});

// The unlisted shapes of the verdict itself: what makes a difference non-additive, and what does not.
S.test('schemaDiff: added virtual / WITHOUT ROWID tables are refused; a changed trigger is schema_changed', (t) => {
  const dir = S.tmpDir(t, 'sync-schema-diff-');
  const BASE = 'CREATE TABLE items (id INTEGER PRIMARY KEY, tag TEXT, body TEXT);';
  const mk = (name, ddl) => {
    const f = path.join(dir, name);
    fs.rmSync(f, { force: true });
    const db = S.tuned(new S.DatabaseSync(f));
    try { db.exec(ddl); } finally { db.close(); }
    return f;
  };
  // identical files: same and additive, with no reason and nothing in the inventory.
  {
    const v = S.schemaDiff(mk('i0.db', BASE), mk('i1.db', BASE), true);
    assert.equal(v.same, true);
    assert.equal(v.additive, true);
    assert.equal(v.reason, null);
    assert.deepEqual([v.tablesAdded, v.indexesAdded, v.indexesDropped, v.triggersAdded, v.triggersDropped, v.viewsAdded, v.viewsDropped], [[], [], [], [], [], [], []]);
  }
  // an added VIRTUAL table is not carryable (its rows belong to its module).
  {
    const v = S.schemaDiff(mk('v0.db', BASE), mk('v1.db', BASE + 'CREATE VIRTUAL TABLE fts USING fts5(body);'), true);
    assert.equal(v.additive, false);
    assert.equal(v.reason, 'table_added_unsupported');
  }
  // an added WITHOUT ROWID table is not carryable either.
  {
    const v = S.schemaDiff(mk('w0.db', BASE), mk('w1.db', BASE + 'CREATE TABLE wr (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID;'), true);
    assert.equal(v.additive, false);
    assert.equal(v.reason, 'table_added_unsupported');
  }
  // a changed trigger body (same object, different sql) is the generic schema_changed.
  {
    const v = S.schemaDiff(
      mk('t0.db', BASE + 'CREATE TRIGGER tr AFTER UPDATE ON items BEGIN SELECT new.id; END;'),
      mk('t1.db', BASE + 'CREATE TRIGGER tr AFTER UPDATE ON items BEGIN SELECT new.tag; END;'),
      true,
    );
    assert.equal(v.additive, false);
    assert.equal(v.reason, 'schema_changed');
  }
  // an added table WITH a UNIQUE column brings its own sqlite_autoindex along: still additive.
  {
    const v = S.schemaDiff(mk('u0.db', BASE), mk('u1.db', BASE + "CREATE TABLE u (k TEXT UNIQUE, v TEXT); INSERT INTO u VALUES ('a', 'b');"), true);
    assert.equal(v.additive, true, `an added table with an autoindex must be additive, got ${v.reason}`);
    assert.deepEqual(v.tablesAdded.map((x) => x.name), ['u']);
  }
  // an added VIEW is additive (it only names T's tables).
  {
    const v = S.schemaDiff(mk('x0.db', BASE), mk('x1.db', BASE + 'CREATE VIEW v AS SELECT id FROM items;'), true);
    assert.equal(v.additive, true);
    assert.deepEqual(v.viewsAdded.map((x) => x.name), ['v']);
  }
});

// The failure path of the object planner: a missing DDL in D is a BUG, never a silent skip, and a pass
// with no additive verdict carries no schema work at all.
S.test('planSchemaObjects takes the added DDL from D and refuses a missing one', (t) => {
  const dir = S.tmpDir(t, 'sync-plan-schema-');
  const dPath = path.join(dir, 'delta.db');
  const d = S.openScratch(dPath);
  d.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, tag TEXT)');
  d.exec('CREATE INDEX items_tag ON items(tag)');
  const conn = new S.DatabaseSync(path.join(dir, 'target.db'));
  try {
    conn.exec(`ATTACH DATABASE '${dPath.replace(/'/g, "''")}' AS d`);
    const none = S.planSchemaObjects(conn, null, S.expMaps());
    assert.deepEqual([none.drops, none.tables, none.indexes, none.triggers, none.views], [[], [], [], [], []], 'a pass with no additive verdict replays nothing');

    const schema = {
      additive: true,
      tablesAdded: [], triggersAdded: [], triggersDropped: [], viewsAdded: [], viewsDropped: [],
      indexesAdded: [{ name: 'items_tag', tbl_name: 'items', sql: 'ignored-in-favour-of-D' }],
      indexesDropped: ['items_old'],
    };
    const plan = S.planSchemaObjects(conn, schema, S.expMaps());
    assert.deepEqual(plan.drops, [{ type: 'index', name: 'items_old' }]);
    assert.deepEqual(plan.indexes, [{ type: 'index', name: 'items_tag', sql: 'CREATE INDEX items_tag ON items(tag)' }], 'the DDL comes from D, not from the verdict');
    assert.deepEqual([...plan.touched], ['items'], "the added index's table joins the touched set");

    const missing = { ...schema, indexesAdded: [{ name: 'nope', tbl_name: 'items', sql: null }] };
    assert.throws(() => S.planSchemaObjects(conn, missing, S.expMaps()), /additive schema: index nope has no DDL in the delta/);
  } finally {
    conn.close();
    d.close();
  }
});

S.test('replaying an additive delta onto an already-updated T is idempotent', (t) => {
  const dir = S.tmpDir(t, 'sync-additive-replay-');
  const classes = ptableState.additiveClasses();
  const S0 = ptableState.buildAdditive(path.join(dir, 's0.db'), {});
  const S1 = ptableState.buildAdditive(path.join(dir, 's1.db'), { upgrade: "CREATE INDEX items_tag ON items(tag); UPDATE items SET tag='memda-x' WHERE id=1;" });
  const T = path.join(dir, 'tn.db');
  S.migrateDb({ srcPath: S0, dstPath: T, dbFile: 'app.db', classes, maps: S.expMaps() });
  const stage = (n) => { const p = path.join(dir, `stage${n}`); fs.mkdirSync(p, { recursive: true }); return p; };
  const first = S.syncDb({ oldSnap: S0, newSnap: S1, targetDb: T, dbFile: 'app.db', classes, maps: S.expMaps(), stagingDir: stage(1) });
  assert.equal(first.mode, 'incremental', `${first.mode}/${first.reason}`);
  assert.ok(S.hasObject(T, 'index', 'items_tag'));
  const after = ptableState.deepState(T);
  const again = S.syncDb({ oldSnap: S0, newSnap: S1, targetDb: T, dbFile: 'app.db', classes, maps: S.expMaps(), stagingDir: stage(2) });
  assert.equal(again.mode, 'incremental', `replay returned ${again.mode}/${again.reason}`);
  assert.deepEqual(ptableState.deepState(T), after, 'the replayed apply is a no-op (DROP .. IF EXISTS and the presence check)');
  assert.deepEqual(ptableState.integrityOf(T), ['ok']);
});

// =================================================================================================
// A schema change confined to ONE table travels as a WHOLE-TABLE REBUILD, not a full render.
//
// Three `ALTER TABLE x ADD COLUMN` statements (the synthetic table below). The
// shared table's `sql` differs, which the additive-schema gate treated as `schema_changed` and answered with a
// FULL render of the whole database. A REPLACED verdict was added: the table (and only it) is DROPped
// and re-CREATEd from the new DDL inside the delta apply, then refilled from the new snapshot. These
// tests use a source table `x` (a plain index and a plain trigger on it), a sibling `y`, and a
// FOREIGN-KEY child `z` of `x` (ON DELETE CASCADE).
// =================================================================================================


// Three ALTERs -- one INTEGER, two TEXT, one of them with a DEFAULT -- plus row churn in x and y: the
// exact shape this module handles. None of them touches an index or a trigger, so x is REPLACEABLE.


// x's own columns are declared in both spellings (S_n lacks c/d/e; a manifest may name a column a
// snapshot does not carry yet, exactly as the earlier case names a table it lacks) -- otherwise the engine reports
// them unclassified and the pass refuses.
S.replacedClasses = () => ({
  schema: 1,
  dbs: {
    'app.db': {
      tables: {
        x: { id: 'plain', a: 'plain', b: 'plain', c: 'plain', d: 'plain', e: 'plain' },
        y: { id: 'plain', note: 'plain' },
        z: { rid: 'plain', x_id: 'plain', note: 'plain' },
        settings: { key: 'plain', value: 'plain' },
      },
    },
  },
});

S.test('an ALTER on ONE table travels as a whole-table rebuild, and T equals a fresh full render', (t) => {
  const dir = S.tmpDir(t, 'sync-replaced-a-');
  const classes = S.replacedClasses();
  const S0 = ptableState.buildReplaced(path.join(dir, 's0.db'));
  const S1 = ptableState.buildReplaced(path.join(dir, 's1.db'), { upgrade: REPLACED_UPGRADE });

  // The verdict: additive, not `same`, and the inventory names exactly x.
  const v = S.schemaDiff(S0, S1, true);
  assert.equal(v.additive, true, `a confined ALTER must be additive, got ${v.reason}`);
  assert.equal(v.same, false);
  assert.deepEqual(v.tablesReplaced.map((r) => r.name), ['x'], 'only x is replaced');
  assert.equal(v.reason, null);

  // The page delta: the replaced table travels WHOLE (like an added one), and the receipt names it.
  const work = path.join(dir, 'page');
  S.buildArtifacts(S0, { workDir: work });
  const delta = S.changedRows({ oldSnap: S0, oldArtifacts: S.readArtifacts(S0), newFile: S1, refuseWal: true, workDir: work });
  assert.equal(delta.mode, 'page', `a replaced table must stay a page delta, got ${delta.mode}/${delta.reason}`);
  assert.deepEqual(delta.schema.tablesReplaced, ['x']);
  assert.deepEqual(delta.tables.get('x'), { kind: 'whole' }, 'a replaced table travels WHOLE');

  // The apply, over the page-delta candidate map.
  const T = path.join(dir, 'tn.db');
  S.migrateDb({ srcPath: S0, dstPath: T, dbFile: 'app.db', classes, maps: S.expMaps() });
  const staging = path.join(dir, 'stage');
  fs.mkdirSync(staging, { recursive: true });
  const r = S.syncDb({ oldSnap: S0, newSnap: S1, targetDb: T, dbFile: 'app.db', classes, maps: S.expMaps(), stagingDir: staging, candidates: delta.tables });
  assert.equal(r.mode, 'incremental', `a replaced table must stay incremental, got ${r.mode}/${r.reason}`);
  // The receipt names the replaced table (names only, never a cell value).
  assert.deepEqual(r.schema.tablesReplaced, ['x']);
  assert.equal(r.schema.applied.tablesReplaced, 1);
  assert.equal(r.tables.x.replaced, true, 'x is applied as a whole-table replace');
  // Y moved by DELTA ROW COUNTS only: one update, one insert (the `work` receipt is a function of the
  // delta, never of T's size).
  assert.deepEqual(r.tables.y, { key: { kind: 'rowid', columns: ['rowid'] }, inserted: 1, updated: 1, deleted: 0, replaced: false });
  assert.equal(r.tables.z, undefined, 'an unchanged table is not diffed at all');

  const full = path.join(dir, 'full.db');
  S.migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes, maps: S.expMaps() });
  ptableState.pinBrandMarker(T);
  ptableState.pinBrandMarker(full);
  assert.deepEqual(ptableState.masterState(T), ptableState.masterState(full), 'T sqlite_master (type,name,tbl_name,sql) equals a fresh full render');
  assert.deepEqual(ptableState.rowCounts(T), ptableState.rowCounts(full), 'T row counts equal a fresh full render');
  assert.deepEqual(ptableState.tableState(T), ptableState.tableState(full), 'every table row set equals a fresh full render');
  assert.deepEqual(ptableState.integrityOf(T), ['ok']);
  t.diagnostic(`mode=${r.mode} replaced=${JSON.stringify(r.schema.tablesReplaced)} applied=${JSON.stringify(r.schema.applied)}`);
});

S.test('an FTS content table, an FTS-writing trigger, a changed index and WITHOUT ROWID stay schema_changed', (t) => {
  const dir = S.tmpDir(t, 'sync-replaced-b-');
  const mk = (name, ddl) => {
    const f = path.join(dir, name);
    fs.rmSync(f, { force: true });
    const db = S.tuned(new S.DatabaseSync(f));
    try { db.exec(ddl); } finally { db.close(); }
    return f;
  };

  // (1) x is the content table of an FTS5 virtual table: refused (same test as an added table).
  {
    const ddl = "CREATE TABLE mem (id INTEGER PRIMARY KEY, body TEXT); CREATE VIRTUAL TABLE mem_fts USING fts5(body, content='mem', content_rowid='id');";
    const S0 = mk('b1-s0.db', ddl + "INSERT INTO mem VALUES (1, 'hello');");
    const S1 = mk('b1-s1.db', ddl + "INSERT INTO mem VALUES (1, 'hello'); ALTER TABLE mem ADD COLUMN extra TEXT;");
    assert.equal(S.schemaDiff(S0, S1, true).reason, 'schema_changed', 'an FTS content table is not replaceable');
  }

  // (2) an index on x changed its `sql` (same name, different definition): not replaceable.
  {
    const base = 'CREATE TABLE x (id INTEGER PRIMARY KEY, a TEXT, b TEXT);';
    const S0 = mk('b2-s0.db', `${base} CREATE INDEX x_a ON x(a);`);
    const S1 = mk('b2-s1.db', `${base} ALTER TABLE x ADD COLUMN c TEXT; CREATE INDEX x_a ON x(b);`);
    assert.equal(S.schemaDiff(S0, S1, true).reason, 'schema_changed', "a changed index on x keeps schema_changed");
  }

  // (3) x becomes WITHOUT ROWID: not replaceable.
  {
    const S0 = mk('b3-s0.db', 'CREATE TABLE x (id INTEGER PRIMARY KEY, a TEXT);');
    const S1 = mk('b3-s1.db', 'CREATE TABLE x (id INTEGER PRIMARY KEY, a TEXT, c TEXT) WITHOUT ROWID;');
    assert.equal(S.schemaDiff(S0, S1, true).reason, 'schema_changed', 'a WITHOUT ROWID replacement keeps schema_changed');
  }

  // (4) x carries an FTS-WRITING trigger (byte-identical, so `schemaDiff` alone calls the change
  // additive), but the apply cannot rebuild x and re-create such a trigger faithfully: `syncDb`'s probe
  // refuses with `schema_changed`.
  {
    const ddl = `
      CREATE TABLE mem (id INTEGER PRIMARY KEY, body TEXT);
      CREATE VIRTUAL TABLE mem_fts USING fts5(body, content='mem', content_rowid='id');
      CREATE TABLE x (id INTEGER PRIMARY KEY, a TEXT);
      CREATE TRIGGER x_fts AFTER UPDATE ON x BEGIN INSERT INTO mem_fts(rowid, body) VALUES (new.id, 'x'); END;
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    `;
    const S0 = mk('b4-s0.db', ddl);
    const S1 = mk('b4-s1.db', `${ddl} ALTER TABLE x ADD COLUMN c TEXT;`);
    assert.equal(S.schemaDiff(S0, S1, true).additive, true, 'the trigger is byte-identical, so the DDL verdict is additive');
    const classes = { schema: 1, dbs: { 'app.db': { tables: { x: { id: 'plain', a: 'plain', c: 'plain' }, mem: { id: 'plain', body: 'plain' }, settings: { key: 'plain', value: 'plain' } } } } };
    // The FTS5 virtual table and its shadow tables are `derived` (read from the snapshot, as the additive case's
    // manifest helper does), so the engine does not report them unclassified.
    { const probe = S.openRo(S0); for (const row of probe.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'").all()) { if (/^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(row.sql || '') || /_fts_/.test(row.name)) classes.dbs['app.db'].tables[row.name] = 'derived'; } probe.close(); }
    const T = path.join(dir, 'b4-tn.db');
    S.migrateDb({ srcPath: S0, dstPath: T, dbFile: 'app.db', classes, maps: S.expMaps() });
    const staging = path.join(dir, 'b4-stage');
    fs.mkdirSync(staging, { recursive: true });
    const r = S.syncDb({ oldSnap: S0, newSnap: S1, targetDb: T, dbFile: 'app.db', classes, maps: S.expMaps(), stagingDir: staging });
    assert.equal(r.mode, 'full', `an FTS-writing trigger on a replaced table must fall back, got ${r.mode}`);
    assert.equal(r.reason, 'schema_changed');
  }
});

S.test('replaying a replaced-table delta onto an already-updated T is idempotent', (t) => {
  const dir = S.tmpDir(t, 'sync-replaced-replay-');
  const classes = S.replacedClasses();
  const S0 = ptableState.buildReplaced(path.join(dir, 's0.db'));
  const S1 = ptableState.buildReplaced(path.join(dir, 's1.db'), { upgrade: REPLACED_UPGRADE });
  const T = path.join(dir, 'tn.db');
  S.migrateDb({ srcPath: S0, dstPath: T, dbFile: 'app.db', classes, maps: S.expMaps() });
  const stage = (n) => { const p = path.join(dir, `stage${n}`); fs.mkdirSync(p, { recursive: true }); return p; };
  const first = S.syncDb({ oldSnap: S0, newSnap: S1, targetDb: T, dbFile: 'app.db', classes, maps: S.expMaps(), stagingDir: stage(1) });
  assert.equal(first.mode, 'incremental', `${first.mode}/${first.reason}`);
  const after = ptableState.deepState(T);
  const again = S.syncDb({ oldSnap: S0, newSnap: S1, targetDb: T, dbFile: 'app.db', classes, maps: S.expMaps(), stagingDir: stage(2) });
  assert.equal(again.mode, 'incremental', `replay returned ${again.mode}/${again.reason}`);
  assert.deepEqual(ptableState.deepState(T), after, 'the replayed whole-table rebuild is a no-op');
  assert.deepEqual(ptableState.integrityOf(T), ['ok']);
});

S.test('a replaced parent keeps every FK child (no cascade fires) and the FK proof passes', (t) => {
  const dir = S.tmpDir(t, 'sync-replaced-fk-');
  const classes = S.replacedClasses();
  const S0 = ptableState.buildReplaced(path.join(dir, 's0.db'));
  const S1 = ptableState.buildReplaced(path.join(dir, 's1.db'), { upgrade: REPLACED_UPGRADE });
  const T = path.join(dir, 'tn.db');
  S.migrateDb({ srcPath: S0, dstPath: T, dbFile: 'app.db', classes, maps: S.expMaps() });
  const staging = path.join(dir, 'stage');
  fs.mkdirSync(staging, { recursive: true });
  const r = S.syncDb({ oldSnap: S0, newSnap: S1, targetDb: T, dbFile: 'app.db', classes, maps: S.expMaps(), stagingDir: staging });
  assert.equal(r.mode, 'incremental', `${r.mode}/${r.reason}`);

  // The DROP TABLE x ran with `PRAGMA foreign_keys = OFF`, so Z's rows are untouched: every child row
  // survives (a cascade would have deleted z 10 and z 11).
  const db = S.openRo(T);
  try {
    assert.deepEqual(S.rows(db, 'SELECT rid, x_id, note FROM z ORDER BY rid').map((x) => [x.rid, x.x_id, x.note]), [[10, 1, 'z1'], [11, 2, 'z2']], 'Z keeps every row');
  } finally {
    db.close();
  }
  // The row-scoped FK proof ran and was green (it throws on a dangling child or an orphaned one).
  assert.ok(r.checks, 'the apply ran its FK proof');
  assert.deepEqual(ptableState.integrityOf(T), ['ok']);
  const full = path.join(dir, 'full.db');
  S.migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes, maps: S.expMaps() });
  ptableState.pinBrandMarker(T);
  ptableState.pinBrandMarker(full);
  assert.deepEqual(ptableState.tableState(T), ptableState.tableState(full), 'X, Z and Y all equal a fresh full render');
});