'use strict';

// Attempted-route bookkeeping for one chat turn: a route's
// identity is its provider CARD id, so a failed anthropic card never hides a listed second
// anthropic card, and the SAME card is never retried. An attempt whose card id is unknown
// (the primary built by type, a type-only provider factory) is recorded as a `type:<t>`
// marker; a marker only excludes the card that type-level resolution picks
// (`preferred_for_type` in the chatFallbackRegistry entry). CLI runtimes ('claude-cli',
// 'codex-cli') stay type-scoped: there is one CLI per runtime type.

function typeMarker(type) { return `type:${type}`; }

// attempt: { providerId?, types?: string[] } (types = provider/runtime types, used when no id).
function markAttempted(set, { providerId = null, types = [] } = {}) {
  if (providerId) set.add(providerId);
  else for (const type of types) if (type) set.add(typeMarker(type));
  for (const type of types) if (/-cli$/.test(String(type || ''))) set.add(typeMarker(type));
  return set;
}

function isAttempted(set, { providerId = null, type = '', runtimeType = '', preferredForType = false } = {}) {
  if (providerId && set.has(providerId)) return true;
  if (runtimeType && runtimeType !== type) return set.has(typeMarker(runtimeType)); // CLI runtime: type-scoped
  return !!type && set.has(typeMarker(type)) && (!providerId || preferredForType);
}

module.exports = { markAttempted, isAttempted, typeMarker };
