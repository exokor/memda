'use strict';
const S = require('../state');
const mergeStep = require('./02-merge-step');
const fs = require('node:fs');
const path = require('node:path');
const KEY_COLLISIONS_LIST_NAME = 'key-collisions.txt';



// The human summary -- `formatMigrate` and the per-feature line builders it prints -- lives in
// index-format.js; this file re-exports `formatMigrate` under the same name for its callers.

/**
 * The independent verify, one migrated DB at a time.
 *
 * One migrated DB per call: the verify step must cover exactly the migrated set, and a DB that
 * cannot be checked has to fail the run rather than be skipped. The manifest is the committed one,
 * passed as read, and the SOURCE file/table/column names are handed over as they are -- verify.js
 * maps them itself (`mapName(source)`), which is the single keying contract.
 *
 * Exported so a caller can re-check a finished run (the tests pin that a DB which was migrated but
 * not verified cannot pass silently).
 *
 * @param {{ items: Array<{file: string, target: string, srcPath?: string}>, fromDataDir: string, toDataDir: string, brand?: object, fromHome: string, toHome: string, classes: object, pathAliases?: Array<{from: string, to: string}>, stagingDir?: string|null }} options
 *   `item.srcPath` is the source file's EXPLICIT path when it is not `<fromDataDir>/<file>` — the
 *   brain lives under the resolved brain dir (e.g. <home>/live-data), not under the data dir.
 *   `stagingDir` is the run's own staging root (run-staging.js): the private copy of each source
 *   database is made there, never in the system temp dir. `null`/absent keeps that placement.
 * @returns {{ ok: boolean, dbs: Array<{file: string, target: string, result: object}> }}
 */
// The file plan, and the two fields it contributes to the run result. Moved out of migrateInto (its
// own function-size budget):
//   * `dataDir` is the LAYOUT's own resolved data dir, which a legacy unit's pin may
//     have moved outside `<home>/data`. The census above reads it, so the plan migrates the databases
//     it holds instead of byte-snapshotting them (files.js `pinnedDataDirPlan`), and `result
//     .files.pinnedDataDir` reports what it found there.
//   * `filePlan.sessionsClash` is the classified clash groups as the ENGINE's
//     `old path -> group` lookup (sessions-consolidate.js `sessionsClashIndex`), whose `counts` the
//     engine fills while it folds the collision rows of a path-indexed table. It is held on the result
//     so the run summary's `sessions index rows:` line reads it -- zeros on a dry run, which never
//     runs the engine -- and the verifier is handed it through the verify context.
function planFileStep({ fromHome, toHome, fileClasses, maps, brand, brain, sessionsStagingDir, dataDir, brainDir = null, adoptSeam = null, result }) {
  const filePlan = S.planFiles({ fromHome, toHome, classes: fileClasses, maps, brand, brain, sessionsStagingDir, dataDir, brainDir, adoptSeam });
  result.files = { entries: filePlan.entries.length, unclassified: filePlan.unclassified.length, sessions: filePlan.sessions, pinnedDataDir: filePlan.pinnedDataDir, pinnedDirAdopt: filePlan.pinnedDirAdopt, archivePaths: archivePathDescriptors(filePlan, maps.mapName) };
  result.sessionsIndexRows = filePlan.sessionsClash.counts;
  // The pinned-directory path pairs FOLLOW THE ADOPTION, so they are
  // installed here, from the plan that just decided it -- every path cell planned from now on (the
  // databases, the integration and pinned-default steps) reads them through maps.mapPath. Everything
  // the adoption did NOT move keeps the brand home rewrite.
  maps.setPinnedPaths(filePlan.pinnedDirAdopt.paths);
  // The ARCHIVE class the same way (files.js `archiveDst`/ARCHIVE_DIR_NAME). A cell naming a
  // file the plan carried to `<target>/legacy-archive/<its source-relative path>` names the archive
  // destination; a cell under a directory the plan did NOT archive keeps the brand home rewrite it had
  // before. The verifier re-derives the same pairs from the SAME descriptor (`result.files.archivePaths`,
  // it shares no map code), so both sides read one decision.
  maps.setArchivePaths(result.files.archivePaths);
  return filePlan;
}

// The `.jsonl.bak` twin restore, run inside the transform-files step on the CONSOLIDATED sessions
// tree the step just wrote (sessions-consolidate.js `restoreSessionBakTwins` carries the product rule it
// mirrors -- packages/ctm/lib/memda-transcript.js:179-245, reached at boot from :278-283). The
// boot would otherwise be the thing that repairs a migrated home; doing it here is what makes the home
// boot clean.
//
// The restored files are recorded on the manifest (action `copy`), so `verify-files` hashes them with
// everything else -- hence the manifest's own entry count is read back AFTER the restore. Returns the
// step's journal record; the counts ride `result.files.applied`, so `--json` and a RESUMED run (whose
// stats come back out of `journal.files`) report them the same way.
function sessionsBakStage({ targetRoot, manifest, result, stage, fs: fsImpl = fs }) {
  const bak = S.restoreSessionBakTwins({ sessionsDir: path.join(targetRoot, S.SESSIONS_DIR_NAME), targetRoot, manifest, fs: fsImpl });
  result.files.applied = { ...stage.applied, bakRestored: bak.restored, bakAmbiguous: bak.ambiguous };
  result.files.manifest = { ...stage.manifest, entries: manifest.count() };
  return { ...result.files.applied, manifest: result.files.manifest.entries };
}

