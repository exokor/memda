'use strict';

const EDIT_TOOL_NAMES = new Set(['edit_file', 'multi_edit', 'apply_patch']);

class RunMetrics {
  constructor({ sessionId = '', provider = '', model = '', transcript = null, events = null, now = () => new Date().toISOString() } = {}) {
    this.sessionId = sessionId;
    this.provider = provider;
    this.model = model;
    this.transcript = transcript;
    this.now = now;
    this.events = events;
    this.startedAt = Date.now();
    this.usageTurns = [];
    this.toolStarts = new Map();
    this.toolCounts = new Map();
    this.reasoningVisibilityCounts = new Map();
    this.editAttempts = 0;
    this.editFailures = 0;
    this.fuzzyEditMatches = 0;
    this.doomLoopDetections = 0;
    this.ttftMs = null;
    this._onRuntimeEvent = (event) => this.observeRuntimeEvent(event);
    this._onNoProgress = () => { this.doomLoopDetections += 1; };
    if (events?.on) {
      events.on('runtime.event', this._onRuntimeEvent);
      events.on('no_progress.detected', this._onNoProgress);
    }
  }

  close() {
    if (this.events?.off) {
      this.events.off('runtime.event', this._onRuntimeEvent);
      this.events.off('no_progress.detected', this._onNoProgress);
    }
  }

  observeRuntimeEvent(event = {}) {
    const type = event.type || event.name || '';
    const payload = event.payload || event.data || {};
    if (type === 'tool_started') {
      const id = payload.toolCallId || payload.tool_call_id || payload.id || `${payload.name || payload.tool}:${Date.now()}`;
      this.toolStarts.set(id, { ts: Date.parse(event.timestamp) || Date.now(), name: payload.name || payload.tool || '' });
      return;
    }
    if (type === 'tool_finished' || type === 'tool_failed' || type === 'tool_blocked') {
      this._recordToolEvent(type, payload, event);
      return;
    }
    if (type === 'model_stream_started') {
      this._streamStartedAt = Date.parse(event.timestamp) || Date.now();
      return;
    }
    if (type === 'model_stream_first_delta' && this._streamStartedAt && this.ttftMs == null) {
      this.ttftMs = (Date.parse(event.timestamp) || Date.now()) - this._streamStartedAt;
    }
  }

  recordUsage(rawUsage, { turnIndex = this.usageTurns.length } = {}) {
    const usage = normalizeUsageTokens(rawUsage);
    this.usageTurns.push({ turnIndex, ...usage });
  }

  recordReasoningVisibilityCounts(provider, counts = {}) {
    const providerKey = String(provider || this.provider || 'unknown');
    const current = this.reasoningVisibilityCounts.get(providerKey) || {};
    for (const visibility of ['unknown', 'summary', 'raw', 'redacted', 'omitted']) {
      const count = Number(counts[visibility]);
      if (!Number.isFinite(count) || count <= 0) continue;
      current[visibility] = Number(current[visibility] || 0) + Math.trunc(count);
    }
    if (Object.keys(current).length) this.reasoningVisibilityCounts.set(providerKey, current);
  }

  snapshot({ outcome = 'unknown', extra = {} } = {}) {
    const cache = aggregateCache(this.usageTurns);
    const totalTools = [...this.toolCounts.values()].reduce((sum, entry) => sum + entry.count, 0);
    const metrics = {
      sessionId: this.sessionId,
      provider: this.provider,
      model: this.model,
      outcome,
      startedAt: new Date(this.startedAt).toISOString(),
      finishedAt: this.now(),
      wallMs: Math.max(0, Date.now() - this.startedAt),
      turns: this.usageTurns.length,
      kvCacheHitRate: cache.hitRate,
      cacheReadInputTokens: cache.cacheReadInputTokens,
      cacheCreationInputTokens: cache.cacheCreationInputTokens,
      uncachedInputTokens: cache.uncachedInputTokens,
      outputTokens: this.usageTurns.reduce((sum, turn) => sum + turn.outputTokens, 0),
      editApplyFailureRate: this.editAttempts ? this.editFailures / this.editAttempts : 0,
      editAttempts: this.editAttempts,
      editFailures: this.editFailures,
      fuzzyEditMatchRate: this.editAttempts ? this.fuzzyEditMatches / this.editAttempts : 0,
      toolCallCount: totalTools,
      perTool: Object.fromEntries([...this.toolCounts.entries()].sort(([a], [b]) => a.localeCompare(b))),
      reasoningVisibilityCounts: Object.fromEntries(
        [...this.reasoningVisibilityCounts.entries()].sort(([a], [b]) => a.localeCompare(b)),
      ),
      doomLoopDetections: this.doomLoopDetections,
      ttftMs: this.ttftMs,
      ...extra,
    };
    return metrics;
  }

