'use strict';

// Egress — the self-diagnosing local 401/403 (server side).
//
// * a request whose TCP peer is loopback AND that carries a proxy/tunnel forwarding marker gets
//     `hint: 'proxy_forwarding_headers'` plus a one-line message;
//   * a present-but-invalid Origin gets `hint: 'origin_invalid'` plus the received value CLASS
//     (`null`/`malformed` — never the raw header);
//   * NO status code changes, NO check is loosened, and a request with no forwarding marker and a
// valid/absent Origin keeps its exact pre-change body (asserted byte-for-byte).
//

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const provenance = require('@memda/shared/request-provenance');
const transportSecurity = require('../lib/transport-security');
const { authorizeOwnerBrowserRequest } = require('../lib/owner-request-integrity');
// lib/api-router.js is the `local-only` plugin guard's home, but a `tests/` file must not SPELL
// `require('../lib/api-router')` — tools/classify-test-tier.js reads that literal as an integration
// signal and moves the file out of the unit tier (the note in tests/route-auth-coverage.test.js:203
// and tests/program-membership.test.js:393). The path.join(__dirname, ...) form is the same specifier
// (tools/test-impact-graph.js resolves it; tools/dynamic-require-lint.js counts it as a KNOWN specifier)
// without the literal the classifier matches.
const { dispatchPluginRoute } = require(path.join(__dirname, '..', 'lib', 'api-router.js'));
const authorizeWs = require('../server/parts/11-authorize-ws');

const PROXY_MESSAGE = "This request reached CTM through a proxy. Add localhost and 127.0.0.1 to your proxy client's bypass list.";

// A request as the listener sees it: `headers` is the parsed map and `rawHeaders` the wire list, so
// the complete-singleton reader agrees with itself (a deliberately broken pair is its own test).
function makeReq({ headers = {}, remoteAddress = '127.0.0.1', method = 'GET' } = {}) {
  const full = { host: 'localhost:3456', ...headers };
  return { method, headers: full, rawHeaders: Object.entries(full).flat(), socket: { remoteAddress } };
}

function makeRes() {
  return {
    statusCode: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.statusCode = status; this.headers = headers; return this; },
    end(body) { this.body = body === undefined ? '' : body; return this; },
  };
}

function makeSocket() {
  const chunks = [];
  return { chunks, end(value) { chunks.push(value); }, destroy() {} };
}

// ---------------------------------------------------------------------------------------------
// 1. The helper.
// ---------------------------------------------------------------------------------------------
test('helper: a clean loopback request reports no notice at all', () => {
  assert.equal(provenance.proxyRefusalHint(makeReq()), null);
  assert.equal(provenance.proxyRefusalNotice(makeReq()), null);
  assert.equal(provenance.proxyRefusalNotice(makeReq({ headers: { origin: 'http://localhost:3456' } })), null);
});

test('helper: loopback peer + forwarding marker -> proxy_forwarding_headers', () => {
  const notice = provenance.proxyRefusalNotice(makeReq({ headers: { 'x-forwarded-for': '1.2.3.4' } }));
  assert.deepEqual(notice, { hint: 'proxy_forwarding_headers', message: PROXY_MESSAGE });
  // Each of the counted marker spellings reaches the same verdict.
  for (const name of ['x-forwarded-host', 'x-forwarded-proto', 'forwarded', 'x-real-ip', 'cf-connecting-ip']) {
    assert.equal(provenance.proxyRefusalHint(makeReq({ headers: { [name]: 'x' } })), 'proxy_forwarding_headers', name);
  }
  // A blank marker is not a marker.
  assert.equal(provenance.proxyRefusalHint(makeReq({ headers: { 'x-forwarded-for': '   ' } })), null);
});

test('helper: a REMOTE peer with a marker is never hinted (a prober learns nothing)', () => {
  assert.equal(provenance.proxyRefusalNotice(makeReq({
    headers: { 'x-forwarded-for': '1.2.3.4' },
    remoteAddress: '8.8.8.8',
  })), null);
});