// The plan's archive moves as `{ rel, dstRel }` descriptors -- source- and
// destination-relative, `/`-joined and already brand-mapped (the plan's own `dst`, files.js
// `archiveDst`) -- for the run's path map (`maps.setArchivePaths`) and for the verifier's own copy of it
// (`verify.js` -> `verify-pairs.js`, which never requires maps.js). Built from the FINAL entry list, so
// it names exactly the files the plan put under the archive root and nothing else; a nested entry sorts
// before the entry that holds it (longest source first), so the more specific pair wins.
//
// A SESSIONS-CLASH archive entry is NOT a path-cell destination. The shorter copy of a line-prefix
// clash is archived (sessions-consolidate.js `archiveLoser`), but the row that names it is CARRIED
// FORWARD onto the copy the consolidation kept (`sessionsClashIndex`, engine.js `foldClashRows`), so
// such a cell must keep the sessions rewrite (`<target home>/sessions/...`) rather than be sent to the
// archive. Its own destination is `<...>/legacy-archive/sessions-clash/<source dir tag>/...`.
function archivePathDescriptors(filePlan, mapName = (name) => name) {
  const srcRoot = path.resolve(filePlan.srcRoot);
  const dstRoot = path.resolve(filePlan.dstRoot);
  const clashPrefix = `${S.archiveDirName}/${S.CLASH_ARCHIVE_DIR}/`;
  const seen = new Set();
  const out = [];
  for (const entry of filePlan.entries || []) {
    // Also every WRITTEN entry the plan RENAMED (a transform or db file, or a directory, whose dst is not
    // its source-relative path: maps.mapName on a brand-spelled name): its cells follow the file too.
    if (!entry || entry.action === 'skip' || entry.action === 'rebuild') continue;
    if (typeof entry.src !== 'string' || !entry.src || typeof entry.dst !== 'string' || !entry.dst) continue;
    const rel = path.relative(srcRoot, path.resolve(entry.src)).split(path.sep).join('/');
    const dstRel = path.relative(dstRoot, path.resolve(entry.dst)).split(path.sep).join('/');
    // `..` would be an entry outside the run's own roots (never written by files.js archiveDst) -- it is
    // not a pair this map may hold, and dropping it keeps a stray cell from being rewritten to it.
    if (!rel || !dstRel || rel.startsWith('..') || dstRel.startsWith('..') || seen.has(rel)) continue;
    if (dstRel.startsWith(clashPrefix)) continue; // HANDLE: see the block comment above
    // Only a BRAND rename (each segment through maps.mapName): a sessions or pinned-dir MOVE has its own
    // pairs, and a path the plan kept is covered by the brand home pair.
    if (entry.action !== 'archive' && (dstRel === rel || dstRel !== rel.split('/').map((segment) => mapName(segment)).join('/'))) continue;
    seen.add(rel);
    out.push(entry.action === 'archive' ? { rel, dstRel, archive: true } : { rel, dstRel });
  }
  return out.sort((a, b) => b.rel.length - a.rel.length);
}

// The two plan-time collision reports (counts, key NAMES and key COLUMN names only, never a value):
// the `kv-key` class's own rule (kv-collision.js) and the unique-key scan (key-collision.js).
function recordCollisions({ dbEntries, options, result, staging, fsImpl, identity }) {
  result.kvCollisions = S.summarizeKvCollisions({ option: options.kvCollision, plans: dbEntries.map(({ plan }) => plan) });
  result.keyCollisions = S.keyCollision.summarize(dbEntries.map(({ plan }) => (plan ? plan.uniqueKeyCollisions : null)));
  // The brain's identity FILE and its identity ROWS must name one install
  // (identity-carry.js). A disagreement is the boot's own clone signal, so the run refuses here, at plan
  // time, before any write -- and never reconciles the two sides.
  const disagreement = S.identityCarry.identityDisagreementRefusal({ ...identity, fs: fsImpl });
  if (disagreement) result.refusals.push(disagreement);
  // The operator's list of the rows a unique-key collision set aside: one line per row, 0600 inside the
  // run's private staging root (the `writeClashList` mechanism the sessions step uses). A dry run
  // writes nothing at all, a refused run writes nothing, and neither does one with no staging root.
  if (result.dryRun || result.refusals.length) return;
  const collided = dbEntries.flatMap(({ plan }) => (plan && plan.uniqueKeyCollisions && plan.uniqueKeyCollisions.list) || []);
  const stagingRoot = staging && typeof staging.runRoot === 'function' ? staging.runRoot() : null;
  if (collided.length && stagingRoot) result.keyCollisions.listPath = S.writeClashList(stagingRoot, collided, fsImpl, KEY_COLLISIONS_LIST_NAME);
}

// One verifier item per migrated database: the manifest it was migrated through, the identity carry's
// rules, the kv-key decisions, and the rows a unique-key collision set aside -- all DATA the verifier
// reads, never the run's own plan objects.
// The source row ADDRESSES one migrated database lost -- to a unique-key collision (key-collision.js) or
// to the target build's own first-boot dedupe (ruling B, the same module's pre-existing-duplicate pass)
// -- as the verifier reads them, PLUS the rows ANOTHER database's collision set aside that this one holds
// (`crossDbDropsFor`). Shared by the run's own verifier items and by the journal's per-database record,
// so a verb that verifies the migrated copy from the journal alone (`--rehearse`) subtracts exactly the
// same rows this run's own verifier was told about.
function setAsideDropsFor({ dbEntries, maps, dbFile, targetRoot, archiveDir, crossDb = null }) {
  const found = dbEntries.find((item) => maps.mapName(item.entry.name) === dbFile);
  const drops = S.keyCollision.dropsFor(found && found.plan ? found.plan.uniqueKeyCollisions : null, { dbFile, targetRoot, archiveDir });
  // The cross-database half: a row this database HOLDS but that another
  // database's collision set aside. Merged per TABLE, because the verifier compares each archive file
  // once: the rowids are the union and the line counts add up to the file's own length.
  for (const extra of S.keyCollision.crossDbDropsFor(crossDb, { dbFile, targetRoot, archiveDir })) {
    const same = drops.find((drop) => drop.table === extra.table);
    if (!same) { drops.push(extra); continue; }
    same.rowids = [...same.rowids, ...extra.rowids].sort((a, b) => a - b);
    same.count = same.rowids.length;
    same.keys = [...new Set([...same.keys, ...extra.keys])].sort();
    same.lines += extra.lines;
  }
  return drops;
}

