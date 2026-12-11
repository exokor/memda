'use strict';

const { createLegacyFinalizationProjection } = require('../../runtime/finalization-result');

// Extracted verbatim from coding-orchestrator.js's
// `runAgentLoopInternal` — this was the inline `finalizeLegacyExchange`
// closure ("Everything below this closure is legacy completion/finalization
// policy. The exported runAgentExchange seam returns before invoking it so a
// durable goal controller receives provider/tool facts, never a terminal
// verdict."). It is not called synchronously inside the loop function: it is
// handed by reference to `attachAgentExchangeLifecycle` and invoked later,
// asynchronously, by whoever calls the exchange's finalize hook — possibly
// after `runAgentLoopInternal` has already returned. The original closure
// captured every one of these names directly from the enclosing function's
// scope; since this module can no longer close over them, the call site in
// coding-orchestrator.js builds a fresh `ctx` object (at the moment finalize
// actually runs, matching the original closure's late-binding semantics) and
// passes it in. No local was renamed and no statement was reordered — every
// bare reference to one of the names below became `ctx.<name>` (or, for
// object-literal shorthand, `<name>: ctx.<name>`) via an AST-based codemod,
// nothing else changed.
//
// Threaded ctx surface (99 names, alphabetical):
//   AbortSignal, ArtifactClass, COMPLETION_AUDIT_EVENT,
//   VERIFICATION_APPLICABILITY_EVENT, _isPathSafeRelative,
//   _truncateFailureDetail, artifactObservations, artifactProvenanceEnabled,
//   auditCompletion, bestEffortTelemetry, buildArtifactManifestFromClassification,
//   cleanupEventSpine, codingMaxTokens, collectRunArtifactClassification,
//   completionAuditRedrives, completionEvidenceLedger, completionRequirements,
//   contentToText, createApplicabilityTelemetry, createInitialLlmParams,
//   currentTodos, deadline, decideVerificationApplicability,
//   deferredFailureTurn, deriveExternalActionLedger, deriveRunOutcome,
//   emitProgress, errorSink, eventSpine, explicitProvider,
//   externalTranscriptMessages, falseCompletePrevented, finalAnswerAuthor,
//   finalAnswerDelivered, finalAnswerHarnessAppended, finalAnswerHarnessReason,
//   finalAnswerSolicited, finalOutput, flushRunMetrics, getGitDiffForFiles,
//   groundingSessionKey, hasUnfinishedTodos, instructionService,
//   interactiveRun, isGitRepository, isProviderFailureRecoverableByCli,
//   lastAssistantText, lastCompletionAudit, llm, loadCodingPromptText, log,
//   loopOutcome, messages, model, modelId, noProgressRedriveTotal, opts,
//   parseObjectiveContract, path, permissionService, preRunFileBaseline,
//   processor, produceArtifactChecks, prompt, recordCodingProviderFailure,
//   recordSessionChangedFiles, redriveEconomicsEnabled, redriveTotal,
//   redriveUnadjudicable, requestedArtifactPaths, requestedTools,
//   resolvedCwd, runCliFallback, runProductionProjectVerification,
//   runtimeMode, settleDeferredTerminalLifecycleOnce,
//   shouldAutoFallbackToCli, shutdownPostEditMiddlewareOnce, sid,
//   streamErrors, streamFailureKind, streamModel, streamProviderError,
//   streamStatus, streamStopReason, successfulEditTargets, summarizeCoverage,
//   systemPrompt, toolCallHistory, totalCostUsd, totalInput, totalOutput,
//   transcript, transcriptUsageFields, turnEngine, turnEnvelopeUuid, turns,
//   validateArtifactManifestFiles, workingSetBrain.
//
// Eight of these are MUTATED by this phase (`streamStatus`, `finalOutput`,
// `lastAssistantText`, `finalAnswerAuthor`, `finalAnswerDelivered`,
// `finalAnswerHarnessAppended`, `finalAnswerHarnessReason`,
// `finalAnswerSolicited`). Because every read/write here goes through
// `ctx.<name>` rather than a shadowed local, the mutations land directly on
// the shared `ctx` object; the call site copies `ctx.<name>` back onto its
// own `let`s immediately after this call so the sibling `release` closure —
// which still closes over the ORIGINAL variables, not `ctx` — keeps seeing
// the exact same live value it always did (this matters concretely for
// `streamStatus`, which `release` reads after `finalize()` settles).
async function finalizeLegacyExchangePhase(ctx) {

    await solicitPostLoopWrapup(ctx);

    // The loop-stop-reason
    // vocabulary here splits into GENUINE hard caps (a turn/time/token budget
    // ran out — a resource-exhaustion story) and loop-MECHANISM reasons
    // (this run's own doom-loop breakers: no_progress_guard,
    // no_progress_redrive). The split feeds the explicit stop-reason
    // precedence below (finalization blocker > genuine cap > mechanism
    // reason) and the "clean gates ⇒ success" check further down. This
    // deliberately replaces the single `capStopReasons` literal that
    // tests/coding-stop-reason-coverage.test.js's extractor parsed — that
    // test is updated in the SAME change to parse both literals below.
    const genuineCapStopReasons = new Set(['max_turns', 'deadline', 'deadline_wrapup', 'step_ceiling', 'timeout', 'output_cap']);
    const mechanismStopReasons = new Set(['no_progress_guard', 'no_progress_redrive']);
    let stoppedEarlyReason = '';
    // A bounded but otherwise healthy run that exhausts its turn/time
    // budget needs user attention, and so does `no_progress_guard`/
    // `no_progress_redrive`, which self-tag streamStatus='error' (line ~4568)
    // even though nothing about them is a stronger classification than this
    // notice — the user just received a raw JSON blob with no next action.
    // Compute stoppedEarlyReason unconditionally so any of these known,
    // self-diagnosed stop reasons produces the notice below. Only widen
    // `streamStatus` away from 'error' when it was not ALREADY 'error' for
    // this stop reason — a genuine engine/provider failure (streamStatus set
    // to 'error' by a path that does NOT go through genuineCapStopReasons/
    // mechanismStopReasons, e.g. `turn_error`) keeps the established
    // exitCode=-1 contract untouched.
    const loopStopReasonIsGenuineCap = genuineCapStopReasons.has(ctx.loopOutcome.stopReason);
    const loopStopReasonIsMechanism = mechanismStopReasons.has(ctx.loopOutcome.stopReason);
    stoppedEarlyReason = (loopStopReasonIsGenuineCap || loopStopReasonIsMechanism) ? ctx.loopOutcome.stopReason : '';
    // The substring fallback below is a NET, not a list: it catches any stop
    // reason merely *containing* deadline/timeout/budget. On an error run that
    // net also lands on genuine provider failures — `retry_budget_exhausted`
    // (see stopForTurnError) contains "budget" — and populating `stoppedEarly`
    // for one makes CTM render a dead provider as "Stopped early — needs you"
    // instead of "Run interrupted", while the return object simultaneously
    // claims status:'error'/exitCode:-1. Two contradictory stories about the
    // same turn is the exact failure both the turn-failure-truth and
    // completion-audit designs exist to stop. The explicit cap/mechanism sets
    // above stay unconditional, so the intent is untouched: the
    // self-tagged-error reasons it cared about (`no_progress_guard`,
    // `no_progress_redrive`) are still covered, as are deadline/timeout.
    if (!stoppedEarlyReason && ctx.streamStatus !== 'error'
        && /(?:deadline|timeout|budget)/i.test(String(ctx.loopOutcome.stopReason || ''))) {
      stoppedEarlyReason = ctx.loopOutcome.stopReason;
    }
    // Snapshot the pre-widen status. If finalization later
    // reports clean gates (no blocker) while the ONLY reason we're here is a
    // bare loop-mechanism counter (no genuine cap in the mix), the run is
    // reverted to this healthy status and delivered as success — see "clean
    // gates ⇒ success" below. A genuine cap or a real finalization blocker
    // never reverts.
    const streamStatusBeforeStopWidening = ctx.streamStatus;
    if (stoppedEarlyReason && ctx.streamStatus !== 'error') ctx.streamStatus = 'stopped_early';

    if (ctx.streamStatus === 'error') {
      const errorText = ctx.streamErrors.join('\n');
      // Only a provider-iterator failure may affect provider health. Local
      // transcript/snapshot/tool failures can share transport-looking text or
      // codes (for example "fetch failed") without saying anything about the
      // provider connection.
      if (ctx.streamProviderError) {
        ctx.recordCodingProviderFailure(ctx.streamProviderError, {
          provider: ctx.llm,
          model: ctx.modelId,
          source: 'coding-agent-stream',
        });
      }
      if (ctx.shouldAutoFallbackToCli({ opts: ctx.opts, explicitProvider: ctx.explicitProvider, requestedTools: ctx.requestedTools, brain: ctx.opts.brain || null, fromProvider: ctx.llm.type || '' }) && ctx.isProviderFailureRecoverableByCli(ctx.streamProviderError)) {
        await ctx.settleDeferredTerminalLifecycleOnce(
          () => ctx.processor.settleDeferredProviderAttempt(ctx.deferredFailureTurn, { outcome: 'fallback' }),
        );
        await ctx.shutdownPostEditMiddlewareOnce();
        ctx.cleanupEventSpine();
        return ctx.runCliFallback(ctx.prompt, ctx.opts, {
          sid: ctx.sid,
          cwd: ctx.resolvedCwd,
          reason: errorText,
          fromProvider: ctx.llm.type || '',
          model: ctx.model,
          runtimeMode: ctx.runtimeMode,
        });
      }
    }

    let deferredFailureHandled = false;
    if (ctx.streamStatus === 'error' && ctx.deferredFailureTurn) {
      deferredFailureHandled = await ctx.settleDeferredTerminalLifecycleOnce(
        () => ctx.processor.finalizeDeferredProviderFailure(ctx.deferredFailureTurn),
      );
    }

    // A deferred turn owns its complete terminal lifecycle when
    // finalizeDeferredProviderFailure actually wrote the durable error
    // projection. It DECLINES (returns false) both when there was no
    // deferredFailureTurn to settle and — critically — when a
    // deferredFailureTurn exists but carries no providerError (its own
    // `if (!turn?.providerError) return false` guard in stream-processor.js).
    // That second case used to fall through both branches here and write
    // NEITHER frame (a null-providerError failure produced
    // zero durable error record). Gate on the actual outcome, not merely on
    // whether a deferredFailureTurn was present, so exactly one error part
    // lands for every streamStatus==='error' turn.
    // Gate refinement (coding-step-retry-resilience regression): a PARTIAL
    // deferred lifecycle (finalize returned false because e.g. runtime_turn
    // projection is still failing) may nevertheless have landed the durable
    // 'error' projection — re-emitting here would duplicate it (the exact
    // case the comment protected). Ask the processor about the
    // error projection specifically; the null-providerError case still
    // falls through (finalize declines with no progress entry at all).
    const deferredErrorProjected = deferredFailureHandled
      || (ctx.deferredFailureTurn && ctx.processor?.deferredErrorProjectionCompleted?.(ctx.deferredFailureTurn) === true);
    if (ctx.streamStatus === 'error' && !deferredErrorProjected && ctx.transcript?.appendPart) {
      try {
        await ctx.transcript.appendPart({
          sessionId: ctx.sid,
          cwd: ctx.resolvedCwd,
          partType: 'error',
          data: ctx.streamProviderError
            // Classified provider failure: surface the friendly, actionable message
            // (parity with the chat path) instead of a raw "fetch failed". Raw text
            // is retained in `errors` for debugging.
            ? {
              message: ctx.streamProviderError.userMessage,
              providerError: ctx.streamProviderError,
              errors: ctx.streamErrors,
              failureKind: ctx.streamFailureKind,
              detail: ctx._truncateFailureDetail(ctx.streamProviderError.userMessage || ctx.streamErrors.join('\n') || ''),
            }
            : {
              errors: ctx.streamErrors,
              failureKind: ctx.streamFailureKind,
              detail: ctx._truncateFailureDetail(ctx.streamErrors.join('\n') || ''),
            },
        });
      } catch (err) {
        // This used to be a silent `catch {}` — a durable-error-part
        // write failure left ZERO trace anywhere. REPORT disposition: never
        // throw (best-effort persistence stays best-effort), but the
        // supervisor's crash-<tag>.log now gets a greppable line.
        console.warn(`[coding-failure] error-part persistence failed: ${err && err.message ? err.message : err}`);
      }
    }
    await ctx.shutdownPostEditMiddlewareOnce();
    // Snapshot whether any model turn ever produced final text BEFORE
    // the finalization block below starts appending its own harness-authored
    // notices (the "_Not verified — no test hook configured._" line, the
    // stopped-early notice, evidence-tier caveats). Those appends make
    // `finalOutput` non-empty even when the model itself never said
    // anything, so `finalAnswerAuthor` must be decided from THIS snapshot,
    // not from re-checking `finalOutput`'s truthiness later.
    const hadModelFinalTextAtLoopEnd = Boolean(String(ctx.finalOutput || '').trim());
    // A run reaching this point with NO model-authored
    // final text — even after the in-loop and post-loop solicitations
    // (above) had their chance — must fail on a deterministic,
    // non-audit-derived reason BEFORE the completion-audit gate below gets a
    // say in the verdict. This flows through the SAME stopped-early
    // machinery every other stop reason uses (stoppedEarlyReason +
    // streamStatus), never a parallel verdict path.
    //
    // Only engages when nothing else already explains the stop
    // (stoppedEarlyReason still empty here — a genuine cap or loop-mechanism
    // reason is already a deterministic, non-audit story and is left alone)
    // and the run isn't already a hard provider/turn error (streamStatus
    // 'error' keeps its own exitCode=-1 contract, untouched).
    const NO_FINAL_ANSWER_REASON = 'no_final_answer';
    if (process.env.MEMDA_ANSWER_OWNERSHIP !== '0'
        && ctx.streamStatus !== 'error'
        && !stoppedEarlyReason
        && !hadModelFinalTextAtLoopEnd) {
      stoppedEarlyReason = NO_FINAL_ANSWER_REASON;
      ctx.streamStatus = 'stopped_early';
    }
    const {
      changedFiles,
      artifacts,
      finalizationFiles,
    } = await ctx.collectRunArtifactClassification({
      cwd: ctx.resolvedCwd,
      baseline: ctx.preRunFileBaseline,
      successfulEditTargets: ctx.successfulEditTargets,
      artifactObservations: ctx.artifactObservations,
      requestedPaths: ctx.requestedArtifactPaths,
      artifactProvenanceEnabled: ctx.artifactProvenanceEnabled,
    });
    let artifactManifest = ctx.buildArtifactManifestFromClassification({
      cwd: ctx.resolvedCwd,
      classification: artifacts,
      changedFiles,
      artifactObservations: ctx.artifactObservations,
      remoteArtifacts: ctx.artifactObservations.filter((artifact) => artifact?.ref),
    });
    artifactManifest = await ctx.produceArtifactChecks({
      cwd: ctx.resolvedCwd,
      workspaceRevision: 0,
      artifactManifest,
      contract: ctx.parseObjectiveContract({
        contractVersion: 1,
        objectiveText: ctx.prompt,
        mode: 'mutation',
        requirements: [{
          text: ctx.prompt, source: 'user', sourceSpan: { start: 0, end: ctx.prompt.length },
          kind: 'deliverable', proofPolicy: 'artifact', status: 'current', supersededBy: null,
        }],
        residualText: [], explicitVerificationCommands: [],
        createdFrom: { sessionId: ctx.sid, runtimeTurnId: String(ctx.opts.runtimeTurnId || ctx.sid), inputId: String(ctx.opts.inputId || ctx.sid) },
      }),
    });
    ctx.validateArtifactManifestFiles(artifactManifest, { cwd: ctx.resolvedCwd });
    const verificationApplicability = ctx.decideVerificationApplicability({ artifactManifest });
    ctx.eventSpine?.emitEvent?.('artifact.classification.completed', {
      version: artifacts.version,
      observed: artifacts.observedFiles.length,
      deliverable: artifacts.deliverableFiles.length,
      scratch: artifacts.scratchFiles.length,
      unknown: artifacts.unknownFiles.length,
      unresolved: artifacts.unresolvedFiles.length,
      conflicts: artifacts.conflicts.length,
      shadow: !ctx.artifactProvenanceEnabled,
      ...(artifacts.fallback === true ? { fallback: true } : {}),
    });
    ctx.eventSpine?.emitEvent?.(ctx.VERIFICATION_APPLICABILITY_EVENT, ctx.createApplicabilityTelemetry(
      verificationApplicability,
      { shadow: !ctx.artifactProvenanceEnabled },
    ));
    ctx.recordSessionChangedFiles(ctx.workingSetBrain, ctx.groundingSessionKey, changedFiles);
    const externalActionLedger = ctx.deriveExternalActionLedger({ toolCalls: ctx.toolCallHistory });
    let runMetricsRecord = null;
    let finalization = null;
    // The audit object that actually decides the run verdict — the one
    // computed fresh below and fed to finalization-service's
    // buildCompletionAuditGate — NOT `lastCompletionAudit` (see the
    // comment a few lines down). Stays null if finalization never runs (e.g.
    // MEMDA_CODING_FINALIZATION_V2=0, or an early error before this block),
    // in which case the result falls back to `lastCompletionAudit` below.
    let decidingCompletionAudit = null;
    if (process.env.MEMDA_CODING_FINALIZATION_V2 !== '0') {
      try {
        const { finalizeRun } = require('../finalization-service');
        const excludedArtifactClasses = new Set([ctx.ArtifactClass.SCRATCH, ctx.ArtifactClass.CACHE]);
        const reviewableFiles = ctx.artifactProvenanceEnabled
          ? artifactManifest.artifacts
            .filter((artifact) => artifact.path && !excludedArtifactClasses.has(artifact.class))
            .map((artifact) => artifact.path)
            .filter(ctx._isPathSafeRelative)
          : finalizationFiles.filter(ctx._isPathSafeRelative);
        const diff = reviewableFiles.length ? await ctx.getGitDiffForFiles(ctx.resolvedCwd, reviewableFiles) : '';
        // Fix: finalization must grade on a freshly computed audit —
        // the final answer text and the complete evidence ledger as they
        // stand right now — never on `lastCompletionAudit`, which is only
        // ever refreshed by auditFinalEditedAnswer's in-loop early-return
        // path and can therefore be stale (or null) by the time the run
        // actually finalizes. The in-loop audit (lastCompletionAudit) still
        // drives re-drive nudges and the soft-accept decision above —
        // unchanged. This is only what finalization grades on.
        const freshCompletionAudit = ctx.completionEvidenceLedger
          ? ctx.auditCompletion(ctx.completionRequirements, ctx.completionEvidenceLedger, {
            finalAnswer: ctx.finalOutput,
            todos: ctx.currentTodos,
          })
          : null;
        decidingCompletionAudit = freshCompletionAudit;
        // Emit exactly one completion_audit journal event on
        // EVERY run that reaches finalization — including when the audit is
        // disabled (freshCompletionAudit null) or found nothing to check
        // (applicable:false) — so "didn't run" is distinguishable from "ran
        // and passed" in the journal, rather than a silent absence of events.
        ctx.eventSpine?.emitEvent?.(ctx.COMPLETION_AUDIT_EVENT, {
          verdict: freshCompletionAudit,
          applicable: freshCompletionAudit ? freshCompletionAudit.applicable : false,
          met: freshCompletionAudit ? freshCompletionAudit.met.length : 0,
          unproven: freshCompletionAudit ? freshCompletionAudit.unproven.length : 0,
          // { requirements, coverageReqs, covered, missing,
          // unknown, truncatedCount } — null when no coverage-kind
          // requirement exists (the common case, and always when the flag
          // or the audit itself is disabled).
          coverage: ctx.summarizeCoverage(freshCompletionAudit),
          falseCompletePrevented: ctx.falseCompletePrevented,
          // { requirements, reason } when a redrive was skipped
          // this run because assessRedriveWinnability found nothing
          // provable — null on every other run (additive field).
          unadjudicable: ctx.redriveUnadjudicable,
        });
        // "repository-tracked source changes" means files inside an
        // actual git repository, not any file the run happened to write —
        // scratch writes into a non-repo cwd (e.g. /tmp/scratch) must not count
        // as adjudication capability.
        const ownsTrackedSourceChanges = ctx.artifactProvenanceEnabled
          ? verificationApplicability.requiredClasses.length > 0 && await ctx.isGitRepository(ctx.resolvedCwd)
          : reviewableFiles.length > 0 && await ctx.isGitRepository(ctx.resolvedCwd);
        // Reads are adjudication capability — thread this run's
        // ledger `read`/`inventory` entry count through (never a second
        // ledger built inside finalization-service.js).
        const readEvidenceCount = ctx.completionEvidenceLedger
          ? ctx.completionEvidenceLedger.entries.filter((entry) => entry.kind === 'read' || entry.kind === 'inventory').length
          : 0;
        // (review remediation): the run-wide `verifiedEvidenceCount`
        // signal used to live here — a raw count of green test_run ledger
        // entries, threaded into finalization-service.js to blanket-rescue
        // every unproven requirement. A code review found this
        // stale-blind: a test that passed on turn 2 kept "affirming" the
        // run through 6 more turns of edits. The replacement — a FRESH
        // authoritative test/build run closing only the specific
        // requirement it matches — is computed entirely inside
        // completion-audit.js's auditCompletion/EvidenceLedger (see
        // isEvidenceFresh there) against `freshCompletionAudit` above, so
        // there is nothing left to compute or thread through here.
        const reviewThreadEnabled = reviewableFiles.length > 0
          && ctx.interactiveRun
          && !ctx.opts.benchmark
          && process.env.MEMDA_CODING_REVIEW_THREAD !== '0'
          && ctx.opts.reviewThread !== false;
        finalization = await finalizeRun({
          cwd: ctx.resolvedCwd,
          changedFiles: reviewableFiles,
          agentOwnedFiles: reviewableFiles,
          diff,
          request: ctx.prompt,
          config: {
            require_changes: false,
            review_thread: reviewThreadEnabled,
            model: ctx.modelId,
            verify: ctx.interactiveRun && ctx.opts.verify !== false,
            verify_hooks: ctx.opts.verifyHooks || ctx.opts.verify_hooks,
            verify_timeout_ms: ctx.opts.verifyTimeoutMs || ctx.opts.verify_timeout_ms,
          },
          auditResult: freshCompletionAudit,
          artifactManifest: ctx.artifactProvenanceEnabled ? artifactManifest : null,
          verificationRunner: ctx.runProductionProjectVerification,
          // Wiring gap: without these two, the ledger-credit
          // rule in finalization-service.js is unreachable in production —
          // findLedgerVerification() bails out immediately when either is
          // null. completionEvidenceLedger is this run's real EvidenceLedger
          // (coding/completion-audit.js, built at the top of
          // runAgentLoopInternal); instructionService is the same instance
          // used to resolve project instructions earlier in this function.
          evidenceLedger: ctx.completionEvidenceLedger,
          instructionService: ctx.instructionService,
          // (one todo door): finalization must gate on the SAME live
          // todo state the loop itself used to decide soft-accept/redrive —
          // never a second, independently re-derived boolean.
          hasUnfinishedTodo: ctx.hasUnfinishedTodos(),
          ownsTrackedSourceChanges,
          readEvidenceCount,
          objectiveContract: ctx.opts.objectiveContract || null,
          externalActionLedger,
          commitPolicy: 'never',
          reviewPolicy: reviewThreadEnabled ? 'always' : 'off',
          reviewThreadProvider: reviewThreadEnabled ? ctx.llm : null,
          reviewThreadModel: ctx.modelId,
          onProgress: ctx.emitProgress,
        });
        const reviewGate = finalization.gates?.find((gate) => gate.name === 'review');
        for (const finding of reviewGate?.evidence?.findings || []) {
          ctx.eventSpine?.emitEvent?.('review.finding', { ...finding, messageId: ctx.loopOutcome.lastResult?.messageId || '' });
        }
        const verificationGate = finalization.verification;
        if (reviewableFiles.length && verificationGate) {
          ctx.eventSpine?.emitEvent?.('verification.completed', {
            pass: verificationGate.pass,
            configured: !verificationGate.notApplicable,
            detail: verificationGate.detail,
            evidence: verificationGate.evidence,
          });
          // Mirror of goal-controller.js's code_changes_no_verifier metric
          // (coding/goal/goal-controller.js:1085-1089), emitted from THIS
          // finalization path too — the goal path is not the only way a coding
          // run reaches a "changed code, nothing verified it" outcome. Mirrors
          // the goal-controller's condition exactly (not_run/no-safe-verifier +
          // an applicable code-ish artifact class); does not change it.
          // Additive only: no other behavior here depends on this metric.
          if (verificationGate.unverified === true && verificationGate.reason === 'no_verifier' && ctx.artifactProvenanceEnabled && artifactManifest) {
            const applicableClasses = [...new Set((artifactManifest.artifacts || [])
              .filter((artifact) => artifact.intentional !== false && !['scratch', 'cache'].includes(artifact.class))
              .map((artifact) => artifact.class || 'unknown'))];
            const codeArtifactClass = applicableClasses.find((artifactClass) => ['source_code', 'test_code', 'config'].includes(artifactClass));
            if (codeArtifactClass) {
              ctx.bestEffortTelemetry('coding.lifecycle.code_changes_no_verifier', () => require('../lifecycle-telemetry').getCodingLifecycleTelemetry()
                .increment('code_changes_no_verifier', 1, { artifactClass: codeArtifactClass }));
            }
          }
          // Widened from notApplicable-only to (notApplicable ||
          // unverified) — a `no_verifier` outcome (unverified:true,
          // notApplicable:false) is just as honest-footnote-worthy as
          // `not_required` (notApplicable:true): both mean the delivered
          // work was never actually run through a verifier. Names the rung
          // the resolution reached (never re-resolves the ladder here —
          // the ladder resolves at most once per run, and that
          // one resolution already happened inside finalizeRun's
          // findLedgerVerification; this only describes its OUTCOME via the
          // reason finalizeRun already returned).
          if ((verificationGate.notApplicable || verificationGate.unverified)
              && verificationGate.detail) {
            const available = Array.isArray(verificationGate.availableRungs)
              ? verificationGate.availableRungs
              : [];
            const rungReached = verificationGate.reason === 'no_verifier'
              // Only claim nothing was found when the ladder genuinely found
              // nothing. When it DID resolve rungs, the truth is narrower and
              // more useful: a command exists, it just was not run this turn.
              // Saying "none was found" while the reply quotes the command out
              // of CLAUDE.md is precisely the harness-authored falsehood this
              // work removes.
              ? (available.length
                ? ` A verification command was available but not run this turn: ${available.slice(0, 3).map((r) => `\`${r.command}\`${r.source ? ` (${r.source})` : ''}`).join('; ')}.`
                : ' No verification rung (R0 declared, R1 inferred, R2 environment, R3 user) was found for the changed files.')
              : verificationGate.reason === 'not_required'
              ? ' No verification rung applies — no verifiable code changed.'
              : '';
            // The gate's own `detail` also asserts no command was found; when
            // one demonstrably was, drop that sentence rather than contradict
            // the line right after it.
            const detailText = verificationGate.reason === 'no_verifier' && available.length
              ? 'Not verified.'
              : verificationGate.detail;
            const footnote = `${detailText}${rungReached}`;
            if (!ctx.finalOutput.includes(verificationGate.detail)) {
              ctx.finalOutput = `${ctx.finalOutput.trimEnd()}\n\n_${footnote}_`;
              ctx.finalAnswerHarnessAppended = true;
            }
          }
          // Offer, never write. When resolution found no
          // verification rung at all for this package, surface a bootstrap
          // OFFER naming a candidate AGENTS.md target file and the
          // command(s) it would declare — never an automatic write.
          // coding/agents-md-bootstrap.js is read-only by
          // construction (its own header: no subprocess of any kind);
          // this call site never invokes any fs write API near it either —
          // the offer is text appended to the reply, nothing more. A repo-wide check
          // greps the whole repo for any AGENTS.md write outside an
          // explicit user action; this path adds none.
          if (verificationGate.reason === 'no_verifier') {
            try {
              const { deriveAgentsMdBootstrapCandidates } = require('../agents-md-bootstrap');
              const bootstrap = await deriveAgentsMdBootstrapCandidates({
                root: ctx.resolvedCwd,
                packageRoot: ctx.resolvedCwd,
                rungs: [],
                ownedByRun: true,
                repoKey: ctx.groundingSessionKey,
              });
              if (bootstrap.trigger === 'fired' && bootstrap.candidates.length) {
                const commands = [...new Set(bootstrap.candidates.map((candidate) => candidate.command).filter(Boolean))].slice(0, 3);
                if (commands.length) {
                  const relTarget = ctx.path.relative(ctx.resolvedCwd, bootstrap.targetFile) || 'AGENTS.md';
                  const offer = `I can add a verification section to ${relTarget} naming: ${commands.join('; ')}. Say the word and I'll add it — I never write it on my own.`;
                  if (!ctx.finalOutput.includes(offer)) {
                    ctx.finalOutput = `${ctx.finalOutput.trimEnd()}\n\n_${offer}_`;
                    ctx.finalAnswerHarnessAppended = true;
                  }
                }
              }
            } catch { /* expected: the AGENTS.md bootstrap offer is best-effort narration, never control flow — a read/derivation error must never break the run it is only annotating */ }
          }
        }
        // A verification gate itself no longer emits
        // pass:false blockers for "no verifier"/"not required" (the
        // noVerifier()/evidenceUnusable() split: only a genuinely unusable
        // or actively failing verification blocks; an absent verifier is
        // delivered_unverified, pass:true). So finalization.success===false
        // driven by a `verification` blocker.name below is now reachable
        // ONLY via evidenceUnusable()'s 'verification_evidence_unusable'
        // reason (blocked) or a genuine 'verification_failed' — never via
        // the old blocked-reason string this replaced (retired in the
        // verification-outcome vocabulary — see that module's doc header).
        // This assertion is the reason the string literal below was updated
        // to match, not a behavior change: no branch here was added,
        // removed, or reordered.
        if (finalization.success === false && ctx.streamStatus !== 'error') {
          const blocker = finalization.blockers?.[0];
          const blockerReason = blocker?.name === 'verification'
            ? (blocker.reason || 'verification_evidence_unusable')
            : (blocker?.name || 'finalization_failed');
          // Precedence: a real finalization blocker outranks a
          // loop-MECHANISM reason (no_progress_guard/no_progress_redrive —
          // previously `stoppedEarlyReason || blockerReason` let the
          // earlier-computed mechanism reason permanently mask the blocker)
          // — but NOT a GENUINE cap: when a hard
          // deadline/turn/token budget aborted the run, that IS the story
          // (the blocker exists because the cap cut work short; "deadline,
          // todos preserved" is the honest report, per the
          // prose "genuine caps still report as caps"; the
          // sketch was blocker-first and is superseded by this — pinned
          // by coding-step-retry-resilience's hard-deadline test). Flag off:
          // exact legacy `||` behavior.
          //
          // A run already carrying the no-model-text verdict
          // (`NO_FINAL_ANSWER_REASON`) outranks the finalization blocker too
          // — the whole point of the rule is that a completion-audit-derived
          // blocker (the common cause of `finalization.success === false`
          // here) must never overwrite it and become the reported reason.
          stoppedEarlyReason = ctx.redriveEconomicsEnabled
            ? (((loopStopReasonIsGenuineCap || stoppedEarlyReason === NO_FINAL_ANSWER_REASON) && stoppedEarlyReason) ? stoppedEarlyReason : blockerReason)
            : (stoppedEarlyReason || blockerReason);
          ctx.streamStatus = 'stopped_early';
          const detail = blocker?.detail || finalization.error || 'Finalization gate failed';
          const { buildStoppedEarlyNotice } = require('../finalization-service');
          ctx.finalOutput = `${ctx.finalOutput.trimEnd()}\n\n${buildStoppedEarlyNotice({
            reason: stoppedEarlyReason,
            detail,
            unfinishedTodos: (ctx.currentTodos || []).filter((todo) => !['completed', 'done'].includes(String(todo?.status || '').toLowerCase())),
          })}`.trim();
          ctx.finalAnswerHarnessAppended = true;
        } else if (ctx.redriveEconomicsEnabled && ctx.streamStatus !== 'error' && loopStopReasonIsMechanism) {
          // "clean gates ⇒ success": finalization ran and found NO
          // blocker (finalization.success !== false — every gate that
          // applied passed), yet the run is currently marked stopped-early
          // only because a bare loop-mechanism counter tripped
          // (no_progress_guard / no_progress_redrive), never because a
          // genuine cap ran out (loopStopReasonIsGenuineCap would be true and
          // this branch does not check it — a genuine cap keeps failing
          // regardless of gate health). A mechanism
          // counter exists to bound spend/loops — it is not itself evidence
          // the delivered answer is bad, and the gates already vouch for it.
          //
          // "Vouch" requires substance behind the clean gates, in either of
          // two forms: (a) the VERIFICATION gate actually ran and passed —
          // the scenario this rule exists for; or (b) the run
          // produced real tracked changes — there the ownership gate's pass
          // is a meaningful adjudication of actual work and the answer is a
          // genuine delivered_unverified. Neither holds for the zero-tool
          // doom-loop monologue (no changes, every pass vacuous), which must
          // keep its honest stopped_early/needs_you delivery — the ownership
          // gate reports a bare affirmative pass even on a zero-change run,
          // so a naive "some gate passed" predicate would revert it. Pinned
          // by the doom-loop breaker test in tests/coding-orchestrator.test.js
          // and the winnability tests in tests/redrive-winnability.test.js.
          const verificationGateForRevert = Array.isArray(finalization?.gates)
            ? finalization.gates.find((gate) => gate?.name === 'verification')
            : null;
          const gatesAffirmed = (verificationGateForRevert?.pass === true
            && verificationGateForRevert?.notApplicable !== true)
            || finalizationFiles.length > 0;
          if (gatesAffirmed) {
            // Revert to the pre-widen status so `success` computes true below
            // instead of failing an otherwise-clean run on a mechanism artifact.
            stoppedEarlyReason = '';
            ctx.streamStatus = streamStatusBeforeStopWidening;
          }
        }
      } catch (err) {
        finalization = { success: false, error: err.message, gates: [], blockers: [] };
        // An outright-thrown finalization must not overwrite an
        // already-set no-model-text verdict — same precedence as the
        // blocker branch above.
        if (ctx.streamStatus !== 'error' && stoppedEarlyReason !== NO_FINAL_ANSWER_REASON) {
          stoppedEarlyReason = 'finalization_error';
          ctx.streamStatus = 'stopped_early';
          const { buildStoppedEarlyNotice } = require('../finalization-service');
          ctx.finalOutput = `${ctx.finalOutput.trimEnd()}\n\n${buildStoppedEarlyNotice({
            reason: stoppedEarlyReason,
            detail: `finalization failed: ${err.message}`,
            unfinishedTodos: (ctx.currentTodos || []).filter((todo) => !['completed', 'done'].includes(String(todo?.status || '').toLowerCase())),
          })}`.trim();
          ctx.finalAnswerHarnessAppended = true;
        }
      }
    }
    const unfinishedTodos = (Array.isArray(ctx.currentTodos) ? ctx.currentTodos : []).filter((todo) => {
      const status = String(todo?.status || '').toLowerCase();
      return status !== 'completed' && status !== 'done';
    });
    if (process.env.MEMDA_EVIDENCE_TIERS !== '0' && String(ctx.finalOutput || '').trim()) {
      const tiered = Array.isArray(ctx.lastCompletionAudit?.met) ? ctx.lastCompletionAudit.met : [];
      const cited = tiered.filter((item) => item?.verdict === 'evidence_cited' && item.artifactRef);
      const unverifiable = tiered.filter((item) => item?.verdict === 'cannot_verify');
      const caveats = [];
      if (cited.length) {
        caveats.push(`Evidence: ${cited.slice(0, 3).map((item) => item.artifactRef).join(', ')}`);
      }
      if (unverifiable.length) {
        caveats.push(`Could not independently verify: ${unverifiable.slice(0, 3).map((item) => item.requirement?.text).filter(Boolean).join('; ')}`);
      }
      if (caveats.length) {
        ctx.finalOutput = `${ctx.finalOutput.trimEnd()}\n\n${caveats.join('\n')}`;
        ctx.finalAnswerHarnessAppended = true;
      }
    }
    if (hadModelFinalTextAtLoopEnd) {
      // A model turn's text had already landed in finalOutput before
      // finalization's own harness-authored notices were appended (see the
      // `hadModelFinalTextAtLoopEnd` snapshot above) — the harness fallback
      // below never runs, so the model authored the delivered answer even if
      // the harness later appends a stopped-early notice/verification
      // caveat to it.
      ctx.finalAnswerAuthor = 'model';
    }
    // Scope note: this trigger condition is intentionally UNCHANGED
    // (`finalOutput`'s live truthiness, exactly as before) — only the
    // provenance bookkeeping (`hadModelFinalTextAtLoopEnd`, used above and
    // below) is new. Do not swap this to the snapshot: an intervening
    // harness-authored append (e.g. the "_Not verified_" notice above) can
    // make `finalOutput` non-empty by this point even though no model text
    // ever existed, and that must continue to SKIP this fallback exactly as
    // it always has — changing this condition would change
    // `finalAnswerDelivered`'s behavior, which is out of scope.
    if (process.env.MEMDA_FINAL_ANSWER_TRUTH !== '0' && !String(ctx.finalOutput || '').trim()) {
      const { buildHarnessFallbackReport } = require('../finalization-service');
      const completedTodos = (Array.isArray(ctx.currentTodos) ? ctx.currentTodos : []).filter((todo) => {
        const status = String(todo?.status || '').toLowerCase();
        return status === 'completed' || status === 'done';
      });
      const harnessFallbackReason = String(stoppedEarlyReason || ctx.loopOutcome.stopReason || 'no final answer produced');
      ctx.finalOutput = buildHarnessFallbackReport({
        completedTodos,
        unfinishedTodos,
        changedFiles,
        reason: harnessFallbackReason,
        detail: ctx.streamStatus === 'error' ? ctx._truncateFailureDetail((ctx.streamProviderError && ctx.streamProviderError.userMessage) || ctx.streamErrors.join('\n') || '') : '',
        lastAssistantText: ctx.lastAssistantText,
      });
      // The harness may REPORT the absence of a model
      // answer, but it may never AUTHOR presence — flagging its own
      // synthesized report as a "delivered" final answer is exactly the
      // failure this rule closes. `hasDeliveredFinalAnswer` (coding-run-
      // controller.js) now checks `finalAnswerAuthor === 'harness'` first,
      // so leaving `finalAnswerDelivered` unset here (falsy) is sufficient —
      // and correct — for the controller and any other consumer. Flag off:
      // exact legacy behavior (behavior flip only; the report text itself
      // is unchanged either way).
      if (process.env.MEMDA_ANSWER_OWNERSHIP === '0') {
        ctx.finalAnswerDelivered = true;
      }
      // The harness — not the model — wrote finalOutput here, because no
      // model text existed at finalization time (the ~5802 fallback path).
      ctx.finalAnswerAuthor = 'harness';
      ctx.finalAnswerHarnessReason = harnessFallbackReason;
    }
    if (stoppedEarlyReason && !/I stopped before finishing/i.test(ctx.finalOutput)) {
      const { buildStoppedEarlyNotice } = require('../finalization-service');
      // Name the classified cause, not a raw JSON blob: prefer the
      // classified provider userMessage when this stop is provider-caused;
      // otherwise use the most recent self-diagnosed reason (e.g. the
      // no_progress_guard loop message already captured in streamErrors).
      const noticeDetail = ctx.streamProviderError?.userMessage || ctx.streamErrors[ctx.streamErrors.length - 1] || '';
      let notice = buildStoppedEarlyNotice({
        reason: stoppedEarlyReason,
        detail: noticeDetail,
        unfinishedTodos,
      });
      const remediation = ctx.streamProviderError?.remediation;
      if (remediation?.label) {
        notice += ` ${remediation.label}${remediation.url ? ` (${remediation.url})` : ''}`;
      }
      ctx.finalOutput = `${ctx.finalOutput.trimEnd()}\n\n${notice}`.trim();
      ctx.finalAnswerHarnessAppended = true;
    }
    if (!ctx.externalTranscriptMessages && ctx.finalOutput && ctx.transcript?.appendAssistantMessage) {
      const appendAssistant = ctx.transcript.appendAssistantMessage(ctx.finalOutput, {
        sessionId: ctx.sid,
        cwd: ctx.resolvedCwd,
        chatSessionId: ctx.opts.chatSessionId || '',
        parentUuid: ctx.turnEnvelopeUuid || undefined,
        model: ctx.streamModel,
        provider: ctx.llm.type || '',
        ...ctx.transcriptUsageFields(),
      });
      appendAssistant?.catch?.((error) => ctx.errorSink.report('coding-transcript:assistant-append', error, { sessionId: ctx.sid }));
    }
    if (stoppedEarlyReason) {
      const stoppedEvent = {
        reason: stoppedEarlyReason,
        unfinishedTodos,
        message: 'Stopped early — needs you',
        stopReason: ctx.loopOutcome.stopReason,
      };
      const emittedStoppedEvent = ctx.eventSpine?.emitEvent?.('run.stopped_early', stoppedEvent);
      if (!emittedStoppedEvent && ctx.transcript?.appendPart) {
        ctx.transcript.appendPart({ sessionId: ctx.sid, cwd: ctx.resolvedCwd, partType: 'runtime_event', data: { type: 'run.stopped_early', ...stoppedEvent } });
      }
      ctx.emitProgress({ phase: 'needs_you', step: ctx.loopOutcome.turnsExecuted, message: stoppedEvent.message, detail: stoppedEvent });
    }
    runMetricsRecord = ctx.flushRunMetrics(ctx.streamStatus === 'error' || ctx.streamStatus === 'stopped_early' ? ctx.streamStatus : 'success', {
      changedFiles,
      stopReason: stoppedEarlyReason || ctx.loopOutcome.stopReason,
    });
    // Write-behind, best-effort persistence of this run's
    // redrive/provider-call spend — never awaited, never allowed to affect
    // the run result below (see coding/run-metrics-persist.js doc header).
    try {
      require('../run-metrics-persist').persistRunMetricsWriteBehind({
        brain: ctx.workingSetBrain,
        runId: ctx.sid,
        sessionId: ctx.groundingSessionKey,
        providerCalls: runMetricsRecord?.turns,
        auditRedrives: ctx.completionAuditRedrives,
        noProgressRedrives: ctx.noProgressRedriveTotal,
        redriveTotal: ctx.redriveTotal,
      });
    } catch (err) {
      console.error(`[coding] run_metrics persist scheduling failed: ${err && err.message ? err.message : err}`);
    }
    ctx.cleanupEventSpine();
    // See deriveRunOutcome (module scope, pure/unit-testable)
    // for the full contract.
    const completionAuditGate = finalization?.gates?.find((gate) => gate.name === 'completion_audit') || null;
    const verificationGate = finalization?.gates?.find((gate) => gate.name === 'verification') || null;
    const runOutcome = ctx.deriveRunOutcome({ streamStatus: ctx.streamStatus, completionAuditGate, verificationGate });
    const resultFailureKind = ctx.streamStatus === 'error' ? (ctx.streamFailureKind || 'agent_runtime_failed') : null;
    const resultFailureDetail = ctx.streamStatus === 'error'
      ? ctx._truncateFailureDetail((ctx.streamProviderError && ctx.streamProviderError.userMessage) || ctx.streamErrors.join('\n') || '')
      : '';
    // The single choke point where a turn result with
    // streamStatus==='error' is finalized. Exactly one greppable line per
    // failed turn — memda daemon stderr lands in crash-<tag>.log via the
    // supervisor, so console.warn is the right sink (streamErrors otherwise
    // live only in memory with no log trace at all).
    if (ctx.streamStatus === 'error') {
      console.warn(`[coding-failure] kind=${resultFailureKind} turn=${ctx.sid}/${ctx.deferredFailureTurn?.turnId || ''} detail=${resultFailureDetail.slice(0, 200)}`);
    }
    // The `stopped_early` verdict (`success:false`, exitCode=2) had no
    // greppable producer trace at all — six writers mutate streamStatus to
    // 'stopped_early' (this file's cap/finalization paths, run-step.js's
    // deadline path, on-error-policy.js's step_ceiling/deadline paths) and
    // nothing recorded which one fired or why, so a stopped run could only be
    // diagnosed by re-running. One line per blocked turn, same sink and same
    // no-prompt-or-output-text rule as `[coding-failure]` above.
    if (ctx.streamStatus === 'stopped_early') {
      console.warn(`[coding-stopped-early] reason=${stoppedEarlyReason || ctx.loopOutcome?.stopReason || 'unknown'} exit=2`);
    }
    const finalizationResult = createLegacyFinalizationProjection({
      runId: ctx.sid,
      verdict: ctx.streamStatus === 'error' ? 'failed' : (ctx.streamStatus === 'stopped_early' ? 'blocked' : 'committed'),
      summary: ctx.finalOutput,
      changedFiles,
      verification: finalization?.verification || null,
      error: ctx.streamStatus === 'error' ? new Error(resultFailureDetail || 'agent runtime failed') : null,
      metadata: { stopReason: ctx.streamStopReason || stoppedEarlyReason || ctx.loopOutcome.stopReason || '' },
    });
    return {
      success: ctx.streamStatus !== 'error' && ctx.streamStatus !== 'stopped_early',
      outcome: runOutcome,
      output: ctx.finalOutput,
      // Surface the classified, friendly provider message (e.g. "AI provider network
      // error: …could not reach the provider endpoint…") to the caller/chat reply
      // instead of a raw "fetch failed". The raw text stays in `errors` for the
      // typed CLI-recoverability decision.
      stderr: (ctx.streamProviderError && ctx.streamProviderError.userMessage) || ctx.streamErrors.join('\n'),
      errors: [...ctx.streamErrors],
      failureKind: resultFailureKind,
      failureDetail: resultFailureDetail,
      sessionId: ctx.sid,
      exitCode: ctx.streamStatus === 'error' ? -1 : (ctx.streamStatus === 'stopped_early' ? 2 : 0),
      log: ctx.log,
      usage: { input: ctx.totalInput, output: ctx.totalOutput },
      costUsd: ctx.totalCostUsd,
      provider: ctx.llm.type,
      model: ctx.streamModel,
      next: ctx.streamStatus === 'stopped_early' ? 'needs_user' : 'stop',
      status: ctx.streamStatus,
      stopReason: ctx.streamStopReason || stoppedEarlyReason || ctx.loopOutcome.stopReason || '',
      stoppedEarly: stoppedEarlyReason ? { reason: stoppedEarlyReason, unfinishedTodos } : null,
      runtimeMode: ctx.runtimeMode.id,
      changedFiles,
      artifacts,
      runMetrics: runMetricsRecord,
      // (provenance primitive): `completionAudit` is now the audit that
      // actually decided the run's finalization gates — `decidingCompletionAudit`
      // (see the fresh-audit comment above) — falling back to the
      // in-loop `lastCompletionAudit` only when finalization never ran. The
      // in-loop value is preserved separately in `completionAuditInLoop` so no
      // existing consumer of the old (buggy) semantics silently changes shape.
      completionAudit: decidingCompletionAudit !== null ? decidingCompletionAudit : ctx.lastCompletionAudit,
      completionAuditInLoop: ctx.lastCompletionAudit,
      todos: ctx.currentTodos,
      finalAnswerDelivered: ctx.finalAnswerDelivered,
      // Who authored the text in `output` — see the declaration comment
      // near `let finalAnswerAuthor` above for the full contract.
      finalAnswerAuthor: ctx.finalAnswerAuthor,
      finalAnswerHarnessReason: ctx.finalAnswerHarnessReason,
      // See the declaration comments
      // near `let finalAnswerSolicited` / `let finalAnswerHarnessAppended`
      // above for the full contract.
      finalAnswerSolicited: ctx.finalAnswerSolicited,
      finalAnswerHarnessAppended: ctx.finalAnswerHarnessAppended,
      finalization,
      finalizationResult,
      externalActionLedger,
      providerError: ctx.streamProviderError,
      // Additive: final permission verdicts observed this run, so a
      // benchmark can assert what the permission layer actually decided.
      permissionDecisions: ctx.permissionService?.permissionDecisions || [],
    };
}

