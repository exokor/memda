'use strict';

/*
 * The REAL owner-session login for an integration fixture.
 *
 * WHY THIS EXISTS. The fetch-metadata owner
 * principal: lib/program/owner-auth.js `ownerAuthOf` no longer accepts `Sec-Fetch-Site` +
 * `Sec-Fetch-Mode`, the shared `ctm_token` cookie, or a bare loopback request as proof of the owner.
 * The ONLY desktop/mobile owner proof left is the EXISTING Microsoft owner session
 * (lib/owner-policy.js `isVerifiedOwner`) on its supported HTTPS origin, with the cross-site checks
 * preserved (lib/program/owner-auth.js `_crossSiteOwnerRequest`). So a test that needs the owner to
 * click on a hub must LOG A REAL OWNER SESSION IN, over real HTTP, exactly as a browser does — there
 * is no header-only shortcut any more.
 *
 * HOW. tests/helpers/microsoft-owner-wire-fixture.js boots a hub with a fake Microsoft OIDC adapter
 * (`CTM_OWNER_WIRE_ENABLED=1`, an RSA key pair + a preload that swaps the adapter's `fetch`). This
 * module drives that hub's REAL enrollment / bind / login routes to mint the `__Host-ctm_owner`
 * session cookie + the csrf token a click must carry, mirroring the flow
 * tests-e2e/ws-auth-ticket.test.js proves end to end.
 *
 * Exports:
 *   ownerWireHubEnv(baseEnv, fixture)       — a hub env: `baseEnv(port, url)` + the fixture's serverEnv
 *   loginOwnerWire(server, fixture, label)  — enroll + bind + log the owner in; returns click headers
 *   mintOwnerSession(server, fixture, label) — log the SAME bound owner in AGAIN: a FRESH session.
 *
 * WHY A FRESH SESSION MATTERS. An owner-session mutation is charged to a per-session rate bucket
 * (`server/parts/11-authorize-ws.js` `_rateLimitDecision`: principal = `auth.deviceId` =
 * `owner:<sessionId>`, kind `mutation` → burst 5 / 30 per minute). A test that spends a bucket keeps
 * its neighbours honest by minting its OWN session instead of sharing one — never by loosening the
 * limiter. lib/storage/owner-auth-store.js `completeOwnerLogin` mints a NEW random session id + token
 * on every bound-account login, so `mintOwnerSession` genuinely yields a distinct bucket.
 *
 * Every login is SEQUENTIAL and reads its Microsoft authorization transaction off the fixture trace by
 * APPEND index (the array is append-only, one entry per `/api/auth/microsoft/start`), so callers never
 * track an index by hand.
 */

const assert = require('node:assert/strict');
const http = require('node:http');

/** The `name=value` pair of a `Set-Cookie` line (string or array), or '' when absent. */
function cookiePair(setCookie, name) {
  const lines = Array.isArray(setCookie) ? setCookie : (setCookie ? [setCookie] : []);
  const line = lines.find((value) => value.startsWith(`${name}=`));
  return line ? line.split(';', 1)[0] : '';
}

/**
 * As tests/helpers/remote-pair.js's `api()`, plus explicit REQUEST headers AND the RESPONSE headers.
 * The response headers are the whole point: an owner login is proven by reading `Location` and
 * `Set-Cookie` off its 303s, which remote-pair's `api()` deliberately drops.
 */
function requestWithHeaders(server, method, pathname, body, headers) {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request(`${server.url}${pathname}`, {
      method,
      agent: false,
      headers: { ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}), ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* expected: a non-JSON error body */ }
        resolve({ status: res.statusCode, headers: res.headers, body: json, text });
      });
    });
    req.on('error', reject);
    req.end(payload || undefined);
  });
}

/**
 * A hub's env: the caller's OWN host env (`baseEnv(port, url)` — its peer token map + canonical
 * origin) with the owner-wire fixture overlaid. The fixture WINS `CTM_CANONICAL_PUBLIC_ORIGIN` — an
 * `https://` origin is exactly what lib/owner-request-integrity.js `authorizeOwnerBrowserRequest`
 * checks the Host/Origin/csrf against — and adds the OIDC preload, so the hub serves a real owner
 * session with no real Microsoft.
 */
function ownerWireHubEnv(baseEnv, fixture) {
  return (port, url) => ({ ...baseEnv(port, url), ...fixture.serverEnv });
}

/** The fixture Host/Origin browser metadata a real inbox click carries (a cross-site navigation). */
function browserHeadersFor(fixture) {
  return {
    host: fixture.host, accept: 'text/html', 'sec-fetch-mode': 'navigate',
    'sec-fetch-dest': 'document', 'sec-fetch-site': 'cross-site', 'x-ctm-test-remote': '1',
  };
}

/**
 * The trace slot the NEXT `/api/auth/microsoft/start` will occupy: the fixture's `authorizationRequests`
 * is append-only, one entry per start, so its current length IS the next index. Read it BEFORE issuing
 * the start (the append happens during that request), then wait on that exact index.
 */
function nextAuthorizationIndex(fixture) {
  const trace = fixture.readTrace();
  return Array.isArray(trace && trace.authorizationRequests) ? trace.authorizationRequests.length : 0;
}

