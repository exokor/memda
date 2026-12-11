'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');
const WebSocket = require('ws');
const { WebSocketServer } = WebSocket;
const { once } = require('node:events');
const { TUNNEL_WS_PER_MESSAGE_DEFLATE, admitTunnelCompressionOffer } = require('../lib/tunnel-ws-compression');
const mobileAuthStore = require('../lib/mobile-auth-store');
const { testFetch } = require('../../../tools/test-http');
const { manifestEtagBody, MANIFEST_ETAG_NOISE } = require('../lib/instance-manifest-runtime');
const { waitFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const { createMicrosoftOwnerWireFixture } = require('../tests/helpers/microsoft-owner-wire-fixture');
const { computeJsonEtag } = require('../lib/api/conditional-json'); // The ETag the server mints
const {
  ownerWireRequest, ownerWireJson, cookiePair, hasCookie,
  terminalClientInfo, flattenSnapshotData, requestTerminalSnapshot,
} = require('./helpers/ws-auth-ticket-fixtures');


function ownerWireSocket(url, { host, cookie, origin, csrfToken, ticket } = {}) {
  const headers = { host };
  if (cookie) headers.cookie = cookie;
  if (origin !== undefined) headers.origin = origin;
  if (csrfToken) headers['x-ctm-csrf'] = csrfToken;
  headers['x-ctm-test-remote'] = '1';
  const ws = new WebSocket(url, ownerWireProtocols(ticket), { headers });
  ws.ownerWireMessages = [];
  ws.ownerWireFailure = null;
  ws.on('message', (raw) => {
    try { ws.ownerWireMessages.push(JSON.parse(raw.toString())); } catch {}
  });
  ws.on('error', (error) => { ws.ownerWireFailure = ws.ownerWireFailure || error; });
  return ws;
}

async function waitForOwnerWireOpen(ws, label) {
  try {
    await waitFor(() => {
      if (ws.readyState === WebSocket.OPEN) return true;
      if (ws.ownerWireFailure) throw ws.ownerWireFailure;
      return false;
    }, { intervalMs: 25, label });
  } catch (error) {
    try { ws.terminate(); } catch {}
    throw error;
  }
  return ws;
}

async function waitForOwnerWireClose(ws, label) {
  let closed = null;
  ws.once('close', (code, reason) => { closed = { code, reason: reason.toString() }; });
  try {
    return await waitFor(() => closed || ws.ownerWireFailure && { error: ws.ownerWireFailure }, {
      intervalMs: 25,
      label,
    });
  } catch (error) {
    try { ws.terminate(); } catch {}
    throw error;
  }
}

// Only the message or a terminal socket event ends the wait: an error or close rejects at once
// with the label; the sole deadline is the file's hang guard (tools/wait-for.js default).
function waitForOwnerWireMessage(ws, predicate, label) {
  return waitFor(() => {
    const found = ws.ownerWireMessages.find(predicate);
    if (found) return found;
    if (ws.ownerWireFailure) throw ws.ownerWireFailure;
    if (ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) {
      throw new Error(`${label}: owner socket closed before the awaited message arrived`);
    }
    return false;
  }, { intervalMs: 25, label });
}

async function connectOwnerWireSocket(url, options, label) {
  const ws = ownerWireSocket(url, options);
  await waitForOwnerWireOpen(ws, label);
  return ws;
}

function ownerWireProtocols(ticket) {
  return ['ctm-ws-ticket', `ctm-ticket.${ticket}`];
}


async function openWebSocket(url, headers, protocols) {
  const ws = protocols ? new WebSocket(url, protocols, { headers }) : new WebSocket(url, { headers });
  let failure = null;
  ws.once('close', (code, reason) => {
    failure = failure || new Error(`WebSocket closed before open: ${code} ${reason?.toString() || ''}`);
  });
  ws.once('error', (err) => { failure = failure || err; });
  try {
    await waitFor(() => {
      if (ws.readyState === WebSocket.OPEN) return true;
      if (failure) throw failure;
      return false;
    }, { intervalMs: 25, label: 'WebSocket open' });
  } catch (err) {
    try { ws.terminate(); } catch {}
    throw err;
  }
  return ws;
}

function waitForWebSocketClose(url, headers, protocols) {
  const ws = protocols ? new WebSocket(url, protocols, { headers }) : new WebSocket(url, { headers });
  let closeInfo = null;
  let failure = null;
  ws.once('close', (code, reason) => { closeInfo = { code, reason: reason?.toString() || '' }; });
  ws.once('error', (err) => { failure = failure || err; });
  return waitFor(() => {
    if (closeInfo) return closeInfo;
    if (failure) throw failure;
    return false;
  }, { intervalMs: 25, label: 'WebSocket close' }).catch((err) => {
    try { ws.terminate(); } catch {}
    throw err;
  });
}

function waitForExistingWebSocketClose(ws) {
  if (!ws || ws.readyState === WebSocket.CLOSED) {
    return Promise.resolve({ code: ws?._closeCode || 1006, reason: '' });
  }
  let closeInfo = null;
  let failure = null;
  ws.once('close', (code, reason) => { closeInfo = { code, reason: reason?.toString() || '' }; });
  ws.once('error', (err) => { failure = failure || err; });
  return waitFor(() => {
    if (closeInfo) return closeInfo;
    if (failure) throw failure;
    return false;
  }, { intervalMs: 25, label: 'existing WebSocket close' }).catch((err) => {
    try { ws.terminate(); } catch {}
    throw err;
  });
}

async function postJson(url, body, headers = {}) {
  return testFetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body || {}),
  });
}

function cookieHeaderFromSetCookie(setCookie) {
  const first = String(setCookie || '').split(',').find((part) => part.trim().startsWith('ctm_token='))
    || String(setCookie || '');
  return first.split(';')[0];
}

