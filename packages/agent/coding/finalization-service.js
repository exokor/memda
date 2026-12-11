'use strict';

const { promisify } = require('node:util');
const {
  normalizeArtifactManifest,
  decideVerificationApplicability,
  validateArtifactManifestFiles,
} = require('./goal/artifact-manifest');
const { projectVerificationOutcome } = require('./goal/verification-outcome');
const { execFile } = require('node:child_process');
const { summarizeCoverage, isEvidenceFresh } = require('./completion-audit');
const { createVerificationResult } = require('./goal/goal-state');
const { buildFinalizationReceipt } = require('./finalization-receipt'); const { resolveVerificationLadder } = require('./verification-ladder');
const { boolFlag } = require('../lib/env-flags');

const execFileAsync = promisify(execFile);
// (review remediation): the blanket-override apparatus that used to
// live here — a passing verify hook, or a stale-blind in-run test-run count,
// rescuing EVERY unproven requirement including a live unfinished plan item
// — is DELETED (two independent false-success paths; a code review flagged
// both, main independently converged on the same conclusion and pins it
// with a source-shape test in goal-completion-authority.test.js). The one
// narrow, principled replacement — a FRESH authoritative test/build run
// closing only the specific requirement it matches — now lives entirely in
// completion-audit.js's auditCompletion/EvidenceLedger, gated there by
// MEMDA_EVIDENCE_PRECEDENCE. This file has no evidence-ranking concept of
// its own any more; it grades strictly on the auditResult it is handed,
// same as main.
const PLAIN_BLOCKERS = Object.freeze({
  output_cap: 'a response-size limit cut off the model\'s work',
  completion_audit: 'the model finished without proving the remaining plan items',
  verification_failed: 'the configured verification did not pass',
  verification_evidence_unusable: 'verification ran but its recorded evidence could not be trusted',
  deadline: 'the run reached its time limit',
  deadline_wrapup: 'the run reached its time limit',
  timeout: 'the model step timed out',
  max_turns: 'the run reached its step limit',
  step_ceiling: 'the run reached its step limit',
  no_progress_guard: 'no progress was being made',
  no_progress_redrive: 'the run stopped making progress and a retry did not help',
  ownership: 'no owned file changes were detected to finalize',
  acceptance: 'the delivered work did not pass acceptance checks',
  review: 'the final review found a blocking issue',
  finalization_error: 'an internal error interrupted finalizing the run',
  finalization_failed: 'finalizing the run did not complete',
});

function plainBlocker(reason = '', detail = '') {
  return PLAIN_BLOCKERS[String(reason || '')]
    || String(detail || '').replace(/^\[?Stopped early[^:]*:\s*/i, '').replace(/\]?$/, '').trim()
    || 'the run ended before every requested item was complete';
}

function buildStoppedEarlyNotice({ reason = '', detail = '', unfinishedTodos = [] } = {}) {
  const remaining = (unfinishedTodos || []).slice(0, 3)
    .map((todo) => String(todo?.content || todo?.text || todo || '').trim()).filter(Boolean);
  // Bug fix: PLAIN_BLOCKERS.completion_audit's text names
  // "the remaining plan items" — true when unfinishedTodos is non-empty, false
  // (and actively misleading) when it's
  // empty. Only completion_audit's copy mentions "remaining" items at all, so
  // only that reason needs the empty-todos override.
  const blockerText = !remaining.length && reason === 'completion_audit'
    ? 'the model finished without proving every requested item'
    : plainBlocker(reason, detail);
  return `I stopped before finishing — ${blockerText}.${remaining.length ? ` Remaining: ${remaining.join('; ')}.` : ''}`;
}

function buildHarnessFallbackReport({ completedTodos = [], unfinishedTodos = [], changedFiles = [], reason = '', detail = '', lastAssistantText = '' } = {}) {
  const items = (values) => (values || []).map((item) => String(item?.content || item?.text || item || '').trim()).filter(Boolean);
  const completed = items(completedTodos);
  const unfinished = items(unfinishedTodos);
  const files = items(changedFiles);
  const lastNote = String(lastAssistantText || '').trim().slice(0, 500);
  return [
    '**Memda summary** — the model did not deliver a final answer this turn.',
    completed.length ? `Completed: ${completed.join('; ')}` : 'Completed: no completed plan items were recorded.',
    files.length ? `Changed files: ${files.join(', ')}` : 'Changed files: none recorded.',
    unfinished.length ? `Unfinished: ${unfinished.join('; ')}` : 'Unfinished: none recorded.',
    `Blocker: ${plainBlocker(reason, detail)}.`,
    lastNote ? `Last model note: ${lastNote}` : '',
  ].filter(Boolean).join('\n\n');
}

