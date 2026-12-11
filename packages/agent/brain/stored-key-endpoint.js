'use strict';

// A provider key that is ALREADY STORED goes only to the endpoint stored beside it. A save that reuses a
// stored key (no key in the request; brain/models.js#saveSetupProvider) while pointing the row at a
// different base URL or CA is refused with `key_reentry_required`, before anything is written, so moving
// a key to a new endpoint always takes re-entering it. `keySource` is the row the reused key came from:
// the row itself, or the same-type row saveSetupProvider copied it from. The same rule binds a DETECTED
// credential in CTM (packages/ctm/lib/api/setup-wizard-handlers.js#resolveCredentialRequest) and
// a stored key on test-connection (http/model-admin-remote.js).

const KEY_REENTRY_REQUIRED = 'key_reentry_required';

function normalizeBaseUrl(value) {
  return (typeof value === 'string' ? value.trim() : '').replace(/\/+$/, '');
}

function normalizeCa(value) {
  return String(value || '').trim();
}

// The endpoint a key is bound to is the ORIGIN it is sent to (scheme, host, port), not the full URL: a
// path change on the same origin (a vendor's coding-plan path, a /v1 suffix) keeps the key with the same
// server, so it is not a move. A row with no base_url sends to its type's vendor default
// (llm/worker-route.js VENDOR_DEFAULT_BASE_URLS, the URL each in-process client falls back to), so that is
// what it is bound to. A type with no known default and no URL resolves to '' and matches only another ''.
function effectiveOrigin(baseUrl, type) {
  let raw = normalizeBaseUrl(baseUrl);
  if (!raw) raw = normalizeBaseUrl(require('../llm/worker-route').VENDOR_DEFAULT_BASE_URLS[String(type || '')] || '');
  if (!raw) return '';
  try {
    const url = new URL(raw);
    return `${url.protocol}//${url.host}`.toLowerCase();
  } catch {
    return `unparsed:${raw}`; // expected: an unparseable URL binds by its exact text
  }
}

function assertStoredKeyEndpointBound({ keySource, storedBaseUrl, storedCaCertPem }) {
  if (!keySource) return;
  if (effectiveOrigin(storedBaseUrl, keySource.type) === effectiveOrigin(keySource.base_url, keySource.type)
    && normalizeCa(storedCaCertPem) === normalizeCa(keySource.ca_cert_pem)) return;
  const error = new Error(`${KEY_REENTRY_REQUIRED}: changing a provider's endpoint or CA needs its key entered again`);
  error.code = KEY_REENTRY_REQUIRED;
  throw error;
}

module.exports = { assertStoredKeyEndpointBound, effectiveOrigin, normalizeBaseUrl, KEY_REENTRY_REQUIRED };
