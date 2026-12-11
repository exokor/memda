'use strict';
const S = require('../state');



// One build asks the negative cache about every model; each ask reads the brain
// (KV blob, preferred provider of the type). The build reads each once.
function sharedNegativeCacheOpts(opts = {}) {
  let brain = opts.brain;
  if (!brain) {
    try { brain = require('../../../lib/brain-events').getBrainCapabilities(); } catch { /* expected: no brain mounted; nothing is blocked */ }
  }
  if (!brain) return opts;
  const once = (read) => {
    const memo = new Map();
    return (key) => (memo.has(key) ? memo.get(key) : memo.set(key, read(key)).get(key));
  };
  const shared = { ...brain };
  for (const name of ['getKv', 'getPreferredModelProviderForType']) {
    if (typeof brain[name] === 'function') shared[name] = once((arg) => brain[name](arg));
  }
  return { ...opts, brain: shared };
}

function buildSessionModelCatalog({
  providers = [],
  models = [],
  liveAvailability = null,
  now = () => new Date(),
  // Test-only override for the negative-cache brain lookup (see
  // negative-cache.js's `{ brain, clock }` opts, threaded through
  // coding-availability.js's codingCapabilityReasonWithNegativeCache).
  // Production callers never set this — it defaults to the real brain
  // singleton.
  negativeCacheOpts,
  // Maker route policy ({ [maker]: 'auto'|'direct'|'portkey' }) and route
  // pins ({ [identityId]: registryId }), read once per build by the caller.
  policyByMaker = {},
  prefs = {},
} = {}) {
  const generatedAt = now().toISOString();
  const providerById = new Map();
  const liveProviders = new Map((liveAvailability?.providers || []).map(row => [String(row.id || ''), row]));
  const liveModels = new Map((liveAvailability?.models || []).map(row => [
    `${String(row.provider_id || row.providerId || '')}|${String(row.model_id || row.modelId || row.id || '')}`,
    row,
  ]));

  for (const provider of providers || []) {
    if (!provider || provider.enabled === 0 || provider.enabled === false) continue;
    providerById.set(String(provider.id || ''), normalizeSessionProvider(provider));
  }

  const { groups, hiddenNonChat } = groupSessionRows(models, providerById, { providers: liveProviders, models: liveModels });

  // Pass 2: one sort and one negative-cache lookup per model, not per row.
  const cacheOpts = sharedNegativeCacheOpts(negativeCacheOpts);
  const out = [];
  for (const group of groups.values()) {
    const routeList = S.orderRoutes(group.routes, compareRoutes, { policyByMaker, prefs });
    out.push(sessionModelEntry(group, routeList, cacheOpts, generatedAt));
  }
  out.sort((a, b) => {
    const providerCmp = providerSort(a.provider_type) - providerSort(b.provider_type);
    if (providerCmp) return providerCmp;
    const nameCmp = a.display_name.localeCompare(b.display_name, undefined, { numeric: true });
    if (nameCmp) return nameCmp;
    return a.catalog_id < b.catalog_id ? -1 : a.catalog_id > b.catalog_id ? 1 : 0; // total order: catalog_id is unique
  });

  return {
    source: 'catalog',
    generated_at: generatedAt,
    models: out,
    providers: Array.from(providerById.values()).map(provider => ({
      id: provider.id,
      name: provider.name,
      type: provider.type,
      connection_kind: provider.connection_kind,
      route_policy: provider.route_policy,
      upstream_apis: provider.upstream_apis,
      routable: provider.routable,
      unroutable_reason: provider.unroutable_reason,
      status: liveProviders.get(provider.id)?.status || 'not_checked',
      error: liveProviders.get(provider.id)?.error || null,
    })),
    counts: {
      models: out.length,
      providers: new Set(out.map(model => model.provider_type)).size,
      configured_routes: out.reduce((sum, model) => sum + model.route_count, 0),
      live: out.filter(model => model.live_available).length,
      hidden_non_chat: hiddenNonChat,
    },
  };
}

