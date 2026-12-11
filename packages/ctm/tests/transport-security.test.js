'use strict';

// @test-inputs: ../lib/transport-security.js ../../shared/request-provenance.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { authorizeOwnerBrowserRequest } = require('../lib/owner-request-integrity');
const {
  admitTunnelCompressionOffer,
} = require('../lib/tunnel-ws-compression');
const provenance = require('@memda/shared/request-provenance');
const vendoredProvenance = require('@memda/shared/request-provenance');
const { projectDirs } = require('../../../tools/lib-repo-layout');

// Not literal path segments: the export renames both directories (memda -> packages/agent,
// shared -> packages/shared), so the guard test below spells them through the layout table
// instead of a literal, per tools/layout-literal-lint.js's join-segment/project-literal rules.
const AGENT_PROJECT_DIR = projectDirs()['memda'];
const SHARED_DIR = projectDirs()['shared-storage'];

const {
  applySecurityHeaders,
  classifyTunnelRequest,
  FORWARDED_FAMILY,
  getBindHostCandidates,
  isLoopbackHostName,
  isLoopbackRequest,
  isLocalOrTailnetRequest,
  loadTlsOptions,
  normalizeBindHost,
  originAllowed,
  parseAllowedOrigins,
  primaryProcessIpLockoutExemptions,
  requestClientIp,
  requestBrowserOrigin,
  requestOrigin,
  rejectInvalidOriginRequest,
  rejectInvalidOriginUpgrade,
  ingressTrustedHosts,
} = require('../lib/transport-security');
const {
  req, loopbackReq, headerSink, isTunnelHost, tunnelClassReq,
  PROVENANCE_EXPORTS, PROVENANCE_VALUE_EXPORTS, originReq, INVALID_ORIGIN_STRINGS, MALFORMED_BROWSER_VALUES,
} = require('./helpers/transport-security-fixtures');

test('normalizeBindHost allows loopback and Tailscale addresses only', () => {
  assert.equal(normalizeBindHost('').host, '127.0.0.1');
  assert.equal(normalizeBindHost('127.0.0.1').ok, true);
  assert.equal(normalizeBindHost('localhost').ok, true);
  assert.equal(normalizeBindHost('100.64.0.1').ok, true);
  assert.equal(normalizeBindHost('100.127.255.254').ok, true);
  assert.equal(normalizeBindHost('fd7a:115c:a1e0::1').ok, true);
  assert.equal(normalizeBindHost('0.0.0.0').code, 'wildcard_host_not_allowed');
  assert.equal(normalizeBindHost('::').code, 'wildcard_host_not_allowed');
  assert.equal(normalizeBindHost('192.168.1.20').code, 'unsupported_host');
  assert.equal(normalizeBindHost('10.0.0.20').code, 'unsupported_host');
});

test('getBindHostCandidates does not offer wildcard or LAN addresses', () => {
  const candidates = getBindHostCandidates({
    lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    en0: [{ address: '192.168.1.20', family: 'IPv4', internal: false }],
    utun5: [{ address: '100.64.0.1', family: 'IPv4', internal: false }],
  });
  assert.deepEqual(candidates.map((c) => c.value), ['127.0.0.1', '100.64.0.1']);
  assert.equal(candidates.some((c) => c.value === '0.0.0.0'), false);
  assert.equal(candidates.some((c) => c.value === '192.168.1.20'), false);
});

test('primaryProcessIpLockoutExemptions protects loopback and the CTM primary bind IP only', () => {
  assert.deepEqual(primaryProcessIpLockoutExemptions('127.0.0.1'), ['127.0.0.1', '::1']);
  assert.deepEqual(primaryProcessIpLockoutExemptions('localhost'), ['127.0.0.1', '::1']);
  assert.deepEqual(primaryProcessIpLockoutExemptions('100.64.0.1'), ['127.0.0.1', '::1', '100.64.0.1']);
  assert.deepEqual(primaryProcessIpLockoutExemptions('[fd7a:115c:a1e0::1]'), ['127.0.0.1', '::1', 'fd7a:115c:a1e0::1']);
});

test('isLoopbackRequest requires both a loopback peer and loopback Host header', () => {
  assert.equal(isLoopbackRequest(loopbackReq('127.0.0.1', 'localhost:3456')), true);
  assert.equal(isLoopbackRequest(loopbackReq('::1', '[::1]:3456')), true);
  assert.equal(isLoopbackRequest(loopbackReq('::ffff:127.0.0.1', '127.0.0.1:3456')), true);
  assert.equal(isLoopbackRequest(loopbackReq('127.0.0.1', 'ctmtest-3456.use.devtunnels.ms')), false);
  assert.equal(isLoopbackRequest(loopbackReq('127.0.0.1', 'ctm.example.com')), false);
  assert.equal(isLoopbackRequest(loopbackReq('100.64.0.1', 'localhost:3456')), false);
});

test('isLoopbackRequest treats browser traffic from a public tunnel origin as remote', () => {
  assert.equal(isLoopbackRequest({
    headers: {
      host: 'localhost:3456',
      origin: 'https://example7-3456.use.devtunnels.ms',
    },
    socket: { remoteAddress: '127.0.0.1' },
  }), false);
  assert.equal(isLoopbackRequest({
    headers: {
      host: '127.0.0.1:3456',
      referer: 'https://example7-3456.use.devtunnels.ms/m/',
    },
    socket: { remoteAddress: '127.0.0.1' },
  }), false);
  assert.equal(isLoopbackRequest({
    headers: {
      host: 'localhost:3456',
      origin: 'http://localhost:3456',
    },
    socket: { remoteAddress: '127.0.0.1' },
  }), true);
});

test('isLoopbackRequest treats forwarded managed tunnel traffic as remote even after header rewrite', () => {
  assert.equal(isLoopbackRequest({
    headers: {
      host: 'localhost:3456',
      'x-forwarded-host': 'example7-3456.use.devtunnels.ms',
      'x-forwarded-proto': 'https',
      origin: 'http://localhost:3456',
    },
    socket: { remoteAddress: '127.0.0.1' },
  }), false);
});

test('isLoopbackRequest fails closed on proxy/tunnel forwarding markers even with a spoofed loopback Host', () => {
  // The exploitable case: a devtunnel forwards a remote client to 127.0.0.1 with
  // Host: localhost and no Origin, but Azure still stamps X-Forwarded-For. Before
  // the marker check this was trusted as local admin.
  assert.equal(isLoopbackRequest({
    headers: { host: 'localhost:3456', 'x-forwarded-for': '203.0.113.8' },
    socket: { remoteAddress: '127.0.0.1' },
  }), false);
  // Other proxy markers also fail closed.
  assert.equal(isLoopbackRequest({
    headers: { host: '127.0.0.1:3456', 'x-real-ip': '203.0.113.8' },
    socket: { remoteAddress: '127.0.0.1' },
  }), false);
  assert.equal(isLoopbackRequest({
    headers: { host: 'localhost:3456', forwarded: 'for=203.0.113.8' },
    socket: { remoteAddress: '::1' },
  }), false);
  assert.equal(isLoopbackRequest({
    headers: { host: 'localhost:3456', 'x-ms-original-host': 'example7-3456.use.devtunnels.ms' },
    socket: { remoteAddress: '127.0.0.1' },
  }), false);
  // A genuinely local request carries no forwarding markers and is still trusted.
  assert.equal(isLoopbackRequest({
    headers: { host: 'localhost:3456' },
    socket: { remoteAddress: '127.0.0.1' },
  }), true);
  // Empty forwarding header values do not trip the guard.
  assert.equal(isLoopbackRequest({
    headers: { host: 'localhost:3456', 'x-forwarded-for': '' },
    socket: { remoteAddress: '127.0.0.1' },
  }), true);
});

test('isLocalOrTailnetRequest trusts loopback and clean tailnet peers, not LAN/public', () => {
  // Loopback still counts (isLocalOrTailnetRequest is a superset).
  assert.equal(isLocalOrTailnetRequest(loopbackReq('127.0.0.1', 'localhost:3456')), true);
  // A clean Tailscale peer with no forwarding markers and a tailnet Host is trusted.
  assert.equal(isLocalOrTailnetRequest(loopbackReq('100.64.0.1', 'ctm-box-a.tail0000.ts.net:3456')), true);
  assert.equal(isLocalOrTailnetRequest(loopbackReq('fd7a:115c:a1e0::1', 'ctm-box-a.tail0000.ts.net:3456')), true);
  // A LAN (non-Tailscale) peer is not trusted.
  assert.equal(isLocalOrTailnetRequest(loopbackReq('192.168.1.20', 'ctm-box-a.tail0000.ts.net:3456')), false);
  // A public internet peer is not trusted.
  assert.equal(isLocalOrTailnetRequest(loopbackReq('203.0.113.8', 'ctm-box-a.tail0000.ts.net:3456')), false);
});

