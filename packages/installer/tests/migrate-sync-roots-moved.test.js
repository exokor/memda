'use strict';

// Roots-moved guard: a source that was VACUUMed between two `migrate --sync` passes keeps the SAME SQL
// (so `schemaSignature` still matches) but gets NEW rootpages for every table and index. The page delta
// keys pages by ROOTPAGE, so a moved root makes `changedOp` read ANOTHER table's old leaves as this
// table's candidates and silently MISS deletions: the target keeps rows the source removed.
//
// The fix has two halves, and this file owns both:
//   (a) an END-TO-END two-pass `migrate --sync` whose source is deleted-from and VACUUMed between the
//       passes: the pass-1 target keeps a row the source deleted on today's code; with the fix the page
//       pass returns the named `roots_moved` fallback and the database is rendered WHOLE, so the deleted
//       row is gone and the target is no larger than before.
//   (b) the GUARD itself (`page-delta-child.js` `rootsMoved`), driven through the public
//       `page-delta.js:changedRows`: shared roots in place is a page pass; one moved root, or a base
//       meta with no roots at all, is `roots_moved`; an object present only on the new side is NOT a
//       move (the additive case).
//
// Synthetic fixtures under os.tmpdir() ONLY; made-up ids and data; no real home, host or person name.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const { buildArtifacts, readArtifacts, changedRows, rootsOf } = require('../lib/migrate/sync/page-delta');
const {
  buildTemplate, removeTemplate, copyHome, syncOpts, CURRENT,
} = require('./fixtures/sync-run-helpers');
const { tmpDir } = require('./helpers');

// The synthetic home is built ONCE for the whole file and copied per test (see sync-run-helpers.js).
let template = null;

test.before(() => {
  template = buildTemplate();
});

test.after(() => {
  removeTemplate(template);
});

const SESSION_ROWS = 400;
const KEPT_ROWS = 50;
const HOOK_ROWS = 20;

// The row count of one table (names only, never a cell value).
function countRows(file, table) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return Number(db.prepare(`SELECT count(*) AS n FROM "${table}"`).get().n); } finally { db.close(); }
}

// The source core.db, built with a "swapped" table order so a VACUUM RENUMBERS the b-trees: `ctm_sessions`
// is DROPped and re-created after `hooks`, so sqlite_master's rowid order (hooks, ctm_sessions) differs
// from the page order (ctm_sessions at page 2, hooks at page 3). VACUUM packs them in sqlite_master order,
// moving ctm_sessions 2 -> 3 and hooks 3 -> 2 -- the renumber this whole file exists to catch. Both tables
// are ordinary rowid tables the column-class registry already knows (column-classes.json core.db).
function writeSwappedCoreDb(file, sessions, hookCount) {
  fs.rmSync(file, { force: true });
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE ctm_sessions (id INTEGER PRIMARY KEY, cwd TEXT, project_path TEXT, title TEXT, provider TEXT)');
    db.exec('CREATE TABLE hooks (id INTEGER PRIMARY KEY, event TEXT, enabled INTEGER)');
    db.exec('DROP TABLE ctm_sessions');
    db.exec('CREATE TABLE ctm_sessions (id INTEGER PRIMARY KEY, cwd TEXT, project_path TEXT, title TEXT, provider TEXT)');
    const ins = db.prepare('INSERT INTO ctm_sessions (id, cwd, project_path, title, provider) VALUES (?, ?, ?, ?, ?)');
    for (const s of sessions) ins.run(s.id, s.cwd, s.cwd, s.title, 'example');
    const h = db.prepare('INSERT INTO hooks (id, event, enabled) VALUES (?, ?, ?)');
    for (let i = 1; i <= hookCount; i += 1) h.run(i, `event-${i}`, 1);
  } finally {
    db.close();
  }
}

// The roots that MOVED between two `rootsOf` readings, by name. Names, types and numbers only.
function movedRoots(before, after) {
  const afterByName = new Map(after.map((r) => [r.name, r.rootpage]));
  return before.filter((r) => { const now = afterByName.get(r.name); return now !== undefined && now !== r.rootpage; });
}

