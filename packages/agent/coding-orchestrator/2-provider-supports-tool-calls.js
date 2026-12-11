// @a4-section coding-orchestrator/2-provider-supports-tool-calls -- moved verbatim from ../coding-orchestrator.js (V lines 1518-2652) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let CLI_RECOVERABLE_PROVIDER_ERROR_TYPES, CompactionService, bestEffortTelemetry, callName,
  checkFrontendStaticContracts, cliFallbackPolicy, codingMaxTokens, collectToolEvidence, errorSink,
  estimateMessagesTokens, estimateTokens, fsp, getLocalTools, isFrontendFile, isWithinDirectory, path,
  pathToFileURL, realpathBestEffort, resolveCompactionWindow, resolveFrontendEntrypoints,
  resolveResumeInputTokenSeed, runCompactionTransaction, runHeadless, safeTelemetry, toolResultSucceeded,
  validatorFailure, validatorPass;
srv.$mirrors({
  CLI_RECOVERABLE_PROVIDER_ERROR_TYPES: (v) => { CLI_RECOVERABLE_PROVIDER_ERROR_TYPES = v; },
  CompactionService: (v) => { CompactionService = v; },
  bestEffortTelemetry: (v) => { bestEffortTelemetry = v; }, callName: (v) => { callName = v; },
  checkFrontendStaticContracts: (v) => { checkFrontendStaticContracts = v; },
  cliFallbackPolicy: (v) => { cliFallbackPolicy = v; }, codingMaxTokens: (v) => { codingMaxTokens = v; },
  collectToolEvidence: (v) => { collectToolEvidence = v; }, errorSink: (v) => { errorSink = v; },
  estimateMessagesTokens: (v) => { estimateMessagesTokens = v; },
  estimateTokens: (v) => { estimateTokens = v; }, fsp: (v) => { fsp = v; },
  getLocalTools: (v) => { getLocalTools = v; }, isFrontendFile: (v) => { isFrontendFile = v; },
  isWithinDirectory: (v) => { isWithinDirectory = v; }, path: (v) => { path = v; },
  pathToFileURL: (v) => { pathToFileURL = v; }, realpathBestEffort: (v) => { realpathBestEffort = v; },
  resolveCompactionWindow: (v) => { resolveCompactionWindow = v; },
  resolveFrontendEntrypoints: (v) => { resolveFrontendEntrypoints = v; },
  resolveResumeInputTokenSeed: (v) => { resolveResumeInputTokenSeed = v; },
  runCompactionTransaction: (v) => { runCompactionTransaction = v; }, runHeadless: (v) => { runHeadless = v; },
  safeTelemetry: (v) => { safeTelemetry = v; }, toolResultSucceeded: (v) => { toolResultSucceeded = v; },
  validatorFailure: (v) => { validatorFailure = v; }, validatorPass: (v) => { validatorPass = v; },
});
// @a4-prelude-end

function providerSupportsToolCalls(provider) {
  if (!provider) return true;
  if (provider.capabilities?.tools === false) return false;
  try {
    const registry = require('./llm/registry');
    registry.ensureBootstrapped();
    const manifestTools = registry.get(provider.type)?.manifest?.capabilities?.tools;
    if (manifestTools === false) return false;
  } catch { /* expected: llm/registry bootstrap + manifest lookup — a provider with no registered manifest, or a registry that cannot bootstrap, declares no tools:false; tool calls stay enabled (the provider's own capabilities flag above already had its say) */ }
  return true;
}

function positiveNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// The one resolver. Always returns tokens > 0 (explicit ->
// route-override/model-facts -> FLOOR_CONTEXT_WINDOW, unverified) plus the
// source it came from — callers pass BOTH into CompactionService so an
// unverified (floor) budget is visible wherever it's logged, never a silent
// 200000 guess indistinguishable from a verified one.
function resolveCodingContextWindow(provider, modelId, opts = {}) {
  return resolveCompactionWindow({
    modelId,
    providerId: provider?.type || opts.provider,
    contextWindow: opts.compactionContextWindow || opts.contextWindow || opts.modelContextWindow || opts.maxContextTokens,
  });
}

function createInitialLlmParams(opts = {}, maxTokens = codingMaxTokens()) {
  // An optional per-call response-token CEILING. Slow local models (MLX/Ollama)
  // spend most of their wall-clock decoding; capping output tokens is the main
  // latency lever. It only ever LOWERS the budget — never raises it above the
  // caller's default — so production callers that omit it are unaffected.
  const cap = Number(opts.maxResponseTokens);
  const effectiveMaxTokens = Number.isFinite(cap) && cap > 0 ? Math.min(maxTokens, cap) : maxTokens;
  const params = { maxTokens: effectiveMaxTokens };
  if (Object.prototype.hasOwnProperty.call(opts, 'temperature')) params.temperature = opts.temperature;
  if (Object.prototype.hasOwnProperty.call(opts, 'thinking')) params.thinking = opts.thinking;
  if (Object.prototype.hasOwnProperty.call(opts, 'reasoningEffort')) params.reasoningEffort = opts.reasoningEffort;
  if (Object.prototype.hasOwnProperty.call(opts, 'keepAlive')) params.keepAlive = opts.keepAlive;
  if (opts.options && typeof opts.options === 'object') params.options = { ...opts.options };
  return params;
}

function providerTypeOf(provider) {
  if (!provider) return '';
  if (typeof provider === 'string') return provider;
  return provider.type || provider.provider || provider.id || '';
}

function isFastGemma4ModelId(model) {
  return /^gemma4:e4b(?:$|[-:])/i.test(String(model || ''));
}

// How long Ollama keeps the model resident after a request.
//
// This used to be '30m'. Two things make that expensive in a way the number does not suggest:
//
//  1. On Apple Silicon the model loads onto the GPU, and GPU memory is UNIFIED — so a resident
//     model is WIRED. Wired pages cannot be swapped or compressed; they are a hole punched in the
//     machine. gemma4:e4b is 9.7GB of a 64GB box that cannot be reclaimed under pressure.
//  2. Every turn re-arms the timer (see the keepAlive passed on each request below), so an ACTIVE
//     session stays warm under any value comfortably above the gap between turns. The extra 25
//     minutes only bought warmth across IDLE gaps — and paid 9.7GB of wired memory for it, long
//     after the session ended.
//
// Before this default existed, Memda sent no keep_alive at all and got Ollama's own documented
// default of 5m. Restoring that: an active session is unaffected (each turn re-arms), and the
// memory comes back promptly once you stop. Raise MEMDA_OLLAMA_CODING_KEEP_ALIVE if you would
// rather trade the RAM for a warm model across long idle gaps.
const DEFAULT_OLLAMA_CODING_KEEP_ALIVE = '5m';

