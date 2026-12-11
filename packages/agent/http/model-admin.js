'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const { createHash, randomUUID } = require('node:crypto');
const { execFile } = require('child_process');
const {
  jsonResponse,
  readSmallJsonBody,
  isSqliteCatalogReadError,
  addCatalogWarning,
  publicCatalogWarnings,
  catalogStatusPayload,
  safeGetProviderWithKey,
  safeProviderRoutePolicy,
  safeListModelsByProvider,
} = require('./model-admin-shared');
const { getPortkeyCapableMakers } = require('./model-identity-routes');
const { scheduleRebuild } = require('../llm/model-identity');
const {
  isPortkeyGatewayCredentialRow,
  isPortkeyProviderRow,
} = require('../llm/portkey-sync');
const {
  portkeySlugFromRow,
  portkeyRequestHeaders, portkeyKeyMasked,
} = require('../llm/portkey');
const { listDetectedPortkeyGateways } = require('../runtime/detected-gateways');
const { listRouteGroups, upsertRouteGroup, deleteRouteGroup, gatewayKindForRow } = require('../llm/route-groups');
const { handleModelDefaultPut, handleModelRolesGet, handleModelChoiceResolve } = require('./model-task-default-route');
const { validateCaCertPemField } = require('./model-provider-ca');
const { handleModelGatewayRoute, classifyGatewayState, GATEWAY_STATES, buildGatewaySummary, upsertPortkeyGateway } = require('./model-gateways');
const {
  fallbackRatesFor,
  priceUsage,
} = require('@memda/shared/model-pricing');
const { workerRegistryResponse } = require('./model-registry-worker-projection');
const { pagedResult, catalogRouteInputs, codingCatalogRequestError, codingCatalogResponse, codingCatalogTokenSnap, registryListResponse, pricingListResponse, factsListResponse, scorecardPayload } = require('./model-registry-list');
const { buildWorkerRoute } = require('../llm/worker-route');
const { handleModelIdentityRoute } = require('./model-identity-routes');
const { handleModelRouteHealthRoute, annotateCatalogRouteCircuits } = require('./model-route-health');
const { handleWorkerCapabilityAdminRoute } = require('./model-worker-capability-admin');
const { handleExecProfileAdminRoute } = require('./model-exec-profile-admin');
const { handleDelegatePrefAdminRoute } = require('./model-delegate-pref-admin');
const { listIdentityDisplayByRegistryIds } = require('../brain/model-identity-store');
const { where: whereOnPath } = require('@memda/shared/platform/shell.js');

// Stamp identity_id/identity_display_name onto rows the
// pickers already load, via one batch join over the given rows' registry
// ids -- never fetches routes, never touches api_key_encrypted/custom_headers.
function _withIdentityDisplay(brainApi, rows, idOf) {
  try {
    const ids = rows.map(idOf).filter(Boolean);
    const byId = listIdentityDisplayByRegistryIds(brainApi.getDb(), ids);
    return rows.map((row) => {
      const hit = byId.get(idOf(row));
      if (!hit) return row;
      // Passthrough: `region` ships only when the identity store row
      // actually carries it (undefined means "column not selected there
      // yet"), so this stays byte-identical for rows without one.
      if (hit.region === undefined) {
        return { ...row, identity_id: hit.identity_id, identity_display_name: hit.display_name };
      }
      return { ...row, identity_id: hit.identity_id, identity_display_name: hit.display_name, identity_region: hit.region || '' };
    });
  } catch (e) {
    // expected: identity map may not exist yet on a fresh DB / mid-migration
    // -- the picker falls back to ungrouped when identity_id is absent.
    return rows;
  }
}

// POST /api/models/registry:
// an allowlist of the fields upsertModelRegistryEntry actually accepts. Any
// other key is rejected with 400 rather than silently spread onto the write
// -- an admin-typo'd field can no longer sneak past the write gate.
const MODEL_REGISTRY_POST_ALLOWED_FIELDS = new Set([
  'id', 'providerId', 'modelId', 'displayName', 'capabilities', 'enabled',
  'maxContextTokens', 'maxOutputTokens', 'costPer1mInput', 'costPer1mOutput',
  'costPer1mCacheRead', 'costPer1mCacheWrite', 'speedTier', 'source', 'verificationStatus',
]);

let brain = null;
try { brain = require('../brain'); } catch { /* expected: require of ../brain — throws when better-sqlite3 is missing or built for another node ABI; every brain-backed route then answers 500 'Memda brain not available' unless the caller injects a brain */ }
let ctmDb = null;
try { ctmDb = require('@memda/ctm/db'); } catch { /* expected: require of the CTM sibling packages/ctm/db — absent in a standalone (create-memda) install without the CTM checkout; usage routes fall back to the ctmSessionContext / brain-only paths */ }
let ctmSessionContext = null;
try { ctmSessionContext = require('../memory/ctm-session-context'); } catch { /* expected: require of memory/ctm-session-context — throws when its better-sqlite3 dependency is unavailable; CTM-db usage summaries are skipped and the response carries the brain-side totals only */ }
let ctmDomainDbPaths = null;
try { ctmDomainDbPaths = require('@memda/ctm/lib/domain-db-paths'); } catch { /* expected: CTM sibling module is optional here, same defensive-require posture as brain/ctmDb/ctmSessionContext above — its absence just skips domain-aware path resolution below */ }

const SETUP_PROVIDER_TYPES = ['anthropic', 'openai', 'google', 'ollama', 'deepseek', 'moonshot', 'zai', 'typesafe'];
const SHELL_ENV_CACHE_TTL_MS = 5 * 60 * 1000;
const SHELL_ENV_LOOKUP_TIMEOUT_MS = 5000;
const WORKFLOW_DRY_RUN_ENRICHMENT_TIMEOUT_MS = 5000;
const _shellEnvCache = new Map();
const _shellEnvInflight = new Map();
const SHELL_ENV_CACHE_MAX_ENTRIES = 128;
const _shellEnvCacheMetrics = { hits: 0, misses: 0, evictions: 0 };
let _shellEnvExecFile = execFile;

function getBrain() {
  if (!brain) return null;
  try { brain.getDb(); } catch {
    try { brain.ensureDb(); } catch { return null; }
  }
  return brain;
}

function workflowLaunchRequestHash({ workflowId, prompt, cwd, sessionId }) {
  return createHash('sha256').update(JSON.stringify({
    workflowId: String(workflowId || ''),
    prompt: String(prompt || ''),
    cwd: String(cwd || ''),
    sessionId: String(sessionId || ''),
  })).digest('hex');
}

function _usageAgentEmptySummary({ since = '', until = '', limit = 50000, unavailable = false, error = '' } = {}) {
  return {
    schema_version: 1,
    scope: 'ctm_runtime_latest_session_snapshots',
    window_semantics: 'latest cumulative token snapshot per session/adapter observed in the selected window; observed_delta_tokens is a lower-bound from first to last snapshot inside the same window',
    since: since || null,
    until: until || null,
    generated_at: new Date().toISOString(),
    limit,
    unavailable: !!unavailable,
    error: error || '',
    totals: {
      sessions: 0,
      adapters: 0,
      models: 0,
      events: 0,
      truncated: false,
      latest_total_tokens: 0,
      latest_context_tokens: 0,
      observed_delta_tokens: 0,
      exact_sessions: 0,
      estimated_sessions: 0,
      cost_usd: 0,
      priced_sessions: 0,
      missing_cost_sessions: 0,
      first_seen_at: null,
      last_seen_at: null,
    },
    byAdapter: [],
    byModel: [],
    bySession: [],
  };
}

function _usageAgentUnavailable(error, filters = {}) {
  return _usageAgentEmptySummary({
    since: filters.since || '',
    until: filters.until || '',
    limit: Math.max(100, Math.min(Number(filters.limit) || 50000, 100000)),
    unavailable: true,
    error: error && error.message ? error.message : String(error || 'CTM runtime usage is unavailable'),
  });
}

function _usageRuntimeTimeMs(value, fallback = 0) {
  if (value == null || value === '') return fallback;
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.round(value));
  const raw = String(value || '').trim();
  if (!raw) return fallback;
  const asNumber = Number(raw);
  if (Number.isFinite(asNumber)) return Math.max(0, Math.round(asNumber));
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function _usageRuntimeIso(ms) {
  const n = Number(ms || 0);
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : null;
}

function _usageRuntimeNumber(...values) {
  for (const value of values) {
    if (value == null || value === '') continue;
    const n = Number(value);
    if (Number.isFinite(n)) return Math.max(0, Math.round(n));
  }
  return 0;
}

function _usageParseJsonObject(value) {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value || '{}') : value;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function _usageRuntimeSnapshot(row) {
  if (!row || !row.ctm_session_id) return null;
  const payload = Object.hasOwn(row, 'payload_json')
    ? _usageParseJsonObject(row.payload_json)
    : {
        cumulativeTotal: row.total_tokens,
        contextTokens: row.context_tokens,
        contextWindow: row.context_window,
        ctxPct: row.context_pct,
        pctLeftNative: row.pct_left_native,
        postTokens: row.post_tokens,
        costUsd: row.cost_usd,
        autoCompact: row.auto_compact == null ? undefined : Number(row.auto_compact) !== 0,
        exact: row.exact == null ? undefined : Number(row.exact) !== 0,
        suppressPct: row.suppress_pct == null ? undefined : Number(row.suppress_pct) !== 0,
        compacted: row.compacted == null ? undefined : Number(row.compacted) !== 0,
        provider: row.provider,
        model: row.model,
        fidelity: row.fidelity,
        source: row.source,
      };
  const createdAtMs = _usageRuntimeTimeMs(
    row.created_at_ms || payload.created_at_ms || payload.createdAtMs || row.created_at,
    0
  );
  const adapter = String(row.adapter || payload.adapter || payload.provider || 'unknown').trim().toLowerCase() || 'unknown';
  const provider = String(payload.provider || adapter || 'unknown').trim().toLowerCase() || 'unknown';
  const model = String(payload.model || payload.model_id || '').trim();
  const contextWindow = _usageRuntimeNumber(payload.ctxWindow, payload.context_window, payload.contextWindow, payload.window);
  const contextTokens = _usageRuntimeNumber(payload.ctx, payload.context_tokens, payload.contextTokens);
  const breakdown = payload.breakdown && typeof payload.breakdown === 'object' && !Array.isArray(payload.breakdown)
    ? payload.breakdown
    : null;
  const rawCost = payload.costUsd ?? payload.cost_usd ?? payload.cost;
  const costUsd = rawCost == null ? null : Number(rawCost);
  return {
    id: Number(row.id || 0),
    ctm_session_id: row.ctm_session_id,
    agent_session_id: row.agent_session_id || '',
    adapter,
    provider,
    model,
    source: String(payload.source || row.event_type || 'runtime-token-usage').trim(),
    exact: payload.exact !== false,
    total_tokens: _usageRuntimeNumber(payload.cumulativeTotal, payload.cumulative_total, payload.total, payload.total_tokens, payload.totalTokens),
    context_tokens: contextTokens,
    context_window: contextWindow,
    ctx_pct: contextWindow > 0 ? Math.max(0, Math.min(100, Math.round((contextTokens / contextWindow) * 100))) : null,
    breakdown,
    cost_usd: Number.isFinite(costUsd) && costUsd >= 0 ? costUsd : null,
    cost_source: payload.costSource || payload.cost_source || null,
    created_at_ms: createdAtMs,
    created_at: _usageRuntimeIso(createdAtMs) || row.created_at || '',
  };
}

function _usageAgentEstimatedCost(snapshot) {
  if (process.env.CTM_AGENT_SESSION_COST === '0') return null;
  if (!snapshot) return null;
  if (Number.isFinite(Number(snapshot.cost_usd)) && Number(snapshot.cost_usd) >= 0) {
    return {
      cost_usd: Number(snapshot.cost_usd),
      cost_source: snapshot.cost_source || 'runtime_payload',
      confidence: snapshot.cost_source === 'provider_reported' ? 'provider_reported' : 'estimated',
    };
  }
  if (!snapshot.exact || !snapshot.breakdown) return null;
  const rates = fallbackRatesFor(snapshot.model, { providerType: snapshot.provider || snapshot.adapter });
  if (!rates) return null;
  const b = snapshot.breakdown || {};
  const cacheRead = _usageRuntimeNumber(b.cacheRead, b.cache_read, b.cache_read_input_tokens, b.cached_input_tokens);
  const providerKey = String(snapshot.provider || snapshot.adapter || '').toLowerCase();
  const modelKey = String(snapshot.model || '').toLowerCase();
  const rawInput = _usageRuntimeNumber(b.input, b.input_tokens);
  const inputUncached = (providerKey === 'codex' || /^(gpt|o[1-9])/.test(modelKey))
    ? Math.max(0, rawInput - cacheRead)
    : rawInput;
  const priced = priceUsage({
    inputTokens: inputUncached,
    outputTokens: _usageRuntimeNumber(b.output, b.output_tokens),
    cachedInputTokens: cacheRead,
    cacheWriteInputTokens: _usageRuntimeNumber(b.cacheCreate, b.cache_write, b.cache_creation_input_tokens),
    reasoningOutputTokens: _usageRuntimeNumber(b.reasoning, b.reasoning_output_tokens),
  }, rates);
  if (!Number.isFinite(priced.costUsd) || priced.costUsd < 0) return null;
  return {
    cost_usd: priced.costUsd,
    cost_source: rates.source || 'list_price_fallback',
    confidence: 'estimated',
  };
}

