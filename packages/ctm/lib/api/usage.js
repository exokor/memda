'use strict';

const { reduceUsageObservations, computeUsageMetrics } = require('@memda/shared/usage-accounting');
const { sumTokenUsage } = require('@memda/shared/usage-contract');
const { reconcileUsageEvidence } = require('@memda/shared/usage-reconciliation');
const { registerApiRoutes, listRegisteredRoutes } = require('../api-router');
const { createErrorSink } = require('../error-sink');
const { routeDetail } = require('../usage-ledger/task-coordinator');

const errorSink = createErrorSink({ name: 'usage-api' });

const ID = /^[A-Za-z0-9._:@/+\-]{1,160}$/;
const SCOPES = new Set(['session', 'prompt_tree', 'agent_direct', 'agent_tree', 'task_tree', 'turn_tree']);
const GROUPINGS = new Set(['heuristics', 'jev']);
const OWNER_PAGE_SIZE = 500;
const OWNER_MAX_ROWS = 10000;
const DAY_MS = 86_400_000;
let configured;

function defaults() {
  const dbOwner = require('../../db-owner-client');
  return {
    getDbPath: () => dbOwner.getDbPath(), requestOnActiveReadPool: require('../read-pool-client').requestOnActiveReadPool, requestJson: require('../memda-client').requestJson, now: Date.now,
    readJsonBody: readJsonBody,
    // The ONE running ledger client (server.js starts it once).
    // Reached through the module accessor rather than threaded through every call site, and
    // overridable per test via configure(). `client.js` does no fs and no SQL on the main
    // thread, so requiring it here keeps main-thread-lint / mainloop-sync-io-lint clean.
    usageLedger: () => require('../usage-ledger/client').currentUsageLedger(),
  };
}
function configure(overrides = {}) { configured = { ...defaults(), ...overrides }; }
function dependencies() { return configured || (configured = defaults()); }
function send(res, status, payload) { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(payload)); }
function identifier(params, key) { const value = params.get(key); if (!value) return undefined; if (!ID.test(value)) throw new TypeError(`${key} is invalid`); return value; }
function timestamp(params, key) { const value = params.get(key); if (!value) return undefined; if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value) || Number.isNaN(Date.parse(value))) throw new TypeError(`${key} must be an ISO timestamp with timezone`); return new Date(value).toISOString(); }
function pageLimit(params) { const raw = params.get('limit'); if (!raw) return 100; if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 500) throw new TypeError('limit must be between 1 and 500'); return Number(raw); }
function readJsonBody(req, limitBytes = 4096) {
  if (req.body !== undefined) return Promise.resolve(req.body); // a pre-parsed body (tests, upstream middleware)
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (chunk) => { size += chunk.length; if (size > limitBytes) { reject(new TypeError('body is too large')); req.destroy?.(); } else chunks.push(chunk); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(new TypeError('body must be JSON')); } }); // HANDLE: a malformed body is the caller's 400
    req.on('error', reject);
  });
}
// The router hands over raw (still percent-encoded) path groups; decode once here, then validate the decoded value.
function routeParam(value, name) {
  if (value == null) return value;
  try { return decodeURIComponent(value); } catch (error) { throw new TypeError(`${name} is invalid`, { cause: error }); } // RETHROW: a malformed escape is the caller's 400
}
function parse(url, route = {}) {
  const params = url.searchParams;
  const schema = params.get('schema') || '1';
  if (schema !== '1' && schema !== '2') throw new TypeError('schema is invalid');
  const routeId = routeParam(route.id, 'session_id'); const routePromptId = routeParam(route.promptId, 'prompt_id'); const routeTaskId = routeParam(route.taskId, 'task_id'); const routeTurnId = routeParam(route.turnId, 'turn_id');
  const sessionId = routeId || identifier(params, 'session_id'); const promptId = routePromptId || identifier(params, 'prompt_id');
  if (routeId && (!ID.test(routeId) || (params.get('session_id') && params.get('session_id') !== routeId))) throw new TypeError('session_id is invalid');
  if (routePromptId && !ID.test(routePromptId)) throw new TypeError('prompt_id is invalid');
  if (routeTaskId && !ID.test(routeTaskId)) throw new TypeError('task_id is invalid');
  const taskId = routeTaskId || identifier(params, 'task_id');
  const turnId = routeTurnId || identifier(params, 'turn_id');
  const scope = turnId ? 'turn_tree' : promptId ? 'prompt_tree' : taskId ? 'task_tree' : (params.get('scope') || 'session');
  if (!SCOPES.has(scope)) throw new TypeError('scope is invalid');
  const grouping = params.get('grouping') || 'heuristics';
  if (!GROUPINGS.has(grouping)) throw new TypeError('grouping is invalid');
  const cursor = params.get('cursor');
  if (cursor !== null && (!cursor || cursor.length > 2048)) throw new TypeError('cursor is invalid');
  const priceView = params.get('price_view') || 'latest_recorded';
  if (!['latest_recorded', 'original_estimate', 'explicit_reprice'].includes(priceView)) throw new TypeError('price_view is invalid');
  const filters = { sessionId, promptId, taskId, turnId, grouping, agentRunId: identifier(params, 'agent_run_id'), scope, limit: pageLimit(params), from: timestamp(params, 'from'), to: timestamp(params, 'to'), ctmAfter: identifier(params, 'ctm_after'), memdaAfter: identifier(params, 'memda_after'), after: identifier(params, 'after'), cursor, priceView, alias: null };
  if (filters.from && filters.to && filters.from > filters.to) throw new TypeError('from must precede to');
  if (scope === 'task_tree' && !sessionId) throw new TypeError('task_tree requires session_id');
  if (scope === 'turn_tree' && (!sessionId || !turnId)) throw new TypeError('turn_tree requires session_id and turn_id');
  if (scope === 'turn_tree' && (params.get('owner') || 'ctm') !== 'ctm') throw new TypeError('turn_tree is supported only by CTM');
  if ((scope === 'agent_direct' || scope === 'agent_tree') && !filters.agentRunId) throw new TypeError(`${scope} requires agent_run_id`);
  return filters;
}

