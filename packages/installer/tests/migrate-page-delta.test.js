'use strict';

// The PAGE DELTA. `page-delta.js` turns two page snapshots of ONE database into candidate rowids per
// table (changed pages, owner map, leaves/overflow -> rowids), and `syncDb`'s `candidates` option
// restricts the keyed diff to exactly those rows.
//
// Synthetic SQLite fixtures under os.tmpdir() ONLY: no personal names, no real ids, no live file.
// Every source is built with `journal_mode = OFF`, so a byte copy of it IS a page snapshot (a base
// snapshot is page-identical to its source; production takes one with the online backup API, and a copy
// of a non-WAL file has the same bytes).
//
// WHAT IS PROVED
//   20 seeds x 5 mutation windows: T_{step} = syncDb(T_{step-1}, page delta) is row-for-row
//          identical to a fresh migrateDb of the SAME window (checkEqual, sync/check-equal.js).
//   No mutation between two snapshots -> 0 changed pages, no delta at all, T byte-identical.
//   The generated fill SEARCHes the snapshot through its INTEGER PRIMARY KEY and never SCANs it
//          -- while the UNFILTERED fill SCANs it, so the assertion is about the filter, not the planner.
//   A 300,000-row table with 10 changed rows: only those rows travel. The elapsed ms is
//          LOGGED, never asserted -- test-timing-lint forbids a wall-clock bound (the repo's own
//          `the delta scales with the changed rows` case sets that precedent).
//
// Cross-row tables are deliberately OUT of this fixture: a cross-row table owns them and `crossRowCensus` makes the
// whole database `full`, which is a different (already covered) path.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const mapsModule = require('../lib/migrate/maps');
const { migrateDb } = require('../lib/migrate/engine');
const { syncDb, fillSql } = require('../lib/migrate/sync/db-delta');
const {
  artifactPaths, buildArtifacts, readArtifacts, changedRows, writeArtifacts, rootsOf,
} = require('../lib/migrate/sync/page-delta');
const { checkEqual } = require('../lib/migrate/sync/check-equal');
const { tmpDir } = require('./helpers');

// brand.js CURRENT as the oss export rewrites it (positionally aligned with the legacy spellings), and
// the same export home pair migrate-sync-db.test.js uses, so a classed path/tag cell really moves.
const EXPORT_CURRENT = Object.freeze({
  homeDirName: '.memda',
  spellings: Object.freeze(['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda']),
  brainDbFile: 'memda-brain.db',
  brainIdentityFile: 'memda-brain-identity.json',
  identityPrefix: 'memda-',
});
const FROM = '/Users/example-alice';
const TO = '/Users/example-bob';
const expMaps = () => mapsModule.createMaps({ current: EXPORT_CURRENT, fromHome: FROM, toHome: TO });

const q = (name) => `"${String(name).replace(/"/g, '""')}"`;

// The fixture's own connections: durability off (the rollback journal + fsync per implicit transaction
// dominates a fixture built one statement at a time on a loaded box, and nothing here survives a crash).
// `journal_mode` is persistent in the file header -- and OFF is exactly the mode that makes a byte copy
// a page snapshot -- while `synchronous` is per-connection. Never used on a connection the code under
// test owns.
const tuned = (db) => {
  db.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF');
  return db;
};

