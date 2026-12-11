'use strict';

// background-llm.js is now
// a THIN CLIENT. Every background LLM completion in the CTM stack is served
// by Memda through getDefaultClient() (packages/agent/http/background-completion-api.js),
// which carries the SAME effective route, fallback chain, circuit breakers,
// recovery probes, task overrides, and Portkey resolution the AI Routing panel
// governs. CTM builds NO provider clients of its own except the narrow
// last-ditch branch below.
//
// DELETED (not deprecated): resolveBackgroundLlmSelection
// and its provider/auth/tier machinery, getStoredProviderRow, providerRuntimeState,
// getMemdaDefaultSelection/fetchMemdaStatusDefaults, MODEL_TIER_ENV, and the
// `require('packages/agent/llm/client')` that used to build cloud clients directly. The
// endpoint resolves task pins, tier fallback, and provider credentials itself —
// CTM no longer needs (or is allowed) to know any of that.

const memdaClient = require('./memda-client');
const { strFlag } = require('./env-flags');

let _usageReporter = null;
try { _usageReporter = require('./ctm-usage-report'); } catch { /* expected: usage reporting is best-effort only */ }

const BACKGROUND_COMPLETION_PATH = '/api/memda/background/completion';
const VALID_TIERS = new Set(['fast', 'balanced', 'quality']);
const DEFAULT_MAX_TOKENS = 2048; // CTM's historical default (the endpoint's own default is 512 when omitted)
const DEFAULT_TIMEOUT_MS = 60000; // CTM's historical default
const DEFAULT_LAST_DITCH_MODEL = 'gemma4:e4b';
const DEFAULT_LAST_DITCH_KEEP_ALIVE = '2m';
const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434';

// Route a flag read through lib/env-flags.js (the canonical parser) whenever the
// caller is using the real process env; a caller-injected fixture env (tests only)
// is read directly since it is by definition not process.env. This keeps
// background-llm.js off the flag-read-lint's raw-`process.env.CTM_*`/`MEMDA_*`
// radar without losing the DI tests need to inject a fixture env deterministically.
function _flag(env, name, dflt) {
  if (env && env !== process.env) {
    const raw = env[name];
    return raw === undefined || raw === null || raw === '' ? dflt : String(raw);
  }
  return strFlag(name, dflt);
}

// Route stats: module-level, process-lifetime counters per
// feature. Surfaced via getBackgroundLlmRouteStats() into perf-summary's
// backgroundLlm.alwaysLastDitch block (see lib/perf-summary.js).
const _routeStats = new Map(); // feature -> { viaMemda, lastDitch, lastDitchStreak, streakSince, lastMemdaError, memdaErrors, lastMemdaErrorAt }

function _statsFor(feature) {
  const key = feature || 'background';
  let entry = _routeStats.get(key);
  if (!entry) {
    entry = {
      viaMemda: 0,
      lastDitch: 0,
      lastDitchStreak: 0,
      streakSince: null,
      lastMemdaError: null,
      memdaErrors: 0,
      lastMemdaErrorAt: null,
    };
    _routeStats.set(key, entry);
  }
  return entry;
}

function _recordMemdaSuccess(feature) {
  const entry = _statsFor(feature);
  entry.viaMemda += 1;
  // A success via the routing authority resets the streak — the gauge tracks
  // CONSECUTIVE last-ditch hops, not a lifetime ratio. memdaErrors/lastMemdaError
  // are HISTORY, not a streak — a later success does not clear them.
  entry.lastDitchStreak = 0;
  entry.streakSince = null;
}

function _recordLastDitch(feature, transportErr) {
  const entry = _statsFor(feature);
  entry.lastDitch += 1;
  entry.lastDitchStreak += 1;
  if (!entry.streakSince) entry.streakSince = Date.now();
  entry.lastMemdaError = transportErr ? String(transportErr.message || transportErr).slice(0, 300) : entry.lastMemdaError;
}

// (residual-memory-pressure follow-up): records a Memda
// call failure that did NOT take the last-ditch hop — either a non-2xx/
// malformed response from the endpoint (e.g. a 502 providerChainExhausted,
// a decision the routing authority already made) or a transport failure the
// user's break-glass has disabled hopping on. A failure of this
// exact shape (a provider 403 that never hopped) recorded NOTHING
// and was invisible in perf-summary until a manual diagnostic POST. This is
// surfacing ONLY — it never changes what is thrown or any routing behavior.
function _recordMemdaFailure(feature, err) {
  const entry = _statsFor(feature);
  entry.memdaErrors += 1;
  entry.lastMemdaError = err ? String(err.message || err).slice(0, 300) : entry.lastMemdaError;
  entry.lastMemdaErrorAt = new Date().toISOString();
}

