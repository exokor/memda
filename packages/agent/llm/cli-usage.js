'use strict';

const MAX_MODELS = 64;
const label = (value) => typeof value === 'string' && value.length > 0 && value.length <= 160 && /^[A-Za-z0-9._:@/+\-]+$/.test(value) ? value : null;
const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const first = (source, keys) => { for (const key of keys) if (Object.hasOwn(source, key)) return count(source[key]); return undefined; };
const estimate = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
function aggregateCounts(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return undefined;
  const cacheRead = first(source, ['cacheReadInputTokens', 'cache_read_input_tokens']); const cacheWrite = first(source, ['cacheCreationInputTokens', 'cache_creation_input_tokens']);
  const cacheWrite5m = first(source, ['cacheWrite5mInputTokens', 'cache_write_5m_input_tokens']); const cacheWrite1h = first(source, ['cacheWrite1hInputTokens', 'cache_write_1h_input_tokens']);
  const baseInput = first(source, ['inputTokens', 'input_tokens']); const output = first(source, ['outputTokens', 'output_tokens']); const reasoningOutput = first(source, ['reasoningOutputTokens', 'reasoning_output_tokens']);
  const inputTotal = baseInput !== undefined && cacheRead !== undefined && cacheWrite !== undefined ? baseInput + cacheRead + cacheWrite : null;
  const overflow = inputTotal !== null && !Number.isSafeInteger(inputTotal);
  const invalid = ['inputTokens', 'input_tokens', 'outputTokens', 'output_tokens', 'cacheReadInputTokens', 'cache_read_input_tokens', 'cacheCreationInputTokens', 'cache_creation_input_tokens', 'cacheWrite5mInputTokens', 'cache_write_5m_input_tokens', 'cacheWrite1hInputTokens', 'cache_write_1h_input_tokens', 'reasoningOutputTokens', 'reasoning_output_tokens'].some((key) => Object.hasOwn(source, key) && count(source[key]) === undefined);
  return {
    usage: { input_total: overflow ? null : inputTotal, output_total: output ?? null, cache_read_input: cacheRead ?? null, cache_write_input: cacheWrite ?? null,
      cache_write_5m_input: cacheWrite5m ?? null, cache_write_1h_input: cacheWrite1h ?? null, reasoning_output: reasoningOutput ?? null },
    diagnostic: invalid ? { code: 'invalid_model_usage_count' } : overflow ? { code: 'numeric_capacity_exceeded' } : undefined,
  };
}
function sdkMetadata(runtimeVersion) { const runtime = label(runtimeVersion) || 'unknown'; return { scope_identity: 'sdk_tree_snapshot', runtime_version: runtime, adapter_version: 'claude-cli-result-v1', aggregate: true, comparable: false, capabilities: { runtime_version: runtime, adapter_version: 'claude-cli-result-v1', verified: false, universal_completeness: false } }; }
function normalizeClaudeCliUsage(raw = {}, requestedModel = '') {
  const providerUsage = raw && typeof raw.usage === 'object' ? raw.usage : null; const map = raw?.modelUsage || raw?.model_usage;
  const entries = map && typeof map === 'object' && !Array.isArray(map) ? Object.entries(map) : [];
  // A one-entry SDK model map is still a tree counter, not proof that the map
  // entry served the root response.  Only the CLI's own model field is served.
  const result = { usage: providerUsage ? { input: count(providerUsage.input_tokens), output: count(providerUsage.output_tokens), cacheRead: count(providerUsage.cache_read_input_tokens), cacheWrite: count(providerUsage.cache_creation_input_tokens), inputIncludesCache: false, outputIncludesReasoning: true, usageScope: 'main_loop', modelUsageScope: entries.length ? 'tree_aggregate' : undefined } : undefined, model: label(raw?.model), served_model_source: label(raw?.model) ? 'cli_reported' : 'unknown', requested_model: requestedModel || null };
  if (result.usage) for (const key of Object.keys(result.usage)) if (result.usage[key] === undefined) delete result.usage[key];
  if (entries.length > MAX_MODELS || entries.some(([model, value]) => !label(model) || !value || typeof value !== 'object' || Array.isArray(value))) result.aggregateDiagnostic = { code: 'unsupported_model_usage_map' };
  else if (entries.length) result.aggregateUsage = entries.map(([model, value]) => { const normalized = aggregateCounts(value); return { model, usage: normalized.usage, diagnostic: normalized.diagnostic, clientEstimate: estimate(value.costUSD ?? value.cost_usd), metadata: sdkMetadata(raw.runtime_version || raw.runtimeVersion) }; });
  const total = estimate(raw?.total_cost_usd); if (total !== undefined) result.clientEstimate = { total_cost_usd: total, source: 'claude_sdk_result' };
  return result;
}
function codexCliFooterUsage(stdout = '') { const match = String(stdout).match(/tokens used\s*\n\s*([\d,]+)/i); const total = match ? Number.parseInt(match[1].replace(/,/g, ''), 10) : null; return { usage: undefined, aggregateUsage: Number.isSafeInteger(total) && total >= 0 ? { reportedTotal: total, source: 'codex_cli_footer', fidelity: 'aggregate_only' } : undefined }; }
module.exports = { normalizeClaudeCliUsage, codexCliFooterUsage };