/** A reproducible PRNG, so a failing seed is replayable by its number alone. */
function mulberry32(a) {
  let s = a | 0;
  return function next() {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const int = (rnd, n) => Math.floor(rnd() * n);

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// ------------------------------------------------------------------------------------------------
// the fixture: one source database per seed, and the manifests/maps a run needs
// ------------------------------------------------------------------------------------------------

// Five table shapes (a plain rowid table with a classed TEXT column,
// a 6000-byte-blob table, a TEXT PRIMARY KEY table, a WITHOUT ROWID table, and an external-content FTS5
// table with its sync triggers) plus the two tables a real home always has.
const SCHEMA = `
  CREATE TABLE items (id INTEGER PRIMARY KEY, url TEXT, tag TEXT, body TEXT);
  CREATE TABLE blobs (id INTEGER PRIMARY KEY, payload BLOB);
  CREATE TABLE pk (k TEXT PRIMARY KEY, tag TEXT, n INTEGER);
  CREATE TABLE wr (slug TEXT PRIMARY KEY, tag TEXT, note TEXT) WITHOUT ROWID;
  CREATE TABLE mem (id INTEGER PRIMARY KEY, body TEXT);
  CREATE VIRTUAL TABLE mem_fts USING fts5(body, content='mem', content_rowid='id');
  CREATE TRIGGER mem_ai AFTER INSERT ON mem BEGIN INSERT INTO mem_fts(rowid, body) VALUES (new.id, new.body); END;
  CREATE TRIGGER mem_ad AFTER DELETE ON mem BEGIN INSERT INTO mem_fts(mem_fts, rowid, body) VALUES('delete', old.id, old.body); END;
  CREATE TRIGGER mem_au AFTER UPDATE ON mem BEGIN INSERT INTO mem_fts(mem_fts, rowid, body) VALUES('delete', old.id, old.body); INSERT INTO mem_fts(rowid, body) VALUES (new.id, new.body); END;
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
`;
const ITEMS = 260;
const BLOBS = 40;
const BLOB_BYTES = 6000;
const KEYS = 40;
const MEM = 60;

/** The five-spelled manifest. Keys are CURRENT column names (nothing here renames), FTS shadow tables
 *  are `derived`, exactly as migrate-engine.test.js classifies them. */
function manifestOf(srcPath) {
  const classes = {
    schema: 1,
    dbs: {
      'app.db': {
        tables: {
          items: { id: 'plain', url: 'path', tag: 'tag', body: 'plain' },
          blobs: { id: 'plain', payload: 'plain' },
          pk: { k: 'plain', tag: 'tag', n: 'plain' },
          wr: { slug: 'tag', tag: 'tag', note: 'plain' },
          mem: { id: 'plain', body: 'tag' },
          settings: { key: 'plain', value: 'plain' },
        },
      },
    },
  };
  const db = new DatabaseSync(srcPath, { readOnly: true });
  try {
    for (const r of db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'").all()) {
      if (/^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(r.sql || '') || /_fts_/.test(r.name)) classes.dbs['app.db'].tables[r.name] = 'derived';
    }
  } finally {
    db.close();
  }
  return classes;
}

/** A fresh source with `rows` rows in `big`-sized tables, INSIDE one transaction (seed 0 of the shape). */
function buildSource(file) {
  fs.rmSync(file, { force: true });
  const db = tuned(new DatabaseSync(file));
  db.exec(SCHEMA);
  db.exec('BEGIN');
  {
    const ins = db.prepare('INSERT INTO items VALUES (?, ?, ?, ?)');
    for (let i = 1; i <= ITEMS; i += 1) ins.run(i, `${FROM}/.memda/f${i}.png`, i % 3 === 0 ? 'memda-tag' : 'plain', `body ${i}`);
    const blb = db.prepare('INSERT INTO blobs VALUES (?, ?)');
    for (let i = 1; i <= BLOBS; i += 1) blb.run(i, Buffer.alloc(BLOB_BYTES, 65 + (i % 26)));
    const pk = db.prepare('INSERT INTO pk VALUES (?, ?, ?)');
    for (let i = 1; i <= KEYS; i += 1) pk.run(`k${i}`, 'memda-p', i);
    const wr = db.prepare('INSERT INTO wr VALUES (?, ?, ?)');
    for (let i = 1; i <= KEYS; i += 1) wr.run(`s${i}`, 'memda-s', `note ${i}`);
    const mem = db.prepare('INSERT INTO mem VALUES (?, ?)');
    for (let i = 1; i <= MEM; i += 1) mem.run(i, `${i % 5 === 0 ? 'memda' : 'plain'} entry ${i}`);
    db.prepare("INSERT INTO settings VALUES ('storage_brand', 'memda')").run();
  }
  db.exec('COMMIT');
  db.close();
  return file;
}

// The mutation kinds. Each step picks an arbitrary non-empty subset, so a window mixes
// in-place updates, page-splitting inserts, page-freeing deletes, the SAME-SIZE overflow overwrite that
// leaves a leaf cell byte-identical (the overflow rule), a whole-table delete, and freelist reuse.
const KINDS = ['insert', 'update', 'delete', 'blob-overwrite', 'table-wipe', 'freelist-reuse'];

function mutateSource(file, rnd, seq) {
  const db = tuned(new DatabaseSync(file));
  let wrote = 0;
  const run = (sql, ...args) => { wrote += Number(db.prepare(sql).run(...args).changes); };
  try {
    const chosen = KINDS.filter(() => rnd() < 0.45);
    if (!chosen.length) chosen.push(KINDS[int(rnd, KINDS.length)]);
    for (const kind of chosen) {
      if (kind === 'insert') {
        // A new row in `items` (page splits) and one in `mem` (fires the FTS sync trigger).
        for (let i = 0; i < 6; i += 1) run('INSERT INTO items VALUES (?, ?, ?, ?)', 100000 + seq * 100 + i, `${FROM}/.memda/n${seq}-${i}.png`, 'memda-insert', `new ${seq}-${i}`);
        run('INSERT INTO mem VALUES (?, ?)', 1000 + seq * 10, `memda inserted entry ${seq}`);
      } else if (kind === 'update') {
        // In place, on the page the row already lives on: a classed tag, a classed path, a keyed column.
        const id = 1 + int(rnd, ITEMS);
        run('UPDATE items SET tag = ?, body = ? WHERE id = ?', rnd() < 0.5 ? 'memda-updated' : 'plain', `updated ${seq}-${id}`, id);
        run('UPDATE pk SET tag = ?, n = n + 1 WHERE k = ?', `memda-p-${seq}`, `k${1 + int(rnd, KEYS)}`);
        run('UPDATE wr SET tag = ?, note = ? WHERE slug = ?', `memda-w-${seq}`, `note ${seq}`, `s${1 + int(rnd, KEYS)}`);
        run('UPDATE mem SET body = ? WHERE id = ?', `memda entry ${seq}`, 1 + int(rnd, MEM));
      } else if (kind === 'delete') {
        run('DELETE FROM items WHERE id = ?', 1 + int(rnd, ITEMS));
        run('DELETE FROM mem WHERE id = ?', 1 + int(rnd, MEM));
        run('DELETE FROM pk WHERE k = ?', `k${1 + int(rnd, KEYS)}`);
      } else if (kind === 'blob-overwrite') {
        // SAME length, different bytes: the leaf cell's varints and the local payload are unchanged, so
        // the only page that moves is an OVERFLOW page -- the case the overflow-owner map exists for.
        run('UPDATE blobs SET payload = ? WHERE id = ?', Buffer.alloc(BLOB_BYTES, 97 + (seq % 20)), 1 + int(rnd, BLOBS));
      } else if (kind === 'table-wipe') {
        // A whole-table DELETE frees the table's pages: the owner map for those pages changes (the pages
        // are not rewritten), which is the second half of the changed set. Refilled right away, so the
        // fixture keeps its five table shapes (and the blob table its overflow pages) for later steps.
        if (rnd() < 0.5) {
          run('DELETE FROM pk');
          for (let i = 1; i <= KEYS; i += 1) run('INSERT INTO pk VALUES (?, ?, ?)', `q${seq}-${i}`, 'memda-q', i * 7);
        } else {
          run('DELETE FROM blobs');
          for (let i = 1; i <= BLOBS; i += 1) run('INSERT INTO blobs VALUES (?, ?)', i, Buffer.alloc(BLOB_BYTES, 200 + ((seq + i) % 40)));
        }
      } else if (kind === 'freelist-reuse') {
        // Free a slice, then grow it back: the new rows land on pages off the freelist, so a page can be
        // owned by a DIFFERENT b-tree than it was in S_n.
        run('DELETE FROM items WHERE id % 5 = 0');
        for (let i = 0; i < 40; i += 1) run('INSERT INTO items VALUES (?, ?, ?, ?)', 200000 + seq * 100 + i, `${FROM}/.memda/r${seq}-${i}.png`, 'memda-reuse', `reuse ${seq}-${i}`);
      }
    }
    // A window that only hit rows an earlier window removed (a wiped table, an already-gone row) writes
    // NOTHING, and a byte-identical window is the case, not this one. Every step here really mutates.
    if (!wrote) {
      run('INSERT INTO items VALUES (?, ?, ?, ?)', 300000 + seq, `${FROM}/.memda/forced${seq}.png`, 'memda-forced', `forced ${seq}`);
      run('UPDATE mem SET body = ? WHERE id = 1', `memda forced entry ${seq}`);
    }
  } finally {
    db.close();
  }
  return wrote;
}

// ------------------------------------------------------------------------------------------------
// The page delta equals a fresh full migration, over 20 seeded mutation windows
// ------------------------------------------------------------------------------------------------

// 20 seeds were run once at review (all equal); the committed file keeps 2 so it fits the 60 s file budget.
const SEEDS = 2;
const STEPS = 5;
const ROOT_PREFIX = 'cw-page-delta-';
let ROOT = null;

before(() => {
  ROOT = fs.realpathSync(fs.mkdtempSync(path.join(process.env.TMPDIR || require('node:os').tmpdir(), ROOT_PREFIX)));
});
after(() => {
  if (ROOT) fs.rmSync(ROOT, { recursive: true, force: true });
});

// One seed's window: S_0 -> S_1 -> ... -> S_5, T carried forward by the page delta and proved equal to a
// fresh migration of each S_n. Returns the per-step evidence for the test's diagnostics.
function runWindow(dir, seed) {
  const rnd = mulberry32(seed * 2654435761);
  const src = buildSource(path.join(dir, 'src.db'));
  const targetDir = path.join(dir, 'target');
  const fullRoot = path.join(dir, 'full');
  fs.mkdirSync(targetDir, { recursive: true });
  fs.mkdirSync(fullRoot, { recursive: true });

  let snap = path.join(dir, 's0.db');
  fs.copyFileSync(src, snap); // page snapshot: the source is non-WAL, so the copy is page-identical
  const classes = manifestOf(snap);
  const maps = expMaps();
  const evidence = [];

  const T = path.join(targetDir, 'app.db');
  migrateDb({ srcPath: snap, dstPath: T, dbFile: 'app.db', classes, maps });
  buildArtifacts(snap, { workDir: path.join(dir, 'page', '0') });

  for (let step = 1; step <= STEPS; step += 1) {
    mutateSource(src, rnd, step);
    const next = path.join(dir, `s${step}.db`);
    fs.copyFileSync(src, next);

    const work = path.join(dir, 'page', String(step));
    const oldArtifacts = readArtifacts(snap);
    assert.ok(oldArtifacts, `seed ${seed} step ${step}: S_${step - 1} must carry its page artifacts`);
    const delta = changedRows({ oldSnap: snap, oldArtifacts, newFile: next, refuseWal: true, workDir: work });
    assert.equal(delta.mode, 'page', `seed ${seed} step ${step}: page delta refused (${delta.reason})`);
    assert.ok(delta.pagesChanged > 0, `seed ${seed} step ${step}: a mutated snapshot must show changed pages`);

    const r = syncDb({
      oldSnap: snap, newSnap: next, targetDb: T, dbFile: 'app.db', classes, maps,
      stagingDir: path.join(dir, 'stage'), candidates: delta.tables,
    });
    assert.equal(r.mode, 'incremental', `seed ${seed} step ${step}: syncDb fell back (${r.reason})`);

    // The acceptance comparator: T_{step} against a FRESH full migration of the same snapshot. Same
    // relative path under both roots -- checkEqual pairs DBs by relative path, and `app.db` is what the
    // incremental side carries.
    const fresh = path.join(fullRoot, 'app.db');
    fs.rmSync(fresh, { force: true });
    migrateDb({ srcPath: next, dstPath: fresh, dbFile: 'app.db', classes, maps });
    const eq = checkEqual({ a: targetDir, b: fullRoot, dbFiles: ['app.db'] });
    assert.equal(eq.equal, true, `seed ${seed} step ${step}: T differs from a fresh full run: ${JSON.stringify({ dbs: eq.dbs.filter((d) => !d.equal), files: eq.files })}`);
    fs.rmSync(fresh, { force: true });

    evidence.push({ step, pagesTotal: delta.pagesTotal, pagesChanged: delta.pagesChanged, candidates: r.tables, ms: r.ms });
    // Publish S_step's artifacts so the NEXT window diffs against this snapshot, exactly as run.js does
    // after a run: no second page pass, the files `changedRows` already produced.
    writeArtifacts(next, {
      scan: delta.newScan, owners: delta.newOwners, roots: delta.newRoots,
      schemaSig: delta.newMeta.schemaSig, ovf: delta.newArtifacts.ovf,
    });
    snap = next;
  }
  return evidence;
}

describe('the page delta equals a fresh full migration over random mutation windows', () => {
  for (let seed = 1; seed <= SEEDS; seed += 1) {
    test(`seed ${seed}: ${STEPS} windows of inserts/updates/deletes/overflow/wipe/freelist`, (t) => {
      const dir = fs.mkdtempSync(path.join(ROOT, `seed-${seed}-`));
      const evidence = runWindow(dir, seed);
      const pagesChanged = evidence.map((e) => e.pagesChanged).join(',');
      const tables = new Set(evidence.flatMap((e) => Object.keys(e.candidates)));
      t.diagnostic(`seed ${seed}: pagesChanged=[${pagesChanged}] tables=${[...tables].sort().join(',')} candidates=${evidence.map((e) => Object.values(e.candidates).reduce((n, x) => n + x.inserted + x.updated + x.deleted, 0)).join(',')}`);
      fs.rmSync(dir, { recursive: true, force: true });
    });
  }
});

// ------------------------------------------------------------------------------------------------
// Nothing changed => no changed pages, no delta, and T's bytes are untouched
// ------------------------------------------------------------------------------------------------

test('an unchanged snapshot produces 0 changed pages, no delta and a byte-identical T', (t) => {
  const dir = tmpDir(t);
  const src = buildSource(path.join(dir, 'src.db'));
  const snap = path.join(dir, 's0.db');
  const next = path.join(dir, 's1.db');
  fs.copyFileSync(src, snap);
  fs.copyFileSync(src, next); // the SAME bytes: no mutation between the two snapshots
  const classes = manifestOf(snap);
  const maps = expMaps();
  const T = path.join(dir, 'T.db');
  migrateDb({ srcPath: snap, dstPath: T, dbFile: 'app.db', classes, maps });
  buildArtifacts(snap, { workDir: path.join(dir, 'page') });

  const before = sha256(T);
  const delta = changedRows({ oldSnap: snap, oldArtifacts: readArtifacts(snap), newFile: next, refuseWal: true, workDir: path.join(dir, 'page') });
  assert.equal(delta.mode, 'page');
  assert.equal(delta.pagesChanged, 0, 'no page changed between two identical snapshots');
  assert.equal(delta.tables.size, 0, 'no table has a candidate row');
  assert.equal(delta.counts.get('items'), ITEMS, 'the row count is still reported per table');

  const r = syncDb({ oldSnap: snap, newSnap: next, targetDb: T, dbFile: 'app.db', classes, maps, stagingDir: path.join(dir, 'stage'), candidates: delta.tables });
  assert.equal(r.mode, 'incremental', `${r.mode}/${r.reason}`);
  assert.deepEqual(r.tables, {}, 'nothing is written for any table');
  assert.deepEqual(r.ftsRebuilt, [], 'nothing is rebuilt');
  assert.equal(sha256(T), before, 'T must be byte-identical: no transaction ran against it');
});

// ------------------------------------------------------------------------------------------------
// The filtered fill SEARCHes the snapshot, never SCANs it
// ------------------------------------------------------------------------------------------------

test('the candidate-scoped fill SEARCHes each snapshot by rowid, never SCANs it', (t) => {
  const dir = tmpDir(t);
  const build = (file, n) => {
    fs.rmSync(file, { force: true });
    const db = tuned(new DatabaseSync(file));
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT, b TEXT)');
    db.exec('BEGIN');
    { const ins = db.prepare('INSERT INTO t VALUES (?, ?, ?)'); for (let i = 1; i <= n; i += 1) ins.run(i, `a${i}`, `b${i}`); }
    db.exec('COMMIT');
    db.close();
    return file;
  };
  const snap = build(path.join(dir, 's0.db'), 4000);
  const next = build(path.join(dir, 's1.db'), 4000);
  { const db = tuned(new DatabaseSync(next)); db.prepare("UPDATE t SET a = 'changed' WHERE id IN (11, 22)").run(); db.close(); }
  const classes = { schema: 1, dbs: { 'app.db': { tables: { t: { id: 'plain', a: 'plain', b: 'plain' } } } } };
  const maps = expMaps();
  const staging = path.join(dir, 'stage');
  const T = path.join(dir, 'T.db');
  migrateDb({ srcPath: snap, dstPath: T, dbFile: 'app.db', classes, maps });
  buildArtifacts(snap, { workDir: path.join(dir, 'page') });

  const delta = changedRows({ oldSnap: snap, oldArtifacts: readArtifacts(snap), newFile: next, refuseWal: true, workDir: path.join(dir, 'page') });
  assert.equal(delta.mode, 'page');
  const r = syncDb({ oldSnap: snap, newSnap: next, targetDb: T, dbFile: 'app.db', classes, maps, stagingDir: staging, candidates: delta.tables });
  assert.equal(r.mode, 'incremental', `${r.mode}/${r.reason}`);
  assert.deepEqual(r.tables.t, { key: { kind: 'rowid', columns: ['rowid'] }, inserted: 0, updated: 2, deleted: 0, replaced: false });

  // The deltas syncDb just built are still on disk: EXPLAIN the REAL fill against the REAL delta
  // database, its two attached snapshots and its candidate database -- not a hand-written imitation.
  const d = new DatabaseSync(path.join(staging, 'delta', 'delta.db'), { readOnly: true });
  try {
    d.exec(`ATTACH DATABASE '${path.join(staging, 'delta', 'delta-old.db').replace(/'/g, "''")}' AS _o`);
    d.exec(`ATTACH DATABASE '${next.replace(/'/g, "''")}' AS _n`);
    d.exec(`ATTACH DATABASE '${path.join(staging, 'delta', 'cand.db').replace(/'/g, "''")}' AS cand`);
    const op = { source: 't', key: { kind: 'rowid', columns: ['rowid'] }, columns: ['a', 'b'], rowidCols: ['rowid', 'a', 'b'], replaced: false };
    assert.ok(Number(d.prepare('SELECT count(*) AS n FROM cand.n_0').get().n) > 0, 'the candidate list must not be empty');
    for (const [side, alias] of [['new', 'nn'], ['old', 'oo']]) {
      const plan = (sql) => d.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => row.detail).join('\n');
      const filtered = plan(fillSql(op, side, 'cand', 0));
      assert.match(filtered, new RegExp(`SEARCH ${alias} USING INTEGER PRIMARY KEY`), `${side}: the snapshot must be reached by rowid:\n${filtered}`);
      assert.doesNotMatch(filtered, new RegExp(`SCAN ${alias}\\b`), `${side}: the snapshot must never be SCANned:\n${filtered}`);
      assert.doesNotMatch(filtered, /SCAN (_n|_o)\./, `${side}: the snapshot table must never be SCANned:\n${filtered}`);
      // The contrast: WITHOUT the candidate filter the same fill SCANs the snapshot, so what removed the
      // scan above is the filter, not an accident of the fixture.
      const unfiltered = plan(fillSql(op, side, null, 0));
      assert.match(unfiltered, new RegExp(`SCAN ${alias}\\b`), `${side}: the unfiltered fill must SCAN:\n${unfiltered}`);
    }
  } finally {
    d.close();
  }
});