function dbVerifyItems({ dbEntries, maps, carry, targetRoot, archiveDir, crossDb = null, pages = null }) {
  return dbEntries.map(({ entry, classes: dbClasses, plan }) => {
    const dbFile = maps.mapName(entry.name);
    const drops = setAsideDropsFor({ dbEntries, maps, dbFile, targetRoot, archiveDir, crossDb });
    return { file: entry.name, target: dbFile, srcPath: entry.src, classes: dbClasses, identityCarry: carry.rulesFor(dbFile), kvResolutions: (plan && plan.kvResolutions) || [], setAsideDrops: drops, page: pages ? pages.get(entry.name) || null : null };
  });
}

function verifyMigrated({ items, maps = null, fromDataDir, toDataDir, brand = { legacy: S.LEGACY, current: S.CURRENT }, fromHome, toHome, classes = S.readManifests().columns, pathAliases = null, stagingDir = null, sessionsFolds = null, pinnedPaths = null, archivePaths = null }) {
  const dbs = items.map((item) => {
    try {
      // A database a PLUGIN declared carries its own column manifest (the one
      // its `memda.migrate.home` entry names), so the verifier reads it with the same manifest the
      // engine migrated it through; every other database goes through the run's manifest.
      const args = { srcPath: item.srcPath || path.join(fromDataDir, item.file), dstPath: path.join(toDataDir, item.target), dbFile: item.file, classes: item.classes || classes, brand, fromHome, toHome, pathAliases, stagingDir, identityCarry: item.identityCarry || null, kvResolutions: item.kvResolutions || null, setAsideDrops: item.setAsideDrops || null, sessionsFolds, pinnedPaths, archivePaths };
      return {
        file: item.file,
        target: item.target,
        // A database the page delta migrated (the run is in delta mode and the migrator
        // returned a page block) is verified over the delta -- the keyed verify plus the count proof.
        // Every other database keeps today's full verifier.
        result: item.page ? S.windowVerifyDb({ item, page: item.page, maps, args, verifyDb: S.verifyDb }) : S.verifyDb(args),
      };
    } catch (error) {
      // RETHROW: node:sqlite's "unable to open database file" does not name the file, so add it;
      // the run turns this into one exit-1 refusal instead of dropping the DB from the verify.
      throw new Error(`${item.target}: ${(error && error.message) || error}`);
    }
  });
  return { ok: dbs.every((db) => db.result.ok), dbs };
}

/**
 * Copy a legacy install's data into a new home under this build's names.
 *
 * Exit codes: 0 success/dry run, 1 a refusal or a verify mismatch, 2 a usage or safety problem,
 * 3 an internal error. Everything on the 0/1/2 paths is a *refusal* the caller is expected to act
 * on; anything else that throws is a bug, so it is caught here and reported as exit 3 with an
 * `error: { name, message, stack }` field instead of escaping as an uncaught exception (an
 * exit-1-looking crash). What a run WROTE lives in the target's journal and receipt; the `stack` makes
 * the bug itself diagnosable FROM the run (a --sync run has no other place to put it -- its inner apply
 * result is the only carrier), so it is reported even under --json. It carries source FRAMES only, never
 * a cell value: the error's own message may quote a count or an id (a number, not private text), and
 * nothing on this path adds cell content. `onInternalError` still receives the raw error so the caller
 * can decide about stderr.
 *
 * @param {{ from?: string, home?: string, dryRun?: boolean, verb?: 'apply'|'status'|'rollback'|'finalize'|'rehearse'|'backup'|'restore', sandbox?: boolean, brand?: { legacy: object, current: object }, log?: function, onInternalError?: function, manifests?: { columns: object, files: object }, pathAliases?: Array<{from: string, to: string}|string>, legacySource?: string, legacyCheckout?: string, checkoutCtx?: object, hostMaps?: Array<{from: string, to: string}|string>, exec?: function, integrations?: object, service?: object, serviceDeps?: object, fs?: object, now?: function, port?: number, isAlive?: function, portOpen?: function, legacyPid?: number, platform?: string, uid?: number, homedir?: string, crash?: function, to?: string, scratch?: string, keep?: boolean, brainSource?: string, unitPath?: string, plistPath?: string, envFiles?: string[], serviceEnvDiscovery?: boolean }} options
 *   `manifests` is a test seam only: production reads the two committed files beside this module.
 *   `pathAliases` is the rehearsal's prefix list (`--path-alias <old>=<new>`, repeatable): a malformed
 *   pair is a usage problem (exit 2, nothing written), exactly as the CLI sees it.
 *   `legacySource` is the legacy install's own checkout: its owner overlay and manifest are
 *   read as text for the default of every setting this build changed, and the effective value is
 *   pinned into the target `.env` (`pinnedDefaults`).
 *   `hostMaps` is the exact host rewrite list for the URLs those settings come from
 *   (`--host-map <oldHost>=<newHost>`, repeatable): the migrator holds no endpoint of its own, so a
 *   URL read out of the legacy tree whose host no pair names is refused on a real `--apply` and
 *   otherwise noted and not written. A malformed pair is a usage problem (exit 2, nothing written).
 *   `exec`, `integrations`, `service`, `serviceDeps`, `fs`, `now`, `port`, `isAlive`, `platform`,
 *   `uid`, `homedir` and `crash` are the seams the tests inject (no system change without them);
 *   `portOpen(port)` and `legacyPid` are the two extra readings the `quiesce` step's down-check takes:
 *   the port reading defaults to "nothing answers" so a migrate run never opens a connection
 *   of its own to a live service port, and `legacyPid` overrides the pid the run reads out of the
 *   legacy tree's own `*.pid` files;
 *   `legacyCheckout` (default `legacySource`) is the checkout whose workers the quiesce step stops, and
 *   `checkoutCtx` that routine's seams (quiesce-checkout.js);
 *   `homedir` is the HOME `--apply`/`--rollback`/`--finalize` are allowed to change outside
 *   `--sandbox`, and defaults to the machine's own HOME.
 *   `to` is the destination of `--backup` (the backup directory) and of `--restore` (the directory
 *   restored into); `scratch` is `--rehearse`'s scratch dir (default: a fresh one under the system
 *   temp dir) and `keep` keeps it after a successful run instead of deleting it.
 *   `brainSource` (`--brain-source <path>`) chooses between two non-empty brain candidates;
 *   `unitPath`, `plistPath` and `envFiles` are the legacy service definition's paths, which
 *   layout-source reads to resolve the real data/brain dirs — inputs, so a test feeds
 *   fixtures. `serviceEnvDiscovery` turns `defaultServiceEnvPaths` (this machine's own unit/plist) on
 *   or off outright; by default it runs exactly when `--from` is inside the run's `homedir`, so a run
 *   against a fixture home never reads the machine's real service definition. `sourceLayout` is an
 *   ALREADY resolved layout (`{ dataDir, brainDir, brainFile }`, paths relative to `--from`), honoured
 *   ahead of every env source: `--rehearse` resolves the real home and re-bases the answer onto its copy.
 * @returns {Promise<object>} the result object (also the --json payload)
 */
