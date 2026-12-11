'use strict';

function _finiteNumberOrNull(value) { if (value == null || value === '') return null; const n = Number(value); return Number.isFinite(n) ? n : null; }
function _nonNegativeInteger(value) { const n = Number(value); return !Number.isFinite(n) || n <= 0 ? 0 : Math.max(0, Math.round(n)); }
function _ledgerMetadata(value) { if (value == null) return null; if (typeof value === 'string') return value; try { return JSON.stringify(value); } catch { return String(value); } }
function _parseLedgerMetadata(row) { if (!row || !row.metadata) return row; try { row.metadata = JSON.parse(row.metadata); } catch { return row; } if (row.metadata && typeof row.metadata === 'object' && row.metadata.cost_formula && !row.cost_formula) row.cost_formula = row.metadata.cost_formula; return row; }
function _usageInputIncludesCache(raw, inputTokens) { return inputTokens == null && (raw.input_includes_cache === true || raw.inputIncludesCache === true || raw.prompt_tokens != null || raw.prompt_tokens_details?.cached_tokens != null || raw.input_tokens_details?.cached_tokens != null || raw.input_tokens_details?.cache_write_tokens != null || (raw.input != null && raw.input_tokens == null && raw.prompt_tokens == null)); }
function _optionalNonNegativeInteger(value) { return value == null || value === '' ? null : _nonNegativeInteger(value); }
function _allowlistedRawUsage(usage) {
  const raw = usage && typeof usage === 'object' ? usage : {}; const out = {};
  const scalarKeys = ['input','input_tokens','prompt_tokens','prompt_eval_count','output','output_tokens','completion_tokens','eval_count','total','total_tokens','cached_input','cached_input_tokens','cache_read_input_tokens','cache_creation_input_tokens','cache_write_input_tokens','cache_write_5m_input_tokens','cache_write_1h_input_tokens','reasoning_output','reasoning_output_tokens','input_includes_cache','cacheRead','cacheWrite','cacheCreationInputTokens','cacheReadInputTokens','cacheWriteInputTokens','cacheWrite5mInputTokens','cacheWrite1hInputTokens','reasoningOutputTokens'];
  for (const key of scalarKeys) if ((typeof raw[key] === 'number' && Number.isFinite(raw[key])) || typeof raw[key] === 'boolean') out[key] = raw[key];
  for (const [key, keys] of Object.entries({ prompt_tokens_details:['cached_tokens'], input_tokens_details:['cached_tokens','cache_write_tokens'], completion_tokens_details:['reasoning_tokens'], output_tokens_details:['reasoning_tokens'], cache_creation:['ephemeral_5m_input_tokens','ephemeral_1h_input_tokens'], cache_creation_input_tokens_details:['ephemeral_5m_input_tokens','ephemeral_1h_input_tokens'] })) {
    if (!raw[key] || typeof raw[key] !== 'object') continue; const details = {};
    for (const detailKey of keys) if (typeof raw[key][detailKey] === 'number' && Number.isFinite(raw[key][detailKey])) details[detailKey] = raw[key][detailKey];
    if (Object.keys(details).length) out[key] = details;
  }
  return out;
}
function _normalizeUsageTokens({ usage, inputTokens, outputTokens, cachedInputTokens, cacheWriteInputTokens, reasoningOutputTokens }) {
  const raw = usage && typeof usage === 'object' ? usage : {};
  const input = _nonNegativeInteger(inputTokens ?? raw.input ?? raw.input_tokens ?? raw.prompt_tokens ?? raw.prompt_eval_count);
  const output = _nonNegativeInteger(outputTokens ?? raw.output ?? raw.output_tokens ?? raw.completion_tokens ?? raw.eval_count);
  const cached = _nonNegativeInteger(cachedInputTokens ?? raw.cached_input ?? raw.cachedInput ?? raw.cached_input_tokens ?? raw.cache_read_input_tokens ?? raw.cacheReadInputTokens ?? raw.cache_read ?? raw.cacheRead ?? raw.prompt_tokens_details?.cached_tokens ?? raw.input_tokens_details?.cached_tokens);
  const cacheWrite = _nonNegativeInteger(cacheWriteInputTokens ?? raw.cache_creation_input_tokens ?? raw.cacheCreationInputTokens ?? raw.cache_write_input_tokens ?? raw.cacheWriteInputTokens ?? raw.cache_write ?? raw.cacheWrite ?? raw.input_tokens_details?.cache_write_tokens);
  const reasoning = _nonNegativeInteger(reasoningOutputTokens ?? raw.reasoning_output ?? raw.reasoningOutput ?? raw.reasoning_output_tokens ?? raw.completion_tokens_details?.reasoning_tokens ?? raw.output_tokens_details?.reasoning_tokens);
  const normalizedInput = _usageInputIncludesCache(raw, inputTokens) ? Math.max(0, input - cached - cacheWrite) : input;
  const normalizedOutput = outputTokens == null && (raw.completion_tokens != null || raw.output_tokens != null) && reasoning > 0 ? Math.max(0, output - reasoning) : output;
  return { inputTokens: normalizedInput, outputTokens: normalizedOutput, totalTokens: _nonNegativeInteger(raw.total ?? raw.total_tokens) || normalizedInput + normalizedOutput + cached + cacheWrite + reasoning, cachedInputTokens: cached, cacheWriteInputTokens: cacheWrite, reasoningOutputTokens: reasoning };
}
const SQLITE_ZONELESS_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?$/;
function _lastSeenEpochMs(row) { const raw = row?.last_seen_at; if (raw == null || raw === '') return null; const str = String(raw).trim(); const ms = SQLITE_ZONELESS_TIMESTAMP_RE.test(str) ? Date.parse(`${str.replace(' ', 'T')}Z`) : Date.parse(str); return Number.isFinite(ms) ? ms : null; }
function _compareLastSeenDesc(a, b) { const ta = _lastSeenEpochMs(a); const tb = _lastSeenEpochMs(b); if (ta == null && tb == null) return 0; if (ta == null) return 1; if (tb == null) return -1; return tb - ta; }
function _compactUsageTokens(n) { const v = Math.max(0, Math.round(Number(n) || 0)); if (v < 1000) return String(v); if (v < 10 ** 6) { const k = v / 1000; return (k < 10 ? k.toFixed(1) : Math.round(k)) + 'k'; } const m = v / 10 ** 6; return (m < 10 ? m.toFixed(1) : Math.round(m)) + 'M'; }
module.exports = { _finiteNumberOrNull, _nonNegativeInteger, _ledgerMetadata, _parseLedgerMetadata, _usageInputIncludesCache, _optionalNonNegativeInteger, _allowlistedRawUsage, _normalizeUsageTokens, _lastSeenEpochMs, _compareLastSeenDesc, _compactUsageTokens };