// ------------------------------------------------------------------------------------------------
// (a) the two-pass run: a VACUUMed source must not silently keep a deleted row
// ------------------------------------------------------------------------------------------------

test('(a) a source VACUUMed between passes falls back to roots_moved and is rendered whole', async (t) => {
  const f = copyHome(template, t, 'roots-moved-');
  const stage = path.join(f.base, 'stage');
  const coreSrc = path.join(f.dataDir, 'core.db');
  const sessions = [];
  for (let i = 1; i <= SESSION_ROWS; i += 1) sessions.push({ id: i, cwd: path.join(f.srcRoot, `s${i}`), title: `t${i}` });
  writeSwappedCoreDb(coreSrc, sessions, HOOK_ROWS);

  // Pass 1: no base -> the whole pipeline renders from scratch and writes the page artifacts, so pass 2
  // has a base to diff pages against.
  const r0 = await runMigrate(syncOpts(f, stage));
  assert.equal(r0.exitCode, 0, JSON.stringify(r0.refusals));
  const targetCore = path.join(stage, 'target', CURRENT.homeDirName, 'data', 'core.db');
  assert.equal(countRows(targetCore, 'ctm_sessions'), SESSION_ROWS, 'pass 1 carries every source row');
  const sizeAfter1 = fs.statSync(targetCore).size;

  // Delete a large slice and VACUUM the source. The SQL is unchanged, so the schema signature still
  // matches; only the rootpages move. Assert the renumber really happened (else the test proves nothing).
  const rootsBefore = rootsOf(coreSrc);
  {
    const db = new DatabaseSync(coreSrc);
    try {
      db.exec(`DELETE FROM ctm_sessions WHERE id > ${KEPT_ROWS}`);
      db.exec('VACUUM');
    } finally {
      db.close();
    }
  }
  const rootsAfter = rootsOf(coreSrc);
  const moved = movedRoots(rootsBefore, rootsAfter);
  assert.ok(moved.length > 0, `VACUUM must move at least one rootpage: ${JSON.stringify({ rootsBefore, rootsAfter })}`);

  // Pass 2. On today's code the page delta reads another table's old leaves as ctm_sessions candidates,
  // never sees rows 51..400 as deleted, and the target keeps them: the delta verify catches the mismatch
  // and the run refuses, so a VACUUMed source can never sync. With the fix the pass falls back to
  // `roots_moved` and renders the database whole.
  const r1 = await runMigrate(syncOpts(f, stage));
  assert.equal(r1.exitCode, 0, JSON.stringify(r1.refusals));

  const entry = r1.sync.dbs.find((d) => d.file === 'core.db');
  assert.ok(entry, `no core.db entry: ${JSON.stringify(r1.sync.dbs)}`);
  assert.equal(entry.mode, 'full', JSON.stringify(entry));
  assert.equal(entry.reason, 'roots_moved', JSON.stringify(entry));

  // The receipt carries the same verdict (never a cell value).
  const receipt = JSON.parse(fs.readFileSync(path.join(stage, 'runs', r1.sync.run, 'receipt.json'), 'utf8'));
  const rec = receipt.dbs.find((d) => d.file === 'core.db');
  assert.ok(rec, `no core.db entry in the receipt: ${JSON.stringify(receipt.dbs)}`);
  assert.equal(rec.mode, 'full', JSON.stringify(rec));
  assert.equal(rec.reason, 'roots_moved', JSON.stringify(rec));

  // THE CLAIM: the rows the source deleted are gone from the target, and the whole render left the target
  // no larger than the pass-1 copy.
  assert.equal(countRows(targetCore, 'ctm_sessions'), KEPT_ROWS, 'the deleted rows must be gone from the target');
  assert.equal(countRows(targetCore, 'hooks'), HOOK_ROWS, 'the untouched table is still carried');
  const sizeAfter2 = fs.statSync(targetCore).size;
  assert.ok(sizeAfter2 <= sizeAfter1, `the whole render must be at least as compact (${sizeAfter2} <= ${sizeAfter1})`);
});

