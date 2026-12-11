'use strict';
const S = require('../state');
const publicModel = require('./01-public-model');



function clearProviderHealthStatus(target = {}, opts = {}) {
  const provider = publicModel.canonicalProvider(target.provider);
  const model = publicModel.canonicalModel(target.model);
  if (!provider) return { cleared: 0 };
  let brain = opts.brain;
  if (!brain) {
    try { brain = require('../../../lib/brain-events').getBrainCapabilities(); } catch { brain = null; }
  }
  if (!brain) return { cleared: 0 };

  const statuses = publicModel.parseStatusMap(brain);
  let cleared = 0;
  for (const [key, status] of Object.entries(statuses)) {
    const sameProvider = publicModel.canonicalProvider(status?.provider) === provider || key.startsWith(`${provider}:`);
    if (!sameProvider) continue;
    const sameModel = !model || publicModel.canonicalModel(status?.model) === model || key === publicModel.providerModelKey(provider, model);
    if (!sameModel) continue;
    delete statuses[key];
    cleared += 1;
  }
  if (cleared) publicModel.writeStatusMap(brain, statuses);
  const circuits = publicModel.parseCircuitMap(brain);
  let circuitCleared = 0;
  for (const [key, status] of Object.entries(circuits)) {
    const sameProvider = publicModel.canonicalProvider(status?.provider) === provider || key.startsWith(`${provider}:`);
    if (!sameProvider) continue;
    const sameModel = !model || publicModel.canonicalModel(status?.model) === model || key === publicModel.providerModelKey(provider, model);
    if (!sameModel) continue;
    delete circuits[key];
    circuitCleared += 1;
  }
  if (circuitCleared) publicModel.writeCircuitMap(brain, circuits);
  return { cleared };
}

function getProviderModelCircuit(provider, model, opts = {}) {
  let brain = opts.brain;
  if (!brain) {
    try { brain = require('../../../lib/brain-events').getBrainCapabilities(); } catch { brain = null; }
  }
  if (!brain) return null;
  const nowMs = opts.nowMs || Date.now();
  const options = publicModel.modelCircuitOptions(opts);
  const circuits = publicModel.pruneCircuitEntries(publicModel.parseCircuitMap(brain), nowMs, options);
  const circuit = publicModel.publicModelCircuit(circuits[publicModel.providerModelKey(provider, model)], nowMs);
  return circuit;
}

function getProviderModelCircuitStats(provider, model, opts = {}) {
  let brain = opts.brain;
  if (!brain) {
    try { brain = require('../../../lib/brain-events').getBrainCapabilities(); } catch { brain = null; }
  }
  if (!brain) return null;
  const nowMs = opts.nowMs || Date.now();
  const options = publicModel.modelCircuitOptions(opts);
  const circuits = publicModel.pruneCircuitEntries(publicModel.parseCircuitMap(brain), nowMs, options);
  const stats = publicModel.publicModelCircuitStats(circuits[publicModel.providerModelKey(provider, model)], nowMs);
  return stats;
}

// `providers` should normally be a SINGLE-element array holding the caller's own
// resolved route identity (row/candidate id when known, else its type) — the same
// derivation updateProviderModelCircuit used to write the key. Passing multiple
// identities (e.g. [type, id]) re-opens the poisoning bug this function's callers
// were fixed to avoid: checking the bare type first would match a DIFFERENT row's
// poisoned circuit before ever checking this row's own (clean) one. Multi-element
// arrays remain supported for identity-less callers that only ever have a type.
function getFirstProviderModelCircuit(providers = [], model, opts = {}) {
  const seen = new Set();
  for (const provider of Array.isArray(providers) ? providers : [providers]) {
    const key = publicModel.canonicalProvider(provider);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const circuit = getProviderModelCircuit(key, model, opts);
    if (circuit) return { ...circuit, matched_provider: key };
  }
  return null;
}

function getFirstProviderModelCircuitStats(providers = [], model, opts = {}) {
  const seen = new Set();
  for (const provider of Array.isArray(providers) ? providers : [providers]) {
    const key = publicModel.canonicalProvider(provider);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const stats = getProviderModelCircuitStats(key, model, opts);
    if (stats) return { ...stats, matched_provider: key };
  }
  return null;
}