// The JS reducer knows no task scope: it reduces the session's rows; the SQL rollup is what scopes a task (sessionSummary trims the attempt sample).
function reducerFilters(filters) { return filters.scope === 'task_tree' ? { ...filters, scope: 'session' } : filters; }

// Prompt/agent filtering must happen only after graph/outcome records have been
// read; owner-side prefiltering loses descendants and settlement evidence.
function sourceFilters(filters, after) { return { sessionId: filters.sessionId, from: filters.from, to: filters.to, after, limit: filters.ownerPageSize || OWNER_PAGE_SIZE }; }
async function readOwnerPage(owner, filters, after) {
  const query = sourceFilters(filters, after);
  if (owner === 'ctm') return dependencies().requestOnActiveReadPool('readUsageObservations', { dbPath: dependencies().getDbPath(), filters: query }, INTERACTIVE_10S);
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries({ session_id: query.sessionId, from: query.from, to: query.to, after: query.after, limit: query.limit, scope: 'session' })) if (value !== undefined && value !== null) params.set(key, String(value));
  const response = await dependencies().requestJson(`/api/models/accounting-observations?${params}`);
  if (response.status !== 200 || !response.json) throw new Error('owner request failed');
  return response.json;
}
async function readOwner(owner, filters, { maxRows = OWNER_MAX_ROWS, initialCursor = null } = {}) {
  let cursor = initialCursor;
  const observations = []; let revision = null; let unavailable = false; let truncated = false; let errorClass = null;
  if (cursor === 'end') return { owner, observations, revision, next_cursor: 'end', unavailable, truncated };
  try {
    while (observations.length < maxRows) {
      const page = await readOwnerPage(owner, filters, cursor);
      if (revision !== null && page.revision !== undefined && page.revision !== revision) truncated = true;
      revision = page.revision ?? revision;
      if (page.available === false) { unavailable = true; break; }
      const rows = Array.isArray(page.observations) ? page.observations : [];
      observations.push(...rows.slice(0, maxRows - observations.length));
      const hasMore = page.has_more === true || page.truncated === true; const next = page.next_cursor || null;
      if (!hasMore) { cursor = 'end'; break; }
      // Continuation without forward progress is a bounded partial result, never a loop.
      if (!next || next === cursor) { truncated = true; break; }
      cursor = next;
      if (observations.length >= maxRows) { truncated = true; break; }
    }
  } catch (error) {
    // REPORT: the owner is surfaced as unavailable with its error class, and the failure reaches the error sink.
    unavailable = true; errorClass = errorClassOf(error); report(`usage-owner-read:${owner}`, error);
  }
  return { owner, observations, revision, next_cursor: cursor || null, unavailable, truncated, ...(errorClass ? { error_class: errorClass } : {}) };
}
// Every catch on the read path reports (silent-catch disposition REPORT); tests may inject the sink.
function report(name, error) { (dependencies().reportError || ((n, e) => errorSink.report(n, e)))(name, error); }
function errorClassOf(error) { return String(error?.name || 'Error').slice(0, 80); }
function publicErrorCode(error) { return typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code) ? error.code : null; }
function publicAttempt(row) {
  const allowed = ['id', 'canonical_call_id', 'source_record_id', 'source', 'scope', 'route', 'owner', 'attempt_id', 'response_id', 'logical_call_id', 'source_stream_id', 'epoch', 'sequence', 'revision', 'session_id', 'origin_prompt_id', 'execution_id', 'agent_run_id', 'parent_agent_run_id', 'requested_model', 'served_model', 'provider', 'occurred_at', 'observed_at', 'status', 'usage_final', 'usage', 'cost_usd', 'legacy_cost_usd', 'price', 'pricing_basis', 'outcome', 'active', 'correction', 'correction_reason', 'retry_of', 'feature', 'accounting_metadata', 'price_estimate'];
  const result = Object.fromEntries(allowed.filter((key) => Object.hasOwn(row, key)).map((key) => [key, row[key]]));
  // Usage is normalized, but retain only its accounting allowlist in case an
  // upstream reducer later carries a provider diagnostic nested under usage.
  if (result.usage && typeof result.usage === 'object') {
    const usage = sumTokenUsage([result.usage]);
    result.usage = Object.fromEntries(Object.entries(usage).filter(([key]) => key !== 'known_subtotals' && key !== 'missing_counts'));
  }
  if (result.accounting_metadata && typeof result.accounting_metadata === 'object') result.accounting_metadata = Object.fromEntries(Object.entries(result.accounting_metadata).filter(([key, value]) => /^[a-z][a-z0-9_]{0,64}$/i.test(key) && (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null)).slice(0, 32));
  if (result.price_estimate && typeof result.price_estimate === 'object') result.price_estimate = Object.fromEntries(Object.entries(result.price_estimate).filter(([key, value]) => ['currency', 'view', 'cost_basis', 'known_estimate_decimal', 'complete', 'billing_evidence'].includes(key) && (typeof value === 'string' || typeof value === 'boolean')).slice(0, 8));
  return result;
}
// Count the stored unpriced_reason of each unpriced row; the rollup path does the same in SQL.
function unpricedReasonsOf(population) {
  const reasons = {};
  for (const row of population) {
    if (row.cost_usd !== null) continue;
    const reason = String(row.accounting_metadata?.unpriced_reason ?? 'unknown').slice(0, 80);
    reasons[reason] = (reasons[reason] || 0) + 1;
  }
  return reasons;
}
function grouped(rows, groupBy) {
  const field = { model: 'served_model', agent: 'agent_run_id', prompt: 'origin_prompt_id', feature: 'feature' }[groupBy];
  const populations = new Map();
  for (const row of rows) {
    const key = String(row[field] ?? 'unknown');
    if (!populations.has(key)) populations.set(key, []);
    populations.get(key).push(row);
  }
  return Object.fromEntries([...populations].map(([key, population]) => [key, {
    attempts: population.length,
    ...sumTokenUsage(population.map((row) => row.usage)),
    known_estimate_usd: population.reduce((total, row) => total + (row.cost_usd ?? 0), 0),
    unpriced_attempts: population.filter((row) => row.cost_usd === null).length,
    unpriced_reasons: unpricedReasonsOf(population),
  }]));
}
async function federated(filters) {
  // The reducer itself accepts at most 10k records. Cap the combined union,
  // rather than independently accepting 10k from each owner.
  const [ctm, memda] = await Promise.all([readOwner('ctm', filters, { maxRows: OWNER_MAX_ROWS / 2 }), readOwner('memda', filters, { maxRows: OWNER_MAX_ROWS / 2 })]);
  const observations = [...ctm.observations.map((row) => ({ ...row, owner: row.owner || 'ctm' })), ...memda.observations.map((row) => ({ ...row, owner: row.owner || 'memda' }))];
  const reduced = reduceUsageObservations(observations, reducerFilters(filters)); const unavailable = [ctm, memda].filter((page) => page.unavailable).map((page) => page.owner); const truncated = [ctm, memda].filter((page) => page.truncated).map((page) => page.owner);
  const reconciliation = reconcileUsageEvidence({ attempts: observations.filter((row) => row.observation_type === 'attempt'), aggregates: observations.filter((row) => row.observation_type === 'counter' && row.accounting_metadata?.aggregate === true) });
  return { pages: { ctm, memda }, reduced, reconciliation, observed_sdk_models: reconciliation.comparisons || [], known_residuals: reconciliation.residuals || [], unknown_overlap: reconciliation.coverage?.aggregate_only_unknown_overlap || 0, metrics: computeUsageMetrics(reduced.attempts, { cacheObservations: reduced.cache_observations, agentRuns: reduced.agent_runs, outcomes: reduced.outcome_observations }), coverage: { complete: unavailable.length === 0 && truncated.length === 0, unavailable_owners: unavailable, truncated_owners: truncated, known_observations: observations.length } };
}
async function federatedAttempts(filters) {
  // Attempts are a source-cursor page, unlike summaries. `after` is retained
  // as the legacy CTM cursor only; Memda requires its explicit cursor.
  const pageFilters = { ...filters, ownerPageSize: filters.limit };
  const [ctm, memda] = await Promise.all([
    readOwner('ctm', pageFilters, { maxRows: filters.limit, initialCursor: filters.ctmAfter || filters.after || null }),
    readOwner('memda', pageFilters, { maxRows: filters.limit, initialCursor: filters.memdaAfter || null }),
  ]);
  const observations = [...ctm.observations.map((row) => ({ ...row, owner: row.owner || 'ctm' })), ...memda.observations.map((row) => ({ ...row, owner: row.owner || 'memda' }))];
  const reduced = reduceUsageObservations(observations, reducerFilters(filters));
  const unavailable = [ctm, memda].filter((page) => page.unavailable).map((page) => page.owner);
  const truncated = [ctm, memda].filter((page) => page.truncated).map((page) => page.owner);
  return { pages: { ctm, memda }, reduced, coverage: { complete: unavailable.length === 0 && truncated.length === 0, unavailable_owners: unavailable, truncated_owners: truncated, known_observations: observations.length } };
}
// The summarised attempt read runs on the interactive lane, capped by the reducer.
const INTERACTIVE_10S = { timeoutMs: 10_000, requestClass: 'interactive' };