async function runMigrate(options = {}) {
  const result = S.newResult(options.dryRun);
  // `staleStaging` is the run's report of the staging roots it swept (run-staging.js): an empty array
  // on every verdict, filled in by `checkStagingOption` / `sweepStaging`.
  result.staleStaging = [];
  // The run's own SQLite temp files and staging dirs (run-staging.js), created for the WHOLE run and
  // released on every verdict -- including a throw (an unreadable source database is converted below,
  // but any other crash must not leave the run's private copies of the owner's data on disk either).
  const tmpPin = S.createRunStaging({ options, result, fsImpl: options.fs || fs, log: options.log || (() => {}) });
  try {
    // The caller-named staging directory is validated HERE -- an ARGUMENT check, run for EVERY mode
    // before any verb dispatch, exactly where it ran before the stale sweep moved later. It stats the
    // one path the caller named and scans no TMPDIR, so a `--status` (or any staging-free verb) with a
    // bad `--staging-dir` still refuses with exit 2 (run-staging.js `checkStagingOption`). The sweep
    // itself runs later, from `migrateInto`, after every argument check below it.
    const stagingCheck = S.checkStagingOption({ options, result, fsImpl: options.fs || fs });
    if (stagingCheck) {
      result.exitCode = stagingCheck.exitCode;
      result.refusals.push(stagingCheck.reason);
      (options.log || (() => {}))(S.formatMigrate(result));
      return result;
    }
    return await mergeStep.migrateInto(options, result, tmpPin);
  } catch (error) {
    result.ok = false;
    // An unreadable SOURCE database ("file is not a database") is not a bug in this
    // program -- it is a source the migrator cannot read, so it is a NAMED exit-1 refusal carrying the
    // file's path, never the exit-3 internal error the same throw would otherwise become. Every site
    // that opens a source database in the plan path (census.js, engine.js's planDb, the nested
    // snapshot, verify.js) converts through nested-sqlite.js's opener, so this one place sees them
    // all. Anything else keeps today's behaviour: a crash is a crash.
    const unreadable = S.isUnreadableDatabaseError(error);
    result.exitCode = unreadable ? 1 : S.INTERNAL_EXIT_CODE;
    if (unreadable) {
      result.refusals.push(error.message);
    } else {
      result.error = {
        name: (error && error.name) || 'Error',
        message: (error && error.message) || String(error),
        // The frames make an internal error diagnosable from the run alone, in every mode: a --sync run
        // converts the inner apply's exit 3 into its OWN result, so the stack would otherwise be lost
        // once the process exits. Frames and the error's own message only -- never a cell value.
        stack: (error && typeof error.stack === 'string') ? error.stack : null,
      };
      result.refusals.push(`internal error: ${result.error.name}: ${result.error.message}`);
    }
    if (typeof options.onInternalError === 'function') options.onInternalError(error);
    (options.log || (() => {}))(S.formatMigrate(result));
    return result;
  } finally {
    // Whatever the verdict -- a refusal, a converted unreadable source, or a crash -- the run's own
    // directory goes with it (run-staging.js: the drop is idempotent, the inner one already ran).
    tmpPin.drop();
  }
}