// Pass 1: each enabled row of an enabled provider becomes a route on its
// canonical model (maker|model id); the model's own fields come from the LAST
// such row. The only row dropped is one whose id/name marks a non-chat family
// (embedding, image, audio...), counted in hiddenNonChat. A chat row that does
// not declare tools stays: pass 2 reports it as `tools_unverified`.
function groupSessionRows(models, providerById, live) {
  const groups = new Map();
  let hiddenNonChat = 0;
  for (const row of models || []) {
    if (!row || row.enabled === 0 || row.enabled === false) continue;
    const provider = providerById.get(String(row.provider_id || row.providerId || ''));
    if (!provider) continue;
    const rawId = row.model_id || row.modelId || row.id;
    const identity = S.rowIdentity(row);
    const providerType = S.canonicalProviderType(rawId, provider.type, identity);
    const modelId = S.canonicalModelId(rawId, provider.type, identity);
    if (!modelId) continue;
    const capabilities = inferSessionCapabilities(row.capabilities, providerType, modelId);
    const capabilityShape = { id: modelId, name: row.display_name || row.displayName || modelId, capabilities };
    if (S.isNonCodingModel(capabilityShape)) { hiddenNonChat += 1; continue; }

    const liveRow = live.models.get(`${provider.id}|${rawId}`) || null;
    const liveProvider = live.providers.get(provider.id) || null;
    const route = {
      registry_id: row.id || row.registry_id || row.registryId || '',
      provider_id: provider.id,
      provider_name: provider.name,
      provider_type: provider.type,
      base_url: provider.base_url,
      model_id: rawId,
      display_name: row.display_name || row.displayName || row.name || '',
      connection_kind: provider.connection_kind,
      connection_label: S.connectionLabel(provider.connection_kind),
      route_policy: provider.route_policy,
      route_rank: routeRank(provider),
      source: row.source || 'registry',
      verification_status: row.verification_status || row.verificationStatus || '',
      has_key: !!provider.has_key,
      is_catalog: !!provider.is_catalog,
      live_status: liveRow ? 'available' : (liveProvider?.status || 'not_checked'),
      live_error: liveProvider?.error || null,
      // identity_id/identity_display_name are stamped by
      // http/model-admin.js's registry read (a model_identity_map join) onto
      // the raw registry row before it reaches here -- pass through so the
      // session picker's dedupe (memda-session.js modelDedupeKey) can group
      // by identity without a separate feed fetch.
      identity_id: row.identity_id || '',
      identity_display_name: row.identity_display_name || '',
      // Every catalog route carries its Bedrock/geography region
      // (`model_identity_map.region`, '' when none), so the shared route
      // ranker's region stage (region-free -> global -> the rest) actually
      // fires. http/model-admin.js's identity join stamps identity_region on
      // the registry row; a row without it (join absent, non-identity row)
      // carries ''.
      region: String(row.identity_region || ''),
      // The route's CLI effort levels for THIS route's model id,
      // off the one producer (llm/worker-route.js routeModelReasoningLevels) --
      // an anthropic-messages passthrough route publishes the Claude matrix for
      // `modelId` instead of the empty chat-translate fragment map.
      reasoning_levels: S.routeModelReasoningLevels({
        type: String(provider.type || '').toLowerCase(),
        upstream_apis: Array.isArray(provider.upstream_apis) ? provider.upstream_apis : [],
        model_id: modelId,
      }),
      reasoning_control: S.resolveReasoningControl({ providerType, modelId }),
    };

    const key = `${providerType}|${modelId}`;
    let group = groups.get(key);
    if (!group) groups.set(key, group = { key, providerType, modelId, routes: [] });
    group.routes.push(route);
    Object.assign(group, { row, live: liveRow, capabilities, capabilityShape });
  }
  return { groups, hiddenNonChat };
}

// The preferred route's context window, resolved exactly like lib/model-facts.js's
// resolveModelFacts ({ modelId, providerId }) -- route override row (model_registry
// max_context_tokens) outranks the model_facts row, which outranks null -- but through the
// cycle-free core instead of that module's own brain require (see the require-site comment above).
// Never a floor or a guess: only a positive number is returned; a missing row, null/0/negative or
// non-numeric value is null. Every read is defensive: no brain mounted / a closed DB / a
// mid-migration table all read as "no fact", never a thrown catalog build (this is the picker's
// badge, and a missing fact must not break the whole catalog). `cacheOpts.brain` is the same
// injected-brain seam the negative cache uses (buildSessionModelCatalog's negativeCacheOpts), so a
// hermetic unit test can supply facts with no real DB; production omits it and the real brain
// singleton (lib/brain-events) is used.
function contextWindowForPreferred(preferred, modelId, cacheOpts) {
  if (!preferred) return null;
  let brain = cacheOpts?.brain || null;
  if (!brain) {
    try { brain = require('../../../lib/brain-events').getBrainCapabilities(); } catch { brain = null; /* expected: brain.js not loaded in this process (unit test / standalone install); no facts available */ }
  }
  if (!brain) return null;
  const factsModelId = preferred.model_id || modelId;
  try {
    // The override-row read lives INSIDE the try: it is a brain DB read (model_registry), so a
    // closed DB / missing table must read as "no fact" here too, not throw out of the catalog build.
    const overrideRow = (typeof brain.getModelRegistryEntry === 'function' && preferred.provider_id)
      ? (brain.getModelRegistryEntry(`${preferred.provider_id}:${factsModelId}`) || null)
      : null;
    const facts = S.modelFactsCore.resolveFactsCore({
      modelId: factsModelId,
      overrideRow,
      getFactRow: (id) => (typeof brain.getModelFacts === 'function' ? brain.getModelFacts(id) : null),
    });
    return Number.isFinite(facts.contextWindow) && facts.contextWindow > 0 ? facts.contextWindow : null;
  } catch { return null; /* expected: defensive facts read (closed DB / missing table); a lookup failure must not break the catalog build */ }
}

