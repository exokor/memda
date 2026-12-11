'use strict';

// The migrator's RUN SETUP: what the caller's options mean before anything is read -- the two
// committed manifests (read EXACTLY as committed), the result skeleton every verb fills in, the
// constants the run and the human summary share, and the two seams that leave this process (the exec
// recorder, and the integrations/service resolvers).
//
// This is the ONE place that decides whether a run may reach the real service manager; every
// other default here is inert. Nothing in this module writes a byte.
//
// Moved verbatim out of index.js (the file is at its size cap). Published beside the rest of
// lib/migrate/, so it requires only node: builtins, siblings in this directory, and the one installer
// module it must drive -- ../service.js, required LAZILY inside `resolveRunSeams` so a data-only run
// never loads it (the same rule index.js states for itself).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadIntegrations, describeSource } = require('./plan-stage');
const { resolveLegacyLayout } = require('./layout-source');

const DATA_DIR_NAME = 'data';
const { readJournal, MIGRATE_DIR_NAME } = require('./journal');
const { setAsideRefusal } = require('./set-aside');

// An unexpected throw is a bug, not a refusal: a caller (the parity harness, a test) must be able to
// tell a crash from the exit-1 refusal a real install is expected to produce.
const INTERNAL_EXIT_CODE = 3;
// How many refusal lines the human summary prints before it counts the rest.
const LOG_REFUSAL_LIMIT = 20;

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// The two committed manifests, keyed by CURRENT names, read EXACTLY as they are: no consumer
// re-keys them. census.js, engine.js, files.js and verify.js each map a source name themselves
// (`mapName(source)`), so a source that still spells the legacy brand resolves through the same
// manifest. Re-keying here was wrong: it only worked where the brand pair was the identity, and it
// broke the real cross-brand run (verify looked the source name up in an inverse-mapped manifest).
//
// `overrides` is a test seam: the export-shaped manifests a test builds by renaming the committed
// file's TEXT the way the export's transform renames it. Production passes nothing.
function readManifests(overrides) {
  return {
    columns: (overrides && overrides.columns) || readJson(path.join(__dirname, 'column-classes.json')),
    files: (overrides && overrides.files) || readJson(path.join(__dirname, 'file-classes.json')),
  };
}

function newResult(dryRun) {
  return {
    ok: false,
    exitCode: 2,
    dryRun: Boolean(dryRun),
    verb: null,
    // The rehearsal's `--path-alias` pairs, normalized to `[{ from, to }]` (longest applied first):
    // part of the result so a caller can see exactly which prefixes the run rewrote.
    pathAliases: [],
    // The exact host pairs (`{ from, to }`) a URL pinned out of the legacy tree is
    // redirected to; the migrator has no endpoint of its own to fall back on.
    hostMaps: [],
    source: { root: null, dataDir: null, brainDir: null, brainPath: null, resolvedFrom: null, carried: [], envSources: [] },
    target: { root: null, dataDir: null },
    census: { ok: false, unclassified: 0, uncovered: 0 },
    files: { entries: 0, unclassified: 0 },
    // The pre-existing target this run set aside (or would set
    // aside), and the outcome of the target-side file manifest check (`{ ok, checked, mismatches }`).
    setAside: null,
    filesVerify: null,
    // The run's own staging directory (`{ owner, dir, dryRun }`) and the disk pre-check's numbers
    // (`{ ok, need, targetBytes, stagingPeak, margin, measured, checks }`): bytes and paths only.
    staging: null,
    disk: null,
    // The brain candidates this run CARRIES as bytes instead of migrating -- a 0-byte
    // leftover, or the brain `--brain-source` did not pick (`{ src, dst, reason }`).
    brainCarried: [],
    dbs: [],
    // The two default-changed settings (telemetry, remote feedback), each with the legacy
    // install's effective value carried into the target `.env` (`value: null` when nothing was
    // pinned). `pinnedDefaultNotes` carries what this run had to assume, `legacySource` where the
    // legacy tree was found.
    pinnedDefaults: [],
    pinnedDefaultNotes: [],
    telemetryEndpoint: null,
    legacySource: null,
    // adopted/skipped legacy env keys and left-in-place dirs (names only).
    envAdopted: [],
    envSkipped: [],
    // `[{ path, entries, bytes, bytesComplete, ruling, reason }]`, nothing carried.
    leftInPlace: [],
    // `{ planned, unadopted }`, each entry `{ item, path, action }`; null until the
    // plan stage reports one (a `--apply`, a rehearsal's apply and a `--dry-run` report it, and a
    // non-empty `unadopted` list refuses a real `--apply`). With `--leave-unadopted-identity` the same
    // entries come back under `leftInPlaceByFlag` (action `left_in_place_by_flag`) and `unadopted` is
    // empty, so nothing refuses; `planned` is unchanged.
    identity: null,
    // a prior real-switch fix: the integrations PLAN's refusals, captured at
    // plan time so a real `--apply` refuses a client config the step will not reformat BEFORE the
    // staged target is renamed onto the real home (the same plan the integrations step re-uses). Empty
    // until the plan stage computes one; the integrations step keeps its own check as a last guard.
    integrationPlanRefusals: [],
    // The UNDECLARED nested databases the file step snapshotted instead of byte-copying
    // (`[{ rel, tables, brandCells, pathCells }]`, counts only). A declared one is an engine DB instead
    // (`result.dbs`); nothing here is ever rewritten.
    nestedDbs: [],
    // The agent's canonical config file (`<targetRoot>/source/<agent package dir>/<current name>`):
    // planned here and written with the file step. `agentConfig` is the result-safe summary (no file
    // content: the result is the --json payload, and the file holds the owner's own settings);
    // `agentConfigNotes` is what this run had to report about it.
    agentConfig: null,
    agentConfigNotes: [],
    agentConfigWritten: null,
    // The clean-shutdown marker this run left in the target data dir (boot-marker.js), so the new
    // install's first boot does not read an absent marker as an unclean previous exit. `{ written,
    // path, reason }`; null until the file step decides (null on a dry run, which writes nothing).
    cleanShutdownMarker: null,
    // The source groups a `$regenerable` table had to drop, one entry per (db, table) with counts
    // only: `{ db, table, groupBy, groups, rowsDropped, reason }` (engine.js writeValues). The
    // current build re-derives these rows on first run, so they are reported, never a refusal.
    regenerated: [],
    refusals: [],
    partial: false,
    // `steps` mirrors the journal; `journal` is the on-disk record; `lock` is the
    // apply lock's outcome; `integrations`/`service` are the last step's outcome; `rollback`/
    // `finalize` belong to those verbs.
    steps: [],
    journal: null,
    lock: null,
    integrations: null,
    service: null,
    // What the `quiesce` step did -- the legacy stop command it ran and the
    // down-check's three readings (`{ legacy, stopped, probe }`); null on a run that never reached it.
    quiesce: null,
  };
}