test('isLocalOrTailnetRequest fails closed on proxy markers and public-tunnel Host/Origin even from a tailnet peer', () => {
  // The tunnel forwards a remote client to CTM's tailnet IP too — proxy markers
  // must still fail it closed, same invariant as isLoopbackRequest.
  assert.equal(isLocalOrTailnetRequest({
    headers: { host: 'ctm-box-a.tail0000.ts.net:3456', 'x-forwarded-for': '203.0.113.8' },
    socket: { remoteAddress: '100.64.0.1' },
  }), false);
  // A managed public tunnel Host on an otherwise-tailnet peer is not trusted.
  assert.equal(isLocalOrTailnetRequest({
    headers: { host: 'example7-3456.use.devtunnels.ms' },
    socket: { remoteAddress: '100.64.0.1' },
  }), false);
  // Same for a public-tunnel Origin header.
  assert.equal(isLocalOrTailnetRequest({
    headers: { host: 'ctm-box-a.tail0000.ts.net:3456', origin: 'https://example7-3456.use.devtunnels.ms' },
    socket: { remoteAddress: '100.64.0.1' },
  }), false);
  // A genuinely clean tailnet request (no markers) is still trusted.
  assert.equal(isLocalOrTailnetRequest({
    headers: { host: 'ctm-box-a.tail0000.ts.net:3456' },
    socket: { remoteAddress: '100.64.0.1' },
  }), true);
});

// --- *.localhost header names are loopback (header trust only) ---

test('socket loopback + *.localhost Host is trusted as local', () => {
  const hosts = ['localhost:3556', 'box-a.localhost:3556', 'a.b.localhost', 'BOX-A.LOCALHOST:3556'];
  for (const host of hosts) {
    for (const peer of ['127.0.0.1', '::1']) {
      assert.equal(
        isLoopbackRequest({ headers: { host }, socket: { remoteAddress: peer } }),
        true,
        `no-origin host=${host} peer=${peer}`,
      );
    }
    const name = host.replace(/:\d+$/, '').toLowerCase();
    assert.equal(
      isLoopbackRequest({ headers: { host, origin: `http://${name}` }, socket: { remoteAddress: '127.0.0.1' } }),
      true,
      `same-origin host=${host}`,
    );
  }
});

test('evil lookalikes of *.localhost are NOT loopback header names', () => {
  const names = [
    'box-a.localhost.',
    'box-a.localhost.evil.com',
    '.localhost',
    'a..localhost',
    'localhost.evil',
    'evil-localhost',
    'box-a_x.localhost',
    'xn--bcher-kva.localhost.evil',
  ];
  for (const name of names) {
    assert.equal(
      isLoopbackRequest({ headers: { host: name }, socket: { remoteAddress: '127.0.0.1' } }),
      false,
      `isLoopbackRequest host=${name}`,
    );
    assert.equal(isLoopbackHostName(name), false, `isLoopbackHostName(${name})`);
  }
  assert.equal(isLoopbackHostName('bücher.localhost'), false);
});

test('any proxy/tunnel forwarding marker still vetoes a *.localhost Host', () => {
  const markerHeaders = {
    'x-forwarded-for': '203.0.113.7',
    'x-forwarded-host': '203.0.113.7',
    'x-forwarded-proto': '203.0.113.7',
    forwarded: '203.0.113.7',
    'x-real-ip': '203.0.113.7',
    'x-ms-original-host': '203.0.113.7',
    'x-original-host': '203.0.113.7',
    'cf-connecting-ip': '203.0.113.7',
  };
  for (const [header, value] of Object.entries(markerHeaders)) {
    assert.equal(
      isLoopbackRequest({ headers: { host: 'box-a.localhost:3556', [header]: value }, socket: { remoteAddress: '127.0.0.1' } }),
      false,
      `marker ${header}`,
    );
  }
  assert.equal(isLoopbackRequest({
    headers: { host: 'box-a.localhost:3556', origin: 'https://x.devtunnels.ms' },
    socket: { remoteAddress: '127.0.0.1' },
  }), false);
});

test('a non-loopback socket peer and the bind/lockout paths keep the exact set', () => {
  const req = { headers: { host: 'box-a.localhost:3556' }, socket: { remoteAddress: '198.51.100.35' } };
  assert.equal(isLoopbackRequest(req), false);
  assert.equal(isLocalOrTailnetRequest(req), false);
  assert.deepEqual(normalizeBindHost('box-a.localhost'), {
    ok: false,
    code: 'unsupported_host',
    message: 'CTM_HOST must be 127.0.0.1, ::1, localhost, or a Tailscale 100.64.0.0/10 or fd7a:115c:a1e0::/48 address.',
  });
  assert.equal(primaryProcessIpLockoutExemptions('box-a.localhost').includes('box-a.localhost'), true);
});

test('a *.localhost Origin/Referer is loopback only when it is the request Host', () => {
  const loop = (headers) => isLoopbackRequest({ headers, socket: { remoteAddress: '127.0.0.1' } });
  // Cross-origin *.localhost page (evil.localhost) targeting box-a.localhost → NOT trusted.
  assert.equal(loop({ host: 'box-a.localhost:3556', origin: 'http://evil.localhost:8080' }), false);
  // Same via Referer.
  assert.equal(loop({ host: 'box-a.localhost:3556', referer: 'http://evil.localhost/x' }), false);
  // Same-origin *.localhost page still works.
  assert.equal(loop({ host: 'box-a.localhost:3556', origin: 'http://box-a.localhost:3556' }), true);
  // Legacy, unchanged exact-set behaviour: a localhost origin is loopback regardless of Host.
  assert.equal(loop({ host: 'box-a.localhost:3556', origin: 'http://localhost:8080' }), true);
  // A *.localhost page cannot drive the laptop primary as loopback.
  assert.equal(loop({ host: 'localhost:3456', origin: 'http://box-a.localhost:3556' }), false);
});

test('every Loopback/Local/Tailnet export is covered or explicitly reviewed', () => {
  // Names directly exercised by.
  const exercised = ['isLoopbackHostName', 'isLoopbackRequest', 'isLocalOrTailnetRequest'];
  // Deliberately unchanged: these must keep the EXACT 3-name set, never *.localhost.
  const REVIEWED_EXEMPT = [
    { name: 'isLoopbackHost', reason: 'exact-name predicate retained for bind/listener/lockout code (those paths are asserted).' },
  ];
  const exemptNames = REVIEWED_EXEMPT.map((entry) => entry.name);
  for (const entry of REVIEWED_EXEMPT) {
    assert.equal(typeof entry.reason, 'string');
    assert.ok(entry.reason.trim().length > 0, `REVIEWED_EXEMPT ${entry.name} needs a reason`);
  }
  const api = require('../lib/transport-security');
  for (const name of Object.keys(api)) {
    if (!/Loopback|Local|Tailnet/.test(name)) continue;
    assert.ok(
      exercised.includes(name) || exemptNames.includes(name),
      `export ${name} matches /Loopback|Local|Tailnet/ but is neither exercised by tests nor in REVIEWED_EXEMPT`,
    );
  }
});

test('parseAllowedOrigins accepts exact http/https origins only', () => {
  assert.deepEqual(parseAllowedOrigins('https://example-host.tail0000.ts.net:3456, http://localhost:3456/'), [
    'https://example-host.tail0000.ts.net:3456',
    'http://localhost:3456',
  ]);
  assert.deepEqual(parseAllowedOrigins('https://example.com/path ftp://example.com'), []);
});

test('originAllowed permits same-origin and configured origins for mutations', () => {
  assert.equal(requestOrigin(req({}, true)), 'https://example-host.tail0000.ts.net:3456');
  assert.equal(originAllowed(req({ origin: 'https://example-host.tail0000.ts.net:3456' }, true), '').ok, true);
  assert.equal(originAllowed(req({ origin: 'https://phone.example.com' }, true), 'https://phone.example.com').ok, true);
  assert.equal(originAllowed(req({ origin: 'https://evil.example.com' }, true), '').code, 'origin_not_allowed');
  assert.equal(originAllowed(req({ origin: 'null' }, true), '').code, 'origin_not_allowed');
  assert.equal(originAllowed(req({ origin: 'https://example-host.tail0000.ts.net:3456', 'sec-fetch-site': 'cross-site' }, true), '').code, 'fetch_site_not_allowed');
});