function compareRoutes(a, b) {
  return a.route_rank - b.route_rank
    || catalogRouteRank(a) - catalogRouteRank(b)
    || String(a.provider_name).localeCompare(String(b.provider_name))
    // The same region stage route-rank.js's comparator runs, applied
    // here too because this pre-sort decides the order of every route the
    // identity ranker does NOT rank (policy-excluded offers, and every route
    // of an identity-less group) — without it `au.` wins the tail by
    // registry_id.localeCompare. region-free first, then `global.`, then the
    // rest; no home-geography preference.
    || regionRankOf(a) - regionRankOf(b)
    || String(a.registry_id).localeCompare(String(b.registry_id));
}

// Region-free 0, `global` 1, any other region 2 — the identical ladder
// packages/agent/llm/route-rank.js's makeRowComparator uses, kept in one shape so the
// two comparators can never drift.
function regionRankOf(route = {}) {
  return !route.region ? 0 : (route.region === 'global' ? 1 : 2);
}

function sessionModelEntry({ key, providerType, modelId, row, live, capabilities, capabilityShape }, routeList, cacheOpts, generatedAt) {
  let codingReason = S.codingCapabilityReasonWithNegativeCache(capabilityShape, providerType, cacheOpts);
  // A structural miss (tools not declared) keeps the model selectable; a
  // negative-cache block keeps its own actionable text.
  if (!codingReason.ok && !codingReason.blocked) codingReason = { ok: false, reason: 'tools_unverified' };
  const preferred = routeList[0];
  return {
    id: key,
    catalog_id: key,
    model_id: modelId,
    // Once one item groups every route of an identity, the item's label
    // is that identity's display name ("Claude Opus 5.5"), not the raw
    // display_name of whichever route happened to sort first (`au.anthropic…`).
    // A group with no identity display name keeps today's label.
    display_name: preferred.identity_display_name || displayNameForSessionModel(preferred, modelId),
    provider_type: providerType,
    provider_name: S.PROVIDER_LABELS[providerType] || S.makerLabel(providerType),
    capabilities,
    enabled: 1,
    selectable: true,
    available: true,
    coding_capable: codingReason.ok,
    coding_reason: codingReason.reason,
    source: live ? 'live+registry' : 'registry',
    availability_state: live ? 'available' : routeAvailabilityState(preferred),
    route_mode: 'policy',
    route_policy: preferred.route_policy,
    route_provider_id: preferred.provider_id,
    route_provider_name: preferred.provider_name,
    route_connection_kind: preferred.connection_kind,
    route_label: `routes via ${preferred.connection_label}`,
    preferred_registry_id: preferred.registry_id,
    live_available: !!live,
    last_seen_at: live?.last_seen_at || row.last_seen_at || row.lastSeenAt || generatedAt,
    // identity_id off the preferred route -- memda-session.js's
    // modelDedupeKey/normalizeMemdaModels read this directly (no feed
    // fetch) to group session-picker rows across provider types.
    identity_id: preferred.identity_id || '',
    identity_display_name: preferred.identity_display_name || '',
    // The preferred route's context window, from model facts only (null when unknown -- the
    // client then renders no "<N>K ctx" chip). Never a floor or a guess.
    context_window: contextWindowForPreferred(preferred, modelId, cacheOpts),
    reasoning_control: S.intersectReasoningControls(routeList.map(candidate => candidate.reasoning_control)),
    route_count: routeList.length,
    routes: routeList.map(publicSessionRoute),
  };
}

