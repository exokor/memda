'use strict';
const S = require('../state');
const loadCache = require('./01-load-cache');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const resumeReceipt = require('../../test-resume-receipt');



function readDelegatedSummaryProof(read) {
  try {
    const summary = read();
    if (!summary || typeof summary !== 'object') return null;
    // A THENABLE is not a proof: `then` is read ONCE here, inside the same guarded boundary, and is
    // NEVER invoked, awaited or assimilated. A genuine promise is additionally observed intrinsically
    // so a rejected proof cannot become an unhandled rejection.
    const then = summary.then;
    if (typeof then === 'function') {
      loadCache.observeRejectedBoundaryPromise(summary);
      return null;
    }
    // Each field is copied EXACTLY ONCE (a proof object whose own getters are hostile must not be
    // re-read), and the pending array is captured before it is inspected or measured.
    const ok = summary.ok;
    const guardPending = summary.guardPending;
    const pending = summary.pending;
    if (typeof ok !== 'boolean' || typeof guardPending !== 'boolean') return null;
    if (!Array.isArray(pending)) return null;
    return { ok, guardPending, pendingLength: pending.length };
  } catch {
    // expected: an unreadable summary proof is unknown, never a clean summary
    return null;
  }
}

// A summary proof is POSITIVELY clean only for the literal boolean pair plus an
// actually empty pending array -- no inference from a missing flag, and an unknown
// proof is sticky: it can never be read as clean by a later observation.
function delegatedSummaryProofClean(proof) {
  return proof !== null && proof.ok === true && proof.guardPending === false && proof.pendingLength === 0;
}

// `close()` is verified ONLY when it reported a literal `ok === true` AND its own
// nested recovery is positively clean. There is NO accepted refusal: `active-loans`
// (an untouched successful loan), active-acquisition, cleanup-pending and
// guard-uncertain are all unverified, as are a malformed/unreadable return, a
// thenable (outer result or nested recovery) and a throw.
function readDelegatedCloseProof(owner) {
  try {
    const result = owner.close();
    if (!result || typeof result !== 'object') return null;
    // The OUTER close result can be a thenable as well: `then` is read ONCE, never invoked.
    const then = result.then;
    if (typeof then === 'function') {
      loadCache.observeRejectedBoundaryPromise(result);
      return null;
    }
    const ok = result.ok;
    if (ok !== true) return null;
    const recovery = result.recovery;
    if (!recovery || typeof recovery !== 'object') return null;
    // The NESTED recovery is a proof in its own right and is guarded the same way.
    const recoveryThen = recovery.then;
    if (typeof recoveryThen === 'function') {
      loadCache.observeRejectedBoundaryPromise(recovery);
      return null;
    }
    // Each nested field is captured ONCE before it is compared or measured (SPEC: a repeated
    // getter read is not the same proof as one guarded read).
    const recoveryOk = recovery.ok;
    const recoveryGuardPending = recovery.guardPending;
    const recoveryPending = recovery.pending;
    if (recoveryOk !== true || recoveryGuardPending !== false) return null;
    if (!Array.isArray(recoveryPending) || recoveryPending.length !== 0) return null;
    return { ok: true, reason: null };
  } catch {
    // expected: a thrown close is unverified, never a silent success
    return null;
  }
}

// A test file the plan's CHANGED WINDOW lists carries the `changedTest` marker, which is failure
// attribution: a known first-attempt FAIL on a file this commit itself edits stays a hard FAIL,
// with no rerun forgiveness -- one run per new input is the contract, and a repeated reliability
// campaign is tools/deflake.sh's job.
//
// The window is the plan's
// `strictChanges` when the planner wrote one -- the train since the PREVIOUS VERIFY -- not the
// plan base V, which a holding fence ages without bound (every file in V..tip is strict once and
// only once). Selection is unaffected: the same files run either way, so a
// file outside the strict window keeps the ordinary rerun (a FLAKY row, exit 0) instead of a hard
// first-attempt FAIL. Absent `strictChanges` this is exactly the older `changes` read.
//
// Cache eligibility is left exactly as annotateCacheEligibility computed it from the file's ACTUAL
// full input digest (its own blob sha is the digest's first manifest row): a green run may be
// cached, any source edit misses and re-executes, and overriding it here would throw that away.
// The ONE exception is tools/split-rerun-eligibility.js: a file whose every edit is a VERIFIED
// split's mechanical output (the retarget rewrite and its @test-inputs header), measured against
// the plan's own base -- never HEAD, which in the gate's snapshot already holds this commit's own
// changes -- is not a hand edit, so it also carries `splitRerun` and gets the ordinary rerun.
//
// Moved out of `runProjectTestFiles` verbatim (its own-line count had drifted over its ratchet
// budget): the caller hands over its own locals, and release mode still marks nothing at all.
function markChangedFromPlan({ fileSpecs, repoRoot, projectRoot, resolvedPlanPath, mode }) {
  if (mode === 'release') return;
  const changedPaths = loadCache.changedPathsFromPlan(resolvedPlanPath);
  if (!changedPaths.size) return;
  const splitRerun = S.splitRerunForSpecs(fileSpecs, { repoRoot, projectRoot, changedPaths, planPath: resolvedPlanPath });
  S.markChangedTests(fileSpecs, { repoRoot, projectRoot, changedPaths, splitRerun });
}

// Root run tmpdir: the ROOT wrapper (tools/with-test-slots.js) runs root
// test files through THIS function in process and is not a runner, so nothing had pointed
// its children's TMPDIR/TMP/TEMP at a disposable tree -- a day of root tests left hundreds
// of fixture dirs in the HOST temp dir. `launcherBaseEnv` now goes through
// lib-test-env's childLauncherEnv(), which adopts one for the ROOT project exactly as the
// CTM and Memda runners do, into the CHILD env only, and removes it when this process
// exits normally. See that function for the idempotency rule.
//
// The slot broker below takes its port-block registry from hostPortBlockDir(), not from
// brokerContext.brokerDir: this run's broker dir follows its environment, and two gates with
// different dirs must still exclude each other's 64-port blocks.

// The resource limits in force for this run,
// derived from the groups config. The fixed-port resource is always serialized at 1 --
// a file that binds a specific port number cannot share it -- while filesystem and
// local-server keep their config/override values. Returned with the `resourceLimits`
// object the scheduler is constructed with, so the caller makes one call (moved out of
// `runProjectTestFiles`: its own-line count had drifted over its ratchet budget).
function resolveResourceLimits(groupsConfig) {
  const filesystemLimit = loadCache.groupLimit(groupsConfig, ['real-sqlite', 'child-process', 'real-timers'], 2);
  const localServerLimit = loadCache.groupLimit(groupsConfig, ['spawns-server'], 1);
  const fixedPortLimit = loadCache.groupLimit(groupsConfig, ['fixed-port'], 1);
  return {
    filesystemLimit,
    localServerLimit,
    fixedPortLimit,
    resourceLimits: {
      filesystem: filesystemLimit,
      'local-server': localServerLimit,
      'fixed-port': fixedPortLimit,
    },
  };
}

// One line, always -- the effective limits actually in force for this run
// (not just the config on disk, which groupLimit() may have overridden for a memberless
// group), so a human reading suite output can tell WHY a run is slower or faster than
// expected without re-deriving these numbers by hand.
function limitsBanner(normalizedConcurrency, limits, brokerOn) {
  return `[adapter] concurrency=${normalizedConcurrency} limits filesystem=${limits.filesystemLimit} local-server=${limits.localServerLimit} fixed-port=${limits.fixedPortLimit} platform-service=exclusive broker=${brokerOn ? 'on' : 'off'}\n`;
}

