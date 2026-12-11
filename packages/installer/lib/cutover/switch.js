'use strict';

// The per-machine switch as journaled steps: preflight ->
// quiesce -> [rehearse] -> migrate -> env -> service -> aux -> start -> verify (+ rollback, status).
//
// `rehearse` is the live-evidence window step: it runs only when the receipt that admitted the run
// is a LIVE one (backing 'live-evidence'), and it stops the writers, re-proves the now-quiesced source
// with the existing rehearsal code, and requires that strict evidence before anything is migrated. A
// quiesced-go receipt (backing 'quiesced-go') skips it -- the operator already rehearsed a quiesced
// source, so there is nothing to re-prove. A sealed stage (backing 'sealed-stage', the THIRD
// backing) also skips it: `--stage <dir>` is admitted by the stage's SEAL, not a receipt, and the staged
// apply's own window verify is the evidence.
// This module is the DRIVER: it decides the order, journals each step (postcondition first, so a
// re-run is idempotent; `started` before the effect and the undo info recorded with it), and refuses
// to run a service command in a sandbox. The heavy lifting is delegated -- the migrator
// (lib/migrate/index.js, verb 'apply'/'rollback') owns the data copy and the legacy service stop; the
// service kit (lib/service-unit.js) owns the unit/plist; the aux-units kit
// (lib/cutover/aux-units.js) owns the machine's OTHER user jobs that run legacy-checkout code. Each is
// called from ONE place so a change in one of them is a one-function edit.
//
// The SANDBOX GUARD is the safety contract: `--apply`/`--rollback` with effects
// run ONLY when EITHER `--home` holds the `.cutover-sandbox` marker the rehearsal harness creates OR
// the operator passed `--real-home`. Without either, this refuses before any write. Inside a sandbox
// the exec this module builds refuses `systemctl`/`launchctl` unless CUTOVER_FAKE_SERVICE_BIN names a
// directory of fakes that are invoked by absolute path -- a sandbox must never reach the real bus.

const nodeFs = require('node:fs');
const nodePath = require('node:path');
const nodeOs = require('node:os');
const nodeHttp = require('node:http');
const { CURRENT, LEGACY } = require('../brand');
const { InstallError } = require('../layout');
// The guarded exec, and the plain spawnSync it falls back to, live in service-exec.js now.
const { makeServiceExec, realRun } = require('../service-exec');
// The set-aside the migrator performs for a non-empty target home, and the one
// `<target>.pre-migrate-<UTC stamp>` name it moves the tree to. Both sides read the same constant, so
// the driver's report cannot drift from the path the migrator actually uses.
const { SET_ASIDE_PREFIX } = require('../migrate/set-aside');
// The staged-target switch reads an incremental sync stage's seal before it runs the
// `--apply --from-staged <stage>` apply (sync/state.js `sealStatus`); `readState` gives its recorded brain.
const { sealStatus, readState } = require('../migrate/sync/state');
// The rehearsal receipt's own read-only check. The switch reuses it rather than
// re-deriving freshness, so "the receipt is still valid for THIS code" has one definition.
const { checkReceipt, liveEvidenceGaps } = require('../migrate/receipt');
// The legacy job's stop/start pair, resolved by the migrator (`legacyServiceCommands`) so the in-window
// rehearsal step and the migrator's own quiesce/rollback cannot disagree about which label they act on.
const { legacyServiceCommands } = require('../migrate');
const serviceUnit = require('../service-unit');
const auxUnits = require('./aux-units');
const {
  stopCheckoutHelpers, stopCheckout, stopLegacyTree, switchSeams,
  probePortFree, waitPort, waitForAnswer, resolveRuntimeOptions, preflightRuntime,
  planCheckoutEnv,
} = require('./checkout-helpers');
// The no-data-loss half of the rollback (lib/cutover/rollback-keep.js): the migrated data home is
// SET ASIDE, never deleted, and a file a restore would overwrite is kept beside first.
const {
  SIBLING_SUFFIX, rollbackStamp, keepFileBeside, countFiles, planRollbackKeep, readJsonIfAny,
  finishRollbackKeep, removeNoRespawnMarker,
} = require('./rollback-keep');
// The switch's own journal IO lives in its own module now (switch.js is at the 1500-line cap and
// grows by one step). Re-exported below, so every existing caller of switch.js is unchanged.
const {
  JOURNAL_SCHEMA, JOURNAL_NAME, cutoverDir, journalFile, migrateJournalPath, writeDurable, readJournal, writeJournal,
} = require('./journal-store');
// The deferred post-switch integrity step, kept out of this file for the same reason.
const { integrityStep, INTEGRITY_EXIT_CODE } = require('./integrity-step');

// The seams stopCheckout reads live in checkout-helpers.js (`switchSeams`), together with the stop
// routine itself, so the switch file stays under its 1500-line cap.

const SANDBOX_MARKER = '.cutover-sandbox';
const ENV_BACKUP_SUFFIX = '.cutover-backup';
// 'skipped' marks a step this run deliberately did not perform; it is NOT `done` (the migrator's
// journal idiom), so a later apply finds it undone and runs it.
const STEP_STATES = Object.freeze(['started', 'done', 'skipped']);
// `gitconfig` carries the checkout-local landing.boxId, and sits right after `env` (both are
// cheap, reversible checkout-local config, before the service is touched).
const STEPS = Object.freeze(['preflight', 'quiesce', 'rehearse', 'migrate', 'env', 'gitconfig', 'service', 'aux', 'start', 'verify']);
// The live-evidence window step's name (STEPS[2]). Named so the journal, the rollback walk and the
// resume check all read the same string.
const WINDOW_STEP = 'rehearse';

// ---- journal (the migrator's idiom: tmp + fsync + rename, started-before-effect) ----------------
// The journal IO (`cutoverDir` / `journalFile` / `migrateJournalPath` / `writeDurable` /
// `readJournal` / `writeJournal`) moved to `./journal-store.js`, and is re-exported below. What stays
// here is the step-record bookkeeping, which reads `STEP_STATES`.

function stepRecord(journal, name) {
  return journal.steps.find((step) => step && step.name === name) || null;
}

function isStepDone(journal, name) {
  const record = stepRecord(journal, name);
  return Boolean(record && record.state === 'done');
}

function markStep(journal, name, state, { at, postcondition = null, undo } = {}) {
  if (!STEP_STATES.includes(state)) throw new InstallError(`unknown step state: ${state}`);
  let record = stepRecord(journal, name);
  if (!record) {
    record = { name, state, at, postcondition, undo: undo === undefined ? null : undo };
    journal.steps.push(record);
  } else {
    record.state = state;
    record.at = at;
    record.postcondition = postcondition;
    if (state === 'done' || state === 'skipped') delete record.failed;
    // The FIRST recorded undo of a step wins. `undo` is written at 'started', before the
    // effect, and must describe the PRE-effect state: a resumed run re-derives `prep.undo` from the
    // world the effect already changed, so overwriting the record would drop exactly the keys the
    // rollback needs (darwin's `restorePlist`). An existing object is only MERGED, and only for
    // keys it does not already carry.
    if (undo !== undefined) {
      if (record.undo === null || record.undo === undefined) {
        record.undo = undo;
      } else if (typeof record.undo === 'object' && typeof undo === 'object' && undo !== null) {
        for (const key of Object.keys(undo)) if (!(key in record.undo)) record.undo[key] = undo[key];
      }
    }
  }
  return record;
}

// ---- the guarded exec: the only path to systemctl/launchctl ------------------------------------
//
// The guarded exec itself moved to
// lib/service-exec.js, next to the migrator that now uses it too, and this module re-exports it so
// every caller and test is unchanged.

// True iff `child` is `parent` or lives under it (both already resolved).
function inside(parent, child) {
  const rel = nodePath.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !nodePath.isAbsolute(rel));
}

// The sandbox guard: nothing is written before these checks pass. Returns the
// refusal message, or null when the run may proceed. A read-only verb or a dry run never reaches an
// effect, so it is never guarded. Extracted from runSwitch, which is at its own-line budget.
function sandboxGuard({ fs, home, from, checkout, legacySource, sandboxMarker, realHome, verb, dryRun, userHome }) {
  const effects = verb === 'apply' || verb === 'rollback';
  if (!effects || dryRun) return null;
  if (sandboxMarker && realHome) {
    return 'refusing to run: a .cutover-sandbox marker and --real-home are mutually exclusive (the marker means "rehearse", --real-home means "change the real machine")';
  }
  if (sandboxMarker) {
    const real = (p) => {
      try { return fs.realpathSync(p); } catch { return nodePath.resolve(p); /* expected: a path that does not exist yet compares lexically */ }
    };
    const realUserHome = real(userHome || nodeOs.userInfo().homedir);
    const root = real(home);
    if (root === realUserHome) {
      return `refusing to run: ${nodePath.join(home, SANDBOX_MARKER)} is in the real HOME (${realUserHome}); a marker dropped there must not unlock effects`;
    }
    for (const [flag, value] of [['--from', from], ['--legacy-source', legacySource], ['--checkout', checkout]]) {
      if (!value) continue;
      if (!inside(root, real(value))) return `refusing to run: ${flag} ${value} is outside the sandbox HOME ${root}`;
    }
    return null;
  }
  if (!realHome) return `refusing to ${verb}: ${nodePath.join(home, SANDBOX_MARKER)} is not present and --real-home was not passed; this changes this machine's service and data home`;
  return null;
}

// The port probe, the answer poll and the node resolver live in checkout-helpers.js (re-exported below).

/**
 * Build the exec a service command goes through (lib/service-exec.js, which is the one definition of
 * the guard). `systemctl`/`launchctl` reach the real service manager ONLY when the operator passed
 * `--real-home`, and never for a mutating verb inside a test process; inside a sandbox they are
 * refused unless CUTOVER_FAKE_SERVICE_BIN names a directory holding a fake of the same basename,
 * invoked by absolute path. Every other file runs through the injected `run`.
 */

// ---- the env step: legacy checkout .env -> new checkout .env (key NAMES only, never a value) ----
// The pure .env helpers AND the predictable-refusal predicates live in lib/cutover/env-step.js (moved out
// to keep this driver under the file cap). Preflight/gitconfig/refusal helpers too.
const {
  FRESH_INSTALL_ONLY_KEYS, dropEnvKeys, envKeysOf, planEnv,
  PREDICTABLE_REFUSALS, REFUSAL_PREDICATES, LANDING_BOX_ID_KEY,
  preflightRefusalChecks, refusalStageNotSealed, refusalMigratorPlan, refusalTargetEnv,
  refusalDeleteRolledBack, gitconfigStep, undoGitConfig, integratorSeams, verifyLandingIntegrator, verifyPool,
  predictLiveFacts, legacyStaysUp, DEFAULT_STABILITY_WINDOW_MS, tailUnitLog,
  AGENT_CONFIG_FILES, agentConfigPlan, snapshotAgentConfig, restoreAgentConfig,
} = require('./env-step');

