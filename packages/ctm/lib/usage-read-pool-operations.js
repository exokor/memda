'use strict';

// Canonical usage reads run only in the read pool.  This module deliberately
// creates no schema and accepts the worker's already-open readonly handle.
const { createUsageStore, encodeUsageCursor } = require('@memda/shared/usage-store');
const { createUsageOwnerReporting, USAGE_REPORTING_READS } = require('@memda/shared/usage-owner-reporting');
const REPORT_READS = new Set([...USAGE_REPORTING_READS, 'getUsageAccountingCapabilities']);
const MAX_OBSERVATION_PAGE_BYTES = 1024 * 1024;

function _store(db) { return createUsageStore(db, { owner: 'ctm' }); }
function readUsageObservations({ db, filters = {} } = {}) {
  if (!db) throw new TypeError('readonly usage db is required');
  const store = _store(db);
  const reporting = createUsageOwnerReporting(() => db, { owner: 'ctm' });
  const page = store.listObservations(filters);
  if (!page.available || !page.observations.length) return page;
  const evidence = reporting.readUsagePriceEvidence(page.observations.map((row) => row.id));
  if (evidence.available === false) return page;
  const byId = new Map((evidence.evidence || []).map((row) => [row.observation_id, row]));
  const observations = []; let observationBytes = 0;
  const envelopeBytes = Buffer.byteLength(JSON.stringify({ ...page, observations: [], next_cursor: encodeUsageCursor({ ...page.observations[0], observation_id: page.observations[0].id }), has_more: true,
    truncated: true, coverage_complete: false }), 'utf8');
  for (let index = 0; index < page.observations.length; index += 1) {
    const row = { ...page.observations[index], price_estimate: byId.get(page.observations[index].id) || null };
    const rowBytes = Buffer.byteLength(JSON.stringify(row), 'utf8') + (observations.length ? 1 : 0);
    if (observations.length && envelopeBytes + observationBytes + rowBytes > MAX_OBSERVATION_PAGE_BYTES) break;
    observations.push(row); observationBytes += rowBytes;
  }
  const hasMore = page.has_more || observations.length < page.observations.length;
  const last = observations[observations.length - 1];
  const truncated = page.truncated || (filters.internalSummary === true && hasMore);
  return { ...page, observations, next_cursor: hasMore ? encodeUsageCursor({ ...last, observation_id: last.id }) : null, has_more: hasMore,
    truncated, coverage_complete: !(filters.internalSummary === true && hasMore) };
}
function readUsageAccounting({ db, filters = {} } = {}) {
  if (!db) throw new TypeError('readonly usage db is required');
  return _store(db).readSummary(filters);
}
function readUsageReporting({ db, method, args = [] } = {}) {
  if (!db || !REPORT_READS.has(method) || !Array.isArray(args) || args.length > 2) {
    throw new TypeError('unsupported usage reporting read');
  }
  return createUsageOwnerReporting(() => db, { owner: 'ctm' })[method](...args);
}
function computeSessionTokenUsage(payload = {}) {
  const tokenUsage = require('./session-token-usage');
  const summary = tokenUsage.computeSessionTokenUsage({
    provider: payload.provider, jsonlPath: payload.jsonlPath, model: payload.model || '',
    stat: payload.stat || undefined, factsWindow: payload.factsWindow || 0,
    context1m: !!payload.context1m,
    pricingRows: Array.isArray(payload.pricingRows) ? payload.pricingRows : null,
    codexThreadId: payload.codexThreadId || null,
  });
  // Gap 2 (CTM heap OOM): never structured-clone the whole accumulator back to main. `_slimCacheEntry`
  // drops the bulk `acc.seen` down to the per-model max-prompt owner entries, so the reply stays small
  // while still letting main resume incrementally with the same totals and window evidence.
  return { summary, cacheEntry: tokenUsage._slimCacheEntry(tokenUsage._peekCacheEntry(payload.jsonlPath)) };
}

function runUsageReadOperation(op, payload, db, routedDb = null) {
  if (op === 'readUsageObservations') return readUsageObservations({ db, filters: payload.filters });
  if (op === 'readUsageAccounting') return readUsageAccounting({ db, filters: payload.filters });
  if (op === 'readUsageReporting') return readUsageReporting({ db, method: payload.method, args: payload.args });
  throw new TypeError('unsupported usage read operation');
}

module.exports = { readUsageObservations, readUsageAccounting, readUsageReporting, runUsageReadOperation, computeSessionTokenUsage };

