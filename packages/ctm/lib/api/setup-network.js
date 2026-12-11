'use strict';

// The worktree-extraction pass deliberately skipped this cluster because
// server.js's legacy chain gated entry to handleSetupNetwork with a single
// big OR condition and then did `if (await handleSetupNetwork(...) !== false)
// return;` — a matched-but-declined dispatch that lib/api-router.js couldn't
// express (a matched route was always "handled"). lib/api-router.js's
// ROUTE_DECLINED sentinel closes that gap: this module registers the same ten
// path specs the legacy OR-gate used to gate on, each wrapping a call to
// handleSetupNetwork and returning ROUTE_DECLINED exactly where the legacy
// `!== false` check would have let the (now-deleted) chain entry fall through.
//
// Landing-throughput shard ("move-only", "Shard
// module seam"): handleSetupNetwork itself now moves
// out of server.js VERBATIM — it was the last dispatch-only name this file
// injected. Its body is identical to server.js's declaration except for the
// `_deps.` prefix on every identifier that used to resolve to a server.js
// top-level binding, proven by `node tools/move-only-check.js`.
// Injected deps (40): CONFIG_DIR, CTM_SESSION_STREAM_SLICE, PORT, _applyTransportEnvValues, _cacheGolivePlan, _connectionHealthForPairing, _goliveManifestRefreshLease, _golivePeersSummaryCache, _golivePlan, _golivePlanCache, _invalidateGoliveProbes, _mergeAllowedOriginTransportEnv, _mergeCloudflareTransportEnv, _noteMicrosoftTunnelOrigin, _readSetupJsonBody, _runMicrosoftTunnelRecovery, _scheduleTransportRestart, _tailscaleCertificateSupervisor, _transportEnvValuesFromInput, _transportNetworkStatus, applyCloudflareFallbackSetup, applyMicrosoftDevTunnelSetup, checkMicrosoftDevTunnelLoginStatus, clearMicrosoftDevTunnelTraffic, detectMicrosoftDevTunnelSetup, detectTailscaleSetup, generateTailscaleCert, getMicrosoftDevTunnelProgress, isLocalOrTailnetRequest, loadManagedTunnelState, logoutMicrosoftDevTunnelUser, managedTunnelDesiredRunning, probeMicrosoftDevTunnelPublicAccess, redactGolivePlanSteps, resetMicrosoftDevTunnelPrivateAccess, setMicrosoftDevTunnelKeepAwake, startMicrosoftDevTunnelInstall, startMicrosoftDevTunnelLogin, stopMicrosoftDevTunnel, tailscaleCertificateLifecycle.
// _golivePlanCache/_golivePeersSummaryCache are the only mutable ones (declared
// `let` and reassigned later in server.js by _cacheGolivePlan /
// _refreshGolivePeersSummaryCache), so they are injected as GETTERS — a copied
// value would freeze at configure() time. Everything else is an
// immutable `const`/function declaration and is passed by value.
//
// None of these ten path specs carry a method filter here — the legacy
// OR-gate didn't filter by method either (method enforcement happens INSIDE
// handleSetupNetwork, per sub-path); registering with method: '*' preserves
// that exactly.

const { registerApiRoutes, ROUTE_DECLINED } = require('../api-router');
// The devtunnel install plan is a `bash -c 'curl … | bash'` pipeline on Linux, so
// the route refuses it unless the request confirms the exact command platform-service would run.
const platformService = require('../platform-service');

let _deps = null;

// deps (40): CONFIG_DIR, CTM_SESSION_STREAM_SLICE, PORT, _applyTransportEnvValues, _cacheGolivePlan, _connectionHealthForPairing, _goliveManifestRefreshLease, _golivePeersSummaryCache, _golivePlan, _golivePlanCache, _invalidateGoliveProbes, _mergeAllowedOriginTransportEnv, _mergeCloudflareTransportEnv, _noteMicrosoftTunnelOrigin, _readSetupJsonBody, _runMicrosoftTunnelRecovery, _scheduleTransportRestart, _tailscaleCertificateSupervisor, _transportEnvValuesFromInput, _transportNetworkStatus, applyCloudflareFallbackSetup, applyMicrosoftDevTunnelSetup, checkMicrosoftDevTunnelLoginStatus, clearMicrosoftDevTunnelTraffic, detectMicrosoftDevTunnelSetup, detectTailscaleSetup, generateTailscaleCert, getMicrosoftDevTunnelProgress, isLocalOrTailnetRequest, loadManagedTunnelState, logoutMicrosoftDevTunnelUser, managedTunnelDesiredRunning, probeMicrosoftDevTunnelPublicAccess, redactGolivePlanSteps, resetMicrosoftDevTunnelPrivateAccess, setMicrosoftDevTunnelKeepAwake, startMicrosoftDevTunnelInstall, startMicrosoftDevTunnelLogin, stopMicrosoftDevTunnel, tailscaleCertificateLifecycle.
// The object is stored BY REFERENCE (never destructured) so the two live getters server.js
// passes — `get _golivePlanCache()` / `get _golivePeersSummaryCache()` (both are
// `let` in server.js and reassigned by _cacheGolivePlan / _refreshGolivePeersSummaryCache) —
// are read at each call instead of frozen at configure() time.
function configure(deps = {}) {
  _deps = deps;
}
/**
 * Is the outbound-only policy in
 * force? Never throws — an unreadable policy is "not in force" (the safe direction for a refusal gate).
 */