// Extracted verbatim from finalizeLegacyExchangePhase (function-length ratchet,
// memda-oss tools/function-size-lint.js): the post-loop direct wrap-up solicitation
// — when the loop ended with no model-authored final text, the
// harness asks for exactly one final summary turn. Reads and writes only `ctx`, so the
// extraction is a pure move: the phase calls it first, exactly where the block was.
async function solicitPostLoopWrapup(ctx) {
  if (process.env.MEMDA_FINAL_ANSWER_TRUTH !== '0'
      && !String(ctx.finalOutput || '').trim()
      && ctx.streamStatus !== 'error'
      && Number(ctx.loopOutcome.turnsExecuted || 0) < ctx.turns
      && Date.now() + 1_000 < ctx.deadline) {
    const wrapupText = ctx.loadCodingPromptText('max-steps.txt')
      || 'Summarize completed work, verification, and every remaining item. Do not call tools.';
    try {
      const remainingMs = Math.max(1_000, Math.min(60_000, ctx.deadline - Date.now()));
      const wrapup = await ctx.turnEngine.runTurn({
        sessionId: ctx.sid,
        cwd: ctx.resolvedCwd,
        system: ctx.systemPrompt,
        messages: [...ctx.messages, {
          role: 'user',
          content: `[System: ${wrapupText}\nThis is the single final wrap-up turn. Do not call tools.]`,
        }],
        tools: [],
        signal: ctx.AbortSignal.timeout(remainingMs),
        maxTokens: ctx.createInitialLlmParams(ctx.opts, ctx.codingMaxTokens()).maxTokens,
        temperature: ctx.opts.temperature,
        thinking: ctx.opts.thinking,
        reasoningEffort: ctx.opts.reasoningEffort,
      }, {
        mode: 'coding',
        turnIndex: Number(ctx.loopOutcome.turnsExecuted || 0),
        runtimeMode: ctx.runtimeMode.id,
      });
      const wrapupTextValue = ctx.contentToText(wrapup?.text).trim();
      if (wrapupTextValue) {
        ctx.finalOutput = wrapupTextValue;
        ctx.lastAssistantText = wrapupTextValue;
        ctx.finalAnswerDelivered = true;
        // This is the post-loop direct wrap-up solicitation
        // — the model produced this text only because the harness
        // asked for a final summary after the loop ended with none.
        ctx.finalAnswerSolicited = true;
      }
    } catch (error) {
      ctx.emitProgress({
        phase: ctx.opts.mode || 'executing',
        step: Number(ctx.loopOutcome.turnsExecuted || 0),
        message: 'Final wrap-up was unavailable — using the recorded run evidence',
        detail: { reason: String(error?.code || error?.message || 'wrapup_failed') },
      });
    }
  }
}

module.exports = { finalizeLegacyExchangePhase };