function getBackgroundLlmRouteStats() {
  const features = {};
  for (const [feature, entry] of _routeStats.entries()) features[feature] = { ...entry };
  return { features };
}

// Test-only reset (mirrors _resetMemdaDefaultsCache's former role).
function _resetBackgroundLlmRouteStats() {
  _routeStats.clear();
}

// KEPT — callers' shape contract ("KEPT"). Unchanged.
function extractBackgroundLlmText(response) {
  const content = response?.content ?? response?.text ?? '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (!part) return '';
      if (typeof part === 'string') return part;
      return part.text || part.content || '';
    }).filter(Boolean).join('\n');
  }
  return '';
}

function _toMessages(prompt) {
  if (Array.isArray(prompt)) return prompt;
  return [{ role: 'user', content: String(prompt ?? '') }];
}

// The user's break-glass ("What does NOT change"): any value other
// than '0'/'none'/'off' keeps the last-ditch hop enabled. The historical
// provider-name values ('ollama', etc.) still mean "enabled" — the hop is always
// direct ollama now, so the SETTING'S name is legacy but its on/off semantics are
// preserved for the user's existing config.
//
// The last-ditch
// summary model is pinned by CTM_BACKGROUND_LLM_FALLBACK_MODEL (optional, no
// default; read in lib/session-stream.js _tryOllamaSummary). When set it must
// equal an installed Ollama tag or match its '<value>:' prefix; when unset, only
// the small-model preference list is eligible — an arbitrary installed model
// (e.g. a 24B) is never auto-selected.
function _lastDitchEnabled(env) {
  const raw = _flag(env, 'CTM_BACKGROUND_LLM_FALLBACK_PROVIDER', 'ollama').trim().toLowerCase();
  return !!raw && raw !== '0' && raw !== 'none' && raw !== 'off';
}

// Review fix: the
// last-ditch hop is an automatic provider choice — it may only fire when
// Memda's OWN stored fallback list actually carries an Ollama route. There is
// no "no authority" exemption (only explicit pins bypass the list, and
// this is never on an explicit-pin path), so there is no default-allow here.
// LAST-KNOWN READING, no expiry for the decision: once a reading exists it is
// used until superseded by a newer one — a refresh is attempted
// opportunistically at most every 30s (fire-and-forget, never blocks a
// decision). With NO reading at all yet, the decision awaits exactly ONE
// bounded fetch (<=1500ms) before deciding; a failed/timed-out fetch or a
// reading with no Ollama route both mean no hop, and the call fails with the
// original transport error.
const STATUS_REFRESH_THROTTLE_MS = 30000;
const STATUS_FIRST_FETCH_TIMEOUT_MS = 1500;
let _statusCache = { at: 0, fallbackRoutes: null };
let _statusRefreshInFlight = false;
let _lastStatusFetchAttemptAt = 0;

function _fetchStatus(requestJsonFn, timeoutMs) {
  return requestJsonFn('/api/memda/status', { method: 'GET', signal: AbortSignal.timeout(timeoutMs) })
    .then((result) => {
      const routes = Array.isArray(result?.json?.data?.fallback_routes) ? result.json.data.fallback_routes : null;
      if (routes) _statusCache = { at: Date.now(), fallbackRoutes: routes };
      return routes;
    });
}

function _refreshStatusCacheOpportunistically(requestJsonFn) {
  const now = Date.now();
  if (_statusRefreshInFlight || (now - _lastStatusFetchAttemptAt) < STATUS_REFRESH_THROTTLE_MS) return;
  _lastStatusFetchAttemptAt = now;
  _statusRefreshInFlight = true;
  _fetchStatus(requestJsonFn, 3000)
    .catch(() => { /* expected: status endpoint unreachable — the last-known reading stays authoritative */ })
    .finally(() => { _statusRefreshInFlight = false; });
}

