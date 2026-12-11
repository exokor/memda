'use strict';

// The `create-memda migrate --sync` verb.
//
//
//   create-memda migrate --sync --from <legacy home> --stage <dir> [--brain-source <p>]
//                        [--legacy-source <d>] [--check-equal] [--json]
//
// It keeps a STAGED target tree current from a live legacy home and writes ONLY under `--stage`:
//
//   <stage>/base/<rel>       S_n, the raw source snapshot of the last good run (one VACUUM INTO / DB)
//   <stage>/base.next/<rel>  S_n+1, this run's snapshots (renamed onto base/ only on a clean success)
//   <stage>/target/<.memda>  T_n, the migration of S_n (the physical tree; its path cells name the REAL home)
//   <stage>/state.json       schema 1: baseId, runs, per-DB schema signature + base path, the file state
//   <stage>/target-ahead.json  a FAILED run's residue (the databases to re-render whole); absent when clean
//   <stage>/runs/<id>/       this run's receipt.json (counts and verdicts only, never a cell value)
//   <stage>/sync.lock        O_EXCL + the holder's pid (a live lock refuses a second run)
//
// It reuses the WHOLE existing migrate pipeline through index.js's four seams: `stagedTarget` (the
// physical target root), `dbSourceOverride` (each DB is read from its snapshot, never the live file),
// `dbMigrator` (per database, the `syncDb`, falling back to `migrateDb` on a `full` verdict) and
// `fileApplier` (the incremental file pass). Plan, maps, identity carry, cross-DB soft refs and the
// independent verifier are the full run's exactly.
//
// The live legacy server runs during a sync: the DB side reads only snapshots, and the file side reads
// the live tree and reports changed-during-run paths. `--final` (the pass run after the source services
// stop) reads the stopped source directly under `immutable=1` and refuses unless the source files stay
// unchanged across the run.
//
// Runs beside the rest of lib/migrate/, so it requires only node: builtins and siblings.

const fs = require('node:fs');
const path = require('node:path');

const engine = require('../engine');
const { DatabaseSync } = require('node:sqlite');
const { syncDb } = require('./db-delta');
// The deferred integrity proof the delta apply transaction gave up. It is
// run HERE, after each incremental `syncDb` has COMMITTED, and its verdict gates the seal.
const { integrityCheck } = require('./row-checks');
const { readArtifacts, buildArtifacts, writeArtifacts, changedRows } = require('./page-delta');
const { readJournal, isStepDone } = require('../journal');
const { checkEqual } = require('./check-equal');
const { proveFiles, FILE_CATEGORIES } = require('./file-proof');
const {
  readState, writeState, writeBaseId, readTargetAhead, writeTargetAhead, clearTargetAhead,
  PRIVATE_DIR, PRIVATE_FILE, renameAtomic, acquireSyncLock, releaseSyncLock,
  fileCheckpointPath, readFileCheckpoint, clearFileCheckpoint,
} = require('./state');
const { makeSyncFileApplier } = require('./file-step');
// A removed tree here can hold a directory without owner write (the staged target tree the file sync
// writes carries copied source modes): removeTree walks it adding owner write first (fs-writable.js).
const { removeTree } = require('../fs-writable');
const { snapshotSourceDatabase, resolveLegacyHome } = require('../backup');
// The convergence verdict and the `--until-idle` repeat loop, kept in their own module
// so `runSyncLocked` stays inside its own-lines budget.
const {
  passDelta, nothingToSync, nothingToSyncLine, stashTargetBookkeeping, convergedResult, runUntilIdle,
} = require('./converge');
// The receipt's `sessions` block names the clash archive from the two constants that OWN that name (the
// file step's `ARCHIVE_DIR_NAME` and sessions-consolidate's `CLASH_ARCHIVE_DIR`), never a literal here
// (Exactly one module names the archive in code).
const { ARCHIVE_DIR_NAME } = require('../files');
const { CLASH_ARCHIVE_DIR } = require('../sessions-consolidate');
// The 16-byte SQLite header sniff (one definition, backup.js), so the early check counts a real
// database rather than a file that merely ends in `.db`.
const { hasSqliteMagic } = require('../nested-sqlite');
// The named `--disk-floor-gb` / `diskFloorBytes` floor, resolved by the pre-check's own module so the
// two spellings are parsed in exactly one place; and the read-in-place rule the migrator and the disk
// estimate share, so the transient the estimate counts matches what the engine actually stages.
const { resolveDiskFloor, resolveFloorOption, readsInPlacePredicate } = require('../run-staging');

// `b` at or under `a` (equal counts), both resolved.
function inside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
function isFsRoot(dir) {
  return path.parse(dir).root === dir;
}

// the `syncDb` in the shape index.js's transform-dbs step reads (`migrateDb`'s: `{ tables }` with a
// per-table `rows` count, plus `regenerated`). The incremental path drops nothing, so `regenerated` is
// empty; `rows` is what the run WROTE (inserted + updated, or all rows for a replaced table).
function toMigrateShape(r) {
  const tables = {};
  for (const [name, t] of Object.entries(r.tables || {})) {
    tables[name] = { rows: t.replaced ? t.inserted : (t.inserted + t.updated) };
  }
  return { tables, regenerated: [] };
}

// The migrator's OWN run-record cell, normalized before the proof comparison: engine.js's brand stamp
// writes `storage_brand` with `datetime('now')` (the ON CONFLICT clause updates `value` only, so an
// existing row keeps its `updated_at`) -- when the source has no such row, each run INSERTS its own
// wall-clock stamp and two runs from the same snapshot can differ by one cell, at a second boundary.
// The stamp is not source data in that case, so both proof trees are pinned to one value first. Names
// the cells it touched (counts only); never touches another cell.
const BRAND_MARKER_AT = '1970-01-01T00:00:00Z';
function normalizeBrandMarkers(root, fsImpl) {
  const touched = [];
  const walk = (dir) => {
    let entries;
    try { entries = fsImpl.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!e.name.endsWith('.db')) continue;
      let db;
      try { db = new DatabaseSync(p); } catch { continue; } // HANDLE: not a readable SQLite file, skip
      try {
        for (const table of ['brain_metadata', 'settings']) {
          const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
          if (!cols.includes('key') || !cols.includes('updated_at')) continue;
          const n = Number(db.prepare(`UPDATE ${table} SET updated_at = ? WHERE key = 'storage_brand'`).run(BRAND_MARKER_AT).changes);
          if (n) touched.push(`${path.relative(root, p)}:${table}.storage_brand.updated_at`);
        }
      } catch { /* HANDLE: a table shape this build does not know is left exactly as it is */ } finally {
        db.close();
      }
    }
  };
  walk(root);
  return touched;
}

// The DB-ONLY reference run's file applier: `--check-equal`'s from-scratch run builds ONLY the
// databases. A staged target tree can be large enough that a SECOND full copy does not fit beside base,
// base.next and target; the file side is proven instead by `proveFiles` (file-proof.js) against the
// CURRENT source, node by node, with no second copy. The applier writes nothing and reports an empty
// applied set -- the same shape `runFileStep` returns.
const EMPTY_APPLIED = Object.freeze({
  copied: 0, transformed: 0, renamed: 0, archived: 0, snapshotted: 0,
  skipped: 0, rebuild: 0, deleted: 0, linksRecreated: 0, manifest: 0,
});
function noFileApplier() {
  return { applied: { ...EMPTY_APPLIED }, manifest: { file: null, entries: 0 } };
}

// The engine database files of a run's own plan, relative to the target root: exactly the databases
// `--check-equal` compares (the plan's `db` entries; the file proof owns everything that is not one).
function planDbFiles(plan) {
  const out = [];
  for (const entry of (plan && plan.entries) || []) {
    if (!entry || entry.action !== 'db' || typeof entry.dst !== 'string') continue;
    const rel = path.relative(plan.dstRoot, entry.dst).split(path.sep).join('/');
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) out.push(rel);
  }
  return out.sort();
}