function ollamaKeepAliveForRun(opts = {}) {
  if (Object.prototype.hasOwnProperty.call(opts, 'keepAlive')) return opts.keepAlive;
  return process.env.MEMDA_OLLAMA_CODING_KEEP_ALIVE
    || process.env.OLLAMA_KEEP_ALIVE
    || DEFAULT_OLLAMA_CODING_KEEP_ALIVE;
}

async function maybePrewarmLocalOllama({ provider, model, opts = {}, emitProgress }) {
  if (providerTypeOf(provider) !== 'ollama') return null;
  if (!isFastGemma4ModelId(model)) return null;
  if (opts.prewarm === false || opts.ollamaPrewarm === false) return null;
  if (typeof provider?.prewarm !== 'function') return null;

  const started = Date.now();
  const keepAlive = ollamaKeepAliveForRun(opts);
  emitProgress?.({
    phase: opts.mode || 'executing',
    step: -1,
    message: `Prewarming Ollama model ${model}...`,
    detail: { provider: 'ollama', model, keepAlive },
  });
  try {
    const result = await provider.prewarm({
      model,
      keepAlive,
      timeoutMs: opts.prewarmTimeoutMs || opts.ollamaPrewarmTimeoutMs || 120000,
    });
    emitProgress?.({
      phase: opts.mode || 'executing',
      step: -1,
      message: `Prewarmed Ollama model ${model} in ${((Date.now() - started) / 1000).toFixed(1)}s`,
      detail: { provider: 'ollama', model, keepAlive, result },
    });
    return result;
  } catch (err) {
    emitProgress?.({
      phase: opts.mode || 'executing',
      step: -1,
      message: `Ollama prewarm failed: ${String(err?.message || err).slice(0, 120)}`,
      detail: { provider: 'ollama', model, keepAlive },
    });
    return null;
  }
}

function emitOllamaTurnTiming({ emitProgress, provider, model, phase, step, startedAt, usage, params, toolsCount }) {
  if (providerTypeOf(provider) !== 'ollama') return;
  const latencyMs = Date.now() - startedAt;
  emitProgress?.({
    phase,
    step,
    message: `Ollama turn completed in ${(latencyMs / 1000).toFixed(1)}s`,
    detail: {
      provider: 'ollama',
      model,
      latencyMs,
      inputTokens: usage?.input || 0,
      outputTokens: usage?.output || 0,
      genTokPerSec: usage?.genTokPerSec ?? null,
      prefillTokPerSec: usage?.prefillTokPerSec ?? null,
      numCtx: params?.options?.num_ctx ?? null,
      maxTokens: params?.maxTokens ?? null,
      keepAlive: params?.keepAlive ?? null,
      toolsCount: toolsCount ?? null,
    },
  });
}

function createCodingCompactionService(provider, modelId, opts = {}) {
  if (opts.autoCompact === false || opts.compaction === false || opts.disableCompaction === true) return null;
  if (String(process.env.MEMDA_CODING_AUTO_COMPACT || '').trim() === '0') return null;
  if (opts.compactionService) return opts.compactionService;
  const windowFacts = resolveCodingContextWindow(provider, modelId, opts);
  return new CompactionService({
    provider,
    model: modelId,
    contextWindow: windowFacts.tokens,
    contextWindowSource: windowFacts.source,
    threshold: opts.compactionThreshold,
    tailTokenBudget: opts.compactionTailTokenBudget,
    keepRecentUserTurns: opts.compactionKeepRecentUserTurns,
  });
}

// A `stop` user hook can refuse to let the run finish (e.g. "tests must
// pass"). Bounded: a flaky or unsatisfiable hook must not loop the agent
// forever — after MAX_STOP_HOOK_BOUNCES the honest-failure path proceeds.
const MAX_STOP_HOOK_BOUNCES = 3;

// The in-band bracketed-channel
// steering note issued (at most once per run, see repeatAskRedriven) when a
// repeat ask is about to be handed back with zero fresh evidence this run.
// Same [System: …] convention as the other model-directed-not-user-visible
// notes in this file (e.g. the max-steps wrap-up directive around :4691).
const REPEAT_ASK_REDRIVE_NOTE = '[System: this is a repeat of an earlier ask. Prior claims in context are not evidence. '
  + 'Re-verify through tools before answering; a repeat answer without new tool evidence will be '
  + 'delivered as unverified.]';

async function evaluateStopGate({ userHooks, log, sessionId, cwd, mode, turn, text }) {
  if (!userHooks || typeof userHooks.hasHooks !== 'function' || !userHooks.hasHooks('stop')) return null;
  const bounces = log._stopHookBounces || 0;
  if (bounces >= MAX_STOP_HOOK_BOUNCES) return null;
  const verdict = await userHooks.run('stop', { sessionId, cwd, mode, turn, text });
  if (verdict.decision !== 'deny') return null;
  log._stopHookBounces = bounces + 1;
  return {
    reason: verdict.reason,
    message: `A stop hook rejected finishing this task (attempt ${bounces + 1}/${MAX_STOP_HOOK_BOUNCES}): ${verdict.reason || 'no reason given'}\n` +
      'Address the issue, then finish. If it is genuinely unresolvable, explain the exact blocker in your final summary.',
  };
}

// A compaction journal's
// repoKey must resolve through repo-identity.js's --git-common-dir collapse
// (coding/repo-identity.js) so linked worktrees of one repo share a single
// journal key, and must never silently stringify a non-string caller
// value into "[object Object]". An already-resolved explicit key is
// trusted as-is (opts._journalRepoKey is set canonical by runAgentLoop;
// opts.repoKey may be a caller override) — only the previously-bare `cwd`
// fallback (e.g. the manual /compact path at coding/command-registry.js,
// which passes the raw chat request as opts and never sets a repoKey) is
// upgraded to canonicalRepoKey().
function resolveCompactionJournalRepoKey(candidates, cwd) {
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null || candidate === '') continue;
    if (typeof candidate !== 'string') {
      throw new TypeError(`journal repoKey must be a string (got ${Array.isArray(candidate) ? 'array' : typeof candidate})`);
    }
    return candidate;
  }
  return require('./coding/repo-identity').canonicalRepoKey(cwd);
}