function _outboundOnlyInForce() {
  try {
    return require('../outbound-only').outboundOnlyInForce() === true;
  } catch {
    // expected: no policy module in this tree (a bare fixture) — nothing is refused
    return false;
  }
}

async function _dispatch(req, res, url) {
  // An outbound-only machine accepts no inbound connection, so it refuses to start a managed
  // dev tunnel BEFORE any other route policy — the refusal is the policy, not an auth state, and it is
  // named (409 outbound_only_machine), matching lib/machine-access-status.js.
  if (url.pathname === '/api/setup/network/microsoft-dev-tunnel/start' && req.method === 'POST'
    && _outboundOnlyInForce()) {
    _json(res, 409, { error: 'outbound_only_machine' });
    return true;
  }
  // The tunnel start gate is route policy, checked here BEFORE the handler runs any
  // devtunnel command (handleSetupNetwork is size-frozen; see evaluateTunnelStartGate below).
  if (url.pathname === '/api/setup/network/microsoft-dev-tunnel/start' && req.method === 'POST') {
    const gate = await evaluateTunnelStartGate(req);
    if (!gate.allowed) {
      _json(res, 409, { error: gate.error, code: gate.code, app_auth: gate.app_auth });
      return true;
    }
  }
  const result = await handleSetupNetwork(req, res, url);
  return result === false ? ROUTE_DECLINED : result;
}

// --- The legacy relay setup aliases (30 days) -----------------------
// The relay's enroll / rotate-secret / usage routes moved to the relay plugin at
// /api/plugins/relay/* (plugins/relay/src/routes.js). The old paths keep answering — a 308 to the
// new route, so an old bookmark, script or open tab still works — until SUNSET, which is 30 days
// after this change landed. The 30-day `relay:` payload section below is retired at the same time.
// Fixed date (not boot-relative): 30 days after this change landed. Delete the aliases, this table and
// the `relay:` payload section when the date passes.
const RELAY_ALIAS_SUNSET = '2026-12-04T00:00:00.000Z';
const LEGACY_ALIASES = Object.freeze({
  '/api/setup/network/relay/enroll': 'POST /api/plugins/relay/enroll',
  '/api/setup/network/relay/rotate-secret': 'POST /api/plugins/relay/rotate-secret',
  '/api/setup/network/relay/usage': 'GET /api/plugins/relay/usage',
  '/api/setup/network/relay/service': 'GET /api/plugins/relay/service',
  '/api/setup/network/relay/install-service': 'POST /api/plugins/relay/install-service',
});