async function finalizeRun(options = {}) {
  try {
    return await finalizeRunInternal(options);
  } catch (error) {
    const changedFiles = [...new Set(options.agentOwnedFiles || options.changedFiles || [])].filter(Boolean);
    scheduleFinalizationJournal({
      journal: options.journal,
      request: options.request || '',
      cwd: options.cwd || process.cwd(),
      changedFiles,
      report: {
        success: false,
        commit: null,
        gates: [],
        blockers: [{ name: 'finalization_exception', detail: error?.message || String(error) }],
        concerns: [],
        summary: '',
        files_changed: changedFiles,
        externalActions: Array.isArray(options.externalActionLedger?.actions) ? options.externalActionLedger.actions : [],
        error: error?.message || String(error),
      },
    });
    throw error;
  }
}

async function collectFinalizationFacts(options = {}) {
  return finalizeRunInternal({ ...options, commitPolicy: 'never', factsOnly: true, journal: null });
}

function normalizeVerificationEvidence(verification) {
  return createVerificationResult(verification);
}

function hasConfiguredVerificationCommand(config = {}) {
  const value = config.verifyHooks || config.verify_hooks || config.verifyCommands || config.verify_commands
    || (config.verification && config.verification.commands);
  return (typeof value === 'string' && value.trim().length > 0)
    || (Array.isArray(value) && value.length > 0);
}

// Before running verification itself, check whether this run's OWN
// evidence ledger already contains a FRESH `test_run`/`build_run` entry that
// matches one of the R0 (declared) / R1 (inferred) verification-ladder
// commands for the changed files. If so, that recorded run IS the
// verification — the gate must not discard it and re-run its own check.
// This is the exact defect: a run that already executed
// `node --test` with 22/22 passing got zero credit because the gate re-ran
// its own check, found no root-level verifier, and stamped the turn with
// the blocked reason for an absent verifier (that reason string
// has since been retired — see goal/verification-outcome.js's noVerifier()).
//
// "Matching" is exact string equality against a ladder rung's command (not
// fuzzy/substring) — a rung is DATA describing what CAN verify a change;
// only a ledger entry that ran precisely that command counts as having
// already done so. "Fresh" reuses completion-audit.js's isEvidenceFresh —
// the SAME freshness definition used everywhere else in the run (the
// per-run revision counter), so a test_run that predates a later successful
// edit is correctly treated as stale and ignored here.
//
// (anti-goal): this function only ever READS `evidenceLedger.entries` —
// it never runs, or arranges for anything else to run, a command. If no
// fresh matching entry exists, the caller falls through to the pre-existing
// verification path unchanged.
// The ladder resolves at most ONCE per run. Both the ledger match below
// and the gate's honest footnote need it, so it is resolved here and threaded
// to both rather than re-resolved per consumer.
function resolveLadderOnce({ cwd, changedFiles, config, instructionService }) {
  if (!instructionService) return null;
  try {
    return resolveVerificationLadder({ root: cwd, changedFiles, instructionService, config });
  } catch { /* expected: a malformed workspace must not fail finalisation — the
      caller treats a null ladder exactly as "nothing resolved", which is the
      same state as a workspace that genuinely declares no verification. */
    return null;
  }
}

