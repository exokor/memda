'use strict';

// Route table for the model proxy. A route is built from ONE worker-route
// contract row (packages/agent/llm/worker-route.js's buildWorkerRoute output, fed
// over the admin channel as `upstream_apis` / `base_url` / `headers` /
// `reasoning_params`. Memda decides protocol and builds
// ready-to-send headers; this module only validates the contract and
// dispatches by `upstream_apis` (selectUpstream). NEVER sniffs base_url or
// headers to guess protocol, and NEVER constructs an Authorization/x-api-key
// header itself (keys live only in the proxy's memory, forwarded
// verbatim from the contract, never logged).

const { POLICY_MAX_OUTPUT_TOKENS_PER_REQUEST: DEFAULT_MAX_OUTPUT_TOKENS } = require('./output-cap');
const DEFAULT_REASONING_EFFORT = 'medium';
const localTokenCount = require('./local-token-count');
const { validateModelDeployments, modelDeploymentsHash } = require('@memda/shared/coding-model-deployment');

const ANTHROPIC_OAUTH_ALIAS = 'anthropic-oauth';

const ANTHROPIC_MESSAGES_API = 'anthropic-messages';
const OPENAI_RESPONSES_API = 'openai-responses';
const OPENAI_CHAT_API = 'openai-chat';
const VALID_UPSTREAM_APIS = new Set([ANTHROPIC_MESSAGES_API, OPENAI_RESPONSES_API, OPENAI_CHAT_API]);
const HARNESS_PROTOCOLS = Object.freeze({
  'claude-code': new Set([ANTHROPIC_MESSAGES_API, OPENAI_CHAT_API]),
  'codex-cli': new Set([OPENAI_RESPONSES_API, OPENAI_CHAT_API]),
});
const REASONING_LEVELS = ['low', 'medium', 'xhigh', 'off'];
const PROTECTED_REASONING_KEYS = new Set(['model', 'messages', 'tools', 'tool_choice', 'max_tokens', 'stream', 'stream_options', 'input', 'instructions']);

// A model_providers
// row's reasoning_effort_default is user-authored free text (or absent), so
// this is the one place that turns it into a value the proxy actually
// understands. null/undefined/'' -> 'medium' (today's implicit default);
// 'off'/false -> 'off' (explicit opt-out); one of the recognized levels ->
// itself; anything else unrecognized -> 'medium' (fail safe to the current
// default rather than propagate a typo'd string to the upstream call).
const VALID_REASONING_EFFORTS = new Set(['low', 'medium', 'xhigh']);

function normalizeEffortDefault(v) {
  if (v === null || v === undefined || v === '') return DEFAULT_REASONING_EFFORT;
  if (v === 'off' || v === false) return 'off';
  if (VALID_REASONING_EFFORTS.has(v)) return v;
  return DEFAULT_REASONING_EFFORT;
}

function _isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function _invalid(field, message) {
  const err = new Error(`route contract invalid: ${field} ${message}`);
  err.code = 'route_contract_invalid';
  return err;
}

function _hasProtectedReasoningOverride(mapping) {
  return _isPlainObject(mapping) && Object.values(mapping).some((parameters) => _isPlainObject(parameters)
    && Object.keys(parameters).some((key) => PROTECTED_REASONING_KEYS.has(key)));
}

/**
 * @param {object} adminRoute worker-route contract row: {id, type, routable, upstream_apis,
 *   base_url, headers, ca_cert_pem, max_output_tokens, reasoning_field,
 *   reasoning_effort_default, reasoning_params:{low,medium,xhigh,off}}
 * @returns {{alias:string, baseUrl:string, headers:object, caPem:string|null, maxOutputTokens:number,
 *   reasoningField:string, reasoningEffortDefault:string, upstreamApis:string[], reasoningParams:object}}
 */