function _json(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

// --- The tunnel start gate ----------------------------------
// The Dev Tunnels default is `ctm_authenticated`: the transport is reachable by URL
// and CTM's own app auth (per-origin passkey + revocable device token + step-up) is
// the gate. Before a SINGLE credential is enrolled there is nothing behind that
// reachable URL, so the host refuses to start unless the first-device enrollment is
// already in flight. The credential/enrollment source is INJECTED
// (`_deps.appAuthEnrollmentState`, a function returning
// `{ enrolled_credentials, enrollment_in_progress }`; server/init/12.js wires it) so the
// gate is unit-testable. It FAILS CLOSED: a missing or throwing source refuses the start
// with `tunnel_auth_state_unavailable` -- an unreadable credential store must never open
// a reachable URL. The Go-Live wizard (server/init/06.js tunnel.applySetup) is the
// first-device enrollment itself and does not pass through this route.
const TUNNEL_REQUIRES_ENROLLED_CREDENTIAL = 'tunnel_requires_enrolled_credential';
const TUNNEL_AUTH_STATE_UNAVAILABLE = 'tunnel_auth_state_unavailable';

async function _appAuthEnrollmentState(req) {
  const source = _deps.appAuthEnrollmentState || _deps.appAuthState;
  if (!source) return null;
  let raw = null;
  try {
    raw = typeof source === 'function' ? await source(req) : source;
  } catch (error) {
    console.warn('[setup-network] app-auth enrollment state unreadable:', (error && error.message) || error);
    return null; // REPORT: the caller refuses on null (fail closed)
  }
  if (!raw || typeof raw !== 'object') return null;
  const value = raw.enrolled_credentials != null ? raw.enrolled_credentials : raw.enrolledCredentials;
  const enrolled = Number(value);
  return {
    enrolled_credentials: Number.isFinite(enrolled) ? enrolled : 0,
    enrollment_in_progress: !!(raw.enrollment_in_progress || raw.enrollmentInProgress),
  };
}

// { allowed, app_auth } — app_auth is the effective state the caller reports.
async function evaluateTunnelStartGate(req) {
  const state = await _appAuthEnrollmentState(req);
  if (!state) {
    return { allowed: false, app_auth: null, code: TUNNEL_AUTH_STATE_UNAVAILABLE,
      error: 'CTM could not read its enrolled-credential state, so it will not start a reachable tunnel. Retry, or check the CTM log.' };
  }
  const app_auth = { access_mode: 'ctm_authenticated', ...state };
  if (app_auth.enrolled_credentials > 0 || app_auth.enrollment_in_progress) return { allowed: true, app_auth };
  return {
    allowed: false,
    app_auth,
    code: TUNNEL_REQUIRES_ENROLLED_CREDENTIAL,
    error: 'No CTM passkey or device credential is enrolled yet, so the app-gated tunnel URL would be reachable without CTM authentication. Enroll the first device before starting the Microsoft Dev Tunnel.',
  };
}

// GET /api/setup/network reports the effective app-auth enrollment behind the app-gated
// tunnel, so the setup UI can say what actually guards the reachable URL (null = no source wired).
async function _networkStatusWithAppAuth(req) {
  return { ...(await _deps._transportNetworkStatus(req)), app_auth: (await evaluateTunnelStartGate(req)).app_auth };
}

// 308 + Location to the plugin route, with Deprecation/Sunset so a client can learn the date.
function _handleLegacyAlias(req, res, url) {
  const target = LEGACY_ALIASES[url.pathname];
  const [method, location] = String(target).split(' ');
  if (String(req.method || '').toUpperCase() !== method) {
    _json(res, 405, { code: 'method_not_allowed' });
    return true;
  }
  res.writeHead(308, {
    Location: location,
    Deprecation: 'true',
    Sunset: RELAY_ALIAS_SUNSET,
  });
  res.end();
  return true;
}

// The 30-day legacy `relay:` section, read back off the relay plugin's own Access row so the two
// can never disagree. `{ configured: false }` when no such row is registered (MEMDA_NO_PLUGINS=1,
// or a build with no relay plugin).
async function _legacyRelayStatus() {
  const rows = await _accessMethodsSafe();
  const row = rows.find((r) => r.pluginId === 'relay' && r.id === 'relay');
  if (!row) return { configured: false };
  const status = row.status || {};
  return {
    configured: status.state === 'enrolled',
    hostname: status.host || '',
    connected: status.connected === true,
  };
}

// The declarative Access-page rows every registered plugin method contributes
// (`api.access.registerMethod`). The ROW is core data — descriptor + the plugin's own status
// call, interpreted here — never plugin client JS. A method whose status throws degrades to
// `{ state: 'error', message }`; this function never throws into the response.
/** This machine's boot-primed instance id, or '' (never derived here — an id this file had to CREATE
 *  would be a fact about a machine that cannot answer for itself). */
function _instanceId() {
  try {
    return require('../instance-identity-access').getCachedInstanceId() || '';
  } catch {
    return ''; // expected: no identity module in this process ⇒ the shared cache uses its own bucket
  }
}

async function _accessMethodsSafe() {
  const { listAccessMethods } = require('@memda/shared/plugin-host');
  // The shared safe-status module owns the 60 s producer window. Routing this read
  // through it means a Machines poll and this Access render share ONE producer call per method per
  // minute. A method that registers no safe-snapshot producer keeps today's direct `status()` call —
  // byte for byte, same freshness, same error shape (the catch below is unchanged).
  const machineAccessStatus = require('../machine-access-status');
  // The cache key is (instance, dataDir, method), so this read must name the SAME canonical instance
  // the status route does or the two would hold separate windows. `getCachedInstanceId()` only reads
  // the boot-primed identity — it never derives one and never opens the database.
  const instanceId = _instanceId();
  const out = [];
  for (const method of listAccessMethods()) {
    let status;
    try {
      status = await machineAccessStatus.readMethodStatus(method, {
        instanceId,
        dataDir: _deps.CONFIG_DIR,
        now: typeof _deps.now === 'function' ? _deps.now() : Date.now(),
      });
    } catch (err) {
      status = { state: 'error', message: String((err && (err.code || err.message)) || err) };
    }
    out.push({
      pluginId: method.pluginId,
      id: method.id,
      label: method.label,
      order: method.order,
      status,
      actions: _renderableActions(method),
    });
  }
  return out;
}

/**
 * "omit action with unavailable preview, never fall back to direct mutation": the
 * actions this row may render. An action that declares a preview is sent ONLY when the plugin really
 * mounted that local route — the host resolver is the truth about that, per action. An action whose
 * preview is unavailable is dropped entirely rather than downgraded to the plain mutation, because
 * the seam exists so the user sees the effect before it happens; an action with no preview is passed
 * through untouched.
 */
function _renderableActions(method) {
  const { resolveAccessPreviewRoute } = require('@memda/shared/plugin-host');
  const actions = Array.isArray(method.actions) ? method.actions : [];
  const out = [];
  for (const action of actions) {
    if (!action || !action.preview) {
      out.push(action);
      continue;
    }
    let resolved = null;
    try {
      resolved = resolveAccessPreviewRoute(method.pluginId, method.id, action.id);
    } catch {
      resolved = null; // expected: an unresolvable preview is unavailable, never a failed render
    }
    if (resolved && resolved.registered === true) out.push(action);
  }
  return out;
}

// On Linux the devtunnel install/upgrade command is a fetched script
// (`bash -c 'curl … | bash'`), so `POST /api/setup/network/microsoft-dev-tunnel/install` runs it
// ONLY when the request echoes that exact command back as `confirmCommand`. platform-service owns
// the policy and plans for the platform/arch the installer will actually use (the install itself
// passes no platform override). A package-manager plan (Homebrew) and an unsupported plan are not
// gated. Extracted from handleSetupNetwork so the route logic can grow on its own.
async function _respondDevtunnelInstall(req, res) {
  try {
    const data = await _deps._readSetupJsonBody(req, 8192);
    const installPlan = platformService.planCliInstall('devtunnel', {
      platform: process.platform,
      arch: process.arch,
    });
    const refusal = platformService.installConfirmationRefusal(installPlan, data && data.confirmCommand);
    if (refusal) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: refusal.code, error: refusal.error, command: refusal.command }));
      return true;
    }
    const result = await _deps.startMicrosoftDevTunnelInstall({
      configDir: _deps.CONFIG_DIR,
      port: _deps.PORT,
    });
    const status = result.ok ? 200 : 400;
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: !!result.ok,
      already_installed: !!result.already_installed,
      install: result.install || null,
      error: result.error || '',
      code: result.error_code || '',
      microsoft_dev_tunnel: result.setup || null,
      progress: result.progress || _deps.getMicrosoftDevTunnelProgress({ configDir: _deps.CONFIG_DIR, port: _deps.PORT }),
    }));
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
  return true;
}