test('applySecurityHeaders sets CSP, no-store API caching, and HSTS on HTTPS', () => {
  const res = headerSink();
  applySecurityHeaders(
    { url: '/m/', headers: { host: 'ctm.example.test' }, socket: { encrypted: true } },
    res,
    { pathname: '/m/', cspNonce: 'nonce-123' },
  );
  assert.match(res.header('content-security-policy'), /default-src 'self'/);
  assert.match(res.header('content-security-policy'), /script-src 'self' 'nonce-nonce-123'/);
  assert.doesNotMatch(res.header('content-security-policy'), /script-src[^;]*unsafe-inline/);
  assert.equal(res.header('x-content-type-options'), 'nosniff');
  assert.equal(res.header('x-frame-options'), 'SAMEORIGIN');
  assert.equal(res.header('strict-transport-security'), 'max-age=31536000; includeSubDomains');
  assert.match(res.header('permissions-policy'), /camera=\(\)/);
  assert.doesNotMatch(res.header('permissions-policy'), /microphone=\(\)/);

  const apiRes = headerSink();
  applySecurityHeaders(
    { url: '/api/status', headers: { host: 'ctm.example.test' }, socket: { encrypted: false } },
    apiRes,
    { pathname: '/api/status' },
  );
  assert.equal(apiRes.header('cache-control'), 'no-store');
  assert.equal(apiRes.header('strict-transport-security'), undefined);
  assert.match(apiRes.header('content-security-policy'), /script-src 'self' 'unsafe-inline'/);
  assert.doesNotMatch(apiRes.header('content-security-policy'), /cdn\.jsdelivr\.net/);
  assert.match(apiRes.header('content-security-policy'), /http:\/\/localhost:\*/);
});

test('applySecurityHeaders appends Vary without clobbering existing values', () => {
  const res = headerSink();
  res.setHeader('Vary', 'Accept-Encoding');
  applySecurityHeaders(
    { url: '/', headers: { host: 'localhost:3456' }, socket: { encrypted: false } },
    res,
    { pathname: '/' },
  );
  assert.equal(res.header('vary'), 'Accept-Encoding, Sec-Fetch-Site');
});

test('mobile CSP connect-src adds ONLY the two fixed public-manifest paths; desktop is untouched', () => {
  const connectTokens = (res) => String(res.header('content-security-policy')).split('; ')
    .find((part) => part.startsWith('connect-src ')).slice('connect-src '.length).split(' ');
  const mobile = headerSink();
  applySecurityHeaders({ url: '/m/', headers: { host: 'ctm.example.test' }, socket: { encrypted: true } }, mobile, { pathname: '/m/' });
  // The probe's ONE addition is two host-source expressions, both pinned to the probe path.
  assert.deepEqual(connectTokens(mobile),
    [`'self'`, 'ws:', 'wss:', 'http://*:*/m/manifest.json', 'https://*:*/m/manifest.json']);
  assert.equal(connectTokens(mobile).some((t) => t === 'http:' || t === 'https:' || t === '*'), false,
    'no scheme-wide token and no bare wildcard host');
  // Nothing else on mobile moved, and no API path or roster-derived value is named.
  assert.equal(mobile.header('content-security-policy'), "default-src 'self'; script-src 'self'; "
    + "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; "
    + "connect-src 'self' ws: wss: http://*:*/m/manifest.json https://*:*/m/manifest.json; worker-src 'self'; "
    + "manifest-src 'self'; frame-ancestors 'self'; base-uri 'self'; object-src 'none'; form-action 'self'");

  const desktop = headerSink();
  applySecurityHeaders({ url: '/', headers: { host: 'ctm.example.test' }, socket: { encrypted: false } }, desktop, { pathname: '/' });
  assert.deepEqual(connectTokens(desktop), [`'self'`, 'ws:', 'wss:', 'http://localhost:*', 'http://127.0.0.1:*'],
    'the desktop connect-src never gains the phone probe source');
});

test('requestOrigin treats managed tunnel hosts as HTTPS even over the local plaintext hop', () => {
  const tunnelReq = {
    headers: { host: 'example7-3456.use.devtunnels.ms:443' },
    socket: { remoteAddress: '127.0.0.1', encrypted: false },
  };
  assert.equal(requestOrigin(tunnelReq), 'https://example7-3456.use.devtunnels.ms');
  assert.equal(originAllowed({
    ...tunnelReq,
    headers: { ...tunnelReq.headers, origin: 'https://example7-3456.use.devtunnels.ms' },
  }, '').ok, true);
});

test('requestOrigin honors forwarded public host only from a local tunnel helper', () => {
  const localTunnelReq = {
    headers: {
      host: 'localhost:3456',
      'x-forwarded-host': 'example7-3456.use.devtunnels.ms',
      'x-forwarded-proto': 'https',
    },
    socket: { remoteAddress: '127.0.0.1', encrypted: false },
  };
  assert.equal(requestOrigin(localTunnelReq), 'https://example7-3456.use.devtunnels.ms');
  assert.equal(originAllowed({
    ...localTunnelReq,
    headers: { ...localTunnelReq.headers, origin: 'https://example7-3456.use.devtunnels.ms' },
  }, '').ok, true);
  assert.equal(requestBrowserOrigin({
    ...localTunnelReq,
    headers: { ...localTunnelReq.headers, origin: 'http://localhost:3456' },
  }, 'http://localhost:3456'), 'https://example7-3456.use.devtunnels.ms');
  assert.equal(originAllowed({
    ...localTunnelReq,
    headers: { ...localTunnelReq.headers, origin: 'http://localhost:3456' },
  }, 'https://example7-3456.use.devtunnels.ms').ok, true);

  const remoteSpoofReq = {
    headers: {
      host: 'localhost:3456',
      'x-forwarded-host': 'evil.example.com',
      'x-forwarded-proto': 'https',
      origin: 'https://evil.example.com',
    },
    socket: { remoteAddress: '100.64.0.1', encrypted: false },
  };
  assert.equal(requestOrigin(remoteSpoofReq), 'https://localhost:3456');
  assert.equal(originAllowed(remoteSpoofReq, '').code, 'origin_not_allowed');
});

test('requestClientIp uses trusted tunnel forwarded client IPs instead of loopback', () => {
  assert.equal(requestClientIp({
    headers: {
      host: 'localhost:3456',
      'x-forwarded-host': 'example7-3456.use.devtunnels.ms',
      'x-forwarded-for': '203.0.113.8, 127.0.0.1',
    },
    socket: { remoteAddress: '127.0.0.1' },
  }), '203.0.113.8');

  assert.equal(requestClientIp({
    headers: {
      host: 'localhost:3456',
      'x-forwarded-host': 'example7-3456.use.devtunnels.ms',
    },
    socket: { remoteAddress: '127.0.0.1' },
  }), 'tunnel:example7-3456.use.devtunnels.ms');

  assert.equal(requestClientIp({
    headers: {
      host: 'localhost:3456',
      'x-forwarded-for': '203.0.113.8',
    },
    socket: { remoteAddress: '127.0.0.1' },
  }), '127.0.0.1');
});

test('loadTlsOptions requires cert and key together', () => {
  assert.equal(loadTlsOptions({}).enabled, false);
  assert.throws(() => loadTlsOptions({ CTM_TLS_CERT: '/tmp/cert.pem' }), /must be set together/);
  const fakeFs = { readFileSync: (p) => Buffer.from(`pem:${p}`) };
  const tls = loadTlsOptions({ CTM_TLS_CERT: '/tmp/cert.pem', CTM_TLS_KEY: '/tmp/key.pem' }, fakeFs);
  assert.equal(tls.enabled, true);
  assert.equal(String(tls.options.cert), 'pem:/tmp/cert.pem');
  assert.equal(String(tls.options.key), 'pem:/tmp/key.pem');
});

test('owner browser request integrity exposes the required authorization helper', () => {
  assert.equal(typeof authorizeOwnerBrowserRequest, 'function');
});

const OWNER_BROWSER_ORIGIN = 'https://owner.example.test';
const OWNER_BROWSER_CSRF = 'session-bound-csrf-token-123';

function ownerBrowserRequest(method = 'GET', headers = {}, extras = {}) {
  return {
    method,
    headers: { host: 'owner.example.test:443', ...headers },
    ...extras,
  };
}

function ownerBrowserDecision(request = ownerBrowserRequest(), options = {}) {
  return authorizeOwnerBrowserRequest(request, {
    canonicalOrigin: OWNER_BROWSER_ORIGIN,
    csrfToken: OWNER_BROWSER_CSRF,
    ...options,
  });
}

function assertOwnerDenied(result, code, status = 403) {
  assert.deepEqual(result, { ok: false, status, code });
}