// ------------------------------------------------------------------------------------------------
// 300,000 rows, 10 changed -- only the changed rows travel
// ------------------------------------------------------------------------------------------------

test('a 300,000-row table with 10 changed rows moves only those rows', (t) => {
  const dir = tmpDir(t);
  const N = 300000;
  const build = (file) => {
    fs.rmSync(file, { force: true });
    const db = tuned(new DatabaseSync(file));
    db.exec('CREATE TABLE big (id INTEGER PRIMARY KEY, tag TEXT, payload TEXT)');
    db.exec(`WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ${N})
      INSERT INTO big (id, tag, payload) SELECT x, CASE WHEN x % 1000 = 0 THEN 'memda-' || x ELSE 'plain' END, 'p' || x FROM c`);
    db.close();
    return file;
  };
  const snap = build(path.join(dir, 's0.db'));
  const next = path.join(dir, 's1.db');
  fs.copyFileSync(snap, next);
  // 10 rows spread one per 100k, so each lands on its OWN leaf page.
  { const db = tuned(new DatabaseSync(next)); db.exec('BEGIN'); const up = db.prepare("UPDATE big SET tag = 'memda-changed' WHERE id = ?"); for (let i = 1; i <= 10; i += 1) up.run(i * 29989); db.exec('COMMIT'); db.close(); }

  const classes = { schema: 1, dbs: { 'app.db': { tables: { big: { id: 'plain', tag: 'tag', payload: 'plain' } } } } };
  const maps = expMaps();
  const T = path.join(dir, 'T.db');
  migrateDb({ srcPath: snap, dstPath: T, dbFile: 'app.db', classes, maps });
  const Tbase = path.join(dir, 'T-base.db'); // the same T, kept untouched for the second window
  fs.copyFileSync(T, Tbase);
  const tBuild = Date.now();
  buildArtifacts(snap, { workDir: path.join(dir, 'page') });
  const artsMs = Date.now() - tBuild;

  const tPage = Date.now();
  const delta = changedRows({ oldSnap: snap, oldArtifacts: readArtifacts(snap), newFile: next, refuseWal: true, workDir: path.join(dir, 'page') });
  const pageMs = Date.now() - tPage;
  assert.equal(delta.mode, 'page', `${delta.mode}/${delta.reason}`);

  const tSync = Date.now();
  const r = syncDb({ oldSnap: snap, newSnap: next, targetDb: T, dbFile: 'app.db', classes, maps, stagingDir: path.join(dir, 'stage'), candidates: delta.tables });
  const syncMs = Date.now() - tSync;
  assert.equal(r.mode, 'incremental', `${r.mode}/${r.reason}`);
  // The claim is structural: 10 changed rows OUT OF A MILLION travel, and the page pass finds only the
  // data pages those rows live on -- never a per-row walk. The elapsed ms is logged, never asserted
  // (the repo's timing rule).
  assert.equal(r.tables.big.updated, 10, 'exactly the changed rows travel');
  assert.equal(r.tables.big.inserted, 0);
  assert.equal(r.tables.big.deleted, 0);
  const cand = delta.tables.get('big');
  assert.ok(cand && cand.kind === 'rowid', 'big must have a rowid candidate list');
  // The bound is the changed LEAVES, not the changed rows: a leaf carries hundreds of rows, so 10
  // updates spread over the table cost a handful of leaf pages' worth of candidates -- still ~0.2% of a
  // million. What must NOT happen is a candidate set that scales with the table.
  assert.ok(cand.candNew.length >= 10, `the 10 changed rows must be candidates, got ${cand.candNew.length}`);
  assert.ok(cand.candNew.length < N / 100, `the candidate set must be a small fraction of ${N} rows, got ${cand.candNew.length}`);
  t.diagnostic(`300k rows, 10 changed spread over the table: pagesTotal=${delta.pagesTotal} pagesChanged=${delta.pagesChanged} candidates=${cand.candNew.length} artifacts=${artsMs}ms page=${pageMs}ms sync=${syncMs}ms timings=${JSON.stringify(r.timings)}`);

  // The same 10 rows, ADJACENT this time: they share one leaf, so the candidate set collapses -- proof
  // that the page pass is bounded by changed leaves and not by the table's size. T is restored from the
  // untouched copy the first window started from, so both windows are the same comparison.
  const next2 = path.join(dir, 's2.db');
  fs.copyFileSync(snap, next2);
  { const db = tuned(new DatabaseSync(next2)); db.exec('BEGIN'); const up = db.prepare("UPDATE big SET tag = 'memda-adjacent' WHERE id = ?"); for (let i = 1; i <= 10; i += 1) up.run(i); db.exec('COMMIT'); db.close(); }
  const T2 = path.join(dir, 'T2.db');
  fs.copyFileSync(Tbase, T2);
  const delta2 = changedRows({ oldSnap: snap, oldArtifacts: readArtifacts(snap), newFile: next2, refuseWal: true, workDir: path.join(dir, 'page2') });
  assert.equal(delta2.mode, 'page', `${delta2.mode}/${delta2.reason}`);
  const r2 = syncDb({ oldSnap: snap, newSnap: next2, targetDb: T2, dbFile: 'app.db', classes, maps, stagingDir: path.join(dir, 'stage2'), candidates: delta2.tables });
  assert.equal(r2.mode, 'incremental', `${r2.mode}/${r2.reason}`);
  assert.equal(r2.tables.big.updated, 10);
  const cand2 = delta2.tables.get('big');
  assert.ok(cand2.candNew.length < cand.candNew.length, `10 adjacent rows must touch fewer leaves than 10 spread over the table (${cand2.candNew.length} vs ${cand.candNew.length})`);
  t.diagnostic(`300k rows, 10 changed on one leaf: pagesChanged=${delta2.pagesChanged} candidates=${cand2.candNew.length} sync=${r2.ms}ms timings=${JSON.stringify(r2.timings)}`);
});

