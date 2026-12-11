'use strict';
const S = require('../state');
const fingerprintSource = require('./01-fingerprint-source');
const identityAssert = require('../../../cutover/identity-assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const DATA_DIR_NAME = 'data';



// Identity continuity: after the promote, READ the four stored fingerprints back and recompute the
// boot's formulas for the data dir the install now lives at. Only a REAL run carries (and so only a real
// run is asserted). On a mismatch the run is refused (the caller throws a StepRefusal) BEFORE the env,
// service and start steps; the result names stores and reasons only, never a fingerprint value.
function assertPromotedIdentity({ carry, targetDataDir, port, result, fsImpl }) {
  if (!carry.plan) return;
  const report = identityAssert.assertIdentityForDataDir({
    dataDir: targetDataDir, port, brainDbName: carry.plan.brainDbName, brainIdentityFileName: carry.plan.brainIdentityFileName, fs: fsImpl,
  });
  result.identityAssertion = report;
  if (report.ok) return;
  result.identityAssertionFailed = true;
  const refusal = `identity_assertion_failed: ${identityAssert.describeIdentityFailure(report)}`;
  result.refusals.push(refusal);
  throw new S.StepRefusal(refusal);
}

// The data dir the install will RUN from: on a staged run the run's own `targetDataDir` is the stage path
// (renamed away at promote), so the identity carry hashes this one instead.
const finalDataDirOf = (toHome, brand) => path.join(toHome, brand.current.homeDirName, DATA_DIR_NAME);

// `--apply --from-staged` -- the staged target becomes this home, BEFORE the integrations run
// against it. A refusal here (a source database moved, or a sync started) leaves the stage untouched.
function promoteStagedHome({ fromStaged, targetRoot, result, journal, ctx, toHome }) {
  const promoted = fromStaged.promote({ targetRoot, result, journal });
  if (!promoted.ok) { result.refusals.push(promoted.reason); throw new S.StepRefusal(promoted.reason); }
  const promotedDataDir = path.join(promoted.targetRoot, DATA_DIR_NAME);
  result.target = { root: promoted.targetRoot, dataDir: promotedDataDir };
  ctx.target = result.target;
  ctx.lay = fingerprintSource.targetLayout({ targetRoot: promoted.targetRoot, targetDataDir: promotedDataDir, home: toHome });
  return { targetRoot: promoted.targetRoot, targetDataDir: promotedDataDir };
}

// ---- the step runner -------------------------------------------------------------------------

// The run's step records in the canonical order: the head of the run (`preflight`,
// `census`) is pushed onto `result.steps` BEFORE the journal exists, and the journal then records the
// rest. Merging by name, in journal.js's `STEPS` order, makes one list of the WHOLE run -- which is what
// `result.runSteps` carries (see the `finally` in `migrateInto`); `result.steps` stays the journal's own
// list. A name recorded twice (a resumed run re-reads the journal, so its steps are recorded once by the
// runner and once by the journal) keeps the journal's later record; an unknown name keeps its position
// last. Pure: neither input list is modified.
function mergeStepRecords(head, journalSteps) {
  const byName = new Map();
  for (const step of [...(head || []), ...(journalSteps || [])]) {
    if (step && step.name) byName.set(step.name, step);
  }
  const ordered = S.STEPS.filter((name) => byName.has(name));
  const extra = [...byName.keys()].filter((name) => !S.STEPS.includes(name));
  return [...ordered, ...extra].map((name) => byName.get(name));
}

// ONE resolver call for every plan-stage reader that has to open a source database: `--sync`
// hands over its own snapshot resolver, so this answers the run's private `base.next/<rel>` copy for the
// named database (taken once and cached per database name by run.js's resolver, hence the caller's `name`
// has to be the database's own file name), and it answers the SOURCE's own path when there is no
// override (`--apply`, `--final`, `--from-staged`) or that resolver hands the source back unchanged.
// `null` means "no override at all": the reader then opens the source path it already has, exactly as it
// did before this seam existed. A raw copy of a LIVE source is torn (a rehearsal refused on a
// multi-GB live `core.db`), which is why the census, the provider-key count and the pending-work count
// all read
// through here rather than copying the source themselves.
//
// A file this home does NOT have is not a snapshot question: the resolver reads its source, so
// asking it for a database that is absent is how a sync run dies with "unable to open database file"
// instead of the reader's own "nothing to count" answer. The existence test is this caller's, and the
// reader then keeps exactly the behaviour it had before the seam (`null`).
function sourceSnapshotFor(dbSourceOverride, fsImpl, name, src) {
  if (typeof dbSourceOverride !== 'function' || !fsImpl.existsSync(src)) return null;
  return dbSourceOverride({ name, src });
}

// The census reads the SAME file the rest of the run reads -- a `base.next` snapshot
// (`--sync`) or the stopped source itself. With no override (`dbSourceOverride` null) `readSource` is
// null and census.js makes its long-standing private copy, byte-identical to before.
// `cells:false` is the page-delta SCHEMA-level census -- `censusDataDir` walks
// table_list/xinfo and the manifest classification but reads no source cell (delta mode: the cell scan
// moves to the delta D, `census.censusDelta`). The full mode is the default, so run 0 and every
// `--full-checks` pass are byte-identical to today.
function planCensus({ dataDir, classes, brand, brain, stagingDir, dbSourceOverride, fs: fsImpl, cells = true }) {
  const readSource = typeof dbSourceOverride === 'function'
    ? ({ dbFile, dbPath }) => sourceSnapshotFor(dbSourceOverride, fsImpl, dbFile, dbPath)
    : null;
  return S.censusDataDir({ dataDir, classes, brand, brain, stagingDir, readSource, cells });
}

// Page-delta mode (`options.deltaChecks`). The census runs schema-level (no source cell
// scan) and the whole-source `planDb` is NOT run: the DB migrator plans from the delta itself.
// The deferred marker keeps `result.dbs[].plan`'s shape, and `dbEntries` carries a null plan (its readers
// guard it). A `--full-checks` pass and run 0 leave deltaChecks false, so both are today's full path.
// `--sync` sets options.deltaChecks (run.js); `--from-staged` decides from its staged bases.
function deferDbPlan({ result, dbEntries, entry, target, srcPath, classes }) {
  const index = result.dbs.length;
  result.dbs.push({ file: entry.name, target, src: srcPath, plan: { deferred: 'delta' } });
  dbEntries.push({ entry, index, plan: null, classes });
}

// What a run leaves on `result` when it settles. `result.steps` is the JOURNAL's list, as
// it has always been: `preflight` and `census` ran before the journal existed (it lives inside the
// target, which is set aside and locked later), and a resumed run re-reads the journal rather than
// re-planning. `result.runSteps` is the WHOLE run, in journal.js's `STEPS` order -- the same list with
// the head of the run kept on the front. `--sync`'s receipt reads it to time its phases in the order they
// happened, so the receipt starts at `preflight` and puts `snapshot` (taken inside the census step)
// before `census`.
function settleRun(result, journal) {
  result.runSteps = mergeStepRecords(result.steps, journal.steps);
  result.steps = [...journal.steps];
  result.journal = journal;
}

// Runs one journaled step: postcondition first (a step already `done` is not redone), then `started`,
// then the work, then `done` + the journal write. A step found `started` but not `done` cleans its
// own partial output before it runs again.
function makeStepRunner({ journal, targetRoot, targetDataDir, fsImpl, now, result, crash }) {
  // `targetRoot`/`targetDataDir` may be getters. `--apply --from-staged` RENAMES the target onto
  // the real home mid-run; every journal write after that must land at the new path, and the plain case
  // is unchanged (a constant resolves the same way every call).
  const rootOf = typeof targetRoot === 'function' ? targetRoot : () => targetRoot;
  const dataDirOf = typeof targetDataDir === 'function' ? targetDataDir : () => targetDataDir;
  // A step found `started` but not `done` cleans its own partial output first. Both removed trees
  // are COPIES the run itself made -- `data/` may hold a copied r-x tree, and the top-level children
  // include `legacy-archive/`, whose content-addressed bundle trees are 0555 -- so `rm -r` is not enough
  // on POSIX (it fails on a child of an r-x directory): removeTree walks the tree adding owner write
  // first (fs-writable.js). The private `migrate/` dir (the journal this cleanup is read from) is never
  // touched, and `data/` survives the transform-files redo.
  const cleanups = {
    'transform-dbs': () => S.removeTree(dataDirOf(), fsImpl),
    'transform-files': () => {
      if (!fsImpl.existsSync(rootOf())) return;
      for (const name of fsImpl.readdirSync(rootOf())) {
        if (name === DATA_DIR_NAME || name === S.MIGRATE_DIR_NAME) continue;
        S.removeTree(path.join(rootOf(), name), fsImpl);
      }
    },
  };

  return async function step(name, work) {
    if (S.isStepDone(journal, name)) {
      const record = journal.steps.find((entry) => entry.name === name);
      result.steps.push({ name, state: 'done', at: record.at, postcondition: record.postcondition, skipped: true });
      return { skipped: true, postcondition: record.postcondition };
    }
    if (S.stepState(journal, name) === 'started' && cleanups[name]) cleanups[name]();
    S.markStep(journal, name, 'started', { at: now() });
    S.writeJournal(rootOf(), journal, fsImpl);
    const outcome = await work();
    S.markStep(journal, name, 'done', { at: now(), postcondition: (outcome && outcome.postcondition) || null });
    S.writeJournal(rootOf(), journal, fsImpl);
    result.steps.push({ name, state: 'done', at: now(), postcondition: (outcome && outcome.postcondition) || null });
    // The crash seam: the journal says the step is done, and the process dies before the next one
    // starts. That is exactly the boundary a resume has to survive.
    if (typeof crash === 'function') crash(name);
    return outcome || {};
  };
}

// ---- the verbs and the seams that leave this process ---------------------------------------------
//
// `--status` and `--finalize` are in index-verbs.js, `--rollback` in rollback.js, and the three seams
// that leave this process (integrations, service, exec -- resolved once by `resolveRunSeams`) in
// index-options.js. This file keeps the run itself; `migrateInto` dispatches to all of them.

// ---- the transform-dbs step ---------------------------------------------------------------------
//
// Moved verbatim out of migrateInto (the function is at its own-lines cap): the step body, the
// per-database engine call and the journal records are exactly what ran inline before, with the
// locals it closed over passed in as one object. `pinTempDir` is the one addition: this is the first
// point in a real apply where the run has a directory of its own (the target data dir, created
// below), so SQLite's temp files are pinned HERE -- before the first database is written.

/**
 * @returns {{ postcondition: string }}
 */
function runTransformDbsStep({ fsImpl, targetRoot, targetDataDir, dbEntries, maps, result, journal, carry, pinTempDir, kvCollision = null, clash = null, uniqueKeys = null, dbMigrator = null }) {
  fsImpl.mkdirSync(targetRoot, { recursive: true, mode: 0o700 });
  fsImpl.chmodSync(targetRoot, 0o700);
  fsImpl.mkdirSync(targetDataDir, { recursive: true, mode: 0o700 });
  pinTempDir(targetDataDir);
  // The target exists now: a crash below is a partial write, not a clean refusal.
  result.partial = true;
  // The run's per-database writer -- `migrateDb` by default (the full engine run), or the
  // caller's incremental `syncDb` wrapper, which falls back to `migrateDb` itself on a `full` verdict.
  // Same arguments, same return shape either way.
  const migrateOne = typeof dbMigrator === 'function' ? dbMigrator : S.migrateDb;
  for (const { entry, index, classes: dbClasses } of dbEntries) {
    const dstPath = path.join(targetDataDir, maps.mapName(entry.name));
    let migrated;
    try {
      migrated = migrateOne({ srcPath: entry.src, dstPath, dbFile: entry.name, classes: dbClasses, maps, kvCollision, clash, uniqueKeys });
    } catch (error) {
      if (!(error instanceof S.MigrateRefusal)) throw error; // RETHROW: anything else is a bug, not a refusal
      result.refusals.push(error.message);
      throw new S.StepRefusal(error.message); // HANDLE: the run reports it; the journal says the step is unfinished
    }
    const tables = Object.keys(migrated.tables || {}).length;
    const rows = Object.values(migrated.tables || {}).reduce((n, table) => n + table.rows, 0);
    result.dbs[index].migrated = { tables, rows };
    // The page block the migrator returned (only for a database the page delta migrated
    // incrementally). It rides the result non-enumerably for the verify step (verify-window.js).
    S.attachPage(result, index, migrated.page);
    // The groups a `$regenerable` table dropped (counts only): the result's own block, and the
    // journal's, so a RESUMED run still reports them (the step is not re-run).
    result.dbs[index].regenerated = migrated.regenerated || [];
    result.regenerated.push(...result.dbs[index].regenerated);
  }
  // A declared soft reference in ANOTHER database -- a child
  // archived under THAT database's file name. It can only be resolved now, with every target database on
  // disk, so the pass runs here, once, after the loop. Its report rides the result for the verifier
  // (`dbVerifyItems` -> `crossDbDropsFor`), which is what makes verify account for those rows too.
  result.crossDb = S.keyCollision.applyCrossDbSoftRefs({
    // In delta mode the per-DB plan is deferred (`deferDbPlan` carries `plan: null`), so guard it
    // like every other reader: no plan means no cross-database soft refs to resolve.
    refs: S.keyCollision.crossDbRefsOf(dbEntries.map(({ plan }) => (plan ? plan.uniqueKeyCollisions : null))),
    dbPathFor: (file) => path.join(targetDataDir, maps.mapName(file)),
    targetRoot: path.dirname(targetDataDir),
    archiveDir: S.archiveDirName,
    fs: fsImpl,
  });
  journal.dbs = result.dbs.map((db) => {
    // RULING B / the collision scan: the source row ADDRESSES this database lost -- to a unique-key
    // collision or to the target build's own first-boot dedupe -- as data (table, rowids, key column
    // names and the archive file the run wrote for them, never a value). `--rehearse` verifies the
    // migrated COPY from this journal alone (its source is the copy, not the plan), so this is what lets
    // it subtract exactly the rows this run's own verifier was told about; without it every set-aside
    // row reads as a missing row and a green apply rehearses red. Additive like the summary beside it,
    // and absent for a database with nothing set aside.
    const keyDrops = fingerprintSource.setAsideDropsFor({ dbEntries, maps, dbFile: db.target, targetRoot, archiveDir: S.archiveDirName, crossDb: result.crossDb || null });
    return {
      file: db.file,
      target: db.target,
      // The source file this DB was read from (`--rehearse`'s verifier re-reads the COPY through it,
      // and for the brain that path is <copy>/live-data/..., not <copy>/data/...).
      src: db.src,
      rows: db.migrated ? db.migrated.rows : null,
      regenerated: db.regenerated || [],
      ...(keyDrops.length ? { keyDrops } : {}),
    };
  });
  // The kv-key collision decisions (additive: the journal schema is unchanged), recorded by the step
  // that applied them -- a resumed run skips this step and reports them back out of the journal.
  journal.kvCollisions = result.kvCollisions;
  // The unique-key collision summary (key-collision.js), additive like `kvCollisions`: the per-table
  // counts, which now carry the rows the target build's own first-boot dedupe would have deleted
  // (`preExisting`, ruling B) beside the rows this run's own collision rule set aside. Counts and key
  // column names only, never a value.
  journal.keyCollisions = result.keyCollisions;
  // The cross-database pass's report, additive like `kvCollisions`: a resumed
  // run skips this step, and the verifier still has to subtract the rows it moved (`dbVerifyItems`).
  journal.crossDb = result.crossDb;
  // The carry's DATABASE half runs HERE, i.e. before verify-dbs: the re-stamped rows are on disk for
  // every later step, including a RESUMED run's verify-dbs re-derivation of those same cells.
  carry.stampDatabaseRows().record(journal);
  return { postcondition: `${result.dbs.length} database(s) written` };
}

// (provider-keys.js) + (history-fingerprints.js): the target-side repairs, in one call.
//
// WHERE IT RUNS AND WHY: verify-dbs compares the migrated cells against the source byte for byte, and a
// re-sealed credential -- or a re-derived history hash -- is deliberately a DIFFERENT byte string, so
// both run in the transform-files step: the first step AFTER verify-dbs proved the copy, and BEFORE
// verify-files (which checks the manifest). The fingerprints run at the END of the step because their
// recompute reads the file the TARGET build will read, and for a transcript inside the migrated home
// that is the copy the file step just wrote.
function runTargetRepairs({ plan, targetDataDir, maps, brand, fs: fsImpl, result, journal, dbEntries, fromHome, toHome, homedir }) {
  try {
    const repaired = S.applyTargetRepairs({
      plan,
      targetDataDir,
      brainFile: plan && plan.brainPath ? maps.mapName(path.basename(plan.brainPath)) : null,
      brand,
      fs: fsImpl,
      dbPaths: (dbEntries || []).map(({ entry }) => path.join(targetDataDir, maps.mapName(entry.name))),
      fromHome,
      toHome,
      pathAliases: result.pathAliases,
      homedir,
      dryRun: result.dryRun,
    });
    // Exactly the old condition: a home with no key file and no sealed row reports the counts the plan
    // stage already recorded, and journals nothing (its own behaviour).
    if (plan && plan.key) {
      result.providerKeys = repaired.providerKeys;
      journal.providerKeys = repaired.providerKeys;
    }
    result.historyFingerprints = repaired.historyFingerprints;
    journal.historyFingerprints = repaired.historyFingerprints;
  } catch (error) {
    // HANDLE: a carry that does not verify, a re-seal that fails or a fingerprint repair that could not
    // be committed is an exit-1 refusal naming the code -- never a run that goes on with a brain whose
    // credentials cannot be opened, or with a history the target build reads as changed.
    result.refusals.push((error && error.message) || String(error));
    throw new S.StepRefusal(`${(error && error.code) || 'provider_keys_failed'}: ${(error && error.message) || error}`);
  }
}

// (b0) the data-only verbs that need no target home (backup/restore; the dress rehearsal,
// `--sync`). Each writes only where its own module says, and none can reach the journaled
// apply except through the `apply` callback it is handed (`runMigrate` here -- a callback, never a
// require, so the modules cannot form a cycle). Returns the verb's result, or `null` for any other verb.
// Moved out of migrateInto (its own-lines budget).
function runDataOnlyVerb(verb, { options, fsImpl, log, result, now, brand, homedir, platform }) {
  if (verb === 'backup') return S.runBackupVerb({ fsImpl, log, result, now, brand, from: options.from, to: options.to });
  if (verb === 'restore') return S.runRestoreVerb({ fsImpl, log, result, brand, from: options.from, to: options.to });
  if (verb === 'rehearse') {
    // The verb's own module builds the context (rehearse.js): `apply` is this module's runMigrate and
    // `verify` its verifier, handed over as callbacks so the two files cannot form a require cycle.
    return S.runRehearseFrom({
      options, fsImpl, log, result, now, brand, homedir, platform, port: options.port || S.DEFAULT_PORT,
      columns: S.readManifests(options.manifests).columns,
      apply: (opts) => fingerprintSource.runMigrate(opts),
      verify: fingerprintSource.verifyMigrated,
      // The inner apply's step-boundary seam, forwarded verbatim: the rehearsal's own run is
      // the same journaled apply, so a caller that watches one watches the other. Read-only.
      crash: options.crash,
    });
  }
  // The incremental `--sync` verb, dispatched here (before `--home`: it derives the real home
  // itself) and writing only under `--stage`. `apply` is this same function, passed as a callback.
  if (verb === 'sync') {
    return S.runSyncFrom({ options, fsImpl, log, result, now, brand, homedir, platform, apply: (opts) => fingerprintSource.runMigrate(opts) });
  }
  return null;
}

// The run's input seams, resolved once at the top of migrateInto: the fs, clock and host seams a caller
// may inject, the verb and brand, and the process seams for the steps that leave this process
// (resolveRunSeams). Moved out of migrateInto, which is at its own-lines budget.
function resolveMigrateSeams(options) {
  const fsImpl = options.fs || fs;
  const now = typeof options.now === 'function' ? options.now : () => new Date().toISOString();
  const platform = options.platform || process.platform;
  const uid = Number.isInteger(options.uid) ? options.uid : (typeof process.getuid === 'function' ? process.getuid() : null);
  const isAlive = typeof options.isAlive === 'function' ? options.isAlive : S.defaultIsAlive;
  // The down-check's port reading. The default is "nothing answers" -- the migrator
  // never opens a connection of its own to a live service port, so the reading is the caller's to
  // inject (a test, the runbook harness), exactly like the exec seam above.
  const portOpen = typeof options.portOpen === 'function' ? options.portOpen : () => false;
  const sandbox = options.sandbox === true;
  const verb = options.verb || null;
  const brand = options.brand || { legacy: S.LEGACY, current: S.CURRENT };
  const log = options.log || (() => {});
  // The HOME this command is allowed to change: `--apply`/`--rollback`/`--finalize` stop and start
  // services and edit client bindings, so outside `--sandbox` they must run against the real home
  // (the install the app actually uses) and never against a rehearsal copy. Injectable so a test
  // never depends on the machine's real HOME.
  const homedir = path.resolve(options.homedir ? String(options.homedir) : os.homedir());
  // Steps 7 (integrations) and 8 (service) are the only ones that leave this process: an explicit
  // `--apply`, plus rollback/finalize, which undo them. Everything else -- no verb, `--dry-run`,
  // `--status` -- is data only and must never construct a real exec or a real service call.
  const changesSystem = verb === 'apply' || verb === 'rollback' || verb === 'finalize';
  const { integrations, service, serviceDeps, execCalls, exec } = S.resolveRunSeams({ options, sandbox, changesSystem, homedir });
  const crash = options.crash;
  return {
    fsImpl, now, platform, uid, isAlive, portOpen, sandbox, verb, brand, log, homedir,
    changesSystem, integrations, service, serviceDeps, execCalls, exec, crash,
  };
}

async function migrateInto(options, result, tmpPin) {
  const {
    fsImpl, now, platform, uid, isAlive, portOpen, sandbox, verb, brand, log, homedir,
    changesSystem, integrations, service, serviceDeps, execCalls, exec, crash,
  } = resolveMigrateSeams(options);
  // The crash seam: called once the step's own record is durable, so a test can die exactly at
  // a step boundary and prove the next run resumes instead of starting over.
  const boundary = (name) => {
    if (typeof crash === 'function') crash(name);
  };

  // `tmpPin` is runMigrate's (run-staging.js), which drops it on EVERY verdict -- including the
  // refusals returned here, after a staged copy was already made: nothing is left under `--home`.
  const usage = (message) => {
    result.refusals.push(message);
    log(S.formatMigrate(result));
    return result;
  };

  // An exit-1 refusal: the item is named in the summary and nothing under the target is written.
  const refuse = (refusals) => {
    result.exitCode = 1;
    result.refusals.push(...refusals);
    log(S.formatMigrate(result));
    return result;
  };

  if (verb !== null && !S.VERBS.includes(verb)) return usage(`unknown migrate verb: ${verb}`);

  // (a) the run's path aliases, before anything is read: a malformed pair is a usage problem (exit 2,
  // nothing written), the same refusal the CLI prints for `--path-alias`.
  const aliases = S.normalizePathAliases(options.pathAliases);
  if (!aliases.ok) return usage(aliases.reason);
  result.pathAliases = aliases.aliases;
  // (a2) the run's URL host map (`--host-map <oldHost>=<newHost>`): the exact host pair a URL
  // read out of the legacy tree is redirected to. Parsed here as well as in the CLI, so a caller that
  // does not come through args.js gets the same exit 2 for a malformed pair.
  const hostMaps = S.normalizeHostMaps(options.hostMaps);
  if (!hostMaps.ok) return usage(hostMaps.reason);
  result.hostMaps = hostMaps.hostMaps;
  // No verb keeps the command's existing meaning EXACTLY -- a data copy, steps 1-6 -- so a rehearsal
  // (and parity's tools->tools harness) can never stop the machine's own services. `--apply` is the
  // one spelling that runs steps 7 and 8; `--dry-run` is the plan and nothing else, so it wins over
  // the verb label if a caller hands over both (the CLI refuses that combination, args.js).
  result.verb = options.dryRun ? 'dry-run' : (verb || 'data');

  // (b0) the data-only verbs that need no target home: the backup and its restore,
  // the dress rehearsal and the incremental `--sync`. None can reach the journaled apply
  // except through the `apply` callback the helper hands over (a callback, never a require, so the
  // modules cannot form a cycle); `null` means `verb` is none of them.
  const dataOnly = runDataOnlyVerb(verb, { options, fsImpl, log, result, now, brand, homedir, platform });
  if (dataOnly) return dataOnly;

  // (b) the target, and the three verbs that only read or undo what an earlier apply wrote.
  if (!options.home) return usage('--home is required: the HOME the data is copied into');
  const toHome = path.resolve(String(options.home));
  // (`--sync` / `--from-staged`): `stagedTarget` is the run's PHYSICAL target root (`toHome`, so
  // every map, stays the real HOME). `dbSourceOverride`/`dbMigrator`/`fileApplier` are the three seams.
  let stagedTarget = options.stagedTarget ? path.resolve(String(options.stagedTarget)) : null;
  // `--apply --from-staged <stage>` -- the Monday switch (sync/from-staged.js). Resolved HERE,
  // before anything is planned, so each refusal writes and renames nothing.
  const fromStaged = options.fromStaged ? S.planFromStagedRun({ options, brand, fsImpl, homedir, toHome, result, log, format: S.formatMigrate }) : null;
  if (fromStaged && !fromStaged.ok) return result;
  if (fromStaged) stagedTarget = fromStaged.stagedParent;
  let targetRoot = stagedTarget ? path.join(stagedTarget, brand.current.homeDirName) : path.join(toHome, brand.current.homeDirName);
  let targetDataDir = path.join(targetRoot, DATA_DIR_NAME);
  result.target = { root: targetRoot, dataDir: targetDataDir };
  // The three pipeline seams for this run: `--sync` passes options.dbMigrator/dbSourceOverride/fileApplier,
  // `--apply --from-staged` builds its own in sync/from-staged.js. Both are null on a plain run.
  const dbSourceOverride = (fromStaged && fromStaged.dbSourceOverride) || options.dbSourceOverride || null;
  const dbMigrator = (fromStaged && fromStaged.dbMigrator) || options.dbMigrator || null;
  const fileApplier = (fromStaged && fromStaged.fileApplier) || options.fileApplier || null;
  const deltaChecks = fromStaged ? fromStaged.deltaChecks === true : options.deltaChecks === true; // see deferDbPlan
  const dbOnlyTarget = options.dbOnlyTarget === true; // `--sync --check-equal`'s DB-only reference run (file proof: run.js)
  // The live-machine guard: only the real home may be changed, and only when the caller asked for it.
  if (changesSystem && !sandbox && toHome !== homedir) {
    return usage(`--${verb} changes this machine's services and client configs, so --home must be your HOME; use --sandbox to rehearse`);
  }
  // The verb context (index-verbs.js): what every verb handler -- the read-only ones here and the
  // journaled apply below -- is handed. Moved out of migrateInto, which is at its own-lines budget.
  const ctx = S.buildVerbContext({
    home: toHome, target: { root: targetRoot, dataDir: targetDataDir }, brand, fsImpl, log, result,
    exec, integrations, service, serviceDeps, platform, uid, sandbox, port: options.port || S.DEFAULT_PORT,
    lay: fingerprintSource.targetLayout({ targetRoot, targetDataDir, home: toHome }), serviceCommands: fingerprintSource.legacyServiceCommands, now,
  });
  if (verb === 'status') return S.runStatusVerb({ target: ctx.target, fsImpl, log, result });
  if (verb === 'rollback') {
    // rollback.js owns the work; the summary stays here with the other verbs.
    const rolled = await S.runRollbackVerb(ctx);
    log(S.formatMigrate(rolled));
    return rolled;
  }
  if (verb === 'finalize') return S.runFinalizeVerb(ctx);

  // ---- step 1: preflight -- resolve the source and the target, and make the safety checks. Read-only.
  // The source side moved into index-options.js `resolveSourceForRun` (this function is at its
  // own-lines cap); it reads the legacy layout and plans the provider-key carry, and writes nothing.
  const resolvedSource = S.resolveSourceForRun({ options, brand, fsImpl, platform, homedir, tmpPin, result });
  if (resolvedSource.usage) return usage(resolvedSource.usage);
  if (resolvedSource.refusal) return refuse(resolvedSource.refusal);
  const { sourceRoot, fromHome, layout, brain } = resolvedSource;
  const fromDataDir = layout.dataDir;
  if (fsImpl.existsSync(toHome) && !fsImpl.statSync(toHome).isDirectory()) return usage(`--home is not a directory: ${toHome}`);
  if (path.resolve(sourceRoot) === path.resolve(targetRoot)) {
    return usage(`refusing: --home is the source home (${toHome}), so the target would be the install being migrated`);
  }
  if (S.inside(sourceRoot, targetRoot) || S.inside(targetRoot, sourceRoot)) {
    return usage(`refusing: the target ${targetRoot} and the source ${sourceRoot} are inside one another`);
  }

  // The non-empty-target preflight (index-options.js `planTargetSetAside`, moved out of this
  // function which is at its own-lines cap). A staged target is this run's own tree, so it never refuses.
  const targetSetup = S.planTargetSetAside({ targetRoot, stagedTarget, options, fsImpl });
  if (targetSetup.refusal) return usage(targetSetup.refusal);
  const existingJournal = targetSetup.existingJournal;
  const pendingSetAside = targetSetup.pendingSetAside;

  // ---- the run's own staging (run-staging.js): the SWEEP of what a KILLED run left behind. The
  // caller-named `--staging-dir` was already validated at the top of `runMigrate` (an argument check,
  // for every mode); this runs AFTER every argument/usage check above, so a run that should exit 2 on
  // its arguments does so whatever the shared TMPDIR holds -- a markerless `.migrate-stage-*` there
  // must never turn a usage refusal into a staging refusal (the flake this ordering closes). It runs
  // BEFORE the first `tmpPin.stageDir(...)` call below as well: a `--staging-dir` child this run
  // creates carries a marker naming THIS live pid, so a sweep that ran after it would refuse on its
  // own directory. The staging-free verbs return above; `stagesInRun` keeps any caller from sweeping.
  const blocked = S.sweepStaging({ options, result, fsImpl, log, platformSeam: options.platformSeam });
  if (blocked) {
    result.exitCode = blocked.exitCode;
    result.refusals.push(blocked.reason);
    log(S.formatMigrate(result));
    return result;
  }

  // Plan the provider-key carry/re-seal now; a missing key with sealed rows refuses at the
  // read-only gate below (module header, provider-keys.js), so nothing under the target is written.
  // Its read of the source brain is a private staged copy of the whole ~4 GB file: the run's own
  // staging root is handed over so that copy never lands in the system temp folder (run-staging.js).
  // Its own staging child is named HERE, so this call site and run-staging.js's sweep list
  // (`STAGE_CHILD_NAMES`) cannot drift apart unnoticed (tests/migrate-dryrun-staging.test.js reads
  // this file for exactly that).
  const brainSnapshot = sourceSnapshotFor(dbSourceOverride, fsImpl, path.basename(layout.brainPath), layout.brainPath); // reads the run's own snapshot in a sync run; the KEY is still found beside the real brain
  const providerKeys = S.planProviderKeys({ brainPath: layout.brainPath, countFrom: brainSnapshot, brand, fs: fsImpl, result, stagingDir: tmpPin.stageDir('provider-keys-stage') });

  // A legacy server still holding the source data dir: refuse (exit 1), naming the pids. Under
  // --sandbox the caller has already frozen a copy, so the check is skipped.
  const runners = sandbox ? [] : fingerprintSource.runningSourcePids({ fromDataDir, sourceRoot, fsImpl, isAlive });
  if (runners.length) return refuse([`stop the legacy server first: ${runners.map((r) => `${r.file} (pid ${r.pid})`).join(', ')}`]);
  result.steps.push({ name: 'preflight', state: 'done', at: now(), postcondition: `source ${sourceRoot} -> target ${targetRoot}` });
  boundary('preflight');

  // ---- step 2: census -- the read-only plan. Every refusal names the item, never a value.
  const maps = S.createMaps({ legacy: brand.legacy, current: brand.current, fromHome, toHome, pathAliases: result.pathAliases });
  const { columns: columnClasses, files: fileClasses, dbs: pluginDbs, refusals: pluginRefusals } = S.mergePluginRows(S.readManifests(options.manifests), sourceRoot, { legacySource: options.legacySource });

  // The census reads the same file the rest of the run reads -- the run's own snapshot
  // (`--sync`) or the stopped source itself; planCensus above carries the long version.
  const census = planCensus({ dataDir: fromDataDir, classes: columnClasses, brand, brain, stagingDir: tmpPin.stageDir('census-stage'), dbSourceOverride, fs: fsImpl, cells: deltaChecks !== true });
  S.reportCensus(census, result);
  S.planPendingWork({ dataDir: fromDataDir, countFrom: sourceSnapshotFor(dbSourceOverride, fsImpl, S.CORE_DB_FILE, path.join(fromDataDir, S.CORE_DB_FILE)), home: sourceRoot, stagingDir: tmpPin.stageDir('pending-work-stage'), fs: fsImpl, result }); // the pre-switch pending count + the transcript-twin counts, counts only (pending-work.js); the count reads the run's own snapshot, never a second copy of a live core.db

  const filePlan = fingerprintSource.planFileStep({ fromHome, toHome, fileClasses, maps, brand, brain, sessionsStagingDir: tmpPin.runRoot(), dataDir: fromDataDir, brainDir: layout.brainDir, adoptSeam: options.adoptSeam || null, result });
  result.brainCarried = S.carriedSummary(filePlan);
  result.retiredEnvRenamed = S.retiredEnvRenamed(filePlan);
  const envPlan = S.planOutsideHome({ result, layout, maps, brand, homedir, sourceRoot, fsImpl });
  result.refusals.push(...filePlan.unclassified.map((item) => `unclassified ${item.area} entry ${item.name}`), ...filePlan.oversize.map((item) => `${item.area} entry ${item.name} is ${item.bytes} bytes, over the ${S.MAX_TRANSFORM_BYTES}-byte cap for a file the migration rewrites in memory`), ...filePlan.sessions.refusals, ...filePlan.pinnedDataDir.refusals, ...filePlan.pinnedDirAdopt.refusals, ...pluginRefusals, ...S.unreadableSourceRefusals(sourceRoot, fsImpl));

  // ---- the pinned legacy defaults and the agent's canonical config file (agent-config.js),
  // read-only here. Both are CARRIED by the file step, so files-manifest.js plans them and index.js
  // applies them through it (runFileStep); the long version of both rules is on planFileCarries.
  const carries = S.planFileCarries({
    options, fromDataDir, toDataDir: targetDataDir, targetRoot, sourceRoot, fromHome, maps, brand,
    hostMaps: hostMaps.hostMaps, dryRun: result.dryRun, result, fs: fsImpl,
  });
  if (carries.usage) return usage(carries.usage);
  const { pinPlan, agentConfigPlan } = carries;

  // The plan-stage identity report, and the two refusal rules that
  // read what it found (the long version is on planIdentityForRun / planStageRefusals).
  const identity = S.planIdentityForRun({ result, home: toHome, brand, homedir, sourceRoot, fsImpl, integrationsOption: options.integrations, maps, report: changesSystem || result.dryRun });
  const stageRefusals = S.planStageRefusals({ result, pinPlan, verb, sandbox, identity: identity.identity });
  if (stageRefusals.length) return refuse(stageRefusals);

  const dbEntries = [];
  for (const entry of filePlan.entries) {
    if (S.actionKind(entry.action) !== 'db') continue;
    // A database a PLUGIN declared migrates through its own column manifest; every other
    // database goes through this build's committed one.
    const dbClasses = pluginDbs[entry.name] || columnClasses;
    // (`--sync` / `--final`): the file the engine reads for this database -- a base.next snapshot
    // (`--sync`) or the stopped source itself (`--final`) -- instead of the live source path. The
    // plan stage, the transform-dbs step and verify-dbs all read THIS path, so they agree on one source.
    const srcOverride = typeof dbSourceOverride === 'function' ? dbSourceOverride(entry) : (dbSourceOverride && dbSourceOverride[entry.name]);
    const srcPath = srcOverride ? String(srcOverride) : entry.src;
    // The alias stage's own count for this DB: maps.mapPath counts the path cells and path leaves the
    // run's aliases rewrote, so the window around one planDb call is that DB's count (the engine is
    // untouched: it reads the same mapPath every other cell class goes through).
    maps.resetAliasRewrites();
    if (deltaChecks === true) { deferDbPlan({ result, dbEntries, entry: srcOverride ? { ...entry, src: srcPath } : entry, target: maps.mapName(entry.name), srcPath, classes: dbClasses }); continue; }
    const plan = S.planDb({ srcPath, dbFile: entry.name, classes: dbClasses, maps, stagingDir: tmpPin.stageDir('plan-stage'), kvCollision: options.kvCollision, clash: filePlan.sessionsClash, uniqueKeys: options.uniqueKeys || null }); // clash + key-list seams
    const aliasRewrites = maps.aliasRewrites();
    const index = result.dbs.length;
    // `mcpTokens`: every `mcp-tokens` column examined with its rewrite counts, next to the
    // per-column change counts, and `ddl` the objects whose SQL holds a legacy brand token. Counts and names only.
    result.dbs.push({ file: entry.name, target: maps.mapName(entry.name), src: srcPath, plan: { changes: plan.changes, classChanges: plan.classChanges, mcpTokens: plan.mcpTokens, renames: plan.renames, ddl: plan.ddl, aliasRewrites } });
    dbEntries.push({ entry: srcOverride ? { ...entry, src: srcPath } : entry, index, plan, classes: dbClasses });
    for (const refusal of plan.refusals) result.refusals.push(`${entry.name}: ${refusal}`);
  }
  fingerprintSource.recordCollisions({ dbEntries, options, result, staging: tmpPin, fsImpl, identity: { home: sourceRoot, dataDir: fromDataDir, brainPath: layout.brainPath, identityPath: layout.identityPath, stagingDir: tmpPin.runRoot() } });
  const refused = !census.ok || !filePlan.ok || dbEntries.some(({ plan }) => plan && (plan.unclassified.length || plan.jsonRefusals.length));
  if (refused || result.refusals.length) return refuse([]);
  result.steps.push({ name: 'census', state: 'done', at: now(), postcondition: `${result.dbs.length} database(s), ${filePlan.entries.length} file(s)` });
  boundary('census');
  // Hand the run's own plan + maps to `--check-equal`'s file proof (run.js, sync/file-proof.js).
  if (typeof options.onPlan === 'function') options.onPlan({ plan: filePlan, maps, targetRoot, targetDataDir, dbEntries });

  // ---- a dry run stops here: the plan is the answer and nothing under --home was created.
  // A dry run still REPORTS the set-aside it would perform, and does nothing.
  if (pendingSetAside) result.setAside = S.wouldSetAside(targetRoot, now());
  // The run's own directory (run-staging.js): the caller-named scratch root is pinned here, and the
  // disk pre-check refuses -- before the first write under the target -- when it cannot hold the run's
  // own copies of the source. It returns the refusal line, or nothing to carry on.
  const stagingRefusal = S.beginRunStaging({ filePlan, dbEntries, staging: tmpPin, target: ctx.target, options, fsImpl, log, result });
  if (stagingRefusal) return refuse([stagingRefusal]);
  if (result.dryRun) {
    result.ok = true;
    result.exitCode = 0;
    log(S.formatMigrate(result));
    return result;
  }

  // ---- the identity carry: the REAL run only -- a rehearsal must keep booting its copy as a clone, so
  // nothing is re-stamped on a data-only run or under --sandbox. The two transform steps below stamp it.
  const carry = S.identityCarry.beginCarry({ real: changesSystem && !sandbox, targetDataDir, fingerprintDataDir: fromStaged ? finalDataDirOf(toHome, brand) : targetDataDir, dbNames: dbEntries.map(({ entry }) => maps.mapName(entry.name)), port: ctx.port, maps, result, fs: fsImpl });

  // ---- The set-aside stage. It runs HERE: after the plan is complete (a refusal at
  // census leaves the pre-existing target exactly where it was) and BEFORE the lock and the journal
  // exist -- the journal lives inside the target, so the rename has to come first (set-aside.js works
  // that ordering through). `--dry-run` never reaches this line.
  if (pendingSetAside) {
    const stage = S.runSetAsideStage({ targetRoot, fs: fsImpl, at: now() });
    result.setAside = stage.record;
    if (!stage.ok) { tmpPin.drop(); return refuse([stage.reason]); }
  }

  // ---- steps 3-9: the journaled apply.
  const lock = S.acquireLock(targetRoot, { fs: fsImpl, pid: process.pid, isAlive });
  result.lock = lock;
  if (!lock.acquired) {
    result.refusals.push(`another migrate is running on ${targetRoot} (pid ${lock.holder && lock.holder.pid}); it must finish or die first`);
    result.exitCode = 1;
    log(S.formatMigrate(result));
    tmpPin.drop();
    return result;
  }
  // A resumed apply continues the journal it finds; a first apply starts a new record. A STAGED target
  // always starts fresh: its caller moves each run's journal out of the way, so a done journal can never
  // make a later run skip its steps.
  const journal = (stagedTarget ? null : existingJournal) || S.newJournal({ from: sourceRoot, home: toHome, pathAliases: result.pathAliases, at: now(), lock });
  const run = makeStepRunner({ journal, targetRoot: () => targetRoot, targetDataDir: () => targetDataDir, fsImpl, now, result, crash: boundary });
  result.journal = journal;

  // The set-aside is journaled as a step, with the new path, as soon as the journal
  // exists. It carries no runner work (the rename had to happen before the journal did); a run that set
  // nothing aside records no `set-aside` step at all, so an ordinary first apply reads as it always did.
  if (result.setAside && result.setAside.action === 'set-aside') {
    S.recordSetAsideStep({ journal, record: result.setAside });
    S.writeJournal(targetRoot, journal, fsImpl);
  }

  // ---- The quiesce step's inputs, resolved once -- the legacy stop command and the
  // down-check's readings. The source fingerprints are taken INSIDE the step (after the stop) and
  // compared again after verify-dbs; a write between the two is what a supervisor restart looks like
  // from here. On a resumed run they come back out of the journal (recordQuiesce).
  const { commands: quiesceCommands, probeArgs, checkout: quiesceCheckout } = fingerprintSource.quiesceInputs({
    changesSystem, sandbox, brand, platform, uid, toHome, port: options.port || S.DEFAULT_PORT,
    legacyPid: options.legacyPid, fromDataDir, sourceRoot, fsImpl, exec, isAlive, portOpen,
    legacySource: options.legacyCheckout || options.legacySource, checkoutCtx: options.checkoutCtx, injectedPortOpen: options.portOpen,
  });
  let sourceFingerprints = null;

  // The verify step's inputs, resolved once. The step body itself is a module-level function
  // (runVerifyDbsStep below): it is the same read-only work at both call sites -- the journaled step,
  // and the re-derivation a RESUMED run needs, because a run that skips the step still has to report
  // `verify ok` for the whole run. `sourceFingerprints` is handed over per call: the quiesce step takes
  // it, just above.
  const verifyCtx = {
    dbEntries, fromDataDir, toDataDir: targetDataDir, brand, fromHome, toHome,
    classes: columnClasses, pathAliases: result.pathAliases, maps, result, probeArgs, fsImpl, carry, journal,
    stagingDir: tmpPin.stageDir('verify-stage'), // the verifier's private copies: under the run (run-staging.js)
    sessionsFolds: filePlan.sessionsClash, deltaChecks, // what the verifier must expect ABSENT (verify.js foldPlanFor); delta verify
  };

  try {
    sourceFingerprints = await fingerprintSource.recordQuiesce({
      run, quiesceCommands, probeArgs, checkout: quiesceCheckout, exec, sandbox, result, execCalls, now, journal, dbEntries, fsImpl, targetRoot, sourceRoot,
      // The legacy brand's respawn hold, and the home whose launchd job it guards -- the
      // same home `legacyServiceCommands` builds the legacy stop from, so the sentinel and the job it
      // holds down can never name different installs.
      respawn: { platform, uid, home: toHome, brand: brand.legacy, nowMs: options.nowMs, sleep: options.sleep },
    });
    await run('snapshot', () => ({ postcondition: `${S.journalPath(targetRoot)} written` }));

    await run('transform-dbs', () => runTransformDbsStep({
      fsImpl, targetRoot, targetDataDir, dbEntries, maps, result, journal, carry, pinTempDir: tmpPin.pinTempDir,
      kvCollision: options.kvCollision, clash: filePlan.sessionsClash, uniqueKeys: options.uniqueKeys || null,
      dbMigrator,
    }));
    carry.restore(journal); // resumed: the counts come back out of the journal

    await run('verify-dbs', () => fingerprintSource.runVerifyDbsStep({ ...verifyCtx, sourceFingerprints }));
    // Resumed: the step was skipped, so its read-only result is re-derived here (nothing is written).
    if (!result.verify) fingerprintSource.runVerifyDbsStep({ ...verifyCtx, sourceFingerprints });
    if (journal.dbs) {
      for (const record of journal.dbs) {
        const match = result.dbs.find((db) => db.file === record.file);
        if (!match) continue;
        if (!match.migrated) match.migrated = { rows: record.rows };
        if (!Array.isArray(match.regenerated)) match.regenerated = record.regenerated || [];
      }
      // Rebuilt from the per-DB records, so this run's own drops and a resumed run's journal entries
      // are reported the same way.
      result.regenerated = result.dbs.flatMap((db) => db.regenerated || []);
    }

    // ---- The file step writes `<target>/migrate/files-manifest.json` as it copies
    // (files-manifest.js), and `verify-files` checks the target against it.
    await run('transform-files', () => {
      const manifest = S.createManifestWriter({ targetRoot, fs: fsImpl, at: now() });
      // The run's per-file writer -- `runFileStep` by default (the whole from-scratch copy), or the
      // caller's incremental applier (sync/files-delta.js `syncFiles`, whose `prev=null` case equals
      // `applyFiles`). Same context, same `{ applied, manifest }` return shape either way.
      const fileCtx = { plan: filePlan, maps, manifest, targetRoot, targetDataDir, pinPlan, envPlan, agentConfigPlan, result, fs: fsImpl, now, stagingDir: tmpPin.stageDir('files-stage') };
      const stage = typeof fileApplier === 'function' ? fileApplier(fileCtx) : S.runFileStep(fileCtx);
      journal.files = fingerprintSource.sessionsBakStage({ targetRoot, manifest, result, stage, fs: fsImpl });
      // The carry's FILE half: the identity files are re-stamped and re-recorded on their manifest
      // entries (`modified`), exactly as the pinned defaults do for the target `.env`.
      carry.stampIdentityFiles({ targetRoot, manifest }).record(journal);
      runTargetRepairs({ plan: providerKeys, targetDataDir, maps, brand, fs: fsImpl, result, journal, dbEntries, fromHome, toHome, homedir });
      return { postcondition: `${stage.applied.copied + stage.applied.transformed + stage.applied.renamed + stage.applied.archived} file(s) written` };
    });
    // Resumed: the step was skipped, so the counts come back out of the journal (the receipt needs them).
    S.resumeFileStage({ journal, result, targetRoot, targetDataDir, fs: fsImpl });

    // ---- Verify-files. The independent, target-side check of everything the file step
    // carried: a copy or archive entry must equal its manifest sha256 and size, and a transform entry is
    // re-derived by re-running the same transformer on the CURRENT source bytes. Any missing, short or
    // different file is an exit-1 refusal naming it. Read-only, so a resume re-runs it
    // over the whole manifest.
    if (!dbOnlyTarget) await run('verify-files', () => {
      const outcome = S.runVerifyFilesStep({ targetRoot, srcRoot: filePlan.srcRoot, maps, fs: fsImpl, accounting: result.filesAccounting, carriedPaths: { fromHome, toHome, brand, classes: columnClasses, fileEntries: filePlan.entries, censusAt: filePlan.censusAt, dbs: dbEntries.map(({ entry, classes: dbClasses }) => ({ file: entry.name, target: maps.mapName(entry.name), dstPath: path.join(targetDataDir, maps.mapName(entry.name)), classes: dbClasses })) } });
      result.filesVerify = { ok: outcome.ok, checked: outcome.checked, mismatches: outcome.mismatches.length, carriedPaths: outcome.carriedPaths, vanished: outcome.vanished };
      if (!outcome.ok) {
        for (const line of outcome.mismatches.slice(0, S.LOG_REFUSAL_LIMIT)) result.refusals.push(`verify-files: ${line}`);
        if (outcome.mismatches.length > S.LOG_REFUSAL_LIMIT) result.refusals.push(`... and ${outcome.mismatches.length - S.LOG_REFUSAL_LIMIT} more`);
        result.partial = true;
        throw new S.StepRefusal(`verify-files: ${outcome.mismatches[0]}`);
      }
      const moved = S.sourceTreeRefusals(sourceFingerprints, sourceRoot, fsImpl);
      if (moved.length) {
        result.refusals.push(...moved);
        result.partial = true;
        throw new S.StepRefusal(moved[0]);
      }
      return { postcondition: `${outcome.postcondition}; source tree unchanged since the snapshot` };
    });

    if (fromStaged) ({ targetRoot, targetDataDir } = promoteStagedHome({ fromStaged, targetRoot, result, journal, ctx, toHome }));
    assertPromotedIdentity({ carry, targetDataDir, port: ctx.port, result, fsImpl }); // Before env/service/start

    // The two steps that leave this process (rollback.js, next to the rollback that undoes them).
    await S.runSystemSteps({
      ...ctx, run, journal, result, execCalls, changesSystem, quiesceCommands,
      targetRoot, fsImpl, now, StepRefusal: S.StepRefusal, InstallError: S.InstallError,
      integrations: identity.integrations, integrationsPlan: identity.plan,
    });

    if (!dbOnlyTarget) await run('done', () => S.writeReceipt({ targetRoot, sourceRoot, result, now, fs: fsImpl }));

    result.ok = true;
    result.exitCode = 0;
    result.partial = false;
  } catch (error) {
    if (!(error instanceof S.StepRefusal)) throw error; // RETHROW: a crash is a crash (exit 3 upstream)
    result.ok = false;
    result.exitCode = 1;
    result.partial = true;
  } finally {
    settleRun(result, journal);
    S.releaseLock(targetRoot, fsImpl);
    tmpPin.drop();
  }
  log(S.formatMigrate(result));
  return result;
}
exports.mergeStepRecords = mergeStepRecords;
exports.sourceSnapshotFor = sourceSnapshotFor;
exports.planCensus = planCensus;
exports.deferDbPlan = deferDbPlan;
exports.settleRun = settleRun;
exports.makeStepRunner = makeStepRunner;
exports.runTransformDbsStep = runTransformDbsStep;
exports.runTargetRepairs = runTargetRepairs;
exports.runDataOnlyVerb = runDataOnlyVerb;
exports.resolveMigrateSeams = resolveMigrateSeams;
exports.migrateInto = migrateInto;
