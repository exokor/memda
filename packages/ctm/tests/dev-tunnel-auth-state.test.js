'use strict';

// The app-gated Dev Tunnels default (`ctm_authenticated`)
// is only as strong as CTM's own app auth. Before a single passkey/device
// credential is enrolled there is nothing behind the reachable URL, so
// POST /api/setup/network/microsoft-dev-tunnel/start must REFUSE — and never run
// the devtunnel host — unless the first-device enrollment is already in flight.
//
// The credential/enrollment source is injected (`appAuthEnrollmentState`), so these
// tests are hermetic: no database, no devtunnel binary, no network. `devtunnelHostRunner`
// stands in for the real spawn; the refusal must leave it at zero calls.

const test = require('node:test');
const assert = require('node:assert/strict');

const setupNetwork = require('../lib/api/setup-network');

const TUNNEL_START = '/api/setup/network/microsoft-dev-tunnel/start';

function fakeRes() {
  const chunks = [];
  return {
    statusCode: null,
    writeHead(status) { this.statusCode = status; },
    end(payload) { chunks.push(payload == null ? '' : String(payload)); },
    json() { return JSON.parse(chunks.join('')); },
  };
}

// Wire the route with recording stubs. `appAuthState` is what the injected source
// reports (null = no source wired at all).
function configureRoute({ appAuthState, calls, appAuthSource }) {
  const deps = {
    CONFIG_DIR: '/tmp/ctm-setup-network-test-config',
    PORT: 3456,
    _readSetupJsonBody: async () => ({}),
    // The "devtunnel host" command runner: the whole point of the gate is that a
    // refused start never reaches it.
    applyMicrosoftDevTunnelSetup: async () => {
      calls.hostRuns += 1;
      return {
        ok: true,
        tunnel_id: 'ctm-test-tunnel',
        origin: 'https://abc123-3456.usw2.devtunnels.ms',
        mobile_url: 'https://abc123-3456.usw2.devtunnels.ms/m/',
        inspect_url: 'https://abc123-3456.usw2.devtunnels.ms/-inspect/',
        managed_tunnel: { running: true },
        traffic: {},
      };
    },
    _mergeAllowedOriginTransportEnv: (origin) => ({ CTM_ALLOWED_ORIGINS: origin }),
    _applyTransportEnvValues: () => {},
    _noteMicrosoftTunnelOrigin: async () => {},
  };
  if (appAuthSource !== false) {
    deps.appAuthEnrollmentState = async () => appAuthState;
  }
  setupNetwork.configure(deps);
}

async function startTunnel() {
  const res = fakeRes();
  const handled = await setupNetwork.dispatchSetupNetwork(
    { method: 'POST', url: TUNNEL_START },
    res,
    new URL(`http://localhost${TUNNEL_START}`),
  );
  assert.equal(handled, true, 'the start route must handle the request');
  return res;
}

test('zero enrolled credentials and no enrollment in progress → refused, host never invoked', async () => {
  const calls = { hostRuns: 0 };
  configureRoute({ appAuthState: { enrolled_credentials: 0, enrollment_in_progress: false }, calls });

  const res = await startTunnel();
  const body = res.json();
  assert.equal(res.statusCode, 409);
  assert.equal(body.code, 'tunnel_requires_enrolled_credential');
  assert.match(body.error, /enroll/i);
  assert.equal(calls.hostRuns, 0, 'a refused start must never run the devtunnel host');
  // The reported state names the mode the refusal applies to.
  assert.equal(body.app_auth.access_mode, 'ctm_authenticated');
  assert.equal(body.app_auth.enrolled_credentials, 0);
  assert.equal(body.app_auth.enrollment_in_progress, false);
});

test('first-device enrollment in progress → allowed (the bootstrap window)', async () => {
  const calls = { hostRuns: 0 };
  configureRoute({ appAuthState: { enrolled_credentials: 0, enrollment_in_progress: true }, calls });

  const res = await startTunnel();
  const body = res.json();
  assert.equal(res.statusCode, 200);
  assert.equal(body.ok, true);
  assert.equal(calls.hostRuns, 1);
});