/** Start ONE public login (its own trace slot) and return its transaction. */
async function startLogin(server, fixture, label, extra = {}) {
  const index = nextAuthorizationIndex(fixture);
  const query = new URLSearchParams({ return_to: '/', ...extra });
  const res = await requestWithHeaders(server, 'GET', `/api/auth/microsoft/start?${query}`, undefined, browserHeadersFor(fixture));
  assert.equal(res.status, 303, `${label}: the public login starts with a browser redirect: ${res.status} ${res.text.slice(0, 200)}`);
  const authorization = await fixture.waitForAuthorization(index);
  return { authorization, txCookie: cookiePair(res.headers['set-cookie'], '__Host-ctm_owner_tx') };
}

/** Complete ONE login's callback and return the response (its `Set-Cookie` names the minted session). */
async function callback(server, fixture, login) {
  const query = new URLSearchParams({ code: login.authorization.code, state: login.authorization.state });
  const headers = { ...browserHeadersFor(fixture) };
  if (login.txCookie) headers.cookie = login.txCookie;
  return requestWithHeaders(server, 'GET', `/api/auth/microsoft/callback?${query}`, undefined, headers);
}

/**
 * One bound-account login on an already-enrolled+bound hub: start → callback (mints `__Host-ctm_owner`)
 * → read the csrf off `/api/auth/owner/session`. Returns the headers its inbox click must present.
 */
async function boundOwnerHeaders(server, fixture, label) {
  const login = await startLogin(server, fixture, label);
  const res = await callback(server, fixture, login);
  assert.equal(res.status, 303, `${label}: the bound account's login redirects: ${res.status} ${res.text.slice(0, 200)}`);
  const ownerCookie = cookiePair(res.headers['set-cookie'], '__Host-ctm_owner');
  assert.ok(ownerCookie, `${label}: the bound account mints an owner cookie`);

  const session = await requestWithHeaders(server, 'GET', '/api/auth/owner/session', undefined,
    { host: fixture.host, origin: fixture.origin, 'x-ctm-test-remote': '1', cookie: ownerCookie });
  assert.equal(session.status, 200, `${label}: the owner session is readable: ${session.status} ${session.text.slice(0, 200)}`);
  const csrfToken = session.body ? session.body.csrfToken : undefined;
  assert.ok(csrfToken, `${label}: the owner session names a csrf token: ${session.text.slice(0, 200)}`);
  return { host: fixture.host, origin: fixture.origin, 'x-ctm-test-remote': '1', cookie: ownerCookie, 'x-ctm-csrf': csrfToken };
}

/**
 * Enroll, bind and log the owner in on ONE hub over real HTTP, and return the headers its inbox click
 * must present: the `__Host-ctm_owner` cookie, the csrf token from `/api/auth/owner/session`, and the
 * fixture Host/Origin (cross-site browser metadata). Mirrors tests-e2e/ws-auth-ticket.test.js's flow.
 *
 * The first login (the CANDIDATE) is restricted to enrollment; the LOCAL backend then binds it; the
 * SECOND login mints the bound owner session this returns.
 */
async function loginOwnerWire(server, fixture, label) {
  const localHeaders = { host: new URL(server.url).host };
  const enrollment = await requestWithHeaders(server, 'POST', '/api/setup/microsoft-owner/enrollment',
    { expectedGeneration: 0 }, { ...localHeaders, origin: server.url });
  assert.equal(enrollment.status, 201, `${label}: generation-zero enrollment opens: ${enrollment.status} ${enrollment.text.slice(0, 200)}`);
  const enrollmentId = enrollment.body ? enrollment.body.enrollmentId : undefined;
  assert.ok(enrollmentId, `${label}: the enrollment names its id: ${enrollment.text.slice(0, 200)}`);

  const candidateLogin = await startLogin(server, fixture, label, { enrollmentId });
  const candidateCallback = await callback(server, fixture, candidateLogin);
  assert.equal(candidateCallback.status, 303, `${label}: the candidate login redirects: ${candidateCallback.status}`);
  const candidateId = new URL(candidateCallback.headers.location, fixture.origin).searchParams.get('candidate');
  assert.ok(candidateId, `${label}: the candidate login names a candidate`);

  const candidates = await requestWithHeaders(server, 'GET', '/api/setup/microsoft-owner/candidates', undefined, localHeaders);
  assert.equal(candidates.status, 200, `${label}: the local backend lists candidates: ${candidates.status} ${candidates.text.slice(0, 200)}`);
  const bind = await requestWithHeaders(server, 'POST', '/api/setup/microsoft-owner/bind',
    { expectedGeneration: 0, enrollmentId, candidateId }, { ...localHeaders, origin: server.url });
  assert.equal(bind.status, 200, `${label}: the local backend binds at generation zero: ${bind.status} ${bind.text.slice(0, 200)}`);

  return boundOwnerHeaders(server, fixture, label);
}

/** Log the SAME bound owner in again on a hub `loginOwnerWire` already enrolled+bound (a FRESH
 * session — see the module header for why a distinct rate bucket is the point). */
function mintOwnerSession(server, fixture, label) {
  return boundOwnerHeaders(server, fixture, label);
}

module.exports = { ownerWireHubEnv, loginOwnerWire, mintOwnerSession };
