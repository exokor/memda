#!/usr/bin/env node
'use strict';

// Replaces the
// old pricing-sync skill in place. That skill wrote LiteLLM facts straight
// INTO model_registry ROUTE rows (and its Phase 2 minted new route rows from
// bare catalog keys — a mechanism that can orphan route rows for catalog-key
// models; a one-shot migration repaired them). This skill does neither:
// it only ever calls packages/agent/lib/model-facts.js's syncModelFacts(), which
// writes exclusively to model_facts (see that module's own header comment
// for the resolver precedence). It never touches model_registry.
const path = require('path');

const { syncModelFacts, recordModelFactsSyncOutcome } = require(
  path.resolve(__dirname, '..', '..', '..', 'lib', 'model-facts'),
);
const brain = require(path.resolve(__dirname, '..', '..', '..', 'brain'));

async function syncModelFactsSkill() {
  console.log('[model-facts-sync] Fetching LiteLLM model facts...');
  const result = await syncModelFacts();
  console.log(
    `[model-facts-sync] Done: fetched=${result.fetched} upserted=${result.upserted} ` +
    `unchanged=${result.unchanged} skipped=${result.skipped} errors=${result.errors}`
  );
  return result;
}

// Entry point — called by skill-planner. The scheduler job (agent.js) and
// the manual-trigger route (http/model-admin.js's POST /api/models/facts/
// sync) both call lib/model-facts.js's syncModelFacts() through their own
// wiring and share recordModelFactsSyncOutcome for the
// model_facts_sync:last_success_at/last_error kv pair — this CLI-mode
// branch (a standalone `node run.js`) is the one caller that has no other
// wrapper recording the outcome for it, so it records its own.
if (require.main === module) {
  brain.ensureDb();
  syncModelFactsSkill()
    .then((result) => {
      recordModelFactsSyncOutcome(brain, { ok: true });
      return result;
    })
    .then(() => process.exit(0))
    .catch((e) => {
      recordModelFactsSyncOutcome(brain, { ok: false, error: e });
      console.error(`[model-facts-sync] Fatal: ${e.message}`);
      process.exit(1);
    });
} else {
  module.exports = {
    run: syncModelFactsSkill,
    syncModelFacts: syncModelFactsSkill,
  };
}