async function maybeCompactCodingContext({
  messages,
  compactionService,
  systemPrompt = '',
  sessionId,
  cwd,
  transcript,
  events,
  emitProgress,
  mode,
  step = -1,
  sessionMemory,
  userHooks = null,
  reason = 'token_pressure',
  actualInputTokens = null,
  tools = [],
  planSnapshot = null,
  opts = {},
} = {}) {
  if (!compactionService || !Array.isArray(messages) || messages.length < 2) return null;
  // Count everything the provider actually bills as the prompt: the system
  // string AND the tool schemas. The message estimate alone misses the
  // tool-definition overhead (~10-20k for a tool-rich coding agent), so on the
  // first turn after a restart — when there is no real provider occupancy yet
  // (lastTurnRawUsage was reset to null) — a messages-only estimate read under
  // the 150k gate and skipped compaction while the real prompt was ~237k. With
  // system + tools folded in (and image-aware message counting), the no-usage
  // estimate is a true floor of the real prompt.
  const systemTokens = estimateTokens(systemPrompt || '')
    + (Array.isArray(tools) && tools.length ? estimateTokens(JSON.stringify(tools)) : 0);
  const estimatedInputTokens = systemTokens + estimateMessagesTokens(messages);
  // The provider's real occupancy from the prior turn (input + cache read +
  // cache creation). Feeding it to shouldPrune/shouldCompact lets compaction key
  // off the same number the UI shows on the context chip, instead of the
  // image-blind text estimate that let the window exceed 100%.
  let usage = Number.isFinite(actualInputTokens) && actualInputTokens > 0
    ? { input: actualInputTokens }
    : null;
  if (!usage) {
    // No real provider occupancy yet — this is pre-turn-0,
    // typically a resumed session whose history was seeded from the JSONL
    // transcript before any provider response came back. Never let the
    // trigger silently fall back to trusting the chars/4 estimate as ground
    // truth: try an independent real number first (a persisted snapshot the
    // caller can pass via opts.resumeContextTokens — the integration point
    // for CTM — or a cheap provider token count), and only
    // fall through to the SAME estimate shouldCompact/shouldPrune would
    // compute anyway (no behavior change) when neither is available, in
    // which case flag it as a degraded trigger instead of trusting it blind.
    const seed = await resolveResumeInputTokenSeed({
      persistedContextTokens: opts.resumeContextTokens,
      provider: opts.resumeTokenCountProvider || null,
      model: opts.modelId || opts.model || '',
      system: systemPrompt,
      messages,
      systemTokens,
    });
    // A `persisted_snapshot` seed is a CALLER'S claim (CTM's last
    // persisted usage number), not a live measurement — and it can be
    // stale. This is the failure mode this guards against: a stale/inflated persisted
    // occupancy figure alone tripped compaction of an essentially empty
    // (~43-token) history, twice, immediately before a doomed provider
    // call. Never trust that claim when our own estimate already says the
    // real history is comfortably below the compaction budget. A live
    // `provider_count` reading is a real measurement (not a caller claim)
    // and keeps the trust it always had.
    const compactedBudget = (compactionService.contextWindow || 0) * (compactionService.threshold || 0);
    const seedDistrusted = seed.source === 'persisted_snapshot'
      && compactedBudget > 0
      && estimatedInputTokens < compactedBudget * 0.5;
    if (seed.source !== 'chars_estimate' && !seedDistrusted) {
      usage = { input: seed.tokens };
      events?.emit?.('context.resume_seed', { sessionId, source: seed.source, tokens: seed.tokens });
    } else if (seedDistrusted) {
      events?.emit?.('context.resume_seed_distrusted', {
        sessionId, source: seed.source, seedTokens: seed.tokens, estimatedInputTokens,
      });
    } else if (seed.degraded && seed.tokens > systemTokens) {
      // Only worth flagging when there's real resumed history to worry
      // about — a brand-new short session's first turn degrades to the
      // same tiny estimate harmlessly.
      events?.emit?.('context.trigger_degraded_estimate', { sessionId, estimatedTokens: seed.tokens });
    }
  }
  let postPruneUsage = usage;
  compactionService.observeUsage?.({ messages, systemTokens, usage });

  // Cheap layer first: truncate OLD tool outputs before reaching for LLM
  // summarization. Rewriting old messages resets the prompt-cache prefix,
  // but pruning fires rarely (threshold crossing) and shrinks input enough
  // to amortize the one-turn cache miss.
  let pruneDetail = null;
  if (typeof compactionService.shouldPrune === 'function'
    && typeof compactionService.prune === 'function'
    && compactionService.shouldPrune({ messages, systemTokens, usage })) {
    const pruneResult = compactionService.prune(messages);
    if (pruneResult?.pruned && Array.isArray(pruneResult.messages)) {
      messages.splice(0, messages.length, ...pruneResult.messages);
      // The provider occupancy describes the pre-prune request. Subtract the
      // measured token savings, but retain its remaining high-water mark so
      // image/code/calibration blind spots still participate in max(actual,
      // current estimate) on the post-prune full-compaction check.
      const estimatedSavings = Math.max(
        0,
        (Number(pruneResult.tokensBefore) || 0) - (Number(pruneResult.tokensAfter) || 0),
      );
      postPruneUsage = usage
        ? { input: Math.max(0, usage.input - estimatedSavings) }
        : null;
      pruneDetail = {
        prunedBlocks: pruneResult.prunedBlocks,
        tokensBefore: pruneResult.tokensBefore,
        tokensAfter: pruneResult.tokensAfter,
      };
      events?.emit?.('context.pruned', { sessionId, reason, ...pruneDetail });
      emitProgress?.({
        phase: mode || 'executing',
        step,
        message: `Pruned ${pruneResult.prunedBlocks} old tool output(s) (~${Math.max(0, pruneResult.tokensBefore - pruneResult.tokensAfter)} tokens)`,
        detail: pruneDetail,
      });
    }
  }

  if (!compactionService.shouldCompact({ messages, systemTokens, usage: postPruneUsage })) {
    return pruneDetail ? { compacted: false, pruned: true, ...pruneDetail } : null;
  }

  emitProgress?.({
    phase: mode || 'executing',
    step,
    message: 'Compacting coding context...',
  });

  if (userHooks?.runObserved) await userHooks.runObserved('pre_compact', { sessionId, cwd, reason });

  const compactionState = opts.compactionState || messages;
  const result = await runCompactionTransaction({
    messages,
    compactionService,
    sessionId,
    cwd,
    reason,
    transcript,
    durability: opts.compactionDurability || '',
    sessionMemory,
    signal: opts.signal || opts.abortSignal || null,
    state: compactionState,
    trace: opts.compactionTrace || null,
    generation: opts.currentContextSnapshot?.compactionGeneration
      ?? opts.contextSnapshot?.compactionGeneration
      ?? opts.compactionGeneration
      ?? 0,
    sourceSnapshotId: opts.currentContextSnapshot?.snapshotId
      || opts.contextSnapshot?.snapshotId
      || '',
    provider: compactionService.provider,
    model: compactionService.model,
    journal: {
      brain: opts.brain || null,
      dispatcher: opts.journalDispatcher || null,
      runId: opts._journalRunId || sessionId,
      sessionId: opts._journalSessionId || sessionId,
      repoKey: resolveCompactionJournalRepoKey([opts._journalRepoKey, opts.repoKey], cwd),
    },
    onLifecycle: (lifecycle) => events?.emit?.('context.compaction_lifecycle', { sessionId, ...lifecycle }),
    prepareOptions: {
      tailMode: opts.compactionTailMode || 'preserve',
      tailTokenBudget: opts.compactionTailTokenBudget,
      keepRecentUserTurns: opts.compactionKeepRecentUserTurns,
      continuePrompt: opts.compactionContinuePrompt,
      grounding: opts.compactionGrounding || extractGroundingForCompaction(systemPrompt),
      planSnapshot,
      enforceShrinkGuard: true,
      state: compactionState,
    },
  });
  if (!result?.compacted || !Array.isArray(result.messages)) {
    if (result?.code === 'MEMDA_COMPACTION_INSUFFICIENT_SHRINK') {
      events?.emit?.('context.compaction_aborted', {
        sessionId,
        reason: result.reason,
        code: result.code,
        tokensBefore: result.tokensBeforeCompaction,
        tokensAfter: result.tokensAfterCompaction,
      });
      emitProgress?.({
        phase: mode || 'executing',
        step,
        message: result.message,
        detail: { code: result.code, reason: result.reason },
      });
    }
    return result;
  }

  const detail = {
    compactionId: result.metadata?.compactionId || '',
    reason,
    estimatedInputTokens,
    tokensBefore: result.tokensBeforeCompaction,
    tokensAfter: result.tokensAfterCompaction,
    compactedMessages: result.metadata?.compacted_message_count || 0,
    retainedMessages: result.metadata?.retained_message_count || 0,
    tailMode: result.metadata?.tail_mode || '',
  };
  events?.emit?.('context.overflow', { tokens: result.tokensBeforeCompaction, sessionId });
  events?.emit?.('context.compacted', { sessionId, ...detail });
  emitProgress?.({
    phase: mode || 'executing',
    step,
    message: `Context compacted (${detail.compactedMessages} messages summarized)`,
    detail,
  });
  return result;
}