// Returns { listed, reason }. `reason` is set only when there is NO reading
// to decide from (that exhaustion is surfaced on the thrown error, never
// silently swallowed).
async function _ollamaRouteListed({ requestJson: requestJsonFn }) {
  if (_statusCache.fallbackRoutes) {
    _refreshStatusCacheOpportunistically(requestJsonFn); // fire-and-forget, throttled to 30s
    return { listed: _statusCache.fallbackRoutes.some((route) => route && route.runtime_type === 'ollama') };
  }
  // No reading at all yet: there is no exemption for this — await ONE bounded
  // fetch before deciding.
  try {
    const routes = await _fetchStatus(requestJsonFn, STATUS_FIRST_FETCH_TIMEOUT_MS);
    if (!Array.isArray(routes)) return { listed: false, reason: 'fallback_list_unreadable' };
    return { listed: routes.some((route) => route && route.runtime_type === 'ollama') };
  } catch (statusErr) {
    return { listed: false, reason: `fallback_list_unreadable: ${statusErr?.code || statusErr?.message || 'status fetch failed'}` }; // REPORT: surfaced on the thrown error by the caller
  }
}

function _boundedNumPredict(maxTokens) {
  const n = Number(maxTokens);
  return Number.isFinite(n) && n > 0 ? Math.min(n, DEFAULT_MAX_TOKENS) : 256;
}

// The narrow last-ditch branch: ONLY reached when the endpoint call failed at
// TRANSPORT level (connect refused/reset/timeout — a memda-client error, not an
// HTTP response the endpoint sent back). A direct hop to local ollama, carrying
// keep_alive so this call does not rent GPU residency it doesn't need.
async function _lastDitchOllama({ env, messages, system, maxTokens, feature, timeoutMs, transportErr }) {
  const baseUrl = (env && env.OLLAMA_BASE_URL) || DEFAULT_OLLAMA_BASE_URL;
  const model = _flag(env, 'CTM_BACKGROUND_LLM_LOCAL_MODEL', DEFAULT_LAST_DITCH_MODEL);
  const keepAlive = _flag(env, 'MEMDA_OLLAMA_BACKGROUND_KEEP_ALIVE', DEFAULT_LAST_DITCH_KEEP_ALIVE);
  const ollamaMessages = system ? [{ role: 'system', content: system }, ...messages] : messages;

  let resp;
  try {
    resp = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: ollamaMessages,
        stream: false,
        keep_alive: keepAlive,
        options: { num_predict: _boundedNumPredict(maxTokens) },
      }),
      signal: AbortSignal.timeout(Math.max(2000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS)),
    });
  } catch (err) {
    transportErr.fallbackError = String(err?.message || err || '');
    throw transportErr;
  }
  if (!resp.ok) {
    transportErr.fallbackError = `ollama last-ditch returned ${resp.status}`;
    throw transportErr;
  }
  const body = await resp.json();
  const text = extractBackgroundLlmText({ content: body?.message?.content })
    .replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

  // REPORT: the endpoint's in-process ledger write never ran for this call (it
  // never reached the endpoint) — this is the one path where CTM's own reporter
  // is the only thing that will ever record this call. Best-effort, never throws.
  if (_usageReporter && (body?.prompt_eval_count != null || body?.eval_count != null)) {
    try {
      _usageReporter.reportModelUsage({
        feature,
        usage: { prompt_eval_count: body.prompt_eval_count, eval_count: body.eval_count },
        provider: 'ollama',
        model: `ollama:${model}`,
        costUsd: 0,
      });
    } catch { /* expected: ledger reporting is best-effort and must not fail the caller */ }
  }

  return {
    text,
    provider: 'ollama',
    model: `ollama:${model}`,
    lastDitch: true,
    fallbackFrom: 'memda-endpoint',
    fallbackReason: 'transport_error',
  };
}

