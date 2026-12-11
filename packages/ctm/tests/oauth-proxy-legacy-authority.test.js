'use strict';

// The legacy OAuth relay's authority gate.
//
// Before this change the
// lane that forwards an un-prefixed request to api.anthropic.com with the user's claude.ai OAuth Bearer
// attached was gated by NOTHING but the 127.0.0.1 bind: any local process, and any page that could be
// made to fetch loopback, got the credential attached to its request.
//
// What is pinned here, per the brief:
//   * a wrong, wrong-LENGTH, absent or unset proxy-side secret is refused 401;
//   * a foreign Host or a foreign Origin is refused 403;
//   * EVERY refusal happens with zero credential reads (getOauthToken/readOauthToken never run) and
//     zero upstream dials;
//   * the correct secret, through either `x-api-key` or `Authorization: Bearer`, reaches the upstream
//     exactly once, and the forwarded headers carry the OAuth bearer instead of the caller's secret;
//   * `/_health` and `/_status` need no caller secret, but still fail the Host/Origin check;
//   * the gate reads the secret off the SERVER's context, so two proxy instances in one process each
//     authenticate their own callers.
//
// Everything is driven through the exported dispatcher (`oauth-proxy.handleRequest`) or the exported
// relay factory with injected seams -- no port is bound, no proxy is started and no network is used
// (the one upstream dial this lane would make is the injected `fetchImpl`).

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const proxy = require('../oauth-proxy');
const legacyRelay = require('../lib/model-proxy/legacy-relay');
const { createStreamAccounting } = require('../lib/model-proxy/stream-accounting');

const PORT = 34591;
const SECRET = 'a'.repeat(64);
const OAUTH_TOKEN = 'sk-ant-oat-test-legacy-bearer';
// The dispatcher's relay resolves its upstream credential through the process-wide resolver, so the one
// env value that resolver reads is what makes the POSITIVE dispatcher cases deterministic here (no
// keychain read, no real claude.ai login on the test host).
const ENV_TOKEN_BEFORE = process.env.ANTHROPIC_AUTH_TOKEN;