test('WebSocket auth ticket is one-time WS-only auth and does not authenticate HTTP', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ws-auth-ticket-'));

  // Was a listen(0)-then-close probe (TOCTOU) followed
  // by assuming the Memda sibling sat at ctmPort+1. Boots via the shared
  // server-fixture on the port the scheduler leased for
  // this file instead (never Math.random()/probe-then-release a port).
  const server = await startServer({
    dataDir,
    env: (port, url) => ({
      CTM_AUTH_TRUST_TEST_REMOTE_HEADER: '1',
      CTM_ALLOWED_ORIGINS: url,
      CTM_AUTH_TEST_TOKENS: JSON.stringify({
        [`phone-token-${port}`]: { label: 'test-phone', scopes: ['read'] },
        [`other-phone-token-${port}`]: { label: 'test-phone', scopes: ['read'] },
      }),
    }),
  });
  const baseUrl = server.url;
  const wsUrl = `ws://127.0.0.1:${server.port}`;
  const token = `phone-token-${server.port}`;
  const otherToken = `other-phone-token-${server.port}`;
  t.after(async () => {
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const authHeaders = {
    authorization: `Bearer ${token}`,
    origin: baseUrl,
    'x-ctm-test-remote': '1',
    'content-type': 'application/json',
  };
  const firstAuthRes = await testFetch(`${baseUrl}/api/auth/me`, { headers: authHeaders });
  assert.equal(firstAuthRes.status, 200);
  const firstAuth = (await firstAuthRes.json()).auth;
  assert.equal(firstAuth.source, 'env-scoped-token');
  assert.match(firstAuth.privateStatePrincipalId, /^[a-f0-9]{64}$/u);
  assert.equal(JSON.stringify(firstAuth).includes(token), false);
  const otherAuthRes = await testFetch(`${baseUrl}/api/auth/me`, {
    headers: { ...authHeaders, authorization: `Bearer ${otherToken}` },
  });
  assert.equal(otherAuthRes.status, 200);
  const otherAuth = (await otherAuthRes.json()).auth;
  assert.equal(otherAuth.source, 'env-scoped-token');
  assert.equal(otherAuth.tokenLabel, firstAuth.tokenLabel);
  assert.notEqual(otherAuth.privateStatePrincipalId, firstAuth.privateStatePrincipalId,
    'same display metadata does not merge distinct real ENV credentials');
  assert.equal(JSON.stringify(otherAuth).includes(otherToken), false);
  const ticketRes = await testFetch(`${baseUrl}/api/auth/ws-ticket`, {
    method: 'POST',
    headers: authHeaders,
    body: '{}',
  });
  assert.equal(ticketRes.status, 200);
  const ticketPayload = await ticketRes.json();
  assert.equal(ticketPayload.ok, true);
  assert.match(ticketPayload.ticket, /^[A-Za-z0-9_-]+$/);

  const httpRes = await testFetch(`${baseUrl}/api/auth/me?ws_ticket=${encodeURIComponent(ticketPayload.ticket)}`, {
    headers: { 'x-ctm-test-remote': '1' },
  });
  assert.equal(httpRes.status, 401);
  const httpPayload = await httpRes.json();
  assert.equal(httpPayload.auth_error, 'missing_token');

  const wsTicketUrl = `${wsUrl}/`;
  const wsHeaders = {
    origin: baseUrl,
    'x-ctm-test-remote': '1',
  };
  const protocols = ['ctm-ws-ticket', `ctm-ticket.${ticketPayload.ticket}`];
  const ws = await openWebSocket(wsTicketUrl, wsHeaders, protocols);
  assert.equal(ws.readyState, WebSocket.OPEN);
  ws.close();

  const reused = await waitForWebSocketClose(wsTicketUrl, wsHeaders, protocols);
  assert.equal(reused.code, 4001);
  assert.equal(reused.reason, 'ws_ticket_invalid');
});

// Every HTTP route and every WebSocket upgrade refuses a
// present-but-invalid Origin at the listener, before any route/public/static/
// OPTIONS short circuit, ticket lookup, cookie effect or body handling.
function upgradeRefusal(url, headers, protocols) {
  const ws = protocols ? new WebSocket(url, protocols, { headers }) : new WebSocket(url, { headers });
  const failure = { error: null, close: null, observed: '' };
  ws.once('error', (error) => {
    failure.error = failure.error || error;
    failure.observed = `${failure.observed} error:${error?.message || error}`;
  });
  ws.once('close', (code, reason) => {
    failure.close = { code, reason: reason?.toString() || '' };
    failure.observed = `${failure.observed} close:${code}`;
  });
  return waitFor(() => {
    if (failure.observed) return failure;
    if (ws.readyState === WebSocket.OPEN) throw new Error('the upgrade unexpectedly succeeded');
    return false;
  }, { intervalMs: 25, label: 'WebSocket upgrade refusal' }).catch((error) => {
    try { ws.terminate(); } catch {}
    throw error;
  });
}

test('invalid Origin is refused at the CTM listener (HTTP and WS) without consuming a fresh ticket', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ws-auth-origin-'));
  const server = await startServer({
    dataDir,
    env: (port, url) => ({
      CTM_AUTH_TRUST_TEST_REMOTE_HEADER: '1',
      CTM_ALLOWED_ORIGINS: url,
      CTM_AUTH_TEST_TOKENS: JSON.stringify({
        [`phone-token-${port}`]: { label: 'test-phone', scopes: ['read'] },
      }),
    }),
  });
  const baseUrl = server.url;
  const wsUrl = `ws://127.0.0.1:${server.port}`;
  const token = `phone-token-${server.port}`;
  t.after(async () => {
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const bearer = `Bearer ${token}`;
  // Every one of these is a route the current code would answer (or short
  // circuit) before any auth decision: liveness, the public static bootstrap,
  // an OPTIONS preflight and an authenticated auth route.
  for (const [label, requestPath, method, headers] of [
    ['liveness', '/api/services/status', 'GET', { authorization: bearer }],
    ['public static bootstrap', '/', 'GET', {}],
    ['OPTIONS preflight', '/api/auth/me', 'OPTIONS', {}],
    ['authenticated auth route', '/api/auth/me', 'GET', { authorization: bearer }],
  ]) {
    const refused = await ownerWireRequest(baseUrl, requestPath, { method, headers: { ...headers, origin: 'null' } });
    assert.equal(refused.status, 403, `${label} must be refused: ${refused.text}`);
    // A present-but-invalid Origin keeps its 403 and its code and
    // also names the value CLASS (null|malformed, never the raw header) plus a one-line
    // cause, so a proxy or a sandboxed page that sends `Origin: null` is diagnosable.
    // The named port is CTM's own (the request's Host is loopback).
    assert.deepEqual(ownerWireJson(refused), {
      error: 'origin_not_allowed',
      hint: 'origin_invalid',
      origin: 'null',
      message: 'The browser sent an invalid Origin header (null). Open CTM directly at '
        + `http://localhost:${server.port}/ rather than through a proxy or sandboxed page.`,
    });
    assert.equal(hasCookie(refused.headers['set-cookie'], 'ctm_token'), false, `${label} must not mint a cookie`);
    // Nor may a comma-list representation be truncated to its first item.
    const listed = await ownerWireRequest(baseUrl, requestPath, {
      method,
      headers: { ...headers, origin: `${baseUrl}, https://evil.example.test` },
    });
    assert.equal(listed.status, 403, `${label} (Origin list) must be refused: ${listed.text}`);
  }

  // Controls: the same routes are answered normally without an invalid Origin.
  // A guaranteed-200 existing resource...
  assert.equal((await ownerWireRequest(baseUrl, '/api/services/status', {})).status, 200);
  // ...and the fresh fixture's EXACT normal bootstrap redirect for '/' (a fresh
  // data dir has no provider configured, so lib/api/static.js answers 302 to the
  // setup hash). The malformed-Origin case above must be refused BEFORE this
  // normal behaviour and before any cookie is minted.
  const rootRedirect = await ownerWireRequest(baseUrl, '/', {});
  assert.equal(rootRedirect.status, 302, rootRedirect.text);
  assert.equal(rootRedirect.headers.location, '/index.html#setup');
  assert.equal(hasCookie(rootRedirect.headers['set-cookie'], 'ctm_token'), false);

  const ticketRes = await ownerWireRequest(baseUrl, '/api/auth/ws-ticket', {
    method: 'POST',
    headers: { authorization: bearer, 'content-type': 'application/json' },
    body: {},
  });
  assert.equal(ticketRes.status, 200, ticketRes.text);
  const ticketPayload = ownerWireJson(ticketRes);
  assert.equal(ticketPayload.ok, true);
  const protocols = ['ctm-ws-ticket', `ctm-ticket.${ticketPayload.ticket}`];

  // The invalid-Origin upgrade fails as a plain HTTP 403 and never looks the
  // ticket up, so the SAME ticket still opens once on the valid origin...
  const refused = await upgradeRefusal(`${wsUrl}/`, { origin: 'null', 'x-ctm-test-remote': '1' }, protocols);
  assert.match(refused.observed, /403/, 'the upgrade refusal must be an HTTP 403');
  const ws = await openWebSocket(`${wsUrl}/`, { origin: baseUrl, 'x-ctm-test-remote': '1' }, protocols);
  assert.equal(ws.readyState, WebSocket.OPEN);
  ws.close();

  // ...and the replay afterwards gets the existing one-use verdict, unchanged.
  const replay = await waitForWebSocketClose(`${wsUrl}/`, { origin: baseUrl, 'x-ctm-test-remote': '1' }, protocols);
  assert.equal(replay.code, 4001);
  assert.equal(replay.reason, 'ws_ticket_invalid');
});

test('remote device WebSocket auth ticket closes promptly when device is revoked', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ws-auth-ticket-'));

  // This test exercises ticket revocation, not public-phone reachability. Seed
  // the pending claim through the store so the unrelated pairing-health gate
  // remains covered by mobile-auth-api.test.js and no external origin is needed.
  // The origin is a fixed literal, not the server's real address -- the claim
  // is compared against the Origin HEADER the requests below send explicitly
  // (`{ origin: TEST_ORIGIN }`), not against the actual socket the request arrives
  // on, so it doesn't need to be known before the leased port is.
  // Must be a loopback origin (hostname localhost/127.0.0.1/::1) -- mobile-auth-api.js's
  // isSecureWebAuthnOrigin() only exempts loopback from the HTTPS requirement.
  const TEST_ORIGIN = 'http://localhost';
  const seedDb = new Database(path.join(dataDir, 'task-manager.db'));
  const claim = mobileAuthStore.createDeviceClaim(seedDb, {
    label: 'Remote Dev Browser',
    scopes: ['read', 'respond'],
    origin: TEST_ORIGIN,
    createdBy: 'ws-auth-ticket-test',
  });
  seedDb.close();

  // Was a listen(0)-then-close probe (TOCTOU) followed
  // by assuming the Memda sibling sat at ctmPort+1. Boots via the shared
  // server-fixture on the port the scheduler leased for
  // this file instead (never Math.random()/probe-then-release a port).
  const server = await startServer({
    dataDir,
    env: {
      CTM_AUTH_TRUST_TEST_REMOTE_HEADER: '1',
      CTM_AUTH_TEST_WEBAUTHN: '1',
      CTM_ALLOWED_ORIGINS: TEST_ORIGIN,
      CTM_DEPLOYMENT_MODE: 'hosted',
      CTM_EXECUTION_HOST_KIND: 'hosted',
      CTM_HOSTED_PRIMARY: '1',
    },
  });
  const baseUrl = server.url;
  const wsUrl = `ws://127.0.0.1:${server.port}`;
  t.after(async () => {
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  assert.ok(claim?.id);
  assert.ok(claim?.secret);

  const beginRes = await postJson(`${baseUrl}/api/auth/claim/begin-passkey`, {
    claim: claim.id,
    secret: claim.secret,
  }, { origin: TEST_ORIGIN });
  const beginText = await beginRes.text();
  assert.equal(beginRes.status, 200, beginText);
  const beginPayload = JSON.parse(beginText);
  assert.equal(beginPayload.mode, 'register');
  assert.ok(beginPayload.options?.challenge);

  const finishRes = await postJson(`${baseUrl}/api/auth/claim/finish`, {
    claim: claim.id,
    secret: claim.secret,
    challenge: beginPayload.options.challenge,
    testCredential: {
      id: `cred-ws-revoke-${server.port}`,
      counter: 1,
      transports: ['internal'],
    },
  }, { origin: TEST_ORIGIN });
  assert.equal(finishRes.status, 200);
  const finishPayload = await finishRes.json();
  const deviceId = finishPayload.device?.id;
  assert.ok(deviceId);
  const cookie = cookieHeaderFromSetCookie(finishRes.headers.get('set-cookie'));
  assert.match(cookie, /^ctm_token=/);

  const remoteHeaders = {
    cookie,
    origin: TEST_ORIGIN,
    'x-ctm-test-remote': '1',
  };
  const ticketRes = await postJson(`${baseUrl}/api/auth/ws-ticket`, {}, remoteHeaders);
  assert.equal(ticketRes.status, 200);
  const ticketPayload = await ticketRes.json();
  assert.equal(ticketPayload.ok, true);
  const pendingTicketRes = await postJson(`${baseUrl}/api/auth/ws-ticket`, {}, remoteHeaders);
  assert.equal(pendingTicketRes.status, 200);
  const pendingTicketPayload = await pendingTicketRes.json();
  assert.equal(pendingTicketPayload.ok, true);

  const ws = await openWebSocket(`${wsUrl}/?ws_ticket=${encodeURIComponent(ticketPayload.ticket)}`, {
    origin: TEST_ORIGIN,
    'x-ctm-test-remote': '1',
  });
  assert.equal(ws.readyState, WebSocket.OPEN);

  const closed = waitForExistingWebSocketClose(ws);
  const revokeRes = await testFetch(`${baseUrl}/api/auth/devices/${encodeURIComponent(deviceId)}`, {
    method: 'DELETE',
    headers: { origin: TEST_ORIGIN },
  });
  assert.equal(revokeRes.status, 200);
  const revokePayload = await revokeRes.json();
  assert.equal(revokePayload.ok, true);

  const close = await closed;
  assert.equal(close.code, 4004);
  assert.equal(close.reason, 'Device revoked');

  const revokedAuthRes = await testFetch(`${baseUrl}/api/auth/me`, {
    headers: remoteHeaders,
  });
  assert.equal(revokedAuthRes.status, 401);

  const purged = await waitForWebSocketClose(`${wsUrl}/`, {
    origin: TEST_ORIGIN,
    'x-ctm-test-remote': '1',
  }, ['ctm-ws-ticket', `ctm-ticket.${pendingTicketPayload.ticket}`]);
  assert.equal(purged.code, 4001);
  assert.equal(purged.reason, 'ws_ticket_invalid');
});

test('Microsoft owner auth reaches real HTTP workers and terminal WebSocket controls', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-wire-'));
  const sockets = new Set();
  let fixture = null;
  let server = null;
  let createdSessionId = '';
  // The fixture terminal child's tick marker lives here, NOT inside `dataDir` -- see
  // the markerDir comment below the session create. Teardown deletes `dataDir`
  // recursively while that child is still alive (the test proves it survives logout),
  // so a marker inside `dataDir` is a 5 Hz writer racing the recursive removal.
  let markerDirPath = '';
  t.after(async () => {
    for (const ws of sockets) {
      try { if (ws.readyState !== WebSocket.CLOSED) ws.terminate(); } catch {}
    }
    try {
      if (server && createdSessionId) {
        // The registered local cleanup route is DELETE /api/session?id=UUID.
        const cleanup = await ownerWireRequest(server.url, `/api/session?id=${encodeURIComponent(createdSessionId)}`, {
          method: 'DELETE',
          headers: { host: new URL(server.url).host },
        });
        assert.equal(cleanup.status, 200, 'trusted local teardown removes the fixture terminal session');
      }
    } finally {
      try {
        if (server) await server.stop();
      } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
        if (markerDirPath) fs.rmSync(markerDirPath, { recursive: true, force: true });
      }
    }
  });

  fixture = createMicrosoftOwnerWireFixture({
    dataDir,
    subjects: [
      'wire-owner-subject',
      'unused-wrong-cookie-subject',
      'different-microsoft-subject',
      'wire-owner-subject',
      'wire-owner-subject',
      'wire-owner-subject',
      'wire-owner-subject',
      'wire-owner-subject',
    ],
  });
  server = await startServer({ dataDir, env: fixture.serverEnv });
  await fixture.waitForPreload();

  const baseHeaders = { host: fixture.host };
  const localHeaders = { host: new URL(server.url).host };
  const remoteHeaders = {
    ...baseHeaders,
    origin: fixture.origin,
    'x-ctm-test-remote': '1',
  };
  const browserHeaders = {
    ...baseHeaders,
    accept: 'text/html',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-dest': 'document',
    'sec-fetch-site': 'cross-site',
    'x-ctm-test-remote': '1',
  };

  const statusRes = await ownerWireRequest(server.url, '/api/auth/owner/status', {
    headers: { ...remoteHeaders },
  });
  assert.equal(statusRes.status, 200, 'owner status initializes the real server runtime');
  assert.equal(ownerWireJson(statusRes)?.enabled, true);

  for (const route of ['/api/phone/health', '/api/phone/admin-health', '/api/diagnostics/domain-split']) {
    const health = await ownerWireRequest(server.url, route, { headers: localHeaders });
    assert.notEqual(health.status, 401, `${route} stays on its ordinary local access path`);
    assert.notEqual(health.status, 403, `${route} is not intercepted as a denied owner action`);
  }

  const legacyAuth = await ownerWireRequest(server.url, '/api/auth/me', {
    headers: {
      ...remoteHeaders,
      authorization: 'Bearer wire-phone-token',
    },
  });
  assert.equal(legacyAuth.status, 200, 'ordinary env-scoped legacy bearer auth still reaches /api/auth/me');
  assert.equal(ownerWireJson(legacyAuth)?.auth?.source, 'env-scoped-token');

  const localInvalidOwnerCookie = await ownerWireRequest(server.url, '/api/auth/me', {
    headers: { ...localHeaders, cookie: '__Host-ctm_owner=invalid-wire-cookie' },
  });
  assert.equal(localInvalidOwnerCookie.status, 401, 'an invalid owner cookie cannot fall back to loopback auth');
  const deviceFallbackAttempt = await ownerWireRequest(server.url, '/api/auth/me', {
    headers: {
      ...remoteHeaders,
      cookie: '__Host-ctm_owner=invalid-wire-cookie',
      authorization: 'Bearer wire-phone-token',
    },
  });
  assert.equal(deviceFallbackAttempt.status, 401, 'an invalid owner cookie cannot fall back to a device token');

  const enrollmentRes = await ownerWireRequest(server.url, '/api/setup/microsoft-owner/enrollment', {
    method: 'POST',
    headers: { ...localHeaders, origin: server.url },
    body: { expectedGeneration: 0 },
  });
  assert.equal(enrollmentRes.status, 201, 'localhost opens generation-zero enrollment');
  const enrollment = ownerWireJson(enrollmentRes);
  assert.ok(enrollment?.enrollmentId);
  assert.equal(new URL(enrollment.startUrl).origin, fixture.origin);

  async function startOwnerLogin(index, enrollmentId) {
    const query = new URLSearchParams({ return_to: '/' });
    if (enrollmentId) query.set('enrollmentId', enrollmentId);
    const response = await ownerWireRequest(
      server.url,
      `/api/auth/microsoft/start?${query.toString()}`,
      { headers: browserHeaders },
    );
    assert.equal(response.status, 303, 'public login starts with a browser redirect');
    assert.equal(typeof response.headers.location, 'string');
    const transactionCookie = cookiePair(response.headers['set-cookie'], '__Host-ctm_owner_tx');
    assert.ok(transactionCookie, 'login start sets its transaction cookie');
    const authorization = await fixture.waitForAuthorization(index);
    const authorizationUrl = new URL(response.headers.location);
    assert.equal(authorizationUrl.origin, 'https://login.microsoftonline.com');
    assert.ok(authorizationUrl.searchParams.get('state') === authorization.state, 'authorization URL carries the recorded state');
    assert.ok(authorizationUrl.searchParams.get('nonce') === authorization.nonce, 'authorization URL carries the recorded nonce');
    assert.ok(authorizationUrl.searchParams.get('code_challenge') === authorization.challenge, 'authorization URL carries the recorded PKCE challenge');
    assert.ok(authorization.authorizationUrl === response.headers.location, 'redirect uses the real adapter authorization URL');
    const transactionSetCookie = response.headers['set-cookie'].find((line) => line.startsWith('__Host-ctm_owner_tx='));
    assert.ok(/;\s*Secure(?:;|$)/iu.test(transactionSetCookie), 'transaction cookie is Secure');
    assert.ok(/;\s*HttpOnly(?:;|$)/iu.test(transactionSetCookie), 'transaction cookie is HttpOnly');
    return { authorization, transactionCookie, response };
  }

  async function callback(login, { state = login.authorization.state, cookie = login.transactionCookie } = {}) {
    const query = new URLSearchParams({ code: login.authorization.code, state });
    const headers = { ...browserHeaders };
    if (cookie) headers.cookie = cookie;
    return ownerWireRequest(server.url, `/api/auth/microsoft/callback?${query.toString()}`, { headers });
  }

  function assertNoOwnerCookie(response, label) {
    assert.equal(hasCookie(response.headers['set-cookie'], '__Host-ctm_owner'), false, label);
  }

  const candidateLogin = await startOwnerLogin(0, enrollment.enrollmentId);
  const missingCallbackCookie = await callback(candidateLogin, { cookie: '' });
  assert.equal(missingCallbackCookie.status, 303);
  assertNoOwnerCookie(missingCallbackCookie, 'callback without transaction cookie cannot mint an owner cookie');
  const wrongStateCallback = await callback(candidateLogin, { state: 'wrong-owner-state' });
  assert.equal(wrongStateCallback.status, 303);
  assertNoOwnerCookie(wrongStateCallback, 'callback with wrong state cannot mint an owner cookie');
  const candidateCallback = await callback(candidateLogin);
  assert.equal(candidateCallback.status, 303);
  assertNoOwnerCookie(candidateCallback, 'enrollment login is restricted to a candidate');
  assert.match(candidateCallback.headers.location, /^\/owner-pending\.html\?/u);
  const candidateUrl = new URL(candidateCallback.headers.location, fixture.origin);
  const candidateId = candidateUrl.searchParams.get('candidate');
  const candidateEnrollmentId = candidateUrl.searchParams.get('enrollment');
  assert.ok(candidateId);
  assert.equal(candidateEnrollmentId, enrollment.enrollmentId);
  const candidateExchange = await fixture.waitForTokenExchange(candidateLogin.authorization.code);
  assert.equal(candidateExchange.pkceVerified, true);
  assert.equal(candidateExchange.clientSecretPresent, true, 'the real OIDC client sends the private client secret to the fake token endpoint');

  const candidatesRes = await ownerWireRequest(server.url, '/api/setup/microsoft-owner/candidates', {
    headers: localHeaders,
  });
  assert.equal(candidatesRes.status, 200);
  const candidates = ownerWireJson(candidatesRes);
  assert.equal(candidates.binding.generation, 0);
  assert.ok(candidates.candidates.some((item) => item.candidateId === candidateId));

  const bindRes = await ownerWireRequest(server.url, '/api/setup/microsoft-owner/bind', {
    method: 'POST',
    headers: { ...localHeaders, 'content-type': 'application/json', origin: server.url },
    body: { expectedGeneration: 0, enrollmentId: enrollment.enrollmentId, candidateId },
  });
  assert.equal(bindRes.status, 200, 'local backend operator binds at generation zero');
  assert.equal(ownerWireJson(bindRes)?.generation, 1);

  const wrongCookieLogin = await startOwnerLogin(1);
  const wrongCookieCallback = await callback(wrongCookieLogin, { cookie: '__Host-ctm_owner_tx=wrong-wire-cookie' });
  assert.equal(wrongCookieCallback.status, 303);
  assertNoOwnerCookie(wrongCookieCallback, 'callback with wrong transaction cookie cannot mint an owner cookie');

  const wrongAccountLogin = await startOwnerLogin(2);
  const wrongAccountCallback = await callback(wrongAccountLogin);
  assert.equal(wrongAccountCallback.status, 303);
  assertNoOwnerCookie(wrongAccountCallback, 'a different Microsoft subject cannot mint an owner cookie');
  const wrongAccountExchange = await fixture.waitForTokenExchange(wrongAccountLogin.authorization.code);
  assert.equal(wrongAccountExchange.pkceVerified, true);

  const ownerLogin = await startOwnerLogin(3);
  const ownerCallback = await callback(ownerLogin);
  assert.equal(ownerCallback.status, 303);
  const ownerCookie = cookiePair(ownerCallback.headers['set-cookie'], '__Host-ctm_owner');
  assert.ok(ownerCookie, 'ordinary login for the bound account issues an owner cookie');
  const ownerSetCookie = ownerCallback.headers['set-cookie'].find((line) => line.startsWith('__Host-ctm_owner='));
  assert.ok(/;\s*Secure(?:;|$)/iu.test(ownerSetCookie), 'owner cookie is Secure');
  assert.ok(/;\s*HttpOnly(?:;|$)/iu.test(ownerSetCookie), 'owner cookie is HttpOnly');
  assert.ok(/;\s*Path=\/(?:;|$)/iu.test(ownerSetCookie), 'owner cookie uses the host cookie root path');
  const ownerExchange = await fixture.waitForTokenExchange(ownerLogin.authorization.code);
  assert.equal(ownerExchange.pkceVerified, true);
  assert.equal(ownerExchange.clientSecretPresent, true);

  const headersForOwner = (cookie, csrfToken) => ({
    ...remoteHeaders,
    cookie,
    'x-ctm-test-remote': '1',
    ...(csrfToken ? { 'x-ctm-csrf': csrfToken } : {}),
  });
  const ownerHeaders = (csrfToken) => headersForOwner(ownerCookie, csrfToken);
  const meRes = await ownerWireRequest(server.url, '/api/auth/me', { headers: ownerHeaders() });
  assert.equal(meRes.status, 200);
  const publicAuth = ownerWireJson(meRes)?.auth;
  assert.equal(publicAuth?.authenticated, true);
  assert.equal(publicAuth?.source, 'microsoft-owner-session');
  assert.equal(publicAuth?.isLoopback, false);
  assert.ok(publicAuth?.scopes?.includes('admin'));
  for (const privateField of ['csrfToken', 'ownerCookie', 'subject', 'clientSecret', 'fingerprint']) {
    assert.equal(Object.hasOwn(publicAuth || {}, privateField), false, `auth/me omits ${privateField}`);
  }

  const sessionRes = await ownerWireRequest(server.url, '/api/auth/owner/session', { headers: ownerHeaders() });
  assert.equal(sessionRes.status, 200);
  const ownerSession = ownerWireJson(sessionRes);
  assert.ok(ownerSession?.sessionId);
  assert.equal(typeof ownerSession?.csrfToken, 'string');
  assert.ok(ownerSession.csrfToken.length >= 32);
  assert.equal(JSON.stringify(publicAuth).includes(ownerSession.csrfToken), false, 'auth/me does not expose the CSRF token');

  const ownerHealthRes = await ownerWireRequest(server.url, '/api/phone/health', { headers: ownerHeaders() });
  assert.equal(ownerHealthRes.status, 200);
  const ownerHealth = ownerWireJson(ownerHealthRes);
  assert.equal(ownerHealth?.auth?.authenticated, true);
  assert.equal(ownerHealth?.auth?.source, 'microsoft-owner-session');
  assert.equal(ownerHealth?.auth?.principal?.kind, 'owner');
  assert.equal(ownerHealth?.sections?.find((section) => section.id === 'auth')?.status, 'owner_verified');
  assert.equal(ownerHealth?.auth?.step_up_fresh, false);
  assert.equal(ownerHealth?.auth?.device_id, null);
  assert.equal(ownerHealth?.passkey_origin, null);
  assert.equal(ownerHealth?.push?.status, 'owner_unsupported');
  assert.equal(ownerHealth?.push?.meta?.supported, false);
  assert.equal(ownerHealth?.push?.meta?.reason, 'owner_push_unsupported');
  assert.equal(ownerHealth?.push?.action, undefined);
  assert.deepEqual(ownerHealth?.actions, []);
  const serializedOwnerHealth = JSON.stringify(ownerHealth);
  assert.equal(serializedOwnerHealth.includes(ownerSession.csrfToken), false);
  assert.equal(serializedOwnerHealth.includes('wire-owner-subject'), false);
  assert.equal(serializedOwnerHealth.includes(fixture.serverEnv.CTM_MICROSOFT_CLIENT_SECRET_FILE), false);

  const manifestRes = await ownerWireRequest(server.url, '/api/instance/manifest', { headers: ownerHeaders() });
  assert.equal(manifestRes.status, 200);
  const manifest = ownerWireJson(manifestRes);
  assert.equal(manifest?.remoteAccess?.instanceId, manifest?.instanceId);
  assert.equal(manifest?.remoteAccess?.canonicalOrigin, fixture.origin);
  assert.deepEqual(manifest.remoteAccess.checks.map((check) => check.id), [
    'public_unauth_api_rejected', 'public_static_bootstrap_ok', 'public_ws_ticket_required',
    'instance_identity_match', 'private_path_alive',
  ]);
  assert.ok(manifest.remoteAccess.checks.every((check) => check.required === true));
  assert.ok(manifest.remoteAccess.checks.every((check) => check.evidence === 'pending'));
  const serializedDescriptor = JSON.stringify(manifest.remoteAccess);
  assert.equal(serializedDescriptor.includes(ownerSession.csrfToken), false);
  assert.equal(serializedDescriptor.includes('wire-owner-subject'), false);
  assert.equal(serializedDescriptor.includes(fixture.serverEnv.CTM_MICROSOFT_CLIENT_SECRET_FILE), false);
  const unauthManifest = await ownerWireRequest(server.url, '/api/instance/manifest', { headers: remoteHeaders });
  assert.equal(unauthManifest.status, 401, 'the remote manifest remains owner-authenticated');

  const preferenceBody = { ui_owner_fixture: 'wire-value' };
  const missingCsrf = await ownerWireRequest(server.url, '/api/settings', {
    method: 'PUT',
    headers: ownerHeaders(),
    body: preferenceBody,
  });
  assert.equal(missingCsrf.status, 403);
  const wrongCsrf = await ownerWireRequest(server.url, '/api/settings', {
    method: 'PUT',
    headers: { ...ownerHeaders(), 'x-ctm-csrf': 'wrong-wire-csrf' },
    body: preferenceBody,
  });
  assert.equal(wrongCsrf.status, 403);
  for (const [method, requestPath] of [
    ['POST', '/api/not-a-known-owner-action'],
    ['POST', '/api/internal/model-registry/changed'],
    ['GET', '/api/sync/manifest'],
  ]) {
    const denied = await ownerWireRequest(server.url, requestPath, {
      method,
      headers: ownerHeaders(ownerSession.csrfToken),
      ...(method === 'POST' ? { body: {} } : {}),
    });
    assert.equal(denied.status, 403, `${method} ${requestPath} is denied by the owner action manifest`);
  }

  async function loginBoundOwnerSession(index) {
    const login = await startOwnerLogin(index);
    const response = await callback(login);
    assert.equal(response.status, 303);
    const cookie = cookiePair(response.headers['set-cookie'], '__Host-ctm_owner');
    assert.ok(cookie, 'bound-account login issues a distinct owner session cookie');
    const sessionResponse = await ownerWireRequest(server.url, '/api/auth/owner/session', {
      headers: headersForOwner(cookie),
    });
    assert.equal(sessionResponse.status, 200);
    const session = ownerWireJson(sessionResponse);
    assert.ok(session?.csrfToken);
    const exchange = await fixture.waitForTokenExchange(login.authorization.code);
    assert.equal(exchange.pkceVerified, true);
    return { cookie, csrfToken: session.csrfToken };
  }

  const ticketProbeSessions = [];
  for (const index of [4, 5, 6]) {
    ticketProbeSessions.push(await loginBoundOwnerSession(index));
  }
  const settingsAndLogoutSession = await loginBoundOwnerSession(7);

  const validSettings = await ownerWireRequest(server.url, '/api/settings', {
    method: 'PUT',
    headers: headersForOwner(settingsAndLogoutSession.cookie, settingsAndLogoutSession.csrfToken),
    body: preferenceBody,
  });
  assert.equal(validSettings.status, 200);
  const savedPreference = await ownerWireRequest(server.url, '/api/settings?key=ui_owner_fixture', {
    headers: ownerHeaders(),
  });
  assert.equal(savedPreference.status, 200);
  assert.equal(ownerWireJson(savedPreference)?.value, 'wire-value');

  async function issueOwnerTicket(session = { cookie: ownerCookie, csrfToken: ownerSession.csrfToken }) {
    const response = await ownerWireRequest(server.url, '/api/auth/ws-ticket', {
      method: 'POST',
      headers: headersForOwner(session.cookie, session.csrfToken),
      body: {},
    });
    assert.equal(response.status, 200);
    const payload = ownerWireJson(response);
    assert.ok(payload?.ticket);
    return payload.ticket;
  }

  const wsUrl = `ws://127.0.0.1:${server.port}/`;
  async function expectTicketRejected(ticket, overrides, label) {
    const ws = ownerWireSocket(wsUrl, {
      host: fixture.host,
      cookie: ownerCookie,
      origin: fixture.origin,
      ticket,
      ...overrides,
    });
    sockets.add(ws);
    const closed = await waitForOwnerWireClose(ws, label);
    assert.ok(closed.error || closed.code !== 1000, `${label} closes without an authenticated session`);
  }

  const wrongCookieTicket = await issueOwnerTicket(ticketProbeSessions[0]);
  await expectTicketRejected(wrongCookieTicket, {
    cookie: '__Host-ctm_owner=wrong-wire-owner-cookie',
  }, 'owner ticket with wrong cookie');
  const missingOriginTicket = await issueOwnerTicket(ticketProbeSessions[1]);
  await expectTicketRejected(missingOriginTicket, {
    cookie: ticketProbeSessions[1].cookie,
    origin: undefined,
  }, 'owner ticket without Origin');
  const crossOriginTicket = await issueOwnerTicket(ticketProbeSessions[2]);
  await expectTicketRejected(crossOriginTicket, {
    cookie: ticketProbeSessions[2].cookie,
    origin: 'https://cross-origin.invalid',
  }, 'owner ticket with cross-origin Origin');

  const firstTicket = await issueOwnerTicket();
  const firstSocket = await connectOwnerWireSocket(wsUrl, {
    host: fixture.host,
    cookie: ownerCookie,
    origin: fixture.origin,
    csrfToken: ownerSession.csrfToken,
    ticket: firstTicket,
  }, 'owner websocket first connection');
  sockets.add(firstSocket);
  const hello = await waitForOwnerWireMessage(firstSocket, (message) => message.type === 'hello', 'owner websocket hello');
  firstSocket.send(JSON.stringify(terminalClientInfo(hello)));
  firstSocket.send(JSON.stringify({ type: 'list' }));
  await waitForOwnerWireMessage(firstSocket, (message) => message.type === 'sessions', 'owner websocket initial session list barrier');
  await waitForOwnerWireMessage(firstSocket, (message) => message.type === 'server-ready', 'owner websocket READY barrier');

  const replaySocket = ownerWireSocket(wsUrl, {
    host: fixture.host,
    cookie: ownerCookie,
    origin: fixture.origin,
    ticket: firstTicket,
  });
  sockets.add(replaySocket);
  const replayClose = await waitForOwnerWireClose(replaySocket, 'replayed owner websocket ticket');
  assert.ok(replayClose.error || replayClose.code !== 1000, 'one-time owner ticket rejects replay');

  // The child rewrites this marker every 200 ms and keeps doing so after logout
  // (that survival is asserted below), so it must NOT sit inside `dataDir`: teardown
  // deletes `dataDir` recursively, and a live writer recreating an entry between
  // rimraf's readdir/unlink and its final rmdir is exactly what surfaced as
  // "ENOTEMPTY: Directory not empty" in the flake this guard closes.
  // The child's cwd is still `dataDir` -- the session cwd is the point; only the
  // scratch marker moves out of the tree the test deletes.
  markerDirPath = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-wire-marker-'));
  const markerPath = path.join(markerDirPath, 'owner-wire-child-count');
  const safeEchoScript = [
    "const fs = require('node:fs');",
    'const marker = process.argv[1];',
    'let ticks = 0;',
    // Write-then-rename: a plain writeFileSync truncates first, so a concurrent reader can see an
    // empty file (Number('') === 0) and fail the "child is running" check under load.
    "const tick = () => { fs.writeFileSync(marker + '.tmp', String(++ticks)); fs.renameSync(marker + '.tmp', marker); };",
    'tick();',
    "setInterval(tick, 200);",
    "process.stdout.write('OWNER_WIRE_READY\\n');",
    "process.stdin.on('data', (chunk) => process.stdout.write('OWNER_WIRE_ECHO:' + chunk.toString()));",
  ].join(' ');
  const sessionId = crypto.randomUUID();
  createdSessionId = sessionId;
  firstSocket.send(JSON.stringify({
    type: 'create',
    id: sessionId,
    cmd: process.execPath,
    args: ['-e', safeEchoScript, markerPath],
    cwd: dataDir,
    cols: 120,
    rows: 30,
  }));
  const created = await waitForOwnerWireMessage(
    firstSocket,
    (message) => message.type === 'created' && message.id === sessionId,
    'owner terminal created',
  );
  assert.equal(created.id, sessionId);
  await waitFor(() => fs.existsSync(markerPath), {
    intervalMs: 25,
    label: 'fixture terminal process starts',
  });
  await requestTerminalSnapshot(firstSocket, sessionId, 'OWNER_WIRE_READY', 'owner terminal ready snapshot');

  const firstInput = 'first-owner-wire-input';
  firstSocket.send(JSON.stringify({ type: 'input', id: sessionId, data: `${firstInput}\n` }));
  await requestTerminalSnapshot(firstSocket, sessionId, `OWNER_WIRE_ECHO:${firstInput}`, 'owner terminal input echo snapshot');

  firstSocket.close();
  await waitForOwnerWireClose(firstSocket, 'first owner websocket closed for reconnect');
  const reconnectTicket = await issueOwnerTicket();
  const reconnect = await connectOwnerWireSocket(wsUrl, {
    host: fixture.host,
    cookie: ownerCookie,
    origin: fixture.origin,
    csrfToken: ownerSession.csrfToken,
    ticket: reconnectTicket,
  }, 'owner websocket fresh-ticket reconnect');
  sockets.add(reconnect);
  const reconnectHello = await waitForOwnerWireMessage(reconnect, (message) => message.type === 'hello', 'reconnect hello');
  reconnect.send(JSON.stringify(terminalClientInfo(reconnectHello)));
  reconnect.send(JSON.stringify({ type: 'list' }));
  await waitForOwnerWireMessage(reconnect, (message) => message.type === 'sessions', 'reconnect session list barrier');
  await waitForOwnerWireMessage(reconnect, (message) => message.type === 'server-ready', 'reconnect READY barrier');
  reconnect.send(JSON.stringify({ type: 'attach', id: sessionId, cols: 120, rows: 30 }));
  await requestTerminalSnapshot(reconnect, sessionId, 'OWNER_WIRE_READY', 'reconnected terminal snapshot');

  const secondInput = 'reconnected-owner-wire-input';
  reconnect.send(JSON.stringify({ type: 'input', id: sessionId, data: `${secondInput}\n` }));
  await requestTerminalSnapshot(reconnect, sessionId, `OWNER_WIRE_ECHO:${secondInput}`, 'reconnected owner terminal input echo snapshot');

  const markerBeforeLogout = Number(fs.readFileSync(markerPath, 'utf8'));
  assert.ok(markerBeforeLogout > 0, 'fixture terminal child is running before logout');
  const ownerSocketClose = waitForOwnerWireClose(reconnect, 'owner websocket closed by all-session logout');
  const logoutRes = await ownerWireRequest(server.url, '/api/auth/microsoft/logout', {
    method: 'POST',
    headers: headersForOwner(settingsAndLogoutSession.cookie, settingsAndLogoutSession.csrfToken),
    body: { allSessions: true },
  });
  assert.equal(logoutRes.status, 204);
  const logoutClose = await ownerSocketClose;
  assert.ok(logoutClose.error || logoutClose.code !== 1000, 'all-session logout closes the active owner socket');
  const receivedAtClose = reconnect.ownerWireMessages.length;
  await waitFor(() => Number(fs.readFileSync(markerPath, 'utf8')) > markerBeforeLogout, {
    intervalMs: 25,
    label: 'terminal child keeps running until fixture teardown',
  });
  assert.equal(reconnect.ownerWireMessages.length, receivedAtClose, 'revoked socket receives no protected output after logout');
  assert.equal(reconnect.readyState, WebSocket.CLOSED, 'revoked socket cannot accept further protected input');

  const afterLogoutMe = await ownerWireRequest(server.url, '/api/auth/me', { headers: ownerHeaders() });
  assert.equal(afterLogoutMe.status, 401, 'revoked owner cookie no longer authorizes HTTP');
  const afterLogoutTicket = await ownerWireRequest(server.url, '/api/auth/ws-ticket', {
    method: 'POST',
    headers: ownerHeaders(ownerSession.csrfToken),
    body: {},
  });
  assert.equal(afterLogoutTicket.status, 401, 'revoked owner cookie cannot mint another ticket');
});

// --- permessage-deflate negotiated ONLY for Dev Tunnel WebSocket upgrades (real socket) ---

function isTunnelHost(host) {
  return String(host || '').split(':')[0].endsWith('.devtunnels.ms');
}

// Hermetic harness: an HTTP server + a noServer WebSocketServer whose upgrade handler runs the
// real gate, so a local Host keeps an uncompressed socket and a Dev Tunnel Host negotiates deflate.
async function withWsHarness(run, predicate = isTunnelHost) {
  const server = http.createServer();
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: { ...TUNNEL_WS_PER_MESSAGE_DEFLATE },
  });
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('upgrade', (req, socket, head) => {
    admitTunnelCompressionOffer(req, predicate);
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    await run({ port, wss });
  } finally {
    for (const client of wss.clients) {
      try { client.terminate(); } catch { /* expected: socket already gone */ }
    }
    for (const socket of sockets) {
      try { socket.destroy(); } catch { /* expected: socket already gone */ }
    }
    await new Promise((resolve) => wss.close(resolve));
    await new Promise((resolve) => server.close(resolve));
  }
}

