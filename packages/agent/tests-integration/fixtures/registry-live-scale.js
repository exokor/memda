'use strict';

// Test fixture: a deterministic
// live-scale seed of the Memda model catalog for tests-integration only.
//
// A representative large catalog: 42 providers (11 direct, 3 `portkey_gateway`
// providers holding no rows, 14 Portkey "integration" providers per gateway x 2
// gateways), 4,877 registry rows of which 4,019 are enabled, ~2,277 model_facts
// rows, ~739 identities. Everything below is derived arithmetically from those
// numbers (no Math.random, no clock) so a re-run always measures the same bytes.
//
// The census numbers live in REGISTRY_LIVE_SCALE_CENSUS; seedRegistryLiveScale
// reproduces them exactly at `gateways: 2` and scales per-gateway for other
// values (11 direct + 3 gateway providers + 14 integrations per gateway).

const { canonicalModelFactsId } = require('../../lib/model-facts-core');

const REGISTRY_LIVE_SCALE_CENSUS = Object.freeze({
  censusDate: '2026-09-30',
  providers: 42,
  directProviders: 11,
  gatewayProviders: 3,
  integrationsPerGateway: 14,
  gateways: 2,
  rows: 4877,
  enabledRows: 4019,
  directRows: 305,
  directEnabledRows: 282,
  rowsPerGateway: 2286,
  enabledRowsPerGateway: 1868.5,
  // Per-integration row counts for ONE gateway (live), in provider order.
  integrationRowCounts: Object.freeze([47, 49, 322, 322, 116, 58, 171, 130, 94, 239, 238, 7, 227, 265]),
  integrationTypes: Object.freeze([
    'anthropic', 'anthropic', 'bedrock', 'bedrock', 'fireworks-ai', 'fireworks-ai', 'vertex-ai', 'vertex-ai',
    'modal', 'openai', 'openai', 'openrouter', 'vertex-ai', 'vertex-ai',
  ]),
  factsRows: 2277,
  identities: 739,
  enabledIdentities: 584,
  distinctEnabledModelIds: 1000,
  meanPublicRowBytes: 619,
  mappedRowFraction: 0.91,
  // Resolved response (after resolveModelFacts) non-null rates, over enabled rows.
  resolvedRates: Object.freeze({
    costInput: 0.59, costOutput: 0.59, costCacheRead: 0.31, costCacheWrite: 0.22, contextWindow: 0.44,
  }),
  // Registry-column length statistics (live).
  meanIdLength: 66,
  meanProviderIdLength: 38,
  meanModelIdLength: 27,
  displayNameEqualsModelIdFraction: 0.84,
  meanDistinctDisplayNameLength: 24,
});

const POOL_SIZE = 1000; // distinct enabled model ids (census: ~1,000)
const RETIRED_POOL_SIZE = 600; // model ids that only ever appear on disabled rows
const ENABLED_IDENTITY_COUNT = 594; // the stride walk misses a few pool models, so ~584 identities land on enabled rows
const RETIRED_IDENTITY_COUNT = 155; // ~584 + 155 = 739 identities overall
const FIXED_TIME = '2026-09-30T00:00:00.000Z';
const IDENTITY_DISPLAY_LEN = 22;
const DISTINCT_DISPLAY_LEN = 24;
const PHI = 0.6180339887498949;

// model_id LENGTH buckets (same census as identity-live-scale.js), scaled to
// the pool size and spread across pool positions by a coprime stride.
const MODEL_ID_LENGTH_BUCKETS = [
  { count: 162, lo: 4, hi: 9 },
  { count: 948, lo: 10, hi: 19 },
  { count: 1380, lo: 20, hi: 29 },
  { count: 947, lo: 30, hi: 39 },
  { count: 440, lo: 40, hi: 49 },
  { count: 73, lo: 50, hi: 59 },
  { count: 14, lo: 60, hi: 73 },
];
const MODEL_PREFIXES = [
  'claude-sonnet', 'gpt', 'glm', 'qwen3', 'accounts/fireworks/models/llama', 'gemini', 'deepseek-v',
  'kimi-k', 'anthropic.claude', 'mistral-large', 'us.meta.llama', 'grok',
];
const MAKERS = ['anthropic', 'zai', 'openai', 'alibaba', 'deepseek', 'moonshot', 'google', 'mistral', 'xai', 'amazon', 'cohere', 'ai21'];
const CAPABILITY_SETS = [
  '["chat","tools","vision"]', '["chat","tools"]', '["chat","tools","vision"]',
  '["chat","tools"]', '["chat"]', '["chat","tools","json"]',
];
const DIRECT_PROVIDERS = [
  ['anthropic', 'anthropic'], ['openai', 'openai'], ['google', 'google'], ['deepseek', 'deepseek'], ['ollama', 'ollama'],
  ['mlx', 'mlx'], ['xai', 'xai'], ['mistral', 'mistral'], ['groq', 'groq'], ['openrouter', 'openrouter'], ['zai', 'zai'],
];
const STRIDES = [3, 7, 9, 11, 13, 17, 19, 21, 23, 27]; // all coprime to POOL_SIZE