// What OTLP actually delivered (in memory since process start): per-service last record + counters written.
function otlpHealth() {
  const stats = require('../telemetry-receiver').getReceiptStats();
  const last = {};
  for (const [service, r] of Object.entries(stats.services)) last[service] = r.last_record_at;
  return { last_record_at_by_service: last, usage_counters_written: stats.usage_counters_written };
}
// --- usage-ledger read model ----------------
// GET /api/sessions/:id/usage now reads <dataDir>/usage.db through the read pool
// (schema_version 3) instead of walking the legacy telemetry/canonical pipeline. The
// scoped prompts/turns/tasks summary, the task-grouping analytics and the ingest/reprice
// pipeline were retired; the observation/attempt/reporting surface stays.
//
// The page read is user-visible, so it stays on the interactive lane; the timeout is
// explicit because read-pool-caller-lint (lint/read-pool-caller-lint.config.json)
// fails any lib/api caller that inherits the 30 s default.
const LEDGER_READ = { timeoutMs: 5_000, requestClass: 'interactive' };

// The worker's last status frame, or null when no ledger runs. Never throws: a probe
// failure is reported and the page shows an absent ledger rather than a 500.
function ledgerStatus() {
  try {
    const ledger = dependencies().usageLedger?.();
    return (ledger && typeof ledger.status === 'function' ? ledger.status() : null) ?? null;
  } catch (error) {
    report('usage-ledger-status', error); // REPORT: a throwing status probe must not fail the page
    return null;
  }
}

