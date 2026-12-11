'use strict';

const crypto = require('crypto');
const { ALL_ALLOWED, parseAndValidateAttachments } = require('../chat/attachments');
const { InputQueue } = require('./input-queue');
const { buildCodingAttemptOptions, resolveCodingCwd, recoverDurableGoal } = require('./coding-attempt-options');
// Tear down this turn's ctm-chrome MCP connection when the turn ends.
const { closeChromeDoorRun } = require('./chrome-door-mount');
const { dispatchCodingCommand } = require('./command-registry');
const { hasUnverifiedExternalActions } = require('../lib/external-action-ledger');
const {
  AttemptExecutor,
  createAttemptCompatibilityAdapter,
} = require('./goal/attempt-executor');
const { createObjectiveContractForRequest } = require('./goal/objective-contract');
const { GoalStatus } = require('./goal/goal-state');
const { inspectWorkspaceRevisionSupport } = require('./goal/workspace-revision');
const { normalizeFailureKind, redactFailureDetail } = require('./failure-kinds');

function normalizeText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

// Mirrors coding-orchestrator.js's
// _truncateFailureDetail (kept as a tiny local duplicate rather than a
// cross-module import) — bound failureDetail to 2048 bytes on a
// clean UTF-8 boundary instead of dropping it.
function truncateFailureDetail(value) {
  // Security-review follow-up: scrub credential shapes (see failure-kinds.js)
  // before the detail reaches the slim done payload / CTM's durable part.
  const str = redactFailureDetail(value);
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= 2048) return str;
  return buf.subarray(0, 2048).toString('utf8').replace(/�+$/, '');
}

// The only signals that mean "the user asked for a goal". Anything else is
// an ordinary task and must not conjure one.
function goalExplicitlyRequested(request = {}) {
  return request.createGoal === true
    || request.create_goal === true
    || normalizeText(request.goalObjective || request.goal_objective) !== '';
}

function collectToolCalls(result = {}) {
  const calls = [];
  for (const turn of result.log || []) {
    for (const call of turn.toolCalls || []) calls.push(call);
  }
  return calls;
}

function displayToolName(call = {}) {
  return String(call?.name || call?.tool || call?.toolName || call?.tool_name || 'tool').trim() || 'tool';
}