function findLedgerVerification({ ladder, evidenceLedger }) {
  if (!evidenceLedger || !Array.isArray(evidenceLedger.entries) || !evidenceLedger.entries.length) return null;
  if (!ladder) return null;
  const ladderCommands = new Set(
    (ladder.rungs || [])
      .filter((rung) => rung.rung === 'R0' || rung.rung === 'R1')
      .map((rung) => String(rung.command || '').trim())
      .filter(Boolean),
  );
  if (!ladderCommands.size) return null;
  for (const entry of evidenceLedger.entries) {
    if (entry.kind !== 'test_run' && entry.kind !== 'build_run') continue;
    if (entry.pass !== true) continue;
    const command = String(entry.detail?.command || '').trim();
    if (!command || !ladderCommands.has(command)) continue;
    if (!isEvidenceFresh(entry, evidenceLedger)) continue;
    return entry;
  }
  return null;
}

async function finalizeRunInternal({
  cwd = process.cwd(),
  changedFiles = [],
  agentOwnedFiles = changedFiles,
  diff = '',
  request = '',
  config = {},
  plan = {},
  screenshots = [],
  runAcceptanceValidators = null,
  buildAcceptanceContract = null,
  summarizeValidatorFailures = null,
  codingReview = null,
  codingQuorum = null,
  reviewThreadRunner = null,
  reviewThreadProvider = null,
  reviewThreadModel = null,
  verificationRunner = null,
  artifactManifest: rawArtifactManifest = null,
  auditResult = null,
  // The loop's own live todo-pending/in_progress check (orchestrator's
  // hasUnfinishedTodos()) — when the caller supplies this, it is the SOLE
  // source of truth for "does an unfinished todo block finalization",
  // instead of buildCompletionAuditGate re-deriving an equivalent boolean
  // from auditResult.unproven. Left undefined for callers with no todo loop
  // concept at all (e.g. the legacy one-shot finalizeRun path), in which
  // case the derivation from auditResult is unchanged.
  hasUnfinishedTodo = undefined,
  ownsTrackedSourceChanges = false,
  // Count of `read`/`inventory` evidence-ledger entries for this
  // run — threaded from the caller's ledger (never a second ledger built
  // here). A read-only turn that actually read something has adjudication
  // capability even with no owned file changes.
  readEvidenceCount = 0,
  // The run's own completion-audit EvidenceLedger (the same
  // object threaded elsewhere as `readEvidenceCount`'s source) and the
  // InstructionService needed to resolve verification-ladder rungs for it.
  // Both optional and additive: when either is missing, the ledger-first
  // check below is skipped entirely and verification behaves exactly as it
  // did before this change.
  evidenceLedger = null,
  instructionService = null,
  externalActionLedger = { actions: [] },
  commitPolicy = 'never',
  reviewPolicy = 'auto',
  onProgress = null,
  journal = null,
  factsOnly = false, objectiveContract = null,
} = {}) {
  const gates = [];
  const owned = [...new Set(agentOwnedFiles || changedFiles || [])].filter(Boolean);
  const artifactManifest = rawArtifactManifest == null
    ? null
    : normalizeArtifactManifest(rawArtifactManifest, { cwd });
  if (artifactManifest) validateArtifactManifestFiles(artifactManifest, { cwd });
  const verificationApplicability = decideVerificationApplicability({ artifactManifest });
  let verificationGate = null;

  gates.push(gateOwnership({ agentOwnedFiles: owned, requireChanges: config.require_changes !== false }));

  // Verification is a property of edited files, not of Git's ability to
  // render them. New/untracked files and non-Git projects legitimately have
  // an empty `git diff` while still requiring configured tests and lint.
  if (owned.length) {
    const ladder = resolveLadderOnce({ cwd, changedFiles: owned, config, instructionService });
    const ledgerVerification = findLedgerVerification({ ladder, evidenceLedger });
    if (ledgerVerification) {
      verificationGate = {
        name: 'verification',
        pass: true,
        notApplicable: false,
        unverified: false,
        evidence: ledgerVerification,
        outcome: 'completed',
        reason: 'verified_from_ledger',
        failedCheck: null,
        detail: `Verified from this run's evidence ledger: ${ledgerVerification.detail?.command || 'a recorded test/build run'} already passed.`,
      };
      gates.push(verificationGate);
    } else {
      const { runStrictProjectVerification } = require('./project-verification');
      const injectedVerification = typeof verificationRunner === 'function';
      if (factsOnly && !injectedVerification) {
        throw new TypeError('collectFinalizationFacts requires an injected durable verificationRunner');
      }
      const configuredCommandOverridesExemption = hasConfiguredVerificationCommand(config);
      if (onProgress && (verificationApplicability?.required !== false || configuredCommandOverridesExemption)) {
        onProgress({ phase: 'verifying', step: -1, message: 'Running configured verification hooks...' });
      }
      const rawVerification = injectedVerification
        ? await verificationRunner({
          cwd,
          changedFiles: owned,
          config,
          artifactManifest,
          verificationApplicability,
        })
        : await runStrictProjectVerification({
          cwd,
          config,
          timeoutMs: config.verify_timeout_ms || config.verifyTimeoutMs,
          workspaceRevision: Number.isSafeInteger(artifactManifest?.workspaceRevision)
            ? artifactManifest.workspaceRevision
            : 0,
          verificationApplicability,
        });
      const verification = normalizeVerificationEvidence(rawVerification);
      const projected = projectVerificationOutcome({
        verification,
        applicability: verificationApplicability,
      });
      // The gate's own hook detection only inspects `cwd`, so in a monorepo it
      // reports "no verifier" while the ladder has already resolved declared
      // commands from an instruction file. Carry what the ladder found onto
      // the gate so the honest footnote can NAME the rung that exists but was
      // not run, instead of asserting that none exists — the false statement
      // this whole change set was written to remove.
      const availableRungs = (ladder?.rungs || [])
        .filter((rung) => rung.rung === 'R0' || rung.rung === 'R1')
        .map((rung) => ({ rung: rung.rung, tier: rung.tier, command: rung.command, source: rung.source }));
      verificationGate = {
        name: 'verification',
        pass: projected.pass,
        notApplicable: projected.notApplicable,
        unverified: projected.unverified,
        evidence: verification,
        outcome: projected.outcome,
        reason: projected.reason,
        failedCheck: projected.failedCheck,
        detail: projected.detail,
        availableRungs,
        resolvedFrom: ladder?.resolvedFrom || 'none',
      };
      gates.push(verificationGate);
    }
  } else {
    verificationGate = { name: 'verification', pass: true, notApplicable: true, evidence: null, detail: 'not-applicable' };
    gates.push(verificationGate);
  }

  if (diff && typeof runAcceptanceValidators === 'function' && typeof buildAcceptanceContract === 'function' && codingReview?.diffTouchesFrontend?.(diff)) {
    const contract = buildAcceptanceContract({
      request,
      subtask: { title: 'Final frontend acceptance', prompt: request },
      changedFiles: owned,
      frontend: true,
      requiresFileChanges: config.require_changes !== false, objectiveContract,
    });
    const report = await runAcceptanceValidators({
      cwd,
      contract,
      changedFiles: owned,
      screenshots,
      toolCallHistory: [],
      autoBrowser: config.browser_smoke !== false && config.browserSmoke !== false,
      requireBrowserRuntime: config.browser_smoke !== false && config.browserSmoke !== false,
      onProgress,
      step: -1,
    });
    const failures = report.ok === false && summarizeValidatorFailures ? summarizeValidatorFailures(report) : [];
    gates.push({
      name: 'acceptance',
      pass: report.ok !== false,
      evidence: report,
      detail: failures[0] || report.error || (report.ok === false ? 'Frontend acceptance validation failed' : ''),
    });
  } else {
    gates.push({ name: 'acceptance', pass: true, notApplicable: true, evidence: null, detail: 'not-applicable' });
  }

  const finalVerificationPassed = verificationGate?.pass === true
    && verificationGate?.outcome === 'completed'
    && verificationGate?.unverified !== true;
  const verificationRecoverableFailureKinds = new Set(['test_run', 'build_run', 'edit', 'lsp_clean']);
  const hasUnresolvedExecutionFailure = Array.isArray(evidenceLedger?.entries)
    && evidenceLedger.entries.some((entry) => entry?.pass === false
      && !(finalVerificationPassed && verificationRecoverableFailureKinds.has(entry?.kind)));
  const completionAuditGate = buildCompletionAuditGate(auditResult, verificationGate, {
    hasUnfinishedTodo,
    ownsTrackedSourceChanges,
    readEvidenceCount,
    hasUnresolvedExecutionFailure,
  });
  if (completionAuditGate) gates.push(completionAuditGate);

  if (diff && shouldReview({ reviewPolicy, config })) {
    if (onProgress) onProgress({ phase: 'reviewing', step: -1, message: 'Final review...' });
    const reviewThreadEnabled = resolveReviewThreadEnabled(config);
    const useReviewThread = reviewThreadEnabled
      && (typeof reviewThreadRunner === 'function' || reviewThreadProvider?.chat || config.reviewThreadRunner || config.reviewThreadProvider?.chat);
    const verdict = useReviewThread
      ? await runReviewThread({
        request,
        diff,
        changedFiles: owned,
        cwd,
        config,
        runner: reviewThreadRunner || config.reviewThreadRunner,
        provider: reviewThreadProvider || config.reviewThreadProvider,
        model: reviewThreadModel || config.reviewThreadModel || config.model,
      })
      : config.review_quorum && codingQuorum?.runCodingQuorum
      ? await codingQuorum.runCodingQuorum({
        request,
        taskIntent: 'Final changeset review',
        diff,
        changedFiles: owned,
        cwd,
        reviewer: config.reviewer,
        reviewers: config.reviewers,
        workerProvider: config.provider?.type || null,
        quorumSize: config.review_quorum_size, brain: config._brain,
      })
      : codingReview?.reviewFinal
      ? await codingReview.reviewFinal(request, diff, {
        cwd,
        reviewer: config.reviewer,
        reviewers: config.reviewers,
        workerProvider: config.provider?.type || null, brain: config._brain,
      })
      : { pass: true, severity: 'none', summary: 'review-thread unavailable', findings: [], issues: [], unavailable: true };
    gates.push({
      name: 'review',
      pass: verdict.pass !== false || verdict.severity !== 'blocker',
      evidence: verdict,
      detail: verdict.summary || (verdict.issues || []).join(', '),
    });
  } else {
    gates.push({ name: 'review', pass: true, notApplicable: true, evidence: null, detail: 'not-applicable' });
  }

  const blockers = gates.filter((gate) => gate.pass === false);
  const report = {
    ...(factsOnly ? {} : { success: blockers.length === 0 }),
    commit: null,
    gates,
    blockers,
    concerns: gates.flatMap((gate) => {
      if (gate.name === 'review' && gate.evidence?.issues) return gate.evidence.issues;
      if (gate.name === 'acceptance' && gate.evidence?.concerns) return gate.evidence.concerns;
      return [];
    }),
    summary: gates.find((gate) => gate.name === 'review')?.evidence?.summary || '',
    files_changed: owned,
    verification: gates.find((gate) => gate.name === 'verification') || null,
    externalActions: Array.isArray(externalActionLedger?.actions) ? externalActionLedger.actions : [],
  };
  const finish = () => {
    scheduleFinalizationJournal({ journal, report, request, cwd, changedFiles: owned });
    return report;
  };

  if (factsOnly || blockers.length || commitPolicy === 'never') return finish();
  if (commitPolicy === 'ask') {
    report.pendingAsk = { type: 'commit', files: owned };
    return finish();
  }
  if (commitPolicy === 'auto-on-pass') {
    const commit = await scopedCommit({ cwd, files: owned, request, subtaskCount: Array.isArray(plan.subtasks) ? plan.subtasks.length : 0 });
    report.commit = commit.hash;
    report.commitStdout = commit.stdout;
  }
  return finish();
}

