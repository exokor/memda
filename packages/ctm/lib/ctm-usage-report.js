'use strict';

// Best-effort reporter for CTM's own default-model token usage.
//
// CTM and Memda are separate processes with separate SQLite DBs. Only the Memda process
// may open brain.db (single-writer / owner-guard), so CTM cannot write the usage ledger
// directly. Instead it POSTs each usage event to Memda's `/api/models/usage-ledger` over
// the localhost bridge. Every call here is fire-and-forget: a slow or down Memda must
// NEVER block or break a CTM code path, so all errors are swallowed and the POST is bounded
// by a short timeout.
//
// Attribution: `source` defaults to 'ctm' (the process) and `feature` carries the task
// (session-summary, session-title, approval-rescue, …). That lets the Usage tab bucket by
// process (Memda chat vs CTM vs coding agent) AND by task without string-parsing.

const crypto = require('crypto');
const memdaClient = require('./memda-client');

const REPORT_TIMEOUT_MS = Math.max(500, Number(process.env.CTM_USAGE_REPORT_TIMEOUT_MS) || 2500);

// True only when there is something worth recording. A response with no token counts at
// all is dropped (avoids empty rows from providers that don't report usage, e.g. some
// local models on error paths).
function _hasUsage(usage) {
  if (!usage || typeof usage !== 'object') return false;
  const keys = [
    'input', 'output', 'input_tokens', 'output_tokens', 'prompt_tokens', 'completion_tokens',
    'total', 'total_tokens', 'prompt_eval_count', 'eval_count',
  ];
  return keys.some((k) => Number(usage[k]) > 0);
}

// Normalize the Ollama-native shape (prompt_eval_count / eval_count) into the token fields
// Memda's recordModelUsage understands. Other shapes pass through untouched.
function normalizeUsageShape(usage) {
  if (!usage || typeof usage !== 'object') return usage;
  if (usage.prompt_eval_count != null || usage.eval_count != null) {
    return {
      ...usage,
      input_tokens: Number(usage.prompt_eval_count) || 0,
      output_tokens: Number(usage.eval_count) || 0,
    };
  }
  return usage;
}

/**
 * Record one CTM default-model call. Fire-and-forget — resolves immediately, never throws.
 *
 * @param {object} entry
 * @param {string} entry.feature   task label → ledger `feature` (e.g. 'session-summary')
 * @param {object} [entry.usage]   provider usage object (any supported shape)
 * @param {string} [entry.model]   executable model id
 * @param {string} [entry.provider] provider type (anthropic|openai|ollama|…)
 * @param {string} [entry.sessionId]
 * @param {string} [entry.requestId] dedup key; auto-generated if absent
 * @param {number} [entry.costUsd]  explicit cost (e.g. 0 for local models)
 */
function reportModelUsage(entry = {}) {
  try {
    const usage = normalizeUsageShape(entry.usage);
    if (!_hasUsage(usage) && entry.inputTokens == null && entry.outputTokens == null) return;
    const body = {
      source: entry.source || 'ctm',
      feature: entry.feature || 'background',
      sessionId: entry.sessionId || entry.session_id || undefined,
      requestId: entry.requestId || entry.request_id || `ctm:${crypto.randomUUID()}`,
      providerType: entry.provider || entry.providerType || undefined,
      providerId: entry.providerId || undefined,
      modelId: entry.model || entry.modelId || undefined,
      modelRegistryId: entry.modelRegistryId || undefined,
      routeLabel: entry.routeLabel || undefined,
      usage,
      inputTokens: entry.inputTokens,
      outputTokens: entry.outputTokens,
      latencyMs: entry.latencyMs,
      status: entry.status || 'success',
      costUsd: entry.costUsd,
      metadata: entry.metadata || undefined,
    };
    const controller = new AbortController();
    const timer = setTimeout(() => { try { controller.abort(); } catch {} }, REPORT_TIMEOUT_MS);
    if (timer.unref) timer.unref();
    Promise.resolve(
      memdaClient.requestJson('/api/models/usage-ledger', {
        method: 'POST',
        body,
        signal: controller.signal,
      })
    ).catch(() => {}).finally(() => clearTimeout(timer));
  } catch {
    // never propagate
  }
}

module.exports = { reportModelUsage, normalizeUsageShape };
