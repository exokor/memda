'use strict';

// `create-memda migrate --apply --from-staged <stage>` -- the Monday switch.
//
// The real apply (quiesce, integrations, service) whose transform-dbs and transform-files steps are the
// `--final` sync pass into `<stage>/target`: the DB side reads the STOPPED source databases directly
// (the caller has stopped the legacy services), the file side is incremental against the stage's own
// `state.json` file state. Once verify-dbs and verify-files have passed -- and BEFORE the integrations
// step -- `<stage>/target/<home>` is moved onto `<real HOME>/<home>` with a single atomic replace, so the
// switch is atomic on one filesystem.
//
// The switch REFUSES, writing and renaming NOTHING, when:
//   1. `<real HOME>/<home>` already exists (the rename would fail, or worse, nest);
//   2. `state.json` is missing, a base snapshot it names is gone (the base the pass diffs against), or the
//      base directory's own id disagrees with `state.json`'s `baseId` (the two did not come from one run);
//   3. a `sync.lock` names a LIVE holder (a sync job is still running);
//   4. `<stage>` and HOME are on different filesystems (rename would not be atomic: `st_dev` differs);
//   5. `<stage>/target-ahead.json` records un-replayed target deltas (a failed run left committed target
//      deltas with no successful replay);
//   6. `--home` is not this machine's HOME (a real switch, never a rehearsal -- use `--sandbox` to test).
//
// Runs beside the rest of lib/migrate/, so it requires only node: builtins and siblings.

const path = require('node:path');

const engine = require('../engine');
const { syncDb } = require('./db-delta');
const { readArtifacts, changedRows } = require('./page-delta');
const { toMigrateShape, pageRecord, candidateRows, pageVerifyKeys } = require('./run');
const { readState, readSyncLock, readBaseId, readTargetAhead, renameAtomic, PRIVATE_DIR } = require('./state');
const { readJournal, writeJournal } = require('../journal');
const { makeSyncFileApplier } = require('./file-step');
const { snapshotSourceDatabase } = require('../backup');
const { removeTree } = require('../fs-writable');

// The page pass for the switch day. The new side is the STOPPED legacy source
// read in place, so a non-empty `-wal` beside it means its committed state is NOT in the main file: one
// private backup snapshot is taken under the run's own staging root (page-identical, a single file) and
// THAT is diffed. No next-base artifacts are written here -- this pass takes no snapshot, so `base/`
// stays exactly as the last live run left it. A missing artifact set, a refusal or a failure is a named
// fallback, never a failed switch: `syncDb` then runs today's whole-table diff.
function pageDeltaStaged({ baseSnap, srcPath, workDir, fsImpl }) {
  const artifacts = readArtifacts(baseSnap, fsImpl);
  if (!artifacts) return { delta: null, page: pageRecord('fallback', 'no_page_base', 0, 0, 0, 0) };
  const started = Date.now();
  try {
    let newFile = srcPath;
    let delta = null;
    try {
      delta = changedRows({ oldSnap: baseSnap, oldArtifacts: artifacts, newFile, refuseWal: true, workDir, fsImpl });
    } catch (error) {
      if (!(error && error.code === 'wal_not_empty')) throw error; // RETHROW: not the case below
      newFile = path.join(workDir, 'src-snapshot', path.basename(srcPath));
      fsImpl.mkdirSync(path.dirname(newFile), { recursive: true, mode: PRIVATE_DIR });
      fsImpl.rmSync(newFile, { force: true });
      snapshotSourceDatabase(srcPath, newFile, fsImpl, { method: 'backup' });
      delta = changedRows({ oldSnap: baseSnap, oldArtifacts: artifacts, newFile, refuseWal: true, workDir, fsImpl });
    }
    if (delta.mode !== 'page') return { delta: null, page: pageRecord('fallback', delta.reason, delta.pagesTotal, delta.pagesChanged, 0, Date.now() - started) };
    return { delta, page: pageRecord('page', null, delta.pagesTotal, delta.pagesChanged, candidateRows(delta.tables), Date.now() - started) };
  } catch (error) {
    // REPORT: a page pass that cannot complete is a named fallback, never a failed switch.
    const code = (error && error.code) || (error && error.name) || 'error';
    return { delta: null, page: pageRecord('fallback', `page_failed:${code}`, 0, 0, 0, Date.now() - started) };
  }
}

