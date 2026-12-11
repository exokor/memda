'use strict';
const S = require('../state');
const FALLBACK_POLICY_ID = 'default';



function nowIso() {
  return new Date().toISOString();
}

function normalizeProviderType(value) {
  const text = String(value || '').trim().toLowerCase().replace(/_/g, '-');
  if (text === 'kimi' || text === 'kimi-k2' || text === 'moonshot-ai') return 'moonshot';
  if (text === 'z-ai' || text === 'zhipu' || text === 'zhipu-ai') return 'zai';
  if (text === 'openai-compatible' || text.startsWith('openai-compatible-')) return 'openai';
  return text;
}

function providerDisplayName(type) {
  S.providerRegistry.ensureBootstrapped();
  const entry = S.providerRegistry.get(normalizeProviderType(type));
  if (entry?.manifest?.label) return entry.manifest.label;
  return String(type || 'Provider')
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.length <= 3 ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ') || 'Provider';
}

function getKv(brain, key) {
  try { return typeof brain?.getKv === 'function' ? brain.getKv(key) : ''; } catch { return ''; }
}

function setKv(brain, key, value) {
  try {
    if (typeof brain?.setKv === 'function') {
      brain.setKv(key, value);
      return true;
    }
  } catch {
    /* expected: brain.setKv throws when the brain DB is absent/locked (SQLITE_BUSY) or the
       caller passed a plain object stub; routing-policy KV writes are advisory persistence of
       policy settings, and the caller sees `false` below and treats the setting as not stored. */
  }
  return false;
}

function kvBool(brain, key, fallback) {
  const raw = getKv(brain, key);
  if (raw === '') return fallback;
  const text = String(raw).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(text)) return true;
  if (['0', 'false', 'no', 'off'].includes(text)) return false;
  return fallback;
}

function getRoutingPolicySettings(brain) {
  if (typeof brain?.ensureModelRoutingPolicy === 'function') {
    try {
      const row = brain.ensureModelRoutingPolicy('default');
      if (row) {
        return {
          mode: row.mode || 'smart',
          fallback_enabled: (row.mode || 'smart') !== 'strict',
          cli_tail: row.cli_tail !== false,
          finalization_fallback: row.finalization_fallback !== false,
          last_refreshed_at: row.last_generated_at || null,
          last_effective_at: row.last_effective_at || null,
          last_error: row.last_error || null,
          stale_reason: row.stale_reason || null,
        };
      }
    } catch {
      /* expected: brain.ensureModelRoutingPolicy throws when the model_routing_policy table has
         not been migrated yet (older brain DB) or the read hits SQLITE_BUSY; the KV-backed read
         directly below is the declared fallback, so the caller still gets a full settings
         object, just sourced from KV instead of the policy row. */
    }
  }
  const rawMode = String(getKv(brain, S.POLICY_KEYS.mode) || 'smart').trim().toLowerCase();
  const mode = S.VALID_MODES.has(rawMode) ? rawMode : 'smart';
  return {
    mode,
    fallback_enabled: mode !== 'strict',
    cli_tail: kvBool(brain, S.POLICY_KEYS.cliTail, true),
    finalization_fallback: kvBool(brain, S.POLICY_KEYS.finalizationFallback, true),
    last_refreshed_at: getKv(brain, S.POLICY_KEYS.lastRefreshAt) || null,
  };
}

function setRoutingPolicySettings(brain, input = {}) {
  const current = getRoutingPolicySettings(brain);
  const next = { ...current };
  if (Object.prototype.hasOwnProperty.call(input, 'mode')) {
    const mode = String(input.mode || '').trim().toLowerCase();
    if (!S.VALID_MODES.has(mode)) throw new Error(`Invalid routing policy mode: ${input.mode}`);
    next.mode = mode;
    next.fallback_enabled = mode !== 'strict';
  }
  if (Object.prototype.hasOwnProperty.call(input, 'cli_tail')) next.cli_tail = input.cli_tail !== false;
  if (Object.prototype.hasOwnProperty.call(input, 'cliTail')) next.cli_tail = input.cliTail !== false;
  if (Object.prototype.hasOwnProperty.call(input, 'finalization_fallback')) next.finalization_fallback = input.finalization_fallback !== false;
  if (Object.prototype.hasOwnProperty.call(input, 'finalizationFallback')) next.finalization_fallback = input.finalizationFallback !== false;

  if (typeof brain?.updateModelRoutingPolicy === 'function') {
    try {
      const row = brain.updateModelRoutingPolicy('default', {
        mode: next.mode,
        cli_tail: next.cli_tail,
        finalization_fallback: next.finalization_fallback,
      });
      return getRoutingPolicySettings({
        ...brain,
        ensureModelRoutingPolicy: () => row,
      });
    } catch {
      /* expected: brain.updateModelRoutingPolicy throws when the model_routing_policy table is
         missing (pre-migration brain) or the write hits SQLITE_BUSY; the KV writes below are the
         declared fallback store, so the caller still receives the merged settings — just
         persisted to KV rather than the policy row. */
    }
  }
  setKv(brain, S.POLICY_KEYS.mode, next.mode);
  setKv(brain, S.POLICY_KEYS.cliTail, next.cli_tail ? '1' : '0');
  setKv(brain, S.POLICY_KEYS.finalizationFallback, next.finalization_fallback ? '1' : '0');
  return getRoutingPolicySettings(brain);
}

function modelMatchesProvider(model, type) {
  try {
    S.providerRegistry.ensureBootstrapped();
    return S.providerRegistry.modelMatchesProvider(model, normalizeProviderType(type));
  } catch {
    return true;
  }
}

function defaultModelForProvider(type) {
  S.providerRegistry.ensureBootstrapped();
  return S.providerRegistry.getDefaultModel(normalizeProviderType(type)) || S.providerRegistry.getDefaultModel('anthropic') || '';
}

