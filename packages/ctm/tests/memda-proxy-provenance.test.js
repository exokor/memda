'use strict';

// CTM's generic Memda proxy (lib/memda-client.js proxyHttp) always dials Memda from 127.0.0.1.
// Memda's loopback-only leaves (the stored-key provider feed and export, sync v2, population read,
// local-only plugin routes) trust a request that looks on-box. These tests pin both guards:
//   1. a caller CTM did not prove on-box reaches the upstream with a forwarding marker, so the
//      shared isLoopbackRequest (the predicate Memda runs) refuses it; an on-box caller does not;
//   2. CTM's own auth row for the internal and sync-v2 prefixes is loopbackOnly admin, above the
//      generic read row every other GET under the Memda prefix keeps.
// No socket is opened: http.request is stubbed, and the upstream verdict is the shared predicate
// applied to what Memda would receive (a 127.0.0.1 peer carrying the forwarded headers).

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { PassThrough } = require('node:stream');

const memdaClient = require('../lib/memda-client');
const { getHttpAuthRule } = require('../lib/auth-rules');
const { isLoopbackRequest } = require('@memda/shared/request-provenance');
const { INTERNAL_CALLER_PROOF_HEADER, internalCallerProof } = require('@memda/shared/internal-caller-proof');

const PREFIX = '/api/memda';
const FIXTURE_PORT = 1;

const realRequest = http.request;
let seen = [];

test.before(() => {
  http.request = (options, onResponse) => {
    const upstreamReq = new PassThrough();
    upstreamReq.setTimeout = () => upstreamReq;
    upstreamReq.resume();
    upstreamReq.on('finish', () => {
      const asMemdaSees = { headers: { ...options.headers }, socket: { remoteAddress: '127.0.0.1' } };
      seen.push({ options, headers: asMemdaSees.headers, trustedLocal: isLoopbackRequest(asMemdaSees) });
      const upstreamRes = new PassThrough();
      upstreamRes.statusCode = 200;
      upstreamRes.headers = { 'content-type': 'application/json' };
      onResponse(upstreamRes);
      upstreamRes.end('{"ok":true}');
    });
    return upstreamReq;
  };
});

test.after(() => { http.request = realRequest; });

test.beforeEach(() => { seen = []; });

function fakeInbound({ remoteAddress, headers = {} }) {
  const req = new PassThrough();
  req.method = 'GET';
  req.url = `${PREFIX}/internal/provider-export?id=fixture-row`;
  req.headers = { host: '127.0.0.1:3999', ...headers };
  req.socket = { remoteAddress };
  req.end();
  return req;
}

function fakeResponse() {
  const res = new PassThrough();
  res.statusCode = 0;
  res.headersSent = false;
  res.writeHead = (status) => { res.statusCode = status; res.headersSent = true; return res; };
  res.resume();
  return res;
}

async function proxyOnce(inbound) {
  await memdaClient.proxyHttp(inbound, fakeResponse(), { port: FIXTURE_PORT, token: 'fixture-token' });
  assert.equal(seen.length, 1, 'the upstream saw exactly one request');
  assert.equal(seen[0].options.host, '127.0.0.1', 'the upstream hop is loopback');
  assert.equal(seen[0].headers.host, `127.0.0.1:${FIXTURE_PORT}`, 'the Host is rewritten to the loopback upstream');
  return seen[0];
}

test('a non-loopback caller reaches Memda with a forwarding marker and is not trusted as local', async () => {
  const got = await proxyOnce(fakeInbound({ remoteAddress: '192.0.2.44' }));
  assert.equal(got.headers['x-forwarded-for'], '192.0.2.44');
  assert.equal(got.headers.authorization, 'Bearer fixture-token', 'bearer auth is unchanged');
  assert.equal(got.trustedLocal, false);
});

test('a loopback caller with no browser origin stays local (CTM-internal shape)', async () => {
  const got = await proxyOnce(fakeInbound({ remoteAddress: '127.0.0.1' }));
  assert.equal(got.headers['x-forwarded-for'], undefined);
  assert.equal(got.trustedLocal, true);
});

