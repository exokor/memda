// @a4-section pg-backend/helpers-b -- moved verbatim from ../pg-backend.js (V lines 1147-2256) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let SKILL_META_COLUMN_NAMES;
srv.$mirrors({
  SKILL_META_COLUMN_NAMES: (v) => { SKILL_META_COLUMN_NAMES = v; },
});
// @a4-prelude-end
// ctm_runtime_turns: all ms columns are SQLite INTEGER holding epoch-ms values
// (~1.7e13) that overflow int4, so they are NOT cast — node-pg returns bigint as
// a string and parseRuntimeTurnRow coerces with Number() exactly as db.js does.
// The column list only feeds parseRuntimeTurnRow (by-name access), which reshapes
// the row into the enriched camelCase+snake_case object getRuntimeTurn returns.
function runtimeTurnSelect(alias = 't') {
  const t = alias;
  return [
    `${t}.ctm_session_id`, `${t}.turn_id`, `${t}.agent_session_id`, `${t}.parent_turn_id`,
    `${t}.user_input_event_id`, `${t}.status`, `${t}.opened_at_ms`, `${t}.closed_at_ms`,
    `${t}.updated_at_ms`,
  ].join(', ');
}
// Mirror of db.js _parseJsonObject.
function parseRuntimeJsonObject(value) {
  try { const p = JSON.parse(value || '{}'); return p && typeof p === 'object' && !Array.isArray(p) ? p : {}; }
  catch { return {}; }
}
function parseRuntimeMetricPayload(row) {
  if (Object.hasOwn(row || {}, 'payload_json')) return parseRuntimeJsonObject(row.payload_json);
  const payload = {};
  const number = (key, value) => {
    if (value !== null && value !== undefined && Number.isFinite(Number(value))) payload[key] = Number(value);
  };
  const boolean = (key, value) => {
    if (value !== null && value !== undefined) payload[key] = Number(value) !== 0;
  };
  const text = (key, value) => { if (typeof value === 'string' && value) payload[key] = value; };
  number('cumulativeTotal', row.total_tokens);
  number('contextTokens', row.context_tokens);
  number('contextWindow', row.context_window);
  number('ctxPct', row.context_pct);
  number('pctLeftNative', row.pct_left_native);
  number('postTokens', row.post_tokens);
  number('costUsd', row.cost_usd);
  boolean('autoCompact', row.auto_compact);
  boolean('exact', row.exact);
  boolean('suppressPct', row.suppress_pct);
  boolean('compacted', row.compacted);
  text('provider', row.provider);
  text('model', row.model);
  text('fidelity', row.fidelity);
  text('source', row.source);
  text('compact_boundary_id', row.compact_boundary_id);
  return payload;
}
function parseRuntimeEventRow(row) {
  if (!row) return null;
  const payload = parseRuntimeMetricPayload(row);
  return {
    id: row.id,
    eventId: row.event_id,
    event_id: row.event_id,
    idempotencyKey: row.idempotency_key,
    idempotency_key: row.idempotency_key,
    ctmSessionId: row.ctm_session_id,
    ctm_session_id: row.ctm_session_id,
    agentSessionId: row.agent_session_id || '',
    agent_session_id: row.agent_session_id || '',
    turnId: row.turn_id || '',
    turn_id: row.turn_id || '',
    adapter: row.adapter || 'unknown',
    type: row.event_type || '',
    event_type: row.event_type || '',
    payload,
    payload_json: JSON.stringify(payload),
    createdAtMs: Number(row.created_at_ms || 0),
    created_at_ms: Number(row.created_at_ms || 0),
    created_at: row.created_at || '',
  };
}
function pgSearchTerms(query) {
  return String(query || '').toLowerCase().split(/\s+/).filter((t) => t.length >= 2).slice(0, 10);
}
function pgLikePattern(term) {
  return `%${String(term || '').replace(/[%_\\]/g, '\\$&')}%`;
}
function pgSearchSnippet(content, query, radius = 100) {
  const raw = String(content || '').replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  const lower = raw.toLowerCase();
  const terms = pgSearchTerms(query);
  let idx = -1;
  for (const term of terms) {
    idx = lower.indexOf(term.toLowerCase());
    if (idx >= 0) break;
  }
  if (idx < 0) return raw.slice(0, radius * 2);
  const start = Math.max(0, idx - radius);
  const end = Math.min(raw.length, idx + radius);
  return `${start > 0 ? '...' : ''}${raw.slice(start, end)}${end < raw.length ? '...' : ''}`;
}
// Mirror of db.js _parseRuntimeTurn: the exact enriched shape getRuntimeTurn
// returns (camelCase + snake_case duals, parsed JSON objects, Number-coerced ms).
function parseRuntimeTurnRow(row) {
  if (!row) return null;
  return {
    ctmSessionId: row.ctm_session_id,
    ctm_session_id: row.ctm_session_id,
    turnId: row.turn_id,
    turn_id: row.turn_id,
    agentSessionId: row.agent_session_id || '',
    agent_session_id: row.agent_session_id || '',
    parentTurnId: row.parent_turn_id || '',
    parent_turn_id: row.parent_turn_id || '',
    userInputEventId: row.user_input_event_id || '',
    user_input_event_id: row.user_input_event_id || '',
    status: row.status || 'open',
    openedAtMs: Number(row.opened_at_ms || 0),
    opened_at_ms: Number(row.opened_at_ms || 0),
    closedAtMs: Number(row.closed_at_ms || 0),
    closed_at_ms: Number(row.closed_at_ms || 0),
    modelRoute: {},
    model_route_json: '{}',
    compactBoundary: {},
    compact_boundary_json: '{}',
    metadata: {},
    metadata_json: '{}',
    updatedAtMs: Number(row.updated_at_ms || 0),
    updated_at_ms: Number(row.updated_at_ms || 0),
  };
}
// Mirror of runtime-contract.js TURN_STATUSES + normalizeTurnRecord's status default.
const RUNTIME_TURN_STATUSES = new Set(['open', 'streaming', 'waiting_input', 'closed', 'cancelled', 'failed']);
// memda.eval_benchmark_runs — column order matches SQLite `SELECT *` (CREATE TABLE
// order; every ALTER-added column was already present in the base CREATE TABLE, so
// table order == the literal CREATE TABLE column order). INTEGER columns are ::int
// cast (schema-port maps INTEGER→BIGINT, which node-pg would stringify); REAL→DOUBLE
// PRECISION and TEXT come back as JS number/string already. id is a TEXT uuid (no cast).
function benchmarkRunSelect(alias = 'r') {
  const r = alias;
  return [
    `${r}.id`,
    `${r}.run_id`,
    `${r}.suite`,
    `${r}.benchmark_id`,
    `${r}.provider`,
    `${r}.model`,
    `${r}.prompt`,
    `${r}.response`,
    `${r}.trait_score`,
    `${r}.judge_score`,
    `${r}.composite_score`,
    `${r}.latency_ms::int AS latency_ms`,
    `${r}.cost_estimate`,
    `${r}.error`,
    `${r}.cost_dollars`,
    `${r}.tests_before::int AS tests_before`,
    `${r}.tests_after::int AS tests_after`,
    `${r}.total_tests::int AS total_tests`,
    `${r}.dimensions_json`,
    `${r}.model_metadata_json`,
    `${r}.input_tokens::int AS input_tokens`,
    `${r}.output_tokens::int AS output_tokens`,
    `${r}.gen_tok_per_sec`,
    `${r}.sample_id`,
    `${r}.dataset_version`,
    `${r}.dataset_hash`,
    `${r}.prompt_hash`,
    `${r}.system_prompt_hash`,
    `${r}.repo_sha`,
    `${r}.scorer_version`,
    `${r}.evaluator_version`,
    `${r}.scoring_method`,
    `${r}.run_config_json`,
    `${r}.eval_manifest_json`,
    `${r}.artifact_path`,
    `${r}.model_snapshot`,
    `${r}.temperature`,
    `${r}.seed`,
    `${r}.trusted::int AS trusted`,
    `${r}.created_at`,
  ].join(', ');
}
function benchmarkRunMetaSelect(alias = 'r') {
  const r = alias;
  return [
    `${r}.id`, `${r}.run_id`, `${r}.suite`, `${r}.benchmark_id`, `${r}.provider`, `${r}.model`,
    `${r}.trait_score`, `${r}.judge_score`, `${r}.composite_score`,
    `${r}.latency_ms::int AS latency_ms`, `${r}.cost_estimate`, `${r}.error`,
    `${r}.cost_dollars`, `${r}.tests_before::int AS tests_before`,
    `${r}.tests_after::int AS tests_after`, `${r}.total_tests::int AS total_tests`,
    `${r}.dimensions_json`, `${r}.model_metadata_json`,
    `${r}.input_tokens::int AS input_tokens`, `${r}.output_tokens::int AS output_tokens`,
    `${r}.gen_tok_per_sec`, `${r}.sample_id`, `${r}.dataset_version`, `${r}.dataset_hash`,
    `${r}.prompt_hash`, `${r}.system_prompt_hash`, `${r}.repo_sha`, `${r}.scorer_version`,
    `${r}.evaluator_version`, `${r}.scoring_method`, `${r}.artifact_path`, `${r}.model_snapshot`,
    `${r}.temperature`, `${r}.seed`, `${r}.trusted::int AS trusted`, `${r}.created_at`,
  ].join(', ');
}
// memda.model_evaluations — scorecard aggregates. COUNT(*), the win SUM over int
// literals, and AVG of the INTEGER latency column are cast so node-pg returns JS
// numbers matching better-sqlite3 (bigint/numeric would otherwise come back as
// strings); the REAL columns already map to double precision. AVG/SUM are cast to
// float8 to force JS numbers, and the column order mirrors the SQLite SELECT.
const MODEL_SCORECARD_AGG = `
      COUNT(*)::int AS total_evals,
      AVG(quality_score)::float8 AS avg_quality,
      AVG(latency_ms)::float8 AS avg_latency_ms,
      SUM(cost_estimate)::float8 AS total_cost,
      SUM(CASE WHEN was_selected = 1 THEN 1 ELSE 0 END)::int AS wins`;

