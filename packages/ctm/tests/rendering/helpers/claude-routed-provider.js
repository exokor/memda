'use strict';

// The ROUTE LEAF DATA for a routed Lead pick on a Claude session, served to the real CTM server.
//
// CTM resolves a routed pick from two Memda reads and one route push, all of them real code in this
// repo (lib/oauth-proxy-supervisor.js _fetchProviderRoutes/pushRoutesNow,
// lib/session-create/proxy-route-readiness.js resolveRoute, lib/coding-catalog-route.js
// findCatalogRoute, lib/harness-model-profile.js for the Claude-side profile) -- so the ONLY thing
// this helper fakes is Memda itself:
//
//   internal model-proxy-providers  the routable route row (the feed the supervisor pushes to the
//                                   production oauth-proxy)
//   /api/models/providers           the redacted provider row (existence/enabled/routable/
//                                   upstream_apis for resolveRoute)
//   /api/models/coding-catalog      the identity-grouped catalog item whose routes[] carry the
//                                   (route_id, wire model) pair
//   anything else                   a bounded JSON 404 -- a Memda outage is a supported state, so an
//                                   unlisted read degrades exactly as production does
//
// plus one loopback synthetic upstream (GET /v1/models -> 200, and a canned chat completion) that the
// production proxy's route probe and a routed target's own traffic reach. No credentials, no real
// provider, no private source: the deployment is synthetic and the wire model is a fixture id.

const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');

const { modelDeploymentsHash } = require('@memda/shared/coding-model-deployment');
const { waitFor } = require('../../../../../tools/wait-for');
const {
  getServerInfo, stopFakeMemdaServer, ensureFakeMemdaServer, _reserveFreePortPair,
} = require('./dev-server');
const { pagedCodingCatalogResponse } = require('./paged-registry');
// The loopback synthetic upstream is shared code now -- tests/helpers/synthetic-route-
// upstream.js owns it (same paths, same canned SYNTHETIC_ROUTED_TURN) and scripts/dev-route-fixture.js
// serves it too. This file keeps only the Memda route-leaf fixture around it.
const { startSyntheticUpstream, sendJson } = require('../../../scripts/dev-route-fixture/synthetic-route-upstream');

// The synthetic route identity. providerId === routeId is REQUIRED by
// proxy-route-readiness.resolveRoute (it matches deployment.providerId === alias), and the catalog
// item's route provider_id must name the same row.
const ROUTE_ID = 'claude-synthetic-modal';
const WIRE_MODEL_ID = 'deepseek-v4p1-flash';
const IDENTITY_ID = 'deepseek/deepseek-v4.1-flash';
// A bounded hang guard for the connect probe below -- never a synchronization sleep: a connect that
// neither lands nor fails must not be able to hold a caller open forever.
const CONNECT_PROBE_ABORT_MS = 5_000;
const CATALOG_FIXTURE = path.join(__dirname, '..', '..', '..', '..', 'shared', 'test-fixtures',
  'coding-catalog-routed-item.json');

function deploymentFixture() {
  return {
    version: 1,
    providerId: ROUTE_ID,
    routeId: ROUTE_ID,
    wireModelId: WIRE_MODEL_ID,
    identityId: IDENTITY_ID,
    // A synthetic facts revision: the route metadata hash CTM compares is computed from this
    // deployment with the shared helper production uses.
    factsRevision: 'e'.repeat(64),
    protocol: 'openai-chat',
    contextTokens: 1048576,
    inputTokens: null,
    maxOutputTokens: 4096,
    limitsSource: 'vendor',
    sourceKey: 'render-synthetic-route',
    observedAt: '2026-10-24T00:00:00.000Z',
    inputModalities: ['text'],
    toolCalling: true,
    // The five Claude CLI levels an anthropic-messages passthrough route publishes
    // (the producer shape). `reasoning_params` above stays the chat-translate fragment map.
    reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  };
}