// coverage.backfill = the client's backfill snapshot or null.
function ledgerBackfillStatus(status = ledgerStatus()) {
  return status?.lastStatus?.backfill ?? null;
}

// The runtime PRICING frame, sanitized for the public response. The frame is the running
// worker's last observation, so a stopped worker's copy is stale evidence and may not be presented
// as live state: version and repricing are reported only while the worker is running, and
// `available` means exactly "a running worker reported a pricer version" -- never a promise that
// every model in the session has a rate.
const PRICING_VERSION_RE = /^[A-Za-z0-9:._-]{1,80}$/;
// A count is evidence only when the frame actually carried a non-negative safe INTEGER: `'0'`,
// `false`, `''`, `[]` and `null` are all unavailable, never a coerced measured zero.
function nonNegativeCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function pricingStatusOf(status) {
  const running = status?.running === true;
  const frame = status?.lastStatus?.pricing;
  const raw = frame?.version;
  const version = running && typeof raw === 'string' && PRICING_VERSION_RE.test(raw) ? raw : null;
  return {
    version,
    repricing: running && frame?.repricing === true,
    repriced_total: running ? nonNegativeCount(frame?.repricedTotal) : null,
    available: running && version !== null,
  };
}

// The route-param id, decoded once and checked against the shared ID shape. A malformed
// escape or an out-of-shape id is the caller's 400 (TypeError).
function ledgerSessionId(route) {
  const decoded = routeParam(route?.id, 'session_id');
  if (!decoded || !ID.test(decoded)) throw new TypeError('session_id is invalid');
  return decoded;
}

// A keyset cursor half: absent/empty means "no bound", anything else must be a decimal
// non-negative integer (before_ts) / the id shape (before_key). No leading '+', no
// exponent form, no whitespace.
function ledgerCursorTs(params) {
  const raw = params.get('before_ts');
  if (raw == null || raw === '') return null;
  if (!/^\d{1,15}$/.test(raw)) throw new TypeError('before_ts must be a non-negative integer');
  return Number(raw);
}
function ledgerCursorKey(params) {
  const raw = params.get('before_key');
  if (raw == null || raw === '') return null;
  if (!ID.test(raw)) throw new TypeError('before_key is invalid');
  return raw;
}

// The task-grouping mode is validated the moment it is accepted: the projection itself
// lands later, but an unsupported mode must never be a silently ignored query parameter.
function ledgerGrouping(params) {
  const raw = params?.get('grouping');
  if (raw == null || raw === '') return 'heuristics';
  if (!GROUPINGS.has(raw)) throw new TypeError('grouping is invalid');
  return raw;
}

// Source paths are INTERNAL IPC: they name the user's home directory and are only ever needed by
// the runtime worker that hands them to the writer. A public projection keeps the FACT that a path is
// known and the file's basename (what a human actually reads in a report), and never the
// absolute path itself.
function pathName(value) {
  const raw = typeof value === 'string' ? value : '';
  if (!raw) return null;
  const index = Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\'));
  return index >= 0 ? raw.slice(index + 1) : raw;
}
function knownPath(value) {
  return typeof value === 'string' && value !== '';
}
// The PUBLIC field allowlists. Deliberately explicit rather than a spread: an internal row can
// carry a raw failure string ("EACCES: permission denied, open '/Users/...'"), and spreading it
// would republish a filesystem path. Only these fields -- plus a derived, stable error CODE -- ever
// leave the process.
const PUBLIC_COVERAGE_SOURCE_FIELDS = [
  'session_id', 'agent_id', 'provider', 'role', 'expected', 'observed', 'status', 'reason',
  'expected_size', 'observed_size', 'expected_modified_at', 'expected_modified_ms',
  'observed_modified_ms', 'read_offset', 'parser_version', 'source_status', 'observed_at',
];
const PUBLIC_SCOPE_SOURCE_FIELDS = [
  'session_id', 'provider', 'ctm_session_id', 'role',
  'expected_size', 'expected_modified_at', 'expected_compact_bak_size',
];
// A stored failure is published as its CLASS only. The message itself is never published (it holds
// the absolute path the writer was reading); an unrecognizable message still reports SOURCE_ERROR.
const SOURCE_ERROR_CODE_RE = /^\s*(?:Error:\s*)?([A-Z][A-Z0-9_]{1,31})\b/;
function sourceErrorCode(row) {
  const explicit = row.error_code;
  if (typeof explicit === 'string' && /^[A-Z][A-Z0-9_]{0,31}$/.test(explicit)) return explicit;
  for (const value of [row.error, row.error_message]) {
    if (typeof value !== 'string') continue;
    const match = SOURCE_ERROR_CODE_RE.exec(value);
    if (match) return match[1];
    if (value.trim() !== '') return 'SOURCE_ERROR';
  }
  return null;
}
// A coverage source row carries `path`; a scope row carries `source_path`. Both are stripped.
function publicSourceRow(row, pathKey, fields) {
  if (!row || typeof row !== 'object') return null;
  const raw = pathKey === 'source_path' ? row.source_path : row.path;
  const projected = { path_name: pathName(raw), path_known: knownPath(raw) };
  for (const field of fields) if (row[field] !== undefined) projected[field] = row[field];
  const errorCode = sourceErrorCode(row);
  if (errorCode !== null) projected.error_code = errorCode;
  return projected;
}
function publicSourceList(rows, pathKey = 'path', fields = PUBLIC_COVERAGE_SOURCE_FIELDS) {
  return (Array.isArray(rows) ? rows : []).map((row) => publicSourceRow(row, pathKey, fields)).filter(Boolean);
}
function publicScope(scope) {
  const source = scope && typeof scope === 'object' ? scope : {};
  return {
    provider_sessions: publicSourceList(source.provider_sessions, 'source_path', PUBLIC_SCOPE_SOURCE_FIELDS),
    native_sources: publicSourceList(source.native_sources, 'source_path', PUBLIC_SCOPE_SOURCE_FIELDS),
    delegated_ctm_sessions: (Array.isArray(source.delegated_ctm_sessions) ? source.delegated_ctm_sessions : []).map(String),
    missing_mappings: (Array.isArray(source.missing_mappings) ? source.missing_mappings : [])
      .filter((row) => row && typeof row === 'object')
      .map((row) => ({
        ctm_session_id: row.ctm_session_id ?? null,
        role: row.role ?? null,
        provider_session_id: row.provider_session_id ?? null,
        reason: row.reason ?? null,
      })),
    scope_truncated: source.scope_truncated === true,
    truncation_reasons: (Array.isArray(source.truncation_reasons) ? source.truncation_reasons : []).map(String),
  };
}
// The coverage counters are copied by ALLOWLIST too (never spread), so a future internal field
// cannot leak through this projection by accident; every path-bearing list is re-mapped through the
// same sanitizer, so no absolute source path or raw failure message can reach a response body.
const PUBLIC_COVERAGE_FIELDS = [
  'files_total', 'files_current', 'files_error', 'bytes_total', 'bytes_read', 'skipped_lines',
  'files_shown', 'sources_truncated', 'missing_source_count', 'stale_source_count', 'unknown_source_count',
  'expected_sources_shown', 'discovered_sources_shown', 'missing_sources_shown', 'stale_sources_shown', 'unknown_sources_shown',
  'expected_source_count', 'discovered_source_count',
  'last_observed_at', 'complete', 'scope_truncated', 'truncation_reasons', 'unverified',
];
function publicCoverage(coverage) {
  const cov = coverage && typeof coverage === 'object' ? coverage : {};
  const projected = {};
  for (const field of PUBLIC_COVERAGE_FIELDS) if (cov[field] !== undefined) projected[field] = cov[field];
  projected.expected_sources = publicSourceList(cov.expected_sources);
  projected.discovered_sources = publicSourceList(cov.discovered_sources);
  projected.missing_sources = publicSourceList(cov.missing_sources);
  projected.stale_sources = publicSourceList(cov.stale_sources);
  projected.unknown_sources = publicSourceList(cov.unknown_sources);
  return projected;
}

