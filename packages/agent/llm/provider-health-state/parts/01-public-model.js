'use strict';
const S = require('../state');
const MODEL_CIRCUIT_KV_KEY = 'provider_model_circuit_breakers';
const DEFAULT_MODEL_CIRCUIT_MIN_CALLS = 4;
const DEFAULT_MODEL_CIRCUIT_MIN_FAILURES = 2;
const DEFAULT_MODEL_CIRCUIT_ERROR_RATE = 0.5;
const DEFAULT_MODEL_CIRCUIT_MAX_EVENTS = 200;
const DEFAULT_MODEL_CIRCUIT_FAST_CONSECUTIVE_FAILURES = 3;
const DEFAULT_MODEL_CIRCUIT_RECOVERY_SUCCESSES = 2;



function nowIso() {
  return new Date().toISOString();
}

function canonicalProvider(value) {
  return String(value || '').trim().toLowerCase();
}

function canonicalModel(value) {
  return String(value || '').trim().toLowerCase();
}

// Generic `${identity}:${model}` key builder. `identity` may be a provider TYPE
// (legacy shape, still used when no row identity is available) or a provider
// ROW/route id (e.g. `anthropic-portkey-private-catalog`) — this function doesn't
// care which; callers decide what identity to pass. See updateProviderModelCircuit
// below for the write-side derivation rule and the residual-memory-pressure
// PORTKEY-403 DEBUG note on why type-only keys let one row's failures poison a
// same-type+model sibling row.
function providerModelKey(provider, model) {
  const p = canonicalProvider(provider || 'default');
  const m = canonicalModel(model || 'default');
  return `${p}:${m}`;
}

function providerStatusIssueId(provider, model) {
  const p = encodeURIComponent(canonicalProvider(provider || 'default'));
  const m = encodeURIComponent(canonicalModel(model || 'default'));
  return `provider_status:${p}:${m}`;
}

function parseProviderStatusIssueId(value) {
  const id = String(value || '');
  if (!id.startsWith('provider_status:')) return null;
  const rest = id.slice('provider_status:'.length);
  const firstColon = rest.indexOf(':');
  if (firstColon < 0) return null;
  try {
    return {
      provider: decodeURIComponent(rest.slice(0, firstColon)),
      model: decodeURIComponent(rest.slice(firstColon + 1)),
    };
  } catch {
    return null;
  }
}

