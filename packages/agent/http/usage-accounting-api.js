'use strict';

// Read-only canonical usage surface.  Keep this separate from model-admin: the
// latter owns mutable provider administration and is deliberately frozen.
const { jsonResponse, readSmallJsonBody } = require('./model-admin-shared');
const { USAGE_REPORTING_READS } = require('@memda/shared/usage-owner-reporting');

const ID_LIMIT = 160;
const SCOPES = new Set(['session', 'prompt_tree', 'agent_direct', 'agent_tree', 'task_tree']);
const PRICE_VIEWS = new Set(['latest_recorded', 'original_estimate', 'explicit_reprice']);
const REPORT_READS = new Set([...USAGE_REPORTING_READS, 'getUsageAccountingCapabilities']);
const REPORT_WRITES = new Set(['saveUsageTariffSnapshot', 'saveUsageBudgetTarget', 'saveUsageBillingReport', 'createUsageExportSnapshot', 'beginUsageBackfill', 'appendUsageBackfill', 'setUsageBackfillState']);

function invalid(res, message) {
  return jsonResponse(res, 400, { code: 'invalid_usage_query', error: message });
}
function scalar(params, key) {
  const value = params.get(key);
  if (value === null || value === '') return null;
  if (value.length > ID_LIMIT || !/^[A-Za-z0-9._:@/+\-]+$/.test(value)) throw new TypeError(`${key} must be a bounded opaque identifier`);
  return value;
}
function timestamp(params, key) {
  const value = params.get(key);
  if (value === null || value === '') return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) || Number.isNaN(Date.parse(value))) throw new TypeError(`${key} must be an ISO-8601 timestamp with a timezone`);
  return new Date(value).toISOString();
}
function limit(params) {
  const raw = params.get('limit');
  if (raw === null || raw === '') return 100;
  if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 500) throw new TypeError('limit must be between 1 and 500');
  return Number(raw);
}
function filters(params) {
  const scope = params.get('scope') || 'session';
  if (!SCOPES.has(scope)) throw new TypeError('scope is invalid');
  const result = { scope, limit: limit(params) };
  const pairs = [['session_id', 'sessionId'], ['prompt_id', 'promptId'], ['task_id', 'taskId'], ['agent_run_id', 'agentRunId'], ['after', 'after']];
  for (const [query, field] of pairs) { const value = scalar(params, query); if (value) result[field] = value; }
  for (const key of ['from', 'to']) { const value = timestamp(params, key); if (value) result[key] = value; }
  if (result.from && result.to && result.from > result.to) throw new TypeError('from must precede to');
  return result;
}

function scopedFilters(params) {
  // Schema-2 pagination is owner-local keyset state.  A signed CTM cursor is
  // intentionally opaque to Memda and must never be accepted as its `after`.
  if (params.has('cursor') || params.has('after')) throw new TypeError('schema=2 requires after_at and after_id');
  const owner = params.get('owner'); if (owner !== null && owner !== 'memda') throw new TypeError('invalid owner');
  const query = filters(params); const priceView = params.get('price_view') || 'latest_recorded';
  if (!PRICE_VIEWS.has(priceView)) throw new TypeError('price_view is invalid');
  const grouping = params.get('grouping') || 'heuristics'; if (!['heuristics', 'jev'].includes(grouping)) throw new TypeError('grouping is invalid');
  const groupLimit = params.get('group_limit') == null ? 1000 : Number(params.get('group_limit'));
  if (!Number.isSafeInteger(groupLimit) || groupLimit < 1 || groupLimit > 1000) throw new TypeError('group_limit is invalid');
  if (!query.sessionId) throw new TypeError('session_id is required');
  if (query.scope === 'prompt_tree' && !query.promptId) throw new TypeError('prompt_tree requires prompt_id');
  if (query.scope === 'task_tree' && !query.taskId) throw new TypeError('task_tree requires task_id');
  if ((query.scope === 'agent_direct' || query.scope === 'agent_tree') && !query.agentRunId) throw new TypeError(`${query.scope} requires agent_run_id`);
  const afterAt = params.get('after_at'); const afterId = params.get('after_id');
  if ((afterAt === null) !== (afterId === null)) throw new TypeError('after_at and after_id must be provided together');
  let after = null;
  if (afterAt !== null) {
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?:\.\d{1,3})?Z$/.test(afterAt) || Number.isNaN(Date.parse(afterAt)) || !/^[a-f0-9]{64}$/.test(afterId)) throw new TypeError('invalid keyset continuation');
    after = [new Date(afterAt).toISOString(), afterId];
  }
  delete query.after;
  // The canonical reader rejects `limit` inside filters (it is a separate input); grouping is a supported filter.
  const { limit: pageLimit, ...rest } = query;
  return { filters: { ...rest, grouping }, limit: pageLimit, priceView, groupLimit, after };
}