async function handleSetupNetwork(req, res, url) {
  if (url.pathname === '/api/setup/network' && req.method === 'GET') {
    // `access` carries the plugin-declared Access-page rows.
    // The legacy `relay:` section rides beside them for 30 days (until RELAY_ALIAS_SUNSET),
    // read back off the relay plugin's own access row so the two can never disagree; `relay` is
    // `{ configured: false }` when the relay plugin is not loaded (MEMDA_NO_PLUGINS=1).
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ...(await _networkStatusWithAppAuth(req)),
      relay: await _legacyRelayStatus(),
      access: await _accessMethodsSafe(),
    }));
    return true;
  }
  // The relay's old /api/setup/network/relay/* paths answer 308 + Location to the
  // plugin routes; they are retired (with the payload section above) at RELAY_ALIAS_SUNSET.
  if (Object.prototype.hasOwnProperty.call(LEGACY_ALIASES, url.pathname)) {
    return _handleLegacyAlias(req, res, url);
  }
  // Cheap, pollable unified health for the three phone-access methods (read-only).
  // Routes through _connectionHealthForPairing — the ONE builder both this endpoint and
  // /api/phone/health consume — so tunnel_egress (the Dev Tunnels bandwidth ledger truth)
  // is attached in a single place for both.
  if (url.pathname === '/api/setup/connection-health' && req.method === 'GET') {
    let payload;
    try {
      payload = await _deps._connectionHealthForPairing();
    } catch (err) {
      payload = { ok: false, error: String((err && err.message) || err) };
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
    return true;
  }
  if (url.pathname === '/api/setup/network/tailscale-certificate' && req.method === 'GET') {
    try {
      const tailscaleSetup = await _deps.detectTailscaleSetup({ configDir: _deps.CONFIG_DIR, port: _deps.PORT });
      const certificate = await _deps.tailscaleCertificateLifecycle.inspectTailscaleCertificate({
        configDir: _deps.CONFIG_DIR,
        setup: tailscaleSetup,
      });
      const recovery = await _deps.tailscaleCertificateLifecycle.loadTailscaleCertificateState({ configDir: _deps.CONFIG_DIR });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, tailscale: tailscaleSetup, certificate, recovery }));
      return true;
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
      return true;
    }
  }
  if (url.pathname === '/api/setup/network/tailscale-certificate/recover' && req.method === 'POST') {
    try {
      const data = await _deps._readSetupJsonBody(req, 2048);
      const result = await _deps._tailscaleCertificateSupervisor.check('manual', { force: data.force === true });
      res.writeHead(result.ok ? 200 : 409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
      return true;
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
      return true;
    }
  }
  if (url.pathname === '/api/setup/network/microsoft-dev-tunnel/start' && req.method === 'POST') {
    try {
      const data = await _deps._readSetupJsonBody(req, 4096);
      const setupResult = await _deps.applyMicrosoftDevTunnelSetup(data, {
        configDir: _deps.CONFIG_DIR,
        port: _deps.PORT,
      });
      if (!setupResult.ok) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: setupResult.error || 'Microsoft tunnel setup failed.',
          code: setupResult.error_code || 'microsoft_tunnel_setup_failed',
          microsoft_dev_tunnel: setupResult.setup || null,
        }));
        return true;
      }

      const envValues = _deps._mergeAllowedOriginTransportEnv(setupResult.origin);
      _deps._applyTransportEnvValues(envValues);
      await _deps._noteMicrosoftTunnelOrigin(setupResult.origin, 'start');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        restart_scheduled: false,
        restart_required: false,
        values: {
          allowed_origins: envValues.CTM_ALLOWED_ORIGINS ? envValues.CTM_ALLOWED_ORIGINS.split(',') : [],
          mobile_url: setupResult.mobile_url,
          origin: setupResult.origin,
          inspect_url: setupResult.inspect_url,
          tunnel_id: setupResult.tunnel_id,
          managed_tunnel: setupResult.managed_tunnel,
        },
        microsoft_dev_tunnel: {
          tunnel_id: setupResult.tunnel_id,
          origin: setupResult.origin,
          mobile_url: setupResult.mobile_url,
          inspect_url: setupResult.inspect_url,
          managed_tunnel: setupResult.managed_tunnel,
          traffic: setupResult.traffic,
        },
      }));
      return true;
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
      return true;
    }
  }
  if (url.pathname === '/api/setup/network/microsoft-dev-tunnel/install' && req.method === 'POST') {
    return _respondDevtunnelInstall(req, res);
  }
  if (url.pathname === '/api/setup/network/microsoft-dev-tunnel/progress' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      progress: _deps.getMicrosoftDevTunnelProgress({ configDir: _deps.CONFIG_DIR, port: _deps.PORT }),
    }));
    return true;
  }
  if (url.pathname === '/api/setup/network/microsoft-dev-tunnel/probe' && req.method === 'GET') {
    try {
      const setup = await _deps.detectMicrosoftDevTunnelSetup({ configDir: _deps.CONFIG_DIR, port: _deps.PORT });
      const probe = await _deps.probeMicrosoftDevTunnelPublicAccess(setup, {
        timeoutMs: 6000,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: !!probe.checked,
        probe,
        microsoft_dev_tunnel: {
          ...setup,
          public_probe: probe,
        },
      }));
      return true;
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: false,
        probe: {
          ok: false,
          checked: true,
          diagnosis: 'probe_failed',
          message: e.message || 'Microsoft tunnel URL check failed.',
        },
      }));
      return true;
    }
  }
  if (url.pathname === '/api/setup/network/microsoft-dev-tunnel/recover' && req.method === 'POST') {
    try {
      const result = await _deps._runMicrosoftTunnelRecovery('manual');
      const status = result.ok ? 200 : 400;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
      return true;
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
      return true;
    }
  }
  if (url.pathname === '/api/setup/network/microsoft-dev-tunnel/reset-private' && req.method === 'POST') {
    try {
      const data = await _deps._readSetupJsonBody(req, 2048);
      const result = await _deps.resetMicrosoftDevTunnelPrivateAccess(data, {
        configDir: _deps.CONFIG_DIR,
        port: _deps.PORT,
      });
      const status = result.ok ? 200 : 400;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: !!result.ok,
        access: result.access || null,
        managed_tunnel: result.managed_tunnel || null,
        microsoft_dev_tunnel: result.setup || null,
        error: result.error || '',
        code: result.error_code || '',
      }));
      return true;
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
      return true;
    }
  }
  if (url.pathname === '/api/setup/network/microsoft-dev-tunnel/keep-awake' && req.method === 'POST') {
    try {
      const data = await _deps._readSetupJsonBody(req, 2048);
      const result = await _deps.setMicrosoftDevTunnelKeepAwake(data.enabled === true, {
        configDir: _deps.CONFIG_DIR,
        port: _deps.PORT,
      });
      const status = result.ok ? 200 : 400;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
      return true;
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
      return true;
    }
  }
  if (url.pathname === '/api/setup/network/microsoft-dev-tunnel/login' && req.method === 'POST') {
    try {
      const data = await _deps._readSetupJsonBody(req, 2048);
      const result = _deps.startMicrosoftDevTunnelLogin(data, { configDir: _deps.CONFIG_DIR, port: _deps.PORT });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
      return true;
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
      return true;
    }
  }
  if (url.pathname === '/api/setup/network/microsoft-dev-tunnel/login/check' && req.method === 'POST') {
    try {
      const result = await _deps.checkMicrosoftDevTunnelLoginStatus({ configDir: _deps.CONFIG_DIR, port: _deps.PORT });
      // Sign-in is back: bring the tunnel + access rules back without further
      // clicks (don't block the response on it).
      if (result.signed_in && _deps.managedTunnelDesiredRunning(_deps.loadManagedTunnelState({ configDir: _deps.CONFIG_DIR }) || {})) {
        _deps._runMicrosoftTunnelRecovery('login-restored').catch(() => {});
      }
      const status = result.ok ? 200 : 409;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
      return true;
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
      return true;
    }
  }
  if (url.pathname === '/api/setup/network/microsoft-dev-tunnel/logout' && req.method === 'POST') {
    try {
      const result = await _deps.logoutMicrosoftDevTunnelUser({ configDir: _deps.CONFIG_DIR, port: _deps.PORT });
      const status = result.ok ? 200 : 400;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
      return true;
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
      return true;
    }
  }
  if (url.pathname === '/api/setup/network/microsoft-dev-tunnel/stop' && req.method === 'POST') {
    const result = await _deps.stopMicrosoftDevTunnel({ configDir: _deps.CONFIG_DIR, port: _deps.PORT });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
    return true;
  }
  if (url.pathname === '/api/setup/network/microsoft-dev-tunnel/traffic/clear' && req.method === 'POST') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, traffic: _deps.clearMicrosoftDevTunnelTraffic() }));
    return true;
  }
  if (url.pathname === '/api/setup/network/tailscale-auto' && req.method === 'POST') {
    try {
      const data = await _deps._readSetupJsonBody(req, 4096);
      const setupInfo = await _deps.detectTailscaleSetup({ configDir: _deps.CONFIG_DIR, port: _deps.PORT });
      if (!setupInfo.available) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: setupInfo.error || 'Tailscale setup is not available.', code: setupInfo.error_code || 'tailscale_unavailable', tailscale: setupInfo }));
        return true;
      }

      const shouldGenerateCert = data.generate_cert !== false && data.generateCert !== false;
      if (shouldGenerateCert) {
        const certResult = await _deps.generateTailscaleCert(setupInfo);
        if (!certResult.ok) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: certResult.error || 'Could not generate Tailscale certificate.', code: certResult.error_code || 'tailscale_cert_failed', tailscale: setupInfo }));
          return true;
        }
        setupInfo.cert_exists = true;
        setupInfo.key_exists = true;
      } else if (!setupInfo.cert_exists || !setupInfo.key_exists) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Tailscale certificate files do not exist yet.', code: 'tailscale_cert_missing', tailscale: setupInfo }));
        return true;
      }

      const decision = _deps._transportEnvValuesFromInput({
        host: setupInfo.host,
        tls_cert: setupInfo.cert_path,
        tls_key: setupInfo.key_path,
        allowed_origins: setupInfo.origin,
        cloudflare_access: data.cloudflare_access || data.cloudflareAccess || null,
      });
      if (!decision.ok) {
        res.writeHead(decision.status || 400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: decision.error, code: decision.code }));
        return true;
      }
      _deps._applyTransportEnvValues(decision.envValues);

      const shouldRestart = data.restart !== false;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        restart_scheduled: shouldRestart,
        restart_required: true,
        values: {
          host: setupInfo.host,
          tls_cert: setupInfo.cert_path,
          tls_key: setupInfo.key_path,
          allowed_origins: [setupInfo.origin],
          mobile_url: setupInfo.mobile_url,
        },
        tailscale: setupInfo,
      }));
      if (shouldRestart) _deps._scheduleTransportRestart();
      return true;
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
      return true;
    }
  }
  if (url.pathname === '/api/setup/network/cloudflare-auto' && req.method === 'POST') {
    try {
      const data = await _deps._readSetupJsonBody(req, 8192);
      const setupResult = await _deps.applyCloudflareFallbackSetup(data, {
        configDir: _deps.CONFIG_DIR,
        port: _deps.PORT,
      });
      if (!setupResult.ok) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: setupResult.error || 'Cloudflare fallback setup failed.',
          code: setupResult.error_code || 'cloudflare_setup_failed',
          cloudflare: setupResult.setup || null,
          cloudflared: setupResult.cloudflared || null,
        }));
        return true;
      }

      const envValues = _deps._mergeCloudflareTransportEnv(setupResult.env, setupResult.origin);
      _deps._applyTransportEnvValues(envValues);
      const shouldRestart = data.restart === true;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        restart_scheduled: shouldRestart,
        restart_required: shouldRestart,
        values: {
          hostnames: [setupResult.hostname],
          allowed_origins: envValues.CTM_ALLOWED_ORIGINS ? envValues.CTM_ALLOWED_ORIGINS.split(',') : [],
          mobile_url: setupResult.mobile_url,
          config_path: setupResult.config_path,
          config_written: !!setupResult.config_written,
          remote_config: !!setupResult.remote_config,
          token_file_written: !!setupResult.token_file_written,
          run_command: (setupResult.config_written || setupResult.token_file_written || setupResult.managed_tunnel?.running) ? setupResult.commands.run.display : '',
          route_dns_command: setupResult.commands.route_dns.display,
          tunnel_running: !!setupResult.managed_tunnel?.running,
          managed_tunnel: setupResult.managed_tunnel,
          access: setupResult.access,
          provisioned_access: setupResult.provisioned_access,
          provisioned_tunnel: setupResult.provisioned_tunnel,
          cloudflare_context: setupResult.cloudflare_context,
        },
        cloudflare: {
          hostname: setupResult.hostname,
          origin: setupResult.origin,
          mobile_url: setupResult.mobile_url,
          local_service: setupResult.local_service,
          tunnel_name: setupResult.tunnel_name,
          tunnel_id: setupResult.tunnel_id,
          remote_config: !!setupResult.remote_config,
          config_path: setupResult.config_path,
          config_written: !!setupResult.config_written,
          token_file_written: !!setupResult.token_file_written,
          managed_tunnel: setupResult.managed_tunnel,
          commands: setupResult.commands,
          access: setupResult.access,
          provisioned_access: setupResult.provisioned_access,
          provisioned_tunnel: setupResult.provisioned_tunnel,
          cloudflare_context: setupResult.cloudflare_context,
        },
      }));
      if (shouldRestart) _deps._scheduleTransportRestart();
      return true;
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
      return true;
    }
  }
  // --- Go-Live Wizard ---------------------------------------------
  if (url.pathname === '/api/setup/golive' && req.method === 'GET') {
    try {
      let plan;
      if (!_deps.CTM_SESSION_STREAM_SLICE) {
        // Rollback lane: preserve the parent request-path verification.
        plan = await _deps._golivePlan.getPlan();
      } else if (_deps._golivePlanCache) {
        _deps._goliveManifestRefreshLease.touch();
        plan = _deps._golivePlanCache;
      } else {
        // The first ever request has no last-known value to serve. Populate it once; later
        // visibility/use resumptions serve this snapshot and refresh asynchronously.
        _deps._goliveManifestRefreshLease.touch({ refresh: false });
        plan = await _deps._golivePlan.getPlan();
        _deps._cacheGolivePlan(plan);
      }
      const auth = req.ctmAuth || {};
      const revealSecrets = _deps.isLocalOrTailnetRequest(req) || !!auth.stepUpFresh;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        steps: _deps.redactGolivePlanSteps(plan.steps, { revealSecrets }),
        active_step: plan.active_step,
        // Read-only peer go-live visibility, served from a cached,
        // best-effort snapshot (see _refreshGolivePeersSummaryCache) — never
        // fetched live on this request path.
        peers: _deps._golivePeersSummaryCache,
      }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return true;
  }
  if (url.pathname === '/api/setup/golive/step' && req.method === 'POST') {
    try {
      // An explicit wizard action: the user is asking for the CURRENT truth, and the step it runs
      // may itself change tunnel state. Never answer this one from the passive probe memo.
      _deps._invalidateGoliveProbes();
      const data = await _deps._readSetupJsonBody(req, 4096);
      const id = String(data.id || '').trim();
      if (!id) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'id_required' }));
        return true;
      }
      const step = await _deps._golivePlan.runStep(id, data.input || {});
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, step }));
    } catch (e) {
      const status = e && e.code === 'unknown_step' ? 404 : (e && e.code === 'step_already_running' ? 409 : 400);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message, code: e && e.code }));
    }
    return true;
  }
  if (url.pathname === '/api/setup/golive/skip' && req.method === 'POST') {
    try {
      const data = await _deps._readSetupJsonBody(req, 4096);
      const id = String(data.id || '').trim();
      if (!id) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'id_required' }));
        return true;
      }
      const plan = await _deps._golivePlan.skipStep(id, data.reason || '');
      _deps._cacheGolivePlan(plan);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, steps: plan.steps, active_step: plan.active_step }));
    } catch (e) {
      const status = e && e.code === 'unknown_step' ? 404 : 400;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message, code: e && e.code }));
    }
    return true;
  }
  if (url.pathname === '/api/setup/golive/reset' && req.method === 'POST') {
    try {
      _deps._invalidateGoliveProbes();
      const plan = await _deps._golivePlan.reset();
      _deps._cacheGolivePlan(plan);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, steps: plan.steps, active_step: plan.active_step }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return true;
  }

  if (req.method !== 'POST') return false;
  try {
    const data = await _deps._readSetupJsonBody(req);
    const decision = _deps._transportEnvValuesFromInput(data);
    if (!decision.ok) {
      res.writeHead(decision.status || 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: decision.error, code: decision.code }));
      return true;
    }
    _deps._applyTransportEnvValues(decision.envValues);

    const shouldRestart = data.restart !== false;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, restart_scheduled: shouldRestart, restart_required: true }));
    if (shouldRestart) _deps._scheduleTransportRestart();
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
  return true;
}

