'use strict';

// Reporting is deliberately a narrow adapter over the owner/read-pool APIs.
// It must not grow a second SQLite access path in the HTTP process.
const { registerApiRoutes, listRegisteredRoutes } = require('../api-router');
const { USAGE_REPORTING_READS } = require('@memda/shared/usage-owner-reporting');
const { computeBudgetReport, resolveBudgetPeriod, normalizeBudgetTarget } = require('@memda/shared/usage-budget');
const { readSessionEvidence, ledgerBudgetReport, renderLedgerCsv, EXPORT_BYTES } = require('../usage-ledger/reporting');
const { compareBillingReport, decimalAdd } = require('@memda/shared/usage-pricing');

const READS = new Set([...USAGE_REPORTING_READS, 'getUsageAccountingCapabilities']);
const WRITES = new Set(['saveUsageTariffSnapshot', 'saveUsageBudgetTarget', 'saveUsageBillingReport', 'createUsageExportSnapshot', 'beginUsageBackfill', 'appendUsageBackfill', 'setUsageBackfillState']);
const ID = /^[A-Za-z0-9._:@/+\-]{1,160}$/;
let configured;
let lastInternalError = null;

function defaults() {
  const db = require('../../db-owner-client');
  return { getDbPath: () => db.getDbPath(), requestOnActiveReadPool: require('../read-pool-client').requestOnActiveReadPool, requestJson: require('../memda-client').requestJson, ctmOwner: db, now: Date.now };
}
function configure(overrides = {}) { configured = { ...defaults(), ...overrides }; }
function deps() { return configured || (configured = defaults()); }
function send(res, status, payload, headers = {}) { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers }); res.end(JSON.stringify(payload)); }
function errorCode(error) { return error?.code === 'USAGE_REPORT_CONFLICT' ? 409 : error instanceof TypeError || error instanceof RangeError ? 400 : 503; }
function safeError(res, error) { lastInternalError = error; const status = errorCode(error); return send(res, status, { code: status === 409 ? 'usage_reporting_conflict' : status === 400 ? 'invalid_usage_reporting_request' : 'usage_owner_unavailable', error: status === 503 ? 'usage owner unavailable' : status === 409 ? 'usage reporting conflict' : 'invalid usage reporting request' }); }
function ownerName(value) { const owner = value || 'ctm'; if (owner !== 'ctm' && owner !== 'memda') throw new TypeError('invalid owner'); return owner; }
function method(value, allowed) { if (!allowed.has(value)) throw new TypeError('unsupported usage reporting operation'); return value; }
function args(value) { if (value == null) return []; if (!Array.isArray(value) || value.length > 2) throw new TypeError('invalid usage reporting arguments'); return value; }
function boundedJson(raw, max) { if (raw == null || raw === '') return []; if (Buffer.byteLength(raw, 'utf8') > max) throw Object.assign(new RangeError('request too large'), { httpStatus: 413 }); const result = JSON.parse(raw); return args(result); }
async function ownerRead(owner, name, values) {
  owner = ownerName(owner); name = method(name, READS); values = args(values);
  if (owner === 'ctm') return deps().requestOnActiveReadPool('readUsageReporting', { dbPath: deps().getDbPath(), method: name, args: values }, { timeoutMs: 10000, requestClass: 'service' });
  const response = await deps().requestJson('/api/models/accounting-reporting', { method: 'POST', body: { owner, op: name, args: values } });
  if (response.status !== 200 || !response.json) throw new Error('owner unavailable');
  return response.json.result;
}
async function ownerWrite(owner, name, values) {
  owner = ownerName(owner); name = method(name, WRITES); values = args(values);
  if (owner === 'ctm') return await deps().ctmOwner[name](...values);
  const response = await deps().requestJson('/api/models/accounting-reporting', { method: 'POST', body: { owner, op: name, args: values } });
  if (response.status === 409) throw Object.assign(new Error('conflict'), { code: 'USAGE_REPORT_CONFLICT' });
  if (response.status !== 200 || !response.json) throw new Error('owner unavailable');
  return response.json.result;
}
function readBody(req, max = 2 * 1024 * 1024) {
  if (req.body !== undefined) { const text = JSON.stringify(req.body); if (Buffer.byteLength(text) > max) return Promise.reject(Object.assign(new RangeError('body too large'), { httpStatus: 413 })); return Promise.resolve(req.body); }
  return new Promise((resolve, reject) => { const chunks = []; let size = 0; req.on('data', (chunk) => { size += chunk.length; if (size > max) { reject(Object.assign(new RangeError('body too large'), { httpStatus: 413 })); req.destroy?.(); } else chunks.push(chunk); }); req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')); } catch (e) { reject(new TypeError('invalid JSON body')); } }); req.on('error', reject); });
}
function csvCell(value, label = true) { let text = value == null ? '' : String(value); if (label && /^(?:[ \t\r\n]*[=+@-]|[\t\r\n])/.test(text)) text = `'${text}`; return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text; }
function canonicalAttempt(call, owner, target) {
  const price = call?.price;
  return { owner, id: call.observation_id, source_record_id: call.source_record_id, revision: call.source_revision || 0,
    observation_type: 'attempt', attempt_id: call.attempt_id, session_id: call.session_id, origin_prompt_id: call.origin_prompt_id,
    provider: call.provider, served_model: call.served_model, occurred_at: call.occurred_at, usage_final: call.usage_final, billing_dimensions: call.billing_dimensions || {},
    price_estimate: price ? { currency: price.currency, view: price.view, cost_basis: price.billing_basis, billing_basis: price.billing_basis,
      known_estimate_decimal: price.amount, complete: price.complete === true } : null };
}
function settlementFromCanonical(calls) {
  const finalityKnown = calls.length > 0 && calls.every((call) => call.usage_final === true || call.usage_final === false);
  const active = calls.some((call) => call.usage_final === false);
  return { settled: finalityKnown && !active, incomplete: !finalityKnown || active, active, pending_descendants: [] };
}
async function readCanonicalPages(owner, queries, priceView, target) {
  const calls = []; let truncated = false; let coverageComplete = true; let pages = 0; let ownerRevision = null;
  for (const filters of queries.slice(0, 100)) {
    let after = null;
    do {
      if (calls.length >= 10000 || pages >= 100) return { calls, truncated: true, coverageComplete: false };
      const page = await ownerRead(owner, 'readCanonicalUsage', [{ filters, limit: Math.min(500, 10000 - calls.length), after, priceView }]);
      if (!Number.isSafeInteger(page?.revision) || page.revision < 0) coverageComplete = false;
      else if (ownerRevision === null) ownerRevision = page.revision;
      else if (ownerRevision !== page.revision) throw Object.assign(new Error('usage report snapshot changed'), { code: 'USAGE_REPORT_CONFLICT' });
      const batch = Array.isArray(page?.calls) ? page.calls : [];
      calls.push(...batch.map((call) => canonicalAttempt(call, owner, target)));
      coverageComplete = coverageComplete && page?.coverage?.capture_complete === true && page?.coverage?.scoped_attempts === page?.totals?.attempts;
      pages += 1;
      if (!page?.has_more) break;
      if (!page.next_key || JSON.stringify(page.next_key) === JSON.stringify(after)) throw new Error('canonical usage cursor made no forward progress');
      after = page.next_key;
    } while (true);
  }
  return { calls, truncated, coverageComplete };
}
function canonicalScopeFilters(target, sessionId, period) {
  return { sessionId, from: period?.from || undefined, to: period?.to || undefined,
    scope: target.scope_kind === 'prompt_tree' ? 'prompt_tree' : 'session',
    ...(target.scope_kind === 'prompt_tree' ? { promptId: target.scope_identity } : {}),
    ...(target.scope_kind === 'model' ? { servedModel: target.scope_identity } : {}),
    ...(target.scope_kind === 'route' ? { route: target.scope_identity } : {}),
    ...(target.scope_kind === 'project' ? { project: target.scope_identity } : {}) };
}
function localDate(value, timezone) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', calendar: 'gregory', numberingSystem: 'latn' }).formatToParts(new Date(value));
  const values = Object.fromEntries(parts.filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}
async function historicalDailyHistory(owner, target, period, sessions) {
  if (!period.from) return { rows: [], complete: false, reason: 'unbounded_period', max_lookback_days: 31 };
  const start = new Date(Date.parse(period.from) - 32 * 86400000).toISOString();
  const queries = sessions.map((sessionId) => canonicalScopeFilters(target, sessionId, { from: start, to: period.from }));
  const bounded = await readCanonicalPages(owner, queries, target.price_view, target);
  const complete = !bounded.truncated && bounded.coverageComplete && bounded.calls.length <= 10000 && target.historical_evidence_gap!==true;
  const byDate = new Map(); const first = localDate(start, target.timezone); const end = localDate(period.from, target.timezone);
  for (const row of bounded.calls) {
    if (row.observation_type !== 'attempt' || !row.occurred_at) continue;
    const date = localDate(row.occurred_at, target.timezone); if (date <= first || date >= end) continue;
    (byDate.get(date) || (byDate.set(date, []), byDate.get(date))).push(row);
  }
  const rows = [];
  for (const [date, attempts] of byDate) {
    const daily = computeBudgetReport({ ...target, period_rule: 'lifetime' }, { attempts, coverage: { complete }, settlement: settlementFromCanonical(attempts), now: period.from });
    if (daily.pricing_complete && daily.coverage_complete && attempts.every((row) => row.billing_dimensions?.clock_basis !== 'observed_fallback')) rows.push({ date, amount_decimal: daily.known_spend, currency: target.currency, complete: true, clock_basis: 'occurred', cost_basis: target.cost_basis });
  }
  return { rows, complete, reason: complete ? null : 'historical_coverage_incomplete', max_lookback_days: 31 };
}
function renderCsv(job) {
  const tokenFields = ['input_total', 'output_total', 'cache_read_input', 'cache_write_input', 'cache_write_5m_input', 'cache_write_1h_input', 'input_without_cache_hit', 'provider_cache_read_output', 'provider_cache_write_output'];
  const header = ['row_kind', 'owner', 'canonical_call_id', 'source_revision', 'agent_role', 'role_source', 'requested_model', 'requested_model_source', 'served_model', 'served_model_source', 'provider', ...tokenFields, 'money', 'price_view', 'currency', 'billing_basis', 'tariff_snapshot_id', 'finality', 'provenance'];
  const out = [header.join(',')];
  const calls = job.payload?.schema_version === 2 ? (job.payload.calls || []).map((call) => ({ r: call, price: call.price || {} })) : (job.payload?.rows || []).map((item) => {
    const evidence = Array.isArray(item.price_evidence) ? item.price_evidence.find((value) => value?.view === job.payload?.price_view) : item.price_evidence;
    return { r: item.observation || {}, price: evidence ? { amount: evidence.known_estimate_decimal, currency: evidence.currency, billing_basis: evidence.billing_basis, tariff_snapshot_id: evidence.tariff_snapshot_id, view: evidence.view, complete: evidence.complete } : {} };
  });
  for (const { r, price } of calls) {
    const usage = r.usage || {};
    const money = typeof price.amount === 'string' && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(price.amount) ? price.amount : '';
    const labels = [r.observation_type || 'attempt', r.owner || job.payload?.owner || '', r.canonical_call_id || r.id || '', r.source_revision || '', r.agent_role || '', r.role_source || '', r.requested_model || '', r.requested_model_source || '', r.served_model || '', r.served_model_source || '', r.provider || ''].map((value) => csvCell(value));
    const tokens = tokenFields.map((key) => csvCell(Number.isSafeInteger(usage[key]) && usage[key]>=0 ? usage[key] : '', false));
    out.push([...labels, ...tokens, csvCell(money, false), csvCell(price.view || job.payload?.price_view), csvCell(price.currency), csvCell(price.billing_basis), csvCell(price.tariff_snapshot_id), r.usage_final===true ? 'final' : 'partial', csvCell(r.source || '')].join(','));
  }
  return out.join('\n')+'\n';
}

async function budgetReport(url) {
  const owner = ownerName(url.searchParams.get('owner')); const budgetId = url.searchParams.get('budget_id'); if (!budgetId || !ID.test(budgetId)) throw new TypeError('invalid budget_id');
  const targetResult = await ownerRead(owner, 'getUsageBudgetTarget', [budgetId]); const storedTarget = targetResult?.target; const target = storedTarget ? { ...storedTarget, ...normalizeBudgetTarget(storedTarget) } : null; if (!target) throw Object.assign(new TypeError('budget target not found'), { httpStatus: 404 });
  const requestedView = url.searchParams.get('price_view');
  if (requestedView != null && !['latest_recorded', 'original_estimate', 'explicit_reprice'].includes(requestedView)) throw new TypeError('invalid price_view');
  const reportTarget = requestedView ? { ...target, price_view: requestedView } : target;
  const sessionId = url.searchParams.get('session_id'); if (sessionId && !ID.test(sessionId)) throw new TypeError('invalid session_id');
  const canonicalSession = target.scope_kind === 'session' ? target.scope_identity : target.session_id;
  if (sessionId && ['session', 'prompt_tree', 'model', 'route'].includes(target.scope_kind) && canonicalSession !== sessionId) throw new TypeError('budget scope does not match session');
  if (owner === 'ctm') {
    if (requestedView && target.price_view !== requestedView) return { target, status: 'unsupported', reason: 'target_price_view_requires_update', report: null, coverage: { complete: false }, execution_effect: 'none' };
    return ledgerBudgetReport(reportTarget, { requestOnActiveReadPool: deps().requestOnActiveReadPool, dbPath: deps().getDbPath(), now: deps().now });
  }
  const period = resolveBudgetPeriod(reportTarget, { now: new Date(deps().now()).toISOString() });
  if (!period.from && target.scope_kind !== 'project' && !sessionId && !canonicalSession) throw new TypeError('unsupported unbounded lifetime report');
  const sessions = target.scope_kind === 'project' ? target.session_ids : [canonicalSession || sessionId].filter(Boolean);
  if (!sessions.length && !period.from) throw new TypeError('unsupported unbounded lifetime report');
  const queries = sessions.map((id) => canonicalScopeFilters(target, id, period));
  const bounded = await readCanonicalPages(owner, queries, reportTarget.price_view, reportTarget);
  const attempts = bounded.calls;
  const coverage = { complete: bounded.coverageComplete && !bounded.truncated && reportTarget.historical_evidence_gap !== true, truncated: bounded.truncated || !bounded.coverageComplete, historical_evidence_gap: reportTarget.historical_evidence_gap === true };
  // Canonical calls are already owner-local source-revision selections.  There is
  // no federation/reducer pass that could silently re-select an older history.
  const settlement = settlementFromCanonical(attempts);
  const history = await historicalDailyHistory(owner, reportTarget, period, sessions);
  const report = computeBudgetReport(reportTarget, { attempts, coverage, settlement, dailyHistory: history.rows, now: new Date(deps().now()).toISOString() });
  if (!history.complete) { report.forecast = null; report.forecast_reason = history.reason; }
  return { target, report, coverage, forecast_history: { max_lookback_days: history.max_lookback_days, complete_daily_records: history.rows.length, complete: history.complete, reason: history.reason }, execution_effect: 'none' };
}
async function billingComparison(url) {
  const owner = ownerName(url.searchParams.get('owner')); const reportId = url.searchParams.get('report_id'); if (!reportId || !ID.test(reportId)) throw new TypeError('invalid report_id');
  const listed = await ownerRead(owner, 'listUsageBillingReports', [{ limit: 100 }]); const matching = (listed?.reports || []).filter((report) => report?.report_id === reportId).sort((a, b) => b.revision - a.revision); const reported = matching[0];
  if (!reported) return { comparison_kind: 'reported_invoice_vs_known_estimate', comparison: { comparable: false, reasons: ['billing_report_not_found'], difference_decimal: null }, reported: null, known_estimate: null, difference: null, coverage: { complete: false } };
  const scope = reported.scope || {};
  if (!scope.account_scope || !scope.project_id || !scope.session_id || !(Date.parse(scope.to)>Date.parse(scope.from)) || Date.parse(scope.to)-Date.parse(scope.from)>366*86400000) return { comparison_kind: 'reported_invoice_vs_known_estimate', comparison: { comparable:false, reasons:['billing_scope_unverified'],difference_decimal:null }, coverage:{complete:false, billing_scope:'unverified'},reported };
  const bounded = await readCanonicalPages(owner, [{ sessionId: scope.session_id, from: scope.from, to: scope.to, scope: 'session', provider: scope.provider, accountScope: scope.account_scope, project: scope.project_id,
    ...(scope.route ? { route: scope.route } : {}),
    ...(scope.served_model ? { servedModel: scope.served_model } : {}) }], 'original_estimate', { cost_basis: scope.billing_basis });
  const dimensionKeys = ['provider_api', 'billing_provider', 'service_tier', 'speed_tier', 'processing_geo', 'pricing_region', 'context_regime', 'rate_plan', 'route'];
  const selected = bounded.calls.filter((row) => row.provider === scope.provider && (!scope.served_model || row.served_model === scope.served_model)
    && dimensionKeys.every(key => scope[key] == null || row.billing_dimensions?.[key] === scope[key])
    && row.billing_dimensions?.account_scope === scope.account_scope && row.billing_dimensions?.project === scope.project_id
    && row.price_estimate?.currency === reported.currency && row.price_estimate?.billing_basis === scope.billing_basis && row.price_estimate?.view === 'original_estimate' && row.price_estimate?.complete === true);
  const local = { known_estimate_decimal: selected.reduce((sum, row) => decimalAdd(sum, row.price_estimate.known_estimate_decimal), '0'), complete: !bounded.truncated && bounded.coverageComplete && selected.length > 0 && selected.length===bounded.calls.length, currency: reported.currency, provider: scope.provider, billing_basis: scope.billing_basis, from: scope.from, to: scope.to, account_scope: scope.account_scope, project_id: scope.project_id, served_model: scope.served_model };
  for (const key of dimensionKeys) if (scope[key] != null && selected.length && selected.every(row => row.billing_dimensions?.[key] === selected[0].billing_dimensions?.[key])) local[key] = selected[0].billing_dimensions[key];
  const comparison = local.complete ? compareBillingReport({ local, providerReport: { ...reported, ...scope, provider: scope.provider, billing_basis: scope.billing_basis, from: scope.from, to: scope.to, project_id: scope.project_id, served_model: scope.served_model } }) : { comparable: false, reasons: ['insufficient_compatible_evidence'], difference_decimal: null, partial: true, provider_report: { report_id: reported.report_id, revision: reported.revision, source: reported.source } };
  return { comparison_kind: 'reported_invoice_vs_known_estimate', comparison, reported: { report_id: reported.report_id, revision: reported.revision, amount_decimal: reported.amount_decimal, currency: reported.currency, source: reported.source }, known_estimate: { amount_decimal: local.known_estimate_decimal, currency: local.currency, complete: local.complete, evidence_kind: 'model_estimate' }, difference: { amount_decimal: comparison.difference_decimal, currency: reported.currency }, coverage: { complete: local.complete, selected_attempts: selected.length, capture_scope: 'owner_local_canonical_calls', provider_request_completeness: 'unknown', truncated: bounded.truncated } };
}
async function currentLedgerExport(req, res, url, encodedId) {
  if (req.method !== 'GET') return false;
  let sessionId;
  try { sessionId = decodeURIComponent(encodedId); } catch (error) { throw new TypeError('invalid session_id'); }
  if (!ID.test(sessionId) || /[\\/]/.test(sessionId) || sessionId === '.' || sessionId === '..') throw new TypeError('invalid session_id');
  const format = url.searchParams.get('format') || 'json';
  const include = url.searchParams.get('include_prompt_text') || '0';
  if (!['json', 'csv'].includes(format) || !['0', '1'].includes(include)) throw new TypeError('invalid ledger export query');
  const manifest = await readSessionEvidence({ requestOnActiveReadPool: deps().requestOnActiveReadPool,
    dbPath: deps().getDbPath(), ctmSessionId: sessionId, includePromptText: include === '1', now: deps().now });
  const body = format === 'csv' ? renderLedgerCsv(manifest) : JSON.stringify(manifest);
  if (Buffer.byteLength(body) > EXPORT_BYTES) throw Object.assign(new RangeError('export too large'), { httpStatus: 413 });
  res.writeHead(200, { 'Content-Type': format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json',
    'Cache-Control': 'no-store', 'Content-Disposition': `attachment; filename="session-usage.${format}"` });
  return res.end(body);
}
async function handle(req, res, url) {
  try {
    const currentExport = /^\/api\/sessions\/([^/]+)\/usage\/export$/.exec(url.pathname);
    if (currentExport) return await currentLedgerExport(req, res, url, currentExport[1]);
    if (url.pathname === '/api/usage/budget-report') { if (req.method !== 'GET') return false; return send(res, 200, await budgetReport(url)); }
    if (url.pathname === '/api/usage/billing-comparison') { if (req.method !== 'GET') return false; return send(res, 200, await billingComparison(url)); }
    const exportMatch = /^\/api\/usage\/export\/([^/]+)\/download$/.exec(url.pathname);
    if (exportMatch) { if (req.method !== 'GET') return false; const owner = ownerName(url.searchParams.get('owner')); const format = url.searchParams.get('format'); if (!ID.test(exportMatch[1]) || !['json', 'csv'].includes(format)) throw new TypeError('invalid export request'); const result = await ownerRead(owner, 'readUsageReportingJob', [exportMatch[1]]); const job = result?.job; if (!job) return send(res, 404, { code: 'usage_export_not_found', error: 'export not found' }); if (job.status === 'expired' || job.status === 'purged') return send(res, 410, { code: 'usage_export_unavailable', error: 'export unavailable' }); if (format === 'csv') { res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Disposition': 'attachment; filename="usage-export.csv"' }); return res.end(renderCsv(job)); } return send(res, 200, { owner, manifest: job.payload }); }
    if (url.pathname !== '/api/usage/reporting') return false;
    if (req.method === 'GET') { const owner = ownerName(url.searchParams.get('owner')); const op = method(url.searchParams.get('op'), READS); return send(res, 200, { result: await ownerRead(owner, op, boundedJson(url.searchParams.get('args'), 64 * 1024)) }); }
    if (req.method === 'POST') { const body = await readBody(req); if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TypeError('invalid body'); return send(res, 200, { result: await ownerWrite(ownerName(body.owner), body.op, args(body.args)) }); }
    return false;
  } catch (error) { if (error.httpStatus === 404) return send(res, 404, { code: 'usage_export_not_found', error: 'export not found' }); if (error.httpStatus === 413) return send(res, 413, { code: 'usage_request_too_large', error: 'request too large' }); return safeError(res, error); }
}
function register() { if (listRegisteredRoutes().some((route) => route.group === 'usage-reporting')) return; registerApiRoutes('usage-reporting', [{ method: '*', path: '/api/usage/reporting', handler: handle }, { method: 'GET', path: '/api/usage/budget-report', handler: handle }, { method: 'GET', path: '/api/usage/billing-comparison', handler: handle }, { method: 'GET', regex: /^\/api\/usage\/export\/[^/]+\/download$/, handler: handle }, { method: 'GET', regex: /^\/api\/sessions\/[^/]+\/usage\/export$/, handler: handle }]); }
module.exports = { configure, register, handle, ownerRead, ownerWrite, renderCsv, csvCell, _lastInternalErrorForTests: () => lastInternalError };