// Every `*.pid` under the legacy install whose pid is alive: a running legacy server owns the data
// dir we are about to copy, so the run refuses instead of copying a moving target. `--sandbox` skips
// the check (the caller has already arranged a still copy).
function runningSourcePids({ fromDataDir, sourceRoot, fsImpl, isAlive }) {
  const dirs = [fromDataDir, path.join(fromDataDir, 'run'), path.join(sourceRoot, 'run')];
  const out = [];
  for (const dir of dirs) {
    let names;
    try {
      names = fsImpl.readdirSync(dir);
    } catch {
      continue; // expected: a legacy install need not have a run/ directory
    }
    for (const name of names) {
      if (!name.endsWith('.pid')) continue;
      const file = path.join(dir, name);
      let text;
      try {
        text = fsImpl.readFileSync(file, 'utf8');
      } catch {
        continue; // expected: an unreadable pid file names no holder
      }
      const pid = Number.parseInt(String(text).trim().split(/\s+/)[0], 10);
      if (Number.isInteger(pid) && isAlive(pid)) out.push({ file, pid });
    }
  }
  return out;
}

// The legacy service job, by the exact label the injected brand pair carries (brand.js's
// addition). darwin uses launchd; linux uses the systemd user unit (`serviceUnit`, falling back to
// `<label>.service`).
function legacyServiceCommands({ legacy = {}, platform, uid, home }) {
  const label = legacy.serviceLabel || null;
  if (platform === 'darwin') {
    return {
      label,
      stop: label && { file: 'launchctl', args: ['bootout', `gui/${uid}/${label}`] },
      start: label && { file: 'launchctl', args: ['bootstrap', `gui/${uid}`, path.join(home, 'Library', 'LaunchAgents', `${label}.plist`)] },
    };
  }
  const unit = legacy.serviceUnit || (label ? `${label}.service` : null);
  return {
    label: unit,
    stop: unit && { file: 'systemctl', args: ['--user', 'stop', unit] },
    start: unit && { file: 'systemctl', args: ['--user', 'enable', '--now', unit] },
  };
}

// ---- Quiesce the source, then prove it stayed quiet --------------
//
// The legacy job used to be stopped in step 8, AFTER the snapshot, and the only guard was the
// preflight pid check (runningSourcePids) -- which is not re-checked, and which cannot see a
// supervisor with `Restart=on-failure` bring the server straight back during steps 2-7. Everything
// written after the snapshot was then silently missing from the copy. `quiesce` stops the job first
// and requires the down-check (rehearse.js `serviceDownProbe`) to read DOWN; the post-verify check
// below re-reads both the probe and every source database's (size, mtime) / `-wal` size.

// The pid the legacy install recorded for its own server, read from the same run dirs
// runningSourcePids scans (`.pid` files under the data dir, `data/run` and `<sourceRoot>/run`).
// Read-only; null when the tree records none. A pid that is already gone is the normal case: the
// preflight refused a live one, and this run just stopped the job.
function readLegacyPid({ fromDataDir, sourceRoot, fsImpl }) {
  const dirs = [fromDataDir, path.join(fromDataDir, 'run'), path.join(sourceRoot, 'run')];
  for (const dir of dirs) {
    let names;
    try {
      names = fsImpl.readdirSync(dir).sort();
    } catch {
      continue; // expected: a legacy install need not have a run/ directory
    }
    for (const name of names) {
      if (!name.endsWith('.pid')) continue;
      let pid;
      try {
        pid = Number.parseInt(String(fsImpl.readFileSync(path.join(dir, name), 'utf8')).trim().split(/\s+/)[0], 10);
      } catch {
        continue; // expected: an unreadable pid file names no holder
      }
      if (Number.isInteger(pid)) return pid;
    }
  }
  return null;
}

// The three readings the down-check takes, as one options object for serviceDownProbe. `label` and
// `unit` are both the label legacyServiceCommands resolved: the probe reads the darwin one off
// `label` and the linux one off `unit`, so one value serves both. Under `--sandbox` they are both
// null: no command is executed, so the supervisor reading would be a stub's answer rather than the
// machine's, and the check must not turn one into a refusal (a rehearsal stops nothing).
function probeOptions({ supervisorLabel, port, pid, platform, uid, exec, isAlive, portOpen }) {
  return {
    label: supervisorLabel,
    unit: supervisorLabel,
    port,
    pid: Number.isInteger(pid) ? pid : null,
    platform,
    uid,
    exec,
    isAlive,
    portOpen,
  };
}

// What a probe that did not read DOWN is still seeing. Names the reading, never a value.
function describeStillUp(probe) {
  const up = [];
  if (probe.port.open) up.push(`port ${probe.port.port} still answers`);
  if (probe.process.alive) up.push(`pid ${probe.process.pid} is still alive`);
  if (probe.supervisor.running === true) up.push(`the supervisor still reports ${probe.supervisor.name} running`);
  return up;
}

// One source database's (size, mtime) and its `-wal` size. Read-only; null when the file is gone.
function fingerprintSourceDb(file, fsImpl) {
  let stat;
  try {
    stat = fsImpl.statSync(file);
  } catch {
    return null; // HANDLE: a database that vanished is reported by the comparison, not here
  }
  let wal = 0;
  try {
    wal = fsImpl.statSync(`${file}-wal`).size;
  } catch {
    wal = 0; // expected: a checkpointed database has no -wal beside it
  }
  return { size: stat.size, mtimeMs: stat.mtimeMs, wal };
}

// Every migrated source database's fingerprint, keyed by the name and path the run reports. Taken
// just before the snapshot step and compared after verify-dbs.
function fingerprintSourceDbs(dbEntries, fsImpl) {
  return dbEntries.map(({ entry }) => ({ name: entry.name, src: entry.src, ...fingerprintSourceDb(entry.src, fsImpl) }));
}

