'use strict';

// The first
// group extracted from _handleHttpRequest's monolithic if/else chain into
// the lib/api-router.js registry (lib/api/services.js's header explains the
// dispatch-only convention this follows). Owns the /api/models/* cluster.
// DISPATCH-ONLY mapping: only available-agents had a method check at the
// legacy call site (`req.method === 'GET'` -- a non-GET request fell through
// to the /api/models proxy-to-Memda fallback, never reaching the handler),
// so it registers as GET here to preserve that exact fallthrough. The other
// three routes took no method check at the call site (they each do their
// own internal req.method branching -- handleAgentVersionsApi in particular
// fans out to six sub-paths by method+pathname), so they register as '*' --
// narrowing them to a single HTTP method here would be a behavior change,
// not a relocation.
// handleAvailableAgentsApi/handleAgentVersionsApi/handleModelsHealthApi/
// handleModelOverviewApi remain top-level functions in server.js (deep
// server.js internals: agent CLI discovery, model registry, Memda health
// probes) -- only the route registration/dispatch wiring moves here.

const { registerApiRoutes } = require('../api-router');
const { readLeadDefault, writeLeadDefault, LeadDefaultError } = require('../lead-default-model');

// The owner default for NEW
// Claude lead sessions is a small JSON body, so this cap is generous (a model id is tens of bytes).
const MAX_BODY_BYTES = 64 * 1024;

// The agent whose new-session default this control owns. The route names it, so the
// response carries it back rather than leaving the client to assume it.
const LEAD_DEFAULT_AGENT = 'claude';

let _deps = null;

function configure({
  handleAvailableAgentsApi,
  handleAvailableAgentsEnabledApi,
  handleAgentVersionsApi,
  handleModelsHealthApi,
  handleModelOverviewApi,
  broadcastDataChanged,
  invalidateLeadModelOptions,
  // The two settings accessors (core `settings` KV), the session-free lead-options read
  // (`lib/lead-model-switch-runtime.js` exposes `getForAgent` as `service.leadOptionsForAgent`), the
  // shared JSON body reader, and the optional diagnostics sink. Injected — never required here — so
  // this module keeps its one configure() seam.
  getSetting = null,
  setSetting = null,
  leadOptionsForAgent = null,
  readJsonRequestBody = null,
  sendJsonResponse = null,
  reportError = null,
} = {}) {
  _deps = {
    handleAvailableAgentsApi,
    handleAvailableAgentsEnabledApi,
    handleAgentVersionsApi,
    handleModelsHealthApi,
    handleModelOverviewApi,
    broadcastDataChanged,
    invalidateLeadModelOptions,
    getSetting,
    setSetting,
    leadOptionsForAgent,
    readJsonRequestBody,
    sendJsonResponse,
    reportError,
  };
}

// The module's own JSON writer, with the shared sendJsonResponse as an override — the same shape
// lib/api/pool-config.js uses, so the handlers run unchanged under a bare res in unit tests.
function _send(res, status, payload) {
  if (_deps && typeof _deps.sendJsonResponse === 'function') return _deps.sendJsonResponse(res, status, payload);
  const body = JSON.stringify(payload || {});
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
  return undefined;
}

// REPORT (never throw): a corrupt/unreadable default row is "no default" — exactly today's behaviour
// — and the reason goes to the injected sink when one is wired.
function _reportLeadDefaultError(error) {
  const sink = _deps && _deps.reportError;
  if (typeof sink !== 'function') return;
  try { sink(error); } catch { /* expected: a diagnostics sink must never break the read */ }
}

// The Claude rows the picker would show, or null when the shared options read cannot answer. The row
// list is what both validation (PUT) and the choice list (GET) are built from, so a failed read is a
// 503 for the caller rather than a silently empty candidate set.
async function _claudeOptions() {
  if (!_deps || typeof _deps.leadOptionsForAgent !== 'function') {
    return { status: 503, body: { ok: false, code: 'lead_options_unavailable' } };
  }
  const result = await _deps.leadOptionsForAgent(LEAD_DEFAULT_AGENT);
  if (!result || typeof result !== 'object' || result.status !== 200 || !result.body) {
    return result && typeof result === 'object' && result.status
      ? result
      : { status: 503, body: { ok: false, code: 'lead_options_unavailable' } };
  }
  return result;
}

// GET /api/models/lead-default  ->  200 { ok, agent, default, cli_default, options:[{value,label}] }
async function handleLeadDefaultGet(req, res) {
  if (req && typeof req.resume === 'function') req.resume(); // discard any request body
  const options = await _claudeOptions();
  if (options.status !== 200) return _send(res, options.status, options.body);
  const rows = Array.isArray(options.body.rows) ? options.body.rows : [];
  const def = readLeadDefault({ getSetting: _deps.getSetting, onError: _reportLeadDefaultError });
  return _send(res, 200, {
    ok: true,
    agent: LEAD_DEFAULT_AGENT,
    default: def,
    cli_default: options.body.cli_default === undefined ? null : options.body.cli_default,
    options: rows.map((row) => ({ value: row.value, label: row.label })),
  });
}

