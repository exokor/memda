'use strict';

// The one home
// for model FACTS (context window, cost) — separate from model_registry's
// ROUTE rows, which get wiped by partial writers. This module owns:
//   - canonicalModelFactsId: the bare-id normalizer model_facts rows are
//     keyed by.
//   - resolveModelFacts / resolveCompactionWindow: read-only resolvers.
//     Route override > model_facts row > null (never a 200000 guess).
//   - syncModelFacts / mapLitellmEntry / foldLitellmCatalog: the LiteLLM
//     ingestion path (also reused by tools/regen-model-facts-seed.js).
//   - loadModelFactsSeed: seeds an empty model_facts table from the
//     checked-in golden at data/model-facts.seed.json.
//
// Nothing here writes to model_registry, starts a sync loop, or is wired
// into any reader yet — those are later steps. This module only creates the
// primitive.

const fs = require('node:fs');
const path = require('node:path');
const { scaleDecimal, canonicalRateNumber } = require('@memda/shared/usage-pricing');
// The one validator for conditional-context regimes (shared with CTM's resolver and the seed
// loader), so a producer-side collection means exactly what a consumer-side one means.
const { boundedPricingTiers } = require('@memda/shared/model-pricing');

// The pure, brain-free canonicalizer +
// dated-suffix retry + override->fact->null precedence now live in
// model-facts-core.js (zero requires of brain/* or this module), shared
// with brain/models.js and brain/migrations.js's former hand-rolled
// duplicates. This module still owns everything that actually touches
// brain (the lazy require('../brain'), the LiteLLM ingestion path, and the
// seed loader).
const modelFactsCore = require('./model-facts-core');

// The literal itself now lives in model-facts-core.js (a zero-deps
// leaf) so a caller that only needs the floor value, not this module's
// full brain-touching surface, can require the core without risking a
// module-graph cycle. Re-exported here unchanged for every existing caller.
const { FLOOR_CONTEXT_WINDOW } = modelFactsCore;
const LITELLM_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const LITELLM_FETCH_TIMEOUT_MS = 30000;
const DEFAULT_SEED_PATH = path.join(__dirname, '..', 'data', 'model-facts.seed.json');

// Vendor names LiteLLM's `litellm_provider` field can positively identify,
// mirrored from the now-deleted pricing-sync skill's PROVIDER_MAP — this is
// a copy, not an import, so this module has no dependency on that skill.
const LITELLM_PROVIDER_MAP = {
  openai: 'openai',
  anthropic: 'anthropic',
  'vertex_ai-anthropic_models': 'anthropic',
  'vertex_ai-language-models': 'google',
  gemini: 'google',
  vertex_ai: 'google',
  ollama: 'ollama',
  ollama_chat: 'ollama',
  deepseek: 'deepseek',
};

