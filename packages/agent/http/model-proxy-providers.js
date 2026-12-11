'use strict';

const { jsonResponse } = require('./api-utils');
const { buildWorkerRoute, upstreamApisForRow, routeDeploymentConfigRevision, routeReasoningLevelsForRow } = require('../llm/worker-route');
const errorSink = require('../lib/error-sink');
const { strFlag } = require('../lib/env-flags');
const { hasInternalCallerProof } = require('@memda/shared/internal-caller-proof');
// The proxy-refusal hint for the loopback_only 403 below.
const { proxyRefusalNotice } = require('@memda/shared/request-provenance');

// The Memda service token these on-box leaves prove against. Injected by a test; in a real run
// it is the same MEMDA_API_TOKEN every other /api route authenticates with. An EMPTY token means
// no proof can ever match, so the caller-proof gate below refuses (fail-closed).
function _memdaToken(token) {
  return typeof token === 'string' ? token : strFlag('MEMDA_API_TOKEN', '');
}

// Defence in depth behind the loopback gate: CTM's generic proxy dials Memda from 127.0.0.1 and
// attaches CTM's own bearer on behalf of REMOTE callers, so loopback + a valid bearer cannot by
// itself distinguish a direct token-holder call from a proxied one. The proof — an HMAC only a
// token holder computes and no proxy adds — can. Anything that fails it is refused with a constant
// body: nothing here names a provider, a key or any other secret.
function _refuseUnprovenCaller(res, sendOnce) {
  const body = { error: 'internal_caller_proof_required' };
  if (typeof sendOnce === 'function') sendOnce(body, 403);
  else jsonResponse(res, body, 403);
  return true;
}

function handleModelProxyProvidersFeed(req, res, url, {
  readBrain,
  isLoopbackRequest,
  brainAvailable,
  errorStatus,
  token,
} = {}) {
  if (url.pathname !== MODEL_PROXY_PROVIDERS_PATH || req.method !== 'GET') return false;

  let attempted = false;
  let closed = false;
  const responseClosed = () => closed || res.destroyed || res.writableEnded || res.headersSent || attempted;
  const sendOnce = (body, status) => {
    if (responseClosed()) return false;
    attempted = true;
    jsonResponse(res, body, status);
    return true;
  };
  if (typeof isLoopbackRequest !== 'function' || !isLoopbackRequest(req)) {
    // Status and error unchanged; the body names a local-proxy cause (hint +
    // message) only when the refusal is one this machine can explain.
    sendOnce({ error: 'loopback_only', ...(proxyRefusalNotice(req) || {}) }, 403);
    return true;
  }
  if (!hasInternalCallerProof(req, _memdaToken(token))) return _refuseUnprovenCaller(res, sendOnce);
  if (!brainAvailable) {
    sendOnce({ error: 'Brain not available' }, 503);
    return true;
  }
  if (responseClosed()) return true;

  const onClose = () => { closed = true; };
  res.once('close', onClose);
  void (async () => {
    try {
      const providers = [];
      let profileFactsReported = false;
      const rows = await readBrain('listModelProviders');
      for (const row of rows) {
        if (responseClosed()) return;
        if (Number(row.enabled) !== 1) continue;
        const fullRow = await readBrain('getModelProviderWithKey', [row.id]);
        if (responseClosed()) return;
        if (!fullRow) continue;
        const capabilityRows = await readBrain('listWorkerRouteCapabilities', [{ provider_id: row.id }]);
        if (responseClosed()) return;
        let profileFacts = { metadata_status: 'unavailable' };
        try {
          const classified = upstreamApisForRow(fullRow);
          const protocol = classified.upstream_apis[0];
          const routeConfigRevision = routeDeploymentConfigRevision({ row: fullRow, capabilityRows });
          // The route's CLI-expressible effort levels, resolved from the
          // same row the route descriptor is built from, so the brain's deployment
          // facts carry them (they were always [] — the levels never reached CTM's
          // Codex model catalog). The per-(route, wire model) half is
          // derived inside the deployment projection from `protocol` (the only
          // serializable route fact that survives this read's JSON IPC hop).
          const routeReasoningLevels = routeReasoningLevelsForRow(fullRow);
          profileFacts = await readBrain('workerRouteProfileFacts', [row.id, protocol, routeConfigRevision, { routeReasoningLevels }]);
        } catch {
          profileFacts = { metadata_status: 'unavailable' };
          if (!profileFactsReported) {
            profileFactsReported = true;
            errorSink.report('api-memda', 'model_proxy_provider_profile_facts', new Error('Worker profile facts read failed'));
          }
        }
        if (responseClosed()) return;
        const route = buildWorkerRoute(fullRow, { includeSecrets: true, capabilityRows, profileFacts });
        if (route.routable === true) providers.push(route);
      }
      sendOnce({ providers }, 200);
    } catch (error) {
      errorSink.report('api-memda', 'model_proxy_provider_feed', new Error('Provider feed failed'));
      try {
        sendOnce({ error: 'Failed to list providers' }, errorStatus(error));
      } catch {
        errorSink.report('api-memda', 'model_proxy_provider_feed_reply', new Error('Provider feed response failed'));
      }
    } finally {
      res.removeListener('close', onClose);
    }
  })();
  return true;
}