function frac(n, salt = 0) {
  return ((n + 1) * PHI + salt * 0.7548776662466927) % 1;
}

function padTo(base, len, seed) {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let out = base;
  let i = seed;
  while (out.length < len) { out += chars[i % chars.length]; i += 7; }
  return out;
}

// One length per pool position: bucket proportions preserved, positions
// spread by a stride coprime to the pool size so a stride walk sees all lengths.
function buildLengths(size) {
  const total = MODEL_ID_LENGTH_BUCKETS.reduce((sum, b) => sum + b.count, 0);
  const sorted = [];
  for (const bucket of MODEL_ID_LENGTH_BUCKETS) {
    const n = Math.round((bucket.count * size) / total);
    const span = bucket.hi - bucket.lo + 1;
    for (let i = 0; i < n; i += 1) sorted.push(bucket.lo + (i % span));
  }
  while (sorted.length < size) sorted.push(20);
  sorted.length = size;
  const lengths = new Array(size);
  for (let p = 0; p < size; p += 1) lengths[(p * 397) % size] = sorted[p];
  return lengths;
}

// Unique-by-construction: the last 4 chars are `-` + a 3-char base36 token,
// so two pool indexes can never collide whatever the target length is.
function modelIdFor(index, length) {
  const token = index.toString(36).padStart(3, '0');
  const prefix = MODEL_PREFIXES[index % MODEL_PREFIXES.length];
  const head = padTo(prefix, Math.max(0, length - 4), index).slice(0, Math.max(0, length - 4));
  return `${head}-${token}`;
}

function identityFor(index) {
  const maker = MAKERS[index % MAKERS.length];
  const version = `${1 + (index % 9)}.${index % 10}`;
  return {
    identityId: `${maker}/fam${index}-${version}`,
    maker,
    family: `fam${index}`,
    version,
    displayName: padTo(`${maker} fam${index} ${version}`, IDENTITY_DISPLAY_LEN, index).slice(0, IDENTITY_DISPLAY_LEN),
  };
}

// Largest-remainder split of `total` across weights (deterministic).
function allocate(total, weights) {
  const sum = weights.reduce((a, b) => a + b, 0);
  const raw = weights.map((w) => (w * total) / sum);
  const out = raw.map(Math.floor);
  let left = total - out.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => ({ i, rem: r - Math.floor(r) })).sort((a, b) => b.rem - a.rem || a.i - b.i);
  for (let k = 0; left > 0; k = (k + 1) % order.length) {
    const j = order[k].i;
    if (out[j] < weights[j]) { out[j] += 1; left -= 1; }
  }
  return out;
}

function planProviders(gateways) {
  const providers = [];
  // 11 direct providers: 305 rows / 282 enabled (27|28 rows each; 25|26 enabled).
  DIRECT_PROVIDERS.forEach(([slug, type], i) => {
    providers.push({
      id: `${slug}-direct-default`,
      name: `${slug} direct`,
      type,
      kind: 'direct',
      rows: i < 8 ? 28 : 27,
      enabledRows: i < 7 ? 26 : 25,
      baseUrl: `https://api.${slug}.example.com/v1`,
    });
  });
  const census = REGISTRY_LIVE_SCALE_CENSUS;
  for (let gw = 0; gw < 3; gw += 1) {
    providers.push({
      id: `portkey-gateway-${gw + 1}`, name: `Portkey gateway ${gw + 1}`, type: 'portkey_gateway', kind: 'gateway',
      rows: 0, enabledRows: 0, baseUrl: 'https://api.portkey.example.com/v1',
    });
  }
  for (let gw = 0; gw < gateways; gw += 1) {
    // 2,286 rows per gateway: the live 2,285 plus one leftover on the first integration.
    const counts = census.integrationRowCounts.map((n, i) => (i === 0 ? n + 1 : n));
    const enabledTotal = gw % 2 === 0 ? 1868 : 1869; // 1,868.5 average
    const enabled = allocate(enabledTotal, counts);
    counts.forEach((rows, i) => {
      const vendor = census.integrationTypes[i];
      const hex = ((gw * 14 + i + 1) * 2654435761 % 0xffffff).toString(16).padStart(6, '0');
      const id = padTo(`pk-int-${vendor.replace(/[^a-z]/g, '')}-${hex}`, 37 + ((gw * 14 + i) % 5), gw * 14 + i);
      providers.push({
        id, name: `Portkey ${vendor} ${gw + 1}-${i + 1}`, type: vendor, kind: 'integration',
        rows, enabledRows: enabled[i], baseUrl: 'https://api.portkey.example.com/v1', gatewayIndex: gw,
      });
    });
  }
  return providers;
}

