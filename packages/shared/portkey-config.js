'use strict';

// Pure per-row Portkey markers, extracted verbatim from packages/agent/llm/portkey.js into one
// leaf that BOTH consumers can reach out of a released payload:
//   - packages/shared/storage/pg-backend.js classifies a provider row's connection kind from
//     exactly this rule. Its previous lazy require('../../memda/llm/portkey') resolved
//     to memda/memda/llm/portkey from the (now-removed) vendored copy, and the `catch`
//     then silently classified EVERY gateway row as 'direct' -- the wrong-layout
//     fallback this leaf removes.
//   - packages/agent/llm/portkey.js requires and re-exports these same functions; it keeps no
//     second copy, so the two can never drift.
// Pure leaf: no requires, no state, no environment reads. The former byte-identical twin
// at packages/agent/shared/portkey-config.js has been removed; memda now
// requires this file directly.

function normalizeHeaderMap(headers) {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return {};
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!key || value == null || value === '') continue;
    out[String(key).toLowerCase()] = String(value);
  }
  return out;
}

function parseCustomHeaders(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return normalizeHeaderMap(value);
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return normalizeHeaderMap(parsed);
  } catch {
    /* expected: custom headers may use legacy newline syntax rather than JSON; parse that form below. */
  }
  const out = {};
  for (const line of value.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (key && val) out[key.toLowerCase()] = val;
  }
  return out;
}

function isPortkeyBaseUrl(baseUrl) {
  return /(^|\.)portkey\.ai(?:\/|$)/i.test(String(baseUrl || ''));
}

function isPortkeyHeaders(headers) {
  const h = parseCustomHeaders(headers);
  return Boolean(
    h['x-portkey-api-key'] ||
    h['x-portkey-provider'] ||
    h['x-portkey-virtual-key'] ||
    h['x-portkey-config']
  );
}

function isPortkeyProviderConfig(config = {}) {
  return isPortkeyBaseUrl(config.baseUrl || config.base_url) || isPortkeyHeaders(config.customHeaders || config.custom_headers);
}

module.exports = {
  normalizeHeaderMap,
  parseCustomHeaders,
  isPortkeyBaseUrl,
  isPortkeyHeaders,
  isPortkeyProviderConfig,
};
