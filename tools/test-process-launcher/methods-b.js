// @a4-section test-process-launcher/methods-b mode=class (6 members of class TestProcessLauncher) -- moved verbatim from ../test-process-launcher.js (V lines 2767-4006) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
let ADMISSION_EXIT_CODE, CACHE_DECISION_REASONS, InfraRootMissingError, SUITE_RELEASE_CLEANUP_ABORT_REASON,
  TailRerunQueue, attachCacheEvidenceRoot, attachSuiteFinalizationEvidence, attachSuiteUncertaintyEvidence,
  cacheSemanticFingerprint, computeTaskVerdict, createSuiteRegistryGetter, createTestResult, crypto,
  digestFiles, failureBlocksFromTap, fileTimeoutMsFor, fs, initialCacheDecision, isCleanupCanceledOnlyRow,
  isOwnedSuiteCancellation, isVerifiedReleaseProof, lastAttemptCancelled, markSuiteFinalizationUnverified,
  markSuiteReleaseCleanupUnverified, mergeCompletedRows, observeRejectedBoundaryPromise, orderFilesForRun,
  parseTapSkipObservations, path, pendingCacheRecords, projectOperationFailure, publishPendingCacheRecords,
  qualifyCleanup, recordBundleMembers, relativeFile, resolveTimeout, retainCleanOutput, safeSchedulerSnapshot,
  sampleProcessTree, serveBundleMembers, serveCacheHit, settleAllFanIn, startProcessTreeSampler,
  suiteCleanupOriginAborted, verifiedAttemptCleanup, withCause, writeTestResultAtomic;