function buildRowPlan(providers) {
  const lengths = buildLengths(POOL_SIZE);
  const retiredLengths = buildLengths(RETIRED_POOL_SIZE);
  const rows = [];
  let walk = 0;
  for (const provider of providers) {
    if (provider.rows === 0) continue;
    const stride = STRIDES[walk % STRIDES.length];
    const offset = (walk * 137) % POOL_SIZE;
    const retiredStride = STRIDES[(walk + 3) % STRIDES.length];
    const retiredOffset = (walk * 71) % RETIRED_POOL_SIZE;
    for (let k = 0; k < provider.rows; k += 1) {
      const enabled = k < provider.enabledRows;
      let poolIndex; let modelId; let identityIndex;
      if (enabled) {
        poolIndex = (offset + k * stride) % POOL_SIZE;
        modelId = modelIdFor(poolIndex, lengths[poolIndex]);
        identityIndex = poolIndex % ENABLED_IDENTITY_COUNT;
      } else {
        const j = k - provider.enabledRows;
        const retiredIndex = (retiredOffset + j * retiredStride) % RETIRED_POOL_SIZE;
        poolIndex = POOL_SIZE + retiredIndex;
        modelId = modelIdFor(poolIndex, retiredLengths[retiredIndex]);
        identityIndex = ENABLED_IDENTITY_COUNT + (retiredIndex % RETIRED_IDENTITY_COUNT);
      }
      const seq = rows.length;
      rows.push({
        id: `${provider.id}:${modelId}`,
        providerId: provider.id,
        modelId,
        poolIndex,
        enabled,
        identityIndex,
        mapped: Math.floor(frac(seq, 3) * 100) >= 9, // ~91% of rows carry an identity map row
        displayName: frac(seq, 5) < 0.84 ? modelId : padTo(`Display ${seq} `, DISTINCT_DISPLAY_LEN, seq).slice(0, DISTINCT_DISPLAY_LEN),
        capabilities: frac(seq, 7) < 0.02 ? '[]' : CAPABILITY_SETS[(poolIndex * 5) % CAPABILITY_SETS.length],
        source: provider.kind === 'integration' ? 'portkey' : 'litellm',
        gatewayType: provider.kind === 'integration' ? 'portkey' : null,
      });
    }
    walk += 1;
  }
  return rows;
}

// Per-model fact values, by pool index (deterministic, nested so a model with a
// cache price always has an input price): input/output 59%, cache read 31%,
// cache write 22%, context window 44%.
function factFor(poolIndex) {
  const u = frac(poolIndex, 11);
  const w = frac(poolIndex, 13);
  const price = (base) => Math.round((base + (poolIndex % 17) * base * 0.35) * 1000) / 1000;
  const fact = {
    context_window: w < 0.44 ? 32768 * (1 + (poolIndex % 8)) : null,
    max_output_tokens: w < 0.44 ? 8192 : null,
    cost_per_1m_input: u < 0.59 ? price(0.25) : null,
    cost_per_1m_output: u < 0.59 ? price(1.25) : null,
    cost_per_1m_cache_read: u < 0.31 ? price(0.03) : null,
    cost_per_1m_cache_write: u < 0.22 ? price(0.3) : null,
  };
  return Object.values(fact).some((v) => v != null) ? fact : null;
}

/**
 * Seeds an already-migrated brain DB with the live-scale model catalog.
 * Returns { providerCount, rowCount, enabledRowCount, factsCount }.
 */
