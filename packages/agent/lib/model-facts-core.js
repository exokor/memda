'use strict';

// The
// PURE, brain-free core every model-facts resolver shares. Before this
// module existed, the bare-id canonicalizer + dated-suffix retry +
// override -> fact -> null precedence were hand-copied THREE times
// (lib/model-facts.js's resolveModelFacts, brain/models.js's
// _modelFactsCanonicalId/_modelFactsRowFor/_resolveContextWindowFacts, and
// brain/migrations.js's migration-64 _migration64CanonicalModelFactsId) --
// each copy could drift from the others with no test catching it. This
// module has ZERO requires of brain/* or lib/model-facts.js, so every
// caller (including brain/models.js and brain/migrations.js, which cannot
// require lib/model-facts.js without closing a real module-graph cycle
// back through brain.js) can require it directly with no cycle risk.
//
// It never touches a database itself -- every row it needs is either
// passed in directly (overrideRow) or fetched through an injected,
// synchronous read function (getFactRow), so callers keep full control of
// how/where a row is actually looked up.

// Moved here from lib/model-facts.js so a leaf
// consumer that only needs the floor constant (e.g.
// conversation/turn-context.js's boundSeed) can require this zero-deps
// module instead of lib/model-facts.js's full brain-touching surface --
// requiring the latter from turn-context.js closed a real module-graph
// cycle (lib/model-facts.js -> conversation/turn-context.js ->
// llm/message-guard.js -> llm/ollama.js -> brain.js -> ... ->
// lib/model-facts.js). model-facts.js re-exports this same value so
// nothing else has to change its import.
const FLOOR_CONTEXT_WINDOW = 200000; // the ONLY place this literal may live outside _CTX tiers

function numOrNull(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// Strips ONE leading provider segment -- either a dotted region-anthropic
// prefix (us.anthropic. / eu.anthropic. / global.anthropic. / anthropic. /
// us-gov.anthropic.) or a bare `word/` segment (anthropic/, vertex_ai/,
// openrouter/anthropic/, bedrock/…). Returns null when neither matches, so
// the caller's strip loop knows to stop.
function _stripOnePrefix(id) {
  let m = /^(?:us-gov|us|eu|global)\.anthropic\.(.+)$/.exec(id);
  if (m) return m[1];
  m = /^anthropic\.(.+)$/.exec(id);
  if (m) return m[1];
  m = /^[a-z0-9][a-z0-9_-]*\/(.+)$/.exec(id);
  if (m) return m[1];
  return null;
}

// Lower-case + trim; strip a bracketed tag ([1m]); strip an @default/@latest/
// @<anything> suffix; then repeatedly strip ONE leading provider segment
// until neither pattern matches. Deliberately does NOT strip a trailing
// -YYYYMMDD dated suffix -- that is the resolver's own retry
// (lookupFactRowCore below), not canonicalization.
function canonicalModelFactsId(modelId) {
  let id = String(modelId || '').trim().toLowerCase();
  if (!id) return '';
  id = id.replace(/\[[^\]]*\]/g, '');
  id = id.replace(/@[^/]*$/, '');
  id = id.trim();
  for (let guard = 0; guard < 8; guard += 1) {
    const next = _stripOnePrefix(id);
    if (next == null) break;
    id = next;
  }
  return id.trim();
}

// Canonicalizes modelId, looks it up via the injected getFactRow(id)
// function, and retries once with a trailing -YYYYMMDD stripped if the
// first lookup misses. getFactRow is called defensively -- a throwing
// lookup (e.g. no DB open) reads as "not found", never a crash.
function lookupFactRowCore(modelId, getFactRow) {
  const canonical = canonicalModelFactsId(modelId);
  if (!canonical || typeof getFactRow !== 'function') return null;
  let row = null;
  try { row = getFactRow(canonical) || null; } catch { row = null; /* expected: defensive read */ }
  if (row) return row;
  const stripped = canonical.replace(/-\d{8}$/, '');
  if (stripped === canonical) return null;
  try { return getFactRow(stripped) || null; } catch { return null; /* expected: defensive read */ }
}

// Legacy worker-feed output facts prefer the wire model row, then its exact
// mapped identity row. A present wire row with an absent or malformed output
// fact remains null; identity fallback occurs only when the wire row is absent.
function resolveModelOutputFactCore({ wireModelId, identityId, getFactRow } = {}) {
  let row = lookupFactRowCore(wireModelId, getFactRow);
  if (!row && identityId) row = lookupFactRowCore(identityId, getFactRow);
  return Number.isInteger(row?.max_output_tokens) ? row.max_output_tokens : null;
}