test('tunnel Host negotiates permessage-deflate and round-trips a 12 KB frame twice', async () => {
  await withWsHarness(async ({ port, wss }) => {
    const serverConnections = [];
    wss.on('connection', (ws) => serverConnections.push(ws));
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { Host: 'example-tunnel.usw2.devtunnels.ms' },
      perMessageDeflate: true,
    });
    const received = [];
    client.on('message', (data) => received.push(data.toString()));
    await once(client, 'open');
    assert.equal(client.extensions.includes('permessage-deflate'), true);
    while (!serverConnections.length) await once(wss, 'connection');
    const payload = 'T'.repeat(12 * 1024);
    // Send the same 12 KB frame twice FROM THE SERVER, so the client's inflate stream round-trips it
    // and the second frame can reference the first through the negotiated context takeover.
    for (const ws of serverConnections) {
      ws.send(payload);
      ws.send(payload);
    }
    while (received.length < 2) await once(client, 'message');
    assert.equal(received[0], payload);
    assert.equal(received[1], payload);
    client.close();
  });
});

test('local Host never negotiates permessage-deflate', async () => {
  await withWsHarness(async ({ port }) => {
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { Host: `localhost:${port}` },
      perMessageDeflate: true,
    });
    await once(client, 'open');
    assert.equal(client.extensions, '');
    client.close();
  });
});