// `GET /api/memda/internal/
// delegate-defaults` — the box's own /delegate picks, for the hub that is asking what the box can
// serve. Loopback-only under the SAME guard as the provider feed above (the values are not secrets —
// CTM asks for them over its own loopback Memda client — but a row here names a route on this
// machine, and the feed's rule is that this surface is never reachable from off-box).
//
// It answers ONLY the two `default:*` rows ("the two default:* rows of delegate_model_prefs
// and nothing for session:*"): a `session:<ctm_session_id>` row is another user's in-flight pick and
// is never part of "what can this box serve".
const DELEGATE_DEFAULT_AGENTS = Object.freeze(['claude', 'codex']);

/** The two default rows, in `{ agent, lane, model, routeId }` shape. Absent rows are omitted. */
function _readDelegateDefaults() {
  const store = require('../brain/delegate-model-prefs-store');
  const db = require('../brain').getDb();
  const rows = [];
  for (const agent of DELEGATE_DEFAULT_AGENTS) {
    const row = store.getDelegatePref(db, `default:${agent}`);
    if (!row) continue;
    rows.push({
      agent,
      lane: String(row.lane || ''),
      model: String(row.model || ''),
      routeId: String(row.route_id || ''),
    });
  }
  return rows;
}

function handleDelegateDefaultsFeed(req, res, url, {
  isLoopbackRequest,
  brainAvailable,
  readDefaults,
  errorStatus,
  token,
} = {}) {
  if (url.pathname !== DELEGATE_DEFAULTS_PATH || req.method !== 'GET') return false;
  if (typeof isLoopbackRequest !== 'function' || !isLoopbackRequest(req)) {
    // The loopback_only refusal names a local-proxy cause when there is one.
    jsonResponse(res, { error: 'loopback_only', ...(proxyRefusalNotice(req) || {}) }, 403);
    return true;
  }
  if (!hasInternalCallerProof(req, _memdaToken(token))) return _refuseUnprovenCaller(res);
  if (!brainAvailable) {
    jsonResponse(res, { error: 'Brain not available' }, 503);
    return true;
  }
  try {
    const defaults = (typeof readDefaults === 'function' ? readDefaults : _readDelegateDefaults)();
    jsonResponse(res, { ok: true, defaults: Array.isArray(defaults) ? defaults : [] }, 200);
  } catch (error) {
    errorSink.report('api-memda', 'delegate_defaults_feed', new Error('Delegate default read failed'));
    jsonResponse(res, { error: 'Failed to read delegate defaults' }, typeof errorStatus === 'function' ? errorStatus(error) : 500);
  }
  return true;
}

// ---------------------------------------------------------------------------------------------
// The ONE place a
// provider credential leaves Memda, and only to loopback.
//
// "Use on <box>" copies ONE hub route (with its key) onto a machine the user paired, on an explicit
// click. The key lives only in `model_providers.api_key_encrypted`, and the hub's CTM reads it
// through this leaf — never through a browser-facing route — then hands it to the box over the
// hub's own peer credential. The copy is per-route and user-initiated, never a bulk
// export, never a sync.
//
// The row is an ALLOWLIST, not a copy of the DB row: exactly the fields the raw upsert route
// accepts (http/model-admin.js's `POST /api/models/providers` → brain/models.js's
// `upsertModelProvider`, whose destructuring is id/name/type/baseUrl/apiKeyEncrypted/customHeaders/
// enabled/caCertPem/maxOutputTokens/reasoningField/reasoningEffortDefault, with the route accepting
// the snake_case aliases for the three config columns and `caCert` for the PEM). Custom headers,
// usage/health counters and every derived column stay behind. Nothing here is logged: the error
// paths write fixed strings, and the response is the only carrier of the key, to a loopback socket.
// ---------------------------------------------------------------------------------------------

const PROVIDER_EXPORT_PATH = '/api/memda/internal/provider-export';
const MODEL_PROXY_PROVIDERS_PATH = '/api/memda/internal/model-proxy-providers';
const DELEGATE_DEFAULTS_PATH = '/api/memda/internal/delegate-defaults';
// The three leaf paths, exported so a test can exercise them without spelling the product directory
// name in a literal of its own (tools/layout-literal-lint.js fails any NEW test-file layout literal).
const INTERNAL_FEED_PATHS = Object.freeze({
  modelProxyProviders: MODEL_PROXY_PROVIDERS_PATH,
  delegateDefaults: DELEGATE_DEFAULTS_PATH,
  providerExport: PROVIDER_EXPORT_PATH,
});
/** Longest accepted `id` query value. A longer one cannot name a row, so it is the same 404. */
const MAX_EXPORT_ID_CHARS = 200;
/** Per-field bound for the exported strings — mirrors the shapes the admin routes accept. */
const EXPORT_FIELD_CHARS = Object.freeze({
  id: 200, name: 200, type: 60, base_url: 500, auth_method: 60, api_key: 512, ca_cert_pem: 70000,
});