function scheduleFinalizationJournal({ journal, report, request, cwd, changedFiles }) {
  if (!journal || !journal.runId || !journal.sessionId) return null;
  try {
    const { scheduleRunJournal } = require('./session-journal');
    const failedWithError = report.success === false
      && (report.blockers || []).some((blocker) => ['execution', 'finalization_exception'].includes(blocker?.name));
    return scheduleRunJournal({
      runId: String(journal.runId),
      sessionId: String(journal.sessionId),
      repoKey: String(journal.repoKey || cwd || ''),
      request: String(request || ''),
      result: {
        success: report.success !== false,
        status: failedWithError ? 'error' : (report.success === false ? 'stopped_early' : 'done'),
        changedFiles,
        commit: report.commit || null,
        finalization: report,
      },
      durationMs: Number(journal.durationMs) || 0,
    }, {
      dispatcher: journal.dispatcher || null,
      dbPath: journal.dbPath || null,
      backstopDir: journal.backstopDir || null,
      timeoutMs: journal.timeoutMs,
      env: journal.env || process.env,
      onError: journal.onError,
      narrativePolisher: journal.narrativePolisher || null,
      logger: journal.narrativeLogger || console,
    });
  } catch (error) {
    try { journal.onError?.(error, { phase: 'finalization' }); } catch {}
    return null;
  }
}

