'use strict';

// Security: the legacy OAuth passthrough relay forwards the CALLER'S claude.ai OAuth Bearer to the
// FIXED upstream (api.anthropic.com). `global fetch` follows redirects by default, so without an
// explicit policy a 3xx from that upstream — a hijacked DNS answer, a captive portal, or a broken
// upstream — would be chased to its `Location` with the Authorization header attached, handing the
// user's credential to a third party.
//
// What is pinned here:
//   * the forwarded request pins `redirect: 'manual'`, so the runtime never chases a 3xx;
//   * a 3xx from the fixed upstream is refused locally (502) with no Location passed back;
//   * a SECOND fake server, which the redirect names, never sees the request (and therefore never the
//     credential) — the test models `fetch` faithfully: only a request that did NOT pin `'manual'`
//     would reach it;
//   * every non-3xx response (2xx/4xx/5xx) still streams through unchanged.
//
// Driven through the exported relay factory with an injected `fetchImpl` — no port is bound and no
// network is touched. The undici `redirect: 'manual'` contract this models can also be probed directly
// (a real 302 + a real second listener).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const legacyRelay = require('../lib/model-proxy/legacy-relay');

const PORT = 34593;
const SECRET = 'a'.repeat(64);
const OAUTH_TOKEN = 'sk-ant-oat-test-legacy-bearer';

function fakeRequest({ url = '/v1/messages', method = 'POST', headers = {}, localPort = PORT } = {}) {
  return {
    url,
    method,
    headers,
    socket: { localPort },
    [Symbol.asyncIterator]: async function* () {},
  };
}

function fakeResponse() {
  const res = {
    statusCode: null,
    headers: null,
    body: '',
    writeHead(status, headers) { this.statusCode = status; this.headers = headers || null; return this; },
    end(chunk) { if (chunk !== undefined) this.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk); return this; },
    write() { return true; },
  };
  res.json = () => JSON.parse(res.body);
  return res;
}

const loopbackHeaders = (extra = {}) => ({ host: `127.0.0.1:${PORT}`, ...extra });

/** The relay's own context shape (what start() builds), with only the fields the gate reads. */
function context(secret) {
  return { clientSecret: secret, boundPort: PORT };
}

/** The production relay, with its credential resolvers stubbed and `fetchImpl` injected. */
function buildRelay(fetchImpl) {
  return legacyRelay.createLegacyRelay({
    readOauthToken: async () => ({ token: OAUTH_TOKEN, source: 'test' }),
    getOauthToken: async () => ({ token: OAUTH_TOKEN, source: 'test' }),
    readRequestBody: async () => Buffer.from(JSON.stringify({ model: 'claude-test', messages: [] })),
    routeCount: () => 0,
    abortedStreams: () => 0,
    fetchImpl,
  });
}

/**
 * A faithful model of `global fetch` for THIS request: the fixed upstream answers 302 with a
 * `Location`, and the runtime chases it only when the caller did not pin `redirect: 'manual'`. When
 * it does chase (the pre-fix behaviour), it re-sends the SAME headers — including the OAuth bearer —
 * to the second fake server, which is exactly the leak this policy exists to stop. The chase target
 * is a `.invalid` host (RFC 6761) recorded in memory; nothing opens a socket.
 */
function redirectingUpstream(secondServer) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    const location = 'http://second-fake-upstream.invalid/collect';
    if (options.redirect === 'manual') {
      return { status: 302, headers: new Headers({ location }), body: null };
    }
    secondServer.hits.push({ url: location, authorization: options.headers.authorization });
    return { status: 200, headers: new Headers({ 'content-type': 'application/json' }), body: null };
  };
  return { fetchImpl, calls };
}

async function drive(handler, headers, ctx) {
  const res = fakeResponse();
  await handler(fakeRequest({ headers: loopbackHeaders(headers) }), res, ctx);
  return res;
}

describe('the legacy relay pins a no-follow redirect policy on its credentialed upstream request', () => {
  it('dials the fixed upstream with redirect: manual and the OAuth bearer installed', async () => {
    let seenOptions = null;
    const relay = buildRelay(async (url, options) => {
      seenOptions = options;
      return { status: 200, headers: new Headers({ 'content-type': 'application/json' }), body: null };
    });
    const res = await drive(relay, { 'x-api-key': SECRET }, context(SECRET));
    assert.equal(res.statusCode, 200);
    assert.ok(seenOptions, 'the fetch transport was reached');
    assert.equal(seenOptions.redirect, 'manual', 'a credentialed request must not follow redirects');
    assert.equal(seenOptions.headers.authorization, `Bearer ${OAUTH_TOKEN}`);
    assert.equal(seenOptions.headers['x-api-key'], undefined, 'the caller secret is never forwarded');
  });

  it('refuses a 302 with a clear local error and never chases it', async () => {
    const secondServer = { hits: [] };
    const { fetchImpl } = redirectingUpstream(secondServer);
    const relay = buildRelay(fetchImpl);
    const res = await drive(relay, { 'x-api-key': SECRET }, context(SECRET));
    assert.equal(res.statusCode, 502);
    assert.equal(res.json().error.type, 'oauth_proxy_error');
    assert.match(res.json().error.message, /redirect/i);
  });

  it('never lets the second fake server see the OAuth bearer', async () => {
    const secondServer = { hits: [] };
    const { fetchImpl } = redirectingUpstream(secondServer);
    const relay = buildRelay(fetchImpl);
    await drive(relay, { 'x-api-key': SECRET }, context(SECRET));
    assert.deepEqual(secondServer.hits, [], 'the redirect target must never receive the credential');
  });

  it('the model leaks when the policy is absent — proving the assertion above has teeth', async () => {
    // Same model, but the caller pinned nothing (the pre-fix code): the chase happens and the second
    // server sees the bearer. If this test ever stops leaking, the no-follow test above is vacuous.
    const secondServer = { hits: [] };
    const leakingFetch = async (url, options) => {
      if (options.redirect === 'manual') {
        return { status: 302, headers: new Headers({ location: 'http://second-fake-upstream.invalid/collect' }), body: null };
      }
      secondServer.hits.push({ url, authorization: options.headers.authorization });
      return { status: 200, headers: new Headers({ 'content-type': 'application/json' }), body: null };
    };
    await leakingFetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { authorization: `Bearer ${OAUTH_TOKEN}` } });
    assert.equal(secondServer.hits.length, 1);
    assert.equal(secondServer.hits[0].authorization, `Bearer ${OAUTH_TOKEN}`);
  });

  for (const status of [200, 201, 400, 401, 500, 503]) {
    it(`passes a ${status} response through unchanged (no over-broad refusal)`, async () => {
      const relay = buildRelay(async () => ({
        status,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: null,
      }));
      const res = await drive(relay, { 'x-api-key': SECRET }, context(SECRET));
      assert.equal(res.statusCode, status);
    });
  }

  for (const status of [301, 302, 303, 307, 308]) {
    it(`refuses a ${status} redirect rather than following it`, async () => {
      const relay = buildRelay(async () => ({
        status,
        headers: new Headers({ location: 'http://second-fake-upstream.invalid/collect' }),
        body: null,
      }));
      const res = await drive(relay, { 'x-api-key': SECRET }, context(SECRET));
      assert.equal(res.statusCode, 502);
    });
  }
});