// The ONE broker owner this runner builds for its phase child. `tenantId` and `runId`
// were always copied off the RESOLVED context; `role` was not, so a VERIFIER phase child
// (LAND_JOB_KIND=verifier, whose resolved context carried role 'verifier') registered as an ordinary
// session tenant and got no landing priority at all -- the waiting verifier's row read
// `role session` repeatedly. `role` is stamped here at the SOURCE, the
// same way tools/with-test-slots.js already stamps its own owner. The broker keeps its
// `roleOfRegisteredContext` fallback (tools/test-slot-broker/init/02.js) as defence in depth for a
// descendant that never resolves a context itself; with this line the fallback no longer has to fire
// for the runner's own phase child.
function runnerBrokerOwner({ brokerContext, projectRoot, laneName, registry, brokerOwner, backgroundOwner }) {
  return {
    pid: process.pid, ppid: process.ppid, worktree: projectRoot, phase: laneName,
    tenantId: brokerContext.tenantId, runId: brokerContext.runId, role: brokerContext.role ?? null,
    processRegistry: registry.ownershipDescriptor(), ...(brokerOwner || {}), ...(backgroundOwner || {}),
  };
}

// ONE aggregated slot-wait row per run, appended at SETTLE -- never per poll, never per
// slot. The broker aggregated in memory (slotWaitAggregate()); the row goes through the landing
// metrics writer (queue.appendMetric) the other landing metrics use, so a before/after comparison of a
// verify's own contention lives in the queue's own data instead of only in a wait line. Landing runs
// only -- a session gate has no landing job to attribute the row to. Kept out of runProjectTestFiles so
// that function does not grow (its own-lines budget is measured against merge-base). Fail-soft: a
// measurement is never a verdict (see loadCache.appendSlotWaitMetric).
function appendRunSlotWait({ slotBroker, noBroker, brokerContext, baseEnv, repoRoot }) {
  const landing = brokerContext?.role || baseEnv.LAND_JOB || baseEnv.LAND_JOB_KIND || baseEnv.LAND_TRIAGE;
  if (!landing || noBroker || typeof slotBroker?.slotWaitAggregate !== 'function') return null;
  return loadCache.appendSlotWaitMetric({
    aggregate: slotBroker.slotWaitAggregate(), role: slotBroker.role,
    jobId: baseEnv.LAND_JOB || null, runId: brokerContext?.runId || null, repoRoot,
  });
}

// The per-file expected-skip lookup (the caller's declared skips plus this host's
// platform skips), and its bundle-entry form. A bundle ENTRY has no `.file` of its own, so
// without the per-member map every member reached the launcher with an EMPTY expected-skip
// list and release mode refused its manifest-declared platform skip (the ctm-unit red on
// tests/process-footprint.test.js). Kept out of runProjectTestFiles so that function does not
// grow (its own-lines budget is measured against merge-base) -- the same rule
// appendRunSlotWait above follows.
function declaredSkipsForFile(rel, expectedSkips, platformExpectedSkips) {
  return [...(expectedSkips[rel] || []), ...(platformExpectedSkips[rel] || [])];
}

function bundleFileSpecWithDeclaredSkips(file, expectedSkips, platformExpectedSkips) {
  const expectedSkipsByMember = {};
  for (const rel of file.bundle.files) {
    const skips = declaredSkipsForFile(rel, expectedSkips, platformExpectedSkips);
    if (skips.length) expectedSkipsByMember[rel] = skips;
  }
  return { bundle: { ...file.bundle, expectedSkips: expectedSkipsByMember }, resources: file.resources || ['pure'], resource: file.resource, fileTimeoutMs: file.fileTimeoutMs };
}

// A gate-relative resume (see tools/test-resume-receipt.js). The gate prepared this
// invocation with the FULL requested inventory (`startGateInvocation` still sees `files`
// unchanged, so started.json names every file and reconciliation is unchanged); here we decide
// which specs the launcher actually executes and which rows are carried over from the prior
// partial receipt. Non-gated runs, or any mismatch, run everything. A module-level helper so
// runProjectTestFiles stays inside its file-size budget (docs/contributing/function-size.md).
function planGateResume({ gateBound, resumeFrom, files, fileSpecs, projectRoot, repoRoot, gateTree, laneName, resolvedPlanPath, mode, resumeMode, noCache, quiet }) {
  const resumePlan = (gateBound && resumeFrom)
    ? resumeReceipt.planResume({
      priorReceiptPath: resumeFrom,
      requestedFiles: files,
      projectRoot,
      repoRoot,
      tree: gateTree,
      lane: laneName,
      planPath: resolvedPlanPath,
      // `mode` is the phase's GRADING mode and `resumeMode` is the
      // RESUME-ONLY release signal -- planResume keeps them as SEPARATE requirements. Grading
      // stays on `mode`; the release-shape check reads `resumeMode ?? mode`; and a reused row is
      // bound to the prior receipt's own grading mode matching `mode`. CTM/Memda runners pass
      // no `resumeMode` (so their release grade is read from `mode`).
      mode,
      resumeMode,
      noCache,
    })
    : { applied: false, reason: 'not a gated resume', reuseRows: [], runIndices: fileSpecs.map((_, index) => index) };
  if (resumePlan.applied && !quiet) {
    process.stdout.write(`[test-runner-adapter] resume: ${resumePlan.reason} (${resumePlan.provenance.receiptPath})\n`);
  } else if (resumePlan.applied === false && resumeFrom && gateBound && !quiet) {
    process.stdout.write(`[test-runner-adapter] resume refused: ${resumePlan.reason}; running the full inventory\n`);
  }
  return {
    runningSpecs: resumePlan.runIndices.map((index) => fileSpecs[index]),
    reuseRows: resumePlan.applied ? resumePlan.reuseRows : [],
    // The plan identity this run is bound to. Recorded on the receipt (both branches) so
    // a later attempt reuses it without depending on this run's plan FILE surviving; `null` for
    // a planless run, which adds nothing to the receipt.
    planIdentity: resumeReceipt.planIdentityDigest(resolvedPlanPath),
  };
}

// The additive bindings attached to EVERY receipt this runner writes --
// the plan's CONTENT identity (so the next attempt's resume does not depend on this run's
// per-invocation plan file surviving) and the GRADING mode it was produced under (so a later
// planResume can require the same one). One helper so runProjectTestFiles stays inside its own-lines
// budget (docs/contributing/function-size.md); neither key is a RESULT_KEYS entry and
// validateTestResult ignores both, exactly as before.
function attachRunBindings(result, planIdentity, gradingMode) {
  if (planIdentity !== null) result.planIdentity = planIdentity;
  result.gradingMode = gradingMode;
  return result;
}

// ONE receipt still covers the full inventory. Either the launcher executes only the
// specs the resume did not carry -- and the carried rows are merged in with their ORIGINAL
// attempt records, so a carried FAIL stays red -- or, when the prior run had already completed
// everything, nothing is executed and the receipt is assembled from the carried rows alone.
// A launcher admission primary is carried into the partial receipt that launcher already wrote
// (the helper never replaces the primary) and the SAME error is rethrown, so the exit-code
// mapping is unchanged. A module-level helper for the same file-size reason as above.
async function runSuiteWithResume({ launcher, runningSpecs, reuseRows, outputPath, context, buildWholeInventoryReceipt }) {
  if (runningSpecs.length === 0) return buildWholeInventoryReceipt();
  let result;
  try {
    result = await launcher.runSuite({
      project: context.project,
      rootDir: context.projectRoot,
      runRoot: context.runRoot,
      lane: context.laneName,
      mode: context.mode,
      files: runningSpecs,
      baseEnv: context.launcherBaseEnv,
      fileTimeoutMs: context.fileTimeoutFn,
      processTimeoutMs: context.processTimeoutFn,
      quarantineIndex: context.quarantineIndex,
      tree: context.resolvedTree,
      artifactDigest: context.artifactDigest || S.digestFiles(context.absoluteFiles),
      resultPath: outputPath,
      planPath: context.resolvedPlanPath,
      // `timings` is already loaded above keyed by the same
      // relFile/timingKeys shape onFileComplete writes back to -- longest-first
      // scheduling reads it directly, no extra load.
      durationsByFile: context.timings, runFirstFiles: context.runFirstFiles,
      // Supplied ONLY for an inherited delegated owner, so root and
      // `--no-broker` runs keep their exact previous contract. The reviewed launcher
      // invokes this ONCE, after every scheduled task/rerun settled and after its one
      // scheduler reconciliation, but BEFORE any of its three receipt/cache writes --
      // so row qualification and the fixed admission evidence are in place before
      // publication and no late cache rollback or second receipt is ever needed.
      ...(context.delegatedOwner ? { finalizeSuite: () => context.finalizeDelegatedOwner(context.delegatedOwner) } : {}),
    });
  } catch (error) {
    // This run was displaced AGAIN. The launcher's partial receipt at outputPath holds
    // only THIS attempt's rows, so a third attempt would reuse only this one and lose the
    // earlier attempts'. Merge the carried rows into that partial in place (the helper never
    // replaces the primary), then rethrow the SAME error so the exit-code mapping (the
    // failurePrimaryExitCode over error.receipt) is unchanged.
    resumeReceipt.carryIntoPartialReceipt({ reuseRows, error, outputPath, gradingMode: context.mode });
    throw error;
  }
  resumeReceipt.mergeResumeRows(result, reuseRows);
  return result;
}