// Mirror of brain.js getEvaluationDaysCutoff: a positive finite day count yields
// an ISO cutoff string, anything else (0, negative, non-numeric) means no bound.
function evalDaysCutoff(days) {
  const n = Number(days);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(Date.now() - n * 86400000).toISOString();
}
// Top-level helpers (place at the ‹FANOUT_HELPERS› marker in pg-backend.js).
// The SQLite functions (brain.js) return the PUBLIC mapper shape via
// _modelRoutingRouteRowToPublic, NOT raw rows, so the list handler selects raw
// columns then rebuilds the identical object literal (key order mirrors brain.js
// so the order-sensitive set comparator's JSON hash matches).
const VALID_MODEL_ROUTING_ROUTE_SOURCES = new Set(['effective']);
function normalizeModelRoutingPolicyId(policyId) {
  const id = String(policyId || 'default').trim();
  return id || 'default';
}
function modelRoutingStringOrNull(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text ? text : null;
}
function modelRoutingJsonOrNull(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value || null;
  try { return JSON.stringify(value); } catch { return null; }
}
function safeParseModelRoutingJson(raw, fallback) {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed == null ? fallback : parsed;
  } catch {
    return fallback;
  }
}
function modelRoutingRouteSelect(alias = 'r') {
  const r = alias;
  // Column order matches SQLite `SELECT *` (table order); route_order/enabled are
  // cast to int so node-pg returns numbers (the route_order === 1 role default and
  // the enabled !== 0 boolean both depend on real numeric types).
  return [
    `${r}.policy_id`, `${r}.source`, `${r}.route_order::int AS route_order`,
    `${r}.provider_id`, `${r}.provider_type`, `${r}.runtime_type`, `${r}.provider_name`,
    `${r}.label`, `${r}.model_registry_id`, `${r}.model_id`, `${r}.role`,
    `${r}.candidate_source`, `${r}.connection_kind`, `${r}.route_policy`, `${r}.runtime_access`,
    `${r}.health_status`, `${r}.health_json`, `${r}.reason`, `${r}.score`,
    `${r}.enabled::int AS enabled`, `${r}.generated_at`, `${r}.updated_at`, `${r}.metadata_json`,
  ].join(', ');
}
function modelRoutingRouteRowToPublic(row) {
  const health = safeParseModelRoutingJson(row.health_json, null);
  const metadata = safeParseModelRoutingJson(row.metadata_json, {});
  return {
    policy_id: row.policy_id,
    policy_source: row.source,
    order: row.route_order,
    provider_id: row.provider_id || null,
    provider_type: row.provider_type || null,
    runtime_type: row.runtime_type || row.provider_type || null,
    provider_name: row.provider_name || null,
    label: row.label || row.provider_name || row.provider_type || null,
    model_registry_id: row.model_registry_id || null,
    model: row.model_id || null,
    model_id: row.model_id || null,
    role: row.role || (row.route_order === 1 ? 'primary' : 'fallback'),
    source: row.candidate_source || null,
    connection_kind: row.connection_kind || null,
    route_policy: row.route_policy || null,
    runtime_access: row.runtime_access || null,
    health_status: row.health_status || (health && health.status) || null,
    health: health || (row.health_status ? { status: row.health_status } : null),
    reason: row.reason || metadata.reason || metadata.excluded_reason || '',
    score: row.score == null ? null : Number(row.score),
    enabled: row.enabled !== 0,
    generated_at: row.generated_at || null,
    updated_at: row.updated_at || null,
    metadata,
  };
}
// memda.model_usage_ledger — column order matches SQLite `SELECT *` (table
// order). INTEGER cols map to BIGINT under schema-port and node-pg stringifies
// those, so every int is cast ::int; cost_usd is REAL→DOUBLE PRECISION (parsed
// to a JS number natively). id/request_id are TEXT and need no cast.
function modelUsageLedgerSelect(alias = 'm') {
  const m = alias;
  return [
    `${m}.id`,
    `${m}.occurred_at`,
    `${m}.source`,
    `${m}.feature`,
    `${m}.session_id`,
    `${m}.branch_id`,
    `${m}.message_id`,
    `${m}.request_id`,
    `${m}.provider_type`,
    `${m}.provider_id`,
    `${m}.model_id`,
    `${m}.model_registry_id`,
    `${m}.gateway_type`,
    `${m}.route_label`,
    `${m}.input_tokens::int AS input_tokens`,
    `${m}.output_tokens::int AS output_tokens`,
    `${m}.total_tokens::int AS total_tokens`,
    `${m}.cached_input_tokens::int AS cached_input_tokens`,
    `${m}.reasoning_output_tokens::int AS reasoning_output_tokens`,
    `${m}.latency_ms::int AS latency_ms`,
    `${m}.stop_reason`,
    `${m}.status`,
    `${m}.error_type`,
    `${m}.cost_usd`,
    `${m}.cost_source`,
    `${m}.metadata`,
    `${m}.created_at`,
    `${m}.workflow_id`,
    `${m}.workflow_run_id`,
    `${m}.workflow_node_id`,
    `${m}.reasoning_effort`,
  ].join(', ');
}
// Faithful mirrors of brain.js's ledger normalizers so recordModelUsage stores
// byte-identical rows to the SQLite fn (explicit-cost path only — see handler).
function ledgerFiniteNumber(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}
function ledgerNonNegativeInt(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.max(0, Math.round(n));
}
function isLocalFreeUsageProvider(providerType) {
  return String(providerType || '').trim().toLowerCase() === 'ollama';
}
function ledgerMetadataText(value) {
  if (value == null) return null;
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value); } catch { return String(value); }
}
function normalizeLedgerTokens({ usage, inputTokens, outputTokens, cachedInputTokens, reasoningOutputTokens }) {
  const raw = usage && typeof usage === 'object' ? usage : {};
  const input = ledgerNonNegativeInt(inputTokens ?? raw.input ?? raw.input_tokens ?? raw.prompt_tokens ?? raw.prompt_eval_count);
  const output = ledgerNonNegativeInt(outputTokens ?? raw.output ?? raw.output_tokens ?? raw.completion_tokens ?? raw.eval_count);
  const cached = ledgerNonNegativeInt(
    cachedInputTokens ?? raw.cached_input ?? raw.cachedInput ?? raw.cached_input_tokens
      ?? raw.cache_read_input_tokens ?? raw.cacheReadInputTokens ?? raw.cache_read ?? raw.cacheRead
      ?? (raw.prompt_tokens_details && raw.prompt_tokens_details.cached_tokens),
  );
  const reasoning = ledgerNonNegativeInt(
    reasoningOutputTokens ?? raw.reasoning_output ?? raw.reasoningOutput ?? raw.reasoning_output_tokens
      ?? (raw.completion_tokens_details && raw.completion_tokens_details.reasoning_tokens),
  );
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: ledgerNonNegativeInt(raw.total ?? raw.total_tokens) || input + output,
    cachedInputTokens: cached,
    reasoningOutputTokens: reasoning,
  };
}
function parseLedgerRow(row) {
  if (!row) return null;
  if (row.metadata) { try { row.metadata = JSON.parse(row.metadata); } catch { /* expected: JSON.parse of ledger metadata — rows written as plain text keep the raw string, matching brain/models.js parseLedgerRow */ } }
  if (row.metadata && typeof row.metadata === 'object' && row.metadata.cost_formula && !row.cost_formula) {
    row.cost_formula = row.metadata.cost_formula;
  }
  return row;
}
function pgModelUsageWhere(filters = {}) {
  const clauses = [];
  const params = [];
  const addEq = (column, value, lower = false) => {
    const text = String(value || '').trim();
    if (!text) return;
    if (lower) {
      params.push(text.toLowerCase());
      clauses.push(`lower(${column}) = $${params.length}`);
    } else {
      params.push(text);
      clauses.push(`${column} = $${params.length}`);
    }
  };
  addEq('session_id', filters.sessionId || filters.session_id);
  addEq('provider_type', filters.providerType || filters.provider_type || filters.provider, true);
  addEq('provider_id', filters.providerId || filters.provider_id);
  addEq('model_id', filters.modelId || filters.model_id || filters.model, true);
  addEq('model_registry_id', filters.modelRegistryId || filters.model_registry_id);
  addEq('source', filters.source);
  if (filters.since) {
    params.push(String(filters.since));
    clauses.push(`occurred_at >= $${params.length}`);
  }
  if (filters.until) {
    params.push(String(filters.until));
    clauses.push(`occurred_at <= $${params.length}`);
  }
  return {
    where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '',
    params,
  };
}
// memda.pending_questions — all TEXT columns (uuid pk, no int casts). Column
// order matches SQLite `SELECT *` (table order); digest_delivered_at was
// ALTER-added so it comes LAST, keeping the order-sensitive set comparator's
// hashed key order identical across engines.
function pendingQuestionSelect(alias = 'q') {
  const q = alias;
  return [
    `${q}.id`,
    `${q}.question_type`,
    `${q}.question`,
    `${q}.context`,
    `${q}.options`,
    `${q}.priority`,
    `${q}.status`,
    `${q}.answer`,
    `${q}.resolution_type`,
    `${q}.resolution_evidence`,
    `${q}.created_at`,
    `${q}.answered_at`,
    `${q}.digest_delivered_at`,
  ].join(', ');
}
// memda.people — column order matches SQLite `SELECT *` (CREATE TABLE order):
// id, name, aliases, identities, relationship, trust_level, trust_reason,
// interaction_freq, last_interaction, notes. All TEXT except trust_level (REAL →
// DOUBLE PRECISION, which node-pg parses to a JS number matching SQLite's REAL,
// so no cast is needed). id is a client/uuid TEXT PK.
function peopleSelect(alias = 'p') {
  const p = alias;
  return [`${p}.id`, `${p}.name`, `${p}.aliases`, `${p}.identities`, `${p}.relationship`,
    `${p}.trust_level`, `${p}.trust_reason`, `${p}.interaction_freq`,
    `${p}.last_interaction`, `${p}.notes`].join(', ');
}
const PERSON_ALLOWED_FIELDS = ['trust_level', 'trust_reason', 'relationship', 'notes', 'aliases', 'identities', 'interaction_freq', 'last_interaction'];
// memda.personas base columns — order matches SQLite `SELECT *` (table order):
// id, person_id, persona_type, sharing_rules, tone, boundaries, examples,
// last_updated. All TEXT (JSON columns stored as TEXT, never JSON.parsed here).
function personaSelect(alias = 'pe') {
  const pe = alias;
  return [`${pe}.id`, `${pe}.person_id`, `${pe}.persona_type`, `${pe}.sharing_rules`,
    `${pe}.tone`, `${pe}.boundaries`, `${pe}.examples`, `${pe}.last_updated`].join(', ');
}
const PERSONA_UPDATE_COLS = ['persona_type', 'sharing_rules', 'tone', 'boundaries', 'examples'];
// runtime_tasks (ctm.db): task_id is a client-provided TEXT PK, so no id-forwarding.
// Column order matches SQLite `SELECT *` (table order); getRuntimeTask reconstructs a
// parsed object rather than a raw row, so ordering only matters for readability here.
function runtimeTaskSelect(alias = 'rt') {
  const t = alias;
  return ['task_id', 'ctm_session_id', 'agent_session_id', 'turn_id', 'kind', 'label', 'status',
    'foreground_state', 'provider', 'model', 'tool_name', 'summary', 'input_preview', 'output_ref',
    'control_caps', 'worker_scope', 'started_at', 'updated_at', 'completed_at', 'metadata_json',
    'origin_instance_id']
    .map((c) => `${t}.${c}`).join(', ');
}
// Mirror db.js _runtimeJsonArray / _runtimeJsonObject so stored TEXT matches SQLite byte-for-byte.
function runtimeJsonArray(value) {
  if (Array.isArray(value)) return JSON.stringify(value);
  if (typeof value === 'string' && value.trim()) {
    try { const parsed = JSON.parse(value); return JSON.stringify(Array.isArray(parsed) ? parsed : []); } catch { /* expected: JSON.parse of a caller-supplied runtime-task array string — a non-JSON string normalizes to '[]' exactly as db.js _runtimeJsonArray does */ }
  }
  return '[]';
}
function runtimeJsonObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return JSON.stringify(value);
  if (typeof value === 'string' && value.trim()) {
    try { const parsed = JSON.parse(value); return JSON.stringify(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}); } catch { /* expected: JSON.parse of a caller-supplied runtime-task object string — a non-JSON string normalizes to '{}' exactly as db.js _runtimeJsonObject does */ }
  }
  return '{}';
}
// Mirror db.js _parseRuntimeTask exactly (dual camelCase+snake_case keys, parsed JSON,
// numeric epoch-millis timestamps). BIGINT columns arrive as strings from node-pg;
// Number() reconstructs the same numbers SQLite returns.
function parseRuntimeTaskRow(row) {
  if (!row) return null;
  let caps = [];
  let metadata = {};
  try { caps = JSON.parse(row.control_caps || '[]'); } catch { /* expected: JSON.parse of runtime_tasks.control_caps — a malformed column yields [] exactly as db.js _parseRuntimeTask does */ }
  try { metadata = JSON.parse(row.metadata_json || '{}'); } catch { /* expected: JSON.parse of runtime_tasks.metadata_json — a malformed column yields {} exactly as db.js _parseRuntimeTask does */ }
  return {
    taskId: row.task_id,
    task_id: row.task_id,
    ctmSessionId: row.ctm_session_id,
    ctm_session_id: row.ctm_session_id,
    originInstanceId: row.origin_instance_id || '',
    origin_instance_id: row.origin_instance_id || '',
    agentSessionId: row.agent_session_id || '',
    agent_session_id: row.agent_session_id || '',
    turnId: row.turn_id || '',
    turn_id: row.turn_id || '',
    kind: row.kind || 'task',
    label: row.label || '',
    status: row.status || 'running',
    foregroundState: row.foreground_state || 'foreground',
    foreground_state: row.foreground_state || 'foreground',
    provider: row.provider || '',
    model: row.model || '',
    toolName: row.tool_name || '',
    tool_name: row.tool_name || '',
    summary: row.summary || '',
    inputPreview: row.input_preview || '',
    input_preview: row.input_preview || '',
    outputRef: row.output_ref || '',
    output_ref: row.output_ref || '',
    controlCaps: Array.isArray(caps) ? caps : [],
    control_caps: Array.isArray(caps) ? caps : [],
    workerScope: row.worker_scope || '',
    worker_scope: row.worker_scope || '',
    startedAt: Number(row.started_at || 0),
    started_at: Number(row.started_at || 0),
    updatedAt: Number(row.updated_at || 0),
    updated_at: Number(row.updated_at || 0),
    completedAt: Number(row.completed_at || 0),
    completed_at: Number(row.completed_at || 0),
    metadata,
    metadata_json: row.metadata_json || '{}',
  };
}
// memda.runtime_work_items — column order matches SQLite `SELECT *` (CREATE TABLE
// order in packages/agent/brain.js migration 26). Small int columns (lane/priority/
// attempts/max_attempts) cast ::int so node-pg returns JS numbers (INTEGER ports
// to BIGINT which node-pg stringifies). The epoch-ms columns (not_before/
// lease_expires_at/created_at/updated_at/completed_at) hold Date.now() values
// that overflow int4, so they are cast ::float8 — still a JS number (they fit in
// a double) matching better-sqlite3, and NULL stays NULL.
function runtimeWorkItemSelect(alias = 'w') {
  const w = alias;
  return [
    `${w}.id`, `${w}.kind`,
    `${w}.lane::int AS lane`, `${w}.priority::int AS priority`,
    `${w}.state`, `${w}.payload_json`, `${w}.cursor_json`,
    `${w}.attempts::int AS attempts`, `${w}.max_attempts::int AS max_attempts`,
    `${w}.not_before::float8 AS not_before`,
    `${w}.lease_owner`, `${w}.lease_expires_at::float8 AS lease_expires_at`,
    `${w}.last_error`,
    `${w}.created_at::float8 AS created_at`, `${w}.updated_at::float8 AS updated_at`,
    `${w}.completed_at::float8 AS completed_at`,
  ].join(', ');
}
// Mirror packages/agent/brain.js _safeParseJson: null/'' → fallback, parse-error → fallback.
function rwiSafeParseJson(value, fallback) {
  if (value == null || value === '') return fallback;
  try { const parsed = JSON.parse(value); return parsed == null ? fallback : parsed; }
  catch { return fallback; }
}
// Mirror packages/agent/brain.js _runtimeWorkItemRowToPublic: spread the row, then append
// parsed payload/cursor (in that key order).
function runtimeWorkItemPublic(row) {
  if (!row) return null;
  return { ...row, payload: rwiSafeParseJson(row.payload_json, {}), cursor: rwiSafeParseJson(row.cursor_json, {}) };
}
// ctm.session_diagnostics — raw-row select used by the read handler before it
// applies the SAME JS projection the SQLite fn does (spread parsed details_json).
// Column order matches SQLite `SELECT *` (table order): id, session_id, event,
// details_json, created_at. id cast ::int so node-pg returns a JS number.
function sessionDiagnosticSelect(alias = 's') {
  const s = alias;
  return [`${s}.id::int AS id`, `${s}.session_id`, `${s}.event`,
    `${s}.details_json`, `${s}.created_at`].join(', ');
}
// Mirror of db.js _sanitizeDiagnosticDetails so the Postgres write stores the
// SAME details_json shape SQLite would (drop null, clamp long strings/arrays,
// recurse into objects). Without this an oversized/nested live payload would
// round-trip differently on the two engines and diverge on read.
function sanitizeDiagnosticDetails(details) {
  const out = {};
  for (const [key, value] of Object.entries(details || {})) {
    if (value == null) continue;
    if (typeof value === 'string') {
      out[key] = value.length > 500 ? `${value.slice(0, 497)}...` : value;
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value;
    } else if (Array.isArray(value)) {
      out[key] = value.slice(0, 20).map((item) => (
        typeof item === 'string' && item.length > 200 ? `${item.slice(0, 197)}...` : item
      ));
    } else if (typeof value === 'object') {
      out[key] = sanitizeDiagnosticDetails(value);
    }
  }
  return out;
}
// Placed at top-level in pg-backend.js just before the `// ‹FANOUT_HELPERS›`
// marker. These mirror db.js `_canonicalSessionModelPreferenceId` /
// `_cleanSessionModelPreferenceInput` — the cleaning runs in db.js before the
// SQLite write, so the PG handler (which receives the RAW input via the seam)
// must replicate it byte-for-byte or the stored/returned values drift.
function canonicalSessionModelPreferenceId(modelId) {
  return String(modelId || '').trim()
    .replace(/@(default|latest)$/i, '')
    .replace(/@20\d{6}$/i, '');
}
function cleanSessionModelPreferenceInput(input = {}) {
  const clean = (value, max) => String(value || '').trim().slice(0, max);
  const rawModelId = clean(input.modelId || input.model_id || input.model, 256);
  const modelId = canonicalSessionModelPreferenceId(rawModelId);
  const aliasNormalized = !!rawModelId && modelId !== rawModelId;
  return {
    ctmSessionId: clean(input.ctmSessionId || input.ctm_session_id || input.sessionId || input.id, 160),
    agentType: clean(input.agentType || input.agent_type || 'memda', 60) || 'memda',
    providerType: clean(input.providerType || input.provider_type || input.model_provider || input.provider, 120),
    providerId: aliasNormalized ? '' : clean(input.providerId || input.provider_id, 160),
    modelId,
    registryId: aliasNormalized ? '' : clean(input.registryId || input.registry_id || input.model_registry_id, 256),
    scope: clean(input.scope || 'session', 40) || 'session',
    source: clean(input.source || 'user', 80) || 'user',
    pinned: input.pinned === false || input.pinned === 0 ? 0 : 1,
    reasoningEffort: input.reasoningEffort == null && input.reasoning_effort == null
      ? null
      : clean(input.reasoningEffort ?? input.reasoning_effort, 40).toLowerCase() || null,
  };
}
function normalizeSmartRoutingModeForDb(value) {
  const raw = String(value || '').trim().toLowerCase().replace(/_/g, '-');
  if (raw === 'manager' || raw === 'option-4' || raw === 'option4') return 'manager';
  if (raw === 'agents' || raw === 'agent' || raw === 'option-2' || raw === 'option2') return 'agents';
  if (raw === 'mixed' || raw === 'mix' || raw === 'option-3' || raw === 'option3') return 'mixed';
  if (raw === 'models' || raw === 'model' || raw === 'auto' || raw === 'option-1' || raw === 'option1') return 'models';
  return '';
}
function normalizeSmartRoutingAgentForDb(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (raw === 'codex' || raw === 'claude' || raw === 'memda') {
    return raw;
  }
  return '';
}
function cleanSessionSmartRoutingPreferenceInput(input = {}) {
  const clean = (value, max) => String(value || '').trim().slice(0, max);
  return {
    ctmSessionId: clean(input.ctmSessionId || input.ctm_session_id || input.sessionId || input.id, 160),
    agentType: clean(input.agentType || input.agent_type || 'memda', 60) || 'memda',
    mode: normalizeSmartRoutingModeForDb(
      input.smartRoutingMode
      || input.smart_routing_mode
      || input.mode
      || (input.smartRouting && input.smartRouting.mode)
      || (input.smart_routing && input.smart_routing.mode)
      || ''
    ) || 'models',
    agentFilter: normalizeSmartRoutingAgentForDb(
      input.smartRoutingAgentFilter
      || input.smartRoutingAgentType
      || input.smart_routing_agent_filter
      || input.routingAgentType
      || input.routing_agent_type
      || input.agentFilter
      || input.agent_filter
      || input.agent
      || (input.smartRouting && (input.smartRouting.agentType || input.smartRouting.agentFilter))
      || (input.smart_routing && (input.smart_routing.agentType || input.smart_routing.agentFilter))
      || ''
    ),
  };
}
function smartRoutingSummaryRow(row) {
  if (!row) return null;
  return {
    ctm_session_id: row.ctm_session_id || '',
    ctmSessionId: row.ctm_session_id || '',
    agent_type: row.agent_type || '',
    agentType: row.agent_type || '',
    summary: row.summary || '',
    latest_prompt: row.latest_prompt || '',
    latestPrompt: row.latest_prompt || '',
    latest_outcome: row.latest_outcome || '',
    latestOutcome: row.latest_outcome || '',
    routing_text: row.routing_text || '',
    routingText: row.routing_text || '',
    source: row.source || '',
    input_fingerprint: row.input_fingerprint || '',
    inputFingerprint: row.input_fingerprint || '',
    message_count: Number(row.message_count || 0) || 0,
    messageCount: Number(row.message_count || 0) || 0,
    last_message_at: row.last_message_at || '',
    lastMessageAt: row.last_message_at || '',
    updated_at: Number(row.updated_at || 0) || 0,
    updatedAt: Number(row.updated_at || 0) || 0,
    llm_refreshed_at: Number(row.llm_refreshed_at || 0) || 0,
    llmRefreshedAt: Number(row.llm_refreshed_at || 0) || 0,
    error: row.error || '',
  };
}
function smartRoutingSummarySelect(alias = 's') {
  const s = alias;
  return [
    `${s}.ctm_session_id`, `${s}.agent_type`, `${s}.summary`, `${s}.latest_prompt`,
    `${s}.latest_outcome`, `${s}.routing_text`, `${s}.source`, `${s}.input_fingerprint`,
    `${s}.message_count`, `${s}.last_message_at`,
    `${s}.updated_at`, `${s}.llm_refreshed_at`,
    `${s}.error`,
  ].join(', ');
}
function cleanSmartRoutingSummaryInput(input = {}) {
  const clean = (value, max) => String(value || '').trim().slice(0, max);
  return {
    ctmSessionId: clean(input.ctmSessionId || input.ctm_session_id || input.sessionId || input.id, 160),
    agentType: clean(input.agentType || input.agent_type || '', 60),
    summary: clean(input.summary, 240),
    latestPrompt: clean(input.latestPrompt || input.latest_prompt, 500),
    latestOutcome: clean(input.latestOutcome || input.latest_outcome, 500),
    routingText: clean(input.routingText || input.routing_text, 2000),
    source: clean(input.source || 'derived', 40),
    inputFingerprint: clean(input.inputFingerprint || input.input_fingerprint, 260),
    messageCount: Number(input.messageCount || input.message_count || 0) || 0,
    lastMessageAt: clean(input.lastMessageAt || input.last_message_at, 80),
    updatedAt: Number(input.updatedAt || input.updated_at || Date.now()) || Date.now(),
    llmRefreshedAt: Number(input.llmRefreshedAt || input.llm_refreshed_at || 0) || 0,
    error: clean(input.error, 500),
  };
}
// memda.shadow_results — full-row select for getShadowResultById. Column order
// matches SQLite `SELECT *` (CREATE TABLE order; the token counters were also
// declared via ALTER but the CREATE TABLE lists them before created_at, so a
// fresh DB has them in-place there). Integer columns (INTEGER → BIGINT) are cast
// ::int so node-pg returns JS numbers; REAL columns (→ DOUBLE PRECISION) are
// parsed to numbers natively so they need no cast.
function shadowResultSelect(alias = 's') {
  const s = alias;
  return [
    `${s}.id`, `${s}.session_id`, `${s}.task_type`, `${s}.prompt`,
    `${s}.primary_response`, `${s}.primary_model`,
    `${s}.primary_latency_ms::int AS primary_latency_ms`,
    `${s}.shadow_response`, `${s}.shadow_model`,
    `${s}.shadow_latency_ms::int AS shadow_latency_ms`,
    `${s}.primary_score`, `${s}.shadow_score`,
    `${s}.eval_method`, `${s}.judge_model`,
    `${s}.evaluated_at`,
    `${s}.input_tokens::int AS input_tokens`,
    `${s}.output_tokens::int AS output_tokens`,
    `${s}.gen_tok_per_sec`, `${s}.created_at`,
  ].join(', ');
}
function skillUsageSelect(alias = 's') {
  const s = alias;
  // Column order matches SQLite `SELECT *` (table order): id, skill_name, source,
  // frequency, last_used_at, created_at. int columns cast so node-pg returns numbers.
  return [`${s}.id::int AS id`, `${s}.skill_name`, `${s}.source`,
    `${s}.frequency::int AS frequency`, `${s}.last_used_at`, `${s}.created_at`].join(', ');
}
// skills / skill_executions: column order matches SQLite `SELECT *` (CREATE TABLE
// order — every ALTER-added column is already present in the literal at that
// position). int columns cast so node-pg returns JS numbers (int8 stringifies);
// TEXT columns (incl. the uuid id) need no cast.
function skillSelect(alias = 's') {
  const s = alias;
  return [
    `${s}.id`, `${s}.name`, `${s}.description`, `${s}.tool_definitions`,
    `${s}.trigger_type`, `${s}.trigger_config`, `${s}.prompt_template`, `${s}.execution`,
    `${s}.enabled::int AS enabled`, `${s}.success_count::int AS success_count`,
    `${s}.failure_count::int AS failure_count`, `${s}.last_run`, `${s}.last_result`,
    `${s}.config_values`, `${s}.import_source_tool`, `${s}.import_source_path`,
    `${s}.import_content_hash`, `${s}.import_customized::int AS import_customized`,
    `${s}.import_update_available::int AS import_update_available`, `${s}.import_updated_at`,
    `${s}.auto_disabled_at`, `${s}.auto_disabled_reason`,
    `${s}.auto_disabled_attempts::int AS auto_disabled_attempts`, `${s}.last_probe_at`,
    `${s}.auth_profile_id`, `${s}.archived_at`, `${s}.archive_reason`,
    `${s}.restore_enabled::int AS restore_enabled`, `${s}.created_at`,
  ].join(', ');
}
const SKILL_META_INTEGER_COLUMNS = new Set([
  'enabled',
  'success_count',
  'failure_count',
  'import_customized',
  'import_update_available',
  'auto_disabled_attempts',
  'restore_enabled',
]);
function skillMetaSelect(alias = 's') {
  return SKILL_META_COLUMN_NAMES.map(column => (
    SKILL_META_INTEGER_COLUMNS.has(column)
      ? `${alias}.${column}::int AS ${column}`
      : `${alias}.${column}`
  )).join(', ');
}
function skillExecutionSelect(alias = 'e') {
  const e = alias;
  return [
    `${e}.id`, `${e}.skill_id`, `${e}.status`,
    `${e}.memories_created::int AS memories_created`,
    `${e}.duration_ms::int AS duration_ms`, `${e}.model`,
    `${e}.created_at`,
    // Migration 89: ALTER-added columns sit at the end of the SQLite table, so
    // they trail the list here too — keeps this select aligned with `SELECT *`.
    `${e}.error_class`, `${e}.artifact_path`,
  ].join(', ');
}
function skillExecutionMetaSelect(alias = 'e') {
  const e = alias;
  return [
    `${e}.id`, `${e}.skill_id`, `${e}.status`,
    `${e}.memories_created::int AS memories_created`,
    `${e}.duration_ms::int AS duration_ms`, `${e}.model`,
    `${e}.created_at`,
    `${e}.error_class`, `${e}.artifact_path`,
  ].join(', ');
}