// The piped output of one exec call, recorded so a caller (and the tests) can see exactly which
// system command ran. It is the ONLY exec this module builds, for every verb; a caller
// that may reach the real service manager passes one (bin/create-memda.js passes lib/service-exec.js's
// `realMigrateExec`, which owns the guard).
function recordingExec(calls) {
  return (file, args = [], opts = {}) => {
    calls.push({ file, args: [...args], sandbox: opts.sandbox !== false });
    return { status: 0, stdout: '', stderr: '', sandbox: true };
  };
}

// ---- the three seams that leave this process -----------------------------------------------------
//
// Steps 7 (integrations) and 8 (service) are the only ones that leave this process: an explicit
// `--apply`, plus rollback/finalize, which undo them. Everything else -- no verb, `--dry-run`,
// `--status` -- is data only and must never construct a real exec or a real service call, so each
// seam's default is a recording stub unless this IS such a run. Moved out of migrateInto (the
// function is at its own-lines cap); the behaviour is exactly what ran inline before.
function resolveRunSeams({ options, sandbox, changesSystem, homedir }) {
  const integrations = options.integrations !== undefined ? options.integrations : (changesSystem ? loadIntegrations() : null);
  // This run owns the machine's service only when it is NOT
  // --sandbox AND the HOME it may change IS this machine's own HOME. An injected HOME is a copy the
  // run does not own -- a test's -- so nothing here may reach the real service manager.
  const realHome = !sandbox && homedir === path.resolve(os.homedir());
  const service = options.service !== undefined
    ? options.service
    : (changesSystem && realHome ? require('../service') : { startService: async () => ({ sandbox: true, started: false }) });
  const serviceDeps = options.serviceDeps !== undefined
    ? options.serviceDeps
    : (changesSystem && realHome ? require('../service').realServiceDeps() : {});
  const execCalls = [];
  // This module NEVER builds a real exec. Without an injected exec every verb records, so a
  // caller that forgets `sandbox` or `exec` cannot spawn anything; the real one is the CLI's to wire.
  const exec = typeof options.exec === 'function' ? options.exec : recordingExec(execCalls);
  return { integrations, service, serviceDeps, execCalls, exec };
}