// The shape both earlier attempts missed. The
// deployed Dev Tunnel delivers an upgrade on a LOOPBACK socket with `Host: localhost:<port>`
// and the tunnel named in `x-forwarded-host`, so the Host-only predicate above is FALSE for a
// real tunnel upgrade and the offer was silently deleted — the 21x saving never happened. The
// server now passes `(host, req) => classifyTunnelRequest(req).kind !== 'local'`.
test('the forwarded-header shape negotiates permessage-deflate through the real predicate', async () => {
  const { classifyTunnelRequest } = require('../lib/transport-security');
  const classifyPredicate = (host, req) => classifyTunnelRequest(req).kind !== 'local';
  const forwardedHeaders = (port) => ({
    Host: `localhost:${port}`,
    'X-Forwarded-Host': 'example-tunnel.usw2.devtunnels.ms',
    'X-Forwarded-Proto': 'https',
  });

  // The production shape under the REAL predicate: the offer survives.
  await withWsHarness(async ({ port }) => {
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: forwardedHeaders(port),
      perMessageDeflate: true,
    });
    await once(client, 'open');
    assert.equal(client.extensions.includes('permessage-deflate'), true,
      'a tunnelled upgrade must negotiate compression even though its Host is localhost');
    client.close();
  }, classifyPredicate);

  // The same request shape under the PRE-FIX Host-only gate: the offer is dropped (this is the
  // regression the classifier fixes — kept as the positive control, not as desired behavior).
  await withWsHarness(async ({ port }) => {
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: forwardedHeaders(port),
      perMessageDeflate: true,
    });
    await once(client, 'open');
    assert.equal(client.extensions, '', 'pre-fix Host-only gate cannot see the tunnel hostname');
    client.close();
  }, isTunnelHost);

  // A plain loopback upgrade keeps its offer deleted under the same real predicate.
  await withWsHarness(async ({ port }) => {
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { Host: `localhost:${port}` },
      perMessageDeflate: true,
    });
    await once(client, 'open');
    assert.equal(client.extensions, '', 'on-box traffic stays uncompressed');
    client.close();
  }, classifyPredicate);
});