test('owner browser request integrity normalizes configured and request default HTTPS origins', () => {
  assert.deepEqual(ownerBrowserDecision(ownerBrowserRequest(), {
    canonicalOrigin: 'HTTPS://OWNER.EXAMPLE.TEST:443/',
  }), { ok: true });
  assert.deepEqual(ownerBrowserDecision(ownerBrowserRequest('GET', {
    host: 'OWNER.EXAMPLE.TEST',
  })), { ok: true });
  assert.deepEqual(ownerBrowserDecision(ownerBrowserRequest('POST', {
    host: 'OWNER.EXAMPLE.TEST:8443',
    origin: 'https://owner.example.test:8443',
    'x-ctm-csrf': OWNER_BROWSER_CSRF,
  }), { canonicalOrigin: 'https://owner.example.test:8443' }), { ok: true });
});

test('owner browser request integrity fails closed for invalid canonical HTTPS configuration', () => {
  for (const canonicalOrigin of [
    '',
    ' ',
    'http://owner.example.test',
    'https://user:pass@owner.example.test',
    'https://owner.example.test/path',
    'https://owner.example.test?query=1',
    'https://owner.example.test#fragment',
    'https://owner.example.test:',
    'https://owner.example.test:invalid',
    'not-an-origin',
  ]) {
    assertOwnerDenied(ownerBrowserDecision(ownerBrowserRequest(), { canonicalOrigin }), 'owner_auth_unavailable', 503);
  }
});

test('owner browser request integrity rejects missing, malformed, and noncanonical Host headers', () => {
  const invalidHosts = [
    undefined,
    ['owner.example.test'],
    'owner.example.test, owner.example.test',
    'owner.example.test ',
    'evil.example.test',
    'sub.owner.example.test',
    'owner.example.test:444',
    'https://owner.example.test/path',
    'user@owner.example.test',
  ];
  for (const host of invalidHosts) {
    assertOwnerDenied(ownerBrowserDecision(ownerBrowserRequest('GET', { host })), 'owner_host_not_allowed');
  }
});

test('owner browser request integrity never trusts forwarded markers instead of Host', () => {
  assertOwnerDenied(ownerBrowserDecision(ownerBrowserRequest('GET', {
    host: 'evil.example.test',
    'x-forwarded-host': 'owner.example.test',
    'x-forwarded-proto': 'https',
    'x-forwarded-for': '203.0.113.8',
    'x-real-ip': '127.0.0.1',
    forwarded: 'host=owner.example.test;proto=https',
  })), 'owner_host_not_allowed');

  assert.deepEqual(ownerBrowserDecision(ownerBrowserRequest('GET', {
    'x-forwarded-host': 'evil.example.test',
    'x-forwarded-proto': 'http',
    'x-forwarded-for': '203.0.113.8',
  })), { ok: true });
});

test('owner browser request integrity validates Sec-Fetch-Site when present', () => {
  for (const site of ['same-origin', 'same-site', 'none']) {
    assert.deepEqual(ownerBrowserDecision(ownerBrowserRequest('GET', { 'sec-fetch-site': site })), { ok: true });
  }
  for (const site of ['cross-site', 'same-origin ', 'SAME-ORIGIN', null, ['same-origin']]) {
    assertOwnerDenied(ownerBrowserDecision(ownerBrowserRequest('GET', { 'sec-fetch-site': site })), 'owner_fetch_site_not_allowed');
  }
});

test('safe HTTP requests may omit Origin, while unsafe methods require canonical Origin', () => {
  for (const method of ['GET', 'HEAD', 'OPTIONS']) {
    assert.deepEqual(ownerBrowserDecision(ownerBrowserRequest(method)), { ok: true });
  }
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'TRACE']) {
    assertOwnerDenied(ownerBrowserDecision(ownerBrowserRequest(method)), 'owner_origin_not_allowed');
  }
  assert.deepEqual(ownerBrowserDecision(ownerBrowserRequest('POST', {
    origin: OWNER_BROWSER_ORIGIN,
    'x-ctm-csrf': OWNER_BROWSER_CSRF,
  })), { ok: true });
});

test('unsafe owner requests reject Origin strings that are not the canonical string', () => {
  for (const origin of [
    'HTTPS://OWNER.EXAMPLE.TEST',
    'https://owner.example.test:443',
    'https://owner.example.test/',
  ]) {
    assertOwnerDenied(ownerBrowserDecision(ownerBrowserRequest('POST', {
      origin,
      'x-ctm-csrf': OWNER_BROWSER_CSRF,
    })), 'owner_origin_not_allowed');
  }
});

test('safe HTTP requests reject a supplied hostile, null, or non-string Origin', () => {
  // Egress: a present-but-invalid Origin keeps its 403 and its code, and now also names
  // the value CLASS (never the raw header) with a one-line human explanation — an invalid Origin is
  // exactly what a proxy or a sandboxed page produces. A well-formed but wrong Origin is unchanged.
  const nullOriginNotice = {
    hint: 'origin_invalid',
    origin: 'null',
    message: 'The browser sent an invalid Origin header (null). Open CTM directly rather than through a proxy or sandboxed page.',
  };
  const malformedOriginNotice = {
    hint: 'origin_invalid',
    origin: 'malformed',
    message: 'The browser sent an invalid Origin header (malformed). Open CTM directly rather than through a proxy or sandboxed page.',
  };
  for (const [origin, notice] of [
    ['https://evil.example.test', null],
    ['null', nullOriginNotice],
    [null, malformedOriginNotice],
    [['https://owner.example.test'], malformedOriginNotice],
    ['https://owner.example.test/path', malformedOriginNotice],
    ['https://user@owner.example.test', malformedOriginNotice],
  ]) {
    const result = ownerBrowserDecision(ownerBrowserRequest('GET', { origin }));
    if (notice) {
      assert.deepEqual(result, { ok: false, status: 403, code: 'owner_origin_not_allowed', ...notice });
    } else {
      assertOwnerDenied(result, 'owner_origin_not_allowed');
    }
  }
});

test('every WebSocket handshake requires exact Origin even for GET', () => {
  assertOwnerDenied(ownerBrowserDecision(ownerBrowserRequest('GET'), { websocket: true }), 'owner_origin_not_allowed');
  assert.deepEqual(ownerBrowserDecision(ownerBrowserRequest('GET', {
    origin: OWNER_BROWSER_ORIGIN,
  }), { websocket: true }), { ok: true });
});

test('unsafe owner requests require a supplied session-bound CSRF token', () => {
  assertOwnerDenied(ownerBrowserDecision(ownerBrowserRequest('POST', {
    origin: OWNER_BROWSER_ORIGIN,
  })), 'owner_csrf_invalid');
  assertOwnerDenied(ownerBrowserDecision(ownerBrowserRequest('POST', {
    origin: OWNER_BROWSER_ORIGIN,
    'x-ctm-csrf': OWNER_BROWSER_CSRF,
  }), { csrfToken: undefined }), 'owner_csrf_invalid');
  assertOwnerDenied(ownerBrowserDecision(ownerBrowserRequest('POST', {
    origin: OWNER_BROWSER_ORIGIN,
    'x-ctm-csrf': OWNER_BROWSER_CSRF,
  }), { csrfToken: ['not-a-string'] }), 'owner_csrf_invalid');
  assertOwnerDenied(ownerBrowserDecision(ownerBrowserRequest('POST', {
    origin: OWNER_BROWSER_ORIGIN,
    'x-ctm-csrf': OWNER_BROWSER_CSRF,
  }), { csrfToken: '' }), 'owner_csrf_invalid');
  assert.deepEqual(ownerBrowserDecision(ownerBrowserRequest('POST', {
    origin: OWNER_BROWSER_ORIGIN,
    'x-ctm-csrf': OWNER_BROWSER_CSRF,
  })), { ok: true });
});

test('unsafe owner requests reject empty, wrong-length, wrong-value, array, and oversized CSRF headers', () => {
  for (const csrfHeader of [
    '',
    'short',
    'x'.repeat(OWNER_BROWSER_CSRF.length),
    ['session-bound-csrf-token-123'],
    'x'.repeat(513),
  ]) {
    assertOwnerDenied(ownerBrowserDecision(ownerBrowserRequest('PATCH', {
      origin: OWNER_BROWSER_ORIGIN,
      'x-ctm-csrf': csrfHeader,
    })), 'owner_csrf_invalid');
  }
});

test('ticket creation and logout require CSRF even when a legacy rule says mutation false', () => {
  for (const url of ['/api/auth/ws-ticket', '/api/auth/microsoft/logout']) {
    const request = ownerBrowserRequest('POST', { origin: OWNER_BROWSER_ORIGIN }, {
      url,
      securityRule: { mutation: false },
    });
    assertOwnerDenied(ownerBrowserDecision(request), 'owner_csrf_invalid');
  }
});

// --- permessage-deflate negotiated ONLY for Dev Tunnel WebSocket upgrades ---


