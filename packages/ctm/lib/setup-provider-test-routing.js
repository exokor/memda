'use strict';

// Pure decision logic for the legacy `/api/setup/test-provider`
// route (`apiSetupTestProvider` in server.js), pulled out so it is directly
// unit-testable without booting the whole server. Two responsibilities:
//
// 1. `shouldRouteOllamaTestViaOwner` — the hardcoded `fetch('http://
//    localhost:11434/...')` probe that route used for type==='ollama' never
//    looked at the row's base_url OR any CA at all, so a remote/custom
//    Ollama endpoint (the exact scenario a CA exists for — e.g. an internal
//    host behind a reverse proxy) could never be tested from the Edit dialog's Test
//    button. This decides when to route through the same owner-test path
//    (honors base_url + CA via Memda's real client) every other provider
//    type already uses, keeping the friendly "Ollama not reachable at
//    localhost:11434 ... make sure Ollama is running" message for the
//    common default-local case.
// 2. `buildOwnerTestConnectionBody` — the request body sent to Memda's
//    `POST /api/models/test-connection` (the same route the automated
//    tests cover), so the CA field the Edit dialog's Save path accepts is
//    also honored by its own Test button, not just by Save.

const DEFAULT_OLLAMA_BASE_URL_RE = /^https?:\/\/(127\.0\.0\.1|localhost):11434\/?$/i;

function shouldRouteOllamaTestViaOwner({ baseUrl, caCert } = {}) {
  const trimmedBaseUrl = typeof baseUrl === 'string' ? baseUrl.trim() : '';
  const trimmedCaCert = typeof caCert === 'string' ? caCert.trim() : '';
  const isDefaultLocal = !trimmedBaseUrl || DEFAULT_OLLAMA_BASE_URL_RE.test(trimmedBaseUrl);
  return !isDefaultLocal || !!trimmedCaCert;
}

function buildOwnerTestConnectionBody({ type, apiKey, baseUrl, customHeaders, authMethod, caCert } = {}) {
  const body = { type };
  if (apiKey) body.apiKey = apiKey;
  if (baseUrl) body.baseUrl = baseUrl;
  if (customHeaders) body.customHeaders = customHeaders;
  if (authMethod) body.authMethod = authMethod;
  if (typeof caCert === 'string' && caCert.trim()) body.caCert = caCert.trim();
  return body;
}

module.exports = {
  shouldRouteOllamaTestViaOwner,
  buildOwnerTestConnectionBody,
};