// The snapshot resolver: for each source database the pipeline plans, VACUUM INTO `<stage>/base.next/`
// (or, `--final`, hand back the STOPPED source itself). Called from index.js's dbEntries loop, so the
// plan, the transform and the verifier all read the same file. Cached per database name.
//
// A snapshot that FAILS is rethrown wrapped as `snapshot <rel>: <message>`
// -- the phase and the database's rel path in one line, so the refusal the run reports (and the receipt
// it writes) name the database that died instead of carrying a bare SQLite message. `vacuumInto` is the
// test seam that lets one immutable attempt throw without a real live writer (backup.js's own seam);
// `taken` carries the per-database timing (`ms`, `bytes`) the snapshot phase records, and `at` is when
// the first snapshot began.
function makeSnapshotResolver({ stage, sourceRoot, fsImpl, finalMode, vacuumInto: vacuum = null, now = () => new Date().toISOString() }) {
  const baseNextDir = path.join(stage, 'base.next');
  const byName = new Map();
  const rels = new Map();
  const taken = [];
  let at = null;
  return {
    rels,
    taken,
    get at() { return at; },
    resolve(entry) {
      if (byName.has(entry.name)) return byName.get(entry.name);
      const rel = path.relative(sourceRoot, entry.src).split(path.sep).join('/');
      rels.set(entry.name, rel);
      if (at === null) at = now();
      // The source's fingerprint at snapshot time: what `sourceLiveWrites` compares after the run (a
      // live source may be written by the running services; `--final` requires it was not).
      let st = null;
      try { st = fsImpl.statSync(entry.src); } catch { st = null; }
      const fingerprint = st ? { size: st.size, mtimeMs: st.mtimeMs } : null;
      const startedMs = Date.now();
      let how = 'immutable'; // `--final`: the stopped source itself, read in place
      let dest = entry.src;
      if (!finalMode) {
        dest = path.join(baseNextDir, ...rel.split('/'));
        fsImpl.mkdirSync(path.dirname(dest), { recursive: true, mode: PRIVATE_DIR });
        fsImpl.rmSync(dest, { force: true });
        try {
          // A sync base is PAGE-IDENTICAL to the source, so the snapshot comes from SQLite's online
          // backup API (`backupInto`), never VACUUM INTO (which renumbers pages). The test seam, when
          // present, still overrides the copier for both methods (backup.js's contract).
          how = snapshotSourceDatabase(entry.src, dest, fsImpl, { method: 'backup', ...(vacuum ? { vacuumInto: vacuum } : {}) });
        } catch (error) {
          // REPORT: the database that could not be snapshotted is named (rel path + phase) here, and
          // the entry pushed here keeps it in the phase record; the error itself travels unchanged.
          taken.push({ file: entry.name, rel, how: 'failed', src: entry.src, ms: Date.now() - startedMs, bytes: 0, ...(fingerprint || {}) });
          throw snapshotPhaseError(rel, error);
        }
      }
      let bytes = fingerprint ? fingerprint.size : 0;
      if (!finalMode) {
        try { bytes = fsImpl.statSync(dest).size; } catch { bytes = 0; } // HANDLE: a snapshot that vanished reports 0 rather than failing the run
      }
      byName.set(entry.name, dest);
      taken.push({ file: entry.name, rel, how, src: entry.src, ms: Date.now() - startedMs, bytes, ...(fingerprint || {}) });
      return dest;
    },
  };
}

/** The `snapshot <rel>: <message>` wrap: which database, in which phase, and why. */
function snapshotPhaseError(rel, cause) {
  const error = new Error(`snapshot ${rel}: ${(cause && cause.message) || String(cause)}`);
  error.name = 'SnapshotPhaseError';
  error.code = 'snapshot_phase_failed';
  error.rel = rel;
  error.phase = 'snapshot';
  error.cause = cause;
  return error;
}

// The snapshot phase's own record: when it began, how many databases it
// wrote, the total ms, and one line per database -- rel path, how it was taken and its size in bytes.
// Names, numbers and timestamps only: never a cell value, never a source path.
function snapshotPhase(taken, at) {
  const perDb = (taken || []).map((t) => ({
    file: t.rel,
    how: t.how,
    ms: Number.isFinite(t.ms) ? t.ms : 0,
    bytes: Number.isFinite(t.bytes) ? t.bytes : 0,
  }));
  return { at: at || null, dbs: perDb.length, ms: perDb.reduce((n, d) => n + d.ms, 0), perDb };
}

// ---- The page delta --------------------------------------------

// The page record the run receipt carries: how the window was decided, how many pages changed, and how
// many candidate rowids the keyed diff was filtered to. Names and numbers only -- never a cell value.
function pageRecord(mode, reason, pagesTotal, pagesChanged, candidates, ms) {
  return { mode, reason: reason || null, pagesTotal: pagesTotal || 0, pagesChanged: pagesChanged || 0, candidates: candidates || 0, ms: ms || 0 };
}

// The candidate rows in a page-delta table map (`candNew` + `candOld` over the filtered tables).
function candidateRows(tables) {
  let n = 0;
  for (const t of (tables || new Map()).values()) if (t.kind === 'rowid') n += t.candNew.length + t.candOld.length;
  return n;
}

// The verify keys a page-path migrator hands to the window verify, one entry per SOURCE
// table the page pass named. `{kind: 'rowid', rowids: candNew}` for a rowid table (the candidate rowids
// the page compare derived); `{kind: 'whole'}` for a WITHOUT ROWID table -- and `whole` again for
// every closure table, whose rows an unrelated table's change can rewrite, so their values are
// compared whole. `sourceCounts` is the new source's per-table page count (the count proof's S side), and
// `inPlace` says the source file is this run's OWN private snapshot, read as it lies (never the stopped
// real home, which is opened read-only and lock-free by the caller). Counts and table names only.
function pageVerifyKeys({ delta, closure, inPlace }) {
  const keys = new Map();
  for (const [table, t] of (delta && delta.tables) || []) {
    keys.set(table, t.kind === 'rowid' ? { kind: 'rowid', rowids: t.candNew } : { kind: 'whole' });
  }
  for (const c of closure || []) keys.set(c.table, { kind: 'whole' });
  return { keys, sourceCounts: Object.fromEntries((delta && delta.counts) || []), inPlace: inPlace === true };
}

// The page pass for ONE database: this run's own base.next snapshot against the base's page artifacts
// Returns `{delta, page}` -- `delta` is null when the base carries no artifact set (
// `no_page_base`) or the pass declined, and the caller then runs today's whole-table diff unchanged. A
// refusal or a failure of the page pass is never fatal: it is REPORTED as a named fallback, because the
// page path is an optimisation and the keyed diff is the correctness argument.
function pageDelta({ baseSnap, baseArtifacts, newFile, workDir, fsImpl }) {
  if (!baseArtifacts) return { delta: null, page: pageRecord('fallback', 'no_page_base', 0, 0, 0, 0) };
  const started = Date.now();
  try {
    // `refuseWal: true`: the new side is always this run's own single-file backup snapshot, so an
    // unexpected `-wal` beside it means "this is not the file I think it is" -- fall back, never
    // hash a file whose committed state lives elsewhere.
    const delta = changedRows({ oldSnap: baseSnap, oldArtifacts: baseArtifacts, newFile, refuseWal: true, workDir, fsImpl });
    if (delta.mode !== 'page') {
      return { delta: null, page: pageRecord('fallback', delta.reason, delta.pagesTotal, delta.pagesChanged, 0, Date.now() - started) };
    }
    return { delta, page: pageRecord('page', null, delta.pagesTotal, delta.pagesChanged, candidateRows(delta.tables), Date.now() - started) };
  } catch (error) {
    // REPORT: a page pass that cannot complete is a named fallback, never a failed run.
    const code = (error && error.code) || (error && error.name) || 'error';
    return { delta: null, page: pageRecord('fallback', `page_failed:${code}`, 0, 0, 0, Date.now() - started) };
  }
}