// The committed routed catalog item (packages/shared/test-fixtures/coding-catalog-routed-item.json), with its
// two real gateway providers replaced by the ONE synthetic route, so the pair the picker draws is the
// pair this fixture can actually serve. Every identity/display/reasoning field comes from the fixture.
function catalogItem() {
  const item = JSON.parse(fs.readFileSync(CATALOG_FIXTURE, 'utf8'));
  const first = Array.isArray(item.routes) ? item.routes[0] : {};
  return {
    ...item,
    catalog_id: `${ROUTE_ID}|${WIRE_MODEL_ID}`,
    route_provider_id: ROUTE_ID,
    route_provider_name: 'Synthetic Modal',
    route_connection_kind: 'openai-compatible',
    route_label: 'routes via synthetic provider',
    preferred_registry_id: `${ROUTE_ID}:${WIRE_MODEL_ID}`,
    route_count: 1,
    routes: [{ ...first, provider_id: ROUTE_ID, provider_name: 'Synthetic Modal', model_id: WIRE_MODEL_ID,
      connection_kind: 'openai-compatible', source: 'synthetic', has_key: true }],
  };
}

// The route row as the internal feed publishes it: the supervisor forwards these fields verbatim to
// the production proxy's /_admin/routes, so this is the route contract, not a mock of CTM.
function routeRow(baseUrl) {
  const deployment = deploymentFixture();
  return {
    id: ROUTE_ID,
    type: 'openai-compatible',
    base_url: baseUrl,
    headers: {},
    routable: true,
    has_key: true,
    upstream_apis: ['openai-chat'],
    reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
    worker_capabilities: [],
    execution_profiles: {},
    max_output_tokens_facts: {},
    pricing: {},
    model_deployments: [deployment],
    metadata_revision: modelDeploymentsHash([deployment]),
    metadata_status: 'ready',
  };
}