function devOf(dir, fsImpl) {
  try {
    return fsImpl.statSync(dir).dev;
  } catch {
    return null; // HANDLE: a directory we cannot stat is reported by the caller, never read as "same fs"
  }
}

/**
 * Everything `--from-staged` needs, resolved BEFORE the run plans anything, so a refusal here has written
 * nothing and renamed nothing. Returns `{ ok: false, reason }`, or `{ ok: true, ... }` with the three
 * pipeline seams (`dbSourceOverride`, `dbMigrator`, `fileApplier`) and `promote`.
 */
function prepareFromStaged({ stage: stageArg, brand, fsImpl, homedir, toHome, fullChecks = false }) {
  const stage = path.resolve(String(stageArg));
  const homeName = brand.current.homeDirName;
  const stagedParent = path.join(stage, 'target');
  const stagedRoot = path.join(stagedParent, homeName);
  const realHome = path.resolve(homedir);
  const realTargetRoot = path.join(realHome, homeName);
  const fail = (reason) => ({ ok: false, reason, stage, targetRoot: stagedRoot, sourceRoot: null });

  if (path.resolve(toHome) !== realHome) {
    return fail(`--apply --from-staged changes this machine, so --home must be your HOME (${realHome}); use --sandbox to test`);
  }
  // (1) the real target must not exist.
  if (fsImpl.existsSync(realTargetRoot)) {
    return fail(`refusing: ${realTargetRoot} already exists; a staged target is renamed into a home that has none (move it aside first)`);
  }
  // (2) state.json and the base snapshots it names must be present.
  const state = readState(stage, fsImpl);
  if (!state) return fail(`refusing: no sync state at ${stage}/state.json; run \`migrate --sync --stage ${stage}\` first`);
  const baseDir = path.join(stage, 'base');
  for (const [file, rec] of Object.entries(state.dbs || {})) {
    if (!rec || !rec.baseSnap) continue;
    const p = path.join(baseDir, ...String(rec.baseSnap).split('/'));
    if (!fsImpl.existsSync(p)) return fail(`refusing: the staged base snapshot for ${file} is missing (${p}); re-run the sync`);
  }
  // (2b) the state and the base directory must be the same run's: `state.json`'s `baseId` is the id the
  // base directory recorded for itself when it was promoted.
  const baseIdOnDisk = readBaseId(stage, fsImpl);
  if (!state.baseId || baseIdOnDisk !== state.baseId) {
    return fail(`refusing: ${stage}/state.json names baseId ${JSON.stringify(state.baseId)} but the base directory says ${JSON.stringify(baseIdOnDisk)}; re-run \`migrate --sync --stage ${stage}\``);
  }
  if (!fsImpl.existsSync(stagedRoot)) return fail(`refusing: no staged target at ${stagedRoot}; run \`migrate --sync --stage ${stage}\` first`);
  // (3) no live sync job.
  const holder = readSyncLock(stage, { fs: fsImpl });
  if (holder) return fail(`refusing: a sync is live on ${stage} (pid ${holder.pid}); let it finish first`);
  // (4) the rename must be atomic: same filesystem.
  const stageDev = devOf(stage, fsImpl);
  const homeDev = devOf(realHome, fsImpl);
  if (stageDev === null || homeDev === null || stageDev !== homeDev) {
    return fail(`refusing: ${stage} and ${realHome} are on different filesystems; the switch renames, so they must share one`);
  }
  // (5) no un-replayed target deltas from a failed run. The residue lives in its own file, never in
  // state.json (which stays byte-identical across a failure).
  const ahead = readTargetAhead(stage, fsImpl);
  if (ahead && ahead.dbs.length) {
    return fail(`refusing: target-ahead records targetAhead ${ahead.dbs.join(', ')}; re-run \`migrate --sync --stage ${stage}\` to replay them first`);
  }

  // The three seams. `--final`: no snapshot -- the DB side reads the STOPPED source directly, and the
  // run refuses unless every source database's (size, mtime) is unchanged across the pass.
  // Delta checks are ON only when EVERY staged base snapshot carries its page artifacts (the
  // page pass needs them) and `--full-checks` was not asked for. A stage from a base without artifacts
  // keeps today's full verify, exactly as a run 0 does.
  const artifactFiles = Object.keys(state.dbs || {});
  const deltaChecks = artifactFiles.length > 0 && artifactFiles.every((file) => {
    const rec = state.dbs[file];
    if (!rec || !rec.baseSnap) return false;
    const snap = path.join(baseDir, ...String(rec.baseSnap).split('/'));
    if (!fsImpl.existsSync(snap)) return false;
    try { return readArtifacts(snap, fsImpl) !== null; } catch { return false; } // HANDLE: unreadable artifacts = not a page base
  });
  const fingerprints = new Map();
  // The stopped legacy source is the read-only rollback copy: it is NEVER opened by SQLite, because a
  // read-only open of a WAL database still writes its `-shm` beside it and a checkpoint must never run
  // on the rollback copy. A source left with a non-empty `-wal` (its process was SIGKILLed, or a reader
  // was still attached at quiesce) therefore cannot be read in place at all: `immutable=1` IGNORES the
  // `-wal`, so an in-place read of the main file silently drops every row the `-wal` carries. For such a
  // source a private copy of the main file AND its `-wal` (never its `-shm`) is snapshotted -- one
  // consistent file, no sidecar -- and THAT is the path every later reader (plan, census, migrate,
  // verify) is handed. The copy dir is transient; the whole `final-src` tree is removed when the run
  // ends (and swept at the start of a later run, for a crash that left it behind).
  const finalSrcRoot = path.join(stage, 'work', 'final-src');
  const cleanupFinalSrc = () => removeTree(finalSrcRoot, fsImpl);
  cleanupFinalSrc();
  const finalSources = new Map(); // entry.src -> the single-file snapshot that stands in for it
  const walBytesByPath = new Map(); // snapshot path -> the `-wal` byte count it folded in
  let finalSrcSeq = 0;
  const snapshotFinalSource = (src) => {
    finalSrcSeq += 1;
    const copyDir = path.join(finalSrcRoot, String(finalSrcSeq));
    fsImpl.mkdirSync(copyDir, { recursive: true, mode: PRIVATE_DIR });
    const copy = path.join(copyDir, path.basename(src));
    // The same staging rule `withStagedSource` (nested-sqlite.js) writes: db + `-wal`, never the `-shm`.
    // COPYFILE_FICLONE where the filesystem can reflink, an ordinary copy where it cannot.
    const clone = fsImpl.constants && fsImpl.constants.COPYFILE_FICLONE;
    fsImpl.copyFileSync(src, copy, clone);
    fsImpl.copyFileSync(`${src}-wal`, `${copy}-wal`, clone);
    // Fold the copied `-wal` into the PRIVATE copy itself: a checkpoint on the copy (never on the source)
    // leaves one file holding every committed row, so the transient disk is ONE copy of the database,
    // not a copy plus a second full backup of it (core.db can be tens of GB, and ext4 cannot reflink).
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(copy);
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
      db.close(); // the last connection's clean close removes the copy's own `-wal`/`-shm`
    }
    let leftWal = 0;
    try { leftWal = fsImpl.statSync(`${copy}-wal`).size; } catch { leftWal = 0; /* expected: a clean close removed it */ }
    if (leftWal > 0) throw new Error(`final-pass source snapshot kept a ${leftWal}-byte -wal after its checkpoint`);
    return copy;
  };
  const dbSourceOverride = (entry) => {
    if (!fingerprints.has(entry.src)) {
      let st;
      try { st = fsImpl.statSync(entry.src); } catch { st = null; }
      fingerprints.set(entry.src, st ? { size: st.size, mtimeMs: st.mtimeMs } : null);
    }
    if (finalSources.has(entry.src)) return finalSources.get(entry.src);
    let walSize = 0;
    try { walSize = fsImpl.statSync(`${entry.src}-wal`).size; } catch { walSize = 0; }
    if (walSize <= 0) return entry.src;
    let dest;
    try {
      dest = snapshotFinalSource(entry.src);
    } catch (error) {
      cleanupFinalSrc();
      throw error; // RETHROW: a source this run cannot snapshot is a run failure; its scratch goes with it
    }
    finalSources.set(entry.src, dest);
    walBytesByPath.set(dest, walSize);
    return dest;
  };
  const holderDb = { dbs: [] };
  const fileHolder = { state: null, counts: null, ms: 0 };
  const pageWork = path.join(stage, 'work', 'page-delta');
  // The `-wal` bytes folded into this database's snapshot, if any: a COUNT only, never a value.
  const walNote = (srcPath) => {
    const bytes = walBytesByPath.get(srcPath);
    return bytes ? { sourceWal: { bytes } } : {};
  };
  const migrateOne = (args) => {
    const rec = state.dbs && state.dbs[args.dbFile];
    const baseSnap = rec && rec.baseSnap ? path.join(baseDir, ...String(rec.baseSnap).split('/')) : null;
    if (baseSnap && fsImpl.existsSync(baseSnap) && fsImpl.existsSync(args.dstPath)) {
      // The page delta for this database, new side = the stopped source (`dbSourceOverride` has
      // already replaced a `-wal`-bearing source with a single-file snapshot, so this path has no -wal).
      // Absent artifacts, a refusal or a failure => today's path.
      const pages = pageDeltaStaged({ baseSnap, srcPath: args.srcPath, workDir: pageWork, fsImpl });
      let r = null;
      try {
        r = syncDb({
          oldSnap: baseSnap, newSnap: args.srcPath, targetDb: args.dstPath, dbFile: args.dbFile,
          classes: args.classes, maps: args.maps, kvCollision: args.kvCollision, clash: args.clash,
          uniqueKeys: args.uniqueKeys, stagingDir: path.join(stage, 'work'),
          immutable: true, // the stopped legacy source: opened mode=ro&immutable=1, so no -wal/-shm appears beside it
          candidates: pages.delta ? pages.delta.tables : null,
        });
      } catch (error) {
        // A failure of the row-scoped FOREIGN-KEY proof is a REFUSAL, never a
        // fallback. `runRowChecks` runs INSIDE the apply transaction, so a failure has already ROLLED the
        // database back with nothing applied; re-rendering it whole here would silently accept a database
        // whose rows this pass wrote dangle (a parent delete or key move that orphans a child), turning a
        // corrupt switch into a green one. The error text is row-checks.js's own
        // (`foreign_key_check failed on <db> (<table>)`, no cell value) and the run ends on migrate's
        // refusal exit code with the stage untouched -- the switch never promotes, so the home is not
        // switched. Every OTHER failure keeps the full-render fallback below.
        if (/^foreign_key_check failed on /.test(String((error && error.message) || ''))) {
          throw new engine.MigrateRefusal('foreign_key', error.message);
        }
        // Any doubt falls back to a FULL engine run for this database, never a skip.
        r = { mode: 'full', reason: `sync_failed:${(error && error.message) || error}`, tables: {}, ftsRebuilt: [], crossRow: [], ms: 0 };
      }
      if (r.mode === 'incremental') {
        const shape = toMigrateShape(r);
        // The verify keys ride the migrator's result. `inPlace: false`: the source here is
        // the STOPPED real home, so the window verify opens it read-only and lock-free (immutable=1), never
        // a plain open (which would write a `-shm` beside the real source).
        shape.page = pageVerifyKeys({ delta: pages.delta, closure: r.closure, inPlace: false });
        // The integrity check left the apply transaction, so the tables it named are recorded
        // here and NOT proved now; a follow-up step makes the finalize step run integrityCheck over them.
        // `rel` is the database's path RELATIVE to the staged root, so the post-switch
        // integrity step can find the file after the whole staged tree is renamed onto the real home
        // (`promote` maps it back under `realTargetRoot`).
        holderDb.dbs.push({ file: args.dbFile, mode: 'incremental', reason: r.reason, tables: r.tables, integrityDeferred: (r.checks && r.checks.integrityDeferred) || [], rel: path.relative(stagedRoot, args.dstPath), ms: r.ms, page: pages.page, ...walNote(args.srcPath) });
        return shape;
      }
      holderDb.dbs.push({ file: args.dbFile, mode: 'full', reason: r.reason, ms: r.ms, page: pages.page, ...walNote(args.srcPath) });
      return engine.migrateDb(args);
    }
    holderDb.dbs.push({ file: args.dbFile, mode: 'full', reason: 'no_base', ms: 0, page: null, ...walNote(args.srcPath) });
    return engine.migrateDb(args);
  };
  // The page scratch is per-database (see run.js:makeDbMigrator): removed on every path, so the switch
  // leaves <stage>/work exactly as it found it, apart from what the stage already names. The final-pass
  // source snapshots must outlive transform-dbs (verify reads them), so on SUCCESS they are NOT removed
  // here -- only when transform-dbs is abandoning the run (an error on its way out). The run's own end
  // (`fileApplier`, then `promote`) removes the `final-src` tree on the remaining paths.
  const dbMigrator = (args) => {
    try {
      return migrateOne(args);
    } catch (error) {
      cleanupFinalSrc();
      throw error; // RETHROW: the run is refusing; the source snapshots go with it
    } finally {
      removeTree(pageWork, fsImpl);
    }
  };
  const fileApplierInner = makeSyncFileApplier({ prev: state.files || null, holder: fileHolder });
  // transform-files runs AFTER verify-dbs, so by the time it is called the source snapshots have been
  // read by every reader that needs them: remove them however the file step ends.
  const fileApplier = (args) => {
    try {
      return fileApplierInner(args);
    } finally {
      cleanupFinalSrc();
    }
  };

  const sourceChanged = () => {
    for (const [file, fp] of fingerprints) {
      if (!fp) return `the source database ${file} could not be read at the start of the pass`;
      let st;
      try { st = fsImpl.statSync(file); } catch { st = null; }
      if (!st) return `the source database ${file} disappeared during the pass; the source must stay stopped and in place`;
      if (st.size !== fp.size || st.mtimeMs !== fp.mtimeMs) {
        return `the source database ${file} changed during the pass (size/mtime); the legacy services must be stopped first`;
      }
    }
    return null;
  };

  // The databases this final pass migrated INCREMENTALLY, each with the path it will
  // have under the real home (the staged tree is renamed there) and the tables `syncDb` NAMED as deferred
  // A database that went through a FULL render is
  // absent on purpose: `engine.migrateDb` ran its own whole-database `integrity_check` inside that render
  // (engine.js, migrateDb), so it needs no deferred record. Empty when every database was full-rendered.
  const integrityTargets = () => holderDb.dbs
    .filter((d) => d.mode === 'incremental' && typeof d.rel === 'string' && (d.integrityDeferred || []).length)
    .map((d) => ({ file: d.file, path: path.join(realTargetRoot, d.rel), tables: d.integrityDeferred }));

  // The switch itself: called by index.js after verify-files and BEFORE the integrations step. Every
  // one of its paths (success, a refusal, a throw) ends the run's need for the source snapshots, so the
  // `final-src` tree goes with it.
  const promote = ({ targetRoot, result, journal: liveJournal }) => {
    try {
      const changed = sourceChanged();
      if (changed) return { ok: false, reason: changed };
      const live = readSyncLock(stage, { fs: fsImpl });
      if (live) return { ok: false, reason: `refusing: a sync started on ${stage} during this pass (pid ${live.pid})` };
      renameAtomic(targetRoot, realTargetRoot, fsImpl);
      // The journal moves with the tree; record the switch in it, at its new home. The caller hands in its
      // OWN in-memory journal when it has one, so the record cannot be lost to a later write of that object
      // (the run's remaining steps journal through the same object).
      const journal = liveJournal || readJournal(realTargetRoot, fsImpl);
      if (journal) {
        journal.fromStaged = { stage, baseId: state.baseId, at: new Date().toISOString(), target: realTargetRoot };
        writeJournal(realTargetRoot, journal, fsImpl);
      }
      if (result) result.fromStaged = { renamed: true, from: stagedRoot, to: realTargetRoot, baseId: state.baseId, integrity: integrityTargets() };
      return { ok: true, targetRoot: realTargetRoot, journal };
    } finally {
      cleanupFinalSrc();
    }
  };

  return {
    ok: true, stage, stagedParent, stagedRoot, realTargetRoot, state, baseId: state.baseId,
    // The run's own delta-checks choice, read by index.js.
    deltaChecks: deltaChecks && fullChecks !== true,
    dbSourceOverride, dbMigrator, fileApplier, promote,
    dbHolder: holderDb, fileHolder,
  };
}

// index.js's own early-return shape: run the switch's checks and, on a refusal, fill `result` and print
// the summary exactly as the other preflight refusals do (exit 1, nothing renamed). Returns the prepared
// switch (`ok: true`) so index.js keeps its own lines for the run, not for this refusal.
function planFromStagedRun({ options, brand, fsImpl, homedir, toHome, result, log, format }) {
  const prep = prepareFromStaged({ stage: options.fromStaged, brand, fsImpl, homedir, toHome, fullChecks: options.fullChecks === true });
  if (prep.ok) return prep;
  result.refusals.push(prep.reason);
  result.exitCode = 1;
  result.ok = false;
  result.source = { root: prep.sourceRoot || null };
  result.target = { root: prep.targetRoot || null, dataDir: null };
  if (typeof log === 'function' && typeof format === 'function') log(format(result));
  return prep;
}

module.exports = { prepareFromStaged, planFromStagedRun };