test('admitTunnelCompressionOffer gates the offer and leaves the tunnel Host header alone', () => {
  const tunnelReq = { headers: { host: 'a-3456.usw2.devtunnels.ms', 'sec-websocket-extensions': 'permessage-deflate' } };
  assert.equal(admitTunnelCompressionOffer(tunnelReq, isTunnelHost), true);
  assert.equal(tunnelReq.headers['sec-websocket-extensions'], 'permessage-deflate');

  const localReq = { headers: { host: 'localhost:3456', 'sec-websocket-extensions': 'permessage-deflate' } };
  assert.equal(admitTunnelCompressionOffer(localReq, isTunnelHost), false);
  assert.equal('sec-websocket-extensions' in localReq.headers, false);

  const missingHostReq = { headers: { 'sec-websocket-extensions': 'permessage-deflate' } };
  assert.equal(admitTunnelCompressionOffer(missingHostReq, isTunnelHost), false);
  assert.equal('sec-websocket-extensions' in missingHostReq.headers, false);

  assert.equal(admitTunnelCompressionOffer(undefined, isTunnelHost), false);
});

// --- ONE tunnel classifier ---
//
// The observed production shape: a request that came through the Microsoft
// Dev Tunnel arrives on a LOOPBACK socket with `x-forwarded-host` naming the tunnel while
// `req.headers.host` is `localhost:<port>`. The three gates replaced by this classifier all
// tested that Host and therefore never fired — these cases pin the shape that has to
// classify as 'tunnel' anyway.


test('classifyTunnelRequest recognises the six known shapes exactly', () => {
  // (1) the production shape: loopback socket, Host localhost, tunnel named only in XFH.
  assert.deepEqual(
    classifyTunnelRequest(tunnelClassReq({
      host: 'localhost:3456',
      'x-forwarded-host': 'a-3456.usw2.devtunnels.ms',
      'x-forwarded-proto': 'https',
      'x-forwarded-for': '203.0.113.9',
    })),
    { kind: 'tunnel', hostSeen: 'loopback', tunnelHost: 'a-3456.usw2.devtunnels.ms' },
  );
  // (2) the tunnel Host IS the direct Host (what the old gate assumed always happens).
  assert.deepEqual(
    classifyTunnelRequest(tunnelClassReq({ host: 'a-3456.usw2.devtunnels.ms' })),
    { kind: 'tunnel', hostSeen: 'public', tunnelHost: 'a-3456.usw2.devtunnels.ms' },
  );
  // (3) forwarded headers but no tunnel host named -> 'forwarded', not 'local'.
  assert.deepEqual(
    classifyTunnelRequest(tunnelClassReq({ host: 'localhost:3456', 'x-forwarded-for': '203.0.113.9' })),
    { kind: 'forwarded', hostSeen: 'loopback', tunnelHost: '' },
  );
  // (4) a non-loopback peer is local no matter what the Host says.
  assert.deepEqual(
    classifyTunnelRequest(tunnelClassReq({ host: '192.0.2.5:3456' }, '192.0.2.20')),
    { kind: 'local', hostSeen: 'other', tunnelHost: '' },
  );
  // (5) plain on-box request.
  assert.deepEqual(
    classifyTunnelRequest(tunnelClassReq({ host: 'localhost:3456' })),
    { kind: 'local', hostSeen: 'loopback', tunnelHost: '' },
  );
  // (6) total: a missing request is 'local', never a throw.
  assert.deepEqual(classifyTunnelRequest(undefined), { kind: 'local', hostSeen: 'other', tunnelHost: '' });
});

test('classifyTunnelRequest handles cloudflare, ports, case, arrays and missing pieces', () => {
  const tunnelHost = (forwardedHost, remoteAddress = '127.0.0.1') => classifyTunnelRequest(tunnelClassReq({
    host: 'localhost:3456',
    'x-forwarded-host': forwardedHost,
  }, remoteAddress));
  // The other managed HTTPS tunnel family (isManagedHttpsTunnelHost) and its port/case forms.
  assert.deepEqual(tunnelHost('random-words.trycloudflare.com'),
    { kind: 'tunnel', hostSeen: 'loopback', tunnelHost: 'random-words.trycloudflare.com' });
  assert.deepEqual(tunnelHost('A-3456.USW2.DEVTUNNELS.MS:443'),
    { kind: 'tunnel', hostSeen: 'loopback', tunnelHost: 'a-3456.usw2.devtunnels.ms' });
  assert.deepEqual(tunnelHost(['a-3456.usw2.devtunnels.ms', 'b-3456.usw2.devtunnels.ms']),
    { kind: 'tunnel', hostSeen: 'loopback', tunnelHost: 'a-3456.usw2.devtunnels.ms' });
  // A non-managed forwarded host over loopback is still an intermediary, but not a tunnel.
  assert.equal(tunnelHost('ctm.example.test').kind, 'forwarded');
  // Tailnet peers (100.64/10) are local — the third transport.
  assert.deepEqual(classifyTunnelRequest(tunnelClassReq({ host: 'localhost:3456' }, '100.101.102.103')),
    { kind: 'local', hostSeen: 'loopback', tunnelHost: '' });
  // Every member of the forwarded family marks a loopback relay...
  for (const name of FORWARDED_FAMILY) {
    const headers = { host: 'localhost:3456', [name]: name === 'forwarded' ? 'for=203.0.113.9;proto=https' : 'x' };
    assert.equal(classifyTunnelRequest(tunnelClassReq(headers)).kind, 'forwarded', name);
    delete headers[name];
    assert.equal(classifyTunnelRequest(tunnelClassReq(headers)).kind, 'local', `${name} (removed)`);
  }
  // ...but a blank value is not a marker.
  assert.equal(classifyTunnelRequest(tunnelClassReq({ host: 'localhost:3456', 'x-forwarded-for': '   ' })).kind, 'local');
  assert.equal(classifyTunnelRequest(tunnelClassReq({ host: 'localhost:3456', 'forwarded': [] })).kind, 'local');
  // No headers / no Host at all: 'other', still total.
  assert.deepEqual(classifyTunnelRequest({}), { kind: 'local', hostSeen: 'other', tunnelHost: '' });
  assert.deepEqual(classifyTunnelRequest({ headers: {}, socket: {} }),
    { kind: 'local', hostSeen: 'other', tunnelHost: '' });
  assert.deepEqual(FORWARDED_FAMILY.length, 6);
});

test('the deflate predicate admits the forwarded shape a Host test misses', () => {
  // The real server predicate is `() => tc.kind !== 'local'`; this is the shape that shipped
  // past the old `req.headers.host.endsWith('.devtunnels.ms')` gate.
  const decide = (request) => admitTunnelCompressionOffer(request, () => classifyTunnelRequest(request).kind !== 'local');
  const tunnelShaped = tunnelClassReq({
    host: 'localhost:3456',
    'x-forwarded-host': 'a-3456.usw2.devtunnels.ms',
    'x-forwarded-proto': 'https',
    'sec-websocket-extensions': 'permessage-deflate; client_max_window_bits',
  });
  assert.equal(decide(tunnelShaped), true);
  assert.equal(tunnelShaped.headers['sec-websocket-extensions'], 'permessage-deflate; client_max_window_bits');

  const localShaped = tunnelClassReq({ host: 'localhost:3456', 'sec-websocket-extensions': 'permessage-deflate' });
  assert.equal(decide(localShaped), false);
  assert.equal('sec-websocket-extensions' in localShaped.headers, false);

  // A loopback relay that is NOT a managed tunnel keeps its offer too (kind 'forwarded'):
  // the ledger counts it, and dropping compression there would cost real bytes.
  const relayed = tunnelClassReq({
    host: 'localhost:3456', 'x-forwarded-for': '203.0.113.9', 'sec-websocket-extensions': 'permessage-deflate',
  });
  assert.equal(decide(relayed), true);
});

// ---------------------------------------------------------------------------
// Request provenance.
//
// The canonical pure module and its byte-identical standalone Memda copy, the
// complete singleton Origin/document-reference grammar, and the CTM transport
// delegation + listener-boundary guards. Every case is a pure data
// classification — no port, no clock, no sleep, no process.
// ---------------------------------------------------------------------------



// Values the legacy browser-value normalizer requestBrowserOrigin must also
// refuse outright (the remaining INVALID_ORIGIN_STRINGS entries are complete
// URLs that carry a document path/query, which that helper normalizes to their
// origin).

