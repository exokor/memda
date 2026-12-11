'use strict';

const { createUsageReportingStore } = require('./usage-reporting-store');

const USAGE_REPORTING_MUTATIONS = Object.freeze([
  'saveUsageTariffSnapshot', 'saveUsageBudgetTarget', 'saveUsageBillingReport',
  'createUsageExportSnapshot', 'beginUsageBackfill', 'appendUsageBackfill',
  'setUsageBackfillState', 'purgeUsageReporting', 'pruneUsageReporting',
]);
const USAGE_REPORTING_READS = Object.freeze([
  'getUsageTariffSnapshot', 'getUsageBudgetTarget', 'listUsageBudgetTargets',
  'listUsageBillingReports', 'readUsageReportingJob', 'listUsageReportingJobs',
  'readUsagePriceEvidence', 'getUsageOriginalTariffForAttempt',
  'readCanonicalUsage',
]);
const USAGE_REPORTING_METHOD_MAP = Object.freeze({
  saveUsageTariffSnapshot: 'saveTariffSnapshot', getUsageTariffSnapshot: 'getTariffSnapshot',
  saveUsageBudgetTarget: 'saveBudgetTarget', getUsageBudgetTarget: 'getBudgetTarget', listUsageBudgetTargets: 'listBudgetTargets',
  saveUsageBillingReport: 'saveBillingReport', listUsageBillingReports: 'listBillingReports',
  createUsageExportSnapshot: 'createExportSnapshot', readUsageReportingJob: 'readReportingJob', listUsageReportingJobs: 'listReportingJobs',
  beginUsageBackfill: 'beginBackfillJob', appendUsageBackfill: 'appendBackfillBatch', setUsageBackfillState: 'setBackfillState',
  purgeUsageReporting: 'purge', pruneUsageReporting: 'prune',
  readUsagePriceEvidence: 'getPriceEvidence', getUsageOriginalTariffForAttempt: 'getOriginalTariffForAttempt',
  readCanonicalUsage: 'readCanonicalUsage',
});
const REPORT_TABLES = Object.freeze(['usage_tariff_snapshots', 'usage_price_evidence', 'usage_budget_targets', 'usage_billing_reports', 'usage_reporting_jobs']);

function tableExists(db, table) { return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table); }
function createUsageOwnerReporting(getDb, { owner } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const reporting = () => createUsageReportingStore(getDb(), { owner });
  const bindings = {};
  for (const [publicName, storeName] of Object.entries(USAGE_REPORTING_METHOD_MAP)) bindings[publicName] = (...args) => reporting()[storeName](...args);
  bindings.getUsageAccountingCapabilities = () => {
    const db = getDb();
    const observationColumns = tableExists(db, 'usage_observations') ? new Set(db.prepare('PRAGMA table_info(usage_observations)').all().map((row) => row.name)) : new Set();
    const v3 = ['canonical_call_id','source_revision','event_kind','billing_dimensions_json','evidence_schema_version'].every((column) => observationColumns.has(column));
    const reporting = REPORT_TABLES.every((table) => tableExists(db, table));
    const hasCallLinks = tableExists(db, 'usage_call_links');
    const usageSchema = v3 ? 3 : (observationColumns.has('accounting_metadata_json') ? 2 : (tableExists(db, 'usage_observations') ? 1 : 0));
    const priceColumns = tableExists(db, 'usage_price_evidence') ? new Set(db.prepare('PRAGMA table_info(usage_price_evidence)').all().map((row) => row.name)) : new Set();
    const tariffColumns = tableExists(db, 'usage_tariff_snapshots') ? new Set(db.prepare('PRAGMA table_info(usage_tariff_snapshots)').all().map((row) => row.name)) : new Set();
    const reportingV2 = reporting && ['canonical_call_id','currency','complete','known_estimate_decimal','evidence_schema_version'].every((x) => priceColumns.has(x)) && ['schema_version','provider','served_model','route','currency','captured_at','validity_kind','effective_from','effective_to','source_version'].every((x) => tariffColumns.has(x));
    return Object.freeze({ owner, usage_schema_version: usageSchema, receipt_schema_version: v3 && reportingV2 ? 3 : null, atomic_priced_usage: v3 && reportingV2,
      reporting_schema_version: reportingV2 ? 2 : (reporting ? 1 : 0), available: usageSchema > 0, reporting_available: reporting, atomic_call_links: v3 && reportingV2 && hasCallLinks, max_batch: 500, max_batch_bytes: 2097152 });
  };
  return Object.freeze(bindings);
}

module.exports = { createUsageOwnerReporting, USAGE_REPORTING_MUTATIONS, USAGE_REPORTING_READS, USAGE_REPORTING_METHOD_MAP };
