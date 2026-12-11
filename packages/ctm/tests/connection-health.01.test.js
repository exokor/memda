'use strict';
const assert = require('assert');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ch = require('../lib/connection-health');
const microsoft = require('../lib/microsoft-dev-tunnel-setup');
// --- the tunnel egress ledger.
// Folded into this file from tests/tunnel-egress-ledger.test.js per the test-file-count
// house rule (new tests go into existing files). The ledger core is fully
// dependency-injected — no real timers, no live tunnel; fs injections write to a
// per-test tmpdir. The boot load is async (ledger.ready), so tests that assert loaded
// state await `ready` first. ---------------------------------------------------------------

const {
  createTunnelEgressLedger,
  majorityHostSeen,
  routeClass,
  formatTunnelBytes,
  TUNNEL_BANDWIDTH_QUOTA_BYTES,
  LEDGER_FLUSH_MS,
  LEDGER_RETENTION_HOURS,
  WITNESS_MAX,
  WS_SAMPLE_MS,
} = require('../lib/tunnel-egress-ledger');
// 2026-10-12T00:00:00Z — a stable hour boundary so hour keys are predictable.
const BASE_MS = Date.UTC(2026, 9, 12, 0, 0, 0);
function fakeReqRes({ url = '/m/', startBytes = 0, host = 'abc123-3456.usw2.devtunnels.ms' } = {}) {
  const req = new EventEmitter();
  req.url = url;
  req.headers = { host };
  req.socket = { bytesWritten: startBytes };
  const res = new EventEmitter();
  return { req, res };
}
function fakeWs({ startBytes = 0 } = {}) {
  const ws = new EventEmitter();
  ws._socket = { bytesWritten: startBytes };
  return ws;
}
// A manual interval harness: every setIntervalFn call is recorded and tickable on demand.
function fakeTimers() {
  const timers = [];
  const cleared = new Set();
  const setIntervalFn = (fn, ms) => {
    const handle = { fn, ms, unref() { this.unrefd = true; } };
    timers.push(handle);
    return handle;
  };
  const clearIntervalFn = (handle) => cleared.add(handle);
  const tickAll = () => { for (const t of timers) t.fn(); };
  const tick = (index) => timers[index].fn();
  return { timers, cleared, setIntervalFn, clearIntervalFn, tickAll, tick };
}
const { _applyTransitions, _pickRecommended, _microsoftPairability, _tailscalePairability } = ch._internal;
function rec(method, state) { return { method, state, detail: '', origin: state === 'ok' ? `https://${method}.example.test/` : '', action: null, pairable: state === 'ok' }; }
const { _probeOriginReachable, _originIsUnverifiable } = ch._internal;
function recr(method, state, reachable) { const r = rec(method, state); r.origin_reachable = reachable; return r; }
function recshared(method, state, reachable, shared) {
  const r = recr(method, state, reachable);
  r.tailnet_shared = shared;
  return r;
}
const ACTIVE_TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIDGTCCAgGgAwIBAgIUKE6EZPyWJV1sOGH6fgy68uWKK24wDQYJKoZIhvcNAQEL
BQAwHDEaMBgGA1UEAwwRZXhhbXBsZS50YWlsLnRlc3QwHhcNMjYwOTI3MDI0MzUz
WhcNMjYxMDI3MDI0MzUzWjAcMRowGAYDVQQDDBFleGFtcGxlLnRhaWwudGVzdDCC
ASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBAJn//rXc/7IzwzoEsHBRnaQ5
K2BOnbKeFiF3C3mzdNthunwAE3uHTKC8ZZ3XhZHITrNlNysiV5ULWL+Y5H3wDu28
tuOp3ivpdMKigJqQ6ZBY47bNC8vDpuDzK3RKCfQvhvHEeteEh3p6n1teR9tMfvQF
u2dbdnSAg6O9Q7V8vV9j16mzOi4t+VuYYCpuJp+VxLMtTtLcvjEKHEuSF1zhYyOo
OJyPNbPHozigwrDpZ4l1b7rkajSXKmNYISEqhiFv8On7qTgHNWFtB2U1/ICkyHSY
du90TzR693HjFI4p0fyMg/HbyERKFidlzBZkFGYmIpgtmHRHv/j87y7rnvV8ej8C
AwEAAaNTMFEwHQYDVR0OBBYEFCIlJLxNK+/DCUMBRefwCVe+onujMB8GA1UdIwQY
MBaAFCIlJLxNK+/DCUMBRefwCVe+onujMA8GA1UdEwEB/wQFMAMBAf8wDQYJKoZI
hvcNAQELBQADggEBAApRSJrP+ybzzcGd0vvjdMMeDtnQF1NQNpMkpuRf9OeORP20
O8L05++EuH7Jjmlc4UFU7iIlDu/Cd476pDcKp73LxlMtGs4T8UsOLC+ZInjpqKsU
oIMIgBgEL3XgzReTl0748ZeCXIzE57PMIWbQsPheivbY+94FhihhF3bnAOLB+ZOH
CetVzLOHDg/JG0YCJFhuO7quYjKM2mZUjR4NVbTPhQADRTspjzI5XXR+6aA96UyI
EJKnkwW3nWQjp9ouzf1GmLCKln1zYAllSf9Kucpe4yMAIGgieGpoCMlaIpvNp8zj
0QXJYdHqV6G07jdSymm8TFHIVX2oAVBMSNsjXOg=
-----END CERTIFICATE-----
`;
// Origins declared by the test harness (server.js test-diagnostics route).

// Drive getConnectionHealth with every probe stubbed so the result is deterministic and offline.
function stubDeclaredProbes(t, { tunnel = false } = {}) {
  t.mock.method(microsoft, 'detectMicrosoftDevTunnelSetup', async () => ({
    installed: tunnel, signed_in: tunnel, mobile_url: tunnel ? 'https://real-3456.usw2.devtunnels.ms/m/' : '',
    managed_tunnel: { configured: tunnel, running: tunnel, access_mode: 'ctm_authenticated', public_probe: { checked: true, ctm_reachable: tunnel } },
  }));
  t.mock.method(microsoft, 'probeMicrosoftDevTunnelPublicAccess', async () => ({ checked: true, ctm_reachable: tunnel }));
}
function stableHealth(payload) {
  // checked_at / since / checked_at per record are wall-clock; strip them for byte comparison.
  return JSON.stringify(payload, (k, v) => (k === 'checked_at' || k === 'since' ? undefined : v));
}
const DECLARED_ORIGIN = 'https://example7-3456.use.devtunnels.ms';
// --- Microsoft's OWN account meter as a block + usage line ---

function accountLimits({ percent = 101, resets_at, used_text = '5.0 GB', limit_text = '5.0 GB' } = {}) {
  return { name: 'BandwidthPerUser', percent, used_text, limit_text, resets_at, checked_at: new Date().toISOString() };
}
function mockManagedTunnel(t, managed) {
  t.mock.method(microsoft, 'detectMicrosoftDevTunnelSetup', async () => ({ installed: true, signed_in: true, ...managed }));
}
test('Microsoft health probes the running tunnel before deciding phone pairing eligibility', async (t) => {
  const mobileUrl = 'https://health-3456.usw2.devtunnels.ms/m/';
  t.mock.method(microsoft, 'detectMicrosoftDevTunnelSetup', async () => ({
    installed: true,
    signed_in: true,
    mobile_url: mobileUrl,
    managed_tunnel: {
      configured: true,
      running: true,
      access_mode: 'ctm_authenticated',
      public_probe: { checked: true, ctm_reachable: false },
    },
  }));
  let reachable = true;
  const probe = t.mock.method(microsoft, 'probeMicrosoftDevTunnelPublicAccess', async (input) => {
    assert.equal(input.mobile_url, mobileUrl);
    return { checked: true, ctm_reachable: reachable };
  });
  const connected = await ch.probeMicrosoftHealth({});
  assert.equal(probe.mock.callCount(), 1);
  assert.equal(connected.pairable, true);
  assert.equal(connected.pairing_block_reason, '');
  reachable = false;
  const failed = await ch.probeMicrosoftHealth({});
  assert.equal(probe.mock.callCount(), 2);
  assert.equal(failed.pairable, false);
  assert.equal(failed.pairing_block_reason, 'public_probe_failed');
  assert.equal(failed.state, 'error');
  assert.notEqual(failed.detail, 'Connected.');
});
// The watchdog already probes the
// public URL on PUBLIC_PROBE_INTERVAL_MS (5 min) and persists the result as `public_probe`. Health
// used to ignore that and probe again on EVERY recompute — and the Access page polls — so CTM spent
// ~1.7 MB/h of the tunnel quota probing itself. A persisted probe younger than the interval is
// reused as-is; an older one (or one with no `checked_at` at all) is re-probed exactly as before.
test('Microsoft health reuses a fresh persisted public probe and re-probes a stale or unstamped one', async (t) => {
  const mobileUrl = 'https://reuse-3456.usw2.devtunnels.ms/m/';
  const now = Date.UTC(2026, 9, 19, 12, 0, 0);
  // Mutated between calls: the persisted `public_probe` the detector hands back.
  let publicProbe = { checked: true, ctm_reachable: true, checked_at: new Date(now - 60_000).toISOString() };
  t.mock.method(microsoft, 'detectMicrosoftDevTunnelSetup', async () => ({
    installed: true,
    signed_in: true,
    mobile_url: mobileUrl,
    managed_tunnel: {
      configured: true,
      running: true,
      access_mode: 'ctm_authenticated',
      public_probe: publicProbe,
    },
  }));
  const probe = t.mock.method(microsoft, 'probeMicrosoftDevTunnelPublicAccess', async () => ({
    checked: true, ctm_reachable: true, checked_at: new Date(now).toISOString(),
  }));

  // 60 s old — inside the 5 min window: the persisted probe is trusted, ZERO probes issued.
  const fresh = await ch.probeMicrosoftHealth({ now });
  assert.equal(probe.mock.callCount(), 0, 'a fresh persisted probe must not be re-issued');
  assert.equal(fresh.pairable, true);
  assert.equal(fresh.pairing_block_reason, '');
  assert.equal(fresh.state, 'ok');

  // 6 min old — outside the window: exactly one probe, and the fresh result is used.
  publicProbe = { checked: true, ctm_reachable: true, checked_at: new Date(now - 6 * 60_000).toISOString() };
  const stale = await ch.probeMicrosoftHealth({ now });
  assert.equal(probe.mock.callCount(), 1, 'a 6 min-old persisted probe is stale: exactly one probe');
  assert.equal(stale.pairable, true);

  // No `checked_at` at all (the legacy/persisted shape before the watchdog stamps one) is never
  // fresh — today's behaviour, unchanged.
  publicProbe = { checked: true, ctm_reachable: true };
  const unstamped = await ch.probeMicrosoftHealth({ now });
  assert.equal(probe.mock.callCount(), 2, 'a probe without checked_at is never fresh');
  assert.equal(unstamped.pairable, true);
});
// The public probe targets /m/manifest.json — same route and
// tunnel auth as /m/, but ~1 KB JSON instead of 28 KB of HTML. The probe only classifies the
// response, so its semantics are unchanged.
test('microsoftDevTunnelProbeUrl targets /m/manifest.json on the tunnel origin', () => {
  assert.equal(
    microsoft.microsoftDevTunnelProbeUrl({ managed_tunnel: { origin: 'https://x-3456.usw2.devtunnels.ms' } }),
    'https://x-3456.usw2.devtunnels.ms/m/manifest.json'
  );
  assert.equal(
    microsoft.microsoftDevTunnelProbeUrl({ mobile_url: 'https://x-3456.usw2.devtunnels.ms/m/?a=1#h' }),
    'https://x-3456.usw2.devtunnels.ms/m/manifest.json'
  );
});
test('recommended: single ok wins', () => {
  assert.equal(_pickRecommended([rec('microsoft', 'offline'), rec('memda', 'ok'), rec('tailscale', 'error')]), 'memda');
});
test('recommended: multiple ok → priority order microsoft>memda>tailscale', () => {
  assert.equal(_pickRecommended([rec('tailscale', 'ok'), rec('memda', 'ok'), rec('microsoft', 'ok')]), 'microsoft');
  assert.equal(_pickRecommended([rec('tailscale', 'ok'), rec('memda', 'ok')]), 'memda');
});
test('recommended: none pairable → no dead-link recommendation', () => {
  assert.equal(_pickRecommended([rec('microsoft', 'offline'), rec('memda', 'not_configured'), rec('tailscale', 'expired')]), null);
});
test('recommended: only pairable healthy methods may win', () => {
  const microsoft = { ...rec('microsoft', 'ok'), pairable: false };
  const tailscale = { ...rec('tailscale', 'warning'), pairable: true, origin: 'https://phone.example.test/m/' };
  assert.equal(_pickRecommended([microsoft, tailscale]), 'tailscale');
});
test('Microsoft pairability requires app-gated edge access and a strict reachable probe', () => {
  const base = {
    signed_in: true,
    mobile_url: 'https://example-3456.usw2.devtunnels.ms/m/',
    managed_tunnel: {
      running: true,
      desired_running: true,
      origin: 'https://example-3456.usw2.devtunnels.ms',
      access_mode: 'ctm_authenticated',
      access: { mode: 'ctm_authenticated', anonymous_connect: true },
      public_probe: { checked: true, ctm_reachable: true },
    },
  };
  assert.deepEqual(_microsoftPairability(base), {
    pairable: true,
    pairing_block_reason: '',
    management_at_risk: false,
  });
  assert.equal(_microsoftPairability({
    ...base,
    managed_tunnel: { ...base.managed_tunnel, access_mode: 'private_microsoft' },
  }).pairing_block_reason, 'provider_auth_gate');
  assert.equal(_microsoftPairability({
    ...base,
    managed_tunnel: { ...base.managed_tunnel, public_probe: { checked: true, ctm_reachable: false } },
  }).pairing_block_reason, 'public_probe_failed');
});
test('Microsoft credentials may be at risk without invalidating a proven reachable origin', () => {
  const p = _microsoftPairability({
    signed_in: false,
    mobile_url: 'https://example-3456.usw2.devtunnels.ms/m/',
    managed_tunnel: {
      running: true,
      access_mode: 'ctm_authenticated',
      access: { mode: 'ctm_authenticated', anonymous_connect: true },
      public_probe: { checked: true, ctm_reachable: true },
      renewal_blocked_by_login: false,
    },
  });
  assert.equal(p.pairable, true);
  assert.equal(p.management_at_risk, true);
  assert.equal(p.pairing_block_reason, '');

  const blocked = _microsoftPairability({
    signed_in: false,
    mobile_url: 'https://example-3456.usw2.devtunnels.ms/m/',
    managed_tunnel: {
      running: true,
      access_mode: 'ctm_authenticated',
      access: { mode: 'ctm_authenticated', anonymous_connect: true },
      public_probe: { checked: true, ctm_reachable: true },
      renewal_blocked_by_login: true,
    },
  });
  assert.equal(blocked.pairable, false);
  assert.equal(blocked.pairing_block_reason, 'login_required_for_renewal');
});
test('Tailscale pairability requires a running node and proof of the exact served certificate', () => {
  const setup = {
    mobile_url: 'https://laptop-a.tail.test:3456/m/',
    backend_state: 'Running',
  };
  const certificate = { managed: true, state: 'ok', fingerprint: 'AA:BB' };
  const recovery = { last_probe: { ok: true, fingerprint: 'aa:bb' } };
  assert.deepEqual(_tailscalePairability(setup, certificate, recovery), {
    pairable: true,
    pairing_block_reason: '',
  });
  assert.equal(_tailscalePairability(setup, certificate, {
    last_probe: { ok: true, fingerprint: 'CC:DD' },
  }).pairing_block_reason, 'served_certificate_mismatch');
  assert.equal(_tailscalePairability(setup, certificate, {}).pairing_block_reason, 'served_path_unverified');
  assert.equal(_tailscalePairability({ ...setup, backend_state: 'Stopped' }, certificate, recovery).pairing_block_reason, 'tailscale_offline');
});
test('Tailscale remains pairable during the renewal window when the served path is proven', () => {
  const eligibility = _tailscalePairability(
    { mobile_url: 'https://laptop-a.tail.test:3456/m/', backend_state: 'Running' },
    { managed: true, state: 'renewal_due', renewal_due: true, fingerprint: 'AA:BB' },
    { last_probe: { ok: true, fingerprint: 'AA:BB' } }
  );
  assert.equal(eligibility.pairable, true);
});
test('recommended: a verified-reachable public tunnel beats a tailnet-only tailscale ok', () => {
  // The exact bug: tailscale reports ok ("reachable on your tailnet") but the phone
  // isn't on the tailnet, while a public tunnel is actually reachable.
  assert.equal(_pickRecommended([
    recr('microsoft', 'ok', true),
    recr('tailscale', 'ok', null),
  ]), 'microsoft');
});
test('recommended: reachable=true wins even when its coarse state is not ok', () => {
  // Managed state can lag (offline) while the tunnel URL actually serves — trust the probe.
  const microsoft = recr('microsoft', 'offline', true);
  microsoft.pairable = true;
  microsoft.origin = 'https://microsoft.example.test/';
  assert.equal(_pickRecommended([
    microsoft,
    recr('tailscale', 'ok', null),
  ]), 'microsoft');
});
test('recommended: among reachable tunnels, _ORDER still decides', () => {
  const microsoft = recr('microsoft', 'warning', true);
  microsoft.pairable = true;
  microsoft.origin = 'https://microsoft.example.test/';
  assert.equal(_pickRecommended([
    recr('tailscale', 'ok', true),
    microsoft,
  ]), 'microsoft');
});
test('recommended: no reachable public tunnel → falls back to ok priority (tailscale sole ok)', () => {
  // Matches the directive: PREFER a reachable public tunnel; do not drop tailscale when
  // there is no reachable public alternative.
  assert.equal(_pickRecommended([
    recr('microsoft', 'offline', false),
    recr('tailscale', 'ok', null),
  ]), 'tailscale');
});
test('recommended: a dead (404) public tunnel does not get recommended over a tailscale ok', () => {
  assert.equal(_pickRecommended([
    recr('microsoft', 'ok', false),
    recr('tailscale', 'ok', null),
  ]), 'tailscale');
});
test('recommended: a SHARED-tailnet tailscale never produces a dead-link recommendation', () => {
  // Microsoft offline/unreachable, tailscale "ok" but on a shared tailnet the phone cannot
  // join → recommend nothing, not either dead origin.
  assert.equal(_pickRecommended([
    recshared('microsoft', 'offline', false, undefined),
    recshared('tailscale', 'ok', null, true),
  ]), null);
  // Even when microsoft is merely not_configured, a shared-tailnet tailscale must not win.
  assert.equal(_pickRecommended([
    recshared('microsoft', 'not_configured', null, undefined),
    recshared('tailscale', 'ok', null, true),
  ]), null);
});
test('recommended: a PERSONAL-tailnet tailscale (phone is a peer) still wins as sole ok', () => {
  // tailnet_shared === false → the phone can reach the MagicDNS URL, so keep recommending it.
  assert.equal(_pickRecommended([
    recshared('microsoft', 'offline', false, undefined),
    recshared('tailscale', 'ok', null, false),
  ]), 'tailscale');
});
test('_originIsUnverifiable: tailnet MagicDNS and loopback are unverifiable; public tunnels are not', () => {
  assert.equal(_originIsUnverifiable('https://hubhost001.example.ts.net:3456/m/'), true);
  assert.equal(_originIsUnverifiable('http://127.0.0.1:3456/m/'), true);
  assert.equal(_originIsUnverifiable('http://localhost:3456/'), true);
  assert.equal(_originIsUnverifiable('https://tunnel04-3456.usw3.devtunnels.ms/m/'), false);
  assert.equal(_originIsUnverifiable('not a url'), true);
});
test('_probeOriginReachable: tailnet origin is null (unverifiable), public 200 → true, 404 → false, cached', async () => {
  assert.equal(await _probeOriginReachable('https://x.example.ts.net:3456/m/'), null);
  let calls = 0;
  const fetch200 = async () => { calls += 1; return { status: 200 }; };
  const url = 'https://live-3456.usw3.devtunnels.ms/m/';
  assert.equal(await _probeOriginReachable(url, { fetch: fetch200, now: 1000 }), true);
  // Cached within TTL — no second fetch.
  assert.equal(await _probeOriginReachable(url, { fetch: fetch200, now: 1500 }), true);
  assert.equal(calls, 1);
  // A rotated/disconnected tunnel: relay answers 404 → definitively dead.
  assert.equal(await _probeOriginReachable('https://dead-3456.use.devtunnels.ms/m/', { fetch: async () => ({ status: 404 }) }), false);
  // 410 Gone is the same verdict as 404 — the URL is retired.
  assert.equal(await _probeOriginReachable('https://gone-3456.use.devtunnels.ms/m/', { fetch: async () => ({ status: 410 }) }), false);
  // Inconclusive signals must be null (never "dead"): 5xx, auth-gated 403, timeout/network error.
  assert.equal(await _probeOriginReachable('https://a5-3456.use.devtunnels.ms/m/', { fetch: async () => ({ status: 503 }) }), null);
  assert.equal(await _probeOriginReachable('https://a4-3456.use.devtunnels.ms/m/', { fetch: async () => ({ status: 403 }) }), null);
  assert.equal(await _probeOriginReachable('https://slow-3456.use.devtunnels.ms/m/', { fetch: async () => { throw new Error('AbortError'); } }), null);
});
// CTM checking its own tunnel is
// self-inflicted tunnel egress. The probe now fetches the ~1 KB /m/manifest.json (not the 28 KB
// /m/ shell) and marks the request so the ledger files it under the `self-probe` class.
test('_probeOriginReachable fetches /m/manifest.json with X-CTM-Self-Probe, keyed on the origin', async () => {
  const url = 'https://selfprobe-3456.usw2.devtunnels.ms/m/';
  const seen = [];
  const fetchImpl = async (u, init) => { seen.push({ u, init }); return { status: 200 }; };
  assert.equal(await _probeOriginReachable(url, { fetch: fetchImpl, now: 5000 }), true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].u, 'https://selfprobe-3456.usw2.devtunnels.ms/m/manifest.json');
  assert.equal(seen[0].init.headers['X-CTM-Self-Probe'], '1');
  assert.equal(seen[0].init.method, 'GET');
  assert.equal(seen[0].init.redirect, 'manual');
  // The cache key is still the ORIGIN: a second call inside the TTL does not fetch again.
  assert.equal(await _probeOriginReachable(url, { fetch: fetchImpl, now: 6000 }), true);
  assert.equal(seen.length, 1, 'cache hit on the origin — no second probe');
});
// The default re-check window moved from 60 s to 5 min. `now` is injected, so the
// boundary is exact rather than wall-clock dependent.
test('_probeOriginReachable re-probes only past the 5 minute default TTL', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return { status: 200 }; };
  const url = 'https://reachttl-3456.usw2.devtunnels.ms/m/';
  assert.equal(await _probeOriginReachable(url, { fetch: fetchImpl, now: 0 }), true);
  assert.equal(await _probeOriginReachable(url, { fetch: fetchImpl, now: 299_999 }), true, 'just under 5 min: still cached');
  assert.equal(calls, 1);
  assert.equal(await _probeOriginReachable(url, { fetch: fetchImpl, now: 300_001 }), true, 'past 5 min: probed again');
  assert.equal(calls, 2);
});
test('transitions: broken-edge detected only on the transition, not while staying broken', () => {
  ch._stateCache.clear();
  const t0 = '2026-06-03T00:00:00.000Z';
  const t1 = '2026-06-03T00:00:20.000Z';
  const t2 = '2026-06-03T00:00:40.000Z';

  // First observation: ok → no transition (no prior state).
  let recs = [rec('microsoft', 'ok')];
  let trans = _applyTransitions(recs, t0);
  assert.deepEqual(trans, []);
  assert.equal(recs[0].since, t0);

  // ok → offline = a broken edge → one transition; `since` resets.
  recs = [rec('microsoft', 'offline')];
  trans = _applyTransitions(recs, t1);
  assert.deepEqual(trans, [{ method: 'microsoft', from: 'ok', to: 'offline' }]);
  assert.equal(recs[0].since, t1);

  // Still offline on the next poll → NO new transition (no notification spam); `since` preserved.
  recs = [rec('microsoft', 'offline')];
  trans = _applyTransitions(recs, t2);
  assert.deepEqual(trans, []);
  assert.equal(recs[0].since, t1, 'since stays at when the break started');
});
test('transitions: recovery (offline → ok) is NOT a broken edge', () => {
  ch._stateCache.clear();
  _applyTransitions([rec('memda', 'offline')], '2026-06-03T01:00:00.000Z'); // seed broken
  const trans = _applyTransitions([rec('memda', 'ok')], '2026-06-03T01:00:20.000Z');
  assert.deepEqual(trans, [], 'recovering must not fire a broken-edge notification');
});
test('transitions: warning → expired counts as a broken edge', () => {
  ch._stateCache.clear();
  _applyTransitions([rec('tailscale', 'warning')], '2026-06-03T02:00:00.000Z');
  const trans = _applyTransitions([rec('tailscale', 'expired')], '2026-06-03T02:00:20.000Z');
  assert.deepEqual(trans, [{ method: 'tailscale', from: 'warning', to: 'expired' }]);
});
test('BROKEN set is exactly {expired, offline, error}', () => {
  assert.deepEqual([...ch.BROKEN].sort(), ['error', 'expired', 'offline']);
});
test('_renewalOverdueMs reports how far past schedule the worst renewal is', () => {
  const { _renewalOverdueMs } = ch._internal;
  const now = Date.parse('2026-06-10T12:00:00Z');
  assert.equal(_renewalOverdueMs({}, now), 0);
  assert.equal(_renewalOverdueMs({ next_tunnel_renewal_at: '2026-07-05T12:00:00Z' }, now), 0);
  // 2 days overdue on the tunnel renewal.
  assert.equal(
    _renewalOverdueMs({ next_tunnel_renewal_at: '2026-06-08T12:00:00Z', next_access_renewal_at: '2026-07-01T00:00:00Z' }, now),
    2 * 24 * 60 * 60 * 1000
  );
  // Worst of the two wins.
  assert.equal(
    _renewalOverdueMs({ next_tunnel_renewal_at: '2026-06-09T12:00:00Z', next_access_renewal_at: '2026-06-05T12:00:00Z' }, now),
    5 * 24 * 60 * 60 * 1000
  );
  assert.equal(_renewalOverdueMs({ next_tunnel_renewal_at: 'garbage' }, now), 0);
});
test('Tailscale reports the expired certificate loaded by HTTPS even when the new certificate directory is empty', async (t) => {
  const tailscale = require('../lib/tailscale-setup');
  const { X509Certificate } = require('node:crypto');
  const certificate = new X509Certificate(ACTIVE_TLS_CERT);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(certificate.validTo) + 1 });
  t.mock.method(tailscale, 'detectTailscaleSetup', async () => ({
    installed: true, available: true, backend_state: 'Running',
    dns_name: 'example.tail.test', mobile_url: 'https://example.tail.test:3456/m/',
    cert_exists: false, cert_path: '/new/tailscale-certs/example.tail.test.crt',
  }));
  const result = await ch.probeTailscaleHealth({
    tlsConfig: { enabled: true, certPath: '/old/tailscale-certs/example.tail.test.crt', options: { cert: ACTIVE_TLS_CERT } },
  });
  assert.equal(result.state, 'expired');
  assert.equal(result.pairable, false);
  assert.equal(result.pairing_block_reason, 'certificate_expired');
  assert.match(result.detail, /expired/i);
});
test('Tailscale fails closed when the active HTTPS certificate is malformed', async (t) => {
  const tailscale = require('../lib/tailscale-setup');
  t.mock.method(tailscale, 'detectTailscaleSetup', async () => ({
    installed: true, available: true, backend_state: 'Running', cert_exists: false,
    dns_name: 'example.tail.test', mobile_url: 'https://example.tail.test:3456/m/',
  }));
  const result = await ch.probeTailscaleHealth({
    tlsConfig: { enabled: true, options: { cert: 'invalid certificate' } },
  });
  assert.equal(result.state, 'expired');
  assert.equal(result.pairing_block_reason, 'certificate_invalid');
});
test('declared origins join pairable_origins with a declared record and change eligibility_revision', async (t) => {
  stubDeclaredProbes(t);
  const base = await ch.getConnectionHealth({});
  assert.equal(base.pairable_origins.includes(DECLARED_ORIGIN), false);
  const withDeclared = await ch.getConnectionHealth({ declaredPairableOrigins: new Set([DECLARED_ORIGIN, 'http://insecure.example.test', 'not a url']) });
  assert.ok(withDeclared.pairable_origins.includes(DECLARED_ORIGIN));
  const rec = withDeclared.methods.find((m) => m.method === 'declared');
  assert.ok(rec, 'declared record present');
  assert.equal(rec.pairable, true);
  assert.equal(rec.origin, DECLARED_ORIGIN);
  assert.equal(withDeclared.methods.filter((m) => m.method === 'declared').length, 1, 'non-https and unparsable entries are skipped');
  assert.notEqual(withDeclared.eligibility_revision, base.eligibility_revision);
});
// A registered
// probe's held aliases (`alias_origins` — e.g. a relay coordinator alias) are the same client, the
// same tunnel, so they join `pairable_origins` beside the record's own origin, and they are part of
// the eligibility revision. The probe is registered the way a plugin host would serve it
// (`shared/plugin-host.listHealthProbes`), stubbed like the built-in detectors above.
test('a registered probe\'s alias_origins join pairable_origins and change eligibility_revision', async (t) => {
  stubDeclaredProbes(t);
  const host = require('@memda/shared/plugin-host');
  const OWN_ORIGIN = 'https://probe-own.example.test';
  const ALIAS_ORIGIN = 'https://probe-alias.example.test';
  let aliasOrigins = [ALIAS_ORIGIN];
  t.mock.method(host, 'listHealthProbes', () => ([{
    id: 'memda',
    run: async () => ({
      method: 'memda',
      state: 'ok',
      detail: 'Relay connected.',
      origin: OWN_ORIGIN,
      pairable: true,
      pairing_block_reason: '',
      origin_reachable: null,
      alias_origins: aliasOrigins,
    }),
  }]));

  const withAlias = await ch.getConnectionHealth({});
  const record = withAlias.methods.find((m) => m.method === 'memda');
  assert.ok(record, 'the registered probe is in the record union');
  assert.deepEqual(record.alias_origins, [ALIAS_ORIGIN]);
  assert.ok(withAlias.pairable_origins.includes(OWN_ORIGIN), JSON.stringify(withAlias.pairable_origins));
  assert.ok(withAlias.pairable_origins.includes(ALIAS_ORIGIN), `both names this box serves are pairable: ${JSON.stringify(withAlias.pairable_origins)}`);

  // The same record without the alias is a DIFFERENT eligibility revision: the reachable name list
  // is part of the revision, so a held alias appearing/disappearing republishes it.
  aliasOrigins = [];
  const withoutAlias = await ch.getConnectionHealth({});
  assert.equal(withoutAlias.pairable_origins.includes(ALIAS_ORIGIN), false);
  assert.notEqual(withAlias.eligibility_revision, withoutAlias.eligibility_revision);

  // An unreachable origin takes its aliases with it: the whole record is excluded, so neither the
  // own name nor the alias is offered for pairing.
  ch._internal._reachCache.set(OWN_ORIGIN, { at: Date.now(), reachable: false });
  try {
    aliasOrigins = [ALIAS_ORIGIN];
    const unreachable = await ch.getConnectionHealth({});
    assert.equal(unreachable.pairable_origins.includes(OWN_ORIGIN), false);
    assert.equal(unreachable.pairable_origins.includes(ALIAS_ORIGIN), false);
  } finally {
    ch._internal._reachCache.delete(OWN_ORIGIN);
  }
});
test('declared origins never displace a real recommended method', async (t) => {
  stubDeclaredProbes(t);
  const base = await ch.getConnectionHealth({});
  const withDeclared = await ch.getConnectionHealth({ declaredPairableOrigins: [DECLARED_ORIGIN] });
  // Reachability of the declared origin is unknown (null) so a proven-reachable real tunnel, if any, still wins;
  // with none, the recommendation is by rank and must not move away from a ranked method.
  if (base.recommended) assert.equal(withDeclared.recommended, base.recommended);
});
test('absent or empty declaredPairableOrigins is byte-identical to today', async (t) => {
  stubDeclaredProbes(t);
  const none = await ch.getConnectionHealth({});
  const empty = await ch.getConnectionHealth({ declaredPairableOrigins: [] });
  const emptySet = await ch.getConnectionHealth({ declaredPairableOrigins: new Set() });
  assert.equal(stableHealth(empty), stableHealth(none));
  assert.equal(stableHealth(emptySet), stableHealth(none));
});
// --- Dev Tunnels edge 429 quota block surfaced by health --------------

test('Microsoft health reports a blocked tunnel from persisted state without probing', async (t) => {
  const blockedUntil = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  t.mock.method(microsoft, 'detectMicrosoftDevTunnelSetup', async () => ({
    installed: true,
    signed_in: true,
    mobile_url: 'https://blocked-3456.usw2.devtunnels.ms/m/',
    managed_tunnel: {
      configured: true,
      running: true,
      access_mode: 'ctm_authenticated',
      edge_block: { kind: 'account_quota', blocked_until: blockedUntil, retry_after_ms: 340458000, limiter: 'x-ms-ratelimit' },
    },
  }));
  const probe = t.mock.method(microsoft, 'probeMicrosoftDevTunnelPublicAccess', async () => {
    throw new Error('no probe may run while the edge block is active');
  });
  const blocked = await ch.probeMicrosoftHealth({});
  assert.equal(probe.mock.callCount(), 0, 'the persisted block replaces the probe');
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.detail, `Microsoft Dev Tunnels is refusing this tunnel until ${blockedUntil} (HTTP 429).`);
  assert.deepEqual(blocked.tunnel_block, { kind: 'account_quota', blocked_until: blockedUntil });
  assert.equal(blocked.pairable, false);
  assert.equal(blocked.pairing_block_reason, 'tunnel_quota_blocked');
});
test('Microsoft health clears tunnel_block once the edge block is in the past', async (t) => {
  t.mock.method(microsoft, 'detectMicrosoftDevTunnelSetup', async () => ({
    installed: true,
    signed_in: true,
    mobile_url: 'https://open-3456.usw2.devtunnels.ms/m/',
    managed_tunnel: {
      configured: true,
      running: true,
      access_mode: 'ctm_authenticated',
      edge_block: { kind: 'account_quota', blocked_until: new Date(Date.now() - 1000).toISOString() },
    },
  }));
  t.mock.method(microsoft, 'probeMicrosoftDevTunnelPublicAccess', async () => ({ checked: true, ctm_reachable: true }));
  const open = await ch.probeMicrosoftHealth({});
  assert.equal(open.state, 'ok');
  assert.equal(open.tunnel_block, null);
  assert.equal(open.pairable, true);
});
test('connection-health payload carries tunnel_block at the top level', async (t) => {
  const blockedUntil = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  t.mock.method(microsoft, 'detectMicrosoftDevTunnelSetup', async () => ({
    installed: true,
    signed_in: true,
    mobile_url: 'https://blocked-3456.usw2.devtunnels.ms/m/',
    managed_tunnel: {
      configured: true,
      running: true,
      access_mode: 'ctm_authenticated',
      edge_block: { kind: 'account_quota', blocked_until: blockedUntil },
    },
  }));
  t.mock.method(microsoft, 'probeMicrosoftDevTunnelPublicAccess', async () => {
    throw new Error('no probe may run while the edge block is active');
  });
  const payload = await ch.getConnectionHealth({});
  assert.deepEqual(payload.tunnel_block, { kind: 'account_quota', blocked_until: blockedUntil });
  const microsoftRecord = payload.methods.find((m) => m.method === 'microsoft');
  assert.equal(microsoftRecord.state, 'blocked');
  assert.deepEqual(microsoftRecord.tunnel_block, { kind: 'account_quota', blocked_until: blockedUntil });
});
test('connection-health payload has tunnel_block null when the tunnel is not blocked', async (t) => {
  t.mock.method(microsoft, 'detectMicrosoftDevTunnelSetup', async () => ({
    installed: true,
    signed_in: true,
    mobile_url: 'https://healthy-3456.usw2.devtunnels.ms/m/',
    managed_tunnel: { configured: true, running: true, access_mode: 'ctm_authenticated' },
  }));
  t.mock.method(microsoft, 'probeMicrosoftDevTunnelPublicAccess', async () => ({ checked: true, ctm_reachable: true }));
  const payload = await ch.getConnectionHealth({});
  assert.equal(payload.tunnel_block, null);
  const microsoftRecord = payload.methods.find((m) => m.method === 'microsoft');
  assert.equal(microsoftRecord.tunnel_block, null);
});
test('Microsoft health degrades to an error record when setup detection throws', async (t) => {
  t.mock.method(microsoft, 'detectMicrosoftDevTunnelSetup', async () => {
    throw new Error('detection exploded');
  });
  const record = await ch.probeMicrosoftHealth({});
  assert.equal(record.state, 'error');
  assert.equal(record.detail, 'detection exploded');
  assert.equal(record.tunnel_block, null, 'no probe ran, so there is no block to report');
});
test('Microsoft health reports an account-quota block from the meter alone (no edge block)', async (t) => {
  const resetsAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  mockManagedTunnel(t, {
    mobile_url: 'https://blocked-3456.usw2.devtunnels.ms/m/',
    managed_tunnel: { configured: true, running: true, access_mode: 'ctm_authenticated', account_limits: accountLimits({ percent: 101, resets_at: resetsAt }) },
  });
  const probe = t.mock.method(microsoft, 'probeMicrosoftDevTunnelPublicAccess', async () => {
    throw new Error('no probe may run while the account quota is spent');
  });
  const blocked = await ch.probeMicrosoftHealth({});
  assert.equal(probe.mock.callCount(), 0, 'the account block replaces the probe');
  assert.equal(blocked.state, 'blocked');
  assert.deepEqual(blocked.tunnel_block, { kind: 'account_quota', blocked_until: resetsAt });
  assert.equal(blocked.pairable, false);
  assert.equal(blocked.pairing_block_reason, 'tunnel_quota_blocked');
  assert.equal(blocked.tunnel_account_usage.percent, 101);
  assert.equal(blocked.tunnel_account_usage.resets_at, resetsAt);
});
test('connection-health payload carries tunnel_account_usage at the top level', async (t) => {
  const resetsAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  mockManagedTunnel(t, {
    mobile_url: 'https://blocked-3456.usw2.devtunnels.ms/m/',
    managed_tunnel: { configured: true, running: true, access_mode: 'ctm_authenticated', account_limits: accountLimits({ percent: 101, resets_at: resetsAt }) },
  });
  t.mock.method(microsoft, 'probeMicrosoftDevTunnelPublicAccess', async () => {
    throw new Error('no probe may run while the account quota is spent');
  });
  const payload = await ch.getConnectionHealth({});
  assert.deepEqual(payload.tunnel_block, { kind: 'account_quota', blocked_until: resetsAt });
  assert.equal(payload.tunnel_account_usage.percent, 101);
  assert.equal(payload.tunnel_account_usage.resets_at, resetsAt);
  assert.equal(payload.tunnel_account_usage.used_text, '5.0 GB');
  assert.equal(payload.tunnel_account_usage.limit_text, '5.0 GB');
  assert.equal(payload.tunnel_account_usage.warn, true);
});
test('account meter at 85% is a non-blocking warning; at 50% it is a plain usage line', async (t) => {
  const reachable = { checked: true, ctm_reachable: true };
  mockManagedTunnel(t, {
    mobile_url: 'https://warn-3456.usw2.devtunnels.ms/m/',
    managed_tunnel: { configured: true, running: true, access_mode: 'ctm_authenticated', account_limits: accountLimits({ percent: 85, resets_at: new Date(Date.now() + 60 * 60 * 1000).toISOString() }) },
  });
  t.mock.method(microsoft, 'probeMicrosoftDevTunnelPublicAccess', async () => reachable);
  const warn = await ch.probeMicrosoftHealth({});
  assert.notEqual(warn.state, 'blocked', 'a sub-100% meter does not block');
  assert.equal(warn.tunnel_block, null);
  assert.equal(warn.tunnel_account_usage.warn, true, '85% crosses the 80% warn threshold');
  assert.equal(warn.tunnel_account_usage.percent, 85);
  assert.equal(warn.pairable, true, 'the tunnel still works below 100%');

  mockManagedTunnel(t, {
    mobile_url: 'https://ok-3456.usw2.devtunnels.ms/m/',
    managed_tunnel: { configured: true, running: true, access_mode: 'ctm_authenticated', account_limits: accountLimits({ percent: 50, resets_at: new Date(Date.now() + 60 * 60 * 1000).toISOString() }) },
  });
  const ok = await ch.probeMicrosoftHealth({});
  assert.equal(ok.tunnel_account_usage.warn, false);
  assert.equal(ok.tunnel_account_usage.percent, 50);
  assert.equal(ok.pairable, true);
});
// An outbound-only machine
// accepts no inbound connection, so health offers NO tunnel action at all (no install/start/login/
// recover) and names the reason instead. Same fixture both ways — only the machine-self fact differs.
test('an outbound-only machine reports no tunnel action and names the reason; the fact off keeps today\'s start action', async (t) => {
  const machineSelf = require('../lib/machine-self');
  const mobileUrl = 'https://outbound-only-3456.usw2.devtunnels.ms/m/';
  mockManagedTunnel(t, { mobile_url: mobileUrl, managed_tunnel: { configured: false } });
  const probe = t.mock.method(microsoft, 'probeMicrosoftDevTunnelPublicAccess', async () => {
    throw new Error('no public probe may run for an outbound-only machine');
  });
  const prevFlag = process.env.CTM_OUTBOUND_ONLY_POLICY;
  const realCurrent = machineSelf.current;
  process.env.CTM_OUTBOUND_ONLY_POLICY = '1';
  machineSelf.current = () => ({ outboundOnly: true });
  try {
    const record = await ch.probeMicrosoftHealth({});
    assert.equal(probe.mock.callCount(), 0, 'no public probe ran — the machine must not serve one');
    assert.equal(record.state, 'not_configured');
    assert.equal(record.action, null, 'no install/start/login/recover action is offered');
    assert.equal(record.reason, 'outbound_only_machine');
    assert.equal(record.pairable, false);
    assert.equal(record.pairing_block_reason, 'outbound_only_machine');
    assert.equal(record.tunnel_block, null, 'nothing is blocked; there is simply nothing to start');
    assert.equal(record.tunnel_account_usage, null);

    // The SAME fixture with the fact off is today's record, WITH its start action and no reason.
    machineSelf.current = () => ({ outboundOnly: false });
    const normal = await ch.probeMicrosoftHealth({});
    assert.equal(normal.state, 'not_configured');
    assert.equal(normal.action && normal.action.kind, 'start');
    assert.equal(normal.reason, undefined);

    // The FAILURE path of the added call: a policy reader that throws reads "not in force", so the
    // fault can only ever restore today's record — it never suppresses an action by accident.
    const outbound = require('../lib/outbound-only');
    const realReader = outbound.outboundOnlyInForce;
    outbound.outboundOnlyInForce = () => { throw new Error('policy read failed'); };
    try {
      const faulted = await ch.probeMicrosoftHealth({});
      assert.equal(faulted.action && faulted.action.kind, 'start', 'a policy fault never suppresses an action');
      assert.equal(faulted.reason, undefined);
    } finally {
      outbound.outboundOnlyInForce = realReader;
    }
  } finally {
    machineSelf.current = realCurrent;
    if (prevFlag === undefined) delete process.env.CTM_OUTBOUND_ONLY_POLICY;
    else process.env.CTM_OUTBOUND_ONLY_POLICY = prevFlag;
  }
});
test('reachability annotation never fetches a blocked tunnel origin', async () => {
  // A record carrying a live edge block must not be fetched — the origin-root GET
  // hits the same blocked Dev Tunnels edge and burns the exhausted quota.
  const blockedUntil = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const records = [
    {
      method: 'microsoft',
      state: 'blocked',
      detail: 'blocked',
      origin: 'https://blocked-nofetch-3456.usw2.devtunnels.ms/m/',
      tunnel_block: { kind: 'account_quota', blocked_until: blockedUntil },
    },
    {
      method: 'microsoft',
      state: 'ok',
      detail: 'healthy',
      origin: 'https://open-nofetch-3456.usw2.devtunnels.ms/m/',
      tunnel_block: null,
    },
  ];
  let fetches = 0;
  const fetch = async (url) => { fetches += 1; return { status: 200 }; };
  await ch._internal._annotateReachability(records, { fetch });
  assert.equal(fetches, 1, 'only the healthy origin was fetched; the blocked one was not');
  assert.equal(records[0].origin_reachable, false, 'a blocked origin is unreachable by definition, no probe needed');
  assert.equal(records[1].origin_reachable, true, 'the healthy origin is still probed normally');
  // A record whose tunnel_block is absent (legacy shape) keeps today's probing behaviour.
  const legacy = [{ method: 'microsoft', state: 'ok', detail: 'legacy', origin: 'https://legacy-nofetch-3456.usw2.devtunnels.ms/m/' }];
  await ch._internal._annotateReachability(legacy, { fetch });
  assert.equal(fetches, 2, 'records without tunnel_block are still probed');
  assert.equal(legacy[0].origin_reachable, true);
});
// The recovery-log latch also announces the meter-driven block (no edge_block, so it
// must name the account meter and its reset window) once per condition, not per 30 s tick.
test('recovery latch announces the account-quota block from the meter, once per condition', () => {
  const { createTunnelRecoveryLogLatch } = require('../lib/devtunnel-edge-limit');
  const lines = [];
  const latch = createTunnelRecoveryLogLatch((line) => lines.push(line));
  const retryAt = '2026-10-16T03:37:58.000Z';
  for (let i = 0; i < 5; i += 1) {
    latch.onFailure({ reason: 'tunnel_quota_blocked', quota_source: 'account_limits', retry_at: retryAt }, 'watchdog');
  }
  assert.deepEqual(lines, [`  Microsoft dev tunnel monthly bandwidth quota is spent (account_limits); waiting until ${retryAt}`]);
  // A moved reset window is a NEW condition.
  latch.onFailure({ reason: 'tunnel_quota_blocked', quota_source: 'account_limits', retry_at: '2026-10-16T04:00:00.000Z' }, 'watchdog');
  assert.equal(lines.length, 2);
});
// --- The tunnel egress ledger --------------------------------------
// Moved here from tests/tunnel-egress-ledger.test.js (test-file-count house rule).
// The boot load is async: `ledger.ready` resolves after the file (if any) was merged;
// every test that asserts loaded state awaits it first.

test('routeClass classifies phone html, static assets, api segments, and everything else', () => {
  assert.equal(routeClass('/m/'), 'm-html');
  assert.equal(routeClass('/m'), 'm-html');
  assert.equal(routeClass('/m/index.html'), 'm-html');
  assert.equal(routeClass('/js/app.js'), 'static');
  assert.equal(routeClass('/css/setup.css'), 'static');
  assert.equal(routeClass('/fonts/inter.woff2'), 'static');
  assert.equal(routeClass('/m/app.js'), 'static');
  assert.equal(routeClass('/m/manifest.json'), 'static');
  assert.equal(routeClass('/m/sw.js'), 'static');
  assert.equal(routeClass('/api/phone/health'), 'api:phone');
  assert.equal(routeClass('/api/setup/connection-health'), 'api:setup');
  assert.equal(routeClass('/api/auth/ws-ticket'), 'api:auth');
  assert.equal(routeClass('/api/sessionS/1'), 'api:sessions', 'the segment is lowercased first');
  assert.equal(routeClass('/api/Sessions/1'), 'api:sessions');
  assert.equal(routeClass('/api/no#way'), 'api:no');
  assert.equal(routeClass('/api/bad_seg/x'), 'other'); // underscore is not [a-z0-9-]
  assert.equal(routeClass('/api/'), 'other'); // empty segment
  assert.equal(routeClass('/'), 'other');
  assert.equal(routeClass('/health'), 'other');
  assert.equal(routeClass(''), 'other');
  assert.equal(routeClass(null), 'other');
});
test('formatTunnelBytes is MB with 0 decimals below 1 GiB and GB with 1 decimal at/above', () => {
  assert.equal(formatTunnelBytes(0), '0 MB');
  assert.equal(formatTunnelBytes(512 * 1024), '0 MB');
  assert.equal(formatTunnelBytes(5 * 1024 * 1024), '5 MB');
  assert.equal(formatTunnelBytes(900 * 1024 * 1024), '900 MB');
  assert.equal(formatTunnelBytes(1024 ** 3), '1.0 GB');
  assert.equal(formatTunnelBytes(5 * 1024 ** 3), '5.0 GB');
  assert.equal(formatTunnelBytes(TUNNEL_BANDWIDTH_QUOTA_BYTES), '5.0 GB');
  assert.equal(formatTunnelBytes(-1), '0 MB');
  assert.equal(formatTunnelBytes('not-a-number'), '0 MB');
});
test('quota is exactly 5368709120 bytes and the cadence constants are as specified', () => {
  assert.equal(TUNNEL_BANDWIDTH_QUOTA_BYTES, 5368709120);
  assert.equal(LEDGER_FLUSH_MS, 60_000);
  assert.equal(LEDGER_RETENTION_HOURS, 35 * 24);
  assert.equal(WS_SAMPLE_MS, 60_000);
});
test('trackHttp records the socket bytesWritten delta and one request on finish', () => {
  const timers = fakeTimers();
  const ledger = createTunnelEgressLedger({
    filePath: null,
    now: () => BASE_MS,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
  });
  const { req, res } = fakeReqRes({ url: '/js/app.js', startBytes: 1000 });
  ledger.trackHttp(req, res);
  req.socket.bytesWritten = 4500; // CTM wrote 3500 response bytes
  res.emit('finish');
  const snap = ledger.snapshot({});
  assert.equal(snap.by_class.static.bytes, 3500);
  assert.equal(snap.by_class.static.requests, 1);
  assert.equal(snap.period_bytes, 3500);
  assert.equal(snap.period_requests, 1);
  assert.equal(snap.quota_bytes, TUNNEL_BANDWIDTH_QUOTA_BYTES);
  ledger.stop();
});
test('trackHttp counts the delta exactly once even when both finish and close fire', () => {
  const timers = fakeTimers();
  const ledger = createTunnelEgressLedger({
    filePath: null,
    now: () => BASE_MS,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
  });
  const { req, res } = fakeReqRes({ url: '/api/phone/health', startBytes: 10 });
  ledger.trackHttp(req, res);
  req.socket.bytesWritten = 110;
  res.emit('finish');
  res.emit('close');
  res.emit('finish');
  const snap = ledger.snapshot({});
  assert.equal(snap.by_class['api:phone'].bytes, 100);
  assert.equal(snap.by_class['api:phone'].requests, 1, 'the FIRST of finish/close wins, once');
  ledger.stop();
});
test('trackHttp classifies from the request URL and tolerates a malformed one', () => {
  const timers = fakeTimers();
  const ledger = createTunnelEgressLedger({
    filePath: null,
    now: () => BASE_MS,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
  });
  const fine = fakeReqRes({ url: '/m/index.html?v=3', startBytes: 0 });
  ledger.trackHttp(fine.req, fine.res);
  fine.req.socket.bytesWritten = 200;
  fine.res.emit('close');
  const bad = fakeReqRes({ url: 'http://[::1', startBytes: 0 }); // new URL() throws
  ledger.trackHttp(bad.req, bad.res);
  bad.req.socket.bytesWritten = 50;
  bad.res.emit('close');
  const snap = ledger.snapshot({});
  assert.equal(snap.by_class['m-html'].bytes, 200);
  assert.equal(snap.by_class['m-html'].requests, 1);
  assert.equal(snap.by_class.other.bytes, 50, 'unparseable URL still counts, class other');
  assert.equal(snap.by_class.other.requests, 1);
  ledger.stop();
});
test('trackHttp treats missing and lower bytesWritten as zero delta, never negative', () => {
  const timers = fakeTimers();
  const ledger = createTunnelEgressLedger({
    filePath: null,
    now: () => BASE_MS,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
  });
  const missing = fakeReqRes({ url: '/m/' });
  missing.req.socket = { }; // fake socket without bytesWritten
  ledger.trackHttp(missing.req, missing.res);
  missing.res.emit('finish');
  const reused = fakeReqRes({ url: '/m/', startBytes: 900 });
  ledger.trackHttp(reused.req, reused.res);
  reused.req.socket.bytesWritten = 100; // keep-alive socket reused: counter lower than baseline
  reused.res.emit('finish');
  const snap = ledger.snapshot({});
  assert.equal(snap.by_class['m-html'].bytes, 0, 'missing -> 0, negative delta -> 0');
  assert.equal(snap.by_class['m-html'].requests, 2);
  ledger.stop();
});
test('trackHttp with no res listeners records nothing and never throws', () => {
  const timers = fakeTimers();
  const ledger = createTunnelEgressLedger({
    filePath: null,
    now: () => BASE_MS,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
  });
  const { req } = fakeReqRes({});
  ledger.trackHttp(req, null);
  const snap = ledger.snapshot({});
  assert.equal(snap.period_bytes, 0);
  assert.equal(snap.period_requests, 0);
  ledger.stop();
});
test('trackWs counts one request at track time and byte deltas on sample and close', () => {
  const timers = fakeTimers();
  const ledger = createTunnelEgressLedger({
    filePath: null,
    now: () => BASE_MS,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
  });
  const ws = fakeWs({ startBytes: 500 });
  ledger.trackWs(ws);
  assert.equal(ledger.snapshot({}).by_class.ws.requests, 1, '1 request counted at track time');
  assert.equal(ledger.snapshot({}).by_class.ws.bytes, 0, 'no bytes yet');
  ws._socket.bytesWritten = 1500;
  timers.tickAll(); // first 60 s sample
  ws._socket.bytesWritten = 2200;
  timers.tickAll(); // second sample
  ws._socket.bytesWritten = 3000;
  ws.emit('close'); // close sample
  const snap = ledger.snapshot({});
  assert.equal(snap.by_class.ws.bytes, 2500, '1500-500 + 2200-1500 + 3000-2200');
  assert.equal(snap.by_class.ws.requests, 1, 'close adds bytes, not requests');
  // A late timer tick after close must not double-count.
  timers.tickAll();
  assert.equal(ledger.snapshot({}).by_class.ws.bytes, 2500);
  ledger.stop();
});
test('trackWs clears its sampling timer on close', () => {
  const timers = fakeTimers();
  const ledger = createTunnelEgressLedger({
    filePath: null,
    now: () => BASE_MS,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
  });
  const ws = fakeWs({ startBytes: 0 });
  ledger.trackWs(ws);
  assert.equal(timers.timers.length, 2, 'flush timer + ws sample timer');
  assert.equal(timers.timers[0].unrefd, true, 'flush interval is unrefd');
  assert.equal(timers.timers[1].unrefd, true, 'ws sample interval is unrefd');
  ws._socket.bytesWritten = 700;
  ws.emit('close');
  assert.equal(timers.cleared.has(timers.timers[1]), true, 'close cleared the sample timer');
  assert.equal(ledger.snapshot({}).by_class.ws.bytes, 700);
  ledger.stop();
});
test('trackWs treats missing and lower bytesWritten as zero, never negative', () => {
  const timers = fakeTimers();
  const ledger = createTunnelEgressLedger({
    filePath: null,
    now: () => BASE_MS,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
  });
  const noSocket = new EventEmitter(); // no _socket at all
  ledger.trackWs(noSocket);
  noSocket.emit('close');
  const rewound = fakeWs({ startBytes: 400 });
  ledger.trackWs(rewound);
  rewound._socket.bytesWritten = 100; // counter went backwards
  timers.tickAll();
  rewound._socket.bytesWritten = 90;
  rewound.emit('close');
  const snap = ledger.snapshot({});
  assert.equal(snap.by_class.ws.bytes, 0);
  assert.equal(snap.by_class.ws.requests, 2);
  ledger.stop();
});
test('flush writes the file shape and a new ledger reading it reports the same snapshot', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-egress-'));
  const filePath = path.join(dir, 'egress-ledger.json');
  const timers = fakeTimers();
  const writes = [];
  const ledger = createTunnelEgressLedger({
    filePath,
    now: () => BASE_MS,
    writeFile: async (file, body) => {
      writes.push({ file, body });
      fs.writeFileSync(file, body);
    },
    rename: async (from, to) => fs.renameSync(from, to),
    mkdir: async (target) => fs.mkdirSync(target, { recursive: true }),
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
  });
  const { req, res } = fakeReqRes({ url: '/js/app.js', startBytes: 0 });
  ledger.trackHttp(req, res);
  req.socket.bytesWritten = 4096;
  res.emit('finish');
  const ws = fakeWs({ startBytes: 0 });
  ledger.trackWs(ws);
  ws._socket.bytesWritten = 900;
  ws.emit('close');
  await ledger.flush();
  assert.equal(writes.length, 1, 'one flush -> one write');
  assert.equal(writes[0].file, `${filePath}.tmp-${process.pid}`, 'the write targets the tmp path');
  const onDisk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.equal(onDisk.version, 1);
  const hourKey = new Date(BASE_MS).toISOString().slice(0, 13);
  assert.deepEqual(onDisk.hours, {
    [hourKey]: { static: [4096, 1], ws: [900, 1] },
  });
  const reloaded = createTunnelEgressLedger({
    filePath,
    now: () => BASE_MS + 1000,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
  });
  await reloaded.ready; // the boot load is async — wait for the file to be merged
  const snap = ledger.snapshot({});
  const reloadedSnap = reloaded.snapshot({});
  assert.deepEqual(reloadedSnap.by_class, snap.by_class);
  assert.equal(reloadedSnap.period_bytes, snap.period_bytes);
  assert.equal(reloadedSnap.period_requests, snap.period_requests);
  assert.equal(reloadedSnap.period_start, snap.period_start);
  ledger.stop();
  reloaded.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});