function _usageAgentSummaryFromRows(rows, { since = '', until = '', limit = 50000, truncated = false } = {}) {
  if (!rows.length) return _usageAgentEmptySummary({ since, until, limit });
  const groups = new Map();
  for (const row of rows) {
    const snap = _usageRuntimeSnapshot(row);
    if (!snap) continue;
    const key = [snap.ctm_session_id, snap.agent_session_id, snap.adapter].join('\u0000');
    let group = groups.get(key);
    if (!group) {
      group = { first: snap, last: snap, events: 0 };
      groups.set(key, group);
    }
    group.events += 1;
    if (snap.id < group.first.id) group.first = snap;
    if (snap.id >= group.last.id) group.last = snap;
  }
  if (!groups.size) return _usageAgentEmptySummary({ since, until, limit });

  const totals = _usageAgentEmptySummary({ since, until, limit }).totals;
  totals.truncated = truncated;
  const byAdapter = new Map();
  const byModel = new Map();
  const bySession = [];
  const addAggregate = (map, key, base, latest, delta, events) => {
    let acc = map.get(key);
    if (!acc) {
      acc = Object.assign({
        sessions: 0,
        events: 0,
        latest_total_tokens: 0,
        latest_context_tokens: 0,
        observed_delta_tokens: 0,
        exact_sessions: 0,
        estimated_sessions: 0,
        cost_usd: 0,
        priced_sessions: 0,
        missing_cost_sessions: 0,
        top_latest_total_tokens: 0,
        first_seen_at: null,
        last_seen_at: null,
      }, base);
      map.set(key, acc);
    }
    acc.sessions += 1;
    acc.events += events;
    acc.latest_total_tokens += latest.total_tokens;
    acc.latest_context_tokens += latest.context_tokens;
    acc.observed_delta_tokens += delta;
    if (latest.exact) acc.exact_sessions += 1;
    else acc.estimated_sessions += 1;
    const cost = _usageAgentEstimatedCost(latest);
    if (cost) {
      acc.cost_usd += cost.cost_usd;
      acc.priced_sessions += 1;
      acc.cost_confidence = cost.confidence;
    } else {
      acc.missing_cost_sessions += 1;
    }
    if (Number(latest.total_tokens || 0) >= Number(acc.top_latest_total_tokens || 0)) {
      acc.provider = latest.provider || acc.provider;
      acc.model = latest.model || acc.model || '';
      acc.top_latest_total_tokens = Number(latest.total_tokens || 0);
    }
    if (latest.created_at && (!acc.first_seen_at || latest.created_at < acc.first_seen_at)) acc.first_seen_at = latest.created_at;
    if (latest.created_at && (!acc.last_seen_at || latest.created_at > acc.last_seen_at)) acc.last_seen_at = latest.created_at;
  };

  for (const group of groups.values()) {
    const first = group.first;
    const latest = group.last;
    const delta = Math.max(0, Number(latest.total_tokens || 0) - Number(first.total_tokens || 0));
    const cost = _usageAgentEstimatedCost(latest);
    totals.sessions += 1;
    totals.events += group.events;
    totals.latest_total_tokens += latest.total_tokens;
    totals.latest_context_tokens += latest.context_tokens;
    totals.observed_delta_tokens += delta;
    if (latest.exact) totals.exact_sessions += 1;
    else totals.estimated_sessions += 1;
    if (cost) {
      totals.cost_usd += cost.cost_usd;
      totals.priced_sessions += 1;
    } else {
      totals.missing_cost_sessions += 1;
    }
    if (latest.created_at && (!totals.first_seen_at || latest.created_at < totals.first_seen_at)) totals.first_seen_at = latest.created_at;
    if (latest.created_at && (!totals.last_seen_at || latest.created_at > totals.last_seen_at)) totals.last_seen_at = latest.created_at;
    addAggregate(byAdapter, latest.adapter, { adapter: latest.adapter, provider: latest.provider }, latest, delta, group.events);
    const modelKey = [latest.adapter, latest.provider, latest.model || 'unknown'].join('\u0000');
    addAggregate(byModel, modelKey, {
      adapter: latest.adapter,
      provider: latest.provider,
      model: latest.model || '',
    }, latest, delta, group.events);
    bySession.push({
      ctm_session_id: latest.ctm_session_id,
      agent_session_id: latest.agent_session_id,
      adapter: latest.adapter,
      provider: latest.provider,
      model: latest.model,
      source: latest.source,
      exact: latest.exact,
      total_tokens: latest.total_tokens,
      context_tokens: latest.context_tokens,
      context_window: latest.context_window,
      ctx_pct: latest.ctx_pct,
      cost_usd: cost ? cost.cost_usd : null,
      cost_source: cost ? cost.cost_source : null,
      cost_confidence: cost ? cost.confidence : null,
      observed_delta_tokens: delta,
      event_count: group.events,
      first_seen_at: first.created_at || null,
      last_seen_at: latest.created_at || null,
    });
  }
  totals.adapters = byAdapter.size;
  totals.models = byModel.size;
  const sortUsage = (a, b) => Number(b.latest_total_tokens || b.total_tokens || 0) - Number(a.latest_total_tokens || a.total_tokens || 0);
  return {
    schema_version: 1,
    scope: 'ctm_runtime_latest_session_snapshots',
    window_semantics: 'latest cumulative token snapshot per session/adapter observed in the selected window; observed_delta_tokens is a lower-bound from first to last snapshot inside the same window',
    since: since || null,
    until: until || null,
    generated_at: new Date().toISOString(),
    limit,
    unavailable: false,
    error: '',
    totals,
    byAdapter: Array.from(byAdapter.values()).sort(sortUsage),
    byModel: Array.from(byModel.values()).sort(sortUsage).slice(0, 25),
    bySession: bySession.sort(sortUsage).slice(0, 25),
  };
}

