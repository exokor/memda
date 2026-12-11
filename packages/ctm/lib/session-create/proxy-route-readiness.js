'use strict';

// The proxy route readiness helpers
// (route resolve + servability, health wait, route push, upstream probe) used to live private to
// lib/session-create/delegate-worker.js. They are moved here VERBATIM so a lead launch
// (lib/session-create/lead-route-launch.js) can reuse the exact same fail-closed sequence before
// spawning. DelegateError moves here too (re-exported from delegate-worker so existing imports
// keep working).

const proxyHold = require('./proxy-hold');

const DEFAULT_ROUTE_ALIAS = 'anthropic-oauth';
const DEFAULT_MODEL = 'claude-sonnet-5';
// The route-registry read is bounded. A refused connection still fails fast; this
// bound only covers a hung Memda (which previously left the delegate call parked indefinitely).
const ROUTE_REGISTRY_TIMEOUT_MS = 5000;
const READINESS_PROBE_TIMEOUT_MS = 8000;
const READINESS_BUDGET_MS = 12000; // must cover a slow-TLS gateway (round trips of a few seconds)
// A single probe attempt against a
// multihomed upstream can transiently pick the one
// address that's momentarily unreachable while the others are fine -- one retry after a
// short, fixed delay, still inside the SAME readiness budget, catches that without
// meaningfully changing the readiness budget (sized for slow-TLS gateways, 3-5s round trips).
const PROBE_RETRY_DELAY_MS = 300;

class DelegateError extends Error {
  constructor(code, status, message, extra) {
    super(message || code);
    this.name = 'DelegateError';
    this.code = code;
    this.status = status;
    // 'route_throttled' carries reason/retry_after_ms/until/recent_throttles/route
    // alongside {error, detail} -- lib/api/sessions.js's
    // handleDelegateSession catch spreads this onto the 503 body.
    this.extra = extra || null;
  }
}

