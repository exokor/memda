'use strict';

// (pure move, zero behaviour change): the Portkey gateway unit,
// extracted verbatim out of packages/agent/http/model-admin.js — every route,
// helper and constant that concerns a Portkey GATEWAY credential row (as
// opposed to a plain model provider). model-admin.js keeps one dispatch
// call into handleModelGatewayRoute() near the top of its route chain and
// re-exports the symbols other modules already `require('./model-admin')`
// for (classifyGatewayState, GATEWAY_STATES, buildGatewaySummary,
// upsertPortkeyGateway).
//
// A handful of generic, non-gateway-specific helpers (jsonResponse,
// readSmallJsonBody, parseCustomHeaders, safeGetProviderWithKey,
// safeListModelsByProvider, safeProviderRoutePolicy, catalogStatusPayload,
// getVerifiedPortkeyProviderTypes) live in ./model-admin-shared.js, not in
// model-admin.js — model-admin.js requires THIS module for
// handleModelGatewayRoute, so if those helpers stayed in model-admin.js a
// require from here back to model-admin.js would be a dependency cycle
// (banned by lint/dependency-rules.json's cycle ceiling of 0). Both this
// module and model-admin.js require model-admin-shared.js instead; neither
// requires the other's sibling.
const {
  jsonResponse,
  readSmallJsonBody,
  parseCustomHeaders,
  safeGetProviderWithKey,
  safeListModelsByProvider,
  safeProviderRoutePolicy,
  catalogStatusPayload,
  getVerifiedPortkeyProviderTypes,
} = require('./model-admin-shared');
const {
  isPortkeyGatewayCredentialRow,
  isPortkeyProviderRow,
  runGatewayRouteSync, // The three triggers below dispatch through this seam
  normalizePortkeyProviderType,
  discoverPortkeyIntegrations,
  listPortkeyModelsForIntegration,
  upsertIntegrationRow: portkeyUpsertIntegrationRow,
  writeKeyScope: portkeyWriteKeyScope,
} = require('../llm/portkey-sync');
const {
  defaultPortkeyBaseUrl,
  normalizePortkeyBaseUrl,
  portkeyHostKey,
  portkeyKeyFingerprint,
  portkeyKeyMasked,
  integrationHeaders,
  assertBareGatewayHeaders,
  portkeyIntegrationRowId,
  isPortkeyIntegrationRow,
  portkeySlugFromRow,
} = require('../llm/portkey');
const { getDetectedPortkeyGateway } = require('../runtime/detected-gateways');
const {
  startResolution,
  portkeyDisplayHost,
  setGatewayCredentialWriter,
} = require('../llm/portkey-resolve');

// The Gateways card's one-word state, derived from the same
// facts buildGatewaySummary already reads — never a second source of truth.
// The eight enum values, in the exact evaluation order below (each branch
// short-circuits the ones below it) — exported so tests assert exhaustively
// against this array rather than a hand-copied literal, and so
// classifyGatewayState itself can only ever return one of these.
// `resolving` is the transient state a write leaves behind — the
// row is persisted, the host resolver is running, and the card polls
// GET …/portkey/:id until it settles. It is evaluated immediately after
// `disabled` (a turned-off gateway is never "checking").
const GATEWAY_STATES = [
  'disabled',
  'resolving',
  'unchecked',
  'needs_data_plane_url',
  'credential_rejected',
  'unreachable',
  'scope_limited',
  'no_models',
  'connected',
];
const [
  GW_DISABLED,
  GW_RESOLVING,
  GW_UNCHECKED,
  GW_NEEDS_DATA_PLANE_URL,
  GW_CREDENTIAL_REJECTED,
  GW_UNREACHABLE,
  GW_SCOPE_LIMITED,
  GW_NO_MODELS,
  GW_CONNECTED,
] = GATEWAY_STATES;

// Pure function: no brainApi, no I/O, so the summary builder and any test
// can call it with a plain fixture.
function classifyGatewayState({ enabled, keyScope, needsDataPlaneUrl, integrations, now } = {}) {
  const scope = keyScope || {};
  const rows = Array.isArray(integrations) ? integrations : [];
  const nowMs = now instanceof Date ? now.getTime() : (Number.isFinite(now) ? now : Date.now());
  const hasRecentSuccess = rows.some((row) => {
    if (!row || !row.last_success_at) return false;
    const at = Date.parse(row.last_success_at);
    return Number.isFinite(at) && (nowMs - at) <= 24 * 60 * 60 * 1000;
  });

  if (!enabled) return GW_DISABLED;
  if (scope.resolution && scope.resolution.status === 'running') return GW_RESOLVING;
  if (!scope.checked_at) return GW_UNCHECKED;
  if (needsDataPlaneUrl) return GW_NEEDS_DATA_PLANE_URL;

  const lastError = scope.last_error || null;
  if (lastError
    && (lastError.status === 401 || lastError.status === 403)
    && !['AB03', '033'].includes(lastError.code)
    && scope.can_list_providers === false
    && scope.can_list_catalog === false) {
    return GW_CREDENTIAL_REJECTED;
  }
  if (lastError && lastError.plane === 'data' && lastError.status === null) return GW_UNREACHABLE;
  // A recent success on ANY integration outweighs a scope/no-models
  // read from key_scope alone — e.g. an AB03 discovery block does not undo a
  // model that is actually flowing right now (both branches below fold that
  // exception in via `!hasRecentSuccess`, matching the "connected"
  // rule being the more specific fact).
  if (scope.can_list_providers === false && !hasRecentSuccess) return GW_SCOPE_LIMITED;
  if (rows.length > 0 && !hasRecentSuccess && !lastError) return GW_NO_MODELS;
  if (hasRecentSuccess) return GW_CONNECTED;
  return rows.length > 0 ? GW_NO_MODELS : GW_UNCHECKED;
}

// One card per Portkey gateway credential row, never a
// single aggregate-by-vendor-type object. `connected` and `key_scope` are
// read from the kv the sync writes (portkey_integration:<rowId>,
// portkey_gateway:<gwId>:key_scope / :needs_data_plane_url) — never derived
// from "a row exists" or from a pricing catalog.
function _readPortkeyKeyScope(brainApi, gatewayId) {
  const empty = { can_list_providers: false, can_list_catalog: false, code: '', checked_at: '' };
  if (typeof brainApi.getKv !== 'function') return empty;
  try {
    const raw = brainApi.getKv(`portkey_gateway:${gatewayId}:key_scope`);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? { ...empty, ...parsed } : empty;
  } catch {
    return empty; /* expected: legacy or malformed kv value; treated as an unknown key scope */
  }
}

// saveGatewayDataPlaneUrl (models-tab.js) needs
// the original `label` the gateway was created with, not a re-slugified
// guess from the id — `Portkey Gateway (<label>)` is the exact string
// `upsertPortkeyGateway` writes as `name`, so unwrap it; a gateway created
// before that convention (or with no label) falls back to the id suffix.
function _portkeyGatewayLabel(gateway) {
  const match = /^Portkey Gateway \((.*)\)$/.exec(String(gateway.name || ''));
  if (match) return match[1];
  return String(gateway.id || '').replace(/^portkey-gateway-/, '');
}

// Page-level sync globals, split out so both the summary
// route (payload.sync) and callers that only need the globals can share one
// reader — never re-derived from a per-gateway copy (that copy is gone).
function _portkeySyncGlobals(brainApi) {
  return {
    last_run_at: brainApi.getKv?.('model_gateway_sync:portkey:last_run_at') || '',
    last_success_at: brainApi.getKv?.('model_gateway_sync:portkey:last_success_at') || '',
    last_error: brainApi.getKv?.('model_gateway_sync:portkey:last_error') || '',
  };
}

// How many model ids a card's provider row carries on the face;
// the rest are fetched on expand through GET …/portkey/:id/models?slug=.
const PORTKEY_CARD_MODELS_PREVIEW = 12;