function boundedCollectionRows(rows, limit, fromTail = false) {
  if (rows.length <= limit) return rows;
  const data = fromTail ? rows.slice(rows.length - limit) : rows.slice(0, limit);
  if (data[0]) data[0] = { ...data[0], truncated: true, collection_truncated: true };
  return data;
}
// The Postgres twins of the Slack-inbound ledger ops, and their row projection
// helper, were deleted together with the bundled
// Slack mentions skill. The `memda.slack_inbound_events` DDL is dropped by
// migration 97.
// startup_tasks: crash-safe active-session restore state. Column order matches
// SQLite `SELECT *` (CREATE TABLE order, ALTER-added columns last) so the
// order-sensitive set comparator hashes identical key orders; the INTEGER
// columns (BIGINT in the ported schema) are cast ::int so node-pg returns JS
// numbers matching better-sqlite3.
function startupTaskSelect(alias = 's') {
  const s = alias;
  return [
    `${s}.ctm_session_id`,
    `${s}.label`,
    `${s}.cmd`,
    `${s}.args`,
    `${s}.cwd`,
    `${s}.created_at`,
    `${s}.model_id`,
    `${s}.type`,
    `${s}.chat_session_id`,
    `${s}.worktree_path`,
    `${s}.branch`,
    `${s}.ctm_instance_id`,
    `${s}.ctm_pid::int AS ctm_pid`,
    `${s}.status`,
    `${s}.exited_at`,
    `${s}.last_heartbeat`,
    `${s}.attention_dismissed_at::int AS attention_dismissed_at`,
    `${s}.attention_dismissed_input_at::int AS attention_dismissed_input_at`,
    `${s}.last_user_prompt_input_at::int AS last_user_prompt_input_at`,
    `COALESCE(${s}.last_meaningful_activity_at, 0)::int AS last_meaningful_activity_at`,
    `COALESCE(${s}.lifecycle_pinned, 0)::int AS lifecycle_pinned`,
    `COALESCE(${s}.workspace_logical_id, '') AS workspace_logical_id`,
    `COALESCE(${s}.workspace_rel_path, '') AS workspace_rel_path`,
    `COALESCE(${s}.origin_instance_id, '') AS origin_instance_id`,
    `COALESCE(${s}.current_owner_instance_id, '') AS current_owner_instance_id`,
    `COALESCE(${s}.parked_at, '') AS parked_at`,
    `COALESCE(${s}.park_reason, '') AS park_reason`,
    `COALESCE(${s}.content_generation, 1)::int AS content_generation`,
  ].join(', ');
}
// Mirror db.js getStartupTask/listStartupTasks JS transform EXACTLY (same key
// insertion order → identical JSON.stringify for the set comparator). On the
// current schema the legacy agent_*/claude_* columns don't exist, so the row
// object has no such keys and the aliases resolve to null on both engines.
function shapeStartupTaskRow(row) {
  const agentSessionId = row.agent_session_id || row.claude_session_id || null;
  const agentProjectDir = row.agent_project_dir || row.claude_project_dir || null;
  return {
    ...row,
    session_id: row.ctm_session_id,
    agent_session_id: agentSessionId,
    agent_project_dir: agentProjectDir,
    claude_session_id: agentSessionId,
    claude_project_dir: agentProjectDir,
    args: JSON.parse(row.args || '[]'),
  };
}
// The `memda.briefing_items` projection (briefingItemSelect)
// and its BRIEFING_ITEM_UPDATE_COLS allowlist are gone — brain migration 97 drops
// the table.
// Placed at the ‹FANOUT_HELPERS› marker in packages/shared/storage/pg-backend.js:

// memda.chat_messages — column order matches SQLite `SELECT *` (PRAGMA order:
// the ALTER-added attachments/parent_uuid come LAST, and their pair after
// them). int columns cast ::int so node-pg returns JS numbers (int8/bigint
// stringify); id/session_id are TEXT.
function chatMessageSelect(alias = 'm') {
  const m = alias;
  return [
    `${m}.id`, `${m}.role`, `${m}.content`, `${m}.channel`, `${m}.session_id`,
    `${m}.model_provider`, `${m}.model_id`, `${m}.latency_ms::int AS latency_ms`,
    `${m}.tokens_used::int AS tokens_used`, `${m}.created_at`,
    `${m}.parent_uuid`, `${m}.session_seq::int AS session_seq`,
    `${m}.context_sources_json`, `${m}.stop_reason`,
  ].join(', ');
}
// Mirrors brain.js's normalizeContextSources /
// normalizeStopReason EXACTLY (the shadow comparator compares the stored column,
// so the two writers must agree byte for byte): entries are {type, id, label,
// via?}, de-duplicated on `type|id|via`, capped at 20, serialised to JSON — or
// NULL when the turn injected nothing.
const CONTEXT_SOURCES_MAX = 20;
function normalizeContextSources(list) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const type = raw.type == null ? '' : String(raw.type);
    const id = raw.id == null ? '' : String(raw.id);
    if (!type || !id) continue;
    const via = raw.via == null ? '' : String(raw.via);
    const key = `${type}|${id}|${via}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ type, id, label: raw.label == null ? '' : String(raw.label), ...(via ? { via } : {}) });
    if (out.length >= CONTEXT_SOURCES_MAX) break;
  }
  return out.length ? JSON.stringify(out) : null;
}
const STOP_REASONS = new Set(['tool_budget', 'turn_budget', 'timeout']);
function normalizeStopReason(value) {
  if (value == null) return null;
  const text = String(value);
  return STOP_REASONS.has(text) ? text : null;
}
// memda.chat_message_parts — column order matches SQLite `SELECT *` (CREATE TABLE
// order). ordinal is the only int column (cast ::int); data_json stays TEXT.
function chatMessagePartSelect(alias = 'p') {
  const p = alias;
  return [
    `${p}.id`, `${p}.session_id`, `${p}.message_id`, `${p}.parent_message_id`,
    `${p}.turn_id`, `${p}.role`, `${p}.part_type`,
    `${p}.ordinal::int AS ordinal`, `${p}.content`, `${p}.created_at`,
  ].join(', ');
}
// Mirror brain.js _jsonString / _jsonValue / _hydrateChatPart so listChatMessageParts
// returns the SAME hydrated shape (row + parsed `data`) the SQLite fn returns.
function chatJsonString(value) {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value == null ? {} : value); } catch (_) { return '{}'; }
}
function chatJsonValue(value, fallback) {
  if (value == null || value === '') return fallback;
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch (_) { return fallback; }
}
function hydrateChatPart(row) {
  if (!row) return null;
  return { ...row, data: {} };
}

function conversationIntFields(row) {
  if (!row) return null;
  const out = { ...row };
  for (const key of ['turn_seq', 'attempt_no', 'session_seq', 'token_count', 'context_window',
    'context_generation', 'active_path_leaf_count', 'attempts_after_fork',
    'source_schema_version', 'source_projection_epoch', 'source_row_count',
    'source_prompt_count']) {
    if (out[key] != null) out[key] = Number(out[key]);
  }
  return out;
}

const CONVERSATION_EVENT_INTEGER_COLUMNS_PG = Object.freeze({
  generation: 'generation', token_count: 'token_count', through_turn_seq: 'through_turn_seq',
  materialized_turn_count: 'materialized_turn_count',
  materialized_attempt_count: 'materialized_attempt_count',
  materialized_event_count: 'materialized_event_count', turn_seq: 'turn_seq_ref',
  attempt_no: 'attempt_no',
});
const CONVERSATION_EVENT_TEXT_COLUMNS_PG = Object.freeze({
  reason: 'reason', status: 'event_status', parent_turn_id: 'parent_turn_id',
  edit_of_turn_id: 'edit_of_turn_id', retry_of_turn_id: 'retry_of_turn_id',
  source_message_id: 'source_message_id', origin_turn_id: 'origin_turn_id',
  turn_id: 'turn_id_ref', revert_event_id: 'revert_event_id',
  parent_session_id: 'parent_session_id', forked_from_turn_id: 'forked_from_turn_id',
});
let CONVERSATION_EVENT_STORAGE_COLUMNS_PG; srv.$step(() => { (CONVERSATION_EVENT_STORAGE_COLUMNS_PG = Object.freeze([
  ...Object.values(CONVERSATION_EVENT_INTEGER_COLUMNS_PG),
  ...Object.values(CONVERSATION_EVENT_TEXT_COLUMNS_PG),
  'affected_turn_ids_json', 'source_message_ids_json', 'replicas_json', 'permanent',
])); }, 'const');

function conversationEventIdArrayPg(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 500).map((item) => String(item || '').slice(0, 240)).filter(Boolean);
}

function conversationEventReplicasPg(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 500).map((replica) => ({
    session_id: String(replica?.session_id || '').slice(0, 240),
    source_message_ids: conversationEventIdArrayPg(replica?.source_message_ids),
  })).filter((replica) => replica.session_id);
}

function conversationEventControlColumnsPg(payload = {}) {
  const columns = {};
  for (const column of CONVERSATION_EVENT_STORAGE_COLUMNS_PG) columns[column] = null;
  for (const [key, column] of Object.entries(CONVERSATION_EVENT_INTEGER_COLUMNS_PG)) {
    const numeric = Number(payload?.[key]);
    columns[column] = payload?.[key] == null || !Number.isFinite(numeric) ? null : Math.trunc(numeric);
  }
  for (const [key, column] of Object.entries(CONVERSATION_EVENT_TEXT_COLUMNS_PG)) {
    columns[column] = payload?.[key] == null ? null : String(payload[key]).slice(0, 240);
  }
  columns.affected_turn_ids_json = chatJsonString(conversationEventIdArrayPg(payload?.affected_turn_ids));
  columns.source_message_ids_json = chatJsonString(conversationEventIdArrayPg(payload?.source_message_ids));
  columns.replicas_json = chatJsonString(conversationEventReplicasPg(payload?.replicas));
  columns.permanent = payload?.permanent == null ? null : (payload.permanent ? 1 : 0);
  return columns;
}

function conversationEventPayloadPg(row) {
  const payload = {};
  for (const [key, column] of Object.entries(CONVERSATION_EVENT_INTEGER_COLUMNS_PG)) {
    if (row?.[column] != null) payload[key] = Number(row[column]);
  }
  for (const [key, column] of Object.entries(CONVERSATION_EVENT_TEXT_COLUMNS_PG)) {
    if (row?.[column] != null && row[column] !== '') payload[key] = row[column];
  }
  for (const [key, column] of [
    ['affected_turn_ids', 'affected_turn_ids_json'],
    ['source_message_ids', 'source_message_ids_json'],
  ]) {
    const values = conversationEventIdArrayPg(chatJsonValue(row?.[column], []));
    if (values.length) payload[key] = values;
  }
  const replicas = conversationEventReplicasPg(chatJsonValue(row?.replicas_json, []));
  if (replicas.length) payload.replicas = replicas;
  if (row?.permanent != null) payload.permanent = Boolean(Number(row.permanent));
  return payload;
}

function hydrateConversationEventPg(row) {
  const event = conversationIntFields(row);
  return event ? { ...event, payload: conversationEventPayloadPg(event) } : event;
}

async function conversationItemAliasesPg(pool, sessionId, itemType, itemId, primarySource) {
  const { rows } = await pool.query(`SELECT source_message_id
    FROM memda.conversation_item_sources
    WHERE session_id = $1 AND item_type = $2 AND item_id = $3
    ORDER BY source_ordinal, source_message_id`, [sessionId, itemType, itemId]);
  const aliases = rows.map((row) => String(row.source_message_id));
  if (primarySource && !aliases.includes(String(primarySource))) aliases.unshift(String(primarySource));
  return aliases;
}

function conversationAliasesFromMap(aliasMap, itemType, itemId, primarySource) {
  const aliases = [...(aliasMap.get(`${itemType}:${itemId}`) || [])];
  if (primarySource && !aliases.includes(String(primarySource))) aliases.unshift(String(primarySource));
  return aliases;
}

async function appendConversationEventPg(pool, input = {}) {
  if (input.source_key) {
    const existing = await pool.query(
      'SELECT * FROM memda.conversation_events WHERE session_id = $1 AND source_key = $2',
      [input.session_id, input.source_key]);
    if (existing.rows[0]) return hydrateConversationEventPg(existing.rows[0]);
  }
  // Lock the owning session so concurrent appends serialize the MAX+1 ledger sequence.
  await pool.query('SELECT id FROM memda.conversation_sessions WHERE id = $1 FOR UPDATE', [input.session_id]);
  const seq = await pool.query(
    'SELECT COALESCE(MAX(session_seq), 0) + 1 AS seq FROM memda.conversation_events WHERE session_id = $1',
    [input.session_id]);
  const row = {
    id: require('crypto').randomUUID(),
    session_id: input.session_id,
    session_seq: Number(seq.rows[0].seq),
    event_type: input.event_type,
    entity_type: input.entity_type || null,
    entity_id: input.entity_id || null,
    source_key: input.source_key || null,
    ...conversationEventControlColumnsPg(input.payload),
  };
  const insertColumns = [
    'id', 'session_id', 'session_seq', 'event_type', 'entity_type', 'entity_id', 'source_key',
    ...CONVERSATION_EVENT_STORAGE_COLUMNS_PG,
  ];
  const values = insertColumns.map((column) => row[column]);
  const inserted = await pool.query(
    `INSERT INTO memda.conversation_events
       (${insertColumns.join(', ')}, created_at)
     VALUES (${values.map((_, index) => `$${index + 1}`).join(', ')},
             to_char(now(), 'YYYY-MM-DD HH24:MI:SS')) RETURNING *`, values);
  return hydrateConversationEventPg(inserted.rows[0]);
}

function conversationTurnsWithVersionGroups(turns) {
  const byId = new Map(turns.map((turn) => [turn.id, turn]));
  const familyByTurn = new Map();
  const resolveFamilyId = (turn) => {
    if (familyByTurn.has(turn.id)) return familyByTurn.get(turn.id);
    let cursor = turn;
    const visited = new Set();
    while (cursor?.edit_of_turn_id && !visited.has(cursor.id)) {
      visited.add(cursor.id);
      const previous = byId.get(cursor.edit_of_turn_id);
      if (!previous) break;
      cursor = previous;
    }
    const familyId = cursor?.id || turn.id;
    for (const id of visited) familyByTurn.set(id, familyId);
    familyByTurn.set(turn.id, familyId);
    return familyId;
  };
  const groups = new Map();
  for (const turn of turns) {
    const familyId = resolveFamilyId(turn);
    if (!groups.has(familyId)) groups.set(familyId, []);
    groups.get(familyId).push(turn);
  }
  return turns.map((turn) => ({
    ...turn,
    versions: (groups.get(resolveFamilyId(turn)) || [turn]).map((version) => ({ ...version })),
  }));
}
// @a4-epilogue-begin
srv.$provide({
  get runtimeTurnSelect() { return runtimeTurnSelect; },
  get parseRuntimeEventRow() { return parseRuntimeEventRow; }, get pgSearchTerms() { return pgSearchTerms; },
  get pgLikePattern() { return pgLikePattern; }, get pgSearchSnippet() { return pgSearchSnippet; },
  get parseRuntimeTurnRow() { return parseRuntimeTurnRow; },
  get RUNTIME_TURN_STATUSES() { return RUNTIME_TURN_STATUSES; },
  get benchmarkRunSelect() { return benchmarkRunSelect; },
  get benchmarkRunMetaSelect() { return benchmarkRunMetaSelect; },
  get MODEL_SCORECARD_AGG() { return MODEL_SCORECARD_AGG; }, get evalDaysCutoff() { return evalDaysCutoff; },
  get VALID_MODEL_ROUTING_ROUTE_SOURCES() { return VALID_MODEL_ROUTING_ROUTE_SOURCES; },
  get normalizeModelRoutingPolicyId() { return normalizeModelRoutingPolicyId; },
  get modelRoutingStringOrNull() { return modelRoutingStringOrNull; },
  get modelRoutingJsonOrNull() { return modelRoutingJsonOrNull; },
  get modelRoutingRouteSelect() { return modelRoutingRouteSelect; },
  get modelRoutingRouteRowToPublic() { return modelRoutingRouteRowToPublic; },
  get modelUsageLedgerSelect() { return modelUsageLedgerSelect; },
  get ledgerFiniteNumber() { return ledgerFiniteNumber; },
  get ledgerNonNegativeInt() { return ledgerNonNegativeInt; },
  get isLocalFreeUsageProvider() { return isLocalFreeUsageProvider; },
  get ledgerMetadataText() { return ledgerMetadataText; },
  get normalizeLedgerTokens() { return normalizeLedgerTokens; },
  get parseLedgerRow() { return parseLedgerRow; }, get pgModelUsageWhere() { return pgModelUsageWhere; },
  get pendingQuestionSelect() { return pendingQuestionSelect; }, get peopleSelect() { return peopleSelect; },
  get PERSON_ALLOWED_FIELDS() { return PERSON_ALLOWED_FIELDS; }, get personaSelect() { return personaSelect; },
  get PERSONA_UPDATE_COLS() { return PERSONA_UPDATE_COLS; },
  get runtimeTaskSelect() { return runtimeTaskSelect; }, get runtimeJsonArray() { return runtimeJsonArray; },
  get runtimeJsonObject() { return runtimeJsonObject; },
  get parseRuntimeTaskRow() { return parseRuntimeTaskRow; },
  get runtimeWorkItemSelect() { return runtimeWorkItemSelect; },
  get runtimeWorkItemPublic() { return runtimeWorkItemPublic; },
  get sessionDiagnosticSelect() { return sessionDiagnosticSelect; },
  get sanitizeDiagnosticDetails() { return sanitizeDiagnosticDetails; },
  get cleanSessionModelPreferenceInput() { return cleanSessionModelPreferenceInput; },
  get cleanSessionSmartRoutingPreferenceInput() { return cleanSessionSmartRoutingPreferenceInput; },
  get smartRoutingSummaryRow() { return smartRoutingSummaryRow; },
  get smartRoutingSummarySelect() { return smartRoutingSummarySelect; },
  get cleanSmartRoutingSummaryInput() { return cleanSmartRoutingSummaryInput; },
  get shadowResultSelect() { return shadowResultSelect; }, get skillUsageSelect() { return skillUsageSelect; },
  get skillSelect() { return skillSelect; }, get skillMetaSelect() { return skillMetaSelect; },
  get skillExecutionSelect() { return skillExecutionSelect; },
  get skillExecutionMetaSelect() { return skillExecutionMetaSelect; },
  get boundedCollectionRows() { return boundedCollectionRows; },
  get startupTaskSelect() { return startupTaskSelect; },
  get shapeStartupTaskRow() { return shapeStartupTaskRow; },
  get chatMessageSelect() { return chatMessageSelect; },
  get normalizeContextSources() { return normalizeContextSources; },
  get normalizeStopReason() { return normalizeStopReason; },
  get chatMessagePartSelect() { return chatMessagePartSelect; }, get chatJsonValue() { return chatJsonValue; },
  get hydrateChatPart() { return hydrateChatPart; },
  get conversationIntFields() { return conversationIntFields; },
  get conversationEventIdArrayPg() { return conversationEventIdArrayPg; },
  get conversationEventReplicasPg() { return conversationEventReplicasPg; },
  get hydrateConversationEventPg() { return hydrateConversationEventPg; },
  get conversationItemAliasesPg() { return conversationItemAliasesPg; },
  get conversationAliasesFromMap() { return conversationAliasesFromMap; },
  get appendConversationEventPg() { return appendConversationEventPg; },
  get conversationTurnsWithVersionGroups() { return conversationTurnsWithVersionGroups; },
}, 'ffffffcffcfcfffffffffffffffcfcffffffffffffffffffffffffffffffffffff');
}; // @a4-epilogue-end