function publicDiscovery(status = ledgerStatus()) {
  if (!status) return null;
  const catalog = status.catalog || {};
  const live = status.lastStatus?.live || {};
  const errors = Array.isArray(status.lastStatus?.errors) ? status.lastStatus.errors : Array.isArray(live.errors) ? live.errors : [];
  const codes = new Set(errors.map((error) => sourceErrorCode({ error_code: error?.code, error: error?.message })).filter(Boolean));
  if (catalog.failure) codes.add(sourceErrorCode({ error: catalog.failure }) || 'SOURCE_ERROR');
  const queued = Math.max(0, Number(catalog.backlog) || 0);
  const admitted = Math.max(0, Number(live.backlog) || 0);
  // The client handoff and latest worker frame can overlap. Without source identities here,
  // summing the queues would double-count; max is the honest lower bound.
  const result = { running: status.running === true, paused: status.lastStatus?.paused === true,
    backlog: Math.max(queued, admitted), backlog_is_lower_bound: queued > 0 && admitted > 0,
    catalog_pending: catalog.pending === true || catalog.lookup === true,
    source_errors_count: errors.length + (catalog.failure ? 1 : 0), error_codes: [...codes].slice(0, 32),
    last_catalog_sweep_at: null, last_page_at: null };
  for (const [source, target] of [['lastSweep', 'last_catalog_sweep_at'], ['lastPageAt', 'last_page_at']]) {
    const value = catalog[source];
    if (Number.isFinite(value) || (typeof value === 'string' && /^\d{4}-\d\d-\d\d[ T]/.test(value) && Number.isFinite(Date.parse(value)))) result[target] = value;
  }
  return result;
}
async function groupingAvailability(ledger, refresh = false) {
  if (typeof ledger?.taskGroupingStatus !== 'function') return { status: 'unavailable', configured: null, route: null, ...routeDetail(null), error_code: 'OWNER_UNAVAILABLE' };
  let timer;
  try {
    const unavailable = new Promise((resolve) => { timer = setTimeout(() => resolve({ status: 'upstream-error', configured: null, route: null, ...routeDetail(null), error_code: 'STATUS_TIMEOUT' }), 2000); });
    const raw = await Promise.race([Promise.resolve().then(() => ledger.taskGroupingStatus({ refresh })), unavailable]);
    return { status: ['checking', 'unconfigured', 'pending', 'ready', 'upstream-error'].includes(raw?.status) ? raw.status : 'upstream-error',
      configured: typeof raw?.configured === 'boolean' ? raw.configured : null,
      route: ['direct', 'portkey'].includes(raw?.route) ? raw.route : null,
      // The chosen route: same validation as the coordinator snapshot, one implementation.
      ...routeDetail(raw),
      error_code: publicErrorCode({ code: raw?.error_code }), pending: Math.max(0, Number(raw?.pending) || 0), ready: Math.max(0, Number(raw?.ready) || 0) };
  } catch (error) {
    report('usage-grouping-status', error); // REPORT: a failed probe is distinct from an unconfigured route.
    return { status: 'upstream-error', configured: null, route: null, ...routeDetail(null), error_code: publicErrorCode(error) || 'STATUS_UNAVAILABLE' };
  } finally { clearTimeout(timer); }
}
function enqueueLedgerWork(ledger, method, value) {
  if (value == null) return true;
  if (typeof ledger?.[method] !== 'function') return false;
  try {
    const result = ledger[method](value);
    if (result && typeof result.then === 'function') result.catch((error) => report(`usage-${method}`, error));
    return result?.accepted !== false;
  } catch (error) {
    report(`usage-${method}`, error); // REPORT: queue failure leaves projection pending, never fails the overview.
    return false;
  }
}

