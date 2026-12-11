// @a4-section test-process-launcher/methods-a mode=class (7 members of class TestProcessLauncher) -- moved verbatim from ../test-process-launcher.js (V lines 1714-2766) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
let AttemptOutputSpool, ChildProcessRegistry, DESCRIPTOR_ENV, FOREIGN_SAMPLE_CACHE_MS,
  NATIVE_REMOVE_EVENT_LISTENER, NATIVE_SAMPLE_BIN, REPORT_POLL_INTERVAL_MS, TAP_RECORD_HINT, attemptCause,
  classifyAttempt, classifyHarnessAttribution, classifyRecordFacts, createTestFixture, crypto,
  diagnosticReportWritten, encodeDescriptor, failureBlocksFromTap, foreignTestProcessesAsync, fs,
  getSchedulerReleaseWaiter, hasCompleteTapSummary, hasIndependentPreAbortFailure, isNodeCommand, isStarved,
  isSuiteCleanupCancellation, normalizeReleaseReceipt, os, parseBundleMembers, path, pendingCacheRecords,
  performance, persistDiagnosticReports, processGroupCpuSeconds, readBundleMemberCompletionEvidence,
  relativeFile, reportOutputArtifactCloseFailure, safeKillTree, sampleProcessGroupTree,
  suiteCleanupAbortMatches, withReportOnSignal, writeBundleStub, writeJsonAtomic;
