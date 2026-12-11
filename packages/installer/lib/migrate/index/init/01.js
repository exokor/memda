'use strict';
const S = require('../state');
const fingerprintSource = require('../parts/01-fingerprint-source');
const mergeStep = require('../parts/02-merge-step');



// The migrator's command.
// It composes the pieces beside it -- census.js (closed-world plan), engine.js (per-DB move), files.js
// (everything that is not a DB), verify.js (the independent check), journal.js (the run's record and
// its lock) -- into a single non-interactive run of the thin installer:
//
//   create-memda migrate --from <legacy home root> --home <target HOME> [--path-alias <old>=<new> ...]
//                        [--legacy-source <dir>] [--host-map <oldHost>=<newHost> ...]
//                        [--dry-run] [--json] [--sandbox]
//                        [--apply | --status | --rollback | --finalize | --rehearse | --backup | --restore]
//
// It reads ONLY --from (a legacy install home such as ~/.memda, or that home's data dir) and writes
// ONLY under --home. Exit codes: 0 success (a clean plan, a finished apply, a status), 1 a refusal or
// a verify mismatch, 2 a usage or safety problem (nothing is written), 3 an internal error -- a bug,
// not a refusal (see runMigrate's catch). The result object is also the --json output: counts and
// names only, never a cell value (secret columns included), and never a stack.
//
// Verbs. No verb is the command it has always been -- a data copy, journaled and
// resumable, with nothing on this machine touched (no service stopped or started) -- and `--dry-run`
// is the read-only plan.
//   --apply     the journaled, locked, resumable run of ALL the steps below, including the three that
//               leave this process (quiesce's legacy stop, integrations, service)
//   --status    print the journal of the target (`--json` returns it); always free
//   --rollback  undo a finished apply in reverse: the target's copy goes, integrations and the
//               legacy service come back, the journal records `rolled-back`
//   --finalize  a finished apply removes its legacy integration entries and records `finalized`;
//               it never deletes data, source or target
//   --rehearse  the dress rehearsal (rehearse.js): copy the legacy home into a scratch
//               dir, run the whole apply path against a sandbox HOME inside it, verify, report. Writes
//               only inside the scratch dir; refuses the real HOME
//   --backup    a consistent, verifiable backup of the legacy home plus a sha256 manifest
//               (backup.js); `--restore` proves it and refuses a bad backup
//
// `--apply`, `--rollback` and `--finalize` change this machine (services, client bindings), so outside
// `--sandbox` they refuse unless `--home` is the real HOME; `--dry-run`, no verb and `--status` never
// do.
//
// Steps, in order: preflight, census, quiesce, snapshot, transform-dbs, verify-dbs, transform-files,
// integrations, service, done (journal.js STEPS). The journal (schema 1) and the lock live at
// <targetRoot>/migrate/; each step is journaled `started` before it writes and `done` only once its
// postcondition holds, so a killed run resumes instead of starting over. A run that is not
// `--apply` records the quiesce, integrations and service steps `skipped` instead.
//
// `quiesce` is the fix for a source that comes back to life mid-run:
// it runs the legacy stop command -- the one step 8 used to run, AFTER the snapshot -- and then
// requires the down-check (rehearse.js `serviceDownProbe`: port closed, recorded pid gone,
// supervisor not running) to read DOWN, refusing (exit 1) and naming whatever is still up otherwise.
// Every source database's (size, mtime) and `-wal` size is recorded once that check has passed --
// after the stop, because the stop is itself what checkpoints SQLite -- and re-read after verify-dbs,
// so a writer that slipped back in (a supervisor with `Restart=on-failure`, say) is caught with the
// file named instead of being copied as a silent short read. The fingerprints live in the journal, so
// a resumed run compares against the ones its own quiesce recorded. Step 8 then only STARTS this
// install.
//
// Two things the file step cannot see -- neither is under the legacy HOME -- ride it: the pinned
// legacy defaults (pinned-defaults.js, into the target `.env`) and the agent's canonical config file
// (agent-config.js, into the target checkout). Both are PLANNED before the apply (read-only, so a
// dry run reports them and writes nothing) and written inside the transform-files step, so a resumed
// run skips them with the step and neither ever overwrites what the target already has.
//
// A third thing is written by that same step for a different reason: the clean-shutdown marker
// (boot-marker.js, into the target data dir). Migration requires a STOPPED source, so after the DBs
// verify, the target's previous exit really was graceful -- writing the marker says so, and the new
// install's first boot reads `prev=migrate` instead of the false `prev=unclean`.
//
// Published beside the rest of lib/migrate/, so it requires only node: builtins, ../brand.js, the
// installer modules it must drive (../service.js, ../layout.js) and siblings in this directory
// The two manifests are JSON data files, read with node:fs rather than required, and
// consumed exactly as committed: they are keyed by CURRENT names and every reader maps a source name
// itself (see readManifests).





