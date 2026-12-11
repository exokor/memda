'use strict';

// Shared "listed identity" helpers for every AUTOMATIC provider choice.
// Every function here is
// PURE — it operates on an already-fetched `routes` array (the result of
// `require('../llm/routing-policy').getFallbackRoutes({ brain })`, called by
// the caller). This module never requires `packages/agent/llm/*` itself: packages/agent/lib
// may only import packages/shared/ and packages/agent/lib/ (lint/dependency-rules.json,
// ladder "shared-memda"), so the getFallbackRoutes call always happens at the
// (unrestricted) call site, and this module stays dependency-lint-clean.
//
// A provider absent from the stored list gets ZERO automatic traffic.
// Explicit pins (opts.provider, model_defaults, session pin, an
// explicit opts.reviewer/opts.reviewers) are NOT this module's concern —
// callers check those FIRST and only fall through to these helpers for the
// automatic case. Exhaustion (no listed candidate) fails loudly — every
// helper here returns a "nothing listed" value (empty Set / false /
// {kind:'skipped'} / []) rather than silently widening to an unlisted
// candidate.

function listedProviderIds(routes = []) {
  const ids = new Set();
  for (const route of routes) {
    if (route && route.provider_id) ids.add(route.provider_id);
  }
  return ids;
}

// runnerId -> runtime_type: 'codex' -> 'codex-cli', anything else
// (default 'claude-code') -> 'claude-cli'.
function cliRuntimeTypeForRunner(runnerId) {
  return runnerId === 'codex' ? 'codex-cli' : 'claude-cli';
}

// Inverse: a listed CLI route's runtime_type -> the agent-runner id registered in
// agent-runners/index.js ('claude-code' | 'codex') and the vendor provider type
// the "different provider than the worker" comparison uses.
const CLI_ROUTE_REVIEWERS = {
  'claude-cli': { runnerId: 'claude-code', providerType: 'anthropic' },
  'codex-cli': { runnerId: 'codex', providerType: 'openai' },
};

// Fails CLOSED. No routes (unreadable/empty list) => false, never
// a default-allow — there is no "no authority" exemption, only explicit
// pins, and this helper is never consulted on an explicit-pin path.
function isCliRouteListed(routes, runnerId) {
  if (!Array.isArray(routes) || routes.length === 0) return false;
  const runtimeType = cliRuntimeTypeForRunner(runnerId);
  return routes.some((route) => route && route.runtime_type === runtimeType);
}

// Brain-holding variant for callers (coding-orchestrator.js) that only have
// `brain`, not an already-fetched `routes` array. `getFallbackRoutes` is
// passed in by the caller (never required here) so this module stays
// dependency-lint-clean (packages/agent/lib may not import packages/agent/llm). Fails CLOSED
// on no brain / no open DB / a read failure — same "no authority = no
// traffic" rule, never a default-allow.
function isCliRouteListedFromBrain(brain, runnerId, getFallbackRoutes) {
  if (!brain) return false;
  try { return isCliRouteListed(getFallbackRoutes({ brain }), runnerId); } catch { return false; /* expected: read failure on an open brain — fail closed */ }
}

// Picks the first listed route capable of review (preferring a
// different provider type than the worker, same as the old default). No
// listed route => {kind:'skipped', reason:'no_listed_reviewer'} — never a
// legacy claude-code default. Callers check an EXPLICIT opts.reviewer /
// opts.reviewers pin before calling this.
function selectListedReviewer(routes, opts = {}) {
  if (!Array.isArray(routes) || routes.length === 0) {
    return { kind: 'skipped', reason: 'no_listed_reviewer' };
  }
  const workerProvider = opts.workerProvider || null;
  const isCliRoute = (route) => !route.provider_id && !!CLI_ROUTE_REVIEWERS[route.runtime_type];
  const providerOf = (route) => (isCliRoute(route) ? CLI_ROUTE_REVIEWERS[route.runtime_type].providerType : (route.provider_type || route.runtime_type));
  const candidate = routes.find((route) => providerOf(route) !== workerProvider) || routes[0];
  if (!candidate) return { kind: 'skipped', reason: 'no_listed_reviewer' };
  if (isCliRoute(candidate)) {
    const cli = CLI_ROUTE_REVIEWERS[candidate.runtime_type];
    return { kind: 'agent', runnerId: cli.runnerId, providerType: cli.providerType, model: candidate.model_id || opts.model };
  }
  return {
    kind: 'model',
    providerType: candidate.provider_type,
    providerId: candidate.provider_id,
    model: candidate.model_id || opts.model,
  };
}

// Brain-holding variant of selectListedReviewer for coding-review.js.
// Fails CLOSED: no brain => skipped; an unreadable list => skipped AND
// reported (the exhaustion must be visible, not a silent swallow).
function selectListedReviewerFromBrain(brain, opts, getFallbackRoutes) {
  if (!brain) return { kind: 'skipped', reason: 'no_listed_reviewer' };
  let routes;
  try { routes = getFallbackRoutes({ brain }); } catch (err) {
    console.warn('[coding-review] fallback list unreadable, review skipped:', err?.code || '', err?.message || err); // REPORT
    return { kind: 'skipped', reason: 'no_listed_reviewer' };
  }
  return selectListedReviewer(routes, opts);
}

// Filters `modelRows` (registry/model rows carrying
// `provider_id` and, when `checkEnabled` is true, a matching entry in
// `providerById`) down to listed identities whose provider card is enabled.
function listedRegistryRows(routes, modelRows = [], { providerById = new Map(), checkEnabled = true } = {}) {
  const listed = listedProviderIds(routes);
  return modelRows.filter((row) => {
    if (row && row.enabled === 0) return false;
    if (!row || !listed.has(row.provider_id)) return false;
    if (!checkEnabled) return true;
    const provider = providerById.get(row.provider_id);
    return provider ? provider.enabled !== 0 && provider.enabled !== false : false;
  });
}

// No listed reviewer is a first-class skip (never a blocker, never a
// silent claude-code spawn) — one shape shared by every review call site.
function skipVerdict(reviewer, label = 'Review') {
  return { pass: true, issues: [], severity: 'minor', summary: `${label} skipped: ${reviewer.reason || 'no_listed_reviewer'}`, skipped: true, reviewer };
}

module.exports = {
  listedProviderIds,
  isCliRouteListed,
  isCliRouteListedFromBrain,
  selectListedReviewer,
  selectListedReviewerFromBrain,
  listedRegistryRows,
  cliRuntimeTypeForRunner,
  skipVerdict,
};