// The per-database writer (index.js `dbMigrator`): `syncDb` when a base snapshot and the target DB both
// exist, `migrateDb` otherwise and whenever `syncDb` returns a `full` verdict. Same arguments and return
// shape as `migrateDb`. Records one line per database for the receipt.
//
// `renderWhole` is the operator-named set of databases `--render-whole` gives (`args.js`). For one
// of those, when the page pass PROVES it changed (`pages.delta` present with `pagesChanged > 0`), the
// database is rendered WHOLE from the new source instead of running the incremental `syncDb` -- the pass
// is reported as `mode: 'full', reason: 'closure_cost'`. No changed page (or no page pass at all) keeps
// today's path exactly, and `syncDb` is a TEST SEAM (`options.syncDb`), the same shape as `options.dbMigrator`.
function makeDbMigrator({ baseDir, resolver, stagingDir, fsImpl, holder, replay = null, renderWhole = new Set(), syncDb: syncDbImpl = syncDb, readsInPlace = null }) {
  // A srcPath under the stage's OWN snapshot directories (`base.next/` from this run, `base/` from a
  // previous pass) is already a private copy this run made, so `migrateDb` reads it in place instead of
  // staging a second copy (`privateSnapshot`, saving one whole-copy of every database). The LIVE source
  // is never under either directory, so a `--final` run and a first-run full render still copy.
  // The rule (and the roots) live in `readsInPlacePredicate` so the disk estimate counts the same
  // transient this migrator actually stages; the caller may hand the predicate over to share one.
  const isPrivateSnapshot = readsInPlace || readsInPlacePredicate(baseDir);
  // the page work: the child's arg files, the candidate rowid files and the new side's page files.
  // Under the run's own staging root, never under `base/` or the target -- the run still writes only
  // under --stage. It is per-DATABASE scratch, removed by the wrapper below on every path (a refusal and
  // a throw included), so a finished run leaves <stage>/work exactly as it found it: everything the child
  // wrote for one database is consumed by that database's pass, and the artifacts the NEXT run reads
  // are written beside the snapshot under `base.next/`, never here.
  const pageWork = path.join(stagingDir, 'page-delta');
  const migrateOne = (args) => {
    const privateSnapshot = isPrivateSnapshot(args.srcPath);
    const rel = resolver.rels.get(args.dbFile);
    const baseSnap = rel ? path.join(baseDir, ...rel.split('/')) : null;
    // A DB whose TARGET is ahead of the base (a failed run committed deltas into it) is re-rendered
    // whole from the new snapshot, never delta-replayed: the engine's own render is idempotent.
    const ahead = replay && (replay.forceAll || replay.files.has(args.dbFile));
    let pages = { delta: null, page: null };
    // Put the page artifacts beside THIS run's own base.next copy, so the NEXT run can diff
    // pages against it. `pages.delta` already holds the new side's page files, so no second page pass is
    // needed; without it, one scan. Never for the live source (a run writes only under --stage). A
    // failure is REPORTED and the run's own verdict stands: the base then simply carries no artifact
    // set, and the next run falls back to today's whole-table diff.
    const publish = () => {
      if (!privateSnapshot) return;
      try {
        if (pages.delta && pages.delta.newScan) {
          writeArtifacts(args.srcPath, {
            scan: pages.delta.newScan, owners: pages.delta.newOwners, roots: pages.delta.newRoots,
            schemaSig: pages.delta.newMeta.schemaSig, ovf: pages.delta.newArtifacts.ovf, fsImpl,
          });
        } else {
          buildArtifacts(args.srcPath, { workDir: pageWork, fsImpl });
        }
      } catch (error) {
        if (pages.page) pages.page.artifacts = `failed:${(error && error.message) || error}`;
      }
    };
    if (!ahead && baseSnap && fsImpl.existsSync(baseSnap) && fsImpl.existsSync(args.dstPath)) {
      // The page path needs THIS run's own base.next copy as the new side (its artifacts are written
      // beside it) and a base that carries the artifact set. `--final` reads the stopped source in
      // place, so it is never the new side here and keeps today's path.
      if (privateSnapshot) pages = pageDelta({ baseSnap, baseArtifacts: readArtifacts(baseSnap, fsImpl), newFile: args.srcPath, workDir: pageWork, fsImpl });
      // Roots-moved guard: the page pass refused because the base and the new snapshot are not
      // page-comparable (a source VACUUMed between passes keeps its SQL but renumbers the b-trees, so the
      // owner map would read ANOTHER table's old leaves and silently miss a deletion). Render the database
      // WHOLE from the new source instead of a whole-table `syncDb` diff -- `engine.migrateDb` VACUUMs the
      // target, so the copy comes out compact too -- and publish the new artifacts so the NEXT pass has a
      // base carrying the new rootpages. Same entry shape as the `closure_cost` render below.
      if (pages.page && pages.page.reason === 'roots_moved') {
        const renderStart = Date.now();
        const rendered = engine.migrateDb({ ...args, privateSnapshot });
        holder.dbs.push({ file: args.dbFile, mode: 'full', reason: 'roots_moved', rows: rowsWritten(rendered), ms: Date.now() - renderStart, page: pages.page });
        publish();
        return rendered;
      }
      // The operator named this database for a WHOLE render, and the page pass PROVED it changed
      // (`pages.delta` present with changed pages; no delta at all -- no artifact set, or a page fallback
      // -- leaves today's path unchanged). Render from the new source directly, timing it, then publish the
      // page artifacts exactly as the other paths do. `syncDb` is never called for it.
      if (pages.delta && Number(pages.delta.pagesChanged) > 0 && renderWhole.has(args.dbFile)) {
        const renderStart = Date.now();
        const rendered = engine.migrateDb({ ...args, privateSnapshot });
        holder.dbs.push({ file: args.dbFile, mode: 'full', reason: 'closure_cost', rows: rowsWritten(rendered), ms: Date.now() - renderStart, page: pages.page });
        publish();
        return rendered;
      }
      let r = null;
      try {
        r = syncDbImpl({
          oldSnap: baseSnap, newSnap: args.srcPath, targetDb: args.dstPath, dbFile: args.dbFile,
          classes: args.classes, maps: args.maps, kvCollision: args.kvCollision, clash: args.clash,
          uniqueKeys: args.uniqueKeys, stagingDir,
          // --final reads the stopped source in place: immutable=1, so no -wal/-shm appears beside it.
          immutable: resolver.taken.some((t) => t.file === args.dbFile && t.how === 'immutable'),
          candidates: pages.delta ? pages.delta.tables : null,
        });
      } catch (error) {
        // Any doubt falls back to a FULL engine run for this database, never a skip: the
        // engine re-renders it whole from the new snapshot, so a delta-path failure can never corrupt T.
        r = { mode: 'full', reason: `sync_failed:${(error && error.message) || error}`, tables: {}, ftsRebuilt: [], crossRow: [], ms: 0 };
      }
      publish();
      if (r.mode === 'incremental') {
        // The integrity check left the apply transaction, so it runs HERE,
        // after `syncDb` has COMMITTED, over exactly the tables it NAMED. A failure is a NAMED refusal
        // (never a seal): the run ends non-zero, the database and table are reported, and `nextState`
        // never runs, so `state.json` keeps the last good pass and carries no record for this one.
        const deferred = (r.checks && r.checks.integrityDeferred) || [];
        const integrity = integrityCheck({ targetDb: args.dstPath, tables: deferred });
        if (!integrity.ok) {
          const bad = integrity.failed.map((f) => f.table || '(whole database)').join(', ');
          throw new engine.MigrateRefusal('integrity', `integrity_check failed on ${args.dbFile} (${bad}); the target is not reportable -- re-run the sync, or move the stage aside if the staged target is corrupt`);
        }
        const shape = toMigrateShape(r);
        // The verify keys ride the migrator's result, so the verify-dbs step verifies THIS
        // database over the delta (run.js's source is this run's own base.next snapshot: read in place).
        shape.page = pageVerifyKeys({ delta: pages.delta, closure: r.closure, inPlace: privateSnapshot });
        holder.dbs.push({ file: args.dbFile, mode: 'incremental', reason: r.reason, tables: r.tables, rows: rowsWritten(shape), ftsRebuilt: r.ftsRebuilt, ms: r.ms, page: pages.page, schema: r.schema || null, integrity: { ok: integrity.ok, tables: integrity.tables, ms: integrity.ms, deferred: deferred.length } });
        return shape;
      }
      const full = engine.migrateDb({ ...args, privateSnapshot });
      holder.dbs.push({ file: args.dbFile, mode: 'full', reason: r.reason, rows: rowsWritten(full), crossRow: r.crossRow, ms: r.ms, page: pages.page });
      return full;
    }
    const whole = engine.migrateDb({ ...args, privateSnapshot });
    publish();
    holder.dbs.push({ file: args.dbFile, mode: 'full', reason: ahead ? 'replayed_target_ahead' : (baseSnap ? 'no_base_or_target' : 'no_base'), rows: rowsWritten(whole), ms: 0, page: pages.page });
    return whole;
  };
  // removeTree, not rmSync: the child's scratch carries the modes it was created with (fs-writable.js),
  // and a missing directory is a no-op -- a database with no page pass removes nothing and reports none.
  return (args) => {
    try {
      return migrateOne(args);
    } finally {
      removeTree(pageWork, fsImpl);
    }
  };
}

// The rows a migrator shape says were written (the receipt's `rows`).
function rowsWritten(shape) {
  return Object.values((shape && shape.tables) || {}).reduce((n, t) => n + ((t && t.rows) || 0), 0);
}

// ---- the low-disk guard ---------------------------------------------------------------

// The default `--min-free-gb` floor: below it the run stops at its next phase boundary rather than
// filling the stage's filesystem -- and, for `--check-equal`, rather than starting the DB-only reference
// render at all (the equality proof is never skipped silently).
const DEFAULT_MIN_FREE_GB = 150;
const GIB = 1024 ** 3;

function gb(bytes) {
  return (Number(bytes) / GIB).toFixed(1);
}

// The free bytes on the filesystem `dir` sits on, or null when this platform cannot answer (statfs is
// missing): a null sample never refuses a run -- better than a false refusal on a platform with no answer.
function freeBytes(dir, statfs) {
  try {
    const s = statfs(dir);
    const bavail = Number(s && s.bavail);
    const bsize = Number(s && s.bsize);
    if (!Number.isFinite(bavail) || !Number.isFinite(bsize)) return null;
    return bavail * bsize;
  } catch {
    return null; // HANDLE: no statfs here, or an unreadable path -- no sample, no false refusal
  }
}

// The bytes a whole tree holds (regular files only): the stage's own size at the end of a run.
function dirBytes(dir, fsImpl) {
  let total = 0;
  const walk = (d) => {
    let entries;
    try { entries = fsImpl.readdirSync(d, { withFileTypes: true }); } catch { return; } // HANDLE: a tree that is not there holds nothing
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      try { total += Number(fsImpl.statSync(p).size) || 0; } catch { /* HANDLE: a file that vanished between readdir and stat counts 0 */ }
    }
  };
  walk(dir);
  return total;
}

// The refusal line for a floor crossing: `<free> GB free < floor <n> GB`.
function lowDiskMessage(free, floorBytes) {
  return `low_disk: ${gb(free)} GB free < floor ${gb(floorBytes)} GB`;
}