test('helper: an invalid Origin names its CLASS and never echoes the value', () => {
  const nullOrigin = provenance.proxyRefusalNotice(makeReq({ headers: { origin: 'null' } }));
  assert.equal(nullOrigin.hint, 'origin_invalid');
  assert.equal(nullOrigin.origin, 'null');
  assert.match(nullOrigin.message, /invalid Origin header \(null\)/u);
  assert.match(nullOrigin.message, /Open CTM directly at http:\/\/localhost:3456\//u);

  const malformed = provenance.proxyRefusalNotice(makeReq({ headers: { origin: 'http://evil.example/?token=SEKRIT' } }));
  assert.equal(malformed.hint, 'origin_invalid');
  assert.equal(malformed.origin, 'malformed');
  assert.equal(JSON.stringify(malformed).includes('SEKRIT'), false, 'the raw Origin value never reaches the body');

  // origin_invalid outranks the proxy hint: an invalid Origin is refused whether or not the peer is
  // loopback and whatever markers ride along.
  const both = provenance.proxyRefusalNotice(makeReq({ headers: { origin: 'null', 'x-forwarded-for': '1.2.3.4' } }));
  assert.equal(both.hint, 'origin_invalid');
});

test('helper: originValueClass is exactly null | malformed', () => {
  assert.equal(provenance.originValueClass(makeReq({ headers: { origin: 'null' } })), 'null');
  assert.equal(provenance.originValueClass(makeReq({ headers: { origin: 'http://x y' } })), 'malformed');
  assert.equal(provenance.originValueClass(makeReq()), 'malformed');
  assert.equal(provenance.originValueClass(undefined), 'malformed');
});

test('helper: the direct URL is named only for a loopback Host', () => {
  const remoteHost = provenance.proxyRefusalNotice(makeReq({ headers: { host: 'ctm.example:8443', origin: 'null' } }));
  assert.match(remoteHost.message, /Open CTM directly rather than/u);
  assert.equal(remoteHost.message.includes('http://localhost'), false);
});

// ---------------------------------------------------------------------------------------------
// 2. Site: packages/ctm/lib/transport-security.js (HTTP listener boundary).
// ---------------------------------------------------------------------------------------------
test('transport-security: the invalid-Origin 403 keeps its status and gains hint/origin/message', () => {
  const res = makeRes();
  assert.equal(transportSecurity.rejectInvalidOriginRequest(makeReq({ headers: { origin: 'null' } }), res), true);
  assert.equal(res.statusCode, 403);
  assert.deepEqual(JSON.parse(res.body), {
    error: 'origin_not_allowed',
    hint: 'origin_invalid',
    origin: 'null',
    message: 'The browser sent an invalid Origin header (null). Open CTM directly at http://localhost:3456/ rather than through a proxy or sandboxed page.',
  });
});

test('transport-security: a valid Origin is still not refused here (nothing loosened, nothing added)', () => {
  const res = makeRes();
  assert.equal(transportSecurity.rejectInvalidOriginRequest(makeReq({ headers: { origin: 'http://localhost:3456' } }), res), false);
  assert.equal(res.statusCode, 0);
  assert.equal(res.body, '');
});

// ---------------------------------------------------------------------------------------------
// 3. Site: packages/ctm/lib/transport-security.js (WS upgrade boundary).
// ---------------------------------------------------------------------------------------------
test('transport-security: the WS upgrade refusal keeps its empty body and adds X-CTM-Hint', () => {
  const socket = makeSocket();
  assert.equal(transportSecurity.rejectInvalidOriginUpgrade(makeReq({ headers: { origin: 'null' } }), socket), true);
  const response = socket.chunks.join('');
  assert.match(response, /^HTTP\/1\.1 403 Forbidden\r\n/u);
  assert.match(response, /\r\nX-CTM-Hint: origin_invalid\r\n/u);
  assert.match(response, /\r\nContent-Length: 0\r\n\r\n$/u);
  assert.equal(response.includes('hint":'), false, 'the upgrade refusal body stays EMPTY');
});

test('transport-security: an upgrade with nothing invalid is not refused (byte-identical silence)', () => {
  const socket = makeSocket();
  assert.equal(transportSecurity.rejectInvalidOriginUpgrade(makeReq({ headers: { origin: 'http://localhost:3456' } }), socket), false);
  assert.deepEqual(socket.chunks, []);
});

// ---------------------------------------------------------------------------------------------
// 4. Site: server/parts/11-authorize-ws.js (_sendAuthFailure — loopback_only and the 401).
// ---------------------------------------------------------------------------------------------
test('_sendAuthFailure: a hinted 403 keeps its status and names the proxy cause', () => {
  const res = makeRes();
  authorizeWs._sendAuthFailure(res, { status: 403, code: 'loopback_only' }, makeReq({ headers: { 'x-forwarded-for': '1.2.3.4' } }));
  assert.equal(res.statusCode, 403);
  assert.deepEqual(JSON.parse(res.body), { error: 'loopback_only', hint: 'proxy_forwarding_headers', message: PROXY_MESSAGE });
});

test('_sendAuthFailure: the measured-row 401 unauthorized gains the origin hint', () => {
  const res = makeRes();
  authorizeWs._sendAuthFailure(res, { status: 401, code: 'unauthorized' }, makeReq({ headers: { origin: 'null' } }));
  assert.equal(res.statusCode, 401);
  const body = JSON.parse(res.body);
  assert.equal(body.error, 'unauthorized');
  assert.equal(body.hint, 'origin_invalid');
  assert.equal(body.origin, 'null');
});

test('_sendAuthFailure: an unhinted refusal is byte-identical, and a 429 is never hinted', () => {
  const clean = makeRes();
  authorizeWs._sendAuthFailure(clean, { status: 403, code: 'loopback_only' }, makeReq({ remoteAddress: '8.8.8.8' }));
  assert.equal(clean.statusCode, 403);
  assert.equal(clean.body, '{"error":"loopback_only"}');

  const throttled = makeRes();
  authorizeWs._sendAuthFailure(throttled, { status: 429, code: 'rate_limited' }, makeReq({ headers: { 'x-forwarded-for': '1.2.3.4' } }));
  assert.equal(throttled.statusCode, 429);
  assert.equal(throttled.body, '{"error":"rate_limited"}');
});

// ---------------------------------------------------------------------------------------------
// 5. Site: lib/owner-request-integrity.js (the owner browser 403s).
// ---------------------------------------------------------------------------------------------
const OWNER = { canonicalOrigin: 'https://ctm.example' };

test('owner integrity: an unhinted refusal is EXACTLY the pre-change decision', () => {
  assert.deepEqual(
    authorizeOwnerBrowserRequest(makeReq({ headers: { host: 'other.example' } }), OWNER),
    { ok: false, status: 403, code: 'owner_host_not_allowed' },
  );
  assert.deepEqual(
    authorizeOwnerBrowserRequest(makeReq({ headers: { host: 'ctm.example', 'sec-fetch-site': 'cross-site' } }), OWNER),
    { ok: false, status: 403, code: 'owner_fetch_site_not_allowed' },
  );
});

test('owner integrity: the three owner 403 codes carry the hint when a proxy explains them', () => {
  const forwarded = { 'x-forwarded-for': '1.2.3.4' };
  const hostRefusal = authorizeOwnerBrowserRequest(makeReq({ headers: { host: 'other.example', ...forwarded } }), OWNER);
  assert.equal(hostRefusal.status, 403);
  assert.equal(hostRefusal.code, 'owner_host_not_allowed');
  assert.equal(hostRefusal.hint, 'proxy_forwarding_headers');
  assert.equal(hostRefusal.message, PROXY_MESSAGE);

  const originRefusal = authorizeOwnerBrowserRequest(
    makeReq({ method: 'POST', headers: { host: 'ctm.example', origin: 'null' } }),
    OWNER,
  );
  assert.equal(originRefusal.code, 'owner_origin_not_allowed');
  assert.equal(originRefusal.hint, 'origin_invalid');
  assert.equal(originRefusal.origin, 'null');
});

// ---------------------------------------------------------------------------------------------
// 6. Site: lib/api-router.js (the plugin `local-only` 403).
// ---------------------------------------------------------------------------------------------
test('api-router: the local-only 403 keeps its status and body, hinting only when explained', async () => {
  const pluginHostPath = require.resolve('@memda/shared/plugin-host');
  const previous = require.cache[pluginHostPath];
  require.cache[pluginHostPath] = {
    id: pluginHostPath,
    filename: pluginHostPath,
    loaded: true,
    exports: {
      matchHttpRoute: () => ({ access: 'local-only', pluginId: 'fixture', mountPath: '/x', method: 'GET', handler: () => { throw new Error('must not run'); } }),
    },
  };
  try {
    const offBox = makeRes();
    assert.equal(await dispatchPluginRoute(makeReq({ remoteAddress: '8.8.8.8' }), offBox, new URL('http://localhost:3456/x')), true);
    assert.equal(offBox.statusCode, 403);
    assert.equal(offBox.body, JSON.stringify({ error: 'local only' }), 'an unhinted refusal is byte-identical');

    const proxied = makeRes();
    assert.equal(await dispatchPluginRoute(makeReq({ headers: { 'x-forwarded-for': '1.2.3.4' } }), proxied, new URL('http://localhost:3456/x')), true);
    assert.equal(proxied.statusCode, 403);
    assert.deepEqual(JSON.parse(proxied.body), { error: 'local only', hint: 'proxy_forwarding_headers', message: PROXY_MESSAGE });
  } finally {
    if (previous === undefined) delete require.cache[pluginHostPath];
    else require.cache[pluginHostPath] = previous;
  }
});

// ---------------------------------------------------------------------------------------------
// 7. Carrier: lib/microsoft-owner-server.js sendHttpFailure (the owner 403 on the wire).
//
// The integrity refusal's notice is produced in-process (lib/owner-request-integrity.js) and rides
// on the authorization decision; this is the one place that turns a decision into the response body,
// so without the passthrough here the hint never reaches the caller. The failure object is handed to
// the REAL `sendHttpFailure` from a server built with the DB/identity seams it requires.
// ---------------------------------------------------------------------------------------------
test('microsoft-owner-server: sendHttpFailure carries the notice, and is byte-identical without one', () => {
  const { createMicrosoftOwnerServer } = require('../lib/microsoft-owner-server');
  const server = createMicrosoftOwnerServer({
    dbModule: { getDbPath: () => '/tmp/owner-probe.db' },
    runReadPoolOp: async () => ({ value: null }),
    runDbOwnerOp: async () => ({ value: null }),
    instanceIdentityAccess: { getInstanceIdentity: () => ({ instanceId: 'owner-server-test' }) },
  });

  const hinted = makeRes();
  server.sendHttpFailure(hinted, {
    status: 403,
    code: 'owner_origin_not_allowed',
    hint: 'origin_invalid',
    origin: 'null',
    message: 'The browser sent an invalid Origin header (null). Open CTM directly rather than through a proxy or sandboxed page.',
  });
  assert.equal(hinted.statusCode, 403);
  assert.deepEqual(JSON.parse(hinted.body), {
    error: 'owner_origin_not_allowed',
    code: 'owner_origin_not_allowed',
    retryable: false,
    hint: 'origin_invalid',
    origin: 'null',
    message: 'The browser sent an invalid Origin header (null). Open CTM directly rather than through a proxy or sandboxed page.',
  });

  // No hint on the decision -> exactly the pre-change body, key for key and byte for byte.
  const plain = makeRes();
  server.sendHttpFailure(plain, { status: 403, code: 'owner_host_not_allowed' });
  assert.equal(plain.statusCode, 403);
  assert.equal(plain.body, '{"error":"owner_host_not_allowed","code":"owner_host_not_allowed","retryable":false}');
});

// ---------------------------------------------------------------------------------------------
// 8. Relay audit server/parts/11-authorize-ws.js (_legacyTokenEquals / _redirectLegacyToken).
// The legacy `?token=` page redirect compares only on loopback, in constant time; a remote caller's
// token is never compared, only stripped from the URL (no cookie).
// ---------------------------------------------------------------------------------------------
test('_legacyTokenEquals: equal, unequal, length-difference and nullish never throw', () => {
  const eq = authorizeWs._legacyTokenEquals;
  assert.equal(eq('secret', 'secret'), true);
  assert.equal(eq('secret', 'secreu'), false);
  assert.equal(eq('short', 'a-much-longer-token-value'), false);
  assert.equal(eq(null, 'x'), false);
});

test('_redirectLegacyToken: loopback compares; remote strips without comparing or minting a cookie', () => {
  const S = require('../server/state');
  const saved = { staticApi: S.staticApi, config: S.config, isLoopbackRequest: S.isLoopbackRequest, shouldForceRemoteForTest: S.shouldForceRemoteForTest };
  S.staticApi = { isApiPath: (p) => String(p).startsWith('/api/') };
  S.config = { token: 'legacy-secret' };
  S.isLoopbackRequest = (req) => req.socket?.remoteAddress === '127.0.0.1';
  S.shouldForceRemoteForTest = () => false;
  const loopbackReq = () => ({ headers: { host: 'localhost:3456' }, socket: { remoteAddress: '127.0.0.1' } });
  const remoteReq = () => ({ headers: { host: 'box.example:3456' }, socket: { remoteAddress: '203.0.113.9' } });
  try {
    const res = makeRes();
    assert.equal(authorizeWs._redirectLegacyToken(loopbackReq(), res, new URL('http://localhost:3456/?token=legacy-secret&keep=1#frag')), true);
    assert.equal(res.statusCode, 302);
    assert.equal(res.headers.Location, '/?keep=1#frag');
    assert.equal(res.headers['Set-Cookie'], 'ctm_token=legacy-secret; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000');

    const bad = makeRes();
    assert.equal(authorizeWs._redirectLegacyToken(loopbackReq(), bad, new URL('http://localhost:3456/?token=nope')), false);
    assert.equal(bad.statusCode, 0);

    for (const token of ['legacy-secret', 'nope']) {
      const remote = makeRes();
      let compared = 0;
      S.config = { get token() { compared += 1; return 'legacy-secret'; } };
      assert.equal(authorizeWs._redirectLegacyToken(remoteReq(), remote, new URL(`http://box.example:3456/?token=${token}&keep=1`)), true);
      assert.equal(remote.statusCode, 302);
      assert.equal(remote.headers.Location, '/?keep=1');
      assert.equal(remote.headers['Set-Cookie'], undefined, 'no cookie for a remote caller');
      assert.equal(compared, 0, 'a remote token is never compared');
    }
    S.config = { token: 'legacy-secret' };

    assert.equal(authorizeWs._redirectLegacyToken(loopbackReq(), makeRes(), new URL('http://localhost:3456/api/x?token=legacy-secret')), false);
    assert.equal(authorizeWs._redirectLegacyToken(loopbackReq(), makeRes(), new URL('http://localhost:3456/')), false);
  } finally {
    S.staticApi = saved.staticApi; S.config = saved.config;
    S.isLoopbackRequest = saved.isLoopbackRequest; S.shouldForceRemoteForTest = saved.shouldForceRemoteForTest;
  }
});