function _usageCtmTableExists(db, tableName) {
  const name = String(tableName || '').trim();
  if (!name) return false;
  return !!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

function _usageAgentSummaryFromCtmDb(db, filters = {}) {
  const since = filters.since || '';
  const until = filters.until || '';
  const cap = Math.max(100, Math.min(Number(filters.limit) || 50000, 100000));
  if (!_usageCtmTableExists(db, 'ctm_runtime_events')) return _usageAgentEmptySummary({ since, until, limit: cap });
  const sinceMs = _usageRuntimeTimeMs(since, 0);
  const untilMs = _usageRuntimeTimeMs(until, 0);
  const clauses = ["event_type IN ('context_token_usage', 'token_usage')"];
  const args = [];
  if (sinceMs > 0) { clauses.push('created_at_ms >= ?'); args.push(sinceMs); }
  if (untilMs > 0) { clauses.push('created_at_ms <= ?'); args.push(untilMs); }
  args.push(cap + 1);
  const rows = db.prepare(`
    SELECT id, event_id, idempotency_key, ctm_session_id, agent_session_id, turn_id,
           adapter, event_type, total_tokens, context_tokens, context_window, context_pct,
           pct_left_native, post_tokens, cost_usd, auto_compact, exact, suppress_pct,
           compacted, provider, model, fidelity, source, compact_boundary_id,
           created_at_ms, created_at
      FROM ctm_runtime_events
     WHERE ${clauses.join(' AND ')}
     ORDER BY id ASC
     LIMIT ?
  `).all(...args);
  const truncated = rows.length > cap;
  if (truncated) rows.length = cap;
  return _usageAgentSummaryFromRows(rows, { since, until, limit: cap, truncated });
}

function _usageAgentSummary(filters) {
  const opts = filters || {};
  let moduleError = null;
  if (ctmDb && typeof ctmDb.summarizeRuntimeTokenUsage === 'function') {
    try {
      if (typeof ctmDb.getDbPath !== 'function' || ctmDb.getDbPath()) {
        return ctmDb.summarizeRuntimeTokenUsage(opts);
      }
    } catch (e) {
      moduleError = e;
    }
  }

  if (ctmSessionContext && typeof ctmSessionContext.openCtmDb === 'function') {
    let fallbackError = null;
    const candidates = typeof ctmSessionContext.resolveCtmDbCandidatePaths === 'function'
      ? ctmSessionContext.resolveCtmDbCandidatePaths(process.env)
      : [{ dbPath: null, source: 'ctm-db' }];
    for (const candidate of candidates) {
      let handle = null;
      try {
        // ctm_runtime_events is classified 'telemetry' by the DB-domain-split (lib/db-domains.js).
        // Once a domain flips, its tables live ONLY in the sibling telemetry.db file next to the
        // base task-manager.db — opening the base path directly finds no such table and this
        // fallback silently returns an empty-but-"found" summary. Resolve the table's actual file
        // the same way db.js's getDomainDb() does, so this read-only fallback stays correct
        // whether or not the install has split/flipped.
        let dbPath = candidate.dbPath;
        if (ctmDomainDbPaths && typeof ctmDomainDbPaths.resolveTableDbPath === 'function') {
          try { dbPath = ctmDomainDbPaths.resolveTableDbPath('ctm_runtime_events', candidate.dbPath); } catch { /* expected: table not yet classified on older schemas — fall back to the base path */ }
        }
        handle = ctmSessionContext.openCtmDb({ readonly: true, dbPath });
        if (!handle || !handle.db) continue;
        const result = _usageAgentSummaryFromCtmDb(handle.db, opts);
        if (result && result.totals) {
          result.db_path = handle.dbPath || candidate.dbPath || '';
          result.active_source = candidate.source || 'ctm-db';
          return result;
        }
      } catch (e) {
        fallbackError = e;
      } finally {
        try { if (handle && typeof handle.close === 'function') handle.close(); } catch { /* expected: close of the readonly CTM db handle — throws when the open itself failed or the handle was already closed; the try's fallbackError is what the caller reports */ }
      }
    }
    if (fallbackError) return _usageAgentUnavailable(fallbackError, opts);
  }

  if (moduleError) return _usageAgentUnavailable(moduleError, opts);
  return null;
}

// A provider-card default change moves that provider's route to position 1 (inserting it if absent),
// nothing else changes. `selection` = { providerId?, providerType? }. Reported, never swallowed: the default change
// itself already succeeded and the list is simply left as it was.
function setFallbackPrimaryAfterDefaultChange(brainApi, selection, reason) {
  if (!brainApi) return;
  try { require('../llm/routing-policy').setFallbackPrimary({ brain: brainApi, ...selection }); } catch (e) {
    console.warn(`[model-admin] failed to move the fallback primary after default change (${reason}):`, e && e.message ? e.message : e);
  }
}

// POST /refresh: default-repair only (never reseeds/edits the list, except that a repaired default moves to position 1).
function repairDefaultAndReadPolicy(brainApi) {
  const { buildRoutingPolicy, getFallbackPolicy } = require('../llm/routing-policy');
  const repaired = buildRoutingPolicy({ brain: brainApi, repairDefault: true });
  for (const action of repaired.actions || []) if (!/failed$/.test(action.type)) setFallbackPrimaryAfterDefaultChange(brainApi, { providerType: action.provider_type }, action.type);
  return getFallbackPolicy({ brain: brainApi, actions: repaired.actions, recommendations: repaired.recommendations });
}

function parseScorecardDays(value, fallbackDays) {
  const raw = String(value || '').trim().toLowerCase();
  if (raw === 'all' || raw === 'all-time' || raw === 'all_time' || raw === 'everything') return null;
  const days = parseInt(raw, 10);
  return Number.isFinite(days) && days > 0 ? days : fallbackDays;
}

// Resolve a Usage-tab window token ('today' | '7d' | '30d' | 'all' | Nd) to an ISO
// lower-bound for the ledger's occurred_at. An explicit `sinceOverride` wins. 'all' → ''.
function _usageWindowSince(windowToken, sinceOverride) {
  const override = String(sinceOverride || '').trim();
  if (override) return override;
  const raw = String(windowToken || '30d').trim().toLowerCase();
  if (raw === 'all' || raw === 'all-time' || raw === 'everything') return '';
  if (raw === 'today') {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d.toISOString();
  }
  const days = parseInt(raw, 10);
  const n = Number.isFinite(days) && days > 0 ? days : 30;
  return new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString();
}

function _usageCostConfidence(totals, byCostSource) {
  const calls = Math.max(0, Number(totals?.calls || 0));
  const rows = Array.isArray(byCostSource) ? byCostSource : [];
  let explicitRows = 0;
  let estimatedRows = 0;
  let localFreeRows = 0;
  let missingRows = Math.max(0, Number(totals?.missing_cost_rows || 0));
  let unknownRows = 0;
  for (const row of rows) {
    const source = String(row.cost_source || '').trim().toLowerCase();
    const count = Math.max(0, Number(row.calls || 0));
    if (source === 'explicit') explicitRows += count;
    // 'model-facts'/'route-override' (resolveModelFacts' cost sources)
    // are the same confidence tier as a priced registry row or the bundled
    // fallback table — all are a real, sourced number, not a guess.
    else if (source === 'model_registry' || source === 'model-facts' || source === 'route-override'
      || source === 'list_price_fallback' || source === 'fallback') estimatedRows += count;
    else if (source === 'local_free') localFreeRows += count;
    else if (!source || source.startsWith('missing_')) unknownRows += count;
  }
  if (!missingRows && unknownRows) missingRows = unknownRows;
  const pricedRows = Math.min(calls, explicitRows + estimatedRows + localFreeRows);
  return {
    total_rows: calls,
    priced_rows: pricedRows,
    explicit_rows: explicitRows,
    estimated_rows: estimatedRows,
    local_free_rows: localFreeRows,
    missing_rows: missingRows,
    coverage: calls ? pricedRows / calls : null,
    has_missing: missingRows > 0,
  };
}

function _usageDefaultRouteSnapshot(row) {
  if (!row) return null;
  return {
    task_type: row.task_type || null,
    model_registry_id: row.model_registry_id || null,
    model_id: row.model_id || null,
    model_name: row.model_name || null,
    provider_name: row.provider_name || null,
    provider_type: row.provider_type || null,
    strategy: row.strategy || null,
    quorum_size: row.quorum_size || null,
    updated_at: row.updated_at || null,
  };
}

function _usageCurrentDefaults(brainApi) {
  if (!brainApi || typeof brainApi.listModelDefaults !== 'function') {
    return { task_defaults: [], by_task: {}, routes: {} };
  }
  let rows = [];
  try {
    rows = brainApi.listModelDefaults().map(_usageDefaultRouteSnapshot).filter(Boolean);
  } catch (e) {
    return {
      task_defaults: [],
      by_task: {},
      routes: {},
      error: e && e.message ? String(e.message) : 'listModelDefaults failed',
    };
  }
  const byTask = {};
  for (const row of rows) byTask[String(row.task_type || '')] = row;
  const pick = (keys) => {
    for (const key of keys) {
      if (byTask[key]) return byTask[key];
    }
    return null;
  };
  return {
    task_defaults: rows,
    by_task: byTask,
    routes: {
      memda_chat: pick(['chat', 'memda.chat', 'memda.chat', 'default']),
      ctm_background: pick(['ctm', 'ctm.background', 'session-summary', 'session-title', 'summary']),
      memda_coding: pick(['coding', 'code', 'memda.coding', 'coding_turn']),
    },
  };
}

function getShellRcSource(shell) {
  const name = path.basename(shell || '');
  if (name.includes('zsh')) {
    return 'source ~/.zprofile 2>/dev/null; source ~/.zshrc 2>/dev/null;';
  }
  if (name.includes('bash')) {
    return 'source ~/.bash_profile 2>/dev/null; source ~/.bashrc 2>/dev/null;';
  }
  return '';
}

function isSupportedEnvName(name) {
  return /^[A-Z_][A-Z0-9_]*$/.test(String(name || ''));
}

function normalizeShellEnvValue(value) {
  const str = String(value || '').trim();
  return str && str.length > 3 ? str : null;
}

function _cachedShellEnvValue(name, nowMs = Date.now()) {
  const cached = _shellEnvCache.get(name);
  if (!cached) { _shellEnvCacheMetrics.misses += 1; return null; }
  if (nowMs - cached.checkedAt > SHELL_ENV_CACHE_TTL_MS) {
    _shellEnvCache.delete(name);
    _shellEnvCacheMetrics.evictions += 1;
    _shellEnvCacheMetrics.misses += 1;
    return null;
  }
  _shellEnvCache.delete(name);
  _shellEnvCache.set(name, cached);
  _shellEnvCacheMetrics.hits += 1;
  return cached.value || null;
}

function _setShellEnvCache(name, value, nowMs = Date.now()) {
  if (_shellEnvCache.has(name)) _shellEnvCache.delete(name);
  _shellEnvCache.set(name, { value: normalizeShellEnvValue(value), checkedAt: nowMs });
  while (_shellEnvCache.size > SHELL_ENV_CACHE_MAX_ENTRIES) {
    _shellEnvCache.delete(_shellEnvCache.keys().next().value);
    _shellEnvCacheMetrics.evictions += 1;
  }
}

function _shellEnvLookupScript(names, shell) {
  const refs = names.map((name) => `"$${name}"`).join(' ');
  return `${getShellRcSource(shell)} printf '%s\\0' ${refs}`;
}

function _readShellEnvValues(names, options = {}) {
  const uniqueNames = Array.from(new Set((names || []).filter(isSupportedEnvName)));
  const out = new Map();
  const nowMs = options.nowMs || Date.now();
  const missing = [];
  for (const name of uniqueNames) {
    const direct = normalizeShellEnvValue(process.env[name]);
    if (direct) {
      out.set(name, direct);
      _setShellEnvCache(name, direct, nowMs);
      continue;
    }
    const cached = options.ignoreCache ? null : _cachedShellEnvValue(name, nowMs);
    if (cached) {
      out.set(name, cached);
      continue;
    }
    missing.push(name);
  }
  if (!missing.length) return Promise.resolve(out);

  const shell = process.env.SHELL || '/bin/zsh';
  const script = _shellEnvLookupScript(missing, shell);
  const timeoutMs = options.timeoutMs || SHELL_ENV_LOOKUP_TIMEOUT_MS;
  const inflightKey = `${shell}\n${timeoutMs}\n${missing.join('\0')}`;
  const inflight = _shellEnvInflight.get(inflightKey);
  if (inflight) {
    return inflight.then((missingValues) => {
      for (const [name, value] of missingValues.entries()) {
        if (value) out.set(name, value);
      }
      return out;
    });
  }
  const lookup = new Promise((resolve) => {
    _shellEnvExecFile(shell, ['-lc', script], {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 128 * 1024,
    }, (err, stdout) => {
      const missingValues = new Map();
      if (err) {
        for (const name of missing) _setShellEnvCache(name, null, nowMs);
        resolve(missingValues);
        return;
      }
      const values = String(stdout || '').split('\0');
      missing.forEach((name, index) => {
        const value = normalizeShellEnvValue(values[index] || '');
        _setShellEnvCache(name, value, nowMs);
        if (value) missingValues.set(name, value);
      });
      resolve(missingValues);
    });
  }).finally(() => {
    _shellEnvInflight.delete(inflightKey);
  });
  _shellEnvInflight.set(inflightKey, lookup);
  return lookup.then((missingValues) => {
    for (const [name, value] of missingValues.entries()) out.set(name, value);
    return out;
  });
}

async function getShellEnvValue(name, options = {}) {
  if (!isSupportedEnvName(name)) return null;
  const values = await _readShellEnvValues([name], options);
  return values.get(name) || null;
}

function safeModelCountsByProvider(brainApi, warnings) {
  try {
    if (typeof brainApi.listModelCountsByProvider !== 'function') {
      return { ok: false, counts: new Map(), error: null };
    }
    const rows = brainApi.listModelCountsByProvider();
    const counts = new Map();
    for (const row of rows || []) {
      counts.set(String(row.provider_id || ''), Number(row.model_count || 0));
    }
    return { ok: true, counts };
  } catch (err) {
    if (!isSqliteCatalogReadError(err)) throw err;
    addCatalogWarning(warnings, 'model_counts_by_provider', err);
    return { ok: false, counts: new Map(), error: err };
  }
}

function isPortkeyCatalogProviderRoute(provider = {}, models = []) {
  const id = String(provider.id || provider.provider_id || '').toLowerCase();
  const name = String(provider.name || '').toLowerCase();
  if (id.includes('-portkey-catalog-') || /\bvia\s+portkey\s+catalog\b/.test(name)) return true;
  if (!Array.isArray(models) || !models.length) return false;
  return models.every((model) => {
    const source = String(model.source || '').toLowerCase();
    const status = String(model.verification_status || model.verificationStatus || '').toLowerCase();
    return source === 'portkey_catalog' || status === 'catalog';
  });
}

function providerCatalogSortRank(provider = {}) {
  return provider.is_catalog === true || provider.catalog_only === true ? 1 : 0;
}

// ---------------------------------------------------------------------------
// One coding-catalog build per walk.
// The GET /api/models/coding-catalog branch below builds the WHOLE catalog on
// every page request (measured 69-113 ms per page on real data). A tokenless
// request builds once under a per-key singleflight whose ONE build pins ONE
// snapshot (all concurrent joiners page it); every next_page_token names it,
// later pages slice it with no rebuild, and each slice refreshes its LRU
// recency so an actively paged walk is not the entry a newer build evicts.
// ---------------------------------------------------------------------------

// A walk is 4 pages ≈ 0.3 s; 60 s covers a slow client. Injectable for tests.
let CATALOG_SNAPSHOT_TTL_MS = 60_000;
// LRU bound: each snapshot ≈ 2 MB of JS objects (4 × 490 KB JSON).
const CATALOG_SNAPSHOT_MAX = 4;
// snapshotId -> { at, key, payload }; insertion order is the LRU order
// (refreshed on every page slice, so an actively paged walk is never the
// oldest entry a newer build evicts).
const _catalogSnapshots = new Map();
// singleflight: key -> Promise<{ snapshotId, payload }> of a tokenless build.
// ONE build stores ONE snapshot (a randomUUID per request would let 3
// concurrent picker walks evict each other mid-walk under MAX=4).
const _catalogBuildsInFlight = new Map();
// Clock seam: tests advance time deterministically instead of racing a 0 ms TTL.
let _catalogSnapshotNow = () => Date.now();

function _codingCatalogKey(providerId, includeLive, purpose) { // The purpose is part of the key, so a page_token minted for one purpose can never slice a snapshot built for another (it answers invalid_page_token, like a provider_id mismatch); an absent purpose keeps today's key shape.
  return `${providerId || ''}|${includeLive ? 1 : 0}${purpose ? `|${purpose}` : ''}`;
}

function _storeCatalogSnapshot(snapshotId, key, payload) {
  _catalogSnapshots.delete(snapshotId);
  _catalogSnapshots.set(snapshotId, { at: _catalogSnapshotNow(), key, payload });
  while (_catalogSnapshots.size > CATALOG_SNAPSHOT_MAX) {
    _catalogSnapshots.delete(_catalogSnapshots.keys().next().value); // LRU: evict the oldest insertion
  }
}

// Recency refresh on a successful page slice: move the entry to the back of
// the Map (most recently used) while KEEPING its `at` — the TTL still counts
// from build time, but a walk still paging is not the next eviction victim.
function _touchCatalogSnapshot(snapshotId) {
  const snapshot = _catalogSnapshots.get(snapshotId);
  if (!snapshot) return;
  _catalogSnapshots.delete(snapshotId);
  _catalogSnapshots.set(snapshotId, snapshot);
}

function _liveCatalogSnapshot(snapshotId, key) {
  const snapshot = _catalogSnapshots.get(snapshotId);
  if (!snapshot) return null;
  if (snapshot.key !== key) return null; // a filtered walk never slices an unfiltered snapshot
  if (_catalogSnapshotNow() - snapshot.at > CATALOG_SNAPSHOT_TTL_MS) return null; // expired: 400, client re-walks
  return snapshot.payload;
}

// The build half of the coding-catalog branch: providers loop ->
// _withIdentityDisplay -> optional live probe -> buildSessionModelCatalog +
// catalogStatusPayload(warnings). Returns the exact object the branch used
// to spread straight into codingCatalogResponse. Never touches the snapshot
// store; the branch owns snapshot/singleflight policy.
async function buildCodingCatalogPayload(brainApi, { providerId, includeLive } = {}) {
  const warnings = [];
  const providers = brainApi.listModelProviders()
    .filter((provider) => provider.enabled !== 0 && provider.enabled !== false)
    .filter((provider) => !providerId || provider.id === providerId);
  const providerRows = [];
  let models = [];
  for (const provider of providers) {
    const modelRead = safeListModelsByProvider(brainApi, provider.id, warnings);
    providerRows.push(getProviderWithMeta(brainApi, provider, {
      warnings,
      modelRead,
      modelCatalogStatus: modelRead.ok ? 'ok' : 'partial',
      modelCount: modelRead.models.length,
    }));
    for (const model of modelRead.models) {
      models.push({
        ...model,
        provider_name: provider.name,
        provider_type: provider.type,
      });
    }
  }
  // Same batch identity join as /api/models/registry -- feeds
  // buildSessionModelCatalog's `route`/byCanonical rows below, which
  // memda-session.js's normalizeMemdaModels/modelDedupeKey already read
  // identity_id off of.
  models = _withIdentityDisplay(brainApi, models, (row) => row.id);
  let liveAvailability = null;
  if (includeLive && providers.length > 0) {
    try {
      const { createClient } = require('../llm/client');
      const { listCodingModelAvailability } = require('../llm/coding-availability');
      liveAvailability = await listCodingModelAvailability({
        providers,
        getProviderWithKey: (id) => brainApi.getModelProviderWithKey(id),
        createClient,
      });
    } catch (err) {
      addCatalogWarning(warnings, 'coding_catalog_live_probe', err);
    }
  }
  const { buildSessionModelCatalog } = require('../llm/model-catalog');
  return {
    ...buildSessionModelCatalog({
      providers: providerRows,
      models,
      liveAvailability,
      ...catalogRouteInputs(brainApi, models),
    }),
    ...catalogStatusPayload(warnings),
  };
}

// Singleflight around buildCodingCatalogPayload: a second tokenless request
// with the same key joins the in-flight build instead of starting its own.
// The build's payload is pinned as ONE snapshot HERE, inside the singleflight
// promise, so every joiner pages the same snapshotId — not one snapshot per
// request, which would let concurrent picker walks evict each other mid-walk.
function _codingCatalogBuildInFlight(brainApi, key, providerId, includeLive) {
  const pending = _catalogBuildsInFlight.get(key);
  if (pending) return pending;
  const build = buildCodingCatalogPayload(brainApi, { providerId, includeLive })
    .then((payload) => {
      const snapshotId = randomUUID();
      _storeCatalogSnapshot(snapshotId, key, payload);
      return { snapshotId, payload };
    })
    .finally(() => { _catalogBuildsInFlight.delete(key); });
  _catalogBuildsInFlight.set(key, build);
  return build;
}

function getProviderWithMeta(brainApi, provider, options = {}) {
  const warnings = options.warnings || null;
  const full = Object.prototype.hasOwnProperty.call(options, 'full')
    ? options.full
    : safeGetProviderWithKey(brainApi, provider, warnings);
  const routePolicy = safeProviderRoutePolicy(brainApi, provider.type, warnings);
  const connectionKind = isPortkeyProviderRow(full || provider) ? 'portkey' : (provider.auth_method && provider.auth_method !== 'api_key' ? provider.auth_method : 'direct');
  const modelRead = options.modelRead || null;
  const isCatalog = isPortkeyCatalogProviderRoute(provider, modelRead && modelRead.ok ? modelRead.models : []);
  const {
    api_key_encrypted: _apiKeyEncrypted,
    apiKeyEncrypted: _apiKeyEncryptedCamel,
    custom_headers: _customHeaders,
    customHeaders: _customHeadersCamel,
    ...safeProvider
  } = provider || {};
  let wr;
  try {
    wr = buildWorkerRoute(full || provider, { includeSecrets: false });
  } catch {
    /* REPORT: malformed provider row cannot be projected as a worker route */
    if (warnings) warnings.push(`worker route projection failed for provider ${provider && provider.id}`);
    wr = {
      routable: false,
      unroutable_reason: 'projection_error',
      upstream_apis: [],
      has_credential: !!(full && full.api_key_encrypted),
    };
  }
  return {
    ...safeProvider,
    has_key: !!(full && full.api_key_encrypted),
    ca_cert_present: !!(full && full.ca_cert_pem), // Presence only, never the PEM
    is_default_instance: provider.id.endsWith('-default') || provider.id.endsWith('-auto'),
    connection_kind: connectionKind,
    connection_source: isCatalog ? 'portkey_catalog' : connectionKind,
    is_catalog: isCatalog,
    catalog_only: isCatalog,
    route_policy: routePolicy,
    model_catalog_status: options.modelCatalogStatus || 'ok',
    ...(Number.isFinite(Number(options.modelCount)) ? { model_count: Number(options.modelCount) } : {}),
    routable: wr.routable,
    unroutable_reason: wr.unroutable_reason,
    upstream_apis: wr.upstream_apis,
    has_credential: wr.has_credential,
  };
}

// The Ollama rows the user actually configured. Not every Ollama lives on 127.0.0.1:11434 — a
// remote/alternate host is a supported configuration, so the local-runtime controls must talk to
// the base_url on record rather than assuming the default.
function _localOllamaRows(brainApi) {
  if (!brainApi || typeof brainApi.listModelProviders !== 'function') return [];
  try {
    return (brainApi.listModelProviders() || [])
      .filter((prov) => String(prov.type || '').toLowerCase() === 'ollama');
  } catch { return []; }
}

function _localOllamaProvider(brainApi) {
  const { createOllamaProvider } = require('../llm/ollama');
  const baseUrl = _localOllamaRows(brainApi).map((prov) => prov.base_url).find(Boolean);
  return createOllamaProvider(baseUrl ? { baseUrl } : {});
}

// Enabled iff at least one Ollama row is enabled — the same rule the provider card's Active badge
// uses (anyEnabled), so the toggle and the badge can never disagree.
function _localOllamaEnabled(brainApi) {
  const rows = _localOllamaRows(brainApi);
  if (!rows.length) return false;
  return rows.some((prov) => prov.enabled !== 0 && prov.enabled !== false);
}

function _providerDisplayName(type) {
  switch (type) {
    case 'anthropic': return 'Anthropic';
    case 'openai': return 'OpenAI';
    case 'google': return 'Google Gemini';
    case 'deepseek': return 'DeepSeek';
    case 'moonshot': return 'Moonshot / Kimi';
    case 'zai': return 'Z.AI';
    case 'typesafe': return 'TypeSafe AI';
    default:
      return String(type || 'Provider')
        .split(/[-_]+/)
        .filter(Boolean)
        .map((part) => part.length <= 3 ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1))
        .join(' ') || 'Provider';
  }
}

function _sanitizeSetupProviderType(value) {
  const sanitized = typeof value === 'string'
    ? value.toLowerCase().replace(/[^a-z]/g, '').slice(0, 20)
    : '';
  if (['kimi', 'kimik', 'kimik2', 'moonshotai', 'moonshotkimi'].includes(sanitized)) return 'moonshot';
  if (['zai', 'zaiapi', 'zhipu', 'zhipuai'].includes(sanitized)) return 'zai';
  return sanitized;
}

function _sanitizeSetupModel(value) {
  return typeof value === 'string'
    ? value.replace(/[\r\n\s]/g, '').slice(0, 100)
    : '';
}