// Summarizes a (reconciled) audit result's coverage-kind
// requirements into the gate's `coverage` field — { requirements, covered,
// missing:[..], truncatedCount }. `requirements` is the count of real
// (non-marker) coverage-kind requirements found; `covered` is the number of
// items proven read; `missing` names the still-unread items; `truncatedCount`
// carries MAX_REQUIREMENTS overflow. Omitted entirely (no `coverage`
// key) when the requirement set had no coverage-kind entries at all.
function gateCoverage(auditResult) {
  const summary = summarizeCoverage(auditResult);
  if (!summary) return {};
  return {
    coverage: {
      requirements: summary.coverageReqs,
      covered: summary.covered,
      missing: summary.missing,
      truncatedCount: summary.truncatedCount,
    },
  };
}

// A gate that cannot adjudicate must return notApplicable,
// never a silent pass and never a "fail" that is really an absence of a
// judgement. The completion_audit gate is
// { pass: true, notApplicable: true, detail: '<reason>' } when ANY of:
//   (a) verification is notApplicable AND the run owns no repository-tracked
//       source changes AND no read evidence was recorded (a
//       read-only turn that actually read something has adjudication
//       capability) — there is no adjudication capability at all;
//   (b) the audit was computed against zero checkable requirements (no
//       prompt-derived requirements survived extraction, no todos either);
//   (c) every unproven item's verdict is cannot_verify — nothing genuinely
//       not_done, only attempted-but-unverifiable work. This is the door an
//       unknown-coverage-only verdict (no resolvable inventory) always
//       rides — it must never reach the coverage-gap door below.
// A genuine not_done verdict (including an unfinished todo, requirement.fromTodo)
// still blocks in all other cases — this is the original reason the gate
// exists, and the gate must never swallow it.
//
// A RESOLVED coverage gap (a real missing item, or the
// MAX_REQUIREMENTS truncation marker — never an unresolved/unknown one) is
// its own outcome, not a blocker: `pass:true`, NOT notApplicable, with
// `coverage.missing` populated. This is what lets a read-only turn land
// `partial_answer` instead of
// being forced into "stopped early"/a redrive. It only fires when every
// remaining unproven item is either cannot_verify or a coverage-kind
// not_done. A mixed set containing any stronger non-coverage requirement
// still blocks via the ok===false door below.
//
// Prompt-derived sentence/bullet requirements remain useful model-facing
// redrive guidance, but they are a harness guess at what the user meant. They
// have no Codex-equivalent terminal authority: Codex asks the model to derive
// requirements in its continuation prompt and only model-authored goal state
// can declare an outcome. Once redrives are exhausted, an all-prose unproven
// set therefore lands as delivered_unverified, never as a verified success.
// This advisory path cannot erase independent failed execution evidence. A
// fresh final verifier may supersede earlier test/build/edit failures, but an
// arbitrary failed tool or external action remains a blocker.
function buildCompletionAuditGate(auditResult, verificationGate, {
  // (one todo door): when the caller (the loop) supplies its own live
  // hasUnfinishedTodo boolean, it is authoritative and this function must
  // NOT re-derive a second, independently-computed answer from
  // auditResult.unproven — two separate implementations of "is a todo still
  // unfinished" is exactly the drift risk this closes. Only fall back to
  // deriving from auditResult when the caller has no todo-loop concept at
  // all (hasUnfinishedTodo left undefined).
  hasUnfinishedTodo: hasUnfinishedTodoParam = undefined,
  ownsTrackedSourceChanges = false,
  readEvidenceCount = 0,
  hasUnresolvedExecutionFailure = false,
} = {}) {
  // Computed once so the two guards (this one and the one below) can never
  // drift apart: a todo-derived unproven item blocks regardless of which
  // door the gate takes to get here.
  const rawUnproven = Array.isArray(auditResult?.unproven) ? auditResult.unproven : [];
  const hasUnfinishedTodo = hasUnfinishedTodoParam === undefined
    ? rawUnproven.some((item) => item?.requirement?.fromTodo === true)
    : Boolean(hasUnfinishedTodoParam);

  const reconciledAudit = auditResult;
  if (!reconciledAudit) return null;

  // An unfinished todo is a hard, UNCONDITIONAL block — no
  // evidence, verification result, or caller-supplied acceptance flag
  // overrides it (see the Invariant A doc block on the pinning test).
  // Deleted the last two doors that could bypass this — a redrive-cap
  // short-circuit and the evidence-precedence override — after a code
  // review found both were false-success paths; main independently
  // converged on the same unconditional block and pins it with tests.
  if (hasUnfinishedTodo) {
    return { name: 'completion_audit', pass: false, evidence: reconciledAudit, detail: 'unproven requirements', ...gateCoverage(reconciledAudit) };
  }

  const unproven = Array.isArray(reconciledAudit.unproven) ? reconciledAudit.unproven : [];
  const noAdjudicationCapability = verificationGate?.notApplicable === true
    && !ownsTrackedSourceChanges
    && Number(readEvidenceCount) === 0;
  const noCheckableRequirements = reconciledAudit.applicable === false;
  const onlyCannotVerify = unproven.length > 0 && unproven.every((item) => item?.verdict === 'cannot_verify');
  const coverage = gateCoverage(reconciledAudit);

  if (!hasUnfinishedTodo && (noAdjudicationCapability || noCheckableRequirements || onlyCannotVerify)) {
    const detail = noAdjudicationCapability
      ? 'no adjudication capability'
      : noCheckableRequirements
      ? 'no checkable requirements'
      : 'attempted, not verifiable here';
    return { name: 'completion_audit', pass: true, notApplicable: true, evidence: reconciledAudit, detail, ...coverage };
  }
  const onlyCoverageGapOrUnverifiable = unproven.length > 0 && unproven.every((item) => item?.verdict === 'cannot_verify'
    || (item?.verdict === 'not_done' && item?.requirement?.kind === 'coverage'));
  const hasResolvedCoverageGap = unproven.some((item) => item?.verdict === 'not_done' && item?.requirement?.kind === 'coverage');
  if (!hasUnfinishedTodo && hasResolvedCoverageGap && onlyCoverageGapOrUnverifiable) {
    return { name: 'completion_audit', pass: true, evidence: reconciledAudit, detail: 'coverage gap found and not closed', ...coverage };
  }
  const onlyProseDerived = unproven.length > 0 && unproven.every((item) => (
    item?.verdict === 'cannot_verify' || item?.requirement?.kind === 'sentence' || item?.requirement?.kind === 'bullet'
  ));
  if (!hasUnfinishedTodo && !hasUnresolvedExecutionFailure && onlyProseDerived) {
    return {
      name: 'completion_audit',
      pass: true,
      notApplicable: true,
      evidence: reconciledAudit,
      detail: 'unproven prose-derived requirements',
      ...coverage,
    };
  }
  if (reconciledAudit.ok === false) {
    return { name: 'completion_audit', pass: false, evidence: reconciledAudit, detail: 'unproven requirements', ...coverage };
  }
  return { name: 'completion_audit', pass: true, evidence: reconciledAudit, detail: '', ...coverage };
}