// The refusals for the sources that moved under the copy: one line per database, the file named.
function sourceChangedRefusals(fingerprints, fsImpl) {
  const refusals = [];
  for (const before of fingerprints) {
    const after = fingerprintSourceDb(before.src, fsImpl);
    if (!after) {
      refusals.push(`the source database disappeared while it was being migrated: ${before.name} (${before.src})`);
      continue;
    }
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.wal !== after.wal) {
      refusals.push(`the source database changed while it was being migrated: ${before.name} (${before.src}); it was written after the snapshot, so the copy is missing those writes`);
    }
  }
  return refusals;
}

// The `quiesce` step body: stop the legacy job, then require the down-check to read DOWN.
// Returns the step outcome; the caller journals it.
//
// The source fingerprints are taken HERE, after the down-check read DOWN, never before the stop:
// stopping the legacy server checkpoints SQLite (the `-wal` shrinks, the file's size and mtime move),
// so a fingerprint taken while it was still running would refuse every real apply. They are stored on
// the journal (`journal.quiesce.fingerprints`) so a RESUMED run compares against the ones ITS quiesce
// recorded — a write between the killed run and the resume is still caught — never against fresh ones.
async function runQuiesceStep({ commands, probeArgs, checkout, exec, sandbox, result, execCalls, now, journal, dbEntries, fsImpl, sourceRoot, respawn }) {
  const launchd = require('../../../launchd-job-control');
  // On darwin, CTM's own SIGTERM recovery helper re-bootstraps the legacy job as soon as
  // `bootout` returns, unless the brand's no-respawn sentinel is in place
  // (packages/ctm/lib/launchd-recovery.js noRespawnSentinelPath). Acquire the hold BEFORE the stop and
  // keep holding it for the rest of the run: the legacy job must not come back while the source is
  // being copied. A `--sandbox` run executes no command (its exec is a recording stub), so there is
  // nothing to hold and the settle poll would spin on that stub: it is skipped there, exactly as the
  // probe's supervisor reading is nulled out.
  const respawnHold = !sandbox && respawn && respawn.platform === 'darwin' && commands.label
    ? launchd.holdServiceRespawn({ home: respawn.home, brand: respawn.brand, fs: fsImpl })
    : null;
  const stopped = commands.stop ? exec(commands.stop.file, commands.stop.args, { sandbox }) : null;
  if (respawnHold) {
    // `bootout` returns before launchd has finished exiting the job, so wait for `print` to say it
    // is gone (65 s = the plist's ExitTimeOut 60 s plus slack) before the down-check reads the machine.
    // The settle poll needs a MILLISECOND clock (`now()` here is the run's ISO timestamp) and a sleep,
    // both injectable so a test never waits 65 s. Defaults are the real clock and a real timer. A job
    // that never finishes exiting is an operator-actionable refusal (exit 1), not an internal bug.
    try {
      await launchd.waitLaunchdJobGone({
        exec: (file, args) => exec(file, args, { sandbox }),
        svc: `${launchd.launchdDomain(respawn.uid)}/${commands.label}`,
        now: respawn.nowMs || (() => Date.now()),
        sleep: respawn.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
      });
    } catch (error) {
      const message = `the legacy job was stopped but did not exit: ${(error && error.message) || error}; wait for it to finish and run --apply again`;
      result.refusals.push(message);
      throw new S.StepRefusal(message);
    }
  }
  // The legacy CHECKOUT's workers outlive the service stop (quiesce-checkout.js): stopped here, before
  // the down-check and the fingerprints; a sandbox only lists them.
  const legacy = await S.stopLegacyCheckout({ ...checkout, sandbox });
  const probe = S.serviceDownProbe(probeArgs);
  result.quiesce = { legacy: commands, stopped, checkout: legacy.checkout, probe, at: now() };
  // The hold is the run's record that it deliberately kept the legacy job down; the rollback that
  // re-bootstraps the legacy job reads it back (lib/migrate/rollback.js) so it drops ONLY the sentinel
  // this run created (a pre-existing hold is not ours to remove).
  const respawnRecord = respawnHold ? { path: respawnHold.path, preexisting: respawnHold.preexisting } : null;
  if (respawnRecord) result.quiesce.respawnHold = respawnRecord;
  // Step 8 finds this already set and only adds what it started (the result's `service` block keeps
  // naming the legacy job, exactly as it did when this step owned the stop).
  result.service = { legacy: commands, stopped, started: null, execCalls: execCalls.length ? [...execCalls] : undefined };
  if (!probe.down) {
    // The refusal names what is still up, so the operator knows which reading to go and fix.
    const stillUp = `the legacy service is still up: ${describeStillUp(probe).join(', ')}; stop it and run --apply again`;
    result.refusals.push(stillUp);
    throw new S.StepRefusal(stillUp);
  }
  if (legacy.refusal) {
    result.refusals.push(legacy.refusal);
    throw new S.StepRefusal(legacy.refusal);
  }
  if (!commands.stop && !sandbox) result.refusals.push('the injected brand pair carries no legacy service label, so the legacy job was not stopped');
  const fingerprints = fingerprintSourceDbs(dbEntries, fsImpl);
  // The whole source tree too (source-walk.js): the DB fingerprints miss a non-DB file another writer
  // changes during the copy. The map stays in this process; the journal keeps its digest for a resume.
  const tree = sourceRoot ? S.lightTree(sourceRoot, fsImpl) : null;
  if (tree) Object.defineProperty(fingerprints, 'tree', { value: tree, enumerable: false });
  if (journal) journal.quiesce = { fingerprints, tree: tree ? S.treeDigest(tree) : null, at: result.quiesce.at };
  if (journal && respawnRecord) journal.quiesce.respawnHold = respawnRecord;
  return { postcondition: `legacy job stopped (${commands.label || 'no label'}), source proven quiet`, fingerprints };
}

