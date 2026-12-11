'use strict';

const { randomUUID: uuidv4 } = require('node:crypto');
const { findSupportedModel } = require('../llm/supported-models'); const providerKey = require('../lib/provider-key-at-rest'); // Provider credentials are sealed at rest — see that file's header
const { isPortkeyProviderConfig, isPortkeyRouteRow, assertBareGatewayHeaders, parseCustomHeaders } = require('../llm/portkey'); const { assertProviderRowAuthMethod } = require('../llm/provider-runtime-config'); // A row may carry its OWN auth_method (the row->runtime type authority lives beside it)
const { fallbackRatesFor, priceUsage, ratesFromRow } = require('@memda/shared/model-pricing');
const sessionIds = require('@memda/shared/session-id.js'); // the ONE session-prefix decision (reads BOTH brands)
const modelFactsCore = require('../lib/model-facts-core');
const { canonicalRateOrNull } = require('./model-rate-canonicalize');
const { scheduleRebuild } = require('../llm/model-identity');
const { policyRankFor } = require('../llm/route-rank');
const { _finiteNumberOrNull, _nonNegativeInteger, _ledgerMetadata, _parseLedgerMetadata, _usageInputIncludesCache, _optionalNonNegativeInteger, _allowlistedRawUsage, _normalizeUsageTokens, _lastSeenEpochMs, _compareLastSeenDesc, _compactUsageTokens } = require('./model-usage-ledger');
// Extracted from brain.js.
// Model Provider/Registry/Usage-Ledger/Evaluations/Defaults/Routing-Policy domain.
// Byte-identical bodies to the original brain.js copy; getDb/getKv/setKv/
// runImmediateTransaction are injected via createModelsModule(deps) -- no second
// db singleton.
function createModelsModule({ getDb, getKv, setKv, runImmediateTransaction, _conversationArtifactProvenance, registerPromptArtifactProvenance }) {
// -- Model Provider CRUD --

const VALID_PROVIDER_ROUTE_POLICIES = new Set(['auto', 'direct', 'portkey']);

function _modelProviderRoutePolicyKey(type) {
  return `model_provider_route_policy:${String(type || '').trim().toLowerCase()}`;
}

function _modelProviderConnectionKind(row = {}) {
  if (row.auth_method && row.auth_method !== 'api_key') return row.auth_method;
  return isPortkeyProviderConfig({
    baseUrl: row.base_url || row.baseUrl,
    customHeaders: row.custom_headers || row.customHeaders,
  }) ? 'portkey' : 'direct';
}

function _modelProviderHasCredential(row = {}) {
  const type = row.type || row.provider_type;
  if (!row) return false;
  if (type === 'ollama' || type === 'mlx') return true;
  if (row.auth_method && row.auth_method !== 'api_key') return true;
  if (row.api_key_encrypted) return true;
  if (type === 'anthropic' && process.env.ANTHROPIC_API_KEY) return true;
  if (type === 'openai' && process.env.OPENAI_API_KEY) return true;
  if (type === 'google' && (process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY)) return true;
  if (type === 'deepseek' && process.env.DEEPSEEK_API_KEY) return true;
  if (type === 'moonshot' && process.env.MOONSHOT_API_KEY) return true;
  if (type === 'zai' && process.env.ZAI_API_KEY) return true;
  return false;
}

function _modelProviderMatchesFallbackConnection(row = {}, desiredKind = 'direct') {
  const kind = _modelProviderConnectionKind(row);
  if (desiredKind === 'portkey') return kind === 'portkey';
  return kind !== 'portkey';
}

function _modelProviderCatalogRank(row = {}) {
  // Same semantics/weight as the picker-side catalogRouteRank
  // (llm/model-catalog.js): demote static catalog-metadata rows below
  // anything actually verified/live. Fields absent on a caller's rows
  // (e.g. plain model_providers rows) simply evaluate falsy -> 0, never throw.
  return (row.is_catalog || row.source === 'portkey_catalog' || row.verification_status === 'catalog') ? 5 : 0;
}

// PolicyRank comes from route-rank.js's shared
// policyRankFor -- the SAME comparator llm/model-catalog.js's
// routeRank and pg-backend.js's pgModelProviderRouteRank call, instead of a
// third copy of the direct/portkey/auto arithmetic.
function _modelProviderRouteRank(row = {}, policy = 'auto') {
  const kind = _modelProviderConnectionKind(row);
  const isPortkey = kind === 'portkey';
  const hasCredential = _modelProviderHasCredential(row);
  const policyRank = policyRankFor(policy, { isGateway: isPortkey });
  const credentialRank = hasCredential ? 0 : 20;
  const defaultRank = /-(default|auto)$/.test(String(row.id || '')) ? 0 : 2;
  const catalogRank = _modelProviderCatalogRank(row);
  return policyRank + credentialRank + defaultRank + catalogRank;
}

function sortModelProvidersByRoutePolicy(rows = [], policy = 'auto') {
  const normalizedPolicy = VALID_PROVIDER_ROUTE_POLICIES.has(policy) ? policy : 'auto';
  return [...(rows || [])].sort((a, b) => {
    const ar = _modelProviderRouteRank(a, normalizedPolicy);
    const br = _modelProviderRouteRank(b, normalizedPolicy);
    if (ar !== br) return ar - br;
    // Tie-break is created_at ASC (older row wins) then id ASC —
    // the write-timestamp column is never read, so a no-op sync write can't reorder ties.
    const ac = Date.parse(a.created_at || '') || 0;
    const bc = Date.parse(b.created_at || '') || 0;
    if (ac !== bc) return ac - bc;
    return String(a.id || '').localeCompare(String(b.id || ''));
  });
}

function setProviderRoutePolicy({ type, policy }) {
  const providerType = String(type || '').trim().toLowerCase();
  const routePolicy = String(policy || 'auto').trim().toLowerCase();
  if (!providerType) throw new Error('Provider type required');
  if (!VALID_PROVIDER_ROUTE_POLICIES.has(routePolicy)) {
    throw new Error(`Invalid provider route policy: ${routePolicy}`);
  }
  setKv(_modelProviderRoutePolicyKey(providerType), routePolicy);
  return { type: providerType, policy: routePolicy };
}

function getProviderRoutePolicy(type) {
  const providerType = String(type || '').trim().toLowerCase();
  if (!providerType) return 'auto';
  const policy = getKv(_modelProviderRoutePolicyKey(providerType));
  return VALID_PROVIDER_ROUTE_POLICIES.has(policy) ? policy : 'auto';
}

// "executable" means the row owns >=1 enabled model. Builds a
// provider_id -> enabled-model-count map from listModelCountsByProvider() so
// both getPreferredModelProviderForType and listExecutableModelProvidersByType
// share the same predicate.
function _executableProviderCountsById() {
  const counts = new Map();
  for (const row of listModelCountsByProvider()) {
    counts.set(String(row.provider_id || ''), Number(row.model_count || 0));
  }
  return counts;
}

function listExecutableModelProvidersByType(type) {
  const providerType = String(type || '').trim().toLowerCase();
  if (!providerType) return [];
  const rows = getDb().prepare(`
    SELECT *
    FROM model_providers
    WHERE type = ? AND enabled = 1
  `).all(providerType);
  const counts = _executableProviderCountsById();
  return providerKey.openProviderRows(rows, { db: getDb() }).filter((row) => (counts.get(String(row.id)) || 0) > 0);
}

// The stored fallback list is the authority for "which row
// serves this type" — only the seed computation itself (building that very list)
// must skip this and fall to the ranker (honorPolicy: false), or it recurses.
function _preferredModelProviderFromPolicy(providerType, executableOnly) {
  let routes;
  try {
    routes = listModelRoutingPolicyRoutes(DEFAULT_MODEL_ROUTING_POLICY_ID, 'effective') || [];
  } catch {
    /* expected: routing tables absent on a pre-migration-25 brain; the ranker below still answers */
    return null;
  }
  const counts = executableOnly ? _executableProviderCountsById() : null;
  for (const route of routes) {
    if (!route || route.enabled === false || !route.provider_id) continue;
    if (String(route.provider_type || '').trim().toLowerCase() !== providerType) continue;
    const row = getModelProvider(route.provider_id);
    if (!row || !row.enabled) continue;
    if (executableOnly && isPortkeyRouteRow(row) && (counts.get(String(row.id)) || 0) === 0) continue;
    return row;
  }
  return null;
}

function getPreferredModelProviderForType(type, { executableOnly = true, honorPolicy = true } = {}) {
  const providerType = String(type || '').trim().toLowerCase();
  if (!providerType) return null;
  if (honorPolicy) {
    const policyRow = _preferredModelProviderFromPolicy(providerType, executableOnly);
    if (policyRow) return policyRow;
  }
  const rows = getDb().prepare(`
    SELECT *
    FROM model_providers
    WHERE type = ? AND enabled = 1
  `).all(providerType);
  if (!rows.length) return null;
  let candidates = providerKey.openProviderRows(rows, { db: getDb() });
  if (executableOnly) {
    // "executable" only constrains Portkey route rows — those are the
    // rows a zero-model catalog-style row can pose as (the ranker must never
    // hand a request the gateway's shared credential for a vendor it never
    // actually verified a model for). A direct (non-Portkey) row is always
    // eligible regardless of registry sync state: a BYOK row that was never
    // synced to the registry (chat-model-routing.test.js:200-216) is still
    // the operator's only, deliberate credential for that type and must
    // stay routable. This also means a type whose ONLY row is a zero-model
    // Portkey row has NO eligible candidate — return
    // null, never fall back to the unfiltered set.
    const counts = _executableProviderCountsById();
    candidates = candidates.filter((row) => !isPortkeyRouteRow(row) || (counts.get(String(row.id)) || 0) > 0);
    if (!candidates.length) return null;
  }
  return sortModelProvidersByRoutePolicy(candidates, getProviderRoutePolicy(providerType))[0] || null;
}

// Valid reasoning-effort
// defaults a model_providers row may pin for the proxy's normalizeEffortDefault().
const VALID_REASONING_EFFORT_DEFAULTS = new Set(['low', 'medium', 'xhigh', 'off']);

function upsertModelProvider({
  id, name, type, baseUrl, apiKeyEncrypted, customHeaders, enabled, caCertPem,
  maxOutputTokens, reasoningField, reasoningEffortDefault, authMethod,
}) {
  if (!id || !name || !type) throw new Error('Provider requires id, name, type');
  if (type === 'portkey_gateway') {
    assertBareGatewayHeaders(parseCustomHeaders(customHeaders));
  }
  if (maxOutputTokens !== undefined && maxOutputTokens !== null
    && !(Number.isInteger(maxOutputTokens) && maxOutputTokens > 0)) {
    throw new Error('maxOutputTokens must be a positive integer or null');
  }
  if (reasoningEffortDefault !== undefined && reasoningEffortDefault !== null
    && !VALID_REASONING_EFFORT_DEFAULTS.has(reasoningEffortDefault)) {
    throw new Error(`Invalid reasoningEffortDefault: ${reasoningEffortDefault}. Must be one of: ${[...VALID_REASONING_EFFORT_DEFAULTS].join(', ')}, or null`);
  }
  const authMethodValue = assertProviderRowAuthMethod(type, authMethod); // Row-scoped auth_method write — null/undefined leaves the stored value; validation + per-type sets live in llm/provider-runtime-config.js
  const baseUrlValue = baseUrl || null;
  const apiKeyValue = apiKeyEncrypted ? providerKey.openProviderKey(apiKeyEncrypted, { db: getDb() }) : null; // Open a copied v1: value so the write seals exactly once
  const customHeadersValue = customHeaders || null;
  const enabledValue = enabled !== undefined ? (enabled ? 1 : 0) : 1;
  const caCertPemValue = caCertPem || null;
  const maxOutputTokensValue = maxOutputTokens === undefined ? null : maxOutputTokens;
  const reasoningFieldValue = reasoningField || null;
  const reasoningEffortDefaultValue = reasoningEffortDefault === undefined ? null : reasoningEffortDefault;
  // A no-op upsert (all columns unchanged) must not touch updated_at.
  const existing = getDb().prepare(
    'SELECT name, type, base_url, api_key_encrypted, custom_headers, enabled, ca_cert_pem, max_output_tokens, reasoning_field, reasoning_effort_default, auth_method FROM model_providers WHERE id = ?'
  ).get(id);
  const isNoOp = !!existing // Compare the OPENED plaintext — stored bytes carry a fresh IV per seal
    && existing.name === name
    && existing.type === type
    && (existing.base_url || null) === baseUrlValue
    && (existing.api_key_encrypted ? providerKey.openProviderKey(existing.api_key_encrypted, { db: getDb() }) : null) === apiKeyValue
    && (existing.custom_headers || null) === customHeadersValue
    && existing.enabled === enabledValue
    && (existing.ca_cert_pem || null) === caCertPemValue
    && (existing.max_output_tokens ?? null) === maxOutputTokensValue
    && (existing.reasoning_field || null) === reasoningFieldValue
    && (existing.reasoning_effort_default ?? null) === reasoningEffortDefaultValue && (authMethodValue === null || (existing.auth_method ?? null) === authMethodValue);
  if (isNoOp) return;
  getDb().prepare(`
    INSERT INTO model_providers (
      id, name, type, base_url, api_key_encrypted, custom_headers, enabled, ca_cert_pem,
      max_output_tokens, reasoning_field, reasoning_effort_default, auth_method, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, 'api_key'), datetime('now'))
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      type = excluded.type,
      base_url = excluded.base_url,
      api_key_encrypted = excluded.api_key_encrypted,
      custom_headers = excluded.custom_headers,
      enabled = excluded.enabled,
      ca_cert_pem = excluded.ca_cert_pem,
      max_output_tokens = excluded.max_output_tokens,
      reasoning_field = excluded.reasoning_field,
      reasoning_effort_default = excluded.reasoning_effort_default,
      auth_method = COALESCE(?, model_providers.auth_method), updated_at = datetime('now')
  `).run(
    id, name, type, baseUrlValue, apiKeyValue === null ? null : providerKey.sealProviderKey(apiKeyValue, { db: getDb() }), customHeadersValue, enabledValue, caCertPemValue,
    maxOutputTokensValue, reasoningFieldValue, reasoningEffortDefaultValue, authMethodValue, authMethodValue,
  );
}

function getModelProvider(id) {
  return providerKey.openProviderRow(getDb().prepare('SELECT * FROM model_providers WHERE id = ?').get(id) || null, { db: getDb() });
}

function listModelProviders() {
  // max_output_tokens/reasoning_field/reasoning_effort_default are not
  // secrets (unlike api_key_encrypted/ca_cert_pem, which this SELECT
  // deliberately omits) — safe for the public admin list.
  return getDb().prepare('SELECT id, name, type, base_url, custom_headers, auth_method, enabled, max_output_tokens, reasoning_field, reasoning_effort_default, created_at, updated_at FROM model_providers ORDER BY name').all();
}

// Ids of enabled providers that hold a usable credential. The SQL yields a
// boolean for the key column, so the key value itself is never selected.
function listKeyedProviderIds() {
  return getDb().prepare("SELECT id, type, auth_method, (api_key_encrypted <> '') AS api_key_encrypted FROM model_providers WHERE enabled = 1").all()
    .filter((row) => _modelProviderHasCredential(row)).map((row) => row.id);
}

function getModelProviderWithKey(id) {
  return providerKey.openProviderRow(getDb().prepare('SELECT * FROM model_providers WHERE id = ?').get(id) || null, { db: getDb() });
}

// Deleting a provider row deletes its fallback-list routes in the same transaction.
function deleteModelProvider(id) {
  const db = getDb();
  return runImmediateTransaction(db, () => {
    db.prepare('DELETE FROM model_routing_policy_routes WHERE provider_id = ?').run(id);
    return db.prepare('DELETE FROM model_providers WHERE id = ?').run(id).changes;
  });
}

function deleteModelRegistryEntry(id) {
  return getDb().prepare('DELETE FROM model_registry WHERE id = ?').run(id).changes;
}

function deleteModelRegistryByProvider(providerId) {
  return getDb().prepare('DELETE FROM model_registry WHERE provider_id = ?').run(providerId).changes;
}

// Counts every model_registry row for a provider, no source/enabled
// filter — matches exactly what deleteModelRegistryByProvider above deletes,
// so a caller reporting "models pruned" via this count is never wrong about
// what deleteModelRegistryByProvider actually removed. Backend-agnostic (goes
// through the injected getDb()), unlike a caller reaching for brain.getDb()
// directly, which is undefined on a pg-backed brain.
function countModelRegistryByProvider(providerId) {
  const row = getDb().prepare('SELECT COUNT(*) AS c FROM model_registry WHERE provider_id = ?').get(providerId);
  return row ? row.c : 0;
}

// A registry row the credential no longer lists is disabled, never
// deleted (unlike deleteModelRegistryEntry above, which callers use for
// actual row removal e.g. legacy retirement). Portkey sync uses this to mark
// a live model that dropped out of the gateway's current listing.
function disableModelRegistryEntry(id) {
  return getDb().prepare('UPDATE model_registry SET enabled = 0 WHERE id = ?').run(id).changes;
}

function listEnabledProviders() {
  return getDb().prepare('SELECT id, name, type, base_url, auth_method, enabled, created_at, updated_at FROM model_providers WHERE enabled = 1 ORDER BY name').all();
}

function getProviderByType(type) {
  return providerKey.openProviderRow(getDb().prepare(`
    SELECT * FROM model_providers
    WHERE type = ? AND enabled = 1
    ORDER BY
      CASE WHEN api_key_encrypted IS NOT NULL AND api_key_encrypted != '' THEN 0 ELSE 1 END,
      updated_at DESC
    LIMIT 1
  `).get(type) || null, { db: getDb() });
}

const VALID_AUTH_METHODS = Object.freeze({ has: (m) => require('@memda/shared/plugin-host').isValidAuthMethod(m), [Symbol.iterator]: () => require('@memda/shared/plugin-host').getValidAuthMethods()[Symbol.iterator]() }); // built-ins plus plugin-registered methods (packages/shared/plugin-host api.auth.registerMethod); a live view so a method registered after this module loaded is honored

function setProviderAuthMethod(type, method) {
  if (!VALID_AUTH_METHODS.has(method)) {
    throw new Error(`Invalid auth_method: ${method}. Must be one of: ${[...VALID_AUTH_METHODS].join(', ')}`);
  }
  const db = getDb();
  return runImmediateTransaction(db, () => {
    // auth_method is a per-provider-TYPE setting, but Portkey gateway route rows
    // (identified by their own base_url/custom_headers Portkey markers) carry
    // per-row truth about where they route and must never be re-labeled by it —
    // doing so previously misrouted them to the CLI client at runtime. Filter in
    // JS via the shared isPortkeyRouteRow predicate rather than hand-rolling a
    // SQL LIKE '%portkey%' check, so this stays in sync with llm/portkey.js.
    const rows = db.prepare('SELECT id, base_url, custom_headers FROM model_providers WHERE type = ?').all(type);
    const targetIds = rows.filter((row) => !isPortkeyRouteRow(row)).map((row) => row.id);
    if (targetIds.length === 0) return 0;
    const update = db.prepare("UPDATE model_providers SET auth_method = ?, updated_at = datetime('now') WHERE id = ?");
    let changed = 0;
    for (const id of targetIds) {
      changed += update.run(method, id).changes;
    }
    return changed;
  });
}

function getProviderAuthMethod(type) {
  // Prefer the canonical `${type}-default` row, then any other direct (non-gateway) row in a
  // DETERMINISTIC id order — the user-facing per-type setting (a SECOND row of the same
  // type with its own auth_method, e.g. `anthropic-claude-subscription` on claude_cli, must not move
  // it). Only a Portkey-route-only type falls back to a gateway row (always 'api_key').
  const rows = getDb().prepare('SELECT id, auth_method, base_url, custom_headers FROM model_providers WHERE type = ? ORDER BY id').all(type);
  if (rows.length === 0) return null;
  const direct = rows.filter((row) => !isPortkeyRouteRow(row));
  const row = direct.find((r) => r.id === `${type}-default`) || direct[0] || rows[0];
  return row?.auth_method || null;
}

function saveSetupProvider({
  type,
  name,
  id,
  baseUrl,
  apiKeyEncrypted,
  customHeaders,
  enabled = true,
  model,
  setDefault = false,
  authMethod,
  preserveExistingKey = true,
  preserveExistingBaseUrl = true,
  preserveExistingCustomHeaders = true,
  preserveExistingCaCert = true,
  caCertPem,
  preserveExistingMaxOutputTokens = true,
  maxOutputTokens,
  preserveExistingReasoningField = true,
  reasoningField,
  preserveExistingReasoningEffortDefault = true,
  reasoningEffortDefault,
  registerModel = true,
}) {
  if (!type) throw new Error('Provider type required');
  if (authMethod && !VALID_AUTH_METHODS.has(authMethod)) {
    throw new Error(`Invalid auth_method: ${authMethod}. Must be one of: ${[...VALID_AUTH_METHODS].join(', ')}`);
  }
  const providerId = id || `${type}-default`;
  const displayName = name || type;
  const db = getDb();
  return runImmediateTransaction(db, () => {
    const currentDefaultProvider = getKv('memda_provider') || 'anthropic';
    const syncDefaultModel = !!(model && currentDefaultProvider === type && !setDefault);
    const existingProvider = getModelProviderWithKey(providerId);
    const requestedConnectionKind = isPortkeyProviderConfig({ baseUrl, customHeaders }) ? 'portkey' : 'direct';
    let storedKey = apiKeyEncrypted || null; let keySource = existingProvider; // the row a REUSED key came from
    if (!storedKey && preserveExistingKey) {
      storedKey = existingProvider?.api_key_encrypted || null;
      if (!storedKey) {
        const row = db.prepare(
          'SELECT * FROM model_providers WHERE type = ? AND enabled = 1 AND api_key_encrypted IS NOT NULL ORDER BY updated_at DESC'
        ).all(type).find((candidate) => _modelProviderMatchesFallbackConnection(candidate, requestedConnectionKind));
        storedKey = row?.api_key_encrypted ? providerKey.openProviderKey(row.api_key_encrypted, { db }) : null; keySource = row; // Copying another row's key opens it first
      }
    }
    let storedBaseUrl = baseUrl;
    if (storedBaseUrl === undefined && preserveExistingBaseUrl) {
      storedBaseUrl = existingProvider?.base_url;
      if (!storedBaseUrl) {
        const row = db.prepare(
          'SELECT * FROM model_providers WHERE type = ? AND enabled = 1 AND base_url IS NOT NULL ORDER BY updated_at DESC'
        ).all(type).find((candidate) => _modelProviderMatchesFallbackConnection(candidate, requestedConnectionKind));
        storedBaseUrl = row?.base_url;
      }
    }
    let storedCustomHeaders = customHeaders;
    if (storedCustomHeaders === undefined && preserveExistingCustomHeaders) {
      storedCustomHeaders = existingProvider?.custom_headers;
    }
    // caCertPem === undefined means the field was left blank in the dialog —
    // preserve the row's; an empty string is treated the same (no clear affordance).
    let storedCaCertPem = caCertPem || undefined;
    if (storedCaCertPem === undefined && preserveExistingCaCert) {
      storedCaCertPem = existingProvider?.ca_cert_pem;
    }
    if (!apiKeyEncrypted && storedKey) require('./stored-key-endpoint').assertStoredKeyEndpointBound({ keySource, storedBaseUrl, storedCaCertPem }); // a reused key stays at its own endpoint
    // Same blank-on-edit-keeps shape as caCertPem above: omitted means
    // "keep the stored value", not "clear it".
    let storedMaxOutputTokens = maxOutputTokens === undefined ? undefined : maxOutputTokens;
    if (storedMaxOutputTokens === undefined && preserveExistingMaxOutputTokens) {
      storedMaxOutputTokens = existingProvider?.max_output_tokens;
    }
    let storedReasoningField = reasoningField || undefined;
    if (storedReasoningField === undefined && preserveExistingReasoningField) {
      storedReasoningField = existingProvider?.reasoning_field;
    }
    let storedReasoningEffortDefault = reasoningEffortDefault === undefined ? undefined : reasoningEffortDefault;
    if (storedReasoningEffortDefault === undefined && preserveExistingReasoningEffortDefault) {
      storedReasoningEffortDefault = existingProvider?.reasoning_effort_default;
    }

    upsertModelProvider({
      id: providerId,
      name: displayName,
      type,
      baseUrl: storedBaseUrl || null,
      apiKeyEncrypted: storedKey,
      customHeaders: storedCustomHeaders || null,
      enabled,
      caCertPem: storedCaCertPem || null,
      maxOutputTokens: storedMaxOutputTokens ?? null,
      reasoningField: storedReasoningField || null,
      reasoningEffortDefault: storedReasoningEffortDefault ?? null,
    });
    if (authMethod) setProviderAuthMethod(type, authMethod);
    if (model) {
      setKv(`memda_model_${type}`, model);
      if (syncDefaultModel) setKv('memda_model', model);
      if (registerModel) {
        const catalogModel = findSupportedModel(type, model);
        upsertModelRegistryEntry({
          id: `${providerId}:${model}`,
          providerId,
          modelId: model,
          displayName: catalogModel?.name || model,
          capabilities: catalogModel?.capabilities || ['chat'],
          enabled: true,
        });
        scheduleRebuild({ getDb }); // Debounced identity rebuild after this registry write
      }
    }
    if (setDefault) {
      setKv('memda_provider', type);
      if (model) setKv('memda_model', model);
    }
    // A fresh install seeds the three role rows, so no role is ever "unset". INSERT-only
    // per role (never overwrites an existing pin) — see brain/setup-role-defaults.js.
    require('./setup-role-defaults').ensureSetupRoleDefaults(db, { modelRegistryId: model && registerModel ? `${providerId}:${model}` : null });

    return {
      provider_id: providerId,
      type,
      default_provider: getKv('memda_provider') || null,
      default_model: getKv('memda_model') || null,
      synced_default_model: syncDefaultModel,
      registry_id: model && registerModel ? `${providerId}:${model}` : null,
    };
  });
}

function setDefaultProviderSelection({ type, requestedModel, targetModel }) {
  if (!type) throw new Error('Provider type required');
  const db = getDb();
  return runImmediateTransaction(db, () => {
    setKv('memda_provider', type);
    if (requestedModel) setKv(`memda_model_${type}`, requestedModel);
    setKv('memda_model', targetModel || '');
    return {
      type,
      default_provider: getKv('memda_provider') || null,
      default_model: getKv('memda_model') || '',
    };
  });
}

// Re-enable every instance of a provider type. The inverse of disableModelProviderByType. It does
// NOT restore the provider as the default: disabling reassigned `memda_provider` to a fallback, and
// silently stealing the default back on re-enable would be a surprise. Pick it in the UI if wanted.
function enableModelProviderByType(type) {
  if (!type) throw new Error('Provider type required');
  const db = getDb();
  return runImmediateTransaction(db, () => {
    const changes = db.prepare('UPDATE model_providers SET enabled = 1, updated_at = datetime(\'now\') WHERE type = ?').run(type).changes;
    return {
      type,
      enabled: changes,
      default_provider: getKv('memda_provider') || null,
      default_model: getKv('memda_model') || null,
    };
  });
}

function disableModelProviderByType(type) {
  if (!type) throw new Error('Provider type required');
  const db = getDb();
  return runImmediateTransaction(db, () => {
    const changes = db.prepare('UPDATE model_providers SET enabled = 0, updated_at = datetime(\'now\') WHERE type = ?').run(type).changes;
    let fallback = null;
    if (getKv('memda_provider') === type) {
      const enabled = listEnabledProviders();
      if (enabled.length > 0) {
        fallback = enabled[0];
        setKv('memda_provider', fallback.type);
        const fallbackModel = getKv(`memda_model_${fallback.type}`);
        if (fallbackModel) setKv('memda_model', fallbackModel);
      }
    }
    return {
      type,
      disabled: changes,
      fallback_provider: fallback?.type || null,
      default_provider: getKv('memda_provider') || null,
      default_model: getKv('memda_model') || null,
    };
  });
}

// -- Model Registry CRUD --

// The seven value columns (plus is_fine_tuned) are bound ONLY from keys the
// caller's input object actually has — an absent key binds NULL, never a
// default, so the ON CONFLICT COALESCE below can tell "caller didn't say"
// from "caller said null/0" and leave an already-enriched row alone. This is
// the write-gate fix:
// 5 of 8 callers omit these keys, and every hourly Portkey sync was NULLing
// max_context_tokens/costs on every model it lists.
function upsertModelRegistryEntry(input) {
  const {
    id,
    providerId,
    modelId,
    displayName,
    capabilities,
    enabled,
    isFineTuned,
    source,
    verificationStatus,
    lastSeenAt,
    gatewayType,
  } = input;
  if (!id || !providerId || !modelId || !displayName) throw new Error('Registry entry requires id, providerId, modelId, displayName');
  const caps = (Array.isArray(capabilities) || (capabilities && typeof capabilities === 'object'))
    ? JSON.stringify(capabilities)
    : (capabilities || '[]');
  const costPer1mInput = 'costPer1mInput' in input ? canonicalRateOrNull(input.costPer1mInput) : null;
  const costPer1mOutput = 'costPer1mOutput' in input ? canonicalRateOrNull(input.costPer1mOutput) : null;
  const costPer1mCacheRead = 'costPer1mCacheRead' in input ? canonicalRateOrNull(input.costPer1mCacheRead) : null;
  const costPer1mCacheWrite = 'costPer1mCacheWrite' in input ? canonicalRateOrNull(input.costPer1mCacheWrite) : null;
  const maxContextTokens = 'maxContextTokens' in input ? _finiteNumberOrNull(input.maxContextTokens) : null;
  const maxOutputTokens = 'maxOutputTokens' in input ? _finiteNumberOrNull(input.maxOutputTokens) : null;
  const speedTier = 'speedTier' in input ? _finiteNumberOrNull(input.speedTier) : null;
  const isFineTunedBound = 'isFineTuned' in input ? (isFineTuned ? 1 : 0) : null;
  const enabledBound = enabled === undefined ? null : (enabled ? 1 : 0);
  // NOTE on the SET clause below: `excluded.col` reflects the VALUES(...)
  // tuple AFTER its own expressions are evaluated -- for a column whose
  // VALUES()-side expression is `COALESCE(?, <fresh-row default>)`,
  // `excluded.col` is therefore ALREADY the default (e.g. 3), never the raw
  // omitted-or-not parameter, even when the caller's bound value was NULL.
  // Reading omission through `excluded` for those five columns would make
  // the UPDATE branch's own COALESCE dead (this is exactly the source/
  // verification_status bug this module fixes -- discovered while fixing this
  // same class of bug for speed_tier/enabled/is_fine_tuned). So those five
  // bind their raw (possibly-null) value a SECOND time, used directly in
  // the SET clause instead of through `excluded`.
  const boundSource = source ?? null;
  const boundVerificationStatus = verificationStatus ?? null;
  getDb().prepare(`
    INSERT INTO model_registry (id, provider_id, model_id, display_name, capabilities, cost_per_1m_input, cost_per_1m_output, cost_per_1m_cache_read, cost_per_1m_cache_write, max_context_tokens, max_output_tokens, speed_tier, enabled, is_fine_tuned, source, verification_status, last_seen_at, gateway_type)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, 3), COALESCE(?, 1), COALESCE(?, 0), COALESCE(?, 'catalog'), COALESCE(?, 'verified'), ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      provider_id = excluded.provider_id,
      model_id = excluded.model_id,
      display_name = excluded.display_name,
      capabilities = excluded.capabilities,
      cost_per_1m_input = COALESCE(excluded.cost_per_1m_input, model_registry.cost_per_1m_input),
      cost_per_1m_output = COALESCE(excluded.cost_per_1m_output, model_registry.cost_per_1m_output),
      cost_per_1m_cache_read = COALESCE(excluded.cost_per_1m_cache_read, model_registry.cost_per_1m_cache_read),
      cost_per_1m_cache_write = COALESCE(excluded.cost_per_1m_cache_write, model_registry.cost_per_1m_cache_write),
      max_context_tokens = COALESCE(excluded.max_context_tokens, model_registry.max_context_tokens),
      max_output_tokens = COALESCE(excluded.max_output_tokens, model_registry.max_output_tokens),
      speed_tier = COALESCE(?, model_registry.speed_tier),
      enabled = COALESCE(?, model_registry.enabled),
      is_fine_tuned = COALESCE(?, model_registry.is_fine_tuned),
      source = COALESCE(?, model_registry.source, 'catalog'),
      verification_status = COALESCE(?, model_registry.verification_status, 'verified'),
      last_seen_at = COALESCE(excluded.last_seen_at, model_registry.last_seen_at),
      gateway_type = COALESCE(excluded.gateway_type, model_registry.gateway_type)
  `).run(
    id,
    providerId,
    modelId,
    displayName,
    caps,
    costPer1mInput,
    costPer1mOutput,
    costPer1mCacheRead,
    costPer1mCacheWrite,
    maxContextTokens,
    maxOutputTokens,
    speedTier,
    enabledBound,
    isFineTunedBound,
    boundSource,
    boundVerificationStatus,
    lastSeenAt || null,
    gatewayType || null,
    // Repeated for the UPDATE SET clause -- see the NOTE above.
    speedTier,
    enabledBound,
    isFineTunedBound,
    boundSource,
    boundVerificationStatus,
  );
}

// The eight value/flag columns a route row's writers may leave alone (see
// upsertModelRegistryEntry above): the six cost/capacity columns plus
// speed_tier and is_fine_tuned -- is_fine_tuned IS a route flag
// (the upsert COALESCEs it the same way as the others). `columns` is validated against
// this exact allowlist -- never interpolated from caller-controlled column
// names.
const MODEL_REGISTRY_OVERRIDE_COLUMNS = [
  'max_context_tokens',
  'max_output_tokens',
  'cost_per_1m_input',
  'cost_per_1m_output',
  'cost_per_1m_cache_read',
  'cost_per_1m_cache_write',
  'speed_tier',
  'is_fine_tuned',
];

function clearModelRegistryOverrides(id, columns) {
  if (!id) throw new Error('clearModelRegistryOverrides requires id');
  const cols = Array.isArray(columns) ? columns : [];
  if (cols.length === 0) throw new Error('clearModelRegistryOverrides requires at least one column');
  for (const col of cols) {
    if (!MODEL_REGISTRY_OVERRIDE_COLUMNS.includes(col)) {
      throw new Error(`clearModelRegistryOverrides: unknown column "${col}"`);
    }
  }
  const setClause = cols.map((col) => `${col} = NULL`).join(', ');
  const result = getDb().prepare(`UPDATE model_registry SET ${setClause} WHERE id = ?`).run(id);
  return result.changes;
}

function getModelRegistryEntry(id) {
  const row = getDb().prepare('SELECT * FROM model_registry WHERE id = ?').get(id);
  if (row && row.capabilities) {
    try { row.capabilities = JSON.parse(row.capabilities); } catch { /* expected: legacy non-JSON capabilities text on this registry row; it is served as the raw string */ }
  }
  return row || null;
}

// -- Model Facts --
// The one home for model FACTS (context window, cost) — separate from
// model_registry's ROUTE rows above, which get wiped by partial writers.
// See packages/agent/lib/model-facts.js for the resolver/canonicalizer that reads
// this table; nothing here writes to model_registry.

// ON CONFLICT rules (extended from litellm-only to
// EVERY automated source): a 'manual' row's fields are never overwritten by
// an incoming 'litellm' OR 'provider-api' write; a 'provider-api' row's
// context_window specifically is not overwritten by an incoming 'litellm'
// write (provider-api outranks litellm for context). Everything else
// (manual<-manual, provider-api<-provider-api, litellm<-litellm,
// anything<-manual) updates normally. Enforced here (not in the caller) so
// the rule holds no matter who calls upsertModelFacts.
function upsertModelFacts({
  model_id: modelId,
  vendor,
  context_window: contextWindow,
  max_output_tokens: maxOutputTokens,
  cost_per_1m_input: costPer1mInput,
  cost_per_1m_output: costPer1mOutput,
  cost_per_1m_cache_read: costPer1mCacheRead,
  cost_per_1m_cache_write: costPer1mCacheWrite,
  source,
  source_key: sourceKey,
  fetched_at: fetchedAt,
} = {}) {
  if (!modelId) throw new Error('upsertModelFacts requires model_id');
  if (!source) throw new Error('upsertModelFacts requires source');
  getDb().prepare(`
    INSERT INTO model_facts
      (model_id, vendor, context_window, max_output_tokens, cost_per_1m_input, cost_per_1m_output, cost_per_1m_cache_read, cost_per_1m_cache_write, source, source_key, fetched_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(model_id) DO UPDATE SET
      vendor = CASE
        WHEN model_facts.source = 'manual' AND excluded.source IN ('litellm', 'provider-api') THEN model_facts.vendor
        ELSE excluded.vendor END,
      context_window = CASE
        WHEN model_facts.source = 'manual' AND excluded.source IN ('litellm', 'provider-api') THEN model_facts.context_window
        WHEN model_facts.source = 'provider-api' AND excluded.source = 'litellm' THEN model_facts.context_window
        ELSE excluded.context_window END,
      max_output_tokens = CASE
        WHEN model_facts.source = 'manual' AND excluded.source IN ('litellm', 'provider-api') THEN model_facts.max_output_tokens
        ELSE excluded.max_output_tokens END,
      cost_per_1m_input = CASE
        WHEN model_facts.source = 'manual' AND excluded.source IN ('litellm', 'provider-api') THEN model_facts.cost_per_1m_input
        ELSE excluded.cost_per_1m_input END,
      cost_per_1m_output = CASE
        WHEN model_facts.source = 'manual' AND excluded.source IN ('litellm', 'provider-api') THEN model_facts.cost_per_1m_output
        ELSE excluded.cost_per_1m_output END,
      cost_per_1m_cache_read = CASE
        WHEN model_facts.source = 'manual' AND excluded.source IN ('litellm', 'provider-api') THEN model_facts.cost_per_1m_cache_read
        ELSE excluded.cost_per_1m_cache_read END,
      cost_per_1m_cache_write = CASE
        WHEN model_facts.source = 'manual' AND excluded.source IN ('litellm', 'provider-api') THEN model_facts.cost_per_1m_cache_write
        ELSE excluded.cost_per_1m_cache_write END,
      source = CASE
        WHEN model_facts.source = 'manual' AND excluded.source IN ('litellm', 'provider-api') THEN model_facts.source
        ELSE excluded.source END,
      source_key = CASE
        WHEN model_facts.source = 'manual' AND excluded.source IN ('litellm', 'provider-api') THEN model_facts.source_key
        ELSE excluded.source_key END,
      fetched_at = CASE
        WHEN model_facts.source = 'manual' AND excluded.source IN ('litellm', 'provider-api') THEN model_facts.fetched_at
        ELSE excluded.fetched_at END,
      updated_at = datetime('now')
  `).run(
    modelId,
    vendor || '',
    _finiteNumberOrNull(contextWindow),
    _finiteNumberOrNull(maxOutputTokens),
    canonicalRateOrNull(costPer1mInput),
    canonicalRateOrNull(costPer1mOutput),
    canonicalRateOrNull(costPer1mCacheRead),
    canonicalRateOrNull(costPer1mCacheWrite),
    source,
    sourceKey || '',
    fetchedAt || new Date().toISOString(),
  );
}

function getModelFacts(canonicalId) {
  if (!canonicalId) return null;
  return getDb().prepare('SELECT * FROM model_facts WHERE model_id = ?').get(canonicalId) || null;
}

function listModelFacts() {
  return getDb().prepare('SELECT * FROM model_facts ORDER BY model_id').all();
}

function countModelFacts() {
  const rows = getDb().prepare('SELECT source, COUNT(*) AS c FROM model_facts GROUP BY source').all();
  const bySource = { seed: 0, litellm: 0, 'provider-api': 0, manual: 0 };
  let total = 0;
  for (const row of rows) {
    if (Object.prototype.hasOwnProperty.call(bySource, row.source)) bySource[row.source] = row.c;
    total += row.c;
  }
  return { total, bySource };
}

// Feeds server.js's one-line boot census (printModelFactsBootCensus) without
// server.js itself calling brain.getDb()/brain.list*() directly — those are
// exactly the patterns scripts/check-main-loop-contract.js's static
// main-loop contract forbids in server.js's zone (direct_db /
// unbounded_brain_read), since server.js's boot callback still runs on the
// same event loop as request handling. This one `get`-prefixed call does
// the raw SQL here (brain/models.js is not a scanned zone) and hands back
// plain data; server.js only calls resolveModelFacts (lib/model-facts.js)
// over the returned rows, never brain.getDb() itself.
function getModelFactsBootCensusRouteCounts() {
  const rows = getDb().prepare(`
    SELECT provider_id, model_id, enabled, max_context_tokens, max_output_tokens,
           cost_per_1m_input, cost_per_1m_output, cost_per_1m_cache_read, cost_per_1m_cache_write
    FROM model_registry
  `).all();
  const overrideRowCount = rows.filter((row) => (
    row.max_context_tokens != null || row.max_output_tokens != null
    || row.cost_per_1m_input != null || row.cost_per_1m_output != null
    || row.cost_per_1m_cache_read != null || row.cost_per_1m_cache_write != null
  )).length;
  return {
    routeRowCount: rows.length,
    overrideRowCount,
    enabledRoutes: rows.filter((row) => row.enabled),
  };
}

function listModelsByProvider(providerId) {
  const rows = getDb().prepare('SELECT * FROM model_registry WHERE provider_id = ? AND enabled = 1').all(providerId);
  for (const row of rows) {
    if (row.capabilities) {
      try { row.capabilities = JSON.parse(row.capabilities); } catch { /* expected: legacy non-JSON capabilities text on this registry row; it is served as the raw string */ }
    }
  }
  return rows;
}

function listModelCountsByProvider() {
  return getDb().prepare(`
    SELECT provider_id, COUNT(*) AS model_count
    FROM model_registry
    WHERE enabled = 1
    GROUP BY provider_id
  `).all();
}

function listAllModels() {
  const rows = getDb().prepare(`
    SELECT mr.*, mp.name AS provider_name, mp.type AS provider_type
    FROM model_registry mr
    JOIN model_providers mp ON mr.provider_id = mp.id
    ORDER BY mp.name, mr.display_name
  `).all();
  for (const row of rows) {
    if (row.capabilities) {
      try { row.capabilities = JSON.parse(row.capabilities); } catch { /* expected: legacy non-JSON capabilities text on this registry row; it is served as the raw string */ }
    }
  }
  return rows;
}

// -- Model Usage Ledger --

// SQL cannot call the resolver,
// so the priced-first tiebreak moves to a JS sort over
// resolveModelFacts(...)'s own cost-source ranking (route-override beats
// model-facts beats unknown) instead of the raw
// `mr.cost_per_1m_input/output IS NOT NULL` CASE, which becomes a no-op
// (and picks the wrong duplicate route) once the Portkey sync NULLs those columns on
// every route row that has a model_facts fact. `_rowCostPricingRank`
// mirrors resolveModelFacts's own precedence (via the local
// override-vs-model_facts duplicate above) without needing a full resolve.
function _rowCostPricingRank(row) {
  if (ratesFromRow(row, 'model_registry')) return 0; // route-override
  if (_modelFactsCostRatesFor(row.model_id)) return 1; // model-facts
  return 2; // unknown
}

// _rowCostPricingRank does a model_facts
// DB read (_modelFactsCostRatesFor) — calling it from inside the comparator
// means every comparison during the sort re-reads the DB for both operands,
// O(n log n) reads for what should be O(n). Compute each row's rank ONCE
// into a Map before sorting; the comparator below only ever reads the Map.
function _rankRowsForCostPricing(rows) {
  const ranks = new Map();
  for (const row of rows) ranks.set(row, _rowCostPricingRank(row));
  return ranks;
}

// Multi-key JS comparator reproducing the original SQL ORDER BY with the
// cost CASE replaced by _rowCostPricingRank, spliced in at the SAME
// position it held in the SQL (after enabled/type-match, before recency) --
// not a bolt-on secondary sort, which would let cost-rank override a
// type-match or enabled tiebreak it must never outrank.
function _sortRegistryCandidates(rows, { typeLower = '' } = {}) {
  const withTypeMatch = Boolean(typeLower);
  const costRanks = _rankRowsForCostPricing(rows);
  return rows.slice().sort((a, b) => {
    if (withTypeMatch) {
      const aMatch = String(a.provider_type || '').toLowerCase() === typeLower ? 0 : 1;
      const bMatch = String(b.provider_type || '').toLowerCase() === typeLower ? 0 : 1;
      if (aMatch !== bMatch) return aMatch - bMatch;
    }
    const aEnabled = a.enabled ? 0 : 1;
    const bEnabled = b.enabled ? 0 : 1;
    if (aEnabled !== bEnabled) return aEnabled - bEnabled;
    const rankDiff = costRanks.get(a) - costRanks.get(b);
    if (rankDiff !== 0) return rankDiff;
    const seenDiff = _compareLastSeenDesc(a, b);
    if (seenDiff !== 0) return seenDiff;
    return String(a.id).localeCompare(String(b.id)); // ASC
  })[0];
}

function findModelRegistryForUsage({ providerType, providerId, modelId, modelRegistryId } = {}) {
  const db = getDb();
  const registryKey = String(modelRegistryId || '').trim();
  if (registryKey) {
    const row = db.prepare(`
      SELECT mr.*, mp.name AS provider_name, mp.type AS provider_type
      FROM model_registry mr
      LEFT JOIN model_providers mp ON mr.provider_id = mp.id
      WHERE mr.id = ?
      LIMIT 1
    `).get(registryKey);
    if (row) return row;
  }

  const model = String(modelId || '').trim();
  if (!model) return null;
  const modelLower = model.toLowerCase();
  const typeLower = String(providerType || '').trim().toLowerCase();
  const providerKey = String(providerId || '').trim();
  const where = ['(lower(mr.model_id) = ? OR lower(mr.id) = ?)'];
  const params = [modelLower, modelLower];
  if (providerKey) {
    where.push('mr.provider_id = ?');
    params.push(providerKey);
  } else if (typeLower) {
    where.push('lower(mp.type) = ?');
    params.push(typeLower);
  }
  const rows = db.prepare(`
    SELECT mr.*, mp.name AS provider_name, mp.type AS provider_type
    FROM model_registry mr
    LEFT JOIN model_providers mp ON mr.provider_id = mp.id
    WHERE ${where.join(' AND ')}
    ORDER BY
      mr.enabled DESC,
      datetime(COALESCE(mr.last_seen_at, '1970-01-01')) DESC,
      mr.id ASC
  `).all(...params);
  if (rows.length) return _sortRegistryCandidates(rows);

  // Last resort for legacy rows that recorded only the executable model id.
  const fallbackRows = db.prepare(`
    SELECT mr.*, mp.name AS provider_name, mp.type AS provider_type
    FROM model_registry mr
    LEFT JOIN model_providers mp ON mr.provider_id = mp.id
    WHERE lower(mr.model_id) = ? OR lower(mr.id) = ?
    ORDER BY
      CASE WHEN ? != '' AND lower(mp.type) = ? THEN 0 ELSE 1 END,
      mr.enabled DESC,
      datetime(COALESCE(mr.last_seen_at, '1970-01-01')) DESC,
      mr.id ASC
  `).all(modelLower, modelLower, typeLower, typeLower);
  return fallbackRows.length ? _sortRegistryCandidates(fallbackRows, { typeLower }) : null;
}

const _LOCAL_FREE_USAGE_PROVIDER_TYPES = new Set(['ollama']);
const _LOCAL_FREE_USAGE_PROVIDER_SQL = "lower(COALESCE(provider_type, '')) IN ('ollama')";
const _LEDGER_EFFECTIVE_COST_SQL = `CASE WHEN cost_usd IS NULL AND ${_LOCAL_FREE_USAGE_PROVIDER_SQL} THEN 0 ELSE cost_usd END`;
const _LEDGER_EFFECTIVE_COST_SOURCE_SQL = `CASE WHEN cost_usd IS NULL AND ${_LOCAL_FREE_USAGE_PROVIDER_SQL} THEN 'local_free' ELSE cost_source END`;
const _LEDGER_MISSING_COST_ROWS_SQL = `SUM(CASE WHEN cost_usd IS NULL AND NOT (${_LOCAL_FREE_USAGE_PROVIDER_SQL}) THEN 1 ELSE 0 END)`;

function _isLocalFreeUsageProvider(providerType) {
  const normalized = String(providerType || '').trim().toLowerCase();
  return _LOCAL_FREE_USAGE_PROVIDER_TYPES.has(normalized);
}

// Every reader of cost goes through the one precedence — the
// registry row's OWN cost columns (a route override) first, then
// model_facts (via the local duplicate resolver above — see its header
// comment for why this cannot import lib/model-facts.js directly), then the
// shared bundled fallback table (unrelated to either resolver, kept as the
// final rung it always was), then genuinely missing. costSource is one of
// 'model_registry' (a route override) | 'model-facts' | a bundled-fallback
// source | 'local_free' | 'missing_model_registry' | 'missing_model' — the
// 'missing_model_registry' string is kept verbatim (not renamed to
// 'missing') because tests-integration/model-usage-ledger.test.js and
// tests-integration/coding-prompt-manifest-integration.test.js assert it.
function estimateModelUsageCost({
  providerType,
  providerId,
  modelId,
  modelRegistryId,
  inputTokens,
  outputTokens,
  cachedInputTokens,
  cacheWriteInputTokens,
  reasoningOutputTokens,
} = {}) {
  const registry = findModelRegistryForUsage({ providerType, providerId, modelId, modelRegistryId });
  const usage = {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cacheWriteInputTokens,
    reasoningOutputTokens,
  };
  const resolvedProviderType = registry?.provider_type || providerType || null;
  const result = {
    costUsd: null,
    costSource: 'missing_price',
    costFormula: 'missing_price',
    cost_formula: 'missing_price',
    modelRegistryId: registry?.id || modelRegistryId || null,
    providerId: registry?.provider_id || providerId || null,
    providerType: resolvedProviderType,
    gatewayType: registry?.gateway_type || null,
  };
  const overrideRates = registry ? ratesFromRow(registry, 'model_registry') : null;
  const factsRates = overrideRates ? null : _modelFactsCostRatesFor(modelId);
  const rates = overrideRates || factsRates;
  if (rates) {
    const priced = priceUsage(usage, rates);
    result.costUsd = priced.costUsd;
    result.costSource = overrideRates ? (rates.source || 'model_registry') : 'model-facts';
    result.costFormula = priced.costFormula;
    result.cost_formula = priced.costFormula;
    return result;
  }
  if (_isLocalFreeUsageProvider(resolvedProviderType)) {
    result.costUsd = 0;
    result.costSource = 'local_free';
    result.costFormula = 'local_free';
    result.cost_formula = 'local_free';
    return result;
  }
  const fallbackRates = fallbackRatesFor(modelId, { providerType: resolvedProviderType });
  if (fallbackRates) {
    const priced = priceUsage(usage, fallbackRates);
    result.costUsd = priced.costUsd;
    result.costSource = fallbackRates.source || 'list_price_fallback';
    result.costFormula = priced.costFormula;
    result.cost_formula = priced.costFormula;
    return result;
  }
  // A registry row exists but priced nothing (route override, model_facts,
  // AND the bundled fallback table all came back empty) → 'missing_price'
  // (already the default above); NO registry row at all is the distinct
  // 'missing_model_registry'/'missing_model' case.
  if (!registry) {
    result.costSource = (modelId || modelRegistryId) ? 'missing_model_registry' : 'missing_model';
    result.costFormula = 'missing_model_registry';
    result.cost_formula = 'missing_model_registry';
  }
  return result;
}

function recordModelUsage({
  id,
  occurredAt,
  source = 'memda.chat',
  feature,
  sessionId,
  branchId,
  messageId,
  requestId,
  providerType,
  providerId,
  modelId,
  modelRegistryId,
  gatewayType,
  routeLabel,
  usage,
  inputTokens,
  outputTokens,
  cachedInputTokens,
  cacheWriteInputTokens,
  cacheWrite5mInputTokens,
  cacheWrite1hInputTokens,
  reasoningOutputTokens,
  latencyMs,
  stopReason,
  status,
  errorType,
  costUsd,
  costSource,
  workflowId,
  workflowRunId,
  workflowNodeId,
  reasoningEffort,
  originPromptId,
  agentRunId,
  parentAgentRunId,
  executionId,
  requestedModel,
  requestedModelId,
  usageFinal,
  normalizationVersion,
  metadata,
  provenance,
} = {}) {
  const db = getDb();
  const normalizedSource = String(source || 'memda.chat').trim() || 'memda.chat';
  const normalizedRequestId = requestId == null ? null : String(requestId).trim();
  const existing = normalizedRequestId
    ? db.prepare('SELECT * FROM model_usage_ledger WHERE source = ? AND request_id = ?').get(normalizedSource, normalizedRequestId)
    : null;

  const rawUsage = usage && typeof usage === 'object' ? usage : {};
  const cacheWrite5m = _optionalNonNegativeInteger(cacheWrite5mInputTokens
    ?? rawUsage.cache_write_5m_input_tokens ?? rawUsage.cacheWrite5mInputTokens
    ?? rawUsage.cache_creation?.ephemeral_5m_input_tokens
    ?? rawUsage.cache_creation_input_tokens_details?.ephemeral_5m_input_tokens);
  const cacheWrite1h = _optionalNonNegativeInteger(cacheWrite1hInputTokens
    ?? rawUsage.cache_write_1h_input_tokens ?? rawUsage.cacheWrite1hInputTokens
    ?? rawUsage.cache_creation?.ephemeral_1h_input_tokens
    ?? rawUsage.cache_creation_input_tokens_details?.ephemeral_1h_input_tokens);
  const hasReportedCacheWrite = cacheWriteInputTokens != null
    || rawUsage.cache_creation_input_tokens != null || rawUsage.cacheCreationInputTokens != null
    || rawUsage.cache_write_input_tokens != null || rawUsage.cacheWriteInputTokens != null
    || rawUsage.cache_write != null || rawUsage.cacheWrite != null
    || rawUsage.input_tokens_details?.cache_write_tokens != null;
  const ttlCacheWriteTotal = (cacheWrite5m || 0) + (cacheWrite1h || 0);
  const effectiveCacheWriteInputTokens = hasReportedCacheWrite
    ? cacheWriteInputTokens
    : ((cacheWrite5m != null || cacheWrite1h != null) ? ttlCacheWriteTotal : undefined);
  const tokens = _normalizeUsageTokens({ usage, inputTokens, outputTokens, cachedInputTokens,
    cacheWriteInputTokens: effectiveCacheWriteInputTokens, reasoningOutputTokens });
  const metadataObject = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
  const lineage = {
    originPromptId: originPromptId ?? metadataObject.originPromptId ?? null,
    agentRunId: agentRunId ?? metadataObject.agentRunId ?? null,
    parentAgentRunId: parentAgentRunId ?? metadataObject.parentAgentRunId ?? null,
    executionId: executionId ?? metadataObject.executionId ?? null,
    requestedModel: requestedModelId ?? requestedModel ?? metadataObject.requestedModel ?? null,
  };
  const usageFinalValue = usageFinal === undefined ? null : (usageFinal ? 1 : 0);
  const allowedRawUsage = _allowlistedRawUsage(rawUsage);
  const rawUsageJson = Object.keys(allowedRawUsage).length ? JSON.stringify(allowedRawUsage) : null;
  const explicitCost = _finiteNumberOrNull(costUsd);
  const estimate = explicitCost == null
    ? estimateModelUsageCost({
      providerType,
      providerId,
      modelId,
      modelRegistryId,
      inputTokens: tokens.inputTokens,
      outputTokens: tokens.outputTokens,
      cachedInputTokens: tokens.cachedInputTokens,
      cacheWriteInputTokens: tokens.cacheWriteInputTokens,
      reasoningOutputTokens: tokens.reasoningOutputTokens,
    })
    : {
      costUsd: explicitCost,
      costSource: _isLocalFreeUsageProvider(providerType) && explicitCost === 0 ? 'local_free' : (costSource || 'explicit'),
      costFormula: costSource || 'explicit',
      cost_formula: costSource || 'explicit',
      modelRegistryId: modelRegistryId || null,
      providerId: providerId || null,
      providerType: providerType || null,
      gatewayType: gatewayType || null,
    };
  const resolvedCostSource = estimate.costSource === 'local_free'
    ? 'local_free'
    : (costSource || estimate.costSource || null);
  let rowMetadata = metadata;
  if (estimate.costFormula || estimate.cost_formula) {
    const formula = estimate.costFormula || estimate.cost_formula;
    if (rowMetadata == null || (typeof rowMetadata === 'object' && !Array.isArray(rowMetadata))) {
      rowMetadata = { ...(rowMetadata || {}), cost_formula: formula };
    }
  }

  if (_usageInputIncludesCache(rawUsage, inputTokens)) {
    rowMetadata = (rowMetadata == null || (typeof rowMetadata === 'object' && !Array.isArray(rowMetadata)))
      ? { ...(rowMetadata || {}), context_basis: 'inclusive_provider_input' }
      : rowMetadata;
  }

  if (existing) {
    const sameIdentity = (column, value, lower = false) => value == null || value === ''
      || (lower ? String(existing[column] || '').toLowerCase() === String(value).toLowerCase() : String(existing[column] || '') === String(value));
    if (!sameIdentity('session_id', sessionId)
      || !sameIdentity('provider_type', providerType, true)
      || !sameIdentity('provider_id', providerId)
      || !sameIdentity('model_id', modelId)) {
      return _parseLedgerMetadata({ ...existing, duplicate: true, identity_conflict: true });
    }
    const sameEvidence = existing.input_tokens === tokens.inputTokens
      && existing.output_tokens === tokens.outputTokens
      && existing.total_tokens === tokens.totalTokens
      && existing.cached_input_tokens === tokens.cachedInputTokens
      && (existing.cache_write_input_tokens ?? 0) === tokens.cacheWriteInputTokens
      && (existing.cache_write_5m_input_tokens ?? null) === cacheWrite5m
      && (existing.cache_write_1h_input_tokens ?? null) === cacheWrite1h;
    if (existing.usage_final === 0 && usageFinalValue === 1) {
      const prior = _parseLedgerMetadata({ ...existing });
      if (prior.metadata && typeof prior.metadata === 'object' && typeof rowMetadata === 'object' && !Array.isArray(rowMetadata)) {
        rowMetadata = { ...prior.metadata, ...rowMetadata };
      }
      db.prepare(`
        UPDATE model_usage_ledger SET
          input_tokens = ?, output_tokens = ?, total_tokens = ?, cached_input_tokens = ?,
          cache_write_input_tokens = ?, cache_write_5m_input_tokens = ?, cache_write_1h_input_tokens = ?, reasoning_output_tokens = ?,
          cost_usd = ?, cost_source = ?, usage_final = 1, normalization_version = ?, raw_usage_json = ?, metadata = ?
          , origin_prompt_id = COALESCE(?, origin_prompt_id), agent_run_id = COALESCE(?, agent_run_id),
          parent_agent_run_id = COALESCE(?, parent_agent_run_id), execution_id = COALESCE(?, execution_id),
          requested_model_id = COALESCE(?, requested_model_id)
        WHERE id = ?
      `).run(tokens.inputTokens, tokens.outputTokens, tokens.totalTokens, tokens.cachedInputTokens,
        tokens.cacheWriteInputTokens, cacheWrite5m, cacheWrite1h, tokens.reasoningOutputTokens,
        estimate.costUsd, resolvedCostSource, normalizationVersion || null, rawUsageJson, _ledgerMetadata(rowMetadata),
        lineage.originPromptId, lineage.agentRunId, lineage.parentAgentRunId, lineage.executionId, lineage.requestedModel, existing.id);
      return _parseLedgerMetadata({ ...db.prepare('SELECT * FROM model_usage_ledger WHERE id = ?').get(existing.id), revised: true });
    }
    if (existing.usage_final === 1 && !sameEvidence) {
      return _parseLedgerMetadata({ ...existing, duplicate: true, finality_conflict: true });
    }
    return _parseLedgerMetadata({ ...existing, duplicate: true });
  }

  const rowId = id || uuidv4();
  const artifactProvenance = _conversationArtifactProvenance(db, sessionId, provenance, {
    artifactStore: 'model_usage_ledger', artifactType: 'model_usage', artifactId: rowId,
  });
  const insert = db.prepare(`
    INSERT INTO model_usage_ledger (
      id, occurred_at, source, feature, session_id, branch_id, message_id, request_id,
      provider_type, provider_id, model_id, model_registry_id, gateway_type, route_label,
      input_tokens, output_tokens, total_tokens, cached_input_tokens, cache_write_input_tokens,
      cache_write_5m_input_tokens, cache_write_1h_input_tokens, reasoning_output_tokens,
      latency_ms, stop_reason, status, error_type, cost_usd, cost_source,
      workflow_id, workflow_run_id, workflow_node_id, reasoning_effort,
      origin_prompt_id, agent_run_id, parent_agent_run_id, execution_id, requested_model_id,
      usage_final, normalization_version, raw_usage_json, metadata
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const write = () => {
    insert.run(
      rowId,
      occurredAt || new Date().toISOString(),
      normalizedSource,
      feature || null,
      sessionId || null,
      branchId || null,
      messageId || null,
      normalizedRequestId || null,
      providerType || estimate.providerType || null,
      providerId || estimate.providerId || null,
      modelId || null,
      modelRegistryId || estimate.modelRegistryId || null,
      gatewayType || estimate.gatewayType || null,
      routeLabel || null,
      tokens.inputTokens,
      tokens.outputTokens,
      tokens.totalTokens,
      tokens.cachedInputTokens,
      tokens.cacheWriteInputTokens,
      cacheWrite5m,
      cacheWrite1h,
      tokens.reasoningOutputTokens,
      latencyMs == null ? null : _nonNegativeInteger(latencyMs),
      stopReason || null,
      status || 'success',
      errorType || null,
      estimate.costUsd,
      resolvedCostSource,
      workflowId || null,
      workflowRunId || null,
      workflowNodeId || null,
      reasoningEffort || null,
      lineage.originPromptId,
      lineage.agentRunId,
      lineage.parentAgentRunId,
      lineage.executionId,
      lineage.requestedModel,
      usageFinalValue,
      normalizationVersion || null,
      rawUsageJson,
      _ledgerMetadata(rowMetadata),
    );
    if (artifactProvenance) registerPromptArtifactProvenance(artifactProvenance);
  };
  try {
    if (artifactProvenance && !db.inTransaction) db.transaction(write).immediate();
    else write();
  } catch (err) {
    if (normalizedRequestId && /UNIQUE constraint failed/.test(String(err.message || ''))) {
      const existing = db.prepare('SELECT * FROM model_usage_ledger WHERE source = ? AND request_id = ?').get(normalizedSource, normalizedRequestId);
      if (existing) return _parseLedgerMetadata({ ...existing, duplicate: true });
    }
    throw err;
  }
  return _parseLedgerMetadata(db.prepare('SELECT * FROM model_usage_ledger WHERE id = ?').get(rowId));
}

function getModelUsageLedgerEntry(id) {
  const row = getDb().prepare('SELECT * FROM model_usage_ledger WHERE id = ?').get(id);
  return row ? _parseLedgerMetadata(row) : null;
}

function _modelUsageWhere(filters = {}) {
  const clauses = [];
  const params = [];
  const addEq = (column, value, lower = false) => {
    const text = String(value || '').trim();
    if (!text) return;
    if (lower) {
      clauses.push(`lower(${column}) = ?`);
      params.push(text.toLowerCase());
    } else {
      clauses.push(`${column} = ?`);
      params.push(text);
    }
  };
  addEq('session_id', filters.sessionId || filters.session_id);
  addEq('provider_type', filters.providerType || filters.provider_type || filters.provider, true);
  addEq('provider_id', filters.providerId || filters.provider_id);
  addEq('model_id', filters.modelId || filters.model_id || filters.model, true);
  addEq('model_registry_id', filters.modelRegistryId || filters.model_registry_id);
  addEq('source', filters.source);
  if (filters.since) {
    clauses.push('occurred_at >= ?');
    params.push(String(filters.since));
  }
  if (filters.until) {
    clauses.push('occurred_at <= ?');
    params.push(String(filters.until));
  }
  return {
    where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '',
    params,
  };
}

function listModelUsageLedger(filters = {}) {
  const { where, params } = _modelUsageWhere(filters);
  const limit = Math.max(1, Math.min(1000, _nonNegativeInteger(filters.limit) || 100));
  const rows = getDb().prepare(`
    SELECT *
    FROM model_usage_ledger
    ${where}
    ORDER BY datetime(occurred_at) DESC, id DESC
    LIMIT ?
  `).all(...params, limit);
  return rows.map((row) => _parseLedgerMetadata(row));
}

function summarizeModelUsageLedger(filters = {}) {
  const { where, params } = _modelUsageWhere(filters);
  const rows = getDb().prepare(`
    SELECT
      date(occurred_at) AS day,
      provider_type,
      model_id,
      model_registry_id,
      COUNT(*) AS calls,
      SUM(input_tokens) AS input_tokens,
      SUM(output_tokens) AS output_tokens,
      SUM(total_tokens) AS total_tokens,
      SUM(cached_input_tokens) AS cached_input_tokens,
      SUM(reasoning_output_tokens) AS reasoning_output_tokens,
      SUM(${_LEDGER_EFFECTIVE_COST_SQL}) AS cost_usd,
      ${_LEDGER_MISSING_COST_ROWS_SQL} AS missing_cost_rows,
      MIN(occurred_at) AS first_seen_at,
      MAX(occurred_at) AS last_seen_at
    FROM model_usage_ledger
    ${where}
    GROUP BY date(occurred_at), provider_type, model_id, model_registry_id
    ORDER BY datetime(last_seen_at) DESC, provider_type, model_id
  `).all(...params);
  return rows;
}

// Flexible per-bucket rollup over the usage ledger. `groupBy` is any subset of the
// whitelisted keys below (array or comma string); unknown keys are dropped. This powers
// the AI Providers "Usage" tab: group by `source` (process), `feature` (task), `model_id`,
// `day` (trend), etc. Column names are whitelisted — never interpolated from user input.
const _USAGE_BUCKET_COLUMNS = {
  source: 'source',
  feature: 'feature',
  model_id: 'model_id',
  provider_type: 'provider_type',
  provider_id: 'provider_id',
  model_registry_id: 'model_registry_id',
  gateway_type: 'gateway_type',
  route_label: 'route_label',
  cost_source: _LEDGER_EFFECTIVE_COST_SOURCE_SQL,
  session_id: 'session_id',
  day: "date(occurred_at)",
};
function summarizeModelUsageBuckets(filters = {}, { groupBy } = {}) {
  const requested = Array.isArray(groupBy)
    ? groupBy
    : String(groupBy || '').split(',');
  const keys = [];
  for (const raw of requested) {
    const key = String(raw || '').trim().toLowerCase();
    if (_USAGE_BUCKET_COLUMNS[key] && !keys.includes(key)) keys.push(key);
  }
  if (!keys.length) keys.push('source');
  const { where, params } = _modelUsageWhere(filters);
  const selectCols = keys.map((k) => `${_USAGE_BUCKET_COLUMNS[k]} AS ${k}`).join(',\n      ');
  const groupCols = keys.map((k) => _USAGE_BUCKET_COLUMNS[k]).join(', ');
  const rows = getDb().prepare(`
    SELECT
      ${selectCols},
      COUNT(*) AS calls,
      SUM(input_tokens) AS input_tokens,
      SUM(output_tokens) AS output_tokens,
      SUM(total_tokens) AS total_tokens,
      SUM(cached_input_tokens) AS cached_input_tokens,
      SUM(reasoning_output_tokens) AS reasoning_output_tokens,
      SUM(${_LEDGER_EFFECTIVE_COST_SQL}) AS cost_usd,
      ${_LEDGER_MISSING_COST_ROWS_SQL} AS missing_cost_rows,
      MIN(occurred_at) AS first_seen_at,
      MAX(occurred_at) AS last_seen_at
    FROM model_usage_ledger
    ${where}
    GROUP BY ${groupCols}
    ORDER BY total_tokens DESC, calls DESC
  `).all(...params);
  return rows;
}

// Totals across the whole (filtered) window — a single row of aggregates for the
// scorecard chip and the Usage-tab header. Returns zeros (never null) when empty.
function totalModelUsage(filters = {}) {
  const { where, params } = _modelUsageWhere(filters);
  const row = getDb().prepare(`
    SELECT
      COUNT(*) AS calls,
      COALESCE(SUM(input_tokens), 0) AS input_tokens,
      COALESCE(SUM(output_tokens), 0) AS output_tokens,
      COALESCE(SUM(total_tokens), 0) AS total_tokens,
      COALESCE(SUM(cached_input_tokens), 0) AS cached_input_tokens,
      COALESCE(SUM(reasoning_output_tokens), 0) AS reasoning_output_tokens,
      COALESCE(SUM(${_LEDGER_EFFECTIVE_COST_SQL}), 0) AS cost_usd,
      COALESCE(${_LEDGER_MISSING_COST_ROWS_SQL}, 0) AS missing_cost_rows,
      MIN(occurred_at) AS first_seen_at,
      MAX(occurred_at) AS last_seen_at
    FROM model_usage_ledger
    ${where}
  `).get(...params);
  return row || { calls: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, cached_input_tokens: 0, reasoning_output_tokens: 0, cost_usd: 0, missing_cost_rows: 0 };
}

function _ledgerCountedTokens(row) {
  if (!row) return 0;
  const input = _nonNegativeInteger(row.input_tokens);
  const output = _nonNegativeInteger(row.output_tokens);
  const reasoning = _nonNegativeInteger(row.reasoning_output_tokens);
  return input + output + reasoning;
}

function _usageRouteLabel(row) {
  const provider = String(row?.provider_type || row?.provider_id || '').trim();
  const model = String(row?.model_id || row?.model_registry_id || '').trim();
  if (provider && model) return `${provider} / ${model}`;
  return model || provider || 'unknown route';
}

// The pure canonicalizer/retry/precedence this file used to hand-roll (a
// duplicate of lib/model-facts.js's canonicalModelFactsId +
// resolveModelFacts that had already drifted from it -- this file's
// version required registryRow.context_window/.contextWindow and a `> 0`
// check that the canonical resolver never applied) now lives in
// model-facts-core.js, which has ZERO requires of brain/* or
// lib/model-facts.js. brain/models.js is PART OF brain.js itself
// (createModelsModule is required directly from brain.js), so it still
// cannot require lib/model-facts.js back (that module requires '../brain'
// — confirmed with tools/dependency-lint.js) without closing a real
// module-graph cycle, but the core module carries no such risk.
function _modelFactsRowFor(modelId) {
  return modelFactsCore.lookupFactRowCore(modelId, getModelFacts);
}

// Worker route feed: per-model execution profiles (baseline where none) plus
// the model_facts max_output_tokens fact for each enabled model of a provider,
// plus the display-only per-model pricing.
function workerRouteProfileFacts(providerId, protocol, routeConfigRevision, options = {}) {
  const db = getDb();
  const { buildModelRouteProfileFacts } = require('./model-route-profile-facts');
  const { buildModelDeploymentFacts } = require('./model-deployment-facts');
  return buildModelRouteProfileFacts({
    db,
    providerId,
    protocol,
    routeConfigRevision,
    // The caller (http/model-proxy-providers.js) resolves the route's
    // CLI-expressible effort levels from the same row; anything malformed falls
    // back to [] rather than failing the whole feed read.
    routeReasoningLevels: Array.isArray(options.routeReasoningLevels) ? options.routeReasoningLevels : [],
    getModelOutputFact: (wireModelId, identityId) => modelFactsCore.resolveModelOutputFactCore({ wireModelId, identityId, getFactRow: getModelFacts }),
    getDeploymentFactRow: (canonicalId) => canonicalId ? db.prepare('SELECT * FROM model_facts WHERE model_id = ?').get(canonicalId) || null : null,
    priceModel: _routeModelPricingFor,
    buildDeploymentFacts: buildModelDeploymentFacts,
  });
}

// Display-only per-model rates for the worker route feed, or null when unpriced
// (never 0). Same precedence as usage pricing: the provider's model_registry row, then
// model_facts by route id, then by registry identity id, then the bundled seed fallback
// (which prices a dashed route id like glm-5-3 through the dash-to-dot alias).
function _routeModelPricingFor({ providerId, providerType, modelId, identityId } = {}) {
  const registryRow = findModelRegistryForUsage({ providerId, modelId });
  const rates = (registryRow && ratesFromRow(registryRow, 'model_registry'))
    || _modelFactsCostRatesFor(modelId)
    || (identityId ? _modelFactsCostRatesFor(identityId) : null)
    || fallbackRatesFor(modelId, { providerType });
  return rates ? { input: rates.input, output: rates.output, cacheRead: rates.cacheRead, cacheWrite: rates.cacheWrite, source: rates.source } : null;
}

function _modelFactsCostRatesFor(modelId) {
  const row = _modelFactsRowFor(modelId);
  return row ? ratesFromRow(row, 'model-facts') : null;
}

// Read-only precedence: registry override (already resolved by the caller
// via findModelRegistryForUsage) -> model_facts row -> null. Delegates the
// actual merge to model-facts-core.js's resolveFactsCore so this file's
// answer can never again silently diverge from lib/model-facts.js's own
// resolveModelFacts.
function _resolveContextWindowFacts({ registryRow, modelId } = {}) {
  const result = modelFactsCore.resolveFactsCore({
    modelId,
    overrideRow: registryRow || null,
    getFactRow: getModelFacts,
  });
  return { tokens: result.contextWindow, verified: result.verified, source: result.source.context };
}

function _modelContextWindowForUsageRow(row) {
  const registry = findModelRegistryForUsage({
    providerType: row?.provider_type,
    providerId: row?.provider_id,
    modelId: row?.model_id,
    modelRegistryId: row?.model_registry_id,
  });
  return _resolveContextWindowFacts({ registryRow: registry, modelId: row?.model_id });
}

function summarizeSessionModelUsage({ sessionId } = {}) {
  const id = String(sessionId || '').trim();
  if (!id) return null;
  const db = getDb();
  // Coding turns record under the `memda-<ctmId>` agent-run id, while CTM's token
  // chip queries by the BARE ctm session id (and other callers may pass either
  // form). Treat `<id>` and `memda-<id>` as the same session so the exact ledger
  // is reachable from either key — otherwise the exact-match lookup misses and
  // the chip silently degrades to a prose-only estimate.
  const idCandidates = sessionIds.sessionIdCandidates(id);
  const idPlaceholders = idCandidates.map(() => '?').join(', ');
  const tokenWhere = `
    session_id IN (${idPlaceholders})
    AND (
      input_tokens > 0
      OR output_tokens > 0
      OR total_tokens > 0
      OR cached_input_tokens > 0
      OR cache_write_input_tokens > 0
      OR reasoning_output_tokens > 0
    )
  `;
  const grouped = db.prepare(`
    SELECT
      provider_type,
      provider_id,
      model_id,
      model_registry_id,
      gateway_type,
      route_label,
      COUNT(*) AS calls,
      SUM(input_tokens) AS input_tokens,
      SUM(output_tokens) AS output_tokens,
      SUM(total_tokens) AS raw_total_tokens,
      SUM(cached_input_tokens) AS cached_input_tokens,
      SUM(cache_write_input_tokens) AS cache_write_input_tokens,
      SUM(reasoning_output_tokens) AS reasoning_output_tokens,
      SUM(${_LEDGER_EFFECTIVE_COST_SQL}) AS cost_usd,
      ${_LEDGER_MISSING_COST_ROWS_SQL} AS missing_cost_rows,
      MIN(occurred_at) AS first_seen_at,
      MAX(occurred_at) AS last_seen_at
    FROM model_usage_ledger
    WHERE ${tokenWhere}
    GROUP BY provider_type, provider_id, model_id, model_registry_id, gateway_type, route_label
    ORDER BY datetime(last_seen_at) DESC, provider_type, model_id
  `).all(...idCandidates);
  if (!grouped.length) return null;

  const latest = db.prepare(`
    SELECT *
    FROM model_usage_ledger
    WHERE ${tokenWhere}
    ORDER BY datetime(occurred_at) DESC, id DESC
    LIMIT 1
  `).get(...idCandidates) || null;

  let totalTokens = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let cacheWriteInputTokens = 0;
  let processedTotalTokens = 0;
  let reasoningOutputTokens = 0;
  let calls = 0;
  let costUsd = 0;
  let hasCost = false;
  let missingCostRows = 0;
  const routes = grouped.map((row) => {
    const routeTotal = _ledgerCountedTokens(row);
    const rowCost = _finiteNumberOrNull(row.cost_usd);
    const rowMissingCost = _nonNegativeInteger(row.missing_cost_rows);
    totalTokens += routeTotal;
    inputTokens += _nonNegativeInteger(row.input_tokens);
    outputTokens += _nonNegativeInteger(row.output_tokens);
    cachedInputTokens += _nonNegativeInteger(row.cached_input_tokens);
    cacheWriteInputTokens += _nonNegativeInteger(row.cache_write_input_tokens);
    processedTotalTokens += _nonNegativeInteger(row.raw_total_tokens);
    reasoningOutputTokens += _nonNegativeInteger(row.reasoning_output_tokens);
    calls += _nonNegativeInteger(row.calls);
    missingCostRows += rowMissingCost;
    if (rowCost != null) {
      hasCost = true;
      costUsd += rowCost;
    }
    return {
      provider_type: row.provider_type || null,
      provider_id: row.provider_id || null,
      model_id: row.model_id || null,
      model_registry_id: row.model_registry_id || null,
      gateway_type: row.gateway_type || null,
      route_label: row.route_label || _usageRouteLabel(row),
      calls: _nonNegativeInteger(row.calls),
      total_tokens: routeTotal,
      raw_total_tokens: _nonNegativeInteger(row.raw_total_tokens),
      input_tokens: _nonNegativeInteger(row.input_tokens),
      output_tokens: _nonNegativeInteger(row.output_tokens),
      cached_input_tokens: _nonNegativeInteger(row.cached_input_tokens),
      cache_write_input_tokens: _nonNegativeInteger(row.cache_write_input_tokens),
      input_without_cache_hit: _nonNegativeInteger(row.input_tokens) + _nonNegativeInteger(row.cache_write_input_tokens),
      processed_total_tokens: _nonNegativeInteger(row.raw_total_tokens),
      reasoning_output_tokens: _nonNegativeInteger(row.reasoning_output_tokens),
      cost_usd: rowCost,
      missing_cost_rows: rowMissingCost,
      first_seen_at: row.first_seen_at || null,
      last_seen_at: row.last_seen_at || null,
    };
  });

  const latestMetadata = latest ? _parseLedgerMetadata({ ...latest }).metadata : null;
  const usesInclusiveInputFootprint = latestMetadata
    && typeof latestMetadata === 'object'
    && latestMetadata.context_basis === 'inclusive_provider_input';
  const latestContextTokens = latest
    ? (usesInclusiveInputFootprint
      ? _nonNegativeInteger(latest.input_tokens) + _nonNegativeInteger(latest.cached_input_tokens) + _nonNegativeInteger(latest.cache_write_input_tokens)
      : Math.max(
        _nonNegativeInteger(latest.total_tokens),
        _nonNegativeInteger(latest.input_tokens) + _nonNegativeInteger(latest.output_tokens) + _nonNegativeInteger(latest.reasoning_output_tokens),
      ))
    : 0;
  // The one resolver's precedence (route override -> model_facts ->
  // unknown) — never a bundled-catalog guess, never a bare 0 masquerading
  // as "no window" (that collided with a genuinely free/zero-cost model).
  const windowFacts = latest
    ? _modelContextWindowForUsageRow(latest)
    : { tokens: null, verified: false, source: 'unknown' };
  const contextWindow = windowFacts.tokens;
  const contextPct = contextWindow != null
    ? Math.round((Math.min(latestContextTokens, contextWindow) / contextWindow) * 100)
    : null;

  return {
    session_id: id,
    source: 'memda-ledger',
    exact: true,
    calls,
    total_tokens: totalTokens,
    total_definition: 'legacy_non_cache_read',
    processed_total_tokens: processedTotalTokens,
    processed_definition: 'inclusive_provider_usage',
    label: _compactUsageTokens(totalTokens),
    context_tokens: latestContextTokens,
    latest_context_tokens: latestContextTokens,
    context_window: contextWindow,
    context_pct: contextPct,
    capacity_verified: windowFacts.verified,
    window_source: windowFacts.source,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cached_input_tokens: cachedInputTokens,
    cache_write_input_tokens: cacheWriteInputTokens,
    input_without_cache_hit: inputTokens + cacheWriteInputTokens,
    reasoning_output_tokens: reasoningOutputTokens,
    cost_usd: hasCost ? costUsd : null,
    missing_cost_rows: missingCostRows,
    latest_provider_type: latest?.provider_type || null,
    latest_provider_id: latest?.provider_id || null,
    latest_model_id: latest?.model_id || null,
    latest_model_registry_id: latest?.model_registry_id || null,
    latest_at: latest?.occurred_at || null,
    context_basis: usesInclusiveInputFootprint ? 'inclusive_provider_input' : 'legacy_total',
    routes,
  };
}

// -- Model Evaluations --

function getEvaluationDaysCutoff(days) {
  const numericDays = Number(days);
  if (!Number.isFinite(numericDays) || numericDays <= 0) return null;
  return new Date(Date.now() - numericDays * 86400000).toISOString();
}

function insertModelEvaluation({ modelRegistryId, taskType, qualityScore, latencyMs, inputTokens, outputTokens, costEstimate, wasSelected, quorumId }) {
  if (!modelRegistryId || !taskType) throw new Error('Evaluation requires modelRegistryId, taskType');
  const result = getDb().prepare(`
    INSERT INTO model_evaluations (model_registry_id, task_type, quality_score, latency_ms, input_tokens, output_tokens, cost_estimate, was_selected, quorum_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(modelRegistryId, taskType, qualityScore || null, latencyMs || null, inputTokens || null, outputTokens || null, costEstimate || null, wasSelected ? 1 : 0, quorumId || null);
  return result.lastInsertRowid;
}

function getModelScorecard(modelRegistryId, days = 30) {
  const cutoff = getEvaluationDaysCutoff(days);
  let where = 'model_registry_id = ?';
  const params = [modelRegistryId];
  if (cutoff) {
    where += ' AND created_at >= ?';
    params.push(cutoff);
  }
  return getDb().prepare(`
    SELECT
      COUNT(*) AS total_evals,
      AVG(quality_score) AS avg_quality,
      AVG(latency_ms) AS avg_latency_ms,
      SUM(cost_estimate) AS total_cost,
      SUM(CASE WHEN was_selected = 1 THEN 1 ELSE 0 END) AS wins
    FROM model_evaluations
    WHERE ${where}
  `).get(...params);
}

// Batched scorecard: one GROUP BY for ALL models instead of N per-model queries
// (the scorecard tab has thousands of models). Returns a Map keyed by
// model_registry_id with the SAME column shape as getModelScorecard(); callers
// skip models with no evaluations (absent from the map).
function getModelScorecardsBatch(days = 30) {
  const cutoff = getEvaluationDaysCutoff(days);
  const where = cutoff ? 'WHERE created_at >= ?' : '';
  const params = cutoff ? [cutoff] : [];
  const rows = getDb().prepare(`
    SELECT
      model_registry_id AS id,
      COUNT(*) AS total_evals,
      AVG(quality_score) AS avg_quality,
      AVG(latency_ms) AS avg_latency_ms,
      SUM(cost_estimate) AS total_cost,
      SUM(CASE WHEN was_selected = 1 THEN 1 ELSE 0 END) AS wins
    FROM model_evaluations
    ${where}
    GROUP BY model_registry_id
  `).all(...params);
  const map = new Map();
  for (const row of rows) {
    const id = row.id;
    delete row.id;
    map.set(id, row);
  }
  return map;
}

function getModelScorecardForTask(modelRegistryId, taskType, days = 30) {
  const cutoff = getEvaluationDaysCutoff(days);
  let where = 'model_registry_id = ? AND task_type = ?';
  const params = [modelRegistryId, taskType];
  if (cutoff) {
    where += ' AND created_at >= ?';
    params.push(cutoff);
  }
  return getDb().prepare(`
    SELECT
      COUNT(*) AS total_evals,
      AVG(quality_score) AS avg_quality,
      AVG(latency_ms) AS avg_latency_ms,
      SUM(cost_estimate) AS total_cost,
      SUM(CASE WHEN was_selected = 1 THEN 1 ELSE 0 END) AS wins
    FROM model_evaluations
    WHERE ${where}
  `).get(...params);
}

function insertAgentRunnerEvaluation({
  runnerId,
  providerType,
  modelId,
  taskType,
  phase,
  qualityScore,
  latencyMs,
  testsPassed,
  reviewVerdict,
  retries,
  filesChanged,
  costEstimate,
  wasSelected,
}) {
  if (!runnerId) throw new Error('Agent runner evaluation requires runnerId');
  if (!taskType) throw new Error('Agent runner evaluation requires taskType');
  const result = getDb().prepare(`
    INSERT INTO agent_runner_evaluations
    (runner_id, provider_type, model_id, task_type, phase, quality_score, latency_ms, tests_passed, review_verdict, retries, files_changed, cost_estimate, was_selected)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    runnerId,
    providerType || null,
    modelId || null,
    taskType,
    phase || null,
    qualityScore ?? null,
    latencyMs ?? null,
    testsPassed == null ? null : (testsPassed ? 1 : 0),
    reviewVerdict || null,
    retries ?? 0,
    filesChanged ?? 0,
    costEstimate ?? null,
    wasSelected ? 1 : 0
  );
  return result.lastInsertRowid;
}

function getAgentRunnerScorecard(runnerId, taskType = null, days = 30) {
  const cutoff = new Date(Date.now() - days * 86400000).toISOString();
  const params = [runnerId, cutoff];
  let taskFilter = '';
  if (taskType) {
    taskFilter = 'AND task_type = ?';
    params.push(taskType);
  }
  return getDb().prepare(`
    SELECT
      COUNT(*) AS total_runs,
      AVG(quality_score) AS avg_quality,
      AVG(latency_ms) AS avg_latency_ms,
      SUM(cost_estimate) AS total_cost,
      SUM(CASE WHEN was_selected = 1 THEN 1 ELSE 0 END) AS selections,
      AVG(CASE WHEN tests_passed IS NULL THEN NULL WHEN tests_passed = 1 THEN 1.0 ELSE 0.0 END) AS test_pass_rate,
      AVG(CASE WHEN review_verdict IS NULL THEN NULL WHEN review_verdict = 'pass' THEN 1.0 ELSE 0.0 END) AS review_pass_rate,
      AVG(CASE
        WHEN tests_passed = 0 THEN 0.0
        WHEN review_verdict IN ('block', 'revise', 'blocker') THEN 0.0
        WHEN tests_passed = 1 OR review_verdict = 'pass' THEN 1.0
        ELSE NULL
      END) AS pass_rate,
      AVG(retries) AS avg_retries,
      SUM(files_changed) AS files_changed
    FROM agent_runner_evaluations
    WHERE runner_id = ? AND created_at >= ? ${taskFilter}
  `).get(...params);
}

// -- Model Defaults --

function setModelDefault(taskType, modelRegistryId, strategy, quorumSize) {
  if (!taskType) throw new Error('Default requires taskType');
  getDb().prepare(`
    INSERT INTO model_defaults (task_type, model_registry_id, strategy, quorum_size, updated_at)
    VALUES (?, ?, ?, ?, datetime('now'))
    ON CONFLICT(task_type) DO UPDATE SET
      model_registry_id = excluded.model_registry_id,
      strategy = excluded.strategy,
      quorum_size = excluded.quorum_size,
      updated_at = datetime('now')
  `).run(taskType, modelRegistryId || null, strategy || 'single', quorumSize || 1);
}

function setTaskModelDefault({ taskType, modelRegistryId, strategy, quorumSize }) {
  if (!taskType) throw new Error('Default requires taskType');
  const db = getDb();
  return runImmediateTransaction(db, () => {
    if (modelRegistryId) {
      const exists = db.prepare('SELECT 1 FROM model_registry WHERE id = ?').get(modelRegistryId);
      if (!exists) throw new Error('model_registry_id does not match any registered model');
    }
    setModelDefault(taskType, modelRegistryId, strategy, quorumSize);
    return {
      task_type: taskType,
      model_registry_id: modelRegistryId || null,
      strategy: strategy || 'single',
      quorum_size: quorumSize || 1,
    };
  });
}

function getModelDefault(taskType) {
  return getDb().prepare('SELECT * FROM model_defaults WHERE task_type = ?').get(taskType) || null;
}

function listModelDefaults() {
  return getDb().prepare(`
    SELECT md.*, mr.display_name AS model_name, mr.model_id, mr.provider_id, mp.name AS provider_name, mp.type AS provider_type
    FROM model_defaults md
    LEFT JOIN model_registry mr ON md.model_registry_id = mr.id
    LEFT JOIN model_providers mp ON mr.provider_id = mp.id
    ORDER BY md.task_type
  `).all();
}

// -- Model Routing Policy --

const DEFAULT_MODEL_ROUTING_POLICY_ID = 'default';
// One persisted route layer: the stored fallback list. 'generated'/'user' are retired.
const VALID_MODEL_ROUTING_ROUTE_SOURCES = new Set(['effective']);

function _normalizeModelRoutingPolicyId(policyId) {
  const id = String(policyId || DEFAULT_MODEL_ROUTING_POLICY_ID).trim();
  return id || DEFAULT_MODEL_ROUTING_POLICY_ID;
}

function _boolToInt(value, fallback = true) {
  if (value === undefined || value === null || value === '') return fallback ? 1 : 0;
  return value === false || value === 0 || value === '0' || String(value).toLowerCase() === 'false' ? 0 : 1;
}

function _routingPolicySettingsFromKv() {
  const rawMode = String(getKv('model_routing_policy_mode') || 'smart').trim().toLowerCase();
  const mode = rawMode === 'strict' ? 'strict' : 'smart';
  return {
    mode,
    cliTailEnabled: _boolToInt(getKv('model_routing_policy_cli_tail'), true),
    finalizationFallbackEnabled: _boolToInt(getKv('model_routing_policy_finalization_fallback'), true),
    lastGeneratedAt: getKv('model_routing_policy_last_refresh_at') || null,
  };
}

function _modelRoutingPolicyRowToPublic(row) {
  if (!row) return null;
  return {
    id: row.id,
    mode: row.mode || 'smart',
    fallback_enabled: (row.mode || 'smart') !== 'strict',
    cli_tail: row.cli_tail_enabled !== 0,
    finalization_fallback: row.finalization_fallback_enabled !== 0,
    generated_refresh_interval_ms: row.generated_refresh_interval_ms == null ? null : Number(row.generated_refresh_interval_ms),
    last_generated_at: row.last_generated_at || null,
    last_effective_at: row.last_effective_at || null,
    last_error: row.last_error || null,
    stale_reason: row.stale_reason || null,
    seeded_at: row.seeded_at || null,
    created_at: row.created_at || null,
    updated_at: row.updated_at || null,
  };
}

// Reads never write, on ANY connection (the read worker's DB is query_only, and no
// read path may create the row either): a missing row reads as its KV seed. Only the
// writers below (updateModelRoutingPolicy / replace / seed) create it.
function ensureModelRoutingPolicy(policyId = DEFAULT_MODEL_ROUTING_POLICY_ID) {
  const id = _normalizeModelRoutingPolicyId(policyId);
  const legacy = _routingPolicySettingsFromKv();
  const seed = { id, mode: legacy.mode, cli_tail_enabled: legacy.cliTailEnabled,
    finalization_fallback_enabled: legacy.finalizationFallbackEnabled, last_generated_at: legacy.lastGeneratedAt };
  const existing = getDb().prepare('SELECT * FROM model_routing_policies WHERE id = ?').get(id);
  return _modelRoutingPolicyRowToPublic(existing || seed);
}

// Writer-side twin of ensureModelRoutingPolicy: creates the row (the routes table
// FK-references it). Never called from a read path.
function _insertModelRoutingPolicyIfMissing(id) {
  const legacy = _routingPolicySettingsFromKv();
  getDb().prepare(`
    INSERT OR IGNORE INTO model_routing_policies
      (id, mode, cli_tail_enabled, finalization_fallback_enabled, last_generated_at, updated_at)
    VALUES (@id, @mode, @cli_tail_enabled, @finalization_fallback_enabled, @last_generated_at, datetime('now'))
  `).run({ id, mode: legacy.mode, cli_tail_enabled: legacy.cliTailEnabled,
    finalization_fallback_enabled: legacy.finalizationFallbackEnabled, last_generated_at: legacy.lastGeneratedAt });
}

function updateModelRoutingPolicy(policyId = DEFAULT_MODEL_ROUTING_POLICY_ID, patch = {}) {
  const id = _normalizeModelRoutingPolicyId(policyId);
  _insertModelRoutingPolicyIfMissing(id);
  const current = getDb().prepare('SELECT * FROM model_routing_policies WHERE id = ?').get(id);
  const next = {
    mode: patch.mode === undefined ? current.mode : String(patch.mode || 'smart').trim().toLowerCase(),
    cliTailEnabled: patch.cli_tail === undefined && patch.cliTail === undefined
      ? current.cli_tail_enabled
      : _boolToInt(patch.cli_tail === undefined ? patch.cliTail : patch.cli_tail, true),
    finalizationFallbackEnabled: patch.finalization_fallback === undefined && patch.finalizationFallback === undefined
      ? current.finalization_fallback_enabled
      : _boolToInt(patch.finalization_fallback === undefined ? patch.finalizationFallback : patch.finalization_fallback, true),
    generatedRefreshIntervalMs: patch.generated_refresh_interval_ms === undefined
      ? current.generated_refresh_interval_ms
      : patch.generated_refresh_interval_ms,
    lastGeneratedAt: patch.last_generated_at === undefined ? current.last_generated_at : patch.last_generated_at,
    lastEffectiveAt: patch.last_effective_at === undefined ? current.last_effective_at : patch.last_effective_at,
    lastError: patch.last_error === undefined ? current.last_error : patch.last_error,
    staleReason: patch.stale_reason === undefined ? current.stale_reason : patch.stale_reason,
    seededAt: patch.seeded_at === undefined ? current.seeded_at : patch.seeded_at,
  };
  if (!['smart', 'strict'].includes(next.mode)) next.mode = 'smart';
  getDb().prepare(`
    UPDATE model_routing_policies
    SET mode = ?,
        cli_tail_enabled = ?,
        finalization_fallback_enabled = ?,
        generated_refresh_interval_ms = ?,
        last_generated_at = ?,
        last_effective_at = ?,
        last_error = ?,
        stale_reason = ?,
        seeded_at = ?,
        updated_at = datetime('now')
    WHERE id = ?
  `).run(
    next.mode,
    next.cliTailEnabled,
    next.finalizationFallbackEnabled,
    next.generatedRefreshIntervalMs == null ? null : Number(next.generatedRefreshIntervalMs),
    next.lastGeneratedAt || null,
    next.lastEffectiveAt || null,
    next.lastError || null,
    next.staleReason || null,
    next.seededAt || null,
    id
  );
  // Mirror the legacy KV contract while client/chat code transitions to the
  // policy row. Existing scripts that read these keys keep working.
  setKv('model_routing_policy_mode', next.mode);
  setKv('model_routing_policy_cli_tail', next.cliTailEnabled ? '1' : '0');
  setKv('model_routing_policy_finalization_fallback', next.finalizationFallbackEnabled ? '1' : '0');
  if (next.lastGeneratedAt) setKv('model_routing_policy_last_refresh_at', next.lastGeneratedAt);
  return ensureModelRoutingPolicy(id);
}

function _safeParseModelRoutingJson(raw, fallback) {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed == null ? fallback : parsed;
  } catch {
    return fallback;
  }
}

function _modelRoutingRouteRowToPublic(row) {
  const health = _safeParseModelRoutingJson(row.health_json, null);
  const metadata = _safeParseModelRoutingJson(row.metadata_json, {});
  return {
    policy_id: row.policy_id,
    policy_source: row.source,
    order: row.route_order,
    provider_id: row.provider_id || null,
    provider_type: row.provider_type || null,
    runtime_type: row.runtime_type || row.provider_type || null,
    provider_name: row.provider_name || null,
    label: row.label || row.provider_name || row.provider_type || null,
    model_registry_id: row.model_registry_id || null,
    model: row.model_id || null,
    model_id: row.model_id || null,
    role: row.role || (row.route_order === 1 ? 'primary' : 'fallback'),
    source: row.candidate_source || null,
    connection_kind: row.connection_kind || null,
    route_policy: row.route_policy || null,
    runtime_access: row.runtime_access || null,
    health_status: row.health_status || (health && health.status) || null,
    health: health || (row.health_status ? { status: row.health_status } : null),
    reason: row.reason || metadata.reason || metadata.excluded_reason || '',
    score: row.score == null ? null : Number(row.score),
    enabled: row.enabled !== 0,
    generated_at: row.generated_at || null,
    updated_at: row.updated_at || null,
    metadata,
  };
}

function listModelRoutingPolicyRoutes(policyId = DEFAULT_MODEL_ROUTING_POLICY_ID, source = null) {
  const id = _normalizeModelRoutingPolicyId(policyId);
  const normalizedSource = source ? String(source).trim().toLowerCase() : null;
  const rows = normalizedSource
    ? getDb().prepare(`
        SELECT * FROM model_routing_policy_routes
        WHERE policy_id = ? AND source = ?
        ORDER BY route_order
      `).all(id, normalizedSource)
    : getDb().prepare(`
        SELECT * FROM model_routing_policy_routes
        WHERE policy_id = ?
        ORDER BY source, route_order
      `).all(id);
  return rows.map(_modelRoutingRouteRowToPublic);
}

function hasModelRoutingPolicyRoutes(policyId = DEFAULT_MODEL_ROUTING_POLICY_ID, source = 'effective') {
  const id = _normalizeModelRoutingPolicyId(policyId);
  const normalizedSource = String(source || 'effective').trim().toLowerCase();
  const row = getDb().prepare(`
    SELECT 1
    FROM model_routing_policy_routes
    WHERE policy_id = ? AND source = ? AND enabled = 1
    LIMIT 1
  `).get(id, normalizedSource);
  return !!row;
}

function _stringOrNull(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text ? text : null;
}

function _jsonOrNull(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value || null;
  try { return JSON.stringify(value); } catch { return null; }
}

function replaceModelRoutingPolicyRoutes(policyId = DEFAULT_MODEL_ROUTING_POLICY_ID, source = 'generated', routes = []) {
  const id = _normalizeModelRoutingPolicyId(policyId);
  const normalizedSource = String(source || '').trim().toLowerCase();
  if (!VALID_MODEL_ROUTING_ROUTE_SOURCES.has(normalizedSource)) {
    throw new Error(`Invalid model routing route source: ${source}`);
  }
  const db = getDb();
  const now = new Date().toISOString();
  return runImmediateTransaction(db, () => {
    _insertModelRoutingPolicyIfMissing(id);
    db.prepare('DELETE FROM model_routing_policy_routes WHERE policy_id = ? AND source = ?').run(id, normalizedSource);
    const insert = db.prepare(`
      INSERT INTO model_routing_policy_routes
        (policy_id, source, route_order, provider_id, provider_type, runtime_type,
         provider_name, label, model_registry_id, model_id, role, candidate_source,
         connection_kind, route_policy, runtime_access, health_status, health_json,
         reason, score, enabled, generated_at, updated_at, metadata_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    let count = 0;
    (Array.isArray(routes) ? routes : []).forEach((route, index) => {
      if (!route) return;
      const providerType = _stringOrNull(route.provider_type || route.providerType || route.type);
      if (!providerType) return;
      const order = count + 1;
      const health = route.health || (route.health_status ? { status: route.health_status } : null);
      const metadata = {
        ...(route.metadata && typeof route.metadata === 'object' ? route.metadata : {}),
      };
      if (route.excluded_reason && metadata.excluded_reason === undefined) metadata.excluded_reason = route.excluded_reason;
      if (route.reason && metadata.reason === undefined) metadata.reason = route.reason;
      insert.run(
        id,
        normalizedSource,
        Number.isFinite(order) ? Math.max(1, Math.trunc(order)) : index + 1,
        _stringOrNull(route.provider_id || route.providerId),
        providerType,
        _stringOrNull(route.runtime_type || route.runtimeType || providerType),
        _stringOrNull(route.provider_name || route.providerName),
        _stringOrNull(route.label || route.provider_name || route.providerName || providerType),
        _stringOrNull(route.model_registry_id || route.modelRegistryId),
        _stringOrNull(route.model_id || route.modelId || route.model),
        _stringOrNull(route.role || (order === 1 ? 'primary' : 'fallback')),
        _stringOrNull(route.candidate_source || route.candidateSource || route.source),
        _stringOrNull(route.connection_kind || route.connectionKind),
        _stringOrNull(route.route_policy || route.routePolicy),
        _stringOrNull(route.runtime_access || route.runtimeAccess),
        _stringOrNull(route.health_status || (health && health.status)),
        _jsonOrNull(health),
        _stringOrNull(route.reason || route.excluded_reason || route.excludedReason),
        route.score == null ? null : Number(route.score),
        route.enabled === false || route.enabled === 0 ? 0 : 1,
        route.generated_at || route.generatedAt || now,
        now,
        _jsonOrNull(Object.keys(metadata).length ? metadata : null)
      );
      count += 1;
    });
    return { policy_id: id, source: normalizedSource, count };
  });
}

// The one-time seed. In ONE transaction: (unless reseed) skip when seeded_at is
// already set, replace the list, stamp seeded_at. Owner-only writer; the routes are
// the computed suggestion (llm/routing-policy.js seedFallbackRoutes).
function seedModelRoutingPolicyRoutes(policyId = DEFAULT_MODEL_ROUTING_POLICY_ID, routes = [], { reseed = false } = {}) {
  const id = _normalizeModelRoutingPolicyId(policyId);
  const db = getDb();
  return runImmediateTransaction(db, () => {
    _insertModelRoutingPolicyIfMissing(id);
    const row = db.prepare('SELECT seeded_at FROM model_routing_policies WHERE id = ?').get(id);
    if (row && row.seeded_at && !reseed) return { policy_id: id, applied: false, count: 0 };
    const result = replaceModelRoutingPolicyRoutes(id, 'effective', routes);
    if (result.count > 0) {
      db.prepare("UPDATE model_routing_policies SET seeded_at = ?, last_effective_at = ?, updated_at = datetime('now') WHERE id = ?")
        .run(new Date().toISOString(), new Date().toISOString(), id);
    }
    return { policy_id: id, applied: true, count: result.count };
  });
}

function getModelRoutingPolicy(policyId = DEFAULT_MODEL_ROUTING_POLICY_ID) {
  const id = _normalizeModelRoutingPolicyId(policyId);
  const policy = ensureModelRoutingPolicy(id);
  const routes = {
    effective: listModelRoutingPolicyRoutes(id, 'effective'),
  };
  return { policy, routes };
}

  return {
    DEFAULT_MODEL_ROUTING_POLICY_ID,
    VALID_AUTH_METHODS,
    VALID_MODEL_ROUTING_ROUTE_SOURCES,
    VALID_PROVIDER_ROUTE_POLICIES,
    _LEDGER_EFFECTIVE_COST_SOURCE_SQL,
    _LEDGER_EFFECTIVE_COST_SQL,
    _LEDGER_MISSING_COST_ROWS_SQL,
    _LOCAL_FREE_USAGE_PROVIDER_SQL,
    _LOCAL_FREE_USAGE_PROVIDER_TYPES,
    _USAGE_BUCKET_COLUMNS,
    _boolToInt,
    _compactUsageTokens,
    _finiteNumberOrNull,
    _isLocalFreeUsageProvider,
    _jsonOrNull,
    _ledgerCountedTokens,
    _ledgerMetadata,
    _modelContextWindowForUsageRow,
    _modelProviderCatalogRank,
    _modelProviderConnectionKind,
    _modelProviderHasCredential,
    _modelProviderMatchesFallbackConnection,
    _modelProviderRoutePolicyKey,
    _modelProviderRouteRank,
    _modelRoutingPolicyRowToPublic,
    _modelRoutingRouteRowToPublic,
    _modelUsageWhere,
    _nonNegativeInteger,
    _normalizeModelRoutingPolicyId,
    _normalizeUsageTokens,
    _parseLedgerMetadata,
    _routingPolicySettingsFromKv,
    _safeParseModelRoutingJson,
    _stringOrNull,
    _usageRouteLabel,
    clearModelRegistryOverrides,
    countModelFacts,
    countModelRegistryByProvider,
    deleteModelProvider,
    deleteModelRegistryByProvider,
    deleteModelRegistryEntry,
    disableModelRegistryEntry,
    disableModelProviderByType,
    enableModelProviderByType,
    ensureModelRoutingPolicy,
    estimateModelUsageCost,
    findModelRegistryForUsage,
    getAgentRunnerScorecard,
    getEvaluationDaysCutoff,
    getModelDefault,
    getModelFacts,
    workerRouteProfileFacts,
    getModelFactsBootCensusRouteCounts,
    getModelProvider,
    getModelProviderWithKey,
    getModelRegistryEntry,
    getModelRoutingPolicy,
    getModelScorecard,
    getModelScorecardForTask,
    getModelScorecardsBatch,
    getModelUsageLedgerEntry,
    getPreferredModelProviderForType,
    getProviderAuthMethod,
    getProviderByType,
    getProviderRoutePolicy,
    hasModelRoutingPolicyRoutes,
    insertAgentRunnerEvaluation,
    insertModelEvaluation,
    listAllModels,
    listEnabledProviders,
    listExecutableModelProvidersByType,
    listModelCountsByProvider,
    listModelDefaults,
    listModelFacts,
    listModelProviders,
    listKeyedProviderIds,
    listModelRoutingPolicyRoutes,
    listModelUsageLedger,
    listModelsByProvider,
    recordModelUsage,
    replaceModelRoutingPolicyRoutes,
    saveSetupProvider,
    seedModelRoutingPolicyRoutes,
    setDefaultProviderSelection,
    setModelDefault,
    setProviderAuthMethod,
    setProviderRoutePolicy,
    setTaskModelDefault,
    sortModelProvidersByRoutePolicy,
    summarizeModelUsageBuckets,
    summarizeModelUsageLedger,
    summarizeSessionModelUsage,
    totalModelUsage,
    updateModelRoutingPolicy,
    upsertModelFacts,
    upsertModelProvider,
    upsertModelRegistryEntry,
  };
}

module.exports = createModelsModule;