function buildRoute(adminRoute) {
  const row = adminRoute || {};
  if (!row.id) {
    throw _invalid('id', 'is required');
  }
  const upstreamApis = row.upstream_apis;
  if (!Array.isArray(upstreamApis) || upstreamApis.length === 0 || !upstreamApis.every((a) => VALID_UPSTREAM_APIS.has(a))) {
    throw _invalid('upstream_apis', 'must be a non-empty array of anthropic-messages|openai-responses|openai-chat');
  }
  const baseUrl = row.base_url;
  if (typeof baseUrl !== 'string' || !/\/v\d+$/.test(baseUrl)) {
    throw _invalid('base_url', 'must be a string whose path ends in /v<digits>');
  }
  const headers = row.headers;
  if (!_isPlainObject(headers) || !Object.values(headers).every((v) => typeof v === 'string')) {
    throw _invalid('headers', 'must be a plain object of string values');
  }
  const reasoningParams = row.reasoning_params;
  if (!_isPlainObject(reasoningParams) || !REASONING_LEVELS.every((level) => _isPlainObject(reasoningParams[level]))) {
    throw _invalid('reasoning_params', 'must be an object with low|medium|xhigh|off objects');
  }
  if (_hasProtectedReasoningOverride(reasoningParams)) throw _invalid('reasoning_params', 'must not override protected request fields');
  const workerCapabilities = Array.isArray(row.worker_capabilities) ? row.worker_capabilities.map((c) => ({ ...c })) : [];
  let modelDeployments;
  if (Object.hasOwn(row, 'model_deployments') && row.model_deployments !== null) {
    try { modelDeployments = validateModelDeployments(row.model_deployments, { providerId: String(row.id), routeId: String(row.id) }); }
    catch (error) { throw _invalid('model_deployments', error.message); }
  }
  if (modelDeployments !== undefined && !/^[a-f0-9]{64}$/.test(row.metadata_revision || '')) {
    throw _invalid('metadata_revision', 'is required with model_deployments');
  }
  if (modelDeployments !== undefined && modelDeploymentsHash(modelDeployments) !== row.metadata_revision) {
    throw _invalid('metadata_revision', 'does not match model_deployments');
  }
  if (row.metadata_revision != null && (typeof row.metadata_revision !== 'string' || !/^[a-f0-9]{64}$/.test(row.metadata_revision))) {
    throw _invalid('metadata_revision', 'must be a lowercase SHA-256 digest');
  }
  return {
    alias: String(row.id),
    baseUrl,
    headers: { ...headers },
    caPem: row.ca_cert_pem || null,
    maxOutputTokens: Number.isFinite(row.max_output_tokens) ? row.max_output_tokens : DEFAULT_MAX_OUTPUT_TOKENS,
    maxOutputTokensConfigured: Number.isFinite(row.max_output_tokens) ? row.max_output_tokens : null,
    // A route without a configured reasoning_field is null = "detect"
    // -- NOT a forced 'reasoning'. Forcing 'reasoning' made reasoningFieldsFor
    // skip its detect list, so DeepSeek/GLM's streamed `reasoning_content` was
    // dropped (0 thinking blocks in routed Claude transcripts).
    reasoningField: row.reasoning_field || null,
    reasoningEffortDefault: normalizeEffortDefault(row.reasoning_effort_default),
    upstreamApis: [...upstreamApis],
    reasoningParams: {
      low: { ...reasoningParams.low },
      medium: { ...reasoningParams.medium },
      xhigh: { ...reasoningParams.xhigh },
      off: { ...reasoningParams.off },
    },
    workerCapabilities,
    executionProfiles: _isPlainObject(row.execution_profiles) ? { ...row.execution_profiles } : {},
    maxOutputTokensFacts: _isPlainObject(row.max_output_tokens_facts) ? { ...row.max_output_tokens_facts } : {},
    // Display-only per-model rates from the Memda feed. Never
    // consulted by admission/renewal/stop (source pin spend-never-enforced).
    pricing: _isPlainObject(row.pricing) ? { ...row.pricing } : {},
    ...(modelDeployments !== undefined ? { modelDeployments } : {}),
    ...(row.metadata_revision ? { metadataRevision: row.metadata_revision } : {}),
    metadataAvailable: row.metadata_status === 'unavailable' ? false : modelDeployments !== undefined,
  };
}

// ── in-memory table ──────────────────────────────────────────────────────
let _routes = new Map();

