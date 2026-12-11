'use strict';

const crypto = require('node:crypto');

const DEFAULT_MIN_SCORE = 120;
const DEFAULT_MIN_MARGIN = 15;
const DEFAULT_LIMIT = 8;
// Modes, from most honest to most invasive:
//   off       — disabled.
//   audit     — observe candidates, never touch the call.
//   exemplar  — HONEST RAG (recommended): never mutate the call; surface
//               retrieved verified examples for prompt injection so the model
//               writes its OWN call (adapts params → generalizes).
//   assist    — fill ONLY missing fields from memory (model still drives).
//   apply     — replace the whole input with a remembered action. This is
//               deterministic replay, NOT model capability: passes produced
//               this way are flagged memory-mutated and excluded from
//               capability metrics (see eval-splits.hasSyntheticPass).
const MODES = new Set(['off', 'audit', 'exemplar', 'assist', 'apply']);
// Modes where memory substitutes the action rather than the model deciding it.
const MUTATING_MODES = new Set(['assist', 'apply']);
const SELECTORS = new Set(['store', 'replay', 'auto']);
const REPLAY_SELECTOR_TOOLS = new Set(['run_shell', 'apply_patch', 'edit_file', 'write_file']);

class ActionMemoryPolicy {
  constructor({
    store = null,
    mode = 'audit',
    selector = 'store',
    minScore = DEFAULT_MIN_SCORE,
    minMargin = DEFAULT_MIN_MARGIN,
    limit = DEFAULT_LIMIT,
    maxCandidates = DEFAULT_LIMIT,
    memoryLimit = 200,
    logger = console,
  } = {}) {
    this.store = store;
    this.mode = normalizeMode(mode);
    this.selector = normalizeSelector(selector);
    this.minScore = finiteNumber(minScore, DEFAULT_MIN_SCORE);
    this.minMargin = finiteNumber(minMargin, DEFAULT_MIN_MARGIN);
    this.limit = Math.max(1, Math.trunc(finiteNumber(limit, DEFAULT_LIMIT)));
    this.maxCandidates = Math.max(1, Math.trunc(finiteNumber(maxCandidates, this.limit)));
    this.memoryLimit = Math.max(1, Math.trunc(finiteNumber(memoryLimit, 200)));
    this.logger = logger;
  }

  async evaluateToolCall({
    call = {},
    context = {},
    model = {},
    sessionId = '',
    prompt = '',
  } = {}) {
    const clonedCall = cloneToolCall(call);
    const toolName = toolNameFromCall(clonedCall);
    const prediction = { name: toolName, input: clonedCall.input || {} };
    const baseDecision = {
      mode: this.mode,
      selector: this.selector,
      action: 'skip',
      accepted: false,
      selectedEntryId: '',
      selectedScore: null,
      candidateCount: 0,
      reasons: [],
      reason: '',
    };

    if (!this.store || this.mode === 'off' || !toolName) {
      return { call: clonedCall, decision: { ...baseDecision, reason: 'disabled_or_unavailable' }, candidates: [] };
    }

    const selected = await this.selectCandidate({ context, prediction, toolName });
    const selection = selected.selection || null;
    const candidates = selected.candidates || [];
    const selectedInput = safeObject(selection?.input);
    const canUseSelection = Boolean(selection?.accepted && selection?.tool === toolName && Object.keys(selectedInput).length);
    const decision = {
      ...baseDecision,
      selectedEntryId: selection?.id || '',
      selectedScore: Number.isFinite(Number(selection?.score)) ? Number(selection.score) : null,
      candidateCount: candidates.length,
      reasons: Array.isArray(selection?.reasons) ? selection.reasons.slice() : [],
      reason: canUseSelection ? 'candidate_selected' : 'no_accepted_candidate',
    };

    let preparedCall = clonedCall;
    decision.mutatedByMemory = false;
    if (this.mode === 'audit') {
      decision.action = 'observe';
      decision.accepted = false;
      decision.reason = selection?.id ? 'audit_only' : 'no_candidate';
    } else if (this.mode === 'exemplar') {
      // Honest RAG: never touch the call. Candidates are returned for the
      // caller to inject into the prompt as worked examples; the model still
      // emits its own tool call.
      decision.action = 'exemplar';
      decision.accepted = false;
      decision.exemplarCount = candidates.length;
      decision.reason = candidates.length ? 'exemplars_available' : 'no_candidate';
    } else if (canUseSelection && this.mode === 'assist') {
      const mergedInput = fillMissingFields(clonedCall.input || {}, selectedInput);
      preparedCall = { ...clonedCall, input: mergedInput };
      decision.action = 'assist';
      decision.accepted = true;
      decision.mutatedByMemory = true;
    } else if (canUseSelection && this.mode === 'apply') {
      preparedCall = { ...clonedCall, input: cloneJson(selectedInput) };
      decision.action = 'apply';
      decision.accepted = true;
      decision.mutatedByMemory = true;
    }

    // Empty retrieval is a no-op, not a "selection". Avoid filling the audit
    // table with one row per tool call when the store is empty or no policy
    // score gate matched anything.
    if (candidates.length > 0) {
      this.recordAudit({
        mode: this.mode,
        context,
        prediction,
        selected: selection ? { ...selection, accepted: decision.accepted } : null,
        candidates,
        reason: decision.reason,
        model,
        sessionId,
        prompt,
      });
    }

    return { call: preparedCall, decision, candidates };
  }