test('a loopback socket carrying a non-loopback Origin is marked too', async () => {
  const got = await proxyOnce(fakeInbound({ remoteAddress: '127.0.0.1', headers: { origin: 'https://example.test' } }));
  assert.equal(got.headers['x-forwarded-for'], '127.0.0.1');
  assert.equal(got.trustedLocal, false);
});

test('a tunnel request keeps its own forwarding header and is not re-stamped', async () => {
  const got = await proxyOnce(fakeInbound({ remoteAddress: '127.0.0.1', headers: { 'x-forwarded-for': '198.51.100.7' } }));
  assert.equal(got.headers['x-forwarded-for'], '198.51.100.7');
  assert.equal(got.trustedLocal, false);
});

test('a reach-link socket is marked even with a loopback peer', async () => {
  const inbound = fakeInbound({ remoteAddress: '127.0.0.1' });
  inbound.socket[Symbol.for('ctm.ingress.reach')] = { linkId: 'fixture-link', grantId: 'fixture-grant' };
  const got = await proxyOnce(inbound);
  assert.equal(got.headers['x-forwarded-for'], '127.0.0.1');
  assert.equal(got.trustedLocal, false);
});

// One of the proof-protected local Memda leaves, spelled without the tools layout literal that
// tools/layout-literal-lint.js forbids in a test file. requestJson adds the proof for ANY path, so the
// v2 vector leaf — the other family behind the same proof — is as good a witness as the feed.
const PROTECTED_PATH = '/api/memda/sync/v2/vector';

test('requestJson sends the internal-caller proof beside the bearer, and nothing without a token', async () => {
  const ok = await memdaClient.requestJson(PROTECTED_PATH, {
    port: FIXTURE_PORT,
    token: 'fixture-token',
  });
  assert.equal(ok.status, 200);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].headers.authorization, 'Bearer fixture-token');
  assert.equal(seen[0].headers[INTERNAL_CALLER_PROOF_HEADER], internalCallerProof('fixture-token'));
  // The proof is over THE token that signed this request: a different token's proof would not do.
  assert.notEqual(seen[0].headers[INTERNAL_CALLER_PROOF_HEADER], internalCallerProof('another-token'));

  seen = [];
  await memdaClient.requestJson(PROTECTED_PATH, { port: FIXTURE_PORT, token: '' });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].headers.authorization, undefined, 'no token means no bearer');
  assert.equal(seen[0].headers[INTERNAL_CALLER_PROOF_HEADER], undefined, 'and no proof to compute');
});

test('proxyHttp forwards NO proof, even when an inbound request carries one', async () => {
  const inbound = fakeInbound({
    remoteAddress: '127.0.0.1',
    headers: { [INTERNAL_CALLER_PROOF_HEADER]: internalCallerProof('some-other-token') },
  });
  const got = await proxyOnce(inbound);
  assert.equal(got.headers.authorization, 'Bearer fixture-token', 'the proxy still attaches CTM own bearer');
  for (const name of Object.keys(got.headers)) {
    assert.notEqual(name.toLowerCase(), INTERNAL_CALLER_PROOF_HEADER, 'the proof must never be relayed');
  }
  assert.equal(got.trustedLocal, true, 'a plain loopback caller is still local for the loopback gate');
});

test('the internal and sync-v2 prefixes are loopbackOnly admin rows for every method', () => {
  for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
    for (const leaf of ['/internal/provider-export', '/internal/model-proxy-providers', '/internal/delegate-defaults', '/internal/brain-op', '/sync/v2/vector', '/internal']) {
      const row = getHttpAuthRule(method, PREFIX + leaf);
      assert.ok(row, `${method} ${leaf} has a row`);
      assert.equal(row.scope, 'admin', `${method} ${leaf} scope`);
      assert.equal(row.loopbackOnly, true, `${method} ${leaf} loopbackOnly`);
    }
  }
});

test('other GETs under the Memda prefix keep the generic read row', () => {
  for (const leaf of ['/provider/status', '/internals', '/sync/status', '/memories/search']) {
    const row = getHttpAuthRule('GET', PREFIX + leaf);
    assert.ok(row, `GET ${leaf} has a row`);
    assert.equal(row.scope, 'read', `GET ${leaf} scope`);
    assert.notEqual(row.loopbackOnly, true, `GET ${leaf} stays remote-readable`);
  }
});