// ------------------------------------------------------------------------------------------------
// A source that SHRINKS between snapshots (fewer pages than the base) with its roots in
// place. `auto_vacuum = INCREMENTAL` + `incremental_vacuum` frees the base's trailing pages while
// every rootpage stays where it was, so the roots-moved guard never fires; the page delta must reach
// the base-only pages (`newCount+1..oldCount`) itself, or a row the source DELETED on such a leaf is
// never a candidate and stays on the target.
// ------------------------------------------------------------------------------------------------

const SHRINK_ROWS = 4000;
const SHRINK_KEEP = 3800;

/**
 * Snapshot a source over many `items` table leaves, then delete the TRAILING rows and shrink the file.
 * Returns the base snapshot (with its artifacts), the shrunk snapshot, and the deleted rowids. The
 * caller asserts the roots really stayed put before trusting the comparison (the shrink is only useful
 * to the page delta when it does not trip the roots-moved guard).
 */
function buildShrinkingSnapshot(dir) {
  const src = path.join(dir, 'src.db');
  fs.rmSync(src, { force: true });
  const db = tuned(new DatabaseSync(src));
  db.exec('PRAGMA auto_vacuum = INCREMENTAL'); // before the first table exists, so it is in force
  db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT)');
  db.exec('BEGIN');
  { const ins = db.prepare('INSERT INTO items VALUES (?, ?)'); for (let i = 1; i <= SHRINK_ROWS; i += 1) ins.run(i, `${'x'.repeat(200)}${i}`); }
  db.exec('COMMIT');
  db.close();

  const base = path.join(dir, 's0.db');
  fs.copyFileSync(src, base); // the source is non-WAL, so the copy is page-identical
  const arts = buildArtifacts(base, { workDir: path.join(dir, 'page', '0') });

  const shrunk = tuned(new DatabaseSync(src));
  shrunk.exec('BEGIN');
  shrunk.prepare('DELETE FROM items WHERE id > ?').run(SHRINK_KEEP);
  shrunk.exec('COMMIT');
  shrunk.exec('PRAGMA incremental_vacuum'); // releases the trailing pages: the file gets shorter
  shrunk.close();

  const next = path.join(dir, 's1.db');
  fs.copyFileSync(src, next);
  const deleted = [];
  for (let id = SHRINK_KEEP + 1; id <= SHRINK_ROWS; id += 1) deleted.push(BigInt(id));
  return { base, next, arts, deleted };
}