async function handleUsageAccountingApi(req, res, url, deps = {}) {
  if (req.method !== 'GET' && req.method !== 'POST') return false;
  const p = url.pathname;
  if (p !== '/api/models/accounting-observations' && p !== '/api/models/accounting-summary' && p !== '/api/models/accounting-reporting') return false;
  try {
    const readBrain = deps.readBrain || require('../lib/brain-service').readBrain;
    const writeBrain = deps.writeBrain || require('../lib/brain-service').writeBrain;
    if (p === '/api/models/accounting-reporting') {
      if (req.method !== 'POST') return false;
      const body = await readSmallJsonBody(req, 2 * 1024 * 1024);
      const op = body?.op; const args = body?.args == null ? [] : body.args;
      if (body?.owner && body.owner !== 'memda') throw new TypeError('invalid owner');
      if (typeof op !== 'string' || !Array.isArray(args) || args.length > 2) throw new TypeError('invalid reporting operation');
      if (REPORT_READS.has(op)) return jsonResponse(res, 200, { result: await readBrain(op, args) });
      if (REPORT_WRITES.has(op)) return jsonResponse(res, 200, { result: await writeBrain(op, args) });
      throw new TypeError('unsupported reporting operation');
    }
    if (req.method !== 'GET') return false;
    if ((url.searchParams.get('schema') || '1') === '2') {
      if (p !== '/api/models/accounting-summary') return invalid(res, 'schema=2 is only available on accounting-summary');
      const query = scopedFilters(url.searchParams);
      const result = await readBrain('readUsageScopedAccounting', [query]);
      return jsonResponse(res, 200, result);
    }
    if ((url.searchParams.get('schema') || '1') !== '1') throw new TypeError('schema is invalid');
    const query = filters(url.searchParams);
    if (!query.sessionId && !(query.from && query.to)) return invalid(res, 'session_id or from/to window is required');
    if (p.endsWith('observations')) {
      const result = await readBrain('readUsageObservations', [query]);
      return jsonResponse(res, 200, { schema_version: 1, source_owner: 'memda', ...result });
    }
    const result = await readBrain('summarizeUsageAccounting', [query]);
    return jsonResponse(res, 200, { schema_version: 1, source_owner: 'memda', ...result });
  } catch (error) {
    if (error?.code === 'USAGE_REPORT_CONFLICT') return jsonResponse(res, 409, { code: 'usage_reporting_conflict', error: 'usage reporting conflict' });
    if (error instanceof TypeError || error instanceof RangeError) return invalid(res, error.message);
    // Internal SQLite/RPC failures can carry paths, SQL, or provider diagnostics.
    // Public callers only need the stable availability condition.
    console.warn('[usage-accounting-api] usage owner unavailable:', typeof error?.code === 'string' ? error.code.slice(0, 64) : String(error?.name || 'Error').slice(0, 80));
    return jsonResponse(res, 503, { code: 'usage_owner_unavailable', error: 'usage owner unavailable', coverage: { complete: false } });
  }
}

module.exports = { handleUsageAccountingApi, filters, scopedFilters };
