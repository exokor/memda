'use strict';
const S = require('../state');
const pclassify = require('./01-classify');
// The chat-link predicate decides whether a stored (provider, model) link can serve
// a chat call. Resolved from this part (llm/default-fallback/parts/) so the
// relative path is llm/chat-link-eligibility.js. It is a pure, synchronous
// registry/ledger read (no I/O beyond the registry row and one indexed lookup).
const { chatLinkVerdict } = require('../../chat-link-eligibility');



function _configFromRow(row = {}) {
  const config = {};
  if (row.api_key_encrypted) config.apiKey = row.api_key_encrypted;
  if (row.base_url) config.baseUrl = row.base_url;
  if (row.ca_cert_pem) config.caCertPem = row.ca_cert_pem; // The row's private-authority root
  // One runtime header writer — a Portkey route row's bare headers regain `x-portkey-api-key` (llm/portkey.js).
  const headers = S.portkeyRequestHeaders(row);
  if (headers && Object.keys(headers).length > 0) config.customHeaders = headers;
  return config;
}

function _hasEnvKey(type, env = process.env) {
  const names = S._ENV_KEY_BY_TYPE[String(type || '').toLowerCase()] || [];
  return names.some((name) => !!env[name]);
}

function _isCliRoute(route = {}) {
  return !route.provider_id && /-cli$/.test(String(route.runtime_type || route.type || ''));
}

/**
 * Build the ordered candidate chain for the default client.
 *
 * This walks ONLY `deps.routes` (the stored list from
 * `getFallbackRoutes()`), in stored order, and nothing else. A provider not
 * named by a route gets zero automatic traffic — there is no enumeration of
 * `brain.listModelProviders()` here.
 *
 * @param {object} deps
 * @param {object} deps.brain                Memda brain (getModelProviderWithKey).
 * @param {Function} deps.createClient       (type, config) => client.
 * @param {Function} deps.buildPrimary       () => {id,type,client} | null — the user's default,
 *                                            built by client.js with its full auth_method logic.
 * @param {Array<FallbackRoute>} [deps.routes] Stored routes, from getFallbackRoutes({brain,
 *                                            settings}) — order, identity and model_id authority.
 * @param {Function} [deps.isCliAvailable]   (bin) => bool.
 * @param {Function} [deps.buildRowCandidate]
 *   Optional provider-aware resolver for DB rows that need special auth_method
 *   handling (oauth_proxy, claude_cli, codex_cli). Keeps this generic fallback
 *   engine from duplicating provider-specific wiring in client.js.
 * @param {object} [deps.env]
 * @returns {Array<{id,type,label,client,model}>} The ordered chain. It carries a
 *   non-enumerable `.excluded` property: an ordered list of
 *   `{provider_id, model_id, reason}` for every non-CLI stored link that
 *   `chatLinkVerdict` refused. The array itself is unchanged (index 0 is the
 *   user's default when one was built).
 */