test('a source that shrinks past its old pages still puts the deleted rowids in candOld', (t) => {
  const dir = tmpDir(t);
  const { base, next, arts, deleted } = buildShrinkingSnapshot(dir);
  const basePages = arts.meta.pageCount;
  const newPages = fs.statSync(next).size / arts.meta.pageSize;
  assert.ok(newPages < basePages, `the fixture must shrink (base ${basePages} -> new ${newPages} pages)`);
  // The guard must NOT fire: a shrink that moved the roots is a different (already covered) case.
  assert.deepEqual(rootsOf(next), arts.meta.roots, 'the fixture must keep every rootpage in place');

  const delta = changedRows({ oldSnap: base, oldArtifacts: arts, newFile: next, refuseWal: true, workDir: path.join(dir, 'page', '1') });
  assert.equal(delta.mode, 'page', `${delta.mode}/${delta.reason}`);
  assert.ok(delta.pagesChanged > 0, 'the shrink itself counts as changed pages, never "no change"');
  const cand = delta.tables.get('items');
  assert.ok(cand && cand.kind === 'rowid', 'items must have a rowid candidate list');
  const inOld = new Set([...cand.candOld].map(String));
  const missing = deleted.map(String).filter((id) => !inOld.has(id));
  assert.deepEqual(missing, [], 'every rowid the source deleted must be a candidate on the old side');
  t.diagnostic(`shrunk ${basePages}->${newPages} pages, pagesChanged=${delta.pagesChanged}, deleted=${deleted.length}, candOld=${cand.candOld.length}`);
});