  async selectCandidate({ context, prediction, toolName }) {
    if ((this.selector === 'replay' || this.selector === 'auto') && REPLAY_SELECTOR_TOOLS.has(toolName)) {
      const replaySelected = await this.selectReplayCandidate({ context, prediction, toolName });
      if (replaySelected.selection || replaySelected.candidates?.length || this.selector === 'replay') {
        return replaySelected;
      }
    }
    if (!this.store?.selectActionMemoryCandidate) return { selection: null, candidates: [] };
    return await Promise.resolve(this.store.selectActionMemoryCandidate({
      context,
      prediction,
      toolName,
      minScore: this.minScore,
      minMargin: this.minMargin,
      limit: this.limit,
    })) || { selection: null, candidates: [] };
  }

  async selectReplayCandidate({ context = {}, prediction = null, toolName = '' } = {}) {
    if (!this.store?.searchActionMemoryCandidates) return { selection: null, candidates: [] };
    const example = replayExampleFromRuntimeContext(context, { toolName, prediction });
    try {
      // Replay selectors are legacy synchronous helpers. The isolated owner
      // adapter is intentionally asynchronous, so preload through that typed
      // boundary and give the pure selector an in-memory synchronous view.
      const loaded = await Promise.resolve(this.store.searchActionMemoryCandidates({
        context,
        prediction,
        toolName,
        limit: this.memoryLimit,
      })) || [];
      const replayStore = { searchActionMemoryCandidates: () => loaded };
      if (toolName === 'run_shell') {
        let runShellSelector = null; try { runShellSelector = require('./run-shell-command-selector'); } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; } // export: optional (memda/training is personal)
        // Degraded (OSS): the training selectors are tools-only, so a replay selection cannot be
        // derived; report "training absent" (no selection) rather than throwing.
        if (!runShellSelector) return { selection: null, candidates: [], reason: 'training-selector-absent' };
        const selected = runShellSelector.applyRunShellCommandSelection(example, prediction, {
          actionMemoryStore: replayStore,
          maxCandidates: this.maxCandidates,
          memoryLimit: this.memoryLimit,
        });
        return normalizeRunShellPolicySelection(selected, prediction);
      }
      let trajectorySelector = null; try { trajectorySelector = require('./trajectory-action-selector'); } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; } // export: optional (memda/training is personal)
      if (!trajectorySelector) return { selection: null, candidates: [], reason: 'training-selector-absent' };
      return trajectorySelector.applyTrajectoryActionSelection(example, prediction, {
        actionMemoryStore: replayStore,
        maxCandidates: this.maxCandidates,
        memoryLimit: this.memoryLimit,
        minScore: this.minScore,
      });
    } catch (err) {
      this.logger?.warn?.(`[action-memory] replay selector failed: ${err.message}`);
      return { selection: null, candidates: [] };
    }
  }

  /**
   * Honest RAG retrieval: return verified past actions as worked exemplars for
   * prompt injection. Does NOT mutate anything. Optionally re-ranks by embedding
   * similarity of the task text when an embedder is provided.
   * @returns {{ exemplars: object[], text: string }}
   */
  async retrieveExemplars({
    context = {},
    toolName = '',
    limit = 3,
    embedder = null,
    auditInjection = false,
    model = {},
    sessionId = '',
    prompt = '',
  } = {}) {
    if (!this.store?.searchActionMemoryCandidates) return { exemplars: [], text: '' };
    let candidates = [];
    try {
      candidates = await Promise.resolve(this.store.searchActionMemoryCandidates({
        context,
        prediction: toolName ? { name: toolName, input: {} } : null,
        toolName,
        limit: Math.max(limit, this.limit),
        positiveOnly: true,
      })) || [];
    } catch (err) {
      this.logger?.warn?.(`[action-memory] exemplar retrieval failed: ${err.message}`);
      return { exemplars: [], text: '' };
    }
    const ranked = await rerankByEmbedding(candidates, context, embedder, this.logger);
    const injectedCandidates = ranked.slice(0, Math.max(1, limit));
    const exemplars = injectedCandidates.map((candidate) => ({
      tool: candidate.tool || candidate.toolName || toolName,
      input: safeObject(candidate.input),
      outcome: candidate.outcomeStatus || candidate.outcome_status || 'unknown',
      score: Number.isFinite(Number(candidate.score)) ? Number(candidate.score) : null,
      source: candidate.sourceKind || candidate.source_kind || 'memory',
    }));
    if (auditInjection && this.mode === 'exemplar' && exemplars.length > 0 && String(sessionId || '').trim()) {
      const selected = injectedCandidates[0];
      const stableKey = JSON.stringify([
        String(sessionId),
        String(toolName || ''),
        String(prompt || context.taskText || context.task || context.taskPreview || ''),
      ]);
      this.recordAudit({
        id: `ams_inject_${crypto.createHash('sha256').update(stableKey).digest('hex').slice(0, 24)}`,
        mode: 'exemplar',
        context,
        prediction: toolName ? { name: toolName, input: {} } : null,
        selected: {
          ...selected,
          id: selected?.id || '',
          score: Number.isFinite(Number(selected?.score)) ? Number(selected.score) : null,
          accepted: false,
        },
        candidates: injectedCandidates,
        reason: 'exemplars_injected',
        model,
        sessionId,
        prompt,
      });
    }
    return { exemplars, text: formatExemplars(exemplars) };
  }

  recordAudit(row) {
    if (!this.store?.recordSelectionAudit) return null;
    try {
      return this.store.recordSelectionAudit(row);
    } catch (err) {
      this.logger?.warn?.(`[action-memory] failed to record selection audit: ${err.message}`);
      return null;
    }
  }
}