// The post-verify quiet check: re-read the probe and compare every source database's
// fingerprint to the one taken at the snapshot. Any change is an exit-1 refusal naming the file, so
// a supervisor that restarted the server mid-run cannot be mistaken for a still source.
function assertSourceQuiet({ fingerprints, probeArgs, fsImpl }) {
  const refusals = sourceChangedRefusals(fingerprints, fsImpl);
  const probe = S.serviceDownProbe(probeArgs);
  if (!probe.down) refusals.push(`the legacy service came back up during the migration: ${describeStillUp(probe).join(', ')}`);
  return { refusals, probe };
}

// The quiesce step's inputs, resolved once. A run that may not change this machine (a data-only
// run) gets none of them: it never stops a service. `--sandbox` says the caller has already arranged a
// still copy (the preflight pid scan is skipped for the same reason), so neither its process reading nor
// its supervisor reading is taken: no command is executed, and the two readings that remain both say
// "nothing here". The source fingerprints are NOT here: the step body takes them, after the stop.
function quiesceInputs({ changesSystem, sandbox, brand, platform, uid, toHome, port, legacyPid, fromDataDir, sourceRoot, fsImpl, exec, isAlive, portOpen, legacySource, checkoutCtx, injectedPortOpen }) {
  if (!changesSystem) return { commands: null, probeArgs: null, checkout: null };
  const commands = legacyServiceCommands({ legacy: brand.legacy, platform, uid, home: toHome });
  const probeArgs = probeOptions({
    supervisorLabel: sandbox ? null : commands.label,
    port,
    pid: sandbox ? null : (legacyPid !== undefined ? legacyPid : readLegacyPid({ fromDataDir, sourceRoot, fsImpl })),
    platform,
    uid,
    exec,
    isAlive,
    portOpen,
  });
  // Only an INJECTED port reading is shared: the default "nothing answers" must not prove the port free.
  const checkout = { root: legacySource ? path.resolve(String(legacySource)) : null, port, checkoutCtx, portOpen: injectedPortOpen };
  return { commands, probeArgs, checkout };
}

// Run the quiesce step and return the fingerprints the post-verify quiet check must compare against
// A first run takes them in the step, after the down-check; a RESUMED run whose quiesce is
// already `done` reads them back out of the journal, so a write made between the killed run and the
// resume is still caught. A journal that records a finished quiesce with no stored fingerprints is an
// OLD journal (it predates the check): it refuses with the journal named rather than skipping the
// check silently. A data-only run (no commands) skips the step and returns null.
async function recordQuiesce({ run, quiesceCommands, probeArgs, checkout, exec, sandbox, result, execCalls, now, journal, dbEntries, fsImpl, targetRoot, sourceRoot, respawn }) {
  if (!quiesceCommands) {
    // A data-only run records the step undone, exactly like integrations/service below: it never stops
    // a service, so the later `--apply` that owns the stop finds it still to do.
    S.markStep(journal, 'quiesce', 'skipped', { at: now(), postcondition: S.DATA_ONLY });
    S.writeJournal(targetRoot, journal, fsImpl);
    return null;
  }
  const outcome = await run('quiesce', () => runQuiesceStep({ commands: quiesceCommands, probeArgs, checkout, exec, sandbox, result, execCalls, now, journal, dbEntries, fsImpl, sourceRoot, respawn }));
  const stored = (outcome && outcome.fingerprints) || (journal.quiesce && journal.quiesce.fingerprints) || null;
  // A RESUMED run has no tree map (it lived in the killed process): it compares the journaled digest.
  if (stored && !stored.tree && journal.quiesce && journal.quiesce.tree) Object.defineProperty(stored, 'treeDigest', { value: journal.quiesce.tree, enumerable: false });
  if (!stored) {
    const message = `refusing: the journal ${S.journalPath(targetRoot)} records the quiesce step as done but stores no source fingerprints, so the source cannot be proven still; stop the legacy service, remove that journal, and run --apply again`;
    result.refusals.push(message);
    throw new S.StepRefusal(message);
  }
  return stored;
}

// The install layout the service step starts: the target root the run just wrote, with the same
// shape lib/layout.js resolves (data under <root>/data).
function targetLayout({ targetRoot, targetDataDir, home }) {
  return {
    root: targetRoot,
    home,
    source: path.join(targetRoot, 'source'),
    pluginsDir: path.join(targetRoot, 'plugins'),
    dataDir: targetDataDir,
    dataIsDefault: true,
    logsDir: path.join(targetRoot, 'logs'),
    runDir: path.join(targetRoot, 'run'),
    marker: path.join(targetRoot, '.create-memda.json'),
    pidFile: path.join(targetRoot, 'run', 'ctm.pid'),
    logFile: path.join(targetRoot, 'logs', 'ctm.log'),
  };
}

// ---- the verify-dbs step ---------------------------------------------------------------------
//
// Moved verbatim out of migrateInto (the file is at its size cap): the step body, the refusal text and
// the quiet re-check are exactly what ran inline before, with the locals it closed over passed in
// as one object. It is callable outside the step runner, which is why it is not part of it: a RESUMED
// run skips the step (its postcondition already holds) but still has to report `verify ok` for the whole
// run, and the verifier is read-only.

/**
 * @returns {{ postcondition: string }}
 */