function extractGroundingForCompaction(systemPrompt = '') {
  const text = String(systemPrompt || '');
  const blocks = [];
  for (const tag of ['env', 'session_anchor', 'session_workspaces', 'working_set', 'session_plan']) {
    const re = new RegExp(`<${tag}>[\\s\\S]*?<\\/${tag}>`, 'i');
    const match = text.match(re);
    if (match) blocks.push(match[0]);
  }
  return blocks.length
    ? `<system-reminder>Post-compaction canonical session grounding follows. Trust it as current run state.\n${blocks.join('\n\n')}\n</system-reminder>`
    : '';
}

// The existing env off-switch stays here; the list check lives in coding/cli-fallback-policy.js.
function shouldAutoFallbackToCli(args = {}) {
  return process.env.MEMDA_CODING_AUTO_CLI_FALLBACK !== '0' && cliFallbackPolicy.shouldAutoFallbackToCli(args);
}

function isProviderFailureRecoverableByCli(providerError) {
  const type = String(providerError?.type || '').toLowerCase();
  return CLI_RECOVERABLE_PROVIDER_ERROR_TYPES.has(type);
}

async function runCliFallback(prompt, opts = {}, { sid, cwd, reason, fromProvider, model, runtimeMode } = {}) {
  // A CLI-backed provider is already an execution-route decision, not a
  // request to emulate an HTTP tool-calling client. Preserve that decision at
  // the runner boundary (notably, codex_cli auth must execute through Codex).
  const runnerId = opts.agentRunner
    || opts.agent_runner
    || (fromProvider === 'codex-cli' ? 'codex' : 'claude-code');
  if (opts.onProgress) {
    opts.onProgress({
      type: 'cli_fallback',
      phase: opts.mode || 'executing',
      step: -1,
      message: `Falling back to ${runnerId}`,
      detail: { reason, fromProvider },
    });
  }
  // Forward the run's auto-approval intent to the spawned CLI: an explicit
  // opts.permissionMode wins, else headlessPolicy:'allow' (or a benchmark run) maps
  // to bypassPermissions; any other policy leaves permissionMode undefined HERE — but
  // that no longer means "ask-mode, unbounded":
  // buildClaudeArgs now defaults an absent permissionMode to the CLI's
  // restrictive, non-interactive-safe 'plan' posture instead of an ask-prompt no one
  // headless can answer.
  const effectiveHeadlessPolicy = opts.headlessPolicy || (opts.benchmark ? 'allow' : 'reject');
  const permissionMode = opts.permissionMode
    || (effectiveHeadlessPolicy === 'allow' ? 'bypassPermissions' : undefined);
  const headlessRunner = typeof opts._runHeadless === 'function' ? opts._runHeadless : runHeadless;
  // This used to
  // replay result.toolCalls as synthetic progress events AFTER the CLI child had
  // already exited — which meant zero narration reached the user while the turn ran.
  // Runners that support it (codex.js)
  // now stream `cli_fallback_tool`/`cli_fallback_notice`/`cli_fallback_message`
  // progress events THEMSELVES, in real time, via this same onProgress sink — so
  // the post-exit replay is deleted outright rather than kept as a duplicate.
  const result = await headlessRunner(prompt, {
    cwd,
    sessionId: sid,
    timeoutMs: opts.timeoutMs,
    budgetUsd: opts.budgetUsd,
    runnerId,
    model,
    mode: opts.mode || 'build',
    permissionMode,
    maxTurns: opts.maxTurns,
    onProgress: opts.onProgress,
  });
  return {
    // This path delegates to a separate CLI agent (headlessRunner)
    // entirely outside the harness's own completion-audit/finalization
    // machinery, so there is no in-loop or deciding audit to report here —
    // both stay null unless the delegated result already carries them.
    completionAudit: null,
    completionAuditInLoop: null,
    finalAnswerAuthor: String(result?.output || '').trim() ? 'model' : 'none',
    finalAnswerHarnessReason: null,
    ...result,
    provider: result.provider || result.providerType || fromProvider,
    model: result.model || model,
    runtimeMode: runtimeMode?.id || runtimeMode,
    fallback: {
      runnerId,
      fromProvider: fromProvider || null,
      reason: String(reason || '').slice(0, 500),
    },
  };
}