// ---- the fresh-green-receipt gate ----------------------------------------------------------

// The remedy every receipt refusal names.
const REHEARSE_HINT = 'run `create-memda migrate --rehearse` on this commit first';

// The verdict the switch reports (dry run) or acts on (apply). `file` is null when no `--receipt` was
// given. `summary` is the `result.receipt` payload; `refusal` is the one-line refusal, or null.
//
// Two kinds of receipt admit a switch, both bound to CODE (the migrator sha) and the receipt's own
// evidence:
//   * `backing: 'quiesced-go'` -- `switchReady` (go AND nothing changed): the existing path, a rehearsal
//     on an already-quiesced source. Nothing else is needed; the migrate proceeds straight through.
//   * `backing: 'live-evidence'` -- a LIVE evidence receipt meeting every green criterion (receipt.js
//     `liveEvidenceGaps`). It admits the operator to preflight and quiesce ONLY: the switch then stops
//     the writers and re-proves the quiesced source in the window (STEPS[2] `rehearse`) before migrating.
// Anything else backs nothing and is refused, naming the failing criteria.
//
// A THIRD backing, `sealed-stage`, is admitted by the stage's own seal, so it never reaches here.
//
// The gate binds CODE and EVIDENCE only. A receipt does not name an absolute source home --
// `buildRehearsalReceipt` (lib/migrate/receipt.js) writes `source.root` as the constant '.' and every
// path relative to it, deliberately, because a receipt is exported between machines and an absolute home
// is a privacy leak -- so there is no source-home field to refuse on.
function switchReceiptVerdict({ receiptCheck, file }) {
  if (!file) {
    return {
      summary: { file: null, ok: false, stale: false, switchReady: false, liveEvidence: false, backing: null, reason: 'no --receipt was given' },
      refusal: `--receipt <file> is required: the rehearsal receipt for this machine (a fresh quiesced go, or a live evidence receipt); ${REHEARSE_HINT}`,
    };
  }
  const outcome = receiptCheck({ file });
  const receipt = outcome.receipt || null;
  const ok = outcome.ok === true;
  const stale = outcome.stale === true;
  const switchReady = outcome.switchReady === true;
  const liveEvidence = outcome.liveEvidence === true;
  const backing = switchReady ? 'quiesced-go' : (liveEvidence ? 'live-evidence' : null);
  const go = receipt ? receipt.go === true : null;
  const sourceChangedTotal = receipt ? (receipt.sourceChangedTotal || 0) : null;
  // A schema-valid receipt that is neither a quiesced go nor live evidence: the rehearsal ran on a live
  // machine and did not meet every live-evidence criterion. Name the criteria it missed.
  const notBacking = ok && !backing;
  const gaps = notBacking ? liveEvidenceGaps(receipt) : [];
  const reason = outcome.reason
    || (notBacking ? `not a switch backing (go=${go}, ${sourceChangedTotal} source path(s) changed${gaps.length ? `; unmet live-evidence criteria: ${gaps.join(', ')}` : ''})` : null);
  const summary = {
    file,
    ok,
    stale,
    switchReady,
    liveEvidence,
    backing,
    reason,
    migratorSha: (outcome.current && outcome.current.sha256) || null,
    go,
    sourceChangedTotal,
  };
  // A stale receipt's own reason already names both hashes and the remedy ("re-run --rehearse on this
  // commit"), so it is reused verbatim; every other "not ok" adds the remedy.
  if (!ok) return { summary, refusal: stale ? reason : `${reason}; ${REHEARSE_HINT}` };
  if (notBacking) return { summary, refusal: `${file} is a rehearsal receipt for this code but ${reason}; ${REHEARSE_HINT}` };
  return { summary, refusal: null };
}

// The run's evidence gate: which backing admits this switch, and (on a genuine refusal) the result to
// return it. Returns `{ backing, refused }` and fills `result.receipt` with the verdict. A `--stage
// <dir>` is admitted by the stage's SEAL, not a receipt: the seal plus the staged apply's own
// window verify is the evidence, so no `--receipt` is needed (one given alongside is ignored -- the
// stage wins) and no in-window rehearsal runs. Without `--stage` the receipt is required, as before.
function evidenceGate({ verb, options, result, note, refuse, readSeal }) {
  if (verb !== 'apply' && verb !== 'dry-run') return { backing: null, refused: null };
  if (options.stage) {
    const stage = nodePath.resolve(String(options.stage));
    const seal = readSeal(options.stage);
    const sealedAt = seal.ok ? ((seal.sealed && seal.sealed.at) || null) : null;
    const baseId = seal.ok ? (seal.baseId || null) : null;
    result.receipt = seal.ok
      ? { file: null, backing: 'sealed-stage', stage, sealedAt, baseId }
      : { file: null, backing: null, stage, reason: seal.reason };
    if (options.receipt) note(`--receipt ${nodePath.resolve(String(options.receipt))} is ignored: --stage ${stage} is the backing here (a sealed stage needs no receipt)`);
    if (verb === 'apply') {
      if (!seal.ok) return { backing: null, refused: refuse(`stage_not_sealed: ${seal.reason}`) };
      note(`stage ${stage} is sealed (sealed ${sealedAt}, base ${baseId}); the staged apply needs no rehearsal receipt`);
    } else if (!seal.ok) {
      note(`dry run: the switch would refuse -- stage_not_sealed: ${seal.reason}`);
    } else {
      note(`dry run: stage ${stage} is sealed (sealed ${sealedAt}, base ${baseId}); the staged apply needs no rehearsal receipt`);
    }
    return { backing: seal.ok ? 'sealed-stage' : null, refused: null };
  }
  const verdict = switchReceiptVerdict({
    // A test seam only: the CLI never sets it, so production always uses the real checkReceipt.
    receiptCheck: typeof options.receiptCheck === 'function' ? options.receiptCheck : checkReceipt,
    file: options.receipt ? nodePath.resolve(String(options.receipt)) : null,
  });
  result.receipt = verdict.summary;
  const backing = verdict.summary.backing;
  if (verb === 'apply') {
    if (verdict.refusal) return { backing, refused: refuse(verdict.refusal) };
    const live = backing === 'live-evidence';
    note(`receipt ${verdict.summary.file} (migrator ${verdict.summary.migratorSha ? String(verdict.summary.migratorSha).slice(0, 12) : 'unreadable'}) backs this switch as ${backing}`);
    if (live) note('a live receipt admits this switch to preflight and quiesce; it will stop the writers and re-rehearse the quiesced source before migrating');
  } else if (verdict.refusal) {
    note(`dry run: the switch would refuse -- ${verdict.refusal}`);
  } else if (backing === 'live-evidence') {
    note('dry run: a live-evidence receipt would make this switch stop the writers and re-rehearse the quiesced source before migrating');
  } else {
    note(`dry run: receipt ${verdict.summary.file} is a fresh green go for this code`);
  }
  return { backing, refused: null };
}

// ---- the run ----------------------------------------------------------------------------------

function newResult(dryRun, verb) {
  return {
    ok: false,
    exitCode: 2,
    dryRun: Boolean(dryRun),
    verb: verb || (dryRun ? 'dry-run' : 'apply'),
    home: null,
    checkout: null,
    legacySource: null,
    steps: [],
    refusals: [],
    notes: [],
    // Runtime refusals observable now -- live legacy workers, a non-legacy port holder
    // -- as `{ kind: 'workers'|'port_holder', ... }`. A dry run reports them; they are not refusals here.
    predicted: [],
    journal: null,
    // The migrator's set-aside record for THIS run (`{ action, from, to, at, files }`), or null when
    // the target home was empty. A rollback reports the migrator's own restore under
    // `result.migrateRollback.setAside`.
    setAside: null,
    env: null,
    // The landing.boxId this run carried (`{ key, value, cwd }`), or null.
    gitconfig: null,
    service: null,
    aux: null,
    start: null,
    verify: null,
    quiesce: null,
    rollbackCommand: null,
    // Which rehearsal receipt backs a switch (`{ok, stale, switchReady, file, reason, migratorSha,
    // go, sourceChangedTotal}`), or null for the verbs that do not gate on one (status/rollback).
    receipt: null,
    // The rollback's own report: what it restored, and (requirement: never delete) the agent-config
    // files it kept beside a restore, the folder the new home was set aside in, and what
    // `--delete-rolled-back` deleted.
    agentConfigRestored: null,
    agentConfigKept: [],
    migrateRollback: null,
    deleteRolledBack: null,
    sandbox: { marker: false, realHome: false, fakeServiceBin: false },
  };
}

// The legacy brain a sync stage RECORDED (state.json `dbs[<brain file>].baseSnap`, relative to the legacy
// source root), or null when it recorded none; null keeps the migrator's own resolution and refusal.
function stageRecordedBrain(stage, brand, fs) {
  let state;
  try {
    state = readState(stage, fs);
  } catch {
    return null; // HANDLE: a broken state is the seal's refusal to report, not this reader's
  }
  const names = new Set([brand.legacy && brand.legacy.brainDbFile, brand.current && brand.current.brainDbFile].filter(Boolean));
  for (const [file, rec] of Object.entries((state && state.dbs) || {})) {
    if (!rec || typeof rec.baseSnap !== 'string' || rec.baseSnap === '') continue;
    if (names.has(nodePath.basename(file))) return rec.baseSnap;
  }
  return null;
}

// The journal this run resumes, or null to start fresh. A rolled-back run is finished history, not a
// run to resume: its steps still read `done`, so resuming over it would skip every step. Archive it
// beside the live journal first.
function resumableJournal(ctx) {
  const previous = readJournal(ctx.home, ctx.fs, ctx.brand);
  if (!previous || previous.state !== 'rolled-back') return previous;
  const file = journalFile(ctx.home, ctx.brand);
  const archived = `${file}.${String(ctx.now()).replace(/[^0-9A-Za-z]/g, '')}.rolled-back`;
  if (!ctx.dryRun) ctx.fs.renameSync(file, archived);
  ctx.note(`archived the rolled-back journal to ${archived}; this apply starts from preflight`);
  return null;
}

/**
 * Run one switch verb. Returns the result object (also the --json payload); exit codes like migrate:
 * 0 ok, 1 refused/failed, 2 usage or safety problem (nothing written).
 */
