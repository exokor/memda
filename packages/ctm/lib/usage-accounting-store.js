'use strict';

const { createUsageStore, ensureUsageSchema: ensureUsageSchemaTables } = require('@memda/shared/usage-store');
const { createUsageOwnerReporting, USAGE_REPORTING_MUTATIONS } = require('@memda/shared/usage-owner-reporting');
const { createAtomicUsageWriter } = require('@memda/shared/usage-atomic-writer');

// Keep usage table ownership beside the bindings that use the telemetry handle.
const USAGE_TABLE_DOMAINS = Object.freeze({
  usage_observations: 'telemetry', usage_purge_fences: 'telemetry',
  usage_source_checkpoints: 'telemetry', usage_owner_revisions: 'telemetry',
  usage_tariff_snapshots: 'telemetry', usage_price_evidence: 'telemetry',
  usage_budget_targets: 'telemetry', usage_billing_reports: 'telemetry',
  usage_reporting_jobs: 'telemetry', usage_prompt_tasks: 'telemetry',
  usage_call_links: 'telemetry',
  usage_turn_attributions: 'telemetry', usage_turn_attributions_target_migration: 'telemetry', usage_turn_tasks: 'telemetry',
  usage_attribution_consumer_state: 'telemetry',
  usage_source_first_anchors: 'telemetry', usage_anchor_replay_cursors: 'telemetry',
  usage_legacy_override_consumer_state: 'telemetry', usage_task_mapping_coverage: 'telemetry',
});

// The owner injects its telemetry handle; this leaf never imports db.js.
function createUsageAccountingBindings(getDomainDb) {
  if (typeof getDomainDb !== 'function') throw new TypeError('domain accessor is required');
  const telemetryStore = () => createUsageStore(getDomainDb('telemetry'), { owner: 'ctm' });
  const recordUsageObservations = (list) => telemetryStore().recordObservations(list);
  const recordPricedUsageObservations = (input) => createAtomicUsageWriter(getDomainDb('telemetry'), { owner: 'ctm' }).recordPricedUsageObservations(input);
  const ensureUsageSchema = () => {
    const db = getDomainDb('telemetry');
    ensureUsageSchemaTables(db);
    require('@memda/shared/usage-reporting-schema').ensureUsageReportingSchema(db);
    return { ensured: true };
  };
  const readUsageObservations = (filters) => {
    const page = telemetryStore().listObservations(filters);
    if (!page.available || !reporting.getUsageAccountingCapabilities().reporting_available) return page;
    const evidence = reporting.readUsagePriceEvidence(page.observations.map((row) => row.id));
    const byId = new Map((evidence.evidence || []).map((row) => [row.observation_id, row]));
    return { ...page, observations: page.observations.map((row) => ({ ...row, price_estimate: byId.get(row.id) || null })) };
  };
  const summarizeUsageAccounting = (filters) => telemetryStore().readSummary(filters);
  const purgeUsageAccounting = (filters) => reporting.getUsageAccountingCapabilities().reporting_available ? reporting.purgeUsageReporting(filters) : telemetryStore().purge(filters);
  const reporting = createUsageOwnerReporting(() => getDomainDb('telemetry'), { owner: 'ctm' });

// Keep db.js plumbing declarative and tiny: only these closed write actions
// may cross into the DB owner, while reads remain ordinary routed calls.
const dbOwnerMutationActions = Object.freeze({
  recordUsageObservations,
  recordPricedUsageObservations,
  // Keep this action for the ingest owner too; normal database startup calls the
  // same owner-local ensure after the migration ladder so readonly usage detail
  // never depends on a scheduler tick.
  ensureUsageSchema,
  purgeUsageAccounting,
  ...Object.fromEntries(USAGE_REPORTING_MUTATIONS.map((name) => [name, reporting[name]])),
});
const dbExports = Object.freeze({
  recordUsageObservations,
  recordPricedUsageObservations,
  readUsageObservations,
  summarizeUsageAccounting,
  purgeUsageAccounting,
  ...reporting,
});

  return { dbOwnerMutationActions, dbExports, ensureUsageSchema };
}

module.exports = { createUsageAccountingBindings, USAGE_TABLE_DOMAINS };