test('at least one enrolled credential → allowed', async () => {
  const calls = { hostRuns: 0 };
  configureRoute({ appAuthState: { enrolled_credentials: 1, enrollment_in_progress: false }, calls });

  const res = await startTunnel();
  const body = res.json();
  assert.equal(res.statusCode, 200);
  assert.equal(body.ok, true);
  assert.equal(calls.hostRuns, 1);
});

test('no credential source wired → refused, fail closed (unknown never opens the URL)', async () => {
  const calls = { hostRuns: 0 };
  configureRoute({ calls, appAuthSource: false });

  const res = await startTunnel();
  const body = res.json();
  assert.equal(res.statusCode, 409);
  assert.equal(body.code, 'tunnel_auth_state_unavailable');
  assert.equal(calls.hostRuns, 0);
});

test('a throwing credential source refuses (fail closed), host never invoked', async () => {
  const calls = { hostRuns: 0 };
  setupNetwork.configure({
    CONFIG_DIR: '/tmp/ctm-setup-network-test-config',
    PORT: 3456,
    _readSetupJsonBody: async () => ({}),
    appAuthEnrollmentState: async () => { throw new Error('auth store unavailable'); },
    applyMicrosoftDevTunnelSetup: async () => {
      calls.hostRuns += 1;
      return { ok: true, tunnel_id: 't', origin: 'https://x.devtunnels.ms', mobile_url: 'https://x.devtunnels.ms/m/', inspect_url: '', managed_tunnel: {}, traffic: {} };
    },
    _mergeAllowedOriginTransportEnv: () => ({}),
    _applyTransportEnvValues: () => {},
    _noteMicrosoftTunnelOrigin: async () => {},
  });

  const res = await startTunnel();
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().code, 'tunnel_auth_state_unavailable');
  assert.equal(calls.hostRuns, 0);
});

test('evaluateTunnelStartGate names the state and the refusal code', async () => {
  configureRoute({ appAuthState: { enrolled_credentials: 0, enrollment_in_progress: false }, calls: { hostRuns: 0 } });
  const refused = await setupNetwork.evaluateTunnelStartGate({});
  assert.equal(refused.allowed, false);
  assert.equal(refused.code, 'tunnel_requires_enrolled_credential');
  assert.equal(refused.app_auth.access_mode, 'ctm_authenticated');
  assert.equal(setupNetwork.TUNNEL_REQUIRES_ENROLLED_CREDENTIAL, 'tunnel_requires_enrolled_credential');

  const allowed = await setupNetwork.evaluateTunnelStartGate({});
  assert.equal(allowed.allowed, false, 'the same source keeps refusing');

  configureRoute({ appAuthState: { enrolled_credentials: 2, enrollment_in_progress: false }, calls: { hostRuns: 0 } });
  const open = await setupNetwork.evaluateTunnelStartGate({});
  assert.equal(open.allowed, true);
  assert.equal(open.app_auth.enrolled_credentials, 2);
});

test('GET /api/setup/network reports the effective app-auth state', async () => {
  setupNetwork.configure({
    CONFIG_DIR: '/tmp/ctm-setup-network-test-config',
    PORT: 3456,
    appAuthEnrollmentState: async () => ({ enrolled_credentials: 3, enrollment_in_progress: false }),
    _transportNetworkStatus: async () => ({ ok: true }),
    _golivePlan: {},
    _goliveManifestRefreshLease: { touch: () => {} },
    _golivePlanCache: null,
    _golivePeersSummaryCache: [],
    CTM_SESSION_STREAM_SLICE: false,
    redactGolivePlanSteps: (steps) => steps,
  });

  const res = fakeRes();
  const handled = await setupNetwork.handleSetupNetwork(
    { method: 'GET' }, res, new URL('http://localhost/api/setup/network'),
  );
  assert.equal(handled, true);
  const body = res.json();
  assert.equal(body.app_auth.access_mode, 'ctm_authenticated');
  assert.equal(body.app_auth.enrolled_credentials, 3);
  assert.equal(body.app_auth.enrollment_in_progress, false);
});
