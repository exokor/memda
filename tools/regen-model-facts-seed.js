#!/usr/bin/env node
'use strict';

// Regenerates
// packages/agent/data/model-facts.seed.json, the checked-in floor model_facts is
// seeded from on an empty/fresh install (migration 64's own backfill from
// model_registry, and boot's "seed if empty" — see packages/agent/lib/model-facts.js
// and packages/agent/server.js). Fetches the live LiteLLM catalog over the network;
// if that fetch fails, this script reports the failure and exits non-zero —
// it never hand-writes or fabricates rows.
//
//   node tools/regen-model-facts-seed.js
//
// Uses the SAME mapping (mapLitellmEntry/foldLitellmCatalog) syncModelFacts
// uses at runtime, so the seed and the live sync path can never drift on
// what a LiteLLM key maps to.

const fs = require('node:fs');
const path = require('node:path');

const { foldLitellmCatalog, LITELLM_URL, DEFAULT_SEED_PATH } = require(
  path.join(__dirname, '..', 'packages', 'agent', 'lib', 'model-facts')
);

const LITELLM_FETCH_TIMEOUT_MS = 30000;

// Kept vendors + bare-id-prefix allowance mirrors the seed
// gate list — a row is worth checking in only if it is either from a vendor
// this module can positively identify, or its bare canonical id is
// unambiguously one of our supported model families even when LiteLLM
// couldn't identify the vendor (kimi-/glm- — see _vendorForBareId).
const KEPT_VENDORS = new Set(['anthropic', 'openai', 'google', 'deepseek', 'moonshot', 'zai', 'ollama']);
const KEPT_BARE_ID_PREFIXES = /^(claude-|gpt-|o1|o3|o4|gemini-|deepseek-|kimi-|glm-)/;

function keepForSeed(row) {
  if (KEPT_VENDORS.has(row.vendor)) return true;
  return KEPT_BARE_ID_PREFIXES.test(row.model_id);
}

async function main() {
  console.log(`[regen-model-facts-seed] fetching ${LITELLM_URL} ...`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LITELLM_FETCH_TIMEOUT_MS);
  let catalog;
  try {
    const res = await fetch(LITELLM_URL, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    catalog = await res.json();
  } finally {
    clearTimeout(timer);
  }

  const rows = foldLitellmCatalog(catalog)
    .filter(keepForSeed)
    .map(({ model_id, vendor, context_window, max_output_tokens, cost_per_1m_input, cost_per_1m_output, cost_per_1m_cache_read, cost_per_1m_cache_write, source_key, pricing_tiers }) => ({
      model_id, vendor, context_window, max_output_tokens,
      cost_per_1m_input, cost_per_1m_output, cost_per_1m_cache_read, cost_per_1m_cache_write,
      source_key,
      // The raw catalog's optional conditional-context tiers are part of
      // the fact, so the seed must carry them through unchanged. `undefined` (the
      // overwhelming majority of rows) is dropped by JSON.stringify, so a row with no
      // tiers keeps the exact legacy shape.
      pricing_tiers,
    }))
    .sort((a, b) => a.model_id.localeCompare(b.model_id));

  fs.writeFileSync(DEFAULT_SEED_PATH, JSON.stringify(rows, null, 2) + '\n');
  console.log(`[regen-model-facts-seed] wrote ${rows.length} row(s) to ${path.relative(process.cwd(), DEFAULT_SEED_PATH)}`);
}

main().catch((err) => {
  console.error(`[regen-model-facts-seed] failed: ${err.message}`);
  process.exit(1);
});