// What CTM last pushed, kept so a handoff
// SUCCESSOR can start with its predecessor's table instead of an empty one. The failure this exists for:
// an upgrade restart hands off to a successor whose table is empty until CTM's next push lands, and a
// routed request arriving inside that window answers
// `unknown route alias` -- terminal for @anthropic-ai/sdk, which never retries a 404.
//
// It is a COPY of the rows, never the caller's array and never a second authority: `_routes` is still
// what getRoute() reads, and CTM's next setRoutes() is still a full replace.
let _lastAdminRows = [];
// Whether THIS process ever ran setRoutes(). The difference between "not configured yet"
// and "this alias really is unknown" (today's terminal 404). module load is the only thing that starts it
// false; see resetRoutes().
let _loaded = false;

// Test-only injection point for the built-in route's baseUrl lets a
// test point anthropic-oauth at a local stub instead of the real api.anthropic.com,
// without env vars or duplicating the route-building logic. Production code never
// calls this.
let _oauthLegacyBaseUrlOverride = null;

function setOauthLegacyBaseUrlForTests(url) {
  _oauthLegacyBaseUrlOverride = url || null;
}

function _oauthLegacyRoute() {
  // authMode:'oauth' tells anthropic-face._passthrough to resolve an
  // OAuth Bearer (via the resolver threaded in from oauth-proxy.js — same function the
  // legacy no-/r/-prefix path uses) instead of forwarding with route.headers = {} (which
  // was reaching api.anthropic.com with NO Authorization at all).
  return {
    alias: ANTHROPIC_OAUTH_ALIAS,
    baseUrl: _oauthLegacyBaseUrlOverride || 'https://api.anthropic.com/v1',
    headers: {},
    caPem: null,
    maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
    maxOutputTokensConfigured: null,
    reasoningField: null,
    reasoningEffortDefault: DEFAULT_REASONING_EFFORT,
    upstreamApis: [ANTHROPIC_MESSAGES_API],
    reasoningParams: { low: {}, medium: {}, xhigh: {}, off: {} },
    authMode: 'oauth',
  };
}

/**
 * A deep copy of the raw admin rows. The rows arrive as JSON over the admin channel, so a JSON
 * round-trip is the honest copy (and the only one that cannot alias this process's own objects into a
 * successor, nor a caller's array into `_lastAdminRows`).
 * @param {Array<object>} rows
 * @returns {Array<object>}
 */
function _deepCopyRows(rows) {
  if (!Array.isArray(rows)) return [];
  try {
    return JSON.parse(JSON.stringify(rows));
  } catch (err) {
    /* REPORT: rows that cannot round-trip (a cycle, a BigInt, a function) are not route rows. The table
       itself is built from the rows as given, so this costs only the handoff CARRY, and a setRoutes()
       call that was about to succeed must not be failed by its own bookkeeping. */
    console.warn(`[model-proxy] route rows not carried: ${(err && err.message) || 'unserializable'}`);
    return [];
  }
}

/**
 * Full replace of the route table (POST /_admin/routes). Always keeps the
 * built-in anthropic-oauth alias available even if not included in the push,
 * so legacy /r/anthropic-oauth/... callers keep working.
 * @param {Array<object>} adminRoutes
 */
function setRoutes(adminRoutes) {
  // Remember what CTM pushed (a copy), and that this process now HAS a table. Both are
  // recorded before the rows are built, so a table of rejected rows still counts as "loaded" -- CTM
  // spoke, and an alias missing from what it said is a configuration error, not a boot gap.
  _lastAdminRows = _deepCopyRows(adminRoutes);
  _loaded = true;
  const next = new Map();
  const warned = new Set();
  for (const row of Array.isArray(adminRoutes) ? adminRoutes : []) {
    try {
      const route = buildRoute(row);
      next.set(route.alias, route);
    } catch (err) {
      /* REPORT: a malformed contract row must not take down the whole table; the
         admin caller is expected to have validated upstream, so a rejection here
         is surfaced via console.warn (once per alias per call) rather than thrown. */
      if (err && err.code === 'route_contract_invalid') {
        const alias = (row && row.id) || '<unknown>';
        if (!warned.has(alias)) {
          warned.add(alias);
          console.warn(`[model-proxy] route skipped alias=${alias} reason=${err.message}`);
        }
      }
    }
  }
  _routes = next;
}