function seedRegistryLiveScale(db, { gateways = 2 } = {}) {
  const providers = planProviders(gateways);
  const rows = buildRowPlan(providers);

  const insertProvider = db.prepare(`
    INSERT INTO model_providers (id, name, type, base_url, api_key_encrypted, custom_headers, auth_method, enabled, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'api_key', 1, ?, ?)
  `);
  const insertModel = db.prepare(`
    INSERT INTO model_registry
      (id, provider_id, model_id, display_name, capabilities, speed_tier, enabled, is_fine_tuned, source, verification_status, last_seen_at, gateway_type)
    VALUES (?, ?, ?, ?, ?, 3, ?, 0, ?, 'verified', ?, ?)
  `);
  const insertIdentity = db.prepare(`
    INSERT INTO model_identity (identity_id, maker, family, version, tier, display_name, external_ids_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, '', ?, '[]', ?, ?)
    ON CONFLICT(identity_id) DO NOTHING
  `);
  const insertMap = db.prepare(`
    INSERT INTO model_identity_map
      (registry_id, identity_id, kind, variant, revision, region, packaging, grammar, confidence, status, source_kind, source_ref, retrieved_at, updated_at)
    VALUES (?, ?, 'model', '', '', '', '', 'fixture', 1.0, 'grammar', 'grammar', '', ?, ?)
  `);
  const insertFact = db.prepare(`
    INSERT INTO model_facts
      (model_id, vendor, context_window, max_output_tokens, cost_per_1m_input, cost_per_1m_output,
       cost_per_1m_cache_read, cost_per_1m_cache_write, source, source_key, fetched_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'litellm', ?, ?, ?)
    ON CONFLICT(model_id) DO NOTHING
  `);

  let factsCount = 0;
  const seedAll = db.transaction(() => {
    providers.forEach((p, i) => {
      const key = p.kind === 'direct' || p.kind === 'integration' ? `enc:v1:${padTo(`k${i}`, 96, i)}` : '';
      const headers = p.kind === 'integration' ? JSON.stringify({ 'x-portkey-virtual-key': padTo(`vk-${i}-`, 40, i) }) : null;
      insertProvider.run(p.id, p.name, p.type, p.baseUrl, key, headers, FIXED_TIME, FIXED_TIME);
    });
    const identitySeen = new Set();
    for (const row of rows) {
      insertModel.run(row.id, row.providerId, row.modelId, row.displayName, row.capabilities, row.enabled ? 1 : 0, row.source, FIXED_TIME, row.gatewayType);
      if (!row.mapped) continue;
      const identity = identityFor(row.identityIndex);
      if (!identitySeen.has(identity.identityId)) {
        insertIdentity.run(identity.identityId, identity.maker, identity.family, identity.version, identity.displayName, FIXED_TIME, FIXED_TIME);
        identitySeen.add(identity.identityId);
      }
      insertMap.run(row.id, identity.identityId, FIXED_TIME, FIXED_TIME);
    }
    // model_facts: one row per canonical id for the enabled pool models that
    // carry a fact, then filler rows (models no registry row routes to, like
    // the live LiteLLM catalog) up to the census count.
    const seen = new Set();
    const lengths = buildLengths(POOL_SIZE);
    for (let poolIndex = 0; poolIndex < POOL_SIZE; poolIndex += 1) {
      const fact = factFor(poolIndex);
      if (!fact) continue;
      const canonical = canonicalModelFactsId(modelIdFor(poolIndex, lengths[poolIndex]));
      if (!canonical || seen.has(canonical)) continue;
      seen.add(canonical);
      insertFact.run(canonical, MAKERS[poolIndex % MAKERS.length], fact.context_window, fact.max_output_tokens,
        fact.cost_per_1m_input, fact.cost_per_1m_output, fact.cost_per_1m_cache_read, fact.cost_per_1m_cache_write,
        canonical, FIXED_TIME, FIXED_TIME);
    }
    // A freshly migrated brain already carries the checked-in facts seed, so the
    // filler tops the TABLE up to the census count rather than adding a fixed number.
    const have = db.prepare('SELECT COUNT(*) AS c FROM model_facts').get().c;
    for (let n = 0; n < REGISTRY_LIVE_SCALE_CENSUS.factsRows - have; n += 1) {
      const id = `litellm-catalog-only-${n}`;
      insertFact.run(id, '', 128000, 4096, 1 + (n % 9), 2 + (n % 9), null, null, id, FIXED_TIME, FIXED_TIME);
    }
    factsCount = db.prepare('SELECT COUNT(*) AS c FROM model_facts').get().c;
  });
  seedAll();

  return {
    providerCount: providers.length,
    rowCount: rows.length,
    enabledRowCount: rows.filter((r) => r.enabled).length,
    factsCount,
  };
}

module.exports = { seedRegistryLiveScale, REGISTRY_LIVE_SCALE_CENSUS };