/**
 * Writes state object to JSON file.
 */
async function writeCheckpoint(filePath, state) {
  await fsp.writeFile(filePath, JSON.stringify(state, null, 2), 'utf8');
}

/**
 * Reads and parses JSON state file.
 */
async function readCheckpoint(filePath) {
  const raw = await fsp.readFile(filePath, 'utf8');
  return JSON.parse(raw);
}

/**
 * Formats a report object as human-readable string.
 */
function formatReport(report) {
  const lines = [];

  lines.push(`Status: ${report.success ? 'SUCCESS' : 'FAILED'}`);

  if (report.branch) {
    lines.push(`Branch: ${report.branch}`);
  }

  if (report.commit) {
    lines.push(`Commit: ${report.commit}`);
  }

  if (report.error) {
    lines.push(`Error: ${report.error}`);
  }

  if (report.concerns && report.concerns.length > 0) {
    lines.push('Concerns:');
    for (const concern of report.concerns) {
      lines.push(`  - ${concern}`);
    }
  }

  if (report.summary) {
    lines.push(`Summary: ${report.summary}`);
  }

  return lines.join('\n');
}

function screenshotTrackerHook(sink) {
  return async (_ctx, toolName, _args, result) => {
    if (toolName === 'browser_screenshot' && result && result.ok === true && result.path) {
      sink.push({
        path: result.path,
        viewport: result.viewport || 'desktop',
        width: result.width || null,
        height: result.height || null,
        url: result.url || null,
        size: result.size || null,
        ts: Date.now(),
      });
    }
    return result;
  };
}

// Detect 0-byte content files in the agent's changed set. Skips:
// - dotfiles (.gitignore, .DS_Store, etc.)
// - known empty placeholders (e.g., __init__.py, py.typed)
// - directories (changed dirs sometimes appear in `git status` output)
//
// Returns relative paths of suspect empties. An empty index.html, .css,
// .js, .py, .md, etc. is almost always a truncated write — these are
// what the orchestrator should retry.
const EMPTY_PLACEHOLDER_NAMES = new Set([
  '__init__.py',
  'py.typed',
  '.gitkeep',
  '.keep',
]);

async function collectEmptyChangedFiles(cwd, changedFiles) {
  const empties = [];
  for (const relPath of changedFiles || []) {
    if (!relPath || typeof relPath !== 'string') continue;
    const base = relPath.split('/').pop();
    if (!base) continue;
    if (base.startsWith('.')) continue;
    if (EMPTY_PLACEHOLDER_NAMES.has(base)) continue;
    const abs = path.isAbsolute(relPath) ? relPath : path.join(cwd, relPath);
    try {
      const stat = await fsp.stat(abs);
      if (stat.isFile() && stat.size === 0) {
        empties.push(relPath);
      }
    } catch {
      // expected: a stat failure (e.g. the file was deleted between the walk and
      // the stat) is not an "empty file" signal — skip it rather than mis-report
    }
  }
  return empties;
}

function changedFilesTouchFrontend(files = []) {
  return (files || []).some((file) => isFrontendFile(file));
}

function emitAcceptanceValidatorProgress(onProgress, event = {}) {
  const payload = {
    type: 'acceptance_validator',
    phase: 'validating',
    step: event.step ?? -1,
    validator: event.validator || '',
    status: event.status || '',
    message: event.message || '',
    detail: event.detail || {},
  };
  bestEffortTelemetry('coding.acceptance_validator.progress', () => onProgress?.(payload));
  bestEffortTelemetry('coding.acceptance_validator.track', () => safeTelemetry()?.track?.('coding_acceptance_validator', {
    validator: payload.validator,
    status: payload.status,
    task_kind: event.taskKind || '',
    failures: event.failures || 0,
  }));
}

// Sibling to validatorPass/validatorFailure (packages/agent/coding/acceptance-contract.js),
// intentionally NOT added there — this file's scope excludes
// acceptance-contract.js, which other work is not touching either. Matches
// the {name, ok, message, detail} shape those two use exactly, plus an
// additive `status` field so callers/telemetry can distinguish "skipped for
// a structural host reason" from a genuine pass. `ok: true` is deliberate: a
// skip must never set report.ok = false.
function validatorSkipped(name, message, detail = {}) {
  return {
    name,
    ok: true,
    status: 'skipped_capability_unavailable',
    message,
    detail,
  };
}

function screenshotEvidenceExists(screenshots = [], toolCallHistory = []) {
  if (Array.isArray(screenshots) && screenshots.some((shot) => shot && (shot.path || shot.url))) return true;
  return (toolCallHistory || []).some((call) => (
    callName(call) === 'browser_screenshot' && toolResultSucceeded(call)
  ));
}