test('canonical provenance (no vendored twin) has the exact surface', () => {
  // The former byte-identical packages/agent/shared/request-provenance.js twin was removed --
  // memda now requires packages/shared/request-provenance.js directly, so this guards the inverse:
  // the vendored duplicate must not come back.
  assert.equal(
    fs.existsSync(path.join(__dirname, '..', '..', AGENT_PROJECT_DIR, SHARED_DIR, 'request-provenance.js')),
    false,
    `${AGENT_PROJECT_DIR}/${SHARED_DIR}/request-provenance.js was removed and must not `
    + `return as a vendored duplicate -- memda requires ${SHARED_DIR}/request-provenance.js directly now`,
  );
  // The surface is exactly the function exports plus the frozen value exports
  // (the `x-ctm-*` header registries), which are data, not functions.
  const expectedSurface = [...PROVENANCE_EXPORTS, ...PROVENANCE_VALUE_EXPORTS].sort();
  assert.deepEqual(Object.keys(provenance).sort(), expectedSurface);
  assert.deepEqual(Object.keys(vendoredProvenance).sort(), expectedSurface);
  for (const name of PROVENANCE_EXPORTS) {
    assert.equal(typeof provenance[name], 'function', `${name} must be a function`);
  }
  for (const name of PROVENANCE_VALUE_EXPORTS) {
    const value = provenance[name];
    assert.ok(Array.isArray(value), `${name} must be an array`);
    assert.ok(Object.isFrozen(value), `${name} must be frozen`);
    for (const entry of value) {
      assert.equal(typeof entry, 'string', `${name} entries must be strings`);
    }
  }
});

test('a present-but-invalid Origin is invalid, never coerced, split or indexed', () => {
  const invalidValues = [
    ...INVALID_ORIGIN_STRINGS,
    ['http://localhost:3456'],
    ['http://localhost:3456', 'http://evil.example.test'],
    null,
    undefined,
    0,
    123,
    {},
    { toString() { return 'http://localhost:3456'; } },
  ];
  for (const origin of invalidValues) {
    const label = JSON.stringify(origin) ?? String(origin);
    // Always an OWN `origin` entry — including own-present undefined, which is
    // invalid input rather than absence.
    const request = { headers: { host: 'localhost:3456', origin }, socket: { remoteAddress: '127.0.0.1' } };
    assert.deepEqual(
      provenance.inspectRequestOrigin(request),
      { state: 'invalid', code: 'origin_not_allowed' },
      `inspectRequestOrigin(${label})`,
    );
    assert.equal(provenance.hasNonLoopbackBrowserOrigin(request), true, `hasNonLoopbackBrowserOrigin(${label})`);
    assert.equal(isLoopbackRequest(request), false, `isLoopbackRequest(${label})`);
    assert.equal(provenance.isLoopbackRequest(request), false, `vendored isLoopbackRequest(${label})`);
    assert.deepEqual(
      originAllowed(request, ''),
      { ok: false, code: 'origin_not_allowed', message: 'Invalid Origin header.' },
      `originAllowed(${label})`,
    );
  }
});

test('the browser-value normalizer refuses malformed shapes and normalizes complete URLs', () => {
  for (const value of MALFORMED_BROWSER_VALUES) {
    assert.equal(
      requestBrowserOrigin(originReq(undefined), value),
      '',
      `requestBrowserOrigin(${JSON.stringify(value) ?? String(value)})`,
    );
  }
  // A complete URL (including a document reference) still normalizes to its origin.
  for (const [value, expected] of [
    ['http://localhost:3456', 'http://localhost:3456'],
    ['HTTPS://CTM.EXAMPLE.TEST:443/', 'https://ctm.example.test'],
    ['https://ctm.example.test/m/claim?claim=abc#frag', 'https://ctm.example.test'],
    ['http://localhost:3456/./', 'http://localhost:3456'],
  ]) {
    assert.equal(requestBrowserOrigin(originReq(undefined), value), expected, `normalize ${value}`);
  }
});

test('absence is a distinct admitted state and never shares returned data', () => {
  const absent = provenance.inspectRequestOrigin({ headers: { host: 'localhost:3456' }, socket: {} });
  assert.deepEqual(absent, { state: 'absent' });
  absent.state = 'mutated-by-caller';
  assert.deepEqual(
    provenance.inspectRequestOrigin({ headers: { host: 'localhost:3456' }, socket: {} }),
    { state: 'absent' },
    'each call must return fresh plain data',
  );
  // Absent Origin keeps the pre-existing anonymous-local compatibility.
  assert.equal(isLoopbackRequest({ headers: { host: 'localhost:3456' }, socket: { remoteAddress: '127.0.0.1' } }), true);
  assert.equal(provenance.hasNonLoopbackBrowserOrigin({ headers: {}, socket: {} }), false);
  assert.equal(provenance.inspectRequestOrigin({ headers: {}, rawHeaders: [] }).state, 'absent');
});

test('duplicate, disagreeing and malformed raw header occurrences are refused', () => {
  const invalid = [
    // Identical repeated Origin fields.
    { headers: { origin: 'http://localhost:3456' }, rawHeaders: ['Origin', 'http://localhost:3456', 'origin', 'http://localhost:3456'] },
    // Mixed-case repeated fields, different values.
    { headers: {}, rawHeaders: ['Origin', 'http://localhost:3456', 'ORIGIN', 'http://evil.example.test'] },
    // Normalized and raw representations disagree.
    { headers: { origin: 'http://localhost:3456' }, rawHeaders: ['Origin', 'http://evil.example.test'] },
    // Broken raw parity / non-string raw value: unprovable, so invalid.
    { headers: {}, rawHeaders: ['Origin'] },
    { headers: {}, rawHeaders: ['Origin', 42] },
    { headers: {}, rawHeaders: ['Origin', null] },
  ];
  for (const request of invalid) {
    assert.deepEqual(
      provenance.inspectRequestOrigin(request),
      { state: 'invalid', code: 'origin_not_allowed' },
      `raw occurrence ${JSON.stringify(request.rawHeaders)}`,
    );
  }
  // Agreeing representations are still accepted, and a lone raw occurrence is enough.
  assert.deepEqual(
    provenance.inspectRequestOrigin({ headers: { origin: 'http://localhost:3456' }, rawHeaders: ['Origin', 'http://localhost:3456'] }),
    { state: 'valid', origin: 'http://localhost:3456', hostname: 'localhost' },
  );
  assert.deepEqual(
    provenance.inspectRequestOrigin({ headers: {}, rawHeaders: ['Origin', 'https://ctm.example.test:8443'] }),
    { state: 'valid', origin: 'https://ctm.example.test:8443', hostname: 'ctm.example.test' },
  );
});

test('a complete origin normalizes scheme case, default port and one optional trailing slash', () => {
  for (const [raw, origin, hostname] of [
    ['http://localhost:3456', 'http://localhost:3456', 'localhost'],
    ['HTTP://LOCALHOST:80/', 'http://localhost', 'localhost'],
    ['https://LOCALHOST:443', 'https://localhost', 'localhost'],
    ['http://127.0.0.1:3456/', 'http://127.0.0.1:3456', '127.0.0.1'],
    ['http://[::1]:3456', 'http://[::1]:3456', '[::1]'],
    ['https://box-a.localhost:3556/', 'https://box-a.localhost:3556', 'box-a.localhost'],
    ['https://ctm.example.test:8443', 'https://ctm.example.test:8443', 'ctm.example.test'],
  ]) {
    assert.deepEqual(
      provenance.inspectRequestOrigin({ headers: { origin: raw } }),
      { state: 'valid', origin, hostname },
      `normalization of ${raw}`,
    );
  }
  // Only a complete origin normalizes: a document path/query never does.
  for (const raw of ['https://ctm.example.test:8443/app', 'https://ctm.example.test:8443/?x=1']) {
    assert.equal(provenance.inspectRequestOrigin({ headers: { origin: raw } }).state, 'invalid', raw);
  }
});