// Read-only precedence, pure over its inputs: an override row (passed in
// directly as `overrideRow`, or produced by calling the injected zero-arg
// `getOverrideRow()`) wins over a model_facts row (looked up via
// `getFactRow` through lookupFactRowCore), which wins over null. Returns
// the same shape lib/model-facts.js's resolveModelFacts (and its two former
// hand-rolled duplicates) return, so callers can swap in this core with no
// shape changes.
function resolveFactsCore({ modelId, overrideRow, getOverrideRow, getFactRow } = {}) {
  const resolvedOverrideRow = overrideRow !== undefined
    ? overrideRow
    : (typeof getOverrideRow === 'function' ? _safeCall(getOverrideRow) : null);
  const factRow = lookupFactRowCore(modelId, getFactRow);

  // Deliberately reads ONLY max_context_tokens (never a context_window/
  // contextWindow fallback) -- brain/models.js's former duplicate
  // (_resolveContextWindowFacts) diverged by also reading
  // registryRow.context_window/.contextWindow, so this is the ONE canonical behavior.
  //
  // A capacity override of exactly 0 is
  // NOT a window -- it is treated as ABSENT (falls through to the fact,
  // then to null), never as a "verified" 0-token context window. A resolved
  // contextWindow of 0 would make summarizeSessionModelUsage's
  // `latestContextTokens / contextWindow` compute 0/0 -> NaN. (An earlier
  // drift guard pinned the opposite -- 0 as verified -- which was itself
  // the bug this corrects; only capacity is affected, never cost.)
  const rawOverrideContext = numOrNull(resolvedOverrideRow?.max_context_tokens);
  const overrideContext = rawOverrideContext != null && rawOverrideContext > 0 ? rawOverrideContext : null;
  const overrideMaxOutput = numOrNull(resolvedOverrideRow?.max_output_tokens);
  const overrideCost = {
    input: numOrNull(resolvedOverrideRow?.cost_per_1m_input),
    output: numOrNull(resolvedOverrideRow?.cost_per_1m_output),
    cacheRead: numOrNull(resolvedOverrideRow?.cost_per_1m_cache_read),
    cacheWrite: numOrNull(resolvedOverrideRow?.cost_per_1m_cache_write),
  };
  const factContext = numOrNull(factRow?.context_window);
  const factMaxOutput = numOrNull(factRow?.max_output_tokens);
  const factCost = {
    input: numOrNull(factRow?.cost_per_1m_input),
    output: numOrNull(factRow?.cost_per_1m_output),
    cacheRead: numOrNull(factRow?.cost_per_1m_cache_read),
    cacheWrite: numOrNull(factRow?.cost_per_1m_cache_write),
  };

  const contextWindow = overrideContext ?? factContext ?? null;
  const maxOutputTokens = overrideMaxOutput ?? factMaxOutput ?? null;
  const cost = {
    input: overrideCost.input ?? factCost.input ?? null,
    output: overrideCost.output ?? factCost.output ?? null,
    cacheRead: overrideCost.cacheRead ?? factCost.cacheRead ?? null,
    cacheWrite: overrideCost.cacheWrite ?? factCost.cacheWrite ?? null,
  };

  let sourceContext = 'unknown';
  if (overrideContext != null) sourceContext = 'route-override';
  else if (factContext != null) sourceContext = factRow.source === 'provider-api' ? 'provider-api' : 'model-facts';

  const overrideHasCost = Object.values(overrideCost).some((v) => v != null);
  const factHasCost = Object.values(factCost).some((v) => v != null);
  let sourceCost = 'unknown';
  if (overrideHasCost) sourceCost = 'route-override';
  else if (factHasCost) sourceCost = 'model-facts';

  return {
    modelId: canonicalModelFactsId(modelId),
    contextWindow,
    maxOutputTokens,
    cost,
    verified: sourceContext !== 'unknown',
    source: { context: sourceContext, cost: sourceCost },
    factRow,
    factsSource: factRow ? factRow.source : null,
    fetchedAt: factRow ? factRow.fetched_at : null,
  };
}

// Deployment capacity is deliberately separate from resolveFactsCore: a
// provider's registry row is a ceiling, while model_facts supplies the
// catalog ceiling. The row must already have been selected for this exact
// provider/wire model by its caller; never search another route by model ID.
function resolveDeploymentLimitsCore({ providerId, wireModelId, identityId, overrideRow, getFactRow } = {}) {
  const provider = String(providerId || '');
  const wire = String(wireModelId || '');
  if (!provider || !wire || !overrideRow || String(overrideRow.provider_id || '') !== provider
    || String(overrideRow.model_id || '') !== wire) {
    throw new TypeError('exact provider and wire-model deployment row required');
  }
  const factRow = lookupFactRowCore(wire, getFactRow)
    || (identityId && canonicalModelFactsId(identityId) !== canonicalModelFactsId(wire)
      ? lookupFactRowCore(identityId, getFactRow) : null);
  const positiveOrUnknown = (value, field) => {
    if (value == null) return null;
    if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(`${field} is invalid`);
    return value;
  };
  const minKnown = (a, b) => a == null ? b : b == null ? a : Math.min(a, b);
  const registryContext = positiveOrUnknown(overrideRow.max_context_tokens, 'registry max_context_tokens');
  const registryOutput = positiveOrUnknown(overrideRow.max_output_tokens, 'registry max_output_tokens');
  const factContext = positiveOrUnknown(factRow?.context_window, 'model_facts context_window');
  const factOutput = positiveOrUnknown(factRow?.max_output_tokens, 'model_facts max_output_tokens');
  const contextTokens = minKnown(registryContext, factContext);
  const maxOutputTokens = minKnown(registryOutput, factOutput);
  const operator = ['manual', 'operator', 'deployment-override'].includes(String(overrideRow.registry_source || '').toLowerCase());
  const overrideContributes = operator && (
    (registryContext != null && (factContext == null || registryContext <= factContext))
    || (registryOutput != null && (factOutput == null || registryOutput <= factOutput))
  );
  return {
    contextTokens,
    maxOutputTokens,
    limitsSource: contextTokens == null && maxOutputTokens == null ? 'unknown' : overrideContributes ? 'deployment-override' : 'vendor',
    factRow,
  };
}

function _safeCall(fn) {
  try { return fn() || null; } catch { return null; /* expected: defensive read */ }
}

module.exports = {
  canonicalModelFactsId,
  _stripOnePrefix,
  lookupFactRowCore,
  resolveModelOutputFactCore,
  resolveFactsCore,
  resolveDeploymentLimitsCore,
  FLOOR_CONTEXT_WINDOW,
};