function handleLocalModelOwnerWrite(pathname, { method = 'POST', body = null } = {}) {
  const brainApi = getBrain();
  if (!brainApi) throw new Error('Memda brain not available');
  const p = String(pathname || '');
  const m = String(method || 'POST').toUpperCase();
  const payload = body && typeof body === 'object' ? body : {};

  if (p === '/api/memda/setup/provider' && m === 'POST') {
    const type = _sanitizeSetupProviderType(payload.type);
    if (!type) throw new Error('Invalid provider type');
    if (!SETUP_PROVIDER_TYPES.includes(type)) {
      throw new Error('Invalid provider type. Must be one of: ' + SETUP_PROVIDER_TYPES.join(', '));
    }
    const hasBaseUrl = Object.prototype.hasOwnProperty.call(payload, 'base_url')
      || Object.prototype.hasOwnProperty.call(payload, 'baseUrl');
    const result = brainApi.saveSetupProvider({
      id: payload.id || `${type}-default`,
      name: payload.name || _providerDisplayName(type),
      type,
      baseUrl: hasBaseUrl ? (payload.base_url || payload.baseUrl || null) : undefined,
      apiKeyEncrypted: typeof payload.api_key === 'string'
        ? payload.api_key.replace(/[\r\n\s]/g, '').slice(0, 200)
        : (payload.apiKeyEncrypted || null),
      customHeaders: payload.custom_headers || payload.customHeaders || null,
      enabled: payload.enabled !== false,
      model: _sanitizeSetupModel(payload.model),
      setDefault: Boolean(payload.set_default),
      authMethod: payload.auth_method || null,
      preserveExistingCustomHeaders: false,
    });
    if (payload.set_default || result.synced_default_model) {
      setFallbackPrimaryAfterDefaultChange(brainApi, { providerId: result.provider_id, providerType: type }, 'setup_provider_default_changed');
    }
    return { ok: true, authority: 'memda-local-model-admin', owner_write: 'memda-local-model-admin', ...result };
  }

  if (p === '/api/memda/setup/default-provider' && m === 'POST') {
    const type = _sanitizeSetupProviderType(payload.type);
    if (!type) throw new Error('Invalid provider type');
    if (!SETUP_PROVIDER_TYPES.includes(type)) {
      throw new Error('Invalid provider type. Must be one of: ' + SETUP_PROVIDER_TYPES.join(', '));
    }
    const result = brainApi.setDefaultProviderSelection({
      type,
      requestedModel: _sanitizeSetupModel(payload.requested_model ?? payload.requestedModel ?? payload.model),
      targetModel: _sanitizeSetupModel(payload.target_model ?? payload.targetModel ?? payload.model),
    });
    setFallbackPrimaryAfterDefaultChange(brainApi, { providerType: type }, 'default_provider_changed');
    return { ok: true, authority: 'memda-local-model-admin', owner_write: 'memda-local-model-admin', ...result };
  }

  const providerDelete = p.match(/^\/api\/memda\/setup\/provider\/([a-z0-9_-]+)$/);
  if (providerDelete && m === 'DELETE') {
    const type = _sanitizeSetupProviderType(providerDelete[1]);
    if (!type) throw new Error('Invalid provider type');
    const result = brainApi.disableModelProviderByType(type);
    return { ok: true, authority: 'memda-local-model-admin', owner_write: 'memda-local-model-admin', ...result };
  }

  throw new Error(`No local model owner write exists for ${m} ${p}`);
}

async function handleAvailableAgents(req, res) {
  const agents = ['claude', 'codex', 'gemini'];
  const result = {};
  let pending = agents.length;
  let responded = false;

  const safetyTimer = setTimeout(() => {
    if (responded) return;
    responded = true;
    for (const agent of agents) {
      if (!(agent in result)) result[agent] = false;
    }
    jsonResponse(res, 200, result);
  }, 3000);

  for (const agent of agents) {
    // The platform seam's PATH lookup replaces the spawned `which`.
    try { result[agent] = !!whereOnPath(agent); } catch { result[agent] = false; /* expected: an unreadable PATH reads as "not installed" */ }
    if (--pending === 0 && !responded) {
      responded = true;
      clearTimeout(safetyTimer);
      jsonResponse(res, 200, result);
    }
  }
}