// On the REAL server the two identity reads answer 304 from a matching If-None-Match, the tag is the
// SHA-256 of the exact bytes a 200 would have carried (so the client's remembered body is that body),
// no other route becomes conditional, and a fresh cookie mint never rides a 304.
test('identity reads answer 304 from a matching ETag and never 304 a non-GET', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-identity-etag-'));
  const TEST_ORIGIN = 'http://localhost';
  const seedDb = new Database(path.join(dataDir, 'task-manager.db'));
  const claim = mobileAuthStore.createDeviceClaim(seedDb, {
    label: 'Conditional Identity Phone',
    scopes: ['read', 'respond'],
    origin: TEST_ORIGIN,
    createdBy: 'identity-etag-test',
  });
  seedDb.close();

  const server = await startServer({
    dataDir,
    env: (port, url) => ({
      CTM_AUTH_TRUST_TEST_REMOTE_HEADER: '1',
      CTM_AUTH_TEST_WEBAUTHN: '1',
      CTM_ALLOWED_ORIGINS: `${url},${TEST_ORIGIN}`,
      CTM_DEPLOYMENT_MODE: 'hosted',
      CTM_EXECUTION_HOST_KIND: 'hosted',
      CTM_HOSTED_PRIMARY: '1',
      CTM_AUTH_TEST_TOKENS: JSON.stringify({
        [`identity-etag-token-${port}`]: { label: 'identity-etag', scopes: ['read'] },
      }),
    }),
  });
  const baseUrl = server.url;
  t.after(async () => {
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const bearerHeaders = {
    authorization: `Bearer identity-etag-token-${server.port}`,
    origin: baseUrl,
    'x-ctm-test-remote': '1',
  };

  // ---- GET /api/auth/me: the stateless bearer identity never mints a cookie.
  const first = await ownerWireRequest(baseUrl, '/api/auth/me', { headers: bearerHeaders });
  assert.equal(first.status, 200, first.text);
  const tag = String(first.headers.etag || '');
  assert.match(tag, /^"[a-f0-9]{16}"$/u, 'the identity read carries a content ETag');
  assert.equal(first.headers['cache-control'], 'no-store');
  assert.equal(first.headers['content-type'], 'application/json');
  assert.equal(Number(first.headers['content-length']), Buffer.byteLength(first.text));
  // The tag IS the hash of the exact body, so a 304 rewrites the same bytes.
  assert.equal(tag, computeJsonEtag(first.text));

  for (const value of [tag, `W/${tag}`, `"unrelated", ${tag}`]) {
    const notModified = await ownerWireRequest(baseUrl, '/api/auth/me', {
      headers: { ...bearerHeaders, 'if-none-match': value },
    });
    assert.equal(notModified.status, 304, `If-None-Match: ${value} is answered 304`);
    assert.equal(notModified.text, '', 'a 304 carries no body');
    assert.equal(notModified.headers.etag, tag, 'a 304 repeats the same ETag');
    assert.equal(notModified.headers['cache-control'], 'no-store');
    assert.equal(notModified.headers['content-type'], undefined, 'a 304 carries no Content-Type');
    assert.equal(notModified.headers['content-length'], undefined, 'a 304 carries no Content-Length');
  }

  const changed = await ownerWireRequest(baseUrl, '/api/auth/me', {
    headers: { ...bearerHeaders, 'if-none-match': '"not-this-body"' },
  });
  assert.equal(changed.status, 200, 'a different tag still gets the full body');
  assert.equal(changed.text, first.text);
  assert.equal(changed.headers.etag, tag);

  const postMe = await ownerWireRequest(baseUrl, '/api/auth/me', {
    method: 'POST', body: {}, headers: { ...bearerHeaders, 'if-none-match': tag },
  });
  assert.notEqual(postMe.status, 304, 'a POST to the identity path is never conditional');
  const postTicket = await ownerWireRequest(baseUrl, '/api/auth/ws-ticket', {
    method: 'POST', body: {}, headers: { ...bearerHeaders, 'if-none-match': tag },
  });
  assert.equal(postTicket.status, 200, 'POST /api/auth/ws-ticket keeps its ordinary answer');

  const phoneHealth = await ownerWireRequest(baseUrl, '/api/phone/health', {
    headers: { ...bearerHeaders, 'if-none-match': tag },
  });
  assert.equal(phoneHealth.status, 200, 'a non-conditional route ignores the tag');
  assert.equal(phoneHealth.headers.etag, undefined, 'no other route gains an ETag');

  // ---- GET /api/instance/manifest. The tag is minted over the manifest WITHOUT the per-read noise
  // nothing on the phone reads (MANIFEST_ETAG_NOISE: ctm.uptime, the MCP probe duration, the backup's
  // derived age), so a revalidation seconds later still matches: no retry loop, no sleep.
  const manifest = await ownerWireRequest(baseUrl, '/api/instance/manifest', { headers: bearerHeaders });
  assert.equal(manifest.status, 200, manifest.text);
  const manifestTag = String(manifest.headers.etag || '');
  assert.match(manifestTag, /^"[a-f0-9]{16}"$/u, 'the manifest read carries a content ETag');
  const manifestBody = JSON.parse(manifest.text);
  assert.equal(manifestTag, computeJsonEtag(JSON.stringify(manifestEtagBody(manifestBody))));
  assert.notEqual(manifestTag, computeJsonEtag(manifest.text), 'the raw body (with uptime) is NOT the tag source');
  // Every noisy field, set to a fresh value wherever its parent exists, leaves the tag alone; a real
  // field (the pid) moves it.
  const churned = JSON.parse(manifest.text);
  for (const noisy of MANIFEST_ETAG_NOISE) {
    const keys = noisy.split('.');
    const parent = keys.slice(0, -1).reduce((node, key) => (node && typeof node === 'object' ? node[key] : null), churned);
    if (parent && typeof parent === 'object') parent[keys[keys.length - 1]] = 987654321;
  }
  assert.equal(computeJsonEtag(JSON.stringify(manifestEtagBody(churned))), manifestTag, 'noise never moves the tag');
  churned.ctm.pid = Number(churned.ctm.pid || 0) + 1;
  assert.notEqual(computeJsonEtag(JSON.stringify(manifestEtagBody(churned))), manifestTag, 'a real change moves the tag');
  const manifestRevalidated = await ownerWireRequest(baseUrl, '/api/instance/manifest', {
    headers: { ...bearerHeaders, 'if-none-match': manifestTag },
  });
  assert.equal(manifestRevalidated.status, 304, manifestRevalidated.text);
  assert.equal(manifestRevalidated.text, '', 'a manifest 304 carries no body');
  assert.equal(manifestRevalidated.headers.etag, manifestTag);

  // ---- A fresh cookie mint never rides a 304.
  const beginRes = await postJson(`${baseUrl}/api/auth/claim/begin-passkey`, {
    claim: claim.id, secret: claim.secret,
  }, { origin: TEST_ORIGIN });
  const beginText = await beginRes.text();
  assert.equal(beginRes.status, 200, beginText);
  const beginPayload = JSON.parse(beginText);
  assert.ok(beginPayload.options?.challenge);
  const finishRes = await postJson(`${baseUrl}/api/auth/claim/finish`, {
    claim: claim.id,
    secret: claim.secret,
    challenge: beginPayload.options.challenge,
    testCredential: { id: `cred-identity-etag-${server.port}`, counter: 1, transports: ['internal'] },
  }, { origin: TEST_ORIGIN });
  assert.equal(finishRes.status, 200);
  const cookie = cookieHeaderFromSetCookie(finishRes.headers.get('set-cookie'));
  assert.match(cookie, /^ctm_token=/);

  const deviceHeaders = { cookie, origin: TEST_ORIGIN, 'x-ctm-test-remote': '1' };
  const deviceMe = await ownerWireRequest(baseUrl, '/api/auth/me', { headers: deviceHeaders });
  assert.equal(deviceMe.status, 200, deviceMe.text);
  assert.ok(deviceMe.headers['set-cookie'], 'a device-token read mints its rolling cookie');
  const deviceConditional = await ownerWireRequest(baseUrl, '/api/auth/me', {
    headers: { ...deviceHeaders, 'if-none-match': String(deviceMe.headers.etag || '') },
  });
  assert.equal(deviceConditional.status, 200, 'the identity read that mints a cookie never answers 304');
  assert.ok(deviceConditional.headers['set-cookie'], 'the mint still happens on the conditional request');
  assert.equal(deviceConditional.text, deviceMe.text, 'the cookie-minting 200 keeps the full identity body');
});

// ── the mobile push diet ──
// On the REAL server: a socket that declared `surface: 'mobile'` is spared the pushes the phone has no
// handler for, while a desktop socket on the same server still receives them; and the live-status
// heartbeat serves the mobile socket at most once per 15 s while the desktop keeps its 3 s cadence.

// A plain loopback socket that declares its surface. The loopback trust rule makes tickets
// unnecessary here (openWebSocket's own consumers do the same); frames are collected from the first
// tick so the `hello` handshake cannot be missed.
async function surfaceSocket(url, { origin, surface }, label) {
  const ws = new WebSocket(url, { headers: { origin, 'x-ctm-test-remote': '1' } });
  ws.frames = [];
  ws.frameFailure = null;
  ws.on('message', (raw) => { try { ws.frames.push(JSON.parse(raw.toString())); } catch { /* expected: a non-JSON frame */ } });
  ws.on('error', (error) => { ws.frameFailure = ws.frameFailure || error; });
  await waitFor(() => {
    if (ws.readyState === WebSocket.OPEN) return true;
    if (ws.frameFailure) throw ws.frameFailure;
    return false;
  }, { intervalMs: 25, label: `${label} open` });
  const hello = await waitForSurfaceFrame(ws, (message) => message.type === 'hello', `${label} hello`);
  ws.send(JSON.stringify({ ...terminalClientInfo(hello), surface }));
  // `list` is the barrier: the `sessions` answer is only produced after client-info is applied, so a
  // receipt proves the surface is on the socket (ws.clientBuild) before any assertion below runs.
  ws.send(JSON.stringify({ type: 'list' }));
  await waitForSurfaceFrame(ws, (message) => message.type === 'sessions', `${label} session list barrier`);
  return ws;
}

function waitForSurfaceFrame(ws, predicate, label) {
  return waitFor(() => {
    const found = ws.frames.find(predicate);
    if (found) return found;
    if (ws.frameFailure) throw ws.frameFailure;
    if (ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) {
      throw new Error(`${label}: socket closed before the awaited frame arrived`);
    }
    return false;
  }, { intervalMs: 25, label });
}

const framesOfType = (ws, type) => ws.frames.filter((message) => message.type === type);

test('a mobile-surface socket is spared the pushes the phone has no handler for', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-mobile-diet-'));
  const server = await startServer({ dataDir });
  const baseUrl = server.url;
  t.after(async () => {
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // The seven types dropped for the phone (lib/tunnel-lane-governor.js MOBILE_DROPPED_CHANNELS).
  const MOBILE_DROPPED_PROBE = [
    'review-projects-updated', 'stream-status', 'lifecycle-pressure',
    'session.needsSetup', 'session.sessionToken', 'subagent', 'terminal.capture',
  ];

  const desktop = await surfaceSocket(`${baseUrl.replace('http', 'ws')}/`, { origin: baseUrl, surface: 'owner-wire-e2e' }, 'desktop socket');
  const mobile = await surfaceSocket(`${baseUrl.replace('http', 'ws')}/`, { origin: baseUrl, surface: 'mobile' }, 'mobile socket');
  t.after(() => {
    for (const ws of [desktop, mobile]) { try { ws.terminate(); } catch { /* expected: already closed */ } }
  });

  // Two live sessions that keep writing to their PTY, so the live-status projection really changes
  // between heartbeat ticks (a silent session would only ever produce the 9 s keepalive row).
  const sessionIds = [crypto.randomUUID(), crypto.randomUUID()];
  for (const id of sessionIds) {
    desktop.send(JSON.stringify({
      type: 'create',
      id,
      cmd: process.execPath,
      args: ['-e', "setInterval(() => process.stdout.write('tick ' + Date.now() + '\\n'), 200)"],
      cwd: dataDir,
      cols: 80,
      rows: 24,
    }));
    await waitForSurfaceFrame(desktop, (message) => message.type === 'created' && message.id === id, `session ${id} created`);
  }

  // ── 10 s of heartbeat, desktop ≥ 3 session-activity frames, mobile ≤ 1 ────────────────────
  const desktopBefore = framesOfType(desktop, 'session-activity').length;
  const mobileBefore = framesOfType(mobile, 'session-activity').length;
  await waitFor(() => framesOfType(desktop, 'session-activity').length - desktopBefore >= 3, {
    intervalMs: 50,
    label: 'desktop session-activity frames (3 s heartbeat cadence)',
  });
  const desktopFrames = framesOfType(desktop, 'session-activity').slice(desktopBefore);
  const mobileFrames = framesOfType(mobile, 'session-activity').slice(mobileBefore);
  assert.ok(desktopFrames.length >= 3, `desktop received ${desktopFrames.length} session-activity frames in the window`);
  assert.ok(mobileFrames.length <= 1,
    `mobile must be served at most once per MOBILE_ACTIVITY_INTERVAL_MS, got ${mobileFrames.length}`);
  const windowMs = Number(desktopFrames[desktopFrames.length - 1].serverNow) - Number(desktopFrames[0].serverNow);
  assert.ok(windowMs < 15_000, `the window stayed inside one mobile interval (${windowMs} ms)`);
  // The mobile frame is the newest projection, not an old queued payload: the SAME tick delivered to
  // the desktop (the gate is mobile-only), so the rows for these sessions must be identical.
  const rowsFor = (message) => (message.sessions || []).filter((row) => sessionIds.includes(row.id));
  for (const frame of mobileFrames) {
    const sameTick = desktopFrames.find((candidate) => candidate.serverNow === frame.serverNow);
    assert.ok(sameTick, `the mobile frame at ${frame.serverNow} matches a desktop tick`);
    assert.deepEqual(rowsFor(frame), rowsFor(sameTick), 'the mobile payload is that tick\'s projection for these sessions');
    assert.equal(rowsFor(frame).length, 2, 'both live sessions ride the mobile frame');
  }

  // ── Every dropped type, with a phone-handled control (`session.status`) proving the mobile
  // socket was live and receiving at that moment ────────────────────────────────────────────────────
  // The diet keys on ws.clientBuild.surface, which exists only once client-info has been applied (and
  // surfaceSocket()'s barrier proved it was). Frames the server sent at WS CONNECT time — the
  // connect-time lifecycle-pressure snapshot at server.js:30180 is one — predate the surface and are
  // not the diet's business, so the count starts here.
  const droppedBaseline = Object.fromEntries(MOBILE_DROPPED_PROBE.map((type) => [type, framesOfType(mobile, type).length]));
  const droppedSeen = (type) => framesOfType(mobile, type).length - Number(droppedBaseline[type] || 0);
  const control = async (label) => {
    const before = framesOfType(mobile, 'session.status').length;
    const hook = await postJson(`${baseUrl}/hook/claude/stop`, { ctm_id: sessionIds[0], hook_event_name: 'Stop' },
      { origin: baseUrl });
    assert.equal(hook.status, 200, `${label}: /hook/claude/stop accepted`);
    await waitFor(() => framesOfType(mobile, 'session.status').length > before,
      { intervalMs: 25, label: `${label}: mobile session.status control` });
  };

  // review-projects-updated ← POST /api/reviews/refresh (the registry's own client-refresh path, which
  // broadcasts even an empty change set).
  const reviewsRefresh = await postJson(`${baseUrl}/api/reviews/refresh`, { force: true }, { origin: baseUrl });
  assert.equal(reviewsRefresh.status, 202, 'reviews refresh accepted');
  await waitForSurfaceFrame(desktop, (message) => message.type === 'review-projects-updated', 'desktop review-projects-updated');
  await control('reviews');
  assert.equal(droppedSeen('review-projects-updated'), 0, 'review-projects-updated never reaches the phone');

  // lifecycle-pressure ← the WS `park` lane (its result path broadcasts the pressure status).
  desktop.send(JSON.stringify({ type: 'park', id: sessionIds[0] }));
  await waitForSurfaceFrame(desktop, (message) => message.type === 'lifecycle-pressure', 'desktop lifecycle-pressure');
  await control('lifecycle');
  assert.equal(droppedSeen('lifecycle-pressure'), 0, 'lifecycle-pressure never reaches the phone');

  // terminal.capture ← the same Stop hook, 500 ms after session.status (which the phone DOES handle).
  await waitForSurfaceFrame(desktop, (message) => message.type === 'terminal.capture', 'desktop terminal.capture');
  assert.equal(droppedSeen('terminal.capture'), 0, 'terminal.capture never reaches the phone');
  assert.ok(framesOfType(mobile, 'session.status').length >= 2, 'the phone still receives session.status (one per Stop hook)');

  // Types with no reachable trigger from this harness — REPORTED as unmeasured, never faked:
  //   stream-status        (needs a live stream session plus the 30 s snapshot timer)
  //   session.needsSetup   (needs a session created on a preset with no installed hooks, then the 10 s watchdog)
  //   session.sessionToken (needs a session whose cmd detects as a claude/codex agent — this harness must not spawn one)
  //   subagent             (no WS producer of that type exists today)
  for (const type of ['stream-status', 'session.needsSetup', 'session.sessionToken', 'subagent']) {
    assert.equal(droppedSeen(type), 0, `${type}: unmeasured here (no trigger in this harness), and never seen on the phone`);
  }
});