// PUT /api/models/lead-default  body { model }  ->  200 { ok, default }
//   | 400 { ok:false, code:'invalid_model' | 'model_not_offered' | 'invalid_body' }
//   | 413 { ok:false, code:'body_too_large' }   | 503 { ok:false, code:'lead_default_write_failed' }
async function handleLeadDefaultPut(req, res) {
  let body = null;
  if (typeof _deps.readJsonRequestBody !== 'function') {
    return _send(res, 503, { ok: false, code: 'lead_default_write_failed' });
  }
  try {
    body = await _deps.readJsonRequestBody(req, { limitBytes: MAX_BODY_BYTES });
  } catch (error) {
    if (String(error && error.message) === 'request_body_too_large') {
      return _send(res, 413, { ok: false, code: 'body_too_large' });
    }
    return _send(res, 400, { ok: false, code: 'invalid_body' }); // expected: unparseable JSON is a client error
  }
  // `model: null` is a real body (clear the default). A body object with no OWN `model` key is
  // malformed, so an accidental `{}` can never silently clear the owner's default.
  if (!body || typeof body !== 'object' || Array.isArray(body)
      || !Object.prototype.hasOwnProperty.call(body, 'model')) {
    return _send(res, 400, { ok: false, code: 'invalid_body' });
  }
  const options = await _claudeOptions();
  if (options.status !== 200) return _send(res, options.status, options.body);
  const rows = Array.isArray(options.body.rows) ? options.body.rows : [];
  try {
    const stored = await writeLeadDefault({ model: body.model }, { setSetting: _deps.setSetting, options: rows });
    return _send(res, 200, { ok: true, default: stored });
  } catch (error) {
    if (error instanceof LeadDefaultError) return _send(res, 400, { ok: false, code: error.code });
    _reportLeadDefaultError(error);
    return _send(res, 503, { ok: false, code: 'lead_default_write_failed' });
  }
}

// Memda -> CTM: Memda changed the model registry or pricing on its own (a
// scheduled sync, gateway discovery, identity re-key). Tell every browser to drop
// its cached price list and model lookups, and drop the server-side Lead-options
// cache (it serves GET /api/sessions/:id/lead-model/options from Memda's
// coding catalog, so it must not survive a registry change). Registered in the
// 'api-authorized-early' phase so the generic res.end wrapper in server.js does
// not add a second `internal` broadcast on top of this one.
function handleModelRegistryChanged(req, res) {
  req.resume();
  _deps.broadcastDataChanged('model-registry', 'changed');
  // Unguarded on purpose (same as the other deps above): a configure() that drops this dep must
  // fail the notify loudly, never silently skip the invalidation (the Clear 503 lesson). The
  // wiring tests in tests/lead-model-options-cache.test.js and tests/api-health-route.test.js go
  // through the real configure(), so a drop fails the suite before it ships.
  _deps.invalidateLeadModelOptions();
  res.writeHead(204);
  res.end();
}

function register() {
  registerApiRoutes('models', [
    { method: 'GET', path: '/api/models/available-agents', handler: (req, res) => _deps.handleAvailableAgentsApi(res) },
    // The per-agent enable switch's write side, beside its read. Registered
    // in the DEFAULT 'api' phase (no `phase` key), i.e. the same dispatch every other write route in
    // lib/api/*.js uses -- apiRouter.dispatchApi() is reached from server/parts/11-authorize-ws.js
    // strictly AFTER _authorizeHttpRequest, so this route sits behind the identical CTM credential
    // wall as the GET above it. `*`-vs-`GET` matches the file's dispatch-only convention: the GET
    // keeps its single method because that is what the legacy chain checked; a NEW route has no
    // legacy fallthrough to preserve, so it registers the one method it implements.
    { method: 'POST', path: '/api/models/available-agents/enabled', handler: (req, res) => _deps.handleAvailableAgentsEnabledApi(req, res) },
    { method: '*', path: '/api/models/agent-versions', handler: (req, res, url) => _deps.handleAgentVersionsApi(req, res, url) },
    { method: '*', path: '/api/models/agent-versions/check', handler: (req, res, url) => _deps.handleAgentVersionsApi(req, res, url) },
    { method: '*', path: '/api/models/agent-versions/plan', handler: (req, res, url) => _deps.handleAgentVersionsApi(req, res, url) },
    { method: '*', path: '/api/models/agent-versions/upgrade-jobs', handler: (req, res, url) => _deps.handleAgentVersionsApi(req, res, url) },
    { method: '*', path: '/api/models/agent-versions/upgrade-job', handler: (req, res, url) => _deps.handleAgentVersionsApi(req, res, url) },
    { method: '*', path: '/api/models/agent-versions/auto-update', handler: (req, res, url) => _deps.handleAgentVersionsApi(req, res, url) },
    { method: '*', path: '/api/models/agent-versions/upgrade', handler: (req, res, url) => _deps.handleAgentVersionsApi(req, res, url) },
    { method: '*', path: '/api/models/health', handler: (req, res) => _deps.handleModelsHealthApi(req, res) },
    { method: '*', path: '/api/models/overview', handler: (req, res, url) => _deps.handleModelOverviewApi(req, res, url) },
    // The owner default for NEW Claude lead sessions. Custom methods (GET read / PUT
    // write) — this is NEW surface, so there is no legacy handleApi branch to delete and no
    // fallthrough to preserve. Auth rows live in lib/auth-rules/init/02.js (read/false/never and
    // admin/true/remote, both peerControl) — a route with no rule is 403 auth_rule_missing.
    { method: 'GET', path: '/api/models/lead-default', handler: (req, res) => handleLeadDefaultGet(req, res) },
    { method: 'PUT', path: '/api/models/lead-default', handler: (req, res) => handleLeadDefaultPut(req, res) },
    {
      phase: 'api-authorized-early',
      method: 'POST',
      path: '/api/internal/model-registry/changed',
      handler: handleModelRegistryChanged,
    },
  ]);
  require('./usage').register();
}

module.exports = {
  configure,
  register,
  handleModelRegistryChanged,
  handleLeadDefaultGet,
  handleLeadDefaultPut,
};