async function runSwitch(options = {}) {
  const fs = options.fs || nodeFs;
  const brand = options.brand || { legacy: LEGACY, current: CURRENT };
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const now = typeof options.now === 'function' ? options.now : () => new Date().toISOString();
  const log = options.log || (() => {});
  const verb = options.verb || (options.dryRun ? 'dry-run' : 'apply');
  const result = newResult(options.dryRun, verb);
  // refusal-class: runtime usage: an unusable flag combination is only known once the flags are parsed
  const usage = (message) => { result.refusals.push(message); result.exitCode = 2; log(message); return result; };
  // refusal-class: runtime the sandbox guard and the evidence gate decide at run time, from the world
  const refuse = (message) => { result.refusals.push(message); result.exitCode = 1; log(message); return result; };
  const note = (message) => { result.notes.push(message); log(message); };

  // `--delete-rolled-back <path>` is rollback-only: it deletes exactly the folder a rollback recorded
  // in the journals, and it is the ONLY place in the cut-over path that deletes anything. A usage
  // problem (exit 2, nothing written) anywhere else.
  if (options.deleteRolledBack !== undefined && options.deleteRolledBack !== null) {
    if (verb !== 'rollback') return usage('--delete-rolled-back is only for `switch --rollback`: it deletes exactly the folder a rollback set aside, and nothing else ever deletes one');
    if (String(options.deleteRolledBack).trim() === '') return usage('--delete-rolled-back needs a path: the exact rolled-back folder a rollback recorded');
  }

  if (!options.home) return usage('--home is required: the HOME the new checkout runs from');
  if (!options.checkout) return usage('--checkout is required: the new checkout the service runs from');
  const home = nodePath.resolve(String(options.home));
  const checkout = nodePath.resolve(String(options.checkout));
  result.home = home;
  result.checkout = checkout;
  result.legacySource = options.legacySource ? nodePath.resolve(String(options.legacySource)) : null;

  const sandboxMarker = fs.existsSync(nodePath.join(home, SANDBOX_MARKER));
  const realHome = options.realHome === true;
  result.sandbox = { marker: sandboxMarker, realHome, fakeServiceBin: Boolean(env.CUTOVER_FAKE_SERVICE_BIN) };
  const from = options.from ? nodePath.resolve(String(options.from)) : nodePath.join(home, brand.legacy.homeDirName);

  if (verb === 'status') return runStatus({ fs, brand, home, result, log });

  // The guard: nothing is written before these checks pass.
  const guard = sandboxGuard({ fs, home, from, checkout, legacySource: result.legacySource, sandboxMarker, realHome, verb, dryRun: options.dryRun === true, userHome: options.userHome });
  if (guard) return refuse(guard);
  result.rollbackCommand = `create-memda switch --checkout ${checkout} --legacy-source ${result.legacySource || '<legacy checkout>'} --home ${home} --rollback`;

  // The run's backing (evidenceGate) is read HERE, after the sandbox guard and before
  // `ctx`/preflight, so a refusal writes nothing; the seal reader is shared with the migrate step.
  const readSeal = options.sealStatus || ((stageDir) => sealStatus(stageDir, { fs }));
  const gate = evidenceGate({ verb, options, result, note, refuse, readSeal });
  const backing = gate.backing;
  if (gate.refused) return gate.refused;

  // The brain to migrate is `--brain-source`, else the brain the stage recorded. Given both,
  // they must agree: a disagreement is refused here, before preflight, so nothing is touched.
  const explicitBrain = options.brainSource === undefined || options.brainSource === null || options.brainSource === ''
    ? null
    : nodePath.resolve(String(options.brainSource));
  const stage = options.stage === undefined ? null : options.stage;
  const stageRel = stage ? stageRecordedBrain(nodePath.resolve(String(stage)), brand, fs) : null;
  const stageBrain = stageRel ? nodePath.join(from, stageRel) : null;
  if (explicitBrain && stageBrain && explicitBrain !== stageBrain) {
    return refuse(`refusing: --brain-source names ${explicitBrain} but the stage ${nodePath.resolve(String(stage))} recorded the brain ${stageBrain}; a staged switch must migrate the brain its stage recorded`);
  }
  const brainSource = explicitBrain || stageBrain || null;

  const exec = typeof options.exec === 'function'
    ? options.exec
    : makeServiceExec({ env, realHome: options.realHome === true, run: options.run || realRun, fs });
  const run = options.run || realRun;
  const httpGet = options.httpGet || ((url) => new Promise((resolve) => {
    const req = nodeHttp.get(url, { timeout: 3000 }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', () => resolve(0));
    req.on('timeout', () => { req.destroy(); resolve(0); });
  }));
  const isPortFree = options.isPortFree || probePortFree;
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const port = options.port || 3456;
  const uid = Number.isInteger(options.uid) ? options.uid : 0;

  const ctx = {
    fs, brand, platform, env, now, log, note, run, exec, httpGet, isPortFree, sleep, port, ...integratorSeams(options),
    home, checkout, legacySource: result.legacySource, realHome, dryRun: options.dryRun === true,
    // The uid, the node the unit names, and the health budget, resolved once.
    ...resolveRuntimeOptions({ options, platform, env }),
    // The rollback stability window and its read-only run-count seam.
    stabilityWindowMs: Number.isInteger(options.stabilityWindowMs) ? options.stabilityWindowMs : 20_000,
    serviceExec: options.serviceExec || {
      runCount: (unit) => serviceUnit.runCount(exec, {
        platform, uid: ctx.uid,
        label: platform === 'darwin' ? brand.legacy.serviceLabel : undefined,
        unit: platform === 'darwin' ? undefined : (unit || brand.legacy.serviceUnit),
      }),
    },
    stopTimeoutMs: options.stopTimeoutMs,
    helperStopMs: options.helperStopMs,
    listProcesses: options.listProcesses,
    // An optional read-only port-holder probe for `result.predicted`.
    portHolder: options.portHolder,
    signal: options.signal,
    // The caller's own cgroup (the checkout stop spares its members); a test seam, else read from the
    // process table / /proc. Never a prefix comparison (checkout-helpers.js).
    selfCgroup: options.selfCgroup,
    from,
    // Resolved above; runMigrator forwards it to every migrator verb.
    brainSource,
    hostMaps: options.hostMaps, leaveUnadoptedIdentity: options.leaveUnadoptedIdentity === true, // every verb
    result, serviceDeps: options.serviceDeps, migrate: options.migrate, manifests: options.manifests,
    backupEnv: options.backupEnv === true,
    deleteRolledBack: options.deleteRolledBack === undefined ? null : options.deleteRolledBack,
    // An incremental sync stage to switch from (`--stage`), and the seal reader the gate
    // and the migrate step both use to refuse `stage_not_sealed`. `sealStatus` is a test seam; the
    // reader is built ONCE above so the gate and the migrate step cannot read different seals.
    stage,
    sealStatus: readSeal,
  };

  if (verb === 'rollback') return runRollback(ctx);

  // The uid gate and the node path, resolved ONCE before preflight journals
  // anything, so the service and start steps cannot disagree -- and never bare `node`.
  const runtime = preflightRuntime(ctx);
  if (!runtime.ok) return refuse(runtime.refusal);
  ctx.nodeBin = runtime.nodeBin;

  const previous = resumableJournal(ctx);
  const journal = previous || { schema: JOURNAL_SCHEMA, home, checkout, legacySource: ctx.legacySource, startedAt: now(), steps: [] };
  result.journal = journal;
  // Which receipt backed this switch, durable in the journal (the file path, the migrator sha and
  // the backing -- only -- the receipt carries no secret and nothing else is copied from it). A resumed
  // run keeps the first record: it names the receipt the run actually started on.
  if (result.receipt && result.receipt.ok && result.receipt.backing && !journal.receipt) {
    journal.receipt = { file: result.receipt.file, migratorSha: result.receipt.migratorSha, backing: result.receipt.backing, at: now() };
  }
  // A dry run writes nothing at all: the journal stays in memory so the plan is still reported.
  const saveJournal = () => { if (!ctx.dryRun) writeJournal(home, journal, fs, brand); };

  // One journaled step. `prepare()` is READ-ONLY planning: it may refuse, and it returns the undo
  // descriptor for the effect it is about to run, so the undo is durable BEFORE anything changes
  // The crash seam then fires AFTER the effect but BEFORE 'done', which is the boundary a
  // rollback actually has to survive.
  const step = async (name, prepare) => {
    if (isStepDone(journal, name)) {
      const record = stepRecord(journal, name);
      result.steps.push({ name, state: 'done', skipped: true, at: record.at, postcondition: record.postcondition });
      return { skipped: true, postcondition: record.postcondition };
    }
    const prep = (await prepare()) || {};
    const fail = (out) => {
      const record = stepRecord(journal, name);
      record.failed = true;
      saveJournal();
      result.steps.push({ name, state: 'started', failed: true, at: now(), postcondition: null });
      return out;
    };
    markStep(journal, name, 'started', { at: now(), undo: prep.undo || null });
    if (prep.refused || prep.failed) return fail(prep);
    saveJournal();
    // A read-only step has no `work`: its prepare is the whole step, and it still records 'started'
    // first so the journal is uniform.
    const outcome = prep.work ? ((await prep.work()) || {}) : prep;
    if (outcome.refused || outcome.failed) return fail(outcome);
    // The crash seam: fires AFTER the effect but BEFORE 'done', the exact boundary a rollback must
    // survive (the undo is already durable at 'started'). Tests drive it; production never passes one.
    if (typeof options.crash === 'function') options.crash(name);
    // No `undo` here: markStep keeps the one recorded at 'started', so the undo is durable from before
    // the effect and is never re-derived from post-effect state.
    markStep(journal, name, 'done', { at: now(), postcondition: outcome.postcondition || null });
    saveJournal();
    result.steps.push({ name, state: 'done', at: now(), postcondition: outcome.postcondition || null });
    return outcome;
  };

  // The live-evidence window step (STEPS[2]). Unlike every other step its own 'done' record does
  // NOT make it skip: its evidence is bound to the ATTEMPT, and between attempts the source could have
  // changed (a rollback restarted the services). It re-runs whenever `migrate` has not completed, and
  // is skipped entirely for a quiesced-go receipt, for a sealed stage and for a dry run (which
  // writes nothing). The journaled evidence it writes is `journal.windowEvidence`, bound to the attempt.
  const windowStep = async () => {
    const post = ctx.dryRun
      ? 'dry run: a live-evidence switch would stop the writers and re-rehearse the quiesced source here'
      : (backing === 'sealed-stage'
        ? "a sealed stage needs no in-window rehearsal; the staged apply's window verify is the evidence"
        : (backing !== 'live-evidence'
          ? 'a quiesced-go receipt needs no in-window rehearsal'
          : 'already migrated; the window evidence is the one this run holds'));
    if (ctx.dryRun || backing !== 'live-evidence' || isStepDone(journal, 'migrate')) {
      markStep(journal, WINDOW_STEP, 'skipped', { at: now(), postcondition: post });
      saveJournal();
      result.steps.push({ name: WINDOW_STEP, state: 'skipped', skipped: true, at: now(), postcondition: post });
      return;
    }
    return step(WINDOW_STEP, () => windowRehearsalStep(ctx, { journal, attempt: ((journal.windowEvidence && journal.windowEvidence.attempt) || 0) + 1 }));
  };

  try {
    // 1. preflight (read-only)
    const pre = await step('preflight', () => preflight(ctx));
    if (pre && pre.refused) return finish(ctx, 1);
    // 2. quiesce (the switch OWNS the stop: the legacy service job, then the whole legacy tree)
    const quiesced = await step('quiesce', () => quiesce(ctx));
    if (quiesced && quiesced.refused) return finish(ctx, 1);
    // 3. rehearse -- only for a live-evidence receipt: stop the writers and re-prove the quiesced source
    const windowed = await windowStep();
    if (windowed && windowed.refused) return finish(ctx, 1);
    // 4. migrate -- the migrator's journaled apply
    const migrated = await step('migrate', () => migrateStep(ctx));
    // A failed post-promote identity assertion is reported as INTEGRITY_EXIT_CODE (the stored
    // identity cannot match the final path), but unlike the post-start integrity check nothing is live
    // yet: env, service and start never ran, so the rollback command is printed (see finish).
    if (migrated && migrated.refused) return finish(ctx, migrated.identityFailed ? INTEGRITY_EXIT_CODE : 1);
    // 5. env -- the checkout .env
    const envOutcome = await step('env', () => envStep(ctx));
    if (envOutcome && envOutcome.refused) return finish(ctx, 1);
    // 5b. gitconfig -- carry the checkout-local landing.* identity from the legacy checkout
    const gitOutcome = await step('gitconfig', () => gitconfigStep(ctx));
    if (gitOutcome && gitOutcome.refused) return finish(ctx, 1);
    // 6. service -- install the new unit/plist, disable the legacy unit
    await step('service', () => serviceStep(ctx));
    // 7. aux -- re-point the machine's OTHER jobs that run legacy-checkout code
    await step('aux', () => auxStep(ctx));
    // 8. start -- check the port, then enable/bootstrap the new job
    const started = await step('start', () => startStep(ctx));
    if (started && started.refused) return finish(ctx, 1);
    // 9. verify -- health probes + the migrator's own verify
    const verified = await step('verify', () => verifyStep(ctx));
    if (verified && verified.failed) return finish(ctx, verified.exitCode || 1);
    // 10. integrity -- the DEFERRED integrity proof (a staged switch's post-live check; a full
    // apply checked itself inside its own render, a dry run wrote nothing to check).
    if (ctx.stage && !ctx.dryRun) {
      const integ = await step('integrity', () => integrityStep(ctx));
      if (integ && integ.failed) return finish(ctx, INTEGRITY_EXIT_CODE);
    }
  } catch (error) {
    if (error instanceof InstallError) {
      // refusal-class: runtime a step threw InstallError mid-run; the failure is the runner's, not predicable up front
      result.refusals.push(error.message);
      note(`roll back with: ${result.rollbackCommand}`);
      return finish(ctx, 1);
    }
    throw error; // RETHROW: anything else is a bug, reported as exit 3 by runSwitch's caller
  }
  return finish(ctx, 0);
}

function finish(ctx, exitCode) {
  ctx.result.exitCode = exitCode;
  ctx.result.ok = exitCode === 0;
  // A failed POST-SWITCH integrity check (INTEGRITY_EXIT_CODE) is not a rollback
  // case -- the new home is already live and the runbook action is fix forward -- so the rollback
  // command is NOT printed for it (printing it would invite the operator to throw away the new home).
  if (exitCode !== 0 && (exitCode !== INTEGRITY_EXIT_CODE || ctx.result.identityAssertionFailed)) ctx.log(`rollback: ${ctx.result.rollbackCommand}`);
  return ctx.result;
}

async function preflight(ctx) {
  const { fs, checkout } = ctx;
  // EVERY predictable refusal preflight can evaluate, in BOTH dry and real runs, listed
  // in full rather than stopping at the first (the predicates and the refusal-class registry live in
  // env-step.js). The migrator's own plan refusals are the migrate step's -- it is what runs the migrator.
  const refused = await preflightRefusalChecks(ctx);
  // The runtime facts observable now, reported under result.predicted (never a refusal).
  ctx.result.predicted = await predictLiveFacts(ctx, { isPortFree: ctx.isPortFree });
  // No port REFUSAL here: the legacy job still holds the port until the migrator's service step stops it
  // so requiring it free at preflight would refuse the real cutover. The check stays at start;
  // This check only REPORTS a non-legacy holder above.
  const targetRoot = nodePath.join(ctx.home, ctx.brand.current.homeDirName);
  let entries = null;
  try { entries = fs.readdirSync(targetRoot); } catch { entries = null; /* expected: an absent target home is the clean case */ }
  // The driver keeps nothing under targetRoot any more, so anything there is foreign state.
  // An occupied target is no longer a dead end: the migrator renames the whole
  // tree aside (`<target>.pre-migrate-<UTC stamp>`, one rename, never a delete) and proceeds into a
  // fresh target, and its `--rollback` renames it back. Nothing is reported as refused here, and
  // nothing is renamed or deleted by the driver itself.
  const populated = Array.isArray(entries) && entries.length > 0;
  ctx.result.target = { root: targetRoot, state: entries === null ? 'absent' : (populated ? 'populated' : 'empty') };
  if (populated) {
    ctx.note(`target data home ${targetRoot} is not empty; the migrator will rename it to ${targetRoot}${SET_ASIDE_PREFIX}<UTC stamp> before it copies (it is never deleted, and --rollback renames it back)`);
  }
  if (refused) return { refused: true, postcondition: null };
  return { postcondition: `checkout ${checkout} clean, target ${ctx.result.target.state}` };
}

async function quiesce(ctx) {
  // The switch OWNS the stop now: on every real switch this step stops the legacy service job and the
  // whole legacy tree BEFORE the migrator runs (root cause: the migrator's own quiesce ran after its
  // census, so a quiesced-go or sealed-stage switch stopped nothing before the migrator read the
  // source). The down-probe is the report of the state this step found; the undo (restart the legacy
  // job) is recorded at 'started', before the effect, so a rollback from this boundary puts the service
  // back (mirrors windowRehearsalStep's `windowStop`).
  const commands = legacyServiceCommands({ legacy: ctx.brand.legacy, platform: ctx.platform, uid: ctx.uid, home: ctx.home });
  const legacyJob = ctx.platform === 'darwin' ? ctx.brand.legacy.serviceLabel : ctx.brand.legacy.serviceUnit;
  return {
    undo: { quiesceStop: { restart: commands.start || null } },
    work: async () => {
      const code = await ctx.httpGet(`http://127.0.0.1:${ctx.port}/livez`);
      ctx.result.quiesce = { legacyJob, stillAnswering: code === 200 };
      if (code === 200) ctx.note(`the legacy job (${legacyJob}) still answers on port ${ctx.port}; stopping it and its checkout's processes now`);
      const stopped = await stopLegacyTree(ctx, { commands });
      if (stopped.refused) return { refused: true, postcondition: null };
      return { postcondition: `legacy job ${legacyJob} stopped and its checkout's processes proven stopped` };
    },
  };
}

// ONE function so the ordering change (legacy stop before the snapshot) is a one-line adapt.
// The guarded `exec` is passed through so the migrator's legacy stop / rollback re-bootstrap run
// through CUTOVER_FAKE_SERVICE_BIN in a sandbox and reach the real manager only with --real-home.
async function runMigrator(ctx, verb, extra = {}) {
  const runMigrate = ctx.migrate || require('../migrate').runMigrate;
  return runMigrate({
    verb,
    from: ctx.from,
    home: ctx.home,
    legacySource: ctx.legacySource,
    // On every verb; the migrator validates it as for `migrate --brain-source`.
    brainSource: ctx.brainSource,
    // On every verb; the migrator validates/consumes them as for `migrate`.
    hostMaps: ctx.hostMaps, leaveUnadoptedIdentity: ctx.leaveUnadoptedIdentity,
    sandbox: !ctx.realHome,
    port: ctx.port,
    dryRun: ctx.dryRun,
    exec: ctx.exec,
    serviceDeps: ctx.serviceDeps,
    platform: ctx.platform,
    uid: ctx.uid,
    // Every real machine's target home is non-empty, so the driver always asks for the
    // set-aside (the module option the CLI flag `--set-aside-existing-target` maps to; the migrator
    // ignores it for an empty target). Without it the migrator refuses exit 2 -- and, more to the
    // point, the pre-existing tree is what the operator's rollback has to get back, so an empty target
    // and a populated one now take the one path that never deletes it.
    setAsideExistingTarget: verb === 'apply',
    // The driver's brand pair and (when the caller passed them) its manifests reach the migrator, so
    // both sides resolve the same data home and the same name maps in production.
    brand: ctx.brand,
    manifests: ctx.manifests,
    // The migrator's quiesce calls the same shared stopCheckout on legacySource (packages/installer/lib/migrate/
    // quiesce-checkout.js); the switch's seams reach that call too, so a sandbox or test sees one reading.
    checkoutCtx: switchSeams(ctx),
    log: () => {},
    ...extra,
  });
}

// The set-aside clause a migrate step's postcondition carries: the path the migrator moved aside (or
// WOULD move aside, on a dry run), never the content of anything under it.
function setAsidePostcondition(setAside) {
  if (!setAside || !setAside.to) return null;
  if (setAside.action === 'would-set-aside') {
    return `dry run: the pre-existing target ${setAside.from} would be renamed to ${setAside.to} (nothing is moved)`;
  }
  return `the pre-existing target ${setAside.from} was renamed to ${setAside.to} (${setAside.files} file(s), never deleted)`;
}

function migrateStep(ctx) {
  // The undo is durable before the migrator runs. Its rollback is idempotent on its own journal, so
  // calling it when migrate is only 'started' is correct.
  const undo = { migratorRollback: true };
  // The migrator owns both halves of the set-aside: the rename out of the way (its `--apply` with
  // `setAsideExistingTarget`) and the rename back (its `--rollback`, which runRollback calls). The
  // driver only RECORDS the path, on the result and in the step's postcondition.
  //
  // `record` also copies the migrator's report onto the result and, for a staged
  // switch, stashes the databases the final pass DEFERRED (from-staged.js's `result.fromStaged.integrity`)
  // on the JOURNAL, so a RESUMED run -- whose migrate step is skipped, so the result no longer carries it
  // -- still hands the integrity step the exact set to prove.
  const record = (res, extra = {}) => {
    ctx.result.setAside = res.setAside || null;
    ctx.result.migrate = { ok: res.ok, exitCode: res.exitCode, refusals: res.refusals, fromStaged: res.fromStaged || null, ...extra };
    if (res.ok && res.fromStaged && Array.isArray(res.fromStaged.integrity) && ctx.result.journal) {
      ctx.result.journal.integrityTargets = res.fromStaged.integrity;
    }
  };
  // `switch --apply --stage <dir>` runs the migrator's STAGED-TARGET apply
  // (`--apply --from-staged <stage>`) instead of a full one -- but only when the stage's state.json is
  // sealed (a green `--full-checks` pass with no age limit, whose baseId matches the base on disk).
  // Otherwise it refuses `stage_not_sealed` (exit 1, nothing written); it never silently runs a full apply.
  const extra = ctx.stage ? { fromStaged: ctx.stage } : {};
  // The seal refusal is the predictable predicate (env-step.js), re-evaluated here just
  // before the migrator runs, in BOTH modes.
  const sealed = () => !refusalStageNotSealed(ctx, { stageDir: ctx.stage });
  if (ctx.dryRun) {
    return {
      undo,
      work: async () => {
        if (!sealed()) return { refused: true, postcondition: null };
        const res = await runMigrator(ctx, 'apply', extra);
        record(res, { dryRun: true });
        if (!res.ok) {
          refusalMigratorPlan(ctx, res, { verb: 'plan' });
          return { refused: true, postcondition: null };
        }
        return { postcondition: ['dry run: the migrator plan is in result.migrate', setAsidePostcondition(ctx.result.setAside)].filter(Boolean).join('; ') };
      },
    };
  }
  return {
    undo,
    work: async () => {
      if (!sealed()) return { refused: true, postcondition: null };
      const res = await runMigrator(ctx, 'apply', extra);
      record(res);
      if (!res.ok) {
        refusalMigratorPlan(ctx, res, { verb: 'apply' });
        if (res.identityAssertionFailed) {
          ctx.result.identityAssertionFailed = true;
          ctx.result.identityAssertion = res.identityAssertion || null;
          return { refused: true, identityFailed: true, postcondition: null };
        }
        return { refused: true, postcondition: null };
      }
      return {
        postcondition: [`migrated into ${ctx.home}`, setAsidePostcondition(ctx.result.setAside)].filter(Boolean).join('; '),
      };
    },
  };
}

// ---- live-evidence: the in-window rehearsal (STEPS[2] `rehearse`) ---------------------------
//
// A LIVE evidence receipt admits the operator to preflight and quiesce only. This step is the strict
// evidence the switch then takes: with the writers stopped, it runs the EXISTING rehearsal code
// (`runMigrate` verb 'rehearse', the same module `create-memda migrate --rehearse` drives) on the
// ACTUAL source, writes its receipt inside THIS run's own cutover dir (never the system temp dir), and
// requires that receipt to be a switch go (`checkReceipt(...).switchReady`). If it is not, the step
// fails, nothing is migrated or activated, and the run's own failure path prints the rollback command.
//
// Its undo restarts the legacy job, so a failure here -- or any later rollback -- puts the machine's
// service state back (the migrator's own rollback also does this, but only once it has run).
function windowRehearsalStep(ctx, { journal, attempt }) {
  const commands = legacyServiceCommands({ legacy: ctx.brand.legacy, platform: ctx.platform, uid: ctx.uid, home: ctx.home });
  const scratchDir = nodePath.join(cutoverDir(ctx.home, ctx.brand), 'window-rehearsal');
  return {
    // The restart pair, resolved before the stop: the rollback re-runs `commands.start` when the
    // migrator never ran (see runRollback's `undo.windowStop`).
    undo: { windowStop: { restart: commands.start || null } },
    work: async () => {
      // 1. stop the writers: the legacy service job, then the whole legacy tree (the same routine the
      //    switch's quiesce step and the migrator's quiesce call, so "stopped" cannot drift).
      const stopped = await stopLegacyTree(ctx, { commands });
      ctx.result.windowStop = { checkout: stopped.checkout, restart: commands.start || null };
      if (stopped.refused) return { refused: true, postcondition: null };
      // 2. run the rehearsal into this run's own cutover dir (fresh): `keep: true` so its receipt --
      //    and, on a failing rehearsal, the whole scratch tree -- survives for the report and the
      //    failing-criteria refusal below.
      ctx.fs.rmSync(scratchDir, { recursive: true, force: true });
      // `home` is re-pointed INSIDE the scratch: `runMigrator` otherwise passes THIS switch's `--home`
      // (the live home), which the rehearsal refuses ("the rehearsal target ... is outside its scratch
      // dir"). The rehearsal never writes the real home; only its own scratch tree.
      const rehearsed = await runMigrator(ctx, 'rehearse', { scratch: scratchDir, keep: true, home: nodePath.join(scratchDir, 'home') });
      const receiptFile = (rehearsed.rehearse && rehearsed.rehearse.receiptFile) || null;
      const verdict = checkReceipt({ file: receiptFile });
      const switchReady = verdict.ok === true && verdict.switchReady === true;
      // The evidence, durable in the journal and bound to THIS attempt (the source could change on a
      // later attempt, so an earlier result is never replayed -- see windowStep).
      journal.windowEvidence = {
        file: receiptFile,
        migratorSha: (verdict.current && verdict.current.sha256) || null,
        switchReady,
        at: ctx.now(),
        attempt,
      };
      ctx.result.windowRehearsal = {
        ok: rehearsed.ok === true, exitCode: rehearsed.exitCode,
        receiptFile, migratorSha: journal.windowEvidence.migratorSha, switchReady, go: verdict.receipt ? verdict.receipt.go === true : null,
      };
      if (!switchReady) {
        const reason = verdict.reason || `go=${verdict.receipt ? verdict.receipt.go === true : 'unknown'}; the quiesced rehearsal is not a switch go`;
        // refusal-class: runtime the in-window rehearsal outcome is only known after it runs
        ctx.result.refusals.push(`the in-window rehearsal did not prove a switch go on the quiesced source: ${reason}`);
        return { refused: true, postcondition: null };
      }
      return { postcondition: `the quiesced source rehearses to a switch go (${receiptFile})` };
    },
  };
}

function envStep(ctx) {
  // The read-only plan lives in checkout-helpers.js, shared with preflight (the early
  // refusal). This is the LAST guard: a resumed run whose preflight is already recorded done still
  // refuses here, with the same message.
  const plan = planCheckoutEnv(ctx);
  if (plan.planned === null) return keepCheckoutEnvStep(ctx, plan.legacyEnv, plan.targetEnv);
  const { targetEnv, planned, existing } = plan;
  ctx.result.env = { keys: planned.keys, dropped: planned.dropped };
  // Names only: never a value.
  ctx.log(`env keys: ${planned.keys.join(', ')}${planned.dropped.length ? ` (dropped ${planned.dropped.join(', ')})` : ''}`);
  if (existing === planned.text) return { postcondition: 'target .env already current' };
  // The refusal runs BEFORE the dry-run early return, so a dry run reports it too, and the
  // owning step re-evaluates its own predicate just before the effect. This is the LAST guard: a
  // resumed run whose preflight is already recorded done still refuses here, with the same message.
  if (refusalTargetEnv(ctx, { targetEnv, existing, planned })) return { refused: true, postcondition: null };
  if (ctx.dryRun) return { postcondition: 'dry run: .env planned, not written' };
  // The undo is DECIDED here, before the write: remove a file we create, or restore the backup of
  // one we replace (a differing existing target only reaches here with --backup-env).
  let undo = { remove: targetEnv };
  if (existing !== null) {
    const backup = `${targetEnv}${ENV_BACKUP_SUFFIX}`;
    undo = { restore: { path: targetEnv, backup } };
  }
  return {
    undo,
    work: async () => {
      if (undo.restore) {
        // writeDurable, not
        // copyFileSync -- copyFileSync keeps the SOURCE .env's mode, so a 0644 .env produced an 0644
        // `<target>.cutover-backup` holding the same secrets. Read as a Buffer so ANY byte sequence
        // round-trips exactly (a utf8 re-encode would mangle a non-UTF-8 byte).
        writeDurable(ctx.fs, undo.restore.backup, ctx.fs.readFileSync(targetEnv)); // writeDurable defaults to owner-only
        ctx.result.env.backup = undo.restore.backup;
        ctx.note(`backed up ${targetEnv} -> ${undo.restore.backup}`);
      }
      writeDurable(ctx.fs, targetEnv, planned.text, 0o600);
      ctx.note(`wrote ${targetEnv} (0600)`);
      return { postcondition: `wrote ${targetEnv}` };
    },
  };
}

// No legacy .env: the new checkout keeps its own .env -- minus any fresh-install marker, because the
// home it will run on is adopted, not fresh. The original is backed up and the rollback restores it.
function keepCheckoutEnvStep(ctx, legacyEnv, targetEnv) {
  if (!ctx.fs.existsSync(targetEnv)) {
    ctx.note(`no ${legacyEnv}; nothing to transform (the new checkout keeps its own .env)`);
    return { postcondition: 'no legacy .env' };
  }
  const { text, dropped } = dropEnvKeys(ctx.fs.readFileSync(targetEnv, 'utf8'), new Set(FRESH_INSTALL_ONLY_KEYS));
  ctx.result.env = { keys: envKeysOf(text), dropped };
  if (dropped.length === 0) {
    ctx.note(`no ${legacyEnv}; the new checkout keeps its own .env`);
    return { postcondition: 'no legacy .env' };
  }
  ctx.log(`env: no legacy .env; dropping ${dropped.join(', ')} from ${targetEnv} (a fresh-install marker; this home is adopted)`);
  if (ctx.dryRun) return { postcondition: 'dry run: fresh-install marker planned for removal, not written' };
  const undo = { restore: { path: targetEnv, backup: `${targetEnv}${ENV_BACKUP_SUFFIX}` } };
  return {
    undo,
    work: async () => {
      // Same as envStep -- the kept .env's backup must be 0600 and byte-exact, not a copy of the
      // source file's mode (see the note there).
      writeDurable(ctx.fs, undo.restore.backup, ctx.fs.readFileSync(targetEnv)); // writeDurable defaults to owner-only
      ctx.result.env.backup = undo.restore.backup;
      writeDurable(ctx.fs, targetEnv, text, 0o600);
      ctx.note(`backed up ${targetEnv} -> ${undo.restore.backup}; dropped ${dropped.join(', ')}`);
      return { postcondition: `dropped the fresh-install marker from ${targetEnv}` };
    },
  };
}

function serviceStep(ctx) {
  // `ctx.nodeBin` is absolute and exists: runSwitch's preflight resolved it, so the dry-run
  // plan below names the same path the write uses.
  const plan = serviceUnit.planServiceInstall({
    platform: ctx.platform, home: ctx.home, checkout: ctx.checkout,
    nodeBin: ctx.nodeBin, port: ctx.port, brand: ctx.brand, uid: ctx.uid, fs: ctx.fs,
  });
  const undo = { uninstall: true, manifestPath: plan.manifestPath };
  // darwin only: the migrator booted the LEGACY label out, and its plist is what the migrator's own
  // rollback re-bootstraps by absolute path (lib/migrate/index.js:439) -- so the file is MOVED into
  // this run's backup dir (0600) instead of deleted, and the undo naming both paths is recorded at
  // 'started', BEFORE the move. linux is unchanged: its legacy unit uses EnvironmentFile, carries
  // no inlined value, and stays on disk, disabled (planLegacyDisable).
  //
  // ... and only when the two labels are DIFFERENT files. Inside this tools tree the legacy and the
  // current brand spellings are equal field for field (brand.js), so there the legacy plist IS the
  // path this install writes: the kit's own `replace` already copies those bytes into its backup dir
  // (and restores them on uninstall), and moving the file would move the definition just installed.
  const legacyPlist = ctx.platform === 'darwin' ? serviceUnit.legacyPlistPath(ctx.home, ctx.brand) : null;
  const installedPlist = plan.manifest && plan.manifest.plist ? plan.manifest.plist : null;
  const moveLegacyPlist = Boolean(legacyPlist && (!installedPlist || nodePath.resolve(installedPlist) !== nodePath.resolve(legacyPlist)) && ctx.fs.existsSync(legacyPlist));
  const legacyPlistBackup = moveLegacyPlist
    ? nodePath.join(serviceUnit.backupDir(ctx.home, ctx.brand.current), `legacy-${nodePath.basename(legacyPlist)}`)
    : null;
  // The ORIGINAL mode is read here, before the move: the backup copy is chmodded 0600, and the
  // rollback must put the file back with the mode it actually had, not the backup's.
  if (moveLegacyPlist) {
    undo.restorePlist = { path: legacyPlist, backup: legacyPlistBackup, mode: ctx.fs.statSync(legacyPlist).mode & 0o777 };
  }
  if (ctx.dryRun) {
    return {
      undo,
      work: async () => {
        serviceUnit.applyPlan(plan, { fs: ctx.fs, exec: ctx.exec, dryRun: true, log: ctx.log });
        if (moveLegacyPlist) ctx.note(`would move ${legacyPlist} -> ${legacyPlistBackup} (0600)`);
        return { postcondition: 'dry run: service planned, not installed' };
      },
    };
  }
  const nodeBin = ctx.nodeBin; // absolute and existing: resolved by runSwitch, never bare `node`
  const realPlan = serviceUnit.planServiceInstall({
    platform: ctx.platform, home: ctx.home, checkout: ctx.checkout,
    nodeBin, port: ctx.port, brand: ctx.brand, uid: ctx.uid, fs: ctx.fs,
  });
  const legacy = serviceUnit.planLegacyDisable({ platform: ctx.platform, brand: ctx.brand });
  return {
    undo,
    work: async () => {
      const applied = serviceUnit.applyPlan(realPlan, { fs: ctx.fs, exec: ctx.exec, log: ctx.log });
      if (legacy.commands.length) serviceUnit.runCommands(ctx.exec, legacy.commands, { log: ctx.log });
      if (moveLegacyPlist) moveLegacyPlistAside(ctx, { legacyPlist, legacyPlistBackup });
      ctx.result.service = {
        serviceName: realPlan.serviceName, files: applied.wrote, legacyUnit: legacy.unit,
        legacyDisabled: legacy.commands.length > 0,
        legacyPlist: moveLegacyPlist ? { path: legacyPlist, backup: legacyPlistBackup } : null,
      };
      return { postcondition: `installed ${realPlan.serviceName}` };
    },
  };
}

// Move the legacy plist into this run's backup dir at 0600. The bytes are kept, never rewritten: the
// rollback puts them back (runRollback) before the migrator re-bootstraps the legacy label.
function moveLegacyPlistAside(ctx, { legacyPlist, legacyPlistBackup }) {
  ctx.fs.mkdirSync(nodePath.dirname(legacyPlistBackup), { recursive: true, mode: 0o700 });
  ctx.fs.renameSync(legacyPlist, legacyPlistBackup);
  // The backup itself is user-private; its ORIGINAL mode was recorded in the undo before the move, so
  // the rollback can restore it.
  if (typeof ctx.fs.chmodSync === 'function') ctx.fs.chmodSync(legacyPlistBackup, 0o600);
  ctx.note(`moved the legacy plist ${legacyPlist} -> ${legacyPlistBackup} (0600)`);
}

/**
 * The machine's OTHER user jobs that run legacy-checkout code (lib/cutover/aux-units.js): the main
 * service is not the only job that names the legacy checkout. A job whose definition is a pure prefix
 * swap onto the new checkout is stopped, rewritten in place and started again; every other job is only
 * stopped, with a stable reason, and listed in `result.aux.manual` for the owner checklist (the switch
 * must not guess at a path it cannot map). The plan is JSON-serializable and secret-free, and it is
 * recorded as this step's undo at 'started', BEFORE the effect, so a later process can roll the
 * rewrite back from the journal alone.
 */
function auxStep(ctx) {
  const jobs = auxUnits.discoverAuxJobs({
    platform: ctx.platform,
    home: ctx.home,
    legacyRoots: [ctx.legacySource, ctx.from],
    fs: ctx.fs,
    brand: ctx.brand,
  });
  const plan = auxUnits.planAuxSwitch(jobs, {
    platform: ctx.platform,
    home: ctx.home,
    newCheckout: ctx.checkout,
    legacyCheckout: ctx.legacySource,
    legacyHome: ctx.from,
    uid: ctx.uid,
    fs: ctx.fs,
    brand: ctx.brand,
  });
  const rewrites = plan.steps.filter((step) => step.action === 'rewrite');
  const manual = plan.steps
    .filter((step) => step.action === 'manual')
    .map((step) => ({ id: step.id, reason: step.reason }));
  ctx.result.aux = { jobs: plan.steps.length, rewrites: rewrites.map((step) => step.id), relayClients: plan.steps.filter((step) => step.relayClient).map((step) => step.id), manual, steps: [] };
  for (const item of manual) {
    // REPORT: the operator has to re-render this job by hand; the switch only stops it so the legacy
    // checkout and data home can be retired. Its reason is a stable id (aux-units MANUAL_REASONS).
    ctx.note(`aux job ${item.id} needs a hand (${item.reason}): stopped, never rewritten`);
  }
  return {
    undo: { auxSwitch: plan },
    work: async () => {
      const applied = auxUnits.applyAuxSwitch(plan, { fs: ctx.fs, exec: ctx.exec, dryRun: ctx.dryRun, log: ctx.log });
      ctx.result.aux.steps = applied.steps;
      if (!plan.steps.length) return { postcondition: 'no other user job runs the legacy checkout' };
      const summary = `${rewrites.length} aux job(s) re-pointed at ${ctx.checkout}, ${manual.length} manual`;
      return { postcondition: ctx.dryRun ? `dry run: ${summary}` : summary };
    },
  };
}

// ---- the agent config the new service's first boot rewrites (env-step.js for the cap) ------------
// agentConfigPlan / snapshotAgentConfig / restoreAgentConfig live in lib/cutover/env-step.js with the
// other helpers moved out of this driver; re-exported below, so every caller is unchanged.

function startStep(ctx) {
  const plan = serviceUnit.planServiceInstall({
    platform: ctx.platform, home: ctx.home, checkout: ctx.checkout,
    nodeBin: ctx.nodeBin, port: ctx.port, brand: ctx.brand, uid: ctx.uid, fs: ctx.fs,
  });
  // The port is recorded so the rollback checks the port this run started on, whatever --port it gets.
  const undo = { stop: true, manifestPath: plan.manifestPath, port: ctx.port, agentConfig: agentConfigPlan(ctx) };
  // The port check lives HERE, after the migrator has stopped the legacy job: before this, the
  // legacy job legitimately holds the port.
  return {
    undo,
    work: async () => {
      // The legacy checkout's detached workers (session-host pools, MCP gateway) outlive its service
      // stop; the legacy gateway would keep the port both builds default to. The legacy service is
      // down by now, so nothing respawns them; its rollback restart starts them again.
      // The same routine (and the same definition of "stopped") the migrator's quiesce calls: workers,
      // their scopes and descendants stopped, the port free, nothing else working inside the checkout.
      const legacyHelpers = await stopCheckout(switchSeams(ctx), ctx.legacySource, { port: ctx.port, home: ctx.from });
      ctx.result.legacyHelpers = legacyHelpers;
      if (legacyHelpers.found.length) ctx.note(`${ctx.dryRun ? 'would stop' : 'stopped'} ${legacyHelpers.found.length} legacy checkout process(es): ${legacyHelpers.found.map((entry) => entry.pid).join(', ')}`);
      if (legacyHelpers.survivors.length) {
        // refusal-class: runtime a legacy worker that survived SIGKILL is only known after the stop attempt
        ctx.result.refusals.push(`legacy checkout worker(s) still running after SIGKILL: ${legacyHelpers.survivors.join(', ')}; stop them, then run the switch again`);
        return { refused: true, postcondition: null };
      }
      if (legacyHelpers.port && legacyHelpers.port.free === false) {
        // refusal-class: runtime the port holder is only known after the migration
        ctx.result.refusals.push(`port ${ctx.port} is already in use after the migration; stop whatever holds it or pass --port`);
        return { refused: true, postcondition: null };
      }
      if (legacyHelpers.residents.length) {
        // refusal-class: runtime residual legacy-checkout activity is only known at start time
        ctx.result.refusals.push(`${legacyHelpers.reasons.find((line) => line.startsWith('process(es) still working'))}; close them, then run the switch again`);
        return { refused: true, postcondition: null };
      }
      if (!ctx.dryRun) snapshotAgentConfig(ctx, undo.agentConfig);
      const ran = serviceUnit.runCommands(ctx.exec, plan.startCommands, { dryRun: ctx.dryRun, log: ctx.log });
      ctx.result.start = { commands: ran.map((command) => `${command.file} ${command.args.join(' ')}`) };
      return { postcondition: `started ${plan.serviceName}` };
    },
  };
}

// The rollback's two outcome checks. A stop command can exit 0 and leave the process running, and the
// legacy restart can fail on a port still held, so neither is trusted: the port has to come free, and
// the legacy CTM has to answer again -- both within the switch's stop/verify budget, with progress.
async function waitPortFree(ctx, port) {
  if (ctx.dryRun) return true;
  return waitPort({ ...ctx, portWaitMs: ctx.stopTimeoutMs }, port);
}

async function verifyStep(ctx) {
  // A dry run starts nothing, so there is nothing to probe (a 10 min poll of an unbound port is not a
  // plan). One sample is both probes; the budget and the 30 s progress lines are waitForAnswer's
  // (a first boot can spend minutes rebuilding its conversation store before it answers).
  if (ctx.dryRun) return { postcondition: 'dry run: verification not run' };
  const migratorVerify = ctx.result.migrate ? ctx.result.migrate.ok : true;
  const health = await waitForAnswer({
    ctx,
    label: 'CTM/Memda health',
    sample: async () => ({
      ctm: await ctx.httpGet(`http://127.0.0.1:${ctx.port}/livez`),
      memda: await ctx.httpGet(`http://127.0.0.1:${ctx.port + 1}/healthz`),
    }),
    ok: (sample) => sample.ctm === 200 && sample.memda === 200,
  });
  const { ctm, memda } = health;
  ctx.result.verify = { ctm, memda, migratorOk: migratorVerify };
  if (ctm !== 200 || memda !== 200) {
    // refusal-class: runtime service health is only known after the start probes
    ctx.result.refusals.push(`CTM/Memda did not become healthy (CTM ${ctm}, Memda ${memda}); roll back with: ${ctx.result.rollbackCommand}`);
    return { failed: true, postcondition: null };
  }
  if (!migratorVerify) {
    // refusal-class: runtime the migrator verify outcome is only known after it runs
    ctx.result.refusals.push('the migrator reported a failed verify');
    return { failed: true, postcondition: null };
  }
  // The pool half (exitCode 4 is INTEGRITY_EXIT_CODE -- fix forward, the box is healthy).
  const poolOut = await verifyPool(ctx);
  if (poolOut.failed) return { failed: true, exitCode: poolOut.exitCode || 1, postcondition: poolOut.postcondition || null };
  return { postcondition: `CTM ${ctm}, Memda ${memda}${await verifyLandingIntegrator(ctx)}${poolOut.suffix || ''}` };
}

// ---- rollback / status ------------------------------------------------------------------------

function runStatus({ fs, brand, home, result, log }) {
  const journal = readJournal(home, fs, brand);
  result.journal = journal;
  result.steps = journal ? journal.steps.map((step) => ({ ...step })) : [];
  if (!journal) {
    log(`no switch journal at ${journalFile(home, brand)}: nothing has been applied here`);
    result.exitCode = 1;
    return result;
  }
  log(journal.steps.map((step) => `${step.name}: ${step.state}${step.postcondition ? ` (${step.postcondition})` : ''}`).join('\n'));
  result.ok = true;
  result.exitCode = 0;
  return result;
}

// Put the legacy plist back where the migrator's rollback re-bootstraps it from, byte for byte. A run
// that never moved one (or a missing backup) is not an error: the migrator's own rollback tolerates
// "nothing there".
function restoreLegacyPlist(ctx, { path: plistPath, backup, mode }) {
  if (ctx.dryRun) {
    ctx.note(`would restore ${plistPath} <- ${backup}`);
    return;
  }
  if (!ctx.fs.existsSync(backup)) {
    ctx.note(`no legacy plist backup at ${backup}; nothing to restore`);
    return;
  }
  ctx.fs.mkdirSync(nodePath.dirname(plistPath), { recursive: true });
  ctx.fs.copyFileSync(backup, plistPath);
  // Bytes AND the original mode: the backup copy is 0600, the file it replaced was whatever the
  // pre-cutover machine had.
  if (Number.isInteger(mode) && typeof ctx.fs.chmodSync === 'function') ctx.fs.chmodSync(plistPath, mode);
  ctx.note(`restored the legacy plist ${plistPath} <- ${backup}`);
}

// Rollback walks the steps in REVERSE and acts on every step whose record EXISTS (started OR done),
// tolerating "nothing there" at each: a run that died between the effect and 'done' left the undo
// durable at 'started'. Read-only steps (preflight/quiesce/verify) have no undo and are skipped.
async function runRollback(ctx) {
  const { fs, brand, home } = ctx;
  const journal = readJournal(home, fs, brand);
  ctx.result.journal = journal;
  // A finished rollback is history: replaying its undos would wait for a port the legacy service now
  // holds. One line, and only the explicit `--delete-rolled-back` may still act.
  if (journal && journal.state === 'rolled-back') return finishRolledBack(ctx, journal);
  const record = (name) => stepRecord(journal || { steps: [] }, name);
  const acted = [];
  // Both the quiesce step and the in-window rehearsal stop the legacy job; the reverse walk reaches
  // them in turn, so the restart is done ONCE (the machine must not be left with no service, and must
  // not be started twice).
  let legacyRestarted = false;
  const uninstall = (name, { commands }) => {
    try {
      const plan = serviceUnit.planServiceUninstall({ home, brand: ctx.brand, uid: ctx.uid, fs });
      serviceUnit.applyUninstall(plan, { fs, exec: ctx.exec, dryRun: ctx.dryRun, log: ctx.log, commands });
      ctx.result.service = { ...(ctx.result.service || {}), uninstalled: plan.serviceName };
      acted.push(name);
    } catch (error) {
      if (!(error instanceof InstallError)) throw error;
      ctx.note(`nothing to ${commands ? 'stop' : 'uninstall'} for ${name}: ${error.message}`);
    }
  };
  try {
    for (const name of [...STEPS].reverse()) {
      const step = record(name);
      if (!step) continue; // the run never reached this step
      const undo = step.undo || {};
      if (undo.stop) {
        // the start step's job: stop + remove the files install wrote (also restores backups).
        uninstall(name, { commands: true });
        // Nothing below may run under a live new service: the migrator rollback removes the data it
        // writes to, and the legacy job needs its port back.
        const port = Number.isInteger(undo.port) ? undo.port : ctx.port;
        if (!(await waitPortFree(ctx, port))) {
          // refusal-class: runtime the new service stop result is only known at rollback time
          ctx.result.refusals.push(`the new service did not stop: port ${port} is still in use; stop it, then run --rollback again (nothing past the stop was undone)`);
          return finish(ctx, 1);
        }
        // The new checkout's detached workers outlive its service stop the same way (measured in the
        // sandbox rehearsal: the session-host pool and the MCP gateway).
        const newHelpers = await stopCheckoutHelpers(ctx, ctx.checkout);
        ctx.result.newHelpers = newHelpers;
        if (newHelpers.found.length) ctx.note(`${ctx.dryRun ? 'would stop' : 'stopped'} ${newHelpers.found.length} new checkout worker(s): ${newHelpers.found.map((entry) => entry.pid).join(', ')}`);
        if (newHelpers.survivors.length) {
          // refusal-class: runtime a new-checkout worker that survived SIGKILL is only known at rollback time
          ctx.result.refusals.push(`new checkout worker(s) still running after SIGKILL: ${newHelpers.survivors.join(', ')}; stop them, then run --rollback again`);
          return finish(ctx, 1);
        }
        if (undo.agentConfig) restoreAgentConfig(ctx, undo.agentConfig);
      } else if (undo.auxSwitch) {
        // The aux step's own undo: put every rewritten job definition back (bytes AND mode) and
        // re-enable/re-bootstrap it, in the plan's reverse order. It runs AFTER the start step's undo
        // (the new service is stopped first) and BEFORE the service step's (the legacy unit is
        // re-enabled after the jobs that may point at it are back), which is exactly the reverse of
        // STEPS. The plan read back out of the journal carries no `backups` array, so the rollback
        // derives each backup path from the plan itself.
        auxUnits.rollbackAuxSwitch(undo.auxSwitch, { fs, exec: ctx.exec, dryRun: ctx.dryRun, log: ctx.log });
        acted.push(name);
      } else if (undo.uninstall) {
        // files only: the start step above already stopped the job.
        uninstall(name, { commands: false });
        const legacy = brand.legacy.serviceUnit;
        if (ctx.platform === 'linux' && legacy) {
          serviceUnit.runCommands(ctx.exec, [{ file: 'systemctl', args: ['--user', 'enable', legacy] }], { dryRun: ctx.dryRun, log: ctx.log });
          ctx.note(`re-enabled legacy unit ${legacy}`);
        }
        // darwin: put the legacy plist back byte for byte BEFORE the migrator rollback (the NEXT undo
        // in this reverse walk) runs its `launchctl bootstrap gui/<uid> <that path>`. The undo recorded
        // both paths at 'started', before the move.
        if (undo.restorePlist) restoreLegacyPlist(ctx, undo.restorePlist);
      } else if (undo.windowStop || undo.quiesceStop) {
        // The quiesce step (every real switch) and the in-window rehearsal step (a live-evidence one)
        // both stop the legacy job before the source is read. When the migrator never ran (no `migrate`
        // record), its own rollback cannot restart the legacy job, so this undo does -- that is the only
        // case where the machine would otherwise be left with no service. When `migrate` did run, the
        // migrator's rollback above already re-bootstrapped it (this branch's reverse-walk position is
        // after `migrate`), so it is not restarted twice; and if BOTH steps stopped it, only the first
        // reached in the reverse walk restarts it.
        const restart = (undo.windowStop || undo.quiesceStop).restart;
        if (!record('migrate') && !legacyRestarted && restart) {
          serviceUnit.runCommands(ctx.exec, [restart], { dryRun: ctx.dryRun, log: ctx.log });
          ctx.note(`re-started the legacy job (${restart.file} ${restart.args.join(' ')})`);
          legacyRestarted = true;
        }
        if (undo.windowStop) {
          // Clean up this run's window scratch (a full source copy): evidence is kept only while the
          // run is live; a rollback puts the machine back, not a multi-GB scratch tree.
          const windowScratch = nodePath.join(cutoverDir(home, brand), 'window-rehearsal');
          if (!ctx.dryRun) fs.rmSync(windowScratch, { recursive: true, force: true });
        }
        acted.push(name);
      } else if (undo.migratorRollback) {
        const migrateJournal = migrateJournalPath(home, brand);
        if (ctx.dryRun) {
          // A dry run writes nothing, so the migrator is not called at all: what its rollback would set
          // aside is planned here, read-only (rollback-keep.js), and reported.
          const planned = planRollbackKeep({
            targetRoot: nodePath.join(home, brand.current.homeDirName), fs, now: ctx.now, dryRun: true,
            journal: readJsonIfAny(migrateJournal, fs),
          });
          ctx.result.migrateRollback = {
            ok: true, exitCode: 0, refusals: [], setAside: null,
            plannedKeep: planned.refused ? { refused: true, reason: planned.reason } : (planned.ok ? { to: planned.to, files: planned.files, bytes: planned.bytes, writtenSinceSwitch: planned.writtenSinceSwitch } : null),
          };
          ctx.note(`dry run: would roll the migrator back${planned.ok ? ` -- the new home ${planned.targetRoot} would be set aside as ${planned.to} (${planned.files} file(s), ${planned.writtenSinceSwitch.files === null ? 'written-since unknown' : `${planned.writtenSinceSwitch.files} written since the switch`})` : ''}`);
        } else if (!fs.existsSync(migrateJournal)) {
          ctx.note(`no migrator journal at ${migrateJournal}; nothing to roll back there`);
        } else {
          const res = await runMigrator(ctx, 'rollback');
          // The migrator's rollback is the one that renames a set-aside target home
          // back onto its own path, after proving it against the manifest it took before the rename.
          // Its record (`result.rollback.setAside` = `{ to, files }`, `to` being the directory that
          // was moved aside) is carried through here, so `switch --rollback --json` names it too.
          //
          // `result.rollback.keptNew` is the no-data-loss half: the migrated home itself was not
          // deleted, it was set aside under `<home>/<current home dir>-cutover/rolled-back/<stamp>/`.
          const setAside = (res.rollback && res.rollback.setAside) || null;
          const keptNew = (res.rollback && res.rollback.keptNew) || null;
          ctx.result.migrateRollback = { ok: res.ok, exitCode: res.exitCode, refusals: res.refusals, setAside, keptNew };
          if (!res.ok) {
            // refusal-class: runtime the migrator rollback outcome is only known after it runs
            ctx.result.refusals.push(...(res.refusals || ['migrator rollback failed']));
            return finish(ctx, 1);
          }
          if (setAside) ctx.note(`the migrator restored the set-aside target ${setAside.to} (${setAside.files} file(s) verified against its manifest)`);
          if (keptNew) {
            journal.rolledBackKept = keptNew; // recorded so `--delete-rolled-back` can name it, exactly
            ctx.note(`the new home was set aside at ${keptNew.to} (${keptNew.files} file(s), ${keptNew.bytes} byte(s)); nothing was deleted`);
            // The migrator leaves its own `migrate/` dir on the target path, so with no
            // pre-existing target to rename back the "new home" still exists and the next switch finds
            // one. Move that residue into the SAME kept folder (never delete), and drop the no-respawn
            // sentinel the uninstall above wrote into it (teardown state, not data).
            const residue = finishRollbackKeep({ targetRoot: nodePath.join(home, brand.current.homeDirName), to: keptNew.to, fs });
            ctx.result.rollbackResidue = residue;
            ctx.note(residue.moved
              ? `moved the leftover migrator state into the set-aside folder; the new home is gone`
              : `left the target home in place (${residue.reason})`);
            const marker = removeNoRespawnMarker({ to: keptNew.to, fs });
            if (marker) ctx.note(`removed the stale no-respawn sentinel ${marker} from the set-aside folder`);
          }
          if (res.rollback && res.rollback.alreadyRolledBack) ctx.note(`the migrator reports: already rolled back; the new home was set aside at ${keptNew ? keptNew.to : '(no path recorded)'}; nothing to do`);
        }
        acted.push(name);
      } else if (undo.unsetKey || Array.isArray(undo.gitconfigKeys)) {
        // The gitconfig step's undo -- unset ONLY the landing.* key(s) this run wrote.
        // A value since changed (or the wrong key) is left, with a note; a value already unset is a no-op.
        for (const entry of undo.gitconfigKeys || [undo]) undoGitConfig(ctx, entry);
        acted.push(name);
      } else if (undo.restore || undo.remove) {
        if (ctx.dryRun) {
          ctx.note(`would undo ${name}`);
        } else if (undo.restore && fs.existsSync(undo.restore.backup)) {
          fs.copyFileSync(undo.restore.backup, undo.restore.path);
          ctx.note(`restored ${undo.restore.path}`);
        } else if (undo.remove) {
          fs.rmSync(undo.remove, { force: true });
          ctx.note(`removed ${undo.remove}`);
        }
        acted.push(name);
      }
    }
    ctx.result.rolledBack = acted;
  } catch (error) {
    if (error instanceof InstallError) {
      // refusal-class: runtime a rollback step threw InstallError mid-run
      ctx.result.refusals.push(error.message);
      return finish(ctx, 1);
    }
    throw error; // RETHROW: anything else is a bug, reported as exit 3 by the caller
  }
  if (journal && !ctx.dryRun) {
    journal.state = 'rolled-back';
    writeJournal(home, journal, fs, brand);
    // The legacy CTM must STAY up -- 200 on every probe through the stability window AND
    // an unchanged run count -- or the rollback fails; the success wording is reached only when it does.
    const start = record('start');
    const port = start && start.undo && Number.isInteger(start.undo.port) ? start.undo.port : ctx.port;
    const unit = ctx.platform === 'darwin' ? brand.legacy.serviceLabel : brand.legacy.serviceUnit;
    const legacy = await legacyStaysUp(ctx, port, { unit });
    ctx.result.legacyVerify = { port, ctm: legacy.code };
    ctx.result.legacyRuns = legacy.runs;
    if (!legacy.ok) {
      const restarted = legacy.runs.before !== null && legacy.runs.after !== null && legacy.runs.before !== legacy.runs.after;
      // refusal-class: runtime whether the legacy job STAYS up is only known after the stability window
      ctx.result.refusals.push(`the legacy CTM did not stay up on port ${port}: livez ${legacy.code}${restarted ? `, and the job restarted ${legacy.runs.before} -> ${legacy.runs.after} time(s) during the stability window` : ''}; start the legacy service and check its log`);
      const tail = tailUnitLog(ctx, unit, 40);
      ctx.result.legacyLogTail = tail;
      for (const line of tail) ctx.log(line);
      return finish(ctx, 1);
    }
  }
  if (ctx.deleteRolledBack !== undefined && ctx.deleteRolledBack !== null) {
    if (!deleteRolledBackFolder(ctx)) return finish(ctx, 1);
  }
  ctx.note('rolled back');
  return finish(ctx, 0);
}

// The second `switch --rollback`: nothing to undo. It names where the new home was set aside and runs
// the delete only when the operator named that folder.
function finishRolledBack(ctx, journal) {
  const kept = journal.rolledBackKept && journal.rolledBackKept.to;
  ctx.note(`already rolled back; the new home was set aside at ${kept || '(no path recorded)'}; nothing to undo`);
  ctx.result.alreadyRolledBack = true;
  if (ctx.deleteRolledBack !== undefined && ctx.deleteRolledBack !== null) {
    return finish(ctx, deleteRolledBackFolder(ctx) ? 0 : 1);
  }
  return finish(ctx, 0);
}

// Every set-aside folder this HOME's journals record: the live switch journal and every archived one
// beside it, plus the migrator's own journal inside the target home. Paths only.
function rolledBackPaths({ fs, brand, home }) {
  const paths = [];
  const dir = nodePath.dirname(journalFile(home, brand));
  let names = [];
  try {
    names = fs.readdirSync(dir).sort();
  } catch {
    names = []; // expected: a HOME with no cutover state dir has nothing recorded
  }
  for (const name of names) {
    if (name !== JOURNAL_NAME && !name.startsWith(`${JOURNAL_NAME}.`)) continue;
    const data = readJsonIfAny(nodePath.join(dir, name), fs);
    if (data && data.rolledBackKept && data.rolledBackKept.to) paths.push(data.rolledBackKept.to);
  }
  const migrator = readJsonIfAny(migrateJournalPath(home, brand), fs);
  if (migrator && migrator.rollback && migrator.rollback.keptNew && migrator.rollback.keptNew.to) paths.push(migrator.rollback.keptNew.to);
  return [...new Set(paths)];
}

/**
 * `--delete-rolled-back <path>`: delete EXACTLY the stamped folder a rollback recorded, by exact path
 * (never a prefix, never a glob), and print what went. Without the flag nothing here runs -- this is
 * the only delete in the whole cut-over path. Refuses (exit 1) unless the path equals a recorded one.
 */
function deleteRolledBackFolder(ctx) {
  const { fs, brand, home } = ctx;
  const known = rolledBackPaths({ fs, brand, home });
  const requested = nodePath.resolve(String(ctx.deleteRolledBack));
  const match = known.find((path) => nodePath.resolve(String(path)) === requested);
  // The predictable predicate owns the refusal message and the result record; the caller
  // only asks whether one fired.
  if (refusalDeleteRolledBack(ctx, { known })) return false;
  if (ctx.dryRun) {
    ctx.result.deleteRolledBack = { path: match, files: countFiles(match, fs), deleted: false, dryRun: true };
    ctx.note(`dry run: would delete the set-aside folder ${match} (nothing is written)`);
    return true;
  }
  const files = countFiles(match, fs);
  fs.rmSync(match, { recursive: true, force: true });
  ctx.result.deleteRolledBack = { path: match, files, deleted: true };
  ctx.note(`deleted the set-aside folder ${match} (${files} file(s))`);
  return true;
}

module.exports = {
  JOURNAL_SCHEMA,
  SANDBOX_MARKER,
  STEPS,
  STEP_STATES,
  cutoverDir,
  journalFile,
  migrateJournalPath,
  readJournal,
  writeJournal,
  isStepDone,
  markStep,
  stepRecord,
  // Re-exported from lib/service-exec.js, where the guard now lives (callers unchanged).
  makeServiceExec,
  planEnv,
  FRESH_INSTALL_ONLY_KEYS,
  // The refusal-class registry (lib/cutover/env-step.js), re-exported so the gate and callers
  // read one definition.
  PREDICTABLE_REFUSALS,
  REFUSAL_PREDICATES,
  // The rollback stability window and its read-only log tail (also on the module for tests).
  legacyStaysUp,
  DEFAULT_STABILITY_WINDOW_MS,
  tailUnitLog,
  AGENT_CONFIG_FILES,
  probePortFree,
  runMigrator,
  runSwitch,
};