async function executeToolCallWithActionMemoryPolicy({
  call = {},
  context = {},
  model = {},
  sessionId = '',
  prompt = '',
  policy = null,
  execute,
} = {}) {
  if (typeof execute !== 'function') throw new Error('executeToolCallWithActionMemoryPolicy requires execute');
  const evaluated = policy?.evaluateToolCall
    ? await policy.evaluateToolCall({ call, context, model, sessionId, prompt })
    : { call: cloneToolCall(call), decision: { mode: 'off', action: 'skip', accepted: false }, candidates: [] };
  const execution = await execute(evaluated.call, evaluated.decision);
  if (execution && typeof execution === 'object') {
    const action = evaluated.decision?.action || 'skip';
    execution.actionMemory = {
      decision: evaluated.decision,
      candidateCount: evaluated.candidates.length,
      action,
      mutated: Boolean(evaluated.decision?.mutatedByMemory),
    };
    // A pass where memory replaced the model's whole action ('apply') is
    // deterministic replay, not model capability — tag it so honest eval
    // (eval-splits.hasSyntheticPass) excludes it from capability metrics.
    if (action === 'apply') {
      execution.memoryMutatedToolResults = Number(execution.memoryMutatedToolResults || 0) + 1;
    }
  }
  return execution;
}

function formatExemplars(exemplars = []) {
  if (!exemplars.length) return '';
  const lines = ['[MEMORY] Similar verified actions from past work (for reference — adapt to the current task, do not copy blindly):'];
  exemplars.forEach((ex, index) => {
    lines.push(`${index + 1}. ${ex.tool}(${compactJson(ex.input)})  → ${ex.outcome}`);
  });
  return lines.join('\n');
}

