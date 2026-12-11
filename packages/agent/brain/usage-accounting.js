'use strict';

const { createUsageStore, sanitizeUsageObservation } = require('@memda/shared/usage-store');
const { createAtomicUsageWriter } = require('@memda/shared/usage-atomic-writer');
const { normalizeTokenUsage, exclusiveTokenBuckets } = require('@memda/shared/usage-contract');
const { createUsageOwnerReporting, USAGE_REPORTING_MUTATIONS, USAGE_REPORTING_READS } = require('@memda/shared/usage-owner-reporting');
const { createUsageTariffResolver, normalizeUsageProvider } = require('@memda/shared/usage-tariff-catalog');
const { priceCanonicalUsage } = require('@memda/shared/usage-pricing');

function createUsageAccountingModule({ getDb, estimateModelUsageCost = null, resolveTariff = null, findModelRegistryForUsage = null, getModelFacts = null } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const store = () => createUsageStore(getDb(), { owner: 'memda' });
  const reporting = createUsageOwnerReporting(getDb, { owner: 'memda' });
  const resolver = typeof resolveTariff === 'function' ? resolveTariff : createUsageTariffResolver({ findModelRegistryForUsage, getModelFacts });
  const legacyPrice = (row) => {
    if (row?.observation_type !== 'attempt' || row.usage_final !== true || typeof estimateModelUsageCost !== 'function') return row;
    const canonical = normalizeTokenUsage(row.usage || row.raw_usage || {}, { provider: row.provider, shape: row.usage_shape });
    const buckets = exclusiveTokenBuckets(canonical);
    if (!buckets || buckets.input_uncached === null || buckets.output_total === null || buckets.cache_read === null || buckets.cache_write === null || !row.served_model || (buckets.cache_write_1h || 0) > 0) return row;
    const priced = estimateModelUsageCost({ providerType: row.provider, modelId: row.served_model, inputTokens: buckets.input_uncached, outputTokens: buckets.output_total, cachedInputTokens: buckets.cache_read, cacheWriteInputTokens: buckets.cache_write, reasoningOutputTokens: 0 });
    return priced && Number.isFinite(priced.costUsd) ? { ...row, cost_usd: priced.costUsd, pricing_basis: 'estimate' } : row;
  };
  const ownerPriceEvidence = (input = {}) => {
    if (!input || typeof input !== 'object' || Array.isArray(input) || !Array.isArray(input.observations)) return input;
    if (input.priceEvidence === undefined) input = { ...input, priceEvidence: [] };
    if (!Array.isArray(input.priceEvidence)) return input;
    const supplied = new Set(input.priceEvidence.filter((item) => item && typeof item === 'object').map((item) => `${item.source}\u0000${item.sourceRecordId}\u0000${item.sourceRevision}\u0000${item.view || 'original_estimate'}`));
    const derived = [];
    for (const row of input.observations) {
      const sourceRevision = row?.source_revision ?? row?.revision;
      const key = `${row?.source}\u0000${row?.source_record_id}\u0000${sourceRevision}\u0000original_estimate`;
      if (!row || supplied.has(key) || row.observation_type !== 'attempt' || row.status !== 'completed' || row.usage_final !== true || !Number.isSafeInteger(sourceRevision)) continue;
      // The owner observes the registry at commit time.  Never reuse occurred_at
      // as a catalog capture date: v2 distinguishes source capture from call time.
      const resolved = typeof resolver.detailed === 'function'
        ? resolver.detailed({ ...row, tariff_schema_version: 2 })
        : { snapshot: resolver({ ...row, tariff_schema_version: 2 }) };
      if (!resolved?.snapshot) continue;
      const usage = normalizeTokenUsage(row.usage || row.raw_usage || {}, { provider: row.provider, shape: row.usage_shape });
      derived.push({ source: row.source, sourceRecordId: row.source_record_id, sourceRevision, view: 'original_estimate', snapshot: resolved.snapshot, estimate: priceCanonicalUsage(usage, resolved.snapshot, { billingDimensions: row.billing_dimensions, occurredAt: row.occurred_at }) });
    }
    return derived.length ? { ...input, priceEvidence: [...input.priceEvidence, ...derived] } : input;
  };
  const recordUsageObservations = (rows) => {
    const reportAvailable = reporting.getUsageAccountingCapabilities().reporting_available;
    const prepared = (rows || []).map((row) => reportAvailable ? row : legacyPrice(row));
    const db = getDb();
    const diagnostics = [];
    let receipt;
    db.transaction(() => {
    receipt = store().recordObservations(prepared);
    if (!reportAvailable) return;
    for (const row of prepared) {
      if (row?.observation_type !== 'attempt' || row.usage_final !== true) continue;
      try {
        const observation = sanitizeUsageObservation(row, { owner: 'memda' });
        if (receipt.conflicts.some((conflict) => conflict.source === observation.source && conflict.source_record_id === observation.source_record_id && conflict.revision === observation.revision)) continue;
        if (!receipt.inserted) continue;
        const committed = db.prepare('SELECT * FROM usage_observations WHERE owner=? AND observation_id=?').get('memda', observation.id);
        if (!committed) continue;
        const actual = { ...observation, provider: committed.provider, served_model: committed.served_model, usage: JSON.parse(committed.usage_json), accounting_metadata: committed.accounting_metadata_json ? JSON.parse(committed.accounting_metadata_json) : null };
        const original = reporting.getUsageOriginalTariffForAttempt(observation.attempt_id);
        const sameOriginal = original?.tariff_snapshot && original.tariff_snapshot.provider === normalizeUsageProvider(actual.provider) && original.tariff_snapshot.served_model === actual.served_model && original.tariff_snapshot.route === (actual.accounting_metadata?.route_id || row.route_id || row.route || 'default');
        const snapshot = sameOriginal ? original.tariff_snapshot : resolver(actual);
        if (!snapshot) { diagnostics.push({ observation_id: observation.id, code: 'missing_tariff' }); continue; }
        const estimate = priceCanonicalUsage(actual.usage, snapshot);
        // The store verifies the observation exists and rejects immutable conflicts.
        const reportStore = require('@memda/shared/usage-reporting-store').createUsageReportingStore(getDb(), { owner: 'memda' });
        reportStore.savePriceEvidence({ observationId: actual.id, attemptId: actual.attempt_id, snapshot, estimate, usage: actual.usage }, { transactionNeutral: true });
      } catch { diagnostics.push({ code: 'pricing_unavailable' }); }
    }
    })();
    return diagnostics.length ? { ...receipt, pricing_diagnostics: diagnostics.slice(0, 50) } : receipt;
  };
  const recordPricedUsageObservations = (input) => createAtomicUsageWriter(getDb(), { owner: 'memda' }).recordPricedUsageObservations(ownerPriceEvidence(input));
  return {
    recordUsageObservations,
    recordPricedUsageObservations,
    readUsageObservations: (filters) => {
      const page = store().listObservations(filters);
      if (!page.available || !reporting.getUsageAccountingCapabilities().reporting_available) return page;
      const evidence = reporting.readUsagePriceEvidence(page.observations.map((row) => row.id));
      const byId = new Map((evidence.evidence || []).map((item) => [item.observation_id, item]));
      return { ...page, observations: page.observations.map((row) => ({ ...row, price_estimate: byId.get(row.id) || null })) };
    },
    summarizeUsageAccounting: (filters) => ({ ...store().readSummary(filters), price_evidence_available: reporting.getUsageAccountingCapabilities().reporting_available }),
    // Owner-local schema-2 reader. It uses the same canonical SQL primitive as
    // CTM and never requests CTM's ledger or a provider during a read.
    readUsageScopedAccounting: (input = {}) => require('@memda/shared/usage-canonical-read').readCanonicalUsage({
      db: getDb(), owner: 'memda', filters: input.filters || {}, limit: input.limit || 100,
      after: input.after || null, priceView: input.priceView || 'latest_recorded', groupLimit: input.groupLimit || 1000,
    }),
    purgeUsageAccounting: (filters) => reporting.getUsageAccountingCapabilities().reporting_available ? reporting.purgeUsageReporting(filters) : store().purge(filters),
    ...reporting,
  };
}

const USAGE_ACCOUNTING_MUTATIONS = ['recordUsageObservations', 'recordPricedUsageObservations', 'purgeUsageAccounting', ...USAGE_REPORTING_MUTATIONS];
const USAGE_ACCOUNTING_READS = ['readUsageObservations', 'summarizeUsageAccounting', 'readUsageScopedAccounting', 'getUsageAccountingCapabilities', ...USAGE_REPORTING_READS];
module.exports = { createUsageAccounting: createUsageAccountingModule, USAGE_ACCOUNTING_MUTATIONS, USAGE_ACCOUNTING_READS };