function modelForProvider(brain, type, fallbackModel) {
  const providerType = normalizeProviderType(type);
  const specific = getKv(brain, `memda_model_${providerType}`);
  if (specific && modelMatchesProvider(specific, providerType)) return specific;
  if (fallbackModel && modelMatchesProvider(fallbackModel, providerType)) return fallbackModel;
  const global = getKv(brain, 'memda_model');
  if (global && modelMatchesProvider(global, providerType)) return global;
  return defaultModelForProvider(providerType);
}

function providerRuntimeType(row = {}) {
  const type = normalizeProviderType(row.type || row.provider_type);
  // Row-scoped auth method: a Portkey gateway route row must never be resolved
  // to the CLI runtime just because the type-wide auth_method setting says so.
  const authMethod = S.effectiveAuthMethod(row);
  if (type === 'anthropic' && authMethod === 'claude_cli') return 'claude-cli';
  if (type === 'openai' && authMethod === 'codex_cli') return 'codex-cli';
  return type;
}

function providerRuntimeAccess(row = {}, env = process.env) {
  const type = normalizeProviderType(row.type || row.provider_type);
  const authMethod = S.effectiveAuthMethod(row);
  if (!row.enabled) return { ok: false, kind: 'disabled', reason: 'Provider is disabled.' };
  if (S.LOCAL_PROVIDER_TYPES.has(type)) return { ok: true, kind: 'local', reason: 'Local runtime provider.' };
  if (authMethod && authMethod !== 'api_key') return { ok: true, kind: authMethod, reason: 'Configured provider auth method.' };
  if (row.api_key_encrypted) return { ok: true, kind: 'stored_credential', reason: 'Stored provider credential.' };
  if (S.fallbackInternals._hasEnvKey(type, env)) return { ok: true, kind: 'environment', reason: 'Credential available from environment.' };
  return { ok: false, kind: 'missing_credential', reason: 'No stored credential or environment key.' };
}