async function handleLedgerSessionUsage(_req, res, url, route = {}) {
  try {
    const sessionId = ledgerSessionId(route);
    const grouping = ledgerGrouping(url?.searchParams);
    const result = await dependencies().requestOnActiveReadPool('readUsageLedgerSession',
      { dbPath: dependencies().getDbPath(), ctmSessionId: sessionId, grouping }, LEDGER_READ);
    if (!result || result.available !== true) {
      // A missing ledger is a normal cold state, not a failure: the page shows the
      // ledger as unavailable and says why.
      return send(res, 503, { code: 'usage_ledger_unavailable', reason: (result && result.reason) || 'unavailable' });
    }
    const ledger = dependencies().usageLedger?.();
    const sourcesQueued = enqueueLedgerWork(ledger, 'requestSources', result.source_hints);
    const snapshotQueued = enqueueLedgerWork(ledger, 'requestTaskSnapshot', result.task_snapshot);
    // ONE status probe per page read: the discovery snapshot, the backfill snapshot and the pricing
    // frame all come from the same runtime observation.
    const runtimeStatus = ledgerStatus();
    const availability = await groupingAvailability(ledger);
    const eligible = (result.task_projection?.turns || []).filter((turn) => turn.rule_source === 'own' && !turn.user_relation && turn.judge_context_fingerprint);
    const ready = eligible.filter((turn) => turn.judge_fingerprint === turn.judge_context_fingerprint && ['starts_new_task','continues_current_task'].includes(turn.judge_relation) && Number.isFinite(turn.judge_probability)).length;
    const pending = eligible.length - ready;
    const groupingStatus = { ...availability, mode: grouping, pending, ready,
      status: availability.configured === true && !availability.error_code ? (pending ? 'pending' : 'ready') : availability.status,
      projection_status: result.task_projection ? 'ready' : 'pending',
      persistence_pending: !snapshotQueued || result.task_projection?.persistence_pending === true };
    return send(res, 200, {
      schema_version: 3,
      session_id: sessionId,
      scope: publicScope(result.scope),
      scope_fingerprint: result.scope_fingerprint ?? null,
      coverage: { ...publicCoverage(result.coverage), backfill: ledgerBackfillStatus(runtimeStatus), discovery: publicDiscovery(runtimeStatus), source_hints_pending: !sourcesQueued },
      // Additive fields: session totals are aggregated over EVERY scoped call (never the
      // 5,000-row display rollup), `revision` is the ledger's changed-fact counter for the same
      // read transaction, and every truncation is explicit.
      totals: result.totals ?? null,
      payload_omitted: result.payload_omitted || [],
      revision: result.revision ?? null,
      availability: result.availability ?? null,
      rollup: result.rollup || [],
      rollup_truncated: result.rollup_truncated === true,
      prompts: result.prompts || [],
      prompts_truncated: result.prompts_truncated === true,
      // The prompt TEXT this page carries is a bounded OVERVIEW (a short prefix per prompt, charged
      // against one page budget). The full stored text is a detail read; these say which prompts
      // were cut or omitted so no consumer can read the overview as the whole prompt.
      overview_text_truncated: result.overview_text_truncated === true,
      overview_text_omitted: Number(result.overview_text_omitted) || 0,
      overview_text_bytes: Number(result.overview_text_bytes) || 0,
      aliases_truncated: result.aliases_truncated === true,
      alias_rows: Number(result.alias_rows) || 0,
      agents: result.agents || [],
      agents_total: Number(result.agents_total) || 0,
      agents_truncated: result.agents_truncated === true,
      reported: result.reported || [],
      price_version: result.price_version ?? null,
      // Whether the running pricer can price calls at all, separate from source discovery and
      // from attribution. Sanitized runtime frame only -- no SQL, no provider fetch, no new route.
      pricing_status: pricingStatusOf(runtimeStatus),
      // An OBSERVED context snapshot (its own provider-session identity + observation time), never
      // a sum with processed usage, and null when no self-provider root ever reported one.
      last_context: result.last_context ?? null,
      // The validated mode is echoed with its status: nothing is grouped yet, and a client must be
      // able to tell the requested rules from an applied projection.
      task_projection: result.task_projection ?? null,
      task_grouping: groupingStatus,
    });
  } catch (error) {
    const invalid = error instanceof TypeError || error instanceof RangeError;
    if (!invalid) report('usage-ledger-session', error); // REPORT: a pool failure must reach the error sink, not only the 503 body
    return send(res, invalid ? 400 : 503, invalid
      ? { code: 'invalid_usage_query', error: error.message }
      : { code: 'usage_owner_unavailable', error: 'usage owner unavailable', error_code: publicErrorCode(error) });
  }
}