// Step 1's SOURCE side, moved out of migrateInto (at its own-lines cap): resolve `--from` to the legacy
// install home and read the legacy source layout (layout-source.js, read-only). The provider-key
// carry/re-seal (provider-keys.js) stays in index.js: its staging child (`provider-keys-stage`) is one
// of run-staging.js's sweep names, and that file's drift check reads index.js's own call sites.
// Returns the refusal line to print (`usage` -> exit 2, `refusal` -> exit 1), or the resolved locals.
// Writes nothing except the read-only `result.source` summary.
function resolveSourceForRun({ options, brand, fsImpl, platform, homedir, tmpPin, result }) {
  // The run's `--leave-unadopted-identity` choice, recorded on the result here because this is the one
  // plan-stage helper the dispatcher hands BOTH the caller's `options` and the run's `result`;
  // `planIdentityForRun`/`planStageRefusals` read it off the result to decide how (and whether) the
  // unadopted identity list refuses. Recorded before the source checks so a later failure still reports
  // the choice the operator made.
  result.leaveUnadoptedIdentity = options.leaveUnadoptedIdentity === true;
  if (!options.from) return { usage: `--from is required: the legacy install home to copy (for example ~/${brand.legacy.homeDirName})` };
  const fromPath = path.resolve(String(options.from));
  if (!fsImpl.existsSync(fromPath)) return { usage: `--from does not exist: ${fromPath}` };
  if (!fsImpl.statSync(fromPath).isDirectory()) return { usage: `--from is not a directory: ${fromPath}` };
  const basename = path.basename(fromPath);
  let sourceRoot;
  if (basename === brand.legacy.homeDirName) sourceRoot = fromPath;
  else if (basename === DATA_DIR_NAME && path.basename(path.dirname(fromPath)) === brand.legacy.homeDirName) sourceRoot = path.dirname(fromPath);
  else return { usage: `--from must be a "${brand.legacy.homeDirName}" install home or its "${DATA_DIR_NAME}" dir, got: ${fromPath}` };
  const fromHome = path.dirname(sourceRoot);
  const layout = resolveLegacyLayout({ options, sourceRoot, brand, fsImpl, platform, homedir });
  if (!layout.ok) return { refusal: layout.refusals };
  const fromDataDir = layout.dataDir;
  if (!fsImpl.existsSync(fromDataDir) || !fsImpl.statSync(fromDataDir).isDirectory()) {
    return { usage: `--from has no readable ${DATA_DIR_NAME}/ directory: ${fromDataDir}` };
  }
  const brain = { path: layout.brainPath, identityPath: layout.identityPath, carried: layout.carried };
  result.source = { ...describeSource(sourceRoot, layout), pin: layout.pin || null };
  return { sourceRoot, fromHome, layout, brain };
}

// The non-empty-target preflight, moved out of migrateInto (at its own-lines cap). A non-empty target is
// refused UNLESS it is a resumed apply: the journal is the proof that THIS migrator, not a stranger, put
// the files there. `migrate/` itself is not "content" -- a concurrent apply creates the lock there
// before it writes its first journal, and that case must reach the lock check (which names the holder),
// not this exit-2 refusal. `--set-aside-existing-target` renames the pre-existing target
// aside (a single atomic move, never a delete or merge) and the run proceeds into a fresh one.
//
// A STAGED target (`--sync` / `--from-staged`) is this run's own private tree, never a stranger's, so
// neither the non-empty refusal nor the journal resume applies to it: the caller owns the stage.
//
// Pure: reads the target directory and returns the refusal line (a string), the journal to resume, and
// whether a set-aside is pending. Writes nothing.
function planTargetSetAside({ targetRoot, stagedTarget, options, fsImpl }) {
  const existingJournal = readJournal(targetRoot, fsImpl);
  let pendingSetAside = false;
  if (!stagedTarget && !existingJournal && fsImpl.existsSync(targetRoot)) {
    const foreign = fsImpl.readdirSync(targetRoot).filter((name) => name !== MIGRATE_DIR_NAME);
    if (foreign.length) {
      if (options.setAsideExistingTarget !== true) {
        return { refusal: setAsideRefusal(targetRoot), existingJournal, pendingSetAside: false };
      }
      pendingSetAside = true;
    }
  }
  return { existingJournal, pendingSetAside };
}

// `migrateInto` dispatches the sync verb and resolves the `--from-staged` switch, and both
// modules live under `lib/migrate/sync/`. They are re-exported from HERE (a flat sibling of index.js)
// rather than required directly: index.js's own dependency guard (tests/migrate-cli.test.js)
// allows node: builtins, three named installer modules and FLAT siblings only.
const { runSyncFrom } = require('./sync/run');
const { planFromStagedRun } = require('./sync/from-staged');

module.exports = {
  INTERNAL_EXIT_CODE, LOG_REFUSAL_LIMIT, readManifests, newResult, recordingExec, resolveRunSeams,
  planTargetSetAside, resolveSourceForRun, runSyncFrom, planFromStagedRun,
};