function buildDefaultProviderChain(deps = {}) {
  const { brain, createClient, buildPrimary } = deps;
  const isCliAvailable = deps.isCliAvailable || pclassify.isCliBinaryAvailable;
  const buildRowCandidate = typeof deps.buildRowCandidate === 'function' ? deps.buildRowCandidate : null;
  // (type) => default model id for that provider. Fallback providers use their OWN
  // default model, never the primary's. Returns undefined for CLI types (let the CLI choose).
  const resolveModelForType = typeof deps.resolveModelForType === 'function' ? deps.resolveModelForType : () => undefined;
  const env = deps.env || process.env;
  const routes = Array.isArray(deps.routes) ? deps.routes : [];
  const chain = [];
  const seen = new Set();
  const excluded = [];

  function add(cand) {
    if (!cand || !cand.client || !cand.id || seen.has(cand.id)) return;
    seen.add(cand.id);
    chain.push(cand);
  }

  // 1. The user's chosen default (built upstream with full auth handling). When
  // its identity matches routes[0] (the normal case) the loop below dedupes
  // it via `seen`; when it doesn't (should not happen, but this
  // stays safe), the chain still starts with the primary and routes proceed in
  // stored order regardless.
  try {
    const primary = typeof buildPrimary === 'function' ? buildPrimary() : null;
    if (primary && primary.client && primary.id) add(primary);
  } catch {
    /* expected: buildPrimary() is caller-supplied and throws when the user's chosen default
       provider cannot be constructed (missing/undecryptable key, unknown provider type,
       unreachable keychain). That is precisely the case this whole function exists to survive:
       step 2 below still builds a chain from the stored routes and their CLI tail entries. If
       nothing qualifies, the caller gets an empty chain and noEligibleProvidersError() reports
       it as a 503. */
  }

  // 2. The stored list, in stored order. Each route is resolved to a
  // candidate: a provider_id route via getModelProviderWithKey (no
  // same-type primary skip, dedupe by identity only), or a listed CLI-tail
  // route (a CLI candidate is added only when a route names its
  // runtime_type, never unconditionally).
  for (const route of routes) {
    if (!route) continue;
    if (_isCliRoute(route)) {
      const runtimeType = route.runtime_type || route.type;
      const bin = S._CLI_BIN_BY_RUNTIME_TYPE[runtimeType];
      if (!bin || seen.has(runtimeType) || !isCliAvailable(bin)) continue;
      try {
        const client = createClient(runtimeType, {});
        add({
          id: runtimeType,
          type: runtimeType,
          label: S._CLI_LABEL_BY_RUNTIME_TYPE[runtimeType] || runtimeType,
          client,
          model: route.model_id || resolveModelForType(runtimeType),
        });
      } catch {
        /* expected: createClient throws when this CLI provider is not registered in the provider
           registry (bin present on PATH but the provider module failed to load). Skipping this
           one CLI route leaves the rest of the stored list and the primary in the chain; the
           caller only loses this fallback route, and an entirely empty chain is reported as a
           503. */
      }
      continue;
    }
    if (!route.provider_id || seen.has(route.provider_id)) continue;
    let row = null;
    try {
      row = (typeof brain?.getModelProviderWithKey === 'function' && brain.getModelProviderWithKey(route.provider_id)) || null;
    } catch {
      row = null;
      /* expected: brain.getModelProviderWithKey throws when the brain DB is unavailable or
         locked (SQLITE_BUSY) for this one row; `row` stays null so this route is skipped (an unreadable row
         is treated the same as a disabled one) and the loop continues with the
         next stored route. */
    }
    if (!row || !row.enabled) continue; // Missing or disabled card is skipped even though listed
    let cand = null;
    if (buildRowCandidate) {
      try {
        cand = buildRowCandidate(row);
      } catch {
        cand = null;
        /* expected: buildRowCandidate() is the caller's rich constructor (gateway routing,
           OAuth/keychain auth) and throws for a row it cannot resolve. Falling through to the
           generic createClient(row.type, _configFromRow(row)) path below is the declared
           fallback, so this row still gets a chance to enter the chain as a plain
           direct-API-key candidate; only if that also fails is the row skipped. */
      }
    }
    if (!cand) {
      const authMethod = row.auth_method || 'api_key';
      if (authMethod !== 'api_key') continue;
      if (!row.api_key_encrypted && !_hasEnvKey(row.type, env)) continue;
      try {
        cand = { id: row.id || route.provider_id, type: row.type, client: createClient(row.type, _configFromRow(row)) };
      } catch {
        continue;
      }
    }
    // Every non-CLI stored link passes chatLinkVerdict before it
    // is admitted. The primary (step 1) is never evaluated — its route was already
    // deduped away by the `seen.has(route.provider_id)` continue above, so the
    // predicate only ever sees a genuine fallback link. CLI routes returned earlier
    // and are untouched. A refused link is excluded with a named reason and
    // is NOT added to `seen`, so a later route for the same provider with an
    // eligible model can still enter (the stored list is never rewritten).
    const linkModel = route.model_id || resolveModelForType(cand.type || row.type);
    const providerId = row.id || route.provider_id;
    let verdict;
    try {
      verdict = chatLinkVerdict(brain, { providerId, providerType: row.type, modelId: linkModel });
    } catch {
      verdict = { ok: false, reason: 'verdict_error' };
      /* expected: chatLinkVerdict is a synchronous registry/ledger read; it throws when the
         brain exposes no getModelRegistryEntry (or the DB is locked, SQLITE_BUSY). Failing
         closed -- excluding the link and recording its {provider_id, model_id, reason} -- is
         the same stance taken for an unreadable row: an unverifiable link must not be
         admitted to the chain. The caller still gets every other eligible link, and an
         entirely empty chain is reported as the existing 503. */
    }
    if (!verdict.ok) {
      excluded.push({ provider_id: providerId, model_id: linkModel || null, reason: verdict.reason });
      continue;
    }
    add({
      ...cand,
      label: cand.label || row.name || row.type,
      model: linkModel,
    });
  }

  // The chain array keeps its shape; the refusal list rides alongside it as a
  // non-enumerable property so existing consumers (index/length/iteration) are unchanged.
  Object.defineProperty(chain, 'excluded', { value: excluded, enumerable: false });
  return chain;
}
exports._configFromRow = _configFromRow;
exports._hasEnvKey = _hasEnvKey;
exports._isCliRoute = _isCliRoute;
exports.buildDefaultProviderChain = buildDefaultProviderChain;