// GET /api/sessions/:id/usage/calls — the raw keyset page. The op resolves the scope itself
// (one pool round-trip), then pages newest-first with (ts, call_key) < cursor.
async function handleLedgerSessionCalls(_req, res, url, route = {}) {
  try {
    const sessionId = ledgerSessionId(route);
    const beforeTs = ledgerCursorTs(url.searchParams);
    const beforeKey = ledgerCursorKey(url.searchParams);
    const limit = pageLimit(url.searchParams);
    const revisionRaw = url.searchParams.get('expected_revision');
    if (revisionRaw != null && (!/^\d{1,15}$/.test(revisionRaw) || !Number.isSafeInteger(Number(revisionRaw)))) throw new TypeError('expected_revision is invalid');
    const expectedRevision = revisionRaw == null ? undefined : Number(revisionRaw);
    const expectedScopeFingerprint = url.searchParams.get('expected_scope');
    if (expectedScopeFingerprint != null && !/^[a-f0-9]{64}$/.test(expectedScopeFingerprint)) throw new TypeError('expected_scope is invalid');
    const page = await dependencies().requestOnActiveReadPool('readUsageLedgerCalls',
      { dbPath: dependencies().getDbPath(), ctmSessionId: sessionId, beforeTs, beforeKey, limit, ...(expectedRevision == null ? {} : { expectedRevision }), ...(expectedScopeFingerprint == null ? {} : { expectedScopeFingerprint }) }, LEDGER_READ);
    if (!page || page.available !== true) {
      return send(res, 503, { code: 'usage_ledger_unavailable', reason: (page && page.reason) || 'unavailable' });
    }
    return send(res, 200, { calls: page.calls || [], next: page.next ?? null, revision: page.revision ?? null, scope_fingerprint: page.scope_fingerprint ?? null });
  } catch (error) {
    const invalid = error instanceof TypeError || error instanceof RangeError;
    if (['USAGE_REVISION_CHANGED', 'USAGE_REPORT_CONFLICT'].includes(error.code)) return send(res, 409, { code: 'usage_revision_changed' });
    if (!invalid) report('usage-ledger-calls', error); // REPORT: a pool failure must reach the error sink
    return send(res, invalid ? 400 : 503, invalid
      ? { code: 'invalid_usage_query', error: error.message }
      : { code: 'usage_owner_unavailable', error: 'usage owner unavailable', error_code: publicErrorCode(error) });
  }
}

function taskApiFailure(res, error, name) {
  const status = error instanceof TypeError || error instanceof RangeError ? 400
    : ['PROMPT_NOT_FOUND'].includes(error.code) ? 404
      : error.code === 'INVALID_PROMPT_QUERY' ? 400
        : [400,404,409].includes(error.status) ? error.status : 503;
  if (status === 503) report(name, error);
  const code = typeof error.code === 'string' && /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(error.code) ? error.code : status === 400 ? 'invalid_usage_query' : 'usage_owner_unavailable';
  return send(res, status, { code });
}
async function handleTaskGroupingStatus(_req, res) {
  try {
    const ledger = dependencies().usageLedger?.();
    if (typeof ledger?.taskGroupingStatus !== 'function') return send(res, 503, { code: 'usage_ledger_unavailable' });
    return send(res, 200, await groupingAvailability(ledger, true));
  } catch (error) { return taskApiFailure(res, error, 'usage-grouping-status'); }
}
async function handleTaskMutation(req, res, _url, route = {}) {
  try {
    const sessionId = ledgerSessionId(route);
    const body = await dependencies().readJsonBody(req, 4096);
    if (!body || Array.isArray(body) || typeof body !== 'object' || Buffer.byteLength(JSON.stringify(body)) > 4096
      || Object.keys(body).some((key) => !['turn_key','action','grouping','expected_revision'].includes(key))
      || typeof body.turn_key !== 'string' || !ID.test(body.turn_key)
      || !['split','merge_prev'].includes(body.action) || !GROUPINGS.has(body.grouping)
      || !Number.isSafeInteger(body.expected_revision) || body.expected_revision < 0) throw new TypeError('invalid task mutation');
    const ledger = dependencies().usageLedger?.();
    if (typeof ledger?.taskOperation !== 'function') return send(res, 503, { code: 'usage_ledger_unavailable' });
    const result = await ledger.taskOperation('mutate', { ctm_session_id: sessionId, ...body });
    return send(res, 200, { accepted: result?.accepted === true, changed: result?.changed === true, projection_revision: result?.projection_revision ?? null });
  } catch (error) { return taskApiFailure(res, error, 'usage-task-mutation'); }
}
async function handlePromptDetail(_req, res, url, route = {}) {
  try {
    const sessionId = ledgerSessionId(route);
    const providerSessionId = identifier(url.searchParams, 'provider_session_id');
    const promptId = identifier(url.searchParams, 'prompt_id');
    const turnKey = identifier(url.searchParams, 'turn_key');
    if (Boolean(providerSessionId) !== Boolean(promptId) || (turnKey && providerSessionId) || (!turnKey && !providerSessionId)) throw new TypeError('invalid prompt identity');
    const result = await dependencies().requestOnActiveReadPool('readUsageLedgerPrompt',
      { dbPath: dependencies().getDbPath(), ctmSessionId: sessionId, providerSessionId, promptId, turnKey }, LEDGER_READ);
    if (result?.available !== true) return send(res, 503, { code: 'usage_ledger_unavailable' });
    return send(res, 200, { text: result.text ?? null, text_truncated: result.text_truncated === true,
      kind: result.kind ?? null, identity_basis: result.identity_basis ?? null, purged: result.purged === true, text_available: result.text_available === true, redaction_unresolved: result.redaction_unresolved === true });
  } catch (error) { return taskApiFailure(res, error, 'usage-prompt-detail'); }
}