srv.$mirrors({
  ADMISSION_EXIT_CODE: (v) => { ADMISSION_EXIT_CODE = v; },
  CACHE_DECISION_REASONS: (v) => { CACHE_DECISION_REASONS = v; },
  InfraRootMissingError: (v) => { InfraRootMissingError = v; },
  SUITE_RELEASE_CLEANUP_ABORT_REASON: (v) => { SUITE_RELEASE_CLEANUP_ABORT_REASON = v; },
  TailRerunQueue: (v) => { TailRerunQueue = v; },
  attachCacheEvidenceRoot: (v) => { attachCacheEvidenceRoot = v; },
  attachSuiteFinalizationEvidence: (v) => { attachSuiteFinalizationEvidence = v; },
  attachSuiteUncertaintyEvidence: (v) => { attachSuiteUncertaintyEvidence = v; },
  cacheSemanticFingerprint: (v) => { cacheSemanticFingerprint = v; },
  computeTaskVerdict: (v) => { computeTaskVerdict = v; },
  createSuiteRegistryGetter: (v) => { createSuiteRegistryGetter = v; },
  createTestResult: (v) => { createTestResult = v; }, crypto: (v) => { crypto = v; },
  digestFiles: (v) => { digestFiles = v; }, failureBlocksFromTap: (v) => { failureBlocksFromTap = v; },
  fileTimeoutMsFor: (v) => { fileTimeoutMsFor = v; }, fs: (v) => { fs = v; },
  initialCacheDecision: (v) => { initialCacheDecision = v; },
  isCleanupCanceledOnlyRow: (v) => { isCleanupCanceledOnlyRow = v; },
  isOwnedSuiteCancellation: (v) => { isOwnedSuiteCancellation = v; },
  isVerifiedReleaseProof: (v) => { isVerifiedReleaseProof = v; },
  lastAttemptCancelled: (v) => { lastAttemptCancelled = v; },
  markSuiteFinalizationUnverified: (v) => { markSuiteFinalizationUnverified = v; },
  markSuiteReleaseCleanupUnverified: (v) => { markSuiteReleaseCleanupUnverified = v; },
  mergeCompletedRows: (v) => { mergeCompletedRows = v; },
  observeRejectedBoundaryPromise: (v) => { observeRejectedBoundaryPromise = v; },
  orderFilesForRun: (v) => { orderFilesForRun = v; },
  parseTapSkipObservations: (v) => { parseTapSkipObservations = v; }, path: (v) => { path = v; },
  pendingCacheRecords: (v) => { pendingCacheRecords = v; },
  projectOperationFailure: (v) => { projectOperationFailure = v; },
  publishPendingCacheRecords: (v) => { publishPendingCacheRecords = v; },
  qualifyCleanup: (v) => { qualifyCleanup = v; }, recordBundleMembers: (v) => { recordBundleMembers = v; },
  relativeFile: (v) => { relativeFile = v; }, resolveTimeout: (v) => { resolveTimeout = v; },
  retainCleanOutput: (v) => { retainCleanOutput = v; },
  safeSchedulerSnapshot: (v) => { safeSchedulerSnapshot = v; },
  sampleProcessTree: (v) => { sampleProcessTree = v; }, serveBundleMembers: (v) => { serveBundleMembers = v; },
  serveCacheHit: (v) => { serveCacheHit = v; }, settleAllFanIn: (v) => { settleAllFanIn = v; },
  startProcessTreeSampler: (v) => { startProcessTreeSampler = v; },
  suiteCleanupOriginAborted: (v) => { suiteCleanupOriginAborted = v; },
  verifiedAttemptCleanup: (v) => { verifiedAttemptCleanup = v; }, withCause: (v) => { withCause = v; },
  writeTestResultAtomic: (v) => { writeTestResultAtomic = v; },
});
srv.$members(() => class a4$Members {
// @a4-prelude-end

  // "The isolated rerun waits (bounded by starvedRerunWaitMs)
  // until the host idle sample is >= 2 cores, then runs at floor. If the wait
  // bound expires the rerun runs anyway." One line logged on entry, one line
  // logged on proceeding (granted or expired) -- never silent.
  async _waitForStarvedRerun(receipt, relFile) {
    const cpuSeconds = Number(receipt.cpuSecondsAtKill) >= 0 ? receipt.cpuSecondsAtKill : 0;
    const budgetSeconds = Number(receipt.budgetMs) > 0 ? receipt.budgetMs / 1000 : 0;
    process.stdout.write(
      `[launcher] starved: ${relFile} got ${cpuSeconds.toFixed(1)}s of ${budgetSeconds.toFixed(1)}s; `
      + `waiting for idle >= ${this.starvedRerunIdleCores} cores (<= ${Math.round(this.starvedRerunWaitMs / 1000)}s)\n`,
    );
    // The wait bound is measured on the injected clock (`now`), so a test with
    // a fake clock + sleepImpl sees the exact poll count regardless of host load.
    const nowMs = () => new Date(this.now()).getTime();
    const start = nowMs();
    let idle = await this.sampleIdleCoresImpl({ sampleMs: 500 });
    while (idle < this.starvedRerunIdleCores) {
      const elapsed = nowMs() - start;
      const remaining = this.starvedRerunWaitMs - elapsed;
      if (remaining <= 0) break;
      await this._sleep(Math.min(this.starvedRerunPollMs, remaining));
      idle = await this.sampleIdleCoresImpl({ sampleMs: 500 });
    }
    const waitedMs = nowMs() - start;
    const granted = idle >= this.starvedRerunIdleCores;
    process.stdout.write(
      `[launcher] starved: ${relFile} proceeding (`
      + `${granted ? `idle ${idle.toFixed(1)} >= ${this.starvedRerunIdleCores} cores` : 'wait bound expired'}`
      + `) after ${waitedMs}ms\n`,
    );
  }

  async _runFile(options) {
    // The suite's tail queue (runSuite/_runBundleFile pass it); a
    // direct call owns a one-unit queue, so its rerun still runs after attempt 1.
    const tail = options.tail || new TailRerunQueue(1);
    let firstDoneSignalled = false;
    const firstDone = () => {
      if (firstDoneSignalled) return;
      firstDoneSignalled = true;
      tail.firstDone();
    };
    try {
      return await this._runFileAttempts(options, tail, firstDone);
    } finally {
      firstDone();
    }
  }

  async _runFileAttempts(options, tail, firstDone) {
    const attempts = [];
    const maxAttempts = options.mode === 'release' ? 1 : Math.max(1, Math.min(3, Number(options.fileSpec.attempts) || 1));
    // Resolved ONCE per file (not per attempt) -- fileTimeoutMs/processTimeoutMs
    // may be a `(relFile) => ms` function; every attempt of this file shares the same
    // resolved, plain-number ceiling.
    const relFile = relativeFile(options.rootDir, path.resolve(options.rootDir, options.fileSpec.file));
    const resolvedFileTimeoutMs = resolveTimeout(options.fileTimeoutMs, relFile);
    const resolvedProcessTimeoutMs = options.processTimeoutMs !== undefined
      ? resolveTimeout(options.processTimeoutMs, relFile)
      : resolvedFileTimeoutMs + 250;

    // A cache pre-check -- `fileSpec.cache` is populated by the
    // caller (tools/test-runner-adapter.js's deriveFileSpec) with the file's input
    // digest and whether it is eligible at all (tier/resource-class/quarantine/
    // ledger-recent/undeclared-dynamic already folded in there). A PASS hit skips
    // the spawn entirely and reports a synthetic CACHED row; a FAIL row or a
    // miss falls through to the normal spawn path below -- a cache hit is never
    // printed as PASS, and a FAIL row is never used to skip a spawn.
    const cacheInfo = options.fileSpec.cache;
    let cacheDecision = initialCacheDecision(cacheInfo, { disabled: this.noCache, available: Boolean(this.resultCache) });
    let cacheDigest = null;
    if (!this.noCache && this.resultCache && cacheInfo && cacheInfo.eligible) {
      const candidate = cacheInfo.digest;
      if (typeof candidate === 'string' && /^[a-f0-9]{64}$/.test(candidate)) cacheDigest = candidate;
    }
    if (cacheDigest) {
      const served = serveCacheHit(this, options, {
        relFile,
        digest: cacheDigest,
        fileTimeoutMs: resolvedFileTimeoutMs,
        processTimeoutMs: resolvedProcessTimeoutMs,
        onDecision: (reason) => { cacheDecision = CACHE_DECISION_REASONS.includes(reason) ? reason : 'unknown'; },
      });
      if (served) {
        this._completeRow(options, served);
        return served;
      }
      if (cacheDecision === 'hit') cacheDecision = 'invalid-evidence';
    }

    // Runs and records one attempt. A vanished run root stops the whole suite
    // (runSuite turns this into an INCONCLUSIVE receipt).
    const execute = async (attempt, extra) => {
      const receipt = await this._runAttempt({
        ...options,
        fileTimeoutMs: resolvedFileTimeoutMs,
        processTimeoutMs: resolvedProcessTimeoutMs,
        attempt,
      });
      if (extra) Object.assign(receipt, extra);
      attempts.push(receipt);
      if (receipt.cause === 'infra' && !receipt.cancelled && receipt.rootExists === false) {
        throw new InfraRootMissingError({
          code: receipt.spawnErrorCode || 'ROOT_MISSING', path: options.rootDir, file: relFile, at: receipt.finishedAt,
        });
      }
      return receipt;
    };
    // Runs one attempt; returns true when another attempt should follow.
    const runOne = async (attempt) => {
      const receipt = await execute(attempt);
      if (!verifiedAttemptCleanup(receipt)) return false;
      if (receipt.verdict === 'PASS' || receipt.verdict === 'QUARANTINED' || receipt.verdict === 'SKIPPED') return false;
      // Infrastructure failure is never a test verdict, so it is never rerun;
      // it ends only this file's attempts.
      if (receipt.cause === 'infra' && !receipt.cancelled) return false;
      return attempt < maxAttempts;
    };
    // A test file the commit itself edits (the adapter sets fileSpec.changedTest
    // from the plan) runs its first attempt once, like any other file: the
    // changed-test marker is failure ATTRIBUTION, not an instruction to execute
    // the file repeatedly (a repeated campaign is tools/deflake.sh's job, and a
    // green first-run result is what the result cache is for). A known, counted
    // first-attempt failure is a hard FAIL with no rerun, and the reason says
    // exactly that rather than inventing an n/3 flakiness fraction -- EXCEPT a
    // VERIFIED split's mechanical output (fileSpec.splitRerun), which reruns once.
    const changedValidation = options.fileSpec.changedTest === true && !options.fileSpec.splitRerun && options.mode !== 'release';
    let changedFailure = null;
    let needTail;
    if (changedValidation) {
      const receipt = await execute(1, { changedTestValidation: true });
      if (verifiedAttemptCleanup(receipt) && receipt.cause && !receipt.cancelled
        && receipt.cause !== 'infra' && receipt.cause !== 'starved') {
        changedFailure = 0;
      }
      // A starved first attempt counts as neither a pass nor a failure -- one
      // bounded diagnostic tail rerun decides instead (unchanged). The
      // rerun requires the SAME verified cleanup proof every other attempt needs;
      // two attempts over unproven cleanup would overwrite unknown ownership with
      // a number that looks like evidence.
      needTail = verifiedAttemptCleanup(receipt) && receipt.cause === 'starved' && maxAttempts > 1;
    } else {
      needTail = await runOne(1);
    }
    if (needTail || changedValidation) {
      // The first attempt is over, so this unit stops counting as
      // first-attempt work and its rerun waits in the suite's tail queue.
      firstDone();
    }
    // The cleanup-origin abort is checked BEFORE a retry is
    // enqueued. A retry this suite's own cleanup cancellation already reached is
    // never enqueued at all, so the earlier COMPLETED attempts stay this file's
    // terminal evidence (never replayed, never re-attributed as FLAKY).
    if (needTail && !suiteCleanupOriginAborted(options)) {
      try {
        await tail.enqueue(async () => {
        if (changedValidation) {
          // A changed file's starved first attempt gets EXACTLY ONE diagnostic
          // tail attempt: it decides the row and is never itself forgiven by
          // further reruns (a changed test has no rerun forgiveness). This is the
          // original single-attempt contract, not the unchanged-file loop below.
          if (attempts.at(-1).starved) await this._waitForStarvedRerun(attempts.at(-1), relFile);
          await execute(attempts.length + 1);
          return;
        }
        for (let attempt = 2; attempt <= maxAttempts; attempt += 1) {
          // A starved kill is attributed, not judged -- the isolated
          // rerun waits (bounded) for the host to free up before running, instead
          // of racing straight back onto a host that just starved it.
          if (attempts.at(-1).starved) await this._waitForStarvedRerun(attempts.at(-1), relFile);
          if (!await runOne(attempt)) break;
        }
        });
      } catch (error) {
        // A retry queued BEFORE this suite's cleanup abort reached it is canceled at
        // its own admission. That derived cancellation owns no verdict: the earlier
        // completed attempts remain the file's terminal row.
        if (!isOwnedSuiteCancellation(error, options.cleanupAbortContext)) throw error;
      }
    }
    const quarantined = attempts.flatMap((row) => row.quarantined);
    const skips = attempts.flatMap((row) => row.skips);
    const verdict = changedFailure === null
      ? computeTaskVerdict({
        mode: options.mode,
        attempts,
        quarantined,
        skips,
        expectedSkips: options.fileSpec.expectedSkips || [],
      })
      : {
        verdict: 'FAIL',
        exitCode: 1,
        reasons: ['changed test failed on its first attempt'],
      };
    const result = {
      file: relativeFile(options.rootDir, path.resolve(options.rootDir, options.fileSpec.file)),
      verdict: verdict.verdict,
      cacheDecision,
      exitCode: verdict.exitCode,
      reasons: options.fileSpec.splitRerun && verdict.verdict === 'FLAKY' ? [...verdict.reasons, `split-rerun allowance: ${options.fileSpec.splitRerun.entry} (plan ${String(options.fileSpec.splitRerun.planSha256).slice(0, 12)})`] : verdict.reasons,
      attempts,
      skips,
      quarantined,
    };
    // A file whose terminal attempt failed for an infrastructure reason is
    // INCONCLUSIVE (exit 3, like an admission abort), never FAIL.
    const lastAttempt = attempts.at(-1);
    if (lastAttempt.cause === 'infra' && !lastAttempt.cancelled && result.verdict === 'FAIL') {
      result.verdict = 'INCONCLUSIVE';
      result.exitCode = ADMISSION_EXIT_CODE;
      result.reasons = [`infrastructure failure (${lastAttempt.spawnErrorCode || 'no spawn error'}; root ${lastAttempt.rootExists ? 'present' : 'missing'}) -- not a test verdict`];
    }
    qualifyCleanup(result, { mode: options.mode, expectedSkips: options.fileSpec.expectedSkips || [] });
    // Stage a first-attempt PASS or a terminal FAIL. Never a
    // rerun-pass (that is FLAKY, attempts.length > 1) and never chained from a
    // CACHED row (this path only runs when the pre-check above did not return
    // early). runSuite publishes only after its source receipt is saved; a
    // direct private _runFile call has no saved source and cannot publish.
    if (cacheDigest && !result.qualification) {
      const recordable = (result.verdict === 'PASS' && attempts.length === 1)
        ? 'PASS'
        : (result.verdict === 'FAIL' ? 'FAIL' : null);
      if (recordable) {
        // The captured input digest is persisted on the source row
        // it will be found by, and it is part of the private fingerprint -- set
        // BEFORE the fingerprint is computed so the published row cannot describe
        // a different input than the metadata that points at it.
        try {
          result.digest = cacheDigest;
        } catch { /* contained: an unwritable row refuses publication, never the native verdict */ }
        pendingCacheRecords.set(result, {
          suiteId: options.suiteId,
          resultPath: options.resultPath,
          cache: this.resultCache,
          digest: cacheDigest,
          fingerprint: cacheSemanticFingerprint(result),
          record: {
            verdict: recordable,
            file: result.file,
            tree: options.tree,
            receiptPath: options.resultPath,
            recordedAt: this._at(),
          },
        });
      }
    }
    this._completeRow(options, result);
    return result;
  }

  // Runs ONE bundle attempt (a
  // `node --test` child on tools/test-bundle-entry.js covering every member file),
  // then expands it into one plain per-file result row per member -- indistin-
  // guishable, from here up (tools/test-runner-adapter.js's flake-store
  // attribution, timings, phases), from a file that was never bundled at all.
  //
  // Valid bundle plan (every member attributable): a FAILING member's "attempt 1"
  // is synthesized from its own TAP subtree (bundle: id tagged); a real single-file
  // rerun is then run as "attempt 2" through the SAME `_runAttempt` path a
  // standalone file uses -- FLAKY/FAIL semantics and ledger tagging are identical
  // to the non-bundled path. A PASSING member needs no rerun.
  //
  // Invalid bundle plan (no TAP plan, member-count mismatch, timeout, signal, or a
  // spawn/output error -- i.e. the bundle process itself, not a member's test,
  // failed): a member whose own depth-0 record already printed keeps that record
  // (its suite finished before whatever ended the process); every other member
  // runs as a plain single through _runFile -- its first attempt IS that single,
  // so a run that never happened can never produce a FLAKY row. A STARVED kill
  // is the one exception: the unfinished members keep the
  // synthetic starved "attempt 1" + rerun so the starved evidence is recorded
  // per member. The caller (runSuite) records exactly one harness event (flake store, cause 'infra')
  // for the bundle as a whole -- never once per member.
  async _runBundleFile(options) {
    const tail = options.tail || new TailRerunQueue(1);
    let firstDoneSignalled = false;
    const firstDone = () => {
      if (firstDoneSignalled) return;
      firstDoneSignalled = true;
      tail.firstDone();
    };
    try {
      return await this._runBundleAttempts(options, tail, firstDone);
    } finally {
      firstDone();
    }
  }

  async _runBundleAttempts(options, tail, firstDone) {
    const { rootDir } = options;
    // A member whose OWN input digest has a verified
    // PASS in the content-addressed cache is served as a synthetic CACHED row
    // (tools/lib-bundle-member-cache.js `serveBundleMembers` -- exactly the
    // single-file pre-check above, never a second digest algorithm). The bundle
    // child is then formed from the REMAINING members only, and a bundle with
    // nothing left spawns no process at all.
    const { memberCache, servedRows, pendingMembers } = serveBundleMembers(this, options, resolveTimeout);
    if (!pendingMembers.length) {
      // Every member was served: no bundle child is spawned for any of them.
      firstDone();
      return servedRows;
    }
    const bundleSpec = pendingMembers.length === options.bundleSpec.files.length
      ? options.bundleSpec
      : { ...options.bundleSpec, files: pendingMembers };
    const resolvedFileTimeoutMs = resolveTimeout(options.fileTimeoutMs, `__bundle__/${bundleSpec.id}`);
    const resolvedProcessTimeoutMs = options.processTimeoutMs !== undefined
      ? resolveTimeout(options.processTimeoutMs, `__bundle__/${bundleSpec.id}`)
      : resolvedFileTimeoutMs + 250;
    const bundleAttempt = await this._runAttempt({
      ...options,
      fileSpec: { bundle: bundleSpec, resources: ['pure'], resource: options.bundleResource || { cpuSlots: 1, memoryBytes: Math.min(512 * 1024 * 1024, 128 * 1024 * 1024 + bundleSpec.files.length * 8 * 1024 * 1024) } },
      fileTimeoutMs: resolvedFileTimeoutMs,
      processTimeoutMs: resolvedProcessTimeoutMs,
      attempt: 1,
    });

    // A bundle killed at its OWN
    // ceiling is attributed too -- ONE idle wait for the whole bundle (never one
    // per member) before ANY member's isolated rerun fires, regardless of which
    // branch below (valid or invalid plan) ends up rerunning members.
    // The wait happens inside the first queued member rerun, not before the tail.
    let starvedWait = null;
    const waitForStarvedBundle = () => {
      if (!bundleAttempt.starved) return null;
      starvedWait = starvedWait || this._waitForStarvedRerun(bundleAttempt, `bundle:${bundleSpec.id}`);
      return starvedWait;
    };

    const harnessEvents = [];
    const buildSyntheticAttempt = (member) => {
      const memberComplete = !!member && bundleAttempt.bundleMemberCompletionAuthority?.includes(member.name) === true;
      const memberCompletionUnverified = !!member && !memberComplete && verifiedAttemptCleanup(bundleAttempt);
      return withCause({
      attempt: 1,
      verdict: bundleAttempt.bundleCleanupFailure || memberCompletionUnverified
        ? 'FAIL' : (member ? (member.ok ? 'PASS' : 'FAIL') : 'FAIL'),
      startedAt: bundleAttempt.startedAt,
      finishedAt: bundleAttempt.finishedAt,
      durationMs: Math.max(0, Math.round((member && typeof member.durationMs === 'number') ? member.durationMs : 0)),
      fileTimeoutMs: resolvedFileTimeoutMs,
      processTimeoutMs: resolvedProcessTimeoutMs,
      exitCode: !bundleAttempt.bundleCleanupFailure && member && member.ok && !memberCompletionUnverified ? 0 : 1,
      // A member with its OWN record finished before the bundle process ended:
      // the bundle-level kill/cancel flags are not that member's.
      signal: member ? null : bundleAttempt.signal,
      timedOut: member ? false : bundleAttempt.timedOut,
      cancelled: member ? false : bundleAttempt.cancelled,
      outputBytes: bundleAttempt.outputBytes,
      outputPath: bundleAttempt.outputPath,
      outputDigest: bundleAttempt.outputDigest,
      outputTruncated: memberComplete ? false : bundleAttempt.outputTruncated,
      bundleOutputTruncated: bundleAttempt.outputTruncated,
      bundleMemberOutputComplete: memberComplete,
      stdout: member ? member.blockText : '',
      stderr: '',
      records: member ? [{ name: member.name, ok: member.ok, skip: null, skipReason: '' }] : [],
      skips: member ? parseTapSkipObservations(member.blockText) : [],
      failed: member && !member.ok
        ? (member.failed.length ? member.failed.map((row) => ({ file: row.file, test: row.test })) : [{ test: '(bundle member)' }])
        : [],
      quarantined: [],
      cleanup: bundleAttempt.cleanup,
      bundle: bundleSpec.id,
      bundleCleanupFailure: bundleAttempt.bundleCleanupFailure,
      resources: bundleAttempt.resources,
      inFlightAtStart: bundleAttempt.inFlightAtStart,
      hostLoad1m: bundleAttempt.hostLoad1m,
      hostIdleCores: bundleAttempt.hostIdleCores,
      foreignTestProcs: bundleAttempt.foreignTestProcs,
      brokerSlots: bundleAttempt.brokerSlots,
      // The bundle-level starved classification
      // (and its CPU-vs-budget evidence) applies to EVERY member's synthetic
      // attempt-1 row -- the bundle process is one killed process group; a
      // member's own single rerun (attempt 2, run through the ordinary
      // _runAttempt path) gets its OWN independent starved classification, as
      // today, since it is a genuinely separate child.
      starved: bundleAttempt.starved,
      cpuSecondsAtKill: bundleAttempt.cpuSecondsAtKill,
      // The grace-window CPU reference and the
      // corroborating idle sample travel with the rest of the bundle's kill
      // evidence onto every member's synthetic attempt-1 row.
      cpuSecondsAtGraceArm: bundleAttempt.cpuSecondsAtGraceArm,
      idleCoresAtKill: bundleAttempt.idleCoresAtKill,
      budgetMs: bundleAttempt.budgetMs,
      spawnErrorCode: member ? null : bundleAttempt.spawnErrorCode,
      rootExists: bundleAttempt.rootExists,
      terminalSummaryComplete: memberComplete ? true : (member ? false : bundleAttempt.terminalSummaryComplete),
      failureOutput: member ? failureBlocksFromTap(member.blockText) : bundleAttempt.failureOutput,
      });
    };

    // Shared ownership uncertainty prohibits every salvage path, including an
    // invalid plan. Keep observed member blocks; name the unfinished members
    // without manufacturing a test failure or starting another body.
    if (!verifiedAttemptCleanup(bundleAttempt)) {
      const observed = new Map((bundleAttempt.bundleMembers || [])
        .filter(member => bundleSpec.files.includes(member.name)).map(member => [member.name, member]));
      const unfinishedMembers = bundleSpec.files.filter(rel => !observed.has(rel));
      firstDone();
      return [...servedRows, ...bundleSpec.files.map(rel => {
        const member = observed.get(rel);
        const attempt = buildSyntheticAttempt(member);
        const native = computeTaskVerdict({ mode: options.mode, attempts: [attempt], quarantined: [], skips: attempt.skips, expectedSkips: (bundleSpec.expectedSkips && bundleSpec.expectedSkips[rel]) || [] });
        const row = qualifyCleanup({ file: rel, ...native, attempts: [attempt], skips: attempt.skips, quarantined: [] }, { mode: options.mode, expectedSkips: (bundleSpec.expectedSkips && bundleSpec.expectedSkips[rel]) || [] });
        row.qualification.unfinishedMembers = unfinishedMembers;
        row.qualification.bundleAttempt = bundleAttempt;
        this._completeRow(options, row);
        return row;
      })];
    }

    // A failed member's rerun joins the suite's tail queue.
    const runSingleRerun = (rel) => tail.enqueue(async () => {
      // The cleanup-origin abort is checked AGAIN here, at the actual
      // admission stage -- a member retry that was already queued when this suite's
      // own cleanup cancellation landed is suppressed BEFORE it asks for a slot, so
      // its completed first attempt stays the member's terminal evidence.
      if (suiteCleanupOriginAborted(options)) return null;
      await waitForStarvedBundle();
      return this._runAttempt({
        ...options,
        fileSpec: { file: rel, resources: ['pure'] },
        fileTimeoutMs: fileTimeoutMsFor(rel),
        processTimeoutMs: fileTimeoutMsFor(rel) + 250,
        attempt: 2,
      });
    });

    const buildResultRow = async (rel, member) => {
      const attempt1 = buildSyntheticAttempt(member);
      let attempts = [attempt1];
      // A member retry already reached by this suite's own cleanup
      // abort is never enqueued; one that was queued before the abort settled is
      // canceled at its own admission. Either way the member's COMPLETED first
      // attempt stays its terminal evidence -- never replayed, never FLAKY-forgiven.
      if (attempt1.verdict === 'FAIL' && !suiteCleanupOriginAborted(options)) {
        try {
          const attempt2 = await runSingleRerun(rel);
          if (attempt2) {
            attempt2.bundle = bundleSpec.id;
            attempts = [attempt1, attempt2];
          }
        } catch (error) {
          if (!isOwnedSuiteCancellation(error, options.cleanupAbortContext)) throw error;
        }
      }
      const quarantined = attempts.flatMap((row) => row.quarantined);
      const skips = attempts.flatMap((row) => row.skips);
      const verdict = computeTaskVerdict({
        mode: options.mode,
        attempts,
        quarantined,
        skips,
        expectedSkips: (bundleSpec.expectedSkips && bundleSpec.expectedSkips[rel]) || [],
      });
      const terminalVerdict = bundleAttempt.bundleCleanupFailure ? { verdict: 'FAIL', exitCode: 1, reasons: [...verdict.reasons, 'bundle forced-exit cleanup failure'] } : verdict;
      const row = {
        file: rel,
        verdict: terminalVerdict.verdict,
        exitCode: terminalVerdict.exitCode,
        reasons: terminalVerdict.reasons,
        attempts,
        skips,
        quarantined,
      };
      qualifyCleanup(row, { mode: options.mode, expectedSkips: (bundleSpec.expectedSkips && bundleSpec.expectedSkips[rel]) || [] });
      this._completeRow(options, row);
      return row;
    };

    if (bundleAttempt.bundlePlanValid) {
      const byName = new Map(bundleAttempt.bundleMembers.map((member) => [member.name, member]));
      // A CLEAN bundle attempt -- exited 0, no TEST_BUNDLE_CLEANUP_FAILED
      // (bundleCleanupFailure), every member's depth-0 TAP row ok with a complete plan
      // (bundleMemberCompletionAuthority), and therefore no member rerun/FLAKY -- records
      // each member's PASS under THAT MEMBER'S OWN caller-supplied input digest. ANY
      // other outcome records nothing for ANY member; those keep today's single-file
      // rerun path. Cache evidence never changes a verdict, so every failure here is
      // contained to the recording itself.
      if (memberCache) {
        try {
          recordBundleMembers(this, {
            options,
            bundleSpec,
            bundleAttempt,
            memberCache,
            byName,
            fileTimeoutMsForMember: (rel) => resolveTimeout(options.fileTimeoutMs, rel),
            verifiedAttemptCleanup,
            parseTapSkipObservations,
          });
        } catch {
          /* expected: an unwritable cache/evidence artifact never changes the bundle's verdict */
        }
      }
      firstDone();
      // Transitive settle-all. Every member (and every queued member
      // rerun) is joined before this wrapper may reject, and the chronological FIRST
      // genuine rejection is published to the suite IMMEDIATELY, so its cleanup
      // cancellation still reaches queued/running siblings before the join.
      const bundleRows = await settleAllFanIn(
        bundleSpec.files.map((rel) => buildResultRow(rel, byName.get(rel) || null)),
        options.onAttemptFailure,
        (error) => isOwnedSuiteCancellation(error, options.cleanupAbortContext),
      );
      // Members served from cache own no bundle attempt and are reported first.
      return [...servedRows, ...bundleRows];
    }

    // Invalid plan: the bundle PROCESS is unattributable, but the members that
    // already printed their depth-0 record are not. Observed on a loaded host: one
    // member blocked to the bundle's 300 s ceiling and every member was re-queued as
    // "(file) FLAKY" -- hundreds of ledger rows per gate
    // for files that had passed. The reporter prints a member's start line only
    // on completion (verified: node 25.2.1 TAP, --test-concurrency=1), so the
    // in-flight member cannot be told from the never-started ones: every
    // unfinished member runs as a fresh single (see the docblock above).
    // Only names that ARE members: a crash at require time makes node print one
    // `not ok` for the entry stub itself, which is nobody's record.
    const memberSet = new Set(bundleSpec.files);
    const completed = new Map((bundleAttempt.bundleMembers || [])
      .filter((member) => memberSet.has(member.name))
      .map((member) => [member.name, member]));
    harnessEvents.push({
      kind: bundleAttempt.timedOut ? 'bundle-timeout' : 'bundle-no-plan',
      bundle: bundleSpec.id,
      files: bundleSpec.files.length,
      completed: completed.size,
      requeued: bundleSpec.files.length - completed.size,
      // Diagnostics: WHY the bundle process ended without a plan. exitCode/signal
      // tell crash from kill; the stderr tail names the member/exception.
      exitCode: bundleAttempt.exitCode ?? null,
      signal: bundleAttempt.signal ?? null,
      outputBytes: bundleAttempt.outputBytes ?? null,
      stderrTail: String(bundleAttempt.stderr || '').slice(-600),
      stdoutTail: String(bundleAttempt.stdout || '').slice(-300),
    });
    const runFreshSingle = (rel) => this._runFile({
      ...options,
      tail,
      // attempts: 2 mirrors the bundle path's own policy (one synthetic + one rerun).
      fileSpec: { file: rel, resources: ['pure'], attempts: 2 },
    });
    // Fresh singles are first-attempt units of this suite: register them before
    // this bundle stops counting as one, so the tail cannot start under them.
    if (!bundleAttempt.starved) tail.expect(bundleSpec.files.filter((rel) => !completed.has(rel)).length);
    firstDone();
    // The SECOND nested fan-in is transitive settle-all too -- every
    // concurrent fresh single / fallback member is joined before this wrapper may
    // reject, and the first genuine rejection is published to the suite immediately.
    const rows = await settleAllFanIn(bundleSpec.files.map((rel) => {
      if (completed.has(rel)) return buildResultRow(rel, completed.get(rel));
      if (bundleAttempt.starved) return buildResultRow(rel, null);
      return runFreshSingle(rel);
    }), options.onAttemptFailure, (error) => isOwnedSuiteCancellation(error, options.cleanupAbortContext));
    this._bundleHarnessEvents = (this._bundleHarnessEvents || []).concat(harnessEvents);
    // Members served from cache own no part of this (invalid) bundle attempt; they
    // keep the verified PASS they were served under, never a re-queued single.
    return [...servedRows, ...rows];
  }

  async runSuite({
    project,
    rootDir,
    runRoot,
    lane,
    mode = 'development',
    files = [],
    baseEnv = process.env,
    // Default is tier-derived per file (no envKey here -- callers that want an
    // env-var override pass their own function, e.g. tools/test-runner-adapter.js).
    fileTimeoutMs = (relFile) => fileTimeoutMsFor(relFile),
    processTimeoutMs,
    quarantineIndex = null,
    signal,
    tree,
    artifactDigest,
    // The persisted plan's absolute path, threaded through unchanged
    // from tools/test-gate.sh's `--plan` -> the project runner -> here -> every
    // receipt this suite writes. undefined (no --plan, e.g. a bare meta-test run)
    // normalizes to null in createTestResult, never `undefined`.
    planPath,
    resultPath: requestedResultPath,
    // Optional Map/object of last recorded durationMs per relFile
    // (or timing-ledger entries shaped `{durationMs, ...}`); absent -> alphabetical.
    durationsByFile,
    // Explicit override for the "no recorded duration" sort value; default
    // (undefined) is the tier median of THIS call's own recorded durations.
    unknownMs, runFirstFiles,
    // Optional SYNCHRONOUS
    // logical-owner callback, invoked exactly once -- after every scheduled
    // task/rerun has settled and after the scheduler's one failed-admission
    // reconciliation, but BEFORE any of the three receipt/cache writes. Only the
    // literal `true` proves the boundary; an ABSENT callback keeps the previous
    // behavior (native outcomes, API, cache eligibility, row qualification)
    // unchanged.
    finalizeSuite,
  } = {}) {
    if (!files.length) throw new Error('test process launcher refuses an empty file set');
    // The sampler's `ps` read rides this launcher's OWN execFile seam, so a
    // caller that injected execFileImpl gets the usage
    // sample from the same double as every other host probe. The closure is
    // receiver-preserving (`this.execFileImpl`, not a detached reference) and forwards
    // its arguments unchanged, so the production default -- the same
    // `child_process.execFile` object -- still issues the identical query, options and
    // callback. Cadence, timeout and the measured shape are unchanged, and a missing
    // measurement stays null/missingSamples, never an invented zero.
    const usageSampler = startProcessTreeSampler(process.pid, {
      sample: (rootPid) => sampleProcessTree(rootPid, {
        execFile: (...args) => this.execFileImpl(...args),
      }),
    });
    // Boundary bookkeeping. `primaryThrown` is tracked EXPLICITLY (a catch of the
    // real throw, never `error` truthiness), so a secondary fallback failure can
    // never replace a primary setup/body throw -- including the literal `0` and
    // literal `undefined`.
    let primaryThrown = false;
    // The ONE boundary-reached latch (the `schedulerReconciled`
    // fact, renamed). Marked BEFORE the first boundary call, so the pre-boundary
    // fallback can never run a second reconciliation pass or the finalizer.
    let boundaryReached = false;
    let suiteFinalizationUnverified = false;
    // The suite's SECOND, independent uncertainty -- its own
    // successful-loan release. STICKY for the whole run, set BEFORE the existing
    // suite abort controller is aborted, and never cleared by a later healthy proof.
    let cleanupObservedUnverified = false;
    // The additive release-recovery capability is decided
    // ONCE, before any fallible step, with THREE states -- never a boolean collapse:
    //   'present' -- a callable method, captured BY REFERENCE and later invoked with
    //                the scheduler's own `this` (so a getter is read once)
    //   'absent'  -- genuinely missing; the legacy stub contract applies ONLY while
    //                no release authority is audible
    //   'unknown' -- an unreadable/malformed capability (a throwing getter, or a
    //                present but non-callable value); its raw fault is never
    //                serialized or promoted, and it can never prove the boundary
    let releaseCapabilityState = 'unknown';
    let releaseRecoveryMethod = null;
    try {
      const candidate = this.scheduler?.retryFailedReleases;
      if (typeof candidate === 'function') {
        releaseRecoveryMethod = candidate;
        releaseCapabilityState = 'present';
      } else if (candidate === undefined) {
        releaseCapabilityState = 'absent';
      } else {
        releaseCapabilityState = 'unknown';
      }
    } catch {
      releaseCapabilityState = 'unknown';
    }
    const releaseReconciliationAvailable = releaseCapabilityState === 'present';
    try {
    this.fsImpl.mkdirSync(runRoot, { recursive: true });
    const startedAt = this._at();
    const suiteId = `${project}-${lane}-${crypto.randomBytes(6).toString('hex')}`;
    const getRegistry = createSuiteRegistryGetter(this, runRoot);
    const resultPath = requestedResultPath || path.join(runRoot, 'results', `${project}-${lane}-result.json`);
    const outputRoot = requestedResultPath ? path.join(path.dirname(resultPath), '.output', suiteId) : runRoot;
    // An explicit resultPath makes this run's diagnostics
    // children of the SAME outputRoot the raw output and receipt already own, so
    // they share its retention; omitted -> null, i.e. the legacy persistent
    // project-relative reports location. Resolved once here and threaded through
    // the existing option spreads; an INTERNAL option, never a public
    // runSuite/constructor input or receipt field.
    const diagnosticOutputRoot = requestedResultPath ? path.resolve(outputRoot) : null;
    const cacheLookupContext = Object.freeze({});
    const orderedFiles = orderFilesForRun(files, rootDir, durationsByFile, { unknownMs, runFirstFiles });
    this._bundleHarnessEvents = [];
    // One rejected admission must stop every sibling wait and child, then drain
    // their finally blocks before this suite exposes the original failure. Passing
    // the caller signal directly to every task made Promise.all fail fast while
    // queued siblings and already-spawned children kept consuming host slots.
    const suiteAbortController = new AbortController();
    const startedContracts = new Set();
    const abortSuite = (reason) => {
      if (!suiteAbortController.signal.aborted) suiteAbortController.abort(reason);
    };
    const forwardCallerAbort = () => abortSuite(signal?.reason);
    signal?.addEventListener('abort', forwardCallerAbort, { once: true });
    if (signal?.aborted) forwardCallerAbort();
    // The ONE private per-runSuite context. Exactly three fixed fields --
    // no new runSuite or constructor option, no serialized state, no owner registry:
    //   reason               the fixed typed cleanup-abort reason (identity-compared)
    //   cancelledAdmissions  the exact rejection values caught at an ACTUAL admission
    //                        under that reason and this suite's own aborted signal
    //   cancelledAttempts    the receipts this suite's own cleanup abort really
    //                        canceled, so a canceled body is never adjudicated FAIL
    const cleanupAbortContext = {
      reason: SUITE_RELEASE_CLEANUP_ABORT_REASON,
      cancelledAdmissions: new WeakSet(),
      cancelledAttempts: new WeakSet(),
    };
    // The per-suite completed-row Map, populated by the internal
    // completion observer BEFORE the user progress callback, so a later member's
    // rejection (or a throwing callback) can never erase a row that really finished.
    const completedRows = new Map();
    const onCompletedRow = (row) => {
      if (!row || typeof row !== 'object') return;
      const file = row.file;
      if (typeof file !== 'string' || completedRows.has(file)) return;
      completedRows.set(file, row);
    };
    let nested;
    // The release-policy predicate must keep the SAME expected skips
    // the per-file path was given -- a bundle row uses [] exactly as
    // _runBundleFile's own qualifyCleanup calls do, and a single row uses its
    // fileSpec's own list (normalized relative file), never an empty one. Declared
    // outside the dispatch try so the normal-return branch below reads the same map.
    const expectedSkipsByFile = new Map();
    // Each task's MEMBERSHIP identity, captured BEFORE its bundle
    // getter is read, and expanded only once that metadata was really read. A spec
    // whose getter throws keeps the identity it declared (its own `file`, normalized
    // exactly like a row/contract name), or nothing at all when it declared none: no
    // member is invented, and the failed getter is never read a second time to
    // rebuild this list -- the receipt's own neverStarted evidence is derived from
    // this captured data.
    const declaredMembersByTask = orderedFiles.map(() => []);
    try {
      let firstFailure = null;
      // The ONE synchronous cleanup observer, and the suite's prompt
      // operation-failure publication. Both are contained, both are idempotent, and
      // neither is ever serialized into a receipt.
      const publishOperationFailure = (error) => {
        // This suite's OWN cleanup cancellation is derivative, never a
        // genuine operation primary.
        if (isOwnedSuiteCancellation(error, cleanupAbortContext)) return;
        if (firstFailure) return;
        firstFailure = { error };
        abortSuite(error);
      };
      const onReleaseFailure = () => {
        // Sticky FIRST, then the EXISTING suite controller: a later healthy guard or
        // close can never clear the doubt, and the abort must reach queued/running
        // siblings BEFORE they are joined.
        cleanupObservedUnverified = true;
        abortSuite(cleanupAbortContext.reason);
      };
      // Observe BOTH recovery collections even if either one faults, on
      // ONE shared boundary. Only a literal `{ ok: true, pending: [] }` verifies a
      // collection; a fault or any other shape is STICKY cleanup uncertainty -- never
      // a fabricated operation primary. A scheduler that predates the additive method
      // keeps the exact legacy contract (a fault here is this path's harness failure when
      // nothing earlier is primary), and its absence is only acceptable while no
      // release authority is audible.
      const snapshotVisibleReleaseDebt = () => {
        try {
          const snapshot = this.scheduler?.snapshot?.();
          // A null / non-object / unreadable projection cannot PROVE the
          // boundary is debt-free, so it counts as audible release authority.
          if (!snapshot || typeof snapshot !== 'object') return true;
          const debt = snapshot.failedReleases;
          return Array.isArray(debt) && debt.length > 0;
        } catch {
          return true; // an unreadable projection cannot rule out retained release authority
        }
      };
      const observeRecoveryCollection = (invoke, capabilityState) => {
        let proof;
        let faulted = false;
        let fault = null;
        try {
          proof = invoke();
        } catch (error) {
          faulted = true;
          fault = error;
        }
        if (capabilityState === 'present') {
          // The additive contract is genuinely owned by this scheduler: the UNCHANGED rule --
          // a fault or an unverified proof is STICKY cleanup uncertainty,
          // never a fabricated operation primary.
          if (faulted) { cleanupObservedUnverified = true; return; }
          if (!isVerifiedReleaseProof(proof)) {
            // A genuine rejected Promise is observed INTRINSICALLY (never awaited, never
            // `then`-probed) so it can never surface later as an unhandled rejection.
            observeRejectedBoundaryPromise(proof);
            cleanupObservedUnverified = true;
          }
          return;
        }
        if (capabilityState === 'unknown') {
          // An unreadable/malformed additive capability can never prove the release
          // boundary. Its raw fault is neither serialized nor promoted.
          cleanupObservedUnverified = true;
          return;
        }
        // 'absent' (genuinely missing): the old stub contract holds ONLY while no
        // release authority is audible -- no sticky cleanup doubt and a positively
        // debt-free snapshot. Any release doubt makes a fault here SECONDARY cleanup
        // uncertainty, never a new operation primary.
        if (cleanupObservedUnverified || snapshotVisibleReleaseDebt()) {
          cleanupObservedUnverified = true;
          return;
        }
        if (faulted && !firstFailure) firstFailure = { error: fault };
      };
      // Every file/bundle is one first-attempt unit; reruns run alone after them.
      const tail = new TailRerunQueue(orderedFiles.length);
      const scheduled = orderedFiles.map((rawSpec, taskIndex) => {
        // Spec normalization and dispatch live inside an async IIFE, so a
        // later `.bundle` getter / task-setup exception becomes a REJECTED task joined
        // by Promise.allSettled (through the same abort + first-failure path) instead
        // of escaping .map() and abandoning an earlier sibling that is still live. The
        // existing first-failure .catch stays OUTSIDE the dispatch.
        const task = (async () => {
          // This dispatch owns the first-attempt tail unit of its
          // spec until an async wrapper has really taken it over. `unitHandedOff` is set
          // AFTER `_runFile`/`_runBundleFile` has successfully returned its promise and
          // BEFORE this IIFE awaits it (never before the call, never after the await), so
          // a spec failure that happens BEFORE dispatch -- a thrown `.bundle` getter, a
          // failing spec read -- releases its unit in the `finally` below instead of
          // leaving the suite's only TailRerunQueue one unit short forever (which would
          // block a sibling's queued rerun, allSettled, the boundary and the receipt).
          // A unit that really reached a wrapper is still released EXACTLY once, by that
          // wrapper's own idempotent firstDone, so nothing is ever counted twice.
          let unitHandedOff = false;
          try {
            await null;
            const fileSpec = typeof rawSpec === 'string' ? { file: rawSpec } : rawSpec;
            // Captured BEFORE the bundle getter runs; a throwing getter must never cost
            // the receipt the identity this task already declared.
            const declaredFile = typeof fileSpec.file === 'string' && fileSpec.file
              ? relativeFile(rootDir, path.resolve(rootDir, fileSpec.file)) : null;
            declaredMembersByTask[taskIndex] = declaredFile ? [declaredFile] : [];
            const bundleSpec = fileSpec.bundle;
            if (bundleSpec) {
              // Expanded only now that the bundle metadata was actually read.
              if (Array.isArray(bundleSpec.files)) declaredMembersByTask[taskIndex] = bundleSpec.files.slice();
              for (const rel of bundleSpec.files) expectedSkipsByFile.set(rel, (bundleSpec.expectedSkips && bundleSpec.expectedSkips[rel]) || []);
              const bundleRun = this._runBundleFile({
                project, rootDir, runRoot, outputRoot, diagnosticOutputRoot, bundleSpec, bundleResource: fileSpec.resource, getRegistry,
                // The caller's per-member cache descriptors, plus the
                // same run identity/receipt the single-file path serves hits with.
                bundleCache: fileSpec.cache,
                lane, mode, baseEnv, fileTimeoutMs, processTimeoutMs, quarantineIndex, signal: suiteAbortController.signal, suiteId, onStarted: (file) => startedContracts.add(file), tail,
                tree, resultPath, cacheLookupContext,
                onReleaseFailure, cleanupAbortContext, onCompletedRow, onAttemptFailure: publishOperationFailure,
              });
              unitHandedOff = true;
              return bundleRun;
            }
            expectedSkipsByFile.set(relativeFile(rootDir, path.resolve(rootDir, fileSpec.file)), fileSpec.expectedSkips || []);
            const fileRun = this._runFile({
              project, rootDir, runRoot, outputRoot, diagnosticOutputRoot, fileSpec, getRegistry,
              lane, mode, baseEnv, fileTimeoutMs, processTimeoutMs, quarantineIndex, signal: suiteAbortController.signal, suiteId, onStarted: (file) => startedContracts.add(file), tail,
              tree, resultPath, cacheLookupContext,
              onReleaseFailure, cleanupAbortContext, onCompletedRow, onAttemptFailure: publishOperationFailure,
            });
            unitHandedOff = true;
            const row = await fileRun;
            return [row];
          } finally {
            // Exactly once, and only for a unit that no async wrapper took over: every
            // wrapper keeps its own guarded `finally { firstDone(); }`.
            if (!unitHandedOff) tail.firstDone();
          }
        })();
        return task.catch((error) => {
          // This suite's OWN cleanup cancellation is derivative, never a
          // genuine operation primary -- it names no failing test, manufactures no
          // FAIL and blocks no publication.
          if (isOwnedSuiteCancellation(error, cleanupAbortContext)) throw error;
          publishOperationFailure(error);
          throw error;
        });
      });
      const settled = await Promise.allSettled(scheduled);
      // -----------------------------------------------------------------------
      // The ONE common boundary. Every path -- normal
      // return, rejected-operation partial throw, vanished-root partial return,
      // cached-only and zero-completed -- crosses it here, AFTER every scheduled
      // task/rerun has settled and BEFORE any receipt or cache write, in ONE frozen
      // order: failed-admission reconciliation, then failed-release reconciliation,
      // then the adapter's own finalization callback, then receipt/cache.
      //
      // `boundaryReached` is marked BEFORE ANY call, so a path that faults here can
      // never be re-entered by the pre-boundary fallback.
      // -----------------------------------------------------------------------
      boundaryReached = true;
      // BOTH collections are observed on the SAME capability state --
      // the additive release-recovery contract is what this boundary owns, so a
      // scheduler that predates it keeps the legacy stub contract for the whole
      // boundary. The release call is made ONLY through the captured method, so a
      // genuinely absent capability produces NO phantom call/op and a getter is never
      // re-read (its raw fault is never serialized or promoted).
      observeRecoveryCollection(() => this.scheduler.retryFailedAdmissions?.(), releaseCapabilityState);
      observeRecoveryCollection(
        () => (releaseRecoveryMethod ? releaseRecoveryMethod.call(this.scheduler) : undefined),
        releaseCapabilityState,
      );
      if (typeof finalizeSuite === 'function') {
        // Marked unverified BEFORE invoking: only a literal `true` can clear it, so a
        // throw can never be read as "never attempted", and the call happens exactly
        // once per suite.
        suiteFinalizationUnverified = true;
        let proof;
        try { proof = finalizeSuite(); } catch { proof = undefined; }
        if (proof === true) suiteFinalizationUnverified = false;
        else observeRejectedBoundaryPromise(proof);
      } else if (finalizeSuite !== undefined) {
        // Only a MISSING or `undefined` option is the absent callback. Any other
        // SUPPLIED value -- `null` included -- proves nothing about the boundary.
        suiteFinalizationUnverified = true;
      }
      if (firstFailure || cleanupObservedUnverified) {
        // Admission is an infrastructure failure, not a test retry/flaky
        // result.  The suite has already aborted and drained every task; keep
        // the completed rows and name contracts that never began instead of
        // discarding the only truthful receipt.
        // A row the infra abort itself cancelled mid-run carries no verdict --
        // it is neither a result nor FAIL; it stays "started, incomplete" below.
        // A row whose every attempt was retired by THIS suite's own
        // cleanup abort, with no independent failure of its own, is STARTED
        // INCOMPLETE -- it is never manufactured into an adjudicated FAIL row, and a
        // never-started first acquisition produces no row at all.
        // The FINITE rejected-operation reporting boundary begins
        // HERE -- before ANY merge/projection/registry read below. The genuine
        // operation primary is captured EXPLICITLY (found + value) FIRST, so a hostile
        // row/registry projection anywhere in the reporting path can never replace the
        // exact original the caller needs: any fault rethrows it unchanged.
        //
        // Only a genuine operation primary is preserved this way; a vanished-root
        // (infra) return and a cleanup-only return keep their ordinary fallible
        // behavior, and a non-primary reporting fault is never turned into a silent
        // partial.
        const primaryFound = Boolean(firstFailure);
        const primaryValue = primaryFound ? firstFailure.error : undefined;
        // The infra classification is decided INSIDE the finite
        // primary-preservation boundary below -- `instanceof` performs
        // [[GetPrototypeOf]], which a hostile Proxy can trap and which must therefore
        // never be able to replace the exact original. Declared here so the boundary's
        // own catch can read it; a classification this boundary cannot read is simply
        // not an infra fact.
        let infraAbort = false;
        try {
          if (primaryFound) {
            try { infraAbort = primaryValue instanceof InfraRootMissingError; }
            catch { infraAbort = false; }
          }
          const fulfilledRows = settled.filter((row) => row.status === 'fulfilled')
            .flatMap((row) => (Array.isArray(row.value) ? row.value : []));
          const completed = mergeCompletedRows(fulfilledRows, [...completedRows.values()])
            .filter((row) => !(infraAbort && lastAttemptCancelled(row)))
            .filter((row) => !isCleanupCanceledOnlyRow(row, cleanupAbortContext));
          const completedFiles = new Set(completed.map((row) => row.file));
          // Both the lifecycle projection and its `children` extraction stay
          // inside this containment. `Array.isArray` pierces a Proxy, so the length and
          // every element read are copied into a plain array HERE -- a hostile array
          // projection invents NO started fact instead of replacing the primary. The
          // captured `startedContracts` and any real on-disk evidence are the only
          // fallback.
          let registryRows = [];
          try {
            const snapshot = this.registry?.snapshot?.();
            const children = snapshot ? snapshot.children : undefined;
            if (Array.isArray(children)) {
              const rowsCopy = [];
              for (let index = 0; index < children.length; index += 1) rowsCopy.push(children[index]);
              registryRows = rowsCopy;
            }
          } catch { registryRows = []; }
          if (!registryRows.length) {
            try {
              const parsed = JSON.parse(this.fsImpl.readFileSync(path.join(runRoot, 'children.json'), 'utf8'));
              const children = parsed ? parsed.children : undefined;
              if (Array.isArray(children)) registryRows = children;
            } catch { /* no child was registered */ }
          }
          const startedFiles = new Set([...startedContracts]);
          for (const row of registryRows) {
            try { if (row && row.pid) startedFiles.add(row.file); } catch { /* a hostile row invents no start */ }
          }
          const incompleteStarted = [...startedFiles].filter((file) => !completedFiles.has(file));
          // Derived from the identity each task captured at dispatch --
          // never by re-reading a spec getter (a hostile one would mask this very
          // failure), and never by inventing members for a task whose metadata could not
          // be read. Both halves are named in the row/contract space, so a completed or
          // started file is never misreported as never started.
          const neverStarted = declaredMembersByTask.flatMap((names) => names
            .filter((name) => !completedFiles.has(name) && !startedFiles.has(name)));
          // The boundary decision is applied to the genuinely completed
          // rows BEFORE either write below -- never a fabricated row, never a rewritten
          // native attempt, and never after publication. The cleanup path adds its own independent,
          // fixed reason alongside it, contained per row so a hostile row projection
          // can never replace the primary value this boundary is preserving.
          if (cleanupObservedUnverified || suiteFinalizationUnverified) {
            for (const row of completed) {
              try {
                if (cleanupObservedUnverified) {
                  markSuiteReleaseCleanupUnverified(row, { mode, expectedSkips: expectedSkipsByFile.get(row.file) || [] });
                }
                if (suiteFinalizationUnverified) {
                  markSuiteFinalizationUnverified(row, { mode, expectedSkips: expectedSkipsByFile.get(row.file) || [] });
                }
              } catch { /* contained: a hostile row projection never replaces the primary */ }
            }
          }
          const finishedAt = this._at();
          const partial = createTestResult({
            tree: tree || '0'.repeat(40), artifactDigest: artifactDigest || '0'.repeat(64), lane,
            phases: completed.map((row) => ({ id: row.file, startedAt: row.attempts[0].startedAt, finishedAt: row.attempts.at(-1).finishedAt, durationMs: row.attempts.reduce((sum, attempt) => sum + attempt.durationMs, 0), verdict: row.verdict })),
            tests: completed, skips: completed.flatMap((row) => row.skips.map((skip) => ({ file: row.file, ...skip }))), flaky: completed.filter((row) => row.verdict === 'FLAKY').map((row) => ({ file: row.file })), quarantined: completed.flatMap((row) => row.quarantined),
            // An unverified logical-owner finalization reaches no verdict of
            // its own -- FAIL only while a genuine completed native/release-policy FAIL
            // remains, otherwise INCONCLUSIVE (a zero-completed suite included). The
            // cleanup uncertainty reaches exactly the same table: an
            // independently completed native/release-policy FAIL stays FAIL/exit 1,
            // everything else is INCONCLUSIVE/exit 3 -- never a fabricated assertion
            // failure, and never a green suite.
            resources: { usage: await usageSampler.stop(), leases: completed.flatMap((row) => row.attempts.map((attempt) => ({ file: row.file, ...attempt.resources }))), scheduler: safeSchedulerSnapshot(this.scheduler) }, startedAt, finishedAt,
            verdict: ((cleanupObservedUnverified || suiteFinalizationUnverified) && !completed.some((row) => row.verdict === 'FAIL')) ? 'INCONCLUSIVE' : 'FAIL',
            planPath,
          });
          // Attached BEFORE any of this receipt's three atomic
          // writes below, so every publication branch (infra abort, cleanup-only
          // partial, rejected-operation partial) declares the same owned root.
          attachCacheEvidenceRoot(partial, outputRoot);
          // One shared predicate, not an inline prefix
          // test -- and the admission receipt now carries the broker's own
          // evidence instead of just the bare code/message.
          // A vanished run root is an infrastructure fact, not a test verdict.
          // The receipt is INCONCLUSIVE with one infraFailure and is RETURNED (not
          // thrown) so the adapter can still record the evidence and exit 3; rows
          // the abort cancelled were dropped above, they are never FAIL.
          if (infraAbort) {
            partial.verdict = completed.some((row) => row.verdict === 'FAIL') ? 'FAIL' : 'INCONCLUSIVE';
            partial.infraFailure = firstFailure.error.infraFailure;
            partial.startedIncomplete = incompleteStarted;
            partial.neverStarted = neverStarted;
            attachSuiteUncertaintyEvidence(partial, {
              cleanupUnverified: cleanupObservedUnverified, finalizationUnverified: suiteFinalizationUnverified,
            });
            writeTestResultAtomic(partial, resultPath);
            publishPendingCacheRecords(completed, suiteId, resultPath);
            Object.defineProperty(partial, 'resultPath', { value: resultPath, enumerable: false });
            return partial;
          }
          // The raw operation value is classified through a contained, single-read
          // projection, so an unreadable/hostile `code`/`message`/`details` property can
          // never mask the genuine primary. A CLEANUP-ONLY suite (no genuine operation
          // primary at all) attaches no operation evidence of its own -- its uncertainty
          // is the fixed suite-level evidence below, never a fabricated failure.
          if (firstFailure) {
            const projection = projectOperationFailure(firstFailure.error);
            partial[projection.admission ? 'admissionFailure' : 'harnessFailure'] = projection.evidence;
          }
          partial.startedIncomplete = incompleteStarted;
          partial.neverStarted = neverStarted;
          // The suite's own fixed safe evidence is attached
          // AFTER createTestResult and only when no PRIMARY admissionFailure exists, so
          // the primary admission/harness evidence keeps its exact shape.
          attachSuiteUncertaintyEvidence(partial, {
            cleanupUnverified: cleanupObservedUnverified, finalizationUnverified: suiteFinalizationUnverified,
          });
          if (!firstFailure) {
            // Cleanup-only uncertainty: the truthful partial is RETURNED, never
            // thrown -- this suite's own cleanup doubt is not an operation failure.
            // Publication stays ORDINARY fallible behavior here: only the
            // rejected-operation branch below contains it, because only there is there
            // an operation primary to preserve.
            writeTestResultAtomic(partial, resultPath);
            publishPendingCacheRecords(completed, suiteId, resultPath);
            Object.defineProperty(partial, 'resultPath', { value: resultPath, enumerable: false });
            return partial;
          }
          // ONE contained, ordered publication boundary for the
          // rejected-operation branch. `persisted` becomes true ONLY once the atomic
          // write really returned; cache publication happens only after that; and the
          // ORIGINAL value is preserved through a failing write/rename and through a
          // later post-persist projection failure. Nothing may claim a durable receipt
          // (or cache authority) for a receipt that was never written.
          let persisted = false;
          try {
            writeTestResultAtomic(partial, resultPath);
            persisted = true;
          } catch {
            persisted = false;
          }
          if (persisted) {
            try { publishPendingCacheRecords(completed, suiteId, resultPath); } catch { /* contained: the primary is preserved */ }
          }
          // Attaching this run's receipt to the original error is
          // best-effort. A frozen / non-extensible / non-configurable error must
          // never be replaced by a TypeError from metadata attachment, and a stale
          // foreign property is not evidence of this run. The partial receipt is
          // already durable at the ACTUAL resultPath, so if attachment fails that
          // path is emitted as the test-result reference instead. A receipt that was
          // never persisted claims neither.
          let metadataAttached = false;
          if (persisted) {
            try {
              Object.defineProperty(firstFailure.error, 'receipt', { value: partial });
              Object.defineProperty(firstFailure.error, 'resultPath', { value: resultPath });
              metadataAttached = true;
            } catch {
              metadataAttached = false;
            }
          }
          if (persisted && !metadataAttached) {
            // The reference write is best-effort too -- a failing stream
            // must never replace the ORIGINAL admission error the caller needs.
            // A synchronous fs.writeSync reports a broken reader/closed fd as a
            // throw at THIS call, so the catch below really does see it; a stream
            // write would surface the same failure asynchronously ('error'/EPIPE
            // after this call returns), which no catch here could observe and which
            // would then abort the process after the original error was handled.
            try {
              fs.writeSync(1, `[test-result] ${resultPath}\n`);
            } catch {
              /* the original error is thrown below regardless */
            }
          }
          throw firstFailure.error;
        } catch (reportingFault) {
          // A reporting path that cannot truthfully project or publish
          // this suite rethrows the EXACT captured operation primary -- frozen / null /
          // undefined / literal 0 included. A vanished-root (infra) return and a
          // cleanup-only return own no operation primary to preserve, so their reporting
          // fault stays ordinary fallible behavior (never a silent partial).
          if (primaryFound && !infraAbort) throw primaryValue;
          throw reportingFault;
        }
      }
      nested = settled.filter((result) => result.status === 'fulfilled').map((result) => result.value);
    } finally {
      signal?.removeEventListener('abort', forwardCallerAbort);
    }
    // The wrapper's fulfilled rows and the suite's retained rows are
    // merged by ACTUAL row object identity. In the ordinary all-fulfilled case this is
    // exactly `nested.flat()` in task order; it only ever adds a row the wrapper lost
    // to its own rejection, and it never duplicates the same mutated row object.
    const tests = mergeCompletedRows(nested.flat(), [...completedRows.values()]);
    const bundleHarnessEvents = this._bundleHarnessEvents;
    this._bundleHarnessEvents = [];
    // The boundary decision lands on the genuinely executed rows
    // BEFORE the receipt/cache writes below. CACHED rows are left exactly as they
    // are -- they own no executed native lifetime.
    if (suiteFinalizationUnverified) {
      for (const row of tests) {
        markSuiteFinalizationUnverified(row, { mode, expectedSkips: expectedSkipsByFile.get(row.file) || [] });
      }
    }
    const skips = tests.flatMap((row) => row.skips.map((skip) => ({ file: row.file, ...skip })));
    const quarantined = tests.flatMap((row) => row.quarantined);
    const flaky = tests.filter((row) => row.verdict === 'FLAKY').map((row) => ({ file: row.file }));
    let verdict = 'PASS';
    if (tests.some((row) => row.verdict === 'FAIL')) verdict = 'FAIL';
    else if (tests.some((row) => row.verdict === 'INCONCLUSIVE')) verdict = 'INCONCLUSIVE';
    else if (flaky.length) verdict = 'FLAKY';
    else if (quarantined.length) verdict = mode === 'release' ? 'FAIL' : 'QUARANTINED';
    else if (tests.every((row) => row.verdict === 'SKIPPED')) verdict = mode === 'release' ? 'FAIL' : 'SKIPPED';
    // Suite uncertainty never softens a genuine completed FAIL, and it
    // never lets a green (or cache-only) suite stand as a verdict either -- absent or
    // verified callbacks keep the verdict computed above unchanged.
    if (suiteFinalizationUnverified) verdict = tests.some((row) => row.verdict === 'FAIL') ? 'FAIL' : 'INCONCLUSIVE';
    const finishedAt = this._at();
    const phases = tests.map((row) => ({
      id: row.file,
      startedAt: row.attempts[0].startedAt,
      finishedAt: row.attempts.at(-1).finishedAt,
      durationMs: row.attempts.reduce((sum, attempt) => sum + attempt.durationMs, 0),
      verdict: row.verdict,
    }));
    const usage = await usageSampler.stop();
    const resources = {
      // Whole-launcher tree: concurrent fixtures are intentionally included; RSS
      // is sampled accounting, not an exclusive physical-memory measurement.
      usage,
      leases: tests.flatMap((row) => row.attempts.map((attempt) => ({ file: row.file, ...attempt.resources }))),
      scheduler: this.scheduler.snapshot(),
    };
    const digestPaths = files.flatMap((row) => {
      if (typeof row === 'string') return [path.resolve(rootDir, row)];
      if (row.bundle) return row.bundle.files.map((rel) => path.resolve(rootDir, rel));
      return [path.resolve(rootDir, row.file)];
    });
    const result = createTestResult({
      tree: tree || '0'.repeat(40),
      artifactDigest: artifactDigest || digestFiles(digestPaths),
      lane,
      phases,
      tests,
      skips,
      flaky,
      quarantined,
      resources,
      startedAt,
      finishedAt,
      verdict,
      planPath,
    });
    // The fixed safe evidence, attached after createTestResult (which
    // whitelists its input keys) and before the receipt/cache writes below.
    attachSuiteFinalizationEvidence(result, suiteFinalizationUnverified);
    // The fourth publication branch declares the same owned evidence
    // root, attached before this receipt's atomic write.
    attachCacheEvidenceRoot(result, outputRoot);
    if (bundleHarnessEvents.length) {
      Object.defineProperty(result, 'bundleHarnessEvents', { value: bundleHarnessEvents, enumerable: false });
    }
    writeTestResultAtomic(result, resultPath);
    publishPendingCacheRecords(tests, suiteId, resultPath);
    retainCleanOutput(outputRoot, verdict, this.fsImpl);
    Object.defineProperty(result, 'resultPath', { value: resultPath, enumerable: false });
    return result;
    } catch (error) {
      // An explicit primary-throw record, never `error` truthiness --
      // the literal `0` and literal `undefined` are primary throws too, and the
      // outer fallback below must not replace any of them.
      primaryThrown = true;
      throw error;
    } finally {
      // The common boundary above already
      // reconciled the scheduler's pending failed admissions exactly ONCE, so this
      // fallback runs only on a path that never reached the boundary (a pre-boundary
      // setup/body throw), and never a second time after publication. Optional for
      // injected stubs, and it can never replace a primary thrown value; with no
      // prior throw its own failure propagates.
      if (!boundaryReached) {
        // A path that never reached the common boundary (a
        // pre-boundary setup throw) still observes BOTH collections, in the same
        // order, exactly once -- but never invokes the finalizer, never writes a
        // receipt, and never replaces the original setup error.
        if (primaryThrown) {
          try { this.scheduler.retryFailedAdmissions?.(); } catch { /* the primary thrown value stands */ }
          // The SAME captured method reference as the boundary -- a
          // genuinely absent capability is skipped (no phantom call) and an unreadable
          // getter is never re-read.
          if (releaseReconciliationAvailable && releaseRecoveryMethod) {
            try { releaseRecoveryMethod.call(this.scheduler); } catch { /* the primary thrown value stands */ }
          }
        } else {
          this.scheduler.retryFailedAdmissions?.();
          if (releaseReconciliationAvailable && releaseRecoveryMethod) releaseRecoveryMethod.call(this.scheduler);
        }
      }
      await usageSampler.stop();
    }
  }
// @a4-epilogue-begin
}, {
  proto: [
    '_waitForStarvedRerun', '_runFile', '_runFileAttempts', '_runBundleFile', '_runBundleAttempts', 'runSuite',
  ],
  static: [],
  after: { proto: [], static: [] },
});
}; // @a4-epilogue-end