function truncateField(value, max = 160) {
  const text = normalizeText(value);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function compactInputPreview(input) {
  if (!input || typeof input !== 'object') return truncateField(input);
  try {
    return truncateField(JSON.stringify(input), 180);
  } catch {
    return '';
  }
}

function firstInputValue(input = {}, keys = []) {
  if (!input || typeof input !== 'object') return '';
  for (const key of keys) {
    const value = input[key];
    if (Array.isArray(value)) {
      const joined = value.map((item) => normalizeText(item)).filter(Boolean).join(', ');
      if (joined) return joined;
      continue;
    }
    const text = normalizeText(value);
    if (text) return text;
  }
  return '';
}

function activitySourceFromToolCall(call = {}) {
  const tool = displayToolName(call);
  const input = call.input || call.args || {};
  const detail = firstInputValue(input, ['path', 'file', 'filePath', 'filename', 'url', 'query', 'q', 'pattern', 'command', 'cmd', 'script'])
    || truncateField(call.summary || call.result_summary || '')
    || compactInputPreview(input);
  if (!detail) return null;
  return { tool, detail: truncateField(detail, 180) };
}

function summarizeActivity(toolCalls = []) {
  const calls = Array.isArray(toolCalls) ? toolCalls.filter(Boolean) : [];
  const seen = new Set();
  const sources = [];
  for (const call of calls) {
    const source = activitySourceFromToolCall(call);
    if (!source) continue;
    const key = `${source.tool}\0${source.detail}`;
    if (seen.has(key)) continue;
    seen.add(key);
    sources.push(source);
    if (sources.length >= 12) break;
  }
  return { toolCount: calls.length, sources };
}

// Default-ON,
// evaluated at call time (never frozen into a module-level constant) so
// tests can flip the env var without reloading the module — matches this
// file's own convention (process.env.MEMDA_CODING_STEERING /
// MEMDA_CODING_JOURNAL_NARRATIVE above) and completion-audit.js's
// isAskCoverageEnabled(). Default-ON in source: `!== '0'`, never `=== '1'`.
function isZeroWorkTruthEnabled() {
  return process.env.MEMDA_ZERO_WORK_TRUTH !== '0';
}

// The past-tense complement of isIncompleteToolFreeActionPromise
// (coding-orchestrator.js:1002-1011, a future-tense "I will/let me apply…"
// mid-turn nudge). This predicate is conservative on purpose — it must fire
// only on confident, past-tense assertions that work was already completed
// ("read in full", "verified end to end", "analysis complete"), never on a
// clarifying question or a short conversational reply. It governs a
// terminal status, not a mid-turn nudge, so it is intentionally NOT merged
// into isIncompleteToolFreeActionPromise — that function is owned by a
// sibling change in coding-orchestrator.js and must not be touched here.
function assertsCompletedWork(content) {
  const text = normalizeText(content).toLowerCase();
  if (!text) return false;
  return [
    /\bread\s+in\s+full\b/,
    /\b(books?|files?|tabs?|documents?)\s+read\b/,
    /\bi\s+(have\s+)?(reviewed|checked|verified|read|analyzed|confirmed)\s+(all|every|both|each)\b/,
    /\bverified\s+end[\s-]to[\s-]end\b/,
    /\b(now\s+)?closes?\s+to\s+(zero|the)\b/,
    /\banalysis\s+(is\s+)?complete\b/,
    /\b(reconciliation|analysis|review|investigation)\s+(now\s+)?(closes|complete|confirmed|done)\b/,
    /\bi\s+have\s+checked\s+every\b/,
  ].some((pattern) => pattern.test(text));
}

function normalizeChangedFiles(files) {
  if (!Array.isArray(files)) return [];
  return [...new Set(files.map((file) => normalizeText(file)).filter(Boolean))].slice(0, 200);
}

function hasDeliveredFinalAnswer(result = {}) {
  // Harness-authored text (the buildHarnessFallbackReport
  // fallback) is never a delivered MODEL answer, regardless of what
  // `finalAnswerDelivered`/`output` say — checked FIRST, before either of the
  // legacy checks below, so the harness fallback's non-empty output can no
  // longer leak through the output-length path either. Results without
  // `finalAnswerAuthor` (older callers/fixtures) fall through unaffected.
  if (process.env.MEMDA_ANSWER_OWNERSHIP !== '0' && result.finalAnswerAuthor === 'harness') return false;
  if (result.finalAnswerDelivered === true) return true;
  if (result.finalAnswerDelivered === false) return false;
  if (normalizeText(result.output || result.reply || '').length > 0) return true;
  const finalTurn = [...(result.log || [])].reverse().find((turn) => Array.isArray(turn.toolCalls) && turn.toolCalls.length === 0);
  return normalizeText(finalTurn?.content || '').length > 0;
}

function makeIncompleteReadOnlyReply({ output, stderr } = {}) {
  const detail = normalizeText(stderr || output || '').slice(0, 1000);
  return [
    'The agent did not produce a final answer for this follow-up.',
    detail ? `\nRuntime detail: ${detail}` : '',
  ].join('\n').trim();
}

function buildCommandResponse(result = {}, {
  command = '',
  codingRunId = '',
  startedAt = 0,
  now = () => Date.now(),
} = {}) {
  const output = String(result.output || result.stderr || '');
  return {
    ok: result.success !== false,
    success: result.success !== false,
    reply: output,
    output: result.output || '',
    stderr: result.stderr || '',
    model: result.model || '',
    provider: result.provider || '',
    latencyMs: Math.max(0, now() - startedAt),
    tokens: result.usage || {},
    cost: result.costUsd || result.cost || 0,
    toolCalls: [],
    log: [],
    changedFiles: [],
    codingRunId,
    completion: {
      status: 'command_completed',
      success: result.success !== false,
      reason: command.slice(1) || 'command',
      changedFiles: [],
      verified: false,
    },
    outcome: {
      status: 'command_completed',
      success: result.success !== false,
      reason: command.slice(1) || 'command',
      changedFiles: [],
      verified: false,
    },
    runtimeMode: result.runtimeMode || 'coding-command',
    sessionId: result.sessionId || '',
    contextSnapshot: null,
    command,
  };
}

// "A failed turn must be resumable without retyping." A run that ended
// in a RETRYABLE provider classification (the `providerError.retryable`)
// can be re-sent as-is — the same prompt might just work on a second try (a
// transient network blip, a rate limit that's since cleared). A
// non-retryable failure (bad entitlement, missing approval, a model that
// structurally cannot answer this request) cannot succeed by re-sending the
// same text, so no resume handle is offered there — only the remediation,
// if the classifier has one, so the caller can act on the real blocker
// instead of bouncing the same prompt.
function deriveResumeHandle(result = {}, { prompt = '', codingRunId = '', outcome = {} } = {}) {
  const providerError = result.providerError || null;
  const remediation = providerError?.remediation || null;
  if (outcome.success || providerError?.retryable !== true) {
    return { resume: null, remediation };
  }
  return {
    resume: {
      prompt,
      codingRunId,
      retryable: true,
      errorType: providerError?.type || '',
      signatureCode: providerError?.signatureCode || '',
    },
    remediation,
  };
}

// Only a structured completion-audit gate can project legacy-run verification.
// Tool names, shell text, and model prose are evidence candidates, never a
// verification authority. Durable goals do not use this projection at all;
// their verdict comes from GoalController + CompletionEvaluator.
//   'verified'      — the gate adjudicated fully met (pass, not
//                      notApplicable, no coverage gap).
//   'not_applicable' — the gate found no adjudication capability at all, or
//                      zero checkable requirements (gate.detail says so) —
//                      genuinely nothing to verify, not merely unconfirmed.
//   'unverified'    — everything else: attempted but not confirmed
//                      (cannot_verify), a resolved coverage gap
//                      (partial_answer), or no proof gate at all.
function deriveVerifiedState(completionAuditGate) {
  if (completionAuditGate && completionAuditGate.pass === true && !completionAuditGate.notApplicable) {
    const coverage = completionAuditGate.coverage || null;
    const hasCoverageGap = coverage && ((coverage.missing?.length || 0) > 0 || (coverage.truncatedCount || 0) > 0);
    if (!hasCoverageGap) return 'verified';
    return 'unverified';
  }
  if (completionAuditGate?.notApplicable === true
    && (completionAuditGate.detail === 'no adjudication capability' || completionAuditGate.detail === 'no checkable requirements')) {
    return 'not_applicable';
  }
  return 'unverified';
}

// Codex-aligned trust model: a coding turn succeeds when it delivered a final answer.
// We do NOT classify intent here or post-hoc fail a turn for "no file changes" — a
// question answered with no edits is a legitimate success, and a real change request
// that ended without editing is caught mid-loop by the execution guard
// (getNoActionContinuation), not by failing the whole turn after the fact. This drops
// the old `blocked` status that fought the model by demanding every turn change a file.
function deriveCodingOutcome(result = {}, { prompt = '', interactive = false } = {}) {
  const changedFiles = normalizeChangedFiles(result.changedFiles);
  const externalActions = Array.isArray(result.externalActionLedger?.actions)
    ? result.externalActionLedger.actions
    : [];
  const completionAuditGate = result.finalization?.gates?.find((gate) => gate.name === 'completion_audit') || null;
  const proofState = deriveVerifiedState(completionAuditGate);
  const verifiedState = proofState === 'verified' && hasUnverifiedExternalActions({ actions: externalActions })
    ? 'unverified'
    : proofState;
  const verified = verifiedState === 'verified';
  const coverage = completionAuditGate?.coverage || null;
  const baseSuccess = result.success !== false && Number(result.exitCode || 0) === 0;
  const hasAnswer = hasDeliveredFinalAnswer(result);
  const answerTruth = { hasAnswer, finalAnswerAuthor: result.finalAnswerAuthor || null };
  if (result.status === 'stopped_early' && Number(result.exitCode) === 2 && !result.failureKind && !result.providerError) {
    return {
      status: 'blocked', success: false,
      reason: result.stoppedEarly?.reason || result.stopReason || 'completion_audit',
      changedFiles, verified, verifiedState, externalActions,
      stoppedEarly: result.stoppedEarly || null,
      failureDetail: truncateFailureDetail(result.output || ''),
      ...answerTruth,
    };
  }
  if (!baseSuccess) {
    return {
      status: 'failed', success: false, reason: normalizeFailureKind(result.failureKind), changedFiles, verified, verifiedState, externalActions,
      providerError: result.providerError || null,
      failureDetail: truncateFailureDetail(result.failureDetail || result.stderr || ''),
      ...answerTruth,
    };
  }
  if (!hasAnswer) {
    return {
      status: 'failed', success: false, reason: 'agent_finished_without_answer', changedFiles, verified, verifiedState, externalActions,
      providerError: result.providerError || null,
      ...answerTruth,
    };
  }
  // The orchestrator's runOutcome already adjudicated a
  // resolved coverage gap as its own successful outcome ('partial_answer') —
  // additive, never a blocker, never a redrive. Surface the same family here
  // so coding_summary.status matches runOutcome instead of collapsing into
  // 'completed_with_changes'/'read_only_answer'.
  if (result.outcome === 'partial_answer') {
    return {
      status: 'partial_answer',
      success: true,
      reason: 'coverage_gap',
      coverage,
      changedFiles,
      verified,
      verifiedState,
      externalActions,
      ...answerTruth,
    };
  }
  if (changedFiles.length > 0) {
    return {
      status: 'completed_with_changes',
      success: true,
      reason: verified ? 'changed_and_verified' : 'changed_unverified',
      changedFiles,
      verified,
      verifiedState,
      externalActions,
      ...answerTruth,
    };
  }
  // A zero-tool-call turn whose answer
  // asserts completed work is a replay of
  // a prior run's conclusions being restated as freshly verified — not a
  // genuine read-only investigation. Distinguish it as 'answered_from_context'
  // / 'no_new_evidence' so it is never indistinguishable from an honest
  // read_only_answer. success: true — this is an honest distinct state, not
  // a failure; it must not change crash policy.
  //
  // Ordering vs the tri-state verifiedState above: this branch is deliberately
  // MORE specific and runs first. verifiedState answers "did the audit gate
  // confirm the work?"; this answers "was there any work this turn at all?".
  // A zero-tool turn is forced to 'unverified' and may never inherit the
  // gate's 'not_applicable' — "nothing to verify" is the one verdict a turn
  // that did nothing while claiming completion must not be granted.
  const toolCallCount = collectToolCalls(result).length;
  const answerText = result.output || result.reply || '';
  if (isZeroWorkTruthEnabled() && toolCallCount === 0 && assertsCompletedWork(answerText)) {
    return {
      status: 'answered_from_context',
      success: true,
      reason: 'no_new_evidence',
      outcome: 'unverified_replay',
      changedFiles,
      verified: false,
      verifiedState: 'unverified',
      externalActions,
      ...answerTruth,
    };
  }
  return { status: 'read_only_answer', success: true, reason: 'answer_delivered', changedFiles, verified, verifiedState, externalActions, ...answerTruth };
}

// Compose a DETERMINISTIC, actionable summary payload from data we already have:
// the run outcome (status/reason/verified), the changed-file list (made absolute
// against cwd), and any localhost preview URLs the agent surfaced in its output.
// The model's prose (Fixed / Unsolved / next-step) augments this in the assistant
// message; these facts are data-backed so they can't be omitted or hallucinated.
function buildCodingSummary({ outcome = {}, cwd = '', output = '', toolCalls = [] } = {}) {
  const path = require('path');
  const { extractLoopbackUrls } = require('./local-preview-contract');
  const toolCallCount = Array.isArray(toolCalls) ? toolCalls.length : 0;
  const changedFiles = (outcome.changedFiles || []).map((rel) => ({
    path: rel,
    abs: cwd && !path.isAbsolute(rel) ? path.join(cwd, rel) : rel,
  }));
  // Scan the final reply AND tool-result blobs (e.g. "Serving HTTP … port 4178").
  let scanText = String(output || '');
  for (const call of Array.isArray(toolCalls) ? toolCalls : []) {
    const r = call && call.result;
    if (r) scanText += '\n' + (typeof r === 'string' ? r : JSON.stringify(r));
  }
  const seen = new Set();
  const previewUrls = [];
  for (const u of extractLoopbackUrls(scanText)) {
    const href = u.href || u.origin;
    if (href && !seen.has(u.routeKey || href)) { seen.add(u.routeKey || href); previewUrls.push(href); }
  }
  return {
    status: outcome.status || '',
    reason: outcome.reason || '',
    verified: !!outcome.verified,
    // deriveCodingOutcome produces the tri-state verifiedState
    // ('verified' | 'not_applicable' | 'unverified') and, for a zero-work
    // replay, an `outcome` string. Both were computed and then dropped here,
    // so the client could only ever see the boolean and had to collapse
    // "nothing to verify" into "unverified". Forward them; the renderer
    // (public/js/message-renderer.js _csumVerifyBadge) prefers verifiedState
    // and falls back to the boolean for payloads from an older server.
    ...(outcome.verifiedState ? { verifiedState: outcome.verifiedState } : {}),
    ...(outcome.outcome ? { outcome: outcome.outcome } : {}),
    cwd: cwd || '',
    changedFiles,
    previewUrls,
    toolCallCount,
    activity: summarizeActivity(toolCalls),
    externalActions: Array.isArray(outcome.externalActions) ? outcome.externalActions : [],
  };
}

async function resolveCodingProvider({ model, provider, providerFactory, registryId, providerId } = {}) {
  if (typeof providerFactory === 'function') {
    return {
      providerClient: providerFactory(provider || null, {}),
      model: model || null,
      route: null,
    };
  }
  if (!model && !provider && !registryId && !providerId && typeof providerFactory !== 'function') {
    return { providerClient: null, model: model || null, route: null };
  }
  let route = null;
  let resolvedProvider = provider || null;
  let resolvedModel = model || null;
  let providerConfig = {};
  if (model || registryId || providerId) {
    const { resolveModelSelection } = require('../chat');
    // Keep model, provider, and connection config from one completed registry
    // resolution. Falling through with a pending Promise mixes route identities.
    route = await resolveModelSelection(model, (registryId || providerId) ? { explicitProvider: provider || undefined, registryId, providerId } : (provider || undefined)); // Options form only for a pin
    if (route?.ambiguous) {
      const choices = (route.candidates || []).map((candidate) => `${candidate.registryId} (${candidate.label})`).join(', ');
      throw new Error(`Ambiguous model route for "${route.input}". Choose a specific model route: ${choices}`);
    }
    resolvedProvider = route.provider || resolvedProvider;
    resolvedModel = route.model || resolvedModel;
    providerConfig = route.providerConfig || {};
  }
  if (!resolvedProvider && !providerFactory) return { providerClient: null, model: resolvedModel, route };
  const { createClient, getProviderRuntimeConfig } = require('../llm/client');
  const providerClient = createClient(resolvedProvider, getProviderRuntimeConfig(resolvedProvider, providerConfig));
  // Stamp the resolved route's DB row identity onto the bare client so a
  // later provider failure (coding-orchestrator.js recordCodingProviderFailure)
  // can attribute the health record to the real row instead of an empty string
  // — createClient() returns a plain adapter object with no id of its own.
  if (providerClient && typeof providerClient === 'object') {
    providerClient.providerId = route?.providerId || null;
    providerClient.providerType = route?.provider || resolvedProvider || null;
  }
  return { providerClient, model: resolvedModel, route };
}

function codingProviderSelection(request = {}) {
  return {
    model: request.model,
    provider: request.provider,
    providerFactory: request.providerFactory,
    registryId: request.model_registry_id || request.modelRegistryId || undefined,
    providerId: request.model_provider_id || request.modelProviderId || request.provider_id || undefined,
  };
}

function resolveCodingProviderForRequest(request) {
  return resolveCodingProvider(codingProviderSelection(request));
}

const SHARED_INPUT_QUEUES = new Map();
const SHARED_ACTIVE_RUNS = new Set();
// Abort handles for in-flight coding runs, keyed by codingRunId.
//
// Module-level for the same reason SHARED_ACTIVE_RUNS is: api-memda.js builds a
// NEW CodingRunController for every request, so a stop arriving on a later
// request would otherwise look at an empty registry and find nothing to cancel.
const SHARED_RUN_ABORTS = new Map();
const SHARED_STEERING_MESSAGE_IDS = new Set();

class CodingRunController {
  constructor({
    runAgentLoop = null,
    attemptExecutor = null,
    now = () => Date.now(),
    idFactory = () => crypto.randomUUID(),
    inputQueues = SHARED_INPUT_QUEUES,
    activeRuns = SHARED_ACTIVE_RUNS,
    runAborts = SHARED_RUN_ABORTS,
    steeringMessageIds = SHARED_STEERING_MESSAGE_IDS,
    brainOwnerClient = null,
    durableGoalsEnabled = process.env.MEMDA_DURABLE_GOALS !== '0',
    goalControllerFactory = null,
    continuationResolverRegistry = null,
    externalAuthResolver = null,
    interactionActionResolver = null,
    readRemoteArtifact = null,
    remoteArtifactReaderFactory = null,
    browserClientFactory = null,
    lifecycleTelemetry = null,
    workspaceRevisionSupport = inspectWorkspaceRevisionSupport,
    agentRunObserverFactory = null,
    env = process.env,
  } = {}) {
    if (attemptExecutor) {
      this.attemptExecutor = attemptExecutor;
    } else if (runAgentLoop) {
      this.attemptExecutor = new AttemptExecutor({
        runExchange: runAgentLoop,
        runCompatibility: runAgentLoop,
      });
    } else {
      const orchestrator = require('../coding-orchestrator');
      this.attemptExecutor = new AttemptExecutor({
        runExchange: orchestrator.runAgentExchange,
        runCompatibility: orchestrator.runAgentLoop,
      });
    }
    this.runAgentLoop = createAttemptCompatibilityAdapter(this.attemptExecutor);
    this.now = now;
    this.idFactory = idFactory;
    this.inputQueues = inputQueues;
    this.activeRuns = activeRuns;
    this.runAborts = runAborts;
    this.steeringMessageIds = steeringMessageIds;
    this.brainOwnerClient = brainOwnerClient;
    this.durableGoalsEnabled = durableGoalsEnabled === true;
    this.goalControllerFactory = goalControllerFactory;
    const { getCodingLifecycleTelemetry } = require('./lifecycle-telemetry');
    this.lifecycleTelemetry = lifecycleTelemetry?.emit ? lifecycleTelemetry : getCodingLifecycleTelemetry();
    const { ContinuationResolverRegistry } = require('./goal/continuation-resolver-registry');
    const { createBrowserNavigateContinuationOperation, createBrowserActionContinuationOperations,
      createBrowserObserveContinuationOperation } = require('./browser/browser-tools');
    this.continuationResolverRegistry = continuationResolverRegistry || new ContinuationResolverRegistry({
      operations: [createBrowserNavigateContinuationOperation(), createBrowserObserveContinuationOperation(),
        ...createBrowserActionContinuationOperations()],
    });
    const { ExternalAuthResolver } = require('./external-auth-resolver');
    const { ExternalInteractionActionResolver } = require('./external-interaction-action-resolver');
    this.externalAuthResolver = externalAuthResolver || new ExternalAuthResolver({ telemetry: this.lifecycleTelemetry });
    this.interactionActionResolver = interactionActionResolver || new ExternalInteractionActionResolver({
      externalAuthResolver: this.externalAuthResolver,
      ...(browserClientFactory ? { browserClientFactory } : {}),
    });
    this.readRemoteArtifact = typeof readRemoteArtifact === 'function' ? readRemoteArtifact : null;
    this.remoteArtifactReaderFactory = typeof remoteArtifactReaderFactory === 'function'
      ? remoteArtifactReaderFactory
      : (!this.readRemoteArtifact && String(env.CTM_EXTERNAL_CONNECTORS_JSON || '').trim()
        ? ({ sessionId }) => {
          const { CtmExternalConnectorClient } = require('./ctm-external-connector-client');
          const client = new CtmExternalConnectorClient({ sessionId, env });
          return (input) => client.readArtifact(input);
        } : null);
    if (typeof workspaceRevisionSupport !== 'function') {
      throw new TypeError('workspaceRevisionSupport must be a function');
    }
    this.workspaceRevisionSupport = workspaceRevisionSupport;
    this.agentRunObserverFactory = agentRunObserverFactory || require('../runtime/agent-run-observer').createAgentRunObserver;
  }

  _goalController(sessionId) {
    const readRemoteArtifact = this.readRemoteArtifact
      || (this.remoteArtifactReaderFactory ? this.remoteArtifactReaderFactory({ sessionId }) : null);
    if (typeof this.goalControllerFactory === 'function') {
      return this.goalControllerFactory({ sessionId, attemptExecutor: this.attemptExecutor,
        continuationResolverRegistry: this.continuationResolverRegistry,
        interactionActionResolver: this.interactionActionResolver,
        readRemoteArtifact,
        onTelemetry: (event) => this.lifecycleTelemetry.emit(event),
        lifecycleTelemetry: this.lifecycleTelemetry });
    }
    const { CtmGoalStoreClient } = require('./goal/ctm-goal-store-client');
    const { GoalController } = require('./goal/goal-controller');
    const { collectGoalFinalizationFacts } = require('./goal/goal-finalization-facts');
    return new GoalController({
      store: new CtmGoalStoreClient({ sessionId }),
      attemptExecutor: this.attemptExecutor,
      finalizationFactsCollector: { collect: async (input) => collectGoalFinalizationFacts(input) },
      continuationResolverRegistry: this.continuationResolverRegistry,
      interactionActionResolver: this.interactionActionResolver,
      readRemoteArtifact,
      onTelemetry: (event) => this.lifecycleTelemetry.emit(event),
      lifecycleTelemetry: this.lifecycleTelemetry,
    });
  }

  _objectiveContract(options) {
    return createObjectiveContractForRequest(options);
  }

  async _reconcileUnsupportedDurableAdmission(sessionId) {
    const controller = this._goalController(sessionId);
    const open = await controller.store.getOpenGoalForSession(sessionId);
    if (!open) return;
    const safePreAttemptAdmission = open.status === 'active'
      && open.phase === 'idle'
      && Number(open.attemptCount || 0) === 0;
    if (!safePreAttemptAdmission) {
      await controller.pause(open.goalId, {
        reason: 'workspace_revision_unavailable',
        idempotencyKey: `unsupported-workspace:${open.goalId}:${open.version}`,
      });
      return;
    }
    await controller.cancel(open.goalId, {
      reason: 'durable_workspace_unsupported',
      idempotencyKey: `unsupported-workspace:${open.goalId}`,
    });
  }

  /**
   * A coding prompt never infers a durable goal. Codex does not infer goals
   * from ordinary tasks (codex-rs/ext/goal/src/spec.rs: "do not infer goals
   * from ordinary tasks"), and the plain-turn path's finalizer already grades
   * answer-only turns, so only these cases take the durable path:
   *   1. the request explicitly asks for a goal;
   *   2. the session already has an open goal with real work behind it (it has
   *      attempts, or is paused/blocked): it keeps capturing the session's
   *      prompts until it completes, blocks for good, or the user cancels it.
   * An open goal that was never driven (active, idle, zero attempts) is a stale
   * admission left by a turn that failed before its first attempt; it is
   * cancelled here and the prompt runs as a plain turn.
   */
  async _durableGoalWanted(sessionId, request) {
    if (goalExplicitlyRequested(request)) return true;
    const controller = this._goalController(sessionId);
    const open = await controller.store.getOpenGoalForSession(sessionId);
    if (!open) return false;
    const undriven = open.status === 'active'
      && open.phase === 'idle'
      && Number(open.attemptCount || 0) === 0;
    if (!undriven) return true;
    await controller.cancel(open.goalId, {
      reason: 'undriven_admission_superseded',
      idempotencyKey: `undriven-admission:${open.goalId}`,
    });
    return false;
  }

  /**
   * Transcript/activity identity, stable across the turns of one chat.
   *
   * A coding run is one model turn; this is the long-lived session it belongs
   * to. Both the plain-turn path and the durable-goal path must use it, or the
   * goal path's attempts each land in a session of their own — see the call in
   * _runDurableGoal.
   */
  _runSessionId(request, codingRunId) {
    return normalizeText(
      request.runSessionId
      || request.run_session_id
      || request.session_id
      || request.chatSessionId
      || request.chat_session_id
      || request.agentSessionId
      || request.agent_session_id
    ) || codingRunId;
  }

  async _runDurableGoal(prompt, request, { codingRunId, startedAt, onEvent, signal, startSnapshot }) {
    const sessionId = normalizeText(request.ctmSessionId || request.ctm_session_id);
    const cwd = resolveCodingCwd(request);
    const attachments = parseAndValidateAttachments(
      request.attachments || request.attachmentData || request.attachment_data,
      { allowed: ALL_ALLOWED }
    );
    const providerRoute = await resolveCodingProviderForRequest(request);
    const runSessionId = this._runSessionId(request, codingRunId);
    const contextSnapshot = request.contextSnapshot || request.context_snapshot || null;
    const controller = this._goalController(sessionId);
    let goal = await controller.store.getOpenGoalForSession(sessionId);
    if (goal) {
      // The objective is SET, not appended.
      //
      // Codex models this as GoalObjectiveUpdate::Set (codex-rs/ext/goal/src/api.rs):
      // a new objective replaces the old one. Memda concatenated
      // "\n\nUser steering:\n<prompt>" onto the existing text on every turn, so an
      // objective accreted several unrelated asks and the requirement extracted from
      // the FIRST one was still the thing every later prompt was graded against. A
      // prompt that has moved on should replace the objective, not be appended to it.
      //
      // Prior turns remain in conversation history, which is where they belong; the
      // objective tracks what is being pursued NOW.
      //
      // No flag. MEMDA_GOAL_OBJECTIVE_APPEND was an `=== '1'` opt-in to the OLD
      // accreting behaviour; a later polarity pass flipped it to
      // default-ON and thereby re-enabled the exact bug this change exists to remove.
      // Setting is the contract (see steerDurable, which takes the same path).
      goal = await controller.store.addObjectiveVersion(goal.goalId, {
        expectedVersion: goal.version,
        contract: this._objectiveContract({
          objectiveText: prompt,
          contractVersion: goal.contractVersion + 1,
          sessionId,
          runtimeTurnId: codingRunId,
          source: 'user_steering',
          request,
        }),
        idempotencyKey: `steer:${codingRunId}`,
      });
      // A NEW user prompt is new intent, not an automatic retry.
      //
      // Once a goal latched BLOCKED (statusReason request_rejected), drive()
      // returned it untouched
      // (goal-controller.js: `if (goal.status !== ACTIVE) { ...; return goal; }`
      // — advanceBlockedGoal declines because REQUEST_REJECTED is deliberately
      // non-recoverable for AUTO re-drive). The steering above was still
      // recorded, so every later prompt was accepted, silently
      // dropped without a single provider call, and reported to the user as
      // "Memda finished without a usable answer" — the session stuck until
      // someone noticed the Resume button.
      //
      // Typing a new prompt expresses exactly what the Resume button expresses,
      // so it takes the same transition rather than a parallel one. This does
      // NOT weaken auto-redrive: isRecoverableBlockerCode still governs the
      // unattended path, and only an explicit human prompt clears a blocker.
      if (goal.status === GoalStatus.BLOCKED) {
        goal = await controller.resume(goal.goalId, {
          activationTurnId: codingRunId,
          expectedVersion: goal.version,
          idempotencyKey: `steer-resume:${codingRunId}`,
        });
        if (typeof onEvent === 'function') {
          onEvent({
            type: 'goal_unblocked_by_user_prompt',
            goalId: goal.goalId,
            ctmSessionId: sessionId,
            version: goal.version,
          });
        }
      }
    } else {
      const goalId = `goal-${this.idFactory()}`;
      goal = await controller.store.createOrResume({
        goalId,
        ctmSessionId: sessionId,
        sourceRuntimeTurnId: codingRunId,
        currentActivationTurnId: codingRunId,
        contract: this._objectiveContract({
          objectiveText: prompt,
          contractVersion: 1,
          sessionId,
          runtimeTurnId: codingRunId,
          source: 'user',
          request,
        }),
        expectedVersion: 0,
        idempotencyKey: `admit:${codingRunId}`,
      });
    }
    if (typeof onEvent === 'function') onEvent({ type: 'goal_admitted', goalId: goal.goalId, ctmSessionId: sessionId, version: goal.version });
    // Attempt numbers already on the goal before this drive. Anything above this
    // watermark was produced by THIS turn, so a previous turn's answer can never
    // be replayed as if it were the reply to this prompt.
    const attemptWatermark = Number(goal.attemptCount || 0);
    const driven = await controller.drive(goal.goalId, {
      cwd,
      signal,
      startSnapshot,
      inputQueue: request.inputQueue,
      continuationResolverRegistry: this.continuationResolverRegistry,
      onProgress: onEvent,
      // Without this, every attempt reached runAgentLoopInternal with no
      // runSessionId and fell through to `crypto.randomUUID()`, so each one
      // opened a NEW Memda session: its own transcript file, its own
      // agent_sessions row, and a sidebar title made of the raw
      // <memda-goal-continuation> XML. A multi-attempt goal could then bury the
      // user's real sessions under rows of that noise.
      // The plain-turn path has always plumbed this (see _runSessionId); the
      // goal path simply never did, and no goal had run multi-attempt before.
      attemptOptions: buildCodingAttemptOptions(request, {
        cwd,
        providerRoute,
        signal,
        onProgress: onEvent,
        runSessionId,
        codingRunId,
        inputQueue: request.inputQueue,
        attachments,
        contextSnapshot,
        brainOwnerClient: this.brainOwnerClient,
      }),
    });
    // Attempts can finish with error:null, stopKind no_tool_answer, and a complete
    // candidateAnswer — the listing the user asked for. Those were
    // thrown away here, because reply/output were hardcoded to ''. The goal then
    // blocked no_progress and the user was told "Memda finished without a
    // usable answer" about a turn that had produced exactly that.
    //
    // Whether the GOAL completed is a separate question from whether the model
    // produced an answer, and ok/success below still reflect only the former.
    const answer = await this._latestAnswerText(controller, goal.goalId, attemptWatermark);
    return {
      ok: driven.status === 'completed',
      success: driven.status === 'completed',
      goalId: driven.goalId,
      goal: driven,
      codingRunId,
      sessionId,
      latencyMs: this.now() - startedAt,
      reply: answer,
      output: answer,
      hasAnswer: Boolean(answer),
      completion: {
        status: driven.status,
        reason: driven.statusReason || driven.phase || '',
        hasAnswer: Boolean(answer),
      },
      outcome: {
        status: driven.status,
        reason: driven.statusReason || driven.phase || '',
        hasAnswer: Boolean(answer),
      },
    };
  }

  /**
   * Text of the newest answer produced by attempts above `afterAttemptNo`.
   *
   * The store persists only candidateAnswerRef in its own column, but the whole
   * attempt result blob (which carries candidateAnswer.text) round-trips through
   * `attempt.result` — see runtime-goal-store.js's attempt row mapping.
   *
   * @returns {Promise<string>} '' when this drive produced no answer
   */
  async _latestAnswerText(controller, goalId, afterAttemptNo) {
    // Injected controllers (tests, and any embedder supplying their own) are not
    // required to implement the full snapshot surface — assuming they did broke
    // three suites with "controller.getSnapshot is not a function". No snapshot
    // simply means no answer to recover.
    if (typeof controller?.getSnapshot !== 'function') return '';
    const snapshot = await controller.getSnapshot(goalId);
    const attempts = [...(snapshot?.attempts || [])]
      .filter((attempt) => Number(attempt?.attemptNo) > afterAttemptNo)
      .sort((left, right) => Number(left.attemptNo) - Number(right.attemptNo));
    for (let index = attempts.length - 1; index >= 0; index -= 1) {
      const text = attempts[index]?.result?.candidateAnswer?.text;
      if (typeof text === 'string' && text.trim()) return text;
    }
    return '';
  }

  steer(codingRunId, text, extra = {}) {
    const id = normalizeText(codingRunId || '');
    if (!id) return { ok: false, error: 'codingRunId is required' };
    const queue = this.inputQueues.get(id);
    if (!queue || !this.activeRuns.has(id) || process.env.MEMDA_CODING_STEERING === '0') {
      return { ok: false, queuedFollowUp: true, error: 'run is not active' };
    }
    const clientMessageId = normalizeText(extra.clientMessageId || extra.client_message_id || '');
    if (clientMessageId && this.steeringMessageIds.has(`${id}:${clientMessageId}`)) {
      return { ok: true, duplicate: true, item: null };
    }
    const item = queue.push({ text, source: extra.source || 'user', ...extra, clientMessageId });
    if (item && clientMessageId) this.steeringMessageIds.add(`${id}:${clientMessageId}`);
    return { ok: Boolean(item), item };
  }

  async steerDurable(sessionIdValue, textValue, extra = {}) {
    const sessionId = normalizeText(sessionIdValue);
    const text = normalizeText(textValue);
    if (!sessionId) return { ok: false, error: 'ctmSessionId is required' };
    if (!text) return { ok: false, error: 'text is required' };
    const controller = this._goalController(sessionId);
    const goal = await controller.store.getOpenGoalForSession(sessionId);
    if (!goal) return { ok: false, queuedFollowUp: true, error: 'session has no open goal' };
    const source = normalizeText(extra.source).toLowerCase();
    if (['approval', 'approval_answer', 'user_input', 'user_input_answer'].includes(source)) {
      const kind = source.startsWith('approval') ? 'approval' : 'input';
      const requestId = normalizeText(extra.requestId || extra.request_id);
      if (!requestId) throw new TypeError('requestId is required to resolve a durable wait');
      await controller.resolveWait(goal.goalId, {
        kind, requestId, text, source,
        idempotencyKey: extra.idempotencyKey || `wait:${kind}:${requestId}`,
      });
      const driven = await controller.drive(goal.goalId, { inputQueue: extra.inputQueue });
      return { ok: true, goal: driven, resumedWait: true };
    }
    const runtimeTurnId = normalizeText(extra.clientMessageId || extra.client_message_id) || `steer-${this.idFactory()}`;
    // SET, not append (same rule as _runDurableGoal): out-of-band steering
    // replaces the objective; the prior ask stays in conversation history.
    const updated = await controller.store.addObjectiveVersion(goal.goalId, {
      expectedVersion: goal.version,
      contract: this._objectiveContract({
        objectiveText: text,
        contractVersion: goal.contractVersion + 1,
        sessionId,
        runtimeTurnId,
        source: 'user_steering',
        request: extra,
      }),
      idempotencyKey: `steer:${runtimeTurnId}`,
    });
    return { ok: true, goal: updated };
  }

  async controlDurableGoal(sessionIdValue, goalIdValue, actionValue, extra = {}) {
    const sessionId = normalizeText(sessionIdValue);
    const goalId = normalizeText(goalIdValue);
    const action = normalizeText(actionValue);
    if (!sessionId || !goalId) throw new TypeError('ctmSessionId and goalId are required');
    const controller = this._goalController(sessionId);
    if (action === 'resume') return controller.resume(goalId, {
      activationTurnId: normalizeText(extra.activationTurnId || extra.activation_turn_id) || `activation-${this.idFactory()}`,
      expectedVersion: extra.expectedVersion ?? extra.expected_version ?? null,
      idempotencyKey: extra.idempotencyKey,
    });
    if (action === 'cancel') return controller.cancel(goalId, { reason: extra.reason || 'user_cancelled', idempotencyKey: extra.idempotencyKey });
    if (action === 'recover') return recoverDurableGoal(controller, goalId, extra, { sessionId, codingRunId: normalizeText(extra.codingRunId || extra.coding_run_id) || `coding-${this.idFactory()}`, resolveProvider: resolveCodingProviderForRequest, brainOwnerClient: this.brainOwnerClient });
    if (action === 'pause') {
      return controller.pause(goalId, { reason: extra.reason || 'user_stop', idempotencyKey: extra.idempotencyKey });
    }
    throw new TypeError(`unknown durable goal action: ${action}`);
  }

  /**
   * Cancel an in-flight coding run.
   *
   * Until this existed a coding turn had NO cancellation path at all. The only
   * AbortController lived in api-memda.js's request handler and nothing ever
   * called abort() on it; runs are dispatched through runDetached, so they
   * outlive the HTTP request by design. CTM's Stop button therefore closed its
   * stream, marked its own turn ledger `cancelled`, and rendered "You stopped
   * this run. Nothing is running now." — while the run kept going.
   *
   * A cancelled turn could keep writing for minutes and overlap the next
   * prompt's run, so two coding runs executed concurrently in one session.
   */
  stop(codingRunId, reason = 'user_stop') {
    const id = normalizeText(codingRunId || '');
    if (!id) return { ok: false, error: 'codingRunId is required' };
    const controller = this.runAborts.get(id);
    if (!controller) {
      // Not an error: the run may have finished on its own between the click and
      // this call. Saying so plainly beats reporting a success we did not cause.
      return { ok: false, running: false, error: 'run is not active' };
    }
    if (!controller.signal.aborted) controller.abort(new Error(`coding run stopped: ${reason}`));
    return { ok: true, running: true, codingRunId: id, reason };
  }

  /**
   * Registers this run's abort handle for the whole turn, then delegates.
   *
   * The registration wraps EVERY path — command dispatch, the durable-goal
   * branch, and the plain turn — because each of them can be the thing the user
   * is waiting on when they press Stop. The durable-goal branch in particular
   * returns before `activeRuns.add`, so a registry keyed off that Set would have
   * left goal-backed runs permanently uncancellable.
   */
  async runTurn(request = {}, options = {}) {
    const codingRunId = normalizeText(request.codingRunId || request.coding_run_id)
      || `coding-${this.idFactory()}`;
    const runAbort = new AbortController();
    // A caller-supplied signal still cancels the run, so existing abort paths
    // keep working; stop() is simply a second way to reach the same controller.
    const inbound = options.signal || null;
    if (inbound) {
      if (inbound.aborted) runAbort.abort(inbound.reason);
      else inbound.addEventListener('abort', () => runAbort.abort(inbound.reason), { once: true });
    }
    this.runAborts.set(codingRunId, runAbort);
    try {
      return await this._runTurnInner(request, { ...options, signal: runAbort.signal, codingRunId });
    } finally {
      this.runAborts.delete(codingRunId);
      // Tear down this turn's chrome-door MCP connection (no-op when none mounted).
      await closeChromeDoorRun(request.ctmSessionId || request.ctm_session_id || '');
    }
  }

  async _runTurnInner(request = {}, { onEvent = null, signal = null, codingRunId: providedRunId = '' } = {}) {
    const prompt = normalizeText(request.message || request.request || request.prompt || '');
    if (!prompt) throw new Error('message is required');
    const startedAt = this.now();
    // Every invocation needs a replay-stable identity, including slash commands.
    // Streamed results use this id as the durable refetch key after dispatch.
    const codingRunId = normalizeText(providedRunId)
      || normalizeText(request.codingRunId || request.coding_run_id)
      || `coding-${this.idFactory()}`;
    const { createControllerTurnRecorder, runDurableGoalWithLedger } = require('./turn-ledger/controller-integration');
    const command = await dispatchCodingCommand({ prompt, request, onEvent, signal });
    if (command.handled) {
      const recorder = await createControllerTurnRecorder({
        request, codingRunId, prompt, mode: 'command', brainOwnerClient: this.brainOwnerClient, onEvent,
      });
      const response = buildCommandResponse(command.result, {
        command: command.command,
        codingRunId,
        startedAt,
        now: this.now,
      });
      await recorder?.finalizeCommand({ output: response.output || response.reply, command: command.command });
      return response;
    }
    let degradedNotice = null;
    const durableSessionId = normalizeText(request.ctmSessionId || request.ctm_session_id);
    if (this.durableGoalsEnabled && durableSessionId) {
      const durableCwd = resolveCodingCwd(request);
      const support = await this.workspaceRevisionSupport({ cwd: durableCwd });
      if (support?.supported === true && await this._durableGoalWanted(durableSessionId, request)) {
        return runDurableGoalWithLedger({
          request, codingRunId, prompt, brainOwnerClient: this.brainOwnerClient, onEvent,
          run: (ledgerOnEvent) => this._runDurableGoal(
            prompt, request, { codingRunId, startedAt, onEvent: ledgerOnEvent, signal, startSnapshot: support.snapshot },
          ),
        });
      }
      // An ordinary prompt with no goal behind it falls through to the plain
      // turn path below — answer returned, no contract, no goal card.
      if (support?.supported !== true) {
        await this._reconcileUnsupportedDurableAdmission(durableSessionId, support);
        degradedNotice = {
          kind: 'workspace_revision_degraded', reason: String(support?.reason || 'unknown'),
          detail: String(support?.detail || ''), code: String(support?.code || ''), cwd: durableCwd,
        };
        if (typeof onEvent === 'function') onEvent({ type: 'workspace_revision_degraded', ...degradedNotice });
      }
    }
    // Callers may supply a replay-stable turn id (CTM uses its durable user-message
    // UUID); otherwise allocate a fresh id for every invocation. Falling back to
    // agentSessionId/session_id caused every later turn in a chat to collide with
    // the first terminal journal entry.
    const runSessionId = this._runSessionId(request, codingRunId); const objectiveContract = this._objectiveContract({ objectiveText: prompt, contractVersion: 1, sessionId: runSessionId, runtimeTurnId: codingRunId, source: 'user', request });
    const cwd = resolveCodingCwd(request);
    const attachments = parseAndValidateAttachments(
      request.attachments || request.attachmentData || request.attachment_data,
      { allowed: ALL_ALLOWED }
    );
    const pendingTurnRecorder = createControllerTurnRecorder({
      request, codingRunId, prompt, attachments, objectiveContract, brainOwnerClient: this.brainOwnerClient, onEvent,
    });
    const turnRecorder = pendingTurnRecorder ? await pendingTurnRecorder : null;
    if (degradedNotice) await turnRecorder?.notice?.(degradedNotice);
    // Provider resolution can throw pre-model, so it shares the turn-ledger try/catch/finally below; these stay null until assigned there.
    let agentRunObservation = null;
    let turnLedgerError = null;
    const inputQueue = request.inputQueue || new InputQueue();
    for (const key of this.steeringMessageIds) {
      if (key.startsWith(`${codingRunId}:`)) this.steeringMessageIds.delete(key);
    }
    this.inputQueues.set(codingRunId, inputQueue);
    this.activeRuns.add(codingRunId);
    let contextSnapshot = request.contextSnapshot || request.context_snapshot || null;
    let progress = null;
    let providerRoute = null;
    let result;
    try {
      agentRunObservation = require('../runtime/agent-run-observer').createCodingAgentRunObservation({
        factory: this.agentRunObserverFactory, request, codingRunId, cwd, brainOwnerClient: this.brainOwnerClient,
        onError: (error, phase) => this.lifecycleTelemetry.emit({ type: 'agent_run_observer_error', code: error?.code || 'AGENT_RUN_OBSERVER_ERROR', phase }),
      });
      progress = (event) => {
        if (event && event.type === 'context_snapshot' && event.contextSnapshot) {
          contextSnapshot = event.contextSnapshot;
        }
        turnRecorder?.observeProgress(event).catch((error) => { turnLedgerError ||= error; });
        agentRunObservation.observeProgress(event);
        if (typeof onEvent === 'function') onEvent(event);
      };
      providerRoute = await resolveCodingProviderForRequest(request);
      progress({
        type: 'coding_run_started',
        codingRunId,
        sessionId: request.session_id || request.chatSessionId || '',
        ctmSessionId: request.ctmSessionId || request.ctm_session_id || '',
        cwd,
        model: providerRoute.model || request.model || '',
        provider: providerRoute.providerClient?.type || request.provider || providerRoute.route?.provider || '',
        attachmentCount: attachments.length,
      });
      result = await this.runAgentLoop(prompt, buildCodingAttemptOptions(request, {
        cwd,
        providerRoute,
        signal,
        onProgress: progress,
        runSessionId,
        codingRunId,
        inputQueue,
        attachments,
        contextSnapshot,
        objectiveContract,
        brainOwnerClient: this.brainOwnerClient,
        turnRecorder,
      }));
    } catch (error) {
      try {
        const interrupted = error?.code === 'MEMDA_CANCELLED' || error?.name === 'AbortError';
        if (interrupted) {
          await turnRecorder?.finalizeInterrupted({ reason: 'user_stop', message: error?.message || 'Cancelled' });
        } else {
          await turnRecorder?.finalizeFailed({
            reason: error?.code || 'agent_runtime_failed',
            message: error?.message || String(error),
          });
        }
      } catch (ledgerError) {
        error.turnLedgerError = ledgerError?.message || String(ledgerError);
      }
      if (error?.code === 'MEMDA_CANCELLED' || error?.name === 'AbortError') {
        await agentRunObservation?.interrupt(error?.message || 'user_stop');
      } else {
        await agentRunObservation?.fail(error);
      }
      throw error;
    } finally {
      this.activeRuns.delete(codingRunId);
      this.inputQueues.delete(codingRunId);
      for (const key of this.steeringMessageIds) {
        if (key.startsWith(`${codingRunId}:`)) this.steeringMessageIds.delete(key);
      }
    }
    const { isInteractiveRun } = require('../coding-orchestrator');
    const interactive = isInteractiveRun(request);
    const outcome = deriveCodingOutcome(result, { prompt, interactive });
    let terminalOutcome = outcome;
    const { createOrdinaryFinalizationResult } = require('./ordinary-finalization-adapter');
    const typedFinalizationResult = createOrdinaryFinalizationResult({
      runId: codingRunId, objectiveContract, result, outcome,
      summary: result.output || result.stderr || outcome.failureDetail || outcome.reason || '',
    });
    // Codex-aligned: the model's answer IS the reply (whether or not files changed).
    // Only fall back to a gentle notice when the turn produced no real answer.
    const reply = outcome.reason === 'agent_finished_without_answer'
      ? makeIncompleteReadOnlyReply({ output: result.output, stderr: result.stderr })
      : (result.output || result.stderr || '');
    const { resume, remediation } = deriveResumeHandle(result, { prompt, codingRunId, outcome });
    const response = {
      ok: outcome.success,
      success: outcome.success,
      reply,
      output: result.output || '',
      stderr: result.stderr || '',
      model: result.model || providerRoute.model || request.model || '',
      provider: result.provider || providerRoute.providerClient?.type || request.provider || '',
      latencyMs: this.now() - startedAt,
      tokens: result.usage || {},
      cost: result.cost || 0,
      toolCalls: collectToolCalls(result),
      log: result.log || [],
      changedFiles: outcome.changedFiles,
      codingRunId,
      completion: outcome,
      outcome,
      // Separate from the load-bearing outcome object consumed by CTM.
      runOutcome: outcome.status === 'answered_from_context' ? outcome.status : (result.outcome || ''),
      runtimeMode: result.runtimeMode || '',
      sessionId: result.sessionId || codingRunId,
      contextSnapshot,
      externalActionLedger: result.externalActionLedger || { actions: [] },
      finalizationResult: typedFinalizationResult,
      resume,
      remediation,
      failureKind: outcome.status === 'failed' ? (outcome.reason || '') : '',
      failureDetail: outcome.failureDetail || '',
      finalAnswerAuthor: outcome.finalAnswerAuthor || null,
      hasAnswer: outcome.hasAnswer === true,
    };
    const agentRunFinalization = await agentRunObservation.finalize({ response, outcome });
    const { authorityMode, projectRunOutcome } = require('../runtime/agent-run-authority');
    terminalOutcome = projectRunOutcome(outcome, agentRunFinalization);
    response.ok = terminalOutcome.success;
    response.success = terminalOutcome.success;
    response.completion = terminalOutcome;
    response.outcome = terminalOutcome;
    response.agentRun = { authorityMode: authorityMode('run'), finalization: agentRunFinalization };
    progress({
      type: 'coding_outcome',
      codingRunId,
      status: terminalOutcome.status,
      success: terminalOutcome.success,
      reason: terminalOutcome.reason,
      changedFiles: terminalOutcome.changedFiles,
      verified: terminalOutcome.verified,
      hasAnswer: terminalOutcome.hasAnswer === true,
      finalAnswerAuthor: terminalOutcome.finalAnswerAuthor || null,
      failureDetail: terminalOutcome.failureDetail || '',
      providerError: terminalOutcome.providerError || null,
      runOutcome: response.runOutcome || '',
      latencyMs: response.latencyMs,
    });
    if (turnLedgerError) throw turnLedgerError;
    await turnRecorder?.finalize({ response, outcome: terminalOutcome });
    // Structured, actionable summary card payload (status · changed files · run
    // URLs). Emitted as its own event so CTM can persist + render it pinned above
    // the model's prose. See buildCodingSummary for the data sources.
    progress({
      type: 'coding_summary',
      codingRunId,
      ...buildCodingSummary({
        outcome: terminalOutcome,
        cwd,
        output: response.output || response.reply || '',
        toolCalls: response.toolCalls,
      }),
    });
    return response;
  }
}

const SLIM_TURN_RESULT_FIELDS = [
  'reply', 'output', 'messageId', 'model', 'provider', 'latencyMs',
  'latencyBreakdown', 'tokens', 'cost', 'completion', 'outcome',
  'runOutcome', 'changedFiles', 'codingRunId', 'sessionId', 'runtimeMode', 'resume',
  'remediation', 'stderr',
  'failureKind', 'failureDetail', 'finalAnswerAuthor', 'hasAnswer',
  'finalizationResult', 'agentRun',
];

function buildSlimTurnResult(result) {
  return Object.fromEntries(SLIM_TURN_RESULT_FIELDS.map((field) => [field, result?.[field]]));
}

module.exports = {
  CodingRunController,
  deriveCodingOutcome,
  deriveVerifiedState,
  deriveResumeHandle,
  buildCodingSummary,
  resolveCodingProvider,
  collectToolCalls,
  hasDeliveredFinalAnswer,
  buildSlimTurnResult,
};