function numOrNull(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// Per-token USD -> per-million USD as an exact decimal digit shift (never
// `n * 1e6`, which turns 2e-7 into 0.19999999999999998). A non-numeric
// LiteLLM value is "no price".
function costPerMillionOrNull(perTokenCost) {
  if (perTokenCost == null || perTokenCost === '') return null;
  try {
    return canonicalRateNumber(scaleDecimal(perTokenCost, 6));
  } catch (_) { /* expected: non-numeric or negative LiteLLM price means no price */
    return null;
  }
}

// LiteLLM publishes a
// conditional CONTEXT rate regime as `<rate>_above_<N>k_tokens` — the request is
// billed at the higher rate once inclusive input exceeds N*1000 tokens. Only the
// plain suffix is a context tier: `..._above_272k_tokens_flex` / `_priority` /
// `_batches` / `_ultrafast` are different SERVICE tiers, not context regimes, and
// the map below must not fold one into the other. Anchoring the regex on the
// exact field names (rather than matching a prefix) is what keeps that true.
const TIER_FIELD_RE = /^(input_cost_per_token|output_cost_per_token|cache_read_input_token_cost|cache_creation_input_token_cost)_above_(\d+)k_tokens$/;
const TIER_FIELD_RATE_KEY = {
  input_cost_per_token: 'cost_per_1m_input',
  output_cost_per_token: 'cost_per_1m_output',
  cache_read_input_token_cost: 'cost_per_1m_cache_read',
  cache_creation_input_token_cost: 'cost_per_1m_cache_write',
};

// Every context regime the raw LiteLLM entry actually publishes, or undefined when it
// publishes none (in which case the row keeps its legacy flat shape exactly). Rate
// values are canonical decimal STRINGS (the same representation the pricing-row
// projection and the tariff snapshot use) so no float round-trip can move a rate;
// the threshold is the integer token count parsed from the field suffix itself.
//
// Three outcomes, mirroring packages/shared/model-pricing.js's boundedPricingTiers:
//   undefined -> the entry publishes no above-threshold field (or only null ones, which
//                mean "not published" and fall through exactly as before this feature).
//   Array     -> all published regimes are valid, sanitized, and within the ceiling.
//   null      -> a RECOGNIZED above-threshold field is published with a value we cannot
//                convert (or an unusable threshold). Then the whole entry is malformed
//                conditional data, and mapLitellmEntry rejects it: publishing the flat
//                rates instead would be a confident short-context price for a model
//                whose long-context rates are unreadable.
function pricingTiersFor(entry) {
  const byThreshold = new Map();
  for (const [key, value] of Object.entries(entry && typeof entry === 'object' ? entry : {})) {
    const match = TIER_FIELD_RE.exec(key);
    if (!match) continue;
    if (value == null) continue; // unpublished for this source: no regime, no rejection
    const threshold = Number(match[2]) * 1000;
    const rate = Number.isSafeInteger(threshold) && threshold > 0 ? costPerMillionOrNull(value) : null;
    if (rate == null) return null; // recognized + published + unreadable
    let tier = byThreshold.get(threshold);
    if (!tier) {
      tier = { input_tokens_gt: threshold };
      byThreshold.set(threshold, tier);
    }
    tier[TIER_FIELD_RATE_KEY[match[1]]] = String(rate);
  }
  if (byThreshold.size === 0) return undefined;
  return boundedPricingTiers(Array.from(byThreshold.values()));
}

// Re-exported from model-facts-core.js (see the module-level comment
// above) -- kept as named bindings here so every existing caller of
// `require('./model-facts').canonicalModelFactsId` (and `_stripOnePrefix`,
// used only by this file's own tests) keeps working unchanged.
const { canonicalModelFactsId, _stripOnePrefix } = modelFactsCore;

function _vendorForBareId(canonicalId) {
  if (/^claude-/.test(canonicalId)) return 'anthropic';
  if (/^(gpt-|o1|o3|o4)/.test(canonicalId)) return 'openai';
  if (/^gemini-/.test(canonicalId)) return 'google';
  if (/^deepseek-/.test(canonicalId)) return 'deepseek';
  if (/^kimi-/.test(canonicalId)) return 'moonshot';
  if (/^glm-/.test(canonicalId)) return 'zai';
  return '';
}

// LiteLLM's `litellm_provider` field does not carry a distinct value for
// moonshot/zai (kimi-*/glm-* keys currently come through generic gateway
// providers like 'volcengine' or 'bedrock') so those two vendors are
// recovered from the bare-id prefix instead. Everything else prefers the
// litellm_provider mapping when it resolves.
function _vendorFor(canonicalId, litellmProvider) {
  return LITELLM_PROVIDER_MAP[litellmProvider] || _vendorForBareId(canonicalId) || '';
}

function mapLitellmEntry(key, entry = {}) {
  const rawKey = String(key || '');
  const canonical = canonicalModelFactsId(rawKey);
  if (!canonical) return null;
  const isBare = rawKey.trim().toLowerCase() === canonical;
  const row = {
    model_id: canonical,
    vendor: _vendorFor(canonical, entry.litellm_provider),
    context_window: numOrNull(entry.max_input_tokens ?? entry.max_tokens),
    max_output_tokens: numOrNull(entry.max_output_tokens),
    cost_per_1m_input: costPerMillionOrNull(entry.input_cost_per_token),
    cost_per_1m_output: costPerMillionOrNull(entry.output_cost_per_token),
    cost_per_1m_cache_read: costPerMillionOrNull(entry.cache_read_input_token_cost),
    cost_per_1m_cache_write: costPerMillionOrNull(entry.cache_creation_input_token_cost),
    source_key: rawKey,
    _isBare: isBare,
  };
  // Optional and omitted entirely when the source publishes no context tiers, so a
  // row that has none is byte-for-byte the row this function always returned.
  const pricingTiers = pricingTiersFor(entry);
  if (pricingTiers === null) return null; // malformed conditional data: publish nothing for this model
  if (pricingTiers) row.pricing_tiers = pricingTiers;
  return row;
}

// Folds every LiteLLM catalog key down to one row per canonical model_id.
// When both a bare key (e.g. "gpt-4o") and a prefixed alias of the same
// canonical id (e.g. "azure/gpt-4o") exist, the bare key wins — its
// source_key is recorded, not the prefixed one. Otherwise the first key
// encountered (LiteLLM's own JSON key order) wins, which is deterministic.
function foldLitellmCatalog(catalog = {}) {
  const byId = new Map();
  for (const [key, entry] of Object.entries(catalog || {})) {
    if (key === 'sample_spec') continue;
    if (!entry || typeof entry !== 'object') continue;
    const row = mapLitellmEntry(key, entry);
    if (!row) continue;
    const existing = byId.get(row.model_id);
    if (!existing) {
      byId.set(row.model_id, row);
    } else if (row._isBare && !existing._isBare) {
      byId.set(row.model_id, row);
    }
  }
  return Array.from(byId.values()).map(({ _isBare, ...rest }) => rest);
}

function _lookupOverrideRow({ modelId, providerId, registryRow, brain }) {
  if (registryRow) return registryRow;
  if (!providerId || modelId == null) return null;
  try {
    return brain.getModelRegistryEntry(`${providerId}:${modelId}`) || null;
  } catch {
    return null; // expected: a defensive read; a lookup failure must not crash the resolver
  }
}

// Read-only. Precedence per field: (1) a route override (the given
// registryRow, else one looked up via providerId+modelId) non-null
// max_context_tokens/cost column; (2) a model_facts row for the canonical
// id (retrying once with a trailing -YYYYMMDD stripped); (3) null. Never
// returns FLOOR_CONTEXT_WINDOW as a guess — that only happens one layer up,
// in resolveCompactionWindow. The pure precedence merge itself lives in
// model-facts-core.js's resolveFactsCore -- this
// function only supplies the brain-backed reads (override row lookup,
// getFactRow) that core has no brain requires to perform itself.
function resolveModelFacts({ modelId, providerId, registryRow, brain: brainArg } = {}) {
  const brain = brainArg || require('../brain'); // lazy: avoid a require-cycle at module load (brain.js is a known cycle hotspot)
  const overrideRow = _lookupOverrideRow({ modelId, providerId, registryRow, brain });
  const result = modelFactsCore.resolveFactsCore({
    modelId,
    overrideRow,
    getFactRow: (id) => brain.getModelFacts(id),
  });
  const { factRow, ...rest } = result;
  return rest;
}

// tokens is always > 0. explicit contextWindow > 0 wins outright (verified,
// source 'explicit'); otherwise falls through to resolveModelFacts; otherwise
// FLOOR_CONTEXT_WINDOW, unverified, source 'floor'.
function resolveCompactionWindow({ modelId, providerId, contextWindow, brain } = {}) {
  const explicit = numOrNull(contextWindow);
  if (explicit != null && explicit > 0) {
    return { tokens: explicit, verified: true, source: 'explicit' };
  }
  const facts = resolveModelFacts({ modelId, providerId, brain });
  if (facts.contextWindow != null && facts.contextWindow > 0) {
    return { tokens: facts.contextWindow, verified: true, source: facts.source.context };
  }
  return { tokens: FLOOR_CONTEXT_WINDOW, verified: false, source: 'floor' };
}

function _hasAnyFact(row) {
  return row.context_window != null || row.max_output_tokens != null
    || row.cost_per_1m_input != null || row.cost_per_1m_output != null
    || row.cost_per_1m_cache_read != null || row.cost_per_1m_cache_write != null;
}

// Fetches the LiteLLM catalog and upserts every usable row with
// source='litellm'. The 'manual'-never-overwritten-by-litellm and
// 'provider-api' context-window-outranks-litellm rules are enforced at the
// SQL layer (brain/models.js's upsertModelFacts ON CONFLICT clause) so they
// hold no matter who calls it. Never touches model_registry. Idempotent.
async function syncModelFacts({ fetchFn = globalThis.fetch, now = new Date().toISOString(), url = LITELLM_URL } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LITELLM_FETCH_TIMEOUT_MS);
  let catalog;
  try {
    const res = await fetchFn(url, { signal: controller.signal });
    if (!res || !res.ok) throw new Error(`LiteLLM fetch failed: HTTP ${res && res.status}`);
    catalog = await res.json();
  } finally {
    clearTimeout(timer);
  }

  const rows = foldLitellmCatalog(catalog);
  const brain = require('../brain');
  const { brainWrite } = require('../loops/brain-write');
  const existingById = new Map((brain.listModelFacts ? brain.listModelFacts() : []).map((r) => [r.model_id, r]));

  let upserted = 0;
  let unchanged = 0;
  let skipped = 0;
  let errors = 0;
  for (const row of rows) {
    if (!_hasAnyFact(row)) { skipped++; continue; }
    const existing = existingById.get(row.model_id);
    // syncModelFacts only ever writes source:'litellm'
    // (never 'manual'), and brain/models.js's upsertModelFacts ON CONFLICT guard
    // fully suppresses EVERY column of an existing 'manual' row against an
    // incoming non-manual write (vendor, context_window, costs, source,
    // source_key, fetched_at — all of them). Counting that as "upserted" was
    // dishonest telemetry: the DB row never actually changed. Short-circuit here
    // instead of discovering it after a wasted write.
    if (existing && existing.source === 'manual') { unchanged++; continue; }
    const identical = existing
      && existing.vendor === row.vendor
      && existing.context_window === row.context_window
      && existing.max_output_tokens === row.max_output_tokens
      && canonicalRateNumber(existing.cost_per_1m_input) === row.cost_per_1m_input
      && canonicalRateNumber(existing.cost_per_1m_output) === row.cost_per_1m_output
      && canonicalRateNumber(existing.cost_per_1m_cache_read) === row.cost_per_1m_cache_read
      && canonicalRateNumber(existing.cost_per_1m_cache_write) === row.cost_per_1m_cache_write;
    if (identical) { unchanged++; continue; }
    try {
      await brainWrite('upsertModelFacts', {
        model_id: row.model_id,
        vendor: row.vendor,
        context_window: row.context_window,
        max_output_tokens: row.max_output_tokens,
        cost_per_1m_input: row.cost_per_1m_input,
        cost_per_1m_output: row.cost_per_1m_output,
        cost_per_1m_cache_read: row.cost_per_1m_cache_read,
        cost_per_1m_cache_write: row.cost_per_1m_cache_write,
        source: 'litellm',
        source_key: row.source_key,
        fetched_at: now,
      });
      upserted++;
    } catch (err) {
      errors++; // REPORT via the returned tally — one bad row must not abort the whole sync
    }
  }
  if (upserted) require('./ctm-model-registry-notify').notifyModelRegistryChanged();
  return { fetched: Object.keys(catalog || {}).length, upserted, unchanged, skipped, errors };
}