// The largest source database a CHEAP look can see: the migrator's databases live at the top of the
// source home and of its `data` dir, so one `readdir` of each, plus a 16-byte SQLite header sniff per
// `*.db` candidate, answers in milliseconds -- far below the census and the plan walk the pipeline's
// own pre-check has to wait for, which on a large home can run for hours. It is a LOWER BOUND: a database nested
// deeper contributes 0 here (the pipeline's own pre-check still sees it), and a file that merely ENDS
// in `.db` but is not SQLite is skipped, so neither can turn into a false refusal. Returns the
// database's bytes PLUS its `-wal` (a snapshot folds the sidecar in), or 0 when a cheap look finds no
// database at all.
function largestSourceDatabaseBytes({ sourceRoot = null, fsImpl = fs } = {}) {
  let largest = 0;
  const dirs = sourceRoot ? [sourceRoot, path.join(sourceRoot, 'data')] : [];
  for (const dir of dirs) {
    let names;
    try {
      names = fsImpl.readdirSync(dir);
    } catch {
      continue; // HANDLE: a source that has only one of the two dirs, or an unreadable one
    }
    for (const name of names) {
      if (!name.endsWith('.db')) continue;
      const file = path.join(dir, name);
      let stat;
      try {
        stat = fsImpl.lstatSync(file);
      } catch {
        continue; // expected: a file that raced away between the listing and the stat
      }
      if (!stat.isFile()) continue;
      if (!hasSqliteMagic(file, fsImpl)) continue; // a name, not a database: never counted
      let bytes = stat.size;
      try {
        const wal = fsImpl.lstatSync(`${file}-wal`);
        if (wal.isFile()) bytes += wal.size;
      } catch {
        // expected: no `-wal` (a cleanly closed database, the ordinary case)
      }
      if (bytes > largest) largest = bytes;
    }
  }
  return largest;
}

// The EARLY refusal: null when the pass may carry on, else the run's own low_disk
// line with the database side named (counts and bytes only, never a path). `free === null` (no statfs
// on this platform) never refuses; nor does a source a cheap look found no database in.
function earlyLowDiskRefusal({ free = null, largestDbBytes = 0, floorBytes = 0 } = {}) {
  if (free === null || !(largestDbBytes > 0)) return null;
  if (free >= largestDbBytes + floorBytes) return null;
  return `${lowDiskMessage(free, floorBytes)}: the largest source database needs ${largestDbBytes} byte(s) plus the floor; nothing was written under the stage`;
}

// The floor the PIPELINE's own pre-check adds beside its honest peak. A caller that
// named one (`--disk-floor-gb` / `diskFloorBytes`) gets exactly that. A caller that named the older
// `--min-free-gb` keeps its meaning here too, so the repo's "no floor on this host" idiom
// (`minFreeGb: 0` in a test's options) still disables it -- nothing in the suite is made to depend on
// the host's disk. Only a real run, which named neither, reads the live box: `max(50 GiB, 5% of the
// stage filesystem's total size)` (`resolveDiskFloor`), so a nearly-full box is refused in seconds.
// Computed at most once, on first use, and only when neither option was set: a test that sets
// `minFreeGb` never spends an extra `statfs` call here.
function makePipelineFloorBytes({ options = {}, stage, fsImpl, statfs }) {
  let cache = null;
  return () => {
    if (cache !== null) return cache;
    const named = resolveFloorOption(options);
    if (Number.isFinite(named)) cache = named;
    else if (Number.isFinite(options.minFreeGb)) cache = Math.max(0, Math.round(options.minFreeGb * GIB));
    else cache = resolveDiskFloor({ dir: stage, fsImpl, statfs });
    return cache;
  };
}

// Phase boundary 0b ("fail early if cheap"): a --sync pass writes a base.next
// snapshot of every source database, and the pipeline's own pre-check (index.js `beginRunStaging`)
// cannot run until the census and the plan walk are done -- hours on a large home, for a run a
// cheap look could have refused in seconds. So when even the LARGEST database a cheap look can see,
// plus its `-wal`, plus the floor, does not fit beside the START sample, the pass is refused here:
// before the snapshot phase and long before the census, with the run's own low_disk line naming the
// database side. The floor is the stricter of this run's own (`--min-free-gb`, default 150 GiB) and
// the pipeline floor. `--final` takes no snapshot (it reads the stopped source in place), so what this
// guards does not exist there and the check is skipped.
function earlyStageRefusal({ finalMode, startFree, sourceRoot, fsImpl, floorBytes, pipelineFloorBytes }) {
  if (finalMode) return null;
  return earlyLowDiskRefusal({
    free: startFree,
    largestDbBytes: largestSourceDatabaseBytes({ sourceRoot, fsImpl }),
    floorBytes: Math.max(floorBytes, pipelineFloorBytes()),
  });
}

// `receipt.disk`: the stage's bytes at the end and the lowest free bytes seen on the stage's filesystem,
// with the phase-boundary samples that produced it (names, numbers and timestamps only).
function diskSummary(dir, fsImpl, samples, floorBytes) {
  let lowest = null;
  let last = null;
  for (const s of samples || []) {
    if (lowest === null || s.freeBytes < lowest) lowest = s.freeBytes;
    last = s.freeBytes;
  }
  return {
    stageBytes: dirBytes(dir, fsImpl),
    freeBytes: last,
    lowestFreeBytes: lowest,
    minFreeBytes: floorBytes,
    samples: (samples || []).map((s) => ({ at: s.at, freeBytes: s.freeBytes })),
  };
}

// `receipt.equal.summary`: one `{ diff, live_race }` per DATABASE file and per FILE category,
// plus the two totals. A proof run passes only when `diff` is 0 everywhere; `live_race` counts a source
// that moved under the run inside a declared class and never fails the run.
function equalSummary(dbByFile, proof) {
  const files = {};
  for (const c of FILE_CATEGORIES) files[c] = { diff: 0, live_race: 0 };
  for (const [cat, v] of Object.entries((proof && proof.categories) || {})) {
    if (!files[cat]) files[cat] = { diff: 0, live_race: 0 };
    files[cat].diff += v.diff || 0;
    files[cat].live_race += v.live_race || 0;
  }
  const dbs = {};
  for (const [f, v] of Object.entries(dbByFile || {})) dbs[f] = { diff: v.diff || 0, live_race: v.live_race || 0 };
  let diffTotal = 0;
  let liveRaceTotal = 0;
  for (const v of Object.values(files)) { diffTotal += v.diff; liveRaceTotal += v.live_race; }
  for (const v of Object.values(dbs)) { diffTotal += v.diff; liveRaceTotal += v.live_race; }
  return { dbs, files, diffTotal, liveRaceTotal };
}

// Which source databases changed WHILE the run read them (compare the fingerprint taken at snapshot
// time). One entry per changed database -- never a cell value, just the file and the two (size, mtime)
// pairs. A live sync reports them; `--final` refuses on any.
function liveSourceWrites(taken, fsImpl) {
  const changed = [];
  for (const t of taken) {
    if (typeof t.size !== 'number') continue;
    let st = null;
    try { st = fsImpl.statSync(t.src); } catch { st = null; }
    if (!st) { changed.push({ file: t.file, rel: t.rel, state: 'gone' }); continue; }
    if (st.size !== t.size || st.mtimeMs !== t.mtimeMs) {
      changed.push({ file: t.file, rel: t.rel, state: 'changed', before: { size: t.size, mtimeMs: t.mtimeMs }, after: { size: st.size, mtimeMs: st.mtimeMs } });
    }
  }
  return changed;
}

// `<stage>/runs/<id>/receipt.json`'s per-phase timing, from the pipeline's own step records (the whole
// run, `result.runSteps`): each step ran from the previous step's end to its own `at`.
function phasesFromSteps(steps, startedAt, endedAt) {
  const out = {};
  let prev = startedAt;
  for (const step of steps || []) {
    if (!step || !step.name) continue;
    const end = step.at || prev;
    const ms = Date.parse(end) - Date.parse(prev);
    out[step.name] = { start: prev, end, ms: Number.isFinite(ms) && ms > 0 ? ms : 0 };
    prev = end;
  }
  const total = Date.parse(endedAt) - Date.parse(startedAt);
  out.total = { start: startedAt, end: endedAt, ms: Number.isFinite(total) && total > 0 ? total : 0 };
  return out;
}

// The phase record with the snapshot phase INSERTED where the run actually took it: a `--sync`
// run snapshots each source database inside the census step (the run's own resolver is called from the
// plan stage, which is part of census.js's work), so `snapshot` reads BETWEEN `preflight` and `census`
// rather than appended after `done`. `steps` is the stopped run's WHOLE list (`result.runSteps`,
// index.js): `result.steps` is the journal's own list and never holds `preflight`/`census`. Object key
// order is the receipt's phase order, so the receipt reads top to bottom in the order the run happened.
// A run that never reached the census still gets `snapshot` before `total`; with neither step it is
// appended, exactly as before.
function phasesWithSnapshot(steps, startedAt, endedAt, snapshot) {
  const phases = phasesFromSteps(steps, startedAt, endedAt);
  const out = {};
  let placed = false;
  for (const [name, value] of Object.entries(phases)) {
    // The journal's `snapshot` step is a placeholder (`<target>/migrate/journal.json` written); the
    // phase's REAL record is the resolver's, so it is placed below and the step's name is skipped here.
    if (name === 'snapshot') continue;
    if (!placed && (name === 'census' || (name === 'total' && !phases.census))) {
      out.snapshot = snapshot;
      placed = true;
    }
    out[name] = value;
  }
  if (!placed) out.snapshot = snapshot;
  return out;
}