function register() {
  // The phone-access orchestrator's routes are core Access
  // routes, registered from this core module's boot-time register() (server.js is frozen, and
  // lib/api-router.js requiring a route module back would close a lib/** cycle). Never from a relay
  // module: core must not depend on the relay plugin.
  require('./phone-access').register();
  registerApiRoutes('setup-network', [
    { method: '*', path: '/api/setup/network', handler: _dispatch },
    // The relay's retired setup paths — 308 + Location to /api/plugins/relay/* (30 days).
    { method: '*', path: '/api/setup/network/relay/enroll', handler: _dispatch },
    { method: '*', path: '/api/setup/network/relay/rotate-secret', handler: _dispatch },
    { method: '*', path: '/api/setup/network/relay/usage', handler: _dispatch },
    { method: '*', path: '/api/setup/connection-health', handler: _dispatch },
    { method: '*', path: '/api/setup/network/tailscale-auto', handler: _dispatch },
    { method: '*', prefix: '/api/setup/network/tailscale-certificate', handler: _dispatch },
    { method: '*', path: '/api/setup/network/cloudflare-auto', handler: _dispatch },
    { method: '*', prefix: '/api/setup/network/microsoft-dev-tunnel/', handler: _dispatch },
    { method: '*', path: '/api/setup/golive', handler: _dispatch },
    { method: '*', path: '/api/setup/golive/step', handler: _dispatch },
    { method: '*', path: '/api/setup/golive/skip', handler: _dispatch },
    { method: '*', path: '/api/setup/golive/reset', handler: _dispatch },
  ]);
}

module.exports = {
  _renderableActions, configure, register, handleSetupNetwork,
  TUNNEL_REQUIRES_ENROLLED_CREDENTIAL, TUNNEL_AUTH_STATE_UNAVAILABLE, evaluateTunnelStartGate, dispatchSetupNetwork: _dispatch };