async function runAcceptanceValidators({
  cwd,
  contract,
  changedFiles = [],
  screenshots = [],
  toolCallHistory = [],
  autoBrowser = false,
  requireBrowserRuntime = false,
  onProgress,
  step = -1,
} = {}) {
  const validators = [];
  const concerns = [];
  const report = {
    ok: true,
    validators,
    concerns,
    frontend: null,
  };
  if (!contract?.requiresFrontendValidation) return report;

  emitAcceptanceValidatorProgress(onProgress, {
    step,
    validator: 'frontend.static_contract',
    status: 'started',
    taskKind: contract.taskKind,
  });
  const staticVerdict = checkFrontendStaticContracts(cwd, changedFiles);
  report.frontend = { static: staticVerdict };
  if (!staticVerdict.ok) {
    const failure = validatorFailure(
      'frontend.static_contract',
      `Frontend static contract failed: ${staticVerdict.concerns.slice(0, 3).join('; ')}`,
      staticVerdict
    );
    validators.push(failure);
    concerns.push(...staticVerdict.concerns);
    emitAcceptanceValidatorProgress(onProgress, {
      step,
      validator: failure.name,
      status: 'failed',
      message: failure.message,
      taskKind: contract.taskKind,
      failures: staticVerdict.concerns.length,
    });
    report.ok = false;
    return report;
  }
  validators.push(validatorPass('frontend.static_contract', 'Frontend static contract passed', staticVerdict));
  emitAcceptanceValidatorProgress(onProgress, {
    step,
    validator: 'frontend.static_contract',
    status: 'passed',
    taskKind: contract.taskKind,
  });

  // A validator may not fail a run for evidence the host structurally
  // cannot produce. On a browser-incapable host, browser_screenshot and
  // browser_smoke_test can never succeed, so `frontend.screenshot_evidence`
  // and `frontend.browser_runtime` would otherwise fail EVERY frontend task
  // unconditionally — the shape of a live session's "Unsolved / Blocked"
  // report. Probed once per invocation (never once per validator) and reused
  // by both branches below. This is non-negotiable: when the capability IS
  // available, this block is a no-op and the healthy-host code path below is
  // byte-identical to what it was before.
  let browserCapabilityGap = null;
  try {
    // eslint-disable-next-line global-require
    const { getCapability } = require('./coding/host-capabilities');
    const verdict = await getCapability('browser.headless');
    if (verdict.state === 'unavailable') browserCapabilityGap = verdict;
  } catch (err) {
    // HANDLE: host-capabilities.getCapability() is documented to never
    // throw (probe failures normalize to a verdict), but a require() failure
    // here is still possible in principle. Fail OPEN — treat the capability
    // as available/unknown rather than skipping validators on a module load
    // error, which is exactly the "everything passes" failure mode
    // that the fail-open reset below guards against.
    browserCapabilityGap = null;
    errorSink.report('coding-orchestrator', 'frontend-capability-probe', err, { validator: 'frontend.screenshot_evidence' });
  }

  if (browserCapabilityGap) {
    const remedy = browserCapabilityGap.remedy || 'no remedy provided by the capability probe';
    const gapMessage = `[frontend-visual] Skipped screenshot/browser-runtime validation: capability 'browser.headless' is unavailable `
      + `(reason: ${browserCapabilityGap.reason || 'unknown'}) — ${browserCapabilityGap.detail || 'no detail'} Remedy: ${remedy}`;
    concerns.push(gapMessage);
    report.capabilityGaps = [browserCapabilityGap];

    const screenshotSkip = validatorSkipped(
      'frontend.screenshot_evidence',
      "Frontend screenshot validation skipped: capability 'browser.headless' is unavailable on this host",
      { capability: browserCapabilityGap }
    );
    validators.push(screenshotSkip);
    emitAcceptanceValidatorProgress(onProgress, {
      step,
      validator: 'frontend.screenshot_evidence',
      status: 'skipped',
      message: screenshotSkip.message,
      taskKind: contract.taskKind,
    });

    const runtimeSkip = validatorSkipped(
      'frontend.browser_runtime',
      "Frontend browser runtime validation skipped: capability 'browser.headless' is unavailable on this host",
      { capability: browserCapabilityGap }
    );
    validators.push(runtimeSkip);
    emitAcceptanceValidatorProgress(onProgress, {
      step,
      validator: 'frontend.browser_runtime',
      status: 'skipped',
      message: runtimeSkip.message,
      taskKind: contract.taskKind,
    });

    return report;
  }

  const hasScreenshot = screenshotEvidenceExists(screenshots, toolCallHistory);
  if (!hasScreenshot) {
    const failure = validatorFailure(
      'frontend.screenshot_evidence',
      'Frontend verification failed: no successful browser_screenshot evidence captured',
      { screenshots: screenshots.length }
    );
    validators.push(failure);
    concerns.push('[frontend-visual] No successful browser_screenshot evidence captured for frontend changes');
    report.ok = false;
  } else {
    validators.push(validatorPass('frontend.screenshot_evidence', 'Frontend screenshot evidence present', {
      screenshots: screenshots.length,
    }));
  }

  const smokeEvidence = collectToolEvidence(toolCallHistory, 'browser_smoke_test');
  const failedSmoke = smokeEvidence.find((item) => !item.ok);
  if (failedSmoke) {
    const failure = validatorFailure(
      'frontend.browser_runtime',
      'Frontend browser runtime smoke test failed',
      failedSmoke.result
    );
    validators.push(failure);
    concerns.push('[frontend-runtime] Browser runtime smoke test failed');
    report.ok = false;
    return report;
  }
  if (smokeEvidence.some((item) => item.ok)) {
    validators.push(validatorPass('frontend.browser_runtime', 'Frontend browser runtime smoke evidence present', {
      evidence: smokeEvidence.length,
    }));
    return report;
  }

  if (!requireBrowserRuntime) {
    validators.push(validatorPass('frontend.browser_runtime', 'Frontend browser runtime smoke deferred to final gate', {
      deferred: true,
    }));
    return report;
  }

  if (!autoBrowser) {
    const failure = validatorFailure(
      'frontend.browser_runtime',
      'Frontend verification failed: no successful browser_smoke_test evidence captured',
      {}
    );
    validators.push(failure);
    concerns.push('[frontend-runtime] No successful browser_smoke_test evidence captured');
    report.ok = false;
    return report;
  }

  const entrypoints = resolveFrontendEntrypoints(cwd, changedFiles);
  if (entrypoints.length === 0) {
    validators.push(validatorPass('frontend.browser_runtime', 'Frontend browser runtime smoke skipped: no HTML entrypoint found', {
      skipped: true,
    }));
    return report;
  }

  const localTools = getLocalTools();
  const smokeResults = [];
  for (const entrypoint of entrypoints.slice(0, 2)) {
    for (const viewport of ['desktop', 'mobile']) {
      emitAcceptanceValidatorProgress(onProgress, {
        step,
        validator: 'frontend.browser_runtime',
        status: 'started',
        taskKind: contract.taskKind,
        detail: { entrypoint, viewport },
      });
      const result = await localTools.browserSmokeTest({
        url: pathToFileURL(entrypoint).href,
        viewport,
        max_clicks: 25,
        settle_ms: 750,
      });
      smokeResults.push(result);
      if (!result.ok) {
        const failure = validatorFailure(
          'frontend.browser_runtime',
          `Frontend browser runtime smoke failed for ${path.relative(cwd, entrypoint)} (${viewport})`,
          result
        );
        validators.push(failure);
        concerns.push(...(result.failures || []).slice(0, 5).map((item) => (
          `[frontend-runtime] ${item.type || 'failure'} ${item.exception || item.args || item.errorText || item.error || ''}`.trim()
        )));
        if (concerns.length === 0) concerns.push(`[frontend-runtime] ${failure.message}`);
        report.ok = false;
        report.frontend.browserSmoke = smokeResults;
        emitAcceptanceValidatorProgress(onProgress, {
          step,
          validator: failure.name,
          status: 'failed',
          message: failure.message,
          taskKind: contract.taskKind,
          failures: result.failures?.length || 1,
        });
        return report;
      }
    }
  }
  report.frontend.browserSmoke = smokeResults;
  validators.push(validatorPass('frontend.browser_runtime', 'Frontend browser runtime smoke passed', {
    entrypoints: entrypoints.map((file) => path.relative(cwd, file)),
    runs: smokeResults.length,
  }));
  emitAcceptanceValidatorProgress(onProgress, {
    step,
    validator: 'frontend.browser_runtime',
    status: 'passed',
    taskKind: contract.taskKind,
  });
  return report;
}