// Delta checks are safe only when the base this run diffs against carries a COMPLETE page
// artifact set for every database the previous run snapshotted (a run 0 has no base; a base written
// before has no artifacts; a partially-written base is not a page base). `--full-checks` turns them
// off explicitly, and a `--final` pass takes no snapshot of its own, so neither runs delta.
function baseArtifactsComplete({ prev, baseDir, fsImpl }) {
  const dbs = (prev && prev.dbs) || null;
  const files = dbs ? Object.keys(dbs) : [];
  if (!files.length) return false;
  for (const file of files) {
    const rel = dbs[file] && dbs[file].baseSnap;
    if (!rel) return false;
    const snap = path.join(baseDir, ...String(rel).split('/'));
    if (!fsImpl.existsSync(snap)) return false;
    try {
      if (!readArtifacts(snap, fsImpl)) return false;
    } catch { return false; } // HANDLE: a base whose artifacts cannot be read is simply not a page base
  }
  return true;
}

// The state.json the next run diffs against: the base id, the per-DB schema signature and base path, and
// this run's file state (`syncFiles` output). A failed run's residue (`targetAhead`) is NOT part of this
// record: it lives in `<stage>/target-ahead.json` so state.json is byte-identical across a failure.
//
// `checks` is this run's mode ('delta'|'full') and `verifyOk` whether every database's verify
// was green. A `--full-checks` green pass SEALS the base it wrote (`sealed: { at, baseId }`); a later pass
// re-stamps the seal onto the base IT promotes while its own verify is green, and CLEARS it the moment a
// verify is red. `baseId` always names the CURRENT base, which is what `--from-staged` compares on the
// switch day.
function nextState({ prev, resolver, holder, fileState, at, finalMode = false, checks = 'full', verifyOk = false }) {
  const runs = (prev && prev.runs ? prev.runs : 0) + 1;
  const baseId = finalMode && prev && prev.baseId ? prev.baseId : `${runs}-${at}`;
  // The per-database integrity proof this pass ran. A database the run migrated
  // INCREMENTALLY carries `{ ok, tables, ms, at, baseId }` -- its deferred tables were checked after the
  // apply committed (run.js's `makeDbMigrator`). A database it FULL-rendered carries NO record on purpose:
  // `engine.migrateDb` ran its own whole-database `integrity_check` inside that render (engine.js), so a
  // record would be redundant and `sealStatus` treats a non-incremental mode as already checked.
  const byFile = new Map(((holder && holder.dbs) || []).map((d) => [d.file, d]));
  let dbs = {};
  if (finalMode) {
    // `--final` took NO snapshot (the source is stopped and read in place), so `base/` is unchanged:
    // the state keeps the base id and the per-DB base paths the last live run recorded. `--from-staged`
    // diffs against exactly those, so the switch day still gets incremental databases.
    dbs = (prev && prev.dbs) || {};
  } else {
    for (const { file, rel } of resolver.taken) {
      const rec = byFile.get(file) || {};
      dbs[file] = { schemaSig: null, baseSnap: rel, mode: rec.mode || null };
      if (rec.integrity) {
        dbs[file].integrity = { ok: rec.integrity.ok, tables: rec.integrity.tables, ms: rec.integrity.ms, at, baseId };
      }
    }
  }
  const state = {
    schema: 1,
    baseId,
    runs,
    dbs,
    files: fileState || (prev && prev.files) || {},
    pinnedCommit: (prev && prev.pinnedCommit) || null,
    at,
  };
  if (finalMode) {
    state.finalAt = at;
    state.finalSource = (resolver.taken || []).map((t) => ({ file: t.file, rel: t.rel, size: t.size, mtimeMs: t.mtimeMs }));
  }
  if (verifyOk && (checks === 'full' || (prev && prev.sealed))) state.sealed = { at, baseId: state.baseId };
  return state;
}

// The refusal the verb maps to exit 1 (nothing renamed, nothing advanced). Its own summary, not
// index-format.js's: a sync result has no `source`/`steps` in the shape that formatter reads.
function refuse(result, log, reason) {
  result.refusals.push(reason);
  result.exitCode = 1;
  result.ok = false;
  emit(result, log);
  return result;
}

// The human summary (never a cell value): the run id, the databases, the file counts and the verdicts.
function emit(result, log) {
  if (typeof log !== 'function') return;
  if (result.options && result.options.json) return; // the caller prints the raw result
  const s = result.sync || {};
  const lines = [];
  if (!result.ok) {
    lines.push(`migrate --sync refused (exit ${result.exitCode})`);
    for (const r of result.refusals.slice(0, 8)) lines.push(`  ${r}`);
  } else {
    lines.push(`migrate --sync ok -- run ${s.run} in ${s.stage}`);
    // A pass that moved nothing says so in one line (the CLI's own convergence verdict).
    if (s.nothingToSync) lines.push(nothingToSyncLine(s.delta || { pages: 0, rows: 0, files: 0 }));
    lines.push(`  databases: ${(s.dbs || []).map((d) => `${d.file}=${d.mode}`).join(' ') || 'none'}`);
    if (s.files) lines.push(`  files: ${s.files.copied} copied, ${s.files.transformed} transformed, ${s.files.deleted} deleted, ${s.files.unchanged} unchanged`);
    if (s.equal) lines.push(`  check-equal: ${s.equal.equal ? 'equal to a fresh full run' : 'DIFFERS from a fresh full run'}`);
    if (s.state) lines.push(`  state: baseId ${s.state.baseId}, ${s.state.runs} run(s), ${s.state.dbs} database(s)`);
  }
  log(lines.join('\n'));
  return result;
}

/**
 * The `--sync` verb. `ctx.apply` is index.js's own `runMigrate` (a callback, never a require, so the two
 * modules cannot form a cycle); `ctx.log` its sink.
 */
async function runSyncVerb(ctx) {
  const { options, fsImpl, result, brand, homedir } = ctx;
  const log = typeof ctx.log === 'function' ? ctx.log : () => {};
  result.options = { json: options.json === true };
  result.sync = { stage: null, run: null, phases: {}, dbs: [], files: null, equal: null, sourceLiveWrites: null, disk: null };

  const resolved = resolveLegacyHome({ from: options.from, brand, fs: fsImpl });
  if (!resolved.ok) return refuse(result, log, resolved.reason);
  const sourceRoot = resolved.root;
  if (!options.stage) return refuse(result, log, '--sync needs --stage <dir>: the directory it writes (and its state) to');
  const stage = path.resolve(String(options.stage));
  const realHome = path.resolve(homedir);
  const memdaHome = path.join(realHome, brand.current.homeDirName);

  // The guard (rehearse.js's), before anything is created: a refusal here has written nothing.
  if (isFsRoot(stage)) return refuse(result, log, `the sync stage must not be a filesystem root: ${stage}`);
  if (inside(stage, realHome)) return refuse(result, log, `refusing: the sync stage ${stage} contains your HOME; it must be a directory outside every live home`);
  if (inside(stage, sourceRoot) || inside(sourceRoot, stage)) {
    return refuse(result, log, `refusing: the sync stage ${stage} and the home being read (${sourceRoot}) are inside one another`);
  }
  if (inside(memdaHome, stage)) return refuse(result, log, `refusing: the sync stage ${stage} is inside ${memdaHome}`);
  if (fsImpl.existsSync(stage) && !fsImpl.statSync(stage).isDirectory()) return refuse(result, log, `the sync stage is not a directory: ${stage}`);
  fsImpl.mkdirSync(stage, { recursive: true, mode: PRIVATE_DIR });

  // One pass takes and releases the stage's own lock, so a `--until-idle` loop never holds it while it
  // waits between passes: a second operator's run can take the stage between this loop's passes.
  const runPass = async () => {
    const lock = acquireSyncLock(stage, { fs: fsImpl });
    result.sync.lock = lock;
    if (!lock.acquired) {
      return refuse(result, log, `another sync is running on ${stage} (pid ${lock.holder && lock.holder.pid}); it must finish or die first`);
    }
    try {
      return await runSyncLocked({ ctx, stage, sourceRoot, realHome, log });
    } finally {
      releaseSyncLock(stage, fsImpl);
    }
  };
  // `--until-idle` runs passes back to back until two in a row report nothing to sync. The
  // `sleep` seam (`options.sleep`) keeps a test's waits off the wall clock.
  const out = options.untilIdle === true
    ? await runUntilIdle({ runPass, sleep: options.sleep, intervalS: options.intervalS, maxPasses: options.maxPasses })
    : await runPass();
  emit(out, log);
  return out;
}