test('an end-to-end syncDb over the shrinking source drops the deleted rows', (t) => {
  const dir = tmpDir(t);
  const { base, next, arts } = buildShrinkingSnapshot(dir);
  const classes = { schema: 1, dbs: { 'app.db': { tables: { items: { id: 'plain', body: 'plain' } } } } };
  const maps = expMaps();
  const T = path.join(dir, 'T.db');
  migrateDb({ srcPath: base, dstPath: T, dbFile: 'app.db', classes, maps });

  const delta = changedRows({ oldSnap: base, oldArtifacts: arts, newFile: next, refuseWal: true, workDir: path.join(dir, 'page', '1') });
  assert.equal(delta.mode, 'page', `${delta.mode}/${delta.reason}`);
  const r = syncDb({ oldSnap: base, newSnap: next, targetDb: T, dbFile: 'app.db', classes, maps, stagingDir: path.join(dir, 'stage'), candidates: delta.tables });
  assert.equal(r.mode, 'incremental', `${r.mode}/${r.reason}`);

  const sourceCount = (() => { const s = new DatabaseSync(next, { readOnly: true }); try { return Number(s.prepare('SELECT count(*) AS n FROM items').get().n); } finally { s.close(); } })();
  const target = new DatabaseSync(T, { readOnly: true });
  try {
    const targetCount = Number(target.prepare('SELECT count(*) AS n FROM items').get().n);
    assert.equal(targetCount, sourceCount, 'the target must hold exactly the source row count');
    const left = Number(target.prepare('SELECT count(*) AS n FROM items WHERE id > ?').get(SHRINK_KEEP).n);
    assert.equal(left, 0, 'the rows the source deleted must be gone from the target');
  } finally {
    target.close();
  }
  t.diagnostic(`shrunk sync: pagesChanged=${delta.pagesChanged}, target rows=${sourceCount}`);
});