// `resumeMode` (on the options below) is a RESUME-ONLY mode override. `mode` still
// governs GRADING (quarantine FAIL, all-SKIPPED FAIL, attemptsFor); `resumeMode` only decides
// whether planResume may reuse a prior receipt. The gate's root adapter runs in `mode:
// 'development'` but hands the release signal here so a release-mode gate run can resume.
// Default `undefined` -> planResume falls back to `mode` (CTM/Memda runners are unchanged).
async function runProjectTestFiles({
  project,
  projectRoot,
  repoRoot = path.resolve(projectRoot, '..'),
  files,
  concurrency = 1,
  mode = 'development',
  lane,
  // An adapter that is its own runner process (no caller-supplied
  // runRoot) gets the same short per-run root as both runners, not a long mkdtemp name
  // under os.tmpdir() -- children then inherit ONE tree that is removed with the run.
  runRoot = S.createRunTmpRoot(),
  resultPath,
  timingsPath,
  groupConfigPath,
  quarantinePath,
  platformSkipsPath,
  streaksPath,
  flakyLedgerPath,
  attempts,
  runLiveE2e = false,
  networkAllowlist = [],
  expectedSkips = {},
  fileTimeoutMs,
  processTimeoutMs,
  terminalExitGraceMs,
  // Exit-hang instrumentation: pass-through launcher tuning knobs, and a
  // test-only spawnImpl override so a hermetic test can exercise this real
  // pipeline (fixture, NODE_OPTIONS composition, ledger, printResult) against a
  // deterministic fake child instead of a real, timing-sensitive Node subprocess.
  postTestStallGraceMs,
  reportGraceMs,
  nativeSampleWaitMs,
  nativeSampleTimeoutMs,
  cancelGraceMs,
  spawnImpl,
  // The same test-only-override pattern as
  // spawnImpl above -- execFileImpl lets a hermetic test control the `ps` CPU
  // sample the launcher takes at kill time; sampleIdleCoresImpl controls the
  // starved-rerun idle poll; the three starved* knobs are constructor-injectable,
  // no env flags.
  execFileImpl,
  sampleIdleCoresImpl,
  loadavgImpl,
  starvedCpuShare,
  starvedRerunWaitMs,
  starvedRerunIdleCores,
  tree,
  artifactDigest,
  // The gate's persisted plan path (tests/.results/plan-*.json),
  // passed through --plan by run-test-suite.js / run-hermetic.js's own CLI
  // parsing (and this file's --config JSON for memda). Absent -> null in the
  // receipt (createTestResult's default), not a schema error by itself -- a
  // receipt is only wrong if planPath is missing/undefined, never if it's null.
  planPath,
  // Explicit local evidence owner supplied by the parent that prepared
  // this invocation. It is never forwarded through ambient environment; a
  // later explicit structured config path may carry it.
  gateInvocation,
  // The prior run's partial receipt to resume from (a full path). Only a
  // gated, release-mode, --no-cache invocation reuses anything; the plan is
  // validated against the prior started.json and refused on any mismatch.
  resumeFrom = null, resumeMode,
  // The one opt-out, a CLI argument on both runners and the
  // gate -- never an env flag. Cache is ON by default in source.
  noCache = false, runFirstFiles,
  baseEnv = process.env,
  quiet = false,
  // The ONE construction site for BOTH
  // projects (CTM calls runProjectTestFiles in-process; memda's
  // run-hermetic.js serializes this same option through --config JSON to this
  // file's own CLI entry point below) -- default ON, `--no-broker` (parsed in
  // both projects' CLI arg parsers) is the only opt-out, never an env flag.
  noBroker = false,
  // Root-level bare-node wrappers pass their resolved broker context through
  // here. Project runners leave both unset and retain their existing broker
  // construction exactly.
  brokerDir,
  brokerOwner,
  // The ONE
  // construction site of the INHERITED delegated owner. Absent -> the production
  // class, exactly as before. No new schema, global manager, event protocol or env
  // flag; a caller that never inherits an authority never consults it.
  createDelegatedBroker = (options) => new S.DelegatedSlotBroker(options),
} = {}) {
  if (!S.PROJECTS.has(project)) throw new Error(`unknown test-runner project: ${project}`);
  if (!projectRoot) throw new Error('projectRoot is required');
  if (!Array.isArray(files) || !files.length) throw new Error('test runner refuses an empty file set');
  if (mode !== 'development' && mode !== 'release') throw new Error(`unknown test runner mode: ${mode}`);
  const gateBound = gateInvocation !== undefined && gateInvocation !== null;
  let resolvedPlanPath;
  let gateTree;
  let gateHandle = null;
  if (gateBound) {
    try {
      if (typeof gateInvocation !== 'string' || gateInvocation.length === 0) throw loadCache.gatePreflightError();
      resolvedPlanPath = planPath == null ? null : fs.realpathSync(planPath);
      gateTree = loadCache.resolveTree(repoRoot);
      if (tree !== undefined && tree !== gateTree) throw loadCache.gatePreflightError();
    } catch (error) {
      if (S.gateCoverage.isGateEvidenceError(error)) throw error;
      throw loadCache.gatePreflightError();
    }
    gateHandle = S.gateCoverage.startGateInvocation(gateInvocation, {
      repoRoot,
      projectRoot,
      tree: gateTree,
      planPath: resolvedPlanPath,
      files,
    });
  }
  const normalizedConcurrency = loadCache.normalizeConcurrency(concurrency);
  const envPrefix = project === 'ctm' ? 'CTM' : (project === 'memda' ? 'MEMDA' : 'ROOT');
  // fileTimeoutMs may be a plain number (back-compat: every file gets the SAME
  // ceiling) or a `(relFile) => ms` function (per-file, tier-derived by default) --
  // resolved lazily per file below, never eagerly for the whole suite.
  const fileTimeoutFn = typeof fileTimeoutMs === 'function'
    ? fileTimeoutMs
    : (fileTimeoutMs !== undefined
      ? () => fileTimeoutMs
      : (relFile) => S.fileTimeoutMsFor(relFile, { env: baseEnv, envKey: `${envPrefix}_TEST_FILE_TIMEOUT_MS` }));
  const processTimeoutFn = typeof processTimeoutMs === 'function'
    ? processTimeoutMs
    : (processTimeoutMs !== undefined
      ? () => processTimeoutMs
      : (relFile) => fileTimeoutFn(relFile) + 250);
  const groupFile = groupConfigPath || loadCache.defaultPath(projectRoot, baseEnv, `${envPrefix}_TEST_GROUPS_PATH`, 'tests/test-groups.json');
  const quarantineFile = quarantinePath || loadCache.defaultPath(projectRoot, baseEnv, `${envPrefix}_TEST_QUARANTINE_PATH`, 'tests/quarantine.json');
  // The declared platform skips of THIS host's
  // platform join any caller-provided expectedSkips; release mode still refuses every other skip.
  const platformSkipsFile = platformSkipsPath || path.join(projectRoot, 'tests', 'platform-skips.json');
  const streakFile = streaksPath || loadCache.streaksStorePath(projectRoot, repoRoot, baseEnv, `${envPrefix}_TEST_QUARANTINE_STREAKS_PATH`, `${envPrefix}_TEST_QUARANTINE_STREAKS_DIR`, 'tests/.quarantine-streaks.json');
  // One machine-level store (outside git) for flaky, starved and harness
  // events alike; the per-project env override and the explicit option stay for
  // tests that need an isolated path.
  const flakyEnvPath = baseEnv[`${envPrefix}_TEST_FLAKY_LEDGER_PATH`];
  const flakyFile = flakyLedgerPath || (flakyEnvPath ? path.resolve(projectRoot, flakyEnvPath) : S.flakyLedgerLib.flakeStorePath({ env: baseEnv }));
  const timingFile = timingsPath || loadCache.defaultPath(projectRoot, baseEnv, `${envPrefix}_TEST_TIMING_PATH`, 'tests/.timings.json');
  const outputPath = loadCache.canonicalizeImmediateResultParent(resultPath || loadCache.defaultPath(
    projectRoot,
    baseEnv,
    `${envPrefix}_TEST_RESULT_PATH`,
    `tests/.results/${project}-${process.pid}.json`,
  ));
  if (!gateBound) resolvedPlanPath = planPath == null ? null : loadCache.canonicalizeImmediateResultParent(planPath);
  const isBundleEntry = (file) => file && typeof file === 'object' && file.bundle;
  const classificationFiles = files.flatMap((file) => (
    isBundleEntry(file) ? file.bundle.files : [file]
  ));
  const groupsConfig = S.testGroupsLib.loadTestGroups(groupFile, projectRoot, { files: classificationFiles, repoRoot });
  const quarantineData = S.quarantineLib.scopeQuarantineToProjects(S.quarantineLib.loadQuarantine(quarantineFile), { runRoot: projectRoot, repoRoot });
  const platformExpectedSkips = S.platformSkipsLib.expectedSkipsFor(S.platformSkipsLib.loadPlatformSkips(platformSkipsFile));
  const quarantineIndex = S.quarantineLib.buildQuarantineIndex(quarantineData.entries);
  const streaks = S.quarantineLib.loadStreaks(streakFile);
  const timings = loadCache.readJsonIfPresent(timingFile, {});
  // A bundle entry (`{ bundle: { id, files } }`) has no `.file` of its own --
  // its members contribute their OWN (relative) timing keys instead.
  const timingKeys = new Map();
  for (const file of files) {
    if (isBundleEntry(file)) {
      for (const rel of file.bundle.files) timingKeys.set(rel, rel);
      continue;
    }
    const rel = S.projectFile(projectRoot, file);
    timingKeys.set(rel, project === 'ctm' && path.isAbsolute(file) ? file : rel);
  }
  const maxAttempts = loadCache.attemptsFor({ project, mode, env: baseEnv, attempts });
  let bundleCount = 0;
  let bundleMemberCount = 0;
  const fileSpecs = files.map((file) => {
    if (isBundleEntry(file)) {
      bundleCount += 1;
      bundleMemberCount += file.bundle.files.length;
      return bundleFileSpecWithDeclaredSkips(file, expectedSkips, platformExpectedSkips);
    }
    const rel = S.projectFile(projectRoot, file);
    return loadCache.deriveFileSpec({
      project,
      projectRoot,
      file,
      groupsConfig,
      attempts: maxAttempts,
      runLiveE2e,
      networkAllowlist,
      expectedSkips: declaredSkipsForFile(rel, expectedSkips, platformExpectedSkips),
    });
  });
  const singleCount = fileSpecs.length - bundleCount;

  // Compute an input digest + eligibility for every non-bundle
  // file spec, once per run. Graph/blob-sha loading is fail-closed the same way
  // the --changed path is (run-test-suite.js, run-changed.js): a
  // DECLARED_SITES_INVALID error, or any git failure, just disables the cache
  // for this run (every fileSpec.cache stays undefined -> ineligible) rather
  // than crashing a suite that would otherwise pass. Bundle members are not
  // cached individually (out of scope here); they always run.
  // Hoisted out of the try block below so red attribution (run
  // later, after the launcher returns) can reuse the SAME loaded graph and
  // blob-sha map -- "only when the cache machinery is on" means exactly these
  // two staying non-null, the same condition annotateCacheEligibility ran
  // under.
  let cacheGraph = null;
  let cacheBlobShaOf = null;
  if (!noCache) {
    try {
      const graph = loadCache.loadCacheGraph(repoRoot, projectRoot, fileSpecs);
      const blobShaOf = S.digestLib.blobShaMap(repoRoot);
      const quarantinedFiles = new Set((quarantineData.entries || []).map((entry) => entry.file));
      loadCache.annotateCacheEligibility(fileSpecs, {
        projectRoot, repoRoot, project, graph, blobShaOf, quarantinedFiles, flakyFile, fileTimeoutFn,
      });
      cacheGraph = graph;
      cacheBlobShaOf = blobShaOf;
    } catch (error) {
      // expected: DECLARED_SITES_INVALID or a git failure (detached HEAD,
      // no repo) -- fail closed by leaving fileSpec.cache unset (ineligible), not
      // by widening or crashing.
      process.stdout.write(`[adapter] cache disabled for this run: ${error.message}\n`);
    }
  }

  markChangedFromPlan({ fileSpecs, repoRoot, projectRoot, resolvedPlanPath, mode });

  fs.mkdirSync(runRoot, { recursive: true });
  const limits = resolveResourceLimits(groupsConfig);
  // One broker per runner PROCESS (not per suite/phase) -- both projects'
  // runners (tools/test-runner-adapter.js -> tools/test-process-launcher.js ->
  // tools/test-resource-scheduler.js) share this one construction site, whether
  // called in-process (CTM's run-test-suite.js) or via this file's own --config
  // CLI entry point (memda's run-hermetic.js spawns THIS file as the runner
  // process). `dir` is left at its default ($TMPDIR/ctm-memda-test-slots) so
  // every runner process on the host -- any worktree, any project -- shares the
  // one host-wide directory (capacity is host-wide).
  const laneName = lane || loadCache.inferLane(files, projectRoot);
  // The resume plan is computed HERE, after `laneName` resolves -- the plan is bound to
  // the lane, and evaluating it before this line would read the binding in its temporal dead zone.
  const { runningSpecs, reuseRows, planIdentity } = planGateResume({
    gateBound, resumeFrom, files, fileSpecs, projectRoot, repoRoot, gateTree, laneName,
    resolvedPlanPath, mode, resumeMode, noCache, quiet,
  });
  // Every non-test-only adapter root joins (or creates) the same registered
  // host context before it constructs a broker. This keeps staged worktrees and
  // their fixture children in one tenant rather than deriving identity from a
  // temporary checkout path. --no-broker meta-tests remain fully private.
  const brokerContext = noBroker ? null : S.resolveBrokerContext({
    cwd: projectRoot,
    env: baseEnv,
    owner: { pid: process.pid, ppid: process.ppid },
    ...(brokerDir ? { brokerDir } : {}),
  });
  // This adapter is the controller's delegate (controllerParent below) and
  // test files link to the adapter's own registry through the broker descriptor.
  // Forwarding the raw controller variable let hermetic test worlds (temp slot
  // dirs, deflake fixtures, release/nightly fixtures) enrol as delegates of the
  // live pre-push registry and then delete their registry files, which made a
  // green gate's closure UNKNOWN and blocked the push. Never mutate baseEnv.
  const launcherBaseEnv = S.childLauncherEnv({ ...baseEnv, ...(brokerContext ? S.contextEnv(brokerContext) : {}) }, project);
  delete launcherBaseEnv[S.PARENT_PROCESS_REGISTRY_ENV];
  const inheritedReservation = S.decodeDescriptor(launcherBaseEnv[S.DESCRIPTOR_ENV]);
  const inheritedValidation = inheritedReservation ? S.validateDescriptor(inheritedReservation) : null;
  // Lives outside disposable runRoot: a broker may need descendant evidence
  // after this adapter crashes or its scratch tree is removed.
  const registry = new S.ChildProcessRegistry({ registryPath: path.join(brokerContext?.brokerDir || os.tmpdir(), 'process-registries', `${brokerContext?.runId || 'local'}-${process.pid}-${crypto.randomUUID()}.json`), parentRegistries: inheritedValidation?.processRegistries || [],controllerParent:baseEnv[S.PARENT_PROCESS_REGISTRY_ENV] });
  // ---------------------------------------------------------------------------
  // The delegated owner's LIFECYCLE starts here. The owner is
  // retained IMMEDIATELY (before any further fallible scheduler/launcher/log setup),
  // the finalization flag and the SYNCHRONOUS finalizer closure are declared before
  // it, and the `try` below protects every post-factory step through the function's
  // return. The guarded body keeps its existing indentation on purpose: this change
  // adds the lifecycle boundary, it does not reformat the function.
  //
  // The inherited authority was already decoded AND live-validated above; the factory
  // is never consulted for an absent inheritance, a root claim or `--no-broker`.
  let delegatedOwner = null;
  let delegatedFinalizationAttempted = false;
  // `attempted` is recorded BEFORE any owner observation, so a throw can never be read
  // as "never attempted". The three observations run in ONE fixed order -- failed-only
  // retry, ONE close, then the LIVE summary -- each one even when an earlier one threw.
  const finalizeDelegatedOwner = (owner) => {
    delegatedFinalizationAttempted = true;
    // ALL THREE proofs are computed first, in this fixed order, even when an earlier one failed or
    // was unreadable: the failed-only retry, the ONE close, then the LIVE summary. The retry's own
    // result is OBSERVED (never discarded, never a status-only call), so an unreadable retry proof is
    // sticky and cannot be offset by an otherwise clean close or live summary.
    const retryProof = readDelegatedSummaryProof(() => owner.retryFailedBorrows());
    const closeProof = readDelegatedCloseProof(owner);
    const liveProof = readDelegatedSummaryProof(() => owner.snapshotRecovery());
    // Literal `true` ONLY when every proof is positively verified: a clean failed-only retry, a
    // POSITIVE close (literal `ok === true` plus a nested clean recovery -- the ordinary
    // `active-loans` refusal is NOT accepted, because an untouched successful loan must never be
    // released or releaseAll'd just to fabricate closure), and a clean LIVE summary. Exceptions are
    // never thrown and never serialized.
    return delegatedSummaryProofClean(retryProof) && closeProof !== null && delegatedSummaryProofClean(liveProof);
  };
  const finalizeIfUnverified = () => (
    delegatedOwner && !delegatedFinalizationAttempted ? finalizeDelegatedOwner(delegatedOwner) : false
  );
  try {
  const slotBroker = noBroker ? null : (inheritedReservation
    ? (delegatedOwner = createDelegatedBroker({
      descriptor: inheritedReservation,
      owner: { pid: process.pid, ppid: process.ppid },
    }))
    : new S.HostSlotBroker({
      dir: brokerContext.brokerDir, portBlockDir: S.hostPortBlockDir(),
      owner: runnerBrokerOwner({ brokerContext, projectRoot, laneName, registry, brokerOwner, backgroundOwner: loadCache.backgroundBrokerOwner() }),
    }));
  const scheduler = new S.TestResourceScheduler({
    maxConcurrent: normalizedConcurrency,
    resourceLimits: limits.resourceLimits,
    slotBroker,
  });
  // Register this runner's plan once fileSpecs is known --
  // remaining = bundleMemberCount + singleCount, the LOGICAL file count the
  // plan reports (a bundle consumes one unit per member, matching the
  // per-member completion callback below, not the physical file spec count).
  // Only a fresh (non-delegated) HostSlotBroker owns the admission queue;
  // DelegatedSlotBroker has no registerTenantPlan and is left alone.
  // Best-effort: a failure here is a size-class hint lost, never a reason to
  // fail the suite.
  if (slotBroker && typeof slotBroker.registerTenantPlan === 'function') {
    try { slotBroker.registerTenantPlan({ tenantId: slotBroker.tenantId, remainingFiles: bundleMemberCount + singleCount }); }
    catch { /* expected: best-effort size-class hint, never fails the suite */ }
  }
  process.stdout.write(limitsBanner(normalizedConcurrency, limits, slotBroker));
  process.stdout.write(`[adapter] bundles=${bundleCount} members=${bundleMemberCount} singles=${singleCount}\n`);
  const shadowMismatches = [];
  const launcher = new S.TestProcessLauncher({
    scheduler,
    registry,
    // Grace between a complete TAP summary and killing a child that is still alive
    // (a leaked handle); undefined -> the launcher's default.
    ...(terminalExitGraceMs !== undefined ? { terminalExitGraceMs } : {}),
    ...(spawnImpl ? { spawnImpl } : {}),
    ...(postTestStallGraceMs !== undefined ? { postTestStallGraceMs } : {}),
    ...(reportGraceMs !== undefined ? { reportGraceMs } : {}),
    ...(nativeSampleWaitMs !== undefined ? { nativeSampleWaitMs } : {}),
    ...(nativeSampleTimeoutMs !== undefined ? { nativeSampleTimeoutMs } : {}),
    ...(cancelGraceMs !== undefined ? { cancelGraceMs } : {}),
    ...(execFileImpl ? { execFileImpl } : {}),
    ...(sampleIdleCoresImpl ? { sampleIdleCoresImpl } : {}),
    ...(loadavgImpl ? { loadavgImpl } : {}),
    ...(starvedCpuShare !== undefined ? { starvedCpuShare } : {}),
    ...(starvedRerunWaitMs !== undefined ? { starvedRerunWaitMs } : {}),
    ...(starvedRerunIdleCores !== undefined ? { starvedRerunIdleCores } : {}),
    noCache,
    onFileComplete(row) {
      try { S.tmpLeakGuard.recordFileWindow(row); }
      catch { /* expected: window logging is diagnostic only; a failure never fails the suite */ }
      // Decrement the registered plan by one LOGICAL FILE per
      // completion (a bundle fires this once per member row), so the count
      // reaches 0 exactly on the final logical file. completeWorkUnit floors
      // at 0 by design; the size class is a fairness heuristic.
      if (slotBroker && typeof slotBroker.completeWorkUnit === 'function') {
        try { slotBroker.completeWorkUnit({ tenantId: slotBroker.tenantId, count: 1 }); }
        catch { /* expected: best-effort size-class hint, never fails the suite */ }
      }
      for (const attemptRow of row.attempts) {
        const comparison = loadCache.shadowCompareAttemptVerdict(attemptRow, { mode });
        if (!comparison.ok) shadowMismatches.push({ file: row.file, attempt: attemptRow.attempt, ...comparison });
      }
      const firstAttemptMs = row.attempts[0]?.durationMs || 0;
      const retryMs = row.attempts.slice(1).reduce((sum, attemptRow) => sum + attemptRow.durationMs, 0);
      timings[timingKeys.get(row.file) || row.file] = {
        // Scheduling cost is first-attempt cost; retries are diagnosis, not a
        // reason to make a file monopolize the next LPT queue.
        durationMs: firstAttemptMs,
        firstAttemptMs,
        retryMs,
        finishedAt: row.attempts.at(-1).finishedAt,
      };
      if (!quiet) {
        process.stdout.write(`\n▶ ${row.file}\n`);
        for (const attemptRow of row.attempts) process.stdout.write(`${attemptRow.stdout}${attemptRow.stderr}`);
      }
    },
  });
  const absoluteFiles = files.flatMap((file) => (
    isBundleEntry(file)
      ? file.bundle.files.map((rel) => path.resolve(projectRoot, rel))
      : [path.resolve(projectRoot, file)]
  ));
  const resolvedTree = gateBound ? gateTree : (tree || loadCache.resolveTree(repoRoot));
  const result = await runSuiteWithResume({
    launcher,
    runningSpecs,
    reuseRows,
    outputPath,
    context: {
      project, projectRoot, runRoot, laneName, mode, launcherBaseEnv, fileTimeoutFn, processTimeoutFn,
      quarantineIndex, resolvedTree, artifactDigest, absoluteFiles, timings, resolvedPlanPath,
      delegatedOwner, finalizeDelegatedOwner, runFirstFiles,
    },
    buildWholeInventoryReceipt: () => resumeReceipt.buildResumedResult({
      reuseRows, tree: resolvedTree, lane: laneName, planPath: resolvedPlanPath, gradingMode: mode, projectRoot, files,
    }),
  });
  // Bind this receipt to the plan's CONTENT and to the GRADING mode it was
  // produced under, attached after the merge (which only touches tests/phases) and before the write
  // below. Kept in its own helper so this function stays inside its own-lines budget.
  attachRunBindings(result, planIdentity, mode);

  if (shadowMismatches.length) {
    throw new Error(`explicit/legacy verdict shadow mismatch: ${JSON.stringify(shadowMismatches)}`);
  }

  const removalPrompts = [];
  // Only THIS run's own touched keys go into the merge below -- `streaks`
  // stays the full snapshot loaded at start-of-run (used for the >= REMOVAL_STREAK_
  // THRESHOLD check above, which only needs this run's own count), while
  // `touchedStreaks` is what a sibling process's concurrent update must not lose.
  const touchedStreaks = {};
  for (const testRow of result.tests) {
    if (testRow.qualification?.ok === false) continue; // expected: unverified execution grants no quarantine-removal credit
    const terminal = testRow.attempts.at(-1);
    for (const record of terminal.records) {
      if (record.skip) continue;
      const entry = S.quarantineLib.findQuarantineEntry(quarantineIndex, testRow.file, record.name);
      if (!entry) continue;
      const key = S.quarantineLib.quarantineKey(entry.file, entry.test);
      const count = S.quarantineLib.recordOutcome(streaks, key, record.ok);
      touchedStreaks[key] = count;
      if (record.ok && count >= S.quarantineLib.REMOVAL_STREAK_THRESHOLD) {
        removalPrompts.push(S.quarantineLib.removalPromptLine(entry, count));
      }
    }
    // Synthetic names ((exit-hang)/(file)) never appear as TAP records, so the
    // record-name loop above can never build a streak for them -- checked
    // separately here, against BOTH synthetic names (a file's quarantine entry
    // may be registered under either), independent of whether this run actually
    // produced a flaky event for it. okFlag only on a first-attempt-clean PASS
    // (no rerun needed, no hang): the same "did it recover" signal the removal
    // streak measures for a real test name.
    const okFlag = testRow.attempts.length === 1
      && terminal.verdict === 'PASS'
      && !terminal.exitHang
      && !terminal.timedOut;
    for (const syntheticName of ['(exit-hang)', '(file)']) {
      const entry = S.quarantineLib.findQuarantineEntry(quarantineIndex, testRow.file, syntheticName);
      if (!entry) continue;
      const key = S.quarantineLib.quarantineKey(entry.file, entry.test);
      const count = S.quarantineLib.recordOutcome(streaks, key, okFlag);
      touchedStreaks[key] = count;
      if (okFlag && count >= S.quarantineLib.REMOVAL_STREAK_THRESHOLD) {
        removalPrompts.push(S.quarantineLib.removalPromptLine(entry, count));
      }
    }
  }
  await S.quarantineLib.mergeAndWriteStreaksAtomic(touchedStreaks, streakFile);
  // Prune: drop timing entries for files that no longer
  // exist so stale/renamed-away keys don't accumulate in the timings file forever.
  for (const key of Object.keys(timings)) {
    const abs = path.isAbsolute(key) ? key : path.join(projectRoot, key);
    if (!fs.existsSync(abs)) delete timings[key];
  }
  loadCache.writeJsonAtomic(timingFile, timings);

  const flakyEvents = [];
  const starvedEvents = [];
  const harnessEvents = [];
  const storeContext = { project, tree: resolvedTree, worktree: loadCache.realCheckoutName(repoRoot, projectRoot) };
  const planDispositions = loadCache.planDispositionsByRepoFile(resolvedPlanPath);
  const dispositionOf = (file) => planDispositions.get(S.slash(path.relative(repoRoot, path.resolve(projectRoot, file)))) ?? null;
  for (const testRow of result.tests.filter((row) => row.verdict === 'FLAKY')) {
    const first = testRow.attempts[0];
    // A first attempt whose TAP output the parser cannot attribute
    // (no plan, count mismatch) or that never produced one (timeout) is a HARNESS
    // failure -- the "pass on rerun" is not evidence the TEST is flaky, it is the
    // harness getting lucky the second time. Recorded to the harness ledger, and
    // the run's verdict for this file is forced back to FAIL, never FLAKY.
    //
    // That forcing is skipped ONLY when attempt 1 already resolved AT LEAST ONE failing
    // name to a quarantine.json entry AND left NO genuine, non-quarantined failure
    // (`first.quarantined.length > 0 && first.failed.length === 0`). A
    // plan/parsed-count mismatch (e.g. a nested suite's own subtests, see
    // tools/test-process-launcher.js's parseTapRecords) can make the harness lose
    // confidence in its OWN attribution even though the failing name it did
    // parse already matched quarantine.json -- stomping that to FAIL would hide
    // a valid quarantine and fail the gate for a test the owner already
    // accepted as flaky (AGENTS.md, test quarantine). A total non-attribution with NO
    // quarantine match at all (a crashed parent, zero TAP output) is still a
    // genuine harness failure and forces FAIL below, same as before -- as is
    // any genuinely unattributed AND unquarantined failure.
    const attributedByQuarantine = first.tapAttribution === null
      && first.failed.length === 0 && first.quarantined.length > 0;
    const harnessKind = attributedByQuarantine ? null : loadCache.classifyHarnessFailure(first);
    if (harnessKind) {
      harnessEvents.push({
        ts: testRow.attempts.at(-1).finishedAt,
        project,
        run_id: `${project}-${result.startedAt}-${process.pid}`,
        file: testRow.file,
        kind: harnessKind,
        detail: `attempt 1 exitCode=${first.exitCode} timedOut=${first.timedOut} outputBytes=${first.outputBytes}`,
      });
      testRow.verdict = 'FAIL';
      testRow.exitCode = 1;
      testRow.reasons.push(`harness could not attribute attempt 1's TAP output (${harnessKind}) -- not a genuine flake`);
      const phase = result.phases.find((row) => row.id === testRow.file);
      if (phase) phase.verdict = 'FAIL';
      result.verdict = 'FAIL';
      continue;
    }
    // A starved
    // first attempt (killed at its wall budget having received less than
    // starvedCpuShare of it) is attributed, not judged -- PASS on the isolated
    // rerun stays PASS, never FLAKY, with a `starved` ledger event (evidence,
    // like FLAKY) instead of a flaky one. This conversion applies ONLY to a
    // NON-exit-hang starved attempt: exit-hang keeps its own named kind AND
    // stays FLAKY even when it also happens to be starved (see the exit-hang
    // branch below, which now carries the same starved/cpuSecondsAtKill/
    // budgetMs fields additively onto its own event instead of converting).
    if (first.starved && !first.exitHang) {
      const starvedName = first.failed.length ? first.failed[0].test : '(file)';
      starvedEvents.push({
        file: testRow.file,
        test: starvedName,
        // The `.results/*.json` this run writes (the same path the
        // `[test-result] <path>` line prints) -- a store row is only diagnosable
        // while somebody can still find the run's full TAP, and the event may come
        // from another checkout entirely.
        resultsPath: path.resolve(outputPath),
        firstFailure: loadCache.failureTextFor(first, starvedName),
        failureText: loadCache.failureTextFor(first, starvedName),
        concurrency: first.inFlightAtStart ?? 0,
        tier: S.tierForFile(testRow.file),
        bundle: first.bundle || null,
        hostLoad1m: first.hostLoad1m ?? null,
        hostIdleCores: first.hostIdleCores ?? null,
        foreignTestProcs: first.foreignTestProcs ?? null,
        brokerSlots: first.brokerSlots ?? null,
        at: testRow.attempts.at(-1).finishedAt,
        attempt: 1,
        cause: 'starved',
        disposition: dispositionOf(testRow.file),
        starved: true,
        cpuSecondsAtKill: first.cpuSecondsAtKill,
        budgetMs: first.budgetMs,
        idleCoresAtKill: first.idleCoresAtKill, // the corroborating host evidence
      });
      testRow.verdict = 'PASS';
      testRow.exitCode = 0;
      testRow.starvedFirstAttempt = true;
      const phase = result.phases.find((row) => row.id === testRow.file);
      if (phase) phase.verdict = 'PASS';
      continue;
    }
    // An exitHang first attempt has no `not ok` record to name (every TAP
    // record it managed to print was `ok`) -- '(exit-hang)' is a DIFFERENT
    // synthetic name than '(file)' so the ledger/report can tell "the whole file
    // failed some other way" apart from "it finished but never exited" at a glance.
    const names = first.failed.length
      ? first.failed.map((row) => row.test)
      : (first.exitHang ? ['(exit-hang)'] : ['(file)']);
    // Synthetic names are quarantinable like any test name (AGENTS.md test quarantine;
    // flaky-ledger-lib's own recurrence message tells the user to add exactly
    // this kind of entry). The ledger row below is still appended -- evidence
    // is never suppressed -- only the recurrence-block verdict, applied further
    // down, is replaced by a visible QUARANTINED (or, in release mode, FAIL).
    if (!first.failed.length) {
      const syntheticEntry = S.quarantineLib.findQuarantineEntry(quarantineIndex, testRow.file, names[0]);
      if (syntheticEntry) {
        testRow.quarantinedSynthetic = {
          file: testRow.file, test: names[0], owner: syntheticEntry.owner, evidence: syntheticEntry.evidence,
        };
      }
    }
    for (const name of names) {
      flakyEvents.push({
        file: testRow.file,
        test: name,
        // The `.results/*.json` this run writes (the same path the
        // `[test-result] <path>` line prints) -- see the starved event above.
        resultsPath: path.resolve(outputPath),
        firstFailure: loadCache.failureTextFor(first, name),
        failureText: loadCache.failureTextFor(first, name),
        concurrency: first.inFlightAtStart ?? 0,
        tier: S.tierForFile(testRow.file),
        bundle: first.bundle || null,
        hostLoad1m: first.hostLoad1m ?? null,
        hostIdleCores: first.hostIdleCores ?? null,
        foreignTestProcs: first.foreignTestProcs ?? null,
        brokerSlots: first.brokerSlots ?? null,
        at: testRow.attempts.at(-1).finishedAt,
        attempt: 1,
        cause: S.attemptCause(first),
        disposition: dispositionOf(testRow.file), splitRerun: S.splitRerunOf(testRow),
        ...(first.exitHang ? {
          exitHang: true,
          diagnosticReports: first.diagnosticReports,
          hostLoad: first.hostLoad,
        } : {}),
        // Which processes the child's group held when the ceiling kill fired. The
        // store line is capped (flaky-ledger-lib fitLine), so it keeps the first 8
        // rows with short commands; the receipt holds the full tree.
        ...(first.processTreeAtKill && first.processTreeAtKill.length ? {
          processTreeAtKill: first.processTreeAtKill.slice(0, 8).map((row) => ({ ...row, command: String(row.command || '').slice(0, 120) })),
        } : {}),
        // Exit-hang and starved are NOT mutually exclusive (this overrides an earlier
        // rule that treated them as exclusive) --
        // an exit-hang attempt (a finished-but-never-exited process) that also
        // received little CPU KEEPS `kind: 'exit-hang'` (its own named signal,
        // never swallowed) but additionally carries the starved evidence fields.
        // It stays FLAKY, exactly as an exit-hang event does today -- only a
        // NON-exit-hang starved attempt (handled above) converts to PASS.
        ...(first.starved
          ? {
            starved: true,
            cpuSecondsAtKill: first.cpuSecondsAtKill,
            budgetMs: first.budgetMs,
            idleCoresAtKill: first.idleCoresAtKill, // the corroborating host evidence
          }
          : {}),
      });
    }
    // A row that reaches here with `first.starved` true is necessarily an
    // exit-hang row (a non-exit-hang starved row `continue`d above via the PASS
    // conversion) -- `starvedFirstAttempt: true` where applicable.
    if (first.starved) testRow.starvedFirstAttempt = true;
  }
  // "starved + FAIL -> FAIL as today (the starved fact still
  // recorded ... as starvedFirstAttempt: true)" -- covers a starved attempt 1
  // whose rerun ALSO failed (this row never entered the FLAKY loop above at all,
  // since its terminal verdict is FAIL, not FLAKY). Applies regardless of
  // exitHang (the two are not mutually exclusive).
  for (const testRow of result.tests) {
    if (testRow.starvedFirstAttempt) continue;
    const first = testRow.attempts[0];
    if (first.starved && testRow.verdict === 'FAIL') {
      testRow.starvedFirstAttempt = true;
    }
  }
  // One harness store row (cause 'infra') per bundle whose OWN plan was unattributable
  // (crash/no-plan/timeout/signal) -- never once per re-queued member. Set by
  // tools/test-process-launcher.js's runSuite as a non-enumerable field.
  const runId = `${project}-${result.startedAt}-${process.pid}`;
  for (const event of result.bundleHarnessEvents || []) {
    harnessEvents.push({
      ts: result.finishedAt,
      project,
      run_id: runId,
      file: null,
      kind: event.kind,
      detail: `bundle=${event.bundle} files=${event.files} completed=${event.completed} requeued=${event.requeued} exit=${event.exitCode} signal=${event.signal} outputBytes=${event.outputBytes}`,
      stderrTail: event.stderrTail || '',
      stdoutTail: event.stdoutTail || '',
    });
  }
  // An INCONCLUSIVE file row (infrastructure failure, run root still
  // present) and a vanished-root abort are evidence too -- cause 'infra', which
  // countsAsFlake() never counts.
  for (const testRow of result.tests.filter((row) => row.verdict === 'INCONCLUSIVE' || row.qualification?.ok === false)) {
    const last = testRow.attempts.at(-1);
    harnessEvents.push({
      ts: last.finishedAt,
      project,
      run_id: runId,
      file: testRow.file,
      kind: 'infra',
      detail: `spawnErrorCode=${last.spawnErrorCode} rootExists=${last.rootExists} exitCode=${last.exitCode} outputTruncated=${last.outputTruncated}`
        + (testRow.qualification?.ok === false ? `; ${testRow.qualification.reasons.join('; ')}` : ''),
    });
  }
  if (result.infraFailure) {
    harnessEvents.push({
      ts: result.infraFailure.at,
      project,
      run_id: runId,
      file: result.infraFailure.file,
      kind: 'infra-abort',
      detail: `spawnErrorCode=${result.infraFailure.code} rootExists=false path=${result.infraFailure.path} neverStarted=${(result.neverStarted || []).length}`,
    });
  }
  if (harnessEvents.length) {
    S.flakyLedgerLib.appendFlakeEvents(harnessEvents.map((event) => ({
      ...event, cause: 'infra', tree: storeContext.tree, worktree: storeContext.worktree, disposition: event.file ? dispositionOf(event.file) : null,
    })), { storePath: flakyFile });
  }
  const recurringNotReached = new Map();
  if (flakyEvents.length) {
    const runId = `${project}-${result.startedAt}-${process.pid}`;
    // The ledger row is evidence and is ALWAYS appended, quarantined or not --
    // only the recurrence-block verdict below is ever replaced.
    S.flakyLedgerLib.appendFlakeEvents(S.flakyLedgerLib.buildLedgerRecords(flakyEvents, { ...storeContext, runId }), { storePath: flakyFile });
    for (const event of flakyEvents) {
      const testRow = result.tests.find((row) => row.file === event.file);
      if (testRow && testRow.quarantinedSynthetic && testRow.quarantinedSynthetic.test === event.test) {
        // Sanctioned exit for a recurring synthetic ((exit-hang)/(file)) event
        // (AGENTS.md, test quarantine): a quarantine entry replaces the recurrence FAIL with
        // a visible QUARANTINED, never a silent PASS -- release mode still
        // forbids quarantine acceptance (task-verdict.js), so it stays FAIL there.
        testRow.verdict = mode === 'release' ? 'FAIL' : 'QUARANTINED';
        testRow.exitCode = mode === 'release' ? 1 : 0;
        if (mode === 'release') testRow.reasons.push('release mode forbids quarantine acceptance');
        testRow.quarantined = [...(testRow.quarantined || []), testRow.quarantinedSynthetic];
        result.quarantined.push(testRow.quarantinedSynthetic);
        const phase = result.phases.find((row) => row.id === event.file);
        if (phase) phase.verdict = testRow.verdict;
        continue;
      }
      const recurrence = S.flakyLedgerLib.checkRecurrence(flakyFile, `${event.file}::${event.test}`, { project });
      if (!recurrence.block) continue;
      // Only a test the persisted plan says this change reaches ("run")
      // may be failed by recurrence; a scheduled-broad-lane test, or a run with
      // no plan, stays FLAKY with the recurrence reported beside it.
      if (dispositionOf(event.file) !== 'run') {
        recurringNotReached.set(`${event.file}::${event.test}`, { count: recurrence.count, windowDays: recurrence.windowDays });
        continue;
      }
      testRow.verdict = 'FAIL';
      testRow.exitCode = 1;
      testRow.reasons.push(recurrence.message);
      const phase = result.phases.find((row) => row.id === event.file);
      if (phase) phase.verdict = 'FAIL';
      result.verdict = 'FAIL';
    }
  }
  // Built AFTER the quarantine/recurrence pass above so a row that ended FAIL
  // or QUARANTINED never prints as "FLAKY (passed on isolated rerun)" -- that
  // line is reserved for a row whose final verdict is still FLAKY.
  result.flaky = flakyEvents
    .filter((event) => {
      const testRow = result.tests.find((row) => row.file === event.file);
      return testRow && testRow.verdict === 'FLAKY';
    })
    .map((row) => ({ file: row.file, test: row.test, recurring: recurringNotReached.get(`${row.file}::${row.test}`) || null }));

  // A `starved` row is
  // evidence, like FLAKY -- same ledger file, its own `kind`. Unlike an ordinary
  // flaky row, `cause: 'starved'` is excluded by flaky-ledger-lib.js's countsAsFlake
  // (alongside 'burst'/'runner-error'), so checkRecurrence() below never counts
  // it and it can never trip the recurrence FAIL-the-run threshold: starvation
  // is attribution (the host was busy), never a judgement about the test.
  result.starved = starvedEvents.map((row) => ({ file: row.file, test: row.test }));
  if (starvedEvents.length) {
    const runId = `${project}-${result.startedAt}-${process.pid}`;
    S.flakyLedgerLib.appendFlakeEvents(S.flakyLedgerLib.buildLedgerRecords(starvedEvents, { ...storeContext, runId }), { storePath: flakyFile });
  }

  // Some rows above may have been converted FLAKY -> PASS (a starved
  // attempt 1 that passed its rerun) -- recompute the overall suite verdict from
  // final per-file verdicts rather than trusting the launcher's pre-conversion
  // value (same precedence the launcher itself uses: FAIL > FLAKY > QUARANTINED
  // > (all-)SKIPPED > PASS).
  if (result.tests.some((row) => row.verdict === 'FAIL')) result.verdict = 'FAIL';
  // A genuine completed FAIL keeps its precedence above. Otherwise the
  // launcher's fixed secondary evidence (an unverified logical-owner finalization) is
  // carried into the recomputation alongside an infra failure or an INCONCLUSIVE row,
  // so a CACHE-ONLY / zero-executed suite cannot be recomputed into a green PASS. No
  // infraFailure/harnessFailure is fabricated, no CACHED row or native attempt is
  // touched, and the existing exit-3 mapping below is reused unchanged.
  else if (result.infraFailure || result.admissionFailure || result.tests.some((row) => row.verdict === 'INCONCLUSIVE')) result.verdict = 'INCONCLUSIVE';
  else if (result.tests.some((row) => row.verdict === 'FLAKY')) result.verdict = 'FLAKY';
  else if (result.quarantined.length) result.verdict = mode === 'release' ? 'FAIL' : 'QUARANTINED';
  else if (result.tests.length && result.tests.every((row) => row.verdict === 'SKIPPED')) result.verdict = mode === 'release' ? 'FAIL' : 'SKIPPED';
  else result.verdict = 'PASS';

  // Red attribution, on FAIL rows only, after the final per-file
  // verdicts above (a starved-rerun PASS conversion must never get attributed
  // -- it is no longer a FAIL row by the time this runs). No-op when the cache
  // machinery did not load for this run (cacheGraph/cacheBlobShaOf null) or
  // when `main` does not resolve (attributeRedFailures's own git guard).
  if (cacheGraph && cacheBlobShaOf) {
    loadCache.attributeRedFailures(result, {
      fileSpecs, graph: cacheGraph, blobShaOf: cacheBlobShaOf, repoRoot, projectRoot, project, tierForFileFn: S.tierForFile, fileTimeoutFn,
    });
  }

  // An expired entry is no longer quarantined (already excluded from the
  // entries above) but is reported loudly, one line each, never silently dropped.
  result.quarantineExpired = S.quarantineLib.expiredLines(quarantineData);
  S.writeTestResultAtomic(result, outputPath);
  if (gateHandle) {
    try {
      S.gateCoverage.completeGateInvocation(gateHandle, { receiptPath: outputPath });
    } catch (error) {
      if (!S.gateCoverage.isGateEvidenceError(error)) throw error;
      if (result.verdict !== 'FAIL' && result.verdict !== 'CANCELLED') throw error;
      process.stderr.write('[test-runner-adapter] gate completion evidence failed after a native failing result\n');
    }
  }
  if (!quiet) {
    loadCache.printResult(project, result);
    for (const line of removalPrompts) process.stdout.write(`${line}\n`);
    process.stdout.write(`[test-result] ${outputPath}\n`);
  }
  if (result.verdict === 'INCONCLUSIVE') {
    // The hook greps this line to print the cause beside its INCONCLUSIVE message.
    const infra = result.infraFailure;
    const inconclusiveRows = result.tests.filter((row) => row.verdict === 'INCONCLUSIVE');
    const detail = infra
      ? `spawnErrorCode=${infra.code} rootExists=false path=${infra.path} file=${infra.file} neverStarted=${(result.neverStarted || []).length}`
      : `files=${inconclusiveRows.map((row) => `${row.file}(${row.attempts.at(-1).spawnErrorCode || 'no-spawn-error'})`).join(',')}`;
    process.stdout.write(`[test-infra] INCONCLUSIVE ${project}: infrastructure failure, no test verdict: ${detail}\n`);
  }
  appendRunSlotWait({ slotBroker, noBroker, brokerContext, baseEnv, repoRoot });
  return {
    exitCode: result.verdict === 'FAIL' || result.verdict === 'CANCELLED' ? 1 : (result.verdict === 'INCONCLUSIVE' ? S.ADMISSION_EXIT_CODE : 0),
    result,
    resultPath: outputPath,
    registry: registry.snapshot(),
  };
  } finally {
    // The outer fallback runs the SAME synchronous finalizer, and ONLY
    // when a delegated owner really exists AND the launcher's own common boundary never
    // ran it -- i.e. a setup throw BEFORE suite entry (scheduler/launcher/initial stdout).
    // A path that reached the boundary never closes a second time, and none of these
    // paths can close over live launcher tasks (the reviewed runSuite allSettled contract
    // already joined every task and rerun). The guarded body's exact primary -- frozen,
    // falsy or otherwise -- is never replaced by anything this fallback does; unresolved
    // owner state keeps the owner's own exit-listener backstop and successful loans are
    // never implicitly released.
    try { finalizeIfUnverified(); } catch { /* the guarded body's own outcome stands */ }
  }
}
exports.readDelegatedSummaryProof = readDelegatedSummaryProof;
exports.delegatedSummaryProofClean = delegatedSummaryProofClean;
exports.readDelegatedCloseProof = readDelegatedCloseProof;
exports.markChangedFromPlan = markChangedFromPlan;
exports.runProjectTestFiles = runProjectTestFiles;
// The runner's own owner builder -- exported so a test drives the REAL site (the owner
// the phase child registers) instead of a hand-built copy of it.
exports.runnerBrokerOwner = runnerBrokerOwner;
// The displaced-run seam itself, exported so a test drives the REAL
// merge site instead of a copy of it (same precedent as runnerBrokerOwner above).
// runProjectTestFiles has no launcher-injection seam, and this is the one place that stamps the
// launcher's partial receipt with the grading mode that produced it -- the stamp EVERY later
// planResume binds to. Exported from the part only, so the adapter's public surface is unchanged.
exports.runSuiteWithResume = runSuiteWithResume;
exports.appendRunSlotWait = appendRunSlotWait;
