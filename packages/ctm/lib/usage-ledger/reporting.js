'use strict';

// Async adapter only: current CLI facts come from the active read pool, never legacy
// attempt tables or transcript/SQLite IO on the HTTP thread.
const { computeBudgetReport, resolveBudgetPeriod } = require('@memda/shared/usage-budget');
const { decimalAdd } = require('@memda/shared/usage-pricing');
// The pager asks for one keyset page per iteration; identical requests (a re-run of the same export,
// or the same page asked for while the previous one still occupies a worker) share ONE pool op.
const { readUsageLedgerCallsCoalesced } = require('../usage-ledger-calls-flight');
const MAX_CALLS = 10000;
const MAX_PAGES = 100;
const EXPORT_BYTES = 8 * 1024 * 1024;
const OVERVIEW_BYTES = 2 * 1024 * 1024;
const READ = { timeoutMs: 10000, requestClass: 'service' };
function conflict() { return Object.assign(new Error('usage report snapshot changed'), { code: 'USAGE_REPORT_CONFLICT' }); }
function exactMicros(value) {
  if (value == null || !Number.isSafeInteger(value)) return null;
  const negative = value < 0, digits = String(Math.abs(value)).padStart(7, '0');
  const fraction = digits.slice(-6).replace(/0+$/, '');
  return `${negative ? '-' : ''}${digits.slice(0, -6)}${fraction ? `.${fraction}` : ''}`;
}
function label(value, max = 512) { return value == null ? null : String(value).slice(0, max); }
function integer(value) { return Number.isSafeInteger(value) && value >= 0 ? value : null; }
function safeScope(scope = {}) {
  return { provider_sessions: (Array.isArray(scope.provider_sessions) ? scope.provider_sessions : []).slice(0, 2000).map((row) => ({
    session_id: label(row.session_id, 160), provider: label(row.provider, 80), role: label(row.role, 32),
  })), scope_truncated: scope.scope_truncated === true, missing_mapping_count: Array.isArray(scope.missing_mappings) ? scope.missing_mappings.length : null };
}
function safeCoverage(raw = {}) {
  const result = { complete: raw.complete === true, provider_request_completeness: 'unknown', sdk_coverage: 'unknown' };
  for (const key of ['files_total', 'files_current', 'files_error', 'skipped_lines', 'expected_source_count', 'discovered_source_count', 'missing_source_count', 'stale_source_count', 'unknown_source_count']) result[key] = integer(raw[key]);
  for (const key of ['sources_truncated', 'scope_truncated']) result[key] = raw[key] === true;
  result.last_observed_at = typeof raw.last_observed_at === 'string' && Number.isFinite(Date.parse(raw.last_observed_at)) ? new Date(raw.last_observed_at).toISOString() : null;
  return result;
}
function exportCall(call) {
  const row = {};
  for (const key of ['call_key', 'provider', 'session_id', 'agent_id', 'prompt_id', 'model', 'request_id', 'price_version']) row[key] = label(call[key]);
  for (const key of ['ts', 'input', 'cache_read', 'cache_write_5m', 'cache_write_1h', 'output', 'reasoning']) row[key] = integer(call[key]);
  row.output_final = call.output_final === 1 || call.output_final === true ? true : call.output_final === 0 || call.output_final === false ? false : null;
  row.output_lower_bound = row.output_final === false;
  row.identity_conflict = call.identity_conflict == null ? null : !!call.identity_conflict;
  row.cost_micros = row.identity_conflict ? null : integer(call.cost_micros);
  row.cost_decimal = exactMicros(row.cost_micros);
  return row;
}
function attemptFor(call, sessionId, revision) {
  const key = `${call.session_id || ''}\0${call.call_key}`;
  return { owner: 'ctm', id: key, attempt_id: key, source_record_id: key, revision,
    observation_type: 'attempt', source: 'session_usage_ledger', session_id: sessionId,
    provider: call.provider, served_model: call.model,
    occurred_at: call.ts == null ? null : new Date(call.ts).toISOString(), usage_final: call.output_final,
    usage_shape: 'canonical', usage: { input_total: call.input == null ? null : call.input + (call.cache_read || 0) + (call.cache_write_5m || 0) + (call.cache_write_1h || 0),
      output_total: call.output, cache_read_input: call.cache_read, cache_write_5m_input: call.cache_write_5m,
      cache_write_1h_input: call.cache_write_1h, reasoning_output: call.reasoning },
    price_estimate: null, cost_decimal: call.cost_decimal, currency: 'USD',
    price_view: 'latest_recorded', cost_basis: 'model_estimate', billing_basis: 'model_estimate',
    price_version: call.price_version,
  };
}
async function readSessionEvidence({ requestOnActiveReadPool, dbPath, ctmSessionId, fromTs, toTs, model, includePromptText = false, maxCalls = MAX_CALLS, now = Date.now }) {
  const metadata = await requestOnActiveReadPool('readUsageLedgerSession', { dbPath, ctmSessionId }, READ);
  if (metadata?.available !== true || !Number.isSafeInteger(metadata.revision) || metadata.revision < 0 || !/^[a-f0-9]{64}$/.test(metadata.scope_fingerprint || '')) throw Object.assign(new Error('current usage ledger unavailable'), { code: 'USAGE_LEDGER_UNAVAILABLE' });
  const revision = metadata.revision, cap = Math.max(1, Math.min(MAX_CALLS, Math.trunc(maxCalls) || MAX_CALLS));
  const manifest = { schema_version: 3, evidence_kind: 'session_usage_ledger', ctm_session_id: ctmSessionId,
    scope: safeScope(metadata.scope), scope_fingerprint: metadata.scope_fingerprint, revision, coverage: safeCoverage(metadata.coverage), cost_basis: 'model_estimate', price_view: 'latest_recorded',
    price_versions: [], as_of: new Date(now()).toISOString(), row_count: 0, truncated: false, calls: [], execution_effect: 'none' };
  manifest.coverage.overview_truncated = metadata.prompts_truncated === true || metadata.overview_text_truncated === true;
  manifest.coverage.rollup_truncated = metadata.rollup_truncated === true;
  manifest.coverage.payload_truncated = Array.isArray(metadata.payload_omitted) && metadata.payload_omitted.length > 0;
  const prompts = new Map(); let promptBytes = 0;
  if (includePromptText) for (const prompt of (Array.isArray(metadata.prompts) ? metadata.prompts : []).slice(0, 2000)) {
    const text = typeof prompt.text === 'string' ? prompt.text.slice(0, 2048) : null;
    const bytes = text == null ? 0 : Buffer.byteLength(text);
    const keep = promptBytes + bytes <= OVERVIEW_BYTES;
    if (keep) promptBytes += bytes;
    prompts.set(JSON.stringify([prompt.session_id, prompt.prompt_id]), { prompt_text: keep ? text : null,
      prompt_text_truncated: !keep || prompt.text_truncated === true || prompt.overview_text_truncated === true || (typeof prompt.text === 'string' && prompt.text.length > 2048), prompt_text_limit: 2048 });
  }
  let bytes = Buffer.byteLength(JSON.stringify(manifest)) + 4096, beforeTs, beforeKey;
  const seen = new Set(), versions = new Set();
  for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex++) {
    const page = await readUsageLedgerCallsCoalesced(requestOnActiveReadPool, { dbPath, ctmSessionId, limit: Math.min(500, cap - manifest.calls.length),
      expectedRevision: revision, expectedScopeFingerprint: metadata.scope_fingerprint, fromTs, toTs, model, beforeTs, beforeKey }, READ);
    if (page?.revision !== revision || page?.scope_fingerprint !== metadata.scope_fingerprint || page?.conflict === true) throw conflict();
    if (page.available !== true) throw Object.assign(new Error('current usage ledger unavailable'), { code: 'USAGE_LEDGER_UNAVAILABLE' });
    const rows = Array.isArray(page.calls) ? page.calls : [];
    let stopped = false;
    for (const raw of rows) {
      const key = JSON.stringify([raw.session_id, raw.call_key]);
      if (seen.has(key)) continue;
      seen.add(key);
      // The worker applies filters BEFORE paging. Check its boundary contract as well;
      // never reinterpret observed times or requested models as usage evidence.
      if (fromTs != null && !(raw.ts >= fromTs) || toTs != null && !(raw.ts < toTs) || model != null && raw.model !== model) continue;
      const row = exportCall(raw);
      if (includePromptText) Object.assign(row, prompts.get(JSON.stringify([raw.session_id, raw.prompt_id])) || { prompt_text: null, prompt_text_truncated: false, prompt_text_limit: 2048 });
      const rowBytes = Buffer.byteLength(JSON.stringify(row)) + 2
        + (row.price_version != null && !versions.has(row.price_version) ? Buffer.byteLength(JSON.stringify(row.price_version)) + 1 : 0);
      if (manifest.calls.length >= cap || bytes + rowBytes > EXPORT_BYTES) { stopped = true; break; }
      manifest.calls.push(row); bytes += rowBytes;
      if (row.price_version != null) versions.add(row.price_version);
    }
    manifest.row_count = manifest.calls.length;
    if (stopped || (page.next && (manifest.row_count >= cap || pageIndex === MAX_PAGES - 1))) { manifest.truncated = true; break; }
    if (!page.next) break;
    if (page.next.before_ts == null || page.next.before_key == null || page.next.before_ts === beforeTs && page.next.before_key === beforeKey) throw conflict();
    beforeTs = page.next.before_ts; beforeKey = page.next.before_key;
  }
  manifest.price_versions = [...versions].sort();
  manifest.priced_calls = manifest.calls.filter((row) => row.cost_decimal != null).length;
  manifest.unpriced_calls = manifest.row_count - manifest.priced_calls;
  manifest.known_cost_decimal = manifest.priced_calls ? manifest.calls.reduce((sum, row) => row.cost_decimal == null ? sum : decimalAdd(sum, row.cost_decimal), '0') : null;
  manifest.coverage.row_truncated = manifest.truncated;
  manifest.coverage.complete = manifest.coverage.complete && !manifest.truncated && !manifest.scope.scope_truncated && !(manifest.scope.missing_mapping_count > 0);
  return manifest;
}
function unsupportedTarget(target) {
  if (!['session', 'model'].includes(target.scope_kind)) return 'unsupported_ledger_scope';
  if (target.scope_kind === 'model' && !target.session_id) return 'model_scope_requires_session';
  if (target.cost_basis !== 'model_estimate') return 'unsupported_ledger_cost_basis';
  if (target.price_view !== 'latest_recorded') return 'unsupported_ledger_price_view';
  if (target.currency !== 'USD') return 'unsupported_ledger_currency';
  return null;
}
async function ledgerBudgetReport(target, options) {
  const reason = unsupportedTarget(target);
  if (reason) return { target, status: 'unsupported', reason, report: null, coverage: { complete: false }, execution_effect: 'none' };
  const now = new Date((options.now || Date.now)()).toISOString(), period = resolveBudgetPeriod(target, { now });
  const evidence = await readSessionEvidence({ ...options, ctmSessionId: target.scope_kind === 'session' ? target.scope_identity : target.session_id,
    fromTs: period.from == null ? undefined : Date.parse(period.from), toTs: period.to == null ? undefined : Date.parse(period.to), model: target.scope_kind === 'model' ? target.scope_identity : undefined });
  // File bytes consumed is not an independently reconciled execution lifecycle.
  const coverage = { ...evidence.coverage, complete: false, source_complete: evidence.coverage.complete,
    lifecycle_completeness: 'unknown', truncated: evidence.truncated };
  const report = computeBudgetReport(target, { attempts: evidence.calls.map((call) => attemptFor(call, evidence.ctm_session_id, evidence.revision)),
    coverage, settlement: { settled: false, incomplete: true, pending_descendants: [] }, now });
  report.forecast = null; report.forecast_reason = 'insufficient_reconciled_daily_history';
  return { target, report, status: 'partial', coverage, revision: evidence.revision, as_of: evidence.as_of,
    forecast_history: { complete: false, complete_daily_records: 0, reason: report.forecast_reason }, execution_effect: 'none' };
}
function csvCell(value, numeric = false) {
  let text = value == null ? '' : String(value);
  if (!numeric && /^(?:[ \t\r\n]*[=+@-]|[\t\r\n])/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
function renderLedgerCsv(manifest) {
  const meta = ['schema_version', 'evidence_kind', 'ctm_session_id', 'revision', 'scope_fingerprint', 'as_of', 'truncated', 'cost_basis', 'price_view'];
  const fields = ['call_key', 'provider', 'session_id', 'agent_id', 'prompt_id', 'model', 'ts', 'input', 'cache_read', 'cache_write_5m', 'cache_write_1h', 'output', 'reasoning', 'output_final', 'output_lower_bound', 'identity_conflict', 'request_id', 'cost_micros', 'cost_decimal', 'price_version'];
  if (manifest.calls.some((row) => Object.hasOwn(row, 'prompt_text'))) fields.push('prompt_text', 'prompt_text_truncated', 'prompt_text_limit');
  const columns = ['row_kind', ...meta, 'row_count', 'priced_calls', 'unpriced_calls', 'known_cost_decimal', 'scope_json', 'price_versions_json', 'coverage_json', ...fields], rows = [columns.join(',')];
  let bytes = Buffer.byteLength(rows[0]) + 1;
  const append = (values) => {
    const row = columns.map((key) => csvCell(values[key], typeof values[key] === 'number' || key === 'cost_decimal' && /^\d+(?:\.\d+)?$/.test(values[key] || ''))).join(',');
    bytes += Buffer.byteLength(row) + 1;
    if (bytes > EXPORT_BYTES) throw Object.assign(new RangeError('export too large'), { httpStatus: 413 });
    rows.push(row);
  };
  const metadata = { ...manifest, scope_json: JSON.stringify(manifest.scope), price_versions_json: JSON.stringify(manifest.price_versions), coverage_json: JSON.stringify(manifest.coverage) };
  append({ ...metadata, row_kind: 'manifest' });
  const callMetadata = Object.fromEntries(meta.map((key) => [key, manifest[key]]));
  for (const call of manifest.calls) append({ ...callMetadata, ...call, row_kind: 'call' });
  return rows.join('\n') + '\n';
}
module.exports = { readSessionEvidence, ledgerBudgetReport, unsupportedTarget, exactMicros, renderLedgerCsv, exportCall, attemptFor, EXPORT_BYTES };