// The file step's crash checkpoint. A run killed mid-copy has written no state.json, so `prev` is
// null; the checkpoint (`<stage>/files-checkpoint.jsonl`) is the resumable prefix its file step left.
// Read it back (a torn final line is dropped and counted) and merge its records OVER any state.json
// records -- checkpoint records win, because they are the newer, this-run view. Each record is trusted
// only if its staged destination is still there with the recorded type/size (state.js
// `readFileCheckpoint`); everything else is re-copied. Returns the merged `prevFiles` and the checkpoint
// path the run's file applier appends to, and stamps the receipt summary onto `result.sync.checkpoint`.
function readResumedFiles({ stage, prev, runTargetRoot, fsImpl, result }) {
  const checkpointFile = fileCheckpointPath(stage);
  const checkpoint = readFileCheckpoint(checkpointFile, { stagedRoot: runTargetRoot, fsImpl });
  const checkpointRecords = checkpoint.records;
  const hasCheckpoint = Object.keys(checkpointRecords).length > 0;
  const prevFileState = prev ? prev.files : null; // the file-state object ({ schema, srcRoot, ..., files })
  let prevFiles = null;
  if (prevFileState || hasCheckpoint) {
    prevFiles = { ...(prevFileState || {}), files: { ...((prevFileState && prevFileState.files) || {}), ...checkpointRecords } };
  }
  result.sync.checkpoint = { read: Object.keys(checkpointRecords).length, torn: checkpoint.torn, invalid: checkpoint.invalid };
  return { prevFiles, checkpointFile };
}

// What the checkpoint wrote, and the top-level leftovers no plan entry named (counts and names
// only, never removed). Read by the receipt; `fileHolder` is null only when a caller injected its own
// file applier, in which case neither side file exists for this run.
function recordFileSidecars(result, fileHolder) {
  result.sync.checkpoint = { ...(result.sync.checkpoint || {}), wrote: (fileHolder.checkpoint && fileHolder.checkpoint.wrote) || 0 };
  result.sync.leftovers = (fileHolder.leftovers && fileHolder.leftovers.count) ? fileHolder.leftovers : null;
}

// A pass that moved nothing writes nothing to the target and promotes no new base; its own
// bookkeeping goes back exactly as the previous pass left it (`converge.js`). A converged pass commits its
// own state.json (carrying the checkpoint's records), so the checkpoint must not outlive it (see
// `writeState` in the clean-run case below).
async function finishConverged(args) {
  const out = await convergedResult(args);
  clearFileCheckpoint(args.stage, args.fsImpl);
  return out;
}