/** `value` as a bounded string, or null when absent/not a string. Never throws, never logs. */
function _exportString(value, max) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, max);
}

/**
 * The exported row for `id`: an allowlist of the raw upsert's own field names (the snake_case
 * spellings `POST /api/models/providers` maps explicitly), plus the credential under `api_key` — the
 * wire name the box's `POST /api/models/import` validates and maps onto its own upsert call.
 * The key is the ONLY secret here; `ca_cert_pem` is trust material the route's sibling write also
 * carries, and it is omitted when the row has none.
 *
 * @returns {object|null} null when the row does not exist
 */
function _exportRowFor(row) {
  if (!row || typeof row !== 'object') return null;
  const id = _exportString(row.id, EXPORT_FIELD_CHARS.id);
  if (!id) return null;
  const exported = { id };
  for (const [key, column] of [
    ['name', 'name'],
    ['type', 'type'],
    ['base_url', 'base_url'],
    ['auth_method', 'auth_method'],
  ]) {
    const value = _exportString(row[column], EXPORT_FIELD_CHARS[key]);
    if (value !== null) exported[key] = value;
  }
  const apiKey = _exportString(row.api_key_encrypted, EXPORT_FIELD_CHARS.api_key);
  if (apiKey !== null) exported.api_key = apiKey;
  // `enabled` is an INTEGER column (0/1) in the brain; the import row speaks the same boolean the
  // upsert takes, so a 0 is forwarded as false rather than as a truthy number.
  exported.enabled = !(row.enabled === 0 || row.enabled === false);
  if (Number.isInteger(row.max_output_tokens) && row.max_output_tokens > 0) {
    exported.max_output_tokens = row.max_output_tokens;
  }
  const reasoningField = _exportString(row.reasoning_field, 60);
  if (reasoningField !== null) exported.reasoning_field = reasoningField;
  const reasoningEffort = _exportString(row.reasoning_effort_default, 40);
  if (reasoningEffort !== null) exported.reasoning_effort_default = reasoningEffort;
  const caCertPem = _exportString(row.ca_cert_pem, EXPORT_FIELD_CHARS.ca_cert_pem);
  if (caCertPem !== null) exported.ca_cert_pem = caCertPem;
  return exported;
}

/**
 * `GET /api/memda/internal/provider-export?id=<id>` — the hub's CTM reads ONE row WITH its
 * key through this leaf, so the copy leg never has to reach into the brain itself. Loopback only,
 * with the same guard and the same refusals as the two leaves above; an unknown id is a 404 that
 * carries no row, and every failure reply is a constant (a DB error must not become a message or a
 * leaked row).
 */
function handleProviderExport(req, res, url, {
  readBrain,
  isLoopbackRequest,
  brainAvailable,
  errorStatus,
  token,
} = {}) {
  if (url.pathname !== PROVIDER_EXPORT_PATH || req.method !== 'GET') return false;
  if (typeof isLoopbackRequest !== 'function' || !isLoopbackRequest(req)) {
    // The loopback_only refusal names a local-proxy cause when there is one.
    jsonResponse(res, { error: 'loopback_only', ...(proxyRefusalNotice(req) || {}) }, 403);
    return true;
  }
  if (!hasInternalCallerProof(req, _memdaToken(token))) return _refuseUnprovenCaller(res);
  if (!brainAvailable) {
    jsonResponse(res, { error: 'Brain not available' }, 503);
    return true;
  }
  const id = String(url.searchParams.get('id') || '');
  if (!id || id.length > MAX_EXPORT_ID_CHARS) {
    jsonResponse(res, { error: 'Provider not found' }, 404);
    return true;
  }
  void (async () => {
    try {
      const row = await readBrain('getModelProviderWithKey', [id]);
      const exported = _exportRowFor(row);
      if (!exported) {
        jsonResponse(res, { error: 'Provider not found' }, 404);
        return;
      }
      jsonResponse(res, { ok: true, row: exported }, 200);
    } catch (error) {
      errorSink.report('api-memda', 'provider_export', new Error('Provider export read failed'));
      jsonResponse(res, { error: 'Failed to read provider' }, typeof errorStatus === 'function' ? errorStatus(error) : 500);
    }
  })();
  return true;
}

module.exports = { handleModelProxyProvidersFeed, handleDelegateDefaultsFeed, handleProviderExport, INTERNAL_FEED_PATHS };