{ const __split_t = require('../../../brand'); S.CURRENT = __split_t.CURRENT; S.LEGACY = __split_t.LEGACY; }
{ const __split_t = require('../../../layout'); S.DEFAULT_PORT = __split_t.DEFAULT_PORT; S.InstallError = __split_t.InstallError; }
// The three modules this file was split into: the human summary (index-format.js), the run's constants,
// manifests, result skeleton and process seams (index-options.js), and the data-only verb handlers
// (index-verbs.js). None of them requires this file back, so there is no cycle.
{ const __split_t = require('../../index-format'); S.formatMigrate = __split_t.formatMigrate; }
{ const __split_t = require('../../index-options'); S.INTERNAL_EXIT_CODE = __split_t.INTERNAL_EXIT_CODE; S.LOG_REFUSAL_LIMIT = __split_t.LOG_REFUSAL_LIMIT; S.readManifests = __split_t.readManifests; S.newResult = __split_t.newResult; S.recordingExec = __split_t.recordingExec; S.resolveRunSeams = __split_t.resolveRunSeams; S.planTargetSetAside = __split_t.planTargetSetAside; S.resolveSourceForRun = __split_t.resolveSourceForRun; S.runSyncFrom = __split_t.runSyncFrom; S.planFromStagedRun = __split_t.planFromStagedRun; }
{ const __split_t = require('../../index-verbs'); S.runStatusVerb = __split_t.runStatusVerb; S.runFinalizeVerb = __split_t.runFinalizeVerb; S.buildVerbContext = __split_t.buildVerbContext; }
{ const __split_t = require('../../maps'); S.createMaps = __split_t.createMaps; S.normalizePathAliases = __split_t.normalizePathAliases; }
{ const __split_t = require('../../census'); S.censusDataDir = __split_t.censusDataDir; }
// The real cut-over's identity carry: re-stamps the host fingerprints the boot compares (module header).
S.identityCarry = require('../../identity-carry');
{ const __split_t = require('../../files'); S.planFiles = __split_t.planFiles; S.actionKind = __split_t.actionKind; S.MAX_TRANSFORM_BYTES = __split_t.MAX_TRANSFORM_BYTES; S.archiveDirName = __split_t.ARCHIVE_DIR_NAME; }
// The `.jsonl.bak` twin restore, applied on the target sessions tree right after the file step
// wrote it (sessions-consolidate.js has the product rule it mirrors). CLASH_ARCHIVE_DIR is that step's
// own archive subdirectory, which the run's path map must not treat as a path-cell destination.
{ const __split_t = require('../../sessions-consolidate'); S.restoreSessionBakTwins = __split_t.restoreSessionBakTwins; S.CLASH_ARCHIVE_DIR = __split_t.CLASH_ARCHIVE_DIR; S.SESSIONS_DIR_NAME = __split_t.SESSIONS_DIR_NAME; }
{ const __split_t = require('../../files-manifest'); S.createManifestWriter = __split_t.createManifestWriter; S.runFileStep = __split_t.runFileStep; S.resumeFileStage = __split_t.resumeFileStage; S.runVerifyFilesStep = __split_t.runVerifyFilesStep; S.planFileCarries = __split_t.planFileCarries; S.writeReceipt = __split_t.writeReceipt; }
{ const __split_t = require('../../set-aside'); S.setAsideRefusal = __split_t.setAsideRefusal; S.wouldSetAside = __split_t.wouldSetAside; S.runSetAsideStage = __split_t.runSetAsideStage; S.recordSetAsideStep = __split_t.recordSetAsideStep; }
{ const __split_t = require('../../rollback'); S.runRollbackVerb = __split_t.runRollbackVerb; S.runSystemSteps = __split_t.runSystemSteps; S.skipSystemSteps = __split_t.skipSystemSteps; S.DATA_ONLY = __split_t.DATA_ONLY; }
{ const __split_t = require('../../layout-source'); S.resolveLegacyLayout = __split_t.resolveLegacyLayout; }
{ const __split_t = require('../../plugin-classes'); S.mergePluginRows = __split_t.mergePluginRows; }
{ const __split_t = require('../../pinned-defaults'); S.normalizeHostMaps = __split_t.normalizeHostMaps; }
// The carries that ride the file step (the pinned defaults, the agent's config, the clean-shutdown
// marker) are planned and applied by files-manifest.js; their summary lines are index-format.js's.
// The read-only plan stage -- the legacy layout, the census report, the pinned defaults, the identity
// report and the refusal rules that read them (its own module, so this file keeps its own-lines budget).
{ const __split_t = require('../../plan-stage'); S.inside = __split_t.inside; S.loadIntegrations = __split_t.loadIntegrations; S.describeSource = __split_t.describeSource; S.reportCensus = __split_t.reportCensus; S.carriedSummary = __split_t.carriedSummary; S.retiredEnvRenamed = __split_t.retiredEnvRenamed; S.pinnedDefaultRefusals = __split_t.pinnedDefaultRefusals; S.planOutsideHome = __split_t.planOutsideHome; S.integrationsWithRunMaps = __split_t.integrationsWithRunMaps; S.planIdentityForRun = __split_t.planIdentityForRun; S.unreadableSourceRefusals = __split_t.unreadableSourceRefusals; S.planStageRefusals = __split_t.planStageRefusals; }
{ const __split_t = require('../../engine'); S.planDb = __split_t.planDb; S.migrateDb = __split_t.migrateDb; S.MigrateRefusal = __split_t.MigrateRefusal; S.summarizeKvCollisions = __split_t.summarizeKvCollisions; }
// The unique-key collision scan's report shapes and its verifier hand-off (key-collision.js).
S.keyCollision = require('../../key-collision');
{ const __split_t = require('../../sessions-consolidate'); S.writeClashList = __split_t.writeClashList; }
// The operator's list of the rows a unique-key collision set aside, in the run's staging root.