// The display name for a provider group. The integration row's `name` is
// what discovery stored for it (Portkey's own provider name), so that wins;
// a row created before discovery ran falls back to a readable vendor-type
// name — the server-side twin of the client's `_providerTypeName`.
const PROVIDER_TYPE_DISPLAY_NAMES = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  google: 'Google Gemini',
  ollama: 'Ollama',
  mlx: 'MLX',
  deepseek: 'DeepSeek',
  moonshot: 'Moonshot / Kimi',
  zai: 'Z.AI',
  zhipu: 'Z.AI',
};

function _providerTypeDisplayName(type) {
  const raw = String(type || '');
  if (PROVIDER_TYPE_DISPLAY_NAMES[raw]) return PROVIDER_TYPE_DISPLAY_NAMES[raw];
  const titled = raw
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => (part.length <= 3 ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(' ');
  return titled || 'Provider';
}

// The effective routing policy, read ONCE per request and grouped
// by vendor type — every gateway's `serving` projection reads this same map,
// never a per-gateway re-read of listModelRoutingPolicyRoutes.
function _routingRoutesByType(brainApi) {
  const byType = new Map();
  if (typeof brainApi.listModelRoutingPolicyRoutes !== 'function') return byType;
  const rows = brainApi.listModelRoutingPolicyRoutes('default', 'effective') || [];
  for (const route of rows) {
    if (!route || route.enabled === false || route.enabled === 0) continue;
    const type = route.provider_type;
    if (!type) continue;
    if (!byType.has(type)) byType.set(type, []);
    byType.get(type).push(route);
  }
  for (const list of byType.values()) list.sort((a, b) => (a.order || 0) - (b.order || 0));
  return byType;
}

// For each vendor type, the FIRST enabled route decides whether THIS
// gateway (its integration row ids in `rowIds`) is the type's `primary`
// (role 'primary', named in `types`) or merely reachable — a non-first route
// naming one of this gateway's rows makes it `fallback_for` that type.
function _gatewayServingFromRoutes(routesByType, rowIds) {
  const serving = { primary: false, types: [], fallback_for: [] };
  for (const [type, routes] of routesByType) {
    const first = routes[0];
    if (first && rowIds.has(first.provider_id)) {
      serving.types.push(type);
      if (first.role === 'primary') serving.primary = true;
    } else if (routes.some((route) => rowIds.has(route.provider_id))) {
      serving.fallback_for.push(type);
    }
  }
  serving.types.sort();
  serving.fallback_for.sort();
  return serving;
}

// 'workspace' when the key itself can list providers OR this gateway
// already fans out to 2+ integration rows (the workspace-key shape);
// 'scoped' when discovery is blocked (can_list_providers === false) AND at
// least one resolution attempt actually hit AB03 (key_limited) AND the
// gateway has at most one integration row; otherwise 'unknown' — no probe is
// ever run to decide this, only facts already on the row.
function _gatewayKeyKind({ keyScope, integrationRowCount }) {
  const scope = keyScope || {};
  if (scope.can_list_providers === true || integrationRowCount >= 2) return 'workspace';
  const attempts = (scope.resolution && Array.isArray(scope.resolution.attempts)) ? scope.resolution.attempts : [];
  const keyLimited = attempts.some((attempt) => attempt && attempt.verdict === 'key_limited');
  if (scope.can_list_providers === false && keyLimited && integrationRowCount <= 1) return 'scoped';
  return 'unknown';
}

function buildGatewaySummary(brainApi, warnings = null) {
  const now = Date.now();
  const providers = brainApi.listModelProviders().map((provider) => {
    const full = safeGetProviderWithKey(brainApi, provider, warnings) || provider;
    return { ...provider, ...full };
  });
  const gatewayRows = providers.filter(isPortkeyGatewayCredentialRow);
  const integrationRows = providers.filter(isPortkeyIntegrationRow);

  const integrationsByGateway = new Map();
  for (const row of integrationRows) {
    const meta = _readPortkeyIntegrationMeta(brainApi, row.id);
    const gatewayId = meta.gateway_id;
    if (!gatewayId) continue;
    if (!integrationsByGateway.has(gatewayId)) integrationsByGateway.set(gatewayId, []);
    integrationsByGateway.get(gatewayId).push({ row, meta });
  }

  // Fingerprint every gateway row once — never persisted/logged, only
  // held in this request-scoped map to resolve duplicate_of below.
  const fingerprintByGatewayId = new Map(
    gatewayRows.map((gateway) => [gateway.id, portkeyKeyFingerprint(gateway.api_key_encrypted || gateway.apiKeyEncrypted || '')])
  );

  // The routing policy is read ONCE per request, not once per gateway.
  const routingRoutesByType = _routingRoutesByType(brainApi);

  // Pass 1: everything a gateway needs about itself (state, integrations,
  // fingerprint). duplicate_of needs every OTHER gateway's fingerprint
  // first, so that's a second pass below.
  const built = gatewayRows.map((gateway) => {
    const entries = integrationsByGateway.get(gateway.id) || [];
    // `providers[]` and `integrations[]` are two projections of the SAME
    // rows and the SAME listModelsByProvider read (covered by a guard test) —
    // never a second count from a second source.
    const providerGroups = [];
    const integrations = entries.map(({ row, meta }) => {
      const modelRead = safeListModelsByProvider(brainApi, row.id, warnings);
      const models = modelRead.ok ? modelRead.models : [];
      const gatewayModelCount = models.length;
      const slug = portkeySlugFromRow(row) || meta.slug || '';
      const enabled = row.enabled !== 0 && row.enabled !== false;
      const modelIds = models.map((model) => String(model.model_id || '')).filter(Boolean).sort();
      providerGroups.push({
        row_id: row.id,
        slug,
        name: String(row.name || '').trim() || _providerTypeDisplayName(row.type),
        type: row.type,
        enabled,
        model_count: gatewayModelCount,
        models_preview: modelIds.slice(0, PORTKEY_CARD_MODELS_PREVIEW),
        truncated: modelIds.length > PORTKEY_CARD_MODELS_PREVIEW,
        last_success_at: meta.last_success_at || '',
        last_error: meta.last_error || '',
      });
      return {
        row_id: row.id,
        slug,
        type: row.type,
        enabled,
        gateway_model_count: gatewayModelCount,
        last_success_at: meta.last_success_at || '',
        last_error: meta.last_error || '',
        route_policy: safeProviderRoutePolicy(brainApi, row.type, warnings),
      };
    });
    const gatewayModelCount = integrations.reduce((sum, item) => sum + item.gateway_model_count, 0);
    // Connected iff at least one integration succeeded within 24h — never
    // "a credential row exists" (the old, always-true meaning of "Connected").
    const connected = integrations.some((item) => {
      if (!item.last_success_at) return false;
      const at = Date.parse(item.last_success_at);
      return Number.isFinite(at) && (now - at) <= 24 * 60 * 60 * 1000;
    });
    const needsDataPlaneUrl = brainApi.getKv?.(`portkey_gateway:${gateway.id}:needs_data_plane_url`) === '1';
    const controlPlaneUrl = brainApi.getKv?.(`portkey_gateway:${gateway.id}:control_plane_url`) || defaultPortkeyBaseUrl('openai');
    const keyScope = _readPortkeyKeyScope(brainApi, gateway.id);
    const enabled = gateway.enabled !== 0 && gateway.enabled !== false;
    const state = classifyGatewayState({
      enabled,
      keyScope,
      needsDataPlaneUrl,
      integrations: integrations.map((item) => ({ last_success_at: item.last_success_at, gateway_model_count: item.gateway_model_count })),
      now,
    });
    // Which vendor types this gateway's rows actually serve, and how
    // scoped its key is — both projected from facts already read above.
    const rowIds = new Set(entries.map(({ row }) => row.id));
    const serving = _gatewayServingFromRoutes(routingRoutesByType, rowIds);
    const keyKind = _gatewayKeyKind({ keyScope, integrationRowCount: entries.length });
    return {
      gateway,
      enabled,
      state,
      connected,
      needsDataPlaneUrl,
      controlPlaneUrl,
      keyScope,
      integrations,
      providerGroups,
      gatewayModelCount,
      serving,
      keyKind,
    };
  });

  // With 3+ rows sharing a fingerprint,
  // duplicate_of must converge on one canonical primary, not an arbitrary
  // "first in array order" pick that could point A->B and B->A. The
  // canonical row for a fingerprint is the OTHER row with the earliest
  // created_at (ties broken by id ascending) — every non-canonical
  // duplicate points at it, and the canonical row itself (if 3+ share the
  // key) points at the next-oldest of the remaining rows, i.e. this same
  // rule applied within "all rows sharing the fingerprint, excluding self".
  const gatewayRowsByCreatedThenId = (rows) => [...rows].sort((a, b) => {
    const at = String(a.created_at || '');
    const bt = String(b.created_at || '');
    if (at !== bt) return at < bt ? -1 : 1;
    return String(a.id) < String(b.id) ? -1 : (String(a.id) > String(b.id) ? 1 : 0);
  });

  // Pass 2: duplicate_of resolution. The read-only
  // candidate-host payload field this pass used to compute is gone — the resolver's
  // own allow-list logic (packages/agent/llm/portkey-resolve.js) is untouched, this
  // module just no longer imports it for a field nothing reads.
  return built.map((entry) => {
    const { gateway } = entry;
    const fingerprint = fingerprintByGatewayId.get(gateway.id) || '';
    let duplicateOf = null;
    if (fingerprint) {
      const sharing = gatewayRows.filter((other) => other.id !== gateway.id && fingerprintByGatewayId.get(other.id) === fingerprint);
      if (sharing.length) duplicateOf = gatewayRowsByCreatedThenId(sharing)[0].id;
    }
    const apiKey = gateway.api_key_encrypted || gateway.apiKeyEncrypted || '';

    return {
      id: gateway.id,
      name: gateway.name,
      label: _portkeyGatewayLabel(gateway),
      base_url: gateway.base_url,
      // The card's face names ONE host — computed here so the client
      // never parses a URL to decide what to show.
      host: portkeyDisplayHost(gateway.base_url),
      control_plane_url: entry.controlPlaneUrl,
      enabled: entry.enabled,
      state: entry.state,
      last_checked_at: entry.keyScope.checked_at || null,
      last_error: entry.keyScope.last_error || null,
      // `key_fingerprint` has no client reader and the
      // CTM overview cache persists whatever this payload carries — the
      // fingerprint stays request-scoped and only
      // `duplicate_of` leaves this function.
      key_masked: portkeyKeyMasked(apiKey),
      duplicate_of: duplicateOf,
      key_scope: entry.keyScope,
      needs_data_plane_url: entry.needsDataPlaneUrl,
      gateway_model_count: entry.gatewayModelCount,
      connected: entry.connected,
      // The last resolution record (running or settled) exactly as
      // key_scope holds it — the card's badge and its Diagnostics table.
      resolution: entry.keyScope.resolution || null,
      // What the card lists. `integrations[]` stays.
      providers: entry.providerGroups,
      integrations: entry.integrations,
      // The policy projected back onto this row — never a second source.
      serving: entry.serving,
      key_kind: entry.keyKind,
    };
  });
}

function _slugFromLabel(label) {
  return String(label || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);
}

function _portkeyRuntimeBaseUrl(baseUrl) {
  const normalized = String(baseUrl || defaultPortkeyBaseUrl('openai')).trim().replace(/\/+$/, '');
  return normalized || defaultPortkeyBaseUrl('openai');
}

// A virtual key or an '@'-prefixed provider header in the dialog
// body names ONE integration under this gateway — never the credential
// itself. The local-gateway auto-seed is gone: the
// only way a detected local credential reaches a gateway now is the read-only
// import-claude-code endpoint below, whose result the caller pastes into
// this same body like any other integration.
function _portkeyIntegrationFromGatewayBody(brainApi, credential, { body, bodyHeaders, metadata }) {
  let slug = '';
  let type = 'unknown';

  const providerHeader = String(body.provider || bodyHeaders['x-portkey-provider'] || '').trim();
  const virtualKey = String(body.virtualKey || bodyHeaders['x-portkey-virtual-key'] || '').trim();
  if (providerHeader.startsWith('@')) {
    slug = providerHeader.slice(1);
  } else if (virtualKey) {
    slug = virtualKey;
  }
  if (providerHeader && !providerHeader.startsWith('@')) {
    type = normalizePortkeyProviderType(providerHeader) || 'unknown';
  }
  if (body.type) type = normalizePortkeyProviderType(body.type) || type;

  if (!slug) return null;

  const existingRows = (brainApi.listModelProviders?.() || [])
    .map((row) => brainApi.getModelProviderWithKey?.(row.id) || row);
  const reused = existingRows.find((row) => isPortkeyIntegrationRow(row)
    && portkeySlugFromRow(row) === slug
    && _readPortkeyIntegrationMeta(brainApi, row.id).gateway_id === credential.id);

  const rowId = (reused && reused.id) || portkeyIntegrationRowId(credential.id, slug);
  const priorMeta = _readPortkeyIntegrationMeta(brainApi, rowId);

  brainApi.upsertModelProvider({
    id: rowId,
    name: `${type} via ${credential.name}`,
    type,
    baseUrl: credential.baseUrl,
    apiKeyEncrypted: credential.apiKeyEncrypted,
    customHeaders: JSON.stringify(integrationHeaders({ slug, metadata })),
    enabled: 1,
  });
  brainApi.setKv?.(`portkey_integration:${rowId}`, JSON.stringify({
    gateway_id: credential.id,
    slug,
    created_at: priorMeta.created_at || new Date().toISOString(),
    last_success_at: priorMeta.last_success_at,
    last_error: priorMeta.last_error,
    models_seen: priorMeta.models_seen,
  }));

  return { rowId, slug, type };
}

function _readPortkeyIntegrationMeta(brainApi, rowId) {
  if (typeof brainApi.getKv !== 'function') return {};
  try {
    const raw = brainApi.getKv(`portkey_integration:${rowId}`);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {}; /* expected: legacy or malformed kv value; treated as no prior metadata */
  }
}

// Runs `fn` inside one immediate transaction on brainApi's db so
// the dedupe lookup + the row write it protects (upsertPortkeyGateway,
// below) are atomic against a concurrent request for the same credential.
// A brainApi that exposes no getDb (some fixtures) just runs fn bare — the
// caller-facing behavior is identical because Node's single-threaded event
// loop already serializes these synchronous calls with no interleaving await.
function _runPortkeyGatewayTransaction(brainApi, fn) {
  if (typeof brainApi.getDb !== 'function') return fn();
  const db = brainApi.getDb();
  const txn = db.transaction(fn);
  return typeof txn.immediate === 'function' ? txn.immediate() : txn();
}

// Identity is the credential — find an existing portkey_gateway row
// with the SAME (host, key fingerprint) as the caller just supplied. Never
// persists or logs the fingerprint; it exists only for this
// in-memory comparison.
// `hostKey` is null/'' when the caller supplied NO gateway URL —
// then the key fingerprint alone is the identity, across every portkey_gateway
// row whatever host it sits on ("this key is already here"). A caller that did
// name a URL keeps the (host, fingerprint) rule.
function _findPortkeyGatewayByCredential(brainApi, hostKey, fingerprint) {
  if (!fingerprint) return null;
  const rows = (brainApi.listModelProviders?.() || [])
    .filter((row) => String(row.type || '').toLowerCase() === 'portkey_gateway')
    .map((row) => brainApi.getModelProviderWithKey?.(row.id) || row);
  for (const row of rows) {
    const rowKey = row.api_key_encrypted || row.apiKeyEncrypted || '';
    if (!hostKey) {
      if (portkeyKeyFingerprint(rowKey) === fingerprint) return row;
      continue;
    }
    let rowHostKey = '';
    try {
      rowHostKey = portkeyHostKey(row.base_url || row.baseUrl || '');
    } catch {
      rowHostKey = ''; /* expected: a legacy row with a malformed stored base_url never matches by host */
    }
    if (rowHostKey && rowHostKey === hostKey && portkeyKeyFingerprint(rowKey) === fingerprint) return row;
  }
  return null;
}

// The row at `gatewayId` when it holds exactly `fingerprint`'s
// credential — otherwise null ("this id is free, or belongs to someone
// else"). A 12-hex fingerprint IS the credential's identity here, so a
// mismatch at the widened id would take a SHA-256 collision.
function _existingGatewayForFingerprint(brainApi, gatewayId, fingerprint) {
  const row = brainApi.getModelProviderWithKey?.(gatewayId) || null;
  if (!row) return null;
  const rowFingerprint = portkeyKeyFingerprint(row.api_key_encrypted || row.apiKeyEncrypted || '');
  return rowFingerprint === fingerprint ? row : null;
}

// The credential row is bare — at most x-portkey-metadata. The
// local-gateway resolver and its silent seeding from a detected credential file
// are gone; a gateway is only ever created or updated from what the caller (the
// dialog, or the import button that pastes the read-only import-claude-code
// result) explicitly sends.
// Updating an existing gateway's baseUrl (the "needs data-plane URL" fix) is
// the same POST with the same label and an omitted apiKey — the existing key
// is preserved (saveSetupProvider's preserve-existing-key semantics).
//
// When the caller addresses no explicit gatewayId, this is where
// "identity is the credential" is enforced — BEFORE deriving an id from the
// label, an existing row with the same (host, key fingerprint) is reused
// rather than fabricating a second row for the same workspace. Only
// a genuinely different credential that happens to derive the SAME id from
// the label gets a disambiguated id. Both the lookup and the write
// run inside one transaction (_runPortkeyGatewayTransaction) so N concurrent
// POSTs of the same credential leave exactly one row.
function upsertPortkeyGateway(brainApi, body = {}) {
  const label = String(body.label || '').trim();
  // A caller that already knows WHICH gateway it is
  // editing ("Save data-plane URL") sends its row id. Re-deriving the id from
  // the label only round-trips while `_slugFromLabel` is idempotent on that
  // label — it is not for a >40-char label or a gateway whose name does not
  // match `Portkey Gateway (<label>)`, and the mismatch used to target a
  // non-existent id and 400 with "Portkey API key required". An explicit
  // gatewayId keeps the row's id AND its name; label is then optional.
  const requestedGatewayId = String(body.gatewayId || body.gateway_id || '').trim();
  const bodyApiKey = String(body.apiKey || body.apiKeyEncrypted || '').trim();
  const bodyBaseUrlRaw = String(body.baseUrl || body.gatewayUrl || '').trim();

  return _runPortkeyGatewayTransaction(brainApi, () => {
    const existingById = requestedGatewayId
      ? (brainApi.getModelProviderWithKey?.(requestedGatewayId) || null)
      : null;

    let gatewayId = existingById ? existingById.id : '';
    let existing = existingById;
    let deduped = false;

    if (!existingById && bodyApiKey) {
      // A blank URL means "wherever this key already lives" — dedupe by
      // fingerprint alone (hostKey stays ''). A supplied URL keeps the
      // (host, fingerprint) rule.
      let hostKey = '';
      let hostKeyUsable = true;
      if (bodyBaseUrlRaw) {
        try {
          hostKey = portkeyHostKey(bodyBaseUrlRaw);
        } catch {
          hostKeyUsable = false; /* expected: an invalid base URL never matches an existing row by host */
        }
      }
      const fingerprint = portkeyKeyFingerprint(bodyApiKey);
      const match = hostKeyUsable ? _findPortkeyGatewayByCredential(brainApi, hostKey, fingerprint) : null;
      if (match) {
        gatewayId = match.id;
        existing = match;
        deduped = true;
      }
    }

    if (!gatewayId) {
      const derivedId = `portkey-gateway-${_slugFromLabel(label) || 'default'}`;
      const derivedExisting = brainApi.getModelProviderWithKey?.(derivedId) || null;
      if (derivedExisting && bodyApiKey) {
        const derivedFingerprint = portkeyKeyFingerprint(derivedExisting.api_key_encrypted || derivedExisting.apiKeyEncrypted || '');
        const newFingerprint = portkeyKeyFingerprint(bodyApiKey);
        if (newFingerprint !== derivedFingerprint) {
          // Same derived id, DIFFERENT credential -> disambiguate.
          // The disambiguated id is read before it is
          // written — it can already be taken (this same credential POSTed
          // from a different host, which the (host, fingerprint) dedupe
          // above does not match), and writing it blind used to overwrite
          // that row: metadata dropped, host silently changed. A row on
          // that id carrying THIS credential is an update of that row; a
          // row carrying a different one (a 6-hex fingerprint collision)
          // makes the suffix the full 12-hex fingerprint instead.
          gatewayId = `${derivedId}-${newFingerprint.slice(0, 6)}`;
          existing = _existingGatewayForFingerprint(brainApi, gatewayId, newFingerprint);
          if (!existing && brainApi.getModelProviderWithKey?.(gatewayId)) {
            gatewayId = `${derivedId}-${newFingerprint.slice(0, 12)}`;
            existing = _existingGatewayForFingerprint(brainApi, gatewayId, newFingerprint);
          }
        } else {
          gatewayId = derivedId;
          existing = derivedExisting;
        }
      } else {
        gatewayId = derivedId;
        existing = derivedExisting;
      }
    }

    if (deduped) {
      // Never create a second row for the same credential — update the
      // matched row's name only when a label was supplied, force it enabled,
      // and respond with the deduped shape (never the full provider/
      // integration shape a create returns).
      brainApi.upsertModelProvider({
        id: gatewayId,
        name: label ? `Portkey Gateway (${label})` : existing.name,
        type: 'portkey_gateway',
        baseUrl: existing.base_url || existing.baseUrl,
        apiKeyEncrypted: existing.api_key_encrypted || existing.apiKeyEncrypted,
        customHeaders: existing.custom_headers || existing.customHeaders || JSON.stringify({}),
        enabled: 1,
      });
      return { ok: true, gatewayId, deduped: true, source: body.source || '' };
    }

    return _writePortkeyGatewayCredential(brainApi, { gatewayId, existing, label, bodyApiKey, body });
  });
}

// The one writer of a Portkey gateway credential row — both
// upsertPortkeyGateway (POST, above) and _patchPortkeyGateway (PATCH, below)
// go through this so the credential write is never duplicated. `enabled`
// defaults to 1 (the create path's forced-enabled behavior); the PATCH path
// always passes it explicitly (from the body, or preserved from `existing`).
function _writePortkeyGatewayCredential(brainApi, { gatewayId, existing, label, bodyApiKey, body, enabled = 1 }) {
  let apiKey = bodyApiKey;
  if (!apiKey && existing) apiKey = String(existing.api_key_encrypted || existing.apiKeyEncrypted || '').trim();
  if (!apiKey) throw new Error('Portkey API key required');

  const baseUrl = String(body.baseUrl || body.gatewayUrl || (existing && existing.base_url) || defaultPortkeyBaseUrl('openai')).trim() || defaultPortkeyBaseUrl('openai');
  const bodyHeaders = parseCustomHeaders(body.customHeaders || body.custom_headers) || {};

  // The credential row is bare — at most x-portkey-metadata. A virtual
  // key, an '@'-prefixed provider or a config id never land here; they are
  // converted into (at most) one integration row below instead.
  //
  // A caller that never mentions metadata at
  // all (e.g. PATCH {label:'z'}, whose body has neither `customHeaders`/
  // `custom_headers` nor `metadata`) must not silently drop an existing
  // gateway's x-portkey-metadata — that would stop portkeyRequestHeaders(row)
  // from sending it. Only when the caller actually touches metadata (either
  // key present in body, even to clear it) does the existing value NOT carry
  // forward.
  const hasMetadataInput = Object.prototype.hasOwnProperty.call(body, 'metadata')
    || Object.prototype.hasOwnProperty.call(body, 'customHeaders')
    || Object.prototype.hasOwnProperty.call(body, 'custom_headers');
  let metadataValue = bodyHeaders['x-portkey-metadata'] || body.metadata || null;
  if (!hasMetadataInput && metadataValue == null && existing) {
    const existingHeaders = parseCustomHeaders(existing.custom_headers || existing.customHeaders) || {};
    if (existingHeaders['x-portkey-metadata']) metadataValue = existingHeaders['x-portkey-metadata'];
  }
  const metadata = metadataValue == null ? null : (typeof metadataValue === 'string' ? metadataValue : JSON.stringify(metadataValue));
  const gatewayHeaders = metadata ? { 'x-portkey-metadata': metadata } : {};
  assertBareGatewayHeaders(gatewayHeaders);

  // This handler used to purge every zero-model Portkey
  // row of EVERY gateway before writing, which deleted a freshly discovered
  // sibling gateway's integrations (and the 033-flagged gateway's own rows,
  // the exact state "Save data-plane URL" is called in). Migration 62 already
  // did the one-time legacy repair, so there is nothing left for a create/
  // update handler to clean up.
  const credential = {
    id: gatewayId,
    // Addressed by id with no label supplied: keep the row's existing name.
    name: (!label && existing && existing.name)
      ? existing.name
      : `Portkey Gateway${label ? ` (${label})` : ''}`,
    type: 'portkey_gateway',
    baseUrl: _portkeyRuntimeBaseUrl(baseUrl),
    apiKeyEncrypted: apiKey,
    customHeaders: JSON.stringify(gatewayHeaders),
    enabled,
  };
  brainApi.upsertModelProvider(credential);
  if (body.controlPlaneUrl) {
    brainApi.setKv?.(`portkey_gateway:${gatewayId}:control_plane_url`, normalizePortkeyBaseUrl(String(body.controlPlaneUrl)));
  }
  // Typing a URL used to clear the "needs data-plane URL" flag
  // here, on INPUT — which made the card say "fixed" before anything had been
  // checked, and is exactly how a wrong host survived on the live row. Only a
  // probe result may clear it now (portkey-resolve.js).

  const integration = _portkeyIntegrationFromGatewayBody(brainApi, credential, { body, bodyHeaders, metadata });

  return {
    ok: true,
    gateway: 'portkey',
    provider: { id: credential.id, type: credential.type, name: credential.name },
    integration: integration ? { id: integration.rowId, type: integration.type } : null,
    source: body.source || '',
  };
}

// PATCH /api/models/gateways/portkey/:gatewayId — edit-in-place.
// Body is any subset of { label, baseUrl, controlPlaneUrl, apiKey, enabled }.
// Returns null for an unknown id (caller answers 404); never throws for
// "not found" (only for a genuine validation failure, e.g. a non-https
// baseUrl, which the caller answers 400).
async function _patchPortkeyGateway(brainApi, gatewayId, body = {}) {
  const existing = brainApi.getModelProviderWithKey?.(gatewayId) || null;
  if (!existing || !isPortkeyGatewayCredentialRow(existing)) return null;

  const has = (key) => Object.prototype.hasOwnProperty.call(body, key);
  const hasLabel = has('label');
  const hasBaseUrl = has('baseUrl') && String(body.baseUrl || '').trim();
  const hasApiKey = has('apiKey') && String(body.apiKey || '').trim();
  const hasEnabled = has('enabled');
  const hasControlPlaneUrl = has('controlPlaneUrl') && String(body.controlPlaneUrl || '').trim();

  const changed = [];
  if (hasLabel) changed.push('label');
  if (hasBaseUrl) changed.push('baseUrl');
  if (hasApiKey) changed.push('apiKey');
  if (hasControlPlaneUrl) changed.push('controlPlaneUrl');
  if (hasEnabled) changed.push('enabled');

  const wasEnabled = existing.enabled !== 0 && existing.enabled !== false;
  const enabledValue = hasEnabled ? (body.enabled ? 1 : 0) : (wasEnabled ? 1 : 0);

  // baseUrl goes through the existing https validator BEFORE the write
  // (400 on failure) — the row itself stores the runtime-normalised form via
  // _portkeyRuntimeBaseUrl (see _writePortkeyGatewayCredential), same as the
  // create path.
  if (hasBaseUrl) normalizePortkeyBaseUrl(String(body.baseUrl));

  const writeBody = {
    baseUrl: hasBaseUrl ? String(body.baseUrl).trim() : undefined,
    controlPlaneUrl: hasControlPlaneUrl ? body.controlPlaneUrl : undefined,
    source: body.source || '',
  };

  _writePortkeyGatewayCredential(brainApi, {
    gatewayId,
    existing,
    label: hasLabel ? String(body.label || '').trim() : '',
    bodyApiKey: hasApiKey ? String(body.apiKey).trim() : '',
    body: writeBody,
    enabled: enabledValue,
  });

  // A baseUrl or apiKey change invalidates the last discovery/catalog
  // read for this gateway — clear it rather than let a stale key_scope keep
  // reporting an outcome for a credential that no longer exists. The
  // needs_data_plane_url flag is NOT cleared here; only a probe result clears
  // it.
  const credentialChanged = Boolean(hasBaseUrl || hasApiKey);
  if (credentialChanged) {
    // Blanking the WHOLE key_scope also wiped the
    // `{status:'running'}` marker of a resolution that was in flight for this
    // gateway, so the card fell out of `resolving` while a job was still
    // going. Only the FACTS about the old credential are stale here — the
    // resolution record belongs to the job, not to the credential.
    const priorResolution = _readPortkeyKeyScope(brainApi, gatewayId).resolution || null;
    brainApi.setKv?.(
      `portkey_gateway:${gatewayId}:key_scope`,
      priorResolution ? JSON.stringify({ resolution: priorResolution }) : ''
    );
  }

  // The write returns NOW. Resolution is a job that outlives this
  // response; the card polls GET …/portkey/:id until key_scope.resolution
  // settles. Nothing here awaits the network.
  const becameEnabled = hasEnabled && Boolean(body.enabled) && !wasEnabled;
  let resolutionStarted = false;
  if (enabledValue === 1 && (credentialChanged || becameEnabled)) {
    resolutionStarted = true;
    _kickResolution(brainApi, gatewayId, credentialChanged ? 'patch' : 'enable');
  }

  return {
    ok: true,
    gatewayId,
    changed,
    state: resolutionStarted ? GW_RESOLVING : _gatewayStateFor(brainApi, gatewayId),
    resolution_started: resolutionStarted,
  };
}

// Start a resolution and forget it. The returned promise is never
// awaited by a route; a rejection can only come from the scheduling itself
// (the job's own failures are recorded as attempts), so it is logged here.
function _kickResolution(brainApi, gatewayId, reason) {
  Promise.resolve(startResolution({ brainApi, gatewayId, reason }))
    .catch((err) => console.warn(`[model-gateways] resolution (${reason}) for ${gatewayId} failed: ${err && err.message ? err.message : err}`));
}

// The state of one gateway right now, from the same facts buildGatewaySummary
// reads — used by the routes that answer with a state but do not build the
// whole page payload.
function _gatewayStateFor(brainApi, gatewayId) {
  const row = brainApi.getModelProviderWithKey?.(gatewayId) || null;
  if (!row) return GW_UNCHECKED;
  return classifyGatewayState({
    enabled: row.enabled !== 0 && row.enabled !== false,
    keyScope: _readPortkeyKeyScope(brainApi, gatewayId),
    needsDataPlaneUrl: brainApi.getKv?.(`portkey_gateway:${gatewayId}:needs_data_plane_url`) === '1',
    integrations: _portkeyIntegrationsForGatewayState(brainApi, gatewayId),
    now: Date.now(),
  });
}

// classifyGatewayState's 'connected' rule
// needs to see this gateway's EXISTING integration rows (last_success_at +
// model count) — the probe is forbidden from *creating* integration rows or
// *listing* models into the registry, not from *reading* the rows a prior
// full sync already left behind. Read-only, same sources buildGatewaySummary
// already reads (_readPortkeyIntegrationMeta + listModelsByProvider).
function _portkeyIntegrationsForGatewayState(brainApi, gatewayId) {
  const rows = (brainApi.listModelProviders?.() || [])
    .map((row) => brainApi.getModelProviderWithKey?.(row.id) || row)
    .filter((row) => isPortkeyIntegrationRow(row) && _readPortkeyIntegrationMeta(brainApi, row.id).gateway_id === gatewayId);
  return rows.map((row) => {
    const meta = _readPortkeyIntegrationMeta(brainApi, row.id);
    const modelRead = safeListModelsByProvider(brainApi, row.id, null);
    return {
      last_success_at: meta.last_success_at || '',
      gateway_model_count: modelRead.ok ? modelRead.models.length : 0,
    };
  });
}

// The old `_probePortkeyGateway` (one control-plane call +
// one data-plane call against the row's stored host, writing key_scope and
// flipping needs_data_plane_url itself) is GONE. "Check" now means "re-run
// the host resolver", which probes the closed allow-list instead of the one
// host we already know is wrong, and writes the same key_scope fields from
// one place (llm/portkey-resolve.js).

// One dispatch call from model-admin.js's route chain
// (`const gw = await handleModelGatewayRoute({ req, res, p, m, brainApi, url }); if (gw) return gw;`)
// covers every Portkey-gateway route. Returns the jsonResponse() result
// (truthy) when a route matched and handled the request, or undefined when
// nothing here matched so the caller's chain keeps going.
// Its three sync/regenerate sites dispatch through runGatewayRouteSync
// (llm/portkey-sync.js) — see that module's header for the flag and the owner seam.
async function handleModelGatewayRoute({ req, res, p, m, brainApi, url = null }) {
    if (p === '/api/models/gateways' && m === 'GET') {
      if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
      try {
        const warnings = [];
        return jsonResponse(res, 200, {
          gateways: buildGatewaySummary(brainApi, warnings),
          sync: _portkeySyncGlobals(brainApi),
          ...catalogStatusPayload(warnings),
        });
      } catch (e) {
        return jsonResponse(res, 500, { error: e.message });
      }
    }
    if (p === '/api/models/portkey/sync' && m === 'POST') {
      if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
      try {
        const body = await readSmallJsonBody(req);
        const requestedId = body.provider_id || body.providerId || null;
        const result = await runGatewayRouteSync({ brainApi, gatewayId: requestedId, integrationRowId: requestedId });
        return jsonResponse(res, result.errors.length ? 207 : 200, { ok: result.errors.length === 0, ...result });
      } catch (e) {
        return jsonResponse(res, 400, { error: e.message });
      }
    }
    if (p === '/api/models/gateways/portkey' && m === 'POST') {
      if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
      try {
        const body = await readSmallJsonBody(req);
        // The row is persisted by the call below (inside its own
        // transaction); the host resolution that follows is a job, not part of
        // this response.
        const result = upsertPortkeyGateway(brainApi, body);
        const gatewayId = result.gatewayId || (result.provider && result.provider.id) || '';
        const row = gatewayId ? (brainApi.getModelProviderWithKey?.(gatewayId) || null) : null;
        const enabled = Boolean(row) && row.enabled !== 0 && row.enabled !== false;
        if (enabled) _kickResolution(brainApi, gatewayId, 'create');
        return jsonResponse(res, 200, {
          ...result,
          gatewayId,
          state: enabled ? GW_RESOLVING : _gatewayStateFor(brainApi, gatewayId),
          resolution_started: enabled,
        });
      } catch (e) {
        return jsonResponse(res, 400, { error: e.message });
      }
    }
    if (p === '/api/models/portkey/apply-all' && m === 'POST') {
      if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
      try {
        const providers = brainApi.listModelProviders()
          .map((provider) => brainApi.getModelProviderWithKey(provider.id) || provider)
          .filter(isPortkeyProviderRow);
        const types = Array.from(new Set(providers.map((provider) => provider.type))).sort();
        const supportedTypes = getVerifiedPortkeyProviderTypes(brainApi);
        const supportedSet = new Set(supportedTypes);
        const skippedTypes = types.filter((type) => !supportedSet.has(type));
        for (const type of supportedTypes) brainApi.setProviderRoutePolicy({ type, policy: 'portkey' });
        for (const type of skippedTypes) {
          if (brainApi.getProviderRoutePolicy?.(type) === 'portkey') {
            brainApi.setProviderRoutePolicy({ type, policy: 'auto' });
          }
        }
        const payload = { ok: supportedTypes.length > 0, gateway: 'portkey', provider_types: supportedTypes, skipped_provider_types: skippedTypes };
        return jsonResponse(res, supportedTypes.length > 0 ? 200 : 409, supportedTypes.length > 0 ? payload : {
          ...payload,
          error: 'No Portkey providers are verified yet. Fix the Portkey sync error, then sync models before applying Portkey.',
          code: 'no_verified_portkey_providers',
        });
      } catch (e) {
        return jsonResponse(res, 400, { error: e.message });
      }
    }
    if (p === '/api/models/portkey/disable-default' && m === 'POST') {
      if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
      try {
        const providers = brainApi.listModelProviders()
          .map((provider) => brainApi.getModelProviderWithKey(provider.id) || provider)
          .filter(isPortkeyProviderRow);
        const types = Array.from(new Set(providers.map((provider) => provider.type))).sort();
        for (const type of types) brainApi.setProviderRoutePolicy({ type, policy: 'auto' });
        return jsonResponse(res, 200, { ok: true, gateway: 'portkey', provider_types: types });
      } catch (e) {
        return jsonResponse(res, 400, { error: e.message });
      }
    }
    if (p === '/api/models/gateways/portkey' && m === 'DELETE') {
      if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
      try {
        const providers = brainApi.listModelProviders()
          .map((provider) => brainApi.getModelProviderWithKey(provider.id) || provider)
          .filter((provider) => isPortkeyGatewayCredentialRow(provider) || isPortkeyProviderRow(provider));
        const types = Array.from(new Set(providers.filter(isPortkeyProviderRow).map((provider) => provider.type)));
        let deletedProviders = 0;
        let deletedModels = 0;
        for (const provider of providers) {
          deletedModels += brainApi.deleteModelRegistryByProvider(provider.id) || 0;
          deletedProviders += brainApi.deleteModelProvider(provider.id) || 0;
        }
        for (const type of types) brainApi.setProviderRoutePolicy({ type, policy: 'auto' });
        return jsonResponse(res, 200, { ok: true, gateway: 'portkey', deleted_providers: deletedProviders, deleted_models: deletedModels });
      } catch (e) {
        return jsonResponse(res, 400, { error: e.message });
      }
    }
    // The per-card "Remove" button on the
    // Gateways page must only ever affect the ONE gateway the user clicked
    // Remove on — the bulk DELETE above (kept for the page-level "Remove all
    // Portkey gateways" action) has too wide a blast radius for that. Deletes
    // the credential row, every integration row scoped to it (by kv
    // portkey_integration:<rowId>.gateway_id), those rows' registry entries
    // and kv, the gateway's own kv (control_plane_url/needs_data_plane_url/
    // key_scope), then resets policy to auto for any vendor type that no
    // longer has an executable Portkey row.
    const gatewayDeletePath = p.match(/^\/api\/models\/gateways\/portkey\/([a-zA-Z0-9_-]+)$/);
    if (gatewayDeletePath && m === 'DELETE') {
      if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
      try {
        const gatewayId = decodeURIComponent(gatewayDeletePath[1]);
        const gateway = brainApi.getModelProviderWithKey?.(gatewayId);
        if (!gateway || !isPortkeyGatewayCredentialRow(gateway)) {
          return jsonResponse(res, 404, { error: 'gateway not found' });
        }
        const rows = (brainApi.listModelProviders?.() || [])
          .map((row) => brainApi.getModelProviderWithKey?.(row.id) || row);
        const integrationRows = rows.filter((row) => isPortkeyIntegrationRow(row)
          && _readPortkeyIntegrationMeta(brainApi, row.id).gateway_id === gatewayId);
        const affectedTypes = new Set(integrationRows.map((row) => row.type));

        let deletedIntegrations = 0;
        let deletedModels = 0;
        for (const row of integrationRows) {
          deletedModels += brainApi.deleteModelRegistryByProvider(row.id) || 0;
        }
        // Stale-group cleanup while rows still resolve as this
        // gateway's own, so a pair that just dropped below 2 members is
        // deleted here instead of waiting for the next sync.
        await runGatewayRouteSync({ brainApi, mode: 'regenerate-route-groups', gatewayId });
        for (const row of integrationRows) {
          deletedIntegrations += brainApi.deleteModelProvider(row.id) || 0;
          brainApi.deleteKv?.(`portkey_integration:${row.id}`);
        }
        brainApi.deleteModelProvider(gatewayId);
        brainApi.deleteKv?.(`portkey_gateway:${gatewayId}:control_plane_url`);
        brainApi.deleteKv?.(`portkey_gateway:${gatewayId}:needs_data_plane_url`);
        brainApi.deleteKv?.(`portkey_gateway:${gatewayId}:key_scope`);

        const stillExecutable = new Set(getVerifiedPortkeyProviderTypes(brainApi));
        for (const type of affectedTypes) {
          if (stillExecutable.has(type)) continue;
          if (brainApi.getProviderRoutePolicy?.(type) === 'portkey') {
            brainApi.setProviderRoutePolicy({ type, policy: 'auto' });
          }
        }

        return jsonResponse(res, 200, {
          ok: true,
          gateway_id: gatewayId,
          deleted_integrations: deletedIntegrations,
          deleted_models: deletedModels,
        });
      } catch (e) {
        return jsonResponse(res, 400, { error: e.message });
      }
    }
    // Edit a gateway row in place — no re-POST of the whole
    // credential required for a label rename, a data-plane URL fix, or a
    // disable/re-enable toggle.
    const gatewayPatchPath = p.match(/^\/api\/models\/gateways\/portkey\/([a-zA-Z0-9_-]+)$/);
    if (gatewayPatchPath && m === 'PATCH') {
      if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
      try {
        const gatewayId = decodeURIComponent(gatewayPatchPath[1]);
        const body = await readSmallJsonBody(req);
        const result = await _patchPortkeyGateway(brainApi, gatewayId, body);
        if (!result) return jsonResponse(res, 404, { error: 'gateway not found' });
        return jsonResponse(res, 200, result);
      } catch (e) {
        return jsonResponse(res, 400, { error: e.message });
      }
    }
    // "Check" — re-run the host resolver for this one gateway.
    // Returns immediately; the card polls GET …/portkey/:id until
    // key_scope.resolution settles.
    const gatewayProbePath = p.match(/^\/api\/models\/gateways\/portkey\/([a-zA-Z0-9_-]+)\/probe$/);
    if (gatewayProbePath && m === 'POST') {
      if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
      try {
        const gatewayId = decodeURIComponent(gatewayProbePath[1]);
        const gateway = brainApi.getModelProviderWithKey?.(gatewayId) || null;
        if (!gateway || !isPortkeyGatewayCredentialRow(gateway)) return jsonResponse(res, 404, { error: 'gateway not found' });
        if (gateway.enabled === 0 || gateway.enabled === false) {
          return jsonResponse(res, 200, { ok: true, gatewayId, state: GW_DISABLED, resolution_started: false });
        }
        _kickResolution(brainApi, gatewayId, 'check');
        return jsonResponse(res, 200, { ok: true, gatewayId, state: GW_RESOLVING, resolution_started: true });
      } catch (e) {
        return jsonResponse(res, 400, { error: e.message });
      }
    }
    // The manual "Add integration" fallback for when
    // discovery is blocked (AB03) — one verification call before saving, never
    // a row written on a slug the gateway key can't actually reach.
    if (p === '/api/models/gateways/portkey/integrations' && m === 'POST') {
      if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
      try {
        const body = await readSmallJsonBody(req);
        const gatewayId = String(body.gatewayId || body.gateway_id || '').trim();
        const slug = String(body.slug || '').trim();
        if (!gatewayId) return jsonResponse(res, 400, { error: 'gatewayId is required' });
        const gateway = brainApi.getModelProviderWithKey?.(gatewayId);
        if (!gateway || !isPortkeyGatewayCredentialRow(gateway)) {
          return jsonResponse(res, 404, { error: 'gateway not found' });
        }
        if (!slug) return jsonResponse(res, 400, { error: 'slug is required' });

        const verified = await listPortkeyModelsForIntegration({
          baseUrl: gateway.base_url || gateway.baseUrl,
          apiKey: gateway.api_key_encrypted || gateway.apiKeyEncrypted,
          slug,
        });
        if (!verified.ok) {
          const status = verified.status || 0;
          const message = String(verified.message || '');
          const code = status === 400 && /not valid/i.test(message)
            ? 'slug_not_valid'
            : (status === 401 || status === 403 ? 'forbidden' : 'upstream_error');
          return jsonResponse(res, 422, { code, upstream_status: status, message });
        }

        const type = body.type
          ? (normalizePortkeyProviderType(body.type) || 'unknown')
          : (normalizePortkeyProviderType(verified.models[0] && verified.models[0].owned_by) || 'unknown');
        const rowId = portkeyIntegrationRowId(gatewayId, slug);
        const metadata = parseCustomHeaders(gateway.custom_headers || gateway.customHeaders)['x-portkey-metadata'] || null;
        brainApi.upsertModelProvider({
          id: rowId,
          name: `${type} via ${gateway.name}`,
          type,
          baseUrl: gateway.base_url || gateway.baseUrl,
          apiKeyEncrypted: gateway.api_key_encrypted || gateway.apiKeyEncrypted,
          customHeaders: JSON.stringify(integrationHeaders({ slug, metadata })),
          enabled: 1,
        });
        brainApi.setKv?.(`portkey_integration:${rowId}`, JSON.stringify({
          gateway_id: gatewayId,
          slug,
          created_at: new Date().toISOString(),
        }));
        // Land the live registry rows immediately rather than waiting for
        // the next hourly sync — the verification call above already proved
        // the slug is reachable.
        await runGatewayRouteSync({ brainApi, integrationRowId: rowId });
        return jsonResponse(res, 201, { row_id: rowId, type, models_seen: verified.models.length });
      } catch (e) {
        return jsonResponse(res, 400, { error: e.message });
      }
    }
    const integrationDeletePath = p.match(/^\/api\/models\/gateways\/portkey\/integrations\/([a-zA-Z0-9_-]+)$/);
    if (integrationDeletePath && m === 'DELETE') {
      if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
      try {
        const rowId = decodeURIComponent(integrationDeletePath[1]);
        const row = brainApi.getModelProviderWithKey?.(rowId);
        if (!row || !isPortkeyIntegrationRow(row)) return jsonResponse(res, 404, { error: 'integration not found' });
        const type = row.type;
        const deletedModels = brainApi.deleteModelRegistryByProvider(rowId) || 0;
        const deletedProviders = brainApi.deleteModelProvider(rowId) || 0;
        brainApi.setKv?.(`portkey_integration:${rowId}`, '');
        const stillExecutable = getVerifiedPortkeyProviderTypes(brainApi).includes(type);
        if (!stillExecutable && brainApi.getProviderRoutePolicy?.(type) === 'portkey') {
          brainApi.setProviderRoutePolicy({ type, policy: 'auto' });
        }
        return jsonResponse(res, 200, { ok: true, deleted_providers: deletedProviders, deleted_models: deletedModels });
      } catch (e) {
        return jsonResponse(res, 400, { error: e.message });
      }
    }
    // The "Discover" button — control-plane
    // /v1/providers, surfaced verbatim so an AB03 response names the missing
    // scope instead of a fake "0 models".
    if (p === '/api/models/gateways/portkey/discover' && m === 'POST') {
      if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
      try {
        const body = await readSmallJsonBody(req);
        const gatewayId = String(body.gatewayId || body.gateway_id || '').trim();
        if (!gatewayId) return jsonResponse(res, 400, { error: 'gatewayId is required' });
        const gateway = brainApi.getModelProviderWithKey?.(gatewayId);
        if (!gateway || !isPortkeyGatewayCredentialRow(gateway)) {
          return jsonResponse(res, 404, { error: 'gateway not found' });
        }
        const controlPlaneUrl = brainApi.getKv?.(`portkey_gateway:${gatewayId}:control_plane_url`) || defaultPortkeyBaseUrl('openai');
        const result = await discoverPortkeyIntegrations({
          apiKey: gateway.api_key_encrypted || gateway.apiKeyEncrypted,
          controlPlaneUrl,
        });
        const now = new Date().toISOString();
        portkeyWriteKeyScope(brainApi, gatewayId, {
          can_list_providers: result.ok,
          code: result.ok ? '' : (result.code || ''),
        }, now);
        if (!result.ok) return jsonResponse(res, 502, result);
        // "Discover" used to write NOTHING — the user
        // clicked it, saw no change, and the integration rows only appeared
        // after "Sync now". Land one integration row per discovered provider
        // through the SAME writer sync uses (upsertIntegrationRow), so the row
        // ids, headers and kv metadata are identical either way. No model
        // listing here: that is sync's job (and a 033 data plane must not be
        // probed from this endpoint).
        const providerRows = (brainApi.listModelProviders?.() || [])
          .map((row) => brainApi.getModelProviderWithKey?.(row.id) || row);
        const rows = (result.providers || []).map((provider) => {
          const info = portkeyUpsertIntegrationRow(brainApi, gateway, provider, providerRows, now);
          return { row_id: info.rowId, slug: info.slug, type: info.type, enabled: info.enabled === 1 };
        });
        return jsonResponse(res, 200, { ...result, rows });
      } catch (e) {
        return jsonResponse(res, 400, { error: e.message });
      }
    }
    // A detected credential (plugin credential detector with
    // `gateway: 'portkey'`) is read and written server-side — the key never
    // round-trips through the browser (not even masked); unknown -> 404. The
    // company-named alias is gone: :detectorId is the only import path.
    const importDetectedPath = p.match(/^\/api\/models\/gateways\/import\/([a-zA-Z0-9_.-]+)$/);
    if (importDetectedPath && m === 'POST') {
      if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
      try {
        const detectorId = decodeURIComponent(importDetectedPath[1]);
        const detected = getDetectedPortkeyGateway(detectorId);
        if (!detected) return jsonResponse(res, 404, { error: `detected credential not found: ${detectorId}` });
        const result = upsertPortkeyGateway(brainApi, {
          label: detected.detectorId,
          apiKey: detected.apiKey,
          baseUrl: detected.baseUrl,
          customHeaders: JSON.stringify(detected.customHeaders || {}),
          source: `import-${detected.detectorId}`,
        });
        const gatewayId = result.gatewayId || (result.provider && result.provider.id) || '';
        const row = gatewayId ? (brainApi.getModelProviderWithKey?.(gatewayId) || null) : null;
        const enabled = Boolean(row) && row.enabled !== 0 && row.enabled !== false;
        if (enabled) _kickResolution(brainApi, gatewayId, 'create');
        const gateway = buildGatewaySummary(brainApi).find((entry) => entry.id === gatewayId) || null;
        return jsonResponse(res, 200, { gateway });
      } catch (e) {
        return jsonResponse(res, 400, { error: e.message });
      }
    }
    // The full model list for ONE provider group on a card,
    // fetched when the user expands it. Exactly the rows
    // listModelsByProvider(rowId) holds for the integration row linked to THIS
    // gateway with THIS slug — no catalog arithmetic, nothing the registry
    // does not hold.
    //
    // Declared before the bare `:id` GET below because that route's id pattern
    // would otherwise swallow this path's prefix segment.
    const gatewayModelsPath = p.match(/^\/api\/models\/gateways\/portkey\/([a-zA-Z0-9_-]+)\/models$/);
    if (gatewayModelsPath && m === 'GET') {
      if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
      try {
        const gatewayId = decodeURIComponent(gatewayModelsPath[1]);
        const gateway = brainApi.getModelProviderWithKey?.(gatewayId) || null;
        if (!gateway || !isPortkeyGatewayCredentialRow(gateway)) return jsonResponse(res, 404, { error: 'gateway not found' });
        const query = (url && url.searchParams) || new URL(req.url || p, 'http://localhost').searchParams;
        const slug = String(query.get('slug') || '').trim();
        const limit = Math.min(500, Math.max(1, Number(query.get('limit')) || 500));
        const offset = Math.max(0, Number(query.get('offset')) || 0);
        const row = (brainApi.listModelProviders?.() || [])
          .map((candidate) => brainApi.getModelProviderWithKey?.(candidate.id) || candidate)
          .find((candidate) => isPortkeyIntegrationRow(candidate)
            && portkeySlugFromRow(candidate) === slug
            && _readPortkeyIntegrationMeta(brainApi, candidate.id).gateway_id === gatewayId);
        if (!slug || !row) return jsonResponse(res, 404, { error: 'integration not found for this gateway' });
        const modelRead = safeListModelsByProvider(brainApi, row.id, null);
        const models = modelRead.ok ? modelRead.models : [];
        return jsonResponse(res, 200, {
          ok: true,
          slug,
          total: models.length,
          models: models.slice(offset, offset + limit).map((model) => ({
            id: model.id,
            model_id: model.model_id,
            enabled: model.enabled === 1 || model.enabled === true,
            verification_status: model.verification_status || '',
            last_seen_at: model.last_seen_at || '',
          })),
        });
      } catch (e) {
        return jsonResponse(res, 400, { error: e.message });
      }
    }
    // One card's summary — what the client polls every 2 s
    // while a resolution is running. The SAME object buildGatewaySummary
    // produces for this id, never a second projection of the same facts.
    const gatewayGetPath = p.match(/^\/api\/models\/gateways\/portkey\/([a-zA-Z0-9_-]+)$/);
    if (gatewayGetPath && m === 'GET') {
      if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
      try {
        const gatewayId = decodeURIComponent(gatewayGetPath[1]);
        const gateway = buildGatewaySummary(brainApi).find((entry) => entry.id === gatewayId);
        if (!gateway) return jsonResponse(res, 404, { error: 'gateway not found' });
        return jsonResponse(res, 200, { ok: true, gateway });
      } catch (e) {
        return jsonResponse(res, 500, { error: e.message });
      }
    }

  return undefined;
}

// The one-shot boot pass. A row that has never been checked, or
// that is sitting on a wrong host, gets one resolution attempt at startup —
// no timer, no repeat, and the boot sequence never waits for it.
function startBootGatewayResolution({ brainApi, onSettled = null } = {}) {
  if (!brainApi) return [];
  const started = [];
  // `resolving` is in this list because a process that died mid-run (or
  // a run the stale guard stopped) leaves a persisted {status:'running'}
  // marker with no job behind it. Boot is the one place that can tell the
  // difference — nothing is in flight in a process that has just started —
  // so it is also the only self-heal this feature needs (still no timer).
  const BOOT_STATES = new Set([GW_UNCHECKED, GW_NEEDS_DATA_PLANE_URL, GW_RESOLVING]);
  for (const entry of buildGatewaySummary(brainApi)) {
    if (!entry.enabled) continue;
    if (!BOOT_STATES.has(entry.state)) continue;
    started.push(entry.id);
    Promise.resolve(startResolution({ brainApi, gatewayId: entry.id, reason: 'boot', onSettled }))
      .catch((err) => console.warn(`[model-gateways] boot resolution for ${entry.id} failed: ${err && err.message ? err.message : err}`));
  }
  return started;
}

// The llm/ -> http/ seam (see llm/portkey-resolve.js's header): the resolver
// persists a winning base_url through THIS module's single credential writer
// rather than importing it, because the require edge may only run one way.
setGatewayCredentialWriter(_writePortkeyGatewayCredential);

module.exports = {
  GATEWAY_STATES,
  PORTKEY_CARD_MODELS_PREVIEW,
  classifyGatewayState,
  buildGatewaySummary,
  upsertPortkeyGateway,
  handleModelGatewayRoute,
  startBootGatewayResolution,
};