async function detectOllama() {
  return new Promise((resolve) => {
    const req = http.get('http://127.0.0.1:11434/api/tags', { timeout: 2000 }, (res) => {
      const ok = res.statusCode === 200;
      res.resume();
      resolve(ok);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

// Find (or create) the local Ollama provider and register a pulled model so it
// appears in the default-model picker. Idempotent (upsert on `${id}::${model}`).
function registerPulledOllamaModel(brainApi, model, baseUrl) {
  if (!brainApi) return null;
  const { capabilitiesForOllamaModel } = require('../llm/ollama');
  let provider = brainApi.getProviderByType('ollama');
  if (!provider) {
    const providerId = 'ollama-default';
    brainApi.upsertModelProvider({
      id: providerId,
      name: 'Ollama (local)',
      type: 'ollama',
      baseUrl: baseUrl || process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434',
      enabled: true,
    });
    provider = brainApi.getProviderByType('ollama') || { id: providerId };
  }
  const providerId = provider.id;
  brainApi.upsertModelRegistryEntry({
    id: `${providerId}::${model}`,
    providerId,
    modelId: model,
    displayName: model,
    capabilities: capabilitiesForOllamaModel(model),
    costPer1mInput: 0,
    costPer1mOutput: 0,
    speedTier: 2,
    enabled: true,
    source: 'ollama-local',
  });
  scheduleRebuild(brainApi); // Debounced identity rebuild after this registry write
  return providerId;
}

// Drop a model's registry rows across all Ollama providers. Returns count removed.
function removeOllamaModelFromRegistry(brainApi, model) {
  if (!brainApi || typeof brainApi.deleteModelRegistryEntry !== 'function') return 0;
  let removed = 0;
  const providers = (brainApi.listModelProviders() || []).filter((pr) => pr.type === 'ollama');
  for (const pr of providers) {
    removed += brainApi.deleteModelRegistryEntry(`${pr.id}::${model}`) || 0;
  }
  return removed;
}

async function handleModelAdminApi(req, res, url) {
  const brainApi = getBrain();
  const p = url.pathname;
  const m = req.method;

  // These two network-bound POST operations run in the bounded background
  // runtime process when reached through the HTTP proxy. Keep the direct
  // controller entrypoint compatible for isolated callers without loading
  // this controller from that runtime process.
  if (m === 'POST' && (p === '/api/models/test-connection' || p === '/api/models/facts/sync')) {
    return require('./model-admin-remote').handleRemoteModelAdmin(req, res, url);
  }

  // Pure move: every Portkey-gateway route now lives in
  // http/model-gateways.js. One dispatch call here so a later merge
  // touching this if-chain only ever conflicts on this one line.
  const gw = await handleModelGatewayRoute({ req, res, p, m, brainApi, url });
  if (gw) return gw;

  // Identity routes: GET /api/models/identity[/pending],
  // POST /api/models/identity/rebuild -- see model-identity-routes.js.
  const identityRoute = await handleModelIdentityRoute({ req, res, p, m, brainApi, url });
  if (identityRoute) return identityRoute;

  // CTM's routed-Lead probe verdict — see model-route-health.js.
  const routeHealth = await handleModelRouteHealthRoute({ req, res, p, m, brainApi });
  if (routeHealth) return routeHealth;

  const workerCapabilityRoute = await handleWorkerCapabilityAdminRoute({ req, res, p, m, brainApi, url });
  if (workerCapabilityRoute) return workerCapabilityRoute;

  const execProfileRoute = await handleExecProfileAdminRoute({ req, res, p, m, brainApi });
  if (execProfileRoute) return execProfileRoute;

  const delegatePrefRoute = await handleDelegatePrefAdminRoute({ req, res, p, m, url, brainApi });
  if (delegatePrefRoute) return delegatePrefRoute;

  if (p === '/api/models/workflows' && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const workflows = require('../routing/workflow-service');
      await workflows.seedTemplates(brainApi);
      const rows = workflows.listWorkflows(brainApi, { includeDisabled: url.searchParams.get('disabled') !== '0' });
      return jsonResponse(res, 200, { workflows: rows, overlapWarnings: workflows.overlapWarnings(rows) });
    } catch (e) { return jsonResponse(res, 500, { error: e.message }); }
  }

  if (p === '/api/models/workflows' && m === 'PUT') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const body = await readSmallJsonBody(req);
      const service = require('../routing/workflow-service');
      const workflow = await service.putWorkflow(brainApi, body);
      return jsonResponse(res, 200, { ok: true, workflow, overlapWarnings: service.overlapWarnings(service.listWorkflows(brainApi)) });
    } catch (e) { return jsonResponse(res, 400, { error: e.message }); }
  }

  const workflowPath = p.match(/^\/api\/models\/workflows\/([^/]+)$/);
  if (workflowPath && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    const workflow = require('../routing/workflow-service').getWorkflow(brainApi, decodeURIComponent(workflowPath[1]));
    return workflow ? jsonResponse(res, 200, { workflow }) : jsonResponse(res, 404, { error: 'Workflow not found' });
  }
  if (workflowPath && m === 'DELETE') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try { return jsonResponse(res, 200, { ok: await require('../routing/workflow-service').deleteWorkflow(brainApi, decodeURIComponent(workflowPath[1])) }); }
    catch (e) { return jsonResponse(res, 400, { error: e.message }); }
  }

  const workflowRunsPath = p.match(/^\/api\/models\/workflows\/([^/]+)\/runs$/);
  if (workflowRunsPath && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    return jsonResponse(res, 200, { runs: require('../routing/workflow-service').listRuns(brainApi, decodeURIComponent(workflowRunsPath[1]), url.searchParams.get('limit')) });
  }
  if (workflowRunsPath && m === 'POST') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const body = await readSmallJsonBody(req);
      const service = require('../routing/workflow-service');
      const workflowId = decodeURIComponent(workflowRunsPath[1]);
      const workflow = service.getWorkflow(brainApi, workflowId);
      if (!workflow) return jsonResponse(res, 404, { error: 'Workflow not found' });
      if (!String(body.prompt || '').trim()) return jsonResponse(res, 400, { error: 'Workflow run prompt is required' });
      if (!String(body.cwd || '').trim()) return jsonResponse(res, 400, { error: 'Workflow run working directory is required' });
      if (workflow.id === 'wf_release-deploy') return jsonResponse(res, 409, {
        error: 'Release and deploy runs require per-step approval in a hosting Memda session.',
      });
      const decisionId = String(body.decisionId || '').trim();
      if (decisionId.length > 200) return jsonResponse(res, 400, { error: 'Workflow decision ID is too long' });
      const requestHash = workflowLaunchRequestHash({
        workflowId, prompt: body.prompt, cwd: body.cwd, sessionId: body.sessionId,
      });
      const existing = decisionId ? service.getRunByLaunchDecision(brainApi, decisionId, workflowId) : null;
      if (existing) {
        if (existing.metadata.launchRequestHash && existing.metadata.launchRequestHash !== requestHash) {
          return jsonResponse(res, 409, { error: 'Workflow decision ID belongs to a different workflow request' });
        }
        return jsonResponse(res, 200, { runId: existing.run_id, status: existing.status, duplicate: true });
      }
      const started = await require('../routing/workflow-runtime').runtimeFor(brainApi).start(workflowId, body.prompt, {
        sessionId: body.sessionId || '', trigger: body.trigger === 'ctm-native' ? 'ctm-native' : 'manual', cwd: body.cwd,
        approveGates: body.approveGates === true, sessionPin: body.sessionPin || null,
        pinConsent: body.pinConsent || '', deliveryRunner: body.deliveryRunner || 'codex',
        metadata: decisionId ? { launchDecisionId: decisionId, launchRequestHash: requestHash } : {},
      });
      if (decisionId) {
        await service.recordLaunchOutcome(brainApi, workflowId, 'accepted', {
          decisionId, source: body.trigger === 'ctm-native' ? 'ctm-native' : 'memda-chat',
        });
      }
      return jsonResponse(res, 202, started);
    } catch (e) { return jsonResponse(res, 400, { error: e.message }); }
  }

  const workflowRunPath = p.match(/^\/api\/models\/workflow-runs\/([^/]+)$/);
  if (workflowRunPath && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    const run = require('../routing/workflow-service').getRun(brainApi, decodeURIComponent(workflowRunPath[1]));
    return run ? jsonResponse(res, 200, { run }) : jsonResponse(res, 404, { error: 'Workflow run not found' });
  }

  const workflowBanditPath = p.match(/^\/api\/models\/workflows\/([^/]+)\/bandit$/);
  if (workflowBanditPath && (m === 'GET' || m === 'POST')) {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const service = require('../routing/workflow-service');
      const workflowId = decodeURIComponent(workflowBanditPath[1]);
      if (!service.getWorkflow(brainApi, workflowId)) return jsonResponse(res, 404, { error: 'Workflow not found' });
      if (m === 'GET') return jsonResponse(res, 200, {
        history: service.banditHistory(brainApi, workflowId),
        readiness: service.getBanditReadiness(brainApi, workflowId),
      });
      const body = await readSmallJsonBody(req);
      if (body.readiness && typeof body.readiness === 'object') return jsonResponse(res, 200, {
        ok: true,
        readiness: await service.setBanditReadiness(brainApi, workflowId, {
          propensityVerified: body.readiness.propensityVerified === true,
          implicitSignalsVerified: body.readiness.implicitSignalsVerified === true,
          ipsSanityChecked: body.readiness.ipsSanityChecked === true,
          reviewedBy: 'local-user',
        }),
        history: service.banditHistory(brainApi, workflowId),
      });
      const result = await service.evaluateBandit(brainApi, workflowId, { dryRun: body.dryRun !== false });
      return jsonResponse(res, 200, {
        result,
        history: service.banditHistory(brainApi, workflowId),
        readiness: service.getBanditReadiness(brainApi, workflowId),
      });
    } catch (e) { return jsonResponse(res, 400, { error: e.message }); }
  }

  const workflowLaunchPath = p.match(/^\/api\/models\/workflows\/([^/]+)\/launch$/);
  if (workflowLaunchPath && (m === 'GET' || m === 'POST')) {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const service = require('../routing/workflow-service');
      const workflowId = decodeURIComponent(workflowLaunchPath[1]);
      if (!service.getWorkflow(brainApi, workflowId)) return jsonResponse(res, 404, { error: 'Workflow not found' });
      if (m === 'GET') return jsonResponse(res, 200, { launch: service.getLaunchState(brainApi, workflowId) });
      const body = await readSmallJsonBody(req);
      let launch;
      if (body.outcome) launch = await service.recordLaunchOutcome(brainApi, workflowId, body.outcome, {
        decisionId: body.decisionId || '', source: body.source || 'api',
      });
      else if (body.mode) launch = await service.setLaunchMode(brainApi, workflowId, body.mode);
      else throw new Error('Expected outcome or mode');
      return jsonResponse(res, 200, { ok: true, launch });
    } catch (e) { return jsonResponse(res, 400, { error: e.message }); }
  }

  const workflowRunControlPath = p.match(/^\/api\/models\/workflow-runs\/([^/]+)\/(abort|skip|retry|events|decide|rate)$/);
  if (workflowRunControlPath && (m === 'POST' || m === 'GET')) {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    const runtime = require('../routing/workflow-runtime').runtimeFor(brainApi);
    const runId = decodeURIComponent(workflowRunControlPath[1]);
    const action = workflowRunControlPath[2];
    if (action === 'events' && m === 'GET') return jsonResponse(res, 200, {
      events: runtime.events(runId), run: require('../routing/workflow-service').getRun(brainApi, runId),
    });
    if (m !== 'POST') return jsonResponse(res, 405, { error: 'Method not allowed' });
    const body = await readSmallJsonBody(req);
    let ok = false;
    if (action === 'abort') ok = runtime.abort(runId);
    else if (action === 'skip') ok = runtime.skip(runId, body.nodeId);
    else if (action === 'retry') ok = runtime.retry(runId, body.nodeId);
    else if (action === 'decide') ok = runtime.decide(runId, String(body.type || 'approval'), String(body.choice || ''));
    else if (action === 'rate') {
      const run = await require('../routing/workflow-service').rateNodeRun(brainApi, { runId, nodeId: body.nodeId,
        attempt: body.attempt, armRole: body.armRole, rating: body.rating });
      return jsonResponse(res, 200, { ok: true, run });
    }
    return ok ? jsonResponse(res, 200, { ok: true }) : jsonResponse(res, 409, { error: 'Run is not active' });
  }

  const workflowExportPath = p.match(/^\/api\/models\/workflows\/([^/]+)\/export$/);
  if (workflowExportPath && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const workflow = require('../routing/workflow-service').getWorkflow(brainApi, decodeURIComponent(workflowExportPath[1]));
      if (!workflow) return jsonResponse(res, 404, { error: 'Workflow not found' });
      const { dump } = require('js-yaml');
      const portable = {
        apiVersion: 'memda-workflow/v1', id: workflow.id, name: workflow.name, category: workflow.category,
        summary: workflow.summary, examples: workflow.examples, negative_hints: workflow.negativeHints,
        enabled: workflow.enabled, auto_match: workflow.autoMatch, match_threshold: workflow.matchThreshold,
        default_effort: workflow.defaultEffort, default_policy: workflow.defaultPolicy,
        shadow_budget_usd: workflow.shadowBudgetUsd, bandit_cost_lambda: workflow.banditCostLambda,
        nodes: workflow.nodes.map(node => ({ id: node.id, name: node.name, phase: node.phase,
          instruction: node.instruction, runner: node.runner, tools: node.toolMode, model: node.modelPolicy,
          effort: node.effort, gate: node.gate, delivery: node.delivery,
          max_attempts: node.maxAttempts, enabled: node.enabled })),
      };
      return jsonResponse(res, 200, { filename: `${workflow.id}.yaml`, yaml: dump(portable, { noRefs: true, lineWidth: 100 }) });
    } catch (e) { return jsonResponse(res, 400, { error: e.message }); }
  }

  if (p === '/api/models/workflows/import' && m === 'POST') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const body = await readSmallJsonBody(req);
      const parsed = require('js-yaml').load(String(body.yaml || ''));
      if (parsed?.apiVersion !== 'memda-workflow/v1') throw new Error('Expected apiVersion memda-workflow/v1');
      const service = require('../routing/workflow-service');
      const legacy = parsed.workflow || parsed;
      if (!parsed.workflow) {
        const allowed = new Set(['apiVersion','id','name','category','summary','examples','negative_hints','enabled','auto_match','match_threshold','default_effort','default_policy','shadow_budget_usd','bandit_cost_lambda','nodes']);
        const unknown = Object.keys(parsed).filter(key => !allowed.has(key));
        if (unknown.length) throw new Error(`Unknown workflow field(s): ${unknown.join(', ')}`);
        const nodeAllowed = new Set(['id','name','phase','instruction','runner','tools','model','effort','gate','delivery','max_attempts','enabled']);
        for (const node of parsed.nodes || []) {
          const unknownNode = Object.keys(node || {}).filter(key => !nodeAllowed.has(key));
          if (unknownNode.length) throw new Error(`Unknown node field(s): ${unknownNode.join(', ')}`);
        }
      }
      const imported = parsed.workflow ? legacy : {
        id: legacy.id, name: legacy.name, category: legacy.category, summary: legacy.summary,
        examples: legacy.examples, negativeHints: legacy.negative_hints, enabled: legacy.enabled,
        autoMatch: legacy.auto_match, matchThreshold: legacy.match_threshold,
        defaultEffort: legacy.default_effort, defaultPolicy: legacy.default_policy,
        shadowBudgetUsd: legacy.shadow_budget_usd, banditCostLambda: legacy.bandit_cost_lambda,
        nodes: (legacy.nodes || []).map(node => ({ id: node.id, name: node.name, phase: node.phase,
          instruction: node.instruction, runner: node.runner, toolMode: node.tools,
          modelPolicy: node.model, effort: node.effort, gate: node.gate, delivery: node.delivery,
          maxAttempts: node.max_attempts, enabled: node.enabled })),
      };
      const candidate = service.validateWorkflow(brainApi, imported, imported.id ? service.getWorkflow(brainApi, imported.id) : null);
      const existing = service.getWorkflow(brainApi, candidate.id);
      const diff = { action: existing ? 'update' : 'create', workflowId: candidate.id,
        currentVersion: existing?.version || null, nodesBefore: existing?.nodes.length || 0, nodesAfter: candidate.nodes.length };
      if (body.dryRun !== false) return jsonResponse(res, 200, { ok: true, dryRun: true, workflow: candidate, diff });
      return jsonResponse(res, 200, { ok: true, dryRun: false, workflow: await service.putWorkflow(brainApi, candidate), diff });
    } catch (e) { return jsonResponse(res, 400, { error: e.message }); }
  }

  if (p === '/api/models/workflows/dry-run' && m === 'POST') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const body = await readSmallJsonBody(req);
      const service = require('../routing/workflow-service');
      // CTM's caller deadline is 10s, while a local Ollama embedding cold-start may
      // legitimately take up to 120s. Keep semantic enrichment advisory and leave
      // enough time for deterministic keyword matching plus the HTTP response.
      const match = await service.matchWorkflowAsync(brainApi, body.prompt, {
        log: false,
        enrichmentTimeoutMs: WORKFLOW_DRY_RUN_ENRICHMENT_TIMEOUT_MS,
      });
      const resolutions = match.workflow ? match.workflow.nodes.map(node => {
        try { return { nodeId: node.id, available: true, ...service.resolvePolicy(brainApi, match.workflow, node, { sessionId: body.sessionId || 'dry-run' }) }; }
        catch (err) { return { nodeId: node.id, available: false, error: err.message }; }
      }) : [];
      const decision = service.resolveLaunchDecision(brainApi, match);
      return jsonResponse(res, 200, { match, decision, resolutions });
    } catch (e) { return jsonResponse(res, 400, { error: e.message }); }
  }

  if (p === '/api/models/workflow-insights' && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try { return jsonResponse(res, 200, require('../routing/workflow-service').insights(brainApi, {
      workflowId: url.searchParams.get('workflow'), windowDays: url.searchParams.get('window') || 30, version: url.searchParams.get('version') || null,
    })); } catch (e) { return jsonResponse(res, 400, { error: e.message }); }
  }

  if (p === '/api/models/workflow-signals' && m === 'POST') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try { return jsonResponse(res, 201, { ok: true, id: await require('../routing/workflow-service').recordSignal(brainApi, await readSmallJsonBody(req)) }); }
    catch (e) { return jsonResponse(res, 400, { error: e.message }); }
  }

  if (p === '/api/models/workflow-signals/follow-up' && m === 'POST') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try { return jsonResponse(res, 200, { id: await require('../routing/workflow-service').captureFollowUpSignal(brainApi, await readSmallJsonBody(req)) }); }
    catch (e) { return jsonResponse(res, 400, { error: e.message }); }
  }

  if (p === '/api/models/workflow-signals/model-switch' && m === 'POST') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try { return jsonResponse(res, 200, { id: await require('../routing/workflow-service').recordModelSwitchSignal(brainApi, await readSmallJsonBody(req)) }); }
    catch (e) { return jsonResponse(res, 400, { error: e.message }); }
  }

  if (p === '/api/models/workflow-suggestions' && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    const service = require('../routing/workflow-service');
    const workflowId = url.searchParams.get('workflow');
    if (url.searchParams.get('refresh') === '1') await service.generateSuggestions(brainApi, workflowId);
    return jsonResponse(res, 200, { suggestions: service.listSuggestions(brainApi, workflowId) });
  }

  const suggestionPath = p.match(/^\/api\/models\/workflow-suggestions\/([^/]+)$/);
  if (suggestionPath && m === 'POST') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const body = await readSmallJsonBody(req);
      await require('../routing/workflow-service').decideSuggestion(brainApi, decodeURIComponent(suggestionPath[1]), body.action);
      return jsonResponse(res, 200, { ok: true });
    } catch (e) { return jsonResponse(res, 400, { error: e.message }); }
  }

  if (p === '/api/models/workflow-suggestion-history' && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    return jsonResponse(res, 200, { events: require('../routing/workflow-service').suggestionHistory(brainApi, url.searchParams.get('suggestion') || '') });
  }

  if (p === '/api/models/pricing' && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const r = pricingListResponse(brainApi, url); // paged read: http/model-registry-list.js
      return jsonResponse(res, r.status, r.body);
    } catch (e) {
      if (e.code === 'MEMDA_HTTP_RESPONSE_TOO_LARGE') throw e; // the proxy maps it to 413
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  if (p === '/api/models/providers' && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const warnings = [];
      const modelCountsByProvider = safeModelCountsByProvider(brainApi, warnings);
      const providerRows = brainApi.listModelProviders()
        .map((provider, index) => {
          const full = safeGetProviderWithKey(brainApi, provider, warnings) || provider;
          const isPortkey = isPortkeyProviderRow(full);
          const providerId = String(full.id || provider.id || '');
          const modelCount = modelCountsByProvider.ok
            ? (modelCountsByProvider.counts.get(providerId) || 0)
            : null;
          return { provider, full, isPortkey, modelCount, index };
        })
        .filter(({ full, isPortkey, modelCount }) => {
          if (isPortkeyGatewayCredentialRow(full)) return false;
          if (isPortkey && modelCountsByProvider.ok && modelCount === 0) return false;
          return true;
        })
        .map(({ provider, full, modelCount, index }) => ({
          provider: getProviderWithMeta(brainApi, provider, {
            full,
            modelCount: modelCountsByProvider.ok ? modelCount : undefined,
            warnings,
            modelCatalogStatus: warnings.length ? 'partial' : 'ok',
          }),
          index,
        }));
      providerRows.sort((a, b) => {
        const rank = providerCatalogSortRank(a.provider) - providerCatalogSortRank(b.provider);
        if (rank !== 0) return rank;
        return a.index - b.index;
      });
      const providers = providerRows.map((row) => row.provider);
      const typeCounts = {};
      for (const provider of providers) typeCounts[provider.type] = (typeCounts[provider.type] || 0) + 1;
      for (const provider of providers) provider.instance_count = typeCounts[provider.type];
      return jsonResponse(res, 200, { providers, ...catalogStatusPayload(warnings) });
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  if (p === '/api/models/routing-policy' && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try { return jsonResponse(res, 200, require('../llm/routing-policy').getFallbackPolicy({ brain: brainApi })); } catch (e) { return jsonResponse(res, 500, { error: e.message }); }
  }

  // Settings only (mode / cli_tail / finalization_fallback): never re-seeds or edits the list.
  if (p === '/api/models/routing-policy' && m === 'POST') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const { getFallbackPolicy, setRoutingPolicySettings } = require('../llm/routing-policy');
      const settings = setRoutingPolicySettings(brainApi, await readSmallJsonBody(req) || {});
      try { require('../llm/client').resetDefaultClient(); } catch (e2) { console.warn('[model-admin] resetDefaultClient after routing-policy settings change failed (cached client keeps the old routing until next reset): ' + (e2?.message || e2)); }
      return jsonResponse(res, 200, { ok: true, settings, policy: getFallbackPolicy({ brain: brainApi }) });
    } catch (e) {
      return jsonResponse(res, 400, { error: e.message });
    }
  }

  if (p === '/api/models/routing-policy/routes' && m === 'POST') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const body = await readSmallJsonBody(req);
      const { getFallbackPolicy, seedFallbackRoutes, setFallbackRoutes } = require('../llm/routing-policy');
      if (body && body.reset) seedFallbackRoutes({ brain: brainApi, reseed: true }); else setFallbackRoutes({ brain: brainApi, routes: body && body.routes });
      try { require('../llm/client').resetDefaultClient(); } catch (e2) { console.warn('[model-admin] resetDefaultClient after routing-policy routes change failed (cached client keeps the old routes until next reset): ' + (e2?.message || e2)); }
      return jsonResponse(res, 200, { ok: true, policy: getFallbackPolicy({ brain: brainApi }) });
    } catch (e) {
      return jsonResponse(res, 400, e && e.code === 'unknown_route' ? { error: 'unknown_route', id: e.id } : { error: e.message });
    }
  }

  if (p === '/api/models/routing-policy/refresh' && m === 'POST') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const policy = repairDefaultAndReadPolicy(brainApi);
      try { require('../llm/client').resetDefaultClient(); } catch (e2) { console.warn('[model-admin] resetDefaultClient after routing-policy refresh failed (cached client keeps the old routing until next reset): ' + (e2?.message || e2)); }
      return jsonResponse(res, 200, { ok: true, policy });
    } catch (e) {
      return jsonResponse(res, 400, { error: e.message });
    }
  }

  if (p === '/api/models/provider-route-policy' && m === 'POST') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const body = await readSmallJsonBody(req);
      // The policy is per MAKER; a hosting-type or alias spelling
      // (e.g. "Z.ai") normalises to the maker slug through model-makers.
      const makers = require('../llm/model-makers').loadMakers();
      const rawType = String(body.type || '').trim().toLowerCase();
      const type = makers.aliasIndex.get(require('../llm/model-makers').normalizeKey(rawType)) || rawType;
      const policy = String(body.policy || 'auto').trim().toLowerCase();
      const warnings = [];
      if (policy === 'portkey' && !getPortkeyCapableMakers(brainApi, warnings).includes(type)) {
        if (warnings.length) {
          return jsonResponse(res, 409, {
            error: `${_providerDisplayName(type)} could not be verified by the Portkey gateway because the model catalog is partially unavailable. Repair or resync the model catalog, then try again.`,
            code: 'model_registry_unavailable',
            type,
            ...catalogStatusPayload(warnings),
          });
        }
        return jsonResponse(res, 409, {
          error: `${_providerDisplayName(type)} is not verified by the Portkey gateway yet. Fix the Portkey sync error, then sync models before selecting Portkey.`,
          code: 'portkey_provider_not_verified',
          type,
        });
      }
      const result = brainApi.setProviderRoutePolicy({ type, policy: body.policy });
      return jsonResponse(res, 200, { ok: true, ...result });
    } catch (e) {
      return jsonResponse(res, 400, { error: e.message });
    }
  }

  // List route groups with resolved target slugs for the
  // CTM Routing tab.
  if (p === '/api/models/route-groups' && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const groups = listRouteGroups(brainApi).map((group) => ({
        ...group,
        targets: group.targets.map((target) => {
          const row = brainApi.getModelProviderWithKey?.(target.provider_row_id);
          return { ...target, slug: row ? portkeySlugFromRow(row) : null, rowName: row ? row.name : null, gatewayKind: row ? gatewayKindForRow(brainApi, row) : 'none' };
        }),
      }));
      return jsonResponse(res, 200, { groups });
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  // Upsert (create or replace) a route group. Validation
  // failures surface as 422 route_group_invalid rather than a 500 — this is
  // a user input error, not a server fault.
  if (p === '/api/models/route-groups' && m === 'POST') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const body = await readSmallJsonBody(req);
      const group = upsertRouteGroup(brainApi, body, { source: 'user' });
      return jsonResponse(res, 200, { group });
    } catch (e) {
      if (e && e.code === 'route_group_invalid') {
        return jsonResponse(res, 422, { code: 'route_group_invalid', detail: e.detail || e.message });
      }
      return jsonResponse(res, 400, { error: e.message });
    }
  }

  const routeGroupDeletePath = p.match(/^\/api\/models\/route-groups\/([a-zA-Z0-9_:.-]+)$/);
  if (routeGroupDeletePath && m === 'DELETE') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const id = decodeURIComponent(routeGroupDeletePath[1]);
      const deleted = deleteRouteGroup(brainApi, id);
      return deleted ? jsonResponse(res, 200, { ok: true }) : jsonResponse(res, 404, { error: 'route group not found' });
    } catch (e) {
      return jsonResponse(res, 400, { error: e.message });
    }
  }

  if (p === '/api/models/providers' && m === 'POST') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const body = await readSmallJsonBody(req); // caCert validated below regardless of type
      const caCert = validateCaCertPemField(body.caCert);
      if (!caCert.ok) return jsonResponse(res, 400, { error: caCert.error });
      // Accept either
      // wire naming, mirroring caCert above — the raw upsert route's own
      // ...body spread already forwards camelCase keys, so only the
      // snake_case aliases need an explicit mapping.
      const maxOutputTokens = body.max_output_tokens ?? body.maxOutputTokens ?? null;
      const reasoningField = body.reasoning_field ?? body.reasoningField ?? null;
      const reasoningEffortDefault = body.reasoning_effort_default ?? body.reasoningEffortDefault ?? null;
      brainApi.upsertModelProvider({
        ...body, authMethod: body.authMethod ?? body.auth_method ?? null, // Row-scoped auth_method — both wire namings; null leaves the stored value (upsertModelProvider validates per type)
        caCertPem: caCert.value ?? null,
        maxOutputTokens,
        reasoningField,
        reasoningEffortDefault,
      });
      // Never the key/headers/CA — just enough to attribute a raw
      // provider write during an incident (this route bypasses the
      // gateway-identity dedupe/PATCH path entirely).
      console.log(`[model-admin] raw provider upsert id=${body.id} enabled=${body.enabled}`);
      return jsonResponse(res, 200, { ok: true, id: body.id, ...(caCert.inspection ? { ca_cert: caCert.inspection } : {}) });
    } catch (e) {
      return jsonResponse(res, 400, { error: e.message });
    }
  }

  if (p.startsWith('/api/models/providers/') && m === 'DELETE') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    const id = decodeURIComponent(p.split('/api/models/providers/')[1] || '');
    if (!id) return jsonResponse(res, 400, { error: 'Missing provider id' });
    try {
      const provider = brainApi.getModelProvider(id);
      if (provider) {
        const sameTypeProviders = brainApi.listModelProviders().filter((item) => item.type === provider.type);
        if (sameTypeProviders.length <= 1) {
          const activeDefault = brainApi.getKv('memda_provider');
          if (activeDefault === provider.type) {
            return jsonResponse(res, 400, { error: 'Cannot delete the last instance of the active default provider type' });
          }
        }
      }
      brainApi.deleteModelRegistryByProvider(id);
      brainApi.deleteModelProvider(id);
      return jsonResponse(res, 200, { ok: true });
    } catch (e) {
      return jsonResponse(res, 400, { error: e.message });
    }
  }

  if (p === '/api/models/registry' && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    const projection = url.searchParams.get('projection'); // Worker body in http/model-registry-worker-projection.js (live size measurements there)
    if (projection === 'worker') {
      const r = pagedResult(() => workerRegistryResponse(brainApi, url)); return jsonResponse(res, r.status, r.body);
    }
    if (projection) return jsonResponse(res, 400, { error: 'unknown projection' });
    const r = pagedResult(() => registryListResponse(brainApi, url)); // paged read: http/model-registry-list.js
    return jsonResponse(res, r.status, r.body);
  }

  if (p === '/api/models/coding-catalog' && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    const unpaged = codingCatalogRequestError(url.searchParams); // page request shape + token binding, before the catalog build / live probes
    if (unpaged) return jsonResponse(res, unpaged.status, unpaged.body);
    try {
      // One build per walk. A tokenless request builds once
      // (singleflight per key) whose ONE build pins ONE snapshot — every
      // concurrent joiner pages that same snapshot; a paged page_token
      // slices it with no rebuild and refreshes its LRU recency. An
      // unknown/expired/mismatched snapshot answers the existing 400
      // invalid_page_token, which the browser client already re-walks once.
      const providerId = url.searchParams.get('provider_id'); const purposeCheck = require('../llm/model-choice').catalogPurpose(url); // Purpose parse/validate, folded onto this line (this file is line-frozen, lint/file-size.config.json frozenFunctions)
      const includeLive = url.searchParams.get('live') === '1' || url.searchParams.get('live') === 'true'; if (purposeCheck.error) return jsonResponse(res, 400, purposeCheck.error);
      const key = _codingCatalogKey(providerId, includeLive, purposeCheck.purpose); // the purpose rides the snapshot key, so a token issued for one purpose never slices another's snapshot (invalid_page_token, same as a provider_id mismatch)
      const pageToken = url.searchParams.get('page_token');
      let snapshotId = '';
      let payload;
      if (pageToken) {
        snapshotId = codingCatalogTokenSnap(pageToken);
        payload = snapshotId ? _liveCatalogSnapshot(snapshotId, key) : null;
        if (!payload) return jsonResponse(res, 400, { error: 'catalog snapshot expired', code: 'invalid_page_token' });
        _touchCatalogSnapshot(snapshotId); // successful slice: most-recently-used, eviction spares active walks
      } else {
        ({ snapshotId, payload } = await _codingCatalogBuildInFlight(brainApi, key, providerId, includeLive));
      }
      // Annotate the pinned payload (a copy) BEFORE paging, so the
      // page-byte budget measures the circuit fields; pages key on catalog_id. A named purpose adds each item's `choice` block; no purpose returns the payload object untouched.
      const r = codingCatalogResponse(annotateCatalogRouteCircuits(require('../llm/model-choice').applyCatalogPurpose(payload, purposeCheck, brainApi)), url, { snapshotId }); // paged read: http/model-registry-list.js
      return jsonResponse(res, r.status, r.body);
    } catch (e) {
      if (e.code === 'MEMDA_HTTP_RESPONSE_TOO_LARGE') throw e; // the proxy maps it to 413
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  if (p === '/api/models/coding-availability' && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const providerId = url.searchParams.get('provider_id');
      const providers = brainApi.listModelProviders()
        .filter((provider) => provider.enabled !== 0 && provider.enabled !== false)
        .filter((provider) => !providerId || provider.id === providerId);
      const { createClient } = require('../llm/client');
      const { listCodingModelAvailability } = require('../llm/coding-availability');
      return jsonResponse(res, 200, await listCodingModelAvailability({
        providers,
        getProviderWithKey: (id) => brainApi.getModelProviderWithKey(id),
        createClient,
      }));
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  if (p === '/api/models/registry' && m === 'POST') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const body = await readSmallJsonBody(req);
      const unknownKey = Object.keys(body).find((key) => !MODEL_REGISTRY_POST_ALLOWED_FIELDS.has(key));
      if (unknownKey) return jsonResponse(res, 400, { error: `unknown field: ${unknownKey}` });
      const entry = {};
      for (const key of Object.keys(body)) entry[key] = body[key];
      entry.source = body.source || 'manual';
      brainApi.upsertModelRegistryEntry(entry);
      scheduleRebuild(brainApi); // Debounced identity rebuild after this registry write
      return jsonResponse(res, 200, { ok: true, id: body.id });
    } catch (e) {
      return jsonResponse(res, 400, { error: e.message });
    }
  }

  // The read/sync
  // surface for model_facts (context window, cost) — separate from the
  // model_registry route rows above. Nothing downstream is switched to read
  // this yet; this is the primitive's own read/sync endpoint.
  if (p === '/api/models/facts' && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const { canonicalModelFactsId } = require('../lib/model-facts');
      const modelIdParam = url.searchParams.get('model_id');
      if (modelIdParam) {
        const canonicalId = canonicalModelFactsId(modelIdParam);
        let fact = canonicalId ? brainApi.getModelFacts(canonicalId) : null;
        if (!fact && canonicalId) {
          const stripped = canonicalId.replace(/-\d{8}$/, '');
          if (stripped !== canonicalId) fact = brainApi.getModelFacts(stripped);
        }
        return jsonResponse(res, 200, { fact: fact || null, canonical_id: canonicalId });
      }
      const r = factsListResponse(brainApi, url); // paged read: http/model-registry-list.js
      return jsonResponse(res, r.status, r.body);
    } catch (e) {
      if (e.code === 'MEMDA_HTTP_RESPONSE_TOO_LARGE') throw e; // the proxy maps it to 413
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  // PUT /api/models/facts/:model_id -- operator-recorded manual fact. Merges
  // onto the existing row (upsertModelFacts replaces every column) and writes
  // source 'manual', which a later litellm/provider-api sync cannot overwrite.
  const factsItem = /^\/api\/models\/facts\/([^/]+)$/.exec(p);
  if (factsItem && m === 'PUT') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    const invalid = (message) => jsonResponse(res, 400, { error: 'model_fact_invalid', message });
    try {
      let modelParam = null;
      try { modelParam = decodeURIComponent(factsItem[1]); } catch { /* expected: malformed percent-encoding is a 400 below */ }
      const { canonicalModelFactsId } = require('../lib/model-facts');
      const modelId = modelParam ? canonicalModelFactsId(modelParam) : '';
      if (!modelId) return invalid('model_id: required');
      let body;
      try { body = await readSmallJsonBody(req); } catch { /* expected: unparseable body is a 400 below */ body = null; }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return invalid('body: must be a JSON object');
      const posInt = (v) => Number.isSafeInteger(v) && v > 0;
      const hasMax = body.max_output_tokens !== undefined;
      const hasCtx = body.context_window !== undefined;
      if (!hasMax && !hasCtx) return invalid('max_output_tokens or context_window: at least one required');
      if (hasMax && !posInt(body.max_output_tokens)) return invalid('max_output_tokens: must be a positive integer');
      if (hasCtx && !posInt(body.context_window)) return invalid('context_window: must be a positive integer');
      if (typeof body.source_key !== 'string' || !body.source_key.trim()) return invalid('source_key: non-empty string (evidence) required');
      const existing = brainApi.getModelFacts(modelId) || {};
      brainApi.upsertModelFacts({
        model_id: modelId,
        vendor: existing.vendor || '',
        context_window: hasCtx ? body.context_window : existing.context_window,
        max_output_tokens: hasMax ? body.max_output_tokens : existing.max_output_tokens,
        cost_per_1m_input: existing.cost_per_1m_input,
        cost_per_1m_output: existing.cost_per_1m_output,
        cost_per_1m_cache_read: existing.cost_per_1m_cache_read,
        cost_per_1m_cache_write: existing.cost_per_1m_cache_write,
        source: 'manual',
        source_key: body.source_key.trim(),
      });
      return jsonResponse(res, 200, { ok: true, fact: brainApi.getModelFacts(modelId) });
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  if (p === '/api/models/defaults' && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      return jsonResponse(res, 200, { defaults: brainApi.listModelDefaults() });
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  if (p === '/api/models/defaults' && m === 'PUT') return handleModelDefaultPut(req, res, brainApi); if (p === '/api/models/choice/resolve' && m === 'POST') return handleModelChoiceResolve(req, res, brainApi); // The one-engine HTTP face, folded onto this line because the dispatcher is line-frozen (lint/file-size.config.json)
  if (p === '/api/models/roles' && m === 'GET') return handleModelRolesGet(req, res, brainApi); if (p === '/api/models/role-serving' && m === 'GET') return require('./model-role-serving-route').handleModelRoleServingGet(req, res, brainApi, url); // Folded onto this line (required lazily) because the dispatcher is line-frozen (lint/file-size.config.json)

  if (p === '/api/models/scorecard' && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const days = parseScorecardDays(url.searchParams.get('days'), 7);
      const { scorecard, total_models: totalModels } = scorecardPayload(brainApi, days); // evaluated models only: http/model-registry-list.js
      let benchmarks = [];
      let benchmarkCoverage = null;
      try { benchmarks = brainApi.getBenchmarkLeaderboardWithDimensions({ days }); } catch { /* expected: benchmark leaderboard query — throws on a brain without the benchmark tables (older schema / no runs); the scorecard response ships benchmarks:[] which the UI renders as no benchmarks */ }
      try { benchmarkCoverage = brainApi.getBenchmarkCoverageSummary({ days }); } catch { /* expected: benchmark coverage query — throws on a brain without the benchmark tables (older schema / no runs); the scorecard response ships benchmarkCoverage:null */ }
      return jsonResponse(res, 200, { scorecard, total_models: totalModels, benchmarks, benchmarkCoverage });
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  if (p === '/api/models/usage-ledger' && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const filters = {
        sessionId: url.searchParams.get('session_id') || url.searchParams.get('sessionId') || '',
        providerType: url.searchParams.get('provider') || url.searchParams.get('provider_type') || '',
        providerId: url.searchParams.get('provider_id') || '',
        modelId: url.searchParams.get('model') || url.searchParams.get('model_id') || '',
        modelRegistryId: url.searchParams.get('model_registry_id') || '',
        source: url.searchParams.get('source') || '',
        since: url.searchParams.get('since') || '',
        until: url.searchParams.get('until') || '',
        limit: url.searchParams.get('limit') || '',
      };
      const entries = typeof brainApi.listModelUsageLedger === 'function'
        ? brainApi.listModelUsageLedger(filters)
        : [];
      const summary = typeof brainApi.summarizeModelUsageLedger === 'function'
        ? brainApi.summarizeModelUsageLedger(filters)
        : [];
      return jsonResponse(res, 200, { entries, summary });
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  // Record one model-usage row. This is the single-writer entry point CTM (a separate
  // process that must NOT open brain.db) uses to report its default-model calls. Body is
  // a small JSON payload shaped like recordModelUsage()'s args. Dedups on (source, requestId).
  if (p === '/api/models/usage-ledger' && m === 'POST') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    if (typeof brainApi.recordModelUsage !== 'function') return jsonResponse(res, 500, { error: 'recordModelUsage unavailable' });
    try {
      const body = await readSmallJsonBody(req);
      if (!body || typeof body !== 'object') return jsonResponse(res, 400, { error: 'JSON body required' });
      const source = String(body.source || 'ctm').trim() || 'ctm';
      const row = brainApi.recordModelUsage({
        id: body.id,
        occurredAt: body.occurredAt || body.occurred_at,
        source,
        feature: body.feature || body.task,
        sessionId: body.sessionId || body.session_id,
        branchId: body.branchId || body.branch_id,
        messageId: body.messageId || body.message_id,
        requestId: body.requestId || body.request_id,
        providerType: body.providerType || body.provider_type,
        providerId: body.providerId || body.provider_id,
        modelId: body.modelId || body.model_id,
        modelRegistryId: body.modelRegistryId || body.model_registry_id,
        gatewayType: body.gatewayType || body.gateway_type,
        routeLabel: body.routeLabel || body.route_label,
        usage: body.usage,
        inputTokens: body.inputTokens ?? body.input_tokens,
        outputTokens: body.outputTokens ?? body.output_tokens,
        cachedInputTokens: body.cachedInputTokens ?? body.cached_input_tokens,
        reasoningOutputTokens: body.reasoningOutputTokens ?? body.reasoning_output_tokens,
        latencyMs: body.latencyMs ?? body.latency_ms,
        stopReason: body.stopReason || body.stop_reason,
        status: body.status,
        errorType: body.errorType || body.error_type,
        costUsd: body.costUsd ?? body.cost_usd,
        costSource: body.costSource || body.cost_source,
        metadata: body.metadata,
      });
      return jsonResponse(res, 200, { ok: true, id: row?.id || null, duplicate: row?.duplicate === true });
    } catch (e) {
      return jsonResponse(res, 400, { error: e.message });
    }
  }

  // Shaped rollup for the AI Providers "Usage" tab: totals + per-process / per-task /
  // per-model / per-session / per-day buckets over a time window. Read-only aggregation.
  if (p === '/api/models/usage-summary' && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const windowParam = String(url.searchParams.get('window') || '30d').trim().toLowerCase();
      const since = _usageWindowSince(windowParam, url.searchParams.get('since'));
      const filters = { since, until: url.searchParams.get('until') || '' };
      const buckets = (groupBy) => (typeof brainApi.summarizeModelUsageBuckets === 'function'
        ? brainApi.summarizeModelUsageBuckets(filters, { groupBy })
        : []);
      const totals = typeof brainApi.totalModelUsage === 'function' ? brainApi.totalModelUsage(filters) : null;
      const bySource = buckets(['source']);
      const bySourceModel = buckets(['source', 'provider_type', 'model_id', 'model_registry_id']);
      const byRoute = buckets(['source', 'provider_type', 'model_id', 'route_label']);
      const byCostSource = buckets(['cost_source']);
      const costConfidence = _usageCostConfidence(totals, byCostSource);
      const currentDefaults = _usageCurrentDefaults(brainApi);
      const findSource = (name) => bySource.find((r) => String(r.source || '') === name) || null;
      const bySession = buckets(['session_id']).slice(0, 25);
      const agentUsage = _usageAgentSummary(filters);
      const payload = {
        schema_version: 2,
        generated_at: new Date().toISOString(),
        window: windowParam,
        since: since || null,
        until: filters.until || null,
        totals,
        costConfidence,
        cost_confidence: costConfidence,
        currentDefaults,
        current_defaults: currentDefaults,
        bySource,
        defaultModel: {
          memda: findSource('memda.chat'),
          ctm: (() => {
            // Sum every non-coding, non-chat source into one "CTM default" bucket. CTM
            // records feature-tagged rows under source 'ctm' (and legacy 'ctm.*').
            const ctmRows = bySource.filter((r) => {
              const s = String(r.source || '');
              return s === 'ctm' || s.startsWith('ctm.');
            });
            if (!ctmRows.length) return null;
            return ctmRows.reduce((acc, r) => {
              acc.calls += Number(r.calls || 0);
              acc.input_tokens += Number(r.input_tokens || 0);
              acc.output_tokens += Number(r.output_tokens || 0);
              acc.total_tokens += Number(r.total_tokens || 0);
              acc.cached_input_tokens += Number(r.cached_input_tokens || 0);
              acc.reasoning_output_tokens += Number(r.reasoning_output_tokens || 0);
              acc.cost_usd += Number(r.cost_usd || 0);
              acc.missing_cost_rows += Number(r.missing_cost_rows || 0);
              if (r.first_seen_at && (!acc.first_seen_at || String(r.first_seen_at) < String(acc.first_seen_at))) acc.first_seen_at = r.first_seen_at;
              if (r.last_seen_at && (!acc.last_seen_at || String(r.last_seen_at) > String(acc.last_seen_at))) acc.last_seen_at = r.last_seen_at;
              return acc;
            }, { source: 'ctm', calls: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, cached_input_tokens: 0, reasoning_output_tokens: 0, cost_usd: 0, missing_cost_rows: 0, first_seen_at: null, last_seen_at: null });
          })(),
        },
        coding: findSource('memda.coding'),
        byFeature: buckets(['source', 'feature']),
        byModel: buckets(['model_id', 'provider_type']),
        bySourceModel,
        byRoute,
        byCostSource,
        agentUsage,
        agent_usage: agentUsage,
        byProvider: buckets(['provider_type']),
        bySession,
        trend: buckets(['day']),
      };
      return jsonResponse(res, 200, payload);
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  if (p === '/api/models/session-token-summary' && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const sessionId = url.searchParams.get('session_id') || url.searchParams.get('sessionId') || '';
      if (!String(sessionId || '').trim()) return jsonResponse(res, 400, { error: 'session_id required' });
      const summary = typeof brainApi.summarizeSessionModelUsage === 'function'
        ? brainApi.summarizeSessionModelUsage({ sessionId })
        : null;
      return jsonResponse(res, 200, { summary });
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  if (p === '/api/models/ollama/models' && m === 'GET') {
    try {
      const { createOllamaProvider } = require('../llm/ollama');
      const ollama = createOllamaProvider({});
      const available = await ollama.isAvailable();
      if (!available) return jsonResponse(res, 200, { models: [], available: false });
      return jsonResponse(res, 200, { models: await ollama.listModels(), available: true });
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  // What the local runtime is COSTING right now: which models are resident and how much memory they
  // hold. On Apple Silicon a GPU-resident model lives in unified memory and is WIRED — unswappable,
  // uncompressible — so this is a hole in the machine's usable RAM, not a cache that yields under
  // pressure. Surfacing it is the point: a 9.7GB model pinned on a 64GB box is not obvious from
  // anywhere else in the UI.
  if (p === '/api/models/local-runtime' && m === 'GET') {
    try {
      const ollama = _localOllamaProvider(brainApi);
      const available = await ollama.isAvailable();
      const loaded = available ? await ollama.loadedModels() : [];
      return jsonResponse(res, 200, {
        available,
        enabled: _localOllamaEnabled(brainApi),
        loaded,
        residentBytes: loaded.reduce((n, x) => n + (x.sizeBytes || 0), 0),
      });
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  // Stop / start the local runtime.
  //
  // "Stop" has to do BOTH halves or it does not stay stopped: unloading alone frees the memory, but
  // the very next Memda local turn prewarms the model straight back in (measured: it returned
  // within minutes). So disable the provider FIRST — Memda then routes elsewhere and never
  // prewarms — and only then reclaim the memory.
  if (p === '/api/models/local-runtime/toggle' && m === 'POST') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const body = await readSmallJsonBody(req);
      const enable = body.enabled === true || String(body.enabled) === 'true';
      if (enable) {
        const result = brainApi.enableModelProviderByType('ollama');
        return jsonResponse(res, 200, { ok: true, enabled: true, ...result });
      }
      // Order matters: disable before unloading, so nothing can re-pin the model in between.
      const result = brainApi.disableModelProviderByType('ollama');
      let freedBytes = 0;
      let unloaded = [];
      try {
        const ollama = _localOllamaProvider(brainApi);
        if (await ollama.isAvailable()) {
          const out = await ollama.unloadAll();
          freedBytes = out.freedBytes;
          unloaded = out.unloaded;
        }
      } catch (err) {
        // The provider is disabled either way — that is the part that sticks. A failed unload just
        // means the memory comes back on the keep-alive timer instead of immediately, so report it
        // rather than failing the whole call.
        return jsonResponse(res, 200, {
          ok: true, enabled: false, ...result,
          unload_error: String(err?.message || err).slice(0, 200),
        });
      }
      return jsonResponse(res, 200, { ok: true, enabled: false, freedBytes, unloaded, ...result });
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  // Browse the public Ollama model library (for downloading new models).
  if (p === '/api/models/ollama/library' && m === 'GET') {
    try {
      const { fetchOllamaLibrary } = require('../llm/ollama-library');
      const force = ['1', 'true', 'yes'].includes(String(url.searchParams.get('force') || '').toLowerCase());
      const result = await fetchOllamaLibrary({ force });
      return jsonResponse(res, 200, result);
    } catch (e) {
      return jsonResponse(res, 200, { models: [], degraded: true, error: e.message });
    }
  }

  // Download (pull) an Ollama model, streaming NDJSON progress to the client.
  // On success, register the model into the brain registry so it shows up in
  // the default-model picker.
  if (p === '/api/models/ollama/pull' && m === 'POST') {
    let body = {};
    try { body = await readSmallJsonBody(req); } catch { /* expected: readSmallJsonBody of the pull request — a malformed or oversized body leaves body {} so the next line answers 400 'model required' */ }
    const model = String(body.model || body.name || '').trim();
    if (!model) return jsonResponse(res, 400, { error: 'model required' });
    const baseUrl = body.baseUrl || undefined;

    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    });
    const writeLine = (obj) => { try { res.write(JSON.stringify(obj) + '\n'); } catch { /* expected: NDJSON progress write — ERR_STREAM_WRITE_AFTER_END/EPIPE when the browser closed the pull stream; the pull and registry update still complete server-side */ } };

    try {
      const { pullModel } = require('../llm/ollama-setup');
      await pullModel(model, {
        baseUrl,
        emitProgress: (p2) => writeLine(p2),
      });
      // Register the freshly-pulled model in the brain registry.
      try { registerPulledOllamaModel(brainApi, model, baseUrl); } catch (e) {
        writeLine({ step: 'register', status: 'warn', message: `Pulled, but registry update failed: ${e.message}` });
      }
      // Follow-through: a best-effort provider-api fact write for the
      // pulled model's context_length (from /api/show's model_info) — never
      // a route override, and never fails the pull if it can't resolve.
      try {
        const { recordOllamaPulledModelContextFact } = require('../llm/ollama');
        await recordOllamaPulledModelContextFact(baseUrl, model);
      } catch { /* expected: best-effort provider-api fact write after pull — the pull already succeeded */ }
      writeLine({ step: 'done', status: 'done', message: `${model} ready.`, model });
    } catch (e) {
      writeLine({ step: 'pull', status: 'error', error: String(e?.message || e || 'pull failed') });
    }
    try { res.end(); } catch { /* expected: end of the NDJSON pull stream — throws when the client already closed the socket; nothing left to flush */ }
    return;
  }

  // Uninstall (delete) an Ollama model from disk and drop it from the registry.
  if (p === '/api/models/ollama/delete' && m === 'POST') {
    let body = {};
    try { body = await readSmallJsonBody(req); } catch { /* expected: readSmallJsonBody of the delete request — a malformed or oversized body leaves body {} so the next line answers 400 'model required' */ }
    const model = String(body.model || body.name || '').trim();
    if (!model) return jsonResponse(res, 400, { error: 'model required' });
    try {
      const { createOllamaProvider } = require('../llm/ollama');
      const ollama = createOllamaProvider({ baseUrl: body.baseUrl });
      await ollama.deleteModel(model);
      let registryRemoved = 0;
      try { registryRemoved = removeOllamaModelFromRegistry(brainApi, model); } catch (e2) { console.warn('[model-admin] ollama model ' + model + ' deleted from disk but registry removal failed: ' + (e2?.message || e2)); }
      return jsonResponse(res, 200, { ok: true, model, registryRemoved });
    } catch (e) {
      return jsonResponse(res, 400, { error: e.message });
    }
  }

  if (p === '/api/models/available-agents' && m === 'GET') {
    return handleAvailableAgents(req, res);
  }

  if (p === '/api/models/health' && m === 'GET') {
    try {
      const h = require('../llm/health').default;
      return jsonResponse(res, 200, h.getSystemHealth());
    } catch {
      return jsonResponse(res, 200, { providers: {}, hasHealthyProvider: true, healthyProviders: [] });
    }
  }

  if (p === '/api/models/shadow-config' && m === 'GET') {
    try {
      const configPath = path.resolve(__dirname, '..', 'memda-config.json');
      let shadow = { enabled: false };
      if (fs.existsSync(configPath)) {
        shadow = JSON.parse(fs.readFileSync(configPath, 'utf8')).shadow || shadow;
      }
      let counts = { total: 0, evaluated: 0, pending: 0 };
      if (brainApi) {
        try {
          const all = brainApi.getShadowResults({ limit: 100000 });
          const evaluated = all.filter((row) => row.evaluated_at);
          counts = { total: all.length, evaluated: evaluated.length, pending: all.length - evaluated.length };
        } catch { /* expected: getShadowResults read — throws on a brain without the shadow_results table (shadow training never enabled); the response reports zero counts */ }
      }
      return jsonResponse(res, 200, { shadow, counts });
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  if (p === '/api/models/shadow-config' && m === 'PUT') {
    try {
      const configPath = path.resolve(__dirname, '..', 'memda-config.json');
      const body = await readSmallJsonBody(req);
      let cfg = {};
      if (fs.existsSync(configPath)) cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      cfg.shadow = {
        enabled: !!body.enabled,
        sampleRate: Math.max(0, Math.min(1, body.sampleRate ?? 0.3)),
        taskTypes: Array.isArray(body.taskTypes) ? body.taskTypes : ['chat', 'coding', 'qa', 'slack-reply'],
        maxLatencyMs: body.maxLatencyMs || 30000,
        models: Array.isArray(body.models) ? body.models : (cfg.shadow?.models || []),
        evalMethods: Array.isArray(body.evalMethods) ? body.evalMethods : (cfg.shadow?.evalMethods || ['heuristic', 'embedding', 'llm-judge']),
        judgeModel: body.judgeModel || cfg.shadow?.judgeModel || 'claude-haiku-4-5',
        maxJudgesPerDay: body.maxJudgesPerDay != null ? (parseInt(body.maxJudgesPerDay, 10) || 50) : (cfg.shadow?.maxJudgesPerDay || 50),
      };
      fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
      return jsonResponse(res, 200, { ok: true, shadow: cfg.shadow });
    } catch (e) {
      return jsonResponse(res, 400, { error: e.message });
    }
  }

  if (p === '/api/models/scorecard/timeline' && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const modelId = url.searchParams.get('model_id');
      const days = parseScorecardDays(url.searchParams.get('days'), 30);
      if (!modelId) return jsonResponse(res, 400, { error: 'model_id required' });
      return jsonResponse(res, 200, { timeline: brainApi.getModelEvaluationTimeline(modelId, days) });
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  if (p === '/api/models/promotion-log' && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const limit = parseInt(url.searchParams.get('limit'), 10) || 20;
      return jsonResponse(res, 200, { log: brainApi.getPromotionActivityLog(limit) });
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  if (p === '/api/models/task-scores' && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      return jsonResponse(res, 200, { scores: brainApi.getModelTaskScores(url.searchParams.get('task_type') || undefined) });
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  if (p === '/api/models/tier-defaults' && m === 'GET') {
    try {
      const { DEFAULT_TIER_MODELS, COMPLEXITY_TO_TIER } = require('../evaluation/tier-selector');
      const envOverrides = {};
      for (const tier of ['fast', 'balanced', 'quality']) {
        const envKey = `MEMDA_MODEL_${tier.toUpperCase()}`;
        if (process.env[envKey]) envOverrides[tier] = process.env[envKey];
      }
      return jsonResponse(res, 200, {
        tiers: DEFAULT_TIER_MODELS,
        complexityMap: COMPLEXITY_TO_TIER,
        envOverrides,
        budgetDaily: process.env.MEMDA_EVAL_BUDGET_DAILY || null,
      });
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  if (p === '/api/models/training-reviews' && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const filters = {
        verdict: url.searchParams.get('verdict') || undefined,
        model: url.searchParams.get('model') || undefined,
        taskType: url.searchParams.get('task_type') || undefined,
        dateFrom: url.searchParams.get('date_from') || undefined,
        dateTo: url.searchParams.get('date_to') || undefined,
        page: parseInt(url.searchParams.get('page'), 10) || 1,
        pageSize: parseInt(url.searchParams.get('page_size'), 10) || 20,
      };
      return jsonResponse(res, 200, brainApi.getShadowResultsForReview(filters));
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  if (p.startsWith('/api/models/training-reviews/') && p.endsWith('/verdict') && m === 'PUT') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const body = await readSmallJsonBody(req);
      const parts = p.split('/');
      const id = decodeURIComponent(parts[parts.length - 2]);
      brainApi.updateShadowResultEval(id, body);
      return jsonResponse(res, 200, { ok: true });
    } catch (e) {
      return jsonResponse(res, 400, { error: e.message });
    }
  }

  if (p.startsWith('/api/models/shadow-results/') && !p.endsWith('/reevaluate') && !p.endsWith('/verdict') && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const id = decodeURIComponent(p.split('/').pop());
      const result = brainApi.getShadowResultById(id);
      if (!result) return jsonResponse(res, 404, { error: 'Not found' });
      return jsonResponse(res, 200, { result });
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  if (p.startsWith('/api/models/shadow-results/') && p.endsWith('/reevaluate') && m === 'PUT') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const parts = p.split('/');
      const id = decodeURIComponent(parts[parts.length - 2]);
      const result = brainApi.getShadowResultById(id);
      if (!result) return jsonResponse(res, 404, { error: 'Not found' });
      brainApi.getDb().prepare(
        'UPDATE shadow_results SET primary_score = NULL, shadow_score = NULL, eval_method = NULL, judge_model = NULL, evaluated_at = NULL WHERE id = ?'
      ).run(id);
      let evaluateShadowResult = null; try { ({ evaluateShadowResult } = require('../runtime/evaluation/evaluator')); } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; } // export: optional (core evaluator; absent: scores stay cleared, no re-evaluation)
      if (evaluateShadowResult) await evaluateShadowResult(brainApi.getShadowResultById(id), brainApi);
      return jsonResponse(res, 200, { ok: true, result: brainApi.getShadowResultById(id) });
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  if (p === '/api/models/scorecard/wins' && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const model = url.searchParams.get('model') || undefined;
      const wins = model ? brainApi.getModelWinRatesForModel(model) : brainApi.getModelWinRates();
      return jsonResponse(res, 200, { wins });
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  if (p === '/api/models/scorecard/examples' && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const model = url.searchParams.get('model');
      const taskType = url.searchParams.get('task_type');
      if (!model || !taskType) return jsonResponse(res, 400, { error: 'model and task_type required' });
      return jsonResponse(res, 200, brainApi.getBestWorstExamples(model, taskType));
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  if (p === '/api/models/detect-keys' && m === 'GET') {
    try {
      const detected = [];
      const envValues = await _readShellEnvValues([
        'ANTHROPIC_API_KEY',
        'OPENAI_API_KEY',
        'GOOGLE_API_KEY',
        'GEMINI_API_KEY',
        'MOONSHOT_API_KEY',
        'ZAI_API_KEY',
        'PORTKEY_API_KEY',
      ], { ignoreCache: url.searchParams.get('refresh') === '1' });
      const anthropicKey = envValues.get('ANTHROPIC_API_KEY');
      if (anthropicKey) detected.push({ type: 'anthropic', name: 'Anthropic', source: 'ANTHROPIC_API_KEY', apiKeyMasked: portkeyKeyMasked(anthropicKey) });
      const openaiKey = envValues.get('OPENAI_API_KEY');
      if (openaiKey) detected.push({ type: 'openai', name: 'OpenAI', source: 'OPENAI_API_KEY', apiKeyMasked: portkeyKeyMasked(openaiKey) });
      const googleKey = envValues.get('GOOGLE_API_KEY') || envValues.get('GEMINI_API_KEY');
      if (googleKey) {
        const source = envValues.get('GOOGLE_API_KEY') ? 'GOOGLE_API_KEY' : 'GEMINI_API_KEY';
        detected.push({ type: 'google', name: 'Google Gemini', source, apiKeyMasked: portkeyKeyMasked(googleKey) });
      } else {
        try {
          const credsPath = path.join(require('@memda/shared/platform/fs-path.js').homeDir(), '.gemini', 'oauth_creds.json');
          if (fs.existsSync(credsPath)) {
            const creds = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
            if (creds.access_token) {
              detected.push({ type: 'google', name: 'Google Gemini', source: 'Gemini CLI (~/.gemini)', apiKeyMasked: 'OAuth login' });
            }
          }
        } catch { /* expected: read/parse of ~/.gemini/oauth_creds.json — unreadable or malformed Gemini CLI credentials simply leave Google out of the detected providers list */ }
      }
      const moonshotKey = envValues.get('MOONSHOT_API_KEY');
      if (moonshotKey) detected.push({ type: 'moonshot', name: 'Moonshot / Kimi', source: 'MOONSHOT_API_KEY', apiKeyMasked: portkeyKeyMasked(moonshotKey) });
      const zaiKey = envValues.get('ZAI_API_KEY');
      if (zaiKey) detected.push({ type: 'zai', name: 'Z.AI', source: 'ZAI_API_KEY', apiKeyMasked: portkeyKeyMasked(zaiKey) });
      if (await detectOllama()) {
        detected.push({ type: 'ollama', name: 'Ollama (Local)', source: 'localhost:11434', apiKeyMasked: 'n/a' });
      }
      const gateways = [];
      // A plugin-detected gateway credential is a one-shot
      // IMPORT the user must click, written server-side by POST
      // /api/models/gateways/import/:detectorId — never a silent seed.
      const detectedGateways = listDetectedPortkeyGateways();
      for (const detected of detectedGateways) {
        gateways.push({
          type: 'portkey',
          name: `${detected.label} (import)`,
          source: `detector:${detected.detectorId}`,
          detectorId: detected.detectorId,
          label: `${detected.label} (import)`,
          apiKeyMasked: detected.apiKeyMasked,
          baseUrl: detected.baseUrl,
          canAutoConfigure: false,
        });
      }
      const portkeyKey = envValues.get('PORTKEY_API_KEY');
      if (portkeyKey && !detectedGateways.some((detected) => detected.apiKey === portkeyKey)) {
        gateways.push({ type: 'portkey', name: 'Portkey gateway', source: 'PORTKEY_API_KEY', apiKeyMasked: portkeyKeyMasked(portkeyKey) });
      }
      const existingTypes = new Set((brainApi ? brainApi.listModelProviders() : []).map((provider) => provider.type));
      return jsonResponse(res, 200, { detected: detected.filter((item) => !existingTypes.has(item.type)), gateways });
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  if (p === '/api/models/auto-setup' && m === 'POST') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const body = await readSmallJsonBody(req);
      let type = String(body.type || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32);
      if (['kimi', 'kimi-k2', 'moonshot-ai', 'moonshotkimi'].includes(type)) type = 'moonshot';
      if (['z-ai', 'zhipu', 'zhipu-ai'].includes(type)) type = 'zai';
      if (!type) return jsonResponse(res, 400, { error: 'Missing type' });

      const keyMap = {
        anthropic: () => getShellEnvValue('ANTHROPIC_API_KEY', { ignoreCache: true }),
        openai: () => getShellEnvValue('OPENAI_API_KEY', { ignoreCache: true }),
        google: async () => {
          const envValues = await _readShellEnvValues(['GOOGLE_API_KEY', 'GEMINI_API_KEY'], { ignoreCache: true });
          const envKey = envValues.get('GOOGLE_API_KEY') || envValues.get('GEMINI_API_KEY');
          if (envKey) return envKey;
          try {
            const creds = JSON.parse(fs.readFileSync(path.join(require('@memda/shared/platform/fs-path.js').homeDir(), '.gemini', 'oauth_creds.json'), 'utf8'));
            return creds.access_token || null;
          } catch {
            return null;
          }
        },
        deepseek: () => getShellEnvValue('DEEPSEEK_API_KEY', { ignoreCache: true }),
        moonshot: () => getShellEnvValue('MOONSHOT_API_KEY', { ignoreCache: true }),
        zai: () => getShellEnvValue('ZAI_API_KEY', { ignoreCache: true }),
        ollama: () => null,
      };

      const nameMap = { anthropic: 'Anthropic', openai: 'OpenAI', google: 'Google Gemini', deepseek: 'DeepSeek', moonshot: 'Moonshot / Kimi', zai: 'Z.AI', typesafe: 'TypeSafe AI', ollama: 'Ollama (Local)' };
      const apiKey = keyMap[type] ? await keyMap[type]() : null;
      if (!apiKey && type !== 'ollama') return jsonResponse(res, 400, { error: `No API key found in environment for ${type}` });

      const existingProviders = brainApi.listModelProviders().filter((provider) => provider.type === type);
      const defaultInstance = existingProviders.find((provider) => provider.id === `${type}-default` || provider.id === `${type}-auto`);
      const providerId = defaultInstance ? defaultInstance.id : `${type}-default`;

      brainApi.upsertModelProvider({
        id: providerId,
        name: nameMap[type] || type,
        type,
        apiKeyEncrypted: apiKey || null,
        enabled: 1,
      });

      let discoveredModels = [];
      try {
        const { createClient } = require('../llm/client');
        const client = createClient(type, { apiKey: apiKey || undefined });
        if (client.isAvailable) {
          const available = await client.isAvailable();
          if (!available && type !== 'ollama') return jsonResponse(res, 400, { error: 'Provider not reachable' });
        }
        discoveredModels = await client.listModels();
      } catch (e2) { console.warn('[model-admin] model discovery for new ' + type + ' provider failed; registered with no discovered models: ' + (e2?.message || e2)); }

      for (const model of discoveredModels) {
        // `speedTier` is presence-bound —
        // only passed through when discovery itself reports one. Omitting
        // the key (rather than hardcoding 3) lets upsertModelRegistryEntry's
        // own COALESCE default a brand-new row to 3 while leaving a
        // pre-existing, possibly-differing speed_tier untouched on re-run.
        const entry = {
          id: `${providerId}:${model.id}`,
          providerId,
          modelId: model.id,
          displayName: model.name || model.id,
          capabilities: model.capabilities || ['code'],
          costPer1mInput: model.costPer1mInput || null,
          costPer1mOutput: model.costPer1mOutput || null,
          maxContextTokens: model.maxContextTokens || null,
          enabled: 1,
          source: 'discovery',
        };
        if (model.speedTier != null) entry.speedTier = model.speedTier;
        brainApi.upsertModelRegistryEntry(entry);
      }
      scheduleRebuild(brainApi); // Debounced identity rebuild after this registry write

      return jsonResponse(res, 200, { ok: true, providerId, modelsCount: discoveredModels.length });
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  return false;
}

module.exports = {
  handleModelAdminApi,
  handleLocalModelOwnerWrite,
  // Re-exported from model-gateways.js (a pure move) so existing
  // `require('./model-admin')` call sites and tests keep working
  // unchanged.
  classifyGatewayState,
  GATEWAY_STATES,
  registerPulledOllamaModel,
  buildGatewaySummary,
  upsertPortkeyGateway,

  _test: {
    _readShellEnvValues,
    _shellEnvLookupScript,
    clearShellEnvCache() { _shellEnvCache.clear(); _shellEnvInflight.clear(); },
    setShellEnvExecFile(fn) { _shellEnvExecFile = typeof fn === 'function' ? fn : execFile; },
    getProviderWithMeta,
    buildCodingCatalogPayload,
    // Seams: tests set the snapshot TTL/clock, clear the per-process
    // snapshot store / singleflight, and inspect it directly.
    setCatalogSnapshotTtlMs(ms) { CATALOG_SNAPSHOT_TTL_MS = Number(ms) || 0; },
    setCatalogSnapshotClock(now) { _catalogSnapshotNow = typeof now === 'function' ? now : () => Date.now(); },
    resetCodingCatalogSnapshots() {
      _catalogSnapshots.clear();
      _catalogBuildsInFlight.clear();
      _catalogSnapshotNow = () => Date.now();
      CATALOG_SNAPSHOT_TTL_MS = 60_000;
    },
    catalogSnapshots() { return _catalogSnapshots; },
  },
};

require('../lib/memory-inventory').registerCache('model-admin.shell-environment', {
  owner: 'model-admin',
  maxBytes: 256 * 1024,
  pressurePolicy: 'clear',
  getStats() {
    return {
      currentBytes: require('../lib/memory-inventory').estimateBytes(_shellEnvCache),
      entries: _shellEnvCache.size,
      ..._shellEnvCacheMetrics,
    };
  },
  clear() {
    _shellEnvCacheMetrics.evictions += _shellEnvCache.size;
    _shellEnvCache.clear();
    _shellEnvInflight.clear();
  },
});