function parseStatusMap(brain) {
  if (!brain || typeof brain.getKv !== 'function') return {};
  try {
    const raw = brain.getKv('provider_health_status');
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeStatusMap(brain, statuses) {
  if (!brain || typeof brain.setKv !== 'function') return false;
  brain.setKv('provider_health_status', JSON.stringify(statuses || {}));
  return true;
}

function numberOption(opts, key, envKey, fallback) {
  const direct = opts && Object.prototype.hasOwnProperty.call(opts, key) ? Number(opts[key]) : NaN;
  if (Number.isFinite(direct) && direct >= 0) return direct;
  const fromEnv = Number(process.env[envKey]);
  if (Number.isFinite(fromEnv) && fromEnv >= 0) return fromEnv;
  return fallback;
}

function modelCircuitOptions(opts = {}) {
  return {
    windowMs: numberOption(opts, 'windowMs', 'MEMDA_MODEL_CIRCUIT_WINDOW_MS', S.DEFAULT_MODEL_CIRCUIT_WINDOW_MS),
    probeIntervalMs: numberOption(opts, 'probeIntervalMs', 'MEMDA_MODEL_CIRCUIT_PROBE_INTERVAL_MS', S.DEFAULT_MODEL_CIRCUIT_PROBE_INTERVAL_MS),
    maxProbeIntervalMs: numberOption(opts, 'maxProbeIntervalMs', 'MEMDA_MODEL_CIRCUIT_MAX_PROBE_INTERVAL_MS', S.DEFAULT_MODEL_CIRCUIT_MAX_PROBE_INTERVAL_MS),
    minCalls: Math.max(1, Math.floor(numberOption(opts, 'minCalls', 'MEMDA_MODEL_CIRCUIT_MIN_CALLS', DEFAULT_MODEL_CIRCUIT_MIN_CALLS))),
    minFailures: Math.max(1, Math.floor(numberOption(opts, 'minFailures', 'MEMDA_MODEL_CIRCUIT_MIN_FAILURES', DEFAULT_MODEL_CIRCUIT_MIN_FAILURES))),
    errorRate: Math.min(1, Math.max(0, numberOption(opts, 'errorRate', 'MEMDA_MODEL_CIRCUIT_ERROR_RATE', DEFAULT_MODEL_CIRCUIT_ERROR_RATE))),
    maxEvents: Math.max(5, Math.floor(numberOption(opts, 'maxEvents', 'MEMDA_MODEL_CIRCUIT_MAX_EVENTS', DEFAULT_MODEL_CIRCUIT_MAX_EVENTS))),
    fastConsecutiveFailures: Math.max(1, Math.floor(numberOption(opts, 'fastConsecutiveFailures', 'MEMDA_MODEL_CIRCUIT_FAST_CONSECUTIVE_FAILURES', DEFAULT_MODEL_CIRCUIT_FAST_CONSECUTIVE_FAILURES))),
    fastWindowMs: numberOption(opts, 'fastWindowMs', 'MEMDA_MODEL_CIRCUIT_FAST_WINDOW_MS', S.DEFAULT_MODEL_CIRCUIT_FAST_WINDOW_MS),
    recoverySuccesses: Math.max(1, Math.floor(numberOption(opts, 'recoverySuccesses', 'MEMDA_MODEL_CIRCUIT_RECOVERY_SUCCESSES', DEFAULT_MODEL_CIRCUIT_RECOVERY_SUCCESSES))),
  };
}

function parseCircuitMap(brain) {
  if (!brain || typeof brain.getKv !== 'function') return {};
  try {
    const raw = brain.getKv(MODEL_CIRCUIT_KV_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeCircuitMap(brain, circuits) {
  if (!brain || typeof brain.setKv !== 'function') return false;
  brain.setKv(MODEL_CIRCUIT_KV_KEY, JSON.stringify(circuits || {}));
  return true;
}

function isoFromMs(ms) {
  return new Date(ms).toISOString();
}

function checkedMsFor(status, fallbackMs = Date.now()) {
  const parsed = Date.parse(status?.checked_at || status?.checkedAt || '');
  return Number.isFinite(parsed) ? parsed : fallbackMs;
}

function eventMs(event) {
  const parsed = Date.parse(event?.at || event?.checked_at || '');
  return Number.isFinite(parsed) ? parsed : 0;
}

function errorType(value) {
  return String(value || '').trim().toLowerCase();
}

// Which predicate decided an auth label — 'status' (an HTTP 401)
// or 'prose' (the message matched the credential pattern). Normalised to '' for
// anything else, so a missing / unknown value is always distinguishable from an
// explicit 'prose'.
function authSignal(value) {
  const signal = String(value || '').trim().toLowerCase();
  return signal === 'prose' || signal === 'status' ? signal : '';
}

function shouldTrackCircuitEvent(event) {
  if (!event || event.ok === true) return true;
  const type = errorType(event.error_type);
  if (!type) return true;
  return !S.NON_CIRCUIT_ERROR_TYPES.has(type);
}

// A type in IMMEDIATE_CIRCUIT_ERROR_TYPES opens the pair circuit on ONE
// occurrence, because a configuration-class failure will not fix itself and
// retrying it is pointless.
//
// `auth_error` is back in that set — a status-decided 401 (a bad API
// key) MUST trip immediately, as it did before. The single exemption is a
// PROSE-only match, which is a guess from message text rather than a confirmed
// credential fault, so it is left to the ordinary consecutive-failure /
// error-rate thresholds instead.
//
// Only an EXPLICIT 'prose' exempts. A missing signal (legacy rows written before
// this field existed, or a caller that does not thread it) keeps the immediate
// trip — absence must never silently read as "prose" and re-create the bug this
// exemption exists to prevent.
function isImmediateCircuitFailure(event) {
  if (!event || event.ok === true) return false;
  const type = errorType(event.error_type);
  if (!S.IMMEDIATE_CIRCUIT_ERROR_TYPES.has(type)) return false;
  if (type === 'auth_error' && authSignal(event.auth_signal) === 'prose') return false;
  return true;
}

function consecutiveFailures(events, nowMs, windowMs) {
  const cutoff = nowMs - windowMs;
  let count = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (!event) break;
    if (eventMs(event) < cutoff) break;
    if (event.ok === true) break;
    count += 1;
  }
  return count;
}

function nextProbeIntervalMs(current, options) {
  const base = Math.max(1, Number(options.probeIntervalMs || S.DEFAULT_MODEL_CIRCUIT_PROBE_INTERVAL_MS));
  const max = Math.max(base, Number(options.maxProbeIntervalMs || S.DEFAULT_MODEL_CIRCUIT_MAX_PROBE_INTERVAL_MS));
  if (!current || current.state !== 'open') return base;
  const currentInterval = Math.max(base, Number(current.probe_interval_ms || base));
  return Math.min(max, currentInterval * 2);
}

function circuitStats(events) {
  const total = events.length;
  const failures = events.filter((item) => item && item.ok !== true).length;
  return {
    total,
    failures,
    failureRate: total > 0 ? failures / total : 0,
  };
}

function publicModelCircuit(entry, nowMs = Date.now()) {
  if (!entry || typeof entry !== 'object' || entry.state !== 'open') return null;
  const nextProbeMs = Date.parse(entry.next_probe_at || '') || 0;
  const failureRate = Number.isFinite(Number(entry.error_rate)) ? Number(entry.error_rate) : 0;
  return {
    provider: entry.provider || '',
    // The identity this circuit was actually keyed/matched on — a provider ROW id
    // when one was known at write time, else the bare provider type. Callers that
    // need to re-key off this circuit (e.g. reserveProviderModelCircuitProbe) MUST
    // use route_id, not `provider` (which is always the type, for display).
    route_id: entry.route_id || entry.provider || '',
    model: entry.model || '',
    state: 'open',
    status: 'auto_fallback',
    reason: entry.reason || 'high_error_rate',
    error_type: entry.error_type || '',
    error: entry.error || '',
    failure_rate: failureRate,
    failure_rate_pct: Math.round(failureRate * 100),
    failures: Number(entry.failures || 0),
    total: Number(entry.total || 0),
    threshold: Number(entry.threshold || DEFAULT_MODEL_CIRCUIT_ERROR_RATE),
    min_calls: Number(entry.min_calls || DEFAULT_MODEL_CIRCUIT_MIN_CALLS),
    min_failures: Number(entry.min_failures || DEFAULT_MODEL_CIRCUIT_MIN_FAILURES),
    window_ms: Number(entry.window_ms || S.DEFAULT_MODEL_CIRCUIT_WINDOW_MS),
    probe_interval_ms: Number(entry.probe_interval_ms || S.DEFAULT_MODEL_CIRCUIT_PROBE_INTERVAL_MS),
    max_probe_interval_ms: Number(entry.max_probe_interval_ms || S.DEFAULT_MODEL_CIRCUIT_MAX_PROBE_INTERVAL_MS),
    fast_consecutive_failures: Number(entry.fast_consecutive_failures || DEFAULT_MODEL_CIRCUIT_FAST_CONSECUTIVE_FAILURES),
    fast_window_ms: Number(entry.fast_window_ms || S.DEFAULT_MODEL_CIRCUIT_FAST_WINDOW_MS),
    recovery_successes_required: Number(entry.recovery_successes_required || DEFAULT_MODEL_CIRCUIT_RECOVERY_SUCCESSES),
    recovery_successes: Number(entry.recovery_successes || 0),
    trigger: entry.trigger || '',
    opened_at: entry.opened_at || '',
    last_failure_at: entry.last_failure_at || '',
    last_success_at: entry.last_success_at || '',
    last_probe_at: entry.last_probe_at || '',
    next_probe_at: entry.next_probe_at || '',
    probe_due: nextProbeMs ? nowMs >= nextProbeMs : true,
    next_probe_in_ms: nextProbeMs ? Math.max(0, nextProbeMs - nowMs) : 0,
  };
}

function publicModelCircuitStats(entry, nowMs = Date.now()) {
  if (!entry || typeof entry !== 'object') return null;
  const total = Number(entry.total || 0);
  const failures = Number(entry.failures || 0);
  if (!total && !failures) return null;
  const failureRate = Number.isFinite(Number(entry.error_rate))
    ? Number(entry.error_rate)
    : (total > 0 ? failures / total : 0);
  const nextProbeMs = Date.parse(entry.next_probe_at || '') || 0;
  return {
    provider: entry.provider || '',
    route_id: entry.route_id || entry.provider || '',
    model: entry.model || '',
    state: entry.state || 'closed',
    failure_rate: failureRate,
    failure_rate_pct: Math.round(failureRate * 100),
    failures,
    total,
    threshold: Number(entry.threshold || DEFAULT_MODEL_CIRCUIT_ERROR_RATE),
    min_calls: Number(entry.min_calls || DEFAULT_MODEL_CIRCUIT_MIN_CALLS),
    min_failures: Number(entry.min_failures || DEFAULT_MODEL_CIRCUIT_MIN_FAILURES),
    window_ms: Number(entry.window_ms || S.DEFAULT_MODEL_CIRCUIT_WINDOW_MS),
    low_sample: total < Number(entry.min_calls || DEFAULT_MODEL_CIRCUIT_MIN_CALLS),
    trigger: entry.trigger || '',
    last_failure_at: entry.last_failure_at || '',
    last_success_at: entry.last_success_at || '',
    updated_at: entry.updated_at || '',
    closed_at: entry.closed_at || '',
    next_probe_at: entry.next_probe_at || '',
    probe_due: nextProbeMs ? nowMs >= nextProbeMs : false,
    next_probe_in_ms: nextProbeMs ? Math.max(0, nextProbeMs - nowMs) : 0,
  };
}

// Readers prune a view and never persist it (the brain-read-worker's DB is
// query_only); the writers below prune before every write.
function pruneCircuitEntries(circuits, nowMs, options) {
  const out = {};
  const cutoff = nowMs - options.windowMs;
  for (const [key, entry] of Object.entries(circuits || {})) {
    if (!entry || typeof entry !== 'object') continue;
    const events = Array.isArray(entry.events)
      ? entry.events.filter((event) => eventMs(event) >= cutoff).slice(-options.maxEvents)
      : [];
    if (entry.state !== 'open' && events.length === 0) continue;
    out[key] = { ...entry, events };
  }
  return out;
}

function updateProviderModelCircuit(status, opts = {}) {
  if (!status || !status.provider || opts.trackCircuit === false) return null;
  const provider = canonicalProvider(status.provider);
  // Circuit identity = the provider ROW when known (status.provider_id, e.g.
  // `anthropic-portkey-private-catalog`), falling back to the bare provider TYPE
  // only when no row identity was supplied (e.g. a manual Setup connection test
  // with no instance_id). The fix: a stale
  // row's repeated 403s used to open the shared `<type>:<model>`
  // circuit key, which then blocked a DIFFERENT, healthy row of the same type at
  // call-time even after routing correctly chose it as primary. Legacy
  // type-keyed entries from before this fix are intentionally left in place —
  // they simply become unmatchable once a row-identified candidate starts
  // writing under its own id (no migration code; see class comment).
  const routeId = canonicalProvider(status.provider_id || status.route_id || provider);
  const model = String(status.model || '').trim();
  const key = providerModelKey(routeId, model);
  const brain = opts.brain;
  if (!brain) return null;

  const options = modelCircuitOptions(opts);
  const nowMs = checkedMsFor(status, opts.nowMs || Date.now());
  const checkedAt = isoFromMs(nowMs);
  const circuits = pruneCircuitEntries(parseCircuitMap(brain), nowMs, options);
  const current = circuits[key] || {};
  const cutoff = nowMs - options.windowMs;
  const events = (Array.isArray(current.events) ? current.events : [])
    .filter((event) => eventMs(event) >= cutoff)
    .slice(-Math.max(0, options.maxEvents - 1));
  const event = {
    ok: status.ok === true,
    at: checkedAt,
    source: String(status.source || 'provider').slice(0, 80),
    error_type: String(status.error_type || status.type || '').slice(0, 80),
    auth_signal: authSignal(status.auth_signal),
    error: String(status.error || status.message || '').slice(0, 240),
  };
  if (!shouldTrackCircuitEvent(event)) {
    if (Object.keys(circuits).length) writeCircuitMap(brain, circuits);
    return null;
  }
  events.push(event);

  const { total, failures, failureRate } = circuitStats(events);
  const previousOpen = current.state === 'open';

  if (event.ok && previousOpen) {
    const recoverySuccesses = Number(current.recovery_successes || 0) + 1;
    if (recoverySuccesses < options.recoverySuccesses) {
      const probeIntervalMs = Math.min(
        Math.max(options.probeIntervalMs, Number(current.probe_interval_ms || options.probeIntervalMs)),
        options.maxProbeIntervalMs
      );
      circuits[key] = {
        ...current,
        provider,
        route_id: routeId,
        model,
        state: 'open',
        events,
        failures,
        total,
        error_rate: failureRate,
        threshold: options.errorRate,
        min_calls: options.minCalls,
        min_failures: options.minFailures,
        window_ms: options.windowMs,
        probe_interval_ms: probeIntervalMs,
        max_probe_interval_ms: options.maxProbeIntervalMs,
        fast_consecutive_failures: options.fastConsecutiveFailures,
        fast_window_ms: options.fastWindowMs,
        recovery_successes_required: options.recoverySuccesses,
        recovery_successes: recoverySuccesses,
        last_success_at: checkedAt,
        next_probe_at: isoFromMs(nowMs + probeIntervalMs),
        updated_at: checkedAt,
      };
      writeCircuitMap(brain, circuits);
      return publicModelCircuit(circuits[key], nowMs);
    }
    circuits[key] = {
      provider,
      route_id: routeId,
      model,
      state: 'closed',
      events,
      failures,
      total,
      error_rate: failureRate,
      threshold: options.errorRate,
      min_calls: options.minCalls,
      min_failures: options.minFailures,
      window_ms: options.windowMs,
      probe_interval_ms: options.probeIntervalMs,
      max_probe_interval_ms: options.maxProbeIntervalMs,
      fast_consecutive_failures: options.fastConsecutiveFailures,
      fast_window_ms: options.fastWindowMs,
      recovery_successes_required: options.recoverySuccesses,
      recovery_successes: recoverySuccesses,
      trigger: current.trigger || '',
      last_failure_at: current.last_failure_at || '',
      last_success_at: checkedAt,
      closed_at: checkedAt,
      updated_at: checkedAt,
    };
    writeCircuitMap(brain, circuits);
    return {
      state: 'closed',
      provider,
      route_id: routeId,
      model,
      closed: true,
      closed_at: checkedAt,
      failures,
      total,
      failure_rate: failureRate,
    };
  }

  const fastFailures = consecutiveFailures(events, nowMs, options.fastWindowMs);
  const immediateTrip = isImmediateCircuitFailure(event);
  const fastTrip = !event.ok && fastFailures >= options.fastConsecutiveFailures;
  const thresholdTrip = !event.ok
    && total >= options.minCalls
    && failures >= options.minFailures
    && failureRate >= options.errorRate;
  const shouldOpen = (previousOpen && !event.ok) || immediateTrip || fastTrip || thresholdTrip;
  if (shouldOpen) {
    const probeIntervalMs = previousOpen ? nextProbeIntervalMs(current, options) : options.probeIntervalMs;
    const trigger = previousOpen && !event.ok
      ? (current.trigger || 'probe_failed')
      : (immediateTrip ? 'immediate_failure' : (fastTrip ? 'consecutive_failures' : 'high_error_rate'));
    circuits[key] = {
      ...current,
      provider,
      route_id: routeId,
      model,
      state: 'open',
      reason: trigger,
      events,
      failures,
      total,
      error_rate: failureRate,
      threshold: options.errorRate,
      min_calls: options.minCalls,
      min_failures: options.minFailures,
      window_ms: options.windowMs,
      probe_interval_ms: probeIntervalMs,
      max_probe_interval_ms: options.maxProbeIntervalMs,
      fast_consecutive_failures: options.fastConsecutiveFailures,
      fast_window_ms: options.fastWindowMs,
      recovery_successes_required: options.recoverySuccesses,
      recovery_successes: 0,
      trigger,
      opened_at: current.opened_at || checkedAt,
      last_failure_at: checkedAt,
      last_success_at: current.last_success_at || '',
      last_probe_at: current.last_probe_at || '',
      next_probe_at: isoFromMs(nowMs + probeIntervalMs),
      error_type: event.error_type,
      error: event.error,
      updated_at: checkedAt,
    };
    writeCircuitMap(brain, circuits);
    return publicModelCircuit(circuits[key], nowMs);
  }

  circuits[key] = {
    provider,
    route_id: routeId,
    model,
    state: 'closed',
    events,
    failures,
    total,
    error_rate: failureRate,
    threshold: options.errorRate,
    min_calls: options.minCalls,
    min_failures: options.minFailures,
    window_ms: options.windowMs,
    probe_interval_ms: options.probeIntervalMs,
    max_probe_interval_ms: options.maxProbeIntervalMs,
    fast_consecutive_failures: options.fastConsecutiveFailures,
    fast_window_ms: options.fastWindowMs,
    recovery_successes_required: options.recoverySuccesses,
    recovery_successes: event.ok ? Number(current.recovery_successes || 0) : 0,
    trigger: current.trigger || '',
    last_failure_at: event.ok ? (current.last_failure_at || '') : checkedAt,
    last_success_at: event.ok ? checkedAt : (current.last_success_at || ''),
    updated_at: checkedAt,
  };
  writeCircuitMap(brain, circuits);
  return null;
}

function publicProviderStatus(status, nowMs = Date.now()) {
  if (!status || typeof status !== 'object') return null;
  const checkedAt = status.checked_at || status.checkedAt || '';
  const checkedMs = checkedAt ? Date.parse(checkedAt) : 0;
  return {
    provider: status.provider || '',
    provider_id: status.provider_id || status.providerId || '',
    runtime_type: status.runtime_type || status.runtimeType || '',
    provider_type: status.provider_type || status.providerType || '',
    model: status.model || '',
    issue_id: providerStatusIssueId(status.provider, status.model),
    ok: status.ok === true,
    status: status.ok === true ? 'ok' : 'error',
    source: status.source || '',
    error_type: status.error_type || '',
    auth_signal: authSignal(status.auth_signal),
    error: status.error || '',
    latency_ms: Number.isFinite(Number(status.latency_ms)) ? Number(status.latency_ms) : null,
    checked_at: checkedAt,
    age_ms: checkedMs ? Math.max(0, nowMs - checkedMs) : null,
    diagnostics: status.diagnostics && typeof status.diagnostics === 'object' ? status.diagnostics : null,
  };
}

function recordProviderHealthStatus(status, opts = {}) {
  if (!status || !status.provider) return { recorded: false };
  let brain = opts.brain;
  if (!brain) {
    try { brain = require('../../../lib/brain-events').getBrainCapabilities(); } catch { brain = null; }
  }
  if (!brain) return { recorded: false };

  const provider = canonicalProvider(status.provider);
  const model = String(status.model || '').trim();
  const key = providerModelKey(provider, model);
  const statuses = parseStatusMap(brain);
  const entry = {
    provider,
    provider_id: String(status.provider_id || status.providerId || '').slice(0, 120),
    runtime_type: String(status.runtime_type || status.runtimeType || '').slice(0, 80),
    provider_type: String(status.provider_type || status.providerType || '').slice(0, 80),
    model,
    ok: status.ok === true,
    source: String(status.source || 'provider').slice(0, 80),
    error_type: String(status.error_type || status.type || '').slice(0, 80),
    auth_signal: authSignal(status.auth_signal),
    error: String(status.error || status.message || '').slice(0, 240),
    latency_ms: Number.isFinite(Number(status.latency_ms)) ? Number(status.latency_ms) : null,
    checked_at: status.checked_at || status.checkedAt || nowIso(),
    diagnostics: status.diagnostics && typeof status.diagnostics === 'object' ? status.diagnostics : null,
  };
  statuses[key] = entry;
  writeStatusMap(brain, statuses);
  const circuit = updateProviderModelCircuit(entry, { ...opts, brain });

  // clearRecoveredProviderAlerts is now async
  // (brainWrite-routed). recordProviderHealthStatus itself stays sync — it has ~8
  // call sites, none of which await it or read the returned `cleared` count today —
  // so the write is fired-and-forgotten with a REPORT disposition instead of made
  // async; `cleared` in this function's own return value is always 0 (best-effort,
  // eventual — the alert IS still cleared, just not synchronously reflected here).
  let cleared = 0;
  if (entry.ok && opts.clearTransientAlerts !== false) {
    try {
      const result = require('../../../lib/service-alert-store').clearRecoveredProviderAlerts(brain, { provider, model });
      if (result && typeof result.catch === 'function') {
        result.catch((err) => require('../../../lib/error-sink').report('provider-health-state', 'clear-recovered-alerts', err, { provider, model }));
      } else {
        cleared = result?.cleared || 0;
      }
    } catch {}
  }

  return { recorded: true, key, cleared, circuit };
}

function getProviderHealthStatus(provider, model, opts = {}) {
  let brain = opts.brain;
  if (!brain) {
    try { brain = require('../../../lib/brain-events').getBrainCapabilities(); } catch { brain = null; }
  }
  if (!brain) return null;
  const statuses = parseStatusMap(brain);
  const providerKey = canonicalProvider(provider);
  const modelKey = canonicalModel(model);
  const maxAgeMs = opts.maxAgeMs ?? S.DEFAULT_PROVIDER_STATUS_MAX_AGE_MS;
  const referenceMs = opts.nowMs || Date.now();
  const publicIfFresh = (status) => {
    if (!status) return null;
    const checkedMs = Date.parse(status.checked_at || '');
    if (Number.isFinite(maxAgeMs) && maxAgeMs > 0 && checkedMs && referenceMs - checkedMs > maxAgeMs) {
      return null;
    }
    return publicProviderStatus(status, referenceMs);
  };
  if (modelKey) {
    const exact = statuses[providerModelKey(providerKey, modelKey)];
    const exactPublic = publicIfFresh(exact);
    if (exactPublic) return exactPublic;
  }
  const providerMatches = Object.values(statuses)
    .filter((status) => canonicalProvider(status.provider) === providerKey)
    .sort((a, b) => Date.parse(b.checked_at || '') - Date.parse(a.checked_at || ''));
  const candidates = modelKey
    ? providerMatches.filter((status) => {
        const statusModel = canonicalModel(status?.model);
        return !statusModel || statusModel === 'default';
      })
    : providerMatches;
  if (!candidates.length) return null;
  for (const status of candidates) {
    const publicStatus = publicIfFresh(status);
    if (publicStatus) return publicStatus;
  }
  return null;
}

function listProviderHealthStatuses(opts = {}) {
  let brain = opts.brain;
  if (!brain) {
    try { brain = require('../../../lib/brain-events').getBrainCapabilities(); } catch { brain = null; }
  }
  if (!brain) return [];
  const statuses = parseStatusMap(brain);
  const nowMs = opts.nowMs || Date.now();
  const maxAgeMs = opts.maxAgeMs ?? S.DEFAULT_PROVIDER_STATUS_MAX_AGE_MS;
  return Object.values(statuses)
    .map((status) => publicProviderStatus(status, nowMs))
    .filter(Boolean)
    .filter((status) => {
      if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) return true;
      return status.age_ms == null || status.age_ms <= maxAgeMs;
    })
    .sort((a, b) => {
      const aChecked = Date.parse(a.checked_at || '') || 0;
      const bChecked = Date.parse(b.checked_at || '') || 0;
      return bChecked - aChecked;
    });
}
exports.nowIso = nowIso;
exports.canonicalProvider = canonicalProvider;
exports.canonicalModel = canonicalModel;
exports.providerModelKey = providerModelKey;
exports.providerStatusIssueId = providerStatusIssueId;
exports.parseProviderStatusIssueId = parseProviderStatusIssueId;
exports.parseStatusMap = parseStatusMap;
exports.writeStatusMap = writeStatusMap;
exports.numberOption = numberOption;
exports.modelCircuitOptions = modelCircuitOptions;
exports.parseCircuitMap = parseCircuitMap;
exports.writeCircuitMap = writeCircuitMap;
exports.isoFromMs = isoFromMs;
exports.checkedMsFor = checkedMsFor;
exports.eventMs = eventMs;
exports.errorType = errorType;
exports.shouldTrackCircuitEvent = shouldTrackCircuitEvent;
exports.isImmediateCircuitFailure = isImmediateCircuitFailure;
exports.consecutiveFailures = consecutiveFailures;
exports.nextProbeIntervalMs = nextProbeIntervalMs;
exports.circuitStats = circuitStats;
exports.publicModelCircuit = publicModelCircuit;
exports.publicModelCircuitStats = publicModelCircuitStats;
exports.pruneCircuitEntries = pruneCircuitEntries;
exports.updateProviderModelCircuit = updateProviderModelCircuit;
exports.publicProviderStatus = publicProviderStatus;
exports.recordProviderHealthStatus = recordProviderHealthStatus;
exports.getProviderHealthStatus = getProviderHealthStatus;
exports.listProviderHealthStatuses = listProviderHealthStatuses;