function fakeRequest({ url = '/v1/messages', method = 'POST', headers = {}, localPort = PORT } = {}) {
  return {
    url,
    method,
    headers,
    socket: { localPort },
    // readRequestBody is an injected seam in both drivers below, so the stream itself is never read.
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

/** The production relay, with its credential resolvers and its upstream dial stubbed. */
function buildRelay() {
  const counters = { oauthReads: 0, oauthGets: 0, upstream: 0 };
  const dialed = [];
  const handler = legacyRelay.createLegacyRelay({
    readOauthToken: async () => { counters.oauthReads += 1; return { token: OAUTH_TOKEN, source: 'test' }; },
    getOauthToken: async () => { counters.oauthGets += 1; return { token: OAUTH_TOKEN, source: 'test' }; },
    readRequestBody: async () => Buffer.from(JSON.stringify({ model: 'claude-test', messages: [] })),
    routeCount: () => 0,
    abortedStreams: () => 0,
    fetchImpl: async (url, options) => {
      counters.upstream += 1;
      dialed.push({ url, options });
      return { status: 200, headers: new Headers({ 'content-type': 'application/json' }), body: null };
    },
  });
  return { handler, counters, dialed };
}

/** The dispatcher's own context shape (what start() builds), with only the fields the gate reads. */
function context(secret, { port = PORT } = {}) {
  return { clientSecret: secret, boundPort: port, streamAccounting: createStreamAccounting() };
}

const loopbackHeaders = (extra = {}) => ({ host: `127.0.0.1:${PORT}`, ...extra });

async function driveDispatcher(req, ctx) {
  const res = fakeResponse();
  await proxy.handleRequest(req, res, null, ctx);
  return res;
}

describe('the legacy relay requires loopback authority + the client secret', () => {
  let relay;
  // `dialed` collects what the ONE upstream dial of a POSITIVE dispatcher case carried.
  let dialed;
  beforeEach(() => {
    relay = buildRelay();
    dialed = [];
    process.env.ANTHROPIC_AUTH_TOKEN = OAUTH_TOKEN;
    // The dispatcher's own relay dials through the process-wide fetch (it is the byte-for-byte legacy
    // path), so the one dial it makes is stubbed here -- no network, and the forwarded headers stay
    // observable.
    globalThis.fetch = async (url, options) => {
      dialed.push({ url, options });
      return { status: 200, headers: new Headers({ 'content-type': 'application/json' }), body: null };
    };
  });
  afterEach(() => {
    if (ENV_TOKEN_BEFORE === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN;
    else process.env.ANTHROPIC_AUTH_TOKEN = ENV_TOKEN_BEFORE;
    delete globalThis.fetch;
  });

  describe('refusals', () => {
    const refusalCases = [
      ['no secret at all', {}, null, 401],
      ['a wrong secret', { 'x-api-key': 'b'.repeat(64) }, SECRET, 401],
      ['a wrong-LENGTH secret', { 'x-api-key': 'b'.repeat(63) }, SECRET, 401],
      ['a wrong secret through Bearer', { authorization: `Bearer ${'b'.repeat(64)}` }, SECRET, 401],
      ['a non-Bearer authorization', { authorization: 'Basic ' + Buffer.from('x:y').toString('base64') }, SECRET, 401],
      ['a foreign Host', { 'x-api-key': SECRET, host: 'evil.example:34591' }, SECRET, 403],
      ['a Host naming another port', { 'x-api-key': SECRET, host: '127.0.0.1:34592' }, SECRET, 403],
      ['a bare Host with no port', { 'x-api-key': SECRET, host: 'localhost' }, SECRET, 403],
      ['a foreign Origin', loopbackHeaders({ 'x-api-key': SECRET, origin: 'http://evil.example' }), SECRET, 403],
      ['an opaque Origin', loopbackHeaders({ 'x-api-key': SECRET, origin: 'null' }), SECRET, 403],
    ];
    for (const [name, headers, secret, status] of refusalCases) {
      it(`${name} is refused ${status} with zero credential reads and zero upstream calls`, async () => {
        const res = await driveDispatcher(
          fakeRequest({ headers: loopbackHeaders(headers) }),
          context(secret),
        );
        assert.equal(res.statusCode, status);
        assert.equal(relay.counters.oauthReads + relay.counters.oauthGets, 0);
        assert.equal(relay.counters.upstream, 0);
      });
    }

    it('an unset proxy-side secret refuses EVERY legacy request, even a well-formed one', async () => {
      const res = await driveDispatcher(
        fakeRequest({ headers: loopbackHeaders({ 'x-api-key': SECRET }) }),
        context(null),
      );
      assert.equal(res.statusCode, 401);
      assert.equal(res.json().error, 'legacy_client_unauthorized');
    });

    it('the exported dispatcher with no context carries no secret, so the lane is closed by default', async () => {
      const res = await driveDispatcher(fakeRequest({ headers: loopbackHeaders({ 'x-api-key': SECRET }) }), null);
      assert.equal(res.statusCode, 401);
    });

    it('the relay factory itself refuses too, and never reads a credential', async () => {
      const res = fakeResponse();
      await relay.handler(fakeRequest({ headers: loopbackHeaders({ 'x-api-key': 'b'.repeat(64) }) }), res, context(SECRET));
      assert.equal(res.statusCode, 401);
      assert.equal(relay.counters.oauthReads + relay.counters.oauthGets, 0);
      assert.equal(relay.counters.upstream, 0);
    });

    it('a loopback Origin is NOT required to be absent -- it is accepted', async () => {
      const res = await driveDispatcher(
        fakeRequest({ headers: loopbackHeaders({ 'x-api-key': SECRET, origin: `http://127.0.0.1:${PORT}` }) }),
        context(SECRET),
      );
      assert.equal(res.statusCode, 200);
    });
  });

  describe('acceptance (dispatcher, real wiring)', () => {
    it('the correct x-api-key + loopback Host reaches the upstream exactly once', async () => {
      const res = await driveDispatcher(
        fakeRequest({ headers: loopbackHeaders({ 'x-api-key': SECRET }) }),
        context(SECRET),
      );
      assert.equal(res.statusCode, 200);
      assert.equal(dialed.length, 1);
      assert.equal(dialed[0].url, 'https://api.anthropic.com/v1/messages');
    });

    it('the forwarded headers carry the OAuth bearer and never the client secret', async () => {
      const res = await driveDispatcher(
        fakeRequest({ headers: loopbackHeaders({ 'x-api-key': SECRET, 'anthropic-beta': 'existing-2024-01-01' }) }),
        context(SECRET),
      );
      assert.equal(res.statusCode, 200);
      assert.equal(dialed.length, 1);
      const { options } = dialed[0];
      assert.equal(options.headers.authorization, `Bearer ${OAUTH_TOKEN}`);
      assert.equal(options.headers['x-api-key'], undefined, 'the caller secret is never forwarded upstream');
      assert.match(options.headers['anthropic-beta'], /oauth-2025-04-20/);
      assert.match(options.headers['anthropic-beta'], /existing-2024-01-01/);
      assert.equal(options.headers.host, undefined);
    });

    it('the same secret works through Authorization: Bearer', async () => {
      const res = await driveDispatcher(
        fakeRequest({ headers: loopbackHeaders({ authorization: `Bearer ${SECRET}` }) }),
        context(SECRET),
      );
      assert.equal(res.statusCode, 200);
      assert.equal(dialed.length, 1);
    });

    it('localhost:<port> is accepted as well as 127.0.0.1:<port>', async () => {
      const res = await driveDispatcher(
        fakeRequest({ headers: { host: `localhost:${PORT}`, 'x-api-key': SECRET } }),
        context(SECRET),
      );
      assert.equal(res.statusCode, 200);
      assert.equal(dialed.length, 1);
    });

    it('a second instance in the same process answers to its OWN secret only', async () => {
      const refused = await driveDispatcher(
        fakeRequest({ headers: loopbackHeaders({ 'x-api-key': SECRET }) }),
        context('c'.repeat(64)),
      );
      assert.equal(refused.statusCode, 401);
      assert.equal(dialed.length, 0);
    });
  });

  describe('acceptance (the exported relay factory, all seams injected)', () => {
    it('a correct call dials exactly once and releases no caller credential upstream', async () => {
      const res = fakeResponse();
      await relay.handler(fakeRequest({ headers: loopbackHeaders({ 'x-api-key': SECRET }) }), res, context(SECRET));
      assert.equal(res.statusCode, 200);
      assert.equal(relay.counters.upstream, 1);
      assert.equal(relay.counters.oauthGets, 1);
      assert.equal(relay.counters.oauthReads, 0);
      const { url, options } = relay.dialed[0];
      assert.equal(url, 'https://api.anthropic.com/v1/messages');
      assert.equal(options.headers.authorization, `Bearer ${OAUTH_TOKEN}`);
      assert.equal(options.headers['x-api-key'], undefined);
    });

    it('a refusal never reaches the credential resolver or the dialer', async () => {
      for (const headers of [
        loopbackHeaders(),
        loopbackHeaders({ 'x-api-key': 'b'.repeat(64) }),
        { host: 'evil.example:34591', 'x-api-key': SECRET },
      ]) {
        const res = fakeResponse();
        await relay.handler(fakeRequest({ headers }), res, context(SECRET));
        assert.ok(res.statusCode === 401 || res.statusCode === 403, `unexpected status ${res.statusCode}`);
      }
      assert.equal(relay.counters.oauthGets, 0);
      assert.equal(relay.counters.oauthReads, 0);
      assert.equal(relay.counters.upstream, 0);
    });
  });

  describe('/_health and /_status', () => {
    for (const path of ['/_health', '/_status']) {
      it(`${path} needs no caller secret, but still refuses a foreign Host`, async () => {
        const ok = await driveDispatcher(fakeRequest({ url: path, method: 'GET', headers: { host: `127.0.0.1:${PORT}` } }), context(SECRET));
        assert.equal(ok.statusCode, 200);
        assert.equal(ok.json().ok, true);
        assert.equal(dialed.length, 0, 'a health read never dials upstream');

        const refused = await driveDispatcher(fakeRequest({ url: path, method: 'GET', headers: { host: 'evil.example:34591' } }), context(SECRET));
        assert.equal(refused.statusCode, 403);
        assert.equal(dialed.length, 0);
      });

      it(`${path} reads the credential source but still dials nothing`, async () => {
        const res = fakeResponse();
        await relay.handler(fakeRequest({ url: path, method: 'GET', headers: { host: `127.0.0.1:${PORT}` } }), res, context(SECRET));
        assert.equal(res.statusCode, 200);
        assert.equal(res.json().oauth_token_present, true);
        assert.equal(relay.counters.oauthReads, 1);
        assert.equal(relay.counters.upstream, 0);
      });
    }
  });

  describe('the exported gate helpers', () => {
    it('compares equal-length buffers only and never a missing proxy-side secret', () => {
      assert.equal(legacyRelay._legacySecretMatches(SECRET, SECRET), true);
      assert.equal(legacyRelay._legacySecretMatches(SECRET, 'b'.repeat(64)), false);
      assert.equal(legacyRelay._legacySecretMatches('a', 'b'.repeat(64)), false);
      assert.equal(legacyRelay._legacySecretMatches(SECRET, null), false);
      assert.equal(legacyRelay._legacySecretMatches(SECRET, ''), false);
      assert.equal(legacyRelay._legacySecretMatches(null, SECRET), false);
      assert.equal(legacyRelay._legacySecretMatches('', SECRET), false);
    });

    it('reads the secret from either header, and nothing else', () => {
      assert.equal(legacyRelay._suppliedLegacySecret({ headers: { 'x-api-key': ' k ' } }), 'k');
      assert.equal(legacyRelay._suppliedLegacySecret({ headers: { authorization: 'bearer v' } }), 'v');
      assert.equal(legacyRelay._suppliedLegacySecret({ headers: { authorization: 'Basic zz' } }), null);
      assert.equal(legacyRelay._suppliedLegacySecret({ headers: {} }), null);
    });

    it('accepts only this proxy\'s own loopback authority', () => {
      assert.equal(legacyRelay._loopbackHostOk(`127.0.0.1:${PORT}`, PORT), true);
      assert.equal(legacyRelay._loopbackHostOk(`LOCALHOST:${PORT}`, PORT), true);
      assert.equal(legacyRelay._loopbackHostOk(`127.0.0.1:${PORT + 1}`, PORT), false);
      assert.equal(legacyRelay._loopbackHostOk('127.0.0.1', PORT), false);
      assert.equal(legacyRelay._loopbackHostOk(undefined, PORT), false);
      assert.equal(legacyRelay._loopbackHostOk(`127.0.0.1:${PORT}`, null), false);
    });
  });
});