// ------------------------------------------------------------------------------------------------
// (b) the guard (`page-delta-child.js` `rootsMoved`) through the public `changedRows`
// ------------------------------------------------------------------------------------------------

// A small two-table source; the roots are assigned in creation order (a at page 2, b at page 3).
function buildSmall(file) {
  fs.rmSync(file, { force: true });
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE a (id INTEGER PRIMARY KEY, note TEXT)');
    db.exec('CREATE TABLE b (id INTEGER PRIMARY KEY, note TEXT)');
    const ia = db.prepare('INSERT INTO a VALUES (?, ?)');
    for (let i = 1; i <= 30; i += 1) ia.run(i, `a${i}`);
    const ib = db.prepare('INSERT INTO b VALUES (?, ?)');
    for (let i = 1; i <= 5; i += 1) ib.run(i, `b${i}`);
  } finally {
    db.close();
  }
  return file;
}

test('(b) the roots guard: same roots pass, a moved root or no roots fall back, an added table does not', (t) => {
  const dir = tmpDir(t);
  const src = buildSmall(path.join(dir, 'src.db'));
  const work = path.join(dir, 'page');
  buildArtifacts(src, { workDir: work });
  const arts = readArtifacts(src);
  assert.ok(arts, 'the base must carry its artifacts');
  assert.ok(Array.isArray(arts.meta.roots) && arts.meta.roots.length >= 2, JSON.stringify(arts.meta.roots));

  // (b1) same names, same rootpages: the page path runs.
  let d = changedRows({ oldSnap: src, oldArtifacts: arts, newFile: src, refuseWal: true, workDir: work });
  assert.equal(d.mode, 'page', `${d.mode}/${d.reason}`);
  assert.equal(d.reason, null);

  // (b2) one SHARED name present on both sides with a different rootpage: roots_moved. The tampered base
  // meta is what a VACUUMed pass-1 base would look like to the child.
  const tampered = {
    ...arts,
    meta: { ...arts.meta, roots: arts.meta.roots.map((r) => (r.name === 'a' ? { ...r, rootpage: r.rootpage + 1000 } : r)) },
  };
  d = changedRows({ oldSnap: src, oldArtifacts: tampered, newFile: src, refuseWal: true, workDir: work });
  assert.equal(d.mode, 'fallback', `${d.mode}/${d.reason}`);
  assert.equal(d.reason, 'roots_moved');

  // (b3) a base meta with NO roots array (a base written before this check): conservative roots_moved.
  const noRoots = { ...arts, meta: { pageSize: arts.meta.pageSize, pageCount: arts.meta.pageCount, schemaSig: arts.meta.schemaSig } };
  d = changedRows({ oldSnap: src, oldArtifacts: noRoots, newFile: src, refuseWal: true, workDir: work });
  assert.equal(d.mode, 'fallback', `${d.mode}/${d.reason}`);
  assert.equal(d.reason, 'roots_moved');

  // (b4) an ADDED table alone (present only on the new side) is the additive case, NOT a move: the
  // shared tables keep their rootpages, so the page path still runs.
  const src2 = path.join(dir, 'src2.db');
  fs.copyFileSync(src, src2);
  {
    const db = new DatabaseSync(src2);
    try { db.exec('CREATE TABLE c (id INTEGER PRIMARY KEY, note TEXT)'); } finally { db.close(); }
  }
  const roots1 = rootsOf(src);
  const roots2 = rootsOf(src2);
  assert.equal(movedRoots(roots1, roots2).length, 0, `the added table must not move a shared root: ${JSON.stringify({ roots1, roots2 })}`);
  d = changedRows({ oldSnap: src, oldArtifacts: arts, newFile: src2, refuseWal: true, workDir: work });
  assert.equal(d.mode, 'page', `an added table must not fall back: ${d.mode}/${d.reason}`);
});