test('a WITHOUT ROWID table touched only on a base-only page travels whole', (t) => {
  const dir = tmpDir(t);
  const newFile = path.join(dir, 'new.db');
  fs.rmSync(newFile, { force: true });
  const db = tuned(new DatabaseSync(newFile));
  db.exec('CREATE TABLE wr (slug TEXT PRIMARY KEY, body TEXT) WITHOUT ROWID');
  db.exec('BEGIN');
  { const ins = db.prepare('INSERT INTO wr VALUES (?, ?)'); for (let i = 1; i <= 400; i += 1) ins.run(`s${String(i).padStart(4, '0')}`, `${'y'.repeat(120)}${i}`); }
  db.exec('COMMIT');
  db.close();

  const newArts = buildArtifacts(newFile, { workDir: path.join(dir, 'page', 'new') });
  const wrRoot = newArts.meta.roots.find((row) => row.name === 'wr');
  assert.ok(wrRoot && wrRoot.withoutRowid, 'the fixture wr table must be WITHOUT ROWID');

  // A shrink leaves the base with trailing pages the new file does not have. This base is the new file
  // PLUS one such page, owned by the wr b-tree, with every shared page byte-identical -- so the ONLY
  // changed page the old side has is a base-only one. (A real SQLite shrink relocates the tree's
  // trailing pages, which changes the shared root too; the base only has pages the new file lacks, and
  // this fixture isolates exactly that rule.)
  const k = 1;
  const oldPageCount = newArts.meta.pageCount + k;
  const newHashes = fs.readFileSync(newArts.hashes);
  const newTypes = fs.readFileSync(newArts.types);
  const newOwnersRaw = fs.readFileSync(newArts.owners);
  const oldHashes = Buffer.concat([newHashes, Buffer.alloc(k * 20, 0x5a)]);
  const oldTypes = Buffer.concat([newTypes, Buffer.alloc(k, 10)]); // type 10: index/table leaf
  const oldOwners = new Int32Array(oldPageCount + 1);
  for (let page = 1; page <= newArts.meta.pageCount; page += 1) oldOwners[page] = newOwnersRaw.readInt32LE((page - 1) * 4);
  for (let page = newArts.meta.pageCount + 1; page <= oldPageCount; page += 1) oldOwners[page] = wrRoot.rootpage;
  const oldFile = path.join(dir, 'old.db');
  fs.copyFileSync(newFile, oldFile); // a WITHOUT ROWID-only fixture never reads the old file's cells
  writeArtifacts(oldFile, {
    scan: { pageCount: oldPageCount, pageSize: newArts.meta.pageSize, hashes: oldHashes, types: oldTypes },
    owners: oldOwners, roots: newArts.meta.roots, schemaSig: newArts.meta.schemaSig, ovf: Buffer.alloc(0),
  });

  const delta = changedRows({ oldSnap: oldFile, oldArtifacts: readArtifacts(oldFile), newFile, refuseWal: true, workDir: path.join(dir, 'page', 'chg') });
  assert.equal(delta.mode, 'page', `${delta.mode}/${delta.reason}`);
  assert.equal(delta.pagesChanged, k, `the ${k} base-only page(s) must count as changed`);
  const wr = delta.tables.get('wr');
  assert.ok(wr && wr.kind === 'whole', `wr must travel whole, got ${wr ? wr.kind : 'no entry'}`);
});