// Only the fields the CTM/mobile clients read off a route: the picker builds
// search text from them, the AI Providers page matches configured model ids
// against them. has_key is the one per-route flag a person needs to choose a
// route (a keyless route is listed but cannot serve); route_rank,
// reasoning_control, live_* ... stay build-time state that never leaves this
// module.
function publicSessionRoute(route = {}) {
  return {
    model_id: route.model_id,
    display_name: route.display_name,
    provider_id: route.provider_id,
    provider_name: route.provider_name,
    connection_kind: route.connection_kind,
    source: route.source,
    has_key: Boolean(route.has_key),
    reasoning_levels: Array.isArray(route.reasoning_levels) ? route.reasoning_levels.slice() : [],
  };
}

function normalizeProviderEntry(entry = {}) {
  const manifest = entry.manifest || entry;
  return {
    id: entry.id || manifest.id || '',
    type: manifest.type || manifest.providerType || manifest.id || entry.id || '',
    displayName: manifest.label || manifest.name || entry.name || manifest.id || entry.id || '',
    manifest,
  };
}

function normalizeSessionProvider(provider = {}) {
  const kind = provider.connection_kind || S.connectionKind({
    authMethod: provider.auth_method,
    baseUrl: provider.base_url || provider.baseUrl,
    customHeaders: provider.custom_headers || provider.customHeaders,
  });
  return {
    id: String(provider.id || ''),
    name: provider.name || provider.type || 'Provider',
    type: String(provider.type || '').toLowerCase(),
    base_url: provider.base_url || provider.baseUrl || '',
    connection_kind: kind,
    route_policy: provider.route_policy || 'auto',
    has_key: provider.has_key === true || provider.hasKey === true || !!provider.api_key_encrypted,
    is_catalog: provider.is_catalog === true || provider.catalog_only === true,
    is_default_instance: provider.is_default_instance === true || /-(default|auto)$/.test(String(provider.id || '')),
    // The two provider facts the picker's route pane needs — the
    // upstream APIs that make a provider servable for an agent, and whether it
    // is routable at all. getProviderWithMeta (http/model-admin.js) stamps
    // both on every provider row before it reaches the catalog build.
    upstream_apis: Array.isArray(provider.upstream_apis) ? provider.upstream_apis.slice() : [],
    // The CLI effort levels this provider can carry upstream — the one
    // definition (llm/worker-route.js routeReasoningLevels) over its upstream APIs.
    // Route-wide and model-less on purpose: the per-model value the picker
    // reads lives on each catalog route instead (groupSessionRows above).
    reasoning_levels: S.routeReasoningLevels(S.reasoningParamsForRoute(String(provider.type || '').toLowerCase(), Array.isArray(provider.upstream_apis) ? provider.upstream_apis : [])),
    routable: provider.routable !== false,
    // Why a routable:false provider cannot serve a worker — the
    // string getProviderWithMeta (http/model-admin.js, via buildWorkerRoute)
    // already computed (gateway_credential_row | native_wire_only |
    // no_base_url | projection_error). null when routable.
    unroutable_reason: typeof provider.unroutable_reason === 'string' && provider.unroutable_reason ? provider.unroutable_reason : null,
  };
}

function inferSessionCapabilities(raw, providerType = '', modelId = '') {
  const caps = new Set(S.normalizeCapabilities(raw, providerType));
  const family = S.canonicalProviderType(modelId, providerType);
  if (S.KNOWN_MAKER_TYPES.has(family)) {
    caps.add('chat');
    caps.add('tools');
  }
  const parsed = parseCapabilitiesObject(raw);
  if (parsed?.code_execution?.supported) caps.add('code');
  if (parsed?.image_input?.supported || parsed?.vision?.supported) caps.add('vision');
  if (/coder|code|gpt-|claude-|deepseek-|kimi-|gemini-|glm-/i.test(modelId)) caps.add('code');
  return Array.from(caps).sort();
}