srv.$mirrors({
  AttemptOutputSpool: (v) => { AttemptOutputSpool = v; },
  ChildProcessRegistry: (v) => { ChildProcessRegistry = v; }, DESCRIPTOR_ENV: (v) => { DESCRIPTOR_ENV = v; },
  FOREIGN_SAMPLE_CACHE_MS: (v) => { FOREIGN_SAMPLE_CACHE_MS = v; },
  NATIVE_REMOVE_EVENT_LISTENER: (v) => { NATIVE_REMOVE_EVENT_LISTENER = v; },
  NATIVE_SAMPLE_BIN: (v) => { NATIVE_SAMPLE_BIN = v; },
  REPORT_POLL_INTERVAL_MS: (v) => { REPORT_POLL_INTERVAL_MS = v; },
  TAP_RECORD_HINT: (v) => { TAP_RECORD_HINT = v; }, attemptCause: (v) => { attemptCause = v; },
  classifyAttempt: (v) => { classifyAttempt = v; },
  classifyHarnessAttribution: (v) => { classifyHarnessAttribution = v; },
  classifyRecordFacts: (v) => { classifyRecordFacts = v; },
  createTestFixture: (v) => { createTestFixture = v; }, crypto: (v) => { crypto = v; },
  diagnosticReportWritten: (v) => { diagnosticReportWritten = v; },
  encodeDescriptor: (v) => { encodeDescriptor = v; },
  failureBlocksFromTap: (v) => { failureBlocksFromTap = v; },
  foreignTestProcessesAsync: (v) => { foreignTestProcessesAsync = v; }, fs: (v) => { fs = v; },
  getSchedulerReleaseWaiter: (v) => { getSchedulerReleaseWaiter = v; },
  hasCompleteTapSummary: (v) => { hasCompleteTapSummary = v; },
  hasIndependentPreAbortFailure: (v) => { hasIndependentPreAbortFailure = v; },
  isNodeCommand: (v) => { isNodeCommand = v; }, isStarved: (v) => { isStarved = v; },
  isSuiteCleanupCancellation: (v) => { isSuiteCleanupCancellation = v; },
  normalizeReleaseReceipt: (v) => { normalizeReleaseReceipt = v; }, os: (v) => { os = v; },
  parseBundleMembers: (v) => { parseBundleMembers = v; }, path: (v) => { path = v; },
  pendingCacheRecords: (v) => { pendingCacheRecords = v; }, performance: (v) => { performance = v; },
  persistDiagnosticReports: (v) => { persistDiagnosticReports = v; },
  processGroupCpuSeconds: (v) => { processGroupCpuSeconds = v; },
  readBundleMemberCompletionEvidence: (v) => { readBundleMemberCompletionEvidence = v; },
  relativeFile: (v) => { relativeFile = v; },
  reportOutputArtifactCloseFailure: (v) => { reportOutputArtifactCloseFailure = v; },
  safeKillTree: (v) => { safeKillTree = v; }, sampleProcessGroupTree: (v) => { sampleProcessGroupTree = v; },
  suiteCleanupAbortMatches: (v) => { suiteCleanupAbortMatches = v; },
  withReportOnSignal: (v) => { withReportOnSignal = v; }, writeBundleStub: (v) => { writeBundleStub = v; },
  writeJsonAtomic: (v) => { writeJsonAtomic = v; },
});
srv.$members(() => class a4$Members {
// @a4-prelude-end

  // A flat 30s grace is fine for the
  // unit tier (60s file budget) but wrong for integration (300s) and e2e (900s)
  // tiers, where a server boot or a resume wait can legitimately produce more
  // than 30s of silence between TAP records with nothing wrong. When the ctor
  // option was NOT explicitly provided, the effective per-attempt grace scales
  // with the file's own timeout budget: max(DEFAULT_POST_TEST_STALL_GRACE_MS,
  // floor(fileTimeoutMs / 2)) -- 30s / 150s / 450s at the unit/integration/e2e
  // tiers respectively (tools/lib-test-env.js's TIER_FILE_TIMEOUT_MS). When the
  // option WAS explicitly provided (as every test in this repo does), it wins
  // verbatim regardless of fileTimeoutMs -- a test asking for postTestStallGraceMs:
  // 100 must get exactly 100, never a tier-scaled value.
  effectivePostTestStallGraceMs(fileTimeoutMs) {
    if (this.postTestStallGraceMsExplicit) return this.postTestStallGraceMs;
    const halfBudget = Math.floor((Number(fileTimeoutMs) || 0) / 2);
    return Math.max(this.postTestStallGraceMs, halfBudget);
  }

  _at() { return new Date(this.now()).toISOString(); }

  // One foreignTestProcessesAsync `ps` scan (via execFile -- never
  // blocks the event loop) shared by every lease grant within
  // FOREIGN_SAMPLE_CACHE_MS of each other, instead of one scan per attempt.
  _cachedForeignTestProcs() {
    const now = Date.now();
    if (this._foreignSample && (now - this._foreignSample.at) < FOREIGN_SAMPLE_CACHE_MS) {
      return this._foreignSample.promise;
    }
    const promise = foreignTestProcessesAsync({ execFile: this.execFileImpl, exclude: new Set([process.pid]) });
    this._foreignSample = { at: now, promise };
    return promise;
  }

  // The same { at, promise }
  // memo for the idle-core half of the lease-grant sample. It used to call the
  // MODULE-level sampleIdleCores (so the constructor's sampleIdleCoresImpl and
  // the adapter's pass-through did nothing here) and to re-sample per attempt --
  // a real 200ms setTimeout paid WHILE holding a host-wide broker slot, ~21s of
  // pure sampling wall on a 1,185-file lane, and a real-timer dependency in
  // every launcher test. One sample per FOREIGN_SAMPLE_CACHE_MS now, through
  // the injectable impl, exactly like _cachedForeignTestProcs() above.
  _cachedIdleCores() {
    const now = Date.now();
    if (this._idleSample && (now - this._idleSample.at) < FOREIGN_SAMPLE_CACHE_MS) {
      return this._idleSample.promise;
    }
    const promise = Promise.resolve(this.sampleIdleCoresImpl({ sampleMs: 200 }));
    this._idleSample = { at: now, promise };
    return promise;
  }

  async _runAttempt({
    project, rootDir, runRoot, outputRoot = runRoot, fileSpec, attempt, lane, mode, baseEnv,
    fileTimeoutMs, processTimeoutMs, quarantineIndex, signal, suiteId, onStarted,
    // INTERNAL options only -- never public runSuite/constructor inputs,
    // never serialized fields. `onReleaseFailure` is the suite's one synchronous,
    // contained cleanup observer; `cleanupAbortContext` is the suite's private
    // { reason, cancelledAdmissions, cancelledAttempts } object.
    onReleaseFailure, cleanupAbortContext, getRegistry,
    // The diagnostic OWNER derived by runSuite from an EXPLICIT
    // resultPath (null for the legacy direct-launcher default). Internal only --
    // never a public runSuite/constructor option and never a receipt field.
    diagnosticOutputRoot = null,
  }) {
    const isBundle = !!fileSpec.bundle;
    // For a bundle, `file` is the generated stub written into the child's tmp root below.
    let file = isBundle ? null : path.resolve(rootDir, fileSpec.file);
    const bundleLabel = isBundle ? `bundle:${fileSpec.bundle.id}` : relativeFile(rootDir, file);
    // ONE attempt, normalized into the scheduler's EXISTING receipt
    // contract, then reported to the suite's own observer when (and only when) the
    // release is not a literal success. Contained, so a refusing observer can never
    // replace this attempt's real outcome.
    const notifyReleaseFailure = () => {
      if (typeof onReleaseFailure !== 'function') return;
      try { onReleaseFailure(); } catch { /* contained: an internal observer never replaces an attempt outcome */ }
    };
    // Computed once per attempt from THIS attempt's own
    // (already-resolved, per-file/tier) fileTimeoutMs.
    const postTestStallGraceMs = this.effectivePostTestStallGraceMs(fileTimeoutMs);
    // The broker wait (inside scheduler.acquire(), when a slotBroker is
    // configured) must NEVER be bounded by this attempt's own
    // process-timeout ceiling. processTimeoutMs governs the SPAWNED CHILD
    // (armed at armProcessTimeout('timeout', processTimeoutMs) below,
    // AFTER the lease is granted and the child is spawned). If a broker
    // wait could also be cut short by that same budget, host load would
    // turn into a FAIL/timeout verdict for a file that never even got to
    // run, which defeats the point of bounded admission: admission is
    // never a race against the file's own clock. The lease wait honours
    // ONLY the caller's own cancellation `signal`, forwarded as-is. The
    // broker's progress floor (tools/test-slot-broker.js's acquire()) is
    // what guarantees this wait itself always makes progress, and the
    // runner's own phase timeout (tools/test-runner-adapter.js's
    // resolvePhaseTimeoutMs et al.) is what bounds the LANE
    // as a whole if a broker were ever
    // somehow stuck.
    let lease;
    try {
      lease = await this.scheduler.acquire({
        id: `${suiteId}:${bundleLabel}:a${attempt}`,
        resources: fileSpec.resources || ['pure'],
        resource: fileSpec.resource,
        portCount: fileSpec.portCount,
        signal,
      });
    } catch (error) {
      // ONLY a standard cancellation observed at this ACTUAL admission,
      // under THIS suite's own aborted cleanup reason, is recorded as this suite's own
      // derived cancellation. The value itself is rethrown UNCHANGED -- it is never
      // wrapped, decorated or serialized -- and a body error merely NAMED AbortError
      // never reaches this classification.
      if (isSuiteCleanupCancellation(error, signal, cleanupAbortContext)) {
        try { cleanupAbortContext.cancelledAdmissions.add(error); } catch { /* contained */ }
      }
      throw error;
    }
    // Concurrency and host load are stamped as soon as the lease is granted (below).

    // EVERYTHING from the
    // grant above to the release below runs inside this try/finally. Two spans
    // used to sit outside any try -- the bundle manifest writes and
    // persistDiagnosticReports' mkdirSync on the persistent reports path (which
    // runs after the last inner `finally`) -- so an ENOSPC/EROFS/ENOTDIR there
    // propagated out of _runAttempt with the lease never released: the scheduler
    // entry stayed `active` forever AND, in broker mode, the host-wide slot dir
    // stayed stamped with a still-LIVE pid, so no one could ever reap it. The
    // happy-path release below is still the receipt that gets RECORDED; this
    // finally is a last resort that only fires when that never happened.
    let releaseReceipt = null;
    // An EXPLICIT release-attempt fact, recorded BEFORE the call and before
    // any field of its receipt is read. The outer fallback is steered by this and
    // never by the truthiness of a receipt: a legacy raw `false` (or any malformed
    // receipt) is a completed attempt, not a missing one.
    let releaseAttempted = false;
    let outputSpool = null;
    let originalHardDeadlineMs = null;
    let cleanupReleaseDisposer = null;
    const disposeCleanupReleaseWait = () => {
      const dispose = cleanupReleaseDisposer;
      cleanupReleaseDisposer = null;
      try { dispose?.(); } catch { /* cleanup ownership never replaces the attempt outcome */ }
    };
    try {
      // host load AT SPAWN TIME, not at report time (which could be seconds later).
      const inFlightAtStart = typeof this.scheduler.inFlightCount === 'function' ? this.scheduler.inFlightCount() : null;
      const hostLoad1m = Math.round((os.loadavg()[0] || 0) * 10) / 10;
      // Sampled ONCE per lease grant -- ledger
      // truth about load, additive to hostLoad1m above. brokerSlots stays null
      // unless a capacity broker is configured; neither sample ever throws
      // (test-host-sample.js's contract).
      // BOTH samples run concurrently and
      // BOTH are memoised per launcher instance for FOREIGN_SAMPLE_CACHE_MS
      // (_cachedIdleCores / _cachedForeignTestProcs); the `ps` scan also goes
      // through the non-blocking execFile-based async variant, never execSync.
      // So neither stalls other in-flight attempts' I/O/timers/stall-detection,
      // and neither pays its own sampling window once per attempt INSIDE the
      // granted lease (which, in broker mode, is a host-wide slot).
      const [idleCoresSample, foreignSample] = await Promise.all([
        this._cachedIdleCores(),
        this._cachedForeignTestProcs(),
      ]);
      const hostIdleCores = Math.round(idleCoresSample * 10) / 10;
      const foreignTestProcs = foreignSample.count;
      // Filled once the scheduler carries a slotBroker (tools/test-slot-broker.js);
      // null when running with --no-broker / no broker configured.
      const brokerSlots = this.scheduler.slotBroker ? this.scheduler.slotBroker.held() : null;
      let fixture;
      try {
        fixture = createTestFixture({
          project,
          runRoot,
          file: isBundle ? bundleLabel : relativeFile(rootDir, file),
          attempt,
          baseEnv: { ...baseEnv, CTM_TEST_TEMPLATE_ROOT: path.join(runRoot, 'templates'),
            ...(lease.reservationDescriptor ? { [DESCRIPTOR_ENV]: encodeDescriptor(lease.reservationDescriptor) } : {}) },
          runLiveE2e: fileSpec.runLiveE2E === true || fileSpec.runLiveE2e === true,
          networkClass: fileSpec.networkClass
            || ((fileSpec.resources || []).includes('package-network') ? 'package-network' : 'local-only'),
          networkAllowlist: fileSpec.networkAllowlist || [],
          resourceClasses: fileSpec.resources || ['pure'],
          reservedPorts: lease.ports,
          runId: suiteId,
        });
      } catch (error) {
        // The lease goes back through the outer finally -- no explicit
        // release here any more (a second one would be a no-op anyway).
        throw error;
      }
      if (isBundle) {
        // The handoff is a generated two-line stub inside the child's own hermetic tmp
        // root: `require(tools/test-bundle-entry.js).runBundle(<manifest>)` with the
        // manifest inlined -- no environment variable, no lookup in the child. A copy
        // of the manifest is kept under runRoot/bundles for diagnostics.
        const manifest = { bundleId: fileSpec.bundle.id, rootDir, files: fileSpec.bundle.files };
        const bundleDir = path.join(runRoot, 'bundles');
        this.fsImpl.mkdirSync(bundleDir, { recursive: true });
        writeJsonAtomic(path.join(bundleDir, `${fileSpec.bundle.id}.json`), manifest, this.fsImpl);
        file = writeBundleStub(fixture.env.CTM_TEST_TMP_ROOT, manifest, this.fsImpl);
      }
      const childId = `${fixture.id}-${crypto.randomBytes(4).toString('hex')}`;
      const startedAt = this._at();
      // All singles and bundles exit naturally. On Node 25.2.1, force-exit can
      // truncate an internally consistent TAP report even at concurrency 1:
      // a large non-unit control suite registered/executed its full case count but
      // reported a mismatched case/suite count; its matched natural-exit arm was clean.
      // Unit singles and bundles already avoided the same report-loss path.
      // Existing process/stall guards own lingering singles; the bundle entry's
      // root after() timer records leaked-handle cleanup failure separately.
      const args = [
        '--test',
        '--test-concurrency=1',
        `--test-timeout=${fileTimeoutMs}`,
        '--test-reporter=tap',
        file,
      ];
      // reportsDir lives under runRoot (NOT the fixture root -- fixture.cleanup()
      // below deletes that tree before this attempt returns, which would delete the
      // diagnostic report we just asked the child to write). Node's --report-on-signal
      // only requires the target directory to exist by the time the SIGUSR2 report is
      // actually written (verified empirically: a directory created seconds after the
      // child starts, right before the signal, is picked up fine -- Node doesn't check
      // at NODE_OPTIONS parse/startup time). To keep per-attempt file events low, this dir
      // is therefore created lazily, only by scheduleDiagnosticThenTerminate() below,
      // for the small minority of attempts that actually stall/timeout -- not for
      // every attempt. persistDiagnosticReports() already tolerates the dir never
      // having existed (its readdirSync/rmSync are both try/catch'd).
      const reportsDir = path.join(runRoot, 'reports', childId);
      // Select the actual persistence owner:
      //   - an EXPLICIT resultPath (`diagnosticOutputRoot`, derived by runSuite from
      //     that result's own outputRoot): the reports are children of that result
      //     and are referenced ABSOLUTELY, sharing that outputRoot's retention --
      //     which is what makes an EXTERNAL result store survive checkout/runRoot
      //     removal, and nothing more;
      //   - otherwise the legacy persistent, project-relative, already-gitignored
      //     `tests/.results/reports/...` location, referenced by the old relative
      //     string.
      // Either way the TEMPORARY capture (`reportsDir` above, under the run root,
      // composed into the child's NODE_OPTIONS) is unchanged.
      // The directory component carries THIS process's pid, not just
      // suiteId -- suiteId is already randomized per runSuite() call, but a project's
      // changed lane and unit lane (overlapping gate groups can run the same project) are
      // two separate processes that must never be able to collide on the same
      // reports/<suiteId>/ directory even in the (already-unlikely) event two runs mint
      // the same random suiteId.
      const reportAttemptDir = path.join(`${suiteId}-${process.pid}`, `${relativeFile(rootDir, file).split('/').join('__')}-a${attempt}`);
      const relPersistentDir = path.join('tests', '.results', 'reports', reportAttemptDir);
      const persistentDir = diagnosticOutputRoot ? path.join(diagnosticOutputRoot, 'reports', reportAttemptDir) : path.join(rootDir, relPersistentDir);
      const recordedDir = diagnosticOutputRoot ? persistentDir : relPersistentDir;
      const startLoadavg1 = os.loadavg()[0];
      const registry = getRegistry ? getRegistry() : this.registry || new ChildProcessRegistry({ registryPath: path.join(runRoot, 'children.json'), now: this.now, fsImpl: this.fsImpl });
      try {
        registry.register({
          id: childId,
          project,
          lane,
          mode,
          file: isBundle ? bundleLabel : relativeFile(rootDir, file),
          attempt,
          resources: [...lease.resources],
          ports: [...lease.ports],
          fixtureRoot: fixture.root,
        });
      } catch (error) {
        fixture.cleanup();
        throw error; // the lease goes back through the outer finally
      }

      let child;
      outputSpool = new AttemptOutputSpool({ runRoot: outputRoot, childId, fsImpl: this.fsImpl });
      let stdout = '';
      let stderr = '';
      let outputBytes = 0;
      let lastProgressAt = startedAt;
      let timedOut = false;
      let cancelled = false;
      // Latched at the moment THIS suite's own cleanup abort reaches this
      // live child -- the real native exit/error facts below stay the original ones.
      let cleanupCancelledBySuite = false;
      // The ONE pre-abort snapshot, captured at the FIRST own
      // cleanup abort BEFORE any flag change or signal. `null` until then; it is what
      // decides whether this attempt's cancellation is DERIVATIVE (see
      // hasIndependentPreAbortFailure). Per-attempt private state, GC'd with the attempt.
      let preAbortNativeFacts = null;
      let spawnError = null;
      let exitCode = null;
      let exitSignal = null;
      let heartbeatTimer = null;
      let timeoutTimer = null;
      let killTimer = null;
      let postTestStallTimer = null;
      let reportTimer = null;
      // Polls reportsDir during the report grace; the grace timer stays the cap.
      let reportPollTimer = null;
      // Latched by finishTermination -- the attempt is past its diagnostic
      // grace and into TERM/KILL, so a late process-tree sample must not signal
      // pids whose ownership the kill sequence has already retired.
      let terminationStarted = false;
      let terminalExitStall = false;
      let terminalSummarySeen = false;
      let postTestStall = false;
      let tapRecordSeen = false;
      // The TAP text observed at the instant the launcher DECIDED
      // to terminate a post-test-stall/timeout attempt (before SIGUSR2/SIGTERM). The
      // FINAL output then contains the record `node --test` emits BECAUSE OF our own
      // group kill (`not ok <n> - <file>`, signal SIGTERM, plus a complete summary),
      // which is not evidence about the test. `exitHang` is judged on this snapshot;
      // `null` (no stall/timeout fired) => the classifier behaves byte-for-byte as before.
      let decisionOutput = null;
      let abortHandler = null;
      // Sampled at the moment a wall-clock kill fires, BEFORE any
      // signal is sent (the group is still alive) -- cpuSecondsAtKillPromise is
      // set only for the three "killed at ceiling" reasons (timeout, post-test-stall,
      // terminal-exit-stall); killBudgetMs is the wall-clock ceiling that fired.
      let cpuSecondsAtKillPromise = null;
      let processTreeAtKillPromise = null;
      let killBudgetMs = null;
      // The corroborating half of the
      // starvation test -- how idle the host actually was at the kill. Sampled
      // concurrently with the diagnostic grace that follows, so it adds no wall.
      let idleAtKillPromise = null;
      // Host load1 at the same instant -- the second way the host can be busy.
      let loadavg1AtKill = -1;
      // For the two GRACE-window reasons
      // (post-test-stall, terminal-exit-stall) killBudgetMs is the grace, not the
      // process's whole life, so the CPU that matters is the DELTA across that
      // window -- sampled here when the grace is armed. One sample per attempt
      // (the first arm), not one per re-arm: append() re-arms the post-test-stall
      // timer on EVERY output chunk, and a `ps` per chunk is not affordable. A
      // window that starts earlier than the last arm can only ATTRIBUTE MORE cpu
      // to the child, i.e. it errs towards "not starved", never towards a false
      // starved verdict.
      let cpuSecondsAtGraceArmPromise = null;

      const clearPostTestStallTimer = () => {
        if (postTestStallTimer) { clearTimeout(postTestStallTimer); postTestStallTimer = null; }
      };

      // See cpuSecondsAtGraceArmPromise above -- at most one sample per
      // attempt, never taken once the child is already gone.
      const sampleCpuAtGraceArm = () => {
        if (cpuSecondsAtGraceArmPromise) return;
        if (!child || child.exitCode !== null || child.signalCode !== null) return;
        cpuSecondsAtGraceArmPromise = processGroupCpuSeconds(child.pid, { execFile: this.execFileImpl });
      };

      // NOTE ON SOURCE ORDER: the stabilization lint fingerprints each
      // `setTimeout(` call by its ORDINAL POSITION in this file's text
      // (`setTimeout#1`, `#2`, ...), registered by locator string in the
      // process-role registry. finishTermination/armProcessTimeout are kept
      // textually FIRST (ordinals #1/#2, unchanged from when they were added) so their existing
      // registrations keep matching; the two later additions below are textually LAST
      // (ordinals #3/#4, newly registered) rather than interleaved.
      const finishTermination = () => {
        // The diagnostic grace is over; nothing may add a report request
        // after this point (see scheduleDiagnosticThenTerminate).
        // Idempotent: the report poll, the report-grace cap and a direct
        // termination path can each reach this; only the first one signals.
        if (terminationStarted) return;
        terminationStarted = true;
        if (reportTimer) clearTimeout(reportTimer);
        if (reportPollTimer) { clearInterval(reportPollTimer); reportPollTimer = null; }
        safeKillTree(child, 'SIGTERM');
        killTimer = setTimeout(() => safeKillTree(child, 'SIGKILL'), this.cancelGraceMs);
        killTimer.unref?.();
      };

      const armProcessTimeout = (reason, delayMs, { cleanupController = null, onArmed = null } = {}) => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        let hardDeadlineCandidate = null;
        if (reason === 'timeout' && originalHardDeadlineMs === null
            && typeof delayMs === 'number' && Number.isInteger(delayMs)
            && delayMs >= 1 && delayMs <= 2_147_483_647) {
          try {
            const deadline = performance.now() + delayMs;
            if (Number.isFinite(deadline)) hardDeadlineCandidate = deadline;
          } catch { /* unsupported clock readings retain synchronous release */ }
        }
        timeoutTimer = setTimeout(() => {
          if (cleanupController) {
            try { cleanupController.abort(); } catch { /* cleanup timer only cancels the owned wait */ }
            return;
          }
          terminate(reason);
        }, delayMs);
        if (hardDeadlineCandidate !== null && originalHardDeadlineMs === null) originalHardDeadlineMs = hardDeadlineCandidate;
        if (typeof onArmed === 'function') onArmed(timeoutTimer);
        timeoutTimer.unref?.();
        return timeoutTimer;
      };

      // For the two reasons that mean "we are about to kill a process that
      // finished its own work without exiting" (a hard timeout, or the new
      // post-test stall), ask it to write a diagnostic report FIRST -- naming the
      // live handle is the whole point; a bare SIGKILL leaves no evidence.
      const scheduleDiagnosticThenTerminate = () => {
        // Create the report dir lazily, only now that we're actually about
        // to ask for a diagnostic report (see the comment on reportsDir above).
        try { this.fsImpl.mkdirSync(reportsDir, { recursive: true }); } catch { /* best-effort: a failed mkdir here just means no report gets captured */ }
        // Reports notify this known Node child, not its process group: SIGUSR2
        // can terminate non-Node descendants before cancellation joins them.
        // Report failure must not prevent the existing group TERM/KILL sequence.
        try { child.kill('SIGUSR2'); } catch { /* best-effort: a throwing or refused notification must never stop the termination that follows */ }
        // Native samples of the stalled direct Node children (darwin only,
        // launched from the tree sample below) join the SAME wait as the reports:
        // the grace cap and the poll both hold termination while a sample is still
        // running. The wait window STARTS HERE, at the diagnostic
        // moment, and covers the kill-time `ps` tree sample as well as the samples
        // themselves -- it is not restarted when the first sample starts.
        let reportGraceCapReached = false;
        let pendingSamples = 0;
        let sampleWaitDeadline = process.platform === 'darwin' ? (this.nativeSampleWaitMs > 0 ? performance.now() + this.nativeSampleWaitMs : Infinity) : 0;
        // The kill-time `ps` sample (reused below) is itself awaited by this same
        // grace: until it settles the set of pids to notify is not known.
        const treePromise = processTreeAtKillPromise;
        let treeSettled = !(treePromise && typeof treePromise.then === 'function');
        // Darwin: settled once the tree has resolved AND no sample is pending, or
        // once the diagnostic-anchored window closes. Non-darwin: no sample is ever
        // started, the deadline stays 0 and this is trivially true -- unchanged.
        const samplesSettled = () => (treeSettled && pendingSamples === 0) || performance.now() >= sampleWaitDeadline;
        reportTimer = setTimeout(() => {
          reportGraceCapReached = true;
          if (samplesSettled()) finishTermination();
        }, this.reportGraceMs);
        reportTimer.unref?.();
        // Nothing else waits for Node to finish WRITING the report, so under
        // load a fixed grace can SIGTERM the child mid-write and lose it. Poll the
        // child's own --report-directory and terminate as soon as its complete
        // report is on disk; the grace timer above stays the cap. Never fs.watch:
        // it drops events under load on macOS.
        // Every Node process asked for a report must have written it: the parent
        // here, plus each test-file child the tree sample below signals. Until that
        // sample settles the set of awaited pids is not known, so the poll waits for
        // it too -- otherwise the parent's report could end the grace before the
        // child is signalled, or SIGTERM the child mid-write (a torn report).
        const awaitedReportPids = new Set([child.pid]);
        reportPollTimer = setInterval(() => { /* deadline-exempt: fixed report poll cadence, capped by the reportGraceMs timer above and cleared on every termination path */
          if (reportGraceCapReached && samplesSettled()) { finishTermination(); return; }
          if (!treeSettled) return;
          if (!samplesSettled()) return;
          for (const pid of awaitedReportPids) if (!diagnosticReportWritten(this.fsImpl, reportsDir, pid)) return;
          finishTermination();
        }, REPORT_POLL_INTERVAL_MS);
        reportPollTimer.unref?.();
        // The process that actually hangs is NOT this parent -- `node --test`
        // spawns one test-file child per file (for a bundle, the generated
        // `bundle-entry` stub) and then just waits on it, so the parent's report has
        // an empty JS stack and nothing but pipes and the child handle (verified
        // against the persisted stall reports). The attempt's process
        // group was ALREADY sampled at kill time for the exit-hang evidence
        // (processTreeAtKillPromise, one `ps`), so reuse that promise instead of
        // adding a second scan. The sample is NEVER awaited before the grace timer
        // above, and neither a rejected/empty sample nor a throwing kill can delay
        // or prevent finishTermination: the one observable effect is an extra
        // SIGUSR2 to a direct Node child, and only while this attempt is still
        // inside its diagnostic grace.
        //
        // The notification addresses DIRECT children
        // only (`ppid === child.pid`). Those are the per-file processes `node
        // --test` spawns and inherits NODE_OPTIONS into (so their report lands in
        // this reportsDir), and they are the ones that hang. Deeper descendants
        // are deliberately NOT signalled: a Node grandchild spawned with a
        // scrubbed environment has no report handler armed, and SIGUSR2's default
        // disposition would KILL it instead of diagnosing it.
        // A child stalled past process.exit() cannot write a
        // SIGUSR2 report; a native sample still names what its threads are doing.
        // Best-effort: a missing binary, a refused task_for_pid or a timeout only
        // means no sample file, and never delays termination past the wait bound.
        const startNativeSample = (pid) => {
          // The wait deadline was set at the diagnostic moment and is
          // NEVER (re)set here -- starting a sample only increments the pending
          // count. (startNativeSample is reached only from the tree sample below,
          // which itself never runs once terminationStarted, so a sample can no
          // longer be started after termination began.)
          pendingSamples += 1;
          let settled = false;
          const settle = () => { if (!settled) { settled = true; pendingSamples -= 1; } };
          try {
            const proc = this.execFileImpl(NATIVE_SAMPLE_BIN, [String(pid), '1', '-file', path.join(reportsDir, `sample.${pid}.txt`)],
              { encoding: 'utf8', timeout: this.nativeSampleTimeoutMs }, () => { settle(); /* expected: a failed or timed-out sample just leaves no (or a partial) sample file */ });
            if (proc && typeof proc.on === 'function') proc.on('error', () => { settle(); /* expected: a missing sample binary leaves no sample file */ });
          } catch { /* expected: diagnostics are best-effort; a throwing execFile leaves no sample file */ settle(); }
        };
        if (!treeSettled) {
          treePromise.then((rows) => {
            treeSettled = true;
            if (terminationStarted) return;
            if (!Array.isArray(rows)) return;
            for (const row of rows) {
              // Never re-notify the parent (already signalled above), never a
              // process that is not a direct child, and never a non-Node one:
              // SIGUSR2's default action would kill a non-Node process before the
              // existing group TERM/KILL sequence gets to join it.
              if (!row || row.pid === child.pid) continue;
              if (row.ppid !== child.pid) continue;
              if (!isNodeCommand(row.command)) continue;
              try {
                this.signalPidImpl(row.pid, 'SIGUSR2');
                awaitedReportPids.add(row.pid);
              } catch { /* best-effort: see the comment above */ }
              if (process.platform === 'darwin') startNativeSample(row.pid);
            }
          }, () => { treeSettled = true; /* expected: a rejected sample never affects the termination that follows */ });
        }
      };

      // Snapshot the already-observed native facts EXACTLY ONCE, at
      // the first own-cleanup abort and BEFORE any flag change or signal reaches the
      // child. It reads the EXISTING bounded spool window once (never a new stream
      // parser, unbounded buffer, disk read or process probe) and reuses the SAME pure
      // record loop as the terminal classification, so no exit code has to be invented
      // for a still-live child.
      const capturePreAbortNativeFacts = () => {
        const facts = {
          // The SAME pre-own-abort snapshot also records an
          // ALREADY-ESTABLISHED parse-window overflow -- the existing sticky fact the
          // terminal classifier already turns into a genuine non-infra FAIL. No new
          // limit, buffer, parser or process policy is added; only the fact that
          // already exists at this instant, alongside the prior timeout/stall flags.
          ceiling: Boolean(timedOut || postTestStall || terminalExitStall || outputSpool?.parseTruncated === true),
          failedNames: null,
          quarantinedNames: null,
          skipIdentities: null,
        };
        try {
          const snapshot = outputSpool
            ? classifyRecordFacts({ output: outputSpool.parseText, file, rootDir, quarantineIndex })
            : null;
          if (snapshot) {
            facts.failedNames = new Set(snapshot.failed.map((entry) => entry.test));
            facts.quarantinedNames = new Set(snapshot.quarantined.map((entry) => entry.test));
            facts.skipIdentities = new Set(snapshot.skips.map((entry) => String(entry.id || entry.name || '')));
          }
        } catch {
          // An unreadable/truncated snapshot is NOT proof of a failure that was not
          // observed; the absent identities below simply prove nothing.
        }
        preAbortNativeFacts = facts;
      };

      const terminate = (reason) => {
        if (!child || child.exitCode !== null || child.signalCode !== null) return;
        // Report stderr can re-arm the stall detector during diagnostic grace.
        // Preserve the first ceiling's attribution and termination deadline;
        // own abort and other termination paths must still run immediately.
        if ((reason === 'timeout' || reason === 'post-test-stall') && reportTimer) return;
        // Latch THIS suite's own cleanup abort FIRST -- before any
        // flag change and before any signal -- and snapshot the already-known native
        // facts once. The flags below are MONOTONIC: an earlier genuine deadline is
        // never erased by the later abort, and a deadline reached only AFTER this own
        // abort is DERIVATIVE, never independent failure authority.
        if (reason === 'aborted' && !cleanupCancelledBySuite && suiteCleanupAbortMatches(signal, cleanupAbortContext)) {
          cleanupCancelledBySuite = true;
          capturePreAbortNativeFacts();
        }
        const derivativeReason = cleanupCancelledBySuite && reason !== 'aborted';
        if (reason === 'aborted') cancelled = true;
        if (reason === 'timeout' && !derivativeReason) timedOut = true;
        if (reason === 'terminal-exit-stall' && !derivativeReason) terminalExitStall = true;
        if (reason === 'post-test-stall' && !derivativeReason) postTestStall = true;
        clearPostTestStallTimer();
        // A wall-clock kill on one of these three reasons means we
        // are about to judge "seconds elapsed" as a stall -- sample the CPU the
        // group actually received FIRST (before any signal reaches it), so the
        // attribution step can tell starvation apart from a real hang.
        if (reason === 'timeout' || reason === 'post-test-stall' || reason === 'terminal-exit-stall') {
          killBudgetMs = reason === 'timeout' ? processTimeoutMs
            : reason === 'post-test-stall' ? postTestStallGraceMs
              : this.terminalExitGraceMs;
          cpuSecondsAtKillPromise = processGroupCpuSeconds(child.pid, { execFile: this.execFileImpl });
          processTreeAtKillPromise = sampleProcessGroupTree(child.pid, { execFile: this.execFileImpl });
          // And how idle the host was at that same instant. A low-CPU kill
          // with NOBODY else competing is a hang, not starvation -- see the
          // `starved` computation below.
          idleAtKillPromise = this.sampleIdleCoresImpl({ sampleMs: 500 });
          loadavg1AtKill = this.loadavgImpl()[0] || 0;
        }
        // Snapshot the decision-time TAP text ONCE, here, before
        // scheduleDiagnosticThenTerminate() sends SIGUSR2/SIGTERM. It reads the
        // EXISTING bounded spool window once (the SAME accessor capturePreAbortNativeFacts
        // uses above -- never a new stream parser or unbounded buffer). Only the
        // stall/timeout reasons reach this branch; every other reason leaves it null.
        if ((reason === 'timeout' || reason === 'post-test-stall') && decisionOutput === null) {
          try { decisionOutput = outputSpool ? outputSpool.parseText : null; }
          catch { decisionOutput = null; /* expected: an unreadable spool falls back to classifying the final output, exactly as before */ }
        }
        if (reason === 'timeout' || reason === 'post-test-stall') scheduleDiagnosticThenTerminate();
        else finishTermination();
      };

      const append = (kind, chunk) => {
        const value = chunk.toString();
        try { outputSpool.append(kind, chunk); }
        catch (error) { spawnError = error; terminate('output-error'); return; }
        outputBytes = outputSpool.bytes;
        if (outputBytes > this.maxOutputBytes) {
          spawnError = new Error('test output exceeded byte limit'); terminate('output-limit'); return;
        }
        lastProgressAt = this._at();
        if (!terminalSummarySeen && hasCompleteTapSummary(outputSpool.summaryTail)) {
          terminalSummarySeen = true;
          clearPostTestStallTimer();
          armProcessTimeout('terminal-exit-stall', this.terminalExitGraceMs);
          sampleCpuAtGraceArm(); // see cpuSecondsAtGraceArmPromise
          return;
        }
        // Parsing the FULL accumulated `stdout` on
        // every chunk (the original approach) is O(total output) per chunk, i.e.
        // O(n^2) over a chatty file -- `tapRecordSeen` is a one-way boolean latch,
        // cheaply tested against only the INCOMING chunk (a multi-line chunk is
        // still fully scanned by the `/m` flag, just once, not re-scanned on every
        // later chunk). classifyAttempt() below still does the one real, precise
        // parseTapRecords() call -- once per attempt, on the final output.
        if (!tapRecordSeen && kind === 'stdout' && TAP_RECORD_HINT.test(value)) tapRecordSeen = true;
        // Any output re-arms the post-test-stall timer; it only actually
        // fires once the effective grace (tier-aware -- see
        // effectivePostTestStallGraceMs) passes with NO further output AND at
        // least one TAP record already seen (a file with zero records yet is
        // still starting up, not stalled post-test).
        if (!terminalSummarySeen && tapRecordSeen) {
          clearPostTestStallTimer();
          postTestStallTimer = setTimeout(() => terminate('post-test-stall'), postTestStallGraceMs);
          postTestStallTimer.unref?.();
          sampleCpuAtGraceArm(); // see cpuSecondsAtGraceArmPromise
        }
      };

      try {
        try {
          child = this.spawnImpl(process.execPath, args, {
            cwd: rootDir,
            env: { ...fixture.env, NODE_OPTIONS: withReportOnSignal(fixture.env.NODE_OPTIONS, reportsDir) },
            stdio: ['ignore', 'pipe', 'pipe'],
            detached: process.platform !== 'win32',
          });
        } catch (error) {
          // A SYNCHRONOUS spawn throw never returned a child at all, so the
          // ordinary receipt/error path below (spawnErrorCode, no supervision, no
          // close join) is exactly what it already was.
          spawnError = error;
        }
        if (child) {
          // This attempt's OWN error/close fence is
          // installed the MOMENT the returned child exists -- BEFORE
          // registry.markSpawned, onStarted and any abort replay. A recorded `error`
          // is only ever a FAILURE fact (`spawnError`); the real `close` ALONE
          // resolves the join, so a recorded error can never release the lease or
          // stop supervising a child that is still alive. (Node emits `close` after
          // `error`, including for a child that never really spawned, so this join
          // always completes.)
          const nativeClose = new Promise((resolve) => {
            child.once('close', (code, sig) => { exitCode = code; exitSignal = sig; resolve(); });
            // `on`, never `once` -- an error is NONTERMINAL. The first failure
            // fact is kept (`if (!spawnError)`) and this observer stays attached
            // through the REAL close, so a later error on the same live child is
            // still observed instead of detaching the observer (and then, with no
            // listener left on the emitter, being thrown out of it) before the join.
            child.on('error', (error) => { if (!spawnError) spawnError = error; });
          });
          try {
            // Streams are attached BEFORE the startup callouts so the existing
            // recording (and the TAP tail) keeps running while the attempt awaits
            // the real close, and no piped stream is left undrained if a callout
            // throws. The close observer above is never removed before the join.
            child.stdout?.on('data', (chunk) => append('stdout', chunk));
            child.stderr?.on('data', (chunk) => append('stderr', chunk));
            registry.markSpawned(childId, child.pid, { pgid: process.platform !== 'win32' ? child.pid : null, detached: process.platform !== 'win32' });
            onStarted?.(bundleLabel);
            // This tick writes nothing to disk (keeping file events low) --
            // liveness is the stdout pipe (append() below bumps lastProgressAt on
            // every chunk) plus this in-memory detail; registry.heartbeat() only
            // updates its in-memory row (children.json is rewritten on
            // register/markSpawned/finish, not per beat). Pre-existing timer
            // (setInterval#1, unchanged ordinal), not a new one.
            heartbeatTimer = setInterval(() => {
              const detail = { outputBytes, lastProgressAt };
              registry.heartbeat(childId, detail);
              this.onHeartbeat({ childId, ...detail });
            }, this.heartbeatIntervalMs);
            heartbeatTimer.unref?.();
            if (processTimeoutMs > 0) armProcessTimeout('timeout', processTimeoutMs);
            if (signal) {
              abortHandler = () => terminate('aborted');
              signal.addEventListener('abort', abortHandler, { once: true });
              if (signal.aborted) abortHandler();
            }
          } catch (error) {
            // A post-spawn startup callout threw. The FIRST failure facts survive (a
            // later secondary cleanup failure can never replace them) and the live
            // child stays owned: the EXISTING TERM->escalation policy retires it and
            // the join below still awaits its real close BEFORE the owned timers are
            // cleared and the lease is released.
            if (!spawnError) spawnError = error;
            if (child.exitCode === null && child.signalCode === null) finishTermination();
          }
          await nativeClose;
        }
      } finally {
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
        if (postTestStallTimer) clearTimeout(postTestStallTimer);
        if (reportTimer) clearTimeout(reportTimer);
        if (reportPollTimer) { clearInterval(reportPollTimer); reportPollTimer = null; }
        if (signal && abortHandler) signal.removeEventListener('abort', abortHandler);
      }

      const endLoadavg1 = os.loadavg()[0];
      const hostLoad = {
        startLoadavg1,
        endLoadavg1,
        availableParallelism: os.availableParallelism(),
      };
      // Resolve the CPU-at-kill sample (started, if at all, inside
      // terminate() before any signal) now that the child has fully exited -- there
      // is always at least reportGraceMs/cancelGraceMs of real wall time between
      // that sample starting and this point, so the async `ps` scan is done.
      const cpuSecondsAtKill = cpuSecondsAtKillPromise ? await cpuSecondsAtKillPromise : -1;
      // The CPU the group received DURING the budget that actually fired.
      // `timeout` keeps the cumulative-since-spawn reading against
      // processTimeoutMs (same clock, as before); the two grace reasons compare
      // the delta across their (short) grace window instead of a whole file's
      // CPU against a fraction of it, which could essentially never be starved.
      const cpuSecondsAtGraceArm = cpuSecondsAtGraceArmPromise ? await cpuSecondsAtGraceArmPromise : -1;
      const graceWindowKill = postTestStall || terminalExitStall;
      const cpuSecondsInBudget = graceWindowKill && cpuSecondsAtGraceArm >= 0 && cpuSecondsAtKill >= 0
        ? Math.max(0, cpuSecondsAtKill - cpuSecondsAtGraceArm)
        : cpuSecondsAtKill;
      // -1 (never sampled) is not "0 idle" -- an attempt that was not killed
      // at a ceiling has no idle reading and is never starved anyway.
      const idleCoresAtKill = idleAtKillPromise ? Math.round((await idleAtKillPromise) * 10) / 10 : -1;
      const killedAtCeiling = timedOut || postTestStall || terminalExitStall;
      // Starvation needs BOTH halves --
      // the child got almost none of the budget's CPU AND the host was too busy
      // to give it any. Without the second half every hung process (a lock, a
      // never-resolving promise, a dead socket -- all ~0 CPU) read as starved on
      // a completely idle host, and the adapter silently converted its FLAKY to
      // PASS with a ledger row excluded from the recurrence report.
      const starved = isStarved({
        killedAtCeiling,
        cpuSecondsInBudget,
        killBudgetMs,
        idleCoresAtKill,
        loadavg1AtKill,
        availableParallelism: os.availableParallelism(),
        cpuShare: this.starvedCpuShare,
        minIdleCores: this.starvedRerunIdleCores,
      });
      // The run root (the child's cwd) vanishing mid-suite is an infrastructure
      // fact the receipt must carry; a spawn error's code names how it surfaced.
      const rootExists = fs.existsSync(rootDir);
      const spawnErrorCode = spawnError ? (spawnError.code || 'UNKNOWN') : null;
      const processTreeAtKill = processTreeAtKillPromise ? await processTreeAtKillPromise : [];
      const diagnosticReports = persistDiagnosticReports({ tempDir: reportsDir, persistentDir, recordedDir, fsImpl: this.fsImpl });
      const captured = outputSpool.close();
      stdout = captured.stdout;
      stderr = captured.stderr;
      const output = captured.parseText;
      // A bundle child's TAP output nests each member one level deep (via
      // describe()) -- classifyAttempt's single-file semantics (parseTapRecords
      // matches ANY depth) would misattribute a member's own subtests as this
      // "file"'s tests. Bundle attempts are classified separately below, by the
      // caller (runSuite's bundle handling), using parseBundleMembers.
      const classified = isBundle
        ? { verdict: null, records: [], skips: [], failed: [], quarantined: [], exitHang: false }
        : classifyAttempt({
          mode,
          output,
          exitCode,
          error: spawnError || (captured.parseTruncated ? new Error('test output exceeded bounded parse window') : null) || (outputBytes > this.maxOutputBytes ? new Error('test output exceeded byte limit') : null),
          timedOut,
          postTestStall,
          terminalExitStall,
          file,
          rootDir,
          quarantineIndex,
          // Decision-time TAP text for the exitHang judgment; null
          // unless a post-test stall / timeout decided this attempt (see terminate()).
          decisionOutput,
        });
      const bundleError = spawnError || (captured.parseTruncated ? new Error('test output exceeded bounded parse window') : null) || (outputBytes > this.maxOutputBytes ? new Error('test output exceeded byte limit') : null);
      let bundleMembers = isBundle ? parseBundleMembers(output) : null;
      let bundleMemberCompletionAuthority = [];
      // The wrapper row is only meaningful for an attempt whose OWN native close was
      // abnormal (nonzero exit code or a real signal). A clean exit that also carries a
      // failed wrapper row is inconsistent and gets no suffix allowance at all.
      const bundleAbnormalCompletion = isBundle
        && ((Number.isInteger(exitCode) && exitCode !== 0) || (typeof exitSignal === 'string' && exitSignal.length > 0));
      if (isBundle && captured.outputPath) {
        try {
          // Stream and hash the persisted artifact so the larger disk proof does
          // not expand the launcher's bounded in-memory output window.
          const diskRecords = await readBundleMemberCompletionEvidence(
            this.fsImpl, captured.outputPath, fileSpec.bundle.files, outputBytes, captured.outputDigest,
            // The EXACT stub this attempt spawned (writeBundleStub above; `file` is never
            // reassigned after it), and only under a source-observed abnormal completion.
            bundleAbnormalCompletion ? file : null,
          );
          if (diskRecords) {
            const memoryByName = new Map(bundleMembers.map((member) => [member.name, member]));
            bundleMembers = diskRecords.map((record) => ({
              ...memoryByName.get(record.name),
              id: record.id,
              name: record.name,
              ok: record.ok,
              failed: memoryByName.get(record.name)?.failed || [],
              blockText: memoryByName.get(record.name)?.blockText || '',
            }));
            bundleMemberCompletionAuthority = diskRecords.map((record) => record.name);
          }
        } catch {
          // Missing/unreadable artifacts cannot establish member completion.
        }
      }
      // A bundle's exit code is nonzero whenever ANY member's test fails (normal,
      // attributable) -- only a MISSING/incomplete TAP summary or a member-count
      // mismatch (crash mid-run, signal, timeout) means the plan itself is not
      // trustworthy and every member must be re-queued as a single.
      const bundleCleanupFailure = isBundle && (exitCode === 86 || terminalExitStall || /TEST_BUNDLE_CLEANUP_FAILED/.test(output));
      const bundlePlanValid = isBundle
        && !bundleCleanupFailure && !timedOut && !postTestStall && !cancelled && !bundleError
        && hasCompleteTapSummary(output)
        && bundleMemberCompletionAuthority.length === fileSpec.bundle.files.length
        && bundleMembers.length === fileSpec.bundle.files.length;
      const finishedAt = this._at();
      const schedulerWaiter = getSchedulerReleaseWaiter(lease);
      if (typeof schedulerWaiter === 'function' && Number.isFinite(originalHardDeadlineMs)) {
        let cleanupController = null;
        let cleanupCallerAbortHandler = null;
        let cleanupTimer = null;
        cleanupReleaseDisposer = () => {
          if (cleanupTimer !== null) {
            try { clearTimeout(cleanupTimer); } catch { /* contained cleanup */ }
            if (timeoutTimer === cleanupTimer) timeoutTimer = null;
            cleanupTimer = null;
          }
          if (signal && cleanupCallerAbortHandler) {
            const handler = cleanupCallerAbortHandler;
            cleanupCallerAbortHandler = null;
            try { signal.removeEventListener('abort', handler); } catch {
              try { NATIVE_REMOVE_EVENT_LISTENER?.call(signal, 'abort', handler); } catch { /* contained cleanup */ }
            }
          }
          try { if (cleanupController && !cleanupController.signal.aborted) cleanupController.abort(); } catch { /* contained cleanup */ }
        };
        try {
          cleanupController = new AbortController();
          if (signal) {
            cleanupCallerAbortHandler = () => cleanupController.abort();
            signal.addEventListener('abort', cleanupCallerAbortHandler, { once: true });
            if (signal.aborted) cleanupController.abort();
          }
          const now = performance.now();
          if (typeof now !== 'number' || !Number.isFinite(now)) throw new Error('cleanup clock unavailable');
          const remainingMs = originalHardDeadlineMs - now;
          if (remainingMs > 0) {
            armProcessTimeout('release-cleanup', remainingMs, {
              cleanupController,
              onArmed: (timer) => { cleanupTimer = timer; },
            });
          } else {
            cleanupController.abort();
          }
          // Mark the one normal release attempt before invoking the
          // known scheduler capability or awaiting its native proof.
          releaseAttempted = true;
          const rawReceipt = await schedulerWaiter({ deadlineMs: originalHardDeadlineMs, signal: cleanupController.signal });
          releaseReceipt = normalizeReleaseReceipt(() => rawReceipt, lease.leaseId);
        } catch {
          if (!releaseAttempted) {
            // Setup failure leaves the normal capability unused; preserve the old
            // single synchronous cleanup path rather than wait without ownership.
            disposeCleanupReleaseWait();
            releaseAttempted = true;
            releaseReceipt = normalizeReleaseReceipt(() => lease.release(), lease.leaseId);
          } else {
            releaseReceipt = { ok: false, retryable: true, leaseId: lease.leaseId };
          }
        } finally {
          disposeCleanupReleaseWait();
        }
      } else {
        // No genuine scheduler capability or no eligible original timer means
        // the legacy synchronous release path remains exactly the same.
        releaseAttempted = true;
        releaseReceipt = normalizeReleaseReceipt(() => lease.release(), lease.leaseId);
      }
      // Notify the suite exactly ONCE per attempt, only AFTER the child's
      // real close was joined and only for a non-literal success -- a refused, thrown
      // or unreadable release. The raw secondary never travels with the notification.
      if (releaseReceipt.ok !== true) notifyReleaseFailure();
      const fixtureReceipt = fixture.cleanup();
      const cleanup = {
        ok: releaseReceipt.ok === true && fixtureReceipt.ok === true,
        terminal: true,
        lease: releaseReceipt,
        fixture: fixtureReceipt,
      };
      registry.finish(childId, {
        exitCode,
        signal: exitSignal,
        timedOut,
        cancelled,
        terminalExitStall,
        postTestStall,
        exitHang: classified.exitHang,
        starved,
        cleanup,
      });
      const receipt = {
        attempt,
        verdict: classified.verdict,
        startedAt,
        finishedAt,
        durationMs: Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)),
        fileTimeoutMs,
        processTimeoutMs,
        exitCode,
        signal: exitSignal,
        timedOut,
        cancelled,
        terminalExitStall,
        postTestStall,
        exitHang: classified.exitHang,
        // Starved is a CLASSIFICATION on top of the existing FAIL
        // verdict (like exitHang) -- cpuSecondsAtKill/budgetMs are -1/null unless
        // this attempt was actually killed at a wall-clock ceiling.
        starved,
        cpuSecondsAtKill,
        // Two evidence fields -- the CPU reading the grace window
        // is measured from, and the idle sample that corroborated (or refused)
        // the starved attribution.
        cpuSecondsAtGraceArm,
        idleCoresAtKill,
        budgetMs: killBudgetMs,
        diagnosticReports,
        processTreeAtKill,
        hostLoad,
        outputBytes,
        outputPath: captured.outputPath,
        outputDigest: captured.outputDigest,
        outputTruncated: captured.parseTruncated || outputBytes > this.maxOutputBytes,
        bundleMemberCompletionAuthority,
        tapAttribution: isBundle ? classifyHarnessAttribution(output) : classified.tapAttribution,
        terminalSummaryComplete: isBundle ? hasCompleteTapSummary(output) : classified.terminalSummaryComplete,
        failureOutput: failureBlocksFromTap(output),
        stdout,
        stderr,
        records: classified.records,
        skips: classified.skips,
        failed: classified.failed,
        quarantined: classified.quarantined,
        cleanup,
        bundleMembers,
        bundlePlanValid,
        bundleCleanupFailure,
        resources: { leaseId: lease.leaseId, resources: [...lease.resources], ports: [...lease.ports], reservation: lease.resource, queueWaitMs: lease.queueWaitMs },
        inFlightAtStart,
        hostLoad1m,
        hostIdleCores,
        foreignTestProcs,
        brokerSlots,
        spawnErrorCode,
        rootExists,
      };
      receipt.cause = attemptCause(receipt);
      // Instrumentation only: a silent non-zero attempt --
      // no TAP plan at all AND no stderr to explain it -- is a shape a flaky file takes
      // (attempt 1 exits non-zero,
      // `tapAttribution: 'no-plan'`, empty stderr, attempt 2 green). The
      // receipt already carries the file label (`bundleLabel`, the same string the
      // registry and cache use), the attempt number, exitCode, signal, durationMs and
      // the child's own stderr, so nothing new is recorded here: this is one line on
      // the runner's stderr (the gate's `2>&1` phase log), never a verdict, exit code,
      // receipt field or crash-policy change. The tripwire preload is what carries the
      // real attribution; this line makes the launcher's own attempt view explicit.
      if (receipt.tapAttribution === 'no-plan' && !String(receipt.stderr || '').trim()) {
        process.stderr.write(`[launcher] silent-exit file=${bundleLabel} attempt=${receipt.attempt} exit=${receipt.exitCode} signal=${receipt.signal || 'none'} durationMs=${receipt.durationMs}\n`);
      }
      // This receipt's cancellation is recorded as an OWNED cleanup
      // cancellation ONLY when it was this suite's own reason that retired the child.
      // The real native exit/signal/output facts above are never erased, and the
      // receipt is never reclassified here.
      if (cleanupCancelledBySuite && cleanupAbortContext) {
        // This attempt is an OWNED cleanup cancellation ONLY when no
        // positively independent pre-abort failure/policy fact survived the final
        // classification. A genuine earlier native/release-policy failure keeps its
        // own adjudicated row (public native facts are never rewritten); a body whose
        // only failure is this suite's own cancellation is the derivative one.
        const independent = hasIndependentPreAbortFailure(preAbortNativeFacts, {
          classified,
          mode,
          expectedSkips: fileSpec.expectedSkips || [],
        });
        if (!independent) {
          try { cleanupAbortContext.cancelledAttempts.add(receipt); } catch { /* contained */ }
        }
      }
      return receipt;
    } finally {
      disposeCleanupReleaseWait();
      if (outputSpool) {
        try { outputSpool.close(); } catch { reportOutputArtifactCloseFailure(); }
      }
      // The fallback release is steered by the EXPLICIT attempt fact, so a
      // falsy/malformed normal-path receipt is never requested a second time, and it
      // is fully contained -- a failing secondary cleanup can never replace the
      // genuine escaping original (frozen, null, undefined or 0).
      if (!releaseAttempted) {
        releaseAttempted = true;
        try {
          const fallbackReceipt = normalizeReleaseReceipt(() => lease.release(), lease.leaseId);
          // The FALLBACK path notifies the suite by the same rule -- once,
          // for a non-literal success, contained, so a failing secondary cleanup can
          // never replace the genuine escaping original (frozen, null, undefined, 0).
          if (fallbackReceipt.ok !== true) notifyReleaseFailure();
        } catch {
          // Contained: the primary outcome (escaped original or returned receipt)
          // is already decided and is never replaced by a cleanup failure here.
          notifyReleaseFailure();
        }
      }
    }
  }

  // Fixed, bounded sleep used ONLY to pace the idle-core poll
  // below -- never an armed deadline or a resume/recovery wait; the ceiling on
  // total wait time is starvedRerunWaitMs, enforced in the caller's loop, not here.
  _sleep(ms) {
    if (this.sleepImpl) return Promise.resolve(this.sleepImpl(ms));
    return new Promise((resolve) => {
      // Deliberately NOT unref'd: this timer may be the only live handle while the
      // suite waits to rerun a starved file, and an unref'd one lets the event loop
      // drain so the process exits 0 mid-run, swallowing every pending verdict.
      setTimeout(resolve, ms); /* deadline-exempt: fixed poll cadence bounded by the caller's own starvedRerunWaitMs ceiling, not a resume/recovery deadline */
    });
  }

  // The ONE completion boundary. The suite's internal row observer
  // runs FIRST (so a genuinely completed row is retained even if the user progress
  // callback throws), and a throwing user notification discards ONLY that row's
  // pending cache intent -- the native row itself is already retained.
  _completeRow(options, row) {
    if (!Object.hasOwn(row, 'cacheDecision')) row.cacheDecision = this.noCache ? 'disabled'
      : options.bundleSpec ? 'bundle' : 'unknown';
    if (typeof options.onCompletedRow === 'function') {
      try { options.onCompletedRow(row); } catch { /* contained: an internal observer never replaces the row */ }
    }
    try {
      this.onFileComplete(row);
    } catch (error) {
      pendingCacheRecords.delete(row);
      throw error;
    }
  }
// @a4-epilogue-begin
}, {
  proto: [
    'effectivePostTestStallGraceMs', '_at', '_cachedForeignTestProcs', '_cachedIdleCores', '_runAttempt',
    '_sleep', '_completeRow',
  ],
  static: [],
  after: { proto: [], static: [] },
});
}; // @a4-epilogue-end