async function callBackgroundLlm(prompt, options = {}) {
  const env = options.env || process.env;
  const feature = options.task || 'background';
  const messages = _toMessages(prompt);
  const tier = VALID_TIERS.has(options.modelTier) ? options.modelTier : 'fast';
  const maxTokens = options.maxTokens || DEFAULT_MAX_TOKENS;
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;

  const body = {
    source: options.source || 'ctm',
    feature,
    taskType: options.taskType || feature,
    tier,
    model: options.model || undefined,
    system: options.system,
    messages,
    maxTokens,
    temperature: options.temperature ?? 0.2,
    timeoutMs,
  };
  if (options.sessionId) body.sessionId = options.sessionId;

  const requestJson = options.requestJson || memdaClient.requestJson;
  // A caller-supplied signal is respected as-is (no extra watchdog layered on
  // top); otherwise a client-side timer bounds the whole hop a little past the
  // endpoint's own internal AbortSignal.timeout(timeoutMs), so a genuinely wedged
  // Memda process still resolves to a transport failure instead of hanging CTM.
  const signal = options.signal || AbortSignal.timeout(timeoutMs + 5000);

  let httpResult;
  try {
    httpResult = await requestJson(BACKGROUND_COMPLETION_PATH, {
      method: 'POST',
      body,
      signal,
    });
  } catch (transportErr) {
    // Transport-level failure (connect refused/reset/timeout) — the last-ditch
    // is eligible. Never on a caller-initiated abort (checked HERE, after the
    // await, so an abort that lands mid-request is honored too — the caller has
    // moved on, a hop would waste a local-model call), and never when the user's
    // break-glass has disabled it.
    const callerAborted = !!(options.signal && options.signal.aborted);
    // A caller may opt out of the local-model hop for
    // this call (`lastDitch: false`) — the title generator does, because a title must come from the
    // owner's stored pick or not at all. Default true, so every existing caller is unchanged.
    const hopEnabled = options.lastDitch !== false && _lastDitchEnabled(env);
    // Only take the hop when Memda's own status (last-known
    // reading, or one bounded fetch if there is none yet) lists an Ollama
    // route — see _ollamaRouteListed.
    const listing = (callerAborted || !hopEnabled) ? { listed: false } : await _ollamaRouteListed({ requestJson });
    if (callerAborted || !hopEnabled || !listing.listed) {
      // This is a non-hop failure path (caller moved on, the user's
      // break-glass disabled the hop, or Memda's own list has no Ollama
      // route) — record it so it isn't invisible.
      if (listing.reason) { // No reading to decide from => no hop, and say so
        transportErr.lastDitchSkipped = listing.reason;
        console.warn(`[background-llm] ${feature}: last-ditch Ollama hop skipped (${listing.reason})`);
      }
      _recordMemdaFailure(feature, transportErr);
      throw transportErr;
    }
    _recordLastDitch(feature, transportErr);
    return _lastDitchOllama({ env, messages, system: options.system, maxTokens, feature, timeoutMs, transportErr });
  }

  const json = httpResult && httpResult.json;
  if (httpResult && httpResult.status === 200 && json && json.ok) {
    _recordMemdaSuccess(feature);
    _refreshStatusCacheOpportunistically(requestJson); // keep the last-known fallback-list reading fresh while Memda is healthy (throttled, fire-and-forget)
    const text = (typeof json.text === 'string' ? json.text : extractBackgroundLlmText(json))
      .replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    return {
      text,
      provider: json.provider || null,
      model: json.provider ? `${json.provider}:${json.model || ''}` : (json.model || ''),
      requestedModel: options.model || undefined,
      modelAdjusted: false,
      usage: json.usage || null,
      latencyMs: json.latencyMs,
      fallbackFrom: json.fallbackFrom || null,
    };
  }

  // A 502 providerChainExhausted (the chain tried and failed) or any other
  // non-2xx/malformed response is a decision the routing authority already
  // made — this path forbids hopping to last-ditch on this branch (only a transport
  // failure earns that hop).
  const err = new Error(
    (json && json.error) || `Memda background completion returned ${httpResult ? httpResult.status : 'no response'}`
  );
  err.providerChainExhausted = !!(json && json.providerChainExhausted);
  err.provider = (json && json.provider) || undefined;
  err.model = (json && json.model) || options.model || undefined;
  // A decision the routing authority already made (no hop earned) —
  // still record it so a chain-exhausted feature isn't invisible.
  _recordMemdaFailure(feature, err);
  throw err;
}

function _resetFallbackRouteStatusCache() {
  _statusCache = { at: 0, fallbackRoutes: null };
  _statusRefreshInFlight = false;
  _lastStatusFetchAttemptAt = 0;
}

// Test-only inspector: lets a test poll (via 0ms ticks, never a literal-delay
// sleep) for the fire-and-forget cache refresh to land,
// instead of racing it with a fixed setTimeout.
function _peekFallbackRouteStatusCache() {
  return _statusCache.fallbackRoutes;
}

module.exports = {
  callBackgroundLlm,
  extractBackgroundLlmText,
  getBackgroundLlmRouteStats,
  _resetBackgroundLlmRouteStats,
  _resetFallbackRouteStatusCache,
  _peekFallbackRouteStatusCache,
};