// Seeds an empty (or partially-seeded) model_facts table from the checked-in
// golden. INSERT OR IGNORE: existing rows always win, regardless of source —
// this is a floor, never an overwrite. Called by boot (server.js's
// printModelFactsBootCensus) when countModelFacts().total === 0. Migration 64
// and its boot-time `ensures` counterpart use their own copy of this same
// logic in brain/migrations.js (ensureModelFactsSeeded) instead of calling
// this function — brain.js/migrations.js requiring this module back would
// close a real module-graph cycle (this module requires ../brain lazily)
// that dependency-lint's cycle ceiling (0) correctly refuses. Keep the two
// copies in lockstep if this logic ever changes.
function loadModelFactsSeed({ brain: brainArg, path: pathArg } = {}) {
  const brain = brainArg || require('../brain');
  const seedPath = pathArg || DEFAULT_SEED_PATH;
  const raw = fs.readFileSync(seedPath, 'utf8');
  const rows = JSON.parse(raw);
  const now = new Date().toISOString();
  let inserted = 0;
  const db = brain.getDb();
  const insert = db.prepare(`
    INSERT OR IGNORE INTO model_facts
      (model_id, vendor, context_window, max_output_tokens, cost_per_1m_input, cost_per_1m_output, cost_per_1m_cache_read, cost_per_1m_cache_write, source, source_key, fetched_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'seed', ?, ?, datetime('now'))
  `);
  for (const row of rows) {
    const result = insert.run(
      row.model_id,
      row.vendor || '',
      row.context_window ?? null,
      row.max_output_tokens ?? null,
      row.cost_per_1m_input ?? null,
      row.cost_per_1m_output ?? null,
      row.cost_per_1m_cache_read ?? null,
      row.cost_per_1m_cache_write ?? null,
      row.source_key || row.model_id,
      now,
    );
    if (result.changes > 0) inserted += 1;
  }
  return { total: rows.length, inserted };
}