function compactJson(value) {
  try {
    const text = JSON.stringify(value ?? {});
    return text.length > 300 ? `${text.slice(0, 297)}...` : text;
  } catch {
    return '{}';
  }
}

function cosineSimilarity(a = [], b = []) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0; let na = 0; let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

async function rerankByEmbedding(candidates = [], context = {}, embedder = null, logger = console) {
  const taskText = String(context.taskText || context.task || context.taskPreview || '').trim();
  if (!embedder || typeof embedder.embed !== 'function' || !taskText || candidates.length <= 1) {
    return candidates;
  }
  try {
    const texts = [taskText, ...candidates.map((c) => String(c.taskPreview || c.task_preview || '').trim())];
    const vectors = await embedder.embed(texts);
    if (!Array.isArray(vectors) || vectors.length !== texts.length) return candidates;
    const queryVec = vectors[0];
    return candidates
      .map((candidate, index) => ({ candidate, sim: cosineSimilarity(queryVec, vectors[index + 1]) }))
      .sort((left, right) => (right.sim - left.sim) || ((Number(right.candidate.score) || 0) - (Number(left.candidate.score) || 0)))
      .map((entry) => entry.candidate);
  } catch (err) {
    logger?.warn?.(`[action-memory] embedding rerank failed: ${err.message}`);
    return candidates;
  }
}

function cloneToolCall(call = {}) {
  return {
    ...call,
    input: cloneJson(call.input || {}),
  };
}

function toolNameFromCall(call = {}) {
  return String(call.name || call.tool || '').trim();
}

function fillMissingFields(originalInput = {}, memoryInput = {}) {
  const merged = cloneJson(originalInput || {});
  for (const [key, value] of Object.entries(memoryInput || {})) {
    if (merged[key] === undefined || merged[key] === null || merged[key] === '') {
      merged[key] = cloneJson(value);
    }
  }
  return merged;
}

function cloneJson(value) {
  try {
    return JSON.parse(JSON.stringify(value ?? null));
  } catch {
    return value;
  }
}

function safeObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function finiteNumber(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function normalizeMode(mode) {
  const value = String(mode || 'audit').trim().toLowerCase();
  return MODES.has(value) ? value : 'audit';
}

function normalizeSelector(selector) {
  const value = String(selector || 'store').trim().toLowerCase();
  return SELECTORS.has(value) ? value : 'store';
}

function normalizeRunShellPolicySelection(selected = {}, prediction = null) {
  const candidates = (selected.candidates || []).map((candidate) => ({
    ...candidate,
    tool: 'run_shell',
    input: { command: candidate.command },
    id: candidate.memoryEntryId || '',
    candidateId: candidate.id || '',
    reasons: [
      candidate.reason,
      candidate.source,
      ...(candidate.memoryReasons || []),
    ].filter(Boolean),
  }));
  const selection = selected.selection || null;
  if (!selection?.command) return { selection: null, candidates };
  const matched = candidates.find((candidate) => candidate.command === selection.command) || {};
  return {
    selection: {
      id: selection.memoryEntryId || matched.id || '',
      candidateId: selection.id || matched.candidateId || '',
      tool: 'run_shell',
      input: {
        ...(prediction?.input || {}),
        command: selection.command,
      },
      score: finiteNumber(selection.score ?? matched.score, null),
      reasons: [
        selection.reason,
        selection.source,
        ...(selection.memoryReasons || matched.memoryReasons || []),
      ].filter(Boolean),
      sourceKind: selection.source,
      sourceRowId: selection.sourceRowId || matched.sourceRowId,
      sourceSessionId: selection.sourceSessionId || matched.sourceSessionId,
      sourceToolCallId: selection.sourceToolCallId || matched.sourceToolCallId,
      targetHint: selection.command,
      accepted: true,
    },
    candidates,
  };
}

function replayExampleFromRuntimeContext(context = {}, { toolName = '', prediction = null } = {}) {
  const labels = {
    workflow_family_id: context.familyId || context.workflowFamilyId || context.workflow_family_id || null,
    workflow_repo: context.repoKey || context.repo || context.workflowRepo || context.workflow_repo || null,
    workflow_intent: context.intent || context.workflowIntent || context.workflow_intent || null,
    tool_name: toolName || prediction?.name || null,
  };
  const verificationCommands = normalizeCommandList(
    context.verificationCommands || context.verification_commands || context.rememberedTaskCommands
  );
  if (verificationCommands.length) labels.verification_commands = verificationCommands;

  const stateLines = [
    ['tool sequence', context.sequence || context.stateSequence || context.toolSequence],
    ['last tool', context.lastTool || context.last_tool],
    ['recent shell commands', formatRecentShellCommands(context.recentShellCommands || context.recent_shell_commands)],
    ['known failures', formatListValue(context.knownFailures || context.known_failures)],
    ['verification status', context.verificationStatus || context.verification_status],
    ['remembered task commands', formatCommandList(context.rememberedTaskCommands || context.remembered_task_commands)],
    ['remembered workflow commands', formatCommandList(context.rememberedWorkflowCommands || context.remembered_workflow_commands)],
  ]
    .filter(([, value]) => value)
    .map(([label, value]) => `- ${label}: ${value}`);

  const taskText = String(context.taskText || context.task || context.userTask || context.taskPreview || '').trim();
  const content = [
    `Task:\n${taskText}`,
    '',
    'Current Memda state:',
    ...stateLines,
  ].join('\n').trim();

  return {
    labels,
    messages: [{ role: 'user', content }],
  };
}

function normalizeCommandList(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.map((item) => String(item || '').trim()).filter(Boolean);
  return String(value).split(/\n|,\s+(?=(?:cd |git |npm |node |pnpm |yarn |uv |rg |sed |python|pytest|cargo|go |make ))/i)
    .map((item) => item.trim())
    .filter(Boolean);
}

function formatCommandList(value) {
  return normalizeCommandList(value).join(', ');
}

function formatRecentShellCommands(value) {
  if (!value) return '';
  if (typeof value === 'string') return value.trim();
  if (!Array.isArray(value)) return '';
  return value.map((item) => {
    if (typeof item === 'string') return item.trim();
    const command = item.command || item.input?.command || item.args?.command || '';
    if (!command) return '';
    const status = item.status || (item.ok === false ? 'tool_error' : 'tool_result');
    return `${status}: ${command}`;
  }).filter(Boolean).join(', ');
}

function formatListValue(value) {
  if (!value) return '';
  if (Array.isArray(value)) return value.map((item) => String(item || '').trim()).filter(Boolean).join(', ');
  return String(value || '').trim();
}

module.exports = {
  ActionMemoryPolicy,
  DEFAULT_LIMIT,
  DEFAULT_MIN_MARGIN,
  DEFAULT_MIN_SCORE,
  MODES,
  MUTATING_MODES,
  executeToolCallWithActionMemoryPolicy,
  fillMissingFields,
  formatExemplars,
  cosineSimilarity,
  replayExampleFromRuntimeContext,
};