async function runSyncLocked({ ctx, stage, sourceRoot, log }) {
  const { options, fsImpl, result, now, brand, homedir, apply } = ctx;
  const finalMode = options.final === true;
  const startedAt = now();
  // The low-disk floor: `--min-free-gb` (default 150 GiB). `statfs` is a test seam; on a
  // real run it is fs.statfsSync. Free space is sampled at the sync verb's own phase boundaries.
  const minFreeGb = Number.isFinite(options.minFreeGb) ? options.minFreeGb : DEFAULT_MIN_FREE_GB;
  const floorBytes = Math.max(0, Math.round(minFreeGb * GIB));
  const statfs = typeof options.statfs === 'function' ? options.statfs : (p) => fsImpl.statfsSync(p);
  const pipelineFloorBytes = makePipelineFloorBytes({ options, stage, fsImpl, statfs });
  const diskSamples = [];
  const sampleFree = (label) => {
    const free = freeBytes(stage, statfs);
    if (free !== null) diskSamples.push({ at: label, freeBytes: free });
    return free;
  };
  const diskNow = () => diskSummary(stage, fsImpl, diskSamples, floorBytes);
  // One refusal tail for every low-disk stop: push the line, mark the result, write the receipt, stop.
  const refusePass = async (message) => {
    result.refusals.push(message);
    result.exitCode = 1;
    result.ok = false;
    result.sync.disk = diskNow();
    result.sync.receipt = await writeReceipt({ stage, runsDir, runId, startedAt, result, fsImpl, now, equal: null });
    return result;
  };
  // The low_disk line for a boundary already below the floor, or null when there is room.
  const lowStop = (free) => (free === null || free >= floorBytes ? null : lowDiskMessage(free, floorBytes));
  const prev = readState(stage, fsImpl);
  const runs = (prev && prev.runs ? prev.runs : 0) + 1;
  const runId = `${runs}-${String(startedAt).replace(/[^0-9A-Za-z]/g, '')}`;
  const runsDir = path.join(stage, 'runs', runId);
  const baseDir = path.join(stage, 'base');
  const targetDir = path.join(stage, 'target');
  // The run's own directory first, so the phase-boundary refusal below still leaves a receipt behind.
  fsImpl.mkdirSync(runsDir, { recursive: true, mode: PRIVATE_DIR });
  result.sync.stage = stage;
  result.sync.run = runId;
  // Phase boundary 0: the START sample, taken BEFORE the snapshot phase. A stage whose
  // filesystem is ALREADY below the floor is refused here -- before a byte of base.next is written --
  // with the same low_disk message. runsDir exists, so the receipt is written; nothing else is (no
  // base.next, no work, no target). The database run is never skipped silently: nothing was started.
  const startFree = sampleFree('start');
  const startStop = lowStop(startFree);
  if (startStop) return refusePass(startStop);
  const earlyStop = earlyStageRefusal({ finalMode, startFree, sourceRoot, fsImpl, floorBytes, pipelineFloorBytes });
  if (earlyStop) return refusePass(earlyStop);

  const runTargetRoot = path.join(targetDir, brand.current.homeDirName);
  // Everything this run stages -- the private copies `stageSource` makes, its SQLite temp files, the
  // clash lists -- lives under <stage>/work, NEVER under the real HOME. Without this the run would
  // stage in `<HOME>/.migrate-stage-<pid>` (the data-copy behaviour) and a killed sync would leave a
  // directory in the owner's home, breaking the verb's one promise: writes only under --stage.
  const workDir = path.join(stage, 'work');
  fsImpl.mkdirSync(workDir, { recursive: true, mode: PRIVATE_DIR });
  // The previous run finished ONLY if its journal says `done`. An unfinished journal means the target may
  // already hold committed deltas for this run's base (`<stage>/target-ahead.json` names them too, when the
  // failure was graceful): those databases are re-rendered whole, never delta-replayed.
  const priorJournal = readJournal(runTargetRoot, fsImpl);
  const priorAhead = readTargetAhead(stage, fsImpl);
  const replay = {
    forceAll: Boolean(priorJournal) && !isStepDone(priorJournal, 'done'),
    files: new Set((priorAhead && priorAhead.dbs) || []),
  };
  result.sync.replay = { forceAll: replay.forceAll, files: [...replay.files] };
  // A FRESH journal, manifest and run record per run: move the previous run's own bookkeeping aside (into
  // this run's runs/<id>/), so a `done` journal never makes this run skip its steps. A converged pass
  // puts them back byte for byte, leaving the target exactly as it found it.
  const bookkeeping = stashTargetBookkeeping({ targetRoot: runTargetRoot, runsDir, fsImpl });

  // Phase 1: snapshot every source DB the census lists (the pipeline's own plan drives the resolver).
  const resolver = makeSnapshotResolver({ stage, sourceRoot, fsImpl, finalMode, vacuumInto: options.snapshotVacuum, now });
  const dbHolder = { dbs: [] };
  const fileHolder = { state: null, counts: null, ms: 0 };
  // The file step's crash checkpoint (read back and merged by `readResumedFiles`).
  const { prevFiles, checkpointFile } = readResumedFiles({ stage, prev, runTargetRoot, fsImpl, result });

  // `options.dbMigrator` / `options.fileApplier` are TEST SEAMS: a caller may stand in for either, the
  // same way the pipeline's own seams let a rehearsal inject them (`options.syncCrash` is the same idea).
  // The run's own plan and maps, handed over by index.js (`onPlan`): `--check-equal`'s file proof walks
  // THIS plan against the staged tree, so it never has to re-plan the source.
  const runPlan = { current: null };
  // The databases the operator named for a WHOLE render when a page pass proves they changed
  // (`--render-whole`). Empty unless the flag was given, so the run is identical without it.
  const renderWhole = new Set(Array.isArray(options.renderWhole) ? options.renderWhole : []);
  const seams = {
    stagedTarget: targetDir,
    dbSourceOverride: (entry) => resolver.resolve(entry),
    dbMigrator: options.dbMigrator || makeDbMigrator({ baseDir, resolver, stagingDir: workDir, fsImpl, holder: dbHolder, replay, renderWhole, syncDb: options.syncDb, readsInPlace: readsInPlacePredicate(baseDir) }),
    fileApplier: options.fileApplier || makeSyncFileApplier({ prev: prevFiles, holder: fileHolder, checkpoint: { file: checkpointFile }, sweep: prev == null }),
    onPlan: (planned) => { runPlan.current = planned; },
  };

  // Delta checks are ON only when this run diffs against a base that carries the page artifacts
  // (run.js's `baseArtifactsComplete`) and `--full-checks` was not asked for. A `--final` pass takes no
  // snapshot of its own and reads the stopped source in place, so it keeps the full path. The choice is
  // recorded on the receipt (`checks: 'delta'|'full'`) and gates the delta verify in verify-dbs.
  const deltaChecks = !finalMode && options.fullChecks !== true && baseArtifactsComplete({ prev, baseDir, fsImpl });
  result.sync.checks = deltaChecks ? 'delta' : 'full';

  const runOnce = (extra) => apply({
    from: sourceRoot,
    home: homedir,
    sandbox: true,
    brand,
    manifests: options.manifests,
    legacySource: options.legacySource,
    brainSource: options.brainSource,
    unitPath: options.unitPath,
    plistPath: options.plistPath,
    envFiles: options.envFiles,
    port: options.port,
    stagingDir: workDir,
    // The run's OWN fs seam, forwarded into the pipeline it drives: without this the sync
    // runner stages on one filesystem and its inner apply on another, so a test that injects `fs` could
    // not observe -- or prove -- what the census and the steps actually read. Identical in production,
    // where `fsImpl` is index.js's own `options.fs || fs`.
    fs: fsImpl,
    // The named floor reaches the pipeline's pre-check too; `statfs` is NOT forwarded (it reads the real box).
    diskFloorBytes: pipelineFloorBytes(),
    // The SAME staged-vs-in-place rule as the migrator, for the pipeline's own pre-check.
    readsInPlace: readsInPlacePredicate(baseDir),
    now,
    log: () => {},
    ...seams,
    ...extra,
  });

  const snapStart = now();
  const applied = await runOnce({ deltaChecks });
  // The pipeline run's own verify verdict rides the sync result the way it rides every other verb's
  // result: the receipt's `verify` block and the seal both read it (`applied.verify`, index.js's
  // verify-dbs step). Without it both silently report "no verify at all".
  result.verify = (applied && applied.verify) || null;
  const snapEnd = now();
  result.sync.phases = phasesWithSnapshot(applied && (applied.runSteps || applied.steps), startedAt, snapEnd, snapshotPhase(resolver.taken, resolver.at || snapStart));
  result.sync.dbs = dbHolder.dbs;
  result.sync.files = fileHolder.counts;
  recordFileSidecars(result, fileHolder);
  // The source is live during a sync, so the databases are read only through snapshots. Report what
  // changed under the run; `--final` is the quiesced pass and REFUSES on any change.
  const live = liveSourceWrites(resolver.taken, fsImpl);
  result.sync.sourceLiveWrites = { count: live.length, dbs: live };
  if (!applied || applied.ok !== true) {
    result.refusals.push(...((applied && applied.refusals) || ['the sync run did not complete']));
    result.exitCode = applied && applied.exitCode ? applied.exitCode : 1;
    result.ok = false;
    // A failed run leaves base/ and target/ as the last good pair and `state.json` BYTE-IDENTICAL to what
    // the previous successful run wrote: the databases the failed run touched are recorded in the side file
    // `<stage>/target-ahead.json` instead, so the next run knows which targets already hold committed
    // deltas and re-renders them whole.
    if (prev) {
      const ahead = [...new Set([...replay.files, ...dbHolder.dbs.map((d) => d.file)])];
      writeTargetAhead(stage, { dbs: ahead, lastRun: { id: runId, at: startedAt, failed: true }, at: now() }, fsImpl);
    }
    result.sync.disk = diskNow();
    result.sync.receipt = await writeReceipt({ stage, runsDir, runId, startedAt, result, fsImpl, now, equal: null });
    return result;
  }
  if (finalMode && live.length) {
    refuse(result, log, `--final: the source database(s) ${live.map((l) => l.file).join(', ')} changed during the pass (size/mtime); the legacy services must be stopped for --final`);
    result.sync.disk = diskNow();
    result.sync.receipt = await writeReceipt({ stage, runsDir, runId, startedAt, result, fsImpl, now, equal: null });
    return result;
  }

  // Phase boundary: the main sync run finished. If the floor is already crossed, STOP HERE -- the run
  // refuses and never starts the `--check-equal` DB-only render (never a silent skip).
  const afterStop = lowStop(sampleFree('after-run'));
  if (afterStop) return refusePass(afterStop);

  // What this pass moved (pages, rows, files). The verdict is applied after the
  // `--check-equal` proof below, which still runs when nothing moved (it has a verdict to report).
  const delta = passDelta({ dbs: result.sync.dbs, files: result.sync.files });
  result.sync.delta = delta;
  result.sync.nothingToSync = false;

  // The state this run would commit, built BEFORE the proof: `--check-equal`'s file proof reads the
  // per-source-path records (`files`) the sync wrote from it, so a live race can be told from a
  // difference. Nothing is written to the stage until the run is known good (below).
  // The seal reads the verify verdict off the PIPELINE run's own result (`applied.verify`,
  // index.js's runVerifyDbsStep), not off this sync result, which never carries one -- reading
  // `result.verify` here would silently never seal. A green pass seals (or re-stamps) the base it just
  // promoted; a red one clears the seal (`nextState`).
  const state = nextState({ prev, resolver, holder: dbHolder, fileState: fileHolder.state, at: startedAt, finalMode, checks: deltaChecks ? 'delta' : 'full', verifyOk: Boolean(applied.verify && applied.verify.ok) });

  // `--check-equal`: the LOW-DISK equality proof. It lives in its own function, `runCheckEqual`,
  // because `runSyncLocked` was over its own-lines budget -- the proof renders ONLY the databases (a
  // from-scratch `migrateDb` render per database into <stage>/full/<home>) and proves the file side against
  // the CURRENT source with `proveFiles` (file-proof.js), node by node, with no second copy of the tree. A
  // non-null `refusal` means the run is already refused and its receipt written, so this run stops here.
  let equal = null;
  if (options.checkEqual === true) {
    const proof = await runCheckEqual({ ctx, stage, sourceRoot, runTargetRoot, workDir, runPlan, resolver, state, runsDir, runId, startedAt, sampleFree, floorBytes, diskNow });
    if (proof.refusal) return result;
    equal = proof.equal;
  }

  // A pass that moved nothing writes nothing to the target and promotes no new base; its own
  // bookkeeping goes back exactly as the previous pass left it (`converge.js`). A `--final` pass never
  // converges: it reads the stopped source in place and takes no snapshot, so its page set is unknown.
  if (!finalMode && nothingToSync(delta)) {
    return finishConverged({ stage, prev, fileState: fileHolder.state, bookkeeping, fsImpl, at: startedAt, result, runsDir, runId, now, equal, writeReceipt, diskNow });
  }

  // Success: base.next -> base (drop the old base), then write state.json, then the receipt.
  const baseNextDir = path.join(stage, 'base.next');
  // `--final` took no snapshot, so `base/` must survive untouched (its id and the per-DB base paths are
  // what `--from-staged` diffs against on the switch day).
  if (!finalMode) {
    // removeTree, not rmSync: `base/` is the snapshot tree this run built, and a snapshot namespace that
    // ever carries a trimmed directory must not make the drop fail on a child of an r-x directory
    // (fs-writable.js walks the tree adding owner write first, never following a symlink).
    removeTree(baseDir, fsImpl);
    if (fsImpl.existsSync(baseNextDir)) renameAtomic(baseNextDir, baseDir, fsImpl);
  }
  // Success replayed every delta, so the failed-run residue (if any) is gone.
  clearTargetAhead(stage, fsImpl);
  // The base directory's own id, written with (and inside) the base it identifies: `--from-staged` refuses
  // unless it agrees with `state.json`'s `baseId`, so the two can never be paired across different runs.
  writeBaseId(stage, state.baseId, fsImpl);
  writeState(stage, state, fsImpl);
  // state.json now holds every record the checkpoint held, so the checkpoint is spent. Removing it
  // here (AFTER a successful writeState) guarantees it can never outlive the state that supersedes it.
  clearFileCheckpoint(stage, fsImpl);
  result.sync.state = { baseId: state.baseId, runs: state.runs, dbs: Object.keys(state.dbs).length };
  result.sync.disk = diskNow();
  result.sync.receipt = await writeReceipt({ stage, runsDir, runId, startedAt, result, fsImpl, now, equal });
  result.ok = true;
  result.exitCode = 0;
  void log; void finalMode;
  return result;
}

/**
 * `--check-equal`: the LOW-DISK equality proof, split out of `runSyncLocked` (that function was
 * over its own-lines budget). It renders ONLY the databases -- the engine's own `migrateDb` per database,
 * from this run's own `base.next` snapshots, into <stage>/full/<home> -- and proves the file side against
 * the CURRENT source with `proveFiles` (file-proof.js), node by node, with no second copy of the tree.
 *
 * Returns `{ equal, refusal }`. A non-null `refusal` means the run must STOP: the refusal is already in
 * `result.refusals`, `result.exitCode`/`result.ok` are set and the receipt is written (with `equal: null`),
 * so the equality proof is never skipped silently. On success `equal` is the proof object the caller
 * writes into the run's own receipt.
 */