function runVerifyDbsStep({ dbEntries, fromDataDir, toDataDir, brand, fromHome, toHome, classes, pathAliases, maps, result, sourceFingerprints, probeArgs, fsImpl, carry = null, journal = null, stagingDir = null, sessionsFolds = null, deltaChecks = false }) {
  let verify;
  // The cross-database pass runs in the transform-dbs step, so a RESUMED run
  // finds its report in the journal -- the verifier's subtraction for the rows it moved depends on it.
  if (journal && !result.crossDb && journal.crossDb) result.crossDb = journal.crossDb;
  // The paths the file step carried out of the pinned dir, read off the
  // run's own plan result (`planFileStep` put it there), so the verifier expects the adopted location
  // only for a file that is really there.
  const pinnedPaths = (result.files && result.files.pinnedDirAdopt && result.files.pinnedDirAdopt.paths) || null;
  // The archive moves the file step decided, read off the same plan result, so the verifier
  // expects `<target>/legacy-archive/...` for exactly the entries the run archived.
  const archivePaths = (result.files && result.files.archivePaths) || null;
  try {
    verify = verifyMigrated({
      // A plugin-declared database is verified through the manifest it was migrated
      // through, so `classes` travels with the entry; `identityCarry` (identity-carry.js) rides the same
      // way -- the cells the real run re-stamped after the class maps ran, none at all for a rehearsal.
      items: dbVerifyItems({ dbEntries, maps, carry, targetRoot: path.dirname(toDataDir), archiveDir: S.archiveDirName, crossDb: result.crossDb || null, pages: deltaChecks ? S.pageByEntry(result) : null }),
      maps,
      fromDataDir,
      toDataDir,
      brand,
      fromHome,
      toHome,
      classes,
      pathAliases,
      // The run's own staging root: the verifier reads each source database through a private copy of
      // it, and that copy belongs under the run, not in the system temp dir (run-staging.js).
      stagingDir,
      // The clash groups (data only; the verifier re-implements what a group means).
      sessionsFolds,
      // The paths the file step carried out of the pinned dir, so the
      // verifier expects the adopted location only for a file that is really there.
      pinnedPaths,
      // The same, for the entries the file step archived (data only).
      archivePaths,
    });
  } catch (error) {
    // HANDLE: the write already happened; report the verifier's refusal instead of throwing mid-run.
    result.verify = { ok: false, mismatches: 0, dbs: [], error: String((error && error.message) || error) };
    result.refusals.push(`verify failed: ${result.verify.error}`);
    result.partial = true;
    throw new S.StepRefusal(result.verify.error);
  }
  // `result.verify` keeps exactly its documented shape ({ ok, mismatches, dbs }): the verifier's
  // own subtraction count stays INSIDE its per-database/per-table result (verify.js `regenerated`),
  // and the rows this run dropped are reported on the result's top-level `regenerated` block and in
  // the human summary. Nothing here is a mismatch, and nothing here is ever a value.
  result.verify = { ok: verify.ok, mismatches: 0, dbs: verify.dbs.map((db) => db.target) };
  for (const db of verify.dbs) {
    result.verify.mismatches += db.result.mismatches.length;
    const match = result.dbs.find((item) => item.target === db.target);
    if (match) match.verify = { ok: db.result.ok, mismatches: db.result.mismatches.length };
    if (!db.result.ok) result.refusals.push(`verify ${db.target}: ${db.result.mismatches.length} mismatch(es)`);
  }
  // A migrated DB that was not verified is a refusal, not a pass: the verified set must be
  // exactly the migrated set (this is what makes `verify.dbs` trustworthy as evidence).
  const migratedNames = dbEntries.map(({ entry }) => maps.mapName(entry.name)).sort();
  const covered = [...result.verify.dbs].sort().join('\u0000') === migratedNames.join('\u0000');
  if (!covered) result.refusals.push(`verify covered ${result.verify.dbs.length} of ${migratedNames.length} migrated database(s)`);
  if (!verify.ok || !covered) {
    result.partial = true;
    throw new S.StepRefusal(`verify covered ${covered ? result.verify.dbs.length : 0} database(s)`);
  }
  // The DBs verified, so prove the source STAYED quiet for the whole copy. The probe is
  // re-read and every source database's (size, mtime) / `-wal` size is compared to the snapshot's:
  // a supervisor that restarted the server mid-run, or a writer that opened the file directly, is
  // an exit-1 refusal naming the file, never a copy that silently misses those writes.
  if (sourceFingerprints) {
    const quiet = assertSourceQuiet({ fingerprints: sourceFingerprints, probeArgs, fsImpl });
    if (quiet.refusals.length) {
      result.refusals.push(...quiet.refusals);
      result.quiesce = { ...(result.quiesce || {}), afterProbe: quiet.probe };
      result.partial = true;
      throw new S.StepRefusal(`the source was not still: ${quiet.refusals.join('; ')}`);
    }
  }
  return { postcondition: `${result.verify.dbs.length} database(s) verified, source still quiet` };
  }
exports.planFileStep = planFileStep;
exports.sessionsBakStage = sessionsBakStage;
exports.archivePathDescriptors = archivePathDescriptors;
exports.recordCollisions = recordCollisions;
exports.setAsideDropsFor = setAsideDropsFor;
exports.dbVerifyItems = dbVerifyItems;
exports.verifyMigrated = verifyMigrated;
exports.runMigrate = runMigrate;
exports.runningSourcePids = runningSourcePids;
exports.legacyServiceCommands = legacyServiceCommands;
exports.readLegacyPid = readLegacyPid;
exports.probeOptions = probeOptions;
exports.describeStillUp = describeStillUp;
exports.fingerprintSourceDb = fingerprintSourceDb;
exports.fingerprintSourceDbs = fingerprintSourceDbs;
exports.sourceChangedRefusals = sourceChangedRefusals;
exports.runQuiesceStep = runQuiesceStep;
exports.assertSourceQuiet = assertSourceQuiet;
exports.quiesceInputs = quiesceInputs;
exports.recordQuiesce = recordQuiesce;
exports.targetLayout = targetLayout;
exports.runVerifyDbsStep = runVerifyDbsStep;