async function runReviewThread({
  request = '',
  diff = '',
  changedFiles = [],
  cwd = process.cwd(),
  config = {},
  runner = null,
  provider = null,
  model = null,
} = {}) {
  const { buildReviewThreadConfig, parseReviewFindings } = require('./review-thread');
  const reviewConfig = buildReviewThreadConfig({
    cwd,
    reviewer: config.reviewer || null,
    tools: config.review_tools || config.reviewTools || undefined,
  });
  const prompt = [
    'Review this final coding changeset. Return JSON only with this shape:',
    '{"pass":true|false,"summary":"...","findings":[{"title":"...","body":"...","priority":"P0|P1|P2|P3","confidence":0.0-1.0,"file":"path","line_range":{"start":1,"end":2}}]}',
    'Report only concrete, actionable defects caused by this changeset. Prefer no findings over weak, speculative, or style-only findings.',
    '',
    `Request:\n${request || '(none)'}`,
    '',
    `Changed files:\n${(changedFiles || []).join('\n') || '(none)'}`,
    '',
    `Diff:\n${diff || '(none)'}`,
  ].join('\n');

  if (typeof runner === 'function') {
    const raw = await runner({ prompt, request, diff, changedFiles, cwd, config: reviewConfig });
    return typeof raw === 'string' ? parseReviewFindings(raw) : parseReviewFindings(JSON.stringify(raw || {}));
  }

  if (provider?.chat) {
    const response = await provider.chat({
      model: model || provider.model,
      maxTokens: 2048,
      system: 'You are a no-tools senior code reviewer. Return JSON only.',
      messages: [{ role: 'user', content: prompt }],
      tools: [],
      promptCache: true,
    });
    return parseReviewFindings(response?.content || response?.text || '');
  }

  return { pass: true, severity: 'none', summary: 'review-thread unavailable', findings: [], issues: [] };
}