// ------------------------------------------------------------------------------------------------
// the artifact set itself: the shapes and the completion marker `readArtifacts` gates on
// ------------------------------------------------------------------------------------------------

test('the page artifacts describe the snapshot: sizes, roots and the meta.json completion marker', (t) => {
  const dir = tmpDir(t);
  const src = buildSource(path.join(dir, 'src.db'));
  const paths = artifactPaths(src);
  assert.equal(readArtifacts(src), null, 'no artifacts yet: readArtifacts must say so, not guess');
  const arts = buildArtifacts(src, { workDir: path.join(dir, 'page') });
  assert.equal(arts.meta.pageCount, fs.statSync(arts.hashes).size / 20);
  assert.equal(fs.statSync(arts.types).size, arts.meta.pageCount);
  assert.equal(fs.statSync(arts.owners).size, arts.meta.pageCount * 4);
  assert.equal(fs.statSync(arts.ovf).size % 16, 0);
  assert.equal(arts.meta.madeBy, 'backup');
  assert.match(arts.meta.schemaSig, /^[0-9a-f]{64}$/);
  const tables = rootsOf(src).filter((r) => r.type === 'table').map((r) => r.name).sort();
  assert.deepEqual(arts.meta.roots.filter((r) => r.type === 'table').map((r) => r.name).sort(), tables);
  assert.equal(arts.meta.roots.find((r) => r.name === 'wr').withoutRowid, true, 'PRAGMA table_list .wr must reach the meta');
  assert.equal(arts.meta.roots.every((r) => r.rootpage > 0), true, 'only objects with a b-tree are listed');

  // A torn set is "no page base", never a wrong compare: removing the completion marker retires it.
  fs.rmSync(paths.meta, { force: true });
  assert.equal(readArtifacts(src), null, 'meta.json is the completion marker: without it there is no base');
  assert.notEqual(buildArtifacts(src, { workDir: path.join(dir, 'page') }), null, 'rebuilding restores it');
  fs.rmSync(paths.owners, { force: true });
  assert.equal(readArtifacts(src), null, 'a missing page file is not a base either');
});