// The one place that writes the model_facts_sync:last_success_at /
// last_error kv pair, shared by the scheduler job (agent.js's onResult/
// onError) and the manual-trigger route (http/model-admin.js's
// POST /api/models/facts/sync) so both report through the same kv keys with
// the same success/error semantics. brainApi is whatever object exposes
// getKv/setKv (brain.js itself, or the http route's brainApi) — this
// function is deliberately DB-shape-agnostic, not a new brain require.
function recordModelFactsSyncOutcome(brainApi, { ok, error, now = new Date().toISOString() } = {}) {
  if (!brainApi || typeof brainApi.setKv !== 'function') return;
  try {
    if (ok) {
      brainApi.setKv('model_facts_sync:last_success_at', now);
      brainApi.setKv('model_facts_sync:last_error', '');
    } else {
      brainApi.setKv('model_facts_sync:last_error', String((error && error.message) || error || 'unknown error'));
    }
  } catch {
    // expected: kv is best-effort telemetry — a write failure must not mask the sync's own result
  }
}

// Pure formatter extracted out of server.js's
// printModelFactsBootCensus, which used to build this line inline with a
// template literal -- pulling it out here makes the exact wording testable
// without booting a brain DB (mirrors packages/ctm/lib/ctx-window-census.js's
// formatCtxWindowCensus right next to its own tallyCtxWindowCensus).
//
// @param {{ total?: number, bySource?: Record<string, number>, routeRows?: number,
//   withOverrides?: number, unresolved?: number }} census
// @returns {string}
function formatModelFactsCensus(census) {
  const c = census && typeof census === 'object' ? census : {};
  const bySource = c.bySource && typeof c.bySource === 'object' ? c.bySource : {};
  const total = Number(c.total) || 0;
  const seed = Number(bySource.seed) || 0;
  const litellm = Number(bySource.litellm) || 0;
  const providerApi = Number(bySource['provider-api']) || 0;
  const manual = Number(bySource.manual) || 0;
  const routeRows = Number(c.routeRows) || 0;
  const withOverrides = Number(c.withOverrides) || 0;
  const unresolved = Number(c.unresolved) || 0;
  return `[model-facts] ${total} facts (seed ${seed}, litellm ${litellm}, provider-api ${providerApi}, manual ${manual}) `
    + `· ${routeRows} route rows · ${withOverrides} with overrides · ${unresolved} enabled routes whose model has no fact`;
}

module.exports = {
  canonicalModelFactsId,
  resolveModelFacts,
  resolveCompactionWindow,
  syncModelFacts,
  loadModelFactsSeed,
  recordModelFactsSyncOutcome,
  formatModelFactsCensus,
  FLOOR_CONTEXT_WINDOW,
  LITELLM_URL,
  // Exported for the seed regen script (tools/regen-model-facts-seed.js) and
  // for direct unit testing — not part of the reader contract above.
  mapLitellmEntry,
  foldLitellmCatalog,
  DEFAULT_SEED_PATH,
};