function gateOwnership({ agentOwnedFiles = [], requireChanges = true } = {}) {
  if (agentOwnedFiles.length === 0 && requireChanges) {
    return {
      name: 'ownership',
      pass: false,
      evidence: { files: [] },
      detail: 'No agent-owned file changes detected',
    };
  }
  return {
    name: 'ownership',
    pass: true,
    evidence: { files: agentOwnedFiles },
    detail: '',
  };
}

function shouldReview({ reviewPolicy = 'auto', config = {} } = {}) {
  if (reviewPolicy === 'off') return false;
  if (reviewPolicy === 'always') return true;
  return Boolean(config.review);
}

// Polarity flip: MEMDA_CODING_REVIEW_THREAD is
// a shipped capability, default-ON (was `=== '1'`
// opt-in). This is the ONE shared resolver for the two call sites that used
// to duplicate the identical `env === '1' || config.review_thread === true
// || ...` expression (coding-orchestrator.js's legacy complete() path and
// this file's finalizeRun path) — a third call site (coding-orchestrator.js's
// runAgentLoopInternal path, ~line 6683) already computed this independently
// with `!== '0'` polarity and feeds its result IN via config.review_thread,
// which this resolver still honors as an explicit override.
function resolveReviewThreadEnabled(config = {}) {
  return boolFlag('MEMDA_CODING_REVIEW_THREAD', true)
    || config.review_thread === true
    || config.reviewThread === true
    || config.reviewThreadEnabled === true;
}