  flush({ outcome = 'unknown', extra = {} } = {}) {
    const metrics = this.snapshot({ outcome, extra });
    this.close();
    try {
      this.transcript?.appendPart?.({
        sessionId: this.sessionId,
        partType: 'run_metrics',
        data: metrics,
      });
    } catch { /* metrics must never break a run */ }
    return metrics;
  }

  _recordToolEvent(type, payload = {}, event = {}) {
    const name = payload.name || payload.tool || '';
    const id = payload.toolCallId || payload.tool_call_id || payload.id || `${name}:${Date.now()}`;
    const started = this.toolStarts.get(id);
    const finishedTs = Date.parse(event.timestamp) || Date.now();
    const totalMs = started ? Math.max(0, finishedTs - started.ts) : null;
    const key = name || 'unknown';
    const entry = this.toolCounts.get(key) || { count: 0, failed: 0, blocked: 0, totalMs: 0 };
    entry.count += 1;
    if (type === 'tool_failed') entry.failed += 1;
    if (type === 'tool_blocked') entry.blocked += 1;
    if (totalMs != null) entry.totalMs += totalMs;
    this.toolCounts.set(key, entry);
    this.toolStarts.delete(id);

    if (EDIT_TOOL_NAMES.has(key)) {
      this.editAttempts += 1;
      if (type !== 'tool_finished') this.editFailures += 1;
      const replacer = payload.replacerUsed || payload.result?.replacerUsed || payload.output?.replacerUsed || null;
      if (replacer && replacer !== 'SimpleReplacer') this.fuzzyEditMatches += 1;
    }
  }
}

function normalizeUsageTokens(raw = {}) {
  const usage = raw.usage || raw;
  const cached = number(usage.cache_read_input_tokens)
    || number(usage.cacheReadInputTokens)
    || number(usage.prompt_tokens_details?.cached_tokens)
    || number(usage.input_token_details?.cached_tokens)
    || number(usage.cacheRead);
  const cacheCreation = number(usage.cache_creation_input_tokens)
    || number(usage.cacheCreationInputTokens)
    || number(usage.cache_creation)
    || number(usage.cacheWrite)
    || 0;
  // Two different "prompt token" conventions collide here:
  //   - Anthropic's native `input_tokens` already EXCLUDES cached tokens
  //     (it's the "new" tokens for this request), so it *is* the uncached
  //     count as-is — no subtraction.
  //   - OpenAI's `prompt_tokens`, and normalizeAnthropicUsage's normalized
  //     `input` field (llm/anthropic.js), are both TOTALS that INCLUDE
  //     cacheRead + cacheCreation, so the cached figures must be subtracted
  //     back out to get the uncached count.
  // Distinguish by which field is actually present, not just by value
  // (an `input_tokens: 0` must still take the no-subtraction branch).
  let promptTokens;
  let uncachedInputTokens;
  if (usage.input_tokens != null) {
    promptTokens = number(usage.input_tokens);
    uncachedInputTokens = Math.max(0, promptTokens);
  } else {
    promptTokens = number(usage.prompt_tokens) || number(usage.input) || 0;
    uncachedInputTokens = Math.max(0, promptTokens - cached - cacheCreation);
  }
  return {
    uncachedInputTokens,
    cacheReadInputTokens: cached,
    cacheCreationInputTokens: cacheCreation,
    outputTokens: number(usage.output_tokens) || number(usage.completion_tokens) || number(usage.output) || 0,
  };
}

function aggregateCache(turns = []) {
  const sums = turns.reduce((acc, turn) => {
    acc.uncachedInputTokens += turn.uncachedInputTokens;
    acc.cacheReadInputTokens += turn.cacheReadInputTokens;
    acc.cacheCreationInputTokens += turn.cacheCreationInputTokens;
    return acc;
  }, { uncachedInputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 });
  const denom = sums.uncachedInputTokens + sums.cacheReadInputTokens + sums.cacheCreationInputTokens;
  return { ...sums, hitRate: denom > 0 ? sums.cacheReadInputTokens / denom : null };
}

function number(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

module.exports = {
  RunMetrics,
  normalizeUsageTokens,
  aggregateCache,
};