test('Referer/referrer are document references — local, remote, malformed and duplicated', () => {
  const local = (headers) => isLoopbackRequest({ headers: { host: 'localhost:3456', ...headers }, socket: { remoteAddress: '127.0.0.1' } });
  // A document path/query/fragment (and a comma inside a legitimate path) stays local.
  assert.equal(local({ referer: 'http://localhost:3456/m/?a=1#frag' }), true);
  assert.equal(local({ referer: 'http://localhost:3456/a,b' }), true);
  assert.equal(local({ referrer: 'http://localhost:3456/m/' }), true);
  assert.equal(local({ referer: 'http://box-a.localhost:3556/x', host: 'box-a.localhost:3556' }), true);
  // Cross-origin *.localhost and remote documents remove local privilege only.
  assert.equal(local({ referer: 'http://box-a.localhost:3556/x' }), false);
  assert.equal(local({ referer: 'https://evil.example.test/x' }), false);
  assert.equal(local({ referer: 'null' }), false);
  assert.equal(local({ referer: '' }), false);
  assert.equal(local({ referer: null }), false);
  assert.equal(local({ referer: ['http://localhost:3456/m/'] }), false);
  assert.equal(local({ referer: 'not a url' }), false);
  assert.equal(local({ referer: 'file:///etc/passwd' }), false);
  assert.equal(local({ referer: 'http://user:pass@localhost:3456/m/' }), false);
  assert.equal(local({ referer: 'http://localhost:3456\\m' }), false);
  // A comma list / Node-joined duplicate is never truncated to its first item.
  assert.equal(local({ referer: 'http://localhost:3456/m/, https://evil.example.test/m/' }), false);
  // Both aliases, when present, must individually be valid and local.
  assert.equal(local({ referer: 'http://localhost:3456/m/', referrer: 'https://evil.example.test/m/' }), false);
  assert.equal(local({ referer: 'http://localhost:3456/m/', referrer: 'http://localhost:3456/m/' }), true);
  // Raw duplicate Referer occurrences (Node may discard the duplicate) still remove trust.
  assert.equal(provenance.isLoopbackRequest({
    headers: { host: 'localhost:3456', referer: 'http://localhost:3456/m/' },
    rawHeaders: ['Referer', 'http://localhost:3456/m/', 'Referer', 'https://evil.example.test/m/'],
    socket: { remoteAddress: '127.0.0.1' },
  }), false);
});

test('extended provenance primitives keep their existing exact contracts', () => {
  for (const [name, inputs] of [
    ['isLoopbackHost', [['127.0.0.1', true], ['::1', true], ['localhost', true], ['[::1]', true], ['box-a.localhost', false], ['localhost.', false]]],
    ['isLoopbackHostName', [['box-a.localhost', true], ['a.b.localhost', true], ['BOX-A.LOCALHOST', true], ['box-a.localhost.', false], ['.localhost', false], ['a..localhost', false], ['localhost.evil', false], ['bücher.localhost', false]]],
    ['isLoopbackAddress', [['127.0.0.1', true], ['::ffff:127.0.0.1', true], ['[::1]', true], ['100.64.0.1', false], ['192.168.1.5', false]]],
    ['hostHeaderName', [['[::1]:3456', '::1'], ['BOX-A.LOCALHOST:3556', 'box-a.localhost'], ['ctm.example.test', 'ctm.example.test'], ['', '']]],
    ['stripIpv6Brackets', [['[::1]', '::1'], ['::1', '::1'], ['  [fd7a:115c:a1e0::1]  ', 'fd7a:115c:a1e0::1']]],
  ]) {
    for (const [input, expected] of inputs) {
      assert.equal(provenance[name](input), expected, `${name}(${JSON.stringify(input)})`);
      assert.equal(vendoredProvenance[name](input), expected, `vendored ${name}(${JSON.stringify(input)})`);
    }
  }
});

test('the nine forwarding markers veto local privilege, blanks do not', () => {
  // `x-ctm-relay-tunnel` is the box terminator's tunnel marker —
  // pinned here alongside the original eight so a removal is a test failure.
  for (const name of [
    'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'forwarded',
    'x-real-ip', 'x-ms-original-host', 'x-original-host', 'cf-connecting-ip',
    'x-ctm-relay-tunnel',
  ]) {
    assert.equal(provenance.hasProxyForwardingMarkers({ headers: { [name]: '203.0.113.9' } }), true, name);
    assert.equal(isLoopbackRequest(originReq(undefined, { [name]: '203.0.113.9' })), false, `loopback veto ${name}`);
  }
  for (const blank of ['', '   ', null, undefined, ['', '']]) {
    assert.equal(provenance.hasProxyForwardingMarkers({ headers: { 'x-forwarded-for': blank } }), false, `blank ${JSON.stringify(blank)}`);
  }
  assert.equal(provenance.hasProxyForwardingMarkers({ headers: { 'x-forwarded-for': ['', '203.0.113.9'] } }), true, 'array content');
  // A remote peer is never local, even with a loopback Host and no marker.
  assert.equal(isLoopbackRequest({ headers: { host: 'localhost:3456' }, socket: { remoteAddress: '203.0.113.9' } }), false);
  assert.equal(isLoopbackRequest({ headers: { host: 'box-a.localhost:3556' }, socket: { remoteAddress: '198.51.100.35' } }), false);
});

test('the CTM listener guards emit the one origin_not_allowed shape and nothing else', () => {
  const res = {
    statusCode: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.statusCode = status; this.headers = headers; },
    end(body) { if (body !== undefined) this.body = body; },
  };
  assert.equal(rejectInvalidOriginRequest({ headers: { origin: 'null' } }, res), true);
  assert.equal(res.statusCode, 403);
  assert.equal(res.headers['Content-Type'], 'application/json');
  // Egress: the invalid-Origin body keeps its status and its `origin_not_allowed` code
  // and gains the refusal notice (value class + one-line cause; the raw header is never echoed).
  // The request carries no Host header, so the message names no URL.
  const hintedBody = JSON.stringify({
    error: 'origin_not_allowed',
    hint: 'origin_invalid',
    origin: 'null',
    message: 'The browser sent an invalid Origin header (null). Open CTM directly rather than through a proxy or sandboxed page.',
  });
  assert.equal(res.headers['Content-Length'], Buffer.byteLength(hintedBody));
  assert.deepEqual(JSON.parse(res.body), JSON.parse(hintedBody));
  for (const headers of [{}, { origin: 'https://ctm.example.test' }, { origin: 'http://localhost:3456' }]) {
    assert.equal(rejectInvalidOriginRequest({ headers }, res), false, JSON.stringify(headers));
  }

  const calls = [];
  const socket = { end(data) { calls.push(['end', data]); }, destroy() { calls.push(['destroy']); } };
  assert.equal(rejectInvalidOriginUpgrade({ headers: { origin: ['https://ctm.example.test'] } }, socket), true);
  assert.equal(calls.length, 1, 'the refusal must end the socket exactly once and never destroy first');
  assert.match(calls[0][1], /^HTTP\/1\.1 403 Forbidden\r\n/);
  assert.match(calls[0][1], /\r\nConnection: close\r\n/);
  // Egress: the upgrade refusal keeps its EMPTY body (Content-Length 0) and carries the
  // hint as a header instead — there is no body on a socket-level refusal.
  assert.match(calls[0][1], /\r\nX-CTM-Hint: origin_invalid\r\n/);
  assert.match(calls[0][1], /\r\nContent-Length: 0\r\n/);
  assert.match(calls[0][1], /\r\n\r\n$/u);
  const untouched = [];
  assert.equal(rejectInvalidOriginUpgrade({ headers: { origin: 'https://ctm.example.test' } }, { end: () => untouched.push('end'), destroy: () => untouched.push('destroy') }), false);
  assert.deepEqual(untouched, []);
});

test('valid remote and loopback origins keep the existing mutation allowlist behavior', () => {
  assert.equal(originAllowed(originReq('https://ctm.example.test'), '').code, 'origin_not_allowed');
  assert.equal(originAllowed(originReq('https://ctm.example.test'), 'https://ctm.example.test').ok, true);
  assert.equal(originAllowed(originReq('http://localhost:3456'), '').ok, true);
  assert.equal(originAllowed(originReq('http://box-a.localhost:3556', {}, '127.0.0.1', 'box-a.localhost:3556'), '').ok, true);
  assert.equal(requestBrowserOrigin(originReq('http://localhost:3456'), 'http://localhost:3456'), 'http://localhost:3456');
  assert.equal(requestBrowserOrigin(originReq('HTTPS://CTM.EXAMPLE.TEST:443/'), 'HTTPS://CTM.EXAMPLE.TEST:443/'), 'https://ctm.example.test');
});

test('isLocalOrTailnetRequest refuses malformed browser provenance but keeps clean peers', () => {
  const tailnet = (headers) => isLocalOrTailnetRequest({ headers: { host: 'ctm-box-a.tail0000.ts.net:3456', ...headers }, socket: { remoteAddress: '100.64.0.1' } });
  assert.equal(tailnet({}), true);
  assert.equal(tailnet({ origin: 'https://ctm-box-a.tail0000.ts.net:3456' }), true);
  // A clean tailnet DOCUMENT reference (path/query/comma) stays trusted — this
  // branch vetoes managed tunnel hostnames, not every non-loopback document.
  assert.equal(tailnet({ referer: 'https://ctm-box-a.tail0000.ts.net:3456/m/a,b?x=1#z' }), true);
  assert.equal(tailnet({ referer: 'https://ctm-box-a.tail0000.ts.net:3456/m/a,b', referrer: 'http://ctm-box-a.tail0000.ts.net:3456/other' }), true);
  assert.equal(tailnet({ referer: 'https://ctm-box-a.tail0000.ts.net:3456/m/, https://evil.example.test/m/' }), false);
  assert.equal(tailnet({ origin: 'null' }), false);
  assert.equal(tailnet({ origin: ['https://ctm-box-a.tail0000.ts.net:3456'] }), false);
  assert.equal(tailnet({ referer: ['https://ctm-box-a.tail0000.ts.net:3456/m/'] }), false);
  assert.equal(tailnet({ referer: 'not a url' }), false);
  assert.equal(tailnet({ origin: 'https://example7-3456.use.devtunnels.ms' }), false);
  assert.equal(isLocalOrTailnetRequest({ headers: { host: 'localhost:3456' }, socket: { remoteAddress: '127.0.0.1' } }), true);
});