// A per-request lookup for callers that
// check the circuit for MANY (provider, model) pairs in a single pass (the
// identity-grouped projection, up to ~4k rows) -- getFirstProviderModelCircuit
// re-reads and re-prunes the WHOLE circuit KV map on every call, which turns
// into ~8k brain.getKv()+JSON.parse()+pruneCircuitEntries() calls for a
// 3,964-row registry. This parses+prunes the map exactly ONCE (same
// parseCircuitMap/pruneCircuitEntries/modelCircuitOptions the per-call path
// uses -- no logic duplicated) and returns a closure with the SAME
// first-match-wins/dedup semantics as getFirstProviderModelCircuit, so a
// caller can swap one for the other without changing behaviour.
function buildProviderModelCircuitLookup(opts = {}) {
  let brain = opts.brain;
  if (!brain) {
    try { brain = require('../../../lib/brain-events').getBrainCapabilities(); } catch { brain = null; }
  }
  if (!brain) return () => null;
  const nowMs = opts.nowMs || Date.now();
  const options = publicModel.modelCircuitOptions(opts);
  const circuits = publicModel.pruneCircuitEntries(publicModel.parseCircuitMap(brain), nowMs, options);
  return (providers = [], model) => {
    const seen = new Set();
    for (const provider of Array.isArray(providers) ? providers : [providers]) {
      const key = publicModel.canonicalProvider(provider);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const circuit = publicModel.publicModelCircuit(circuits[publicModel.providerModelKey(key, model)], nowMs);
      if (circuit) return { ...circuit, matched_provider: key };
    }
    return null;
  };
}

function listProviderModelCircuits(opts = {}) {
  let brain = opts.brain;
  if (!brain) {
    try { brain = require('../../../lib/brain-events').getBrainCapabilities(); } catch { brain = null; }
  }
  if (!brain) return [];
  const nowMs = opts.nowMs || Date.now();
  const options = publicModel.modelCircuitOptions(opts);
  const circuits = publicModel.pruneCircuitEntries(publicModel.parseCircuitMap(brain), nowMs, options);
  return Object.values(circuits)
    .map((entry) => publicModel.publicModelCircuit(entry, nowMs))
    .filter(Boolean)
    .sort((a, b) => {
      if (b.failure_rate !== a.failure_rate) return b.failure_rate - a.failure_rate;
      if (b.failures !== a.failures) return b.failures - a.failures;
      return String(b.opened_at || '').localeCompare(String(a.opened_at || ''));
    });
}

function reserveProviderModelCircuitProbe(provider, model, opts = {}) {
  let brain = opts.brain;
  if (!brain) {
    try { brain = require('../../../lib/brain-events').getBrainCapabilities(); } catch { brain = null; }
  }
  if (!brain) return null;
  const nowMs = opts.nowMs || Date.now();
  const options = publicModel.modelCircuitOptions(opts);
  const circuits = publicModel.pruneCircuitEntries(publicModel.parseCircuitMap(brain), nowMs, options);
  const key = publicModel.providerModelKey(provider, model);
  const entry = circuits[key];
  const circuit = publicModel.publicModelCircuit(entry, nowMs);
  if (!circuit || !circuit.probe_due) {
    publicModel.writeCircuitMap(brain, circuits);
    return circuit;
  }
  const stamp = publicModel.isoFromMs(nowMs);
  const probeIntervalMs = Math.max(
    Number(options.probeIntervalMs || S.DEFAULT_MODEL_CIRCUIT_PROBE_INTERVAL_MS),
    Number(entry.probe_interval_ms || 0)
  );
  circuits[key] = {
    ...entry,
    last_probe_at: stamp,
    next_probe_at: publicModel.isoFromMs(nowMs + probeIntervalMs),
    probe_interval_ms: probeIntervalMs,
    updated_at: stamp,
  };
  publicModel.writeCircuitMap(brain, circuits);
  return publicModel.publicModelCircuit(circuits[key], nowMs);
}

function isProviderModelCircuitOpen(provider, model, opts = {}) {
  return !!getProviderModelCircuit(provider, model, opts);
}

// A thin { open, retry_after_ms } read helper for
// rankRoutesForIdentity's `circuitFor` closure -- no new circuit key, no new
// state, just a smaller-surface reader over the SAME
// getFirstProviderModelCircuit this file already exposes. `lookup`, when
// given, is a buildProviderModelCircuitLookup()-shaped function (one
// parse/prune per request, reused across many rows); omitting it falls back
// to the per-call getFirstProviderModelCircuit (fine for a single lookup).
function circuitStateFor(providerId, modelId, opts = {}) {
  const lookup = typeof opts.lookup === 'function' ? opts.lookup : null;
  const entry = lookup ? lookup([providerId], modelId) : getFirstProviderModelCircuit([providerId], modelId, opts);
  if (!entry) return null;
  return { open: true, retry_after_ms: entry.next_probe_in_ms ?? null };
}
exports.clearProviderHealthStatus = clearProviderHealthStatus;
exports.getProviderModelCircuit = getProviderModelCircuit;
exports.getProviderModelCircuitStats = getProviderModelCircuitStats;
exports.getFirstProviderModelCircuit = getFirstProviderModelCircuit;
exports.getFirstProviderModelCircuitStats = getFirstProviderModelCircuitStats;
exports.buildProviderModelCircuitLookup = buildProviderModelCircuitLookup;
exports.listProviderModelCircuits = listProviderModelCircuits;
exports.reserveProviderModelCircuitProbe = reserveProviderModelCircuitProbe;
exports.isProviderModelCircuitOpen = isProviderModelCircuitOpen;
exports.circuitStateFor = circuitStateFor;