// getRoute() always computes the built-in anthropic-oauth route fresh (never a Map
// snapshot) so setOauthLegacyBaseUrlForTests() takes effect immediately regardless of
// call order against setRoutes()/resetRoutes() — a stale cached baseUrl here is exactly
// how the test first broke (the override was set AFTER resetRoutes() had
// already baked the old baseUrl into the Map).
function getRoute(alias) {
  if (alias === ANTHROPIC_OAUTH_ALIAS) return _oauthLegacyRoute();
  return _routes.get(alias) || null;
}

function routeCount() {
  // +1 for the always-available built-in anthropic-oauth route (no longer stored in
  // the Map itself; see getRoute()).
  return _routes.size + 1;
}

function resetRoutes() {
  _routes = new Map();
  // Back to the pristine "this process has never been told a table" state, so resetRoutes() +
  // unknownAliasReply() answers the boot-gap 503 again rather than the terminal 404.
  _lastAdminRows = [];
  _loaded = false;
}

/**
 * The raw admin rows setRoutes() was last given, as a copy -- what a handoff successor starts
 * from. [] before any setRoutes() in this process (nothing was ever pushed, so there is nothing to carry).
 * @returns {Array<object>}
 */
function exportAdminRows() {
  return _deepCopyRows(_lastAdminRows);
}

/** Whether THIS process ever loaded a route table (see unknownAliasReply). */
function hasLoaded() {
  return _loaded;
}

/**
 * The reply for a request whose alias is not in the table.
 *
 * Before CTM has ever pushed a table, this proxy is merely NOT CONFIGURED YET and the caller must
 * retry: `@anthropic-ai/sdk` retries 408/409/429/>=500 and obeys `x-should-retry`, but never retries a
 * 404 -- which is exactly how one boot-window miss kills delegated workers. Once a
 * table HAS loaded, an unknown alias is a real configuration error and stays the terminal 404 it always was.
 * @param {string} alias
 * @returns {{status:number, headers:object, type:string, code:string, message:string}}
 */
function unknownAliasReply(alias) {
  if (!_loaded) {
    return {
      status: 503,
      headers: { 'x-should-retry': 'true', 'retry-after-ms': '1000', 'retry-after': '1' },
      type: 'overloaded_error',
      code: 'routes_not_loaded',
      message: 'model proxy is starting: routes not loaded yet',
    };
  }
  return {
    status: 404,
    headers: {},
    type: 'not_found_error',
    code: 'route_unknown',
    message: `unknown route alias: ${alias}`,
  };
}

/**
 * The ONE writer of the unknown-alias reply, so oauth-proxy.js's branch stays a single call and the
 * status, the retry headers and the body are decided together (the reply is the fix, and it
 * must not be re-derived per call site). The envelope is the FACE module's own, so the 404 path is the
 * byte-for-byte body faceModule.notFound() sent before this change, and the 503 path speaks the same
 * dialect on whichever face the caller used.
 * @param {import('http').ServerResponse} res
 * @param {{writeJson:Function, errorEnvelope:Function}} faceModule the face that answered this path
 * @param {string} alias
 */
function writeUnknownAliasReply(res, faceModule, alias) {
  const reply = unknownAliasReply(alias);
  for (const [header, value] of Object.entries(reply.headers)) res.setHeader(header, value);
  faceModule.writeJson(res, reply.status, faceModule.errorEnvelope(reply.type, reply.message));
}

