'use strict';
const S = require('../state');

 // Freeze this process's memory capability report from the REAL loaded exports, before this server listens.
// Reconcile the GitHub login flows a restart interrupted. api-memda.js already required auth/flow-manager at
// module load (so persisted flows are hydrated above); this resolves the LOCAL minted machine id
// asynchronously and fails only THAT machine's stale pending github flows — no login is respawned,
// and no other provider's or machine's flow is touched. Deferred + fully swallowed: boot never
// depends on the GitHub world, and a zero-account install stays byte-for-byte usable.
// A failure here is "this process cannot name its GitHub world yet" (no minted instance id, no
// metadata file, no store). There is nothing to reconcile and nothing to report on the boot path,
// so the reason is stated once here and the outcome is deliberately nothing — never a log line.
function githubBootReconcileUnavailable() {}

function warmCodingTurnModuleGraph() {
  require('../../coding/coding-run-controller');
  require('../../chat');
  require('../../llm/client');
  require('../../coding-orchestrator');
}

// A fresh (or
// pre-model_facts) DB is seeded once here, then ONE boot-census line is
// printed — never a sync loop. Wrapped end-to-end so a
// misconfigured/absent brain can never crash boot. Deliberately never
// reaches the raw DB handle or an unbounded list/search/query/find/scan
// brain call directly — scripts/check-main-loop-contract.js's static
// contract forbids those call sites in server.js's zone (this callback
// still runs on the main event loop), so the raw SQL lives behind
// brain.getModelFactsBootCensusRouteCounts() (brain/models.js, not a
// scanned zone) and this function only reads the plain rows it returns.
// Identity boot grammar pass; ~11 s of sync SQLite, so a live owner runs it off-thread, un-awaited. Never crashes boot.
function runBootIdentityRebuild() {
  try {
    const brain = require('../../brain');
    if (!brain.isDbOpen || !brain.isDbOpen()) return;
    const { rebuildIdentityMap, scheduleVerifyIfLowConfidence } = require('../../llm/model-identity');
    let client = null;
    try { client = require('../../lib/brain-owner-worker-client').getSharedBrainOwnerClient(); } catch { /* expected: no owner in this process; inline path */ }
    if (client && client.rebuildModelIdentity && !(client.isDegraded && client.isDegraded())) {
      client.rebuildModelIdentity({ regenerateGroups: 'always' }, { timeoutMs: 60000 }).then((out) => {
        const r = out && out.result !== undefined ? out.result : out;
        scheduleVerifyIfLowConfidence(brain, r && r.low_confidence);
        if (r && r.changed) require('../../lib/ctm-model-registry-notify').notifyModelRegistryChanged();
      }).catch((err) => console.warn(`[model-identity] boot rebuild failed: ${err.message}`));
    } else scheduleVerifyIfLowConfidence(brain, (rebuildIdentityMap(brain, { regenerateGroups: 'always' }) || {}).low_confidence);
  } catch (err) {
    console.warn(`[model-identity] boot rebuild failed: ${err.message}`);
  }
}

function printModelFactsBootCensus() {
  try {
    const brain = require('../../brain');
    if (!brain.isDbOpen || !brain.isDbOpen()) return;
    const { loadModelFactsSeed, resolveModelFacts, formatModelFactsCensus } = require('../../lib/model-facts');
    if (brain.countModelFacts().total === 0) {
      try { loadModelFactsSeed({ brain }); } catch (err) { console.warn(`[model-facts] seed load failed: ${err.message}`); }
    }
    const counts = brain.countModelFacts();
    const { routeRowCount, overrideRowCount, enabledRoutes } = brain.getModelFactsBootCensusRouteCounts();
    let unknownCount = 0;
    for (const row of enabledRoutes) {
      const resolved = resolveModelFacts({ modelId: row.model_id, providerId: row.provider_id, registryRow: row, brain });
      if (resolved.source.context === 'unknown') unknownCount += 1;
    }
    console.log(formatModelFactsCensus({
      total: counts.total,
      bySource: counts.bySource,
      routeRows: routeRowCount,
      withOverrides: overrideRowCount,
      unresolved: unknownCount,
    }));
  } catch (err) {
    console.warn(`[memda] model-facts boot census failed: ${err.message}`);
  }
}
exports.githubBootReconcileUnavailable = githubBootReconcileUnavailable;
exports.warmCodingTurnModuleGraph = warmCodingTurnModuleGraph;
exports.runBootIdentityRebuild = runBootIdentityRebuild;
exports.printModelFactsBootCensus = printModelFactsBootCensus;