async function runCheckEqual({ ctx, stage, sourceRoot, runTargetRoot, workDir, runPlan, resolver, state, runsDir, runId, startedAt, sampleFree, floorBytes, diskNow }) {
  const { options, fsImpl, result, now, brand, homedir, apply } = ctx;
  const fullDir = path.join(stage, 'full');
  const fullRoot = path.join(fullDir, brand.current.homeDirName);
  // Every refusal in here takes the same exit: record it, refuse the run, keep the receipt (the proof is
  // never skipped silently) and tell the caller to stop.
  const refuseProof = async (reason) => {
    result.refusals.push(reason);
    result.exitCode = 1;
    result.ok = false;
    result.sync.disk = diskNow();
    result.sync.receipt = await writeReceipt({ stage, runsDir, runId, startedAt, result, fsImpl, now, equal: null });
    return { equal: null, refusal: reason };
  };

  removeTree(fullDir, fsImpl); // a database render can hold a trimmed directory: see fs-writable.js
  if (!runPlan.current) {
    return refuseProof('check-equal: the run did not hand its plan over (index.js `onPlan`), so the file proof cannot run');
  }
  // Phase boundary, BEFORE the DB-only render starts: the render's own bytes are the sum of the base.next
  // snapshots it re-renders. If starting it would cross the floor, refuse here -- the equality proof is
  // never skipped silently.
  const estimate = dirBytes(path.join(stage, 'base.next'), fsImpl);
  const free = sampleFree('before-db-run');
  if (free !== null && (free < floorBytes || free - estimate < floorBytes)) {
    return refuseProof(lowDiskMessage(free, floorBytes));
  }
  // The DB-only reference run: the same pipeline, the same seams, but the engine's own `migrateDb` per
  // database and a file applier that writes NOTHING. `dbOnlyTarget` skips verify-files for this run only
  // (the empty applier reaches no source file, so its file accounting would refuse) and skips the `done`
  // step's `<home>/migrated-from.json`; both are run-record bookkeeping the incremental target has its own
  // copy of, and neither is file-step data.
  const full = await apply({
    from: sourceRoot, home: homedir, sandbox: true, brand, manifests: options.manifests,
    legacySource: options.legacySource, brainSource: options.brainSource, unitPath: options.unitPath,
    plistPath: options.plistPath, envFiles: options.envFiles, port: options.port, stagingDir: workDir,
    now, log: () => {},
    stagedTarget: fullDir, dbSourceOverride: (entry) => resolver.resolve(entry),
    dbMigrator: engine.migrateDb,
    fileApplier: noFileApplier,
    dbOnlyTarget: true,
  });
  if (!full || full.ok !== true) {
    return refuseProof(`check-equal: the reference database render did not complete: ${((full && full.refusals) || []).slice(0, 5).join('; ') || 'no reason reported'}`);
  }
  // Pin the migrator's own run-record cell in both proof trees before comparing (see above).
  const normalized = [...normalizeBrandMarkers(fullRoot, fsImpl), ...normalizeBrandMarkers(runTargetRoot, fsImpl)];
  result.sync.normalized = normalized;
  // The databases: `checkEqual` narrowed to THIS run's own database list. Every non-DB file is out of
  // scope for this call (its `files` verdict is discarded) -- `proveFiles` owns them.
  const dbFiles = planDbFiles(runPlan.current.plan);
  const dbCmp = checkEqual({
    a: fullRoot, b: runTargetRoot, dbFiles: dbFiles.length ? dbFiles : null,
    excludeRel: ['migrate/**', 'migrated-from.json', '**/clean-shutdown.marker'],
  });
  const dbs = {
    equal: dbCmp.dbs.every((d) => d.equal),
    checked: dbCmp.dbs.length,
    differ: dbCmp.dbs.filter((d) => !d.equal).map((d) => `${d.file}${d.schemaEqual ? '' : ' (schema)'}`),
    ms: dbCmp.ms,
  };
  // The files: re-derived from the CURRENT source node by node, with no second copy (file-proof.js).
  const files = proveFiles({
    plan: runPlan.current.plan,
    stagedRoot: runTargetRoot,
    realTargetRoot: runPlan.current.plan.dstRoot,
    state,
    maps: runPlan.current.maps,
    fsImpl,
  });
  // The databases the summary carries: every planned DB (0/0 unless it differed). A DB is read from a
  // snapshot, so it can never be a live race -- its `live_race` is always 0.
  const dbByFile = {};
  for (const f of dbFiles) dbByFile[f] = { diff: 0, live_race: 0 };
  for (const d of dbCmp.dbs) {
    if (!dbByFile[d.file]) dbByFile[d.file] = { diff: 0, live_race: 0 };
    if (!d.equal) dbByFile[d.file].diff = 1;
  }
  const summary = equalSummary(dbByFile, files);
  // A run whose only non-equal items are DECLARED-class LIVE RACES is still equal (the source moved under
  // it); an undeclared race is a difference, so `diffTotal` is non-zero and the run is unequal.
  const equal = {
    equal: dbs.equal && files.equal && summary.diffTotal === 0,
    dbs,
    files,
    summary,
    liveRace: { count: files.liveRace.count, paths: files.liveRace.paths, byClass: files.liveRace.byClass || {} },
    mode: 'db-full+file-proof',
  };
  result.sync.equal = equal;
  sampleFree('after-db-run');
  if (equal.equal) {
    removeTree(fullDir, fsImpl); // a pass keeps no second tree (walked for owner write: fs-writable.js)
    return { equal, refusal: null };
  }
  // A difference: refuse (exit 1) and KEEP <stage>/full for the operator.
  const reason = `check-equal: the incremental target differs from a fresh database render (databases: ${dbs.differ.join(', ') || 'none'}; files: ${files.differ.length} differ, ${files.missing.length} missing, ${files.extra.length} extra, ${files.liveRace.count} live race(s), ${summary.diffTotal} diff(s))`;
  result.refusals.push(reason);
  result.exitCode = 1;
  result.ok = false;
  result.sync.disk = diskNow();
  result.sync.receipt = await writeReceipt({ stage, runsDir, runId, startedAt, result, fsImpl, now, equal });
  return { equal, refusal: reason };
}

// The receipt (counts, names and verdicts only -- never a cell value), written under <stage>/runs/<id>/.
async function writeReceipt({ stage, runsDir, runId, startedAt, result, fsImpl, now, equal }) {
  // The sessions-clash and pinned-dir-adoption blocks (counts and NAMES only, never a cell value, never a
  // transcript). Read off the file plan's own summary (`result.files.sessions`) and the engine's clash-row
  // counts (`result.sessionsIndexRows`), so `--json` and the receipt agree; a run whose plan carries
  // neither reports zeros.
  const sessions = (result.files && result.files.sessions) || null;
  const indexRows = result.sessionsIndexRows || {};
  const adopt = (result.files && result.files.pinnedDirAdopt) || null;
  const receipt = {
    schema: 1,
    run: runId,
    stage,
    startedAt,
    endedAt: now(),
    // Which verify this pass ran -- 'delta' when the base carried page artifacts and the pass
    // was not `--full-checks`, 'full' otherwise (run 0, a base with no artifacts, `--full-checks`).
    checks: result.sync.checks || 'full',
    phases: result.sync.phases,
    dbs: result.sync.dbs,
    rows: (result.sync.dbs || []).reduce((n, d) => n + (d.rows || 0), 0),
    files: result.sync.files,
    bytes: { copied: (result.sync.files && result.sync.files.bytesCopied) || 0 },
    verify: {
      dbs: result.verify ? result.verify.dbs : null,
      files: result.filesVerify ? result.filesVerify.checked : null,
    },
    sourceLiveWrites: result.sync.sourceLiveWrites,
    disk: result.sync.disk || null,
    equal: equal === null ? null : equal,
    // The sessions clash: what the consolidation moved, how the clashing names were classed, how
    // many copies it archived under the clash area, and what the ENGINE did to the rows that index a
    // transcript by its path. Counts and the archive directory name only.
    sessions: {
      moved: (sessions && sessions.moved) || 0,
      identical: (sessions && sessions.identical) || 0,
      prefix: (sessions && sessions.prefix) || 0,
      divergent: (sessions && sessions.divergent) || 0,
      archived: (sessions && sessions.archived) || 0,
      archiveDir: `${ARCHIVE_DIR_NAME}/${CLASH_ARCHIVE_DIR}`,
      divergentList: sessions && sessions.listPath ? path.basename(sessions.listPath) : null,
      indexRows: {
        folded: indexRows.folded || 0,
        rewrittenShorter: indexRows.rewrittenShorter || 0,
        refused: indexRows.refused || 0,
        redir: indexRows.redir || 0,
      },
    },
    // The pinned-dir adoption's own guard: a file born while the plan ran rides the next pass,
    // a sidecar of a decided database is folded into its snapshot, and a real hole refuses the run. The
    // 0600 list of every kind is named by its basename.
    pinnedDirAdopt: adopt ? {
      arrivedDuringPlan: adopt.arrivedDuringPlan || 0,
      sidecarsDuringPlan: adopt.sidecarsDuringPlan || 0,
      unaccounted: adopt.unaccounted || 0,
      unaccountedList: adopt.unaccountedListPath ? path.basename(adopt.unaccountedListPath) : null,
      sidecars: (adopt.totals && adopt.totals.sidecars) || 0,
      archived: (adopt.totals && adopt.totals.archived) || 0,
    } : null,
    refusals: result.refusals.slice(0, 50),
  };
  const file = path.join(runsDir, 'receipt.json');
  fsImpl.writeFileSync(file, `${JSON.stringify(receipt, null, 2)}\n`, { mode: PRIVATE_FILE });
  return { file, equal };
}

function runSyncFrom({ options = {}, fsImpl, log, result, now, brand, homedir, apply }) {
  return runSyncVerb({ options, fsImpl, log, result, now, brand, homedir, apply });
}

module.exports = {
  runSyncVerb, runSyncFrom, toMigrateShape, makeSnapshotResolver, makeDbMigrator, nextState, pageRecord,
  candidateRows, pageVerifyKeys, largestSourceDatabaseBytes, earlyLowDiskRefusal,
};