// Which client face(s) can serve a route, and how. `face` is the
// client-facing wire shape ('anthropic' | 'responses'); the return value
// tells the face's handle() whether to byte-passthrough or chat-translate,
// or that the route cannot be served from that face at all (null).
function _workerCapability(route, model, harness, now = Date.now()) {
  if (!route || typeof model !== 'string') return { capability: null, invalid: false };
  const records = (route.workerCapabilities || []).filter((c) => c && c.model_id === model && c.harness === harness);
  if (!records.length) return { capability: null, invalid: false };
  if (records.length !== 1) return { capability: null, invalid: true };
  const [record] = records;
  if (record.state === 'quarantined') return { capability: null, invalid: true };
  if (!['conformant', 'production'].includes(record.state)) return { capability: null, invalid: false };
  const expiry = Date.parse(record.expires_at);
  if (Number.isFinite(expiry) && expiry <= now) return { capability: null, invalid: false };
  const valid = records.filter((c) => ['conformant', 'production'].includes(c.state)
    && Number.isSafeInteger(c.revision) && c.revision > 0
    && Number.isFinite(Date.parse(c.expires_at)) && Date.parse(c.expires_at) > now
    && ['claude-code', 'codex-cli'].includes(c.harness)
    && HARNESS_PROTOCOLS[c.harness]?.has(c.generation_protocol)
    && ['upstream', 'local-estimate', 'unsupported'].includes(c.count_tokens_mode)
    && (c.max_output_tokens === null || (Number.isSafeInteger(c.max_output_tokens) && c.max_output_tokens > 0))
    && (c.reasoning_field === null || (typeof c.reasoning_field === 'string' && c.reasoning_field.length > 0))
    // Reasoning replay is the default for EVERY chat-translate harness
    // (null means replay), so an explicit 'text' is accepted for claude-code AND
    // codex-cli -- but only when the capability actually translates to chat, and
    // only with a safe, configured reasoning field. Any other truthy value is
    // rejected; the field schema is unchanged (null now means replay).
    && (c.reasoning_replay === undefined || c.reasoning_replay === null || c.reasoning_replay === 'text')
    && (c.reasoning_replay !== 'text' || (c.generation_protocol === OPENAI_CHAT_API
      && typeof c.reasoning_field === 'string' && c.reasoning_field.length > 0
      && localTokenCount.isSafeReasoningField(c.reasoning_field)))
    && localTokenCount.isValidProfile(c.count_tokenizer, c.count_tokens_mode)
    && (c.count_tokenizer === undefined || c.count_tokenizer === null
      || (c.harness === 'claude-code' && [ANTHROPIC_MESSAGES_API, OPENAI_CHAT_API].includes(c.generation_protocol)))
    && !_hasProtectedReasoningOverride(c.effort_params)
    && (c.effort_params === null || _isPlainObject(c.effort_params)));
  if (records.length !== 1 || valid.length !== 1) return { capability: null, invalid: true };
  return { capability: valid[0], invalid: false };
}

function workerCapabilityForModel(route, model, harness = 'claude-code', { now = Date.now() } = {}) {
  return _workerCapability(route, model, harness, now);
}

function selectUpstream(route, face, model) {
  const harness = face === 'anthropic' ? 'claude-code' : face === 'responses' ? 'codex-cli' : null;
  const { capability, invalid } = _workerCapability(route, model, harness);
  if (invalid) return null;
  if (capability) {
    if (face === 'anthropic') {
      if (capability.generation_protocol === ANTHROPIC_MESSAGES_API) return { mode: 'passthrough', api: ANTHROPIC_MESSAGES_API, capability };
      if (capability.generation_protocol === OPENAI_CHAT_API) return { mode: 'chat-translate', api: OPENAI_CHAT_API, capability };
      return null;
    }
    if (face === 'responses') {
      if (capability.generation_protocol === OPENAI_RESPONSES_API) return { mode: 'passthrough', api: OPENAI_RESPONSES_API, capability };
      if (capability.generation_protocol === OPENAI_CHAT_API) return { mode: 'chat-translate', api: OPENAI_CHAT_API, capability };
      return null;
    }
  }
  const apis = (route && route.upstreamApis) || [];
  if (face === 'anthropic') {
    if (apis.includes(ANTHROPIC_MESSAGES_API)) return { mode: 'passthrough', api: ANTHROPIC_MESSAGES_API };
    if (apis.includes(OPENAI_CHAT_API)) return { mode: 'chat-translate', api: OPENAI_CHAT_API };
    return null;
  }
  if (face === 'responses') {
    if (apis.includes(OPENAI_RESPONSES_API)) return { mode: 'passthrough', api: OPENAI_RESPONSES_API };
    if (apis.includes(OPENAI_CHAT_API)) return { mode: 'chat-translate', api: OPENAI_CHAT_API };
    return null;
  }
  return null;
}

// Initialize with just the legacy route.
resetRoutes();

module.exports = {
  ANTHROPIC_OAUTH_ALIAS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_REASONING_EFFORT,
  normalizeEffortDefault,
  buildRoute,
  setRoutes,
  exportAdminRows,
  hasLoaded,
  unknownAliasReply,
  writeUnknownAliasReply,
  getRoute,
  routeCount,
  resetRoutes,
  selectUpstream,
  workerCapabilityForModel,
  setOauthLegacyBaseUrlForTests,
};