// The migrator half: the provider-key file the legacy home keeps OUTSIDE the walked data dir (on
// a split install it sits beside the real brain, under live-data/) and the re-seal of the sealed
// `model_providers.api_key_encrypted` rows under this build's own AAD label. Own module: index.js is
// at its own-lines cap (module header, provider-keys.js).
{ const __split_t = require('../../provider-keys'); S.planProviderKeys = __split_t.planProviderKeys; }
// Both target-side repairs run through one entry point: the provider keys, then the two
// brand-spelled history hashes of the CTM database (target-repairs.js, history-fingerprints.js).
{ const __split_t = require('../../target-repairs'); S.applyTargetRepairs = __split_t.applyTargetRepairs; }
{ const __split_t = require('../../nested-sqlite'); S.isUnreadableDatabaseError = __split_t.isUnreadableDatabaseError; }
// SQLite's own temp files (an index rebuild over a multi-hundred-thousand-row brain spills a sort) must
// land inside a directory THIS run owns: the unix VFS's default placement is `/var/tmp`, outside
// `--home` -- under a write fence that is an unopenable file, and SQLite reports it against the
// DATABASE path. sqlite-tmpdir.js has the whole story; the same run OWNS the private staged copies
// every reader of a source database makes (a multi-GB copy on a real home: run-staging.js).
{ const __split_t = require('../../run-staging'); S.createRunStaging = __split_t.createRunStaging; S.beginRunStaging = __split_t.beginRunStaging; S.checkStagingOption = __split_t.checkStagingOption; S.sweepStaging = __split_t.sweepStaging; }
{ const __split_t = require('../../pending-work'); S.planPendingWork = __split_t.planPendingWork; S.CORE_DB_FILE = __split_t.CORE_DB_FILE; } // counts only: pending-work.js
{ const __split_t = require('../../verify'); S.verifyDb = __split_t.verifyDb; }
// The window verify -- the keyed verify plus the count proof, for a database the page delta
// migrated incrementally. The wiring lives there; this file only attaches the migrator's page block and
// routes an item with one through it.
{ const __split_t = require('../../verify-window'); S.attachPage = __split_t.attachPage; S.pageByEntry = __split_t.pageByEntry; S.windowVerifyDb = __split_t.windowVerifyDb; }
{ const __split_t = require('../../fs-writable'); S.removeTree = __split_t.removeTree; } // the redo cleanups below; a copied tree holds r-x dirs
{ const __split_t = require('../../backup'); S.runBackupVerb = __split_t.runBackupVerb; S.runRestoreVerb = __split_t.runRestoreVerb; }
{ const __split_t = require('../../source-walk'); S.lightTree = __split_t.lightTree; S.treeDigest = __split_t.treeDigest; S.sourceTreeRefusals = __split_t.sourceTreeRefusals; }
{ const __split_t = require('../../rehearse'); S.runRehearseFrom = __split_t.runRehearseFrom; S.serviceDownProbe = __split_t.serviceDownProbe; }
{ const __split_t = require('../../quiesce-checkout'); S.stopLegacyCheckout = __split_t.stopLegacyCheckout; }
{ const __split_t = require('../../journal'); S.STEP_STATES = __split_t.STEP_STATES; S.STEPS = __split_t.STEPS; S.MIGRATE_DIR_NAME = __split_t.MIGRATE_DIR_NAME; S.migrateDir = __split_t.migrateDir; S.journalPath = __split_t.journalPath; S.readJournal = __split_t.readJournal; S.writeJournal = __split_t.writeJournal; S.newJournal = __split_t.newJournal; S.stepState = __split_t.stepState; S.isStepDone = __split_t.isStepDone; S.markStep = __split_t.markStep; S.defaultIsAlive = __split_t.defaultIsAlive; S.acquireLock = __split_t.acquireLock; S.releaseLock = __split_t.releaseLock; }


// The step that owns each cleanup, so a step found `started` but not `done` can undo its own partial
// output and run again.
// `rehearse`, `backup` and `restore` are data-only verbs: they
// never reach the journaled apply, never touch a service, and write only where their own module says
// (rehearse: inside its scratch dir; backup/restore: the directory the operator names).
S.VERBS = Object.freeze(['apply', 'status', 'rollback', 'finalize', 'rehearse', 'backup', 'restore', 'sync']);

// A step that refused (exit 1) rather than crashed. It unwinds to the end of the apply, where the
// result is settled and the lock released, instead of looking like a bug.
S.StepRefusal = class StepRefusal extends Error {
  constructor(message) {
    super(message);
    this.name = 'StepRefusal';
  }
};

S.__module.exports = { runMigrate: fingerprintSource.runMigrate, formatMigrate: S.formatMigrate, verifyMigrated: fingerprintSource.verifyMigrated, STEP_STATES: S.STEP_STATES, migrateDir: S.migrateDir, legacyServiceCommands: fingerprintSource.legacyServiceCommands, makeStepRunner: mergeStep.makeStepRunner };