async function scopedCommit({ cwd, files = [], request = '', subtaskCount = 0 } = {}) {
  if (!files.length) throw new Error('No files to commit');
  await execFileAsync('git', ['add', '--', ...files], { cwd });
  try {
    await execFileAsync('git', ['diff', '--cached', '--quiet'], { cwd });
    throw new Error('No staged agent-owned changes after scoped git add');
  } catch (err) {
    if (err.code !== 1) throw err;
  }
  const sanitized = String(request || 'coding task').replace(/[\r\n]+/g, ' ').trim().slice(0, 72);
  const msg = `feat: ${sanitized}\n\nOrchestrated by Memda coding agent.\nSubtasks: ${subtaskCount}\n\nCo-authored-by: Codex <noreply@openai.com>`;
  const { stdout } = await execFileAsync('git', ['commit', '-m', msg], { cwd });
  const hashMatch = stdout.match(/\[[\w/.-]+ ([a-f0-9]+)\]/);
  return { stdout, hash: hashMatch ? hashMatch[1] : '' };
}

module.exports = {
  finalizeRun,
  collectFinalizationFacts,
  scheduleFinalizationJournal,
  runReviewThread,
  gateOwnership,
  shouldReview,
  resolveReviewThreadEnabled,
  scopedCommit,
  buildCompletionAuditGate,
  plainBlocker,
  buildStoppedEarlyNotice,
  buildHarnessFallbackReport,
  buildFinalizationReceipt,
};