test('inspectRequestDocumentReferences is the one document inspector (canonical + vendored)', () => {
  for (const api of [provenance, vendoredProvenance]) {
    // Fresh plain data in every state, and absent/invalid always carry a fresh [].
    const absent = api.inspectRequestDocumentReferences({ headers: {} });
    assert.deepEqual(absent, { state: 'absent', documents: [] });
    assert.notEqual(absent.documents, api.inspectRequestDocumentReferences({ headers: {} }).documents);
    const invalid = api.inspectRequestDocumentReferences({ headers: { referer: 'null' } });
    assert.deepEqual(invalid, { state: 'invalid', documents: [] });
    assert.notEqual(invalid.documents, api.inspectRequestDocumentReferences({ headers: { referer: null } }).documents);

    // A legitimate document path/query/fragment — commas included — is valid.
    assert.deepEqual(
      api.inspectRequestDocumentReferences({ headers: { referer: 'https://ctm.example.test/m/claim?a=1,b=2#frag' } }),
      { state: 'valid', documents: [{ origin: 'https://ctm.example.test', hostname: 'ctm.example.test' }] },
    );
    // Both aliases present: one observation per independently valid alias.
    assert.deepEqual(
      api.inspectRequestDocumentReferences({
        headers: { referer: 'http://localhost:3456/m/', referrer: 'HTTP://LOCALHOST:80/x,y' },
      }),
      { state: 'valid', documents: [
        { origin: 'http://localhost:3456', hostname: 'localhost' },
        { origin: 'http://localhost', hostname: 'localhost' },
      ] },
    );
  }

  // Malformed singleton shapes and duplicate occurrences remove document trust.
  const invalidRequests = [
    { headers: { referer: '' } },
    { headers: { referer: null } },
    { headers: { referer: undefined } },
    { headers: { referer: ['https://ctm.example.test/m/'] } },
    { headers: { referer: 42 } },
    { headers: { referer: 'not a url' } },
    { headers: { referer: 'file:///etc/passwd' } },
    { headers: { referer: 'data:text/plain,x' } },
    { headers: { referer: 'https://user:pass@ctm.example.test/m/' } },
    { headers: { referer: 'https://ctm.example.test\\m' } },
    { headers: { referer: ' https://ctm.example.test/m/' } },
    { headers: { referer: 'https://ctm.example.test/m/, https://evil.example.test/m/' } },
    { headers: { referer: 'https://ctm.example.test/m/', referrer: null } },
    // Identical raw duplicates are still a duplicate occurrence.
    { headers: { referer: 'https://ctm.example.test/m/' }, rawHeaders: ['Referer', 'https://ctm.example.test/m/', 'referer', 'https://ctm.example.test/m/'] },
    // Raw/normalized disagreement, and broken raw parity.
    { headers: { referer: 'https://ctm.example.test/m/' }, rawHeaders: ['Referer', 'https://evil.example.test/m/'] },
    { headers: {}, rawHeaders: ['Referer'] },
    { headers: {}, rawHeaders: ['Referer', null] },
  ];
  for (const request of invalidRequests) {
    for (const api of [provenance, vendoredProvenance]) {
      assert.deepEqual(
        api.inspectRequestDocumentReferences(request),
        { state: 'invalid', documents: [] },
        JSON.stringify(request),
      );
    }
  }
});

test('a request with an invalid own Origin is refused by the direct helpers', () => {
  const invalidOrigins = [
    'http://localhost:3456/path',
    'http://localhost:3456/./',
    '',
    null,
    undefined,
    ['http://localhost:3456'],
    'null',
  ];
  for (const origin of invalidOrigins) {
    const request = {
      headers: { host: 'localhost:3456', origin },
      rawHeaders: ['Host', 'localhost:3456', 'Origin', typeof origin === 'string' ? origin : ''],
      socket: { remoteAddress: '127.0.0.1' },
    };
    const label = JSON.stringify(origin) ?? String(origin);
    // Even with a complete, perfectly valid candidate (Origin or document URL).
    for (const candidate of ['https://ctm.example.test', 'http://localhost:3456', 'https://ctm.example.test/m/a,b']) {
      assert.equal(requestBrowserOrigin(request, candidate), '', `invalid own Origin ${label} + ${candidate}`);
    }
    assert.deepEqual(
      originAllowed(request, 'https://ctm.example.test'),
      { ok: false, code: 'origin_not_allowed', message: 'Invalid Origin header.' },
      `originAllowed(invalid own Origin ${label})`,
    );
  }
  // Raw-duplicated own Origin, even when identical.
  const duplicated = {
    headers: { host: 'localhost:3456', origin: 'http://localhost:3456' },
    rawHeaders: ['Origin', 'http://localhost:3456', 'Origin', 'http://localhost:3456'],
    socket: { remoteAddress: '127.0.0.1' },
  };
  assert.equal(requestBrowserOrigin(duplicated, 'https://ctm.example.test'), '');
  assert.equal(originAllowed(duplicated, 'https://ctm.example.test').ok, false);

  // Absent/valid own Origin keeps the genuine document-URL consumer working.
  assert.equal(
    requestBrowserOrigin({ headers: { host: 'localhost:3456' }, socket: { remoteAddress: '127.0.0.1' } }, 'https://ctm.example.test/m/claim?x=1'),
    'https://ctm.example.test',
  );
  assert.equal(
    requestBrowserOrigin({ headers: { host: 'localhost:3456', origin: 'http://localhost:3456' }, socket: { remoteAddress: '127.0.0.1' } }, 'https://ctm.example.test/m/claim?x=1'),
    'https://ctm.example.test',
  );
});

test('a comma in a legitimate document path/query/fragment never falls back to the internal Host', () => {
  const noOrigin = { headers: { host: 'localhost:3456' }, socket: { remoteAddress: '127.0.0.1' } };
  for (const [document, expected] of [
    ['https://external.example.test/m/a,b', 'https://external.example.test'],
    ['https://external.example.test/m/?claim=a,b&x=1', 'https://external.example.test'],
    ['https://external.example.test/m/#frag,a', 'https://external.example.test'],
  ]) {
    // requestOrigin(req) would be http://localhost:3456 — the assertion proves the
    // document origin wins instead of silently becoming the internal local host.
    assert.equal(requestOrigin(noOrigin), 'http://localhost:3456');
    assert.equal(requestBrowserOrigin(noOrigin, document), expected, document);
  }
  // A comma in the AUTHORITY is still an Origin list and is refused.
  for (const listValue of [
    'https://a.example.test,https://b.example.test',
    'https://a.example.test, https://b.example.test',
    'http://localhost:3456,http://evil.example.test',
  ]) {
    assert.equal(requestBrowserOrigin(noOrigin, listValue), '', listValue);
  }
});

test('the ACTUAL WebAuthn origin consumer keeps an external document Referer', () => {
  // The real existing consumer of the document-URL tolerance: a browser that
  // omits Origin and sends a legitimate document Referer whose path/query carry a
  // comma. The value must stay that EXTERNAL origin — never silently fall back to
  // the internal local host that requestOrigin(req) derives.
  const { requestWebAuthnOrigin } = require('../lib/mobile-auth-api');
  const noOrigin = {
    headers: { host: 'localhost:3456', referer: 'https://external.example.test/m/claim?claim=a,b' },
    socket: { remoteAddress: '127.0.0.1', encrypted: false },
  };
  assert.equal(requestWebAuthnOrigin(noOrigin), 'https://external.example.test');
  // An invalid OWN Origin cannot steer that same consumer to an attacker value:
  // every candidate is refused and the consumer keeps its own (unchanged)
  // requestOrigin fallback. The listener guard refuses such a request globally
  // before this code runs at all.
  const hostile = {
    headers: {
      host: 'localhost:3456',
      origin: 'http://localhost:3456/path',
      referer: 'https://external.example.test/m/claim',
    },
    socket: { remoteAddress: '127.0.0.1', encrypted: false },
  };
  assert.equal(requestWebAuthnOrigin(hostile), 'http://localhost:3456');
});