function closeServer(server) {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

/**
 * The fake Memda (route leaf data) on the RENDER HARNESS'S OWN PAIRED MEMDA PORT (`memdaPort`, the
 * live CTM child's frozen `MEMDA_PORT`), plus its synthetic upstream. No new port is invented: the
 * harness's fake Memda double is stopped first and restored on teardown, exactly the pattern
 * tests/rendering/scenarios/memda-session-real-message.spec.js uses for its own stub.
 *
 * It ALSO owns a separate PROXY/NATIVE port pair for this fixture's route: CTM's production
 * supervisor reads `OAUTH_PROXY_PORT` at load (lib/oauth-proxy-supervisor.js DEFAULT_PORT), and the
 * render env sets none, so without it the CTM-managed proxy child would bind the shared developer
 * default (3459) and a routed switch would be refused `proxy_unhealthy`. The pair comes from the
 * render harness's own broker-leased allocator (`_reserveFreePortPair`, canonical
 * `pickAdjacentPorts`) and is deliberately DISTINCT from the harness's CTM/Memda pair. `env` is
 * merged into every `restartServer` env; the broker lease keeps owning both numbers after the held
 * sockets are released in `start()`.
 *
 * `start()`/`stop()` are separate because a `restartServer` re-spawns the harness pair (which binds
 * the Memda port), so a caller brackets each restart with them:
 *
 *   const provider = await startClaudeRoutedProvider(t);
 *   await restartServer({ env: { ...base, ...provider.env } });
 *   await provider.start();
 */
async function startClaudeRoutedProvider() {
  const port = Number(getServerInfo().memdaPort || (Number(getServerInfo().port) + 1));
  // Allocated (and HELD) before the first restartServer, because the CTM child needs
  // OAUTH_PROXY_PORT on its command line; released in start(), just before the first source launch
  // can make the readiness path spawn the proxy.
  let pair = await _reserveFreePortPair();
  const proxyPort = pair.port;
  const nativeProxyPort = pair.memdaPort;
  let upstream = null;
  let server = null;
  const reads = [];
  let row = null;
  let restored = false;

  async function releasePorts() {
    if (!pair) return;
    const held = pair;
    pair = null;
    await held.closeCtm();
    await held.closeMemda();
  }

  // The SUPPORTED stop for the CTM-managed proxy child of THIS pair: the real
  // POST /api/setup/oauth-proxy/stop route (lib/api/setup.js:236). Never a PID kill, never a port
  // sweep -- and only ever for a proxy this CTM's own supervisor PROVES it is running on OUR allocated
  // port: GET /api/setup/oauth-proxy/status reports the port the supervisor was configured with
  // (lib/oauth-proxy-supervisor.js status()), so a boot that never saw this fixture's env (a restart
  // that failed before OAUTH_PROXY_PORT was installed) can never be made to stop a different, shared
  // proxy. Every outcome is REPORTED as a value; the caller decides.
  async function stopProxy() {
    let info = null;
    try { info = getServerInfo(); } catch { return { ok: false, action: 'no_server_info' }; }
    const base = `http://127.0.0.1:${info.port}`;
    let status = null;
    try {
      const res = await fetch(`${base}/api/setup/oauth-proxy/status`);
      try { status = await res.json(); } catch { status = null; }
    } catch (error) {
      // CTM itself is gone: nothing of ours can still be supervised by it, so report and let the port
      // probe below decide whether this fixture left a listener behind.
      return { ok: false, action: 'ctm_unreachable', reason: String(error?.message || error).slice(0, 120) };
    }
    const running = status?.running === true;
    const reportedPort = status?.port == null ? null : Number(status.port);
    if (!running) return { ok: true, action: 'already_stopped', reportedPort };
    if (reportedPort !== proxyPort) {
      return { ok: false, action: 'not_ours', reportedPort, pid: status?.pid ?? null };
    }
    try {
      const res = await fetch(`${base}/api/setup/oauth-proxy/stop`, { method: 'POST' });
      let body = null;
      try { body = await res.json(); } catch { body = null; }
      if (!res.ok || body?.ok === false) return { ok: false, action: 'stop_refused', status: res.status, body };
      return { ok: true, action: 'stopped', status: res.status, body };
    } catch (error) {
      return { ok: false, action: 'stop_failed', reason: String(error?.message || error).slice(0, 120) };
    }
  }

  // A CONNECT probe, never a bind probe (H-8: nothing here may occupy a port to test it) and never a
  // PID kill. ONLY ECONNREFUSED proves the listener is gone: a live listener accepts (false), and any
  // other error (a reset, an abort) is REJECTED rather than read as closure, because "something went
  // wrong on the connect" is not evidence that nothing is listening and a silent false here would turn
  // a leaked listener into a green run. The connect is bounded by an abort deadline (a hang guard) and
  // the socket is always destroyed exactly once.
  function isPortClosed(port) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const socket = net.connect({
        port, host: '127.0.0.1', signal: AbortSignal.timeout(CONNECT_PROBE_ABORT_MS),
      });
      const finish = (settle, value) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        settle(value);
      };
      socket.once('connect', () => finish(resolve, false));
      socket.once('error', (error) => {
        if (error && error.code === 'ECONNREFUSED') return finish(resolve, true);
        return finish(reject, new Error(`connect probe on port ${port} failed with `
          + `${error?.code || error?.name || String(error)}: not proof that the listener closed`));
      });
    });
  }

  // Both listeners of this fixture's pair must REALLY be gone (the proxy's own port and the native
  // mTLS port it derives at boundPort + 1) before a caller restarts CTM on top of them. Condition-
  // waited, never slept on; `waitFor`'s default deadline is the hang guard, not a verdict.
  async function waitForOwnPortsClosed() {
    for (const [name, port] of [['proxy', proxyPort], ['native', nativeProxyPort]]) {
      await waitFor(async () => ((await isPortClosed(port)) ? true : null),
        { label: `the fixture's own ${name} port ${port} to close` });
    }
  }

  async function start() {
    if (server) return api;
    restored = false;
    // The harness's double owns this port until now; hand it over (and verify the port is really free).
    await stopFakeMemdaServer();
    upstream = await startSyntheticUpstream({ wireModelId: WIRE_MODEL_ID });
    row = routeRow(`http://127.0.0.1:${upstream.port}/v1`);
    server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://fixture.invalid');
      reads.push({ method: req.method, path: url.pathname });
      if (req.method !== 'GET') return sendJson(res, 404, { error: 'not_found', path: url.pathname });
      if (url.pathname === '/api/memda/internal/model-proxy-providers') {
        return sendJson(res, 200, { providers: [row] });
      }
      if (url.pathname === '/api/models/providers') {
        return sendJson(res, 200, { providers: [row], catalog_status: 'ok', catalog_warnings: [] });
      }
      if (url.pathname === '/api/models/coding-catalog') {
        const paged = pagedCodingCatalogResponse(req.url, {
          source: 'catalog',
          generated_at: '2026-10-24T00:00:00.000Z',
          models: [catalogItem()],
          providers: [row],
          counts: { models: 1, providers: 1, configured_routes: 1, live: 0 },
        });
        return sendJson(res, paged.status, paged.body);
      }
      if (url.pathname === '/api/models/coding-availability') {
        return sendJson(res, 200, { ok: true, available: true, models: [catalogItem()] });
      }
      if (url.pathname === '/api/memda/status') {
        return sendJson(res, 200, { ok: true, memda_provider: 'synthetic', memda_model: WIRE_MODEL_ID });
      }
      return sendJson(res, 404, { error: 'not_found', path: url.pathname });
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    // Only NOW is the broker lease's socket pair released: CTM's proxy is spawned on demand by the
    // route-readiness path (waitForProxyHealth/pushRoutesIfNeeded), which no launch can reach before
    // the first session/Apply. The lease still owns both numbers for this file.
    await releasePorts();
    return api;
  }

  async function stop() {
    // Idempotent: a caller may stop explicitly before a restart and again from its own finally.
    if (restored && !server) return { ok: true, action: 'already_restored' };
    // The broker hold this fixture took is handed back FIRST: when start() never ran (or a restart
    // failed before the env was installed) those two sockets are still OPEN, and the closure probe
    // below would then be waiting for this fixture's OWN hold to disappear -- a self-deadlock until the
    // hang guard. releasePorts() is idempotent and also runs in the finally, so this can never leave
    // the pair held.
    await releasePorts();
    // Stop THIS fixture's proxy through the real CTM route FIRST, so nothing is left running on the
    // pair (and so the next CTM boot can claim it); then prove the pair is really released; then hand
    // the Memda port back to the harness. Every one of those steps runs even when an earlier one
    // failed, so a refused stop can never also strand this fixture's own servers or held sockets.
    let proxyStop = null;
    try {
      proxyStop = await stopProxy();
    } catch (error) {
      proxyStop = { ok: false, action: 'stop_threw', reason: String(error?.message || error).slice(0, 160) };
    }
    let probe = null;
    try {
      await waitForOwnPortsClosed();
      probe = { closed: true };
    } catch (error) {
      probe = { closed: false, reason: String(error?.message || error).slice(0, 200) };
    } finally {
      await closeServer(server);
      await closeServer(upstream?.server);
      server = null;
      upstream = null;
      restored = true;
      await releasePorts();
      // Give the harness's double its port back (a later restartServer/freshServerForFile must find a
      // consistent pair record on this same port).
      await ensureFakeMemdaServer();
    }
    // No fire-and-forget success: a listener still answering on the pair is a fixture leak and fails by
    // name, together with the stop report that explains why it was not reclaimed.
    if (!probe.closed) {
      throw new Error(`claude routed fixture: proxy stop reported ${JSON.stringify(proxyStop)}`
        + ` and this fixture's own ports did not close (${probe.reason})`);
    }
    return { ...proxyStop, portsClosed: true };
  }

  const api = {
    port,
    /**
     * The one env the CTM child needs for this fixture's own proxy. The native mTLS port is DERIVED
     * by the proxy itself as `boundPort + 1` (oauth-proxy.js start()), so it stays the same across
     * every restart of this pair and is reported below for assertions rather than configured.
     */
    env: { OAUTH_PROXY_PORT: String(proxyPort) },
    proxyPort,
    nativeProxyPort,
    get upstreamPort() { return upstream ? upstream.port : null; },
    get baseUrl() { return row ? row.base_url : null; },
    get row() { return row; },
    item: catalogItem(),
    reads,
    get upstreamRequests() { return upstream ? upstream.requests : []; },
    start,
    stop,
    stopProxy,
  };
  return api;
}

module.exports = {
  ROUTE_ID,
  WIRE_MODEL_ID,
  IDENTITY_ID,
  deploymentFixture,
  catalogItem,
  routeRow,
  startClaudeRoutedProvider,
};