function parseCapabilitiesObject(value) {
  if (!value) return null;
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function displayNameForSessionModel(row = {}, modelId = '') {
  const name = String(row.display_name || row.displayName || row.name || modelId || '').trim();
  const generated = displayNameFromCanonicalModelId(modelId);
  const rawish = /^@/.test(name) || /@(default|latest|20\d{6})$/i.test(name) || /[-_]20\d{6}(?:$|[-_])/i.test(name);
  if (rawish) return generated;
  const cleaned = S.stripSessionModelAlias(S.normalizeRouteModelIdentity(name).id)
    .replace(/[-_](20\d{6}|20\d{2}-\d{2}-\d{2})$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || generated || modelId;
}

function displayNameFromCanonicalModelId(modelId = '') {
  const id = String(modelId || '').trim();
  let m = /^claude-(haiku|sonnet|opus)-(\d+)-(\d+)$/i.exec(id);
  if (m) return `Claude ${titleToken(m[1])} ${m[2]}.${m[3]}`;
  m = /^claude-(\d+)-(\d+)-(.+)$/i.exec(id);
  if (m) return `Claude ${m[1]}.${m[2]} ${titleWords(m[3])}`;
  m = /^claude-(\d+)-(.+)$/i.exec(id);
  if (m) return `Claude ${m[1]} ${titleWords(m[2])}`;
  if (/^gpt-/i.test(id)) return id.replace(/^gpt/i, 'GPT');
  if (/^deepseek-/i.test(id)) return titleWords(id).replace(/^Deepseek\b/, 'DeepSeek');
  if (/^kimi-/i.test(id)) return titleWords(id).replace(/^Kimi K(\d+)/, 'Kimi K$1');
  if (/^gemini-/i.test(id)) return titleWords(id);
  return titleWords(id);
}

function titleWords(value = '') {
  return String(value || '')
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map(titleToken)
    .join(' ');
}

function titleToken(value = '') {
  const token = String(value || '');
  if (/^[a-z]+\d+(?:\.\d+)?$/i.test(token)) return token.toUpperCase();
  if (/^v\d+/i.test(token)) return token.toUpperCase();
  return token.slice(0, 1).toUpperCase() + token.slice(1);
}

// The policy-stage arithmetic itself now lives in
// route-rank.js's policyRankFor, shared with brain/models.js's
// _modelProviderRouteRank and packages/shared/storage/pg-backend.js's
// pgModelProviderRouteRank -- one function, three call sites. No circuit
// state is threaded through here (this ranks a bare model_providers row,
// not a specific (route, model) pair, so there is no model to key a circuit
// on) -- callers that omit it see exactly today's `auto == direct`
// arithmetic (route-rank.js's own class comment).
function routeRank(provider = {}) {
  const policy = provider.route_policy || 'auto';
  const isPortkey = provider.connection_kind === 'portkey';
  const policyRank = S.routeRankPolicyStage(policy, { isGateway: isPortkey });
  const credentialRank = provider.has_key ? 0 : 20;
  const defaultRank = provider.is_default_instance ? 0 : 2;
  return policyRank + credentialRank + defaultRank;
}

function catalogRouteRank(route = {}) {
  return route.is_catalog || route.source === 'portkey_catalog' || route.verification_status === 'catalog' ? 5 : 0;
}

function routeAvailabilityState(route = {}) {
  if (route.live_status === 'available') return 'available';
  if (route.live_status === 'error') return 'route_issue';
  if (route.live_status === 'unavailable') return 'route_issue';
  return 'configured';
}

function providerSort(providerType = '') {
  const order = { anthropic: 1, openai: 2, google: 3, zai: 4, deepseek: 5, moonshot: 6, ollama: 7, mlx: 8 };
  return order[String(providerType || '').toLowerCase()] || 20;
}
exports.sharedNegativeCacheOpts = sharedNegativeCacheOpts;
exports.buildSessionModelCatalog = buildSessionModelCatalog;
exports.groupSessionRows = groupSessionRows;
exports.contextWindowForPreferred = contextWindowForPreferred;
exports.compareRoutes = compareRoutes;
exports.regionRankOf = regionRankOf;
exports.sessionModelEntry = sessionModelEntry;
exports.publicSessionRoute = publicSessionRoute;
exports.normalizeProviderEntry = normalizeProviderEntry;
exports.normalizeSessionProvider = normalizeSessionProvider;
exports.inferSessionCapabilities = inferSessionCapabilities;
exports.parseCapabilitiesObject = parseCapabilitiesObject;
exports.displayNameForSessionModel = displayNameForSessionModel;
exports.displayNameFromCanonicalModelId = displayNameFromCanonicalModelId;
exports.titleWords = titleWords;
exports.titleToken = titleToken;
exports.routeRank = routeRank;
exports.catalogRouteRank = catalogRouteRank;
exports.routeAvailabilityState = routeAvailabilityState;
exports.providerSort = providerSort;