function collectEditedFilePaths(toolName, args = {}, result = {}) {
  const editTools = new Set(['edit_file', 'write_file', 'apply_patch', 'multi_edit']);
  if (!editTools.has(toolName)) return [];
  const paths = [];
  const add = (value) => {
    if (typeof value === 'string' && value.trim()) paths.push(value.trim());
  };
  add(args.file_path);
  add(args.path);
  if (Array.isArray(args.files)) {
    for (const file of args.files) add(file?.file_path || file?.path || file);
  }
  if (Array.isArray(result.applied)) {
    for (const item of result.applied) add(item?.file || item?.path || item);
  }
  for (const key of ['added', 'modified', 'deleted']) {
    if (Array.isArray(result[key])) {
      for (const file of result[key]) add(file?.file || file?.path || file);
    }
  }
  add(result.path);
  return [...new Set(paths)];
}

async function resolveEditedFilePath(filePath, projectRoot) {
  const resolved = path.isAbsolute(filePath) ? filePath : path.join(projectRoot, filePath);
  return realpathBestEffort(resolved);
}

async function refreshFileTrackerForPaths(filePaths, sessionId, projectRoot) {
  if (!sessionId || !filePaths.length) return [];
  const warnings = [];
  try {
    const resolved = [];
    for (const rawPath of filePaths) {
      const filePath = await resolveEditedFilePath(rawPath, projectRoot);
      if (await isWithinDirectory(filePath, projectRoot)) resolved.push(filePath);
    }
    await require('./lib/isolated-local-tool').refreshIsolatedFileTracker(resolved, sessionId);
  } catch (err) {
    warnings.push(`Failed to refresh isolated file tracker: ${err.message}`);
  }
  return warnings;
}

function registerPostEditMiddleware({ mw, resolvedCwd }) {
  try {
    const { LSPManager, diagnosticReport } = require('./tools/lsp-client');
    const { Formatter } = require('./tools/formatter');

    const lspManager = new LSPManager({ cwd: resolvedCwd });
    const formatter = new Formatter({ cwd: resolvedCwd });
    getLocalTools().setLspManager(lspManager);

    mw.use('tool.after', async (ctx, toolName, args, result) => {
      const rawPaths = collectEditedFilePaths(toolName, args, result);
      if (!rawPaths.length) return result;
      const resolvedPaths = await Promise.all(rawPaths
        .map((filePath) => resolveEditedFilePath(filePath, resolvedCwd)));
      const filePaths = [...new Set((await Promise.all(resolvedPaths.map(async filePath => (
        await isWithinDirectory(filePath, resolvedCwd) ? filePath : null
      )))).filter(Boolean))];
      const extras = [];

      for (const filePath of filePaths) {
        try { await fsp.access(filePath); } catch { continue; }
        try {
          const formatResult = await formatter.formatFile(filePath);
          if (formatResult) extras.push(`[formatted with ${formatResult.formatter}]`);
        } catch { /* expected: formatter.formatFile on the just-edited file — the language's formatter binary may be absent or reject the file's syntax; the edit stands unformatted (no "[formatted with …]" extra) and the LSP diagnostics below still run */ }

        try {
          await lspManager.touchFile(filePath, true);
          const client = await lspManager.ensureClient(filePath);
          if (client) {
            const diags = client.getFileDiagnostics(filePath);
            const report = diagnosticReport(filePath, diags);
            if (report) extras.push(report);
          }
        } catch { /* expected: LSP touch/ensureClient/diagnostics for the edited file — no server exists for its language or the server died mid-run; the edit result simply carries no diagnostic report */ }
      }

      const trackingWarnings = await refreshFileTrackerForPaths(filePaths, args.sessionId || ctx.sessionId, resolvedCwd);
      if (trackingWarnings.length) extras.push(...trackingWarnings);

      if (extras.length > 0) {
        if (typeof result === 'string') return result + '\n\n' + extras.join('\n');
        if (result && typeof result === 'object') return { ...result, _lsp: extras.join('\n') };
      }
      return result;
    });
    return { lspManager };
  } catch {
    // LSP/Format deps not available -- continue without them
    return null;
  }
}

async function shutdownPostEditMiddleware(state) {
  if (state?.lspManager) {
    try { await state.lspManager.shutdown(); } catch { /* expected: lspManager.shutdown at middleware teardown — a language server that already exited rejects the shutdown request; nothing is left to stop and the manager reference is cleared below */ }
    if (getLocalTools().getLspManager() === state.lspManager) getLocalTools().setLspManager(null);
  }
}

// ─── Integration functions ───────────────────────────────────────────────────