// POST /api/usage/backfill — ask the ONE ledger client for a run. Idempotent: the writer
// forces a run and coalesces it with any queued/running one.
async function handleUsageBackfill(req, res) {
  try {
    const ledger = dependencies().usageLedger?.();
    if (!ledger || typeof ledger.requestBackfill !== 'function') {
      return send(res, 503, { code: 'usage_ledger_unavailable', error: 'usage ledger is not running' });
    }
    let reason = 'manual';
    try {
      const body = await dependencies().readJsonBody(req, 4096);
      if (body && typeof body === 'object' && !Array.isArray(body) && typeof body.reason === 'string' && body.reason.trim()) {
        reason = body.reason.trim().slice(0, 100);
      }
    } catch (error) {
      // A malformed/oversized body is the caller's 400; it must never be silently defaulted.
      return send(res, 400, { code: 'invalid_usage_query', error: error.message });
    }
    ledger.requestBackfill(reason);
    return send(res, 202, { requested: true });
  } catch (error) {
    report('usage-ledger-backfill', error); // REPORT: an unexpected failure must reach the error sink
    return send(res, 503, { code: 'usage_owner_unavailable', error: 'usage owner unavailable', error_code: publicErrorCode(error) });
  }
}

// GET /api/usage/analytics (model/agent/prompt/feature), /api/usage/attempts and
// /api/usage/health read the KEEP observation/attempt/reporting surface. The per-prompt,
// per-turn and per-task scoped reads and the task-grouping analytics were retired;
// scoped session reads now live on /api/sessions/:id/usage (the ledger read model).
async function handle(req, res, url, route = {}) {
  if (req.method !== 'GET') return false;
  try {
    const filters = parse(url, route); const analytics = url.pathname === '/api/usage/analytics';
    if (analytics) {
      const groupBy = url.searchParams.get('group_by') || 'model'; if (!['model', 'agent', 'prompt', 'feature'].includes(groupBy)) throw new TypeError('group_by is invalid');
      if (!filters.from && !filters.to) { filters.to = new Date(dependencies().now()).toISOString(); filters.from = new Date(Date.parse(filters.to) - 30 * DAY_MS).toISOString(); }
      if (!filters.from || !filters.to || Date.parse(filters.to) - Date.parse(filters.from) > 366 * DAY_MS) throw new TypeError('analytics window must be 1 to 366 days');
      const result = await federated(filters); return send(res, 200, { schema_version: 1, window: { from: filters.from, to: filters.to }, group_by: groupBy, groups: grouped(result.reduced.attempts, groupBy), coverage: result.coverage });
    }
    if (!filters.sessionId && !(filters.from && filters.to)) throw new TypeError('session_id or from/to window is required');
    if (url.pathname === '/api/usage/attempts') {
      const attemptResult = await federatedAttempts(filters);
      return send(res, 200, { schema_version: 1, attempts: attemptResult.reduced.attempts.map(publicAttempt), has_more: attemptResult.pages.ctm.truncated || attemptResult.pages.memda.truncated, cursors: { ctm: attemptResult.pages.ctm.next_cursor, memda: attemptResult.pages.memda.next_cursor }, coverage: attemptResult.coverage });
    }
    if (url.pathname === '/api/usage/health') {
      const result = await federated(filters);
      // Only the KEEP observation/reporting surfaces remain; the retired ingest/reprice/
      // turn-attribution/task-grouping health blocks are gone. The ledger block is the new status.
      return send(res, 200, { schema_version: 1, otlp: otlpHealth(), coverage: result.coverage, settlement: result.reduced.settlement, diagnostics: result.reduced.diagnostics, pricing: result.reduced.pricing, ledger: ledgerStatus() });
    }
    return false;
  } catch (error) {
    const invalid = error instanceof TypeError || error instanceof RangeError;
    // REPORT: an owner failure (read-pool timeout, refused Memda read) must reach the error sink, not only the 503 body.
    if (!invalid) report('usage-api-request', error);
    return send(res, invalid ? 400 : 503, { code: invalid ? 'invalid_usage_query' : 'usage_owner_unavailable', error: invalid ? error.message : 'usage owner unavailable', ...(invalid ? {} : { error_code: publicErrorCode(error) }), coverage: { complete: false } });
  }
}

function register() {
  // The route scanner imports this module and models.register() composes it as
  // well.  Consult the resettable router rather than a module-global latch so
  // isolated router tests can register a fresh table.
  if (listRegisteredRoutes().some((route) => route.group === 'usage')) return;
  // GET /api/sessions/:id/usage is replaced IN PLACE by the usage-ledger read model.
  // The calls route is registered BEFORE the bare usage regex so insertion-order scanning
  // finds the longer path first (the bare regex is anchored with `$`, so the order only
  // matters for clarity — it is not a shadowing dependency).
  registerApiRoutes('usage', [{ method: 'GET', path: '/api/usage/task-grouping/status', handler: handleTaskGroupingStatus },
    { method: 'POST', regex: /^\/api\/sessions\/(?<id>[^/]+)\/usage\/tasks$/, handler: handleTaskMutation },
    { method: 'GET', regex: /^\/api\/sessions\/(?<id>[^/]+)\/usage\/prompt$/, handler: handlePromptDetail },
    { method: 'GET', regex: /^\/api\/sessions\/(?<id>[^/]+)\/usage\/calls$/, handler: handleLedgerSessionCalls }, { method: 'GET', regex: /^\/api\/sessions\/(?<id>[^/]+)\/usage$/, handler: handleLedgerSessionUsage }, { method: 'GET', path: '/api/usage/attempts', handler: handle }, { method: 'GET', path: '/api/usage/health', handler: handle }, { method: 'GET', path: '/api/usage/analytics', handler: handle }, { method: 'POST', path: '/api/usage/backfill', handler: handleUsageBackfill }]);
  require('./usage-reporting').register();
}

module.exports = { configure, register, handle, handleLedgerSessionUsage, handleLedgerSessionCalls, handleUsageBackfill, handleTaskGroupingStatus, handleTaskMutation, handlePromptDetail, parse, federated, federatedAttempts, publicAttempt };