function uniqueTruthy(values = []) {
  const out = [];
  const seen = new Set();
  for (const value of values) {
    const text = String(value || '').trim();
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

function firstRuntimeHealthWithEvidence(ids = [], health) {
  if (!health || typeof health.getProviderHealth !== 'function') return null;
  for (const id of uniqueTruthy(ids)) {
    let runtime = null;
    try {
      runtime = health.getProviderHealth(id);
    } catch {
      /* expected: health.getProviderHealth throws for an id the health module has never seen
         (or when a test injects a partial health stub); `runtime` stays null, the guard below
         skips this id, and the caller falls through to the next id / to null = "no runtime
         evidence for this provider". */
    }
    if (runtime && Number(runtime.totalCalls || 0) > 0) return runtime;
  }
  return null;
}

function firstPersistedHealthStatus(providers = [], model, brain, options = {}) {
  for (const provider of uniqueTruthy(providers)) {
    const persisted = S.getProviderHealthStatus(provider, model, {
      brain,
      maxAgeMs: options.persistedMaxAgeMs,
    });
    if (persisted) return persisted;
  }
  return null;
}

function failureRateSummary({ circuit, circuitStats, runtime, persisted, runtimeHasEvidence } = {}) {
  const fromCircuit = circuit || circuitStats;
  if (fromCircuit && Number(fromCircuit.total || 0) > 0) {
    return {
      failures: Number(fromCircuit.failures || 0),
      total: Number(fromCircuit.total || 0),
      failure_rate: Number(fromCircuit.failure_rate || 0),
      failure_rate_pct: Number(fromCircuit.failure_rate_pct || Math.round(Number(fromCircuit.failure_rate || 0) * 100)),
      source: fromCircuit.state === 'open' ? 'circuit_open' : 'recent_window',
      window_ms: Number(fromCircuit.window_ms || 0) || null,
      threshold: Number(fromCircuit.threshold || 0),
      min_calls: Number(fromCircuit.min_calls || 0),
      min_failures: Number(fromCircuit.min_failures || 0),
      low_sample: fromCircuit.low_sample === true,
    };
  }
  if (runtimeHasEvidence) {
    const failureRate = Number(runtime?.failureRate || 0);
    const total = Number(runtime?.totalCalls || 0);
    return {
      failures: Number.isFinite(failureRate) ? Math.round(failureRate * total) : null,
      total,
      failure_rate: Number.isFinite(failureRate) ? failureRate : null,
      failure_rate_pct: Number.isFinite(failureRate) ? Math.round(failureRate * 100) : null,
      source: 'runtime',
      window_ms: null,
      threshold: null,
      min_calls: null,
      min_failures: null,
      low_sample: false,
    };
  }
  if (persisted) {
    const ok = persisted.ok === true;
    return {
      failures: ok ? 0 : 1,
      total: 1,
      failure_rate: ok ? 0 : 1,
      failure_rate_pct: ok ? 0 : 100,
      source: 'last_check',
      window_ms: null,
      threshold: null,
      min_calls: null,
      min_failures: null,
      low_sample: true,
    };
  }
  return null;
}

function candidateHealth(context, id, type, model, options) {
  if (context.ignoreHealth) return S.NEUTRAL_HEALTH;
  return publicRuntimeHealth(id, type, model, context.health, context.brain, options);
}

function publicRuntimeHealth(id, type, model, health, brain, options = {}) {
  const runtimeType = options.runtimeType || type;
  const providerType = options.providerType || type;
  const nowMs = options.nowMs || Date.now();
  const runtime = firstRuntimeHealthWithEvidence([id, runtimeType, providerType], health);
  const persisted = firstPersistedHealthStatus([runtimeType, providerType, id], model, brain, options);
  // Row identity FIRST, type/runtime as fallback (never the reverse): `id` is
  // this candidate/route's OWN id (row.id for provider-card rows; the CLI/env id
  // otherwise — see call sites rowCandidate/_hydratePersistedRouteHealth).
  // Checking the bare TYPE first — as before — let one row's poisoned circuit
  // block a DIFFERENT, healthy row of the same type+model.
  // This identity-first check fixes exactly that case. The runtimeType/
  // providerType fallback still matters and stays after id: CLI/oauth-proxy
  // routed rows (codex-cli, claude-cli, oauth_proxy) share one real backend
  // across whatever DB row picked them, so their circuit is legitimately
  // type/runtime-scoped, not row-scoped.
  const circuitProviders = [id, runtimeType, providerType].filter(Boolean);
  const circuit = S.getFirstProviderModelCircuit(circuitProviders, model, {
    brain,
    nowMs,
  });
  const circuitStats = circuit || S.getFirstProviderModelCircuitStats(circuitProviders, model, {
    brain,
    nowMs,
  });
  const runtimeHasEvidence = runtime && Number(runtime.totalCalls || 0) > 0;
  const rate = failureRateSummary({ circuit, circuitStats, runtime, persisted, runtimeHasEvidence });
  const status = circuit ? 'error' : (runtimeHasEvidence ? runtime.status : (persisted ? persisted.status : 'unknown'));
  return {
    status,
    consecutive_failures: runtimeHasEvidence ? (runtime?.consecutiveFailures || 0) : 0,
    failures: rate?.failures ?? null,
    total: rate?.total ?? 0,
    failure_rate: rate?.failure_rate ?? null,
    failure_rate_pct: rate?.failure_rate_pct ?? null,
    failure_rate_source: rate?.source || '',
    failure_rate_window_ms: rate?.window_ms ?? null,
    failure_rate_threshold: rate?.threshold ?? null,
    min_calls: rate?.min_calls ?? null,
    min_failures: rate?.min_failures ?? null,
    low_sample: rate?.low_sample === true,
    last_error: circuit?.error || runtime?.lastError?.message || persisted?.error || '',
    last_success_at: runtimeHasEvidence && runtime?.lastSuccess ? runtime.lastSuccess.toISOString?.() || String(runtime.lastSuccess) : null,
    persisted_status: persisted || null,
    circuit_breaker: circuit || null,
    circuit_stats: circuitStats || null,
  };
}

function loadProviderRows(brain) {
  const rows = [];
  try {
    for (const row of brain?.listModelProviders?.() || []) {
      if (!row || S.GATEWAY_ONLY_TYPES.has(normalizeProviderType(row.type))) continue;
      try {
        rows.push(brain.getModelProviderWithKey?.(row.id) || row);
      } catch {
        rows.push(row);
      }
    }
  } catch {
    /* expected: brain.listModelProviders throws when the brain DB is unavailable/locked; `rows`
       keeps whatever was already appended and the caller reads an empty-or-partial provider
       list, which downstream is indistinguishable from "no provider cards configured" — the
       env/CLI-tail candidate sources still populate the routing chain. */
  }
  return rows;
}

function firstEnabledModelForProvider(brain, providerId, providerType = '') {
  try {
    const model = (brain?.listModelsByProvider?.(providerId) || [])
      .find((item) => item && item.enabled !== 0
        && !S.isDecideOnlyModel({ providerType, modelId: item.model_id || item.modelId }));
    return model?.model_id || model?.modelId || '';
  } catch {
    return '';
  }
}

function rowCandidate(row, context) {
  const type = normalizeProviderType(row.type);
  const runtimeType = providerRuntimeType(row);
  const access = providerRuntimeAccess(row, context.env);
  const firstModel = firstEnabledModelForProvider(context.brain, row.id, row.type);
  const providerModel = modelForProvider(context.brain, type, firstModel);
  const model = runtimeType !== type && runtimeType.endsWith('-cli')
    ? (modelMatchesProvider(providerModel, runtimeType) ? providerModel : defaultModelForProvider(runtimeType))
    : providerModel;
  const health = candidateHealth(context, row.id, runtimeType, model, {
    providerType: type,
    runtimeType,
  });
  const circuitOpen = !!health.circuit_breaker;
  const isDown = circuitOpen || health.status === 'down';
  const routePolicy = typeof context.brain?.getProviderRoutePolicy === 'function'
    ? context.brain.getProviderRoutePolicy(type)
    : 'auto';
  const included = access.ok && !isDown;
  return {
    id: row.id || `${type}-default`,
    provider_id: row.id || null,
    provider_type: type,
    runtime_type: runtimeType,
    provider_name: row.name || providerDisplayName(type),
    label: row.name || providerDisplayName(type),
    model,
    source: 'provider-card',
    connection_kind: row.auth_method && row.auth_method !== 'api_key' ? row.auth_method : 'direct',
    route_policy: routePolicy,
    runtime_access: access.kind,
    included,
    excluded_reason: included ? '' : (circuitOpen ? 'Rolling error rate crossed the fallback threshold; auto-fallback is active until recovery probes succeed.' : (isDown ? 'Provider is marked down by runtime health.' : access.reason)),
    health,
    updated_at: row.updated_at || '',
    created_at: row.created_at || '',
  };
}

function envCandidate(type, context) {
  const providerType = normalizeProviderType(type);
  if (!S.fallbackInternals._hasEnvKey(providerType, context.env)) return null;
  const model = modelForProvider(context.brain, providerType, '');
  const id = `${providerType}-env`;
  const health = candidateHealth(context, id, providerType, model, {});
  const circuitOpen = !!health.circuit_breaker;
  const isDown = circuitOpen || health.status === 'down';
  return {
    id,
    provider_id: null,
    provider_type: providerType,
    runtime_type: providerType,
    provider_name: providerDisplayName(providerType),
    label: `${providerDisplayName(providerType)} env`,
    model,
    source: 'environment',
    connection_kind: 'environment',
    route_policy: 'auto',
    runtime_access: 'environment',
    included: !isDown,
    excluded_reason: isDown ? (circuitOpen ? 'Rolling error rate crossed the fallback threshold; auto-fallback is active until recovery probes succeed.' : 'Provider is marked down by runtime health.') : '',
    health,
    updated_at: '',
  };
}

function cliCandidate(id, bin, context) {
  const available = context.settings.cli_tail && context.isCliAvailable(bin);
  const model = defaultModelForProvider(id);
  const health = candidateHealth(context, id, id, model, {});
  const circuitOpen = !!health.circuit_breaker;
  const isDown = circuitOpen || health.status === 'down';
  return {
    id,
    provider_id: null,
    provider_type: id,
    runtime_type: id,
    provider_name: providerDisplayName(id),
    label: providerDisplayName(id),
    model,
    source: 'cli-tail',
    connection_kind: 'cli',
    route_policy: 'auto',
    runtime_access: available ? 'cli' : 'missing_cli',
    included: available && !isDown,
    excluded_reason: available
      ? (isDown ? (circuitOpen ? 'Rolling error rate crossed the fallback threshold; auto-fallback is active until recovery probes succeed.' : 'Provider is marked down by runtime health.') : '')
      : `${bin} CLI not found or CLI fallback is disabled.`,
    health,
    updated_at: '',
  };
}

function providerTypeOrderScore(candidate, defaultType) {
  if (candidate.provider_type === defaultType || candidate.runtime_type === defaultType) return -1000;
  if (!candidate.included) return 1000;
  if (candidate.health?.status === 'healthy') return 0;
  if (candidate.health?.status === 'degraded') return 10;
  if (candidate.source === 'provider-card') return 20;
  if (candidate.source === 'environment') return 30;
  if (candidate.source === 'cli-tail') return 70;
  return 50;
}

// Identity is the provider CARD (provider_id), never the type: two cards of one type are
// two routes. Same-type cards are RANKED (the type's preferred id, included before excluded,
// created_at ASC, then id -- never updated_at), not filtered.
function dedupeProviderCandidates(candidates, brain) {
  const preferredByType = new Map();
  for (const row of loadProviderRows(brain)) {
    const type = normalizeProviderType(row.type);
    if (preferredByType.has(type)) continue;
    try {
      // honorPolicy:false -- this runs WHILE generating the policy; reading it here recurses.
      preferredByType.set(type, brain.getPreferredModelProviderForType?.(type, { honorPolicy: false })?.id || '');
    } catch {
      /* expected: brain.getPreferredModelProviderForType throws on an unavailable/locked brain DB;
         the type then has no preferred-id hint and its cards rank by included / created_at / id. */
    }
  }
  const unique = new Map();
  for (const candidate of candidates) {
    const key = candidate.source === 'provider-card' ? `card:${candidate.provider_id || candidate.id}` : candidate.id;
    if (!unique.has(key)) unique.set(key, candidate);
  }
  const cmp = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
  const rank = (a, b) => {
    const preferredId = preferredByType.get(a.provider_type);
    return cmp(preferredId && a.provider_id === preferredId ? 0 : 1, preferredId && b.provider_id === preferredId ? 0 : 1)
      || cmp(a.included ? 0 : 1, b.included ? 0 : 1)
      || cmp(Date.parse(a.created_at || '') || 0, Date.parse(b.created_at || '') || 0)
      || cmp(String(a.id || ''), String(b.id || ''));
  };
  return { candidates: Array.from(unique.values()), rank };
}

function orderCandidates(candidates, defaultType, rank) {
  const sorted = candidates.slice().sort((a, b) => {
    const ar = providerTypeOrderScore(a, defaultType);
    const br = providerTypeOrderScore(b, defaultType);
    if (ar !== br) return ar - br;
    if (String(b.updated_at || '') !== String(a.updated_at || '')) return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
    return String(a.label || a.id).localeCompare(String(b.label || b.id));
  });
  // Same-type cards keep the slots the general ordering gave their type, refilled in rank order.
  const isCard = (c) => c.source === 'provider-card';
  const refilled = new Map();
  for (const type of new Set(sorted.filter(isCard).map((c) => c.provider_type))) {
    refilled.set(type, sorted.filter((c) => isCard(c) && c.provider_type === type).sort(rank));
  }
  return sorted.map((c) => (isCard(c) ? refilled.get(c.provider_type).shift() : c));
}

function primaryFromCandidates(candidates, defaultType) {
  if (defaultType) {
    const exact = candidates.find((candidate) => candidate.included && (
      candidate.provider_type === defaultType || candidate.runtime_type === defaultType
    ));
    if (exact) return exact;
  }
  return candidates.find((candidate) => candidate.included && candidate.source !== 'cli-tail')
    || candidates.find((candidate) => candidate.included)
    || null;
}

function applyDefaultRepair(brain, policy) {
  const actions = [];
  const currentType = policy.default?.configured_provider_type || '';
  const primary = policy.default?.candidate || null;
  if (!primary || primary.source === 'cli-tail') return actions;
  const needsProvider = !currentType || policy.default.status === 'unusable';
  const needsModel = primary.model && !getKv(brain, 'memda_model');
  if (!needsProvider && !needsModel) return actions;
  try {
    if (typeof brain.setDefaultProviderSelection === 'function') {
      brain.setDefaultProviderSelection({
        type: primary.provider_type,
        requestedModel: primary.model,
        targetModel: primary.model,
      });
    } else {
      setKv(brain, 'memda_provider', primary.provider_type);
      if (primary.model) setKv(brain, 'memda_model', primary.model);
    }
    actions.push({
      type: needsProvider ? 'default_provider_selected' : 'default_model_selected',
      provider_type: primary.provider_type,
      model: primary.model,
    });
  } catch (err) {
    actions.push({ type: 'default_repair_failed', error: err.message || String(err) });
  }
  return actions;
}

function buildRoutingPolicy(options = {}) {
  S.providerRegistry.ensureBootstrapped();
  const brain = options.brain;
  const env = options.env || process.env;
  const health = options.health || safeDefaultHealth();
  // settingsOverride / ignoreHealth: the seed computation (see _seedPolicy) is independent
  // of the user's mode/cli_tail toggles and of transient health.
  const settings = options.settingsOverride
    ? { ...getRoutingPolicySettings(brain), ...options.settingsOverride }
    : getRoutingPolicySettings(brain);
  const context = {
    brain,
    env,
    health,
    ignoreHealth: options.ignoreHealth === true,
    settings,
    isCliAvailable: options.isCliAvailable || S.isCliBinaryAvailable,
  };
  const rawDefault = normalizeProviderType(getKv(brain, 'memda_provider') || '');
  const rawDefaultSource = getKv(brain, 'memda_provider') ? 'provider-card' : 'auto';
  const deduped = dedupeProviderCandidates(loadProviderRows(brain).map((row) => rowCandidate(row, context)), brain);
  const rowCandidates = deduped.candidates;
  const rowTypes = new Set(rowCandidates.map((candidate) => candidate.provider_type));
  const envCandidates = S.providerRegistry.ids()
    .filter((id) => !rowTypes.has(normalizeProviderType(id)) && !String(id).endsWith('-cli'))
    .map((id) => envCandidate(id, context))
    .filter(Boolean);
  const cliCandidates = [
    cliCandidate('claude-cli', 'claude', context),
    cliCandidate('codex-cli', 'codex', context),
  ];
  let candidates = rowCandidates.concat(envCandidates, cliCandidates);
  if (settings.mode === 'strict' && rawDefault) {
    candidates = candidates.map((candidate) => {
      const isDefault = rawDefault && (candidate.provider_type === rawDefault || candidate.runtime_type === rawDefault);
      if (isDefault) return candidate;
      return { ...candidate, included: false, excluded_reason: 'Strict mode only uses the provider-card default.' };
    });
  }
  let ordered = orderCandidates(candidates, rawDefault, deduped.rank);
  const primary = primaryFromCandidates(ordered, rawDefault);
  if (settings.mode === 'strict' && !rawDefault && primary) {
    ordered = ordered.map((candidate) => {
      if (candidate.id === primary.id) return candidate;
      return { ...candidate, included: false, excluded_reason: 'Strict mode will use the initialized provider-card default.' };
    });
  }
  let chain = ordered.filter((candidate) => candidate.included);
  if (primary) {
    chain = [primary].concat(chain.filter((candidate) => candidate.id !== primary.id));
  }
  chain = chain.map((candidate, index) => ({
    ...candidate,
    order: index + 1,
    role: index === 0 ? 'primary' : 'fallback',
  }));
  const defaultCandidate = rawDefault
    ? ordered.find((candidate) => candidate.provider_type === rawDefault || candidate.runtime_type === rawDefault) || null
    : primary;
  const policy = {
    generated_at: nowIso(),
    settings,
    trigger_classes: Array.from(S.fallbackInternals.FALLTHROUGH_CLASSES || []),
    default: {
      configured_provider_type: rawDefault || null,
      source: rawDefaultSource,
      status: rawDefault
        ? (defaultCandidate?.included ? 'usable' : 'unusable')
        : (primary ? 'auto-selected' : 'missing'),
      provider_type: (defaultCandidate || primary)?.provider_type || null,
      runtime_type: (defaultCandidate || primary)?.runtime_type || null,
      provider_name: (defaultCandidate || primary)?.provider_name || null,
      model: (defaultCandidate || primary)?.model || null,
      reason: defaultCandidate?.included
        ? 'Provider-card default is usable.'
        : (defaultCandidate?.excluded_reason || (primary ? 'No explicit default; using best available provider.' : 'No usable provider found.')),
      candidate: defaultCandidate || primary || null,
    },
    chain,
    candidates: ordered,
    excluded: ordered.filter((candidate) => !candidate.included),
    circuit_breakers: S.listProviderModelCircuits({ brain }),
    recommendations: [],
    actions: [],
  };
  if (!rawDefault && primary && primary.source !== 'cli-tail') {
    policy.recommendations.push({
      type: 'select_default_provider',
      provider_type: primary.provider_type,
      model: primary.model,
      message: 'No provider-card default is set. CTM can initialize it from the best available provider.',
    });
  } else if (rawDefault && defaultCandidate && !defaultCandidate.included && primary && primary.provider_type !== rawDefault) {
    policy.recommendations.push({
      type: 'repair_unusable_default',
      provider_type: primary.provider_type,
      model: primary.model,
      message: 'The current default is not usable. Refresh can move the default to the best available provider.',
    });
  }

  if (options.repairDefault) {
    policy.actions = applyDefaultRepair(brain, policy);
    const refreshStamp = nowIso();
    setKv(brain, S.POLICY_KEYS.lastRefreshAt, refreshStamp);
    if (typeof brain.updateModelRoutingPolicy === 'function') {
      try {
        brain.updateModelRoutingPolicy('default', { last_generated_at: refreshStamp });
      } catch {
        /* expected: this write only stamps last_generated_at and throws when the policy row is
           missing or the brain DB is locked; the same stamp was already written to KV via
           setKv(POLICY_KEYS.lastRefreshAt) on the line above, so the caller's returned policy
           still carries the refresh time. The repair actions themselves already succeeded. */
      }
    }
    if (policy.actions.some((action) => !/failed$/.test(action.type))) {
      const recomputed = buildRoutingPolicy({ ...options, repairDefault: false });
      recomputed.actions = policy.actions;
      return recomputed;
    }
    policy.settings = getRoutingPolicySettings(brain);
  }
  return policy;
}

function _persistedSettings(policyRow = {}) {
  const mode = S.VALID_MODES.has(policyRow.mode) ? policyRow.mode : 'smart';
  return {
    mode,
    fallback_enabled: mode !== 'strict',
    cli_tail: policyRow.cli_tail !== false,
    finalization_fallback: policyRow.finalization_fallback !== false,
    last_refreshed_at: policyRow.last_generated_at || null,
    last_effective_at: policyRow.last_effective_at || null,
    last_error: policyRow.last_error || null,
    stale_reason: policyRow.stale_reason || null,
  };
}

function _defaultFromPersisted(brain, chain = [], settings = {}) {
  const primary = chain[0] || null;
  const configuredType = normalizeProviderType(getKv(brain, 'memda_provider') || '');
  if (primary) {
    const matchesDefault = configuredType && (
      primary.provider_type === configuredType || primary.runtime_type === configuredType
    );
    return {
      configured_provider_type: configuredType || null,
      source: getKv(brain, 'memda_provider') ? 'provider-card' : 'auto',
      status: configuredType ? (matchesDefault ? 'usable' : 'fallback-ready') : 'auto-selected',
      provider_type: primary.provider_type || null,
      runtime_type: primary.runtime_type || primary.provider_type || null,
      provider_name: primary.provider_name || primary.label || providerDisplayName(primary.provider_type),
      model: primary.model || primary.model_id || null,
      reason: matchesDefault
        ? 'Provider-card default is usable.'
        : (settings.mode === 'strict'
          ? 'Strict mode uses the persisted default route.'
          : 'Persisted effective route is ready.'),
      candidate: primary,
    };
  }
  return {
    configured_provider_type: configuredType || null,
    source: configuredType ? 'provider-card' : 'auto',
    status: 'missing',
    provider_type: null,
    runtime_type: null,
    provider_name: null,
    model: null,
    reason: settings.last_error || 'No usable provider route has been materialized yet.',
    candidate: null,
  };
}

function _hydratePersistedRouteHealth(brain, route = {}, options = {}) {
  const runtimeType = route.runtime_type || route.runtimeType || route.provider_type || route.providerType;
  const providerType = route.provider_type || route.providerType || route.type;
  const model = route.model || route.model_id || route.modelId || '';
  const health = publicRuntimeHealth(
    route.provider_id || route.providerId || route.id,
    runtimeType || providerType,
    model,
    options.health,
    brain,
    {
      providerType,
      runtimeType,
      persistedMaxAgeMs: options.persistedMaxAgeMs ?? S.ROUTING_POLICY_DISPLAY_HEALTH_MAX_AGE_MS,
    }
  );
  return {
    ...route,
    health_status: health.status,
    health,
  };
}

function _routeCircuitOpen(route = {}) {
  return route?.health?.circuit_breaker?.state === 'open';
}

function _circuitExcludedRoute(route = {}) {
  const circuit = route?.health?.circuit_breaker || {};
  const failures = Number(circuit.failures || 0);
  const total = Number(circuit.total || 0);
  const rate = circuit.failure_rate_pct != null
    ? Number(circuit.failure_rate_pct)
    : Math.round(Number(circuit.failure_rate || 0) * 100);
  const hours = Number(circuit.window_ms || 0) / (60 * 60 * 1000);
  const windowLabel = hours >= 1 ? `${Math.round(hours)}h` : 'rolling window';
  return {
    ...route,
    included: false,
    excluded_reason: `Auto-fallback active: ${rate}% errors over ${windowLabel} (${failures}/${total}); route stays skipped until recovery probes succeed.`,
  };
}

function _routeKey(route = {}) {
  return [
    route.provider_id || '',
    route.runtime_type || route.provider_type || '',
    route.provider_type || '',
    route.model || route.model_id || '',
  ].join('|');
}

// Identity is the provider row id, or the runtime type for CLI routes
// (which have no provider row). The model is a stored attribute, never identity.
function routeIdentity(route) {
  if (!route) return '';
  return String(
    route.provider_id || route.providerId
    || route.runtime_type || route.runtimeType
    || route.provider_type || route.providerType
    || ''
  ).trim();
}

function _assertOwnerWritable(brain) {
  if (!brain || typeof brain.replaceModelRoutingPolicyRoutes !== 'function' || typeof brain.seedModelRoutingPolicyRoutes !== 'function') {
    throw new Error('Memda brain does not support routing policy route edits');
  }
  if (typeof brain.isReadOnly === 'function' && brain.isReadOnly() === true) {
    throw new S.RoutingPolicyError('read_only', 'The fallback list can only be written by the brain owner');
  }
}

function _readSnapshot(brain) {
  if (!brain || typeof brain.getModelRoutingPolicy !== 'function') return { policy: {}, routes: { effective: [] } };
  return brain.getModelRoutingPolicy(FALLBACK_POLICY_ID) || { policy: {}, routes: { effective: [] } };
}

function _storedRoutes(snapshot) {
  const rows = Array.isArray(snapshot?.routes?.effective) ? snapshot.routes.effective : [];
  return rows.filter((route) => route && route.enabled !== false);
}

function _dedupeByIdentity(routes = []) {
  const seen = new Set();
  const out = [];
  for (const route of routes) {
    const id = routeIdentity(route);
    if (!route || !id || seen.has(id)) continue;
    seen.add(id);
    out.push(route);
  }
  return out;
}

// The computed suggestion: buildRoutingPolicy's included candidates, primary first,
// independent of mode / cli_tail / health (see SEED_SETTINGS).
function _seedPolicy(options = {}) {
  return buildRoutingPolicy({
    brain: options.brain,
    env: options.env,
    health: options.health,
    isCliAvailable: options.isCliAvailable,
    repairDefault: false,
    ignoreHealth: true,
    settingsOverride: S.SEED_SETTINGS,
  });
}

// A candidate/stored route -> the row shape replaceModelRoutingPolicyRoutes stores.
// Health is display-time state and is never persisted.
function _storedRowFrom(route, index) {
  return {
    provider_id: route.provider_id || null,
    provider_type: route.provider_type || route.providerType || route.type,
    runtime_type: route.runtime_type || route.provider_type || route.type,
    provider_name: route.provider_name || null,
    label: route.label || route.provider_name || null,
    model_registry_id: route.model_registry_id || null,
    model: route.model_id || route.model || null,
    source: route.source || null,
    connection_kind: route.connection_kind || null,
    route_policy: route.route_policy || null,
    runtime_access: route.runtime_access || null,
    role: index === 0 ? 'primary' : 'fallback',
  };
}

// The stored list as FallbackRoute[] (no filtering — that is getFallbackRoutes' job).
function _listed(brain) {
  return _storedRoutes(_readSnapshot(brain)).map((route, index) => ({
    ...route,
    id: routeIdentity(route),
    model_id: route.model_id || route.model || null,
    order: index + 1,
    role: index === 0 ? 'primary' : 'fallback',
  }));
}

function _writeList(brain, routes) {
  brain.replaceModelRoutingPolicyRoutes(FALLBACK_POLICY_ID, 'effective', routes.map(_storedRowFrom));
  return _listed(brain);
}

function _routeStatus(brain, route) {
  if (route.provider_id && typeof brain?.getModelProvider === 'function') {
    let row = null;
    try { row = brain.getModelProvider(route.provider_id); } catch { row = null; /* expected: brain unavailable/locked — status degrades to 'ok' */ }
    if (row && !row.enabled) return 'provider_disabled';
    const modelId = route.model_id || route.model;
    if (row && modelId && typeof brain.listModelsByProvider === 'function') {
      let models = [];
      try { models = brain.listModelsByProvider(route.provider_id) || []; } catch { models = []; /* expected: catalog read failure — status degrades to 'ok' */ }
      if (models.length && !models.some((m) => (m.model_id || m.modelId) === modelId && m.enabled !== 0)) return 'model_unavailable';
    }
  }
  return 'ok';
}

function _publicFallbackRoute(brain, route, index, extras = {}) {
  const hydrated = _hydratePersistedRouteHealth(brain, route, extras);
  return {
    ...hydrated,
    id: routeIdentity(route),
    route_key: _routeKey(route),
    model_id: route.model_id || route.model || null,
    order: index + 1,
    role: index === 0 ? 'primary' : 'fallback',
    status: _routeStatus(brain, route),
  };
}

/**
 * Pure read. Never writes (safe on the read-only brain-read-worker). Before the first
 * seed it returns the computed preview flagged seeded:false.
 * chain/candidates/user_routes/generated_routes/sources are compat fields for the
 * current editor and are dropped when it moves to routes/available.
 */
function getFallbackPolicy(options = {}) {
  const brain = options.brain;
  const snapshot = _readSnapshot(brain);
  const policyRow = snapshot.policy || {};
  const seeded = !!policyRow.seeded_at;
  // `available` costs a full candidate computation; callers that only need the list
  // (getPersistedRoutingPolicy) pass includeAvailable:false and skip it once seeded.
  let routeRows;
  let availableRows = [];
  if (seeded) {
    routeRows = _storedRoutes(snapshot);
    if (options.includeAvailable !== false) {
      const listed = new Set(routeRows.map(routeIdentity));
      availableRows = _dedupeByIdentity(_seedPolicy(options).chain).filter((route) => !listed.has(routeIdentity(route)));
    }
  } else {
    routeRows = _dedupeByIdentity(_seedPolicy(options).chain);
  }
  const extras = { health: options.health || safeDefaultHealth() };
  const settings = _persistedSettings(policyRow);
  const routes = routeRows.map((route, index) => _publicFallbackRoute(brain, route, index, extras));
  const available = availableRows.map((route, index) => ({
    ..._publicFallbackRoute(brain, route, index, extras),
    role: 'fallback',
    order: index + 1,
  }));
  const circuitExcluded = routes.filter(_routeCircuitOpen).map(_circuitExcludedRoute);
  return {
    seeded,
    generated_at: policyRow.last_generated_at || null,
    persisted: seeded,
    policy_id: policyRow.id || FALLBACK_POLICY_ID,
    chain_source: 'effective',
    settings,
    trigger_classes: Array.from(S.fallbackInternals.FALLTHROUGH_CLASSES || []),
    default: _defaultFromPersisted(brain, routes, settings),
    routes,
    available,
    chain: routes,
    candidates: routes.concat(available),
    excluded: circuitExcluded,
    circuit_breakers: S.listProviderModelCircuits({ brain }),
    recommendations: options.recommendations || [],
    actions: options.actions || [],
    sources: { user_count: 0, generated_count: available.length, effective_count: routes.length },
    user_routes: [],
    generated_routes: available,
  };
}

/**
 * Pure read used by EVERY automatic provider choice. Stored order. Applies
 * strict mode -> only the primary; a disabled (or missing) provider card is skipped;
 * cli_tail=false drops the CLI tail routes. Does NOT filter circuit-open routes —
 * isDown does that at call time. Before seeding it returns the preview.
 */
function getFallbackRoutes(options = {}) {
  const brain = options.brain;
  const snapshot = _readSnapshot(brain);
  const seeded = !!snapshot.policy?.seeded_at;
  let list = seeded ? _storedRoutes(snapshot) : _dedupeByIdentity(_seedPolicy(options).chain);
  const settings = options.settings || getRoutingPolicySettings(brain);
  if (settings.mode === 'strict') list = list.slice(0, 1);
  const out = [];
  for (const route of list) {
    if (route.provider_id && typeof brain?.getModelProvider === 'function') {
      const row = brain.getModelProvider(route.provider_id);
      if (!row || !row.enabled) continue;
    }
    const isCliTail = !route.provider_id && /-cli$/.test(String(route.runtime_type || ''));
    if (settings.cli_tail === false && isCliTail) continue;
    out.push(route);
  }
  return out.map((route, index) => ({
    ...route,
    id: routeIdentity(route),
    model_id: route.model_id || route.model || null,
    order: index + 1,
    role: index === 0 ? 'primary' : 'fallback',
    status: 'ok',
  }));
}

/**
 * Owner only. No-op once seeded_at is set, unless { reseed: true } ("Reset to
 * suggested"). An empty suggestion never stamps seeded_at, so a fresh install with no
 * providers seeds on the next owner boot / default change / reset.
 */
function seedFallbackRoutes(options = {}) {
  const brain = options.brain;
  const reseed = options.reseed === true;
  _assertOwnerWritable(brain);
  if (!reseed) {
    const snapshot = _readSnapshot(brain);
    if (snapshot.policy?.seeded_at) return _listed(brain);
  }
  const routes = _dedupeByIdentity(_seedPolicy(options).chain);
  if (!routes.length) {
    if (reseed) return _writeList(brain, []);
    return [];
  }
  brain.seedModelRoutingPolicyRoutes(FALLBACK_POLICY_ID, routes.map(_storedRowFrom), { reseed });
  return _listed(brain);
}

// Legacy editor posts {route_key, provider_id, provider_type, runtime_type, model, enabled}.
function _requestedIdentity(requested) {
  if (!requested) return '';
  if (requested.id) return String(requested.id).trim();
  const direct = routeIdentity(requested);
  if (direct) return direct;
  const key = String(requested.route_key || requested.key || '');
  if (key.includes('|')) {
    const [providerId, runtimeType, providerType] = key.split('|');
    return String(providerId || runtimeType || providerType || '').trim();
  }
  return '';
}

/**
 * Owner only. Replaces the list with the requested identities (each { id, model_id? },
 * or the legacy editor shape; enabled:false means removed). The primary (routes[0] of
 * the stored list) stays at position 1 regardless of input. An identity that is in
 * neither the list nor the available set throws RoutingPolicyError('unknown_route').
 */
function setFallbackRoutes(options = {}) {
  const brain = options.brain;
  _assertOwnerWritable(brain);
  seedFallbackRoutes(options);
  const stored = _storedRoutes(_readSnapshot(brain));
  const byId = new Map(stored.map((route) => [routeIdentity(route), route]));
  for (const candidate of _dedupeByIdentity(_seedPolicy(options).chain)) {
    const id = routeIdentity(candidate);
    if (!byId.has(id)) byId.set(id, candidate);
  }
  const primary = stored[0] || null;
  const next = primary ? [primary] : [];
  const seen = new Set(primary ? [routeIdentity(primary)] : []);
  for (const requested of Array.isArray(options.routes) ? options.routes : []) {
    if (!requested) continue;
    const removed = requested.enabled === false || requested.enabled === 0;
    const id = _requestedIdentity(requested);
    if (removed) continue;
    if (!id || !byId.has(id)) throw new S.RoutingPolicyError('unknown_route', `Unknown fallback route: ${id || '(empty)'}`, { id });
    if (seen.has(id)) continue;
    seen.add(id);
    const base = byId.get(id);
    const modelOverride = String(requested.model_id || requested.model || '').trim();
    next.push(modelOverride ? { ...base, model: modelOverride, model_id: modelOverride } : base);
  }
  return _writeList(brain, next);
}

function safeDefaultHealth() {
  try { return require('../../health').default; } catch { return null; }
}
exports.nowIso = nowIso;
exports.normalizeProviderType = normalizeProviderType;
exports.providerDisplayName = providerDisplayName;
exports.getKv = getKv;
exports.setKv = setKv;
exports.kvBool = kvBool;
exports.getRoutingPolicySettings = getRoutingPolicySettings;
exports.setRoutingPolicySettings = setRoutingPolicySettings;
exports.modelMatchesProvider = modelMatchesProvider;
exports.defaultModelForProvider = defaultModelForProvider;
exports.modelForProvider = modelForProvider;
exports.providerRuntimeType = providerRuntimeType;
exports.providerRuntimeAccess = providerRuntimeAccess;
exports.uniqueTruthy = uniqueTruthy;
exports.firstRuntimeHealthWithEvidence = firstRuntimeHealthWithEvidence;
exports.firstPersistedHealthStatus = firstPersistedHealthStatus;
exports.failureRateSummary = failureRateSummary;
exports.candidateHealth = candidateHealth;
exports.publicRuntimeHealth = publicRuntimeHealth;
exports.loadProviderRows = loadProviderRows;
exports.firstEnabledModelForProvider = firstEnabledModelForProvider;
exports.rowCandidate = rowCandidate;
exports.envCandidate = envCandidate;
exports.cliCandidate = cliCandidate;
exports.providerTypeOrderScore = providerTypeOrderScore;
exports.dedupeProviderCandidates = dedupeProviderCandidates;
exports.orderCandidates = orderCandidates;
exports.primaryFromCandidates = primaryFromCandidates;
exports.applyDefaultRepair = applyDefaultRepair;
exports.buildRoutingPolicy = buildRoutingPolicy;
exports._persistedSettings = _persistedSettings;
exports._defaultFromPersisted = _defaultFromPersisted;
exports._hydratePersistedRouteHealth = _hydratePersistedRouteHealth;
exports._routeCircuitOpen = _routeCircuitOpen;
exports._circuitExcludedRoute = _circuitExcludedRoute;
exports._routeKey = _routeKey;
exports.routeIdentity = routeIdentity;
exports._assertOwnerWritable = _assertOwnerWritable;
exports._readSnapshot = _readSnapshot;
exports._storedRoutes = _storedRoutes;
exports._dedupeByIdentity = _dedupeByIdentity;
exports._seedPolicy = _seedPolicy;
exports._storedRowFrom = _storedRowFrom;
exports._listed = _listed;
exports._writeList = _writeList;
exports._routeStatus = _routeStatus;
exports._publicFallbackRoute = _publicFallbackRoute;
exports.getFallbackPolicy = getFallbackPolicy;
exports.getFallbackRoutes = getFallbackRoutes;
exports.seedFallbackRoutes = seedFallbackRoutes;
exports._requestedIdentity = _requestedIdentity;
exports.setFallbackRoutes = setFallbackRoutes;
exports.safeDefaultHealth = safeDefaultHealth;