// Manual `/compact` for an interactive coding session. Runs the existing
// CompactionService over the prior history (sans the "/compact" prompt itself),
// then writes a compaction part carrying the compacted messages so CTM's
// buildMemdaLlmContextMessages can durably reset the context next turn. Returns a
// runAgentLoop-shaped result whose `output` is the user-facing confirmation.
async function runManualCodingCompaction({ messages, compactionService, llm, modelId, opts, sid, cwd, transcript, emitProgress, runtimeMode, grounding = '' }) {
  const reply = (text) => ({
    success: true, output: text, stderr: '', sessionId: sid, exitCode: 0,
    usage: { input: 0, output: 0 }, costUsd: 0, provider: llm && llm.type, model: modelId,
    runtimeMode: runtimeMode && runtimeMode.id, finalAnswerDelivered: true, changedFiles: [],
  });
  // Truthful failure reply for the outright-failed path below: matches the
  // repo's existing `agent_runtime_failed` vocabulary (coding/coding-run-controller.js
  // deriveCodingOutcome — success:false + non-zero exitCode -> status:'failed',
  // reason:'agent_runtime_failed') instead of stamping a failed compaction as
  // a clean success.
  const replyFailed = (text) => ({
    success: false, output: '', stderr: text, sessionId: sid, exitCode: 1,
    usage: { input: 0, output: 0 }, costUsd: 0, provider: llm && llm.type, model: modelId,
    runtimeMode: runtimeMode && runtimeMode.id, finalAnswerDelivered: false, changedFiles: [],
  });

  // Compact the history BEFORE the "/compact" prompt (drop the trailing command turn).
  const history = Array.isArray(messages) ? messages.slice() : [];
  while (history.length) {
    const last = history[history.length - 1];
    const lc = last && typeof last.content === 'string' ? last.content.trim().toLowerCase() : '';
    if (last && last.role === 'user' && lc === '/compact') { history.pop(); continue; }
    break;
  }
  if (history.length < 4) {
    return reply('Nothing to compact yet — there is not enough conversation history.');
  }

  let svc = compactionService;
  if (!svc) {
    const { CompactionService } = require('./coding/compaction-service');
    const windowFacts = resolveCodingContextWindow(llm, modelId, opts);
    svc = new CompactionService({ provider: llm, model: modelId, contextWindow: windowFacts.tokens, contextWindowSource: windowFacts.source });
  }

  let result;
  try {
    const compactionState = opts.compactionState || messages;
    result = await runCompactionTransaction({
      messages,
      selectPrepareMessages: (capturedMessages) => capturedMessages.filter((message) => {
        const content = typeof message?.content === 'string' ? message.content.trim().toLowerCase() : '';
        return !(message?.role === 'user' && content === '/compact');
      }),
      compactionService: svc,
      sessionId: sid,
      cwd,
      reason: 'manual',
      transcript,
      durability: opts.compactionDurability || '',
      signal: opts.signal || opts.abortSignal || null,
      sessionMemory: opts.sessionMemory || null,
      state: compactionState,
      generation: opts.currentContextSnapshot?.compactionGeneration
        ?? opts.contextSnapshot?.compactionGeneration
        ?? opts.compactionGeneration
        ?? 0,
      sourceSnapshotId: opts.currentContextSnapshot?.snapshotId
        || opts.contextSnapshot?.snapshotId
        || '',
      provider: llm,
      model: modelId,
      journal: {
        brain: opts.brain || null,
        dispatcher: opts.journalDispatcher || null,
        runId: opts._journalRunId || sid,
        sessionId: opts._journalSessionId || sid,
        repoKey: resolveCompactionJournalRepoKey([opts._journalRepoKey, opts.repoKey], cwd),
      },
      onLifecycle: opts.onCompactionLifecycle || null,
      prepareOptions: {
        grounding: grounding || opts.compactionGrounding || '',
        state: compactionState,
      },
    });
  } catch (err) {
    // REPORT: an outright-thrown compaction is a failed turn, not a
    // successful one — do not stamp success:true/finalAnswerDelivered:true
    // over a compaction that never happened (see runManualCodingCompaction
    // header comment / replyFailed above).
    return replyFailed(`Compaction failed: ${err && err.message ? err.message : String(err)}`);
  }
  if (result?.status === 'failed' && result?.code !== 'COMPACTION_NOT_NEEDED') {
    return replyFailed(`Compaction failed: ${result.message || result.code}`);
  }
  if (!result || !result.compacted || !Array.isArray(result.messages)) {
    return reply('Nothing to compact yet — the conversation is still short.');
  }

  const before = result.tokensBeforeCompaction || 0;
  const after = result.tokensAfterCompaction || 0;
  const pct = before > 0 ? Math.max(0, Math.round((1 - after / before) * 100)) : 0;
  bestEffortTelemetry('coding.compact.progress', () => emitProgress?.({
    phase: 'executing',
    step: -1,
    message: 'Context compacted',
    detail: {
      tokensBefore: before,
      tokensAfter: after,
      reason: 'manual',
      summaryDegraded: Boolean(result.summaryDegraded),
      summaryDegradedReason: result.summaryDegradedReason || null,
    },
  }));

  // Truth-telling: a compaction that never reached the model (provider
  // error, malformed response, etc.) still degrades to a mechanical
  // fallback summary rather than hard-failing the turn — but the confirmation
  // text must say so and name why, instead of reading like a normal compaction.
  const degradedNote = result.summaryDegraded
    ? ` ⚠️ The model was NOT consulted — this used a mechanical (non-AI) summary because: ${result.summaryDegradedReason || 'the summarization call failed'}.`
    : '';

  return reply(`🗜️ Compacted the conversation — summarized older turns and kept the recent tail`
    + ` (~${before.toLocaleString()} → ~${after.toLocaleString()} tokens, ${pct}% smaller).`
    + ` New work continues from the summary.${degradedNote}`);
}
// @a4-epilogue-begin
srv.$provide({
  get providerSupportsToolCalls() { return providerSupportsToolCalls; },
  get positiveNumber() { return positiveNumber; },
  get resolveCodingContextWindow() { return resolveCodingContextWindow; },
  get createInitialLlmParams() { return createInitialLlmParams; },
  get providerTypeOf() { return providerTypeOf; },
  get ollamaKeepAliveForRun() { return ollamaKeepAliveForRun; },
  get maybePrewarmLocalOllama() { return maybePrewarmLocalOllama; },
  get emitOllamaTurnTiming() { return emitOllamaTurnTiming; },
  get createCodingCompactionService() { return createCodingCompactionService; },
  get MAX_STOP_HOOK_BOUNCES() { return MAX_STOP_HOOK_BOUNCES; },
  get REPEAT_ASK_REDRIVE_NOTE() { return REPEAT_ASK_REDRIVE_NOTE; },
  get evaluateStopGate() { return evaluateStopGate; },
  get resolveCompactionJournalRepoKey() { return resolveCompactionJournalRepoKey; },
  get maybeCompactCodingContext() { return maybeCompactCodingContext; },
  get extractGroundingForCompaction() { return extractGroundingForCompaction; },
  get shouldAutoFallbackToCli() { return shouldAutoFallbackToCli; },
  get isProviderFailureRecoverableByCli() { return isProviderFailureRecoverableByCli; },
  get runCliFallback() { return runCliFallback; }, get writeCheckpoint() { return writeCheckpoint; },
  get readCheckpoint() { return readCheckpoint; }, get formatReport() { return formatReport; },
  get screenshotTrackerHook() { return screenshotTrackerHook; },
  get collectEmptyChangedFiles() { return collectEmptyChangedFiles; },
  get changedFilesTouchFrontend() { return changedFilesTouchFrontend; },
  get validatorSkipped() { return validatorSkipped; },
  get runAcceptanceValidators() { return runAcceptanceValidators; },
  get collectEditedFilePaths() { return collectEditedFilePaths; },
  get resolveEditedFilePath() { return resolveEditedFilePath; },
  get registerPostEditMiddleware() { return registerPostEditMiddleware; },
  get shutdownPostEditMiddleware() { return shutdownPostEditMiddleware; },
  get runManualCodingCompaction() { return runManualCodingCompaction; },
}, 'fffffffffccffffffffffffffffffff');
}; // @a4-epilogue-end