// createProxyRouteReadiness({ getDeps }) returns the four readiness steps bound to a deps getter.
// getDeps() must return { listProviders, oauthProxySupervisor }.
function createProxyRouteReadiness({ getDeps } = {}) {
  if (typeof getDeps !== 'function') throw new TypeError('createProxyRouteReadiness: getDeps required');

  // Enabled-provider validation (route_unknown / route_disabled) uses the SAME redacted
  // GET /api/models/providers feed CTM already calls for the UI (deps.listProviders) --
  // existence/enabled-state only, never a key. The always-on built-in `anthropic-oauth`
  // alias is not a model_providers row and is treated as always enabled.
  //
  // A route must also be SERVABLE for the requesting agent before any proxy push/probe/token
  // mint happens -- fail closed before spawn, never after. `apis` comes from the redacted
  // provider row's `upstream_apis`; the two-line predicate below is the CTM-side twin
  // of packages/agent/llm/worker-route.js's servableAgents() -- CTM cannot require Memda's module
  // (separate packages), so it is duplicated here deliberately, not re-derived, and pinned
  // against the real Memda module by a truth-table test (see tests/delegate-worker-route-
  // servability.test.js).
  async function resolveRoute({ route, model, agent, harness = agent === 'codex' ? 'codex-cli' : 'claude-code', signal }) {
    if (signal?.aborted) throw signal.reason || new Error('route resolution aborted');
    const alias = route || DEFAULT_ROUTE_ALIAS;
    // The built-in anthropic-oauth alias needs no route push and is always available
    // via the existing OAuth passthrough -- baseUrl: null skips the upstream probe below
    // (Probes a route's configured upstream; this one has none of its own to probe). It
    // only ever speaks the anthropic-messages wire, so it cannot serve a codex spawn.
    if (alias === DEFAULT_ROUTE_ALIAS) {
      const resolvedModel = model || DEFAULT_MODEL;
      if (agent === 'codex') {
        throw new DelegateError(
          'route_not_servable', 400,
          `route "${DEFAULT_ROUTE_ALIAS}" (anthropic-messages) cannot serve agent "codex"`,
        );
      }
      return { alias, model: resolvedModel, baseUrl: null, upstreamApis: ['anthropic-messages'], executionProfile: null, maxOutputTokensFact: null, routeConfiguredMaxOutput: null };
    }
    // DEFAULT_MODEL only applies to the built-in route above. Every other route has no
    // per-route default model -- fail closed BEFORE any I/O (listProviders) so a missing model
    // never silently falls back to a model the route may not even serve.
    if (!model) {
      throw new DelegateError(
        'model_required', 400,
        `route "${alias}" needs an explicit model (no per-route default); pass model, or omit route for the built-in default`,
      );
    }
    const deps = getDeps();
    let providers = [];
    try {
      // A caller that passed no signal gets a bounded one -- a hung Memda must not
      // leave the readiness sequence parked (it is charged against a 12 s budget, but the read
      // itself had no ceiling). A caller signal always wins.
      providers = await deps.listProviders({ signal: signal || AbortSignal.timeout(ROUTE_REGISTRY_TIMEOUT_MS) });
    } catch (err) {
      // A FAILED READ of the route
      // registry is not "this alias does not exist". `route_unknown` is reserved for the registry
      // ANSWERING without the row (below). The new code deliberately stays OUT of
      // lib/session-create/subagent-pick.js's UNSERVABLE_ROUTE_CODES, so the launch records
      // `{kind:'none', reason:'read_failed', detail}` ("Memda didn't answer at launch")
      // instead of an unservable pick; lead-route-launch.js passes the unmapped code through.
      // The refusal carries a `hold` episode so the lead can wait on the same
      // outage instead of treating it as a permanent refusal.
      const detail = `route registry unavailable while resolving "${alias}": ${err.message}`;
      throw new DelegateError('route_registry_unavailable', 503, detail, { hold: proxyHold.noteUnavailable({ code: 'route_registry_unavailable', detail }) });
    }
    const row = (providers || []).find((p) => p && p.id === alias);
    if (!row) throw new DelegateError('route_unknown', 400, `unknown route alias: ${alias}`);
    if (row.enabled === false || row.enabled === 0) throw new DelegateError('route_disabled', 400, `route is disabled: ${alias}`);
    if (row.routable === false) {
      throw new DelegateError('route_not_routable', 400, `route "${alias}" is not routable: ${row.unroutable_reason || 'unknown'}`);
    }
    const apis = Array.isArray(row.upstream_apis) ? row.upstream_apis : [];
    // Twin of packages/agent/llm/worker-route.js servableAgents(): claude <= anthropic-messages or
    // openai-chat; codex <= openai-responses or openai-chat. A row with no upstream_apis at
    // all (old feed shape, or a genuinely unroutable row) fails closed to route_not_servable.
    const servable = agent === 'codex'
      ? (apis.indexOf('openai-responses') !== -1 || apis.indexOf('openai-chat') !== -1)
      : (apis.indexOf('anthropic-messages') !== -1 || apis.indexOf('openai-chat') !== -1);
    if (!servable) {
      throw new DelegateError(
        'route_not_servable', 400,
        `route "${alias}" (${apis.join(',') || 'no upstream_apis'}) cannot serve agent "${agent}"`,
      );
    }
    const modelDeployments = Array.isArray(row.model_deployments) ? row.model_deployments : null;
    const deployment = modelDeployments?.find((item) => item && item.routeId === alias && item.wireModelId === model && item.providerId === alias) || null;
    return { alias, model, baseUrl: String(row.base_url || row.baseUrl || ''), upstreamApis: apis, workerCapabilities: Array.isArray(row.worker_capabilities) ? row.worker_capabilities : [], executionProfile: row.execution_profiles?.[model]?.[harness] ?? null, maxOutputTokensFact: row.max_output_tokens_facts?.[model] ?? null, routeConfiguredMaxOutput: row.max_output_tokens ?? null, deployment, routeMetadataRevision: row.metadata_revision || null, metadataUnavailable: row.metadata_status === 'unavailable' || modelDeployments === null };
  }

  // Readiness has to happen in THREE separate steps,
  // not two, and in this exact order:
  //   1. waitForProxyHealth -- is the proxy process up at all.
  //   2. pushRoutesIfNeeded -- a freshly-(re)started proxy (or one that never saw a push) has
  //      an EMPTY route table; a non-builtin alias's own admin-channel reachability probe
  //      (step 3) would 404 route_unknown against that empty table if it ran first -- the
  //      exact bug this fixes (a fresh proxy always 503'd upstream_unready "(route_unknown)"
  //      because the old code probed BEFORE pushing).
  //   3. probeUpstream -- now the table is populated, probeRoute can actually resolve
  //      the alias. Only after all three succeed does createWorkerSession mint a token.
  // Each step is charged against the SAME caller-tracked wall-clock budget (READINESS_BUDGET_MS
  // end to end) rather than each getting a fresh fixed window -- a cold proxy start eating most
  // of the budget in step 1 correctly starves steps 2/3's timeouts instead of the whole call
  // silently exceeding the 2.5s target.
  async function waitForProxyHealth(budgetMs, signal) {
    const deps = getDeps();
    const timeout = Math.max(1, Math.min(READINESS_PROBE_TIMEOUT_MS, budgetMs));
    const proxyReady = await deps.oauthProxySupervisor.waitForHealth({ timeoutMs: timeout, signal });
    if (!proxyReady) throw new DelegateError('proxy_unready', 503, 'oauth-proxy is not healthy', { hold: proxyHold.noteUnavailable({ code: 'proxy_unready', detail: 'oauth-proxy is not healthy' }) });
  }

  // The proxy's route table is pushed only
  // from server.js's provider-mutation hooks -- a freshly-(re)started proxy (or one that just
  // never saw a push) has an empty table, so a non-builtin alias would 404 at /r/<alias>/...
  // A full replace, so repeating it per delegate is idempotent; skipped for the always-available
  // built-in anthropic-oauth alias, which needs no route push. This is a plain admin
  // call -- it's still charged against the readiness budget, it just has no probe-style
  // timeout parameter of its own to cap.
  async function pushRoutesIfNeeded(alias, signal) {
    if (alias === DEFAULT_ROUTE_ALIAS) return;
    const deps = getDeps();
    try {
      await deps.oauthProxySupervisor.pushRoutesNow({ signal });
    } catch (err) {
      const detail = `route push failed: ${err.message}`;
      throw new DelegateError('proxy_unready', 503, detail, { hold: proxyHold.noteUnavailable({ code: 'proxy_unready', detail }) });
    }
    // A successful push is proof of an authenticated admin channel and a readable route
    // store, so the episode is over -- waiters wake with `route_clear` instead of waiting out
    // their timer.
    proxyHold.noteAvailable();
  }

  // The upstream reachability probe itself has to run inside the PROXY
  // (oauthProxySupervisor.probeRoute -> GET /_admin/routes/<alias>/probe), never here --
  // delegate-worker.js only ever sees the REDACTED provider feed (deps.listProviders), which
  // carries no key and no ca_cert_pem, so a probe fired from this process could never
  // TLS-verify a private-CA upstream (e.g. a route behind a private Caddy CA) even
  // though the real routed traffic (which the proxy dials with the route's caPem) reaches it
  // fine. The proxy is the one process holding that PEM per route. budgetMs is whatever's left
  // of the overall readiness budget after steps 1+2 -- floored at 500ms so a nearly-
  // exhausted budget doesn't starve the probe to ~0.
  // Turns one probe response's {error, errors:[{code,address,port}]}
  // into the `code@address` (or bare `code` when address is unknown) detail string that
  // goes in the 503 -- the whole point of carrying `errors` through at all is so THIS
  // message names the actual failing address(es), never just one opaque code.
  function formatProbeDetail(probeResult, fallbackMessage) {
    const errors = probeResult && Array.isArray(probeResult.errors) ? probeResult.errors : null;
    if (errors && errors.length) {
      return errors.map((e) => `${(e && e.code) || 'unknown'}${e && e.address ? '@' + e.address : ''}`).join(', ');
    }
    if (probeResult && probeResult.error) return probeResult.error;
    return fallbackMessage || 'unknown';
  }

  async function probeUpstream({ alias, baseUrl, budgetMs, signal }) {
    if (!baseUrl) return; // the built-in anthropic-oauth alias has no upstream of its own to probe
    const deps = getDeps();
    const deadline = Date.now() + Math.max(500, Number(budgetMs) || 0);
    const attemptDetails = [];
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (signal?.aborted) throw signal.reason || new Error('upstream probe aborted');
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const timeout = Math.max(500, Math.min(READINESS_PROBE_TIMEOUT_MS, remaining));
      let probeResult = null;
      try {
        probeResult = await deps.oauthProxySupervisor.probeRoute(alias, { timeoutMs: timeout, signal });
      } catch (err) {
        attemptDetails.push(`attempt ${attempt}: ${err.message}`);
      }
      if (probeResult && probeResult.reachable === true) return;
      if (probeResult) attemptDetails.push(`attempt ${attempt}: ${formatProbeDetail(probeResult)}`);
      if (attempt === 1) {
        if (deadline - Date.now() <= PROBE_RETRY_DELAY_MS) break; // no budget left for a retry
        await new Promise((resolve) => setTimeout(resolve, PROBE_RETRY_DELAY_MS));
      }
    }
    throw new DelegateError('upstream_unready', 503, `upstream not reachable: ${baseUrl} (${attemptDetails.join('; ') || 'unknown'})`);
  }

  return { resolveRoute, waitForProxyHealth, pushRoutesIfNeeded, probeUpstream };
}

// The singleton delegate-worker.configure() creates, exposed so a lead launch (lead-route-launch.js)
// reuses the exact same configured instance. Before delegate-worker.configure runs this is null.
let _leadRouteReadiness = null;

function setLeadRouteReadiness(instance) {
  _leadRouteReadiness = instance || null;
  return _leadRouteReadiness;
}

function getLeadRouteReadiness() {
  return _leadRouteReadiness;
}

module.exports = {
  createProxyRouteReadiness,
  DelegateError,
  setLeadRouteReadiness,
  getLeadRouteReadiness,
  DEFAULT_ROUTE_ALIAS,
  DEFAULT_MODEL,
  ROUTE_REGISTRY_TIMEOUT_MS,
  READINESS_PROBE_TIMEOUT_MS,
  READINESS_BUDGET_MS,
  PROBE_RETRY_DELAY_MS,
};
